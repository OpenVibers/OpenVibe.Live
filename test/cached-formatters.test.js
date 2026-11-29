'use strict';
/**
 * Cached locale formatters (app.js, 11-29). toLocaleString() and toLocale*String(…, options) build a new Intl formatter
 * per call: ~10 ms a card on a phone at 4x CPU (16 About cards were 178 ms of a channel's load), and a chat line paid it
 * for its timestamp. ovDateText / ovNumber give the same text from one kept formatter per locales and options.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const app = read('public/js/app.js');
const start = app.indexOf('const _ovFormatters = new Map();');
const end = app.indexOf('function formatDateTime(');
assert.ok(start > 0 && end > start, 'the formatters are in app.js, before formatDateTime');

// Count the formatters built, with the real Intl underneath.
let built = 0;
const CountingIntl = {
    DateTimeFormat: function (l, o) { built++; return new Intl.DateTimeFormat(l, o); },
    NumberFormat: function (l, o) { built++; return new Intl.NumberFormat(l, o); },
};
const { ovDateText, ovNumber } = new Function('Intl', `${app.slice(start, end)}; return { ovDateText, ovNumber };`)(CountingIntl);

const d = new Date(Date.UTC(2026, 10, 29, 4, 7, 9));
const cases = [
    [[], { hour: '2-digit', minute: '2-digit' }, (x) => x.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })],
    [[], { hour: '2-digit', minute: '2-digit', hour12: false }, (x) => x.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })],
    [[], { month: 'short', day: 'numeric' }, (x) => x.toLocaleDateString([], { month: 'short', day: 'numeric' })],
    [undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }, (x) => x.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })],
];
for (const [loc, opts, native] of cases) assert.strictEqual(ovDateText(d, loc, opts), native(d), `same text as the browser's own: ${JSON.stringify(opts)}`);
for (const n of [0, 7, 1234, 1234567.5, -42]) assert.strictEqual(ovNumber(n), n.toLocaleString(), `same number text: ${n}`);
assert.strictEqual(ovNumber('12000'), (12000).toLocaleString(), 'a numeric string is a number');

built = 0;
for (let i = 0; i < 200; i++) { ovDateText(new Date(d.getTime() + i * 60000), [], { hour: '2-digit', minute: '2-digit' }); ovNumber(i * 37); }
assert.strictEqual(built, 0, 'two hundred lines and cards build no new formatter (each was built once above)');
ovDateText(d, [], { weekday: 'long' });
assert.strictEqual(built, 1, 'new options build one');

// The places a page renders many of: chat lines, the About cards, stream cards, formatDateTime.
const chat = read('public/js/chat.js');
assert.ok(!/tsSource\.toLocaleTimeString\(/.test(chat), 'chat timestamps use the kept formatter');
assert.strictEqual((chat.match(/ovDateText\(tsSource, \[\], tsOpts\)/g) || []).length, 2, 'both chat line builders');
assert.ok(read('public/js/app-channel.js').includes('${ovNumber(views)} view'), 'About cards');
assert.ok(app.includes('title="${ovNumber(v)} view'), 'stream cards');
assert.ok(/function formatDateTime[\s\S]{0,400}return ovDateText\(d, undefined,/.test(app), 'formatDateTime');

console.log('cached formatters: same text as the browser, one formatter per options, used where pages render many');
