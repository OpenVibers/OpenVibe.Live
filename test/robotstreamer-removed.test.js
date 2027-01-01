'use strict';
// RobotStreamer support is removed from Live (first step: nothing calls it, its paths are gone):
//   - nothing Live loads reaches its code: no start at go-live, at boot or from WHIP, no title mirror, no chat log
//     listener, no sign-off, no viewer count, no button presses, no page there. The one edge left is the media plane's
//     adoption of a relay a plane already holds (none can be started any more), which goes with the plane's relay;
//   - /api/robotstreamer/*, /ws/robotstreamer-publish and its pages-elsewhere routes answer 410;
//   - migration 0106 empties the stored keys and switches every row off; the rows stay.
//   node --import ./test/helpers/pg-preload.mjs test/robotstreamer-removed.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

process.env.NODE_ENV = 'test';
const ROOT = path.join(__dirname, '..');
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');

// Its own modules, dead from here on (they go in the next step).
const OWN = /^server\/(integrations\/(robotstreamer-service|routes|rs-[\w-]+)|profiles-elsewhere\/robotstreamer|media-plane\/rs-relay)\.js$/;
const ALLOWED_EDGES = ['server/streaming/webrtc-sfu.js -> server/integrations/rs-passthrough-relay.js'];

function resolve(from, spec) {
    const base = path.resolve(path.dirname(from), spec);
    for (const f of [base, `${base}.js`, path.join(base, 'index.js')]) {
        if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
    }
    return null;
}

// Every file server/index.js can load, by its require('./…') calls (at the top or inside a function).
const edges = [];
const seen = new Set();
const queue = [path.join(ROOT, 'server', 'index.js')];
while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
        const to = resolve(file, m[1]);
        if (!to || !to.endsWith('.js')) continue;
        if (OWN.test(rel(to)) && !OWN.test(rel(file))) edges.push(`${rel(file)} -> ${rel(to)}`);
        if (!OWN.test(rel(to))) queue.push(to);
    }
}
assert.ok(seen.size > 100, `the walk reached Live's server (${seen.size} files)`);
assert.deepStrictEqual([...new Set(edges)].sort(), ALLOWED_EDGES, 'nothing Live loads calls RobotStreamer code');

// No fetch, socket or timer of it is started at boot, at go-live or at shutdown.
const index = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
assert.ok(!/robotStreamer|rs-signoff|rs-chat-log|rs-passthrough/.test(index), 'server/index.js starts and stops none of it');
assert.match(index, /app\.use\('\/api\/robotstreamer', \(req, res\) => res\.status\(410\)\.json\(\{ error: 'No longer served' \}\)\);/);

const { classify } = require('../server/net/ws-paths');
assert.deepStrictEqual(classify('/ws/robotstreamer-publish?token=x&streamId=1'), { status: '410 Gone', text: 'No longer served' });

const ask = (port, method, p) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'content-type': 'application/json' } }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : '{}');
});

(async () => {
    // Its pages-elsewhere routes answer 410, with the feature on or off, signed in or not; the other sites stay.
    process.env.LIVE_PAGES_ELSEWHERE = '1';
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/profiles-elsewhere/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    for (const [method, p] of [['GET', '/managed/7/elsewhere/robotstreamer'], ['PUT', '/managed/7/elsewhere/robotstreamer'],
        ['GET', '/managed/7/elsewhere/robotstreamer/presses'], ['PUT', '/managed/7/elsewhere/robotstreamer/presses'],
        ['POST', '/managed/7/elsewhere/robotstreamer/presses/check'], ['POST', '/managed/7/elsewhere/robotstreamer/take-back']]) {
        const r = await ask(port, method, `/api/streams${p}`);
        assert.deepStrictEqual([r.status, JSON.parse(r.body)], [410, { error: 'No longer served' }], `${method} ${p}`);
    }
    assert.strictEqual((await ask(port, 'GET', '/api/streams/managed/7/elsewhere/twitch')).status, 401, 'Twitch still asks for a sign-in');
    server.close();
    const pages = require('../server/profiles-elsewhere');
    assert.deepStrictEqual(Object.keys(pages.sites).sort(), ['kick', 'twitch', 'youtube']);

    // The stored keys are emptied, every row is off, the rows stay.
    const db = require('../server/db/database');
    await db.initDb();
    const sql = fs.readFileSync(path.join(ROOT, 'migrations', '0106_robotstreamer_keys_emptied.sql'), 'utf8');
    assert.match(sql, /^-- phase: migrate$/m);
    const ran = await db.get("SELECT id FROM ov_migrations WHERE id = '0106'");
    assert.ok(ran, 'migration 0106 ran at boot');
    await db.createUser({ username: 'rsgone', email: 'rsgone@x', password_hash: 'x', display_name: 'rsgone', stream_key: 'rsgone'.padEnd(32, '0') });
    const uid = (await db.getUserByUsername('rsgone')).id;
    await db.run("INSERT INTO robotstreamer_integrations (user_id, enabled, token, robot_id, stream_name) VALUES (?, 1, 'stored-key-fixture', '77', 'bot')", [uid]);
    const body = sql.split('\n').filter((l) => !l.startsWith('--')).join('\n').trim();
    await db.run(body);
    await db.run(body);   // idempotent
    const row = await db.get('SELECT token, enabled, robot_id FROM robotstreamer_integrations WHERE user_id = ?', [uid]);
    assert.deepStrictEqual({ ...row, enabled: Number(row.enabled) }, { token: null, enabled: 0, robot_id: '77' }, 'the key is gone, the row stays');

    console.log('robotstreamer-removed: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
