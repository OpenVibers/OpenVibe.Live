'use strict';
/**
 * A press on a RobotStreamer button does something on the stream (docs/restreaming.md#what-a-press-does).
 *
 * A visitor's press on a robot's button reaches the broadcaster's control socket (the robot's `control_service`,
 * measured 12-28): `{ user, user_id, command, key_position: 'down'|'up', robot_id }`, `RS_PING` lines between. While a
 * slot's stream is live and its owner turned this on (off to begin with), Live listens there, one socket per robot,
 * reconnects with growing waits, never under LIVE_DRILL, and closes it when the stream ends (stopForStream). Where
 * that socket is, RobotStreamer says each time (it moves); the address saved with the connection stands in.
 *
 * Only a command the streamer mapped does anything, on `down` only, and only what the streamer chose for it: one of
 * the channel's sounds (Chat plays it), a line the streamer wrote read aloud (Chat speaks it), the overlay's "NAME
 * pressed LABEL" moment, that line in chat, or a word played on the stage of the robot the slot shows on OpenVibe.Bot
 * (up, down, left, right, a, b or one of the game's buttons; Bot's stageRelay, the presser as an `rs` guest player, as
 * a relayed chat `!word` is). One press in 5 s per person, one in a second per robot, and the streamer's own wait per
 * button; steering the stage goes faster: one press in 300 ms per person and at most ten a second per robot, and the
 * streamer's wait is not for it. The presser's name is text, cleaned like a relayed chat name; a hidden or banned
 * RobotStreamer name and a name the word filter flags do nothing. Nothing a presser sends is ever spoken.
 */
const WebSocket = require('ws');
const db = require('../db/database');
const delivery = require('../chat/chat-delivery');
const overlay = require('../overlay/overlay-alerts');
const chatReads = require('../chat/chat-reads');
const wordFilter = require('../chat/word-filter');

const DOES = ['sound', 'say', 'overlay', 'chat', 'stage'];
// A stage word, as Bot's stage/chat route takes one (and chat-relay-service's !word).
const STAGE_WORD = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const STAGE_PERSON_MS = 300, STAGE_PER_SECOND = 10, STAGE_ROBOT_MS = 5000;
const PERSON_MS = 5000, ROBOT_MS = 1000, MAX_COOLDOWN = 600, MAX_COMMANDS = 72;
const FIRST_WAIT_MS = 2000, MAX_WAIT_MS = 60000, STEADY_MS = 30000, ASK_MS = 5000, NOWHERE_MS = 600000;
const RS_ORIGIN = 'https://robotstreamer.com';
const listeners = new Map();   // robot id → its listener (one socket per robot)
let Socket = WebSocket;
let clock = () => Date.now();
let later = (fn, ms) => setTimeout(fn, ms);
/** The robot's control socket now, from its own page; '' when RobotStreamer does not say. */
let address = async (l) => {
    const rs = require('./robotstreamer-service');
    return rs.parseEndpoints(await rs.robotPageLoad(l.token, l.robotId, { signal: AbortSignal.timeout(ASK_MS) })).control_url || '';
};

const plain = (v) => String(v ?? '').replace(/[\p{C}]/gu, ' ').replace(/\s+/g, ' ').trim();
/** A presser's name as a relayed chat name is: text, one line, 40 characters at most, `anon` for none. */
const nameOf = (v) => [...plain(v)].slice(0, 40).join('') || 'anon';

/** What is saved, read leniently: anything that is not `on: true` is off. */
function settingsOf(text) {
    let v = null;
    try { v = typeof text === 'string' ? JSON.parse(text) : text; } catch { v = null; }
    if (!v || typeof v !== 'object') return { on: false, cooldown: 0, commands: {} };
    const commands = v.commands && typeof v.commands === 'object' ? v.commands : {};
    return { on: v.on === true, cooldown: Math.min(MAX_COOLDOWN, Math.max(0, Math.floor(Number(v.cooldown) || 0))), commands };
}

