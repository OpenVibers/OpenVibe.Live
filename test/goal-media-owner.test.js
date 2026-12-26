'use strict';
/**
 * A donation goal's picture is empty or one of the streamer's own goal uploads (goal-<their id>-<stamp>.webp|.webm,
 * POST /api/streams/goal-media). Offline screens, panel images and goal media share one folder, so a goal that named
 * another streamer's file would delete it with the goal. Deleting a goal removes only its own upload, and only when no
 * other goal still shows it.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/goal-media-owner.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
// A fresh data folder: run alone (without test/helpers/pg-preload.mjs) the database is a new PGlite inside it.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-goal-media-'));
process.env.DATA_DIR = dataDir;
const offline = path.join(dataDir, 'offline');
fs.mkdirSync(offline);
process.env.OFFLINE_SCREEN_PATH = offline;
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = async (id, username) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'user')`).run(id, username, username, `${username}@x`);
    await addUser(12, 'ann');
    await addUser(13, 'bob');

    require('../server/chat/chat-delivery').event = async () => {};
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const id = Number(req.headers['x-test-user'] || 0); const u = id ? await db.getUserById(id) : null; if (u) req.user = u; return u; };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => (u ? next() : res.status(401).json({ error: 'Authentication required' }))).catch(next); };
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/funds', require('../server/monetization/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const call = async (method, url, user, body) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/funds${url}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': String(user) }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, json: await res.json() };
    };
    const put = (name) => { fs.writeFileSync(path.join(offline, name), 'x'); return `/data/offline/${name}`; };
    const onDisk = (name) => fs.existsSync(path.join(offline, name));
    const goalsOf = async (id) => (await raw.prepare('SELECT id, image_url FROM donation_goals WHERE user_id = ? ORDER BY id').all(id));

    // Bob's files: his offline screen, a panel image and a goal upload.
    const bobScreen = put('off-13-mabc1.webp');
    const bobPanel = put('panel-13-mabc2.webp');
    const bobGoal = put('goal-13-mabc3.webm');
    const annGoal = put('goal-12-mabc4.webp');

    // Ann cannot save a goal that shows any of Bob's files.
    for (const url of [bobScreen, bobPanel, bobGoal, '/data/offline/goal-12-x.png', '/data/offline/goal-12-a/../off-13-mabc1.webp', 'https://example.com/a.webp']) {
        const r = await call('POST', '/goals', 12, { title: 'Tent', target_amount: 500, image_url: url, media_type: 'image' });
        assert.strictEqual(r.status, 400, `${url}: ${JSON.stringify(r.json)}`);
    }
    assert.deepStrictEqual(await goalsOf(12), [], 'nothing was saved');

    // Her own goal upload saves, and so does a goal with no picture.
    const made = await call('POST', '/goals', 12, { title: 'Tent', target_amount: 500, image_url: annGoal, media_type: 'image' });
    assert.strictEqual(made.status, 201, JSON.stringify(made.json));
    assert.strictEqual(made.json.goals[0].image_url, annGoal);
    assert.strictEqual((await call('POST', '/goals', 12, { title: 'Lamp', target_amount: 100 })).status, 201);
    const [tent, lamp] = await goalsOf(12);

    // Editing: a change to Bob's file is refused and leaves the goal as it was; keeping her own picture is fine.
    const swap = await call('PUT', `/goals/${lamp.id}`, 12, { title: 'Lamp', image_url: bobScreen });
    assert.strictEqual(swap.status, 400, JSON.stringify(swap.json));
    assert.strictEqual((await goalsOf(12))[1].image_url, null);
    assert.strictEqual((await call('PUT', `/goals/${tent.id}`, 12, { title: 'Big tent', image_url: annGoal })).status, 200);

    // A goal saved before this rule with Bob's link: still editable as it is, but deleting it leaves Bob's file.
    await raw.prepare('UPDATE donation_goals SET image_url = ? WHERE id = ?').run(bobScreen, lamp.id);
    assert.strictEqual((await call('PUT', `/goals/${lamp.id}`, 12, { title: 'Lamp 2', image_url: bobScreen })).status, 200, 'its own unchanged picture is kept');
    assert.strictEqual((await call('DELETE', `/goals/${lamp.id}`, 12)).status, 200);
    assert.ok(onDisk('off-13-mabc1.webp'), "Bob's offline screen is still there");

    // Two goals showing the same upload: deleting one keeps the file for the other.
    const twin = await call('POST', '/goals', 12, { title: 'Tent again', target_amount: 50, image_url: annGoal, media_type: 'image' });
    assert.strictEqual(twin.status, 201);
    const twinId = (await goalsOf(12)).find((g) => g.id !== tent.id).id;
    assert.strictEqual((await call('DELETE', `/goals/${twinId}`, 12)).status, 200);
    assert.ok(onDisk('goal-12-mabc4.webp'), 'the other goal still shows it');

    // Deleting the last goal that shows it removes only that file.
    assert.strictEqual((await call('DELETE', `/goals/${tent.id}`, 12)).status, 200);
    assert.ok(!onDisk('goal-12-mabc4.webp'), "Ann's goal upload is removed");
    assert.deepStrictEqual(fs.readdirSync(offline).sort(), ['goal-13-mabc3.webm', 'off-13-mabc1.webp', 'panel-13-mabc2.webp'], "Bob's files are all there");

    // A failed lookup keeps the file.
    const bobMade = await call('POST', '/goals', 13, { title: 'Mic', target_amount: 80, image_url: bobGoal, media_type: 'video' });
    assert.strictEqual(bobMade.status, 201, JSON.stringify(bobMade.json));
    const count = db.countDonationGoalsUsingImage;
    db.countDonationGoalsUsingImage = async () => { throw new Error('database down'); };
    assert.strictEqual((await call('DELETE', `/goals/${(await goalsOf(13))[0].id}`, 13)).status, 200);
    db.countDonationGoalsUsingImage = count;
    assert.ok(onDisk('goal-13-mabc3.webm'), 'kept when the check could not run');

    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    console.log = quiet;
    console.log('goal-media-owner: ok');
    process.exit(0);
})().catch((e) => { console.log = quiet; console.error(e); fs.rmSync(dataDir, { recursive: true, force: true }); process.exit(1); });
