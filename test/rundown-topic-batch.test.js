'use strict';
// The Rundown's topic pages in OpenVibe.AI's batch class (RUNDOWN_TOPIC_BATCH=on, off by default), against a stub
// Network and a stub AI service over HTTP: off, the page is one ordinary run as before; on, the run is queued with
// options { latency: 'batch', deadline_hours } and its id kept in rundown_ai_jobs, so a restart loses nothing; a later
// pass applies the answer once and meters the run's own cost; a batch that expires, or is unanswered past its deadline,
// falls back once to an ordinary run with its own idempotency key (a restart mid-fallback replays that run, never a
// second, and metered once); a batch refused at the door is the ordinary run at once. Deleted is deleted: deleting a
// take, episode or VOD cancels its topics' kept work (input blanked, the run cancelled at AI, never applied nor sent
// again), and an answer written from a take gone since is dropped. So is one from a take staff hid, whose streamer
// keeps themself out, or whose episode or recording is not Everyone: never sent (each run POST and its 401 retry ask
// first), never applied, and a page already written from it is cleared. A run AI no longer knows falls back at once; a
// finished row keeps no input, and goes with its topic.
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');

process.env.OV_OAUTH_CLIENT_ID = 'live';
process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
delete process.env.AI_SERVICE;
delete process.env.RUNDOWN_TOPIC_BATCH;
process.env.OV_CHAT_INTERNAL_URL = '';   // the desk's chat filter reads nothing here (no Chat in this test)

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const network = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const f = new URLSearchParams(raw);
        const now = Math.floor(Date.now() / 1000);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access_token: serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub: 'svc:live', actor_type: 'service', aud: [f.get('audience')], cap: ['ai.run.create', 'ai.run.read'], iat: now, exp: now + 300, jti: `tok_${now}${Math.random().toString(36).slice(2, 10)}` }, keys.privateKey), expires_in: 300 }));
    });
});

// The AI stub: runs by id, one run per idempotency key (a replay answers the same run), batch runs queue.
const runs = new Map();
const byKey = new Map();
const posts = [];
let created = 0;
let refuseBatch = false;
let notFoundCode = 'run.not_found';
let onPost = null;   // runs while AI "works" on a POSTed run: a delete in the middle of a call
let unauthorizedOnce = false;   // the next run POST answers 401 (a rotated token): the caller retries once
const answer = (body) => ({ headline: `Page for ${body.input.topic}`, summary: `${body.input.takes.length} takes on ${body.input.topic}.` });
const ai = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
        const reply = (status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
        if (req.method === 'GET') {
            const r = runs.get(decodeURIComponent(req.url.split('/').pop()));
            return r ? reply(200, { run: r }) : reply(404, { code: notFoundCode });
        }
        const cancel = /^\/api\/v1\/runs\/([^/]+)\/cancel$/.exec(req.url);
        if (cancel) {
            posts.push({ url: req.url, body: null });
            const r = runs.get(decodeURIComponent(cancel[1]));
            if (!r) return reply(404, { code: 'run.not_found' });
            if (!['queued', 'running'].includes(r.status)) return reply(409, { code: 'run.terminal' });
            r.status = 'cancelled';
            return reply(200, { run: r });
        }
        const body = JSON.parse(raw);
        posts.push({ url: req.url, body });
        if (onPost) await onPost(body);
        if (unauthorizedOnce) { unauthorizedOnce = false; return reply(401, { code: 'auth.invalid_token' }); }
        if (body.idempotency_key && byKey.has(body.idempotency_key)) return reply(200, { run: runs.get(byKey.get(body.idempotency_key)) });
        const batch = body.options && body.options.latency === 'batch';
        if (batch && refuseBatch) return reply(429, { code: 'quota.exceeded', detail: 'no batch today' });
        created++;
        const id = `run_${String(created).padStart(26, '0')}`;
        const r = batch
            ? { id, status: 'queued', synthetic: false, workflow: { key: body.workflow, version: 1 }, output: null }
            : { id, status: 'succeeded', synthetic: false, workflow: { key: body.workflow, version: 1 }, output: answer(body), provenance: { model: 'm-ordinary' }, usage: { tokens_in: 100, tokens_out: 20, cost_usd: 0.002 } };
        runs.set(id, r);
        if (body.idempotency_key) byKey.set(body.idempotency_key, id);
        return reply(batch ? 202 : 200, { run: r });
    });
});

// The two stubs never close an idle connection themselves: only Live's client does. With Node's default (5 s), the stub
// closed a socket just as Live's client, its own timer late on a busy machine, sent the next request on it: "fetch
// failed", no answer, and a page not written (seen 12-31, as { called: true, failed: true }).
network.keepAliveTimeout = 0;
ai.keepAliveTimeout = 0;