/** The owner's choice, checked: { settings } or { problems: [words] }. */
function check(body) {
    const b = body && typeof body === 'object' ? body : {};
    const problems = [];
    const cooldown = Number(b.cooldown ?? 0);
    if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > MAX_COOLDOWN) problems.push(`The wait is a whole number of seconds, 0 to ${MAX_COOLDOWN}.`);
    const given = b.commands && typeof b.commands === 'object' && !Array.isArray(b.commands) ? b.commands : {};
    if (Object.keys(given).length > MAX_COMMANDS) problems.push(`At most ${MAX_COMMANDS} buttons do something.`);
    const commands = {};
    for (const [command, m] of Object.entries(given).slice(0, MAX_COMMANDS)) {
        const label = plain(m && m.label);
        const who = `Button "${label || command}"`;
        if (!command || command.length > 100 || /[<>\r\n]/.test(command)) { problems.push(`${who}: its command is not one RobotStreamer sends.`); continue; }
        if (!label || [...label].length > 40) { problems.push(`${who}: the label is 1 to 40 characters.`); continue; }
        const does = String(m.does || '');
        if (does === 'nothing') continue;
        if (!DOES.includes(does)) { problems.push(`${who}: choose what it does.`); continue; }
        const out = { label, does };
        if (does === 'sound') {
            out.sound = String(m.sound || '').trim().toLowerCase().replace(/^!+/, '');
            if (!/^[^\s<>]{1,40}$/.test(out.sound)) problems.push(`${who}: choose one of your channel's sounds.`);
        }
        if (does === 'say') {
            out.say = plain(m.say);
            if (!out.say || [...out.say].length > 200) problems.push(`${who}: write the line it says, 1 to 200 characters.`);
        }
        if (does === 'stage') {
            out.stage = String(m.stage || '').trim().toLowerCase().replace(/^!+/, '');
            if (!STAGE_WORD.test(out.stage)) problems.push(`${who}: write the word it plays on your stage, like up, left or a.`);
        }
        commands[command] = out;
    }
    if (problems.length) return { problems };
    return { settings: { on: b.on === true, cooldown, commands } };
}

/** One message from the control socket; the answer says what happened (for the tests and the log). */
async function press(l, data) {
    if (l.stopped || !l.settings.on || !data || typeof data !== 'object' || data.key_position !== 'down') return null;
    if (String(data.robot_id ?? '') !== l.robotId) return null;
    const command = String(data.command ?? '');
    // A command the streamer did not map, as a stranger can send any, does nothing and counts for nothing.
    const map = Object.hasOwn(l.settings.commands, command) ? l.settings.commands[command] : null;
    if (!map || !DOES.includes(map.does)) return null;
    const name = nameOf(data.user);
    if (!wordFilter.check(name).safe) return 'filtered';
    if (l.channelId && [String(data.user ?? ''), name].some((n) => chatReads.isRelayUserHidden(l.channelId, 'rs', n))) return 'hidden';
    const now = clock();
    const person = String(data.user_id ?? '0') !== '0' ? `id:${data.user_id}` : `name:${name.toLowerCase()}`;
    if (map.does === 'stage') return await stagePress(l, map.stage, name, person, now);
    if (now - l.lastAny < ROBOT_MS) return 'robot';
    if (now - (l.people.get(person) ?? -Infinity) < PERSON_MS) return 'person';
    if (now - (l.commandAt.get(command) ?? -Infinity) < l.settings.cooldown * 1000) return 'cooldown';
    l.lastAny = now;
    l.people.set(person, now);
    l.commandAt.set(command, now);
    if (l.people.size > 1000) for (const [k, t] of l.people) if (now - t >= PERSON_MS) l.people.delete(k);
    const target = { kind: 'stream', id: l.streamId };
    if (map.does === 'sound') {
        await delivery.event(target, { type: 'channel-sound', streamId: l.streamId, command: map.sound, args: [],
            relay: { username: `[RS] ${name}`, role: 'external', profile_color: '#7dd3fc', sourcePlatform: 'rs' } });
    } else if (map.does === 'say') {
        // The streamer's own words, as the streamer's line: the presser's name is not in it.
        await delivery.message({ stream_id: l.streamId, channel_user_id: l.userId, username: l.ownerName, message: map.say,
            message_type: 'tts', source_platform: 'rs', tts: { identity_key: `rs-button:${l.robotId}` } });
    } else if (map.does === 'overlay') {
        await overlay.emit({ streamerId: l.userId, kind: 'element', who: { name, avatar: null }, text: map.label,
            naturalKey: `rs-press:${l.robotId}:${now}:${person}` });
    } else {
        await delivery.event(target, { type: 'system', message: `${name} pressed ${map.label}`, timestamp: new Date(now).toISOString() });
    }
    return map.does;
}

