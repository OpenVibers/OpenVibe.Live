'use strict';
/**
 * A viewer connects in fewer round trips (12-15, the owner: "make the response times quicker"; a phone viewer's first
 * frame took 11-15 s at 150 ms and a 4x CPU, live-phone-harness/firstframe.js). The player imported mediasoup-client
 * only after the server's sfu-viewer-ready, then asked for a transport, then each track's consume, one after another.
 * Now the library loads while the socket connects, the transport is asked for while it loads, and every track's
 * consume is asked for at once, each answer matched by its producer.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
const fn = (name) => {
    const at = src.search(new RegExp(`\\n(async )?function ${name}\\(`));
    assert.ok(at >= 0, `${name} is there`);
    let i = src.indexOf(') {', at) + 2, depth = 0;   // the body's brace (a parameter may default to {})
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(at, i + 1);
};

(async () => {
    // Two consumes in flight; the answers come in the other order; each request gets its own.
    const listeners = new Set();
    const ws = { addEventListener: (t, f) => listeners.add(f), removeEventListener: (t, f) => listeners.delete(f) };
    const sent = [];
    const ctx = { setTimeout, clearTimeout, JSON, Error, Promise, sendPlayerSignal: (m) => sent.push(m) };
    vm.createContext(ctx);
    vm.runInContext(`${fn('_sfuViewerRequest')}\nthis._sfuViewerRequest = _sfuViewerRequest;`, ctx);
    const video = ctx._sfuViewerRequest(ws, 'sfu-viewer-consume', 'sfu-viewer-consumed', { producerId: 'pv' }, (m) => m.producerId === 'pv');
    const audio = ctx._sfuViewerRequest(ws, 'sfu-viewer-consume', 'sfu-viewer-consumed', { producerId: 'pa' }, (m) => m.producerId === 'pa');
    assert.deepStrictEqual(sent.map((m) => m.producerId), ['pv', 'pa'], 'both asked at once');
    const deliver = (o) => [...listeners].forEach((f) => f({ data: JSON.stringify(o) }));
    deliver({ type: 'sfu-viewer-consumed', id: 'c-audio', producerId: 'pa', kind: 'audio' });
    deliver({ type: 'sfu-viewer-consumed', id: 'c-video', producerId: 'pv', kind: 'video' });
    assert.strictEqual((await video).id, 'c-video', 'the picture gets its own answer');
    assert.strictEqual((await audio).id, 'c-audio', 'the sound gets its own answer');
    assert.strictEqual(listeners.size, 0, 'both listeners are gone');
    // Without a match (every other request), the first answer of the type is taken, as before.
    const plain = ctx._sfuViewerRequest(ws, 'sfu-viewer-create-transport', 'sfu-viewer-transport-created');
    deliver({ type: 'sfu-viewer-transport-created', id: 't1' });
    assert.strictEqual((await plain).id, 't1');

    // The flow: the transport asked for before the library is awaited; every consume asked for before the first is used.
    const ready = fn('handleSfuViewerReady');
    const order = ["const transportReq = _sfuViewerRequest(ws, 'sfu-viewer-create-transport', 'sfu-viewer-transport-created');", 'await loadMediasoupClient()', 'await transportReq'].map((x) => ready.indexOf(x));
    assert.ok(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), `transport asked, then the library, then its answer (${order})`);
    assert.ok(/const consumeReqs = producers\.map\(\(prod\) => _sfuViewerRequest\([^]*?\(m\) => m\.producerId === prod\.id\)\);/.test(ready), 'every consume asked at once, matched by producer');
    assert.ok(ready.indexOf('const consumeReqs') < ready.indexOf('await consumeReqs[i]'), 'asked before the first is awaited');
    // The library loads while the viewer's socket connects.
    assert.ok(/loadMediasoupClient\(\)\.catch\(\(\) => \{\}\);\s*\/\/ Connect to the broadcast signaling relay as a viewer/.test(src), 'the library loads as the viewer connects');

    console.log('viewer-connect-together: transport and library together, every track consumed at once, answers matched');
})().catch((e) => { console.error(e); process.exit(1); });
