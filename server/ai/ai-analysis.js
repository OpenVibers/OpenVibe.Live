/**
 * OpenVibe.Live — AI analysis
 *
 * Vision + text analysis used for: paste description/tags, paste text overviews,
 * and periodic live-stream "memories". Every call is a workflow run on OpenVibe.AI
 * (ai-service.js), which holds the provider key, the models and the prompts of the analyses
 * here. Everything is gated by the `ai_enabled` master switch and an optional daily USD budget
 * cap. Token usage + cost are recorded to `ai_usage` for the admin cost breakdown.
 */
const db = require('../db/database');
const { shownCategory } = require('../streaming/category');

async function b(k) { const v = await db.getSetting(k); return v === true || v === 'true' || v === 1 || v === '1'; }
async function num(k, d) { const v = parseFloat(await db.getSetting(k)); return Number.isFinite(v) ? v : d; }

const llm = require('./llm');
const aiService = require('./ai-service');
const frameVis = require('./frame-visibility');
async function isEnabled() { return await llm.isEnabled(); }
async function pasteAnalysisEnabled() { return await isEnabled() && await b('ai_paste_analysis_enabled'); }
async function streamMemoryEnabled() { return await isEnabled() && await b('ai_stream_memory_enabled'); }
// Local whisper.cpp transcription (default on when installed). Independent of the
// LLM being enabled — it's free/local — but we only bother while capturing memories.
async function transcriptionEnabled() {
    const setting = await db.getSetting('ai_transcription_enabled');
    const on = (setting === undefined || setting === null || setting === '') ? true : (setting === true || setting === 'true' || setting === 1 || setting === '1');
    try { return on && require('./transcribe').available(); } catch { return false; }
}
async function captureIntervalSec() { return Math.max(30, await num('ai_stream_capture_interval_sec', 120)); }
async function withinBudget(opts = {}) { return await llm.withinBudget(opts); }
async function bulkWithinBudget() {
    const reserve = typeof llm.BULK_RESERVE === 'number' ? llm.BULK_RESERVE : 0.15;
    return await module.exports.withinBudget({ reserve, pace: true });
}

// The transport lives in ./llm (a run on OpenVibe.AI, uniform metering). Every feature's prompt is an OpenVibe.AI
// template now (roadmap WS-O task 2); this single-prompt call is left for the status probe (testStatus).

/** Core call: one prompt, text back, or null. */
async function _complete({ prompt, image = null, maxTokens = 400, kind, temperature = null, ownerUserId = null, source = null, role = 'legacy', imageMaxWidth = 1280 }) {
    const r = await llm.complete({ role, user: prompt, image, imageMaxWidth, maxTokens, temperature, kind, ownerUserId, source });
    return r && r.text ? r.text : null;
}

/** Is Live's AI usable right now (enabled + within the global budget)? viewers/budget.js asks under this name. */
async function sharedKeyReady() { return await isEnabled() && await withinBudget(); }
/** Background analysis jobs stop at the bulk reserve (85 % of the cap) and the day's pace, leaving room for one-call jobs. */
async function bulkKeyReady() { return await isEnabled() && await bulkWithinBudget(); }

// A caller-supplied capture/analysis guard must be rechecked at the actual model dispatch,
// after every await (budget preflight, image conversion, timeline reads) and fail closed.
async function _guardOk(guard) {
    if (guard == null) return true;
    if (typeof guard !== 'function') return false;
    try { return (await guard()) === true; } catch { return false; }
}
/** The requester's guard as a payer gate (_payer): absent stays absent, anything else fails closed through _guardOk. */
function _gateOf(guard) { return guard == null ? null : () => _guardOk(guard); }

// ── Public analysis functions ──

/** Describe an image paste → { description, tags }. guard: as analyzeStreamFrame's. */
async function analyzeImagePaste(image, title, kind = 'paste_image', { guard = null } = {}) {
    if (!await bulkKeyReady()) return null;
    const img = await aiService.imageInput(image, { toVisionJpeg: llm.toVisionJpeg, maxWidth: 1280 });
    const o = img ? await aiService.structured('live.paste.describe_image', { title: String(title || '').slice(0, 500), image: img }, { meter: { kind, role: 'vision' }, guard: guard || undefined }) : null;
    return o && o.description ? { description: o.description, tags: o.tags || [] } : null;
}

/** Summarize a text paste → { description }. */
async function analyzeTextPaste(content, title) {
    if (!await bulkKeyReady() || !String(content || '').trim()) return null;
    const o = await aiService.structured('live.paste.summarize_text', { title: String(title || '').slice(0, 500), content: String(content || '').slice(0, 200000) }, { meter: { kind: 'paste_text', role: 'legacy' } });
    return o && o.description ? { description: o.description, tags: [] } : null;
}

