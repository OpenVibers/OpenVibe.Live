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
 * under its first part), followed through each other, so a clip that names a stream and a VOD joins the two groups
 * whatever order the clips come in. A clip with neither is a group of its own. Returns each clip's group, by index.
 */
function groupsOf(list) {
    const parent = [];
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const join = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); };
    const byStream = new Map();
    const byVod = new Map();
    const key = (x) => (x != null && x !== '' ? String(x) : null);
    list.forEach((c, i) => {
        parent[i] = i;
        const s = key(c && c.stream_id);
        const v = key(c && c.vod_id);
        if (s) { if (byStream.has(s)) join(i, byStream.get(s)); else byStream.set(s, i); }
        if (v) { if (byVod.has(v)) join(i, byVod.get(v)); else byVod.set(v, i); }
    });
    return list.map((_, i) => find(i));
}

/** The same clips, the first HEAD with at most PER of one recording where the window has enough others. */
function spreadByRecording(rows, { head = HEAD, per = PER, window = WINDOW } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const inWindow = list.slice(0, window);
    const group = groupsOf(inWindow);
    const top = [];
    const later = [];
    const counts = new Map();
    inWindow.forEach((c, i) => {
        const g = group[i];
        const n = counts.get(g) || 0;
        if (top.length < head && n < per) { top.push(c); counts.set(g, n + 1); } else later.push(c);
    });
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
