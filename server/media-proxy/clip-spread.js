/**
 * OpenVibe.Live — the home's Recent Clips row, spread over recordings.
 *
 * Four clips cut from one stream side by side look like the same clip four times (the owner on a phone, 12-23). With
 * GET /api/clips?spread=recording any HEAD cards in a row hold at most PER clips of one recording (the first HEAD, and so
 * every row of the 6-column home too); the clips that would have been more go further back, in their own order, and
 * none is dropped.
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

/**
 * The same clips, any HEAD cards in a row of the window holding at most PER of one recording where the window has
 * others: each card is the newest clip left whose recording has fewer than PER among the HEAD-1 cards before it, or,
 * when every clip left is of such a recording, the newest clip left. The first HEAD cards are the newest that fit, and
 * the clips held back come as soon as they fit again, in their own order, never side by side in a run (12-23: put
 * right after the first eight, a recording's held-back clips filled the 6-column home's second row with four of it).
 */
function spreadByRecording(rows, { head = HEAD, per = PER, window = WINDOW } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const inWindow = list.slice(0, window);
    const group = groupsOf(inWindow);
    const left = inWindow.map((_, i) => i);
    const placed = [];
    while (left.length) {
        const recent = new Map();
        for (const i of placed.slice(-(head - 1))) recent.set(group[i], (recent.get(group[i]) || 0) + 1);
        let at = left.findIndex((i) => (recent.get(group[i]) || 0) < per);
        if (at < 0) at = 0;
        placed.push(left.splice(at, 1)[0]);
    }
    return placed.map((i) => inWindow[i]).concat(list.slice(window));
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
