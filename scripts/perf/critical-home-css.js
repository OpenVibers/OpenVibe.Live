#!/usr/bin/env node
'use strict';
// Write public/css/critical-home.json and critical-home-fx.json: the features/home.css and home-fx.css selectors that
// style what is on the home page's screen before any scroll.
//
//   node scripts/perf/critical-home-css.js [--base https://openvibe.live] [--settle 7000]
//
// Opens "/" at a phone, a tablet, a laptop and a wide desktop width in headless Chrome, twice each: with JavaScript off
// (the server's HTML and its styles, what the first paint shows) and on (after the page settles, with its rails and
// cards drawn). For every selector in home.css it asks the page whether an element it matches is on screen (hover,
// focus and pseudo-elements stripped, so the states of what is on screen count too), and writes the union. The server
// builds the home's blocking first-paint subset of home.css from it (server/web/critical-css.js), and the full file
// follows without blocking. Re-run it after a large change to how the top of the home page looks; a rule it does not
// list still arrives with the full home.css, a moment after the first paint.
const fs = require('fs');
const path = require('path');
const { launch, sleep } = require('./cdp');
const { parse, splitSelectors, HOME_SELECTORS, HOME_FX_SELECTORS } = require('../../server/web/critical-css');
// Each stylesheet measured: how the home page links it, and the list written for it.
const TARGETS = [
    { name: 'features/home.css', link: '/css/features/home.css', out: HOME_SELECTORS },
    { name: 'home-fx.css', link: '/css/home-fx.css', out: HOME_FX_SELECTORS },
];

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i === -1 ? def : args[i + 1]; };
const BASE = String(opt('--base', 'https://openvibe.live')).replace(/\/+$/, '');
const SETTLE = Number(opt('--settle', 7000));
const WIDTHS = [[412, 900, true], [820, 1180, true], [1366, 900, false], [1920, 1080, false]];
// States the server can draw at first paint that a run may not see: the "No one is streaming" panel's go-live pill
// shows only when no one is live (server/seo/pages.js _liveGrid), so a run while someone streams would drop it.
const SERVER_DRAWN = { 'features/home.css': [
    '.empty-state .ovg-firstlive', '.empty-state .ovg-firstlive i', '.empty-state .ovg-firstlive > i:first-of-type', '.empty-state .ovg-firstlive > span', '.empty-state .ovg-firstlive-go',
    // A sampled batch cannot exercise both the authored and generated copy, or every motion preference.
    '#page-home .hero #hero-tagline-generated .hero-activity[data-compact]',
    '.hero-tagline > [hidden]', '.hero-tagline .is-standby', '.hero-say:not(.is-ai) .hero-say-ai',
    '.hero-slogan-timer[aria-hidden="true"]', '.hero-copy-pause[hidden]', 'html[data-ov-motion="off"] .hero-copy-pause',
    '.hero-copy-controls:has([aria-hidden="true"].hero-slogan-timer):has(.hero-copy-pause[hidden])',
    // With a ready batch the server draws the AI mark, the countdown and Pause (server/seo/pages.js _homeHero). Without
    // these, Pause painted as the browser's grey button until the full home.css came (12-22, the recheck of #1699).
    '.hero-say-ai', '.hero-slogan-timer', '.hero-slogan-timer b', '.hero-copy-pause', '.hero-copy-pause:is(:hover, :focus-visible)',
    // The Shipped card's kept place (12-23, Ask 23): empty until shipped.js fills it, hidden when the feed fails or has
    // nothing. A run with the feed up sees neither, and without them a feed that failed before the full home.css came
    // took the place away (1280 px: the stats rose 68 px, then fell back).
    '.hero-latest:empty', '#page-home .hero .hero-latest:empty', '#page-home .hero .hero-latest[hidden]',
    // The server-drawn stat tiles' number and label box is display: contents at the measured widths, so it has no box to see.
    // The board's own rule must come too: it outranks the strip's 1024-1279 px flex row, which without it set the number
    // and label side by side until the full home.css stacked them (12-22, the review of #1802).
    '.hero-stat-strip .hero-stat-meta', '#hero-stats .hsd .hero-stat-meta',
    // "Right now" draws its quiet panel only while nobody is live, and keeps the other layer invisible (home-hero-copy.js `now`):
    // a run while someone streams, or while nobody does, sees one of the two.
    ...['.hsd-now-stack', '.hsd-now-stack > *', '.hsd-now-stack > [inert]', '.hsd-now[data-quiet] .hsd-pulse', '.hsd-now[data-quiet] .hsd-pulse::after',
        '.hsd-quiet', '.hsd-q-lead', '.hsd-q-lead b', '.hsd-q-last', '.hsd-q-last:hover', '.hsd-q-last:focus-visible', '.hsd-q-next:focus-visible',
        '.hsd-q-who', '.hsd-q-who .hsd-q-em', '.hsd-q-title', '.hsd-q-when', '.hsd-q-watch', '.hsd-q-next', '.hsd-q-next span', '.hsd-q-next .hsd-q-em', '.hsd-q-next:hover .hsd-q-em']
        .map((s) => `#hero-stats ${s}`),
    // The first-paint sample may not expand stats, render a live chat, or exercise these accessibility states.
    '#page-home',
    '.hero-apps',
    // Before Shared mounts the row, its first link already rests in the middle.
    '.hero-apps .ov-app-row:not([data-mounted]) .ov-row-track', '.hero-apps .ov-row-description',
    // Only the generated headline has it, and a run may see the authored one.
    '.hero-rotate',
    // The headline's measuring copies (app-home.js _measureHeroCopy) are there for a moment between two frames: unstyled
    // until the full home.css came, they sat in the flow and the room kept for the headline was measured wrong.
    '.hero .hero-ruler',
    '#page-home .hero-stats.is-swapping',
    'html:where([data-ov-window=solid], [data-ov-window=outline], [data-ov-contrast=more]) #page-home',
    'html[data-ov-contrast=more] #page-home',
    '#page-home :is(.hero-stats .hero-stat, .home-feed-glimpse .home-fg-card, .home-feed-glimpse .ovfd-post, .home-featured .hf-livechat)',
    '#page-home .home-feed-glimpse .ovfd-post',
    '#page-home :is(.hero-stats .hero-stat, .home-feed-glimpse .home-fg-card, .home-feed-glimpse .ovfd-post, .home-featured .hf-livechat):hover',
    '#page-home :is(.hero-stats .hero-stat--clickable, .home-feed-glimpse .home-fg-card, .home-feed-glimpse .ovfd-card, .home-featured .hf-livechat):focus-visible',
    '#page-home :is(.hero-stats .hero-stat-label, .home-feed-glimpse .home-fg-text, .home-featured .hf-lc-head)',
] };

