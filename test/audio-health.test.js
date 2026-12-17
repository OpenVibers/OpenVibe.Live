'use strict';
/**
 * Is a stream's sound reaching OpenVibe? (12-11: AlaBen's WHIP stream ran 22 minutes in digital silence and nobody was
 * told.) The peak of a spooled WAV segment, silence for a minute tells the streamer once, sound coming back resets it,
 * and the state the player's Stream stats show.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// Its "told already" memory lives in DATA_DIR: a fresh one for this test.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-audio-health-data-'));
const health = require('../server/streaming/audio-health');

function wav(samples) {
    const data = Buffer.alloc(samples.length * 2);
    samples.forEach((v, i) => data.writeInt16LE(v, i * 2));
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
    h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24);
    h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
    h.write('data', 36); h.writeUInt32LE(data.length, 40);
    const f = path.join(os.tmpdir(), `ov-audio-health-${process.pid}-${Math.random().toString(36).slice(2)}.wav`);
    fs.writeFileSync(f, Buffer.concat([h, data]));
    return f;
}

const silent = wav(new Array(1600).fill(0));
const loud = wav(Array.from({ length: 1600 }, (_, i) => Math.round(Math.sin(i / 5) * 16000)));
const hiss = wav(Array.from({ length: 1600 }, (_, i) => (i % 2 ? 3 : -3)));
const segments = (from, to, file, t0, stream, notify) => {
    let i = from;
    while (i <= to) { health.noteSegment(stream, { path: file, endedAtMs: t0 + i * 10000 }, { notify }); i++; }
};
try {
    assert.strictEqual(health.peakDbOfWav(silent), -96, 'digital silence');
    assert.ok(health.peakDbOfWav(loud) > -7, 'a loud tone');
    assert.ok(health.peakDbOfWav(hiss) < health.SILENT_DB, 'a few bits of noise is still silence');
    assert.strictEqual(health.peakDbOfWav(path.join(os.tmpdir(), 'nope.wav')), null);

    // A minute of silence tells the streamer once (OBS advice for an RTMP stream); never twice for the same silence.
    health._reset();
    const told = [];
    const notify = (p) => told.push(p);
    const stream = { id: 3291, user_id: 424, protocol: 'rtmp' };
    const t0 = Date.parse('2026-12-11T15:12:00Z');
    segments(0, 6, silent, t0, stream, notify);
    assert.strictEqual(told.length, 1, 'after a minute, once');
    assert.strictEqual(told[0].user_id, 424);
    assert.ok(/no sound/i.test(told[0].title) && /OBS/.test(told[0].message) && /on purpose/.test(told[0].message));
    segments(7, 12, silent, t0, stream, notify);
    assert.strictEqual(told.length, 1, 'never twice for the same silence');
    let st = health.stateOf(3291, t0 + 120000);
    assert.deepStrictEqual([st.state, st.silent_for_s], ['silent', 120]);
    // One blip of sound (12-17: a quiet room, a muted mic) does not re-arm it.
    health.noteSegment(stream, { path: loud, endedAtMs: t0 + 130000 }, { notify });
    st = health.stateOf(3291);
    assert.strictEqual(st.state, 'sound');
    assert.ok(st.last_sound_at);
    segments(14, 20, silent, t0, stream, notify);
    assert.strictEqual(told.length, 1, 'a blip of sound then silence again: not told again');
    // Real sound for a minute re-arms it, but the same streamer is told at most once in USER_COOLDOWN_MS.
    segments(21, 28, loud, t0, stream, notify);
    segments(29, 36, silent, t0, stream, notify);
    assert.strictEqual(told.length, 1, 'within the cooldown: not told again');
    // A restart (and a new stream part) remembers who was told.
    health._reset();
    segments(0, 7, silent, t0 + 600000, { id: 3292, user_id: 424, protocol: 'rtmp' }, notify);
    assert.strictEqual(told.length, 1, 'after a restart, still remembered');
    // After the cooldown, a new silence tells them again.
    segments(0, 7, silent, t0 + health.USER_COOLDOWN_MS + 60000, { id: 3293, user_id: 424, protocol: 'rtmp' }, notify);
    assert.strictEqual(told.length, 2, 'after the cooldown: told again');
    // The studio's mic switched off on purpose: never told.
    health.setMic(4001, 'off', 500);
    segments(0, 8, silent, t0, { id: 4001, user_id: 500, protocol: 'webrtc' }, notify);
    assert.strictEqual(told.length, 2, 'mic off on purpose: not told');
    // A browser stream with its mic on gets the studio's advice, not OBS's.
    health.setMic(4002, 'on', 501);
    segments(0, 7, silent, t0, { id: 4002, user_id: 501, protocol: 'webrtc' }, notify);
    assert.strictEqual(told.length, 3);
    assert.ok(/studio/.test(told[2].message) && !/OBS/.test(told[2].message), 'browser advice');
    assert.deepStrictEqual(health.stateOf(9999), { state: 'unknown' });
} finally {
    [silent, loud, hiss].forEach((f) => fs.rmSync(f, { force: true }));
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
}

// The route and the player read it; the timeline job measures before transcribing.
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
assert.ok(/router\.get\('\/:id\/health'/.test(read('server/streaming/routes.js')));
assert.ok(/audio-health'\)\.noteSegment\(stream, seg\)/.test(read('server/ai/timeline-job.js')));
assert.ok(/data-ch-action="stats"/.test(read('public/fragments/channel.html')), 'Stream stats in the ⋯ menu (the gauge steps aside on a phone)');
assert.ok(/\/health`/.test(read('public/js/stream-player.js')));
console.log('audio health: silence measured, the streamer told once, the state shown');
