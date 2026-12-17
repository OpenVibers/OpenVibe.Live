'use strict';

/* HTTP negotiation through the production WHIP handlers, with real persisted agent tickets and
 * an in-memory SFU. The scoped Location is a capability URL; never print its random resource ID. */
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.INDEXNOW_KEY = '';
const db = require('../server/db/database');
const service = require('../server/agent-streams/service');
const tickets = require('../server/agent-streams/tickets');
const sfu = require('../server/streaming/webrtc-sfu');
const whip = require('../server/streaming/whip-handler');

const fp = Array(32).fill('AA').join(':');
const offer = [
    'v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0',
    'a=group:BUNDLE 0', 'a=setup:actpass', 'a=fingerprint:sha-256 ' + fp,
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0', 'a=mid:0',
    'a=rtpmap:111 opus/48000/2', 'a=sendonly', 'a=rtcp-mux',
    'a=ssrc:12345 cname:whip-loopback-fixture', '',
].join('\r\n');

function fakeSfu() {
    sfu.ready = true;
    sfu.getOrCreateRoom = async (id) => {
        const room = {
            router: { rtpCapabilities: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2 }] } },
            transports: new Map(),
            producers: new Map(),
        };
        sfu.rooms.set(id, room);
        return room;
    };
    sfu.createTransport = async (id, peer) => {
        const transport = Object.assign(new EventEmitter(), {
            iceParameters: { usernameFragment: 'fixture', password: 'fixture-loopback-only' },
            iceCandidates: [],
            dtlsParameters: { fingerprints: [{ algorithm: 'sha-256', value: fp }] },
            async produce({ kind, rtpParameters }) {
                return Object.assign(new EventEmitter(), { id: 'fixture-producer', kind, rtpParameters, close() {} });
            },
            close() {},
        });
        sfu.rooms.get(id).transports.set(`${peer}-fixture-transport`, transport);
        return { id: 'fixture-transport' };
    };
    sfu.connectTransport = async () => {};
    sfu.closeRoom = (id) => sfu.rooms.delete(id);
}

async function run() {
    await db.initDb();
    const raw = db.getDb();
    for (const [id, username] of [[1, 'owner-one'], [2, 'owner-two']]) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role)
            OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(id, username, username, `${username}@example.invalid`);
    }
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (1, 'network', '1', ?), (2, 'network', '2', ?)")
        .run('usr_01JAB2C3D4E5F6G7H8J9K0MNA1', 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2');
    const make = async (id) => service.create({
        user: await db.getUserById(id), title: 'Loopback WHIP fixture',
        task: { source: 'node', ref: `fixture-${id}`, title: 'Work' }, visibility: 'public',
    });
    const own = await make(1);
    const other = await make(2);
    // Avoid the delayed media recorder launch in createAgentSession; exercise the same
    // authenticated offer against a known live session with a different (numeric) storage ID.
    const internal = (await db.createStream({ user_id: 1, managed_stream_id: own.managed_stream_id, title: 'Fixture', protocol: 'webrtc' })).lastInsertRowid;
    const ownerTicket = await tickets.issuePublish(own.managed_stream_id);
    const otherTicket = await tickets.issuePublish(other.managed_stream_id);
    fakeSfu();
    require('../server/streaming/recorder').isFinalizingStream = () => true;
    require('../server/report').createReportClient = () => ({ sendStream: async () => {} });
    require('../server/streaming/calls-authority').removeStreamChannel = async () => {};

    const app = express();
    app.use('/whip', whip.whipCors);
    // Same routes and body parsers as server/index.js, using the production request handlers.
    app.post('/whip/agent/:id', express.text({ type: 'application/sdp', limit: '64kb' }), whip.handleAgentWhipPost);
    app.patch('/whip/agent/:id/:resourceId', express.text({ type: 'application/trickle-ice-sdpfrag', limit: '16kb' }), whip.handleAgentWhipPatch);
    app.delete('/whip/agent/:id/:resourceId', whip.handleAgentWhipDelete);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const request = (method, path, ticket, body, type) => fetch(origin + path, {
        method, redirect: 'manual', headers: {
            ...(ticket ? { Authorization: `Bearer ${ticket}` } : {}),
            ...(type ? { 'Content-Type': type } : {}),
        }, body,
    });
    const patchType = 'application/trickle-ice-sdpfrag';
    try {
        const postPath = `/whip/agent/${own.public_id}`;
        const deniedPost = await request('POST', postPath, otherTicket.ticket, offer, 'application/sdp');
        assert.equal(deniedPost.status, 401);
        assert.equal(deniedPost.headers.get('x-whip-error'), 'invalid_ticket');

        const accepted = await request('POST', postPath, ownerTicket.ticket, offer, 'application/sdp');
        assert.equal(accepted.status, 201);
        assert.match(accepted.headers.get('content-type'), /application\/sdp/);
        assert.match(accepted.headers.get('access-control-expose-headers'), /Location/i);
        assert.match(await accepted.text(), /m=audio 9/);
        const location = new URL(accepted.headers.get('location'));
        assert.ok(location.origin === origin && location.pathname.startsWith(postPath + '/'), '201 Location must use original origin and public agent ID');
        assert.ok(!location.search && !location.hash, 'the resource URL does not carry a bearer token');
        const resource = location.pathname.split('/').at(-1);
        assert.ok(whip.sessions.has(resource), 'successful POST registered a resource');

        for (const pathId of [other.public_id, String(internal)]) {
            const route = `/whip/agent/${pathId}/${resource}`;
            for (const method of ['PATCH', 'DELETE']) {
                const reply = await request(method, route, otherTicket.ticket, method === 'PATCH' ? '' : undefined, method === 'PATCH' ? patchType : undefined);
                assert.equal(reply.status, 404);
                assert.equal(reply.headers.get('x-whip-error'), 'session_not_found');
                assert.ok(whip.sessions.has(resource), 'mismatched selector cannot mutate or remove the session');
            }
        }

        const patched = await request('PATCH', location.pathname, ownerTicket.ticket, '', patchType);
        assert.equal(patched.status, 204);
        assert.ok(whip.sessions.has(resource));
        assert.equal((await request('DELETE', location.pathname, ownerTicket.ticket)).status, 200);
        assert.ok(!whip.sessions.has(resource));
        assert.equal((await request('PATCH', location.pathname, ownerTicket.ticket, '', patchType)).status, 404);
        assert.equal((await service.getByManagedStreamId(own.managed_stream_id)).state, 'ended');
        assert.equal((await service.getByManagedStreamId(other.managed_stream_id)).state, 'idle');
    } finally {
        await whip.endSessionsForStream(internal, 'fixture_cleanup');
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await globalThis.__ovLiveTestDbClose?.();
    }
}

// The handler logs resource IDs for operators. This test never prints them in its output.
const log = console.log;
console.log = (...a) => { if (!/^\[(?:WHIP|DB)\]/.test(String(a[0]))) log(...a); };
run().then(() => log('agent WHIP Location: issued resource round-trips and selectors stay scoped')).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
});
