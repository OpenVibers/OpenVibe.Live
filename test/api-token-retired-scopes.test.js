/**
 * The retired `control` API-token scope (robots moved to OpenVibe.Bot on 2026-10-13): what it still does, and that
 * nothing offers it any more.
 *
 *   1. A token made before the retirement, holding only `control`, still signs in through the real requireAuth: it may
 *      read (GET) and may write nothing.
 *   2. The token routes (real router, sign-in stubbed): `GET /tokens` names `control` under `retired_scopes` with
 *      OpenVibe.Bot's API, and offers it in no scope or preset; `POST /tokens` with only `control` is refused with a
 *      message naming OpenVibe.Bot; with it beside others the token is made without it and the reply names it.
 *   3. The dashboard's token list (its real code, run in a sandbox) marks `control` retired and links Bot's API.
 *   4. docs/api-tokens.md and the documentation page no longer call it hardware control or put it in a preset.
 *
 *   node test/api-token-retired-scopes.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function listen(app) {
    return new Promise((resolve) => {
        const server = http.createServer(app).listen(0, '127.0.0.1', () => resolve(server));
    });
}

async function call(server, method, url, { token, user, body } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (user) headers['x-test-user'] = String(user);
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    return { status: res.status, body: json };
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run(9101, 'robotowner', 'robotowner', 'robotowner@x');
    await raw.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(9101);

    const express = require('express');
    const auth = require('../server/auth/auth');
    const realRequireAuth = auth.requireAuth;

    // ── 1. An older token holding only `control` ──────────────────────────────
    const old = await db.createApiToken(9101, 'Old robot bridge', ['control'], null);
    const probe = express();
    probe.use(express.json());
    probe.all(['/api/streams/live', '/api/chat/send', '/api/funds/balance'], realRequireAuth, (req, res) => res.json({ ok: true, scopes: req.tokenScopes }));
    const probeServer = await listen(probe);
    try {
        const get = await call(probeServer, 'GET', '/api/streams/live', { token: old.token });
        assert.strictEqual(get.status, 200, 'an old control-only token still reads');
        assert.deepStrictEqual(get.body.scopes, ['control'], 'its stored scope is left as it was');
        for (const url of ['/api/streams/live', '/api/chat/send']) {
            const post = await call(probeServer, 'POST', url, { token: old.token, body: {} });
            assert.strictEqual(post.status, 403, `control opens no write (${url})`);
        }
        const money = await call(probeServer, 'GET', '/api/funds/balance', { token: old.token });
        assert.strictEqual(money.status, 403, 'control opens no money route');
    } finally {
        probeServer.close();
    }

    // ── 2. The token routes ───────────────────────────────────────────────────
    // Network JWTs cannot be minted here: stub sign-in before the router captures requireAuth.
    auth.requireAuth = (req, res, next) => {
        const id = Number(req.headers['x-test-user'] || 0);
        db.getUserById(id).then((u) => {
            if (!u) return res.status(401).json({ error: 'Authentication required' });
            req.user = u; req.authSource = 'network'; next();
        }).catch(next);
    };
    const app = express();
    app.use(express.json());
    app.use('/api/auth', require('../server/auth/routes'));
    const server = await listen(app);
    try {
        const list = await call(server, 'GET', '/api/auth/tokens', { user: 9101 });
        assert.strictEqual(list.status, 200);
        assert.ok(!list.body.valid_scopes.includes('control'), 'control is not a valid scope for new tokens');
        assert.ok(!list.body.scope_definitions.some((s) => s.id === 'control'), 'the scope picker does not offer control');
        for (const preset of list.body.token_presets) {
            assert.ok(!preset.scopes.includes('control'), `preset ${preset.id} does not include control`);
        }
        const retired = (list.body.retired_scopes || []).find((s) => s.id === 'control');
        assert.ok(retired, 'GET /tokens names control as retired');
        assert.strictEqual(retired.docs_url, 'https://openvibe.bot/docs', 'and links OpenVibe.Bot\'s API');
        assert.match(retired.description, /read/, 'and says it only reads');
        assert.ok(!/hardware/i.test(JSON.stringify(list.body)), 'nothing still calls it hardware control');
        const held = list.body.tokens.find((t) => t.id === old.id);
        assert.deepStrictEqual(held.scopes, ['control'], 'the old token is listed with its scope');

        const only = await call(server, 'POST', '/api/auth/tokens', { user: 9101, body: { label: 'Robot', scopes: ['control'] } });
        assert.strictEqual(only.status, 400, 'a new control-only token is refused');
        assert.match(only.body.error, /retired/i);
        assert.match(only.body.error, /OpenVibe\.Bot/);
        assert.match(only.body.error, /https:\/\/openvibe\.bot\/docs/);

        const mixed = await call(server, 'POST', '/api/auth/tokens', { user: 9101, body: { label: 'Stream Controller', scopes: ['read', 'stream', 'control'] } });
        assert.strictEqual(mixed.status, 200, 'the old preset\'s scopes still make a token');
        assert.deepStrictEqual(mixed.body.scopes, ['read', 'stream'], 'without control');
        assert.deepStrictEqual(mixed.body.ignored_scopes, ['control'], 'and the reply names what was left off');
        const stored = (await db.listApiTokens(9101)).find((t) => t.id === mixed.body.id);
        assert.deepStrictEqual(JSON.parse(stored.scopes), ['read', 'stream'], 'the stored token has no control');

        const plain = await call(server, 'POST', '/api/auth/tokens', { user: 9101, body: { scopes: ['chat'] } });
        assert.strictEqual(plain.status, 200);
        assert.ok(!('ignored_scopes' in plain.body), 'nothing is named when nothing was left off');

        // ── 3. The dashboard's token list, its real code ──────────────────────
        const fresh = (await call(server, 'GET', '/api/auth/tokens', { user: 9101 })).body;
        const dash = read('public/js/dashboard.js');
        const start = dash.indexOf('/* ── API Tokens (Bot / Integration)');
        const end = dash.indexOf('function showCreateTokenModal(');
        assert.ok(start > 0 && end > start, 'the dashboard token section is found');
        const appJs = read('public/js/app.js');
        const escSrc = appJs.slice(appJs.indexOf('function esc(str)'), appJs.indexOf('}', appJs.indexOf('function esc(str)')) + 1);
        const els = Object.fromEntries(['dash-token-list', 'dash-token-summary', 'dash-token-create-btn'].map((id) => [id, { innerHTML: '', textContent: '', title: '', disabled: false }]));
        const sandbox = {
            document: { getElementById: (id) => els[id] || null, querySelectorAll: () => [] },
            api: async () => fresh,
        };
        vm.createContext(sandbox);
        vm.runInContext(`${escSrc}\n${dash.slice(start, end)}\nthis.loadDashTokens = loadDashTokens;`, sandbox);
        await sandbox.loadDashTokens();
        const html = els['dash-token-list'].innerHTML;
        assert.match(html, /Scopes: control \(retired\)/, 'the old token\'s scope is marked retired');
        assert.match(html, /<a href="https:\/\/openvibe\.bot\/docs"[^>]*>OpenVibe\.Bot API<\/a>/, 'with a link to OpenVibe.Bot\'s API');
        assert.match(html, /lets a token read, nothing more/, 'and says what it still does');
        assert.match(html, /Scopes: read, stream ·/, 'scopes in use are shown as before');

        // A server reply without retired_scopes (the release before this one) still marks it.
        sandbox.api = async () => ({ ...fresh, retired_scopes: undefined });
        await sandbox.loadDashTokens();
        assert.match(els['dash-token-list'].innerHTML, /control \(retired\)/, 'the fallback list marks control too');
        // A URL that is not https is not linked.
        sandbox.api = async () => ({ ...fresh, retired_scopes: [{ id: 'control', description: 'x', docs_url: 'javascript:alert(1)' }] });
        await sandbox.loadDashTokens();
        assert.ok(!/javascript:/.test(els['dash-token-list'].innerHTML), 'a non-https link is dropped');
    } finally {
        server.close();
    }

    // ── 4. The docs ──────────────────────────────────────────────────────────
    const md = read('docs/api-tokens.md');
    assert.ok(!/hardware control bridge/i.test(md), 'docs/api-tokens.md no longer says hardware control bridge');
    const presets = md.slice(md.indexOf('## Recommended Presets'), md.indexOf('## Using a Token'));
    assert.ok(presets.includes('`Stream Controller` → `read`, `stream`') && !presets.includes('control'), 'no recommended preset has control');
    assert.match(md, /### Retired scopes[\s\S]*`control`[\s\S]*https:\/\/openvibe\.bot\/docs/, 'the doc names control as retired with Bot\'s API');
    const page = read('public/fragments/documentation.html');
    assert.ok(!page.includes('read,stream,control'), 'the documentation page has no control preset');
    assert.match(page, /<strong>Retired:<\/strong> <code>control<\/code>[^<]*<a href="https:\/\/openvibe\.bot\/docs"/, 'the documentation page names it retired with Bot\'s API');

    console.log = quiet;
    console.log('api-token-retired-scopes: ok');
    process.exit(0);
})().catch((e) => {
    console.log = quiet;
    console.error(e);
    process.exit(1);
});
