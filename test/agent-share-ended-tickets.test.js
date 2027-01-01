'use strict';
/**
 * Agent streams: a share taken back on the Share sheet ends that person's view tickets, and a renewal asks the sharing
 * system again (12-28).
 *
 * A renewal (POST /:id/view-ticket renew=, GET /:id?vt=) with a live ticket was minted without asking who may watch,
 * so a person taken off a private stream's share went on renewing up to the four-hour ceiling. Now:
 *
 *   - the person taken off the share: their ticket renews to 403, reads to 404, and its frame is 404, right after the
 *     owner's Share sheet change is answered;
 *   - a share that ran out by itself (no Share sheet change): the next renewal is refused;
 *   - the owner's page and embed tickets, and a person still on the share, keep renewing.
 *
 * Sign-in is stubbed with an x-test-user header (as agent-streams.test.js does); everything after that is production.
 *
 *   node test/agent-share-ended-tickets.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const SID = { ann: 'usr_01JAB2C3D4E5F6G7H8J9K0SEA1', bob: 'usr_01JAB2C3D4E5F6G7H8J9K0SEB2', cat: 'usr_01JAB2C3D4E5F6G7H8J9K0SEC3' };
// Ids of this file's own, so it runs beside the other agent-stream tests on one database.
const ANN = 9381;
const BOB = 9382;
const CAT = 9383;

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
         VALUES (?, ?, ?, ?, 'x', ?, 0) ON CONFLICT (id) DO NOTHING`).run(id, username, username, `${username}@x`, role);
    await addUser(ANN, 'seann', 'streamer');
    await addUser(BOB, 'sebob', 'user');
    await addUser(CAT, 'secat', 'user');
    const link = async (uid, sid) => await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?) ON CONFLICT DO NOTHING").run(uid, String(100 + uid), sid);
    await link(ANN, SID.ann); await link(BOB, SID.bob); await link(CAT, SID.cat);

    const service = require('../server/agent-streams/service');
    const tickets = require('../server/agent-streams/tickets');
    const sharing = require('../server/agent-streams/sharing');
    const names = { [SID.ann]: 'seann', [SID.bob]: 'sebob', [SID.cat]: 'secat' };
    sharing._setNetwork({
        json: async ({ path, query, json }) => {
            if (path === '/internal/identity/resolve-batch') {
                const results = {};
                for (const id of (json && json.subject_ids) || []) results[id] = { subject: { type: 'user', id }, username: names[id] || 'someone', display_name: names[id] || 'someone', avatar_url: null };
                return { results };
            }
            if (path === '/internal/identity/resolve') {
                const id = Object.keys(names).find((k) => names[k] === (query && query.username)) || SID.ann;
                return { subject: { type: 'user', id }, username: names[id], display_name: names[id], avatar_url: null };
            }
            return {};
        },
    });
    const ann = await db.getUserById(ANN);
    const bob = await db.getUserById(BOB);
    const cat = await db.getUserById(CAT);
    const users = { [ANN]: ann, [BOB]: bob, [CAT]: cat };

    // The Share sheet's change is followed once it is answered; the test waits for that follow-up, not a clock.
    let followed = Promise.resolve();
    const expireEndedShares = tickets.expireEndedShares;
    tickets.expireEndedShares = (...args) => (followed = expireEndedShares(...args));

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = users[req.get('x-test-user')] || null; next(); });
    app.use('/api/streams/agent', require('../server/agent-streams/routes'));
    // The sharing system's own router, as server/index.js mounts it, with the same watcher in front.
    const shareRouter = sharing.router({
        authenticate: async (req) => {
            const user = users[req.get('x-test-user')] || null;
            if (!user) return null;
            const subject = await require('../server/agent-streams/auth').viewerSubject(user);
            return subject ? { subject: { type: 'user', id: subject }, staff: false } : null;
        },
        describe: async () => ({}),
    });
    assert.ok(shareRouter, 'the pinned openvibe-sdk has sharing');
    app.use((req, res, next) => { sharing.watchShareWrite(req, res); shareRouter(req, res, next); });
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, { as = ANN, body, headers = {} } = {}) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: { 'Content-Type': 'application/json', 'x-test-user': String(as), ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let data; try { data = JSON.parse(text); } catch { data = text; }
        return { status: res.status, data };
    };

    const agent = await service.create({ user: ann, title: 'Shared desk', task: { source: 'node', ref: 'se1', title: 'Work' }, visibility: 'private' });
    const id = agent.public_id;

    const shareWith = async (subjects) => {
        const put = await call('PUT', `/api/v1/agent-stream/${id}/share`, {
            as: ANN,
            body: { audience: 'people', members: subjects.map((s) => ({ subject: { type: 'user', id: s }, role: 'viewer' })) },
            headers: { 'sec-fetch-site': 'same-origin' },
        });
        assert.strictEqual(put.status, 200, `share PUT answered ${put.status} ${JSON.stringify(put.data)}`);
        await sharing._followed();
        await followed;
    };
    const guestTicket = async (as) => {
        const read = await call('GET', `/api/streams/agent/${id}`, { as });
        assert.strictEqual(read.status, 200, JSON.stringify(read.data));
        assert.match(read.data.view_ticket, /^wvt_/);
        return read.data.view_ticket;
    };
    const renew = async (ticket, as) => await call('POST', `/api/streams/agent/${id}/view-ticket`, { as, body: { renew: ticket } });
    const ownerTickets = async () => {
        const page = (await call('GET', `/api/streams/agent/${id}`, { as: ANN })).data.view_ticket;
        const minted = await call('POST', `/api/streams/agent/${id}/view-ticket`, { as: ANN, body: {} });
        return { page, embed: minted.data.ticket };
    };

    try {
        quiet('agent streams: a share taken back ends that person\'s tickets');
        await check('a person on the share gets a ticket that renews', async () => {
            await shareWith([SID.bob, SID.cat]);
            const ticket = await guestTicket(BOB);
            const next = await renew(ticket, BOB);
            assert.strictEqual(next.status, 200, JSON.stringify(next.data));
            assert.strictEqual((await call('GET', `/api/streams/agent/${id}?vt=${encodeURIComponent(next.data.ticket)}`, { as: BOB })).status, 200);
            assert.strictEqual((await call('GET', `/api/streams/agent/${id}/frame?vt=${encodeURIComponent(next.data.ticket)}`, { as: BOB })).data.code, 'no_frame', 'the picture is asked for, not refused');
        });
        await check('taken off the share: their tickets stop at once; the owner and the person still on it keep going', async () => {
            await shareWith([SID.bob, SID.cat]);
            const old = await guestTicket(BOB);
            const renewed = (await renew(old, BOB)).data.ticket;
            const stays = await guestTicket(CAT);
            const owner = await ownerTickets();
            await shareWith([SID.cat]);
            for (const [label, t] of [['the first ticket', old], ['a renewed ticket', renewed]]) {
                const again = await renew(t, BOB);
                assert.strictEqual(again.status, 403, `${label} no longer renews (${JSON.stringify(again.data)})`);
                assert.strictEqual((await call('GET', `/api/streams/agent/${id}?vt=${encodeURIComponent(t)}`, { as: BOB })).status, 404, `${label} no longer reads`);
                // Allowed, a stream with no frame yet answers no_frame; refused, it is not found at all.
                assert.strictEqual((await call('GET', `/api/streams/agent/${id}/frame?vt=${encodeURIComponent(t)}`, { as: BOB })).data.code, 'agent_stream_not_found', `${label} no longer shows the picture`);
                assert.strictEqual(await tickets.findViewById(t, agent.managed_stream_id), null, `${label} is over`);
            }
            const catNext = await renew(stays, CAT);
            assert.strictEqual(catNext.status, 200, 'the person still on the share renews');
            assert.ok(await tickets.findViewById(stays, agent.managed_stream_id), 'and their ticket still works');
            for (const [name, t] of Object.entries(owner)) {
                const r = await renew(t, 0);
                assert.strictEqual(r.status, 200, `the owner's ${name} ticket still renews`);
                const own = await renew(t, ANN);
                assert.strictEqual(own.status, 200, `and renews signed in too (${name})`);
            }
        });
        await check('a share that ran out by itself: the next renewal asks again and is refused', async () => {
            await shareWith([SID.bob, SID.cat]);
            const ticket = await guestTicket(BOB);
            // The member's own end date passed; no Share sheet change was made, so only the renewal can notice.
            await db.run(`UPDATE share_members SET expires_at = now() - interval '1 second'
                WHERE service = 'live' AND kind = 'agent-stream' AND resource_id = ? AND subject->>'id' = ?`, [id, SID.bob]);
            assert.ok(await tickets.findViewById(ticket, agent.managed_stream_id), 'the ticket itself has not run out yet');
            const again = await renew(ticket, BOB);
            assert.strictEqual(again.status, 403, `the renewal is refused (${JSON.stringify(again.data)})`);
            assert.strictEqual((await renew(await guestTicket(CAT), CAT)).status, 200, 'the person still on the share renews');
        });
        await check('a guest\'s embed (its ticket minted for them, read and renewed with no cookies) works while they are on the share', async () => {
            await shareWith([SID.bob, SID.cat]);
            // Codes or the Dock mints it with the guest's own token; the embed page then reads and renews it signed out.
            const minted = await call('POST', `/api/streams/agent/${id}/view-ticket`, { as: BOB, body: {} });
            assert.strictEqual(minted.status, 200, JSON.stringify(minted.data));
            const read = await call('GET', `/api/streams/agent/${id}?vt=${encodeURIComponent(minted.data.ticket)}`, { as: 0 });
            assert.strictEqual(read.status, 200, `the embed loads (${JSON.stringify(read.data)})`);
            assert.match(read.data.view_ticket, /^wvt_/, 'and continues the chain');
            const next = await renew(read.data.view_ticket, 0);
            assert.strictEqual(next.status, 200, `the embed renews (${JSON.stringify(next.data)})`);
            await shareWith([SID.cat]);
            for (const t of [minted.data.ticket, read.data.view_ticket, next.data.ticket]) {
                assert.strictEqual(await tickets.findViewById(t, agent.managed_stream_id), null, 'taken off: every ticket of the embed is over');
            }
            assert.strictEqual((await renew(next.data.ticket, 0)).status, 403, 'and it no longer renews');
        });
        await check('a renewal on its way while the share is taken back gets no ticket', async () => {
            await shareWith([SID.bob, SID.cat]);
            const ticket = await guestTicket(BOB);
            const realCanView = sharing.canView;
            let release; const gate = new Promise((ok) => { release = ok; });
            let arrived; const atGate = new Promise((ok) => { arrived = ok; });
            let armed = true;
            // The renewal is let in, then waits (a slow read) before its ticket is written.
            sharing.canView = async (...args) => {
                const answer = await realCanView(...args);
                if (armed) { armed = false; arrived(); await gate; }
                return answer;
            };
            try {
                const pending = renew(ticket, BOB);
                await atGate;
                await shareWith([SID.cat]);
                release();
                const late = await pending;
                assert.strictEqual(late.status, 403, `the late renewal is refused (${JSON.stringify(late.data)})`);
                const live = await db.get(`SELECT COUNT(*) AS n FROM agent_view_tickets WHERE managed_stream_id = ? AND via = 'share'
                    AND subject = ? AND expires_at > now()`, [agent.managed_stream_id, SID.bob]);
                assert.strictEqual(Number(live.n), 0, 'and no ticket of the person taken off is left');
            } finally {
                sharing.canView = realCanView;
            }
        });
        await check('a share ticket is minted only for a person the sharing system lets in now', async () => {
            const row = await service.getByManagedStreamId(agent.managed_stream_id);
            assert.strictEqual(await tickets.issueView(agent.managed_stream_id, { via: 'share', subject: SID.bob, stream: row }), null, 'not for one taken off');
            assert.strictEqual(await tickets.issueView(agent.managed_stream_id, { via: 'share', subject: null, stream: row }), null, 'not for nobody');
            assert.ok(await tickets.issueView(agent.managed_stream_id, { via: 'share', subject: SID.cat, stream: row }), 'for one on the share');
            assert.ok(await tickets.issueView(agent.managed_stream_id, { via: 'owner' }), 'the owner needs no share');
        });
    } finally {
        server.close();
    }

    if (failures) { quiet(`${failures} agent share ticket check(s) failed`); process.exit(1); }
    quiet('agent streams (a share taken back): ok');
    process.exit(0);
})().catch((e) => { quiet(e && e.stack || String(e)); process.exit(1); });