/**
 * Who pays for a stream-memory run: the site's stream-memory budget (no payer), or a payer such as the AI viewers
 * ({ ownerUserId, source, credentialSubject, guard, look }): on the site's AI it is metered to that owner and source
 * (so their daily cap counts it); with a credentialSubject it runs on that person's own key in OpenVibe.AI (metered 'byo').
 * A payer's guard is its admission (12-21: OpenVibe.AI's per-streamer cap covers only live.viewers.* workflows, so a
 * look's live.stream.* runs are held to the streamer's cap here): it is asked before the run is built and again by
 * ai-service right before the run is sent, and a payer without one is refused. Its look is the one reservation the
 * whole look holds (viewers/budget.js reserveLook, taken by stream-memory-job before the frame grab): each run is sent
 * only while the look has room left for it, with that room as its max_cost_usd and an idempotency key, after its
 * ceiling was written to ai_usage, and tells the look what it is known to have cost once it is over (a paid failure
 * too); a payer without one is refused. `gate`: a further admission for any payer (the stream-memory
 * job's own switch), asked at the same points and BEFORE the payer's guard (12-21, review of #1612 on 93a58326: asked
 * after it, a Pause landing while the switch was read still let the run go out), so the last thing asked before a run
 * is sent is the payer's own fence, which ends on Pause, Stop and Kill read with no await after them.
 */
function _payer(payer, gate = null) {
    const extra = typeof gate === 'function' ? gate : null;
    if (!payer || typeof payer !== 'object') {
        return {
            ready: async () => await bulkKeyReady() && (!extra || await extra()),
            spend: async (fn) => await fn(() => {}, null),
            opts: (kind, role) => ({ meter: { kind, role }, ...(extra ? { guard: extra } : {}) }),
        };
    }
    const own = payer.credentialSubject ? String(payer.credentialSubject) : null;
    const base = typeof payer.guard === 'function' ? payer.guard : async () => false;
    const guard = extra ? async () => await extra() && await base() : base;
    const look = payer.look && typeof payer.look.begin === 'function' ? payer.look : null;
    const meter = (kind, role) => ({ kind, role, ownerUserId: payer.ownerUserId || null, source: payer.source || null, provider: own ? 'byo' : 'openvibe-ai', paidFailures: true });
    return {
        ready: async () => !!look && (own ? aiService.enabled() : await sharedKeyReady()) && await guard(),
        // The look's room for one more run is taken right before it (its ceiling held in ai_usage), and reconciled with
        // what it cost once it is over. fn(onSettled, slot): the run goes out with the slot's key and ceiling (opts).
        spend: async (fn, role = null) => {
            let slot = null;
            try { slot = look ? await look.begin({ role }) : null; } catch { slot = null; }
            if (!slot || typeof slot.settle !== 'function') return null;
            let info = null, run = null;
            try { return await fn((r, settled) => { run = r || null; info = settled || null; }, slot); }
            finally { try { await slot.settle(info || { known: false }, run); } catch { /* the ceiling stays held */ } }
        },
        // 12-22 (review of #1612 on 819923ce): every run sent for a look carries its idempotency key and its ceiling
        // (max_cost_usd); a held run's cost goes on its held row (meter.held), never on a second one.
        opts: (kind, role, slot = null) => ({
            meter: { ...meter(kind, role), ...(slot && slot.holdId != null ? { held: true } : {}) },
            credentialSubject: own, attribution: aiService.ownerRef(payer.ownerUserId), guard,
            ...(slot && slot.key ? { idempotencyKey: slot.key } : {}),
            ...(slot && slot.maxCostUsd != null ? { maxCostUsd: slot.maxCostUsd } : {}),
        }),
    };
}

/**
 * Analyze a live-stream frame → { description, tags }. `payer`, `guard`: see _payer (default: the site's stream memory).
 * guard is the requester's check (stream-memory-job's 'see'), awaited by the run right before its request leaves, after
 * the frame's conversion and the service token: a frame withdrawn while it was converted never reaches OpenVibe.AI.
 */
