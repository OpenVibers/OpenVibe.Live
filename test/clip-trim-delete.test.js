'use strict';
// The owner, 12-20 (phone screenshot of "Trim & Name Your Clip" on a channel page): "add delete clip button with no
// warning". Delete is one tap: the dialog closes with no question and the clip is deleted at once. The reviews of 12-20
// added: Delete only for a clip this press made that the server lets the person delete (never a deduplicated, older
// clip); "Clip deleted" only once verified (a 404 is checked with a GET, since it can be a refusal); one delete per clip;
// a delete in flight when the page is left is checked and reported on the next load; never racing a Save on its way;
// focus back to what opened the editor; 44 px; the danger text colour on a transparent button; the code loads on first
// use (features.json → clip-delete) so the player and embeds stay small.
//   node test/clip-trim-delete.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

const pub = path.join(__dirname, '..', 'public');
const player = fs.readFileSync(path.join(pub, 'js', 'stream-player.js'), 'utf8');
const moduleSrc = fs.readFileSync(path.join(pub, 'js', 'clip-delete.js'), 'utf8');
const pick = (name) => {
    const start = player.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name);
    return player.slice(start, player.indexOf('\n}\n', start) + 2);
};

// answers: { 'DELETE 42': 200, 'GET 42': 404, ... }; 'throw' = no answer; 'hold' = never answers
function world({ answers = {}, stored = null } = {}) {
    const { window, document } = parseHTML('<!doctype html><html><body><button id="opener">Clip</button><div id="toast-container"></div></body></html>');
    const calls = [];
    const toasts = [];
    const store = { token: 'tok' };
    if (stored) store['ov-clip-delete-pending'] = stored;
    const fetch = (url, opts = {}) => {
        const method = opts.method || 'GET';
        const id = url.split('/').pop();
        calls.push(`${method} ${url}${opts.keepalive ? ' keepalive' : ''}`);
        const a = answers[`${method} ${id}`] ?? 200;
        if (a === 'throw') return Promise.reject(new Error('offline'));
        if (a === 'hold') return new Promise(() => {});
        return Promise.resolve({ ok: a >= 200 && a < 300, status: a, json: async () => ({}) });
    };
    const win = {};
    const env = {
        document, window: win, fetch,
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
        toast: (m, t) => toasts.push([m, t]),
        setTimeout: (f) => f(),
        ov: { load: () => Promise.resolve() },
    };
    const proto = window.HTMLElement && window.HTMLElement.prototype;
    let active = null;
    if (proto) {
        proto.play = function () { return Promise.resolve(); };
        proto.pause = function () {};
        proto.focus = function () { active = this; };   // linkedom has no focus; compare ids, never nodes
    }
    Object.defineProperty(document, 'activeElement', { get: () => active, configurable: true });
    return { env, calls, toasts, store, document, win };
}
function load(w, names = []) {
    const keys = Object.keys(w.env);
    new Function(...keys, moduleSrc)(...keys.map((k) => w.env[k]));
    if (!names.length) return {};
    return new Function(...keys, names.map(pick).join('\n') + `\nreturn { ${names.join(', ')} };`)(...keys.map((k) => w.env[k]));
}
const settle = () => new Promise((r) => setImmediate(r));

