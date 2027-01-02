'use strict';
/**
 * Raid (design "One system for every outside platform", idea 9): a streamer who is live takes everybody watching to
 * the next stream on OpenVibe. A countdown of 30 s that the streamer can stop; at its end the channel page moves the
 * viewers who saw that countdown (public/js/raid.js). Off unless LIVE_RAID=1: every route answers 404.
 *
 *   GET    /api/raid/targets            the streamer: who is live on OpenVibe now, people they follow first, then small
 *                                       streams first. Never an agent stream or an unlisted one, never their own.
 *   GET    /api/raid/stream/:id         whoever may see the stream: { raid } counting, or ended up to a minute ago:
 *                                       { id, state: counting | stopped | go | gone, to, left_ms }
 *   POST   /api/raid/stream/:id         the streamer, while live: { to: <username> } → 201 { raid }
 *   DELETE /api/raid/stream/:id         the streamer stops it during the countdown: nobody goes
 *   GET    /api/raid/incoming           the target, in Go live: raids coming to them, or gone there up to a minute ago:
 *                                       { incoming: [{ id, state: counting | go, from, viewers, left_ms }] }
 *
 * A target somebody cannot raid: not live, an agent or unlisted stream, themselves, one who blocked them (Chat's
 * block state, either way) or banned them here, or one whose channel takes raids from nobody, or only from the people
 * it follows (channels.raids_from). When Chat cannot say, nobody raids (the block is a safety rule). At the end the
 * target is checked again: one that ended is "gone", one that no longer takes this raid stops it, and nobody moves;
 * one that goes says so in the target's chat ("Alex is raiding with 12 people").
 *
 * live.raid.counting / stopped / go on OpenVibe.Events through Live's outbox (server/events/stream-events.js); a
 * countdown whose event could not be queued does not start. The countdown lives in this process, as OpenRestream's
 * does: a restart during it forgets the raid, and nobody is moved.
 */
const express = require('express');
const db = require('../db/database');
const { requireAuth, optionalAuth } = require('../auth/auth');
const { unlistedStreamClosed, STREAM_GATE_SQL } = require('../streaming/stream-gate');

const KEEP_MS = 60 * 1000;
const GATE_MS = 5000;
const settings = { now: () => Date.now(), countdownMs: 30 * 1000 };   // tests move the clock and shorten the countdown
const on = () => process.env.LIVE_RAID === '1';
const raids = new Map();   // stream id → raid
const gates = new Map();   // stream id → { at, row }: every viewer's read of a stream shares one gate row a while

class RaidError extends Error { constructor(status, message) { super(message); this.status = status; } }
const named = (u) => ({ username: u.username, display_name: u.display_name || u.username });

function shown(r) {
    if (!r || !r.id || (r.state !== 'counting' && settings.now() - r.ended_at > KEEP_MS)) return null;   // !id: a start under way
    return { id: r.id, state: r.state, from: r.from, to: r.to, left_ms: Math.max(0, r.go_at - settings.now()) };
}

/** The raids counting on these streams (a channel page's poll): { raids: { <stream id>: { id } } }, or nothing. */
function raidsOf(streams) {
    if (!on()) return {};
    const out = {};
    for (const s of streams || []) { const r = raids.get(Number(s.id)); if (r && r.state === 'counting') out[s.id] = { id: r.id }; }
    return Object.keys(out).length ? { raids: out } : {};
}

/** Of these raiders, the ones the target's channel takes raids from (channels.raids_from); .nobody when it takes none. */
async function takesFrom(targetId, raiderIds) {
    const ch = await db.get('SELECT raids_from FROM channels WHERE user_id = ?', [targetId]);
    const from = (ch && ch.raids_from) || 'everyone';
    const ids = raiderIds.map(Number);
    if (from === 'everyone') return new Set(ids);
    if (from === 'nobody' || !ids.length) return Object.assign(new Set(), { nobody: from === 'nobody' });
    const rows = await db.all(`SELECT streamer_id FROM follows WHERE follower_id = ? AND streamer_id IN (${ids.map(() => '?').join(',')})`, [targetId, ...ids]);
    return new Set(rows.map((f) => Number(f.streamer_id)));
}

