'use strict';

/*
 * LIVE_MEDIA_PLANE (docs/media-plane.md) with the plane away, and the way back with drain, in real Chrome against a
 * real media plane and a real Live (test/helpers/media-plane-live.js). Out of media-plane-restart.test.js, whose
 * helpers it shares (test/helpers/media-plane-scene.js), so that neither process comes near the runner's 120 s limit.
 *
 *   node test/media-plane-away-drain.test.js      (skipped without Chrome or a mediasoup worker)
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const harness = require('openvibe-shared/browser-harness');
const { fakeMedia, startLive, stopLive, startPlane, servePages, freePort, sleep, vp8PayloadType, BROWSER_ARGS } = require('./helpers/media-plane-scene');
const mediasoup = require('mediasoup');

// The plane away, with processes (docs/media-plane.md). The switch is on and no plane was ever started: a WHIP stream
// (A) starts on Live's own worker, in the upper half of the RTP range, and is recorded; /api/ready is 200, degraded,
// `media_plane` away (not_running). The plane starts late: Live attaches, A stays on Live's worker with no gap in its
// picture or its recording, and the next stream (B) goes to the plane, in the lower half. The plane is killed in the
// middle: A never notices; B's publisher comes back with a new offer (as an encoder does after a restart of Live), is
// answered at once by Live's own worker, on the same stream row. One log line at each change, not one per try.
async function planeAwayScenario({ tmp, browser, pageUrl, vp8 }) {
    const port = await freePort();
    const mediaFake = await fakeMedia();
    const origin = `http://127.0.0.1:${port}`;
    const work = fs.mkdtempSync(path.join(tmp, 'away-'));
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(work, 'data'), INDEXNOW_KEY: '',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46300', MEDIASOUP_MAX_PORT: '46399',
        MEDIA_URL: mediaFake.url, VOD_AUDIO_WAIT_MS: '500', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: '1', LIVE_MEDIA_PLANE_SOCKET: path.join(work, 'plane.sock'), LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'), NODE_ENV: 'test',
    };
    const live = startLive({ ...env, SEED: '5', SEED_TWO: '1' }, 'away: first start');
    const pageA = await harness.openPage(browser, await browser.newContext());
    const pageB = await harness.openPage(browser, await browser.newContext());
    const ready = async () => { const r = await fetch(`${origin}/api/ready`); const b = await r.json(); return { http: r.status, degraded: b.degraded, sfu: b.checks.sfu.status, plane: { status: b.checks.media_plane.status, error: b.checks.media_plane.error, ...b.checks.media_plane.detail } }; };
    const state = async (id) => (await fetch(`${origin}/fixture/state/${id}`)).json();
    const rtpPort = async (page) => Number(/a=candidate:\S+ \d+ udp \d+ \S+ (\d+)/i.exec(await page.evaluate('__pub.remoteDescription.sdp'))[1]);
    // The recording of one VOD: packets and the longest time without one since t0.
    const vodReport = (id, t0) => {
        const at = (mediaFake.vods.get(id) || { at: [] }).at.filter((t) => t >= t0);
        let gap = at.length ? Date.now() - at[at.length - 1] : Infinity;
        for (let k = 1; k < at.length; k++) gap = Math.max(gap, at[k] - at[k - 1]);
        return { packets: at.length, gap };
    };
    let planeProc = null;
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        const a = first.seeded, b = first.seeded.second;
        const out = { boot: await ready() };
        await pageA.goto(pageUrl, { maxMs: 5000 });
        const goA = await pageA.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(a.agentId)}, ${JSON.stringify(a.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        out.aBefore = await pageA.evaluate('__report(__now() - 1000)');
        out.aPort = await rtpPort(pageA);
        for (let i = 0; i < 100 && vodReport(1, 0).packets < 60; i++) await sleep(200);
        out.recBefore = vodReport(1, Date.now() - 1000);
        out.withA = await ready();
        out.aWas = await state(a.agentId);

        // The plane starts late.
        const t0 = await pageA.evaluate('__now()'), t0ms = Date.now();
        planeProc = await startPlane(env);
        for (let i = 0; i < 60 && !(await ready()).plane.attached; i++) await sleep(100);
        out.attached = await ready();
        await pageB.goto(pageUrl, { maxMs: 5000 });
        await pageB.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(b.agentId)}, ${JSON.stringify(b.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        out.bBefore = await pageB.evaluate('__report(__now() - 1000)');
        out.bPort = await rtpPort(pageB);
        out.both = await ready();
        out.bWas = await state(b.agentId);
        out.aAcrossAttach = await pageA.evaluate(`__report(${t0})`);
        out.recAcrossAttach = vodReport(1, t0ms);

        // The plane is killed in the middle, with B on it.
        const t1 = await pageA.evaluate('__now()'), t1ms = Date.now();
        await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGKILL'); });
        planeProc = null;
        await sleep(300);
        out.lost = await ready();
        out.bLost = await state(b.agentId);
        await pageB.evaluate('__pub.close(); __view.close()');
        const back = Date.now();
        const goB = await pageB.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(b.agentId)}, ${JSON.stringify(b.ticket)}, ${vp8})`, 40000);
        out.bBackMs = Date.now() - back;
        await sleep(1500);
        out.bAfter = await pageB.evaluate('__report(__now() - 1000)');
        out.bPort2 = await rtpPort(pageB);
        out.bNow = await state(b.agentId);
        await sleep(3000);   // more of the plane asked again every 2 s
        // B's recording: Media gets its RTP again from Live's own worker (any VOD but A's).
        out.recB = [...mediaFake.vods.keys()].filter((id) => id !== 1).map((id) => vodReport(id, back + 1500)).reduce((x, y) => (y.packets > x.packets ? y : x), { packets: 0 });
        out.aAcrossKill = await pageA.evaluate(`__report(${t1})`);
        out.recAcrossKill = vodReport(1, t1ms);
        out.after = await ready();
        out.aNow = await state(a.agentId);
        const del = (go, ticket) => fetch(new URL(go.whip, origin), { method: 'DELETE', headers: { Authorization: `Bearer ${ticket}` } }).then((r) => r.status);
        out.deleteA = await del(goA, a.ticket);
        out.deleteB = await del(goB, b.ticket);
        out.log = live.log();
        return out;
    } finally {
        mediaFake.close();
        for (const page of [pageA, pageB]) {
            await page.evaluate('window.__pub && __pub.close(); window.__view && __view.close()').catch(() => {});
            await page.close();
        }
        await stopLive(live, 'SIGTERM');
        if (planeProc) await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
    }
}

// LIVE_MEDIA_PLANE=drain with processes (docs/media-plane.md, The way back): a WHIP stream (A) on the plane; Live is
// restarted with drain. A is carried on by the plane with no gap, a new stream (B) starts on Live's own worker, and
// /api/ready says drain with { plane: 1, live: 1 }. A ends: { plane: 0, live: 1 }, so the plane can be stopped; it is,
// and B goes on without a gap.
async function drainScenario({ tmp, browser, pageUrl, vp8 }) {
    const port = await freePort();
    const mediaFake = await fakeMedia();
    const origin = `http://127.0.0.1:${port}`;
    const work = fs.mkdtempSync(path.join(tmp, 'drain-'));
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(work, 'data'), INDEXNOW_KEY: '',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46300', MEDIASOUP_MAX_PORT: '46399',
        MEDIA_URL: mediaFake.url, VOD_AUDIO_WAIT_MS: '500', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: '1', LIVE_MEDIA_PLANE_SOCKET: path.join(work, 'plane.sock'), LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'), NODE_ENV: 'test',
    };
    let planeProc = await startPlane(env);
    let live = startLive({ ...env, SEED: '5', SEED_TWO: '1' }, 'drain: first start');
    const pageA = await harness.openPage(browser, await browser.newContext());
    const pageB = await harness.openPage(browser, await browser.newContext());
    const ready = async () => { const b = await (await fetch(`${origin}/api/ready`)).json(); return { sfu: b.checks.sfu.status, plane: { status: b.checks.media_plane.status, ...b.checks.media_plane.detail } }; };
    const rtpPort = async (page) => Number(/a=candidate:\S+ \d+ udp \d+ \S+ (\d+)/i.exec(await page.evaluate('__pub.remoteDescription.sdp'))[1]);
    const del = (go, ticket) => fetch(new URL(go.whip, origin), { method: 'DELETE', headers: { Authorization: `Bearer ${ticket}` } }).then((r) => r.status);
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        const a = first.seeded, b = first.seeded.second;
        const out = {};
        await pageA.goto(pageUrl, { maxMs: 5000 });
        const goA = await pageA.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(a.agentId)}, ${JSON.stringify(a.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        out.aPort = await rtpPort(pageA);
        out.on = await ready();

        // Live restarted with drain.
        const t0 = await pageA.evaluate('__now()');
        await stopLive(live, 'SIGTERM');
        live = startLive({ ...env, LIVE_MEDIA_PLANE: 'drain' }, 'drain: start with drain');
        assert.equal((await live.ready).ready, true, live.log());
        out.drain = await ready();
        await pageB.goto(pageUrl, { maxMs: 5000 });
        const goB = await pageB.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(b.agentId)}, ${JSON.stringify(b.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        out.bPort = await rtpPort(pageB);
        out.bBefore = await pageB.evaluate('__report(__now() - 1000)');
        out.both = await ready();
        out.aAcross = await pageA.evaluate(`__report(${t0})`);

        // A ends: nothing is left on the plane, which is then stopped. B goes on.
        out.deleteA = await del(goA, a.ticket);
        await sleep(500);
        out.aEnded = await ready();
        const t1 = await pageB.evaluate('__now()');
        await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
        planeProc = null;
        await sleep(2000);
        out.bAcross = await pageB.evaluate(`__report(${t1})`);
        out.after = await ready();
        out.deleteB = await del(goB, b.ticket);
        out.log = live.log();
        return out;
    } finally {
        mediaFake.close();
        for (const page of [pageA, pageB]) {
            await page.evaluate('window.__pub && __pub.close(); window.__view && __view.close()').catch(() => {});
            await page.close();
        }
        await stopLive(live, 'SIGTERM');
        if (planeProc) await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
    }
}

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) return console.log('media-plane-away-drain: skipped (no Chrome)');
    if (!fs.existsSync(mediasoup.workerBin)) return console.log('media-plane-away-drain: skipped (no mediasoup worker)');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-plane-'));
    const server = await servePages();
    const pageUrl = server.url;
    let browser;
    try {
        browser = await harness.launch({ tmpDir: tmp, args: BROWSER_ARGS });
        const vp8 = await vp8PayloadType();

        // The plane away: never started, started late, killed in the middle (docs/media-plane.md).
        const away = await planeAwayScenario({ tmp, browser, pageUrl, vp8 });
        const seenAway = JSON.stringify({ ...away, log: undefined });
        const upper = (p) => p >= 46350 && p <= 46399, lower = (p) => p >= 46300 && p <= 46349;
        assert.deepEqual([away.boot.http, away.boot.sfu, away.boot.plane.status, away.boot.plane.error, away.boot.plane.attached, away.boot.plane.streams],
            [200, 'ok', 'fail', 'away: not_running', false, { plane: 0, live: 0 }], `no plane: degraded, never down, and the SFU is up: ${seenAway}`);
        assert.ok(away.boot.degraded.includes('media_plane'));
        assert.ok(away.aBefore.frames > 10 && away.aBefore.gap < 500, `no plane: the stream plays on Live's own worker: ${seenAway}`);
        assert.ok(upper(away.aPort), `Live's own worker takes the upper half of the RTP range: ${away.aPort}`);
        assert.ok(away.recBefore.packets > 10 && away.recBefore.gap < 500, `no plane: the stream is recorded: ${seenAway}`);
        assert.deepEqual(away.withA.plane.streams, { plane: 0, live: 1 });
        assert.deepEqual([away.attached.plane.status, away.attached.plane.attached, away.attached.plane.streams], ['ok', true, { plane: 0, live: 1 }], `the plane started late is attached: ${seenAway}`);
        assert.ok(Date.parse(away.attached.plane.since) && !away.attached.degraded.includes('media_plane'));
        assert.ok(lower(away.bPort), `a stream begun after the attach is on the plane, in the lower half: ${away.bPort}`);
        assert.ok(away.bBefore.frames > 10 && away.bBefore.gap < 500, `B plays on the plane: ${seenAway}`);
        assert.deepEqual(away.both.plane.streams, { plane: 1, live: 1 }, 'each worker holds its stream');
        assert.equal(away.aAcrossAttach.pub, 'connected');
        assert.ok(away.aAcrossAttach.frames > 60 && away.aAcrossAttach.gap <= 500, `A goes on through the plane's arrival with no gap: ${seenAway}`);
        assert.ok(away.recAcrossAttach.packets > 60 && away.recAcrossAttach.gap <= 500, `A's recording goes on through the plane's arrival with no gap: ${seenAway}`);
        assert.deepEqual([away.lost.http, away.lost.sfu, away.lost.plane.attached, away.lost.plane.streams], [200, 'ok', false, { plane: 0, live: 1 }], `the plane killed: degraded, never down: ${seenAway}`);
        assert.match(away.lost.plane.error, /^away: (lost|not_running)$/);
        assert.deepEqual([away.bLost.live, away.bLost.publishing], [true, false], 'the plane\'s stream stays live while its publisher comes back');
        assert.ok(away.bBackMs < 10000, `B's publisher is answered at once by Live's own worker: ${away.bBackMs} ms`);
        assert.ok(upper(away.bPort2), `B is back on Live's own worker: ${away.bPort2}`);
        assert.ok(away.bAfter.frames > 10 && away.bAfter.gap < 500, `B plays again: ${seenAway}`);
        assert.deepEqual([away.bNow.live, away.bNow.publishing, away.bNow.stream], [true, true, away.bWas.stream], 'B keeps its stream row, number and start time');
        assert.ok(away.recB.packets > 30, `B's recording reaches Media again from Live's own worker: ${seenAway}`);
        assert.equal(away.aAcrossKill.pub, 'connected');
        assert.ok(away.aAcrossKill.frames > 60 && away.aAcrossKill.gap <= 500, `A never notices the plane die: ${seenAway}`);
        assert.ok(away.recAcrossKill.packets > 60 && away.recAcrossKill.gap <= 500, `A's recording never notices either: ${seenAway}`);
        assert.deepEqual(away.after.plane.streams, { plane: 0, live: 2 });
        assert.deepEqual(away.aNow.stream, away.aWas.stream, 'A keeps its row through it all');
        assert.deepEqual([away.deleteA, away.deleteB], [200, 200], 'both publishers\' DELETEs reach their sessions');
        const awayLines = away.log.split('\n').filter((l) => /media plane away/.test(l));
        assert.equal(awayLines.length, 2, `one log line at each change, not one per try:\n${awayLines.join('\n')}`);
        assert.match(awayLines[0], /away \(not_running\)/);
        assert.match(awayLines[1], /away \(lost\)/);
        assert.match(away.log, /media plane attached .*1 stay on Live's own worker until they end/);
        console.log(`media-plane-away-drain: plane away: A on Live's own worker (port ${away.aPort}) through the plane's late start (longest gap ${away.aAcrossAttach.gap} ms, recording ${away.recAcrossAttach.gap} ms) and its kill (${away.aAcrossKill.gap} ms); B on the plane (port ${away.bPort}), back on Live's worker (port ${away.bPort2}) ${away.bBackMs} ms after a new offer`);

        // The way back while streams run: Live restarted with drain.
        const drain = await drainScenario({ tmp, browser, pageUrl, vp8 });
        const seenDrain = JSON.stringify({ ...drain, log: undefined });
        assert.ok(lower(drain.aPort), `A is on the plane: ${seenDrain}`);
        assert.deepEqual([drain.on.plane.switch, drain.on.plane.streams], ['on', { plane: 1, live: 0 }], seenDrain);
        assert.deepEqual([drain.drain.plane.switch, drain.drain.plane.attached, drain.drain.plane.streams], ['drain', true, { plane: 1, live: 0 }],
            `Live restarted with drain attaches and keeps the plane's stream: ${seenDrain}`);
        assert.equal(drain.aAcross.pub, 'connected');
        assert.ok(drain.aAcross.frames > 60 && drain.aAcross.gap <= 500, `A goes on through the restart with drain, no gap: ${seenDrain}`);
        assert.ok(upper(drain.bPort), `draining, a new stream starts on Live's own worker: ${seenDrain}`);
        assert.ok(drain.bBefore.frames > 10 && drain.bBefore.gap < 500, `B plays on Live's own worker: ${seenDrain}`);
        assert.deepEqual(drain.both.plane.streams, { plane: 1, live: 1 }, seenDrain);
        assert.equal(drain.deleteA, 200);
        assert.deepEqual(drain.aEnded.plane.streams, { plane: 0, live: 1 }, `A ended: nothing left on the plane, it can be stopped: ${seenDrain}`);
        assert.equal(drain.bAcross.pub, 'connected');
        assert.ok(drain.bAcross.frames > 30 && drain.bAcross.gap <= 500, `the plane stopped: B goes on with no gap: ${seenDrain}`);
        assert.deepEqual([drain.after.sfu, drain.after.plane.switch, drain.after.plane.attached, drain.after.plane.streams], ['ok', 'drain', false, { plane: 0, live: 1 }], seenDrain);
        assert.equal(drain.deleteB, 200);
        assert.match(drain.log, /media plane attached .*new streams go to Live's own worker \(draining\)/);
        console.log(`media-plane-away-drain: drain: A carried on by the plane through Live's restart with drain (longest gap ${drain.aAcross.gap} ms); B on Live's own worker (port ${drain.bPort}); A ended, the plane stopped, B went on (longest gap ${drain.bAcross.gap} ms)`);
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