(async () => {
    // deleted at once; "Clip deleted" only after the server confirmed
    let w = world();
    load(w);
    let p = w.win.ovClipDelete(42);
    assert.deepEqual(w.toasts, [], 'nothing said before the answer');
    assert.equal(w.store['ov-clip-delete-pending'], '[42]', 'remembered while in flight');
    assert.equal(await p, 'deleted');
    assert.deepEqual(w.calls, ['DELETE /api/clips/42 keepalive'], 'one DELETE, kept alive if the page is left');
    assert.deepEqual(w.toasts, [['Clip deleted', 'success']]);
    assert.equal(w.store['ov-clip-delete-pending'], undefined, 'and forgotten');

    // a 404 can be a refusal: a GET checks, and only a clip that is really gone counts as deleted
    w = world({ answers: { 'DELETE 5': 404, 'GET 5': 404 } });
    load(w);
    assert.equal(await w.win.ovClipDelete(5), 'deleted');
    assert.deepEqual(w.toasts.at(-1), ['Clip deleted', 'success'], 'gone for real: deleted');
    w = world({ answers: { 'DELETE 6': 404, 'GET 6': 200 } });
    load(w);
    assert.equal(await w.win.ovClipDelete(6), 'failed');
    assert.deepEqual(w.toasts.at(-1), ['Could not delete the clip: it is still there', 'error'], 'a refusal is not a delete');

    // the server refuses, or does not answer
    w = world({ answers: { 'DELETE 7': 500 } });
    load(w);
    assert.equal(await w.win.ovClipDelete(7), 'failed');
    w = world({ answers: { 'DELETE 8': 'throw' } });
    load(w);
    assert.equal(await w.win.ovClipDelete(8), 'unknown');
    assert.equal(w.toasts.at(-1)[1], 'warning', 'no answer is said as such');
    assert.equal(w.store['ov-clip-delete-pending'], '[8]', 'and kept for the next load to check');

    // one delete per clip at a time
    w = world({ answers: { 'DELETE 9': 'hold' } });
    load(w);
    w.win.ovClipDelete(9);
    assert.equal(await w.win.ovClipDelete(9), null, 'a second press while the first is on its way does nothing');
    assert.equal(w.win.ovClipDeleting(9), true);
    assert.deepEqual(w.calls, ['DELETE /api/clips/9 keepalive']);

    // the next load finishes what the last page left in flight, and says how it went
    w = world({ stored: '[11]', answers: { 'GET 11': 404 } });
    load(w);
    await settle(); await settle();
    assert.deepEqual(w.toasts, [['Clip deleted', 'success']], 'verified gone: said');
    assert.equal(w.store['ov-clip-delete-pending'], undefined);
    w = world({ stored: '[12]', answers: { 'GET 12': 200, 'DELETE 12': 500 } });
    load(w);
    await settle(); await settle(); await settle();
    assert.deepEqual(w.toasts, [['Could not delete the clip: it is still there', 'error']], 'still there and refused: never silent');

    // the dialog: Delete only when allowed for a clip just made; one tap, no question, focus back to the opener
    w = world();
    let f = load(w, ['_clipDeleteSoon', '_buildClipTrimModal']);
    f._buildClipTrimModal(21, 30, '', { canDelete: false });
    assert.equal(w.document.getElementById('clip-trim-delete'), null, 'no Delete without the right, or for an older deduplicated clip');
    w.document.getElementById('clip-trim-overlay').remove();
    const opener = w.document.getElementById('opener');
    f._buildClipTrimModal(21, 30, '', { canDelete: true, opener });
    const del = w.document.getElementById('clip-trim-delete');
    const st = del.getAttribute('style');
    assert.match(st, /min-height:\s*44px/, '44 px');
    assert.match(st, /background:\s*transparent/, 'on the dialog, not on a button fill');
    assert.match(st, /color:\s*var\(--danger-text,\s*var\(--danger/, 'in the danger text colour');
    del.click();
    await settle();
    assert.equal(w.document.getElementById('clip-trim-overlay'), null, 'one tap closes the dialog, no confirm');
    assert.equal(w.document.activeElement && w.document.activeElement.id, 'opener', 'focus goes back to what opened it');
    await settle(); await settle();
    assert.ok(w.calls.includes('DELETE /api/clips/21 keepalive'), 'and the clip is deleted at once');
    assert.ok(!/confirm\(/.test(moduleSrc) && !/confirm\(/.test(pick('_buildClipTrimModal')), 'no warning dialog');

    // a Save on its way is never raced by Delete
    w = world({ answers: { 'POST trim': 'hold' } });
    f = load(w, ['_clipDeleteSoon', '_buildClipTrimModal']);
    f._buildClipTrimModal(31, 30, '', { canDelete: true });
    w.document.getElementById('clip-trim-save').click();
    w.document.getElementById('clip-trim-delete').click();
    await settle();
    assert.ok(w.document.getElementById('clip-trim-overlay'), 'Delete waits for the Save on its way');
    assert.ok(!w.calls.some((c) => c.startsWith('DELETE')), 'nothing deleted');

    // who may delete, and no editor for a clip whose delete is on its way
    const open = pick('openClipTrimEditor');
    assert.match(open, /opts\.fresh !== false && clip\.can_delete === true/, 'the editor asks for both');
    assert.match(open, /ovClipDeleting && window\.ovClipDeleting\(clipId\)/, 'no editor while its delete is on its way');
    assert.match(player, /openClipTrimEditor\(clipId, \{ fresh: !dedup \}\)/, 'a deduplicated clip opens without Delete');
    console.log('clip trim delete: one tap, no warning, deleted at once, verified before said, one per clip, never silent, 44 px');
})().catch((e) => { console.error(e && e.message ? e.message : e); process.exit(1); });
