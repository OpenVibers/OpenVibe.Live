'use strict';
// Batch against ordinary before any saving is claimed (plan 237): every metered run keeps the tier OpenVibe.AI says it
// really ran on (ai_usage.service_tier), on the Rundown's batch path, its ordinary path and llm.complete, against a
// stub Network and a stub AI over HTTP. A batch AI ran ordinary counts as ordinary; a run that names no tier, a row
// from before this release, a junk tier and a streamer's own key are never counted. The comparison
// (server/ai/batch-savings.js) is per kind and model, by cost per million tokens, gives no saving below MIN_RUNS on
// either side, and a failed read throws instead of answering "no saving".
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');
const fs = require('fs');
const path = require('path');

// The migration that adds ai_usage.service_tier has a number no other migration has (main took 0077 and then 0085 to 0090 meanwhile;
// openvibe-sdk's migrator refuses a duplicate at startup), and it only adds the column.
{
    const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => /^\d{4}_.+\.sql$/.test(f));
    const tier = files.filter((f) => /ADD COLUMN IF NOT EXISTS service_tier\b/.test(fs.readFileSync(path.join(__dirname, '..', 'migrations', f), 'utf8')));
    assert.deepStrictEqual(tier, ['0091_ai_usage_service_tier.sql'], 'one migration adds service_tier, numbered after main\'s');
    assert.deepStrictEqual(files.filter((f) => f.slice(0, 4) === tier[0].slice(0, 4)), tier, 'no other migration shares its number');
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'migrations', tier[0]), 'utf8'), /^-- phase: expand\n/, 'an expand migration');
}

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

