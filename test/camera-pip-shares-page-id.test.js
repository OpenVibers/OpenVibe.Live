'use strict';
// Passive client metadata contract: the camera PiP uses the same page identity as the regular broadcaster.
// Only reads source text; no sockets, media capture, requests, tokens, account or server behavior are exercised.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const ordinary = read('public/js/broadcast.js');
const pip = read('public/js/broadcast-cam-pip.js');
assert.match(ordinary, /const BC_PAGE_ID\s*=/, 'one document page identity is already supplied');
const field = ordinary.match(/&page=\$\{(BC_PAGE_ID)\}/)?.[0];
assert.ok(field, 'ordinary broadcaster uses the page identity field');
const clientMetadata = pip.match(/^\s*const ws = new WebSocket\([^\n]+\);$/m)?.[0] || '';
assert.ok(clientMetadata.includes(field), 'camera client carries the identical document identity field');
const scripts = JSON.parse(read('public/features.json')).features.broadcast.js;
assert.ok(scripts.indexOf('/js/broadcast.js') >= 0 && scripts.indexOf('/js/broadcast-cam-pip.js') === scripts.indexOf('/js/broadcast.js') + 1,
    'camera client loads after the document identity is defined');
console.log('camera-pip-shares-page-id: client source metadata agrees');