async function analyzeStreamFrame(image, payer = null, { includeSceneTags = false, guard = null } = {}) {
    // One vision run does three jobs: the memory description, the tags, and a screenshot-worthiness
    // verdict + caption (so live pastes need no extra call).
    // The requester's guard rides as the payer's gate, failing closed (a throw or a non-function guard refuses).
    const pay = _payer(payer, _gateOf(guard));
    if (!await pay.ready()) return null;
    const img = await aiService.imageInput(image, { toVisionJpeg: llm.toVisionJpeg, maxWidth: 768 });
    if (!img) return null;
    // Recheck budget/permission at the actual model handoff: image conversion awaited, and the
    // service call itself rechecks guard after resolving its token.
    if (!await pay.ready()) return null;
    const o = await pay.spend((settled, slot) => aiService.structured('live.stream.describe_frame', { image: img }, { ...pay.opts('stream_memory', 'vision', slot), onSettled: settled }), 'vision');
    if (!await _guardOk(guard)) return null;
    if (!o || !o.description) return null;
    const result = { description: o.description, tags: o.tags || [], worthy: o.worthy === true, title: o.worthy === true ? String(o.title || '').slice(0, 80) : '' };
    if (includeSceneTags) {
        // The legacy workflow tags are clipped and sometimes inferred from malformed model output.
        // Only an explicitly validated complete set is scene evidence. Older, malformed or
        // truncated output is unknown, even if it carries an empty/partial array.
        const raw = o.scene_tags;
        result.sceneTags = o.scene_tags_status === 'valid' && Array.isArray(raw) && raw.every(tag => typeof tag === 'string')
            ? require('./viewers/scene-moments').normalizeTags(raw) : null;
    }
    return result;
}

/** Fixed category taxonomy the AI picks from (matches the go-live selector). */
const CATEGORIES = ['outdoors', 'travel', 'building', 'music', 'gaming', 'robot', 'desktop', 'irl', 'other'];
function normalizeCategory(c) { const t = String(c || '').toLowerCase().trim(); if (!t) return null; if (CATEGORIES.includes(t)) return t; const map = { 'just chatting': 'irl', chatting: 'irl', talk: 'irl', coding: 'desktop', programming: 'desktop', software: 'desktop', tech: 'desktop', art: 'building', craft: 'building', diy: 'building', cooking: 'irl', hiking: 'outdoors', driving: 'travel', 'road trip': 'travel', robotics: 'robot', game: 'gaming', games: 'gaming', dj: 'music' }; return map[t] || null; }

/** Condense a stream's memories into a one-line "AI Overview" for the home card. payer, guard: as analyzeStreamFrame's. */
async function summarizeStreamMemories(memories, streamId = null, payer = null, { guard = null } = {}) {
    // Use observations from across the whole session (capped for token budget) so the
    // overview reflects the entire stream since it started, not just the latest frame.
    const observations = (memories || []).slice(-80).map(m => String(m.description || '').slice(0, 1000)).filter(Boolean);
    const pay = _payer(payer, _gateOf(guard));
    if (!observations.length || !await pay.ready()) return null;
    // The audio timeline, when one exists, goes along with its timestamps: what was SAID and what
    // was HEARD, both anchored in time.
    const input = { observations };
    if (streamId) {
        try {
            input.speech = (await db.getTimeline(streamId, { kind: 'speech', limit: 400 }) || []).slice(-200).map(r => ({ start_sec: Number(r.start_sec) || 0, text: String(r.text || '').slice(0, 2000) }));
            if (!await _guardOk(guard)) return null;
            // Tagged sounds above their bar only, by tag (sound-captions.evidence): the long tail is mostly wrong.
            input.sounds = require('./sound-captions').evidence((await db.getTimeline(streamId, { kind: 'sound', limit: 120 }) || []).slice(-60)
                .map(r => ({ start_sec: Number(r.start_sec) || 0, label: String(r.label || '').slice(0, 120), confidence: Number(r.confidence || 0) })));
        } catch { /* timeline optional */ }
    }
    if (!await pay.ready()) return null;
    // The same run also classifies the stream: the category is inferred from what is actually on
    // screen / said, never from the streamer's go-live selector. The service rechecks guard at
    // the actual network handoff (after token resolution, before POST and 401 retry).
    const o = await pay.spend((settled, slot) => aiService.structured('live.stream.summarize', input, { target: streamId ? { service: 'live', type: 'stream', id: String(streamId) } : undefined, ...pay.opts('stream_memory', 'legacy', slot), onSettled: settled }), 'legacy');
    if (!await _guardOk(guard)) return null;
    return o && o.overview ? { overview: o.overview, category: normalizeCategory(o.category), tags: Array.isArray(o.tags) ? o.tags.map(String).slice(0, 6) : [] } : null;
}

/**
 * Build (and store) an AI overview of a streamer, aggregating signals across all
 * their streams (memories), VODs, and pastes. Returns the overview text or null.
 */
