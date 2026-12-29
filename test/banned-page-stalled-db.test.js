'use strict';
/**
 * OPS-06: the ban page and its Continue button no longer hang on a stalled database, and never let a visitor
 * through on a ban they could not read.
 *
 * The site-wide ban check already gives up after BAN_CHECK_WAIT_MS and refuses with a 503, but it always lets
 * /banned through (the ban page must render on a banned network). GET /banned and POST /banned/continue then read
 * the network ban again, without a time limit: a stalled pool held them, and a failed read counted as "no ban",
 * so Continue cleared the sticky ban cookie and answered ok. Both now use the same time-limited read and answer
 * "try again" (503, no-store, Retry-After) when the ban cannot be verified, and Continue keeps the cookie.
 *
 *   node test/banned-page-stalled-db.test.js
 */
const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

const hang = () => new Promise(() => {});
const LIMIT_MS = 4000;   // the read gives up after 0.9 s; well under the 5 s a stalled pool waits for a connection

async function timed(server, method, path, opts = {}) {
    const started = Date.now();
    const r = await server.request(method, path, { timeoutMs: 8000, ...opts });
    r.took = Date.now() - started;
    assert.ok(!r.timedOut, `${method} ${path} answered while the ban read could not be verified`);
    assert.ok(r.took < LIMIT_MS, `${method} ${path} waited ${r.took} ms on the ban read`);
    return r;
}

function assertTryAgain(r, label) {
    assert.equal(r.status, 503, `${label}: an unverified ban answers "try again" (got ${r.status})`);
    assert.equal(r.headers['cache-control'], 'no-store', `${label}: never cached`);
    assert.ok(r.headers['retry-after'], `${label}: says when to retry`);
}


/**
 * The test instance is a restore drill: it refuses every POST before any route, and every socket but its own. So
 * Continue is the real handler of the booted app, called with a request carrying the sticky ban cookie and a
 * response that records what it answers.
 */
function continueCaller(app) {
    const layer = app._router.stack.find((l) => l.route && l.route.path === '/banned/continue' && l.route.methods.post);
    assert.ok(layer, 'POST /banned/continue is a route of the app');
    const handle = layer.route.stack[layer.route.stack.length - 1].handle;
    const request = (method, p, { cookies = {}, headers = {}, timeoutMs = 4000 } = {}) => new Promise((resolve) => {
        const out = { status: 200, headers: {}, cleared: [], text: '' };
        const timer = setTimeout(() => resolve({ ...out, timedOut: true }), timeoutMs);
        const req = { method, path: p, url: p, originalUrl: p, ip: '127.0.0.1', headers, cookies, query: {}, get: () => undefined, header: () => undefined };
        const res = {
            headersSent: false,
            status(code) { out.status = code; return res; },
            set(h) { for (const [k, v] of Object.entries(h)) out.headers[k.toLowerCase()] = String(v); return res; },
            type() { return res; },
            clearCookie(name) { out.cleared.push(name); return res; },
            cookie() { return res; },
            json(body) { return res.send(JSON.stringify(body)); },
            send(text) { res.headersSent = true; clearTimeout(timer); resolve({ ...out, text: String(text) }); return res; },
        };
        Promise.resolve(handle(req, res, (err) => res.status(500).send(String(err)))).catch((err) => res.status(500).send(String(err)));
    });
    return { request };
}

