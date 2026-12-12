'use strict';
// 12-12 (the owner's home, "BROKEN": "LIVE 1" in the stats over "No one is streaming right now"; the only live slot was
// labelled 18+, which the home leaves out, L1): /api/streams says how many it left out (a count, never who), and the
// home's empty Live Now says one stream labelled 18+ is live instead of saying nobody is.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const routes = read('server/streaming/routes.js');
assert.match(routes, /const leftOutAdult = withMediaNow\.length - streams\.length;/, 'the route counts what the 18+ filter left out');
assert.match(routes, /res\.json\(\{ streams: enriched, agents, left_out: \{ adult: leftOutAdult \} \}\);/, 'and says it, as a count');
assert.match(read('public/fragments/home.html'), /<p class="live-left-out" id="live-left-out" hidden><\/p>/);

const home = read('public/js/app-home.js');
const a = home.indexOf('function _homeLeftOut(');
const b = home.indexOf('function renderStreamGrid(', a);
assert.ok(a > 0 && b > a, 'the helper is there');
assert.ok((home.match(/_homeLeftOut\((liveData|d), streams\.length\);/g) || []).length === 2, 'both the first load and the refresh use it');

function page() {
    const main = { textContent: 'No one is streaming right now' };
    const el = { hidden: true, textContent: '', previousElementSibling: main };
    return { main, el, document: { getElementById: (id) => (id === 'live-left-out' ? el : null) } };
}
function run(data, shown) {
    const p = page();
    const ctx = { document: p.document, Number };
    vm.createContext(ctx);
    vm.runInContext(home.slice(a, b), ctx);
    ctx._homeLeftOut(data, shown);
    return { main: p.main.textContent, line: p.el.textContent, hidden: p.el.hidden };
}
let r = run({ streams: [], left_out: { adult: 1 } }, 0);
assert.strictEqual(r.main, 'One stream is live right now, labelled 18+');
assert.strictEqual(r.hidden, false);
assert.match(r.line, /^The home page leaves 18\+ streams out\./);
r = run({ streams: [], left_out: { adult: 3 } }, 0);
assert.strictEqual(r.main, '3 streams are live right now, labelled 18+');
r = run({ streams: [], left_out: { adult: 0 } }, 0);
assert.deepStrictEqual(r, { main: 'No one is streaming right now', line: '', hidden: true }, 'nobody live: as before');
r = run({ streams: [{}], left_out: { adult: 2 } }, 1);
assert.strictEqual(r.hidden, true, 'with streams shown, the empty state is not shown at all');
r = run({ streams: [] }, 0);
assert.strictEqual(r.main, 'No one is streaming right now', 'an older server without the count: as before');
console.log('home-adult-left-out: the empty Live Now says when only 18+ streams are live');
