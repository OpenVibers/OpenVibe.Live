/**
 * Following a clip cut on the server (Media's clip.cut job, roadmap WS-G task 3).
 *
 *   - GET /api/clips/:id/job?job= answers the job of that clip's cut to whoever made the clip (or may
 *     manage it): status, attempts, the error once it failed. Anyone else, a job of another clip, or
 *     a job that is not a clip.cut gets 404; a malformed job id 400.
 *   - public/js/ov-clip-jobs.js (run here with a stand-in fetch, localStorage and timers) follows a job
 *     to ready or failed, says so once per retry, keeps the pending cut across a "reload" and resumes it
 *     (a trim's cut with the trim handlers, by its kind), and forgets a job the server no longer knows.
 *   - the clip editor's Save ignores a second press while it runs (a second trim would narrow the clip again).
 *   - a clip deleted in the editor is dropped (OVClipJobs.drop): its pending cut gives no "saved" and opens no editor,
 *     even when the poll was already on its way.
 *   - the editor's Save and Delete, and the title-only prompt, name the account that pressed Clip
 *     (X-OV-Expected-Account): the server refuses another account (409) before it reads or writes anything; without
 *     the header (API clients) nothing changes. A delete by the maker deletes; a stranger's deletes and trims nothing.
 *   - a pending cut is kept with who started it: under another account the page neither polls it nor opens its editor,
 *     and leaves it stored for its starter, whose handlers are told who that is.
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
    const mediaCalls = [];
    media.deleteClip = async (id) => { mediaCalls.push(['delete', Number(id)]); return {}; };
    media.trimClip = async (id) => { mediaCalls.push(['trim', Number(id)]); return { status: 'ready' }; };
    media.updateClip = async (id) => { mediaCalls.push(['update', Number(id)]); return {}; };
    require('../server/media-proxy/purge').afterDelete = async () => {};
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
    assert.deepStrictEqual([r.body.outcome, r.body.clip], ['pending', { id: 10, status: 'processing', title: 'Mine', duration_seconds: 0, will_retry: false }]);
    assert.strictEqual((await get(`/api/clips/10/job?job=${A}`, 4)).status, 404, 'someone else: as if missing');
    assert.strictEqual((await get(`/api/clips/10/job?job=${A}`)).status, 401);
    assert.strictEqual((await get(`/api/clips/11/job?job=${A}`, 3)).status, 404, 'the job of another clip');
    assert.strictEqual((await get(`/api/clips/10/job?job=${B}`, 3)).status, 404, 'not a clip.cut');
    assert.strictEqual((await get('/api/clips/10/job?job=mjob_01M3CCCCCCCCCCCCCCCCCCCCCC', 3)).status, 404, 'unknown job');
    assert.strictEqual((await get('/api/clips/10/job?job=../x', 3)).status, 400);
    JOBS[A] = { ...JOBS[A], status: 'failed', attempts: 1, error: 'No decodable footage in that window' };
    r = await get(`/api/clips/10/job?job=${A}`, 3);
    assert.strictEqual(r.body.job.error, 'No decodable footage in that window', 'a failed cut says why');

    // ── Save and Delete act as the account that opened the editor ──
    const send = async (method, p, user, expected, body) => {
        const headers = { 'x-test-user': String(user), 'content-type': 'application/json' };
        if (expected !== undefined) headers['x-ov-expected-account'] = expected;
        const res = await fetch(base() + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const reads = [];
    const getClip = media.getClip;
    media.getClip = async (id) => { reads.push(Number(id)); return getClip(id); };
    for (const [method, p, body] of [['DELETE', '/api/clips/11'], ['POST', '/api/clips/11/trim', { start: 1, end: 5, title: 'Cut' }], ['PUT', '/api/clips/11/title', { title: 'Named' }]]) {
        for (const expected of ['4', '', '03']) {
            r = await send(method, p, 3, expected, body);
            assert.deepStrictEqual([r.status, r.body.code], [409, 'account_changed'], `${method} ${p} as 3 for "${expected}": refused`);
        }
        assert.deepStrictEqual([reads, mediaCalls], [[], []], `${method}: another account reads and writes nothing`);
        const plainAnswer = await send(method, p, 3, undefined, body);
        const sameAccount = await send(method, p, 3, '3', body);
        assert.notStrictEqual(plainAnswer.status, 409, `${method} without the header: as before`);
        assert.deepStrictEqual([sameAccount.status, sameAccount.body], [plainAnswer.status, plainAnswer.body], `${method}: the opener's own account passes the check`);
        reads.length = 0; mediaCalls.length = 0;
    }
    media.getClip = getClip;

    // ── Who may delete: the maker deletes it, a stranger changes nothing ──
    CLIPS[12] = { id: 12, user_id: 3, status: 'ready', title: 'To go', duration_seconds: 9 };
    for (const [method, p, body] of [['DELETE', '/api/clips/12'], ['POST', '/api/clips/12/trim', { start: 1, end: 5 }], ['PUT', '/api/clips/12/title', { title: 'Mine now' }]]) {
        r = await send(method, p, 4, '4', body);
        assert.deepStrictEqual([r.status, mediaCalls], [404, []], `${method} ${p} by a stranger: refused as if missing, nothing written`);
    }
    r = await send('DELETE', '/api/clips/12', 3, undefined);
    assert.strictEqual((await send('DELETE', '/api/clips/12', 7, undefined)).status, 401, 'nobody signed in: refused');
    assert.deepStrictEqual([r.status, r.body, mediaCalls], [200, { message: 'Clip deleted' }, [['delete', 12]]], 'the maker deletes it, once');
    mediaCalls.length = 0;

    // ── The client helper, against a scripted server ──
    const src = fs.readFileSync(path.join(__dirname, '../public/js/ov-clip-jobs.js'), 'utf8');
    const store = new Map();
    const script = {};            // jobId -> list of answers, one per poll
    const polls = [];
    const timers = [];
    const makeWindow = () => {
        const w = {
            localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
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
        { status: 200, body: { outcome: 'ready', job: { status: 'succeeded', attempts: 2 }, clip: { id: 10, status: 'ready' } } },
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
    script.mjob_2 = [{ status: 200, body: { outcome: 'failed', job: { status: 'failed', attempts: 4, error: 'gave up' } } }];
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
    script.mjob_5 = [{ status: 200, body: { outcome: 'ready', job: { status: 'succeeded' }, clip: { id: 15 } } }];
    const seen5 = [];
    w6.OVClipJobs.resume({ onReady: () => seen5.push('editor reopened') }, { trim: { onReady: () => seen5.push('trim saved') } });
    await settle(); await drain();
    assert.deepStrictEqual(seen5, ['trim saved'], 'a resumed trim does not reopen the editor');

    // The editor's Save ignores a second press (Enter in the title field) while the first save runs (its dialog in
    // Chrome: test/clip-dialog-delete-chrome.test.js).
    const player = fs.readFileSync(path.join(__dirname, '../public/js/stream-player.js'), 'utf8');
    const editor = fs.readFileSync(path.join(__dirname, '../public/js/clip-editor.js'), 'utf8');
    assert.ok(/const doSave = async \(\) => \{\s*(\/\/[^\n]*\n\s*)*if \(work\.busy \|\| work\.gone \|\| rebasing \|\| base !== work\.rev\) return;/.test(editor), 'doSave returns while a save is running');
    assert.ok(/OVClipJobs\.resume\(_clipCutHandlers, \{ trim: _clipTrimHandlers \}\)/.test(player) && /follow\(clipId, data\.job_id, _clipTrimHandlers, 'trim', owner\)/.test(editor),
        'the editor follows its trim as a trim, for the account that saved it, and a reload resumes it so');
    // Every way to the editor names who pressed Clip (the editor opens for that account only: its Chrome test).
    const opens = player.match(/openClipTrimEditor\([^)]*\)/g) || [];
    assert.ok(opens.length >= 3 && opens.every((c) => /openClipTrimEditor\([\w.]+, (by|cut\.account)\)/.test(c)), `the editor is opened with its initiator: ${opens}`);
    assert.ok(/const by = [^\n]*currentUser\.id[^\n]*\n\s*try \{[^]*?_serverLiveClipAttempt\(false, by\)[^]*?_clientLiveClip\(by\)/.test(player)
        && /_followClipCut\(clipId, jobId, by, pending\)/.test(player) && /follow\(clipId, jobId, _clipCutHandlers, undefined, by, \{ pending: !!pending \}\)/.test(player),
        'the initiator is taken at the press and kept with the cut');

    // The studio's Clip button (createBroadcastClip): account 7 presses it and the page is 8's when the answer comes. The cut is
    // kept as 7's, and 8 sees neither the naming card nor a toast; with no switch both name 7.
    {
        const studio = fs.readFileSync(path.join(__dirname, '../public/js/broadcast.js'), 'utf8');
        const code = studio.slice(studio.indexOf('async function createBroadcastClip'), studio.indexOf('const CLIP_NAME_SECONDS'));
        for (const after of ['8', '7']) {
            const log = [];
            const w = { console, currentUser: { id: 7 }, _bcClipStart: 0, _bcClipEnd: 30, _getBroadcastUptimeSeconds: () => 60, _updateBroadcastClipUI() {},
                getActiveStreamState: () => ({ streamData: { id: 5 } }), document: { getElementById: () => null }, toast: (m) => log.push(['toast', m]),
                _offerClipName: (clip, s, by) => { log.push(['card', clip.id, by]); return { named: '' }; } };
            w.window = w;
            w.OVClipJobs = { follow: (id, job, h, kind, by) => log.push(['follow', id, job, by]) };
            w.fetch = async () => { w.currentUser = { id: Number(after) }; return { ok: true, json: async () => ({ clip: { id: 30, job_id: 'mjob_30', status: 'processing' } }) }; };
            vm.runInNewContext(`${code}\nthis.press = createBroadcastClip;`, w);
            assert.strictEqual((await w.press()).id, 30);
            assert.deepStrictEqual(log, [...(after === '7' ? [['card', 30, '7']] : []), ['follow', 30, 'mjob_30', '7']], `then the page is ${after}'s`);
        }
        assert.ok(/clips\/\$\{encodeURIComponent\(clip\.id\)\}\/title`, \{\s*method: 'PUT', headers: \{[^}]*'X-OV-Expected-Account': by \}/.test(studio), 'the naming card saves as the account that made the clip');
    }

    // A clip deleted in the editor: its trim's cut, already answered "succeeded" on the way, says nothing; a cut not yet
    // polled again stops; both are forgotten; another clip's cut goes on.
    const w7 = makeWindow();
    vm.runInNewContext(src, w7);
    const seen7 = [];
    script.mjob_7 = [{ status: 200, body: { outcome: 'ready', job: { status: 'succeeded' }, clip: { id: 17 } } }];
    script.mjob_8 = [{ status: 200, body: { job: { status: 'running', attempts: 0 } } }, { status: 200, body: { outcome: 'ready', job: { status: 'succeeded' }, clip: { id: 17 } } }];
    script.mjob_9 = [{ status: 200, body: { outcome: 'ready', job: { status: 'succeeded' }, clip: { id: 18 } } }];
    polls.length = 0;
    w7.OVClipJobs.follow(17, 'mjob_7', { onReady: () => seen7.push('trim saved') }, 'trim');
    w7.OVClipJobs.follow(18, 'mjob_9', { onReady: () => seen7.push('other clip ready') });
    w7.OVClipJobs.drop(17);
    await settle(); await drain();
    w7.OVClipJobs.follow(17, 'mjob_8', { onReady: () => seen7.push('editor reopened') });
    await settle();
    w7.OVClipJobs.drop('17');
    await drain();
    assert.deepStrictEqual([seen7, polls, plain(w7.OVClipJobs.pending())], [['other clip ready'], ['mjob_7', 'mjob_9', 'mjob_8'], []],
        'a deleted clip gets no "saved" and no editor');

    // A cut kept with who started it (3): under account 4 the page neither polls it nor reports it, and keeps it stored;
    // an account switch while a poll is on its way reports nothing either. When 3 is back, a reload follows both and
    // its handlers are told the starter (the editor opens for that account only).
    const w8 = makeWindow();
    w8.currentUser = { id: 4 };
    vm.runInNewContext(src, w8);
    const seen8 = [];
    const ready8 = { onReady: (c, cut) => seen8.push([c.id, cut.account]) };
    script.mjob_10 = [{ status: 200, body: { outcome: 'ready', job: { status: 'succeeded' }, clip: { id: 20 } } }];
    script.mjob_11 = [{ status: 200, body: { outcome: 'ready', job: { status: 'succeeded' }, clip: { id: 21 } } }, { status: 200, body: { outcome: 'ready', job: { status: 'succeeded' }, clip: { id: 21 } } }];
    polls.length = 0;
    w8.OVClipJobs.follow(20, 'mjob_10', ready8, undefined, 3);
    w8.currentUser = { id: 3 };
    w8.OVClipJobs.follow(21, 'mjob_11', ready8, undefined, '3');
    w8.currentUser = { id: 4 };                         // switched while mjob_11's first poll is on its way
    await settle(); await drain();
    assert.deepStrictEqual([seen8, polls, plain(w8.OVClipJobs.pending().map((e) => [e.jobId, e.account]))], [[], ['mjob_11'], [['mjob_10', '3'], ['mjob_11', '3']]],
        'another account: no poll, no "ready", no editor; the cuts stay for their starter');
    const w9 = makeWindow();
    w9.currentUser = { id: 3 };
    vm.runInNewContext(src, w9);
    w9.OVClipJobs.resume(ready8);
    await settle(); await drain();
    assert.deepStrictEqual([seen8, plain(w9.OVClipJobs.pending())], [[[20, '3'], [21, '3']], []], 'the starter gets them, named');

    // A job the server no longer knows (or no longer shows this person) is dropped silently.
    const w3 = makeWindow();
    vm.runInNewContext(src, w3);
    script.mjob_3 = [{ status: 404, body: { error: 'Job not found' } }];
    const seen3 = [];
    w3.OVClipJobs.follow(13, 'mjob_3', { onReady: () => seen3.push('ready'), onFailed: () => seen3.push('failed') });
    await settle(); await drain();
    assert.deepStrictEqual([seen3, plain(w3.OVClipJobs.pending())], [[], []]);

    // Following the same job twice polls it once.
    const w4 = makeWindow();
    vm.runInNewContext(src, w4);
    polls.length = 0;
    script.mjob_4 = [{ status: 200, body: { outcome: 'ready', job: { status: 'succeeded' }, clip: { id: 14 } } }];
    w4.OVClipJobs.follow(14, 'mjob_4', {});
    w4.OVClipJobs.follow(14, 'mjob_4', {});
    await settle(); await drain();
    assert.deepStrictEqual(polls, ['mjob_4']);

    server.close();
    quiet('clip cut job: all checks passed');
})().catch((err) => { quiet(err); process.exit(1); });
