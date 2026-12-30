#!/usr/bin/env node
'use strict';
/*
 * A rehearsal of a Live restart with the media plane on, run beside production (docs/media-plane.md, "The rehearsal"):
 *
 *   node scripts/media-plane-rehearsal.js [--restarts 2] [--keep-logs DIR] [--ports MIN-MAX]
 *
 * From a release directory, all of its own under one fresh temporary directory: a media plane (its own socket and
 * secret), a second Live (test/helpers/media-plane-live.js: Live's SFU, WHIP, WHEP, /ws/broadcast, recorder,
 * restream, RobotStreamer, stills and speech code) on a free 127.0.0.1 port with its own DATA_DIR and a throwaway
 * PGlite database, a fake Media, a fake restream destination and a fake RobotStreamer. Headless Chrome publishes a
 * picture and a tone and watches it; a studio page and a player page do the same over /ws/broadcast. Live is stopped
 * with SIGTERM and SIGKILL in turn and started again, and a table says, for each part, whether it is the same before
 * and after and its longest gap. Then the plane is killed with everything running, and a second table says how long
 * each part was away and whether it came back on Live's own worker. Exit 0 when every part of both is OK, 1 when one
 * is not, 2 when it refused or cannot run here.
 *
 * It reads no env file, names no database it did not make, binds RTP only in a range clear of production's and free,
 * lets nothing in it connect anywhere but its own ports on 127.0.0.1, makes its directory only in an absolute TMPDIR
 * outside the release and production, and runs at nice 10. A watchdog in its own session ends everything it
 * started and removes everything it wrote when it ends, crashes, is interrupted or loses its terminal, or after
 * 5 minutes or 1.5 GB. It finds what it started by a random mark in their environment, so it signals nothing else.
 */
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const MARK = 'OV_REHEARSAL_RUN';
const LIMIT_MS = 500, MAX_MS = 5 * 60 * 1000, MAX_BYTES = 1.5 * 1024 ** 3;
// What the running Live and its neighbours use (.env.example, docs/media-plane.md): never the rehearsal's.
const TAKEN = [['production\'s HTTP port', 3000, 3000], ['production\'s RTP range', 10000, 10100],
    ['Media\'s RTP ingest', 12000, 12199], ['the held stills', 27100, 27399]];
