'use strict';
// The first-paint subset of style.css (server/web/critical-css.js) and the shell swap (server/web/assets.js): a public
// route's first paint blocks only on the subset, the full style.css follows without blocking in the same place (so the
// final cascade is unchanged), every other route keeps style.css blocking, and the subset is a fraction of the file.
const assert = require('assert');
const fs = require('fs');
const critical = require('../server/web/critical-css');
const assets = require('../server/web/assets');

let pass = 0;
const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

// ── The parser and the extraction ──
{
    const css = `/* a comment { with braces } */
:root { --x: 1; }
html { color: red; }
.keep, .other:is(.a, .b) { color: blue; animation: spin 1s linear; }
.drop { color: green; animation: fade 1s; }
@media (max-width: 600px) { .keep { padding: 1px; } .drop { padding: 2px; } }
@media print { .drop { display: none; } }
@supports (display: grid) { .keep { display: grid; } }
@keyframes spin { from { transform: rotate(0); } to { transform: rotate(1turn); } }
@keyframes fade { from { opacity: 0; } to { opacity: 1; } }
.str::after { content: "}{"; }`;
    assert.deepStrictEqual(critical.splitSelectors('.keep, .other:is(.a, .b), [x=","] y'), ['.keep', '.other:is(.a, .b)', '[x=","] y']);
    const nodes = critical.parse(css);
    assert.strictEqual(nodes.filter((n) => n.type === 'rule').length, 5, 'top-level rules, a string with braces included');
    const out = critical.extract(css, ['.keep', '.str::after']);
    assert.ok(out.includes(':root { --x: 1; }') && out.includes('html { color: red; }'), 'document-level rules always');
    assert.ok(out.includes('.keep, .other:is(.a, .b) { color: blue;'), 'a rule naming a wanted selector, whole');
    assert.ok(!out.includes('.drop'), 'nothing else');
    assert.match(out, /@media \(max-width: 600px\) \{\n\.keep \{ padding: 1px; \}\n\}/, 'inside its @media, only the kept rule');
    assert.ok(!out.includes('@media print'), 'an @media left empty is dropped');
    assert.ok(out.includes('@supports (display: grid)'), '@supports kept with its rule');
    assert.ok(out.includes('@keyframes spin') && !out.includes('@keyframes fade'), 'only the keyframes kept rules animate with');
    assert.ok(out.includes('content: "}{"'), 'strings survive');
    ok('extract keeps wanted and document-level rules in their @media/@supports, and only their keyframes');
}

// ── The real style.css ──
const core = critical.core();
assert.ok(core && core.css.length > 1000, 'a subset is built from the committed selector list');
assert.ok(core.bytes < core.from * 0.3, `the subset is a fraction of style.css (${core.bytes} of ${core.from})`);
assert.match(core.hash, /^[0-9a-f]{12}$/);
assert.ok(core.css.includes(':root'), 'the theme variables are in it');
{
    const listed = JSON.parse(fs.readFileSync(critical.SELECTORS, 'utf8')).selectors;
    const inFile = new Set();
    const walk = (list) => { for (const n of list) { if (n.type === 'rule') critical.splitSelectors(n.selector).forEach((s) => inFile.add(s)); else if (n.type === 'block') walk(n.children); } };
    walk(critical.parse(fs.readFileSync(critical.STYLE, 'utf8')));
    const stale = listed.filter((s) => !inFile.has(s));
    // A renamed or removed rule leaves its selector behind: harmless, but a list this stale should be regenerated.
    assert.ok(stale.length <= listed.length * 0.1, `critical-selectors.json is stale (${stale.length} of ${listed.length} no longer in style.css): run node scripts/perf/critical-css.js`);
}
ok(`the subset of the real style.css is ${(100 * core.bytes / core.from).toFixed(0)}% of it, from a current selector list`);

// The home hero has its own overlay. Re-measuring it must not drop channel/chat first-paint rules when the full
// stylesheet is still loading: the player placeholder/loader must stay anchored and the chat input must not jump.
{
    const rules = (nodes) => nodes.flatMap((n) => n.type === 'rule' ? critical.splitSelectors(n.selector)
        : n.type === 'block' ? rules(n.children) : []);
    const firstPaint = new Set(rules(critical.parse(core.css)));
    for (const selector of ['.video-container', '.video-placeholder', '.video-placeholder.ovld-host > .ovld',
        '.stream-switch-overlay', '.ch-info-bar-top h2', '.global-chat-main .chat-input-area']) {
        assert.ok(firstPaint.has(selector), `${selector} remains in the shared channel/chat first-paint CSS`);
    }
    assert.ok(!firstPaint.has('.hero-apps'), 'the homepage-only hero row is not in the shared subset');
}
ok('channel player, loading overlay and chat input keep their first-paint CSS when the home overlay changes');

