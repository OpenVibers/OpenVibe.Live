'use strict';
// A channel whose answer does not come stays at its address (2027-01-02): a visit during a restart said "Channel not found" and went to
// the home page. Now the page asks again by itself (soon, then less often, at once when the connection is back), says so in its own
// place, and stops when the visitor goes on. Only a real "nobody has this name" says not found, and nothing goes home.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '../public/js/app-channel.js'), 'utf8');
const from = src.indexOf('const CHANNEL_AGAIN_MS'), to = src.indexOf('async function loadChannelPage(');
assert.ok(from > 0 && to > from, 'the code is where this test looks for it');
const body = src.slice(to, src.indexOf('// ── Channel Analytics ──', to));
assert.ok(!/navigate\('\/'\)|'Channel not found', 'error'/.test(body), 'a channel never sends its visitor to the home page');
assert.ok(body.indexOf('_channelAgainSoon(') < body.indexOf('showNotFound('), 'a late answer is asked for again before anything is called missing');

const timers = new Map(); let id = 0; const on = {}; const loads = []; const kids = [];
const el = (tag) => ({ tag, dataset: {}, children: [], setAttribute() {}, addEventListener(k, fn) { this['on' + k] = fn; }, replaceChildren(...c) { this.children = c; }, append(...c) { this.children.push(...c); } });
const ctx = {
    document: { getElementById: (x) => (x === 'page-channel' ? { prepend: (b) => kids.push(b) } : kids.find((b) => b.id === x) || null), createElement: el },
    window: { addEventListener: (k, fn) => { on[k] = fn; }, removeEventListener: (k, fn) => { if (on[k] === fn) delete on[k]; } },
    navigator: { onLine: true }, Math: { random: () => 0.4, min: Math.min },
    setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; }, clearTimeout: (t) => timers.delete(t),
    loadChannelPage: (...a) => { loads.push(a); }, currentChannelUsername: 'alice', currentPage: 'channel',
};
vm.createContext(ctx);
vm.runInContext(`${src.slice(from, to)}\nthis.soon = _channelAgainSoon; this.stop = _channelAgainStop;`, ctx);
const fire = () => { const [t, x] = [...timers][0]; timers.delete(t); x.fn(); return x.ms; };
const words = () => kids[0].children.map((c) => c.textContent).join('|');

// A first visit: words at once, the same visit again, a button from the third time, and the waits grow.
const waits = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => {
    ctx.currentChannelUsername = 'alice'; ctx.soon(['alice', 'cam', 7], n, true);
    assert.strictEqual(timers.size, 1);
    assert.strictEqual(words(), n < 2 ? 'One moment, this channel is on its way.' : 'This channel is taking longer than usual. It opens by itself as soon as it can.|Try now');
    const ms = Math.round(fire());
    assert.deepStrictEqual(loads.pop(), ['alice', 'cam', 7, n + 1]);
    assert.strictEqual(ctx.currentChannelUsername, null, 'the next try is a first drawing too');
    return ms;
});
assert.deepStrictEqual(waits, [1200, 2500, 5000, 9000, 15000, 20000, 20000, 20000]);
assert.strictEqual(kids.length, 1, 'one box');

// Back online, or Try now: at once, and once.
ctx.currentChannelUsername = 'alice'; ctx.navigator.onLine = false; ctx.soon(['alice', null, null], 0, true); assert.ok(words().startsWith('You are offline.'));
on.online(); assert.deepStrictEqual([loads.length, timers.size, 'online' in on], [1, 0, false]); loads.length = 0; ctx.navigator.onLine = true;
ctx.currentChannelUsername = 'alice'; ctx.soon(['alice', null, null], 3, true); kids[0].children[1].onclick(); assert.deepStrictEqual([loads.length, timers.size], [1, 0]); loads.length = 0;

// A page already drawn says nothing and keeps its channel.
const before = words(); ctx.currentChannelUsername = 'alice'; ctx.soon(['alice', null, null], 0, false); assert.strictEqual(words(), before);
fire(); assert.deepStrictEqual([loads.length, ctx.currentChannelUsername], [1, 'alice']); loads.length = 0;

// They went on: nothing is loaded over what they look at now.
ctx.soon(['alice', null, null], 0, true); ctx.currentChannelUsername = 'bob'; fire();
ctx.currentChannelUsername = 'alice'; ctx.soon(['alice', null, null], 0, true); ctx.currentPage = 'home'; fire();
ctx.stop(); assert.deepStrictEqual([loads.length, timers.size], [0, 0]);
console.log('channel-stays-put: a late channel is asked for again at its own address, says so, and never goes home');
