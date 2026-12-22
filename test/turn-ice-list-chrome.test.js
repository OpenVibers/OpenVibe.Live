'use strict';
/**
 * The ICE relay list, in the browser that has to take it.
 *   - the server never sends a URL a browser refuses: one refused entry makes a browser refuse the
 *     whole list, the working plain TURN included;
 *   - the voice path keeps the working relay when one entry is refused anyway, and stays relay-only;
 *   - the viewer keeps the TLS relay through its WebKit retry, in its bare and in its explicit form.
 *   node test/turn-ice-list-chrome.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');
const cases = require('./helpers/turn-url-cases');

process.env.NODE_ENV = 'test';
const turn = require('../server/net/turn');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('turn-ice-list-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const callJs = read('public/js/call.js');
const playerJs = read('public/js/stream-player.js');
const html = [
    '<!doctype html><meta charset="utf-8"><title>ice list</title><body>',
    '<script src="/js/call.js"></script>',
    '<script src="/js/stream-player.js"></script>',
].join('');

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return; }
    if (url.pathname === '/js/call.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end(callJs); return; }
    if (url.pathname === '/js/stream-player.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end(playerJs); return; }
    res.writeHead(404); res.end();
});

// What this browser makes of one ICE URL.
const browserVerdicts = (values) => values.map((value) => {
    try {
        const pc = new RTCPeerConnection({ iceServers: [{ urls: value, username: 'u', credential: 'p' }] });
        pc.close();
        return true;
    } catch { return false; }
});

// The voice path with a relay list that carries one entry this browser refuses.
const voicePath = (servers) => {
    callState.ws = { send() {} };
    callState.relaySocket = callState.ws;
    _iceServers = servers;
    const peer = { id: 'p1', username: 'u', userId: 1, isStreamer: false, muted: false, cameraOff: true,
        forceMuted: false, forceCameraOff: false, selfMuted: false, localMuted: false, localVolume: 1,
        localCameraOff: false, audioEl: null, videoEl: null, mediaStream: new MediaStream(), videoStream: null };
    _attachPeerPc('p1', peer);
    const pc = peer.pc;
    if (!pc) return { created: false };
    const config = pc.getConfiguration();
    const urls = config.iceServers.flatMap((s) => [].concat(s.urls));
    const policy = config.iceTransportPolicy;
    pc.close();
    return { created: true, urls, policy };
};

// The viewer's retry: a device that refuses a list the way WebKit refuses a query string.
const viewerFallback = (iceServers, rule) => {
    const calls = [];
    const device = { createRecvTransport(params) {
        calls.push(params);
        const urls = params.iceServers.flatMap((s) => [].concat(s.urls));
        let message = '';
        if (rule === 'query' && urls.some((u) => u.includes('?'))) message = 'TURN URL query string is not supported';
        if (rule === 'host' && urls.some((u) => u.includes(':abc'))) message = 'ICE server parsing failed: Invalid hostname format';
        if (message) throw new SyntaxError(message);
        return { id: 'recv' };
    } };
    const transport = createRecvTransportWithIceFallback(device, { id: 'x' }, iceServers);
    return {
        ok: !!transport,
        attempts: calls.map((c) => c.iceServers.map((s) => s.urls)),
        credentials: calls.map((c) => c.iceServers.map((s) => s.credential)),
    };
};

const entry = (urls) => ({ urls, username: 'u', credential: 'p' });
const run = (fn, ...args) => '(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')';

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-turn-ice-'));
    let browser;
    try {
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        browser = await harness.launch({ tmpDir: dir, args: localChromeArgs });
        const context = await browser.newContext();
        const page = await harness.openPage(browser, context, { width: 390, height: 700 });
        const base = 'http://127.0.0.1:' + server.address().port;
        await gotoReady(page, base + '/');

        // 1. The server and this browser agree on every URL shape.
        const values = cases.map((item) => item.value);
        const normalized = values.map((value) => turn.normalizeTurnsUrl(value));
        const measured = [...new Set([...values, ...normalized.filter(Boolean)])];
        const verdicts = await page.evaluate(run(browserVerdicts, measured));
        const verdictOf = new Map(measured.map((value, index) => [value, verdicts[index]]));
        for (const [index, item] of cases.entries()) {
            // The rule that matters, and the one that does not depend on the browser version: the shape the
            // server sends is one this browser accepts. What a browser makes of the shape as it is written
            // here is its own business - the server normalizes it first, and drops it when it cannot.
            if (item.server === 'yes') {
                assert.ok(normalized[index], 'the server keeps a usable TURN_TLS_URL: ' + item.value);
                assert.equal(verdictOf.get(normalized[index]), true, 'the server never sends a URL this browser refuses: ' + item.value);
            } else {
                assert.strictEqual(normalized[index], '', 'the server drops an unusable TURN_TLS_URL: ' + item.value);
            }
        }

        // 2. The voice path keeps the working relay when one entry is refused.
        const voice = await page.evaluate(run(voicePath, [entry('turn:turn.example.org:3478'), entry('turns:turn.example.org:abc')]));
        assert.equal(voice.created, true, 'the voice path keeps the relay when one entry is refused');
        assert.deepEqual(voice.urls, ['turn:turn.example.org:3478'], 'the refused entry is left out, the plain TURN stays');
        assert.equal(voice.policy, 'relay', 'the call stays relay-only');

        // 3. A relay list this browser refuses entirely means no connection, as before.
        const none = await page.evaluate(run(voicePath, [entry('turns:turn.example.org:abc')]));
        assert.equal(none.created, false, 'no usable relay means no connection');

        // 4. The viewer's WebKit retry keeps the TLS relay, in its explicit form.
        const list = [entry('turn:turn.example.org:3478'), entry('turn:turn.example.org:3478?transport=tcp'), entry('turns:turn.example.org:5349?transport=tcp')];
        const webkit = await page.evaluate(run(viewerFallback, list, 'query'));
        assert.equal(webkit.ok, true, 'the viewer retries the transport');
        const retry = webkit.attempts[1];
        assert.ok(retry.includes('turn:turn.example.org:3478'), 'the plain TURN relay stays in the retry');
        assert.ok(retry.includes('turns:turn.example.org:5349?transport=tcp'), 'the documented TLS transport stays in the retry');
        assert.equal(retry.filter((url) => url === 'turn:turn.example.org:3478').length, 1, 'the same endpoint is not listed twice');
        assert.ok(webkit.credentials[1].every((c) => c === 'p'), 'the credentials travel with the retry');

        // 5. A browser that refuses every list with a query still gets the bare TLS relay.
        const stubborn = await page.evaluate(run(viewerFallback, [entry('turn:turn.example.org:3478'), entry('turns:turn.example.org:5349?transport=tcp')], 'query'));
        assert.equal(stubborn.ok, true, 'the viewer still gets a transport');
        const bare = stubborn.attempts[stubborn.attempts.length - 1];
        assert.ok(bare.includes('turns:turn.example.org:5349'), 'the TLS relay does not vanish from the retry');

        // 6. The viewer survives one entry this browser refuses.
        const broken = await page.evaluate(run(viewerFallback, [entry('turn:turn.example.org:3478'), entry('turns:turn.example.org:abc')], 'host'));
        assert.equal(broken.ok, true, 'the viewer keeps the working relay');
        const kept = broken.attempts[broken.attempts.length - 1];
        assert.ok(kept.includes('turn:turn.example.org:3478'), 'the plain TURN relay stays');
        assert.ok(!kept.some((url) => url.includes(':abc')), 'the refused entry is left out');

        console.log('turn-ice-list-chrome: the server, the voice path and the viewer retry all passed');
    } finally {
        await browser?.close();
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
