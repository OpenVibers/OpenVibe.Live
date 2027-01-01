'use strict';
/*
 * After a RobotStreamer passthrough ends for good, Live looks whether RobotStreamer shows the robot offline and signs
 * off again while it does not (server/integrations/rs-signoff.js). A fake RobotStreamer on 127.0.0.1 answers
 * everything (its page over plain HTTP, its SFU's protoo socket on a self-signed wss:// that is the test's only root, no mediasoup needed); nothing
 * leaves the machine. Its robot is online while a broadcaster produces and offline when that line closes, unless `lose`
 * is above 0: then that sign-off is lost (online, last_online still moving), as RobotStreamer did on 12-31. `sender`
 * is somebody else sending there: a viewer's join gets a newConsumer.
 *
 *  - Offline at the first look: done, no line to the SFU opened, the end cleared from the slot's row.
 *  - Still online, nobody in the room: a viewer look, then a sign-off (join as the broadcaster, produce video and sound,
 *    close); freed on the first try, and on the third when RobotStreamer loses two sign-offs. The streamer's row says
 *    "RobotStreamer still shows you live. Signing off again." meanwhile, nothing once it is offline.
 *  - Somebody else sends there (a newConsumer at the viewer look): left alone, no sign-off.
 *  - A go-live (rs-passthrough-relay start()) while the check waits, looks at the page, looks as a viewer, and between
 *    the sign-off's join and close: the check ends at once, its line closed, nothing more asked.
 *  - A restart of Live in between: the end kept on the row is looked at again (resume); not one older than 24 hours,
 *    not a robot a live slot sends to. Nothing under LIVE_DRILL.
 *  - The relay closes the line first, then the video connection; its own close starts no second restart.
 *
 *   node test/rs-signoff.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const WebSocket = require('ws');

process.env.NODE_ENV = 'test';
const lines = [];
const realLog = console.log;
console.log = (...a) => { const l = a.join(' '); lines.push(l); if (process.env.RS_SIGNOFF_DEBUG) realLog(l); };
console.warn = console.log;

async function fakeRobotStreamer() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-signoff-'));
    const tls = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem',
        '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { cwd: dir, encoding: 'utf8' });
    if (tls.status !== 0) throw new Error(`openssl: ${tls.stderr}`);
    // The line to the video server is checked (server/integrations/rs-tls.js): this certificate is the test's only root.
    process.env.RS_TLS_TEST_CA = path.join(dir, 'cert.pem');
    const robot = { online: false, lastOnline: 0, lose: 0, sender: false, pages: 0, pageDelayMs: 0 };
    const calls = [], tokens = [], sockets = new Set();
    const sfu = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) });
    const wss = new WebSocket.Server({ server: sfu, handleProtocols: (p) => (p.has('protoo') ? 'protoo' : false) });
    const fingerprint = Array.from({ length: 32 }, () => 'AB').join(':');
    wss.on('connection', (ws) => {
        sockets.add(ws);
        let consuming = false, producing = false;
        ws.on('close', () => {
            sockets.delete(ws);
            calls.push({ method: 'close' });
            if (producing && robot.lose > 0) robot.lose--;
            else if (producing) { robot.online = false; robot.lastOnline = Date.now(); }
        });
        ws.on('message', (raw) => {
            const msg = JSON.parse(String(raw));
            if (!msg.request) return;
            const d = msg.data || {};
            calls.push({ method: msg.method, kind: d.kind, consuming: !!d.consuming });
            let data = {};
            if (msg.method === 'getRouterRtpCapabilities') data = { codecs: [], headerExtensions: [] };
            if (msg.method === 'createWebRtcTransport') {
                tokens.push(d.streamkey); consuming = !!d.consuming;
                data = { id: `t${calls.length}`, iceParameters: { usernameFragment: 'fakeufrag', password: 'fakepasswordfakepassword', iceLite: true },
                    iceCandidates: [{ foundation: 'udp', priority: 1076302079, ip: '127.0.0.1', protocol: 'udp', port: 9, type: 'host' }],
                    dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: fingerprint }] } };
            }
            if (msg.method === 'join' && consuming && robot.sender) ws.send(JSON.stringify({ request: true, id: 1, method: 'newConsumer', data: { kind: 'video' } }));
            if (msg.method === 'produce') { producing = true; robot.online = true; robot.lastOnline = Date.now(); data = { id: `p${calls.length}` }; }
            ws.send(JSON.stringify({ response: true, id: msg.id, ok: true, data }));
        });
    });
    await new Promise((r) => sfu.listen(0, '127.0.0.1', r));
    const api = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            robot.pages++;
            const robotId = JSON.parse(body).robot_id;
            // On RobotStreamer last_online moves every 30 s while the robot shows online; here it is now.
            // The shape it answers (12-31): last_online beside the list, in microseconds; the list holds who is on air or was
            // lately (robot.listed false: in no list, as a robot long offline).
            const entry = { robot_id: robotId, robot_name: 'A robot', status: robot.online ? 'online' : 'offline', viewers: 0, video_type: 'webrtc' };
            const last = robot.noTicks ? null : new Date(robot.online ? Date.now() : robot.lastOnline).toISOString().replace('Z', '000Z');
            const answer = () => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ rtc_sfu: { host: '127.0.0.1', port: sfu.address().port }, status: true, last_online: last,
                title_data: { owner_id: '9', owner_name: 'alex', robot_id: robotId, robot_name: 'A robot' }, robots: robot.listed === false ? [] : [{ robots: [entry] }] })); };
            if (robot.pageDelayMs) setTimeout(answer, robot.pageDelayMs); else answer();
        });
    });
    await new Promise((r) => api.listen(0, '127.0.0.1', r));
    return {
        origin: `http://127.0.0.1:${api.address().port}`, robot, calls, tokens, open: () => sockets.size,
        async close() { for (const ws of sockets) ws.terminate(); wss.close(); sfu.close(); api.close(); fs.rmSync(dir, { recursive: true, force: true }); },
    };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn()) return; await wait(25); }
    throw new Error(`timed out waiting for ${what}`);
}

(async () => {
    const fake = await fakeRobotStreamer();
    process.env.RS_API_TEST_ORIGIN = fake.origin;
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const relay = require('../server/integrations/rs-passthrough-relay');
    const signoff = require('../server/integrations/rs-signoff');
    const drill = require('../server/drill');
    relay._sfu = { ready: false, closePlainConsumer() {} };   // no SFU of ours: a start fails, as before its source comes
    relay._sourceLiveOverride = async () => true;
    Object.assign(signoff.times, { firstMs: 40, again: [60, 80, 100, 120, 140, 160], viewMs: 250, holdMs: 250, goneMs: 55 });

    await raw.prepare("INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (901, 'rsbye', 'rsbye', 'rsbye@x', 'x', 'streamer')").run();
    const slot = async (slug) => Number((await raw.prepare('INSERT INTO managed_streams (user_id, slug, title, stream_key) VALUES (901, ?, ?, ?) RETURNING id').run(slug, slug, `key-${slug}`)).lastInsertRowid);
    const rsRow = async (slotId, robotId) => Number((await raw.prepare(`INSERT INTO robotstreamer_integrations (user_id, managed_stream_id, enabled, token, robot_id)
        VALUES (901, ?, 1, ?, ?) RETURNING id`).run(slotId, `tok-${robotId}`, robotId)).lastInsertRowid);
    const endedAt = async (id) => (await raw.prepare('SELECT passthrough_ended_at FROM robotstreamer_integrations WHERE id = ?').get(id)).passthrough_ended_at;
    const before = (robotId) => ({ robotId, token: `tok-${robotId}`, userId: 901, endedAt: Date.now() - 120000 });
    const produced = () => fake.calls.filter((c) => c.method === 'produce').length;
    const reset = () => { fake.calls.length = 0; require('../server/integrations/rs-outbound-cap').hits.length = 0; /* each case has its own minute */ Object.assign(fake.robot, { online: true, lose: 0, sender: false, pages: 0, pageDelayMs: 0, listed: true, noTicks: false, lastOnline: Date.now() }); };
    let streamIds = 100;
    /** A go-live for this robot, as robotstreamer-service starts it; its session is then taken away again. */
    const goLive = async (robotId) => {
        const id = ++streamIds;
        assert.equal(await relay.start({ id, user_id: 901 }, { id: null, robot_id: robotId, token: `tok-${robotId}` }), true);
        relay.sessions.delete(id);
    };
    const quiet = async (what) => {
        const pages = fake.robot.pages, calls = fake.calls.length;
        await until(`${what}: its line closed`, () => fake.open() === 0);
        await wait(400);
        assert.equal(fake.robot.pages, pages, `${what}: no page look after the go-live`);
        assert.deepEqual(fake.calls.slice(calls).filter((c) => c.method !== 'close'), [], `${what}: nothing more asked`);
        assert.equal(signoff.jobs.size, 0); assert.equal(signoff.noteFor(901), null);
    };

    try {
        // ── The relay's close: line first, then the video connection; its own close is no restart ──────────────
        {
            const server = new WebSocket.Server({ port: 0, host: '127.0.0.1' });
            await new Promise((r) => server.once('listening', r));
            const order = [];
            server.on('connection', (ws) => ws.on('close', () => order.push('line')));
            const { ProtooPeer } = relay._internals;
            let restarts = 0;
            const peer = new ProtooPeer(`ws://127.0.0.1:${server.address().port}/`, '7', () => { restarts++; });
            await peer.connect();
            const session = { ingests: [], peer, pc: { close() { order.push('video'); } } };
            relay._teardown(session);
            assert.equal(session.peer, null); assert.equal(session.pc, null);
            await until('both closed', () => order.length === 2, 3000);
            assert.deepEqual(order, ['line', 'video'], 'the line closes first, as RobotStreamer\'s own page does');
            await wait(100);
            assert.equal(restarts, 0, 'the relay\'s own close does not start a (second) restart');
            // A line whose close never comes back holds the video connection 500 ms at most.
            const t0 = Date.now(); let closed = 0;
            await relay._internals.closeInOrder({ close: () => new Promise((r) => setTimeout(r, 500)) }, { close() { closed = Date.now(); } });
            assert.ok(closed - t0 < 700);
            server.close();
        }

        // ── Offline at the first look: done ───────────────────────────────────────────────────────────────
        {
            reset(); fake.robot.online = false;
            const s1 = await slot('a'), id = await rsRow(s1, '31');
            relay.sessions.set(1, relay._newSession({ id: 1, user_id: 901 }, await db.getRobotStreamerIntegrationBySlot(901, s1)));
            relay.stop(1);
            await until('the end on the row', async () => (await endedAt(id)) != null);
            await until('the look', () => fake.robot.pages === 1);
            await until('done', async () => signoff.jobs.size === 0 && (await endedAt(id)) == null);
            assert.equal(fake.calls.length, 0, 'no line to the video server');
            assert.equal(signoff.noteFor(901), null);
        }

        // ── In no list: offline by its ticks, and nothing to tell the streamer when the page says nothing at all ──
        {
            reset(); fake.robot.online = false; fake.robot.listed = false; fake.robot.lastOnline = Date.now() - 10 * 60 * 1000;
            await signoff.start({ ...before('36'), endedAt: Date.now() - 10 * 60 * 1000 }).done;
            assert.equal(fake.robot.pages, 1, 'one look: no tick for ten minutes is offline');
            assert.equal(fake.calls.length, 0);
            reset(); fake.robot.listed = false; fake.robot.noTicks = true;
            await signoff.start(before('37')).done;
            assert.equal(fake.calls.length, 0, 'no sign-off on no answer');
            assert.equal(signoff.noteFor(901), null, 'the streamer is not told something nobody knows');
            reset(); fake.robot.listed = false;   // stuck and in no list: still freed
            const job = signoff.start(before('38'));
            await job.done;
            assert.equal(job.tries, 1);
            assert.equal(fake.robot.online, false);
        }

        // ── Stuck, nobody there: freed on the first try ─────────────────────────────────────────────────────
        {
            reset();
            const job = signoff.start(before('32'));
            await until('the sign-off', () => signoff.noteFor(901) === signoff.STILL);
            await until('offline', () => !fake.robot.online);
            await job.done;
            assert.equal(job.tries, 1);
            const methods = fake.calls.map((c) => c.method + (c.consuming ? '(viewer)' : '') + (c.kind ? `:${c.kind}` : ''));
            assert.deepEqual(methods, ['getRouterRtpCapabilities', 'createWebRtcTransport(viewer)', 'join', 'close',
                'getRouterRtpCapabilities', 'createWebRtcTransport', 'connectWebRtcTransport', 'join', 'produce:video', 'produce:audio', 'close']);
            assert.equal(fake.tokens.includes('tok-32'), true, 'signed off as the robot\'s broadcaster (its streamkey)');
            assert.equal(signoff.noteFor(901), null, 'nothing to say once RobotStreamer shows it offline');
            assert.equal(fake.robot.pages, 2);
        }

        // ── Stuck, two sign-offs lost: freed on the third ───────────────────────────────────────────────────
        {
            reset(); fake.robot.lose = 2;
            const job = signoff.start(before('33'));
            await job.done;
            assert.equal(job.tries, 3); assert.equal(produced(), 6); assert.equal(fake.robot.online, false);
            assert.equal(signoff.noteFor(901), null);
        }

        // ── A real sender there: left alone ───────────────────────────────────────────────────────────────
        {
            reset(); fake.robot.sender = true;
            const job = signoff.start(before('34'));
            await job.done;
            assert.equal(job.tries, 0); assert.equal(produced(), 0, 'no sign-off over somebody\'s stream');
            await wait(300);
            assert.equal(fake.robot.pages, 1, 'and no more looks');
            assert.ok(lines.some((l) => /somebody else sends/.test(l)));
        }

        // ── The database gives no answer once, right before the sign-off: the check goes on ──
        {
            reset();
            const real = db.robotStreamerRobotWanted; let asked = 0;
            db.robotStreamerRobotWanted = async (id) => { if (++asked === 2) throw new Error('no answer'); return real(id); };
            const job = signoff.start(before('51'));
            assert.equal(signoff.pendingFor(901), true, 'the page is told that the end is still looked at');
            assert.equal(signoff.pendingFor(902), false, 'and nobody else is');
            await job.done;
            assert.equal(signoff.pendingFor(901), false, 'done: the page may stop asking');
            db.robotStreamerRobotWanted = real;
            assert.ok(asked >= 4, `asked again after no answer (${asked})`);
            assert.equal(job.tries, 1); assert.equal(fake.robot.online, false, 'freed all the same');
        }

        // ── Live stops with a restream running: its end is on the row for the next Live ──
        {
            reset(); fake.robot.online = false;
            const s1 = await slot('stop'), id = await rsRow(s1, '52');
            relay.sessions.set(77, relay._newSession({ id: 77, user_id: 901 }, await db.getRobotStreamerIntegrationBySlot(901, s1)));
            assert.equal(relay.stopAll(), 1);
            await until('the end on the row', async () => (await endedAt(id)) != null);
            assert.equal(signoff.jobs.size, 0, 'no look while Live stops');
            await db.clearRobotStreamerEnded(id, await endedAt(id));
        }

        // ── …and the shutdown waits for that write before it closes the database (a slow one, a failed one) ──
        {
            reset(); fake.robot.online = false;
            const s1 = await slot('stop-slow'), id = await rsRow(s1, '53');
            const s2 = await slot('stop-fail'), bad = await rsRow(s2, '54');
            const real = db.markRobotStreamerEnded; const done = [];
            db.markRobotStreamerEnded = async (rowId, at) => {
                await new Promise((r) => setTimeout(r, 300));
                if (rowId === bad) throw new Error('no answer');
                await real(rowId, at); done.push(rowId);
            };
            try {
                relay.sessions.set(78, relay._newSession({ id: 78, user_id: 901 }, await db.getRobotStreamerIntegrationBySlot(901, s1)));
                relay.sessions.set(79, relay._newSession({ id: 79, user_id: 901 }, await db.getRobotStreamerIntegrationBySlot(901, s2)));
                assert.equal(relay.stopAll(), 2);
                await signoff.settled();
                assert.deepEqual(done, [id], 'settled() came after the slow write, and a failed one did not hold it up');
                assert.ok((await endedAt(id)) != null, 'the end is on the row before the database closes');
            } finally { db.markRobotStreamerEnded = real; }
            await db.clearRobotStreamerEnded(id, await endedAt(id));
        }

        for (const v of [1798768020, 1798768020000, 1798768020000000, '1798768020000000', '2027-01-01T01:47:00.000000Z', '2027-01-01 01:47:00']) {
            const at = signoff.robotState({ last_online: v }, '1').lastOnline;
            assert.equal(at, 1798768020000, `last_online ${v}`);
        }

        // ── Never signs off for good: six tries, then one line ────────────────────────────────────────────────
        {
            reset(); fake.robot.lose = 99;
            const job = signoff.start(before('35'));
            await until('the last sign-off', () => job.tries === 6, 30000);
            await job.done;
            assert.equal(produced(), 12, 'six sign-offs, no more');
            assert.equal(signoff.noteFor(901), signoff.GAVE_UP);
            assert.equal(lines.filter((l) => /giving up/.test(l)).length, 1);
            await goLive('35');
            assert.equal(signoff.noteFor(901), null, 'a go-live of that robot takes the note away');
        }

        // ── A go-live during each step ─────────────────────────────────────────────────────────────────────
        reset(); signoff.times.firstMs = 5000;
        signoff.start(before('36'));
        await goLive('36');
        await quiet('while it waits');
        signoff.times.firstMs = 40;

        reset(); fake.robot.pageDelayMs = 400;
        signoff.start(before('37'));
        await wait(200);
        await goLive('37');
        await wait(500);
        await quiet('during the page look');

        reset();
        signoff.start(before('38'));
        await until('the viewer\'s join', () => fake.calls.some((c) => c.method === 'join'));
        await goLive('38');
        await quiet('during the viewer look');
        assert.equal(produced(), 0);

        reset();
        signoff.start(before('39'));
        await until('the sign-off\'s produce', () => produced() === 2);
        await goLive('39');
        await quiet('between join and close');

        // ── A restart of Live in between: the ends kept on the rows ─────────────────────────────────────────
        {
            reset();
            const fresh = await rsRow(await slot('b'), '40');
            const old = await rsRow(await slot('c'), '41');
            const s3 = await slot('d'), wanted = await rsRow(s3, '42');
            await db.markRobotStreamerEnded(fresh, Date.now() - 200000);
            await db.markRobotStreamerEnded(old, Date.now() - 25 * 3600 * 1000);
            await db.markRobotStreamerEnded(wanted, Date.now() - 200000);
            await raw.prepare("INSERT INTO streams (user_id, managed_stream_id, title, is_live, protocol) VALUES (901, ?, 'on', 1, 'webrtc')").run(s3);
            signoff.jobs.clear();   // a new process: no timer left
            assert.equal(await signoff.resume(), 2, 'the two ends of the last 24 hours');
            await until('both done', () => signoff.jobs.size === 0);
            await wait(100);
            assert.equal(produced(), 2, 'signed off once: the robot a live slot sends to was not touched');
            assert.equal(await endedAt(fresh), null, 'confirmed offline, cleared');
            assert.notEqual(await endedAt(wanted), null, 'the live slot\'s end stays for its own end');
            assert.notEqual(await endedAt(old), null);
        }

        // ── LIVE_DRILL: nothing ─────────────────────────────────────────────────────────────────────────
        {
            reset();
            drill.enabled = true;
            try {
                assert.equal(signoff.start(before('43')), null);
                assert.equal(signoff.ended({ robotId: '43', token: 'tok-43' }), null);
                assert.equal(await signoff.resume(), 0);
            } finally { drill.enabled = false; }
            await wait(200);
            assert.equal(fake.robot.pages, 0);
        }

        assert.equal(lines.some((l) => /tok-\d+/.test(l)), false, 'no token in the log');
        realLog('rs-signoff: all checks passed');
    } finally {
        for (const s of relay.sessions.values()) if (s.restartTimer) clearTimeout(s.restartTimer);
        await fake.close();
        await db.closeDb?.();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
