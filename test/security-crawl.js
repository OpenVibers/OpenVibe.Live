'use strict';
/**
 * The drill world behind test/security-stream-keys.test.js and test/security-secrets.test.js (roadmap
 * WS-R task 5). Not a test itself (no .test.js): it boots the real server/index.js in the calling
 * process as a restore-drill instance (LIVE_DRILL, server/drill.js: HTTP on one loopback port, reads
 * only, no outbound connection, no job, no socket server) against a temp database the caller seeded,
 * and walk() hands the booted app to the SDK's route walker (openvibe-sdk/testing crawlRoutes), which
 * lists every route Express knows after boot and asks each one as each person.
 *
 * Listing the routes from the booted app (not from a hand-kept list) is the point: a route added
 * next month is walked without anyone remembering to add it here.
 *
 * Sign-in is real: the caller gets an RSA key pair whose public half is the "Network" key Live
 * verifies (OV_NETWORK_PUBLIC_KEY), and signs user session tokens with the private half.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { crawlRoutes } = require('openvibe-sdk/testing');

// The process's own listen and connect, before boot() installs the drill's guards over them.
const UNGUARDED = { listen: net.Server.prototype.listen, connect: net.Socket.prototype.connect };

const REPO = path.resolve(__dirname, '..');
const ISSUER = 'https://network.crawl.test';

/** A temp directory with the drill's DATA_DIR (it must lie outside the checkout). */
function tempEnv(name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `live-${name}-`));
    const DATA_DIR = path.join(dir, 'data');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    return { dir, DATA_DIR, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ } } };
}

/**
 * Write the rows a drill later reads, the way production would have: `script` is an async expression
 * (`(async () => { … return { ids }; })()`) run in this process, in normal mode, with `env` set, on this
 * process's migrated database (test/helpers/pg-preload.mjs), which boot() then serves. → what it returns.
 */
async function seed(tmp, script, env = {}) {
    Object.assign(process.env, { DATA_DIR: tmp.DATA_DIR, NODE_ENV: 'test', ...env });
    const rootRequire = require('module').createRequire(path.join(REPO, 'package.json'));
    try { return await new Function('require', 'process', `return ${script}`)(rootRequire, process); } catch (err) { assert.fail(`seeding failed: ${err.stack || err}`); }
    return null;
}

/** The "Network" signing key: its public half is what Live verifies session tokens with. */
function networkKeys(tmp) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicKeyPath = path.join(tmp.dir, 'network-public.pem');
    fs.writeFileSync(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }));
    const jwt = require('jsonwebtoken');
    const sign = (claims) => jwt.sign({ ...claims }, privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' });
    return { publicKeyPath, sign, env: { OV_NETWORK_PUBLIC_KEY: publicKeyPath, OV_NETWORK_URL: ISSUER } };
}

/** The port a net.Server#listen call asks for, or null (a socket file, a handle, an fd). */
function listenPort(args) {
    const a = args[0];
    if (a && typeof a === 'object') return a.path != null || a.fd != null || a.handle != null ? null : Number(a.port);
    return typeof a === 'number' || (typeof a === 'string' && /^\d+$/.test(a)) ? Number(a) : null;
}

/**
 * A free loopback port, kept bound until the drill listens on it. Letting go of it first left it
 * free for the seconds server/index.js takes to load and migrate, and on a busy runner a test beside
 * this one got it from its own listen(0) in that time: the drill's listen then failed with
 * EADDRINUSE and the process exited 1 (security-stream-keys, CI of 2026-12-29). Here the holder is
 * closed inside the drill's own listen call, just before the bind, so nobody else is handed the port
 * while this process is booting. → { port, held() }
 */
function holdPort() {
    return new Promise((resolve, reject) => {
        const holder = net.createServer();
        holder.once('error', reject);
        UNGUARDED.listen.call(holder, 0, '127.0.0.1', () => {
            const port = holder.address().port;
            let held = true;
            const underneath = net.Server.prototype.listen;
            // Stays in the chain (the drill's guard wraps whatever is here when it installs); after the
            // release it only passes calls through.
            net.Server.prototype.listen = function heldPortListen(...args) {
                if (held && this !== holder && listenPort(args) === port) { held = false; holder.close(); }
                return underneath.apply(this, args);
            };
            resolve({ port, held: () => held });
        });
    });
}

