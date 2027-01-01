'use strict';
// Task CO (the owner): AI chat viewers count toward the live viewer total, shown openly, while humans and AI stay
// separate where counts are stored.
//   - viewer-totals: forStream returns { native, external, ai, total } (total = native + external + ai); attach sets
//     viewer_count (native), external_viewer_count, ai_viewer_count, total_viewer_count and viewer_counts;
//     liveTotal and liveBreakdown include AI; viewerPlaces lists AI viewers beside OpenVibe and adds it to the total.
//   - storage: streams.peak_viewers and viewer_snapshots.viewer_count remain human-only; ai_viewer_count,
//     ai_peak_viewers, viewer_snapshots.ai_viewer_count, stream_analytics.ai_* and viewer_samples.ai_viewers keep
//     the AI count apart so nothing is lost.
//   - the public API (/api/streams, /api/streams/channel/:username, /api/streams/channel/:username/viewers) returns
//     the AI count and the total includes it.
//   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-count.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

(async () => {
    const restream = require('../server/streaming/restream-manager');
    const rs = require('../server/integrations/robotstreamer-service');
    const bs = require('../server/streaming/broadcast-server');
    restream.getExternalViewerCountsForUser = async () => ({ total: 3, breakdown: [{ platform: 'twitch', count: 3 }] });
    rs.getRsViewerCount = () => 0;
    rs.chatBridges = new Map();
    rs._activePublish = new Set();
    bs.getViewerCount = () => 0;
    const engine = require('../server/ai/viewers/engine');
    engine.activeViewerCount = (id) => (Number(id) === 9500 ? 12 : 0);

    for (const f of ['../server/streaming/viewer-totals', '../server/streaming/viewer-places']) delete require.cache[require.resolve(f)];
    const vt = require('../server/streaming/viewer-totals');
    const { viewerPlaces } = require('../server/streaming/viewer-places');
    const a = { id: 9500, user_id: 950, managed_stream_id: 95, viewer_count: 5 };
    const b = { id: 9501, user_id: 950, managed_stream_id: 96, viewer_count: 2 };
    assert.deepStrictEqual(await vt.forStream(a), { native: 5, external: 3, ai: 12, total: 20, complete: true },
        'native + external + ai; total includes the running AI viewers');
    assert.deepStrictEqual(await vt.forStream(b), { native: 2, external: 3, ai: 0, total: 5, complete: true }, 'no worker, no AI');
    assert.strictEqual(await vt.liveTotal([a, b]), 25, 'site-wide live total counts AI viewers');
    assert.deepStrictEqual(await vt.liveBreakdown([a, b]), { native: 7, external: 6, ai: 12, total: 25 }, 'breakdown keeps native/external/ai apart');
    const rows = [{ ...a }, { ...b }];
    await vt.attach(rows);
    assert.deepStrictEqual(rows.map((r) => [r.viewer_count, r.external_viewer_count, r.ai_viewer_count, r.total_viewer_count]),
        [[5, 3, 12, 20], [2, 3, 0, 5]], 'attached rows keep human and AI counts apart and expose the total');
    assert.deepStrictEqual(rows[0].viewer_counts, { native: 5, external: 3, ai: 12, total: 20 });
    const places = viewerPlaces({ native: 5, ai: 12, platforms: [{ platform: 'twitch', name: 'Twitch', count: 3, url: null }] });
    assert.deepStrictEqual(places.places.map((p) => [p.key, p.count]), [['openvibe', 5], ['ai', 12], ['twitch', 3]]);
    assert.strictEqual(places.total, 20, 'viewer_places total includes AI viewers');

    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    require('../server/media-client').viewCounts = async () => ({});
    require('../server/openre/destination-viewers').destinationsForSlot = async () => ({ destinations: [], complete: true });
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (950, 'aitest', 'AI Test', ?)`)
        .run('aitest'.padEnd(32, 'k'));
    await db.ensureChannel(950);
    const ch = await db.getChannelByUserId(950);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at) OVERRIDING SYSTEM VALUE VALUES (9500, 950, ?, 'AI viewers live', 'irl', 'rtmp', 1, 5, ov_now())`).run(ch.id);

    // Humans and AI are recorded apart: updateViewerCount / peak_viewers stay human; ai_* columns hold AI.
    await db.run('UPDATE streams SET viewer_count = 0, peak_viewers = 0 WHERE id = 9500');
    await db.updateViewerCount(9500, 5);
    await db.updateAiViewerCount(9500, 12);
    let row = await db.get('SELECT viewer_count, peak_viewers, ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9500');
    assert.deepStrictEqual([row.viewer_count, row.peak_viewers, row.ai_viewer_count, row.ai_peak_viewers].map(Number), [5, 5, 12, 12],
        'human peak and AI peak are stored apart');
    await db.updateAiViewerCount(9500, 4);
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9500');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [4, 12], 'AI peak keeps its high-water mark');
    await db.insertViewerSnapshot(9500, 5, 1, 12);
    await db.insertViewerSnapshot(9500, 5, 0, 4);
    const snaps = await db.all('SELECT viewer_count, ai_viewer_count FROM viewer_snapshots WHERE stream_id = 9500 ORDER BY id');
    assert.deepStrictEqual(snaps.map((s) => [Number(s.viewer_count), Number(s.ai_viewer_count)]), [[5, 12], [5, 4]],
        'snapshots keep human viewer_count and ai_viewer_count in separate columns');
    const analytics = await db.computeAndCacheStreamAnalytics(9500);
    assert.strictEqual(analytics.avg_viewers, 5, 'human average uses human snapshots');
    assert.strictEqual(analytics.peak_viewers, 5, 'human peak stays human');
    assert.strictEqual(analytics.ai_peak_viewers, 12, 'AI peak recorded separately');
    assert.strictEqual(analytics.ai_avg_viewers, 8, 'AI average recorded separately');
    const sa = await db.get('SELECT avg_viewers, peak_viewers, ai_avg_viewers, ai_peak_viewers FROM stream_analytics WHERE stream_id = 9500');
    assert.deepStrictEqual([sa.avg_viewers, sa.peak_viewers, sa.ai_avg_viewers, sa.ai_peak_viewers].map(Number), [5, 5, 8, 12]);
    await db.recordViewerSample(20, 12);
    const sample = await db.get('SELECT viewers, ai_viewers FROM viewer_samples WHERE ai_viewers = 12 ORDER BY sampled_at DESC LIMIT 1');
    assert.deepStrictEqual([Number(sample.viewers), Number(sample.ai_viewers)], [20, 12], 'five-minute sample keeps the total and its AI part');
    // Without the caller's breakdown, the fallback stores the combined live total (people + AI), never the human-only sum
    // with the AI count beside it (which made watch hours subtract the AI twice).
    await db.run('UPDATE streams SET viewer_count = 5, ai_viewer_count = 12 WHERE id = 9500');
    const liveTotals = await db.get('SELECT COALESCE(SUM(viewer_count + COALESCE(ai_viewer_count,0))::float8,0) AS total, COALESCE(SUM(COALESCE(ai_viewer_count,0))::float8,0) AS ai FROM streams WHERE is_live = 1');
    await db.recordViewerSample();
    const fallback = await db.get('SELECT viewers, ai_viewers FROM viewer_samples ORDER BY ctid DESC LIMIT 1');
    assert.deepStrictEqual([Number(fallback.viewers), Number(fallback.ai_viewers)], [Number(liveTotals.total), Number(liveTotals.ai)],
        'the sampler fallback stores people + AI as the total and AI apart');
    await db.run('UPDATE streams SET viewer_count = 5, ai_viewer_count = 12 WHERE id = 9500');

    // The public API: the streams list and channel endpoints carry the AI count and include it in the total.
    const express = require('express');
    const http = require('http');
    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const getJson = (p, token) => new Promise((resolve, reject) => {
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        http.get({ port: server.address().port, path: p, headers }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(body), text: body }); } catch (e) { reject(new Error(`${p}: ${res.statusCode} ${body.slice(0, 200)}`)); } });
        }).on('error', reject);
    });
    const list = await getJson('/api/streams');
    assert.strictEqual(list.status, 200, list.text.slice(0, 300));
    const listed = list.body.streams.find((s) => Number(s.id) === 9500);
    assert.ok(listed, 'fixture live stream is listed');
    assert.strictEqual(Number(listed.ai_viewer_count), 12, 'list carries ai_viewer_count');
    assert.strictEqual(Number(listed.total_viewer_count), 20, 'list total includes AI');
    assert.deepStrictEqual(listed.viewer_counts, { native: 5, external: 3, ai: 12, total: 20 }, 'list exposes native/external/ai/total');
    assert.strictEqual(listed.viewer_count_complete, true, 'the list marks a verified total');
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
        VALUES (951, 'aivisitor', 'AI Test Visitor', ?)`).run('visitor'.padEnd(32, 'k'));
    for (const userId of [950, 951]) {
        const { token } = await db.createApiToken(userId, 'Public stream count test', ['read']);
        const signedIn = await getJson('/api/streams', token);
        assert.strictEqual(signedIn.status, 200);
        assert.deepStrictEqual(signedIn.body, list.body, 'broadcaster and visitor see the same public list');
    }
    const readDestinations = restream.getExternalViewerCountsForUser;
    restream.getExternalViewerCountsForUser = async () => ({ ...await readDestinations(), complete: false });
    try {
        const partial = await getJson('/api/streams');
        assert.strictEqual(partial.status, 200);
        const stream = partial.body.streams.find((s) => Number(s.id) === 9500);
        assert.strictEqual(stream.total_viewer_count, 20, 'existing cards still receive the known subtotal');
        assert.strictEqual(stream.viewer_count_complete, false, 'the list flags an incomplete subtotal');
    } finally {
        restream.getExternalViewerCountsForUser = readDestinations;
    }
    assert.strictEqual((await getJson('/api/streams?tag=invalid%21tag')).status, 400, 'invalid request is still refused');
    const chan = await getJson('/api/streams/channel/aitest?pollOnly=1');
    assert.strictEqual(chan.status, 200, chan.text.slice(0, 300));
    const live = (chan.body.streams || []).find((s) => Number(s.id) === 9500);
    assert.ok(live, 'channel answer carries the live stream');
    assert.strictEqual(Number(live.ai_viewer_count), 12);
    assert.strictEqual(Number(live.total_viewer_count), 20);
    assert.ok(live.viewer_places.places.some((p) => p.key === 'ai' && Number(p.count) === 12), 'channel viewer_places lists AI viewers');
    assert.strictEqual(Number(live.viewer_places.total), 20);
    const overlay = await getJson('/api/streams/channel/aitest/viewers');
    assert.strictEqual(overlay.status, 200, overlay.text.slice(0, 300));
    assert.ok(overlay.body.places.some((p) => p.key === 'ai' && Number(p.count) === 12), 'overlay places include AI viewers');
    assert.strictEqual(Number(overlay.body.total), 20, 'overlay total includes AI viewers');
    server.close();

    // Every live-count surface reads the shared fields and shows the AI label.
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.match(read('public/js/app-channel.js'), /vc-ai[\s\S]*· \$\{ai\} AI|`· \$\{ai\} AI`/, 'watch page shows · N AI');
    assert.match(read('public/js/app-home.js'), /stream-card-ai/, 'home cards show · N AI');
    assert.match(read('public/js/home-featured.js'), /hf-ai/, 'featured card shows · N AI');
    assert.match(read('public/kiosk.html'), /watching\$\{ai>0\?/, 'kiosk cards show · N AI');
    assert.match(read('public/js/channel-embed.js'), /aiViewers/, 'embed state carries the AI viewers');
    assert.match(read('public/obs/viewers.html'), /· \$\{fmt\(ai\)\} AI/, 'OBS overlay shows the AI breakdown visibly');
    // The stat board is drawn by public/js/home-hero-copy.js for the server and the browser alike; app-home.js
    // keeps the poll that updates it in place.
    assert.match(read('public/js/home-hero-copy.js'), /includes up to \$\{aiPeak\} AI viewers/, 'home 24h chart names the AI viewers');
    assert.match(read('public/js/home-hero-copy.js'), /class="hero-stat-ai"/, 'home board draws the visible AI split');
    assert.match(read('public/js/app-home.js'), /aiNow = Number\(d\.aiViewersNow\)[\s\S]*querySelector\('\.hero-stat-ai'\)[\s\S]*_homeWatchTitle\(aiNow/, 'home poll updates the visible AI split and disclosure');
    for (const f of ['public/js/app-home.js', 'public/js/home-hero-copy.js']) {
        assert.ok(!/People watching over the last/.test(read(f)), `home 24h chart no longer calls the AI-inclusive total people watching (${f})`);
    }
    assert.match(read('server/menu-card.js'), /ai_viewer_count/, 'menu card shows watching · N AI');
    assert.match(read('server/home/digest.js'), /ai_viewer_count/, 'digest shows · N AI');

    assert.ok(!/activeViewerCount/.test(read('server/integrations/powerchat-platform.js')), 'PowerChat keeps its single unlabeled count without AI until the receiver shows the breakdown');
    const dbSrc = read('server/db/database.js');
    assert.ok(/GREATEST\(viewers - COALESCE\(ai_viewers, 0\), 0\)/.test(dbSrc), 'home watch hours and busiest hour subtract the AI part from viewer samples');
    assert.match(read('public/js/stats-nerds.js'), /total includes AI viewers \(AI average \$\{exact\(d\.ai_avg/, 'Stats for Nerds names the AI part in its reading range');
    assert.match(read('public/js/stats-nerds.js'), /const nowAi = Number\(m\.ai\) > 0 \?/, 'Stats for Nerds shows current AI viewers even when recorded history has none');
    assert.match(read('public/js/stats-nerds.js'), /const peakAi = peakAt && peakAt\.ai_at_peak/, 'Stats for Nerds takes AI at the exact peak sample, not another observation');
    assert.match(read('public/js/stats-nerds.js'), /separate AI peak/, 'Stats for Nerds labels AI’s separate peak');
    assert.match(read('public/js/stats-nerds.js'), /AI viewers: avg \$\{exact\(p\.ai_avg/, 'Stats for Nerds tooltips name the AI split per bucket');
    assert.match(read('server/db/database.js'), /ai_avg.*ai_peak|ai_peak.*ai_avg/s, 'the historical reading series carries the AI split');

    // One active-count rule, active → paused → resumed → stopped (and muted slots are not active): the live count and
    // the saved count/peak follow it together.
    delete engine.activeViewerCount;
    const settingsMod = require('../server/ai/viewers/settings');
    const poster = require('../server/ai/viewers/poster');
    const origSettings = { get: settingsMod.getSettings, update: settingsMod.updateSettings };
    const origLog = poster.log;
    const origSchedule = engine._scheduleTick;
    const origFold = engine._fold;
    let runtime = { paused: false, muted: [] };
    settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] } });
    settingsMod.updateSettings = async (_id, patch) => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] }; };
    poster.log = async () => {};
    engine._scheduleTick = () => {};
    engine._fold = async () => {};
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at) OVERRIDING SYSTEM VALUE VALUES (9501, 950, ?, 'AI viewers second slot', 'irl', 'rtmp', 1, 2, ov_now()) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at) OVERRIDING SYSTEM VALUE VALUES (9502, 950, ?, 'AI viewers starting slot', 'irl', 'rtmp', 1, 1, ov_now()) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    const bots = Array.from({ length: 13 }, (_, i) => ({ username: `bot${i + 1}` }));
    const mkWorker = (streamId, list) => ({
        streamId, userId: 950, stream: { id: streamId, is_live: 1 }, bots: list,
        settings: { runtime: { paused: false, muted: [] } }, paused: false, stopped: false, stable: null, mode: 'normal',
        scheduler: { clear() {}, stop() {}, pending() { return 0; }, botShare() { return 0; }, linesLastMinute() { return 0; } },
        stats: { lines: 0, ticks: 0, skips: 0, cost: 0 }, foldTimer: null, tickTimer: null, intents: [],
    });
    const worker = mkWorker(9500, bots);
    const worker2 = mkWorker(9501, bots.slice(0, 4));
    engine.workers.set(9500, worker);      // first in the map, not the stream a command may name
    engine.workers.set(9501, worker2);
    await engine._syncAiViewerCount(worker);
    await engine._syncAiViewerCount(worker2);
    assert.strictEqual(engine.activeViewerCount(9500), 13, 'active: every roster slot counts');
    assert.strictEqual(engine.activeViewerCount(9501), 4, 'the second live slot has its own active count');
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9500');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [13, 13], 'active count saved and peak recorded');
    // Pause names the second stream (the requested stream), not merely the first worker in the map.
    await engine.onModCommand(950, 9501, ['pause'], {});
    assert.strictEqual(engine.activeViewerCount(9501), 0, 'paused: the requested stream is not active');
    assert.strictEqual(engine.activeViewerCount(9500), 0, 'the channel-wide pause reaches every live slot');
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9501');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [0, 4], 'paused clears the requested stream count, keeping its peak');
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9500');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [0, 13], 'paused clears the other stream count, keeping its peak');
    await engine.onModCommand(950, 9500, ['resume'], {});
    assert.strictEqual(engine.activeViewerCount(9500), 13, 'resumed: all active again');
    assert.strictEqual(engine.activeViewerCount(9501), 4, 'both live slots active again');
    await engine.onModCommand(950, 9501, ['mute', '@bot1'], {});
    assert.strictEqual(engine.activeViewerCount(9501), 3, 'a muted roster slot is not active');
    assert.strictEqual(engine.activeViewerCount(9500), 12, 'mute is channel-wide too');
    await engine.onModCommand(950, 9501, ['unmute', '@bot1'], {});
    assert.strictEqual(engine.activeViewerCount(9501), 4);
    // A line already queued in either stream's scheduler is dropped on pause BEFORE any settings/DB await, and
    // _post refuses a paused worker (even if a stale timer still fires).
    let cleared = 0;
    worker.scheduler.clear = () => { cleared++; };
    worker2.scheduler.clear = () => { cleared++; };
    let posted = 0;
    const origPost = poster.post;
    poster.post = async () => { posted++; return 1; };
    let releaseWrite = null;
    const origUpdate = settingsMod.updateSettings;
    settingsMod.updateSettings = (_id, patch) => new Promise((resolve) => { releaseWrite = () => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] }; resolve(); }; });
    const pausing = engine.onModCommand(950, 9501, ['pause'], {});
    assert.strictEqual(cleared, 2, 'pause clears both streams synchronously before awaiting the settings write');
    assert.strictEqual(worker.paused, true, 'the sibling worker is paused synchronously');
    assert.strictEqual(worker2.paused, true, 'the requested worker is paused synchronously');
    // A slot that registers while the pause write is in flight must be caught by the channel-wide save and cleared.
    const worker3 = mkWorker(9502, bots.slice(0, 2));
    let worker3Cleared = 0;
    worker3.scheduler.clear = () => { worker3Cleared++; };
    engine.workers.set(9502, worker3);
    // A queued sibling line fires while the settings write is still pending: it must post nothing.
    await engine._post(worker, { bot: 'bot1', text: 'sibling after pause', botRow: bots[0] });
    await engine._post(worker2, { bot: 'bot1', text: 'requested after pause', botRow: bots[0] });
    assert.strictEqual(posted, 0, 'no sibling line posts during the pause write');
    releaseWrite(); await pausing;
    assert.strictEqual(worker3.paused, true, 'a worker registered during the pause write is paused when it lands');
    assert.strictEqual(worker3.settings.runtime.paused, true, 'and carries the fresh paused settings');
    assert.strictEqual(worker3Cleared >= 1, true, 'its queue is cleared too');
    const w3row = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9502');
    assert.strictEqual(Number(w3row.ai_viewer_count), 0, 'its saved AI count is cleared');
    engine.workers.delete(9502);
    // A worker whose cached runtime is stale still checks the owner's pause state right before sending.
    settingsMod.updateSettings = async (_id, patch) => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] }; };
    worker.paused = false; worker.settings.runtime.paused = false; runtime.paused = true;
    let workerCleared = 0;
    worker.scheduler.clear = () => { workerCleared++; };
    await engine._post(worker, { bot: 'bot1', text: 'stale worker line', botRow: bots[0] });
    assert.strictEqual(posted, 0, 'a stale worker does not send once the owner is paused');
    assert.strictEqual(worker.paused, true, 'the sending worker picks up the pause state');
    assert.ok(workerCleared >= 1, 'and drops its queue');
    runtime.paused = false; worker.paused = false; worker.settings.runtime.paused = false;
    // A slot already starting rechecks the owner's pause state before registering (not only the settings it read at entry).
    const origCfg = db.getChannelAiConfig, origGetStream = db.getStreamById, origEnsure = require('../server/ai/viewers/roster').ensureRoster;
    const origPeek = require('../server/chat/chat-reads').channelMaxIdPeek, origMax = require('../server/chat/chat-reads').channelMaxId;
    const roster = require('../server/ai/viewers/roster');
    const chatReads = require('../server/chat/chat-reads');
    let reads = 0, freshArgs = [];
    settingsMod.getSettings = async (_userId, cfgRow) => {
        reads++;
        freshArgs.push(cfgRow);
        // A stale settings row passed back would hide the pause that landed during startup.
        if (reads > 1 && cfgRow) return { runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 };
        return { runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] }, slots: {}, roster_size: 1 };
    };
    db.getChannelAiConfig = async () => ({ enabled: true });
    db.getStreamById = async (id) => ({ id, user_id: 950, protocol: 'rtmp', managed_stream_id: null, is_live: 1 });
    roster.ensureRoster = async () => { runtime.paused = true; return [bots[0]]; };
    chatReads.channelMaxIdPeek = async () => 0;
    chatReads.channelMaxId = async () => 0;
    await engine.startForStream({ id: 9599, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    assert.ok(reads >= 2, 'startForStream re-read the settings before registration');
    assert.strictEqual(freshArgs[freshArgs.length - 1], undefined, 'the startup recheck reads the current settings row, not the cached cfg row');
    const started = engine.workers.get(9599);
    assert.ok(started && started.paused === true, 'a slot that started while paused registers paused');
    assert.strictEqual(engine.activeViewerCount(9599), 0, 'and does not count as active AI viewers');
    await engine.stopForStream(9599);

    // An unavailable fresh settings read declines to start instead of registering stale viewers.
    let failRead = 2;
    let readCount = 0;
    const setStubs = (fn) => { settingsMod.getSettings = fn; };
    runtime.paused = false;
    setStubs(async () => {
        readCount++;
        if (readCount >= failRead) throw new Error('settings unavailable');
        return { runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 };
    });
    await engine.startForStream({ id: 9600, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    assert.strictEqual(engine.workers.has(9600), false, 'no worker registers when the final settings read fails');

    // A fresh disabled config declines to start even if the first read saw it enabled.
    let cfgCalls = 0;
    db.getChannelAiConfig = async () => ({ enabled: ++cfgCalls === 1 });
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    await engine.startForStream({ id: 9601, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    assert.strictEqual(engine.workers.has(9601), false, 'no worker registers when the fresh config is disabled');

    // A fresh roster size is honored (and a changed roster is what the worker carries).
    const rosterSizes = [];
    db.getChannelAiConfig = async () => ({ enabled: true });
    let settingsCalls = 0;
    settingsMod.getSettings = async () => {
        settingsCalls++;
        return { runtime: { paused: false, muted: [] }, slots: {}, roster_size: settingsCalls === 1 ? 1 : 3 };
    };
    roster.ensureRoster = async (_u, size) => { rosterSizes.push(size); return bots.slice(0, size); };
    await engine.startForStream({ id: 9602, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    const fresh = engine.workers.get(9602);
    assert.ok(fresh, 'the slot starts with the fresh roster');
    assert.strictEqual(fresh.bots.length, 3, 'the worker uses the fresh roster size');
    assert.strictEqual(rosterSizes[rosterSizes.length - 1], 3, 'the fresh roster lookup uses the fresh size');
    await engine.stopForStream(9602);

    // A roster edit during startup is caught by the snapshot comparison and the next attempt attaches the new roster.
    db.getChannelAiConfig = async () => ({ enabled: true, updated_at: 'same' });
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    let rosterCalls = 0;
    roster.ensureRoster = async () => { rosterCalls++; return rosterCalls === 1 ? [bots[0]] : [bots[0], bots[1]]; };
    await engine.startForStream({ id: 9603, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    const changed = engine.workers.get(9603);
    assert.ok(changed, 'startup retries a changing roster instead of attaching the old bots');
    assert.strictEqual(changed.bots.length, 2, 'the worker carries the roster from the matching snapshot');
    assert.ok(rosterCalls >= 3, 'the roster was re-read until two snapshots agreed');
    await engine.stopForStream(9603);

    // A pause that lands after the snapshot's last settings read (during its final roster read) must not leave an
    // active worker or persist a nonzero AI count: the final fresh read + synchronous pause intent catch it.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9604, 950, ?, 'AI viewers pause-during-startup', 'irl', 'rtmp', 1, 1, ov_now(), 0, 7) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    runtime = { paused: false, muted: [] };
    db.getChannelAiConfig = async () => ({ enabled: true, updated_at: 'same' });
    settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [] }, slots: {}, roster_size: 1 });
    let startupRosterCalls = 0;
    roster.ensureRoster = async () => {
        startupRosterCalls++;
        if (startupRosterCalls === 2) await engine.onModCommand(950, null, ['pause'], {});   // pause after settingsAfter, during botsAfter
        return [bots[0]];
    };
    await engine.startForStream({ id: 9604, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    const raceWorker = engine.workers.get(9604);
    assert.ok(raceWorker, 'the slot registered (paused) after the race');
    assert.strictEqual(raceWorker.paused, true, 'a pause during startup marks the registered worker paused');
    assert.strictEqual(engine.activeViewerCount(9604), 0, 'and it does not count as active AI viewers');
    const raceRow = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9604');
    assert.deepStrictEqual([raceRow.ai_viewer_count, raceRow.ai_peak_viewers].map(Number), [0, 7], 'no nonzero AI count is persisted after the pause (peak kept)');
    await engine.stopForStream(9604);

    db.getChannelAiConfig = origCfg; db.getStreamById = origGetStream; roster.ensureRoster = origEnsure;
    chatReads.channelMaxIdPeek = origPeek; chatReads.channelMaxId = origMax;
    runtime.paused = false;
    settingsMod.updateSettings = origUpdate;
    poster.post = origPost;
    await engine.onModCommand(950, 9501, ['resume'], {});
    await engine.stopForStream(9501);
    assert.strictEqual(engine.activeViewerCount(9501), 0, 'stopped: no worker, no active AI viewers');
    assert.strictEqual(engine.activeViewerCount(9500), 13, 'stopping one slot leaves the other active');
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9501');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [0, 4], 'stopped clears the live count and keeps the AI peak');
    await engine.stopForStream(9500);
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9500');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [0, 13], 'stopped clears the live count and keeps the AI peak');

    // A slot disabled in the final fresh settings does not start.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9605, 950, ?, 'AI viewers disabled slot', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9606, 950, ?, 'AI viewers refresh race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9608, 950, ?, 'AI viewers generation', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    const liveStub = db.getLiveStreamsByUserId;
    db.getLiveStreamsByUserId = async () => [];
    runtime = { paused: false, muted: [] };
    db.getChannelAiConfig = async () => ({ enabled: true });
    db.getStreamById = async (id) => ({ id, user_id: 950, protocol: 'rtmp', managed_stream_id: id === 9605 ? 95 : null, is_live: 1 });
    let slotReads = 0;
    settingsMod.getSettings = async () => {
        slotReads++;
        return { runtime: { paused: !!runtime.paused, muted: [] }, slots: slotReads <= 2 ? { 95: true } : { 95: false }, roster_size: 2 };
    };
    roster.ensureRoster = async (_u, size = 2) => bots.slice(0, size);
    await engine.startForStream({ id: 9605, user_id: 950, protocol: 'rtmp', managed_stream_id: 95 });
    assert.strictEqual(engine.workers.has(9605), false, 'a slot disabled in the final fresh settings does not start');

    // A config refresh reading stale settings cannot overwrite a pending owner pause.
    settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [] }, slots: {}, roster_size: 2 });
    const active = mkWorker(9606, bots.slice(0, 2));
    engine.workers.set(9606, active);
    await engine._syncAiViewerCount(active);
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9606');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [2, 2], 'the active worker starts at 2');
    let releasePauseWrite = null;
    settingsMod.updateSettings = (_id, patch) => new Promise((resolve) => {
        releasePauseWrite = () => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [] }; resolve(); };
    });
    const pausingRefresh = engine.onModCommand(950, 9606, ['pause'], {});
    assert.strictEqual(active.paused, true, 'the worker pauses synchronously');
    await engine.applyConfigForUser(950);
    assert.strictEqual(active.paused, true, 'a refresh cannot overwrite the pending pause');
    assert.strictEqual(active.settings.runtime.paused, true, 'and keeps the paused runtime on the worker');
    assert.strictEqual(engine._pausedNow(950), true, 'the pause intent still stands');
    row = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9606');
    assert.strictEqual(Number(row.ai_viewer_count), 0, 'the stale refresh writes no active count');
    releasePauseWrite(); await pausingRefresh;
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9606');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [0, 2], 'the pause lands at zero and keeps the legitimate peak');
    engine.workers.delete(9606);

    // A roster refresh must not overwrite a mute/unmute command that completed while the refresh awaited its roster.
    {
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
            OVERRIDING SYSTEM VALUE VALUES (9607, 950, ?, 'AI viewers mute refresh race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
        engine.channelControl.delete(950);
        runtime = { paused: false, muted: [] };
        settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] }, slots: {}, roster_size: 2 });
        settingsMod.updateSettings = async (_id, patch) => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] }; };
        db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
        db.getLiveStreamsByUserId = async () => [];
        const muteW = mkWorker(9607, bots.slice(0, 2));
        engine.workers.set(9607, muteW);
        await engine._syncAiViewerCount(muteW);
        const origEnsureMute = roster.ensureRoster;
        let muteDone = false;
        roster.ensureRoster = async () => {
            if (!muteDone) {
                muteDone = true;
                await engine.onModCommand(950, 9607, ['mute', '@bot1'], {});
            }
            return bots.slice(0, 2);
        };
        await engine.applyConfigForUser(950);
        assert.deepStrictEqual(muteW.settings.runtime.muted, ['bot1'], 'the refresh keeps the mute completed during its roster load');
        assert.strictEqual(engine.activeViewerCount(9607), 1, 'and the active count excludes the muted slot');
        const mrow = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9607');
        assert.strictEqual(Number(mrow.ai_viewer_count), 1, 'the saved count follows the muted roster');
        roster.ensureRoster = origEnsureMute;
        engine.workers.delete(9607);
        engine.channelControl.delete(950);
    }

    // A newer owner save must survive a refresh that happens while an earlier command's count write is still pending:
    // reconcile with the fresh saved settings, not the worker's older runtime.
    {
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
            OVERRIDING SYSTEM VALUE VALUES (9609, 950, ?, 'AI viewers owner save refresh race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
        engine.channelControl.delete(950);
        runtime = { paused: false, muted: [] };
        settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] }, slots: {}, roster_size: 2 });
        settingsMod.updateSettings = async (_id, patch) => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] }; };
        db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
        db.getLiveStreamsByUserId = async () => [];
        roster.ensureRoster = async () => bots.slice(0, 2);
        const ownerW = mkWorker(9609, bots.slice(0, 2));
        engine.workers.set(9609, ownerW);
        await engine._syncAiViewerCount(ownerW);
        const origSyncRace = engine._syncAiViewerCount;
        let releaseCountWrite = null, firstCount = true;
        engine._syncAiViewerCount = (x) => {
            if (firstCount) { firstCount = false; return new Promise((resolve) => { releaseCountWrite = () => resolve(); }); }
            return origSyncRace.call(engine, x);
        };
        const oldMute = engine.onModCommand(950, 9609, ['mute', '@bot1'], {});
        for (let i = 0; i < 50 && !releaseCountWrite; i++) await new Promise((r) => setImmediate(r));
        assert.ok(releaseCountWrite, 'the earlier mute command is awaiting its count write');
        // A newer owner save (routes PUT /config -> updateSettings then applyConfigForUser) mutes bot2 instead.
        runtime = { paused: false, muted: ['bot2'] };
        await engine.applyConfigForUser(950);
        engine._syncAiViewerCount = origSyncRace;
        releaseCountWrite();
        await oldMute;
        assert.deepStrictEqual(ownerW.settings.runtime.muted, ['bot2'], 'the newer owner save (bot2 muted) is not overwritten by the older command runtime');
        assert.deepStrictEqual(engine.activeBots(ownerW).map((x) => x.username), ['bot1'], 'bot2 stays muted and bot1 stays active');
        const orow = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9609');
        assert.strictEqual(Number(orow.ai_viewer_count), 1, 'the saved count reflects the newer owner save');
        engine.workers.delete(9609);
        engine.channelControl.delete(950);
    }

    // A delayed replacement settings read that returns an older mute list after a second mute completed must be
    // re-read: both bots muted in storage stay muted and the saved active count is 0 (not 1).
    {
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
            OVERRIDING SYSTEM VALUE VALUES (9613, 950, ?, 'AI viewers delayed read race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
        engine.channelControl.delete(950);
        runtime = { paused: false, muted: [] };
        settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] }, slots: {}, roster_size: 2 });
        settingsMod.updateSettings = async (_id, patch) => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] }; };
        db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
        db.getLiveStreamsByUserId = async () => [];
        roster.ensureRoster = async () => bots.slice(0, 2);
        const delayedW = mkWorker(9613, bots.slice(0, 2));
        engine.workers.set(9613, delayedW);
        await engine._syncAiViewerCount(delayedW);
        const origSyncDelayed = engine._syncAiViewerCount;
        let releaseFirstCount = null, firstCountDelayed = true;
        engine._syncAiViewerCount = (x) => {
            if (firstCountDelayed) { firstCountDelayed = false; return new Promise((resolve) => { releaseFirstCount = () => resolve(); }); }
            return origSyncDelayed.call(engine, x);
        };
        const firstMute = engine.onModCommand(950, 9613, ['mute', '@bot1'], {});
        for (let i = 0; i < 50 && !releaseFirstCount; i++) await new Promise((r) => setImmediate(r));
        assert.ok(releaseFirstCount, 'the first mute command is awaiting its count write');
        const baseGetDelayed = settingsMod.getSettings;
        let refreshReads = 0, delayedReadSnap = null, releaseDelayedRead = null;
        settingsMod.getSettings = async () => {
            const snap = await baseGetDelayed();
            refreshReads++;
            if (refreshReads === 2) {   // the refresh's commit re-read: return the snapshot written before the second mute
                delayedReadSnap = snap;
                return await new Promise((resolve) => { releaseDelayedRead = () => resolve(delayedReadSnap); });
            }
            return snap;
        };
        const refreshing = engine.applyConfigForUser(950);
        for (let i = 0; i < 50 && !releaseDelayedRead; i++) await new Promise((r) => setImmediate(r));
        assert.ok(releaseDelayedRead, 'the refresh commit re-read is delayed');
        releaseFirstCount();
        await firstMute;
        await engine.onModCommand(950, 9613, ['mute', '@bot2'], {});
        releaseDelayedRead();
        await refreshing;
        engine._syncAiViewerCount = origSyncDelayed;
        assert.deepStrictEqual(delayedW.settings.runtime.muted, ['bot1', 'bot2'], 'the delayed older read is re-read after the second mute');
        assert.strictEqual(engine.activeViewerCount(9613), 0, 'both bots stay muted');
        const drows = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9613');
        assert.strictEqual(Number(drows.ai_viewer_count), 0, 'the saved active count is zero with both bots muted');
        engine.workers.delete(9613);
        engine.channelControl.delete(950);
    }

    // A mute already pending when the refresh's replacement read starts: its completed settings write invalidates
    // the stale reread, keeping bot1 muted and active count 1 instead of reactivating it to 2.
    {
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
            OVERRIDING SYSTEM VALUE VALUES (9614, 950, ?, 'AI viewers pending mute reread race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
        engine.channelControl.delete(950);
        runtime = { paused: false, muted: [] };
        settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] }, slots: {}, roster_size: 2 });
        db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
        db.getLiveStreamsByUserId = async () => [];
        roster.ensureRoster = async () => bots.slice(0, 2);
        const pendingW = mkWorker(9614, bots.slice(0, 2));
        engine.workers.set(9614, pendingW);
        await engine._syncAiViewerCount(pendingW);
        const baseUpdatePending = settingsMod.updateSettings;
        const baseGetPending = settingsMod.getSettings;
        let releasePendingWrite = null, pendingWriteStarted = false;
        settingsMod.updateSettings = async (_id, patch) => {
            pendingWriteStarted = true;
            await new Promise((resolve) => { releasePendingWrite = resolve; });
            runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] };
        };
        const mutingPending = engine.onModCommand(950, 9614, ['mute', '@bot1'], {});
        for (let i = 0; i < 50 && !pendingWriteStarted; i++) await new Promise((r) => setImmediate(r));
        assert.ok(pendingWriteStarted, 'the mute command is awaiting its settings write');
        let readsPending = 0, releasePendingRead = null, stalePendingSnap = null;
        settingsMod.getSettings = async () => {
            const snap = await baseGetPending();
            readsPending++;
            if (readsPending === 2) {
                stalePendingSnap = snap;
                return await new Promise((resolve) => { releasePendingRead = () => resolve(stalePendingSnap); });
            }
            return snap;
        };
        const refreshingPending = engine.applyConfigForUser(950);
        for (let i = 0; i < 50 && !releasePendingRead; i++) await new Promise((r) => setImmediate(r));
        assert.ok(releasePendingRead, 'the replacement read is delayed while the mute is still pending');
        releasePendingWrite();
        await mutingPending;
        releasePendingRead();
        await refreshingPending;
        settingsMod.getSettings = baseGetPending;
        settingsMod.updateSettings = baseUpdatePending;
        assert.deepStrictEqual(pendingW.settings.runtime.muted, ['bot1'], 'the completed pending mute write is not overwritten by the stale reread');
        assert.deepStrictEqual(engine.activeBots(pendingW).map((x) => x.username), ['bot2'], 'only bot2 remains active');
        const prow = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9614');
        assert.strictEqual(Number(prow.ai_viewer_count), 1);
        engine.workers.delete(9614);
        engine.channelControl.delete(950);
    }

    // A failed replacement read and a fourth still-invalidated read both leave the worker's newer runtime intact.
    for (const mode of ['failed', 'always-stale']) {
        const sid = mode === 'failed' ? 9615 : 9616;
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
            OVERRIDING SYSTEM VALUE VALUES (?, 950, ?, 'AI viewers unstable reread', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(sid, ch.id);
        engine.channelControl.delete(950);
        runtime = { paused: false, muted: [] };
        settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] }, slots: {}, roster_size: 2 });
        settingsMod.updateSettings = async (_id, patch) => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] }; };
        db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
        db.getLiveStreamsByUserId = async () => [];
        let releaseRoster = null;
        roster.ensureRoster = async () => {
            if (!releaseRoster) return await new Promise((resolve) => { releaseRoster = () => resolve(bots.slice(0, 2)); });
            return bots.slice(0, 2);
        };
        const unstableW = mkWorker(sid, bots.slice(0, 2));
        engine.workers.set(sid, unstableW);
        await engine._syncAiViewerCount(unstableW);
        const refreshingUnstable = engine.applyConfigForUser(950);
        for (let i = 0; i < 50 && !releaseRoster; i++) await new Promise((r) => setImmediate(r));
        assert.ok(releaseRoster, 'the refresh is paused before its roster commit');
        await engine.onModCommand(950, sid, ['mute', '@bot1'], {});
        const baseGetUnstable = settingsMod.getSettings;
        if (mode === 'failed') settingsMod.getSettings = async () => { throw new Error('settings down'); };
        else settingsMod.getSettings = async () => {
            await Promise.resolve();
            engine.noteSettingsWrite(950);
            return { runtime: { paused: false, muted: [] }, slots: {}, roster_size: 2 };   // every read is invalidated
        };
        releaseRoster();
        await refreshingUnstable;
        settingsMod.getSettings = baseGetUnstable;
        assert.deepStrictEqual(unstableW.settings.runtime.muted, ['bot1'], `${mode}: the newer mute survives`);
        assert.deepStrictEqual(engine.activeBots(unstableW).map((x) => x.username), ['bot2'], `${mode}: bot2 stays active, bot1 muted`);
        const urow = await db.get('SELECT ai_viewer_count FROM streams WHERE id = ?', [sid]);
        assert.strictEqual(Number(urow.ai_viewer_count), 1, `${mode}: saved active count stays 1`);
        engine.workers.delete(sid);
        engine.channelControl.delete(950);
    }

    // A mute whose write commits while the refresh's commit re-read is held: the revision bump around the write
    // rejects the stale 2-active snapshot, the retry reads the committed muted state and publishes 1 active.
    {
        const sid = 9617;
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
            OVERRIDING SYSTEM VALUE VALUES (?, 950, ?, 'AI viewers revision commit read race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(sid, ch.id);
        engine.channelControl.delete(950);
        runtime = { paused: false, muted: [] };
        const prevGet = settingsMod.getSettings, prevUpdate = settingsMod.updateSettings, prevRoster = roster.ensureRoster;
        db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
        db.getLiveStreamsByUserId = async () => [];
        roster.ensureRoster = async () => bots.slice(0, 2);
        const w = mkWorker(sid, bots.slice(0, 2));
        engine.workers.set(sid, w);
        await engine._syncAiViewerCount(w);
        const readSnap = () => ({ runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] }, slots: {}, roster_size: 2 });
        let reads = 0, releaseLockRead = null, releaseCommitRead = null, holdNew = true;
        const held = [];
        settingsMod.getSettings = async () => {
            const snap = readSnap();
            reads++;
            if (reads === 1) return await new Promise((resolve) => { releaseLockRead = () => resolve(snap); });
            if (reads === 2) return snap;   // the refresh initial snapshot, before the mute write commits
            if (reads === 3) return await new Promise((resolve) => { releaseCommitRead = () => resolve(snap); });
            if (holdNew) {
                // Resolve the refresh retry and the mute post-commit read independently: their microtask order is not
                // part of the contract, so tag which caller holds each entry.
                const fromRefresh = new Error().stack.includes('applyConfigForUser');
                return await new Promise((resolve) => { held.push({ snap, resolve, fromRefresh }); });
            }
            return snap;
        };
        settingsMod.updateSettings = async (_id, patch) => {
            runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] };
            // Commit storage and release the held commit re-read before this write's promise continuation bumps the revision.
            if (releaseCommitRead) { const fn = releaseCommitRead; releaseCommitRead = null; fn(); }
        };
        try {
            const muting = engine.onModCommand(950, sid, ['mute', '@bot1'], {});
            for (let i = 0; i < 50 && !releaseLockRead; i++) await new Promise((r) => setImmediate(r));
            assert.ok(releaseLockRead, 'the mute command waits on its initial read');
            const refreshing = engine.applyConfigForUser(950);
            for (let i = 0; i < 50 && !releaseCommitRead; i++) await new Promise((r) => setImmediate(r));
            assert.ok(releaseCommitRead, 'the refresh commit re-read is held');
            releaseLockRead();
            for (let i = 0; i < 50 && held.length < 2; i++) await new Promise((r) => setImmediate(r));
            assert.ok(held.length >= 2, 'the refresh retry read and the mute post-commit read are held');
            holdNew = false;
            const commandFresh = held.find((h) => !h.fromRefresh);
            const refreshHeld = held.filter((h) => h.fromRefresh);
            assert.ok(commandFresh && refreshHeld.length >= 1, 'both the refresh retry and the mute post-commit read are held');
            for (const h of refreshHeld) h.resolve(h.snap);
            await refreshing;
            assert.deepStrictEqual(w.settings.runtime.muted, ['bot1'], 'the refresh publishes the committed muted state, not the held stale snapshot');
            assert.deepStrictEqual(engine.activeBots(w).map((x) => x.username), ['bot2'], 'only bot2 is active after the refresh');
            const r1 = await db.get('SELECT ai_viewer_count FROM streams WHERE id = ?', [sid]);
            assert.strictEqual(Number(r1.ai_viewer_count), 1, 'the saved count is 1 while the mute post-commit read is still held');
            commandFresh.resolve(commandFresh.snap);
            await muting;
            assert.deepStrictEqual(w.settings.runtime.muted, ['bot1']);
            const r2 = await db.get('SELECT ai_viewer_count FROM streams WHERE id = ?', [sid]);
            assert.strictEqual(Number(r2.ai_viewer_count), 1, 'the saved count stays 1 after the older snapshot settles');
        } finally {
            settingsMod.getSettings = prevGet; settingsMod.updateSettings = prevUpdate; roster.ensureRoster = prevRoster;
            engine.workers.delete(sid); engine.channelControl.delete(950);
        }
    }

    // An older chat command's delayed post-commit snapshot cannot apply over a newer owner save: both bots stay
    // muted in storage and on the worker, and the saved count stays 0.
    {
        const sid = 9618;
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
            OVERRIDING SYSTEM VALUE VALUES (?, 950, ?, 'AI viewers owner save command race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(sid, ch.id);
        engine.channelControl.delete(950);
        runtime = { paused: false, muted: [] };
        const prevGet = settingsMod.getSettings, prevUpdate = settingsMod.updateSettings, prevRoster = roster.ensureRoster;
        db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
        db.getLiveStreamsByUserId = async () => [];
        roster.ensureRoster = async () => bots.slice(0, 2);
        const w = mkWorker(sid, bots.slice(0, 2));
        engine.workers.set(sid, w);
        await engine._syncAiViewerCount(w);
        const baseGet = async () => ({ runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] }, slots: {}, roster_size: 2 });
        let holdFresh = false, releaseFresh = null, freshSnap = null;
        settingsMod.getSettings = async () => {
            const snap = await baseGet();
            if (holdFresh) {
                holdFresh = false;
                freshSnap = snap;
                return await new Promise((resolve) => { releaseFresh = () => resolve(freshSnap); });
            }
            return snap;
        };
        settingsMod.updateSettings = async (_id, patch) => {
            runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] };
            holdFresh = true;   // the command's next read is its delayed post-commit snapshot
        };
        try {
            const muting = engine.onModCommand(950, sid, ['mute', '@bot1'], {});
            for (let i = 0; i < 50 && !releaseFresh; i++) await new Promise((r) => setImmediate(r));
            assert.ok(releaseFresh, 'the older command post-commit read is held');
            assert.deepStrictEqual(runtime.muted, ['bot1']);
            // A newer owner save (routes PUT /config: begin/write/end, then applyConfigForUser) mutes both bots.
            engine.beginSettingsWrite(950);
            try {
                await settingsMod.updateSettings(950, { runtime: { paused: false, muted: ['bot1', 'bot2'] } });
            } finally {
                engine.endSettingsWrite(950);
            }
            holdFresh = false;
            await engine.applyConfigForUser(950);
            assert.deepStrictEqual(w.settings.runtime.muted, ['bot1', 'bot2'], 'the owner save mutes both bots');
            const before = await db.get('SELECT ai_viewer_count FROM streams WHERE id = ?', [sid]);
            assert.strictEqual(Number(before.ai_viewer_count), 0, 'the owner save records zero active');
            releaseFresh();
            await muting;
            assert.deepStrictEqual(w.settings.runtime.muted, ['bot1', 'bot2'], 'the older command never applies its stale snapshot over the owner save');
            assert.deepStrictEqual(engine.activeBots(w), [], 'both bots stay muted');
            const after = await db.get('SELECT ai_viewer_count FROM streams WHERE id = ?', [sid]);
            assert.strictEqual(Number(after.ai_viewer_count), 0, 'the saved count stays zero with both bots muted');
        } finally {
            settingsMod.getSettings = prevGet; settingsMod.updateSettings = prevUpdate; roster.ensureRoster = prevRoster;
            engine.workers.delete(sid); engine.channelControl.delete(950);
        }
    }

    // A failed overlapping owner settings save must not cancel the moderator mute's worker update: once the
    // overlapping write settles (even without its own applyConfigForUser), the command reconciles the persisted mute.
    {
        const sid = 9619;
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
            OVERRIDING SYSTEM VALUE VALUES (?, 950, ?, 'AI viewers failed owner save reconcile', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(sid, ch.id);
        engine.channelControl.delete(950);
        runtime = { paused: false, muted: [] };
        const prevGet = settingsMod.getSettings, prevUpdate = settingsMod.updateSettings, prevRoster = roster.ensureRoster;
        db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
        db.getLiveStreamsByUserId = async () => [];
        roster.ensureRoster = async () => bots.slice(0, 2);
        const w = mkWorker(sid, bots.slice(0, 2));
        engine.workers.set(sid, w);
        await engine._syncAiViewerCount(w);
        const baseGet = async () => ({ runtime: { paused: !!runtime.paused, muted: [...(runtime.muted || [])] }, slots: {}, roster_size: 2 });
        let holdFresh = false, releaseFresh = null, freshSnap = null;
        settingsMod.getSettings = async () => {
            const snap = await baseGet();
            if (holdFresh) {
                holdFresh = false;
                freshSnap = snap;
                return await new Promise((resolve) => { releaseFresh = () => resolve(freshSnap); });
            }
            return snap;
        };
        settingsMod.updateSettings = async (_id, patch) => {
            runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [...((patch.runtime && patch.runtime.muted) || [])] };
            holdFresh = true;
        };
        try {
            const muting = engine.onModCommand(950, sid, ['mute', '@bot2'], {});
            for (let i = 0; i < 50 && !releaseFresh; i++) await new Promise((r) => setImmediate(r));
            assert.ok(releaseFresh, 'the mute post-commit read is held');
            assert.deepStrictEqual(runtime.muted, ['bot2'], 'storage records the mute');
            // A newer owner settings write starts and then fails (route finally ends the write, no applyConfigForUser).
            engine.beginSettingsWrite(950);
            holdFresh = false;
            releaseFresh();
            for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
            assert.deepStrictEqual(engine.activeBots(w).map((x) => x.username), ['bot1', 'bot2'], 'the command waits for the overlapping writer to settle');
            engine.endSettingsWrite(950);
            await muting;
            assert.deepStrictEqual(w.settings.runtime.muted, ['bot2'], 'the persisted mute reaches the worker after the failed save settles');
            assert.deepStrictEqual(engine.activeBots(w).map((x) => x.username), ['bot1'], 'only bot1 remains active');
            const r = await db.get('SELECT ai_viewer_count FROM streams WHERE id = ?', [sid]);
            assert.strictEqual(Number(r.ai_viewer_count), 1, 'the reconciled active count is saved');
        } finally {
            settingsMod.getSettings = prevGet; settingsMod.updateSettings = prevUpdate; roster.ensureRoster = prevRoster;
            engine.workers.delete(sid); engine.channelControl.delete(950);
        }
    }

    // An old worker generation cannot overwrite the current worker's count or leave a bogus peak.
    const oldWorker = mkWorker(9608, bots.slice(0, 2)); oldWorker.generation = 1;
    const currentWorker = mkWorker(9608, bots.slice(0, 1)); currentWorker.generation = 2;
    engine.streamGenerations.set(9608, 2);
    engine.workers.set(9608, currentWorker);
    await engine._syncAiViewerCount(oldWorker);
    await engine._queueAiCount(9608, () => 0, oldWorker.generation);
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9608');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [0, 0], 'the old worker writes neither count nor peak');
    await engine._syncAiViewerCount(currentWorker);
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9608');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [1, 1], 'the current worker writes its own count');
    await engine._queueAiCount(9608, () => 0, oldWorker.generation);
    row = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9608');
    assert.strictEqual(Number(row.ai_viewer_count), 1, 'an old stop cannot clear the current worker count');
    engine.workers.delete(9608);

    // A delayed refresh that computed its paused state before a completed Pause cannot reactivate the worker at commit.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9610, 950, ?, 'AI viewers delayed refresh', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9611, 950, ?, 'AI viewers resume race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9612, 950, ?, 'AI viewers roster drift', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    engine.channelControl.delete(950);
    runtime = { paused: false, muted: [] };
    settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [] }, slots: {}, roster_size: 2 });
    settingsMod.updateSettings = async (_id, patch) => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [] }; };
    const w10 = mkWorker(9610, bots.slice(0, 2));
    engine.workers.set(9610, w10);
    await engine._syncAiViewerCount(w10);
    db.getLiveStreamsByUserId = async () => {
        // The owner completes a pause while the refresh is between its settings read and its worker commit.
        await engine.onModCommand(950, 9610, ['pause'], {});
        return [];
    };
    await engine.applyConfigForUser(950);
    assert.strictEqual(w10.paused, true, 'a delayed refresh cannot reactivate the completed pause');
    assert.strictEqual(engine.activeViewerCount(9610), 0, 'nor count its roster after the pause');
    row = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9610');
    assert.strictEqual(Number(row.ai_viewer_count), 0, 'the persisted count stays zero after the delayed refresh');
    engine.workers.delete(9610);
    db.getLiveStreamsByUserId = liveStub;
    engine.channelControl.delete(950);

    // A delayed Resume cannot overwrite a newer completed Pause: settings commands are serialized and fenced by seq.
    const w11 = mkWorker(9611, bots.slice(0, 2));
    engine.workers.set(9611, w11);
    await engine._syncAiViewerCount(w11);
    runtime = { paused: false, muted: [] };
    await engine.onModCommand(950, 9611, ['pause'], {});   // completed pause: worker paused, count 0
    assert.strictEqual(w11.paused, true);
    const writes = [];
    settingsMod.updateSettings = (_id, patch) => new Promise((resolve) => {
        writes.push({ release: () => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [] }; resolve(); } });
    });
    const resumeP = engine.onModCommand(950, 9611, ['resume'], {});
    for (let i = 0; i < 50 && writes.length < 1; i++) await new Promise((r) => setImmediate(r));
    assert.strictEqual(writes.length, 1, 'the resume write started');
    const pauseP = engine.onModCommand(950, 9611, ['pause'], {});   // newer pause starts while resume write is pending
    assert.strictEqual(w11.paused, true, 'the newer pause takes effect synchronously');
    writes[0].release(); await resumeP;
    assert.strictEqual(w11.paused, true, 'the older resume commit cannot reactivate the completed pause');
    for (let i = 0; i < 50 && writes.length < 2; i++) await new Promise((r) => setImmediate(r));
    assert.strictEqual(writes.length, 2, 'the newer pause write is serialized after the resume');
    writes[1].release(); await pauseP;
    assert.strictEqual(runtime.paused, true, 'the persisted intent is the completed pause');
    assert.strictEqual(w11.paused, true);
    assert.strictEqual(engine.activeViewerCount(9611), 0);
    engine.workers.delete(9611);
    engine.channelControl.delete(950);

    // Roster drift during startup retries the snapshot and registers the new roster/count, never the old count.
    runtime = { paused: false, muted: [] };
    let rosterSize = 1, ensureCalls = 0;
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: rosterSize });
    roster.ensureRoster = async (_u, size) => {
        ensureCalls++;
        const list = bots.slice(0, size);
        if (ensureCalls === 3) rosterSize = 2;   // the roster grows between the first fresh roster read and its confirmation
        return list;
    };
    await engine.startForStream({ id: 9612, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    const w12 = engine.workers.get(9612);
    assert.ok(w12, 'the slot starts after retrying the drifted roster');
    assert.strictEqual(w12.bots.length, 2, 'the worker carries the new roster count, not the old one');
    assert.strictEqual(engine.activeViewerCount(9612), 2);
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = 9612');
    assert.deepStrictEqual([row.ai_viewer_count, row.ai_peak_viewers].map(Number), [2, 2], 'the saved count is the new roster count');
    assert.ok(ensureCalls > 3, 'the drift triggered a snapshot retry');
    await engine.stopForStream(9612);

    // A Resume awaiting the first slot's count write cannot unpause a second slot after a newer Pause has started.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9620, 950, ?, 'AI viewers two slots A', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9621, 950, ?, 'AI viewers two slots B', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    engine.channelControl.delete(950);
    runtime = { paused: true, muted: [] };
    settingsMod.getSettings = async () => ({ runtime: { paused: !!runtime.paused, muted: [] }, slots: {}, roster_size: 2 });
    settingsMod.updateSettings = async (_id, patch) => { runtime = { paused: !!(patch.runtime && patch.runtime.paused), muted: [] }; };
    const w20 = mkWorker(9620, bots.slice(0, 2)); w20.paused = true;
    const w21 = mkWorker(9621, bots.slice(0, 2)); w21.paused = true;
    engine.workers.set(9620, w20); engine.workers.set(9621, w21);
    const origSync = engine._syncAiViewerCount;
    let releaseFirstSync = null;
    const synced = [];
    engine._syncAiViewerCount = (x) => {
        synced.push(x.streamId);
        if (!releaseFirstSync) return new Promise((resolve) => { releaseFirstSync = resolve; });
        return Promise.resolve();
    };
    const resumeTwo = engine.onModCommand(950, 9620, ['resume'], {});
    for (let i = 0; i < 50 && !releaseFirstSync; i++) await new Promise((r) => setImmediate(r));
    assert.ok(releaseFirstSync, 'the resume reached its first slot count write');
    const pauseTwo = engine.onModCommand(950, 9621, ['pause'], {});   // newer pause starts while resume awaits the first count
    assert.strictEqual(w20.paused, true, 'the pause sync-pauses the first slot');
    assert.strictEqual(w21.paused, true, 'and the second slot');
    releaseFirstSync(); await resumeTwo;
    assert.strictEqual(w21.paused, true, 'the resume does not unpause the second slot after the newer pause');
    assert.deepStrictEqual(synced, [9620], 'the stale resume queues no second-slot count write');
    await pauseTwo;
    assert.strictEqual(w20.paused, true);
    assert.strictEqual(w21.paused, true);
    engine._syncAiViewerCount = origSync;
    engine.workers.delete(9620); engine.workers.delete(9621);
    engine.channelControl.delete(950);

    // Stopping while startup awaits the initial stream lookup leaves no producer waiter; the ended stream and a late
    // producer event register nothing and write no AI count.
    const sfu = require('../server/streaming/webrtc-sfu');
    const origFindProducer = sfu.findProducerByKind;
    sfu.findProducerByKind = () => null;
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9624, 950, ?, 'AI viewers media wait stop', 'irl', 'webrtc', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    roster.ensureRoster = async () => bots.slice(0, 1);
    let releaseLookup = null, live9624 = 1, lookups9624 = 0;
    db.getStreamById = async (id) => {
        if (id === 9624) {
            lookups9624++;
            if (lookups9624 === 1) await new Promise((r) => { releaseLookup = r; });
            return { id, user_id: 950, protocol: 'webrtc', managed_stream_id: null, is_live: live9624 };
        }
        return { id, user_id: 950, protocol: 'rtmp', managed_stream_id: null, is_live: 1 };
    };
    const waitingMediaStart = engine.startForStream({ id: 9624, user_id: 950, protocol: 'webrtc', managed_stream_id: null });
    for (let i = 0; i < 50 && !releaseLookup; i++) await new Promise((r) => setImmediate(r));
    assert.ok(releaseLookup, 'startup is awaiting its initial stream lookup');
    live9624 = 0;
    await engine.stopForStream(9624);
    releaseLookup();
    await waitingMediaStart;
    assert.strictEqual(engine.waiting.has(9624), false, 'no producer waiter is installed after the stop');
    assert.strictEqual(sfu.listenerCount('producer-added'), 0, 'and no producer listener is left');
    sfu.emit('producer-added', { roomId: 'stream-9624', producerId: 'v1', kind: 'video' });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(engine.workers.has(9624), false, 'a late producer does not register a worker');
    row = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9624');
    assert.strictEqual(Number(row.ai_viewer_count), 0, 'and never writes a nonzero AI count');
    sfu.findProducerByKind = origFindProducer;

    // A stream that is no longer live when the final roster confirmation settles does not register a worker.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9625, 950, ?, 'AI viewers ended startup', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    let live9625 = 1;
    db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    let releaseEndedRoster = null, endedRosterCalls = 0;
    roster.ensureRoster = async () => {
        endedRosterCalls++;
        if (endedRosterCalls === 2) {
            live9625 = 0;
            return await new Promise((resolve) => { releaseEndedRoster = () => resolve(bots.slice(0, 1)); });
        }
        return bots.slice(0, 1);
    };
    db.getStreamById = async (id) => id === 9625
        ? { id, user_id: 950, protocol: 'rtmp', managed_stream_id: null, is_live: live9625 }
        : { id, user_id: 950, protocol: 'rtmp', managed_stream_id: null, is_live: 1 };
    const endedStart = engine.startForStream({ id: 9625, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    for (let i = 0; i < 50 && !releaseEndedRoster; i++) await new Promise((r) => setImmediate(r));
    releaseEndedRoster();
    await endedStart;
    assert.strictEqual(engine.workers.has(9625), false, 'a stream that ended during startup registers no worker');
    row = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9625');
    assert.strictEqual(Number(row.ai_viewer_count), 0, 'and writes no AI count');

    // Ending the stream while startup awaits its final roster invalidates the pending start: no worker, no AI count.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9623, 950, ?, 'AI viewers stop race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
    db.getLiveStreamsByUserId = async () => [];
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    let releaseStopRoster = null;
    let stopRosterCalls = 0;
    roster.ensureRoster = async () => {
        stopRosterCalls++;
        if (stopRosterCalls === 2) {   // the final confirmation roster read, after both snapshots agreed
            return await new Promise((resolve) => { releaseStopRoster = () => resolve(bots.slice(0, 1)); });
        }
        return bots.slice(0, 1);
    };
    const startingThenStopped = engine.startForStream({ id: 9623, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    for (let i = 0; i < 50 && !releaseStopRoster; i++) await new Promise((r) => setImmediate(r));
    assert.ok(releaseStopRoster, 'the startup is waiting for its final roster');
    await engine.stopForStream(9623);
    releaseStopRoster();
    await startingThenStopped;
    assert.strictEqual(engine.workers.has(9623), false, 'the stopped stream registers no worker from the pending startup');
    row = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9623');
    assert.strictEqual(Number(row.ai_viewer_count), 0, 'and writes no nonzero AI count after stop');

    // A completed disable refresh fences an in-flight enabled startup: when its roster read finishes after the
    // refresh, it must not register a worker from the stale enabled config.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9622, 950, ?, 'AI viewers disable race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    let aiDisabled = false;
    db.getChannelAiConfig = async () => ({ enabled: !aiDisabled, updated_at: aiDisabled ? '2' : '1' });
    db.getLiveStreamsByUserId = async () => [];
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    let releaseDisableRoster = null;
    roster.ensureRoster = async () => {
        if (!releaseDisableRoster) {
            return await new Promise((resolve) => { releaseDisableRoster = () => resolve(bots.slice(0, 1)); });
        }
        return bots.slice(0, 2);
    };
    const startingWhileEnabled = engine.startForStream({ id: 9622, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    for (let i = 0; i < 50 && !releaseDisableRoster; i++) await new Promise((r) => setImmediate(r));
    assert.ok(releaseDisableRoster, 'the startup is waiting for its roster');
    aiDisabled = true;
    await engine.applyConfigForUser(950);
    assert.strictEqual(engine.workers.has(9622), false, 'the disable refresh completed with no worker');
    releaseDisableRoster();
    await startingWhileEnabled;
    assert.strictEqual(engine.workers.has(9622), false, 'the stale enabled startup does not register after the completed disable');
    row = await db.get('SELECT ai_viewer_count FROM streams WHERE id = 9622');
    assert.strictEqual(Number(row.ai_viewer_count), 0, 'the disabled channel records no AI viewers');

    // A stale refresh whose kill-switch await resolves after a newer worker took the stream must not stop the newer worker.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9626, 950, ?, 'AI viewers stale kill refresh', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
    db.getLiveStreamsByUserId = async () => [];
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    roster.ensureRoster = async () => bots.slice(0, 1);
    const staleW = mkWorker(9626, bots.slice(0, 1));
    const newerW = mkWorker(9626, bots.slice(0, 1));
    engine.workers.set(9626, staleW);
    const origKill = engine._killSwitch;
    let releaseKill = null, killCalls = 0;
    engine._killSwitch = async () => {
        killCalls++;
        if (killCalls === 1) return await new Promise((resolve) => { releaseKill = () => resolve(true); });
        return false;
    };
    const staleRefresh = engine.applyConfigForUser(950);
    for (let i = 0; i < 50 && !releaseKill; i++) await new Promise((r) => setImmediate(r));
    assert.ok(releaseKill, 'the refresh is awaiting the kill-switch read');
    engine.workers.set(9626, newerW);   // a newer worker now owns the stream
    releaseKill();
    await staleRefresh;
    assert.strictEqual(engine.workers.get(9626), newerW, 'the stale kill result did not stop the newer worker');
    assert.strictEqual(newerW.stopped, false);
    engine._killSwitch = origKill;
    engine.workers.delete(9626);

    // Stopping during the initial count write must not leave a repeating memory-fold timer behind a dead worker.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9627, 950, ?, 'AI viewers fold timer stop race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    engine.channelControl.delete(950);
    runtime = { paused: false, muted: [] };
    const origSyncCount = engine._syncAiViewerCount;
    let capturedWorker = null, releaseInitialCount = null;
    engine._syncAiViewerCount = (w) => {
        capturedWorker = w;
        return new Promise((resolve) => { releaseInitialCount = resolve; });
    };
    const foldRaceStart = engine.startForStream({ id: 9627, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    for (let i = 0; i < 50 && !releaseInitialCount; i++) await new Promise((r) => setImmediate(r));
    assert.ok(releaseInitialCount && capturedWorker, 'startup reached its initial AI count write');
    await engine.stopForStream(9627);
    releaseInitialCount();
    await foldRaceStart;
    engine._syncAiViewerCount = origSyncCount;
    assert.strictEqual(engine.workers.has(9627), false, 'the stopped worker stays gone after the count write settles');
    assert.strictEqual(capturedWorker.foldTimer, null, 'no repeating memory-fold timer is armed after the worker is gone');
    row = await db.get('SELECT ai_viewer_count, ai_peak_viewers FROM streams WHERE id = ?', [9627]);
    assert.strictEqual(Number(row.ai_viewer_count), 0, 'the stopped stream keeps a zero AI count');

    // A delayed startup whose startup wait is followed by a global Kill must not arm timers or reach a provider fold.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9628, 950, ?, 'AI viewers startup kill race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    engine.channelControl.delete(950);
    let killedNow = false, scheduled = 0, foldCalls = 0, startupWorker = null;
    engine._killSwitch = async () => killedNow;
    const prevLog = poster.log;
    poster.log = async (w, ev) => {
        if (ev && ev.event === 'info' && /engine v3 started/.test(String(ev.reason || ''))) killedNow = true;
    };
    const prevSchedule = engine._scheduleTick;
    engine._scheduleTick = () => { scheduled++; };
    const prevFold = engine._fold;
    engine._fold = async () => { foldCalls++; };
    const prevSync = engine._syncAiViewerCount;
    engine._syncAiViewerCount = (w) => { startupWorker = w; return prevSync.call(engine, w); };
    await engine.startForStream({ id: 9628, user_id: 950, protocol: 'rtmp', managed_stream_id: null });
    engine._syncAiViewerCount = prevSync;
    assert.ok(startupWorker, 'the startup registered and reached its waits');
    assert.strictEqual(engine.workers.has(9628), false, 'the killed startup leaves no worker');
    assert.strictEqual(scheduled, 0, 'the killed startup schedules no tick');
    assert.strictEqual(startupWorker.foldTimer, null, 'the killed startup arms no fold timer');
    assert.strictEqual(foldCalls, 0, 'the killed startup reaches no provider-facing fold');
    poster.log = prevLog; engine._scheduleTick = prevSchedule; engine._fold = prevFold;
    engine._killSwitch = origKill;

    // A delayed kill-switch result from an old tick must not stop the replacement worker that now owns the stream.
    const oldTickW = mkWorker(9629, bots.slice(0, 1));
    const replacementW = mkWorker(9629, bots.slice(0, 1));
    engine.workers.set(9629, oldTickW);
    let releaseOldKill = null;
    engine._killSwitch = () => new Promise((resolve) => { releaseOldKill = () => resolve(true); });
    const oldTick = engine._tick(oldTickW);
    for (let i = 0; i < 50 && !releaseOldKill; i++) await new Promise((r) => setImmediate(r));
    assert.ok(releaseOldKill, 'the old tick is awaiting the kill switch');
    oldTickW.stopped = true;
    engine.workers.set(9629, replacementW);
    releaseOldKill();
    await oldTick;
    assert.strictEqual(engine.workers.get(9629), replacementW, 'the delayed old tick leaves the replacement worker in place');
    assert.strictEqual(replacementW.stopped, false, 'the replacement worker was not stopped');
    assert.strictEqual(scheduled, 0, 'the old tick schedules no tick for a worker it no longer owns');
    engine.workers.delete(9629);
    engine._killSwitch = origKill;

    // After global Kill the fold timer path and stop path never reach the provider-facing fold.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9630, 950, ?, 'AI viewers killed fold', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    const killedFoldWorker = mkWorker(9630, bots.slice(0, 1));
    engine.workers.set(9630, killedFoldWorker);
    engine._killSwitch = async () => true;
    foldCalls = 0;
    engine._fold = async () => { foldCalls++; };
    await engine._foldIfCurrent(killedFoldWorker);
    assert.strictEqual(engine.workers.has(9630), false, 'the killed fold path stops the worker');
    assert.strictEqual(foldCalls, 0, 'the killed fold path calls no provider-facing fold');
    engine._killSwitch = origKill;
    engine._fold = origFold;

    // A refresh never inherits a dead owner's producer waiter: the stale listener is removed and a fresh fence installs one.
    {
        const { EventEmitter } = require('events');
        const sfu = new EventEmitter();
        sfu.findProducerByKind = () => null;
        const origStart = engine.startForStream;
        const startedWaiters = [];
        engine.startForStream = async (s) => { startedWaiters.push(s.id); };
        let aliveOld = true, aliveNew = true;
        assert.strictEqual(engine._waitsForMedia({ id: 9631, protocol: 'webrtc' }, sfu, false, () => aliveOld), true);
        aliveOld = false;   // the old config/start fence is stale after a refresh
        assert.strictEqual(engine._waitsForMedia({ id: 9631, protocol: 'webrtc' }, sfu, false, () => aliveNew), true);
        assert.strictEqual(sfu.listenerCount('producer-added'), 1, 'the stale waiter listener was replaced, not inherited');
        sfu.emit('producer-added', { roomId: 'stream-9631', kind: 'video' });
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(startedWaiters, [9631], 'the new owner waiter starts the stream once');
        assert.strictEqual(engine.waiting.has(9631), false, 'the waiter is cleaned after its producer arrives');
        engine.startForStream = origStart;
    }

    // An old refresh's delayed kill-switch result must not stop the worker a newer refresh already owns.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9632, 950, ?, 'AI viewers old refresh kill', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    engine.channelControl.delete(950);
    runtime = { paused: false, muted: [] };
    db.getLiveStreamsByUserId = async () => [];
    db.getChannelAiConfig = async () => ({ enabled: true, updated_at: '1' });
    settingsMod.getSettings = async () => ({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 });
    roster.ensureRoster = async () => bots.slice(0, 1);
    const refreshedW = mkWorker(9632, bots.slice(0, 1));
    engine.workers.set(9632, refreshedW);
    const ordinalKill = engine._killSwitch;
    let killCalls2 = 0, releaseOldRefreshKill = null;
    engine._killSwitch = async () => {
        killCalls2++;
        if (killCalls2 === 2) return await new Promise((resolve) => { releaseOldRefreshKill = () => resolve(true); });
        return false;
    };
    const oldRefresh = engine.applyConfigForUser(950);
    for (let i = 0; i < 80 && !releaseOldRefreshKill; i++) await new Promise((r) => setImmediate(r));
    assert.ok(releaseOldRefreshKill, 'the old refresh is awaiting its kill-switch result');
    await engine.applyConfigForUser(950);
    assert.strictEqual(engine.workers.get(9632), refreshedW, 'the newer refresh still owns the worker');
    releaseOldRefreshKill();
    await oldRefresh;
    assert.strictEqual(engine.workers.get(9632), refreshedW, 'the old refresh result leaves the refreshed worker in place');
    assert.strictEqual(refreshedW.stopped, false, 'and does not stop it');
    engine._killSwitch = ordinalKill;
    engine.workers.delete(9632);

    // A no-fold stop during the fold's last await suppresses the provider-facing fold dispatch.
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at, ai_viewer_count, ai_peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (9633, 950, ?, 'AI viewers fold stop race', 'irl', 'rtmp', 1, 1, ov_now(), 0, 0) ON CONFLICT (id) DO NOTHING`).run(ch.id);
    const foldStopW = mkWorker(9633, bots.slice(0, 1));
    engine.workers.set(9633, foldStopW);
    let releaseFoldKill = null, providerCalls = 0;
    const beforeFoldKill = engine._killSwitch;
    const beforeProvider = engine._providerFor;
    engine._killSwitch = () => new Promise((resolve) => { releaseFoldKill = () => resolve(false); });
    engine._providerFor = async () => { providerCalls++; return null; };
    const folding = engine._fold(foldStopW);
    for (let i = 0; i < 50 && !releaseFoldKill; i++) await new Promise((r) => setImmediate(r));
    assert.ok(releaseFoldKill, 'the fold is awaiting its kill switch');
    await engine.stopForStream(9633, { fold: false });
    releaseFoldKill();
    await folding;
    assert.strictEqual(providerCalls, 0, 'the timer-started fold dispatch is suppressed by the explicit no-fold stop');
    engine._killSwitch = beforeFoldKill;
    engine._providerFor = beforeProvider;

    // The fold fence also carries through foldAll's settings read/dispatch and the engine's post-result writes.
    {
        const fold = require('../server/ai/viewers/fold');
        let guardAlive = true;
        const foldWorker = { userId: 950, bots: [{ id: 'botf', username: 'botf', brain_json: '{}', msg_count: 1 }],
            botLines: new Map([['botf', ['one', 'two', 'three']]]), settings: {} };
        const saveGetConfig = db.getChannelAiConfig;
        db.getChannelAiConfig = async () => { guardAlive = false; return { settings_json: '{}' }; };
        const gated = await fold.foldAll(foldWorker, { provider: null, guard: async () => guardAlive });
        db.getChannelAiConfig = saveGetConfig;
        assert.strictEqual(gated, null, 'a stop during fold settings read dispatches no provider fold');
        assert.deepStrictEqual(foldWorker.botLines.get('botf'), ['one', 'two', 'three'], 'no memory was cleared without a fold');

        const foldW = mkWorker(9634, bots.slice(0, 1));
        foldW.foldDisabled = false;
        foldW.stats.cost = 0;
        engine.workers.set(9634, foldW);
        const origFoldAll = fold.foldAll;
        const origPosterLog = poster.log;
        const origProviderFor = engine._providerFor;
        const posted = [];
        poster.log = async (_w, ev) => { posted.push(ev); };
        engine._providerFor = async () => null;
        fold.foldAll = async (w, { guard }) => { assert.strictEqual(typeof guard, 'function'); w.foldDisabled = true; return { updated: 1, cost: 2.5, usage: { input: 1, output: 1 }, model: 'stub' }; };
        await engine._fold(foldW);
        fold.foldAll = origFoldAll;
        poster.log = origPosterLog;
        engine._providerFor = origProviderFor;
        assert.strictEqual(foldW.stats.cost, 0, 'a no-fold stop during foldAll suppresses the engine cost write after it returns');
        assert.ok(!posted.some((e) => e.event === 'fold'), 'and suppresses the post-fold receipt log');
        engine.workers.delete(9634);

        // The same stop fence reaches final admission after AI budget preflight, before any provider request.
        const aiService = require('../server/ai/ai-service');
        const llm = require('../server/ai/llm');
        const origEnabled = aiService.enabled, origRun = aiService.run, origRunOutcome = aiService.runOutcome;
        const origLlmEnabled = llm.isEnabled, origWithin = llm.withinBudget;
        const origFoldConfig = db.getChannelAiConfig;
        let preflightAlive = true, providerRuns = 0;
        aiService.enabled = () => true;
        aiService.run = async () => { providerRuns++; throw new Error('provider must not start after no-fold stop'); };
        aiService.runOutcome = async () => { providerRuns++; throw new Error('provider must not start after no-fold stop'); };   // viewer runs go through runOutcome
        llm.isEnabled = async () => { preflightAlive = false; return true; };
        llm.withinBudget = async () => true;
        db.getChannelAiConfig = async () => ({ settings_json: '{}' });
        const preflightFold = await fold.foldAll(foldWorker, { provider: null, guard: async () => preflightAlive });
        aiService.enabled = origEnabled; aiService.run = origRun; aiService.runOutcome = origRunOutcome; llm.isEnabled = origLlmEnabled; llm.withinBudget = origWithin;
        db.getChannelAiConfig = origFoldConfig;
        assert.strictEqual(preflightFold, null, 'a no-fold stop during AI budget preflight returns no fold result');
        assert.strictEqual(providerRuns, 0, 'the provider request never starts after the preflight stop');
    }

    // The fold guard reads Pause before Kill and rechecks Kill, fold-disabling stop and ownership after the awaits.
    {
        const fold = require('../server/ai/viewers/fold');
        const origFoldAll = fold.foldAll, origProvider = engine._providerFor, origKill = engine._killActive;
        const origPaused = engine._pausedFor, origLog = poster.log;
        const fw = mkWorker(9637, bots.slice(0, 1));
        fw.foldDisabled = false;
        engine.workers.set(9637, fw);
        let killOn = false, dispatched = 0, inFoldAll = false;
        engine._providerFor = async () => null;
        poster.log = async () => {};
        engine._pausedFor = async () => { if (inFoldAll) killOn = true; return false; };
        engine._killActive = async () => killOn;
        fold.foldAll = async (_w, { guard }) => { inFoldAll = true; if (await guard()) dispatched++; inFoldAll = false; return null; };
        await engine._fold(fw);
        assert.strictEqual(dispatched, 0, 'Kill enabled during the fold Pause read dispatches no fold run');

        killOn = false; inFoldAll = false; dispatched = 0;
        engine._pausedFor = async () => { if (inFoldAll) fw.foldDisabled = true; return false; };
        fold.foldAll = async (_w, { guard }) => { const ok = await guard(); if (ok) dispatched++; return null; };
        // Simulate a no-fold stop arriving during the final guard await before any provider run.
        engine._pausedFor = async () => { if (foldCallsArmed) fw.foldDisabled = true; return false; };
        var foldCallsArmed = true;
        fold.foldAll = async (_w, { guard }) => { foldCallsArmed = false; const ok = await guard(); if (ok) dispatched++; return null; };
        // Turn the stop on inside the foldAll guard's awaited pause read.
        let guardCalls = 0;
        engine._pausedFor = async () => { guardCalls++; if (guardCalls >= 3) fw.foldDisabled = true; return false; };
        await engine._fold(fw);
        assert.strictEqual(dispatched, 0, 'a fold-disabling stop during the Pause read dispatches no fold run');

        engine.workers.delete(9637);
        engine._pausedFor = origPaused; engine._killActive = origKill; engine._providerFor = origProvider;
        fold.foldAll = origFoldAll; poster.log = origLog;
    }

    // Pause intent blocks delayed AI dispatches: guard + actual tick and fast-reply paths.
    {
        const director = require('../server/ai/viewers/director');
        const context = require('../server/ai/context');
        const budget = require('../server/ai/viewers/budget');
        const origPlan = director.plan, origQuick = director.quickReply;
        const origStable = context.stablePrefix, origTail = context.volatileTail, origHeard = context.heardBlock, origSeen = context.seenBlock;
        const origStatus = budget.status, origQuiet = settingsMod.isQuietNow, origGetNow = settingsMod.getSettings, origGetStreamNow = db.getStreamById;
        const origVision = engine._maybeVision, origProviderForNow = engine._providerFor, origKillNow = engine._killActive, origPosterLogNow = poster.log;
        let pausedNow = false, dispatches = { plan: 0, reply: 0 }, planCalls = 0, replyCalls = 0;
        engine.channelControl.delete(950);
        settingsMod.getSettings = async () => ({ runtime: { paused: pausedNow, muted: [] }, slots: {}, roster_size: 1 });
        settingsMod.isQuietNow = () => false;
        budget.status = async () => ({ mode: 'normal', active: true, reason: null });
        context.stablePrefix = async () => ({ text: 'stable', at: Date.now() });
        context.volatileTail = async () => ({ text: 'volatile', hash: 'h', delta: { memoryId: null, newChat: true }, threads: [], chatMaxId: 1 });
        context.heardBlock = async () => ({ text: '', ageMs: null, count: 0 });
        context.seenBlock = async () => ({ text: '', ageMs: null });
        engine._maybeVision = async () => {};
        engine._providerFor = async () => null;
        engine._killActive = async () => false;
        poster.log = async () => {};
        director.plan = async ({ guard }) => { planCalls++; pausedNow = true; if (await guard()) { dispatches.plan++; return { plan: { lines: [], skip: true, notes: 'stub' }, usage: {}, cost: 0 }; } return null; };
        director.quickReply = async ({ guard }) => { replyCalls++; pausedNow = true; if (await guard()) { dispatches.reply++; return { text: 'hi', usage: {}, cost: 0 }; } return null; };
        const sw = mkWorker(9641, bots.slice(0, 1));
        sw.settings = { runtime: { paused: false, muted: [] }, lines_per_tick: 1, react_to_scene_changes: false, react_to_sounds: false,
            director_interval_sec: 20, idle_interval_sec: 60, max_words: 18, mention_fast_path_sec: 6, vision_policy: 'off',
            thread_idle_close_sec: 240, max_thread_turns: 6, quiet_allow_replies: true };
        Object.assign(sw, { tickTimer: null, foldTimer: null, lastTickAt: 0, lastVolatileHash: null, lastChatId: 0, lastSeenMemoryId: null,
            nextTickAt: Date.now() + 60000, lastSkipLogAt: Date.now(), lastRealInputAt: Date.now(),
            intents: [{ kind: 'streamer', text: 'hello', soft: false, at: Date.now() }] });
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, started_at)
            OVERRIDING SYSTEM VALUE VALUES (9641, 950, ?, 'Delayed Pause fixture', 'irl', 'rtmp', 1, ov_now())`).run(ch.id);
        assert.ok(!await db.getCurrentPublishedBroadcast(9641), 'an unstarted fixture is not eligible before its media arrives');
        assert.strictEqual(await db.noteStreamMedia(9641), true, 'RTMP media publishes the fixture');
        sw.stream = await origGetStream(9641);
        assert.strictEqual(Number((await db.getCurrentPublishedBroadcast(9641))?.id), 9641, 'the production publication query accepts the fixture');
        db.getStreamById = origGetStream;
        engine.workers.set(9641, sw);
        const guard = engine._aiGuard(sw);
        assert.strictEqual(await guard(), true, 'guard passes while running');
        pausedNow = true;
        assert.strictEqual(await guard(), false, 'persisted Pause blocks the guard');
        pausedNow = false;
        engine.channelControl.set(950, { paused: true, seq: 1, pending: 0 });
        assert.strictEqual(await guard(), false, 'synchronous Pause intent blocks the guard before its settings write');
        engine.channelControl.delete(950);
        // Kill enabled while the persisted Pause read is in flight still blocks (Pause is read before the final Kill check).
        {
            let releasePauseRead = null, killNow = false;
            const baseGet = settingsMod.getSettings;
            settingsMod.getSettings = async () => {
                if (!releasePauseRead) return await new Promise((resolve) => { releasePauseRead = () => { killNow = true; resolve({ runtime: { paused: false, muted: [] }, slots: {}, roster_size: 1 }); }; });
                return await baseGet();
            };
            engine._killActive = async () => killNow;
            const pendingGuard = engine._aiGuard(sw)();
            for (let i = 0; i < 50 && !releasePauseRead; i++) await new Promise((r) => setImmediate(r));
            assert.ok(releasePauseRead, 'guard is awaiting the persisted Pause value');
            releasePauseRead();
            assert.strictEqual(await pendingGuard, false, 'a Kill turned on during the Pause read still blocks the dispatch');
            settingsMod.getSettings = baseGet;
            engine._killActive = async () => false;
        }
        // A synchronous Pause arriving during the Kill read wins after it returns.
        {
            let releaseKill = null;
            engine._killActive = () => new Promise((resolve) => { releaseKill = () => resolve(false); });
            const pendingGuard = engine._aiGuard(sw)();
            for (let i = 0; i < 50 && !releaseKill; i++) await new Promise((r) => setImmediate(r));
            assert.ok(releaseKill, 'guard is awaiting the Kill read');
            engine.channelControl.set(950, { paused: true, seq: 1, pending: 0 });
            releaseKill();
            assert.strictEqual(await pendingGuard, false, 'a synchronous Pause during the Kill read blocks the dispatch');
            engine.channelControl.delete(950);
            engine._killActive = async () => false;
        }
        await engine._tick(sw);
        assert.strictEqual(planCalls, 1, 'the tick reached the delayed director caller');
        assert.strictEqual(dispatches.plan, 0, 'a Pause during delayed director planning dispatches no AI request');
        pausedNow = false;
        await engine._fastPath(sw, { line: 'hi bot @bot1', bots: ['bot1'], replyTo: 'x', msgId: 1 });
        assert.strictEqual(replyCalls, 1, 'the fast path reached the delayed quick-reply caller');
        assert.strictEqual(dispatches.reply, 0, 'a Pause during delayed quick reply dispatches no AI request');
        engine.workers.delete(9641);
        director.plan = origPlan; director.quickReply = origQuick;
        context.stablePrefix = origStable; context.volatileTail = origTail; context.heardBlock = origHeard; context.seenBlock = origSeen;
        budget.status = origStatus; settingsMod.isQuietNow = origQuiet; settingsMod.getSettings = origGetNow; db.getStreamById = origGetStreamNow;
        engine._maybeVision = origVision; engine._providerFor = origProviderForNow; engine._killActive = origKillNow; poster.log = origPosterLogNow;
    }

    db.getLiveStreamsByUserId = liveStub;
    db.getChannelAiConfig = origCfg; db.getStreamById = origGetStream;
    roster.ensureRoster = origEnsure;
    chatReads.channelMaxIdPeek = origPeek; chatReads.channelMaxId = origMax;
    settingsMod.getSettings = origSettings.get; settingsMod.updateSettings = origSettings.update;
    poster.log = origLog; engine._scheduleTick = origSchedule; engine._fold = origFold;

    console.log('ai-viewers-count: totals, label surfaces, separate storage, API, embed and active-count rule all carry AI viewers');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
