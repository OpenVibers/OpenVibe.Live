'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const chat = require('../server/chat/chat-reads');
const insights = require('../server/chat/insight-client');
const budget = require('../server/ai/viewers/budget');
const engine = require('../server/ai/viewers/index');
const origin = new URL(require('../server/config').baseUrl).origin;

const SUBJECT = n => 'usr_' + String(n).padStart(26, '0');
const sample = 'synthetic chat sample not for the audit or notice';
const noticeCalls = [];
const history = [], local = [], relayed = [];
const realFetch = global.fetch;

auth.requireAuth = (req, res, next) => {
    db.getUserById(Number(req.get('x-test-user') || 0)).then(async u => {
        if (!u) return res.status(401).json({ error: 'Authentication required' });
        const link = await db.getChannelIdentity(u.id);
        req.user = { ...u, subject_id: req.get('x-test-subject') || link?.subject_id };
        req.authSource = req.get('x-test-apitoken') ? 'api_token' : 'network';
        return next();
    }).catch(next);
};
global.fetch = async url => {
    noticeCalls.push(String(url));
    throw new Error('No network call is authorized in this fixture');
};
chat.userHistory = async (id) => { history.push(id); return { messages: [{ message: sample }] }; };
chat.relayHistory = async (platform, name) => { relayed.push(['history', platform, name]); return { messages: [{ message: sample }] }; };
insights.getUser = async () => ({ overview: sample });
insights.getRelay = async (platform, name) => { relayed.push(['insight', platform, name]); return { overview: sample }; };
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
    const call = async (path, user, payload, extraHeaders = {}) => {
        const res = await realFetch(base + path, {
            method: payload ? 'POST' : 'GET',
            headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}), ...extraHeaders },
            ...(payload ? { body: JSON.stringify(payload) } : {}),
        });
        return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
    };
    try {
        // A staff cross-channel clone uses normal history and commits one audit with one private native notice.
        const created = await call('/clone', 2, { kind: 'user', ref: 4 });
        assert.equal(created.status, 201, JSON.stringify(created.body));
        const botId = created.body.bot.id;
        const saved = await row(botId);
        assert.deepEqual([Number(saved.actor_user_id), saved.actor_role, saved.actor_is_owner, saved.actor_subject_id,
            saved.target_kind, Number(saved.target_user_id), saved.target_subject_id, Number(saved.channel_user_id), saved.scope, saved.outcome, saved.notice_state],
        [2, 'global_mod', false, SUBJECT(102), 'user', 4, SUBJECT(204), 2, 'site_wide_chat', 'created', 'available']);
        assert.ok(saved.created_at);
        assert.deepEqual(history, [4]);
        assert.deepEqual(noticeCalls, [], 'a resolved recipient must not reach the general Network push endpoint');

        assert.equal((await call('/clone-audit')).status, 401);
        assert.equal((await call('/clone-audit', 2)).status, 403);
        assert.equal((await call('/clone-audit', 7)).status, 403);
        assert.equal((await call('/clone-audit', 4)).status, 403);
        const list = await call('/clone-audit?limit=1', 1);
        assert.equal(list.status, 200);
        assert.equal(list.headers.get('cache-control'), 'private, no-store');
        const { notice_id: noticeId, ...auditFields } = saved;
        assert.deepEqual(list.body.items, [auditFields]);
        assert.equal(JSON.stringify(list.body).includes(sample), false);
        const self = { 'X-OV-Expected-Account': '4' };
        assert.equal((await call('/clone-notice', null, undefined, self)).status, 401, 'guests have no notice');
        assert.equal((await call('/clone-notice', 4, undefined, { ...self, 'x-test-apitoken': '1' })).status, 403, 'an API token is not a session');
        assert.equal((await call('/clone-notice', 4, undefined, { ...self, Authorization: 'Bearer fixture' })).status, 403, 'no bearer route or token exposure');
        assert.equal((await call('/clone-notice', 4, undefined, { ...self, 'Sec-Fetch-Site': 'same-site' })).status, 403);
        assert.equal((await call('/clone-notice', 5, undefined, self)).status, 403, 'an expected account never gives another account access');
        assert.deepEqual((await call('/clone-notice', 5, undefined, { 'X-OV-Expected-Account': '5' })).body, { notice: null });
        const own = await call('/clone-notice', 4, undefined, self);
        assert.equal(own.status, 200);
        assert.equal(own.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(own.body, { notice: { id: noticeId } }, 'recipient never gets the reporter, VOD/bot IDs, or audit details');
        assert.equal((await call('/clone-notice/dismiss', 4, { id: noticeId }, self)).status, 403, 'dismissal must originate at Live');
        assert.equal((await call('/clone-notice/dismiss', 5, { id: noticeId }, { Origin: origin, 'X-OV-Expected-Account': '5' })).status, 204);
        assert.equal((await row(botId)).notice_state, 'available', 'another account cannot dismiss the notice');
        assert.equal((await call('/clone-notice/dismiss', 4, { id: noticeId }, { Origin: origin, ...self })).status, 204);
        assert.deepEqual((await call('/clone-notice', 4, undefined, self)).body, { notice: null }, 'dismissal is durable');
        assert.equal((await row(botId)).notice_state, 'dismissed');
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
        assert.equal(noticeCalls.length, 0);

        // Keep staff-wide relay reads, but do not claim a relay's opaque handle is an immutable recipient.
        const relay = await call('/clone', 2, { kind: 'relay', ref: 'twitch:relayfixture' });
        assert.equal(relay.status, 201);
        assert.deepEqual(relayed, [['insight', 'twitch', 'relayfixture'], ['history', 'twitch', 'relayfixture']]);
        const relayAudit = await row(relay.body.bot.id);
        assert.deepEqual([relayAudit.target_kind, relayAudit.target_user_id, relayAudit.target_subject_id,
            relayAudit.notice_id, relayAudit.notice_state], ['relay', null, null, null, 'unresolved']);
        assert.equal(JSON.stringify(relayAudit).includes('relayfixture'), false);
        const beforeLocal = await count('ai_clone_staff_audit');
        assert.equal((await call('/clone', 2, { kind: 'user', ref: 2 })).status, 201);
        assert.equal((await call('/clone', 3, { kind: 'user', ref: 4 })).status, 201);
        assert.equal((await call('/clone', 3, { kind: 'relay', ref: 'twitch:relayfixture' })).status, 201);
        assert.equal(await count('ai_clone_staff_audit'), beforeLocal);
        assert.deepEqual(local.map(([id, filters]) => [Number(id), filters.userId || filters.relay.rawUsername]),
            [[3, 4], [3, 'relayfixture']]);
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
            assert.equal(noticeCalls.length, 0);
        } finally { db.run = run; }

        // Preserve the previous signed-in subject in the fixture after relinking: old and new are both refused.
        const second = await call('/clone', 2, { kind: 'user', ref: 4 });
        assert.equal(second.status, 201);
        assert.equal((await row(second.body.bot.id)).notice_state, 'available');
        const secondId = (await row(second.body.bot.id)).notice_id;
        await link(4, 410);
        assert.deepEqual((await call('/clone-notice', 4, undefined, { ...self, 'x-test-subject': SUBJECT(204) })).body, { notice: null }, 'ambiguous active binding fails closed');
        await db.run("DELETE FROM linked_accounts WHERE service = 'network' AND user_id = 4 AND service_user_id = '410'");
        await db.run("UPDATE linked_accounts SET subject_id = ? WHERE service = 'network' AND user_id = 4", [SUBJECT(205)]);
        assert.deepEqual((await call('/clone-notice', 4, undefined, self)).body, { notice: null }, 'a replacement subject cannot take over the old notice');
        assert.deepEqual((await call('/clone-notice', 4, undefined, { ...self, 'x-test-subject': SUBJECT(204) })).body, { notice: null }, 'the prior session cannot retrieve a notice after rebind');
        await call('/clone-notice/dismiss', 4, { id: secondId }, { ...self, Origin: origin });
        assert.equal((await row(second.body.bot.id)).notice_state, 'available', 'the new binding cannot dismiss the old notice');
        assert.deepEqual(noticeCalls, [], 'no external message and no Network bell request');
        console.log('staff AI clone: atomic audit, stable recipient-only Live view, dismiss, relay and no outbound delivery passed');
    } finally {
        global.fetch = realFetch;
        await new Promise(resolve => server.close(resolve));
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
