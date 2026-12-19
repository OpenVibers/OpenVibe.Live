'use strict';

// Finished Media recordings are analysed as one OpenVibe.AI workflow run. This
// module never decodes media on Live; the signed URL also works for private items.
const db = require('../db/database');
const media = require('../media-client');
const aiService = require('./ai-service');
const { inVodTime, clockMapping } = require('../media-proxy/vod-time');
const { clipPlanOf, clipObjectBinding, verifiedClipSourceRevision } = require('../media-proxy/source-revision');

const inFlight = new Set();
let failures = 0;
let failureCounter = null;

function enabled() { return String(process.env.LIVE_MEDIA_ANALYSIS || 'local').toLowerCase() === 'ai'; }
function registerMetrics(registry) {
    if (registry && typeof registry.counter === 'function') {
        failureCounter = registry.counter({ name: 'live_media_analysis_retry_total', help: 'Finished media analyses deferred after an OpenVibe.AI failure', labelNames: ['kind'] });
    }
}
function retryMinutes(attempt) { return Math.min(360, 2 ** Math.min(8, Math.max(0, attempt - 1))); }

/** The verified clip object binding for an item (med_ id + content hash), or null. */
async function clipBindingFor(item) {
    try {
        if (!item || item.id == null) return null;
        const obj = await media.getObjectV2(`legacy:${media.MEDIA_APP_ID}:clip:${item.id}`, { timeoutMs: 2000 }).catch(() => null);
        const binding = clipObjectBinding(obj);
        if (!binding || !obj) return null;
        // Immutable-input requirement (#692): hashing a fresh download at
        // publication proves nothing about what AI read, so the byte source
        // itself must be immutable -- a ready, file-backed object whose verified
        // copy checksums to content_hash (clipObjectBinding): Media never
        // rewrites a ready object's bytes (a re-cut is a NEW object), so the
        // object address serves the captured bytes at AI ingest and forever.
        // A timeline-served (virtual, non-materialized) clip's served bytes are
        // generated from the source timeline at fetch time and can change under
        // the same object id -- it can never carry a proof. No re-fetch at
        // publication either: no size/time cap silently drops stamps.
        if (obj.lifecycle_status !== 'ready') return null;
        const md = obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : null;
        if (md && md.virtual === true && md.materialized !== true) return null;
        return binding;
    } catch { return null; }
}

async function source(kind, item) {
    // A clip's analysis reads a VERSION-BOUND byte source (#692): the signed
    // address of the verified clip OBJECT (immutable med_ id), never the mutable
    // clip id -- a same-window replacement re-points the clip id but cannot
    // change what this URL serves (a ready object's bytes never change in place).
    // Without a verified binding the legacy clip-id URL is the fallback and the
    // generation stays unstamped.
    let binding = null;
    if (kind === 'clip') {
        binding = await clipBindingFor(item);
        if (binding && typeof media.signedObjectUrl === 'function') {
            const signed = await media.signedObjectUrl(binding.id, 3600).catch(() => null);
            if (signed && signed.url) return { url: signed.url, binding };
        }
        binding = null;
    }
    const signed = await media.signedMediaUrl(kind, item.id, 6 * 3600).catch(() => null);
    if (signed && signed.url) return { url: signed.url, binding };
    const meta = kind === 'vod' ? await media.getVod(item.id).catch(() => null) : await media.getClip(item.id).catch(() => null);
    if (meta && meta.playback_url) return { url: media.publicUrl(meta.playback_url), binding };
    return { url: kind === 'vod' ? media.vodPlaybackUrl(item.id) : media.clipUrl(item.id), binding };
}

const MAX_SOURCE_TRACK_CHARS = 200000;   // AI's /v1/audio/translate total cap
const MAX_CAPTION_PUBLISH_ATTEMPTS = 5;

/**
 * The authoritative Media object id for a vod/clip (M33 Review 7): Media's vod/clip views
 * deliberately carry no object_id, so resolve it through the objects API by legacy ref
 * (legacy:<app>:<kind>:<id> — the same refs Live builds elsewhere). An item that already
 * carries object_id (local rows) needs no lookup.
 */
