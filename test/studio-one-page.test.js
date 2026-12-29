'use strict';
/**
 * One studio page holds a stream (server/streaming/broadcast-server.js STUDIO_ELSEWHERE_CODE, docs/broadcasting.md
 * "One page holds a stream"): the server's rules, with real sockets on /ws/broadcast.
 *
 *   - a connect a person pressed for (&take=1) takes the stream over; the page that had it hears 4010;
 *   - an automatic reconnect of another page, while the holder is there, is refused with 4011 and changes nothing;
 *   - the same page connecting again (a network change) replaces itself;
 *   - a holder that is gone (closed) or silent past the ping is replaced by an automatic reconnect, as before;
 *   - a page from before this (no page id) replaces the holder, as before;
 *   - a duel (more than 4 takeovers in 30 s): the page last pressed in keeps the stream, and the server says so once.
 *
 *   node test/studio-one-page.test.js
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');

const auth = require('../server/auth/auth');
auth.authenticateWs = async (token) => (token ? { id: 3, username: 'studio-fixture', role: 'streamer' } : null);
const db = require('../server/db/database');
db.getStreamById = async (id) => ({ id, user_id: 3, is_live: 1, managed_stream_id: null, protocol: 'webrtc' });
db.endStream = async () => {};
const openre = require('../server/openre/authority');
openre.slotById = async () => null;
openre.refusesLiveIngest = async () => false;
const history = require('../server/streaming/stream-history');
history.broadcasterBack = async () => {};
history.broadcasterLeft = () => {};

const broadcast = require('../server/streaming/broadcast-server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const lines = [];
const log = console.log;
console.log = (...a) => { lines.push(a.join(' ')); };

let base;
/** A studio socket: `first` is 'welcome' or the close code it got first, `closed` its close code. */
function studio(streamId, { page, take } = {}) {
    const q = `streamId=${streamId}&role=broadcaster&token=t${page ? `&page=${page}` : ''}${take ? '&take=1' : ''}`;
    const ws = new WebSocket(`${base}/ws/broadcast?${q}`);
    const s = { ws };
    s.closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
    s.first = new Promise((resolve) => {
        ws.on('message', (d) => { if (JSON.parse(String(d)).type === 'welcome') resolve('welcome'); });
        ws.on('close', (code) => resolve(code));
        ws.on('error', () => {});
    });
    return s;
}
const holder = (streamId) => broadcast.clients.get(broadcast.rooms.get(streamId)?.broadcaster)?.page;

(async () => {
    const server = http.createServer();
    broadcast.init(server);
    server.on('upgrade', (req, socket, head) => { if (!broadcast.handleUpgrade(req, socket, head)) socket.destroy(); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `ws://127.0.0.1:${server.address().port}`;
    const A = 'page-aaaaaaaa', B = 'page-bbbbbbbb', C = 'page-cccccccc', D = 'page-dddddddd';
    try {
        // Go live on page A.
        const a1 = studio(7, { page: A, take: true });
        assert.equal(await a1.first, 'welcome');
        assert.equal(holder(7), A);

        // Page B reconnects by itself (it woke up from the background): refused, A goes on untouched.
        const b1 = studio(7, { page: B });
        assert.equal(await b1.first, 4011, 'an automatic reconnect of another page is refused with its own code');
        assert.equal(lines.filter((l) => /stream 7: a studio page reconnected by itself while another page holds the stream: refused \(4011\)/.test(l)).length, 1, 'and the server says so');
        await sleep(100);
        assert.equal(a1.ws.readyState, WebSocket.OPEN, 'the page holding the stream keeps its socket');
        assert.equal(holder(7), A);

        // B presses Resume: it takes the stream over, and A hears 4010.
        const b2 = studio(7, { page: B, take: true });
        assert.equal(await b2.first, 'welcome');
        assert.equal(await a1.closed, 4010, 'the older page is told it was replaced');
        assert.equal(holder(7), B);

        // A reconnects by itself: refused, B untouched.
        const a2 = studio(7, { page: A });
        assert.equal(await a2.first, 4011);
        await sleep(100);
        assert.equal(b2.ws.readyState, WebSocket.OPEN);

        // B's network changed: the same page connecting again replaces itself.
        const b3 = studio(7, { page: B });
        assert.equal(await b3.first, 'welcome', 'the same page always replaces itself');
        assert.equal(await b2.closed, 4010);
        assert.equal(holder(7), B);

        // A page from before this change (no page id) behaves as today: it replaces the holder.
        const old = studio(7);
        assert.equal(await old.first, 'welcome', 'a page without an id replaces the holder, as before');
        assert.equal(await b3.closed, 4010);
        assert.equal(holder(7), '');

        // The holder is gone (closed): an automatic reconnect of another page takes the stream back.
        old.ws.close();
        await sleep(150);
        const c1 = studio(7, { page: C });
        assert.equal(await c1.first, 'welcome', 'nobody holds it: an automatic reconnect takes it, as before');
        assert.equal(holder(7), C);

        // The holder is silent past the ping (a frozen page whose socket the server has not dropped yet): the same.
        broadcast.rooms.get(7).broadcaster._heardAt = Date.now() - 60000;
        const d1 = studio(7, { page: D });
        assert.equal(await d1.first, 'welcome', 'a holder silent past the ping holds nothing');
        assert.equal(await c1.closed, 4010);
        assert.equal(holder(7), D);
        d1.ws.close();

        // A duel on stream 8: a page that presses and an old page (no id) that takes the stream back every time.
        const P = 'page-pppppppp';
        const sockets = [];
        let p = studio(8, { page: P, take: true });
        assert.equal(await p.first, 'welcome');
        sockets.push(p);
        let takeovers = 0;
        for (let i = 0; i < 3; i++) {
            const o = studio(8);
            assert.equal(await o.first, 'welcome', 'before the duel an old page replaces as today');
            sockets.push(o);
            p = studio(8, { page: P, take: true });
            assert.equal(await p.first, 'welcome');
            sockets.push(p);
            takeovers += 2;
        }
        assert.equal(takeovers, 6);
        const said = lines.filter((l) => /took the stream from each other/.test(l)).length;
        assert.equal(said, 0, 'no duel line yet: every takeover so far was allowed');
        // More than 4 takeovers in 30 s: the old page's next try is refused, the pressed page keeps the stream.
        const o1 = studio(8);
        assert.equal(await o1.first, 4011, 'in a duel, the page last pressed in keeps the stream');
        const o2 = studio(8);
        assert.equal(await o2.first, 4011);
        await sleep(100);
        assert.equal(p.ws.readyState, WebSocket.OPEN, 'and its socket stays');
        assert.equal(holder(8), P);
        const duel = lines.filter((l) => /stream 8: two studio pages took the stream from each other/.test(l));
        assert.equal(duel.length, 1, `one line for the duel: ${JSON.stringify(duel)}`);
        assert.equal(lines.filter((l) => /stream 8: .*refused/.test(l)).length, 0, 'and no other');
        // The pressed page connecting again still replaces itself, and a press of any page still takes over.
        const p2 = studio(8, { page: P });
        assert.equal(await p2.first, 'welcome');
        const q = studio(8, { page: 'page-qqqqqqqq', take: true });
        assert.equal(await q.first, 'welcome', 'a press is a person: it takes the stream, duel or not');
        assert.equal(holder(8), 'page-qqqqqqqq');
        for (const s of [...sockets, p2, q]) s.ws.close();
    } finally {
        console.log = log;
        broadcast.close();
        server.close();
    }
    console.log('studio-one-page: ok');
    process.exit(0);
})().catch((err) => { console.log = log; console.error(err); process.exit(1); });
