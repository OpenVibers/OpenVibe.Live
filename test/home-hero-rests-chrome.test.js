'use strict';
// The home's hero rests when nobody is there (12-28, the owner: "improve performance and optimization for hero pages";
// openvibe.design/rules: a home page at rest does nothing). On openvibe.live, 15 s after opening and 10 s untouched, twelve
// collage cards still drifted (five of them below the screen) and the live dot's ring pulsed. In real Chrome, with the
// home's own styles, home-fx.js and app-home.js's collage:
//   - 1280 px: the cards drift while someone is there; untouched, after a few seconds, nothing in the hero runs, every
//     card holds one pose, the ring has finished its round (faded out), and the page does almost no style or layout
//     work; a mouse move wakes it at once, from the very pose it rested in (no jump);
//   - scrolled, a card off the screen holds while the ones on it drift;
//   - 390 px: the same rest, woken by a touch;
//   - wake-while-rest-ramp-pending: someone comes back in the very moment the hero starts to rest, before its first
//     slowdown is drawn: the drift goes on at its own pace (it used to finish the slowdown anyway and stop, awake);
//     and woken once the slowdown is drawn, it speeds back up. The page's clock is frozen there (Date.now and
//     setTimeout move only when the test moves them), so the moment is exact.
//   node test/home-hero-rests-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-hero-rests-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');

// app-home.js's collage, as the page runs it (from its section heading to the next), with the few globals it uses.
const home = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const from = home.indexOf('// ── Hero floating thumbnail collage'), to = home.indexOf('// ── Hero data:');
assert.ok(from > 0 && to > from, 'the collage section of app-home.js');
// Resting, app-home.js starts no headline turn, no new background frame and no card swap (the one under way finishes).
assert.strictEqual((home.match(/document\.hidden \|\| _heroResting\(\)\) return;/g) || []).length, 2, 'the headline and the background wait while the hero rests');
assert.match(home, /\|\| heroEl\.hasAttribute\('data-fx-rest'\)\)\) return;/, 'the collage swaps no card while the hero rests');
const collage = `const esc = (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';'), ovImgW = (u) => u, OV_IMG_RETRY = '', handleLinkClick = () => {};
${home.slice(from, to)}
renderHeroCollage(Array.from({ length: 12 }, (_, i) => ({ kind: 'paste', title: 'Paste ' + i, text: 'console.log(' + i + ')', href: '/p/' + i })));`;

