/*
   OpenVibe.Live — the DVR bar's time model: stream time (seconds since the stream started) ↔ the bar. One file for
   the browser (window.OVDvrTime, public/js/stream-player.js) and for the tests (require), so the mapping a click goes
   through is the one that is tested.

   What a live stream can be rewound to is not the whole stream. The recording starts a little after the stream does,
   and it ends behind the live edge: the last whole segment of its DVR playlist, and a playlist that has stopped
   growing ends far behind it. The bar runs from the earliest moment there is anything for to the live edge; the part
   the recording does not have yet is drawn apart and cannot be landed in.

     model({ parts, recordingStart, recorded, liveEdge })
         parts           the finished parts before the recording one: [{ at, end }] in stream seconds, in time order
         recordingStart  where the recording part's media begins, in stream seconds
         recorded        how many seconds of the recording part can be played now (its DVR playlist's own total)
         liveEdge        the stream's elapsed time right now

     model.start, model.total   the bar: its first moment (stream seconds) and its length in seconds
     model.dvrEnd               the newest playable moment of the recording part (stream seconds)
     model.gap                 how far the recording's end is behind the live edge (seconds)
     model.live                 the live edge the bar ends at
     model.pending              0–1: where on the bar the part the recording does not have yet begins
     model.fraction(streamSec)  0–1: where that moment sits on the bar
     model.streamSec(fraction)  the moment a click at that fraction of the bar aims at
     model.at(part, local)      the stream second a part's own time is at (part: its place in time order, or the object
                                it came in as; -1 or null: the recording part)
     model.resolve(streamSec)   where a seek aimed there really goes: { part, local, toLive, pending, behind, partRef }
                                (partRef: the part object itself, for an earlier part; null for the recording part)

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

    function model(input) {
        const o = input || {};
        const parts = (Array.isArray(o.parts) ? o.parts : [])
            .map((p) => ({ at: num(p && p.at), end: num(p && p.end), ref: p }))
            .filter((p) => p.at != null && p.end != null && p.end > p.at)
            .sort((a, b) => a.at - b.at);
        const recordingStart = Math.max(0, num(o.recordingStart) || 0);
        const recorded = Math.max(0, num(o.recorded) || 0);
        const dvrEnd = recordingStart + recorded;
        // The earliest moment there is anything for: the first earlier part, else the recording's own start.
        const start = parts.length ? Math.min(parts[0].at, recordingStart) : recordingStart;
        // The bar ends at the live edge, and never before the newest playable moment.
        const live = Math.max(dvrEnd, num(o.liveEdge) || 0);
        const total = Math.max(1e-6, live - start);

        const fraction = (streamSec) => clamp(((num(streamSec) || 0) - start) / total, 0, 1);
        const streamSec = (f) => start + clamp(num(f) || 0, 0, 1) * total;
        const at = (part, local) => {
            const p = part && typeof part === 'object' ? parts.find((x) => x.ref === part) : (part >= 0 ? parts[part] : null);
            return (p ? p.at : recordingStart) + (num(local) || 0);
        };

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
            // An earlier part: the one that holds that moment, or the nearest one before it. A gap between parts plays
            // the part before it to its end, and the player carries on into the next one when it ends.
            let part = 0;
            for (let i = 0; i < parts.length; i++) if (parts[i].at <= t) part = i;
            const p = parts[part];
            const local = clamp(t - p.at, 0, Math.max(0, p.end - p.at - END_MARGIN));
            return { part, local, toLive: false, pending: false, behind: Math.max(0, live - (p.at + local)), partRef: p.ref };
        };

        return { start, total, live, recordingStart, recorded, dvrEnd, gap: live - dvrEnd, parts, pending: fraction(dvrEnd), fraction, streamSec, at, resolve };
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

    return { model, playlist, LIVE_SLACK, END_MARGIN };
});
