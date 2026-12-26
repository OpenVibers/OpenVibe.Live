'use strict';
/**
 * Agent streams: rotating the unlisted link or changing the visibility stops every guest's view ticket (12-24).
 *
 * A view ticket was checked only for its hash, its stream and its expiry, and rotateLink/setVisibility only changed the
 * stream row, so a ticket minted from the old link went on renewing (POST /:id/view-ticket renew=, GET /:id?vt=, the
 * latter even with a fresh four-hour ceiling). Now:
 *
 *   - after rotate-link or a switch to private, the old guest ticket renews to 403, reads to 404, a WHEP offer with it
 *     gets 401 and the viewer socket closes with 4003;
 *   - the owner's page and the owner-minted embed ticket (renewed with no cookies) keep renewing;
 *   - GET /:id?vt= continues the presented ticket's chain: its four-hour ceiling, not a new one;
 *   - a guest request that found the old row gets no ticket once the link has changed under it.
 *
 * Sign-in is stubbed with an x-test-user header (as agent-streams.test.js does); everything after that is production.
 *
 *   node test/agent-view-tickets-revoked.test.js
 */
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const express = require('express');
const WebSocket = require('ws');
const sdpTransform = require('sdp-transform');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const SID = { ann: 'usr_01JAB2C3D4E5F6G7H8J9K0RVA1', cat: 'usr_01JAB2C3D4E5F6G7H8J9K0RVC3' };
// Ids of this file's own, so it runs beside the other agent-stream tests on one database.
const ANN = 9241;
const CAT = 9243;

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); }
}

function fakeRes() {
    return {
        statusCode: 200, headers: {}, body: null,
        status(code) { this.statusCode = code; return this; },
        set(key, value) { this.headers[key] = value; return this; },
        json(body) { this.body = body; return this; },
        send(body) { this.body = body; return this; },
        end() { return this; },
    };
}

