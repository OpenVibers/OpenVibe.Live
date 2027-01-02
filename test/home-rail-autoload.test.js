'use strict';
// The home's sideways rails load by themselves (the owner, 2026-11-01: "load more is really dumb because it's like
// horizontal, so you can't even see it load in … make it automatic, lazy load"). Catch up's grids scroll sideways
// (features/home.css), at every width since 12-15 (it was phones only; the owner on the desktop home: "a lot of sections
// missing navigation arrows"); a rail has no "Load more" button: two placeholder cards sit at its end, and when the
// reader swipes or steps to within about a card of them the next batch loads in their place. When none are left, the
// rail ends with a "View all" card. Where there is a mouse the rail gets the shared arrows (ov-rail.js), which wrap it in
// a box; the end card still finds its section's link. A grid outside Catch up keeps its button.
//   node test/home-rail-autoload.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'home.css'), 'utf8');

/** One top-level function's source, by name (app-home.js is a browser script with no exports). */
function fn(name) {
    const at = src.indexOf(`function ${name}(`);
    assert.ok(at >= 0, `${name} is in app-home.js`);
    let depth = 0;
    for (let i = src.indexOf('{', at); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}
const batch = /const HOME_RAIL_BATCH = (\d+);/.exec(src);
const arrowsMq = /const HOME_RAIL_ARROWS_MQ = '([^']+)';/.exec(src);
assert.ok(arrowsMq && /hover: hover/.test(arrowsMq[1]) && /pointer: fine/.test(arrowsMq[1]), 'arrows where there is a mouse');
assert.ok(batch, 'the batch size is named');

function page(overflowX, { mouse = false } = {}) {
    const box = overflowX === 'auto' ? 'home-catchup' : 'elsewhere';
    const { window, document } = parseHTML(`<!doctype html><html><body><div id="${box}">
<div class="section-header" id="vods-header"><h2><i></i> Recent VODs<small class="section-kicker">full streams</small></h2><a href="/content?type=vods" class="section-action">View all</a></div>
<div class="stream-grid" id="grid"><a class="stream-card">1</a><a class="stream-card">2</a><a class="stream-card">3</a><a class="stream-card">4</a></div>
<div id="pager" style="display:none"></div></div></body></html>`);
    // Sideways is where the grid is (homeRailSideways), never its computed style; the media query only says "a mouse".
    window.matchMedia = (q) => ({ matches: mouse && q === arrowsMq[1] });
    // The shared rail, as ov-rail.js does it: the grid goes into an .ov-rail box.
    const attached = [];
    window.OVRail = { attach(track, opts) { attached.push(opts && opts.label); if (track.parentElement.classList.contains('ov-rail')) return; const r = document.createElement('div'); r.className = 'ov-rail'; track.before(r); r.appendChild(track); } };
    const observed = [];
    class IO {
        constructor(cb, opts) { this.cb = cb; this.opts = opts; observed.push(this); }
        observe(el) { this.el = el; }
        disconnect() { this.off = true; }
        fire() { this.cb([{ isIntersecting: true, target: this.el }]); }
    }
    const calls = [];
    const ctx = {
        window, document, IntersectionObserver: IO, Promise, Math, Number, String,
        styleReads: 0,
        getComputedStyle() { ctx.styleReads++; return { overflowX }; },
        handleLinkClick: () => false,
        _homeRailCols: () => 1,
        _narrow: true,
    };
    ctx.window.loadHomeRecentVods = (o) => { calls.push(o); return Promise.resolve(); };
    ctx.OVRail = window.OVRail;   // a page script's globals are window's
    vm.createContext(ctx);
    vm.runInContext(`const HOME_RAIL_BATCH = ${batch[1]};\nconst HOME_RAIL_ARROWS_MQ = '${arrowsMq[1]}';\n${fn('homeRailSideways')}\n${fn('homeRailHeader')}\n${fn('homeRailArrows')}\n${fn('homeRailTail')}\n${fn('homeRailBind')}\n${fn('homeRailKnownCols')}\n${fn('homeRailAutofill')}\n${fn('_homeRailCols')}\n${fn('renderHomePagination')}\nthis.renderHomePagination = renderHomePagination;`, ctx);
    const rail = { grid: document.getElementById('grid'), loader: 'loadHomeRecentVods', shown: 4, total: 852 };
    return { ctx, document, rail, observed, calls, attached };
}

