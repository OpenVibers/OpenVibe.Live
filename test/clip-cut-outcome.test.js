/**
 * A followed clip cut says only what Media shows (plan card 317: do not show ready for a pending render, do not
 * acknowledge deletion or materialization until evidenced, keep instant and exact clips apart).
 *
 *   - GET /api/clips/:id/job answers `outcome`, from the job and then the clip read past Live's shared reads:
 *     'ready' only when the job succeeded and the clip is ready; 'pending' for a succeeded job over a clip still
 *     processing (also when a stale shared read said ready); 'plays' when the cut failed but the clip still plays (an
 *     instant clip over the recording); 'failed' when it does not, with will_retry when Media tries again later.
 *   - A clip Media no longer has is 404 code 'clip_deleted' only for the account its cut was made for; anyone else,
 *     a trim's cut (no owner), or a job that cannot be read gets what it got before (404, or Media's error).
 *   - public/js/ov-clip-jobs.js (run in a VM with a scripted fetch) calls onReady, onKept, onFailed and onDeleted from
 *     that outcome, and a succeeded job without it is asked again, never "ready".
 *
 *   node test/clip-cut-outcome.test.js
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
         VALUES (?, ?, ?, ?, 'x', 'user', '2025-01-01 00:00:00') ON CONFLICT (id) DO NOTHING`).run(id, username, username, `${username}@cut-outcome.test`);
    await addUser(31, 'cutter');
    await addUser(32, 'other');

    // ── OpenVibe.Media stand-in: a fresh read sees CLIPS now, a shared read sees STALE (Live's 10 s cache) ──
    const media = require('../server/media-client');
    const CLIPS = {}, STALE = {}, JOBS = {};
    const order = [];
    media.getClip = async (id, opts) => {
        const fresh = !!(opts && opts.headers && opts.headers['x-ov-fresh-read'] === '1');
        order.push(['clip', fresh]);
        const c = (fresh ? CLIPS : { ...CLIPS, ...STALE })[Number(id)];
        if (!c) throw new media.MediaApiError('not found', 404, null);
        return { ...c };
    };
    let jobDown = false;
    media.getJob = async (id) => {
        order.push(['job']);
        if (jobDown) throw new media.MediaApiError('Media unreachable', 0, null);
        const j = JOBS[id];
        if (!j) throw new media.MediaApiError('No such job', 404, null);
        return { job: { ...j } };
    };
    const job = (id, clipId, status, extra = {}) => { JOBS[id] = { id, type: 'clip.cut', status, attempts: 1, max_attempts: 4, params: { clip_id: clipId }, error: null, owner_user_id: 31, ...extra }; };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const get = async (p, user) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: user ? { 'x-test-user': String(user) } : {} });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const ask = (clipId, jobId, user = 31) => get(`/api/clips/${clipId}/job?job=${jobId}`, user);

    const J1 = 'mjob_01OUTCOME0000000000000001';
    // A succeeded job over a clip Media still has processing: not ready, even though Live's shared read says ready.
    CLIPS[40] = { id: 40, user_id: 31, channel_user_id: 9, status: 'processing', title: 'Cut', duration_seconds: 0 };
    STALE[40] = { ...CLIPS[40], status: 'ready' };
    job(J1, 40, 'succeeded');
    order.length = 0;
    let r = await ask(40, J1);
    assert.deepStrictEqual([r.status, r.body.outcome, r.body.clip.status], [200, 'pending', 'processing'], 'a succeeded job is not ready until the clip is');
    assert.deepStrictEqual(order, [['job'], ['clip', true]], 'the job is read first, then the clip past the shared reads');
    CLIPS[40].status = 'ready';
    r = await ask(40, J1);
    assert.deepStrictEqual([r.body.outcome, r.body.job.status], ['ready', 'succeeded'], 'ready once the clip is');
    CLIPS[40].status = 'failed';
    assert.strictEqual((await ask(40, J1)).body.outcome, 'failed', 'a succeeded job over a failed clip');

    // An instant clip (ready at once over the recording) whose own copy failed: it still plays, and that is said.
    const J2 = 'mjob_01OUTCOME0000000000000002';
    CLIPS[41] = { id: 41, user_id: 31, status: 'ready', title: 'Instant', duration_seconds: 20, storage_provider: 'timeline' };
    job(J2, 41, 'failed', { error: 'the source range is no longer stored' });
    r = await ask(41, J2);
    assert.deepStrictEqual([r.body.outcome, r.body.job.error], ['plays', 'the source range is no longer stored']);
    job(J2, 41, 'queued', { attempts: 1 });
    assert.strictEqual((await ask(41, J2)).body.outcome, 'pending', 'a cut waiting for its retry is pending');
    job(J2, 41, 'running');
    assert.strictEqual((await ask(41, J2)).body.outcome, 'pending');

    // A cut that failed with Media's sweeper still to try it: failed, and will_retry says it is not the end.
    const J3 = 'mjob_01OUTCOME0000000000000003';
    CLIPS[42] = { id: 42, user_id: 31, status: 'failed', will_retry: true, title: 'Again', duration_seconds: 0 };
    job(J3, 42, 'failed', { error: 'timed out' });
    r = await ask(42, J3);
    assert.deepStrictEqual([r.body.outcome, r.body.clip.will_retry], ['failed', true]);

    // Deleted: said to the account the cut was made for, and to nobody else.
    const J4 = 'mjob_01OUTCOME0000000000000004';
    job(J4, 43, 'queued', { attempts: 0 });
    r = await ask(43, J4);
    assert.deepStrictEqual([r.status, r.body.code], [404, 'clip_deleted'], 'the maker is told the clip was deleted');
    r = await ask(43, J4, 32);
    assert.deepStrictEqual([r.status, r.body], [404, { error: 'Clip not found' }], 'another account: the missing-clip answer');
    job(J4, 43, 'queued', { owner_user_id: null });
    assert.deepStrictEqual((await ask(43, J4)).body, { error: 'Clip not found' }, 'a cut with no owner (a trim) proves nothing');
    job(J4, 44, 'queued');
    assert.deepStrictEqual((await ask(43, J4)).body, { error: 'Clip not found' }, "another clip's job proves nothing");
    job(J4, 43, 'queued');
    jobDown = true;
    r = await ask(43, J4);
    assert.ok(r.status >= 500 && r.body.code !== 'clip_deleted', `a job that cannot be read is not "deleted" (${r.status})`);
    // ...and a clip that exists but is not this account's still hides the job error behind the missing-clip answer.
    assert.deepStrictEqual([(await ask(41, J2, 32)).status], [404]);
    jobDown = false;
    assert.strictEqual((await ask('x', J4)).status, 404);

    // ── The follower, against a scripted server ──
    const src = fs.readFileSync(path.join(__dirname, '../public/js/ov-clip-jobs.js'), 'utf8');
    const store = new Map(), script = {}, timers = [];
    const w = {
        localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
        fetch: async (url) => {
            const id = /job=(\w+)/.exec(url)[1];
            const next = (script[id] || []).shift() || { status: 200, body: { outcome: 'pending', job: { status: 'running', attempts: 0 } } };
            return { status: next.status, ok: next.status < 300, json: async () => next.body };
        },
        setTimeout: (fn) => { timers.push(fn); return timers.length; },
        Date,
    };
    w.window = w;
    vm.runInNewContext(src, w);
    const tick = () => new Promise((r2) => setImmediate(() => setImmediate(r2)));
    const drain = async () => { await tick(); for (let i = 0; i < 40 && timers.length; i++) { timers.shift()(); await tick(); } };
    const said = [];
    const h = {
        onReady: (c) => said.push(['ready', c.id, c.status]), onFailed: (m) => said.push(['failed', m]), onKept: (m) => said.push(['kept', m]),
        onDeleted: (id) => said.push(['deleted', id]), onRetry: (j) => said.push(['retry', j.attempts]),
    };
    const run = async (jobId, answers) => { said.length = 0; script[jobId] = answers; w.OVClipJobs.follow(7, jobId, h); await drain(); return JSON.parse(JSON.stringify(said)); };
    const ok = (body) => ({ status: 200, body });

    assert.deepStrictEqual(await run('mjob_a', [
        ok({ outcome: 'pending', job: { status: 'succeeded', attempts: 1 }, clip: { id: 7, status: 'processing' } }),
        ok({ job: { status: 'succeeded', attempts: 1 }, clip: { id: 7, status: 'ready' } }),
        ok({ outcome: 'ready', job: { status: 'succeeded', attempts: 1 }, clip: { id: 7, status: 'ready' } }),
    ]), [['ready', 7, 'ready']], 'a succeeded job is "ready" only once the server says the clip is');
    assert.deepStrictEqual(await run('mjob_b', [ok({ outcome: 'plays', job: { status: 'failed', error: 'range gone' }, clip: { id: 7, status: 'ready' } })]),
        [['kept', 'range gone']], 'an instant clip that still plays is not a failed clip');
    assert.deepStrictEqual(await run('mjob_c', [ok({ outcome: 'failed', job: { status: 'failed', error: 'timed out' }, clip: { id: 7, status: 'failed', will_retry: true } })]),
        [['failed', 'timed out. It will be tried again later']]);
    assert.deepStrictEqual(await run('mjob_d', [{ status: 404, body: { error: 'This clip was deleted', code: 'clip_deleted' } }]), [['deleted', 7]]);
    assert.deepStrictEqual(await run('mjob_e', [{ status: 404, body: { error: 'Clip not found' } }]), [], 'a plain 404 is not called a deletion');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(w.OVClipJobs.pending())), [], 'every ended cut is forgotten');

    server.close();
    quiet('clip cut outcome: all checks passed');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
