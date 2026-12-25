/* caption-transport (M30 Review 5): caption cues and segments are bound to the stream their
 * session started on. With two slots live, slot A's cues reach only A's listener and A's
 * segments only A's socket — never whichever slot is current. The registry/dispatch/factory
 * are the shipped broadcast.js block, run in a VM with fake stream states. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/broadcast.js'), 'utf8');
const start = src.indexOf('const _captionCueListeners');
const endMarker = '\nfunction sendBroadcastSignal';
const end = src.indexOf(endMarker, start);
assert.ok(start >= 0 && end > start, 'transport block located');
const block = src.slice(start, end);

const sockets = {
    A: { readyState: 1, sent: [], send(m) { this.sent.push(JSON.parse(m)); } },
    B: { readyState: 1, sent: [], send(m) { this.sent.push(JSON.parse(m)); } },
};
const ctx = {
    console, Math, JSON, Map, Set, Uint8Array, Int16Array, String, Number,
    window: {},
    WebSocket: { OPEN: 1 },
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
    getStreamState: (id) => (sockets[id] ? { signalingWs: sockets[id] } : null),
};
vm.createContext(ctx);
vm.runInContext(block, ctx);
const T = ctx.window.OVLiveCaptionsTransport;
const sendCue = ctx.window.OVLiveCaptionsSendCue;
assert.strictEqual(typeof T, 'function', 'transport factory present');
assert.strictEqual(typeof sendCue, 'function', 'cue sender present');

const gotA = [];
const gotB = [];
const tA = T('A');
const tB = T('B');
const offA = tA.onCue((c) => gotA.push(c.text));
tB.onCue((c) => gotB.push(c.text));

vm.runInContext("_dispatchCaptionCue('A', { text: 'words for A' })", ctx);
assert.deepStrictEqual(gotA, ['words for A'], 'A cue reaches A listener');
assert.deepStrictEqual(gotB, [], 'A cue never reaches B listener');
vm.runInContext("_dispatchCaptionCue('B', { text: 'words for B' })", ctx);
assert.deepStrictEqual(gotB, ['words for B'], 'B cue reaches B listener');
assert.deepStrictEqual(gotA, ['words for A'], 'B cue never reaches A listener');
vm.runInContext("_dispatchCaptionCue('nope', { text: 'nowhere' })", ctx);
assert.deepStrictEqual(gotA, ['words for A'], 'an unknown stream dispatches nowhere');

offA();
vm.runInContext("_dispatchCaptionCue('A', { text: 'after unsubscribe' })", ctx);
assert.deepStrictEqual(gotA, ['words for A'], 'unsubscribed listener stops receiving');

// Segments and forwarded cues ride only their own stream's socket.
assert.strictEqual(tA.sendSegment(new Int16Array([1, 2, 3]), 0), true);
assert.strictEqual(sockets.A.sent.length, 1, 'A segment on A socket');
assert.strictEqual(sockets.B.sent.length, 0, 'nothing on B socket');
assert.strictEqual(sockets.A.sent[0].type, 'caption-segment');
assert.ok(Number.isInteger(sockets.A.sent[0].seq), 'segment carries a sequence');
assert.strictEqual(sendCue('B', { text: 'browser words', engine: 'webspeech', t0_ms: 10, t1_ms: 900 }), true);
assert.strictEqual(sockets.B.sent.length, 1, 'forwarded cue on B socket only');
assert.strictEqual(sockets.B.sent[0].type, 'caption-cue-out');
assert.strictEqual(sockets.B.sent[0].cue.text, 'browser words');
assert.strictEqual(sockets.A.sent.length, 1, 'A socket untouched by B forward');
assert.ok(!('lang' in sockets.B.sent[0].cue), 'a cue with no language sends none');
assert.strictEqual(sendCue('B', { text: 'hola a todos', engine: 'webspeech', t0_ms: 0, t1_ms: 800, lang: 'es-mx' }), true);
assert.strictEqual(sockets.B.sent[1].cue.lang, 'es-mx', 'a browser cue carries its language to the server (plan 67)');

assert.strictEqual(typeof tA.sendStop, 'function', 'transport can fence the server queue');
assert.strictEqual(tA.sendStop(), true, 'stop rides the stream own socket');
assert.deepStrictEqual(sockets.A.sent[sockets.A.sent.length - 1], { type: 'caption-segment-stop' }, 'stop message shape');
assert.strictEqual(sockets.B.sent.length, 2, 'the other stream socket stays silent');

console.log('caption-transport: per-stream cue dispatch isolation, unsubscribe, own-socket segments + forwards');
