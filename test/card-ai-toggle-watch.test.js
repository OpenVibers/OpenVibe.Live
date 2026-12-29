'use strict';
/**
 * The card AI overview's chevron is refined (dropped where there is nothing to expand) by a watch _cardAiHTML starts
 * for a few seconds (public/js/app.js _watchAiToggles, 12-28). 12-28 review on 3b5678cc: an overview made before the
 * page has a body returned without a watch and never re-armed, so its chevron stayed unrefined. Now the watch starts
 * once the body is there (DOMContentLoaded), what was put in meanwhile is refined on the next frame, and asking again
 * while it waits arms it once.
 *   node test/card-ai-toggle-watch.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const app = fs.readFileSync(path.join(__dirname, '..', 'public/js/app.js'), 'utf8');
const from = app.indexOf('function _scanAiToggles() {');
const to = app.indexOf('\n// How long a stream slot', from);
assert.ok(from > 0 && to > from, 'app.js has _scanAiToggles and _watchAiToggles');

const listeners = [], observed = [], frames = [];
let scans = 0;
const document = {
    body: null,
    addEventListener: (type, fn, opts) => listeners.push({ type, fn, opts }),
    querySelectorAll: () => { scans++; return []; },
};
class MutationObserver {
    constructor(fn) { this.fn = fn; }
    observe(target, opts) { observed.push({ target, opts }); }
    takeRecords() { return []; }
    disconnect() {}
}
const ctx = { document, MutationObserver, _refineAiToggle: () => {}, requestAnimationFrame: (fn) => frames.push(fn), setTimeout: () => 1, Date };
vm.createContext(ctx);
vm.runInContext(app.slice(from, to) + '\nthis._watchAiToggles = _watchAiToggles;', ctx);

// before the body: nothing is observed yet, one wait for it is armed (asked twice, still one)
ctx._watchAiToggles();
ctx._watchAiToggles();
assert.strictEqual(observed.length, 0, 'nothing to observe before the body exists');
const waits = listeners.filter((l) => l.type === 'DOMContentLoaded');
assert.strictEqual(waits.length, 1, 'an overview made before the body arms one wait for it');

// the body arrives: the page is watched, and what was put in meanwhile is refined on the next frame
document.body = { id: 'body' };
waits[0].fn();
assert.strictEqual(observed.length, 1, 'the body is watched once it exists');
assert.strictEqual(observed[0].target, document.body);
assert.deepStrictEqual({ ...observed[0].opts }, { childList: true, subtree: true });
assert.strictEqual(scans, 0, 'refined only once laid out');
frames.splice(0).forEach((f) => f());
assert.strictEqual(scans, 1, 'the overviews made before the body are refined on the next frame');

// with a body, a new overview watches at once (no second wait)
ctx._watchAiToggles();
assert.strictEqual(listeners.filter((l) => l.type === 'DOMContentLoaded').length, 1, 'with a body, no wait is armed');

console.log('card-ai-toggle-watch: ok');
