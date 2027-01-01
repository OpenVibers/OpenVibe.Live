/**
 * OpenVibe.Live — the reads that used to hit Live's frozen `vods`/`clips`/`pastes` tables, answered
 * by OpenVibe.Media (VODs, clips) and OpenVibe.Community (pastes) instead (register C-73 step 2).
 *
 * The local tables stopped at the Media split: nothing recorded, clipped or pasted since then was
 * ever in them, and Media and Community hold the old rows as well (same VOD/clip ids; pastes by
 * slug). Every lookup here is best-effort. When the upstream is down it answers "nothing" (a null
 * id, an empty list, a zero or null count), never a stale local copy.
 *
 * Privacy follows access.js. A list anyone can read carries public items only. Hidden items are
 * asked for explicitly (include_private for Media; the owner or staff for pastes), and only on
 * paths that have already checked the caller is the owner or staff.
 *
 * Media lists have no batch-by-stream or date filter yet, so a few lookups ask per stream or cut
 * windows client-side (see the notes on each). docs/vods-and-clips.md lists the API additions.
 */
'use strict';
const db = require('../db/database');
const media = require('../media-client');
const pastesClient = require('../pastes-client');

const TIMEOUT_MS = 5000;
const AI_SOURCE_WAIT_MS = 1500;   // topContentRanges: the most an AI clip's recording lookup may take (then: no AI clip)
const rowsOf = (r, key) => (r && Array.isArray(r[key]) ? r[key] : (Array.isArray(r) ? r : []));
const totalOf = (r, rows) => (r && Number.isFinite(Number(r.total)) ? Number(r.total) : rows.length);

/** Listed for everyone. A row without `visibility` is a legacy one, where is_public decides. */
function isPublic(row) {
    if (!row) return false;
    // share.v1's current audience can restrict a row to named people independently of the legacy visibility column.
    if (row.audience != null && row.audience !== 'public') return false;
    if (row.visibility) return row.visibility === 'public';
    return row.is_public === true || row.is_public === 1 || row.is_public === '1';
}
/** A finished recording (not in progress, not an ephemeral clips-only one). */
const finished = (v) => !!v && !v.is_recording && !v.clips_only;
/** SQLite 'YYYY-MM-DD HH:MM:SS' (UTC) or ISO → ms. */
const ts = (s) => { const n = Date.parse(String(s || '').replace(' ', 'T').replace(/(T\d\d:\d\d:\d\d)$/, '$1Z')); return Number.isFinite(n) ? n : 0; };

/** Successful answers are kept for ttlMs. A failure is not cached, so the next caller retries. */
function ttlCache(ttlMs, max = 1000) {
    const map = new Map();
    return {
        async get(key, load) {
            const hit = map.get(key);
            if (hit && Date.now() - hit.at < ttlMs) return hit.value;
            const value = await load();
            if (map.size >= max) map.delete(map.keys().next().value);
            map.set(key, { at: Date.now(), value });
            return value;
        },
        clear() { map.clear(); },
    };
}

/** fn over items, at most n at a time. */
async function pool(items, n, fn) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
        while (next < items.length) { const i = next++; await fn(items[i], i); }
    }));
}

function transcriptText(json) {
    try {
        const segs = JSON.parse(json || '[]');
        return Array.isArray(segs) ? segs.map((s) => String((s && s.text) || '').trim()).filter(Boolean).join(' ') : '';
    } catch { return ''; }
}
/** Live's own AI text (vod_ai_state / clip_ai_state) laid over a Media row. */
function withAiState(row, state) {
    const out = { ...row, duration_seconds: Number(row.duration_seconds ?? row.duration) || 0 };
    if (state) {
        if (state.ai_overview || state.ai_overview_short) out.ai_overview = state.ai_overview || state.ai_overview_short;
        if (state.ai_overview_short) out.ai_overview_short = state.ai_overview_short;
        const text = transcriptText(state.ai_transcript_json);
        if (text) out.ai_transcript = text;
    }
    return out;
}
const aiState = async (fn, id) => { try { return (await fn(id)) || null; } catch { return null; } };

