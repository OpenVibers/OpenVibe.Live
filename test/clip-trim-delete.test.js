'use strict';
// The owner, 12-20 (phone screenshot of "Trim & Name Your Clip" on a channel page): "add delete clip button with no
// warning". Delete is one tap: the dialog closes with no question, a toast says "Deleting clip…" with Undo, and 5 s later
// the clip is deleted on the server; "Clip deleted" only once the server confirmed it. The 12-20 review added: Delete
// only for a clip just made that the server lets this person delete (never a deduplicated, older clip), one pending
// delete per clip, a failure says so (also after leaving the page), a Save on its way is never raced, focus goes to Undo
// and back, 44 px targets, and the danger *text* colour. The code loads on first use (features.json → clip-delete).
//   node test/clip-trim-delete.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

const pub = path.join(__dirname, '..', 'public');
const player = fs.readFileSync(path.join(pub, 'js', 'stream-player.js'), 'utf8');
const module_ = fs.readFileSync(path.join(pub, 'js', 'clip-delete.js'), 'utf8');
const pick = (name) => {
    const start = player.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name);
    return player.slice(start, player.indexOf('\n}\n', start) + 2);
};

function world({ status = 200, stored = null, fetchHold = false } = {}) {
    const { window, document } = parseHTML('<!doctype html><html><body><button id="opener">Clip</button><div id="toast-container"></div></body></html>');
    const calls = [];
    const toasts = [];
    const timers = [];
    const listeners = {};
    const store = { token: 'tok' };
    if (stored) store['ov-clip-delete-pending'] = stored;
    const holds = [];
    const win = {
        addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
        removeEventListener: (t, f) => { listeners[t] = (listeners[t] || []).filter((x) => x !== f); },
        fire: (t) => (listeners[t] || []).slice().forEach((f) => f()),
        listeners,
    };
    const fetch = (url, opts = {}) => {
        calls.push({ url, method: opts.method || 'GET', keepalive: !!opts.keepalive });
        if (fetchHold && (opts.method || 'GET') === 'POST') return new Promise((res) => holds.push(res));
        return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => ({}) });
    };
    const env = {
        document, window: win, fetch,
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
        toast: (m, t) => toasts.push([m, t]),
        setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].f = null; },
        ov: { load: () => Promise.resolve() },
    };
    const proto = window.HTMLElement && window.HTMLElement.prototype;
    if (proto) { proto.play = function () { return Promise.resolve(); }; proto.pause = function () {}; }
    // linkedom has no focus: track it (and compare ids, never nodes: a failing assert would print the whole tree)
    let active = null;
    if (proto) proto.focus = function () { active = this; };
    Object.defineProperty(document, 'activeElement', { get: () => active, configurable: true });
    return { env, calls, toasts, timers, win, document, store, holds };
}

// clip-delete.js runs as the page would run it; then the named player functions with the same globals
function load(w, names = []) {
    const keys = Object.keys(w.env);
    new Function(...keys, module_)(...keys.map((k) => w.env[k]));
    if (!names.length) return {};
    return new Function(...keys, names.map(pick).join('\n') + `\nreturn { ${names.join(', ')} };`)(...keys.map((k) => w.env[k]));
}
const flush = () => new Promise((r) => setImmediate(r));
const run = async (w) => { for (const t of w.timers.slice()) if (t.f) { const f = t.f; t.f = null; await f(); } await flush(); };

