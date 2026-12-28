'use strict';
// #1655 review (12-25): a live streamer clicking Preview got HTTP 500. preview() named `tailCarries`, a variable of
// _tick's own scope, so it threw a ReferenceError before the director was asked. Through the real signed-in route
// (POST /api/ai-viewers/preview, server/ai/viewers/routes.js) on the real test database:
//   - a live streamer with no running worker (the temporary-worker path) gets 200 and the director is asked once,
//     with the senses the stable prefix and the tail say they carry (the tail's own, 'hear' and 'see' when it says none)
//   - a streamer whose worker runs gets the same
//   - a streamer who is not live gets 400 with the plain "Go live first" answer, and nobody signed in gets 401;
//     neither reaches the director
//   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-preview-route.test.js
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    for (const [id, name] of [[971, 'previewlive'], [972, 'previewidle']]) {
        await raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(id, name, name, name.padEnd(32, 'k'));
        await db.ensureChannel(id);
        await db.upsertChannelAiConfig(id, { enabled: 1, use_shared_key: 1, daily_budget_cents: 20 });
    }
    const U = 971;
    const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const S = (await db.run('INSERT INTO streams (user_id, is_live, title, started_at) VALUES (?, 1, ?, ?) RETURNING id',
        [U, 'previewing the viewers', nowIso])).lastInsertRowid;

    // Collaborators that leave the process (Chat, OpenVibe.AI): answered here; the director records what it is asked.
    const chatReads = require('../server/chat/chat-reads');
    Object.assign(chatReads, { channelMessagesPeek: () => [], channelMaxIdPeek: () => 0, channelMaxId: async () => 0, firstChatPeek: () => false });
    const insight = require('../server/chat/insight-client');
    Object.assign(insight, { peekGlobal: () => null, peekUser: () => null, peekAnon: () => null, peekRelay: () => null });
    const chatClient = require('../server/chat/chat-client');
    chatClient.readViewerStyleMessages = async () => ({ ok: true, messages: [] });
    const plans = [];
    Object.assign(require('../server/ai/viewers/director'), {
        plan: async (o) => { plans.push(o); return { plan: { lines: [] }, usage: null, cost: 0, model: 'test-model' }; },
    });
    const ai = require('../server/ai/ai-analysis');
    ai.streamMemoryEnabled = async () => false;
    ai.transcriptionEnabled = async () => false;

    const context = require('../server/ai/context');
    // The director's own tail (Live#1568: context.viewerPlanTail; the old text tail no longer feeds the director).
    const realTail = context.viewerPlanTail;
    let tailCarries;
    context.viewerPlanTail = async (...a) => {
        const t = await realTail(...a);
        return tailCarries === undefined ? t : { ...t, carries: tailCarries };
    };

    const engine = require('../server/ai/viewers/engine');

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => (u ? next() : res.status(401).json({ error: 'Authentication required' }))).catch(next); };
    auth.optionalAuth = (req, res, next) => { signIn(req).then(() => next()).catch(next); };

    const express = require('express');
    const http = require('http');
    const app = express();
    app.use(express.json());
    app.use('/api/ai-viewers', require('../server/ai/viewers/routes'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const preview = (user) => new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path: '/api/ai-viewers/preview', method: 'POST',
            headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        req.end('{}');
    });

    try {
        // ── Live, no running worker: the temporary worker ──
        assert.ok(!engine.workerForUser(U), 'no worker runs for the streamer');
        for (const [carries, want] of [[undefined, null], [['hear'], ['hear']], [[], []], [null, ['hear', 'see']]]) {
            tailCarries = carries; plans.length = 0;
            const res = await preview(U);
            assert.strictEqual(res.status, 200, `Preview answers 200 (got ${res.status} ${JSON.stringify(res.json)})`);
            assert.strictEqual(plans.length, 1, 'the director is asked once');
            assert.strictEqual(res.json.model, 'test-model', 'the director\'s answer is returned');
            assert.ok(typeof res.json.volatile_preview === 'string' && typeof res.json.stable_preview === 'string');
            const sent = plans[0].carries;
            assert.ok(Array.isArray(sent), 'the director is told what the prompt carries');
            if (want) for (const k of want) assert.ok(sent.includes(k), `the tail's '${k}' is carried`);
            if (carries === null) assert.ok(sent.includes('hear') && sent.includes('see'), 'a tail that says nothing counts as both');
            assert.strictEqual(new Set(sent).size, sent.length, 'each sense once');
        }
        tailCarries = undefined;

        // ── Live, the worker runs ──
        const settingsMod = require('../server/ai/viewers/settings');
        const cfg = await db.getChannelAiConfig(U);
        const w = { streamId: S, userId: U, stream: await db.getStreamById(S), cfg, settings: await settingsMod.getSettings(U, cfg),
            // Its roster (a worker with every bot muted or none has nothing to preview: Live#1568 answers that first).
            bots: await require('../server/ai/viewers/roster').ensureRoster(U, 3), intents: [], lastChatId: 0, scheduler: { botShare: () => 0, pending: () => 0 } };
        engine.workers.set(S, w);
        try {
            tailCarries = null; plans.length = 0;
            const res = await preview(U);
            assert.strictEqual(res.status, 200, `Preview with a running worker answers 200 (got ${res.status})`);
            assert.strictEqual(plans.length, 1);
            assert.ok(plans[0].carries.includes('hear') && plans[0].carries.includes('see'));
        } finally { engine.workers.delete(S); tailCarries = undefined; }

        // ── Not live / not signed in: never the director ──
        plans.length = 0;
        const idle = await preview(972);
        assert.strictEqual(idle.status, 400);
        assert.match(idle.json.error, /Go live first/);
        const anon = await preview(null);
        assert.strictEqual(anon.status, 401);
        assert.strictEqual(plans.length, 0, 'neither reaches the director');
    } finally {
        context.viewerPlanTail = realTail;
        server.close();
    }
    console.log('ai-viewers-preview-route: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
