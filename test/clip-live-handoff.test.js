/**
 * The Clip button's creation and its handoff (public/js/stream-player.js, run here with a stand-in fetch).
 *
 * A clip belongs to the account that pressed Clip, not to the token it was sent with. When that account's token
 * is refreshed while the clip is made, the ready reply still says so and opens the trim editor, the queued reply
 * still follows the cut, and the warming-up retry and the browser-buffer fallback go out once with the refreshed
 * token. A refreshed token is first proven to be the account's (/api/auth/me). Another account never gets the
 * toast or the editor; a queued cut stays the initiating account's (followed with its id, so ov-clip-jobs.js
 * parks it while someone else is signed in).
 *
 *   node test/clip-live-handoff.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/stream-player.js'), 'utf8');
const from = source.indexOf('let liveClipRequestInFlight = false;');
const to = source.indexOf('/** Whether this browser lets', from);
assert.ok(from >= 0 && to > from, 'the Clip button code is in stream-player.js');
const code = source.slice(from, to);

const EBML = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x86]);

// One page with the Clip button: `replies` answers each POST /api/vods/clips in turn and may change the sign-in
// while it is answered (`during`); /api/auth/me answers for the token it is sent (`me`).
function page({ replies, me = token => ({ status: 200, body: { user: { id: Number(token.split('-')[0]) } } }) }) {
    const calls = { creates: [], me: [], toasts: [], editors: [], follows: [] };
    const ctx = {
        console, Promise, JSON, Math, Number, String, Date, Error, Blob, FormData, Uint8Array,
        currentUser: { id: 7 },
        token: '7-a',
        streamRef: { id: 5 },
        CLIP_BUFFER_SECONDS: 30,
        clipHeaderChunk: new Blob([EBML]),
        clipChunks: [1, 2, 3].map(i => ({ data: new Blob([new Uint8Array([i])]), startStreamSeconds: i, endStreamSeconds: i + 1 })),
        clipStreamId: 5,
        clipRecorderMimeType: 'video/webm',
        _clipPrevSegment: null,
        document: { getElementById: () => null, activeElement: null, fullscreenElement: null },
        toast: (msg, kind) => calls.toasts.push(msg),
        loadClipEdits: async () => {},
        clipEditorRoute: () => () => true,
        showClipEditor: async (clipId, session) => { calls.editors.push({ clipId, actor: session.actor }); },
        // The 5 s warm-up wait runs at once; the slow-progress toasts never fire.
        setTimeout: (fn, ms) => { if (ms === 5000) Promise.resolve().then(fn); return {}; },
        clearTimeout: () => {},
    };
    ctx.getStoredAuthToken = () => ctx.token;
    ctx.window = { OVClipJobs: { follow: (clipId, jobId, h, kind, actor) => calls.follows.push({ clipId, jobId, kind, actor }) } };
    ctx.fetch = async (url, opts = {}) => {
        const sent = String(opts.headers?.Authorization || '').slice(7);
        if (url === '/api/auth/me') {
            calls.me.push(sent);
            const r = me(sent);
            if (r.during) r.during(ctx);
            return { ok: r.status === 200, status: r.status, json: async () => r.body };
        }
        assert.strictEqual(url, '/api/vods/clips');
        calls.creates.push({ token: sent, upload: opts.body instanceof FormData });
        const r = replies.shift();
        assert.ok(r, 'no more creations than replies');
        if (r.during) r.during(ctx);
        return { ok: r.status === 200, status: r.status, json: async () => r.body };
    };
    vm.createContext(ctx);
    vm.runInContext(code, ctx);
    return { ctx, calls, press: () => vm.runInContext('createLiveClip()', ctx) };
}
const refresh = ctx => { ctx.token = '7-b'; };
const other = ctx => { ctx.currentUser = { id: 8 }; ctx.token = '8-a'; };
const ready = (during) => ({ status: 200, body: { clip: { id: 42, status: 'ready' } }, during });
const queued = (during) => ({ status: 200, body: { clip: { id: 42, status: 'processing', job_id: 'mjob_1' } }, during });

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test('baseline: a ready clip opens the editor without asking /auth/me', async () => {
    const p = page({ replies: [ready()] });
    await p.press();
    assert.deepStrictEqual(p.calls.me, []);
    assert.deepStrictEqual(p.calls.editors, [{ clipId: 42, actor: 7 }]);
    assert.ok(p.calls.toasts.includes('Clip created! — Trim & title it'));
});

test('ready reply after a same-account token refresh: still announced and the editor opens', async () => {
    const p = page({ replies: [ready(refresh)] });
    await p.press();
    assert.deepStrictEqual(p.calls.creates, [{ token: '7-a', upload: false }], 'one creation');
    assert.deepStrictEqual(p.calls.me, ['7-b'], 'the refreshed token is proven to be the account');
    assert.ok(p.calls.toasts.includes('Clip created! — Trim & title it'), p.calls.toasts.join(' | '));
    assert.deepStrictEqual(p.calls.editors, [{ clipId: 42, actor: 7 }]);
});

test('queued reply after a same-account token refresh: the cut is followed for the account', async () => {
    const p = page({ replies: [queued(refresh)] });
    await p.press();
    assert.deepStrictEqual(p.calls.creates.length, 1, 'one creation');
    assert.deepStrictEqual(p.calls.follows, [{ clipId: 42, jobId: 'mjob_1', kind: null, actor: 7 }]);
    assert.ok(p.calls.toasts.includes('Clip created — cutting it on the server…'), p.calls.toasts.join(' | '));
    assert.deepStrictEqual(p.calls.editors, [], 'the editor opens when the cut is ready, not before');
});

test('browser fallback after a same-account token refresh: one upload with the refreshed token, then the editor', async () => {
    const p = page({ replies: [{ status: 404, body: { no_recording: true }, during: refresh }, ready()] });
    await p.press();
    assert.deepStrictEqual(p.calls.creates, [{ token: '7-a', upload: false }, { token: '7-b', upload: true }]);
    assert.ok(p.calls.toasts.some(t => /^Clip created! \(\d+s\) — Trim & title it$/.test(t)), p.calls.toasts.join(' | '));
    assert.deepStrictEqual(p.calls.editors, [{ clipId: 42, actor: 7 }]);
});

test('browser fallback with a refresh during the upload: still handed to the account', async () => {
    const p = page({ replies: [{ status: 404, body: { no_recording: true } }, ready(refresh)] });
    await p.press();
    assert.deepStrictEqual(p.calls.creates.map(c => c.token), ['7-a', '7-a']);
    assert.deepStrictEqual(p.calls.editors, [{ clipId: 42, actor: 7 }]);
});

test('warming-up retry after a same-account token refresh: retried once with the refreshed token', async () => {
    const p = page({ replies: [{ status: 503, body: { recording_starting: true }, during: refresh }, queued()] });
    await p.press();
    assert.deepStrictEqual(p.calls.creates.map(c => c.token), ['7-a', '7-b']);
    assert.deepStrictEqual(p.calls.follows.map(f => f.actor), [7]);
    assert.ok(p.calls.toasts.includes('Clip created — cutting it on the server…'));
});

test('another account signed in meanwhile: no toast and no editor; a queued cut stays the initiator\'s', async () => {
    for (const reply of [ready(other), queued(other)]) {
        const p = page({ replies: [reply] });
        await p.press();
        assert.deepStrictEqual(p.calls.editors, []);
        assert.ok(!p.calls.toasts.some(t => /Clip created|already clipped/.test(t)), p.calls.toasts.join(' | '));
        assert.deepStrictEqual(p.calls.me, [], 'nothing is asked with the other account\'s token');
        assert.deepStrictEqual(p.calls.follows.map(f => f.actor), reply.body.clip.job_id ? [7] : [],
            'followed for account 7 (parked by ov-clip-jobs.js until it is back), never for 8');
    }
    const p = page({ replies: [{ status: 404, body: { no_recording: true }, during: other }] });
    await p.press();
    assert.deepStrictEqual(p.calls.creates.length, 1, 'no upload for another account');
    assert.ok(!p.calls.toasts.some(t => /^Failed|Clip created/.test(t)), p.calls.toasts.join(' | '));
});

test('a stored token that /auth/me says is another account\'s: nothing is handed over', async () => {
    const swapped = ctx => { ctx.token = '8-a'; };   // this tab still thinks it is account 7
    for (const reply of [ready(swapped), queued(swapped)]) {
        const p = page({ replies: [reply] });
        await p.press();
        assert.deepStrictEqual(p.calls.me, ['8-a']);
        assert.deepStrictEqual(p.calls.editors, []);
        assert.ok(!p.calls.toasts.some(t => /Clip created/.test(t)), p.calls.toasts.join(' | '));
        assert.deepStrictEqual(p.calls.follows.map(f => f.actor), reply.body.clip.job_id ? [7] : []);
    }
    const p = page({ replies: [{ status: 404, body: { no_recording: true }, during: ctx => { ctx.token = '8-a'; } }] });
    await p.press();
    assert.deepStrictEqual(p.calls.creates.length, 1, 'no upload with another account\'s token');
});

test('a refresh while /auth/me runs is checked again, not taken as a refusal', async () => {
    let first = true;
    const p = page({
        replies: [ready(refresh)],
        me: token => {
            const r = { status: 200, body: { user: { id: 7 } } };
            if (first) { first = false; r.during = ctx => { ctx.token = '7-c'; }; }
            return r;
        },
    });
    await p.press();
    assert.deepStrictEqual(p.calls.me, ['7-b', '7-c']);
    assert.deepStrictEqual(p.calls.editors, [{ clipId: 42, actor: 7 }]);
});

test('a check that cannot finish still hands the ready clip to the account (the editor loads it with X-Clip-Actor)', async () => {
    const p = page({ replies: [ready(refresh)], me: () => ({ status: 502, body: {} }) });
    await p.press();
    assert.deepStrictEqual(p.calls.editors, [{ clipId: 42, actor: 7 }]);
    assert.ok(!p.calls.toasts.some(t => /Clip created/.test(t)), 'unverified: not announced');
});

(async () => {
    let failed = 0;
    for (const [name, fn] of cases) {
        try { await fn(); console.log('ok   ' + name); } catch (err) { failed++; console.log('FAIL ' + name + '\n' + err.stack); }
    }
    if (failed) { console.log(failed + ' of ' + cases.length + ' failed'); process.exit(1); }
    console.log('clip-live-handoff: ' + cases.length + ' passed');
})();
