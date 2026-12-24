/**
 * timeline-job.js — continuous audio → unified stream timeline.
 *
 * Replaces the old sampling model. That one grabbed a 12s chunk every 120s, which
 * measured against real stream audio caught almost nothing: this stream is only ~13%
 * speech, so sampling 10% of wall-clock captured roughly 1% of what was actually said.
 * Six of ten sampled 12s slices contained no speech at all and produced a bare "you",
 * which the noise filter then deleted — hence hours of `transcript=""` in the logs.
 *
 * Here instead:
 *   stream-audio.startContinuousCapture()  one long-lived ffmpeg per stream,
 *                                          rolling 16kHz mono loudnorm'd WAV segments
 *          │
 *          ▼
 *   transcribe (Silero VAD-gated)          decodes ONLY regions containing a voice
 *   audio-events (optional)                non-speech sound labels
 *          │
 *          ▼
 *   stream_timeline_events                 one time-indexed row per phrase / sound
 *
 * Each stream's segments are consumed oldest first, one at a time; different streams (live
 * ones and ended spools draining their tail) drain side by side (12-19: the AI viewers wait
 * on this transcript, and two live streams queued behind each other ran minutes late).
 * transcribe.js bounds how many local decodes run at once and keeps one decode per stream.
 */
'use strict';
const db = require('../db/database');
const ai = require('./ai-analysis');
const audio = require('./stream-audio');
const titleSources = require('../streaming/auto-title-sources');

// Poll fast: with 10s segments a 10s poll interval would add as much lag again as the
// segment itself. The tick is cheap when there is nothing to do (a readdir).
const POLL_MS = 2000;
// Process at most this many segments per tick per stream. Keeps a backlog from monopolising
// the CPU on a 4-core box that is also running live x264 encoding.
const MAX_SEGMENTS_PER_TICK = 6;

let _busy = false;
const _known = new Set();   // stream ids we have started capture for
const _drains = new Map();  // stream id → the promise draining its segments (one chain per stream)

/** Drain one stream's segments in order, unless a drain for that stream is already running. */
function _drain(stream, segs) {
    if (_drains.has(stream.id) || !segs.length) return;
    const p = (async () => {
        for (const seg of segs) await _processSegment(stream, seg).catch(() => {});
    })().finally(() => { _drains.delete(stream.id); });
    _drains.set(stream.id, p);
}
/** Resolves once every drain running now has finished (shutdown and tests). */
async function drained() {
    while (_drains.size) await Promise.all([..._drains.values()]);
}

async function timelineEnabled() {
    try {
        const v = db.getSetting && await db.getSetting('ai_timeline_enabled');
        if (v === undefined || v === null || v === '') return false;   // default OFF
        return String(v) === 'true' || String(v) === '1';
    } catch { return false; }
}

