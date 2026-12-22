'use strict';
// "lets make the $4.99 plan to $5 just to make it clean with our $10 plan" (the owner, 12-22). Billing said 5 the same day;
// Live's own setting, and what it fell back to when Billing did not answer, still said 4.99.
//
// The fallback is something to show, never a price to buy at (the review of #1767): Billing charges a channel's own tier-1
// price, so when Billing's price cannot be read the dialog shows the fallback, marked, and offers no way to buy; the
// dialog sends the price it showed and Live refuses it unless Billing still charges exactly that. A dialog's heading and
// its buttons come from the same answer: a late reply for a channel opened before does not price the one open now.
//   NODE_OPTIONS=--import=./test/helpers/pg-preload.mjs node test/sub-price-five.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parseHTML } = require('linkedom');
const { startNetwork, startBilling } = require('./billing-stub');

process.env.NODE_ENV = 'test';
process.env.OV_OAUTH_CLIENT_ID = 'live';
process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
process.env.OV_BILLING_TIMEOUT_MS = '1500';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const SID = { ann: 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1', bob: 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2' };

// ── The Subscribe dialog: the real functions from public/js/vibes.js, in linkedom ─────────────
const vibesSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'vibes.js'), 'utf8');
const fnSource = (name) => {
    const start = vibesSrc.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `${name} exists`);
    return vibesSrc.slice(start, vibesSrc.indexOf('\n}\n', start) + 2);
};
const DIALOG = ['openvibeSubscribeModal', '_initSubscribe', 'doSubscribe', 'showSubscribeModal'];

function page() {
    const { document } = parseHTML('<!doctype html><html><body><div id="modal-overlay"><div id="modal-content"></div></div></body></html>');
    const asks = [];
    const posts = [];
    const toasts = [];
    const env = {
        document, window: { OpenVibeNavbar: { refreshWallet: () => {} } }, currentUser: { id: 2 },
        esc: (s) => String(s), toast: (m, kind) => toasts.push([kind, m]), showModal: () => {}, closeModal: () => {},
        api: (p, opts) => {
            if (opts && opts.method === 'POST') { posts.push(opts.body); return Promise.resolve({ ok: true }); }
            return new Promise((resolve, reject) => asks.push({ path: p, resolve, reject }));
        },
    };
    const keys = Object.keys(env);
    // eslint-disable-next-line no-new-func
    const fns = new Function(...keys, `${DIALOG.map(fnSource).join('\n')}\nreturn { ${DIALOG.join(', ')} };`)(...keys.map((k) => env[k]));
    const flush = () => new Promise((r) => setImmediate(r));
    const cfg = { enabled: true, paymentsMaster: true, providers: { stripe: true }, subPriceUsd: 5 };
    /** Answer the two reads one dialog made: [config, channel] from asks[i], asks[i + 1]. */
    const answer = async (i, channel) => {
        asks[i].resolve(cfg);
        if (channel === 'fail') asks[i + 1].reject({ status: 502, message: 'Bad gateway' });
        else asks[i + 1].resolve(channel);
        await flush(); await flush();
    };
    const box = () => document.getElementById('subscribe-options');
    const heading = () => document.getElementById('sub-price-line').textContent;
    return { ...fns, document, asks, posts, toasts, answer, box, heading, flush };
}
const channel = (cents, extra = {}) => ({ subject_id: 'usr_x', subscribed: false, subscriberCount: 1, priceUsd: cents / 100, priceConfirmed: true, priceCents: cents, powerchat: {}, ...extra });
const FALLBACK = { subject_id: 'usr_x', subscribed: false, subscriberCount: 0, priceUsd: 5, priceConfirmed: false, priceCents: null, powerchat: {} };

