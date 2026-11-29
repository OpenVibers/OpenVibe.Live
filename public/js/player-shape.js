/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — the live player takes the stream's own shape (owner, 2026-10-26: "ensure the live feed viewers see is
   responsive and resizes intelligently and intuitively").

   The box was 16:9, or "vertical" when the picture was taller than wide: a 4:3, square or ultrawide stream sat in bars,
   and a portrait one on a desktop was a full-width black box whose height pushed the channel name off a laptop screen.
   Now:
   - The box's ratio is the picture's (--video-ar on #video-container, from the video's own size or a JSMPEG canvas's).
     The CSS keeps it the column's width and caps its height so the channel line below stays on screen (channel.css,
     "The player takes the stream's shape"): a wide picture fills the box exactly, a tall one is as tall as allowed.
   - A size change that keeps the ratio within SAME (WebRTC lowering 720p to 360p on a weak network) moves nothing; a
     real turn eases to the new shape (the CSS transition) instead of jumping.
   - The first paint already has the shape: the ratio the server read from the stream's live picture (data-shape-hint),
     else the one this browser last saw on the channel, else the stream's thumbnail (hint()), until the picture says
     otherwise.
   - Where the box is wider than the picture (a portrait stream on a wide screen), a soft blurred copy of the picture
     fills the sides instead of black bars: a 48 px sample every 0.7 s while it plays and is on screen; none for reduced
     motion or data saver.

   OVPlayerShape.watch(video, box, { key, canvas }) — once per player start (stream-player.js initPlayer); idempotent
   per element, and a new key (another channel) starts from that channel's remembered shape.
   OVPlayerShape.hint(box, ratio) — a ratio known before the picture (the thumbnail); ignored once the picture has one.
   ═══════════════════════════════════════════════════════════════ */
