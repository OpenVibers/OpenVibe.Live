'use strict';
/**
 * The restream sheet shows a YouTube or Twitch account as freshly signed in only when a new sign-in came back
 * successfully, with its time (plan 66, youtube-link-test-1218): the owner's reconnect opened consent, closed the
 * window, and the sheet kept the old "Connected as …" label. A link saved earlier says "Linked before".
 *
 *   - the real callback (stub Google) writes a new generation and reports it with its time; /oauth/status reports the
 *     generation; a token refresh does not raise it;
 *   - the real sheet code (public/js/broadcast-workspace.js + restream-link-proof.js, in a VM, its api() calling the
 *     real routes): before a sign-in it says "Linked before"; an earlier window's late answer does not finish the new
 *     one; this sign-in's answer shows "Signed in as … at HH:MM"; a sign-in with no message back is found by the poll
 *     (it used to say "the window closed before it finished"); an answer after the sheet gave up changes nothing;
 *     another account in the same page never sees it; the YouTube link waiting for its key offers Sign in again.
 *   node --import ./test/helpers/pg-preload.mjs test/restream-fresh-link.test.js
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
        return jsonRes({ items: [{ id: 'UC_FRESH_1', snippet: { title: 'Fresh Channel', customUrl: '@fresh' } }] });
    }
    if (u.startsWith('https://www.googleapis.com/youtube/v3/liveStreams')) {
        if (String(opts.method || 'GET').toUpperCase() === 'POST') {
            return jsonRes({ id: 'yt-stream-1', cdn: { ingestionType: 'rtmp', ingestionInfo: { ingestionAddress: 'rtmp://a.rtmp.youtube.com/live2', streamName: 'yt-key-1' } } });
        }
        return jsonRes({ items: [] });
    }
    throw new Error(`unexpected fetch ${u}`);
};

/** The message the real callback page posts to the opener. */
function callbackMessage(html) {
    const m = /Object\.assign\(\{ type: 'restream-oauth' \}, (\{.*?\})\);/s.exec(html);
    assert.ok(m, 'the callback page carries its message');
    return { type: 'restream-oauth', ...JSON.parse(m[1]) };
}

