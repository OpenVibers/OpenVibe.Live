'use strict';
/**
 * The codec graph (plan-streaming-core-1218.md, module 4): the cheapest path from a part to each output.
 *   node test/streaming-graph.test.js
 */
const assert = require('node:assert/strict');
const { plan, pathFor, PATHS } = require('../server/streaming/graph');

// A browser on Live: H.264 and Opus, repacketed by the SFU.
const webrtcPart = { kind: 'webrtc', container: 'rtp', tracks: [{ type: 'video', codec: 'h264' }, { type: 'audio', codec: 'opus' }] };
// The same part on a phone over WHIP.
const whipPart = { kind: 'whip', container: 'rtp', tracks: [{ type: 'video', codec: 'h264' }, { type: 'audio', codec: 'opus' }] };
// A part recorded to a file and played back from it.
const filePart = { kind: 'rtmp', container: 'mp4', tracks: [{ type: 'video', codec: 'h264' }, { type: 'audio', codec: 'aac' }] };

// The codec fits: the picture goes out as it came in.
const [webrtc] = plan(webrtcPart, [{ tech: 'webrtc', container: 'rtp', codecs: ['h264', 'opus'] }], { transcode: { allowed: true } });
assert.equal(webrtc.path, 'passthrough', 'the codec fits');
assert.equal(webrtc.reason, 'the codec fits');
assert.deepEqual(webrtc.missing, [], 'nothing is missing');

// A restream target wants AAC: the sound is transcoded, the picture is not.
const [restream] = plan(webrtcPart, [{ tech: 'rtmp', container: 'flv', codecs: ['h264', 'aac'] }], { transcode: { allowed: true } });
assert.equal(restream.path, 'transcode', 'the sound does not fit');
assert.deepEqual(restream.missing, ['aac'], 'the missing codec is named');

// And a server that may not transcode says so instead of pretending.
const [refused] = plan(webrtcPart, [{ tech: 'rtmp', container: 'flv', codecs: ['h264', 'aac'] }], { transcode: { allowed: false } });
assert.equal(refused.path, null, 'no transcode, no path');
assert.match(refused.reason, /may not transcode/, 'the reason says why');

// A server that may only make some codecs refuses the others.
const [narrow] = plan(webrtcPart, [{ tech: 'rtmp', container: 'flv', codecs: ['h264', 'aac'] }], { transcode: { allowed: true, targets: ['h264'] } });
assert.equal(narrow.path, null, 'aac is not a target, so the output is refused');

// Only the container differs: the file is repacked, never re-encoded.
const [hls] = plan(filePart, [{ tech: 'hls', container: 'mpegts', codecs: ['h264', 'aac'] }], { transcode: { allowed: true } });
assert.equal(hls.path, 'remux', 'only the container differs');
assert.equal(hls.reason, 'only the container differs');

// The same container: nothing to do.
const [same] = plan(filePart, [{ tech: 'mp4', container: 'mp4', codecs: ['h264', 'aac'] }], { transcode: { allowed: true } });
assert.equal(same.path, 'passthrough', 'the same container needs no work');

// The oldest players: a canvas wants MPEG-1, and only a server that may make it can serve them.
const [canvas] = plan(filePart, [{ tech: 'jsmpeg', container: 'mpegts', codecs: ['mpeg1'] }], { transcode: { allowed: true, targets: ['mpeg1'] } });
assert.equal(canvas.path, 'transcode', 'the codec does not fit');
const [noCanvas] = plan(filePart, [{ tech: 'jsmpeg', container: 'mpegts', codecs: ['mpeg1'] }], { transcode: { allowed: true, targets: ['h264'] } });
assert.equal(noCanvas.path, null, 'a server that may not make MPEG-1 refuses the canvas');

