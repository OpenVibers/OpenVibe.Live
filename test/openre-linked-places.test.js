'use strict';

// A moved person's places linked to an account start as they did on Live (server/openre/linked-ingest.js): before the
// feed is announced, each Twitch, YouTube and Kick place that starts with it asks its platform, all at once, as
// restream-manager's _refreshDestFromConnection does; a new key is written there first; YouTube's broadcast is made
// once per stream, not again on a retry, a comeback or a resume; a platform that is down holds nobody back; a Start
// pressed refreshes its place first; move.js look() counts a linked YouTube place only with its broadcast. And an OBS
// feed refused on a retry after a 5xx is restreamed by Live. The platforms answer through a fake fetch; OpenRestream
// is test/helpers/openre-destinations-fake.js; the media plane a stand-in.

const assert = require('assert');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.YT_MIN_CREATE_INTERVAL_MS = '1';
delete process.env.LIVE_RESTREAM_BY;
const logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.warn = (...a) => logs.push(a.join(' '));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const db = require('../server/db/database');
const fake = require('./helpers/openre-destinations-fake');
const client = require('../server/openre/openre-client');
const feed = require('../server/openre/live-feed');
const linked = require('../server/openre/linked-ingest');
const move = require('../server/openre/move');
const destinations = require('../server/openre/destinations');
const manager = require('../server/streaming/restream-manager');
const rtmp = require('../server/streaming/rtmp-server');