/** Transcribe one spooled segment and write its speech + sound rows. */
async function _processSegment(stream, seg) {
    const transcribe = require('./transcribe');
    let events = [];
    // Is any sound reaching us? (server/streaming/audio-health.js, 12-11: a stream ran 22 minutes in digital silence and
    // nobody was told.) The peak of this segment, before the transcriber reads it; never fails the segment.
    try { require('../streaming/audio-health').noteSegment(stream, seg); } catch { /* measured next time */ }

    // ── Speech ────────────────────────────────────────────────────────────────
    // offsetSec shifts whisper's file-relative timestamps into absolute stream time,
    // so a row's start_sec is directly usable as a ?t= deep link.
    let tx = null;
    // Decode in the language the channel lives in (explicit setting or detected from the
    // streamer's bio). Only "counts" when a multilingual whisper model is installed; otherwise
    // the English model runs as before and nothing is translated.
    let language = 'en';
    try { language = await require('../i18n/translate').channelLanguage(stream.user_id); } catch { language = 'en'; }
    const effLang = (language !== 'en' && transcribe.multilingualModel && transcribe.multilingualModel()) ? language : 'en';
    try {
        tx = await transcribe.transcribeWavDetailed(seg.path, {
            offsetSec: seg.offsetSec,
            timeoutMs: 180000,
            live: true,     // must keep up with the segment rate; see MODEL_LIVE
            streamKey: stream.id,   // this stream's decodes run one at a time, shared with its Studio captions
            language: effLang,
        });
    } catch (e) {
        console.warn(`[AI-Timeline] stream ${stream.id} seg ${seg.name}: transcribe error`, e.message);
    }
    if (tx && tx.ok && Array.isArray(tx.segments)) {
        for (const s of tx.segments) {
            const text = String(s.text || '').trim();
            if (!text) continue;
            events.push({
                stream_id: stream.id, user_id: stream.user_id, kind: 'speech',
                start_sec: Number(s.start) || seg.offsetSec,
                end_sec: s.end == null ? null : Number(s.end),
                text,
                lang: effLang !== 'en' ? effLang : null,
            });
        }
        // English rendering of non-English speech (one LLM call per segment, cached) — this is
        // what the live-captions panel and English-speaking viewers read.
        if (effLang !== 'en') {
            const speech = events.filter(e => e.kind === 'speech');
            if (speech.length) {
                try {
                    const en = await require('../i18n/translate').translateLines(speech.map(e => e.text), { from: effLang, to: 'en' });
                    speech.forEach((e, i) => { if (en[i]) e.text_en = en[i]; });
                } catch { /* captions stay untranslated for this segment */ }
            }
        }
    }

    // ── Non-speech sound events ───────────────────────────────────────────────
    // Optional and best-effort: if the classifier is unavailable the speech timeline is
    // still complete, so this must never be able to fail the segment.
    try {
        const sounds = require('./audio-events');
        if (sounds.available()) {
            const cat = require('../streaming/category').shownCategory(stream).category;   // the streamer's pick first
            const detected = await sounds.detect(seg.path, { offsetSec: seg.offsetSec, category: cat });
            for (const d of (detected || [])) {
                events.push({
                    stream_id: stream.id, user_id: stream.user_id, kind: 'sound',
                    start_sec: d.start, end_sec: d.end, label: d.label, confidence: d.confidence,
                });
            }
        }
    } catch { /* classifier optional */ }

    // Stamp the Media vod id NOW rather than waiting for the vod.ready webhook to
    // backfill it. getTimelineByVod() matches on vod_id, so while a stream is still
    // recording every row it writes is invisible to
    // openvibe.media/live/:sel/transcript.json — which is why `current` came back with
    // transcript: null, segments: [] after twenty minutes of live speech while the
    // finished sessions below it had transcripts. The recorder holds the vod id in
    // memory for the whole recording; after it stops, reuse whatever vod_id the webhook
    // already stamped on this stream so late-transcribed spool segments land on the VOD
    // too instead of being orphaned.
    let vodId = null;
    try { vodId = require('../streaming/recorder').getActiveRecording(stream.id)?.vodId || null; } catch { /* */ }
    if (!vodId) { try { vodId = await db.getTimelineVodId(stream.id); } catch { /* */ } }
    if (vodId) for (const e of events) e.vod_id = vodId;

    if (events.length) {
        // Only this live writer has the capture run's real observation time. Recovered/ended
        // spool tails and unanchored segments are not fresh auto-title evidence.
        if (titleSources.enabled() && Number(stream.is_live) === 1 && Number(stream.is_nsfw) !== 1 && Number.isSafeInteger(seg.endedAtMs) &&
            seg.endedAtMs > 0 && events.some((e) => e.kind === 'sound')) {
            await db.addTimelineEvents(events, { onCommitted: (rows) => titleSources.sounds({
                streamId: stream.id, observedAtMs: seg.endedAtMs, rows,
            }) });
        } else await db.addTimelineEvents(events);
    }
    audio.discardSegment(stream.id, seg.name);
    // Vibe on stream: the streamer's call word in these phrases wakes Vibe (clip the moment, or answer in chat). Off
    // unless the streamer turned it on; never holds up the timeline.
    if (events.some((e) => e.kind === 'speech')) require('./vibe-voice').onSpeech(stream, events).catch(() => {});

    const spoken = events.filter(e => e.kind === 'speech').length;
    const heard = events.filter(e => e.kind === 'sound').length;
    if (spoken || heard) {
        const preview = events.find(e => e.kind === 'speech');
        // How far behind live this transcript landed, measured from the END of the audio
        // it covers. This is the number to watch when tuning AI_HEAR_SEGMENT_SEC / POLL_MS.
        const lag = seg.endedAtMs ? `${Math.round((Date.now() - seg.endedAtMs) / 1000)}s behind live` : 'lag unknown';
        console.log(`[AI-Timeline] stream ${stream.id} +${seg.offsetSec}s (${lag}): ${spoken} speech, ${heard} sound` +
            (preview ? ` — ${JSON.stringify(String(preview.text).slice(0, 80))}` : ''));
    }
    return events.length;
}

