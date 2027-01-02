'use strict';
/**
 * The Restream tab on OpenRestream (the one-system plan, step 4, LIVEOR). For a person whose restreams go through
 * OpenRestream (restream-by.js), /api/restream/* reads and writes their destinations there and reads their outputs'
 * health there, through openvibe-sdk/openre (openre-client.js `outputs`), with X-OV-Subject naming the person.
 *
 * forUser(userId) answers the store the routes use for that person: `live` (Live's own rows, as before) or the store
 * below. Both answer Live's row shape, so restream-routes.js sanitizeDest and the pages see no difference:
 *   id               the number a page names it by (openre_destination_refs): the Live row it was moved from when
 *                    exactly one matches (same slot, platform, name, address, the key's last four), else a new number
 *                    from restream_destinations' own sequence.
 *   stream_key       only its last four: OpenRestream never gives a key back (a key is write-only there).
 *   Live's own       the chat relay switch and channel, keep the title, PowerChat's switches and the linked account
 *                    stay in the ref row: they are features of Live, not of OpenRestream. A change of them is written to
 *                    the Live row of the same number too (when there is one), so the way back (move.js look(), or
 *                    LIVE_RESTREAM_BY set back) finds them as the person last set them; a key typed here is written
 *                    there too, and the rest is put there on the way back (way-back.js). Their readers read them through
 *                    forUser() (the chat relay, keep the title, the linked account) or ownOf() (PowerChat), never from
 *                    Live's rows alone, so what the tab saves is what they act on.
 * statusOf(stream) is restream-manager getStreamStatus for the stream's outputs there; start() hands the stream's one
 * feed over first (live-feed.js) when it is not yet, so a destination turned on during a stream goes live. A Start
 * pressed while the feed still waits (the studio's first producer) is sent once it is up (live-feed.js whenFed); one
 * OpenRestream takes no feed for (an RTMP or JSMPEG stream it refuses) answers { live: true }: Live restreams it.
 *
 * slotRows(userId, slotId) and channelView(userId, liveStreams) are the public reads (viewer counts, the channel page's
 * "also live on" links): the same store, each answer kept settings.publicTtlMs, so a busy channel page asks
 * OpenRestream a few times a minute. A change through the tab drops that person's kept rows.
 */
const db = require('../db/database');
const client = require('./openre-client');
const issues = require('../streaming/restream-issues');

const settings = { deleteWaitMs: 1000, deleteTries: 5, defTtlMs: 60000, publicTtlMs: 15000 };   // tests shorten these
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const liveTime = (iso) => (iso ? new Date(iso).toISOString().slice(0, 19).replace('T', ' ') : null);
const ms = (iso) => (iso ? Date.parse(iso) : null);
const bit = (v) => (v ? 1 : 0);

/** An answer from OpenRestream a person can act on (a refused address, a held destination) keeps its status and words. */
function refusal(err) {
    const e = new Error((err.body && err.body.detail) || err.message);
    e.status = err.status >= 400 && err.status < 500 ? err.status : 502;
    e.code = err.code || null;
    return e;
}
const call = async (fn) => { try { return await fn(); } catch (err) { throw refusal(err); } };

// Live slot → its OpenRestream stream id, for a minute (the studio reads the status every 5 s).
const defs = new Map();
async function definitionOf(slotId, { make = null } = {}) {
    const hit = defs.get(slotId);
    if (hit && Date.now() - hit.at < settings.defTtlMs) return hit.id;
    let def = await client.streamForSlot(slotId);
    if (!def && make) def = await require('./authority').definitionFor(await db.getManagedStreamById(slotId), make);
    if (!def) return null;
    defs.set(slotId, { id: def.id, at: Date.now() });
    return def.id;
}

const hintOf = (d) => String(d.stream_key_hint || '').replace(/^\*+/, '');
const sameRow = (old, d) => old.platform === d.platform && String(old.name || '').trim().slice(0, 80) === String(d.name || '')
    && String(old.server_url || '') === d.server_url && Boolean(old.stream_key) === d.has_stream_key
    && (!old.stream_key || String(old.stream_key).slice(-4) === hintOf(d) || String(old.stream_key).length <= 4);

