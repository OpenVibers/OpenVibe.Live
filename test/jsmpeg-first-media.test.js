'use strict';

const assert = require('node:assert/strict');
const { createJsmpegMediaProbe } = require('../server/streaming/jsmpeg-media-payload');
const { fixture, TS_SIZE, ts, pes, splitPES } = require('./helpers/jsmpeg-first-media-fixtures');

const garbage = Buffer.alloc(4096, 1);
const starts = ts(0, Buffer.from([0, 0, 1, 0xe0])); // PSI is not a PES even if its bytes look similar.
const padding = ts(0x1fff, fixture('video').subarray(0, 100));
const adaptation = ts(256, Buffer.alloc(0), { adaptationOnly: true });
const sequence = ts(256, pes(0xe0, Buffer.from('000001b302002013ffffe018000001b800080000', 'hex')));
const pictureWithoutSlice = ts(256, pes(0xe0, Buffer.from('00000100000ffff8000001b7', 'hex')));
const paddedSlice = ts(256, pes(0xe0, Buffer.from('00000100000ffff800000101080000', 'hex')));
const mp2HeaderOnly = ts(256, pes(0xc0, Buffer.from('fffd60c4', 'hex')));
for (const [tag, bytes] of Object.entries({ garbage, starts, padding, adaptation, sequence, pictureWithoutSlice, paddedSlice, mp2HeaderOnly })) {
    assert.equal(createJsmpegMediaProbe()(bytes), false, `${tag} alone must not count`);
}
const onlyTransport = createJsmpegMediaProbe();
assert.equal(onlyTransport(Buffer.concat([garbage, starts, padding, adaptation])), false, 'staggered transport headers do not count');

for (const kind of ['video', 'audio', 'mixed']) {
    const data = fixture(kind);
    assert.equal(createJsmpegMediaProbe()(data), true, `actual FFmpeg ${kind} counts`);
    const fragmented = createJsmpegMediaProbe();
    assert.equal(fragmented(garbage), false);
    const saw = [];
    for (let i = 0; i < data.length; i += 17) if (fragmented(data.subarray(i, i + 17))) saw.push(i);
    assert.ok(saw.length, `actual FFmpeg ${kind} survives an arbitrarily split HTTP body`);
}

for (const kind of ['video', 'audio']) {
    const parts = splitPES(kind);
    const probe = createJsmpegMediaProbe();
    assert.equal(probe(parts[0]), false, 'partial PES header is not evidence');
    assert.equal(probe(parts[0]), false, 'a duplicate packet cannot complete a partial header/frame');
    assert.ok(parts.slice(1).some((p) => probe(p)), `genuine ${kind} survives split PES header and payload`);
    const gap = createJsmpegMediaProbe();
    assert.equal(gap(parts[0]), false);
    assert.ok(parts.slice(2).every((p) => !gap(p)), 'a continuity gap cannot reconstruct a missing PES');
}

assert.equal(createJsmpegMediaProbe()(fixture('audio').subarray(0, 4 * TS_SIZE)), false, 'truncated MP2 frame is not evidence');
assert.equal(createJsmpegMediaProbe()(fixture('video').subarray(0, fixture('video').length - 1)), false, 'incomplete transport packet is not evidence');
console.log('jsmpeg-first-media: real FFmpeg picture, audio, mixed and split TS/PES; headers, padding and truncation ignored');
