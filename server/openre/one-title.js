'use strict';
/**
 * One title everywhere (the Go live panel's Restreams part, public/js/broadcast-workspace.js _glOneTitle): the title
 * and category a streamer gives a slot also go to their Twitch and Kick, through OpenRestream's
 * PUT /api/v1/streams/:id/channel-info (its server/channel/info.js), in their name (X-OV-Subject), with the connected
 * account's `channel` right.
 *
 * Off behind the switches that already exist: OpenRestream configured here (OPENRE_URL), the person's restreams going
 * through it (restream-by.js), and OPENRE_CHANNEL_INFO with OPENRE_ACCOUNTS there (it answers 404 while off). Then off
 * for each person until they switch it on (users.one_title, migration 0115).
 *  - Only the slot owner's own change goes (their edit, their Auto title, their API token, going live): never staff's.
 *  - Sent as they wrote it: nothing is added (no site is named on Twitch: its simulcast rules).
 *  - Once per change: what was sent is not sent again (the Go live page saves the title with every setting). Going live
 *    sends again only what did not reach every platform; a call that got no answer is tried with the next change.
 *    One person's sends go in order.
 *  - A slot that is not on air while another of theirs is does not change the channel the live one is using.
 *  - Never two writers: while it is on, Live's own Keep title rests on PLATFORMS (profiles-elsewhere keepTitle).
 * What each platform said the last time is kept for the panel, in memory (a restart forgets it, nothing else).
 *  - Unsure: a platform with no category of that exact name keeps its own and offers up to 5 of its own; the person
 *    picks one under its row (pick()), and only that one goes, as `category_ids` for that platform alone.
 *    The offer stays under its row until that platform has a category for the name (a title-only change keeps it).
 *  - The title and the category are each kept with the platforms they have not reached yet: a pick settles only that
 *    platform's category, so going live still sends a title one of them missed, and only that.
 *  - Switched off and on again: the next change goes, even the same words; only a category still waiting for picks is
 *    kept with its offers, so the picks made after switching on again count and going live does not send it again.
 */
const db = require('../db/database');
const client = require('./openre-client');

const PLATFORMS = ['twitch', 'kick'];
const NAMES = { twitch: 'Twitch', kick: 'Kick' };
const STATES = ['set', 'unchanged', 'unsure', 'not_connected', 'no_right', 'connect_again', 'unavailable', 'failed'];
const TTL_MS = { on: 5 * 60000, off: 60000, away: 15000 };
const CHOICES = 5;
const PLATFORM_ID = /^[0-9]{1,20}$/;   // a platform's category id, as OpenRestream takes it
let opened = null;            // { value: on | off | away, at }: whether OpenRestream has it switched on
const sent = new Map();       // user → { title, category, missed: { title, category }, picked, offered }: what was sent,
                              // the platforms each field has not reached yet, the ids picked for that category, and
                              // (switched off and on again) the category still waiting for picks, not yet sent again
const last = new Map();       // user → { at, slot_id, title, category, platforms }
const tails = new Map();      // user → the end of their queue of sends

/** 'on', 'off' (OpenRestream's GET /api/v1/categories is 404 while it is off there) or 'away' (no answer just now:
 *  not the same as off, so a person's switch stays on and Keep title keeps resting). */
async function open() {
    if (opened && Date.now() - opened.at < TTL_MS[opened.value]) return opened.value;
    let value;
    try { value = (await client.request('GET', '/api/v1/categories?q=')) ? 'on' : 'away'; } catch (err) { value = err && err.status === 404 ? 'off' : 'away'; }
    opened = { value, at: Date.now() };
    return value;
}

/** The person's subject when the switch is theirs to see at all (even while OpenRestream is away), else null. */
async function reachable(userId) {
    if (!client.enabled()) return null;
    if (await require('./restream-by').restreamBy(userId) !== 'openre') return null;
    const subject = await require('../auth/identity-sync').subjectOf(userId);
    return subject && await open() !== 'off' ? subject : null;
}

async function switchedOn(userId) {
    if (!client.enabled()) return false;
    const row = await db.get('SELECT one_title FROM users WHERE id = ?', [Number(userId)]);
    return !!(row && row.one_title);
}

/** The platforms One title writes for this person right now: there Keep title rests. [] while it is off. */
async function rests(userId) {
    return await switchedOn(userId) && await reachable(userId) ? [...PLATFORMS] : [];
}

/** For the panel: null when the switch is not shown, else { on, platforms, last, away }. */
async function stateOf(userId) {
    if (!await reachable(userId)) return null;
    return { on: await switchedOn(userId), platforms: PLATFORMS.map((p) => NAMES[p]), last: last.get(Number(userId)) || null, away: await open() === 'away' };
}

