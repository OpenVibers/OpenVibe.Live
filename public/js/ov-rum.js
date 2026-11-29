/* Real-user measurements (server/web/rum.js): this page load's own timings, the time to a live channel's first
 * picture (stream-player.js sets window.__ovFirstFrameAt) and up to three script errors, sent once when the page is
 * hidden. Loaded by app.js on every page load, after the page is idle; nothing identifies the visitor (no
 * account, no id, no cookie). The observers read buffered entries, so the paints before this script loaded count.
 */
(function () {
    'use strict';
    if (!('PerformanceObserver' in window) || !navigator.sendBeacon) return;
    // Automated browsers are not visitors: crawlers that run scripts, headless test runs (ours included). Checked here
    // only; the user agent is never sent.
    if (navigator.webdriver || /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|phantom|puppeteer|playwright/i.test(navigator.userAgent || '')) return;
    const m = { fcp: 0, lcp: 0, cls: 0, inp: 0, tbt: 0, errs: [] };
    const watch = (type, fn, extra) => {
        try { new PerformanceObserver((list) => list.getEntries().forEach(fn)).observe(Object.assign({ type, buffered: true }, extra)); } catch (e) { /* not in this browser */ }
    };
    // A page opened in a background tab paints only when it is shown, so its FCP and LCP say when the visitor looked,
    // not how fast it loaded (channel and moments pages reported 28-29 s on 2026-10-20). As web-vitals does, paints
    // count only before the page was first hidden: the browser's visibility-state history (buffered, so it is there
    // though this script loads late), else the state now. A prerendered page is timed from its activation.
    let firstHidden = Infinity;
    try {
        const vis = performance.getEntriesByType('visibility-state');
        if (vis && vis.length) { const h = vis.find((e) => e.name === 'hidden'); if (h) firstHidden = h.startTime; }
        else if (document.visibilityState === 'hidden') firstHidden = 0;
    } catch (e) { if (document.visibilityState === 'hidden') firstHidden = 0; }
    addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && firstHidden === Infinity) firstHidden = performance.now(); }, true);
    const nav0 = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    const activation = (nav0 && nav0.activationStart) || 0;
    const shown = (t) => (t < firstHidden ? Math.max(0, t - activation) : 0);   // 0 = not measured (dropped server-side)
    watch('paint', (e) => { if (e.name === 'first-contentful-paint') m.fcp = shown(e.startTime); });
    watch('largest-contentful-paint', (e) => { const t = shown(e.startTime); if (t) { m.lcp = t; m.lcpNode = e.element || null; } });
    // CLS as web-vitals defines it: the worst window of shifts under 1 s apart, at most 5 s long. And what moved most in
    // that window (11-28: the home's tablet CLS p75 was 0.345 while the lab measured 0.001 at four sizes, and nothing
    // said which element moved): the node of its biggest shift's largest source, named at send time by what() below.
    // 11-29: and when that window began, how far its biggest source moved down (px, signed) and whether the channel was
    // live then (RUM: the phone channel's chat sidebar moved in 188 visits, worst 1.23, and the lab never reproduced it).
    let win = 0, first = 0, last = 0, top = 0, topNode = null, topDy = 0, topLive = false;
    const area = (r) => (r ? r.width * r.height : 0);
    const biggest = (srcs) => {
        let node = null, size = -1;
        (srcs || []).forEach((s) => { const z = Math.max(area(s.previousRect), area(s.currentRect)); if (s.node && z > size) { size = z; node = s.node; } });
        return node;
    };
    const dyOf = (srcs, node) => { const s = (srcs || []).find((x) => x.node === node); return s && s.previousRect && s.currentRect ? Math.round(s.currentRect.y - s.previousRect.y) : 0; };
    const liveNow = () => { const p = document.getElementById('page-channel'); return !!(p && p.classList.contains('ch-is-live')); };
    watch('layout-shift', (e) => {
        if (e.hadRecentInput) return;
        if (e.startTime - last > 1000 || e.startTime - first > 5000) { win = 0; first = e.startTime; top = 0; topNode = null; }
        win += e.value; last = e.startTime;
        if (e.value > top) { top = e.value; topNode = biggest(e.sources); topDy = dyOf(e.sources, topNode); topLive = liveNow(); }
        if (win > m.cls) { m.cls = win; m.clsNode = topNode; m.clsAt = Math.round(first); m.clsDy = topDy; m.clsLive = topLive; }
    });
    watch('longtask', (e) => { if (m.fcp && e.startTime > m.fcp) m.tbt += Math.max(0, e.duration - 50); });
    // The slowest interaction, and what it was on (2026-11-20: the Go live page's INP p75 was 232 ms on phones and
    // nothing said which tap): the event and the element's tag with its id or first class, never any words.
    const what = (el) => {
        try {
            if (!el || !el.tagName) return '';
            const tag = el.tagName.toLowerCase();
            if (el.id && /^[A-Za-z][\w-]{0,40}$/.test(el.id)) return `${tag}#${el.id}`;
            const c = String(el.getAttribute && el.getAttribute('class') || '').trim().split(/\s+/)[0];
            return /^[A-Za-z][\w-]{0,40}$/.test(c) ? `${tag}.${c}` : tag;
        } catch (e) { return ''; }
    };
    watch('event', (e) => { if (e.interactionId && e.duration > m.inp) { m.inp = e.duration; m.inpOn = `${e.name} ${what(e.target)}`.trim(); } }, { durationThreshold: 40 });
    // "ResizeObserver loop completed with undelivered notifications" is the browser deferring a resize callback to the
    // next frame, not a failure (and the only "error" in the 10-20 snapshot): it is not counted.
    const err = (msg) => { if (m.errs.length < 3 && !/^ResizeObserver loop/.test(String(msg))) m.errs.push(String(msg).slice(0, 140)); };
    // app.js collects the page's errors from its first moment (window.__ovErrs, logged code errors included); this
    // script loads when the page is idle, so it listens itself only on a page without that collector.
    const early = Array.isArray(window.__ovErrs) ? window.__ovErrs : null;
    if (!early) {
        addEventListener('error', (e) => err(e.message || 'error'));
        addEventListener('unhandledrejection', (e) => err('unhandled rejection: ' + ((e.reason && e.reason.message) || e.reason)));
    }
    let sent = false;
    const send = () => {
        if (sent) return;
        sent = true;
        const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
        const r = (v) => Math.round(v);
        let path = location.pathname;   // the page these timings are for: the one loaded, not where the SPA went since
        try { if (nav) path = new URL(nav.name).pathname; } catch (e) { /* keep */ }
        // Where the time before the first paint goes (2026-11-20: the home's desktop FCP p50 was 1.3 s against 0.56 s on
        // phones, the same bytes, and 0.5-0.7 s in the lab at 4x CPU): when the HTML was in, when the last stylesheet that
        // holds the first paint was in (renderBlockingStatus, Chrome 107+), and the browser's own coarse round-trip
        // estimate (Network Information, rounded by the browser). 0 = not measured.
        let tcss = 0;
        try { performance.getEntriesByType('resource').forEach((e) => { if (e.renderBlockingStatus === 'blocking' && e.responseEnd > tcss) tcss = e.responseEnd; }); } catch (e) { /* not in this browser */ }
        const conn = navigator.connection;
        const body = {
            path, w: innerWidth, ttfb: nav ? r(nav.responseStart) : 0, ttff: r(window.__ovFirstFrameAt || 0),
            tplayer: r(window.__ovPlayerStartAt || 0),
            thtml: nav ? r(nav.responseEnd) : 0, tcss: r(tcss), rtt: conn && Number.isFinite(conn.rtt) ? r(conn.rtt) : 0,
            fcp: r(m.fcp), lcp: r(m.lcp), cls: Math.round(m.cls * 1000) / 1000, inp: r(m.inp), tbt: r(m.tbt), errs: early ? early.filter((x) => !/^ResizeObserver loop/.test(x)).slice(0, 3) : m.errs,
        };
        if (m.inpOn) body.inp_on = m.inpOn;
        // What moved, for a shift worth naming: a text node is named by its element (tag, id or first class, never words).
        // What the largest paint was, for a slow one (2026-11-28: a phone's channel page had LCP p75 8.9 s and nothing said
        // whether it waited on the video, the chat or a picture): its element as a tag with its id or first class.
        if (m.lcp >= 2500 && m.lcpNode && m.lcpNode.nodeType === 1) {
            const on = what(m.lcpNode);
            if (on) body.lcp_on = on;
        }
        if (m.cls >= 0.05 && m.clsNode) {
            const on = what(m.clsNode.nodeType === 1 ? m.clsNode : m.clsNode.parentElement);
            if (on) { body.cls_on = on; body.cls_at = m.clsAt || 0; body.cls_dy = m.clsDy || 0; body.cls_live = m.clsLive ? 1 : 0; }
        }
        // The first picture again under the path that showed it (WebRTC, HLS, FLV or JSMpeg), so each has its own p75.
        const via = String(window.__ovFirstFrameVia || '');
        if (/^(webrtc|hls|flv|jsmpeg)$/.test(via) && window.__ovFirstFrameAt) body['ttff_' + via] = r(window.__ovFirstFrameAt);
        // A WebRTC viewer's steps (stream-player.js _rtcMark): socket open, attached, media connected, first track.
        const rtc = window.__ovRtcAt || {};
        for (const step of ['ws', 'ready', 'ice', 'track']) if (rtc[step] > 0) body['rtc_' + step] = r(rtc[step]);
        navigator.sendBeacon('/api/rum', JSON.stringify(body));
    };
    addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') send(); });
    addEventListener('pagehide', send);
})();
