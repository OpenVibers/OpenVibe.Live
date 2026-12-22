'use strict';

// Stream lifecycle → OpenVibe.Events (roadmap Wave 3): createStream/endStream enqueue
// live.stream.started / live.stream.ended in the same transaction as the streams row, and the
// relay publishes them with a service token (stub Network + stub Events).

const assert = require('assert');
const http = require('http');


const published = [];
const mode = { down: false };
const stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/oauth/token') {
            const p = new URLSearchParams(body);
            assert.strictEqual(p.get('grant_type'), 'client_credentials');
            assert.strictEqual(p.get('audience'), 'openvibe.events');
            return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
        }
        if (req.url === '/api/v1/events' && req.method === 'POST') {
            if (mode.down) { res.statusCode = 503; return res.end('{"code":"events.unavailable"}'); }
            assert.strictEqual(req.headers.authorization, 'Bearer tok');
            const parsed = JSON.parse(body);
            const list = parsed.events || [parsed];
            const results = list.map((e) => { published.push(e); return { event_id: e.event_id, seq: published.length, duplicate: false }; });
            return res.end(JSON.stringify(parsed.events ? { results } : results[0]));
        }
        res.statusCode = 404; res.end('{}');
    });
});

(async () => {
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${stub.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = base;

    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (501, 'streamer', 'Streamer', 'x')").run();
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (501, 'network', '77', 'usr_01J0000000000000000000000Z')").run();
    await d.prepare("INSERT INTO channels (user_id, title) VALUES (501, 'Streamer')").run();
    const slotId = Number((await db.run("INSERT INTO managed_streams (user_id, title, kind, stream_key) VALUES (501, 'Main', 'normal', 'slot-main') RETURNING id")).lastInsertRowid);

    const streamEvents = require('../server/events/stream-events');

    // Disabled without a secret or URL: going live works and nothing is queued.
    assert.strictEqual(streamEvents.init({ eventsUrl: '', clientSecret: '' }), null);
    const plain = await db.createStream({ user_id: 501, title: 'no events', protocol: 'rtmp' });
    assert.ok(plain.lastInsertRowid);
    await db.endStream(plain.lastInsertRowid);

    const outbox = streamEvents.init({ eventsUrl: base, clientSecret: 's3cret', intervalMs: 50 });
    assert.ok(outbox);

    // Started: queued in the same transaction and published.
    const started = await db.createStream({ user_id: 501, managed_stream_id: slotId, title: 'Hello', category: 'irl', protocol: 'webrtc', is_nsfw: 0 });
    const id = Number(started.lastInsertRowid);
    await outbox.flush();
    assert.strictEqual(published.length, 1);
    const ev = published[0];
    assert.strictEqual(ev.event_type, 'live.stream.started');
    assert.strictEqual(ev.source, 'live');
    assert.deepStrictEqual(ev.subject, { type: 'stream', id: String(id), revision: 1 });
    assert.deepStrictEqual(ev.actor, { type: 'user', id: 'usr_01J0000000000000000000000Z' });
    assert.strictEqual(ev.visibility, 'public');
    assert.strictEqual(ev.payload.title, 'Hello');
    assert.strictEqual(ev.payload.channel.username, 'streamer');
    assert.match(ev.payload.started_at, /^\d{4}-\d\d-\d\dT/);
    assert.match(ev.event_id, /^evt_[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.strictEqual(ev.payload.channel.url, 'https://openvibe.live/@streamer', 'the channel link is the channel page');
    require('openvibe-contracts').assertValid('live.stream.started@1', ev.payload);

    // Ending a stream that is already ended emits nothing; ending a live one emits ended.
    await db.endStream(id);
    await db.endStream(id);
    await outbox.flush();
    assert.strictEqual(published.length, 2);
    assert.strictEqual(published[1].event_type, 'live.stream.ended');
    assert.strictEqual(published[1].subject.revision, 2);
    assert.ok('duration_seconds' in published[1].payload);
    require('openvibe-contracts').assertValid('live.stream.ended@1', published[1].payload);
    // Contracts 0.68.0: the stream's totals ride on the ended event (counts only) for creator analytics on Network.
    const st = published[1].payload.stats;
    assert.ok(st && ['peak_viewers', 'avg_viewers', 'unique_chatters', 'messages', 'watch_minutes'].every((k) => typeof st[k] === 'number' && st[k] >= 0), JSON.stringify(st));
    assert.deepStrictEqual(Object.keys(st).sort(), ['avg_viewers', 'messages', 'peak_viewers', 'unique_chatters', 'watch_minutes'], 'no people in it');
    assert.strictEqual(published[1].payload.dataset_eligible, true, 'producer verifies public dataset eligibility');

    // Dataset eligibility is Live's own verified fact: unknown/missing slot or labels are never affirmative.
    const subj = 'usr_01J0000000000000000000000Z';
    const goodFacts = { managed_kind: 'normal', is_nsfw: 0, channel_force_nsfw: 0, channel_nsfw: 0, is_banned: 0, is_test: 0, deleted_at: null, content_labels: { labels: [], suggested: [] } };
    assert.strictEqual(streamEvents.datasetEligible(goodFacts, subj), true, 'complete normal facts are eligible');
    assert.strictEqual(streamEvents.datasetEligible({ ...goodFacts, managed_kind: null }, subj), false, 'missing managed-slot record is unknown and not affirmative');
    assert.strictEqual(streamEvents.datasetEligible({ ...goodFacts, content_labels: { labels: '18+' } }, subj), false, 'malformed labels are not affirmative');
    assert.strictEqual(streamEvents.datasetEligible({ ...goodFacts, content_labels: '{bad json' }, subj), false, 'unparseable labels are not affirmative');
    assert.strictEqual(streamEvents.datasetEligible({ ...goodFacts, content_labels: { labels: ['18+'] } }, subj), false, '18+ label is not dataset eligible');
    assert.strictEqual(streamEvents.datasetEligible({ ...goodFacts, managed_kind: 'agent', agent_visibility: 'private' }, subj), false, 'private agent stream is not dataset eligible');
    assert.strictEqual(streamEvents.datasetEligible({ ...goodFacts, managed_kind: 'agent', agent_visibility: 'public' }, subj), true, 'public agent stream is eligible');
    const nsfw = await db.createStream({ user_id: 501, title: 'nsfw', is_nsfw: 1 });
    await db.endStream(Number(nsfw.lastInsertRowid));
    await outbox.flush();
    assert.strictEqual(published.at(-1).payload.dataset_eligible, false, 'NSFW stream is not dataset eligible');
    await d.prepare("INSERT INTO users (id, username, password_hash, is_test) OVERRIDING SYSTEM VALUE VALUES (502, 'probe', 'x', 1)").run();
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (502, 'network', '78', 'usr_01J0000000000000000000001Z')").run();
    const testStream = await db.createStream({ user_id: 502, title: 'test account' });
    await db.endStream(Number(testStream.lastInsertRowid));
    await outbox.flush();
    assert.strictEqual(published.at(-1).payload.dataset_eligible, false, 'test account is not dataset eligible');
    await d.prepare("INSERT INTO users (id, username, password_hash) OVERRIDING SYSTEM VALUE VALUES (503, 'nosubject', 'x')").run();
    const noSubject = await db.createStream({ user_id: 503, title: 'no subject' });
    await db.endStream(Number(noSubject.lastInsertRowid));
    await outbox.flush();
    assert.strictEqual(published.at(-1).payload.dataset_eligible, false, 'missing stable subject is not dataset eligible');

    // Agent sessions must be public for the WHOLE session: flipping visibility before End cannot make it eligible.
    const agentService = require('../server/agent-streams/service');
    const endedFor = (streamId) => published.filter((e) => e.event_type === 'live.stream.ended' && e.subject && e.subject.id === String(streamId)).at(-1);
    const mkAgentSession = async (visibility, idSuffix) => {
        const msId = Number((await db.run("INSERT INTO managed_streams (user_id, title, kind, public_id) VALUES (501, 'Agent stream', 'agent', ?) RETURNING id", [`ags_01J000000000000000000000${idSuffix}`])).lastInsertRowid);
        await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites, started_at) VALUES (?, '{}'::jsonb, ?, 'watch', 'live', '[]'::jsonb, now())", [msId, visibility]);
        const made = await db.createStream({ user_id: 501, managed_stream_id: msId, title: `Agent ${idSuffix}`, protocol: 'webrtc', is_nsfw: 0 });
        return { msId, streamId: Number(made.lastInsertRowid), row: await agentService.getByManagedStreamId(msId) };
    };
    const flipPrivate = await mkAgentSession('public', 'A');
    await agentService.setVisibility(flipPrivate.row, 'private');
    await db.endStream(flipPrivate.streamId);
    await outbox.flush();
    assert.strictEqual(endedFor(flipPrivate.streamId).payload.dataset_eligible, false, 'public→private before End is not dataset eligible');
    const flipPublic = await mkAgentSession('private', 'B');
    await agentService.setVisibility(flipPublic.row, 'public');
    await db.endStream(flipPublic.streamId);
    await outbox.flush();
    assert.strictEqual(endedFor(flipPublic.streamId).payload.dataset_eligible, false, 'private→public before End is not dataset eligible (not public whole session)');
    const roundTrip = await mkAgentSession('public', 'D');
    const madePrivate = await agentService.setVisibility(roundTrip.row, 'private');
    await agentService.setVisibility(await agentService.getByManagedStreamId(madePrivate.managed_stream_id), 'public');
    await db.endStream(roundTrip.streamId);
    await outbox.flush();
    assert.strictEqual(endedFor(roundTrip.streamId).payload.dataset_eligible, false, 'public→private→public agent session End event is ineligible');
    const stayedPublic = await mkAgentSession('public', 'C');
    await db.endStream(stayedPublic.streamId);
    await outbox.flush();
    assert.strictEqual(endedFor(stayedPublic.streamId).payload.dataset_eligible, true, 'agent session public the whole session is eligible');
    const unknown = await db.createStream({ user_id: 501, managed_stream_id: slotId, title: 'unknown start snapshot', protocol: 'webrtc' });
    const unknownId = Number(unknown.lastInsertRowid);
    await d.prepare('DELETE FROM stream_dataset_eligibility WHERE stream_id = ?').run(unknownId);
    await db.endStream(unknownId);
    await outbox.flush();
    assert.strictEqual(endedFor(unknownId).payload.dataset_eligible, false, 'unknown session snapshot is not affirmative');

    // A disqualifying change during the session carries through End even if it is cleared before End.
    const labelInterval = await db.createStream({ user_id: 501, managed_stream_id: slotId, title: '18+ interval', protocol: 'webrtc' });
    const labelIntervalId = Number(labelInterval.lastInsertRowid);
    await db.setLiveStreamsContentLabels(slotId, ['18+']);
    await db.setLiveStreamsContentLabels(slotId, []);
    await db.endStream(labelIntervalId);
    await outbox.flush();
    assert.strictEqual(endedFor(labelIntervalId).payload.dataset_eligible, false, 'mid-session 18+ clearing before End still disqualifies the session');
    const malformedRow = await db.createStream({ user_id: 501, managed_stream_id: slotId, title: 'malformed labels', protocol: 'webrtc' });
    const malformedId = Number(malformedRow.lastInsertRowid);
    await db.run(`UPDATE streams SET content_labels = '{"labels":"18+"}'::jsonb WHERE id = ?`, [malformedId]);
    await db.endStream(malformedId);
    await outbox.flush();
    assert.strictEqual(endedFor(malformedId).payload.dataset_eligible, false, 'malformed labels during the session disqualify it');
    const bannedInterval = await db.createStream({ user_id: 501, managed_stream_id: slotId, title: 'ban interval', protocol: 'webrtc' });
    const bannedId = Number(bannedInterval.lastInsertRowid);
    await db.run('UPDATE users SET is_banned = 1 WHERE id = 501');
    await db.run('UPDATE users SET is_banned = 0 WHERE id = 501');
    await db.endStream(bannedId);
    await outbox.flush();
    assert.strictEqual(endedFor(bannedId).payload.dataset_eligible, false, 'mid-session ban clearing before End still disqualifies the session');
    const noSlot = await db.createStream({ user_id: 501, title: 'no slot', protocol: 'webrtc' });
    await db.endStream(Number(noSlot.lastInsertRowid));
    await outbox.flush();
    assert.strictEqual(published.at(-1).payload.dataset_eligible, false, 'a stream without a managed-slot record is not dataset eligible');

    // A rolled-back go-live leaves no event.
    await assert.rejects(d.tx(async () => { await db.createStream({ user_id: 501, title: 'rolled back' }); throw new Error('abort'); }), /abort/);
    assert.strictEqual(await outbox.pending(), 0);

    // Events down: the stream still goes live; the event waits and is published once Events is back.
    mode.down = true;
    const later = await db.createStream({ user_id: 501, title: 'while down' });
    assert.ok(later.lastInsertRowid);
    await outbox.flush();
    assert.strictEqual(await outbox.pending(), 1);
    mode.down = false;
    await d.prepare('UPDATE event_outbox SET next_attempt_at = 0').run();
    await outbox.flush();
    assert.strictEqual(await outbox.pending(), 0);
    assert.strictEqual(published.at(-1).payload.title, 'while down');

    // An OpenRestream reservation is not a public start or end until it has published.
    const reserve = async title => Number((await db.createStream({
        user_id: 501, managed_stream_id: slotId, title, protocol: 'rtmp', awaitOpenrePublication: true,
    })).lastInsertRowid);
    const lifecycleOf = id => published.filter(e => e.subject.id === String(id)).map(e => e.event_type);
    const abandoned = await reserve('Unpublished reservation');
    await outbox.flush();
    assert.deepStrictEqual(lifecycleOf(abandoned), [], 'reserving an empty slot does not tell followers it started');
    await db.endStream(abandoned, 'heartbeat_lost');
    await outbox.flush();
    assert.deepStrictEqual(lifecycleOf(abandoned), [], 'an empty slot must not emit an unmatched end');

    const native = await reserve('Actual native payload after rollback');
    assert.strictEqual(await db.noteStreamMedia(native), true);
    assert.strictEqual(await db.noteStreamMedia(native), 'already');
    await db.endStream(native, 'streamer');
    await outbox.flush();
    assert.deepStrictEqual(lifecycleOf(native), ['live.stream.started', 'live.stream.ended'], 'actual native media releases the old Events lifecycle just once');

    const mirrored = await reserve('Actually attached publisher');
    await db.run("UPDATE managed_streams SET ingest_authority = 'openre' WHERE id = ?", [slotId]);
    const mirror = require('../server/openre/mirror');
    const openre = require('../server/openre/openre-client');
    const realEnabled = openre.enabled;
    openre.enabled = () => true;
    const sessionId = 'ses_01J0000000000000000000000Z';
    const applyStart = () => mirror.apply({
        source: 'openre', event_type: 'openre.session.started',
        subject: { id: sessionId, revision: 1 },
        payload: { session_id: sessionId, external_refs: [{ service: 'live', type: 'managed_stream', id: String(slotId) }],
            mirror_to_live: true, protocol: 'rtmp', started_at: new Date().toISOString() },
    });
    try {
        await assert.rejects(d.tx(async () => {
            assert.strictEqual((await applyStart()).outcome, 'attached');
            throw new Error('fixture abort');
        }), /fixture abort/);
        await outbox.flush();
        assert.deepStrictEqual(lifecycleOf(mirrored), [], 'a rolled-back binding cannot publish');
        assert.strictEqual((await d.tx(applyStart)).outcome, 'attached');
        assert.strictEqual((await d.tx(applyStart)).outcome, 'stale');
        assert.strictEqual(await db.noteStreamMedia(mirrored), true, 'the later media marker is independent');
        await outbox.flush();
        assert.deepStrictEqual(lifecycleOf(mirrored), ['live.stream.started'], 'a committed signed binding notifies once, before any media stamp is needed');
        await db.endStream(mirrored, 'streamer');
        await outbox.flush();
        assert.deepStrictEqual(lifecycleOf(mirrored), ['live.stream.started', 'live.stream.ended']);
    } finally {
        openre.enabled = realEnabled;
    }

    // Shutdown: after stop() the relay sends nothing; a stream that ends while the process drains is queued for
    // the next boot.
    await outbox.flush();
    const sentBefore = published.length;
    await streamEvents.stop();
    await db.endStream(Number(later.lastInsertRowid));
    streamEvents.kick();
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(published.length, sentBefore, 'nothing is published after stop()');
    assert.strictEqual(await outbox.pending(), 1, 'the ended event waits in the outbox');

    // A hook failure never blocks going live.
    db.onStreamLifecycle(async () => { throw new Error('hook broken'); });
    const log = console.warn; console.warn = () => {};
    const safe = await db.createStream({ user_id: 501, title: 'hook broken' });
    console.warn = log;
    assert.ok(safe.lastInsertRowid);

    assert.strictEqual(streamEvents.status().enabled, true);

    streamEvents._reset();
    stub.close();
    console.log('✅ stream lifecycle events: outbox, relay, retry, rollback');
})().catch((err) => { console.error(err); process.exit(1); });