async function resolveObjectId(kind, item) {
    if (item && typeof item.object_id === 'string' && item.object_id) return item.object_id;
    if (!item || item.id == null) return null;
    try {
        const obj = await media.getObjectV2(`legacy:${media.MEDIA_APP_ID}:${kind}:${item.id}`);
        const id = obj && (obj.id || obj.object_id);
        return typeof id === 'string' && id.startsWith('med_') ? id : null;
    } catch { return null; }
}

/**
 * Clip generation proof (#692 clip gating, the capture half): before a clip analysis
 * runs, capture the verified clip snapshot the generation will describe -- the clip
 * id, its exact window and its verified clip object (med_ id + content hash),
 * bound to the source recording's verified revision, proved with the same bounded
 * fresh reads the clip detail uses (server/media-proxy/clips.js). The plan string
 * already binds object+window+source id; the stamp binds the source revision.
 * At registration the proof is re-presented: only an unchanged plan AND the same
 * stamp send source_revision -- a replaced clip object (same window), a re-trim, a
 * replaced source, or any missing proof publishes unstamped (AI stores it
 * unstamped and the reader withholds), never a wrong-snapshot stamp. The proof
 * is bound to ONE transcript generation (clip id + transcript attempt) and frozen
 * at that run's first submission: a rejoined queued run never recaptures, so an
 * old run's transcript can never publish under a replacement clip's revision,
 * and a failed capture freezes the generation unstamped rather than letting a
 * later retry borrow another run's proof. It rides the persisted publish retries
 * in-module; a restart loses it and fails closed (unstamped). Service context
 * only: no viewer gate here -- the reader
 * re-checks access against fresh detail when it matches the stamp.
 */
const clipGenerations = new Map();   // `${clipId}:${attemptNo}` -> { proof|null }, frozen at first submission
function clipGenerationKey(id, attemptNo) { return `${Number(id)}:${Number(attemptNo) || 0}`; }
function rememberClipGeneration(key, proof) {
    clipGenerations.delete(key);
    clipGenerations.set(key, { proof: proof || null });
    while (clipGenerations.size > 1000) clipGenerations.delete(clipGenerations.keys().next().value);
}
function persistedClipProof(stateRow, attemptNo) {
    if (!stateRow || stateRow.ai_proof_attempt == null || Number(stateRow.ai_proof_attempt) !== Number(attemptNo)) return undefined;
    return stateRow.ai_proof_plan && stateRow.ai_proof_stamp && stateRow.ai_proof_object_id
        ? { plan: stateRow.ai_proof_plan, stamp: stateRow.ai_proof_stamp, objectId: stateRow.ai_proof_object_id } : null;
}
function clipProofReads() {
    return {
        readClip: (id, signal) => media.getClip(id, { headers: { 'x-ov-fresh-read': '1' }, signal }),
        readVod: (id, signal) => media.getVod(id, { headers: { 'x-ov-fresh-read': '1' }, signal }),
        readClipObject: (id, signal) => media.getObjectV2(`legacy:${media.MEDIA_APP_ID}:clip:${id}`, { signal }),
        presentCurrent: (raw) => db.tx(async () => {
            if (!raw.stream_id) return null;
            const history = require('../streaming/stream-history');
            const streamNow = await db.getStreamById(raw.stream_id);
            if (!streamNow) return null;
            const partNow = await history.partForVod(raw.id, { strict: true });
            const current = { ...raw, stream_started_at: streamNow.started_at, stream_ended_at: streamNow.ended_at };
            if (partNow) current.stream_offset_sec = partNow.at;
            await require('../media-proxy/vods').presentRecordingShape(current, { strict: true });
            return current;
        }, { isolation: 'repeatable read', readOnly: true, retries: 0 }),
    };
}
async function captureClipProof(item, attemptNo, binding, stateRow) {
    const key = item && item.id != null ? clipGenerationKey(item.id, attemptNo) : null;
    if (key) {
        const existing = clipGenerations.get(key);
        if (existing) return existing.proof;   // frozen at first submission: a rejoined run never recaptures
    }
    // Persisted proof for THIS attempt wins across restarts: a rejoined queued
    // run whose first submission froze proof in clip_ai_state never recaptures
    // (the replacement's proof must not attach to the older result).
    const persisted = persistedClipProof(stateRow, attemptNo);
    if (persisted !== undefined) {
        if (key) rememberClipGeneration(key, persisted);
        return persisted;
    }
    let proof = null;
    try {
        if (item && item.id != null && binding) {
            const clip = await media.getClip(item.id).catch(() => null);
            const plan = clip ? clipPlanOf(clip, binding) : null;
            if (plan) {
                const stamp = await verifiedClipSourceRevision(clip, plan, clipProofReads());
                if (stamp) proof = { plan, stamp, objectId: binding.id };
            }
        }
    } catch { proof = null; }
    if (key) rememberClipGeneration(key, proof);   // frozen even when null: this generation never stamps
    // Persist BEFORE the run is submitted (capture runs pre-submission): a failed
    // write throws into analyze's retry path, so no run is ever submitted under
    // an identity a restart could recapture. Never swallowed (#692 round 3).
    if (item && item.id != null) {
        await db.setClipGenerationProof(item.id, attemptNo, proof);
    }
    return proof;
}
function planContentHash(plan) {
    try { const h = JSON.parse(plan).clip_content_hash; return typeof h === 'string' && /^[0-9a-f]{64}$/.test(h) ? h : null; } catch { return null; }
}
function validAnalyzedHash(v) {
    return typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : null;
}
async function clipStampBody(item, proof, objectId, analyzedHash) {
    try {
        // The registration destination resolved separately must be the proven
        // object itself, and AI must have ingested exactly the captured bytes
        // (its ingest hash, verified at ingest), or the stamp stays off.
        if (!proof || !proof.objectId || objectId !== proof.objectId) return {};
        if (!analyzedHash || analyzedHash !== planContentHash(proof.plan)) return {};
        const clip = await media.getClip(item.id).catch(() => null);
        if (!clip) return {};
        const obj = await media.getObjectV2(`legacy:${media.MEDIA_APP_ID}:clip:${clip.id}`, { timeoutMs: 2000 }).catch(() => null);
        if (clipPlanOf(clip, clipObjectBinding(obj)) !== proof.plan) return {};
        const stamp = await verifiedClipSourceRevision(clip, proof.plan, clipProofReads());
        return stamp && stamp === proof.stamp ? { source_revision: stamp } : {};
    } catch { return {}; }
}

