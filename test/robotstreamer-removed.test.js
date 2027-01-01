'use strict';
// RobotStreamer support is removed from Live:
//   - its code is gone: the service, its routes, the rs-* modules, its page there, the media plane's relay, its
//     database helpers, its config and werift. Nothing Live, its scripts or its test helpers load names any of it, and
//     every file server/index.js can load is there;
//   - the media plane no longer offers `rs-relay` in its `can` and takes no `relay` call; the rest of its list stays,
//     so an older Live still reads it;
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

const GONE = ['server/integrations/robotstreamer-service.js', 'server/integrations/routes.js', 'server/integrations/rs-audio-watch.js',
    'server/integrations/rs-chat-log.js', 'server/integrations/rs-outbound-cap.js', 'server/integrations/rs-passthrough-relay.js',
    'server/integrations/rs-presses.js', 'server/integrations/rs-signoff.js', 'server/integrations/rs-tls.js',
    'server/integrations/rs-video-chain.js', 'server/profiles-elsewhere/robotstreamer.js', 'server/media-plane/rs-relay.js',
    'test/helpers/fake-robotstreamer.js'];
for (const f of GONE) assert.ok(!fs.existsSync(path.join(ROOT, f)), `${f} is gone`);
const NAMES_GONE = /require\(\s*['"][^'"]*(robotstreamer-service|integrations\/routes|\/rs-[\w-]+|profiles-elsewhere\/robotstreamer|fake-robotstreamer)['"]|require\(\s*['"]werift['"]/;

function resolve(from, spec) {
    const base = path.resolve(path.dirname(from), spec);
    for (const f of [base, `${base}.js`, path.join(base, 'index.js')]) {
        if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
    }
    return null;
}

// Every file server/index.js can load, by its require('./…') calls (at the top or inside a function): each is there.
const missing = [];
const seen = new Set();
const queue = [path.join(ROOT, 'server', 'index.js')];
while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
        const to = resolve(file, m[1]);
        if (!to) missing.push(`${rel(file)} -> ${m[1]}`);
        else if (to.endsWith('.js')) queue.push(to);
    }
}
assert.ok(seen.size > 100, `the walk reached Live's server (${seen.size} files)`);
assert.deepStrictEqual(missing, [], 'every file Live loads is there');

// Nothing under server/, scripts/ or test/helpers/ names its modules or werift.
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const f = path.join(dir, d.name);
    return d.isDirectory() ? (d.name === 'node_modules' ? [] : walk(f)) : /\.(c|m)?js$/.test(d.name) ? [f] : [];
});
const naming = ['server', 'scripts', path.join('test', 'helpers')].flatMap((d) => walk(path.join(ROOT, d)))
    .filter((f) => NAMES_GONE.test(fs.readFileSync(f, 'utf8'))).map(rel);
assert.deepStrictEqual(naming, [], 'nothing loads its modules or werift');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
assert.ok(!Object.hasOwn({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.devDependencies }, 'werift'), 'werift is not a dependency');
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
assert.ok(!lock.packages['node_modules/werift'] && !Object.hasOwn(lock.packages[''].dependencies || {}, 'werift'), 'nor in the lockfile');

// What is left of it in shared modules.
const db = require('../server/db/database');
assert.deepStrictEqual(Object.keys(db).filter((k) => /robotstreamer/i.test(k)), [], 'no database helper of it');
assert.ok(!Object.hasOwn(require('../server/config'), 'robotstreamer'), 'no config of it');
assert.ok(!('rsOwnsRoom' in require('../server/integrations/room-owner')), 'room-owner asks only what the message says');
assert.ok(!('mirrorTitle' in require('../server/profiles-elsewhere')), 'no title mirror of it');
const sfu = require('../server/streaming/webrtc-sfu');
for (const k of ['createDirectPassthroughConsumer', 'closeDirectPassthroughConsumer']) assert.strictEqual(typeof sfu[k], 'undefined', `no ${k}`);

// The media plane: `rs-relay` left its `can`, the rest stays as it was; no relay can be started.
const plane = require('../server/media-plane/server');
assert.deepStrictEqual(plane._CAN, ['plain', 'restream', 'broadcast', 'stills', 'capture']);
assert.ok(!Object.hasOwn(plane._METHODS, 'relay'), 'the plane takes no relay call');
const client = require('../server/media-plane/client');
assert.strictEqual(typeof client.Plane.prototype.relay, 'undefined', 'Live asks the plane for none');
assert.ok(!('RemoteRelay' in client));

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