async function generateStreamerOverview(userId) {
    if (!await bulkKeyReady()) return null;
    const user = await db.getUserById(userId);
    if (!user) return null;
    const channel = (typeof db.getChannelByUserId === 'function') ? await db.getChannelByUserId(userId) : null;

    // Everybody reads this overview, so it is written from what everybody may watch. Media silent: not now, the job comes back.
    const shown = await require('../media-proxy/hidden-streams').forUser(userId);
    if (!shown.complete) return null;
    const memories = (db.getStreamMemoriesByUser ? await db.getStreamMemoriesByUser(userId, 60, { without: shown.hidden }) : []) || [];
    const memLines = memories.slice(0, 40).map(m => String(m.description || '').slice(0, 1000)).filter(Boolean);

    // VODs from OpenVibe.Media (public ones) and pastes from OpenVibe.Community, both through media-proxy/lookups.js.
    // Pastes too only as everybody may read them: public ones, and no AI note of a hidden stream or of a recording that is
    // not public now (the staff's AI explorer reads every paste; this overview is shown to everybody).
    const lookups = require('../media-proxy/lookups');
    // A lookup that did not answer reads as nothing from it (as on main), and is remembered: see the clearing below.
    // Community lists them by page: a page not read leaves `pasteState.partial`, and then "nothing public" is not known.
    const pasteState = {};
    const [vodsRead, pastesRead] = await Promise.all([lookups.userVods(userId, { limit: 20, orNull: true }), lookups.publicPastesForAi(user, 25, { unchecked: pasteState })]);
    const vods = vodsRead || [], pastes = pastesRead || [];
    const fromVods = pastes.filter(p => p.ai_summary && p.vod_id).map(p => p.vod_id);
    const unknownVods = new Set();
    const openVods = fromVods.length ? await require('../media-proxy/recording-shown').vodsShown(fromVods, { unknown: unknownVods }) : new Set();
    const summarized = pastes.filter(p => p.ai_summary && !(p.stream_id && shown.hidden.has(p.stream_id)) && !(p.vod_id && !openVods.has(p.vod_id))).slice(0, 25);

    // Nothing public to write from: the row is emptied and stamped, or this streamer stays due and is taken first on every tick.
    // Only when every source answered: a Community or Media timeout is not "nothing public", and the saved overview stays
    // (2026-12-23 review: a timeout emptied the overview of a streamer whose only public source was a paste).
    if (!memLines.length && !vods.length && !summarized.length) {
        let allAnswered = vodsRead !== null && pastesRead !== null && !unknownVods.size && !pasteState.partial;
        // Read over several pages, the list may have moved under the reads with the total unchanged (a delete and an older
        // paste made public: one is skipped). Cleared only when a second read finds the very same pastes (review of a8f6c8c1, point 3).
        if (shown.hidden.size && allAnswered && pasteState.pages > 1) {
            const again = {};
            const reread = await lookups.publicPastesForAi(user, 25, { unchecked: again });
            allAnswered = reread !== null && !again.partial && lookups.sameRead(pasteState, again);
        }
        if (shown.hidden.size && allAnswered) await db.clearStreamerOverview(userId, shown.hidden).catch((e) => console.warn('[AI] overview clear failed:', e.message));
        return null;
    }

    const o = await aiService.structured('live.streamer.overview', {
        streamer: { username: String(user.username), display_name: String(user.display_name || user.username), bio: String(channel?.bio || user.bio || '').slice(0, 2000), category: shownCategory(channel).category || undefined, category_inferred: shownCategory(channel).inferred },
        memories: memLines,
        vods: vods.map(v => ({ title: String(v.title || 'Untitled VOD').slice(0, 300), category: shownCategory(v).category || undefined })),
        pastes: summarized.map(p => ({ title: String(p.title || 'paste').slice(0, 300), summary: String(p.ai_summary).slice(0, 600) })),
    }, {
        target: { service: 'live', type: 'user', id: String(userId) }, meter: { kind: 'streamer_overview', role: 'legacy' },
        // Refused by the hard floor: the job waits a day instead of resending the same input every tick.
        onRefused: async (rule) => {
            console.warn(`[AI] streamer overview for user ${userId} refused by the floor's ${rule} line: retried in a day`);
            await db.markStreamerOverviewRefused(userId, rule);
        },
    });
    // An answer whose overview is itself the JSON (12-12: stored and shown as {"line":…,"overview":…}) gives its prose.
    const unwrapped = db.aiTextFromJson ? db.aiTextFromJson(o && o.overview) : { text: o && o.overview, line: null };
    const text = unwrapped.text;
    if (!text) return null;
    const overview = String(text).slice(0, 4000);
    if (o && typeof o.line !== 'string' && unwrapped.line) o.line = unwrapped.line;
    try {
        await db.upsertStreamerOverview(userId, {
            overview,
            // The card's own line (OpenVibe.AI #466); kept only when it passes channel-line.js humanLine.
            line: o && typeof o.line === 'string' ? o.line.slice(0, 140) : null,
            model: 'openvibe-ai',
            sources: JSON.stringify({ memories: memories.length, vods: vods.length, pastes: summarized.length, public_pastes: true, without: [...shown.hidden] }),
        });
    } catch (e) { console.warn('[AI] overview store failed:', e.message); }
    return overview;
}

