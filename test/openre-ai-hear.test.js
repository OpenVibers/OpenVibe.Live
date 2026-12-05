'use strict';
// A stream OpenRestream ingests is heard through OpenRestream (12-05: 0 of 51 robot streams in a week had a transcript,
// so no AI moments and no Rundown, because Live's AI listener only tapped its own SFU). WebRTC: an audio tap on
// OpenRestream (POST /api/v1/sessions/:id/taps) to a port here, closed with its capture; RTMP: OpenRestream's loopback
// HTTP-FLV. A stream OpenRestream does not hold is left to Live's own paths; one it holds but cannot give yet gets nothing.
const assert = require('assert');
const fs = require('fs');

process.env.NODE_ENV = 'test';
console.warn = () => {};

(async () => {
    const mirror = require('../server/openre/mirror');
    const sessions = { 3222: { session_id: 'ses_01M8ZCJ918RTAZ34J82JTNE1EJ', state: 'live' }, 3300: { session_id: 'ses_01M8ZCJ918RTAZ34J82JTNE1EK', state: 'live' }, 3301: { session_id: 'ses_01M8ZCJ918RTAZ34J82JTNE1EM', state: 'ended' } };
    mirror.sessionForStream = async (id) => sessions[id] || null;
    const client = require('../server/openre/openre-client');
    client.enabled = () => true;
    const calls = [];
    let refuse = false;
    client.request = async (method, path, opts = {}) => {
        calls.push([method, path, opts.body || null]);
        if (method === 'POST' && refuse) { const e = new Error('nothing to tap yet'); e.status = 409; throw e; }
        return method === 'POST' ? { tap: { id: 'abcdef0123456789', sdp: `v=0\r\nm=audio ${opts.body.audio_port} RTP/AVP 100\r\na=rtpmap:100 opus/48000/2\r\n` } } : null;
    };
    client.playback = async () => ({ flv: { internal_url: 'http://127.0.0.1:19371/live/ses_01M8ZCJ918RTAZ34J82JTNE1EK.flv' } });
    const ports = require('../server/streaming/rtp-ports');
    ports.allocateRtpPair = async () => ({ rtpPort: 26310, rtcpPort: 26311 });

    const audio = require('../server/ai/stream-audio');

    // A robot's WebRTC stream: an audio-only tap, its SDP fed to ffmpeg, closed with the capture.
    const src = await audio._prepareOpenreSource({ id: 3222, protocol: 'webrtc' });
    assert.ok(src && src.inputArgs, 'an input for ffmpeg');
    assert.deepStrictEqual(calls[0], ['POST', '/api/v1/sessions/ses_01M8ZCJ918RTAZ34J82JTNE1EJ/taps', { audio_port: 26310 }]);
    const sdpPath = src.inputArgs[src.inputArgs.indexOf('-i') + 1];
    assert.match(fs.readFileSync(sdpPath, 'utf8'), /m=audio 26310 RTP\/AVP 100/);
    assert.ok(src.inputArgs.includes('file,rtp,udp'), 'read as an RTP/SDP source');
    src.cleanup();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(calls[1], ['DELETE', '/api/v1/sessions/ses_01M8ZCJ918RTAZ34J82JTNE1EJ/taps/abcdef0123456789', null], 'the tap is closed');
    assert.ok(!fs.existsSync(sdpPath), 'and its SDP removed');

    // An RTMP encoder on an OpenRestream slot: OpenRestream's own loopback FLV.
    const rtmp = await audio._prepareOpenreSource({ id: 3300, protocol: 'rtmp' });
    assert.deepStrictEqual(rtmp.inputArgs.slice(-2), ['-i', 'http://127.0.0.1:19371/live/ses_01M8ZCJ918RTAZ34J82JTNE1EK.flv']);
    client.playback = async () => ({ flv: { internal_url: 'http://example.com/x.flv' } });
    assert.strictEqual((await audio._prepareOpenreSource({ id: 3300, protocol: 'rtmp' })).inputArgs, null, 'only a loopback FLV is read');

    // Held but nothing to give (ended, or no audio yet): nothing, and Live's own paths are not tried.
    assert.strictEqual((await audio._prepareOpenreSource({ id: 3301, protocol: 'webrtc' })).inputArgs, null);
    refuse = true;
    assert.strictEqual((await audio._prepareOpenreSource({ id: 3222, protocol: 'webrtc' })).inputArgs, null);
    // Not OpenRestream's: Live's SFU or FLV, as before.
    assert.strictEqual(await audio._prepareOpenreSource({ id: 9, protocol: 'webrtc' }), null);
    assert.strictEqual(await audio.startContinuousCapture({ id: 3301, protocol: 'webrtc' }), false, 'no capture starts for a held stream with nothing to give');

    process.stdout.write('openre ai hear: robot audio through an OpenRestream tap, RTMP through its FLV, closed with the capture\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
