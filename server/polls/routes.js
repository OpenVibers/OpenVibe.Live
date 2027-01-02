'use strict';
/**
 * Everybody plays (design "One system for every outside platform", Further 2): one poll a stream, counted by
 * OpenRestream (its server/polls.js: "!1", "1", "left" or an emote from every chat it reads, each person once) and by
 * the buttons under the player here. Live keeps no poll and no vote: it asks OpenRestream in the streamer's name to
 * start and end one, and passes on a signed-in person's vote as theirs.
 *
 * Off unless LIVE_POLLS=1 with OpenRestream configured (OpenRestream needs OPENRE_POLLS=on): every route answers 404.
 * For each slot off until its streamer switches it on (managed_streams.everybody_plays, migration 0116).
 *
 *   GET  /api/polls/stream/:id        whoever may see the stream: { on, poll } — the running poll, or the last one for a
 *                                     minute after its end: { id, question, state, options: [{ n, label, votes }],
 *                                     total, ends_at, ended_at, anon_votes }. Nobody's name, only how many. anon_votes:
 *                                     OpenRestream counts anons' votes (its poll says how many are anons' only then;
 *                                     one before that refuses them), so the page offers an anon the buttons.
 *   GET  /api/polls/channel/:username the same for the OBS overlay (/obs/poll/<username>[/<slot>], ?slot=<id or name>)
 *   POST /api/polls/:pollId/votes     { choice: 1…, stream: <id> } (?slot= as the page): a signed-in person as themselves, an
 *                                     anon as "anon:<opaque>" (an HMAC over the poll and the address: one connection one
 *                                     vote, no address leaves Live, two polls cannot be tied together). Not an API token,
 *                                     nobody banned here or by address; 20 a minute an address. A new vote replaces theirs.
 *   POST /api/polls/slot/:id          the streamer, while live: { question, options: [2–5], seconds: 60 | 120 | 300 }
 *   POST /api/polls/slot/:id/end      the streamer ends it now
 *
 * The stream's chat is told through chat-delivery (a system line, OpenVibe.Chat): the question and how to vote when it
 * starts, the result once Live sees it ended (any read up to ten minutes after the end, not only while the page still
 * shows it). Each line has its own key, so Chat keeps it once when two processes send it; a line Chat did not take
 * (chat-client gave up) is sent again on a read 30 s later, and the start line on any read while the poll runs.
 */
const crypto = require('crypto');
const express = require('express');
const db = require('../db/database');
const { requireAuth, optionalAuth } = require('../auth/auth');
const client = require('../openre/openre-client');
const { unlistedStreamClosed, STREAM_GATE_SQL } = require('../streaming/stream-gate');

const POLL_ID = /^pol_[0-9A-HJKMNP-TV-Z]{26}$/;
const SECONDS = [60, 120, 300];
const KEEP_MS = 60 * 1000;       // the result stays on the page this long
const FRESH_MS = 1500;           // every viewer of a stream shares one read this long
const DEF_MS = 5 * 60 * 1000;    // a slot's OpenRestream definition, remembered
const TELL_MS = 10 * 60 * 1000;  // a result is told on a read up to this long after the end, never an old poll's
const RETELL_MS = 30 * 1000;     // a line Chat did not take is sent again on a read after this
const settings = { now: () => Date.now() };   // tests move the clock

const on = () => process.env.LIVE_POLLS === '1' && client.enabled();
const reads = new Map();   // Live stream id → { at, promise }
const defs = new Map();    // slot id → { at, id }

const told = new Map();    // `${poll id}:start|result` → 'sending' | 'sent' | again-after (ms): this process's lines

/** The result in words: "Dust wins with 3 of 5 votes.", a tie, or no votes. */
function resultWords(p) {
    const votes = (n) => `${n} ${n === 1 ? 'vote' : 'votes'}`;
    if (!p.total) return 'No votes.';
    const top = Math.max(...p.options.map((o) => o.votes));
    const won = p.options.filter((o) => o.votes === top);
    return won.length > 1 ? `A tie: ${won.map((o) => o.label).join(' and ')}, ${votes(top)} each.` : `${won[0].label} wins with ${top} of ${votes(p.total)}.`;
}

/** One line in the stream's chat: "Which map next? Type 1 for Dust, 2 for Inferno", then the result. Once each: marked
 *  sent only when Chat took it (or refused it for good: a 4xx, a 409 for a key it already holds); otherwise a later read
 *  sends it again with the same key and the same body, so Chat still keeps it once. */