(async () => {
    await new Promise((r) => network.listen(0, '127.0.0.1', r));
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${network.address().port}`;
    process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;
    const db = require('../server/db/database');
    await db.initDb();
    require('../server/ai/llm');   // installs the ai_usage recorder
    const desk = require('../server/rundown/desk');
    const del = require('../server/rundown/delete');
    const read = require('../server/rundown/read');

    await db.createUser({ username: 'batchgoose', email: 'batchgoose@example.test', password_hash: 'x', display_name: 'batchgoose', stream_key: 'batchgoose'.padEnd(32, '0') });
    const user = await db.get('SELECT id FROM users WHERE username = ?', ['batchgoose']);
    await db.ensureChannel(user.id);
    const streamId = Number((await db.createStream({ user_id: user.id, title: 'Batch stream', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
    const topic = async (slug) => {
        const id = Number((await db.run(`INSERT INTO rundown_topics (slug, title, takes, streamers, summary_takes, summary_at, first_seen_at, last_seen_at)
            VALUES (?, ?, 2, 1, 0, NULL, '2026-12-20 00:00:00', '2026-12-21 11:00:00') RETURNING id`, [slug, slug.replace(/-/g, ' ')])).lastInsertRowid);
        for (let i = 1; i <= 2; i++) {
            await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 4, '[]', NULL, ?, 'live')`, [streamId, user.id, id, i * 10, i * 10 + 5, `${slug} ${i}`, `They talked about ${slug.replace(/-/g, ' ')} (${i}).`, `2026-12-21 10:0${i}:00`]);
        }
        return id;
    };
    const page = async (id) => await db.get('SELECT headline, summary, summary_takes FROM rundown_topics WHERE id = ?', [id]);
    const job = async (id) => await db.get("SELECT * FROM rundown_ai_jobs WHERE kind = 'topic' AND item_id = ?", [id]);
    const restart = () => desk._test.reset();   // nothing in memory carries a pending run: only the table does
    const takeIds = async (id) => (await db.all('SELECT id FROM rundown_segments WHERE topic_id = ? ORDER BY id', [id])).map((r) => Number(r.id));
    const metered = async (model) => Number((await db.get("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'rundown_topic' AND model = ?", [model])).n);
    const runPosts = () => posts.filter((x) => /^\/api\/v1\/runs\?/.test(x.url));
    const cancels = () => posts.filter((x) => /\/cancel$/.test(x.url));

    try {
        // ── 1. Off by default: one ordinary run, as before ──
        const off = await topic('fridges-hacked');
        assert.deepStrictEqual(await desk.refreshTopic(off), { called: true });
        assert.strictEqual(posts.length, 1);
        assert.strictEqual(posts[0].body.options, undefined, 'no batch class while the switch is off');
        assert.strictEqual((await page(off)).headline, 'Page for fridges hacked');
        assert.strictEqual(await job(off), undefined, 'no batch row while the switch is off');

        process.env.RUNDOWN_TOPIC_BATCH = 'on';

        // ── 2. On: queued in the batch class, the run id kept, the page not written yet ──
        const queued = await topic('autofill-again');
        assert.deepStrictEqual(await desk.refreshTopic(queued), { called: true, pending: true });
        const start = posts[posts.length - 1];
        assert.deepStrictEqual(start.body.options, { latency: 'batch', deadline_hours: 3 }, 'the batch class with a 3 h deadline');
        assert.ok(/[?&]wait=0\b/.test(start.url), 'the desk does not wait for a batch run');
        assert.ok(/^rundown:topic:\d+:[0-9a-f]{16}:1:batch$/.test(start.body.idempotency_key), start.body.idempotency_key);
        let row = await job(queued);
        assert.strictEqual(row.status, 'pending');
        assert.strictEqual(row.run_id, runs.get(byKey.get(start.body.idempotency_key)).id);
        assert.ok(!JSON.stringify(row).includes('Bearer'), 'no credential is kept');
        assert.strictEqual((await page(queued)).summary, null, 'nothing written before the answer');
        assert.ok(!(await desk.staleTopics(20)).some((t) => Number(t.id) === queued), 'a topic with an open batch is not due again');
        assert.deepStrictEqual(await desk.refreshTopic(queued), { called: false, pending: true }, 'a second ask while open starts nothing');

        // ── 3. A restart while it waits: the next pass finds it, still queued, and does nothing ──
        restart();
        let before = posts.length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual(posts.length, before, 'no fallback while the batch is still inside its deadline');

        // ── 4. The batch answers: applied once, metered at the run's own (batch) cost ──
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { headline: 'Autofill, again', summary: 'Two takes on autofill.' }, provenance: { model: 'm-batch' }, usage: { tokens_in: 100, tokens_out: 20, cost_usd: 0.001 } });
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, episodes: 0, calls: 0 });
        let p = await page(queued);
        assert.strictEqual(p.headline, 'Autofill, again');
        assert.strictEqual(Number(p.summary_takes), 2);
        assert.strictEqual((await job(queued)).status, 'done');
        assert.deepStrictEqual([(await job(queued)).input, (await job(queued)).context], [{}, {}], 'a finished row keeps no input or snapshot');
        assert.strictEqual(Number((await db.all('SELECT take_id FROM rundown_topic_summary_takes WHERE topic_id = ?', [queued])).length), 2, 'the takes it covered are recorded');
        const usage = await db.all("SELECT cost_usd, model FROM ai_usage WHERE kind = 'rundown_topic' AND model = 'm-batch'");
        assert.strictEqual(usage.length, 1, 'metered once');
        assert.strictEqual(Number(usage[0].cost_usd), 0.001, 'at the price the run reports, never a guess');
        await db.run("UPDATE rundown_topics SET headline = 'Edited since' WHERE id = ?", [queued]);
        before = posts.length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual((await page(queued)).headline, 'Edited since', 'a collected answer is never applied twice');
        assert.strictEqual(posts.length, before);

        // ── 5. The batch expires: one fallback, an ordinary run with its own key ──
        const expired = await topic('boxing-night');
        await desk.refreshTopic(expired);
        row = await job(expired);
        runs.get(row.run_id).status = 'expired';
        restart();
        before = posts.length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, episodes: 0, calls: 1 });
        assert.strictEqual(posts.length, before + 1, 'one fallback run');
        const fb = posts[posts.length - 1].body;
        assert.strictEqual(fb.options, undefined, 'the fallback is the ordinary class');
        assert.strictEqual(fb.idempotency_key, `${row.run_key}:fallback`);
        assert.deepStrictEqual(fb.input, row.input, 'the fallback sends the same input the batch had');
        assert.strictEqual((await page(expired)).headline, 'Page for boxing night');
        assert.strictEqual((await job(expired)).status, 'done');
        before = posts.length;
        await desk.collectBatches(4);
        assert.strictEqual(posts.length, before, 'never a second fallback');

        // A restart while the fallback ran (after AI answered, before the desk claimed it) resumes it with the same key:
        // AI replays the same run, none is created, and Live meters it once, as AI charged it once.
        const crashed = await topic('restart-mid-fallback');
        restart();
        await desk.refreshTopic(crashed);
        row = await job(crashed);
        runs.get(row.run_id).status = 'expired';
        const meteredBefore = await metered('m-ordinary');
        const realGet = db.get;
        let crashes = 0;
        db.get = async (sql, params) => {
            if (/UPDATE rundown_ai_jobs SET status/.test(sql) && params && params[5] === 'fallback') { crashes++; throw new Error('the process stopped'); }
            return await realGet(sql, params);
        };
        try { await assert.rejects(desk.collectBatches(4), /the process stopped/); } finally { db.get = realGet; }
        assert.strictEqual(crashes, 1);
        assert.strictEqual((await job(crashed)).status, 'fallback', 'the fallback was claimed, its answer not yet');
        restart();
        const runsBefore = created;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, episodes: 0, calls: 1 });
        assert.strictEqual(posts[posts.length - 1].body.idempotency_key, `${row.run_key}:fallback`);
        assert.strictEqual(created, runsBefore, 'the interrupted fallback is the same run, not a second paid one');
        assert.strictEqual(await metered('m-ordinary') - meteredBefore, 1, 'the replayed run is metered once, not twice');
        assert.strictEqual((await page(crashed)).headline, 'Page for restart mid fallback');

        // ── 6. Unanswered past its deadline and the grace: the one fallback too ──
        const late = await topic('league-patch');
        await desk.refreshTopic(late);
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 }, 'inside the deadline it waits');
        await db.run("UPDATE rundown_ai_jobs SET deadline_at = ? WHERE kind = 'topic' AND item_id = ?", [Date.now() - 31 * 60 * 1000, late]);
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, episodes: 0, calls: 1 });
        assert.strictEqual((await page(late)).headline, 'Page for league patch');
        assert.strictEqual((await job(late)).status, 'done');
        // No call left this tick: a due fallback waits for the next one.
        const capped = await topic('cap-waits');
        await desk.refreshTopic(capped);
        runs.get((await job(capped)).run_id).status = 'failed';
        assert.deepStrictEqual(await desk.collectBatches(0), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual((await job(capped)).status, 'pending', 'still open for the next tick');

        // ── 7. A batch refused at the door: the ordinary run at once, no row ──
        refuseBatch = true;
        const refused = await topic('refused-at-door');
        before = posts.length;
        assert.deepStrictEqual(await desk.refreshTopic(refused), { called: true });
        assert.strictEqual(posts.length, before + 2, 'the batch ask, then the ordinary run');
        assert.strictEqual(posts[posts.length - 1].body.options, undefined);
        assert.strictEqual((await page(refused)).headline, 'Page for refused at door');
        assert.strictEqual(await job(refused), undefined);
        refuseBatch = false;
        restart();
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, episodes: 0, calls: 1 }, 'the capped fallback goes on the next tick');
        assert.strictEqual((await job(capped)).status, 'done');

        // ── 8. Deleted is deleted: a take deleted while its batch waits cancels it; the late answer is never applied ──
        restart();
        const dt = await topic('deleted-take');
        await desk.refreshTopic(dt);
        row = await job(dt);
        assert.ok(JSON.stringify(row.input).includes('deleted take (1)'), 'the kept input holds the take before the delete');
        await del.deleteTake((await takeIds(dt))[0], { id: user.id });
        let j = await job(dt);
        assert.strictEqual(j.status, 'cancelled', 'the delete cancels the kept work');
        assert.deepStrictEqual([j.input, j.context], [{}, {}], 'the deleted take\'s words are not kept');
        // The batch had answered from the deleted take before AI heard of the cancel: AI charged it, so it is metered.
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { headline: 'Pre-deletion page', summary: 'Two takes, one since deleted.' }, provenance: { model: 'm-batch-deleted' }, usage: { tokens_in: 100, tokens_out: 20, cost_usd: 0.001 } });
        before = posts.length;
        let runsBefore2 = runPosts().length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual((await page(dt)).headline, null, 'the pre-deletion answer is never applied');
        assert.strictEqual((await page(dt)).summary, null);
        assert.strictEqual(runPosts().length, runsBefore2, 'nothing is sent to AI again');
        assert.strictEqual(posts.length - before, 1, 'one call to AI: the cancel');
        assert.strictEqual(cancels()[cancels().length - 1].url, `/api/v1/runs/${row.run_id}/cancel`);
        assert.strictEqual((await job(dt)).status, 'failed');
        assert.strictEqual(await metered('m-batch-deleted'), 1, 'a run AI charged is metered once');
        await desk.collectBatches(4);
        assert.strictEqual(await metered('m-batch-deleted'), 1);
        assert.strictEqual((await page(dt)).headline, null);

        // A VOD deleted while the topic's fallback was due (a restart mid-fallback): cancelled, the run cancelled at AI,
        // the deleted speech never sent again.
        restart();
        const dv = await topic('deleted-vod');
        await desk.refreshTopic(dv);
        row = await job(dv);
        await db.run("UPDATE rundown_ai_jobs SET status = 'fallback' WHERE kind = 'topic' AND item_id = ?", [dv]);
        await db.run('UPDATE rundown_segments SET vod_id = 9001 WHERE id = ?', [(await takeIds(dv))[1]]);
        assert.strictEqual((await desk.forgetVod(9001)).segments, 1);
        assert.strictEqual((await job(dv)).status, 'cancelled', 'forgetVod cancels the kept work too');
        runsBefore2 = runPosts().length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual(runPosts().length, runsBefore2, 'the fallback is never sent: the deleted speech stays deleted');
        assert.strictEqual(runs.get(row.run_id).status, 'cancelled', 'the batch run is cancelled at AI (unpaid while still queued)');
        assert.strictEqual((await job(dv)).status, 'failed');
        assert.strictEqual((await page(dv)).headline, null);

        // A take deleted while the fallback runs: the answer is metered (AI charged it) and never applied.
        restart();
        const df = await topic('deleted-mid-fallback');
        await desk.refreshTopic(df);
        row = await job(df);
        runs.get(row.run_id).status = 'expired';
        const dfTake = (await takeIds(df))[0];
        onPost = async (body) => { if (body.idempotency_key === `${row.run_key}:fallback`) await del.deleteTake(dfTake, { id: user.id }); };
        let meteredBefore2 = await metered('m-ordinary');
        try { assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 1 }); } finally { onPost = null; }
        assert.strictEqual((await page(df)).headline, null, 'an answer written from a take deleted mid-call is not applied');
        assert.strictEqual(await metered('m-ordinary') - meteredBefore2, 1, 'the paid fallback is metered once');
        assert.strictEqual((await job(df)).status, 'cancelled');
        await desk.collectBatches(4);
        assert.strictEqual((await job(df)).status, 'failed', 'the expired batch run settles the cancel');
        assert.strictEqual(await metered('m-ordinary') - meteredBefore2, 1);

        // A take gone some other way (its stream or account deleted, no cancel): the answer is dropped, the fallback
        // never sends its words again.
        restart();
        const dc = await topic('cascade-gone');
        await desk.refreshTopic(dc);
        row = await job(dc);
        await db.run('DELETE FROM rundown_segments WHERE id = ?', [(await takeIds(dc))[0]]);
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { headline: 'From a gone take', summary: 'Gone.' }, provenance: { model: 'm-batch' }, usage: { cost_usd: 0.001 } });
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual((await page(dc)).headline, null, 'never applied from a take that is gone');
        const dc2 = await topic('cascade-gone-fallback');
        await desk.refreshTopic(dc2);
        row = await job(dc2);
        runs.get(row.run_id).status = 'expired';
        await db.run('DELETE FROM rundown_segments WHERE id = ?', [(await takeIds(dc2))[0]]);
        runsBefore2 = runPosts().length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual(runPosts().length, runsBefore2, 'the fallback is not sent from a take that is gone');
        assert.strictEqual((await job(dc2)).status, 'failed');

        // With the switch off, a take deleted during the ordinary call: the answer is not applied either.
        delete process.env.RUNDOWN_TOPIC_BATCH;
        restart();
        const ds = await topic('sync-delete');
        const dsTake = (await takeIds(ds))[0];
        onPost = async (body) => { if (!body.options && body.input && body.input.topic === 'sync delete') await del.deleteTake(dsTake, { id: user.id }); };
        try { assert.deepStrictEqual(await desk.refreshTopic(ds), { called: true, failed: true }); } finally { onPost = null; }
        assert.strictEqual((await page(ds)).headline, null, 'the page stays cleared by the delete');
        process.env.RUNDOWN_TOPIC_BATCH = 'on';

        // A take staff hid while its batch waited (still a row, status 'hidden'): the late answer is not applied.
        restart();
        const hd = await topic('hidden-take');
        await desk.refreshTopic(hd);
        row = await job(hd);
        await read.hide('segment', (await takeIds(hd))[0]);
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { headline: 'From a hidden take', summary: 'Hidden.' }, provenance: { model: 'm-batch' }, usage: { cost_usd: 0.001 } });
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual((await page(hd)).headline, null, 'never applied from a take staff hid');
        // A streamer who keeps themself out while the batch waited: the fallback never sends their words again.
        await db.createUser({ username: 'batchout', email: 'batchout@example.test', password_hash: 'x', display_name: 'batchout', stream_key: 'batchout'.padEnd(32, '0') });
        const outUser = await db.get('SELECT id FROM users WHERE username = ?', ['batchout']);
        const oo = await topic('opted-out-take');
        await db.run('UPDATE rundown_segments SET user_id = ? WHERE id = ?', [outUser.id, (await takeIds(oo))[0]]);
        await desk.refreshTopic(oo);
        row = await job(oo);
        assert.ok(JSON.stringify(row.input).includes('batchout'));
        await read.setOptOut(outUser.id, true);
        runs.get(row.run_id).status = 'expired';
        runsBefore2 = runPosts().length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual(runPosts().length, runsBefore2, 'the fallback is not sent with an opted-out streamer\'s take');
        assert.strictEqual((await job(oo)).status, 'failed');
        assert.strictEqual((await page(oo)).headline, null);

        // ── 8b. The immediate fallback asks first: a take hidden or kept out while the batch POST awaited its refusal
        // is never sent by the ordinary run; nor by that run's 401 retry ──
        const ordinaryPosts = () => runPosts().filter((x) => !x.body.options);
        restart();
        refuseBatch = true;
        const rh = await topic('refused-then-hidden');
        const rhTake = (await takeIds(rh))[0];
        onPost = async (body) => { if (body.options && body.input.topic === 'refused then hidden') await read.hide('segment', rhTake); };
        let ordinaryBefore = ordinaryPosts().length;
        try { assert.deepStrictEqual(await desk.refreshTopic(rh), { called: true, failed: true }); } finally { onPost = null; }
        assert.strictEqual(ordinaryPosts().length, ordinaryBefore, 'the ordinary fallback is not sent with a take staff hid during the batch POST');
        assert.strictEqual((await page(rh)).headline, null);
        await db.createUser({ username: 'batchrefout', email: 'batchrefout@example.test', password_hash: 'x', display_name: 'batchrefout', stream_key: 'batchrefout'.padEnd(32, '0') });
        const refOut = await db.get('SELECT id FROM users WHERE username = ?', ['batchrefout']);
        const ro = await topic('refused-then-out');
        await db.run('UPDATE rundown_segments SET user_id = ? WHERE id = ?', [refOut.id, (await takeIds(ro))[0]]);
        onPost = async (body) => { if (body.options && body.input.topic === 'refused then out') await read.setOptOut(refOut.id, true); };
        ordinaryBefore = ordinaryPosts().length;
        try { assert.deepStrictEqual(await desk.refreshTopic(ro), { called: true, failed: true }); } finally { onPost = null; }
        assert.strictEqual(ordinaryPosts().length, ordinaryBefore, 'the ordinary fallback is not sent with the words of a streamer who opted out during the batch POST');
        assert.strictEqual((await page(ro)).headline, null);
        refuseBatch = false;
        // The ordinary run's one retry (AI answered 401: a rotated token) asks again too.
        delete process.env.RUNDOWN_TOPIC_BATCH;
        const rr = await topic('hidden-before-retry');
        const rrTake = (await takeIds(rr))[0];
        unauthorizedOnce = true;
        onPost = async (body) => { if (body.input.topic === 'hidden before retry') await read.hide('segment', rrTake); };
        ordinaryBefore = ordinaryPosts().length;
        try { assert.deepStrictEqual(await desk.refreshTopic(rr), { called: true, failed: true }); } finally { onPost = null; unauthorizedOnce = false; }
        assert.strictEqual(ordinaryPosts().length - ordinaryBefore, 1, 'the 401 retry is not sent once the take is hidden');
        assert.strictEqual((await page(rr)).headline, null);

        // ── 8c. A page written before a take was hidden or kept out is cleared: anonymous readers never get it ──
        const pagedHide = await topic('paged-then-hidden');
        assert.deepStrictEqual(await desk.refreshTopic(pagedHide), { called: true });
        assert.strictEqual((await read.topic('paged-then-hidden')).topic.summary, '2 takes on paged then hidden.');
        await read.hide('segment', (await takeIds(pagedHide))[0]);
        let shown = await read.topic('paged-then-hidden');
        assert.strictEqual(shown.takes.length, 1, 'one public take keeps the topic up');
        assert.strictEqual(shown.topic.summary, null, 'the summary quoting the hidden take is gone');
        assert.strictEqual(shown.topic.headline, null);
        await db.createUser({ username: 'pagedout', email: 'pagedout@example.test', password_hash: 'x', display_name: 'pagedout', stream_key: 'pagedout'.padEnd(32, '0') });
        const pagedOutUser = await db.get('SELECT id FROM users WHERE username = ?', ['pagedout']);
        const pagedOut = await topic('paged-then-out');
        await db.run('UPDATE rundown_segments SET user_id = ? WHERE id = ?', [pagedOutUser.id, (await takeIds(pagedOut))[0]]);
        assert.deepStrictEqual(await desk.refreshTopic(pagedOut), { called: true });
        await read.setOptOut(pagedOutUser.id, true);
        shown = await read.topic('paged-then-out');
        assert.strictEqual(shown.takes.length, 1);
        assert.strictEqual(shown.topic.summary, null, 'the summary quoting the opted-out streamer is gone');
        assert.strictEqual(Number((await db.get('SELECT takes FROM rundown_topics WHERE id = ?', [pagedOut])).takes), 1, 'the topic is recounted');
        await read.setOptOut(pagedOutUser.id, false);
        assert.strictEqual(Number((await db.get('SELECT takes FROM rundown_topics WHERE id = ?', [pagedOut])).takes), 2, 'back: recounted again');
        // A kept rewrite of the topic is cancelled by the hide: never applied, never sent again.
        process.env.RUNDOWN_TOPIC_BATCH = 'on';
        restart();
        const hc = await topic('hidden-cancels');
        await desk.refreshTopic(hc);
        await read.hide('segment', (await takeIds(hc))[0]);
        j = await job(hc);
        assert.strictEqual(j.status, 'cancelled', 'the hide cancels the kept work');
        assert.deepStrictEqual([j.input, j.context], [{}, {}], 'the hidden take\'s words are not kept');

        // ── 8d. A take of a non-public episode or recording is never written into a page everyone reads ──
        delete process.env.RUNDOWN_TOPIC_BATCH;
        const privStream = Number((await db.createStream({ user_id: user.id, title: 'Private stream', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, 'private')", [privStream]);
        const mixed = await topic('mixed-audience');
        const [mixedPub, mixedPriv] = await takeIds(mixed);
        await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [privStream, mixedPriv]);
        assert.deepStrictEqual(await desk.refreshTopic(mixed), { called: true });
        const sent = runPosts()[runPosts().length - 1].body.input;
        assert.strictEqual(sent.takes.length, 1, 'only the public take is sent');
        assert.ok(!JSON.stringify(sent).includes('mixed audience (2)'), 'the private recording\'s take is not sent to AI');
        assert.strictEqual((await read.topic('mixed-audience')).topic.summary, '1 takes on mixed audience.', 'the page is written from the public take alone');
        const cover = new Map((await db.all('SELECT take_id, included FROM rundown_topic_summary_takes WHERE topic_id = ?', [mixed])).map((r) => [Number(r.take_id), r.included]));
        assert.deepStrictEqual([cover.get(mixedPub), cover.get(mixedPriv)], [true, false], 'the private take is recorded as skipped, so the topic is not due again for it');
        // Every take non-public: nothing sent, no page, and not due again every pass.
        const allPriv = await topic('all-private');
        for (const id of await takeIds(allPriv)) await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [privStream, id]);
        await db.run("UPDATE rundown_topics SET headline = 'Old', summary = 'Written when it was public.' WHERE id = ?", [allPriv]);
        const allBefore = runPosts().length;
        assert.deepStrictEqual(await desk.refreshTopic(allPriv), { called: false });
        assert.strictEqual(runPosts().length, allBefore, 'nothing sent');
        assert.deepStrictEqual([(await page(allPriv)).headline, (await page(allPriv)).summary], [null, null], 'no page left from takes nobody may see');
        assert.ok(!(await desk.staleTopics(50)).some((t) => Number(t.id) === allPriv), 'not due again until new takes come');
        // An episode made non-public while the batch waited: its late answer is not applied, its fallback never sent.
        process.env.RUNDOWN_TOPIC_BATCH = 'on';
        restart();
        const flip = await topic('flipped-private');
        await desk.refreshTopic(flip);
        row = await job(flip);
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'people')", [String(streamId)]);
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { headline: 'From a now-private take', summary: 'Private.' }, provenance: { model: 'm-batch' }, usage: { cost_usd: 0.001 } });
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual((await page(flip)).headline, null, 'never applied from a take no longer public');
        const flip2 = await topic('flipped-private-fallback');
        await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(streamId)]);
        await desk.refreshTopic(flip2);
        row = await job(flip2);
        runs.get(row.run_id).status = 'expired';
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(streamId)]);
        runsBefore2 = runPosts().length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual(runPosts().length, runsBefore2, 'the fallback is not sent once the episode is private');
        assert.strictEqual((await job(flip2)).status, 'failed');
        await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(streamId)]);

        // ── 8e. A streamer who opts out while the desk writes up their stream: nothing is kept 'live' ──
        await db.createUser({ username: 'deskrace', email: 'deskrace@example.test', password_hash: 'x', display_name: 'deskrace', stream_key: 'deskrace'.padEnd(32, '0') });
        const racer = await db.get('SELECT id, username, display_name FROM users WHERE username = ?', ['deskrace']);
        await db.ensureChannel(racer.id);
        const raceStream = Number((await db.createStream({ user_id: racer.id, title: 'Race stream', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("UPDATE streams SET is_live = 0, started_at = '2026-12-21 10:00:00', ended_at = '2026-12-21 11:00:00' WHERE id = ?", [raceStream]);
        const said = 'deskrace thinks the new fridge firmware update is a really bad idea for everybody who owns one';
        for (let i = 0; i < 12; i++) {
            await db.run("INSERT INTO stream_timeline_events (stream_id, user_id, kind, start_sec, end_sec, text) VALUES (?, ?, 'speech', ?, ?, ?)", [raceStream, racer.id, i * 10, i * 10 + 8, `${said} part ${i}.`]);
        }
        const aiService = require('../server/ai/ai-service');
        const realStructured = aiService.structured;
        const segment = { topic: 'Fridge firmware disaster', kind: 'tech', title: 'Fridge firmware is a bad idea', what: 'deskrace says the new fridge firmware update is a bad idea.', take: 'Nobody asked for it.', score: 4, start: 0, end: 110, quotes: [] };
        aiService.structured = async (workflow) => {
            if (workflow !== 'live.rundown.segment') return null;
            await read.setOptOut(racer.id, true);   // the opt-out finishes while AI writes the segments
            return { segments: [segment] };
        };
        const raceRow = { id: raceStream, user_id: racer.id, title: 'Race stream', category: 'irl', is_live: 0, started_at: '2026-12-21 10:00:00', ended_at: '2026-12-21 11:00:00', read_to_sec: -1 };
        let raced;
        try { raced = await desk.readStretch(raceRow, racer); } finally { aiService.structured = realStructured; }
        assert.deepStrictEqual(raced, { called: true, kept: 0 }, 'the answer is dropped');
        assert.strictEqual((await db.all("SELECT id FROM rundown_segments WHERE stream_id = ? AND status = 'live'", [raceStream])).length, 0, 'no live take from a streamer who opted out mid-call');
        assert.strictEqual(Number((await db.get('SELECT done FROM rundown_progress WHERE stream_id = ?', [raceStream])).done), 1, 'the desk stops reading their stream');
        // The opt-out lands between the check and the insert: the row is stored 'out', never 'live'.
        const stretch = await desk.nextStretch({ ...raceRow, read_to_sec: -1 });
        assert.strictEqual(await desk.keepSegments(raceRow, stretch, [segment], racer), 1);
        assert.deepStrictEqual((await db.all('SELECT status FROM rundown_segments WHERE stream_id = ?', [raceStream])).map((r) => r.status), ['out'], 'inserted after the opt-out: stored out');
        const raceTopic = Number((await db.get('SELECT topic_id FROM rundown_segments WHERE stream_id = ?', [raceStream])).topic_id);
        assert.ok(raceTopic > 0, 'the take was filed under its topic');
        await db.run("UPDATE rundown_segments SET status = 'live' WHERE stream_id = ?", [raceStream]);   // a row the race left live
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, ?, 0, 5, 'Another take', 'batchgoose says firmware is fine.', NULL, 4, '[]', NULL, '2026-12-21 10:30:00', 'live')`, [streamId, user.id, raceTopic]);
        const raceBefore = runPosts().length;
        delete process.env.RUNDOWN_TOPIC_BATCH;
        assert.deepStrictEqual(await desk.refreshTopic(raceTopic), { called: true });
        process.env.RUNDOWN_TOPIC_BATCH = 'on';
        assert.strictEqual(runPosts().length, raceBefore + 1);
        assert.ok(!JSON.stringify(runPosts()[runPosts().length - 1].body.input).includes('deskrace'), 'the topic check never sends an opted-out streamer\'s words');
        await read.setOptOut(racer.id, false);

        // ── 8f. A page written before its episode or recording stopped being Everyone is not shown to anyone: the
        // Share sheet and Media's events change the audience outside the desk, and a page the release before this one
        // wrote from a take that is not public is in the table already ──
        delete process.env.RUNDOWN_TOPIC_BATCH;
        const flipLater = await topic('page-then-private');
        const otherStream = Number((await db.createStream({ user_id: user.id, title: 'Other stream', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [otherStream, (await takeIds(flipLater))[1]]);
        assert.deepStrictEqual(await desk.refreshTopic(flipLater), { called: true });
        assert.strictEqual((await read.topic('page-then-private')).topic.summary, '2 takes on page then private.');
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(otherStream)]);
        shown = await read.topic('page-then-private');
        assert.strictEqual(shown.takes.length, 1, 'the public take keeps the topic up');
        assert.deepStrictEqual([shown.topic.headline, shown.topic.summary], [null, null], 'the page written from the now-private episode\'s take is not shown');
        const listed = (await read.topics({ limit: 100 })).topics.find((t) => t.slug === 'page-then-private');
        assert.deepStrictEqual([listed.headline, listed.summary], [null, null], 'nor in the topic list');
        const trended = (await read.trending(100, 3650)).find((t) => t.slug === 'page-then-private');
        assert.deepStrictEqual([trended.headline, trended.summary], [null, null], 'nor in trending');
        await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(otherStream)]);
        assert.strictEqual((await read.topic('page-then-private')).topic.summary, '2 takes on page then private.', 'public again: shown again');
        // The recording made private (Media's event): the same.
        await require('../server/rundown/visibility').noteVodVisibility(otherStream, 'private');
        assert.strictEqual((await read.topic('page-then-private')).topic.summary, null, 'the recording made private hides the page');
        // A page with no record of its takes (written before 12-17): shown only while every take on the topic is public.
        await db.run('DELETE FROM rundown_topic_summary_takes WHERE topic_id = ?', [flipLater]);
        assert.strictEqual((await read.topic('page-then-private')).topic.summary, null, 'an old page stays down while one of its topic\'s takes is private');
        await db.run('DELETE FROM rundown_visibility WHERE stream_id = ?', [otherStream]);
        assert.strictEqual((await read.topic('page-then-private')).topic.summary, '2 takes on page then private.', 'and is shown once all are public');

        // ── 8g. Staff hide a take between the answer's last check and the page write (its transaction): the page
        // stays cleared, and nothing of the answer is kept, not even its record of takes ──
        const racedHide = await topic('hidden-mid-write');
        const racedTake = (await takeIds(racedHide))[0];
        const realTx = db.tx;
        db.tx = async function (...args) { db.tx = realTx; await read.hide('segment', racedTake); return await realTx.apply(this, args); };
        try { assert.deepStrictEqual(await desk.refreshTopic(racedHide), { called: true, failed: true }); } finally { db.tx = realTx; }
        assert.deepStrictEqual([(await page(racedHide)).headline, (await page(racedHide)).summary], [null, null], 'a hide during the write is not undone by it');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM rundown_topic_summary_takes WHERE topic_id = ?', [racedHide])).n), 0, 'and no record of the dropped answer\'s takes');

        // ── 8h. A page cleared by a hide or an opt-out is written again from what is left (two takes or more) ──
        const leftOver = await topic('rewritten-after-hide');
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, ?, 30, 35, 'third', 'They talked about it (3).', NULL, 4, '[]', NULL, '2026-12-21 10:03:00', 'live')`, [streamId, user.id, leftOver]);
        await db.run('UPDATE rundown_topics SET takes = 3 WHERE id = ?', [leftOver]);
        assert.deepStrictEqual(await desk.refreshTopic(leftOver), { called: true });
        await read.hide('segment', (await takeIds(leftOver))[0]);
        assert.strictEqual((await page(leftOver)).summary, null, 'cleared by the hide');
        assert.ok((await desk.staleTopics(500)).some((t) => Number(t.id) === leftOver), 'due again: the page is written again from the two takes left');
        assert.deepStrictEqual(await desk.refreshTopic(leftOver), { called: true });
        assert.strictEqual((await page(leftOver)).summary, '2 takes on rewritten after hide.');
        // The same after a delete (server/rundown/delete.js): written again from the two takes left.
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, ?, 40, 45, 'fourth', 'They talked about it (4).', NULL, 4, '[]', NULL, '2026-12-21 10:04:00', 'live')`, [streamId, user.id, leftOver]);
        assert.deepStrictEqual(await desk.refreshTopic(leftOver), { called: true });
        await del.deleteTake((await takeIds(leftOver))[1], { id: user.id });
        assert.ok((await desk.staleTopics(500)).some((t) => Number(t.id) === leftOver), 'due again after a delete');
        // And after its VOD is deleted (desk.forgetVod, the hook every VOD delete path calls).
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, ?, 50, 55, 'fifth', 'They talked about it (5).', NULL, 4, '[]', 4242, '2026-12-21 10:05:00', 'live')`, [streamId, user.id, leftOver]);
        assert.deepStrictEqual(await desk.refreshTopic(leftOver), { called: true });
        assert.ok(!(await desk.staleTopics(500)).some((t) => Number(t.id) === leftOver), 'written: not due');
        await desk.forgetVod(4242);
        assert.strictEqual((await page(leftOver)).summary, null, 'cleared by the VOD delete');
        assert.ok((await desk.staleTopics(500)).some((t) => Number(t.id) === leftOver), 'due again after a VOD delete');

        // ── 8j. A rewrite that brings no page keeps the standing page's record: it stays hidden while a take it was
        // written from is not public ──
        const keptPage = await topic('failed-rewrite');
        await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [otherStream, (await takeIds(keptPage))[1]]);
        assert.deepStrictEqual(await desk.refreshTopic(keptPage), { called: true });
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(otherStream)]);
        for (let i = 3; i <= 4; i++) {
            await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, ?, ?, ?, 'more', 'More on it.', NULL, 4, '[]', NULL, ?, 'live')`, [streamId, user.id, keptPage, i * 10, i * 10 + 5, `2026-12-21 10:0${i}:00`]);
        }
        aiService.structured = async () => null;   // the rewrite brings no answer: the old page stands
        try { assert.deepStrictEqual(await desk.refreshTopic(keptPage), { called: true, failed: true }); } finally { aiService.structured = realStructured; }
        assert.strictEqual((await page(keptPage)).summary, '2 takes on failed rewrite.', 'the old page is still in the table');
        assert.strictEqual((await read.topic('failed-rewrite')).topic.summary, null, 'and still not shown: it quotes the private episode\'s take');
        await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(otherStream)]);

        // ── 8i. A streamer who opts out while the desk writes their episode: no episode kept live, nothing announced ──
        const epUser = await db.get('SELECT id, username, display_name FROM users WHERE username = ?', ['deskrace']);
        const epStream = Number((await db.createStream({ user_id: epUser.id, title: 'Episode race', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("UPDATE streams SET is_live = 0, started_at = ?, ended_at = ? WHERE id = ?", [new Date(Date.now() - 3600_000).toISOString(), new Date(Date.now() - 60_000).toISOString(), epStream]);
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, NULL, 0, 50, 'Fridges', 'deskrace talked about fridges.', NULL, 4, '[]', NULL, '2026-12-21 10:30:00', 'live')`, [epStream, epUser.id]);
        const delivery = require('../server/chat/chat-delivery');
        const realMessage = delivery.message;
        const announcedLines = [];
        delivery.message = async (line) => { announcedLines.push(line); return true; };
        aiService.structured = async (workflow) => {
            if (workflow !== 'live.rundown.episode') return null;
            await read.setOptOut(epUser.id, true);   // the opt-out finishes while AI writes the episode
            return { title: 'The Fridge Episode', logline: 'Fridges.', recap: 'They talked about fridges.', chapters: [] };
        };
        const epRow = { id: epStream, user_id: epUser.id, title: 'Episode race', category: 'irl', is_live: 0, started_at: new Date(Date.now() - 3600_000).toISOString(), ended_at: new Date(Date.now() - 60_000).toISOString(), read_to_sec: 100 };
        try { await desk.writeEpisode(epRow, epUser); } finally { aiService.structured = realStructured; delivery.message = realMessage; }
        assert.strictEqual((await db.all("SELECT 1 FROM rundown_episodes WHERE stream_id = ? AND status = 'live'", [epStream])).length, 0, 'no live episode from a streamer who opted out mid-call');
        assert.strictEqual(announcedLines.length, 0, 'not announced in global chat');
        await read.setOptOut(epUser.id, false);
        process.env.RUNDOWN_TOPIC_BATCH = 'on';

        // ── 8k. An opt-out that finishes while the episode's picture is set up: its title never goes to global chat ──
        delete process.env.RUNDOWN_TOPIC_BATCH;
        const pictures = require('../server/rundown/pictures');
        const realEnsure = pictures.ensure;
        const freshEpisode = async (title) => {
            const id = Number((await db.createStream({ user_id: epUser.id, title, category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
            const startedAt = new Date(Date.now() - 3600_000).toISOString(), endedAt = new Date(Date.now() - 60_000).toISOString();
            await db.run('UPDATE streams SET is_live = 0, started_at = ?, ended_at = ? WHERE id = ?', [startedAt, endedAt, id]);
            await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, NULL, 0, 50, 'Kettles', 'deskrace talked about kettles.', NULL, 4, '[]', NULL, '2026-12-21 10:30:00', 'live')`, [id, epUser.id]);
            return { id, user_id: epUser.id, title, category: 'irl', is_live: 0, started_at: startedAt, ended_at: endedAt, read_to_sec: 100 };
        };
        const writeWith = async (row, ensure) => {
            restart();   // the hourly announcement budget
            announcedLines.length = 0;
            aiService.structured = async (workflow) => (workflow === 'live.rundown.episode' ? { title: 'The Kettle Episode', logline: 'Kettles.', recap: 'They talked about kettles.', chapters: [] } : null);
            delivery.message = async (line) => { announcedLines.push(line); return true; };
            pictures.ensure = ensure;
            try { return await desk.writeEpisode(row, epUser); } finally { aiService.structured = realStructured; delivery.message = realMessage; pictures.ensure = realEnsure; }
        };
        assert.deepStrictEqual(await writeWith(await freshEpisode('Kettle night'), async () => {}), { called: true, episode: true });
        assert.strictEqual(announcedLines.length, 1, 'a fresh episode is announced (the check below is not empty)');
        await writeWith(await freshEpisode('Kettle night two'), async () => { await read.setOptOut(epUser.id, true); });
        assert.strictEqual(announcedLines.length, 0, 'an opt-out during the picture setup: not announced in global chat');
        await read.setOptOut(epUser.id, false);
        // Staff hid the episode while its picture was set up: the same.
        await writeWith(await freshEpisode('Kettle night three'), async (stream) => { await read.hide('episode', stream.id); });
        assert.strictEqual(announcedLines.length, 0, 'an episode hidden during the picture setup: not announced');

        // ── 8l. A hide, an opt-out or a delete drops the Rundown pages rendered for anonymous readers: none keeps
        // the words in its description for the five minutes it is kept ──
        const express = require('express');
        const pages = require('../server/seo/pages');
        pages._clearCache();
        const seoApp = express();
        seoApp.use(pages.middleware);
        seoApp.use((req, res) => res.status(404).end('fallback'));
        const seoServer = await new Promise((r) => { const sv = seoApp.listen(0, '127.0.0.1', () => r(sv)); });
        const describe = async (path) => {
            const html = await (await fetch(`http://127.0.0.1:${seoServer.address().port}${path}`)).text();
            return (/<meta\s+name="description"\s+content="([^"]*)"/.exec(html) || [])[1] || '';
        };
        try {
            const seoHide = await topic('seo-after-hide');
            assert.deepStrictEqual(await desk.refreshTopic(seoHide), { called: true });
            assert.ok((await describe('/rundown/t/seo-after-hide')).includes('2 takes on seo after hide.'), 'the page\'s summary is its description');
            assert.ok((await describe('/rundown/t/seo-after-hide')).includes('2 takes on seo after hide.'), 'and kept');
            await read.hide('segment', (await takeIds(seoHide))[0]);
            assert.ok(!(await describe('/rundown/t/seo-after-hide')).includes('2 takes on'), 'a hide drops the kept page: the summary is not served again');
            const seoOut = await topic('seo-after-out');
            await db.run('UPDATE rundown_segments SET user_id = ? WHERE id = ?', [pagedOutUser.id, (await takeIds(seoOut))[0]]);
            assert.deepStrictEqual(await desk.refreshTopic(seoOut), { called: true });
            assert.ok((await describe('/rundown/t/seo-after-out')).includes('2 takes on seo after out.'));
            await read.setOptOut(pagedOutUser.id, true);
            assert.ok(!(await describe('/rundown/t/seo-after-out')).includes('2 takes on'), 'an opt-out drops the kept page');
            await read.setOptOut(pagedOutUser.id, false);
            const seoDel = await topic('seo-after-delete');
            assert.deepStrictEqual(await desk.refreshTopic(seoDel), { called: true });
            assert.ok((await describe('/rundown/t/seo-after-delete')).includes('2 takes on seo after delete.'));
            await del.deleteTake((await takeIds(seoDel))[0], { id: user.id });
            assert.ok(!(await describe('/rundown/t/seo-after-delete')).includes('2 takes on'), 'a delete drops the kept page');
        } finally { seoServer.close(); pages._clearCache(); }

        // ── 8m. Text and record change together: a reader during a rewrite never gets the old page, written from a
        // take that is private since, under the new record of public takes ──
        delete process.env.RUNDOWN_TOPIC_BATCH;
        const rewritten = await topic('rewrite-reader');
        await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [otherStream, (await takeIds(rewritten))[1]]);
        assert.deepStrictEqual(await desk.refreshTopic(rewritten), { called: true });
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(otherStream)]);
        assert.strictEqual((await read.topic('rewrite-reader')).topic.summary, null, 'the old page quotes the now-private take: not shown');
        let midWrite;
        const realRun2 = db.run;
        db.run = async function (sql) {
            if (/^UPDATE rundown_topics SET headline = \?, summary = \?/.test(sql)) { db.run = realRun2; midWrite = (await read.topic('rewrite-reader')).topic.summary; }
            return await realRun2.apply(this, arguments);
        };
        try { assert.deepStrictEqual(await desk.refreshTopic(rewritten), { called: true }); } finally { db.run = realRun2; }
        assert.strictEqual(midWrite, null, 'while the new page is written, the old private one is never shown');
        assert.strictEqual((await read.topic('rewrite-reader')).topic.summary, '1 takes on rewrite reader.', 'the new page, from the public take alone');

        // ── 8n. A failed rewrite of a page with no record (written before 12-17) keeps it unknown: still shown only
        // while every take on its topic is public ──
        delete process.env.RUNDOWN_TOPIC_BATCH;
        const legacy = await topic('legacy-failed');
        await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [otherStream, (await takeIds(legacy))[1]]);
        await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(otherStream)]);
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(otherStream)]);
        await db.run("UPDATE rundown_topics SET headline = 'Old', summary = 'Legacy page quoting the private take.' WHERE id = ?", [legacy]);
        assert.strictEqual((await read.topic('legacy-failed')).topic.summary, null, 'unknown provenance, a private take on the topic: not shown');
        aiService.structured = async () => null;
        try { assert.deepStrictEqual(await desk.refreshTopic(legacy), { called: true, failed: true }); } finally { aiService.structured = realStructured; }
        assert.strictEqual((await page(legacy)).summary, 'Legacy page quoting the private take.', 'the old page is still in the table');
        assert.strictEqual((await read.topic('legacy-failed')).topic.summary, null, 'and still not shown: the failed rewrite never claims it was written from the public take');
        assert.ok(!(await desk.staleTopics(500)).some((t) => Number(t.id) === legacy), 'the pass is recorded: not due again every tick');

        // ── 8o. A topic whose page is not shown is never found by the words of that page ──
        delete process.env.RUNDOWN_TOPIC_BATCH;
        const browse = require('../server/rundown/browse');
        const searched = await topic('search-hidden');
        await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [otherStream, (await takeIds(searched))[1]]);
        await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(otherStream)]);
        aiService.structured = async (workflow) => (workflow === 'live.rundown.topic' ? { headline: 'Zebrafinch news', summary: 'Zebrafinch migrations explained by two streamers.' } : null);
        try { assert.deepStrictEqual(await desk.refreshTopic(searched), { called: true }); } finally { aiService.structured = realStructured; }
        const found = async (q) => (await browse.browse({ q, show: 'topics' })).topics.some((t) => t.slug === 'search-hidden');
        assert.ok(await found('zebrafinch'), 'found by its page\'s words while the page is shown');
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(otherStream)]);
        assert.ok(!await found('zebrafinch'), 'not found by the words of a page nobody may read');
        assert.strictEqual((await browse.browse({ q: 'zebrafinch', show: 'topics' })).counts.topics, 0, 'nor counted');
        assert.ok(await found('search hidden'), 'still found by its name');
        await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(otherStream)]);
        process.env.RUNDOWN_TOPIC_BATCH = 'on';

        // ── 8p. An episode or recording made non-public, or its VOD deleted, drops the Rundown pages rendered for
        // anonymous readers too: none keeps the now-private take's words in its description for the five minutes ──
        delete process.env.RUNDOWN_TOPIC_BATCH;
        assert.ok(/watchShareWrite\(req, res\);\s*\n\s*return _shareRouter\(req, res, next\);/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8')),
            'server/index.js hands every Share sheet request to the Rundown\'s watcher before the share router');
        const rundownSharing = require('../server/rundown/sharing');
        assert.ok(rundownSharing.available(), 'the pinned openvibe-sdk has sharing');
        const SUB = 'usr_01HQZX9K3M5N7P8R9T0V1W2XYZ';
        const privApp = express();
        const shareRouter = require('../server/agent-streams/sharing').router({
            authenticate: async () => ({ subject: { type: 'user', id: SUB }, staff: false }),
            describe: async () => ({}),
        });
        privApp.use((req, res, next) => { rundownSharing.watchShareWrite(req, res); return shareRouter(req, res, next); });   // as server/index.js
        privApp.use(pages.middleware);
        privApp.use((req, res) => res.status(404).end('fallback'));
        const privServer = await new Promise((r) => { const sv = privApp.listen(0, '127.0.0.1', () => r(sv)); });
        const privBase = `http://127.0.0.1:${privServer.address().port}`;
        const described = async (path) => {
            const html = await (await fetch(`${privBase}${path}`)).text();
            return (/<meta\s+name="description"\s+content="([^"]*)"/.exec(html) || [])[1] || '';
        };
        // A page written from two public takes, one of them on a stream of its own; its page rendered and kept.
        const keptRendered = async (slug) => {
            const sid = Number((await db.createStream({ user_id: user.id, title: slug, category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
            assert.strictEqual(await rundownSharing.register(sid, SUB, 'public'), true);
            const id = await topic(slug);
            await db.run('UPDATE rundown_segments SET stream_id = ?, vod_id = ? WHERE id = ?', [sid, 900000 + sid, (await takeIds(id))[1]]);
            assert.deepStrictEqual(await desk.refreshTopic(id), { called: true });
            const words = `2 takes on ${slug.replace(/-/g, ' ')}.`;
            assert.ok((await described(`/rundown/t/${slug}`)).includes(words), `${slug}: the summary is the description`);
            assert.ok((await described(`/rundown/t/${slug}`)).includes(words), `${slug}: and kept`);
            return { id, sid, vod: 900000 + sid, words };
        };
        try {
            pages._clearCache();
            // The Share sheet: the owner makes the episode Only me.
            const viaSheet = await keptRendered('private-by-sheet');
            const put = await fetch(`${privBase}/api/v1/rundown-episode/${viaSheet.sid}/share`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ audience: 'private', members: [] }),
            });
            assert.strictEqual(put.status, 200, `share PUT answered ${put.status}`);
            assert.strictEqual(await rundownSharing.audienceOf(viaSheet.sid), 'private');
            assert.ok(!(await described('/rundown/t/private-by-sheet')).includes(viaSheet.words), 'made Only me on the Share sheet: the kept page goes at once');
            // "Apply to all my existing episodes" (rundown/settings.js → sharing.applyAudience).
            const viaApply = await keptRendered('private-by-apply');
            assert.strictEqual(await rundownSharing.applyAudience(SUB, [viaApply.sid], 'private'), 1);
            assert.ok(!(await described('/rundown/t/private-by-apply')).includes(viaApply.words), 'made Only me for all episodes: the kept page goes at once');
            // Media's event: the recording made private (MediaHub, openvibe.video; Live's own VOD pages take the same call).
            const viaMedia = await keptRendered('private-by-recording');
            const outcomes = require('../server/media-proxy/outcomes');
            const heard = await outcomes.handle({ event: 'object.visibility_changed', eventId: 'evt_01HQZX9K3M5N7P8R9T0V1W2XY0',
                data: { kind: 'vod', object_id: viaMedia.vod, stream_id: viaMedia.sid, visibility: 'private' } });
            assert.strictEqual(heard.applied, true);
            assert.ok(!(await described('/rundown/t/private-by-recording')).includes(viaMedia.words), 'the recording made private: the kept page goes at once');
            // The VOD deleted (media-proxy/purge.js afterDelete → desk.forgetVod).
            const viaPurge = await keptRendered('gone-with-vod');
            await require('../server/media-proxy/purge').afterDelete('vod', viaPurge.vod);
            assert.strictEqual((await page(viaPurge.id)).summary, null, 'the page written from the deleted recording is cleared');
            assert.ok(!(await described('/rundown/t/gone-with-vod')).includes(viaPurge.words), 'the VOD deleted: the kept page goes at once');
        } finally { privServer.close(); pages._clearCache(); }

        // ── 8q. Staff hide an episode: its takes go with it, off every topic page and every list ──
        const hiddenEp = Number((await db.createStream({ user_id: user.id, title: 'Hidden episode', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Hidden episode', '2026-12-21 10:00:00', 'live')", [hiddenEp, user.id]);
        const epTopic = await topic('episode-hidden');
        const epTake = (await takeIds(epTopic))[1];
        await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [hiddenEp, epTake]);
        assert.deepStrictEqual(await desk.refreshTopic(epTopic), { called: true });
        assert.strictEqual((await read.topic('episode-hidden')).takes.length, 2, 'both takes shown before the hide');
        await read.hide('episode', hiddenEp);
        assert.strictEqual((await db.get('SELECT status FROM rundown_segments WHERE id = ?', [epTake])).status, 'hidden', 'the hidden episode\'s take is hidden with it');
        const afterEpHide = await read.topic('episode-hidden');
        assert.deepStrictEqual(afterEpHide.takes.map((t) => t.id), [(await takeIds(epTopic))[0]], 'the topic lists only the other take');
        assert.strictEqual(afterEpHide.topic.summary, null, 'the page written from the hidden episode\'s take is cleared');
        assert.strictEqual(Number((await db.get('SELECT takes FROM rundown_topics WHERE id = ?', [epTopic])).takes), 1, 'the topic is recounted');
        // A take the desk stores later for that stream is stored hidden, never live.
        const laterRow = { id: hiddenEp, user_id: user.id, title: 'Hidden episode', category: 'irl', is_live: 0, started_at: '2026-12-21 10:00:00', ended_at: '2026-12-21 11:00:00', read_to_sec: -1 };
        for (let i = 0; i < 12; i++) {
            await db.run("INSERT INTO stream_timeline_events (stream_id, user_id, kind, start_sec, end_sec, text) VALUES (?, ?, 'speech', ?, ?, ?)", [hiddenEp, user.id, i * 10, i * 10 + 8, `batchgoose thinks hidden episodes should stay hidden for everyone part ${i}.`]);
        }
        const laterStretch = await desk.nextStretch(laterRow);
        assert.strictEqual(await desk.keepSegments(laterRow, laterStretch, [{ topic: 'Episode hidden', kind: 'tech', title: 'Later take', what: 'batchgoose says more.', take: null, score: 4, start: 0, end: 110, quotes: [] }], { id: user.id, username: 'batchgoose' }), 1);
        assert.deepStrictEqual((await db.all("SELECT status FROM rundown_segments WHERE stream_id = ? AND title = 'Later take'", [hiddenEp])).map((r) => r.status), ['hidden'], 'stored after the hide: hidden');
        // An episode hidden before this rule, whose takes were left live: still never shown, nor a page written from them.
        const oldHidden = Number((await db.createStream({ user_id: user.id, title: 'Old hidden episode', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Old hidden episode', '2026-12-21 10:00:00', 'live')", [oldHidden, user.id]);
        const oldTopic = await topic('episode-hidden-before');
        const oldTake = (await takeIds(oldTopic))[1];
        await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [oldHidden, oldTake]);
        assert.deepStrictEqual(await desk.refreshTopic(oldTopic), { called: true });
        await db.run("UPDATE rundown_episodes SET status = 'hidden' WHERE stream_id = ?", [oldHidden]);   // the old hide: the take stays live
        const oldRead = await read.topic('episode-hidden-before');
        assert.ok(!oldRead.takes.some((t) => t.id === oldTake), 'a live take of a hidden episode is not listed');
        assert.strictEqual(oldRead.topic.summary, null, 'nor is a page written from it shown');
        assert.strictEqual(oldRead.topic.takes, 1, 'nor counted');
        // Nor its episode page (GET /e/:id, the rendered page, the 404 check): no take's words, for anyone.
        for (const viewer of [null, { userId: user.id, key: 'k' }]) {
            assert.strictEqual(await read.episode(oldHidden, { viewer }), null, `the episode page of an old hidden episode is not served (${viewer ? 'its streamer' : 'anonymous'})`);
        }
        const oldBefore = runPosts().length;
        await db.run('DELETE FROM rundown_topic_summary_takes WHERE topic_id = ?', [oldTopic]);
        await desk.refreshTopic(oldTopic);
        assert.ok(runPosts().slice(oldBefore).every((p) => !JSON.stringify(p.body.input).includes(`episode hidden before (2)`)), 'nor sent to AI for a page');

        // ── 8r. A take left live by an opt-out that raced its insert is on no list: whoever reads, the streamer too ──
        await db.createUser({ username: 'listrace', email: 'listrace@example.test', password_hash: 'x', display_name: 'listrace', stream_key: 'listrace'.padEnd(32, '0') });
        const listRacer = await db.get('SELECT id FROM users WHERE username = ?', ['listrace']);
        const outTopic = await topic('opted-out-lists');
        const outTake = (await takeIds(outTopic))[1];
        await db.run('UPDATE rundown_segments SET user_id = ? WHERE id = ?', [listRacer.id, outTake]);
        assert.strictEqual((await read.topic('opted-out-lists')).takes.length, 2);
        await db.run('INSERT INTO arena_opt_outs (user_id) VALUES (?)', [listRacer.id]);   // the opt-out row, its sweep missed the take
        assert.strictEqual((await db.get('SELECT status FROM rundown_segments WHERE id = ?', [outTake])).status, 'live', 'the take the race left live');
        for (const viewer of [null, { userId: listRacer.id, key: 'k' }]) {
            const listed = await read.topic('opted-out-lists', { viewer });
            assert.ok(!listed.takes.some((t) => t.id === outTake), `an opted-out streamer's live take is not listed (${viewer ? 'their own view' : 'anonymous'})`);
            assert.strictEqual(listed.topic.takes, 1, 'nor counted');
        }
        const onList = (await read.topics({ limit: 100 })).topics.find((t) => t.slug === 'opted-out-lists');
        assert.ok(onList, 'the topic is on the list (its other take is public)');
        assert.strictEqual(onList.takes, 1, 'nor counted on the topics list');
        // The episode pages: the raced take is not on the page of the stream it was said on, and an episode of the
        // opted-out streamer's own that the race left live is not served at all.
        const hostPage = await read.episode(streamId);
        assert.ok(hostPage && hostPage.segments.length, 'the stream\'s page is served with its other takes');
        assert.ok(!hostPage.segments.some((t) => t.id === outTake), 'an opted-out streamer\'s live take is not on an episode page');
        const racedEp = Number((await db.createStream({ user_id: listRacer.id, title: 'Raced episode', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, aired_at, status) VALUES (?, ?, 'Raced episode', 'Raced logline', 'Raced recap', '2026-12-21 10:00:00', 'live')", [racedEp, listRacer.id]);
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
            VALUES (?, ?, NULL, 0, 30, 'Raced take', 'listrace said raced words.', 'A raced take.', 4, '["raced quote"]', NULL, '2026-12-21 10:05:00', 'live')`, [racedEp, listRacer.id]);
        for (const viewer of [null, { userId: listRacer.id, key: 'k' }]) {
            assert.strictEqual(await read.episode(racedEp, { viewer }), null, `an opted-out streamer's live episode page is not served (${viewer ? 'their own view' : 'anonymous'})`);
        }
        await db.run('DELETE FROM arena_opt_outs WHERE user_id = ?', [listRacer.id]);
        process.env.RUNDOWN_TOPIC_BATCH = 'on';

        // ── 8s. Global chat is read by everyone: only an episode everyone may read is announced. Its own setting
        // (a fresh "Only me" by default, or set while its picture was set up) and its recording's both count ──
        delete process.env.RUNDOWN_TOPIC_BATCH;
        const visibilityMod = require('../server/rundown/visibility');
        const mediaClient = require('../server/media-client');
        const realGetVod = mediaClient.getVod;
        const setDefault = async (audience) => db.run(`INSERT INTO rundown_prefs (user_id, default_audience, updated_at) VALUES (?, ?, ov_now())
            ON CONFLICT (user_id) DO UPDATE SET default_audience = excluded.default_audience`, [epUser.id, audience]);
        try {
            await setDefault('private');
            assert.deepStrictEqual(await writeWith(await freshEpisode('Kettle only me'), async () => {}), { called: true, episode: true });
            assert.strictEqual(announcedLines.length, 0, 'a fresh episode whose streamer\'s default is Only me: not announced');
            await setDefault('public');
            await writeWith(await freshEpisode('Kettle made private'), async (stream) => {
                await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')
                    ON CONFLICT DO NOTHING`, [String(stream.id)]);
                await db.run("UPDATE shares SET audience = 'private' WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(stream.id)]);
            });
            assert.strictEqual(announcedLines.length, 0, 'made Only me on the Share sheet while its picture was set up: not announced');
            await writeWith(await freshEpisode('Kettle private recording'), async (stream) => { await visibilityMod.noteVodVisibility(stream.id, 'private'); });
            assert.strictEqual(announcedLines.length, 0, 'its recording private: not announced');
            // A recording Live never heard about is asked of Media once; unknown or not public, not announced.
            const withVod = async (title, vod) => {
                const row = await freshEpisode(title);
                await db.run('UPDATE rundown_segments SET vod_id = ? WHERE stream_id = ?', [vod, row.id]);
                return row;
            };
            const asked = [];
            mediaClient.getVod = async (id) => { asked.push(Number(id)); throw new Error('Media unreachable'); };
            await writeWith(await withVod('Kettle unknown recording', 990001), async () => {});
            assert.deepStrictEqual(asked, [990001], 'Media is asked about the recording');
            assert.strictEqual(announcedLines.length, 0, 'a recording whose audience is unknown: not announced');
            mediaClient.getVod = async () => ({ visibility: 'private' });
            await writeWith(await withVod('Kettle recording private at Media', 990002), async () => {});
            assert.strictEqual(announcedLines.length, 0, 'Media says the recording is private: not announced');
            mediaClient.getVod = async () => ({ visibility: 'public' });
            await writeWith(await withVod('Kettle recording public at Media', 990003), async () => {});
            assert.strictEqual(announcedLines.length, 1, 'Media says the recording is public: announced');
            await writeWith(await freshEpisode('Kettle everyone'), async () => {});
            assert.strictEqual(announcedLines.length, 1, 'an episode everyone may read is still announced');
            // A recording Live heard was public, made private since with Media's event still on its way: Media itself
            // is asked, fresh, before every announcement; one it does not say is public (or cannot say) is not announced.
            const heardPublic = async (title, vod) => {
                const row = await withVod(title, vod);
                assert.strictEqual(await visibilityMod.noteVodVisibility(row.id, 'public'), 'public');
                return row;
            };
            const freshAsks = [];
            mediaClient.getVod = async (id, opts) => { freshAsks.push(!!(opts && opts.headers && opts.headers['x-ov-fresh-read'])); return { visibility: 'private' }; };
            await writeWith(await heardPublic('Kettle made private at Media', 990004), async () => {});
            assert.deepStrictEqual(freshAsks, [true], 'a recording already heard about is asked of Media again, on the fresh path');
            assert.strictEqual(announcedLines.length, 0, 'heard public, private at Media now: not announced');
            mediaClient.getVod = async () => { throw new Error('Media unreachable'); };
            await writeWith(await heardPublic('Kettle heard public, Media down', 990005), async () => {});
            assert.strictEqual(announcedLines.length, 0, 'heard public, Media unreachable: not announced');
            mediaClient.getVod = async () => ({ visibility: 'public' });
            await writeWith(await heardPublic('Kettle still public at Media', 990006), async () => {});
            assert.strictEqual(announcedLines.length, 1, 'heard public and Media still says public: announced');
            // A stream recorded in parts: its title is written from the takes of every part, so every part is asked,
            // and one the owner made private keeps the stream's recorded audience private (never overwritten with the
            // first part's Everyone), the title off global chat.
            const partsRow = await freshEpisode('Kettle in two parts');
            await db.run('UPDATE rundown_segments SET vod_id = 990011 WHERE stream_id = ?', [partsRow.id]);
            await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, NULL, 60, 110, 'Kettle part two', 'deskrace talked about kettles again.', 'A private take.', 4, '[]', 990012, '2026-12-21 10:31:00', 'live')`, [partsRow.id, epUser.id]);
            assert.strictEqual(await visibilityMod.noteVodVisibility(partsRow.id, 'public'), 'public');
            const partAudience = { 990011: 'public', 990012: 'private' };
            const partAsks = [];
            mediaClient.getVod = async (id) => { partAsks.push(Number(id)); return { visibility: partAudience[Number(id)] }; };
            assert.strictEqual(await visibilityMod.noteVodChange(990012, partsRow.id, 'private'), 'private', 'the owner makes the later part private');
            const recorded = async () => (await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = ?', [partsRow.id])).vod_audience;
            await writeWith(partsRow, async () => {});
            assert.deepStrictEqual(partAsks.sort(), [990011, 990012], 'Media is asked about both parts');
            assert.strictEqual(announcedLines.length, 0, 'a later part private: the title is not announced');
            assert.strictEqual(await recorded(), 'private', 'and the stream\'s recorded audience stays private');
            // The first part's own change (made public again, or Media's event for it) never widens past the other part.
            assert.strictEqual(await visibilityMod.noteVodChange(990011, partsRow.id, 'public'), 'private', 'the first part made public: the private part still decides');
            assert.strictEqual(await recorded(), 'private');
            mediaClient.getVod = async () => { throw new Error('Media unreachable'); };
            assert.strictEqual(await visibilityMod.noteVodChange(990012, partsRow.id, 'public'), 'private', 'a widening Media cannot confirm keeps the stricter audience');
            assert.strictEqual(await recorded(), 'private');
            partAudience[990012] = 'public';
            mediaClient.getVod = async (id) => ({ visibility: partAudience[Number(id)] });
            assert.strictEqual(await visibilityMod.noteVodChange(990012, partsRow.id, 'public'), 'public', 'both parts public again: Everyone');
            assert.strictEqual(await recorded(), 'public');
            // Specific people on two parts: only the people on both lists.
            mediaClient.getVod = async (id) => ({ visibility: 'people', members: Number(id) === 990011 ? [{ id: 'usr_a' }, { id: 'usr_b' }] : [{ id: 'usr_b' }, { id: 'usr_c' }] });
            const both = await visibilityMod.recheck(partsRow.id, { fresh: true });
            assert.deepStrictEqual([both.audience, both.members.map((m) => m.id)], ['people', ['usr_b']], 'two people lists: the people on both');
            // Kept as Everyone, then Media says the first part is Specific people and cannot say about the second: the
            // part that answered still counts. It only tightens what is kept, and proves nothing on the fresh path.
            const asViewer = (subject) => (subject ? { userId: 987654, key: `k_${subject}`, subject } : null);
            const opens = async (subject, fresh = false) => !!(await read.episode(partsRow.id, { viewer: asViewer(subject), fresh }));
            const keptPeople = async () => {
                const r = await db.get('SELECT vod_audience, vod_members FROM rundown_visibility WHERE stream_id = ?', [partsRow.id]);
                return [r.vod_audience, (r.vod_members || []).map((m) => m.id).sort()];
            };
            mediaClient.getVod = async () => ({ visibility: 'public' });
            assert.strictEqual(await visibilityMod.noteVodVisibility(partsRow.id, 'public'), 'public');
            visibilityMod.forget(partsRow.id);
            assert.strictEqual(await opens(null), true, 'kept as Everyone, both parts public: an anonymous reader opens it');
            mediaClient.getVod = async (id) => {
                if (Number(id) === 990012) throw new Error('Media unreachable');
                return { visibility: 'people', members: [{ id: 'usr_a' }] };
            };
            visibilityMod.forget(partsRow.id);
            const partial = await read.episode(partsRow.id, { viewer: null, fresh: true });
            assert.strictEqual(partial, null, 'the first part says Specific people, the second cannot be asked: no anonymous reader gets the episode');
            assert.deepStrictEqual(await keptPeople(), ['people', ['usr_a']], 'and what is kept follows the part that answered');
            visibilityMod.forget(partsRow.id);
            assert.strictEqual(await opens(null), false, 'nor on the ordinary path');
            assert.strictEqual(await opens('usr_z'), false, 'nor a reader on no list');
            visibilityMod.forget(partsRow.id);
            const onList = await read.episode(partsRow.id, { viewer: asViewer('usr_a'), fresh: true });
            assert.ok(onList, 'a reader on the answered list opens it');
            assert.strictEqual(onList._freshProof, false, 'but a partial answer is no fresh proof');
            const heardPartial = await visibilityMod.recheck(partsRow.id, { fresh: true });
            assert.strictEqual(heardPartial && heardPartial.audience, null, 'the recheck reports the audience as unknown');
            // And a partial answer never widens: kept as Only me, the answering part's Specific people changes nothing.
            assert.strictEqual(await visibilityMod.noteVodVisibility(partsRow.id, 'private'), 'private');
            await visibilityMod.recheck(partsRow.id, { fresh: true });
            assert.deepStrictEqual(await keptPeople(), ['private', []], 'a partial answer never widens what is kept');

            // Specific people on both parts, then the owner takes a person off the first part. Media's event carries
            // the new list; Media cannot be asked about the other part. The removal applies at once (the event, inside
            // its delivery's transaction); an addition waits until every part says so.
            const outcomes = require('../server/media-proxy/outcomes');
            const lists = { 990011: ['usr_a', 'usr_b', 'usr_c'], 990012: ['usr_b', 'usr_c'] };
            let mediaUp = true;
            mediaClient.getVod = async (id) => {
                if (!mediaUp) throw new Error('Media unreachable');
                return { visibility: 'people', members: lists[Number(id)].map((x) => ({ id: x })) };
            };
            await visibilityMod.recheck(partsRow.id, { fresh: true });
            assert.deepStrictEqual(await keptPeople(), ['people', ['usr_b', 'usr_c']], 'two parts with people: the people on both');
            assert.strictEqual(await opens('usr_c'), true, 'usr_c may read it');
            mediaUp = false;
            lists[990011] = ['usr_a', 'usr_b'];
            const removal = await outcomes.handle({ event: 'object.visibility_changed', eventId: 'evt_01HQZX9K3M5N7P8R9T0V1W2RM1',
                data: { kind: 'vod', object_id: 990011, stream_id: partsRow.id, audience: 'people', members: [{ id: 'usr_a' }, { id: 'usr_b' }] } });
            assert.deepStrictEqual([removal.applied, removal.outcome], [true, 'object_visibility_changed']);
            assert.deepStrictEqual(await keptPeople(), ['people', ['usr_b']], 'the removed person is off the kept list at once, Media down');
            visibilityMod.forget(partsRow.id);
            assert.strictEqual(await opens('usr_c'), false, 'the person removed from the first part can no longer read it');
            assert.strictEqual(await opens('usr_b'), true, 'a person still on both lists still can');
            // Put back on the first part, with Media still down: nothing is added on one part's word.
            lists[990011] = ['usr_a', 'usr_b', 'usr_c'];
            await visibilityMod.noteVodChange(990011, partsRow.id, 'people', [{ id: 'usr_a' }, { id: 'usr_b' }, { id: 'usr_c' }]);
            assert.deepStrictEqual(await keptPeople(), ['people', ['usr_b']], 'an addition Media cannot confirm for every part waits');
            mediaUp = true;
            await visibilityMod.noteVodChange(990011, partsRow.id, 'people', [{ id: 'usr_a' }, { id: 'usr_b' }, { id: 'usr_c' }]);
            assert.deepStrictEqual(await keptPeople(), ['people', ['usr_b', 'usr_c']], 'confirmed by every part: added back');

            // A re-check that asked Media before the owner's removal and answers after it never puts the person back.
            let release, asked2 = 0, bothAsked;
            const asking = new Promise((r) => { bothAsked = r; });
            const gate = new Promise((r) => { release = r; });
            const stale = { 990011: ['usr_a', 'usr_b', 'usr_c'], 990012: ['usr_b', 'usr_c'] };
            mediaClient.getVod = async (id) => {
                const answer = { visibility: 'people', members: stale[Number(id)].map((x) => ({ id: x })) };
                if (++asked2 === 2) bothAsked();
                await gate;
                return answer;
            };
            const slowRecheck = visibilityMod.recheck(partsRow.id, { fresh: true });
            await asking;
            mediaClient.getVod = async () => { throw new Error('Media unreachable'); };
            await visibilityMod.noteVodChange(990011, partsRow.id, 'people', [{ id: 'usr_a' }, { id: 'usr_b' }]);
            assert.deepStrictEqual(await keptPeople(), ['people', ['usr_b']]);
            release();
            const late = await slowRecheck;
            assert.strictEqual(late && late.audience, null, 'the overtaken answer proves nothing');
            assert.deepStrictEqual(await keptPeople(), ['people', ['usr_b']], 'and the late answer does not give the removed person access back');

            // Partial reads: kept as Everyone, part one says Specific people, part two cannot be asked, and saving
            // that restriction fails. The request itself still honours part one, on the fresh path and the ordinary
            // one, so no anonymous reader gets the episode from the stored Everyone.
            mediaClient.getVod = async () => ({ visibility: 'public' });
            assert.strictEqual(await visibilityMod.noteVodVisibility(partsRow.id, 'public'), 'public');
            visibilityMod.forget(partsRow.id);
            assert.strictEqual(await opens(null, true), true, 'kept as Everyone, both parts public: an anonymous reader opens it');
            mediaClient.getVod = async (id) => {
                if (Number(id) === 990012) throw new Error('Media unreachable');
                return { visibility: 'people', members: [{ id: 'usr_a' }] };
            };
            const realDbGet = db.get;
            db.get = async (sql, ...rest) => {
                if (/INSERT INTO rundown_visibility/.test(String(sql))) throw new Error('could not save');
                return realDbGet(sql, ...rest);
            };
            try {
                visibilityMod.forget(partsRow.id);
                assert.strictEqual(await read.episode(partsRow.id, { viewer: null, fresh: true }), null,
                    'part one Specific people, part two unavailable, the save failed: no anonymous reader gets the episode');
                assert.deepStrictEqual(await keptPeople(), ['public', []], 'the save failed: Everyone is still what is kept');
                assert.strictEqual(await opens(null), false, 'nor on the ordinary path, from the kept re-check');
                assert.strictEqual(await opens('usr_z'), false, 'nor a reader part one does not name');
                const named = await read.episode(partsRow.id, { viewer: asViewer('usr_a'), fresh: true });
                assert.ok(named, 'a reader part one names opens it');
                assert.strictEqual(named._freshProof, false, 'and a partial answer is still no fresh proof');
            } finally { db.get = realDbGet; }

            // 51 parts: Media is asked about the first fifty (the episode's own recording first), the rest count as
            // unanswered. Part one private, kept as Everyone: no anonymous reader gets the episode before the event.
            mediaClient.getVod = async () => ({ visibility: 'public' });
            const manyRow = await freshEpisode('Kettle in fifty-one parts');
            await writeWith(manyRow, async () => {});
            await db.run('UPDATE rundown_segments SET vod_id = 991000 WHERE stream_id = ?', [manyRow.id]);
            for (let i = 1; i <= 50; i++) {
                await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                    VALUES (?, ?, NULL, ?, ?, 'Kettle part', 'deskrace talked about kettles.', NULL, 4, '[]', ?, '2026-12-21 10:30:00', 'live')`, [manyRow.id, epUser.id, 100 + i, 101 + i, 991000 + i]);
            }
            const manyParts = await visibilityMod.vodIdsFor(manyRow.id);
            assert.strictEqual(manyParts.length, 51, 'the stream has 51 parts');
            assert.strictEqual(await visibilityMod.noteVodVisibility(manyRow.id, 'public'), 'public');
            const manyAsks = [];
            mediaClient.getVod = async (id) => { manyAsks.push(Number(id)); return { visibility: Number(id) === manyParts[0] ? 'private' : 'public' }; };
            visibilityMod.forget(manyRow.id);
            assert.strictEqual(await read.episode(manyRow.id, { viewer: null }), null, '51 parts, part one private: no anonymous reader gets the episode');
            assert.strictEqual(manyAsks.length, 50, 'Media is asked about fifty parts');
            assert.ok(manyAsks.includes(manyParts[0]), 'part one among them');
            assert.strictEqual((await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = ?', [manyRow.id])).vod_audience, 'private', 'and what is kept follows part one');
            visibilityMod.forget(manyRow.id);
            assert.strictEqual(await visibilityMod.noteVodVisibility(manyRow.id, 'public'), 'public');
            const manyFresh = await visibilityMod.recheck(manyRow.id, { fresh: true });
            assert.strictEqual(manyFresh && manyFresh.audience, 'private', 'the fifty-first part unasked, part one Only me: Only me decides');
            assert.strictEqual(await read.episode(manyRow.id, { viewer: null, fresh: true }), null, 'nor on the fresh path');

            // Two public reads at once: both prove it (one re-check noting the same answer does not overtake the
            // other), so the announcement is not lost to a reader opening the episode at the same moment.
            assert.strictEqual(await visibilityMod.noteVodVisibility(partsRow.id, 'public'), 'public');
            let releasePair, pairAsked = 0, pairBoth;
            const pairAsking = new Promise((r) => { pairBoth = r; });
            const pairGate = new Promise((r) => { releasePair = r; });
            mediaClient.getVod = async () => { if (++pairAsked === 4) pairBoth(); await pairGate; return { visibility: 'public' }; };
            const pairOne = visibilityMod.recheck(partsRow.id, { fresh: true });
            const pairTwo = visibilityMod.recheck(partsRow.id, { fresh: true });
            await pairAsking;
            releasePair();
            const pair = await Promise.all([pairOne, pairTwo]);
            assert.deepStrictEqual(pair.map((h) => h && h.audience), ['public', 'public'], 'two overlapping public reads: both are proof');
            // But one whose answer differs from the write that overtook it still proves nothing.
            let releaseSplit, splitAsked = 0, splitBoth;
            const splitAsking = new Promise((r) => { splitBoth = r; });
            const splitGate = new Promise((r) => { releaseSplit = r; });
            mediaClient.getVod = async () => { const n = ++splitAsked; if (n === 4) splitBoth(); await splitGate; return { visibility: n <= 2 ? 'private' : 'public' }; };
            const splitOne = visibilityMod.recheck(partsRow.id, { fresh: true });
            const splitTwo = visibilityMod.recheck(partsRow.id, { fresh: true });
            await splitAsking;
            releaseSplit();
            const split = await Promise.all([splitOne, splitTwo]);
            assert.deepStrictEqual(split.map((h) => h && h.audience), ['private', null], 'an overlapping read that heard otherwise is overtaken');
            assert.strictEqual(await recorded(), 'private', 'and the stricter answer is kept');
        } finally { mediaClient.getVod = realGetVod; await db.run('DELETE FROM rundown_prefs WHERE user_id = ?', [epUser.id]); }

        // ── 8t. A Rundown page read while its words were withdrawn is never kept after the withdrawal, and no shared
        // cache may keep a Rundown page or twin at all ──
        {
            pages._clearCache();
            const raceApp = express();
            raceApp.use(pages.middleware);
            require('../server/agent-pages').mount(raceApp);
            raceApp.use((req, res) => res.status(404).end('fallback'));
            const raceServer = await new Promise((r) => { const sv = raceApp.listen(0, '127.0.0.1', () => r(sv)); });
            const raceGet = async (path, headers = {}) => {
                const r = await fetch(`http://127.0.0.1:${raceServer.address().port}${path}`, { headers });
                const html = await r.text();
                return { cache: r.headers.get('cache-control') || '', body: html, description: (/<meta\s+name="description"\s+content="([^"]*)"/.exec(html) || [])[1] || '' };
            };
            const realTopicRead = read.topic;
            try {
                const raced = await topic('seo-render-race');
                assert.deepStrictEqual(await desk.refreshTopic(raced), { called: true });
                const words = '2 takes on seo render race.';
                // The render reads the page, then staff hide a take (the kept pages dropped) before the render is kept.
                read.topic = async function (...args) {
                    read.topic = realTopicRead;
                    const before = await realTopicRead.apply(this, args);
                    await read.hide('segment', (await takeIds(raced))[0]);
                    return before;
                };
                const during = await raceGet('/rundown/t/seo-render-race');
                assert.ok(!during.description.includes(words), 'the raced render is read again: the withdrawn words are not sent');
                const after = await raceGet('/rundown/t/seo-render-race');
                assert.ok(!after.description.includes(words), 'nor kept and served to the next reader');
                // Shared caches: never public.
                const shown = await topic('seo-shared-cache');
                assert.deepStrictEqual(await desk.refreshTopic(shown), { called: true });
                const html = await raceGet('/rundown/t/seo-shared-cache');
                assert.ok(html.description.includes('2 takes on seo shared cache.'), 'the page is rendered with its summary');
                assert.match(html.cache, /^private, max-age=\d+, must-revalidate$/, `a Rundown page is kept by no shared cache (${html.cache})`);
                const twin = await raceGet('/rundown/t/seo-shared-cache.md');
                assert.ok(twin.body.includes('seo shared cache — The Rundown'), 'the topic\'s Markdown twin is served');
                assert.ok(!/\bpublic\b/.test(twin.cache) && /\bprivate\b/.test(twin.cache), `nor its Markdown twin (${twin.cache})`);
                assert.strictEqual((await raceGet('/rundown.md')).cache, 'no-store', 'the first page\'s twin is still never kept');
            } finally { read.topic = realTopicRead; raceServer.close(); pages._clearCache(); }
        }

        // ── 8u. Coverage an earlier release saved before it knew the rewrite failed is never trusted: a page written
        // from a take that rewrite skipped goes down when that take turns private (migration 0077) ──
        {
            const legacyCover = await topic('legacy-coverage');
            const [olderTake, newerTake] = await takeIds(legacyCover);
            await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [otherStream, olderTake]);
            await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(otherStream)]);
            await db.run('DELETE FROM rundown_visibility WHERE stream_id = ?', [otherStream]);
            // As the merge base left it: the page was written from the older take; a later rewrite that failed sent
            // the newer one (saved as included) and skipped the older one (saved as not included).
            await db.run("UPDATE rundown_topics SET headline = 'Older', summary = 'Legacy words from the older take.', summary_takes = 1 WHERE id = ?", [legacyCover]);
            await db.run('DELETE FROM rundown_topic_summary_takes WHERE topic_id = ?', [legacyCover]);
            await db.run('INSERT INTO rundown_topic_summary_takes (topic_id, take_id, included) VALUES (?, ?, false), (?, ?, true)', [legacyCover, olderTake, legacyCover, newerTake]);
            const migration = require('fs').readFileSync(require('path').join(__dirname, '..', 'migrations', '0077_rundown_topic_coverage_unknown.sql'), 'utf8');
            assert.match(migration, /^-- phase: migrate\n/, 'a migrate-phase migration');
            await db.run(migration.split('\n').filter((l) => !l.startsWith('--')).join('\n'));
            await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(otherStream)]);
            assert.strictEqual((await page(legacyCover)).summary, 'Legacy words from the older take.', 'the old page is still in the table');
            assert.strictEqual((await read.topic('legacy-coverage')).topic.summary, null, 'and not shown: the take it may have been written from is private');
            assert.ok(!(await desk.staleTopics(500)).some((t) => Number(t.id) === legacyCover), 'its takes stay handled: the topic is not due again for them');
            // The next page the desk writes records its takes with it, and is shown from them.
            await db.run('DELETE FROM rundown_topic_summary_takes WHERE topic_id = ?', [legacyCover]);
            assert.deepStrictEqual(await desk.refreshTopic(legacyCover), { called: true });
            assert.strictEqual((await read.topic('legacy-coverage')).topic.summary, '1 takes on legacy coverage.', 'a page written since, from the public take, is shown');
            await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(otherStream)]);
        }

        // ── 8v. A topic whose page is not shown is never left out of a search by the words of that page either ──
        {
            const negated = await topic('search-negated');
            await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [otherStream, (await takeIds(negated))[1]]);
            aiService.structured = async (workflow) => (workflow === 'live.rundown.topic' ? { headline: 'Quokkaword news', summary: 'Quokkaword habits explained by two streamers.' } : null);
            try { assert.deepStrictEqual(await desk.refreshTopic(negated), { called: true }); } finally { aiService.structured = realStructured; }
            const foundNeg = async (q) => (await browse.browse({ q, show: 'topics' })).topics.some((t) => t.slug === 'search-negated');
            assert.ok(!await foundNeg('negated -quokkaword'), 'while its page is shown, a word of the page can be left out');
            await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(otherStream)]);
            assert.strictEqual((await read.topic('search-negated')).topic.summary, null, 'the page is not shown');
            assert.ok(await foundNeg('negated -quokkaword'), 'once it is not, the page\'s words leave nothing out: the visible name still matches');
            assert.ok(!await foundNeg('quokkaword'), 'nor find it');
            await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(otherStream)]);
        }

        // ── 8w. An episode whose share registration failed has its streamer's default audience, never Everyone: a fresh
        // "Only me" take is not written into a topic page, nor shown on one, nor listed, nor on the day page ──
        {
            await db.createUser({ username: 'defaultonly', email: 'defaultonly@example.test', password_hash: 'x', display_name: 'defaultonly', stream_key: 'defaultonly'.padEnd(32, '0') });
            const quiet = await db.get('SELECT id FROM users WHERE username = ?', ['defaultonly']);
            const quietStream = Number((await db.createStream({ user_id: quiet.id, title: 'Default only', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
            const shareRow = async () => await db.get("SELECT audience FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(quietStream)]);
            assert.strictEqual(await desk.ensureShare(quietStream, quiet.id), false, 'the registration fails (no Network subject)');
            assert.strictEqual(await shareRow(), undefined, 'and leaves no share row');
            const quietTopic = await topic('default-only-me');
            const theirs = (await takeIds(quietTopic))[1];
            await db.run('UPDATE rundown_segments SET stream_id = ?, user_id = ? WHERE id = ?', [quietStream, quiet.id, theirs]);
            // The streamer chose nothing: Everyone, as before.
            assert.deepStrictEqual(await desk.refreshTopic(quietTopic), { called: true });
            assert.strictEqual((await read.topic('default-only-me')).topic.summary, '2 takes on default only me.', 'no default chosen: the page is written from both and shown');
            const setQuietDefault = async (audience) => db.run(`INSERT INTO rundown_prefs (user_id, default_audience, updated_at) VALUES (?, ?, ov_now())
                ON CONFLICT (user_id) DO UPDATE SET default_audience = excluded.default_audience`, [quiet.id, audience]);
            try {
                // A page rendered for anonymous readers while the default was Everyone is kept five minutes: the
                // streamer's change of default (with no share row, it is the episode's audience) drops it.
                pages._clearCache();
                const defaultApp = express();
                defaultApp.use(pages.middleware);
                defaultApp.use((req, res) => res.status(404).end('fallback'));
                const defaultServer = await new Promise((r) => { const sv = defaultApp.listen(0, '127.0.0.1', () => r(sv)); });
                const defaultGet = async () => {
                    const html = await (await fetch(`http://127.0.0.1:${defaultServer.address().port}/rundown/t/default-only-me`)).text();
                    return (/<meta\s+name="description"\s+content="([^"]*)"/.exec(html) || [])[1] || '';
                };
                try {
                    assert.ok((await defaultGet()).includes('2 takes on default only me.'), 'the page is rendered with the summary and kept');
                    await require('../server/rundown/settings').setDefaultAudience(quiet.id, 'private');
                    assert.ok(!(await defaultGet()).includes('2 takes on default only me.'), 'the default made Only me: the kept page is not served again');
                } finally { defaultServer.close(); pages._clearCache(); }
                await setQuietDefault('private');
                const anon = await read.topic('default-only-me');
                assert.strictEqual(anon.topic.summary, null, 'Only me by default: the page written from that take is not shown');
                assert.ok(!anon.takes.some((t) => t.id === theirs), 'nor the take listed');
                assert.ok((await read.topic('default-only-me', { viewer: { userId: quiet.id, key: 'k' } })).takes.some((t) => t.id === theirs), 'its streamer still sees it');
                assert.strictEqual((await read.audiencesFor([quietStream])).get(quietStream).chip, 'Only me', 'with the Only me chip');
                const rundownDay = require('../server/rundown/day');
                await db.run("UPDATE rundown_segments SET said_at = '2026-12-19 10:02:00' WHERE id = ?", [theirs]);   // a day of its own
                assert.ok(!(await rundownDay.dayData('2026-12-19')).all.some((t) => t.id === theirs), 'nor on the day page');
                assert.ok((await rundownDay.dayData('2026-12-19', { viewer: { userId: quiet.id } })).all.some((t) => t.id === theirs), 'where its streamer still sees it');
                const sentFrom = runPosts().length;
                assert.deepStrictEqual(await desk.refreshTopic(quietTopic), { called: true });
                assert.ok(runPosts().length > sentFrom, 'the page is written again');
                assert.ok(runPosts().slice(sentFrom).every((x) => !JSON.stringify(x.body.input).includes('default only me (2)')), 'never from the Only me take');
                assert.strictEqual((await read.topic('default-only-me')).topic.summary, '1 takes on default only me.', 'only from the public one');
                // Its episode page: not served to anyone else, and the streamer's own visit registers it as it is.
                await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, 'Default only', '2026-12-21 10:00:00', 'live')", [quietStream, quiet.id]);
                assert.strictEqual(await read.episode(quietStream), null, 'its episode page is not served to an anonymous reader');
                assert.ok(await read.episode(quietStream, { viewer: { userId: quiet.id, key: 'k', subject: 'usr_01HQZX9K3M5N7P8R9T0V1W2XQ1' } }), 'its streamer reads it');
                assert.strictEqual((await shareRow()).audience, 'private', 'and their visit registers it Only me, not Everyone');
            } finally { await db.run('DELETE FROM rundown_prefs WHERE user_id = ?', [quiet.id]); }
        }

        // ── 8x. Media's vod.ready seeds a private recording inside its delivery's transaction: a Rundown page rendered
        // after the drop but before the commit reads the take as public. It is dropped again once committed ──
        {
            pages._clearCache();
            const seedApp = express();
            seedApp.use(pages.middleware);
            seedApp.use((req, res) => res.status(404).end('fallback'));
            const seedServer = await new Promise((r) => { const sv = seedApp.listen(0, '127.0.0.1', () => r(sv)); });
            const seedGet = async (path) => {
                const html = await (await fetch(`http://127.0.0.1:${seedServer.address().port}${path}`)).text();
                return (/<meta\s+name="description"\s+content="([^"]*)"/.exec(html) || [])[1] || '';
            };
            const realTopicRead = read.topic;
            const realInvalidate = pages.invalidateRundown;
            try {
                const seededStream = Number((await db.createStream({ user_id: user.id, title: 'Seeded private', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
                const seededTopic = await topic('seeded-private');
                await db.run('UPDATE rundown_segments SET stream_id = ? WHERE id = ?', [seededStream, (await takeIds(seededTopic))[1]]);
                assert.deepStrictEqual(await desk.refreshTopic(seededTopic), { called: true });
                const words = '2 takes on seeded private.';
                assert.ok((await seedGet('/rundown/t/seeded-private')).includes(words), 'the page is public before the event');
                pages._clearCache();
                // What a reader outside the transaction still sees: the take public (the seed is not committed).
                const stale = await realTopicRead('seeded-private');
                let render = null, entered = null;
                pages.invalidateRundown = function (...args) {
                    const out = realInvalidate.apply(this, args);
                    if (!render && db.getDb().inTransaction()) {
                        // A render that starts after this drop and before the commit, reading the uncommitted state.
                        entered = new Promise((resolve) => {
                            read.topic = async () => { read.topic = realTopicRead; resolve(); return JSON.parse(JSON.stringify(stale)); };
                        });
                        render = seedGet('/rundown/t/seeded-private');
                    }
                    return out;
                };
                // The delivery's next read (still inside its transaction) waits until that render has read the page.
                const realDbGet = db.get;
                db.get = async (sql, params) => {
                    if (entered && /SELECT managed_stream_id FROM streams WHERE id = \?/.test(sql)) { const e = entered; entered = null; await e; }
                    return await realDbGet(sql, params);
                };
                const outcomes = require('../server/media-proxy/outcomes');
                let heard;
                try {
                    heard = await outcomes.handle({ event: 'vod.ready', eventId: 'evt_01HQZX9K3M5N7P8R9T0V1W2XS1',
                        data: { id: 990100, stream_id: seededStream, visibility: 'private' } });
                } finally { db.get = realDbGet; pages.invalidateRundown = realInvalidate; }
                assert.strictEqual(heard.applied, true);
                assert.ok(render, 'a render ran during the delivery');
                assert.strictEqual(entered, null, 'and read the page before the delivery committed');
                assert.ok((await render).includes(words), 'that render read the take as public');
                assert.strictEqual((await db.get('SELECT vod_audience FROM rundown_visibility WHERE stream_id = ?', [seededStream])).vod_audience, 'private');
                assert.ok(!(await seedGet('/rundown/t/seeded-private')).includes(words), 'once committed, its kept copy is not served to the next reader');
            } finally { read.topic = realTopicRead; pages.invalidateRundown = realInvalidate; seedServer.close(); pages._clearCache(); }
        }
        process.env.RUNDOWN_TOPIC_BATCH = 'on';

        // ── 9. A run AI no longer knows (404 run.not_found) falls back at once; any other 404 or no answer waits ──
        restart();
        const nf = await topic('gone-at-ai');
        await desk.refreshTopic(nf);
        row = await job(nf);
        runs.delete(row.run_id);
        notFoundCode = 'not_found';   // a 404 that is not AI's own word on the run (a proxy): not trusted, it waits
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, episodes: 0, calls: 0 });
        assert.strictEqual((await job(nf)).status, 'pending');
        notFoundCode = 'run.not_found';
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, episodes: 0, calls: 1 }, 'inside its deadline, it falls back now');
        assert.strictEqual((await page(nf)).headline, 'Page for gone at ai');

        // ── 10. A finished row goes with its topic ──
        assert.ok(await job(queued), 'the finished row is kept while its topic is');
        for (const id of await takeIds(queued)) await del.deleteTake(id, { id: user.id });
        assert.strictEqual(await db.get('SELECT 1 FROM rundown_topics WHERE id = ?', [queued]), undefined, 'the topic left with nothing is removed');
        await desk.collectBatches(4);
        assert.strictEqual(await job(queued), undefined, 'its row is purged');
    } finally {
        delete process.env.RUNDOWN_TOPIC_BATCH;
        network.close();
        ai.close();
    }
    console.log('rundown-topic-batch: off by default, queued with its run id kept, collected once after a restart, one fallback on expiry or deadline (metered once across a restart), refused batch runs at once, deletes cancel kept work, a run AI no longer knows falls back at once, finished rows keep no input: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
