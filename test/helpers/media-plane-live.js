'use strict';
/*
 * Live, for test/media-plane-restart.test.js: Live's real database (PGlite under DATA_DIR, so it outlives the
 * process like production's), its SFU, WHIP and WHEP code with the routes and body parsers server/index.js gives
 * them, its recorder (against the test's Media at MEDIA_URL), its restreams, the boot's heartbeat refresh, SFU init,
 * restream resume and recording reconcile, and the shutdown's restreamManager.stopAll(), recorder.stopAll() and
 * webrtcSFU.closeAll() on SIGTERM. The test stops and starts it the way a deploy restarts Live. SEED=<n> first makes
 * user n and a public agent stream and prints it; with DEST_URL and DEST_KEY the stream gets that restream destination,
 * and with RS_TOKEN a RobotStreamer setting (passthrough, no chat mirror) for the test's fake RobotStreamer at
 * RS_API_TEST_ORIGIN. The boot's RobotStreamer restore and the shutdown's rsPassthroughRelay.stopAll() are server/index.js's.
 * Step 4: /ws/broadcast (broadcast-server.js, upgraded as server/index.js does) for the browser studio and the site's
 * player, and SEED also makes user n+100 a live browser-studio stream and a `stream` API token to go live with. On
 * SIGTERM the restart notice and broadcastServer.close() come first, as in server/index.js.
 * Step 5: /fixture/stills/:id grabs a live thumbnail and an AI frame of the agent stream, /fixture/speech/:id starts its
 * speech capture (what the timeline job's tick does), and SIGTERM stops the captures as the shutdown does.
 * The plane away (docs/media-plane.md): with SEED_TWO=1, SEED also makes user n+1 a second agent stream (`second`), and
 * /api/ready is server/index.js's readiness with its sfu and media_plane checks. /fixture/state lists the WHIP and WHEP
 * sessions Live holds (scripts/media-plane-rehearsal.js checks them without ending the stream).
 */
process.env.NODE_ENV = 'test';
const express = require('express');
const http = require('http');
const db = require('../../server/db/database');
const sfu = require('../../server/streaming/webrtc-sfu');
const whip = require('../../server/streaming/whip-handler');
const whep = require('../../server/streaming/whep-handler');
const recorder = require('../../server/streaming/recorder');
const restreams = require('../../server/streaming/restream-manager');
const service = require('../../server/agent-streams/service');
const broadcast = require('../../server/streaming/broadcast-server');
const audio = require('../../server/ai/stream-audio');
const robotStreamer = require('../../server/integrations/robotstreamer-service');
const rsRelay = require('../../server/integrations/rs-passthrough-relay');

require('../../server/streaming/calls-authority').removeStreamChannel = async () => {};
// The studio's stream (users n+100) records nothing here: the recorder's check is the WHIP stream's, with one VOD.
const recordingMode = db.resolveStreamRecordingMode;
db.resolveStreamRecordingMode = async (stream) => (stream && Number(stream.user_id) > 100 ? 'none' : recordingMode(stream));

async function seed(n) {
    const raw = db.getDb();
    const username = `plane-fixture-${n}`;
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role)
        OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(n, username, username, `${username}@example.invalid`);
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)")
        .run(n, String(n), `usr_01JAB2C3D4E5F6G7H8J9K0MN${String(n).padStart(2, '0')}`);
    const agent = await service.create({
        user: await db.getUserById(n), title: 'Media plane fixture',
        task: { source: 'node', ref: `plane-${n}`, title: 'Canvas' }, visibility: 'public',
    });
    if (process.env.DEST_URL) {
        await db.createRestreamDestination(n, { managed_stream_id: agent.managed_stream_id, platform: 'custom', name: 'Fake destination',
            server_url: process.env.DEST_URL, stream_key: process.env.DEST_KEY, enabled: 1, auto_start: 1,
            quality_preset: 'source', custom_encoder_preset: 'ultrafast' });
    }
    if (process.env.RS_TOKEN) {
        await db.upsertRobotStreamerIntegration(n, { enabled: 1, mirror_chat: 0, token: process.env.RS_TOKEN, robot_id: '4242' }, agent.managed_stream_id);
    }
    const ticket = await require('../../server/agent-streams/tickets').issuePublish(agent.managed_stream_id);
    const studioUser = n + 100;
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role)
        OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(studioUser, `studio-${username}`, `studio-${username}`, `studio-${username}@example.invalid`);
    const studio = await db.createStream({ user_id: studioUser, title: 'Studio fixture', protocol: 'webrtc' });
    const token = await db.createApiToken(studioUser, 'Studio fixture', ['stream'], null);
    return { agentId: agent.public_id, ticket: ticket.ticket, studio: { streamId: Number(studio.lastInsertRowid), userId: studioUser, token: token.token } };
}

