'use strict';

// A real Chromium video sink distinguishes a live track with no decoded picture from a black frame.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('studio-media-first-chrome: skipped (no Chrome)');
    process.exit(0);
}
const js = fs.readFileSync(path.join(__dirname, '..', 'public/js/broadcast.js'), 'utf8');
function extract(name) {
    const start = js.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, name);
    return js.slice(start, js.indexOf('\n}', start) + 2);
}
const probe = [
    '_bcProbeHasFrame', '_bcCloseFrameProbe', '_bcOpenFrameProbe', '_bcTrackHasFrames',
    '_bcLumaStats', '_bcVideoLuma', '_bcLightOf', '_bcMediaVerdict', '_bcVerdictAccepted',
].map(extract).join('\n');
const server = http.createServer((req, res) => {
    if (req.url === '/probe.js') {
        res.setHeader('Content-Type', 'application/javascript');
        return res.end(probe);
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><meta charset="utf-8"><canvas width="64" height="48"></canvas><script src="/probe.js"></script>');
});
(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-first-frame-'));
    let browser;
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        browser = await harness.launch({ tmpDir: tmp, args: ['--autoplay-policy=no-user-gesture-required'] });
        const page = await harness.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await page.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        const got = JSON.parse(await page.evaluate(`(async () => {
            const canvas = document.querySelector('canvas');
            const ctx = canvas.getContext('2d');
            const run = async (screenShare, color) => {
                window.broadcastState = { settings: { screenShare } };
                const stream = canvas.captureStream(0);
                const video = stream.getVideoTracks()[0];
                const stateAtStart = [video.readyState, video.muted];
                const draw = () => {
                    ctx.fillStyle = color; ctx.fillRect(0, 0, 64, 48); video.requestFrame();
                };
                const timer = color && setInterval(draw, 60);
                try {
                    const verdict = await _bcMediaVerdict({ localStream: stream }, { framesMs: color ? 2000 : 350 });
                    return { verdict, override: _bcVerdictAccepted(verdict, 'no-picture'), stateAtStart,
                        released: document.querySelectorAll('video').length === 0, trackState: video.readyState };
                } finally { clearInterval(timer); video.stop(); }
            };
            return JSON.stringify({ noFrame: await run(false, null), black: await run(false, '#000'), screen: await run(true, '#fca900') });
        })()`));
        assert.deepEqual(got.noFrame.stateAtStart, ['live', false], 'live and unmuted without frames');
        assert.equal(got.noFrame.verdict, 'no-frames');
        assert.equal(got.noFrame.override, false);
        assert.equal(got.black.verdict, 'black');
        assert.equal(got.black.override, true);
        assert.equal(got.screen.verdict, 'ok');
        for (const result of Object.values(got)) {
            assert.equal(result.released, true, 'temporary sink removed');
            assert.equal(result.trackState, 'live', 'capture flow, not the probe, owns the track');
        }
        console.log('studio-media-first-chrome: live unmuted with no frames refused; decoded black and screen frames recognized');
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