/**
 * Publish the just-stored transcript as the object's source captions track in OpenVibe.AI
 * (M33): Media serves it (and, later, translations of it) from AI's track store, so the
 * watch page can advertise real caption languages. Returns 'done' | 'retry' | 'skip':
 * transient failures (unreachable, 429, 5xx, an unresolvable id) are worth the persisted
 * bounded retry in recordCaptionPublish; permanent ones (bad language, over-cap, 4xx
 * refusal) are not. The transcript already landed in Live's own state either way, so no
 * outcome may fail the analysis. The owning-app service authority for this write is
 * AI #917's pipelineTrack rule.
 */
async function publishSourceCaptions(kind, item, segments, language, proof = null, analyzedHash = null, verifyItem = undefined) {
    if (!aiService.enabled()) return 'skip';
    const lang = String(language || '').trim();
    if (lang.toLowerCase() === 'auto' || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(lang)) return 'skip';
    const segs = (segments || [])
        .filter((x) => x && Number.isFinite(Number(x.start)) && Number.isFinite(Number(x.end)) && Number(x.end) > Number(x.start) && String(x.text || '').trim())
        .map((x) => ({ from: Number(x.start), to: Number(x.end), text: String(x.text) }));
    if (!segs.length) return 'skip';
    const total = segs.reduce((n, x) => n + x.text.length, 0);
    if (total > MAX_SOURCE_TRACK_CHARS) {
        console.warn(`[AI media] ${kind} ${item && item.id}: source captions track skipped (${total} chars over AI's registration cap)`);
        return 'skip';
    }
    const objectId = await resolveObjectId(kind, item);
    if (!objectId) return item && item.id != null ? 'retry' : 'skip';
    // Clips stamp through the persisted generation proof (fresh Media verification);
    // VODs stamp through the captured generation proof, re-checked against verifyItem.
    const r = await aiService.postAudioRoute('/v1/audio/translate', { object_id: objectId, lang, source_lang: lang, segments: segs, ...(kind === 'clip' ? await clipStampBody(item, proof, objectId, analyzedHash) : stampFor(proof, kind, verifyItem !== undefined ? verifyItem : item, objectId)) }).catch(() => ({ status: 0 }));
    const status = (r && r.status) || 0;
    if (status === 200 || status === 201 || status === 202) return 'done';
    if (status === 0 || status === 429 || status >= 500) return 'retry';
    console.warn(`[AI media] ${kind} ${item.id}: source captions registration refused (${status}); not retrying`);
    return 'skip';
}