// ── The shell ──
const doc = assets.document('index.html').html;
const blockingLinks = (html) => [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"(?![^>]*media="print")[^>]*>/g)].map((m) => m[1]).filter((h) => !/noscript/.test(h));
for (const url of ['/', '/content', '/vods', '/clips', '/chat', '/search?q=x', '/@someone', '/vod/12', '/clip/7', '/rundown']) {
    const html = assets.renderRoute(doc, url);
    const head = html.slice(0, html.indexOf('</head>'));
    assert.ok(head.includes(`<link rel="stylesheet" href="/css/style.core.css?v=${core.hash}" data-ov-first-paint>`), `${url}: the subset blocks the first paint`);
    const full = /<link rel="stylesheet" href="(\/css\/style\.css\?v=[^"]+)" media="print" onload="this\.media='all';this\.onload=null">/.exec(head);
    assert.ok(full, `${url}: the full style.css follows without blocking`);
    assert.ok(head.indexOf('style.core.css') < head.indexOf(full[1]) && head.indexOf(full[1]) < head.indexOf('<meta name="ov-css-anchor">'), `${url}: in style.css's place in the cascade, before the feature stylesheets`);
    assert.ok(head.includes(`<noscript><link rel="stylesheet" href="${full[1]}"></noscript>`), `${url}: a no-JS copy`);
    assert.ok(!blockingLinks(head.replace(/<noscript>[\s\S]*?<\/noscript>/g, '')).some((h) => h.startsWith('/css/style.css')), `${url}: style.css itself no longer blocks`);
}
for (const url of ['/dashboard', '/broadcast', '/settings', '/admin', '/documentation', '/vod/12/edit', '/@someone/videos']) {
    const html = assets.renderRoute(doc, url);
    assert.ok(!html.includes('style.core.css'), `${url}: no subset`);
    assert.match(html, /<link rel="stylesheet" href="\/css\/style\.css\?v=[^"]+">/, `${url}: style.css blocks as before`);
}
ok('public routes block on the subset and load style.css after it in the same place; every other route is unchanged');

// A feature's deferCss (the home tour's styles, for content its script draws below the fold) arrives without blocking,
// in its place in the cascade; the home page's own and hero styles still block.
{
    const home = assets.renderRoute(doc, '/');
    const head = home.slice(0, home.indexOf('</head>'));
    const blocking = blockingLinks(head.replace(/<noscript>[\s\S]*?<\/noscript>/g, ''));
    assert.ok(!blocking.some((h) => h.startsWith('/css/home-tour.css')), 'the home tour does not block the first paint');
    assert.match(head, /<link rel="stylesheet" href="\/css\/home-tour\.css\?v=[^"]+" media="print" onload="this\.media='all';this\.onload=null" data-ov-feature-asset>/, 'it loads without blocking');
    assert.ok(blocking.some((h) => h.startsWith('/css/features/home.core.css')) && blocking.some((h) => h.startsWith('/css/home-fx.core.css')), 'the home layout\'s first screen and the hero styles still block, through their subsets');
    assert.ok(head.indexOf('/css/home-fx.css') < head.indexOf('/css/home-tour.css') && head.indexOf('/css/home-tour.css') < head.indexOf('<meta name="ov-css-anchor">'), 'in its place in the cascade');
}
ok('a feature\'s deferCss arrives without blocking, in its cascade place');