// Resolve an ffmpeg-consumable source for a vod/clip row: a still-present legacy
// local file, else the OpenVibe.Media playback URL (ffmpeg range-reads it over HTTP).
async function _mediaSource(row, kind = 'vod') {
    if (row && row.file_path) { try { if (require('fs').existsSync(row.file_path)) return row.file_path; } catch { /* */ } }
    try {
        const media = require('../media-client');
        const id = row && row.id;
        if (!id) return null;
        // A signed URL reads the recording whatever its visibility: a private VOD is transcribed too (by OpenVibe.AI,
        // which holds no key) and its frames captured. Six hours covers a long transcript pass, window by window.
        try {
            const signed = await media.signedMediaUrl(kind, id, 6 * 3600);
            if (signed && signed.url) return signed.url;
        } catch { /* fall back to the public URL */ }
        const meta = kind === 'clip' ? await media.getClip(id) : await media.getVod(id);
        if (meta && meta.playback_url) return media.publicUrl(meta.playback_url);
        return kind === 'clip' ? media.clipUrl(id) : media.vodPlaybackUrl(id);
    } catch { /* */ }
    return null;
}

/**
 * Generate + store a VOD's AI overview. Prefers existing stream memories; otherwise
 * extracts a spread of frames + sampled audio from the VOD file itself (creating
 * memories) so pre-existing VODs get real overviews.
 */
const _overviewInFlight = new Set();
async function generateVodOverview(vod) {
    if (!vod) return null;
    if (require('./ai-media-analyze').enabled()) return require('./ai-media-analyze').analyze('vod', vod);
    if (!await isEnabled() || !await bulkWithinBudget()) return null;
    // Media cannot say now who may watch it: no picture of it goes, and the pass waits for the next look (frame-visibility.js).
    if (await frameVis.itemNow('vod', vod.id) === 'unknown') return null;
    // Guard against the on-finalize trigger and the backfill poller processing the same
    // VOD at once (that would double-extract frames + duplicate timeline memories).
    if (_overviewInFlight.has(vod.id)) return null;
    _overviewInFlight.add(vod.id);
    try {
        return await _generateVodOverviewInner(vod);
    } finally {
        _overviewInFlight.delete(vod.id);
    }
}
async function _generateVodOverviewInner(vod) {
    const ma = require('./media-analysis');

    // Ensure the timeline BRACKETS the VOD: a memory at the very start, right before the
    // end, and (for >5min) the middle — extracting only the anchors not already covered
    // by live-captured memories. This runs even when the VOD already has live memories,
    // so start/end coverage is guaranteed without re-analyzing the whole thing.
    if (vod.stream_id) {
        try { await ensureVodTimeline(vod); } catch { /* */ }
    }

    const existing = vod.stream_id ? (await db.getStreamMemories(vod.stream_id) || []) : [];
    if (existing.length >= 2) {
        // `stream` never existed in this scope — the parameter is `vod` — so this threw
        // ReferenceError for every stream-backed VOD with >=2 memories, i.e. the common
        // case. generateVodOverview() rejected, the VOD was never marked done, and the
        // backfill logged "[AI backfill] vod: stream is not defined" once a minute
        // forever. That is why ai_overview was null on every recent VOD.
        // summarizeStreamMemories answers { overview, category, tags } (the same run classifies the stream). Storing that
        // object threw inside setVodAiOverview (text.trim), the catch hid it, and the backfill asked again every minute
        // for the same newest VOD: no stream-backed VOD got an overview, and the queue never moved (11-18: 481 waiting,
        // about 1,100 cached live.stream.summarize runs a day). Store its text; a save that fails says so.
        const summary = await summarizeStreamMemories(existing, vod.stream_id || null);
        const text = summary && (typeof summary === 'string' ? summary : summary.overview);
        if (text && String(text).trim()) {
            try { await db.setVodAiOverview(vod.id, String(text)); } catch (e) { console.warn(`[AI backfill] vod ${vod.id} overview not saved: ${e.message}`); }
            return String(text);
        }
        // AI off or over today's bulk budget: wait (the media pass below would mark it done with nothing to say).
        if (!await bulkKeyReady()) return null;
        // No summary from its memories (the model said nothing, or none answered): the media itself is analysed below,
        // which always marks the VOD done, so one VOD never holds the queue.
    }
    // No stream_id (or still sparse) — analyze the media directly (smart frame selection).
    const src = await _mediaSource(vod);
    if (!src) { try { await db.setVodAiOverview(vod.id, ' '); } catch { /* */ } return null; } // unprocessable — mark done
    const r = await ma.analyzeMedia(src, {
        streamId: vod.stream_id || null, userId: vod.user_id || null,
        storeMemories: !!vod.stream_id, offsetBase: 0, audioOnly: !!vod.audio_only,
        ref: { kind: 'vod', id: vod.id, userId: vod.user_id || null },
    });
    if (r && r.withheld === 'unknown') return null;   // its visibility went unreadable on the way: asked again, not marked done
    const overview = r && r.overview ? r.overview : ' '; // ' ' = tried, nothing to say
    try { await db.setVodAiOverview(vod.id, overview); } catch { /* */ }
    // Persist the whisper transcript (+ timestamped segments) for the VOD page, and mark
    // the transcript job done so the transcript poller doesn't re-run whisper on this VOD.
    try {
        const t = r ? r.transcript : '';
        if (t && t.trim()) { await db.setVodTranscript(vod.id, t, r ? r.segments : null); await db.setVodTranscriptStatus(vod.id, 'done'); }
    } catch { /* */ }
    return r ? r.overview : null;
}