/** Persist the registration outcome (Review 7): transient failures schedule a bounded,
 *  backed-off retry the backfill sweep re-attempts WITHOUT rerunning transcription;
 *  success/permanent outcomes clear it. Bookkeeping never throws into the analysis. */
const MAX_DESCRIPTION_EVENTS = 5000;   // AI's /v1/audio/descriptions events cap

// Generation proof (#692 step 5): a stamp is only ever sent bound to the snapshot
// the analysis actually ran on. Before analysis, capture together: the verified
// Media object id, the byte-source identity (kind+id+object), the clock mapping
// identity (a clip's exact window; a recording's parts or stream), and the
// snapshot's source_revision when it carries a valid one. A registration stamps
// only when a fresh read still matches that proof (object + clock; a DIFFERENT
// valid stamp on the fresh read is a mismatch too); anything missing or changed
// publishes unstamped -- AI stores it unstamped and the reader withholds, never a
// wrong-source proof. The proof is carried in-module across the persisted publish
// retries; a restart loses it, which fails closed (unstamped), never open. The
// production paths (backfill/finalize) pass raw Media metadata, which carries no
// stamp today, so their registrations stay unstamped until a producer snapshot
// (Live #1536's detail stamp) is the thing being analysed.
const REV_RE = /^[0-9a-f]{64}$/;
const proofs = new Map();   // `${kind}:${id}` -> captured proof, bounded in rememberProof
function validRevision(v) { return typeof v === 'string' && REV_RE.test(v) ? v : null; }
function clockIdentity(kind, item) {
    if (!item) return null;
    if (kind === 'clip') {
        const vodId = Number(item.vod_id), start = Number(item.start_time), end = Number(item.end_time);
        return Number.isFinite(vodId) && vodId > 0 && Number.isFinite(start) && Number.isFinite(end) && end > start
            ? `clip:${vodId}:${start}:${end}` : null;
    }
    const parts = item.recording && Array.isArray(item.recording.parts) ? item.recording.parts : null;
    if (parts && parts.length) {
        return 'parts:' + parts.map((p) => [p && p.stream_offset_sec, p && p.start_sec, p && p.duration_sec].map((n) => Number(n)).join(',')).join(';');
    }
    const streamId = Number(item.stream_id);
    return Number.isFinite(streamId) && streamId > 0 ? `stream:${streamId}` : `vod:${item.id}`;
}
async function captureProof(kind, item) {
    const objectId = await resolveObjectId(kind, item).catch(() => null);
    return { kind, id: item && item.id, objectId: objectId || null, clock: clockIdentity(kind, item), revision: validRevision(item && item.source_revision) };
}
function rememberProof(proof) {
    if (!proof || proof.id == null) return;
    const key = `${proof.kind}:${proof.id}`;
    proofs.delete(key);
    proofs.set(key, proof);
    while (proofs.size > 1000) proofs.delete(proofs.keys().next().value);
}
function stampFor(proof, kind, item, objectId) {
    if (!proof || !proof.revision || proof.kind !== kind || String(item && item.id) !== String(proof.id)) return {};
    if (!proof.objectId || !objectId || objectId !== proof.objectId) return {};
    if (!proof.clock || clockIdentity(kind, item) !== proof.clock) return {};
    const itemRev = validRevision(item && item.source_revision);
    if (itemRev && itemRev !== proof.revision) return {};
    return { source_revision: proof.revision };
}

/**
 * Register the VOD's sound events as its descriptions track in OpenVibe.AI (M34): the
 * timeline's classifier events (stream time), mapped into the VOD's own time, capped at
 * AI's events limit by confidence. Media merges the stored cues into the captions track
 * it serves. VODs only — a clip's window into the stream timeline is a later refinement.
 * Same outcome vocabulary as publishSourceCaptions.
 */
