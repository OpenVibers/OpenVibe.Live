'use strict';
/**
 * The crawler behind test/security-stream-keys.test.js and test/security-secrets.test.js (roadmap
 * WS-R task 5). Not a test itself (no .test.js): it boots the real server/index.js in the calling
 * process as a restore-drill instance (LIVE_DRILL, server/drill.js: HTTP on one loopback port, reads
 * only, no outbound connection, no job, no socket server) against a temp database the caller seeded,
 * lists every GET route Express knows after boot, and requests each one.
 *
 * Listing the routes from the booted app (not from a hand-kept list) is the point: a route added
 * next month is crawled without anyone remembering to add it here.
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
const { spawnSync } = require('child_process');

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

function freePort() {
    return new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}

/** The path an Express 4 layer is mounted at ('' for app-level middleware), or null if it is a pattern we cannot turn back into a path. */
function mountPath(layer) {
    if (!layer.regexp || layer.regexp.fast_slash) return '';
    let src = layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/i, '').replace(/\/\?\(\?=\/\|\$\)$/i, '');
    let i = 0;
    src = src.replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, () => `:${(layer.keys[i++] || {}).name || 'param'}`);
    src = src.replace(/\\\//g, '/').replace(/\\\./g, '.').replace(/\\-/g, '-');
    return /[\\^$()|[\]*+?]/.test(src) ? null : src;
}