// A part that carries nothing, and an output that asks for nothing, are both refused.
const [emptyPart] = plan({ kind: 'webrtc', tracks: [] }, [{ tech: 'webrtc', container: 'rtp', codecs: ['h264'] }], { transcode: { allowed: true } });
assert.equal(emptyPart.path, null, 'a part with no codec');
assert.match(emptyPart.reason, /carries no codec/, 'the reason says why');
const [emptyOutput] = plan(webrtcPart, [{ tech: 'webrtc', container: 'rtp', codecs: [] }], { transcode: { allowed: true } });
assert.equal(emptyOutput.path, null, 'an output that asks for no codec');

// Every output keeps its place, and every path is one the contract knows.
const graph = plan(whipPart, [
    { tech: 'webrtc', container: 'rtp', codecs: ['h264', 'opus'] },
    { tech: 'rtmp', container: 'flv', codecs: ['h264', 'aac'] },
    { tech: 'webrtc', container: 'rtp', codecs: ['vp9'] },
], { transcode: { allowed: true } });
assert.equal(graph.length, 3, 'every output is planned');
assert.deepEqual(graph.map((o) => o.tech), ['webrtc', 'rtmp', 'webrtc'], 'the outputs keep their order');
assert.deepEqual(graph.map((o) => o.path), ['passthrough', 'transcode', 'transcode'], 'each output gets its own path');
assert.ok(graph.every((o) => o.path === null || PATHS.includes(o.path)), 'a path is one the contract knows');

// One output on its own.
assert.equal(pathFor(filePart, { tech: 'hls', container: 'mpegts', codecs: ['h264'] }).path, 'remux', 'pathFor answers for one output');
assert.equal(plan(webrtcPart, null).length, 0, 'no outputs, no plan');

// H.265 is H.265 under two spellings, and PCM is the family of the two laws of it.
const hevcPart = { kind: 'rtmp', container: 'mp4', tracks: [{ type: 'video', codec: 'hevc' }] };
const [hevc] = plan(hevcPart, [{ tech: 'hls', container: 'mp4', codecs: ['h265'] }], { transcode: { allowed: true } });
assert.equal(hevc.path, 'passthrough', 'H.265 matches H.265');
const pcmPart = { kind: 'rtmp', container: 'mp4', tracks: [{ type: 'audio', codec: 'pcmu' }] };
const [pcm] = plan(pcmPart, [{ tech: 'hls', container: 'mp4', codecs: ['pcm'] }], { transcode: { allowed: true } });
assert.equal(pcm.path, 'passthrough', 'PCM matches PCM');

// The two laws of PCM are two wire formats: a u-law part does not feed an A-law output as it is.
const pcmaOutput = { tech: 'rtmp', container: 'rtp', codecs: ['pcma'] };
const [lawOverRtp] = plan({ kind: 'webrtc', container: 'rtp', tracks: [{ type: 'audio', codec: 'pcmu' }] }, [pcmaOutput], { transcode: { allowed: true } });
assert.equal(lawOverRtp.path, 'transcode', 'u-law over RTP is not an A-law output');
assert.deepEqual(lawOverRtp.missing, ['pcma'], 'the law that does not fit is named');
const [lawRefused] = plan(pcmPart, [pcmaOutput], { transcode: { allowed: false } });
assert.equal(lawRefused.path, null, 'a server that may not transcode refuses the other law');
const [sameLaw] = plan(pcmPart, [{ tech: 'hls', container: 'mp4', codecs: ['pcmu'] }], { transcode: { allowed: true } });
assert.equal(sameLaw.path, 'passthrough', 'u-law matches u-law');
// A part that names the plain 'pcm' does not promise a law, so a named law has to be made.
const [plainPart] = plan({ kind: 'rtmp', container: 'mp4', tracks: [{ type: 'audio', codec: 'pcm' }] }, [pcmaOutput], { transcode: { allowed: true, targets: ['pcma'] } });
assert.equal(plainPart.path, 'transcode', 'the law of a plain PCM part is not known');
assert.deepEqual(plainPart.missing, ['pcma'], 'the law that does not fit is named');

