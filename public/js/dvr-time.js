/*
   OpenVibe.Live — the DVR bar's time model: stream time (seconds since the stream started) ↔ the bar. One file for
   the browser (window.OVDvrTime, public/js/stream-player.js) and for the tests (require), so clicks go through
   the tested mapping.

   What can be rewound to is not the whole stream: the recording starts after the stream does and ends behind
   the live edge (its playlist's last whole segment; a stopped playlist ends far behind). The bar runs from the
   earliest reported moment to the live edge; the part the recording does not have yet, and any unplayable part
   (no verified end, or playable: false), are drawn apart, not landable.

     model({ parts, recordingStart, recorded, liveEdge, displayEdge })
         parts           the parts before the recording one: [{ at, end, playable? }] in stream seconds, in any order;
                         end: null/playable: false → stays on the bar, nothing to play
         recordingStart  where the recording part's media begins, in stream seconds
         recorded        seconds of the recording part playable now (its playlist's total)
         liveEdge        the stream's elapsed time right now (raw: every decision reads it)
         displayEdge     optional: where the bar ends (edgeTracker's smooth edge); the bar's one ruler, so fraction()
                         and streamSec() — the rail, the hover, a press, markers, gaps — all map through it

     model.start, model.total   the bar's first moment and length (stream seconds)
     model.dvrEnd               newest playable moment of the recording part
     model.gap                 how far the recording's end is behind the live edge (seconds)
     model.live                 the raw live edge (the bar ends there unless displayEdge is given)
     model.pending              0–1: where the not-yet-recorded part begins
     model.unavailable          [{ from, to }] 0–1: the stretches of the bar with nothing to play
     model.parts                the parts that can be played, in time order
     model.all                  every part that was reported, in time order
     model.fraction(streamSec)  0–1: where that moment sits on the bar
     model.streamSec(fraction)  the moment a click at that fraction of the bar aims at
     model.at(part, local)      a part's own time as a stream second (part: index, object or same-VOD twin; -1/null: recording)
     model.resolve(streamSec)   where a seek aimed there really goes: { part, local, toLive, pending, behind, partRef }
                                (partRef: the part object itself, for an earlier part; null for the recording part)

     edgeTracker()              → read(rawEdge, { key, server, now, t }) → { raw, smooth }: the display edge (below)
     samePart(a, b)             one part by two names: same object, or same VOD under a rebuilt object
     playlist(text)             an HLS playlist's own numbers: { total, segments, ended }
*/
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.OVDvrTime = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // A seek at the not-yet-recorded part goes back to live within this many seconds of the live edge:
    const LIVE_SLACK = 6;
    // The newest playable moment of a part is this far before its end, so a player can start there and play on.
    const END_MARGIN = 0.5;

    const num = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    /** One part by two names: same object, or same VOD under two objects; neither side: recording part on both. */
    function samePart(a, b) {
        if (!a || !b) return !a && !b;
        if (a === b) return true;
        const x = a.vodId != null ? a.vodId : (a.ref ? a.ref.vodId : null);
        const y = b.vodId != null ? b.vodId : (b.ref ? b.ref.vodId : null);
        return x != null && y != null && x === y;
    }

    function model(input) {
        const o = input || {};
        // Every reported part, in time order; unplayable ones stay as stretches with nothing to play.
        const all = (Array.isArray(o.parts) ? o.parts : [])
            .map((p) => ({ at: num(p && p.at), end: num(p && p.end), ref: p }))
            .filter((p) => p.at != null)
            .sort((a, b) => a.at - b.at);
        const playable = (p) => p.end != null && p.end > p.at && !(p.ref && p.ref.playable === false);
        const parts = all.filter(playable);
        const recordingStart = Math.max(0, num(o.recordingStart) || 0);
        const recorded = Math.max(0, num(o.recorded) || 0);
        const dvrEnd = recordingStart + recorded;
        // Earliest reported moment: first part, else the recording's start.
        const start = all.length ? Math.min(all[0].at, recordingStart) : recordingStart;
        // The bar ends at the live edge, and never before the newest playable moment.
        const live = Math.max(dvrEnd, num(o.liveEdge) || 0);
        // The bar's one ruler (#1623): the display edge when given, never before the newest playable moment.
        const de = num(o.displayEdge);
        const total = Math.max(1e-6, (de == null ? live : Math.max(dvrEnd, de)) - start);

        const fraction = (streamSec) => clamp(((num(streamSec) || 0) - start) / total, 0, 1);
        const streamSec = (f) => start + clamp(num(f) || 0, 0, 1) * total;
        const at = (part, local) => {
            const p = part && typeof part === 'object' ? all.find((x) => samePart(x.ref, part)) : (part >= 0 ? parts[part] : null);
            return (p ? p.at : recordingStart) + (num(local) || 0);
        };

        // Unplayable stretches in stream seconds (model.unavailable): a part's start to the next part's.
        const holes = [];
        for (let i = 0; i < all.length; i++) {
            if (playable(all[i])) continue;
            const from = all[i].at;
            const to = Math.max(from, Math.min(i + 1 < all.length ? all[i + 1].at : recordingStart, recordingStart));
            if (to > from) holes.push({ from, to });
        }
        const unavailable = holes.map((u) => ({ from: fraction(u.from), to: fraction(u.to) }));

        const resolve = (streamSec) => {
            const t = num(streamSec) || 0;
            const newest = Math.max(0, recorded - END_MARGIN);
            if (t >= dvrEnd) {
                // Not yet recorded: newest playable moment (or live, when close).
                if (live - dvrEnd <= LIVE_SLACK) return { part: -1, local: newest, toLive: true, pending: true, behind: 0, partRef: null };
                return { part: -1, local: newest, toLive: false, pending: true, behind: live - (recordingStart + newest), partRef: null };
            }
            if (t >= recordingStart || !parts.length) {
                const local = clamp(t - recordingStart, 0, newest);
                return { part: -1, local, toLive: false, pending: false, behind: Math.max(0, live - (recordingStart + local)), partRef: null };
            }
            // Nothing-to-play stretch: next playable part's start, else the recording's.
            if (holes.some((u) => t >= u.from && t < u.to)) {
                const next = parts.findIndex((p) => p.at > t);
                if (next >= 0) return { part: next, local: 0, toLive: false, pending: false, behind: Math.max(0, live - parts[next].at), partRef: parts[next].ref };
                return { part: -1, local: 0, toLive: false, pending: false, behind: Math.max(0, live - recordingStart), partRef: null };
            }
            // An earlier part holds it (or the nearest before it); gaps play the part before to its end.
            let part = 0;
            for (let i = 0; i < parts.length; i++) if (parts[i].at <= t) part = i;
            const p = parts[part];
            const local = clamp(t - p.at, 0, Math.max(0, p.end - p.at - END_MARGIN));
            return { part, local, toLive: false, pending: false, behind: Math.max(0, live - (p.at + local)), partRef: p.ref };
        };

        return { start, total, live, recordingStart, recorded, dvrEnd, gap: live - dvrEnd, parts, all, unavailable, pending: fraction(dvrEnd), fraction, streamSec, at, resolve };
    }

    /** A shared moment's wall-clock time (plan-dvr §1): ?t=<ISO UTC> or relative ?t=-90s before live. Stream seconds, or null. */
    const ISO_SEEK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/;
    const REL_SEEK = /^-(\d+(?:\.\d+)?)([smh])$/i;
    function parseSeek(raw, opts) {
        const v = typeof raw === 'string' ? raw.trim() : '';
        const o = opts || {};
        if (!v) return null;
        const rel = REL_SEEK.exec(v);
        if (rel) {
            const live = num(o.liveSec);
            const secs = Number(rel[1]) * ({ s: 1, m: 60, h: 3600 }[rel[2].toLowerCase()] || 0);
            if (live == null || !Number.isFinite(secs) || secs <= 0) return null;
            return live - secs;
        }
        const m = ISO_SEEK.exec(v);
        if (!m) return null;
        const [, ys, mos, ds, hs, mis, ss, , , ohs, oms] = m;
        const y = Number(ys), mo = Number(mos), day = Number(ds), hh = Number(hs), mi = Number(mis), sec = Number(ss);
        const oh = ohs === undefined ? 0 : Number(ohs), om = oms === undefined ? 0 : Number(oms);
        if (mo < 1 || mo > 12 || day < 1 || day > 31 || hh > 23 || mi > 59 || sec > 59 || oh > 23 || om > 59) return null;
        const calendar = new Date(Date.UTC(y, mo - 1, day));
        if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== mo - 1 || calendar.getUTCDate() !== day) return null;
        const ms = Date.parse(v);
        const start = num(o.streamStartMs);
        if (!Number.isFinite(ms) || start == null || start <= 0) return null;
        return (ms - start) / 1000;
    }

    /** A moment as the shareable UTC tag: 2026-12-17T07:40:12Z (whole seconds). */
    function momentIso(ms) {
        const n = num(ms);
        if (n == null) return null;
        return new Date(Math.floor(n / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    }

    /** The page URL carrying ?t=<ISO> for this moment, other query parameters kept. */
    function momentLink(href, ms) {
        const iso = momentIso(ms);
        if (!iso) return null;
        try {
            const u = new URL(String(href));
            const q = new URLSearchParams(u.search);
            q.set('t', iso);
            // Keep ISO colons readable, as plan-dvr §1 writes it.
            u.search = q.toString().replace(/%3A/gi, ':');
            return u.href;
        } catch { return null; }
    }

    // The display edge (#1623): where the bar ends. It is the raw live edge plus an offset. Between re-anchors it moves
    // exactly as the raw edge does (a clock that stands still stands still: no growth is assumed). A re-anchor (a new
    // server clock from a poll, the first server clock after the uptime's, another part key) moves the raw edge by its
    // correction; the offset takes that correction up, so the bar does not jump, and gives it back at EDGE_SLEW seconds
    // per second of real time (1 s per 20-second poll). An offset beyond EDGE_RESET is a discontinuity, adopted at once.
    // Callers keep the raw edge for every decision (live or not, keyboard, links, Share, recap).
    const EDGE_SLEW = 0.05;
    const EDGE_RESET = 60;
    function edgeTracker() {
        let raw = null; let off = 0; let key = null; let server = false; let anchor; let tPrev = 0;
        // Seconds an anchor's clock has run by `when` (ms): none for an anchor that stands still (Infinity).
        const ran = (at, when) => (at === Infinity ? 0 : Math.max(0, (when - (num(at) || 0)) / 1000));
        return (candidate, o) => {
            const oo = o || {};
            const c = num(candidate);
            if (c == null) return { raw: raw || 0, smooth: (raw || 0) + off };
            const t = num(oo.t) != null ? num(oo.t) : Date.now();
            const k = oo.key != null ? String(oo.key) : '';
            const srv = !!oo.server;
            if (raw != null) {
                if (k !== key || srv !== server || oo.now !== anchor) {
                    // Where the old anchor puts the edge now; the difference is the correction, not growth.
                    const predicted = raw + ran(anchor, t) - ran(anchor, tPrev);
                    off -= c - predicted;
                    if (!(Math.abs(off) <= EDGE_RESET)) off = 0;
                }
                const give = EDGE_SLEW * Math.max(0, (t - tPrev) / 1000);
                off = Math.abs(off) <= give ? 0 : off - Math.sign(off) * give;
            }
            raw = c; key = k; server = srv; anchor = oo.now; tPrev = t;
            return { raw, smooth: raw + off };
        };
    }

    /** A playlist's own total: the sum of its #EXTINF durations (what a player can reach), its segment count, and whether it has ended. */
    function playlist(text) {
        let total = 0;
        let segments = 0;
        let ended = false;
        for (const line of String(text || '').split('\n')) {
            if (line.startsWith('#EXTINF:')) {
                const d = parseFloat(line.slice(8));
                if (Number.isFinite(d) && d > 0) { total += d; segments++; }
            } else if (line.trim() === '#EXT-X-ENDLIST') ended = true;
        }
        return { total, segments, ended };
    }

    return { model, edgeTracker, playlist, parseSeek, momentIso, momentLink, samePart, LIVE_SLACK, END_MARGIN, EDGE_SLEW, EDGE_RESET };
});
