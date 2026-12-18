'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const principal = require('../server/net/network-principal');
const chat = require('../server/chat/chat-reads');
const insights = require('../server/chat/insight-client');
const budget = require('../server/ai/viewers/budget');
const engine = require('../server/ai/viewers/index');
const { OV_NETWORK_INTERNAL_URL } = require('../server/utils/notify');
const audit = require('../server/ai/viewers/clone-audit');

const SUBJECT = n => 'usr_' + String(n).padStart(26, '0');
const sample = 'synthetic chat sample not for the audit or notice';
const noticeCalls = [];
const history = [], local = [];
let networkOutcome = 'sent';
const realFetch = global.fetch;

auth.requireAuth = (req, res, next) => {
    db.getUserById(Number(req.get('x-test-user') || 0)).then(u => {
        if (!u) return res.status(401).json({ error: 'Authentication required' });
        req.user = u;
        return next();
    }).catch(next);
};
principal.configured = () => true;
principal.headersFor = async path => {
    assert.equal(path, '/internal/notifications/push');
    return { Authorization: 'Bearer test-only' };
};
global.fetch = async (url, options) => {
    assert.equal(url, OV_NETWORK_INTERNAL_URL + '/internal/notifications/push', 'no real service calls from this fixture');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    noticeCalls.push(JSON.parse(options.body));
    if (networkOutcome === 'unknown') throw new Error('simulated lost outcome');
    if (networkOutcome === 'skipped') return Response.json({ ok: true, skipped: true });
    return Response.json({ ok: true, notification: { id: 'fake-receipt' } });
};
chat.userHistory = async (id) => { history.push(id); return { messages: [{ message: sample }] }; };
chat.relayHistory = async () => assert.fail('a relay handle is not a cross-channel target');
insights.getUser = async () => ({ overview: sample });
insights.getRelay = async () => assert.fail('no site-wide relay insight');
chat.channelSamples = async (id, input) => { local.push([id, input]); return [{ message: sample }]; };
budget.budgetStatus = async () => ({ active: false });
engine.applyConfigForUser = () => {};

const app = express();
app.use(express.json());
app.use('/api/ai-viewers', require('../server/ai/viewers/routes'));

async function addUser(id, role, owner = false) {
    await db.run(`INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE
        VALUES (?, ?, ?, ?, 'x', ?, ?)`, [id, 'test' + id, 'Fixture ' + id, 'test' + id + '@example.test', role, owner ? 1 : 0]);
}
async function link(liveId, networkId, subject = SUBJECT(networkId)) {
    await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)",
        [liveId, String(networkId), subject]);
}
async function row(botId) {
    return db.get('SELECT * FROM ai_clone_staff_audit WHERE bot_id = ?', [botId]);
}
async function count(table) {
    const r = await db.get('SELECT COUNT(*) AS n FROM ' + table);
    return Number(r.n);
}
const actor = { id: 2, role: 'global_mod', isOwner: false };
async function makePending(targetId, n) {
    return audit.commitClone({ channel_user_id: actor.id, username: 'audit-fixture-' + n, source: 'clone',
        cloned_from_kind: 'user', cloned_from_ref: String(targetId) }, { actor, targetId });
}

