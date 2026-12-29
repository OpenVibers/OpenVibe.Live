'use strict';

/*
 * scripts/media-plane-rehearsal.js (docs/media-plane.md, "The rehearsal"). Before it makes anything, it refuses
 * production's database, any database it did not make, production's RTP range and ports in use, and leaves nothing.
 * Where Chrome, ffmpeg and mediasoup's worker are: a rehearsal with two restarts (SIGTERM, SIGKILL) prints a table
 * whose nine parts are all OK and exits 0, keeps its logs with --keep-logs, and leaves no process and no directory
 * behind; one killed with SIGKILL in the middle leaves nothing behind either (its watchdog ends the rest).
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

function rehearsal(args, env = clean) {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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
        const busy = rehearsal(['--ports', `${p - 100}-${p + 99}`]);
        assert.equal(await busy.done, 2, busy.out());
        assert.match(busy.out(), new RegExp(`refused: ports ${p - 100}-${p + 99} are not free: .*\\b${p}\\b`));
        sock.close();
        assert.deepEqual(dirs(), []);
        console.log('media-plane-rehearsal: refuses production\'s database, a database it did not make, production\'s ports and ports in use');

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
