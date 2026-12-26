'use strict';
// Mounted-route coverage for the three existing viewer routes on the migrated test database. While the shipped
// pin lacks streaming.offer@1, this exercises the opt-in path with a DTO validator; point
// LIVE_TEST_OFFER_CONTRACTS at an exact reviewed Contracts checkout for the real registry in the same fixture.
// On pinning 0.475.0+ the actual installed registry is mandatory and this test never falls back silently.
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const path = require('node:path');
const { endpointFor, createPlaybackProjection } = require('../server/streaming/offers');
const installed = require('openvibe-contracts');
const version = require('openvibe-contracts/package.json').version;
const ref = 'streaming.offer@1';
const BASE = { baseUrl: 'https://live.example' };
const CHANNEL = '/api/streams/channel/offerfixture';
const GOOD = 1601;
const SIGNAL = 'wss://ingest.openre.stream/w/ses_01KA0000000000000000000000';
const readyProducer = { kind: 'video', paused: false, dtlsState: 'connected', iceState: 'completed' };

function expected(id, codecs) {
    return {
        stream_id: String(id), live: true, audience: 'public',
        offers: [{
            tech: 'webrtc', url: 'wss://live.example/ws/broadcast', latency_class: 'realtime', path: 'passthrough',
            container: 'rtp', ...(codecs ? { codecs } : {}), dvr: false, audience: 'public', authorization: 'anonymous', delivery: 'direct',
        }],
    };
}

function hasOffer(registry) {
    try { return registry.resolve(ref).id === 'streaming.offer' && typeof registry.validate === 'function'; }
    catch { return false; }
}

