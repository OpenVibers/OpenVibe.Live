/**
 * "Remove & refund" and "Skip & refund" on the channel page give the viewer back what they paid.
 *
 * The real page functions (public/js/app-channel.js _mediaQueueAction / _mediaAdvance, and the media
 * player's refundRequest) run in a small sandbox whose api() calls the real /api/media routes on the
 * test database; the OpenVibe.Network wallet is a stub with one effect per idempotency key.
 *  - Remove & refund: refunded = 1, one credit under live:media_refund:<id>, the balance is back, removed.
 *  - Skip & refund: the same for the one playing, and the next request starts (not refunded).
 *  - The page still shows one that already ended: the one playing now is not skipped.
 *  - Two presses at once: one credit, one skip. Two managers at once: one credit, and it stays "skipped".
 *  - The wallet does not answer: nothing is refunded, so nothing is removed or skipped.
 *  - Channel points come back too. The plain Remove (DELETE) still refunds nothing.
 *
 *   ov test test/media-refund-buttons.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const principal = require('../server/net/network-principal');

// The stub OpenVibe.Network wallet: the viewer's OpenCoins balance and the keys it has applied.
const net = { mode: 'ok', balance: 0, keys: new Set(), credits: [] };
principal.headersFor = async () => ({ Authorization: 'Bearer test-service-token' });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
    if (!String(url).includes('/internal/coins/')) return realFetch(url, opts);
    const body = JSON.parse(opts.body || '{}');
    if (net.mode === 'down') throw new Error('connect ECONNREFUSED');
    const answer = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    if (net.keys.has(body.idempotency_key)) return answer(200, { balance: net.balance, replayed: true });
    if (String(url).endsWith('/debit')) net.balance -= body.amount;
    else { net.balance += body.amount; net.credits.push(body.idempotency_key); }
    net.keys.add(body.idempotency_key);
    return answer(200, { balance: net.balance });
};

/** The source between two markers of a page script. */
function slice(file, from, to) {
    const src = fs.readFileSync(path.join(__dirname, '../public/js', file), 'utf8');
    const a = src.indexOf(from);
    const b = src.indexOf(to, a + from.length);
    assert.ok(a >= 0 && b > a, `${file}: markers not found`);
    return src.slice(a, b);
}

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database (ov test test/media-refund-buttons.test.js)');
    await db.initDb();
    const raw = db.getDb();
    auth.requireAuth = (req, res, next) => {
        const id = Number(req.headers['x-test-user'] || 0);
        db.getUserById(id).then((u) => { if (!u) return res.status(401).json({ error: 'Authentication required' }); req.user = u; next(); }).catch(next);
    };
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (2, 'viewer', 'viewer', 'viewer@x', 'x', 'user'), (3, 'streamer', 'streamer', 'streamer@x', 'x', 'streamer')`).run();
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id) VALUES (2, 'network', '202')").run();
    await db.ensureChannel(3);

    const mq = require('../server/media/media-queue');
    mq.broadcastQueueUpdate = () => {};
    mq.broadcastNowPlaying = () => {};
    mq.extractStreamUrlForRequest = async () => {};

    let n = 0;
    // A request the viewer paid for: the debit really lands in the stub wallet (or in channel points).
    const paid = async ({ cost = 25, status = 'pending', currency = 'opencoins' } = {}) => {
        n++;
        const id = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: `clip ${n}`, canonical_url: `https://media.example/${n}.mp4`,
            provider: 'video', title: `clip ${n}`, cost, queue_position: n, currency, status })).lastInsertRowid);
        if (currency === 'points') await db.deductChannelPoints(2, 3, cost, `live:media_req:${id}`, 'request');
        else { net.balance -= cost; net.keys.add(`live:media_req:${id}`); }
        return id;
    };
    const row = (id) => db.getMediaRequestById(id);
    const creditsFor = (id) => net.credits.filter((k) => k === `live:media_refund:${id}`).length;

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/media', require('../server/media/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const call = (p, { method = 'GET', body } = {}) => new Promise((resolve, reject) => {
        const payload = body ? (typeof body === 'string' ? body : JSON.stringify(body)) : '';
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method,
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-test-user': '3' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => {
                let data = {};
                try { data = JSON.parse(text); } catch { /* not json */ }
                if (res.statusCode >= 400) reject({ status: res.statusCode, message: data.error || 'Request failed' });
                else resolve(data);
            });
        });
        req.on('error', reject);
        req.end(payload);
    });

    // The channel page's queue functions, as shipped.
    const statusEl = { className: '', textContent: '' };
    const page = {
        currentChannelUsername: 'streamer', _mediaState: null, reloads: 0,
        document: { getElementById: (id) => (id === 'ch-media-status' ? statusEl : null) },
        api: (p, opts = {}) => call(`/api${p}`, opts),
    };
    page.loadChannelMedia = () => { page.reloads++; };
    vm.createContext(page);
    vm.runInContext(`${slice('app-channel.js', '// ── Queue management (streamer + channel mods)', '// ── Quote → confirm → charge')}
        this.queueAction = _mediaQueueAction; this.advance = _mediaAdvance; this.setState = (s) => { _mediaState = s; };`, page);
    const showing = async () => page.setState((await call('/api/media/channel/streamer')).state);

    // The media player's "Refund & remove", as shipped.
    const player = { alerts: [], refreshes: 0, confirm: () => true, mpApi: (p, opts = {}) => call(p, opts) };
    player.alert = (m) => player.alerts.push(m);
    player.refreshState = async () => { player.refreshes++; };
    vm.createContext(player);
    vm.runInContext(`${slice('media-player.js', 'async function refundRequest(', '// ── Auto-start')}\nthis.refundRequest = refundRequest;`, player);

    let failures = 0;
    const check = async (name, fn) => {
        try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n      ') : e); }
        statusEl.className = ''; statusEl.textContent = ''; net.mode = 'ok';
        await raw.prepare("UPDATE media_requests SET status = 'played' WHERE streamer_id = 3 AND status IN ('pending', 'playing')").run();
    };

    try {
        await check('Remove & refund gives the coins back once and removes the request', async () => {
            net.balance = 100;
            const a = await paid({ cost: 25 });
            assert.strictEqual(net.balance, 75);
            await showing();
            await page.queueAction(a, 'remove');
            const r = await row(a);
            assert.strictEqual(Number(r.refunded), 1, 'refunded');
            assert.strictEqual(r.status, 'removed');
            assert.strictEqual(creditsFor(a), 1, 'one credit under live:media_refund:<id>');
            assert.strictEqual(net.balance, 100, 'the balance is back where it was');
            assert.strictEqual(statusEl.textContent, '');
        });

        await check('Skip & refund gives back the one playing and starts the next, unrefunded', async () => {
            net.balance = 100;
            const a = await paid({ cost: 20, status: 'playing' });
            const b = await paid({ cost: 10 });
            await showing();
            assert.strictEqual(page._mediaState.now_playing.id, a);
            await page.advance('skipped');
            assert.strictEqual(Number((await row(a)).refunded), 1);
            assert.strictEqual((await row(a)).status, 'skipped');
            assert.strictEqual(creditsFor(a), 1);
            assert.strictEqual((await row(b)).status, 'playing', 'the next one starts');
            assert.strictEqual(Number((await row(b)).refunded), 0);
            assert.strictEqual(creditsFor(b), 0);
            assert.strictEqual(net.balance, 90, 'only the skipped one came back');
        });

        await check('Skip & refund from a page that still shows an ended one leaves the one playing now', async () => {
            net.balance = 100;
            const a = await paid({ cost: 5, status: 'playing' });
            const b = await paid({ cost: 8 });
            await showing();                       // the page shows a
            await call('/api/media/advance', { method: 'POST', body: { channelUsername: 'streamer', status: 'played' } });   // a ends, b starts
            await page.advance('skipped');
            assert.strictEqual((await row(b)).status, 'playing', 'b was not skipped');
            assert.strictEqual(Number((await row(b)).refunded), 0);
            assert.strictEqual((await row(a)).status, 'played', 'a keeps its status');
            assert.strictEqual(Number((await row(a)).refunded), 0, 'a played to the end: nothing is given back');
            assert.strictEqual(creditsFor(a), 0, 'and no credit was sent');
        });

        await check('Two presses at once refund once and skip once', async () => {
            net.balance = 100;
            const a = await paid({ cost: 12, status: 'playing' });
            const b = await paid({ cost: 3 });
            const c = await paid({ cost: 4 });
            await showing();
            await Promise.all([page.advance('skipped'), page.advance('skipped')]);
            assert.strictEqual(creditsFor(a), 1);
            assert.strictEqual((await row(b)).status, 'playing', 'b plays, not skipped by the second press');
            assert.strictEqual((await row(c)).status, 'pending');
            assert.strictEqual(net.balance, 100 - 3 - 4);
            // A second press later, from a page not yet reloaded, still shows a: nothing more happens.
            await page.advance('skipped');
            assert.strictEqual((await row(b)).status, 'playing');
            assert.strictEqual(creditsFor(a), 1);
        });

        await check('Two managers press Skip & refund at once: one credit, and the request stays "skipped"', async () => {
            net.balance = 100;
            const a = await paid({ cost: 12, status: 'playing' });
            const b = await paid({ cost: 3 });
            const c = await paid({ cost: 4 });
            const state = (await call('/api/media/channel/streamer')).state;
            // Two pages of their own; both refund answers ("still playing") arrive before either page skips.
            let refunded2;
            const second2 = new Promise((resolve) => { refunded2 = resolve; });
            let done1;
            const mk = (gate) => {
                const st = { className: '', textContent: '' };
                const pg = { currentChannelUsername: 'streamer', _mediaState: null, st, loadChannelMedia: () => {},
                    document: { getElementById: (id) => (id === 'ch-media-status' ? st : null) },
                    api: async (p, opts = {}) => { await gate.before(p); const out = await call(`/api${p}`, opts); gate.after(p); return out; } };
                vm.createContext(pg);
                vm.runInContext(`${slice('app-channel.js', '// ── Queue management (streamer + channel mods)', '// ── Quote → confirm → charge')}
                    this.advance = _mediaAdvance; _mediaState = ${JSON.stringify(state)};`, pg);
                return pg;
            };
            const one = mk({ before: async (p) => { if (p.endsWith('/skip')) await second2; }, after: () => {} });
            const two = mk({ before: async (p) => { if (p.endsWith('/skip')) await done1; }, after: (p) => { if (p.endsWith('/refund')) refunded2(); } });
            done1 = one.advance('skipped');
            await Promise.all([done1, two.advance('skipped')]);
            assert.strictEqual(creditsFor(a), 1, 'one credit');
            assert.strictEqual((await row(a)).status, 'skipped', 'the second skip leaves the skipped request as it is');
            assert.strictEqual((await row(b)).status, 'playing');
            assert.strictEqual((await row(c)).status, 'pending');
            assert.strictEqual(net.balance, 100 - 3 - 4);
            assert.strictEqual(one.st.textContent + two.st.textContent, '');
        });

        await check('The wallet does not answer: nothing is removed or skipped, and the page says so', async () => {
            net.balance = 100;
            const a = await paid({ cost: 25 });
            const p = await paid({ cost: 6, status: 'playing' });
            await showing();
            net.mode = 'down';
            await page.queueAction(a, 'remove');
            assert.strictEqual((await row(a)).status, 'pending', 'still in the queue');
            assert.strictEqual(Number((await row(a)).refunded), 0);
            assert.match(statusEl.textContent, /refund did not go through/);
            statusEl.textContent = '';
            await page.advance('skipped');
            assert.strictEqual((await row(p)).status, 'playing', 'still playing');
            assert.match(statusEl.textContent, /refund did not go through/);
            // The wallet answers again: the same buttons work.
            net.mode = 'ok';
            await page.queueAction(a, 'remove');
            await page.advance('skipped');
            assert.strictEqual(Number((await row(a)).refunded), 1);
            assert.strictEqual(Number((await row(p)).refunded), 1);
            assert.strictEqual(net.balance, 100);
        });

        await check('Channel points come back on Remove & refund', async () => {
            await db.addChannelPoints(2, 3, 50, 'test:seed-points', 'seed');
            const before = await db.getChannelPoints(2, 3);
            const a = await paid({ cost: 15, currency: 'points' });
            assert.strictEqual(await db.getChannelPoints(2, 3), before - 15);
            await showing();
            await page.queueAction(a, 'remove');
            assert.strictEqual(Number((await row(a)).refunded), 1);
            assert.strictEqual(await db.getChannelPoints(2, 3), before);
        });

        await check('A free request is removed with nothing to refund', async () => {
            const a = await paid({ cost: 0, currency: 'free' });
            await page.queueAction(a, 'remove');
            assert.strictEqual((await row(a)).status, 'removed');
            assert.strictEqual(statusEl.textContent, '');
        });

        await check('The plain Remove still refunds nothing', async () => {
            net.balance = 100;
            const a = await paid({ cost: 9 });
            await call(`/api/media/queue/${a}`, { method: 'DELETE', body: { channelUsername: 'streamer' } });
            assert.strictEqual((await row(a)).status, 'removed');
            assert.strictEqual(Number((await row(a)).refunded), 0);
            assert.strictEqual(creditsFor(a), 0);
            assert.strictEqual(net.balance, 91);
        });

        await check('The media player\'s Refund & remove keeps the request when the refund did not happen', async () => {
            net.balance = 100;
            const a = await paid({ cost: 11 });
            net.mode = 'down';
            await player.refundRequest(a);
            assert.strictEqual((await row(a)).status, 'pending');
            assert.match(player.alerts.pop() || '', /refund did not go through/);
            net.mode = 'ok';
            await player.refundRequest(a);
            assert.strictEqual((await row(a)).status, 'removed');
            assert.strictEqual(Number((await row(a)).refunded), 1);
            assert.strictEqual(net.balance, 100);
        });
    } finally {
        server.close();
    }
    if (failures) { quiet(`media-refund-buttons: ${failures} failed`); process.exit(1); }
    quiet('media-refund-buttons: ok');
    process.exit(0);
})().catch((err) => {
    quiet(err);
    process.exit(1);
});
