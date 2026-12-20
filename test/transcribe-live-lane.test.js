'use strict';
// 12-19 (the owner's AI viewers fell minutes behind a rival chat bot: the live transcriber ran 60-190 s behind and dropped
// audio with two streams live; one 10 s segment took 13 s to decode at nice 15 on the loaded host): live segments decode
// at normal priority, backfill stays niced, and two live streams decode side by side instead of queueing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-lane-'));
const bin = path.join(dir, 'parakeet-cli'); fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
const model = path.join(dir, 'model.bin'); fs.writeFileSync(model, 'x');
// a real 3 s, 16 kHz mono 16-bit tone (a 4-byte stub reads as silence and never reaches the decoder)
function toneWav(seconds = 3, rate = 16000) {
    const n = seconds * rate, data = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(12000 * Math.sin(2 * Math.PI * 220 * i / rate) * (0.6 + 0.4 * Math.sin(i / 900))), i * 2);
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
    return Buffer.concat([h, data]);
}
const wav = path.join(dir, 'seg.wav'); fs.writeFileSync(wav, toneWav());
process.env.PARAKEET_BIN = bin;
process.env.PARAKEET_MODEL = model;
delete process.env.ASR_ENGINE;

const cp = require('child_process');
const calls = [];
let open = 0, maxOpen = 0;
cp.spawn = (cmd, args) => {
    calls.push([cmd, ...args]);
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    open++; maxOpen = Math.max(maxOpen, open);
    setTimeout(() => { open--; proc.emit('close', 0); }, 40);
    return proc;
};

const t = require('../server/ai/transcribe');

(async () => {
    await Promise.all([t.transcribeWavDetailed(wav, { live: true, language: 'en' }), t.transcribeWavDetailed(wav, { live: true, language: 'en' })]);
    const live = calls.filter((c) => c[0] === 'nice' && c.includes(bin));
    assert.ok(live.length >= 2, `two live decodes ran (${JSON.stringify(calls)})`);
    for (const c of live) assert.deepStrictEqual(c.slice(1, 3), ['-n', '0'], 'a live segment decodes at normal priority');
    assert.ok(maxOpen >= 2, 'two live streams decode side by side, not one after the other');

    calls.length = 0;
    await t.transcribeWavDetailed(wav, { live: false, language: 'en' });
    const batch = calls.find((c) => c[0] === 'nice' && c.includes(bin));
    assert.ok(batch, 'the backfill decode ran');
    assert.deepStrictEqual(batch.slice(1, 3), ['-n', '15'], 'backfill stays niced');
    console.log('transcribe-live-lane: live decodes at nice 0, side by side; backfill at nice 15');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