/**
 * Boot server/index.js in this process as a drill instance on a free loopback port. `env` is added
 * to process.env first (the tests put their sentinel secrets there). Resolves with the app and
 * request(method, path, { headers, timeoutMs }).
 */
async function boot(tmp, env = {}) {
    const { port } = await holdPort();
    Object.assign(process.env, env, { LIVE_DRILL: '1', DATA_DIR: tmp.DATA_DIR, HOST: '127.0.0.1', PORT: String(port) });
    delete process.env.LISTEN_FDS;
    let app = null;
    const realCreate = http.createServer;
    http.createServer = function (...a) { const h = a.find((x) => typeof x === 'function'); if (h && typeof h.handle === 'function' && typeof h.set === 'function') app = h; return realCreate.apply(this, a); };
    // seed() ran server modules in this process: start from fresh ones, so config.js reads this drill's environment
    // (PORT, HOST, LIVE_DRILL) and no singleton carries state from the seeding. A new database.js adopts the same
    // migrated database (test/helpers/pg-preload.mjs).
    const serverDir = path.join(REPO, 'server') + path.sep;
    for (const k of Object.keys(require.cache)) if (k.startsWith(serverDir)) delete require.cache[k];
    require('../server/index.js');
    http.createServer = realCreate;
    assert.ok(app, 'server/index.js created its HTTP server from the Express app');
    const base = `http://127.0.0.1:${port}`;
    // One keep-alive agent for the whole crawl: a fresh connection per request was a measurable
    // share of a crawl of thousands of requests (the matrix itself is unchanged).
    const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
    const request = (method, p, { headers = {}, timeoutMs = 4000, body = null } = {}) => new Promise((resolve) => {
        let done = false;
        const finish = (r) => { if (!done) { done = true; resolve(r); } };
        let req;
        try { new URL(base + p); } catch (e) { finish({ status: 0, headers: {}, text: '', error: `bad path ${p}` }); return; }
        req = http.request(base + p, { method, agent, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
            let text = '';
            const timer = setTimeout(() => { res.destroy(); finish({ status: res.statusCode, headers: res.headers, text, timedOut: true }); }, timeoutMs);
            res.setEncoding('utf8');
            res.on('data', (c) => { if (text.length < 4 * 1024 * 1024) text += c; });
            res.on('end', () => { clearTimeout(timer); finish({ status: res.statusCode, headers: res.headers, text }); });
            res.on('error', () => { clearTimeout(timer); finish({ status: res.statusCode, headers: res.headers, text }); });
        });
        req.setTimeout(timeoutMs, () => { req.destroy(); finish({ status: 0, headers: {}, text: '', timedOut: true }); });
        req.on('error', (e) => finish({ status: 0, headers: {}, text: '', error: e.message }));
        if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
        req.end();
    });
    let ready = null;
    for (let i = 0; i < 200 && !(ready && ready.status === 200); i++) {
        ready = await request('GET', '/api/ready', { timeoutMs: 1000 });
        if (ready.status !== 200) await new Promise((r) => setTimeout(r, 100));
    }
    assert.strictEqual(ready && ready.status, 200, `drill instance not ready: ${ready && ready.text}`);
    return { app, port, base, request };
}

/** Capture console output (the logs a public request writes) until stop() is called. */
function captureLogs() {
    const lines = [];
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error', 'debug']) {
        orig[m] = console[m];
        console[m] = (...a) => { lines.push(a.map((x) => (typeof x === 'string' ? x : (() => { try { return x instanceof Error ? `${x.message}\n${x.stack}` : JSON.stringify(x); } catch { return String(x); } })())).join(' ')); };
    }
    const wOut = process.stdout.write.bind(process.stdout);
    const wErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = (c, ...a) => { lines.push(String(c)); return true; };
    process.stderr.write = (c, ...a) => { lines.push(String(c)); return true; };
    return {
        lines,
        stop() { Object.assign(console, orig); process.stdout.write = wOut; process.stderr.write = wErr; return lines; },
    };
}

/** Where a net.Socket#connect call goes: its port, or null for a socket file. */
function connectPort(args) {
    let a = args[0];
    if (Array.isArray(a)) a = a[0];
    if (a && typeof a === 'object') return a.path != null ? null : { host: a.host, port: Number(a.port) };
    return { host: typeof args[1] === 'string' ? args[1] : undefined, port: Number(a) };
}

