'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');

process.env.LIVE_DRILL = '1';
const db = require('../server/db/database');
const rs = require('../server/integrations/robotstreamer-service');
const restream = require('../server/streaming/restream-manager');
const relay = require('../server/integrations/chat-relay-service');
const openRestream = require('../server/openre/destination-viewers');
const auth = require('../server/auth/auth');

auth.requireAuth = (req, res, next) => {
    if (!req.headers['x-test-user']) return res.sendStatus(401);
    req.user = { id: Number(req.headers['x-test-user']) };
    next();
};
const app = express();
app.use(express.json());
app.use('/api/streams', require('../server/streaming/routes'));
app.use('/robot', require('../server/integrations/routes'));

async function run() {
    const start = Date.now() - 600000;
    const stream = { id: 100, user_id: 7, managed_stream_id: 9, protocol: 'rtmp', viewer_count: 3,
        started_at: new Date(start).toISOString().replace('T', ' ').replace('Z', '') };
    const previous = { ...stream, id: 99 };
    let destinations = [];
    db.getLiveStreams = async () => [{ ...stream }];
    db.getLiveStreamsByUserId = db.getLiveStreams;
    db.getChannelsByUserIds = async () => ({});
    db.getManagedStreamById = async () => ({ user_id: 7 });
    let robotConfig = { enabled: 1, robot_id: '14', token: 'saved-fixture', owner_name: 'robot-owner' };
    db.getRobotStreamerIntegrationBySlot = async () => robotConfig;
    db.getRobotStreamerIntegrationForStream = async () => robotConfig;
    db.getStreamById = async (id) => Number(id) === stream.id ? stream : previous;
    db.getRestreamDestinationsForSlot = async () => destinations;
    db.getRestreamDestinationById = async (id) => destinations.find(d => d.id === id);
    db.clearRestreamDestinationCooldown = async () => {};
    require('../server/agent-streams/service').listPublic = async () => [];
    const twitch = { id: 25, enabled: 1, platform: 'twitch', channel_url: 'https://twitch.tv/example' };
    const youtube = { id: 26, enabled: 1, platform: 'youtube', channel_url: 'https://youtube.com/@example' };
    const kick = { id: 27, enabled: 1, platform: 'kick', channel_url: 'https://kick.com/example' };
    const custom = { id: 28, enabled: 1, platform: 'custom' };
    restream.getViewerPollingConfig = async () => ({ kick: { serverFetchEnabled: false }, youtube: { serverFetchEnabled: true } });

    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const check = async (label, external, complete) => {
        const response = await fetch(`${base}/api/streams`);
        assert.equal(response.status, 200, label);
        const { streams: [row] } = await response.json();
        assert.deepEqual([row.external_viewer_count, row.total_viewer_count, row.viewer_count_complete],
            [external, external + 3, complete], label);
    };
    const rsSample = (raw, options = {}) => rs.setRsViewerCount(7, raw, 9, {
        streamId: stream.id, sampledAt: Date.now(), count: raw, token: 'saved-fixture', robotId: '14', ...options,
    });
    const destSample = (dest, count, platformLive, options = {}) => restream.setViewerCount(dest.id, count, platformLive, {
        streamId: stream.id, destination: dest.channel_url, sampledAt: Date.now(), count, platformLive, providerId: 'current', providerStart: start + 1, ...options,
    });
    const session = (dest, broadcast = stream, status = 'live') => {
        const key = `${broadcast.id}:${dest.id}`;
        const active = { key, destId: dest.id, streamId: broadcast.id, status };
        restream.sessions.set(key, active);
        return active;
    };
    try {
        await check('inactive integrations are complete', 0, true);
        rs._activePublish.set(stream.id, {});
        await check('active RobotStreamer publish without a measurement is incomplete', 0, false);
        rsSample(0);
        await check('a RobotStreamer measurement of zero is complete', 0, true);
        rsSample('6');
        await check('RobotStreamer supplies digit strings', 6, true);
        rsSample('bad');
        await check('malformed RobotStreamer values retain their numeric fallback', 0, false);
        rs._rsViewerCounts.clear();
        rsSample(8, { sampledAt: Date.now() - 121000 });
        await check('recently written RobotStreamer cache can contain expired evidence', 8, false);
        rs._rsViewerCounts.clear();
        rsSample(4, { streamId: previous.id });
        await check('a prior RobotStreamer broadcast contributes its legacy count only', 4, false);
        rsSample(4);
        rsSample(4, { streamId: previous.id });
        await check('a late earlier broadcast does not overwrite verified evidence', 4, true);
        for (const [current, older] of [[14, 9], [0, 9], [9, 0]]) {
            for (const oldFirst of [false, true]) {
                rs._rsViewerCounts.clear();
                if (oldFirst) rsSample(older, { streamId: previous.id });
                rsSample(current);
                if (!oldFirst) rsSample(older, { streamId: previous.id });
                await check('RobotStreamer keeps current display and proof with either completion order', current, true);
                assert.ok(!JSON.stringify(rs._rsViewerCounts.get('7:9')).includes('saved-fixture'));
            }
        }
        rs.clearStreamViewerCount(previous.id);
        await check('old stop cannot erase the replacement’s evidence', 9, true);
        rs.clearStreamViewerCount(stream.id);
        await check('current stop clears evidence', 0, false);
        rs._activePublish.clear();
        rs.chatBridges.set(stream.id, {});
        rsSample(-1);
        await check('active RobotStreamer bridge rejects negative evidence', -1, false);

        // Validate first proves the robot is on the account's list (main's rule); only RobotStreamer's replies are stubbed.
        rs._rsApiPost = async (path, input) => {
            assert.equal(path, '/v1/get_user_settings');
            assert.equal(input.user_name, 'robot-owner');
            return { status: 'ok', robots: [{ robot_id: 14 }, { robot_id: 15 }] };
        };
        let robots = [{ robots: [{ robot_id: '14', status: 'online' }] }];
        rs.robotPageLoad = async () => ({ robots });
        const validateRobot = async (userId, slotId, status) => {
            const headers = { 'content-type': 'application/json' };
            if (userId) headers['x-test-user'] = String(userId);
            const response = await fetch(`${base}/robot/integration/validate?managed_stream_id=${slotId}`, {
                method: 'POST', headers, body: '{}',
            });
            const text = await response.text();
            assert.equal(response.status, status, text);
            assert.ok(!text.includes('saved-fixture'), 'validate never returns the saved token');
        };
        await validateRobot(null, 9, 401);
        await validateRobot(8, 9, 403);
        await validateRobot(7, 'invalid', 400);
        // Main stores no number for a robot whose count is absent, so start from no reading at all.
        rs._rsViewerCounts.clear();
        await validateRobot(7, 9, 200);
        await check('validate does not attest the fallback for an absent robot count', 0, false);
        robots = [{ robots: [{ robot_id: '14', status: 'online', viewers: 0 }] }];
        await validateRobot(7, 9, 200);
        await check('validate attests a measured zero for the saved robot', 0, true);
        let releaseRobot;
        let signalRobot;
        const waitingForRobot = new Promise(resolve => { signalRobot = resolve; });
        rs.robotPageLoad = () => new Promise(resolve => { releaseRobot = resolve; signalRobot(); });
        // The slot's robot changes while this Validate waits: PR #1671's per-slot queue answers it 409 settings_changed.
        const oldValidation = validateRobot(7, 9, 409);
        await waitingForRobot;
        robotConfig = { ...robotConfig, robot_id: '15' };
        releaseRobot({ robots: [{ robots: [{ robot_id: '14', status: 'online', viewers: 0 }] }] });
        await oldValidation;
        await check('late validation cannot verify the replacement robot', 0, false);

        // The live-stream query can still contain both rows until the older capture is finalized.
        robotConfig = { ...robotConfig, robot_id: '14' };
        rs.robotPageLoad = () => new Promise(resolve => { releaseRobot = resolve; signalRobot(); });
        const oldReady = new Promise(resolve => { signalRobot = resolve; });
        db.getLiveStreamsByUserId = async () => [stream];
        const displaced = validateRobot(7, 9, 200);
        await oldReady;
        const replaced = { ...stream, id: stream.id + 1 };
        db.getLiveStreamsByUserId = async () => [replaced, stream];
        rsSample(14, { streamId: replaced.id });
        releaseRobot({ robots: [{ robots: [{ robot_id: '14', status: 'online', viewers: 9 }] }] });
        await displaced;
        assert.equal(rs.getRsViewerCount(7, 9), 14, 'late validation cannot replace the newer count while both rows are live');
        assert.equal(await rs.hasRsViewerMeasurement(replaced), true);
        db.getLiveStreamsByUserId = db.getLiveStreams;
        rs.chatBridges.clear();

        rs._rsViewerCounts.clear();
        rsSample(7);
        db.deleteRobotStreamerIntegrationForSlot = async () => { robotConfig = null; };
        const unlinked = await fetch(`${base}/robot/integration?managed_stream_id=9`, {
            method: 'DELETE', headers: { 'x-test-user': '7' },
        });
        assert.equal(unlinked.status, 200);
        assert.equal(rs._rsViewerCounts.has('7:9'), false, 'normal unlink discards the whole measurement');

        destinations = [twitch];
        const original = session(twitch, previous);
        destSample(twitch, 7, true, { streamId: previous.id });
        await check('legacy Twitch count carries over but cannot verify the new stream', 7, false);
        destSample(twitch, 0, false, { streamId: previous.id });
        restream.sessions.delete(original.key);
        const current = session(twitch, stream, 'starting');
        await check('old offline status does not verify the starting session', 0, false);
        restream._fetchTwitchViewerCount = async () => ({ count: 0, platformLive: false });
        await restream._pollViewerCounts();
        await check('current confirmed offline is complete', 0, true);
        current.status = 'live';
        restream._fetchTwitchViewerCount = async () => ({ count: 7, platformLive: true, providerId: 'old', providerStart: start - 1 });
        await restream._pollViewerCounts();
        await check('first Twitch poll returning an old provider broadcast is incomplete', 7, false);
        restream._fetchTwitchViewerCount = async () => ({ count: 0, platformLive: true, providerId: 'current', providerStart: start + 1 });
        await restream._pollViewerCounts();
        await check('current measured zero is complete', 0, true);
        restream._fetchTwitchViewerCount = async () => ({ count: 9, platformLive: true, providerId: 'current', providerStart: start + 1 });
        await restream._pollViewerCounts();
        await check('current measured positive count is complete', 9, true);
        restream._fetchTwitchViewerCount = async () => ({ count: null, platformLive: true });
        await restream._pollViewerCounts();
        await check('an incomplete response leaves the numeric count visible without verifying it', 9, false);
        restream._fetchTwitchViewerCount = async () => ({ count: 0, platformLive: false, measuredLive: true, measuredCount: false });
        await restream._pollViewerCounts();
        await check('a malformed response cannot certify its offline fallback', 0, false);
        restream._viewerCountCache.clear();
        destSample(twitch, 3, true, { sampledAt: Date.now() - 181000 });
        await check('the newest legacy cache write can have expired evidence', 3, false);

        // Let a previous request finish only after replacing its sending session.
        restream.sessions.delete(current.key);
        session(twitch, previous);
        let resolveRequest;
        let signalRequest;
        const requestStarted = new Promise(resolve => { signalRequest = resolve; });
        restream._fetchTwitchViewerCount = () => new Promise(resolve => { resolveRequest = resolve; signalRequest(); });
        const pending = restream._pollViewerCounts();
        await requestStarted;
        restream.sessions.delete(original.key);
        session(twitch);
        destSample(twitch, 2, true);
        resolveRequest({ count: 99, platformLive: true, providerId: 'old', providerStart: start - 1 });
        await pending;
        await check('in-flight old Twitch result cannot overwrite the new broadcast', 2, true);
        const oldChannel = twitch.channel_url;
        twitch.channel_url = 'https://twitch.tv/replacement';
        await check('changing a configured channel keeps the fallback but invalidates the old evidence', 2, false);
        destSample(twitch, 0, true);
        await check('a current reading on the replacement channel can verify zero', 0, true);
        twitch.channel_url = oldChannel;
        destSample(twitch, 2, true);

        destinations.push(kick, custom);
        session(kick);
        session(custom);
        const kickBridge = { streamId: stream.id, destId: kick.id, channelUrl: kick.channel_url, streamStartedAt: stream.started_at, platformLive: false, viewerCount: '10' };
        relay._pushViewerCountToCache(kickBridge);
        destinations = [twitch, kick];
        await check('an unclassified Kick event cannot attest the saved offline state', 2, false);
        kickBridge.platformLive = true;
        relay._pushViewerCountToCache(kickBridge, '10', true, { id: 'old', start_time: start - 1 });
        await check('an old Kick relay broadcast supplies neither a count nor evidence', 2, false);
        relay._pushViewerCountToCache(kickBridge, '10', true, { id: 'current', start_time: start + 1 });
        destinations.push(custom);
        await check('a custom destination with no reading leaves mixed totals incomplete', 12, false);
        destinations = [twitch, kick];
        await check('all active destinations have a current measurement', 12, true);
        const kickOld = { id: 'current', start_time: start + 1 };
        const kickNew = { id: 'replacement', start_time: start + 2 };
        relay._noteKickViewerEvent(kickBridge, '8', true, kickNew);
        await check('a replacement Kick broadcast supplies the current count', 10, true);
        for (const [count, live] of [['50', true], [0, false]]) {
            relay._noteKickViewerEvent(kickBridge, count, live, kickOld);
            assert.deepEqual([kickBridge.viewerCount, kickBridge.platformLive], ['8', true], 'fallback cannot replay the obsolete event');
            await check('a delayed previous start/update/stop cannot attest or overwrite replacement', 10, true);
        }
        relay._noteKickViewerEvent(kickBridge, 0, false, kickNew);
        relay._noteKickViewerEvent(kickBridge, '18', true, kickNew);
        await check('same-broadcast delayed update does not undo its confirmed stop', 2, true);
        const nextKick = { id: 'next', start_time: start + 3 };
        relay._noteKickViewerEvent(kickBridge, '10', true, nextKick);
        await check('a subsequent Kick broadcast can provide positive evidence', 12, true);
        const originalConfig = restream.getViewerPollingConfig;
        const originalClock = Date.now;
        const beforeKickPoll = Date.now();
        let tick = beforeKickPoll;
        let releaseKick;
        let pollingKick;
        const kickPolling = new Promise((resolve) => { pollingKick = resolve; });
        restream.getViewerPollingConfig = async () => ({ kick: { serverFetchEnabled: true }, youtube: { serverFetchEnabled: false } });
        restream._fetchTwitchViewerCount = async () => ({ count: 2, platformLive: true, providerId: 'current', providerStart: start + 1 });
        restream._fetchKickViewerCount = () => new Promise((resolve) => { releaseKick = resolve; pollingKick(); });
        try {
            Date.now = () => tick;
            const earlierKickPoll = restream._pollViewerCounts();
            await kickPolling;
            tick += 20;
            relay._noteKickViewerEvent(kickBridge, '11', true, nextKick);
            releaseKick({ count: 6, platformLive: true, providerId: nextKick.id, providerStart: nextKick.start_time });
            await earlierKickPoll;
            await check('a late official Kick poll cannot rewind a fresher event’s number or evidence', 13, true);
        } finally {
            // Keep the clock monotonic when switching back from the provider-arrival fixture.
            Date.now = () => Math.max(originalClock(), tick + 1);
            restream.getViewerPollingConfig = originalConfig;
        }
        relay._noteKickViewerEvent(kickBridge, '10', true, nextKick);
        restream._fetchTwitchViewerCount = async () => ({ count: 2, platformLive: true, providerId: 'current', providerStart: start + 1 });
        relay.getViewerCount = () => 10;
        relay.getPlatformLive = () => true;
        relay._pushViewerCountToCache(kickBridge, null);
        await restream._pollViewerCounts();
        await check('an unbound event does not replace a current Kick measurement', 12, true);
        try {
            const expiry = Date.now() + 180001;
            Date.now = () => expiry;
            await restream._pollViewerCounts();
            await check('reading a retained Kick bridge value does not renew expired evidence', 12, false);
        } finally { Date.now = originalClock; }

        restream.sessions.clear();
        destinations = [youtube];
        session(youtube);
        const fetchYouTube = restream._fetchYouTubeViewerCount.bind(restream);
        db.getSetting = async () => 'fixture';
        restream._resolveYouTubeChannelId = async () => 'fixture-channel';
        // Normal provider transport is stubbed, not the search/video decoders or viewer selection.
        const https = require('node:https');
        const { EventEmitter } = require('node:events');
        const actualGet = https.get;
        const realClock = Date.now;
        const requests = [];
        const clock = Date.now();
        let now = clock;
        let youtubeResults = ['old-video', 'new-video'];
        let unavailable = false;
        https.get = (url, _opts, callback) => {
            const u = new URL(url);
            assert.equal(u.hostname, 'www.googleapis.com');
            const kind = u.pathname.split('/').at(-1);
            const ids = u.searchParams.get('id')?.split(',') || [];
            requests.push({ kind, ids });
            const result = kind === 'search'
                ? { items: youtubeResults.map(videoId => ({ id: { videoId } })) }
                : { items: ids.map(id => ({ id, liveStreamingDetails: {
                    actualStartTime: new Date(id === 'old-video' ? start - 1 : start + 1).toISOString(),
                    concurrentViewers: id === 'old-video' ? '3' : '0',
                } })) };
            queueMicrotask(() => {
                const response = new EventEmitter();
                response.statusCode = unavailable ? 503 : 200;
                callback(response);
                response.emit('data', JSON.stringify(result));
                response.emit('end');
            });
            return new EventEmitter();
        };
        try {
            Date.now = () => now;
            assert.equal((await fetchYouTube(youtube.channel_url, previous.id, start - 1000)).providerId, 'new-video');
            let reading = await fetchYouTube(youtube.channel_url, stream.id, start);
            assert.equal(reading.providerId, 'new-video', 'the second current video beats a stale first result');
            assert.equal(reading.measuredCount, '0');
            assert.deepEqual(requests.at(-1), { kind: 'videos', ids: ['old-video', 'new-video'] });
            await fetchYouTube(youtube.channel_url, stream.id, start);
            assert.deepEqual(requests.at(-1), { kind: 'videos', ids: ['new-video'] }, 'regular sampling uses the pinned current ID');
            youtubeResults = ['old-video'];
            reading = await fetchYouTube(youtube.channel_url, stream.id + 1, start);
            assert.equal(reading.providerId, 'old-video', 'stale readings retain a legacy subtotal but are not pinned');
            const firstSearchCount = requests.filter(r => r.kind === 'search').length;
            now += 300001;
            assert.equal((await fetchYouTube(youtube.channel_url, stream.id + 1, start)).retained, true);
            assert.equal(requests.filter(r => r.kind === 'search').length, firstSearchCount, 'did not repeat the costly search within the retry window');
            now += 300001;
            youtubeResults = ['old-video', 'new-video'];
            assert.equal((await fetchYouTube(youtube.channel_url, stream.id + 1, start)).providerId, 'new-video');
            youtubeResults = [];
            assert.equal((await fetchYouTube(youtube.channel_url, stream.id + 2, start)).measuredLive, false);
            unavailable = true;
            assert.equal((await fetchYouTube(youtube.channel_url, stream.id + 3, start)).measuredLive, null);
            const onFailure = requests.length;
            assert.equal((await fetchYouTube(youtube.channel_url, stream.id + 3, start)).retained, true);
            assert.equal(requests.length, onFailure, 'unavailable upstream is also cooled down');
        } finally {
            https.get = actualGet;
            Date.now = realClock;
        }
        restream._fetchYouTubeViewerCount = async () => ({ count: 0, platformLive: true, measuredCount: null });
        await restream._pollViewerCounts();
        await check('a YouTube display zero without concurrentViewers is incomplete', 0, false);
        restream._viewerCountCache.clear();
        destSample(youtube, 8, true, { sampledAt: Date.now() - 361000 });
        await restream._pollViewerCounts();
        await check('YouTube throttling can retain the number without renewing evidence', 8, false);
        const pollSlot = restream._ytLastPoll.get(youtube.id);
        assert.ok(pollSlot && Number.isSafeInteger(pollSlot.generation) && !Object.hasOwn(pollSlot, 'session'));
        restream.stopAllForStream(stream.id);
        assert.equal(restream._ytLastPoll.has(youtube.id), false, 'ordinary stop clears the polling marker');
        await check('ordinary stop retires proof without discarding the still-fresh legacy subtotal', 8, false);
        assert.equal(restream._viewerCountCache.get(youtube.id).measurement, undefined);
        restream.clearDestinationViewerCount(youtube.id);
        await check('disabling, unlinking or editing a destination purges even the legacy subtotal', 0, true);

        destinations = [];
        const destinationViewers = openRestream.destinationsForSlot;
        const currentSession = async () => ({ session_id: 'fixture-session', managed_stream_id: stream.managed_stream_id, state: 'live' });
        const response = (destinations) => ({ live: true, session_id: 'fixture-session', destinations });
        const unavailableEvidence = [undefined, 'broken', Date.now() + 60_000, Date.now() - 61_000];
        for (const at of unavailableEvidence) {
            openRestream._reset();
            openRestream.destinationsForSlot = (slot, options) => destinationViewers(slot, {
                ...options, injected: { sessionForStream: currentSession, destinationViewers: async () => response([{ platform: 'kick', viewers: '3', at }]) },
            });
            await check('OpenRestream retains the subtotal without certifying timestamp ' + at, 3, false);
        }
        openRestream._reset();
        const recordedAt = Date.now();
        let reads = 0;
        let upstreamAt = recordedAt + 15_000;
        openRestream.destinationsForSlot = (slot, options) => destinationViewers(slot, {
            ...options, injected: { sessionForStream: currentSession, destinationViewers: async () => {
                reads++;
                return response([{ platform: 'kick', viewers: '4', at: upstreamAt }]);
            } },
        });
        try {
            Date.now = () => recordedAt;
            await check('future sample is visible only as a subtotal on receipt', 4, false);
            Date.now = () => recordedAt + 15_001;
            await check('future sample stays incomplete after its timestamp passes on a cache hit', 4, false);
            assert.equal(reads, 1);
            Date.now = () => recordedAt + 60_001;
            await check('the same rejected future observation is still not evidence after a new fetch', 4, false);
            assert.equal(reads, 2);
            Date.now = () => recordedAt + 120_002;
            upstreamAt = Date.now();
            await check('a genuinely new observation recovers completeness', 4, true);
            assert.equal(reads, 3);
        } finally { Date.now = realClock; }
        openRestream._reset();
        openRestream.destinationsForSlot = (slot, options) => destinationViewers(slot, {
            ...options, injected: { sessionForStream: currentSession, destinationViewers: async () => response([{ platform: 'kick', viewers: '0', at: Date.now() }]) },
        });
        await check('OpenRestream can certify a fresh measured zero', 0, true);
        openRestream.destinationsForSlot = async () => ({ destinations: [], complete: false });
        await check('unavailable OpenRestream makes the subtotal incomplete', 0, false);
        openRestream.destinationsForSlot = async () => ({ destinations: [{ platform: 'kick', viewers: ' ' }], complete: true });
        await check('malformed OpenRestream count cannot certify a fallback zero', 0, false);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

run().then(() => {
    console.log('viewer count completeness passed');
    process.exit(0);
}, err => {
    console.error(err);
    process.exit(1);
});
