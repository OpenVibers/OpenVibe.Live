/**
 * home-fx.js — home page effects layer.
 *
 * Purely decorative and fully additive: nothing here is required for the page to work.
 *   - hero sparks: a lightweight canvas of drifting embers / orbs behind the hero
 *   - cursor spotlight: a soft radial glow that follows the pointer over the hero
  *   - scroll reveal: section headers, cards and grids slide/fade in as they enter the viewport
 *   - count-up: hero stat numbers tick up from 0 when first painted
 *   - card tilt: stream cards tilt slightly toward the pointer
 *   - rest: the hero holds still while nobody is there (attachHeroRest)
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
        const parts = [];
        const COLORS = o.colors;
        function spawn() {
            const c = COLORS[(Math.random() * COLORS.length) | 0];
            return { x: Math.random() * w, y: h + 10 + Math.random() * 40, r: 1 + Math.random() * 2.4, vy: 12 + Math.random() * 26, vx: (Math.random() - 0.5) * 10, sw: Math.random() * Math.PI * 2, fill: `rgb(${c})`, glow: `rgba(${c},0.8)`, a: 0.25 + Math.random() * 0.5 };
        }
        // A phone's hero is narrow: fewer sparks, and no glow around each (the blur is the costly part of a frame).
        const N = Math.min(70, Math.max(16, Math.round(w / 18)));
        for (let i = 0; i < N; i++) { const p = spawn(); p.y = Math.random() * h; parts.push(p); }
        // At most 60 frames a second: a 120 Hz screen (a tablet's) drew the same slow drift twice as often (2026-11-19: the
        // sparks were the largest script cost of a tablet's home page). Colours are prepared per spark; the fade is alpha.
        function tick(now) {
            if (!running) return;
            if (last && now - last < 15) { id = raf(tick); return; }
            const dt = Math.min(0.05, (now - (last || now)) / 1000); last = now;
            ctx.clearRect(0, 0, w, h);
            ctx.shadowBlur = o.glow;
            for (let i = 0; i < parts.length; i++) {
                const p = parts[i];
                p.sw += dt * 1.2; p.x += (p.vx + Math.sin(p.sw) * 8) * dt; p.y -= p.vy * dt;
                if (p.y < -10 || p.x < -10 || p.x > w + 10) parts[i] = spawn();
                const fade = Math.min(1, p.y / 80) * Math.min(1, (h - p.y) / 120);
                if (fade <= 0) continue;
                ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
                ctx.globalAlpha = p.a * fade;
                ctx.fillStyle = p.fill;
                if (o.glow) ctx.shadowColor = p.glow;
                ctx.fill();
            }
            ctx.globalAlpha = 1;
            ctx.shadowBlur = 0;
            id = raf(tick);
        }
        return {
            run(on) { if (on && !running) { running = true; last = 0; id = raf(tick); } else if (!on && running) { running = false; caf(id); } },
            size(nw, nh) { w = nw; h = nh; ctx.canvas.width = w; ctx.canvas.height = h; },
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
    if (d.type === 'init') { d.canvas.width = d.w; d.canvas.height = d.h; loop = sparkLoop(d.canvas.getContext('2d'), d, raf, caf); self.postMessage('ready'); }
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
        const heroSize = () => { const r = hero.getBoundingClientRect(); return [Math.max(1, Math.round(r.width)), Math.max(1, Math.round(r.height))]; };
        const [w0, h0] = heroSize();
        const opts = { w: w0, h: h0, glow: COARSE ? 0 : 8, colors: COLORS };

        // Off the main thread where the browser can (OffscreenCanvas in a worker); here otherwise.
        let control = null;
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
            canvas.width = opts.w; canvas.height = opts.h;
            control = sparkLoop(canvas.getContext('2d'), opts, (f) => requestAnimationFrame(f), (i) => cancelAnimationFrame(i));
        }
        // Drawn only while the tab is visible, the hero is on screen and someone is there (attachHeroRest): scrolled past, it
        // kept drawing every frame. Resting, the sparks hold their last frame.
        let heroOnScreen = true;
        const sync = () => control.run(!document.hidden && heroOnScreen && !hero.hasAttribute('data-fx-rest'));
        const resize = () => { const [w, h] = heroSize(); control.size(w, h); };
        const heroIo = 'IntersectionObserver' in window
            ? new IntersectionObserver((entries) => { heroOnScreen = entries[entries.length - 1].isIntersecting; sync(); })
            : null;
        if (heroIo) heroIo.observe(hero);
        window.addEventListener('resize', resize);
        document.addEventListener('visibilitychange', sync);
        hero.addEventListener('hfx-rest', sync);
        sync();
        sparksStop = () => { control.stop(); if (heroIo) heroIo.disconnect(); window.removeEventListener('resize', resize); document.removeEventListener('visibilitychange', sync); hero.removeEventListener('hfx-rest', sync); canvas.remove(); sparksStop = null; };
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
    // Every waiting element's place is read first, then the ones on screen (or passed) are shown: adding the class
    // between two reads made the next read lay the whole page out again (550 ms of a tablet's first seconds, 11-19).
    // A section that skips its rendering while off screen (content-visibility: auto: .home-part, .home-section-lazy) is
    // read by its own box first: reading anything inside it made the browser render the whole section to answer
    // (1,160 elements, 250 ms of a slow laptop's first seconds per sweep, 11-20). Below the screen: nothing in it is
    // shown yet; above it (passed): all of it is; on screen: each element as before.
    function revealOnScreen() {
        const vh = window.innerHeight;
        const show = [];
        const places = new Map();
        document.querySelectorAll('.hfx-reveal:not(.is-in)').forEach((el) => {
            const part = el.closest('.home-part, .home-section-lazy');
            if (part && part !== el) {
                let place = places.get(part);
                if (place === undefined) {
                    const p = part.getBoundingClientRect();
                    place = p.bottom <= 0 ? 'passed' : p.top >= vh ? 'below' : 'here';
                    places.set(part, place);
                }
                if (place === 'below') return;
                if (place === 'passed') { show.push(el); return; }
            }
            const r = el.getBoundingClientRect();
            if (r.height && r.top < vh) show.push(el);
        });
        for (const el of show) el.classList.add('is-in');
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
    // Elements added after the first pass wait here for their first IntersectionObserver report,
    // which says whether they are already on screen without forcing a layout to find out.
    let lateIo = null;
    function attachReveal(roots) {
        if (!('IntersectionObserver' in window)) return;
        // Seen, or scrolled past before the observer caught it (a fast swipe): either way it shows. A section passed
        // over stayed at opacity 0 until the reader came back to it, a blank band on the way down (2026-11-02).
        if (!io) io = new IntersectionObserver((entries) => { for (const en of entries) if (en.isIntersecting || en.boundingClientRect.bottom < 0) { en.target.classList.add('is-in'); io.unobserve(en.target); } }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
        if (!lateIo) lateIo = new IntersectionObserver((entries) => {
            for (const en of entries) {
                const el = en.target; lateIo.unobserve(el);
                // Anything already on screen when it arrives is a card the section refresh rebuilt
                // underneath the reader — show it as it is. Only off-screen arrivals get the reveal.
                if (en.isIntersecting) el.classList.add('hfx-reveal', 'is-in');
                else { el.classList.add('hfx-reveal'); io.observe(el); }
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
        candidates.forEach((el, i) => {
            if (el.classList.contains('hfx-reveal') || el.dataset.hfxWait) return;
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

    /**
     * The hero rests when nobody is there (12-28, the owner: "improve performance and optimization for hero pages"; the
     * rule on openvibe.design/rules: a home page at rest does nothing). Measured on openvibe.live, 15 s after opening and
     * then 10 s untouched: twelve cards drifting (five below the screen), the headline turning, 367 ms of style work and
     * 42 layouts.
     *   - Someone is here while they point, touch, scroll, press a key or move the focus, and for the first seconds after
     *     the page opens. REST_MS after the last of those the hero rests (data-fx-rest on .hero) and it wakes at the next.
     *   - Resting, every endless animation in the hero stops in a pose it reaches anyway: one that ends its round within
     *     ROUND_MS finishes it (the live dot's ring fades out), a slow one (a card's drift) slows down and holds where it
     *     is. Waking, it goes on from that very pose and speeds back up, so nothing jumps.
     *   - What is off the screen holds at once, someone here or not (the cards below the fold).
     *   - The sparks hold their last frame (startSparks), and app-home.js turns no headline, swaps no card and changes no
     *     background frame while the hero rests (_heroResting).
     * Motion Off never gets here (nothing moves). Rates are relative, so Calm's slower pace (theme-loader) is kept.
     */
    const REST_MS = 8000, ROUND_MS = 2500;
    let restHero = null, restIo = null, restQueued = 0, resting = false, restTimer = 0, restLast = Date.now();
    const loopState = new WeakMap(), shown = new WeakMap(), loopNames = new WeakMap(), watched = new Set();
    function rampLoop(a, s, steps, then) {
        clearTimeout(s.k);
        const next = (i) => {
            if (i < steps.length) { a.updatePlaybackRate(s.rate * steps[i]); s.k = setTimeout(next, 120, i + 1); }
            else { s.k = 0; if (then) then(); }
        };
        next(0);
    }
    // Holds the animation where it is now: its last round ends here, and it keeps that pose.
    function holdLoop(a) { const t = a.effect.getTiming(); a.effect.updateTiming({ iterations: Math.max(0, (a.currentTime - t.delay) / t.duration), fill: 'forwards' }); }
    function stopLoop(a, seen) {
        let s = loopState.get(a);
        if (!s) loopState.set(a, s = { rate: a.playbackRate, fill: a.effect.getTiming().fill, k: 0, rest: false });
        if (s.rest) { if (!seen && s.k) { clearTimeout(s.k); s.k = 0; holdLoop(a); } return; }
        s.rest = true;
        const t = a.effect.getTiming(), at = (a.currentTime - t.delay) / t.duration, n = Math.max(1, Math.ceil(at));
        if (!seen) { clearTimeout(s.k); s.k = 0; holdLoop(a); }
        else if ((n - at) * t.duration <= ROUND_MS * Math.abs(s.rate || 1)) { clearTimeout(s.k); s.k = 0; a.updatePlaybackRate(s.rate); a.effect.updateTiming({ iterations: n, fill: 'forwards' }); }
        else rampLoop(a, s, [0.6, 0.3, 0.12], () => holdLoop(a));
    }
    function goLoop(a) {
        const s = loopState.get(a);
        if (!s || !s.rest) return;
        s.rest = false;
        // A slowdown still under way stops here: left running, it went on to hold the drift although someone is back.
        clearTimeout(s.k); s.k = 0;
        const now = a.currentTime, still = a.playState === 'finished' || a.playbackRate !== s.rate;
        a.effect.updateTiming({ iterations: Infinity, fill: s.fill });
        a.currentTime = now;   // a finished animation would otherwise jump to where its clock is now
        if (still) rampLoop(a, s, [0.3, 0.65, 1]);   // one still finishing its round goes on at its pace
        else a.updatePlaybackRate(s.rate);   // a slower rate asked for but not drawn yet (woken in the same moment) is taken back
    }
    function syncLoops() {
        restQueued = 0;
        const hero = restHero;
        if (!hero || !hero.isConnected) return;
        watched.forEach((el) => { if (!el.isConnected) { watched.delete(el); if (restIo) restIo.unobserve(el); } });
        for (const a of hero.getAnimations({ subtree: true })) {
            const s = loopState.get(a), t = a.effect && a.effect.getTiming();
            if (!a.animationName || a.currentTime == null || !(t.duration > 0) || !((s && s.rest) || t.iterations === Infinity)) continue;
            const el = a.effect.target;
            if (restIo && !watched.has(el)) { watched.add(el); restIo.observe(el); }
            const seen = shown.get(el) !== false;
            try { if (resting || !seen) stopLoop(a, seen); else goLoop(a); } catch { /* gone mid-way: nothing to hold */ }
        }
    }
    const queueLoops = () => { if (!restQueued) restQueued = setTimeout(syncLoops, 50); };
    function setRest(on) {
        resting = on;
        restHero.toggleAttribute('data-fx-rest', on);
        restHero.dispatchEvent(new Event('hfx-rest'));
        syncLoops();
    }
    function restCheck() {
        const left = restLast + REST_MS - Date.now();
        restTimer = left > 0 ? setTimeout(restCheck, left) : 0;
        if (left <= 0 && !resting && restHero) setRest(true);
    }
    function someoneHere() {
        restLast = Date.now();
        if (resting && restHero) setRest(false);
        if (!restTimer) restTimer = setTimeout(restCheck, REST_MS);
    }
    function attachHeroRest() {
        const hero = document.querySelector('#page-home .hero');
        if (!hero || hero === restHero || typeof hero.getAnimations !== 'function') return;
        if (!restHero) ['pointermove', 'pointerdown', 'touchstart', 'wheel', 'scroll', 'keydown', 'focusin'].forEach((ev) => window.addEventListener(ev, someoneHere, { passive: true, capture: true }));
        restHero = hero;
        if (restIo) restIo.disconnect();
        watched.clear();
        restIo = 'IntersectionObserver' in window ? new IntersectionObserver((es) => { for (const e of es) shown.set(e.target, e.isIntersecting); queueLoops(); }) : null;
        // A card drawn later (the collage arrives with its data, a new board) starts its loop: resting, it holds too. Only
        // the first start of a name on an element is news (the app row's glides start the same ones every few seconds).
        hero.addEventListener('animationstart', (e) => {
            const names = loopNames.get(e.target) || new Set(), name = e.animationName + (e.pseudoElement || '');
            if (names.has(name)) return;
            loopNames.set(e.target, names.add(name));
            queueLoops();
        });
        hero.toggleAttribute('data-fx-rest', resting);
        someoneHere();
        queueLoops();
    }

    function boot() {
        attachHeroPointer();
        attachViewportAnimations(); attachCountUp(); attachTilt();
        const apply = () => { if (onHome()) { attachHeroRest(); startSparks(); attachReveal(); } else if (sparksStop) sparksStop(); };
        apply();
        const page = document.getElementById('page-home');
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
