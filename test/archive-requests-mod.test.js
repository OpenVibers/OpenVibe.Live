'use strict';
// Public archive removal review (plan-public-chat-1218, piece 6): global mods and admins read the queue from Chat and
// remove or decline a request through Live's /api/mod proxy; described_by is the signed-in moderator and a Chat 4xx
// (an already-decided request) comes back as its own status, never a retry.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OV_OAUTH_CLIENT_ID = 'live';
process.env.OV_OAUTH_CLIENT_SECRET = 'archive-mod-secret';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const net = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'stub-chat-token', expires_in: 300 }));
        res.statusCode = 404; res.end('{}');
    });
});

const calls = [];
const chat = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        const body = raw ? JSON.parse(raw) : null;
        calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        if (req.method === 'GET' && req.url.startsWith('/internal/chat/moderation/archive-removal-requests')) {
            const q = new URL(req.url, 'http://x').searchParams;
            const status = q.get('status') || 'open';
            return res.end(JSON.stringify({ ok: true, requests: [{ id: 12, ref: 'c9001', source: 'chat', reason: 'private', note: 'my address', requester_subject: 'usr_01J0000000000000000000000A', status, created_at: '2026-12-19 10:00:00', decided_at: null, decided_by: null, decision_note: null }] }));
        }
        if (req.method === 'POST' && req.url === '/internal/chat/moderation') {
            if (body && body.action === 'archive-removal-decide') {
                if (Number(body.id) === 999) { res.statusCode = 409; return res.end(JSON.stringify({ ok: false, error: 'Request already removed' })); }
                const status = body.decision === 'remove' ? 'removed' : 'declined';
                return res.end(JSON.stringify({ ok: true, request: { id: Number(body.id), status, ref: 'c9001' }, ...(body.decision === 'remove' ? { removed: { source: 'chat', id: 9001 } } : {}) }));
            }
        }
        res.statusCode = 404; res.end('{}');
    });
});

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

(async () => {
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${await listen(net)}`;
    process.env.OV_CHAT_INTERNAL_URL = `http://127.0.0.1:${await listen(chat)}`;
    const auth = require('../server/auth/auth');
    auth.requireAuth = (req, res, next) => {
        const id = Number(req.headers['x-test-user'] || 0);
        if (!id) return res.status(401).json({ error: 'Authentication required' });
        req.user = { id, username: id === 71 ? 'modmia' : 'viewervic', role: id === 71 ? 'global_mod' : 'user' };
        next();
    };
    const express = require('express');
    const { createArchiveRequestsRouter, parseListQuery, parseDecision } = require('../server/admin/archive-requests-routes');
    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.ok(index.includes("app.use('/api/mod', require('./admin/archive-requests-routes').createArchiveRequestsRouter())"), 'the queue router is mounted under /api/mod');
    assert.deepStrictEqual(parseListQuery({}), { ok: true, status: 'open', limit: 50, cursor: null });
    assert.strictEqual(parseListQuery({ status: 'nope' }).ok, false);
    assert.strictEqual(parseListQuery({ limit: '0' }).ok, false);
    assert.strictEqual(parseDecision('12', { decision: 'remove' }).ok, true);
    assert.strictEqual(parseDecision('bad', { decision: 'remove' }).ok, false);
    assert.strictEqual(parseDecision('12', { decision: 'remove', note: 'x'.repeat(501) }).ok, false);

    const app = express();
    app.use(express.json());
    app.use('/api/mod', createArchiveRequestsRouter());
    const server = http.createServer(app).listen(0);
    const call = (method, p, user, body) => new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path: p, method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, headers: res.headers }); });
        });
        req.on('error', reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
    });

    try {
        assert.strictEqual((await call('GET', '/api/mod/archive-removal-requests')).status, 401, 'signed out');
        assert.strictEqual((await call('GET', '/api/mod/archive-removal-requests', 72)).status, 403, 'a viewer');
        let r = await call('GET', '/api/mod/archive-removal-requests', 71);
        assert.strictEqual(r.status, 200);
        assert.match(r.headers['cache-control'], /no-store/);
        assert.strictEqual(r.json.status, 'open');
        assert.strictEqual(r.json.requests[0].ref, 'c9001');
        assert.strictEqual(calls.at(-1).url, '/internal/chat/moderation/archive-removal-requests?status=open&limit=50', 'the open queue is read from Chat');
        assert.match(calls.at(-1).auth || '', /^Bearer \S+/, 'Live calls Chat with its service token');
        r = await call('GET', '/api/mod/archive-removal-requests?status=removed&limit=10', 71);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(calls.at(-1).url, '/internal/chat/moderation/archive-removal-requests?status=removed&limit=10');
        r = await call('GET', '/api/mod/archive-removal-requests?status=removed&limit=10&cursor=12', 71);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(calls.at(-1).url, '/internal/chat/moderation/archive-removal-requests?status=removed&limit=10&cursor=12');
        assert.strictEqual((await call('GET', '/api/mod/archive-removal-requests?status=nope', 71)).status, 400);
        assert.strictEqual((await call('GET', '/api/mod/archive-removal-requests?limit=500', 71)).status, 400);
        assert.strictEqual((await call('GET', '/api/mod/archive-removal-requests?cursor=bad', 71)).status, 400);

        assert.strictEqual((await call('POST', '/api/mod/archive-removal-requests/12', 72, { decision: 'remove' })).status, 403, 'only staff decide');
        assert.strictEqual((await call('POST', '/api/mod/archive-removal-requests/12', 71, { decision: 'nope' })).status, 400);
        assert.strictEqual((await call('POST', '/api/mod/archive-removal-requests/nope', 71, { decision: 'remove' })).status, 400);
        assert.strictEqual((await call('POST', '/api/mod/archive-removal-requests/12', 71, { decision: 'remove', note: 'x'.repeat(501) })).status, 400);

        r = await call('POST', '/api/mod/archive-removal-requests/12', 71, { decision: 'remove', note: 'contains an address' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.deepStrictEqual(r.json, { request: { id: 12, status: 'removed', ref: 'c9001' }, removed: { source: 'chat', id: 9001 } });
        const write = calls.at(-1);
        assert.strictEqual(write.url, '/internal/chat/moderation');
        assert.ok(write.body.key && /^live:moderation:[A-Za-z0-9:._-]+$/.test(write.body.key), 'the decision carries a stable idempotency key');
        assert.deepStrictEqual({
            action: write.body.action, id: write.body.id, decision: write.body.decision, decided_by: write.body.decided_by, note: write.body.note,
        }, { action: 'archive-removal-decide', id: 12, decision: 'remove', decided_by: 71, note: 'contains an address' });

        r = await call('POST', '/api/mod/archive-removal-requests/12', 71, { decision: 'decline' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.json, { request: { id: 12, status: 'declined', ref: 'c9001' } });
        assert.strictEqual(calls.at(-1).body.note, undefined, 'no note is sent when none was given');

        const before = calls.length;
        r = await call('POST', '/api/mod/archive-removal-requests/999', 71, { decision: 'remove' });
        assert.strictEqual(r.status, 409, 'an already-decided request keeps Chat\'s refusal status');
        assert.strictEqual(r.json.error, 'Request already removed');
        assert.strictEqual(calls.length, before + 1, 'a 4xx refusal is final: no retry');
        quiet('archive-requests-mod: staff list, remove and decline public archive removal requests through Chat');
    } finally {
        server.close(); net.close(); chat.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
