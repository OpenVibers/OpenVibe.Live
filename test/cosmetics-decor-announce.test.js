'use strict';
/**
 * Equipping and unequipping in Live announces the person's new decor to Chat through the existing
 * typed ingress (`POST /internal/chat/invalidate` with a `decor` hint), so Chat's cache and every
 * open chat can change the hat/name effect/badges at once. No public route is added.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

console.log = () => {};
console.warn = () => {};

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
        for (let i = 0; i < 100; i++) {
            const hit = chatCalls.find((c) => c.body && c.body.user === 70 && pred(c.body));
            if (hit) return hit;
            await sleep(20);
        }
        throw new Error(`no matching Chat invalidate (got ${JSON.stringify(chatCalls.map((c) => c.body))})`);
    };

    try {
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
        const before = chatCalls.length;
        const refused = await post('/api/cosmetics/equip', { itemId: 'fx_golden' });
        assert.strictEqual(refused.status, 400);
        await sleep(80);
        assert.strictEqual(chatCalls.length, before, 'nothing is announced on a refusal');

        console.info('cosmetics decor announce: equip and unequip tell Chat the new decor; refusals stay quiet');
    } finally {
        server.close();
        chat.close();
        network.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