(async () => {
    await db.initDb();
    await addUser(1, 'admin', true);
    await addUser(2, 'global_mod');
    await addUser(3, 'streamer');
    await addUser(4, 'user');
    await addUser(5, 'user'); // unlinked
    await addUser(6, 'user'); // ambiguous
    await addUser(7, 'admin');
    await addUser(8, 'user'); // inconsistent duplicate subject
    await addUser(9, 'user');
    await link(2, 102);
    await link(4, 204);
    await link(6, 306);
    await link(6, 307);
    await link(8, 408);
    await link(9, 409, SUBJECT(408));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api/ai-viewers';
    const call = async (path, user, payload) => {
        const res = await realFetch(base + path, {
            method: payload ? 'POST' : 'GET',
            headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}) },
            ...(payload ? { body: JSON.stringify(payload) } : {}),
        });
        return { status: res.status, headers: res.headers, body: await res.json() };
    };
    try {
        // A staff cross-channel clone uses the normal history, commits one audit, and delivers a private, minimal bell item.
        const created = await call('/clone', 2, { kind: 'user', ref: 4 });
        assert.equal(created.status, 201, JSON.stringify(created.body));
        const botId = created.body.bot.id;
        const saved = await row(botId);
        assert.deepEqual([Number(saved.actor_user_id), saved.actor_role, saved.actor_is_owner, saved.actor_subject_id,
            Number(saved.target_user_id), saved.target_subject_id, Number(saved.channel_user_id), saved.scope, saved.outcome, saved.notice_state],
        [2, 'global_mod', false, SUBJECT(102), 4, SUBJECT(204), 2, 'site_wide_chat', 'created', 'sent']);
        assert.ok(saved.created_at && saved.notice_at);
        assert.deepEqual(history, [4]);
        assert.deepEqual(Object.keys(noticeCalls[0]).sort(),
            ['category', 'message', 'service', 'silent', 'subject', 'title', 'type', 'url'].sort());
        assert.equal(noticeCalls[0].subject, SUBJECT(204));
        assert.equal(noticeCalls[0].silent, true);
        assert.equal(noticeCalls[0].service, 'live');
        assert.equal(JSON.stringify(noticeCalls[0]).includes(sample), false);
        await Promise.all([audit.notifyClone(botId), audit.notifyClone(botId)]);
        assert.equal(noticeCalls.length, 1, 'the submitted clone does not notify twice');

        assert.equal((await call('/clone-audit')).status, 401);
        assert.equal((await call('/clone-audit', 2)).status, 403);
        assert.equal((await call('/clone-audit', 7)).status, 403);
        assert.equal((await call('/clone-audit', 4)).status, 403);
        const list = await call('/clone-audit?limit=1', 1);
        assert.equal(list.status, 200);
        assert.equal(list.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(list.body.items, [saved]);
        assert.equal(JSON.stringify(list.body).includes(sample), false);
        assert.equal((await call('/clone-audit?before=no', 1)).status, 400);
        assert.deepEqual((await call('/clone-audit?before=' + botId, 1)).body.items, []);
        await db.deleteChannelAiBot(botId);
        assert.ok(await row(botId), 'deleting the bot keeps the audit');

        // Unlinked, multiple links, or a canonical subject shared by two local IDs: never address a notice.
        for (const targetId of [5, 6, 8]) {
            const r = await call('/clone', 2, { kind: 'user', ref: targetId });
            assert.equal(r.status, 201);
            const changed = await row(r.body.bot.id);
            assert.equal(Number(changed.target_user_id), targetId);
            assert.equal(changed.target_subject_id, null);
            assert.equal(changed.notice_state, 'unresolved');
        }
        assert.equal(noticeCalls.length, 1);

        // Existing self and local-channel policy remains; staff relay is confined to the verified channel.
        const beforeLocal = await count('ai_clone_staff_audit');
        assert.equal((await call('/clone', 2, { kind: 'user', ref: 2 })).status, 201);
        assert.equal((await call('/clone', 3, { kind: 'user', ref: 4 })).status, 201);
        assert.equal((await call('/clone', 2, { kind: 'relay', ref: 'twitch:relayfixture' })).status, 201);
        assert.equal(await count('ai_clone_staff_audit'), beforeLocal);
        assert.deepEqual(local.map(([id, filters]) => [Number(id), filters.userId || filters.relay.rawUsername]),
            [[3, 4], [2, 'relayfixture']]);
        assert.deepEqual(history, [4, 5, 6, 8, 2], 'self and privileged native reads, no ordinary wide history');

        // An audit write failure rolls back the actual roster insert and dispatches no notice.
        const beforeBots = await count('channel_ai_bots');
        const run = db.run;
        db.run = async (sql, params) => {
            if (sql.startsWith('INSERT INTO ai_clone_staff_audit')) throw new Error('synthetic audit failure');
            return run(sql, params);
        };
        try {
            assert.equal((await call('/clone', 2, { kind: 'user', ref: 4 })).status, 500);
            assert.equal(await count('channel_ai_bots'), beforeBots);
            assert.equal(await count('ai_clone_staff_audit'), beforeLocal);
            assert.equal(noticeCalls.length, 1);
        } finally { db.run = run; }

        // A lost acknowledgement never retries. Category choices are honored and reported distinctly.
        for (const disposition of ['unknown', 'skipped']) {
            networkOutcome = disposition;
            const r = await call('/clone', 2, { kind: 'user', ref: 4 });
            assert.equal(r.status, 201, 'an audited bot does not pretend not to exist after a notice failure');
            assert.equal((await row(r.body.bot.id)).notice_state, disposition);
            const sentBefore = noticeCalls.length;
            await audit.notifyClone(r.body.bot.id);
            assert.equal(noticeCalls.length, sentBefore);
        }

        const pending = await makePending(4, 1);
        let delivered = 0;
        const send = async subject => { assert.equal(subject, SUBJECT(204)); delivered++; return 'sent'; };
        await Promise.all([audit.notifyClone(pending.id, { send }), audit.notifyClone(pending.id, { send })]);
        assert.equal(delivered, 1, 'concurrent delivery attempts acquire one durable claim');
        const rebind = await makePending(4, 2);
        await db.run("UPDATE linked_accounts SET subject_id = ? WHERE user_id = 4 AND service = 'network'", [SUBJECT(205)]);
        await audit.notifyClone(rebind.id, { send });
        assert.equal((await row(rebind.id)).notice_state, 'unresolved');
        assert.equal(delivered, 1, 'do not send to the old account or its replacement');

        // A token lookup that finishes after the overall deadline can never start a late request.
        let release;
        const token = new Promise(resolve => { release = resolve; });
        const result = await audit.sendNotice(SUBJECT(204), {
            auth: { configured: () => true, headersFor: () => token },
            fetchImpl: () => { delivered++; }, timeoutMs: 5,
        });
        assert.equal(result, 'not_sent');
        release({ Authorization: 'Bearer test-only' });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(delivered, 1);
        console.log('staff AI clone: transactional audit, owner-only reads, canonical notice, dedupe, and fail-safe relay passed');
    } finally {
        global.fetch = realFetch;
        await new Promise(resolve => server.close(resolve));
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