let server;
(async () => {
    await db.initDb();
    const raw = db.getDb();
    for (const id of [951, 952]) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${id}, 'fl${id}', 'fresh ${id}', 'fl${id}@x', 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run();
        await db.ensureChannel(id);
        // Re-runnable on a kept development database: start with no link and no destinations.
        await db.run('DELETE FROM restream_destinations WHERE user_id = ?', [id]);
        await db.run('DELETE FROM platform_connections WHERE user_id = ?', [id]);
    }
    const chan = await db.getChannelByUserId(951);
    const slotId = Number((await db.createManagedStream({ user_id: 951, channel_id: chan.id, slug: `s951-${Date.now()}`, title: 'Fresh slot', stream_key: `key-fl-951-${Date.now()}` })).lastInsertRowid);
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
        const res = await new Promise((resolve) => http.get({ port, path: `/api/restream/oauth/youtube/start?managed_stream_id=${slotId}`, headers: { 'x-test-user': String(user) } }, resolve));
        res.resume();
        assert.strictEqual(res.statusCode, 302);
        const state = new URL(res.headers.location).searchParams.get('state');
        const cookie = (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
        const cb = await call('GET', `/api/restream/oauth/youtube/callback?code=c&state=${encodeURIComponent(state)}`, { cookie });
        assert.strictEqual(cb.status, 200, cb.text);
        return callbackMessage(cb.text);
    };
    const ytStatus = async (user) => (await call('GET', '/api/restream/oauth/status', { user })).json.platforms.find((p) => p.platform === 'youtube');

    // ── 1) The server: each successful sign-in reports a new generation and its time; a token refresh does not.
    const first = await startAndCallback(951);
    assert.strictEqual(first.ok, true, JSON.stringify(first));
    assert.strictEqual(typeof first.generation, 'number', 'the callback reports the generation it wrote');
    assert.ok(Number.isFinite(Date.parse(first.linked_at)) && Math.abs(Date.now() - Date.parse(first.linked_at)) < 60000, 'and when');
    const st1 = await ytStatus(951);
    assert.strictEqual(st1.generation, first.generation, '/oauth/status reports the same generation');
    const conn1 = await db.getPlatformConnection(951, 'youtube');
    await db.updatePlatformConnectionTokens(conn1.id, { access_token: 'refreshed', refresh_token: null, token_expires_at: Date.now() + 3600e3, scope: null }, conn1.generation);
    assert.strictEqual((await ytStatus(951)).generation, first.generation, 'a token refresh is not a new sign-in');
    assert.strictEqual((await ytStatus(952)).generation, null, 'nobody linked: no generation');

    // ── 2) The real sheet code, its api() calling the real routes as the signed-in person.
    const wsSrc = fs.readFileSync(path.join(__dirname, '../public/js/broadcast-workspace.js'), 'utf8');
    const proofSrc = fs.readFileSync(path.join(__dirname, '../public/js/restream-link-proof.js'), 'utf8');
    const box = { innerHTML: '', style: {}, isConnected: true, insertAdjacentHTML() {} };
    // The sheet says what went wrong in its own line (not in a notice that is gone in four seconds).
    const line = { textContent: '', innerHTML: '', className: '', dataset: {}, style: {}, hidden: false, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, removeAttribute() {} };
    const listeners = {};
    const toasts = [];
    let poll = null, pollId = 0, popup = null, signedInAs = 951;
    const ctx = {
        window: {
            location: { origin: 'https://openvibe.live' },
            addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
            removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
            open() { popup = { closed: false }; return popup; },
        },
        document: {
            addEventListener() {},
            getElementById(id) { return id === 'ws-rs-connect' ? box : id === 'ws-rs-rs-status' ? line : id === 'ws-rs-platform' ? { value: 'youtube' } : null; },
            querySelectorAll() { return []; },
        },
        localStorage: { getItem() { return null; }, setItem() {} },
        console,
        esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        toast: (msg, kind) => toasts.push({ msg, kind }),
        setInterval: (fn) => { poll = fn; return ++pollId; },
        clearInterval: (id) => { if (id === pollId) poll = null; },   // a late clean-up of the last sign-in never stops the next one's
        api: async (p) => {
            const r = await call('GET', '/api' + p, { user: signedInAs });
            if (r.status >= 400) throw new Error(r.json?.error || 'failed');
            return r.json;
        },
    };
    ctx.window.window = ctx.window;
    vm.createContext(ctx);
    vm.runInContext(proofSrc, ctx);
    assert.ok(ctx.window.OVRestreamLink, 'the helper registers itself for the browser');
    vm.runInContext(`${wsSrc}
;this.__ws = { _wsState, _wsLoadOAuthStatus, _wsRenderRestreamConnect, _wsConnectPlatform,
    setDests: (d) => { _wsRestreamDests = d; }, setEdit: (id) => { _wsRestreamEditDestId = id; } };`, ctx);
    const ws = ctx.__ws;
    ctx.currentUser = { id: 951, username: 'fl951' };
    ws._wsState.selectedId = slotId;
    ws.setDests([]);
    const send = (msg) => { for (const fn of (listeners.message || []).slice()) fn({ origin: 'https://openvibe.live', data: msg }); };
    const flush = () => new Promise((r) => setTimeout(r, 50));
    /** Until a notice says it (three seconds at most): a busy machine needs more than one flush now and then. */
    const told = async (say) => { for (let i = 0; i < 60 && !toasts.some((t) => say.test(t.msg)); i++) await flush(); return toasts.some((t) => say.test(t.msg)); };
    const render = async () => { await ws._wsLoadOAuthStatus(); ws._wsRenderRestreamConnect('youtube'); return box.innerHTML; };

    // A link saved before this page: linked, never "signed in"; Sign in again is a labelled button.
    let html = await render();
    assert.ok(/Linked as Fresh Channel/.test(html), html);
    assert.ok(/Linked before/.test(html) && !/Signed in as/.test(html), 'an earlier link is not shown as a fresh sign-in');
    assert.ok(/Sign in again/.test(html), 'Sign in again is a labelled button');

    // A new sign-in: an earlier window's late answer (the generation already saved) does not finish it.
    ws._wsConnectPlatform('youtube');
    send(first);
    await flush();
    assert.ok(listeners.message && listeners.message.length === 1, 'still waiting for this sign-in');
    assert.strictEqual(toasts.length, 0, 'and says nothing yet');

    // This sign-in comes back: "Signed in as … at HH:MM".
    const second = await startAndCallback(951);
    assert.ok(second.generation > first.generation, 'the new sign-in raised the generation');
    send(second);
    await flush();
    assert.ok(!listeners.message || listeners.message.length === 0, 'finished');
    assert.ok(toasts.some((t) => /Signed in to youtube as Fresh Channel/.test(t.msg) && t.kind === 'success'), JSON.stringify(toasts));
    html = box.innerHTML;
    const hhmm = new Date(second.linked_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    assert.ok(html.includes(`Signed in as Fresh Channel at ${hhmm}.`), html);
    assert.ok(!/Linked before/.test(html));
    // The same answer again (storage + message) changes nothing.
    send(second);
    await flush();
    assert.strictEqual(toasts.length, 1, 'one notice per sign-in');

    // Another account in the same page never sees that sign-in as its own.
    signedInAs = 952; ctx.currentUser = { id: 952, username: 'fl952' };
    await startAndCallback(952);
    html = await render();
    assert.ok(/Linked before/.test(html) && !/Signed in as/.test(html), 'a proof belongs to the account that signed in: ' + html);
    // The other account's cached status is not a baseline: a sign-in started from it is linked, never "fresh".
    signedInAs = 951; ctx.currentUser = { id: 951, username: 'fl951' };
    toasts.length = 0;
    ws._wsConnectPlatform('youtube');
    send(await startAndCallback(951));
    await flush();
    assert.ok(await told(/Signed in to youtube/), 'it still finishes: ' + JSON.stringify(toasts));
    html = await render();
    assert.ok(/Linked before/.test(html) && !/Signed in as/.test(html), 'but not as a proven new sign-in: ' + html);

    // A sign-in whose message never arrives (COOP, closed opener): the poll finds the new generation.
    toasts.length = 0;
    ws._wsConnectPlatform('youtube');
    await poll();
    assert.strictEqual(toasts.length, 0, 'no change yet');
    await startAndCallback(951);
    popup.closed = true;
    await poll();
    await flush();
    assert.ok(await told(/Signed in to youtube/), 'the poll finishes a same-account sign-in: ' + JSON.stringify(toasts));
    assert.ok(!/closed before it finished/.test(line.textContent + line.innerHTML), 'not "the window closed before it finished"');
    assert.ok(/Signed in as Fresh Channel at /.test(box.innerHTML), box.innerHTML);

    // An answer after the sheet gave up (the window closed with nothing) does not revive it.
    toasts.length = 0;
    ws._wsConnectPlatform('youtube');
    popup.closed = true;
    for (let i = 0; i < 4 && poll; i++) { await poll(); await flush(); }
    assert.match(line.textContent || line.innerHTML, /closed before it finished/, 'the sheet says so, where the person looks');
    assert.ok(!toasts.some((t) => /Signed in/.test(t.msg)), 'and claims no sign-in: ' + JSON.stringify(toasts));
    const late = await startAndCallback(951);
    send(late);
    await flush();
    html = await render();
    assert.ok(/Linked before/.test(html) && !/Signed in as/.test(html), 'a late answer after giving up is not shown as this sign-in');

    // The YouTube link waiting for its key: Sign in again is there, no key needed first.
    const pendingDest = await db.createRestreamDestination(951, { managed_stream_id: slotId, platform: 'youtube', name: 'Pending', enabled: 1, auto_start: 0, server_url: null, stream_key: null, connection_id: (await db.getPlatformConnection(951, 'youtube')).id });
    ws.setDests([{ id: pendingDest.id, platform: 'youtube', connection_id: pendingDest.connection_id, has_key: false }]);
    ws.setEdit(pendingDest.id);
    html = await render();
    assert.ok(/Retry/.test(html) && /_wsConnectPlatform\('youtube'\)/.test(html) && /Sign in again/.test(html), 'a pending link can sign in again without a key: ' + html);

    // ── 3) The decision itself, for the guide's twin (public/js/guides-live.js uses the same helper).
    const L = require('../public/js/restream-link-proof.js');
    const a = L.start({ platform: 'twitch', connected: true, generation: 4, username: 'tw' }, 7);
    assert.strictEqual(L.fromCallback(a, { ok: true, linked: true, platform: 'twitch', generation: 4, linked_at: new Date().toISOString() }).kind, 'stale');
    assert.strictEqual(L.fromCallback(a, { ok: true, linked: true, platform: 'youtube', generation: 9, linked_at: new Date().toISOString() }).kind, 'stale', 'another platform\'s answer');
    assert.strictEqual(L.fromCallback(a, { ok: true, linked: true, platform: 'twitch' }).kind, 'legacy', 'a server without generations: linked, not proven fresh');
    assert.strictEqual(L.fromCallback(a, { ok: false, platform: 'twitch', error: 'x' }).kind, 'failed');
    const v = L.fromCallback(a, { ok: true, linked: true, platform: 'twitch', generation: 5, username: 'tw', linked_at: '2026-12-23T10:00:00Z' });
    assert.strictEqual(v.kind, 'fresh');
    assert.ok(L.current(v.proof, { platform: 'twitch', connected: true, generation: 5, username: 'tw' }, 7));
    assert.strictEqual(L.current(v.proof, { platform: 'twitch', connected: true, generation: 6, username: 'tw' }, 7), null, 'relinked since');
    assert.strictEqual(L.current(v.proof, { platform: 'twitch', connected: false }, 7), null, 'disconnected since');
    assert.strictEqual(L.current(v.proof, { platform: 'twitch', connected: true, generation: 5, username: 'tw' }, 8), null, 'another account');
    assert.strictEqual(L.fromPoll(a, { platform: 'twitch', connected: true, generation: 4, username: 'tw' }), null, 'same generation is not a sign-in');
    assert.ok(L.fromPoll(L.start({ platform: 'twitch', connected: false }, 7), { platform: 'twitch', connected: true, generation: 1, username: 'tw' }, Date.now()).at);
    const guideSrc = fs.readFileSync(path.join(__dirname, '../public/js/guides-live.js'), 'utf8');
    assert.ok(/L\.fromCallback\(attempt, payload\)/.test(guideSrc) && /L\.fromPoll\(attempt/.test(guideSrc), 'the guide finishes on the same decision');
    const features = JSON.parse(fs.readFileSync(path.join(__dirname, '../public/features.json'), 'utf8')).features;
    const gjs = features.guide.js;
    assert.ok(gjs.indexOf('/js/restream-link-proof.js') >= 0 && gjs.indexOf('/js/restream-link-proof.js') < gjs.indexOf('/js/guides-live.js'), 'the helper loads before the guide');
    assert.ok(features.broadcast.deps.includes('guide'), 'and on the broadcast desk through its guide dependency');

    log('restream fresh link: only a sign-in that came back shows as signed in, with its time; earlier links say "Linked before"');
    server.close();
    await db.close();
    process.exit(0);
})().catch((err) => { console.error(err); try { server && server.close(); } catch { /* */ } process.exit(1); });
