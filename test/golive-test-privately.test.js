'use strict';

/**
 * Test privately (golive-setup redesign, part 3): ten seconds of the preview, recorded in the browser and played back in
 * the card. Nothing leaves the device: the test code calls no API and no fetch, the recording is an object URL revoked on
 * Done, and going live (or the preview letting go of the camera) ends a test that is running.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ws = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
const start = ws.indexOf('/* ── Test privately');
const block = ws.slice(start, ws.indexOf('\n/* ── Tab switching', start));
assert.ok(start > 0 && block.length > 500, 'the Test privately block');

assert.ok(!/\bapi\(|fetch\(|XMLHttpRequest|sendBeacon|WebSocket/.test(block), 'nothing is sent anywhere');
assert.ok(block.includes('new MediaRecorder(stream'), 'it records the preview the card already holds (no second camera)');
assert.ok(/_glT\.left = _GL_TEST_SECONDS;/.test(block) && /const _GL_TEST_SECONDS = 30;/.test(ws), 'thirty seconds (12-11, the owner: "give them like 30")');
assert.ok(block.includes('URL.revokeObjectURL(_glT.url)'), 'Done frees the recording');
assert.ok(block.includes("rec.onstop = null"), 'a discarded test is never played back');

const golive = ws.slice(ws.indexOf('async function goLiveFromWorkspace('), ws.indexOf('function updateWorkspaceLiveStatus('));
assert.ok(golive.indexOf('_glTestStop(true);') > 0 && golive.indexOf('_glTestStop(true);') < golive.indexOf('_glPreviewStop();'), 'going live ends a running test first');
const stop = ws.slice(ws.indexOf('function _glPreviewStop() {'), ws.indexOf('\n}\n', ws.indexOf('function _glPreviewStop() {')));
assert.ok(stop.includes('if (_glT.rec) _glTestStop(true);'), 'the preview letting go ends a running test');

// The button: under Go live, not for a screen share (the browser picks the screen only when going live).
const panel = ws.slice(ws.indexOf('function _wsRenderPanel()'), ws.indexOf('\n}\n', ws.indexOf('function _wsRenderPanel()')));
assert.ok(/\$\{browserMode === 'screen' \? '' : `<button type="button" class="gl-test-btn" id="gl-test-btn" onclick="_glTestPrivately\(\)">/.test(panel), 'the button, except for a screen share');
assert.ok(panel.indexOf('id="gl-test-btn"') > panel.indexOf('id="bc-ws-golive-btn"'), 'under Go live');

// 12-08 walk: pressed before the camera was on, the test turns it on (the press is the person's own) and records once the
// preview holds it; never twice, and the label comes back when the camera cannot open.
assert.ok(/perm\.offsetParent !== null && typeof requestMediaPermissions === 'function' && !_glT\.pending/.test(block), 'it turns the camera on itself, once');
assert.ok(block.includes("_glTestLabel('Turning on the camera…')"), 'and says so');
assert.ok(/if \(_glT\.pending\) \{ _glT\.pending = false; _glTestLabel\('Test privately'\); \}/.test(block), 'a camera that never opens gives the button back');
const opened = ws.slice(ws.indexOf('_glPv.stream = stream;'), ws.indexOf('_glPv.stream = stream;') + 400);
assert.ok(opened.includes('if (_glT.pending) { _glT.pending = false; setTimeout(_glTestPrivately, 400); }'), 'the test starts when the preview has the camera');

console.log('golive-test-privately: all passed');
