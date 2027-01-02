'use strict';
/**
 * Captions out (LIVE_CAPTIONS_OUT=1, off by default): the final caption lines Live shows its own viewers (browser
 * voices and server captions, both through broadcast-server.js _relayCaption) are sent on to the stream's OpenRestream
 * session, PUT /api/v1/sessions/:id/captions (grant openre.session.captions), so the places there that take captions
 * (Twitch, YouTube…) show them too. OpenRestream keeps them a minute and its restream worker puts them on the places.
 *
 *   take(streamId, cue, { owner, saidAtMs })  one cue as relayed to viewers; only a final line with words is kept
 *   stop(streamId)                  captions off, a new broadcaster or the stream's end: what waits is dropped
 *
 * A line is { at, text, lang }. `at` is when it was said, in wall-clock ms: a cue's t0_ms/t1_ms count from its
 * engine's start, so the stream keeps that start's time (the earliest now − t1_ms of its cues: a cue never arrives
 * before its end was said) and a line is that start + t0_ms, later than the one before it. `lang` is the cue's own
 * language, or the channel's language when the engine does not say (browser voices never do). A stream from an encoder
 * (ai/encoder-captions.js) gives `saidAtMs`, the wall-clock time its transcript says the line was said: that is `at`.
 *
 * Lines wait up to BATCH_MS and go BATCH_MAX at a time, one request per stream at a time, each line once: a batch that
 * fails or is too slow (DEADLINE_MS) is not sent again, and after a failure the stream waits PAUSE_MS. At most
 * MAX_WAITING lines wait; the oldest go first. Nothing of it reaches the stream, the viewers or Live's own captions:
 * every step runs after the relay, in its own promise, and never throws. Nothing is sent for a stream without an
 * OpenRestream session. The words are never logged: a failure logs its status once, when it changes.
 */
const client = () => require('./openre-client');   // loaded at the first line, not with broadcast-server.js

const BATCH_MS = 1000;
const BATCH_MAX = 20;
const MAX_WAITING = 50;         // OpenRestream's MAX_LINES per request
const DEADLINE_MS = 3000;
const PAUSE_MS = 5000;
const LOOKUP_MS = 10000;        // how long the session and the subject found for a stream are kept
const RESTART_MS = 30000;       // a line this far behind its arrival means the engine started again
const CUE_LANG = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;

const streams = new Map();      // Live stream id → { origin, last, waiting, timer, busy, pausedUntil, looked, owner, note }
let hooks = null;               // tests: { now, after, sessionFor, subjectOf, languageOf, put, log }

const enabled = () => process.env.LIVE_CAPTIONS_OUT === '1' && client().enabled();
const now = () => (hooks && hooks.now ? hooks.now() : Date.now());
const log = (msg) => (hooks && hooks.log ? hooks.log(msg) : console.log(msg));

function after(ms, fn) {
    if (hooks && hooks.after) return hooks.after(ms, fn);
    const t = setTimeout(fn, ms);
    if (t.unref) t.unref();
    return () => clearTimeout(t);
}

/** The stream's OpenRestream session: the one Live feeds, or the one it mirrors (OBS into OpenRestream). */
async function sessionFor(streamId) {
    if (hooks && hooks.sessionFor) return hooks.sessionFor(streamId);
    const fed = require('./live-feed').sessionOf(streamId);
    if (fed) return fed;
    const row = await require('./mirror').sessionForStream(streamId);
    return row && row.state === 'live' ? row.session_id : null;
}
const subjectOf = (owner) => (hooks && hooks.subjectOf ? hooks.subjectOf(owner) : require('../auth/identity-sync').subjectOf(owner));
const languageOf = (owner) => (hooks && hooks.languageOf ? hooks.languageOf(owner) : require('../i18n/translate').channelLanguage(owner));
const put = (sessionId, lines, subject) => (hooks && hooks.put ? hooks.put(sessionId, lines, subject)
    : client().putCaptions(sessionId, lines, { subject, deadlineMs: DEADLINE_MS }));

/** When a cue was said, in wall-clock ms (see the header). A stream from an encoder says it (`saidAtMs`). */
function timeOf(s, cue, t, saidAtMs) {
    if (Number.isSafeInteger(saidAtMs) && saidAtMs > 0) {
        s.last = Math.max(Math.min(saidAtMs, t), s.last + 1);
        return s.last;
    }
    const t0 = Math.max(0, Number(cue.t0_ms) || 0);
    const t1 = Math.max(t0, Number(cue.t1_ms) || t0);
    const start = t - t1;
    if (s.origin === null || start < s.origin || s.origin + t0 < t - RESTART_MS) s.origin = start;
    const at = Math.max(Math.min(s.origin + t0, t), s.last + 1);
    s.last = at;
    return at;
}

