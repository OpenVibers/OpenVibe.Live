/**
 * AI "crazy moments" job — a two-stage pipeline that finds genuinely standout stream moments
 * for the home-page hero background + auto-created discoverability pastes:
 *
 *   Stage 1 — rank whole VODs by their AI overview (+ objective priors: views, clips taken,
 *             peak viewers) to decide which VODs are the most interesting.
 *   Stage 2 — for each chosen VOD, mine its full AI timeline (scene notes) + audio transcript,
 *             boosted by the timestamps viewers actually CLIPPED and chat-activity spikes, to
 *             pick the single best moment; extract that exact frame, vision-verify it, and post
 *             an image paste (description + tags + deep link to the VOD timestamp).
 *
 * Runs daily, rotates across streamers, dedupes against recently-used VODs, and degrades to
 * objective-signal picks when AI is off / over budget.
 */
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const db = require('../db/database');
const chatReads = require('../chat/chat-reads');
const ai = require('./ai-analysis');
const aiService = require('./ai-service');
const media = require('../media-client');
const frameVis = require('./frame-visibility');
const registry = require('./moment-registry');
const clipPolicy = require('./clip-policy');
const lookups = require('../media-proxy/lookups');
const dedupe = require('./clip-dedupe');
const explicit = require('./explicit');
const clipScore = require('./clip-score');
const soundCaptions = require('./sound-captions');
let cfg = null; try { cfg = require('../config'); } catch { /* */ }
let thumb = null; try { thumb = require('../media-proxy/live-thumbs'); } catch { /* optional */ }
const FRAMES_TMP_DIR = path.join(os.tmpdir(), 'openvibe-live-moments');
const BASE_URL = (cfg && (cfg.baseUrl || cfg.publicUrl)) || 'https://openvibe.live';

const INTERVAL_MS = 6 * 60 * 60 * 1000;   // refresh a handful of hero moments every 6h
const TARGET = 4;
const SETTING = 'home_hero_moments';
let _busy = false;

async function _load() { try { return JSON.parse(await db.getState(SETTING) || '{}') || {}; } catch { return {}; } }
/**
 * A run is due every INTERVAL_MS, and at once while the stored set holds a moment made before freshUntil existed: no
 * reader shows such a moment (its age is unknown), so waiting for the clock would leave the home without AI moments.
 */
async function _due() {
    const p = await _load();
    if (Array.isArray(p.moments) && p.moments.some((m) => m && !Number.isFinite(Number(m.freshUntil)))) return true;
    return !p.updated_at || (Date.now() - p.updated_at) >= INTERVAL_MS;
}

const _ADJ = ['wild', 'epic', 'cursed', 'feral', 'unhinged', 'chaotic', 'legendary', 'peak', 'rogue', 'hazy', 'unreal', 'prime'];
const _NOUN = ['moment', 'clip', 'frame', 'scene', 'vibe', 'snippet', 'flash', 'glimpse', 'beat', 'take'];
function _slug() {
    const r = a => a[Math.floor(Math.random() * a.length)];
    return `${r(_ADJ)}-${r(_NOUN)}-${Math.floor(1000 + Math.random() * 9000)}`;
}
async function _aiOn() { return !!(ai.isEnabled && await ai.isEnabled() && ai.bulkWithinBudget && await ai.bulkWithinBudget()); }
function _mmss(sec) { sec = Math.max(0, Math.floor(sec || 0)); const m = Math.floor(sec / 60), s = sec % 60; return `${m}:${String(s).padStart(2, '0')}`; }
function _cleanText(t, max) { return String(t || '').replace(/\s+/g, ' ').trim().slice(0, max || 400); }
function _cleanTitle(t) { return String(t || '').replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ').slice(0, 80); }

// Lift a plain description out of a value that might still be a raw JSON blob (old rows). A wrapper whose description
// is empty, null or not text says nothing: '' (it once displaced a real frame nearby, or was shown as raw JSON).
function _deJson(desc) {
    const s = _cleanText(desc, 2000);
    if (!/^\{.*"description"\s*:/.test(s)) return s;
    try {
        const o = JSON.parse(s);
        if (o && typeof o === 'object' && !Array.isArray(o)) return typeof o.description === 'string' ? _cleanText(o.description, 2000) : '';
    } catch { /* a cut-off blob: read the field by hand */ }
    const dm = s.match(/"description"\s*:\s*"((?:[^"\\]|\\.)*)"/i);
    if (dm) { try { return _cleanText(JSON.parse(`"${dm[1]}"`), 2000); } catch { return _cleanText(dm[1], 2000); } }
    return '';
}
// A capture's scene note as text, '' when it has none (no description, or an empty legacy wrapper).
function _note(m) { return m ? _deJson(m.description) : ''; }
// What a capture shows, for a moment's public description and title: its note without the " — heard: "…"" clause, raw
// speech-to-text kept for the AI's own context (db.publicMemoryText). The explicit checks still read the whole note.
function _seen(m) { return db.publicMemoryText(_note(m)); }
// The title when the AI gives none. A frame caption's first clause, when it reads as a title: never cut off on a
// dangling word ("…Speaking To"). Otherwise the stream's own title and the moment's time ("Fortnite! at 41:20").
const DANGLING = /\s+(to|in|with|a|an|of|and|the|on|at|is|are|was|from|for|by|near|while|as|or|into|onto|its|his|her|their|inside|outside|behind|under|over|through|toward|towards|around|about|like|that|which|who|where|when|what|[\w-]+-like)$/i;
// "The streamer is playing …": on a streaming site the subject says nothing, and it took three of a title's nine words
// (11-03 home: "The Streamer Is Livestreaming From A Low-Angle POV Inside").
const STREAMER_IS = /^the (?:streamer|broadcaster|host) (?:is|was) (?=\w+ing\b)/i;
function _captionTitle(desc) {
    let s = _cleanText(desc).split(/[.!?;:]|,\s(?=(?:with|and|as|while|near|showing|likely)\b)/i)[0].trim().replace(STREAMER_IS, '');
    s = s.split(' ').filter(Boolean).slice(0, 9).join(' ').replace(/[,\s]+$/, '');
    while (DANGLING.test(s)) s = s.replace(DANGLING, '');
    if (s.split(' ').length < 3) return null;
    return s.replace(/\b\w/g, (ch) => ch.toUpperCase()).slice(0, 70);
}
// An AI-written title is used unless it is about looks ("Red Beanie Moment", "Glasses Adjustment Tension"); then the
// fallback above.
function _publicTitle(title, vod, offset, desc) {
    const t = _cleanTitle(title);
    return t || _fallbackTitle(vod, offset, desc);
}
// A moment's public title must say what its frame shows or what was said there (AI-MEDIA-03): the model's title is kept
// only when every word of it that names something is in the observed description or in the speech around the moment;
// otherwise the title is made from that description. The model once titled a mug on a desk "Bicycle Race Finish" (it
// described a scene it never saw); and on a talk stream the frame is the same face all evening, so the words are the title.
const TITLE_FILLER = new Set(('a an the of on in at to with and or but for by from into onto over under up down out off '
    + 'is are was were be been his her their its this that these those it as just very so all some one two '
    + 'moment moments scene stream streamer live clip highlight epic wild crazy insane peak big huge great best vibe vibes '
    + 'time shot view look looks '
    // telling, not naming: who speaks, and that something was told, asked or went some way
    + 'he she they him them who what when where why how not now then after before again finally about more '
    + 'talks talking tells telling says saying said explains explaining asks asking answers reacts reaction story rant '
    + 'goes going gets getting got went wrong right').split(' '));