const PARTS = ['publisher', 'viewer', 'player page', 'studio', 'recording', 'ffmpeg restream', 'RobotStreamer', 'speech', 'thumbnail'];
const BACK_MS = 30000;   // the third act: how long a part may take to come back on Live's own worker
// The third act: how long a part fed by the WHIP stream may take once its source is back (the publisher's new offer, a
// wait that is the encoder's: Chrome seeing a dead connection). What it takes after that is Live's own, and the destination's.
const AFTER_SOURCE_MS = 6000;
const FROM_SOURCE = ['viewer', 'recording', 'ffmpeg restream', 'RobotStreamer', 'speech', 'thumbnail'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => crypto.randomBytes(n).toString('hex');

// "40000-40199,3301" (OV_REHEARSAL_PORTS) → a test for a port: the run's RTP range and the ports of its own servers.
function portSet(text) {
    const spans = String(text || '').split(',').map((x) => /^(\d+)(?:-(\d+))?$/.exec(x.trim())).filter(Boolean)
        .map(([, a, b]) => [Number(a), Number(b || a)]);
    return (port) => Number.isInteger(port) && spans.some(([a, b]) => port >= a && port <= b);
}

// Where a dgram send() or connect() goes: { host, port }, or null for a send on a connected socket (its connect() was
// checked, and Node refuses a port or address on it). The arguments are read as Node reads them:
// send(msg, offset, length, port[, address][, cb]), send(msg, port[, address][, cb]), connect(port[, address][, cb]).
// An { address|host, port } object in their place is read as well (Node refuses one, ERR_SOCKET_BAD_PORT; a wrapper
// may not), and an address that is not a string is no host (never loopback).
function udpTarget(fn, args, connected) {
    const isOpts = (x) => !!x && typeof x === 'object' && !Array.isArray(x) && !ArrayBuffer.isView(x) && ('port' in x || 'address' in x || 'host' in x);
    const rest = fn === 'send' ? args.slice(1) : args;
    const opts = rest.find(isOpts);
    if (opts) return { host: opts.address != null ? opts.address : opts.host, port: Number(opts.port) };
    let port, address;
    if (fn === 'connect') [port, address] = rest;
    else if (connected) return null;
    else {
        const [offset, length, p, addr] = rest;
        [port, address] = addr || (p && typeof p !== 'function') ? [p, addr] : [offset, length];
    }
    if (typeof address === 'function') address = undefined;
    return { host: address == null ? undefined : address, port: Number(port) };
}

// Loaded with -r into the rehearsal's Live and plane (and the plane's relays): nothing leaves the run's own ports on
// 127.0.0.1 (OV_REHEARSAL_PORTS) or its own directory, as nothing leaves a LIVE_DRILL instance. To Live every other
// service looks down, also one whose default is a port on 127.0.0.1 (OpenVibe.AI's 4700, Chat's 4400 ...).
function guardOutside(dir, ports = process.env.OV_REHEARSAL_PORTS) {
    const { isLoopbackHost } = require('../server/drill');
    const ourPort = portSet(ports);
    const ok = (host, port) => (host == null || host === '' || (typeof host === 'string' && isLoopbackHost(host))) && ourPort(port);
    const refuse = (what) => console.warn(`[rehearsal] refused ${what}`);
    const refusal = () => Object.assign(new Error('connect ECONNREFUSED (rehearsal)'), { code: 'ECONNREFUSED' });
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function rehearsalConnect(...args) {
        const a = Array.isArray(args[0]) ? args[0][0] : args[0];
        const t = a && typeof a === 'object' ? a : typeof a === 'string' && !/^\d+$/.test(a) ? { path: a } : { port: a, host: args[1] };
        if (t.path != null ? path.resolve(String(t.path)).startsWith(dir + path.sep) : ok(t.host, Number(t.port))) return connect.apply(this, args);
        refuse(`connection to ${t.path != null ? t.path : `${t.host || 'localhost'}:${t.port}`}`);
        process.nextTick(() => this.destroy(refusal()));
        return this;
    };
    const dgram = require('node:dgram');
    for (const fn of ['send', 'connect']) {
        const orig = dgram.Socket.prototype[fn];
        dgram.Socket.prototype[fn] = function rehearsalUdp(...args) {
            let connected = false;
            try { connected = fn === 'send' && !!this.remoteAddress(); } catch { /* not connected */ }
            const t = udpTarget(fn, args, connected);
            if (!t || ok(t.host, t.port)) return orig.apply(this, args);
            if (fn === 'send' && stunAnswered(this, args, t)) return undefined;
            refuse(`UDP to ${t.host || 'localhost'}:${t.port}`);
            const cb = args[args.length - 1];
            if (typeof cb === 'function') process.nextTick(cb, refusal());
            return undefined;
        };
    }
}

const STUN_COOKIE = 0x2112A442;
/**
 * The guard's answer to a STUN binding request for a server outside (werift's server-reflexive query, which the
 * RobotStreamer relay makes at each start: stun.l.google.com by default, which production reaches): a binding success
 * with the socket's own address, given here as the server would, and nothing leaves. Dropped, it cost the relay
 * werift's 5 s STUN timeout at each start, a wait production does not have (RobotStreamer was back 12 s after the
 * plane died, 5 s of them this). → true when it was one and is answered.
 */
function stunAnswered(socket, args, t) {
    const msg = Array.isArray(args[0]) && args[0].length === 1 ? args[0][0] : args[0];
    if (!Buffer.isBuffer(msg) || msg.length < 20 || msg.readUInt16BE(0) !== 0x0001 || msg.readUInt32BE(4) !== STUN_COOKIE) return false;
    let local;
    try { local = socket.address(); } catch { return false; }
    if (!net.isIPv4(local.address) || !net.isIPv4(String(t.host || ''))) return false;
    const host = local.address === '0.0.0.0' ? '127.0.0.1' : local.address;
    const out = Buffer.alloc(32);
    out.writeUInt16BE(0x0101, 0);   // binding success
    out.writeUInt16BE(12, 2);
    out.writeUInt32BE(STUN_COOKIE, 4);
    msg.copy(out, 8, 8, 20);        // its transaction id
    out.writeUInt16BE(0x0020, 20);  // XOR-MAPPED-ADDRESS, IPv4
    out.writeUInt16BE(8, 22);
    out.writeUInt16BE(0x0001, 24);
    out.writeUInt16BE(local.port ^ (STUN_COOKIE >>> 16), 26);
    out.writeUInt32BE((host.split('.').reduce((a, o) => a * 256 + Number(o), 0) ^ STUN_COOKIE) >>> 0, 28);
    console.warn(`[rehearsal] answered a STUN binding request for ${t.host}:${t.port} here (nothing left)`);
    const cb = args[args.length - 1];
    setImmediate(() => {
        socket.emit('message', out, { address: t.host, family: 'IPv4', port: t.port, size: out.length });
        if (typeof cb === 'function') cb(null, msg.length);
    });
    return true;
}

// Every port something on this machine has bound or connected from (/proc/net).
function boundPorts() {
    const ports = new Set();
    for (const f of ['tcp', 'tcp6', 'udp', 'udp6']) {
        let text = '';
        try { text = fs.readFileSync(`/proc/net/${f}`, 'utf8'); } catch { continue; }
        for (const line of text.split('\n').slice(1)) { const m = /^\s*\d+:\s+[0-9A-F]+:([0-9A-F]{4})\s/.exec(line); if (m) ports.add(parseInt(m[1], 16)); }
    }
    return ports;
}

function portProblems([lo, hi], bound, env = process.env) {
    if (!(lo >= 1024 && hi <= 65535 && hi - lo + 1 >= 40)) return [`--ports ${lo}-${hi} is not a range of 40 or more ports between 1024 and 65535`];
    const taken = [...TAKEN];
    if (env.MEDIASOUP_MIN_PORT) taken.push(['MEDIASOUP_MIN_PORT-MAX_PORT of this shell', Number(env.MEDIASOUP_MIN_PORT), Number(env.MEDIASOUP_MAX_PORT || env.MEDIASOUP_MIN_PORT)]);
    const out = taken.filter(([, a, b]) => lo <= b && a <= hi).map(([name, a, b]) => `ports ${lo}-${hi} overlap ${name} (${a}-${b})`);
    const used = [...bound].filter((p) => p >= lo && p <= hi).sort((a, b) => a - b);
    if (used.length) out.push(`ports ${lo}-${hi} are not free: ${used.slice(0, 5).join(', ')}${used.length > 5 ? ' …' : ''} in use`);
    return out;
}

// Why the rehearsal will not start ([] = it may): checked before it makes anything.
function refusals(opts, env = process.env) {
    const out = [];
    for (const name of ['DATABASE_URL', 'DATABASE_DIRECT_URL']) {
        if (!env[name]) continue;
        let db = '';
        try { db = decodeURIComponent(new URL(env[name]).pathname.slice(1)); } catch { /* not a URL */ }
        out.push(`${name} is set and names ${db === 'ov_live' ? 'production\'s database ov_live' : `database ${db || '(unknown)'}`}, which this rehearsal did not make; it uses only its own throwaway database, so run it without ${name}`);
    }
    const bound = boundPorts();
    if (opts.ports) out.push(...portProblems(opts.ports, bound, env));
    else if (!(opts.ports = pickPorts(bound, env))) out.push('no free range of 200 ports between 20000 and 32000');
    // The run's directory is made in TMPDIR (and removed from it): an absolute one, outside the release and production.
    const { PRODUCTION_ROOT, problems } = require('../server/drill');
    // (os.tmpdir()'s order; a link into either counts as inside, as for a drill's DATA_DIR.)
    const tmpdir = opts.tmpdir = String(env.TMPDIR || env.TMP || env.TEMP || '/tmp').replace(/(.)\/+$/, '$1');
    if (!path.isAbsolute(tmpdir)) out.push(`TMPDIR ${tmpdir} is not an absolute path; run with one such as TMPDIR=/tmp`);
    else if (problems({ DATA_DIR: tmpdir, HOST: '127.0.0.1', PORT: '1' }, { repoRoot: REPO, cwd: '/' }).length) {
        out.push(`TMPDIR ${tmpdir} is inside the release (${REPO}) or ${PRODUCTION_ROOT}; the rehearsal makes and removes its directory there, so run with one such as TMPDIR=/tmp`);
    }
    // Chrome's SingletonSocket (<run>/tmp/.com.google.Chrome.XXXXXX/SingletonSocket) must fit a unix socket's 108 bytes.
    if (tmpdir.length > 40) out.push(`TMPDIR ${tmpdir} is too long for the unix sockets under it; run with a shorter one, such as TMPDIR=/tmp`);
    if (opts.keepLogs && (opts.keepLogs + path.sep).startsWith(PRODUCTION_ROOT + path.sep)) out.push(`--keep-logs ${opts.keepLogs} is inside ${PRODUCTION_ROOT}`);
    return out;
}

// Under 32768: from there on Linux gives ports to every outgoing connection, and one could take a port between this look and its use.
function pickPorts(bound, env) {
    for (let lo = 20000; lo + 199 < 32000; lo += 200) if (!portProblems([lo, lo + 199], bound, env).length) return [lo, lo + 199];
    return null;
}

// The processes carrying this run's mark (it is in their environment from their start: only this run's children).
function ours(run) {
    return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d) && Number(d) !== process.pid).filter((pid) => {
        try { return fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`${MARK}=${run}`); } catch { return false; }
    }).map(Number);
}

