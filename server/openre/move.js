'use strict';
/**
 * The move of everybody's restreams to OpenRestream (the one-system plan, step 4). OpenRestream's
 * scripts/migrate-from-live.js copies each person's destinations there; this is Live's half:
 *
 *   check({ apply })   before the switch, for every person with destinations: Live's rows and OpenRestream's
 *                      destinations compared field by field (and Live's own fields in openre_destination_refs). The
 *                      answer is numbers and user ids only. With apply: a person whose two sides are the same and who is
 *                      not live now is moved (users.restream_by = 'openre'); one whose sides differ is kept on Live
 *                      ('live') and listed by id. A person who went back by themselves is left alone.
 *   gate               /api/restream/* waits while a person is being moved, and a move waits for the requests in flight,
 *                      so a change is made wholly before the move (and compared) or wholly after it (on OpenRestream).
 *   settled(userId)    a stream start waits for its owner's move (restream-manager _fedToOpenre).
 *   watch(stream, …)   a moved person's first streams there (settings.streams): settings.watchMs after the feed, every
 *                      destination Live would have started (on, auto start, a key, not paused) must be live there (a
 *                      YouTube place linked to an account: with its broadcast, linked-ingest.js reached()), else
 *                      the person goes back by themselves: what they changed there since the move is put on Live's
 *                      rows (way-back.js pull), the feed stops, Live's own restreaming starts the stream's destinations
 *                      from those rows, and the admin status (report()) says who, why and which fields may be old. OBS
 *                      through the RTMP door: the door's session there is ended first (its places only, OBS stays
 *                      connected), and Live restreams the stream only once it has ended (live-feed.js leaveDoor).
 */
const db = require('../db/database');
const client = require('./openre-client');

const settings = { streams: 3, watchMs: 90000, drainMs: 10000 };   // tests shorten these
const bit = (v) => (Number(v) === 1 || v === true ? 1 : 0);
const num = (v) => (v == null || v === '' ? null : Number(v));
const text = (v) => (v == null || v === '' ? null : String(v));

// ── The gate ────────────────────────────────────────────────────────────────
const gate = { moving: null, inFlight: 0, drained: null };

/** Express middleware for /api/restream: no request starts while a person is being moved. */
async function enter(req, res, next) {
    while (gate.moving) await gate.moving.done;
    gate.inFlight++;
    let out = false;
    const leave = () => {
        if (out) return;
        out = true;
        if (--gate.inFlight === 0 && gate.drained) gate.drained();
    };
    res.once('finish', leave);
    res.once('close', leave);
    next();
}

/** fn() alone: no restream request runs meanwhile. 'busy' when the requests in flight did not end in time. */
async function exclusive(userId, fn) {
    while (gate.moving) await gate.moving.done;
    let release;
    gate.moving = { userId: Number(userId), done: new Promise((r) => { release = r; }) };
    let timer;
    try {
        const drained = gate.inFlight === 0 || await new Promise((r) => {
            gate.drained = () => r(true);
            timer = setTimeout(() => r(false), settings.drainMs);
        });
        if (!drained) return 'busy';
        return await fn();
    } finally {
        clearTimeout(timer);
        gate.drained = null;
        gate.moving = null;
        release();
    }
}

async function settled(userId) {
    while (gate.moving && gate.moving.userId === Number(userId)) await gate.moving.done;
}

