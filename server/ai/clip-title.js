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

/** Resolve the requested clip time into half-open windows on its playable VOD parts. */
async function clipWindow(clip, stream, win, mayReadVod) {
    const start = Number(clip.start_time) || 0;
    // A requested window never reaches outside the clip itself: its own extent (end - start, and its
    // duration when Media knows one), the smaller when both are known, nothing when neither is.
    const extent = Math.min(...[Number(clip.end_time) - start, Number(clip.duration_seconds ?? clip.duration)]
        .filter((n) => Number.isFinite(n) && n > 0));
    const inClip = (v) => Math.min(Math.max(0, Number(v) || 0), Number.isFinite(extent) ? extent : 0);
    const a = win ? start + inClip(win.a) : start;
    const b = win ? start + inClip(win.b)
        : Number(clip.end_time) || a + (Number(clip.duration_seconds ?? clip.duration) || 30);
    const slices = [];
    const middle = (a + b) / 2;
    if (!(b > a)) return { stream, slices, middle };

    const vod = clip.vod_id ? await media.getVod(clip.vod_id).catch(() => null) : null;
    // Renaming the clip doesn't itself grant access to a now-private source.
    if (clip.vod_id && mayReadVod && (!vod || !await Promise.resolve().then(() => mayReadVod(vod)).catch(() => false))) {
        return { stream: null, slices, middle, unavailable: true };
    }
    if (!stream && clip.stream_id) stream = await db.getStreamById(clip.stream_id).catch(() => null);
    if (!stream && vod?.stream_id) stream = await db.getStreamById(vod.stream_id).catch(() => null);
    if (stream?.id && vod?.stream_id && Number(stream.id) !== Number(vod.stream_id)) return { stream: null, slices, middle, unavailable: true };

    const num = (n) => n != null && String(n).trim() !== '' && Number.isFinite(Number(n)) ? Number(n) : null;
    const add = (vodId, start, duration, offset = null, firstCue = offset) => {
        if (!(duration > 0) || start == null || start < 0) return;
        const from = Math.max(0, a - start);
        const to = Math.min(duration, b - start);
        if (to > from) slices.push({ vodId, start, duration, from, to, offset: offset != null && offset >= 0 ? offset : null, firstCue });
    };
    const joined = clip.time_base === 'recording';
    const rec = vod?.recording;
    const sibling = Array.isArray(rec?.parts) ? rec.parts.find((p) => Number(p.vod_id) === Number(clip.vod_id)) : null;
    if (joined && rec && Number(rec.vod_id) === Number(clip.vod_id) && rec.parts?.length) {
        const parts = await require('../streaming/recordings').presentParts(rec).catch(() => []);
        // Inspect even the parts before the trim. A cue may carry into the trim only through
        // parts continuous on both clocks, never across an omitted part or a real stream gap.
        const ms = (seconds) => Math.round(seconds * 1000);
        let previous = null;
        for (const p of [...parts].sort((x, y) => x.start_sec - y.start_sec)) {
            const start = num(p.start_sec), duration = num(p.duration_sec), offset = num(p.stream_offset_sec);
            if (start == null || start < 0 || !(duration > 0) || offset == null || offset < 0) {
                add(p.vod_id, start, duration, offset);
                previous = null;
                continue;
            }
            const contiguous = previous && !(Number(p.gap_before_sec) > 0) &&
                ms(start) === previous.end && ms(offset) === previous.streamEnd;
            const firstCue = contiguous ? previous.firstCue : offset;
            add(p.vod_id, start, duration, offset, firstCue);
            previous = { end: ms(start + duration), streamEnd: ms(offset + duration), firstCue };
        }
    } else if (clip.vod_id && (!joined || sibling)) {
        const part = await require('../streaming/stream-history').partForVod(clip.vod_id).catch(() => null);
        const sameStream = part && stream?.id && Number(part.stream_id) === Number(stream.id);
        const recordedOffset = num(sibling?.stream_offset_ms);
        const offset = recordedOffset == null ? sameStream ? num(part.at) : null : recordedOffset / 1000;
        const partEnd = sameStream ? num(part.end) : null;
        const bounds = [num(vod?.part_duration_seconds ?? vod?.duration_seconds ?? vod?.duration),
            num(sibling?.duration_ms) == null ? null : num(sibling.duration_ms) / 1000,
            partEnd == null || offset == null ? null : partEnd - offset].filter((n) => n != null && n > 0);
        const duration = Math.min(...bounds);
        // An old clip's stored part-local bounds still let it use that part's
        // transcript; don't assume a stream clock without a finite playable bound.
        add(clip.vod_id, 0, duration, Number.isFinite(duration) ? offset : null);
    } else if (!clip.vod_id && !joined && stream) {
        add(null, 0, Infinity, 0);
    }
    return { stream, slices: slices.sort((x, y) => x.start - y.start), middle };
}

