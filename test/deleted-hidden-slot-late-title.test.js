'use strict';
/**
 * A slot title saved while the slot is deleted (PUT /api/streams/managed/:id beside DELETE /api/streams/managed/:id,
 * auto title v2 off: the save keeps its title with auto-title.record). The save reads the slot, waits on Bot (whether
 * its owner may show that robot, server/bot/may-bind.js), and the delete runs meanwhile. An unlisted slot's title
 * kept after the delete has no slot and no stream, so nothing would keep it off the channel's public titles
 * (GET /api/streams/channel/:username/titles): it must not be kept. A listed slot's save before its delete still is.
 * The real routers run on the test database; only sign-in (`x-test-user`) and Bot's answer are stubbed.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/deleted-hidden-slot-late-title.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
delete process.env.LIVE_AUTO_TITLE_V2;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    // Bot answers when the test says so: a slow upstream.
    let release = null, asked = null;
    require('../server/bot/may-bind').refusal = () => new Promise((resolve) => { release = () => resolve(null); if (asked) asked(); });
    const botAsked = () => new Promise((resolve) => { asked = resolve; });

    const run = Date.now().toString(36).slice(-6);
    const name = `latetitle${run}`;
    await db.createUser({ username: name, email: `${name}@x`, password_hash: 'x', display_name: name, stream_key: name.padEnd(32, '0') });
    const uid = Number((await db.get('SELECT id FROM users WHERE username = ?', [name])).id);
    let n = 0;
    const slot = async (unlisted) => {
        n += 1;
        const id = Number((await db.createManagedStream({ user_id: uid, channel_id: null, slug: `late${n}-${run}`, title: `Slot ${n}`, description: '', category: 'IRL', protocol: 'webrtc', streaming_method: 'browser', stream_key: `${run}-late-${n}`.padEnd(32, 'k'), is_nsfw: 0 })).lastInsertRowid);
        if (unlisted) await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [id]);
        return id;
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const call = (method, p, body) => new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const headers = { 'x-test-user': String(uid) };
        if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data); }
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, body: json, text }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
    const publicTitles = async () => {
        const r = await call('GET', `/api/streams/channel/${name}/titles?limit=200`);
        assert.strictEqual(r.status, 200, r.text);
        return r.body.titles.map((t) => t.title);
    };
    const kept = async (msId) => (await db.all('SELECT title FROM stream_title_history WHERE managed_stream_id = ?', [msId])).map((r) => r.title);

    let failed = false;
    try {
        // An unlisted slot: its title save waits on Bot, the slot is deleted meanwhile, then Bot answers.
        const hidden = await slot(true);
        const waiting = botAsked();
        const save = call('PUT', `/api/streams/managed/${hidden}`, { title: 'Secret plan for tonight', bot: 'rob_late0001' });
        await waiting;
        const del = await call('DELETE', `/api/streams/managed/${hidden}`);
        assert.strictEqual(del.status, 200, del.text);
        release();
        await save;
        assert.ok(!await db.getManagedStreamById(hidden), 'the slot is gone');
        assert.deepStrictEqual(await kept(hidden), [], 'no title of the deleted unlisted slot is kept after its delete');
        assert.ok(!(await publicTitles()).includes('Secret plan for tonight'), 'the deleted unlisted slot\'s late title is not public');

        // A listed slot: the save that finishes before its delete keeps its title, and it stays public.
        const shown = await slot(false);
        const waitingShown = botAsked();
        const saveShown = call('PUT', `/api/streams/managed/${shown}`, { title: 'Open plan for tonight', bot: 'rob_late0002' });
        await waitingShown;
        release();
        assert.strictEqual((await saveShown).status, 200);
        assert.deepStrictEqual(await kept(shown), ['Open plan for tonight'], 'a listed slot\'s save keeps its title');
        assert.strictEqual((await call('DELETE', `/api/streams/managed/${shown}`)).status, 200);
        assert.ok((await publicTitles()).includes('Open plan for tonight'), 'and it stays public after the delete');
        console.log('deleted-hidden-slot-late-title: a title saved while its unlisted slot is deleted is not kept');

        // An agent stream made private at the same moment as its slot is deleted: the delete waits for the change and
        // takes the slot's titles with it. Only native PostgreSQL runs two transactions at once (PGlite runs them in turn).
        if (process.env.LIVE_TEST_STORE !== 'pg') {
            console.log('deleted-hidden-slot-late-title: agent made private during the delete: skipped (PGlite runs transactions in turn; LIVE_TEST_STORE=pg runs it)');
        } else {
            const service = require('../server/agent-streams/service');
            const agent = await slot(false);
            await db.run("UPDATE managed_streams SET kind = 'agent' WHERE id = ?", [agent]);
            await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites) VALUES (?, '{}'::jsonb, 'public', 'watch', 'idle', '[]'::jsonb)", [agent]);
            await require('../server/streaming/auto-title').record({ userId: uid, msId: agent, title: 'Agent plan off air', source: 'streamer' });
            assert.ok((await publicTitles()).includes('Agent plan off air'), 'a public agent stream\'s title is public');
            // The visibility change holds its transaction open before it commits.
            const adapter = db.getDb(), tx = adapter.tx;
            let entered, letGo;
            const inside = new Promise((r) => { entered = r; }), gate = new Promise((r) => { letGo = r; });
            adapter.tx = function (work, options) {
                adapter.tx = tx;
                return tx.call(this, async (...args) => { const out = await work(...args); entered(); await gate; return out; }, options);
            };
            const privatise = service.setVisibility(await service.getByManagedStreamId(agent), 'private');
            await inside;
            const deleting = db.deleteManagedStream(agent, uid);
            let done = false;
            deleting.then(() => { done = true; }, () => { done = true; });
            let waited = false;
            for (let i = 0; i < 2000 && !done && !waited; i++) {
                const row = await db.get("SELECT COUNT(*) AS n FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND usename = current_user AND wait_event_type = 'Lock'");
                waited = Number(row.n) > 0;
            }
            letGo();
            await privatise;
            await deleting;
            assert.ok(waited, 'the delete waited on the visibility change');
            assert.ok(!await db.getManagedStreamById(agent), 'the agent slot is gone');
            assert.deepStrictEqual(await kept(agent), [], 'the titles of an agent stream made private while it was deleted went with it');
            assert.ok(!(await publicTitles()).includes('Agent plan off air'), 'and are not public');
            console.log('deleted-hidden-slot-late-title: an agent stream made private during its delete keeps no public title');
        }
    } catch (e) {
        failed = true;
        console.error(e);
    }
    server.close();
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
