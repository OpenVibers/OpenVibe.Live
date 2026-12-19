'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const harness = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('browser-vod-source-chrome: skipped (no Chrome)');
    process.exit(0);
}

const scripts = Object.fromEntries(['broadcast.js', 'stream-player.js'].map((name) => [
    '/' + name, fs.readFileSync(path.join(__dirname, '../public/js', name)),
]));
const server = http.createServer((req, res) => {
    if (scripts[req.url]) { res.setHeader('content-type', 'text/javascript'); res.end(scripts[req.url]); return; }
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><script>window.broadcastState={streams:new Map(),activeStreamId:7,settings:{}};</script>' +
        '<script src="/broadcast.js"></script><script src="/stream-player.js"></script>');
});

async function exercise() {
    const check = (ok, reason) => { if (!ok) throw new Error(reason); };
    const makeCamera = (name, rgb) => {
        const canvas = document.createElement('canvas');
        canvas.width = 160; canvas.height = 90;
        document.body.append(canvas);
        const ctx = canvas.getContext('2d');
        const track = new MediaStreamTrackGenerator({ kind: 'video' });
        const writer = track.writable.getWriter();
        track.getSettings = () => ({ deviceId: name, width: 160, height: 90, frameRate: 25 });
        return {
            track, stream: new MediaStream([track]),
            async feed() {
                for (let i = 0; i < 6; i++) {
                    ctx.fillStyle = rgb; ctx.fillRect(0, 0, 160, 90);
                    ctx.fillStyle = 'white'; ctx.fillRect(i, 0, 1, 1);
                    const frame = new VideoFrame(canvas, { timestamp: Math.round(performance.now() * 1000) });
                    try { await writer.write(frame); } finally { frame.close(); }
                    await new Promise((resolve) => setTimeout(resolve, 40));
                }
            },
        };
    };
    const first = makeCamera('front', '#ed0000');
    const next = makeCamera('back', '#00e400');
    const audioContext = new AudioContext();
    await audioContext.resume();
    const destination = audioContext.createMediaStreamDestination();
    const tone = audioContext.createOscillator();
    tone.connect(destination); tone.start();
    const mic = destination.stream.getAudioTracks()[0];
    const live = new MediaStream([first.track, mic]);
    const ss = { localStream: live, streamData: { id: 42 }, vodAsk: 'done', vodDevice: false };
    broadcastState.streams.set(7, ss);

    let calls = 0, realDevices = 0;
    navigator.mediaDevices.getUserMedia = async () => { realDevices++; throw new Error('No real device in fixture'); };
    _getUserMediaWithTimeout = async (constraints) => {
        check(constraints.video?.deviceId?.exact === 'back', 'only the requested camera');
        calls++;
        return next.stream;
    };
    _enumerateBroadcastVideoInputs = async () => [{ deviceId: 'back' }];
    _getCameraFacingHint = () => 'environment';
    getBroadcastFrameRate = () => 25;
    getTargetVideoBitrate = () => 800000;
    _trackFrameCount = () => null;
    _bcCamDiag = _stopBroadcastLight = _detectBroadcastVerticalPreview = _syncCameraSelectionUI =
        attachLocalStreamRecoveryHandlers = _bcSessionChanged = _bcRecOffer = () => {};
    window.toast = () => {};
    syncRobotStreamerTracks = _syncSfuProducerTracks = async () => {};

    const rows = [], timeline = [];
    let arrived, release;
    const firstSent = new Promise((resolve) => { arrived = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    const del = new Promise((resolve) => {
        window.api = async (url, options) => {
            check(url === '/streams/7' && options.method === 'DELETE', 'only fixture end request');
            timeline.push('ended'); resolve(); return {};
        };
    });
    window.fetch = async (url, opt) => {
        if (url === '/api/vods/stream/42/finalize') { timeline.push('finalized'); return Response.json({}); }
        check(url === '/api/vods/stream/42/chunk', 'only synthetic upload');
        rows.push({ id: opt.body.get('segmentId'), blob: opt.body.get('chunk') });
        if (rows.length === 1) { arrived(); await held; }
        return Response.json({ vodId: 12 });
    };
    let errors = 0;
    const NativeRecorder = window.MediaRecorder;
    window.MediaRecorder = class extends NativeRecorder {
        constructor(...args) {
            super(...args);
            this.addEventListener('stop', () => timeline.push('stop'));
            this.addEventListener('error', () => errors++);
        }
    };
    const stopFront = first.track.stop.bind(first.track);
    first.track.stop = () => { timeline.push('front ended'); stopFront(); };

    window.fixtureStep = 'opt-in / red frames';
    startVodRecording(7);
    check(!ss.vodRecorder && rows.length === 0, 'no recording before opt-in');
    _vodDeviceSave(7);
    const original = ss.vodRecorder;
    check(original && original.stream !== live && original.stream.getAudioTracks()[0] === mic, 'fixed recorder track set');
    await first.feed();

    window.fixtureStep = 'source switch';
    await _switchActiveCamera('back');
    await firstSent;
    check(ss.vodRecorder && ss.vodRecorder !== original && ss.vodRecorder.state === 'recording', 'new recorder starts without waiting for older upload');
    check(ss.vodRecorder.stream.getVideoTracks()[0] === next.track && ss.vodRecorder.stream.getAudioTracks()[0] === mic, 'new video and same mic');
    check(original.state === 'inactive' && timeline.indexOf('stop') < timeline.indexOf('front ended'), 'final stop event before releasing first camera');
    await next.feed();
    window.fixtureStep = 'stop/save final segment';
    _vodDeviceStop(7);
    check(!ss.vodDevice && ss.vodRecorder?.state === 'inactive', 'device Stop ends capture and revokes in-session recording consent');
    // End Stream owns any still-pending stop task and must keep its tail.
    const detached = _detachVodForBackground(7);
    live.getTracks().forEach((track) => track.stop());
    broadcastState.streams.delete(7);
    _backgroundStreamEnd(7, detached);
    check(rows.length === 1 && !timeline.includes('finalized'), 'first request holds upload and finalization order');
    release();
    await del;
    const broadcastTimeline = timeline.slice();

    window.fixtureStep = 'decoded WebM video';
    const colors = [];
    for (const row of rows) {
        const video = document.createElement('video');
        video.muted = true; video.preload = 'auto';
        const url = URL.createObjectURL(row.blob);
        const ready = new Promise((resolve, reject) => {
            video.addEventListener('loadeddata', resolve, { once: true });
            video.addEventListener('error', () => reject(new Error(video.error?.message || 'WebM decode error')), { once: true });
        });
        document.body.append(video);
        video.src = url;
        try {
            await ready;
            const px = document.createElement('canvas');
            px.width = px.height = 1;
            const canvas = px.getContext('2d');
            const sample = () => {
                canvas.drawImage(video, -80, -45);
                return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
            };
            const channel = row.id === '1' ? 0 : 1;
            const opposite = (channel + 1) % 2;
            const correct = (rgb) => rgb[channel] > 150 && rgb[opposite] < 70;
            await video.play();
            const decoded = await new Promise((resolve, reject) => {
                const inspect = () => {
                    const rgb = sample();
                    if (correct(rgb)) return resolve({ rgb, at: video.currentTime });
                    if (video.ended || video.currentTime > 0.4)
                        return reject(new Error('Camera color not visible in the first 400ms of segment ' + row.id + ': ' + rgb));
                    requestAnimationFrame(inspect);
                };
                inspect();
            });
            colors.push(decoded);
        } finally { video.remove(); URL.revokeObjectURL(url); }
    }

    window.fixtureStep = 'viewer pause / resume';
    const viewer = makeCamera('viewer', '#324bd0');
    const playback = Object.assign(new EventTarget(), { paused: false, seeking: false, readyState: 4 });
    streamRef = { id: 42, server_clip: true };
    dvrState.isLive = true;
    startClipRecordingIfNeeded(viewer.stream, 42, playback);
    check(!clipRecorder, 'server clip never starts browser recorder');
    streamRef.server_clip = false;
    startClipRecordingIfNeeded(viewer.stream, 42, playback);
    const clip = clipRecorder;
    check(clip?.state === 'recording', 'client clip fallback still records');
    playback.dispatchEvent(new Event('waiting'));
    check(clip.state === 'inactive' && !clipRecorder, 'stop on video stall');
    playback.dispatchEvent(new Event('playing'));
    check(clipRecorder && clipRecorder !== clip && clipRecorder.state === 'recording', 'playback resumes with a fresh recorder');
    playback.paused = true;
    playback.dispatchEvent(new Event('pause'));
    check(!clipRecorder, 'pause stops recorder');
    stopClipRecording();
    viewer.track.stop();
    tone.stop(); await audioContext.close();
    const headers = await Promise.all(rows.map(async ({ blob }) => [...new Uint8Array(await blob.slice(0, 4).arrayBuffer())]));
    return { parts: rows.map((r) => r.id), headers, colors, calls, realDevices, errors, timeline: broadcastTimeline };
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-vod-source-'));
    let browser;
    try {
        browser = await harness.launch({ tmpDir: tmp, args: ['--autoplay-policy=no-user-gesture-required'] });
        const context = await browser.newContext();
        const page = await harness.openPage(browser, context, { width: 390, height: 820 });
        await page.goto('http://127.0.0.1:' + server.address().port + '/', { maxMs: 5000 });
        const code = 'Promise.race([(' + exercise.toString() + ')(),new Promise((_,bad)=>setTimeout(()=>bad(new Error("Fixture timeout: "+window.fixtureStep)),9000))])';
        const out = await page.evaluate(code);
        assert.deepEqual(out.parts, ['1', '2']);
        assert.deepEqual(out.headers, [[0x1a, 0x45, 0xdf, 0xa3], [0x1a, 0x45, 0xdf, 0xa3]], 'each segment has the EBML header the server requires');
        assert.ok(out.colors[0].rgb[0] > 150 && out.colors[0].rgb[1] < 70 && out.colors[0].at <= 0.4, JSON.stringify(out));
        assert.ok(out.colors[1].rgb[1] > 150 && out.colors[1].rgb[0] < 70 && out.colors[1].at <= 0.4, JSON.stringify(out));
        assert.deepEqual([out.calls, out.realDevices, out.errors], [1, 0, 0]);
        assert.deepEqual(out.timeline.slice(-2), ['finalized', 'ended']);
        console.log('browser-vod-source-chrome: two playable ordered camera segments; local stop/save; viewer pause and resume');
    } finally {
        if (browser) await browser.close();
        await new Promise((ok) => server.close(ok));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
