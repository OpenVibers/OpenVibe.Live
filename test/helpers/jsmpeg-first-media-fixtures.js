'use strict';

// Checked-in, one-short-sample FFmpeg fixtures (no ffmpeg dependency in CI). See scripts/start-stream.sh;
// video: lavfi color=black:s=32x32:r=25, MPEG-1 -bf 0; audio: 440 Hz sine, mono MP2 96 kb/s 44.1 kHz.
// Each used -muxdelay 0.001 -flush_packets 1 -f mpegts. ffprobe decodes the requested tracks.
const encoded = require('../fixtures/jsmpeg-first-media.json');
const fixture = (kind) => Buffer.from(encoded[kind], 'base64');
const TS_SIZE = 188;
function ts(pid, payload, { first = true, cc = 0, adaptationOnly = false } = {}) {
    const p = Buffer.alloc(TS_SIZE, 0xff);
    p[0] = 0x47;
    p[1] = (first ? 0x40 : 0) | (pid >> 8);
    p[2] = pid & 0xff;
    if (adaptationOnly) {
        p[3] = 0x20 | cc;
        p[4] = TS_SIZE - 5;
        p[5] = 0;
    } else {
        p[3] = (payload.length < 184 ? 0x30 : 0x10) | cc;
        if (payload.length < 184) {
            p[4] = TS_SIZE - 5 - payload.length;
            if (p[4]) p[5] = 0;
        }
    }
    payload.copy(p, TS_SIZE - payload.length);
    return p;
}
function pes(type, body, flags = 0x80) {
    const header = Buffer.from([0, 0, 1, type, 0, 0, flags, 0, 0]);
    header.writeUInt16BE(3 + body.length, 4);
    return Buffer.concat([header, body]);
}
function splitPES(kind) {
    // Preserve the actual sender's payload and codec bytes; deliberately split the PES and TS headers.
    const data = fixture(kind);
    const type = kind === 'audio' ? 0xc0 : 0xe0;
    const bodies = [];
    let currentPid;
    for (let i = 0; i < data.length; i += TS_SIZE) {
        const p = data.subarray(i, i + TS_SIZE);
        const pid = ((p[1] & 31) << 8) | p[2];
        const mode = (p[3] >> 4) & 3;
        const off = mode === 3 ? p[4] + 5 : 4;
        const pl = p.subarray(off);
        if ((p[1] & 64) && pl[0] === 0 && pl[1] === 0 && pl[2] === 1 && pl[3] === type) currentPid = pid;
        if (pid === currentPid && (mode & 1)) bodies.push(pl);
    }
    const body = Buffer.concat(bodies);
    if (!body.length) throw Error('Fixture should include real PES');
    const packets = [ts(currentPid, body.subarray(0, 3))];
    for (let i = 3, cc = 1; i < body.length; i += 30, cc++) {
        packets.push(ts(currentPid, body.subarray(i, i + 30), { first: false, cc: cc & 15 }));
    }
    return packets;
}

module.exports = { fixture, TS_SIZE, ts, pes, splitPES };
