'use strict';

/*
 * scripts/media-plane-rehearsal.js (docs/media-plane.md, "The rehearsal"). Before it makes anything, it refuses
 * production's database, any database it did not make, production's RTP range and ports in use, and a TMPDIR that is
 * relative or in the release or production, and leaves nothing; its guard lets TCP and UDP reach only the run's ports.
 * Where Chrome, ffmpeg and mediasoup's worker are: a rehearsal with two restarts (SIGTERM, SIGKILL) prints a table
 * whose nine parts are all OK, then kills the plane and prints a second table whose nine parts all came back on Live's
 * own worker, exits 0, keeps its logs with --keep-logs, and leaves no process and no directory behind; one killed with SIGKILL in the middle leaves nothing behind either (its watchdog ends the rest).
 */
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const harness = require('openvibe-shared/browser-harness');
const mediasoup = require('mediasoup');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'media-plane-rehearsal.js');
const PARTS = ['publisher', 'viewer', 'player page', 'studio', 'recording', 'ffmpeg restream', 'RobotStreamer', 'speech', 'thumbnail'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Short, for the unix sockets under it (the script refuses a TMPDIR over 40 characters).
const root = fs.mkdtempSync(path.join(os.tmpdir().length <= 24 ? os.tmpdir() : '/tmp', 'ov-rt-'));
const clean = { ...process.env, TMPDIR: root };
for (const name of ['DATABASE_URL', 'DATABASE_DIRECT_URL', 'MEDIASOUP_MIN_PORT', 'MEDIASOUP_MAX_PORT']) delete clean[name];

function rehearsal(args, env = clean, cwd = undefined) {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    return { child, done: new Promise((resolve) => child.once('exit', resolve)), out: () => out };
}
const runOf = (out) => (/^rehearsal\s+([0-9a-f]{16}) in /m.exec(out) || [])[1];
// The processes that carry the run's mark or name the run (its watchdog), and the run directories left in TMPDIR.
const marked = (run) => fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((pid) => {
    try {
        return fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`OV_REHEARSAL_RUN=${run}`)
            || fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0').includes(run);
    } catch { return false; }
}).map(Number);
const dirs = () => fs.readdirSync(root).filter((n) => n !== 'keep');
async function left(run) {
    for (let i = 0; i < 200 && (marked(run).length || dirs().length); i++) await sleep(100);
    return { processes: marked(run), dirs: dirs() };
}

