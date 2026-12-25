'use strict';
/**
 * Arranging the dashboard's Overlays tab (server/me/arrange.js, plan card 51 UX-02): the live.overlays catalog, the
 * flag, and Live's thin calls to Network's /api/v1/me/layouts as the signed-in person.
 *
 * Network is an in-memory stub keyed by the bearer token and the device, so a layout reaches only the account and
 * the device that saved it. Sign-in is the real requireAuth on a Network JWT signed by a key made here (the session is
 * the ov_token cookie), so the token Network receives is checked against the one Live verified.
 *
 *   node test/me-arrange.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-arrange-'));
fs.writeFileSync(path.join(keyDir, 'network.pem'), keys.publicKey);
process.env.OV_NETWORK_PUBLIC_KEY = path.join(keyDir, 'network.pem');
process.env.OV_NETWORK_URL = 'https://openvibe.network';
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = () => {}; console.warn = () => {}; console.error = () => {};

const contracts = require('openvibe-contracts');
const uiLayout = require('openvibe-sdk/ui-layout');
const { createArrangeRouter, CATALOG } = require('../server/me/arrange');

const store = new Map();   // `${token}|${device}` -> the active layout
const calls = [];
let networkDown = false;
// Network can hold its next writes (the test releases them) so the order writes take effect in is the test's to see.
let holdWrites = 0;
const held = [];
async function fetchImpl(url, opts) {
    if (networkDown) throw new Error('connect ECONNREFUSED');
    if (opts.method !== 'GET' && holdWrites > 0) { holdWrites--; await new Promise((go) => held.push(go)); }
    const u = new URL(url);
    const token = String(opts.headers.Authorization).replace(/^Bearer /, '');
    calls.push({ method: opts.method, path: u.pathname, device: u.searchParams.get('device'), token, body: opts.body ? JSON.parse(opts.body) : null });
    const key = `${token}|${u.searchParams.get('device')}`;
    const answer = (status, body) => ({ status, json: async () => body });
    if (u.pathname === '/api/v1/me/layouts/live.overlays' && opts.method === 'GET') return store.has(key) ? answer(200, store.get(key)) : answer(404, { detail: 'no layout' });
    if (u.pathname === '/api/v1/me/layouts/live.overlays' && opts.method === 'PUT') { store.set(key, { id: 'lay_1', ...JSON.parse(opts.body).layout }); return answer(200, store.get(key)); }
    if (u.pathname === '/api/v1/me/layouts/live.overlays/reset' && opts.method === 'POST') return store.delete(key) ? answer(204) : answer(404, {});
    return answer(500, { detail: 'unexpected call' });
}

// Two people, each with a Network session Live verifies (RS256, the issuer above). One token per person for the run.
const SUBJECTS = { 1: 'usr_01J000000000000000000000A1', 2: 'usr_01J000000000000000000000A2' };
const TOKENS = Object.fromEntries(Object.entries(SUBJECTS).map(([n, subject_id]) => [n, jwt.sign({ sub: `6${n}`, username: `arranger${n}`, subject_id, role: 'user' },
    keys.privateKey, { algorithm: 'RS256', issuer: 'https://openvibe.network', expiresIn: 600 })]));
const app = express();
const arrived = [];   // what reached Live's router, in order
app.use('/api/me/arrange', (req, res, next) => { arrived.push(`${req.method} ${req.path}`); next(); });
app.use('/api/me/arrange', createArrangeRouter({ fetchImpl, networkUrl: () => 'http://network.test/' }));
// The same router with a Network slower than its caller waits: the caller gives up (abort) while Network goes on and
// keeps the write, as a real server does with a request whose client went away.
const slowFetch = (url, opts) => new Promise((ok, no) => {
    if (opts.signal) opts.signal.addEventListener('abort', () => no(opts.signal.reason));
    fetchImpl(url, opts).then(ok, no);
});
app.use('/api/me/slow-arrange', (req, res, next) => { arrived.push(`${req.method} ${req.path}`); next(); });
app.use('/api/me/slow-arrange', createArrangeRouter({ fetchImpl: slowFetch, networkUrl: () => 'http://network.test/', answerMs: 5 }));
// The same router with a Network whose read answers 200 but whose body is not a layout: cut off mid-way (the connection
// reset while it was read), or JSON of another shape. `oddRead` is the body's json(); null: Network as above.
let oddRead = null;
app.use('/api/me/odd-arrange', createArrangeRouter({ networkUrl: () => 'http://network.test/',
    fetchImpl: (url, opts) => (oddRead && opts.method === 'GET' ? Promise.resolve({ status: 200, json: oddRead }) : fetchImpl(url, opts)) }));

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet(`  ok   ${name}`); } catch (err) { failures++; quiet(`  FAIL ${name}\n       ${err && err.stack || err}`); }
    finally { holdWrites = 0; while (held.length) held.shift()(); }   // a failed check leaves nothing waiting at Network
}
const layoutFor = (device, change = () => {}) => { const l = uiLayout.applyDefaults(CATALOG, device); change(l); return l; };
// Each write names the page that pressed it and a number that grows with each press (server/me/arrange.js).
const WRITER = 'page-one-0001';
let seqNow = 1000;
const stamp = (over = {}) => ({ writer: WRITER, seq: ++seqNow, ...over });
const until = async (ok) => { for (let i = 0; i < 20000 && !ok(); i++) await new Promise(setImmediate); assert.ok(ok()); };
const part = (l, id) => l.parts.find((p) => p.id === id);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    for (const n of Object.keys(SUBJECTS)) {
        await db.run(`INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (${600 + Number(n)}, 'arranger${n}', 'Arranger ${n}', 'x') ON CONFLICT DO NOTHING`);
        await db.run(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (${600 + Number(n)}, 'network', '6${n}', ?) ON CONFLICT DO NOTHING`, [SUBJECTS[n]]);
    }
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/me/arrange/live.overlays`;
    // A write names the account its page is signed in as (`user`, Live's id: 600 + n), unless the check says otherwise.
    const call = async (method, suffix, { as = 1, token = TOKENS[as], bearer, body, at = base } = {}) => {
        const headers = { cookie: `ov_token=${token}` };
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        if (body) headers['content-type'] = 'application/json';
        if (body && 'writer' in body && !('user' in body)) body = { ...body, user: 600 + as };
        const res = await fetch(at + suffix, { method, headers, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, data: res.status === 204 ? null : await res.json() };
    };
    try {
        await check('off by default: every route answers 404 and Network is never asked', async () => {
            delete process.env.LIVE_ARRANGE_OVERLAYS;
            for (const [m, s] of [['GET', '?device=phone'], ['PUT', '?device=phone'], ['POST', '/reset?device=phone']]) {
                assert.strictEqual((await call(m, s, { body: m === 'PUT' ? { layout: layoutFor('phone'), ...stamp() } : m === 'POST' ? stamp() : undefined })).status, 404);
            }
            assert.strictEqual(calls.length, 0);
        });
        process.env.LIVE_ARRANGE_OVERLAYS = '1';

        await check('the catalog is a valid ui.surface@1 whose default is the tab as it is today', async () => {
            assert.ok(contracts.validate('ui.surface@1', CATALOG).valid);
            for (const device of CATALOG.devices) {
                const d = layoutFor(device);
                assert.deepStrictEqual(uiLayout.validate(CATALOG, d), { ok: true, reasons: [] });
                assert.deepStrictEqual(d.parts.map((p) => p.id), ['guide', 'chat', 'viewers', 'alerts', 'stream', 'scenes']);
            }
            assert.ok(CATALOG.parts.every((p) => !p.pressed), 'a card is never a command');
        });

        await check('the dashboard marks exactly these cards, all on the Overlays tab', async () => {
            const js = fs.readFileSync(path.join(__dirname, '../public/js/dashboard.js'), 'utf8');
            const html = fs.readFileSync(path.join(__dirname, '../public/fragments/dashboard.html'), 'utf8');
            const map = JSON.parse(`{${/_DASH_ARRANGE_PARTS = \{([^}]*)\}/.exec(js)[1].replace(/(\w+):/g, '"$1":').replace(/'/g, '"')}}`);
            assert.deepStrictEqual(Object.keys(map), CATALOG.parts.map((p) => p.id));
            const tab = /overlays:\s*\[([^\]]*)\]/.exec(js)[1];
            for (const id of Object.values(map)) { assert.ok(html.includes(`id="${id}"`), id); assert.ok(tab.includes(`'${id}'`), id); }
        });

        await check('a fresh account reads the default (layout null) with the catalog', async () => {
            const r = await call('GET', '?device=phone', { as: 1 });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.data.layout, null);
            assert.strictEqual(r.data.catalog.id, 'live.overlays');
            assert.deepStrictEqual(calls.at(-1), { method: 'GET', path: '/api/v1/me/layouts/live.overlays', device: 'phone', token: TOKENS[1], body: null });
            // Never cached, the default included: a cached copy made the read after a reload wait behind a Save still on
            // its way to the same URL (Chrome's cache lock; dashboard-arrange-chrome 3c).
            const raw = await fetch(`${base}?device=phone`, { headers: { cookie: `ov_token=${TOKENS[1]}` } });
            assert.match(String(raw.headers.get('cache-control')), /no-store/);
        });

        await check('it needs a device and a Network session, not a Live API token', async () => {
            const before = calls.length;
            assert.strictEqual((await call('GET', '')).status, 400);
            assert.strictEqual((await call('GET', '?device=watch')).status, 400);
            assert.strictEqual((await call('GET', '?device=phone', { token: '', bearer: 'hbt_abc' })).status, 401);
            assert.strictEqual((await call('GET', '?device=phone', { bearer: 'hbt_abc' })).status, 401, 'an API token, even beside a session cookie');
            assert.strictEqual(calls.length, before);
        });

        const mine = layoutFor('phone', (l) => { part(l, 'guide').visible = false; part(l, 'alerts').place.y = 0; part(l, 'guide').place.y = 6; });
        await check('Save keeps it for that person on that device only', async () => {
            const r = await call('PUT', '?device=phone', { as: 2, body: { layout: mine, ...stamp() } });
            assert.strictEqual(r.status, 200, JSON.stringify(r.data));
            assert.deepStrictEqual(calls.at(-1).body, { catalog: CATALOG, layout: mine });
            assert.strictEqual(calls.at(-1).token, TOKENS[2]);
            assert.strictEqual(part((await call('GET', '?device=phone', { as: 2 })).data.layout, 'guide').visible, false);
            assert.strictEqual((await call('GET', '?device=phone', { as: 1 })).data.layout, null, 'another account');
            assert.strictEqual((await call('GET', '?device=computer', { as: 2 })).data.layout, null, 'another device');
        });

        await check('a layout that is not valid is refused here in plain words, and Network is not asked', async () => {
            const before = calls.length;
            const bad = [
                layoutFor('phone', (l) => { l.parts.push({ ...part(l, 'chat'), id: 'wallet' }); }),
                layoutFor('phone', (l) => { l.name = 'see https://example.com'; }),
                layoutFor('phone', (l) => { part(l, 'chat').place.w = 1; }),
                layoutFor('phone', (l) => { part(l, 'chat').place.x = 1; }),
            ];
            for (const layout of bad) {
                const r = await call('PUT', '?device=phone', { as: 2, body: { layout, ...stamp() } });
                assert.strictEqual(r.status, 422, JSON.stringify(layout));
                assert.ok(r.data.error && r.data.reasons.length, JSON.stringify(r.data));
            }
            const r = await call('PUT', '?device=computer', { as: 2, body: { layout: mine, ...stamp() } });
            assert.strictEqual(r.status, 422);
            assert.match(r.data.error, /phone/);
            assert.strictEqual(calls.length, before);
        });

        await check('no card may cover another: the tab is one column, so its order is the one shown, read and tabbed', async () => {
            // The review's case: Arrow Up on Chat (y 2) put it at y 1, over half of the guide (y 0-1), and it was kept.
            const before = calls.length;
            for (const device of CATALOG.devices) {
                const over = layoutFor(device, (l) => { part(l, 'chat').place.y = 1; });
                const v = uiLayout.validate(CATALOG, over);
                assert.strictEqual(v.ok, false, `${device}: Chat over the guide is refused`);
                assert.match(v.reasons.join(' '), /Chat on your stream covers How to add an overlay/);
                const r = await call('PUT', `?device=${device}`, { as: 2, body: { layout: over, ...stamp() } });
                assert.strictEqual(r.status, 422, JSON.stringify(r.data));
                assert.match(r.data.error, /covers/);
            }
            assert.strictEqual(calls.length, before, 'Network is not asked');
            // A hidden card covers nothing, so hiding one and moving another into its place still saves.
            const hidden = layoutFor('computer', (l) => { part(l, 'guide').visible = false; part(l, 'chat').place.y = 0; });
            assert.deepStrictEqual(uiLayout.validate(CATALOG, hidden), { ok: true, reasons: [] });
        });

        await check('Network gets only the session Live verified, never another credential beside it', async () => {
            // requireAuth reads "Bearer " (that case) and then the cookie; a lowercase "bearer" header is not a credential
            // it checks. It used to be what personToken() forwarded: person 2's (or anyone's) unchecked token, under
            // person 1's verified sign-in.
            const res = await fetch(`${base}?device=computer`, { headers: { cookie: `ov_token=${TOKENS[1]}`, authorization: `bearer ${TOKENS[2]}` } });
            assert.strictEqual(res.status, 200);
            assert.strictEqual(calls.at(-1).token, TOKENS[1], 'the verified cookie session, not the unverified header');
            const raw = await fetch(`${base}?device=computer`, { headers: { cookie: `ov_token=${TOKENS[1]}`, authorization: 'bearer not-a-token' } });
            assert.strictEqual(raw.status, 200);
            assert.strictEqual(calls.at(-1).token, TOKENS[1]);
            // And a request whose only credential fails verification never reaches Network.
            const n = calls.length;
            assert.strictEqual((await call('GET', '?device=computer', { token: 'tok-forged' })).status, 401);
            assert.strictEqual(calls.length, n);
        });

        await check('Reset to default clears that device, and a second reset is still fine', async () => {
            assert.strictEqual((await call('POST', '/reset?device=phone', { as: 2, body: stamp() })).status, 204);
            assert.strictEqual(calls.at(-1).path, '/api/v1/me/layouts/live.overlays/reset');
            assert.strictEqual((await call('GET', '?device=phone', { as: 2 })).data.layout, null);
            assert.strictEqual((await call('POST', '/reset?device=phone', { as: 2, body: stamp() })).status, 204);
        });

        await check('a write carries its order (the page and its press), or it is refused before Network is asked', async () => {
            const n = calls.length;
            for (const order of [{}, { writer: WRITER }, { seq: 5 }, { writer: 'short', seq: 5 }, { writer: WRITER, seq: 0 }, { writer: WRITER, seq: 1.5 }, { writer: 'a/b/c/d/e/f', seq: 5 }]) {
                assert.strictEqual((await call('PUT', '?device=tablet', { as: 1, body: { layout: layoutFor('tablet'), ...order } })).status, 400, JSON.stringify(order));
                assert.strictEqual((await call('POST', '/reset?device=tablet', { as: 1, body: order })).status, 400, JSON.stringify(order));
            }
            assert.strictEqual(calls.length, n);
        });

        // The review's case (dashboard-arrange-chrome::reload-both-orders-and-502 drives it in Chrome): Save, a reload,
        // then Reset. Whichever way round the older Save arrives, Network ends at the Reset, the newest press.
        await check('reload-both-orders: a Save still at Network when the Reset comes goes first, and the Reset waits for it', async () => {
            const hidden = layoutFor('computer', (l) => { part(l, 'alerts').visible = false; });
            const save = stamp();
            const n = calls.length;
            holdWrites = 1;
            const older = call('PUT', '?device=computer', { as: 1, body: { layout: hidden, ...save } });
            await until(() => held.length === 1);
            const again = call('PUT', '?device=computer', { as: 1, body: { layout: hidden, ...save } });   // the reload sends it again
            const seen = arrived.length;
            const reset = call('POST', '/reset?device=computer', { as: 1, body: stamp() });
            await until(() => arrived.slice(seen).some((x) => x.endsWith('/reset')));
            // Turns enough for the Reset to reach Network had it not waited (it did, before: PR #1708's review).
            for (let i = 0; i < 3000 && !calls.slice(n).some((c) => c.path.endsWith('/reset')); i++) await new Promise(setImmediate);
            assert.ok(!calls.slice(n).some((c) => c.path.endsWith('/reset')), 'the Reset has not reached Network while the Save is there');
            held.shift()();
            assert.strictEqual((await older).status, 200);
            assert.strictEqual((await again).status, 200, 'the same press sent again is still that press');
            assert.strictEqual((await reset).status, 204);
            assert.deepStrictEqual(calls.slice(n).map((c) => `${c.method} ${c.path.split('/').pop()}`), ['PUT live.overlays', 'PUT live.overlays', 'POST reset']);
            assert.strictEqual((await call('GET', '?device=computer', { as: 1 })).data.layout, null, 'Network ends at the default');
        });

        await check('reload-both-orders: a Save that reaches Live after a newer Reset from the same page is refused, not sent', async () => {
            const hidden = layoutFor('computer', (l) => { part(l, 'alerts').visible = false; });
            const save = stamp();
            assert.strictEqual((await call('PUT', '?device=computer', { as: 1, body: { layout: hidden, ...save } })).status, 200);
            assert.strictEqual((await call('POST', '/reset?device=computer', { as: 1, body: stamp() })).status, 204);
            const n = calls.length;
            const late = await call('PUT', '?device=computer', { as: 1, body: { layout: hidden, ...save } });
            assert.strictEqual(late.status, 409);
            assert.strictEqual(late.data.stale, true);
            assert.strictEqual(calls.length, n, 'Network is not asked');
            assert.strictEqual((await call('GET', '?device=computer', { as: 1 })).data.layout, null, 'still the default');
            // Another page (another tab or device) is not ordered against this one, and another person never is.
            assert.strictEqual((await call('PUT', '?device=computer', { as: 1, body: { layout: hidden, ...stamp({ writer: 'page-two-0002', seq: 5 }) } })).status, 200);
            assert.strictEqual((await call('PUT', '?device=computer', { as: 2, body: { layout: hidden, ...save } })).status, 200);
            assert.strictEqual((await call('POST', '/reset?device=computer', { as: 1, body: stamp() })).status, 204);
            assert.strictEqual((await call('POST', '/reset?device=computer', { as: 2, body: stamp() })).status, 204);
        });

        // A page left open as person 1 while this browser signed in as person 2 in another tab: the shared session is
        // person 2's, so a retry (or a press) from that page used to be kept in person 2's account.
        await check('a write from a page signed in as another account is refused and never reaches Network', async () => {
            const theirs = layoutFor('tablet', (l) => { part(l, 'chat').visible = false; });
            assert.strictEqual((await call('PUT', '?device=tablet', { as: 2, body: { layout: theirs, ...stamp({ writer: 'page-two-0002' }) } })).status, 200);
            const n = calls.length;
            const mine1 = layoutFor('tablet', (l) => { part(l, 'scenes').visible = false; });
            const put = await call('PUT', '?device=tablet', { as: 2, body: { layout: mine1, ...stamp(), user: 601 } });
            assert.strictEqual(put.status, 409, JSON.stringify(put.data));
            assert.strictEqual(put.data.other_account, true);
            const reset = await call('POST', '/reset?device=tablet', { as: 2, body: { ...stamp(), user: 601 } });
            assert.strictEqual(reset.status, 409);
            assert.strictEqual(reset.data.other_account, true);
            for (const user of [undefined, '', null, {}, [601]]) {
                const body = { layout: mine1, ...stamp() }; body.user = user;
                assert.strictEqual((await call('PUT', '?device=tablet', { as: 2, body })).status, 400, `a write that names no account: ${JSON.stringify(user)}`);
            }
            assert.strictEqual(calls.length, n, 'Network is not asked');
            const kept = (await call('GET', '?device=tablet', { as: 2 })).data.layout;
            assert.strictEqual(part(kept, 'chat').visible, false, 'person 2 keeps their own arrangement');
            assert.notStrictEqual(part(kept, 'scenes').visible, false, 'and never gets person 1\'s');
            assert.strictEqual((await call('GET', '?device=tablet', { as: 1 })).data.layout, null, 'person 1 is untouched too');
            assert.strictEqual((await call('POST', '/reset?device=tablet', { as: 2, body: stamp() })).status, 204);
        });

        // Network slower than Live waits: the Save is answered 502 and Network goes on and keeps it. The Reset pressed
        // after it used to reach Network at once, before that Save landed, so the account ended at the Save.
        await check('a Save Network is slow to answer is answered 502, and the next write waits for Network to finish it', async () => {
            const slow = `http://127.0.0.1:${server.address().port}/api/me/slow-arrange/live.overlays`;
            const hidden = layoutFor('phone', (l) => { part(l, 'viewers').visible = false; });
            const n = calls.length;
            holdWrites = 1;
            const save = await call('PUT', '?device=phone', { as: 1, at: slow, body: { layout: hidden, ...stamp() } });
            assert.strictEqual(save.status, 502, 'the caller hears that the outcome is not known');
            assert.strictEqual(held.length, 1, 'Network still has the Save');
            const seen = arrived.length;
            const reset = call('POST', '/reset?device=phone', { as: 1, at: slow, body: stamp() });
            await until(() => arrived.slice(seen).some((x) => x.endsWith('/reset')));
            for (let i = 0; i < 3000 && !calls.slice(n).some((c) => c.path.endsWith('/reset')); i++) await new Promise(setImmediate);
            assert.ok(!calls.slice(n).some((c) => c.path.endsWith('/reset')), 'the Reset has not reached Network while the Save is there');
            held.shift()();
            assert.strictEqual((await reset).status, 204);
            assert.deepStrictEqual(calls.slice(n).map((c) => `${c.method} ${c.path.split('/').pop()}`), ['PUT live.overlays', 'POST reset']);
            assert.strictEqual((await call('GET', '?device=phone', { as: 1 })).data.layout, null, 'Network ends at the default: the newest press');
        });

        // An error read as none: the read used to answer { layout: null } (the default), so the tab drew the default
        // over the person's saved arrangement and offered Arrange on it, where a Save replaces what they have.
        await check('a read Network answers 200 with no layout Live can read is a 502, never "nothing saved"', async () => {
            const odd = `http://127.0.0.1:${server.address().port}/api/me/odd-arrange/live.overlays`;
            const kept = layoutFor('phone', (l) => { part(l, 'viewers').visible = false; });
            assert.strictEqual((await call('PUT', '?device=phone', { as: 1, at: odd, body: { layout: kept, ...stamp() } })).status, 200);
            const bodies = {
                'a body cut off': async () => { throw new TypeError('terminated'); },
                'an empty object': async () => ({}),
                'a list': async () => [kept],
                'null': async () => null,
                'parts that are not a list': async () => ({ ...kept, parts: 'guide' }),
            };
            try {
                for (const [name, json] of Object.entries(bodies)) {
                    oddRead = json;
                    const r = await call('GET', '?device=phone', { as: 1, at: odd });
                    assert.strictEqual(r.status, 502, `${name}: ${JSON.stringify(r.data).slice(0, 120)}`);
                    assert.ok(!('layout' in r.data), `${name}: no layout is claimed`);
                }
            } finally { oddRead = null; }
            const r = await call('GET', '?device=phone', { as: 1, at: odd });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(part(r.data.layout, 'viewers').visible, false, 'a layout Network sends whole is read as before');
            assert.strictEqual((await call('POST', '/reset?device=phone', { as: 1, at: odd, body: stamp() })).status, 204);
        });

        await check('Network away: a plain 502, never a crash', async () => {
            networkDown = true;
            try {
                const r = await call('GET', '?device=phone');
                assert.strictEqual(r.status, 502);
                assert.match(r.data.error, /did not answer/);
            } finally { networkDown = false; }
        });
    } finally {
        server.close();
        fs.rmSync(keyDir, { recursive: true, force: true });
    }
    if (failures) { quiet(`me-arrange: ${failures} failed`); process.exit(1); }
    quiet('me-arrange: all checks passed');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
