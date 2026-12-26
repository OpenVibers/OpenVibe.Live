'use strict';
// The dashboard's Overlays tab has a "Your stream as a source" card (plan 176): two switches, both off, that build the
// popout link (/@you/popout) for a browser source. Clean overlay adds overlay=1 and Hide the volume control adds
// controls=0 (server/streaming/channel-embed.js presentation(), test/stream-popout.test.js); off, the link is plain.
//
//   node test/dash-stream-source.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const src = read('public/js/dashboard.js');
const frag = read('public/fragments/dashboard.html');

// The card's markup: in the Overlays tab, two switches off by default, a link with Copy and Open, no live preview.
const start = frag.indexOf('id="dash-card-stream-source"');
assert.ok(start > 0, 'the card is in the dashboard');
const card = frag.slice(start, frag.indexOf('</section>', start));
const open = frag.slice(frag.lastIndexOf('<section', start), frag.indexOf('>', start));
assert.ok(open.includes('class="dash-card dash-ovl"') && open.includes('data-ovl="stream"'), 'a .dash-ovl card of kind stream');
for (const name of ['dash-ovl-sclean', 'dash-ovl-sbare']) {
    const m = card.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`));
    assert.ok(m && m[0].includes('role="switch"'), `${name} is a switch`);
    assert.ok(!/\bchecked\b/.test(m[0]), `${name} is off by default`);
}
assert.ok(card.includes('id="dash-obs-stream-url"') && card.includes('data-ovl-copy') && card.includes('data-ovl-open'), 'the link, Copy and Open');
assert.ok(!card.includes('<iframe'), 'no preview playing your stream in the dashboard');
assert.match(src, /overlays: +\[[^\]]*'dash-card-alerts', 'dash-card-stream-source', 'dash-card-scenes'\]/, 'placed in the Overlays tab');
assert.ok(src.includes("stream: 'Stream link copied'"), 'its own copied message');

// The link, built by the dashboard's own function from the card's switches.
const i = src.indexOf('function dashOverlayUrl(');
const fnSrc = src.slice(i, src.indexOf('\n}\n', i) + 2);
const switches = { 'dash-ovl-sclean': { checked: false }, 'dash-ovl-sbare': { checked: false } };
const fakeCard = { querySelector: (sel) => { const m = sel.match(/^\[name="([^"]+)"\](:checked)?$/); const el = m && switches[m[1]]; return el && (!m[2] || el.checked) ? el : null; } };
const ctx = {
    URLSearchParams, encodeURIComponent,
    window: { location: { origin: 'https://openvibe.live' } },
    currentUser: { username: 'al ex' },
    document: { querySelector: (sel) => (sel === '.dash-ovl[data-ovl="stream"]' ? fakeCard : null) },
};
vm.createContext(ctx);
vm.runInContext(`${fnSrc}\nthis.dashOverlayUrl = dashOverlayUrl;`, ctx);
const url = () => ctx.dashOverlayUrl('stream');

assert.strictEqual(url(), 'https://openvibe.live/@al%20ex/popout', 'both off: the plain popout');
switches['dash-ovl-sclean'].checked = true;
assert.strictEqual(url(), 'https://openvibe.live/@al%20ex/popout?overlay=1', 'clean overlay');
switches['dash-ovl-sbare'].checked = true;
assert.strictEqual(url(), 'https://openvibe.live/@al%20ex/popout?overlay=1&controls=0', 'clean overlay with no volume control');
switches['dash-ovl-sclean'].checked = false;
assert.strictEqual(url(), 'https://openvibe.live/@al%20ex/popout?controls=0', 'no volume control on its own');
assert.ok(!/token|key|session/i.test(url()), 'nothing secret in the link');
ctx.currentUser = null;
assert.strictEqual(url(), '', 'signed out: no link');

console.log('dash stream source: the card, its switches off by default, and the popout link they build');