// A node process with the guard loaded (-r, as the rehearsal loads it) and only `ours` allowed: what its TCP connects
// and UDP sends to `ours` and to `other` (both listening here on 127.0.0.1) and to 8.8.8.8 got.
async function guardCheck() {
    const net = require('node:net');
    const listen = () => new Promise((resolve) => { const s = net.createServer((c) => c.destroy()).listen(0, '127.0.0.1', () => resolve(s)); });
    const bind = () => new Promise((resolve) => { const u = dgram.createSocket('udp4'); u.bind(0, '127.0.0.1', () => resolve(u)); });
    const [tOurs, tOther, uOurs, uOther] = [await listen(), await listen(), await bind(), await bind()];
    const got = { ours: 0, other: 0 };
    uOurs.on('message', () => { got.ours++; });
    uOther.on('message', () => { got.other++; });
    const P = { tOurs: tOurs.address().port, tOther: tOther.address().port, uOurs: uOurs.address().port, uOther: uOther.address().port };
    const code = `
        const net = require('node:net'), dgram = require('node:dgram'), P = ${JSON.stringify(P)};
        const tcp = (...a) => new Promise((resolve) => { const c = net.connect(...a); c.on('connect', () => { c.destroy(); resolve('connected'); }); c.on('error', (e) => resolve(e.code)); });
        (async () => {
            const out = { tcp: { ours: await tcp(P.tOurs, '127.0.0.1'), other: await tcp(P.tOther, '127.0.0.1'),
                otherOpts: await tcp({ port: P.tOther, host: 'localhost' }), outside: await tcp(53, '8.8.8.8') }, refusedSend: [] };
            const u = dgram.createSocket('udp4'), b = Buffer.from('x');
            await new Promise((r) => u.bind(0, '127.0.0.1', r));
            const sent = (...a) => new Promise((resolve) => u.send(b, ...a, (e) => resolve(e ? e.code : 'sent')));
            for (const a of [[P.uOther, '127.0.0.1'], [0, 1, P.uOther, '127.0.0.1'], [P.uOther], [{ address: '8.8.8.8', port: 53 }]]) out.refusedSend.push(await sent(...a));
            await sent(P.uOurs, '127.0.0.1'); await sent(0, 1, P.uOurs, '127.0.0.1'); await sent(P.uOurs);
            // A STUN binding request for a server outside (werift's, at each RobotStreamer relay start): answered here.
            const stun = Buffer.alloc(20);
            stun.writeUInt16BE(1, 0); stun.writeUInt32BE(0x2112A442, 4); stun.write('abcdefghijkl', 8);
            const answer = new Promise((resolve) => {
                setTimeout(() => resolve(null), 1000);
                u.once('message', (m, r) => resolve({ type: m.readUInt16BE(0), id: m.toString('utf8', 8, 20), port: m.readUInt16BE(26) ^ 0x2112, from: r.address + ':' + r.port }));
            });
            out.stunSend = await new Promise((resolve) => u.send(stun, 19302, '74.125.250.129', (e) => resolve(e ? e.code : 'sent')));
            out.stun = await answer;
            out.stunPort = u.address().port;
            const c = dgram.createSocket('udp4');
            c.connect(P.uOther, '127.0.0.1', (e) => { out.connectOther = e ? e.code : 'connected'; c.close(); u.close(); console.log('GUARD ' + JSON.stringify(out)); });
        })();`;
    const dir = fs.mkdtempSync(path.join(root, 'guard-'));
    const child = spawn(process.execPath, ['-r', SCRIPT, '-e', code], { env: { ...clean, OV_REHEARSAL_GUARD: dir, OV_REHEARSAL_PORTS: `${P.tOurs},${P.uOurs}` }, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    await new Promise((resolve) => child.once('exit', resolve));
    for (let i = 0; i < 20 && got.ours < 3; i++) await new Promise(setImmediate);
    for (const s of [tOurs, tOther]) s.close();
    for (const u of [uOurs, uOther]) u.close();
    fs.rmSync(dir, { recursive: true, force: true });
    const m = /GUARD (\{.*\})/.exec(log);
    assert.ok(m, log);
    const out = JSON.parse(m[1]);
    assert.equal(out.connectOther, 'ECONNREFUSED', `dgram connect() to a port not the run's: ${log}`);
    assert.equal(out.stunSend, 'sent', log);
    assert.deepEqual(out.stun, { type: 0x0101, id: 'abcdefghijkl', port: out.stunPort, from: '74.125.250.129:19302' },
        `a STUN binding request for a server outside is answered here with the socket's own address, as the server would: ${log}`);
    assert.ok(log.includes('[rehearsal] answered a STUN binding request for 74.125.250.129:19302 here (nothing left)'), log);
    assert.ok(!log.includes('refused UDP to 74.125.250.129'), log);
    return { tcp: out.tcp, udp: got, refusedSend: out.refusedSend, log };
}

(async () => {
    try {
        for (const [url, says] of [['postgres://live:pw-not-printed@127.0.0.1:5432/ov_live', /names production's database ov_live/],
            ['postgres://u@127.0.0.1/ov_live_drill_1', /names database ov_live_drill_1, which this rehearsal did not make/]]) {
            const r = rehearsal([], { ...clean, DATABASE_URL: url });
            assert.equal(await r.done, 2, r.out());
            assert.match(r.out(), /refused: DATABASE_URL is set/);
            assert.match(r.out(), says);
            assert.ok(!r.out().includes('pw-not-printed'), 'the URL\'s password is not printed');
            assert.deepEqual(dirs(), [], 'a refusal makes nothing');
        }
        const prod = rehearsal(['--ports', '10050-10249']);
        assert.equal(await prod.done, 2, prod.out());
        assert.match(prod.out(), /refused: ports 10050-10249 overlap production's RTP range \(10000-10100\)/);
        const sock = dgram.createSocket('udp4');
        await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve));
        const p = sock.address().port;
        // The range begins at the port in use: the refusal names the first five, and a busy machine has more.
        const busy = rehearsal(['--ports', `${p}-${p + 199}`]);
        assert.equal(await busy.done, 2, busy.out());
        assert.match(busy.out(), new RegExp(`refused: ports ${p}-${p + 199} are not free: ${p}\\b`));
        sock.close();
        assert.deepEqual(dirs(), []);
        console.log('media-plane-rehearsal: refuses production\'s database, a database it did not make, production\'s ports and ports in use');

        // Review of #2137, 4: its directory goes in TMPDIR, so a relative TMPDIR, one in the release or one in production
        // is refused before it makes anything there.
        const rel = fs.mkdtempSync(path.join(root, 'rel-')), REPO = path.join(__dirname, '..');
        const inRepo = () => fs.readdirSync(path.join(REPO, 'test')).filter((n) => n.startsWith('ov-rehearsal-'));
        for (const [tmpdir, says] of [[path.basename(rel), /refused: TMPDIR rel-\w+ is not an absolute path/],
            [path.join(REPO, 'test'), /refused: TMPDIR \S+ is inside the release/], ['/opt/openvibe.live/tmp/', /refused: TMPDIR \/opt\/openvibe\.live\/tmp is inside the release \(\S+\) or \/opt\/openvibe\.live/]]) {
            const r = rehearsal([], { ...clean, TMPDIR: tmpdir }, root);
            assert.equal(await r.done, 2, r.out());
            assert.match(r.out(), says);
            assert.deepEqual([fs.readdirSync(rel), inRepo()], [[], []], 'a refused TMPDIR gets nothing made in it');
        }
        fs.rmSync(rel, { recursive: true });
        assert.deepEqual(dirs(), []);
        console.log('media-plane-rehearsal: refuses a relative TMPDIR, one in the release and one in production, before it makes anything');

        // Review of #2137, 3: the guard its Live, plane and relays load lets TCP and UDP reach only the run's own ports
        // on 127.0.0.1 (OV_REHEARSAL_PORTS), in every form of net.connect, dgram send() and dgram connect().
        const guarded = await guardCheck();
        assert.deepEqual(guarded.tcp, { ours: 'connected', other: 'ECONNREFUSED', otherOpts: 'ECONNREFUSED', outside: 'ECONNREFUSED' }, guarded.log);
        assert.deepEqual(guarded.udp, { ours: 3, other: 0 }, guarded.log);
        assert.deepEqual(guarded.refusedSend, ['ECONNREFUSED', 'ECONNREFUSED', 'ECONNREFUSED', 'ECONNREFUSED'], guarded.log);
        for (const line of ['connection to 127.0.0.1:', 'UDP to 127.0.0.1:', 'UDP to 8.8.8.8:53']) assert.ok(guarded.log.includes(`[rehearsal] refused ${line}`), guarded.log);
        console.log('media-plane-rehearsal: its guard refuses TCP and UDP to a port on 127.0.0.1 that is not the run\'s, in every call form');

        if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) return console.log('media-plane-rehearsal: skipped (no Chrome)');
        if (!fs.existsSync(mediasoup.workerBin)) return console.log('media-plane-rehearsal: skipped (no mediasoup worker)');
        if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) return console.log('media-plane-rehearsal: skipped (no ffmpeg)');

        const keep = path.join(root, 'keep');
        const full = rehearsal(['--restarts', '2', '--keep-logs', keep]);
        const code = await full.done, out = full.out(), run = runOf(out);
        assert.equal(code, 0, out);
        assert.match(out, /database: embedded PGlite made now \(no DATABASE_URL\)/);
        assert.match(out, /secret: 64 random hex characters made now \(not shown\)/);
        assert.match(out, /restart 1\/2 {2}SIGTERM: .*\n.*restart 2\/2 {2}SIGKILL: /);
        for (const part of PARTS) assert.match(out, new RegExp(`^${part} +\\S+ +\\S+ +\\d+ ms +OK, under 500 ms$`, 'm'), `${part}: OK\n${out}`);
        // The third act: the plane killed with everything running; each part back on Live's own worker, with its time away.
        // Its FFmpeg and relays end by themselves (setpriv's parent-death signal; a relay's IPC channel closing): nothing ends them.
        assert.match(out, /^plane +killed \(SIGKILL\) with everything running; its \d+ FFmpeg and relay process\(es\) ended by themselves within \d+ ms$/m);
        assert.match(out, /^back +.*media_plane away \(not_running\), streams \{"plane":0,"live":2\}$/m);
        // Each one fed by the WHIP stream within 6 s of its source (the publisher's new offer, the encoder's own wait).
        for (const part of PARTS) assert.match(out, new RegExp(`^${part} +\\d+ ms +(\\d+ ms|-) +Live's own worker +OK, back on Live's own worker$`, 'm'), `${part}: back\n${out}`);
        assert.match(out, /^every part is OK$/m);
        assert.deepEqual(await left(run), { processes: [], dirs: [] }, 'a rehearsal that ends leaves nothing behind');
        assert.deepEqual(fs.readdirSync(keep).filter((n) => /^(plane\.log|live-[012]\.log|rehearsal\.txt)$/.test(n)).sort(),
            ['live-0.log', 'live-1.log', 'live-2.log', 'plane.log', 'rehearsal.txt'], '--keep-logs keeps the logs');
        console.log(`media-plane-rehearsal: ${out.split('\n').filter((l) => / ms {2}/.test(l)).map((l) => l.replace(/ {2,}/g, ' | ')).join('; ')}`);

        const killed = rehearsal(['--restarts', '2']);
        for (let i = 0; i < 900 && !/^flowing /m.test(killed.out()) && killed.child.exitCode === null; i++) await sleep(100);
        assert.match(killed.out(), /^flowing /m, killed.out());
        const run2 = runOf(killed.out()), running = marked(run2).length;
        assert.ok(running >= 5, `the plane, Live, Chrome and ffmpeg run: ${running} processes`);
        killed.child.kill('SIGKILL');
        await killed.done;
        assert.deepEqual(await left(run2), { processes: [], dirs: [] }, 'a rehearsal killed in the middle leaves nothing behind');
        console.log(`media-plane-rehearsal: killed with SIGKILL while ${running} of its processes ran: its watchdog ended them all and removed its directory`);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
