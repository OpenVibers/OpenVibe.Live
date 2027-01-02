#!/usr/bin/env node
'use strict';
/**
 * Size budgets for the home page, computed from what the server actually renders for "/" — no
 * browser, no network, deterministic. Fails (exit 1) when a budget is exceeded, so a change that
 * quietly puts the broadcast desk back on the front page is caught in `npm test`.
 *
 *   npm run perf:budget
 *
 * Budgets sit a little above the 2026-09-17 measurements (docs/performance-audit.md). Raising one
 * should be a decision, not an accident: say why in the commit.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { check, format, assetsOf } = require('openvibe-shared/perf-budget');

const ROOT = path.join(__dirname, '..', '..');
// openvibe-shared/perf-budget names; "js" is the eager scripts (incl. route scripts for "/"),
// "css" the render-blocking stylesheets.
const BUDGETS = {
    htmlRawKB: 199, // 199 openvibe-shared v4.604.0 (2027-01-01: measured 198.7); 198.5 (2027-01-01: measured 198.2, the boxes for why OBS was refused and for the last 30 days); 198 openvibe-shared v4.602.0 (2027-01-02: measured 197.6, raised by pin-bump from 197.5); 197.5 (2027-01-01: measured 197.1, parser-time home headline fitting before the first paint); 196 (2026-12-31: measured 195.8, the five ways to go live named on their tiles for the Go live button); 195.5 (2026-12-29: measured 195.1, the first-paint script is a file now, no longer in every page); 198.5 openvibe-shared v4.576.0 with the folded home (2026-12-29: measured 198; the first-paint files take 3 KB of it out again, #2143); 197 (2026-12-29: measured 196.6, the home below its first screen folded until it comes near, style work at 390 px with the processor 4x slower 2.3 s to 1.7 s: the head's script that folds it, the eight blocks marked, the first paint held until the hero is whole); 194 (2026-12-28: measured 193.6, a button added to the Go live studio); 193.5 openvibe-shared v4.562.0 (2026-12-28: measured 193.3, raised by pin-bump from 193.0); 193.0 (2026-12-27: the network's footer printed by the server, every site's link before any script: +22.0 KB, 3.8 KB gzipped, measured 191.6); 171.0 (2026-12-25: measured 169.2 after five days of small entries in the feature list and the head, the last one the shared stream player on channels; the same 29.8 KB over the wire); 169.0 (2026-12-23: measured 168.4, 165.1 before: the hero's Go live and its five ways drawn on the server with their icons, so the first paint has them and the row does not grow 4 px when they come; 0.3 KB more over the wire); 166.0 (2026-12-21: measured 165.3 with the app row under the hero, sixteen sites drawn on the server so they are there at first paint; the two rows of links it replaces are gone: 1.6 KB more over the wire, 9 KB less CSS); 153.5 (2026-12-20: measured 153.0 with the owner's SEO wording on the go-live row and in the head); 152.5 (2026-12-19: measured 152.4 merging the glossary route section and feature manifest entry with the hero top redesign: name badge, AI headline, the AI quip card, reserved first-paint sizes; Live #1565 + #1572); 152.0 (2026-12-19: measured 151.8, the hero top redesign); 151.7 (2026-12-19: measured 151.7, the glossary route section and feature manifest entry; Live #1565); 151.4 (2026-12-18: measured 151.3, the hero's OpenVibe row, the owner's "expand beyond Live"); 150.7 (2026-12-15: measured 150.2, the feed's Open the feed in its header); 150.2 (2026-12-15: measured 149.9, the items feature in the manifest, names wear what people equip); 149.6 channel-chat-later (2026-12-15: measured 149.6, the manifest versions the Shared files features name, so the runtime loads them by the hash a route prefetched); 148.9 home-adult-left-out (2026-12-12: measured 148.9, the empty Live Now's line for streams the home leaves out); 148.8 vod-delete-sheet (2026-12-12: measured 148.8, the vodDelete feature's entry in the inlined manifest); 148.7 shared-urls-hashed (2026-12-12: measured 148.6, eight Shared hashes in the asset manifest); 148.5 home-band-1210 (2026-12-10: CI measured 147.9, the home band's icons, checks and quiet toggle, Live #1211); 147 call-full-view-1202 (2026-12-02: measured 146.8, the call bar's settings button and the full-call button's id and words, Live #1130); 145 vt-quiet-1128 (2026-11-28: measured 144.9 with the inline pagereveal listener); 144.5 rum-errors-1128 (2026-11-28: measured 144.4; the registry names 67 more stubs, every inline handler a lazy feature defines, so a click before its scripts loads them instead of throwing, RUM wsFirstAppStream; and the home's Live Now grid sized by the server, Live #1047); 143 home-css-unblock-1120 (2026-11-20: measured 142.2, home-fx.css's subset link beside its deferred full link and no-JS copy, i18n-star.css deferred on the home; the home blocks on 3 files, 19.6 KB brotli, from 4 and 26.6); 142 home-css-fold-1120 (2026-11-20: measured 141.7, home.css's first-screen subset link beside its deferred full link and no-JS copy; the blocking CSS on the home fell from 21 to 3.3 KB brotli); 141.5 home-feed-glimpse-1120 (2026-11-20: measured 141.4, the feed's glimpse under Live Now, plan §V.1); 140.5 home-trending-1119 (2026-11-19: measured 140.3, the Trending row's header, plan §H.15); 139.4 with the network section's menu orb drawn inline (2026-11-09, Live #719: the hint points at the menu); 138.7 with the chatUI feature (2026-11-07: the asset manifest carries the registry, and the registry now names the chat UI and its stubs; the chat scripts and the chat stylesheet are gone from the home page) on openvibe-shared 4.133.0; 137.9 with chat-core.js (2026-11-07: one more script tag on the home page — the part of chat every page needs; the chat UI itself leaves in the next step of the same change); 137.7 with openvibe-shared 4.133.0 (2026-11-07: your feeds in the menu, the navbar keeps the Frame cards again, Messages and the balance);     htmlBrotliKB: 30,; 137.7 with the network section on top of S7 (2026-11-07); 136.9 with the OpenVibe network section (2026-11-07: all 55 sites as real links with their lines, for crawlers; the old 14-card hub and the tab row went); 129.2 with the Agents live row on the home (2026-11-06, Agent Streams S2: one section and its manifest entry); 128.3 with the agent stream's route (2026-11-06: its placeholder in the HTML and its asset manifest entries, Live #622); 119.3 with the icons drawn on the server (2026-11-01, plan L54 K4: the OpenVibe glyphs in the HTML, 20.8 KB brotli); measured 94.9 before
    jsFiles: 28,             //  28 with openvibe-shared's theme-first.js (2026-12-29: a person's own colours before the first paint; the inline copy left the HTML, -3 KB); 27 with home-fold.js (2026-12-29: the home below its first screen folded until it comes near, style work at 390 px with the processor 4x slower 2.3 s to 1.7 s; it must have run by DOMContentLoaded or nothing stays folded, so it is not a lazy feature); 26 with openvibe-shared's ov-app-row.js, the row every other site has (2026-12-21); 25 with the chat UI gone (2026-11-07: the home page no longer loads public/js/chat.js and public/js/chat-shared.js — the chat is a lazy feature now, and the routes that have chat ask for it) on openvibe-shared 4.133.0; 27 with chat-core.js (2026-11-07: one more file on the home page — the part of chat every page needs); measured 23 (incl. route scripts for "/")
    jsRawKB: 611, // 611 "Keep mine on OpenVibe" in the chat settings (2027-01-01: measured 610.1); 610 openvibe-shared v4.599.0 (2027-01-01: measured 610, raised by pin-bump from 606.5); 606.5 openvibe-shared v4.598.0 with the home repairs (2027-01-01: measured 605.9); 605 (2026-12-31: measured 604.3, the home's Clips rail, hero stats and recently-online lines repaired together); 604 (2026-12-31: measured 603.5, the words behind Go live turn through every way to stream); 602 openvibe-shared v4.588.0 (2026-12-31: measured 601.6, raised by pin-bump from 597.5); 597.5 openvibe-shared v4.587.0 (2026-12-30: measured 597.4, raised by pin-bump from 597); 597 openvibe-shared v4.586.0 (2026-12-30: measured 596.8, raised by pin-bump from 596.5); 596.5 openvibe-shared v4.583.0 (2026-12-30: measured 596.1, raised by pin-bump from 596); 596 openvibe-shared v4.579.0 (2026-12-30: measured 595.7, raised by pin-bump from 595.5); 595.5 openvibe-shared v4.577.0 (2026-12-29: measured 595.2, raised by pin-bump from 594.5); 594.5 (2026-12-29: measured 594.3, the same file); 592 openvibe-shared v4.576.0 (2026-12-29: measured 591.7); 591.5 (2026-12-29: measured 590.9, home-fold.js and the home's fills waiting for their block, the home below its first screen folded until it comes near, style work at 390 px with the processor 4x slower 2.3 s to 1.7 s); 586 (2026-12-29: measured 585.7: the home's own scripts read sizes in the Frame's beat, then write, the headline measured in one layout; two unused functions of app-home.js gone, -0.8 KB); 585 openvibe-shared v4.573.0 (2026-12-29: measured 584.5: the frame's one beat of reads and writes, Shared #1388, fewer whole-page restyles; 173.4 br, within its limit); 584 (2026-12-28: measured 582.5, Live's own card-preview.js gone for the one shared preview, ask 57; 586.2 before); 596 (2026-12-27: measured 595.2 with Live #1659 merged onto main, which measured 594.3: last visit's copy paints no AI frame and leaves the server's checked first frame, a withheld pick shows no picture, an earlier answer's deadline timers go with its frames); 595 the headline turns word by word, the history knows its address (2026-12-27: measured 594.3); 593 openvibe-shared v4.542.0 (2026-12-27: measured 592.6, raised by pin-bump from 588); 588 openvibe-shared v4.532.0 (2026-12-26: measured 587.6, raised by pin-bump from 587.5); 587.5 openvibe-shared v4.530.0 (2026-12-26: measured 587.5, raised by pin-bump from 586); 586 (2026-12-26: measured 585.8, the paste cards say their views); 585.5 openvibe-shared v4.528.0 (2026-12-26: measured 585.5, raised by pin-bump from 581); 581 openvibe-shared v4.525.0 (2026-12-25: measured 580.1, mini.js may carry a public video on to another OpenVibe site, Shared #1004; raised by pin-bump from 580); 580 (2026-12-23: measured 569 as served, small: server/web/assets.js; 1088 before, with every comment and indent)
    jsBrotliKB: 183.5, // 183.5 openvibe-shared v4.604.0 (2027-01-02: measured 183.2, raised by pin-bump from 183); 183 openvibe-shared v4.599.0 (2027-01-01: measured 182.9, raised by pin-bump from 182); 182 openvibe-shared v4.598.0 with the home repairs (2027-01-01: measured 181.6); 181.5 (2026-12-31: measured 181.3 from 180.9, bounded recovery for a missing home hero helper, keeping the printed board and live poll useful); 181 (2026-12-31: measured 180.8, the home stat board's cells, pills and viewers line moved out of app-home.js into home-hero-copy.js, which the server's first paint draws them with too, so the two cannot drift: the same code compresses apart in two files, +0.5 KB brotli though 1.2 KB less raw); 180.5 (2026-12-31: measured 180.3, the same); 180 openvibe-shared v4.588.0 (2026-12-31: measured 179.7, raised by pin-bump from 178.5); 178.5 openvibe-shared v4.586.0 (2026-12-30: measured 178.2, raised by pin-bump from 178); 178 openvibe-shared v4.577.0 (2026-12-29: measured 177.6, raised by pin-bump from 177.5); 177.5 (2026-12-29: measured 177.3, the same); 176.5 (2026-12-29: measured 175.9, the same); 174 (2026-12-29: measured 173.9, the same); 173.5 openvibe-shared v4.573.0 (2026-12-29: measured 173.1, raised by pin-bump from 173); 173 (2026-12-28: measured 172.6, the same; 173.9 before); 174.5 openvibe-shared v4.565.0 (2026-12-28: measured 174.3, raised by pin-bump from 174); 174 openvibe-shared v4.564.0 (2026-12-28: measured 173.6, raised by pin-bump from 173.5); 173.5 (2026-12-27: measured 173.2 with Live #1659 merged onto main, which measured 172.9); 173 the headline's turn (2026-12-27: measured 172.9); 172.5 openvibe-shared v4.542.0 (2026-12-27: measured 172.4, raised by pin-bump from 171.5); 171.5 openvibe-shared v4.533.0 (2026-12-26: measured 171.1, raised by pin-bump from 171); 171 openvibe-shared v4.530.0 (2026-12-26: measured 170.9, raised by pin-bump from 170.5); 170.5 openvibe-shared v4.528.0 (2026-12-26: measured 170.4, raised by pin-bump from 168.5); 168.5 openvibe-shared v4.522.0 (2026-12-25: measured 168.1, raised by pin-bump from 168.0); 168.0 (2026-12-23: measured 165.3 as served, small; 281.5 before)
    cssRawKB: 251, // 251 openvibe-shared v4.602.0 (2027-01-02: measured 250.6, raised by pin-bump from 250.5); 250.5 openvibe-shared v4.599.0 (2027-01-01: measured 250.5, raised by pin-bump from 250); 250 openvibe-shared v4.598.0 with the home repairs (2027-01-01: measured 249.5); 248.5 (2026-12-31: measured 248.1, the Go live button's turning words); 248 openvibe-shared v4.588.0 (2026-12-31: measured 247.8, raised by pin-bump from 242.5); 242.5 openvibe-shared v4.587.0 (2026-12-30: measured 242.4, raised by pin-bump from 242.3); 242.3 (2026-12-27: the footer's stylesheet linked right before the server's footer, so it is dressed at first paint: +27.3 KB, 5.7 KB gzipped, the file footer.js loaded on every page already; measured 238.3); 215 (2026-12-23: measured 204 with the generated first-paint stylesheets, which had counted as nothing)
    cssBrotliKB: 43.5, // 43.5 openvibe-shared v4.599.0 (2027-01-01: measured 43.3, raised by pin-bump from 43); 43 openvibe-shared v4.588.0 (2026-12-31: measured 42.7, raised by pin-bump from 42.1); 42.1 (2026-12-27: the same stylesheet, +5.1 KB; measured 41.3); 37 (2026-12-23: measured 35.1, the same)
};
// Code that must never be part of the home page's first load.
const FORBIDDEN_ON_HOME = ['/js/broadcast.js', '/js/broadcast-workspace.js', '/js/dashboard.js', '/js/call.js', '/js/voice-channels.js',
    '/js/stream-player.js', '/js/app-channel.js', '/js/rundown.js', '/js/pastes.js', '/css/features/broadcast.css', '/css/features/channel.css',
    // The chat UI is a lazy feature (2026-11-07): the routes that have chat ask for it, the home page
    // does not. /js/chat-core.js stays — that is the part of chat every page needs.
    '/js/chat.js', '/js/chat-shared.js', '/css/chat-shared.css'];

// perf-budget's measure() fetches from a running server; this script stays offline, so it reads
// what the server would render for "/" and hands check() the same measurement shape.
const assets = require(path.join(ROOT, 'server/web/assets'));
const SHARED_DIR = require('openvibe-shared/files').dir;
try { assets.setSharedDir(SHARED_DIR); } catch { /* */ }
const html = assets.renderRoute(assets.document('index.html').html, '/');
const fileFor = (url) => {
    const p = url.split('?')[0];
    return p.startsWith('/shared/') ? path.join(SHARED_DIR, path.basename(p)) : path.join(ROOT, 'public', p);
};
const kb = (n) => Math.round((n / 1024) * 10) / 10;
const br = (buf) => zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length;

