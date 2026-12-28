'use strict';

// The home sampler accepts a numeric display subtotal from OpenRestream, but a
// sample received from the future must never become historical viewing activity.
process.env.LIVE_DRILL = '1';
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const openre = require('../server/openre/destination-viewers');
const client = require('../server/openre/openre-client');
const totals = require('../server/streaming/viewer-totals');
const manager = require('../server/streaming/restream-manager');
const ai = require('../server/ai/viewers/engine');
const clock = Date.now;
const start = clock();
let now = start;
const stream = { id: 110, user_id: 7, managed_stream_id: 9, started_at: new Date(start - 30_000), viewer_count: 3 };
const future = { platform: 'kick', channel_ref: 'fixture', viewers: 800, at: new Date(start + 90_000).toISOString() };
const healthy = (platform, viewers) => ({ platform, channel_ref: 'fixture', viewers, at: now });
let source;
const peaks = [];

(async () => {
    await db.initDb();
    Date.now = () => now;
    db.getLiveStreams = async () => [stream];
    // Keep unrelated measured contributors, including AI counted independently for analytics.
    manager.getExternalViewerCountsForUser = async () => ({
        total: 2, breakdown: [{ platform: 'youtube', count: 2 }], complete: true,
    });
    ai.activeViewerCount = () => 4;
    require('../server/ai/viewers/settings').countAiViewers = async () => false;
    db.recordDestinationPeak = async (...row) => peaks.push(row);
    client.enabled = () => true;
    await db.run("INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state) VALUES (?, ?, ?, 'live')",
        ['fixture-session', stream.managed_stream_id, stream.id]);
    client.destinationViewers = async () => {
        if (source instanceof Error) throw source;
        return { live: true, session_id: 'fixture-session', ...source };
    };
    const read = async (expected) => {
        const box = await totals.forStream(stream);
        assert.deepEqual([box.external, box.total, box.complete], expected);
    };
    let sampler;
    const setInterval = global.setInterval;
    global.setInterval = (fn, ms, ...args) => {
        if (ms === 300_000) { sampler = fn; return { unref() {} }; }
        return setInterval(fn, ms, ...args);
    };
    try {
        source = { destinations: [future] };
        await read([802, 805, false]);
        await require('../server/home/routes').startViewerSampler();
    } finally { global.setInterval = setInterval; }
    now = start + 40_000;
    await read([802, 805, false]);
    await sampler();
    now = start + 61_000;
    source = new Error('fixture source temporarily unavailable');
    await read([802, 805, false]);
    await sampler();
    source = { destinations: [] };
    await read([2, 5, true]);
    await sampler();
    now = start + 122_000;
    // A future Kick response already shown may coexist with a healthy alternate
    // Kick row. Apply the history filter before platform dedup, and keep Twitch too.
    source = { destinations: [future, healthy('kick', 1), healthy('twitch', 2), healthy('youtube', 10)] };
    await read([804, 807, false]);
    await sampler();
    now = start + 183_000;
    source = { destinations: [healthy('kick', 0), healthy('twitch', 3)] };
    await read([5, 8, true]);
    await sampler();
    const rows = (await db.all('SELECT viewers, ai_viewers FROM viewer_samples ORDER BY ctid')).map((r) => [Number(r.viewers), Number(r.ai_viewers)]);
    assert.deepEqual(rows, [[9, 4], [9, 4], [9, 4], [9, 4], [12, 4], [12, 4]],
        'cold, cached and failed/recovered reads never store the future count, but people and all AI remain');
    assert.equal((await db.getConcurrencyBaseline()).viewersPeak24h, 12);
    assert(!peaks.some((row) => row[2] === 800));
    assert(peaks.some((row) => row[1] === 'kick' && row[2] === 0), 'a real current zero can be a destination measurement');
    console.log('viewer-history-future: cold/cache/outage/empty/replay/verified recovery passed on the home sampler');
})().catch((err) => { console.error(err.stack); process.exitCode = 1; }).finally(async () => {
    Date.now = clock;
    openre._reset();
    await db.close();
    await globalThis.__ovLiveTestDbClose?.();
});
