'use strict';
// One count of who is watching a live stream, everywhere it is shown (owner, 2026-12-17: for one stream the studio said
// 8, the home page's "Watching" 2 and its Live Now card 3). What this proves:
//   - viewer-totals counts OpenVibe's own as the larger of the stored count and the open players, adds each restream
//     destination, and RobotStreamer only while its restream or chat bridge is on;
//   - liveTotal sums every live stream; attach gives rows their total_viewer_count;
//   - /api/streams, the home strip's "Watching" (hero, stats-live, the server-rendered home), its five-minute samples,
//     the featured card, the side rail and Happening Now's "Live now" all read it.
//   node test/one-viewer-count.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');

(async () => {
    const restream = require('../server/streaming/restream-manager');
    const rs = require('../server/integrations/robotstreamer-service');
    const bs = require('../server/streaming/broadcast-server');
    restream.getExternalViewerCountsForUser = async (userId) => (userId === 1
        ? { total: 4, breakdown: [{ platform: 'twitch', count: 3 }, { platform: 'kick', count: 1 }] }
        : { total: 0, breakdown: [] });
    rs.setRsViewerCount(2, 5, 12);                    // RobotStreamer's own answer for slot 12, just now
    rs.chatBridges = new Map([[3407, {}]]);          // stream 3407's RobotStreamer bridge is on; stream 9's is not
    rs._activePublish = new Set();
    bs.getViewerCount = (id) => (id === 3407 ? 7 : 0);

    const vt = require('../server/streaming/viewer-totals');
    const a = { id: 3407, user_id: 1, managed_stream_id: 11, viewer_count: 6, started_at: new Date(Date.now() - 1000) };
    rs.getIntegrationForStream = async () => ({ enabled: true, token: 'fixture', robot_id: '1' });
    rs.setRsViewerCount(1, 2, 11, {
        streamId: a.id, sampledAt: Date.now(), count: 2, token: 'fixture', robotId: '1',
    });
    const b = { id: 9, user_id: 2, managed_stream_id: 12, viewer_count: 3 };
    assert.deepStrictEqual(await vt.forStream(a), { native: 7, external: 6, ai: 0, total: 13, complete: true },
        'OpenVibe: the larger of 6 stored and 7 players; Twitch 3 + Kick 1 + RobotStreamer 2');
    assert.deepStrictEqual(await vt.forStream(b), { native: 3, external: 0, ai: 0, total: 3, complete: true },
        'RobotStreamer adds nothing while its restream is off');
    assert.strictEqual(await vt.liveTotal([a, b]), 16, 'everyone watching, every place counted');
    const rows = [{ ...a }, { ...b }];
    await vt.attach(rows);
    assert.deepStrictEqual(rows.map((r) => [r.viewer_count, r.total_viewer_count]), [[7, 13], [3, 3]]);
    assert.deepStrictEqual(await vt.forStream(null), { native: 0, external: 0, ai: 0, total: 0, complete: true });
    // Upstream missing a platform count: keep the known subtotal, but mark it incomplete so it is not called all platforms.
    const originalExternal = restream.getExternalViewerCountsForUser;
    restream.getExternalViewerCountsForUser = async () => ({ total: 4, breakdown: [{ platform: 'youtube', count: null }], complete: false });
    delete require.cache[require.resolve('../server/streaming/viewer-totals')];
    const vtIncomplete = require('../server/streaming/viewer-totals');
    const partial = await vtIncomplete.forStream(a);
    assert.deepStrictEqual(partial, { native: 7, external: 6, ai: 0, total: 13, complete: false }, 'known subtotal kept, completeness is separate');
    assert.strictEqual(await vtIncomplete.liveTotal([a]), 13, 'homepage sum keeps known viewers when a count is missing');
    restream.getExternalViewerCountsForUser = originalExternal;
    delete require.cache[require.resolve('../server/streaming/viewer-totals')];
    // one-viewer-count::rs-unknown (W3-USAGE-02 review): RobotStreamer on but no count from it in the last two minutes
    // (its poll failing or slow, or not run yet) adds 0 to the known subtotal, and that 0 is unknown: the total is not
    // every place counted, so Happening Now says "at least" and the digest never says "all platforms".
    const vtRs = require('../server/streaming/viewer-totals');
    rs._rsViewerCounts.set('1:11', { count: 2, fetchedAt: Date.now() - 5 * 60_000 });
    assert.deepStrictEqual(await vtRs.forStream(a), { native: 7, external: 4, ai: 0, total: 11, complete: false }, 'rs-unknown: a stale RobotStreamer count is a floor');
    // rs-unknown-null (merge of main's hasRsViewerCount with PR #1671's unknown count): unknown is null from
    // getRsViewerCount, never 0, so the RobotStreamer place row shows no number while the total is a floor.
    assert.strictEqual(rs.hasRsViewerCount(1, 11), false, 'rs-unknown-null: a stale count is not a current one');
    assert.strictEqual(rs.getRsViewerCount(1, 11), null, 'rs-unknown-null: a stale count reads as unknown, not 0');
    assert.strictEqual((await vtRs.liveCounts(a)).rsVc, null, 'rs-unknown-null: the place row gets no number');
    rs._rsViewerCounts.delete('1:11');
    assert.strictEqual((await vtRs.forStream(a)).complete, false, 'rs-unknown: no RobotStreamer count yet is a floor');
    rs.setRsViewerCount(1, 0, 11);
    assert.strictEqual((await vtRs.forStream(a)).complete, false, 'rs-unknown: a 0 with no measurement of this broadcast is a floor');
    rs.setRsViewerCount(1, 0, 11, { streamId: a.id, sampledAt: Date.now(), count: 0, token: 'fixture', robotId: '1' });
    assert.deepStrictEqual(await vtRs.forStream(a), { native: 7, external: 4, ai: 0, total: 11, complete: true }, 'rs-unknown: RobotStreamer answering 0 is a count');
    assert.strictEqual(rs.getRsViewerCount(1, 11), 0, 'rs-unknown-null: a checked zero stays 0');
    rs.setRsViewerCount(1, 2, 11, { streamId: a.id, sampledAt: Date.now(), count: 2, token: 'fixture', robotId: '1' });

    // The five-minute sample stores the caller's count, so "Watching" is compared with a like baseline.
    const db = require('../server/db/database');
    await db.recordViewerSample(13);
    const last = await db.get('SELECT viewers FROM viewer_samples ORDER BY sampled_at DESC, id DESC LIMIT 1').catch(async () =>
        await db.get('SELECT viewers FROM viewer_samples ORDER BY sampled_at DESC LIMIT 1'));
    assert.strictEqual(Number(last.viewers), 13, 'the sample is the total it was given');

    // Every place that shows a count reads it from viewer-totals.
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const streams = read('server/streaming/routes.js');
    assert.ok(/const counts = await require\('\.\/viewer-totals'\)\.forStream\(s\);/.test(streams)
        && /total_viewer_count: counts\.total,/.test(streams), '/api/streams');
    assert.ok(/async function liveCounts\(ls\) \{ return await require\('\.\/viewer-totals'\)\.liveCounts\(ls\); \}/.test(streams),
        'the channel page and the overlay');
    const home = read('server/home/routes.js');
    assert.strictEqual((home.match(/= await vt\.liveBreakdown\(\)/g) || []).length, 2,
        'the hero strip and stats-live count the breakdown (native + external + ai)');
    assert.ok(/db\.recordViewerSample\(viewers, ai\)/.test(home), 'the samples record the total with its AI part');
    assert.ok(/totalsInfoById\(\)/.test(home) && /pulse\.liveNow = channels\[0\]/.test(home), "Happening Now's Live now");
    assert.strictEqual((home.match(/require\('\.\.\/streaming\/viewer-totals'\)\.attach\(live\)/g) || []).length, 2,
        'the featured card and the side rail');
    // The server-rendered home: its "Watching" is the same sum, read by rendering the page's data (not by matching source).
    const liveRows = [{ ...a, username: 'one' }, { ...b, username: 'two' }];
    const originalLive = db.getLiveStreams;
    db.getLiveStreams = async () => liveRows.map((r) => ({ ...r }));
    try {
        const meta = await require('../server/seo/pages')._pageMeta('/');
        assert.strictEqual(meta.homeStats.viewersNow, 16, 'the server-rendered home shows the one count');
        assert.strictEqual(meta.liveNow, 2, 'and both live streams');
    } finally { db.getLiveStreams = originalLive; }
    assert.ok(/p\.liveNow\.total_viewer_count != null \? p\.liveNow\.total_viewer_count : p\.liveNow\.viewer_count/.test(read('public/js/app-home.js')),
        'the Live now card shows the total');

    console.log('one-viewer-count: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
