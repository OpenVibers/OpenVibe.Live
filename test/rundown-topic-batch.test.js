'use strict';
// The Rundown's topic pages in OpenVibe.AI's batch class (RUNDOWN_TOPIC_BATCH=on, off by default), against a stub
// Network and a stub AI service over HTTP: off, the page is one ordinary run as before; on, the run is queued with
// options { latency: 'batch', deadline_hours } and its id kept in rundown_ai_jobs, so a restart loses nothing; a later
// pass applies the answer once and meters the run's own cost; a batch that expires, or is unanswered past its deadline,
// falls back once to an ordinary run with its own idempotency key (a restart mid-fallback replays that run, never a
// second, and metered once); a batch refused at the door is the ordinary run at once. Deleted is deleted: deleting a
// take, episode or VOD cancels its topics' kept work (input blanked, the run cancelled at AI, never applied nor sent
// again), and an answer written from a take gone since is dropped. A run AI no longer knows falls back at once; a
// finished row keeps no input, and goes with its topic.
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');

process.env.OV_OAUTH_CLIENT_ID = 'live';
process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
delete process.env.AI_SERVICE;
delete process.env.RUNDOWN_TOPIC_BATCH;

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
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 });
        assert.strictEqual(posts.length, before, 'no fallback while the batch is still inside its deadline');

        // ── 4. The batch answers: applied once, metered at the run's own (batch) cost ──
        Object.assign(runs.get(row.run_id), { status: 'succeeded', output: { headline: 'Autofill, again', summary: 'Two takes on autofill.' }, provenance: { model: 'm-batch' }, usage: { tokens_in: 100, tokens_out: 20, cost_usd: 0.001 } });
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, calls: 0 });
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
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 });
        assert.strictEqual((await page(queued)).headline, 'Edited since', 'a collected answer is never applied twice');
        assert.strictEqual(posts.length, before);

        // ── 5. The batch expires: one fallback, an ordinary run with its own key ──
        const expired = await topic('boxing-night');
        await desk.refreshTopic(expired);
        row = await job(expired);
        runs.get(row.run_id).status = 'expired';
        restart();
        before = posts.length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, calls: 1 });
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
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, calls: 1 });
        assert.strictEqual(posts[posts.length - 1].body.idempotency_key, `${row.run_key}:fallback`);
        assert.strictEqual(created, runsBefore, 'the interrupted fallback is the same run, not a second paid one');
        assert.strictEqual(await metered('m-ordinary') - meteredBefore, 1, 'the replayed run is metered once, not twice');
        assert.strictEqual((await page(crashed)).headline, 'Page for restart mid fallback');

        // ── 6. Unanswered past its deadline and the grace: the one fallback too ──
        const late = await topic('league-patch');
        await desk.refreshTopic(late);
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 }, 'inside the deadline it waits');
        await db.run("UPDATE rundown_ai_jobs SET deadline_at = ? WHERE kind = 'topic' AND item_id = ?", [Date.now() - 31 * 60 * 1000, late]);
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, calls: 1 });
        assert.strictEqual((await page(late)).headline, 'Page for league patch');
        assert.strictEqual((await job(late)).status, 'done');
        // No call left this tick: a due fallback waits for the next one.
        const capped = await topic('cap-waits');
        await desk.refreshTopic(capped);
        runs.get((await job(capped)).run_id).status = 'failed';
        assert.deepStrictEqual(await desk.collectBatches(0), { topics: 0, calls: 0 });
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
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, calls: 1 }, 'the capped fallback goes on the next tick');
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
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 });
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
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 });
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
        try { assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 1 }); } finally { onPost = null; }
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
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 });
        assert.strictEqual((await page(dc)).headline, null, 'never applied from a take that is gone');
        const dc2 = await topic('cascade-gone-fallback');
        await desk.refreshTopic(dc2);
        row = await job(dc2);
        runs.get(row.run_id).status = 'expired';
        await db.run('DELETE FROM rundown_segments WHERE id = ?', [(await takeIds(dc2))[0]]);
        runsBefore2 = runPosts().length;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 });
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
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 });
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
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 });
        assert.strictEqual(runPosts().length, runsBefore2, 'the fallback is not sent with an opted-out streamer\'s take');
        assert.strictEqual((await job(oo)).status, 'failed');
        assert.strictEqual((await page(oo)).headline, null);

        // ── 9. A run AI no longer knows (404 run.not_found) falls back at once; any other 404 or no answer waits ──
        restart();
        const nf = await topic('gone-at-ai');
        await desk.refreshTopic(nf);
        row = await job(nf);
        runs.delete(row.run_id);
        notFoundCode = 'not_found';   // a 404 that is not AI's own word on the run (a proxy): not trusted, it waits
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 0, calls: 0 });
        assert.strictEqual((await job(nf)).status, 'pending');
        notFoundCode = 'run.not_found';
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, calls: 1 }, 'inside its deadline, it falls back now');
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