async function publishDescriptions(kind, item, lang, proof = null, verifyItem = undefined) {
    if (kind !== 'vod' || !item || !item.stream_id || !aiService.enabled()) return 'skip';
    let events = [];
    try { events = await db.getTimeline(item.stream_id, { kind: 'sound', limit: 20000, strict: true }) || []; } catch { return 'retry'; }
    const shaped = events
        .filter((e) => e && Number.isFinite(Number(e.start_sec)) && String(e.label || '').trim())
        .map((e) => ({ start: Number(e.start_sec), end: Number(e.end_sec ?? e.start_sec), label: String(e.label), confidence: Number(e.confidence) || 0 }));
    if (!shaped.length) return 'skip';
    // Never publish raw stream times (Review 8): without a verified mapping this is a
    // retry — the bounded sweep re-attempts once history/recording metadata lands. ONE
    // resolution verifies and maps (22:21): two reads could straddle a finalized recording
    // and publish stream times verified against a different parts list.
    let mapping = null;
    try { mapping = await clockMapping(item); } catch { mapping = null; }
    if (!mapping) return 'retry';
    let mapped;
    try { mapped = await inVodTime(item, shaped, 'start', { round: false, mapping }); } catch { return 'retry'; }
    // Cap AFTER the recording filter: inVodTime already dropped gap/outside cues, so the
    // confidence cap spends only on events that will actually publish.
    const evts = mapped
        .sort((a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0))
        .slice(0, MAX_DESCRIPTION_EVENTS)
        .sort((a, b) => Number(a.start) - Number(b.start))
        .map((e) => ({ start_sec: Number(e.start), end_sec: Number(e.end ?? e.start), label: e.label, confidence: e.confidence }));
    if (!evts.length) return 'skip';
    const objectId = await resolveObjectId(kind, item);
    if (!objectId) return 'retry';
    const duration = Number(item.duration_seconds) || evts.reduce((m, e) => Math.max(m, e.end_sec), 0);
    const r = await aiService.postAudioRoute('/v1/audio/descriptions', { object_id: objectId, lang, duration, events: evts, ...stampFor(proof, kind, verifyItem !== undefined ? verifyItem : item, objectId) }).catch(() => ({ status: 0 }));
    const status = (r && r.status) || 0;
    if (status === 200 || status === 201 || status === 202) return 'done';
    if (status === 0 || status === 429 || status >= 500) return 'retry';
    console.warn(`[AI media] ${kind} ${item.id}: descriptions registration refused (${status}); not retrying`);
    return 'skip';
}

/** Both pipeline tracks (captions + descriptions, M33+M34) under one persisted outcome:
 *  a transient failure of either schedules the bounded retry (both re-register
 *  idempotently); a permanent skip of one does not block the other's landed state. */
async function publishTracks(kind, item, segments, language, proof = null, analyzedHash = null, verifyItem = undefined) {
    const captions = await publishSourceCaptions(kind, item, segments, language, proof, analyzedHash, verifyItem);
    const lang = String(language || '').trim();
    const descriptions = await publishDescriptions(kind, item, lang, proof, verifyItem).catch(() => 'skip');
    if (captions === 'retry' || descriptions === 'retry') return 'retry';
    if (captions === 'done' || descriptions === 'done') return 'done';
    return 'skip';
}

async function recordCaptionPublish(kind, id, outcome, lang) {
    try {
        if (outcome === 'retry') {
            const bump = kind === 'vod' ? db.bumpVodCaptionPublish : db.bumpClipCaptionPublish;
            const attempts = await bump(id, 15, lang);
            if (attempts >= MAX_CAPTION_PUBLISH_ATTEMPTS) {
                const clear = kind === 'vod' ? db.clearVodCaptionPublish : db.clearClipCaptionPublish;
                await clear(id, lang);
                console.warn(`[AI media] ${kind} ${id}: source captions registration gave up after ${attempts} attempts`);
            }
            return;
        }
        const clear = kind === 'vod' ? db.clearVodCaptionPublish : db.clearClipCaptionPublish;
        await clear(id, lang);
    } catch { /* bookkeeping must never fail the analysis */ }
}