/** The target's listed live stream, or a RaidError in plain words. */
async function targetOf(raider, name) {
    const u = typeof name === 'string' && name.trim() ? await db.getUserByUsername(name.trim().replace(/^@/, '').slice(0, 40)) : null;
    if (!u || u.is_banned || u.deleted_at) throw new RaidError(404, 'There is nobody by that name.');
    if (Number(u.id) === Number(raider.id)) throw new RaidError(400, 'That is your own channel.');
    const live = (await db.getLiveStreamsByUserId(u.id)).filter((s) => !s.unlisted);
    if (!live.length) throw new RaidError(409, `${u.display_name || u.username} is not live now.`);
    const blocked = await require('../chat/chat-reads').dmBlocked(raider.id, u.id);
    if (blocked == null) throw new RaidError(503, 'Raids cannot be checked right now. Try again in a moment.');
    if (blocked || await db.isUserBanned(raider.id, live[0].id)) throw new RaidError(403, `${u.display_name || u.username} does not take raids from you.`);
    const from = await takesFrom(u.id, [raider.id]);
    if (!from.has(Number(raider.id))) throw new RaidError(403, `${u.display_name || u.username} ${from.nobody ? 'does not take raids' : 'takes raids only from people they follow'}.`);
    return { user: u, stream: live[0] };
}

async function tell(kind, r, by) {
    const events = require('../events/stream-events');
    const actor = by ? { type: 'user', id: by } : { type: 'service', id: 'live' };
    await db.getDb().tx(async () => {
        const queued = await events.enqueue({ event_type: `live.raid.${kind}`, actor, subject: { type: 'stream', id: String(r.stream_id) }, visibility: 'internal',
            priority: 'important', payload: { raid_id: r.id, stream_id: r.stream_id, state: r.state, from: r.from, to: r.to, viewers: r.viewers, go_at: new Date(r.go_at).toISOString() } });
        if (!queued) throw new Error('events are not sent from here');   // publishing is off: no countdown nobody hears of
    });
    events.kick();
}

async function go(r) {
    if (r.state !== 'counting') return;
    let t = null, why = 'stopped';
    try { t = await targetOf({ id: r.from_user_id }, r.to.username); } catch (e) { if (e && e.status === 409) why = 'gone'; }
    if (r.state !== 'counting') return;   // stopped while it was checked
    r.state = t ? 'go' : why;
    r.ended_at = settings.now();
    await tell(t ? 'go' : 'stopped', r, null).catch((e) => console.warn('[Raid] event not queued:', e && e.message));
    if (!t) return;
    const n = r.viewers;
    await require('../chat/chat-delivery').message({ user_id: null, username: 'OpenVibe.Live', message_type: 'system', stream_id: Number(t.stream.id),
        channel_user_id: Number(t.user.id), key: `raid:${r.id}`,
        message: `${r.from.display_name} is raiding${n > 0 ? ` with ${n} ${n === 1 ? 'person' : 'people'}` : ''}. Say hello!` })
        .catch((e) => console.warn('[Raid] chat line not sent:', e && e.message));
}

async function myStream(req) {
    if (req.authSource === 'api_token') throw new RaidError(403, 'Sign in to raid.');
    const s = await db.get(STREAM_GATE_SQL, [Number(req.params.id) || 0]);
    if (!s || Number(s.user_id) !== Number(req.user.id)) throw new RaidError(404, 'Stream not found.');
    return s;
}

