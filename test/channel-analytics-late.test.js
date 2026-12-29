'use strict';
// The channel page's Analytics fold (app-channel.js loadChannelAnalytics): an answer for channel A that arrives after
// channel B opened paints nothing, so B's page never shows "@Ann" or a /u/ann link; B's own answer names B by its
// display spelling. The period buttons are wired once for the page and load the channel open now, not the first one.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/app-channel.js'), 'utf8');
const start = src.indexOf('let currentChannelDisplayName = null;');
const end = src.indexOf('async function renderViewerChart');
assert.ok(start > 0 && end > start, 'app-channel.js has the analytics block');
const block = src.slice(start, end);

const elements = {};
const el = (id) => elements[id] || (elements[id] = {
    id, style: {}, innerHTML: '', parentNode: { insertBefore() {} }, listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; }, querySelectorAll: () => [],
});
const calls = [];
const ctx = {
    console,
    currentChannelUsername: null,
    document: { getElementById: el, createElement: () => el('created') },
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    formatDurationShort: () => '1h', formatDuration: () => '1h', formatDate: () => 'today',
    renderViewerChart: async () => {},
    fetch: (url) => new Promise((resolve) => { calls.push({ url, resolve }); }),
};
vm.createContext(ctx);
vm.runInContext(block, ctx);
const open = (username, display) => { ctx.currentChannelUsername = username; vm.runInContext(`currentChannelDisplayName = ${JSON.stringify(display)};`, ctx); };
const answer = (call, body) => call.resolve({ ok: true, json: async () => body });
const report = (who) => ({ summary: { total_streams: 1 }, streams: [{ id: `${who}-show`, title: `${who} show` }], all_time: { total_streams: 1 } });
const settle = () => new Promise((r) => setImmediate(r));
let finished = false;
// A load left waiting on an answer nobody gives would end the run quietly: that is a failure, not a pass.
process.on('exit', () => { if (!finished && !process.exitCode) { console.error('channel analytics: the run did not finish'); process.exitCode = 1; } });

(async () => {
    // late-response-keeps-current-channel: A asks, B opens and asks, B answers, then A's late answer arrives.
    open('ann', 'Ann');
    const a = vm.runInContext(`loadChannelAnalytics('ann', 30)`, ctx);
    open('ben', 'Ben');
    const b = vm.runInContext(`loadChannelAnalytics('ben', 30)`, ctx);
    assert.deepStrictEqual(calls.map((c) => c.url), ['/api/analytics/channel/ann?days=30', '/api/analytics/channel/ben?days=30']);
    answer(calls[1], report('ben'));
    await settle();
    const chart = calls.find((c) => c.url === '/api/analytics/stream/ben-show');
    assert.ok(chart, 'B asks for its own latest show\'s chart');
    answer(chart, { viewer_chart: [] });
    await b;
    const painted = el('ch-analytics-more').innerHTML;
    assert.match(painted, /All of @Ben on OpenVibe\.Report/, 'B names itself by display spelling');
    assert.match(painted, /openvibe\.report\/u\/ben"/, 'B links to its own report');
    answer(calls[0], report('ann'));
    await settle();
    for (const c of calls.filter((c) => /\/stream\/ann-show$/.test(c.url))) answer(c, { viewer_chart: [] });
    await a;
    const after = el('ch-analytics-more').innerHTML;
    assert.strictEqual(after, painted, 'A\'s late answer leaves B\'s page as it was');
    assert.doesNotMatch(after, /@Ann|@ann|\/u\/ann|ann-show/, 'no trace of A on B\'s page');
    assert.ok(!calls.some((c) => /\/stream\/ann-show$/.test(c.url)), 'A\'s late answer asks for nothing more');

    // The period buttons were wired on the first load; a click now loads the channel open now.
    const before = calls.length;
    const btn = { dataset: { days: '7' }, classList: { add() {} } };
    el('ch-analytics-period-btns').listeners.click({ target: { closest: () => btn } });
    assert.strictEqual(calls.length, before + 1, 'a period click loads once');
    assert.strictEqual(calls[before].url, '/api/analytics/channel/ben?days=7', 'the period applies to the open channel (ben), not the first (ann)');

    // Two periods asked for one channel: the older answer, arriving last, does not replace the newer one.
    vm.runInContext(`loadChannelAnalytics('ben', 90)`, ctx);
    const p7 = calls[before];
    const p90 = calls[calls.length - 1];
    answer(p90, { summary: { total_streams: 1 }, streams: [{ id: 'ben-90' }] });
    await settle();
    for (const c of calls.filter((c) => /\/stream\/ben-90$/.test(c.url))) answer(c, { viewer_chart: [] });
    await settle();
    const newest = el('ch-analytics-more').innerHTML;
    assert.match(newest, /after-show\/ben-90"/, 'the newest period paints');
    answer(p7, { summary: { total_streams: 1 }, streams: [{ id: 'ben-7' }] });
    await settle();
    assert.strictEqual(el('ch-analytics-more').innerHTML, newest, 'the older period\'s late answer paints nothing');
    finished = true;
    console.log('channel analytics: a late answer never paints over the open channel, periods load the open channel');
})().catch((err) => { console.error(err); process.exitCode = 1; });