/** The sweep's registration-only retries: due publishes re-attempted from the stored
 *  transcript (bounded 2 per tick), never a re-transcription. */
async function publishDueRetries(kind) {
    if (!aiService.enabled()) return 0;
    const rows = await db.getMediaCaptionPublishDue(kind, 2).catch(() => []);
    let tried = 0;
    for (const row of rows || []) {
        let segments = [];
        try { segments = JSON.parse(row.ai_transcript_json || '[]'); } catch { segments = []; }
        let dueItem = { id: row.id };
        let vodReadFailed = false;
        if (kind === 'vod') {
            try {
                // The FULL Media view: joined-recording metadata (recording.parts) must
                // survive the retry (Review 8) — a truncated item maps later parts wrong.
                const v = await media.getVod(row.id);
                if (v) dueItem = { ...v, id: row.id };
                else vodReadFailed = true;
            } catch { vodReadFailed = true; }
        }
        // Clip proof: the persisted generation proof, usable only while it still
        // describes the stored transcript (proof attempt == transcript generation);
        // missing or mismatched publishes unstamped. VOD proof: the generation
        // proof captured before the original analysis (if this process still
        // holds it) -- the fresh dueItem is its verification read, so a source
        // changed since transcription publishes unstamped, never re-stamped
        // from the refreshed metadata.
        const genKey = kind === 'clip' ? clipGenerationKey(row.id, row.ai_proof_attempt != null ? row.ai_proof_attempt : row.transcript_attempts) : null;
        const proof = kind === 'clip'
            ? (row.ai_proof_attempt != null
                && Number(row.ai_transcript_generation) === Number(row.ai_proof_attempt)
                && row.ai_proof_plan && row.ai_proof_stamp && row.ai_proof_object_id
                && validAnalyzedHash(row.ai_analyzed_sha256) === planContentHash(row.ai_proof_plan)
                ? { plan: row.ai_proof_plan, stamp: row.ai_proof_stamp, objectId: row.ai_proof_object_id }
                : null)
            : (proofs.get(`${kind}:${row.id}`) || null);
        // Empty stored speech skips only the captions registration (22:21): descriptions
        // still owe their attempt on the same bounded retry.
        const tracksOutcome = Array.isArray(segments) && segments.length
            ? await publishTracks(kind, dueItem, segments, row.caption_publish_lang, proof, kind === 'clip' ? validAnalyzedHash(row.ai_analyzed_sha256) : null, dueItem)
            : await publishDescriptions(kind, dueItem, row.caption_publish_lang, proof, dueItem).catch(() => 'retry');
        // Descriptions were never even attempted without the full Media view (21:53): a
        // captions success this round must not clear the owed retry.
        const outcome = vodReadFailed ? 'retry' : tracksOutcome;
        await recordCaptionPublish(kind, row.id, outcome, row.caption_publish_lang);
        if (outcome !== 'retry') proofs.delete(`${kind}:${row.id}`);
        if (kind === 'clip' && outcome !== 'retry') clipGenerations.delete(genKey);
        tried++;
    }
    return tried;
}