// A track that says one kind and carries another is not a track of that kind.
const lying = { kind: 'rtmp', container: 'mp4', tracks: [{ type: 'audio', codec: 'h264' }] };
const [noPicture] = plan(lying, [{ tech: 'hls', container: 'fmp4', codecs: ['h264'] }], { transcode: { allowed: true } });
assert.equal(noPicture.path, null, 'a track that lies about its kind is not carried');
assert.match(noPicture.reason, /carries no codec/, 'the reason says why');

// A codec of a kind the part has no track for cannot be made.
const soundOnly = { kind: 'rtmp', container: 'mp4', tracks: [{ type: 'audio', codec: 'opus' }] };
const [noVideo] = plan(soundOnly, [{ tech: 'hls', container: 'fmp4', codecs: ['h264'] }], { transcode: { allowed: true, targets: ['h264'] } });
assert.equal(noVideo.path, null, 'a part with no picture cannot give a picture');
assert.match(noVideo.reason, /no video track/, 'the reason says why');

// An output that names a container nobody knows is refused.
const [unknownContainer] = plan(filePart, [{ tech: 'hls', container: 'xyz', codecs: ['h264', 'aac'] }], { transcode: { allowed: true } });
assert.equal(unknownContainer.path, null, 'an unknown container is refused');
assert.match(unknownContainer.reason, /unknown container/, 'the reason says why');

// MPEG-2/MP2 in a TS cannot be carried in an FLV; an FLV with H.264/AAC can be carried in an fMP4.
const tsPart = { kind: 'rtmp', container: 'mpegts', tracks: [{ type: 'video', codec: 'mpeg2' }, { type: 'audio', codec: 'mp2' }] };
const [tsToFlv] = plan(tsPart, [{ tech: 'rtmp', container: 'flv', codecs: ['mpeg2', 'mp2'] }], { transcode: { allowed: true } });
assert.equal(tsToFlv.path, null, 'the TS to FLV remux does not hold, and an FLV holds neither MPEG-2 nor MP2');
assert.match(tsToFlv.reason, /cannot carry mpeg2, mp2/, 'the reason says why');
const flvPart = { kind: 'rtmp', container: 'flv', tracks: [{ type: 'video', codec: 'h264' }, { type: 'audio', codec: 'aac' }] };
const [flvToFmp4] = plan(flvPart, [{ tech: 'hls', container: 'fmp4', codecs: ['h264', 'aac'] }], { transcode: { allowed: true } });
assert.equal(flvToFmp4.path, 'remux', 'the FLV to fMP4 copy holds');
// A TS with H.264/AAC can still be carried in an FLV: the pair is a remux when the codecs fit the target.
const h264Ts = { kind: 'rtmp', container: 'mpegts', tracks: [{ type: 'video', codec: 'h264' }, { type: 'audio', codec: 'aac' }] };
const [h264TsToFlv] = plan(h264Ts, [{ tech: 'rtmp', container: 'flv', codecs: ['h264', 'aac'] }], { transcode: { allowed: true } });
assert.equal(h264TsToFlv.path, 'remux', 'the TS to FLV repack holds when the codecs fit');
// A codec the target cannot carry is not a repack either.
const [vp9ToFlv] = plan({ kind: 'rtmp', container: 'mpegts', tracks: [{ type: 'video', codec: 'vp9' }] }, [{ tech: 'rtmp', container: 'flv', codecs: ['vp9'] }], { transcode: { allowed: true } });
assert.equal(vp9ToFlv.path, null, 'a codec the target cannot carry is not a repack');
assert.match(vp9ToFlv.reason, /cannot carry vp9/, 'the reason says why');
// The container the part itself names has to hold what the part carries.
const [flvVp8] = plan({ kind: 'rtmp', container: 'flv', tracks: [{ type: 'video', codec: 'vp8' }] }, [{ tech: 'rtmp', container: 'flv', codecs: ['vp8'] }], { transcode: { allowed: true } });
assert.equal(flvVp8.path, null, 'an FLV does not carry VP8');
assert.match(flvVp8.reason, /cannot carry vp8/, 'the reason says why');
// A container that cannot hold the codec the output asks for is not a path, even when the server may make it.
const [vp8InFmp4] = plan({ kind: 'rtmp', container: 'fmp4', tracks: [{ type: 'video', codec: 'h264' }] }, [{ tech: 'hls', container: 'fmp4', codecs: ['vp8'] }], { transcode: { allowed: true, targets: ['vp8'] } });
assert.equal(vp8InFmp4.path, null, 'an fMP4 cannot carry VP8');
assert.match(vp8InFmp4.reason, /cannot carry vp8/, 'the reason says why');