/** The ref row of an OpenRestream destination of this person's slot, made on first sight (`made`: just made through Live). */
async function refOf(userId, slotId, d, { made = false } = {}) {
    const had = await db.get('SELECT * FROM openre_destination_refs WHERE openre_id = ?', [d.id]);
    if (had) return Number(had.user_id) === Number(userId) ? had : null;
    const old = made ? [] : (await db.all(`SELECT * FROM restream_destinations WHERE user_id = ? AND (managed_stream_id = ? OR managed_stream_id IS NULL)
        AND id NOT IN (SELECT id FROM openre_destination_refs)`, [userId, slotId])).filter((r) => sameRow(r, d));
    const from = old.length === 1 ? old[0] : null;
    const fresh = async () => Number((await db.get("SELECT nextval(pg_get_serial_sequence('restream_destinations', 'id')) AS id")).id);
    const row = [from ? Number(from.id) : await fresh(), d.id, userId, slotId, from ? from.channel_url : null, from ? bit(from.chat_relay) : 0,
        from ? bit(Number(from.keep_title) === 1) : 0, from ? from.page_error : null, from && from.powerchat_relay === 0 ? 0 : 1,
        from && from.powerchat_count_views === 0 ? 0 : 1, from ? from.connection_id : null, from ? from.created_at : liveTime(d.created_at)];
    const put = `INSERT INTO openre_destination_refs (id, openre_id, user_id, managed_stream_id, channel_url, chat_relay, keep_title, page_error,
        powerchat_relay, powerchat_count_views, connection_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`;
    await db.run(put, row);
    let ref = await db.get('SELECT * FROM openre_destination_refs WHERE openre_id = ?', [d.id]);
    if (!ref) {   // the old row's number was taken meanwhile by another of this person's destinations
        row[0] = await fresh();
        await db.run(put, row);
        ref = await db.get('SELECT * FROM openre_destination_refs WHERE openre_id = ?', [d.id]);
    }
    return ref && Number(ref.user_id) === Number(userId) ? ref : null;
}

/** Live's row for an OpenRestream destination and its ref. */
function liveRow(d, ref) {
    return {
        id: Number(ref.id), user_id: Number(ref.user_id), platform: d.platform, name: d.name, server_url: d.server_url,
        stream_key: d.has_stream_key ? (hintOf(d) || '****') : null, enabled: bit(d.enabled), auto_start: bit(d.auto_start),
        created_at: ref.created_at, updated_at: liveTime(d.updated_at), quality_preset: d.quality_preset || 'auto',
        custom_video_bitrate: d.custom_video_bitrate ?? null, custom_audio_bitrate: d.custom_audio_bitrate ?? null,
        custom_fps: d.custom_fps ?? null, custom_encoder_preset: d.custom_encoder_preset || null,
        channel_url: ref.channel_url || null, chat_relay: Number(ref.chat_relay) || 0,
        managed_stream_id: ref.managed_stream_id == null ? null : Number(ref.managed_stream_id),
        connection_id: ref.connection_id == null ? null : Number(ref.connection_id),
        consecutive_failures: d.consecutive_failures || 0, cooldown_until: liveTime(d.cooldown_until),
        last_error: d.last_error || null, last_failed_at: liveTime(d.last_failed_at),
        powerchat_relay: Number(ref.powerchat_relay), powerchat_count_views: Number(ref.powerchat_count_views),
        srt_latency_ms: d.srt_latency_ms ?? null, srt_passphrase: d.has_srt_passphrase ? '__keep__' : null,   // the API's own "keep it" (parseCustomOverrides)
        revision: 1, keep_title: Number(ref.keep_title) || 0, page_error: ref.page_error || null,
        // A key the connected account gave at go-live (OPENRE_ACCOUNT_KEYS there), and what the account could not do, in
        // plain words; never the key. Only when there is something to say, so a typed key's answer is Live's row shape.
        ...(d.stream_key_from === 'account' ? { stream_key_from: 'account' } : {}),
        ...(typeof d.stream_key_note === 'string' && d.stream_key_note ? { stream_key_note: d.stream_key_note.slice(0, 300) } : {}),
        // Captions on the place (OpenRestream OPENRE_CAPTIONS): it answers these three only while captions are on there,
        // so the Restream tab shows the switch only then. YouTube's caption address itself never comes back.
        ...(typeof d.captions === 'boolean' ? { captions: d.captions, captions_lang: d.captions_lang || null, has_captions_url: Boolean(d.has_captions_url) } : {}),
    };
}