// The AI stub: a batch run queues; an ordinary run answers at once with whatever tier the test says (undefined: none).
const runs = new Map();
let created = 0;
let ordinaryTier = 'standard';
const ai = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const reply = (status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
        if (req.method === 'GET') {
            const r = runs.get(decodeURIComponent(req.url.split('/').pop()));
            return r ? reply(200, { run: r }) : reply(404, { code: 'run.not_found' });
        }
        const body = JSON.parse(raw);
        const batch = body.options && body.options.latency === 'batch';
        created++;
        const id = `run_${String(created).padStart(26, '0')}`;
        const output = body.workflow === 'live.rundown.topic' ? { headline: `Page for ${body.input.topic}`, summary: `${body.input.takes.length} takes.` } : { text: 'ok' };
        const r = batch
            ? { id, status: 'queued', synthetic: false, workflow: { key: body.workflow, version: 1 }, output: null }
            : { id, status: 'succeeded', synthetic: false, workflow: { key: body.workflow, version: 1 }, output, provenance: { model: 'm-live' }, usage: { tokens_in: 800, tokens_out: 200, cost_usd: 0.002 }, ...(ordinaryTier === undefined ? {} : { service_tier: ordinaryTier }) };
        runs.set(id, r);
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
    const llm = require('../server/ai/llm');   // installs the ai_usage recorder
    const desk = require('../server/rundown/desk');
    const savings = require('../server/ai/batch-savings');

    await db.createUser({ username: 'tiergoose', email: 'tiergoose@example.test', password_hash: 'x', display_name: 'tiergoose', stream_key: 'tiergoose'.padEnd(32, '0') });
    const user = await db.get('SELECT id FROM users WHERE username = ?', ['tiergoose']);
    await db.ensureChannel(user.id);
    const streamId = Number((await db.createStream({ user_id: user.id, title: 'Tier stream', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
    const topic = async (slug) => {
        const id = Number((await db.run(`INSERT INTO rundown_topics (slug, title, takes, streamers, summary_takes, summary_at, first_seen_at, last_seen_at)
            VALUES (?, ?, 2, 1, 0, NULL, '2026-12-20 00:00:00', '2026-12-21 11:00:00') RETURNING id`, [slug, slug.replace(/-/g, ' ')])).lastInsertRowid);
        for (let i = 1; i <= 2; i++) {
            await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 4, '[]', NULL, ?, 'live')`, [streamId, user.id, id, i * 10, i * 10 + 5, `${slug} ${i}`, `They talked about ${slug} (${i}).`, `2026-12-21 10:0${i}:00`]);
        }
        return id;
    };
    const tiers = async (kind) => (await db.all('SELECT service_tier FROM ai_usage WHERE kind = ? ORDER BY id', [kind])).map((r) => r.service_tier);
    const queuedRun = async (id) => runs.get((await db.get("SELECT run_id FROM rundown_ai_jobs WHERE kind = 'topic' AND item_id = ?", [id])).run_id);

    try {
        // ── 1. The ordinary path keeps the tier the run reports ──
        assert.deepStrictEqual(await desk.refreshTopic(await topic('ordinary-one')), { called: true });
        assert.deepStrictEqual(await tiers('rundown_topic'), ['standard']);

        // ── 2. The batch path: an answer from the provider's batch API is metered as 'batch' ──
        process.env.RUNDOWN_TOPIC_BATCH = 'on';
        const queued = await topic('batch-one');
        assert.deepStrictEqual(await desk.refreshTopic(queued), { called: true, pending: true });
        Object.assign(await queuedRun(queued), { status: 'succeeded', output: { headline: 'Batch one', summary: 'Two takes.' }, provenance: { model: 'm-live' }, usage: { tokens_in: 800, tokens_out: 200, cost_usd: 0.001 }, service_tier: 'batch' });
        assert.deepStrictEqual(await desk.collectBatches(4), { topics: 1, episodes: 0, calls: 0 });
        assert.deepStrictEqual(await tiers('rundown_topic'), ['standard', 'batch']);

        // ── 3. Asked for batch, but AI ran it ordinary (re-routed): what was asked decides nothing ──
        const rerouted = await topic('batch-rerouted');
        await desk.refreshTopic(rerouted);
        Object.assign(await queuedRun(rerouted), { status: 'succeeded', output: { headline: 'Rerouted', summary: 'Two takes.' }, provenance: { model: 'm-live' }, usage: { tokens_in: 800, tokens_out: 200, cost_usd: 0.002 }, latency_class: 'background', service_tier: 'standard' });
        await desk.collectBatches(4);
        assert.deepStrictEqual(await tiers('rundown_topic'), ['standard', 'batch', 'standard']);
        delete process.env.RUNDOWN_TOPIC_BATCH;

        // ── 4. An AI that names no tier, or a junk one: NULL, never guessed ──
        ordinaryTier = undefined;
        await desk.refreshTopic(await topic('no-tier'));
        ordinaryTier = '<b>batch</b>';
        await desk.refreshTopic(await topic('junk-tier'));
        assert.deepStrictEqual(await tiers('rundown_topic'), ['standard', 'batch', 'standard', null, null]);

        // ── 5. The twin path: llm.complete meters the tier too ──
        ordinaryTier = 'flex';
        await db.setSetting('ai_enabled', 'true');
        const done = await llm.complete({ role: 'chat', kind: 'tier_probe', user: 'hello', maxTokens: 10 });
        assert.ok(done, 'llm.complete answered');
        assert.deepStrictEqual(await tiers('tier_probe'), ['flex']);

        // ── 6. Too few runs: the numbers are shown, no saving is claimed ──
        let report = await savings.compare(30);
        let topicRow = report.workflows.find((w) => w.kind === 'rundown_topic' && w.model === 'm-live');
        assert.ok(topicRow, 'a kind with a batch run is compared');
        assert.deepStrictEqual(topicRow.tiers.map((t) => [t.tier, t.runs]), [['batch', 1], ['not reported', 2], ['standard', 2]]);
        assert.strictEqual(topicRow.tiers.find((t) => t.tier === 'batch').cost_per_mtok, 1);
        assert.strictEqual(topicRow.tiers.find((t) => t.tier === 'standard').cost_per_mtok, 2);
        assert.deepStrictEqual(topicRow.batch_vs_standard, { saving_share: null, why: 'fewer than 5 completed batch runs with tokens of this model' });
        assert.ok(!report.workflows.some((w) => w.kind === 'tier_probe'), 'a kind with no batch run is not compared');

        // ── 7. Enough runs: the saving per million tokens, same model only ──
        const meter = (o) => db.recordAiUsage({ kind: 'rundown_episode', source: 'rundown', role: 'chat', provider: 'openvibe-ai', ...o });
        for (let i = 0; i < 5; i++) {
            await meter({ model: 'm1', service_tier: 'standard', input_tokens: 1000, output_tokens: 0, cost_usd: 0.004 });
            await meter({ model: 'm1', service_tier: 'batch', input_tokens: 4000, output_tokens: 0, cost_usd: 0.004 });   // longer, same per-token price/4
        }
        // A cheaper model on batch is its own row, never a batch saving of m1.
        for (let i = 0; i < 5; i++) await meter({ model: 'm-cheap', service_tier: 'batch', input_tokens: 1000, output_tokens: 0, cost_usd: 0.00001 });
        // Rows born before this release (no tier) and a streamer's own key are not counted.
        for (let i = 0; i < 5; i++) await db.run("INSERT INTO ai_usage (kind, model, input_tokens, output_tokens, cost_usd, provider) VALUES ('rundown_episode', 'm1', 1000, 0, 0.000001, 'openvibe-ai')");
        for (let i = 0; i < 5; i++) await meter({ model: 'm1', service_tier: 'batch', provider: 'byo', input_tokens: 1000, output_tokens: 0, cost_usd: 0 });
        report = await savings.compare(30);
        const m1 = report.workflows.find((w) => w.kind === 'rundown_episode' && w.model === 'm1');
        assert.deepStrictEqual(m1.tiers.map((t) => [t.tier, t.runs, t.cost_per_mtok]), [['batch', 5, 1], ['not reported', 5, 0.001], ['standard', 5, 4]]);
        const sure = 'the least saving whatever the input and output prices, batch against ordinary, same model';
        assert.strictEqual(m1.batch_vs_standard.saving_share, 0.75);
        assert.strictEqual(m1.tiers.find((t) => t.tier === 'batch').cost_per_run, 0.004, 'cost per run is shown too (byo left out)');
        const cheap = report.workflows.find((w) => w.kind === 'rundown_episode' && w.model === 'm-cheap');
        assert.deepStrictEqual(cheap.batch_vs_standard, { saving_share: null, why: 'fewer than 5 completed ordinary runs with tokens of this model' });
        assert.strictEqual(report.min_runs, 5);
        assert.strictEqual(report.days, 30);

        // ── 8. Same price on both sides ($1/M in, $5/M out), the batch runs only read longer inputs: they cost less per
        // token (1.4 against 3 per million) but saved nothing, so no saving is claimed. With half the price on the
        // same longer inputs, the saving given is never more than the real half; with the same mix it is exact. ──
        const mix = (model, tier, input, output, cost) => meter({ kind: 'rundown_mix', model, service_tier: tier, input_tokens: input, output_tokens: output, cost_usd: cost });
        for (let i = 0; i < 5; i++) {
            await mix('same-price', 'standard', 1000, 1000, 0.006);
            await mix('same-price', 'batch', 9000, 1000, 0.014);
            await mix('half-price', 'standard', 1000, 1000, 0.006);
            await mix('half-price', 'batch', 9000, 1000, 0.007);
            await mix('same-mix', 'standard', 1000, 1000, 0.006);
            await mix('same-mix', 'batch', 3000, 3000, 0.009);
        }
        report = await savings.compare(30);
        const mixed = (model) => report.workflows.find((w) => w.kind === 'rundown_mix' && w.model === model);
        assert.strictEqual(mixed('same-price').tiers.find((t) => t.tier === 'batch').cost_per_mtok, 1.4, 'cheaper per token');
        assert.strictEqual(mixed('same-price').tiers.find((t) => t.tier === 'standard').cost_per_mtok, 3);
        assert.ok(mixed('same-price').batch_vs_standard.saving_share <= 0, `no saving at the same price, got ${mixed('same-price').batch_vs_standard.saving_share}`);
        const half = mixed('half-price').batch_vs_standard.saving_share;
        assert.ok(half != null && half <= 0.5, `never more than the real half, got ${half}`);
        assert.deepStrictEqual(mixed('same-mix').batch_vs_standard, { saving_share: 0.5, why: sure });
        assert.strictEqual(m1.batch_vs_standard.why, sure);

        // ── 9. Main's rows that are no completed run: a ceiling still held (migration 0086, cost_usd = the ceiling) is
        // left out; once settled it is a run like any other. A paid failure (ai-service.meter, m.paidFailures) is
        // metered with its cost but no tier, so it counts as neither side. ──
        const aiService = require('../server/ai/ai-service');
        const held = await db.holdAiUsage({ kind: 'rundown_mix', source: 'rundown', role: 'chat', provider: 'openvibe-ai', run_key: 'live.test.held', cost_ceiling_usd: 5 });
        report = await savings.compare(30);
        assert.ok(!mixed('same-price').tiers.some((t) => t.tier === 'not reported') && !report.workflows.some((w) => w.kind === 'rundown_mix' && w.model === null),
            'a held ceiling is no completed run and no cost');
        assert.strictEqual(await db.settleAiUsageHold(held, { cost_usd: 0.001, model: 'same-price', input_tokens: 10, output_tokens: 10 }), true);
        report = await savings.compare(30);
        assert.deepStrictEqual(mixed('same-price').tiers.find((t) => t.tier === 'not reported'), { tier: 'not reported', runs: 1, token_runs: 1, cost_usd: 0.001, input_tokens: 10, output_tokens: 10, cost_per_run: 0.001, cost_per_mtok: 50 },
            'a settled hold is shown with its known cost');
        const failed = { id: 'run_failed_paid', status: 'failed', synthetic: false, workflow: { key: 'live.rundown.mix' }, provenance: { model: 'same-price' }, usage: { tokens_in: 1000, tokens_out: 1000, cost_usd: 0.9 }, service_tier: 'standard' };
        assert.strictEqual(await aiService.meter(failed, { kind: 'rundown_mix', role: 'chat', source: 'rundown', paidFailures: true }), true, 'the paid failure is metered');
        assert.deepStrictEqual(await db.get("SELECT cost_usd::float8 AS c, service_tier FROM ai_usage WHERE kind = 'rundown_mix' AND cost_usd > 0.5"), { c: 0.9, service_tier: null });
        report = await savings.compare(30);
        assert.strictEqual(mixed('same-price').tiers.find((t) => t.tier === 'standard').runs, 5, 'a paid failure is no completed ordinary run');
        assert.ok(mixed('same-price').batch_vs_standard.saving_share <= 0, 'and it inflates no saving');

        // ── 10. zero-token-rows-not-samples: a completed row with no tokens is shown in `runs` but is no sample for the
        // floor. One run with tokens and four with none on each side is one sample a side, so no saving is claimed. ──
        const zero = (tier, input, output, cost) => meter({ kind: 'rundown_zero', model: 'z1', service_tier: tier, input_tokens: input, output_tokens: output, cost_usd: cost });
        await zero('standard', 1000, 1000, 0.006);
        await zero('batch', 1000, 1000, 0.003);
        for (let i = 0; i < 4; i++) { await zero('standard', 0, 0, 0); await zero('batch', 0, 0, 0); }
        report = await savings.compare(30);
        const z1 = report.workflows.find((w) => w.kind === 'rundown_zero' && w.model === 'z1');
        assert.deepStrictEqual(z1.tiers.map((t) => [t.tier, t.runs, t.token_runs]), [['batch', 5, 1], ['standard', 5, 1]]);
        assert.deepStrictEqual(z1.batch_vs_standard, { saving_share: null, why: 'fewer than 5 completed batch runs with tokens of this model' });
        // Four more batch runs with tokens: the ordinary side, still one sample, holds the verdict back.
        for (let i = 0; i < 4; i++) await zero('batch', 1000, 1000, 0.003);
        report = await savings.compare(30);
        assert.deepStrictEqual(report.workflows.find((w) => w.kind === 'rundown_zero').batch_vs_standard,
            { saving_share: null, why: 'fewer than 5 completed ordinary runs with tokens of this model' });
        // Four more ordinary runs with tokens: five a side, and the saving is the real half.
        for (let i = 0; i < 4; i++) await zero('standard', 1000, 1000, 0.006);
        report = await savings.compare(30);
        assert.deepStrictEqual(report.workflows.find((w) => w.kind === 'rundown_zero').batch_vs_standard, { saving_share: 0.5, why: sure });
        // A zero-token ordinary row that still cost something bought no tokens: it is shown in the ordinary cost but does
        // not make ordinary tokens dearer, so the saving stays the real half (counted, it would read 0.9).
        await zero('standard', 0, 0, 0.12);
        report = await savings.compare(30);
        const z2 = report.workflows.find((w) => w.kind === 'rundown_zero');
        assert.strictEqual(z2.tiers.find((t) => t.tier === 'standard').cost_usd, 0.15, 'the zero-token cost is still shown');
        assert.deepStrictEqual(z2.batch_vs_standard, { saving_share: 0.5, why: sure });
        // A zero-token batch row that cost something is a batch cost all the same: it lowers the saving.
        await zero('batch', 0, 0, 0.0075);
        report = await savings.compare(30);
        assert.deepStrictEqual(report.workflows.find((w) => w.kind === 'rundown_zero').batch_vs_standard, { saving_share: 0.25, why: sure });

        // ── 11. A failed read is an error, never "no saving" ──
        const all = db.all;
        db.all = async () => { throw new Error('connection reset'); };
        await assert.rejects(() => savings.compare(30), /connection reset/);
        db.all = all;
    } finally {
        delete process.env.RUNDOWN_TOPIC_BATCH;
        network.close();
        ai.close();
    }
    console.log('ai-batch-savings: the tier AI reports is metered on the batch, ordinary and llm.complete paths; asked-for batch, no tier, junk, old rows and byo are never counted as batch; the comparison is per kind and model with a 5-run floor of runs that carry tokens; a failed read throws: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