/**
 * Guarantee timeline coverage for a stream-backed VOD: analyze frames at the required
 * anchors (start / end / mid>5min) that aren't already covered, plus a few active-moment
 * frames if the VOD is sparse — cost-scaled by length. Stores the results as memories.
 */
async function ensureVodTimeline(vod) {
    if (!vod || !vod.stream_id) return;
    if (vod.audio_only) return;   // no frames to anchor (Media#240/R4); the transcript pass carries the moments
    if (require('./ai-media-analyze').enabled()) return;
    if (!await isEnabled() || !await bulkWithinBudget()) return;
    // Its anchors are pictures only: none is taken from a recording that is not everybody's now (frame-visibility.js).
    const see = () => frameVis.itemNow('vod', vod.id);
    if (await see() !== 'public') return;
    const ma = require('./media-analysis');
    const src = await _mediaSource(vod);
    if (!src) return;
    const duration = await ma.probeDuration(src);
    if (!duration || duration < 2) return;
    const existingOffsets = (await db.getStreamMemories(vod.stream_id) || []).map((m) => m.offset_seconds);
    const times = await ma.pickFrameTimes(src, duration, { existingOffsets });
    if (!times.length) return;
    await ma.captureFrameMemories(src, times, { streamId: vod.stream_id, userId: vod.user_id, offsetBase: 0, store: true, see });
}

// Transcription retries: a transient failure (killed by a restart, ffmpeg/whisper
// error, unreadable source) is retried up to this many times before giving up. Only a
// clean run that finds no speech (r.ok && !r.text) marks a VOD terminally silent.
// Retries are now time-spaced (see _txBackoffMin) so the ladder covers hours, not minutes,
// and boot resets any 'failed' rows so nothing is stuck permanently.
const MAX_TX_ATTEMPTS = 8;
// Exponential-ish backoff (minutes) before the Nth retry attempt. Clamped to the last
// value for higher N. Spaces retries so a transient issue has time to clear and a
// persistently-bad source doesn't exhaust its attempts in one poll storm.
const TX_BACKOFF_MIN = [1, 3, 10, 30, 90, 240, 360];
function _txBackoffMin(attempt) { return TX_BACKOFF_MIN[Math.min(attempt, TX_BACKOFF_MIN.length) - 1] || 360; }
// Serialize ALL transcription so the finalize-trigger and the backfill poller can never
// run two whisper passes at once (they'd starve each other + the live encoders).
let _txChain = Promise.resolve();
function _txRun(fn) {
    const p = _txChain.then(fn, fn);
    _txChain = p.catch(() => {});
    return p;
}
// Drop whisper to low-power (fewer threads) whenever any stream is live, so VOD
// transcription keeps progressing without starving the live encoders — applied on
// EVERY transcription path (backfill poller + the on-finalize trigger).
async function _applyTxLowPower() {
    try {
        const anyLive = ((db.getLiveStreams && await db.getLiveStreams()) || []).length > 0;
        require('./transcribe').setLowPower(anyLive);
    } catch { /* */ }
}

/**
 * Transcript-only pass for a VOD — FREE local whisper (no vision, no API/budget).
 * Uses transcript_status for real job-state: on failure it retries (bounded), and only
 * a clean silent run is marked terminal — so an interrupted run is never lost.
 */