// ── The platforms ─────────────────────────────────────────────────────────────────────
const asked = [];
const yt = { broadcasts: [], inserts: 0, binds: 0, quota: false };
const platform = { twitchKey: 'fake-twitch-new-0001', kick: 'up', kickMs: 0 };
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    asked.push(`${opts.method || 'GET'} ${u.host}${u.pathname}`);
    if (u.host === 'api.twitch.tv' && u.pathname === '/helix/users') return answer(200, { data: [{ id: '77' }] });
    if (u.host === 'api.twitch.tv' && u.pathname === '/helix/streams/key') return answer(200, { data: [{ stream_key: platform.twitchKey }] });
    if (u.host === 'api.kick.com') {
        if (platform.kickMs) await sleep(platform.kickMs);
        if (platform.kick === 'down') return answer(503, { message: 'Service Unavailable' });
        return answer(200, { data: [{ stream: { url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', key: 'fake-kick-new-0009' } }] });
    }
    if (u.pathname === '/youtube/v3/liveStreams') {
        return answer(200, { items: [{ id: 'yts_1', cdn: { ingestionType: 'rtmp', ingestionInfo: { ingestionAddress: 'rtmp://a.rtmp.youtube.com/live2', streamName: 'yt-key-abcd-9911' } } }] });
    }
    if (u.pathname === '/youtube/v3/liveBroadcasts' && (opts.method || 'GET') === 'GET') {
        const want = u.searchParams.get('broadcastStatus') === 'active' ? ['live'] : ['ready'];
        return answer(200, { items: yt.broadcasts.filter((b) => want.includes(b.status.lifeCycleStatus)) });
    }
    if (u.pathname === '/youtube/v3/liveBroadcasts' && opts.method === 'POST') {
        if (yt.quota) return answer(403, { error: { message: 'The request cannot be completed because you have exceeded your quota.' } });
        const b = { id: `bc_${++yt.inserts}`, snippet: JSON.parse(opts.body).snippet, status: { lifeCycleStatus: 'ready' }, contentDetails: {} };
        yt.broadcasts.push(b);
        return answer(200, b);
    }
    if (u.pathname === '/youtube/v3/liveBroadcasts/bind') {
        yt.binds++;
        yt.broadcasts.find((b) => b.id === u.searchParams.get('id')).contentDetails.boundStreamId = u.searchParams.get('streamId');
        return answer(200, {});
    }
    if (opts.method === 'DELETE') return answer(204, {});
    throw new Error(`no such platform call: ${url}`);
};
const twitchKeys = () => asked.filter((a) => a.endsWith('/helix/streams/key')).length;

(async () => {
    await db.initDb();
    const d = db.getDb();
    const ore = fake.install();
    const { userId, slotId, ids } = await fake.person();
    await ore.move(slotId, { failures: true });   // the paused Twitch place stays paused there
    process.env.LIVE_RESTREAM_BY = 'person';
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    const tokens = { access_token: 'tok', token_expires_at: Date.now() + 3600e3 };
    const conn = {};
    for (const p of ['twitch', 'youtube', 'kick']) conn[p] = await db.upsertPlatformConnection(userId, p, { platform_user_id: `${p}-77`, ...tokens });
    const there = (platformName, name) => [...ore.dests.values()].find((x) => x.platform === platformName && (!name || x.name === name));

    // The media plane and OpenRestream's feed call: what each place holds the moment the feed is announced.
    const plain = new Map();
    let seq = 0;
    Object.assign(feed.settings, { retryMs: 20, audioWaitMs: 0 });
    feed.settings.sfu = {
        planeCan: (what) => what === 'plain',
        findProducerByKind: (_room, kind) => ({ id: `p${kind}` }),
        async createPlainConsumer(_roomId, producerId) {
            const kind = producerId === 'pvideo' ? 'video' : 'audio';
            const t = { transportId: `t${++seq}`, kind, rtpParameters: { mid: String(seq), codecs: [{ mimeType: `${kind}/x`, payloadType: 100 }], encodings: [{ ssrc: seq }], rtcp: {} } };
            plain.set(t.transportId, t);
            return t;
        },
        async connectPlainConsumer() { return true; },
        async setPlainConsumerPaused() {},
        hasPlainConsumer: (_room, id) => plain.has(id),
        closePlainConsumer: (_room, id) => plain.delete(id),
        async tagPlainTransport() {},
    };
    const announced = [], answers = [];
    let sessions = 0;
    client.announceFeed = async (body) => {
        announced.push({ body, keys: { twitch: there('twitch', 'Twitch').key, youtube: there('youtube').key, kick: there('kick').key }, at: Date.now() });
        const next = answers.shift();
        if (next instanceof Error) throw next;
        const session = `ses_${++sessions}`;
        for (const x of ore.dests.values()) {
            if (x.enabled && x.auto_start && !(x.cooldown_until && Date.parse(x.cooldown_until) > Date.now())) {
                ore.outputs.push({ id: `out_${session}_${x.id}`, session_id: session, destination_id: x.id, desired: 'run', state: 'live', live_at: new Date().toISOString() });
            }
        }
        return { status: 201, feed: { session_id: session, video: { ip: '127.0.0.1', port: 41000 }, audio: { ip: '127.0.0.1', port: 41002 }, source: body.source && body.source.kind } };
    };
    client.endSession = async () => {};
    const byLive = [];
    manager.startRestream = async (streamId, dest, info) => { byLive.push([streamId, dest.id, info.protocol]); };
    const goLive = async (protocol = 'webrtc') => Number((await d.prepare("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, 'Friday songs', ?, 1, now()) RETURNING id").get(userId, slotId, protocol)).id);
    const problem = (status, code) => Object.assign(new Error(code || `status ${status}`), { status, code });

    // ── A browser stream: the rotated Twitch key is there before the feed, YouTube gets its broadcast ──
    const s1 = await goLive();
    await manager.autoStartForStream(s1, userId, { protocol: 'webrtc' });
    assert.strictEqual(announced.length, 1);
    assert.deepStrictEqual(announced[0].keys, { twitch: 'fake-twitch-new-0001', youtube: 'yt-key-abcd-9911', kick: 'sk_us-west-2_kick42' },
        'the rotated Twitch key went there before the feed; YouTube\'s key was the same; Kick does not start by itself');
    const updates = ore.calls.filter((c) => c.update);
    assert.deepStrictEqual(updates.map((c) => [c.update, c.body]), [[there('twitch', 'Twitch').id, { server_url: 'rtmps://live.twitch.tv/app', stream_key: 'fake-twitch-new-0001' }]],
        'only a place whose key or address differs is written there');
    assert.strictEqual(twitchKeys(), 1, 'the paused Twitch place is not asked for');
    assert.deepStrictEqual([yt.inserts, yt.binds, yt.broadcasts[0].snippet.title, yt.broadcasts[0].contentDetails.boundStreamId], [1, 1, 'Friday songs', 'yts_1'],
        'YouTube: one broadcast with the stream\'s title, bound to the ingest');
    assert.strictEqual(Number((await db.get('SELECT connection_id FROM openre_destination_refs WHERE id = ?', [ids.twitch])).connection_id), conn.twitch.id);
    assert.strictEqual((await db.getRestreamDestinationById(ids.twitch)).stream_key, 'fake-twitch-new-0001', 'Live\'s row gets the key sent there, for the way back (way-back.js)');
    assert.ok(logs.some((l) => l.includes(`Refreshed twitch ingest from linked account for dest ${ids.twitch}`)), 'the same words in the log');
    assert.ok(!logs.some((l) => l.includes('twitch-new-0001')), 'no key in the log');
    console.info('  ✓ a browser stream: the rotated Twitch key is there before the feed; YouTube gets one broadcast');

    // ── Never twice for one start: a retry of the announce, a new worker, a comeback ─────
    const asks = asked.length;
    plain.clear();   // the studio came back: its old producers closed, the feed is announced anew
    answers.push(problem(503));
    assert.strictEqual(await feed.start(s1), 'waiting');
    await sleep(60);
    assert.strictEqual(feed.stateOf(s1), 'fed');
    feed.move(s1, { sessionId: 'ses_other' });
    await sleep(10);
    assert.deepStrictEqual([asked.length, yt.inserts, announced.length], [asks, 1, 4], 'announced again three times, the platforms asked nothing');
    // Live restarts: the feed is announced anew and the places are asked again, as Live's own restreams are; YouTube's
    // live broadcast is kept, not made again.
    yt.broadcasts[0].status.lifeCycleStatus = 'live';
    feed._feeds.clear();
    linked._runs.clear();
    plain.clear();
    await manager.resumeForStream(s1, userId, { protocol: 'webrtc' });
    assert.deepStrictEqual([twitchKeys(), yt.inserts, yt.binds], [2, 1, 1], 'a resume: the same broadcast, no new one and no bind');
    await db.run("INSERT INTO restream_moves (user_id, state) VALUES (?, 'moved')", [userId]);
    assert.strictEqual(await move.look(s1, userId), 'ok', 'YouTube live with its broadcast, Twitch live: reached');
    manager.stopAllForStream(s1);
    yt.broadcasts[0].status.lifeCycleStatus = 'complete';   // auto stop: it ends with the stream, as before
    console.info('  ✓ once per start: a retry, a new worker, a comeback ask nothing; a resume keeps the broadcast');

    // ── One platform down: the others start, no later than settings.waitMs ───────────────
    there('kick').auto_start = true;
    linked.settings.waitMs = 150;
    platform.kickMs = 600;
    platform.twitchKey = 'fake-twitch-new-0002';
    const s2 = await goLive();
    const began = Date.now();
    await manager.autoStartForStream(s2, userId, { protocol: 'webrtc' });
    const last = announced[announced.length - 1];
    assert.ok(last.at - began < 500, `Kick's slow answer holds nobody back (${last.at - began} ms)`);
    assert.deepStrictEqual([last.keys.twitch, last.keys.kick, yt.inserts], ['fake-twitch-new-0002', 'sk_us-west-2_kick42', 2], 'Twitch and YouTube fresh; Kick starts with its key there');
    await sleep(800);
    assert.strictEqual(there('kick').key, 'fake-kick-new-0009', 'its late answer is written for the next try');
    manager.stopAllForStream(s2);
    platform.kickMs = 0;
    platform.kick = 'down';
    const s3 = await goLive();
    await manager.autoStartForStream(s3, userId, { protocol: 'webrtc' });
    assert.ok(feed.sessionOf(s3), 'Kick answers 503: the feed goes');
    assert.ok(logs.some((l) => l.includes('Could not refresh kick ingest from connection:') && l.includes('503')), 'and the log says so, in the same words');
    manager.stopAllForStream(s3);
    there('kick').auto_start = false;
    platform.kick = 'up';
    console.info('  ✓ a platform slow or down: the others start, the feed goes, its row keeps what OpenRestream says');

    // ── A Start pressed, a place turned on: refreshed first ─────────────────────────────────────
    const s4 = await goLive();
    await manager.autoStartForStream(s4, userId, { protocol: 'webrtc' });
    const store = await destinations.forUser(userId);
    ore.calls.length = 0;
    await store.start(await store.get(ids.kick), { id: s4 });
    assert.deepStrictEqual(ore.calls.filter((c) => c.update || c.start).map((c) => Object.keys(c)[0]), ['start'], 'Kick\'s key was the same: only its Start');
    manager.stopAllForStream(s4);
    there('kick').enabled = false;
    there('kick').auto_start = true;
    const s5 = await goLive();
    await manager.autoStartForStream(s5, userId, { protocol: 'webrtc' });
    ore.calls.length = 0;
    there('kick').key = 'sk_old_kick_0001';
    await store.update(await store.get(ids.kick), { enabled: 1 });
    assert.deepStrictEqual(ore.calls.filter((c) => c.update).map((c) => c.body), [{ server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', stream_key: 'fake-kick-new-0009' }, { enabled: true }],
        'turned on during the stream: the fresh key first, then on');
    manager.stopAllForStream(s5);
    there('kick').enabled = false;
    console.info('  ✓ a Start pressed, a place turned on during the stream: its key is fresh before it starts');

    // ── No broadcast: the watch does not count YouTube as reached ───────────────────────────────
    yt.quota = true;
    for (const b of yt.broadcasts) b.status.lifeCycleStatus = 'complete';   // each ended with its stream
    const s6 = await goLive();
    await manager.autoStartForStream(s6, userId, { protocol: 'webrtc' });
    assert.ok(feed.sessionOf(s6), 'YouTube\'s broadcast failed: the stream still goes (its key, as before)');
    assert.strictEqual(await move.look(s6, userId), 'back', 'its output says live, but without a broadcast nobody sees it: back to Live');
    assert.ok((await db.get('SELECT back_reason FROM restream_moves WHERE user_id = ?', [userId])).back_reason.includes('1 of 2 destinations went live'));
    manager.stopAllForStream(s6);
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    console.info('  ✓ a linked YouTube place without its broadcast is not reached: the person goes back');

    // ── OBS: refreshed before the feed; refused on a retry after a 5xx: Live restreams it ───────
    platform.twitchKey = 'fake-twitch-new-0003';
    const s7 = await goLive('rtmp');
    rtmp.activeStreams.set('obskey777', { streamId: s7, userId });
    byLive.length = 0;
    answers.push(problem(502), problem(404, 'openre.feed_source_off'));
    const offered = announced.length;
    await manager.autoStartForStream(s7, userId, { protocol: 'rtmp', streamKey: 'obskey777' });
    const obs = announced[announced.length - 1];
    assert.deepStrictEqual([obs.body.source.kind, obs.keys.twitch], ['flv', 'fake-twitch-new-0003'], 'an OBS stream: the fresh key is there before its feed');
    assert.deepStrictEqual(byLive, []);
    await sleep(80);
    assert.ok(byLive.length > 0 && byLive.every(([s, , p]) => s === s7 && p === 'rtmp'), 'refused on the retry: Live restreams the OBS stream itself');
    assert.deepStrictEqual([feed.stateOf(s7), announced.length - offered], [null, 2], 'and it is not offered there again');
    manager.stopAllForStream(s7);
    console.info('  ✓ OBS: the fresh key before its feed; refused on a retry after a 5xx, Live restreams it');

    console.info('openre-linked-places: all passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
