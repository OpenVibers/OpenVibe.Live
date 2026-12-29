'use strict';
// The dashboard's share card (plan card 56, W3-USAGE-01): GET /api/v1/views/card reads OpenVibe.Report's
// /api/v1/views/me with the person's own Network token and answers only Report's rounded words, behind
// LIVE_DASHBOARD_SHARE_CARD (off). Then the real dashboard loader is run against a small page: a late answer, an
// account switch or a second load never paints the wrong card.
const assert = require('assert');
const express = require('express');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createViewsCard, roughCount, roughHours } = require('../server/report-views/card');

const OWNER = 'Bearer tok_owner_123456';
const OTHER = 'Bearer tok_other_123456';
const BOT = 'Bearer hbt_bot_token_123456';
const SUBJECT = 'usr_01HZY3J6V8P0M6Q7R8S9T0V1W2';

const DOCS = {
    [OWNER]: { days: 30, totals: { views: 12345, watched: 347, watch_seconds: 9000, people: 41, impressions: 99999 }, by_site: [{ site: 'live', views: 12345 }], by_agent: [{ agent: 'Googlebot', views: 40 }], top: [{ id: 'vod:77', title: 'Secret unlisted' }], subject: SUBJECT },
    [OTHER]: { days: 30, totals: { views: 3, watched: null, watch_seconds: 0 } },
};

// Like Live's requireAuth: the Bearer header, else the ov_token cookie (which another site can make a browser send).
const requireAuth = (req, res, next) => {
    const cookie = /(?:^|;\s*)ov_token=([^;]+)/.exec(String(req.get('cookie') || ''));
    const h = req.get('authorization') || (cookie ? `Bearer ${cookie[1]}` : '');
    if (h === OWNER) { req.user = { id: 1, username: 'maker', display_name: 'Maker' }; req.authSource = 'network'; return next(); }
    if (h === OTHER) { req.user = { id: 2, username: 'other', display_name: '' }; req.authSource = 'network'; return next(); }
    if (h === BOT) { req.user = { id: 1, username: 'maker' }; req.authSource = 'api_token'; return next(); }
    return res.status(401).json({ error: 'Invalid or expired token' });
};

async function listen(router) {
    const app = express();
    app.use('/api/v1/views', router);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}

