'use strict';

// The provider responses here are inert ordinary fixtures. Exercise the same number/proof and peak
// projection used by /api/streams, including late and sparse ordinary lifecycle notifications.
const assert = require('node:assert/strict');
process.env.LIVE_DRILL = '1';
const db = require('../server/db/database');
const manager = require('../server/streaming/restream-manager');
const relay = require('../server/integrations/chat-relay-service');
const rs = require('../server/integrations/robotstreamer-service');
const jobs = require('../server/utils/jobs');
const openre = require('../server/openre/destination-viewers');
const client = require('../server/openre/openre-client');
const totals = require('../server/streaming/viewer-totals');

const clock = Date.now;
let now = clock();
const start = now - 240_000;
const stream = { id: 100, user_id: 7, managed_stream_id: 9, started_at: new Date(start).toISOString(), viewer_count: 3 };
const common = { enabled: 1, user_id: stream.user_id, managed_stream_id: stream.managed_stream_id };
const poll = (youtube = false) => ({ kick: { serverFetchEnabled: false }, youtube: { serverFetchEnabled: youtube } });
let destination, robot, countOpenre, openreRows;
const peaks = [];
db.getRestreamDestinationsForSlot = async () => destination ? [destination] : [];
db.getRestreamDestinationById = async () => destination;
db.getRobotStreamerIntegrationForStream = async () => robot;
db.getStreamById = async () => ({ ...stream, is_live: 1 });
db.getPlatformConnection = async () => null;
// Exercise the real output lifecycle, but never open an outbound encoder/socket.
manager._startJsmpegRestream = (s) => { s.status = 'live'; s.startedAt = Date.now(); };
const startOutput = () => manager.startRestream(stream.id, destination, {
    protocol: 'jsmpeg', streamKey: 'fixture-input', forceIgnoreCooldown: true,
});
const localOutput = { server_url: 'rtmp://127.0.0.1:9/app', stream_key: 'fixture-output' };
db.clearRestreamDestinationCooldown = async () => {};
db.recordDestinationPeak = async (...row) => { peaks.push(row); };
db.getSetting = async () => 'inert-fixture';
client.enabled = () => countOpenre;
client.destinationViewers = async () => ({ session_id: 'fixture-session', live: true, destinations: openreRows });
require('../server/openre/mirror').sessionForStream = async (id) => id === stream.id
    ? { session_id: 'fixture-session', managed_stream_id: stream.managed_stream_id, state: 'live' } : null;
const deferred = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };
function reset() {
    destination = robot = null;
    countOpenre = false;
    openreRows = [];
    peaks.length = 0;
    openre._reset();
    rs.chatBridges.clear();
    rs._rsViewerCounts.clear();
    manager.sessions.clear();
    manager._viewerCountCache.clear();
    manager._stoppedViewerOutputs?.clear();
    manager._ytLastPoll.clear();
    manager._ytLiveVideo?.clear();
    manager.getViewerPollingConfig = async () => poll();
}
function session() {
    const key = `${stream.id}:${destination.id}`;
    manager.sessions.set(key, { key, streamId: stream.id, destId: destination.id, status: 'live' });
}
async function check(external, complete, label) {
    const receipt = await totals.forStream(stream);
    assert.deepEqual([receipt.external, receipt.total, receipt.complete], [external, external + 3, complete], label);
}
const attempt = async (name, run) => {
    reset();
    try { await run(); console.log(name + ': pass'); } catch (e) { console.error(name + ':', e); process.exitCode = 1; }
};
const broadcast = (id, time) => ({ id, start_time: time });
const provider = (id, count, time = start + 100) => ({ count, platformLive: true, providerId: id, providerStart: time });
const saved = (which, enabled = 1) => ({ enabled, token: 'inert-' + which, robot_id: String(which) });
const robots = (id, count) => ({ robots: [{ robots: [{ robot_id: id, viewers: count }] }] });
function bridge(which) {
    const config = saved(which);
    const item = { streamId: stream.id, userId: stream.user_id, managedStreamId: stream.managed_stream_id,
        robotId: config.robot_id, token: config.token, stopped: false };
    rs.chatBridges.set(stream.id, item);
    return item;
}
function robotCount(count) {
    rs.setRsViewerCount(stream.user_id, count, stream.managed_stream_id, {
        streamId: stream.id, sampledAt: now, count, token: robot.token, robotId: robot.robot_id,
    });
}