(async () => {
    // A sideways rail: no button, two placeholders, and the next batch when the reader nears them.
    {
        const { ctx, document, rail, observed, calls } = page('auto');
        ctx.renderHomePagination('pager', rail);
        const pager = document.getElementById('pager');
        assert.strictEqual(pager.style.display, 'none', 'a sideways rail has no Load more button');
        assert.strictEqual(pager.innerHTML, '');
        const skel = document.querySelectorAll('#grid > .home-rail-skel');
        assert.strictEqual(skel.length, 2, 'two placeholder cards at the end');
        assert.strictEqual(skel[0].getAttribute('aria-hidden'), 'true', 'placeholders are not read out');
        assert.strictEqual(document.querySelector('#grid').lastElementChild.className, 'home-rail-tail home-rail-skel', 'they come after the cards');
        const io = observed[observed.length - 1];
        assert.strictEqual(io.opts.root, rail.grid, 'watched against the rail itself, not the page');
        assert.match(io.opts.rootMargin, /^0px \d+% 0px 0px$/, 'a little ahead of the reader');
        assert.strictEqual(io.el, skel[0]);
        const pulsing = () => [...skel].filter((s) => s.classList.contains('is-loading')).length;
        assert.strictEqual(pulsing(), 0, 'waiting placeholders stand still');
        io.fire();
        assert.strictEqual(pulsing(), skel.length, 'they pulse once their cards are on the way');
        io.fire();   // a second sighting while the first batch loads asks for nothing more
        assert.deepStrictEqual(calls.map((c) => c.more), [Number(batch[1])], 'one batch at a time');
        await Promise.resolve(); await Promise.resolve();
        // The loader appended its cards and rendered the pager again: the old tail goes, a new one follows the new cards.
        rail.shown = 10;
        ctx.renderHomePagination('pager', rail);
        assert.strictEqual(document.querySelectorAll('#grid > .home-rail-tail').length, 2, 'one tail, never two');
        assert.ok(observed[observed.length - 2].off, 'the old watcher stops');
        // The last few: a batch never asks for more than are left.
        rail.shown = 850;
        ctx.renderHomePagination('pager', rail);
        observed[observed.length - 1].fire();
        assert.strictEqual(calls[calls.length - 1].more, 2);
        assert.strictEqual(document.querySelectorAll('#grid > .home-rail-skel').length, 2);
        // All in: no placeholders, and the rail ends with "View all" to the section's own page.
        rail.shown = 852;
        ctx.renderHomePagination('pager', rail);
        assert.strictEqual(document.querySelectorAll('#grid > .home-rail-skel').length, 0);
        const end = document.querySelector('#grid > .home-rail-end');
        assert.ok(end && end.getAttribute('href') === '/content?type=vods' && /View all/.test(end.textContent), 'the end card is View all');
    }
    // A rail recovers after a loader error, whether it throws immediately or rejects after returning.
    for (const mouse of [false, true]) {
        for (const synchronous of [true, false]) {
            const { ctx, document, rail, observed, calls } = page('auto', { mouse });
            const failure = new Error('fixture loader fails');
            ctx.window.loadHomeRecentVods = (o) => {
                calls.push(o);
                if (synchronous) throw failure;
                return Promise.reject(failure);
            };
            ctx.renderHomePagination('pager', rail);
            const io = observed[observed.length - 1];
            const pulsing = () => document.querySelectorAll('#grid > .home-rail-skel.is-loading').length;
            let escaped;
            try { io.fire(); } catch (e) { escaped = e; }
            await new Promise((r) => setImmediate(r));
            assert.strictEqual(rail.loading, false, 'a failed rail loader leaves the rail able to retry');
            assert.strictEqual(pulsing(), 0, 'failed placeholders stop pulsing');
            assert.strictEqual(escaped, undefined, 'a loader error does not escape the observation callback');

            // A fresh sighting retries, but another sighting while the retry is pending cannot start another batch.
            let finish;
            ctx.window.loadHomeRecentVods = (o) => {
                calls.push(o);
                return new Promise((r) => { finish = r; });
            };
            io.fire();
            assert.strictEqual(rail.loading, true);
            assert.strictEqual(pulsing(), 2);
            io.fire();
            assert.deepStrictEqual(calls.map((c) => c.more), [Number(batch[1]), Number(batch[1])]);
            finish();
            await new Promise((r) => setImmediate(r));
            assert.strictEqual(rail.loading, false);
            assert.strictEqual(pulsing(), 0);
        }
    }
    // With a mouse: the shared arrows, named after the section (not its kicker), and the end card still finds the link.
    {
        const { ctx, document, rail, attached } = page('auto', { mouse: true });
        ctx.renderHomePagination('pager', rail);
        assert.deepStrictEqual(attached, ['Recent VODs'], 'the rail gets its arrows, named for the section');
        assert.ok(document.getElementById('grid').parentElement.classList.contains('ov-rail'));
        rail.shown = 852;
        ctx.renderHomePagination('pager', rail);
        const end = document.querySelector('#grid > .home-rail-end');
        assert.ok(end && end.getAttribute('href') === '/content?type=vods', 'View all through the rail\'s box');
    }
    // A touch screen swipes: no arrows, no box (no mask over its cards).
    {
        const { ctx, rail, attached } = page('auto');
        ctx.renderHomePagination('pager', rail);
        assert.deepStrictEqual(attached, []);
    }
    // A grid outside Catch up keeps its button and gets no tail.
    {
        const { ctx, document, rail } = page('visible');
        ctx.renderHomePagination('pager', rail);
        assert.strictEqual(document.getElementById('pager').style.display, 'block');
        assert.strictEqual(ctx.styleReads, 0, 'the pager reads no computed style (11-20: 240 ms at 4x)');
        assert.match(document.getElementById('pager').innerHTML, /class="home-load-more"/);
        assert.strictEqual(document.querySelectorAll('#grid > .home-rail-tail').length, 0);
    }
    // The styles: the tail shows only in a sideways rail, the placeholders keep still for reduced motion, and the density
    // control's column clamp never squeezes a rail's cards.
    assert.match(css, /\.home-rail-tail \{ display: none; \}/);
    // Catch up's grids scroll sideways at every width: the rule is at the stylesheet's top level, inside no media query.
    const at = css.indexOf('#home-catchup .stream-grid, #home-catchup .home-pastes-list {\n    display: grid; grid-auto-flow: column;');
    assert.ok(at > 0, 'the rail rule');
    let depth = 0;
    for (const ch of css.slice(0, at).replace(/\/\*[\s\S]*?\*\//g, '')) { if (ch === '{') depth++; else if (ch === '}') depth--; }
    assert.strictEqual(depth, 0, 'at every width, not inside a media query');
    assert.match(css.slice(at, at + 600), /overflow-x: auto/);
    // A wider screen: the cards in view are the reader's choice or 3, 4, 5 by width, and the density control reads that.
    assert.match(css, /--rail-n: var\(--ovd-cols, 3\);[^}]*grid-auto-columns: calc\(\(100% - \(var\(--rail-n\) - 1\) \* var\(--rail-gap\)\) \/ var\(--rail-n\)\);/);
    assert.match(css, /@media \(min-width: 1100px\) \{ #home-catchup \.stream-grid, #home-catchup \.home-pastes-list \{ --rail-n: var\(--ovd-cols, 4\); \} \}/);
    const density = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'ov-density.js'), 'utf8');
    assert.ok(/const rail = typeof cs\.getPropertyValue === 'function' \? parseInt\(cs\.getPropertyValue\('--rail-n'\), 10\) : 0;\s*if \(rail > 0\) return Math\.max\(1, Math\.min\(max, rail\)\);/.test(density), 'the per-row control counts a rail\'s cards in view, not its implicit columns');
    assert.match(css, /#home-catchup \.stream-grid > \.home-rail-tail, #home-catchup \.home-pastes-list > \.home-rail-tail \{ display: flex; \}/);
    assert.doesNotMatch(css, /\.home-rail-skel \{ animation: none/, 'the placeholder shimmers under Calm too (slower, by the loader)');
    // Endless pulses in parts of the page nobody has reached had it restyled 60 times a second for as long as it was open: the pulse
    // belongs to loading, on every rule that uses it.
    const pulses = [...css.matchAll(/([^{}]*)\{[^{}]*animation:\s*homeRailPulse[^{}]*\}/g)].map((m) => m[1].trim().split('\n').pop());
    assert.ok(pulses.length >= 1, 'the pulse is still there');
    for (const sel of pulses) for (const one of sel.split(',')) assert.match(one, /\.is-loading\s*$/, `${one.trim()} pulses only while loading`);
    assert.match(css, /#home-catchup \.stream-grid\[data-ovd-cols\], #home-catchup \.home-pastes-list\[data-ovd-cols\] \{ grid-template-columns: none !important; \}/);
    // Recent Pastes rides the same rail (on a phone it was two cards a row with "Load 2 more", 2026-11-02).
    assert.match(css, /#home-catchup \.stream-grid, #home-catchup \.home-pastes-list \{\n\s+display: grid; grid-auto-flow: column;/);
    // A section passed over in a fling is shown: the observer counts "scrolled past", and a pause in scrolling sweeps.
    const fx = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'home-fx.js'), 'utf8');
    assert.ok(fx.includes('en.isIntersecting || en.boundingClientRect.bottom < 0'), 'scrolled past counts as seen');
    assert.ok(/window\.addEventListener\('scroll', \(\) => \{\s+clearTimeout\(settle\);/.test(fx), 'a pause in scrolling shows what is still waiting');
    console.log('home rail autoload: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