function _stem(w) { const s = w.replace(/'s$/, '').replace(/(?:ing|ed|es|s)$/, ''); return s.length >= 3 ? s : w; }
function _titleGrounded(title, desc, speech = '') {
    const words = (s) => (String(s || '').toLowerCase().match(/[a-z0-9']+/g) || []).map((w) => w.replace(/'/g, ''));
    const seen = words(`${desc || ''} ${speech || ''}`).map(_stem);
    if (!seen.length) return false;
    const named = words(title).filter((w) => w.length >= 3 && !TITLE_FILLER.has(w)).map(_stem);
    if (!named.length) return false;
    return named.every((w) => seen.some((d) => d === w || (Math.min(d.length, w.length) >= 4 && (d.startsWith(w) || w.startsWith(d)))));
}
function _groundedTitle(title, vod, offset, desc, speech = '') {
    const t = _cleanTitle(title);
    return t && _titleGrounded(t, desc, speech) ? t : _fallbackTitle(vod, offset, desc);
}
function _fallbackTitle(vod, offset, desc) {
    const fromCaption = desc ? _captionTitle(desc) : null;
    if (fromCaption) return fromCaption;
    const base = _cleanText(vod && vod.title, 60).replace(/[.,;:\s]+$/, '') || (vod && vod.username ? `${vod.username}'s stream` : 'Stream');
    return `${base} at ${_mmss(offset)}`.slice(0, 80);
}

// ── Stage 1: rank VODs by their AI overview ─────────────────────────────────────────────
// Scores one chunk of VODs via a single LLM call; returns [{vod, score, why}] best-first.
async function _scoreVodChunk(chunk, want) {
    // The prompt is OpenVibe.AI's versioned template live.moments.rank (WS-O task 2); Live sends the VODs as data.
    const n = (v) => Math.max(0, Math.round(Number(v) || 0));
    const vods = chunk.map(v => ({ title: _cleanText(v.title, 70) || 'Untitled', overview: _cleanText(v.ai_overview || v.ai_overview_short, 260), views: n(v.view_count), clips: n(v.clip_count), peak_viewers: n(v.peak_viewers) }));
    try {
        const out = await aiService.structured('live.moments.rank', { vods, want: Math.max(1, Math.min(25, want || 6)) }, { meter: { kind: 'moment_vod_rank', role: 'legacy' } });
        if (!out || !Array.isArray(out.ranked)) return [];
        const seen = new Set();
        return out.ranked.filter(x => chunk[x.index] != null && !seen.has(x.index) && seen.add(x.index))
            .map(x => ({ vod: chunk[x.index], score: Number(x.score) || 0, why: _cleanText(x.why, 60) }))
            .sort((a, b) => b.score - a.score);
    } catch { return []; }
}
// Rank the whole VOD set (batched tournament so "every VOD ever" scales). Falls back to the
// objective prior order (already applied by the DB) when AI is unavailable.
// Ranking cache: a VOD's showcase score barely changes, so score each VOD ONCE (7 days) and only
// spend calls on VODs that have never been scored. Persisted in the job state as `rankCache`.
const RANK_TTL_MS = 7 * 24 * 3600_000;
let _rankCacheOut = {};
async function _rankVods(vods, want) {
    if (!await _aiOn() || vods.length <= 1) return vods.map(v => ({ vod: v }));
    const CH = 25;
    const cache = (await _load()).rankCache || {};
    const now = Date.now();
    const fresh = [], stale = [];
    for (const v of vods) { const c = cache[v.vod_id]; if (c && now - (c.at || 0) < RANK_TTL_MS) fresh.push({ vod: v, score: c.score, why: c.why }); else stale.push(v); }
    let scored = [];
    for (let i = 0; i < stale.length; i += CH) scored.push(...(await _scoreVodChunk(stale.slice(i, i + CH), Math.max(want, 6))));
    for (const s of scored) cache[s.vod.vod_id] = { score: s.score, why: s.why, at: now };
    for (const v of stale) if (!cache[v.vod_id]) cache[v.vod_id] = { score: 0, why: 'unscored', at: now };   // never re-spend on a VOD the model left out
    _rankCacheOut = Object.fromEntries(Object.entries(cache).filter(([, c]) => now - (c.at || 0) < RANK_TTL_MS).slice(-600));
    const all = [...fresh, ...scored].sort((a, b) => b.score - a.score);
    if (all.length) { console.log(`[AI-Moments] ranked ${vods.length} VOD(s): ${fresh.length} from cache, ${stale.length} scored now`); return all; }
    return vods.map(v => ({ vod: v }));
}
async function _rankVodsUncached(vods, want) {
    if (!await _aiOn() || vods.length <= 1) return vods.map(v => ({ vod: v }));
    const CH = 25;
    if (vods.length <= CH) {
        const r = await _scoreVodChunk(vods, want);
        return r.length ? r : vods.map(v => ({ vod: v }));
    }
    const chunks = [];
    for (let i = 0; i < vods.length; i += CH) chunks.push(vods.slice(i, i + CH));
    let winners = [];
    for (const ch of chunks) winners.push(...(await _scoreVodChunk(ch, Math.max(want, 6))));
    winners.sort((a, b) => b.score - a.score);
    // Final round over the top finalists to get a coherent overall ranking.
    if (winners.length > want) {
        const finalists = winners.slice(0, CH).map(w => w.vod);
        const fr = await _scoreVodChunk(finalists, want);
        if (fr.length) winners = fr;
    }
    return winners.length ? winners : vods.map(v => ({ vod: v }));
}

// ── Stage 2: find the best moment inside one VOD ────────────────────────────────────────
// Sample an array down to at most `max` items, evenly spread.
function _sample(arr, max) {
    if (arr.length <= max) return arr;
    const out = []; const step = arr.length / max;
    for (let i = 0; i < max; i++) out.push(arr[Math.floor(i * step)]);
    return out;
}
// A row's second, or null when it has none: a NULL or empty offset is not second 0 (a genuine 0 is).
function _sec(v) {
    if (v == null || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}
async function _momentContext(streamId, vodId) {
    // `frames`: every described capture with a real second, for the note of the frame at a chosen second (the sample
    // has gaps of minutes).
    const frames = (await db.getStreamMemories(streamId) || []).filter(m => _note(m) && _sec(m.offset_seconds) != null);
    const memories = _sample(frames, 45);
    // The picker reads a sample spread over the stream; the evidence at the chosen second reads everything near it.
    const said = await db.getStreamTranscriptSegments(streamId) || [];
    const transcript = _sample(said, 60);
    // Where viewers clipped: the clips live in OpenVibe.Media.
    const clipTimes = await require('../media-proxy/lookups').clipStartTimes(streamId, vodId);
    // Chat's own buckets over the stream (offsets are relative to started_at, as before; it ends at ended_at, or now).
    const ms = (t) => (t ? Date.parse(String(t).replace(' ', 'T') + 'Z') || 0 : 0);
    const span = await (async () => { try { return await db.get('SELECT started_at, ended_at FROM streams WHERE id = ?', [streamId]) || {}; } catch { return {}; } })();
    const started = ms(span.started_at);
    const spikes = started > 0 ? (await chatReads.spikeOffsets(streamId, 30, 8, started, ms(span.ended_at) || undefined) || []) : [];
    // Non-speech sounds are strong moment candidates — an explosion or a burst of
    // laughter marks a highlight as reliably as anything said out loud.
    let heard = [];
    try {
        heard = (await db.getTimeline(streamId, { kind: 'sound', limit: 400 }) || [])
            // Background music (audio-events.js spans) is the stream's bed, not a moment.
            .filter(e => Number(e.confidence || 0) >= 0.45 && e.label !== 'Music');
    } catch { /* timeline optional */ }
    // The stream's average chat per 30 s, empty stretches counted (C07/C08: averaging only the busy buckets made every
    // spike look small on a quiet channel and every lull look big on a busy one).
    let chatAvg = 0;
    const spanSec = started > 0 ? Math.max(0, ((ms(span.ended_at) || Date.now()) - started) / 1000) : 0;
    // Only sounds with a tag above its bar, said by that tag, reach the prompts below (sound-captions.evidence): the
    // detector's long tail ("Animal", "Vehicle", "Livestock") is mostly wrong and once titled a trading stream's moment.
    heard = soundCaptions.evidence(heard, { spanSec });
    const sounds = _sample(heard, 30);
    try {
        if (spanSec >= 60) chatAvg = (Number((await chatReads.streamStats(streamId) || {}).messages) || 0) / (spanSec / 30);
    } catch { /* chat optional */ }
    // A sound the stream hears all evening (a shooter's gunfire) is its background, not a moment: only the rare ones
    // count as evidence or as a place to cut (clip-score.rareSounds).
    const notable = clipScore.rareSounds(heard, spanSec);
    return _inPart({ memories, frames, transcript, said, clipTimes, spikes, sounds, heard: notable, chatAvg }, vodId);
}

/**
 * The signals above are in stream time. A VOD that is one part of a stream (its broadcaster reconnected) starts later
 * (streaming/stream-history.js): its moments are picked from the signals inside it, moved to its own time. Clip times are
 * the VOD's own already. A VOD with no part on record keeps the stream's times, as before. The picker's samples of
 * scene notes and speech are drawn from the part's own rows: the stream-wide sample can skip every row of a short part.
 */
async function _inPart(ctx, vodId) {
    const history = require('../streaming/stream-history');
    const part = await history.partForVod(vodId);
    if (!part) return ctx;
    const len = part.end != null ? part.end - part.at : Infinity;
    const inside = (t) => Number.isFinite(t) && t >= part.at && t - part.at <= len;
    const move = (t) => Math.round((t - part.at) * 10) / 10;
    const frames = (ctx.frames || ctx.memories || []).filter(m => _note(m) && inside(_sec(m.offset_seconds))).map(m => ({ ...m, offset_seconds: move(_sec(m.offset_seconds)) }));
    const said = (ctx.said || ctx.transcript || []).filter(t => inside(Number(t.start) || 0)).map(t => ({ ...t, start: move(Number(t.start) || 0), end: t.end == null ? null : move(Number(t.end)) }));
    return {
        ...ctx,
        memories: _sample(frames, 45),
        frames,
        transcript: _sample(said, 60),
        said,
        spikes: ctx.spikes.filter(sp => inside(Number(sp.offset))).map(sp => ({ ...sp, offset: move(Number(sp.offset)) })),
        sounds: ctx.sounds.filter(e => inside(Number(e.start_sec))).map(e => ({ ...e, start_sec: move(Number(e.start_sec)), end_sec: e.end_sec == null ? null : move(Number(e.end_sec)) })),
        heard: (ctx.heard || []).filter(e => inside(Number(e.start_sec))).map(e => ({ ...e, start_sec: move(Number(e.start_sec)), end_sec: e.end_sec == null ? null : move(Number(e.end_sec)) })),
    };
}
/**
 * The captured frame a moment at `offset` is described by (AI-MEDIA-03): the nearest one with a description (an empty
 * legacy wrapper has none) and a real second, at most NEAR_FRAME_SEC away (the boundary counts), the earlier one on a
 * tie whatever the order. None that near is null: a scene minutes away once gave a moment's picture another scene's
 * description, tags and explicit check.
 * 90 s covers the default 120 s capture interval plus the job's 30 s poll.
 */
const NEAR_FRAME_SEC = 90;
function _nearestMemory(memories, offset, maxGap = NEAR_FRAME_SEC) {
    const at = Number(offset);
    if (!Number.isFinite(at)) return null;
    let best = null, bestD = Infinity, bestT = Infinity;
    for (const m of memories || []) {
        if (!_note(m)) continue;
        const t = _sec(m.offset_seconds);
        if (t == null) continue;
        const d = Math.abs(t - at);
        if (d > maxGap) continue;
        if (d < bestD || (d === bestD && t < bestT)) { best = m; bestD = d; bestT = t; }
    }
    return best;
}
/**
 * What there is to go on at one second (item 151, C08), in the shape clip-score.js reads: the chat bucket at it against
 * the stream's average, how many people were in it (when Chat says), the sounds within 15 s, the words said within 20 s,
 * and who picked it (`picked_by`: ai, chat, sound, people, scene). The cutter scores it before anything is cut.
 */
function _evidenceAt(ctx, t, pickedBy) {
    const at = Number(t) || 0;
    const bucket = (ctx.spikes || []).filter(sp => Math.abs(Number(sp.offset) - at) <= 30).sort((a, b) => b.count - a.count)[0] || null;
    const sounds = (ctx.heard || ctx.sounds || []).filter(e => Math.abs(Number(e.start_sec) - at) <= 15)
        .map(e => ({ label: String(e.label || ''), confidence: Number(e.confidence) || 0 }));
    const words = (ctx.said || ctx.transcript || []).filter(x => Math.abs(Number(x.start || 0) - at) <= 20)
        .reduce((n, x) => n + String(x.text || '').trim().split(/\s+/).filter(Boolean).length, 0);
    return {
        picked_by: pickedBy,
        spike: { peak: bucket ? Number(bucket.count) || 0 : 0, avg: Math.round((Number(ctx.chatAvg) || 0) * 100) / 100 },
        chatters: bucket && bucket.people != null ? Number(bucket.people) : null,
        sounds, speechWords: words,
    };
}
/** Transcript text around a moment, so dedupe can tell a new conversation from a repeated scene. */
/**
 * What is known about the minute around a moment (VOD time), for the verifier (C09) to check a clip's title and
 * description against: scene notes, speech and sounds, each with its second. `chosen`, the frame the moment's
 * description came from (up to NEAR_FRAME_SEC away, past `span`), is always among the scene notes.
 */
function _linesNear(ctx, offset, span = 60, chosen = null) {
    const t = Number(offset) || 0;
    const near = (x) => Number.isFinite(x) && Math.abs(x - t) <= span;
    let notes = (ctx.frames || ctx.memories || []).filter((m) => _note(m) && near(_sec(m.offset_seconds))).slice(0, 30);
    if (_note(chosen) && _sec(chosen.offset_seconds) != null && !notes.includes(chosen)) {
        notes = [...notes.slice(0, 29), chosen].sort((a, b) => _sec(a.offset_seconds) - _sec(b.offset_seconds));
    }
    return {
        timeline: notes.map((m) => ({ t: _sec(m.offset_seconds), text: _cleanText(_note(m), 300) })),
        transcript: _rowsNear(ctx.said || ctx.transcript, t, span).map((r) => ({ t: r.start, text: _cleanText(r.text, 300) })),
        sounds: (ctx.heard || ctx.sounds || []).filter((e) => near(Number(e.start_sec)) && e.label).slice(0, 30).map((e) => ({ t: Number(e.start_sec), label: _cleanText(e.label, 80) })),
    };
}

/** The transcript rows within `span` seconds of a moment (VOD time), for the cutter to start and end on sentences. */
function _rowsNear(transcript, offset, span = 60) {
    const t = Number(offset) || 0;
    return (transcript || [])
        .filter((x) => x && Number.isFinite(Number(x.start)) && Math.abs(Number(x.start) - t) <= span && String(x.text || '').trim())
        .slice(0, 80)
        .map((x) => ({ start: Number(x.start), end: x.end == null ? null : Number(x.end), text: String(x.text) }));
}

function _speechNear(transcript, offset, windowSec = 45) {
    try {
        return (transcript || [])
            .filter(x => Math.abs(Number(x.start || 0) - Number(offset || 0)) <= windowSec)
            .map(x => String(x.text || '')).join(' ').replace(/\s+/g, ' ').trim().slice(0, 600);
    } catch { return ''; }
}
// flavor: 'paste' → a frame that is striking on its own; 'clip' → a beat that plays out over ~25 s.
// avoid: offsets (seconds) already turned into something — the picker must stay ≥ 2 min away.
// The result carries `evidence` (_evidenceAt): the clip cutter scores it and abstains when it is thin (C08).
async function _findBestMoment(vod, { flavor = 'paste', avoid = [] } = {}) {
    const dur = Math.floor(vod.duration || 0);
    const ctx = await _momentContext(vod.stream_id, vod.vod_id);
    // A clip never re-cuts what a person already clipped: that footage is a clip already, theirs (C08). A paste (one
    // frame) may still use the second people chose.
    const peopleClipped = flavor === 'clip' ? ctx.clipTimes : [];
    const avoidList = [...new Set([...(avoid || []), ...peopleClipped, ...await registry.usedOffsets(vod.vod_id, vod.stream_id)])].sort((a, b) => a - b);
    const farFromUsed = (t) => avoidList.every(a => Math.abs(a - t) >= registry.GAP_SEC);
    if (!ctx.memories.length && !ctx.transcript.length && !(ctx.frames || []).length && !(ctx.said || []).length) return null;
    const clamp = (t) => Math.max(1, Math.min(Math.floor(t || 0), dur > 3 ? dur - 2 : (t || 0)));

    if (await _aiOn()) {
        // The prompt is OpenVibe.AI's versioned template live.moments.pick (WS-O task 2); Live sends what it knows.
        const secs = (v) => Math.max(0, Number(v) || 0);
        const input = {
            title: _cleanText(vod.title, 80) || 'Untitled stream',
            flavor: flavor === 'clip' ? 'clip' : 'paste',
            timeline: ctx.memories.map(m => ({ t: secs(m.offset_seconds), text: _cleanText(_deJson(m.description), 180) })).filter(x => x.text).slice(0, 400),
            transcript: ctx.transcript.map(x => ({ t: secs(x.start), text: _cleanText(x.text, 160) })).filter(x => x.text).slice(0, 1500),
            sounds: (ctx.sounds || []).map(e => ({ t: secs(e.start_sec), label: _cleanText(e.label, 120) })).filter(x => x.label).slice(0, 500),
            clipped: (flavor === 'clip' ? [] : ctx.clipTimes).slice(0, 12).map(secs),
            spikes: ctx.spikes.slice(0, 6).map(sp => secs(sp.offset)),
            avoid: avoidList.map(secs).slice(0, 500),
        };
        try {
            const j = await aiService.structured('live.moments.pick', input, { target: { service: 'live', type: 'vod', id: String(vod.vod_id) }, meter: { kind: 'moment_pick', role: 'legacy' } });
            // The AI may say nothing here is worth a clip (C08/C09): that is an answer, not a failure, so no weaker
            // signal is tried in its place. A paste needs only one good frame: if the AI declines one anyway, the
            // objective signals below pick it (11-03: twelve declined pastes left the home with none).
            if (j && (j.abstain === true || (Object.prototype.hasOwnProperty.call(j, 't') && j.t === null))) {
                console.log(`[AI-Moments] VOD ${vod.vod_id}: the AI found nothing worth a ${flavor === 'clip' ? 'clip' : 'paste'}${j.why ? ` (${_cleanText(j.why, 120)})` : ''}${flavor === 'clip' ? '' : ': the signals pick the frame'}`);
                if (flavor === 'clip') return null;
                throw new Error('declined paste');
            }
            let t = j ? Number(j.t) : NaN;
            if (!isNaN(t)) {
                t = clamp(t);
                if (!farFromUsed(t)) { console.log(`[AI-Moments] VOD ${vod.vod_id}: pick at ${_mmss(t)} is next to a used moment — trying the objective signals instead`); throw new Error('near used'); }
                // The moment is described by what was captured near it, never by the model's own words for the scene: a
                // pick with no frame within NEAR_FRAME_SEC has nothing observed to show, so the signals pick instead.
                const near = _nearestMemory(ctx.frames || ctx.memories, t);
                if (!near) { console.log(`[AI-Moments] VOD ${vod.vod_id}: no frame was captured near the pick at ${_mmss(t)} — trying the objective signals instead`); if (explicit.isExplicit(j.desc, j.title)) return null; throw new Error('no frame'); }
                // The title too: the model's words for a scene it did not see never headline the frame.
                const seen = _seen(near);
                const result = { offset: t, title: _groundedTitle(j.title, vod, t, seen, _speechNear(ctx.said || ctx.transcript, t)), desc: _cleanText(seen, 400), speech: _speechNear(ctx.said || ctx.transcript, t), rows: _rowsNear(ctx.said || ctx.transcript, t), lines: _linesNear(ctx, t, 60, near), tags: _memTags(near), evidence: _evidenceAt(ctx, t, 'ai') };
                // The title it would be posted under too: one not backed by the frame is the stream's own title at worst.
                if (explicit.isExplicit(j.desc, j.title, near && near.description, result.desc, result.title)) { console.log(`[AI-Moments] VOD ${vod.vod_id}: the pick at ${_mmss(t)} shows sexual content — no moment from it`); return null; }
                return _isEmptyScene(result.desc) ? null : result;
            }
        } catch { /* fall through to signal-based pick */ }
    }

    // No-AI fallback (also used when the AI pick collided with a used moment): the strongest
    // objective signal that is not next to something already made. A clip needs something people or the room did — a
    // chat spike or a strong sound; a long scene note alone is a description, not a moment (C08), so only a paste may
    // fall back to one.
    const strongSounds = (ctx.heard || ctx.sounds || []).filter(e => Number(e.confidence) >= clipScore.EVIDENCE.soundConfidence && clipScore.STRONG_SOUND.test(String(e.label || '')));
    const candidates = [
        ...(flavor === 'clip' ? [] : ctx.clipTimes.map(t => ({ t, w: 3, by: 'people' }))),   // where people clipped
        ...ctx.spikes.map(s => ({ t: s.offset, w: 2, by: 'chat' })),                         // busiest chat moments
        ...strongSounds.map(e => ({ t: Number(e.start_sec) || 0, w: 2, by: 'sound' })),     // laughter, a crowd, a bang
        ...(flavor === 'clip' ? [] : ctx.memories.slice().sort((a, b) => _note(b).length - _note(a).length).slice(0, 8).map(m => ({ t: m.offset_seconds || 0, w: 1, by: 'scene' }))), // richest scene notes
    ].filter(c => farFromUsed(clamp(c.t))).sort((a, b) => b.w - a.w);
    // The strongest candidate with a frame captured near it: one with none would borrow another scene's description.
    for (const c of candidates) {
        const offset = clamp(c.t);
        const near = _nearestMemory(ctx.frames || ctx.memories, offset);
        if (!near) continue;
        const desc = _seen(near);
        const title = _fallbackTitle(vod, offset, desc);
        // Never a moment of sexual content, in its frame's note or in the title it is posted under (server/ai/explicit.js).
        if (explicit.isExplicit(near.description, title)) return null;
        return _isEmptyScene(desc) ? null : { offset, title, desc, speech: _speechNear(ctx.said || ctx.transcript, offset), rows: _rowsNear(ctx.said || ctx.transcript, offset), lines: _linesNear(ctx, offset, 60, near), tags: _memTags(near), evidence: _evidenceAt(ctx, offset, c.by) };
    }
    return null;
}
// True when a description says the frame is essentially empty — black/dark/loading/blank — so we
// never turn "nothing" into a clip or paste.
function _isEmptyScene(text) {
    const t = String(text || '').toLowerCase();
    if (!t) return true;
    return /(black screen|dark screen|extremely dark|mostly (black|dark)|entirely (dark|black)|screen is (black|dark|blank)|blank (screen|frame)|no visible (content|activity)|almost no (visible|content|activity)|nothing (is )?(visible|happening)|no (content|activity)|loading screen|(brb|be right back|starting soon|intro) (screen|card|slate)|offline)/.test(t);
}
/**
 * The moment after the vision pass of its extracted frame: a real description of the frame replaces the note's, with
 * its tags, and the title is grounded again in it (a title kept from the note may not say what this frame shows).
 * `sexual`: the title or description it would now be posted under says sex acts or porn (server/ai/explicit.js); a
 * regrounded title can be the stream's own title, which no earlier check read.
 */
function _seenInFrame({ desc, tags, title }, vis, vod, offset, speech = '') {
    let out = { desc, tags, title };
    if (vis && vis.description && vis.description.length > 25) {
        const seen = _cleanText(vis.description, 500);
        out = { desc: seen, tags: Array.isArray(vis.tags) && vis.tags.length ? vis.tags.slice(0, 8) : tags, title: _groundedTitle(title, vod, offset, seen, speech) };
    }
    return { ...out, sexual: explicit.isExplicit(out.desc, out.title) };
}
function _memTags(m) {
    if (!m) return [];
    try { const t = typeof m.tags === 'string' ? JSON.parse(m.tags) : m.tags; if (Array.isArray(t)) return t.map(String).slice(0, 8); } catch { /* */ }
    return String(m.tags || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 8);
}

// True when the extracted frame is essentially a black/empty image (pixel-level backstop for
// the description filter). Near-black, or very dark with almost no detail.
async function _frameTooDark(imgPath) {
    try {
        const sharp = require('sharp');
        const stats = await sharp(imgPath).stats();
        const chans = (stats.channels || []).slice(0, 3);
        if (!chans.length) return false;
        const meanAvg = chans.reduce((a, c) => a + (c.mean || 0), 0) / chans.length;
        const stdevAvg = chans.reduce((a, c) => a + (c.stdev || 0), 0) / chans.length;
        return meanAvg < 14 || (meanAvg < 28 && stdevAvg < 12);
    } catch { return false; }
}

// TODO(contract): the old duplicate-paste sweep pruned the local pastes table, which is
// frozen for the OpenVibe.Media migration; Media has no metadata-filtered paste listing
// yet, so scene-dedup is handled purely via the usedSigs log below.
function _dedupePastes() { /* moved to Media — sig-dedup happens pre-post */ }

// Build the moment-ranking VOD pool: newest public VODs from Media joined with local AI state +
// stream memories, filtered by the shared freshness policy (clip-policy.js): footage from the
// last 48h normally; the archive only after 72h of site quietness, one archival clip per UTC day.
// Media down → an empty pool (and never "quiet": an outage does not open the archive).
let _poolAnswered = false;   // the last pool was built from a real list (an outage or a malformed answer judges nothing)

/** Media's VOD list, or null when the answer is not a list: an unknown answer is not "no VODs". */
function _listed(r) { return Array.isArray(r) ? r : (r && Array.isArray(r.vods) ? r.vods : null); }
/** A VOD the home may show: listed for everyone and finished (media-proxy/lookups.js isPublic). */
function _eligible(v) { return !!v && typeof v === 'object' && lookups.isPublic(v) && !v.is_recording && !v.clips_only; }
/**
 * Whether a VOD is its channel's newest eligible one, the only kind a quiet channel's archive exception allows: the first
 * eligible VOD in Media's newest-first list for that channel, or another part of the same stream. A newer VOD that is
 * private or unfinished does not count; a newer eligible one does, whichever stream it came from. No known newest VOD
 * is not "newest". (Whether the channel is quiet comes from Live's streams: a channel live now is not.)
 */
function _channelNewest(v, { newestVod = null } = {}) {
    if (!v || !newestVod) return false;
    const sid = v.stream_id != null ? Number(v.stream_id) : null;
    return Number(v.id) === Number(newestVod.id) || (sid != null && newestVod.stream_id != null && sid === Number(newestVod.stream_id));
}

async function _momentPool(limit) {
    _poolAnswered = false;
    try {
        const now = Date.now();
        const all = _listed(await media.listVods({ limit: Math.max(24, limit * 2), order: 'newest' }));
        if (!all) return [];   // not a list: unknown, and nothing is judged on it
        const history = require('../streaming/stream-history');
        const site = clipPolicy.siteStatus({ now, ...await clipPolicy.siteActivity(db, { now }), upstreamHealthy: true });
        let clipLog = [];
        try { const l = JSON.parse(await db.getState('auto_clip_log') || '[]'); if (Array.isArray(l)) clipLog = l; } catch { /* */ }
        // The newest eligible listed VOD per channel gives us the row (for `newest`), but the channel's
        // latest ACTIVITY comes from Live's streams: a channel can be live right now without a new
        // VOD, and that live stream must keep it out of the quiet/archive exception.
        const firstByUser = new Map();
        for (const v of all) if (_eligible(v) && v.user_id != null && !firstByUser.has(v.user_id)) firstByUser.set(v.user_id, v);
        const channelByUser = new Map();
        for (const [userId, first] of firstByUser) {
            const latest = await clipPolicy.latestStreamForUser(db, userId);
            const lastAt = clipPolicy.streamActivityAt(latest, now);
            channelByUser.set(userId, {
                quiet: clipPolicy.channelStatus({ now, lastStreamAt: lastAt }).quiet,
                newestVod: first,
            });
        }
        const anyQuiet = site.quiet || [...channelByUser.values()].some((c) => c.quiet);
        const archivalAllowed = anyQuiet && clipPolicy.archiveAllowed(clipLog, now);
        const rows = [];
        for (const v of all) {
            if (!_eligible(v)) continue;
            try { if (!await db.isAiDerivationEnabled(v.user_id)) continue; } catch { /* opt-out unreadable: keep it */ }
            let stream = null, part = null;
            if (v.stream_id) {
                try { stream = await db.get('SELECT started_at, ended_at, is_live, peak_viewers FROM streams WHERE id = ?', [v.stream_id]); } catch { /* unknown age */ }
                try { part = await history.partForVod(v.id); } catch { /* no part row */ }
            }
            const ch = channelByUser.get(v.user_id);
            const channel = ch ? { quiet: ch.quiet, newest: _channelNewest(v, ch) } : null;
            const verdict = clipPolicy.classifySource({ vod: v, stream, part, now, site, channel });
            if (!verdict.ok || (verdict.archival && !archivalAllowed)) continue;
            rows.push({ ...v, archival: verdict.archival, captured_at: verdict.capturedAt, ended_at: verdict.endedAt, age_hours: verdict.ageHours, peak_viewers: stream ? stream.peak_viewers : 0 });
            if (rows.length >= limit) break;
        }
        const out = await Promise.all(rows.map(async (v) => {
            const state = (db.getVodAiState && await db.getVodAiState(v.id)) || {};
            // Media's list names the owner by id only: the moment's footer and title name them by username
            // (pastes read "@null's stream" without it).
            let username = v.username || null;
            if (!username && v.user_id) { try { username = (await db.getUserById(v.user_id))?.username || null; } catch { /* */ } }
            let memory_count = 0;
            if (v.stream_id) {
                try { memory_count = (await db.get('SELECT COUNT(*) AS c FROM stream_memories WHERE stream_id = ?', [v.stream_id]))?.c || 0; } catch { /* */ }
            }
            return {
                vod_id: v.id, stream_id: v.stream_id || null, user_id: v.user_id || null,
                username, title: v.title || '',
                ai_overview: state.ai_overview_short || v.ai_overview_short || '',
                ai_overview_short: state.ai_overview_short || v.ai_overview_short || '',
                view_count: Number(v.view_count) || 0,
                duration: Number(v.duration_seconds ?? v.duration) || 0,
                peak_viewers: Number(v.peak_viewers) || 0, created_at: v.created_at || null,
                clip_count: Number(v.clip_count) || 0,
                memory_count, archival: !!v.archival,
                captured_at: v.captured_at, ended_at: v.ended_at, age_hours: v.age_hours,
            };
        }));
        _poolAnswered = true;   // a real list, read to the end: an empty pool now means "nothing eligible"
        return out;
    } catch { /* Media down, or a read failed half way: unknown */ }
    return [];
}

/**
 * The hero set after a run: this run's moments first, then the last set's (not the same VOD), up to the target. A run
 * that found little or nothing used to replace the set with what it found, and the home hero went empty (11-03: a run
 * where the AI declined every VOD left 0 moments for six hours). An earlier moment is carried only while `stillFresh`
 * allows it (the run passes the set _rejudge confirmed); without that check nothing is carried.
 */
function keepHeroFull(fresh, previous, target, stillFresh) {
    const out = [...(fresh || [])];
    const vods = new Set(out.map((m) => m && m.vodId));
    const keep = typeof stillFresh === 'function' ? stillFresh : () => false;
    for (const m of Array.isArray(previous) ? previous : []) {
        if (out.length >= target) break;
        if (!m || vods.has(m.vodId) || !keep(m)) continue;
        vods.add(m.vodId);
        out.push(m);
    }
    return out;
}

// How long a hero moment may be shown past its last confirmation. The job confirms the set every five minutes
// (_refresh); a moment it could not confirm (Media or Community not answering) leaves every reader when this runs out,
// and one it found withdrawn leaves at once. Readers never show a moment past its freshUntil (home/routes.js).
const LEASE_MS = 15 * 60 * 1000;
const HOUR_MS = 3600_000;

/**
 * The last instant the freshness policy allows a moment with this verdict, by time alone: 48 hours after its stream
 * ended, or for an archive pick 90 days after its footage was captured. Null without a known age.
 */
function _policyDeadline(verdict) {
    if (!verdict || !verdict.ok) return null;
    if (!verdict.archival) return verdict.endedAt == null ? null : verdict.endedAt + clipPolicy.FRESH_HOURS * HOUR_MS;
    const from = verdict.capturedAt != null ? verdict.capturedAt : verdict.endedAt;
    return from == null ? null : from + clipPolicy.ARCHIVE_DAYS * 24 * HOUR_MS;
}

/**
 * What a hero moment needs for the freshness policy to be asked again on a later run: when its stream ended, when its
 * footage was captured, whether it was an archive pick, whose channel and which stream it is, and until when readers
 * may show it (freshUntil: the policy's deadline, and never more than LEASE_MS past this confirmation).
 */
function heroStamp(m, v, now = Date.now()) {
    const out = { ...m, endedAt: v && v.ended_at != null ? v.ended_at : null, capturedAt: v && v.captured_at != null ? v.captured_at : null,
        archival: !!(v && v.archival), userId: v && v.user_id != null ? Number(v.user_id) : null,
        streamId: v && v.stream_id != null ? Number(v.stream_id) : null };
    const deadline = _policyDeadline({ ok: true, archival: out.archival, endedAt: out.endedAt, capturedAt: out.capturedAt });
    out.freshUntil = deadline == null ? 0 : Math.min(deadline, now + LEASE_MS);
    return out;
}

/** The policy's verdict on a stored moment (clip-policy.js classifySource), with the site and channel as given. */
function _heroVerdict(m, { now = Date.now(), site = { quiet: false }, channel = null } = {}) {
    return clipPolicy.classifySource({ vod: { captured_at: m.capturedAt }, stream: { ended_at: m.endedAt }, now, site, channel });
}

/** The channel's AI opt-out, read now: true (on), false (verified off) or null (unreadable). */
async function _derivationState(userId) {
    try {
        const row = await db.get('SELECT ai_derivation_enabled FROM channels WHERE user_id = ?', [userId]);
        return !row || row.ai_derivation_enabled == null || Number(row.ai_derivation_enabled) !== 0;
    } catch { return null; }
}

/** Is the moment's VOD still published? true, false (verified withdrawn: private, gone, unfinished) or null (unknown). */
async function _vodPublished(m) {
    const vodId = Number(m.vodId);
    if (m.streamId != null) {
        // A fresh, side-effect-free list of the stream's public parts; a stream missing from the answer is not known,
        // and neither is a VOD missing from a page that may not be the last one (Media's `incomplete`).
        const sid = Number(m.streamId);
        const parts = await lookups.publicPartsForStreams([sid], { requireFresh: true });
        if (!parts.has(sid)) return null;
        if (parts.get(sid).some((v) => Number(v.id) === vodId)) return true;
        return parts.incomplete instanceof Set && !parts.incomplete.has(sid) ? false : null;
    }
    try {
        const v = await media.getVod(vodId);
        if (!v || typeof v !== 'object') return null;
        return Number(v.id) === vodId && _eligible(v);
    } catch (e) { return e && (e.status === 404 || e.status === 410) ? false : null; }
}

/** Is the moment's paste (its frame) still up? true, false (deleted, hidden or no longer public) or null (unknown). */
async function _pasteUp(m) {
    if (!m.pasteSlug) return true;   // no paste: nothing to withdraw (a frame without one is never drawn, home/routes.js)
    try {
        const p = await require('../pastes-client').getPaste(m.pasteSlug);
        if (!p || typeof p !== 'object') return null;
        return lookups.isPublic(p) && !p.hidden && !p.is_hidden && !p.deleted_at;
    } catch (e) { return e && (e.status === 404 || e.status === 410) ? false : null; }
}

/** The channel's newest eligible VOD, from Media's newest-first list for it: the row, null (none) or undefined (unknown). */
async function _newestVodOf(userId) {
    try {
        const list = _listed(await media.listVods({ user_id: userId, limit: 20, order: 'newest' }));
        if (!list) return undefined;
        return list.find((v) => _eligible(v) && Number(v.user_id) === Number(userId)) || null;
    } catch { return undefined; }
}

/**
 * Judge the stored hero set again, as the picker would judge it now, and confirm what it shows is still allowed:
 * the freshness policy (time, the site's and the channel's quiet), the channel's AI opt-out, the VOD still published
 * and the moment's paste still up. → the set to store:
 *   - confirmed: kept with a new freshUntil (the policy's deadline, at most LEASE_MS from now);
 *   - verified retired (stale, opted out, withdrawn, or no stamp): left out;
 *   - not known this time (an outage, a malformed answer): kept as it was, its freshUntil not extended, so readers drop
 *     it when it runs out. Unknown is never read as "none".
 * `healthy`: Media answered a real list in this pass; without it the archive is not judged open or closed.
 */
async function _rejudge(moments, { now = Date.now(), healthy = false } = {}) {
    const list = (Array.isArray(moments) ? moments : []).filter(Boolean);
    if (!list.length) return [];
    const activity = await clipPolicy.siteActivity(db, { now });
    const site = clipPolicy.siteStatus({ now, ...activity, upstreamHealthy: healthy });
    const siteKnown = healthy && activity.lastFootageAt != null && activity.lastHumanActivityAt != null;
    const channels = new Map();   // userId → { quiet, newestVod: row | null (none eligible) | undefined (unknown) }
    const out = [];
    for (const m of list) {
        if (m.vodId == null || m.endedAt == null || m.userId == null) continue;   // unstamped: unknown age, goes
        // Past the 90-day archive too (the most the policy could ever allow): retired whatever the site's state.
        if (!_heroVerdict(m, { now, site: { quiet: true } }).ok) continue;
        const uid = Number(m.userId);
        let verdict = _heroVerdict(m, { now, site });
        let known = true;
        if (!verdict.ok && m.archival && !site.quiet) {
            // The quiet-channel exception: the channel still quiet, and this still its newest eligible VOD.
            if (!channels.has(uid)) {
                const latest = await clipPolicy.latestStreamForUser(db, uid);
                const quiet = clipPolicy.channelStatus({ now, lastStreamAt: clipPolicy.streamActivityAt(latest, now) }).quiet;
                const newestVod = quiet && healthy ? await _newestVodOf(uid) : null;
                channels.set(uid, { quiet, newestVod });
            }
            const ch = channels.get(uid);
            if (ch.quiet && ch.newestVod === undefined) known = false;
            else verdict = _heroVerdict(m, { now, site, channel: { quiet: ch.quiet, newest: _channelNewest({ id: m.vodId, stream_id: m.streamId }, ch) } });
        }
        if (!verdict.ok && !siteKnown) known = false;   // only the archive could keep it, and the site's state is unknown
        if (!verdict.ok && known) continue;              // verified retired
        const optIn = await _derivationState(uid);
        if (optIn === false) continue;                   // the channel turned the AI off
        const published = verdict.ok && healthy ? await _vodPublished(m) : null;
        if (published === false) continue;               // withdrawn
        const pasteUp = verdict.ok ? await _pasteUp(m) : null;
        if (pasteUp === false) continue;                 // the moment's paste is gone
        const deadline = _policyDeadline(verdict);
        if (verdict.ok && known && optIn && published && pasteUp && deadline != null && deadline > now) {
            out.push({ ...m, archival: verdict.archival, freshUntil: Math.min(deadline, now + LEASE_MS) });
        } else {
            // Not confirmed this time: stored as it was, never extended, and never past what the policy allows.
            const until = Number(m.freshUntil) || 0;
            out.push({ ...m, freshUntil: deadline != null ? Math.min(until, deadline) : until });
        }
    }
    return out;
}

/**
 * Between runs (every five minutes): confirm the stored set again (_rejudge) and store what changed, so a moment past
 * its 48 hours, withdrawn or opted out leaves the stored set too, and confirmed ones keep a current freshUntil.
 */
async function _refresh() {
    if (_busy) return;
    _busy = true;
    try {
        const prev = await _load();
        if (!Array.isArray(prev.moments) || !prev.moments.length) return;
        let healthy = false;
        try { healthy = !!_listed(await media.listVods({ limit: 1, order: 'newest' })); } catch { healthy = false; }
        const moments = await _rejudge(prev.moments, { healthy });
        if (JSON.stringify(moments) !== JSON.stringify(prev.moments)) {
            await db.setState(SETTING, JSON.stringify({ ...prev, moments }));
            if (moments.length < prev.moments.length) console.log(`[AI-Moments] ${prev.moments.length - moments.length} moment(s) left the home`);
        }
    } catch (e) {
        console.warn('[AI-Moments] refresh error:', e.message);
    } finally { _busy = false; }
}

async function tick(opts = {}) {
    // opts: { force } bypass the daily gate, { fresh } ignore the recently-used log,
    // { target } how many moments, { vodPool } how many VODs to consider, { perUser } cap.
    if (_busy) return;
    // Not due: the stored set is still confirmed again, so nothing past its deadline, withdrawn or opted out stays.
    if (!opts.force && !await _due()) return await _refresh();
    const TARGET_N = Math.max(1, opts.target || TARGET);
    const VOD_POOL = Math.max(TARGET_N, opts.vodPool || 120);
    const perUser = Math.max(1, opts.perUser || 1);
    const ignoreUsed = !!opts.fresh;
    _busy = true;
    try {
        const prev = await _load();
        const usedVods = new Set(ignoreUsed ? [] : (prev.usedVods || []));
        // Content dedupe inside THIS run: even different VODs from the same streamer (same setup)
        // can yield near-identical scenes. The registry is the only durable "used" log; this
        // per-run list is the reservation for moments accepted before the next registry write.
        const thisMoments = [];   // { desc, speech } picked in THIS run (cross-run dedupe lives in moment-registry)
        const seenThisRun = (desc, speech) => thisMoments.some((m) =>
            dedupe.isSameScene(m.desc, desc) && (!(m.speech && speech) || dedupe.isSameSpeech(m.speech, speech)));

        // Stage 1: consider every eligible VOD, ranked by its AI overview + popularity prior.
        // The VOD pool comes from OpenVibe.Media (most-viewed public VODs), overlaid with
        // Live-owned AI state (vod_ai_state) + stream-memory counts; legacy local rows
        // fill in if Media is unreachable.
        const pooledAt = Date.now();   // this run's moments were last confirmed published here (_momentPool)
        let vods = (await _momentPool(VOD_POOL))
            .filter(v => v.vod_id && (v.memory_count > 0 || (v.ai_overview && v.ai_overview.length > 20)));
        const poolByVod = new Map(vods.map((v) => [v.vod_id, v]));
        if (!_poolAnswered) { _busy = false; return; }   // Media down or no real list: nothing to pick from, nothing judged
        const totalEligible = vods.length;
        const freshVods = vods.filter(v => !usedVods.has(v.vod_id));
        if (freshVods.length >= TARGET_N) vods = freshVods;
        if (!vods.length) {
            // Nothing to pick from: the earlier set is still judged again, and loses what the policy no longer allows
            // (the run time stays, so the job keeps looking every few minutes).
            const kept = await _rejudge(prev.moments, { healthy: true });
            if (JSON.stringify(kept) !== JSON.stringify(Array.isArray(prev.moments) ? prev.moments : [])) {
                await db.setState(SETTING, JSON.stringify({ ...prev, moments: kept }));
                const gone = (Array.isArray(prev.moments) ? prev.moments.length : 0) - kept.length;
                if (gone > 0) console.log(`[AI-Moments] no fresh source; ${gone} stale moment(s) left the home`);
            }
            _busy = false; return;
        }

        const ranked = await _rankVods(vods, TARGET_N * 3 + 2);

        // Diversify: at most `perUser` VODs per streamer, in ranked order, up to TARGET_N.
        const userCount = new Map();
        const chosen = [];
        // Over-select (3× target) so the sig-dedup below still leaves enough distinct moments.
        const SELECT_N = TARGET_N * 3;
        for (const r of ranked) {
            const uid = r.vod.user_id;
            if ((userCount.get(uid) || 0) >= perUser) continue;
            userCount.set(uid, (userCount.get(uid) || 0) + 1);
            chosen.push(r);
            if (chosen.length >= SELECT_N) break;
        }
        if (chosen.length < SELECT_N) {
            const have = new Set(chosen.map(r => r.vod.vod_id));
            for (const r of ranked) { if (!have.has(r.vod.vod_id)) { chosen.push(r); have.add(r.vod.vod_id); } if (chosen.length >= SELECT_N) break; }
        }

        const moments = [];
        const newUsedVods = [];
        for (const r of chosen) {
            if (moments.length >= TARGET_N) break;
            const v = r.vod;
            newUsedVods.push(v.vod_id);
            // Stage 2: find the best moment within this VOD.
            const moment = await _findBestMoment(v);
            if (!moment) continue;
            // Skip near-duplicate scenes / spots — the registry is shared with the clip job, and
            // seenThisRun closes the gap before this run's first registry write.
            const why0 = await registry.usedReason({ vod_id: v.vod_id, stream_id: v.stream_id, offset: moment.offset, desc: moment.desc, title: moment.title, speech: moment.speech });
            if (why0 || seenThisRun(moment.desc, moment.speech)) {
                console.log(`[AI-Moments] Skipped VOD ${v.vod_id} — ${why0 || 'duplicate scene in this run'}`);
                continue;
            }
            const offset = Math.floor(moment.offset || 0);
            let desc = moment.desc || '';
            let title = moment.title || _fallbackTitle(v, offset, desc);
            let tags = moment.tags || [];

            const vodPath = `/vod/${v.vod_id}?t=${offset}`;
            // The moment on the recording's page, OpenVibe.Video (vod_link in the metadata keeps Live's path form).
            const vodLink = require('../web/video-url').videoUrl('vod', v.vod_id, offset) || `${BASE_URL}${vodPath}`;
            const slug = _slug();

            // Extract the real frame at this moment so the paste is a true IMAGE paste.
            // The source is the OpenVibe.Media playback URL — ffmpeg range-seeks the remote
            // file, so cold VODs still work.
            // Made private (or unreadable) since the pool was listed: no frame of it goes to the vision run, and no moment.
            const see = async () => await frameVis.itemNow('vod', v.vod_id) === 'public';
            if (!await see()) { console.log(`[AI-Moments] Skipped VOD ${v.vod_id}: not public now`); continue; }
            let screenshotPath = null;
            let sexual = false;   // the vision pass says the frame shows sexual content (server/ai/explicit.js)
            let momentSource = null; // resolved Media URL, for clipping
            let img = `/api/thumbnails/generate/vod/${v.vod_id}`;
            try {
                let source = null;
                try {
                    const meta = await media.getVod(v.vod_id);
                    source = media.publicUrl(meta && meta.playback_url) || media.vodPlaybackUrl(v.vod_id);
                } catch { source = media.vodPlaybackUrl(v.vod_id); }
                momentSource = source || null;
                if (thumb && source && thumb.extractFrameToFile) {
                    const fname = `ai-moment-vod${v.vod_id}-${offset}.jpg`;
                    const outPath = path.join(FRAMES_TMP_DIR, fname);
                    if (await thumb.extractFrameToFile(source, offset, outPath)) {
                        screenshotPath = outPath;
                        // Vision-verify the ACTUAL extracted frame → most accurate description +
                        // tags, and it confirms we didn't grab a black/loading screen.
                        if (await _aiOn() && ai.analyzeImagePaste) {
                            try {
                                const vis = await ai.analyzeImagePaste(outPath, title, 'moment_frame', { guard: see });
                                if (vis && explicit.isExplicit(vis.description, (vis.tags || []).join(' '))) sexual = true;
                                const after = _seenInFrame({ desc, tags, title }, vis, v, offset, moment.speech);
                                ({ desc, tags, title } = after);
                                if (after.sexual) sexual = true;
                            } catch { /* keep the moment desc */ }
                        }
                    }
                }
            } catch { /* keep fallback */ }

            // These are meant to be IMAGE pastes of the actual moment. If we couldn't extract
            // the frame (e.g. the VOD file was pruned), skip it entirely — never post a text
            // paste, which just clutters the pastes tab.
            if (!screenshotPath) {
                console.log(`[AI-Moments] Skipped VOD ${v.vod_id} — could not extract moment frame (no local file).`);
                continue;
            }
            if (!await see()) {   // made private while its frame was looked at: nothing of it is posted
                try { fs.unlinkSync(screenshotPath); } catch { /* */ }
                console.log(`[AI-Moments] Skipped VOD ${v.vod_id}: made private on the way`);
                continue;
            }
            // Never post or clip a frame of sexual content.
            if (sexual) {
                console.log(`[AI-Moments] Skipped VOD ${v.vod_id} — the frame shows sexual content; nothing posted or clipped.`);
                try { require('node:fs').unlinkSync(screenshotPath); } catch { /* */ }
                continue;
            }
            // Pixel backstop: never post/clip a black or empty frame.
            if (await _frameTooDark(screenshotPath)) {
                console.log(`[AI-Moments] Skipped VOD ${v.vod_id} — extracted frame is too dark/empty.`);
                try { require('node:fs').unlinkSync(screenshotPath); } catch { /* */ }
                continue;
            }

            if (!desc) desc = _cleanText(v.ai_overview_short || v.ai_overview, 400) || 'A standout moment from this stream.';
            // Re-check against the FINAL (vision-verified) description — this is what actually
            // catches same-scene duplicates (e.g. a split-image close-up re-picked).
            if ((await registry.isUsed({ desc, title, speech: moment.speech })) || seenThisRun(desc, moment.speech)) {
                console.log(`[AI-Moments] Skipped VOD ${v.vod_id} — duplicate scene after vision`);
                continue;
            }
            thisMoments.push({ desc, speech: moment.speech });
            const content = `${desc}\n\n▶ Watch this moment on ${v.username ? `@${v.username}'s stream` : 'the stream'}: ${vodLink}`;
            const metadata = JSON.stringify({ ai_moment: true, vod_id: v.vod_id, offset, vod_link: vodPath, username: v.username, why: r.why || null });
            let pasteSlug = slug;
            try {
                // Post the image paste to OpenVibe.Media. Extra fields (slug/metadata/
                // ai_summary/ai_tags/stream_id) are inherited-shape extensions the
                // contract leaves open — Media ignores what it doesn't know.
                const pastesClient = require('../pastes-client');
                const paste = await pastesClient.createPaste({
                    slug, user_id: v.user_id,
                    title: title.slice(0, 80), content, language: 'text', visibility: 'public',
                    stream_id: v.stream_id, metadata,
                    ai_summary: desc, ai_tags: JSON.stringify(tags),
                    screenshot: {
                        buffer: fs.readFileSync(screenshotPath),
                        filename: path.basename(screenshotPath),
                        contentType: 'image/jpeg',
                    },
                }, { origin: 'ai' });
                if (paste) {
                    pasteSlug = paste.slug || slug;
                    // Screenshot pastes must use the image itself — /raw serves the (empty) text
                    // content and broke the hero background rotation. Community's create answer has
                    // no screenshot_url, so read the paste back for it; Media's /p/<slug>/screenshot
                    // never knew Community pastes (every moment since the move had a broken image).
                    let shot = paste.screenshot_url || null;
                    if (!shot && pasteSlug) { try { shot = ((await pastesClient.getPaste(pasteSlug)) || {}).screenshot_url || null; } catch { /* fall back below */ } }
                    img = media.publicUrl(shot)
                        || `${(process.env.OV_COMMUNITY_URL || 'https://openvibe.community').replace(/\/+$/, '')}/p/${encodeURIComponent(pasteSlug)}/screenshot`;
                }
            } catch (e) { console.warn(`[AI-Moments] paste post failed for VOD ${v.vod_id}:`, e.message); }
            try { fs.unlinkSync(screenshotPath); } catch { /* tmp frame */ }

            // 12-20 review: the owner's account id, so a renamed person keeps the credit and a reused handle never takes it
            moments.push({ vodId: v.vod_id, offset, title: title.slice(0, 80), thumbnail: img, username: v.username, userId: v.user_id != null ? Number(v.user_id) : null, pasteSlug });
            await registry.record({ kind: 'paste', vod_id: v.vod_id, stream_id: v.stream_id, offset, title, desc, speech: moment.speech });

            // Also cut a VOD clip from the SAME VOD — but a DIFFERENT beat (clip flavor, ≥ 2 min away),
            // so the clip and the paste never show the identical second with the identical title.
            if (opts.clip !== false && momentSource) {
                try {
                    const second = await _findBestMoment(v, { flavor: 'clip', avoid: [offset] });
                    if (second && !await registry.isUsed({ vod_id: v.vod_id, stream_id: v.stream_id, offset: second.offset, desc: second.desc, title: second.title, speech: second.speech })) {
                        const clip = await require('./auto-clip-job').clipVodMoment({ vod: v, offset: second.offset, title: second.title, desc: second.desc, speech: second.speech, segments: second.rows, lines: second.lines, evidence: second.evidence, archival: v.archival, source: momentSource });
                        if (clip) console.log(`[AI-Moments] Auto-clip cut for VOD ${v.vod_id} at ${_mmss(second.offset)} ("${String(second.title || '').slice(0, 60)}") — paste was at ${_mmss(offset)}`);
                    } else console.log(`[AI-Moments] VOD ${v.vod_id}: no second, distinct beat for a clip — skipped`);
                } catch { /* clipping is best-effort */ }
            }
        }

        const usedLog = [...newUsedVods, ...(prev.usedVods || [])].slice(0, 300);
        const found = moments.length;
        // This run's moments and the earlier set, judged again now (the picking can take minutes, and a VOD can be made
        // private, its paste deleted or its channel opted out meanwhile): only what can still be shown is stored. A new
        // moment's lease counts from when its VOD was last seen published (pooledAt) unless it is confirmed again now.
        const picked = await _rejudge(moments.map((m) => heroStamp(m, poolByVod.get(m.vodId), pooledAt)), { healthy: true });
        const carried = await _rejudge(prev.moments, { healthy: true });
        const savedAt = Date.now();
        const shown = keepHeroFull(picked, carried, TARGET_N, (m) => Number(m.freshUntil) > savedAt);
        await db.setState(SETTING, JSON.stringify({ moments: shown, usedVods: usedLog, rankCache: _rankCacheOut, updated_at: Date.now() }));
        console.log(`[AI-Moments] ${found} moment(s) from ${chosen.length}/${totalEligible} ranked VODs + pastes created${shown.length > found ? `; ${shown.length - found} kept from the last set` : ''}`);
    } catch (e) {
        console.warn('[AI-Moments] tick error:', e.message);
    } finally {
        _busy = false;
        // Regenerate the hero slogans/labels at the SAME time as the hero background moments,
        // so both halves of the home hero always refresh together. Awaited so it completes even
        // in a one-off CLI run (which would otherwise exit before the async slogan call).
        // Only when a batch is due by the slogans' own clock (their interval, the hour after a failed batch): a moments
        // run that finds nothing or fails stays due and comes back every five minutes, and each pass asked for a new,
        // paid batch (12-24 audit: up to 288 a day).
        // The due check and the batch run under the slogan job's own lock (tickIfDue), so this and its timer ask once.
        try { await require('./slogan-job').tickIfDue(); } catch { /* */ }
    }
}

function start() {
    // Schedule is persistent: due-ness is computed from the DB-stored last-run (home_hero_moments
    // .updated_at), so restarts/deploys never reset the clock. Re-check every 5m + shortly after
    // boot so a due run resumes promptly after any restart.
    setTimeout(() => { tick().catch(() => {}); }, 20 * 1000);
    setInterval(() => { tick().catch(() => {}); }, 5 * 60 * 1000);
}

module.exports = { start, tick, findBestMoment: _findBestMoment, frameTooDark: _frameTooDark, makeSlug: _slug, publicTitle: _publicTitle, _internals: { nearestFrame: _nearestMemory, deJson: _deJson, groundedTitle: _groundedTitle, seenInFrame: _seenInFrame, NEAR_FRAME_SEC, rowsNear: _rowsNear, linesNear: _linesNear, momentPool: _momentPool, fallbackTitle: _fallbackTitle, captionTitle: _captionTitle, evidenceAt: _evidenceAt, keepHeroFull, heroStamp, rejudge: _rejudge, refresh: _refresh, channelNewest: _channelNewest, LEASE_MS } };

// CLI: force a one-off regeneration, e.g. a whole-dataset "best of all-time" test run:
//   node server/ai/ai-moments-job.js --fresh --target=6 --perUser=2
if (require.main === module) {
    const argv = process.argv.slice(2);
    const has = (f) => argv.includes(f);
    const num = (name, def) => { const a = argv.find(x => x.startsWith(`--${name}=`)); return a ? parseInt(a.split('=')[1], 10) : def; };
    const opts = {
        force: true,
        fresh: has('--fresh'),
        target: num('target', 6),
        vodPool: has('--all') ? 500 : num('vodPool', 120),
        perUser: num('perUser', 1),
    };
    console.log('[AI-Moments] Manual run:', JSON.stringify(opts));
    db.initDb({ script: true }).then(() => tick(opts))
        .then(async () => { const p = await _load(); console.log(`[AI-Moments] Done — ${(p.moments || []).length} moment(s) in the hero set.`); process.exit(0); })
        .catch((e) => { console.error('[AI-Moments] Manual run failed:', e); process.exit(1); });
}
