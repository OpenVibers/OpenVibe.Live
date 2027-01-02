'use strict';
// A browser (WebRTC) stream on the home card (2027-01-01, bhavv in VP8: the button went to pressed and no picture came).
//   - preview_url names Media's DVR playlist only when there is one: an MP4 recording that is not private. A WebM one
//     (VP8/VP9 or sound alone over WebRTC, a MediaRecorder upload) or a private one names nothing, so no card, hover
//     preview or other reader asks Media for a 404. What Live's recorder already knows decides; no request per card.
//   - GET /api/home/featured says when the stream's picture is in Live's own room (endpoint.webrtc), the way the card
//     then watches it; an OpenRestream stream, a room with nobody sending or one that sends sound alone says nothing.
// The real route, recorder and preview code with stream, SFU and Media fixtures; no network beyond loopback.
const assert = require('node:assert/strict');
const express = require('express');
process.env.NODE_ENV = 'test';
const db = require('../server/db/database');
const mediaClient = require('../server/media-client');
const media = require('../server/streaming/media-seen');
const cadence = require('../server/streaming/live-thumb-cadence');
const totals = require('../server/streaming/viewer-totals');
const recorder = require('../server/streaming/recorder');
const sfu = require('../server/streaming/webrtc-sfu');
const previews = require('../server/media-proxy/live-preview');
const featured = require('../server/home/routes');

(async () => {
    // ── preview_url: only what Media can play ──
    const at = (rec) => previews.previewUrlFor(7, { recorder: { activeRecordings: new Map([[7, { vodId: 42, ...rec }]]) } });
    assert.match(at({ container: 'mp4', visibility: 'public' }), /\/v\/42\/dvr\.m3u8$/, 'a public MP4 recording: its DVR playlist');
    assert.match(at({ container: 'mp4', visibility: 'unlisted' }), /\/v\/42\/dvr\.m3u8$/, 'an unlisted one too (Media serves it)');
    assert.equal(at({ container: 'webm', visibility: 'public' }), null, 'a WebM recording has no playlist: nothing to ask for');
    assert.equal(at({ container: 'mp4', visibility: 'private' }), null, 'a private recording has none either');
    assert.match(at({ type: 'external' }), /\/v\/42\/dvr\.m3u8$/, "another service's recording, container unknown: named as before");

    // ── what the recorder knows ──
    assert.equal(recorder.rtpContainer({ codec: 'H264' }), 'mp4', 'H.264 over WebRTC is copied into an MP4');
    assert.equal(recorder.rtpContainer({ codec: 'VP8' }), 'webm', 'VP8 into WebM');
    assert.equal(recorder.rtpContainer({ codec: 'VP9' }), 'webm', 'VP9 into WebM');
    assert.equal(recorder.rtpContainer(null), 'webm', 'sound alone into WebM');
    const chunks = recorder.registerChunkSession(8, 43, 'public');
    assert.deepEqual([chunks.container, chunks.visibility], ['webm', 'public'], 'a MediaRecorder upload is WebM');
    recorder.activeRecordings.delete(8);
    const created = mediaClient.createVod, resolve = db.resolveStreamVodVisibility;
    mediaClient.createVod = async () => ({ id: 44 });
    db.resolveStreamVodVisibility = async () => 'private';
    try {
        const rec = { mode: 'vod', clipsOnly: true, type: 'rtp', part: 1, protocol: 'webrtc', endpoint: {} };
        await recorder._createVod(9, { id: 9, user_id: 1, title: 'x' }, rec, rec);
        assert.deepEqual([rec.vodId, rec.visibility], [44, 'private'], 'the recording remembers what it was made with');
    } finally { mediaClient.createVod = created; db.resolveStreamVodVisibility = resolve; }

    // ── the featured read ──
    let streams = [];
    db.getLiveStreams = async () => streams;
    db.getLatestStreamMemory = async () => null;
    db.get = async () => null;
    media.withMedia = (rows) => rows;
    cadence.markListed = () => {};
    totals.attach = async () => {};
    mediaClient.viewCounts = async () => ({});
    let producers = [];
    sfu.ready = true;
    sfu.getProducers = () => producers;
    const sending = { id: 'p1', kind: 'video', paused: false, dtlsState: 'connected', iceState: 'completed' };
    const app = express();
    app.use('/api/home', featured);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const get = async () => (await (await fetch(`http://127.0.0.1:${server.address().port}/api/home/featured`)).json()).stream;
    try {
        streams = [{ id: 10, user_id: 10, username: 'bhavv', title: 'Browser', protocol: 'webrtc', is_live: 1 }];
        recorder.activeRecordings.set(10, { vodId: 50, container: 'webm', visibility: 'public' });
        producers = [sending];
        let s = await get();
        assert.deepEqual(s.endpoint, { webrtc: true }, "a producer sends in Live's room: the card may watch it");
        assert.equal(s.preview_url, null, 'a VP8 stream recorded as WebM names no playlist');

        recorder.activeRecordings.set(10, { vodId: 50, container: 'mp4', visibility: 'public' });
        s = await get();
        assert.match(s.preview_url, /\/v\/50\/dvr\.m3u8$/, 'an H.264 stream keeps its playlist, the second choice');

        // audio-only (#2367 review): a connected microphone alone is no picture; the card keeps its still, no Preview.
        const sound = { ...sending, id: 'a1', kind: 'audio' };
        producers = [sound];
        s = await get();
        assert.equal(s.endpoint, null, 'sound alone in the room: no WebRTC picture to offer');
        producers = [sound, { ...sending, paused: true }];
        s = await get();
        assert.equal(s.endpoint, null, 'sound and a paused camera: still no picture');
        producers = [sound, sending];
        s = await get();
        assert.deepEqual(s.endpoint, { webrtc: true }, 'the camera sends too: the card may watch the room');

        producers = [{ ...sending, iceState: 'disconnected' }];
        s = await get();
        assert.equal(s.endpoint, null, 'nobody sending in the room (or an OpenRestream stream, whose room is elsewhere): no WebRTC way');
        console.log('home-featured-browser-stream: preview_url only for a playable recording; the room named while it sends');
    } finally {
        recorder.activeRecordings.delete(10);
        server.close();
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
