'use strict';
/**
 * test/security-crawl.js boot(): the drill's port stays taken from the moment it is chosen until the
 * drill listens on it.
 *
 * boot() used to ask the kernel for a free port and let go of it at once, then spend seconds loading
 * and migrating server/index.js before the drill bound it. On a busy CI runner a test beside it got
 * that port from its own listen(0) in between, the drill's listen failed with EADDRINUSE and the
 * process exited 1 (security-stream-keys.test.js, CI of 2026-12-29). Here a second process plays the
 * neighbour: the moment server/index.js starts to load, it tries to bind the drill's port. It must be
 * refused and the drill must come up on that port and answer.
 *
 *   node test/security-crawl-port-held.test.js
 */
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const Module = require('module');
const path = require('path');
const crawl = require('./security-crawl');

const INDEX = path.join(__dirname, '..', 'server', 'index.js');
// The neighbour: another test's process, binding the port on loopback. → 'listening' or the error code.
const NEIGHBOUR = `const s = require('net').createServer();
s.once('error', (e) => { process.stdout.write(e.code || e.message); process.exit(0); });
s.listen(Number(process.argv[1]), '127.0.0.1', () => { process.stdout.write('listening'); s.close(() => process.exit(0)); });`;

function neighbourTries(port) {
    const r = spawnSync(process.execPath, ['-e', NEIGHBOUR, String(port)], { encoding: 'utf8', timeout: 20000 });
    return (r.stdout || '').trim() || `no answer (status ${r.status}, ${(r.stderr || '').trim().slice(0, 200)})`;
}

async function run() {
    const temp = crawl.tempEnv('crawl-port-held');
    let neighbour = null;
    let drillPort = null;
    const realLoad = Module._load;
    // The moment boot() starts loading server/index.js (the port is chosen and in process.env.PORT; the
    // drill has not listened yet), the neighbour tries the port. The process waits for its answer.
    Module._load = function (request, parent, ...rest) {
        let file = null;
        try { file = Module._resolveFilename(request, parent); } catch { /* not a file this hook looks for */ }
        if (file === INDEX) {
            Module._load = realLoad;
            drillPort = Number(process.env.PORT);
            neighbour = neighbourTries(drillPort);
        }
        return realLoad.call(this, request, parent, ...rest);
    };
    try {
        const server = await crawl.boot(temp, crawl.networkKeys(temp).env);
        Module._load = realLoad;
        assert.ok(drillPort, 'boot() loaded server/index.js with its port in PORT');
        assert.equal(neighbour, 'EADDRINUSE', `while server/index.js loaded, another process could bind the drill's port ${drillPort} (it got: ${neighbour})`);
        assert.equal(server.port, drillPort);
        const ready = await server.request('GET', '/api/ready');
        assert.equal(ready.status, 200, 'the drill serves on the port that was held for it');
        console.log('security-crawl boot: the drill\'s port is held until the drill listens: checks passed');
    } finally {
        Module._load = realLoad;
        temp.cleanup();
    }
}

run().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
