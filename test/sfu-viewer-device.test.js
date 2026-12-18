'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/stream-player.js'), 'utf8');
const start = source.indexOf('async function _loadSfuViewerDevice(');
assert.ok(start >= 0);
const load = source.slice(start, source.indexOf('\n}', start) + 2);
const reason = (name) => Object.assign(new Error(name), { name });
const unavailable = reason('UnsupportedError');
const incompatible = reason('NotSupportedError');
const bad = new TypeError('bad router capabilities');
const caps = { codecs: [] };

function fixture({ make = {}, loadErrors = {}, peer = true, transceiver = true, canvas = true,
    userAgent = 'Firefox/2.0 Safari/999' } = {}) {
    const seen = [];
    class Peer {
        addTransceiver() {} getTransceivers() {} createOffer() {} createAnswer() {}
        setLocalDescription() {} setRemoteDescription() {}
    }
    class Canvas { captureStream() {} }
    const ctx = vm.createContext({
        navigator: { userAgent },
        RTCPeerConnection: peer ? Peer : undefined,
        RTCRtpTransceiver: transceiver ? class Transceiver {} : undefined,
        HTMLCanvasElement: canvas ? Canvas : undefined,
    });
    const run = vm.runInContext(`(${load})`, ctx);
    class Device {
        constructor({ handlerName } = {}) {
            this.name = handlerName || 'auto';
            seen.push('new:' + this.name);
            if (make[this.name]) throw make[this.name];
        }
        async load({ routerRtpCapabilities }) {
            seen.push('load:' + this.name);
            assert.equal(routerRtpCapabilities, caps);
            if (loadErrors[this.name]) throw loadErrors[this.name];
        }
    }
    return { run: () => run(Device, caps), seen };
}

(async () => {
    const normal = fixture();
    assert.equal((await normal.run()).name, 'auto');
    assert.deepEqual(normal.seen, ['new:auto', 'load:auto']);

    for (const env of [{ peer: false }, { transceiver: false }]) {
        const legacy = fixture({ make: { auto: unavailable }, ...env });
        await assert.rejects(legacy.run(), error => error === unavailable);
        assert.deepEqual(legacy.seen, ['new:auto']);
    }

    const autodetect = fixture({ make: { auto: unavailable } });
    assert.equal((await autodetect.run()).name, 'Chrome111', 'misleading UA does not pick a handler');
    assert.deepEqual(autodetect.seen, ['new:auto', 'new:Chrome111', 'load:Chrome111']);

    const fallback = fixture({ make: { auto: unavailable, Chrome111: unavailable }, loadErrors: { Firefox120: incompatible } });
    assert.equal((await fallback.run()).name, 'Safari12');
    assert.deepEqual(fallback.seen, ['new:auto', 'new:Chrome111', 'new:Firefox120', 'load:Firefox120', 'new:Safari12', 'load:Safari12']);

    const noCanvas = fixture({ make: { auto: unavailable, Chrome111: unavailable }, canvas: false });
    assert.equal((await noCanvas.run()).name, 'Safari12');
    assert.ok(!noCanvas.seen.includes('new:Firefox120'));

    const none = fixture({ make: { auto: unavailable, Chrome111: unavailable, Firefox120: unavailable, Safari12: unavailable } });
    await assert.rejects(none.run(), error => error === unavailable);

    const fatalConstructor = fixture({ make: { auto: bad } });
    await assert.rejects(fatalConstructor.run(), error => error === bad);
    assert.deepEqual(fatalConstructor.seen, ['new:auto']);
    const fatalNormalLoad = fixture({ loadErrors: { auto: unavailable } });
    await assert.rejects(fatalNormalLoad.run(), error => error === unavailable);
    assert.deepEqual(fatalNormalLoad.seen, ['new:auto', 'load:auto']);
    const fatalProbe = fixture({ make: { auto: unavailable }, loadErrors: { Chrome111: bad } });
    await assert.rejects(fatalProbe.run(), error => error === bad);
    assert.deepEqual(fatalProbe.seen, ['new:auto', 'new:Chrome111', 'load:Chrome111']);

    console.log('sfu-viewer-device: guarded compatibility fallback, feature checks, and ordinary failures passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