const OWN = ['channel_url', 'chat_relay', 'keep_title', 'powerchat_relay', 'powerchat_count_views', 'connection_id'];
const THERE = ['name', 'server_url', 'stream_key', 'quality_preset', 'custom_video_bitrate', 'custom_audio_bitrate', 'custom_fps',
    'custom_encoder_preset', 'srt_latency_ms', 'srt_passphrase', 'captions_lang', 'captions_url'];
/** Live's fields → OpenRestream's patch (its on/off are booleans) and the ref's own columns. */
function split(fields) {
    const there = {}, own = {};
    for (const k of THERE) if (fields[k] !== undefined) there[k] = fields[k];
    for (const k of ['enabled', 'auto_start', 'captions']) if (fields[k] !== undefined) there[k] = Boolean(Number(fields[k]));
    for (const k of OWN) if (fields[k] !== undefined) own[k] = k === 'channel_url' || k === 'connection_id' ? fields[k] : bit(Number(fields[k]));
    return { there, own };
}
async function saveOwn(ref, own) {
    const keys = Object.keys(own);
    if (!keys.length) return;
    const set = keys.map((k) => `${k} = ?`).join(', ');
    const values = keys.map((k) => own[k]);
    await db.run(`UPDATE openre_destination_refs SET ${set} WHERE id = ?`, [...values, ref.id]);
    // The Live row it was moved from: the same number, the same person (a number made here has no row there).
    await db.run(`UPDATE restream_destinations SET ${set}, updated_at = ov_now(), revision = revision + 1 WHERE id = ? AND user_id = ?`,
        [...values, ref.id, ref.user_id]);
}

// Output id → the attempt number Live's pages order runs by (restream-manager's own counter: one order per boot).
const attempts = new Map();
const attemptOf = (outputId, fresh = false) => {
    if (fresh || !attempts.has(outputId)) attempts.set(outputId, require('../streaming/restream-manager').nextAttempt());
    if (attempts.size > 5000) attempts.delete(attempts.keys().next().value);
    return attempts.get(outputId);
};
const STATUS = { pending: 'starting', starting: 'starting', live: 'live', error: 'error', failed: 'failed' };

// The public reads' answers: key → { at, value (a promise) }. A failed read is kept as nothing for as long.
const seen = new Map();
function remembered(key, fn) {
    const hit = seen.get(key);
    if (hit && Date.now() - hit.at < settings.publicTtlMs) return hit.value;
    const value = Promise.resolve().then(fn).catch((err) => { console.warn(`[OpenRe.Stream] ${key.split(':')[0]} not read: ${err.message}`); return []; });
    seen.set(key, { at: Date.now(), value });
    if (seen.size > 2048) seen.delete(seen.keys().next().value);
    return value;
}
const forgetRows = (userId) => { for (const k of seen.keys()) if (k.startsWith(`rows:${userId}:`)) seen.delete(k); };
const startKey = (d) => `dest:${d.id}`;

