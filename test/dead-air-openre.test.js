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
const call = src.slice(src.indexOf("require('./streaming/dead-air').sweep("), src.indexOf("await endGoneStream(stream, 'dead_air');"));
assert.ok(call.length > 0, 'the heartbeat loop runs the dead-air sweep');
assert.ok(call.includes("held: (stream) => require('./openre/mirror').hasLiveSession(stream.id)"), 'what OpenRestream holds is asked of the mirror');
const sweep = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'dead-air.js'), 'utf8');
const loop = sweep.slice(sweep.indexOf('async function sweep('));
const skip = loop.indexOf('if (await held(stream)) continue;');
const measure = loop.indexOf('mediaMark(stream');
assert.ok(skip > 0 && measure > 0 && skip < measure, 'a stream OpenRestream holds is skipped before its bytes are measured');
console.log('dead air: streams OpenRestream holds are left to OpenRestream');
