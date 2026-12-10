'use strict';
// The home hero's meme countdown reads at 4.5:1 (12-09, UI note #444, Codex's light-theme phone walk: --text-muted at
// 0.8 opacity rendered near #7a7f94 on the pale hero, about 3.5:1). It is the secondary text at full strength.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'home.css'), 'utf8');
const rule = css.match(/\n\.hero-slogan-timer \{([^}]*)\}/);
assert.ok(rule, 'the countdown rule');
assert.match(rule[1], /color: var\(--text-secondary\);/, 'the secondary text');
assert.doesNotMatch(rule[1], /opacity/, 'at full strength');
console.log('meme-timer-contrast: the meme countdown is the secondary text at full strength: passed');