async function sweep(run) {
    for (const sig of ['SIGTERM', 'SIGKILL']) {
        const left = ours(run);
        if (!left.length) return;
        for (const pid of left) try { process.kill(pid, sig); } catch { /* gone */ }
        await sleep(sig === 'SIGTERM' ? 2000 : 200);
    }
}

function keepLogs(tmp, dir) {
    if (!dir || !fs.existsSync(path.join(tmp, 'logs'))) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.cpSync(path.join(tmp, 'logs'), dir, { recursive: true });
}

// In its own session, so a lost terminal does not end it. Every 500 ms: is the rehearsal still there, and within
// 5 minutes and 1.5 GB (proportional memory, so Chrome's shared pages count once)? When it is gone, end what it left.
function watchdog(parent, tmp, run, keep) {
    const startOf = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[19]; } catch { return null; } };
    const pss = (pid) => { try { return 1024 * Number(/^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))[1]); } catch { return 0; } };
    const born = startOf(parent), t0 = Date.now();
    let told = 0;
    const tick = setInterval(async () => {
        const alive = born !== null && startOf(parent) === born;
        if (alive && !told) {
            const why = Date.now() - t0 > MAX_MS ? 'it ran for 5 minutes'
                : [parent, ...ours(run)].reduce((n, p) => n + pss(p), 0) > MAX_BYTES ? 'it used more than 1.5 GB' : null;
            if (!why) return;
            told = Date.now();
            try { fs.writeFileSync(path.join(tmp, 'stop'), why); } catch { /* */ }
            return void process.kill(parent, 'SIGTERM');
        }
        if (alive && Date.now() - told < 15000) return;   // it is cleaning up after itself
        clearInterval(tick);
        if (alive) try { process.kill(parent, 'SIGKILL'); } catch { /* gone */ }
        await sweep(run);
        try { keepLogs(tmp, keep); } catch { /* */ }
        fs.rmSync(tmp, { recursive: true, force: true });
        process.exit(0);
    }, 500);
}

