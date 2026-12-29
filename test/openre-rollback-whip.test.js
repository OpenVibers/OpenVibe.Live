'use strict';

// Legitimate owner encoders use the real WHIP offer handler. The SFU, chat destination and SSE output
// are in-process fixtures; no encoder, production stream or provider is contacted.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
process.env.NODE_ENV = 'test';
process.env.INDEXNOW_KEY = '';
const db = require('../server/db/database');
const authority = require('../server/openre/authority');
const openre = require('../server/openre/openre-client');
const firstMedia = require('../server/streaming/first-media');
const sfu = require('../server/streaming/webrtc-sfu');
const whip = require('../server/streaming/whip-handler');
const live = require('../server/streaming/live-events');
const delivery = require('../server/chat/chat-delivery');

const fingerprint = Array(32).fill('AA').join(':');
const offer = [
    'v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0',
    'a=group:BUNDLE 0', 'a=setup:actpass', 'a=fingerprint:sha-256 ' + fingerprint,
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0', 'a=mid:0',
    'a=rtpmap:111 opus/48000/2', 'a=sendonly', 'a=rtcp-mux',
    'a=ssrc:12345 cname:whip-rollback-fixture', '',
].join('\r\n');

let producer;
function fakeSfu() {
    sfu.ready = true;
    sfu.getOrCreateRoom = async (id) => {
        const room = {
            router: { rtpCapabilities: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2 }] } },
            transports: new Map(), producers: new Map(),
        };
        sfu.rooms.set(id, room);
        return room;
    };
    sfu.createTransport = async (id, peer) => {
        const transport = Object.assign(new EventEmitter(), {
            iceParameters: { usernameFragment: 'fixture', password: 'fixture-loopback-only' },
            iceCandidates: [],
            dtlsParameters: { fingerprints: [{ algorithm: 'sha-256', value: fingerprint }] },
            async produce({ kind, rtpParameters }) {
                producer = Object.assign(new EventEmitter(), {
                    id: 'fixture-producer', kind, rtpParameters, enableTraceEvent() {},
                    close() { this.emit('transportclose'); },
                });
                return producer;
            },
            close() {},
        });
        sfu.rooms.get(id).transports.set(`${peer}-fixture-transport`, transport);
        return { id: 'fixture-transport' };
    };
    sfu.connectTransport = async () => {};
    sfu.closeRoom = id => sfu.rooms.delete(id);
}

function response() {
    return {
        statusCode: 200, body: null, headers: {},
        status(code) { this.statusCode = code; return this; },
        set(name, value) { Object.assign(this.headers, typeof name === 'object' ? name : { [name]: value }); return this; },
        json(payload) { return this.send(payload); },
        send(payload) { this.body = payload; return this; },
        end(payload) { return this.send(payload); },
    };
}