// The page's ov.load, as the web runtime does it for a feature of one script: home-fx.js asks for 'homeRest' (home-rest.js) once the
// home shows, so the rest is not on the first load (perf-budget); the test sees what it asked for.
const features = JSON.parse(fs.readFileSync(path.join(root, 'public/features.json'), 'utf8')).features;
assert.deepStrictEqual(features.homeRest && features.homeRest.js, ['/js/home-rest.js'], 'the homeRest feature is home-rest.js');
assert.ok(!features.home.js.includes('/js/home-rest.js'), 'and the home does not load it first');
const LOADER = `<script>window.ovAsked = []; window.ov = { load(name) {
    window.ovAsked.push(name);
    return new Promise((ok, no) => { const s = document.createElement('script'); s.src = '/js/' + { homeRest: 'home-rest.js' }[name]; s.onload = ok; s.onerror = no; document.head.append(s); });
} };</script>`;
// The site's stylesheets: a card's animation ends, nothing in the collage moves for ever.
for (const f of ['style.css', 'home-fx.css', 'features/home.css']) {
    const css = fs.readFileSync(path.join(root, 'public/css', f), 'utf8');
    for (const rule of css.match(/\.hero-float(?![-\w])[^{}]*\{[^}]*\}/g) || []) assert.ok(!/animation[^;]*infinite/.test(rule), `${f}: a card of the collage drifts for ever: ${rule.slice(0, 120)}`);
}
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{color-scheme:dark;--bg-primary:#0d1017;--bg-secondary:#121621;--bg-tertiary:#1b2030;--bg-card:#151923;--border:#343947;--text-primary:#f0f2f6;--text-secondary:#c3c8d4;--text-muted:#8b93a6;--accent:#2dd4bf}body{margin:0;background:var(--bg-primary);color:var(--text-primary);font:15px "DejaVu Sans",system-ui}</style>
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/home.css"><link rel="stylesheet" href="/css/home-fx.css">
<style>/* The site's own cards come in and stand still since 2027-01-01 (checked below): the drift they had is this page's, a slow endless
  animation for the rest to hold and wake. */
  .hero-float { animation: heroFloatIn .9s var(--in-delay, 0s) forwards, heroFloat3d var(--dur, 14s) ease-in-out var(--delay, 0s) infinite alternate !important; }
  @keyframes heroFloat3d { 0% { transform: translate3d(-4px, -9px, 0) rotate(var(--rot, -2deg)) scale(var(--depth-scale, 1)); } 50% { transform: translate3d(5px, 3px, 0) rotate(calc(var(--rot, -2deg) * 0.3)) scale(var(--depth-scale, 1)); } 100% { transform: translate3d(3px, 9px, 0) rotate(calc(var(--rot, -2deg) * -0.6)) scale(var(--depth-scale, 1)); } }</style>
</head><body><section id="page-home" class="page active"><div class="container">
<div class="hero" data-fx-viewport>
  <div class="hero-collage" id="hero-collage" aria-hidden="true"></div>
  <div class="hero-scrim" aria-hidden="true"></div>
  <div class="hero-content"><h1>OpenVibe.Live</h1><p class="hero-tagline">Go live from your browser.</p>
    <div class="hero-stats" id="hero-stats"><section class="hsd-now"><h3><span class="hsd-pulse" aria-hidden="true"></span>Right now</h3></section></div>
  </div>
</div>
<div style="height:2400px"></div>
</div></section>
<script src="/js/collage.js"></script>${LOADER}<script src="/js/home-fx.js"></script></body></html>`;

// A clock the test moves: Date.now stands still and a setTimeout runs only in __tick(ms, until), which stops after the
// first timer that makes until() true.
const CLOCK = `<script>(() => {
    let now = Date.now(), seq = 0;
    const q = new Map();
    Date.now = () => now;
    window.setTimeout = (f, ms, ...args) => { q.set(++seq, { at: now + (Number(ms) || 0), f, args }); return seq; };
    window.clearTimeout = (id) => { q.delete(id); };
    window.__tick = (ms, until) => {
        const end = now + ms;
        for (;;) {
            let id = 0, t = null;
            for (const [k, v] of q) if (v.at <= end && (!t || v.at < t.at)) { id = k; t = v; }
            if (!t) break;
            q.delete(id); now = Math.max(now, t.at);
            t.f(...t.args);
            if (until && until()) return;
        }
        now = end;
    };
})();</script>`;
const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    if (url === '/clock') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html.replace('<script src="/js/collage.js">', CLOCK + '<script src="/js/collage.js">')); }
    if (url === '/js/collage.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(collage); }
    const file = { '/css/style.css': 1, '/css/features/home.css': 1, '/css/home-fx.css': 1, '/js/home-fx.js': 1, '/js/home-rest.js': 1 }[url] && path.join(root, 'public', url);
    if (!file) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': url.endsWith('.css') ? 'text/css' : 'application/javascript' });
    res.end(fs.readFileSync(file));
});
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// What runs in the hero, the cards' poses, and the ring's look.
const LOOK = `(() => {
    const hero = document.querySelector('#page-home .hero');
    const running = hero.getAnimations({ subtree: true }).filter((a) => a.playState === 'running');
    const cards = [...document.querySelectorAll('#hero-collage .hero-float')].map((c) => {
        const r = c.getBoundingClientRect(), a = c.getAnimations().find((x) => x.animationName === 'heroFloat3d');
        return { on: r.bottom > 0 && r.top < innerHeight, pose: getComputedStyle(c).transform, state: a ? a.playState : 'none' };
    });
    const ring = document.querySelector('#hero-stats .hsd-pulse');
    return { rest: hero.hasAttribute('data-fx-rest'), running: running.length, names: [...new Set(running.map((a) => a.animationName || 'script'))],
        cards, ring: ring ? getComputedStyle(ring, '::after').opacity : null };
})()`;
const numbers = (m) => (m.match(/-?[\d.]+(e-?\d+)?/g) || []).map(Number);
const near = (a, b) => { const x = numbers(a), y = numbers(b); return x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) < 0.6); };

async function restsUntouched(p, width) {
    // Untouched: REST_MS (8 s), then a drift slows for about 0.4 s and a ring ends its round (≤ 2.5 s).
    await pause(11500);
    const rest = await p.evaluate(LOOK);
    assert.strictEqual(rest.running, 0, `${width}: nothing in the hero runs at rest (${rest.names.join(', ')})`);
    assert.ok(rest.rest, `${width}: untouched, the hero rests`);
    assert.strictEqual(rest.ring, '0', `${width}: the live dot's ring finished its round and is gone`);
    const a = await p.metrics();
    await pause(4000);
    const z = await p.metrics();
    const later = await p.evaluate(LOOK);
    assert.deepStrictEqual(later.cards.map((c) => c.pose), rest.cards.map((c) => c.pose), `${width}: every card holds its pose`);
    const styles = z.RecalcStyleCount - a.RecalcStyleCount, layouts = z.LayoutCount - a.LayoutCount;
    assert.ok(styles <= 2 && layouts <= 2, `${width}: 4 s at rest: ${styles} style passes, ${layouts} layouts`);
    return { rest, styles, layouts };
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-hero-rests-')) });
    try {
        const context = await browser.newContext();
        const wide = await h.openPage(browser, context, { width: 1280, height: 860 });
        await wide.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await wide.goto(base, { maxMs: 8000 });
        const awake = await wide.evaluate(LOOK);
        assert.strictEqual(awake.cards.length, 12, 'twelve cards');
        assert.ok(!awake.rest && awake.cards.filter((c) => c.on).every((c) => c.state === 'running'), 'just opened, the cards drift');
        await h.eventually(async () => assert.deepStrictEqual(await wide.evaluate('[window.ovAsked, typeof window.ovHeroRest]'), [['homeRest'], 'function']), { timeout: 4000 });
        const { rest, styles, layouts } = await restsUntouched(wide, 1280);

        // A mouse move wakes it at once, from the pose it rested in.
        await wide.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 300 });
        const woken = await wide.evaluate(LOOK);
        assert.ok(!woken.rest, 'a mouse move wakes the hero');
        woken.cards.forEach((c, i) => {
            assert.ok(near(c.pose, rest.cards[i].pose), `card ${i} goes on from its pose (${rest.cards[i].pose} → ${c.pose})`);
            assert.strictEqual(c.state, 'running', `card ${i} drifts again`);
        });
        await pause(900);
        const moved = await wide.evaluate(LOOK);
        assert.ok(moved.cards.some((c, i) => c.pose !== rest.cards[i].pose), 'and moves on');

        // Someone scrolling: a card off the screen holds, the ones on it drift.
        await wide.evaluate('window.scrollTo(0, 380)');
        await pause(400);
        const scrolled = await wide.evaluate(LOOK);
        const off = scrolled.cards.filter((c) => !c.on), on = scrolled.cards.filter((c) => c.on);
        assert.ok(off.length && on.length, `some cards left the screen (${off.length}) and some stayed (${on.length})`);
        assert.ok(off.every((c) => c.state !== 'running'), 'what is off the screen does not animate');
        assert.ok(on.every((c) => c.state === 'running'), 'what is on it does, while someone is there');
        await wide.close();

        // wake-while-rest-ramp-pending, then the same once the slowdown is drawn.
        const clocked = await h.openPage(browser, context, { width: 1280, height: 860 });
        await clocked.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await clocked.goto(base + 'clock', { maxMs: 8000 });
        await h.eventually(async () => assert.strictEqual(await clocked.evaluate('typeof window.ovHeroRest'), 'function'), { timeout: 4000 });
        const DRIFTS = `[...document.querySelectorAll('#hero-collage .hero-float')].flatMap((c) => c.getAnimations().filter((a) => a.animationName === 'heroFloat3d'))`;
        const FRAMES = 'new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))';
        for (const drawn of [false, true]) {
            const at = await clocked.evaluate(`(async () => {
                const hero = document.querySelector('#page-home .hero');
                __tick(20000, () => hero.hasAttribute('data-fx-rest'));
                const rest = hero.hasAttribute('data-fx-rest'), asked = ${DRIFTS}.filter((a) => a.pending).length;
                ${drawn ? `await ${FRAMES};` : ''}
                const slowed = ${DRIFTS}.filter((a) => a.playbackRate < 1).length;
                window.dispatchEvent(new FocusEvent('focusin'));
                return { rest, asked, slowed, awake: !hero.hasAttribute('data-fx-rest') };
            })()`);
            const name = drawn ? 'woken after the slowdown is drawn' : 'wake-while-rest-ramp-pending';
            assert.ok(at.rest && at.awake, `${name}: it rested, and the focus woke it`);
            assert.ok(at.asked > 0, `${name}: a drift was slowing down (${at.asked})`);
            assert.ok(drawn ? at.slowed > 0 : at.slowed === 0, `${name}: ${at.slowed} drifts drawn slower when it woke`);
            const after = await clocked.evaluate(`(async () => {
                __tick(1500);
                await ${FRAMES};
                return ${DRIFTS}.map((a) => { const r = a.effect.target.getBoundingClientRect();
                    return { on: r.bottom > 0 && r.top < innerHeight, state: a.playState, rate: a.playbackRate, endless: a.effect.getTiming().iterations === Infinity }; });
            })()`);
            const on = after.filter((d) => d.on);
            assert.ok(on.length > 0, `${name}: cards on the screen`);
            on.forEach((d, i) => assert.deepStrictEqual({ state: d.state, rate: d.rate, endless: d.endless }, { state: 'running', rate: 1, endless: true },
                `${name}: drift ${i} goes on at its own pace, awake`));
        }
        await clocked.close();

        const phone = await h.openPage(browser, context, { width: 390, height: 844 });
        await phone.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await phone.goto(base, { maxMs: 8000 });
        const small = await restsUntouched(phone, 390);
        await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y: 300 }] });
        await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const touched = await phone.evaluate(LOOK);
        assert.ok(!touched.rest, 'a touch wakes the hero');
        assert.strictEqual(touched.ring, '0', 'a finished live-dot ring does not restart on a touch');
        await phone.close();

        const errors = [...wide.state.errors, ...clocked.state.errors, ...phone.state.errors].filter((e) => e.source === 'exception');
        assert.deepStrictEqual(errors, [], 'no script errors');
        console.log(`home-hero-rests-chrome: at rest nothing runs in the hero (1280: ${styles} style passes, ${layouts} layouts in 4 s; 390: ${small.styles}, ${small.layouts}); it wakes in place`);
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