/** Every route of an Express app: [{ path, methods }] with `path` a string template (':param'). */
function listRoutes(app) {
    const out = [];
    const walk = (stack, prefix) => {
        for (const layer of stack) {
            if (layer.route) {
                const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]);
                for (const p of [].concat(layer.route.path)) {
                    if (typeof p === 'string') out.push({ path: prefix + p, methods });
                }
            } else if (layer.handle && Array.isArray(layer.handle.stack)) {
                const mp = mountPath(layer);
                if (mp !== null) walk(layer.handle.stack, prefix + mp);
            } else {
                // A plain middleware mounted on a path (e.g. the "moved" answers): it answers everything under it.
                const mp = mountPath(layer);
                if (mp) out.push({ path: prefix + mp, methods: ['_all'] });
            }
        }
    };
    walk(app._router.stack, '');
    const seen = new Set();
    return out.filter((r) => { const k = `${r.methods.join(',')} ${r.path}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * Concrete paths for a route template. `values(name)` gives the candidate values of a parameter;
 * a template yields one path per candidate position (candidate i for every parameter), so a route
 * with an unknown parameter is tried with each seeded id without multiplying out.
 */
function expand(template, values) {
    const names = [];
    const t = `/${template.replace(/^\/+/, '')}`.replace(/\*/g, 'x').replace(/:([A-Za-z0-9_]+)\??(\([^)]*\))?/g, (m, n) => { names.push(n); return `:${n}`; });
    if (!names.length) return [t];
    const lists = names.map((n) => values(n));
    const width = Math.max(...lists.map((l) => l.length));
    const paths = new Set();
    for (let i = 0; i < width; i++) {
        let j = 0;
        paths.add(t.replace(/:([A-Za-z0-9_]+)/g, () => { const l = lists[j++]; return encodeURIComponent(String(l[Math.min(i, l.length - 1)])); }));
    }
    return [...paths];
}

/**
 * Boot server/index.js in this process as a drill instance on a free loopback port. `env` is added
 * to process.env first (the tests put their sentinel secrets there). Resolves with the app, its
 * routes, and request(method, path, { headers, timeoutMs }).
 */
async function boot(tmp, env = {}) {
    const port = await freePort();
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
    const request = makeRequest(base, agent);
    let ready = null;
    for (let i = 0; i < 200 && !(ready && ready.status === 200); i++) {
        ready = await request('GET', '/api/ready', { timeoutMs: 1000 });
        if (ready.status !== 200) await new Promise((r) => setTimeout(r, 100));
    }
    assert.strictEqual(ready && ready.status, 200, `drill instance not ready: ${ready && ready.text}`);
    return { app, port, base, request, routes: listRoutes(app) };
}

/**
 * The request the drill asks with. It resolves with what the answer carried, even when the
 * answer never ended: a route that sends a body and then hangs must not be able to hide what it
 * sent, because the leak check reads what arrived.
 */
function makeRequest(base, agent) {
    return (method, p, { headers = {}, timeoutMs = 4000, body = null } = {}) => new Promise((resolve) => {
        let done = false;
        const finish = (r) => { if (!done) { done = true; resolve(r); } };
        let req;
        let text = '';
        let resHeaders = {};
        try { new URL(base + p); } catch (e) { finish({ status: 0, headers: {}, text: '', error: `bad path ${p}` }); return; }
        req = http.request(base + p, { method, agent, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
            resHeaders = res.headers;
            const timer = setTimeout(() => { res.destroy(); finish({ status: res.statusCode, headers: res.headers, text, timedOut: true }); }, timeoutMs);
            res.setEncoding('utf8');
            res.on('data', (c) => { if (text.length < 4 * 1024 * 1024) text += c; });
            res.on('end', () => { clearTimeout(timer); finish({ status: res.statusCode, headers: res.headers, text }); });
            res.on('error', () => { clearTimeout(timer); finish({ status: res.statusCode, headers: res.headers, text }); });
        });
        // The socket went quiet: the route may have sent a body and then stopped. Keep what
        // arrived - the status stays 0, so the route still counts as one that never answered.
        req.setTimeout(timeoutMs, () => { req.destroy(); finish({ status: 0, headers: resHeaders, text, timedOut: true }); });
        req.on('error', (e) => finish({ status: 0, headers: resHeaders, text, error: e.message }));
        if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
        req.end();
    });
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

/** Which of `needles` ({ label: value }) occur in a response's body or headers: [{ label, where }]. */
function leaks(res, needles) {
    const found = [];
    const headerText = Object.entries(res.headers || {}).map(([k, v]) => `${k}: ${[].concat(v).join(', ')}`).join('\n');
    for (const [label, value] of Object.entries(needles)) {
        if (!value) continue;
        if (res.text && res.text.includes(value)) found.push({ label, where: 'body' });
        if (headerText.includes(value)) found.push({ label, where: 'headers' });
    }
    return found;
}

/**
 * Every GET path to crawl: each GET route (and path-mounted handler) expanded with `values(name)`,
 * each also with `query` appended when given, plus `extra` (pages the route list shows only as '*').
 */
function getPaths(srv, values, { query = '', extra = [] } = {}) {
    const paths = new Set();
    for (const r of srv.routes) {
        if (!r.methods.includes('get') && !r.methods.includes('_all')) continue;
        for (const p of expand(r.path, values)) {
            paths.add(p);
            if (query && !p.includes('?')) paths.add(`${p}?${query}`);
        }
    }
    for (const p of extra) paths.add(p);
    return [...paths];
}

/**
 * The number of requests this repo's crawl asks at a time. The crawl asks GET_CONCURRENCY
 * requests at a time. This number is this repo's own measurement - the PR body of the change that
 * added this file carries the measurement behind them - and test/security-crawl-concurrency.test.js
 * measures the requests really in flight against it, so the claim cannot drift from the code again.
 * The write half of this suite is not asked here: it is a pool in test/security-secrets.test.js, and
 * that file names its number and counts its own requests in flight.
 */
const GET_CONCURRENCY = 12;

/**
 * The routes that hold the connection open on purpose: the event streams. A request to one of them
 * never ends, so the crawl counts it apart from the routes that answer. A request to any other
 * route that hangs is a bug in the app, not coverage, and the suite says so: without this list a
 * route that stopped answering could pass the crawl as if it had held the connection open.
 */
const LONG_LIVED = [/^\/api\/live-events(\?|$)/];

/**
 * The write routes that wait for a host this drill cannot reach: an outside service, an OAuth
 * call, a webhook forward. In the drill they never answer, so they are named here instead of
 * being counted as answers - a route that never answers has no body to read, so there is nothing
 * of it to leak either. A write to any other route that hangs fails the suite.
 */
const REMOTE_DEPENDENT = new Set([
    '/api/admin/config/:namespace/rollback',
    '/api/admin/media-tools/cookies',
    '/api/admin/media-tools/extra-args',
    '/api/admin/media-tools/test',
    '/api/admin/moderators',
    '/api/admin/moderators/:id',
    '/api/admin/money/actions/:id/resolve',
    '/api/admin/money/freeze',
    '/api/admin/storage/tiers/bulk-move',
    '/api/ai-viewers/bots/:id',
    '/api/ai-viewers/bots/:id/clear-memory',
    '/api/ai-viewers/resume',
    '/api/cam/settings',
    '/api/channels/:name/elements/:id/press',
    '/api/clips/:id',
    '/api/clips/:id/recut',
    '/api/coins/admin/grant',
    '/api/funds/goals/:id',
    '/api/i18n/translate',
    '/api/media/queue/:id/move',
    '/api/media/queue/:id/play',
    '/api/media/queue/:id/skip',
    '/api/mod/ban/:id',
    '/api/mod/ip-approval/:channelId/approve',
    '/api/mod/ip-approval/:channelId/deny',
    '/api/mod/tts-voice/:kind/:id',
    '/api/pastes/',
    '/api/pastes/screenshot',
    '/api/pastes/:slug/like',
    '/api/powerchat/webhook',
    '/api/restream/oauth/:platform/retry',
    '/api/robotstreamer/integration',
    '/api/robotstreamer/integration/login',
    '/api/robotstreamer/integration/validate',
    '/api/streams/agent/:id/rotate-link',
    '/api/streams/agent/:id/voice',
    '/api/streams/agent/schedules/:id',
    '/api/streams/channel/:username/follow',
    '/api/streams/:id/follow',
    '/api/streams/managed',
    '/api/themes/:id',
    '/api/thumbnails/generate/clip/:id',
    '/api/thumbnails/live/:streamId',
    '/api/vods/bulk-delete-old',
    '/internal/billing-events',
    '/internal/chat-context/auth',
    '/internal/chat-effects/ban',
    '/whep/agent/:id',
    '/whep/agent/:id/:resourceId',
]);

/** Is this route one that waits for a host this drill cannot reach? */
function isRemoteDependent(route) {
    return REMOTE_DEPENDENT.has(String(route));
}


/**
 * How long the crawl waits for an answer. It waits longer than the longest wait inside this app
 * (five seconds, for a service this app calls), because a route that waits for that service still
 * answers - it must not be mistaken for a route that never answers.
 */
const GET_TIMEOUT = 6000;

/** Does this path belong to a route that holds the connection open on purpose? */
function isLongLived(path) {
    return LONG_LIVED.some((re) => re.test(String(path)));
}

/**
 * GET every path as every person, a few requests at a time. `needlesFor(who)` names the values that
 * person must never see. Resolves { found: ['who: GET path → status carries label in its where'],
 * answered, heldOpen (requests to a route that holds the connection open on purpose), hung (requests
 * that hung on any other route, and are a bug rather than coverage), timedOut: [paths],
 * statuses: { '2xx': n, ... } }.
 */
async function crawlAll(srv, paths, people, needlesFor, { concurrency = GET_CONCURRENCY, timeoutMs = GET_TIMEOUT } = {}) {
    const found = [];
    const timedOut = new Set();
    const statuses = {};
    let answered = 0;
    // One queue across every person (the full matrix, same order of checks per request):
    // crawling person-by-person left most of the concurrency idle between people.
    const jobs = [];
    let asked = 0;
    let heldOpen = 0;
    const hung = [];
    const missed = [];
    for (const [who, headers] of Object.entries(people)) {
        const needles = needlesFor(who);
        for (const p of paths) jobs.push({ who, headers, needles, p });
    }
    await Promise.all(Array.from({ length: concurrency }, async () => {
        while (jobs.length) {
            const { who, headers, needles, p } = jobs.shift();
            asked++;
            let r;
            try {
                r = await srv.request('GET', p, { headers, timeoutMs });
            } catch (e) { r = { status: 0, text: '', headers: {} }; missed.push(who + ' GET ' + p); }
            if (r.status) answered++;
            if (r.timedOut) {
                timedOut.add(p);
                if (isLongLived(p)) heldOpen++;
                else hung.push(who + ' GET ' + p);
            }
            const cls = r.status ? `${String(r.status)[0]}xx` : 'none';
            statuses[cls] = (statuses[cls] || 0) + 1;
            for (const l of leaks(r, needles)) found.push(`${who}: GET ${p} → ${r.status} carries ${l.label} in its ${l.where}`);
        }
    }));
    return { found, answered, asked, heldOpen, hung, missed, timedOut: [...timedOut], statuses };
}

module.exports = { GET_CONCURRENCY, GET_TIMEOUT, LONG_LIVED, isLongLived, REMOTE_DEPENDENT, isRemoteDependent, REPO, ISSUER, tempEnv, seed, networkKeys, boot, makeRequest, listRoutes, expand, getPaths, crawlAll, captureLogs, leaks };
