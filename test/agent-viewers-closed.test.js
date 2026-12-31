'use strict';
/**
 * Agent streams: the viewers already watching go when the stream's link is rotated, it is made private or a share is
 * taken back (the 12-24 audit's next slice).
 *
 * The view ticket was asked only when a viewer joined, renewed or read, so a viewer socket (/ws/broadcast) or a WHEP
 * session opened before the change kept its picture until it reconnected. Now:
 *
 *   - rotate-link and a switch to private close the guests' sockets (4003) and end their WHEP sessions (consumers and
 *     transport closed); the owner's socket and WHEP session stay;
 *   - a switch to public keeps everyone; a switch from public to private closes the viewers the public stream let in;
 *   - a share taken back closes that person's viewers, also once their ticket ran out, and nobody else's;
 *   - a join whose ticket was checked just before the change, and registered just after it, is refused;
 *   - a WHEP session carried over from an older release (no admission) counts as a guest, also when a share is taken back;
 *   - a share taken back closes its viewers when the database fails to read or expire the tickets, and a ticket left
 *     running then lets nobody back in through a door (both ask the sharing system again);
 *   - a viewer let in while the sharing system still had the old audience goes once a switch to private is saved.
 *
 * Sign-in is stubbed with an x-test-user header, the SFU with an in-memory room and the sharing system's answer with a
 * set of people; the doors, the routes, the tickets and the closing are production.
 *
 *   node test/agent-viewers-closed.test.js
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

const SID = { ann: 'usr_01JAB2C3D4E5F6G7H8J9K0VCA1', bob: 'usr_01JAB2C3D4E5F6G7H8J9K0VCB2', cat: 'usr_01JAB2C3D4E5F6G7H8J9K0VCC3' };
// Ids of this file's own, so it runs beside the other agent-stream tests on one database.
const ANN = 9251;
const CAT = 9253;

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
    ws.close = (code, reason) => { if (ws.closed) return; ws.closed = { code, reason }; ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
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
    await addUser(ANN, 'vcann', 'streamer');
    await addUser(CAT, 'vccat', 'user');
    const link = async (uid, sid) => await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?) ON CONFLICT DO NOTHING").run(uid, String(100 + uid), sid);
    await link(ANN, SID.ann); await link(CAT, SID.cat);

    const service = require('../server/agent-streams/service');
    const tickets = require('../server/agent-streams/tickets');
    const whep = require('../server/streaming/whep-handler');
    const broadcast = require('../server/streaming/broadcast-server');
    const webrtcSFU = require('../server/streaming/webrtc-sfu');
    const sharing = require('../server/agent-streams/sharing');
    sharing._setNetwork({ json: async () => ({}) });
    // The sharing system's answer: the people on the share now.
    const shared = new Set();
    sharing.canView = async (ref, viewer) => shared.has(viewer && viewer.subject && viewer.subject.id);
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

    const agent = await service.create({ user: ann, title: 'Watched', task: { source: 'node', ref: 'vc1', title: 'Work' }, visibility: 'private' });
    const id = agent.public_id;
    const msid = agent.managed_stream_id;
    const live = await db.createStream({ user_id: ANN, managed_stream_id: msid, title: 'Watched', protocol: 'webrtc' });
    const liveId = Number(live.lastInsertRowid || live.id);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [liveId]);
    await service.markPublishing(await service.getByManagedStreamId(msid));

    // The SFU: one room with a video producer; every transport and consumer it makes is kept so the test sees it closed.
    const roomId = `stream-${liveId}`;
    const room = { producers: new Map(), consumers: new Map(), transports: new Map(), router: null };
    webrtcSFU.rooms.set(roomId, room);
    webrtcSFU.ready = true;
    let n = 0;
    webrtcSFU.getProducers = () => [{ id: 'p-video', kind: 'video' }];
    webrtcSFU.findProducerByKind = (r, kind) => (kind === 'video' ? { id: 'p-video' } : null);
    webrtcSFU.createTransport = async (r, peerId) => {
        const tid = `t${++n}`;
        const transport = Object.assign(new EventEmitter(), {
            id: tid, closed: false, close() { this.closed = true; },
            iceParameters: { usernameFragment: 'u', password: 'p' },
            iceCandidates: [{ foundation: '1', protocol: 'udp', priority: 1, ip: '127.0.0.1', port: 40000, type: 'host' }],
            dtlsParameters: { fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB' }] },
        });
        room.transports.set(`${peerId}-${tid}`, transport);
        return { id: tid };
    };
    webrtcSFU.connectTransport = async () => {};
    webrtcSFU.consume = async (r, peerId, transportId) => {
        const cid = `c${++n}`;
        const consumer = { id: cid, closed: false, close() { this.closed = true; },
            rtpParameters: { codecs: [{ payloadType: 96, mimeType: 'video/H264', clockRate: 90000, parameters: {} }], headerExtensions: [], encodings: [{ ssrc: 1000 + n }] } };
        room.consumers.set(cid, { consumer, peerId, transportId });
        return consumer;
    };

    // A WHEP viewer: its session, its transport and its consumer, to see them end.
    const whepWith = async (ticket) => {
        const res = fakeRes();
        await whep.handleWhepPost({
            params: { id }, headers: ticket ? { authorization: `Bearer ${ticket}` } : {}, body: OFFER, protocol: 'https', query: {},
            get: (h) => (h === 'host' ? 'live.test' : undefined),
        }, res);
        if (res.statusCode !== 201) return { status: res.statusCode, error: res.headers['X-WHEP-ERROR'] };
        const resource = String(res.headers.Location).split('/').pop();
        const s = whep.sessions.get(resource);
        return { status: 201, resource, transport: room.transports.get(`${s.peerId}-${s.transportId}`), consumer: room.consumers.get(s.consumerIds[0]).consumer };
    };
    const whepOpen = (v) => whep.sessions.has(v.resource) && !v.transport.closed && !v.consumer.closed;
    // A viewer socket that stays open until something closes it.
    const socketWith = async (ticket) => {
        const ws = fakeSocket();
        await broadcast.handleConnection(ws, {
            url: `/ws/broadcast?streamId=${liveId}&role=viewer${ticket ? `&vt=${encodeURIComponent(ticket)}` : ''}`,
            headers: {}, socket: { remoteAddress: '203.0.113.81' },
        });
        return ws;
    };
    const socketOpen = (ws) => !ws.closed && broadcast.clients.has(ws);
    const done = [];
    const watch = async (ticket) => {
        const ws = await socketWith(ticket);
        assert.ok(socketOpen(ws), `the socket joins (${JSON.stringify(ws.closed)})`);
        const w = await whepWith(ticket);
        assert.strictEqual(w.status, 201, `the WHEP offer is answered (${w.error})`);
        done.push({ ws, w });
        return { ws, w };
    };
    const assertClosed = (viewer, label) => {
        assert.strictEqual(viewer.ws.closed && viewer.ws.closed.code, 4003, `${label}: the socket is closed with 4003`);
        assert.strictEqual(broadcast.clients.has(viewer.ws), false, `${label}: the socket is no longer a viewer`);
        assert.strictEqual(whep.sessions.has(viewer.w.resource), false, `${label}: the WHEP session is gone`);
        assert.strictEqual(viewer.w.transport.closed, true, `${label}: its transport is closed`);
        assert.strictEqual(viewer.w.consumer.closed, true, `${label}: its consumer is closed`);
    };
    const assertOpen = (viewer, label) => {
        assert.ok(socketOpen(viewer.ws), `${label}: the socket stays (${JSON.stringify(viewer.ws.closed)})`);
        assert.ok(whepOpen(viewer.w), `${label}: the WHEP session stays`);
    };

    const setVisibility = async (visibility) => {
        const put = await call('PUT', `/api/streams/agent/${id}/visibility`, { body: { visibility } });
        assert.strictEqual(put.status, 200, JSON.stringify(put.data));
        return put.data;
    };
    const unlist = async () => {
        await setVisibility('unlisted');
        const rotated = await call('POST', `/api/streams/agent/${id}/rotate-link`, { body: {} });
        return new URL(rotated.data.stream.page_url).searchParams.get('k');
    };
    const linkTicket = async (k) => {
        const read = await call('GET', `/api/streams/agent/${id}?k=${encodeURIComponent(k)}`, { as: CAT });
        assert.strictEqual(read.status, 200, JSON.stringify(read.data));
        return read.data.view_ticket;
    };
    const ownerTicket = async () => (await call('POST', `/api/streams/agent/${id}/view-ticket`, { as: ANN, body: {} })).data.ticket;
    const shareTicket = async (subject) => (await tickets.issueView(msid, { via: 'share', subject, stream: await service.getByManagedStreamId(msid) })).ticket;

    try {
        quiet('agent streams: the viewers already watching go with a changed link, visibility or share');
        await check('rotate-link closes the link guest\'s socket and WHEP session; the owner\'s stay', async () => {
            const guest = await watch(await linkTicket(await unlist()));
            const owner = await watch(await ownerTicket());
            const rotated = await call('POST', `/api/streams/agent/${id}/rotate-link`, { body: {} });
            assert.strictEqual(rotated.status, 200);
            assertClosed(guest, 'rotate');
            assertOpen(owner, 'rotate, the owner');
        });
        await check('a switch to private closes the guests; the owner stays', async () => {
            const guest = await watch(await linkTicket(await unlist()));
            const owner = await watch(await ownerTicket());
            await setVisibility('private');
            assertClosed(guest, 'private');
            assertOpen(owner, 'private, the owner');
        });
        await check('a switch to public keeps everyone; back to private closes the public stream\'s viewers', async () => {
            await setVisibility('private');
            shared.add(SID.cat);
            const guest = await watch(await shareTicket(SID.cat));
            await setVisibility('public');
            assertOpen(guest, 'public');
            const stranger = await watch(null);
            const owner = await watch(await ownerTicket());
            await setVisibility('private');
            assertClosed(stranger, 'public to private, a viewer with no ticket');
            assertClosed(guest, 'public to private, a viewer who had a share ticket');
            assertOpen(owner, 'public to private, the owner');
            shared.clear();
        });
        await check('a share taken back closes that person\'s viewers, even with their ticket run out; nobody else\'s', async () => {
            await setVisibility('private');
            shared.add(SID.bob); shared.add(SID.cat);
            const bob = await watch(await shareTicket(SID.bob));
            const catViewer = await watch(await shareTicket(SID.cat));
            const owner = await watch(await ownerTicket());
            // Bob's player renews nothing (a WHEP client): his ticket ran out while he watched.
            await db.run("UPDATE agent_view_tickets SET expires_at = now() - interval '1 second' WHERE managed_stream_id = ? AND subject = ?", [msid, SID.bob]);
            shared.delete(SID.bob);
            await tickets.expireEndedShares(await service.getByManagedStreamId(msid));
            assertClosed(bob, 'share taken back');
            assertOpen(catViewer, 'share taken back, the person still on it');
            assertOpen(owner, 'share taken back, the owner');
            shared.clear();
        });
        await check('a join checked just before a rotation and registered just after it is refused', async () => {
            const ticket = await linkTicket(await unlist());
            const findViewById = tickets.findViewById;
            let release;
            const gate = new Promise((ok) => { release = ok; });
            let held = 0;
            const reached = new Promise((ok) => {
                // The ticket is read while it is still good, and the answer arrives after the link changed.
                tickets.findViewById = async (...args) => { const row = await findViewById(...args); if (++held === 2) ok(); await gate; return row; };
            });
            try {
                const ws = fakeSocket();
                const joining = broadcast.handleConnection(ws, {
                    url: `/ws/broadcast?streamId=${liveId}&role=viewer&vt=${encodeURIComponent(ticket)}`,
                    headers: {}, socket: { remoteAddress: '203.0.113.82' },
                });
                const offering = whepWith(ticket);
                await reached;
                assert.strictEqual((await call('POST', `/api/streams/agent/${id}/rotate-link`, { body: {} })).status, 200);
                release();
                await joining;
                const offer = await offering;
                assert.strictEqual(ws.closed && ws.closed.code, 4003, 'the socket is refused');
                assert.strictEqual(broadcast.clients.has(ws), false);
                assert.strictEqual(offer.status, 401, 'the WHEP offer is refused');
                assert.strictEqual(offer.error, 'invalid_ticket');
                assert.ok(![...whep.sessions.values()].some((s) => s.admission && s.admission.via === 'link'), 'and leaves no session behind');
            } finally {
                tickets.findViewById = findViewById;
                release();
            }
        });
        await check('a WHEP session from an older release (no admission) counts as a guest', async () => {
            const owner = await watch(await ownerTicket());
            whep.sessions.get(owner.w.resource).admission = undefined;
            await setVisibility('private');
            assert.strictEqual(whep.sessions.has(owner.w.resource), false, 'the session is gone');
            assert.strictEqual(owner.w.transport.closed, true);
        });
        await check('a share taken back ends a WHEP-only session from an older release, its ticket run out', async () => {
            await setVisibility('private');
            shared.add(SID.bob);
            const w = await whepWith(await shareTicket(SID.bob));
            assert.strictEqual(w.status, 201, w.error);
            // Carried over from the release before (no admission); a WHEP player renews nothing, so its ticket ran out.
            whep.sessions.get(w.resource).admission = undefined;
            await db.run("UPDATE agent_view_tickets SET expires_at = now() - interval '1 second' WHERE managed_stream_id = ? AND subject = ?", [msid, SID.bob]);
            shared.delete(SID.bob);
            await tickets.expireEndedShares(await service.getByManagedStreamId(msid));
            assert.strictEqual(whep.sessions.has(w.resource), false, 'the older session is gone');
            assert.strictEqual(w.transport.closed, true, 'its transport is closed');
        });
        await check('a share taken back closes its viewers when the tickets cannot be expired, and the ticket left running lets nobody back', async () => {
            await setVisibility('private');
            shared.add(SID.bob);
            const ticket = await shareTicket(SID.bob);
            const bob = await watch(ticket);
            shared.delete(SID.bob);
            const run = db.run;
            db.run = async (sql, ...rest) => { if (/UPDATE agent_view_tickets/.test(sql)) throw new Error('pool timeout'); return await run(sql, ...rest); };
            try {
                await assert.rejects(tickets.expireEndedShares(await service.getByManagedStreamId(msid)), /pool timeout/, 'the failure is still told');
            } finally { db.run = run; }
            assertClosed(bob, 'expiry failed');
            assert.ok(await tickets.findViewById(ticket, msid), 'the ticket is still running (its expiry failed)');
            const again = await socketWith(ticket);
            assert.strictEqual(again.closed && again.closed.code, 4003, `the socket is refused (${JSON.stringify(again.closed)})`);
            const offer = await whepWith(ticket);
            assert.strictEqual(offer.status, 401, 'the WHEP offer is refused');
        });
        await check('a share taken back closes its viewers when the tickets cannot be read', async () => {
            await setVisibility('private');
            shared.add(SID.bob);
            const bob = await watch(await shareTicket(SID.bob));
            shared.delete(SID.bob);
            const all = db.all;
            db.all = async (sql, ...rest) => { if (/agent_view_tickets/.test(sql)) throw new Error('pool timeout'); return await all(sql, ...rest); };
            try {
                await assert.rejects(tickets.expireEndedShares(await service.getByManagedStreamId(msid)), /pool timeout/, 'the failure is still told');
            } finally { db.all = all; }
            assertClosed(bob, 'read failed');
        });
        await check('a stranger let in while the sharing system still said "everyone" goes once the switch to private is saved', async () => {
            await setVisibility('public');
            // The sharing system's answer as openvibe-sdk/share gives it: everyone while the audience is public or link.
            let audience = 'public';
            const canView = sharing.canView;
            const setAudience = sharing.setAudience;
            sharing.canView = async (ref, viewer) => ['public', 'link'].includes(audience) || shared.has(viewer && viewer.subject && viewer.subject.id);
            let release;
            const gate = new Promise((ok) => { release = ok; });
            let reached;
            const atGate = new Promise((ok) => { reached = ok; });
            sharing.setAudience = async (row, visibility) => { reached(); await gate; audience = sharing.audienceFor(visibility); };
            try {
                const put = call('PUT', `/api/streams/agent/${id}/visibility`, { body: { visibility: 'private' } });
                await atGate;
                // The row says private, the sharing system still says everyone: the page hands a stranger a share ticket.
                const read = await call('GET', `/api/streams/agent/${id}`, { as: CAT });
                assert.strictEqual(read.status, 200, JSON.stringify(read.data));
                const stranger = await watch(read.data.view_ticket);
                release();
                assert.strictEqual((await put).status, 200);
                assertClosed(stranger, 'the stranger');
            } finally {
                sharing.canView = canView;
                sharing.setAudience = setAudience;
                release();
            }
        });
    } finally {
        for (const { ws } of done) if (!ws.closed) ws.close(1000, 'test done');
        server.close();
    }

    if (failures) { quiet(`${failures} agent viewer closing check(s) failed`); process.exit(1); }
    quiet('agent streams (open viewers closed): ok');
    process.exit(0);
})().catch((e) => { quiet(e && e.stack || String(e)); process.exit(1); });
