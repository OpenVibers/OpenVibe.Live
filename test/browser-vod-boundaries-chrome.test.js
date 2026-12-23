'use strict';
// Browser recording segments at the two edges the review of #1569 found, in Chrome with the real broadcast.js:
// - a reload (beforeunload) sends every pending segment, each with its own segmentId, not only the first;
// - the browser's own "Stop sharing" closes the screen composite's segment and starts the next one on the camera
//   (the composite recorder used to keep running, so startVodRecording never opened a camera segment).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const harness = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('browser-vod-boundaries-chrome: skipped (no Chrome)');
    process.exit(0);
}

const script = fs.readFileSync(path.join(__dirname, '../public/js/broadcast.js'));
const server = http.createServer((req, res) => {
    if (req.url === '/broadcast.js') { res.setHeader('content-type', 'text/javascript'); res.end(script); return; }
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><script>window.broadcastState={streams:new Map(),activeStreamId:7,settings:{}};</script>' +
        '<script src="/broadcast.js"></script>');
});

async function exercise() {
    const check = (ok, reason) => { if (!ok) throw new Error(reason); };

    window.fixtureStep = 'reload sends every pending segment';
    const beacons = [];
    navigator.sendBeacon = (url, fd) => { beacons.push({ url, id: fd.get('segmentId'), size: fd.get('chunk').size }); return true; };
    const part = (segmentId) => ({ segmentId, data: new Blob([new Uint8Array(200)]) });
    const pending = { streamData: { id: 43 }, vodChunks: [part(1), part(1), part(2)] };
    broadcastState.streams.set(8, pending);
    window.dispatchEvent(new Event('beforeunload'));
    broadcastState.streams.delete(8);
    check(beacons.map((b) => b.id).join() === '1,2' && !pending.vodChunks.length, 'a reload sent segments ' + beacons.map((b) => b.id));
    const reload = { beacons: beacons.map(({ id, size }) => [id, size]), left: pending.vodChunks.length,
        urls: beacons.every((b) => b.url.startsWith('/api/vods/stream/43/chunk?')) };

    window.fixtureStep = 'screen composite recording';
    const source = (rgb) => {
        const canvas = document.createElement('canvas');
        canvas.width = 160; canvas.height = 90;
        document.body.append(canvas);
        const ctx = canvas.getContext('2d');
        return {
            canvas,
            async feed() {
                for (let i = 0; i < 6; i++) {
                    ctx.fillStyle = rgb; ctx.fillRect(0, 0, 160, 90);
                    ctx.fillStyle = 'white'; ctx.fillRect(i, 0, 1, 1);
                    await new Promise((resolve) => requestAnimationFrame(resolve));
                }
            },
        };
    };
    const audioContext = new AudioContext();
    await audioContext.resume();
    const destination = audioContext.createMediaStreamDestination();
    const tone = audioContext.createOscillator();
    tone.connect(destination); tone.start();
    const mic = destination.stream.getAudioTracks()[0];

    // The screen the browser shares, and the composite canvas a camera overlay draws it into.
    const screen = new MediaStreamTrackGenerator({ kind: 'video' });
    const composite = source('#ed0000');
    const compositeTrack = composite.canvas.captureStream(25).getVideoTracks()[0];
    const camera = source('#00e400');
    const cameraTrack = camera.canvas.captureStream(25).getVideoTracks()[0];

    broadcastState.settings.screenShare = true;
    getBroadcastResolution = () => '720';
    getBroadcastFrameRate = () => 25;
    getTargetVideoBitrate = () => 800000;
    navigator.mediaDevices.getDisplayMedia = async () => new MediaStream([screen]);
    const ss = { streamData: { id: 42 }, vodAsk: 'done', vodDevice: false };
    broadcastState.streams.set(7, ss);
    saveBroadcastSettings = _syncScreenShareUI = _syncScreenShareLiveControls = _bcRecOffer = _bcSessionChanged = () => {};
    window.toast = () => {};
    await captureMediaInto(ss, { skipMic: true });   // wires the browser's own Stop sharing handler
    check(ss._screenStream?.getVideoTracks()[0] === screen, 'screen captured');
    ss.localStream = new MediaStream([compositeTrack, mic]);
    ss._compositeCanvas = composite.canvas;

    const rows = [], timeline = [];
    window.fetch = async (url, opt) => {
        check(url === '/api/vods/stream/42/chunk', 'only synthetic upload: ' + url);
        rows.push({ id: opt.body.get('segmentId'), blob: opt.body.get('chunk') });
        return Response.json({ vodId: 12 });
    };
    let cameraRecorder;
    const cameraRecording = new Promise((resolve) => { cameraRecorder = resolve; });
    const NativeRecorder = window.MediaRecorder;
    window.MediaRecorder = class extends NativeRecorder {
        constructor(stream, ...rest) {
            super(stream, ...rest);
            const video = stream.getVideoTracks()[0];
            const name = video === compositeTrack ? 'composite' : video === cameraTrack ? 'camera' : 'other';
            timeline.push(name + ' recorder');
            this.addEventListener('stop', () => timeline.push(name + ' stop'));
            // A segment stopped before the encoder's first output holds no bytes (a busy CI runner took longer than a
            // few frames). The fixture asks for data until there is some and hands broadcast.js one final event with
            // every byte of the segment, so its upload queue sees what a 30 s segment gives it.
            const held = [];
            let merged = false;
            this.encoded = new Promise((resolve) => { this.sawBytes = resolve; });
            this.addEventListener('dataavailable', (e) => {
                if (merged) return;
                e.stopImmediatePropagation();
                if (e.data.size) { held.push(e.data); this.sawBytes(); }
                if (this.state !== 'inactive') return;   // a probe: kept for the final event
                merged = true;
                this.dispatchEvent(new BlobEvent('dataavailable', { data: new Blob(held, { type: e.data.type }) }));
            });
            if (name === 'camera') queueMicrotask(() => cameraRecorder(this));   // after startVodRecording starts it
        }
    };
    await composite.feed();
    // Frames until the recorder has encoded some, asking for its data after each batch (no timers).
    const encodes = async (recorder, src) => {
        let done = false;
        recorder.encoded.then(() => { done = true; });
        while (!done) { await src.feed(); if (!done) recorder.requestData(); }
    };
    await camera.feed();
    _vodDeviceSave(7);
    const original = ss.vodRecorder;
    check(original?.stream.getVideoTracks()[0] === compositeTrack, 'the recording starts on the composite');
    await encodes(original, composite);

    window.fixtureStep = 'native Stop sharing';
    let viewers = 0;
    startMediaCapture = async (sid) => { check(sid === 7, 'the active stream'); ss.localStream = new MediaStream([cameraTrack, mic]); };
    _replaceAllViewerTracks = (sid) => { check(sid === 7, 'the active stream'); viewers++; };
    screen.stop();
    screen.dispatchEvent(new Event('ended'));   // the browser's own Stop sharing bar
    const next = await cameraRecording;
    check(viewers === 1 && !broadcastState.settings.screenShare, 'viewers return to the camera');
    check(ss.vodRecorder === next && next.state === 'recording' && original.state === 'inactive', 'the composite segment is closed');
    await encodes(next, camera);

    window.fixtureStep = 'stop/save';
    _vodDeviceStop(7);
    await uploadVodRecording(7, { finalizeStream: false });   // waits for the stop the device Stop began
    await ss.vodUploading;
    tone.stop(); await audioContext.close();
    const headers = await Promise.all(rows.map(async ({ blob }) => [...new Uint8Array(await blob.slice(0, 4).arrayBuffer())]));
    return { reload, parts: rows.map((r) => r.id), headers, timeline };
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-vod-boundaries-'));
    let browser;
    try {
        browser = await harness.launch({ tmpDir: tmp, args: ['--autoplay-policy=no-user-gesture-required'] });
        const context = await browser.newContext();
        const page = await harness.openPage(browser, context, { width: 390, height: 820 });
        await page.goto('http://127.0.0.1:' + server.address().port + '/', { maxMs: 5000 });
        const code = 'Promise.race([(' + exercise.toString() + ')(),new Promise((_,bad)=>setTimeout(()=>bad(new Error("Fixture timeout: "+window.fixtureStep)),9000))])';
        const out = await page.evaluate(code);
        assert.deepEqual(out.reload, { beacons: [['1', 400], ['2', 200]], left: 0, urls: true }, 'a reload sends both pending segments');
        assert.deepEqual(out.parts, ['1', '2'], JSON.stringify(out));
        assert.deepEqual(out.headers, [[0x1a, 0x45, 0xdf, 0xa3], [0x1a, 0x45, 0xdf, 0xa3]], 'each segment starts its own WebM file');
        assert.deepEqual(out.timeline, ['composite recorder', 'composite stop', 'camera recorder', 'camera stop'], 'the composite closes before the camera segment opens');
        console.log('browser-vod-boundaries-chrome: reload sends every segment; native Stop sharing moves the recording to the camera');
    } finally {
        if (browser) await browser.close();
        await new Promise((ok) => server.close(ok));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
