/**
 * Following a clip cut on the server (Media's clip.cut job, roadmap WS-G task 3).
 *
 *   - GET /api/clips/:id/job?job= answers the job of that clip's cut to whoever made the clip (or may
 *     manage it): status, attempts, the error once it failed. Anyone else, a job of another clip, or
 *     a job that is not a clip.cut gets 404; a malformed job id 400.
 *   - public/js/ov-clip-jobs.js (run here with a stand-in fetch, localStorage and timers) follows a job
 *     to ready or failed, says so once per retry, keeps the pending cut across a "reload" and resumes it
 *     (a trim's cut with the trim handlers, by its kind), keeps a cut through an ambiguous 403/404 and ends
 *     it only on a terminal status or a confirmed deletion.
 *   - the editor's receipt remembers one write per operation and belongs only to its authenticated actor.
 *
 *   node test/clip-cut-job.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
    const addUser = (id, username) => raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'user', '2025-01-01 00:00:00')`).run(id, username, username, `${username}@x`);
    await addUser(3, 'maker');
    await addUser(4, 'stranger');

    // ── OpenVibe.Media stand-in ──
    const media = require('../server/media-client');
    const CLIPS = { 10: { id: 10, user_id: 3, channel_user_id: 9, status: 'processing', title: 'Mine', duration_seconds: 0 }, 11: { id: 11, user_id: 3, channel_user_id: 9, status: 'ready', title: 'Other', duration_seconds: 7 } };
    const JOBS = {
        mjob_01M3AAAAAAAAAAAAAAAAAAAAAA: { id: 'mjob_01M3AAAAAAAAAAAAAAAAAAAAAA', type: 'clip.cut', status: 'running', attempts: 0, max_attempts: 4, params: { clip_id: 10 }, error: null },
        mjob_01M3BBBBBBBBBBBBBBBBBBBBBB: { id: 'mjob_01M3BBBBBBBBBBBBBBBBBBBBBB', type: 'object.sprite', status: 'succeeded', attempts: 1, max_attempts: 3, params: {}, error: null },
    };
    media.getClip = async (id) => { const c = CLIPS[Number(id)]; if (!c) throw new media.MediaApiError('not found', 404, null); return c; };
    media.getJob = async (id) => { const j = JOBS[id]; if (!j) throw new media.MediaApiError('No such job', 404, null); return { job: j }; };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = http.createServer(app).listen(0);
    const base = () => `http://127.0.0.1:${server.address().port}`;
    const get = async (p, user) => { const r = await fetch(base() + p, { headers: user ? { 'x-test-user': String(user) } : {} }); return { status: r.status, body: await r.json().catch(() => null) }; };

    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const A = 'mjob_01M3AAAAAAAAAAAAAAAAAAAAAA', B = 'mjob_01M3BBBBBBBBBBBBBBBBBBBBBB';

    // ── The route ──
    let r = await get(`/api/clips/10/job?job=${A}`, 3);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.job, { id: A, status: 'running', attempts: 0, max_attempts: 4, error: null, run_after: null });
    assert.deepStrictEqual(r.body.clip, { id: 10, status: 'processing', title: 'Mine', duration_seconds: 0 });
    assert.strictEqual((await get(`/api/clips/10/job?job=${A}`, 4)).status, 404, 'someone else: as if missing');
    assert.strictEqual((await get(`/api/clips/10/job?job=${A}`)).status, 401);
    assert.strictEqual((await get(`/api/clips/11/job?job=${A}`, 3)).status, 404, 'the job of another clip');
    assert.strictEqual((await get(`/api/clips/10/job?job=${B}`, 3)).status, 404, 'not a clip.cut');
    assert.strictEqual((await get('/api/clips/10/job?job=mjob_01M3CCCCCCCCCCCCCCCCCCCCCC', 3)).status, 404, 'unknown job');
    assert.strictEqual((await get('/api/clips/10/job?job=../x', 3)).status, 400);
    JOBS[A] = { ...JOBS[A], status: 'failed', attempts: 1, error: 'No decodable footage in that window' };
    r = await get(`/api/clips/10/job?job=${A}`, 3);
    assert.strictEqual(r.body.job.error, 'No decodable footage in that window', 'a failed cut says why');

    // Replay and recover only the initiating actor's receipt. A different
    // signed-in account cannot write even when it has its own edit permission.
    const op = require('node:crypto').randomUUID();
    const edit = (suffix, method, actor, expected, operation, body) => fetch(base() + '/api/clips/11' + suffix, {
        method, headers: { 'x-test-user': String(actor), 'X-Clip-Actor': String(expected), 'X-Clip-Operation': operation,
            'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    });
    for (const [suffix, method] of [['/title', 'PUT'], ['/trim', 'POST'], ['', 'DELETE']]) {
        const refused = await edit(suffix, method, 3, 4, op, { title: 'edit', start: 0, end: 7 });
        assert.equal(refused.status, 409, method + ' with a switched account');
    }
    const masked = await edit('', 'DELETE', 4, 4, op);
    assert.equal(masked.status, 404);
    assert.deepEqual(await masked.json(), { error: 'Clip not found' });
    const receipt = '/api/clips/11/edits/' + op;
    assert.deepEqual(await get(receipt, 4), { status: 200, body: { status: 404, job_id: null } });
    assert.equal((await get(receipt, 3)).status, 404, 'even the clip maker cannot read another actor’s receipt');

    let saves = 0;
    media.trimClip = async () => { saves++; return { job_id: A }; };
    const saveOp = require('node:crypto').randomUUID();
    const save = () => edit('/trim', 'POST', 3, 3, saveOp, { start: 0, end: 7 });
    const replies = await Promise.all([save(), save()]);
    assert.deepEqual(replies.map(v => v.status).sort(), [200, 409]);
    assert.equal(saves, 1);
    assert.deepEqual(await get('/api/clips/11/edits/' + saveOp, 3), { status: 200, body: { status: 200, job_id: A } });

    // ── The client helper, against a scripted server ──
    const src = fs.readFileSync(path.join(__dirname, '../public/js/ov-clip-jobs.js'), 'utf8');
    const store = new Map();
    const script = {};            // jobId -> list of answers, one per poll
    const polls = [];
    const timers = [];
    const makeWindow = () => {
        const w = {
            localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k),
                key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; } },
            fetch: async (url) => {
                const m = /\/api\/clips\/(\d+)\/job\?job=([\w]+)/.exec(url);
                polls.push(m[2]);
                const next = (script[m[2]] || []).shift() || { status: 200, body: { job: { status: 'running', attempts: 0 } } };
                return { status: next.status, ok: next.status < 300, json: async () => next.body };
            },
            setTimeout: (fn) => { timers.push(fn); return timers.length; },
            Date,
        };
        w.window = w;
        return w;
    };
    const drain = async () => { for (let i = 0; i < 50 && timers.length; i++) { const fn = timers.shift(); fn(); await new Promise((r2) => setImmediate(r2)); await new Promise((r2) => setImmediate(r2)); } };
    const plain = (v) => JSON.parse(JSON.stringify(v));   // values from the page's realm
    const settle = () => new Promise((r2) => setImmediate(() => setImmediate(r2)));

    // A cut that retries once, then is ready.
    let w = makeWindow();
    vm.runInNewContext(src, w);
    const seen = [];
    script.mjob_1 = [
        { status: 200, body: { job: { status: 'running', attempts: 0 } } },
        { status: 200, body: { job: { status: 'queued', attempts: 1, max_attempts: 4 } } },
        { status: 200, body: { job: { status: 'queued', attempts: 1, max_attempts: 4 } } },
        { status: 200, body: { job: { status: 'succeeded', attempts: 2 }, clip: { id: 10, status: 'ready' } } },
    ];
    w.OVClipJobs.follow(10, 'mjob_1', { onReady: (c) => seen.push(['ready', c.id]), onFailed: (m) => seen.push(['failed', m]), onRetry: (j) => seen.push(['retry', j.attempts]) });
    assert.deepStrictEqual(plain(w.OVClipJobs.pending().map((e) => e.jobId)), ['mjob_1'], 'kept while pending');
    await settle(); await drain();
    assert.deepStrictEqual(seen, [['retry', 1], ['ready', 10]], 'one retry notice, then ready');
    assert.deepStrictEqual(plain(w.OVClipJobs.pending()), [], 'forgotten once done');

    // A reload: the new page resumes what the old one left pending, and a failure is reported.
    w = makeWindow();
    vm.runInNewContext(src, w);
    script.mjob_2 = [{ status: 200, body: { job: { status: 'running', attempts: 0 } } }];
    w.OVClipJobs.follow(12, 'mjob_2', {});
    await settle();
    timers.length = 0;                                   // the page goes away mid-cut
    assert.deepStrictEqual(JSON.parse(store.get('ov_clip_jobs')).map((e) => e.jobId), ['mjob_2']);
    const w2 = makeWindow();
    vm.runInNewContext(src, w2);
    script.mjob_2 = [{ status: 200, body: { job: { status: 'failed', attempts: 4, error: 'gave up' } } }];
    const seen2 = [];
    w2.OVClipJobs.resume({ onFailed: (m) => seen2.push(m) });
    await settle(); await drain();
    assert.deepStrictEqual(seen2, ['gave up'], 'the resumed cut reports its failure');
    assert.deepStrictEqual(plain(w2.OVClipJobs.pending()), []);

    // A trim's cut keeps its kind: a reload resumes it with the trim handlers (a toast), not a new clip's (the editor).
    const w5 = makeWindow();
    vm.runInNewContext(src, w5);
    script.mjob_5 = [{ status: 200, body: { job: { status: 'running', attempts: 0 } } }];
    w5.OVClipJobs.follow(15, 'mjob_5', {}, 'trim');
    await settle();
    timers.length = 0;                                   // reloaded mid-cut
    assert.deepStrictEqual(JSON.parse(store.get('ov_clip_jobs')).map((e) => [e.jobId, e.kind]), [['mjob_5', 'trim']], 'the kind is kept');
    const w6 = makeWindow();
    vm.runInNewContext(src, w6);
    script.mjob_5 = [{ status: 200, body: { job: { status: 'succeeded' }, clip: { id: 15 } } }];
    const seen5 = [];
    w6.OVClipJobs.resume({ onReady: () => seen5.push('editor reopened') }, { trim: { onReady: () => seen5.push('trim saved') } });
    await settle(); await drain();
    assert.deepStrictEqual(seen5, ['trim saved'], 'a resumed trim does not reopen the editor');

    // The trim reply can arrive after logout, with the page's user still stale but a different token in
    // storage. The stand-in answers like the server: 409 when the token is not the account in X-Clip-Actor.
    const accounts = { maker: 3, renewed: 3, other: 4 };
    const boundWindow = () => {
        const bw = makeWindow();
        bw.token = 'maker';
        bw.getStoredAuthToken = () => bw.token;
        bw.sent = [];
        bw.replies = [];
        bw.fetch = async (_url, options) => {
            bw.sent.push([options.headers.Authorization, options.headers['X-Clip-Actor']]);
            if (String(accounts[options.headers.Authorization.slice(7)]) !== options.headers['X-Clip-Actor']) {
                return { ok: false, status: 409, json: async () => ({ error: 'The signed-in account changed' }) };
            }
            const body = await new Promise(resolve => bw.replies.push(resolve));
            return { ok: true, status: 200, json: async () => body };
        };
        return bw;
    };
    const succeeded = { job: { status: 'succeeded' } };
    const scoped = boundWindow();
    scoped.currentUser = { id: 3 };
    vm.runInNewContext(src, scoped);
    const outcomes = [];
    timers.length = 0;
    scoped.OVClipJobs.follow(15, 'mjob_scoped', { onReady: () => outcomes.push('first') }, 'trim', 3);
    scoped.token = 'other';
    scoped.replies.shift()(succeeded);
    await settle(); await drain();
    scoped.currentUser = { id: 4 };
    scoped.OVClipJobs.resume({}, { trim: { onReady: () => outcomes.push('other') } });
    await settle(); await drain();
    assert.deepEqual(outcomes, [], 'a late answer is not shown to whoever holds the token now');
    assert.deepEqual(scoped.sent, [['Bearer maker', '3'], ['Bearer other', '3']], 'another account never polls it');
    scoped.token = 'renewed';
    scoped.currentUser = { id: 3 };
    scoped.OVClipJobs.resume({}, { trim: { onReady: () => outcomes.push('maker') } });
    scoped.replies.shift()(succeeded);
    await settle();
    assert.deepEqual(outcomes, ['maker']);
    assert.deepEqual(scoped.sent.slice(2), [['Bearer renewed', '3']]);

    // A same-account token refresh (no openvibe-auth-changed) does not strand the cut: the next poll carries on
    // with the new token, the server confirms it is still that account, and the job stays that account's.
    const refreshed = boundWindow();
    refreshed.currentUser = { id: 3 };
    vm.runInNewContext(src, refreshed);
    const heard = [];
    timers.length = 0;
    refreshed.OVClipJobs.follow(16, 'mjob_refresh', { onReady: () => heard.push('ready') }, 'trim', 3);
    refreshed.replies.shift()({ job: { status: 'running', attempts: 0 } });
    await settle();
    refreshed.token = 'renewed';
    await drain();
    assert.deepEqual(refreshed.sent, [['Bearer maker', '3'], ['Bearer renewed', '3']], 'polling resumes with the refreshed token');
    assert.deepEqual(plain(refreshed.OVClipJobs.pending().filter(e => e.jobId === 'mjob_refresh').map(e => e.actor)), [3]);
    // Refreshed again while a poll is in flight: that answer is asked again with the new token before it is announced.
    refreshed.token = 'maker';
    refreshed.replies.shift()(succeeded);
    await settle(); await drain();
    assert.deepEqual(heard, []);
    refreshed.replies.shift()(succeeded);
    await settle();
    assert.deepEqual([heard, refreshed.sent.length], [['ready'], 3]);

    // A late 200 is not announced once another tab confirmed the clip's deletion (stop(), or the editor's
    // journal says deleted), and the cut is forgotten.
    for (const how of ['stop', 'journal']) {
        const late = makeWindow(), deleting = makeWindow();
        let answer;
        late.fetch = async () => ({ ok: true, status: 200, json: () => new Promise(resolve => { answer = resolve; }) });
        vm.runInNewContext(src, late);
        vm.runInNewContext(src, deleting);
        const told = [];
        timers.length = 0;
        late.OVClipJobs.follow(18, 'mjob_late', { onReady: () => told.push('ready'), onFailed: () => told.push('failed') });
        await settle();
        if (how === 'stop') deleting.OVClipJobs.stop(18);
        else store.set('ov.clip-edit.3.18', JSON.stringify({ id: 18, actor: 3, state: 'deleted' }));
        answer({ job: { status: 'succeeded' }, clip: { id: 18 } });
        await settle(); await drain();
        assert.deepEqual([told, timers.length, plain(late.OVClipJobs.pending().filter(e => e.jobId === 'mjob_late'))], [[], 0, []], how);
        store.delete('ov.clip-edit.3.18');
    }

    // A 403/404 is ambiguous (hidden from this account for now, or Media missing briefly): the cut stays
    // pending and is asked again until a terminal status says how it ended.
    const w3 = makeWindow();
    vm.runInNewContext(src, w3);
    polls.length = 0;
    script.mjob_3 = [{ status: 404, body: { error: 'Job not found' } }, { status: 403, body: { error: 'Forbidden' } },
        { status: 200, body: { job: { status: 'succeeded' }, clip: { id: 13 } } }];
    const seen3 = [];
    w3.OVClipJobs.follow(13, 'mjob_3', { onReady: () => seen3.push('ready'), onFailed: () => seen3.push('failed') });
    await settle();
    assert.deepStrictEqual(plain(w3.OVClipJobs.pending().map((e) => e.jobId)), ['mjob_3'], 'a 404 does not forget the cut');
    await drain();
    assert.deepStrictEqual([seen3, polls, plain(w3.OVClipJobs.pending())], [['ready'], ['mjob_3', 'mjob_3', 'mjob_3'], []]);

    // A confirmed deletion ends it, also in another tab that is still being answered 404.
    const w7 = makeWindow(), w8 = makeWindow();
    vm.runInNewContext(src, w7);
    vm.runInNewContext(src, w8);
    polls.length = 0;
    script.mjob_7 = [{ status: 404, body: { error: 'Clip not found' } }, { status: 404, body: { error: 'Clip not found' } }];
    const seen7 = [];
    w7.OVClipJobs.follow(17, 'mjob_7', { onReady: () => seen7.push('ready'), onFailed: () => seen7.push('failed') });
    await settle();
    assert.deepStrictEqual(plain(w7.OVClipJobs.pending().map((e) => e.jobId)), ['mjob_7']);
    w8.OVClipJobs.stop(17);                              // the deleting tab confirmed the deletion
    await drain();
    assert.deepStrictEqual([seen7, polls, timers.length], [[], ['mjob_7'], 0], 'the deletion stops polling before it asks again');

    // Following the same job twice polls it once.
    const w4 = makeWindow();
    vm.runInNewContext(src, w4);
    polls.length = 0;
    script.mjob_4 = [{ status: 200, body: { job: { status: 'succeeded' }, clip: { id: 14 } } }];
    w4.OVClipJobs.follow(14, 'mjob_4', {});
    w4.OVClipJobs.follow(14, 'mjob_4', {});
    await settle(); await drain();
    assert.deepStrictEqual(polls, ['mjob_4']);

    server.close();
    quiet('clip cut job: all checks passed');
})().catch((err) => { quiet(err); process.exit(1); });