(async () => {
    Date.now = () => now;
    await attempt('Kick sparse and prior broadcast events', async () => {
        destination = { ...common, id: 27, platform: 'kick', channel_url: 'https://kick.com/fixture' };
        session();
        const k = { streamId: stream.id, streamStartedAt: stream.started_at, destId: destination.id, channelUrl: destination.channel_url };
        const emit = (count, live, value) => { now++; relay._noteKickViewerEvent(k, count, live, value); };
        emit(19, true, { id: 'unbound' });
        await check(0, false, 'unbound initial count is not the current broadcast');
        emit(0, false, { id: 'unbound' });
        emit(19, true, broadcast('previous-live', start - 1));
        emit(19, true, broadcast('future', now + 2000));
        await check(0, false, 'unbound stop, prior Live broadcast and future start are not evidence');
        emit(8, true, broadcast('current', start + 30));
        await check(8, true, 'dated current positive count');
        for (const [count, live, payload] of [[0, false, { id: 'earlier' }], [0, false, broadcast('not-bound', start + 31)],
            [19, true, broadcast('earlier', start + 20)], [19, true, { id: 'earlier' }], [19, true, {}]]) {
            emit(count, live, payload);
            assert.deepEqual([k.viewerCount, k.platformLive], [8, true], 'relay mirror also keeps the current count');
            await check(8, true);
        }
        emit(0, true, { id: 'current' });
        await check(0, true, 'same-identity zero needs no repeated start date');
        emit(0, false, { id: 'current' });
        await check(0, true, 'same-identity stop confirms offline');
        emit(19, true, broadcast('current', start + 30));
        await check(0, true, 'stopped broadcast cannot come back');
        emit(4, true, broadcast('next', start + 31));
        await check(4, true, 'newer broadcast starts normally');
        const timeOnly = (at, count) => manager.setViewerCount(destination.id, count, true, {
            streamId: stream.id, destination: destination.channel_url, sampledAt: ++now,
            count, platformLive: true, providerId: new Date(at).toISOString(), providerStart: at, providerIdFromStart: true,
        });
        assert.equal(timeOnly(start + 32, 14), true, 'official API can identify by valid start alone');
        emit(4, true, broadcast('named', start + 32));
        await check(4, true, 'same dated relay broadcast can provide the explicit ID');
        assert.equal(timeOnly(start + 32, 5), true);
        emit(0, false, { id: 'next' });
        await check(5, true, 'older explicit ID remains stale after a time-only official update');
        emit(0, false, { id: 'named' });
        await check(0, true, 'time-only official update cannot erase the current explicit binding');
    });
    for (const currentCount of [7, 0]) await attempt('Kick real Stop/Start with first verified count ' + currentCount, async () => {
        destination = { ...common, ...localOutput, id: 28, platform: 'kick', channel_url: 'https://kick.com/fixture' };
        const k = { streamId: stream.id, streamStartedAt: stream.started_at, destId: destination.id, channelUrl: destination.channel_url };
        const emit = (count, live, value) => { now++; relay._noteKickViewerEvent(k, count, live, value); };
        const first = await startOutput();
        const old = broadcast('old', now - 50); // already running on the first local start
        emit('18', true, old);
        await check(18, true);
        await manager._runRestart(first);
        assert.equal(manager.sessions.get(first.key), first);
        emit('19', true, { id: 'old' });
        await check(19, true, 'automatic encoder reconnect is still the same upstream broadcast');

        now += 15000;
        manager.stopRestream(stream.id, destination.id);
        emit(90, true, old);
        assert.equal(Number(k.viewerCount), 19, 'a callback while the output is stopped cannot replace the mirror reading');
        const next = await startOutput();
        assert.notEqual(next, first);
        const nextStart = now;
        const before = [
            [90, true, old], [90, true, { id: 'old' }], [90, true, { ...old, id: 'previously-unseen' }],
            [90, true, { id: 'unbound' }], [0, false, {}], [0, false, { id: 'old' }], [0, false, old],
        ];
        for (const args of before) {
            emit(...args);
            await check(19, false, 'previous or unbound events cannot certify the replacement');
            assert.equal(Number(k.viewerCount), 19);
        }
        manager.getViewerPollingConfig = async () => ({ kick: { serverFetchEnabled: true }, youtube: { serverFetchEnabled: false } });
        const oldOfficial = provider('old', 99, old.start_time);
        const officialWithoutBinding = { count: 0, platformLive: false };
        const officialFuture = provider('future', 99, now + 60_000);
        const checkOfficial = async (count, complete) => {
            for (const reading of [oldOfficial, officialWithoutBinding, officialFuture]) {
                manager._fetchKickViewerCount = async () => reading;
                await manager._pollViewerCounts();
                await check(count, complete, 'a delayed, unbound or future official sample is not replacement evidence');
            }
        };
        await checkOfficial(19, false);

        emit(String(currentCount), true, broadcast('current', nextStart));
        await check(currentCount, true, 'fresh provider observation including zero is evidence');
        for (const args of before) {
            emit(...args);
            await check(currentCount, true, 'previous or unbound events cannot overwrite good evidence');
            assert.equal(Number(k.viewerCount), currentCount);
        }
        await checkOfficial(currentCount, true);
        emit(0, true, { id: 'current' });
        await check(0, true, 'a started current provider with a sparse but exact ID can reach zero');
        emit(0, false, { id: 'current' });
        await check(0, true, 'a sparse stop for the current bound broadcast can confirm the close');
        emit(37, true, { id: 'current' });
        assert.equal(k.platformLive, false, 'delayed current-broadcast event does not reopen a confirmed close');
        emit(4, true, broadcast('third', now));
        await check(4, true, 'a genuine subsequent upstream broadcast can bind on this same output');
    });
    for (const order of ['old-first', 'new-first']) await attempt('Twitch saved-channel edit ' + order, async () => {
        destination = { ...common, id: 25, platform: 'twitch', channel_url: 'https://twitch.tv/fixture-before' };
        session();
        const oldStarted = deferred(), old = deferred();
        manager._fetchTwitchViewerCount = (url) => {
            if (url.endsWith('before')) { oldStarted.release(); return old.promise; }
            return Promise.resolve(provider('new', 0));
        };
        const oldPoll = manager._pollViewerCounts();
        await oldStarted.promise;
        destination = { ...destination, channel_url: 'https://twitch.tv/fixture-after' };
        manager.clearDestinationViewerCount(destination.id);
        await check(0, false, 'cleared until new site responds');
        if (order === 'new-first') { now++; await manager._pollViewerCounts(); await check(0, true); }
        old.release(provider('old', 21));
        await oldPoll;
        await check(0, order === 'new-first', 'previous in-flight channel cannot repopulate');
        if (order === 'old-first') { now++; await manager._pollViewerCounts(); await check(0, true, 'new zero remains verified'); }
    });

    for (const [firstCount, order] of [[0, 'old-first'], [0, 'new-first'], [7, 'old-first'], [7, 'new-first']]) {
        await attempt('Twitch real Stop/Start and reconnect ' + firstCount + ' ' + order, async () => {
            destination = { ...common, ...localOutput, id: 29, platform: 'twitch', channel_url: 'https://twitch.tv/fixture' };
            const first = await startOutput();
            const oldStart = now - 100;
            manager._fetchTwitchViewerCount = async () => provider('old', 27, oldStart);
            await manager._pollViewerCounts();
            await check(27, true);
            await manager._runRestart(first);
            await manager._pollViewerCounts();
            await check(27, true, 'ordinary encoder reconnect retains current provider proof');

            const entered = deferred(), pending = deferred();
            manager._fetchTwitchViewerCount = () => { entered.release(); return pending.promise; };
            now++;
            const oldPoll = manager._pollViewerCounts();
            await entered.promise;
            manager.stopRestream(stream.id, destination.id);
            now = (Math.floor(now / 1000) + 15) * 1000 + 500;
            const replacement = await startOutput();
            assert.notEqual(replacement, first);
            const replacementStart = Math.floor(now / 1000) * 1000; // Helix timestamps use whole seconds.
            await check(0, false, 'a restarted output must not retain the prior total');
            for (const answer of [provider('old', 27, oldStart), provider('old', 27, now),
                provider('earlier', 27, oldStart), provider('future', 27, now + 10000),
                { count: 0, platformLive: false }, null]) {
                manager._fetchTwitchViewerCount = async () => answer;
                await manager._pollViewerCounts();
                await check(0, false, 'old/live-less reply cannot certify the replacement');
            }
            const fresh = async () => {
                now++;
                manager._fetchTwitchViewerCount = async () => provider('replacement', firstCount, replacementStart);
                await manager._pollViewerCounts();
                await check(firstCount, true, 'new broadcast verifies explicit zero or positive');
            };
            if (order === 'new-first') await fresh();
            pending.release(provider('old', 29, oldStart));
            await oldPoll;
            await check(order === 'new-first' ? firstCount : 0, order === 'new-first');
            if (order === 'old-first') await fresh();
            manager._fetchTwitchViewerCount = async () => provider('old', 29, oldStart);
            await manager._pollViewerCounts();
            await check(firstCount, true, 'later polls of old upstream identity cannot displace replacement proof');
            manager._fetchTwitchViewerCount = async () => ({ count: 0, platformLive: false, measuredLive: false });
            await manager._pollViewerCounts();
            await check(0, true, 'a genuine empty Helix array can clear a previously identified replacement');
        });
    }
    let tick;
    jobs.every = (_name, _ms, update) => { tick = update; return () => {}; };
    rs._startRsViewerPolling();
    await attempt('RobotStreamer saved rotation and stale bridge', async () => {
        robot = saved(15);
        bridge(14);
        robotCount(0);
        let calls = 0;
        rs.robotPageLoad = async (_token, robotId) => { calls++; return robots(robotId, 19); };
        await tick();
        await check(0, true, 'stale bridge cannot replace the directly validated zero');
        assert.equal(calls, 0, 'do not poll a superseded robot');
        bridge(15);
        rs.robotPageLoad = async (_token, robotId) => robots(robotId, 8);
        now++;
        await tick();
        await check(8, true, 'the current bridge still measures a positive count');
    });
    for (const [change, newFirst] of [['replace', false], ['replace', true], ['disable', true], ['unlink', true], ['relink-same', true]]) {
        await attempt('RobotStreamer in-flight ' + change + (newFirst ? ' new-first' : ' old-first'), async () => {
            robot = saved(14);
            bridge(14);
            const entered = deferred(), pending = deferred();
            rs.robotPageLoad = () => { entered.release(); return pending.promise; };
            const previous = tick();
            await entered.promise;
            robot = change === 'unlink' ? null : change === 'disable' ? saved(14, 0) : saved(change === 'relink-same' ? 14 : 15);
            rs.clearRsViewerCount(stream.user_id, stream.managed_stream_id);
            const active = !!robot?.enabled;
            if (active && newFirst) { now++; robotCount(0); }
            pending.release(robots('14', 19));
            await previous;
            await check(0, active && newFirst, 'old async response cannot resurrect an obsolete count');
            if (active && !newFirst) { now++; robotCount(0); await check(0, true); }
        });
    }

    for (const arrivals of ['simultaneous', 'discover-later']) await attempt('YouTube real Stop/Start ' + arrivals, async () => {
        destination = { ...common, ...localOutput, id: 26, platform: 'youtube', channel_url: 'https://youtube.com/@fixture' };
        manager.getViewerPollingConfig = async () => poll(true);
        manager._resolveYouTubeChannelId = async () => 'fixture-channel';
        let advertised = ['earlier'];
        let searches = 0;
        const oldAt = now - 50;
        let newAt;
        manager._searchYouTubeLiveVideoIds = async () => { searches++; return advertised; };
        const from = (id) => id === 'latest' ? provider(id, 4, newAt) : provider(id, 22, oldAt);
        const videoReads = [];
        manager._fetchYouTubeVideoViewers = async (_token, ids) => {
            videoReads.push(ids);
            return Array.isArray(ids) ? ids.map(from) : from(ids);
        };
        const first = await startOutput();
        await manager._pollViewerCounts();
        await check(22, true);
        await manager._runRestart(first);
        now += 300_001;
        await manager._pollViewerCounts();
        assert.equal(searches, 1, 'automatic reconnect reuses this broadcast and its bounded lookup');
        await check(22, true);
        manager.stopRestream(stream.id, destination.id);
        now += 15_000;
        const next = await startOutput();
        assert.notEqual(next, first);
        newAt = now + 50;
        now += 100;
        if (arrivals === 'simultaneous') advertised = ['earlier', 'latest'];
        await manager._pollViewerCounts();
        assert.equal(searches, 2, 'new output begins discovery once');
        if (arrivals === 'discover-later') {
            await check(22, false, 'still-listed old video is only an incomplete display subtotal');
            advertised = ['earlier', 'latest'];
            now += 300_001;
            await manager._pollViewerCounts();
            await check(22, false, 'cooldown keeps the old subtotal without renewing evidence');
            assert.equal(searches, 2);
            now += 300_001;
            await manager._pollViewerCounts();
            assert.equal(searches, 3, 'retry may find the actual new video after the bounded cooldown');
        }
        await check(4, true);
        assert.equal(manager._viewerCountCache.get(destination.id).measurement.providerId, 'latest');
        const before = searches;
        now += 300_001;
        await manager._pollViewerCounts();
        assert.equal(searches, before, 'pinned current video uses the cheaper lookup rather than searching again');
        assert.equal(videoReads.at(-1), 'latest');
        await check(4, true);
    });
    await attempt('OpenRestream future subtotal, cache and refetch do not write a peak', async () => {
        countOpenre = true;
        const t = now;
        const future = { platform: 'twitch', channel_ref: 'fixture', viewers: 800, at: new Date(now + 90_000).toISOString() };
        openreRows = [future];
        await check(800, false);
        assert.deepEqual(peaks, []);
        now = t + 40_000;
        await check(800, false);
        assert.deepEqual(peaks, []);
        now = t + openre.CACHE_MS + 1;
        openreRows = [];
        await check(0, true);
        now = t + openre.CACHE_MS * 2 + 2;
        const current = { platform: 'kick', channel_ref: 'fixture', viewers: 0, at: new Date(now).toISOString() };
        openreRows = [future, current];
        await check(800, false, 're-observing the same rejected timestamp does not certify it');
        assert.deepEqual(peaks, [[100, 'kick', 0]], 'real current zero may be persisted, future count never may');
        openreRows = [];
        now += openre.CACHE_MS + 1;
        openreRows = [{ ...current, viewers: 6, at: new Date(now).toISOString() }];
        await check(6, true);
        assert.deepEqual(peaks.at(-1), [100, 'kick', 6]);
    });
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => { Date.now = clock; reset(); });