async function setOn(userId, on) {
    if (!await reachable(userId)) throw Object.assign(new Error('One title everywhere is not open yet.'), { status: 503, code: 'one_title.off' });
    if (on && await open() === 'away') throw Object.assign(new Error('Twitch and Kick cannot be reached just now. Try again in a minute.'), { status: 503, code: 'one_title.away' });
    await db.run('UPDATE users SET one_title = ? WHERE id = ?', [!!on, Number(userId)]);
    if (!on) await inTurn(userId, () => forget(Number(userId)));   // after a send still on its way, not before it
    return stateOf(userId);
}

/** Switched off: when it is on again the next change goes, even the same words. Only a category that still waits for
 *  a platform's pick is kept, with those platforms and the ids picked so far: its offers stay under their rows, and a
 *  pick made after switching on again counts (going live does not ask that platform for the name again). */
function forget(userId) {
    const had = sent.get(userId);
    const category = had && (had.category || had.offered);
    const waiting = category ? (had.missed.category || []) : [];
    if (waiting.length) sent.set(userId, { missed: { category: [...waiting] }, picked: { ...had.picked }, offered: category });
    else sent.delete(userId);
}

const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** What went wrong with the whole call, in plain words, for each platform. */
function refused(err) {
    const code = err && err.code;
    const message = code === 'validation.title' ? 'It takes a title of 1 to 140 characters. Nothing changed there.'
        : code === 'validation.category' ? 'It takes a category of 1 to 100 characters. Nothing changed there.'
            : err && err.status === 404 ? 'One title everywhere is off just now. Nothing changed there.'
                : 'It could not be reached just now. Nothing changed there; the next change tries again.';
    return PLATFORMS.map((platform) => ({ platform, name: NAMES[platform], state: 'failed', message: `${NAMES[platform]}: ${message}`, connect_url: null }));
}

/** Where the platform was unsure: what was asked, and the up to 5 of its own categories it offered, else null. */
function unsureOf(a) {
    const offered = a && a.unsure && Array.isArray(a.unsure.choices) ? a.unsure.choices : [];
    const choices = offered.filter((c) => c && PLATFORM_ID.test(String(c.id)) && text(c.name, 100))
        .slice(0, CHOICES).map((c) => ({ id: String(c.id), name: text(c.name, 100) }));
    return choices.length ? { asked: text(a.unsure.asked, 100), choices } : null;
}

function rowsOf(answer) {
    const theirs = Array.isArray(answer && answer.platforms) ? answer.platforms : [];
    const { connectUrl } = require('./accounts');
    return PLATFORMS.map((platform) => {
        const a = theirs.find((x) => x && x.platform === platform);
        if (!a) return null;
        const state = STATES.includes(a.state) ? a.state : 'failed';
        return { platform, name: NAMES[platform], state, message: text(a.message, 300) || `${NAMES[platform]} gave no answer.`,
            connect_url: ['not_connected', 'no_right', 'connect_again'].includes(state) ? connectUrl(a.connect_url, platform) : null,
            ...(unsureOf(a) || {}) };
    }).filter(Boolean);
}

/** The slot's stream on OpenRestream, or null: none there, or another of theirs is on air (it keeps the channel). */
async function streamOf(userId, slotId) {
    const onAir = await db.all('SELECT managed_stream_id FROM streams WHERE user_id = ? AND is_live = 1', [userId]);
    if (onAir.length && !onAir.some((s) => Number(s.managed_stream_id) === Number(slotId))) return null;
    const def = await client.streamForSlot(slotId).catch(() => null);
    return def && typeof def.id === 'string' && def.id ? def : null;
}

const took = (p) => !!p && (p.state === 'set' || p.state === 'unchanged');
/** Whether this platform's answer means the field reached it: a category it was unsure of did not (the title did). */
const reached = (p, field) => took(p) && (field === 'title' || !p.choices);

async function sendNow(slot, change, again) {
    const userId = Number(slot.user_id);
    if (!await switchedOn(userId)) return null;
    const subject = await reachable(userId);
    if (!subject) return null;
    const had = sent.get(userId) || { missed: {}, picked: {} };
    const body = {};
    const title = text(change.title, 140);
    const category = text(change.category, 100);
    const fresh = (field, v) => v && (v !== had[field] || (again && (had.missed[field] || []).length > 0));
    if (fresh('title', title)) body.title = title;
    if (fresh('category', category)) body.category = category;
    if (!Object.keys(body).length) return null;
    // The same category again: a platform that had one picked for it gets that one, not the name it was unsure of.
    const same = had.category || had.offered;   // the category those ids were picked for (kept through off and on)
    if (body.category && body.category === same && Object.keys(had.picked).length) body.category_ids = { ...had.picked };
    const def = await streamOf(userId, slot.id);
    if (!def) return null;
    let platforms;
    try {
        platforms = rowsOf(await client.request('PUT', `/api/v1/streams/${encodeURIComponent(def.id)}/channel-info`, { body, subject }));
        const next = { ...had, missed: { ...had.missed }, picked: body.category && body.category !== same ? {} : had.picked };
        if (body.category) delete next.offered;   // a category sent again replaces the one kept from before the switch
        for (const f of ['title', 'category']) {
            if (!body[f]) continue;
            next[f] = body[f];
            next.missed[f] = PLATFORMS.filter((name) => !reached(platforms.find((p) => p.platform === name), f));
        }
        sent.set(userId, next);
    } catch (err) {
        platforms = refused(err);
    }
    // No category in this change: an offer still waiting for a pick stays under its row.
    const was = last.get(userId);
    const waits = (sent.get(userId) || had).missed.category || [];
    if (!body.category && was && was.slot_id === Number(slot.id)) {
        platforms = platforms.map((p) => {
            const before = was.platforms.find((b) => b.platform === p.platform);
            if (p.choices || !before || !before.choices || !waits.includes(p.platform)) return p;
            const why = before.asked ? ` It has no category called "${before.asked}": pick one of its own.` : ' Pick one of its own categories.';
            return { ...p, message: `${p.message}${why}`, asked: before.asked, choices: before.choices };
        });
    }
    const out = { at: new Date().toISOString(), slot_id: Number(slot.id), title: body.title || null, category: body.category || null, platforms };
    last.set(userId, out);
    return out;
}