(function () {
    'use strict';
    if (window.OVPlayerShape) return;
    const SAME = 0.03;                  // |ln(ratio a / ratio b)| under this is the same shape
    const MIN = 0.4, MAX = 3.2;         // 9:22 .. 32:10: anything outside is a broken size, not a shape
    const STORE = 'ov_player_shape';    // { channel: ratio } (the last 40 channels)
    const DEFAULT = 16 / 9;

    const clamp = (r) => Math.min(MAX, Math.max(MIN, r));
    const same = (a, b) => Math.abs(Math.log(a / b)) < SAME;
    function remembered(key) {
        if (!key) return null;
        try { const r = Number((JSON.parse(localStorage.getItem(STORE) || '{}') || {})[key]); return r > 0 ? clamp(r) : null; } catch { return null; }
    }
    function remember(key, ratio) {
        if (!key) return;
        try {
            const all = JSON.parse(localStorage.getItem(STORE) || '{}') || {};
            delete all[key];
            all[key] = +ratio.toFixed(4);
            const keys = Object.keys(all);
            for (const k of keys.slice(0, Math.max(0, keys.length - 40))) delete all[k];
            localStorage.setItem(STORE, JSON.stringify(all));
        } catch { /* private mode, storage full: the shape still follows the picture */ }
    }

    /** The shape the server read from this channel's live picture (data-shape-hint, server/streaming/live-shape.js): a
     *  first visit starts in it, so a portrait stream does not lay the page out again when its picture arrives (2026-11-28:
     *  the chat moved 238 px on phones). Only for the channel the page was served for. */
    function served(box, key) {
        const r = Number(box.dataset && box.dataset.shapeHint);
        return key && box.dataset.shapeKey && box.dataset.shapeKey.toLowerCase() === String(key).toLowerCase() && r > 0 ? clamp(r) : null;
    }

    function apply(box, ratio) {
        const st = box._ovShape;
        st.ratio = ratio;
        box.style.setProperty('--video-ar', ratio.toFixed(4));
        box.dataset.shape = ratio < 0.95 ? 'portrait' : ratio > 1.05 ? 'landscape' : 'square';
        box.classList.toggle('is-vertical', ratio < 0.95);   // the chat sidebar's width on a desktop keys on it
        // The layout around it says so too (channel.css keys 74 rules on it): it asked .stream-layout:has(.video-container
        // .is-vertical), and every :has() made each style recalc of a channel page cost three times as much (2026-11-19).
        const layout = box.closest && box.closest('.stream-layout');
        if (layout) layout.classList.toggle('has-vertical-video', ratio < 0.95);
        box.classList.toggle('is-tall', ratio < 0.66);        // a phone's own 9:16 or taller: it may fill a phone screen
        if (st.glow) st.glow.check();
    }

    /** The blurred fill beside a picture narrower than its box. */
    function glow(box, source) {
        // A slow colour fade moves nothing: Calm keeps the glow, only motion off drops it.
        const reduce = !!(document.documentElement && document.documentElement.getAttribute('data-ov-motion') === 'off');
        const saver = navigator.connection && navigator.connection.saveData;
        const c = document.createElement('canvas');
        const ctx = !reduce && !saver && c.getContext && c.getContext('2d');
        if (!ctx) return null;
        c.className = 'player-shape-glow';
        c.setAttribute('aria-hidden', 'true');
        box.insertBefore(c, box.firstChild);
        let timer = 0, visible = true, on = false, frame = 0;
        if (typeof IntersectionObserver === 'function') new IntersectionObserver((es) => { visible = es[0].isIntersecting; }).observe(box);
        // The box's size as the ResizeObserver last saw it (11-29): read there, the layout is already done. Read at once
        // after apply() set the shape, it forced a layout of the whole page (243 ms of a live channel's phone load at
        // 4x CPU), and the paint timer read it again every 700 ms.
        let bw = 0, bh = 0;
        const measure = () => { bw = box.clientWidth; bh = box.clientHeight; };
        const paint = () => {
            const src = source();
            const w = src && (src.videoWidth || src.width), h = src && (src.videoHeight || src.height);
            if (!visible || document.hidden || !w || !h || (src.readyState !== undefined && src.readyState < 2)) return;
            // Cover the box: the picture's middle, scaled up to the box's shape (the blur hides the rest).
            c.width = 48; c.height = Math.max(8, Math.round(48 * (bh || 1) / (bw || 1)));
            const s = Math.max(c.width / w, c.height / h);
            try { ctx.drawImage(src, (c.width - w * s) / 2, (c.height - h * s) / 2, w * s, h * s); } catch { return; }
            c.classList.add('is-on');
        };
        const decide = () => {
            const st = box._ovShape;
            const want = !!(st.ratio && bw && bh && Math.abs(Math.log(st.ratio / (bw / bh))) > 0.05);
            if (want === on) return;
            on = want;
            clearInterval(timer);
            if (on) { paint(); timer = setInterval(paint, 700); } else c.classList.remove('is-on');
        };
        const observed = typeof ResizeObserver === 'function';
        if (observed) new ResizeObserver(() => { measure(); decide(); }).observe(box);
        return {
            /** On when the box is visibly wider or taller than the picture; off (and still) when the picture fills it.
             *  The size is the observer's (a new shape that resizes the box calls this again from there); without an
             *  observer it is read in the next frame, once. */
            check() {
                if (observed) { decide(); return; }
                if (frame) return;
                frame = requestAnimationFrame(() => { frame = 0; measure(); decide(); });
            },
        };
    }

    function watch(video, box, { key = null, canvas = null } = {}) {
        if (!video || !box) return null;
        let st = box._ovShape;
        if (!st) {
            st = box._ovShape = { ratio: null, fromPicture: false, key: null, glow: null };
            const shown = () => (canvas && canvas.style.display !== 'none' && canvas.width > 0 && !(video.videoWidth > 0) ? canvas : video);
            const update = () => {
                const src = shown();
                const w = src.videoWidth || (src === canvas ? canvas.width : 0);
                const h = src.videoHeight || (src === canvas ? canvas.height : 0);
                if (!(w > 0 && h > 0)) return;
                const r = clamp(w / h);
                st.fromPicture = true;
                if (st.ratio && same(r, st.ratio)) return;
                apply(box, r);
                remember(st.key, r);
            };
            video.addEventListener('loadedmetadata', update);
            video.addEventListener('resize', update);
            if (canvas && typeof MutationObserver === 'function') new MutationObserver(update).observe(canvas, { attributes: true, attributeFilter: ['width', 'height', 'style'] });
            st.glow = glow(box, shown);
            if (st.glow) video.addEventListener('playing', () => st.glow.check());
            st.update = update;
        }
        // A new channel (or the first start): its remembered shape until its picture arrives. The element may still hold
        // the last channel's size, so only the new picture's own events set the shape from here.
        if (key !== st.key || !st.ratio) {
            st.key = key;
            st.fromPicture = false;
            apply(box, served(box, key) || remembered(key) || DEFAULT);
        } else st.update();
        return st;
    }

    function hint(box, ratio) {
        const st = box && box._ovShape;
        if (!st || st.fromPicture || !(ratio > 0)) return;
        const r = clamp(ratio);
        if (!st.ratio || !same(r, st.ratio)) apply(box, r);
    }

    window.OVPlayerShape = { watch, hint, SAME, _same: same, _clamp: clamp };
})();
