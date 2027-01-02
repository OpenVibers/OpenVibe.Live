'use strict';
/**
 * A moved person's places linked to an account start fresh on OpenRestream too (the one-system plan, step 4).
 * When Live restreams a stream itself, restream-manager.js _refreshDestFromConnection asks the platform for the ingest
 * at each start (platform-oauth.js resolveIngestForConnection): Twitch's and Kick's current key, and for YouTube the
 * broadcast that makes it go live at all (made or reused, bound, auto start and stop, the title, the quota notes).
 * For a person whose restreams go through OpenRestream the same is done here, before the feed is announced:
 *
 *   beforeFeed(stream, subject)   live-feed.js begin(): every Twitch, YouTube or Kick place of the stream's slot that
 *                                 OpenRestream starts with the feed (on, auto start, a key, not paused) and whose
 *                                 person has that account linked, all at once. A new address or key is written to the
 *                                 place there (the key write-only) before the feed goes.
 *   place(stream, d, subject)     the same for one place: a Start pressed, a place turned on during the stream.
 *
 * Once per stream and place for half an hour, as restream-manager's own mark: a retry of the announce, a new worker, a
 * studio that comes back into a held session keep the key and the broadcast they have. A place whose platform fails
 * or is slower than settings.waitMs holds nobody back: its output starts with the key there, and its row shows the
 * platform's refusal as before. A late answer is still written, for the output's next try. A YouTube broadcast is
 * made with auto stop: it ends when the stream ends, as before.
 * reached(streamId, userId, d) is move.js look()'s: a linked YouTube place counts only once its broadcast is there.
 */
const db = require('../db/database');
const client = require('./openre-client');

const settings = { waitMs: 5000, ttlMs: 30 * 60 * 1000 };   // tests shorten waitMs; the half hour is restream-manager's REFRESH_TTL
const LINKED = ['twitch', 'youtube', 'kick'];
const runs = new Map();   // `${Live stream id}:${destination id there}` → { at, linked, broadcast, done }
const hintOf = (d) => String(d.stream_key_hint || '').replace(/^\*+/, '');
const keyOf = (streamId, d) => `${Number(streamId)}:${d.id}`;
const paused = (d) => !!d.cooldown_until && Date.parse(d.cooldown_until) > Date.now();

function refresh(stream, d, subject) {
    const key = keyOf(stream.id, d);
    const had = runs.get(key);
    if (had && Date.now() - had.at < settings.ttlMs) return had;
    const run = { at: Date.now(), linked: false, broadcast: null, done: null };
    runs.set(key, run);
    if (runs.size > 500) for (const [k, r] of runs) if (Date.now() - r.at >= settings.ttlMs) runs.delete(k);
    run.done = (async () => {
        const conn = await db.getPlatformConnection(stream.user_id, d.platform);
        if (!conn) return;
        run.linked = true;
        const title = stream.title || d.name || 'OpenVibe.Live';
        const ingest = await require('../integrations/platform-oauth').resolveIngestForConnection(conn, { title });
        if (!ingest || !ingest.stream_key) return;
        run.broadcast = ingest.broadcast_id || null;
        const ref = stream.managed_stream_id ? await require('./destinations').refOf(stream.user_id, Number(stream.managed_stream_id), d) : null;
        const same = d.server_url === ingest.server_url && d.has_stream_key && hintOf(d) === String(ingest.stream_key).slice(-4);
        if (!same) {
            await client.outputs.update(d.id, { server_url: ingest.server_url, stream_key: ingest.stream_key }, { subject });
            // Live's row keeps the key OpenRestream never gives back, for the way back (way-back.js).
            await require('./way-back').keepKey(stream.user_id, ref, d, ingest.stream_key, ingest.server_url);
        }
        if (ref) {   // the linked account, as Live's row records it (and the row it was moved from, as destinations.js saveOwn)
            await db.run('UPDATE openre_destination_refs SET connection_id = ? WHERE id = ?', [conn.id, ref.id]);
            await db.run('UPDATE restream_destinations SET connection_id = ? WHERE id = ? AND user_id = ?', [conn.id, ref.id, stream.user_id]);
        }
        console.log(`[Restream] Refreshed ${d.platform} ingest from linked account for dest ${ref ? ref.id : d.id}`);
    })().catch((e) => console.warn(`[Restream] Could not refresh ${d.platform} ingest from connection:`, e.message));
    return run;
}

/** Waits for these refreshes, at most settings.waitMs: the slow ones go on alone. */
async function settle(list) {
    let timer;
    const late = new Promise((r) => { timer = setTimeout(r, settings.waitMs); if (timer.unref) timer.unref(); });
    await Promise.race([Promise.all(list.map((r) => r.done)), late]);
    clearTimeout(timer);
}

const withRow = async (stream) => (stream.user_id ? stream : await db.getStreamById(stream.id));

async function beforeFeed(stream, subject) {
    try {
        if (!stream.managed_stream_id) return;
        const def = await client.streamForSlot(stream.managed_stream_id);
        const dests = def ? await client.outputs.list(def.id, { subject }) || [] : [];
        const starting = dests.filter((d) => LINKED.includes(d.platform) && d.enabled && d.auto_start && d.has_stream_key && !paused(d));
        await settle(starting.map((d) => refresh(stream, d, subject)));
    } catch (err) {
        console.warn(`[OpenRe.Stream] stream ${stream.id}: the linked places were not refreshed (${err.message}); they start with the keys there`);
    }
}

async function place(stream, d, subject) {
    if (!LINKED.includes(d.platform)) return;
    const row = await withRow(stream);
    if (row) await settle([refresh(row, d, subject)]);
}

async function reached(streamId, userId, d) {
    if (d.platform !== 'youtube') return true;
    const run = runs.get(keyOf(streamId, d));
    if (run) { await run.done; return !run.linked || !!run.broadcast; }
    return !(await db.getPlatformConnection(userId, 'youtube'));   // linked, and never refreshed for this stream
}

module.exports = { beforeFeed, place, reached, settings, _runs: runs };
