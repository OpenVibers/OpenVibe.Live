/*
   OpenVibe.Live — the DVR bar's time model: stream time (seconds since the stream started) ↔ the bar. One file for
   the browser (window.OVDvrTime, public/js/stream-player.js) and for the tests (require), so the mapping a click goes
   through is the one that is tested.

   What a live stream can be rewound to is not the whole stream. The recording starts a little after the stream does,
   and it ends behind the live edge: the last whole segment of its DVR playlist, and a playlist that has stopped
   growing ends far behind it. The bar runs from the earliest moment the stream reported anything for to the live
   edge; the part the recording does not have yet is drawn apart and cannot be landed in, and so is a part of the
   stream that cannot be played (one without a verified end, or that the player passes with playable: false).

     model({ parts, recordingStart, recorded, liveEdge })
         parts           the parts before the recording one: [{ at, end, playable? }] in stream seconds, in any order;
                         end: null or playable: false → a part with nothing to play, which stays on the bar
         recordingStart  where the recording part's media begins, in stream seconds
         recorded        how many seconds of the recording part can be played now (its DVR playlist's own total)
         liveEdge        the stream's elapsed time right now

     model.start, model.total   the bar: its first moment (stream seconds) and its length in seconds
     model.dvrEnd               the newest playable moment of the recording part (stream seconds)
     model.gap                 how far the recording's end is behind the live edge (seconds)
     model.live                 the live edge the bar ends at
     model.pending              0–1: where on the bar the part the recording does not have yet begins
     model.unavailable          [{ from, to }] 0–1: the stretches of the bar with nothing to play
     model.parts                the parts that can be played, in time order
     model.all                  every part that was reported, in time order
     model.fraction(streamSec)  0–1: where that moment sits on the bar
     model.streamSec(fraction)  the moment a click at that fraction of the bar aims at
     model.at(part, local)      the stream second a part's own time is at (part: its place in time order, or the object
                                it came in as — or another object for the same VOD; -1 or null: the recording part)
     model.resolve(streamSec)   where a seek aimed there really goes: { part, local, toLive, pending, behind, partRef }
                                (partRef: the part object itself, for an earlier part; null for the recording part)

     samePart(a, b)             one part by two names: the same object, or two objects for the same VOD (a poll
                                rebuilds the parts, and the one playing is then an older object)
     playlist(text)             an HLS playlist's own numbers: { total, segments, ended }
*/
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.OVDvrTime = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // A seek aimed at the part the recording does not have yet goes back to live when live is this close (seconds):
    // the recording is keeping up, and for the viewer the newest playable moment is the live edge.
    const LIVE_SLACK = 6;
    // The newest playable moment of a part is this far before its end, so a player can start there and play on.
    const END_MARGIN = 0.5;

    const num = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    /** One part by two names: the same object, or two objects for the same VOD. No part on either side: the recording part on both. */
    function samePart(a, b) {
        if (!a || !b) return !a && !b;
        if (a === b) return true;
        const x = a.vodId != null ? a.vodId : (a.ref ? a.ref.vodId : null);
        const y = b.vodId != null ? b.vodId : (b.ref ? b.ref.vodId : null);
        return x != null && y != null && x === y;
    }

    function model(input) {
        const o = input || {};
        // Every part the stream reported, in time order. One that cannot be played stays on the bar as a stretch
        // with nothing to play.
        const all = (Array.isArray(o.parts) ? o.parts : [])
            .map((p) => ({ at: num(p && p.at), end: num(p && p.end), ref: p }))
            .filter((p) => p.at != null)
            .sort((a, b) => a.at - b.at);
        const playable = (p) => p.end != null && p.end > p.at && !(p.ref && p.ref.playable === false);
        const parts = all.filter(playable);
        const recordingStart = Math.max(0, num(o.recordingStart) || 0);
        const recorded = Math.max(0, num(o.recorded) || 0);
        const dvrEnd = recordingStart + recorded;
        // The earliest moment the stream reported anything for: the first part, else the recording's own start.
        const start = all.length ? Math.min(all[0].at, recordingStart) : recordingStart;
        // The bar ends at the live edge, and never before the newest playable moment.
        const live = Math.max(dvrEnd, num(o.liveEdge) || 0);
        const total = Math.max(1e-6, live - start);

        const fraction = (streamSec) => clamp(((num(streamSec) || 0) - start) / total, 0, 1);
        const streamSec = (f) => start + clamp(num(f) || 0, 0, 1) * total;
        const at = (part, local) => {
            const p = part && typeof part === 'object' ? all.find((x) => samePart(x.ref, part)) : (part >= 0 ? parts[part] : null);
            return (p ? p.at : recordingStart) + (num(local) || 0);
        };

        // The stretches with nothing to play, in stream seconds: a part that cannot be played, from where it starts
        // to where the next part (or the recording) starts. On the bar they are model.unavailable.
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
                // Not in the recording yet: the newest playable moment, or live when live is close enough.
                if (live - dvrEnd <= LIVE_SLACK) return { part: -1, local: newest, toLive: true, pending: true, behind: 0, partRef: null };
                return { part: -1, local: newest, toLive: false, pending: true, behind: live - (recordingStart + newest), partRef: null };
            }
            if (t >= recordingStart || !parts.length) {
                const local = clamp(t - recordingStart, 0, newest);
                return { part: -1, local, toLive: false, pending: false, behind: Math.max(0, live - (recordingStart + local)), partRef: null };
            }
            // A stretch with nothing to play: the start of the next part that can be played, else the recording's.
            if (holes.some((u) => t >= u.from && t < u.to)) {
                const next = parts.findIndex((p) => p.at > t);
                if (next >= 0) return { part: next, local: 0, toLive: false, pending: false, behind: Math.max(0, live - parts[next].at), partRef: parts[next].ref };
                return { part: -1, local: 0, toLive: false, pending: false, behind: Math.max(0, live - recordingStart), partRef: null };
            }
            // An earlier part: the one that holds that moment, or the nearest one before it. A gap between parts plays
            // the part before it to its end, and the player carries on into the next one when it ends.
            let part = 0;
            for (let i = 0; i < parts.length; i++) if (parts[i].at <= t) part = i;
            const p = parts[part];
            const local = clamp(t - p.at, 0, Math.max(0, p.end - p.at - END_MARGIN));
            return { part, local, toLive: false, pending: false, behind: Math.max(0, live - (p.at + local)), partRef: p.ref };
        };

        return { start, total, live, recordingStart, recorded, dvrEnd, gap: live - dvrEnd, parts, all, unavailable, pending: fraction(dvrEnd), fraction, streamSec, at, resolve };
    }

    /**
     * A shared moment's wall-clock time (plan-dvr §1): ?t=<ISO UTC> or a relative ?t=-90s (also -1m / -1h) before the live
     * edge. Returns stream seconds (seconds since the stream started), or null when the value is not one of those forms
     * or the clock it needs is unknown.
     */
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
            // Keep the ISO colons readable in the link (?t=2026-12-17T07:40:12Z), as plan-dvr §1 writes it.
            u.search = q.toString().replace(/%3A/gi, ':');
            return u.href;
        } catch { return null; }
    }

    /**
     * A live edge that does not jump (12-20, the owner's phone note: the rewound seek thumb jumped by itself
     * with no touch): polls re-anchor the edge every 20 s, and each correction used to move the bar's total
     * under the thumb. The tracked edge advances with the wall clock between reads, never goes backward, and
     * slews a forward correction in by at most 1 s per read beyond that growth — so a thumb paused mid-stream
     * is still, except for the bar's real growth, and never jumps. One adoption is instant: the first
     * server-clock candidate after elapsed-clock reads (the history's first answer, before anyone is rewound
     * against the estimate). `key` scopes the tracker to one stream session; a new key re-anchors.
     */
    function edgeTracker() {
        let smooth = null; let atMs = null; let key = null; let server = false;
        return function edge(candidate, nowMs, opts) {
            const o = opts || {};
            const cand = num(candidate); const now = num(nowMs);
            if (cand == null || now == null) return smooth != null ? smooth : (cand || 0);
            const k = o.key != null ? String(o.key) : '';
            if (smooth == null || k !== key) { smooth = cand; atMs = now; key = k; server = !!o.server; return smooth; }
            const dt = Math.max(0, (now - atMs) / 1000);
            atMs = now;
            if (o.server && !server) { smooth = cand; server = true; return smooth; }
            const expect = smooth + dt;
            const diff = cand - expect;
            // A correction beyond a minute is a session/clock reset, not poll jitter: adopt it at once.
            // Smaller corrections slew in at most 1 s per read beyond the wall-clock growth, either way,
            // so the bar's total never jumps under the thumb.
            if (Math.abs(diff) > 60) { smooth = cand; return smooth; }
            const slew = Math.max(1, dt);
            smooth = expect + Math.max(-slew, Math.min(diff, slew));
            return smooth;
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

    return { model, edgeTracker, playlist, parseSeek, momentIso, momentLink, samePart, LIVE_SLACK, END_MARGIN };
});
