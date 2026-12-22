// PowerChat platform scope + chat message identity (plan 318).
// 1. The site's requested scopes (migration seed and code fallback) carry every platform scope the
//    relay sends under, and /status's siteScopeGap names any one a request list leaves out.
// 2. Native OpenVibe chat reaches POST /chat with the stored line's id ("ov-<id>"), the same id on a
//    repeated effect, through Chat's real /internal/chat-effects/chat-message route. DB, config and
//    the service guard are stubbed; PowerChat is a stubbed fetch. No database, no network.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

function stub(modPath, exportsObj) {
    const full = require.resolve(modPath);
    require.cache[full] = { id: full, filename: full, loaded: true, exports: exportsObj };
}
const settings = { powerchat_enabled: 'true', powerchat_base_url: 'https://pc.example', powerchat_client_id: 'pca_x', powerchat_client_secret: 'sec' };
const conn = { user_id: 9, powerchat_username: 'goosely', access_token: 'tok', refresh_token: 'ref', token_expires_at: Date.now() + 3600e3, scope: 'chat:write' };
stub(path.join(__dirname, '../server/db/database'), {
    getSetting: async (k) => settings[k] ?? null,
    getPowerchatConnection: async (id) => (id === 9 ? conn : null),
    setPowerchatConnectionError: async () => {}, updatePowerchatTokens: async () => {},
    getStreamById: async () => null, getLiveStreamsByUserId: async () => [],
    isActiveSubscriber: async () => false, get: async () => null,
});
stub(path.join(__dirname, '../server/config'), { baseUrl: 'https://openvibe.live' });
stub(path.join(__dirname, '../server/admin/site-config'), {});
stub(path.join(__dirname, '../server/auth/permissions'), {});
stub(path.join(__dirname, '../server/net/service-guard'), { guard: () => (req, res, next) => next() });

const oauth = require('../server/integrations/powerchat-oauth');
const pc = require('../server/integrations/powerchat-platform');

(async () => {
    // ── 1. Scopes ───────────────────────────────────────────────────
    const seed = /\('powerchat_scopes',\s*'([^']*)'/.exec(fs.readFileSync(path.join(__dirname, '../migrations/0002_live.sql'), 'utf8'));
    assert.ok(seed, 'the powerchat_scopes seed is found');
    assert.deepStrictEqual(pc.siteScopeGap(seed[1]), [], 'the seeded request list carries every platform scope');
    const fallback = (await oauth.getConfig()).scopes;
    assert.deepStrictEqual(pc.siteScopeGap(fallback), [], 'the code fallback carries every platform scope');
    assert.deepStrictEqual(oauth.scopeDiff(seed[1], fallback).missing, [], 'seed and fallback ask for the same scopes');
    assert.deepStrictEqual(oauth.scopeDiff(fallback, seed[1]).missing, []);
    // Every scope the module checks before a call is a declared platform scope.
    const src = fs.readFileSync(path.join(__dirname, '../server/integrations/powerchat-platform.js'), 'utf8');
    const used = new Set([...src.matchAll(/_(?:connFor|quietConn)\([^,]+,\s*'([^']+)'\)/g)].map((m) => m[1]));
    assert.ok(used.size >= 8, 'found the scope checks');
    for (const s of used) assert.ok(pc.PLATFORM_SCOPES.includes(s), `${s} is a declared platform scope`);
    // The old zero-viewer config: integration scopes only.
    assert.deepStrictEqual(pc.siteScopeGap('profile:read webhooks:events checkout:attribute chat:write'),
        ['chat:read', 'viewcount:write', 'follows:write', 'subscriptions:write', 'currency:write', 'tips:write', 'alerts:trigger']);
    assert.deepStrictEqual(pc.siteScopeGap(['chat:write', 'chat:read', 'viewcount:write', 'follows:write', 'subscriptions:write', 'currency:write', 'tips:write']), ['alerts:trigger']);
    assert.strictEqual(pc.siteScopeGap('').length, pc.PLATFORM_SCOPES.length);

    // ── 2. Stable chat message identity ─────────────────────────────
    assert.strictEqual(pc.chatMessageId(77), 'ov-77');
    assert.strictEqual(pc.chatMessageId('77'), 'ov-77');
    for (const none of [null, undefined, '', 0, '  ']) assert.strictEqual(pc.chatMessageId(none), undefined);

    const sent = [];
    global.fetch = async (url, init) => {
        sent.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
        return { ok: true, status: 202, headers: { get: () => null }, json: async () => ({ data: { accepted: true } }) };
    };
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/internal/chat-effects', require('../server/chat/live-context-routes').effectsRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const post = async (body) => {
        const res = await new Promise((resolve, reject) => {
            const data = JSON.stringify(body);
            const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/internal/chat-effects/chat-message', method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, resolve);
            req.on('error', reject); req.end(data);
        });
        res.resume(); await new Promise((r) => res.on('end', r));
        assert.strictEqual(res.statusCode, 200);
    };
    // Chat's payload as OpenVibe.Chat sends it (server/chat/chat-server.js), minus the AI/award parts.
    const line = { powerchat: true, channel_user_id: 9, stream_id: null, user_id: 4, msg_id: 77,
        powerchat_chat: { chatterName: 'pat', externalChatterId: 'u4', message: 'hello overlay' } };
    try {
        await post(line);
        await post(line); // the same line delivered again
        await post({ ...line, msg_id: null, powerchat_chat: { ...line.powerchat_chat, message: 'no stored id' } });
    } finally { server.close(); }
    const chats = sent.filter((c) => c.method === 'POST' && c.url === 'https://pc.example/api/dev/v1/streamers/goosely/chat');
    assert.strictEqual(chats.length, 3, 'each effect reaches POST /chat');
    assert.strictEqual(chats[0].body.messageId, 'ov-77', 'native chat carries the stored line id');
    assert.strictEqual(chats[1].body.messageId, 'ov-77', 'a repeat carries the same id, so PowerChat dedupes it');
    assert.strictEqual(chats[0].body.message, 'hello overlay');
    assert.ok(chats[2].body.messageId && !chats[2].body.messageId.startsWith('ov-'), 'no stored id → a one-shot id, never a missing one');

    console.log('✅ powerchat event scope / stable chat id tests passed');
})().catch((e) => { console.error('❌', e); process.exit(1); });
