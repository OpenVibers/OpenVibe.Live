'use strict';
// "lets make the $4.99 plan to $5 just to make it clean with our $10 plan" (the owner, 12-22). Billing said 5 the same day;
// Live's own setting, and what it fell back to when Billing did not answer, still said 4.99.
//
// The fallback is something to show, never a price to buy at (the review of #1767): Billing charges a channel's own tier-1
// price, so when Billing's price cannot be read the dialog shows the fallback, marked, and offers no way to buy; the
// dialog sends the price it showed and Live refuses it unless Billing still charges exactly that. A dialog's heading and
// its buttons come from the same answer: a late reply for a channel opened before does not price the one open now.
// The second review: the confirmed price is the debit itself (Live sends it to Billing, so neither a price change between
// Live's read and the write nor an owner's later replay can charge another), an archived tier 1 is not sold, a direct
// PowerChat checkout names the account it is paid to, the site-route fee shown is Billing's, and the $5 migration has a
// number of its own.
// The third review: the checkout is checked whole. A PowerChat button shows the total, so the dialog sends it and Live
// refuses a checkout whose total is not that one (a fee that rose from 10 % to 20 % turns a $5.50 button into a $6
// checkout); the route is the one pressed (a streamer's own PowerChat that went away is not swapped for the site's, which
// adds a fee); and the owner's replay of a Vibes subscription whose debit never reached Billing checks the tier again
// (archived since, priced otherwise since, or the member at another tier: not replayed).
// The fourth review: a buyer's retry that went through used a fresh key, so the owner's replay of the original, unused
// key would buy a second month. A replay for a member who holds the membership, or whose membership was paid after the
// action was made, is reconciled in Live's journal with no debit.
// The fifth review: a double-click sends one purchase, and a retry the same key, while the server lets one subscribe
// per buyer and channel run at a time (two keys would be two debits); a key the owner closed without a debit, or one
// whose month has ended, is not reported as "Subscribed!"; and a member sees the price of their own membership, or a
// price marked as not confirmed, never an unconfirmed one as definite.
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

const SID = {
    ann: 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1', bob: 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2', carl: 'usr_01JAB2C3D4E5F6G7H8J9K0MNC3',
    dan: 'usr_01JAB2C3D4E5F6G7H8J9K0MND4', erin: 'usr_01JAB2C3D4E5F6G7H8J9K0MNE5', fay: 'usr_01JAB2C3D4E5F6G7H8J9K0MNF6', dora: 'usr_01JAB2C3D4E5F6G7H8J9K0MNG7',
};

// ── The Subscribe dialog: the real functions from public/js/vibes.js, in linkedom ─────────────
const vibesSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'vibes.js'), 'utf8');
const fnSource = (name) => {
    const start = vibesSrc.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `${name} exists`);
    return vibesSrc.slice(start, vibesSrc.indexOf('\n}\n', start) + 2);
};
const lineFnSource = (name) => {   // a one-line function of the file (escHb: the dialog escapes the names it shows)
    const line = vibesSrc.split('\n').find((l) => l.startsWith(`function ${name}(`));
    assert.ok(line, `${name} exists`);
    return line;
};
const constSource = (name) => {   // a one-line constant of the file
    const line = vibesSrc.split('\n').find((l) => l.startsWith(`const ${name} = `));
    assert.ok(line, `${name} exists`);
    return line;
};
const DIALOG = ['openvibeSubscribeModal', '_initSubscribe', 'doSubscribe', 'showSubscribeModal'];

function page() {
    const { document } = parseHTML('<!doctype html><html><body><div id="modal-overlay"><div id="modal-content"></div></div></body></html>');
    const asks = [];
    const posts = [];
    const heads = [];
    const toasts = [];
    const ctl = { reply: () => Promise.resolve({ ok: true }) };
    const env = {
        document, window: { OpenVibeNavbar: { refreshWallet: () => {} } }, currentUser: { id: 2 },
        esc: (s) => String(s), toast: (m, kind) => toasts.push([kind, m]), showModal: () => {}, closeModal: () => {},
        api: (p, opts) => {
            if (opts && opts.method === 'POST') { posts.push(opts.body); heads.push((opts && opts.headers) || {}); return ctl.reply(); }
            return new Promise((resolve, reject) => asks.push({ path: p, resolve, reject }));
        },
    };
    const keys = Object.keys(env);
    // eslint-disable-next-line no-new-func
    const fns = new Function(...keys, `let _subscribeInFlight = false; let _subscribeAttempt = null;\n${['PAYMENTS_UNKNOWN', '_paymentsClosed', '_usd'].map(constSource).join('\n')}\n${[...DIALOG, '_newRequestKey', '_paymentsClosedNote'].map(fnSource).join('\n')}\n${lineFnSource('escHb')}\nreturn { ${DIALOG.join(', ')} };`)(...keys.map((k) => env[k]));
    const flush = () => new Promise((r) => setImmediate(r));
    const cfg = { enabled: true, paymentsMaster: true, providers: { stripe: true }, subPriceUsd: 5, payments: { open: true } };   // closed: payments-closed-chrome.test.js
    /** Answer the two reads one dialog made: [config, channel] from asks[i], asks[i + 1]. */
    const answer = async (i, channel) => {
        asks[i].resolve(cfg);
        if (channel === 'fail') asks[i + 1].reject({ status: 502, message: 'Bad gateway' });
        else asks[i + 1].resolve(channel);
        await flush(); await flush();
    };
    const box = () => document.getElementById('subscribe-options');
    const heading = () => document.getElementById('sub-price-line').textContent;
    return { ...fns, document, asks, posts, heads, ctl, toasts, answer, box, heading, flush };
}
const channel = (cents, extra = {}) => ({ subject_id: 'usr_x', subscribed: false, subscriberCount: 1, priceUsd: cents / 100, priceConfirmed: true, priceCents: cents, powerchat: {}, ...extra });
const FALLBACK = { subject_id: 'usr_x', subscribed: false, subscriberCount: 0, priceUsd: 5, priceConfirmed: false, priceCents: null, powerchat: {} };

