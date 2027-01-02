'use strict';

// Always on, what a viewer sees: the channel's rerun plays through GET /api/streams/channel/:username/rerun.flv (OpenRestream's
// HTTP-FLV of it, here a fake worker on loopback) only while the channel answer says `rerun`; its feeds are counted apart
// from live viewers (the channel answer, the admin status); the stream list's `on_a_loop` names the channel, never as a
// stream; and when the streamer takes the same session over, the rerun's feeds end, so the live picture never plays under
// a Rerun chip.

const assert = require('assert');
const http = require('http');

process.env.OPENRE_URL = 'http://127.0.0.1:9';   // configured; every call below is stubbed
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_RERUNS;

const SES = (n) => `ses_01J0000000000000000000P${String(n).padStart(3, '0')}`;
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(() => resolve()));

// A GET that resolves with its status once the first bytes (or the end) came, and tells when the body ends.
function watch(port, path) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
            let first = null;
            const ended = new Promise((done) => { res.on('end', done); res.on('close', done); });
            res.once('data', (chunk) => { first = chunk; resolve({ status: res.statusCode, first, ended, req }); });
            res.on('end', () => resolve({ status: res.statusCode, first, ended, req }));
            res.resume();
        });
        req.on('error', reject);
    });
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (821, 'rewinder', 'Rewinder', 'x')").run();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (822, 'grownup', 'Grown Up', 'x')").run();
    await db.ensureChannel(821); // the channel the status check reads
    const slotOf = async (user, n) => {
        const id = Number((await db.createManagedStream({ user_id: user, title: 'Main', protocol: 'rtmp', streaming_method: 'obs', stream_key: String(n).repeat(32) })).lastInsertRowid);
        await db.run(`UPDATE managed_streams SET ingest_authority = 'openre', openre_stream_id = 'std_01J000000000000000000000${n}P' WHERE id = ?`, [id]);
        return id;
    };
    const slot = await slotOf(821, 1);
    const adultSlot = await slotOf(822, 2);
    await db.run('UPDATE managed_streams SET is_nsfw = 1 WHERE id = ?', [adultSlot]);

    const mirror = require('../server/openre/mirror');
    const reruns = require('../server/openre/reruns');
    const player = require('../server/openre/rerun-player');
    const client = require('../server/openre/openre-client');
    const event = (type, n, revision, slotId, extra = {}) => ({
        event_id: `evt_player_${type}_${n}_${revision}`, event_type: `openre.session.${type}`, version: 1, source: 'openre',
        subject: { type: 'ingest_session', id: SES(n), revision },
        payload: { session_id: SES(n), external_refs: [{ service: 'live', type: 'managed_stream', id: String(slotId) }],
            mirror_to_live: true, protocol: 'rtmp', started_at: new Date().toISOString(), ...extra },
    });
    const apply = (e) => d.tx(() => mirror.apply(e));
    const liveRows = async () => (await d.prepare('SELECT count(*)::int AS n FROM streams WHERE user_id = 821 AND is_live = 1').get()).n;

    // The OpenRestream worker's relay: FLV bytes for the session it holds, kept open like a live feed.
    const worker = http.createServer((req, res) => {
        if (req.url !== `/live/${SES(1)}.flv`) { res.statusCode = 404; return res.end(); }
        res.writeHead(200, { 'Content-Type': 'video/x-flv' });
        res.write(Buffer.from('FLV\x01\x05'));
        return undefined;
    });
    const workerPort = await listen(worker);
    let descriptor = { flv: { internal_url: `http://127.0.0.1:${workerPort}/live/${SES(1)}.flv` } };
    const realPlayback = client.playback;
    const realGet = client.getSession;
    client.playback = async () => descriptor;

    const app = require('express')();
    app.get('/api/streams/channel/:username/rerun.flv', player.route);
    // The offline channel page's status check, as it is served (server/streaming/routes.js).
    app.use('/api/streams', require('../server/streaming/routes'));
    const site = http.createServer(app);
    const port = await listen(site);
    const url = '/api/streams/channel/rewinder/rerun.flv';
    const ask = async () => {
        const r = await fetch(`http://127.0.0.1:${port}/api/streams/channel/rewinder/live`);
        assert.strictEqual(r.status, 200, 'the status check answers');
        return await r.json();
    };

    try {
        // Off: no player, no row, nothing listed.
        assert.strictEqual((await watch(port, url)).status, 404, 'LIVE_RERUNS off: no rerun to play');
        assert.deepStrictEqual(await reruns.onALoop(), []);
        assert.ok(!('rerun' in await ask()), 'off: the status check says nothing about a rerun');
        console.log('  ✓ off: the player answers 404 and no channel is on a loop');

        process.env.LIVE_RERUNS = '1';
        assert.strictEqual((await watch(port, url)).status, 404, 'no rerun plays on the channel yet');
        assert.strictEqual((await apply(event('started', 1, 1, slot, { rerun: true }))).outcome, 'rerun');
        assert.strictEqual((await apply(event('started', 2, 1, adultSlot, { rerun: true }))).outcome, 'rerun');

        // What OpenRestream says about the rerun (the 30 s reconcile): the recording's day and its picture.
        const firstAnswer = client.getSession = async (id) => ({ id, state: 'live', revision: 1, rerun: true,
            thumbnail_url: id === SES(1) ? 'https://media.example/t/1.webp' : null, media_info: { source: 'rerun', recorded_at: Date.parse('2026-12-20T18:00:00Z') } });
        assert.strictEqual(await reruns.reconcile(), 0);

        const a = await watch(port, url);
        assert.strictEqual(a.status, 200, 'the rerun plays');
        assert.strictEqual(String(a.first), 'FLV\x01\x05', 'the bytes are OpenRestream\'s relay of the rerun');
        const b = await watch(port, url);
        assert.strictEqual(b.status, 200);
        const shown = await reruns.forChannel(821);
        assert.strictEqual(shown.viewers, 2, 'the rerun\'s viewers are its own');
        assert.strictEqual(shown.recorded_at, '2026-12-20T18:00:00.000Z', 'the recording\'s day');
        assert.strictEqual(await liveRows(), 0, 'its viewers make no live stream');
        const status = await reruns.status();
        assert.strictEqual(status.rerun_viewers, 2, 'the operator sees rerun viewers apart');
        assert.strictEqual(status.reruns.find((r) => r.session_id === SES(1)).viewers, 2);
        console.log('  ✓ the channel\'s player streams the rerun; its viewers are counted apart, with the recording\'s day');

        // The offline page's status check says the rerun plays, so an open page starts it without a reload; when the
        // next recording starts, OpenRestream names it and its day (media_info, ISO) and the check says that day.
        const asked = await ask();
        assert.deepStrictEqual(asked.streams, [], 'a rerun is never a stream');
        assert.deepStrictEqual({ rerun: asked.rerun.rerun, day: asked.rerun.recorded_at, viewers: asked.rerun.viewers },
            { rerun: true, day: '2026-12-20T18:00:00.000Z', viewers: 2 });
        assert.ok(!('session_id' in asked.rerun), 'it names no OpenRestream session');
        client.getSession = async (id) => ({ id, state: 'live', revision: 1, rerun: true,
            media_info: { source: 'rerun', recording_id: 'rec_old', recorded_at: '2026-12-12T19:00:00.000Z' } });
        await reruns.reconcile();
        assert.strictEqual((await ask()).rerun.recorded_at, '2026-12-12T19:00:00.000Z', 'the day of the recording that plays now');
        client.getSession = firstAnswer; // round again: the first recording plays
        await reruns.reconcile();
        assert.strictEqual((await ask()).rerun.recorded_at, '2026-12-20T18:00:00.000Z', 'and the first day again when the list loops');
        console.log('  ✓ the offline status check says the rerun plays, with the day of the recording that plays now');

        // A second slot of the same channel on a loop too: still one card for the channel.
        const second = await slotOf(821, 3);
        assert.strictEqual((await apply(event('started', 3, 1, second, { rerun: true, started_at: new Date(Date.now() - 60000).toISOString() }))).outcome, 'rerun');
        const loops = await reruns.onALoop();
        assert.deepStrictEqual(loops.map((c) => c.username), ['rewinder'], 'a slot marked 18+ is not in the row');
        assert.deepStrictEqual({ rerun: loops[0].rerun, viewers: loops[0].viewers, thumb: loops[0].thumbnail_url, day: loops[0].recorded_at },
            { rerun: true, viewers: 2, thumb: 'https://media.example/t/1.webp', day: '2026-12-20T18:00:00.000Z' });
        assert.ok(!('session_id' in loops[0]) && !('is_live' in loops[0]), 'a loop card names no session and is never live');
        console.log('  ✓ on_a_loop names the channel with the rerun\'s own viewers, never as live');

        // A descriptor that is not a loopback FLV address of a session is never fetched.
        descriptor = { flv: { internal_url: 'http://example.com/live/x.flv' } };
        assert.strictEqual((await watch(port, url)).status, 502);
        descriptor = { flv: { internal_url: `http://127.0.0.1:${workerPort}/live/${SES(1)}.flv` } };
        assert.strictEqual((await watch(port, '/api/streams/channel/nobody/rerun.flv')).status, 404);

        // OpenRestream already answers that the streamer took the session over (rerun: false) before its event came:
        // the reconcile confirms no rerun any more, so it fades instead of playing their picture as a rerun.
        await db.run("UPDATE openre_sessions SET confirmed_at = datetime('now', '-10 minutes') WHERE session_id = ?", [SES(1)]);
        client.getSession = async (id) => ({ id, state: 'live', revision: 2, rerun: false, media_info: {} });
        await reruns.reconcile();
        assert.strictEqual((await reruns.playingFor(821)).session_id, SES(3), 'the taken-over session is not confirmed as a rerun');
        client.getSession = realGet;

        // The streamer goes live and takes the same session over (rerun: false, a newer revision): it is their stream now.
        // The next check ends the rerun's feeds, so their live picture never plays as a rerun.
        assert.strictEqual((await apply(event('started', 1, 2, slot))).outcome, 'created');
        assert.strictEqual(await liveRows(), 1);
        assert.strictEqual(await reruns.forChannel(821), null, 'a real stream always wins');
        await player.check();
        await Promise.all([a.ended, b.ended]);
        assert.strictEqual(player.viewers(SES(1)), 0, 'the rerun has no viewers left');
        assert.strictEqual((await watch(port, url)).status, 404, 'no rerun to play while the streamer is live');
        assert.deepStrictEqual(await reruns.onALoop(), [], 'a live channel is not on a loop');
        const live = await ask();
        assert.ok(!('rerun' in live) && live.streams.length === 1, 'the status check: their stream, no rerun, so an open page drops it');
        console.log('  ✓ a real stream takes over: the rerun\'s feeds end at the next check and the player answers 404');
    } finally {
        client.playback = realPlayback;
        client.getSession = realGet;
        await close(site);
        worker.closeAllConnections();
        await close(worker);
    }

    console.log('openre rerun player: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
