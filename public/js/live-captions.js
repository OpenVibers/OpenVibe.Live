/* live-captions.js — M30 step 2: one caption-engine interface for the studio.
 *
 * Reused: the cue shape and PCM segment framing of /v1/audio/stream (the AI server endpoint
 * and the SDK speech.stream() client, M30 step 1) and the studio's own getUserMedia stream.
 * New: the in-browser capture pipeline (PCM16 segmenter) and the engine registry every
 * engine plugs into. The server-stream engine registers itself here in step 3; until then
 * this file talks to no server. Honesty rules from the brief (X7 addition): an engine that
 * cannot run on this device says why instead of pretending, and Web Speech is off unless
 * the streamer turns it on with its note on screen — it sends the audio to the browser
 * maker's service. Nothing starts by itself.
 *
 * Cue shape (the wire shape everywhere): { text, final, engine, t0_ms, t1_ms, engineMs?, lang? }
 * where t0_ms/t1_ms are ms from engine start (the transport stamps broadcast times in
 * step 4) and engineMs, when an engine knows it, is how long recognition took — the
 * latency measurement surface the brief asks for, per engine. lang (plan 67, AI-MEDIA-01) is
 * the language the engine's result says it recognised in, checked by captionLang, never the
 * one it was asked for (the studio passes navigator.language, and the speaker may talk in
 * another): the on-device model's result `language`, when it says one. Browser voices report
 * no language in their results, so their cues leave lang off (unknown); so does a missing or
 * malformed tag. Server cues follow the same rule (the runner's decoded language).
 */