/**
 * Walk the booted app with the SDK's walker: `runs` is a list of crawlRoutes options (each may name
 * its own `app`, default srv.app), walked at the same time. → their reports, in order.
 *
 * The walker serves the app it is given on a free loopback port of its own and asks it there, and a
 * drill refuses both (it listens and connects on its one port only). For the walk, and only for the
 * servers the walker makes around the apps it was given, a listen on a free loopback port goes
 * through, and so does a connection to one of those ports. Everything else stays refused, and the
 * drill's guards are back as soon as the walk ends.
 */
let walking = false;
async function walk(srv, runs) {
    // One walk at a time: a second one would put back the first one's opening when it ended.
    assert.ok(!walking, 'walk(): one walk at a time (hand it every run at once)');
    const apps = runs.map((r) => r.app || srv.app);
    walking = true;
    const guarded = { listen: net.Server.prototype.listen, connect: net.Socket.prototype.connect };
    const ports = new Set();
    net.Server.prototype.listen = function walkerListen(...args) {
        if (args[0] === 0 && args[1] === '127.0.0.1' && this.listeners('request').some((h) => apps.includes(h))) {
            this.once('listening', () => ports.add(this.address().port));
            return UNGUARDED.listen.apply(this, args);
        }
        return guarded.listen.apply(this, args);
    };
    net.Socket.prototype.connect = function walkerConnect(...args) {
        const t = connectPort(args);
        if (t && ports.has(t.port) && (t.host == null || t.host === '127.0.0.1')) return UNGUARDED.connect.apply(this, args);
        return guarded.connect.apply(this, args);
    };
    try {
        return await Promise.all(runs.map(({ app, ...options }, i) => crawlRoutes(apps[i], options)));
    } finally {
        net.Server.prototype.listen = guarded.listen;
        net.Socket.prototype.connect = guarded.connect;
        walking = false;
    }
}

/**
 * The paths plain handlers are mounted at (app.use('/x', fn): a static folder, a "moved" answer, an
 * upload guard). The walker walks routes and routers, not these, so pages() adds them.
 */
function mounts(app) {
    const out = new Set();
    const walkStack = (stack, prefix) => {
        for (const layer of stack) {
            if (layer.route) continue;
            const re = layer.regexp;
            let p = '';
            if (re && !re.fast_slash) {
                let i = 0;
                p = re.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
                    .replace(/\(\?:\\\/\(\[\^\\?\/\]\+\?\)\)/g, () => `/:${(layer.keys[i++] || {}).name || 'param'}`)
                    .replace(/\\(.)/g, '$1');
                if (/[\^$()|[\]*+?]/.test(p)) continue;
            }
            if (layer.handle && Array.isArray(layer.handle.stack)) walkStack(layer.handle.stack, prefix + p);
            else if (p) out.add(prefix + p);
        }
    };
    walkStack(app._router.stack, '');
    return [...out];
}

/**
 * The pages the route list shows only as '*' (the SPA fallback and the server-rendered pages) and
 * the paths plain handlers are mounted at, as GET routes the walker can ask: each one hands the
 * request to the booted app.
 */
function pages(srv, list) {
    const router = require('express').Router();
    for (const p of new Set([...list, ...mounts(srv.app)])) router.get(p, (req, res) => srv.app.handle(req, res));
    return router;
}

/**
 * What a walk found: `leaks` (who saw which secret where, by name), `unanswered` (every cell whose
 * answer could not be read in full: missed, refused, timed out or cut short), `cells` and `statuses`.
 */
function findings(reports) {
    const out = { leaks: [], unanswered: [], cells: 0, statuses: {} };
    for (const report of [].concat(reports)) {
        for (const c of report.cells) {
            out.cells++;
            const cls = c.status ? `${String(c.status)[0]}xx` : c.outcome;
            out.statuses[cls] = (out.statuses[cls] || 0) + 1;
            if (c.outcome !== 'answered') out.unanswered.push(`${c.identity}: ${c.method} ${c.path || c.route} ${c.outcome}${c.error ? ` (${c.error})` : ''}`);
            for (const l of c.leakDetails) out.leaks.push(`${c.identity}: ${c.method} ${c.path} → ${c.status} carries ${l.name} in its ${l.where}`);
        }
    }
    return out;
}

module.exports = { REPO, ISSUER, tempEnv, seed, networkKeys, holdPort, boot, walk, pages, findings, captureLogs };
