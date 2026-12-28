'use strict';
/**
 * The badge naming another of the streamer's streams is written once per run (12-27, the owner: "make it only show badge
 * for first message in that chat"). The real functions from chat.js, over rows as the chat holds them.
 *
 *   node test/chat-origin-runs.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const from = js.indexOf('const _chatOriginLanded = new Set();');
const to = js.indexOf('function addChatMessage(msg) {');
assert.ok(from > 0 && to > from, 'the run rules are in chat.js, before addChatMessage');

let frame = null;
const ctx = { requestAnimationFrame: (fn) => { frame = fn; return 1; }, Set };
vm.createContext(ctx);
vm.runInContext(js.slice(from, to), ctx);

const chat = { children: [] };
const row = (slot, ...classes) => {
    const has = new Set(['chat-msg', ...classes]);
    return { isConnected: true, parentElement: chat, dataset: slot ? { originSlot: String(slot) } : {},
        classList: { contains: (c) => has.has(c), toggle: (c, on) => { if (on) has.add(c); else has.delete(c); } } };
};
const shown = () => chat.children.map((r) => (r.classList.contains('system') ? 's' : !r.dataset.originSlot ? '-' : r.classList.contains('is-origin-repeat') ? '.' : 'B')).join('');

// A run says its stream once; a system row does not break it, this stream's own message or a third stream does.
chat.children = [row(1), row(1), row(0, 'system'), row(1), row(0), row(1), row(2), row(2), row(1)];
ctx._chatOriginRuns(chat);
assert.strictEqual(shown(), 'B.s.-BB.B');

// Older messages are built off screen and moved in afterwards: the pass looks where a row landed, once a frame.
chat.children = [row(1), row(1), row(1)];
const early = row(1);
early.isConnected = false;
ctx._chatOriginNote(early);
chat.children.forEach((r) => ctx._chatOriginNote(r));
assert.strictEqual(typeof frame, 'function', 'one pass is waiting for the frame');
frame();
assert.strictEqual(shown(), 'B..');

// The oldest rows go: the first one left carries the badge again.
chat.children = chat.children.slice(1);
ctx._chatOriginRuns(chat);
assert.strictEqual(shown(), 'B.');
assert.match(js, /_chatDropOldest\(container, extra\);\s*_chatOriginRuns\(container\);/, 'a trim looks again');
assert.match(js, /el\.dataset\.originSlot = String\(_srcManagedId\);\s*_chatOriginNote\(el\);/, 'every row from another stream hands itself in');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
assert.match(css, /\.chat-msg-otherslot\.is-origin-repeat \.chat-origin-badge \{ display: none; \}/);
// A card is as tall as what is in it (a fixed 44px cut the Rundown card's picture and time).
assert.ok(!/\.chat-event-compact\.chat-ev \{[^}]*[^-]height:44px/.test(css.replace(/min-height:44px/g, '')), 'no fixed height on a chat card');
console.log('chat origin runs: one badge a run, wherever the rows came from');