(function (global) {
    'use strict';

    /* A well-formed BCP 47 tag (RFC 5646 langtag): language (+ extlangs), script, region,
     * variants, extensions, private use. Only a tag that passes whole may be shortened. */
    const LANGTAG = /^[a-z]{2,3}(?:-[a-z]{3}){0,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?(?:-(?:[a-z0-9]{5,8}|\d[a-z0-9]{3}))*(?:-[0-9a-wy-z](?:-[a-z0-9]{2,8})+)*(?:-x(?:-[a-z0-9]{1,8})+)?$/i;
    /* The cue shape: a language and at most one more subtag (what viewers and the server keep). */
    const CUE_LANG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i;

    /** A language tag fit to put on a cue: 'pt-BR' → 'pt-br', 'zh-Hant-TW' → 'zh' (a valid
     *  tag longer than the cue shape allows keeps its language), and null for anything that is
     *  not a well-formed tag as a whole ('en-US-x', 'en--us', 'en_US'): unreported, never a
     *  label made from a fragment of junk. */
    function captionLang(tag) {
        if (typeof tag !== 'string') return null;
        const t = tag.trim();
        if (t.length > 64 || !LANGTAG.test(t)) return null;
        if (CUE_LANG.test(t)) return t.toLowerCase();
        return t.split('-')[0].toLowerCase();
    }

    /* ── Pure audio helpers (unit-tested without a browser) ── */

    function floatToPcm16(samples) {
        const out = new Int16Array(samples.length);
        for (let i = 0; i < samples.length; i++) {
            const v = Math.max(-1, Math.min(1, samples[i]));
            out[i] = Math.round(v < 0 ? v * 0x8000 : v * 0x7fff);
        }
        return out;
    }

    /** Linear-interpolation resample. Some browsers accept a 16 kHz AudioContext request
     *  but still run at 48 kHz; the server framing is 16 kHz, so capture resamples rather
     *  than sending 48 kHz samples the server would decode at the wrong rate. */
    function resampleLinear(input, inRate, outRate) {
        if (inRate === outRate) return input;
        const n = Math.max(1, Math.round(input.length * outRate / inRate));
        const out = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const at = i * inRate / outRate;
            const j = Math.floor(at);
            const frac = at - j;
            const a = input[j] || 0;
            const b = j + 1 < input.length ? input[j + 1] : a;
            out[i] = a + (b - a) * frac;
        }
        return out;
    }

    /** Buffers mono float samples and cuts PCM16 segments of segmentMs, each stamped with its span.
     *  Input may arrive at the context rate (often 48 kHz); segments are always cut and
     *  stamped at targetRate (default 16000, the server framing rate). */
    function makeSegmenter(opts) {
        const o = opts || {};
        const sampleRate = o.sampleRate > 0 ? o.sampleRate : 16000;
        const targetRate = o.targetRate > 0 ? o.targetRate : 16000;
        const per = Math.max(160, Math.round(targetRate * (o.segmentMs > 0 ? o.segmentMs : 320) / 1000));
        let buf = new Float32Array(per * 4);
        let len = 0;
        let pos = 0;   // absolute samples already emitted
        const cut = (n) => {
            const seg = {
                pcm: floatToPcm16(buf.subarray(0, n)),
                t0_ms: Math.round(pos * 1000 / targetRate),
                t1_ms: Math.round((pos + n) * 1000 / targetRate),
            };
            pos += n;
            len = 0;
            return seg;
        };
        return {
            push(raw) {
                const input = sampleRate === targetRate ? raw : resampleLinear(raw, sampleRate, targetRate);
                const out = [];
                let off = 0;
                while (off < input.length) {
                    const take = Math.min(per - len, input.length - off);
                    if (len + take > buf.length) {
                        const bigger = new Float32Array(Math.max(per * 2, (len + take) * 2));
                        bigger.set(buf.subarray(0, len));
                        buf = bigger;
                    }
                    buf.set(input.subarray(off, off + take), len);
                    len += take;
                    off += take;
                    if (len === per) out.push(cut(per));
                }
                return out;
            },
            flush() { return len ? cut(len) : null; },
        };
    }

    /** What this browser can actually run. Pure over the given global so tests can fake it. */
    function detectCapabilities(g) {
        const w = g || global;
        let wasm = false;
        try { wasm = typeof w.WebAssembly !== 'undefined' && w.WebAssembly.validate(new ArrayBuffer(0)) === false; } catch { wasm = false; }
        return {
            webgpu: !!(w.navigator && w.navigator.gpu),
            wasm,
            speechRecognition: !!(w.SpeechRecognition || w.webkitSpeechRecognition),
            audioContext: !!(w.AudioContext || w.webkitAudioContext),
            mediaStream: !!(w.navigator && w.navigator.mediaDevices && typeof w.navigator.mediaDevices.getUserMedia === 'function'),
        };
    }

    /** PCM16 segments out of a MediaStream (ScriptProcessorNode: deprecated but universal;
     *  an AudioWorklet replaces it when the worklet module ships). Audio never reaches the
     *  destination (zero gain) — capture only, no playback echo. Null when capture is impossible. */
    function capturePcm16(stream, opts) {
        const o = opts || {};
        const AC = o.AudioContextCtor || global.AudioContext || global.webkitAudioContext;
        if (!stream || !AC || typeof o.onSegment !== 'function') return null;
        let ctx;
        try { ctx = new AC({ sampleRate: 16000 }); } catch { try { ctx = new AC(); } catch { return null; } }
        const src = ctx.createMediaStreamSource(stream);
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        const sink = ctx.createGain();
        sink.gain.value = 0;
        const seg = makeSegmenter({ sampleRate: ctx.sampleRate || 16000, segmentMs: o.segmentMs || 320 });
        proc.onaudioprocess = (ev) => {
            const ch = ev.inputBuffer.getChannelData(0);
            for (const s of seg.push(ch)) o.onSegment(s.pcm, s.t0_ms, s.t1_ms);
        };
        src.connect(proc);
        proc.connect(sink);
        sink.connect(ctx.destination);
        if (typeof ctx.resume === 'function') ctx.resume();
        let stopped = false;
        return {
            sampleRate: ctx.sampleRate || 16000,
            stop() {
                if (stopped) return;
                stopped = true;
                try { proc.disconnect(); src.disconnect(); sink.disconnect(); } catch { /* already gone */ }
                const rest = seg.flush();
                if (rest) { try { o.onSegment(rest.pcm, rest.t0_ms, rest.t1_ms); } catch { /* listener gone */ } }
                try { if (ctx.close) ctx.close(); } catch { /* already closed */ }
            },
        };
    }

    /* ── The engine registry ── */

    const engines = new Map();
    // Preference order when the streamer has not picked: on this device first (zero server
    // cost, fastest), then our server engines (registered in step 3), browser voices last.
    const ORDER = ['ondevice', 'server', 'webspeech'];

    function registerEngine(id, def) {
        if (!id || !def || typeof def.start !== 'function') throw new Error('caption engine needs an id and a start()');
        engines.set(id, { id, needsAudio: def.needsAudio !== false, ...def });
    }
    function engineList(caps, opts) {
        const c = caps || detectCapabilities();
        const o = opts || {};
        return [...engines.values()].map((e) => {
            let a;
            try { a = e.available(c, o) || {}; } catch { a = { ok: false, reason: 'This engine could not be checked.' }; }
            return { id: e.id, label: e.label || e.id, note: e.note || '', available: !!a.ok, reason: a.ok ? '' : (a.reason || 'Not available here.') };
        });
    }
    function engineById(id) { return engines.get(id) || null; }
    function chooseEngine(req) {
        const r = req || {};
        const caps = r.caps || detectCapabilities();
        const list = engineList(caps, r.opts || {});
        const ok = new Set(list.filter((e) => e.available).map((e) => e.id));
        if (r.pref && ok.has(r.pref)) return { id: r.pref, reason: '' };
        if (r.pref) {
            const named = list.find((e) => e.id === r.pref);
            if (named) return { id: null, reason: named.reason, wanted: r.pref };
        }
        for (const id of ORDER) if (ok.has(id)) return { id, reason: '' };
        return { id: null, reason: 'No caption engine can run here.' };
    }

    function optInError() {
        const e = new Error('Browser built-in voices need your go-ahead first: they send the audio to your browser maker to recognise it.');
        e.code = 'captions.opt-in-required';
        return e;
    }

    // On-device model (WebGPU/WASM): the interface is ready; no model is bundled or
    // configured on any site yet, so availability says so plainly rather than faking
    // captions. When a site configures one (opts.modelUrl + opts.loadModel), segments
    // flow through it in order and engineMs measures each recognition.
    registerEngine('ondevice', {
        label: 'On this device',
        note: 'Your words are recognised on this device. Nothing leaves it.',
        available(caps, opts) {
            if (!caps.audioContext) return { ok: false, reason: 'This browser cannot capture audio for on-device captions.' };
            if (!opts || !opts.modelUrl || typeof opts.loadModel !== 'function') return { ok: false, reason: 'No on-device speech model is bundled or configured on this site yet, so on-device captions cannot run here.' };
            if (!caps.webgpu && !caps.wasm) return { ok: false, reason: 'This browser has neither WebGPU nor WebAssembly for an on-device model.' };
            return { ok: true };
        },
        async start(opts) {
            const model = await opts.loadModel(opts.modelUrl);
            if (!model || typeof model.transcribe !== 'function') throw new Error('The on-device model did not load a transcriber.');
            let stopped = false;
            let chain = Promise.resolve();
            let lastMs = null;
            opts.capture((pcm, t0_ms, t1_ms) => {
                const began = Date.now();
                chain = chain.then(async () => {
                    if (stopped) return;
                    const r = await model.transcribe(pcm, { sampleRate: opts.sampleRate || 16000, lang: opts.lang || 'en', t0_ms });
                    lastMs = Date.now() - began;
                    const text = r && typeof r === 'object' ? String(r.text || '').trim() : String(r || '').trim();
                    // lang: what the model says it recognised in, never the language it was asked for.
                    const lang = r && typeof r === 'object' ? captionLang(r.language) : null;
                    if (text) opts.onCue({ text, final: true, engine: 'ondevice', t0_ms, t1_ms, engineMs: lastMs, ...(lang ? { lang } : {}) });
                }).catch((e) => { if (!stopped && opts.onError) opts.onError(e); });
            });
            return { stop() { stopped = true; }, stats() { return { lastLatencyMs: lastMs }; } };
        },
    });

    // Our servers: PCM16 segments ride a transport the host page provides (in Live, the
    // authenticated broadcast socket — see broadcast.js OVLiveCaptionsTransport) to Live's
    // existing live transcription runner; cues come back on the same transport. The segment
    // framing is /v1/audio/stream's, so an AI-service transport can slot in unchanged.
    registerEngine('server', {
        label: 'Our servers',
        note: 'Your words are transcribed on OpenVibe servers and sent back as captions.',
        available(caps, opts) {
            if (!caps.audioContext) return { ok: false, reason: 'This browser cannot capture audio for server captions.' };
            if (!opts || !opts.transport || typeof opts.transport.sendSegment !== 'function') return { ok: false, reason: 'No caption channel to our servers is available here.' };
            if (typeof opts.transport.isOpen === 'function' && !opts.transport.isOpen()) return { ok: false, reason: 'The caption channel to our servers is not connected.' };
            return { ok: true };
        },
        start(opts) {
            const transport = opts.transport;
            let stopped = false;
            opts.capture((pcm, t0_ms, t1_ms) => { if (!stopped) { try { transport.sendSegment(pcm, t0_ms, t1_ms); } catch { /* socket rebuilding */ } } });
            const off = typeof transport.onCue === 'function' ? transport.onCue((cue) => {
                if (stopped || !cue || !cue.text) return;
                // final (plan 67): a partial line says `final: false` and its final follows; a cue
                // that says nothing (an older server) is a final.
                const out = { text: String(cue.text), final: cue.final !== false, engine: 'server', t0_ms: +cue.t0_ms || 0, t1_ms: +cue.t1_ms || 0 };
                if (typeof cue.engineMs === 'number' && Number.isFinite(cue.engineMs)) out.engineMs = cue.engineMs;
                // lang (plan 67, AI-MEDIA-01): the language the server decoded the words in, kept
                // only as a plain tag ('es', 'pt-br'); anything else is left off (unknown).
                if (typeof cue.lang === 'string' && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(cue.lang)) out.lang = cue.lang.toLowerCase();
                opts.onCue(out);
            }) : () => {};
            return { stop() {
                stopped = true;
                try { off(); } catch { /* already off */ }
                // Fence queued server work (05:06): the server discards this stream's
                // buffered/queued transcriptions so nothing publishes after Off.
                try { if (typeof transport.sendStop === 'function') transport.sendStop(); } catch { /* socket gone */ }
            }, stats() { return {}; } };
        },
    });

    // Browser built-in voices: real captions with no OpenVibe server in the path, but the
    // audio goes to the browser maker's service. Off by default; start() refuses without
    // an explicit opt-in for this session.
    registerEngine('webspeech', {
        label: 'Browser built-in voices',
        note: 'Your browser sends the audio to its maker (Google, Apple or Microsoft) to recognise it. Off unless you turn it on here.',
        needsAudio: false,
        available(caps) {
            return caps.speechRecognition
                ? { ok: true }
                : { ok: false, reason: 'This browser has no built-in voice recognition.' };
        },
        start(opts) {
            if (opts.optIn !== true) throw optInError();
            const SR = opts.SpeechRecognition || global.SpeechRecognition || global.webkitSpeechRecognition;
            if (!SR) throw new Error('This browser has no built-in voice recognition.');
            const rec = new SR();
            rec.continuous = true;
            rec.interimResults = true;
            rec.lang = opts.lang || 'en-US';
            const began = Date.now();
            let stopped = false;
            rec.onresult = (ev) => {
                if (stopped) return;
                for (let i = ev.resultIndex; i < ev.results.length; i++) {
                    const r = ev.results[i];
                    const text = r && r[0] ? String(r[0].transcript || '').trim() : '';
                    if (!text) continue;
                    const now = Date.now() - began;
                    // No lang: a browser-voice result does not say what language it heard, and the
                    // one asked for (rec.lang) is not a confirmed label, so viewers read unknown.
                    opts.onCue({ text, final: !!r.isFinal, engine: 'webspeech', t0_ms: now, t1_ms: now });
                }
            };
            rec.onerror = (ev) => { if (!stopped && opts.onError) opts.onError(new Error(`Browser voices stopped (${(ev && ev.error) || 'unknown error'})`)); };
            rec.onend = () => { if (!stopped) { try { rec.start(); } catch { /* restarted already */ } } };
            rec.start();
            return { stop() { stopped = true; try { rec.stop(); } catch { /* already stopped */ } }, stats() { return {}; } };
        },
    });

    /* ── A session: choose, start, count, stop ── */

    function createSession(opts) {
        const o = opts || {};
        let handle = null;
        let capture = null;
        let startedId = null;
        let cues = 0;
        let lastLatencyMs = null;
        let gen = 0;   // bumped on stop: queued cues/segments from the old run never relay
        const session = {
            get engineId() { return startedId; },
            get running() { return !!handle; },
            stats() {
                const extra = handle && typeof handle.stats === 'function' ? handle.stats() : {};
                return { engineId: startedId, cues, lastLatencyMs: extra.lastLatencyMs != null ? extra.lastLatencyMs : lastLatencyMs };
            },
            async start() {
                if (handle) return startedId;
                const caps = o.caps || detectCapabilities();
                const engineOpts = { modelUrl: o.modelUrl, loadModel: o.loadModel, optIn: o.optIn, lang: o.lang, SpeechRecognition: o.SpeechRecognition, transport: o.transport };
                let def = null;
                let id = o.engineId || null;
                if (id) {
                    def = engineById(id);
                    if (!def) throw new Error(`Unknown caption engine: ${id}`);
                    const a = def.available(caps, engineOpts);
                    if (!a || !a.ok) throw new Error((a && a.reason) || 'That caption engine cannot run here.');
                } else {
                    const choice = chooseEngine({ pref: o.pref, caps, opts: engineOpts });
                    if (!choice.id) throw new Error(choice.reason);
                    id = choice.id;
                    def = engineById(id);
                }
                gen++;
                const runGen = gen;
                const onCue = (cue) => {
                    if (runGen !== gen) return;
                    cues++;
                    if (cue && typeof cue.engineMs === 'number' && Number.isFinite(cue.engineMs)) lastLatencyMs = cue.engineMs;
                    if (typeof o.onCue === 'function') o.onCue(cue);
                };
                let segmentHandler = null;
                const engineStartOpts = {
                    ...engineOpts,
                    sampleRate: o.sampleRate || 16000,
                    onCue,
                    onError: o.onError,
                    capture(handler) { segmentHandler = handler; },
                };
                handle = await def.start(engineStartOpts);
                startedId = id;
                if (def.needsAudio && o.stream) {
                    capture = capturePcm16(o.stream, {
                        segmentMs: o.segmentMs,
                        AudioContextCtor: o.AudioContextCtor,
                        onSegment: (pcm, t0_ms, t1_ms) => { if (runGen === gen && segmentHandler) segmentHandler(pcm, t0_ms, t1_ms); },
                    });
                    if (capture) engineStartOpts.sampleRate = capture.sampleRate;
                }
                return startedId;
            },
            stop() {
                gen++;
                if (capture) { try { capture.stop(); } catch { /* already gone */ } capture = null; }
                const running = startedId;
                if (handle) { try { handle.stop(); } catch { /* already gone */ } handle = null; }
                // Off means off for the browser engines too (captions out, 01-02): their final lines went to the
                // server one by one, and the server holds them a moment before sending them on to the stream's other
                // places (server/openre/captions-out.js); the stop tells it to drop what waits. The server engine's
                // own stop already sends it. The transport is the one bound to the stream this session started on.
                if (running && running !== 'server' && o.transport && typeof o.transport.sendStop === 'function') {
                    try { o.transport.sendStop(); } catch { /* socket gone: its close drops them */ }
                }
                startedId = null;
            },
        };
        return session;
    }

    global.OpenVibeLiveCaptions = {
        captionLang,
        floatToPcm16,
        resampleLinear,
        makeSegmenter,
        detectCapabilities,
        capturePcm16,
        registerEngine,
        engineList,
        engineById,
        chooseEngine,
        createSession,
        ORDER: ORDER.slice(),
    };
})(typeof window !== 'undefined' ? window : globalThis);
