'use strict';
// The owner, 12-20 (phone screenshot of "Trim & Name Your Clip"): "add delete clip button with no warning". Delete is
// one tap with no question; an Undo stays for 5 s (not a warning). The reviews of #1665 added, and this checks with the
// real code (stream-player.js's record helpers and the whole clip-delete.js, in linkedom with a clock this test moves):
//   - the delete is written before clip-delete.js loads (leaving at once loses nothing), per account;
//   - the notice has a 44 px Undo that takes focus; Undo sends nothing and gives focus back to what opened the editor;
//   - at 5 s one DELETE goes; "Clip deleted" only on success; a 404 is "no longer there" (it can be a masked refusal);
//     a refusal says the clip is still there; no answer tries again on the next load, three times, then says so;
//   - leaving during the window sends it with keepalive; a load after the window sends it; a restored page never sends
//     a second DELETE while the first is unanswered; another account's delete is left alone;
//   - while a delete waits or is sent, the clip's Save and reopen are refused and a late trim result is silent.
//   node test/clip-trim-delete.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

const pub = path.join(__dirname, '..', 'public');
const player = fs.readFileSync(path.join(pub, 'js', 'stream-player.js'), 'utf8');
const moduleSrc = fs.readFileSync(path.join(pub, 'js', 'clip-delete.js'), 'utf8');
const line = (start) => { const i = player.indexOf(start); assert.notEqual(i, -1, start); return player.slice(i, player.indexOf('\n', i)); };
const helpers = [line('const _cdR = '), line('const _cdHas = '), line('const _cdMark = ')].join('\n');
const trimHandlers = (() => { const i = player.indexOf('const _clipTrimHandlers = {'); return player.slice(i, player.indexOf('\n};', i) + 3); })();

const K = 'ov-clip-delete-v2';
function world({ answers = {}, store = {}, user = 7, now = 1000 } = {}) {
    const { document, CustomEvent: CE } = parseHTML('<!doctype html><html><body><button id="opener">Clip</button><div id="toast-container"></div></body></html>');
    const calls = [], toasts = [], timers = [], handlers = {};
    const clock = { now };
    const fetch = (url, opts = {}) => {
        const method = opts.method || 'GET';
        const id = url.split('/').pop();
        calls.push(`${method} ${id}${opts.keepalive ? ' keepalive' : ''}`);
        const a = answers[`${method} ${id}`] ?? 200;
        if (a === 'throw') return Promise.reject(new Error('offline'));
        if (a === 'hold') return new Promise(() => {});
        return Promise.resolve({ ok: a >= 200 && a < 300, status: a });
    };
    let active = null;
    const proto = document.defaultView && document.defaultView.HTMLElement && document.defaultView.HTMLElement.prototype;
    const HE = proto || Object.getPrototypeOf(document.createElement('button'));
    HE.focus = function () { active = this; };
    Object.defineProperty(document, 'activeElement', { get: () => active, configurable: true });
    const win = { currentUser: user ? { id: user } : null };
    const env = {
        document, window: win, fetch,
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
        toast: (m, t) => toasts.push([m, t]),
        setTimeout: (f, ms) => { timers.push({ at: clock.now + (ms || 0), f }); return timers.length; },
        clearTimeout: (n) => { if (timers[n - 1]) timers[n - 1].f = null; },
        addEventListener: (t, f) => { (handlers[t] = handlers[t] || []).push(f); },
        CustomEvent: CE || function (t, o) { return { type: t, detail: o && o.detail }; },
        MutationObserver: undefined,
        Date: { now: () => clock.now },
    };
    const rows = () => JSON.parse(store[K] || '[]');
    const advance = async (ms) => {
        clock.now += ms;
        for (const t of timers) if (t.f && t.at <= clock.now) { const f = t.f; t.f = null; f(); }
        await flush();
    };
    const fire = async (type, e = {}) => { (handlers[type] || []).forEach((f) => f(e)); await flush(); };
    return { env, calls, toasts, store, document, win, rows, advance, fire, clock, active: () => active };
}
const flush = () => new Promise((r) => setImmediate(r)).then(() => new Promise((r) => setImmediate(r)));
const run = (w, src) => { const keys = Object.keys(w.env); return new Function(...keys, src)(...keys.map((k) => w.env[k])); };
const load = async (w) => { run(w, moduleSrc); await flush(); };
const api = (w) => run(w, `${helpers}\n${trimHandlers}\nreturn { _cdR, _cdHas, _cdMark, _clipTrimHandlers };`);