async function windowSummary(clip, stream, win = null, view = null) {
    const { stream: source, slices } = view || await clipWindow(clip, stream, win);
    const cues = [];
    const addCues = (rows, part, offset, earliest) => {
        if (!Array.isArray(rows)) return 0;
        const before = cues.length;
        for (const row of rows) {
            if (!row || row.start == null) continue;
            const start = Number(row.start) - offset;
            const end = row.end == null ? start + 5 : Number(row.end) - offset;
            const text = String(row.text || '').replace(/\s+/g, ' ').trim();
            if (!text || !Number.isFinite(start) || !Number.isFinite(end) ||
                start < earliest || start >= part.to || Math.min(end, part.duration) <= Math.max(start, part.from)) continue;
            cues.push({ start: part.start + start, end: part.start + end, text });
        }
        return cues.length - before;
    };
    for (const p of slices) {
        if (p.vodId) {
            try {
                const state = await db.getVodAiState(p.vodId);
                const rows = state?.ai_transcript_json ? JSON.parse(state.ai_transcript_json) : [];
                // Prefer this part's own transcript, but only if it actually covers this trim.
                if (addCues(rows, p, 0, 0)) continue;
            } catch { /* use Live's speech for this part */ }
        }
        if (p.offset == null || (!source?.id && !p.vodId)) continue;
        try {
            // Stamped VOD rows and late, unstamped live rows are in the same stream timeline.
            // Read only overlapping cues whose start belongs to this continuous recorded span.
            const rows = await db.getTimelineSpeechInWindow({
                streamId: source?.id, vodId: p.vodId, from: p.offset + p.from, to: p.offset + p.to, firstCue: p.firstCue,
            });
            addCues(rows?.map((r) => ({ start: r.start_sec, end: r.end_sec, text: r.text })), p, p.offset, p.firstCue - p.offset);
        } catch { /* speech is optional */ }
    }
    const seen = new Map();
    let said = '';
    for (const cue of cues.sort((a, b) => a.start - b.start)) {
        // A single cue spanning a join can be returned for both slices (or be in the VOD transcript).
        // Preserve repeats at distinct, nonoverlapping times.
        if (seen.get(cue.text) > cue.start) continue;
        seen.set(cue.text, cue.end);
        said = (said ? said + ' ' + cue.text : cue.text).slice(0, 400);
        if (said.length === 400) break;
    }
    return [
        said ? 'Said in the clip: "' + said + '"' : 'A short moment with nothing said.',
        source?.title ? 'From the stream "' + String(source.title).replace(/\s+/g, ' ').slice(0, 80) + '"' +
            (source.category ? ' (' + source.category + ')' : '') + '.' : '',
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

/** Frames and chat use each selected half-open playable slice, never the wall clock gap. */
async function buildAssistContext(clip, stream, a, b, view = null) {
    const win = { a, b };
    const mapped = view || await clipWindow(clip, stream, win);
    const source = mapped.stream;
    const text = [await windowSummary(clip, source, win, mapped).catch(() => '')];
    const playable = mapped.slices.filter((p) => p.offset != null);
    if (!source?.id || !playable.length) return text.filter(Boolean).join('\n');

    let frame = '', nearest = Infinity;
    for (const p of playable) {
        const from = p.offset + p.from, to = p.offset + p.to;
        try {
            const rows = await db.getStreamMemoriesInRange(source.id, from, to);
            for (const f of rows || []) {
                const t = f.offset_seconds == null ? NaN : Number(f.offset_seconds);
                const delta = Math.abs(p.start + t - p.offset - mapped.middle);
                if (t >= from && t < to && delta < nearest && f.description) {
                    nearest = delta;
                    frame = String(f.description).replace(/\s+/g, ' ').trim().slice(0, 300);
                }
            }
        } catch { /* frames are optional */ }
    }
    if (frame) text.push('On screen: ' + frame);
    const stamp = String(source.started_at || '').replace(' ', 'T');
    const started = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(stamp) ? stamp : stamp + 'Z');
    if (Number.isFinite(started)) {
        const read = require('../chat/chat-reads').streamMessagesInWindow;
        const parts = await Promise.all(playable.slice(0, 8).map((p) =>
            read(Number(source.id), started + (p.offset + p.from) * 1000, started + (p.offset + p.to) * 1000)));
        const chat = parts.flat().slice(0, 8).map((m) => String(m.message || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean).join(' · ').slice(0, 400);
        if (chat) text.push('Chat in the clip: ' + chat);
    }
    return text.filter(Boolean).join('\n').slice(0, 1500);
}

/** Maker or the one channel owner resolved by Save, not all candidate owner IDs. */
function canAssist(userId, clip, channelOwnerId = null) {
    if (userId == null || !clip) return false;
    const eq = (v) => v != null && String(v) === String(userId);
    return eq(clip.user_id) || eq(channelOwnerId);
}

const ASSIST_LIMIT = 12;                 // improved titles per person per hour
const ASSIST_WINDOW_MS = 3600_000;
const assistHits = new Map();
function consumeTitleAssist(userId) {
    const key = String(userId);
    const t = Date.now();
    // Forget everyone whose last ask has left the window, so the map holds only the past hour's askers.
    for (const [k, hits] of assistHits) if (!hits.length || t - hits[hits.length - 1] >= ASSIST_WINDOW_MS) assistHits.delete(k);
    const arr = (assistHits.get(key) || []).filter((x) => t - x < ASSIST_WINDOW_MS);
    if (arr.length >= ASSIST_LIMIT) { assistHits.set(key, arr); return false; }
    arr.push(t);
    assistHits.set(key, arr);
    return true;
}
function resetTitleAssist() { assistHits.clear(); }
function trackedTitleAssists() { return assistHits.size; }

/** One dialog click: rewrite the maker's draft (or propose one) from the clip's context through
 *  OpenVibe.AI's live.clip.title template. Returns { title } (unchanged:true when the draft itself was
 *  the safe answer), or null when the AI is resting/unavailable. Throws coded 403/429 errors. */
async function assistTitle({ clip, stream = null, userId, draft = '', a = 0, b = null, channelOwnerId = null, mayReadVod = null }) {
    if (!canAssist(userId, clip, channelOwnerId)) {
        const err = new Error('not your clip to title'); err.status = 403; err.code = 'clip.title_assist_forbidden'; throw err;
    }
    // Live's own AI admission (the same gate every other dispatch honours): AI off or the spend budget
    // spent answers resting, before any quota is burned or any run is dispatched.
    const aiAnalysis = require('./ai-analysis');
    if (!(await aiAnalysis.sharedKeyReady())) return null;
    const { structured } = require('./ai-service');
    b ??= Number(clip.duration_seconds ?? clip.duration) || 0;
    const view = await clipWindow(clip, stream, { a, b }, mayReadVod);
    // A source the person may not read is refused before it costs them one of their hourly asks.
    if (view.unavailable) return null;
    // What the AI noted of a stream (its moments, transcript) goes private with its recording
    // (media-proxy/hidden-streams.js): only the stream's own streamer still has it read for them.
    const sid = view.stream?.id;
    if (sid && String(view.stream.user_id) !== String(userId) &&
        await require('../media-proxy/hidden-streams').isHidden(sid).catch(() => true)) return null;
    if (!consumeTitleAssist(userId)) {
        const err = new Error('title assist rate limit'); err.status = 429; err.code = 'clip.title_assist_rate'; throw err;
    }
    const context = await buildAssistContext(clip, stream, a, b, view);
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

module.exports = { isPlaceholder, renamable, sourceTitles, summaryOf, windowSummary, titleClips, soon, start, BATCH, buildAssistContext, canAssist, assistTitle, consumeTitleAssist, resetTitleAssist, trackedTitleAssists, ASSIST_LIMIT };