async function dialogChecks() {
    // 1. Billing's price could not be read: $5 is shown, marked, and nothing can be bought at it.
    {
        const p = page();
        p.showSubscribeModal('dear');
        assert.equal(p.box().getAttribute('data-streamer'), 'dear', 'the dialog pays the channel it was opened for');
        assert.match(p.document.querySelector('h3').textContent, /Subscribe to dear$/, 'and names that channel');
        await p.answer(0, FALLBACK);
        assert.match(p.heading(), /^\$5\/month \(not confirmed\)/, 'the fallback stays visible, marked');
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
        assert.match(p.heading(), /^\$12\/month · 1 subscriber$/);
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
        assert.match(p.heading(), /^\$12\/month/, 'the heading is the open dialog\'s, not the late reply\'s');
        assert.match(p.box().innerHTML, /Subscribe with Card — \$12\/mo/, 'the card button under it says the same');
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
        assert.match(p.heading(), /^\$12\/month/);
        assert.match(p.box().innerHTML, /doSubscribe\('twelve','bucks'\)/, 'the late failure does not replace the open dialog');
        p.showSubscribeModal('twelve');
        await p.answer(4, 'fail');
        assert.equal(p.box().textContent.trim(), 'Subscriptions unavailable.');
    }
    // 3. An archived tier 1: no price, no buttons, and the fallback is not passed off as one.
    {
        const p = page();
        p.showSubscribeModal('dear');
        await p.answer(0, { ...FALLBACK, notSold: true });
        assert.match(p.heading(), /^Memberships not sold right now · 0 subscribers$/);
        assert.ok(!/doSubscribe\(/.test(p.box().innerHTML), 'no Subscribe button for a tier Billing does not sell');
        assert.match(p.box().textContent, /doesn’t sell memberships/);
    }
    // 4. Each button sends the total it showed: the site's PowerChat its fee included, the others the price itself.
    {
        const p = page();
        p.showSubscribeModal('dear');
        await p.answer(0, channel(500, { powerchat: { direct: true, site: true, feePct: 10, feeConfirmed: true, siteFeeUsd: 0.5, siteTotalUsd: 5.5 } }));
        assert.match(p.box().innerHTML, /OpenVibe’s PowerChat — \$5\.50/);
        await p.doSubscribe('dear', 'powerchat_site');
        await p.doSubscribe('dear', 'powerchat');
        await p.doSubscribe('dear', 'bucks');
        assert.deepEqual(p.posts.map((b) => [b.provider, b.price_cents, b.total_cents]), [['powerchat_site', 500, 550], ['powerchat', 500, 500], ['bucks', 500, 500]]);
        p.box().dataset.priceUnits = '500';   // as the button names them when the config has a rate (payments-closed-chrome)
        for (const how of ['powerchat', 'bucks']) await p.doSubscribe('dear', how);
        assert.deepEqual(p.posts.map((b) => b.price_units), [undefined, undefined, undefined, undefined, 500], 'the Vibes button sends the Vibes it named, and only that one');
    }
    // 5. (The fifth review, 1.) A double-click while the first purchase is on its way: one POST, with a key; a retry
    // after no answer sends that key again (Billing applies it once); a refusal or a success ends it.
    {
        const p = page();
        p.showSubscribeModal('dear');
        await p.answer(0, channel(500));
        let release;
        p.ctl.reply = () => new Promise((r) => { release = r; });
        const first = p.doSubscribe('dear', 'bucks');
        const second = p.doSubscribe('dear', 'bucks');
        await p.flush();
        assert.equal(p.posts.length, 1, 'the second click of a double-click posts nothing');
        release({ ok: true });
        await Promise.all([first, second]);
        const key = (h) => h['Idempotency-Key'];
        assert.match(key(p.heads[0]), /^subscribe-[A-Za-z0-9._-]{8,100}$/, 'the purchase carries an Idempotency-Key');
        p.ctl.reply = () => Promise.reject({ status: 504, message: 'Billing did not confirm this in time.' });
        await p.doSubscribe('dear', 'bucks');
        await p.doSubscribe('dear', 'bucks');
        assert.notEqual(key(p.heads[1]), key(p.heads[0]), 'a purchase after one that went through has a key of its own');
        assert.equal(key(p.heads[2]), key(p.heads[1]), 'a retry after no answer sends the same key');
        p.ctl.reply = () => Promise.reject({ status: 409, message: 'Already subscribed' });
        await p.doSubscribe('dear', 'bucks');
        assert.equal(key(p.heads[3]), key(p.heads[1]));
        p.ctl.reply = () => Promise.resolve({ ok: true });
        await p.doSubscribe('dear', 'bucks');
        assert.notEqual(key(p.heads[4]), key(p.heads[3]), 'a refusal ends that purchase');
        await p.doSubscribe('dear', 'stripe');
        assert.notEqual(key(p.heads[5]), key(p.heads[4]), 'another way to pay is another purchase');
    }
    // 6. (The fifth review, 3.) A member: the price of their own membership when Billing named it; else the channel's,
    // marked as not confirmed when Billing's tier price could not be read, and as the price for new members when it was.
    {
        const p = page();
        p.showSubscribeModal('dear');
        await p.answer(0, { ...FALLBACK, subscribed: true });
        assert.match(p.heading(), /^\$5\/month \(not confirmed\) · /, 'an unconfirmed price is marked for a member too');
        p.showSubscribeModal('dear');
        await p.answer(2, channel(500, { subscribed: true, memberPriceCents: 1200 }));
        assert.match(p.heading(), /^\$12\/month \(your membership\) · /, 'a member renewing at $12 sees $12');
        p.showSubscribeModal('dear');
        await p.answer(4, { ...FALLBACK, subscribed: true, memberPriceCents: 1200 });
        assert.match(p.heading(), /^\$12\/month \(your membership\) · /, 'their own price stands while the tier price is unknown');
        p.showSubscribeModal('dear');
        await p.answer(6, channel(500, { subscribed: true }));
        assert.match(p.heading(), /^\$5\/month for new members · /);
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
    // 2. Every migration has a number of its own (openvibe-sdk's migrator refuses a duplicate at startup).
    const migrations = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => /^\d{4}_.+\.sql$/.test(f));
    const numbers = migrations.map((f) => f.slice(0, 4));
    assert.deepEqual(numbers.filter((x, i) => numbers.indexOf(x) !== i), [], 'no two migrations share a number');
    assert.ok(migrations.includes('0076_sub_price_five_dollars.sql'));

    const addUser = async (id, username, role) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', ?, 0)`).run(id, username, username, `${username}@x`, role);
    await addUser(2, 'ann', 'user');
    await addUser(3, 'bob', 'streamer');
    await addUser(4, 'carl', 'streamer');
    await addUser(5, 'dan', 'user');
    await addUser(6, 'erin', 'user');
    await addUser(7, 'fay', 'user'); await addUser(8, 'dora', 'streamer');
    const link = async (uid, sid) => await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)").run(uid, String(100 + uid), sid);
    await link(2, SID.ann); await link(3, SID.bob); await link(4, SID.carl); await link(5, SID.dan); await link(6, SID.erin); await link(7, SID.fay); await link(8, SID.dora);
    await db.ensureChannel(3); await db.ensureChannel(4);
    await db.setSetting('sub_site_route_fee_pct', '10');     // Live's own setting; Billing's fee is set apart below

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
    const call = async (method, p, user, body, headers = {}) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, {
            method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}), ...headers },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* */ }
        return { status: res.status, json, text };
    };
    const charges = (n) => billing.calls.slice(n).filter((c) => c.method === 'POST');
    billing.fund(SID.ann, 5000); billing.fund(SID.dan, 5000); billing.fund(SID.erin, 5000); billing.fund(SID.fay, 5000);
    billing.state.tierOne = 1200;          // bob's tier 1 is $12
    const pcCheckout = require('../server/integrations/powerchat-checkout');
    const pay = require('../server/monetization/payments');
    const billingActions = require('../server/monetization/billing-actions'), billingClient = require('../server/monetization/billing-client');
    const subOf = (who, to) => billing.subs.find((x) => x.subscriber.id === who && x.streamer.id === to);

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

        // 4. The confirmed quote is what is debited and what the membership records: $12, not Billing's default.
        n = billing.calls.length;
        const annBefore = billing.credit[SID.ann];
        r = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks', price_cents: 1200 });
        assert.equal(r.status, 200, r.text);
        const posted = charges(n);
        assert.equal(posted.length, 1); assert.equal(posted[0].path, '/subscriptions');
        assert.equal(posted[0].body.price_cents, 1200, 'the write carries the confirmed price');
        assert.ok(!('tier' in posted[0].body), 'no tier for Billing to price again at the debit');
        assert.equal(annBefore - billing.credit[SID.ann], 1200, 'the debit is $12');
        assert.deepEqual({ tier: subOf(SID.ann, SID.bob).tier, price: subOf(SID.ann, SID.bob).price_cents }, { tier: 1, price: 1200 }, 'a $12 tier-1 membership is stored');
        assert.equal(billing.txns.at(-1).metadata.cost_bits, 1200);
        // 3. (The fifth review.) Ann is a $12 member: the channel answer names her own price, which Billing renews her at,
        // with Billing's tier price confirmed or not; nobody else is told one.
        billing.state.tiersFail = true;
        let mine = await call('GET', '/api/payments/channel/bob', 2);
        assert.deepEqual({ subscribed: mine.json.subscribed, confirmed: mine.json.priceConfirmed, member: mine.json.memberPriceCents }, { subscribed: true, confirmed: false, member: 1200 });
        billing.state.tiersFail = false; billing.state.tierOne = 500;
        mine = await call('GET', '/api/payments/channel/bob', 2);
        assert.deepEqual({ cents: mine.json.priceCents, member: mine.json.memberPriceCents }, { cents: 500, member: 1200 }, 'her $12, not the $5 new members pay');
        assert.ok(!('memberPriceCents' in (await call('GET', '/api/payments/channel/bob', 5)).json), 'a viewer who is not a member is told no member price');
        billing.state.tierOne = 1200;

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

        // 1. The price changes between Live's confirmation and the write: the debit is still the $5 that was confirmed.
        billing.state.tierOne = 500;
        billing.state.afterTiers = () => { billing.state.tierOne = 1200; };
        const danBefore = billing.credit[SID.dan];
        r = await call('POST', '/api/payments/subscribe', 5, { streamer: 'carl', provider: 'bucks', price_cents: 500 });
        assert.equal(r.status, 200, r.text);
        assert.equal(danBefore - billing.credit[SID.dan], 500, 'a $5 confirmation debits $5, never the $12 Billing would price it at now');
        assert.equal(subOf(SID.dan, SID.carl).price_cents, 500);

        // 1. The owner's resolution: an unpriced subscription write (as Live sent them before) is not replayed; a priced
        // one replays at its own price.
        const ref = (id) => ({ type: 'user', id });
        const journal = async (key, body, user = 2, streamer = 4) => {
            await raw.prepare(`INSERT INTO billing_actions (action, idempotency_key, live_user_id, live_ref, method, path, request_json, status)
                VALUES ('subscribe', ?, ?, ?, 'POST', '/subscriptions', ?, 'unknown')`).run(key, user, `streamer:${streamer}`, JSON.stringify(body));
            return (await raw.prepare('SELECT id FROM billing_actions WHERE idempotency_key = ?').get(key)).id;
        };
        const unpriced = await journal('live:subscribe:unpriced-1', { subscriber: ref(SID.ann), streamer: ref(SID.carl), source: 'credit', auto_renew: true, on_behalf_of: ref(SID.ann) });
        n = billing.calls.length;
        let res = await billingActions.resolveAction(unpriced);
        assert.equal(res.status, 409, JSON.stringify(res.body)); assert.equal(res.body.unpriced, true);
        assert.deepEqual(charges(n), [], 'nothing replayed at whatever Billing charges now');
        const priced = await journal('live:subscribe:priced-1', { subscriber: ref(SID.ann), streamer: ref(SID.carl), source: 'credit', price_cents: 500, cost_bits: 500, auto_renew: true, on_behalf_of: ref(SID.ann) });
        // carl's tier 1 costs $12 since the write: the replay would debit a price that is no longer sold. Not replayed.
        n = billing.calls.length;
        res = await billingActions.resolveAction(priced);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.deepEqual({ refused: res.body.replay_refused, changed: res.body.price_changed, key: res.body.idempotency_key }, { refused: true, changed: true, key: 'live:subscribe:priced-1' });
        assert.deepEqual(charges(n), [], 'no $5 debit for a tier sold at $12 now');
        // carl's tier 1 archived since the write: a withdrawn membership is not granted by the replay.
        billing.state.tierOne = 500; billing.state.tierOneStatus = 'archived';
        res = await billingActions.resolveAction(priced);
        assert.equal(res.status, 409, JSON.stringify(res.body)); assert.equal(res.body.not_sold, true); assert.equal(res.body.replay_refused, true);
        assert.deepEqual(charges(n), [], 'no debit for an archived tier');
        billing.state.tierOneStatus = null;
        // Still sold at the price it was sent at: replayed at that price.
        const annNow = billing.credit[SID.ann];
        res = await billingActions.resolveAction(priced);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(annNow - billing.credit[SID.ann], 500, 'the replay debits the price it was sent with');

        // 1. (The fourth review.) Dan's $5 purchase of bob never reached Billing (its outcome unknown, its key unused);
        // his retry from the dialog went through with a fresh key. The owner's replay of the original key would debit
        // another $5 and push the paid-through date a month on: it is reconciled instead, with no debit.
        const danOriginal = { subscriber: ref(SID.dan), streamer: ref(SID.bob), source: 'credit', price_cents: 500, cost_bits: 500, auto_renew: true, on_behalf_of: ref(SID.dan) };
        const danFirst = await journal('live:subscribe:dan-first', danOriginal, 5, 3);
        const danSecond = await journal('live:subscribe:dan-second', danOriginal, 5, 3);
        // (The fifth review, 2.) The same purchase as dan's dialog sent it, with its Idempotency-Key: its answer was lost.
        const danKeyed = await journal('live:subscribe:u5:cdan-retry-0001', danOriginal, 5, 3);
        // The page worked out 500 units at the usual rate; Billing debits at 137 a dollar: 685 may not leave a balance that was shown 500.
        {
            const had = billing.credit[SID.dan], asked = { streamer: 'bob', provider: 'bucks', price_cents: 500, total_cents: 500 };
            billing.state.bitsPerUsd = 137;
            r = await call('POST', '/api/payments/subscribe', 5, { ...asked, price_units: 500 });
            billing.state.bitsPerUsd = null;
            assert.deepEqual([r.status, r.json.price_changed, r.json.price_units], [409, true, 685], r.text);
            const { api } = require('../server/monetization/billing-client'), { rates } = api;
            api.rates = async () => { throw new Error('Billing is away'); };
            r = await call('POST', '/api/payments/subscribe', 5, { ...asked, price_units: 500 });
            api.rates = rates;
            assert.deepEqual([r.status, r.json.price_unconfirmed], [503, true], r.text);
            assert.equal((await call('POST', '/api/payments/subscribe', 5, { ...asked, price_units: '500' })).status, 400);
            assert.equal(billing.credit[SID.dan], had, 'nothing left the balance');
        }
        r = await call('POST', '/api/payments/subscribe', 5, { streamer: 'bob', provider: 'bucks', price_cents: 500, total_cents: 500, price_units: 500 });
        assert.equal(r.status, 200, r.text);
        const danPaid = billing.credit[SID.dan];
        const danThrough = subOf(SID.dan, SID.bob).current_period_end;
        n = billing.calls.length;
        res = await billingActions.resolveAction(danFirst);
        assert.equal(billing.credit[SID.dan], danPaid, 'no second $5 debit');
        assert.equal(subOf(SID.dan, SID.bob).current_period_end, danThrough, 'the paid-through date stays where the retry put it');
        assert.deepEqual(charges(n), [], 'the unused original key is not sent to Billing');
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual({ reconciled: res.body.reconciled, debited: res.body.debited, reason: res.body.reason, status: res.body.status }, { reconciled: true, debited: false, reason: 'active', status: 'done' });
        const danRow = await raw.prepare('SELECT status, billing_ref FROM billing_actions WHERE id = ?').get(danFirst);
        assert.deepEqual({ ...danRow }, { status: 'done', billing_ref: subOf(SID.dan, SID.bob).id }, 'the key is closed: it can never debit again');
        res = await billingActions.resolveAction(danFirst);
        assert.equal(res.status, 200); assert.deepEqual(charges(n), [], 'resolving it again sends nothing either');
        // The same once that membership has lapsed: it was paid after the action was made, so the action is not a
        // purchase still owed. Reconciled, no debit, no new month.
        subOf(SID.dan, SID.bob).current_period_end = new Date(Date.now() - 1000).toISOString();
        const lapsed = subOf(SID.dan, SID.bob).current_period_end;
        res = await billingActions.resolveAction(danSecond);
        assert.equal(billing.credit[SID.dan], danPaid, 'no new month bought for a lapsed membership the retry paid');
        assert.equal(subOf(SID.dan, SID.bob).current_period_end, lapsed);
        assert.deepEqual(charges(n), []);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual({ reconciled: res.body.reconciled, debited: res.body.debited, reason: res.body.reason }, { reconciled: true, debited: false, reason: 'changed_since' });
        // 2. (The fifth review.) The owner closes dan's keyed action the same way; dan's dialog then retries that key, late.
        // The stored answer bought nothing: the retry is not told "Subscribed!", and nothing is charged.
        res = await billingActions.resolveAction(danKeyed);
        assert.equal(res.body.reconciled, true, JSON.stringify(res.body));
        n = billing.calls.length;
        const retryBody = { streamer: 'bob', provider: 'bucks', price_cents: 500, total_cents: 500, auto_renew: true };
        r = await call('POST', '/api/payments/subscribe', 5, retryBody, { 'Idempotency-Key': 'dan-retry-0001' });
        assert.equal(r.status, 409, r.text);
        assert.ok(!r.json.ok, 'a key closed without a debit is not a purchase');
        assert.deepEqual({ reconciled: r.json.reconciled, debited: r.json.debited }, { reconciled: true, debited: false });
        assert.deepEqual(charges(n), []); assert.equal(billing.credit[SID.dan], danPaid);
        // A keyed purchase that did debit, retried after the month it bought has ended: not reported as a membership now.
        r = await call('POST', '/api/payments/subscribe', 5, retryBody, { 'Idempotency-Key': 'dan-retry-0002' });
        assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true);
        const ended = new Date(Date.now() - 1000).toISOString();
        subOf(SID.dan, SID.bob).current_period_end = ended;
        const keyed = await raw.prepare("SELECT id, response_json FROM billing_actions WHERE idempotency_key = 'live:subscribe:u5:cdan-retry-0002'").get();
        const stored = JSON.parse(keyed.response_json); stored.subscription.current_period_end = ended;
        await raw.prepare('UPDATE billing_actions SET response_json = ? WHERE id = ?').run(JSON.stringify(stored), keyed.id);
        const danNow = billing.credit[SID.dan];
        n = billing.calls.length;
        r = await call('POST', '/api/payments/subscribe', 5, retryBody, { 'Idempotency-Key': 'dan-retry-0002' });
        assert.equal(r.status, 409, r.text); assert.ok(!r.json.ok); assert.equal(r.json.expired, true);
        assert.deepEqual(charges(n), []); assert.equal(billing.credit[SID.dan], danNow);
        billing.state.tierOne = 1200;

        // 1. A member whose last membership here was another tier: Billing would keep that tier, so nothing is sold.
        billing.subs.push({ id: 'sub_old', subscriber: ref(SID.erin), streamer: ref(SID.bob), tier: 2, provider: 'credit', status: 'canceled', auto_renew: false, cancel_at_period_end: false, price_cents: 2000, current_period_end: new Date(Date.now() - 86_400_000).toISOString() });
        billing.state.tierOne = 1200;
        n = billing.calls.length;
        r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'bob', provider: 'bucks', price_cents: 1200 });
        assert.equal(r.status, 409, r.text); assert.equal(r.json.tier_mismatch, true);
        assert.deepEqual(charges(n), []);
        // 3. Nor by the owner's replay of a write from before erin's tier-2 membership: it would extend tier 2 at $12.
        await raw.prepare(`INSERT INTO billing_actions (action, idempotency_key, live_user_id, live_ref, method, path, request_json, status)
            VALUES ('subscribe', 'live:subscribe:erin-1', 6, 'streamer:3', 'POST', '/subscriptions', ?, 'unknown')`).run(JSON.stringify({ subscriber: ref(SID.erin), streamer: ref(SID.bob), source: 'credit', price_cents: 1200, cost_bits: 1200, auto_renew: true, on_behalf_of: ref(SID.erin) }));
        const erinRow = (await raw.prepare("SELECT id FROM billing_actions WHERE idempotency_key = 'live:subscribe:erin-1'").get()).id;
        res = await billingActions.resolveAction(erinRow);
        assert.equal(res.status, 409, JSON.stringify(res.body)); assert.equal(res.body.tier_mismatch, true); assert.equal(res.body.replay_refused, true);
        assert.deepEqual(charges(n), [], 'no tier-2 extension at the tier-1 price');
        // A bucks quote whose total is not the price (Vibes add no fee) is refused too.
        r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'bucks', price_cents: 1200, total_cents: 1320 });
        assert.equal(r.status, 409, r.text); assert.equal(r.json.total_cents, 1200);
        assert.deepEqual(charges(n), []);

        // 1. (The fifth review.) Two presses at once, each with a key of its own (no Idempotency-Key: an API caller, two
        // tabs). The first is held at Billing's debit; the second must not read "not subscribed" meanwhile and debit too.
        {
            let atDebit, open, secondRead, queued;
            const debitReached = new Promise((r) => { atDebit = r; });
            const gate = new Promise((r) => { open = r; });
            const readAgain = new Promise((r) => { secondRead = r; });
            const waiting = new Promise((r) => { queued = r; });
            let reads = 0;
            billing.state.onCall = async (c) => {
                if (c.method === 'GET' && /^\/entitlements\//.test(c.path) && c.query.streamer === SID.carl && ++reads === 2) secondRead();
                if (c.method === 'POST' && c.path === '/subscriptions') { atDebit(); await gate; }
            };
            billingActions._onSubscribeQueued(() => queued());
            const fayBefore = billing.credit[SID.fay];
            n = billing.calls.length;
            const press = () => call('POST', '/api/payments/subscribe', 7, { streamer: 'carl', provider: 'bucks', price_cents: 1200, total_cents: 1200 });
            const both = Promise.all([press(), press()]);
            // Both answered with no debit held: say what they answered instead of waiting for a debit that never comes.
            const unheld = both.then((xs) => { throw new Error(`both presses answered before a debit: ${xs.map((x) => `${x.status} ${x.text}`).join(' | ')}`); });
            await Promise.race([debitReached, unheld]);
            await Promise.race([readAgain, waiting, unheld]);   // the second read the membership, or waits for the first
            billing.state.onCall = null;
            open();
            const answers = (await both).map((x) => x.status).sort();
            billingActions._onSubscribeQueued(null);
            assert.equal(fayBefore - billing.credit[SID.fay], 1200, 'one $12 debit for two presses');
            assert.equal(charges(n).filter((c) => c.path === '/subscriptions').length, 1, 'one debit sent to Billing');
            assert.deepEqual(answers, [200, 409], 'the second press is refused as already subscribed');
        }

        // (The sixth review.) The owner resolves an unknown subscribe while the buyer presses again with a fresh key: the replay
        // reads "no membership" and debits, so the press waits for it, and the other way round.
        for (const first of ['replay', 'press']) {
            const streamer = first === 'replay' ? { name: 'bob', id: 3 } : { name: 'dora', id: 8 };
            const key = `live:subscribe:race-${first}`, fay = billing.credit[SID.fay] = 5000;
            const to = first === 'replay' ? SID.bob : SID.dora;
            await raw.prepare(`INSERT INTO billing_actions (action, idempotency_key, live_user_id, live_ref, method, path, request_json, status)
                VALUES ('subscribe', ?, 7, ?, 'POST', '/subscriptions', ?, 'unknown')`).run(key, `streamer:${streamer.id}`, JSON.stringify({ subscriber: ref(SID.fay), streamer: ref(to), source: 'credit', price_cents: 1200, cost_bits: 1200, auto_renew: true, on_behalf_of: ref(SID.fay) }));
            const rowId = (await raw.prepare('SELECT id FROM billing_actions WHERE idempotency_key = ?').get(key)).id;
            let atDebit, open, queued;
            const debitReached = new Promise((go) => { atDebit = go; }), gate = new Promise((go) => { open = go; }), waiting = new Promise((go) => { queued = go; });
            billing.state.onCall = async (c) => { if (c.method === 'POST' && c.path === '/subscriptions') { atDebit(); await gate; } };
            billingActions._onSubscribeQueued(() => queued());
            n = billing.calls.length;
            const replay = () => billingActions.resolveAction(rowId);
            const press = () => call('POST', '/api/payments/subscribe', 7, { streamer: streamer.name, provider: 'bucks', price_cents: 1200, total_cents: 1200 });
            const one = first === 'replay' ? replay() : press();
            await Promise.race([debitReached, one.then((x) => { throw new Error(`the ${first} answered before a debit: ${x.status} ${JSON.stringify(x.body || x.json)}`); })]);
            const two = first === 'replay' ? press() : replay();
            await Promise.race([waiting, two.then((x) => { throw new Error(`the second did not wait: ${x.status} ${JSON.stringify(x.body || x.json)}`); })]);
            billing.state.onCall = null;
            open();
            const [a, b] = [await one, await two];
            billingActions._onSubscribeQueued(null);
            assert.equal(a.status, 200, JSON.stringify(a.body || a.json));
            if (first === 'replay') assert.equal(b.status, 409, b.text);
            else assert.deepEqual([b.status, b.body.reconciled, b.body.debited], [200, true, false], JSON.stringify(b.body));
            assert.equal(fay - billing.credit[SID.fay], 1200, `${first} first: one $12 debit`);
            assert.equal(charges(n).filter((c) => c.path === '/subscriptions').length, 1, `${first} first: one debit sent to Billing`);
        }

        // (The seventh review.) A subscribe Billing refused for want of Vibes is over: the buyer was told nothing was charged. A
        // top-up later, the owner's resolve must not charge it. The same for one that never reached Billing. But a retry that
        // does not reach Billing leaves an earlier unknown outcome unknown.
        {
            billing.credit[SID.dan] = 100;
            n = billing.calls.length;
            r = await call('POST', '/api/payments/subscribe', 5, { streamer: 'dora', provider: 'bucks', price_cents: 1200, total_cents: 1200 });
            assert.equal(r.json.code, 'insufficient_funds', r.text);
            const last = async () => await raw.prepare("SELECT id, status, idempotency_key FROM billing_actions WHERE live_user_id = 5 ORDER BY id DESC LIMIT 1").get();
            const poor = await last();
            assert.equal(poor.status, 'refused');
            billing.credit[SID.dan] = 5000;
            for (const status of ['refused', 'failed']) {
                await raw.prepare('UPDATE billing_actions SET status = ? WHERE id = ?').run(status, poor.id);
                n = billing.calls.length;
                res = await billingActions.resolveAction(poor.id);
                assert.deepEqual([res.status, res.body.status], [409, status], JSON.stringify(res.body));
                assert.deepEqual(charges(n), [], `a ${status} subscribe is not sent again`);
                assert.equal(billing.credit[SID.dan], 5000);
            }
            await raw.prepare("UPDATE billing_actions SET status = 'unknown' WHERE id = ?").run(poor.id);
            const { request } = billingClient, { prepare } = raw;
            billingClient.request = async () => { throw new billingClient.BillingCallError('unavailable', { status: 503, detail: 'away' }); };
            try { await assert.rejects(billingActions.perform({ action: 'subscribe', path: '/subscriptions', key: poor.idempotency_key, body: JSON.parse((await raw.prepare('SELECT request_json FROM billing_actions WHERE id = ?').get(poor.id)).request_json) })); }
            finally { billingClient.request = request; }
            assert.equal((await last()).status, 'unknown', 'still to be learned');
            // (The eighth review.) Billing took the payment and only its receipt could not be written here: unknown, never "charged nothing".
            billingClient.request = async () => ({ debited: true, unsavable: 1n });
            try { await assert.rejects(billingActions.perform({ action: 'subscribe', path: '/subscriptions', key: 'live:subscribe:unsaved-1', body: { a: 1 }, liveUserId: 5 }), (e) => e.kind === 'unknown'); }
            finally { billingClient.request = request; }
            const unsaved = await raw.prepare("SELECT id, status FROM billing_actions WHERE idempotency_key = 'live:subscribe:unsaved-1'").get();
            assert.equal(unsaved.status, 'unknown');
            await raw.prepare('DELETE FROM billing_actions WHERE id = ?').run(unsaved.id);
            // (12-27.) A try is pending while it is on its way to Billing, whatever an earlier try of its key said: a restart
            // while it waits, or a journal that cannot be written after Billing took it, leaves an action the owner resolves,
            // never a "failed" one that charged nothing. A twin request of the key that finished meanwhile stays done.
            const away = async () => { throw new billingClient.BillingCallError('unavailable', { status: 503, detail: 'away' }); };
            const statusOf = async (k) => (await raw.prepare('SELECT status FROM billing_actions WHERE idempotency_key = ?').get(k)).status;
            const send = (k) => billingActions.perform({ action: 'subscribe', path: '/subscriptions', key: k, body: { k }, liveUserId: 5 });
            const paid = { subscription: { id: 'sub_paid' } };
            let seen = null;
            try {
                billingClient.request = away;
                await assert.rejects(send('live:subscribe:wait-1'));
                assert.equal(await statusOf('live:subscribe:wait-1'), 'failed', 'never reached Billing: charged nothing');
                billingClient.request = async () => { seen = await statusOf('live:subscribe:wait-1'); return paid; };
                await send('live:subscribe:wait-1');
                assert.deepEqual([seen, await statusOf('live:subscribe:wait-1')], ['pending', 'done'], 'pending while it waits on Billing');

                // An earlier send never answered (pending); a retry that does not reach Billing leaves it unknown.
                await raw.prepare("UPDATE billing_actions SET status = 'pending' WHERE idempotency_key = 'live:subscribe:wait-1'").run();
                billingClient.request = away;
                await assert.rejects(send('live:subscribe:wait-1'));
                assert.equal(await statusOf('live:subscribe:wait-1'), 'unknown', 'a pending send may have charged');

                // Billing takes it and the journal cannot be written at all: the buyer hears "may have gone through", the row
                // stays pending, and the owner is shown it.
                await raw.prepare("UPDATE billing_actions SET status = 'failed' WHERE idempotency_key = 'live:subscribe:wait-1'").run();
                billingClient.request = async () => paid;
                raw.prepare = function (sql, ...rest) { if (/^UPDATE billing_actions SET status/.test(sql)) throw new Error('connection lost'); return prepare.call(this, sql, ...rest); };
                await assert.rejects(send('live:subscribe:wait-1'), (e) => e.kind === 'unknown');
            } finally { billingClient.request = request; raw.prepare = prepare; }
            const lost = await raw.prepare("SELECT id, status FROM billing_actions WHERE idempotency_key = 'live:subscribe:wait-1'").get();
            assert.equal(lost.status, 'pending', 'not "failed": Billing took it');
            assert.ok((await billingActions.adminStatus()).actions.attention.some((a) => a.id === lost.id), 'the owner is shown it');

            // Two requests of one key: the other finishes (done) while this one is between its read and its send, or waits on
            // Billing. This one's failure does not turn a done action into "failed".
            for (const when of ['before the send', 'during the send']) {
                const k = `live:subscribe:twin-${when.split(' ')[0]}`;
                billingClient.request = away;
                try { await assert.rejects(send(k)); } finally { billingClient.request = request; }
                const finish = async () => await prepare.call(raw, `UPDATE billing_actions SET status = 'done', response_json = '{"subscription":{"id":"sub_twin"}}' WHERE idempotency_key = ?`).run(k);
                if (when === 'before the send') {
                    raw.prepare = function (sql, ...rest) {
                        const st = prepare.call(this, sql, ...rest);
                        if (!/^SELECT id FROM billing_actions WHERE idempotency_key/.test(sql)) return st;
                        return { get: async (...a) => { await finish(); return await st.get(...a); } };
                    };
                    billingClient.request = away;
                } else billingClient.request = async () => { await finish(); return await away(); };
                try { await assert.rejects(send(k)); } finally { billingClient.request = request; raw.prepare = prepare; }
                assert.equal(await statusOf(k), 'done', `the twin finished ${when}: still done`);
            }
            // (12-27, the review of #2042.) Two requests of one key at once, the other still on its way to Billing: Billing stores
            // a key's answer before it replies, so this one's refusal says nothing about the other, which may charge. It is not
            // written over the pending row; else, when the other's answer cannot be written (or Live restarts), a charged action
            // read "refused", the owner's list left it out and resolve called it "charged nothing".
            const refusedNow = async () => { throw new billingClient.BillingCallError('refused', { status: 422, code: 'billing.insufficient_funds', detail: 'insufficient' }); };
            const held = () => { let go, reached; const at = new Promise((r) => { reached = r; }); const gate = new Promise((r) => { go = r; }); return { at, go, wait: async () => { reached(); await gate; } }; };
            const journalDown = () => { raw.prepare = function (sql, ...rest) { if (/^UPDATE billing_actions SET status/.test(sql)) throw new Error('connection lost'); return prepare.call(this, sql, ...rest); }; };
            try {
                // The other is answered and its answer cannot be written: the row stays pending, and the owner is shown it.
                let k = 'live:subscribe:twin-inflight';
                let first = held(), calls = 0;
                billingClient.request = async () => { if (calls++ === 0) { await first.wait(); return paid; } return await refusedNow(); };
                const other = send(k);
                await first.at;
                await assert.rejects(send(k), (e) => e.kind === 'refused');
                assert.equal(await statusOf(k), 'pending', 'a refused twin leaves the one on its way pending');
                journalDown();
                first.go();
                await assert.rejects(other, (e) => e.kind === 'unknown');
                raw.prepare = prepare;
                const charged = await raw.prepare('SELECT id, status FROM billing_actions WHERE idempotency_key = ?').get(k);
                assert.equal(charged.status, 'pending', 'Billing took the other: not "refused"');
                assert.ok((await billingActions.adminStatus()).actions.attention.some((a) => a.id === charged.id), 'the owner is shown it');

                // Billing answered the other first and that answer could not be written; this one's refusal comes after.
                k = 'live:subscribe:twin-answered';
                first = held(); const second = held(); calls = 0;
                billingClient.request = async () => { if (calls++ === 0) { await first.wait(); return paid; } await second.wait(); return await refusedNow(); };
                const answered = send(k);
                await first.at;
                const refused = send(k);
                await second.at;
                journalDown();
                first.go();
                await assert.rejects(answered, (e) => e.kind === 'unknown');
                raw.prepare = prepare;
                second.go();
                await assert.rejects(refused, (e) => e.kind === 'refused');
                assert.equal(await statusOf(k), 'pending', 'a refusal after Billing answered the other: still pending');

                // Both refused: the last one out writes it, so no action that charged nothing waits on the owner.
                k = 'live:subscribe:twin-both';
                first = held(); calls = 0;
                billingClient.request = async () => { if (calls++ === 0) await first.wait(); return await refusedNow(); };
                const one = send(k);
                await first.at;
                await assert.rejects(send(k), (e) => e.kind === 'refused');
                first.go();
                await assert.rejects(one, (e) => e.kind === 'refused');
                assert.equal(await statusOf(k), 'refused', 'both refused: refused');
            } finally { billingClient.request = request; raw.prepare = prepare; }
            await raw.prepare("DELETE FROM billing_actions WHERE idempotency_key LIKE 'live:subscribe:wait-%' OR idempotency_key LIKE 'live:subscribe:twin-%'").run();
        }

        // (The ninth review, 2.) A $5 press that approved 500 Vibes, whose write never reached Billing (its outcome unknown).
        // Billing debits a price at its rate of the moment it debits: once that rate is 137 a dollar the owner's replay would
        // take 685 from a balance that was shown 500. The approved Vibes are journalled with the write, and checked again
        // right before the replay sends it.
        {
            billing.credit[SID.erin] = 5000; billing.state.tierOne = 500;
            const { request } = billingClient;
            billingClient.request = async (method, path, o) => {
                if (method === 'POST' && path === '/subscriptions') throw new billingClient.BillingCallError('unknown', { detail: 'POST /subscriptions: timed out' });
                return await request(method, path, o);
            };
            try {
                r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'dora', provider: 'bucks', price_cents: 500, total_cents: 500, price_units: 500 });
            } finally { billingClient.request = request; }
            assert.equal(r.status, 504, r.text);
            const lost = await raw.prepare("SELECT id, status, request_json FROM billing_actions WHERE live_user_id = 6 AND action = 'subscribe' ORDER BY id DESC LIMIT 1").get();
            assert.equal(lost.status, 'unknown');
            assert.equal(JSON.parse(lost.request_json).cost_bits, 500, 'the Vibes the press approved are journalled with the write');
            n = billing.calls.length;
            billing.state.bitsPerUsd = 137;
            try { res = await billingActions.resolveAction(lost.id); } finally { billing.state.bitsPerUsd = null; }
            assert.equal(res.status, 409, JSON.stringify(res.body));
            assert.deepEqual([res.body.replay_refused, res.body.price_changed, res.body.price_units, res.body.approved_units], [true, true, 685, 500]);
            assert.deepEqual(charges(n), [], 'no 685-Vibe debit for a press that approved 500');
            assert.equal(billing.credit[SID.erin], 5000);
            // A rate Billing does not say is no rate: not replayed.
            billing.state.ratesFail = true;
            try { res = await billingActions.resolveAction(lost.id); } finally { billing.state.ratesFail = false; }
            assert.deepEqual([res.status, res.body.replay_refused, res.body.price_unconfirmed], [503, true, true], JSON.stringify(res.body));
            assert.deepEqual(charges(n), []);
            // A priced write that names no approved Vibes (as this change's earlier heads wrote them): not replayed either.
            const unapproved = await journal('live:subscribe:unapproved-1', { subscriber: ref(SID.erin), streamer: ref(SID.dora), source: 'credit', price_cents: 500, auto_renew: true, on_behalf_of: ref(SID.erin) }, 6, 8);
            res = await billingActions.resolveAction(unapproved);
            assert.deepEqual([res.status, res.body.replay_refused, res.body.unpriced], [409, true, true], JSON.stringify(res.body));
            assert.deepEqual(charges(n), []);
            await raw.prepare('DELETE FROM billing_actions WHERE id = ?').run(unapproved);
            // At the rate it was approved at, the replay takes exactly those 500.
            res = await billingActions.resolveAction(lost.id);
            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(5000 - billing.credit[SID.erin], 500);
            // A press that names no Vibes is held to the rate of the press too: the stub debits at Billing's rate.
            billing.subs.splice(billing.subs.indexOf(subOf(SID.erin, SID.dora)), 1);
            billing.state.bitsPerUsd = 137;
            try { r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'dora', provider: 'bucks', price_cents: 500 }); } finally { billing.state.bitsPerUsd = null; }
            assert.equal(r.status, 200, r.text);
            const paid = await raw.prepare("SELECT request_json FROM billing_actions WHERE live_user_id = 6 AND action = 'subscribe' ORDER BY id DESC LIMIT 1").get();
            assert.equal(JSON.parse(paid.request_json).cost_bits, 685, 'what it was debited at is what it approved');
            assert.equal(4500 - billing.credit[SID.erin], 685);
            billing.state.tierOne = 1200; billing.state.ratesFail = true;
            n = billing.calls.length;
            try { r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'bob', provider: 'bucks', price_cents: 1200 }); } finally { billing.state.ratesFail = false; }
            assert.deepEqual([r.status, r.json.price_unconfirmed], [503, true], r.text);
            assert.deepEqual(charges(n), [], 'no debit at a rate nobody could confirm');
        }

        // (The tenth review, 2 and 3.) The rate changes after Live's last read of it, as the write reaches Billing. Billing
        // (as on its main) prices the debit at its rate of that moment and does not hold it to the cost_bits Live sends: only
        // Billing can refuse that inside its debit. Live does not hide it: the buyer is told what was taken, not only
        // "Subscribed!", and the action is listed for the owner, for a press and for the owner's replay alike.
        {
            billing.state.tierOne = 500; billing.credit[SID.erin] = 5000;
            const rateMovesAtTheDebit = (c) => { if (c.method === 'POST' && c.path === '/subscriptions') billing.state.bitsPerUsd = 137; };
            billing.state.onCall = rateMovesAtTheDebit;
            try { r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'bucks', price_cents: 500, total_cents: 500, price_units: 500 }); } finally { billing.state.onCall = null; billing.state.bitsPerUsd = null; }
            assert.equal(r.status, 200, r.text);
            assert.deepEqual([r.json.ok, r.json.debit_mismatch, r.json.approved_units, r.json.charged_units], [true, true, 500, 685], r.text);
            assert.match(r.json.note, /took 685 Vibes.*not the 500 you were shown/);
            assert.equal(5000 - billing.credit[SID.erin], 685, 'what Billing took, as the buyer is told');
            const pressed = await raw.prepare("SELECT id, status, error FROM billing_actions WHERE live_user_id = 6 AND action = 'subscribe' ORDER BY id DESC LIMIT 1").get();
            assert.equal(pressed.status, 'done');
            assert.match(pressed.error, /^billing\.debit_mismatch: Billing took 685 Vibes, not the 500 the buyer approved/);
            // The dialog says it, as a warning.
            {
                const p = page();
                p.showSubscribeModal('carl');
                await p.answer(0, channel(500));
                p.box().dataset.priceUnits = '500';
                p.ctl.reply = () => Promise.resolve(r.json);
                await p.doSubscribe('carl', 'bucks');
                assert.deepEqual(p.toasts.at(-1), ['warning', r.json.note]);
            }
            billing.subs.splice(billing.subs.indexOf(subOf(SID.erin, SID.carl)), 1);
            // The owner's replay of a write whose outcome was unknown: the same check after its debit.
            billing.credit[SID.erin] = 5000;
            const lostId = await journal('live:subscribe:tenth-1', { subscriber: ref(SID.erin), streamer: ref(SID.carl), source: 'credit', price_cents: 500, cost_bits: 500, auto_renew: true, on_behalf_of: ref(SID.erin) }, 6, 4);
            billing.state.onCall = rateMovesAtTheDebit;
            try { res = await billingActions.resolveAction(lostId); } finally { billing.state.onCall = null; billing.state.bitsPerUsd = null; }
            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.deepEqual([res.body.status, res.body.debit_mismatch, res.body.approved_units, res.body.charged_units], ['done', true, 500, 685], JSON.stringify(res.body));
            assert.match((await raw.prepare('SELECT error FROM billing_actions WHERE id = ?').get(lostId)).error, /^billing\.debit_mismatch:/);
            const attention = (await billingActions.adminStatus()).actions.attention.map((a) => a.id);
            assert.ok(attention.includes(pressed.id) && attention.includes(lostId), 'both are listed for the owner');
            billing.subs.splice(billing.subs.indexOf(subOf(SID.erin, SID.carl)), 1);
            await raw.prepare('DELETE FROM billing_actions WHERE id IN (?, ?)').run(pressed.id, lostId);
            billing.credit[SID.erin] = 5000;
        }

        // 3. An archived tier 1 is not for sale: not offered as a price, and refused before any charge.
        billing.state.tierOne = 800; billing.state.tierOneStatus = 'archived';
        const arch = await call('GET', '/api/payments/channel/carl', 6);
        assert.deepEqual({ confirmed: arch.json.priceConfirmed, cents: arch.json.priceCents, notSold: arch.json.notSold }, { confirmed: false, cents: null, notSold: true });
        n = billing.calls.length;
        for (const body of [{ price_cents: 800 }, { price_cents: 500 }, {}]) {
            r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'bucks', ...body });
            assert.equal(r.status, 409, r.text); assert.equal(r.json.not_sold, true);
        }
        r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'powerchat_site', price_cents: 800 });
        assert.equal(r.status, 409, r.text);
        assert.deepEqual(charges(n), [], 'no debit and no checkout for an archived tier');
        billing.state.tierOne = 0; billing.state.tierOneStatus = null;    // carl: Billing's default, $5

        // 3. PowerChat: a direct checkout names the streamer's account; the site route's fee is Billing's, not Live's.
        const savedPc = { subscribeRoutes: pcCheckout.subscribeRoutes, directAccount: pcCheckout.directAccount, buildBillingSubscribeLink: pcCheckout.buildBillingSubscribeLink };
        pcCheckout.subscribeRoutes = async () => ({ direct: true, site: true });
        pcCheckout.directAccount = async (id) => (id === 4 ? 'carlpc' : null);
        pcCheckout.buildBillingSubscribeLink = async (intent) => (intent && intent.checkout_ref ? { url: `https://pc.test/${intent.checkout_ref}`, mode: intent.route, minted: false } : null);
        try {
            n = billing.calls.length;
            r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'powerchat', price_cents: 500 });
            assert.equal(r.status, 200, r.text);
            assert.equal(charges(n)[0].body.receiving_account, 'carlpc', 'Billing is told which PowerChat account the tip goes to');
            assert.equal(r.json.amountUsd, 5);

            // 1. The fee rises from 10 % to 20 % between the dialog and the checkout: the button said $5.50, Billing's
            // checkout asks $6, so there is no link. Nor any for a direct route that went away (no silent site fee).
            const ch1 = await call('GET', '/api/payments/channel/carl', 6);
            assert.equal(ch1.json.powerchat.siteTotalUsd, 5.5, 'the dialog shows $5.50 at 10 %');
            billing.state.siteFeePct = 20; pay._resetProviders();
            r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'powerchat_site', price_cents: 500, total_cents: 550 });
            assert.equal(r.status, 409, r.text);
            assert.deepEqual({ changed: r.json.price_changed, base: r.json.price_cents, total: r.json.total_cents }, { changed: true, base: 500, total: 600 });
            assert.match(r.json.error, /\$6\.00/);
            assert.ok(!r.json.url, 'no $6 checkout from a $5.50 button');
            pcCheckout.subscribeRoutes = async () => ({ direct: false, site: true });
            n = billing.calls.length;
            r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'powerchat', price_cents: 500, total_cents: 500 });
            assert.equal(r.status, 409, r.text); assert.equal(r.json.route_unavailable, true);
            assert.ok(!r.json.url);
            assert.deepEqual(charges(n), [], 'no site checkout in place of the streamer\'s own');
            pcCheckout.subscribeRoutes = async () => ({ direct: true, site: true });
            const ch2 = await call('GET', '/api/payments/channel/carl', 6);
            assert.deepEqual({ pct: ch2.json.powerchat.feePct, confirmed: ch2.json.powerchat.feeConfirmed, fee: ch2.json.powerchat.siteFeeUsd, total: ch2.json.powerchat.siteTotalUsd }, { pct: 20, confirmed: true, fee: 1, total: 6 }, 'Billing\'s 20 %, not Live\'s 10 %');
            r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'powerchat_site', price_cents: 500, total_cents: 600 });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.json.amountUsd, ch2.json.powerchat.siteTotalUsd, 'the checkout total is the total the dialog showed');
            assert.equal(r.json.route, 'site');

            // The price changes between the confirmation and Billing's checkout: no link to pay.
            billing.state.afterTiers = () => { billing.state.tierOne = 1200; };
            r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'powerchat_site', price_cents: 500 });
            assert.equal(r.status, 409, r.text); assert.equal(r.json.price_changed, true); assert.equal(r.json.price_cents, 1200);
            assert.ok(!r.json.url, 'no checkout at a price the buyer was not shown');
            billing.state.tierOne = 0;

            // Without Billing's rates the site total is unknown, so that route is not offered.
            billing.state.ratesFail = true; pay._resetProviders();
            const ch3 = await call('GET', '/api/payments/channel/carl', 6);
            assert.deepEqual({ site: ch3.json.powerchat.site, confirmed: ch3.json.powerchat.feeConfirmed, pct: ch3.json.powerchat.feePct }, { site: false, confirmed: false, pct: 10 }, 'Live\'s setting is only shown');
            billing.state.ratesFail = false; billing.state.siteFeePct = null; pay._resetProviders();
        } finally { Object.assign(pcCheckout, savedPc); }

        // 2. (The sixth review.) A direct checkout is granted by Billing only for a tip to the account it names. Carl
        // reconnects another PowerChat account while Billing makes the intent: the real link builder must not send the
        // buyer to the new account (the tip would reach carl and grant nothing); with no change the link is carl's own.
        {
            const oauth = require('../server/integrations/powerchat-oauth');
            const saved = { getConfig: oauth.getConfig, redirectUri: oauth.redirectUri, conn: db.getPowerchatConnection, byName: db.getPowerchatConnectionByUsername };
            let pcName = 'carlpc';
            oauth.getConfig = async () => ({ enabled: true, clientId: 'live-pc', baseUrl: 'https://pc.test', apiBase: 'https://api.pc.test' });
            oauth.redirectUri = () => 'https://live.test/powerchat/callback';
            db.getPowerchatConnection = async (uid) => (uid === 4 ? { user_id: 4, access_token: 'a', refresh_token: 'r', powerchat_username: pcName, scope: 'checkout:attribute' } : null);
            db.getPowerchatConnectionByUsername = async () => null;     // no host token: the canonical tip link
            try {
                billing.state.onCall = async (c) => { if (c.method === 'POST' && c.path === '/intents') pcName = 'CarlNew'; };
                n = billing.calls.length;
                r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'powerchat', price_cents: 500, total_cents: 500 });
                billing.state.onCall = null;
                assert.equal(charges(n)[0].body.receiving_account, 'carlpc', 'the intent names the account connected when it was made');
                assert.ok(!(r.json && r.json.url && /\/CarlNew\/tip/i.test(r.json.url)), `no link to an account Billing does not grant for: ${r.text}`);
                assert.equal(r.status, 409, r.text); assert.equal(r.json.route_unavailable, true);
                pcName = 'CarlPC';
                r = await call('POST', '/api/payments/subscribe', 6, { streamer: 'carl', provider: 'powerchat', price_cents: 500, total_cents: 500 });
                assert.equal(r.status, 200, r.text);
                assert.match(r.json.url, /^https:\/\/pc\.test\/CarlPC\/tip\?/, 'the same account, any case: the link is carl\'s own');
            } finally {
                billing.state.onCall = null;
                Object.assign(oauth, { getConfig: saved.getConfig, redirectUri: saved.redirectUri });
                db.getPowerchatConnection = saved.conn; db.getPowerchatConnectionByUsername = saved.byName;
            }
        }
        quiet('  ✓ the server: no purchase without Billing\'s price, none at a price that is not Billing\'s');
    } finally {
        server.closeAllConnections && server.closeAllConnections();
        await new Promise((r) => server.close(r));
        await billing.close(); await network.close();
    }
}

// A check left waiting on a promise nobody settles would drain the event loop and end the process with 0: only the end
// of the run below says it passed.
process.exitCode = 1;
process.on('exit', (code) => { if (code) quiet('sub-price-five: did not finish'); });
(async () => {
    await dialogChecks();
    await serverChecks();
    quiet('sub-price-five: a membership is $5, and what is bought is what was shown');
    process.exit(0);
})().catch((e) => { quiet(e); process.exit(1); });
