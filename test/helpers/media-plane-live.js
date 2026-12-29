'use strict';
/*
 * Live, for test/media-plane-restart.test.js: Live's real database (PGlite under DATA_DIR, so it outlives the
 * process like production's), its SFU, WHIP and WHEP code with the routes and body parsers server/index.js gives
 * them, its recorder (against the test's Media at MEDIA_URL), its restreams, the boot's heartbeat refresh, SFU init,
 * restream resume and recording reconcile, and the shutdown's restreamManager.stopAll(), recorder.stopAll() and
 * webrtcSFU.closeAll() on SIGTERM. The test stops and starts it the way a deploy restarts Live. SEED=<n> first makes
 * user n and a public agent stream and prints it; with DEST_URL and DEST_KEY the stream gets that restream destination.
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

require('../../server/streaming/calls-authority').removeStreamChannel = async () => {};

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
    const ticket = await require('../../server/agent-streams/tickets').issuePublish(agent.managed_stream_id);
    return { agentId: agent.public_id, ticket: ticket.ticket };
}

async function main() {
    await db.initDb();
    const seeded = process.env.SEED ? await seed(Number(process.env.SEED)) : null;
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
    app.post('/whep/agent/:id', express.text({ type: 'application/sdp', limit: '64kb' }), whep.handleWhepPost);
    app.delete('/whep/agent/:id/:resourceId', whep.handleWhepDelete);
    // What the stream's page reads after a restart: the agent stream's state and its live session.
    app.get('/fixture/state/:id', async (req, res) => {
        const agent = await service.getByPublicId(req.params.id);
        const live = agent ? await service.liveSession(agent.managed_stream_id) : null;
        res.json({
            state: agent && agent.state, live: !!live, sfuReady: sfu.ready,
            publishing: !!(live && whip.hasActiveSessionsForStream(live.id)), viewers: live ? whep.countForStream(live.id) : 0,
            stream: live && { id: live.id, startedAt: String(live.started_at),
                rows: Number((await db.get('SELECT COUNT(*) AS n FROM streams WHERE managed_stream_id = ?', [agent.managed_stream_id])).n) },
            recording: live && recorder.getActiveRecording(live.id) ? recorder.getActiveRecording(live.id).vodId : null,
            restreams: live ? [...restreams.sessions.values()].filter((r) => r.streamId === live.id)
                .map((r) => ({ destId: r.destId, status: r.status, pid: (r.process && r.process.pid) || null })) : [],
        });
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(Number(process.env.PORT), '127.0.0.1', resolve));
    for (let i = 0; i < 100 && !sfu.ready; i++) await new Promise((r) => setTimeout(r, 50));
    await recorder.reconcileLiveRecordings();   // server/index.js runs it 20 s after the boot: a stream not recording gets a part
    console.log(`FIXTURE ${JSON.stringify({ ready: sfu.ready, seeded })}`);

    process.once('SIGTERM', async () => {
        try { restreams.stopAll(); } catch { /* as server/index.js */ }
        try { recorder.stopAll(); } catch { /* as server/index.js */ }
        try { sfu.closeAll(); } catch { /* as server/index.js */ }
        server.closeAllConnections();
        server.close();
        await db.close().catch(() => {});
        process.exit(0);
    });
}

main().catch((err) => { console.error(err); process.exit(1); });
