'use strict';
// The player's captions socket (public/js/stream-player.js syncLiveCaptions): the real code, run with a fake WebSocket,
// clock and timers. A page watching an OBS stream through HLS, FLV (protocol rtmp) or JSMPEG opens one captions socket,
// /ws/broadcast?role=captions, only while the stream's answer says `captions: true`; never for a WebRTC stream (its viewer
// socket has the lines already) or one without captions; never two; its lines go on the picture (_pushLiveCaption).
// Refused (captions off) it waits for the answer and its back-off; dropped, it tries again by itself after 3 s, then
// 6 s…; the answer saying captions off, or the player closing, closes it.
//   node test/encoder-captions-player.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
const from = src.indexOf('/* ── Captions socket');
const to = src.indexOf('function destroyPlayer()');
assert.ok(from > 0 && to > from, 'the captions socket code is where this test looks for it');
assert.ok(/initDVR\(stream\);\s*syncLiveCaptions\(stream\);/.test(src), 'initPlayer asks for captions with the stream it starts');
assert.ok(/function destroyPlayer\(\) \{\s*_stopLiveCaptions\(\);/.test(src), 'closing the player closes its captions socket');
const channel = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
assert.ok(/syncLiveCaptions\(current\)/.test(channel), 'the channel\'s poll tells the player a change while it plays');

let clock = 1_000_000;
const sockets = [], timers = [], pushed = [];
class FakeSocket {
    constructor(url) { this.url = url; this.closedWith = null; sockets.push(this); }
    close(code) { this.closedWith = code; }
}
const ctx = {
    window: { location: { protocol: 'https:', host: 'openvibe.live' } },
    localStorage: { getItem: () => 'tok en' },
    WebSocket: FakeSocket,
    Date: { now: () => clock },
    Math, JSON, Number, String, encodeURIComponent,
    setTimeout: (fn, ms) => { const t = { fn, ms, off: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.off = true; },
};
vm.createContext(ctx);
vm.runInContext(`let player = {}, streamRef = null, _playerGen = 0;
function _pushLiveCaption(m) { pushedOut(m); }
${src.slice(from, to)}
this.t = { syncLiveCaptions, _stopLiveCaptions, state: _capSock, play(s) { streamRef = s; _playerGen++; }, gen: () => _playerGen };`, Object.assign(ctx, { pushedOut: (m) => pushed.push(m) }));
const { t } = ctx;
const live = (over = {}) => ({ id: 42, protocol: 'rtmp', is_live: 1, captions: true, ...over });
const fire = (ws, msg) => ws.onmessage({ data: JSON.stringify(msg) });
const runTimers = () => { for (const x of timers.splice(0)) if (!x.off) x.fn(); };

// Not for a WebRTC stream, nor one without captions, nor one the player is not playing.
t.play(live({ protocol: 'webrtc' }));
t.syncLiveCaptions(live({ protocol: 'webrtc' }));
t.play(live({ captions: undefined }));
t.syncLiveCaptions(live({ captions: undefined }));
t.syncLiveCaptions(live({ id: 7 }));
assert.strictEqual(sockets.length, 0, 'no captions socket without captions, for WebRTC or for another stream');

// An HLS/FLV stream with captions: one socket, for that stream, as a captions socket, with the page's token.
t.play(live());
t.syncLiveCaptions(live());
t.syncLiveCaptions(live());
assert.strictEqual(sockets.length, 1, 'one captions socket per page, however often the answer says captions');
assert.strictEqual(sockets[0].url, 'wss://openvibe.live/ws/broadcast?streamId=42&role=captions&token=tok%20en');
fire(sockets[0], { type: 'welcome', role: 'captions' });
fire(sockets[0], { type: 'caption-cue', text: 'hello', lang: 'en', t0_ms: 0, t1_ms: 1500 });
fire(sockets[0], { type: 'viewer-count', count: 3 });
assert.deepStrictEqual(pushed.map((m) => m.text), ['hello'], 'its lines go on the picture, nothing else does');

// Refused (captions off, 4006): nothing by itself, and the answer may ask again only after the back-off.
sockets[0].onclose({ code: 4006 });
assert.strictEqual(timers.filter((x) => !x.off).length, 0, 'refused: it does not try again by itself');
t.syncLiveCaptions(live());
assert.strictEqual(sockets.length, 1, 'not even when the answer still says captions, within the back-off');
clock += 3000;
t.syncLiveCaptions(live());
assert.strictEqual(sockets.length, 2, 'after it, the answer opens it again');

// Dropped (the network): it tries again by itself, 3 s and then longer.
sockets[1].onclose({ code: 1006 });
assert.strictEqual(timers[timers.length - 1].ms, 6000, 'the back-off doubles (the refusal before counted)');
runTimers();
assert.strictEqual(sockets.length, 3, 'and then it opens again');
fire(sockets[2], { type: 'welcome', role: 'captions' });
sockets[2].onclose({ code: 1006 });
assert.strictEqual(timers[timers.length - 1].ms, 3000, 'a welcome starts the back-off over');
t.syncLiveCaptions(live());
assert.strictEqual(sockets.length, 3, 'waiting to try again, the answer opens no second one');
runTimers();
assert.strictEqual(sockets.length, 4);

// The answer says captions off: closed now. The player closing closes it too, and a timer of an old player opens nothing.
t.syncLiveCaptions(live({ captions: false }));
assert.strictEqual(sockets[3].closedWith, 1000, 'captions off in the answer: the socket closes');
t.syncLiveCaptions(live());
assert.strictEqual(sockets.length, 5, 'on again: it opens at once');
sockets[4].onclose({ code: 1006 });
t._stopLiveCaptions();
t.play(live());
runTimers();
assert.strictEqual(sockets.length, 5, 'the closed player\'s retry opens nothing');

// An unlisted slot's stream joins with its name, as the viewer socket does.
t.syncLiveCaptions(live({ unlisted: true, managed_stream_slug: 'back room' }));
assert.ok(sockets[5].url.includes('&role=captions&slot=back%20room&token='), 'an unlisted slot\'s stream names its slot');
t._stopLiveCaptions();
assert.strictEqual(sockets[5].closedWith, 1000);

// JSMPEG too.
t.play(live({ id: 43, protocol: 'jsmpeg' }));
t.syncLiveCaptions(live({ id: 43, protocol: 'jsmpeg' }));
assert.ok(sockets[6] && sockets[6].url.includes('streamId=43&role=captions'), 'a JSMPEG stream\'s page opens one too');

console.log('encoder-captions-player: ok');