/**
 * A change of a slot's title or category: { title?, category? }; by = who made it; again: going live. → what each
 * platform said, or null when nothing was sent (not the owner, switched off, nothing new, another slot on air, no
 * stream there).
 */
function send(slot, change = {}, { by, again = false } = {}) {
    if (!slot || !slot.id || !slot.user_id || by == null || Number(by) !== Number(slot.user_id)) return Promise.resolve(null);
    return inTurn(slot.user_id, () => sendNow(slot, change, again));
}

/** One person's calls to OpenRestream, one after another. */
function inTurn(userId, fn) {
    const key = Number(userId);
    const run = (tails.get(key) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
}

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

async function pickNow(userId, platform, id) {
    const was = last.get(userId);
    const row = was && was.platforms.find((p) => p.platform === platform);
    const choice = row && Array.isArray(row.choices) ? row.choices.find((c) => c.id === id) : null;
    if (!choice) throw refuse(409, 'one_title.no_choice', 'That choice is gone. Set the category again to get new ones.');
    if (!await switchedOn(userId)) throw refuse(503, 'one_title.off', 'One title everywhere is off. Switch it on first.');
    const subject = await reachable(userId);
    if (!subject) throw refuse(503, 'one_title.off', 'One title everywhere is not open yet.');
    const slot = await db.get('SELECT id, user_id FROM managed_streams WHERE id = ?', [was.slot_id]);
    const def = slot && Number(slot.user_id) === userId ? await streamOf(userId, slot.id) : null;
    if (!def) throw refuse(409, 'one_title.no_stream', 'Another of your streams is live, or this one is gone. Nothing changed.');
    let now;
    try {
        const answer = await client.request('PUT', `/api/v1/streams/${encodeURIComponent(def.id)}/channel-info`, { body: { category_ids: { [platform]: id } }, subject });
        now = rowsOf(answer).find((p) => p.platform === platform) || refused(null).find((p) => p.platform === platform);
    } catch (err) {
        now = refused(err).find((p) => p.platform === platform);
    }
    if (now.state === 'set') now = { platform, name: NAMES[platform], state: 'set', message: `${NAMES[platform]} has the category ${choice.name}.`, connect_url: null };
    else if (now.state !== 'unchanged' && !now.choices) now = { ...now, asked: row.asked, choices: row.choices };   // to pick again
    const platforms = last.get(userId).platforms.map((p) => (p.platform === platform ? now : p));
    last.set(userId, { ...last.get(userId), at: new Date().toISOString(), platforms });
    // This platform has a category now: going live does not ask it again for the name it was unsure of. Only its
    // category is settled; a title it missed before still goes.
    // Picked after switching off and on again: the category kept from before is the one sent (its title is not, so a
    // title still goes with the next change).
    const had = sent.get(userId);
    if (had && took(now)) {
        const { offered, ...rest } = had;
        sent.set(userId, { ...rest, category: had.category || offered, missed: { ...had.missed, category: (had.missed.category || []).filter((p) => p !== platform) },
            picked: { ...had.picked, [platform]: id } });
    }
    return stateOf(userId);
}

/** The person picks one of the categories a platform offered when it was unsure: it goes to that platform alone. */
function pick(userId, platform, id) {
    if (!PLATFORMS.includes(platform) || typeof id !== 'string' || !PLATFORM_ID.test(id)) {
        return Promise.reject(refuse(400, 'one_title.pick', 'Pick one of the categories shown.'));
    }
    return inTurn(userId, () => pickNow(Number(userId), platform, id));
}

function _reset() { opened = null; sent.clear(); last.clear(); tails.clear(); }

module.exports = { send, pick, rests, stateOf, setOn, open, PLATFORMS, _reset };
