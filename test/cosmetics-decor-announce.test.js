'use strict';
/**
 * Equipping and unequipping in Live announces the person's new decor to Chat through the existing
 * typed ingress (`POST /internal/chat/invalidate` with a `decor` hint), only when LIVE_DECOR_ANNOUNCE=1,
 * never on an unreadable Inventory or a refused operation, and never with an older equip overwriting
 * a newer unequip in either profile-read completion order. No public route is added.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

console.log = () => {};
console.warn = () => {};

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 2000) {
    const end = Date.now() + ms;
    while (!(await fn())) {
        if (Date.now() > end) throw new Error(`timed out: ${label}`);
        await sleep(15);
    }
}

const chatCalls = [];
const chat = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/internal/chat/invalidate') chatCalls.push({ auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
        res.end(JSON.stringify({ ok: true }));
    });
});
const network = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access_token: 'stub-live-token', token_type: 'Bearer', expires_in: 300 }));
    });
});

(async () => {
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${await listen(network)}`;
    process.env.OV_CHAT_INTERNAL_URL = `http://127.0.0.1:${await listen(chat)}`;
    process.env.OV_OAUTH_CLIENT_ID = 'live';
    process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
    delete process.env.LIVE_DECOR_ANNOUNCE;

    // Stand in for the browser's Network session: the route under test is the equip/unequip seam.
    const auth = require('../server/auth/auth');
    auth.requireAuth = (req, res, next) => { req.user = { id: 70, username: 'ana', role: 'user' }; next(); };
    const cosmetics = require('../server/monetization/cosmetics');
    let profile = {};
    cosmetics.equipCosmetic = async () => {
        profile = { hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse', mediaId: 'med_01JZ00000000000000000000B1' }, nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' } };
        return { success: true, slot: 'hat' };
    };
    cosmetics.unequipSlot = async () => { profile = {}; return { success: true, slot: 'hat' }; };
    cosmetics.getCosmeticProfile = async () => profile;

    const app = express();
    app.use(express.json());
    app.use('/api/cosmetics', require('../server/monetization/cosmetics-routes'));
    const server = http.createServer(app);
    const port = await listen(server);
    const post = async (p, body) => {
        const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
    const waitInvalidate = async (pred) => {
        let hit = null;
        await until(() => { hit = chatCalls.find((c) => c.body && c.body.user === 70 && pred(c.body)); return !!hit; }, 'matching Chat invalidate');
        return hit;
    };

    try {
        // Rollout default: announcements stay off until Chat scopes delivery and strips non-display fields.
        const offEq = await post('/api/cosmetics/equip', { itemId: 'hat_crown' });
        assert.strictEqual(offEq.status, 200, JSON.stringify(offEq.body));
        await sleep(80);
        assert.strictEqual(chatCalls.length, 0, 'no announcement while LIVE_DECOR_ANNOUNCE is unset');

        process.env.LIVE_DECOR_ANNOUNCE = '1';
        const eq = await post('/api/cosmetics/equip', { itemId: 'hat_crown' });
        assert.strictEqual(eq.status, 200, JSON.stringify(eq.body));
        const announce = await waitInvalidate((b) => b.decor && b.decor.hatFX);
        assert.strictEqual(announce.auth, 'Bearer stub-live-token', 'announced through Live’s typed Chat ingress');
        assert.match(announce.body.key, /^live:invalidate:/, 'with an idempotency key');
        assert.deepStrictEqual(announce.body, {
            key: announce.body.key,
            user: 70,
            decor: { hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse', mediaId: 'med_01JZ00000000000000000000B1' }, nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' } },
        });

        const un = await post('/api/cosmetics/unequip', { slot: 'hat' });
        assert.strictEqual(un.status, 200, JSON.stringify(un.body));
        const cleared = await waitInvalidate((b) => b.decor && Object.keys(b.decor).length === 0);
        assert.deepStrictEqual(cleared.body.decor, {});

        // A refused equip never announces.
        cosmetics.equipCosmetic = async () => ({ error: 'You don\'t own this cosmetic' });
        const beforeRefusal = chatCalls.length;
        const refused = await post('/api/cosmetics/equip', { itemId: 'fx_golden' });
        assert.strictEqual(refused.status, 400);
        await sleep(80);
        assert.strictEqual(chatCalls.length, beforeRefusal, 'nothing is announced on a refusal');

        // An Inventory error is unavailable, not a verified empty profile: the Chat decor is not cleared.
        cosmetics.equipCosmetic = async () => ({ success: true, slot: 'hat' });
        cosmetics.getCosmeticProfile = async () => null;
        const beforeUnavailable = chatCalls.length;
        const unavailableEq = await post('/api/cosmetics/equip', { itemId: 'hat_crown' });
        assert.strictEqual(unavailableEq.status, 200, JSON.stringify(unavailableEq.body));
        await sleep(100);
        assert.strictEqual(chatCalls.length, beforeUnavailable, 'an unreadable Inventory announces nothing (never clears)');

        // A late equip read resolving after the newer unequip read cannot restore the hat (both completion orders).
        const deferred = () => {
            const list = [];
            cosmetics.getCosmeticProfile = () => new Promise((resolve) => list.push(resolve));
            return list;
        };
        const crown = { hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' } };

        // Order A: newer clear resolves first, older equip resolves last and is skipped.
        let waits = deferred();
        let r = await post('/api/cosmetics/equip', { itemId: 'hat_crown' });
        assert.strictEqual(r.status, 200);
        await until(() => waits.length === 1, 'equip profile read started');
        r = await post('/api/cosmetics/unequip', { slot: 'hat' });
        assert.strictEqual(r.status, 200);
        await until(() => waits.length === 2, 'unequip profile read started');
        let mark = chatCalls.length;
        waits[1]({});
        await until(() => chatCalls.length === mark + 1, 'clear announced');
        assert.deepStrictEqual(chatCalls[mark].body.decor, {});
        waits[0](crown);
        await sleep(80);
        assert.strictEqual(chatCalls.length, mark + 1, 'late equip after unequip does not restore the hat');

        // Order B: older equip resolves first while the newer clear is still pending; the newest wins alone.
        waits = deferred();
        r = await post('/api/cosmetics/equip', { itemId: 'hat_crown' });
        assert.strictEqual(r.status, 200);
        await until(() => waits.length === 1, 'equip profile read started');
        r = await post('/api/cosmetics/unequip', { slot: 'hat' });
        assert.strictEqual(r.status, 200);
        await until(() => waits.length === 2, 'unequip profile read started');
        mark = chatCalls.length;
        waits[0](crown);
        await sleep(80);
        assert.strictEqual(chatCalls.length, mark, 'stale equip yield to a newer operation even when it resolves first');
        waits[1]({});
        await until(() => chatCalls.length === mark + 1, 'latest clear announced');
        assert.deepStrictEqual(chatCalls[mark].body.decor, {});

        console.info('cosmetics decor announce: gated rollout, strict empty vs unavailable, refusal quiet, latest equip/unequip wins in both orders');
    } finally {
        server.close();
        chat.close();
        network.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
