'use strict';
/**
 * AI titles for untitled clips (owner, 2026-10-25: "The AI should automatically title clips that are untitled";
 * migrations/0019_clip_ai_title.sql). A clip keeps the title its maker gave it. One still named by a placeholder
 * ("Untitled Clip", "Clip from stream", …: what the Clip buttons send when nobody types a title) is titled from its AI
 * overview once that exists: OpenVibe.AI's live.stream.titles template (3-6 words, what happens), then Live's rule for
 * public AI titles (a rough one is replaced by the stream's title and the moment). The new title goes to OpenVibe.Media, and each
 * clip is decided once (clip_ai_state.title_status: titled, kept or failed).
 *
 *   isPlaceholder(title, sourceTitles) → true for a title nobody chose
 *   titleClips({ ids })   → how many clips were titled: the given ids, else the newest waiting (BATCH a run, one AI call)
 *   soon(clipId)          after a clip's overview is stored (ai-media-analyze, ai-analysis): title it within seconds,
 *                         so the clip's chat announcement (clip-notify) can carry the name
 *   start()               the sweep every SWEEP_MS for the rest (started from server/index.js's normal boot, so never
 *                         under LIVE_DRILL)
 */
const db = require('../db/database');
const media = require('../media-client');
const { containsCoreSlur } = require('openvibe-sdk/front-page');

const BATCH = 20;          // clips titled per run: live.stream.titles takes at most 20 summaries
const LOOK = 40;           // waiting clips looked at per run (one with a person's title is only marked kept)
const SWEEP_MS = 3 * 60 * 1000;
const PLACEHOLDERS = new Set(['', 'untitled', 'untitled clip', 'clip', 'clip from stream', 'new clip', 'my clip', 'a clip']);

const norm = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.!…]+$/, '');
/** True for a title nobody chose: a Clip button's default, or "Clip: <stream title>" (vods.js defaultClipTitle). */
function isPlaceholder(title, sourceTitles = []) {
    const t = norm(title);
    if (PLACEHOLDERS.has(t)) return true;
    return t.startsWith('clip: ') && ['stream recording', ...sourceTitles.map(norm)].includes(t.slice(6));
}

/** What the template reads about one clip: its overview, a line of what was said, and the stream it came from. */
function summaryOf(state, stream) {
    let said = '';
    try {
        const segs = JSON.parse(state.ai_transcript_json || '[]');
        said = (Array.isArray(segs) ? segs : []).map((s) => String((s && s.text) || '').trim()).filter(Boolean).join(' ');
    } catch { said = ''; }
    const parts = [
        String(state.ai_overview || state.ai_overview_short || '').replace(/\s+/g, ' ').trim().slice(0, 600),
        said ? `Said: "${said.replace(/\s+/g, ' ').slice(0, 220)}"` : '',
        stream && stream.title ? `From the stream "${String(stream.title).replace(/\s+/g, ' ').slice(0, 80)}"${stream.category ? ` (${stream.category})` : ''}.` : '',
    ].filter(Boolean);
    return parts.join(' ').slice(0, 1000);
}

/**
 * The titles a placeholder may name: the stream's, and the video the clip was cut from (a clip of an upload, or of a
 * stream's part, is "Clip: <that video's title>").
 */
async function sourceTitles(clip, stream) {
    const out = [stream && stream.title];
    if (clip.vod_id) {
        try { const v = await media.getVod(clip.vod_id); if (v && v.title) out.push(v.title, String(v.title).replace(/\s*\(part \d+\)\s*$/i, '')); } catch { /* gone */ }
    }
    return out.filter(Boolean);
}

/**
 * Whether the AI may name a clip: nobody chose its title (a placeholder), or it is an auto-clip whose title was a first
 * guess written before the clip existed (a frame caption: "A Person Is Standing In A Living Room, Facing"); the clip's own
 * overview names it better. Each clip is decided once (title_status).
 */
function renamable(clip, sources) {
    return isPlaceholder(clip.title, sources) || !!clip.auto_generated;
}

/**
 * What was said inside a clip's window, for a clip with no overview: the transcript of the video it was cut from (its
 * full pass, else the captions heard live), the lines overlapping the window, and the stream it came from. A clip in a
 * recording's time (time_base 'recording') is read from the part its window starts in.
 */
