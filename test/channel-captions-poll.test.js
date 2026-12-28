'use strict';
// The channel page's live captions panel (public/js/app-channel.js, _startCaptions), run against a small stand-in DOM:
// a reply that comes back after the viewer moved to another channel (or left and came back) adds nothing to the panel
// now showing and does not move its cursor, and a slow reply is never asked for twice at once.
//   node test/channel-captions-poll.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/app-channel.js'), 'utf8');
const start = src.indexOf('let _chLang = null');
const end = src.indexOf('function toggleCaptionsPanel(');
assert.ok(start > 0 && end > start, 'the captions code is where this test looks for it');

function box() {
    return {
        children: [], scrollHeight: 0, scrollTop: 0, clientHeight: 0,
        querySelector: () => null,
        appendChild(c) { this.children.push(c); },
        get firstChild() { return this.children[0]; },
        removeChild(c) { this.children.splice(this.children.indexOf(c), 1); },
    };
}
const els = { 'page-channel': { classList: { contains: () => true } } };
let lines = null;
els['ch-captions'] = {
    style: {}, classList: { remove() {} },
    set innerHTML(v) { lines = box(); },     // the panel's markup is new: so is its lines box
};
const asked = [];
const ctx = {
    document: {
        getElementById: (id) => (id === 'ch-captions-lines' ? lines : els[id] || null),
        createElement: () => ({ className: '', innerHTML: '' }),
    },
    api: (url) => new Promise((resolve) => { asked.push({ url, resolve }); }),
    esc: (s) => String(s),
    setInterval: (fn) => { ctx.interval = fn; return 1; },
    clearInterval: () => {},
    currentChannelUsername: null,
};
vm.createContext(ctx);
vm.runInContext(`${src.slice(start, end)}\n_chLang = { code: 'ja', name: 'Japanese', flag: '' };\nthis.start = _startCaptions; this.stop = _stopCaptions;`, ctx);

const settle = () => new Promise((r) => setImmediate(r));
const reply = (id, text) => ({ available: true, live: true, lines: [{ id, text }] });
const texts = () => lines.children.map((c) => c.innerHTML);

(async () => {
    // A's poll is pending when the viewer opens B; A's reply lands after B's panel is up.
    ctx.currentChannelUsername = 'a';
    ctx.start('a', 'A', true);
    const fromA = asked.pop();
    ctx.currentChannelUsername = 'b';
    ctx.start('b', 'B', true);
    const fromB = asked.pop();
    assert.match(fromB.url, /live-captions\/b\?after=0$/);
    fromA.resolve(reply(900, 'said on A'));
    await settle();
    assert.deepStrictEqual(texts(), [], 'A\'s late lines are not shown on B');
    fromB.resolve(reply(5, 'said on B'));
    await settle();
    assert.strictEqual(texts().length, 1);
    assert.match(texts()[0], /said on B/);
    ctx.interval();
    assert.match(asked.pop().url, /live-captions\/b\?after=5$/, 'B\'s cursor is B\'s own, not moved by A\'s reply');

    // A, then B, then A again: the first A run's reply is over too, though the name is the same.
    ctx.currentChannelUsername = 'a';
    ctx.start('a', 'A', true);
    const firstA = asked.pop();
    ctx.currentChannelUsername = 'b';
    ctx.start('b', 'B', true);
    asked.pop();
    ctx.currentChannelUsername = 'a';
    ctx.start('a', 'A', true);
    const secondA = asked.pop();
    firstA.resolve(reply(700, 'old run'));
    await settle();
    assert.deepStrictEqual(texts(), [], 'a reply of an earlier run adds nothing');
    secondA.resolve({ available: true, live: true, lines: [] });
    await settle();

    // A slow reply and the next tick: one question at a time, so its lines are not added twice.
    ctx.interval();
    assert.strictEqual(asked.length, 1);
    ctx.interval();
    assert.strictEqual(asked.length, 1, 'no second question while one is out');
    asked.pop().resolve(reply(9, 'once'));
    await settle();
    assert.strictEqual(texts().length, 1);
    ctx.interval();
    const late = asked.pop();
    assert.match(late.url, /after=9$/);

    // Captions stopped (the channel turned out English) while that poll was out: its reply changes nothing.
    ctx.stop();
    els['ch-captions'].style.display = 'none';
    late.resolve(reply(10, 'after stop'));
    await settle();
    assert.deepStrictEqual([texts().length, els['ch-captions'].style.display], [1, 'none']);

    console.log('channel-captions-poll: ok');
})().catch((e) => { console.error(e); process.exit(1); });