(async () => {
    // Undo: nothing is deleted, focus goes back, "Clip kept"
    let w = world();
    load(w);
    const opener = w.document.getElementById('opener');
    let h = w.env.window.ovClipDelete(42, { focusBack: opener });
    const t = w.document.querySelector('.clip-undo-toast');
    assert.ok(t, 'the toast is there with Undo');
    assert.match(t.textContent, /Deleting clip…\s*Undo/, 'it says the clip is being deleted, not that it is gone');
    assert.equal(w.document.activeElement && w.document.activeElement.className, 'clip-undo-btn', 'focus is on Undo');
    assert.match(w.document.querySelector('.clip-undo-btn').style.cssText, /min-height:\s*44px/, 'Undo is a 44 px target');
    w.document.querySelector('.clip-undo-btn').click();
    assert.equal(w.document.querySelector('.clip-undo-toast'), null, 'Undo takes the toast away');
    await run(w);
    w.win.fire('pagehide');
    assert.deepEqual(w.calls, [], 'Undo: the clip is not deleted');
    assert.deepEqual(w.toasts.at(-1), ['Clip kept', 'success']);
    assert.equal(w.document.activeElement && w.document.activeElement.id, 'opener', 'focus is back where it was');

    // no Undo: deleted once after 5 s, and "Clip deleted" only after the server said so
    w = world();
    load(w);
    w.env.window.ovClipDelete(42);
    assert.equal(w.timers[0].ms, 5000, 'five seconds to undo');
    assert.deepEqual(w.toasts, [], 'no "Clip deleted" before the server confirmed');
    await run(w);
    assert.deepEqual(w.calls, [{ url: '/api/clips/42', method: 'DELETE', keepalive: false }], 'then deleted, once');
    assert.deepEqual(w.toasts.at(-1), ['Clip deleted', 'success'], 'confirmed, then said');

    // one pending delete per clip: a second press joins the first, and Undo undoes it
    w = world();
    load(w);
    const a = w.env.window.ovClipDelete(42);
    const b = w.env.window.ovClipDelete(42);
    assert.ok(a === b, 'the same pending delete');
    assert.equal(w.document.querySelectorAll('.clip-undo-toast').length, 1, 'one toast');
    a.undo();
    await run(w);
    assert.deepEqual(w.calls, [], 'Undo stopped the only timer');

    // the server refuses: it says the clip is still there
    w = world({ status: 500 });
    load(w);
    w.env.window.ovClipDelete(5);
    await run(w);
    assert.deepEqual(w.toasts.at(-1), ['Could not delete the clip: it is still there', 'error']);

    // leaving the page mid-wait: deleted at once (keepalive) and remembered; the next load confirms and says so
    w = world();
    load(w);
    w.env.window.ovClipDelete(7);
    w.win.fire('pagehide');
    await run(w);
    assert.deepEqual(w.calls, [{ url: '/api/clips/7', method: 'DELETE', keepalive: true }], 'a page left mid-wait still deletes, once');
    assert.equal(w.store['ov-clip-delete-pending'], '[7]', 'and remembers it');
    const next = world({ status: 404, stored: '[7]' });
    load(next);
    await flush(); await flush();
    assert.deepEqual(next.calls, [{ url: '/api/clips/7', method: 'DELETE', keepalive: false }], 'the next page finishes it');
    assert.deepEqual(next.toasts, [['Clip deleted', 'success']], 'already gone counts as deleted, and it is said');
    assert.equal(next.store['ov-clip-delete-pending'], undefined, 'and forgets it');
    const broken = world({ status: 500, stored: '[8]' });
    load(broken);
    await flush(); await flush();
    assert.deepEqual(broken.toasts, [['Could not delete the clip: it is still there', 'error']], 'a failure while leaving is not silent');

    // the dialog: Delete only when the server allows it, for a clip just made; one tap, no question
    w = world();
    let f = load(w, ['_clipDeleteSoon', '_buildClipTrimModal']);
    f._buildClipTrimModal(9, 30, '', { canDelete: false });
    assert.equal(w.document.getElementById('clip-trim-delete'), null, 'no Delete without the right (or for an older, deduplicated clip)');
    w.document.getElementById('clip-trim-overlay').remove();
    f._buildClipTrimModal(9, 30, '', { canDelete: true });
    const del = w.document.getElementById('clip-trim-delete');
    assert.ok(del && /Delete/.test(del.textContent), 'the dialog has Delete');
    assert.match(del.getAttribute('style'), /min-height:\s*44px/, 'Delete is a 44 px target');
    assert.match(del.getAttribute('style'), /color:\s*var\(--danger-text/, 'in the danger text colour (4.5:1 on every theme)');
    del.click();
    await flush();
    assert.equal(w.document.getElementById('clip-trim-overlay'), null, 'one tap closes the dialog, no confirm');
    assert.ok(w.document.querySelector('.clip-undo-toast'), 'and the undo toast shows');
    assert.ok(!/confirm\(/.test(module_) && !/confirm\(/.test(pick('_buildClipTrimModal')), 'no warning dialog');

    // a Save on its way is never raced by Delete (a late Save would start tracking a deleted clip)
    w = world({ fetchHold: true });
    f = load(w, ['_clipDeleteSoon', '_buildClipTrimModal']);
    f._buildClipTrimModal(11, 30, '', { canDelete: true });
    w.document.getElementById('clip-trim-save').click();
    w.document.getElementById('clip-trim-delete').click();
    await flush();
    assert.ok(w.document.getElementById('clip-trim-overlay'), 'Delete waits for the Save on its way');
    assert.equal(w.document.querySelector('.clip-undo-toast'), null, 'nothing is being deleted');

    // who may delete, from the server's answer: can_delete and a clip this press made
    const open = pick('openClipTrimEditor');
    assert.match(open, /opts\.fresh !== false && clip\.can_delete === true/, 'the editor asks for both');
    assert.match(player, /openClipTrimEditor\(clipId, \{ fresh: !dedup \}\)/, 'a deduplicated clip opens without Delete');
    console.log('clip trim delete: one tap, no warning, Undo for 5 s, confirmed before said, one per clip, never silent, 44 px');
})().catch((e) => { console.error(e); process.exit(1); });