function parseArgs(argv) {
    const o = { restarts: 2, keepLogs: null, ports: null };
    for (let i = 0; i < argv.length; i++) {
        const [a, v] = [argv[i], argv[++i]];
        if (a === '--restarts' && /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 20) o.restarts = Number(v);
        else if (a === '--keep-logs' && v) o.keepLogs = path.resolve(v);
        else if (a === '--ports' && /^\d+-\d+$/.test(v)) o.ports = v.split('-').map(Number);
        else throw new Error(`bad argument ${a}; usage: node scripts/media-plane-rehearsal.js [--restarts 2] [--keep-logs DIR] [--ports MIN-MAX]`);
    }
    return o;
}

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
// The pids of the running processes whose command line holds `text` (and whose program is `comm`). A path counts by
// the way it was given and by its real path: under a TMPDIR that is a link, Live names the spool by its real path.
const pidsWith = (text, comm) => {
    let real = text;
    try { real = fs.realpathSync(text); } catch { /* not a path, or not there */ }
    return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((pid) => {
        try {
            if (comm && fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== comm) return false;
            const line = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
            return line.includes(text) || line.includes(real);
        } catch { return false; }
    }).map(Number);
};
const parentOf = (pid) => { try { return Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[1]); } catch { return null; } };
// The processes under `pid` (its children, theirs, …).
function under(pid) {
    const all = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number), out = [];
    for (let more = [pid]; more.length;) { const next = all.filter((p) => more.includes(parentOf(p))); out.push(...next); more = next; }
    return out;
}

