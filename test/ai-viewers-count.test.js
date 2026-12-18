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

    // The public API: the streams list and channel endpoints carry the AI count and include it in the total.
    const express = require('express');
    const http = require('http');
    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const getJson = (p) => new Promise((resolve, reject) => {
        http.get({ port: server.address().port, path: p }, (res) => {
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
    assert.match(read('public/js/app-home.js'), /includes up to \$\{aiPeak\} AI viewers/, 'home 24h chart names the AI viewers');
    assert.match(read('public/js/app-home.js'), /hero-stat-ai[\s\S]*aiNow = Number\(d\.aiViewersNow\)/, 'home poll updates the visible AI split and disclosure');
    assert.ok(!/People watching over the last/.test(read('public/js/app-home.js')), 'home 24h chart no longer calls the AI-inclusive total people watching');
    assert.match(read('server/menu-card.js'), /ai_viewer_count/, 'menu card shows watching · N AI');
    assert.match(read('server/home/digest.js'), /ai_viewer_count/, 'digest shows · N AI');

    assert.ok(!/activeViewerCount/.test(read('server/integrations/powerchat-platform.js')), 'PowerChat keeps its single unlabeled count without AI until the receiver shows the breakdown');
    const dbSrc = read('server/db/database.js');
    assert.ok(/GREATEST\(viewers - COALESCE\(ai_viewers, 0\), 0\)/.test(dbSrc), 'home watch hours and busiest hour subtract the AI part from viewer samples');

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
    // A queued sibling line fires while the settings write is still pending: it must post nothing.
    await engine._post(worker, { bot: 'bot1', text: 'sibling after pause', botRow: bots[0] });
    await engine._post(worker2, { bot: 'bot1', text: 'requested after pause', botRow: bots[0] });
    assert.strictEqual(posted, 0, 'no sibling line posts during the pause write');
    releaseWrite(); await pausing;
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
    settingsMod.getSettings = origSettings.get; settingsMod.updateSettings = origSettings.update;
    poster.log = origLog; engine._scheduleTick = origSchedule; engine._fold = origFold;

    console.log('ai-viewers-count: totals, label surfaces, separate storage, API, embed and active-count rule all carry AI viewers');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
