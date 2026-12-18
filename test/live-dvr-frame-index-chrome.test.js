'use strict';
// Real Live /api/vods routes -> loopback Media's exact thin VOD authority -> Chrome's shipped DVR bar -> decoded frame.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
const express = require('express');
const h = require('openvibe-shared/browser-harness');

const chrome = h.findChrome();
const canTls = spawnSync('openssl', ['version'], { encoding: 'utf8' }).status === 0;
if (process.env.OV_SKIP_BROWSER === '1' || !chrome || !canTls) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('live DVR frame integration requires Chrome and openssl');
    console.log('live-dvr-frame-index-chrome: skipped (no Chrome or openssl)');
    process.exit(0);
}
const root = path.resolve(__dirname, '..');
const fragment = fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8');
const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body>' +
    '<section id="page-channel" class="page active">' + fragment + '</section>' +
    '<script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';
const oid = 'med_01J8Z6Q3KX0000000000000001';
const switchedOid = 'med_01J8Z6Q3KX0000000000000099';
const frameAsset = '/v1/frames/' + oid + '/assets/f';
const frameImage = '/v1/frames/' + oid + '/image?at_ms=';
const frame = Buffer.from('UklGRuoBAABXRUJQVlA4IN4BAADwNACdASqAAmgBPpFIok0lpCMiIAgAsBIJaW7hd2Ee3AAAE9gHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbHAAA/v+sPP//na2GIMeH/8RCMORf8CF1AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'base64'); // generated solid 640×360 WebP, no external asset
let activeVodId = 25, latestAt = null;
const baseVod = { user_id: 7, app_id: 'live', audience: 'public', visibility: 'public', is_public: 1, status: 'recording',
    is_recording: 1, file_size: 2143, file_path: 'vod-live-25.mp4', stream_id: 41, duration_seconds: 60 };
const rows = new Map([
    [25, { ...baseVod }],
    [26, { ...baseVod, visibility: 'private', is_public: 0 }],
    [27, { ...baseVod }],
    [28, { ...baseVod, status: 'ready', is_recording: 0 }],
    [29, { ...baseVod, visibility: 'unlisted' }],
    [30, { ...baseVod }],
    [31, { ...baseVod }],
    [32, { ...baseVod }],
    [33, { ...baseVod, visibility: undefined, is_public: '0' }],
    [34, { ...baseVod, visibility: undefined, is_public: '1' }],
    [35, { ...baseVod, file_path: 'vod-live-35.mp4' }],
    [36, { ...baseVod, audience: 'people' }], [37, { ...baseVod, clips_only: true }], [38, { ...baseVod, audio_only: true }],
]);
const v1Reads = [], thinReads = [], browserReads = [];
let deniedV2 = 0;
const httpHosts = [];
const listen = async (s) => {
    httpHosts.push(s);
    await new Promise((ok, fail) => s.once('error', fail).listen(0, '127.0.0.1', ok));
    return s.address().port;
};
function json(res, body, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' });
    res.end(JSON.stringify(body));
}
const layout = () => {
    const b = document.getElementById('dvr-progress-bar').getBoundingClientRect();
    return { left: b.left, x: b.left + b.width / 3, y: b.top + b.height / 2, width: b.width };
};
const pageRead = () => {
    const thumb = document.querySelector('.dvr-preview-thumb');
    return { hidden: document.getElementById('dvr-preview').hidden, glyph: thumb.classList.contains('is-empty'),
        background: getComputedStyle(thumb).backgroundImage, active: dvrState.active,
        framesUrl: dvrState.framesUrl, seekable: dvrState.seekable, duration: dvrState.duration };
};

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-frame-test-'));
    let browser;
    try {
        const cert = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem',
            '-out', 'cert.pem', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { cwd: tmp, encoding: 'utf8' });
        assert.strictEqual(cert.status, 0, cert.stderr);
        const mediaPublic = https.createServer({ key: fs.readFileSync(path.join(tmp, 'key.pem')), cert: fs.readFileSync(path.join(tmp, 'cert.pem')) }, (req, res) => {
            const u = new URL(req.url, 'https://127.0.0.1');
            browserReads.push({ path: u.pathname, query: u.search, authorization: req.headers.authorization, cookie: req.headers.cookie });
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            res.setHeader('Cache-Control', 'no-store');
            if (u.pathname === '/v/25/dvr.m3u8' || u.pathname === '/v/35/dvr.m3u8') {
                res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
                return res.end('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:30.0,\nseg1.m4s\n#EXTINF:30.0,\nseg2.m4s\n');
            }
            if (u.pathname === '/v1/timelines/' + oid) {
                const ranges = [{ from_ms: 0, to_ms: 30000 }, { from_ms: 30000, to_ms: 36000 },
                    ...(latestAt ? [{ from_ms: 44000, to_ms: 60000 }] : [])];
                return json(res, { object_id: oid, ranges, gaps: [{ from_ms: 36000, to_ms: 44000, reason: 'restart' }], markers: [],
                    frames: { status: 'ready', max_distance_ms: 8000, sheets: [], recent: [
                        { at_ms: 20000, url: frameAsset + '20.webp' },
                        ...(latestAt ? [{ at_ms: latestAt, url: frameAsset + '51.webp' }] : []),
                    ], frame_url_template: frameImage + '{at_ms}' } });
            }
            if (u.pathname === '/v1/timelines/' + switchedOid) {
                return json(res, { object_id: switchedOid, ranges: [], gaps: [], markers: [], frames: { status: 'pending' } });
            }
            if (u.pathname === '/v1/frames/' + oid + '/image' || u.pathname.startsWith(frameAsset)) {
                res.writeHead(200, { 'Content-Type': 'image/webp' });
                return res.end(frame);
            }
            return json(res, { error: 'not found' }, 404);
        });
        const publicBase = 'https://127.0.0.1:' + await listen(mediaPublic);
        const mediaInternal = http.createServer((req, res) => {
            const given = new URL(req.url, 'http://127.0.0.1');
            const v = /^\/api\/v1\/live\/vods\/(\d+)$/.exec(given.pathname);
            if (given.pathname.startsWith('/api/v2/')) deniedV2++;
            if (!v) return json(res, { error: 'unknown fixture path' }, 404);
            const id = Number(v[1]), row = rows.get(id);
            if (given.searchParams.get('fresh') === '1' && given.searchParams.get('frames') === '1') {
                thinReads.push(id);
                if (!row || row.visibility !== 'public' || row.audience !== 'public') return json(res, {}, 404);
                const projected = { id, is_recording: true, visibility: 'public' };
                if (id === 31) projected.id = 53;    // response does not bind the requested VOD
                if (id === 32) projected.object_id = 'wrong';
                if (![27, 32].includes(id)) projected.object_id = id === 35 ? switchedOid : oid;
                // An older snapshot may have the object field but is not a fresh authority read.
                if (id !== 30) res.setHeader('x-ov-fresh-read', '1');
                return setTimeout(() => json(res, projected), 15);
            }
            v1Reads.push(id);
            return row ? json(res, { id, ...row }) : json(res, { error: 'VOD not found' }, 404);
        });

        process.env.MEDIA_URL = 'http://127.0.0.1:' + await listen(mediaInternal);
        process.env.MEDIA_PUBLIC_URL = publicBase;
        process.env.MEDIA_APP_ID = 'live';
        delete process.env.OV_OAUTH_CLIENT_SECRET;
        const db = require('../server/db/database');
        db.getStreamById = async () => ({ id: 41, user_id: 7 });
        const recorder = require('../server/streaming/recorder');
        recorder.getActiveRecording = id => id === 41 ? { vodId: activeVodId, startedAt: Date.now() - 60000 } : null;
        const app = express();
        app.use((req, _res, next) => { if (req.get('x-test-owner') === '1') req.user = { id: 7 }; next(); });
        app.use('/api/vods', require('../server/media-proxy/vods'));
        app.get('/api/streams/41/history', (_req, res) => res.json({ now_sec: 60, parts: [{ part: 1, vod_id: activeVodId, at: 0, end: null, recording: true, src: null, hls: false }] }));
        app.get('/', (_req, res) => res.type('html').send(html));
        app.get('/shared/ov-timeline.js', (_req, res) => res.sendFile(path.join(root, 'node_modules', 'openvibe-shared', 'ov-timeline.js')));
        app.use(express.static(path.join(root, 'public')));
        const liveBase = 'http://127.0.0.1:' + await listen(http.createServer(app));
        const get = async (id, owner = false) => {
            const res = await fetch(liveBase + '/api/vods/' + id + '/live-info', owner ? { headers: { 'x-test-owner': '1' } } : {});
            return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
        };

        delete process.env.LIVE_DVR_FRAMES_ENABLED;
        const off = await get(25);
        assert.strictEqual(off.body.frames_url, null, 'flag off never advertises frames');
        assert.strictEqual(off.body.seekable, true, 'flag off preserves ordinary metadata');
        assert.strictEqual(thinReads.length, 0, 'flag off never calls thin Media authority');
        process.env.LIVE_DVR_FRAMES_ENABLED = '1';
        browser = await h.launch({ tmpDir: tmp, args: ['--ignore-certificate-errors', '--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const ctx = await browser.newContext();
        const page = await h.openPage(browser, ctx, { width: 1280, height: 900 });
        await page.goto(liveBase + '/', { maxMs: 10000 });
        const pub = await get(25);
        assert.strictEqual(pub.status, 200);
        await page.evaluate(`(async () => {
            window.api = async path => {
                const res = await fetch('/api' + path);
                if (!res.ok) throw { status: res.status };
                return res.json();
            };
            document.getElementById('ch-live-area').style.display = 'block';
            document.querySelector('.video-placeholder').style.display = 'none';
            playerType = 'webrtc';
            await initDVR({ id: 41, started_at: new Date(Date.now() - 60000).toISOString() });
            clearTimeout(dvrState.pollTimer);
            await pollDVR(41);
            clearTimeout(dvrState.pollTimer);
            dvrState.serverNowAt = Infinity;
        })()`);
        const coords = await page.evaluate('(' + layout.toString() + ')()');
        assert.ok(coords.width > 200, 'the live DVR seek-bar is visible');
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: coords.x, y: coords.y });
        const expectedIndex = publicBase + '/v1/timelines/' + oid;
        assert.strictEqual(pub.body.frames_url, expectedIndex, 'live-info must project the connected visible VOD through fresh thin Media authority; old answer was null');
        const beforeCoalesce = thinReads.length;
        const listeners = await Promise.all(Array.from({ length: 6 }, () => get(25)));
        assert.ok(listeners.every(r => r.body.frames_url === publicBase + '/v1/timelines/' + oid));
        assert.strictEqual(thinReads.length - beforeCoalesce, 1, 'concurrent viewers share only the in-flight thin lookup');
        await get(25);
        assert.strictEqual(thinReads.length - beforeCoalesce, 2, 'positive authority is never cached after the lookup settles');
        await h.eventually(async () => {
            await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: coords.x + 1, y: coords.y });
            const s = await page.evaluate('(' + pageRead.toString() + ')()');
            assert.ok(s.active && s.seekable && !s.hidden && !s.glyph && s.background.includes('/v1/frames/' + oid + '/image?at_ms=20000'), JSON.stringify(s));
            assert.strictEqual(s.framesUrl, expectedIndex);
        }, { timeout: 7000 });
        const decoded = await page.evaluate(`(async () => {
            const thumb = document.querySelector('.dvr-preview-thumb');
            const url = getComputedStyle(thumb).backgroundImage.slice(4, -1).replace(/^["']|["']$/g, '');
            const image = new Image(); image.src = url;
            await image.decode();
            return [image.naturalWidth, image.naturalHeight];
        })()`);
        assert.deepEqual(decoded, [640, 360], 'the actual background URL decodes to the fixture image, not the placeholder glyph');
        const viewport = await page.evaluate('({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio })');
        assert.deepEqual(viewport, { width: 1280, height: 900, dpr: 1 });
        console.log('live-dvr-frame-index-chrome: rendered 1280×900 at DPR 1; decoded image 640×360');

        assert.ok(browserReads.some(r => r.path === '/v1/frames/' + oid + '/image' && r.query === '?at_ms=20000'));
        assert.ok(browserReads.every(r => !r.authorization && !r.cookie), 'the public Media fetch and image carry no caller credentials');

        const poll = () => page.evaluate('pollDVR(41).then(() => clearTimeout(dvrState.pollTimer))');
        const read = () => page.evaluate('(' + pageRead.toString() + ')()');
        const hover = (fraction) => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: coords.left + coords.width * fraction, y: coords.y });
        await hover(40 / 60);
        assert.ok((await read()).glyph, 'the real bar shows no image in Metadata’s restart gap');
        const initialIndexReads = browserReads.filter(r => r.path === '/v1/timelines/' + oid).length;
        await poll();
        assert.strictEqual(browserReads.filter(r => r.path === '/v1/timelines/' + oid).length, initialIndexReads,
            'a poll before the 20s window does not refetch a ready index');
        latestAt = 51000;
        // Move only the last-read time past the poll threshold; the normal Live poll must cause the GET.
        await page.evaluate('dvrState.framesReadAt = Date.now() - 20001');
        await poll();
        await h.eventually(async () => {
            await hover(51 / 60);
            const found = await read();
            assert.ok(!found.glyph && found.background.includes(frameImage + '51000'), JSON.stringify(found));
            assert.strictEqual(found.framesUrl, expectedIndex, 'new sample came from the same physical object URL');
        }, { timeout: 7000 });
        assert.strictEqual(browserReads.filter(r => r.path === '/v1/timelines/' + oid).length, initialIndexReads + 1);

        await page.evaluate('dvrState.framesExpiresAt = performance.now() - 1');
        await hover(53 / 60);
        assert.ok((await read()).glyph, 'the player cannot show an image after its 20s proof window elapsed');

        const initialRefCount = thinReads.length;
        for (const [id, owner, status] of [[26, false, 404], [26, true, 200], [28, false, 200], [29, false, 200], [33, false, 404], [34, false, 200], [36, false, 200], [37, false, 200], [38, false, 200], [999, false, 404]]) {
            const out = await get(id, owner);
            assert.strictEqual(out.status, status, 'visibility/finished/missing result for ' + id);
            assert.ok(!out.body.frames_url, 'no public Media frame reference for ' + id);
            assert.ok(/(?:^|,\s*)no-store(?:$|,)/.test(out.cache || ''), 'no cached authority answer for ' + id);
        }
        assert.strictEqual(thinReads.length, initialRefCount, 'nonpublic, completed or missing VODs do not resolve an object');
        for (const id of [27, 30, 31, 32]) {
            const out = await get(id);
            assert.strictEqual(out.body.frames_url, null);
            assert.ok(out.body.seekable && out.body.dvr_hls === publicBase + '/v/' + id + '/dvr.m3u8', 'optional frame failure does not change regular DVR');
        }
        rows.get(25).audience = 'people';
        assert.strictEqual((await get(25)).body.frames_url, null, 'Sharing-only demotion invalidates discovery despite the warm public bulk metadata');
        await poll();
        await hover(22 / 60);
        const cleared = await page.evaluate('(' + pageRead.toString() + ')()');
        assert.ok(cleared.glyph && cleared.framesUrl === null, 'revocation removes the in-memory frame index and old hover image');
        assert.ok(thinReads.filter(id => id === 25).length >= 4, 'browser authority stays fresh despite the stream route cache');
        assert.ok(v1Reads.length > 0 && deniedV2 === 0, 'legacy playback and thin authority use only the real Media v1 tenant route');
        rows.get(25).audience = 'public';
        await poll();
        await h.eventually(async () => {
            await hover(50 / 60);
            assert.ok(!(await read()).glyph, 'the freshly reauthorized old part produced its own image again');
        }, { timeout: 7000 });
        activeVodId = 35;
        await poll();
        await h.eventually(async () => assert.ok(browserReads.some(r => r.path === '/v1/timelines/' + switchedOid)), { timeout: 7000 });
        await hover(30 / 60);
        const swapped = await read();
        assert.strictEqual(swapped.framesUrl, publicBase + '/v1/timelines/' + switchedOid);
        assert.ok(swapped.glyph && swapped.background === 'none', 'switch to a pending child cannot display any earlier part frame');
        assert.ok(browserReads.every(r => !r.authorization && !r.cookie), 'the refresh and source change sent no credentials either');
        const stranded = await page.evaluate(`(async () => {
            const original = window.api;
            let began;
            const waiting = new Promise(resolve => { began = resolve; });
            let finish;
            window.api = path => path === '/vods/35/live-info'
                ? new Promise(resolve => { finish = resolve; began(); }) : original(path);
            const stale = pollDVR(41);
            await waiting;
            await initDVR({ id: 42, started_at: new Date(Date.now() - 3000).toISOString() });
            clearTimeout(dvrState.pollTimer);
            dvrState.pollTimer = null;
            finish({ frames_url: ${JSON.stringify(expectedIndex)}, duration: 60, seekable: true });
            await stale;
            return { url: dvrState.framesUrl, vod: dvrState.vodId, timer: dvrState.pollTimer };
        })()`);
        assert.deepEqual(stranded, { url: null, vod: null, timer: null }, 'a reply from the old stream cannot reopen frames or restart its polling loop');
        await page.close();
        await ctx.dispose();
        console.log('live-dvr-frame-index-chrome: real API, decoded 640×360 hover, bounded same-object growth, gap, revocation, part swap and normal DVR');
    } finally {
        await browser?.close().catch(() => {});
        await Promise.all(httpHosts.map(s => new Promise(ok => { s.closeAllConnections?.(); s.close(ok); })));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