async function run() {
    const temp = crawl.tempEnv('banned-page-stalled-db');
    try {
        const keys = crawl.networkKeys(temp);
        const server = await crawl.boot(temp, keys.env);
        const continueApp = continueCaller(server.app);
        const db = require('../server/db/database');
        const realGetIpBan = db.getIpBan;
        const real = { get: db.get, getUserById: db.getUserById, forgiveBan: db.forgiveBan };
        const restore = () => { db.getIpBan = realGetIpBan; Object.assign(db, real); };
        const sticky = { ov_banned: '1', ov_banned_name: 'Someone' };

        for (const [label, read] of [
            ['the ban read hangs', hang],
            ['the ban read fails', async () => { throw new Error('connection refused'); }],
        ]) {
            db.getIpBan = read;
            const page = await timed(server, 'GET', '/banned', { headers: { Cookie: 'ov_banned=1' } });
            assertTryAgain(page, `GET /banned (${label})`);
            assert.match(page.text, /try again/i, `GET /banned (${label}) says to try again`);
            assert.doesNotMatch(page.text, /you are banned/i, `GET /banned (${label}) does not guess`);

            const cont = await timed(continueApp, 'POST', '/banned/continue', { cookies: sticky });
            assertTryAgain(cont, `POST /banned/continue (${label})`);
            assert.equal(JSON.parse(cont.text).ok, false, `POST /banned/continue (${label}) is not ok`);
            assert.deepEqual(cont.cleared, [], `POST /banned/continue (${label}) keeps the ban cookie`);
        }

        // A ban that answers within the limit: the page shows it.
        db.getIpBan = () => new Promise((resolve) => setTimeout(resolve, 100, { id: 1, ip_address: '127.0.0.1', reason: 'slow but on time', user_id: null }));
        const banned = await timed(server, 'GET', '/banned');
        assert.equal(banned.status, 403, 'a ban read in time renders the ban page');
        assert.match(banned.text, /You are banned from OpenVibe\.Live\./);
        assert.match(banned.text, /slow but on time/);

        // No ban, answered in time, and the real read: Continue still clears a stray cookie and answers ok.
        for (const read of [() => new Promise((resolve) => setTimeout(resolve, 100, null)), realGetIpBan]) {
            db.getIpBan = read;
            const cont = await timed(continueApp, 'POST', '/banned/continue', { cookies: sticky });
            assert.equal(cont.status, 200, `no ban: Continue answers (got ${cont.status} ${cont.text})`);
            assert.deepEqual(JSON.parse(cont.text), { ok: true, name: null, lifted: 0 });
            assert.ok(cont.cleared.length >= 1, 'no ban: Continue clears the stray cookie');
        }
        db.getIpBan = realGetIpBan;

        // A signed-in visitor (a banned account is signed in when the app sends it here): the user behind the token
        // is read from the database as well. That read hung the page on a stalled pool and, when it failed, its
        // rejection escaped the handler, so neither route ever answered and Continue sat at "Lifting the ban…".
        const signedIn = `ov_token=${keys.sign({ sub: '4242', id: 4242, username: 'signedin' })}`;
        const bearer = { authorization: `Bearer ${keys.sign({ sub: '4242', id: 4242, username: 'signedin' })}` };
        for (const [label, read] of [
            ['the user read hangs', hang],
            ['the user read fails', async () => { throw new Error('connection refused'); }],
        ]) {
            db.get = read;
            for (const ipRead of [realGetIpBan, read]) {
                db.getIpBan = ipRead;
                const page = await timed(server, 'GET', '/banned', { headers: { Cookie: `${signedIn}; ov_banned=1` } });
                assertTryAgain(page, `GET /banned signed in (${label})`);
                const cont = await timed(continueApp, 'POST', '/banned/continue', { cookies: sticky, headers: bearer });
                assertTryAgain(cont, `POST /banned/continue signed in (${label})`);
                assert.equal(JSON.parse(cont.text).ok, false, `POST /banned/continue signed in (${label}) is not ok`);
                assert.deepEqual(cont.cleared, [], `POST /banned/continue signed in (${label}) keeps the ban cookie`);
            }
            restore();
        }

        // The ban is read, but lifting it, or reading whose ban it is, fails: Continue says so and keeps the ban
        // cookies, so "Try again" lifts it. It used to clear them first, and the retry then answered "lifted" for a
        // ban still on record (nothing left to say whose it was).
        const bannedUser = { id: 77, username: 'banned77', display_name: 'Banned', is_banned: 1, role: 'user' };
        const onIpBan = () => Promise.resolve({ id: 9, ip_address: '127.0.0.1', reason: 'x', user_id: 77, stream_id: null });
        // The browser that saw the ban page signed in as account 77 (Continue lifts only the banned person's own ban).
        const secret = String(require('../server/config').jwt.secret || '');
        const ownCookies = { ...sticky, ov_banned_uid: `77.${require('crypto').createHmac('sha256', secret).update('ban:77').digest('base64url')}` };
        for (const [label, setup, status] of [
            ['the lift fails', () => { db.getUserById = async () => ({ ...bannedUser }); db.forgiveBan = async () => { throw new Error('write failed'); }; }, 500],
            ['the subject read fails', () => { db.getUserById = async () => { throw new Error('connection refused'); }; }, 503],
            ['the subject read hangs', () => { db.getUserById = hang; }, 503],
        ]) {
            db.getIpBan = onIpBan;
            setup();
            const cont = await timed(continueApp, 'POST', '/banned/continue', { cookies: ownCookies });
            assert.equal(cont.status, status, `POST /banned/continue (${label}): got ${cont.status} ${cont.text}`);
            assert.equal(JSON.parse(cont.text).ok, false, `POST /banned/continue (${label}) is not ok`);
            assert.deepEqual(cont.cleared, [], `POST /banned/continue (${label}) keeps the ban cookies`);
            restore();
        }

        // And a lift that works still clears them and answers ok.
        db.getIpBan = onIpBan;
        db.getUserById = async () => ({ ...bannedUser });
        db.forgiveBan = async () => { db.getIpBan = realGetIpBan; return [{ ip_address: '127.0.0.1' }]; };
        const lifted = await timed(continueApp, 'POST', '/banned/continue', { cookies: ownCookies });
        assert.equal(lifted.status, 200, `a lift that works answers ok (got ${lifted.status} ${lifted.text})`);
        assert.equal(JSON.parse(lifted.text).ok, true);
        assert.ok(lifted.cleared.includes('ov_banned'), 'a lift that works clears the ban cookie');
        restore();
        console.log('ban page and Continue with a stalled or failing database: checks passed');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
