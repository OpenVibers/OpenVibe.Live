'use strict';
/**
 * Edges of the restream sheet's "signed in" proof (public/js/restream-link-proof.js, plan 66), against the real routes
 * and the real sheet code (public/js/broadcast-workspace.js in a VM, its api() calling them):
 *
 *   - a link disconnected elsewhere (another tab, the phone) while the sheet was open, then signed in again from the
 *     sheet: the new row starts at generation 1 again; the answer used to be dropped as "an earlier window's" and
 *     the sheet said "the window closed before it finished" for a sign-in that worked;
 *   - the signed-in account switched while /oauth/status was on its way: the answer (the previous account's) was
 *     stamped as the new account's, became its baseline, and the new account's real sign-in was dropped the same way;
 *   - two status answers out of order (a slow poll answering after the sign-in's own reload): the older answer
 *     replaced the newer one and the sheet went back to "Linked before" right after a sign-in.
 *   node --import ./test/helpers/pg-preload.mjs test/restream-fresh-link-edges.test.js
 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');
const express = require('express');
const log = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) { req.user = u; req.authSource = 'network'; return next(); }
    return res.status(401).json({ error: 'Authentication required' });
};
auth.optionalAuth = async (req, res, next) => { next(); };
const restreamRoutes = require('../server/streaming/restream-routes');

const jsonRes = (body, status = 200) => ({
    ok: status >= 200 && status < 300, status, statusText: 'OK',
    text: async () => JSON.stringify(body), json: async () => body,
});
let tokenN = 0;
global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u === 'https://oauth2.googleapis.com/token') {
        tokenN++;
        return jsonRes({ access_token: `yt-access-${tokenN}`, refresh_token: `yt-refresh-${tokenN}`, expires_in: 3600, scope: 'https://www.googleapis.com/auth/youtube', token_type: 'Bearer' });
    }
    if (u.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
        return jsonRes({ items: [{ id: 'UC_EDGE_1', snippet: { title: 'Edge Channel', customUrl: '@edge' } }] });
    }
    if (u.startsWith('https://www.googleapis.com/youtube/v3/liveStreams')) {
        if (String(opts.method || 'GET').toUpperCase() === 'POST') {
            return jsonRes({ id: 'yt-stream-1', cdn: { ingestionType: 'rtmp', ingestionInfo: { ingestionAddress: 'rtmp://a.rtmp.youtube.com/live2', streamName: 'yt-key-1' } } });
        }
        return jsonRes({ items: [] });
    }
    throw new Error(`unexpected fetch ${u}`);
};

function callbackMessage(html) {
    const m = /Object\.assign\(\{ type: 'restream-oauth' \}, (\{.*?\})\);/s.exec(html);
    assert.ok(m, 'the callback page carries its message');
    return { type: 'restream-oauth', ...JSON.parse(m[1]) };
}

let server;
(async () => {
    await db.initDb();
    const raw = db.getDb();
    for (const id of [961, 962]) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${id}, 'fe${id}', 'edge ${id}', 'fe${id}@x', 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run();
        await db.ensureChannel(id);
        await db.run('DELETE FROM restream_destinations WHERE user_id = ?', [id]);
        await db.run('DELETE FROM platform_connections WHERE user_id = ?', [id]);
    }
    const slots = {};
    for (const id of [961, 962]) {
        const chan = await db.getChannelByUserId(id);
        slots[id] = Number((await db.createManagedStream({ user_id: id, channel_id: chan.id, slug: `e${id}-${Date.now()}`, title: 'Edge slot', stream_key: `key-fe-${id}-${Date.now()}` })).lastInsertRowid);
    }
    await db.setSetting('google_client_id', 'test-google-client');
    await db.setSetting('google_client_secret', 'test-google-secret');

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const jar = {};
        for (const part of String(req.headers.cookie || '').split(';')) {
            const i = part.indexOf('=');
            if (i > 0) jar[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
        }
        req.cookies = jar;
        next();
    });
    app.use('/api/restream', restreamRoutes);
    server = http.createServer(app).listen(0);
    const port = server.address().port;
    const call = (method, p, { user = 0, cookie = '', body = null } = {}) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request({ port, path: p, method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}), ...(cookie ? { cookie } : {}) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* html */ } resolve({ status: res.statusCode, text, json }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
    const startAndCallback = async (user) => {
        const res = await new Promise((resolve) => http.get({ port, path: `/api/restream/oauth/youtube/start?managed_stream_id=${slots[user]}`, headers: { 'x-test-user': String(user) } }, resolve));
        res.resume();
        assert.strictEqual(res.statusCode, 302);
        const state = new URL(res.headers.location).searchParams.get('state');
        const cookie = (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
        const cb = await call('GET', `/api/restream/oauth/youtube/callback?code=c&state=${encodeURIComponent(state)}`, { cookie });
        assert.strictEqual(cb.status, 200, cb.text);
        return callbackMessage(cb.text);
    };

    const wsSrc = fs.readFileSync(path.join(__dirname, '../public/js/broadcast-workspace.js'), 'utf8');
    const proofSrc = fs.readFileSync(path.join(__dirname, '../public/js/restream-link-proof.js'), 'utf8');
    const box = { innerHTML: '', style: {}, insertAdjacentHTML() {} };
    const listeners = {};
    const toasts = [];
    let poll = null, popup = null, signedInAs = 961;
    let holdStatus = null; // when set, a status answer is fetched now but handed back only when the test says so
    const ctx = {
        window: {
            location: { origin: 'https://openvibe.live' },
            addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
            removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
            open() { popup = { closed: false }; return popup; },
        },
        document: {
            addEventListener() {},
            getElementById(id) { return id === 'ws-rs-connect' ? box : null; },
            querySelectorAll() { return []; },
        },
        localStorage: { getItem() { return null; }, setItem() {} },
        console,
        esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        toast: (msg, kind) => toasts.push({ msg, kind }),
        setInterval: (fn) => { poll = fn; return 1; },
        clearInterval: () => { poll = null; },
        api: async (p) => {
            const r = await call('GET', '/api' + p, { user: signedInAs });
            if (r.status >= 400) throw new Error(r.json?.error || 'failed');
            if (holdStatus && p === '/restream/oauth/status') { const gate = holdStatus; holdStatus = null; await gate.promise; }
            return r.json;
        },
    };
    ctx.window.window = ctx.window;
    vm.createContext(ctx);
    vm.runInContext(proofSrc, ctx);
    vm.runInContext(`${wsSrc}
;this.__ws = { _wsState, _wsLoadOAuthStatus, _wsRenderRestreamConnect, _wsConnectPlatform,
    setDests: (d) => { _wsRestreamDests = d; } };`, ctx);
    const ws = ctx.__ws;
    const flush = () => new Promise((r) => setImmediate(r));
    const settle = async () => { for (let i = 0; i < 20; i++) await flush(); };
    const send = (msg) => { for (const fn of (listeners.message || []).slice()) fn({ origin: 'https://openvibe.live', data: msg }); };
    const waiting = () => (listeners.message || []).length > 0;
    const gate = () => { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; };
    const as = (id) => { signedInAs = id; ctx.currentUser = { id, username: 'fe' + id }; };
    const render = async () => { await ws._wsLoadOAuthStatus(); ws._wsRenderRestreamConnect('youtube'); return box.innerHTML; };
    const giveUp = async () => { if (!waiting()) return; popup.closed = true; await poll(); await poll(); await settle(); };
    ws.setDests([]);

    // ── 1) Disconnected elsewhere while the sheet was open, then signed in again from the sheet.
    as(961); ws._wsState.selectedId = slots[961];
    await startAndCallback(961); await startAndCallback(961); await startAndCallback(961);
    let html = await render();
    assert.ok(/Linked before/.test(html), html);
    assert.ok((await db.getPlatformConnection(961, 'youtube')).generation >= 3);
    assert.strictEqual((await call('DELETE', '/api/restream/oauth/youtube/connection', { user: 961 })).status, 200, 'unlinked in another tab');
    toasts.length = 0;
    ws._wsConnectPlatform('youtube');
    const relinked = await startAndCallback(961);
    assert.strictEqual(relinked.generation, 1, 'the new row starts again at generation 1');
    send(relinked);
    await settle();
    assert.ok(!waiting(), 'the sign-in that came back finishes the sheet');
    assert.ok(toasts.some((t) => /Signed in to youtube as Edge Channel/.test(t.msg)), JSON.stringify(toasts));
    assert.ok(/Signed in as Edge Channel at /.test(box.innerHTML), 'and is shown as this sign-in: ' + box.innerHTML);
    await giveUp();

    // The same with the message lost: the poll finds the new row.
    for (let i = 0; i < 3; i++) await startAndCallback(961);
    await render();
    await call('DELETE', '/api/restream/oauth/youtube/connection', { user: 961 });
    toasts.length = 0;
    ws._wsConnectPlatform('youtube');
    await startAndCallback(961);
    popup.closed = true;
    await poll();
    await settle();
    assert.ok(!toasts.some((t) => /closed before it finished/.test(t.msg)), 'not "closed before it finished": ' + JSON.stringify(toasts));
    assert.ok(/Signed in as Edge Channel at /.test(box.innerHTML), box.innerHTML);
    await giveUp();

    // ── 2) The account switched while /oauth/status was on its way: the earlier account's answer is not the new
    // account's baseline.
    for (let i = 0; i < 3; i++) await startAndCallback(961);
    as(961);
    let g = gate(); holdStatus = g;
    const loading = ws._wsLoadOAuthStatus();
    await settle();
    as(962);                    // another account signs in on this page; 961's answer is still on its way
    g.release(); await loading;
    toasts.length = 0;
    ws._wsConnectPlatform('youtube');
    const other = await startAndCallback(962);
    send(other);
    await settle();
    assert.ok(!waiting(), "the new account's sign-in finishes the sheet (the previous account's answer was not its baseline)");
    assert.ok(toasts.some((t) => /Signed in to youtube/.test(t.msg)), JSON.stringify(toasts));
    html = await render();
    assert.ok(/Linked before/.test(html) && !/Signed in as/.test(html), 'linked, but not proven against a baseline that was not its own: ' + html);
    await giveUp();

    // ── 3) Status answers out of order: an older answer never replaces a newer one.
    as(961); ws._wsState.selectedId = slots[961];
    await render();
    toasts.length = 0;
    ws._wsConnectPlatform('youtube');
    g = gate(); holdStatus = g;
    const slowPoll = poll();    // this poll's status is read before the sign-in comes back, and answers late
    await settle();
    const signedIn = await startAndCallback(961);
    send(signedIn);
    await settle();
    assert.ok(/Signed in as Edge Channel at /.test(box.innerHTML), box.innerHTML);
    g.release(); await slowPoll; await settle();
    ws._wsRenderRestreamConnect('youtube');
    assert.ok(/Signed in as Edge Channel at /.test(box.innerHTML), 'a late, older status answer does not undo the sign-in: ' + box.innerHTML);

    // ── 4) The decision itself, as the guide (public/js/guides-live.js) uses it too.
    const L = require('../public/js/restream-link-proof.js');
    const a = L.start({ platform: 'youtube', connected: true, generation: 7, connection_id: 40, username: 'yt' }, 5, 5);
    const ok = (generation, connection_id) => ({ ok: true, linked: true, platform: 'youtube', generation, connection_id, username: 'yt', linked_at: new Date().toISOString() });
    assert.strictEqual(L.fromCallback(a, ok(1, 41)).kind, 'fresh', 'a new row (unlinked and linked again) is a new sign-in');
    assert.strictEqual(L.fromCallback(a, ok(7, 40)).kind, 'stale', 'the same row and generation is not');
    assert.strictEqual(L.fromCallback(a, ok(9, 39)).kind, 'stale', 'an older row is not');
    assert.strictEqual(L.fromCallback(a, ok(8, 40)).kind, 'fresh');
    assert.ok(L.fromPoll(a, { platform: 'youtube', connected: true, generation: 1, connection_id: 41, username: 'yt' }), 'the poll sees the new row');
    const p = L.fromCallback(a, ok(1, 41)).proof;
    assert.ok(L.current(p, { platform: 'youtube', connected: true, generation: 1, connection_id: 41, username: 'yt' }, 5));
    assert.strictEqual(L.current(p, { platform: 'youtube', connected: true, generation: 1, connection_id: 42, username: 'yt' }, 5), null, 'another row with the same generation is not this sign-in');
    const feed = L.statusFeed();
    const t1 = feed.ask(5), t2 = feed.ask(5);
    assert.deepStrictEqual(feed.take(t2, { user_id: 5 }, 5), { statusFor: '5' });
    assert.strictEqual(feed.take(t1, { user_id: 5 }, 5), null, 'an older answer after a newer one is dropped');
    assert.deepStrictEqual(feed.take(feed.ask(5), {}, 6), { statusFor: null }, 'account changed on the way, no server word: for nobody known');
    assert.deepStrictEqual(feed.take(feed.ask(5), { user_id: 5 }, 6), { statusFor: '5' }, "the server's word on whom it is for");
    assert.ok(L.start({ platform: 'youtube', connected: true, generation: 7 }, 6, null).unknown, 'a status for nobody known is no baseline');
    const guideSrc = fs.readFileSync(path.join(__dirname, '../public/js/guides-live.js'), 'utf8');
    assert.ok(/oauthFeed\.take\(ticket, d, meId\(\)\)/.test(guideSrc), 'the guide loads its status through the same feed');

    log('restream fresh link edges: a relink after a disconnect, an account switch mid-load and late status answers keep the proof right');
    server.close();
    await db.close();
    process.exit(0);
})().catch((err) => { console.error(err); try { server && server.close(); } catch { /* */ } process.exit(1); });
