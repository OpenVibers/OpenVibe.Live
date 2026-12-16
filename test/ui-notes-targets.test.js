'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'fragments', 'home.html'), 'utf8');
assert.ok(home.includes('<strong>OpenRe.Stream everywhere at once</strong>'));
assert.ok(!home.includes('<strong>Restream everywhere at once</strong>'));
console.log('Live home: the multistream tile names OpenRe.Stream');