function storeFor(userId, subject) {
    const as = { subject };
    const bySlot = async (slotId) => {
        if (!slotId) return [];   // a destination there always belongs to a slot: no unbound ones
        const def = await definitionOf(Number(slotId));
        if (!def) return [];
        const rows = [];
        for (const d of await client.outputs.list(def, as) || []) {
            const ref = await refOf(userId, Number(slotId), d);
            if (ref) rows.push({ row: liveRow(d, ref), d, ref });
        }
        return rows;
    };
    const refById = (id) => db.get('SELECT * FROM openre_destination_refs WHERE id = ? AND user_id = ?', [Number(id), userId]);
    const find = async (id) => {
        let ref = await refById(id);
        if (!ref) {
            // Just moved, and the tab was open from before: its numbers are made from Live's rows on first sight.
            for (const s of await db.getManagedStreamsByUserId(userId) || []) await bySlot(s.id);
            ref = await refById(id);
        }
        if (!ref) return null;
        // Not there (removed on openre.stream): not found. The ref stays: a number is never given to another destination.
        return (await bySlot(ref.managed_stream_id)).find((x) => x.ref.openre_id === ref.openre_id) || null;
    };
    const liveStreamOf = async (slotId) => (await db.getLiveStreamsByUserId(userId) || []).find((s) => Number(s.managed_stream_id) === Number(slotId)) || null;
    // The destination is saved either way; a feed that could not be handed over says why in the log and on the admin
    // page (live-feed.js list()), and the next Start or the stream's next start hands it over.
    const feed = async (slotId) => {
        try {
            const s = await liveStreamOf(slotId);
            if (s) await require('./live-feed').start(s.id);
        } catch (err) { console.warn(`[OpenRe.Stream] feed for slot ${slotId} not handed over: ${err.message}`); }
    };
    const store = {
        by: 'openre',
        get: async (id) => ((await find(id)) || {}).row || null,
        forSlot: async (_u, slotId) => (await bySlot(slotId)).map((x) => x.row),
        ofSlot: async (slotId) => (await bySlot(slotId)).map((x) => x.row),
        async ofUser() {
            const rows = [];
            for (const s of await db.getManagedStreamsByUserId(userId) || []) rows.push(...(await bySlot(s.id)).map((x) => x.row));
            return rows.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        },
        async create(_u, fields) {
            if (!fields.managed_stream_id) throw Object.assign(new Error('Choose the stream slot this destination is for.'), { status: 400 });
            const slotId = Number(fields.managed_stream_id);
            const def = await call(() => definitionOf(slotId, { make: subject }));
            const { there, own } = split({ enabled: 1, auto_start: 0, ...fields });
            const d = await call(() => client.outputs.add(def, { platform: fields.platform, ...there }, as));
            forgetRows(userId);
            const ref = await refOf(userId, slotId, d, { made: true });
            await saveOwn(ref, own);
            // Live's row of the same number, with the key OpenRestream will never give back (way-back.js).
            await require('./way-back').keepKey(userId, { ...ref, ...own }, d, fields.stream_key);
            if (d.enabled) await feed(slotId);   // turned on during a stream: the feed goes to OpenRestream now
            return liveRow(d, { ...ref, ...own });
        },
        async update(dest, fields) {
            const hit = await find(dest.id);
            if (!hit) return null;
            if (fields.managed_stream_id !== undefined && Number(fields.managed_stream_id) !== Number(hit.ref.managed_stream_id)) {
                throw Object.assign(new Error('A destination stays on its stream slot. Add it to the other slot instead.'), { status: 400 });
            }
            const { there, own } = split(fields);
            // Turned on during a stream: OpenRestream starts it at once when it starts by itself, so it is made fresh first.
            const live = there.enabled === true && !hit.d.enabled && (there.auto_start ?? hit.d.auto_start) ? await liveStreamOf(hit.ref.managed_stream_id) : null;
            if (live) await require('./linked-ingest').place(live, hit.d, subject);
            const d = Object.keys(there).length ? await call(() => client.outputs.update(hit.d.id, there, as)) : hit.d;
            await saveOwn(hit.ref, own);
            if (there.stream_key) await require('./way-back').keepKey(userId, { ...hit.ref, ...own }, d, there.stream_key, there.server_url);
            forgetRows(userId);
            if (there.enabled === false) { require('./live-feed').forget(startKey(hit.d)); await call(() => client.outputs.stop(hit.d.id, as)); }
            else if (there.enabled === true && !hit.d.enabled) await feed(hit.ref.managed_stream_id);
            return liveRow(d, { ...hit.ref, ...own });
        },
        async remove(dest) {
            const hit = await find(dest.id);
            if (!hit) return;
            require('./live-feed').forget(startKey(hit.d));
            await call(() => client.outputs.stop(hit.d.id, as));
            for (let i = 1; ; i++) {
                try { await client.outputs.remove(hit.d.id, as); break; } catch (err) {
                    // Running: it was asked to stop, and goes in a moment.
                    if (err.code !== 'openre.destination_running' || i >= settings.deleteTries) throw refusal(err);
                    await sleep(settings.deleteWaitMs);
                }
            }
            await db.run('DELETE FROM openre_destination_refs WHERE id = ?', [hit.ref.id]);
            await db.run('DELETE FROM restream_destinations WHERE id = ? AND user_id = ?', [hit.ref.id, userId]);   // gone on the way back too
            forgetRows(userId);
        },
        clearCooldown: async () => {},   // OpenRestream lifts it itself on a Start (outputs.startDestination)
        async setPageError(dest, text) {
            const words = text == null ? null : String(text).slice(0, 300);
            await db.run('UPDATE openre_destination_refs SET page_error = ? WHERE id = ? AND user_id = ?', [words, dest.id, userId]);
            await db.run('UPDATE restream_destinations SET page_error = ? WHERE id = ? AND user_id = ?', [words, dest.id, userId]);   // as saveOwn
        },
        /** Start: the stream's feed first (it may not have been handed over: nothing was on), then this output. */
        async start(dest, stream) {
            const hit = await find(dest.id);
            if (!hit) return null;
            const liveFeed = require('./live-feed');
            const fed = await liveFeed.start(stream.id);
            if (fed === null) return { live: true };   // OpenRestream takes no feed of this stream: Live restreams it
            // A place linked to an account gets its fresh key (YouTube its broadcast) before its output starts.
            const fresh = () => require('./linked-ingest').place(stream, hit.d, subject);
            // Not up yet (the studio's first producer, a retry): this Start goes out once it is.
            if (fed === 'waiting' || (fed === 'busy' && ['starting', 'waiting'].includes(liveFeed.stateOf(stream.id)))) {
                liveFeed.whenFed(stream.id, startKey(hit.d), () => fresh().then(() => client.outputs.start(hit.d.id, as)));
                return { status: 'starting', attempt: null };
            }
            if (fed === 'error') return { status: 'starting', attempt: null };
            await fresh();
            const r = await call(() => client.outputs.start(hit.d.id, as));
            const o = r && r.output;
            return { status: o ? STATUS[o.state] || 'starting' : 'starting', attempt: o ? attemptOf(o.id, true) : null };
        },
        async stop(dest) {
            const hit = await find(dest.id);
            if (!hit) return;
            require('./live-feed').forget(startKey(hit.d));
            await call(() => client.outputs.stop(hit.d.id, as));
            // Stop while the slot's session is held on the card: the places let go now, not after the minutes.
            await require('./live-feed').endHeldFor(userId, hit.ref.managed_stream_id);
        },
        /** restream-manager getStreamStatus for a stream fed to OpenRestream: its outputs there, in Live's words. */
        async statusOf(stream) {
            const session = require('./live-feed').sessionOf(stream.id);
            if (!session || !stream.managed_stream_id) return [];
            const rows = new Map((await bySlot(stream.managed_stream_id)).map((x) => [x.d.id, x]));
            const out = [];
            for (const o of await client.outputs.ofSession(session, as) || []) {
                const x = rows.get(o.destination_id);
                if (!x || o.desired !== 'run' || !STATUS[o.state]) continue;   // stopped, or asked to stop: not on screen
                const status = STATUS[o.state];
                const restartScheduled = status === 'error' && !!o.next_restart_at;
                const diagnostic = o.last_error || status === 'failed' || status === 'error' ? issues.fromStored(o.last_error, x.d.platform) : null;
                const issue = issues.forStatus(diagnostic, { status, restartScheduled });
                const p = o.progress;
                out.push({
                    destId: x.row.id, platform: x.d.platform, attempt: attemptOf(o.id), status, issue,
                    startedAt: ms(o.started_at), liveAt: ms(o.live_at), uptimeMs: status === 'live' ? o.uptime_ms || 0 : 0,
                    restartAttempts: o.restart_attempts || 0, maxRestartAttempts: o.max_restart_attempts,
                    nextRestartAt: restartScheduled ? ms(o.next_restart_at) : null, lastError: issues.safeText(issue), transport: x.d.transport,
                    progress: p ? { fps: p.fps ?? null, bitrate_kbps: p.bitrate_kbps ?? null, speed: p.speed ?? null, dropped: p.dropped ?? 0, frame: p.frame ?? 0 } : null,
                });
            }
            return out;
        },
    };
    return store;
}

