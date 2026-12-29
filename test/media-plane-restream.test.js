'use strict';

/*
 * LIVE_MEDIA_PLANE, step 3 (docs/media-plane.md): the media plane runs a restream's FFmpeg for Live and keeps it while
 * Live is gone. No browser and no mediasoup worker (test/helpers/media-plane-no-worker.js): a real plane process, Live's
 * real client (server/media-plane/client.js), a real FFmpeg and a fake destination that takes only its key
 * (test/helpers/media-plane-restream.js). Live lets go of the plane (a deploy's SIGTERM) and then vanishes without a
 * word (SIGKILL): the destination gets the stream from the one process with the same pid and no gap over 500 ms, and
 * the next Live finds it, sending. Live stops it and hears it end; one that ends while no Live is attached is listed as
 * ended, with its exit code, until Live closes it. The plane runs nothing but its own ffmpeg (Live names the program,
 * never a path), writes the SDP itself and removes
 * it, and the stream key is in nothing it prints or answers. The full restart, from a real WHIP publisher through
 * Live's restream manager, is test/media-plane-restart.test.js.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Plane, SDP_ARG } = require('../server/media-plane/client');
const { fakeDestination, askPlane } = require('./helpers/media-plane-restream');

const REPO = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    if (spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status !== 0) return console.log('media-plane-restream: skipped (no ffmpeg)');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-plane-restream-'));
    const env = { ...process.env, DATA_DIR: tmp, LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, 'plane.sock'),
        LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex') };
    const key = `live_${crypto.randomBytes(12).toString('hex')}`;
    const dest = await fakeDestination(key);
    const planeProc = spawn(process.execPath, ['-r', path.join(__dirname, 'helpers', 'media-plane-no-worker.js'), path.join(REPO, 'server', 'media-plane', 'server.js')],
        { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    planeProc.stdout.on('data', (d) => { out += d; });
    planeProc.stderr.on('data', (d) => { out += d; });
    const attach = async () => { const p = new Plane({ file: env.LIVE_MEDIA_PLANE_SOCKET, secret: env.LIVE_MEDIA_PLANE_SECRET }); await p.attach(); return p; };
    const held = async (live) => (await live.snapshot()).filter((o) => o._t === 'process');
    try {
        for (let i = 0; i < 200 && !/ready on/.test(out); i++) await sleep(50);
        assert.match(out, /ready on/, `the media plane did not start\n${out}`);
        let live = await attach();
        assert.ok(live.can.includes('restream'), 'the plane says it runs restreams');
        // Live names one of the plane's programs; no path from Live is run, not even one that ends in ffmpeg.
        await assert.rejects(live.request('spawn', { id: crypto.randomUUID(), program: '/bin/sh', args: ['-c', 'true'] }), /ffmpeg only/);
        fs.writeFileSync(path.join(tmp, 'ffmpeg'), '#!/bin/sh\ntouch "$0.ran"\n', { mode: 0o755 });
        await assert.rejects(live.request('spawn', { id: crypto.randomUUID(), bin: path.join(tmp, 'ffmpeg'), args: [] }), /ffmpeg only/);
        await assert.rejects(live.request('spawn', { id: crypto.randomUUID(), program: path.join(tmp, 'ffmpeg'), args: [] }), /ffmpeg only/);
        assert.equal(fs.existsSync(path.join(tmp, 'ffmpeg.ran')), false, 'a path that ends in ffmpeg is not run');

        // A restream: FFmpeg pushes to the destination with its key on the address, as restream-manager.js builds it.
        const proc = live.spawn({ program: 'ffmpeg', appData: { restream: { streamId: 1, destId: 2, platform: 'custom' } }, args: [
            '-hide_banner', '-progress', 'pipe:1', '-stats_period', '1', '-loglevel', 'warning', '-re', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=30',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '30', '-flush_packets', '1', '-rtmp_live', 'live', '-f', 'flv', `${dest.url}/${key}`] });
        let progress = '';
        proc.stdout.on('data', (d) => { progress += d; });
        for (let i = 0; i < 150 && !(dest.report(Date.now() - 500).chunks > 10 && /frame=[1-9]/.test(progress)); i++) await sleep(100);
        const pid = proc.pid;
        assert.ok(pid > 0, 'Live knows the process id');
        assert.match(progress, /frame=[1-9]/, 'Live hears FFmpeg\'s progress (its live signal)');
        assert.equal(proc.state, 'sending', 'Live hears that it sends');
        assert.deepEqual(dest.pushers(), [pid], 'one FFmpeg pushes to the destination');
        const t0 = Date.now();

        live.close();                                // a deploy: Live lets go of the plane
        await sleep(700);
        const heard = await askPlane(env);           // while no Live is attached
        assert.deepEqual(heard.list.filter((o) => o.t === 'process').map((o) => [o.pid, o.state, o.args]), [[pid, 'sending', undefined]],
            'the plane lists the FFmpeg, sending, without its arguments');
        assert.equal(heard.raw.includes(key), false, 'the key is in nothing the plane answers or sends');
        const crashed = await attach();              // a crash: a Live that vanishes without a word
        crashed.socket.destroy();
        await sleep(700);
        live = await attach();
        const [carried, ...more] = await held(live);
        carried.release();   // watched from here on, as Live's adoption does (an end heard before waits for this)
        assert.deepEqual(more, [], 'exactly one process');
        assert.deepEqual([carried.pid, carried.state, carried.appData.restream.destId], [pid, 'sending', 2], 'the next Live finds the same FFmpeg, sending, and whose it is');
        await sleep(1000);
        const report = dest.report(t0);
        assert.ok(report.chunks > 30 && report.gap <= 500, `the destination gets the stream with no gap over 500 ms: ${JSON.stringify(report)}`);
        assert.equal(report.connections, 1, 'the destination never saw a second publisher');
        assert.deepEqual(dest.pushers(), [pid], 'the same process, and only it, afterwards');

        // Live stops it and hears it end; the plane forgets it.
        const ended = new Promise((resolve) => carried.once('close', (code, signal) => resolve({ code, signal })));
        assert.equal(carried.kill('SIGTERM'), true);
        const how = await ended;
        assert.ok(how.signal === 'SIGTERM' || how.code === 255, `it ended for the SIGTERM: ${JSON.stringify(how)}`);
        await sleep(200);
        assert.deepEqual(dest.pushers(), [], 'no FFmpeg is left');
        assert.deepEqual(await held(live), [], 'the plane forgot it');

        // One that ends while no Live is attached: the next Live hears how it ended, then closes it.
        const short = live.spawn({ program: 'ffmpeg', appData: { restream: { streamId: 1, destId: 3 } },
            args: ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=0.2', '-f', 'null', '-'] });
        for (let i = 0; i < 50 && !short.pid; i++) await sleep(20);
        live.close();
        await sleep(1500);
        live = await attach();
        const [gone] = await held(live);
        assert.deepEqual([gone && gone.state, gone && gone.exitCode], ['ended', 0], 'an FFmpeg that ended while Live was away is listed as ended, with its code');
        gone.close();
        await sleep(100);
        assert.deepEqual(await held(live), [], 'once Live closes it, it is gone');

        // The SDP of a WebRTC restream: the plane writes it (0600) in its own /tmp at SDP_ARG and removes it at the end.
        const sdp = ['v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=x', 'c=IN IP4 127.0.0.1', 't=0 0', 'm=video 46990 RTP/AVP 101', 'a=rtpmap:101 VP8/90000', ''].join('\r\n');
        const reader = live.spawn({ program: 'ffmpeg', sdp, appData: { restream: { streamId: 1, destId: 4 } },
            args: ['-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file,rtp,udp', '-i', SDP_ARG, '-f', 'null', '-'] });
        for (let i = 0; i < 50 && !reader.pid; i++) await sleep(20);
        const file = path.join(os.tmpdir(), `openvibe-plane-${reader.id}.sdp`);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the plane wrote the SDP for its FFmpeg');
        assert.equal(fs.readFileSync(`/proc/${reader.pid}/cmdline`, 'utf8').split('\0').includes(file), true, 'FFmpeg reads it there');
        const readerEnded = new Promise((resolve) => reader.once('close', resolve));
        reader.kill('SIGKILL');
        await readerEnded;
        await sleep(100);
        assert.equal(fs.existsSync(file), false, 'the SDP is removed when FFmpeg ends');

        live.close();
        assert.equal(out.includes(key), false, 'the key is in no line the plane printed');
        assert.match(out, /ffmpeg \d+ started \(stream 1 to destination 2\)/, 'the plane\'s journal names the restream by stream and destination');
        console.log(`media-plane-restream: FFmpeg ${pid} carried through a let-go and a vanished Live, ${report.chunks} chunks, longest gap ${report.gap} ms`);
    } finally {
        dest.close();
        await new Promise((resolve) => { if (planeProc.exitCode !== null) return resolve(); planeProc.once('exit', resolve); planeProc.kill('SIGTERM'); });
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
