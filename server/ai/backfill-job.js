/**
 * backfill-job.js — slowly fills in AI output for content that predates (or missed)
 * analysis: VOD/clip overviews + transcripts. Processes a few items per minute so it
 * never spikes CPU/cost.
 *
 * Post media-split: the work queue lives in Live's vod_ai_state / clip_ai_state
 * tables (seeded by the Media vod.ready/clip.ready webhook + the cutover migration),
 * keyed by the Media vod/clip id. Content metadata (stream_id, user_id, playback)
 * is resolved from OpenVibe.Media per item. Paste analysis moved out with the paste
 * system — Media owns paste ai_summary now.
 */
'use strict';
const db = require('../db/database');
const ai = require('./ai-analysis');
const media = require('../media-client');
const remote = require('./ai-media-analyze');
const purge = require('../media-proxy/purge');

let _timer = null;
let _busy = false;
let _loadWarnedAt = 0;

// Media answered 404: the item was deleted there without passing through Live (on openvibe.video, or by Media's own
// tools), so Live's rows about it never went. They go now, as after a delete through Live (purge.afterDelete). The
// queues are newest first and take a few candidates a minute, so eight such rows on top kept every older one waiting
// (2026-10-24: 49 clips and every older VOD).
async function _gone(kind, id, err) {
    if (!err || err.status !== 404) return;
    await purge.afterDelete(kind, id);
    console.log(`[AI backfill] ${kind} ${id} no longer exists on Media: its AI state is dropped`);
}

// Resolve Media metadata for a state row ({id} = Media id). Returns a vod/clip-shaped
// object the ai-analysis functions understand, or null (→ retry later; a 404 drops the row).
// A recording or clip of an unlisted slot (migration 0078) costs no AI, however its row came to be here (a trimmed clip, a
// slot unlisted after the recording was queued). It steps out of the queues for a day, so it never holds up what is behind
// it; a slot listed again gets its AI at the next look. A read that fails is asked again in ten minutes, not paid for.
async function _unlisted(kind, id, item) {
    const sid = Number(item.stream_id);
    if (!(sid > 0)) return false;
    const hidden = await db.isStreamUnlisted(sid).catch(() => null);
    if (hidden === false) return false;
    const wait = kind === 'vod' ? db.setVodTranscriptStatus : db.setClipTranscriptStatus;
    try { await wait(id, 'retry', db.UNLISTED_WAIT, hidden ? 24 * 60 : 10); } catch { /* asked again next time */ }
    return true;
}
async function _vodMeta(row) {
    try {
        const v = await media.getVod(row.id);
        if (!v) return null;
        if (v.status && String(v.status) === 'recording') return null; // still growing
        if (await _unlisted('vod', row.id, v)) return null;
        return { ...v, id: row.id, duration_seconds: v.duration_seconds ?? v.duration ?? 0 };
    } catch (e) { await _gone('vod', row.id, e).catch(() => {}); return null; }
}
async function _clipMeta(row) {
    try {
        const c = await media.getClip(row.id);
        if (!c) return null;
        // Being cut (a trim narrows a clip in place): its file is the old cut until clip.ready, which queues it again.
        if (c.status === 'processing') {
            try { await db.setClipTranscriptStatus(row.id, 'retry', 'the clip is being cut', 5); } catch { /* */ }
            return null;
        }
        if (await _unlisted('clip', row.id, c)) return null;
        return { ...c, id: row.id, duration_seconds: c.duration_seconds ?? c.duration ?? 0 };
    } catch (e) { await _gone('clip', row.id, e).catch(() => {}); return null; }
}

