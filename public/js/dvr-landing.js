/*
   OpenVibe.Live — where a live rewind seek really lands (plan card 48, MEDIA-04). The bar moving proves nothing until
   the video shows a frame there. Off by default: public/js/stream-player.js loads this file only when the browser has
   localStorage ov_dvr_landing=1, and then arms it just before it sends the video somewhere (switchToDVR, a nudge within
   a part). The measuring itself is Shared's OpenVibeTimeline.measureLanding (pinned since Shared 4.493.0), fetched as
   soon as this file loads so the first seek is measured too; without it, nothing happens.

     plan(model, part, local, originMs)
         what a seek to a part's own time `local` is measured against, on the wall clock (originMs, the verified stream
         start, + stream ms; with no verified start, originMs 0 is stream time). model: OVDvrTime.model(); part: the
         part object (an earlier part) or null (the recording part).
         → { target, base, seg } or null
             target  where the first shown frame should be
             base    where that part's media time 0 sits (measureLanding adds the frame's mediaTime to it)
             seg     { start, liveEdge, ranges, gaps }: ranges are what can be played (each playable part, and the
                     recording part as far as its playlist goes); gaps lie between them ('restart': the broadcaster
                     reconnected; 'unavailable': a part with nothing to play). A frame outside every range is in a gap.
     arm(video, part, local)   measure the seek about to happen; the result is dvrState.landing, the bar's data-landing
                               (ok, off, gap or none) and one console line. A newer seek replaces one still waiting.
     cancel()                  forget the measurement still waiting (going live, leaving the stream)
*/
(function (root, factory) {
    const api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.OVDvrLanding = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
    'use strict';

    function plan(m, part, local, originMs) {
        const l = Number(local);
        if (!m || local === null || local === '' || !Number.isFinite(l)) return null;
        const o = Number(originMs) > 0 ? Number(originMs) : 0;
        const ms = (s) => Math.round(o + s * 1000);
        const ranges = m.parts.map((p) => ({ from: ms(p.at), to: ms(p.end) }));
        if (m.recorded > 0) ranges.push({ from: ms(m.recordingStart), to: ms(m.dvrEnd) });
        ranges.sort((a, b) => a.from - b.from);
        const holes = m.all.filter((p) => !m.parts.includes(p)).map((p) => ms(p.at));
        const gaps = [];
        for (let i = 1; i < ranges.length; i++) {
            const from = ranges[i - 1].to, to = ranges[i].from;
            if (to > from) gaps.push({ from, to, reason: holes.some((h) => h >= from && h < to) ? 'unavailable' : 'restart' });
        }
        const base = ms(m.at(part || -1, 0));
        return { target: Math.round(base + l * 1000), base, seg: { start: ms(m.start), liveEdge: ms(m.live), ranges, gaps } };
    }

    let waiting = null;

    function cancel() {
        const c = waiting;
        waiting = null;
        if (c) { try { c(); } catch { /* already done */ } }
    }

    // The page's own globals (stream-player.js): dvrState, _dvrModel, _ensureOvTimeline.
    function arm(video, part, local) {
        cancel();
        const OT = root.OpenVibeTimeline;
        if (!video || typeof dvrState !== 'object') return;
        if (!OT || typeof OT.measureLanding !== 'function') { if (typeof _ensureOvTimeline === 'function') _ensureOvTimeline(); return; }
        const p = plan(_dvrModel(), part || null, local, dvrState.streamStartTime);
        if (!p) return;
        const epoch = dvrState.epoch;
        const vodId = part ? part.vodId : dvrState.vodId;
        const clock = dvrState.streamStartTime > 0 ? 'wall' : 'stream';
        let mine = null;
        mine = OT.measureLanding(video, {
            ...p,
            timeoutMs: 15000,   // a seek into another part loads its playlist first
            onResult(res) {
                if (waiting === mine) waiting = null;
                if (dvrState.epoch !== epoch) return;
                dvrState.landing = { ...res, vodId, clock };
                const bar = root.document && root.document.getElementById('dvr-progress-bar');
                if (bar && bar.dataset) bar.dataset.landing = res.status;
                console.info(`[DVR] seek landed ${res.status}: ${res.errorMs == null ? 'no frame' : `${res.errorMs} ms from the target`} after ${res.tookMs} ms (${res.how || 'timeout'})`);
            },
        });
        waiting = mine;
    }

    function pending() { return !!waiting; }

    // This file loads only with the switch on: fetch Shared's ov-timeline now, not at the first seek, or that seek (the
    // one from live, with the coldest start) is never measured on a stream with no frame index.
    if (!root.OpenVibeTimeline && typeof root._ensureOvTimeline === 'function') {
        try { root._ensureOvTimeline(); } catch { /* the seek still plays; arm() asks again */ }
    }

    return { plan, arm, cancel, pending };
});