const live = {
    by: 'live',
    get: (id) => db.getRestreamDestinationById(id),
    forSlot: (userId, slotId) => db.getRestreamDestinationsForSlot(userId, slotId),
    ofSlot: (slotId) => db.getRestreamDestinationsByManagedStream(slotId),
    ofUser: (userId) => db.getRestreamDestinationsByUserId(userId),
    create: (userId, fields) => db.createRestreamDestination(userId, fields),
    update: (dest, fields) => db.updateRestreamDestination(dest.id, fields),
    remove: (dest) => db.deleteRestreamDestination(dest.id),
    clearCooldown: (dest) => db.clearRestreamDestinationCooldown(dest.id),
    setPageError: (dest, text) => db.setRestreamDestinationPageError(dest.id, text),
};

/** This person's subject when their restreams go through OpenRestream (restream_by openre and a subject), else null. */
async function openreSubject(userId) {
    if (await require('./restream-by').restreamBy(userId) !== 'openre') return null;
    return (await require('../auth/identity-sync').subjectOf(userId)) || null;
}

/** The destinations of this person: on OpenRestream (restream_by openre and a subject), else Live's rows. */
async function forUser(userId) {
    await require('./way-back').settled(userId);   // going back to Live at boot: the tab reads the rows once they are put back
    const subject = await openreSubject(userId);
    return subject ? storeFor(Number(userId), subject) : live;
}