async function tick() {
    if (_busy) return;
    _busy = true;
    try {
        let anyLive = false;
        try { anyLive = ((db.getLiveStreams && await db.getLiveStreams()) || []).length > 0; } catch { /* */ }
        // A refused summary is held on its AI state row (migration 0086); a queue row its analysis could not write is
        // written here, from the hold, without analysing anything again.
        try { await require('../admin/transcript-flags').repairSummaryReviews(20); } catch (e) { console.warn('[AI backfill] summary review queue:', e.message); }
        if (remote.enabled()) {
            for (const [kind, metadata] of [['vod', _vodMeta], ['clip', _clipMeta]]) {
                try {
                    for (const row of await db.getMediaNeedingAiAnalysis(kind, 6)) {
                        const item = await metadata(row);
                        if (!item) continue;
                        await remote.analyze(kind, item);
                        break;
                    }
                } catch (e) { console.warn(`[AI backfill] ${kind} media.analyze:`, e.message); }
                try { await remote.publishDueRetries(kind); } catch (e) { console.warn(`[AI backfill] ${kind} caption publish retry:`, e.message); }
            }
        }
        if (!remote.enabled()) {
            // Transcripts — FREE local whisper (no API/cost), so they run independent of
            // the AI master switch. We DON'T stop while streams are live — instead we drop
            // to low-power (fewer whisper threads) and a smaller batch so we never starve
            // the live encoders.
            // When the continuous timeline is running it is already decoding live audio
            // constantly, and VOD backfill does NOT share its serialisation — so both would
            // run whisper at once, on top of the live encoder. Measured effect on this 4-core
            // box: load average 5.44. VOD transcripts have no deadline whatsoever, so simply
            // stand them down until the stream ends; they catch up at full speed afterwards.
            // The live timeline has its OWN whisper lane now (transcribe.js), so VOD/clip work
            // no longer has to stand down for the whole stream — it runs niced, low-power, and
            // only when the box has headroom. (The old stand-down meant nothing was ever
            // transcribed while the owner streamed, which on this site is most of the day.)
            const cores = require('os').cpus().length || 4;
            const load1 = (require('os').loadavg()[0]) || 0;
            const headroom = load1 < cores * 1.25;
            if (!headroom) {
                if (!_loadWarnedAt || Date.now() - _loadWarnedAt > 600000) { _loadWarnedAt = Date.now(); console.log(`[AI backfill] load ${load1.toFixed(1)} on ${cores} cores — deferring batch transcription`); }
            } else if (ai.transcriptionEnabled && await ai.transcriptionEnabled()) {
                try { require('./transcribe').setLowPower(anyLive); } catch { /* */ }
                const batch = anyLive ? 1 : 2;   // throttle while live, catch up faster when idle
                // Take several candidates and process the first `batch` that resolve: a row whose
                // Media metadata won't resolve (still recording, Media down) used to occupy the
                // whole LIMIT every minute and block every row behind it.
                try {
                    let done = 0;
                    for (const row of await db.getVodsNeedingTranscript(batch + 6)) {
                        if (done >= batch) break;
                        const vod = await _vodMeta(row);
                        if (!vod) continue;
                        await ai.generateVodTranscript(vod);
                        done++;
                    }
                } catch (e) { console.warn('[AI backfill] vod transcript:', e.message); }
                try {
                    let done = 0;
                    for (const row of await db.getClipsNeedingTranscript(batch + 6)) {
                        if (done >= batch) break;
                        const clip = await _clipMeta(row);
                        if (!clip) continue;
                        await ai.generateClipTranscript(clip);
                        done++;
                    }
                } catch (e) { console.warn('[AI backfill] clip transcript:', e.message); }
            }

        }
        if (!await ai.isEnabled()) return;

        // Paste summaries. Pastes moved to Media at the migration, but the analysis job
        // kept querying this service's OWN pastes table — which no longer receives rows —
        // so every paste created since had no AI at all. Media has no LLM, so it hands us
        // a work queue and we post results back.
        if (ai.pasteAnalysisEnabled && await ai.pasteAnalysisEnabled()) {
            try {
                const out = await require('../pastes-client').listPastesNeedingAi(anyLive ? 1 : 3).catch(() => null);
                for (const p of (out?.pastes || [])) {
                    if (!p || !p.slug) continue;
                    let r = null;
                    if (p.type === 'screenshot') {
                        // screenshot_url is RELATIVE ("/p/<slug>/screenshot") and the file
                        // lives on Media's disk, not ours — so it has to be fetched over
                        // HTTP from Media's public base, not opened as a path.
                        const img = media.publicUrl(p.screenshot_url) || (p.slug ? media.pasteScreenshotUrl(p.slug) : null);   // Community pastes carry their image URL
                        if (img) r = await ai.analyzeImagePaste(img, p.title).catch(() => null);
                    } else {
                        r = await ai.analyzeTextPaste(p.content || '', p.title).catch(() => null);
                    }
                    if (!r || !r.description) continue;
                    await require('../pastes-client').setPasteAi(p.slug, {
                        ai_summary: r.description,
                        ai_tags: JSON.stringify(r.tags || []),
                    }).catch((e) => console.warn('[AI backfill] paste ai write:', e.message));
                    console.log(`[AI backfill] paste ${p.slug} summarized`);
                }
            } catch (e) { console.warn('[AI backfill] paste:', e.message); }
        }

        if (remote.enabled()) return;

        // VOD overviews (frames + audio pulled from the Media playback URL; self-marks).
        try {
            // Take a few candidates and process the first usable one: the newest row is
            // often a VOD still recording (skipped), and with LIMIT 1 it blocked the queue.
            for (const row of await db.getVodsNeedingOverview(6)) {
                const vod = await _vodMeta(row);
                if (!vod) continue;
                await ai.generateVodOverview(vod);
                break;
            }
        } catch (e) { console.warn('[AI backfill] vod:', e.message); }

        // Timeline coverage: guarantee start/end (+mid) memories on stream-backed VODs.
        try {
            for (const row of await db.getVodsNeedingTimeline(1)) {
                const vod = await _vodMeta(row);
                if (vod && vod.stream_id) await ai.ensureVodTimeline(vod);
            }
        } catch (e) { console.warn('[AI backfill] timeline:', e.message); }

        // Clip overviews + local transcripts (frames + audio; self-marks).
        try {
            for (const row of await db.getClipsNeedingOverview(6)) {
                const clip = await _clipMeta(row);
                if (!clip) continue;
                await ai.generateClipOverview(clip);
                break;
            }
        } catch (e) { console.warn('[AI backfill] clip:', e.message); }
    } finally {
        _busy = false;
    }
}

async function start() {
    if (_timer) return;
    // One-time repair of any raw-JSON descriptions stored by earlier builds.
    try { if (db.cleanupMalformedAiText) await db.cleanupMalformedAiText(); } catch (e) { console.warn('[AI] cleanup:', e.message); }
    _timer = setInterval(() => tick().catch((e) => console.warn('[AI backfill] tick:', e.message)), 60_000);
    console.log('[AI] Backfill job started (VOD/clip overviews + transcripts via vod_ai_state/clip_ai_state)');
}

module.exports = { start, tick };
