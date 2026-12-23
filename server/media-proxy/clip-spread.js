/**
 * OpenVibe.Live — the home's Recent Clips row, spread over recordings.
 *
 * Four clips cut from one stream side by side look like the same clip four times (the owner on a phone, 12-23). With
 * GET /api/clips?spread=recording the first HEAD cards hold at most PER clips of one recording; the clips that would
 * have been more go further back, in their own order, and none is dropped.
 *
 * The arrangement looks at the newest WINDOW clips only, whatever page is asked for, so every page of the row is cut
 * from the same order: from position WINDOW on it is Media's own order (the clips moved into the first HEAD cards all
 * come from inside the window), and a page that starts there is passed straight to Media.
 */
'use strict';

const HEAD = 8;
const PER = 2;
const WINDOW = 48;
const MAX_LIMIT = 100;

/**
 * Clips of one recording share a group: the same stream (one broadcast) or the same VOD (Media files a recording's clips
 * under its first part). A clip with neither is a group of its own.
 */
function grouper() {
    const byStream = new Map();
    const byVod = new Map();
    let next = 0;
    return (c) => {
        const s = c && c.stream_id != null && c.stream_id !== '' ? String(c.stream_id) : null;
        const v = c && c.vod_id != null && c.vod_id !== '' ? String(c.vod_id) : null;
        let g = (s && byStream.get(s)) || (v && byVod.get(v));
        if (g === undefined || g === null) g = `g${next++}`;
        if (s && !byStream.has(s)) byStream.set(s, g);
        if (v && !byVod.has(v)) byVod.set(v, g);
        return g;
    };
}

/** The same clips, the first HEAD with at most PER of one recording where the window has enough others. */
function spreadByRecording(rows, { head = HEAD, per = PER, window = WINDOW } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const groupOf = grouper();
    const top = [];
    const later = [];
    const counts = new Map();
    for (const c of list.slice(0, window)) {
        const g = groupOf(c);
        const n = counts.get(g) || 0;
        if (top.length < head && n < per) { top.push(c); counts.set(g, n + 1); } else later.push(c);
    }
    // Too few other recordings in the window: the first cards are still full, from the earliest of the rest.
    while (top.length < head && later.length) top.push(later.shift());
    return top.concat(later, list.slice(window));
}

/**
 * One page of the spread row. `listClips(query)` is Media's list; `offset`/`limit` are the page asked for. Returns
 * Media's answer with `clips` replaced by the page and `offset`/`limit`/`hasMore` set to it.
 */
async function spreadPage(listClips, query, offset, limit) {
    const off = Math.max(0, parseInt(offset, 10) || 0);
    const lim = Math.min(MAX_LIMIT, Math.max(1, parseInt(limit, 10) || 20));
    if (off >= WINDOW) {
        const out = await listClips({ ...query, offset: off, limit: lim });
        const clips = rowsOf(out);
        const total = out && out.total != null ? out.total : off + clips.length;
        return { ...(out && !Array.isArray(out) ? out : {}), clips, total, offset: off, limit: lim, hasMore: off + clips.length < total };
    }
    const out = await listClips({ ...query, offset: 0, limit: Math.max(WINDOW, off + lim) });
    const all = rowsOf(out);
    const clips = spreadByRecording(all).slice(off, off + lim);
    const total = out && out.total != null ? out.total : all.length;
    return { ...(out && !Array.isArray(out) ? out : {}), clips, total, offset: off, limit: lim, hasMore: off + clips.length < total };
}

function rowsOf(out) {
    if (Array.isArray(out)) return out;
    return out && Array.isArray(out.clips) ? out.clips : [];
}

module.exports = { spreadByRecording, spreadPage, HEAD, PER, WINDOW };
