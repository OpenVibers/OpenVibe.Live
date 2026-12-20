'use strict';

// Exercise the normal, committed mirror outcome and shared native first-payload handler without
// a production source, encoder, Chat server or provider. Advance only the bounded announce sleeps.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const timers = require('node:timers/promises');
process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'fixture-only';
const db = require('../server/db/database');
const sleeps = [];
const realDelay = timers.setTimeout;
timers.setTimeout = (ms, value, options) => options?.ref === false
    ? new Promise(resolve => sleeps.push({ ms, release: () => resolve(value) })) : realDelay(ms, value, options);
const live = require('../server/streaming/live-events');
timers.setTimeout = realDelay;
const firstMedia = require('../server/streaming/first-media');
const mirror = require('../server/openre/mirror');
const authority = require('../server/openre/authority');
const delivery = require('../server/chat/chat-delivery');
const iso = (ms) => new Date(ms).toISOString();
const sql = (ms) => iso(ms).slice(0, 19).replace('T', ' ');
const defer = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

async function until(test, message) {
    const end = Date.now() + 4000;
    while (Date.now() < end) {
        const result = test();
        if (result) return result;
        await realDelay(10);
    }
    assert.fail(message);
}

async function main() {
    await db.initDb();
    await db.run("INSERT INTO users (id, username, display_name) OVERRIDING SYSTEM VALUE VALUES (971, 'payload-fixture', 'Payload Fixture')");
    const channel = await db.ensureChannel(971);
    require('../server/indexnow-notify').pingStreamStarted = () => {};
    require('../server/streaming/live-global').schedule = () => {};
    require('../server/openre/recording-link').linkSession = async () => {};
    require('../server/streaming/broadcast-server').endStream = () => {};
    db.computeAndCacheStreamAnalytics = async () => {};
    for (const name of ['robotstreamer-service', 'chat-relay-service', 'ai-chatbot-service']) {
        require(`../server/integrations/${name}`).stopForStream = () => {};
    }

    const messages = [], cards = [], links = [];
    const listener = Object.assign(new EventEmitter(), { headers: {} });
    live.subscribe(listener, { writeHead() {}, write(data) {
        if (data.startsWith('event: stream-live\n')) messages.push(JSON.parse(data.split('\ndata: ')[1]));
    } });
    delivery.message = link => { links.push(link); return link; };
    delivery.event = (_target, _event, opts) => { cards.push(opts.key); return { ok: true }; };
    delivery.after = (_result, callback) => callback?.();

    const originalGet = db.get, originalResolve = db.resolveStreamBroadcastId;
    const originalCurrent = db.getCurrentBroadcastAnnounceStream;
    const bind = (kind, sessionId, revision, payload) => db.getDb().tx(() => mirror.apply({
        source: 'openre', event_type: `openre.session.${kind}`, subject: { id: sessionId, revision },
        payload: { session_id: sessionId, ...payload },
    }));
    let sequence = 0;
    async function setup(protocol, { configOff = false } = {}) {
        process.env.OPENRE_URL = 'http://127.0.0.1:9';
        const stamp = Date.now();
        const { lastInsertRowid: slot } = await db.createManagedStream({
            user_id: 971, channel_id: channel.id, title: protocol, protocol, stream_key: `payload-fixture-${++sequence}`,
        });
        const sessionId = 'ses_01J' + String(sequence).padStart(23, '0');
        await db.run("UPDATE managed_streams SET ingest_authority = 'openre' WHERE id = ?", [slot]);
        const start = await bind('started', sessionId, 1, {
            external_refs: [{ service: 'live', type: 'managed_stream', id: String(slot) }],
            mirror_to_live: true, protocol, started_at: iso(stamp - 120000),
        });
        assert.equal(start.outcome, 'created');
        const prior = Number((await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [sessionId])).stream_id);
        await db.run('UPDATE streams SET started_at = ?, created_at = ? WHERE id = ?', [sql(stamp - 120000), sql(stamp - 120000), prior]);
        assert.equal(await db.resolveStreamBroadcastId(await db.getStreamById(prior)), prior);
        await live.announceGoLive(await db.getStreamById(prior), { username: 'payload-fixture' });
        // Live's sweep knows the local stop but not the source's actual End yet.
        await db.endStream(prior, 'heartbeat_lost');
        if (configOff) process.env.OPENRE_URL = ''; // Emergency rollback leaves the slot's stored authority alone.
        else assert.equal((await authority.setAuthority(slot, 'live')).status, 200);
        const next = Number((await db.createStream({
            user_id: 971, channel_id: channel.id, managed_stream_id: slot, title: protocol, protocol,
        })).lastInsertRowid);
        await db.run('UPDATE streams SET started_at = ?, created_at = ? WHERE id = ?', [sql(stamp - 30000), sql(stamp - 30000), next]);
        assert.equal(await db.isOpenreReservation(next), false);
        await live.announceGoLive(await db.getStreamById(next), { username: 'payload-fixture' });
        assert.equal((await db.getStreamById(next)).broadcast_announced_at, null);
        return { sessionId, prior, next, endAt: iso(stamp - 60000) };
    }

    async function advance(ms) {
        const next = await until(() => sleeps.shift(), `missing bounded retry after ${ms}ms`);
        assert.equal(next.ms, ms);
        next.release();
    }

    function observeFinalLookup(id, { hold = false } = {}) {
        const observed = defer(), gate = defer();
        let reads = 0;
        db.resolveStreamBroadcastId = async (...args) => {
            const result = await originalResolve(...args);
            if (Number(args[0].id) === id && ++reads === 3) {
                assert.equal(result, null, 'last scheduled read captured the still-unproved part');
                observed.release();
                if (hold) await gate.promise;
            }
            return result;
        };
        return { observed: observed.promise, release: gate.release };
    }

    async function terminal({ sessionId, prior, endAt }, expectedSuccessor) {
        const picked = defer();
        db.get = async (query, values) => {
            const row = await originalGet(query, values);
            if (query.includes('SELECT n.id FROM streams p JOIN streams n') && Number(values[0]) === prior) picked.release(row);
            return row;
        };
        const end = await bind('ended', sessionId, 2, { end_reason: 'publisher_disconnected', ended_at: endAt });
        assert.equal(end.outcome, 'ended');
        try {
            await end.after();
            const row = await picked.promise;
            assert.equal(row ? Number(row.id) : null, expectedSuccessor);
        } finally { db.get = originalGet; }
    }

    const proven = id => messages.filter(message => message.stream_id === id && message.broadcast_id != null);
    try {
        for (const [protocol, order] of [['rtmp', 'end-first'], ['webrtc', 'payload-first'], ['jsmpeg', 'final-lookup']]) {
            const f = await setup(protocol, { configOff: protocol === 'webrtc' });
            const race = observeFinalLookup(f.next, { hold: order === 'final-lookup' });
            const before = links.length;
            await advance(250);
            await advance(750);
            await advance(1500);
            await race.observed;
            assert.equal((await db.getStreamById(f.next)).broadcast_id, null);
            assert.equal(proven(f.next).length, 0);
            if (order === 'payload-first') {
                assert.equal(await firstMedia.note(f.next), true);
                assert.equal((await db.getStreamById(f.next)).broadcast_announced_at, null, 'media alone cannot guess an unproved End');
                await terminal(f, f.next);
                // A payload wake may already be sleeping while the End wake joins it.
                const ready = await until(() => sleeps.length ? 'retry' : proven(f.next).length && 'proved', 'End must wake or join a pending claim');
                if (ready === 'retry') await advance(250);
            } else {
                await terminal(f, null);
                assert.equal((await db.getStreamById(f.next)).broadcast_announced_at, null, 'verified End does not wake a part with no media');
                assert.equal(await firstMedia.note(f.next), true);
                race.release();
            }
            assert.equal(await firstMedia.note(f.next), false, 'further packets do not wake another announcement');
            await until(() => cards.includes(`live:resume:${f.prior}:${f.next}`), `${order}: first media and verified End must release the continuation`);
            assert.equal(Number((await db.getStreamById(f.next)).broadcast_id), f.prior);
            assert.ok((await db.getStreamById(f.next)).broadcast_announced_at);
            assert.deepEqual(proven(f.next).map(({ repeat, broadcast_id }) => [repeat, broadcast_id]), [[true, f.prior]]);
            assert.equal(cards.filter(key => key === `live:resume:${f.prior}:${f.next}`).length, 1);
            assert.equal(links.length, before, 'no second go-live link');
            assert.equal((await bind('ended', f.sessionId, 2, { end_reason: 'end_requested' })).outcome, 'stale');
            await db.endStream(f.next, 'streamer');
            db.resolveStreamBroadcastId = originalResolve;
        }

        const ended = await setup('rtmp');
        await db.endStream(ended.next, 'streamer');
        await terminal(ended, null);
        assert.equal(await firstMedia.note(ended.next), true, 'a late payload may still be evidence for history');
        await advance(250);
        assert.equal((await db.getStreamById(ended.next)).broadcast_announced_at, null, 'an ended row cannot wake an announcement');
        assert.equal(proven(ended.next).length, 0);

        const { lastInsertRowid: pureSlot } = await db.createManagedStream({
            user_id: 971, channel_id: channel.id, title: 'Native only', protocol: 'rtmp', stream_key: 'payload-native-only-fixture',
        });
        const native = Number((await db.createStream({
            user_id: 971, channel_id: channel.id, managed_stream_id: pureSlot, title: 'Native only', protocol: 'rtmp',
        })).lastInsertRowid);
        // Pure native historically announces before media. Its stamp must not create a new wake job.
        let nativeWakes = 0;
        db.getCurrentBroadcastAnnounceStream = async id => {
            if (id === native) nativeWakes++;
            return await originalCurrent(id);
        };
        assert.equal(await firstMedia.note(native), true);
        assert.equal((await db.getStreamById(native)).broadcast_announced_at, null);
        assert.equal(nativeWakes, 0);
        await live.announceGoLive(await db.getStreamById(native), { username: 'payload-fixture' });
        assert.deepEqual(proven(native).map(({ repeat, broadcast_id }) => [repeat, broadcast_id]), [[false, native]]);
        assert.equal(links.filter(link => link.stream_id === native).length, 1);
    } finally {
        db.get = originalGet;
        db.resolveStreamBroadcastId = originalResolve;
        db.getCurrentBroadcastAnnounceStream = originalCurrent;
        listener.emit('close');
        live.closeAll();
        for (const sleep of sleeps) sleep.release();
        await globalThis.__ovLiveTestDbClose?.();
    }
}

main().then(() => console.log('OpenRestream terminal and native payload wake once in either order, including the final retry')).catch(err => {
    console.error(err.stack || err); process.exitCode = 1;
});