async function analyze(kind, item) {
    if (!item || !item.id || !['vod', 'clip'].includes(kind)) return null;
    const key = `${kind}:${item.id}`;
    if (inFlight.has(key)) return null;
    inFlight.add(key);
    const bump = kind === 'vod' ? db.bumpVodTranscriptAttempt : db.bumpClipTranscriptAttempt;
    const status = kind === 'vod' ? db.setVodTranscriptStatus : db.setClipTranscriptStatus;
    // A clip trimmed while this ran: its clip.ready cleared the state and moved the attempt on (db.setClipAiWindow), and
    // it gets an analysis of its own. This one describes the old window, so it stores nothing, not even a retry.
    let attemptNo = null;
    const superseded = async () => kind === 'clip' && attemptNo != null
        && (Number((await db.getClipAiState(item.id) || {}).transcript_attempts) || 0) !== attemptNo;
    try {
        const state = kind === 'vod' ? await db.getVodAiState(item.id) : await db.getClipAiState(item.id);
        // One AI run per attempt: a retry after a failure starts a new run, while a run still going when the poll
        // budget ends is re-joined later by the same key (never a second analysis of the same recording at once).
        attemptNo = Number(state && state.transcript_attempts) || 0;
        if (kind === 'clip') {
            // Freeze-before-submission identity: with no in-module or persisted
            // proof for this attempt, never rejoin a legacy/unproven run under a
            // recapture -- mint a fresh attempt identity whose proof is captured
            // and persisted before submission, so the run AI executes is the run
            // the proof describes.
            const key0 = clipGenerationKey(item.id, attemptNo);
            if (!clipGenerations.has(key0) && persistedClipProof(state, attemptNo) === undefined) {
                attemptNo = await db.bumpClipTranscriptAttempt(item.id);
            }
        }
        // Capture the generation proof BEFORE the run transcribes anything (#692):
        // verified object, byte source, clock mapping and revision as one snapshot.
        const proof = await captureProof(kind, item);
        rememberProof(proof);
        const src = await source(kind, item);
        const mediaUrl = src && src.url;
        if (!mediaUrl) throw new Error('Media did not provide a readable URL');
        // Capture the clip generation proof tightest to the byte source the run is
        // about to read (#692): optional throughout -- missing proof stamps nothing
        // and never fails the analysis.
        let genProof = null;
        if (kind === 'clip') genProof = await captureClipProof(item, attemptNo, src.binding, state);
        // The channel's language (C11): AI hears a Japanese recording as Japanese.
        const language = await require('./transcribe').speechLanguage(item.user_id, { local: false });
        // Ingest verification (#692): AI downloads and hashes the bytes before
        // reading them when media_sha256 is supplied, and reports the hash it
        // actually ingested -- the only proof of what the transcript came from.
        const expectIngestHash = kind === 'clip' && genProof ? planContentHash(genProof.plan) : null;
        const runOpts = {
            target: { service: 'live', type: kind, id: String(item.id) },
            attribution: aiService.ownerRef(item.user_id),
            idempotencyKey: `live.media.analyze:${kind}:${item.id}:${attemptNo}`,
            // Up to a minute (a clip is usually done by then), never a poll loop: a longer analysis is re-joined
            // in 15 minutes by its key, so the backfill loop is never held for the length of a recording.
            waitMs: Math.max(0, Number(process.env.LIVE_MEDIA_ANALYSIS_WAIT_MS ?? 60000) || 0), pollMs: 0,
        };
        let run = await aiService.run('media.analyze', { media_url: mediaUrl, language, allow_paid: false, ...(expectIngestHash ? { media_sha256: expectIngestHash } : {}) }, runOpts);
        let streamedFallback = false;
        if (expectIngestHash && run?.status === 'failed' && run.error?.code === 'media.no_space') {
            // Capacity fallback (#692): verifying ingest needs the full download,
            // which AI cannot fit right now. Analyze by streaming instead,
            // unstamped, rather than retrying a download that cannot fit and
            // producing nothing for a clip streaming analyzed fine before. A checksum
            // mismatch NEVER falls back. Neither does source.too_large:
            // AI may be enforcing an intentional size cap, not disk room.
            streamedFallback = true;
            run = await aiService.run('media.analyze', { media_url: mediaUrl, language, allow_paid: false }, { ...runOpts, idempotencyKey: `${runOpts.idempotencyKey}:stream` });
        }
        if (run && (run.status === 'queued' || run.status === 'running')) {
            if (!await superseded()) await status(item.id, 'retry', 'OpenVibe.AI is still analysing it', 15);
            return null;
        }
        const out = aiService.usable(run);
        if (!out || !out.overview || typeof out.overview.text !== 'string' || !out.overview.text.trim() || !out.transcript || !Array.isArray(out.transcript.segments)) {
            throw new Error((run && run.error && (run.error.code || run.error.detail)) || (run && run.status) || 'no usable media.analyze result');
        }
        if (await superseded()) return null;
        // The state setters derive ai_overview_short and store segments in the
        // existing [{start,end,text}] JSON format. AI signals/highlights have no
        // corresponding state columns; keep all other Live state untouched.
        // Trust an ingest receipt only from the run that was asked to verify
        // these exact bytes. The streaming result is unstamped even if its
        // response unexpectedly includes a matching hash.
        const analyzedHash = !streamedFallback && expectIngestHash &&
            validAnalyzedHash(out.media_sha256) === expectIngestHash ? expectIngestHash : null;
        const overview = out.overview.text.trim();
        const segments = out.transcript.segments.map(g => ({ start: g.start, end: g.end, text: g.text }));
        // An overview Live already has (a model's, or a person's edit) is kept: AI's fills only a missing one.
        if (!state || !String(state.ai_overview || '').trim()) {
            if (kind === 'vod') await db.setVodAiOverview(item.id, overview);
            else {
                await db.setClipAiOverview(item.id, { overview });
                await require('./explicit').guardAutoClip(item, overview);
                require('./clip-title').soon(item.id);
            }
        }
        const partialSpeech = Array.isArray(out.gaps) && out.gaps.some(g => /^Speech-to-text failed/i.test(String(g)));
        if (out.transcript.available && !partialSpeech) {
            const hasSpeech = !!(segments.length || String(out.transcript.text || '').trim());
            if (hasSpeech || !state || !state.ai_transcript_json) {
                if (kind === 'vod') await db.setVodTranscript(item.id, out.transcript.text || ' ', segments);
                else {
                    // Transcript + provenance in ONE attempt-guarded write: if a
                    // newer attempt owns the row by now, store nothing (superseded).
                    const stored = await db.setClipTranscriptWithProof(item.id, out.transcript.text || ' ', segments, attemptNo, genProof, analyzedHash);
                    if (!stored || Number(stored.changes) !== 1) return null;
                }
            }
            // Tracks publish whenever the transcript landed (22:21): captions skip on empty
            // speech internally, but descriptions still owe their attempt -- gating on
            // hasSpeech used to lose the descriptions retry entirely on a silent replay.
            // Re-read the metadata the VOD proof is checked against: a source
            // replaced while the run transcribed publishes unstamped, never under
            // the old stamp. An unreadable re-read verifies nothing (empty item
            // -> no stamp). Clips stamp through the persisted generation proof.
            let verifyItem = {};
            try {
                const fresh = kind === 'vod' ? await media.getVod(item.id) : await media.getClip(item.id);
                if (fresh) verifyItem = { ...fresh, id: item.id };
            } catch { /* keep the empty verification item: unstamped */ }
            const publishOutcome = await publishTracks(kind, item, segments, out.transcript.language, kind === 'clip' ? genProof : proof, kind === 'clip' ? analyzedHash : null, verifyItem);
            await recordCaptionPublish(kind, item.id, publishOutcome, out.transcript.language);
            if (publishOutcome !== 'retry') proofs.delete(`${kind}:${item.id}`);
            if (kind === 'clip' && publishOutcome !== 'retry') clipGenerations.delete(clipGenerationKey(item.id, attemptNo));
            await status(item.id, hasSpeech || (state && state.ai_transcript_json) ? 'done' : 'empty');
        } else if (out.streams && out.streams.audio === false) {
            if (!state || !state.ai_transcript_json) {
                if (kind === 'vod') await db.setVodTranscript(item.id, ' ', []);
                else await db.setClipTranscript(item.id, ' ', []);
            }
            await status(item.id, state && state.ai_transcript_json ? 'done' : 'empty', 'no audio stream');
        } else if (!state || !state.ai_transcript_json) {
            const attempt = await bump(item.id);
            await status(item.id, 'retry', partialSpeech ? 'AI speech-to-text incomplete' : 'AI speech-to-text unavailable', retryMinutes(attempt));
        }
        return out;
    } catch (e) {
        if (await superseded().catch(() => false)) return null;
        const attempt = await bump(item.id);
        await status(item.id, 'retry', e.message, retryMinutes(attempt));
        failures++;
        if (failureCounter) failureCounter.inc({ kind });
        console.warn(`[AI media] ${kind} ${item.id}: ${e.message}; retry in ${retryMinutes(attempt)} min`);
        return null;
    } finally {
        inFlight.delete(key);
    }
}

module.exports = { enabled, analyze, publishSourceCaptions, publishDescriptions, publishTracks, recordCaptionPublish, publishDueRetries, resolveObjectId, registerMetrics, stats: () => ({ failures }) };