async function windowSummary(clip, stream, win = null) {
    const srcVodId = clip.vod_id;   // the clip's own VOD (the recording a joined clip was cut from), before part resolution
    // win (the trim dialog's in-clip seconds) reads the requested window instead of the clip's stored one.
    const baseA = win ? (Number(clip.start_time) || 0) + (Number(win.a) || 0) : Number(clip.start_time) || 0;
    const baseB = win ? (Number(clip.start_time) || 0) + (Number(win.b) || 0)
        : Number(clip.end_time) || baseA + (Number(clip.duration_seconds) || 30);
    // Each source VOD part the window touches, with BOTH ends mapped into that part's own clock: a
    // joined recording's window can span parts (and gaps), so every selected part is fetched — mapping
    // only the start through one part admitted speech from outside the trim and missed later parts.
    let parts = [{ vodId: clip.vod_id, a: baseA, b: baseB }];
    if (clip.time_base === 'recording' && clip.vod_id) {
        try {
            const first = await media.getVod(clip.vod_id);
            const rows = (first && first.recording && first.recording.parts) || [];
            const hit = rows
                .filter((x) => baseB * 1000 > Number(x.start_ms) && baseA * 1000 < Number(x.start_ms) + Number(x.duration_ms))
                .map((x) => {
                    const s = Number(x.start_ms) / 1000;
                    return { vodId: x.vod_id, a: Math.max(0, baseA - s), b: Math.min(Number(x.duration_ms) / 1000, baseB - s) };
                })
                .filter((x) => x.b > x.a);
            if (hit.length) parts = hit;
        } catch { /* read as the first part */ }
    }
    let said = '';
    for (const part of parts) {
        if (!part.vodId || said.length >= 400) continue;
        let lines = [];
        try {
            const st = await db.getVodAiState(part.vodId);
            lines = st && st.ai_transcript_json ? JSON.parse(st.ai_transcript_json) : [];
        } catch { lines = []; }
        if (!lines.length) {
            try {
                const history = require('../streaming/stream-history');
                const offset = (await history.vodOffsets([part.vodId])).get(Number(part.vodId)) || 0;
                lines = (await db.getTimelineByVod(part.vodId)).filter((r) => r.kind === 'speech')
                    .map((r) => ({ start: history.vodTime(r.start_sec, offset), end: r.end_sec == null ? null : history.vodTime(r.end_sec, offset), text: r.text }));
            } catch { lines = []; }
        }
        const partSaid = (Array.isArray(lines) ? lines : [])
            .filter((l) => l && String(l.text || '').trim() && Number(l.start) < part.b && (l.end == null ? Number(l.start) + 5 : Number(l.end)) > part.a)
            .map((l) => String(l.text).trim()).join(' ').replace(/\s+/g, ' ');
        if (partSaid) said = `${said ? `${said} ` : ''}${partSaid}`.slice(0, 400);
    }
    // Stream-timeline speech: for a joined recording the speech rows live on the STREAM (in stream
    // seconds), not on a part VOD — read them through the same vod-time mapping descriptions.js uses,
    // and take whichever source actually heard more inside this window.
    let streamSaid = '';
    if (clip.stream_id) {
        try {
            const rows = ((await db.getTimeline(Number(clip.stream_id), { limit: 20000 })) || [])
                .filter((r) => r && r.kind === 'speech' && String(r.text || '').trim());
            if (rows.length) {
                let mapped = rows;
                if (srcVodId) {
                    try {
                        const vod = await media.getVod(srcVodId);
                        if (vod) mapped = await require('../media-proxy/vod-time').inVodTime(vod, rows, 'start_sec', { round: false });
                    } catch { mapped = []; }
                } else if (clip.time_base === 'recording') mapped = [];   // unmappable clock: never guess
                streamSaid = mapped
                    .filter((r) => Number(r.start_sec) < baseB && (r.end_sec == null ? Number(r.start_sec) + 5 : Number(r.end_sec)) > baseA)
                    .map((r) => String(r.text).trim()).join(' ').replace(/\s+/g, ' ').slice(0, 400);
            }
        } catch { streamSaid = ''; }
    }
    const saidBest = streamSaid.length > said.length ? streamSaid : said;
    return [
        saidBest ? `Said in the clip: "${saidBest}"` : 'A short moment with nothing said.',
        stream && stream.title ? `From the stream "${String(stream.title).replace(/\s+/g, ' ').slice(0, 80)}"${stream.category ? ` (${stream.category})` : ''}.` : '',
    ].filter(Boolean).join(' ').slice(0, 1000);
}

