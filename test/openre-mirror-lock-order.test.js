'use strict';

// OpenRestream terminal mirror writes (signed party, reconciliation proof and parking) and the broadcast
// lifecycle lock must be taken in the same order: owner lock first, then the session row. Webhook and
// reconciliation can overlap on one session; reversing that order deadlocks one terminal transaction.
const assert = require('node:assert/strict');

process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'fixture-only';
process.env.OPENRE_EVENTS_SECRET = 'whsec_mirror_lock_order';

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    require('../server/indexnow-notify').pingStreamStarted = () => {};
    require('../server/streaming/live-global').schedule = () => {};
    require('../server/streaming/first-media').note = async () => {};
    require('../server/openre/recording-link').linkSession = async () => {};
    db.computeAndCacheStreamAnalytics = async () => {};
    for (const name of ['robotstreamer-service', 'chat-relay-service', 'ai-chatbot-service']) {
        require(`../server/integrations/${name}`).stopForStream = () => {};
    }
    const delivery = require('../server/chat/chat-delivery');
    delivery.message = (m) => m;
    delivery.event = () => ({ ok: true, id: 'fixture' });
    delivery.after = (_result, callback) => callback?.();

    await db.run("INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (812, 'mirror-order', 'Mirror Order', 'fixture-mirror-order')");
    const channel = await db.ensureChannel(812);
    const { lastInsertRowid: slot } = await db.createManagedStream({
        user_id: 812, channel_id: channel.id, title: 'Mirror order', protocol: 'rtmp', stream_key: 'fixture-mirror-slot',
    });
    await db.run("UPDATE managed_streams SET ingest_authority = 'openre' WHERE id = ?", [slot]);

    const mirror = require('../server/openre/mirror');
    const openre = require('../server/openre/openre-client');
    const { signDeliveryHeaders } = require('openvibe-sdk/events');
    const OWNER = 'usr_01J0000000000000000000000B';

    async function startSession(sessionId) {
        const out = await db.getDb().tx(() => mirror.apply({
            source: 'openre', event_type: 'openre.session.started',
            subject: { id: sessionId, revision: 1 },
            actor: { type: 'user', id: OWNER },
            payload: {
                session_id: sessionId, protocol: 'rtmp', mirror_to_live: true,
                started_at: new Date().toISOString(),
                external_refs: [{ service: 'live', type: 'managed_stream', id: String(slot) }],
            },
        }));
        assert.equal(out.outcome, 'created');
        if (out.after) await out.after();
        const { stream_id: streamId } = await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [sessionId]);
        return Number(streamId);
    }

    // Instrument exported mirror DB calls with transaction-specific lifecycle tracking (AsyncLocalStorage): every
    // terminal session-row lock must happen inside the lifecycle context of its own transaction, even when another
    // concurrent transaction holds the lock.
    const { AsyncLocalStorage } = require('node:async_hooks');
    const lifecycleContext = new AsyncLocalStorage();
    const realWithLifecycle = db.withBroadcastLifecycle;
    const realGet = db.get, realRun = db.run;
    let lifecycleSeq = 0;
    let barrier = null;
    const unlockedRows = [];
    db.withBroadcastLifecycle = (userId, fn) => realWithLifecycle(userId, async () => {
        const token = `${++lifecycleSeq}:${userId}`;
        const parent = lifecycleContext.getStore() || [];
        return await lifecycleContext.run([...parent, token], async () => {
            if (barrier && !barrier.hit) {
                barrier.hit = true;
                barrier.entered();
                await barrier.release;
            }
            return await fn();
        });
    });
    const check = (sql) => {
        if (/FOR UPDATE/i.test(sql) || /UPDATE openre_sessions SET state = 'detached'/i.test(sql)) {
            const held = lifecycleContext.getStore();
            if (!held || !held.length) unlockedRows.push(String(sql).replace(/\s+/g, ' ').slice(0, 120));
        }
    };
    db.get = (sql, params) => { check(sql); return realGet(sql, params); };
    db.run = (sql, params) => { check(sql); return realRun(sql, params); };

    try {
        // 1. Reconciliation's verified terminal proof locks the session row after the lifecycle lock.
        const provedSession = 'ses_01J000000000000000000000A1';
        const provedStream = await startSession(provedSession);
        openre.getSession = async (id) => id === provedSession ? {
            id, state: 'ended', revision: 2, end_reason: 'end_requested', ended_at: new Date().toISOString(),
        } : Error(`unexpected lookup ${id}`);
        assert.equal(await mirror.reconcileOnce(), 1);
        const proved = await db.getStreamById(provedStream);
        assert.equal(proved.is_live, 0);
        assert.equal(Number(proved.deliberate_end), 1);
        assert.deepEqual(unlockedRows, [], 'reconciliation terminal proof took the session row lock without the lifecycle lock');

        // 2. Parking an unverified Live-ended row also locks the session row after the lifecycle lock.
        const parkedSession = 'ses_01J000000000000000000000A2';
        const parkedStream = await startSession(parkedSession);
        openre.getSession = async (id) => id === parkedSession ? { id, state: 'ending', revision: 1 } : Error(`unexpected lookup ${id}`);
        assert.equal(await mirror.reconcileOnce(), 0, 'an ending snapshot is not terminal proof');
        assert.equal((await db.getStreamById(parkedStream)).is_live, 0, 'an unverified Live-ended part stays ended');
        assert.equal((await mirror.sessionForStream(parkedStream)).state, 'detached');
        assert.deepEqual(unlockedRows, [], 'parking locked the session row without the lifecycle lock');

        // 3. A signed terminal delivery and reconciliation overlapping the same session both finish cleanly and
        // never invert lock order.
        const overlapSession = 'ses_01J000000000000000000000A3';
        const overlapStream = await startSession(overlapSession);
        const endedEvent = {
            event_id: 'evt_01J0000000000000000000000A3', event_type: 'openre.session.ended', version: 1,
            source: 'openre', actor: { type: 'user', id: OWNER }, timestamp: new Date().toISOString(),
            subject: { type: 'ingest_session', id: overlapSession, revision: 2 },
            payload: { session_id: overlapSession, ended_at: new Date().toISOString(), end_reason: 'publisher_disconnected' },
        };
        const raw = Buffer.from(JSON.stringify({ event: endedEvent, seq: 1 }));
        const headers = signDeliveryHeaders(raw, process.env.OPENRE_EVENTS_SECRET);
        openre.getSession = async (id) => {
            await new Promise((resolve) => setImmediate(resolve));
            return id === overlapSession ? { id, state: 'ended', revision: 2, end_reason: 'publisher_disconnected', ended_at: endedEvent.payload.ended_at } : Error(`unexpected lookup ${id}`);
        };
        const response = () => {
            const res = {
                statusCode: 200, body: null,
                status(code) { this.statusCode = code; return this; },
                json(payload) { this.body = payload; return this; },
                end() { return this; },
            };
            return res;
        };
        const res = response();
        let releaseWebhook;
        let enteredWebhook;
        const webhookAtLock = new Promise((resolve) => { enteredWebhook = resolve; });
        barrier = { hit: false, entered: enteredWebhook, release: new Promise((resolve) => { releaseWebhook = resolve; }) };
        let webhookPromise, reconcilePromise;
        try {
            // Freeze the signed terminal delivery after it acquires the lifecycle lock and before it can touch
            // its session row, then start reconciliation on the same session: it must wait on the lifecycle lock
            // rather than take the row lock first.
            webhookPromise = mirror.webhookHandler({ rawBody: raw, headers }, res);
            await webhookAtLock;
            reconcilePromise = mirror.reconcileOnce();
            await new Promise((resolve) => setTimeout(resolve, 60));
            assert.deepEqual(unlockedRows, [], 'concurrent reconciliation must not take the session row lock before the lifecycle lock');
            releaseWebhook();
            const [, reconciled] = await Promise.all([webhookPromise, reconcilePromise]);
            assert.equal(res.statusCode, 204, 'the signed terminal delivery is acknowledged');
            assert.equal(reconciled, 0, 'reconciliation sees the signed terminal commit and skips a stale proof');
        } finally {
            releaseWebhook?.();
            if (webhookPromise) await webhookPromise.catch(() => {});
            if (reconcilePromise) await reconcilePromise.catch(() => {});
            barrier = null;
        }
        assert.equal((await db.getStreamById(overlapStream)).is_live, 0, 'the overlapping terminal path ended the stream once');
        assert.equal((await mirror.sessionForStream(overlapStream)).state, 'ended');
        assert.deepEqual(unlockedRows, [], 'overlapping signed and reconciled terminal paths kept lifecycle-first lock order');
    } finally {
        db.withBroadcastLifecycle = realWithLifecycle;
        db.get = realGet;
        db.run = realRun;
        mirror._reset();
    }

    console.log('openre mirror lock order: signed terminal events, reconciliation proof and parking take the lifecycle lock before the session row');
    await globalThis.__ovLiveTestDbClose?.();
})().catch((err) => {
    console.error(err.stack || err);
    process.exitCode = 1;
});