/**
 * Live's own switches of one of this person's destinations (chat relay and channel, keep the title, PowerChat's two,
 * the linked account), without asking OpenRestream: the ref row for a person on it, else Live's row. The ones the
 * Restream tab wrote, for the readers that check a switch often (PowerChat for every relayed line and viewer count).
 * No person named: the destination's own person decides (a number is one destination's on both sides).
 */
async function ownOf(userId, destId) {
    const id = Number(destId);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    const who = userId != null ? Number(userId) : Number((await db.get('SELECT user_id FROM openre_destination_refs WHERE id = ?', [id]))?.user_id) || null;
    if (who && await openreSubject(who)) return await db.get('SELECT * FROM openre_destination_refs WHERE id = ? AND user_id = ?', [id, who]) || null;
    return db.get('SELECT * FROM restream_destinations WHERE id = ?', [id]);
}

/** A slot's destinations for the public reads (viewer counts): Live's rows, or the person's there, kept a moment. */
async function slotRows(userId, slotId) {
    const subject = await openreSubject(userId);
    if (!subject) return await db.getRestreamDestinationsForSlot(userId, slotId || null) || [];
    if (!slotId) return [];   // a destination there always belongs to a slot
    return remembered(`rows:${Number(userId)}:${Number(slotId)}`, () => storeFor(Number(userId), subject).forSlot(userId, slotId));
}

/**
 * The channel page's "also live on" links: { by, rows, statuses }. On Live: every row of the person and statuses null
 * (the page reads restream-manager's, as before). On OpenRestream: the live slots' destinations there and the outputs
 * of each stream fed there, in restream-manager getStreamStatus's shape; a stream Live restreams itself keeps Live's.
 */
async function channelView(userId, liveStreams = []) {
    const subject = await openreSubject(userId);
    if (!subject) return { by: 'live', rows: await db.getRestreamDestinationsByUserId(userId) || [], statuses: null };
    const store = storeFor(Number(userId), subject);
    const rows = [], statuses = [];
    for (const slotId of new Set(liveStreams.map((s) => s.managed_stream_id).filter(Boolean))) rows.push(...await slotRows(userId, slotId));
    for (const s of liveStreams) {
        const session = require('./live-feed').sessionOf(s.id);
        if (!session) { statuses.push(...require('../streaming/restream-manager').getStreamStatus(s.id)); continue; }
        statuses.push(...await remembered(`status:${s.id}:${session}`, () => store.statusOf(s)));
    }
    return { by: 'openre', rows, statuses };
}

module.exports = { forUser, ownOf, slotRows, channelView, live, settings, sameRow, refOf, _defs: defs, _seen: seen };