// The home's own first-paint subset of features/home.css (11-20: the last render-blocking file on the home, 21 KB
// brotli, about 120-180 ms after style.core.css): it blocks on "/" only, and the full home.css follows in its place.
{
    const home = critical.subset('/css/features/home.core.css');
    assert.ok(home && home.css.length > 1000, 'a home subset is built from the committed list');
    // It is cut from home.css and carries openvibe-shared's row files whole (critical.SUBSETS' whole): a fraction of all three.
    // (openvibe-shared v4.588.0 put the row's first pose, 3.7 KB, in ov-app-row.css for this very first screen.)
    const from = home.from + critical.SUBSETS['/css/features/home.core.css'].whole.reduce((n, f) => n + fs.statSync(f).size, 0);
    assert.ok(home.bytes < from * 0.3, `the home subset is a fraction of home.css and the Shared row files it carries (${home.bytes} of ${from})`);
    assert.ok(home.css.startsWith('/* Generated by server/web/critical-css.js from features/home.css'), 'it says where it came from');
    for (const sel of ['.hero-rotate', '.hero-apps', '.hero-primary', '.hero-tagline']) assert.ok(home.css.includes(sel), `the hero's ${sel} is in it`);
    assert.ok(home.css.includes('.ov-app-row'), "the row of apps is on the first screen: Shared's styles for it are in the subset");
    const listed = JSON.parse(fs.readFileSync(critical.HOME_SELECTORS, 'utf8')).selectors;
    const inFile = new Set();
    const walk = (list) => { for (const n of list) { if (n.type === 'rule') critical.splitSelectors(n.selector).forEach((x) => inFile.add(x)); else if (n.type === 'block') walk(n.children); } };
    walk(critical.parse(fs.readFileSync(critical.HOME, 'utf8')));
    const stale = listed.filter((x) => !inFile.has(x));
    assert.ok(stale.length <= listed.length * 0.15, `critical-home.json is stale (${stale.length} of ${listed.length} no longer in home.css): run node scripts/perf/critical-home-css.js`);
    // 12-23 (Ask 23): the Shipped card keeps its place from the first paint while it is empty and when shipped.js hides
    // it (the feed failed or had nothing). A feed that failed before the full home.css came, at 1280 px or on a touch
    // tablet, took the place away (the stats rose 68 px, then fell back): every rule that keeps it is in the subset.
    const keeps = [];
    const keepWalk = (list) => { for (const n of list) { if (n.type === 'rule' && critical.splitSelectors(n.selector).some((x) => /\.hero-latest(?::empty|\[hidden\])$/.test(x))) keeps.push(n.text.trim()); else if (n.type === 'block') keepWalk(n.children); } };
    keepWalk(critical.parse(fs.readFileSync(critical.HOME, 'utf8')));
    assert.ok(keeps.length >= 4, `home.css keeps the Shipped card's place, empty and hidden (${keeps.length})`);
    keeps.forEach((rule) => assert.ok(home.css.includes(rule), `the first paint keeps the Shipped card's place: ${rule}`));
    const page = assets.renderRoute(doc, '/');
    const head = page.slice(0, page.indexOf('</head>'));
    assert.ok(head.includes(`<link rel="stylesheet" href="/css/features/home.core.css?v=${home.hash}" data-ov-first-paint>`), 'the subset blocks on the home');
    const full = /<link rel="stylesheet" href="(\/css\/features\/home\.css\?v=[^"]+)" media="print" onload="this\.media='all';this\.onload=null" data-ov-feature-asset>/.exec(head);
    assert.ok(full, 'the full home.css follows without blocking, still the feature\'s own asset');
    assert.ok(head.indexOf('home.core.css') < head.indexOf(full[1]) && head.indexOf(full[1]) < head.indexOf('/css/home-fx.css'), 'in home.css\'s place in the cascade');
    assert.ok(head.includes(`<noscript><link rel="stylesheet" href="${full[1]}"></noscript>`), 'a no-JS copy');
    assert.ok(!blockingLinks(head.replace(/<noscript>[\s\S]*?<\/noscript>/g, '')).some((h) => h.startsWith('/css/features/home.css')), 'home.css itself no longer blocks the home');
    assert.strictEqual(assets.hashOf('/css/features/home.core.css'), home.hash, 'versioned by its content');
    assert.strictEqual(critical.subsetFor('/css/features/home.css', '/content'), null, 'measured on "/" only: no other route uses it');
    assert.strictEqual(critical.subsetFor('/css/features/home.css', '/?ref=x'), '/css/features/home.core.css');
}
ok('the home blocks on its own small subset of home.css, and the full file follows in its place');

