/* live-captions (M30 step 2): the studio caption engines behind one interface.
 * Pure parts run in a VM; the on-device session runs on a fake AudioContext and a fake
 * model; Web Speech runs on a fake recogniser. Asserts the honesty rules: an engine that
 * cannot run says why, Web Speech refuses to start without the opt-in, and a named but
 * unavailable preference is refused rather than silently substituted. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'live-captions.js'), 'utf8');

function makeCtx(extra) {
    const ctx = vm.createContext({ console, setTimeout, clearTimeout, Date, Math, JSON, Float32Array, Int16Array, ArrayBuffer, Uint8Array, Error, Promise, Map, Set, ...(extra || {}) });
    vm.runInContext(src, ctx);
    return ctx;
}

(async () => {
    const ctx = makeCtx();
    const api = ctx.OpenVibeLiveCaptions;
    assert.ok(api, 'the module exposes OpenVibeLiveCaptions');

    // floatToPcm16 clamps and scales asymmetric (negative full scale is -32768).
    const pcm = api.floatToPcm16(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]));
    assert.deepEqual([...pcm], [0, Math.round(0.5 * 0x7fff), -16384, 0x7fff, -0x8000, 0x7fff, -0x8000], 'pcm16 conversion');

    // The segmenter cuts segmentMs spans with absolute stamps and flushes the tail.
    const seg = api.makeSegmenter({ sampleRate: 16000, segmentMs: 100 });
    let out = seg.push(new Float32Array(3000));
    assert.strictEqual(out.length, 1, 'one full segment from 3000 samples');
    assert.strictEqual(out[0].pcm.length, 1600, '100 ms at 16 kHz is 1600 samples');
    assert.deepEqual([out[0].t0_ms, out[0].t1_ms], [0, 100], 'first segment stamps');
    out = seg.push(new Float32Array(200));
    assert.strictEqual(out.length, 1, 'the carried remainder completes a segment');
    assert.deepEqual([out[0].t0_ms, out[0].t1_ms], [100, 200], 'second segment stamps continue');
    assert.strictEqual(seg.flush(), null, 'nothing left to flush');
    seg.push(new Float32Array(10));
    const tail = seg.flush();
    assert.deepEqual([tail.pcm.length, tail.t0_ms, tail.t1_ms], [10, 200, 201], 'flush emits the partial tail stamped');

    // A 48 kHz context (the option ignored) still yields 16 kHz segments on the output timeline.
    const seg48 = api.makeSegmenter({ sampleRate: 48000, segmentMs: 100 });
    const out48 = seg48.push(new Float32Array(48000));
    assert.strictEqual(out48.length, 10, '48 kHz input cuts at the 16 kHz framing rate (1 s = 10 x 100 ms)');
    assert.ok(out48.every((x) => x.pcm.length === 1600), 'every 48 kHz segment is 1600 samples at 16 kHz');
    assert.deepEqual([out48[9].t0_ms, out48[9].t1_ms], [900, 1000], '48 kHz stamps run on the output timeline');
    assert.deepEqual([...api.resampleLinear(new Float32Array([0, 1, 0, -1]), 4, 2)], [0, 0], 'resample interpolates at output positions');

    // Capability detection over a fake global.
    const caps = api.detectCapabilities({ navigator: { gpu: {}, mediaDevices: { getUserMedia() {} } }, webkitSpeechRecognition: function () {}, AudioContext: function () {} });
    assert.deepEqual([caps.webgpu, caps.speechRecognition, caps.audioContext, caps.mediaStream], [true, true, true, true], 'capabilities from the fake global');

    const bareCaps = { webgpu: false, wasm: false, speechRecognition: false, audioContext: true, mediaStream: true };
    const list = api.engineList(bareCaps, {});
    const ondevice = list.find((e) => e.id === 'ondevice');
    assert.strictEqual(ondevice.available, false, 'on-device is honest: no model configured, no fake captions');
    assert.ok(/model/.test(ondevice.reason), `the reason names the missing model (${ondevice.reason})`);
    const webspeech = list.find((e) => e.id === 'webspeech');
    assert.strictEqual(webspeech.available, false, 'no recogniser, no browser voices');
    assert.ok(/built-in voice/.test(webspeech.reason), 'the reason names the missing recogniser');

    // Choice: a named but unavailable preference is refused, never silently swapped.
    assert.strictEqual(api.chooseEngine({ pref: 'ondevice', caps: bareCaps, opts: {} }).id, null, 'named-unavailable refuses');
    const srCaps = { ...bareCaps, speechRecognition: true };
    assert.strictEqual(api.chooseEngine({ pref: 'webspeech', caps: srCaps, opts: {} }).id, 'webspeech', 'available preference wins');
    const modelOpts = { modelUrl: 'https://cdn.test/model.onnx', loadModel: async () => ({}) };
    assert.strictEqual(api.chooseEngine({ caps: { ...srCaps, webgpu: true }, opts: modelOpts }).id, 'ondevice', 'on-device beats browser voices when a model is configured');

    // Web Speech: refuses without the opt-in; with it, results become cues and stop() stops.
    const recs = [];
    class FakeRec {
        constructor() { recs.push(this); this.stopped = false; }
        start() { this.started = true; }
        stop() { this.stopped = true; }
    }
    const wsSession = api.createSession({ engineId: 'webspeech', caps: srCaps, SpeechRecognition: FakeRec, onCue: () => {} });
    await assert.rejects(() => wsSession.start(), /go-ahead first/, 'Web Speech refuses without the opt-in');
    assert.strictEqual(recs.length, 0, 'the recogniser was never constructed for a refused start');

    const cues = [];
    const ws2 = api.createSession({ engineId: 'webspeech', caps: srCaps, SpeechRecognition: FakeRec, optIn: true, lang: 'en-GB', onCue: (c) => cues.push(c) });
    assert.strictEqual(await ws2.start(), 'webspeech');
    const rec = recs[recs.length - 1];
    assert.strictEqual(rec.lang, 'en-GB', 'the language reaches the recogniser');
    const r0 = [{ transcript: 'hello there' }]; r0.isFinal = false;
    const r1 = [{ transcript: 'hello there everyone' }]; r1.isFinal = true;
    rec.onresult({ resultIndex: 0, results: [r0, r1] });
    assert.deepEqual(cues.map((c) => [c.text, c.final, c.engine]), [['hello there', false, 'webspeech'], ['hello there everyone', true, 'webspeech']], 'interim and final cues');
    assert.strictEqual(ws2.stats().cues, 2, 'the session counts cues');
    ws2.stop();
    assert.strictEqual(rec.stopped, true, 'stop reaches the recogniser');
    rec.onend();   // a stopped recogniser ending must not resurrect itself
    assert.strictEqual(rec.started, true, 'no restart after stop (started flag unchanged from the one start)');
    assert.strictEqual(recs.length, 1, 'no second recogniser after stop');
    rec.onresult({ resultIndex: 0, results: [r1] });   // a result queued before Off fires after it
    assert.strictEqual(cues.length, 2, 'no cue relays after Off');
    assert.strictEqual(ws2.stats().cues, 2, 'the session count does not move after Off');

    // Server engine: a closed socket is unavailable, and cues stop at Off (session generation guard).
    const srvCaps = { webgpu: false, wasm: false, speechRecognition: false, audioContext: true, mediaStream: true };
    let socketOpen = false;
    let cueCb = null;
    const transport = {
        sendSegment() { return socketOpen; },
        isOpen: () => socketOpen,
        onCue(cb) { cueCb = cb; return () => { cueCb = null; }; },
    };
    const srvClosed = api.engineList(srvCaps, { transport }).find((e) => e.id === 'server');
    assert.strictEqual(srvClosed.available, false, 'a closed caption socket is not available');
    assert.ok(/not connected/.test(srvClosed.reason), `the reason names the closed socket (${srvClosed.reason})`);
    socketOpen = true;
    const srvOpen = api.engineList(srvCaps, { transport }).find((e) => e.id === 'server');
    assert.strictEqual(srvOpen.available, true, 'an open caption socket is available');
    const srvCues = [];
    const srv = api.createSession({ engineId: 'server', caps: srvCaps, transport, onCue: (c) => srvCues.push(c) });
    assert.strictEqual(await srv.start(), 'server');
    cueCb({ text: 'live words', t0_ms: 100, t1_ms: 420 });
    assert.strictEqual(srvCues.length, 1, 'a server cue relays while running');
    srv.stop();
    if (cueCb) cueCb({ text: 'too late', t0_ms: 500, t1_ms: 600 });
    assert.strictEqual(srvCues.length, 1, 'a server cue queued past Off never relays');
    assert.strictEqual(await srv.start(), 'server', 'the session restarts after Off');
    cueCb({ text: 'back again', t0_ms: 0, t1_ms: 10 });
    assert.strictEqual(srvCues.length, 2, 'cues relay again on the new run');
    srv.stop();

    // On-device: fake AudioContext + fake model; segments in order, latency measured, stop clean.
    const procs = [];
    class FakeAC {
        constructor() { this.sampleRate = 16000; this.destination = {}; }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createScriptProcessor() { const p = { connect() {}, disconnect() {} }; procs.push(p); return p; }
        createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
        resume() {}
        close() { this.closed = true; }
    }
    const modelCalls = [];
    const loadModel = async (url) => {
        assert.strictEqual(url, 'https://cdn.test/model.onnx', 'the configured model URL is loaded');
        return { transcribe: async (pcm16, meta) => { modelCalls.push([pcm16.length, meta.t0_ms]); return { text: `words@${meta.t0_ms}` }; } };
    };
    const devCues = [];
    const dev = api.createSession({
        engineId: 'ondevice', caps: { webgpu: true, wasm: false, speechRecognition: false, audioContext: true, mediaStream: true },
        stream: { getAudioTracks: () => [{}] }, AudioContextCtor: FakeAC,
        modelUrl: 'https://cdn.test/model.onnx', loadModel, segmentMs: 100,
        onCue: (c) => devCues.push(c),
    });
    assert.strictEqual(await dev.start(), 'ondevice');
    assert.strictEqual(procs.length, 1, 'capture started');
    const feed = (n) => procs[0].onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(n).fill(0.25) } });
    feed(4096); feed(4096);   // 8192 samples = 512 ms → 5 segments of 100 ms... 8192/1600 = 5.12 → 5 cues
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(devCues.length, 5, `five 100 ms segments recognised (${devCues.length})`);
    assert.deepEqual(modelCalls.map((c) => c[1]), [0, 100, 200, 300, 400], 'segments reach the model in order with their stamps');
    assert.ok(devCues.every((c) => c.engine === 'ondevice' && c.final && typeof c.engineMs === 'number'), 'cues carry the engine and measured latency');
    assert.strictEqual(typeof dev.stats().lastLatencyMs, 'number', 'stats expose the last recognition latency');
    dev.stop();

    // A session whose engineId is forced but unavailable refuses with the engine's reason.
    const forced = api.createSession({ engineId: 'ondevice', caps: bareCaps, onCue: () => {} });
    await assert.rejects(() => forced.start(), /model/, 'forced-unavailable refuses with the reason');

    // Server engine (M30 step 3): without a transport it is honestly unavailable; with one,
    // captured segments are sent and cues come back stamped with the engine and its latency.
    {
        const noTransport = api.engineList({ audioContext: true }, {}).find((e) => e.id === 'server');
        assert.strictEqual(noTransport.available, false, 'the server engine needs a transport');
        assert.ok(/caption channel/.test(noTransport.reason), 'the reason names the missing channel');

        const sent = [];
        const listeners = new Set();
        let stops = 0;
        const transport = {
            sendSegment(pcm16, t0_ms) { sent.push([pcm16.length, t0_ms]); return true; },
            sendStop() { stops++; return true; },
            onCue(cb) { listeners.add(cb); return () => listeners.delete(cb); },
        };
        const srvCues = [];
        const srv = api.createSession({
            engineId: 'server', caps: { audioContext: true }, stream: { getAudioTracks: () => [{}] },
            AudioContextCtor: FakeAC, transport, segmentMs: 100, onCue: (c) => srvCues.push(c),
        });
        assert.strictEqual(await srv.start(), 'server');
        const proc2 = procs[procs.length - 1];
        proc2.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.2) } });
        proc2.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.2) } });
        assert.ok(sent.length >= 5 && sent.every(([n]) => n === 1600), `segments reached the transport (${sent.length})`);
        for (const cb of [...listeners]) cb({ text: 'from the server', t0_ms: 0, t1_ms: 900, engineMs: 42 });
        assert.strictEqual(srvCues.length, 1, 'the server cue reached the session');
        assert.deepEqual([srvCues[0].text, srvCues[0].engine, srvCues[0].engineMs], ['from the server', 'server', 42], 'cue shape with measured latency');
        assert.strictEqual(srv.stats().lastLatencyMs, 42, 'stats carry the server latency');
        assert.ok(!('lang' in srvCues[0]), 'a server cue with no language says none');
        // Plan 67 (AI-MEDIA-01): the language the server decoded in (#1711) reaches the studio, checked.
        for (const cb of [...listeners]) cb({ text: 'hola a todos', t0_ms: 900, t1_ms: 1800, lang: 'ES' });
        for (const cb of [...listeners]) cb({ text: 'olá', t0_ms: 1800, t1_ms: 2400, lang: 'pt-BR' });
        for (const junk of ['english', 'en_US', 'en-"><b', 'zh-hant-tw', 7]) for (const cb of [...listeners]) cb({ text: 'x', t0_ms: 0, t1_ms: 1, lang: junk });
        assert.deepEqual(srvCues.slice(1).map((c) => ('lang' in c ? c.lang : 'unknown')), ['es', 'pt-br', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown'],
            'a server cue keeps a plain language tag, lower-cased, and drops a junk one');
        // Plan 67: a server partial line stays a partial in the studio; a cue saying nothing is a final.
        for (const cb of [...listeners]) cb({ text: 'par', final: false, t0_ms: 2400, t1_ms: 2800 });
        for (const cb of [...listeners]) cb({ text: 'partial then', final: true, t0_ms: 2400, t1_ms: 3200 });
        assert.deepEqual(srvCues.slice(-2).map((c) => [c.final, c.text]), [[false, 'par'], [true, 'partial then']], 'a server partial line keeps final: false');
        assert.strictEqual(srvCues[0].final, true, 'a server cue with no final field is a final');
        const beforeStop = srvCues.length;
        srv.stop();
        assert.strictEqual(stops, 1, 'stop fences the server queue (05:06)');
        for (const cb of [...listeners]) cb({ text: 'late', t0_ms: 0, t1_ms: 1 });
        assert.strictEqual(srvCues.length, beforeStop, 'unsubscribed after stop');
    }

    console.log('live-captions: pcm16, segmenter stamps, honest availability, choice rules, Web Speech opt-in gate + cues, on-device order + latency');
})().catch((e) => { console.error(e); process.exit(1); });
