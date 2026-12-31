/**
 * The home board while OpenVibe is not taking money (the owner, 2026-12-26: "we dont have payments enabled yet and
 * no one can spend money"). While Billing says payments are closed the board carries no money figure at all: no
 * tips, no supporters, no Vibes bought, no subs, no "None yet" and no "since". What is real today (OpenCoins,
 * channel points, point rewards) stays, under a plain name. The four money numbers come back by themselves the day Billing
 * says payments are open, and no answer from Billing counts as closed.
 *
 *   node test/home-money-closed.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
const copySrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'home-hero-copy.js'), 'utf8');

/** Render the stat board for `stats` with a stand-in page; returns the board's markup. */
function board(stats) {
    const el = () => ({
        innerHTML: '', hidden: true, style: {}, dataset: {}, textContent: '', offsetHeight: 0,
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        querySelector: () => el(), querySelectorAll: () => [], addEventListener() {}, setAttribute() {}, getAttribute() { return null; },
    });
    const wrap = el();
    const document = { getElementById: (id) => (id === 'hero-stats' ? wrap : null), querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, documentElement: el(), body: el(), readyState: 'complete' };
    const window = { matchMedia: () => ({ matches: true, addEventListener() {} }), addEventListener() {}, location: { pathname: '/' } };
    const ctx = vm.createContext({ document, window, console, requestAnimationFrame: () => {}, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, localStorage: { getItem: () => null, setItem() {} }, navigator: {},
        // app.js's globals the board uses.
        esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
        _fmtCount: (n) => String(Number(n) || 0) });
    // The board's cells and pills are home-hero-copy.js's (`board`), loaded before app-home.js as on the page.
    vm.runInContext(copySrc, ctx, { filename: 'home-hero-copy.js' });
    ctx.OVHomeHeroCopy = window.OVHomeHeroCopy;
    vm.runInContext(src, ctx, { filename: 'app-home.js' });
    vm.runInContext('_renderHeroStats', ctx)(stats);
    // The full board is built on its first open: its markup waits beside the board.
    return wrap.innerHTML + vm.runInContext('_heroStatFullHTML', ctx);
}

const FOUR = ['Vibes tipped', 'Supporters', 'Vibes bought', 'Subs'];
const base = {
    recent: {}, concurrency: {}, liveNow: 0, viewersNow: 0,
    coinsEarned: 1200, coinsSpent: 400, coinHolders: 30, pointsEarned: 5, pointsSpent: 1, goalsActive: 2, goalsReached: 1,
    economySince: '2026-08-29', vibesTipped: 0, supporters: 0, vibesBought: 0, activeSubs: 0,
};

// ── payments closed: no money figure, no invitation, and what is real today stays ──
const closed = board({ ...base, paymentsOpen: false });
FOUR.forEach((word) => assert.ok(!closed.includes('<span class="hero-stat-label">' + word), word + ': not on the board while payments are closed'));
assert.ok(!closed.includes('None yet'), 'no "None yet" while payments are closed');
assert.ok(!closed.includes('since'), 'no "since" while payments are closed');
assert.ok(!closed.includes('Tip a streamer'), 'no invitation to tip while payments are closed');
assert.ok(closed.includes('Coins and points'), 'the group keeps what is real today, under a plain name');
assert.ok(closed.includes('Coins earned'), 'OpenCoins stay');
assert.ok(closed.includes('Points earned'), 'channel points stay');
assert.ok(closed.includes('Point rewards redeemed'), 'point rewards stay');
assert.ok(!closed.includes('Donation goals'), 'money funded goals stay hidden');
assert.ok(!closed.includes('Economy'), 'the group is not called "Economy" while there is no money in it');

// ── payments open: the four money numbers come back by themselves ──
const open = board({ ...base, paymentsOpen: true, vibesTipped: 500, supporters: 2, vibesBought: 1000, activeSubs: 1 });
FOUR.forEach((word) => assert.ok(open.includes('<span class="hero-stat-label">' + word), word + ': back when payments are open'));
assert.ok(open.includes('Economy'), 'the group is called "Economy" again');

// ── payments open and all four at zero: the one chip that says so ──
const fresh = board({ ...base, paymentsOpen: true });
assert.ok(fresh.includes('hero-stat--fresh'), 'all four at zero: one chip');
assert.ok(fresh.includes('Tips and subs · since 29 Aug'), 'it says since when');

// ── no answer from Billing counts as closed ──
const unknown = board({ ...base });
assert.ok(!unknown.includes('None yet'), 'a board that does not know says no money');
FOUR.forEach((word) => assert.ok(!unknown.includes('<span class="hero-stat-label">' + word), word + ': not on the board when Billing did not answer'));

// The streamer dashboard's money tab says it in one line and keeps every card: what people hold still works.
async function dashboardMoneyTab(answer) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'dashboard.js'), 'utf8');
    const start = source.indexOf('async function _dashMoneyNotice()');
    const end = source.indexOf('window._dashTabLoaders.points', start);
    assert.ok(start >= 0 && end > start, 'dashboard money notice exists');
    const nodes = new Map();
    const makeNode = (id = '') => ({ id, style: {}, children: [], className: '', textContent: '',
        append(...items) { this.children.push(...items); },
        prepend(item) { this.children.unshift(item); nodes.set(item.id, item); },
        remove() { nodes.delete(this.id); },
        setAttribute() {} });
    for (const id of ['dash-grid-money', 'dash-card-bucks', 'dash-card-goals', 'dash-card-tips-page', 'dash-powerchat-card']) nodes.set(id, makeNode(id));
    const document = { getElementById: (id) => nodes.get(id) || null, createElement: () => makeNode(), createTextNode: (text) => ({ textContent: text }) };
    const ctx = vm.createContext({ document, api: async () => { if (!answer) throw new Error('no answer'); return answer; } });
    vm.runInContext(source.slice(start, end), ctx, { filename: 'dashboard-money-notice.js' });
    await vm.runInContext('_dashMoneyNotice', ctx)();
    return nodes;
}

// ── the server's own answer: Billing says open, closed, or says nothing ──
(async () => {
    for (const [answer, says] of [[{ payments: { open: false } }, true], [{ payments: { open: true } }, false], [null, false]]) {
        const nodes = await dashboardMoneyTab(answer);
        assert.strictEqual(nodes.has('dash-card-money-closed'), says, 'the notice stands only while Billing says closed');
        for (const id of ['dash-card-bucks', 'dash-card-goals', 'dash-card-tips-page', 'dash-powerchat-card']) {
            assert.notStrictEqual(nodes.get(id).style.display, 'none', id + ' keeps working whatever Billing answers');
        }
    }
    const billing = require('../server/monetization/billing-client');
    const payments = require('../server/monetization/payments');
    const original = billing.api.rates;
    try {
        billing.api.rates = async () => ({ providers: {}, payments: { open: true } });
        payments._resetProviders();
        assert.strictEqual(await payments.open(), true, 'Billing says open: open');

        billing.api.rates = async () => ({ providers: {}, payments: { open: false, title: 'We are not taking your money yet', message: 'Still being built.' } });
        payments._resetProviders();
        assert.strictEqual(await payments.open(), false, 'Billing says closed: closed');

        billing.api.rates = async () => { throw new Error('Billing is down'); };
        payments._resetProviders();
        assert.strictEqual(await payments.open(), false, 'no answer from Billing is not a yes');
    } finally {
        billing.api.rates = original;
        payments._resetProviders();
    }
    console.log('home money closed: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