async function tick() {
    if (_busy) return;                       // never overlap the scan; the drains it starts run on their own
    _busy = true;
    try {
        // Parked no-sound settles drain every tick, even idle (05:27): the last
        // stream ending must not strand a failed resolve with no trigger left.
        try { require('../streaming/audio-health').drainPendingSettles(); } catch { /* next tick */ }
        if (!await timelineEnabled()) return;
        if (!ai.transcriptionEnabled || !await ai.transcriptionEnabled()) return;

        try {
            let live = [];
            try { live = await db.getListedStreams() || [];   /* no transcript of an unlisted stream */ } catch { return; }
            const liveIds = new Set(live.map(s => s.id));

            // Start capture for newly live streams.
            for (const stream of live) {
                if (audio.isCapturing(stream.id)) continue;
                try { await audio.startContinuousCapture(stream); } catch { /* retry next tick */ }
                _known.add(stream.id);
            }

            // Stop + tidy streams that ended. Scan the SPOOL DIRECTORY rather than the in-memory
            // _known set: _known is empty after a restart, so any stream that ended while the
            // service was down would leave its directory behind forever. Six such orphans were
            // found on disk from earlier restarts.
            //
            // includeLast matters here too. While capture is running the newest file is still
            // being written, so it is skipped — but once ffmpeg is gone that file is complete,
            // and skipping it would silently drop the last seconds of every stream.
            for (const id of audio.spooledStreamIds()) {
                if (liveIds.has(id)) continue;
                if (_drains.has(id)) continue;       // its tail is still being transcribed
                audio.stopContinuousCapture(id);
                // Unlisted on air (migration 0078): what was still waiting is thrown away, not transcribed.
                if (await db.isStreamUnlisted(id)) {
                    _known.delete(id);
                    try { require('../streaming/audio-health').streamEnded(id); } catch { /* settled next time */ }
                    audio.purgeSpool(id);
                    continue;
                }
                const leftovers = audio.pendingSegments(id, { includeLast: true });
                if (!leftovers.length) {
                    _known.delete(id);
                    // The stream is over: settle its keyed no-sound alert (M28) and forget
                    // its health state. Settle BEFORE retiring the spool (06:26): the
                    // settlement intent is persisted synchronously inside streamEnded, so
                    // no restart window can lose it between purge and settle.
                    try { require('../streaming/audio-health').streamEnded(id); } catch { /* settled next time */ }
                    audio.purgeSpool(id);
                    continue;
                }
                // Drain the tail a few segments per tick, same as for a live stream, beside the others.
                _drain({ id, user_id: null }, leftovers.slice(0, MAX_SEGMENTS_PER_TICK));
            }

            // Drain segments, oldest first within a stream, the streams side by side.
            for (const stream of live) {
                if (_drains.has(stream.id)) continue;
                _drain(stream, audio.pendingSegments(stream.id).slice(0, MAX_SEGMENTS_PER_TICK));
            }
        } catch (e) {
            console.warn('[AI-Timeline] tick error:', e.message);
        }
    } finally {
        _busy = false;
    }
}

let _interval = null;
function start() {
    if (_interval) return;
    _interval = setInterval(() => { tick().catch(() => {}); }, POLL_MS);
    console.log('[AI] Timeline job started (continuous audio to stream_timeline_events)');
}

/**
 * Called on shutdown so ffmpeg children do not orphan. The interval stops first: a tick in the
 * shutdown window used to start new captures right after they were stopped.
 */
function stopAll() {
    if (_interval) { clearInterval(_interval); _interval = null; }
    return audio.stopAllCaptures();
}

module.exports = { start, tick, drained, stopAll, timelineEnabled };
