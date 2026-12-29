/* OpenVibe.Live — the home hero at rest (home-rest.js, the "homeRest" feature in public/features.json). home-fx.js asks for
   it with ov.load once the home is shown, so none of it is on the home's first load: it matters only after REST_MS with
   nobody there (scripts/perf/check-budgets.js counts every script the first response names). */
(function () {
    'use strict';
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

    window.ovHeroRest = attachHeroRest;
})();
