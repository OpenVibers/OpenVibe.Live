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
    let robotConfig = { enabled: 1, robot_id: '14', token: 'saved-fixture' };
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
        streamId: stream.id, sampledAt: Date.now(), count, platformLive, providerId: 'current', providerStart: start + 1, ...options,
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
        rs._activePublish.clear();
        rs.chatBridges.set(stream.id, {});
        rsSample(-1);
        await check('active RobotStreamer bridge rejects negative evidence', -1, false);

        let robots = [{ robots: [{ robot_id: '14' }] }];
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
        await validateRobot(7, 9, 200);
        await check('validate does not attest the fallback for an absent robot count', 0, false);
        robots = [{ robots: [{ robot_id: '14', viewers: 0 }] }];
        await validateRobot(7, 9, 200);
        await check('validate attests a measured zero for the saved robot', 0, true);
        let releaseRobot;
        let signalRobot;
        const waitingForRobot = new Promise(resolve => { signalRobot = resolve; });
        rs.robotPageLoad = () => new Promise(resolve => { releaseRobot = resolve; signalRobot(); });
        const oldValidation = validateRobot(7, 9, 200);
        await waitingForRobot;
        robotConfig = { ...robotConfig, robot_id: '15' };
        releaseRobot({ robots: [{ robots: [{ robot_id: '14', viewers: 0 }] }] });
        await oldValidation;
        await check('late validation cannot verify the replacement robot', 0, false);
        rs.chatBridges.clear();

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

        destinations.push(kick, custom);
        session(kick);
        session(custom);
        const kickBridge = { streamId: stream.id, destId: kick.id, platformLive: false, viewerCount: '10' };
        relay._pushViewerCountToCache(kickBridge);
        destinations = [twitch, kick];
        await check('an unclassified Kick event cannot attest the saved offline state', 2, false);
        kickBridge.platformLive = true;
        relay._pushViewerCountToCache(kickBridge, '10', true, { id: 'old', start_time: start - 1 });
        await check('an old Kick broadcast contributes a numeric subtotal without certifying it', 12, false);
        relay._pushViewerCountToCache(kickBridge, '10', true, { id: 'current', start_time: start + 1 });
        destinations.push(custom);
        await check('a custom destination with no reading leaves mixed totals incomplete', 12, false);
        destinations = [twitch, kick];
        await check('all active destinations have a current measurement', 12, true);
        restream._fetchTwitchViewerCount = async () => ({ count: 2, platformLive: true, providerId: 'current', providerStart: start + 1 });
        relay.getViewerCount = () => 10;
        relay.getPlatformLive = () => true;
        relay._pushViewerCountToCache(kickBridge, null);
        await restream._pollViewerCounts();
        await check('reading a retained Kick bridge value does not renew a missing measurement', 12, false);

        restream.sessions.clear();
        destinations = [youtube];
        session(youtube);
        const fetchYouTube = restream._fetchYouTubeViewerCount.bind(restream);
        db.getSetting = async () => 'fixture';
        restream._resolveYouTubeChannelId = async () => 'fixture-channel';
        let videoId = 'old-video';
        restream._searchYouTubeLiveVideoId = async () => videoId;
        restream._fetchYouTubeVideoViewers = async (_, id) => ({
            count: 8, platformLive: true, providerId: id, providerStart: id === 'old-video' ? start - 1 : start + 1,
        });
        await fetchYouTube(youtube.channel_url, previous.id, start - 1000);
        let reading = await fetchYouTube(youtube.channel_url, stream.id, start);
        assert.equal(reading.providerId, 'old-video');
        videoId = 'new-video';
        reading = await fetchYouTube(youtube.channel_url, stream.id, start);
        assert.equal(reading.providerId, 'new-video', 'the old video cannot block new discovery after restart');
        restream._fetchYouTubeViewerCount = async () => ({ count: 0, platformLive: true, measuredCount: null });
        await restream._pollViewerCounts();
        await check('a YouTube display zero without concurrentViewers is incomplete', 0, false);
        restream._viewerCountCache.clear();
        destSample(youtube, 8, true, { sampledAt: Date.now() - 361000 });
        await restream._pollViewerCounts();
        await check('YouTube throttling can retain the number without renewing evidence', 8, false);

        destinations = [];
        const destinationViewers = openRestream.destinationsForSlot;
        const unavailableEvidence = [undefined, 'broken', Date.now() + 60_000, Date.now() - 61_000];
        for (const at of unavailableEvidence) {
            openRestream._reset();
            openRestream.destinationsForSlot = (slot, options) => destinationViewers(slot, {
                ...options, injected: { destinationViewers: async () => ({ destinations: [{ platform: 'kick', viewers: '3', at }] }) },
            });
            await check('OpenRestream retains the subtotal without certifying timestamp ' + at, 3, false);
        }
        openRestream._reset();
        openRestream.destinationsForSlot = (slot, options) => destinationViewers(slot, {
            ...options, injected: { destinationViewers: async () => ({ destinations: [{ platform: 'kick', viewers: '0', at: Date.now() }] }) },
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