(async () => {
    const [major, minor] = version.split('.').map(Number);
    assert.ok(hasOffer(installed) || (major === 0 && minor < 475), `installed Contracts ${version} must resolve ${ref}`);
    const preRelease = process.env.LIVE_TEST_OFFER_CONTRACTS;
    const realRegistry = !!preRelease || hasOffer(installed);
    const fixtureRegistry = preRelease ? require(path.resolve(preRelease)) : hasOffer(installed) ? { ...installed } : {
        resolve(name) { assert.equal(name, ref); return { id: 'streaming.offer', version: '1.0.0' }; },
        validate(name, item) { assert.equal(name, ref); assert.deepEqual(item, expected(GOOD)); return { valid: true }; },
    };
    assert.equal(hasOffer(fixtureRegistry), true);
    let validations = 0;
    const validate = fixtureRegistry.validate.bind(fixtureRegistry);
    const activeRegistry = {
        resolve: fixtureRegistry.resolve.bind(fixtureRegistry),
        validate(name, item) { validations++; return validate(name, item); },
    };
    const policyFail = { getPublicLocalPlaybackStreamIds: async () => { assert.fail('do not read policy with old pin or no secure target'); } };
    const streamInputs = () => [{ id: GOOD, protocol: 'webrtc', is_live: 1, media_seen_at: 'known' }];
    const ready = { ready: true, getProducers: () => [readyProducer] };
    const unavailable = createPlaybackProjection({ db: policyFail, sfu: ready,
        contracts: { resolve: () => { throw new Error('unknown contract'); }, validate: () => assert.fail('unavailable schema cannot validate') } });
    const omitted = streamInputs();
    await unavailable(omitted, BASE);
    assert.equal('playback' in omitted[0], false, 'old package pin fails closed without querying policy');
    if (!hasOffer(installed)) {
        await createPlaybackProjection({ db: policyFail, sfu: ready, contracts: installed })(omitted, BASE);
        assert.equal('playback' in omitted[0], false, 'the actual older installed pin emits no descriptor');
    }
    const before = streamInputs();
    const withPolicy = createPlaybackProjection({ db: policyFail, sfu: ready, contracts: activeRegistry });
    for (const baseUrl of ['not configured', 'http://localhost:3000', 'https://live.example/not-the-origin']) {
        await withPolicy(before, { baseUrl });
        assert.equal('playback' in before[0], false, 'unsuitable origin does not affect legacy output');
    }

    const rejecting = createPlaybackProjection({
        db: { getPublicLocalPlaybackStreamIds: async () => [GOOD] }, sfu: ready,
        contracts: { resolve: activeRegistry.resolve, validate: () => ({ valid: false }) },
    });
    await rejecting(before, BASE);
    assert.equal('playback' in before[0], false, 'a validation failure is never published');
    let producerReads = 0;
    const dropped = createPlaybackProjection({
        db: { getPublicLocalPlaybackStreamIds: async () => [GOOD] }, contracts: activeRegistry,
        sfu: { ready: true, getProducers: () => (++producerReads === 1 ? [readyProducer] : []) },
    });
    await dropped(before, BASE);
    assert.equal('playback' in before[0], false, 'recheck active media after the awaited authority lookup');

    // Codecs (streaming-core step 3): the offer names the media codecs of the tracks playback
    // actually selects — one current producer per kind, as findProducerByKind picks it — in the
    // getProducers summary shape the real SFU returns (codec mimeTypes, no rtpParameters).
    // Retransmission/FEC auxiliaries are not media codecs, a stale reconnect track adds nothing,
    // and an unmappable or unready selected track omits the field rather than claiming a subset.
    const codecProducer = (id, kind, mimeTypes, extra = {}) => ({
        ...readyProducer, id, kind, codecs: mimeTypes, ...extra,
    });
    const codecSfu = (list, current) => ({
        ready: true,
        getProducers: () => list,
        findProducerByKind: (_room, kind) => (current[kind] ? { id: current[kind] } : null),
    });
    let capturedOffer = null;
    const captureContracts = { resolve: activeRegistry.resolve, validate: (_name, item) => { capturedOffer = item; return { valid: true }; } };
    const withCodecs = createPlaybackProjection({
        db: { getPublicLocalPlaybackStreamIds: async () => [GOOD] },
        sfu: codecSfu([
            codecProducer('v-stale', 'video', ['video/VP8']),
            codecProducer('v-cur', 'video', ['video/H264', 'video/rtx']),
            codecProducer('a-cur', 'audio', ['audio/opus']),
        ], { video: 'v-cur', audio: 'a-cur' }),
        contracts: captureContracts,
    });
    const codecStream = streamInputs();
    await withCodecs(codecStream, BASE);
    assert.deepEqual(capturedOffer.offers[0].codecs, ['h264', 'opus'], 'only the selected tracks\' codecs, auxiliaries ignored, stale track adds nothing');
    assert.deepEqual(codecStream[0].playback.offers[0].codecs, ['h264', 'opus']);
    capturedOffer = null;
    const unmappable = createPlaybackProjection({
        db: { getPublicLocalPlaybackStreamIds: async () => [GOOD] },
        sfu: codecSfu([codecProducer('v-cur', 'video', ['video/H264', 'video/AV9X'])], { video: 'v-cur' }),
        contracts: captureContracts,
    });
    await unmappable(streamInputs(), BASE);
    assert.equal('codecs' in capturedOffer.offers[0], false, 'an unmappable codec omits the field instead of claiming a subset');
    capturedOffer = null;
    const audioNotReady = createPlaybackProjection({
        db: { getPublicLocalPlaybackStreamIds: async () => [GOOD] },
        sfu: codecSfu([
            codecProducer('v-cur', 'video', ['video/H264']),
            codecProducer('a-cur', 'audio', ['audio/opus'], { paused: true }),
        ], { video: 'v-cur', audio: 'a-cur' }),
        contracts: captureContracts,
    });
    await audioNotReady(streamInputs(), BASE);
    assert.equal('codecs' in capturedOffer.offers[0], false, 'a published kind whose selected track is not ready omits the field, no partial list');
    capturedOffer = null;
    const fallback = createPlaybackProjection({
        db: { getPublicLocalPlaybackStreamIds: async () => [GOOD] },
        sfu: codecSfu([
            codecProducer('v-cur', 'video', ['video/H264']),
            codecProducer('a-cur', 'audio', ['audio/opus']),
        ], { video: 'v-stale', audio: 'a-cur' }),
        contracts: captureContracts,
    });
    const fallbackStream = streamInputs();
    await fallback(fallbackStream, BASE);
    assert.deepEqual(capturedOffer.offers[0].codecs, ['h264', 'opus'], 'healthy fallback producer codecs are advertised when playback falls back to it');
    assert.deepEqual(fallbackStream[0].playback.offers[0].codecs, ['h264', 'opus']);
    capturedOffer = null;
    const noAudioCodecs = createPlaybackProjection({
        db: { getPublicLocalPlaybackStreamIds: async () => [GOOD] },
        sfu: codecSfu([codecProducer('v-cur', 'video', ['video/H264']), codecProducer('a-cur', 'audio', [])], { video: 'v-cur', audio: 'a-cur' }),
        contracts: captureContracts,
    });
    await noAudioCodecs(streamInputs(), BASE);
    assert.equal('codecs' in capturedOffer.offers[0], false, 'a selected track without codec evidence omits the field');
    capturedOffer = null;
    const noSelector = createPlaybackProjection({
        db: { getPublicLocalPlaybackStreamIds: async () => [GOOD] },
        sfu: { ready: true, getProducers: () => [codecProducer('v-cur', 'video', ['video/H264'])] },
        contracts: captureContracts,
    });
    await noSelector(streamInputs(), BASE);
    assert.equal('codecs' in capturedOffer.offers[0], false, 'without the playback selector the selection cannot be proven, so nothing is claimed');

    assert.deepEqual(await endpointFor({ id: 20, protocol: 'rtmp' }, {}), { flvUrl: '/api/streams/rtmp-proxy/20.flv' });
    assert.equal(await endpointFor({ id: 21, protocol: 'jsmpeg' }, { key: 'publisher-fixture', jsmpegRelay: { getChannelInfo: () => null } }), null);
    // The player opened wss://<the page's host>:9710, which a CDN in front of the site never passes on: nobody could watch.
    const relayed = (jsmpegPublicUrl, videoPort = 9712) => endpointFor({ id: 21, protocol: 'jsmpeg' }, { key: 'publisher-fixture', jsmpegPublicUrl,
        jsmpegRelay: { getChannelInfo: () => ({ videoPort, audioPort: 9713, viewers: 2 }) } });
    assert.deepEqual(await relayed('https://ingest.example.test/'), { videoPort: 9712, audioPort: 9713, viewers: 2, wsUrl: 'wss://ingest.example.test:9712' });
    assert.equal((await relayed('http://localhost:3000')).wsUrl, 'ws://localhost:9712');
    for (const bad of [undefined, 'not a url', 'ftp://ingest.example.test']) assert.equal('wsUrl' in await relayed(bad), false, `no address from ${bad}: the page builds its own, as before`);
    assert.equal('wsUrl' in await relayed('https://ingest.example.test', null), false);

    process.env.BASE_URL = BASE.baseUrl;
    process.env.LIVE_NETWORK_HANDLES = '0';
    const get = global.fetch;
    const unexpectedOrigins = [];
    let localOrigin;
    global.fetch = (url, opts) => {
        const origin = new URL(typeof url === 'string' ? url : url.url || url.href).origin;
        if (origin !== localOrigin) {
            unexpectedOrigins.push(origin);
            throw new Error('fixture permits only HTTP to its own loopback app');
        }
        return get(url, opts);
    };
    const db = require('../server/db/database');
    await db.initDb();
    await db.run("INSERT INTO users (id, username, password_hash) OVERRIDING SYSTEM VALUE VALUES (501, 'offerfixture', 'fixture')");
    const ch = await db.ensureChannel(501);
    const fixtureSlotKey = (id) => ['fixture', 'slot', id].join('-');
    for (const [id, protocol, kind, authority] of [
        [1601, 'webrtc', 'normal', 'live'], [1602, 'webrtc', 'agent', 'live'], [1603, 'webrtc', 'agent', 'live'],
        [1604, 'webrtc', 'normal', 'openre'], [1605, 'rtmp', 'normal', 'live'], [1606, 'jsmpeg', 'normal', 'live'],
        [1607, 'webrtc', 'normal', 'live'], [1608, 'webrtc', 'normal', 'live'], [1609, 'webrtc', 'normal', 'live'],
    ]) {
        await db.run(`INSERT INTO managed_streams (id, user_id, channel_id, protocol, kind, ingest_authority, stream_key)
            OVERRIDING SYSTEM VALUE VALUES (?, 501, ?, ?, ?, ?, ?)`,
        [id, ch.id, protocol, kind, authority, kind === 'agent' ? null : fixtureSlotKey(id)]);
        await db.run(`INSERT INTO streams (id, user_id, channel_id, managed_stream_id, protocol, is_live, media_seen_at)
            OVERRIDING SYSTEM VALUE VALUES (?, 501, ?, ?, ?, 1, ?)`,
        [id, ch.id, id, protocol, id === 1607 ? null : '2026-12-18T10:00:00Z']);
    }
    await db.run(`INSERT INTO agent_streams (managed_stream_id, task, visibility)
        VALUES (1602, '{}', 'private'), (1603, '{}', 'unlisted'), (1609, '{}', 'private')`);
    await db.run("INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state) VALUES ('ses_fixture', 1604, 1604, 'live')");

    const media = require('../server/media-client');
    media.viewCounts = async () => ({});
    media.listVods = async () => ({ vods: [], total: 0 });
    media.listClips = async () => ({ clips: [], total: 0 });
    require('../server/media-proxy/lookups').userPastes = async () => ({ pastes: [] });
    require('../server/media-proxy/live-preview').attach = () => {};
    require('../server/social/network-follows').followerCount = async () => 0;
    require('../server/streaming/live-thumb-cadence').markListed = () => {};
    require('../server/streaming/viewer-totals').liveCounts = async () => ({ slotId: null, rsActive: false, sockets: 0, ext: { total: 0, breakdown: [] } });
    const openre = require('../server/openre/mirror');
    let mirrorAvailable = true;
    openre.signalingFor = async (id) => Number(id) === 1604 && mirrorAvailable ? SIGNAL : null;
    require('../server/streaming/jsmpeg-relay').getChannelInfo = (key) => key === fixtureSlotKey(1606) ? { videoPort: 9711, audioPort: 9712, viewers: 0 } : null;
    const sfu = require('../server/streaming/webrtc-sfu');
    let producers = true;
    sfu.ready = true;
    const realGetProducers = sfu.getProducers.bind(sfu);
    const liveTransport = { dtlsState: 'connected', iceState: 'connected', appData: { createdAt: Date.now() - 1000 } };
    sfu.rooms.set(`stream-${GOOD}`, {
        producers: new Map([
            ['v-real', { producer: { closed: false, kind: 'video', paused: false, rtpParameters: { codecs: [{ mimeType: 'video/H264' }, { mimeType: 'video/rtx' }] } }, peerId: 'peer-real', transportId: 't-real' }],
            ['a-real', { producer: { closed: false, kind: 'audio', paused: false, rtpParameters: { codecs: [{ mimeType: 'audio/opus' }] } }, peerId: 'peer-real', transportId: 't-real' }],
        ]),
        transports: new Map([['peer-real-t-real', liveTransport]]),
    });
    sfu.getProducers = (room) => !producers ? [] : room === `stream-${GOOD}` ? realGetProducers(room) : room === 'stream-1608' ? [] : [readyProducer];
    // The published package is unchanged. Only this isolated Express fixture injects the chosen validator.
    installed.resolve = activeRegistry.resolve;
    installed.validate = activeRegistry.validate;

    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use(require('../server/seo/pages').middleware);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    localOrigin = `http://127.0.0.1:${server.address().port}`;
    async function getJson(p, expectFresh = false) {
        const res = await fetch(localOrigin + p);
        if (expectFresh) assert.match(res.headers.get('cache-control') || '', /private, no-store/, 'new offer is not cached');
        assert.equal(res.status, 200, p);
        return res.json();
    }
    async function detail(id, fresh = false) { return (await getJson(`/api/streams/${id}`, fresh)).stream; }
    async function checkHtml() {
        const response = await fetch(localOrigin + '/@offerfixture');
        assert.equal(response.status, 200);
        const html = await response.text();
        assert.match(html, /window\.__ovEarly/, 'SSR bootstraps the channel API read');
        assert.ok(!html.includes(expected(GOOD).offers[0].url) && !/"playback"\s*:/.test(html),
            'the cacheable channel HTML never embeds a playback descriptor');
    }
    try {
        await checkHtml();
        for (const p of [CHANNEL + '?pollOnly=1', CHANNEL + '/live']) {
            const { streams } = await getJson(p, true);
            assert.deepEqual(streams.filter(x => x.playback).map(x => x.playback), [expected(GOOD, ['h264', 'opus'])], p);
            assert.ok(!streams.some(x => [1602, 1603].includes(Number(x.id))), 'agent slots are not ordinary channel slots');
        }
        assert.deepEqual((await detail(GOOD, true)).playback, expected(GOOD, ['h264', 'opus']), 'viewer route projects real SFU RTP codecs through installed Contracts');
        assert.deepEqual((await detail(GOOD)).endpoint, { roomId: 'stream-1601' }, 'old endpoint intact');
        for (const id of [1602, 1603]) {   // a private or unlisted agent stream is its own page's to show, by its link or a ticket
            const r = await fetch(`${localOrigin}/api/streams/${id}`);
            assert.equal(r.status, 404, `/api/streams/${id}`);
            assert.equal('stream' in await r.json(), false);
        }
        for (const id of [1604, 1605, 1606, 1607, 1608, 1609]) {
            const stream = await detail(id);
            assert.equal('playback' in stream, false, `no unconfirmed, restricted or unsupported offer for ${id}`);
            assert.equal('managed_stream_key' in stream, false, 'legacy key redaction is intact');
        }
        assert.deepEqual((await detail(1604)).endpoint, { roomId: 'stream-1604', signalingUrl: SIGNAL }, 'old OpenRestream viewer endpoint intact');
        mirrorAvailable = false;
        assert.equal('playback' in await detail(1604), false, 'unavailable mirror does not synthesize a public local offer');
        assert.deepEqual((await detail(1605)).endpoint, { flvUrl: '/api/streams/rtmp-proxy/1605.flv' });
        assert.deepEqual((await detail(1606)).endpoint, { videoPort: 9711, audioPort: 9712, viewers: 0, wsUrl: `wss://${new URL(BASE.baseUrl).hostname}:9711` });
        producers = false;
        assert.equal('playback' in await detail(GOOD), false, 'no active producer');
        producers = true;
        await db.run('UPDATE channels SET force_nsfw = 1 WHERE id = ?', [ch.id]);
        assert.equal('playback' in await detail(GOOD), false, 'current source policy is re-read');
        for (const p of [CHANNEL + '?pollOnly=1', CHANNEL + '/live']) {
            const { streams } = await getJson(p);
            assert.ok(!streams.some(x => x.playback), 'channel responses also stop publishing offers when policy changes');
        }
        await checkHtml();
        await db.run('UPDATE channels SET force_nsfw = 0 WHERE id = ?', [ch.id]);
        const saved = db.getPublicLocalPlaybackStreamIds;
        db.getPublicLocalPlaybackStreamIds = async () => { throw new Error('fixture availability failure'); };
        assert.equal('playback' in await detail(GOOD), false, 'lookup failures preserve only legacy data');
        db.getPublicLocalPlaybackStreamIds = saved;
        assert.deepEqual(unexpectedOrigins, [], 'no HTTP outside the local route fixture');
        assert.ok(validations >= 4, 'every emitted offer passed the validator, not a feature-detection skip');
        console.log(`stream-offers: three mounted viewer routes, authoritative policy and live media, legacy endpoints, and ${realRegistry ? 'actual' : 'test'} registry validation`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await db.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