// ── The check ───────────────────────────────────────────────────────────────
// Live row → OpenRestream destination: [Live's, OpenRestream's], compared as numbers, switches and plain text.
const THERE = {
    enabled: (r, d) => [bit(r.enabled), bit(d.enabled)],
    auto_start: (r, d) => [bit(r.auto_start), bit(d.auto_start)],
    quality_preset: (r, d) => [r.quality_preset || 'auto', d.quality_preset || 'auto'],
    custom_video_bitrate: (r, d) => [num(r.custom_video_bitrate), num(d.custom_video_bitrate)],
    custom_audio_bitrate: (r, d) => [num(r.custom_audio_bitrate), num(d.custom_audio_bitrate)],
    custom_fps: (r, d) => [num(r.custom_fps), num(d.custom_fps)],
    custom_encoder_preset: (r, d) => [text(r.custom_encoder_preset), text(d.custom_encoder_preset)],
    srt_latency_ms: (r, d) => [num(r.srt_latency_ms), num(d.srt_latency_ms)],
    srt_passphrase: (r, d) => [Boolean(r.srt_passphrase), Boolean(d.has_srt_passphrase)],
    // Not Live's run state (last_error, failures, pause): OpenRestream's migration does not copy it, and a person's
    // settings are the same without it.
};
// Live row → its ref (Live's own fields of a destination on OpenRestream), once the Restream tab made one.
const OWN = {
    id: (r, f) => [Number(r.id), Number(f.id)],
    channel_url: (r, f) => [text(r.channel_url), text(f.channel_url)],
    chat_relay: (r, f) => [bit(r.chat_relay), bit(f.chat_relay)],
    keep_title: (r, f) => [bit(r.keep_title), bit(f.keep_title)],
    page_error: (r, f) => [text(r.page_error), text(f.page_error)],
    powerchat_relay: (r, f) => [Number(r.powerchat_relay) === 0 ? 0 : 1, Number(f.powerchat_relay)],
    powerchat_count_views: (r, f) => [Number(r.powerchat_count_views) === 0 ? 0 : 1, Number(f.powerchat_count_views)],
    connection_id: (r, f) => [num(r.connection_id), num(f.connection_id)],
};

/** The names of what differs between this person's two sides ([] when they are the same). Never a value. */
async function compare(userId) {
    const subject = await require('../auth/identity-sync').subjectOf(userId);
    if (!subject) return ['subject'];
    const { sameRow } = require('./destinations');
    const rows = await db.getRestreamDestinationsByUserId(userId) || [];
    const slots = await db.getManagedStreamsByUserId(userId) || [];
    const differs = [];
    let placed = 0;
    for (const slot of slots) {
        // The slot's own rows, and unbound ones when the person has one slot (as the migration moves them).
        const mine = rows.filter((r) => Number(r.managed_stream_id) === Number(slot.id) || (r.managed_stream_id == null && slots.length === 1));
        placed += mine.length;
        const def = await client.streamForSlot(slot.id);
        const there = def ? await client.outputs.list(def.id, { subject }) || [] : [];
        if (there.length !== mine.length) differs.push('count');
        for (const r of mine) {
            const hits = there.filter((d) => sameRow(r, d));
            // platform, name, address and the key's last four: exactly one there, or the tab would not know it by its number
            if (hits.length !== 1) { differs.push('destination'); continue; }
            const d = hits[0];
            for (const [k, pair] of Object.entries(THERE)) { const [a, b] = pair(r, d); if (a !== b) differs.push(k); }
            const ref = await db.get('SELECT * FROM openre_destination_refs WHERE openre_id = ?', [d.id]);
            if (!ref) continue;
            for (const [k, pair] of Object.entries(OWN)) { const [a, b] = pair(r, ref); if (a !== b) differs.push(k); }
        }
    }
    if (placed !== rows.length) differs.push('slot');   // unbound rows of a person with several slots: held there
    return [...new Set(differs)];
}

async function record(userId, state, fields = {}) {
    await db.run(`INSERT INTO restream_moves (user_id, state, differs, streams_watched, back_reason) VALUES (?, ?, ?, 0, ?)
        ON CONFLICT (user_id) DO UPDATE SET state = EXCLUDED.state, differs = EXCLUDED.differs, back_reason = EXCLUDED.back_reason,
        streams_watched = CASE WHEN EXCLUDED.state = 'moved' THEN 0 ELSE restream_moves.streams_watched END, checked_at = ov_now(), updated_at = ov_now()`,
    [userId, state, fields.differs || null, fields.back || null]);
}

