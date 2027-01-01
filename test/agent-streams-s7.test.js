'use strict';
/**
 * Agent streams S7, Live's part (design 2026-11-06): schedules, the desk heartbeat, the miss and the Go; the party
 * count on a stream; and the robot camera as a second scene.
 *
 *   - a schedule shows on the channel's Agents tab 24 hours before its time and nowhere earlier;
 *   - reminders are opt-in, and the answer is a count, never a name;
 *   - a due schedule nobody claimed says "didn't start: the desk was offline" and starts nothing;
 *   - an online desk claims it and gets the one publish ticket; a chatplays schedule waits for the owner's Go;
 *   - the stream page carries the party count (a number) and, on a channel bound to a robot, the robot scene.
 *
 * Sign-in is stubbed with an x-test-user header, as agent-streams-s2.test.js does; everything after that is production.
 */
const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('http');
const { EventEmitter } = require('node:events');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const SID = {
    ann: 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1',
    bob: 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2',
};

// A desk's WHIP offer (one Opus track) and an inert SFU: no mediasoup worker runs in a test process, so the router,
// transport and producer are stand-ins that only record being closed. Everything Live does around them is production.
const fp = Array(32).fill('AA').join(':');
const OFFER = [
    'v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0',
    'a=group:BUNDLE 0', 'a=setup:actpass', 'a=fingerprint:sha-256 ' + fp,
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0', 'a=mid:0',
    'a=rtpmap:111 opus/48000/2', 'a=sendonly', 'a=rtcp-mux',
    'a=ssrc:12345 cname:s7-scenario-fixture', '',
].join('\r\n');

