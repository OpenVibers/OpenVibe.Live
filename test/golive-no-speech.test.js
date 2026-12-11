'use strict';
// 12-11 (@thedonald, Android 16, Vivo V2454DA): the browser has no speechSynthesis. Going live called
// speechSynthesis.getVoices() bare, threw "ReferenceError: speechSynthesis is not defined" before the camera started,
// and the stream was deleted a second later, seven times, with that error as the only message. Now the speech engine is
// optional, the panel setup cannot stop a go-live, and a failure is said in words a person can act on.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');

// No bare use of the global is left: every call goes through _bcSpeech().
const bare = src.split('\n').filter((l) => /(^|[^.\w])speechSynthesis\./.test(l));
assert.deepStrictEqual(bare, [], `speechSynthesis used without the guard:\n${bare.join('\n')}`);
assert.ok(/_bcOptional\(populateDeviceLists, populateTTSVoices, syncSettingsUI\)/.test(src), 'the panel setup is optional on the way live');
assert.ok(!/\bpopulateTTSVoices\(\); syncSettingsUI\(\);/.test(src), 'no go-live path calls them bare');

// The functions themselves, in a browser with no speech engine.
const pick = (name) => { const m = new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(src); assert.ok(m, name); return m[0]; };
const select = { innerHTML: 'x', disabled: false, value: '', appendChild() {} };
const toasts = [];
const sandbox = { window: {}, navigator: { mediaDevices: { getUserMedia() {} } }, document: { getElementById: () => select }, broadcastState: { settings: {} }, toast: (m) => toasts.push(m), console };
vm.createContext(sandbox);
vm.runInContext(['_bcSpeech', 'populateTTSVoices', '_bcOptional', '_goLiveErrorWords'].map(pick).join('\n') + '\nthis.populateTTSVoices = populateTTSVoices; this._bcOptional = _bcOptional; this._goLiveErrorWords = _goLiveErrorWords;', sandbox);
assert.doesNotThrow(() => sandbox.populateTTSVoices(), 'no speech engine: no throw');
assert.ok(select.disabled && /Not available/.test(select.innerHTML), 'the voice picker says so');
let ran = 0;
sandbox._bcOptional(() => { throw new Error('boom'); }, () => { ran += 1; });
assert.strictEqual(ran, 1, 'one failing panel does not stop the next');
assert.match(sandbox._goLiveErrorWords({ name: 'ReferenceError', message: 'speechSynthesis is not defined' }), /problem on our page/);
assert.match(sandbox._goLiveErrorWords({ name: 'NotAllowedError', message: 'Permission denied' }), /blocked the camera/);
assert.match(sandbox._goLiveErrorWords({ name: 'NotReadableError', message: 'Could not start video source' }), /Another app/);
console.log('golive-no-speech: a browser without speech goes live; failures read as words a person can act on');
