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
        Audio: function () { assert.fail('device fallback never creates an audio download'); } };
    vm.createContext(ctx);
    vm.runInContext('let _ttsAudioQueue = []; let _ttsAudioPlaying = false;\n' + functions, ctx);
    const msg = { type: 'tts-audio', engine: 'browser', code: 'ai.allowance_spent', notice: true, retryAt: '2026-12-27T00:00:00Z', username: 'ann' };
    ctx.playTTSAudio({ ...msg, message: 'First line' });
    ctx.playTTSAudio({ ...msg, message: 'Next line' });
    assert.deepEqual(spoken, ['First line'], 'one device utterance at a time');
    finish('done'); await new Promise(setImmediate);
    assert.deepEqual(spoken, ['First line', 'Next line']);
    assert.equal(notices.length, 1, 'one quiet allowance notice across queued lines');
    finish('done'); await new Promise(setImmediate);
    ctx.playTTSAudio({ ...msg, message: '.skip this line' });
    assert.equal(spoken.length, 2, 'the existing skip-prefix still works');
    console.log('exhausted speech lines use the device queue with one notice and no audio download');
})().catch((err) => { console.error(err); process.exitCode = 1; });
