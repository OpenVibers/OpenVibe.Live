'use strict';
require('./helpers/no-db-guard.js');
// A later stylesheet must not silently escape the home animation checker.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');

const checker = path.join(__dirname, 'home-fx-pause-named.test.js');
const manifest = path.join(__dirname, '..', 'public', 'features.json');
const source = fs.readFileSync(checker, 'utf8');
const original = JSON.parse(fs.readFileSync(manifest, 'utf8'));
const css = original.features.home.css;
const realRequire = createRequire(checker);

// Run the real checker with just its manifest read supplied by the fixture. The CSS and parser remain real.
function check(list) {
    const fixture = JSON.stringify({ ...original, features: { ...original.features, home: { ...original.features.home, css: list } } });
    const fixtureFs = { ...fs, readFileSync(file, ...args) {
        return file === manifest ? fixture : fs.readFileSync(file, ...args);
    } };
    vm.runInNewContext(source, {
        __dirname,
        require: (name) => name === 'fs' ? fixtureFs : realRequire(name),
        console: { log() {} },
    }, { filename: checker });
}

assert.doesNotThrow(() => check(css), 'the current home styles are all checked');
assert.doesNotThrow(() => check([...css].reverse()), 'only membership matters, not manifest order');
const mismatch = /home animation checker lists exactly the home feature styles/;
assert.throws(() => check([...css, '/css/future-home-effect.css']), mismatch, 'a newly loaded stylesheet cannot escape the checker');
assert.throws(() => check(css.slice(1)), mismatch, 'a removed stylesheet is no longer part of the home');
assert.throws(() => check([...css, css[0]]), mismatch, 'a duplicate manifest entry is not an exact list match');
console.log('home-fx pause manifest: current and reordered lists pass; added, removed and duplicate entries fail');
