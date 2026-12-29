'use strict';

// A JSMPEG stream's relay really gets its ports. In production nginx ends TLS on the public address for 9710-9789 and
// passes each port to 127.0.0.1, so a relay that asks for the port on every address is refused (EADDRINUSE); the server
// only logged "sub-service skipped", the page showed an ffmpeg address, and nothing answered there. Now the relay opens
// its ports on config.listenHost (127.0.0.1 in production), passes over a taken pair, and says so when none is free.
const assert = require('assert');
const http = require('http');
const net = require('net');
const { JSMPEGRelay } = require('../server/streaming/jsmpeg-relay');

const hold = (port, host) => new Promise((resolve, reject) => {
    const s = net.createServer((c) => c.end());
    s.once('error', reject);
    s.listen(port, host, () => resolve(s));
});
const close = (s) => new Promise((r) => s.close(r));
const post = (port, key) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: `/${key}/640/480/`, method: 'POST', agent: false }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', (e) => resolve(e.code));
    req.end(Buffer.from('mpeg'));
});
/** A base port with `n` free ports from it on both addresses this test uses. */
async function freeBase(n) {
    for (let tries = 0; tries < 40; tries++) {
        const probe = await hold(0, '127.0.0.1');
        const base = probe.address().port;
        await close(probe);
        const got = [];
        try {
            for (let i = 0; i < n; i++) got.push(await hold(base + i, '127.0.0.1'), await hold(base + i, '127.0.0.2'));
            return base;
        } catch { /* one is in use: another base */ } finally { await Promise.all(got.map(close)); }
    }
    throw new Error('no free ports for the test');
}

(async () => {
    const relays = [], held = [];
    try {
        // nginx's place: the same ports on another address of this machine.
        const base = await freeBase(6);
        for (let i = 0; i < 6; i++) held.push(await hold(base + i, '127.0.0.2'));

        const wide = new JSMPEGRelay({ basePort: base, pairs: 3, host: '0.0.0.0' });
        await assert.rejects(wide.createChannel('wide'), (e) => e.status === 503 && /JSMPEG port/.test(e.message),
            'on every address no pair can be had: an error, not a silent skip');
        assert.strictEqual(wide.getChannelInfo('wide'), null, 'and no channel is claimed to exist');

        const relay = new JSMPEGRelay({ basePort: base, pairs: 3, host: '127.0.0.1' });
        relays.push(relay);
        const one = await relay.createChannel('one');
        assert.deepStrictEqual(one, { videoPort: base, audioPort: base + 1 }, 'beside nginx, on this machine only, the first pair is ours');
        assert.strictEqual(await post(one.videoPort, 'one'), 200, 'the publisher is answered');
        assert.strictEqual(await post(one.audioPort, 'one'), 200);
        assert.deepStrictEqual(await relay.createChannel('one'), one, 'the same key keeps its ports');
        console.log('✅ the relay opens its ports beside nginx, and asking for every address is an error');

        // Another service holds the sound port of the second pair: the pair is passed over and its picture port let go.
        held.push(await hold(base + 3, '127.0.0.1'));
        const [two, again] = await Promise.all([relay.createChannel('two'), relay.createChannel('two')]);
        assert.deepStrictEqual(two, { videoPort: base + 4, audioPort: base + 5 }, 'the next free pair');
        assert.deepStrictEqual(again, two, 'two requests at once open one channel');
        await close(await hold(base + 2, '127.0.0.1'));
        await assert.rejects(relay.createChannel('three'), { status: 503 }, 'none free: said plainly');

        // An ended stream's ports are used again: the range is 40 pairs, and a server runs for weeks.
        relay.destroyChannel('one');
        assert.deepStrictEqual(await relay.createChannel('three'), one, 'the pair of an ended stream');
        assert.strictEqual(await post(one.videoPort, 'three'), 200);
        assert.strictEqual(await post(one.videoPort, 'one'), 404, "the ended stream's key does not open it");
        console.log('✅ a taken pair is passed over, a full range says so, and ports come back when a stream ends');
    } finally {
        for (const r of relays) r.closeAll();
        await Promise.all(held.map(close));
    }
    console.log('jsmpeg-ports: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
