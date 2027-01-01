'use strict';

/*
 * LIVE_MEDIA_PLANE (docs/media-plane.md), step 5 with processes: thumbnails, AI frames and speech go on through ten Live
 * restarts, in real Chrome against a real media plane and a real Live (test/helpers/media-plane-live.js). Out of
 * media-plane-restart.test.js, whose helpers it shares (test/helpers/media-plane-scene.js): its restarts alone take
 * most of a minute, and together they went past the runner's 120 s limit wherever ffmpeg is installed.
 *
 *   node test/media-plane-stills-restart.test.js      (skipped without Chrome, a mediasoup worker or ffmpeg)
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const harness = require('openvibe-shared/browser-harness');
const { askPlane } = require('./helpers/media-plane-restream');
const { fakeMedia, startLive, stopLive, startPlane, servePages, freePort, sleep, vp8PayloadType, BROWSER_ARGS } = require('./helpers/media-plane-scene');
const mediasoup = require('mediasoup');

// Step 5 with processes: a WHIP stream with a picture and a tone, its speech capture started, a thumbnail and an AI
// frame taken. Then ten Live restarts (SIGTERM and SIGKILL in turn). While each Live is down the plane holds the same
// number of consumers and processes, and this machine runs the same number of ffmpeg, as after none; the speech
// capture is the same ffmpeg throughout and its segments keep coming; after each start a thumbnail and an AI frame are
// taken again within 10 s, and the capture is this Live's again (the timeline's tick starts no second one).
const ffmpegsIn = (dir) => fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((pid) => {
    try { return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'ffmpeg' && fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(dir); } catch { return false; }
}).length;

async function stillsScenario({ tmp, browser, pageUrl, vp8, restarts = 10 }) {
    const port = await freePort();
    const mediaFake = await fakeMedia();
    const origin = `http://127.0.0.1:${port}`;
    const work = fs.mkdtempSync(path.join(tmp, 'stills-'));
    fs.mkdirSync(path.join(work, 'tmp'));
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(work, 'data'), TMPDIR: path.join(work, 'tmp'), INDEXNOW_KEY: '',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46200', MEDIASOUP_MAX_PORT: '46299',
        MEDIA_URL: mediaFake.url, VOD_AUDIO_WAIT_MS: '500', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        AI_HEAR_SEGMENT_SEC: '5', LIVE_MEDIA_PLANE: '1', LIVE_MEDIA_PLANE_SOCKET: path.join(work, 'plane.sock'),
        LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'),
    };
    const planeProc = await startPlane(env);
    let live = startLive({ ...env, SEED: '3' }, 'stills: first start');
    const page = await harness.openPage(browser, await browser.newContext());
    const post = async (what, id) => (await fetch(`${origin}/fixture/${what}/${id}`, { method: 'POST' })).json();
    const held = async () => {
        const { list } = await askPlane(env);
        return { consumers: list.filter((o) => o.t === 'consumer').length, processes: list.filter((o) => o.t === 'process').map((o) => `${o.pid} ${o.state}`),
            ffmpeg: ffmpegsIn(work) };
    };
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        const agentId = first.seeded.agentId;
        await page.goto(pageUrl, { maxMs: 5000 });
        await page.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(agentId)}, ${JSON.stringify(first.seeded.ticket)}, ${vp8}, true)`, 40000);
        const speech = await post('speech', agentId);
        assert.ok(speech.capturing && !speech.was, `the speech capture starts: ${JSON.stringify(speech)}\n${live.log().slice(-3000)}`);
        const segments = () => (fs.existsSync(speech.spool) ? fs.readdirSync(speech.spool).filter((n) => /^seg-\d{6}\.wav$/.test(n)).sort() : []);
        for (let i = 0; i < 100 && segments().length < 1; i++) await sleep(100);
        const t0 = Date.now(), firstSegments = segments();
        const stills = await post('stills', agentId);
        assert.deepEqual(stills, { thumb: true, frame: true }, `a thumbnail and an AI frame before any restart\n${live.log().slice(-3000)}`);
        const rows = [];
        for (let n = 0; n <= restarts; n++) {
            await stopLive(live, n % 2 ? 'SIGKILL' : 'SIGTERM');
            rows.push(await held());
            if (n === restarts) break;
            await sleep(500);
            live = startLive(env, `stills: start ${n + 1}`);
            assert.equal((await live.ready).ready, true, live.log());
            const readyAt = Date.now();
            const tick = await post('speech', agentId);
            let again = await post('stills', agentId);
            for (let k = 0; k < 3 && !(again.thumb && again.frame) && Date.now() - readyAt < 10000; k++) again = await post('stills', agentId);
            rows[n].back = { ms: Date.now() - readyAt, ...again, tick };
        }
        const spoolNow = segments();
        return { rows, firstSegments, spoolNow, seconds: (Date.now() - t0) / 1000, log: live.log() };
    } finally {
        mediaFake.close();
        await page.evaluate('__pub && __pub.close(); __view && __view.close()').catch(() => {});
        await page.close();
        await stopLive(live, 'SIGTERM');
        await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
    }
}

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) return console.log('media-plane-stills-restart: skipped (no Chrome)');
    if (!fs.existsSync(mediasoup.workerBin)) return console.log('media-plane-stills-restart: skipped (no mediasoup worker)');
    if (spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status !== 0) return console.log('media-plane-stills-restart: skipped (no ffmpeg)');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-plane-'));
    const server = await servePages();
    const pageUrl = server.url;
    let browser;
    try {
        browser = await harness.launch({ tmpDir: tmp, args: BROWSER_ARGS });
        const vp8 = await vp8PayloadType();
        const st = await stillsScenario({ tmp, browser, pageUrl, vp8 });
        const [none] = st.rows;
        const seen = JSON.stringify(st.rows);
        assert.equal(none.processes.length, 1, `the plane runs the speech capture's ffmpeg: ${seen}`);
        st.rows.forEach((row, n) => {
            assert.equal(row.consumers, none.consumers, `after ${n} restart(s): as many consumers in the plane as after none: ${seen}`);
            assert.deepEqual(row.processes, none.processes, `after ${n} restart(s): the same speech capture ffmpeg, running: ${seen}`);
            assert.equal(row.ffmpeg, none.ffmpeg, `after ${n} restart(s): as many ffmpeg on this machine as after none: ${seen}`);
            if (!row.back) return;
            assert.ok(row.back.thumb && row.back.frame && row.back.ms <= 10000, `restart ${n + 1}: a thumbnail and an AI frame again within 10 s: ${seen}`);
            assert.deepEqual(row.back.tick, { was: true, capturing: true, spool: row.back.tick.spool }, `restart ${n + 1}: the capture is this Live's again, none started beside it`);
        });
        // Segments of 5 s, numbered on without a hole, as many as the time says: the capture never stopped.
        const numbers = st.spoolNow.map((f) => Number(f.slice(4, 10)));
        assert.deepEqual(numbers, numbers.map((_, k) => numbers[0] + k), `no segment missing: ${st.spoolNow.join(' ')}`);
        const made = numbers[numbers.length - 1] - Number(st.firstSegments[0].slice(4, 10));
        assert.ok(made >= Math.floor(st.seconds / 5) - 2, `speech segments kept coming through ${st.rows.length - 1} restarts: ${made} in ${st.seconds} s`);
        const longest = Math.max(...st.rows.filter((r) => r.back).map((r) => r.back.ms));
        console.log(`media-plane-stills-restart: on, ${st.rows.length - 1} Live restarts: ${none.consumers} consumers and ${none.ffmpeg} ffmpeg each time, one speech capture (${made} segments in ${Math.round(st.seconds)} s), thumbnail and AI frame back within ${longest} ms`);
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
