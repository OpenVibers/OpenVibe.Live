// PowerChat platform scope + chat message identity (plan 318).
// 1. The site's requested scopes (migration seed and code fallback) carry every platform scope the
//    relay sends under, and /status's siteScopeGap names any one a request list leaves out.
// 2. Native OpenVibe chat reaches POST /chat with the stored line's id ("ov-<id>"), the same id on a
//    repeated effect, through Chat's real /internal/chat-effects/chat-message route. DB, config and
//    the service guard are stubbed; PowerChat is a stubbed fetch. No database, no network.
// 3. scope-vs-grant: a scope the site never requests and a requested scope the grant lacks are two
//    independent warnings, through the real GET /api/powerchat/status and the dashboard card
//    (public/js/powerchat.js in a vm); only the second gets a reconnect, here and in last_error.
// 4. explicit-empty: a grant PowerChat confirms empty is "everything missing"; a grant it names no
//    list for, or a refused check, is "unknown"; neither is ever "all permissions granted".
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
    setPowerchatConnectionError: async (id, msg) => { if (id === 9) conn.last_error = msg; },
    upsertPowerchatConnection: async (id, patch) => Object.assign(conn, patch),
    updatePowerchatTokens: async () => {},
    getStreamById: async () => null, getLiveStreamsByUserId: async () => [],
    isActiveSubscriber: async () => false, get: async () => null,
    // live-context-routes builds its stream query from this at load; the stubbed get never runs it.
    listedSql: (alias) => `(${alias}.listed)`,
});
stub(path.join(__dirname, '../server/config'), { baseUrl: 'https://openvibe.live' });
stub(path.join(__dirname, '../server/admin/site-config'), {});
stub(path.join(__dirname, '../server/auth/permissions'), {});
stub(path.join(__dirname, '../server/net/service-guard'), { guard: () => (req, res, next) => next() });
const pass = (req, res, next) => { req.user = { id: 9 }; next(); };
stub(path.join(__dirname, '../server/auth/auth'), { requireAuth: pass, optionalAuth: pass, requireAdmin: pass });
stub(path.join(__dirname, '../server/integrations/powerchat-webhook'), {});
stub(path.join(__dirname, '../server/integrations/powerchat-checkout'), { checkoutIntentSupport: async () => ({ state: 'supported' }) });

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

    // ── 3/4. GET /status and the dashboard card ─────────────────────
    const me = { status: 200, body: null }; // what PowerChat's GET /me answers
    global.fetch = async (url, init) => {
        const u = String(url);
        if (u === 'https://pc.example/api/dev/v1/me') {
            return { ok: me.status < 400, status: me.status, headers: { get: () => null }, json: async () => me.body };
        }
        sent.push({ url: u, method: init.method, body: init.body ? JSON.parse(init.body) : null });
        return { ok: true, status: 202, headers: { get: () => null }, json: async () => ({ data: { accepted: true } }) };
    };
    const papp = express();
    papp.use('/api/powerchat', require('../server/integrations/powerchat-routes'));
    const pserver = http.createServer(papp);
    await new Promise((r) => pserver.listen(0, '127.0.0.1', r));
    const status = () => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: pserver.address().port, path: '/api/powerchat/status?live=1' }, (res) => {
            let d = ''; res.on('data', (c) => { d += c; });
            res.on('end', () => { try { assert.strictEqual(res.statusCode, 200, d); resolve(JSON.parse(d)); } catch (e) { reject(e); } });
        }).on('error', reject);
    });
    // The real dashboard card, rendered from a /status answer.
    const vm = require('vm');
    const cardSrc = fs.readFileSync(path.join(__dirname, '../public/js/powerchat.js'), 'utf8');
    const renderCard = async (st) => {
        const el = () => ({ innerHTML: '', textContent: '', style: { display: '' }, offsetWidth: 0,
            classList: { add() {}, remove() {} }, insertAdjacentHTML(pos, html) { this.innerHTML = html + this.innerHTML; } });
        const els = { 'dash-powerchat-card': el(), 'pc-status': el(), 'pc-actions': el(), 'pc-hint': el() };
        const ctx = { document: { getElementById: (id) => els[id] || null, addEventListener() {}, querySelectorAll: () => [] },
            location: { origin: 'https://openvibe.live' }, api: async () => st, setTimeout: () => 0, console };
        ctx.window = ctx;
        vm.runInNewContext(cardSrc, ctx);
        await ctx.loadPowerchatStatus();
        return { actions: els['pc-actions'].innerHTML, hint: els['pc-hint'].innerHTML };
    };
    const ALL = 'profile:read webhooks:events chat:write chat:read viewcount:write follows:write subscriptions:write currency:write tips:write alerts:trigger';
    try {
        // ── 3. scope-vs-grant ───────────────────────────────────────
        // The site never asks for alerts:trigger; the grant lacks viewcount:write, which it does ask for.
        settings.powerchat_scopes = ALL.replace(' alerts:trigger', '');
        me.status = 200;
        me.body = { data: { id: '42', username: 'goosely', scopes: settings.powerchat_scopes.replace(' viewcount:write', '').split(' ') } };
        conn.scope = settings.powerchat_scopes; conn.last_error = null;
        let st = await status();
        assert.strictEqual(st.grant_source, 'live');
        assert.deepStrictEqual(st.missing_scopes, ['viewcount:write'], 'a requested scope the grant lacks: reconnect fixes it');
        assert.deepStrictEqual(st.site_missing_scopes, ['alerts:trigger'], 'a scope the site never requests: an admin fixes it');
        const codes = st.diagnosis.map((d) => d.code);
        assert.ok(codes.includes('missing_scopes') && codes.includes('site_scopes'), 'both warnings, independently: ' + codes);
        assert.ok(!codes.includes('scopes_ok'));
        const site = st.diagnosis.find((d) => d.code === 'site_scopes');
        assert.ok(!/then you reconnect/i.test(site.message) && /doesn't change that/.test(site.message), 'the site warning never sends the streamer to reconnect');
        let card = await renderCard(st);
        assert.strictEqual((card.actions.match(/powerchatConnect\(\)/g) || []).length, 1, 'one reconnect button');
        assert.ok(/missing: viewcount:write\. Reconnect/.test(card.hint), 'the reconnect line names the grant gap: ' + card.hint);
        assert.ok(!/alerts:trigger[^<]*Reconnect \(one click/.test(card.hint) && !/missing: [^.]*alerts:trigger/.test(card.hint), 'the reconnect line never claims the site gap');
        assert.ok(card.hint.includes('doesn&#39;t ask PowerChat for alerts:trigger'), 'the site warning shows next to the reconnect prompt: ' + card.hint);
        assert.ok(!/enable viewer count, chat, and alerts/.test(card.hint), 'no blanket feature claim for a reconnect');

        // The relay meeting the unrequested scope records an admin note, not "Reconnect needed".
        conn.scope = me.body.data.scopes.join(' ');
        assert.strictEqual(await pc.sendCustomAlert(9, { actorName: 'pat', message: 'hi' }), false);
        assert.ok(conn.last_error && !/reconnect/i.test(conn.last_error) && /site admin/.test(conn.last_error), 'last_error: ' + conn.last_error);
        // Once the grant is whole, the card still shows the last error AND the site warning; no reconnect.
        me.body = { data: { id: '42', username: 'goosely', scopes: settings.powerchat_scopes.split(' ') } };
        st = await status();
        assert.deepStrictEqual(st.missing_scopes, []);
        card = await renderCard(st);
        assert.ok(!/powerchatConnect\(\)/.test(card.actions), 'no reconnect button when only the site lacks a scope');
        assert.ok(card.hint.includes('Note: This site') && card.hint.includes('doesn&#39;t ask PowerChat for alerts:trigger'), 'last_error and the site warning both show: ' + card.hint);
        // A requested scope the grant lacks still says reconnect.
        conn.scope = 'chat:write';
        await pc.sendViewCount(9, 5).catch(() => {});
        assert.ok(/^Reconnect needed: .*viewcount:write/.test(conn.last_error), 'requested-but-missing keeps the reconnect note: ' + conn.last_error);

        // ── 4. explicit-empty ───────────────────────────────────────
        settings.powerchat_scopes = ALL; conn.last_error = null; conn.scope = ALL;
        const wanted = ALL.split(' ');
        // PowerChat names an EMPTY grant: every wanted scope is missing, never "all granted".
        me.body = { data: { id: '42', username: 'goosely', scopes: [] } };
        st = await status();
        assert.strictEqual(st.grant_source, 'live');
        assert.deepStrictEqual(st.missing_scopes, wanted, 'a confirmed empty grant misses everything');
        assert.ok(!st.diagnosis.some((d) => d.code === 'scopes_ok'), 'never "all permissions granted" for an empty grant');
        card = await renderCard(st);
        assert.ok(/powerchatConnect\(\)/.test(card.actions) && !/all \d+ permissions/.test(card.hint));
        me.body = { data: { id: '42', username: 'goosely', scopes: '' } };
        assert.deepStrictEqual((await status()).missing_scopes, wanted, 'an empty scope string is a confirmed empty grant too');
        // PowerChat names no list, and none is saved: unknown, neither missing nor granted.
        me.body = { data: { id: '42', username: 'goosely' } };
        conn.scope = '';
        st = await status();
        assert.strictEqual(st.grant_source, 'unknown');
        assert.deepStrictEqual(st.missing_scopes, []);
        assert.ok(!st.diagnosis.some((d) => d.code === 'scopes_ok'), 'an unknown grant is never "all granted"');
        assert.ok(st.diagnosis.some((d) => d.code === 'grant_unknown'));
        card = await renderCard(st);
        assert.ok(!/all \d+ permissions/.test(card.hint) && /didn&#39;t say which permissions/.test(card.hint), 'card: ' + card.hint);
        // No list from /me but one saved at connect: the saved one is checked, not "verified live".
        conn.scope = 'chat:write';
        st = await status();
        assert.strictEqual(st.grant_source, 'saved');
        assert.ok(st.missing_scopes.includes('viewcount:write'));
        conn.scope = ALL;
        st = await status();
        assert.deepStrictEqual(st.missing_scopes, []);
        assert.ok(!st.diagnosis.some((d) => d.code === 'scopes_ok'), 'a saved list is not "verified live"');
        // A list from the token response alone never claims PowerChat reported it.
        me.body = { data: { id: '42', username: 'goosely' } };
        conn.scope = 'chat:write';
        st = await status();
        assert.ok(/^This connection was saved with a grant missing/.test(st.diagnosis.find((d) => d.code === 'missing_scopes').message),
            'a saved list is not "PowerChat reports"');
        // failed-check: the live check fails (down, refused, token rejected). The relay still gates every
        // send on the saved list, so the scopes it lacks stay missing and the reconnect prompt stays.
        for (const code of [503, 403, 401]) {
            me.status = code; me.body = { error: { message: 'nope' } };
            conn.scope = 'chat:write';
            st = await status();
            assert.strictEqual(st.grant_source, 'saved', `${code}: the saved list is still the grant the relay uses`);
            assert.ok(st.missing_scopes.includes('viewcount:write'), `${code}: a failed check never hides a saved gap: ` + JSON.stringify(st.missing_scopes));
            assert.ok(st.diagnosis.some((d) => d.code === 'me_failed'));
            assert.ok(!st.diagnosis.some((d) => d.code === 'scopes_ok' || d.code === 'grant_unknown'));
            card = await renderCard(st);
            assert.ok(/powerchatConnect\(\)/.test(card.actions), `${code}: the card keeps its reconnect button`);
        }
        // ...and that gap is real: the relay refuses the scope the saved list lacks.
        const posted = sent.length;
        await pc.sendViewCount(9, 5).catch(() => {});
        assert.strictEqual(sent.length, posted, 'no viewer count is sent under a saved grant without viewcount:write');
        // A failed check with nothing saved: unknown, nothing missing, nothing granted.
        me.status = 503; conn.scope = '';
        st = await status();
        assert.strictEqual(st.grant_source, 'unknown');
        assert.deepStrictEqual(st.missing_scopes, []);
        assert.ok(!st.diagnosis.some((d) => d.code === 'scopes_ok'));
        assert.ok(st.diagnosis.some((d) => d.code === 'me_failed'));
        // A real full grant, confirmed live: the only "all granted".
        me.status = 200; me.body = { data: { id: '42', username: 'goosely', scopes: wanted } };
        st = await status();
        assert.ok(st.diagnosis.some((d) => d.code === 'scopes_ok'));
    } finally { pserver.close(); }

    console.log('✅ powerchat event scope / stable chat id tests passed');
})().catch((e) => { console.error('❌', e); process.exit(1); });
