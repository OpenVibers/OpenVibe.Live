'use strict';

// The chat settings' "Your voice" (PUT /api/cosmetics/voice), against a stand-in Inventory: a voice the person owns is
// worn by its instance; a free one goes by alias (inventory.equip-request@1's alias form) so Inventory can give it;
// null clears the slot (a voice picked for their name). An Inventory without the alias form, or none at all, is a 404
// the page turns into a link to the inventory; an unknown voice or a bad body is a 400, and nothing is sent.

const assert = require('assert');
const http = require('http');
const express = require('express');

console.log = () => {};
console.warn = () => {};

const A = 'usr_01JZ0000000000000000000AAA';
const GARY = { id: 'itd_01JZ00000000000000000001V1', kind: 'live.voice', aliases: ['gary'] };
const KAREN = { id: 'itd_01JZ00000000000000000001V2', kind: 'live.voice', aliases: ['karen'] };
const HAT = { id: 'itd_01JZ00000000000000000001H1', kind: 'live.hat', aliases: ['hat_crown'] };
const KAREN_INST = 'inv_01JZ0000000000000000000K01';
const state = { givesFree: false, puts: [] };

const inventory = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const body = raw && /json/.test(String(req.headers['content-type'] || '')) ? JSON.parse(raw) : null;
        const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/oauth/token') return json(200, { access_token: 'tok_live', token_type: 'Bearer', expires_in: 300 });
        if (u.pathname === '/api/v1/definitions') return json(200, { definitions: [GARY, KAREN, HAT] });
        if (u.pathname === '/api/v1/me/items') return json(200, { instances: [{ id: KAREN_INST, definition_id: KAREN.id, state: 'owned', acquired_at: '2026-12-01T00:00:00Z' }], next_cursor: null });
        if (u.pathname === '/api/v1/me/equipped' && req.method === 'PUT') {
            state.puts.push({ subject: req.headers['x-ov-subject'], body });
            if (body.instance_id === null || body.instance_id === KAREN_INST) return json(200, { subject: A, slots: {}, updated_at: '2026-12-28T00:00:00Z' });
            // An Inventory from before the free voices reads only instance_id: "not owned".
            if (!state.givesFree) return json(409, { code: 'inventory.not_owned', detail: 'you do not own that item (or it was used up)' });
            return json(200, { subject: A, slots: {}, updated_at: '2026-12-28T00:00:00Z' });
        }
        return json(404, { code: 'route.not_found' });
    });
});
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

(async () => {
    const url = `http://127.0.0.1:${await listen(inventory)}`;
    process.env.INVENTORY_URL = url;
    process.env.OV_NETWORK_INTERNAL_URL = url;
    process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
    delete process.env.LIVE_DECOR_ANNOUNCE;
    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (80, 'vee', 'Vee', '$sso$')").run();
    await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (80, 'network', '9080', '${A}')`).run();

    const auth = require('../server/auth/auth');
    auth.requireAuth = (req, res, next) => { req.user = { id: 80, username: 'vee', role: 'user' }; next(); };
    const app = express();
    app.use(express.json());
    app.use('/api/cosmetics', require('../server/monetization/cosmetics-routes'));
    const base = `http://127.0.0.1:${await listen(http.createServer(app))}/api/cosmetics`;
    const put = async (body) => {
        const r = await fetch(`${base}/voice`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };

    try {
        // A voice she owns: worn by its instance, for her subject.
        let r = await put({ voice: 'karen' });
        assert.deepStrictEqual([r.status, r.body.voice], [200, 'karen']);
        assert.deepStrictEqual(state.puts.pop(), { subject: A, body: { kind: 'live.voice', slot: 'voice', instance_id: KAREN_INST } });

        // A free voice while Inventory cannot give one yet: a 404 that names the inventory.
        r = await put({ voice: 'gary' });
        assert.deepStrictEqual([r.status, r.body.inventory], [404, 'https://openvibe.my/inventory']);
        assert.deepStrictEqual(state.puts.pop().body, { kind: 'live.voice', slot: 'voice', definition_id: GARY.id });

        // Once it can, the same pick is worn (inventory.equip-request@1: definition_id).
        state.givesFree = true;
        r = await put({ voice: 'gary' });
        assert.deepStrictEqual([r.status, r.body.success, r.body.voice], [200, true, 'gary']);
        assert.deepStrictEqual(state.puts.pop().body, { kind: 'live.voice', slot: 'voice', definition_id: GARY.id });

        // A voice picked for her name: the slot cleared.
        r = await put({ voice: null });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(state.puts.pop().body, { kind: 'live.voice', slot: 'voice', instance_id: null });

        // Not a voice, not a voice id, no body: refused here, nothing sent to Inventory.
        for (const body of [{ voice: 'hat_crown' }, { voice: 'nobody_has_this' }, { voice: '../x' }, {}, { voice: 7 }]) {
            r = await put(body);
            assert.strictEqual(r.status, 400, JSON.stringify(body));
        }
        assert.strictEqual(state.puts.length, 0, 'nothing reached Inventory');

        // Inventory down: an error to show, not a 404 link.
        process.env.INVENTORY_URL = 'http://127.0.0.1:1';
        require('../server/monetization/inventory-client').reset();
        r = await put({ voice: 'gary' });
        assert.strictEqual(r.status, 400);
        assert.match(r.body.error, /briefly unavailable/);
        console.info('cosmetics-voice-pick: ok');
        process.exit(0);
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
})();