function take(streamId, cue, { owner, saidAtMs } = {}) {
    try {
        if (!enabled() || !cue || cue.final === false || typeof cue.text !== 'string' || !cue.text.trim()) return false;
        const id = String(streamId);
        let s = streams.get(id);
        if (!s || s.owner !== owner) {
            if (s) stop(id);
            s = { origin: null, last: 0, waiting: [], timer: null, timerAt: 0, busy: false, pausedUntil: 0, looked: null, owner, note: null };
            streams.set(id, s);
        }
        const lang = typeof cue.lang === 'string' && CUE_LANG.test(cue.lang) ? cue.lang : null;
        s.waiting.push({ at: timeOf(s, cue, now(), saidAtMs), text: cue.text, lang });
        if (s.waiting.length > MAX_WAITING) s.waiting.splice(0, s.waiting.length - MAX_WAITING);
        schedule(id, s, s.waiting.length >= BATCH_MAX ? 0 : BATCH_MS);
        return true;
    } catch { return false; }
}

function schedule(id, s, ms) {
    if (s.busy) return;
    const at = now() + Math.max(ms, s.pausedUntil - now());
    if (s.timer && s.timerAt <= at) return;
    if (s.timer) s.timer();
    s.timerAt = at;
    s.timer = after(at - now(), () => {
        s.timer = null;
        flush(id, s).catch(() => {});
    });
}

/** The session, the person's subject and the channel's language for a stream, looked up at most every LOOKUP_MS and
 *  again after a failure; a new broadcaster (take) or captions off (stop) start from nothing. A miss (no session or no
 *  subject yet) is not kept: the session is often found a moment after the first line (the feed attaches after the
 *  captions start), and the lines said after that must go, those said while the lookup waits too (only the lines that
 *  waited for the miss are dropped: flush takes them off the queue before looking up). */
async function lookup(id, s) {
    if (s.looked && now() - s.looked.at < LOOKUP_MS) return s.looked;
    const [sessionId, subject, lang] = await Promise.all([
        Promise.resolve(sessionFor(Number(id))).catch(() => null),
        Promise.resolve(s.owner ? subjectOf(s.owner) : null).catch(() => null),
        Promise.resolve(s.owner ? languageOf(s.owner) : null).catch(() => null),
    ]);
    const looked = { at: now(), sessionId: sessionId || null, subject: subject || null, lang: typeof lang === 'string' && CUE_LANG.test(lang) ? lang : null };
    s.looked = looked.sessionId && looked.subject ? looked : null;
    return looked;
}

function note(id, s, what) {
    if (s.note === what) return;
    s.note = what;
    log(`[OpenRe.Stream] captions of stream ${id}: ${what}`);
}

async function flush(id, s) {
    if (streams.get(id) !== s || !s.waiting.length) return;
    if (!enabled()) { s.waiting = []; return; }             // switched off meanwhile
    s.busy = true;
    try {
        // What waits leaves the queue before the lookup: a miss drops only those lines, and the ones said during the
        // lookup (the feed may attach meanwhile) wait for their own batch.
        const taken = s.waiting;
        s.waiting = [];
        const { sessionId, subject, lang } = await lookup(id, s);
        if (streams.get(id) !== s) return;
        if (!sessionId || !subject) return;                          // no OpenRestream session: nothing is sent
        const batch = taken.splice(0, BATCH_MAX).map((l) => ({ at: l.at, text: l.text, lang: l.lang || lang })).filter((l) => l.lang);
        if (taken.length) {                                          // the rest goes first in the next batch
            s.waiting = taken.concat(s.waiting);
            if (s.waiting.length > MAX_WAITING) s.waiting.splice(0, s.waiting.length - MAX_WAITING);
        }
        if (!batch.length) return;
        try {
            const r = await put(sessionId, batch, subject);
            const out = (r && r.left_out && r.left_out.length) ? `sent, ${r.left_out.length} left out there` : 'sent';
            note(id, s, out);
        } catch (err) {
            s.pausedUntil = now() + PAUSE_MS;
            s.looked = null;    // the session may have ended there: look again before the next batch
            const code = err && typeof err.code === 'string' && /^[a-z0-9._-]{1,64}$/i.test(err.code) ? ` ${err.code}` : '';
            note(id, s, `not sent (${(err && err.status) || 'no answer'}${code})`);
        }
    } finally {
        s.busy = false;
        if (streams.get(id) === s && s.waiting.length) schedule(id, s, s.waiting.length >= BATCH_MAX ? 0 : BATCH_MS);
    }
}

function stop(streamId) {
    const id = String(streamId);
    const s = streams.get(id);
    if (!s) return;
    streams.delete(id);
    s.waiting = [];
    if (s.timer) { s.timer(); s.timer = null; }
}

function _hooks(h) { hooks = h || null; streams.clear(); }

module.exports = { take, stop, enabled, BATCH_MS, BATCH_MAX, MAX_WAITING, DEADLINE_MS, PAUSE_MS, _hooks, _streams: streams };