// The codec allowlist says nothing about containers: a container is checked on its own.
const [containerNarrow] = plan(filePart, [{ tech: 'rtmp', container: 'flv', codecs: ['h264', 'aac'] }], { transcode: { allowed: true, targets: ['h264'] } });
assert.equal(containerNarrow.path, 'transcode', 'the codec allowlist does not refuse a container');
const [containerRefused] = plan(filePart, [{ tech: 'rtmp', container: 'flv', codecs: ['h264', 'aac'] }], { transcode: { allowed: true, containers: ['fmp4'] } });
assert.equal(containerRefused.path, null, 'a server that may not make the container refuses it');
assert.match(containerRefused.reason, /may not make it/, 'the reason says why');

// The container allowlist holds in the codec path too: a codec that may be made is not a promise to make it in a
// container this server may not make.
const [forbiddenContainer] = plan(webrtcPart, [{ tech: 'rtmp', container: 'flv', codecs: ['h264', 'aac'] }], { transcode: { allowed: true, targets: ['aac'], containers: ['fmp4'] } });
assert.equal(forbiddenContainer.path, null, 'a server that may not make the container refuses it');
assert.match(forbiddenContainer.reason, /may not make the flv container/, 'the reason says why');
// The same output is served when the server may make the container.
const [allowedContainer] = plan(webrtcPart, [{ tech: 'rtmp', container: 'flv', codecs: ['h264', 'aac'] }], { transcode: { allowed: true, targets: ['aac'], containers: ['flv'] } });
assert.equal(allowedContainer.path, 'transcode', 'a server that may make the container serves it');

// The 65th output is refused, not dropped.
const many = Array.from({ length: 65 }, () => ({ tech: 'webrtc', container: 'rtp', codecs: ['h264', 'opus'] }));
const capped = plan(webrtcPart, many, { transcode: { allowed: true } });
assert.equal(capped.length, 65, 'every output is answered for');
assert.equal(capped[64].path, null, 'the 65th output is refused');
assert.match(capped[64].reason, /at most 64 outputs/, 'the reason says why');

// A huge list is bounded too: the plan does not grow with the list it was given.
const huge = Array.from({ length: 5000 }, () => ({ tech: 'webrtc', container: 'rtp', codecs: ['h264', 'opus'] }));
const bounded = plan(webrtcPart, huge, { transcode: { allowed: true } });
assert.ok(bounded.length <= 64 + 9, 'the plan does not grow with the list');
assert.equal(bounded.filter((o) => /at most 64 outputs$/.test(o.reason)).length, 8, 'only a few refusals are named');
assert.match(bounded[bounded.length - 1].reason, /4928 more were not planned/, 'and the rest are counted');

// The lists inside one output and inside one part are bounded too.
const [tooManyCodecs] = plan(filePart, [{ tech: 'hls', container: 'mp4', codecs: Array.from({ length: 17 }, () => 'h264') }], { transcode: { allowed: true } });
assert.equal(tooManyCodecs.path, null, 'an output that names too many codecs is refused');
assert.match(tooManyCodecs.reason, /more than 16 codecs/, 'the reason says why');
const [tooManyTracks] = plan({ kind: 'rtmp', container: 'mp4', tracks: Array.from({ length: 65 }, () => ({ type: 'video', codec: 'h264' })) }, [{ tech: 'hls', container: 'mp4', codecs: ['h264'] }], { transcode: { allowed: true } });
assert.equal(tooManyTracks.path, null, 'a part that names too many tracks is refused');
assert.match(tooManyTracks.reason, /more than 64 tracks/, 'the reason says why');

console.log('streaming graph: all checks passed');