function inertSfu() {
    const sfu = require('../server/streaming/webrtc-sfu');
    const saved = { ready: sfu.ready, getOrCreateRoom: sfu.getOrCreateRoom, createTransport: sfu.createTransport, connectTransport: sfu.connectTransport, closeRoom: sfu.closeRoom };
    const closed = { transports: 0, producers: 0, rooms: [] };
    sfu.ready = true;
    sfu.getOrCreateRoom = async (id) => {
        const room = { router: { rtpCapabilities: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2 }] } }, transports: new Map(), producers: new Map() };
        sfu.rooms.set(id, room);
        return room;
    };
    sfu.createTransport = async (id, peer) => {
        const transport = Object.assign(new EventEmitter(), {
            iceParameters: { usernameFragment: 'fixture', password: 'fixture-loopback-only' },
            iceCandidates: [],
            dtlsParameters: { fingerprints: [{ algorithm: 'sha-256', value: fp }] },
            async produce({ kind, rtpParameters }) {
                return Object.assign(new EventEmitter(), { id: 's7-fixture-producer', kind, rtpParameters, close() { closed.producers++; } });
            },
            close() { closed.transports++; },
        });
        sfu.rooms.get(id).transports.set(`${peer}-s7-fixture-transport`, transport);
        return { id: 's7-fixture-transport' };
    };
    sfu.connectTransport = async () => {};
    sfu.closeRoom = (id) => { closed.rooms.push(id); sfu.rooms.delete(id); };
    return { closed, restore() { Object.assign(sfu, saved); } };
}

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = async (id, username, role) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', ?, 0)`).run(id, username, username, `${username}@x`, role);
    await addUser(1, 'ann', 'streamer');
    await addUser(2, 'bob', 'user');
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (1, 'network', '101', ?)").run(SID.ann);
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (2, 'network', '102', ?)").run(SID.bob);

    const config = require('../server/config');
    config.baseUrl = 'https://openvibe.live';
    // OpenVibe.Report's seam: the real client (server/report.js) over a fetch this test answers, so a check can hold
    // Report's token request or its write open (two serial waits of up to 15 s each) and watch end() meanwhile.
    const reportModule = require('../server/report');
    const realCreateReport = reportModule.createReportClient;
    const quickReport = async (url) => (/\/oauth\/token$/.test(String(url))
        ? { ok: true, status: 200, json: async () => ({ access_token: 'report-fixture-token' }) }
        : { ok: true, status: 200, json: async () => ({ ok: true }) });
    let reportFetch = quickReport;
    reportModule.createReportClient = (opts) => realCreateReport({
        ...opts,
        config: { networkInternalUrl: 'http://network.test', reportInternalUrl: 'http://report.test', oauth: { clientId: 'live', clientSecret: 'report-fixture-client' } },
        fetchImpl: (url, init) => reportFetch(url, init),
    });
    // Media around the inert SFU: no recorder is started or finalized, and Calls has no channel to drop.
    const recorder = require('../server/streaming/recorder');
    recorder.startRecording = () => {};
    recorder.isFinalizingStream = () => true;
    require('../server/streaming/calls-authority').removeStreamChannel = async () => {};
    const service = require('../server/agent-streams/service');
    const schedules = require('../server/agent-streams/schedules');
    require('../server/agent-streams/sharing')._setNetwork({ json: async () => ({}) });
    const ann = await db.getUserById(1);
    const bob = await db.getUserById(2);
    const channel = await db.ensureChannel(1);

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { 1: ann, 2: bob }[req.get('x-test-user')] || null; next(); });
    app.use('/api/streams/agent', require('../server/agent-streams/routes'));
    // The desk's publish door, with the body parser server/index.js gives it.
    const whip = require('../server/streaming/whip-handler');
    app.post('/whip/agent/:id', express.text({ type: 'application/sdp', limit: '64kb' }), whip.handleAgentWhipPost);
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, url, { as = 1, body, headers = {} } = {}) => {
        const res = await fetch(`${base}${url}`, {
            method,
            headers: { 'Content-Type': 'application/json', 'x-test-user': String(as), ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let data = {};
        try { data = text ? JSON.parse(text) : {}; } catch { data = { text }; }
        return { status: res.status, data, headers: res.headers };
    };
    const makeSchedule = async ({ title = 'Fix the login page', at = Date.now() + 2 * 60 * 60 * 1000, mode = 'watch' } = {}) => {
        const r = await call('POST', '/api/streams/agent/schedules', {
            body: {
                title,
                task: { source: 'codes', ref: 'tsk_1', title: 'Fix the login page', url: 'https://openvibe.codes/tasks/1' },
                mode,
                starts_at: new Date(at).toISOString(),
            },
        });
        assert.strictEqual(r.status, 201, JSON.stringify(r.data));
        return r.data.schedule;
    };
    const due = async (id) => await db.run("UPDATE agent_stream_schedules SET starts_at = now() - interval '2 minutes' WHERE id = ?", [id]);

    quiet('agent streams S7: schedules');
    const soon = await makeSchedule({ title: 'Soon', at: Date.now() + 23 * 60 * 60 * 1000 });
    const later = await makeSchedule({ title: 'Later', at: Date.now() + 25 * 60 * 60 * 1000 });
    await check('a schedule answers the contract shape', async () => {
        assert.match(soon.id, /^scd_[0-9A-HJKMNP-TV-Z]{26}$/);
        assert.strictEqual(soon.owner, SID.ann);
        assert.strictEqual(soon.channel, 'ann');
        assert.strictEqual(soon.visibility, 'public');
        assert.strictEqual(soon.state, 'scheduled');
        assert.strictEqual(soon.reminders, 0);
        assert.ok(soon.page_url.endsWith('/@ann/agents'));
    });
    await check('Today sees it 24 hours ahead, not a day early', async () => {
        const r = await call('GET', '/api/streams/agent/schedules?channel=ann', { as: 2 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.data));
        const ids = r.data.schedules.map((s) => s.id);
        assert.ok(ids.includes(soon.id), '23 hours ahead is shown');
        assert.ok(!ids.includes(later.id), '25 hours ahead is not');
        const mine = await call('GET', '/api/streams/agent/schedules?mine=1', { as: 1 });
        assert.ok(mine.data.schedules.some((s) => s.id === later.id), 'the owner sees their whole list');
    });
    await check('reminders are opt-in only, and the answer is a count', async () => {
        const before = await call('GET', `/api/streams/agent/schedules/${soon.id}`, { as: 2 });
        assert.strictEqual(before.data.schedule.reminded, false);
        const r = await call('POST', `/api/streams/agent/schedules/${soon.id}/remind`, { as: 2 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.data));
        assert.strictEqual(r.data.reminders, 1);
        assert.strictEqual(r.data.reminded, true);
        const asAnn = await call('GET', `/api/streams/agent/schedules/${soon.id}`, { as: 1 });
        assert.strictEqual(asAnn.data.schedule.reminded, false, 'ann did not opt in');
        assert.strictEqual(asAnn.data.schedule.reminders, 1, 'the count is there');
        const all = JSON.stringify(asAnn.data);
        assert.ok(!all.includes('bob'), 'no name in a schedule view');
        const signedOut = await call('POST', `/api/streams/agent/schedules/${soon.id}/remind`, { as: 0 });
        assert.strictEqual(signedOut.status, 401);
        // Only a schedule the person may see: one beyond the 24-hour window, or a private one, is a 404.
        const tooEarly = await call('POST', `/api/streams/agent/schedules/${later.id}/remind`, { as: 2 });
        assert.strictEqual(tooEarly.status, 404, 'a schedule outside its public window is not offered');
        await db.run("UPDATE agent_stream_schedules SET visibility = 'private' WHERE id = ?", [soon.id]);
        const hidden = await call('POST', `/api/streams/agent/schedules/${soon.id}/remind`, { as: 2 });
        assert.strictEqual(hidden.status, 404, "a private schedule's id is not an invitation");
        await db.run("UPDATE agent_stream_schedules SET visibility = 'public' WHERE id = ?", [soon.id]);
    });
    await check('a due schedule with the desk offline says so and starts nothing', async () => {
        const missed = await makeSchedule({ title: 'Offline desk' });
        await due(missed.id);
        const streamsBefore = (await service.listByUser(1)).length;
        const out = await schedules.startDue();
        assert.ok(out.missed >= 1, JSON.stringify(out));
        const after = await call('GET', `/api/streams/agent/schedules/${missed.id}`, { as: 1 });
        assert.strictEqual(after.data.schedule.state, 'missed');
        assert.strictEqual(after.data.schedule.missed_reason, 'desk_offline');
        assert.strictEqual(after.data.schedule.agent_stream_id, null);
        assert.strictEqual((await service.listByUser(1)).length, streamsBefore, 'nothing ran');
    });
    await check('an online desk claims it and gets one publish ticket; ending the stream ends the schedule', async () => {
        const ready = await makeSchedule({ title: 'Online desk' });
        await schedules.heartbeat(ann, 'node/0.41.0');
        await due(ready.id);
        const r = await call('POST', `/api/streams/agent/schedules/${ready.id}/claim`, { as: 1 });
        assert.strictEqual(r.status, 201, JSON.stringify(r.data));
        assert.match(r.data.publish.ticket, /^wpt_/);
        assert.match(r.data.publish.whip_url, /\/whip\/agent\/ags_/);
        assert.strictEqual(r.data.schedule.state, 'live');
        assert.strictEqual(r.data.stream.id, r.data.schedule.agent_stream_id);
        await service.markPublishing(await service.getByPublicId(r.data.stream.id));
        const ended = await call('POST', `/api/streams/agent/${r.data.stream.id}/end`, { as: 1 });
        assert.strictEqual(ended.status, 200, JSON.stringify(ended.data));
        const after = await call('GET', `/api/streams/agent/schedules/${ready.id}`, { as: 1 });
        assert.strictEqual(after.data.schedule.state, 'ended');
        assert.ok(after.data.schedule.ended_at);
    });
    await check('a chat plays schedule waits for the owner\'s Go and starts nothing before it', async () => {
        const plays = await makeSchedule({ title: 'Chat plays a tiny game', mode: 'chatplays' });
        await schedules.heartbeat(ann);
        await due(plays.id);
        const before = (await service.listByUser(1)).length;
        const refused = await call('POST', `/api/streams/agent/schedules/${plays.id}/claim`, { as: 1 });
        assert.strictEqual(refused.status, 409, JSON.stringify(refused.data));
        assert.strictEqual(refused.data.code, 'waits_for_go');
        const waiting = await call('GET', `/api/streams/agent/schedules/${plays.id}`, { as: 1 });
        assert.strictEqual(waiting.data.schedule.waits_for_go, true);
        assert.strictEqual(waiting.data.schedule.missed_reason, 'waits_for_go');
        assert.strictEqual(waiting.data.schedule.state, 'scheduled');
        assert.strictEqual((await service.listByUser(1)).length, before, 'nothing ran without Go');
        const go = await call('POST', `/api/streams/agent/schedules/${plays.id}/go`, { as: 1 });
        assert.strictEqual(go.status, 201, JSON.stringify(go.data));
        assert.strictEqual(go.data.schedule.state, 'live');
    });
    await check('only the owner may cancel; a cancelled schedule leaves the window', async () => {
        const own = await makeSchedule({ title: 'Cancel me' });
        const other = await call('DELETE', `/api/streams/agent/schedules/${own.id}`, { as: 2 });
        assert.strictEqual(other.status, 403);
        const ok = await call('DELETE', `/api/streams/agent/schedules/${own.id}`, { as: 1 });
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
        assert.strictEqual(ok.data.schedule.state, 'cancelled');
    });

    quiet('agent streams S7: parties and the robot scene');
    const partyStream = await service.create({
        user: ann, title: 'A party stream', task: { source: 'codes', ref: 'tsk_party', title: 'A party' }, visibility: 'public',
    });
    await check('the stream carries the party count and never a name', async () => {
        const chat = require('../server/chat/chat-client');
        const original = chat.partyCount;
        chat.partyCount = async () => ({ ok: true, count: 3 });
        try {
            const r = await call('GET', `/api/streams/agent/${partyStream.public_id}`, { as: 2 });
            assert.strictEqual(r.status, 200, JSON.stringify(r.data));
            assert.deepStrictEqual(r.data.parties, { count: 3 });
            const text = JSON.stringify(r.data);
            assert.ok(!/host|people|names|members/i.test(text), 'no party member list');
        } finally { chat.partyCount = original; }
        process.env.OV_CHAT_INTERNAL_URL = '';
        const noChat = await call('GET', `/api/streams/agent/${partyStream.public_id}`, { as: 2 });
        assert.strictEqual(noChat.data.parties, null, 'Chat down: no count, the stream still answers');
        process.env.OV_CHAT_INTERNAL_URL = 'http://127.0.0.1:4400';
    });
    await check('a channel bound to a robot shows the robot camera as a second scene', async () => {
        process.env.LIVE_BOT_EMBED = '1';
        try {
            await raw.prepare('UPDATE channels SET bot_robot_id = ? WHERE id = ?').run('rob_sim123', channel.id);
            const r = await call('GET', `/api/streams/agent/${partyStream.public_id}`, { as: 2 });
            assert.strictEqual(r.status, 200, JSON.stringify(r.data));
            assert.ok(r.data.stream.robot_scene, 'the robot scene is offered');
            assert.strictEqual(r.data.stream.robot_scene.robot_id, 'rob_sim123');
            assert.match(r.data.stream.robot_scene.embed_url, /\/panel\/rob_sim123\/embed$/);
            const fragment = fs.readFileSync(path.join(__dirname, '../public/fragments/agent-stream.html'), 'utf8');
            assert.match(fragment, /id="agent-scenes"/);
            assert.match(fragment, /id="agent-robot"/);
            const js = fs.readFileSync(path.join(__dirname, '../public/js/agent-stream.js'), 'utf8');
            assert.match(js, /function renderScenes/);
            assert.match(js, /robot_scene/);
            const css = fs.readFileSync(path.join(__dirname, '../public/css/features/agent-stream.css'), 'utf8');
            assert.match(css, /\.agent-robot/);
        } finally {
            await raw.prepare('UPDATE channels SET bot_robot_id = NULL WHERE id = ?').run(channel.id);
            delete process.env.LIVE_BOT_EMBED;
        }
    });
    // Bot's answer to "does the channel's owner run this robot" (bot-client runsRobot): ann runs rob_sim123 and
    // rob_scenario1 and rob_matrix1. Whether a robot that is not theirs is stopped is bot-embed-binding.test.js's.
    const botClient = require('../server/bot/bot-client');
    const runsAsked = [];
    botClient.runsRobot = async (robotId, subject) => { runsAsked.push([robotId, subject]); return subject === SID.ann && ['rob_sim123', 'rob_scenario1', 'rob_matrix1'].includes(robotId); };

    await check('the kill switch reaches the robot through Bot', async () => {
        process.env.BOT_KILL_URL = 'https://bot.test';
        process.env.BOT_KILL_SECRET = 'kill-secret';
        try {
            await raw.prepare('UPDATE channels SET bot_robot_id = ? WHERE id = ?').run('rob_sim123', channel.id);
            const calls = [];
            const out = await require('../server/bot/kill').stop(
                { channel_id: channel.id, public_id: partyStream.public_id },
                { fetchImpl: async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200 }; } }
            );
            assert.deepStrictEqual(out, { stopped: true, robot_id: 'rob_sim123' });
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0].url, 'https://bot.test/internal/robots/rob_sim123/stop');
            assert.strictEqual(calls[0].opts.headers['X-OV-Bot-Kill'], 'kill-secret');
            assert.strictEqual(JSON.parse(calls[0].opts.body).reason, 'agent_stream_ended');
            assert.strictEqual(JSON.parse(calls[0].opts.body).subject, SID.ann, 'the stop names the channel\'s owner');
            assert.deepStrictEqual(runsAsked.at(-1), ['rob_sim123', SID.ann]);
        } finally {
            await raw.prepare('UPDATE channels SET bot_robot_id = NULL WHERE id = ?').run(channel.id);
            delete process.env.BOT_KILL_URL;
            delete process.env.BOT_KILL_SECRET;
        }
    });

    await check('the full S7 flow: Today feed, reminder, heartbeat, desk claim, WHIP publish, robot scene and party; ending closes the publisher, Chat and the robot', async () => {
        // One scenario through every hop, with only the far seams faked: the SFU's media objects, Chat's room and
        // party calls, and Bot's HTTP door.
        process.env.LIVE_BOT_EMBED = '1';
        process.env.BOT_KILL_SECRET = 'scenario-secret';
        const botHits = [];
        const botServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', (d) => { body += d; });
            req.on('end', () => {
                botHits.push({ method: req.method, url: req.url, secret: req.headers['x-ov-bot-kill'], body: JSON.parse(body || '{}') });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{"ok":true}');
            });
        });
        await new Promise((ok) => botServer.listen(0, '127.0.0.1', ok));
        process.env.BOT_KILL_URL = `http://127.0.0.1:${botServer.address().port}`;
        const chat = require('../server/chat/chat-client');
        const originalParty = chat.partyCount;
        const partyCalls = [];
        chat.partyCount = async (publicId) => { partyCalls.push(publicId); return { ok: true, count: 2 }; };
        const originalAvailable = chat.available;
        const originalAgentRoom = chat.agentRoom;
        const roomCalls = [];
        chat.available = () => true;
        chat.agentRoom = async (body) => { roomCalls.push(body); return { ok: true }; };
        const media = inertSfu();
        // The real stop, with a ceiling on Bot's answer that only a hang reaches. Bot's door here is in this process, and
        // so is the database (PGlite): while end() tears down, its queries keep this process busy, so the stop's
        // request is read only once the teardown is done. On a busy machine that came after the stop's own 2.5 s,
        // and the stop gave up on a Bot that was answering (seen 12-31). Below, the test waits for the stop to land.
        const kill = require('../server/bot/kill');
        const realStop = kill.stop;
        kill.stop = (row, opts) => realStop(row, { ...opts, timeoutMs: 120000 });
        try {
            await raw.prepare('UPDATE channels SET bot_robot_id = ? WHERE id = ?').run('rob_scenario1', channel.id);
            // The owner schedules inside the 24-hour window; Today's public feed (no channel named) shows it there,
            // and a schedule a day further out is not in the feed yet.
            const sc = await makeSchedule({ title: 'Robot party night', at: Date.now() + 23 * 60 * 60 * 1000 });
            const far = await makeSchedule({ title: 'Far future', at: Date.now() + 25 * 60 * 60 * 1000 });
            const feed = await call('GET', '/api/streams/agent/schedules?public=1', { as: 2 });
            assert.strictEqual(feed.status, 200, JSON.stringify(feed.data));
            const feedIds = feed.data.schedules.map((s) => s.id);
            assert.ok(feedIds.includes(sc.id), 'the schedule is in the Today feed');
            assert.ok(!feedIds.includes(far.id), 'the 25-hour schedule is not in the feed yet');
            // A follower opts into a reminder: the answer is a count, never a name.
            const remind = await call('POST', `/api/streams/agent/schedules/${sc.id}/remind`, { as: 2 });
            assert.strictEqual(remind.status, 200, JSON.stringify(remind.data));
            assert.strictEqual(remind.data.reminders, 1);
            // The desk heartbeats over its route; the sweep reads that heartbeat: a due probe schedule the online
            // desk never claimed is missed as task_not_ready (seen), not desk_offline.
            // From a clean slate, so only THIS heartbeat can satisfy the sweep below: earlier checks' rows
            // must not mask a broken HTTP heartbeat.
            await db.run('DELETE FROM agent_desks');
            assert.strictEqual(await schedules.deskSeen(ann.id), null, 'no heartbeat on record yet');
            const hb = await call('POST', '/api/streams/agent/desk/heartbeat', { as: 1, body: { version: 'node/0.41.0' } });
            assert.strictEqual(hb.status, 200, JSON.stringify(hb.data));
            assert.ok(await schedules.deskSeen(ann.id) != null, 'the HTTP heartbeat is the row the sweep reads');
            const probe = await makeSchedule({ title: 'Heartbeat probe' });
            await due(probe.id);
            await schedules.startDue();
            const probeAfter = await call('GET', `/api/streams/agent/schedules/${probe.id}`, { as: 1 });
            assert.strictEqual(probeAfter.data.schedule.state, 'missed');
            assert.strictEqual(probeAfter.data.schedule.missed_reason, 'task_not_ready', 'the sweep saw the heartbeat');
            assert.strictEqual(probeAfter.data.schedule.agent_stream_id, null);
            // At its time the desk claims the scenario schedule and gets the one publish ticket — which validates
            // for exactly this stream through the same lookup the WHIP gate uses.
            await due(sc.id);
            const claimed = await call('POST', `/api/streams/agent/schedules/${sc.id}/claim`, { as: 1 });
            assert.strictEqual(claimed.status, 201, JSON.stringify(claimed.data));
            assert.match(claimed.data.publish.ticket, /^wpt_/);
            assert.strictEqual(claimed.data.schedule.state, 'live');
            const streamId = claimed.data.stream.id;
            assert.strictEqual(claimed.data.schedule.agent_stream_id, streamId);
            const streamRow = await service.getByPublicId(streamId);
            const ticketRow = await require('../server/agent-streams/tickets').findPublish(claimed.data.publish.ticket);
            assert.ok(ticketRow, 'the issued publish ticket validates');
            assert.strictEqual(ticketRow.managed_stream_id, streamRow.managed_stream_id);
            // Publish with the issued ticket over the production WHIP route, as the desk does: the gate accepts the
            // ticket, opens the session row and a WHIP session, binds the ticket to it and marks the stream live.
            const publishWith = async (ticket) => await fetch(`${base}/whip/agent/${streamId}`, {
                method: 'POST', redirect: 'manual',
                headers: { Authorization: `Bearer ${ticket}`, 'Content-Type': 'application/sdp' },
                body: OFFER,
            });
            assert.strictEqual(await service.liveSession(streamRow.managed_stream_id), null, 'no session before the desk publishes');
            const published = await publishWith(claimed.data.publish.ticket);
            assert.strictEqual(published.status, 201, published.headers.get('x-whip-error') || String(published.status));
            assert.match(await published.text(), /m=audio 9/, 'the SDP answer came back');
            const resource = new URL(published.headers.get('location'), base).pathname.split('/').at(-1);
            const publisher = whip.sessions.get(resource);
            assert.ok(publisher, 'the WHIP session is open');
            assert.strictEqual(publisher.agentStreamId, streamId, 'the WHIP session belongs to this stream');
            assert.strictEqual(publisher.ticketId, ticketRow.id, 'the session came through this ticket');
            const session = await service.liveSession(streamRow.managed_stream_id);
            assert.ok(session, 'the publish opened a live session row');
            assert.strictEqual(publisher.streamId, session.id, 'the WHIP session feeds that row');
            const bound = await db.get('SELECT session_id, revoked_at FROM agent_publish_tickets WHERE id = ?', [ticketRow.id]);
            assert.strictEqual(bound.session_id, resource, 'the ticket is bound to the session it opened');
            assert.strictEqual(bound.revoked_at, null);
            assert.strictEqual((await service.getByPublicId(streamId)).state, 'live', 'the publish itself marked the stream live');
            // A watcher sees the stream actually live: state live, the robot camera beside the desk, and the party
            // count Chat was asked about for this stream (and no other).
            const partyBefore = partyCalls.length;
            const view = await call('GET', `/api/streams/agent/${streamId}`, { as: 2 });
            assert.strictEqual(view.status, 200, JSON.stringify(view.data));
            assert.strictEqual(view.data.stream.state, 'live', 'the stream went live');
            assert.strictEqual(view.data.stream.robot_scene.robot_id, 'rob_scenario1');
            assert.match(view.data.stream.robot_scene.embed_url, /\/panel\/rob_scenario1\/embed$/);
            assert.deepStrictEqual(view.data.parties, { count: 2 });
            assert.deepStrictEqual(partyCalls.slice(partyBefore), [streamId], 'exactly one party lookup, for this stream');
            assert.ok(!/host|people|names|members/i.test(JSON.stringify(view.data)), 'no party member list');
            // Ending the stream ends the schedule and stops the bound robot through Bot. Teardown does not wait
            // on the stop (it is tracked, never awaited), so the receipt is waited on here with a deadline: a
            // slow Bot door must neither block the end nor flake this check.
            const roomsBefore = roomCalls.length;
            const ended = await call('POST', `/api/streams/agent/${streamId}/end`, { as: 1 });
            assert.strictEqual(ended.status, 200, JSON.stringify(ended.data));
            await Promise.all([...service.pendingBotStops]);
            assert.strictEqual(botHits.length, 1, 'Bot was told to stop the robot exactly once');
            assert.strictEqual(botHits[0].method, 'POST');
            assert.strictEqual(botHits[0].url, '/internal/robots/rob_scenario1/stop');
            assert.strictEqual(botHits[0].secret, 'scenario-secret');
            assert.strictEqual(botHits[0].body.reason, 'agent_stream_ended');
            assert.strictEqual(botHits[0].body.stream_id, streamId, 'the stop names this stream');
            assert.strictEqual(botHits[0].body.subject, SID.ann, 'and the channel\'s owner, who runs the robot');
            const after = await call('GET', `/api/streams/agent/schedules/${sc.id}`, { as: 1 });
            assert.strictEqual(after.data.schedule.state, 'ended');
            const endedView = await call('GET', `/api/streams/agent/${streamId}`, { as: 2 });
            assert.strictEqual(endedView.data.stream.state, 'ended');
            // Ticket to publisher, closed: the ticket is revoked and refused at the door, the WHIP session and its
            // media are gone, the session row is no longer live, and Chat was told the stream's room is over.
            assert.strictEqual(await require('../server/agent-streams/tickets').findPublish(claimed.data.publish.ticket), null, 'the publish ticket is revoked at end');
            assert.ok((await db.get('SELECT revoked_at FROM agent_publish_tickets WHERE id = ?', [ticketRow.id])).revoked_at, 'revoked, not deleted');
            assert.ok(!whip.sessions.has(resource), 'the WHIP session is torn down');
            assert.ok(![...whip.sessions.values()].some((s) => s.agentStreamId === streamId), 'no WHIP session of this stream is left');
            assert.strictEqual(media.closed.producers, 1, 'the producer was closed');
            assert.strictEqual(media.closed.transports, 1, 'the transport was closed');
            assert.ok(media.closed.rooms.includes(`stream-${session.id}`), 'the SFU room was closed');
            assert.strictEqual(await service.liveSession(streamRow.managed_stream_id), null, 'the session row is no longer live');
            const republish = await publishWith(claimed.data.publish.ticket);
            assert.strictEqual(republish.status, 401, 'the revoked ticket cannot publish again');
            assert.strictEqual(republish.headers.get('x-whip-error'), 'invalid_ticket');
            assert.strictEqual(whip.sessions.size, 0, 'the refused publish opened nothing');
            assert.deepStrictEqual(roomCalls.slice(roomsBefore), [{ agent_stream_id: streamId, close: true }], 'Chat was told to close this stream\'s room, once');
        } finally {
            kill.stop = realStop;
            media.restore();
            chat.available = originalAvailable;
            chat.agentRoom = originalAgentRoom;
            chat.partyCount = originalParty;
            await raw.prepare('UPDATE channels SET bot_robot_id = NULL WHERE id = ?').run(channel.id);
            delete process.env.LIVE_BOT_EMBED;
            delete process.env.BOT_KILL_URL;
            delete process.env.BOT_KILL_SECRET;
            await new Promise((ok) => botServer.close(ok));
        }
    });

    await check('a slow Report never holds up the Bot stop: Bot disabled, healthy, stalled or refusing', async () => {
        // end() asks Report for a token and then writes the report, each wait up to 15 s. The robot's stop must be
        // on its way before Report is asked at all, and end() must return without Bot's answer. Report here
        // answers only once Bot has the stop (or, with Bot off, once the stop has settled); were the stop queued
        // behind Report, Report answers at once instead, so the check fails rather than hangs.
        const kill = require('../server/bot/kill');
        const realStop = kill.stop;
        const stops = [];
        kill.stop = async (row, opts) => {
            const entry = { id: row.public_id, result: null };
            stops.push(entry);
            entry.result = await realStop(row, opts);
            return entry.result;
        };
        let botMode = 'healthy';
        const arrivals = new Map();
        const held = [];
        const botServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', (d) => { body += d; });
            req.on('end', () => {
                const doc = JSON.parse(body || '{}');
                (arrivals.get(doc.stream_id) || (() => {}))();
                if (botMode === 'healthy') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }
                else if (botMode === 'rejected') { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"error":"forbidden"}'); }
                else held.push(res);
            });
        });
        await new Promise((ok) => botServer.listen(0, '127.0.0.1', ok));
        const botUrl = `http://127.0.0.1:${botServer.address().port}`;
        process.env.BOT_KILL_SECRET = 'matrix-secret';
        const cases = [
            { mode: 'disabled', stopped: false, reason: 'bot_kill_unconfigured' },
            { mode: 'healthy', stopped: true },
            { mode: 'stalled', stopped: false, reason: 'bot_unreachable' },
            { mode: 'rejected', stopped: false, reason: 'bot_403' },
        ];
        try {
            await raw.prepare('UPDATE channels SET bot_robot_id = ? WHERE id = ?').run('rob_matrix1', channel.id);
            for (const c of cases) {
                botMode = c.mode;
                if (c.mode === 'disabled') delete process.env.BOT_KILL_URL; else process.env.BOT_KILL_URL = botUrl;
                const row = await service.create({
                    user: ann, title: `Bot ${c.mode}`, task: { source: 'codes', ref: `tsk_bot_${c.mode}`, title: 'Robot work' }, visibility: 'public',
                });
                await service.markPublishing(row);
                const botHeard = new Promise((ok) => arrivals.set(row.public_id, ok));
                const asked = [];
                reportFetch = (url) => {
                    const dispatched = stops.some((st) => st.id === row.public_id);
                    asked.push({ url: String(url), dispatched });
                    if (!dispatched) return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
                    // Bot heard it, or the stop settled without reaching Bot (its own 2.5 s limit): never a hang.
                    const settled = Promise.all([...service.pendingBotStops]);
                    const botSide = c.mode === 'disabled' ? settled : Promise.race([botHeard, settled]);
                    return botSide.then(() => ({ ok: false, status: 504, json: async () => ({}) }));
                };
                const ended = await service.end(await service.getByPublicId(row.public_id), { reason: 'owner_ended' });
                assert.strictEqual(ended.state, 'ended', `${c.mode}: the stream ended`);
                assert.strictEqual(asked.length, 1, `${c.mode}: Report was asked (and its slow failure did not stop the end)`);
                assert.strictEqual(asked[0].dispatched, true, `${c.mode}: the Bot stop went out before Report was asked`);
                if (c.mode === 'stalled') {
                    assert.strictEqual(held.length, 1, 'Bot has the stop and has not answered, and end() returned anyway');
                    held.pop().destroy();
                }
                await Promise.all([...service.pendingBotStops]);
                const mine = stops.filter((st) => st.id === row.public_id);
                assert.strictEqual(mine.length, 1, `${c.mode}: one stop for this stream`);
                assert.strictEqual(mine[0].result.stopped, c.stopped, `${c.mode}: ${JSON.stringify(mine[0].result)}`);
                assert.strictEqual(mine[0].result.robot_id, 'rob_matrix1');
                if (c.reason) assert.strictEqual(mine[0].result.reason, c.reason, `${c.mode}: ${JSON.stringify(mine[0].result)}`);
            }
        } finally {
            reportFetch = quickReport;
            kill.stop = realStop;
            for (const res of held.splice(0)) res.destroy();
            await raw.prepare('UPDATE channels SET bot_robot_id = NULL WHERE id = ?').run(channel.id);
            delete process.env.BOT_KILL_URL;
            delete process.env.BOT_KILL_SECRET;
            botServer.closeAllConnections();
            await new Promise((ok) => botServer.close(ok));
        }
    });

    await check('the channel Agents tab draws the schedules above the cards', async () => {
        const fragment = fs.readFileSync(path.join(__dirname, '../public/fragments/channel.html'), 'utf8');
        assert.match(fragment, /id="ch-agents-schedules"/);
        const cards = fs.readFileSync(path.join(__dirname, '../public/js/agent-cards.js'), 'utf8');
        assert.match(cards, /scheduleCard/);
        assert.match(cards, /Didn't start: the desk was offline/);
        const channelJs = fs.readFileSync(path.join(__dirname, '../public/js/app-channel.js'), 'utf8');
        assert.match(channelJs, /fillSchedules/);
    });
    await check('a Rundown topic cites a public agent report by its whole name only', async () => {
        const { createCitations, speaksOf } = require('../server/rundown/citations');
        assert.ok(speaksOf({ task: { title: 'Fix the login page' }, summary: 'Done.' }, 'Login page'));
        assert.ok(!speaksOf({ task: { title: 'Fix the login page' } }, 'login pag'), 'a partial name is not the topic');
        assert.ok(!speaksOf({ task: { title: 'Fix the login page' } }, 'ogin'), 'a name inside a word is not the topic');
        const asked = [];
        const fetchImpl = async (url) => {
            asked.push(url);
            return { ok: true, json: async () => ({ reports: [
                { id: 'rps_01JAB2C3D4E5F6G7H8J9K0MNPS', task: { title: 'Fix the login page' }, summary: 'Done.', outcome: 'done' },
                { id: 'rps_01JAB2C3D4E5F6G7H8J9K0MNPT', task: { title: 'Fix the checkout page' }, summary: 'Done.', outcome: 'done' },
            ] }) };
        };
        const cites = createCitations({ fetchImpl, url: 'https://report.test', log: { warn() {} } });
        const first = await cites.forTopic('Login page');
        assert.deepStrictEqual(first.map((c) => c.id), ['rps_01JAB2C3D4E5F6G7H8J9K0MNPS']);
        assert.strictEqual(first[0].title, 'Fix the login page');
        await cites.forTopic('Login page');
        assert.strictEqual(asked.length, 1, 'the topic is cached');
        assert.deepStrictEqual(await cites.forTopic('Login page'), first);
        const down = createCitations({ fetchImpl: async () => { throw new Error('down'); }, url: 'https://report.test', log: { warn() {} } });
        down.clear();
        assert.deepStrictEqual(await down.forTopic('Login page'), [], 'Report down: no citations, no broken page');
        const javascript = fs.readFileSync(path.join(__dirname, '../public/js/rundown.js'), 'utf8');
        assert.match(javascript, /Agents that worked on this/);
        assert.match(javascript, /openvibe\.report\/s\//);
    });

    await check('the schedule card survives 390 px', async () => {
        const css = fs.readFileSync(path.join(__dirname, '../public/css/features/agent-stream.css'), 'utf8');
        assert.match(css, /@media \(max-width: 640px\)[\s\S]*agent-scene/);
        assert.match(css, /\.agent-schedules \{ display: grid/);
    });

    server.close();
    await db.closeDb?.();
    quiet(failures ? `\n${failures} check(s) failed` : '\nAll agent stream S7 checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e.stack || String(e)); process.exit(1); });
