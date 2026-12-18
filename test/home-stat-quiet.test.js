/**
 * The home page's right-now counters (Live, Watching; public/js/app-home.js) compare with the last 24 hours. With
 * nobody live they said "-100% vs 24h" in red, which read as broken on any quiet hour; zero now says "quiet".
 * Since 12-11 the pair is two halves (the owner: "fill up the bottom space half and half … make it all consistent"):
 * the 24-hour average on the left, now against it on the right.
 *
 *   node test/home-stat-quiet.test.js
 */
'use strict';
require('./helpers/no-db-guard.js');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
const fnSource = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    let i = src.indexOf('{', start), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(start, i + 1);
};
// eslint-disable-next-line no-new-func
const delta = new Function('_fmtCount', 'esc', `${['_heroHalf', '_heroPairHTML', '_baselineDeltaHTML'].map(fnSource).join('\n')}; return _baselineDeltaHTML;`)(String, (s) => String(s));
const halves = (html) => [...html.matchAll(/<span class="hsp ([a-z-]+)">(.*?)<\/span>/g)].map((m) => `${m[1]}:${m[2].replace(/<[^>]+>/g, '')}`);

assert.deepStrictEqual(halves(delta(0, 2.5, 4)), ['is-flat:avg 2.5', 'is-flat:quiet'], 'zero now: quiet, not -100% in red');
assert.ok(!/100%/.test(delta(0, 2.5, 4)));
assert.deepStrictEqual(halves(delta(3, 2, 4)), ['is-flat:avg 2', 'is-up:50%'], 'above average: up');
assert.deepStrictEqual(halves(delta(1, 2, 4)), ['is-flat:avg 2', 'is-down:50%'], 'below average but live: down');
assert.deepStrictEqual(halves(delta(0, 0)), ['is-flat:24 h', 'is-flat:quiet'], 'nothing in 24 h: quiet');
assert.deepStrictEqual(halves(delta(2, 0)), ['is-flat:24 h', 'is-up:first'], 'the first in 24 h');
assert.match(delta(3, 2, 4), /title="3 right now · 2 on average over the last 24h · peak 4"/, 'the tooltip says both numbers');
console.log('home stat quiet: all checks passed');