/** → { people, same, moved, differs, live_now, busy, back, fields: { name: people }, kept: [user ids] }. Numbers and ids only. */
async function check({ apply = false } = {}) {
    if (!client.enabled()) throw Object.assign(new Error('OpenRe.Stream is not configured (OPENRE_URL, OV_OAUTH_CLIENT_SECRET)'), { status: 409 });
    const people = (await db.all(`SELECT user_id FROM restream_destinations UNION SELECT user_id FROM openre_destination_refs ORDER BY 1`)).map((r) => Number(r.user_id));
    const out = { apply, people: people.length, same: 0, moved: 0, differs: 0, live_now: 0, busy: 0, back: 0, fields: {}, kept: [] };
    for (const userId of people) {
        const r = await exclusive(userId, async () => {
            await require('./way-back').settled(userId);   // the boot's way back of this person, if one runs
            const had = await db.get('SELECT state FROM restream_moves WHERE user_id = ?', [userId]);
            if (had && had.state === 'back') return 'back';   // went back by themselves: moved again only by hand
            const by = await require('./restream-by').restreamBy(userId);
            // Moved, and there now: what they changed since is theirs, not a difference that sends them back.
            if (by === 'openre' && had && (had.state === 'moved' || had.state === 'watched')) { out.same++; return 'same'; }
            // Live now, as the move begins: not moved (a later run does it). A stream that starts after this point waits
            // for the move (settled()) and then goes out the way it decided.
            const liveNow = (await db.getLiveStreamsByUserId(userId) || []).length > 0;
            let differs;
            try { differs = await compare(userId); } catch { differs = ['read']; }
            if (differs.length) {
                for (const k of differs) out.fields[k] = (out.fields[k] || 0) + 1;
                out.kept.push(userId);
                // Kept on Live; only somebody live on OpenRestream right now is not switched under their stream.
                if (liveNow && by === 'openre') return 'live_now';
                if (apply) {
                    // On OpenRestream until now: what they made there comes back with them.
                    if (by === 'openre') await require('./way-back').pull(userId);
                    await db.run("UPDATE users SET restream_by = 'live' WHERE id = ?", [userId]);
                    await record(userId, 'differs', { differs: differs.join(',') });
                }
                return 'differs';
            }
            out.same++;
            if (liveNow) return 'live_now';
            if (!apply || (had && (had.state === 'moved' || had.state === 'watched'))) return 'same';
            await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
            await record(userId, 'moved');
            return 'moved';
        });
        if (r in out && r !== 'same') out[r]++;
    }
    console.log(`[OpenRe.Stream] move check${apply ? '' : ' (dry run)'}: ${JSON.stringify({ ...out, kept: out.kept.length })}`);
    return out;
}

// ── The watch over the first streams ───────────────────────────────────────
const watching = new Map();   // Live stream id → timer

/** After restream-manager handed a stream's feed over (`result` of live-feed.start). */
function watch(streamId, userId, result) {
    if (result === null || result === 'none' || result === 'busy' || watching.has(Number(streamId))) return;
    const timer = setTimeout(() => {
        watching.delete(Number(streamId));
        look(streamId, userId).catch((err) => console.warn(`[OpenRe.Stream] watch of stream ${streamId} failed: ${err.message}`));
    }, settings.watchMs);
    if (timer.unref) timer.unref();
    watching.set(Number(streamId), timer);
}

