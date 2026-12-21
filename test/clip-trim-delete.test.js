'use strict';
// The owner, 12-20 (phone screenshot of "Trim & Name Your Clip" on a channel page): "add delete clip button with no
// warning". The dialog has Delete: one tap closes it with no question, a toast says "Clip deleted" with Undo, and the
// clip is deleted on the server 5 s later unless Undo was pressed, or at once when the page is left.
//   node test/clip-trim-delete.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
const pick = (name) => {
    const start = src.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name);
    return src.slice(start, src.indexOf('\n}\n', start) + 2);
};

function world() {
    const { window, document } = parseHTML('<!doctype html><html><body><div id="toast-container"></div></body></html>');
    const calls = [];
    const toasts = [];
    const timers = [];
    const listeners = {};
    const win = {
        addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
        removeEventListener: (t, f) => { listeners[t] = (listeners[t] || []).filter((x) => x !== f); },
        fire: (t) => (listeners[t] || []).slice().forEach((f) => f()),
        listeners,
    };
    const fetch = (url, opts = {}) => { calls.push({ url, method: opts.method || 'GET', keepalive: !!opts.keepalive }); return Promise.resolve({ ok: true, json: async () => ({}) }); };
    const env = {
        document, window: win, fetch,
        localStorage: { getItem: () => 'tok' },
        toast: (m, t) => toasts.push([m, t]),
        setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].f = null; },
    };
    // the dialog's <video> has no media in linkedom
    const proto = window.HTMLElement && window.HTMLElement.prototype;
    if (proto) { proto.play = function () { return Promise.resolve(); }; proto.pause = function () {}; }
    return { env, calls, toasts, timers, win, document };
}

function load(w, names) {
    const keys = Object.keys(w.env);
    return new Function(...keys, names.map(pick).join('\n') + `\nreturn { ${names.join(', ')} };`)(...keys.map((k) => w.env[k]));
}

(async () => {
    // Undo: nothing is deleted
    let w = world();
    let f = load(w, ['_clipDeleteSoon']);
    let h = f._clipDeleteSoon(42);
    assert.ok(w.document.querySelector('.clip-undo-toast'), 'the toast says it with Undo');
    assert.match(w.document.querySelector('.clip-undo-toast').textContent, /Clip deleted\s*Undo/);
    w.document.querySelector('.clip-undo-btn').click();
    assert.equal(w.document.querySelector('.clip-undo-toast'), null, 'Undo takes the toast away');
    w.timers.forEach((t) => t.f && t.f());
    w.win.fire('pagehide');
    assert.deepEqual(w.calls, [], 'Undo: the clip is not deleted');
    assert.deepEqual(w.toasts.at(-1), ['Clip kept', 'success']);

    // no Undo: deleted after the wait (5 s), once
    w = world();
    f = load(w, ['_clipDeleteSoon']);
    f._clipDeleteSoon(42);
    assert.equal(w.timers[0].ms, 5000, 'five seconds to undo');
    assert.deepEqual(w.calls, [], 'nothing deleted before the wait');
    await w.timers[0].f();
    w.win.fire('pagehide');
    assert.deepEqual(w.calls, [{ url: '/api/clips/42', method: 'DELETE', keepalive: false }], 'then deleted, once');

    // leaving the page deletes at once (keepalive)
    w = world();
    f = load(w, ['_clipDeleteSoon']);
    f._clipDeleteSoon(7);
    w.win.fire('pagehide');
    w.timers.forEach((t) => t.f && t.f());
    assert.deepEqual(w.calls, [{ url: '/api/clips/7', method: 'DELETE', keepalive: true }], 'a page left mid-wait still deletes');

    // the dialog: Delete closes it at once, no question
    w = world();
    f = load(w, ['_clipDeleteSoon', '_buildClipTrimModal']);
    f._buildClipTrimModal(9, 30, '');
    const del = w.document.getElementById('clip-trim-delete');
    assert.ok(del && /Delete/.test(del.textContent), 'the dialog has Delete');
    del.click();
    assert.equal(w.document.getElementById('clip-trim-overlay'), null, 'one tap closes the dialog, no confirm');
    assert.ok(w.document.querySelector('.clip-undo-toast'), 'and the undo toast shows');
    assert.ok(!/confirm\(/.test(pick('_clipDeleteSoon')) && !/confirm\(/.test(pick('_buildClipTrimModal')), 'no warning dialog');

    console.log('clip trim delete: one tap, no warning, Undo for 5 s, deleted once (at once when the page is left)');
})().catch((e) => { console.error(e); process.exit(1); });