// <noscript> fallbacks are not fetched by browsers with JavaScript on.
const named = assetsOf(html.replace(/<noscript>[\s\S]*?<\/noscript>/gi, ''));
const local = (u) => u.startsWith('/') && !u.startsWith('//');
const scripts = named.js.filter(local);
const blockingCss = named.css.filter(local);
// The bytes a visitor downloads: scripts and stylesheets as server/web/assets.js serves them (small), and the generated
// first-paint stylesheets, which are not files and used to count as nothing.
const critical = require(path.join(ROOT, 'server/web/critical-css'));
const read = (list) => Promise.all(list.map(async (u) => {
    const p = u.split('?')[0];
    if (critical.SUBSETS[p]) return Buffer.from((critical.subset(p) || { css: '' }).css);
    try { return assets.servedSmall(p) ? await assets.servedBytes(fileFor(u), p).made : fs.readFileSync(fileFor(u)); } catch { return Buffer.alloc(0); }
}));
const total = async (list) => {
    const bufs = await read(list);
    return { files: list.length, rawKB: kb(bufs.reduce((n, b) => n + b.length, 0)), brotliKB: kb(bufs.reduce((n, b) => n + br(b), 0)) };
};
(async () => {
const htmlBuf = Buffer.from(html);
const measured = {
    url: '/', html: { rawKB: kb(htmlBuf.length), brotliKB: kb(br(htmlBuf)) },
    js: await total(scripts), css: await total(blockingCss),
    external: [...named.js, ...named.css].filter((u) => !local(u)), urls: { js: scripts, css: blockingCss },
};

const over = check(measured, BUDGETS);
console.log(format(measured, over));
let failed = over.length;
for (const f of FORBIDDEN_ON_HOME) {
    if (scripts.some((s) => s.startsWith(f + '?') || s === f) || blockingCss.some((s) => s.startsWith(f + '?') || s === f)) {
        failed++;
        console.log(`✗ ${f} is loaded by the home page`);
    }
}
console.log(failed ? `\n${failed} budget(s) exceeded` : '\nperformance budgets: all within limits');
process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