/** 'ok' | 'back' | null (not watched: not a moved person, the stream ended, nothing was to go live). */
async function look(streamId, userId) {
    const had = await db.get('SELECT state FROM restream_moves WHERE user_id = ?', [userId]);
    if (!had || had.state !== 'moved') return null;
    const stream = await db.getStreamById(streamId);
    if (!stream || !stream.is_live || !stream.managed_stream_id) return null;
    let want = [], reached = 0;
    try {
        const subject = await require('../auth/identity-sync').subjectOf(userId);
        const def = await client.streamForSlot(stream.managed_stream_id);
        const dests = def ? await client.outputs.list(def.id, { subject }) || [] : [];
        want = dests.filter((d) => d.enabled && d.auto_start && d.has_stream_key && !(d.cooldown_until && Date.parse(d.cooldown_until) > Date.now()));
        if (!want.length) return null;
        const session = require('./live-feed').sessionOf(streamId);
        const outs = session ? await client.outputs.ofSession(session, { subject }) || [] : [];
        const live = new Set(outs.filter((o) => o.state === 'live' || o.live_at).map((o) => o.destination_id));
        // A linked YouTube place says live without a broadcast (nobody sees it there): it counts once its broadcast is made.
        const linked = require('./linked-ingest');
        for (const d of want) if (live.has(d.id) && await linked.reached(streamId, userId, d)) reached++;
    } catch (err) {
        console.warn(`[OpenRe.Stream] watch of stream ${streamId}: OpenRe.Stream did not answer (${err.message})`);
    }
    if (want.length && reached === want.length) {
        // In SQL: two streams of the person watched at once count twice.
        await db.run(`UPDATE restream_moves SET streams_watched = streams_watched + 1, updated_at = ov_now(),
            state = CASE WHEN streams_watched + 1 >= ? THEN 'watched' ELSE state END WHERE user_id = ? AND state = 'moved'`, [settings.streams, userId]);
        return 'ok';
    }
    const back = want.length ? `stream ${streamId}: ${reached} of ${want.length} destinations went live` : `stream ${streamId}: OpenRe.Stream did not answer`;
    const sent = await exclusive(userId, async () => {
        // Checked again under the lock: another stream's watch, or the owner, may have decided meanwhile.
        const now = await db.get('SELECT state FROM restream_moves WHERE user_id = ?', [userId]);
        if (!now || now.state !== 'moved') return false;
        // What they changed there since the move is on Live's rows before Live restreams anything. OpenRestream not
        // read: they go back all the same, with Live's rows as they are, and the admin status names what may be old.
        const stale = await require('./way-back').pull(userId);
        await db.run("UPDATE users SET restream_by = 'live' WHERE id = ?", [userId]);
        await record(userId, 'back', { back, differs: stale.join(',') || null });
        return true;
    });
    if (sent !== true) return null;
    console.warn(`[OpenRe.Stream] user ${userId} went back to Live's restreaming (${back})`);
    const liveFeed = require('./live-feed');
    // OBS through the RTMP door: the door's session feeds the places. It is ended there first (the places only, OBS's
    // push to Live goes on), and Live restreams the stream only once it has ended, so no place gets two streams.
    const door = await liveFeed.leaveDoor(streamId, 'feed_failed');
    if (door === false) return 'back';   // it may still feed them: Live restreams the person's next streams
    if (door === null) await liveFeed.stop(streamId, 'feed_failed');
    else if (!(await db.getStreamById(streamId) || {}).is_live) return 'back';   // OBS left meanwhile
    const manager = require('../streaming/restream-manager');
    // As the stream came in: an OBS or JSMPEG stream is read from Live's own copy, by its slot's key (index.js, at boot).
    const slot = await db.getManagedStreamById(stream.managed_stream_id);
    manager.autoStartForStream(Number(streamId), userId, { protocol: stream.protocol || 'webrtc', streamKey: (slot && slot.stream_key) || undefined })
        .catch((err) => console.warn(`[OpenRe.Stream] Live's restreams for stream ${streamId} did not start: ${err.message}`));
    return 'back';
}

/** For the owner's admin status: how many are where, who is kept, who went back and why. */
async function report() {
    const rows = await db.all('SELECT user_id, state, differs, streams_watched, back_reason, updated_at FROM restream_moves ORDER BY user_id');
    const counts = { differs: 0, moved: 0, watched: 0, back: 0 };
    for (const r of rows) counts[r.state]++;
    return {
        counts, watch_streams: settings.streams,
        kept: rows.filter((r) => r.state === 'differs').map((r) => ({ user_id: Number(r.user_id), differs: String(r.differs || '').split(',').filter(Boolean) })),
        back: rows.filter((r) => r.state === 'back').map((r) => ({ user_id: Number(r.user_id), reason: r.back_reason, at: r.updated_at,
            may_be_old: String(r.differs || '').split(',').filter(Boolean) })),
        watching: rows.filter((r) => r.state === 'moved').map((r) => ({ user_id: Number(r.user_id), streams_watched: Number(r.streams_watched) })),
    };
}

module.exports = { enter, exclusive, settled, compare, check, watch, look, report, settings, _gate: gate, _watching: watching };