(async () => {
    // written before the module loads, for this account only
    {
        const w = world();
        const p = api(w);
        assert.equal(p._cdMark(42), true, 'the player writes the delete itself');
        assert.deepEqual(w.rows().map((r) => [r.id, r.acct, r.state, r.until]), [[42, 7, 'waiting', 6000]], 'waiting for 5 s, for this account');
        assert.equal(p._cdHas(42, true), true, 'a waiting delete is open: Save and reopen are refused');
        assert.equal(world({ user: null }).env && api(world({ user: null }))._cdMark(42), false, 'signed out: nothing is written');
    }
    // the notice: a focused 44 px Undo; Undo sends nothing, says "Clip kept" and gives focus back
    {
        const w = world();
        api(w)._cdMark(42);
        await load(w);
        const opener = w.document.getElementById('opener');
        w.win.ovClipDelete(42, opener);
        await flush();
        const n = w.document.querySelector('.ov-clip-undo');
        const undoBtn = n && n.querySelector('button');
        assert.ok(undoBtn && undoBtn.textContent === 'Undo' && /min-height:\s*44px/.test(undoBtn.getAttribute('style')), 'a 44 px Undo in the notice');
        assert.equal(w.active(), undoBtn, 'Undo takes focus');
        undoBtn.click();
        await flush();
        assert.deepEqual(w.calls, [], 'Undo sends nothing');
        assert.deepEqual(w.rows(), [], 'and forgets the delete');
        assert.deepEqual(w.toasts, [['Clip kept', 'success']]);
        assert.equal(w.active(), opener, 'focus goes back to what opened the editor');
        await w.advance(6000);
        assert.deepEqual(w.calls, [], 'nothing is sent later either');
    }
    // the window ends: one DELETE; the answer decides what is said
    for (const [answer, said, state] of [[200, ['Clip deleted', 'success'], 'deleted'], [404, ['That clip is no longer there', 'info'], 'gone'], [403, ['Could not delete the clip: it is still there', 'error'], 'refused']]) {
        const w = world({ answers: { 'DELETE 42': answer } });
        api(w)._cdMark(42);
        await load(w);
        w.win.ovClipDelete(42);
        await w.advance(4999);
        assert.deepEqual(w.calls, [], 'nothing before the 5 s are up');
        await w.advance(1);
        assert.deepEqual(w.calls, ['DELETE 42'], `one DELETE at 5 s (${answer})`);
        assert.deepEqual(w.toasts, [said], `${answer}: ${said[0]}`);
        assert.equal(w.rows()[0].state, state);
        assert.equal(api(w)._cdHas(42, true), false, 'no longer open');
        assert.equal(w.document.querySelector('.ov-clip-undo'), null, 'the Undo notice is gone');
    }
    // no answer: kept as sent, tried again on the next loads, then said once after three tries
    {
        const store = {};
        const w1 = world({ answers: { 'DELETE 42': 'throw' }, store });
        api(w1)._cdMark(42);
        await load(w1);
        w1.win.ovClipDelete(42);
        await w1.advance(5000);
        assert.deepEqual(w1.toasts, [], 'no answer: nothing said yet');
        assert.equal(w1.rows()[0].state, 'sent');
        const w2 = world({ answers: { 'DELETE 42': 'throw' }, store, now: 9000 });
        await load(w2);
        assert.deepEqual(w2.calls, ['DELETE 42'], 'the next load tries again');
        const w3 = world({ answers: { 'DELETE 42': 'throw' }, store, now: 9500 });
        await load(w3);
        assert.deepEqual(w3.toasts, [['Could not reach the server: the clip may not be deleted', 'warning']], 'after three tries it says so');
        const w4 = world({ answers: { 'DELETE 42': 200 }, store, now: 9900 });
        await load(w4);
        assert.deepEqual([w4.calls, w4.toasts], [[], []], 'said once, never again');
    }
    // leaving during the window sends it now with keepalive; a later load reads the answer and sends no second one
    {
        const store = {};
        const w = world({ answers: { 'DELETE 42': 'hold' }, store });
        api(w)._cdMark(42);
        await load(w);
        w.win.ovClipDelete(42);
        await w.fire('pagehide');
        assert.deepEqual(w.calls, ['DELETE 42 keepalive'], 'leaving sends the delete at once');
        await w.fire('pageshow', { persisted: true });
        assert.deepEqual(w.calls, ['DELETE 42 keepalive'], 'a page restored by Back sends no second DELETE while the first is unanswered');
        const later = world({ answers: { 'DELETE 42': 404 }, store, now: 20000 });
        await load(later);
        assert.deepEqual(later.toasts, [['That clip is no longer there', 'info']], 'the next page says how it went (never a false "deleted")');
    }
    // navigated away before the module ever loaded: the next load past the window sends it
    {
        const store = {};
        const w0 = world({ store });
        api(w0)._cdMark(42);
        const w = world({ store, now: 30000 });
        await load(w);
        assert.deepEqual([w.calls, w.toasts], [['DELETE 42'], [['Clip deleted', 'success']]], 'the delete is not lost');
    }
    // another account's delete is left for that account
    {
        const store = { [K]: JSON.stringify([{ id: 5, acct: 99, state: 'waiting', until: 0 }]) };
        const w = world({ store });
        await load(w);
        assert.deepEqual([w.calls, w.rows().length], [[], 1], 'not sent, not forgotten');
    }
    // a late trim result about a deleted clip is silent; about a live clip it is said
    {
        const w = world();
        const p = api(w);
        p._cdMark(42);
        p._clipTrimHandlers.onReady({ id: 42 });
        p._clipTrimHandlers.onReady({ id: 43 });
        assert.deepEqual(w.toasts, [['Clip trimmed & saved!', 'success']], 'only the live clip\'s trim is announced');
    }
    // the player wiring: Delete writes before it loads; Save and reopen check the record; no old key
    assert.match(player, /if \(!_cdMark\(clipId\)\) \{ toast\('Could not delete the clip', 'error'\); return; \}\s*\n\s*deleted = true;/, 'Delete writes the record first');
    assert.match(player, /if \(deleted \|\| _cdHas\(clipId, true\)\) return;/, 'Save refuses a clip with an open delete');
    assert.match(player, /if \(_cdHas\(clipId, true\)\) \{ _clipDeleteSoon\(clipId, document\.activeElement\); return; \}/, 'reopen brings the notice back instead');
    assert.ok(!/ov-clip-delete-pending/.test(player + moduleSrc), 'the old key is gone');
    console.log('clip-trim-delete: written first, a focused 44 px Undo, one DELETE at 5 s, honest outcomes, retries, keepalive, per account, silent late trims');
})().catch((e) => { console.error(e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e); process.exit(1); });
