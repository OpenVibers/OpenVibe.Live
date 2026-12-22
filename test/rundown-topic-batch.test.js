'use strict';
// The Rundown's topic pages in OpenVibe.AI's batch class (RUNDOWN_TOPIC_BATCH=on, off by default), against a stub
// Network and a stub AI service over HTTP: off, the page is one ordinary run as before; on, the run is queued with
// options { latency: 'batch', deadline_hours } and its id kept in rundown_ai_jobs, so a restart loses nothing; a later
// pass applies the answer once and meters the run's own cost; a batch that expires, or is unanswered past its deadline,
// falls back once to an ordinary run with its own idempotency key (a restart mid-fallback replays that run, never a
// second); a batch refused at the door is the ordinary run at once.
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
const answer = (body) => ({ headline: `Page for ${body.input.topic}`, summary: `${body.input.takes.length} takes on ${body.input.topic}.` });
const ai = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const reply = (status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
        if (req.method === 'GET') {
            const r = runs.get(decodeURIComponent(req.url.split('/').pop()));
            return r ? reply(200, { run: r }) : reply(404, { code: 'not_found' });
        }
        const body = JSON.parse(raw);
        posts.push({ url: req.url, body });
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

        // A restart while the fallback ran resumes it with the same key: AI replays the same run, none is created.
        await db.run("UPDATE rundown_ai_jobs SET status = 'fallback' WHERE kind = 'topic' AND item_id = ?", [expired]);
        const runsBefore = created;
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, calls: 1 });
        assert.strictEqual(posts[posts.length - 1].body.idempotency_key, `${row.run_key}:fallback`);
        assert.strictEqual(created, runsBefore, 'the interrupted fallback is the same run, not a second paid one');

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
    } finally {
        delete process.env.RUNDOWN_TOPIC_BATCH;
        network.close();
        ai.close();
    }
    console.log('rundown-topic-batch: off by default, queued with its run id kept, collected once after a restart, one fallback on expiry or deadline, refused batch runs at once: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
