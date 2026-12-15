'use strict';
/**
 * The device's own recorder is the streamer's choice (the owner, 12-14: "My gf's phone got so hot" … "we can have the
 * backup recorder system, especially if it communicates with the server … It should be opt-in though, if they want to
 * record using their phone if the server's offline. But it shouldn't even offer that option if the server's handling it
 * anyway"). It is a second encode of the camera for the whole stream. Before: any failed question to the server at
 * go-live, or a server not recording after 24 s, started it by itself. Now:
 * - the server is asked, and asked again when it does not answer; nothing records on the device meanwhile;
 * - while the server is not recording, the studio OFFERS it (and keeps asking every 30 s); only a yes starts it;
 * - the server recording (or this channel recording nothing) means no offer at all, and a device recorder running
 *   stops when the server records again.
 * Seen on a local server in headless Chrome (live-phone-harness/recoffer.js): no recorder for 20 s, then the offer;
 * Save started one recorder, Stop ended it.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const bjs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
const fn = (name) => {   // one top-level function's source, by brace matching
    const at = bjs.search(new RegExp(`\\n(async )?function ${name}\\(`));
    assert.ok(at >= 0, `${name} is in broadcast.js`);
    let i = bjs.indexOf('{', at), depth = 0;
    for (; i < bjs.length; i++) { if (bjs[i] === '{') depth++; else if (bjs[i] === '}' && --depth === 0) break; }
    return bjs.slice(at, i + 1);
};
const consts = bjs.match(/const VOD_ASK_TRIES = \d+;[^\n]*\nconst VOD_ASK_EVERY_MS = \d+;/);
const watch = bjs.match(/const VOD_WATCH_EVERY_MS = \d+;/);
assert.ok(consts && watch, 'the ask and watch timings');

function run(answers) {
    const log = [];
    const timers = [];
    const ss = { localStream: {}, streamData: { id: 42 } };
    const ctx = {
        console: { log: () => {}, warn: () => {} }, log,
        getStreamState: () => ss,
        api: async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; },
        setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout: () => {},
        _bcRecOffer: (id, mode) => log.push(`offer:${mode}`),
        uploadVodRecording: async (id, o) => { log.push(`stop-device finalize=${o && o.finalizeStream}`); },
        startVodRecording: () => log.push('START-RECORDER'),
    };
    vm.createContext(ctx);
    vm.runInContext(`${consts[0]}\n${watch[0]}\n${fn('_vodAskServer')}\nthis._vodAskServer = _vodAskServer;`, ctx);
    const step = async () => { const t = timers.shift(); if (!t) return false; await t.f(); return true; };
    return { ss, log, timers, ask: () => ctx._vodAskServer(7, 0), step };
}

(async () => {
    // 1. No answer at first, then the server records: asked again, never a recorder, never an offer.
    let r = run([new Error('network'), { recording: true, server: false }, { recording: true, server: true }]);
    await r.ask();
    assert.strictEqual(r.timers.length, 1, 'an unanswered question is asked again');
    assert.ok(!r.log.includes('START-RECORDER'), 'no recorder on a failed question (it used to start at once)');
    await r.step(); await r.step();
    assert.ok(r.ss.vodServerRecording, 'the server records');
    assert.ok(!r.log.some((l) => l === 'offer:offer'), 'nothing offered while the server records');
    assert.ok(!r.log.includes('START-RECORDER'), 'never a recorder');

    // 2. The server never records: after the last try, an OFFER (not a recorder), and the watch goes on.
    r = run([{ recording: true, server: false }, new Error('x'), { recording: true, server: false }, { recording: true, server: false }, { recording: true, server: true }]);
    await r.ask(); await r.step(); await r.step(); await r.step();
    assert.ok(r.log.includes('offer:offer'), 'the studio offers to save on this device');
    assert.ok(!r.log.includes('START-RECORDER'), 'and starts nothing by itself');
    assert.strictEqual(r.ss.vodAsk, 'done');
    assert.strictEqual(r.timers.length, 1, 'it keeps asking the server');
    assert.strictEqual(r.timers[0].ms, 30000, 'every 30 s');
    // The streamer said yes; then the server records again: the offer goes and the device stops.
    r.ss.vodDevice = true;
    await r.step();
    assert.ok(r.log.includes('offer:null'), 'the offer goes once the server records');
    assert.ok(r.log.includes('stop-device finalize=false'), "this device's recorder stops (the stream goes on)");
    assert.strictEqual(r.ss.vodDevice, false);
    assert.strictEqual(r.timers.length, 0, 'and the watch ends');

    // 3. This channel records nothing: no offer, ever.
    r = run([{ recording: false }]);
    await r.ask();
    assert.ok(r.ss.vodOff && !r.log.includes('offer:offer') && r.timers.length === 0, 'a channel that records nothing is offered nothing');

    // 4. "Not now" is kept for the stream: the watch goes on, the offer does not come back.
    r = run([{ recording: true, server: false }, { recording: true, server: false }, { recording: true, server: false }, { recording: true, server: false }, { recording: true, server: false }]);
    await r.ask(); await r.step(); await r.step(); await r.step();
    r.ss.vodOfferDismissed = true; r.log.length = 0;
    await r.step();
    assert.ok(!r.log.includes('offer:offer'), '"Not now" holds for the stream');

    // The recorder itself starts only after a yes.
    const start = fn('startVodRecording');
    assert.ok(/if \(ss\.vodAsk !== 'done'\) \{[^\n]*\}\n\s*if \(!ss\.vodDevice\) return;/.test(start), 'startVodRecording records only once the streamer said yes');
    const save = fn('_vodDeviceSave');
    assert.ok(/ss\.vodDevice = true;\s*startVodRecording\(streamId\);/.test(save), 'Save on this phone starts it');
    assert.ok(/ss\.vodServerRecording \|\| ss\.vodOff/.test(save), 'never while the server records or the channel records nothing');
    const offer = fn('_bcRecOffer');
    assert.ok(/It uses more battery while you\\u2019re live\./.test(offer), 'the offer says what it costs');
    assert.ok(/isMobileBroadcaster\(\) \? 'this phone' : 'this computer'/.test(offer), 'it names the device');
    console.log('recording-opt-in: asked again on no answer, offered only while the server is not recording, only a yes records, the server back stops it');
})().catch((e) => { console.error(e); process.exit(1); });
