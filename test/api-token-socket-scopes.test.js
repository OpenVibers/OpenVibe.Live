'use strict';
/**
 * An API token's scopes hold on Live's publishing sockets too (12-24). docs/api-tokens.md says any scope lets a token
 * read and a write needs the scope of its area, and that the retired `control` scope "lets a token read, nothing more".
 * REST kept that (auth.apiTokenAllows), but the two sockets that publish a picture took any hbt_ token of the owner:
 * an old control-only token, or a chat bot's `chat, read` token, could connect to /ws/broadcast as the broadcaster of
 * the owner's live stream (closing the real studio with "Replaced by new broadcaster") and to /ws/robotstreamer-publish.
 * Publishing is a stream write: an API token now needs `stream` for either, and a person's sign-in is unchanged.
 *
 *   node test/api-token-socket-scopes.test.js
 */
const assert = require('assert');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

process.env.NODE_ENV = 'test';

function fakeSocket() {
    const ws = new EventEmitter();
    ws.readyState = WebSocket.OPEN;
    ws.bufferedAmount = 0;
    ws.sent = [];
    ws.closed = null;
    ws.send = (m) => { ws.sent.push(JSON.parse(m)); };
    ws.close = (code, reason) => { ws.closed = { code, reason }; ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
    ws.ping = () => {};
    return ws;
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const OWNER = 9131;
    await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run(OWNER, 'socketscopes', 'socketscopes', 'socketscopes@x');
    await raw.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(OWNER);

    const control = await db.createApiToken(OWNER, 'Old robot bridge', ['control'], null);
    const chatBot = await db.createApiToken(OWNER, 'Chat bot', ['chat', 'read'], null);
    const streamer = await db.createApiToken(OWNER, 'Stream controller', ['read', 'stream'], null);

    const quiet = { log: console.log, warn: console.warn };
    console.log = () => {};
    console.warn = () => {};

    // ── 1. /ws/broadcast as the broadcaster ───────────────────────────────────
    const server = require('../server/streaming/broadcast-server');
    const openre = require('../server/openre/authority');
    const realGet = db.getStreamById;
    const realSlot = openre.slotById;
    const realRefuses = openre.refusesLiveIngest;
    const realHealth = server._startIngestHealth;
    let streamId = 913100;
    db.getStreamById = async (id) => ({ id, user_id: OWNER, is_live: 1, managed_stream_id: null });
    openre.slotById = async () => null;
    openre.refusesLiveIngest = async () => false;
    server._startIngestHealth = () => {};
    const broadcastAs = async (token) => {
        const id = ++streamId;
        const ws = fakeSocket();
        await server.handleConnection(ws, {
            url: `/ws/broadcast?streamId=${id}&role=broadcaster`,
            headers: { authorization: `Bearer ${token}` },
            socket: { remoteAddress: '203.0.113.31' },
        });
        const room = server.rooms.get(id);
        const accepted = !!(room && room.broadcaster === ws);
        if (accepted) ws.close(1000, 'test done');
        return { ws, accepted };
    };
    try {
        for (const [name, token] of [['control only', control.token], ['chat, read', chatBot.token]]) {
            const out = await broadcastAs(token);
            assert.strictEqual(out.accepted, false, `a ${name} token is not the broadcaster`);
            assert.strictEqual(out.ws.closed && out.ws.closed.code, 4003, `a ${name} token is refused with 4003`);
            assert.ok(/stream/.test(out.ws.closed.reason), `the refusal names the stream scope (${name})`);
        }
        const ok = await broadcastAs(streamer.token);
        assert.strictEqual(ok.accepted, true, 'a token with the stream scope still broadcasts');
        // Viewers are reads: any token, or none, may watch.
        const viewer = fakeSocket();
        await server.handleConnection(viewer, {
            url: `/ws/broadcast?streamId=${++streamId}&role=viewer`,
            headers: { authorization: `Bearer ${control.token}` },
            socket: { remoteAddress: '203.0.113.32' },
        });
        assert.strictEqual(viewer.closed, null, 'a control-only token may still watch');
        viewer.close(1000, 'test done');
    } finally {
        db.getStreamById = realGet;
        openre.slotById = realSlot;
        openre.refusesLiveIngest = realRefuses;
        server._startIngestHealth = realHealth;
    }

    // ── 2. /ws/robotstreamer-publish ──────────────────────────────────────────
    const rs = require('../server/integrations/robotstreamer-service');
    const realIntegration = rs.getIntegrationForStream;
    const realProxy = rs.publishProxy;
    db.getStreamById = async (id) => ({ id, user_id: OWNER, is_live: 1, managed_stream_id: null });
    let reached = 0;
    rs.getIntegrationForStream = async () => { reached++; return { enabled: 0 }; };
    const publishAs = async (token) => {
        reached = 0;
        let destroyed = false;
        const socket = { destroy: () => { destroyed = true; } };
        const handled = await rs.handleUpgrade({ url: `/ws/robotstreamer-publish?streamId=913199&token=${token}`, headers: {} }, socket, Buffer.alloc(0));
        assert.strictEqual(handled, true);
        return { destroyed, reached };
    };
    try {
        for (const [name, token] of [['control only', control.token], ['chat, read', chatBot.token]]) {
            const out = await publishAs(token);
            assert.strictEqual(out.destroyed, true, `a ${name} token's publish socket is closed`);
            assert.strictEqual(out.reached, 0, `a ${name} token never reaches the robot's integration`);
        }
        const ok = await publishAs(streamer.token);
        assert.strictEqual(ok.reached, 1, 'a token with the stream scope still reaches the integration');
    } finally {
        db.getStreamById = realGet;
        rs.getIntegrationForStream = realIntegration;
        rs.publishProxy = realProxy;
    }

    console.log = quiet.log;
    console.warn = quiet.warn;
    await raw.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(OWNER);
    console.log('api-token-socket-scopes: ok');
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