async function main() {
    await db.initDb();
    const seeded = process.env.SEED ? await seed(Number(process.env.SEED)) : null;
    if (seeded && process.env.SEED_TWO === '1') seeded.second = await seed(Number(process.env.SEED) + 1);
    for (const stream of await db.getLiveStreams()) robotStreamer.startForStream(stream).catch(() => {});   // server/index.js boot, 4
    await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE is_live = 1');   // server/index.js boot, 4e
    await sfu.init();
    for (const stream of await db.getLiveStreams()) {   // server/index.js boot, 5b
        restreams.resumeForStream(stream.id, stream.user_id, { protocol: stream.protocol, streamKey: stream.managed_stream_key }).catch(() => {});
    }

    const app = express();
    app.use('/whip', whip.whipCors);
    app.use('/whep', whep.whepCors);
    app.post('/whip/agent/:id', express.text({ type: 'application/sdp', limit: '64kb' }), whip.handleAgentWhipPost);
    app.patch('/whip/agent/:id/:resourceId', express.text({ type: 'application/trickle-ice-sdpfrag', limit: '16kb' }), whip.handleAgentWhipPatch);
    app.delete('/whip/agent/:id/:resourceId', whip.handleAgentWhipDelete);
    app.get('/api/ready', require('../../server/web/observability').createLiveReadiness({
        release: null, bootComplete: () => true, dbQuery: () => db.get('SELECT 1 AS ok'), mediaUrl: null, networkKey: () => true,
        sfuReady: () => sfu.ready === true && !!sfu.worker, mediaPlane: () => sfu.mediaPlaneStatus(),
        restartCuts: require('../../server/streaming/restart-cuts').restartCuts,
    }).handler);
    app.post('/whep/agent/:id', express.text({ type: 'application/sdp', limit: '64kb' }), whep.handleWhepPost);
    app.delete('/whep/agent/:id/:resourceId', whep.handleWhepDelete);
    // What the stream's page reads after a restart: the agent stream's state and its live session.
    app.get('/fixture/state/:id', async (req, res) => {
        const agent = await service.getByPublicId(req.params.id);
        const live = agent ? await service.liveSession(agent.managed_stream_id) : null;
        res.json({
            state: agent && agent.state, live: !!live, sfuReady: sfu.ready,
            publishing: !!(live && whip.hasActiveSessionsForStream(live.id)), viewers: live ? whep.countForStream(live.id) : 0,
            // The WHIP and WHEP sessions Live holds (their resource ids): a DELETE to one of them would reach it.
            sessions: [...whip.sessions.keys(), ...whep.sessions.keys()],
            stream: live && { id: live.id, startedAt: String(live.started_at),
                rows: Number((await db.get('SELECT COUNT(*) AS n FROM streams WHERE managed_stream_id = ?', [agent.managed_stream_id])).n) },
            recording: live && recorder.getActiveRecording(live.id) ? recorder.getActiveRecording(live.id).vodId : null,
            restreams: live ? [...restreams.sessions.values()].filter((r) => r.streamId === live.id)
                .map((r) => ({ destId: r.destId, status: r.status, pid: (r.process && r.process.pid) || null })) : [],
            relay: live && rsRelay.status(live.id) ? { state: rsRelay.status(live.id).state } : null,
        });
    });

    // A live thumbnail and an AI frame of the agent stream, as the thumbnail refresh and the AI's look take them.
    app.post('/fixture/stills/:id', async (req, res) => {
        const agent = await service.getByPublicId(req.params.id);
        const live = agent && await service.liveSession(agent.managed_stream_id);
        if (!live) return res.json({ thumb: false, frame: false });
        const thumb = await require('../../server/media-proxy/live-thumbs').generateWebrtcThumbnail(live.id, { minAgeMs: 0 });
        const frame = await require('../../server/ai/stream-vision').captureFrame({ ...live, protocol: 'webrtc' });
        res.json({ thumb: !!thumb, frame: typeof frame === 'string' && frame.startsWith('data:image/jpeg') });
    });
    // The timeline job's tick for the agent stream: start its speech capture unless it runs.
    app.post('/fixture/speech/:id', async (req, res) => {
        const agent = await service.getByPublicId(req.params.id);
        const live = agent && await service.liveSession(agent.managed_stream_id);
        const was = !!live && audio.isCapturing(live.id);
        const started = !!live && (was || await audio.startContinuousCapture(live));
        res.json({ was, capturing: started, spool: live ? audio.spoolDir(live.id) : null });
    });

    // The browser studio's stream and its watchers: the row, the producers in its room and the viewer count.
    app.get('/fixture/studio/:id', async (req, res) => {
        const id = Number(req.params.id);
        const row = await db.getStreamById(id);
        res.json({
            live: !!(row && row.is_live), id: row && row.id, startedAt: row && String(row.started_at),
            rows: Number((await db.get('SELECT COUNT(*) AS n FROM streams WHERE user_id = ?', [row.user_id])).n),
            producers: sfu.getProducers(`stream-${id}`).map((p) => p.id).sort(), viewers: broadcast.getViewerCount(id),
            broadcaster: broadcast.isBroadcasterConnected(id),
        });
    });

    const server = http.createServer(app);
    broadcast.init(server);
    server.on('upgrade', (req, socket, head) => { if (!broadcast.handleUpgrade(req, socket, head)) socket.destroy(); });
    await new Promise((resolve) => server.listen(Number(process.env.PORT), '127.0.0.1', resolve));
    for (let i = 0; i < 100 && !sfu.ready; i++) await new Promise((r) => setTimeout(r, 50));
    await recorder.reconcileLiveRecordings();   // server/index.js runs it 20 s after the boot: a stream not recording gets a part
    console.log(`FIXTURE ${JSON.stringify({ ready: sfu.ready, seeded })}`);

    process.once('SIGTERM', async () => {
        try { broadcast.announceRestart({ reconnectInMs: 500 }); } catch { /* as server/index.js */ }
        await new Promise((r) => setTimeout(r, 300));
        try { audio.stopAllCaptures(); } catch { /* as server/index.js (timeline-job stopAll) */ }
        try { rsRelay.stopAll(); } catch { /* as server/index.js */ }
        try { restreams.stopAll(); } catch { /* as server/index.js */ }
        try { recorder.stopAll(); } catch { /* as server/index.js */ }
        try { broadcast.close(); } catch { /* as server/index.js */ }
        try { sfu.closeAll(); } catch { /* as server/index.js */ }
        server.closeAllConnections();
        server.close();
        await require('../../server/integrations/rs-signoff').settled();   // as server/index.js: the end's write first
        await db.close().catch(() => {});
        process.exit(0);
    });
}

main().catch((err) => { console.error(err); process.exit(1); });