function tell(stream, p, what) {
    const key = `${p.id}:${what}`;
    const was = told.get(key);
    if (was === 'sending' || was === 'sent' || (typeof was === 'number' && was > settings.now()) || !stream || !stream.user_id) return;
    told.delete(key);
    told.set(key, 'sending');
    if (told.size > 2000) told.delete(told.keys().next().value);
    const message = what === 'start' ? `📊 ${p.question} Type ${p.options.map((o) => `${o.n} for ${o.label}`).join(', ')}`
        : `📊 ${p.question} ${resultWords(p)}`;
    const again = () => { if (told.get(key) === 'sending') told.set(key, settings.now() + RETELL_MS); };
    require('../chat/chat-delivery').messageOutcome({ stream_id: Number(stream.id), channel_user_id: Number(stream.user_id), user_id: null,
        username: 'Ask everybody', message: message.slice(0, 480), message_type: 'system',
        metadata: { kind: 'poll', poll_id: p.id, state: p.state }, key: `poll:${key}` })
        .then((r) => { if (r && (r.ok || r.terminal || (r.status >= 200 && r.status < 300))) told.set(key, 'sent'); else again(); }, again);
}

// The address as Live reads it behind Cloudflare and nginx (index.js: trust proxy), as one form for IPv4.
const addressOf = (req) => String(req.ip || '').replace(/^::ffff:(?=\d+\.)/, '');
/** An anon's voter for this poll: nothing about the address in it, and another poll gets another one. */
const anonVoter = (pollId, req) => `anon:${crypto.createHmac('sha256', String(require('../config').jwt.secret))
    .update(`poll-anon:${pollId}:${addressOf(req)}`).digest('base64url')}`;

class PollError extends Error { constructor(status, message) { super(message); this.status = status; } }

/** The poll as the page draws it, or null (none, not OpenRestream's shape, or ended more than keep ago). */
function shown(p, keep = KEEP_MS) {
    if (!p || !POLL_ID.test(String(p.id)) || !Array.isArray(p.options)) return null;
    const open = p.state === 'open';
    if (!open && !(Date.parse(p.ended_at) > settings.now() - keep)) return null;
    const options = p.options.map((o, i) => ({ n: i + 1, label: String(o.label || '').slice(0, 40), votes: Math.max(0, Number(o.votes) || 0) }));
    return { id: p.id, question: String(p.question || '').slice(0, 200), state: open ? 'open' : 'ended', options,
        total: options.reduce((a, o) => a + o.votes, 0), ends_at: p.ends_at || null, ended_at: open ? null : p.ended_at || null,
        // An OpenRestream that counts anons says how many of the total are theirs; one that refuses them says nothing.
        anon_votes: typeof p.anons === 'number' };
}

async function definitionOf(slotId) {
    const d = defs.get(slotId);
    if (d && settings.now() - d.at < (d.id ? DEF_MS : 30000)) return d.id;
    let def;
    try { def = await client.streamForSlot(slotId); } catch { throw new PollError(502, 'Polls cannot be reached right now. Try again in a moment.'); }
    const id = def && typeof def.id === 'string' ? def.id : null;
    defs.set(slotId, { at: settings.now(), id });
    return id;
}

/** OpenRestream's answer, or a PollError in plain words. */
async function ask(method, path, body, subject) {
    try {
        return await client.request(method, path, { body, subject });
    } catch (err) {
        if (err.code === 'openre.polls_off') throw new PollError(404, 'Polls are not on here.');
        if (err.code === 'openre.poll_running') throw new PollError(409, 'A poll is running: end it first.');
        if (err.code === 'openre.poll_ended') throw new PollError(409, 'This poll has ended.');
        if (err.code === 'openre.poll_choice') throw new PollError(400, 'Pick one of the answers.');
        if (err.code === 'openre.voter_missing') throw new PollError(409, 'Sign in to vote here for now.');   // an OpenRestream without anon votes
        if (err.code === 'openre.poll_anons_full') throw new PollError(429, 'This poll is full for people without an account. Sign in to vote.');
        if (err.code === 'openre.poll_not_found') throw new PollError(404, 'There is no such poll.');
        if (err.status === 400 && err.code === 'openre.poll_invalid') throw new PollError(400, err.message);
        throw new PollError(502, 'Polls cannot be reached right now. Try again in a moment.');
    }
}

