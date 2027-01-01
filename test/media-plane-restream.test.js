'use strict';

/*
 * LIVE_MEDIA_PLANE, step 3 (docs/media-plane.md): the media plane runs a restream's FFmpeg for Live and keeps it while
 * Live is gone. No browser and no mediasoup worker (test/helpers/media-plane-no-worker.js): a real plane process, Live's
 * real client (server/media-plane/client.js), a real FFmpeg and a fake destination that takes only its key
 * (test/helpers/media-plane-restream.js). Live lets go of the plane (a deploy's SIGTERM) and then vanishes without a
 * word (SIGKILL): the destination gets the stream from the one process with the same pid, on while no Live is attached, and
 * the next Live finds it, sending. Live stops it and hears it end; one that ends while no Live is attached is listed as
 * ended, with its exit code, until Live closes it. The plane runs nothing but its own ffmpeg (Live names the program,
 * never a path), writes the SDP itself and removes
 * it, and the stream key is in nothing it prints or answers. A speech capture's spool stays at its cap while no Live
 * reads it. A plane killed while its FFmpeg pushes takes that FFmpeg with it at once, freeing the destination's one
 * publish slot. The full restart, from a real WHIP publisher through
 * Live's restream manager, is test/media-plane-restart.test.js.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Plane, SDP_ARG, PROTOCOL, look } = require('../server/media-plane/client');
const { fakeDestination, askPlane } = require('./helpers/media-plane-restream');

const REPO = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Asked until it holds, for up to a minute (a count of short sleeps was a clock that a busy machine outran).
const until = async (cond, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end && !(await cond());) await sleep(50); };

(async () => {
    if (spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status !== 0) return console.log('media-plane-restream: skipped (no ffmpeg)');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-plane-restream-'));
    const env = { ...process.env, DATA_DIR: tmp, LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, 'plane.sock'),
        LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'), AI_HEAR_MAX_SPOOL: '4' };
    const key = `live_${crypto.randomBytes(12).toString('hex')}`;
    const dest = await fakeDestination(key);
    const planeProc = spawn(process.execPath, ['-r', path.join(__dirname, 'helpers', 'media-plane-no-worker.js'), path.join(REPO, 'server', 'media-plane', 'server.js')],
        { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    planeProc.stdout.on('data', (d) => { out += d; });
    planeProc.stderr.on('data', (d) => { out += d; });
    const attach = async () => { const p = new Plane({ file: env.LIVE_MEDIA_PLANE_SOCKET, secret: env.LIVE_MEDIA_PLANE_SECRET }); await p.attach(); return p; };
    const held = async (live) => (await live.snapshot()).filter((o) => o._t === 'process');
    const pushArgs = () => ['-hide_banner', '-progress', 'pipe:1', '-stats_period', '1', '-loglevel', 'warning', '-re', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=30',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '30', '-flush_packets', '1', '-rtmp_live', 'live', '-f', 'flv', `${dest.url}/${key}`];
    // Still running: its /proc entry is there and it is not a zombie waiting to be reaped.
    const running = (p) => { try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${p}/stat`, 'utf8')); } catch { return false; } };
    let orphan = null;
    try {
        await until(() => /ready on/.test(out));
        assert.match(out, /ready on/, `the media plane did not start\n${out}`);
        let live = await attach();
        assert.ok(live.can.includes('restream'), 'the plane says it runs restreams');
        // Live names one of the plane's programs; no path from Live is run, not even one that ends in ffmpeg.
        await assert.rejects(live.request('spawn', { id: crypto.randomUUID(), program: '/bin/sh', args: ['-c', 'true'] }), /ffmpeg only/);
        fs.writeFileSync(path.join(tmp, 'ffmpeg'), '#!/bin/sh\ntouch "$0.ran"\n', { mode: 0o755 });
        await assert.rejects(live.request('spawn', { id: crypto.randomUUID(), program: path.join(tmp, 'ffmpeg'), args: [] }), /ffmpeg only/);
        // A Live one release older (before step 3b) names a path in `bin`: the plane runs its own ffmpeg for it, never
        // that path, and refuses anything that is not ffmpeg.
        await assert.rejects(live.request('spawn', { id: crypto.randomUUID(), bin: '/bin/sh', args: ['-c', 'true'] }), /ffmpeg only/);
        const older = live.spawn({ bin: path.join(tmp, 'ffmpeg'), appData: {}, args: ['-hide_banner', '-version'] });
        const olderEnd = await new Promise((resolve) => older.once('close', (code) => resolve(code)));
        assert.equal(olderEnd, 0, 'an older Live\'s spawn runs the plane\'s ffmpeg');
        assert.equal(fs.existsSync(path.join(tmp, 'ffmpeg.ran')), false, 'a path that ends in ffmpeg is not run');

        // A restream: FFmpeg pushes to the destination with its key on the address, as restream-manager.js builds it.
        // This Live names the program and, for an older plane, the path: a plane that knows `program` ignores `bin`.
        const proc = live.spawn({ program: 'ffmpeg', bin: path.join(tmp, 'ffmpeg'), appData: { restream: { streamId: 1, destId: 2, platform: 'custom' } }, args: pushArgs() });
        let progress = '';
        proc.stdout.on('data', (d) => { progress += d; });
        await until(() => dest.report(Date.now() - 500).chunks > 10 && /frame=[1-9]/.test(progress));
        const pid = proc.pid;
        assert.ok(pid > 0, 'Live knows the process id');
        assert.match(progress, /frame=[1-9]/, 'Live hears FFmpeg\'s progress (its live signal)');
        assert.equal(proc.state, 'sending', 'Live hears that it sends');
        assert.deepEqual(dest.pushers(), [pid], 'one FFmpeg pushes to the destination');
        assert.equal(fs.existsSync(path.join(tmp, 'ffmpeg.ran')), false, 'and it is the plane\'s own ffmpeg, not the path named in `bin`');
        const t0 = Date.now();

        // A look (the health check, the deploy's idle wait) answers in numbers and takes nothing over from the Live.
        let died = false;
        live.once('died', () => { died = true; });
        const where = { file: env.LIVE_MEDIA_PLANE_SOCKET, secret: env.LIVE_MEDIA_PLANE_SECRET };
        const seen = await look(where);
        assert.deepEqual([seen.protocol, seen.attached, seen.idle, seen.held.process, seen.sending], [PROTOCOL, true, false, 1, 1],
            `the look says a Live is attached and one ffmpeg sends: ${JSON.stringify(seen)}`);
        assert.ok(seen.can.includes('restream') && typeof seen.release === 'string' && seen.release.length >= 7, 'its can and its release');
        for (const secret of [key, proc.id, dest.url, env.LIVE_MEDIA_PLANE_SECRET]) assert.equal(JSON.stringify(seen).includes(secret), false, 'no key, id or address in it');
        const cli = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'media-plane-look.js'), '--idle'], { cwd: REPO, env, encoding: 'utf8' });
        assert.equal(cli.status, 1, `--idle fails while somebody is on the plane: ${cli.stdout}${cli.stderr}`);
        assert.match(cli.stdout, /Live attached: yes[\s\S]*1 ffmpeg[\s\S]*somebody is on the plane/);
        assert.equal(cli.stdout.includes(key), false);
        await assert.rejects(look({ ...where, secret: 'y'.repeat(64) }), /without an answer/, 'a wrong secret gets no look');
        await sleep(300);
        assert.equal(died || !live.attached, false, 'the attached Live stays attached');
        assert.equal((await held(live)).length, 1, 'and its requests are answered');

        // While no Live is attached the FFmpeg goes on pushing: after each Live is gone (the plane says so), more of the
        // stream reaches the destination. This was a longest gap of 500 ms over the whole time, and on a busy machine an
        // FFmpeg that never stopped showed 670 ms (12-31); the same pid and one connection say it was never restarted.
        const flowing = () => dest.report(0).chunks;
        const goesOnAlone = async () => {
            await until(async () => !(await look(where)).attached);
            const from = flowing();
            await until(() => flowing() > from + 10);
            assert.ok(flowing() > from + 10, `the FFmpeg goes on pushing while no Live is attached: ${JSON.stringify(dest.report(t0))}`);
        };
        live.close();                                // a deploy: Live lets go of the plane
        await goesOnAlone();
        const heard = await askPlane(env);           // while no Live is attached
        assert.deepEqual(heard.list.filter((o) => o.t === 'process').map((o) => [o.pid, o.state, o.args]), [[pid, 'sending', undefined]],
            'the plane lists the FFmpeg, sending, without its arguments');
        assert.equal(heard.raw.includes(key), false, 'the key is in nothing the plane answers or sends');
        const crashed = await attach();              // a crash: a Live that vanishes without a word
        crashed.socket.destroy();
        await goesOnAlone();
        live = await attach();
        const [carried, ...more] = await held(live);
        carried.release();   // watched from here on, as Live's adoption does (an end heard before waits for this)
        assert.deepEqual(more, [], 'exactly one process');
        assert.deepEqual([carried.pid, carried.state, carried.appData.restream.destId], [pid, 'sending', 2], 'the next Live finds the same FFmpeg, sending, and whose it is');
        const adopted = flowing();
        await until(() => flowing() > adopted + 10);
        const report = dest.report(t0);
        assert.ok(report.chunks > 30 && flowing() > adopted + 10, `the destination gets the stream on, under the next Live too: ${JSON.stringify(report)}`);
        assert.equal(report.connections, 1, 'the destination never saw a second publisher');
        assert.deepEqual(dest.pushers(), [pid], 'the same process, and only it, afterwards');

        // Live stops it and hears it end; the plane forgets it.
        const ended = new Promise((resolve) => carried.once('close', (code, signal) => resolve({ code, signal })));
        assert.equal(carried.kill('SIGTERM'), true);
        const how = await ended;
        assert.ok(how.signal === 'SIGTERM' || how.code === 255, `it ended for the SIGTERM: ${JSON.stringify(how)}`);
        await until(() => !dest.pushers().length);
        assert.deepEqual(dest.pushers(), [], 'no FFmpeg is left');
        assert.deepEqual(await held(live), [], 'the plane forgot it');
        const idle = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'media-plane-look.js'), '--idle'], { cwd: REPO, env, encoding: 'utf8' });
        assert.equal(idle.status, 0, `--idle passes once nobody is on the plane: ${idle.stdout}${idle.stderr}`);
        const none = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'media-plane-look.js'), '--idle'], { cwd: REPO, encoding: 'utf8',
            env: { ...env, LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, 'none.sock') } });
        assert.equal(none.status, 2, 'no plane: neither idle nor busy');

        // One that ends while no Live is attached: the next Live hears how it ended, then closes it.
        const short = live.spawn({ program: 'ffmpeg', appData: { restream: { streamId: 1, destId: 3 } },
            args: ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=0.2', '-f', 'null', '-'] });
        await until(() => short.pid);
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
        await until(() => reader.pid);
        const file = path.join(os.tmpdir(), `openvibe-plane-${reader.id}.sdp`);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the plane wrote the SDP for its FFmpeg');
        assert.equal(fs.readFileSync(`/proc/${reader.pid}/cmdline`, 'utf8').split('\0').includes(file), true, 'FFmpeg reads it there');
        const readerEnded = new Promise((resolve) => reader.once('close', resolve));
        reader.kill('SIGKILL');
        await readerEnded;
        await sleep(100);
        assert.equal(fs.existsSync(file), false, 'the SDP is removed when FFmpeg ends');

        // A speech capture's spool while no Live reads it (step 5, review of #2129): the plane keeps the newest
        // AI_HEAR_MAX_SPOOL (4 here) segments and the one being written, checking every 5 s, and touches nothing else;
        // while a Live is attached it removes nothing (Live keeps the cap as it reads them).
        const spool = path.join(tmp, 'asr', '7');
        fs.mkdirSync(spool, { recursive: true });
        fs.writeFileSync(path.join(spool, 'notes.txt'), 'not a segment');
        const segs = () => fs.readdirSync(spool).filter((n) => /^seg-\d{6}\.wav$/.test(n)).sort();
        const capturing = Date.now();
        live.spawn({ program: 'ffmpeg', appData: { capture: { streamId: 7, kind: 'speech' } }, args: ['-hide_banner', '-loglevel', 'error', '-re',
            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-ac', '1', '-f', 'segment', '-segment_time', '0.25',
            '-segment_format', 'wav', path.join(spool, 'seg-%06d.wav')] });
        // Past one of the plane's 5 s checks, and asked until the capture has written 15 segments (a fixed 5.6 s gave 14 on a
        // busy machine, 12-31): a plane that removed some while a Live is attached never gets there, and the first is there.
        await until(() => Date.now() - capturing > 5600 && segs().length >= 15);
        const attached = segs();
        assert.ok(attached.length >= 15 && attached[0] === 'seg-000000.wav', `with a Live attached the plane removes no segment: ${attached.join(' ')}`);
        live.close();
        // With no Live, asked until the plane has dropped the oldest (and said so) while the capture went on.
        const newest = (list) => list[list.length - 1];
        await until(() => { const now = segs(); return !now.includes(attached[0]) && newest(now) > newest(attached) && /dropped \d+ oldest segment/.test(out); });
        const away = segs();
        assert.ok(away.length >= 5 && away.length <= 30, `with no Live the spool stays near the cap (4, and at most 5 s of new ones): ${away.length}`);
        assert.ok(!away.includes(attached[0]) && away[away.length - 1] > attached[attached.length - 1], `the oldest go, the capture goes on: ${away.join(' ')}`);
        assert.ok(fs.existsSync(path.join(spool, 'notes.txt')), 'nothing but segments is removed');
        assert.match(out, /speech capture of stream 7: no Live reads it, dropped \d+ oldest segment/);
        live = await attach();
        const [speech] = await held(live);
        speech.release();
        const speechEnded = new Promise((resolve) => speech.once('close', resolve));
        speech.kill('SIGKILL');
        await speechEnded;

        // The plane dies (a crash, SIGKILL) while an FFmpeg of it pushes: that FFmpeg ends by itself at once (setpriv's
        // parent-death signal). Before, it went on pushing until systemd's SIGKILL, up to 90 s later, holding the
        // destination's one publish slot, so the restream Live started again was refused.
        const before = dest.report(0).connections;
        const last = live.spawn({ program: 'ffmpeg', appData: { restream: { streamId: 1, destId: 5 } }, args: pushArgs() });
        await until(() => last.pid && dest.pushers().includes(last.pid) && dest.report(Date.now() - 500).chunks > 5);
        orphan = last.pid;
        assert.deepEqual(dest.pushers(), [orphan], 'the plane\'s FFmpeg pushes');
        assert.equal(fs.readFileSync(`/proc/${orphan}/comm`, 'utf8').trim(), 'ffmpeg', 'the same process is ffmpeg itself (setpriv execs it)');
        live.close();
        await new Promise((resolve) => { planeProc.once('exit', resolve); planeProc.kill('SIGKILL'); });
        const killedAt = Date.now();
        for (let i = 0; i < 40 && running(orphan); i++) await sleep(50);
        assert.equal(running(orphan), false, 'the plane\'s FFmpeg ended with it, by itself');
        const endedIn = Date.now() - killedAt;
        assert.ok(endedIn < 2000, `within ${endedIn} ms`);
        await until(() => !dest.pushers().length);
        assert.deepEqual(dest.pushers(), [], 'the destination\'s publish slot is free');
        assert.equal(dest.report(0).connections, before + 1, 'and nothing else pushed meanwhile');
        orphan = null;

        assert.equal(out.includes(key), false, 'the key is in no line the plane printed');
        assert.match(out, /ffmpeg \d+ started \(stream 1 to destination 2\)/, 'the plane\'s journal names the restream by stream and destination');
        console.log(`media-plane-restream: FFmpeg ${pid} carried through a let-go and a vanished Live, ${report.chunks} chunks, longest gap ${report.gap} ms; with the plane killed its FFmpeg ended in ${endedIn} ms`);
    } finally {
        if (orphan && running(orphan)) try { process.kill(orphan, 'SIGKILL'); } catch { /* gone */ }
        dest.close();
        // Killed above, it has a signalCode and no exitCode: waiting for an 'exit' already heard left the run with nothing to
        // do, and node ended it with code 0, swallowing the failure.
        await new Promise((resolve) => { if (planeProc.exitCode !== null || planeProc.signalCode !== null) return resolve(); planeProc.once('exit', resolve); planeProc.kill('SIGTERM'); });
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