// In the page: which of these selectors match an element on screen. A selector the page cannot read is kept.
function onScreen(parts) {
    const strip = (sel) => sel.replace(/::?(?:hover|focus-visible|focus-within|focus|active|visited|before|after|placeholder|marker|selection|backdrop|first-line|first-letter|-webkit-[a-z-]+|-moz-[a-z-]+)(?:\([^()]*\))?/g, '').trim() || '*';
    const seen = (el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth; };
    // A rule whose job is hiding something matches only hidden elements, so "on screen" alone never kept it: the home's
    // hero row showed its labels' small lines until the full file hid them, and the row reflowed (CLS 0.16 on desktop,
    // 11-20). An element hidden inside an element on screen counts too.
    const hiddenBeside = (el) => { const p = el.parentElement; return Boolean(p && seen(p) && getComputedStyle(el).display === 'none'); };
    const out = [];
    for (const part of parts) {
        let els;
        try { els = document.querySelectorAll(strip(part)); } catch { out.push(part); continue; }
        for (const el of els) { if (seen(el) || hiddenBeside(el)) { out.push(part); break; } }
    }
    return out;
}

async function measure([width, height, mobile], js, target) {
    const parts = target.parts;
    const cdp = await launch({ width, height });
    try {
        await cdp.send('Page.enable');
        if (mobile) await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2.6, mobile: true });
        if (!js) await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });
        const loaded = new Promise((r) => cdp.on('Page.loadEventFired', r));
        await cdp.send('Page.navigate', { url: `${BASE}/` });
        await Promise.race([loaded, sleep(30000)]);
        await sleep(js ? SETTLE : 1500);
        if (!parts.length) {
            const href = await cdp.evaluate(`(document.querySelector('link[href*="${target.link}"]') || {}).href || ''`);
            if (!href) throw new Error(`the home page links no ${target.name}`);
            const text = await (await fetch(href)).text();
            const walk = (list) => { for (const n of list) { if (n.type === 'rule') parts.push(...splitSelectors(n.selector)); else if (n.type === 'block') walk(n.children); } };
            walk(parse(text));
        }
        return new Set(await cdp.evaluate(`(${onScreen.toString()})(${JSON.stringify([...new Set(parts)])})`) || []);
    } finally {
        cdp.close();
    }
}

(async () => {
    for (const target of TARGETS) {
        target.parts = [];
        const all = new Set();
        for (const w of WIDTHS) {
            for (const js of [false, true]) {
                const got = await measure(w, js, target);
                for (const s of got) all.add(s);
                console.log(`${target.name} / ${String(w[0]).padStart(4)}px ${js ? 'script on ' : 'script off'} ${got.size} of ${new Set(target.parts).size} selectors on screen`);
            }
        }
        for (const s of SERVER_DRAWN[target.name] || []) all.add(s);
        const selectors = [...all].sort();
        fs.writeFileSync(target.out, `${JSON.stringify({ _about: `Generated by scripts/perf/critical-home-css.js: the ${target.name} selectors that style what is on the home page's screen before any scroll (signed out; script off and on; 412, 820, 1366 and 1920 px). server/web/critical-css.js builds the home's blocking first-paint subset of ${target.name} from it.`, base: BASE, widths: WIDTHS.map((w) => w[0]), selectors }, null, 1)}\n`);
        console.log(`${selectors.length} selectors → ${path.relative(process.cwd(), target.out)}`);
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