function fakeSocket() {
    const ws = new EventEmitter();
    ws.readyState = WebSocket.OPEN;
    ws.bufferedAmount = 0;
    ws.closed = null;
    ws.send = () => {};
    ws.close = (code, reason) => { ws.closed = { code, reason }; ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
    ws.ping = () => {};
    return ws;
}

const OFFER = sdpTransform.write({
    version: 0,
    origin: { username: '-', sessionId: '1', sessionVersion: 1, netType: 'IN', ipVer: 4, address: '127.0.0.1' },
    name: '-',
    timing: { start: 0, stop: 0 },
    media: [{
        type: 'video', port: 9, protocol: 'UDP/TLS/RTP/SAVPF', payloads: '96', mid: '0',
        direction: 'recvonly', setup: 'actpass', rtcpMux: 'rtcp-mux',
        fingerprint: { type: 'sha-256', hash: 'AA:BB:CC' },
        rtp: [{ payload: 96, codec: 'H264', rate: 90000 }],
        fmtp: [{ payload: 96, config: 'profile-level-id=42e01f;packetization-mode=1' }],
    }],
});

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = async (id, username, role) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', ?, 0) ON CONFLICT (id) DO NOTHING`).run(id, username, username, `${username}@x`, role);
    await addUser(ANN, 'rvann', 'streamer');
    await addUser(CAT, 'rvcat', 'user');
    const link = async (uid, sid) => await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?) ON CONFLICT DO NOTHING").run(uid, String(100 + uid), sid);
    await link(ANN, SID.ann); await link(CAT, SID.cat);

    const service = require('../server/agent-streams/service');
    const tickets = require('../server/agent-streams/tickets');
    const whep = require('../server/streaming/whep-handler');
    const broadcast = require('../server/streaming/broadcast-server');
    const sharing = require('../server/agent-streams/sharing');
    sharing._setNetwork({ json: async () => ({}) });
    const ann = await db.getUserById(ANN);
    const cat = await db.getUserById(CAT);

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { [ANN]: ann, [CAT]: cat }[req.get('x-test-user')] || null; next(); });
    app.use('/api/streams/agent', require('../server/agent-streams/routes'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, { as = ANN, body } = {}) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: { 'Content-Type': 'application/json', 'x-test-user': String(as) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let data; try { data = JSON.parse(text); } catch { data = text; }
        return { status: res.status, data };
    };

    // One publishing unlisted stream: the WHEP offer and the viewer socket need a live session to get to the ticket.
    const agent = await service.create({ user: ann, title: 'Revocation', task: { source: 'node', ref: 'rv1', title: 'Work' }, visibility: 'private' });
    const id = agent.public_id;
    const live = await db.createStream({ user_id: ANN, managed_stream_id: agent.managed_stream_id, title: 'Revocation', protocol: 'webrtc' });
    const liveId = Number(live.lastInsertRowid || live.id);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [liveId]);
    await service.markPublishing(await service.getByManagedStreamId(agent.managed_stream_id));

    const unlist = async () => {
        const put = await call('PUT', `/api/streams/agent/${id}/visibility`, { body: { visibility: 'unlisted' } });
        assert.strictEqual(put.status, 200, JSON.stringify(put.data));
        // A stream that had a link keeps its secret, which the owner reads back only as a fresh one.
        const k = new URL(put.data.stream.page_url).searchParams.get('k');
        if (k) return k;
        const rotated = await call('POST', `/api/streams/agent/${id}/rotate-link`, { body: {} });
        return new URL(rotated.data.stream.page_url).searchParams.get('k');
    };
    const guestTicket = async (k) => {
        const read = await call('GET', `/api/streams/agent/${id}?k=${encodeURIComponent(k)}`, { as: CAT });
        assert.strictEqual(read.status, 200, JSON.stringify(read.data));
        assert.match(read.data.view_ticket, /^wvt_/);
        return read.data.view_ticket;
    };
    const ownerTickets = async () => {
        const page = (await call('GET', `/api/streams/agent/${id}`, { as: ANN })).data.view_ticket;
        // The embed's ticket: minted with the owner's own sign-in, then renewed and re-read with no cookies at all.
        const minted = await call('POST', `/api/streams/agent/${id}/view-ticket`, { as: ANN, body: {} });
        const embedRead = await call('GET', `/api/streams/agent/${id}?vt=${encodeURIComponent(minted.data.ticket)}`, { as: 0 });
        assert.strictEqual(embedRead.status, 200, JSON.stringify(embedRead.data));
        return { page, embed: embedRead.data.view_ticket };
    };
    const whepWith = async (ticket) => {
        const res = fakeRes();
        await whep.handleWhepPost({
            params: { id }, headers: { authorization: `Bearer ${ticket}` }, body: OFFER, protocol: 'https', query: {},
            get: (n) => (n === 'host' ? 'live.test' : undefined),
        }, res);
        return res;
    };
    const socketWith = async (ticket) => {
        const ws = fakeSocket();
        await broadcast.handleConnection(ws, {
            url: `/ws/broadcast?streamId=${liveId}&role=viewer&vt=${encodeURIComponent(ticket)}`,
            headers: {}, socket: { remoteAddress: '203.0.113.71' },
        });
        const accepted = !ws.closed;
        if (accepted) ws.close(1000, 'test done');
        return { accepted, code: ws.closed && ws.closed.code };
    };
    // Everything an old guest ticket is used for, after the change.
    const assertCutOff = async (old, label) => {
        const renew = await call('POST', `/api/streams/agent/${id}/view-ticket`, { as: CAT, body: { renew: old } });
        assert.strictEqual(renew.status, 403, `${label}: renewing with the old ticket (${JSON.stringify(renew.data)})`);
        const read = await call('GET', `/api/streams/agent/${id}?vt=${encodeURIComponent(old)}`, { as: CAT });
        assert.strictEqual(read.status, 404, `${label}: reading with the old ticket`);
        const frame = await call('GET', `/api/streams/agent/${id}/frame?vt=${encodeURIComponent(old)}`, { as: CAT });
        assert.strictEqual(frame.status, 404, `${label}: the frame with the old ticket`);
        const offer = await whepWith(old);
        assert.strictEqual(offer.statusCode, 401, `${label}: a WHEP offer with the old ticket`);
        assert.strictEqual(offer.headers['X-WHEP-ERROR'], 'invalid_ticket');
        const sock = await socketWith(old);
        assert.strictEqual(sock.code, 4003, `${label}: the viewer socket with the old ticket`);
    };
    const assertOwnerKeeps = async (owner, label) => {
        for (const [name, ticket] of Object.entries(owner)) {
            const renew = await call('POST', `/api/streams/agent/${id}/view-ticket`, { as: 0, body: { renew: ticket } });
            assert.strictEqual(renew.status, 200, `${label}: the owner's ${name} ticket still renews`);
            assert.ok(await tickets.findViewById(ticket, agent.managed_stream_id), `${label}: the owner's ${name} ticket still works`);
            const sock = await socketWith(renew.data.ticket);
            assert.strictEqual(sock.accepted, true, `${label}: the owner's renewed ${name} ticket joins the socket`);
        }
    };

    try {
        quiet('agent streams: a changed link or visibility stops the guests\' tickets');
        await check('before any change, a link ticket renews, reads, offers WHEP and joins the socket', async () => {
            const k = await unlist();
            const ticket = await guestTicket(k);
            const renew = await call('POST', `/api/streams/agent/${id}/view-ticket`, { as: CAT, body: { renew: ticket } });
            assert.strictEqual(renew.status, 200);
            assert.strictEqual((await call('GET', `/api/streams/agent/${id}?vt=${encodeURIComponent(ticket)}`, { as: CAT })).status, 200);
            assert.notStrictEqual((await whepWith(ticket)).statusCode, 401, 'past authorisation');
            assert.strictEqual((await socketWith(ticket)).accepted, true);
        });
        await check('after rotate-link the old link\'s tickets stop everywhere; the owner\'s page and embed keep renewing', async () => {
            const k = await unlist();
            const old = await guestTicket(k);
            const renewed = (await call('POST', `/api/streams/agent/${id}/view-ticket`, { as: CAT, body: { renew: old } })).data.ticket;
            const owner = await ownerTickets();
            const rotated = await call('POST', `/api/streams/agent/${id}/rotate-link`, { as: ANN, body: {} });
            assert.strictEqual(rotated.status, 200);
            await assertCutOff(old, 'rotate');
            await assertCutOff(renewed, 'rotate, a renewed ticket');
            await assertOwnerKeeps(owner, 'rotate');
            const fresh = new URL(rotated.data.stream.page_url).searchParams.get('k');
            assert.ok(await guestTicket(fresh), 'the new link mints tickets');
        });
        await check('after a switch to private the link tickets stop everywhere; the owner\'s keep renewing', async () => {
            const k = await unlist();
            const old = await guestTicket(k);
            const owner = await ownerTickets();
            const put = await call('PUT', `/api/streams/agent/${id}/visibility`, { body: { visibility: 'private' } });
            assert.strictEqual(put.status, 200);
            await assertCutOff(old, 'private');
            await assertOwnerKeeps(owner, 'private');
        });
        await check('GET ?vt= continues the presented ticket\'s four-hour chain instead of starting a new one', async () => {
            const k = await unlist();
            const ticket = await guestTicket(k);
            const ceiling = new Date(Date.now() + 90 * 1000);
            await db.run('UPDATE agent_view_tickets SET renews_until = ? WHERE token_hash = ?', [ceiling, service.sha256(ticket)]);
            const read = await call('GET', `/api/streams/agent/${id}?vt=${encodeURIComponent(ticket)}`, { as: CAT });
            assert.strictEqual(read.status, 200);
            const next = await db.get('SELECT via, expires_at, renews_until FROM agent_view_tickets WHERE token_hash = ?', [service.sha256(read.data.view_ticket)]);
            assert.strictEqual(new Date(next.renews_until).getTime(), ceiling.getTime(), 'the same ceiling');
            assert.ok(new Date(next.expires_at).getTime() <= ceiling.getTime(), 'and the ticket ends by it');
            assert.strictEqual(next.via, 'link');
        });
        await check('a guest request that found the old row gets no ticket once the link changed under it', async () => {
            await unlist();
            const before = await service.getByManagedStreamId(agent.managed_stream_id);
            await service.rotateLink(before);
            assert.strictEqual(await tickets.issueView(agent.managed_stream_id, { via: 'link', stream: before }), null);
            const now = await service.getByManagedStreamId(agent.managed_stream_id);
            assert.ok(await tickets.issueView(agent.managed_stream_id, { via: 'link', stream: now }), 'the current row mints');
            assert.ok(await tickets.issueView(agent.managed_stream_id, { via: 'owner' }), 'the owner needs no row');
            await assert.rejects(() => tickets.issueView(agent.managed_stream_id, { via: 'share' }), /needs the stream/);
        });
    } finally {
        server.close();
    }

    if (failures) { quiet(`${failures} agent view ticket revocation check(s) failed`); process.exit(1); }
    quiet('agent streams (view ticket revocation): ok');
    process.exit(0);
})().catch((e) => { quiet(e && e.stack || String(e)); process.exit(1); });
