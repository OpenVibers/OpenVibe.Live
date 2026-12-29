/* OpenVibe.Live — the home below its first screen is drawn when it comes near (home-fold.js, in the home feature).
   index.html's head folds the blocks marked data-fold in fragments/home.html (html[data-home-fold]: their insides
   display:none, their place kept by the height last seen at this width), and the end of the fragment opens those on the
   first screen before the first paint. This opens the rest, once each (data-open):
     - within about one screen of the viewport, and further ahead in the direction of a fast scroll, so a fling never
       meets an empty block;
     - all of them, in order, one per idle moment, once the page has been still for about 10 s after load (find in page
       and screen readers then meet all of it);
     - all at once: an #anchor inside the page, Tab, Ctrl+F (or F3, End, Page Up/Down), the focus moving without a
       pointer (a screen reader), going back to the page, printing.
   Scripts that fill a block wait for it (OVHomeFold.later / .opened): their data waits as data, nothing is measured or
   written inside a folded block, and what starts video or pictures starts once it is open. Heights are kept per width
   (localStorage ov_home_fold) for the next visit. Without the head's attribute (another first route, a reload, an
   anchor, no script) nothing is folded and every block counts as open. */
(function () {
    'use strict';
    const root = document.documentElement, KEY = 'ov_home_fold', STILL_MS = 10000;
    const waiting = new Map();
    const on = () => root.hasAttribute('data-home-fold');
    const blocks = () => [...document.querySelectorAll('#page-home [data-fold]')];
    const blockOf = (el) => (el && el.closest ? el.closest('#page-home [data-fold]') : null);
    const folded = (b) => !!b && on() && !b.hasAttribute('data-open');
    let io = null;

    function open(b) {
        if (!folded(b)) return;
        b.setAttribute('data-open', '');
        opening(b);
    }
    // A block just opened, here or by the head before the first paint.
    function opening(b) {
        // A block that is hidden (the featured player, the topics while there are none) has no place of its own: it opens
        // with the block after it.
        const all = blocks();
        for (let i = all.indexOf(b) - 1; i >= 0 && all[i].hidden && folded(all[i]); i--) open(all[i]);
        watch(b);
        const runs = waiting.get(b);
        waiting.delete(b);
        if (runs) runs.forEach((run) => { try { run(); } catch (e) { console.error('[home-fold]', e); } });
        b.dispatchEvent(new CustomEvent('ov-home-fold-open', { bubbles: true }));
    }
    const openAll = () => blocks().forEach(open);

    /** fn as it is, while the block holding `el` is open; while it is folded, the latest call per key waits for it. */
    function later(el, key, fn) {
        return function (...args) {
            const b = blockOf(typeof el === 'string' ? document.getElementById(el) : el);
            if (!folded(b)) return fn(...args);
            if (!waiting.has(b)) waiting.set(b, new Map());
            const runs = waiting.get(b);
            runs.delete(key);
            runs.set(key, () => fn(...args));
        };
    }
    const opened = (el) => new Promise((ok) => later(el, {}, ok)());

    window.OVHomeFold = { later, opened, openAll, isOpen: (el) => !folded(blockOf(el)) };
    if (!on() || !('IntersectionObserver' in window) || !('ResizeObserver' in window)) return;

    // The place each block takes as it opens at this width (not what it grows to later: a tour loaded, a part read), kept
    // for the next visit. A margin inside a block reaches out through its edge once it is open (the OpenVibe part's first
    // heading, 28 px at 1280), so the place is measured between what is around it, folded and open: what the gaps around it
    // gain once open is added to its height. Read when the observer reports, with layout done: nothing is forced.
    let kept = {};
    try { kept = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { /* none kept */ }
    const page = document.getElementById('page-home'), gapFolded = new Map(), atOpen = new Map(), extra = Object.assign({}, (kept[innerWidth] || {})._x);
    let showing = false;
    const shown = (el) => el.getClientRects().length > 0;
    const inFlow = (el) => shown(el) && !/^(fixed|absolute)$/.test(getComputedStyle(el).position);
    // The nearest element in the flow before (or after) the block, outside it: a margin that leaves the block through
    // its parents lands between the two.
    function edge(b, after) {
        for (let el = b; el && el !== document.body; el = el.parentElement) {
            let n = after ? el.nextElementSibling : el.previousElementSibling;
            while (n && !inFlow(n)) n = after ? n.nextElementSibling : n.previousElementSibling;
            if (n) return after ? n.getBoundingClientRect().top : n.getBoundingClientRect().bottom;
        }
        return after ? root.scrollHeight - scrollY : -scrollY;
    }
    const gaps = (b) => edge(b, true) - edge(b, false) - b.getBoundingClientRect().height;
    const ro = new ResizeObserver((entries) => {
        const p = entries.find((e) => e.target === page);
        if (p) showing = p.contentRect.height > 0;
        if (!showing) return;
        for (const e of entries) {
            const b = e.target;
            if (b === page || b.hidden || !b.hasAttribute('data-open') || atOpen.has(b) || !shown(b)) continue;
            if (gapFolded.has(b)) extra[b.dataset.fold] = Math.round(gaps(b) - gapFolded.get(b));
            atOpen.set(b, Math.round(b.getBoundingClientRect().height));
        }
        // The gaps around each folded block as its neighbours are now (one that opened gave the gap its own margin).
        blocks().forEach((b) => { if (folded(b) && !b.hidden && shown(b)) gapFolded.set(b, gaps(b)); });
    });
    function watch(b) { if (io) io.unobserve(b); }
    function keep() {
        if (!showing) return;   // the home is not the page showing: its blocks have no size now
        try {
            const all = JSON.parse(localStorage.getItem(KEY) || '{}') || {}, w = String(innerWidth), mine = Object.assign({}, all[w]);
            atOpen.forEach((h, b) => { mine[b.dataset.fold] = h + (extra[b.dataset.fold] || 0); });
            mine._x = extra;
            all[w] = mine;
            Object.keys(all).filter((k) => k !== w).slice(0, -3).forEach((k) => delete all[k]);   // this width and three more
            localStorage.setItem(KEY, JSON.stringify(all));
        } catch { /* storage full or off: the next visit guesses */ }
    }
    addEventListener('pagehide', keep);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') keep(); });

    io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) open(e.target); }), { rootMargin: '100% 0px' });
    if (page) ro.observe(page);
    blocks().forEach((b) => { ro.observe(b); if (b.hasAttribute('data-open')) opening(b); else io.observe(b); });

    // A fast scroll looks further ahead, the way it goes: as far as it travels in 400 ms, on top of the screen.
    let lastY = scrollY, lastT = performance.now(), queued = false, still = 0, loaded = document.readyState === 'complete';
    function ahead(v) {
        const reach = Math.abs(v) * 400, h = innerHeight;
        const hits = blocks().filter((b) => {
            if (!folded(b)) return false;
            const r = b.getBoundingClientRect();
            return r.height > 0 && (v > 0 ? r.top < h * 2 + reach && r.bottom > -h : r.bottom > -h - reach && r.top < h * 2);
        });
        return () => hits.forEach(open);
    }
    addEventListener('scroll', () => {
        const now = performance.now(), v = (scrollY - lastY) / Math.max(1, now - lastT);
        lastY = scrollY; lastT = now;
        if (loaded) stillFor();
        if (Math.abs(v) < 1.5 || queued) return;
        queued = true;
        const read = () => { queued = false; return ahead(v); };
        if (window.OpenVibeFrame && OpenVibeFrame.measure) OpenVibeFrame.measure('home-fold', read);
        else requestAnimationFrame(() => read()());
    }, { passive: true });

    // Still for STILL_MS after load: the rest opens in order, one block per idle moment.
    const idle = window.requestIdleCallback || ((f) => setTimeout(f, 50));
    function openNext() { const b = blocks().find(folded); if (b) { open(b); idle(openNext, { timeout: 1000 }); } }
    function stillFor() { clearTimeout(still); still = setTimeout(openNext, STILL_MS); }
    if (loaded) stillFor(); else addEventListener('load', () => { loaded = true; stillFor(); }, { once: true });
    ['pointerdown', 'wheel', 'touchstart'].forEach((ev) => addEventListener(ev, () => { if (loaded) stillFor(); }, { passive: true, capture: true }));

    // All at once: an anchor inside the page (the browser scrolls after this, to the place it has once open), the keys
    // that move through the whole page or search it, the focus moving with no pointer, going back, printing.
    document.addEventListener('click', (e) => {
        const a = e.target.closest && e.target.closest('a[href*="#"]');
        if (a && a.hash && a.origin === location.origin && a.pathname === location.pathname) openAll();
    }, true);
    // A jump the browser made into a folded block found nothing there to go to: once open, it goes again.
    function jump() {
        if (!blocks().some(folded)) return;
        openAll();
        let to = null;
        try { to = location.hash.length > 1 && document.getElementById(decodeURIComponent(location.hash.slice(1))); } catch { /* not an id */ }
        if (to && to.closest('#page-home')) to.scrollIntoView();
    }
    addEventListener('hashchange', jump);
    addEventListener('popstate', jump);
    addEventListener('keydown', (e) => {
        if (e.key === 'Tab' || e.key === 'F3' || /^(End|PageUp|PageDown)$/.test(e.key) || ((e.ctrlKey || e.metaKey) && /^[fg]$/i.test(e.key))) openAll();
    }, true);
    let pointerAt = 0;
    addEventListener('pointerdown', () => { pointerAt = performance.now(); }, { capture: true, passive: true });
    document.addEventListener('focusin', () => { if (performance.now() - pointerAt > 1000) openAll(); });
    addEventListener('beforeprint', openAll);
})();