async function rehearse(opts, tmp, run, closers, say) {
    const harness = require('openvibe-shared/browser-harness');
    const mediasoup = require('mediasoup');
    const { fakeMedia, startLive, stopLive, servePages } = require('../test/helpers/media-plane-scene');
    const { fakeDestination, askPlane } = require('../test/helpers/media-plane-restream');
    const { fakeRobotStreamer } = require('../test/helpers/fake-robotstreamer');
    const [lo, hi] = opts.ports, mid = lo + Math.floor((hi - lo + 1) / 2);
    // The plane's half of its range and Live's own worker's (config.mediasoup.splitPorts()).
    const half = Math.floor((lo + mid - 1) / 2), onOwn = (port) => port > half && port < mid;
    const logs = path.join(tmp, 'logs');
    fs.mkdirSync(path.join(tmp, 'tmp'));
    process.env.TMPDIR = path.join(tmp, 'tmp');   // Chrome's own files too
    const port = await freePort(), origin = `http://127.0.0.1:${port}`;
    const media = await fakeMedia({ audio: true }); closers.push(() => media.close());
    const key = `live_${hex(12)}`, dest = await fakeDestination(key); closers.push(() => dest.close());
    const rs = await fakeRobotStreamer(tmp, { minPort: mid, maxPort: hi }); closers.push(() => rs.close());
    const env = { PATH: process.env.PATH, HOME: tmp, LANG: 'C.UTF-8', TMPDIR: path.join(tmp, 'tmp'), [MARK]: run, OV_REHEARSAL_GUARD: tmp, NODE_ENV: 'test',
        ...(process.env.MEDIASOUP_WORKER_BIN ? { MEDIASOUP_WORKER_BIN: process.env.MEDIASOUP_WORKER_BIN } : {}),
        HOST: '127.0.0.1', PORT: String(port), DATA_DIR: path.join(tmp, 'data'), INDEXNOW_KEY: '', OV_OAUTH_CLIENT_SECRET: '', OV_CHAT_INTERNAL_URL: '',
        OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9', MEDIA_URL: media.url, VOD_AUDIO_WAIT_MS: '500', AI_HEAR_SEGMENT_SEC: '5',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: String(lo), MEDIASOUP_MAX_PORT: String(mid - 1),
        LIVE_MEDIA_PLANE: '1', LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, 'plane.sock'), LIVE_MEDIA_PLANE_SECRET: hex(32), RS_API_TEST_ORIGIN: rs.origin,
        // The only ports its Live, plane and relays may reach (the guard): its RTP range, its Live and its fakes.
        OV_REHEARSAL_PORTS: [`${lo}-${hi}`, port, new URL(media.url).port, new URL(dest.url).port, new URL(rs.origin).port, rs.sfuPort].join(',') };
    const unsafe = require('../server/drill').problems(env, { repoRoot: REPO, cwd: tmp });
    if (unsafe.length) throw Object.assign(new Error(unsafe.join('; ')), { refused: true });
    say(`release    ${REPO}`);
    say(`Live       ${origin}, DATA_DIR ${env.DATA_DIR}, database: embedded PGlite made now (no DATABASE_URL)`);
    say(`plane      socket ${env.LIVE_MEDIA_PLANE_SOCKET}, secret: 64 random hex characters made now (not shown)`);
    say(`RTP ports  plane ${lo}-${half}, Live's own worker ${half + 1}-${mid - 1}, fake RobotStreamer ${mid}-${hi} (free; clear of ${TAKEN.map(([, a, b]) => `${a}-${b}`).join(', ')})`);
    say(`fakes      Media ${media.url}, restream destination ${dest.url}, RobotStreamer ${rs.origin}`);
    say(`outside    no env file read; nothing connects anywhere but ports ${env.OV_REHEARSAL_PORTS} on 127.0.0.1; limits: nice ${os.getPriority()}, 1.5 GB, 5 minutes`);

    const plane = spawn(process.execPath, ['-r', __filename, path.join(REPO, 'server', 'media-plane', 'server.js')], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
    closers.push(() => new Promise((resolve) => { if (plane.exitCode !== null) return resolve(); plane.once('exit', resolve); plane.kill('SIGTERM'); }));
    let planeLog = '';
    for (const s of [plane.stdout, plane.stderr]) s.on('data', (d) => { planeLog += d; fs.appendFileSync(path.join(logs, 'plane.log'), d); });
    for (let i = 0; i < 200 && !/ready on/.test(planeLog); i++) await sleep(50);
    if (!/ready on/.test(planeLog)) throw new Error(`the media plane did not start: ${planeLog.slice(-1500)}`);
    let starts = 0;
    const begin = (extra, label) => startLive({ ...env, ...extra }, label, { cwd: tmp, nodeArgs: ['-r', __filename], logTo: path.join(logs, `live-${starts++}.log`) });
    let live = begin({ SEED: '1', RS_TOKEN: `rs_${hex(16)}`, DEST_URL: dest.url, DEST_KEY: key }, 'first start');
    closers.push(() => stopLive(live, 'SIGTERM'));
    const first = await live.ready;
    if (!first.ready) throw new Error(`Live's SFU did not attach to the plane:\n${live.log().slice(-2000)}`);
    const { agentId, ticket, studio: seeded } = first.seeded;

    const worker = await mediasoup.createWorker({ logLevel: 'error', rtcMinPort: lo, rtcMaxPort: mid - 1 });
    const vp8 = (await worker.createRouter({ mediaCodecs: require('../server/config').mediasoup.mediaCodecs }))
        .rtpCapabilities.codecs.find((c) => c.mimeType === 'video/VP8').preferredPayloadType;
    worker.close();
    const pages = await servePages(); closers.push(() => pages.close());
    const browser = await harness.launch({ tmpDir: tmp, args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'] });
    closers.push(() => browser.close());
    say(`publisher  headless ${browser.version}: a picture and a tone over WHIP, watched over WHEP; a studio and a player page on /ws/broadcast`);
    const page = await harness.openPage(browser, await browser.newContext()), studioPage = await harness.openPage(browser, await browser.newContext());
    const J = JSON.stringify, post = async (what) => (await fetch(`${origin}/fixture/${what}/${agentId}`, { method: 'POST' })).json();
    const state = async () => (await fetch(`${origin}/fixture/state/${agentId}`)).json();
    // A thumbnail and an AI frame, tried for 10 s: how long until one began that worked, and how long that one took.
    const grab = async () => {
        const t = Date.now();
        for (let k = Date.now(); Date.now() - t < 10000; k = Date.now()) if (Object.values(await post('stills')).every(Boolean)) return { wait: k - t, took: Date.now() - k };
        return { wait: Infinity, took: Infinity };
    };
    // While no Live is attached: the transport the plane holds for the stream's stills (its id and tag only).
    const heldStill = async () => (await askPlane(env)).list.filter((o) => o.t === 'transport' && o.appData && o.appData.still).map((o) => o.id).join(' ');
    await page.goto(pages.url, { maxMs: 5000 });
    let { whip, whep } = await page.evaluate(`__go(${J(origin)}, ${J(agentId)}, ${J(ticket)}, ${vp8}, true)`, 40000);
    await studioPage.goto(`${pages.url}broadcast`, { maxMs: 5000 });
    await studioPage.evaluate('new Promise((r) => { const t = setInterval(() => { if (window.__player) { clearInterval(t); r(true); } }, 20); })', 10000);
    const studio = await studioPage.evaluate(`__studio(${J(origin)}, ${seeded.streamId}, ${J(seeded.token)})`, 30000);
    const player = await studioPage.evaluate(`__player(${J(origin)}, ${seeded.streamId})`, 40000);
    const speech = await post('speech');
    if (!speech.capturing) throw new Error(`the speech capture did not start:\n${live.log().slice(-2000)}`);
    const segments = new Map();   // speech segment number → when it appeared
    const watch = setInterval(() => { try { for (const n of fs.readdirSync(speech.spool)) if (/^seg-\d{6}\.wav$/.test(n) && !segments.has(n)) segments.set(n, Date.now()); } catch { /* not yet */ } }, 50);
    closers.push(() => clearInterval(watch));
    for (let i = 0; i < 200 && !(media.report(Date.now() - 1000).packets > 10 && dest.report(Date.now() - 1000).chunks > 10
        && rs.report(Date.now() - 1000).packets > 10 && segments.size > 1); i++) await sleep(200);
    const was = await state(), still = await grab();
    const before = { publisher: whip.split('/').pop(), viewer: whep.split('/').pop(), 'player page': player.consumerId, studio: studio.producerId,
        recording: was.recording, 'ffmpeg restream': was.restreams.map((r) => r.pid).join(' '), RobotStreamer: rs.report(0).producers.join(' '),
        speech: pidsWith(speech.spool, 'ffmpeg').join(' ') };
    say(`flowing    recording, restream, RobotStreamer and speech; a thumbnail and an AI frame took ${still.took} ms`);

    const gap = Object.fromEntries(PARTS.map((p) => [p, 0])), bad = Object.fromEntries(PARTS.map((p) => [p, []]));
    const t0all = Date.now();
    let last = null;
    for (let n = 0; n < opts.restarts; n++) {
        const signal = n % 2 ? 'SIGKILL' : 'SIGTERM';
        const t0 = await page.evaluate('__now()'), b0 = await studioPage.evaluate('__now()'), t0ms = Date.now();
        await stopLive(live, signal);
        const held = await heldStill();
        if (!n) before.thumbnail = held;
        await sleep(1000);
        live = begin({}, `start after ${signal}`);
        if (!(await live.ready).ready) throw new Error(`Live's SFU did not attach again after ${signal}:\n${live.log().slice(-2000)}`);
        const back = Date.now() - t0ms;
        const grabbed = await grab();   // 5 to 7 s: ffmpeg's probe; the pages and the fakes go on meanwhile
        const r = await page.evaluate(`__report(${t0})`), b = await studioPage.evaluate(`__breport(${b0})`);
        const left = r.states.pub.some(([t, s]) => t >= t0 && s !== 'connecting' && s !== 'connected') || r.pub !== 'connected';
        const seen = { publisher: left ? Infinity : 0, viewer: r.view === 'connected' ? r.gap : Infinity, 'player page': b.gap,
            studio: b.studioStates.some((s) => s !== 'connecting' && s !== 'connected') ? Infinity : b.sentGap, recording: media.report(t0ms).gap,
            'ffmpeg restream': dest.report(t0ms).gap, RobotStreamer: rs.report(t0ms).gap, thumbnail: grabbed.wait };
        for (const [p, v] of Object.entries(seen)) gap[p] = Math.max(gap[p], v);
        if (b.answers.player.some((ok) => !ok)) bad['player page'].push('not taken back');
        if (b.answers.studio.some((ok) => !ok)) bad.studio.push('not taken back');
        last = { b, held };
        say(`restart ${n + 1}/${opts.restarts}  ${signal}: Live attached again ${back} ms after the signal; a thumbnail and an AI frame in ${grabbed.took} ms`);
    }
    // Speech: 5 s segments; a stall shows as one that comes late, a lost run as a hole in the numbering.
    const seg = [...segments].sort(([a], [b]) => a.localeCompare(b)), nums = seg.map(([f]) => Number(f.slice(4, 10)));
    for (let k = 1; k < seg.length; k++) if (seg[k][1] > t0all) gap.speech = Math.max(gap.speech, seg[k][1] - seg[k - 1][1] - 5000);
    if (nums.some((x, k) => k && x !== nums[k - 1] + 1)) bad.speech.push('a segment is missing');
    const end = await state(), media0 = media.report(0), dest0 = dest.report(0), rs0 = rs.report(0);
    if (media0.vods !== 1 || media0.stops !== 0) bad.recording.push(`${media0.vods} VOD(s), finished ${media0.stops} time(s)`);
    if (dest0.connections !== 1) bad['ffmpeg restream'].push(`${dest0.connections} publishers at the destination`);
    if (rs0.connections !== 1) bad.RobotStreamer.push(`${rs0.connections} sockets to RobotStreamer`);
    // Live still holds both sessions (a DELETE would reach them; the third act's own get one at the end).
    const held = (id) => (end.sessions.includes(id) ? id : 'gone');
    const after = { publisher: held(before.publisher), viewer: held(before.viewer),
        'player page': last.b.consumerId, studio: last.b.producerId, recording: end.recording,
        'ffmpeg restream': end.restreams.map((r) => r.pid).join(' '), RobotStreamer: rs0.producers.join(' '),
        speech: pidsWith(speech.spool, 'ffmpeg').join(' '), thumbnail: last.held };
    const rows = PARTS.map((p) => {
        const same = before[p] && before[p] === after[p];
        const why = [...(same ? [] : ['not the same']), ...bad[p], ...(gap[p] > LIMIT_MS ? ['over 500 ms'] : [])];
        return { part: p, before: String(before[p] || '-'), after: String(after[p] || '-'), gap: gap[p] === Infinity ? 'lost' : `${Math.round(gap[p])} ms`,
            result: why.length ? why.join(', ') : 'OK, under 500 ms' };
    });

    // The third act: the plane is killed with everything running (docs/media-plane.md, When the plane is away). Each part
    // comes back on Live's own worker: the WHIP publisher with a new offer once its connection leaves 'connected' (as an
    // encoder does), the studio when Live says its transport is gone, the player when its source is, and the rest by
    // Live's own restart rules. For each: how long it was away, and where it is now.
    const p0 = await page.evaluate('__now()'), s0 = await studioPage.evaluate('__now()');
    const planeKids = under(plane.pid);
    await new Promise((resolve) => { plane.once('exit', resolve); plane.kill('SIGKILL'); });
    const t0 = Date.now();
    const away = Object.fromEntries(PARTS.map((p) => [p, Infinity])), where = {}, bad3 = Object.fromEntries(PARTS.map((p) => [p, []]));
    const since = () => Date.now() - t0;
    // Its FFmpeg and relays end by themselves (docs/media-plane.md): an FFmpeg on the plane's death signal (setpriv), a
    // relay when its IPC channel closes. Nothing here ends them; one still running after 2 s is ended and counted.
    const running = (pid) => { try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
    const kidsGone = (async () => {
        for (let i = 0; i < 40 && planeKids.some(running); i++) await sleep(50);
        const left = planeKids.filter(running);
        for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
        if (left.length) bad3['ffmpeg restream'].push(`${left.length} FFmpeg or relay process(es) of the plane outlived it`);
        return { left: left.length, at: since() };
    })();
    const sdpPort = (sdp) => Number((/a=candidate:\S+ \d+ udp \d+ \S+ (\d+)/i.exec(sdp || '') || [])[1]);
    const oldPid = { restream: before['ffmpeg restream'], speech: before.speech };
    const oldProducers = before.RobotStreamer.split(' ');
    const publisher = (async () => {
        for (let i = 0; i < BACK_MS / 100 && await page.evaluate('__pub.connectionState') === 'connected'; i++) await sleep(100);
        await page.evaluate('__pub.close(); __view.close(); true');
        ({ whip, whep } = await page.evaluate(`__go(${J(origin)}, ${J(agentId)}, ${J(ticket)}, ${vp8}, true)`, 40000));
        away.publisher = since();
        where.publisher = sdpPort(await page.evaluate('__pub.remoteDescription.sdp'));
        where.viewer = sdpPort(await page.evaluate('__view.remoteDescription.sdp'));
    })().catch((err) => bad3.publisher.push(`no new offer: ${err.message}`));
    // A thumbnail and an AI frame, tried once the source is back (before it, the AI frame waits 6 s for one and fails):
    // away until a grab that works began (one takes 5 to 7 s itself, as before the kill).
    const thumbnail = publisher.then(async () => {
        for (;;) {
            const k = since();
            if (k > BACK_MS) return Infinity;
            const got = await post('stills').catch(() => null);
            if (got && Object.values(got).every(Boolean)) return k;
            await sleep(200);
        }
    });
    let newPusher = null, newRsAt = null;
    for (let i = 0; i < BACK_MS / 100 && PARTS.some((p) => p !== 'thumbnail' && away[p] === Infinity); i++) {
        await sleep(100);
        if (i % 20 === 19) await post('speech').catch(() => {});   // the timeline job's tick, every 2 s
        if (away.viewer === Infinity && away.publisher !== Infinity) {
            const first = await page.evaluate('(() => { const s = window.__samples || []; const k = s.findIndex((x) => x[1] > 0); return k >= 0 ? s[k][0] : null; })()');
            if (first != null) away.viewer = Math.round(first - p0);
        }
        const st = await studioPage.evaluate('({ studio: __b.studio.again[0] || null, player: __b.player.again[0] || null })');
        if (away.studio === Infinity && st.studio) away.studio = Math.round(st.studio - s0);
        if (away['player page'] === Infinity && st.player) {
            const b = await studioPage.evaluate(`__breport(${st.player})`);
            if (b.frames > 0) away['player page'] = Math.round(st.player - s0);
        }
        if (away.recording === Infinity && media.report(t0 + 200).packets > 5) away.recording = since();
        if (!newPusher) {
            const pid = dest.pushers().find((x) => String(x) !== oldPid.restream);
            if (pid) newPusher = { pid, at: Date.now(), parent: parentOf(pid) };
        }
        if (away['ffmpeg restream'] === Infinity && newPusher && dest.report(newPusher.at).chunks > 5) away['ffmpeg restream'] = since();
        if (!newRsAt && rs.report(0).producers.some((id) => !oldProducers.includes(id))) newRsAt = Date.now();
        if (away.RobotStreamer === Infinity && newRsAt && rs.report(newRsAt).packets > 5) away.RobotStreamer = since();
        if (away.speech === Infinity && pidsWith(speech.spool, 'ffmpeg').some((pid) => String(pid) !== oldPid.speech)
            && fs.readdirSync(speech.spool).some((f) => { try { return fs.statSync(path.join(speech.spool, f)).mtimeMs > t0 + 200; } catch { return false; } })) away.speech = since();
    }
    await publisher;
    away.thumbnail = await thumbnail;
    const kids = await kidsGone;
    say(`plane      killed (SIGKILL) with everything running; its ${planeKids.length} FFmpeg and relay process(es) ${kids.left
        ? `did not all end with it: ${kids.left} ended here after 2 s` : `ended by themselves within ${kids.at} ms`}`);
    const ready = await (await fetch(`${origin}/api/ready`)).json(), plane3 = ready.checks.media_plane.detail || {};
    const allOwn = plane3.attached === false && plane3.streams && plane3.streams.plane === 0 && plane3.streams.live >= 1;
    const ownProcess = (pids) => pids.length > 0 && pids.every((pid) => parentOf(pid) === live.child.pid);
    const pageLog = await studioPage.evaluate('__b.log.slice(-2).join("; ")');
    if (pageLog) bad3.studio.push(pageLog);
    where.studio = (await studioPage.evaluate('__ports("studio")'))[0];
    where['player page'] = (await studioPage.evaluate('__ports("player")'))[0];
    const own = { publisher: onOwn(where.publisher), viewer: onOwn(where.viewer), studio: onOwn(where.studio), 'player page': onOwn(where['player page']),
        recording: allOwn, RobotStreamer: allOwn, thumbnail: allOwn && away.thumbnail !== Infinity,
        'ffmpeg restream': !!newPusher && newPusher.parent === live.child.pid,
        speech: ownProcess(pidsWith(speech.spool, 'ffmpeg').filter((pid) => String(pid) !== oldPid.speech)) };
    const now3 = await state();
    if (!now3.stream || now3.stream.id !== was.stream.id || now3.stream.startedAt !== was.stream.startedAt) bad3.publisher.push('not the same stream');
    if (!allOwn) bad3.recording.push(`ready says ${JSON.stringify(plane3.streams || null)}`);
    const delWhep = (await fetch(new URL(whep, origin), { method: 'DELETE' })).status;
    const delWhip = (await fetch(new URL(whip, origin), { method: 'DELETE', headers: { Authorization: `Bearer ${ticket}` } })).status;
    if (delWhip !== 200) bad3.publisher.push(`its DELETE got ${delWhip}`);
    if (delWhep !== 200) bad3.viewer.push(`its DELETE got ${delWhep}`);
    say(`back       every part asked again; /api/ready: media_plane ${plane3.attached ? 'attached' : `away (${plane3.reason})`}, streams ${JSON.stringify(plane3.streams || null)}`);
    const killed = PARTS.map((p) => {
        const back = away[p] !== Infinity && away[p] <= BACK_MS;
        // After its source: from the publisher's new offer (the encoder's wait) until it worked again (Live's own, and the destination's).
        const after = FROM_SOURCE.includes(p) && back && away.publisher !== Infinity ? Math.max(0, Math.round(away[p] - away.publisher)) : null;
        const why = [...(back ? [] : [`not back within ${BACK_MS / 1000} s`]), ...(own[p] ? [] : ['not on Live\'s own worker']),
            ...(after !== null && after > AFTER_SOURCE_MS ? [`over ${AFTER_SOURCE_MS / 1000} s after its source`] : []), ...bad3[p]];
        return { part: p, away: back ? `${Math.round(away[p])} ms` : 'lost', after: after === null ? '-' : `${after} ms`, on: own[p] ? 'Live\'s own worker' : '?',
            result: why.length ? why.join(', ') : 'OK, back on Live\'s own worker' };
    });

    const refused = [planeLog, ...Array.from({ length: starts }, (_, k) => fs.readFileSync(path.join(logs, `live-${k}.log`), 'utf8'))]
        .join('').split('\n').filter((l) => l.startsWith('[rehearsal] refused')).length;
    if (refused) say(`outside    ${refused} connection(s) past the run's own ports refused (see the logs)`);
    return { rows, killed };
}

function table(rows, head = { part: 'part', before: 'before', after: 'after', gap: 'longest gap', result: 'result' }) {
    const cols = Object.keys(head);
    const cut = (s) => (s.length > 24 ? `${s.slice(0, 21)}...` : s);
    const width = cols.map((c) => Math.max(...[head, ...rows].map((r) => cut(r[c]).length)));
    return [head, ...rows].map((r) => cols.map((c, k) => (k === cols.length - 1 ? r[c] : cut(r[c]).padEnd(width[k]))).join('  ')).join('\n');
}

async function main(argv) {
    let opts;
    try { opts = parseArgs(argv); } catch (err) { console.error(err.message); return 2; }
    const no = refusals(opts);
    if (no.length) { for (const n of no) console.error(`refused: ${n}`); return 2; }
    const missing = [
        !require('openvibe-shared/browser-harness').findChrome() && 'Chrome (the publisher, the viewer, the player page and the studio)',
        spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status !== 0 && 'ffmpeg',
        !fs.existsSync(require('mediasoup').workerBin) && 'mediasoup\'s worker',
        !(() => { try { return require.resolve('@electric-sql/pglite'); } catch { return null; } })() && 'PGlite (@electric-sql/pglite, a dev dependency)',
    ].filter(Boolean);
    if (missing.length) { console.error(`cannot rehearse here, nothing was rehearsed: no ${missing.join(', no ')}`); return 2; }

    if (os.getPriority() < 10) os.setPriority(10);
    const run = hex(8), tmp = fs.mkdtempSync(path.join(opts.tmpdir, 'ov-rehearsal-'));
    fs.mkdirSync(path.join(tmp, 'logs'));
    spawn(process.execPath, [__filename, '--watchdog', String(process.pid), tmp, run, opts.keepLogs || ''], { detached: true, stdio: 'ignore' }).unref();
    process.env[MARK] = run;   // every process it starts from here on carries it (the watchdog does not: it outlives them)
    process.chdir(tmp);   // so nothing reads a .env from the release directory
    const say = (line) => { try { console.log(line); } catch { /* no terminal */ } fs.appendFileSync(path.join(tmp, 'logs', 'rehearsal.txt'), `${line}\n`); };
    process.stdout.on('error', () => {});
    say(`rehearsal  ${run} in ${tmp}`);
    const closers = [];
    let finishing = null;
    const finish = (code) => finishing || (finishing = (async () => {
        for (const close of closers.reverse()) await Promise.race([Promise.resolve().then(close).catch(() => {}), sleep(5000)]);
        await sweep(run);
        try { keepLogs(tmp, opts.keepLogs); } catch (err) { say(`the logs could not be kept: ${err.message}`); }
        process.chdir(opts.tmpdir);
        fs.rmSync(tmp, { recursive: true, force: true });
        return code;
    })());
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.on(sig, () => {
            let why = sig;
            try { why = fs.readFileSync(path.join(tmp, 'stop'), 'utf8'); } catch { /* not the watchdog */ }
            say(`stopped: ${why}; ending everything it started`);
            finish(sig === 'SIGINT' ? 130 : 1).then((code) => process.exit(code));
        });
    }
    let code;
    try {
        const { rows, killed } = await rehearse(opts, tmp, run, closers, say);
        say(`\nLive restarted ${opts.restarts} time(s):\n${table(rows)}\n`);
        say(`The plane killed:\n${table(killed, { part: 'part', away: 'away', after: 'after its source', on: 'now on', result: 'result' })}\n`);
        code = [...rows, ...killed].every((r) => r.result.startsWith('OK')) ? 0 : 1;
        say(code === 0 ? 'every part is OK' : 'not every part is OK');
    } catch (err) {
        if (!finishing) say(`${err.refused ? 'refused' : 'failed'}: ${err.message}`);
        code = err.refused ? 2 : 1;
    }
    return finish(code);
}

if (require.main === module) {
    if (process.argv[2] === '--watchdog') watchdog(Number(process.argv[3]), process.argv[4], process.argv[5], process.argv[6] || null);
    else main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
} else if (process.env.OV_REHEARSAL_GUARD) {
    guardOutside(process.env.OV_REHEARSAL_GUARD);
}
module.exports = { refusals, portSet, udpTarget };
