'use strict';
require('./helpers/no-db-guard.js');
// Live's RUM (12-11, UI note #478): "loadHome is not defined": the home route drew against a script that never ran, and
// Try again did the same. openvibe-shared 4.395.0's web runtime (#722) fetches a feature's scripts once more when the
// global it names as `ready` is missing after they "loaded"; the home feature names loadHome, which app-home.js defines.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const features = JSON.parse(fs.readFileSync(path.join(root, 'public/features.json'), 'utf8')).features;
assert.strictEqual(features.home.ready, 'loadHome', 'the home feature names its ready global');
assert.ok(features.home.js.includes('/js/app-home.js'), 'its scripts include the file that defines it');
assert.match(fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8'), /^async function loadHome\(/m, 'app-home.js defines loadHome at the top level');
const pin = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies['openvibe-shared'];
const v = (/v(\d+)\.(\d+)\.(\d+)/.exec(pin) || []).slice(1).map(Number);
assert.ok(v.length === 3 && (v[0] > 4 || (v[0] === 4 && v[1] >= 395)), `the runtime that reads ready is pinned (${pin})`);
console.log('home-feature-ready: the home feature names loadHome; the pinned runtime fetches it again when it did not run');