let running = false;
async function titleClips({ ids = null } = {}) {
    if (running) return 0;
    const ai = require('./ai-analysis');
    if (!(await ai.isEnabled()) || !(await ai.bulkWithinBudget())) return 0;
    running = true;
    try {
        // A clip waits for its overview; one whose analysis gave up (failed, or nothing heard) is named from what was said in
        // its window of the recording instead (2026-10-27: clips 494-498 kept "Clip: Seattle" for good).
        const READY = "(btrim(COALESCE(ai_overview, '')) <> '' OR transcript_status IN ('failed', 'empty'))";
        const rows = ids && ids.length
            ? await db.all(`SELECT * FROM clip_ai_state WHERE clip_id = ANY(?) AND title_status IS NULL AND ${READY}`, [ids.map(Number)])
            : await db.all(`SELECT * FROM clip_ai_state WHERE title_status IS NULL AND ${READY} ORDER BY clip_id DESC LIMIT ?`, [LOOK]);
        const todo = [];
        for (const state of rows) {
            if (todo.length >= BATCH) break;
            let clip = null;
            try { clip = await media.getClip(state.clip_id); } catch (err) {
                // Gone or not Live's to see: decided. Media away: asked again on the next sweep.
                if (err && err.status >= 400 && err.status < 500) await db.run("UPDATE clip_ai_state SET title_status = 'failed' WHERE clip_id = ?", [state.clip_id]);
                continue;
            }
            if (!clip) continue;
            const stream = clip.stream_id ? await db.getStreamById(clip.stream_id).catch(() => null) : null;
            const sources = await sourceTitles(clip, stream);
            if (!renamable(clip, sources)) { await db.run("UPDATE clip_ai_state SET title_status = 'kept' WHERE clip_id = ?", [state.clip_id]); continue; }
            const summary = String(state.ai_overview || state.ai_overview_short || '').trim()
                ? summaryOf(state, stream)
                : await windowSummary(clip, stream);
            todo.push({ state, clip, stream, sources, summary });
        }
        if (!todo.length) return 0;
        // The prompt is OpenVibe.AI's versioned template live.stream.titles; Live sends one summary per clip.
        const out = await require('./ai-service').structured('live.stream.titles', { summaries: todo.map((t) => t.summary || '(no summary)') },
            { meter: { kind: 'clip_titles', role: 'legacy', ownerUserId: todo[0].clip.user_id } }).catch(() => null);
        const given = new Map((out && Array.isArray(out.titles) ? out.titles : []).map((x) => [Number(x.index), x.title]));
        const { publicTitle } = require('./ai-moments-job');
        let titled = 0;
        for (const [i, t] of todo.entries()) {
            const raw = given.get(i);
            // No answer for it: leave it waiting for the next sweep, unless the whole call failed for good.
            if (raw == null) { if (out) await db.run("UPDATE clip_ai_state SET title_status = 'failed' WHERE clip_id = ?", [t.clip.id]); continue; }
            const vod = { title: t.stream && t.stream.title, username: t.clip.username || (t.stream && t.stream.username) };
            const at = Number(t.clip.start_time) || 0;
            // Swearing is fine in a title (owner, 2026-10-31: only the home page keeps clean, and it skips such an item).
            // A slur the AI wrote by itself gives way to "<stream title> at mm:ss" (an overview's first clause makes a poor
            // title: "The video centers on…").
            let title = String(publicTitle(raw, vod, at, null) || '').slice(0, 80).trim();
            if (title && containsCoreSlur(title)) title = String(publicTitle('', vod, at, null) || '').slice(0, 80).trim();
            // The maker may have named it while the AI was writing: their title wins.
            let fresh = null;
            try { fresh = await media.getClip(t.clip.id); } catch { fresh = null; }
            if (!title || !fresh || fresh.title !== t.clip.title || !renamable(fresh, t.sources)) {
                await db.run('UPDATE clip_ai_state SET title_status = ? WHERE clip_id = ?', [title ? 'kept' : 'failed', t.clip.id]);
                continue;
            }
            try {
                await media.updateClip(t.clip.id, { title });
                await db.run("UPDATE clip_ai_state SET title_status = 'titled' WHERE clip_id = ?", [t.clip.id]);
                titled++;
                // A chat announcement waiting for the name (clip-notify) goes out on its next sweep.
                await require('../media-proxy/clip-notify').bumpClipNotifyNow(t.clip.id);
            } catch (err) { console.warn(`[AI clip titles] clip ${t.clip.id}: ${err && err.message}`); }
        }
        if (titled) console.log(`[AI clip titles] titled ${titled} clip(s)`);
        return titled;
    } finally {
        running = false;
    }
}

