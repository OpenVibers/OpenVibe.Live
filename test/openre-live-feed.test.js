'use strict';

// The one feed (one-system plan, step 4; OpenRestream POST /api/v1/live-feeds): a person who restreams through
// OpenRestream (LIVE_RESTREAM_BY, users.restream_by) hands a WebRTC stream on the media plane over as plain RTP and
// Live starts no FFmpeg for it; everybody else, and a stream that cannot be handed over, restreams as before.
// The media plane is a stand-in with the SFU's plain-consumer calls; OpenRestream is a stand-in of the two calls.

const assert = require('assert');

process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_RESTREAM_BY;

const SUBJECT = 'usr_01J0000000000000000000000F';

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (901, 'moved', 'Moved', 'x'), (902, 'stays', 'Stays', 'x')").run();
    await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (901, 'network', '91', '${SUBJECT}')`).run();
    const slot = (await db.createManagedStream({ user_id: 901, title: 'Studio', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'slotkey901' })).lastInsertRowid;
    const slot2 = (await db.createManagedStream({ user_id: 902, title: 'Studio', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'slotkey902' })).lastInsertRowid;
    const live = async (uid, ms, protocol = 'webrtc') => Number((await d.prepare('INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, \'On\', ?, 1, now()) RETURNING id').get(uid, ms, protocol)).id);
    for (const [uid, ms] of [[901, slot], [902, slot2]]) {
        await d.prepare("INSERT INTO restream_destinations (user_id, platform, name, server_url, stream_key, enabled, auto_start, managed_stream_id) VALUES (?, 'twitch', 'Twitch', 'rtmp://live.twitch.tv/app', 'k', 1, 1, ?)").run(uid, ms);
    }

    // The plane: plain consumers made without an address, connected and resumed later.
    const plain = new Map();
    let onPlane = true, producers = { video: { id: 'pv' }, audio: { id: 'pa' } }, seq = 0;
    const sfu = {
        planeCan: (what) => onPlane && what === 'plain',
        findProducerByKind: (_room, kind) => producers[kind] || null,
        async createPlainConsumer(roomId, producerId, ip, port, rtcpPort, opts) {
            assert.strictEqual(ip, null, 'made without an address');
            assert.strictEqual(opts.paused, true, 'paused until it has one');
            const kind = producerId === 'pv' ? 'video' : 'audio';
            const t = { transportId: `t${++seq}`, kind, rtpParameters: { mid: kind === 'video' ? '0' : '1', codecs: [{ mimeType: kind === 'video' ? 'video/VP8' : 'audio/opus', payloadType: 100 + seq }], encodings: [{ ssrc: 1000 + seq }], rtcp: { cname: 'x' } } };
            plain.set(t.transportId, { roomId, kind, to: null, paused: true, tag: opts.appData });
            return t;
        },
        async connectPlainConsumer(_room, id, ip, port, rtcpPort) { plain.get(id).to = { ip, port, rtcpPort }; return true; },
        async setPlainConsumerPaused(_room, id, paused) { plain.get(id).paused = paused; },
        hasPlainConsumer: (_room, id) => plain.has(id),
        closePlainConsumer: (_room, id) => plain.delete(id),
        async tagPlainTransport(_room, id, appData) { Object.assign(plain.get(id).tag, appData); },
    };
    const feed = require('../server/openre/live-feed');
    Object.assign(feed.settings, { sfu, retryMs: 20, audioWaitMs: 0 });

    // OpenRestream: answers in order, then a new session on its ports.
    const client = require('../server/openre/openre-client');
    const calls = [], answers = [];
    let sessions = 0;
    const problem = (status, code) => Object.assign(new Error(code), { status, code });
    client.announceFeed = async (body, { subject }) => {
        calls.push({ announce: body, subject });
        const next = answers.shift();
        if (next instanceof Error) throw next;
        const sid = next || `ses_${++sessions}`;
        return { status: next ? 200 : 201, feed: { session_id: sid, video: { ip: '127.0.0.1', port: 41000, rtcp_port: 41001 }, audio: { ip: '127.0.0.1', port: 41002, rtcp_port: 41003 } } };
    };
    client.endSession = async (id, { reason }) => { calls.push({ end: id, reason }); };

    const restreams = require('../server/streaming/restream-manager');
    const startedByLive = [];
    restreams.startRestream = async (streamId, dest) => { startedByLive.push([streamId, dest.user_id]); };
    const restreamBy = require('../server/openre/restream-by');

    // Off (the default): users.restream_by is not read, everybody restreams through Live.
    await d.prepare("UPDATE users SET restream_by = 'openre' WHERE id = 901").run();
    const s1 = await live(901, slot);
    await restreams.autoStartForStream(s1, 901, { protocol: 'webrtc' });
    assert.deepStrictEqual([startedByLive, calls.length], [[[s1, 901]], 0]);
    process.env.LIVE_RESTREAM_BY = 'nonsense';
    assert.strictEqual(await restreamBy.restreamBy(901), 'live', 'a typo is the default');
    await restreams.stopAllForStream(s1);
    startedByLive.length = 0;
    console.log('  ✓ switch off: Live restreams, as before');

    // person: only people marked openre; openre: everybody but people kept on live.
    process.env.LIVE_RESTREAM_BY = 'person';
    assert.deepStrictEqual([await restreamBy.restreamBy(901), await restreamBy.restreamBy(902)], ['openre', 'live']);
    process.env.LIVE_RESTREAM_BY = 'openre';
    assert.strictEqual(await restreamBy.restreamBy(902), 'openre');
    await d.prepare("UPDATE users SET restream_by = 'live' WHERE id = 902").run();
    assert.strictEqual(await restreamBy.restreamBy(902), 'live');
    process.env.OPENRE_URL = '';
    assert.strictEqual(await restreamBy.restreamBy(901), 'live', 'OpenRestream not configured: Live');
    process.env.OPENRE_URL = 'http://127.0.0.1:9';
    process.env.LIVE_RESTREAM_BY = 'person';
    console.log('  ✓ person by person, then everybody but those kept on Live');

    // A person on OpenRestream: one feed, no FFmpeg; a person on Live in the same run keeps Live's restream.
    const s2 = await live(901, slot), s3 = await live(902, slot2);
    await restreams.autoStartForStream(s2, 901, { protocol: 'webrtc' });
    await restreams.autoStartForStream(s3, 902, { protocol: 'webrtc' });
    assert.deepStrictEqual(startedByLive, [[s3, 902]], 'no FFmpeg for the person on OpenRestream');
    assert.deepStrictEqual(calls, [{ announce: { live_slot_id: String(slot), live_stream_id: String(s2), codecs: {
        video: { mid: '0', codecs: [{ mimeType: 'video/VP8', payloadType: 101 }], headerExtensions: [], encodings: [{ ssrc: 1001 }], rtcp: { cname: 'x' } },
        audio: { mid: '1', codecs: [{ mimeType: 'audio/opus', payloadType: 102 }], headerExtensions: [], encodings: [{ ssrc: 1002 }], rtcp: { cname: 'x' } } } }, subject: SUBJECT }]);
    assert.deepStrictEqual([...plain.values()].map((p) => [p.kind, p.to.port, p.paused]), [['video', 41000, false], ['audio', 41002, false]]);
    // Tagged for the next Live (webrtc-sfu.js _adoptPlane): the stream, the session and its kinds.
    assert.deepStrictEqual([...plain.values()].map((p) => p.tag.openreFeed), ['video', 'audio'].map((kind) => ({ streamId: s2, sessionId: 'ses_1', kinds: ['video', 'audio'], kind })));
    assert.deepStrictEqual(feed.list().map((f) => [f.stream_id, f.state, f.session_id]), [[s2, 'fed', 'ses_1']]);
    await restreams.resumeForStream(s2, 901, { protocol: 'webrtc' });
    assert.strictEqual(calls.length, 1, 'a studio reconnect while the feed runs announces nothing again');
    console.log('  ✓ a person on OpenRestream hands over one feed; Live starts no FFmpeg for them');

    // The end of the stream closes the consumers and ends the session there.
    restreams.stopAllForStream(s2);
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual([plain.size, calls.at(-1), feed.list().length], [0, { end: 'ses_1', reason: 'stream_ended' }, 0]);
    console.log('  ✓ the stream ends: consumers closed, the session there ended');

    // The stream ends while its hand-over is still looking things up: nothing is announced, no consumer is made, no FFmpeg starts.
    calls.length = 0;
    startedByLive.length = 0;
    const s2b = await live(901, slot);
    const starting = restreams.autoStartForStream(s2b, 901, { protocol: 'webrtc' });
    restreams.stopAllForStream(s2b);
    await starting;
    const s2c = await live(901, slot), direct = feed.start(s2c);
    await feed.stop(s2c);
    assert.strictEqual(await direct, 'busy');
    assert.deepStrictEqual([calls, startedByLive, plain.size, feed.list()], [[], [], 0, []]);
    console.log('  ✓ a stream that ends while its feed is starting: nothing goes out');

    // A session OpenRestream kept from before (Live restarted): ended, then a new one with these parameters.
    calls.length = 0;
    answers.push('ses_old');
    const s4 = await live(901, slot);
    assert.strictEqual(await feed.start(s4), 'fed');
    assert.deepStrictEqual(calls.map((c) => c.end || (c.announce && 'announce')), ['announce', 'ses_old', 'announce']);
    // A new OpenRestream worker takes the feed over: announced again on new consumers.
    const before = [...plain.keys()];
    assert.strictEqual(feed.move(s4, { sessionId: 'ses_new_gen' }), true);
    answers.push('ses_new_gen');
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(before.every((id) => !plain.has(id)) && plain.size === 2, 'the old consumers closed, new ones made');
    assert.strictEqual(feed.list()[0].state, 'fed');
    assert.strictEqual(feed.move(99999, { sessionId: 'x' }), false, 'a stream Live does not feed');
    // The studio reconnects on a new producer: the old consumers closed with it, so the feed starts over.
    plain.clear();
    calls.length = 0;
    assert.strictEqual(await feed.start(s4), 'fed');
    assert.deepStrictEqual(calls.map((c) => c.end || (c.announce && 'announce')), ['ses_3', 'announce']);
    assert.strictEqual(feed.list()[0].session_id, 'ses_4');
    await feed.stop(s4);
    console.log('  ✓ a kept session, a worker hand-over and a new producer each start the feed over');

    // No destination on there: nothing is sent. OpenRestream away for a moment: tried again.
    calls.length = 0;
    const s5 = await live(901, slot);
    answers.push(problem(409, 'openre.feed_no_destination'));
    assert.strictEqual(await feed.start(s5), 'none');
    assert.deepStrictEqual([plain.size, feed.list().length], [0, 0]);
    answers.push(problem(503, 'openre.worker_unavailable'));
    assert.strictEqual(await feed.start(s5), 'waiting');
    assert.strictEqual(plain.size, 0);
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(feed.list()[0].state, 'fed');
    await feed.stop(s5);
    console.log('  ✓ no destination on: nothing sent; OpenRestream unavailable: tried again');

    // A stream that cannot be handed over is restreamed by Live as before.
    startedByLive.length = 0;
    const s6 = await live(901, slot, 'rtmp');
    await restreams.autoStartForStream(s6, 901, { protocol: 'rtmp' });
    onPlane = false;
    const s7 = await live(901, slot);
    await restreams.autoStartForStream(s7, 901, { protocol: 'webrtc' });
    assert.deepStrictEqual(startedByLive, [[s6, 901], [s7, 901]]);
    onPlane = true;
    // No video producer yet: the studio is asked to produce, and nothing falls back to Live.
    producers = {};
    const asked = [];
    require('../server/streaming/broadcast-server').requestSfuProduce = (id) => { asked.push(id); return true; };
    const s8 = await live(901, slot);
    startedByLive.length = 0;
    await restreams.autoStartForStream(s8, 901, { protocol: 'webrtc' });
    assert.deepStrictEqual([asked, startedByLive], [[s8], []]);
    console.log('  ✓ RTMP, Live\'s own worker: Live restreams; no producer yet: the studio is asked, nothing else starts');

    console.log('openre-live-feed: all passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
