'use strict';

/*
 * LIVE_MEDIA_PLANE, step 3b (docs/media-plane.md): the RobotStreamer passthrough runs in the media plane, in a process
 * of its own, and goes on while Live is gone. No browser: a real plane (mediasoup's worker), Live's real client
 * (server/media-plane/client.js), a source this test sends as RTP into the plane, and a fake RobotStreamer
 * (test/helpers/fake-robotstreamer.js: its API and a real mediasoup SFU behind protoo, on 127.0.0.1).
 *
 * Live lets go of the plane, then vanishes without a word: RobotStreamer gets the video from the same relay process
 * over the same socket and producer, with no gap over 500 ms, and the next Live finds that one relay, live. Today's
 * reconnect rules run in the plane while no Live is attached: RobotStreamer dropping the socket brings one new
 * connection. A token handed again does not drop the running session, and the next connection uses it; a refused
 * token is retried by today's back-off. A relay process that crashes is started again by the plane, and neither the
 * plane nor another stream's relay notices. The token is in nothing the plane prints, lists or answers.
 *
 *   MEDIASOUP_WORKER_BIN=… node test/media-plane-rs-relay.test.js
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mediasoup = require('mediasoup');
const { Plane } = require('../server/media-plane/client');
const { askPlane } = require('./helpers/media-plane-restream');
const { fakeRobotStreamer } = require('./helpers/fake-robotstreamer');

const REPO = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, check, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return;
    throw new Error(`timed out: ${what}`);
};

// A VP8 source the plane takes as a WHIP publisher's: every packet a small key frame, 50 a second.
async function source(live, roomId, ssrc) {
    const router = await live.createRouter({ mediaCodecs: require('../server/config').mediasoup.mediaCodecs, appData: { roomId } });
    const transport = await router.createPlainTransport({ listenIp: { ip: '127.0.0.1' }, rtcpMux: true, comedia: true, appData: { peerId: 'pub' } });
    await transport.produce({ kind: 'video', rtpParameters: { codecs: [{ mimeType: 'video/VP8', payloadType: 101, clockRate: 90000 }], encodings: [{ ssrc }] } });
    const socket = dgram.createSocket('udp4');
    let seq = 0;
    const timer = setInterval(() => {
        const p = Buffer.alloc(40);
        p[0] = 0x80; p[1] = 0x80 | 101;
        p.writeUInt16BE(seq & 0xffff, 2); p.writeUInt32BE((seq * 1800) >>> 0, 4); p.writeUInt32BE(ssrc, 8);
        Buffer.from([0x10, 0x10, 0, 0, 0x9d, 0x01, 0x2a, 0xa0, 0x00, 0x78, 0x00]).copy(p, 12);
        seq++;
        socket.send(p, transport.tuple.localPort, '127.0.0.1');
    }, 20);
    return { stop() { clearInterval(timer); socket.close(); } };
}

(async () => {
    if (!fs.existsSync(mediasoup.workerBin)) return console.log('media-plane-rs-relay: skipped (no mediasoup worker)');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-plane-rs-'));
    const rs = await fakeRobotStreamer(tmp);
    const token = `rs_${crypto.randomBytes(16).toString('hex')}`, renewed = `rs_${crypto.randomBytes(16).toString('hex')}`, other = `rs_${crypto.randomBytes(16).toString('hex')}`;
    const env = { ...process.env, NODE_ENV: 'test', RS_API_TEST_ORIGIN: rs.origin, DATA_DIR: tmp, LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, 'plane.sock'),
        LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'), MEDIASOUP_MIN_PORT: '46200', MEDIASOUP_MAX_PORT: '46299' };
    const planeProc = spawn(process.execPath, [path.join(REPO, 'server', 'media-plane', 'server.js')], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    planeProc.stdout.on('data', (d) => { out += d; });
    planeProc.stderr.on('data', (d) => { out += d; });
    const attach = async () => { const p = new Plane({ file: env.LIVE_MEDIA_PLANE_SOCKET, secret: env.LIVE_MEDIA_PLANE_SECRET }); await p.attach(); return p; };
    const relays = async (live) => (await live.snapshot()).filter((o) => o._t === 'relay');
    const sources = [];
    let live;
    try {
        await until('the plane starts', () => /ready on/.test(out));
        live = await attach();
        assert.ok(live.can.includes('rs-relay'), 'the plane says it runs the RobotStreamer passthrough');
        sources.push(await source(live, 'stream-77', 7777), await source(live, 'stream-78', 7878));

        const relay = live.relay({ streamId: 77, robotId: '9001', roomId: 'stream-77', token });
        const errors = [];
        relay.on('error', (err) => errors.push(err.message));
        await until('the relay is live and RobotStreamer gets video', () => relay.status && relay.status.state === 'live' && rs.report(Date.now() - 500).packets > 10);
        const pid = relay.pid;
        const [producer] = rs.report(0).producers;
        assert.ok(pid > 0 && pid !== planeProc.pid, 'the relay runs in a process of its own');
        assert.deepEqual(rs.report(0).producers, [producer], 'one video producer on RobotStreamer');
        assert.ok(rs.tokens.length > 0 && rs.tokens.every((t) => t === token), 'RobotStreamer gets the token');
        const t0 = Date.now();

        live.close();                                 // a deploy: Live lets go of the plane
        await sleep(700);
        const heard = await askPlane(env);            // while no Live is attached
        assert.deepEqual(heard.list.filter((o) => o.t === 'relay').map((o) => [o.pid, o.status && o.status.state, o.appData.rsRelay]),
            [[pid, 'live', { streamId: 77, robotId: '9001' }]], 'the plane lists the relay, live, with its stream and robot');
        const crashed = await attach();               // a crash: a Live that vanishes without a word
        crashed.socket.destroy();
        await sleep(700);
        live = await attach();
        const carried = await relays(live);
        assert.deepEqual(carried.map((r) => [r.pid, r.status.state]), [[pid, 'live']], 'the next Live finds exactly one relay, the same process, live');
        await sleep(1000);
        const report = rs.report(t0);
        assert.ok(report.packets > 50 && report.gap <= 500, `RobotStreamer gets the video with no gap over 500 ms: ${JSON.stringify(report)}`);
        assert.deepEqual([report.connections, report.open, report.producers], [1, 1, [producer]], 'the same socket and producer: RobotStreamer saw no restart');

        // Handed the token again (after an attach): the session goes on; the next connection uses the new one.
        carried[0].token(renewed);
        await sleep(1500);
        assert.deepEqual([rs.report(0).connections, rs.report(0).producers], [1, [producer]], 'a renewed token does not drop the running session');
        // RobotStreamer drops the socket while no Live is attached: today's rule reconnects, in the plane.
        live.close();
        await sleep(300);
        rs.drop();
        await until('the relay reconnects while Live is away', () => rs.report(0).connections === 2 && rs.report(Date.now() - 500).packets > 10, 30000);
        assert.equal(rs.tokens[rs.tokens.length - 1], renewed, 'the new connection uses the renewed token');
        assert.equal(rs.report(0).open, 1, 'one socket afterwards');
        live = await attach();
        const [again] = await relays(live);
        again.release();   // watched now, as Live's adoption does
        assert.equal(again.pid, pid, 'the same relay process reconnected');
        assert.ok(again.status.restarts >= 1 && /websocket closed/.test(again.status.last_restart_reason), `and says why: ${JSON.stringify(again.status)}`);

        // A crash of one relay process: the plane starts it again; the plane and another stream's relay go on.
        const second = live.relay({ streamId: 78, robotId: '9002', roomId: 'stream-78', token: other });
        await until('the second relay is live', () => second.status && second.status.state === 'live');
        await until('it sends', () => rs.report(0).producers.length === 2);
        const t1 = Date.now();
        process.kill(again.pid, 'SIGKILL');
        // (Each snapshot's stand-ins take the plane's events from here on, as at an attach.)
        const byStream = async () => new Map((await relays(live)).map((r) => [r.appData.rsRelay.streamId, r]));
        await until('the crashed relay is started again, live', async () => {
            const r = (await byStream()).get(77);
            return r && r.pid !== pid && r.status && r.status.state === 'live';
        }, 30000);
        const now = await byStream();
        for (const r of now.values()) r.release();
        assert.ok(planeProc.exitCode === null, 'the plane is still up');
        assert.deepEqual([now.size, now.get(78).pid, now.get(78).status.state], [2, second.pid, 'live'], 'the other stream\'s relay is the same process, still live');
        assert.ok(rs.report(t1).gap <= 500, `RobotStreamer kept getting video from the other relay: ${JSON.stringify(rs.report(t1))}`);

        // RobotStreamer refusing the token: today's back-off, in the plane.
        rs.refuse(renewed);
        rs.drop();
        const first = now.get(77);
        await until('the refusal is retried', () => first.status && first.status.state === 'restarting' && /HTTP 401/.test(first.status.last_error || ''), 30000);
        assert.match(first.status.last_error, /bad token \[token\]/, 'the error text names the refusal, without the token');

        // Live stops them: they close their RobotStreamer sockets and end, and the plane forgets them.
        for (const r of now.values()) r.close();
        await until('both relays end', async () => (await relays(live)).length === 0 && rs.report(0).open === 0, 10000);
        assert.ok(!/RobotStreamer relay \d+ ended \(SIGKILL\)[^]*RobotStreamer relay \d+ ended \(SIGKILL\)/.test(out), 'they ended by themselves, not by the plane\'s SIGKILL');
        assert.deepEqual(errors, [], 'no relay failed to start');

        const all = out + JSON.stringify(heard) + JSON.stringify((await askPlane(env)).raw);
        for (const t of [token, renewed, other]) assert.equal(all.includes(t), false, 'the token is in no line the plane printed, its list, its hello or its events');
        console.log(`media-plane-rs-relay: relay ${pid} carried through a let-go and a vanished Live, ${report.packets} packets, longest gap ${report.gap} ms`);
    } catch (err) {
        err.message += `\nthe plane printed:\n${out.slice(-6000)}`;
        throw err;
    } finally {
        for (const s of sources) s.stop();
        if (live) live.close();
        await new Promise((resolve) => { if (planeProc.exitCode !== null) return resolve(); planeProc.once('exit', resolve); planeProc.kill('SIGTERM'); });
        await rs.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