async function dialogChecks() {
    // 1. Billing's price could not be read: $5 is shown, marked, and nothing can be bought at it.
    {
        const p = page();
        p.showSubscribeModal('dear');
        await p.answer(0, FALLBACK);
        assert.match(p.heading(), /^\$5\.00\/month \(not confirmed\)/, 'the fallback stays visible, marked');
        assert.ok(!/doSubscribe\(/.test(p.box().innerHTML), 'no Subscribe button under an unconfirmed price');
        assert.match(p.box().textContent, /couldn’t be confirmed/);
        await p.doSubscribe('dear', 'bucks');
        assert.deepEqual(p.posts, [], 'a click from an old button posts nothing without a confirmed price');
        assert.equal(p.toasts[0][0], 'error');
    }
    // 1. A confirmed price: the buttons, and the price they showed goes with the purchase.
    {
        const p = page();
        p.showSubscribeModal('dear');
        await p.answer(0, channel(1200));
        assert.match(p.heading(), /^\$12\.00\/month · 1 subscriber$/);
        assert.match(p.box().innerHTML, /doSubscribe\('dear','bucks'\)/);
        await p.doSubscribe('dear', 'bucks');
        assert.equal(p.posts.length, 1);
        assert.equal(p.posts[0].price_cents, 1200, 'the dialog quotes the price it showed');
    }
    // 2. $5 channel opened, then a $12 channel; the $12 answer lands first, the $5 one last. The open dialog stays $12.
    {
        const p = page();
        p.showSubscribeModal('five');
        p.showSubscribeModal('twelve');
        assert.equal(p.asks.length, 4);
        await p.answer(2, channel(1200));
        await p.answer(0, channel(500));
        assert.match(p.heading(), /^\$12\.00\/month/, 'the heading is the open dialog\'s, not the late reply\'s');
        assert.match(p.box().innerHTML, /Subscribe with Card — \$12\.00\/mo/, 'the card button under it says the same');
        assert.equal(p.box().dataset.streamer, 'twelve');
        assert.equal(p.box().dataset.priceCents, '1200');
        await p.doSubscribe('twelve', 'bucks');
        assert.equal(p.posts[0].price_cents, 1200);
    }
    // 2. A late failure for the dialog opened before leaves the open one alone; the open one's own failure says so.
    {
        const p = page();
        p.showSubscribeModal('five');
        p.showSubscribeModal('twelve');
        await p.answer(2, channel(1200));
        await p.answer(0, 'fail');
        assert.match(p.heading(), /^\$12\.00\/month/);
        assert.match(p.box().innerHTML, /doSubscribe\('twelve','bucks'\)/, 'the late failure does not replace the open dialog');
        p.showSubscribeModal('twelve');
        await p.answer(4, 'fail');
        assert.equal(p.box().textContent.trim(), 'Subscriptions unavailable.');
    }
    quiet('  ✓ the dialog: an unconfirmed price is shown but not sold; heading and buttons come from one answer');
}

// ── The server: Billing's tier-1 price is confirmed before any purchase ───────────────────────
async function serverChecks() {
    const network = await startNetwork();
    const billing = await startBilling({ network });
    process.env.OV_NETWORK_INTERNAL_URL = network.url;
    process.env.OV_BILLING_INTERNAL_URL = billing.url;
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    const row = await db.get("SELECT value FROM site_settings WHERE key = 'sub_price_usd'");
    assert.equal(Number(row.value), 5, 'the migrated setting');

    const addUser = async (id, username, role) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', ?, 0)`).run(id, username, username, `${username}@x`, role);
    await addUser(2, 'ann', 'user');
    await addUser(3, 'bob', 'streamer');
    const link = async (uid, sid) => await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)").run(uid, String(100 + uid), sid);
    await link(2, SID.ann); await link(3, SID.bob);
    await db.ensureChannel(3);

    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const id = Number(req.headers['x-test-user'] || 0); const u = id ? await db.getUserById(id) : null; if (u) req.user = u; return u; };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => u ? next() : res.status(401).json({ error: 'Authentication required' })).catch(next); };
    auth.optionalAuth = (req, res, next) => { signIn(req).then(() => next()).catch(next); };
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/payments', require('../server/monetization/payments-routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const call = async (method, p, user, body) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, {
            method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* */ }
        return { status: res.status, json, text };
    };
    const charges = (n) => billing.calls.slice(n).filter((c) => c.method === 'POST');
    billing.fund(SID.ann, 5000);
    billing.state.tierOne = 1200;          // bob's tier 1 is $12

    try {
        // 1. Billing's tiers do not answer: $5 is shown, unconfirmed, and a purchase is refused before any charge.
        billing.state.tiersFail = true;
        const ch = await call('GET', '/api/payments/channel/bob', 2);
        assert.equal(ch.status, 200, ch.text);
        assert.deepEqual({ usd: ch.json.priceUsd, confirmed: ch.json.priceConfirmed, cents: ch.json.priceCents }, { usd: 5, confirmed: false, cents: null });
        let n = billing.calls.length;
        let r = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks', price_cents: 500 });
        assert.equal(r.status, 503, r.text); assert.equal(r.json.price_unconfirmed, true);
        assert.deepEqual(charges(n), [], 'nothing charged without a confirmed price');
        r = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks' });
        assert.equal(r.status, 503, 'nor without a quote');
        billing.state.tiersFail = false;

        // 1. Billing answers $12: a $5 quote is refused with the real price; nothing is charged.
        const ok = await call('GET', '/api/payments/channel/bob', 2);
        assert.deepEqual({ usd: ok.json.priceUsd, confirmed: ok.json.priceConfirmed, cents: ok.json.priceCents }, { usd: 12, confirmed: true, cents: 1200 });
        n = billing.calls.length;
        r = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks', price_cents: 500 });
        assert.equal(r.status, 409, r.text);
        assert.deepEqual({ changed: r.json.price_changed, cents: r.json.price_cents }, { changed: true, cents: 1200 });
        assert.match(r.json.error, /\$12\.00\/month/);
        assert.deepEqual(charges(n), []);
        for (const provider of ['stripe', 'powerchat_site']) {
            r = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider, price_cents: 500 });
            assert.equal(r.status, provider === 'stripe' ? 403 : 409, `${provider}: ${r.text}`);
        }
        assert.deepEqual(charges(n), [], 'no intent at a price the buyer was not shown');
        r = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks', price_cents: '1200' });
        assert.equal(r.status, 400, 'a quote is whole cents');

        // The confirmed quote buys tier 1, the tier whose price was confirmed.
        n = billing.calls.length;
        r = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks', price_cents: 1200 });
        assert.equal(r.status, 200, r.text);
        const posted = charges(n);
        assert.equal(posted.length, 1); assert.equal(posted[0].path, '/subscriptions');
        assert.equal(posted[0].body.tier, 1);
        assert.ok(!('price_cents' in posted[0].body), 'Live never sets the price Billing charges');

        // 3. The guards before the price still answer first, and charge nothing: anonymous, frozen, self, already active.
        n = billing.calls.length;
        assert.equal((await call('POST', '/api/payments/subscribe', 0, { streamer: 'bob', provider: 'bucks', price_cents: 1200 })).status, 401);
        assert.equal((await call('POST', '/api/payments/subscribe', 3, { streamer: 'bob', provider: 'bucks', price_cents: 1200 })).status, 400);
        assert.equal((await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks', price_cents: 1200 })).status, 409);
        await db.setSetting('money_writes_frozen', 'true');
        assert.equal((await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks', price_cents: 1200 })).status, 503);
        await db.setSetting('money_writes_frozen', 'false');
        assert.deepEqual(charges(n), []);
        assert.ok(!billing.calls.slice(n).some((c) => /^\/tiers\//.test(c.path)), 'the price is asked only once the buyer may buy');
        quiet('  ✓ the server: no purchase without Billing\'s price, none at a price that is not Billing\'s');
    } finally {
        server.closeAllConnections && server.closeAllConnections();
        await new Promise((r) => server.close(r));
        await billing.close(); await network.close();
    }
}

(async () => {
    await dialogChecks();
    await serverChecks();
    quiet('sub-price-five: a membership is $5, and what is bought is what was shown');
    process.exit(0);
})().catch((e) => { quiet(e); process.exit(1); });
