'use strict';
// RobotStreamer support is removed from Live:
//   - its code is gone: the service, its routes, the rs-* modules, its page there, the media plane's relay, its
//     database helpers, its config and werift. Nothing Live, its scripts or its test helpers load names any of it, and
//     every file server/index.js can load is there;
//   - the media plane no longer offers `rs-relay` in its `can` and takes no `relay` call; the rest of its list stays,
//     so an older Live still reads it;
//   - /api/robotstreamer/*, /ws/robotstreamer-publish and its pages-elsewhere routes have no handler of their own: they
//     answer 404 like any unknown address, and the WebSocket path gets that answer, never a dropped socket;
//   - nothing under server/, public/ or docs/ names it (migrations that ran, the CHANGELOG and tests keep their words);
//   - migration 0106 emptied the stored keys; the contract migration 0112 drops the table, its index and columns, and
//     the versions of a page there, keeping every other site's.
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

// No fetch, socket or timer of it is started at boot, at go-live or at shutdown, and no address of it is kept.
const index = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
assert.ok(!/robotStreamer|rs-signoff|rs-chat-log|rs-passthrough/.test(index), 'server/index.js starts and stops none of it');

// Nothing under server/, public/ or docs/ names it: no handler, path list, account-data entry or comment.
const NAME = /robot ?streamer/i;
const every = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const f = path.join(dir, d.name);
    return d.isDirectory() ? (d.name === 'node_modules' ? [] : every(f)) : [f];
});
const tree = ['server', 'public', 'docs'].flatMap((d) => every(path.join(ROOT, d)));
assert.ok(tree.length > 500, `the scan reached server/, public/ and docs/ (${tree.length} files)`);
const named = tree.flatMap((f) => fs.readFileSync(f, 'latin1').split('\n')
    .map((line, i) => (NAME.test(line) ? `${rel(f)}:${i + 1}` : null)).filter(Boolean));
assert.deepStrictEqual(named, [], 'nothing under server/, public/ or docs/ names it');

// Its WebSocket path answers as any path Live does not serve: a 404, never a dropped socket.
const { classify } = require('../server/net/ws-paths');
assert.deepStrictEqual(classify('/ws/robotstreamer-publish?token=x&streamId=1'), classify('/ws/nope'));
assert.deepStrictEqual(classify('/ws/robotstreamer-publish'), { status: '404 Not Found', text: 'No WebSocket here' });

const ask = (port, method, p) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'content-type': 'application/json' } }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : '{}');
});
const json = (r) => { try { return JSON.parse(r.body); } catch { return null; } };

(async () => {
    // Its old addresses answer as an unknown site or path does, with the feature on or off; the other sites stay.
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/profiles-elsewhere/routes'));
    app.get('*', require('../server/web/page-status').spaFallback((res) => res.status(200).send('shell')));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    const OLD = [['GET', '/api/streams/managed/7/elsewhere/robotstreamer'], ['PUT', '/api/streams/managed/7/elsewhere/robotstreamer'],
        ['GET', '/api/streams/managed/7/elsewhere/robotstreamer/presses'], ['PUT', '/api/streams/managed/7/elsewhere/robotstreamer/presses'],
        ['POST', '/api/streams/managed/7/elsewhere/robotstreamer/presses/check'], ['POST', '/api/streams/managed/7/elsewhere/robotstreamer/take-back'],
        ['GET', '/api/robotstreamer/integration'], ['GET', '/api/robotstreamer/status']];
    for (const flag of ['0', '1']) {
        process.env.LIVE_PAGES_ELSEWHERE = flag;
        for (const [method, p] of OLD) {
            const r = await ask(port, method, p);
            const other = await ask(port, method, p.replace('robotstreamer', 'nonsense'));
            assert.notStrictEqual(r.status, 410, `${method} ${p} no longer answers 410 (pages there ${flag})`);
            assert.deepStrictEqual([r.status, json(r)], [other.status, json(other)], `${method} ${p} answers as an unknown one (pages there ${flag})`);
            if (flag === '0' || p.startsWith('/api/robotstreamer') || /presses/.test(p)) assert.strictEqual(r.status, 404, `${method} ${p}: 404 (pages there ${flag})`);
        }
    }
    assert.strictEqual((await ask(port, 'GET', '/api/streams/managed/7/elsewhere/twitch')).status, 401, 'Twitch still asks for a sign-in');
    server.close();
    const pages = require('../server/profiles-elsewhere');
    assert.deepStrictEqual(Object.keys(pages.sites).sort(), ['kick', 'twitch', 'youtube']);
    // Signed in, the site is one Live does not know: 404 before anything is read.
    await assert.rejects(pages.read({ site: 'robotstreamer', userId: 1, slotId: 7 }), (e) => e.status === 404);

    // The contract migration: the table, its index and columns are gone at boot; only that site's page versions go.
    await db.initDb();
    const sql = fs.readFileSync(path.join(ROOT, 'migrations', '0112_drop_retired_integration.sql'), 'utf8');
    assert.match(sql, /^-- phase: contract$/m);
    assert.match(sql, /^-- after: 0002$/m, 'it names the expand that made the table');
    assert.ok(await db.get("SELECT id FROM ov_migrations WHERE id = '0112'"), 'migration 0112 ran at boot');
    assert.ok(await db.get("SELECT id FROM ov_migrations WHERE id = '0106'"), 'after 0106 emptied the keys');
    const exists = async (name) => !!(await db.get('SELECT 1 AS x FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relname = ?', [name]));
    assert.strictEqual(await exists('robotstreamer_integrations'), false, 'the table is gone');
    assert.strictEqual(await exists('idx_rs_integrations_user_slot'), false, 'its index is gone');
    assert.strictEqual(await exists('page_elsewhere_versions'), true, 'the page versions table stays');
    await db.createUser({ username: 'rsgone', email: 'rsgone@x', password_hash: 'x', display_name: 'rsgone', stream_key: 'rsgone'.padEnd(32, '0') });
    const uid = (await db.getUserByUsername('rsgone')).id;
    for (const site of ['robotstreamer', 'twitch', 'kick']) {
        await db.run("INSERT INTO page_elsewhere_versions (user_id, site, page_ref, field, value) VALUES (?, ?, 'p', 'name', '\"x\"')", [uid, site]);
    }
    const statements = sql.split('\n').filter((l) => !l.startsWith('--')).join('\n').split(';').map((x) => x.trim()).filter(Boolean);
    assert.strictEqual(statements.length, 3);
    for (let run = 0; run < 2; run += 1) for (const st of statements) await db.run(st);   // a second run finds nothing left
    const sites = (await db.all('SELECT site FROM page_elsewhere_versions WHERE user_id = ? ORDER BY site', [uid])).map((r) => r.site);
    assert.deepStrictEqual(sites, ['kick', 'twitch'], 'its page versions go, the other sites\' stay');

    console.log('robotstreamer-removed: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
