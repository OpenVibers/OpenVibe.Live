'use strict';
require('./helpers/no-db-guard.js');
// RobotStreamer support is removed: nothing the site serves names it. Every file under public/ (pages, scripts, styles,
// fragments, overlays, features.json), every doc served at /docs/<name> (and so /llms-full.txt), README.md and
// SECURITY_AUDIT.md, and what /llms.txt is made of (server/seo/). The page CSP takes no pictures from i.imgur.com, and
// "Your page there" opens Twitch, YouTube and Kick only. The Go live page (its settings, Restream sheet, studio row and
// styles) is clean too, and its media loader has a name of its own.
//   node test/robotstreamer-not-served.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');
const NAME = /robot\s*streamer/i;
const TEXT = /\.(html?|js|mjs|css|json|txt|md|svg|webmanifest|xml)$/i;

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const f = path.join(dir, d.name);
    return d.isDirectory() ? walk(f) : TEXT.test(d.name) ? [f] : [];
});
const served = [
    ...walk(path.join(ROOT, 'public')),
    ...fs.readdirSync(path.join(ROOT, 'docs')).filter((n) => n.endsWith('.md')).map((n) => path.join(ROOT, 'docs', n)),
    path.join(ROOT, 'README.md'), path.join(ROOT, 'SECURITY_AUDIT.md'),
    ...walk(path.join(ROOT, 'server', 'seo')),
];
assert.ok(served.length > 200, `the walk reached what the site serves (${served.length} files)`);
assert.ok(served.some((f) => rel(f) === 'docs/restreaming.md') && served.some((f) => rel(f) === 'public/js/page-there.js'));

const naming = served.filter((f) => NAME.test(fs.readFileSync(f, 'utf8'))).map(rel).sort();
assert.deepStrictEqual(naming, [], 'nothing served names it');
// Nor its short forms on the Go live page: no bc-rs-* element or style, no "on RS" count.
const goLive = served.filter((f) => /^public\/(js\/broadcast|fragments\/broadcast|css\/(features\/)?broadcast)/.test(rel(f)));
assert.ok(goLive.length >= 8, `the Go live page's files are in the walk (${goLive.length})`);
const short = goLive.filter((f) => /\bbc-rs[-A-Z]|ws-rs-rs-|\bon RS\b|\bRS (Restream|RPC|Slot)\b/.test(fs.readFileSync(f, 'utf8'))).map(rel);
assert.deepStrictEqual(short, [], 'the Go live page keeps none of its short forms');

// The page CSP: no picture host was there for it alone.
const index = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
const imgSrc = /imgSrc: \[([^\]]*)\]/.exec(index);
assert.ok(imgSrc, 'the CSP names its picture hosts');
assert.ok(!/imgur/i.test(imgSrc[1]), 'no pictures from i.imgur.com');
assert.ok(!/imgur/i.test(index), 'nor a word about them');

// "Your page there": the Twitch, YouTube and Kick sheet only.
const ctx = { window: {}, document: {}, api: () => Promise.resolve({}) };
ctx.window.addEventListener = () => {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'page-there.js'), 'utf8'), ctx);
assert.deepStrictEqual(Object.keys(ctx.window.ovPageThere).sort(), ['openSite', 'titles']);
assert.deepStrictEqual(Object.keys(ctx.window.ovPageThere.titles).sort(), ['kick', 'twitch', 'youtube']);

console.log(`robotstreamer-not-served: ok (${served.length} files)`);