async function generateVodTranscript(vod) {
    if (require('./ai-media-analyze').enabled()) return require('./ai-media-analyze').analyze('vod', vod);
    if (!vod || !await transcriptionEnabled()) return null;
    return _txRun(async () => {
        await _applyTxLowPower();
        const src = await _mediaSource(vod);
        if (!src) {
            const n = await db.bumpVodTranscriptAttempt(vod.id);
            await db.setVodTranscriptStatus(vod.id, n >= MAX_TX_ATTEMPTS ? 'failed' : 'retry', 'no media source', _txBackoffMin(n));
            return null;
        }
        await db.setVodTranscriptStatus(vod.id, 'processing');
        let r = { text: '', segments: [], ok: false, error: 'unknown' };
        try {
            // Continue from the last finished 5-minute window (persisted per window), so
            // the frequent deploy restarts no longer discard an hour of decoding.
            const prog = db.getVodTranscriptProgress ? await db.getVodTranscriptProgress(vod.id) : { progressSec: 0, segments: [] };
            r = await require('./media-analysis').transcribeOnly(src, {
                userId: vod.user_id || null,
                ref: { kind: 'vod', id: vod.id, userId: vod.user_id || null },
                resumeFromSec: prog.progressSec,
                priorSegments: prog.segments,
                onWindow: async (sec, segs) => await db.saveVodTranscriptProgress(vod.id, sec, segs),
            });
        } catch (e) { r = { text: '', segments: [], ok: false, error: e.message }; }
        if (r.partial) {                                         // stopped at a window AI could not do yet
            const n = await db.bumpVodTranscriptAttempt(vod.id);
            if (n >= MAX_TX_ATTEMPTS && r.text) {               // the last attempt: keep what came before the gap
                try { await db.setVodTranscript(vod.id, r.text, r.segments || []); } catch { /* */ }
                await db.setVodTranscriptStatus(vod.id, 'done', `transcribed up to ${Math.round((r.stoppedAtSec || 0) / 60)} min: ${r.error}`);
            } else {                                             // retry later from that window (progress is saved)
                await db.setVodTranscriptStatus(vod.id, n >= MAX_TX_ATTEMPTS ? 'failed' : 'retry', r.error || 'transcription stopped', _txBackoffMin(n));
            }
        } else if (r.text) {                                     // got speech → store it (+segments)
            try { await db.setVodTranscript(vod.id, r.text, r.segments || []); } catch { /* */ }
            await db.setVodTranscriptStatus(vod.id, 'done');
        } else if (r.ok) {                                       // ran clean, genuinely no speech → terminal
            try { await db.setVodTranscript(vod.id, ' ', []); } catch { /* */ }
            await db.setVodTranscriptStatus(vod.id, 'empty', r.noAudio ? 'no audio stream' : null);
        } else {                                                 // failure → retry (bounded + backoff), never poison
            const n = await db.bumpVodTranscriptAttempt(vod.id);
            await db.setVodTranscriptStatus(vod.id, n >= MAX_TX_ATTEMPTS ? 'failed' : 'retry', r.error || 'transcription failed', _txBackoffMin(n));
        }
        return r.text;
    });
}

/** Transcript-only pass for a clip — FREE local whisper (see generateVodTranscript). */
async function generateClipTranscript(clip) {
    if (require('./ai-media-analyze').enabled()) return require('./ai-media-analyze').analyze('clip', clip);
    if (!clip || !await transcriptionEnabled()) return null;
    return _txRun(async () => {
        await _applyTxLowPower();
        const src = await _mediaSource(clip, 'clip');
        if (!src) {
            const n = await db.bumpClipTranscriptAttempt(clip.id);
            await db.setClipTranscriptStatus(clip.id, n >= MAX_TX_ATTEMPTS ? 'failed' : 'retry', 'no media source', _txBackoffMin(n));
            return null;
        }
        await db.setClipTranscriptStatus(clip.id, 'processing');
        let r = { text: '', segments: [], ok: false, error: 'unknown' };
        try { r = await require('./media-analysis').transcribeOnly(src, { userId: clip.user_id || null, ref: { kind: 'clip', id: clip.id, userId: clip.user_id || null } }); } catch (e) { r = { text: '', segments: [], ok: false, error: e.message }; }
        if (r.text) {
            try { await db.setClipTranscript(clip.id, r.text, r.segments || []); } catch { /* */ }
            await db.setClipTranscriptStatus(clip.id, 'done');
        } else if (r.ok) {
            try { await db.setClipTranscript(clip.id, ' ', []); } catch { /* */ }
            await db.setClipTranscriptStatus(clip.id, 'empty', r.noAudio ? 'no audio stream' : null);
        } else {
            const n = await db.bumpClipTranscriptAttempt(clip.id);
            await db.setClipTranscriptStatus(clip.id, n >= MAX_TX_ATTEMPTS ? 'failed' : 'retry', r.error || 'transcription failed', _txBackoffMin(n));
        }
        return r.text;
    });
}