/** The robot id the slot shows now, or null; undefined when it could not be read. */
async function readRobot(l) {
    try {
        const embed = require('../bot/embed');
        const channel = l.channelId ? await db.getChannelById(l.channelId) : null;
        const slot = l.msId ? await db.get('SELECT bot_attach FROM managed_streams WHERE id = ?', [l.msId]) : null;
        return embed.robotFor(channel, slot) || null;
    } catch { return undefined; }
}

/**
 * The robot this slot shows (server/bot/embed.js robotFor: the slot's own, none, or the channel's), read again at most
 * every 5 s so a slot or channel that changed robots steers the new one. A failed read is no robot, and is not kept.
 * Reads can overlap (a held arrow); the newest one started is the answer: an older read that ends later is dropped,
 * neither kept nor steered by, and its press goes where the newest read says.
 */
async function shownRobot(l, now) {
    if (l.stageRobot && now - l.stageRobot.at < STAGE_ROBOT_MS) return l.stageRobot.id;
    let mine = { at: now, done: readRobot(l) };
    l.stageReading = mine;
    let id = await mine.done;
    while (l.stageReading !== mine) { mine = l.stageReading; id = await mine.done; }
    if (id === undefined) return null;
    if (!l.stageRobot || l.stageRobot.at <= mine.at) l.stageRobot = { id, at: mine.at };
    return id;
}

/** A press mapped to the stage: its own pace, then the word on the robot's stage; Bot's handled false does nothing. */
async function stagePress(l, word, name, person, now) {
    if (!word) return null;
    if (now - (l.stagePeople.get(person) ?? -Infinity) < STAGE_PERSON_MS) return 'person';
    while (l.stageTimes.length && now - l.stageTimes[0] >= 1000) l.stageTimes.shift();
    if (l.stageTimes.length >= STAGE_PER_SECOND) return 'robot';
    l.stageTimes.push(now);
    l.stagePeople.set(person, now);
    if (l.stagePeople.size > 1000) for (const [k, t] of l.stagePeople) if (now - t >= STAGE_PERSON_MS) l.stagePeople.delete(k);
    const robot = await shownRobot(l, now);
    if (!robot || l.stopped) return 'no-stage';
    let out;
    try { out = await require('../bot/bot-client').stageRelay(robot, { platform: 'rs', name }, word); } catch (e) {
        // Bot away or refusing: said once a minute, not at the pace of a held arrow.
        if (now - (l.stageWarnedAt ?? -Infinity) >= 60000) { l.stageWarnedAt = now; console.warn(`[RS presses] robot ${l.robotId}: stage:`, e && e.message); }
        return 'unavailable';
    }
    return out && out.handled ? 'stage' : 'not-stage';
}

async function connect(l) {
    if (l.stopped) return;
    try { l.url = await address(l) || l.url; } catch (e) { console.warn(`[RS presses] robot ${l.robotId}: no address:`, String(e && e.message).split(l.token).join('…')); }
    if (l.stopped) return;   // the stream ended while RobotStreamer answered
    let ws = null;
    if (l.url) try { ws = new Socket(l.url, { headers: { Origin: RS_ORIGIN } }); } catch { /* not an address a socket can open */ }
    if (!ws) { l.timer = later(() => connect(l), NOWHERE_MS); return; }
    l.ws = ws;
    ws.on('open', () => {
        l.openedAt = clock();
        ws.send(JSON.stringify({ type: 'connect', token: l.token, robot_id: l.robotId, owner_id: l.ownerId, sub_type: 'connect-broadcasting' }));
    });
    ws.on('message', (raw) => {
        if (l.stopped || l.ws !== ws) return;   // a socket left closing after the stream ended
        const text = String(raw);
        if (/^\s*RS_PING/.test(text)) return;
        let data;
        try { data = JSON.parse(text); } catch { return; }
        press(l, data).catch((e) => console.warn(`[RS presses] robot ${l.robotId}:`, e.message));
    });
    ws.on('close', () => {
        if (l.ws !== ws) return;
        l.ws = null;
        if (l.stopped) return;
        // A socket that stayed up a while starts the waits again; one that drops at once waits longer each time.
        if (l.openedAt && clock() - l.openedAt >= STEADY_MS) l.wait = FIRST_WAIT_MS;
        l.openedAt = 0;
        l.timer = later(() => connect(l), l.wait);
        l.wait = Math.min(l.wait * 2, MAX_WAIT_MS);
    });
    ws.on('error', (e) => console.warn(`[RS presses] robot ${l.robotId}:`, String(e && e.message).split(l.token).join('…')));
}

