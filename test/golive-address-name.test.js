'use strict';
// Your stream's address in the name's own capitals (12-15, the owner on "Live at OpenVibe.Live/@alex/irl": "use display
// name format"): "Alex" for alex; a display name that is more than the username's capitals stays out of the address.
//   node test/golive-address-name.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../public/js/broadcast-workspace.js'), 'utf8');
const start = src.indexOf('function _glAddressName(');
const end = src.indexOf('function _glCopyLink(', start);
assert.ok(start > 0 && end > start, 'the helper is there');
const ctx = {};
vm.runInNewContext(src.slice(start, end) + '\nthis.f = _glAddressName;', ctx);
assert.equal(ctx.f({ username: 'alex', display_name: 'Alex' }), 'Alex', 'the name as set');
assert.equal(ctx.f({ username: 'maticus', display_name: 'MaTiCuS' }), 'MaTiCuS');
assert.equal(ctx.f({ username: 'andreas_david', display_name: 'Andreas David' }), 'andreas_david', 'a name that cannot be an address');
assert.equal(ctx.f({ username: 'ann' }), 'ann', 'no display name');
// Both places that write the address use it.
assert.equal((src.match(/channelPath\(_glAddressName\(currentUser\)/g) || []).length, 1, 'the page as drawn');
assert.ok(/currentUser\.username\) \? _glAddressName\(currentUser\) : ''/.test(src), 'and when the slug changes');
console.log('golive-address-name: OpenVibe.Live/@Alex/irl, the name as set');