function soon(clipId) {
    setTimeout(() => { titleClips({ ids: [clipId] }).catch(() => {}); }, 2000).unref?.();
}

function start() {
    require('../utils/jobs').every('ai-clip-titles', SWEEP_MS, () => titleClips(), { initialDelayMs: 90_000, jitterMs: 20_000 });
}

/** Nearest frame/moment description inside [fromSec, toSec] (stream_memories, stream seconds), '' when
 *  none falls in the window — a far-away frame must never enter the prompt as if it were this clip. */
async function frameDescription(streamId, midSec, fromSec, toSec) {
    if (!streamId || !Number.isFinite(midSec) || !Number.isFinite(fromSec) || !Number.isFinite(toSec)) return '';
    try {
        const rows = await db.getStreamMemoriesInRange(streamId, fromSec, toSec);
        if (!rows || !rows.length) return '';
        const pick = rows.reduce((best, m) => (Math.abs(Number(m.offset_seconds) - midSec) < Math.abs(Number(best.offset_seconds) - midSec) ? m : best));
        return pick && pick.description ? String(pick.description).replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    } catch { return ''; }
}

/** The clip window in stream seconds (for frames/chat): a plain clip's start_time already is stream
 *  time; a recording clip maps through its part's stream offset when Media carries it, else null —
 *  no frame or chat at all rather than unrelated ones. */
async function streamWindow(clip, a, b) {
    const base = Number(clip.start_time) || 0;
    const from = base + (Number(a) || 0), to = base + (Number(b) || 0);
    if (clip.time_base !== 'recording' || !clip.vod_id) return { from, to };
    try {
        const vod = await media.getVod(clip.vod_id);
        const parts = (vod && vod.recording && vod.recording.parts) || [];
        const at = (sec) => parts.find((x) => sec * 1000 >= Number(x.start_ms) && sec * 1000 < Number(x.start_ms) + Number(x.duration_ms));
        const shift = (x) => (Number(x.start_ms) - Number(x.stream_offset_ms)) / 1000;
        // Both ends map through the part each falls in (a window spanning a join or a gap must not
        // read the far end through the near part's offset); an end in a gap clamps to its part's end.
        const pFrom = at(from);
        if (!pFrom || pFrom.stream_offset_ms == null) return null;
        const f = from - shift(pFrom);
        const pTo = at(to);
        let t;
        if (pTo && pTo.stream_offset_ms != null) t = to - shift(pTo);
        else if (pTo) return null;
        else t = (Number(pFrom.start_ms) + Number(pFrom.duration_ms)) / 1000 - shift(pFrom);
        return { from: f, to: Math.max(f, t) };
    } catch { /* unmappable */ }
    return null;
}

/** Chat lines inside the clip window: stream-scoped, visible (Chat excludes deleted), paged back to
 *  the window's UTC wall clock — an older clip's chat is reached by paging, never by the newest page. */