async function current(stream) {
    const slot = stream.managed_stream_id ? await db.get('SELECT everybody_plays FROM managed_streams WHERE id = ?', [stream.managed_stream_id]) : null;
    if (!slot || !slot.everybody_plays) return { on: false, poll: null };
    const def = await definitionOf(stream.managed_stream_id);
    if (!def) return { on: false, poll: null };
    const r = await ask('GET', `/api/v1/streams/${encodeURIComponent(def)}/polls/current`);
    const poll = shown(r && r.poll);
    if (poll && poll.state === 'open') tell(stream, poll, 'start');   // again, if Chat did not take it at the start
    else {
        const ended = shown(r && r.poll, TELL_MS);   // read after the page stopped showing it: told all the same
        if (ended && ended.state === 'ended') tell(stream, ended, 'result');
    }
    return { on: true, poll };
}

function read(stream) {
    const hit = reads.get(stream.id);
    if (hit && settings.now() - hit.at < FRESH_MS) return hit.promise;
    const promise = current(stream);
    reads.set(stream.id, { at: settings.now(), promise });
    promise.catch(() => reads.delete(stream.id));
    if (reads.size > 1000) reads.delete(reads.keys().next().value);
    return promise;
}

/** The slot the streamer names, its live stream and their subject; a PollError otherwise. */
async function mySlot(req) {
    if (req.authSource === 'api_token') throw new PollError(403, 'Sign in to run a poll.');
    const slot = await db.getManagedStreamById(Number(req.params.id) || 0);
    if (!slot || Number(slot.user_id) !== Number(req.user.id)) throw new PollError(404, 'Stream not found.');
    if (!slot.everybody_plays) throw new PollError(409, 'Switch on "Ask everybody" for this stream first (Go live, Stream settings).');
    const stream = await db.get('SELECT id, user_id FROM streams WHERE managed_stream_id = ? AND is_live = 1 ORDER BY id DESC LIMIT 1', [slot.id]);
    if (!stream) throw new PollError(409, 'Go live first.');
    const def = await definitionOf(slot.id);
    if (!def) throw new PollError(409, 'Polls work once your restreams go through OpenRestream.');
    const subject = await require('../auth/identity-sync').subjectOf(req.user.id);
    if (!subject) throw new PollError(409, 'Your account is not linked to OpenVibe.Network yet.');
    return { slot, stream, def, subject };
}

/** A poll as the streamer typed it: a PollError in plain words, or { question, options, seconds }. */
function checked(b) {
    const question = typeof b.question === 'string' ? b.question.replace(/\s+/g, ' ').trim() : '';
    if (!question || question.length > 200) throw new PollError(400, 'Write a question of at most 200 characters.');
    const options = (Array.isArray(b.options) ? b.options : []).map((o) => (typeof o === 'string' ? o.replace(/\s+/g, ' ').trim() : '')).filter(Boolean);
    if (options.length < 2 || options.length > 5 || options.some((o) => o.length > 40)) throw new PollError(400, 'Give 2 to 5 answers of at most 40 characters each.');
    if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new PollError(400, 'Two answers are the same.');
    const seconds = Number(b.seconds);
    if (!SECONDS.includes(seconds)) throw new PollError(400, 'Choose 1, 2 or 5 minutes.');
    return { question, options, seconds };
}

const router = express.Router();
router.use((req, res, next) => (on() ? next() : res.status(404).json({ error: 'Polls are not on here.' })));
const send = (res, err) => {
    if (err instanceof PollError) return res.status(err.status).json({ error: err.message });
    console.error('[Polls]', err && err.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
};

router.get('/stream/:id', optionalAuth, async (req, res) => {
    try {
        const stream = await db.get(STREAM_GATE_SQL, [Number(req.params.id) || 0]);
        if (!stream || unlistedStreamClosed(req, stream)) return res.status(404).json({ error: 'Stream not found.' });
        res.set('Cache-Control', 'no-store');
        const out = stream.is_live ? await read(stream) : { on: false, poll: null };
        // The streamer's own read carries the address of the OBS overlay, for Copy in the studio.
        if (out.on && req.user && Number(req.user.id) === Number(stream.user_id)) {
            const slot = stream.managed_stream_slug || stream.managed_stream_id;
            return res.json({ ...out, overlay: `/obs/poll/${encodeURIComponent(req.user.username)}/${encodeURIComponent(slot)}` });
        }
        return res.json(out);
    } catch (err) { return send(res, err); }
});

// The OBS overlay (public/obs/poll.html): the channel's live stream, or the slot it names, as its page would open it.
router.get('/channel/:username', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const channel = await db.getChannelByUsername(String(req.params.username).slice(0, 40));
        if (!channel) return res.status(404).json({ error: 'Stream not found.' });
        const slot = String(req.query.slot || '').trim().slice(0, 80);
        let live = await db.getChannelLiveStreams(channel.user_id, { slot });
        if (slot) live = live.filter((s) => String(s.managed_stream_id) === slot || String(s.managed_stream_slug || '').toLowerCase() === slot.toLowerCase());
        for (const s of live.slice(0, 3)) {
            const stream = await db.get(STREAM_GATE_SQL, [Number(s.id)]);
            if (!stream || unlistedStreamClosed(req, stream)) continue;
            const out = await read(stream);
            if (out.poll || slot) return res.json(out);
        }
        return res.json({ on: live.length > 0, poll: null });
    } catch (err) { return send(res, err); }
});

