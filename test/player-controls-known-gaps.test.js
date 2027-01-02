'use strict';
// Known touch/name gaps must be visible in the control walk and its public documentation.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const doc = fs.readFileSync(path.join(__dirname, '../docs/player-controls.md'), 'utf8');
const walk = fs.readFileSync(path.join(__dirname, 'player-controls-walk-chrome.test.js'), 'utf8');
const section = doc.split('## What the walk found\n')[1].split('\n## ')[0];
assert.match(section, /^- Live's rewind bar .*44 px.*Shared.*44 px/m, 'the rewind touch-size gap is documented for both bars');
assert.equal((section.match(/^- /gm) || []).length, 3, 'three documented gaps, not two');
assert.match(section, /rewind bar has no name/);
assert.match(section, /Copy link to this moment/);
assert.match(walk, /const TODAY = \{ '#dvr-progress-bar': \['name', 'size'\], '#dvr-share-btn': \['size'\] \}/, 'both legacy rewind gaps are explicit');
assert.match(walk, /const SHARED_TODAY = \{ '#dvr-progress-bar': \['size'\] \}/, 'the shared track is still a named size gap');
assert.match(walk, /const gaps = \(shared \? SHARED_TODAY : TODAY\)\[r\.sel\] \|\| \[\]/, 'select the documented gaps for the actual bar');
assert.match(walk, /if \(touch && !gaps\.includes\('size'\)\) assert\.ok\(c\.height >= 44/, 'every other control retains the touch floor');
assert.match(walk, /if \(!gaps\.includes\('name'\)\) assert\.ok\(await spoken\(at\(r\)\)/, 'every other control retains the name check');
console.log('player-controls-known-gaps: 3 named gaps; every other control keeps its checks');