async function chatContext(stream, win) {
    if (!stream || stream.id == null || !win) return '';
    const started = Date.parse(String(stream.started_at || '').replace(' ', 'T') + (String(stream.started_at || '').includes('T') ? '' : 'Z'));
    if (!Number.isFinite(started)) return '';
    try {
        const rows = await require('../chat/chat-reads').streamMessagesInWindow(Number(stream.id), started + win.from * 1000, started + win.to * 1000, 8);
        return (rows || []).map((r) => String(r.message || r.text || r.content || r.body || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean).join(' · ').slice(0, 400);
    } catch { return ''; }
}

/** What the AI is told about one clip window: the stream's title, what is said in it, the nearest
 *  frame description and the chat inside it — each line only when actually known. */
async function buildAssistContext(clip, stream, a, b) {
    const parts = [];
    try {
        const said = await windowSummary(clip, stream, { a, b });
        if (said) parts.push(said);
    } catch { /* a transcript read failing never blocks the assist */ }
    const win = await streamWindow(clip, a, b).catch(() => null);
    const frame = win ? await frameDescription(clip.stream_id, (win.from + win.to) / 2, win.from, win.to) : '';
    if (frame) parts.push(`On screen: ${frame}`);
    const chat = await chatContext(stream, win);
    if (chat) parts.push(`Chat in the clip: ${chat}`);
    return parts.join('\n').slice(0, 1500);
}

/** Who may ask the AI to improve this clip's title: its maker, the channel owner (stream, or lineage
 *  through the VOD parent), the managed slot's owner, or the recorded VOD's owner — the same owners
 *  Save (trim) accepts, resolved by the route. Nobody else. */
function canAssist(userId, clip, stream, owners = {}) {
    if (userId == null || !clip) return false;
    const eq = (v) => v != null && String(v) === String(userId);
    return eq(clip.user_id) || eq(stream && stream.user_id) || eq(owners.lineageOwnerId) || eq(owners.slotOwnerId) || eq(owners.vodOwnerId);
}

const ASSIST_LIMIT = 12;                 // improved titles per person per hour
const ASSIST_WINDOW_MS = 3600_000;
const assistHits = new Map();
function consumeTitleAssist(userId) {
    const key = String(userId);
    const t = Date.now();
    const arr = (assistHits.get(key) || []).filter((x) => t - x < ASSIST_WINDOW_MS);
    if (arr.length >= ASSIST_LIMIT) { assistHits.set(key, arr); return false; }
    arr.push(t);
    assistHits.set(key, arr);
    return true;
}
function resetTitleAssist() { assistHits.clear(); }

/** One dialog click: rewrite the maker's draft (or propose one) from the clip's context through
 *  OpenVibe.AI's live.clip.title template. Returns { title } (unchanged:true when the draft itself was
 *  the safe answer), or null when the AI is resting/unavailable. Throws coded 403/429 errors. */
async function assistTitle({ clip, stream = null, userId, draft = '', a = 0, b = null, owners = {} }) {
    if (!canAssist(userId, clip, stream, owners)) {
        const err = new Error('not your clip to title'); err.status = 403; err.code = 'clip.title_assist_forbidden'; throw err;
    }
    // Live's own AI admission (the same gate every other dispatch honours): AI off or the spend budget
    // spent answers resting, before any quota is burned or any run is dispatched.
    const aiAnalysis = require('./ai-analysis');
    if (!(await aiAnalysis.sharedKeyReady())) return null;
    if (!consumeTitleAssist(userId)) {
        const err = new Error('title assist rate limit'); err.status = 429; err.code = 'clip.title_assist_rate'; throw err;
    }
    const { structured } = require('./ai-service');
    const context = await buildAssistContext(clip, stream, a, b == null ? Number(clip.duration) || 0 : b);
    const out = await structured('live.clip.title', { draft: String(draft || '').slice(0, 200), context },
        { meter: { kind: 'clip_title_assist', role: 'legacy', ownerUserId: userId } });
    let title = out && typeof out.title === 'string'
        ? out.title.replace(/^["'`\s]+/, '').replace(/["'`.\s]+$/, '').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    if (title && containsCoreSlur(title)) title = '';
    if (!title) {
        const fallback = String(draft || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return fallback ? { title: fallback, unchanged: true } : null;
    }
    return { title };
}

module.exports = { isPlaceholder, renamable, sourceTitles, summaryOf, windowSummary, titleClips, soon, start, BATCH, buildAssistContext, canAssist, assistTitle, consumeTitleAssist, resetTitleAssist, ASSIST_LIMIT };