router.post('/slot/:id', requireAuth, async (req, res) => {
    try {
        const poll = checked(req.body || {});
        const { stream, def, subject } = await mySlot(req);
        const r = await ask('POST', `/api/v1/streams/${encodeURIComponent(def)}/polls`, poll, subject);
        reads.delete(stream.id);
        const started = shown(r && r.poll);
        if (started) tell(stream, started, 'start');
        return res.status(201).json({ poll: started });
    } catch (err) { return send(res, err); }
});

router.post('/slot/:id/end', requireAuth, async (req, res) => {
    try {
        const { stream, def, subject } = await mySlot(req);
        const now = await ask('GET', `/api/v1/streams/${encodeURIComponent(def)}/polls/current`, undefined, subject);
        const p = now && now.poll;
        if (!p || p.state !== 'open' || !POLL_ID.test(String(p.id))) return res.json({ poll: shown(p) });
        const r = await ask('POST', `/api/v1/polls/${p.id}/end`, {}, subject);
        reads.delete(stream.id);
        const ended = shown(r && r.poll);
        if (ended && ended.state === 'ended') tell(stream, ended, 'result');
        return res.json({ poll: ended });
    } catch (err) { return send(res, err); }
});

// One address, at most 20 votes a minute (a vote may change until the end); a restore drill has no limiter timer.
const voteLimit = require('../drill').enabled ? (req, res, next) => next() : require('express-rate-limit')({
    windowMs: 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: addressOf, message: { error: 'Too many votes from here. Wait a minute.' },
});

router.post('/:pollId/votes', voteLimit, optionalAuth, async (req, res) => {
    try {
        if (req.authSource === 'api_token') throw new PollError(403, 'Sign in to vote.');
        if (!POLL_ID.test(req.params.pollId)) throw new PollError(404, 'There is no such poll.');
        const choice = Number(req.body && req.body.choice);
        if (!Number.isInteger(choice) || choice < 1 || choice > 10) throw new PollError(400, 'Pick one of the answers.');
        // The stream the voter watches, as its page opens it; the poll must be the one it runs now.
        const stream = await db.get(STREAM_GATE_SQL, [Number(req.body && req.body.stream) || 0]);
        if (!stream || !stream.is_live || unlistedStreamClosed(req, stream)) throw new PollError(404, 'There is no such poll.');
        const now = await read(stream);
        if (!now.poll || now.poll.id !== req.params.pollId) throw new PollError(404, 'There is no such poll.');
        if (now.poll.state !== 'open') throw new PollError(409, 'This poll has ended.');
        // Banned here or site-wide, by account or by address (what chat and the page check): no vote.
        if (await db.isIpBanned(addressOf(req), stream.id)
            || (req.user && (req.user.is_banned || await db.isUserBanned(req.user.id, stream.id)))) throw new PollError(403, 'You cannot vote here.');
        let voter;
        if (req.user) {
            voter = await require('../auth/identity-sync').subjectOf(req.user.id);
            if (!voter) throw new PollError(409, 'Your account is not linked to OpenVibe.Network yet.');
        } else voter = anonVoter(req.params.pollId, req);
        // As Live, naming the voter: OpenRestream counts them once, with the votes from every chat.
        const r = await ask('POST', `/api/v1/polls/${req.params.pollId}/votes`, { choice, voter });
        return res.json({ counted: true, poll: shown(r && r.poll) });
    } catch (err) { return send(res, err); }
});

function _reset() { reads.clear(); defs.clear(); }
function _forget() { told.clear(); }

module.exports = { router, on, shown, settings, resultWords, _reset, _forget };
