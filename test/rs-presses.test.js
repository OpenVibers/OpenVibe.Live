/**
 * A press on a RobotStreamer button does what the streamer chose (server/integrations/rs-presses.js,
 * docs/restreaming.md#what-a-press-does), against a stub control socket (never the real RobotStreamer):
 *
 *  - the mapping: a sound (Chat plays it), the streamer's own line read out, the overlay moment, the chat line;
 *    "nothing" saves nothing; the first message is the measured connect with sub_type connect-broadcasting;
 *  - a stranger's command (not mapped), `up`, another robot's press and RS_PING lines do nothing;
 *  - the limits: one press in 5 s a person, one in a second a robot, the streamer's own wait per button;
 *  - Play it on your stage: the word goes to the stage of the robot the slot shows (its own, else the channel's) as an
 *    `rs` guest; a slot without one sends nothing; Bot's handled false does nothing; one press in 300 ms a person and
 *    ten a second a robot, apart from the other four's limits; hidden and flagged names stay out;
 *  - the name: text, cleaned, banned or flagged names do nothing, and nothing a presser sends is ever read out;
 *  - where the socket is: asked each time, followed when it moved, the saved address when RobotStreamer does not answer;
 *  - reconnect with growing waits (and again from the start after a steady socket); stream end closes it for good;
 *  - LIVE_DRILL opens no socket; off by default; only the slot's owner reads or saves it (403), with problems (400);
 *  - saving it on while live starts listening, and the RobotStreamer stream start and stop carry it.
 *
 * Fails on main (no rs-presses.js, no button_presses column).
 *   ov test test/rs-presses.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');

process.env.NODE_ENV = 'test';
const quiet = console.log;
for (const k of ['log', 'warn', 'info']) console[k] = () => {};

const db = require('../server/db/database');
(async () => {
await db.initDb();
const raw = db.getDb();
const auth = require('../server/auth/auth');
auth.requireAuth = (req, res, next) => {
    db.getUserById(Number(req.headers['x-test-user'] || 0)).then((u) => { if (!u) return res.status(401).json({}); req.user = u; next(); }, next);
};
const delivery = require('../server/chat/chat-delivery');
const overlay = require('../server/overlay/overlay-alerts');
const chatReads = require('../server/chat/chat-reads');
const wordFilter = require('../server/chat/word-filter');
const drill = require('../server/drill');
const presses = require('../server/integrations/rs-presses');
const svc = require('../server/integrations/robotstreamer-service');
// Never the real RobotStreamer: any call to its API fails the test.
svc._rsApiPost = async (path) => { throw new Error(`RobotStreamer was called: ${path}`); };
svc.refreshIntegration = async () => { throw new Error('RobotStreamer was called: refresh'); };
// Never the real OpenVibe.Bot: its stage answers handled false for a word the game does not have.
const relayed = [];
require('../server/bot/bot-client').stageRelay = async (robot, relay, word) => {
    relayed.push([robot, relay, word]);
    if (word === 'boom') throw new Error('Bot answered 503');
    return { handled: word !== 'jump', ok: true };
};

// ── Stubs: the socket, Chat's ingress, the overlay feed, the clock and the timers ─────────────────
const sent = [];
delivery.event = async (target, frame) => { sent.push({ via: 'event', target, frame }); return true; };
delivery.message = async (body) => { sent.push({ via: 'message', body }); return 1; };
overlay.emit = async (o) => { sent.push({ via: 'overlay', o }); return { id: 'x' }; };
let hidden = new Set();
const asked = [];
chatReads.isRelayUserHidden = (channel, platform, name) => { asked.push(channel); return platform === 'rs' && hidden.has(name); };
wordFilter.loadDefaults();
wordFilter.unsafeWords.add('zorkbad');
const sockets = [];
class StubSocket extends EventEmitter {
    constructor(url, opts) { super(); this.url = url; this.opts = opts; this.out = []; this.closed = false; sockets.push(this); }
    send(m) { this.out.push(JSON.parse(m)); }
    close() { this.closed = true; setImmediate(() => this.emit('close')); }
}
let now = 1e12;
const timers = [];
// Where RobotStreamer says the robot's control socket is: nothing to begin with (the saved address stands in).
let page = async () => '';
presses._set({ address: (l) => page(l), Socket: StubSocket, clock: () => now, later: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; } });
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };

// ── People, slots, a live stream ─────────────────────────────────────────────────────────────────
const addUser = async (id, name) => await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(id, name, name, `${name}@x`);
await addUser(1, 'alex');
await addUser(2, 'sam');
const channelId = Number((await raw.prepare('INSERT INTO channels (user_id) VALUES (1) RETURNING id').get()).id);
const slotId = Number((await raw.prepare("INSERT INTO managed_streams (user_id, slug, title, stream_key) VALUES (1, 'bot', 'bot', 'key-1-bot') RETURNING id").run()).lastInsertRowid);
await raw.prepare(`INSERT INTO robotstreamer_integrations (user_id, managed_stream_id, enabled, mirror_chat, token, robot_id, owner_id, control_url)
    VALUES (1, ?, 1, 0, 'rs-token-SECRET', '6980', '77', 'wss://control.test.invalid:8443/echo')`).run(slotId);
const streamId = Number((await raw.prepare(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at)
    VALUES (1, ?, 'live', 'rtmp', 1, ov_now()) RETURNING id`).run(slotId)).lastInsertRowid);
const stream = await db.getStreamById(streamId);

// ── The rules of a saved choice ──────────────────────────────────────────────────────────────────
assert.deepStrictEqual(presses.settingsOf(null), { on: false, cooldown: 0, commands: {} }, 'off to begin with');
assert.strictEqual(presses.settingsOf('{"on":"yes"}').on, false, 'anything but on: true is off');
assert.ok(presses.check({ commands: { g: { label: 'Gavel', does: 'sound' } } }).problems[0].includes('sounds'), 'a sound needs its command');
assert.ok(presses.check({ commands: { g: { label: 'Gavel', does: 'say', say: '' } } }).problems[0].includes('line'), 'a line needs words');
assert.ok(presses.check({ cooldown: 9999 }).problems, 'the wait has a limit');
assert.ok(presses.check({ commands: { g: { label: 'Gavel', does: 'explode' } } }).problems, 'only the four things');
assert.deepStrictEqual(presses.check({ commands: { g: { label: 'Gavel', does: 'nothing' } } }).settings.commands, {}, '"nothing" is not kept');
assert.strictEqual(presses.nameOf('  bob\u0000\u202e\n  smith  '), 'bob smith', 'a name is one line of text');
assert.strictEqual(presses.nameOf(''), 'anon');
assert.strictEqual([...presses.nameOf('x'.repeat(90))].length, 40);

// ── The routes: off by default, the owner only ───────────────────────────────────────────────────
const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/streams', require('../server/profiles-elsewhere/routes'));
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const call = (method, path, user, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request(`http://127.0.0.1:${server.address().port}/api/streams/managed${path}`, { method,
        headers: { 'content-type': 'application/json', 'x-test-user': String(user), 'content-length': Buffer.byteLength(data) } }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text || '{}') }));
    });
    req.on('error', reject);
    req.end(data);
});
const P = `/${slotId}/elsewhere/robotstreamer/presses`;
delete process.env.LIVE_PAGES_ELSEWHERE;
assert.strictEqual((await call('GET', P, 1)).status, 404, 'the routes are off with the switch off');
process.env.LIVE_PAGES_ELSEWHERE = '1';
assert.deepStrictEqual((await call('GET', P, 1)).json, { on: false, cooldown: 0, commands: {} });
assert.strictEqual((await call('GET', P, 2)).status, 403, 'another person reads nothing');
assert.strictEqual((await call('PUT', P, 2, { on: true })).status, 403, 'another person saves nothing');
let r = await call('PUT', P, 1, { on: true, commands: { gavel: { label: 'Gavel', does: 'sound' } } });
assert.strictEqual(r.status, 400);
assert.ok(r.json.problems.length && r.json.error.includes('Gavel'), 'the problem names the button');
// …/presses/check: the same rules, nothing saved (the screen asks it before it writes the rows on RobotStreamer).
r = await call('POST', `${P}/check`, 1, { on: true, commands: { water: { label: 'Water', does: 'stage', stage: '' } } });
assert.deepStrictEqual([r.status, r.json.problems.length, /stage/.test(r.json.problems[0])], [200, 1, true], 'check: a stage button with no word');
assert.deepStrictEqual((await call('POST', `${P}/check`, 1, { on: true, commands: { water: { label: 'Water', does: 'stage', stage: 'b' } } })).json, { problems: [] });
assert.deepStrictEqual((await call('GET', P, 1)).json, { on: false, cooldown: 0, commands: {} }, 'check: nothing saved');

// Off: the stream starts and no socket opens.
await svc.startForStream(stream);
await settle();
assert.strictEqual(sockets.length, 0, 'off: no socket');

const choice = { on: true, cooldown: 30, commands: {
    gavel: { label: 'Gavel 🔨', does: 'sound', sound: '!Bonk' },
    hi: { label: 'Say hi', does: 'say', say: 'Hello from the robot' },
    party: { label: 'Party', does: 'overlay' },
    wave: { label: 'Wave', does: 'chat' },
} };
r = await call('PUT', P, 1, choice);
assert.strictEqual(r.status, 200);
assert.strictEqual(r.json.commands.gavel.sound, 'bonk', 'a sound by its command, as Chat keys it');
await settle();
// Saved on while live: Live listens at once, one socket for the robot, with the measured first message.
assert.strictEqual(sockets.length, 1, 'saving it on while live starts listening');
let ws = sockets[0];
assert.strictEqual(ws.url, 'wss://control.test.invalid:8443/echo');
assert.strictEqual(ws.opts.headers.Origin, 'https://robotstreamer.com');
ws.emit('open');
assert.deepStrictEqual(ws.out[0], { type: 'connect', token: 'rs-token-SECRET', robot_id: '6980', owner_id: '77', sub_type: 'connect-broadcasting' });
await svc.startForStream(stream);
await settle();
assert.strictEqual(sockets.length, 1, 'one socket per robot, however often the stream start runs');

const l = presses.listeners.get('6980');
const pressOf = (user, command, extra = {}) => ({ user, user_id: '0', command, key_position: 'down', robot_id: '6980', ...extra });
const send = async (data) => { ws.emit('message', Buffer.from(typeof data === 'string' ? data : JSON.stringify(data))); await settle(); };
const step = (ms) => { now += ms; };

// ── The mapping ──────────────────────────────────────────────────────────────────────────────────
await send(pressOf('ann', 'gavel'));
assert.deepStrictEqual(sent.shift(), { via: 'event', target: { kind: 'stream', id: streamId }, frame: { type: 'channel-sound', streamId, command: 'bonk', args: [],
    relay: { username: '[RS] ann', role: 'external', profile_color: '#7dd3fc', sourcePlatform: 'rs' } } }, 'a sound: Chat plays it, from the presser');
step(1001);
await send(pressOf('!tts say this instead', 'hi'));
let m = sent.shift();
assert.strictEqual(m.via, 'message');
assert.strictEqual(m.body.message_type, 'tts');
assert.strictEqual(m.body.message, 'Hello from the robot', 'only the streamer\'s words are read out');
assert.strictEqual(m.body.username, 'alex', 'as the streamer\'s line');
assert.ok(!JSON.stringify(m.body).includes('say this instead'), 'nothing the presser sent is in it');
step(1001);
await send(pressOf('bea', 'party'));
m = sent.shift();
assert.strictEqual(m.via, 'overlay');
assert.deepStrictEqual([m.o.kind, m.o.who, m.o.text, m.o.streamerId], ['element', { name: 'bea', avatar: null }, 'Party', 1], 'the overlay moment: NAME pressed LABEL');
step(1001);
await send(pressOf('cy\u0007  <b>x</b>', 'wave'));
m = sent.shift();
assert.strictEqual(m.frame.type, 'system');
assert.strictEqual(m.frame.message, 'cy <b>x</b> pressed Wave', 'the chat line: the name as text, cleaned');
assert.strictEqual(sent.length, 0);

// ── What does nothing ────────────────────────────────────────────────────────────────────────────
step(60000);
await send(pressOf('dan', 'selfdestruct'));
await send(pressOf('dan', 'gavel', { key_position: 'up' }));
await send(pressOf('dan', 'gavel', { robot_id: '1' }));
await send('RS_PING');
await send('not json');
await send(pressOf('dan', 'constructor'));
assert.strictEqual(sent.length, 0, 'a stranger\'s command, up, another robot, pings: nothing');
hidden = new Set(['eve']);
await send(pressOf('eve', 'wave'));
await send(pressOf('a zorkbad name', 'wave'));
assert.strictEqual(sent.length, 0, 'a banned name and a flagged name do nothing');
assert.ok(asked.length && asked.every((c) => c === channelId), 'the channel\'s own hidden and banned RobotStreamer names');
await send(pressOf('dan', 'wave'));
assert.strictEqual(sent.length, 1, 'refused presses did not use up the robot\'s second');
sent.length = 0;

// ── The limits ───────────────────────────────────────────────────────────────────────────────────
step(60000);
assert.strictEqual(await presses.press(l, pressOf('fay', 'wave')), 'chat');
assert.strictEqual(await presses.press(l, pressOf('gus', 'party')), 'robot', 'one press a second a robot');
step(1001);
assert.strictEqual(await presses.press(l, pressOf('fay', 'party')), 'person', 'one press in 5 s a person');
assert.strictEqual(await presses.press(l, pressOf('FAY', 'party')), 'person', 'the same name in other letters is the same person');
assert.strictEqual(await presses.press(l, pressOf('gus', 'party')), 'overlay');
step(1001);
assert.strictEqual(await presses.press(l, pressOf('hal', 'wave')), 'cooldown', 'the streamer\'s wait per button');
step(30000);
assert.strictEqual(await presses.press(l, pressOf('hal', 'wave')), 'chat', 'and after it, again');
sent.length = 0;

// ── Play it on your stage ────────────────────────────────────────────────────────────────────────
assert.ok(presses.check({ commands: { u: { label: 'Up', does: 'stage', stage: '' } } }).problems[0].includes('stage'), 'a stage button needs its word');
assert.ok(presses.check({ commands: { u: { label: 'Up', does: 'stage', stage: 'go left' } } }).problems, 'one word, as Bot takes it');
assert.deepStrictEqual(presses.check({ commands: { u: { label: 'Up', does: 'stage', stage: '!UP' } } }).settings.commands.u, { label: 'Up', does: 'stage', stage: 'up' });
l.settings = presses.check({ ...choice, commands: { ...choice.commands, fwd: { label: 'Forward', does: 'stage', stage: 'up' }, jmp: { label: 'Jump', does: 'stage', stage: 'jump' } } }).settings;
const setSlot = async (attach) => { await raw.prepare('UPDATE managed_streams SET bot_attach = ? WHERE id = ?').run(attach, slotId); step(5001); };
step(60000);
assert.strictEqual(await presses.press(l, pressOf('jo', 'fwd')), 'no-stage', 'a slot without a stage: nothing');
assert.strictEqual(relayed.length, 0);
await raw.prepare('UPDATE channels SET bot_robot_id = ? WHERE id = ?').run('rob_channel01', channelId);
step(5001);
assert.strictEqual(await presses.press(l, pressOf('jo', 'fwd')), 'stage');
assert.deepStrictEqual(relayed.shift(), ['rob_channel01', { platform: 'rs', name: 'jo' }, 'up'], 'the channel\'s robot, which the slot follows; the presser as an rs guest');
await setSlot(JSON.stringify({ robot_id: 'rob_slot0001' }));
assert.strictEqual(await presses.press(l, pressOf('jo', 'fwd')), 'stage');
assert.deepStrictEqual(relayed.shift()[0], 'rob_slot0001', 'the robot this slot shows, not the channel\'s');
step(100);
assert.strictEqual(await presses.press(l, pressOf('jo', 'fwd')), 'person', 'one press in 300 ms a person');
step(200);
assert.strictEqual(await presses.press(l, pressOf('jo', 'fwd')), 'stage', 'and after 300 ms, again');
step(1000);
relayed.length = 0;
for (let i = 0; i < 10; i++) assert.strictEqual(await presses.press(l, pressOf(`p${i}`, 'fwd')), 'stage');
assert.strictEqual(await presses.press(l, pressOf('p10', 'fwd')), 'robot', 'ten a second a robot');
assert.strictEqual(relayed.length, 10);
assert.strictEqual(await presses.press(l, pressOf('p0', 'wave')), 'chat', 'steering leaves the other four\'s limits alone');
assert.strictEqual(await presses.press(l, pressOf('p1', 'party')), 'robot', 'which still hold');
step(1000);
assert.strictEqual(await presses.press(l, pressOf('p10', 'fwd')), 'stage', 'a second later, again; the streamer\'s wait is not for steering');
assert.strictEqual(await presses.press(l, pressOf('lu', 'jmp')), 'not-stage', 'a word the stage does not have: Bot says handled false');
assert.deepStrictEqual(relayed.at(-1)[2], 'jump');
l.settings.commands.bm = { label: 'Boom', does: 'stage', stage: 'boom' };
assert.strictEqual(await presses.press(l, pressOf('lu', 'bm')), 'person');
step(300);
assert.strictEqual(await presses.press(l, pressOf('lu', 'bm')), 'unavailable', 'Bot away: nothing, and nothing thrown');
sent.length = 0;
relayed.length = 0;
step(1000);
assert.strictEqual(await presses.press(l, pressOf('eve', 'fwd')), 'hidden');
assert.strictEqual(await presses.press(l, pressOf('a zorkbad name', 'fwd')), 'filtered');
assert.strictEqual(await presses.press(l, pressOf('mo', 'fwd', { key_position: 'up' })), null, 'up does nothing');
assert.strictEqual(relayed.length + sent.length, 0, 'hidden, flagged and up send nothing');
await setSlot(JSON.stringify({ robot_id: null }));
assert.strictEqual(await presses.press(l, pressOf('mo', 'fwd')), 'no-stage', 'a slot that shows no robot: nothing, even with the channel\'s bound');
assert.strictEqual(relayed.length, 0);
await setSlot(null);
// reverse-lookup: two reads of the robot at once (a held arrow). The first has read the channel (A) and waits on the
// slot; the channel moves to B; a second press reads B and steers it. The first read, ending last, is dropped: its
// press and the next one go to B too, never A. With no change all three go to A (the control).
const realGet = db.get;
const race = async (change) => {
    await raw.prepare('UPDATE channels SET bot_robot_id = ? WHERE id = ?').run('rob_channelAA', channelId);
    step(5001);
    relayed.length = 0;
    let reached, release, held = false;
    const atSlot = new Promise((r) => { reached = r; }), gate = new Promise((r) => { release = r; });
    db.get = async function (...a) { if (!held && /bot_attach/.test(String(a[0]))) { held = true; reached(); await gate; } return realGet.apply(this, a); };
    try {
        const first = presses.press(l, pressOf(`ra${change}`, 'fwd'));
        await atSlot;
        if (change) await raw.prepare('UPDATE channels SET bot_robot_id = ? WHERE id = ?').run('rob_channelBB', channelId);
        step(300);
        assert.strictEqual(await presses.press(l, pressOf(`rb${change}`, 'fwd')), 'stage');
        release();
        assert.strictEqual(await first, 'stage');
        step(300);
        assert.strictEqual(await presses.press(l, pressOf(`rc${change}`, 'fwd')), 'stage');
    } finally { db.get = realGet; release(); }
    return relayed.map((r) => r[0]);
};
assert.deepStrictEqual(await race(false), ['rob_channelAA', 'rob_channelAA', 'rob_channelAA'], 'reverse-lookup: no change, all three to A');
assert.deepStrictEqual(await race(true), ['rob_channelBB', 'rob_channelBB', 'rob_channelBB'], 'reverse-lookup: a read that ended late does not steer, nor stay');
relayed.length = 0;
await raw.prepare('UPDATE channels SET bot_robot_id = NULL WHERE id = ?').run(channelId);
l.settings = presses.check(choice).settings;

// ── Reconnect with growing waits ─────────────────────────────────────────────────────────────────
ws.emit('close');
assert.deepStrictEqual(timers.map((t) => t.ms), [2000], 'the first wait');
await timers.shift().fn();
ws = sockets[sockets.length - 1];
assert.strictEqual(sockets.length, 2);
ws.emit('close');
await timers.shift().fn();
ws = sockets[sockets.length - 1];
ws.emit('close');
assert.deepStrictEqual(timers.map((t) => t.ms), [8000], 'each drop at once waits longer');
await timers.shift().fn();
ws = sockets[sockets.length - 1];
ws.emit('open');
step(31000);
ws.emit('close');
assert.deepStrictEqual(timers.map((t) => t.ms), [2000], 'a steady socket starts the waits again');
await timers.shift().fn();
ws = sockets[sockets.length - 1];
assert.ok(!JSON.stringify(sockets.map((s) => s.url)).includes('SECRET'), 'the token is in no address');

// ── The stream ends ──────────────────────────────────────────────────────────────────────────────
svc.stopForStream(streamId);
await settle();
assert.ok(ws.closed, 'the stream ended: the socket closes');
assert.strictEqual(timers.length, 0, 'and is not opened again');
assert.strictEqual(presses.listeners.size, 0);
const count = sockets.length;
ws.emit('message', Buffer.from(JSON.stringify(pressOf('ivy', 'wave'))));
await settle();
assert.strictEqual(sent.length, 0, 'a press after the end does nothing');

// The RobotStreamer stream start carries it.
await svc.startForStream(stream);
await settle();
assert.strictEqual(sockets.length, count + 1, 'the stream start opens it');
svc.stopForStream(streamId);
await settle();

// ── Where the socket is: RobotStreamer says it each time ──
const row = await db.getRobotStreamerIntegrationBySlot(1, slotId), quietRow = { ...row, control_url: '' };
page = async (at) => { assert.strictEqual(at.robotId, '6980'); return 'wss://moved.test.invalid:9000/echo'; };
await presses.start(stream, quietRow);
assert.strictEqual(sockets.at(-1).url, 'wss://moved.test.invalid:9000/echo', 'a connection saved without an address listens too');
page = async () => 'wss://again.test.invalid:9001/echo';
sockets.at(-1).emit('close');
await timers.shift().fn();
assert.strictEqual(sockets.at(-1).url, 'wss://again.test.invalid:9001/echo', 'it moved while the stream ran: followed');
presses.stop(streamId); await settle();
page = async () => { throw new Error('RobotStreamer API timed out'); };
await presses.start(stream, row);
assert.strictEqual(sockets.at(-1).url, 'wss://control.test.invalid:8443/echo', 'no answer: the saved one');
presses.stop(streamId); await settle();
let opened = sockets.length;
await presses.start(stream, quietRow);
assert.deepStrictEqual([sockets.length, timers.map((t) => t.ms)], [opened, [600000]], 'no address anywhere: asked again in ten minutes, no socket to nowhere');
presses.stop(streamId); timers.length = 0;
page = async () => 'wss://:not an address';
presses._set({ Socket: class { constructor(url) { new URL(url); } } });
await presses.start(stream, quietRow);
assert.deepStrictEqual(timers.map((t) => t.ms), [600000], 'an address nothing can open: the same, and nothing is thrown');
presses._set({ Socket: StubSocket });
presses.stop(streamId); timers.length = 0;
let answer; page = () => new Promise((ok) => { answer = ok; });
const slow = presses.start(stream, row);
for (let i = 0; i < 200 && !answer; i++) await tick();
presses.stop(streamId); answer('wss://late.test.invalid/echo');
assert.strictEqual(await slow, null);
assert.deepStrictEqual([sockets.length, timers.length, presses.listeners.size], [opened, 0, 0], 'the stream ended while RobotStreamer answered: no socket');
page = async () => '';
const before = sockets.length;

// ── LIVE_DRILL: no socket ever ───────────────────────────────────────────────────────────────────
drill.enabled = true;
assert.strictEqual(await presses.start(stream, await db.getRobotStreamerIntegrationBySlot(1, slotId)), null);
await svc.startForStream(stream);
await settle();
drill.enabled = false;
assert.strictEqual(sockets.length, before, 'a drill opens no socket');

// Turned off while live: the socket closes.
await presses.start(stream, await db.getRobotStreamerIntegrationBySlot(1, slotId));
const last = sockets[sockets.length - 1];
assert.strictEqual((await call('PUT', P, 1, { ...choice, on: false })).status, 200);
await settle();
assert.ok(last.closed && presses.listeners.size === 0, 'turned off: the socket closes');

server.close();
quiet('rs-presses: ok');
process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
