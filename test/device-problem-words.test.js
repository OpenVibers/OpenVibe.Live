'use strict';
// A camera, screen or microphone that fails while live is said in the shared plain words (OVCapture.explain, the Go
// live help's), never the browser's "NotReadableError: Could not start video source" (the owner, 12-18: errors "better
// and cleaner and smooth and seamless"). Runs broadcast.js's _deviceProblemWords against the real openvibe-shared
// ov-capture.js, and checks the four old raw toasts are gone.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
for (const raw of ["toast('Could not switch camera: ' +", "toast('Failed to switch: ' +", "toast('Failed to toggle camera overlay: ' +", "toast('Could not access microphone: ' +"]) {
    assert.ok(!src.includes(raw), `no raw toast left: ${raw}`);
}
assert.strictEqual((src.match(/toast\(_deviceProblemWords\(/g) || []).length, 4, 'the four device toasts use the plain words');
// A microphone error re-thrown inside startMediaCapture keeps the browser's name, so the words can say why.
assert.strictEqual((src.match(/Could not access microphone: ' \+ (soft)?[eE]rr(\.message)?\), \{ name: (soft)?[eE]rr\.name/g) || []).length, 2, 'the re-thrown microphone errors keep their name');
const start = src.indexOf('function _deviceProblemWords(err, mode)');
const fn = src.slice(start, src.indexOf('\n}\n', start) + 3);

function wordsWith(ua, withCapture = true) {
    const win = { navigator: { userAgent: ua, maxTouchPoints: 0, mediaDevices: {} }, DOMException: class extends Error { constructor(m, n) { super(m); this.name = n; } } };
    win.window = win;
    const ctx = vm.createContext({ window: win, navigator: win.navigator, console: { warn() {}, log() {} }, setTimeout, clearTimeout });
    if (withCapture) vm.runInContext(fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-capture.js'), 'utf8'), ctx);
    if (withCapture && !win.OVCapture && ctx.OVCapture) win.OVCapture = ctx.OVCapture;
    vm.runInContext(`var OVCapture = window.OVCapture; ${fn}; this.words = _deviceProblemWords;`, ctx);
    return ctx.words;
}
const chrome = wordsWith('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36');
const err = (name) => Object.assign(new Error(name === 'NotReadableError' ? 'Could not start video source' : 'Permission denied'), { name });

const busy = chrome(err('NotReadableError'), 'camera_only');
assert.ok(/^Another app is using your camera\. Close apps that use the camera/.test(busy), busy);
const mic = chrome(err('NotAllowedError'), 'mic_only');
assert.ok(/^Your browser said no to the microphone\. /.test(mic), mic);
const screen = chrome(err('NotAllowedError'), 'screen');
assert.ok(/^Screen sharing was stopped\. /.test(screen), screen);
for (const w of [busy, mic, screen]) assert.ok(!/NotReadableError|NotAllowedError|Could not start video source|Permission denied/.test(w), `no browser error text: ${w}`);

// Without the shared core (an old page cache), still plain words.
const bare = wordsWith('x', false);
assert.strictEqual(bare(err('NotReadableError'), 'camera_only'), 'Your camera did not start. Try again.');
assert.strictEqual(bare(null, 'mic_only'), 'Your microphone did not start. Press it again to retry.');
console.log('device-problem-words: camera busy, mic refused and screen stopped in the shared plain words; no raw browser errors left');