const router = express.Router();
router.use((req, res, next) => (on() ? next() : res.status(404).json({ error: 'Raids are not on here.' })));
const send = (res, err) => {
    if (err instanceof RaidError) return res.status(err.status).json({ error: err.message });
    console.error('[Raid]', err && err.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
};

router.get('/targets', requireAuth, async (req, res) => {
    try {
        const follows = new Set((await db.all('SELECT streamer_id FROM follows WHERE follower_id = ?', [req.user.id])).map((f) => Number(f.streamer_id)));
        const seen = new Set();
        const listed = (await db.getListedStreams()).filter((s) => Number(s.user_id) !== Number(req.user.id) && !seen.has(s.user_id) && seen.add(s.user_id));
        // Nobody whose channel does not take raids from this streamer (channels.raids_from): one read for them all.
        const closed = new Set();
        for (const c of listed.length ? await db.all(`SELECT c.user_id, c.raids_from, EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = c.user_id AND f.streamer_id = ?) AS follows_me
            FROM channels c WHERE c.raids_from <> 'everyone' AND c.user_id IN (${listed.map(() => '?').join(',')})`, [req.user.id, ...listed.map((s) => s.user_id)]) : []) {
            if (c.raids_from === 'nobody' || !c.follows_me) closed.add(Number(c.user_id));
        }
        const live = listed.filter((s) => !closed.has(Number(s.user_id)))
            .map((s) => ({ ...named(s), avatar_url: s.avatar_url || null, title: s.title || '', started_at: s.started_at, viewers: Number(s.viewer_count) || 0, followed: follows.has(Number(s.user_id)) }))
            .sort((a, b) => (b.followed - a.followed) || (a.viewers - b.viewers));
        res.set('Cache-Control', 'no-store');
        return res.json({ live: live.slice(0, 60) });
    } catch (err) { return send(res, err); }
});

router.get('/stream/:id', optionalAuth, async (req, res) => {
    try {
        const id = Number(req.params.id) || 0;
        let g = gates.get(id);
        if (!g || settings.now() - g.at > GATE_MS) { g = { at: settings.now(), row: await db.get(STREAM_GATE_SQL, [id]) }; gates.set(id, g); if (gates.size > 2000) gates.delete(gates.keys().next().value); }
        if (!g.row || unlistedStreamClosed(req, g.row)) return res.status(404).json({ error: 'Stream not found.' });
        res.set('Cache-Control', 'no-store');
        return res.json({ raid: shown(raids.get(id)) });
    } catch (err) { return send(res, err); }
});

router.post('/stream/:id', requireAuth, async (req, res) => {
    try {
        const s = await myStream(req);
        if (!s.is_live) throw new RaidError(409, 'Go live first.');
        const was = raids.get(Number(s.id));
        if (was && (was.state === 'counting' || was.starting)) throw new RaidError(409, 'A raid is counting down already. Stop it first.');
        raids.set(Number(s.id), { starting: true });
        try {
            const t = await targetOf(req.user, req.body && req.body.to);
            const live = await db.get('SELECT viewer_count FROM streams WHERE id = ?', [s.id]);
            const at = settings.now();
            const r = { id: `raid_${s.id}_${at.toString(36)}`, stream_id: Number(s.id), state: 'counting', from: named(req.user), to: { ...named(t.user), stream_id: Number(t.stream.id) },
                from_user_id: Number(req.user.id), to_user_id: t.user.id, viewers: Number(live && live.viewer_count) || 0, go_at: at + settings.countdownMs, ended_at: null };
            const subject = await require('../auth/identity-sync').subjectOf(req.user.id);
            await tell('counting', r, subject).catch(() => { throw new RaidError(503, 'The raid could not start. Try again in a moment.'); });
            raids.set(r.stream_id, r);
            const timer = setTimeout(() => go(r).catch((e) => console.warn('[Raid]', e && e.message)), settings.countdownMs);
            if (timer.unref) timer.unref();
            r.cancel = () => clearTimeout(timer);
            return res.status(201).json({ raid: shown(r) });
        } finally { if (raids.get(Number(s.id)).starting) raids.delete(Number(s.id)); }
    } catch (err) { return send(res, err); }
});

router.get('/incoming', requireAuth, async (req, res) => {
    if (req.authSource === 'api_token') return res.status(403).json({ error: 'Sign in to see raids.' });
    const incoming = [];
    for (const r of raids.values()) {
        const v = Number(r.to_user_id) === Number(req.user.id) && (r.state === 'counting' || r.state === 'go') && shown(r);
        if (v) incoming.push({ id: v.id, state: v.state, from: v.from, viewers: r.viewers, left_ms: v.left_ms });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ incoming });
});

router.delete('/stream/:id', requireAuth, async (req, res) => {
    try {
        const s = await myStream(req);
        const r = raids.get(Number(s.id));
        if (!r || r.state !== 'counting') return res.json({ raid: shown(r) });
        r.cancel();
        r.state = 'stopped';
        r.ended_at = settings.now();
        await tell('stopped', r, await require('../auth/identity-sync').subjectOf(req.user.id)).catch((e) => console.warn('[Raid] event not queued:', e && e.message));
        return res.json({ raid: shown(r) });
    } catch (err) { return send(res, err); }
});

function _reset() { for (const r of raids.values()) if (r.cancel) r.cancel(); raids.clear(); gates.clear(); }

module.exports = { router, on, raidsOf, settings, _reset, _go: go, _raids: raids };
