'use strict';
/*
 * For the media plane's restream tests (test/media-plane-restart.test.js, test/media-plane-restream.test.js): a fake
 * restream destination, and a raw look at what the plane answers.
 */
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// Whether a socket listens on this loopback port, read from /proc/net/tcp (state 0A) and not by connecting: the ingest
// takes one connection, so a probe would be its publisher.
function listening(port) {
    try {
        return fs.readFileSync('/proc/net/tcp', 'utf8').split('\n').slice(1).some((line) => {
            const [, local, , state] = line.trim().split(/\s+/);
            return state === '0A' && !!local && parseInt(local.split(':')[1], 16) === port;
        });
    } catch { return false; }
}
// Until the ingest listens, for up to a minute, or until it has exited. A fixed 300 ms was a clock: on a busy machine
// FFmpeg was not listening yet, the publisher's connection was refused, and it ended (the plane's FFmpeg did not push,
// seen 12-31).
async function ingestReady(proc, port) {
    for (const end = Date.now() + 60000; Date.now() < end && proc.exitCode === null && proc.signalCode === null;) {
        if (listening(port)) return true;
        await sleep(20);
    }
    return listening(port);
}

// A restream destination: an RTMP ingest (ffmpeg -listen) that takes only its key, behind a proxy that notes when the
// restream's data arrives and how many publishers connect.
async function fakeDestination(key) {
    let inner = await freePort();
    const outer = await freePort();
    // One publisher at a time, as an RTMP ingest takes one per key: once it ends, the next publisher gets a new one.
    const listen = () => spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${inner}/app/${key}`,
        '-c', 'copy', '-f', 'null', '-'], { stdio: 'ignore' });
    const ingests = [listen()];
    if (!await ingestReady(ingests[0], inner)) throw new Error('the fake destination\'s RTMP ingest did not listen');
    const at = [], sockets = [];
    let connections = 0;
    const server = net.createServer(async (c) => {
        connections++;
        const ingest = ingests[ingests.length - 1];
        if (ingest.exitCode !== null || ingest.signalCode !== null) {
            c.pause();
            inner = await freePort();
            ingests.push(listen());
            if (!await ingestReady(ingests[ingests.length - 1], inner)) { c.destroy(); return; }
        }
        const up = net.connect(inner, '127.0.0.1');
        sockets.push(c, up);
        c.on('data', () => at.push(Date.now()));
        c.pipe(up); up.pipe(c);
        up.on('error', () => c.destroy()); c.on('error', () => up.destroy());
    });
    await new Promise((resolve) => server.listen(outer, '127.0.0.1', resolve));
    const mark = `127.0.0.1:${outer}/app/`;
    return {
        url: `rtmp://127.0.0.1:${outer}/app`,
        report(t0) {
            const all = at.filter((t) => t >= t0);
            let gap = all.length ? Date.now() - all[all.length - 1] : Infinity;
            for (let k = 1; k < all.length; k++) gap = Math.max(gap, all[k] - all[k - 1]);
            return { chunks: all.length, gap, connections };
        },
        // The processes on this machine that push to it (today's FFmpeg has the address on its command line).
        pushers: () => fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((pid) => {
            try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(mark); } catch { return false; }
        }).map(Number),
        close() { for (const c of sockets) c.destroy(); server.close(); for (const i of ingests) i.kill('SIGKILL'); },
    };
}

// What the plane answers a client with the secret while no Live is attached: its hello and its list, and the raw text
// of everything it sent (its events too).
function askPlane(env) {
    return new Promise((resolve, reject) => {
        const s = net.createConnection(env.LIVE_MEDIA_PLANE_SOCKET);
        let raw = '';
        const answer = (id) => raw.split('\n').slice(0, -1).map((l) => JSON.parse(l)).find((m) => m.id === id);
        s.setEncoding('utf8');
        s.on('data', (d) => { raw += d; if (answer(0) && answer(1)) s.end(); });
        s.on('close', () => resolve({ raw, hello: answer(0) && answer(0).r, list: (answer(1) && answer(1).r) || [] }));
        s.on('error', reject);
        s.on('connect', () => s.write(`${JSON.stringify({ id: 0, m: 'hello', a: { secret: env.LIVE_MEDIA_PLANE_SECRET, protocol: 1 } })}\n${JSON.stringify({ id: 1, m: 'state', a: {} })}\n`));
    });
}

module.exports = { fakeDestination, askPlane };
