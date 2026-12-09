'use strict';

// A membership's looks (the owner's 12-07 §10: Plus and Pro include "look (colors/marks/emotes)"). With stand-ins for
// OpenVibe.Inventory and OpenVibe.Billing: a Plus member sees every look up to tier 2 in their inventory, marked
// included; wearing one grants it as an Inventory lease that ends with the membership (expires_at = the period's end),
// then equips it; a look above the plan's tier, or a one-of-a-kind one, is not theirs; someone without a membership
// sees and wears only what they own; Billing down is no membership.

const assert = require('assert');
const http = require('http');

console.log = () => {};
console.warn = () => {};

const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const PERIOD_END = new Date(Date.now() + 20 * 86_400_000).toISOString();
const DEFS = [
    { id: 'itd_01JZ00000000000000000001R1', kind: 'live.name_effect', aliases: ['fx_rainbow'] },
    { id: 'itd_01JZ00000000000000000001R2', kind: 'live.name_effect', aliases: ['fx_golden'] },
    { id: 'itd_01JZ00000000000000000001R3', kind: 'live.name_effect', aliases: ['fx_galaxy'] },
    { id: 'itd_01JZ00000000000000000001R4', kind: 'live.name_effect', aliases: ['fx_vegas'] },
];
const state = { instances: [], slots: {}, grants: [], billingDown: false, plans: { [A]: 'plus' } };
let seq = 0;

function stub() {
    return http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = chunks.length && /json/.test(String(req.headers['content-type'] || '')) ? JSON.parse(Buffer.concat(chunks).toString()) : null;
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            const u = new URL(req.url, 'http://x');
            if (u.pathname === '/oauth/token') return json(200, { access_token: 'tok_live', token_type: 'Bearer', expires_in: 300 });
            const ent = u.pathname.match(/^\/api\/v1\/entitlements\/(usr_[0-9A-Z]+)$/);
            if (ent) {
                if (state.billingDown) return json(503, { code: 'down' });
                const plan = state.plans[ent[1]];
                return json(200, { subject: { type: 'user', id: ent[1] }, entitlements: plan ? [{ kind: 'membership', scope: plan, active: true, expires_at: PERIOD_END }] : [] });
            }
            if (u.pathname === '/api/v1/definitions') return json(200, { definitions: DEFS });
            if (u.pathname === '/api/v1/me/items') return json(200, { subject: req.headers['x-ov-subject'], instances: state.instances.filter((i) => i.owner === req.headers['x-ov-subject']), definitions: {} });
            if (/^\/api\/v1\/people\/[^/]+\/equipped$/.test(u.pathname)) return json(200, { subject: A, slots: state.slots, updated_at: new Date().toISOString() });
            if (u.pathname === '/api/v1/grants' && req.method === 'POST') {
                state.grants.push(body);
                const inst = { id: `inv_01JZ000000000000000000${String(++seq).padStart(4, '0')}`, definition_id: body.definition_id, owner: body.subject, origin: 'granted', state: 'owned', ...(body.expires_at ? { expires_at: body.expires_at } : {}) };
                state.instances.push(inst);
                return json(201, { instance: inst, created: true });
            }
            if (u.pathname === '/api/v1/me/equipped' && req.method === 'PUT') {
                const inst = state.instances.find((i) => i.id === body.instance_id);
                state.slots[`${body.kind}:${body.slot}`] = { instance_id: inst.id, definition_id: inst.definition_id };
                return json(200, { subject: A, slots: state.slots, updated_at: new Date().toISOString() });
            }
            return json(404, { code: 'route.not_found' });
        });
    });
}

(async () => {
    const server = stub();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    process.env.INVENTORY_URL = url;
    process.env.OV_NETWORK_INTERNAL_URL = url;
    process.env.OV_BILLING_INTERNAL_URL = url;
    process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (80, 'mia', 'Mia', '$sso$'), (81, 'ned', 'Ned', '$sso$')").run();
    await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (80, 'network', '9101', '${A}'), (81, 'network', '9102', '${B}')`).run();
    const cosmetics = require('../server/monetization/cosmetics');

    try {
        // A Plus member sees what Plus includes (tier 2 and under), marked included; never tier 3, never one-of-a-kind.
        const full = await cosmetics.getFullInventory(80);
        const names = full.categories.name_effect.map((c) => [c.itemId, c.included || null]);
        assert.ok(names.some(([id, inc]) => id === 'fx_rainbow' && inc === 'plus'), JSON.stringify(names));
        assert.ok(names.some(([id, inc]) => id === 'fx_golden' && inc === 'plus'));
        assert.ok(!names.some(([id]) => id === 'fx_galaxy'), 'tier 3 is not in Plus');
        assert.ok(!names.some(([id]) => id === 'fx_vegas'), 'a one-of-a-kind look is never included');
        assert.strictEqual(full.membership, 'plus');

        // Wearing one grants it as a lease to the period's end, then equips it.
        const worn = await cosmetics.equipCosmetic(80, 'fx_golden');
        assert.strictEqual(worn.success, true, JSON.stringify(worn));
        const g = state.grants.find((x) => x.definition_id === 'itd_01JZ00000000000000000001R2');
        assert.ok(g, 'granted');
        assert.strictEqual(g.expires_at, PERIOD_END, 'a lease that ends with the membership');
        assert.match(g.reason, /included with Plus/);
        assert.ok(Object.values(state.slots).some((x) => x.definition_id === 'itd_01JZ00000000000000000001R2'), 'equipped');

        // Above the plan's tier: refused.
        assert.strictEqual((await cosmetics.equipCosmetic(80, 'fx_galaxy')).error, 'You don\'t own this cosmetic');

        // Someone without a membership sees and wears only what they own.
        const plain = await cosmetics.getFullInventory(81);
        assert.strictEqual(plain.categories.name_effect.length, 0);
        assert.strictEqual(plain.membership, undefined);
        assert.strictEqual((await cosmetics.equipCosmetic(81, 'fx_rainbow')).error, 'You don\'t own this cosmetic');
        assert.ok(!state.grants.some((x) => x.subject === B), 'nothing granted to a non-member');

        console.info('cosmetics-member-looks: Plus sees and wears its looks as leases; above its tier, one-of-a-kind and non-members do not');
    } finally {
        server.close();
        await db.close?.();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
