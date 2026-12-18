/**
 * Voice: a microphone that never answers (UI note #547, Codex in Firefox on Linux, 12-12: the browser showed the
 * microphone in use, no call socket ever opened and the channel said "Connecting…" for good). joinCall() waited on
 * getUserMedia with no limit. Now it waits CALL_MIC_WAIT_MS, then opens the call socket as a listener and says so;
 * a stream that turns up late is stopped, so the microphone does not stay on behind the person's back.
 *
 *   node test/voice-mic-never-answers.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/call.js'), 'utf8');

function extract(name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

assert.match(src, /const CALL_MIC_WAIT_MS = \d+;/, 'the wait is one named limit');
assert.ok(!/await navigator\.mediaDevices\.getUserMedia\(constraints\)/.test(extract('joinCall')), 'joinCall asks through _openMic');
assert.ok(/_openMic\(constraints\)/.test(extract('requestMicAccess')), 'Enable Mic asks through _openMic too');

function run(getUserMedia) {
    const events = { socket: 0, messages: [], stopped: 0 };
    class FakeStream { constructor(tracks = []) { this._t = tracks; } getAudioTracks() { return this._t; } getTracks() { return this._t; } }
    const ctx = {
        CALL_MIC_WAIT_MS: 60,
        navigator: { mediaDevices: { getUserMedia } },
        MediaStream: FakeStream,
        callState: { channelId: 'public', streamId: 'public', joined: false, connecting: false, callMode: 'mic', selectedMic: 'default', selectedCam: 'default' },
        _ensureIceServers: async () => {},
        _iceServers: [{ urls: 'turn:relay.test:3478', username: 'u', credential: 'c' }],   // relay-only calls need TURN (12-18)
        leaveCall: () => {},
        _setConnState() {}, _setupLocalAudioProcessing() {}, _applyLocalAudioGate() {}, _updateLocalPreview() {},
        _connectCallWs() { events.socket++; },
        _callSystemMessage(m) { events.messages.push(m); },
        setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} }, Promise, Error,
    };
    vm.createContext(ctx);
    vm.runInContext(`${extract('_openMic')}\n${extract('joinCall')}`, ctx);
    return { ctx, events, FakeStream, join: () => vm.runInContext('joinCall()', ctx) };
}

(async () => {
    // 1. Never answers: the socket opens as a listener within the limit, with words that say what happened.
    {
        let late;
        const r = run(() => new Promise((ok) => { late = ok; }));
        const t0 = Date.now();
        await r.join();
        assert.ok(Date.now() - t0 < 1000, 'the join does not hang');
        assert.strictEqual(r.events.socket, 1, 'the call socket opens');
        assert.strictEqual(r.ctx.callState.noMic, true, 'as a listener');
        assert.strictEqual(r.ctx.callState.mediaErrorType, 'TimeoutError');
        assert.ok(r.events.messages.some((m) => /did not answer/.test(m) && /Enable Mic/.test(m)), 'and says so: ' + JSON.stringify(r.events.messages));
        // The microphone answers after all: its tracks are stopped, nothing stays open.
        const track = { stop() { r.events.stopped++; } };
        late(new r.FakeStream([track]));
        await new Promise((ok) => setTimeout(ok, 10));
        assert.strictEqual(r.events.stopped, 1, 'a late stream is stopped');
    }
    // 2. Answers at once: joined with the microphone, no notice.
    {
        const r = run(async () => ({ getAudioTracks: () => [{}], getTracks: () => [{}] }));
        await r.join();
        assert.strictEqual(r.events.socket, 1);
        assert.strictEqual(r.ctx.callState.noMic, false, 'with the microphone');
        assert.deepStrictEqual(r.events.messages, [], 'nothing to say');
    }
    // 3. Refused: a listener, as before, and the refusal is not called a timeout.
    {
        const r = run(async () => { const e = new Error('no'); e.name = 'NotAllowedError'; throw e; });
        await r.join();
        assert.strictEqual(r.events.socket, 1);
        assert.strictEqual(r.ctx.callState.mediaErrorType, 'NotAllowedError');
        assert.ok(!r.events.messages.some((m) => /did not answer/.test(m)));
    }
    console.log('voice-mic-never-answers: a silent microphone joins as a listener within the limit and says so; a late stream is stopped; an answer or a refusal behaves as before');
})().catch((e) => { console.error(e); process.exit(1); });
