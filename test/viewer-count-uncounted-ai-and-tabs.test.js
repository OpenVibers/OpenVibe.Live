/**
 * Recheck of #1555 (AI viewers optional in the streamer's viewer number), two counts a person saw wrong:
 *
 * - The "Watching now" panel (viewer-places.js) listed "AI viewers 12" under a total of 8 when the streamer turned
 *   counting them off: the rows did not add up to the total. The AI row now says it is not counted.
 * - A channel with two live streams: each chat "user-count" (OpenVibe's people only) replaced its tab's number, so
 *   "20 · 12 AI" became "8" and the restreams and counted AI viewers dropped out until the next poll. The tab keeps
 *   them (data-rest) and its "· N AI" note.
 *
 *   node test/viewer-count-uncounted-ai-and-tabs.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// ── The panel's rows ──
const panel = read('public/js/viewer-places.js');
const pctx = { window: {}, document: {}, Number, Object, String };
vm.createContext(pctx);
vm.runInContext(panel, pctx);
const P = pctx.window.OVViewerPlaces;
assert.strictEqual(typeof P.placeName, 'function', 'the panel names its rows');
const places = [
    { key: 'openvibe', name: 'OpenVibe', count: 8 },
    { key: 'ai', name: 'AI viewers', count: 12, counted: false },
];
assert.strictEqual(P.total(places), 8, 'uncounted AI viewers stay out of the total');
assert.strictEqual(P.placeName(places[1]), 'AI viewers (not counted)', 'the AI row says it is not in the total');
assert.strictEqual(P.placeName(places[0]), 'OpenVibe');
assert.strictEqual(P.placeName({ key: 'ai', name: 'AI viewers', count: 12 }), 'AI viewers', 'counted AI viewers read as before');
assert.match(panel, /el\('span', \{ class: 'ovp-name', text: placeName\(p\) \}\)/, 'each row is drawn with that name');

// ── The channel's live tabs ──
const ch = read('public/js/app-channel.js');
const loadTabs = /\nfunction loadLiveStreamTabs\([\s\S]*?\n\}\n/.exec(ch);
assert.ok(loadTabs, 'loadLiveStreamTabs is in app-channel.js');
const scroll = { innerHTML: '' };
const tctx = {
    Math, Number, String, Object, Array,
    document: {
        getElementById: (id) => (id === 'live-stream-tabs' ? { style: {} } : id === 'live-tabs-scroll' ? scroll : id === 'page-channel' ? { classList: { add() {}, remove() {} } } : null),
        querySelector: () => null,
    },
    esc: (s) => String(s),
    formatUptime: () => '',
    requestAnimationFrame() {},
    scrollActiveTabIntoView() {},
    setupTabKeyboardNav() {},
    _lastScrolledTab: '',
};
vm.createContext(tctx);
vm.runInContext(`${loadTabs[0]}; this.loadTabs = loadLiveStreamTabs;`, tctx);
tctx.loadTabs('maticus', 7, [
    // 8 people, 12 AI viewers counted in, nothing elsewhere: 20.
    { id: 7, username: 'maticus', title: 'Desk', viewer_count: 8, ai_viewer_count: 12, total_viewer_count: 20, viewer_counts: { native: 8, external: 0, ai: 12, total: 20 } },
    // 2 people, 5 on Twitch, 4 AI viewers not counted: 7.
    { id: 9, username: 'maticus', title: 'Robot', viewer_count: 2, ai_viewer_count: 4, ai_counted: false, total_viewer_count: 7, viewer_counts: { native: 2, external: 5, ai: 4, total: 7 } },
]);
assert.match(scroll.innerHTML, /data-stream-id="7"[^>]*data-rest="12"/, 'the first tab carries the counted AI viewers');
assert.match(scroll.innerHTML, /data-stream-id="9"[^>]*data-rest="5"/, 'the second carries Twitch, not its uncounted AI viewers');
assert.match(scroll.innerHTML, /<span class="live-tab-n">20<\/span> <small class="live-tab-ai">· 12 AI<\/small>/);

// chat.js: a user-count for the tab's stream updates OpenVibe's part of the number only.
const chat = read('public/js/chat.js');
const upd = /\nfunction updateTabViewerCount\([\s\S]*?\n\}\n/.exec(chat);
assert.ok(upd, 'updateTabViewerCount is in chat.js');
function fakeTab(rest, shown) {
    const n = { textContent: String(shown) };
    const ai = { textContent: '· 12 AI' };
    const badge = { innerHTML: null };
    return {
        n, ai, badge,
        dataset: { rest: String(rest) },
        querySelector: (sel) => (sel === '.live-tab-viewers .live-tab-n' ? n : sel === '.live-tab-viewers' ? badge : sel === '.live-tab-ai' ? ai : null),
    };
}
const tabs = { 7: fakeTab(12, 20), 9: fakeTab(5, 7) };
const cctx = {
    Math, Number, String,
    document: { querySelector: (sel) => { const m = /data-stream-id="(\d+)"/.exec(sel); return m ? tabs[m[1]] || null : null; } },
};
vm.createContext(cctx);
vm.runInContext(`${upd[0]}; this.update = updateTabViewerCount;`, cctx);
cctx.update(7, 9);
assert.strictEqual(tabs[7].n.textContent, '21', 'one more person in chat: 9 people + 12 counted AI viewers');
assert.strictEqual(tabs[7].badge.innerHTML, null, 'the tab\'s markup (its "· 12 AI" note) is not rewritten');
cctx.update(9, 1);
assert.strictEqual(tabs[9].n.textContent, '6', 'one person left: 1 + 5 on Twitch, the uncounted AI viewers still out');
cctx.update(42, 3);
cctx.update(null, 3);

console.log('✅ uncounted AI viewers say so in the panel; chat counts keep a tab\'s restreams and AI viewers');