// ── VODs ─────────────────────────────────────────────────────────────────────

const _streamVod = ttlCache(5 * 60_000);
/**
 * Every public, finished recording of each stream, oldest part first (a reconnect rolls the recording to a new part).
 * Media has no batch filter by stream id, so this asks per stream, six at a time, and remembers each answer (also "no
 * recording") for five minutes. The whole lookup gets `budgetMs`: a stream not asked about by then is left out of the
 * map this time, so a slow Media cannot hold a list for minutes. requireFresh makes Media re-authorize the public
 * parts now, rather than reuse a previous public answer. → Map(streamId → rows[]): an empty list is Media's
 * answer "none"; a stream missing from the map is not known. `incomplete` contains streams for which only the
 * first page could be verified: existing public parts prove presence, but missing parts and total duration are unknown.
 */
async function publicPartsForStreams(streamIds, { budgetMs = 4000, requireFresh = false } = {}) {
    const ids = [...new Set((streamIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    const out = new Map();
    if (requireFresh) out.incomplete = new Set();
    const pageSize = 20;
    const deadline = Date.now() + budgetMs;
    const ctrl = requireFresh ? new AbortController() : null;
    let timer;
    const read = () => pool(ids, 6, async (sid) => {
        const left = deadline - Date.now();
        if (left <= 0 || ctrl?.signal.aborted) return;
        try {
            let partial = false;
            const load = async () => {
                // Every part (include_parts) and oldest first: Media normally lists only a recording's first part,
                // and its first part must be on the page even for a stream with more than 20.
                const opts = { timeoutMs: Math.min(TIMEOUT_MS, left), ...(ctrl ? { signal: ctrl.signal } : {}) };
                const list = await media.listVods({ stream_id: sid, limit: pageSize, order: 'oldest', include_parts: 1 }, opts);
                if (requireFresh && !Array.isArray(list?.vods) && !Array.isArray(list)) throw new Error('Missing VOD list');
                const rows = rowsOf(list, 'vods');
                if (requireFresh) {
                    if (rows.length > pageSize) throw new Error('Oversized VOD page');
                    const total = list?.total == null ? null : Number(list.total);
                    // Use the raw count, not the filtered count. A full legacy page without pagination
                    // metadata is not proof this is the final page; neither is a contradictory count.
                    partial = list?.hasMore === true || (total != null && total !== rows.length)
                        || (total == null && list?.hasMore !== false && rows.length === pageSize);
                }
                return rows.filter((v) => isPublic(v) && finished(v)
                    && (!requireFresh || (Number(v.stream_id) === sid && (v.audience == null || v.audience === 'public'))))
                    .sort((a, b) => Number(a.id) - Number(b.id));
            };
            const parts = requireFresh ? await load() : await _streamVod.get(sid, load);
            // In addition to cancellation, ignore late results from an upstream that doesn't honor it.
            if (!ctrl || (!ctrl.signal.aborted && Date.now() < deadline)) {
                out.set(sid, parts);
                if (partial) out.incomplete.add(sid);
            }
        } catch { /* Media down: not known this time */ }
    });
    if (ctrl) {
        const budget = new Promise((resolve) => { timer = setTimeout(() => { ctrl.abort(); resolve(); }, budgetMs); });
        try { await Promise.race([budget, read()]); } finally { clearTimeout(timer); }
    } else await read();
    return out;
}
/**
 * The public, finished VOD of each stream: its first part, which plays the whole recording once Media has joined the
 * parts (and was the only part Media listed before include_parts). → Map(streamId → row)
 */
async function publicVodsForStreams(streamIds, opts = {}) {
    const out = new Map();
    for (const [sid, parts] of await module.exports.publicPartsForStreams(streamIds, opts)) {
        if (parts.length) out.set(sid, parts[0]);
    }
    return out;
}

/**
 * The recently-ended list's VOD fields (vod_id, vod_is_public, vod_thumbnail_url, vod_duration, vod_preview_url,
 * vod_preview_webm_url),
 * which getRecentStreams used to join from the local table. A public VOD or nothing: never the id
 * or thumbnail of a private or unlisted one.
 *
 * `vod_duration` is what the card's VOD really plays: the first part's own length, or the whole
 * recording's once Media confirms it has joined the parts. Never the parts added up — a stream recorded in parts (a
 * reconnect, a camera switch, rolls the recording to a new part) opens its first part, which plays alone until then:
 * stream 3344 was 2:36 long, recorded as 0:58 + 0:07 + 0:24, and the card said 0:58 (12-17, the X8 audit).
 */
async function attachPublicVods(streams) {
    const list = Array.isArray(streams) ? streams : [];
    const ids = [...new Set(list.map((s) => Number(s.id)))];
    const cards = new Map();
    const joinedCandidates = new Map();
    // Re-authorize every public card instead of trusting the parts cache, including Media client's shared reads.
    // The entire page shares a budget, including a queue slot, auth, both upstream reads and the response body.
    const deadline = Date.now() + RECORDING_READ_MS;
    const ctrl = new AbortController();
    const opts = () => {
        const timeoutMs = deadline - Date.now();
        return !ctrl.signal.aborted && timeoutMs > 0 ? { timeoutMs, signal: ctrl.signal } : null;
    };
    let timer;
    const budget = new Promise((resolve) => {
        timer = setTimeout(() => { ctrl.abort(); resolve(); }, RECORDING_READ_MS);
    });
    const readPage = async () => {
        await pool(ids, 6, async (sid) => {
            const firstOpts = opts();
            if (!firstOpts) return;
            let parts;
            try { parts = await freshPublicParts(sid, 20, firstOpts); } catch { return; }
            if (!opts() || !parts.length) return;
            const first = parts[0];
            const own = Number(first.duration_seconds ?? first.duration) || 0;
            cards.set(sid, { first, seconds: own });
            const summary = first.recording;
            if (summary && Number(summary.parts) > 1 && Number(summary.first_vod_id) === Number(first.id) && summary.recording_id) {
                joinedCandidates.set(sid, parts);
            }
        });
        // Optional duration lookups must not occupy slots needed to determine whether another card can show a replay.
        await pool([...joinedCandidates], 6, async ([sid, parts]) => {
            const first = parts[0];
            const readOpts = opts();
            if (!readOpts) return;
            try {
                const key = require('../streaming/recordings').keyOf(sid);
                const whole = await media.getRecording(key, readOpts);
                if (!opts() || !whole || whole.key !== key || whole.id !== first.recording.recording_id
                    || Number(whole.vod_id) !== Number(first.id) || !whole.hls_url) return;
                const joined = whole.parts;
                if (!Array.isArray(joined) || joined.length < 2 || joined.length > 500 || Number(joined[0].vod_id) !== Number(first.id)) return;
                // A tenant recording's playlist is not evidence of public visibility. Check all of its current
                // part ids against Media's independent list of public, finished VODs; an oversized page fails closed.
                const all = joined.length > 20 ? await freshPublicParts(sid, joined.length, opts()) : parts;
                if (!opts()) return;
                const eligible = new Set(all.map((v) => Number(v.id)));
                if (!eligible.has(Number(first.id))) { cards.delete(sid); return; }
                if (!joined.every((p) => eligible.has(Number(p.vod_id)))) return;
                const seconds = Number(whole.duration_seconds ?? whole.duration_ms / 1000);
                if (Number.isFinite(seconds) && seconds > 0) cards.set(sid, { first, seconds });
            } catch { /* Recording not confirmed; keep the part's separately verified public metadata. */ }
        });
    };
    try { await Promise.race([budget, readPage()]); } finally { clearTimeout(timer); }
    for (const s of list) {
        const card = cards.get(Number(s.id));
        const v = card?.first;
        s.vod_id = v ? v.id : null;
        s.vod_is_public = v ? 1 : null;
        s.vod_thumbnail_url = v ? media.publicUrl(v.thumbnail_url) : null;
        s.vod_duration = card ? card.seconds : null;
        // The recording's six-second preview (Media's preview.make, ask 355), for the card's moving preview.
        s.vod_preview_url = v && v.preview_url ? media.publicUrl(v.preview_url) : null;
        s.vod_preview_webm_url = v && v.preview_webm_url ? media.publicUrl(v.preview_webm_url) : null;
    }
    return list;
}

const RECORDING_READ_MS = 1500;

async function freshPublicParts(sid, limit, opts) {
    if (!opts || !Number.isSafeInteger(sid) || sid <= 0) return [];
    const list = await media.listVods({ stream_id: sid, limit, order: 'oldest', include_parts: 1 }, opts);
    // share.v1 can restrict the effective audience to named people independently of the legacy visibility column.
    return rowsOf(list, 'vods').filter((v) => Number(v?.stream_id) === sid && isPublic(v) && finished(v)
        && (v.audience == null || v.audience === 'public'))
        .sort((a, b) => Number(a.id) - Number(b.id));
}

/**
 * stream id → public VOD id for one streamer (the AI timeline's links), newest VOD per stream.
 * Pages through Media's list, 500 at a time, up to 2,000 VODs. `complete` is false when Media did
 * not answer, so the caller does not cache a timeline with every link missing.
 */
async function publicVodIdsByStream(userId) {
    const byStream = new Map();
    const PAGE = 500;
    try {
        for (let offset = 0; offset < 2000; offset += PAGE) {
            const rows = rowsOf(await media.listVods({ user_id: userId, limit: PAGE, offset }, { timeoutMs: TIMEOUT_MS }), 'vods');
            for (const v of rows) {
                if (!v || !v.stream_id || !isPublic(v) || !finished(v)) continue;
                const sid = Number(v.stream_id);
                if (!byStream.has(sid) || Number(v.id) > byStream.get(sid)) byStream.set(sid, Number(v.id));
            }
            if (rows.length < PAGE) break;
        }
        return { byStream, complete: true };
    } catch {
        return { byStream, complete: false };
    }
}

/**
 * stream id → VOD for one slot's sessions (its owner's workspace history), newest VOD per stream.
 * Private VODs and recordings in progress are included: only the slot's owner reads this.
 */
async function vodsForManagedStream(managedStreamId) {
    const out = new Map();
    try {
        const r = await media.listVods({ managed_stream_id: managedStreamId, include_private: 1, include_recording: 1, limit: 200 }, { timeoutMs: TIMEOUT_MS });
        for (const v of rowsOf(r, 'vods')) {
            if (!v || !v.stream_id) continue;
            const sid = Number(v.stream_id);
            const cur = out.get(sid);
            if (!cur || Number(v.id) > Number(cur.id)) out.set(sid, v);
        }
    } catch { /* Media down: the sessions show without a VOD link */ }
    return out;
}

/**
 * A streamer's finished VODs, newest first, with Live's AI text (ai_overview, ai_transcript) laid
 * over Media's row. includePrivate is for staff tools only.
 */
async function userVods(userId, { includePrivate = false, limit = 20, orNull = false } = {}) {
    let out;
    try { out = await media.listVods({ user_id: userId, include_private: includePrivate ? 1 : undefined, limit }, { timeoutMs: TIMEOUT_MS, whole: true }); }
    catch { return orNull ? null : []; }   // orNull: for a caller that must tell a failed read from an empty list
    // A 200 whose body never came (or was not a list) is a failed read too, not "no recordings" (2026-12-24 review).
    const rows = out && Array.isArray(out.vods) ? out.vods : (Array.isArray(out) ? out : null);
    if (!rows) return orNull ? null : [];
    const keep = rows.filter((v) => finished(v) && (includePrivate || isPublic(v)));
    return Promise.all(keep.map(async (v) => withAiState(v, await aiState(db.getVodAiState, v.id))));
}

/** Every finished VOD, and the public ones (the admin dashboard). null when Media did not answer. */
async function vodCounts() {
    const [all, pub] = await Promise.all([
        media.listVods({ include_private: 1, limit: 1 }, { timeoutMs: TIMEOUT_MS }).catch(() => null),
        media.listVods({ limit: 1 }, { timeoutMs: TIMEOUT_MS }).catch(() => null),
    ]);
    const n = (r) => (r && Number.isFinite(Number(r.total)) ? Number(r.total) : null);
    return { total: n(all), public: n(pub) };
}

// ── Clips ────────────────────────────────────────────────────────────────────

/** Clips a user made, newest first, with Live's AI text. includePrivate is for staff tools only. */
async function userClips(userId, { includePrivate = false, limit = 20 } = {}) {
    let rows;
    try { rows = rowsOf(await media.listClips({ user_id: userId, include_private: includePrivate ? 1 : undefined, limit }, { timeoutMs: TIMEOUT_MS }), 'clips'); }
    catch { return []; }
    const keep = rows.filter((c) => includePrivate || isPublic(c));
    return Promise.all(keep.map(async (c) => withAiState(c, await aiState(db.getClipAiState, c.id))));
}

/** Clips this user took of other streamers: the Clips Taken tab badge, counted like the tab lists them. */
async function countClipsTaken(userId, { includePrivate = false } = {}) {
    try {
        const r = await media.listClips({ user_id: userId, include_private: includePrivate ? 1 : undefined, hide_self: 1, limit: 1 }, { timeoutMs: TIMEOUT_MS });
        return totalOf(r, rowsOf(r, 'clips'));
    } catch { return 0; }
}

/** Every clip of one stream (by the stream or by its VOD), any visibility. An internal signal, never listed. */
async function streamClips(streamId, vodId) {
    const asks = [];
    if (streamId) asks.push(media.listClips({ stream_id: streamId, include_private: 1, limit: 500 }, { timeoutMs: TIMEOUT_MS }));
    if (vodId) asks.push(media.listClips({ vod_id: vodId, include_private: 1, limit: 500 }, { timeoutMs: TIMEOUT_MS }));
    const byId = new Map();
    for (const r of await Promise.all(asks.map((p) => p.catch(() => null)))) {
        for (const c of rowsOf(r, 'clips')) if (c && c.id != null) byId.set(c.id, c);
    }
    return [...byId.values()];
}

/**
 * Seconds into the VOD where people clipped (the AI moment picker's strongest signal). The AI's own clips are left out
 * (item 151, C08): they are not people choosing a moment, and counting them made every AI clip a reason for the next.
 */
async function clipStartTimes(streamId, vodId) {
    return (await streamClips(streamId, vodId))
        .filter((c) => c.auto_generated !== true)
        .map((c) => Number(c.start_time)).filter((t) => t > 0).map(Math.floor).sort((a, b) => a - b);
}

/**
 * stream_analytics.clips_created from Media. computeAndCacheStreamAnalytics (database.js) keeps the
 * last value it has and calls this, since it runs synchronously when a stream ends.
 */
async function refreshStreamClipCount(streamId) {
    try {
        const r = await media.listClips({ stream_id: streamId, include_private: 1, limit: 1 }, { timeoutMs: TIMEOUT_MS });
        const n = totalOf(r, rowsOf(r, 'clips'));
        await db.setStreamAnalyticsClipCount(streamId, n);
        return n;
    } catch { return null; }
}

/**
 * The most-viewed public VOD and clip of a streamer for this week, this month and all time (the
 * offline screen's cycler). Media lists have no date filter, so the week and month are cut from the
 * newest 100 VODs and clips (more than 100 in a month loses only that month's oldest), and all time
 * also asks Media for its most-viewed. The streamer's name rides along on each row as it used to.
 * An AI clip is a candidate only while the recording it was cut from is public (recording-shown.js); when Media does not
 * say, no AI clip is (`track.partial` is set, so the caller keeps the answer briefly).
 */
async function topContentRanges(user, { track = null } = {}) {
    const ask = (fn, query) => fn(query, { timeoutMs: TIMEOUT_MS }).then((r) => r, () => null);
    const [vNew, vTop, cNew, cTop] = await Promise.all([
        ask(media.listVods, { user_id: user.id, order: 'newest', limit: 100 }),
        ask(media.listVods, { user_id: user.id, order: 'views', limit: 1 }),
        ask(media.listClips, { channel_user_id: user.id, order: 'newest', limit: 100 }),
        ask(media.listClips, { channel_user_id: user.id, order: 'views', limit: 1 }),
    ]);
    const who = { username: user.username, display_name: user.display_name, avatar_url: user.avatar_url, profile_color: user.profile_color };
    const top = (rows, since) => {
        const best = rows.filter((r) => r && isPublic(r) && finished(r) && (since == null || ts(r.created_at) >= since))
            .sort((a, b) => (Number(b.view_count) || 0) - (Number(a.view_count) || 0) || ts(b.created_at) - ts(a.created_at))[0];
        return best ? { ...best, ...who } : null;
    };
    const vods = rowsOf(vNew, 'vods');
    // Lazy: recording-shown.js requires this file.
    const shownClips = (rows) => require('./recording-shown').clipsShown(rows.filter((r) => r && isPublic(r) && finished(r)), { waitMs: AI_SOURCE_WAIT_MS, track, checkStream: true });
    const [clips, clipsTop] = await Promise.all([shownClips(rowsOf(cNew, 'clips')), shownClips(rowsOf(cTop, 'clips'))]);
    const week = Date.now() - 7 * 86400_000;
    const month = (() => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - 1); return d.getTime(); })();
    return {
        week: { vod: top(vods, week), clip: top(clips, week) },
        month: { vod: top(vods, month), clip: top(clips, month) },
        all: { vod: top([...rowsOf(vTop, 'vods'), ...vods], null), clip: top([...clipsTop, ...clips], null) },
    };
}

// ── Pastes (OpenVibe.Community) ─────────────────────────────────────────────────────────────

/** Throws when the upstream fails (so a count cache never keeps a failure as zero). */
async function _listUserPastes(user, { limit = 30, offset = 0, type, hidden = false }) {
    // Community lists one person's pastes by username. Hidden ones only for the owner (act as them)
    // or staff (X-OV-Staff): Live says which, after its own check of the caller.
    const act = hidden === 'owner' ? { liveUserId: user.id } : (hidden === 'staff' ? { staff: true } : {});
    const out = await pastesClient.request('GET', '', { query: { username: user.username, include_unlisted: hidden ? 1 : undefined, type, limit, offset }, act, timeoutMs: TIMEOUT_MS });
    // The client answers null when the body read failed after a 200 (a timeout mid-body): that is a failure, not an empty
    // list (2026-12-24 review: it emptied the overview of a streamer whose only public source was a paste).
    if (!(out && Array.isArray(out.pastes)) && !Array.isArray(out)) throw new Error('Community answered without a list');
    let pastes = rowsOf(out, 'pastes');
    if (!hidden) pastes = pastes.filter((p) => p && p.visibility === 'public');
    return { pastes, total: totalOf(out, pastes) };
}

/**
 * One person's pastes, newest first (pinned first, as the upstream lists them). `hidden`: false
 * (public only), 'owner' or 'staff'. Pass 'owner'/'staff' only once the caller has been checked to
 * be that. `type`: 'paste' | 'screenshot'. → { pastes, total }, empty when the upstream is down, unless `strict`: then
 * an outage throws, for a caller that must not show it as "no pastes" (a channel's Pastes tab and its count).
 */
async function userPastes(user, opts = {}) {
    if (!user || !user.id || !user.username) return { pastes: [], total: 0 };
    try { return await _listUserPastes(user, opts); } catch (err) { if (opts.strict) throw err; return { pastes: [], total: 0 }; }
}

const _pasteCounts = ttlCache(60_000);
/** How many pastes a person has (tab badges, the setup hub). Cached for a minute. */
async function countUserPastes(user, { hidden = false } = {}) {
    if (!user || !user.id || !user.username) return 0;
    try {
        return await _pasteCounts.get(`${user.id}:${hidden || 'public'}`, async () => (await _listUserPastes(user, { hidden, limit: 1 })).total);
    } catch { return 0; }
}

/** A streamer's pastes with their AI fields, any visibility: the staff-side overview and AI explorer. */
async function userPastesForAi(user, limit = 30) {
    const { pastes } = await userPastes(user, { hidden: 'staff', limit });
    return pastes.map((p) => ({
        id: p.id, slug: p.slug, type: p.type, title: p.title,
        ai_summary: p.ai_summary || null, ai_tags: p.ai_tags || null, ai_analyzed_at: p.ai_analyzed_at || null,
        created_at: p.created_at,
    }));
}

/**
 * A streamer's public pastes with their AI fields and the stream or recording each came from (an AI note names its
 * stream, or its recording in metadata.vod_id): what the overview everybody reads may be written from. null when
 * Community did not answer (a timeout is not "no pastes": the overview job must not clear a saved overview on it).
 */
async function publicPastesForAi(user, limit = 30, { unchecked, pages = 8 } = {}) {
    if (!user || !user.id || !user.username) return [];
    // Community answers one page and its total: the rest are asked for too (2026-12-24 review: the only summarized paste was
    // the 26th, the job saw 25, and a page it had not read counted as "nothing public"). Any page left unread, whatever
    // the cap or an empty page says, sets unchecked.partial so the caller keeps what it saved.
    // A total that changes between pages means the list moved under the reads: a paste deleted on page one slides the next
    // one onto it, the offset skips it, and the paste read before the delete still counts (review of 2bf40656, point 2).
    // That read is not complete either, whatever the counts say.
    // A delete and another paste made public between two pages leave the total as it was and still skip one (review of
    // a8f6c8c1, point 3): no single read of several pages can tell. `unchecked.pages` and `unchecked.read` (each paste as
    // read, in order, with whether it has a summary) let a caller about to clear read again and compare (sameRead).
    const seen = new Map();
    let total = 0, firstTotal = null, moved = false, asked = 0;
    try {
        for (let page = 0, offset = 0; page < Math.max(1, pages); page++) {
            asked++;
            const got = await _listUserPastes(user, { limit, offset });
            total = got.total;
            if (firstTotal === null) firstTotal = total;
            else if (total !== firstTotal) moved = true;
            for (const p of got.pastes) if (p && !seen.has(p.id)) seen.set(p.id, p);
            offset += got.pastes.length;
            if (!got.pastes.length || seen.size >= total) break;
        }
    } catch { return null; }
    if ((moved || seen.size < total) && unchecked) unchecked.partial = true;
    const pastes = [...seen.values()];
    if (unchecked) { unchecked.pages = asked; unchecked.read = pastes.map((p) => `${p.id}:${p.visibility}:${p.ai_summary ? 1 : 0}`); }
    return pastes.filter((p) => p && p.visibility === 'public').map((p) => {
        let m = p.metadata;
        if (typeof m === 'string') { try { m = JSON.parse(m); } catch { m = null; } }
        if (!m || typeof m !== 'object') m = {};
        const vodLink = /(?:^|\/)vod\/(\d+)/.exec(String(m.vod_link || ''));
        return {
            id: p.id, slug: p.slug, type: p.type, title: p.title,
            ai_summary: p.ai_summary || null, ai_tags: p.ai_tags || null, created_at: p.created_at,
            stream_id: Number(p.stream_id || m.stream_id) || null, vod_id: Number(m.vod_id || (vodLink && vodLink[1])) || null,
        };
    });
}

/** Two reads of publicPastesForAi (their `unchecked` states) found the same pastes in the same order, each as summarized. */
function sameRead(a, b) {
    const x = a && a.read, y = b && b.read;
    return Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((v, i) => v === y[i]);
}

/** The person's avatar uploads: their screenshot pastes tagged metadata.kind = 'avatar'. */
async function avatarPastes(user, limit = 60) {
    const { pastes } = await userPastes(user, { type: 'screenshot', hidden: 'owner', limit: 200 });
    const kind = (p) => {
        let m = p && p.metadata;
        if (typeof m === 'string') { try { m = JSON.parse(m); } catch { m = null; } }
        return m && typeof m === 'object' ? m.kind : null;
    };
    return pastes.filter((p) => kind(p) === 'avatar').slice(0, limit);
}

// ── Site totals (home hero, SEO) ─────────────────────────────────────────────

let _mediaStats = { at: 0, data: null };
const SITE_STATS_TTL_MS = 5 * 60_000;
/** Media's per-app counters (VODs, clips, archived hours). Cached five minutes; retried 30 s after a failure. */
async function siteMediaStats() {
    if (Date.now() - _mediaStats.at < SITE_STATS_TTL_MS) return _mediaStats.data;
    try {
        _mediaStats = { at: Date.now(), data: await media.request('GET', '/stats', { timeoutMs: TIMEOUT_MS }) };
    } catch (err) {
        console.warn('[Home] Media stats unavailable:', err.message);
        _mediaStats.at = Date.now() - SITE_STATS_TTL_MS + 30_000;
    }
    return _mediaStats.data;
}

let _pasteStats = { at: 0, data: null };
/**
 * Paste totals from OpenVibe.Community ({ pastes, pasteText, pasteImages }), or null while it is
 * unreachable. Cached five minutes; retried 30 s after a failure.
 */
async function sitePasteStats() {
    if (Date.now() - _pasteStats.at < SITE_STATS_TTL_MS) return _pasteStats.data;
    try {
        const out = await pastesClient.request('GET', '/admin/stats', { act: { staff: true }, timeoutMs: TIMEOUT_MS });
        const s = (out && out.stats) || {};
        _pasteStats = { at: Date.now(), data: { pastes: Number(s.total) || 0, pasteText: Number(s.textPastes) || 0, pasteImages: Number(s.screenshots) || 0 } };
    } catch (err) {
        console.warn('[Home] Community paste stats unavailable:', err.message);
        _pasteStats.at = Date.now() - SITE_STATS_TTL_MS + 30_000;
    }
    return _pasteStats.data;
}

/**
 * The archive counters on top of Live's own stats: VODs, clips, hours from Media; pastes from
 * Community, the paste authority (Media stopped carrying paste counts). Fields stay null when the
 * service that owns them did not answer.
 */
async function withArchiveStats(stats) {
    const [m, p] = await Promise.all([siteMediaStats(), sitePasteStats()]);
    stats.pastes = null;
    stats.pasteImages = null;
    stats.pasteText = null;
    if (m) {
        stats.vods = m.vods;
        stats.clips = m.clips;
        stats.streamHours = Math.round((m.durationSeconds || 0) / 3600);
        stats.recent = { ...stats.recent, vods: m.recent?.vods, clips: m.recent?.clips, hours: m.recent?.hours };
    }
    if (p) Object.assign(stats, p);
    return stats;
}

function _resetCaches() {
    _streamVod.clear(); _pasteCounts.clear();
    _mediaStats = { at: 0, data: null }; _pasteStats = { at: 0, data: null };
}

module.exports = {
    isPublic, finished,
    publicPartsForStreams, publicVodsForStreams, attachPublicVods, publicVodIdsByStream, vodsForManagedStream, userVods, vodCounts,
    userClips, countClipsTaken, streamClips, clipStartTimes, refreshStreamClipCount, topContentRanges,
    userPastes, countUserPastes, userPastesForAi, publicPastesForAi, sameRead, avatarPastes,
    siteMediaStats, sitePasteStats, withArchiveStats,
    _resetCaches,
};
