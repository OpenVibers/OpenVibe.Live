'use strict';
/**
 * Agent streams S6, Live's part (design 2026-11-06): the chat plays mode.
 *
 *   - the mode chatplays is refused unless a sandbox worker is registered and healthy: a request runs in a
 *     network-isolated worker, not in the owner's own Codes worker, Node or desk (409, and the owner page
 *     says the worker is still coming);
 *   - only OpenVibe's sandbox worker may register one: a Network service token holding
 *     live.agent_sandbox.register, naming the person it works for. The owner's session, a desk ticket and a
 *     token without the capability are refused (403);
 *   - a worker that does not report the isolation Live requires (no host network, no credentials, no
 *     profile, egress through the proxy) is not registered at all;
 *   - health comes only from the worker's own check-ins: a check-in within the last minute. A worker that
 *     falls silent is not there, and the mode is refused again;
 *   - the time box, the cap and the queue's top three are the owner's own, and a play request is never
 *     dispatched from here.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const { AsyncLocalStorage } = require('node:async_hooks');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = (...a) => process.stderr.write(a.join(' ') + '\n');

const SID = { ann: 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1' };
const ISOLATION = { host_network: false, credentials: false, profile: false, egress_proxy: true, workspace: 'ephemeral' };
const ASSETS = { 'worker-image': 'a'.repeat(64), 'guard-proxy': 'b'.repeat(64) };
const ASSETS2 = { 'worker-image': 'c'.repeat(64), 'guard-proxy': 'b'.repeat(64) };
let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE
         VALUES (1, 'ann', 'ann', 'ann@x', 'x', 'streamer', 0) ON CONFLICT (id) DO NOTHING`).run();
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (1, 'network', '101', ?) ON CONFLICT DO NOTHING").run(SID.ann);
    await raw.prepare("INSERT INTO subject_projection (subject_id, revision, username, role) VALUES (?, 1, 'ann', 'streamer') ON CONFLICT DO NOTHING").run(SID.ann);

    // The capability is the one the pinned Contracts release names, and the old hyphen spelling is not a grant.
    const contracts = require('openvibe-contracts');
    const cap = contracts.capabilities.get('live.agent_sandbox.register');
    assert.ok(cap, 'the pinned contracts know live.agent_sandbox.register');
    assert.strictEqual(cap.owner, 'live');
    assert.ok(cap.implementedBy.includes('POST /api/streams/agent/:id/plays/worker'), 'the capability names the registration route');
    // The Network is not here: a service token is verified by this stand-in. The worker's token holds the
    // sandbox capability; the other one does not.
    const sdkAuth = require('openvibe-sdk/auth');
    sdkAuth.verifyServiceToken = async (token) => {
        if (token === 'tok-worker') return { ok: true, claims: { sub: 'svc:sandbox', cap: ['live.agent_sandbox.register'] } };
        if (token === 'tok-other') return { ok: true, claims: { sub: 'svc:other', cap: ['live.agent_stream.publish'] } };
        if (token === 'tok-person') return { ok: true, claims: { sub: SID.ann, cap: ['live.agent_sandbox.register'] } };
        return { ok: false, code: 'token.invalid' };
    };
    const auth = require('../server/agent-streams/auth');
    assert.strictEqual(auth.holdsSandboxCapability({ cap: ['live.agent_sandbox.register'] }), true);
    assert.strictEqual(auth.holdsSandboxCapability({ cap: ['live.agent-sandbox.register'] }), false, 'the design spelling carries no grant');

    const config = require('../server/config');
    config.baseUrl = 'https://openvibe.live';
    const service = require('../server/agent-streams/service');
    const sandbox = require('../server/agent-streams/sandbox');
    const chat = require('../server/chat/chat-client');
    chat.available = () => true;
    const chatCalls = [];
    chat.agentRoom = async (body) => { chatCalls.push(body); return { room: 'agent:' + body.agent_stream_id }; };
    const moderation = require('../server/chat/moderation-client');
    moderation.getChannelModeration = async () => ({ settings: {}, moderator_ids: [] });

    // The DB is shared across local runs: clear any worker a previous run left behind (fresh within the
    // minute, it would otherwise make the "refused without a worker" checks below pass vacuously).
    await raw.prepare('DELETE FROM agent_sandbox_worker_checkins WHERE subject = ?').run(SID.ann);
    await raw.prepare('DELETE FROM agent_sandbox_workers WHERE subject = ?').run(SID.ann);

    const ann = await db.getUserById(1);
    const stream = await service.create({
        user: ann,
        title: 'Chat plays',
        task: { source: 'codes', ref: 'tsk_1', title: 'Work the queue', url: 'https://openvibe.codes/tasks/1' },
        visibility: 'public', copilotReady: true,
    });

    const issueTicket = async () => (await require('../server/agent-streams/tickets').issuePublish(stream.managed_stream_id)).ticket;
    const phase = new AsyncLocalStorage();
    const app = express();
    app.use((req, res, next) => phase.run(req.get('x-test-phase'), next));
    app.use(express.json());
    app.use((req, res, next) => { req.user = { 1: ann }[req.get('x-test-user')] || null; next(); });
    app.use('/api/streams/agent', require('../server/agent-streams/routes'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, url, { as = 0, body, token, subject, stage } = {}) => {
        const headers = { 'Content-Type': 'application/json', 'x-test-user': String(as) };
        if (token) headers.authorization = `Bearer ${token}`;
        if (subject) headers['x-ov-subject'] = subject;
        if (stage) headers['x-test-phase'] = stage;
        const res = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        let data = {}; try { data = text ? JSON.parse(text) : {}; } catch { data = { text }; }
        return { status: res.status, data };
    };
    // The owner's own session asks: the mode is the owner's to choose.
    const voice = (body) => call('PUT', `/api/streams/agent/${stream.public_id}/voice`, { as: 1, body });
    const checkIn = (opts = {}) => call('POST', `/api/streams/agent/${stream.public_id}/plays/worker`, {
        token: 'tok-worker', subject: SID.ann, body: { isolation: ISOLATION, assets: ASSETS }, ...opts,
    });

    quiet('agent streams S6: the chat plays mode');

    await check('the mode is refused without a sandbox worker', async () => {
        const r = await voice({ mode: 'chatplays' });
        assert.strictEqual(r.status, 409, JSON.stringify(r.data));
        assert.strictEqual(r.data.code, 'chatplays_needs_sandbox_worker');
        assert.match(String(r.data.error || ''), /sandbox worker/i, 'the reason says what is missing');
    });

    await check('Go is refused without a sandbox worker too', async () => {
        const r = await call('PUT', `/api/streams/agent/${stream.public_id}/plays`, { as: 1, body: { time_box_minutes: 10, cap_cents: 500, go: true } });
        assert.strictEqual(r.status, 409, JSON.stringify(r.data));
        assert.strictEqual(r.data.code, 'chatplays_needs_sandbox_worker');
    });

    await check('the owner page is told the worker is still coming', async () => {
        const r = await call('GET', `/api/streams/agent/${stream.public_id}/plays/worker`, { as: 1 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.data));
        assert.strictEqual(r.data.worker.ready, false);
        assert.match(String(r.data.worker.reason || ''), /coming soon/i);
    });

    await check("the owner's own session may not register a worker", async () => {
        const r = await call('POST', `/api/streams/agent/${stream.public_id}/plays/worker`, { as: 1, body: { isolation: ISOLATION } });
        assert.strictEqual(r.status, 403, JSON.stringify(r.data));
        assert.strictEqual(r.data.code, 'sandbox_worker.not_the_worker');
    });

    await check('a desk ticket may not register a worker', async () => {
        const r = await call('POST', `/api/streams/agent/${stream.public_id}/plays/worker`, { token: 'wpt_a_desk_ticket', subject: SID.ann, body: { isolation: ISOLATION } });
        assert.strictEqual(r.status, 403, JSON.stringify(r.data));
        assert.strictEqual(r.data.code, 'sandbox_worker.not_the_worker');
    });

    await check('a token without the capability may not register a worker', async () => {
        const r = await call('POST', `/api/streams/agent/${stream.public_id}/plays/worker`, { token: 'tok-other', subject: SID.ann, body: { isolation: ISOLATION } });
        assert.strictEqual(r.status, 403, JSON.stringify(r.data));
        assert.strictEqual(r.data.code, 'capability.denied');
    });

    await check('a person token may not register a worker', async () => {
        const r = await call('POST', `/api/streams/agent/${stream.public_id}/plays/worker`, { token: 'tok-person', subject: SID.ann, body: { isolation: ISOLATION } });
        assert.strictEqual(r.status, 403, JSON.stringify(r.data));
        assert.strictEqual(r.data.code, 'sandbox_worker.not_the_worker');
    });

    await check('a worker that does not say it is isolated is not registered', async () => {
        const r = await checkIn({ body: { isolation: { host_network: true, credentials: false, profile: false, egress_proxy: false, workspace: 'shared' } } });
        assert.strictEqual(r.status, 422, JSON.stringify(r.data));
        assert.strictEqual(r.data.code, 'sandbox_worker_not_isolated');
        const state = await call('GET', `/api/streams/agent/${stream.public_id}/plays/worker`, { as: 1 });
        assert.strictEqual(state.data.worker.ready, false, 'it is not registered at all');
    });

    await check('the worker registers and the mode becomes available', async () => {
        const in1 = await checkIn();
        assert.strictEqual(in1.status, 200, JSON.stringify(in1.data));
        assert.strictEqual(in1.data.worker.ready, true);
        const cap = await call('PUT', `/api/streams/agent/${stream.public_id}/plays`, { as: 1, body: { time_box_minutes: 10, cap_cents: 500 } });
        assert.strictEqual(cap.status, 200, JSON.stringify(cap.data));
        const mode = await voice({ mode: 'chatplays' });
        assert.strictEqual(mode.status, 200, JSON.stringify(mode.data));
        assert.strictEqual(mode.data.voice.mode, 'chatplays');
    });

    await check('a check-in without asset digests registers (the shipped worker reports none); malformed digests refuse', async () => {
        const r = await checkIn({ body: { isolation: ISOLATION } });
        assert.strictEqual(r.status, 200, JSON.stringify(r.data));
        assert.strictEqual(r.data.worker.ready, true, 'the shipped digest-less worker registers and gates ready');
        assert.strictEqual(r.data.worker.assets, null, 'and honestly reports no digests');
        const bad = await checkIn({ body: { isolation: ISOLATION, assets: { 'worker-image': 'not-a-sha256' } } });
        assert.strictEqual(bad.status, 422, JSON.stringify(bad.data));
        assert.strictEqual(bad.data.code, 'sandbox_worker_assets_invalid');
        const state = await call('GET', `/api/streams/agent/${stream.public_id}/plays/worker`, { as: 1 });
        assert.strictEqual(state.data.worker.ready, true, 'the last good (digest-less) check-in still stands');
        assert.strictEqual(state.data.worker.assets, null);
    });

    await check('the authorization record binds the principal, the isolation and the exact asset bytes', async () => {
        const again = await checkIn();
        assert.strictEqual(again.status, 200, JSON.stringify(again.data));
        const state = await call('GET', `/api/streams/agent/${stream.public_id}/plays/worker`, { as: 1 });
        assert.strictEqual(state.data.worker.principal, 'svc:sandbox', 'the attesting principal is named');
        assert.deepStrictEqual(state.data.worker.assets, ASSETS, 'the digests are the exact bytes');
        const record = await sandbox.latestCheckIn(SID.ann);
        assert.ok(record, 'a record exists');
        assert.strictEqual(record.principal, 'svc:sandbox');
        assert.deepStrictEqual(typeof record.assets === 'string' ? JSON.parse(record.assets) : record.assets, ASSETS);
        assert.deepStrictEqual(typeof record.isolation === 'string' ? JSON.parse(record.isolation) : record.isolation, ISOLATION);
        const registry = await raw.prepare('SELECT * FROM agent_sandbox_workers WHERE subject = ?').get(SID.ann);
        assert.strictEqual(record.worker_id, registry.id, 'the record binds the registry worker');
        assert.strictEqual(Number(record.checked_at), Number(registry.last_seen_at), 'the record is the latest registry touch');
    });

    await check('changed assets are recorded with what they replaced, shown to the owner, and the gate re-attests', async () => {
        const r = await checkIn({ body: { isolation: ISOLATION, assets: ASSETS2 } });
        assert.strictEqual(r.status, 200, JSON.stringify(r.data));
        const state = await call('GET', `/api/streams/agent/${stream.public_id}/plays/worker`, { as: 1 });
        assert.strictEqual(state.data.worker.ready, true, 'isolation was re-attested with the new bytes');
        assert.strictEqual(state.data.worker.assets_changed, true);
        assert.ok(state.data.worker.assets_changed_at, 'when it changed is shown');
        assert.deepStrictEqual(state.data.worker.assets, ASSETS2);
        assert.deepStrictEqual(state.data.worker.previous_assets, ASSETS, 'what it replaced is kept');
        const record = await sandbox.latestCheckIn(SID.ann);
        assert.strictEqual(Number(record.assets_changed), 1);
        assert.deepStrictEqual(typeof record.previous_assets === 'string' ? JSON.parse(record.previous_assets) : record.previous_assets, ASSETS);
    });

    await check('a registry row with no matching authorization record is not a worker the gate accepts', async () => {
        await raw.prepare('DELETE FROM agent_sandbox_worker_checkins WHERE subject = ?').run(SID.ann);
        const state = await call('GET', `/api/streams/agent/${stream.public_id}/plays/worker`, { as: 1 });
        assert.strictEqual(state.data.worker.ready, false);
        assert.strictEqual(state.data.worker.code, 'sandbox_worker_unrecorded');
        const mode = await voice({ mode: 'chatplays' });
        assert.strictEqual(mode.status, 409, JSON.stringify(mode.data));
        assert.strictEqual(mode.data.code, 'chatplays_needs_sandbox_worker');
        const back = await checkIn();
        assert.strictEqual(back.status, 200, JSON.stringify(back.data));
        assert.strictEqual(back.data.worker.ready, true, 'a fresh recorded check-in restores the worker');
    });

    await check('a worker that fell silent is not there', async () => {
        await raw.prepare('UPDATE agent_sandbox_workers SET last_seen_at = ? WHERE subject = ?').run(Date.now() - 61 * 1000, SID.ann);
        const r = await voice({ mode: 'chatplays' });
        assert.strictEqual(r.status, 409, JSON.stringify(r.data));
        assert.strictEqual(r.data.code, 'chatplays_needs_sandbox_worker');
        // And it comes back when the worker checks in again.
        const in1 = await checkIn();
        assert.strictEqual(in1.status, 200, JSON.stringify(in1.data));
        assert.strictEqual(in1.data.worker.ready, true);
    });

    await check('the registry binds the exact check-in, not a timestamp tie; readiness tells verified from legacy', async () => {
        const T = Date.now();
        const first = await sandbox.checkIn({ subject: SID.ann, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets: ASSETS, now: T });
        assert.strictEqual(first.ok, true, JSON.stringify(first));
        const second = await sandbox.checkIn({ subject: SID.ann, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets: ASSETS2, now: T });
        assert.strictEqual(second.ok, true, JSON.stringify(second));
        assert.notStrictEqual(second.record_id, first.record_id);
        const bound = await sandbox.workerFor(SID.ann, { now: T + 1000 });
        assert.strictEqual(bound.ok, true, JSON.stringify(bound));
        assert.strictEqual(bound.record.id, second.record_id, 'same-millisecond check-ins bind the last touch by id, not by clock');
        assert.strictEqual(bound.assets_verified, true);
        assert.strictEqual(bound.readiness, 'verified');
        const legacy = await sandbox.checkIn({ subject: SID.ann, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets: null, now: T + 2000 });
        assert.strictEqual(legacy.ok, true, JSON.stringify(legacy));
        const asLegacy = await sandbox.workerFor(SID.ann, { now: T + 3000 });
        assert.strictEqual(asLegacy.ok, true, 'a digest-less bound record still gates ready (the shipped worker)');
        assert.strictEqual(asLegacy.assets_verified, false);
        assert.strictEqual(asLegacy.readiness, 'legacy');
        const back = await checkIn();
        assert.strictEqual(back.status, 200, JSON.stringify(back.data));
        const state = await call('GET', `/api/streams/agent/${stream.public_id}/plays/worker`, { as: 1 });
        assert.strictEqual(state.data.worker.readiness, 'verified', 'the owner page is told the digests were verified');
        assert.strictEqual(state.data.worker.assets_verified, true);
    });

    await check('check-in history is pruned past thirty days, never the bound record', async () => {
        const now = Date.now();
        const registry = await raw.prepare('SELECT * FROM agent_sandbox_workers WHERE subject = ?').get(SID.ann);
        const old = 'sbwc_oldretention1';
        const kept = 'sbwc_keptretention1';
        for (const [id, at] of [[old, now - 31 * 24 * 3600 * 1000], [kept, now - 29 * 24 * 3600 * 1000]]) {
            await raw.prepare(`INSERT INTO agent_sandbox_worker_checkins
                (id, worker_id, subject, service, principal, isolation, assets, assets_changed, previous_assets, checked_at)
                VALUES (?, ?, ?, 'svc', 'svc:sandbox', ?, ?, false, NULL, ?)`)
                .run(id, registry.id, SID.ann, JSON.stringify(ISOLATION), JSON.stringify(ASSETS), at);
        }
        const r = await sandbox.checkIn({ subject: SID.ann, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets: ASSETS, now });
        assert.strictEqual(r.ok, true, JSON.stringify(r));
        assert.strictEqual(await raw.prepare('SELECT id FROM agent_sandbox_worker_checkins WHERE id = ?').get(old), undefined, 'a 31-day-old record is pruned');
        assert.ok(await raw.prepare('SELECT id FROM agent_sandbox_worker_checkins WHERE id = ?').get(kept), 'a 29-day-old record stays');
        assert.ok(await raw.prepare('SELECT id FROM agent_sandbox_worker_checkins WHERE id = ?').get(r.record_id), 'the bound record is never pruned');
    });

    await check('a subject erased mid-flight recreates nothing', async () => {
        const gone = 'usr_01GONE000000000000000000';
        await raw.prepare("INSERT INTO subject_projection (subject_id, revision, username, role) VALUES (?, 1, 'gone', 'streamer') ON CONFLICT DO NOTHING").run(gone);
        const live = await sandbox.checkIn({ subject: gone, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets: ASSETS, now: Date.now() });
        assert.strictEqual(live.ok, true, JSON.stringify(live));
        await raw.prepare('DELETE FROM subject_projection WHERE subject_id = ?').run(gone);
        const back = await sandbox.checkIn({ subject: gone, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets: ASSETS, now: Date.now() + 1000 });
        assert.strictEqual(back.ok, false, JSON.stringify(back));
        assert.strictEqual(back.code, 'sandbox_worker_subject_gone');
        const count = await raw.prepare('SELECT COUNT(*) AS n FROM agent_sandbox_worker_checkins WHERE subject = ?').get(gone);
        assert.strictEqual(Number(count.n), 1, 'the erased subject wrote no new authorization record');
        await raw.prepare('DELETE FROM agent_sandbox_workers WHERE subject = ?').run(gone);
        await raw.prepare('DELETE FROM agent_sandbox_worker_checkins WHERE subject = ?').run(gone);
    });

    await check('only an omitted or null assets report is legacy: other falsy values and non-string digests refuse', async () => {
        const before = await raw.prepare('SELECT last_checkin_id FROM agent_sandbox_workers WHERE subject = ?').get(SID.ann);
        for (const assets of [false, 0, '', [], {}]) {
            const r = await checkIn({ body: { isolation: ISOLATION, assets } });
            assert.strictEqual(r.status, 422, JSON.stringify(assets) + ' -> ' + JSON.stringify(r.data));
            assert.strictEqual(r.data.code, 'sandbox_worker_assets_invalid', JSON.stringify(assets));
        }
        for (const digest of [['a'.repeat(64)], { hex: 'a'.repeat(64) }, 1]) {
            const r = await checkIn({ body: { isolation: ISOLATION, assets: { 'worker-image': digest } } });
            assert.strictEqual(r.status, 422, JSON.stringify(digest) + ' -> ' + JSON.stringify(r.data));
            assert.strictEqual(r.data.code, 'sandbox_worker_assets_invalid');
        }
        assert.strictEqual(sandbox.cleanAssets({ 'worker-image': ['a'.repeat(64)] }), null, 'an array is not a digest');
        const after = await raw.prepare('SELECT last_checkin_id FROM agent_sandbox_workers WHERE subject = ?').get(SID.ann);
        assert.strictEqual(after.last_checkin_id, before.last_checkin_id, 'a refused report binds nothing');
        for (const body of [{ isolation: ISOLATION }, { isolation: ISOLATION, assets: null }]) {
            const r = await checkIn({ body });
            assert.strictEqual(r.status, 200, JSON.stringify(r.data));
            assert.strictEqual(r.data.worker.readiness, 'legacy', 'omitted or null assets are the digest-less worker');
        }
    });

    await check('asset-change history follows the previously bound check-in in commit order, not the clock', async () => {
        const T = Date.now();
        const go = (assets, now) => sandbox.checkIn({ subject: SID.ann, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets, now });
        // Same millisecond: A then B then B again. The repeat changed nothing.
        const a = await go(ASSETS, T);
        const b = await go(ASSETS2, T);
        assert.strictEqual(b.assets_changed, true, 'A -> B is a change');
        for (let i = 0; i < 6; i++) {
            const again = await go(ASSETS2, T);
            assert.strictEqual(again.assets_changed, false, 'B -> B in the same millisecond is no change (round ' + i + ')');
        }
        // Out of order: a heartbeat stamped earlier commits after a later one. History follows the commit.
        const late = await go(ASSETS, T + 5000);
        assert.strictEqual(late.assets_changed, true, 'B -> A');
        const early = await go(ASSETS2, T + 1000);
        assert.strictEqual(early.assets_changed, true, 'A -> B, though stamped before the last');
        const next = await go(ASSETS2, T + 6000);
        assert.strictEqual(next.assets_changed, false, 'B -> B: the previous is the last commit, not the newest stamp');
        const latest = await sandbox.latestCheckIn(SID.ann);
        assert.strictEqual(latest.id, next.record_id, 'the latest record is the last committed');
        const state = await sandbox.state(SID.ann, { now: T + 6500 });
        assert.deepStrictEqual(state.previous_assets, ASSETS, 'the last change shown is the last committed change (A -> B)');
        assert.strictEqual(state.assets_changed_at, T + 1000);
        assert.ok(a.ok);
        const back = await checkIn();
        assert.strictEqual(back.status, 200, JSON.stringify(back.data));
    });

    await check('a check-in in flight during erasure leaves nothing behind (fenced with the deletion)', async () => {
        const accountData = require('../server/auth/account-data');
        const { ids } = require('openvibe-contracts');
        const gone = ids.newId('user');
        await raw.prepare("INSERT INTO subject_projection (subject_id, revision, username, role) VALUES (?, 1, 'fenced', 'streamer') ON CONFLICT DO NOTHING").run(gone);
        const first = await sandbox.checkIn({ subject: gone, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets: ASSETS });
        assert.strictEqual(first.ok, true, JSON.stringify(first));
        // A heartbeat arrives while the deletion runs: at the moment the person's projection row goes.
        // Where no transaction holds the connection it runs to completion right there; where the
        // deletion holds one, it starts and has to wait its turn.
        const prepare = raw.prepare;
        let inflight = null;
        raw.prepare = function (text) {
            const st = prepare.call(this, text);
            if (!inflight && /DELETE FROM subject_projection/.test(text)) {
                const run = st.run.bind(st);
                st.run = async (...args) => {
                    const beat = () => db.getDb().detached(() => sandbox.checkIn({ subject: gone, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets: ASSETS2 }));
                    if (db.getDb().inTransaction()) inflight = beat();
                    else { inflight = beat(); await inflight; }
                    return run(...args);
                };
            }
            return st;
        };
        let out;
        try {
            out = await accountData.apply({ event_type: 'network.account.deleted', payload: {
                deletion_id: 'del_' + ids.ulid(), subject: gone, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString(),
            } }, { send: async () => ({ ok: true, status: 200 }) });
        } finally { raw.prepare = prepare; }
        assert.strictEqual(out, 'erased');
        assert.ok(inflight, 'the heartbeat ran during the deletion');
        const beat = await inflight;
        assert.strictEqual(beat.ok, false, 'the heartbeat finds the subject gone: ' + JSON.stringify(beat));
        const left = await raw.prepare('SELECT (SELECT COUNT(*) FROM agent_sandbox_workers WHERE subject = ?) + (SELECT COUNT(*) FROM agent_sandbox_worker_checkins WHERE subject = ?) AS n').get(gone, gone);
        assert.strictEqual(Number(left.n), 0, 'no registry row or authorization record outlives the erasure');
    });

    await check('inactive history expires on the clock, without another heartbeat', async () => {
        const idle = require('openvibe-contracts').ids.newId('user');
        const now = Date.now();
        const old = now - 31 * 24 * 3600 * 1000;
        await raw.prepare("INSERT INTO subject_projection (subject_id, revision, username, role) VALUES (?, 1, 'idle', 'streamer') ON CONFLICT DO NOTHING").run(idle);
        const r = await sandbox.checkIn({ subject: idle, service: 'svc', principal: 'svc:sandbox', isolation: ISOLATION, assets: ASSETS, now: old });
        assert.strictEqual(r.ok, true, JSON.stringify(r));
        assert.strictEqual((await checkIn()).status, 200);
        const fresh = await sandbox.latestCheckIn(SID.ann);
        const out = await sandbox.pruneHistory({ now });
        assert.ok(out.records >= 1 && out.workers >= 1, JSON.stringify(out));
        const left = await raw.prepare('SELECT (SELECT COUNT(*) FROM agent_sandbox_workers WHERE subject = ?) + (SELECT COUNT(*) FROM agent_sandbox_worker_checkins WHERE subject = ?) AS n').get(idle, idle);
        assert.strictEqual(Number(left.n), 0, 'the idle worker and its history are gone');
        assert.ok(await raw.prepare('SELECT id FROM agent_sandbox_worker_checkins WHERE id = ?').get(fresh.id), 'an active worker keeps its recent history');
        assert.strictEqual((await sandbox.workerFor(SID.ann)).ok, true, 'and stays ready');
        await raw.prepare('DELETE FROM subject_projection WHERE subject_id = ?').run(idle);
    });

    await check('the controls are the owner\'s own: the time box, the cap and Go', async () => {
        const plays = require('../server/agent-streams/plays');
        assert.strictEqual(plays.cleanTimeBox(1), 5);
        assert.strictEqual(plays.cleanTimeBox(90), 30);
        assert.strictEqual(plays.cleanCap(500), 500);
        assert.strictEqual(plays.cleanCap(-5), null);
        // The owner's session still may not arm the desk by itself: Go waits for the worker like the mode does.
        const go = await call('PUT', `/api/streams/agent/${stream.public_id}/plays`, { as: 1, body: { go: true } });
        assert.strictEqual(go.status, 200, JSON.stringify(go.data));
    });

    await check('the overlay gets the queue\'s top three and the current request', async () => {
        const plays = require('../server/agent-streams/plays');
        const row = { plays_queue: { requests: [
            { request_id: 'req_1', text: 'build a snake game', votes: 12, author: { handle: 'mira' } },
            { request_id: 'req_2', text: 'draw a house', votes: 7, author: { handle: 'bob' } },
            { request_id: 'req_3', text: 'make a quiz', votes: 3, author: { handle: 'ann' } },
            { request_id: 'req_4', text: 'make a meme', votes: 1, author: { handle: 'jo' } },
        ], current: { request_id: 'req_1', text: 'build a snake game', author: { handle: 'mira' } } } };
        const top = plays.queueTop(row, 3);
        assert.strictEqual(top.top.length, 3);
        assert.strictEqual(top.top[0].request_id, 'req_1');
        assert.strictEqual(top.top[0].votes, 12);
        assert.strictEqual(top.current.author, 'mira', 'the current request says who asked for it');
    });

    await check('the overlay reads the queue: the current request and the next three', async () => {
        await raw.prepare('UPDATE agent_streams SET plays_queue = ? WHERE managed_stream_id = ?').run(
            JSON.stringify({
                requests: [
                    { request_id: 'req_1', text: 'build a snake game', votes: 12, author: { handle: 'mira' } },
                    { request_id: 'req_2', text: 'draw a house', votes: 7, author: { handle: 'bob' } },
                    { request_id: 'req_3', text: 'make a quiz', votes: 3, author: { handle: 'ann' } },
                    { request_id: 'req_4', text: 'make a meme', votes: 1, author: { handle: 'jo' } },
                ],
                current: { request_id: 'req_1', text: 'build a snake game', author: { handle: 'mira' } },
            }), stream.managed_stream_id);
        const r = await call('GET', `/api/streams/agent/${stream.public_id}/plays/queue`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.data));
        assert.strictEqual(r.data.queue.top.length, 3, 'the overlay shows the queue\'s top three');
        assert.strictEqual(r.data.queue.top[0].request_id, 'req_1');
        assert.strictEqual(r.data.queue.top[0].votes, 12);
        assert.strictEqual(r.data.queue.current.author, 'mira', 'the current request says who asked for it');
    });

    await check('a play request is never dispatched from here', async () => {
        const before = chatCalls.length;
        const r = await call('POST', `/api/streams/agent/${stream.public_id}/plays/queue`, { body: { requests: [], current: null } });
        assert.ok(r.status === 200 || r.status === 401 || r.status === 403, 'the desk may report the queue: ' + r.status);
        assert.strictEqual(chatCalls.length, before, 'Live asks nobody to run anything');
    });

    const agent = '/api/streams/agent/' + stream.public_id;
    const press = (stage) => call('POST', agent + '/control', { as: 1, stage, body: { control: 'wipe' } });
    const state = (auth = {}, suffix = '') => call('GET', agent + '/state' + suffix, auth);
    const report = (token, body = {}, stage) => call('POST', agent + '/plays/queue', { token, stage, body: { requests: [], current: null, ...body } });
    const streamSQL = async (set, params = []) => raw.prepare(
        'UPDATE agent_streams SET ' + set + ' WHERE managed_stream_id = ?'
    ).run(...params, stream.managed_stream_id);
    const cleanWipe = () => streamSQL("mode = 'chatplays', state = 'live', plays_wipe_requested_at = NULL, "
        + "plays_wipe_receipt = NULL, plays_wipe_request_id = NULL, plays_wiped_at = NULL");
    const noReceipt = (out, receipt) => {
        assert.ok(!JSON.stringify(out).includes('wipe_receipt'), 'receipt field is not serialized');
        if (receipt) assert.ok(!JSON.stringify(out).includes(receipt), 'receipt value is not serialized');
    };

    await check('wipe is off by default: refused plainly, nothing queued or logged, and the owner page is told', async () => {
        delete process.env.AGENT_PLAYS_WIPE;
        await cleanWipe();
        const logged = async () => Number((await raw.prepare("SELECT COUNT(*) AS n FROM agent_stream_controls WHERE managed_stream_id = ? AND control = 'wipe'").get(stream.managed_stream_id)).n);
        const before = await logged();
        const r = await press();
        assert.strictEqual(r.status, 503, JSON.stringify(r.data));
        assert.strictEqual(r.data.code, 'wipe_unavailable');
        const row = await service.getByPublicId(stream.public_id);
        assert.strictEqual(row.plays_wipe_request_id, null);
        assert.strictEqual(row.plays_wipe_requested_at, null);
        assert.strictEqual(row.plays_wipe_receipt, null);
        assert.strictEqual(await logged(), before, 'no wipe is logged');
        const worker = await call('GET', agent + '/plays/worker', { as: 1 });
        assert.deepStrictEqual(worker.data.wipe, { available: false });
        process.env.AGENT_PLAYS_WIPE = '1';
        assert.deepStrictEqual((await call('GET', agent + '/plays/worker', { as: 1 })).data.wipe, { available: true });
    });

    await check('wipe: authorized acceptance, desk-only pending receipt, list/detail and both polls preserve the public ID', async () => {
        await cleanWipe();
        const token = await issueTicket();
        assert.strictEqual((await call('POST', agent + '/control', { body: { control: 'wipe' } })).status, 403);
        const before = await state({ token });
        assert.strictEqual(before.status, 200);
        assert.deepStrictEqual(before.data.plays, { wipe_requested_at: null, wipe_request_id: null, wipe_receipt: null, wiped_at: null });
        const r = await press();
        assert.strictEqual(r.status, 200, JSON.stringify(r.data));
        const id = r.data.wipe_request_id;
        assert.strictEqual(r.data.control.control, 'wipe');
        assert.strictEqual(r.data.control.stream, stream.public_id);
        assert.match(id, /^wrq_[0-9a-f]{12}$/);
        const d = await state({ token });
        const receipt = d.data.plays.wipe_receipt;
        assert.match(receipt, /^wrp_[0-9a-f]{18}$/);
        assert.strictEqual(d.data.plays.wipe_requested_at, r.data.control.at);
        assert.strictEqual(d.data.plays.wiped_at, null);
        for (const suffix of ['', '?after=0']) {
            const desk = await state({ token }, suffix);
            const owner = await state({ as: 1 }, suffix);
            assert.strictEqual(desk.status, 200);
            assert.strictEqual(owner.status, 200);
            assert.deepStrictEqual(desk.data.plays, d.data.plays);
            const { wipe_receipt, ...publicWipe } = desk.data.plays;
            assert.deepStrictEqual(owner.data.plays, publicWipe);
            noReceipt(owner.data, receipt);
        }
        assert.strictEqual((await state()).status, 401);
        noReceipt(r.data, receipt);
        const settings = await call('PUT', agent + '/plays', { as: 1, body: { time_box_minutes: 14 } });
        assert.strictEqual(settings.status, 200);
        assert.strictEqual(settings.data.plays.wipe_request_id, id);
        noReceipt(settings.data, receipt);
        const list = await call('GET', '/api/streams/agent/mine', { as: 1 });
        assert.strictEqual(list.status, 200, JSON.stringify(list.data));
        const item = list.data.streams.find((x) => x.id === stream.public_id);
        for (const itemView of [item, (await call('GET', agent)).data.stream, (await call('GET', agent, { as: 1 })).data.stream]) {
            assert.strictEqual(itemView.plays_wipe_request_id, id);
            assert.strictEqual(itemView.plays_wipe_requested_at, d.data.plays.wipe_requested_at);
            assert.strictEqual(itemView.plays_wiped_at, null);
            noReceipt(itemView, receipt);
        }
        const ordinary = await call('POST', agent + '/plays/queue', { as: 1, body: { requests: [{ request_id: 'ordinary', text: 'Move left' }] } });
        assert.strictEqual(ordinary.status, 200);
        assert.strictEqual(ordinary.data.plays.wipe_request_id, id);
        assert.strictEqual(ordinary.data.plays.queue.requests[0].request_id, 'ordinary');
        noReceipt(ordinary.data, receipt);
        const log = await call('GET', agent + '/controls', { as: 1 });
        assert.ok(log.data.controls.some((c) => c.control === 'wipe' && c.at === r.data.control.at));
        noReceipt(log.data, receipt);
    });

    await check('wipe: receipt-only and ID-bound desk reports complete once; stale, mismatched and legacy reports change neither wipe nor queue', async () => {
        await cleanWipe();
        const token = await issueTicket();
        const first = await press();
        const firstReceipt = (await state({ token })).data.plays.wipe_receipt;
        const second = await press();
        const pending = (await state({ token })).data.plays;
        const nextId = second.data.wipe_request_id;
        assert.notStrictEqual(first.data.wipe_request_id, nextId);
        assert.notStrictEqual(firstReceipt, pending.wipe_receipt);
        const q = { requests: [{ request_id: 'fresh', text: 'Move left' }] };
        await report(token, q);
        for (const b of [
            { wipe_receipt: firstReceipt, wipe_request_id: first.data.wipe_request_id },
            { wipe_receipt: pending.wipe_receipt, wipe_request_id: first.data.wipe_request_id },
            { wipe_confirmed_at: pending.wipe_requested_at },
        ]) {
            const refused = await report(token, b);
            assert.strictEqual(refused.status, 200, JSON.stringify(refused.data));
            assert.strictEqual(refused.data.plays.queue.requests[0].request_id, 'fresh');
            assert.strictEqual(refused.data.plays.wipe_request_id, nextId);
            assert.strictEqual(refused.data.plays.wiped_at, null);
            noReceipt(refused.data);
        }
        const complete = await report(token, { wipe_receipt: pending.wipe_receipt }); // existing desk compatibility
        assert.strictEqual(complete.status, 200, JSON.stringify(complete.data));
        assert.strictEqual(complete.data.plays.wipe_request_id, nextId);
        assert.strictEqual(complete.data.plays.wipe_requested_at, null);
        assert.ok(complete.data.plays.wiped_at);
        noReceipt(complete.data);
        const dup = await report(token, { ...q, wipe_receipt: pending.wipe_receipt, wipe_request_id: nextId });
        assert.strictEqual(dup.data.plays.wiped_at, complete.data.plays.wiped_at);
        assert.strictEqual(dup.data.plays.wipe_request_id, nextId);
        assert.deepStrictEqual(dup.data.plays.queue, complete.data.plays.queue);
        noReceipt(dup.data);
        const delayed = await state({ as: 1 }, '?after=0');
        assert.deepStrictEqual(delayed.data.plays, {
            wipe_requested_at: null, wipe_request_id: nextId, wiped_at: complete.data.plays.wiped_at
        });
        const third = await press();
        const next = (await state({ token }, '?after=0')).data.plays;
        assert.strictEqual(next.wiped_at, delayed.data.plays.wiped_at, 'prior completion is retained while a newer wipe is pending');
        assert.notStrictEqual(next.wipe_request_id, nextId);
        assert.ok(next.wipe_requested_at);
        const bound = await report(token, { wipe_receipt: next.wipe_receipt, wipe_request_id: third.data.wipe_request_id });
        assert.strictEqual(bound.data.plays.wipe_request_id, third.data.wipe_request_id);
        assert.strictEqual(bound.data.plays.wipe_requested_at, null);
        assert.strictEqual((await state({ token })).data.plays.wipe_receipt, null);
    });

    // Hold a request after its first write commits, then let a second press finish. On the old
    // update+reread path the hold is the SELECT boundary, on the guarded path it is the commit.
    await check('wipe: two overlapping successful presses return their own accepted IDs', async () => {
        await cleanWipe();
        const token = await issueTicket();
        const realGet = db.get;
        const realTx = db.tx;
        let reached, resume, held = false, first;
        const atBoundary = new Promise((resolve) => { reached = resolve; });
        const release = new Promise((resolve) => { resume = resolve; });
        const holdOnce = async () => {
            if (!held) { held = true; reached(); await release; }
        };
        db.get = async (sql, params) => {
            if (phase.getStore() === 'first-wipe' && /WHERE ms\.id = \?/.test(sql)) await holdOnce();
            return realGet(sql, params);
        };
        db.tx = async (...args) => {
            const out = await realTx(...args);
            if (phase.getStore() === 'first-wipe' && out?.plays_wipe_request_id) await holdOnce();
            return out;
        };
        try {
            first = press('first-wipe');
            await Promise.race([atBoundary, first.then(() => { throw Error('first press never reached the post-commit barrier'); })]);
            const firstPending = (await state({ token })).data.plays;
            const second = await press();
            const secondPending = (await state({ token })).data.plays;
            resume();
            const firstResponse = await first;
            assert.strictEqual(firstResponse.status, 200);
            assert.strictEqual(second.status, 200);
            assert.strictEqual(firstResponse.data.wipe_request_id, firstPending.wipe_request_id);
            assert.strictEqual(second.data.wipe_request_id, secondPending.wipe_request_id);
            assert.notStrictEqual(firstResponse.data.wipe_request_id, second.data.wipe_request_id);
        } finally {
            resume();
            db.get = realGet;
            db.tx = realTx;
            if (first) await first;
        }
    });

    // Each transition is written by the actual test database at the next statement boundary.
    // Keep this interleaving deterministic on both Pg stores without racing wall-clock timers.
    async function beforeWrite(stage, field, change, act) {
        const get = db.get;
        const run = db.run;
        let fired = false;
        const adjust = (exec) => async (sql, params) => {
            if (!fired && phase.getStore() === stage && sql.includes('UPDATE agent_streams') && sql.includes(field)) {
                fired = true;
                await change();
            }
            return exec(sql, params);
        };
        db.get = adjust(get);
        db.run = adjust(run);
        try {
            const out = await act();
            assert.ok(fired, 'reached the write boundary');
            return out;
        } finally { db.get = get; db.run = run; }
    }

    await check('wipe: write-time mode and state checks refuse ordinary crossings after the initial read', async () => {
        for (const [column, value] of [['mode', 'watch'], ['state', 'ended']]) {
            await cleanWipe();
            const refused = await beforeWrite('request-crossing', 'plays_wipe_requested_at =', () => streamSQL(column + ' = ?', [value]),
                () => press('request-crossing'));
            assert.strictEqual(refused.status, 409, JSON.stringify(refused.data));
            assert.strictEqual(refused.data.code, 'wipe_not_chatplays');
            assert.strictEqual((await state({ as: 1 })).data.plays.wipe_request_id, null);
        }
    });

    await check('wipe: a newer request or already-consumed request wins at the confirmation write', async () => {
        for (const kind of ['superseded', 'duplicate']) {
            await cleanWipe();
            const token = await issueTicket();
            const accepted = await press();
            const pending = (await state({ token })).data.plays;
            const q = { requests: [{ request_id: 'keep', text: 'Move right' }], current: null };
            await report(token, q);
            const replacement = 'wrq_ffeeaabbcc99';
            const recorded = new Date('2025-05-18T19:56:17Z');
            const outcome = await beforeWrite('confirm-crossing', 'plays_wiped_at =', async () => {
                if (kind === 'superseded') {
                    await streamSQL("plays_wipe_requested_at = now(), plays_wipe_request_id = ?, plays_wipe_receipt = ?, plays_queue = ?::jsonb",
                        [replacement, 'wrp_99887766aabbccddee', JSON.stringify(q)]);
                } else {
                    await streamSQL("plays_wipe_requested_at = NULL, plays_wipe_receipt = NULL, plays_wiped_at = ?, plays_queue = ?::jsonb",
                        [recorded, JSON.stringify(q)]);
                }
            }, () => report(token, { wipe_receipt: pending.wipe_receipt, wipe_request_id: accepted.data.wipe_request_id }, 'confirm-crossing'));
            assert.strictEqual(outcome.status, 200, JSON.stringify(outcome.data));
            assert.strictEqual(outcome.data.plays.queue.requests[0].request_id, 'keep');
            const current = (await state({ token })).data.plays;
            if (kind === 'superseded') {
                assert.strictEqual(current.wipe_request_id, replacement);
                assert.ok(current.wipe_requested_at);
                assert.strictEqual(current.wiped_at, null);
            } else {
                assert.strictEqual(current.wipe_request_id, accepted.data.wipe_request_id);
                assert.strictEqual(current.wipe_requested_at, null);
                assert.strictEqual(current.wiped_at, recorded.toISOString());
            }
        }
    });

    await check('wipe: audit failure rolls back acceptance; leaving chatplays cancels pending without erasing the last completion', async () => {
        await cleanWipe();
        const token = await issueTicket();
        const done = '2025-05-18T19:56:17.000Z';
        await streamSQL('plays_wiped_at = ?', [new Date(done)]);
        const run = db.run;
        db.run = async (sql, params) => {
            if (phase.getStore() === 'audit-error' && sql.includes('INSERT INTO agent_stream_controls')) {
                // Let the actual SQL constraint abort the transaction; do not merely mock a refusal.
                return run(sql, params.map((v) => v === 'owner' ? 'synthetic-invalid-role' : v));
            }
            return run(sql, params);
        };
        try {
            const failed = await press('audit-error');
            assert.strictEqual(failed.status, 500);
        } finally { db.run = run; }
        assert.deepStrictEqual((await state({ token })).data.plays, {
            wipe_requested_at: null, wipe_request_id: null, wipe_receipt: null, wiped_at: done
        });
        await press();
        const pending = (await state({ token })).data.plays;
        assert.ok(pending.wipe_receipt);
        await service.update(await service.getByPublicId(stream.public_id), { set: { mode: 'watch' } });
        await service.update(await service.getByPublicId(stream.public_id), { set: { mode: 'chatplays' } });
        assert.deepStrictEqual((await state({ token })).data.plays, {
            wipe_requested_at: null, wipe_request_id: null, wipe_receipt: null, wiped_at: done
        });
        await press();
        await service.update(await service.getByPublicId(stream.public_id), { set: { state: 'ended' } });
        assert.deepStrictEqual((await state({ as: 1 })).data.plays, {
            wipe_requested_at: null, wipe_request_id: null, wiped_at: done
        });
    });

    await check('wipe: the End path (with S7\'s bot stop) cancels a pending wipe and its receipt, and the stale receipt confirms nothing', async () => {
        await cleanWipe();
        const token = await issueTicket();
        const done = '2025-05-19T08:00:00.000Z';
        await streamSQL('plays_wiped_at = ?', [new Date(done)]);
        const pressed = await press();
        assert.strictEqual(pressed.status, 200, JSON.stringify(pressed.data));
        const pending = (await state({ token })).data.plays;
        assert.match(pending.wipe_receipt, /^wrp_[0-9a-f]{18}$/);
        // S7 (main #1641): end() dispatches the robot stop without awaiting it; Report is quiet here.
        require('../server/report').createReportClient = () => ({ sendStream: async () => {} });
        const kill = require('../server/bot/kill');
        const realStop = kill.stop;
        const stops = [];
        kill.stop = async (row) => { stops.push(row.public_id); return { stopped: false }; };
        try {
            const ended = await service.end(await service.getByPublicId(stream.public_id), { reason: 'owner' });
            assert.strictEqual(ended.state, 'ended');
            assert.ok(service.pendingBotStops instanceof Set, 'end() tracks its bot stop');
            await Promise.all([...service.pendingBotStops]);
            assert.deepStrictEqual(stops, [stream.public_id], 'the bound robot is told to stop once');
        } finally { kill.stop = realStop; }
        assert.deepStrictEqual((await state({ as: 1 })).data.plays, {
            wipe_requested_at: null, wipe_request_id: null, wiped_at: done
        });
        const late = await report(token, { wipe_receipt: pending.wipe_receipt, wipe_request_id: pressed.data.wipe_request_id });
        assert.notStrictEqual(late.status, 200, 'the revoked desk ticket reports nothing after End');
        noReceipt(late.data, pending.wipe_receipt);
        const after = await raw.prepare(
            'SELECT plays_wipe_receipt, plays_wipe_requested_at, plays_wipe_request_id, plays_wiped_at FROM agent_streams WHERE managed_stream_id = ?'
        ).get(stream.managed_stream_id);
        assert.strictEqual(after.plays_wipe_receipt, null);
        assert.strictEqual(after.plays_wipe_requested_at, null);
        assert.strictEqual(after.plays_wipe_request_id, null);
        assert.strictEqual(new Date(after.plays_wiped_at).toISOString(), done, 'the last completion survives End');
        assert.strictEqual((await press()).status, 409, 'an ended stream accepts no new wipe');
    });

    server.close();
    quiet(failures ? `agent streams S6: ${failures} failed` : 'agent streams S6: the chat plays mode waits for the sandbox worker');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