// 12-22: what the server draws in the hero when it has an AI batch and stats (server/seo/pages.js _homeHero) is on the
// first screen, so its own rules are in the first paint. A re-measure against a server with no batch dropped them, and the
// pause button painted as a grey browser button that then shrank to its round 44 px when home.css came.
{
    // Every rule of each selector, at every width: the narrow phones' rule groups the number box with the delta, so a
    // selector seen in one rule says nothing about the others (its base and per-width rules were all missing).
    const home = critical.subset('/css/features/home.core.css');
    const rules = [];
    const walk = (list) => { for (const n of list) { if (n.type === 'rule') rules.push(n); else if (n.type === 'block') walk(n.children); } };
    walk(critical.parse(fs.readFileSync(critical.HOME, 'utf8')));
    // The board's own number and label rule (#hero-stats .hsd, display: contents) outranks the strip's: with only the
    // strip's, its 1024-1279 px flex row set each number beside its label until the full home.css stacked them.
    const drawn = ['.hero-say-ai', '.hero-slogan-timer', '.hero-slogan-timer b', '.hero-copy-pause', '.hero-stat-strip .hero-stat-meta', '#hero-stats .hsd .hero-stat-meta'];
    // A re-measure cannot see a display: contents box, so the measuring script pins each of them for the next run too.
    const script = fs.readFileSync(require('path').join(__dirname, '..', 'scripts', 'perf', 'critical-home-css.js'), 'utf8');
    const pinned = script.match(/const SERVER_DRAWN = \{ 'features\/home\.css': \[([\s\S]*?)\] \};/);
    assert.ok(pinned, 'the measuring script pins the server-drawn selectors');
    for (const sel of drawn) {
        const own = rules.filter((r) => critical.splitSelectors(r.selector).includes(sel));
        assert.ok(own.length > 0, `home.css styles ${sel}`);
        for (const r of own) {
            assert.ok(home.css.includes(r.text.trim()), `${sel} is server-drawn on the first screen: its rule is in the home's first paint: ${r.selector}`);
        }
        assert.ok(pinned[1].includes(`'${sel}'`), `scripts/perf/critical-home-css.js pins ${sel}, so a re-measure keeps it`);
    }
}
ok("the hero's server-drawn AI mark, clock, pause button and stat tiles are styled from the first paint");

// 11-20 (real visitors: the home's last blocking stylesheet arrived at 2.8 s, p75 desktop): the hero's effects layer
// blocks through its own measured subset, and i18n-star.css (chat translations, captions, the Star card, all drawn by
// scripts) no longer blocks the home at all; pages with chat still get it, blocking, with the chat.
{
    const fx = critical.subset('/css/home-fx.core.css');
    assert.ok(fx && fx.css.length > 1000 && fx.bytes < fx.from, `a home-fx subset is built from its committed list (${fx && fx.bytes} of ${fx && fx.from})`);
    assert.ok(fx.css.includes('.hero-cta'), "the hero's buttons are in it");
    const listed = JSON.parse(fs.readFileSync(critical.HOME_FX_SELECTORS, 'utf8')).selectors;
    const inFile = new Set();
    const walk = (list) => { for (const n of list) { if (n.type === 'rule') critical.splitSelectors(n.selector).forEach((x) => inFile.add(x)); else if (n.type === 'block') walk(n.children); } };
    walk(critical.parse(fs.readFileSync(critical.HOME_FX, 'utf8')));
    const stale = listed.filter((x) => !inFile.has(x));
    assert.ok(stale.length <= listed.length * 0.15, `critical-home-fx.json is stale (${stale.length} of ${listed.length}): run node scripts/perf/critical-home-css.js`);
    const page = assets.renderRoute(doc, '/');
    const head = page.slice(0, page.indexOf('</head>'));
    const blocking = blockingLinks(head.replace(/<noscript>[\s\S]*?<\/noscript>/g, ''));
    assert.ok(!blocking.some((h) => h.startsWith('/css/home-fx.css')), 'home-fx.css itself no longer blocks the home');
    assert.ok(!blocking.some((h) => h.startsWith('/css/i18n-star.css')), 'i18n-star.css does not block the home');
    assert.match(head, /<link rel="stylesheet" href="\/css\/i18n-star\.css\?v=[^"]+" media="print" onload="this\.media='all';this\.onload=null" data-ov-feature-asset>/, 'it still arrives, without blocking');
    assert.deepStrictEqual(blocking.map((h) => h.split('?')[0]), ['/css/style.core.css', '/css/features/home.core.css', '/css/home-fx.core.css'], 'the home blocks on three small subsets, nothing else');
    for (const url of ['/@someone', '/chat', '/broadcast']) {
        const h = assets.renderRoute(doc, url);
        assert.ok(blockingLinks(h.slice(0, h.indexOf('</head>')).replace(/<noscript>[\s\S]*?<\/noscript>/g, '')).some((x) => x.startsWith('/css/i18n-star.css')), `${url}: the chat's translation styles come with the chat`);
    }
    assert.strictEqual(critical.subsetFor('/css/home-fx.css', '/content'), null, 'measured on "/" only');
}
ok("the hero's effects block through a measured subset; i18n-star.css leaves the home's blocking set and comes with the chat");

assert.strictEqual(assets.hashOf(assets.CORE_CSS), core.hash, 'the subset is versioned by its content');
ok('the subset is versioned by its content');

console.log(`critical-css: ${pass} checks passed`);