/**
 * Generate + store a clip's AI overview from a spread of frames + a whisper
 * transcript of the clip's audio (combined). Stores memories at the clip's position
 * in the source stream.
 */
async function generateClipOverview(clip) {
    if (!clip) return null;
    if (require('./ai-media-analyze').enabled()) return require('./ai-media-analyze').analyze('clip', clip);
    if (!await isEnabled() || !await bulkWithinBudget()) return null;
    if (await frameVis.itemNow('clip', clip.id) === 'unknown') return null;   // as generateVodOverview: asked again
    const src = await _mediaSource(clip, 'clip');
    if (!src) { try { await db.setClipAiOverview(clip.id, { overview: ' ', transcript: null }); } catch { /* */ } return null; }
    const r = await require('./media-analysis').analyzeMedia(src, {
        streamId: clip.stream_id || null, userId: clip.user_id || null,
        numFrames: 3, storeMemories: !!clip.stream_id, offsetBase: clip.start_time || 0,
        audioOnly: !!clip.audio_only, ref: { kind: 'clip', id: clip.id, userId: clip.user_id || null },
    });
    if (r && r.withheld === 'unknown') return null;
    const overview = (r && r.overview) ? r.overview : ' ';
    const transcript = r ? r.transcript : '';
    const speech = clipOverviewSpeech(r);
    try { await db.setClipAiOverview(clip.id, { overview, transcript: transcript || null, segments: speech.segments }); } catch { /* */ }
    await require('./explicit').guardAutoClip(clip, overview);
    require('./clip-title').soon(clip.id);
    try { if (speech.status) await db.setClipTranscriptStatus(clip.id, speech.status); } catch { /* */ }
    return { overview: r ? r.overview : null, transcript };
}

/**
 * What a clip's overview pass records about speech. It already ran speech-to-text, so when that heard the clip its
 * segments are stored and the status settled (done, or empty for no speech), and the transcript poller leaves the clip
 * alone. When speech-to-text failed nothing is stored: segments null keeps ai_transcript_json NULL (never attempted),
 * the poller's retrying path takes the clip. Storing [] there took 172 clips out of the queue for good (2026-10-23:
 * AI could not read Media's virtual clips, and each was left `pending` or `retry` with an empty transcript).
 */
function clipOverviewSpeech(r) {
    if (!r || !r.transcriptOk) return { segments: null, status: null };
    return { segments: r.segments || [], status: String(r.transcript || '').trim() ? 'done' : 'empty' };
}

/** Report AI config + optionally probe OpenVibe.AI with a one-word run. */
async function testStatus({ probe = true } = {}) {
    const cfg = {
        enabled: await isEnabled(),
        service: aiService.enabled() ? 'openvibe-ai' : 'off',
        paste_analysis: await pasteAnalysisEnabled(),
        stream_memory: await streamMemoryEnabled(),
        budget_cap_usd_per_day: await num('ai_max_cost_usd_per_day', 0),
        within_budget: await withinBudget(),
        budget: await llm.budgetToday(),
    };
    try { cfg.cost_today = await db.getAiCostToday(); } catch { cfg.cost_today = null; }
    if (!cfg.enabled) return { ...cfg, ok: false, error: aiService.enabled() ? 'AI is disabled (ai_enabled=false)' : 'AI is off (AI_SERVICE=off)' };
    if (!probe) return { ...cfg, ok: true, probed: false };
    const started = Date.now();
    const reply = await _complete({ prompt: 'Reply with exactly: OK', maxTokens: 8, kind: 'status_check' });
    return { ...cfg, ok: !!reply, probed: true, reply: reply || null, latency_ms: Date.now() - started, error: reply ? null : 'OpenVibe.AI returned no answer (over budget, or the service or its provider is down)' };
}

module.exports = {
    CATEGORIES, normalizeCategory,
    isEnabled, withinBudget, bulkWithinBudget, pasteAnalysisEnabled, streamMemoryEnabled, transcriptionEnabled, captureIntervalSec,
    analyzeImagePaste, analyzeTextPaste, analyzeStreamFrame, summarizeStreamMemories,
    generateStreamerOverview, generateVodOverview, generateClipOverview, ensureVodTimeline,
    generateVodTranscript, generateClipTranscript, clipOverviewSpeech, testStatus,
    sharedKeyReady,
    complete: llm.complete, llm,
};
