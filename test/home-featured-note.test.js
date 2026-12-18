'use strict';
require('./helpers/no-db-guard.js');
// The home page's Featured live card shows the AI note alone in "Right now": the raw speech-to-text after " — heard:"
// (up to 500 characters, often another language) is never shown (owner, 2026-10-17: a Greek stream's transcript
// filled the card).
//
//   node test/home-featured-note.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'home-featured.js'), 'utf8');
// Render and refresh share updateNowLine, which selects the source, strips its raw transcript and updates its timestamp.
const m = /function momentText\(m\) \{\s*return m && m\.description \? String\(m\.description\)\.replace\((\/[^\n]*?\/), ''\)\.trim\(\) : '';/.exec(src);
assert.strictEqual([...src.matchAll(/updateNowLine\(d\);/g)].length, 2, 'render and update both select the same note');
assert.match(src, /const text = d\.moment\?\.captured_at \? momentText\(d\.moment\)/, 'only render a dated, server-approved moment');
assert.ok(m, 'the card cuts the heard clause before showing the note');
// eslint-disable-next-line no-eval
const re = eval(m[1]);
assert.strictEqual('The main screen is black. — heard: "Δεν θα πούμε άλλο."'.replace(re, '').trim(), 'The main screen is black.');
assert.strictEqual('A quiet desk, chat is busy.'.replace(re, '').trim(), 'A quiet desk, chat is busy.', 'a note without one stays whole');
assert.match(src, /setNowLine\(text \|\| chatNowText\(d, d\.stream\), text \? d\.moment\.captured_at : null\)/, 'the public moment wins, but absence selects the current summary and removes the old timestamp');
assert.doesNotMatch(src, /\$\{escText\(m\.description\)\}/, 'the raw description does not go in markup');
console.log('home featured note: all checks passed');
