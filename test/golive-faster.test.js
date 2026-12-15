'use strict';
/**
 * The owner, 12-14: "make the response times quicker and make it start stream faster". Measured on a local server with
 * the network slowed 150 ms (live-phone-harness/golive-time.js): after the camera, the go-live waited three answers in a
 * row (the media library, the server's capabilities, a transport), each a round trip on a phone. Now:
 * - capabilities and the transport are asked for together while the library loads (the waits registered first, so an
 *   answer that comes early is not lost), and the Go Live page loads the library while the preview runs;
 * - the server makes one room per id however many ask at once (two asks at once made two routers, one left running);
 * - every step past the camera is marked (signal, sfu, transport, produce) and one "ready" line reaches the server's log
 *   when the picture does, so a slow phone says which step was slow.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

(async () => {
    // ── One room per id, however many ask at once ──
    const sfu = require('../server/streaming/webrtc-sfu');
    let made = 0;
    sfu.worker = { createRouter: async () => { made++; await new Promise((r) => setTimeout(r, 20)); return { rtpCapabilities: { codecs: [] }, id: `r${made}` }; } };
    sfu.ready = true;
    const [a, b, c] = await Promise.all([sfu.getOrCreateRoom('stream-1'), sfu.getOrCreateRoom('stream-1'), sfu.getRouterCapabilities('stream-1')]);
    assert.strictEqual(made, 1, 'three asks at once make one router (each made its own, the later replacing the earlier)');
    assert.ok(a === b && a.router.id === 'r1' && c === a.router.rtpCapabilities, 'all three get the same room');
    assert.strictEqual(await sfu.getOrCreateRoom('stream-1'), a, 'and later asks too');
    await sfu.getOrCreateRoom('stream-2');
    assert.strictEqual(made, 2, 'another id, another room');
    sfu.worker.createRouter = async () => { throw new Error('worker gone'); };
    await assert.rejects(sfu.getOrCreateRoom('stream-3'), /worker gone/);
    sfu.worker.createRouter = async () => ({ rtpCapabilities: {}, id: 'r-after' });
    assert.strictEqual((await sfu.getOrCreateRoom('stream-3')).router.id, 'r-after', 'a failed open is not remembered');
    sfu.rooms.clear(); sfu.worker = null; sfu.ready = false;

    // ── The go-live asks together, the library warm ──
    const bjs = read('public/js/broadcast.js');
    const produce = bjs.slice(bjs.indexOf("const capsWait = _waitForSfuMessage(streamId, 'sfu-capabilities');"), bjs.indexOf('const transportMsg = await transportWait;'));
    assert.ok(produce.length > 0, 'the produce path asks for both');
    const order = ['const capsWait', 'const transportWait', "type: 'sfu-get-capabilities'", "type: 'sfu-create-transport'", 'await loadRobotStreamerMediasoup()', 'await capsWait'].map((x) => produce.indexOf(x));
    assert.ok(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), `the waits first, then both asks, then the library, then the answers (${order})`);
    assert.ok(!/await _waitForSfuMessage\(streamId, 'sfu-capabilities'\)/.test(bjs), 'no one-after-another capabilities wait is left');
    const ws = read('public/js/broadcast-workspace.js');
    assert.ok(/async function _glPreviewStart\(key\) \{[\s\S]{0,500}loadRobotStreamerMediasoup\(\)/.test(ws), 'the Go Live page loads the media library while the preview runs');

    // ── Every step marked; one ready line ──
    for (const step of ['signal', 'sfu', 'transport', 'produce']) assert.ok(bjs.includes(`_goLiveMarkOnce('${step}', streamId)`), `the ${step} step is marked`);
    const once = bjs.slice(bjs.indexOf('function _goLiveMarkOnce('), bjs.indexOf('function _goLiveMarkOnce(') + 1400);
    assert.ok(/m\[name\] != null\) return;/.test(once), 'each step once (a reconnect does not move it)');
    assert.ok(/if \(m\.transport == null \|\| m\.produce == null \|\| _goLiveReadyFor === m\) return;/.test(once), 'ready once both are in, once per go-live');
    assert.ok(/kind: 'ready'/.test(once), 'the ready report');
    const routes = read('server/streaming/routes.js');
    assert.ok(/: b\.kind === 'ready' \? 'ready'/.test(routes), 'the server logs it as ready');

    console.log('golive-faster: one room per id under concurrent asks, capabilities and transport asked together with the library warm, every step to the picture marked');
})().catch((e) => { console.error(e); process.exit(1); });
