/**
 * Dead air never ends a stream OpenRestream holds (11-30: the owner's robot camera, mirrored from OpenRestream as a
 * 'webrtc' row since #1114, was ended as dead air twice: its media never reaches Live's SFU, so Live counted no bytes).
 * The maintenance loop asks the mirror before it measures; OpenRestream's own watchdog ends a publisher that goes silent.
 *
 *   node test/dead-air-openre.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
const loop = src.slice(src.indexOf('for (const stream of browserLive) {'), src.indexOf("await endGoneStream(stream, 'dead_air');"));
assert.ok(loop.length > 0, 'the dead-air loop exists');
const skip = loop.indexOf("require('./openre/mirror').hasLiveSession(stream.id)");
const measure = loop.indexOf('deadAir.observe(');
assert.ok(skip > 0 && measure > 0 && skip < measure, 'a stream OpenRestream holds is skipped before its bytes are measured');
console.log('dead air: streams OpenRestream holds are left to OpenRestream');