(async () => {
    // Report's rounding, the same words as Report's /views card.
    assert.strictEqual(roughCount(12345), '12K+');
    assert.strictEqual(roughCount(347), '300+');
    assert.strictEqual(roughCount(1234567), '1.2M+');
    assert.strictEqual(roughCount(9), 'Under 10');
    assert.strictEqual(roughCount(10), '10+');
    assert.strictEqual(roughCount(null), null);
    assert.strictEqual(roughCount('x'), null);
    assert.strictEqual(roughHours(9000), '2+');
    assert.strictEqual(roughHours(59 * 60), 'Under 1');
    assert.strictEqual(roughHours(undefined), null);

    const calls = [];
    let mode = 'ok';
    const fetchImpl = async (url, init = {}) => {
        const auth = init.headers && init.headers.Authorization;
        calls.push({ url: new URL(String(url)), auth, cookie: init.headers && init.headers.Cookie });
        if (mode === 'down') return { ok: false, status: 503, json: async () => ({ code: 'report.views_unavailable' }) };
        if (mode === 'hang') {
            return await new Promise((resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
            });
        }
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(DOCS[auth] || { totals: {} })) };
    };
    const log = { warn() {} };
    const { server, base } = await listen(createViewsCard({ requireAuth, fetchImpl, baseUrl: 'http://report.test/', timeoutMs: 80, log }));
    const get = async (auth, extra = {}) => {
        const headers = { ...(auth ? { Authorization: auth } : {}), ...(extra.headers || {}) };
        const res = await fetch(`${base}/api/v1/views/card`, { method: extra.method || 'GET', headers });
        const raw = await res.text();
        return { status: res.status, headers: res.headers, raw, body: raw ? JSON.parse(raw) : null };
    };
    const noStore = (r) => {
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        assert.ok(String(r.headers.get('vary') || '').includes('Authorization'));
    };

    try {
        // Switch off (the default): no card, and Report is never asked.
        delete process.env.LIVE_DASHBOARD_SHARE_CARD;
        const off = await get(OWNER);
        assert.strictEqual(off.status, 200);
        assert.deepStrictEqual(off.body, { card: null });
        noStore(off);
        assert.strictEqual(calls.length, 0, 'switched off asks Report nothing');

        process.env.LIVE_DASHBOARD_SHARE_CARD = '1';

        // Signed out, a cookie instead of the header, or a bot's API token: refused, Report never asked.
        assert.strictEqual((await get('')).status, 401);
        assert.strictEqual((await get('', { headers: { Cookie: `ov_token=${OWNER.slice(7)}` } })).status, 401);
        const bot = await get(BOT);
        assert.strictEqual(bot.status, 403);
        noStore(bot);
        assert.strictEqual(calls.length, 0, 'no Report call without the person\'s own session');

        // The creator: their own token goes to Report's /views/me for 30 days; only rounded words come back.
        const own = await get(OWNER);
        assert.strictEqual(own.status, 200);
        noStore(own);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].url.origin + calls[0].url.pathname, 'http://report.test/api/v1/views/me');
        assert.strictEqual(calls[0].url.searchParams.get('days'), '30');
        assert.strictEqual(calls[0].auth, OWNER, 'the person\'s own token, as it came');
        assert.deepStrictEqual(own.body.card, {
            who: 'Maker',
            period: 'Last 30 days on OpenVibe',
            figures: [{ label: 'Public views', value: '12K+' }, { label: 'Watched', value: '300+' }, { label: 'Hours watched', value: '2+' }],
            share: {
                title: 'Maker\'s views on OpenVibe',
                text: 'Maker, last 30 days on OpenVibe: 12K+ public views, 300+ watched, 2+ hours watched.',
                url: 'https://openvibe.report/views',
            },
            report_url: 'https://openvibe.report/views?days=30',
        });
        for (const secret of ['12345', '347', '9000', '99999', '41', SUBJECT, 'vod:77', 'Secret unlisted', 'Googlebot', 'tok_owner']) {
            assert.ok(!own.raw.includes(secret), `the card never carries ${secret}`);
        }

        // HEAD answers the same way and is not cacheable either.
        const head = await get(OWNER, { method: 'HEAD' });
        assert.strictEqual(head.status, 200);
        noStore(head);

        // Two people at once: each gets their own answer from Report, nothing reused across them or kept.
        calls.length = 0;
        const [a, b] = await Promise.all([get(OWNER), get(OTHER)]);
        assert.strictEqual(calls.length, 2, 'no cached real counts');
        assert.deepStrictEqual(calls.map((c) => c.auth).sort(), [OTHER, OWNER].sort());
        assert.strictEqual(a.body.card.figures[0].value, '12K+');
        // The other person: 3 public views is "Under 10"; a count Report did not send is left off, never 0;
        // with no display name the card uses the username, as Report's does.
        assert.deepStrictEqual(b.body.card.figures, [{ label: 'Public views', value: 'Under 10' }, { label: 'Hours watched', value: 'Under 1' }]);
        assert.strictEqual(b.body.card.who, 'other');
        assert.strictEqual(b.body.card.share.text, 'other, last 30 days on OpenVibe: under 10 public views, under 1 hour watched.');

        // Nothing above zero: no card. Report down or late: "try again", never a card of zeros.
        DOCS[OWNER].totals = { views: 0, watched: 0, watch_seconds: 0, impressions: 50 };
        assert.deepStrictEqual((await get(OWNER)).body, { card: null });
        mode = 'down';
        const down = await get(OWNER);
        assert.strictEqual(down.status, 503);
        assert.ok(!('card' in down.body));
        mode = 'hang';
        const late = await get(OWNER);
        assert.strictEqual(late.status, 503, 'a Report answer after the timeout is not waited for');
    } finally {
        delete process.env.LIVE_DASHBOARD_SHARE_CARD;
        server.close();
    }

    // ── The dashboard: the real loader from public/js/dashboard.js against a small page ──
    const root = path.join(__dirname, '..');
    const js = fs.readFileSync(path.join(root, 'public/js/dashboard.js'), 'utf8');
    const html = fs.readFileSync(path.join(root, 'public/fragments/dashboard.html'), 'utf8');
    assert.ok(/<section class="[^"]*" id="dash-card-views-share"[^>]*\bhidden>/.test(html), 'the card starts hidden');
    // On Home right after the profile, which leads Home (test/dashboard-phone-layout.test.js).
    assert.ok(/home:\s*\['dash-card-profile', 'dash-card-views-share'/.test(js), 'the card sits on the Home tab, after the profile');
    assert.ok(/_dashTabLoaders\.home = \(\) => \{ _call\('loadDashViewsCard'\)/.test(js), 'Home loads it');
    const start = js.indexOf('let _dashViewsCardRun');
    const end = js.indexOf('async function loadDashboard()');
    assert.ok(start > 0 && end > start, 'the loader is in dashboard.js');

    const el = (id) => ({ id, hidden: false, textContent: '', href: '', isConnected: true, children: [], attrs: {},
        replaceChildren(...k) { this.children = k; }, append(...k) { this.children.push(...k); },
        prepend(frag) { this.children.unshift(...(frag.nodes || [frag])); },
        querySelectorAll(sel) { return sel === '[data-ov-share-sheet]' ? this.children.filter((c) => c.share).map((c) => ({ remove: () => { this.children = this.children.filter((x) => x !== c); } })) : []; } });
    const ids = ['dash-card-views-share', 'dash-vcard-who', 'dash-vcard-period', 'dash-vcard-figures', 'dash-vcard-actions', 'dash-vcard-report'];
    const page = Object.fromEntries(ids.map((id) => [id, el(id)]));
    page['dash-card-views-share'].hidden = true;
    const listeners = {};
    let answer;
    const ctx = {
        currentUser: { id: 1, username: 'maker' },
        api: async (p) => { assert.strictEqual(p, '/v1/views/card'); return await answer(); },
        shareButtonHtml: (o) => JSON.stringify(o),
        window: { addEventListener: (n, f) => { listeners[n] = f; } },
        document: {
            getElementById: (id) => page[id] || null,
            createElement: (tag) => {
                if (tag === 'template') { const t = { content: null }; Object.defineProperty(t, 'innerHTML', { set(v) { t.content = { nodes: [{ share: JSON.parse(v) }] }; } }); return t; }
                return el(tag);
            },
        },
    };
    vm.createContext(ctx);
    vm.runInContext(`${js.slice(start, end)}\nthis.load = loadDashViewsCard;`, ctx);
    const card = page['dash-card-views-share'];
    const ready = { card: { who: 'Maker', period: 'Last 30 days on OpenVibe', figures: [{ label: 'Public views', value: '12K+' }], share: { url: 'https://openvibe.report/views', title: 'T', text: 'S' }, report_url: 'https://openvibe.report/views?days=30' } };

    // An answer paints the card: words as text, one Share button with Report's signed-out page.
    answer = async () => ready;
    await ctx.load();
    assert.strictEqual(card.hidden, false);
    assert.strictEqual(page['dash-vcard-who'].textContent, 'Maker');
    assert.strictEqual(page['dash-vcard-figures'].children[0].children[1].textContent, '12K+');
    assert.strictEqual(page['dash-vcard-actions'].children.filter((c) => c.share).length, 1);
    assert.strictEqual(page['dash-vcard-actions'].children[0].share.url, 'https://openvibe.report/views');
    await ctx.load();
    assert.strictEqual(page['dash-vcard-actions'].children.filter((c) => c.share).length, 1, 'a second load keeps one Share button');

    // Switched off, signed out at Report, or an error: the card hides.
    answer = async () => ({ card: null });
    await ctx.load();
    assert.strictEqual(card.hidden, true);
    answer = async () => { throw { status: 503 }; };
    await ctx.load();
    assert.strictEqual(card.hidden, true);

    // The account changes while Report is answering: the late card is never drawn for the next person.
    let release;
    answer = () => new Promise((r) => { release = () => r(ready); });
    const pending = ctx.load();
    ctx.currentUser = { id: 2, username: 'next' };
    listeners['openvibe-auth-changed']();
    release();
    await pending;
    assert.strictEqual(card.hidden, true, 'no card after an account switch');

    // Two loads at once: only the newer one paints, and the older late answer does not undo it.
    ctx.currentUser = { id: 1, username: 'maker' };
    const releases = [];
    answer = () => new Promise((r) => releases.push(r));
    const first = ctx.load();
    const second = ctx.load();
    releases[1]({ card: null });
    await second;
    releases[0](ready);
    await first;
    assert.strictEqual(card.hidden, true, 'the older answer arriving last paints nothing');

    console.log('views-share-card: ok');
})().catch((err) => { console.error(err); process.exit(1); });
