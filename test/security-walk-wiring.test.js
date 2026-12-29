'use strict';
/**
 * The security suite's walk is wired to Live right (test/security-crawl.js walk()): the SDK's route
 * walker can ask a restore-drill instance, it reads the app's real answers (a value planted as a
 * secret is found where the app shows it), and the drill's guards stay on for everything else, during
 * the walk and after it. The long walks are test/security-secrets.test.js and
 * test/security-stream-keys.test.js; the walker's own test is in openvibe-sdk.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/security-walk-wiring.test.js
 */
const assert = require('assert');
const net = require('net');
const express = require('express');
const crawl = require('./security-crawl');

/** 'listened' or the error code of a listen on a free loopback port. */
function tryListen() {
    return new Promise((resolve) => {
        const s = net.createServer();
        try { s.listen(0, '127.0.0.1', () => s.close(() => resolve('listened'))); } catch (e) { resolve(e.code); }
    });
}

/** 'connected' or the error code of a connection to a loopback port. */
function tryConnect(port) {
    return new Promise((resolve) => {
        const s = net.connect(port, '127.0.0.1');
        s.on('connect', () => { s.destroy(); resolve('connected'); });
        s.on('error', (e) => resolve(e.code));
    });
}

(async () => {
    const tmp = crawl.tempEnv('walk-wiring');
    await crawl.seed(tmp, '(async () => { await require("./server/db/database").initDb(); return {}; })()', { NODE_ENV: 'test' });
    const srv = await crawl.boot(tmp, { NODE_ENV: 'production' });
    const guards = { listen: net.Server.prototype.listen, connect: net.Socket.prototype.connect };

    // The booted app's own pages, and two routes that try the ways out while the walk runs.
    const site = crawl.pages(srv, ['/', '/api/ready']);
    const ways = express();
    ways.get('/try-listen', async (req, res) => res.send(await tryListen()));
    ways.get('/try-connect', async (req, res) => res.send(await tryConnect(9)));
    let walked;
    const [pagesReport, waysReport] = await crawl.walk(srv, [
        { app: site, identities: { anonymous: null }, fixtures: { params: () => 1 }, secrets: { planted: 'OpenVibe.Live' }, writes: false, timeoutMs: 10000 },
        { app: ways, identities: { anonymous: null }, secrets: { listened: 'listened', connected: 'connected', listenRefused: 'EDRILL', connectRefused: 'ECONNREFUSED' }, writes: false, timeoutMs: 10000 },
    ]).then((r) => { walked = r; return r; });

    const cell = (report, p) => report.cells.find((c) => c.path === p);
    assert.ok(cell(pagesReport, '/api/ready'), 'the booted app\'s probe was walked');
    assert.strictEqual(cell(pagesReport, '/api/ready').status, 200, 'the walker reached the drill instance');
    assert.ok(pagesReport.cells.length > 2, 'the paths plain handlers are mounted at are walked too');
    assert.deepStrictEqual(crawl.findings(walked).unanswered, [], 'every answer was read in full');
    assert.deepStrictEqual(cell(pagesReport, '/').leaks, ['planted'], 'a value the home page shows, planted as a secret, is found');

    // While the walk ran, the app's own code could neither listen nor reach out.
    // (each route answers what happened; the walker reports which of these words it saw where)
    assert.deepStrictEqual(cell(waysReport, '/try-listen').leaks, ['listenRefused'], 'a server the walker did not make was refused its listen');
    assert.deepStrictEqual(cell(waysReport, '/try-connect').leaks, ['connectRefused'], 'a connection to another port was refused');

    // After the walk, the drill's guards are back.
    assert.strictEqual(net.Server.prototype.listen, guards.listen, 'the drill\'s listen guard is back');
    assert.strictEqual(net.Socket.prototype.connect, guards.connect, 'the drill\'s connect guard is back');
    assert.strictEqual(await tryListen(), 'EDRILL', 'a listen after the walk is refused');

    tmp.cleanup();
    console.log('security-walk-wiring: the walk reaches the drill, reads its answers, and leaves its guards on');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