function stopListener(l) {
    l.stopped = true;
    clearTimeout(l.timer);
    if (l.ws) { try { l.ws.close(1000); } catch { /* never opened */ } l.ws = null; }
    if (listeners.get(l.robotId) === l) listeners.delete(l.robotId);
}

/** A live stream of a slot with a RobotStreamer connection: listen if its owner turned presses on. */
async function start(stream, integration) {
    if (require('../drill').enabled || !stream?.id || !integration) return null;
    const settings = settingsOf(integration.button_presses);
    if (!settings.on || !integration.enabled || !integration.token || !integration.robot_id) return null;
    const robotId = String(integration.robot_id);
    const had = listeners.get(robotId);
    if (had && had.streamId === stream.id && had.token === integration.token) { had.settings = settings; return had; }
    if (had) stopListener(had);
    const l = { streamId: stream.id, userId: stream.user_id, slotId: integration.managed_stream_id || null, robotId,
        token: integration.token, ownerId: String(integration.owner_id || ''), url: integration.control_url || '', settings,
        stopped: false, ws: null, timer: null, wait: FIRST_WAIT_MS, openedAt: 0, lastAny: -Infinity,
        people: new Map(), commandAt: new Map(), channelId: null, ownerName: '',
        msId: stream.managed_stream_id || integration.managed_stream_id || null, stageRobot: null, stageReading: null, stageTimes: [], stagePeople: new Map() };
    listeners.set(robotId, l);
    try {
        const channel = stream.channel_id ? await db.getChannelById(stream.channel_id) : await db.getChannelByUserId(stream.user_id);
        l.channelId = channel?.id || null;
        l.ownerName = (await db.getUserById(stream.user_id))?.username || '';
    } catch { /* the names come from Chat's cache; a press still works */ }
    if (l.stopped) return null;
    await connect(l);
    return l.stopped ? null : l;
}

/** The stream ended: its socket closes and stays closed. */
function stop(streamId) {
    for (const l of [...listeners.values()]) if (l.streamId === streamId) stopListener(l);
}

class PressError extends Error { constructor(m, status, extra = {}) { super(m); this.status = status; Object.assign(this, extra); } }
async function ownRow(userId, slotId) {
    const id = Number(slotId);
    const slot = Number.isSafeInteger(id) && id > 0 ? await db.getManagedStreamById(id) : null;
    if (!slot || !userId || Number(slot.user_id) !== Number(userId)) throw new PressError('This is not your stream slot.', 403);
    const row = await db.getRobotStreamerIntegrationBySlot(slot.user_id, slot.id);
    if (!row?.token) throw new PressError('RobotStreamer is not connected on this slot.', 409);
    return row;
}

/** The owner's choice for the slot: { on, cooldown, commands }. */
async function read(userId, slotId) {
    return settingsOf((await ownRow(userId, slotId)).button_presses);
}

/** Saved, and the slot's live stream follows at once: listening starts, changes or stops. */
async function save(userId, slotId, body, publish) {
    const row = await ownRow(userId, slotId);
    const out = check(body);
    if (out.problems) throw new PressError(out.problems[0], 400, { problems: out.problems });
    const store = () => db.upsertRobotStreamerIntegration(row.user_id, { button_presses: JSON.stringify(out.settings) }, row.managed_stream_id);
    // Stage the mapping before sending rows. A refusal rolls it back; never replay an external write
    // on a database retry, or change the live listener before the mapping has committed.
    const fresh = publish ? await db.tx(async () => {
        const saved = await store();
        if (!saved?.token || saved.token !== row.token || saved.robot_id !== row.robot_id) {
            throw new PressError('Read your RobotStreamer page again before saving.', 409);
        }
        await publish(saved);
        return saved;
    }, { retries: 0 }) : await store();
    for (const l of [...listeners.values()]) if (Number(l.slotId) === Number(row.managed_stream_id)) stopListener(l);
    if (out.settings.on) {
        for (const s of await db.getLiveStreamsByUserId(row.user_id)) if (Number(s.managed_stream_id) === Number(row.managed_stream_id)) await start(s, fresh);
    }
    return out.settings;
}

module.exports = { start, stop, press, check, read, save, settingsOf, nameOf, listeners, PERSON_MS, ROBOT_MS, STAGE_PERSON_MS, STAGE_PER_SECOND,
    _set: (o) => { if (o.Socket) Socket = o.Socket; if (o.clock) clock = o.clock; if (o.later) later = o.later; if (o.address) address = o.address; } };
