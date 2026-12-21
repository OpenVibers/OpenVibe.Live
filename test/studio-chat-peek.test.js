'use strict';
// A peek and each message use independent clocks. The fixture runs the actual studio callbacks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const js = read('public/js/broadcast-studio.js'), css = read('public/css/features/broadcast.css');
assert.match(js, /addEventListener\('click', onChatPeek, true\)/, 'the tap has a fixed target before reveal');
assert.doesNotMatch(js, /addEventListener\('pointerdown', onChatPeek/);
assert.match(css, /visibility: hidden/);
assert.match(css, /\.bcs-chat-aged:not\(:focus-within\) \* \{ pointer-events: none; \}/);
let now = 0, serial = 0, observer = null, isColumn = false, portrait = true;
const timers = new Map();
const clock = { now: () => now };
function advance(end) {
    for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at; timers.delete(due[0]); due[1].f();
    }
    now = end;
}
const classes = () => { const s = new Set(); return {
    contains: c => s.has(c), add: c => s.add(c), remove: c => s.delete(c),
    toggle: (c, yes) => (yes ? s.add(c) : s.delete(c)),
}; };
let list = { children: [], getBoundingClientRect: () => ({ left: 0, top: 10, right: 200, bottom: 180, width: 200, height: 170 }) };
const side = { classList: classes(), querySelector: () => list };
class Observer { constructor(f) { this.run = f; } observe() { observer = this.run; } disconnect() { observer = null; } }
const c = { performance: clock, $: () => side, columns: () => isColumn, matchMedia: () => ({ matches: portrait }),
    MutationObserver: Observer, clearTimeout: id => timers.delete(id), setTimeout: (f, ms) => { const id = ++serial; timers.set(id, { f, at: now + ms }); return id; } };
const start = js.indexOf('    const CHAT_AGE_MS');
const end = js.indexOf('    function onPictureTap', start);
assert.ok(start >= 0 && end > start);
vm.runInNewContext(js.slice(start, end) + '\nthis.bind = watchChatAge; this.peek = onChatPeek;', c);
function append() { const row = { classList: classes() }; list.children.push(row); observer(); return row; }
const aged = row => row.classList.contains('bcs-chat-aged');
const peeking = () => side.classList.contains('bcs-chat-peek');
const tap = () => c.peek({ clientX: 112, clientY: 100 });
c.bind(list);
const old = append();
advance(19999); assert.ok(!aged(old));
advance(20000); assert.ok(aged(old));
c.peek({ clientX: 404, clientY: 15 }); assert.ok(!peeking());
tap(); assert.ok(peeking());
advance(21000); const early = append();
advance(33000); const late = append();
advance(39000); tap(); assert.ok(peeking(), 'renew the peek without resetting message time');
advance(41000); assert.ok(aged(early)); assert.ok(!aged(late)); assert.ok(peeking());
const newList = { ...list, children: [...list.children] }; list = newList; c.bind(list);
advance(53000); assert.ok(aged(late)); assert.ok(peeking());
advance(59000); assert.ok(!peeking());
isColumn = true; tap(); assert.ok(!peeking(), 'desktop column does not peek');
isColumn = false; portrait = false; tap(); assert.ok(!peeking(), 'landscape does not peek');
c.bind(null); assert.strictEqual(observer, null); assert.strictEqual(timers.size, 0);
console.log('studio-chat-peek: receipt deadlines inside a peek, renew/rebind, and phone-only click handling');