async function run() {
    await db.initDb();
    await db.run("INSERT INTO users (id, username, display_name, role) OVERRIDING SYSTEM VALUE VALUES (701, 'rollback-fixture', 'Rollback Fixture', 'streamer')");
    fakeSfu();
    require('../server/indexnow-notify').pingStreamStarted = () => {};
    require('../server/streaming/live-global').schedule = () => {};
    require('../server/streaming/recorder').isFinalizingStream = () => true;
    require('../server/report').createReportClient = () => ({ sendStream: async () => {} });
    require('../server/streaming/calls-authority').removeStreamChannel = async () => {};

    const lines = [], resumeCards = [], messages = [], lifecycle = [];
    const listener = new EventEmitter();
    listener.headers = {};
    live.subscribe(listener, { writeHead() {}, write(data) {
        if (data.startsWith('event: stream-live\n')) messages.push(JSON.parse(data.split('\ndata: ')[1]));
    } });
    delivery.message = message => { lines.push(message); return message; };
    delivery.event = (_target, event) => { resumeCards.push(event); return { ok: true, id: 'fixture-resume-ack' }; };
    delivery.after = (_result, callback) => callback?.();
    db.onStreamLifecycle((kind, id) => { lifecycle.push([kind, Number(id)]); });
    const channel = await db.ensureChannel(701);
    const nearestDate = new Date(Date.now() - 5000).toISOString().slice(0, 19).replace('T', ' ');
    try {
        for (const rollback of ['slot-switch', 'config-off', 'config-off-resume']) {
            let configured = true;
            openre.enabled = () => configured;
            const key = require('node:crypto').randomBytes(20).toString('hex');
            const slot = (await db.createManagedStream({
                user_id: 701, channel_id: channel.id, title: rollback, protocol: 'webrtc', stream_key: key,
            })).lastInsertRowid;
            await db.run("UPDATE managed_streams SET ingest_authority = 'openre' WHERE id = ?", [slot]);
            const resume = rollback === 'config-off-resume';
            let prev, previousEnd;
            if (resume) {
                // The source's last real part stopped one minute ago. The later empty reservation's
                // created_at predates that end; only the real native payload clock can join correctly.
                const sourceStop = previousEnd = new Date(Date.now() - 60000).toISOString();
                const sourceStart = new Date(Date.now() - 120000).toISOString();
                prev = Number((await db.createStream({
                    user_id: 701, channel_id: channel.id, managed_stream_id: slot, title: 'Previous publisher', protocol: 'webrtc',
                })).lastInsertRowid);
                await db.run(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision, started_at, ended_at)
                    VALUES ('ses_01J000000000000000000000ZX', ?, ?, 'ended', 2, ?, ?)`, [slot, prev, sourceStart, sourceStop]);
                await db.endStream(prev, 'ingest_ended');
                await db.run('UPDATE streams SET ended_at = ?, started_at = ?, created_at = ? WHERE id = ?',
                    [sourceStop, sourceStart, sourceStart, prev]);
            }
            const id = Number((await db.createStream({
                user_id: 701, channel_id: channel.id, managed_stream_id: slot,
                title: rollback, protocol: 'webrtc', awaitOpenrePublication: true,
            })).lastInsertRowid);
            const reservedAt = resume ? new Date(Date.now() - 3 * 60000).toISOString() : nearestDate;
            await db.run('UPDATE streams SET started_at = ?, created_at = ?, last_heartbeat = ? WHERE id = ?',
                [reservedAt, reservedAt, nearestDate, id]);
            if (rollback === 'slot-switch') assert.equal((await authority.setAuthority(slot, 'live')).status, 200);
            else configured = false; // Equivalent to OPENRE_URL off; persisted slot authority stays openre.

            const res = response();
            await whip.handleWhipPost({
                params: { streamId: key }, headers: { authorization: `Bearer ${key}` },
                body: offer, protocol: 'https', query: {}, get: name => name === 'host' ? 'fixture.invalid' : undefined,
            }, res);
            assert.equal(res.statusCode, 201, `${rollback} owner is served by native WHIP`);
            assert.match(res.body, /m=audio 9/);
            assert.ok(whip.sessions.size && [...whip.sessions.values()].some(session => Number(session.streamId) === id));
            assert.ok(!messages.some(message => message.stream_id === id), 'negotiation does not announce a broadcast');
            const emit = bytes => producer.emit('trace', {
                type: 'rtp', direction: 'in', info: { rtpPacket: { payloadType: 111, payloadSize: bytes } },
            });
            emit(0);
            assert.equal((await db.getStreamById(id)).media_seen_at, null);
            emit(80);
            emit(80);
            const deadline = Date.now() + 8000;
            const liveLines = () => lines.filter(line => line.stream_id === id && line.metadata.kind === 'live_link');
            while (Date.now() < deadline && (!firstMedia._noted.has(id) || !(resume ? resumeCards.length : liveLines().length))) await sleep(25);
            const announced = messages.filter(message => message.stream_id === id);
            assert.equal(announced.length, 1, `${rollback} first native payload must announce the reused reservation once`);
            assert.equal(announced[0].repeat, resume);
            assert.equal(liveLines().length, resume ? 0 : 1);
            assert.equal(resumeCards.length, resume ? 1 : 0);
            assert.deepEqual(lifecycle.filter(([, streamId]) => streamId === id), [['started', id]]);
            const published = await db.getStreamById(id);
            assert.equal(Number(published.broadcast_id), prev || id);
            assert.equal(published.started_at, published.media_seen_at, "the reservation is timed from actual native media");
            // One instant: the card's gap is read from the reservation's publication, the stream's start from its media.
            const reservation = await db.get('SELECT published_at FROM stream_openre_reservations WHERE stream_id = ?', [id]);
            assert.equal(reservation.published_at, published.media_seen_at, 'native media publishes the reservation when it was stamped');
            assert.notEqual(published.started_at, reservedAt);
            if (resume) {
                const actualPublication = new Date(published.media_seen_at.replace(' ', 'T') + 'Z');
                assert.equal(resumeCards[0].gap_s, Math.round((actualPublication - new Date(previousEnd)) / 1000),
                    'quiet card uses the actual publication gap');
            }
            await whip.endSessionsForStream(id, 'fixture_cleanup');
            for (const [resource, session] of whip.sessions) if (Number(session.streamId) === id) whip.sessions.delete(resource);
            await db.endStream(id, 'streamer');
            assert.deepEqual(lifecycle.filter(([, streamId]) => streamId === id), [['started', id], ['ended', id]]);
        }
    } finally {
        listener.emit('close');
        await globalThis.__ovLiveTestDbClose?.();
    }
}

const log = console.log;
console.log = (...a) => { if (!/^\[(?:WHIP|DB)\]/.test(String(a[0]))) log(...a); };
run().then(() => log('OpenRestream rollback: first native WHIP payload releases SSE, Chat and Events once')).catch(err => {
    console.error(err.stack || err); process.exitCode = 1;
});
