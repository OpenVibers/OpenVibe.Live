/**
 * A cross-document view transition's promises are handled on arrival (2026-11-28; RUM's errors: "Transition was skipped"
 * and "aborted because of invalid state" as unhandled rejections, after Shared's navbar learned to handle them).
 * pagereveal fires at the first render, before the deferred navbar runs, so index.html registers the listener inline,
 * first thing in the head.
 *
 *   node test/view-transition-quiet-early.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
const at = head.indexOf("['pagereveal','pageswap']");
assert.ok(at > 0, 'the head listens for pagereveal and pageswap');
const firstOther = Math.min(...['<link', '<script src', '<style'].map((t) => { const i = head.indexOf(t); return i < 0 ? Infinity : i; }));
assert.ok(at < firstOther, 'before any stylesheet or script: nothing can delay it past the first render');

// It handles every promise the transition has, and a page without a transition is left alone.
const script = /<script>(\['pagereveal','pageswap'\][\s\S]*?)<\/script>/.exec(head)[1];
// The arriving page (pagereveal) and the page being left (pageswap, 12-11 UI note #479: "aborted because of invalid
// state" when a navigation is cancelled) both handle their transition's promises.
const handlers = {};
vm.runInNewContext(script, { addEventListener: (type, f) => { handlers[type] = f; } });
for (const type of ['pagereveal', 'pageswap']) {
    const handler = handlers[type];
    assert.strictEqual(typeof handler, 'function', type);
    const caught = [];
    const promise = (name) => ({ catch: (f) => { caught.push(name); return f; } });
    handler({ viewTransition: { finished: promise('finished'), ready: promise('ready'), updateCallbackDone: promise('updateCallbackDone') } });
    assert.deepStrictEqual(caught.sort(), ['finished', 'ready', 'updateCallbackDone'], `${type}: all three handled`);
    handler({ viewTransition: null });
    handler({});
}
console.log('view-transition-quiet-early: a view transition\'s promises are handled from the first render');
