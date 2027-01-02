/**
 * home-fx.js — home page effects layer.
 *
 * Purely decorative and fully additive: nothing here is required for the page to work.
 *   - hero sparks: a lightweight canvas of drifting embers / orbs behind the hero
 *   - cursor spotlight: a soft radial glow that follows the pointer over the hero
  *   - scroll reveal: section headers, cards and grids slide/fade in as they enter the viewport
 *   - count-up: hero stat numbers tick up from 0 when first painted
 *   - card tilt: stream cards tilt slightly toward the pointer
 *   - rest: the hero holds still while nobody is there (home-rest.js, loaded after the first paint)
 * Everything is disabled with motion off (Calm plays it), paused when the tab is hidden, and the
 * canvas is skipped on a device short of memory or saving data — never because its screen is narrow.
 */
(function () {
    'use strict';
    const REDUCED = window.matchMedia && (document.documentElement.getAttribute('data-ov-motion') === 'off');
    const COARSE = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (REDUCED) return;
    // "Lite" is a device short of memory or a person saving data (index.html decides it before first paint, by the
    // same rule): no particle canvas, no repainting gradients. A phone is not lite and plays the home's motion. What
    // follows a pointer (the spotlight, the tilt) is left out where there is no pointer to follow (COARSE).
    const LITE = !!((navigator.deviceMemory && navigator.deviceMemory <= 2) || (navigator.connection && navigator.connection.saveData));
    if (LITE) document.documentElement.classList.add('rs-lite');

    const onHome = () => { const p = document.getElementById('page-home'); return !!(p && p.classList.contains('active')); };

    // ── Hero sparks canvas ─────────────────────────────────────
    /**
     * The sparks' drawing, self-contained so it can run in a worker (2026-11-28): drawn on the main thread, every frame of
     * the drift went through the page's style, paint and layer work (a tablet's idle home: ~300 frames and 0.7 s of
     * style per 10 s at 4x CPU, and long frames a tap had to wait behind). On an OffscreenCanvas in a worker the frames
     * never touch the page. A browser without OffscreenCanvas runs the same function here, as before.
     * sparkLoop(ctx, { w, h, glow, colors }, raf, caf) → { run(on), size(w, h), stop() }
     */
    function sparkLoop(ctx, o, raf, caf) {
        let w = o.w, h = o.h, id = 0, running = false, last = 0;
        // Drawn at half the hero's size and shown at its full one: soft embers look the same, a quarter of the pixels move.
        const fit = () => { ctx.canvas.width = Math.ceil(w / 2); ctx.canvas.height = Math.ceil(h / 2); ctx.setTransform(.5, 0, 0, .5, 0, 0); };
        fit();
        const parts = [];
        const COLORS = o.colors;
        function spawn() {
            const c = COLORS[(Math.random() * COLORS.length) | 0];
            return { x: Math.random() * w, y: h + 10 + Math.random() * 40, r: 1 + Math.random() * 2.4, vy: 12 + Math.random() * 26, vx: (Math.random() - 0.5) * 10, sw: Math.random() * Math.PI * 2, fill: `rgb(${c})`, a: 0.25 + Math.random() * 0.5 };
        }
        // A phone's hero is narrow: fewer sparks (o.n, the page's count), and no glow around each (the blur is the costly part of a frame).
        const N = o.n || Math.min(70, Math.max(16, Math.round(w / 18)));
        for (let i = 0; i < N; i++) { const p = spawn(); p.y = Math.random() * h; parts.push(p); }
        // At most 30 frames a second (12-29): the drift moves a spark under 1.3 px a frame at 30, so it looks the same, and
        // at 60 the worker took 2.8 s of a phone's processor in the home's first 8 s (4x slower, 390 px). The motion is by
        // time (dt), not by frame, so the speed is the same at any rate. Colours are prepared per spark; the fade is alpha.
        function tick(now) {
            if (!running) return;
            if (last && now - last < 28) { id = raf(tick); return; }
            const dt = Math.min(0.05, (now - (last || now)) / 1000); last = now;
            ctx.clearRect(0, 0, w, h);
            for (let i = 0; i < parts.length; i++) {
                const p = parts[i];
                p.sw += dt * 1.2; p.x += (p.vx + Math.sin(p.sw) * 8) * dt; p.y -= p.vy * dt;
                if (p.y < -10 || p.x < -10 || p.x > w + 10) parts[i] = spawn();
                const fade = Math.min(1, p.y / 80) * Math.min(1, (h - p.y) / 120);
                if (fade <= 0) continue;
                ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
                ctx.globalAlpha = p.a * fade;
                ctx.fillStyle = p.fill;
                ctx.fill();
                // The glow is a wider, fainter spark round it: a shadow's blur was the costly part of a frame (2027-01-01).
                if (o.glow) { ctx.globalAlpha *= .22; ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 2.6, 0, Math.PI * 2); ctx.fill(); }
            }
            ctx.globalAlpha = 1;
            id = raf(tick);
        }
        return {
            run(on) { if (on && !running) { running = true; last = 0; id = raf(tick); } else if (!on && running) { running = false; caf(id); } },
            size(nw, nh) { w = nw; h = nh; fit(); },
            stop() { running = false; caf(id); },
        };
    }
    // The worker: sparkLoop on the canvas the page hands over, driven by the page's messages (run, size, stop).
    function sparkWorkerSource() {
        return `const sparkLoop = ${sparkLoop.toString()};
let loop = null;
const raf = self.requestAnimationFrame ? (f) => self.requestAnimationFrame(f) : (f) => setTimeout(() => f(performance.now()), 16);
const caf = self.cancelAnimationFrame ? (i) => self.cancelAnimationFrame(i) : (i) => clearTimeout(i);
self.onmessage = (e) => {
    const d = e.data || {};
    if (d.type === 'init') { loop = sparkLoop(d.canvas.getContext('2d'), d, raf, caf); self.postMessage('ready'); }
    else if (loop && d.type === 'run') loop.run(!!d.on);
    else if (loop && d.type === 'size') loop.size(d.w, d.h);
    else if (loop && d.type === 'stop') { loop.stop(); self.close(); }
};`;
    }

    let sparksStop = null;
    function startSparks() {
        if (sparksStop || LITE) return;
        const hero = document.querySelector('#page-home .hero');
        if (!hero) return;
        const canvas = document.createElement('canvas');
        canvas.className = 'hfx-sparks';
        canvas.setAttribute('aria-hidden', 'true');
        hero.insertBefore(canvas, hero.firstChild);
        const COLORS = ['139,92,246', '167,139,250', '125,211,252', '251,191,36', '244,114,182'];
        let control = null;
        // A phone draws a third fewer sparks (15 on a 390 px hero, 22 before 12-29), at the same pace and size.
        function begin(w, h) {
            const opts = { w, h, glow: COARSE ? 0 : 8, colors: COLORS, n: COARSE ? Math.min(46, Math.max(12, Math.round(w / 26))) : 0 };
            // Off the main thread where the browser can (OffscreenCanvas in a worker); here otherwise.
            if (typeof canvas.transferControlToOffscreen === 'function' && typeof Worker === 'function' && typeof OffscreenCanvas === 'function') {
                try {
                    const off = canvas.transferControlToOffscreen();
                    const url = URL.createObjectURL(new Blob([sparkWorkerSource()], { type: 'text/javascript' }));
                    const worker = new Worker(url);
                    worker.onmessage = () => URL.revokeObjectURL(url);
                    worker.postMessage({ type: 'init', canvas: off, ...opts }, [off]);
                    control = {
                        run: (on) => worker.postMessage({ type: 'run', on }),
                        size: (w, h) => worker.postMessage({ type: 'size', w, h }),
                        stop: () => { worker.postMessage({ type: 'stop' }); setTimeout(() => worker.terminate(), 200); },
                    };
                } catch (e) { control = null; }
            }
            if (!control) {
                control = sparkLoop(canvas.getContext('2d'), opts, (f) => requestAnimationFrame(f), (i) => cancelAnimationFrame(i));
            }
        }
        // Drawn only while the tab is visible, the hero is on screen and someone is there (home-rest.js): scrolled past, it
        // kept drawing every frame. Resting, the sparks hold their last frame.
        let heroOnScreen = true, was = '', scrolling = 0;
        const sync = () => control && control.run(!document.hidden && heroOnScreen && !scrolling && !hero.hasAttribute('data-fx-rest'));
        // While the page scrolls they hold: nobody follows a spark then, and the frames belong to the scroll.
        const onScroll = () => { const first = !scrolling; clearTimeout(scrolling); scrolling = setTimeout(() => { scrolling = 0; sync(); }, 180); if (first) sync(); };
        window.addEventListener('scroll', onScroll, { passive: true });
        // The hero's size comes from a ResizeObserver, after the browser's own layout, and again whenever it changes: read
        // right after the canvas went in, it made the browser restyle and lay out the whole page then and there (410 ms at
        // 390 px with the processor slowed 4x, 12-29).
        const size = (width, height) => {
            const w = Math.max(1, Math.round(width)), h = Math.max(1, Math.round(height));
            if (was === w + 'x' + h) return;
            was = w + 'x' + h;
            if (control) control.size(w, h); else { begin(w, h); sync(); }
        };
        let stopSize;
        if (typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver((entries) => {
                const en = entries[entries.length - 1], box = en.borderBoxSize && en.borderBoxSize[0];
                size(box ? box.inlineSize : en.contentRect.width, box ? box.blockSize : en.contentRect.height);
            });
            ro.observe(hero);
            stopSize = () => ro.disconnect();
        } else {
            // Older engines also lack OffscreenCanvas. Draw on the page as before,
            // measuring only initially and on window resize when no observer can.
            const measure = () => size(hero.offsetWidth, hero.offsetHeight);
            measure();
            window.addEventListener('resize', measure);
            stopSize = () => window.removeEventListener('resize', measure);
        }
        const heroIo = 'IntersectionObserver' in window
            ? new IntersectionObserver((entries) => { heroOnScreen = entries[entries.length - 1].isIntersecting; sync(); })
            : null;
        if (heroIo) heroIo.observe(hero);
        document.addEventListener('visibilitychange', sync);
        hero.addEventListener('hfx-rest', sync);
        sparksStop = () => { stopSize(); window.removeEventListener('scroll', onScroll); clearTimeout(scrolling); if (control) control.stop(); if (heroIo) heroIo.disconnect(); document.removeEventListener('visibilitychange', sync); hero.removeEventListener('hfx-rest', sync); canvas.remove(); sparksStop = null; };
    }

    // ── Cursor spotlight + magnetic buttons ─────────────────────
    function attachHeroPointer() {
        if (LITE || COARSE) return;
        const hero = document.querySelector('#page-home .hero');
        if (!hero || hero.dataset.hfx) return;
        hero.dataset.hfx = '1';
        const spot = document.createElement('div'); spot.className = 'hfx-spot'; spot.setAttribute('aria-hidden', 'true'); hero.appendChild(spot);
        let raf = 0;
        hero.addEventListener('pointermove', (e) => {
            if (COARSE) return;
            const r = hero.getBoundingClientRect();
            const x = e.clientX - r.left, y = e.clientY - r.top;
            cancelAnimationFrame(raf);
            raf = requestAnimationFrame(() => {
                // A transform on a fixed-size disc, not a gradient centre in a custom property on a
                // hero-sized element: the old way repainted the whole 1.3MP hero on every move.
                spot.style.transform = `translate3d(${x}px, ${y}px, 0)`;
                if (spot.style.opacity !== '1') spot.style.opacity = '1';
            });
        });
        hero.addEventListener('pointerleave', () => { spot.style.opacity = '0'; });
    }

    // ── Scroll reveal ──────────────────────────────────────────
    let io = null, revealSafety = 0, revealPasses = 0, firstRevealPass = true;
    /**
     * Failsafe for the reveal animation.
     *
     * A revealed element starts at opacity 0, so anything the observer never reports on stays
     * invisible — which is a broken page, not a missing animation. The first version of this
     * cleared and rescheduled its timer inside attachReveal(), and attachReveal runs on every
     * container mutation; the home page mutates constantly (the live grid alone refreshes every
     * 12 seconds), so the timer was cancelled forever and never ran once. Hence a "Live Now"
     * heading sitting at opacity 0 with nothing wrong with it.
     *
     * It is now a standalone schedule that cannot be starved, and it sweeps a few times to catch
     * sections that mount late.
     */
    let revealScrollHooked = false;
    // A section that skips its rendering while off screen (content-visibility: auto: .home-part, .home-section-lazy) is
    // placed by its own box first: placing anything inside it made the browser render the whole section to answer (1,160
    // elements, 250 ms of a slow laptop's first seconds per sweep, 11-20). Below the screen: nothing in it is shown yet;
    // above it (passed): all of it is; on screen: each element is looked at by the full-viewport observer, whose first
    // report shows it if it is on screen or passed. A fling can still skip a report on the way past a section.
    // Places come from observers, worked out with the browser's next frame (12-29): getBoundingClientRect, even window.innerHeight, on a page that had just changed made it restyle and lay out
    // the whole page then and there, on every sweep (the sweep timer was one 515 ms task at 390 px, processor slowed 4x).
    function revealOnScreen() {
        if (!io) return;
        const parts = new Map(), again = (el) => { io.unobserve(el); lateIo.observe(el); };
        document.querySelectorAll('.hfx-reveal:not(.is-in)').forEach((el) => {
            const part = el.closest('.home-part, .home-section-lazy');
            if (part && part !== el) { if (!parts.has(part)) parts.set(part, []); parts.get(part).push(el); } else again(el);
        });
        if (!parts.size) return;
        const once = new IntersectionObserver((entries) => {
            for (const en of entries) {
                const p = en.boundingClientRect, els = parts.get(en.target);
                once.unobserve(en.target);
                if (p.bottom <= 0) els.forEach((el) => el.classList.add('is-in'));
                else if (!en.rootBounds || p.top < en.rootBounds.height) els.forEach(again);
            }
        });
        parts.forEach((els, part) => once.observe(part));
    }
    function startRevealSafety() {
        if (revealSafety) return;
        const sweep = () => {
            revealOnScreen();   // on screen, or already passed
            revealPasses++;
            revealSafety = revealPasses < 5 ? setTimeout(sweep, 2000) : 0;
        };
        revealSafety = setTimeout(sweep, 1200);
        // A fling can carry a section past the screen between two frames, so the observer never reports it, and the
        // sweeps above stop after ten seconds. When scrolling stops, anything above the bottom of the screen that is
        // still waiting is shown: one query per pause, never during the scroll. Hooked once per page life: the sweeps
        // restart on later mutations, and each restart used to add another scroll listener (11-03, the smoke's lap leak).
        if (revealScrollHooked) return;
        revealScrollHooked = true;
        let settle = 0;
        window.addEventListener('scroll', () => {
            clearTimeout(settle);
            settle = setTimeout(revealOnScreen, 140);
        }, { passive: true });
    }

    const REVEAL_SEL = '#page-home .section-header, #page-home .stream-card, #page-home .home-cta-banner, #page-home .home-star-section, #page-home .rs-hero-mount, #page-home .pulse-grid > *, #page-home .moments-row > *, #page-home .home-digest';
    // Late additions and the safety sweep use the full viewport, without forcing a layout to find out.
    let lateIo = null;
    function attachReveal(roots) {
        if (!('IntersectionObserver' in window)) return;
        // Seen, or scrolled past before the observer caught it (a fast swipe): either way it shows. A section passed
        // over stayed at opacity 0 until the reader came back to it, a blank band on the way down (2026-11-02). Watch the
        // entire viewport: a resize or layout shift can bring a section just into view after the safety sweeps end.
        if (!io) io = new IntersectionObserver((entries) => { for (const en of entries) if (en.isIntersecting || en.boundingClientRect.bottom < 0) { en.target.classList.add('is-in'); io.unobserve(en.target); } }, { rootMargin: '0px', threshold: 0 });
        if (!lateIo) lateIo = new IntersectionObserver((entries) => {
            for (const en of entries) {
                const el = en.target; lateIo.unobserve(el);
                // Anything already on screen when it arrives is a card the section refresh rebuilt
                // underneath the reader — show it as it is. Only off-screen arrivals get the reveal.
                if (en.boundingClientRect.bottom <= 0 || (en.isIntersecting && (!en.rootBounds || en.boundingClientRect.top < en.rootBounds.bottom))) {
                    el.classList.add('hfx-reveal', 'is-in'); io.unobserve(el);
                } else { el.classList.add('hfx-reveal'); io.observe(el); }
            }
        });
        // First pass reads the page once; after that only the nodes a mutation added are considered.
        // getBoundingClientRect on a freshly rebuilt card forced a full layout of the home page —
        // measured at ~150ms, repeated every time the hero's live numbers or a feed re-rendered.
        const candidates = [];
        if (!roots) document.querySelectorAll(REVEAL_SEL).forEach(el => candidates.push(el));
        else for (const r of roots) {
            if (r.nodeType !== 1) continue;
            if (r.matches && r.matches(REVEAL_SEL)) candidates.push(r);
            if (r.querySelectorAll) r.querySelectorAll(REVEAL_SEL).forEach(el => candidates.push(el));
        }
        // Nothing inside a folded block (home-fold.js) is touched: it is taken up when the block opens.
        const folded = (el) => window.OVHomeFold && !OVHomeFold.isOpen(el);
        candidates.forEach((el, i) => {
            if (el.classList.contains('hfx-reveal') || el.dataset.hfxWait || folded(el)) return;
            if (!firstRevealPass) { el.dataset.hfxWait = '1'; lateIo.observe(el); return; }
            el.classList.add('hfx-reveal');
            el.style.setProperty('--d', `${(i % 6) * 60}ms`);
            io.observe(el);
        });
        firstRevealPass = false;
        startRevealSafety();
    }

    // ── Count-up on the hero stats ─────────────────────────────
    function countUp(el) {
        // Numbers owned by the odometer render as a stack of digit strips; rewriting textContent
        // here would flatten that into the literal string "0123456789" and break every later
        // update. The odometer does its own entrance and its own rolling.
        if (el.classList.contains('ovnum') || el.closest('.ovnum')) return;
        const raw = String(el.textContent || '').trim();
        const m = raw.match(/^([\d,]+)(\.\d+)?([kKmM]?)$/);
        if (!m || el.dataset.hfxCounted) return;
        el.dataset.hfxCounted = '1';
        const target = parseFloat(m[1].replace(/,/g, '') + (m[2] || ''));
        if (!Number.isFinite(target) || target === 0) return;
        const suffix = m[3] || '', decimals = m[2] ? m[2].length - 1 : 0, hasComma = m[1].includes(',');
        const t0 = performance.now(), dur = 900 + Math.min(900, target);
        const ease = (t) => 1 - Math.pow(1 - t, 3);
        const fmt = (n) => { const s = n.toFixed(decimals); return (hasComma ? Number(s).toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) : s) + suffix; };
        (function frame(now) { const t = Math.min(1, (now - t0) / dur); el.textContent = fmt(ease(t) * target); if (t < 1) requestAnimationFrame(frame); else el.textContent = raw; })(t0);
    }
    function attachCountUp() {
        const stats = document.getElementById('hero-stats');
        if (!stats) return;
        const run = () => stats.querySelectorAll('b, strong, .hero-stat-value, .hero-stat-num').forEach(countUp);
        run();
        // The odometer rolls digits by mutating the board, so this observer fired once per digit per
        // roll and re-queried the whole board every time. Coalesced to one pass per frame, and only
        // when nodes were actually added — a digit roll adds none.
        let pending = 0;
        new MutationObserver((muts) => {
            if (pending) return;
            if (!muts.some(m => m.addedNodes && m.addedNodes.length)) return;
            pending = requestAnimationFrame(() => { pending = 0; run(); });
        }).observe(stats, { childList: true, subtree: true });
    }

    // ── Stream card tilt ───────────────────────────────────────
    function attachTilt() {
        if (LITE || COARSE) return;
        // Pointer events arrive faster than frames; the old handler read layout on every one of them.
        let tiltRaf = 0, lastEv = null;
        document.addEventListener('pointermove', (e) => {
            if (!onHome()) return;
            lastEv = e;
            if (tiltRaf) return;
            tiltRaf = requestAnimationFrame(() => {
                tiltRaf = 0; const ev = lastEv;
                const card = ev.target.closest && ev.target.closest('#page-home .stream-card');
                if (!card) return;
                const r = card.getBoundingClientRect();
                const px = (ev.clientX - r.left) / r.width - 0.5, py = (ev.clientY - r.top) / r.height - 0.5;
                card.style.transform = `perspective(700px) rotateY(${(px * 6).toFixed(2)}deg) rotateX(${(-py * 6).toFixed(2)}deg) translateY(-3px)`;
                card.classList.add('hfx-tilting');
            });
        }, { passive: true });
        document.addEventListener('pointerout', (e) => { const card = e.target.closest && e.target.closest('#page-home .stream-card'); if (card && !card.contains(e.relatedTarget)) { card.style.transform = ''; card.classList.remove('hfx-tilting'); } });
    }

    /**
     * Run expensive idle animations only while they are actually visible.
     *
     * Two problems this solves. First, the hero button wave is on a page-load clock: scroll down
     * on a phone, come back, and you land in the quiet part of the cycle having seen nothing.
     * Restarting it on entry means the wave always plays when someone arrives at it. Second,
     * animating off-screen costs battery and main-thread time for something nobody can see.
     */
    function attachViewportAnimations() {
        if (!('IntersectionObserver' in window)) {
            document.querySelectorAll('[data-fx-viewport]').forEach(el => el.classList.add('fx-live'));
            return;
        }
        // In view: a fifth of the section, or of the screen for a section taller than five screens (2026-11-19: the
        // OpenVibe and Star sections joined the gate, and a tall one could never show a fifth of itself).
        const inView = (en) => en.isIntersecting && (en.intersectionRatio >= 0.2 || en.intersectionRect.height >= (window.innerHeight || 0) * 0.2);
        const io = new IntersectionObserver((entries) => {
            for (const en of entries) {
                const el = en.target;
                if (inView(en)) {
                    // Re-trigger from the top so the effect is seen, not joined mid-cycle: once, as it comes into view
                    // (the observer answers at three thresholds; a restart on each would force a layout each time).
                    if (el.classList.contains('fx-live')) continue;
                    el.classList.add('fx-live');   // it left the view frames ago, so its effects start from the top
                } else {
                    el.classList.remove('fx-live');
                }
            }
        }, { rootMargin: '0px 0px 0px 0px', threshold: [0, 0.05, 0.2] });
        const watch = () => document.querySelectorAll('[data-fx-viewport]:not([data-fx-bound])').forEach(el => {
            el.setAttribute('data-fx-bound', '1');
            io.observe(el);
        });
        watch();
        // Sections mount asynchronously, so pick up anything that arrives later.
        try {
            let pending = 0;
            const queue = () => { if (pending) return; pending = requestAnimationFrame(() => { pending = 0; watch(); }); };
            new MutationObserver(queue).observe(document.body, { childList: true, subtree: true });
        } catch { /* */ }
    }

    function boot() {
        attachHeroPointer();
        attachViewportAnimations(); attachCountUp(); attachTilt();
        // The hero's rest (home-rest.js) is loaded after the first paint, as a feature: it matters only after seconds untouched.
        const rest = () => { if (window.ov && ov.load) ov.load('homeRest').then(() => { if (onHome() && window.ovHeroRest) ovHeroRest(); }, () => { /* the hero just keeps moving */ }); };
        const apply = () => { if (onHome()) { rest(); startSparks(); attachReveal(); } else if (sparksStop) sparksStop(); };
        apply();
        const page = document.getElementById('page-home');
        if (page) page.addEventListener('ov-home-fold-open', (e) => { if (onHome()) attachReveal([e.target]); });
        if (page && 'MutationObserver' in window) new MutationObserver(apply).observe(page, { attributes: true, attributeFilter: ['class'] });
        // New cards arrive as sections load — reveal them too.
        const container = page && page.querySelector('.container');
        if (container) {
            // Coalesce to one pass per frame. Unthrottled, this ran an eight-selector
            // querySelectorAll over the whole document on every single DOM mutation — every chat
            // message, every grid tick, every activity row.
            let pending = 0; const added = [];
            const queue = (muts) => {
                for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) added.push(n);
                if (pending || !added.length) return;
                pending = requestAnimationFrame(() => { pending = 0; const batch = added.splice(0); if (onHome()) attachReveal(batch); });
            };
            new MutationObserver(queue).observe(container, { childList: true, subtree: true });
        }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
