/**
 * Chat's sounds and voices play to their end on a phone (12-12, Maticus: "mobile cuts off soundbytes audio before they
 * finish playing and maybe tts too"). Each clip made its own AudioContext and closed it the moment its element said
 * "ended", throwing away what a phone's output (speaker, Bluetooth: 0.1-0.5 s) and the pitch shifter still held. Now one
 * context for the page; a clip lets go of its nodes, and the next one starts, only after that tail.
 *
 *   node test/chat-sounds-play-to-end.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const chat = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const broadcast = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
const block = chat.slice(chat.indexOf('let _sfxCtx = null;'), chat.indexOf('// ── end of the one player'));
assert.ok(block.length > 500, 'the player block is found');

function rig({ state = 'running', resumes = true, outputLatency = 0.3, baseLatency = 0.01 } = {}) {
    const timers = []; const log = { made: 0, closed: 0, disconnected: 0, sources: 0, stopped: 0, listeners: [] };
    class Ctx {
        constructor() { log.made++; this.state = state; this.outputLatency = outputLatency; this.baseLatency = baseLatency; this.destination = { id: 'out' }; }
        resume() { if (resumes) this.state = 'running'; return resumes ? Promise.resolve() : new Promise(() => {}); }
        close() { log.closed++; this.state = 'closed'; return Promise.resolve(); }
        createMediaElementSource() { log.sources++; return node(); }
        createGain() { return Object.assign(node(), { gain: { value: 1 } }); }
    }
    const node = () => ({ connect(n) { return n; }, disconnect() { log.disconnected++; } });
    const ctx = {
        window: { AudioContext: Ctx },
        document: { addEventListener(t) { log.listeners.push(t); } },
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); },
        _createJunglePitchShifter: () => ({ input: node(), output: node(), setPitchOffset() {}, stop() { log.stopped++; } }),
        Promise, Error, Math, Number, Object,
    };
    vm.createContext(ctx);
    vm.runInContext(`${block}\nthis._sfxPlay = _sfxPlay;`, ctx);
    const clip = (play = () => Promise.resolve()) => ({ volume: 1, play, onended: null, onerror: null });
    const run = async () => { await new Promise((r) => setImmediate(r)); };
    return { ctx, log, timers, clip, run };
}

(async () => {
    // A phone: 300 ms of output latency. The clip's end waits it out (+ a margin), the context is never closed, and two
    // clips share one context.
    {
        const r = rig();
        assert.deepStrictEqual(r.log.listeners, ['pointerdown', 'keydown', 'touchend'], 'any tap wakes the player');
        const a = r.clip(); let doneA = null;
        r.ctx._sfxPlay(a, { volume: 0.8 }, (e) => { doneA = e; });
        await r.run();
        assert.strictEqual(r.log.sources, 1, 'routed through the page\'s context');
        a.onended();
        assert.strictEqual(r.log.closed, 0, 'nothing is closed when the element ends: its tail is still playing');
        assert.strictEqual(r.log.disconnected, 0, 'its nodes are held for the tail');
        const waits = r.timers.map((t) => t.ms);
        assert.deepStrictEqual(waits, [560, 560], 'release and the next clip wait 0.3 + 0.01 s of output and 0.25 s more');
        r.timers.forEach((t) => t.fn());
        assert.strictEqual(doneA, null);
        assert.strictEqual(r.log.disconnected, 2, 'then the source and gain let go');
        const b = r.clip();
        r.ctx._sfxPlay(b, {}, () => {});
        await r.run();
        assert.strictEqual(r.log.made, 1, 'the second clip uses the same context');
    }
    // A pitched clip: the shifter's delay line adds 0.2 s, and its looping parts are stopped after.
    {
        const r = rig({ outputLatency: 0, baseLatency: 0 });
        const a = r.clip();
        r.ctx._sfxPlay(a, { pitchShift: 40 }, () => {});
        await r.run();
        a.onended();
        assert.deepStrictEqual(r.timers.map((t) => t.ms), [450, 450]);
        r.timers.forEach((t) => t.fn());
        assert.strictEqual(r.log.stopped, 1, 'the shifter is stopped, not left running in the shared context');
    }
    // No tap yet and the context will not run: the clip plays from its element instead of silently into a sleeping graph.
    {
        const r = rig({ state: 'suspended', resumes: false });
        const a = r.clip();
        r.ctx._sfxPlay(a, { volume: 0.5 }, () => {});
        await r.run();
        const wait = r.timers.find((t) => t.ms === 400);
        assert.ok(wait, 'it waits up to 0.4 s for the context');
        wait.fn();
        assert.strictEqual(r.log.sources, 0, 'not routed through a context that cannot run');
        assert.strictEqual(a.volume, 0.5, 'the element plays at the chosen volume');
    }
    // Refused for want of a tap: the caller hears NotAllowedError (and requeues); a refused source says kind 'media'.
    {
        const r = rig();
        const blocked = r.clip(() => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })));
        let err = null;
        r.ctx._sfxPlay(blocked, {}, (e) => { err = e; });
        await r.run(); await r.run();
        r.timers.forEach((t) => t.fn());
        assert.strictEqual(err && err.name, 'NotAllowedError');
        const bad = r.clip(); let err2 = null;
        r.ctx._sfxPlay(bad, {}, (e) => { err2 = e; });
        await r.run();
        bad.onerror();
        r.timers.forEach((t) => t.fn());
        assert.strictEqual(err2 && err2.kind, 'media');
    }

    // Both queues use it, and neither closes a context when a clip ends.
    const queue = chat.slice(chat.indexOf('function _processTTSAudioQueue()'), chat.indexOf('/** Cancel all TTS'));
    assert.ok(queue.includes('_sfxPlay(audio, { volume, pitchShift }, (err) => {'), 'viewers\' queue');
    assert.ok(!/ctx\.close\(\)/.test(queue), 'no close at the end of a clip');
    assert.ok(queue.includes("if (err && err.name === 'NotAllowedError') { _handleTtsPlayBlocked(msg, url); return; }"), 'blocked clips wait for a tap');
    const bq = broadcast.slice(broadcast.indexOf('function _processBcTtsAudioQueue()'), broadcast.indexOf('function _processBcTtsAudioQueue()') + 4000);
    assert.ok(bq.includes("if (typeof _sfxPlay === 'function') {"), 'the streamer\'s queue');
    assert.ok(!/ctx\.close\(\)/.test(bq), 'no close there either');
    console.log('chat sounds play to the end: one context, the tail waited out, pitched clips stopped, no silent sleep');
})().catch((e) => { console.error(e); process.exit(1); });
