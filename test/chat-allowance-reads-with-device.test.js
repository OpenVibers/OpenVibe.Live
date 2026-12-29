'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../public/js/chat.js'), 'utf8');
const functions = source.slice(source.indexOf('function playTTSAudio(msg)'), source.indexOf('/** Cancel all TTS'));
(async () => {
    const spoken = [], notices = [], storage = new Map();
    let finish;
    const speech = { available: true, speak: (text) => { spoken.push(text); return new Promise((r) => { finish = r; }); } };
    const ctx = { console, Promise, setTimeout, clearTimeout, sessionStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) },
        window: { speechSynthesis: {}, OVCompat: { speech } }, document: { addEventListener() {}, removeEventListener() {} },
        chatSettings: { ttsVolume: 80 }, OpenVibeChat: { ttsReplaceLinks: (text) => text }, _spoilFree: (text) => text,
        _ttsMaxLen: () => 200, _ttsRecentlyPlayed: () => false, addSystemMessage: (text) => notices.push(text),
        ovDateText: (d, _l, o) => d.toLocaleString('en-US', { ...o, timeZone: 'UTC' }),
        Audio: function () { assert.fail('device fallback never creates an audio download'); } };
    vm.createContext(ctx);
    vm.runInContext('let _ttsAudioQueue = []; let _ttsAudioPlaying = false;\n' + functions, ctx);
    const soon = new Date(Date.now() + 3600000);
    const msg = { type: 'tts-audio', engine: 'browser', code: 'ai.allowance_spent', notice: true, retryAt: soon.toISOString(), username: 'ann' };
    ctx.playTTSAudio({ ...msg, message: 'First line' });
    ctx.playTTSAudio({ ...msg, message: 'Next line' });
    assert.deepEqual(spoken, ['First line'], 'one device utterance at a time');
    finish('done'); await new Promise(setImmediate);
    assert.deepEqual(spoken, ['First line', 'Next line']);
    assert.equal(notices.length, 1, 'one quiet allowance notice across queued lines');
    const clock = soon.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
    assert.equal(notices[0], `Using this device’s voice until ${clock}: the free cloud voices for today are used up.`, 'and it says until when');
    finish('done'); await new Promise(setImmediate);
    // What OpenVibe spends on cloud voices is used: one notice for everybody's lines, with the day when it is far off.
    const cap = { ...msg, code: 'ai.speech_cap_reached', retryAt: new Date(Date.now() + 5 * 86400000).toISOString() };
    ctx.playTTSAudio({ ...cap, username: 'ben', message: 'Third line' }); finish('done'); await new Promise(setImmediate);
    ctx.playTTSAudio({ ...cap, username: 'cat', message: 'Fourth line' }); finish('done'); await new Promise(setImmediate);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /^Using this device’s voice until [A-Z][a-z]+ \d+: the free cloud voices for this month are used up\.$/);
    spoken.length = 2;
    ctx.playTTSAudio({ ...msg, message: '.skip this line' });
    assert.equal(spoken.length, 2, 'the existing skip-prefix still works');
    console.log('exhausted speech lines use the device queue with one notice and no audio download');
})().catch((err) => { console.error(err); process.exitCode = 1; });
