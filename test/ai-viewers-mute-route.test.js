'use strict';
// Mute and Unmute on one AI viewer (POST /api/ai-viewers/bots/:id/mute|unmute, server/ai/viewers/routes.js) answer
// once the change is saved, with the engine's words ("Muted <name>."), and a save that fails answers 500, not
// success. The admin Pause/Resume (POST /api/admin/ai/viewers/:userId/:action) answers with words too. On the real
// test database through the real signed-in routes:
//   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-mute-route.test.js
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const U = 981, OTHER = 982;
    for (const [id, name] of [[U, 'muteowner'], [OTHER, 'muteother']]) {
        await raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(id, name, name, name.padEnd(32, 'k'));
        await db.ensureChannel(id);
        await db.upsertChannelAiConfig(id, { enabled: 1, use_shared_key: 1, daily_budget_cents: 20 });
    }
    const botId = Number((await db.createChannelAiBot({ channel_user_id: U, username: 'pixelfox' })).id);
    await raw.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(OTHER);

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => (u ? next() : res.status(401).json({ error: 'Authentication required' }))).catch(next); };
    auth.optionalAuth = (req, res, next) => { signIn(req).then(() => next()).catch(next); };

    const settingsMod = require('../server/ai/viewers/settings');
    const muted = async () => ((await settingsMod.getSettings(U)).runtime || {}).muted || [];
    const realUpdate = settingsMod.updateSettings;
    let failSave = false;
    settingsMod.updateSettings = async (...a) => { if (failSave) throw new Error('the settings could not be saved'); return await realUpdate(...a); };

    let unhandled = 0;
    process.on('unhandledRejection', () => { unhandled++; });

    const express = require('express');
    const http = require('http');
    const app = express();
    app.use(express.json());
    app.use('/api/ai-viewers', require('../server/ai/viewers/routes'));
    const adminRouter = require('../server/admin/routes');
    app.use('/api/admin', (req, res, next) => { signIn(req).then(() => next()).catch(next); }, adminRouter);
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const post = (path, user) => new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path, method: 'POST',
            headers: { 'content-type': 'application/json', 'x-test-user': String(user) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        req.end('{}');
    });

    try {
        // ── Mute: the answer says what was done, and the mute is saved before the answer ──
        const m = await post(`/api/ai-viewers/bots/${botId}/mute`, U);
        assert.strictEqual(m.status, 200);
        assert.strictEqual(m.json.message, 'Muted pixelfox.', `Mute answers with words, not ${JSON.stringify(m.json.message)}`);
        assert.deepStrictEqual(await muted(), ['pixelfox'], 'the mute is saved when the answer arrives');

        // ── Unmute: the same ──
        const u = await post(`/api/ai-viewers/bots/${botId}/unmute`, U);
        assert.strictEqual(u.status, 200);
        assert.strictEqual(u.json.message, 'Unmuted pixelfox.');
        assert.deepStrictEqual(await muted(), [], 'the unmute is saved when the answer arrives');

        // ── A save that fails answers 500 and never says it worked ──
        failSave = true;
        const f = await post(`/api/ai-viewers/bots/${botId}/mute`, U);
        assert.strictEqual(f.status, 500, `a failed mute answers 500, not ${f.status}`);
        assert.notStrictEqual(f.json && f.json.ok, true, 'a failed mute is not reported as done');
        const g = await post(`/api/ai-viewers/bots/${botId}/unmute`, U);
        assert.strictEqual(g.status, 500, `a failed unmute answers 500, not ${g.status}`);
        failSave = false;
        assert.deepStrictEqual(await muted(), [], 'the failed mute changed nothing');

        // ── Someone else's viewer: 404 ──
        assert.strictEqual((await post(`/api/ai-viewers/bots/${botId}/mute`, OTHER)).status, 404);

        // ── The admin's Pause answers with the engine's words too ──
        const p = await post(`/api/admin/ai/viewers/${U}/pause`, OTHER);
        assert.strictEqual(p.status, 200, `the admin Pause: ${p.status} ${JSON.stringify(p.json)}`);
        assert.strictEqual(p.json.message, 'AI viewers paused.', `the admin Pause answers with words, not ${JSON.stringify(p.json.message)}`);
        const r = await post(`/api/admin/ai/viewers/${U}/resume`, OTHER);
        assert.strictEqual(r.json.message, 'AI viewers resumed.');
        await new Promise((r) => setTimeout(r, 50));
        assert.strictEqual(unhandled, 0, 'no command is left running unanswered');
    } finally {
        server.close();
    }
    console.log('ai-viewers-mute-route: Mute and Unmute answer once saved, with words; a failed save answers 500: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
