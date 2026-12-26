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

// The button: under Go live, not for a screen share (the browser picks the screen only when going live). 12-15 (the owner:
// "The preview and test features suck … doesn't show you how the stream will look"): it is Preview now, the full-screen
// viewer page with a switch to the studio (golive-viewer-preview); the recorded test stays for the old entry.
const panel = ws.slice(ws.indexOf('function _wsRenderPanel()'), ws.indexOf('\n}\n', ws.indexOf('function _wsRenderPanel()')));
assert.ok(/\$\{browserMode === 'screen' \? '' : `<button type="button" class="gl-test-btn" id="gl-test-btn" onclick="_glPreviewOpen\(\)">/.test(panel), 'the button, except for a screen share');
assert.ok(panel.indexOf('id="gl-test-btn"') > panel.indexOf('id="bc-ws-golive-btn"'), 'under Go live');

// 12-08 walk: pressed before the camera was on, the test turns it on (the press is the person's own) and records once the
// preview holds it; never twice, and the label comes back when the camera cannot open.
assert.ok(/perm\.offsetParent !== null && typeof requestMediaPermissions === 'function' && !_glT\.pending/.test(block), 'it turns the camera on itself, once');
assert.ok(block.includes("_glTestLabel('Turning on the camera…')"), 'and says so');
assert.ok(/if \(_glT\.ask === ask && _glT\.pending\) \{ _glT\.pending = false; _glTestLabel\('Preview'\); \}/.test(block), 'a camera that never opens gives the button back (Preview since 12-15; at once when it failed, golive-turn-on-fails)');
const opened = ws.slice(ws.indexOf('_glPv.stream = stream;'), ws.indexOf('_glPv.stream = stream;') + 400);
assert.ok(opened.includes("if (_glT.pending) { const what = _glT.pending; _glT.pending = false; setTimeout(what === 'preview' ? _glPreviewOpen : _glTestPrivately, 400); }"), 'the Preview (or the old test) opens when the card has the camera');

console.log('golive-test-privately: all passed');

// 12-11, the owner: "other than just end test, you should be able to just start the official stream … on that page".
{
    const wsSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
    const studio = wsSrc.slice(wsSrc.indexOf('function _glTestStudio()'), wsSrc.indexOf('function _glTestGoLive()'));
    require('assert').ok(/class: 'bcs-test-go', onclick: \(\) => _glTestGoLive\(\)/.test(studio), 'the test has Go live now');
    const go = wsSrc.slice(wsSrc.indexOf('async function _glTestGoLive()'), wsSrc.indexOf('function _glTestStudioEnd('));
    require('assert').ok(/await goLiveFromWorkspace\(\);/.test(go), 'it goes live the way the card does');
    require('assert').ok(/classList\.contains\('bc-studio-on'\)/.test(go) && /_glTestStudioEnd\(\{ quiet: true \}\)/.test(go), 'the test gives way when the live studio is on, without the test toast');
    require('assert').ok(/if \(studioOn\(\) \|\| !started\) done\(\);/.test(go), 'nothing started: back to the card at once');
    require('assert').ok(/v\.poster = c\.toDataURL\('image\/jpeg', 0\.72\)/.test(go), 'the last frame stays while the camera changes hands');
    console.log('golive-test-privately: Go live now from the test');
}
