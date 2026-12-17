/**
 * Destination viewers on Live (12-16, the owner: viewers by destination): OpenRestream's per-destination
 * counts cached 60 s, merged into the viewer places without double-counting a platform the legacy restream
 * list already counts, and kept as each stream's per-platform peak for the dashboard.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/destination-viewers.test.js
 */
'use strict';
const assert = require('assert');
const dv = require('../server/openre/destination-viewers');
const { viewerPlaces } = require('../server/streaming/viewer-places');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (940, 'destviewer', 'Destviewer', ?)`)
        .run('destviewer'.padEnd(32, 'k'));
    await raw.prepare(`INSERT INTO streams (id, user_id, title, category, protocol, is_live, started_at) OVERRIDING SYSTEM VALUE VALUES (9400, 940, 'Dest stream', 'irl', 'rtmp', 1, ov_now())`).run();

    // ── The merge: new platforms join, counted platforms are not added twice, nulls stay listed ──
    let places = dv.placesFromDestinations([
        { platform: 'twitch', viewers: 42, at: 'x' },
        { platform: 'kick', viewers: null, at: 'x' },
        { platform: 'youtube', viewers: 13, at: 'x', channel_ref: 'UCabcdefghijklmnopqrst' },
        { platform: 'custom', viewers: null, at: 'x' },
        { platform: 'myspace', viewers: 9, at: 'x' },
    ], ['youtube']);
    assert.deepStrictEqual(places.map((p) => [p.platform, p.count]), [['twitch', 42], ['kick', null], ['custom', null]],
        'twitch and kick join, youtube is already counted elsewhere, unknown platforms are left out');
    assert.strictEqual(places.find((p) => p.platform === 'twitch').name, 'Twitch');
    const merged = viewerPlaces({ native: 5, platforms: [...places, { platform: 'youtube', name: 'YouTube', count: 13, url: null }] });
    assert.strictEqual(merged.total, 5 + 42 + 13, 'the places total adds every counted place once');

    // ── The cached read: one OpenRestream call per slot per minute; down answers the last good or none ──
    dv._reset();
    let calls = 0;
    let down = false;
    const fakeClient = {
        enabled: () => true,
        destinationViewers: async () => {
            calls++;
            if (down) throw new Error('openre down');
            return { live: true, destinations: [{ platform: 'twitch', viewers: 3, at: 'x' }] };
        },
    };
    assert.deepStrictEqual(await dv.destinationsForSlot(77, fakeClient), [{ platform: 'twitch', viewers: 3, at: 'x' }]);
    await dv.destinationsForSlot(77, fakeClient);
    assert.strictEqual(calls, 1, 'the second read within the minute is cached');
    down = true;
    dv._reset();
    assert.deepStrictEqual(await dv.destinationsForSlot(78, fakeClient), [], 'down with nothing cached answers no destinations, never counts');

    // ── Inside the one count (#1439): forStream includes the OpenRestream platforms, each once ──
    const dvPath = require.resolve('../server/openre/destination-viewers');
    const dvReal = require.cache[dvPath].exports;
    require.cache[dvPath].exports = {
        ...dvReal,
        destinationsForSlot: async () => [{ platform: 'twitch', viewers: 42, at: 'x' }, { platform: 'kick', viewers: null, at: 'x' }],
        notePeaks: async () => {},
    };
    delete require.cache[require.resolve('../server/streaming/viewer-totals')];
    const viewerTotals = require('../server/streaming/viewer-totals');
    const counted = await viewerTotals.forStream({ id: 9400, user_id: 940, managed_stream_id: 77, viewer_count: 5 });
    assert.strictEqual(counted.native, 5);
    assert.strictEqual(counted.external, 42, 'the OpenRestream twitch count joins the one count; kick null adds nothing');
    assert.strictEqual(counted.total, 47);
    const cc = await viewerTotals.liveCounts({ id: 9400, user_id: 940, managed_stream_id: 77, viewer_count: 5 });
    assert.deepStrictEqual(cc.ext.breakdown.map((b) => [b.platform, b.count]), [['twitch', 42], ['kick', null]], 'the breakdown carries each platform once');
    require.cache[dvPath].exports = dvReal;
    delete require.cache[require.resolve('../server/streaming/viewer-totals')];

    // ── Peaks: kept, never lowered, per platform ──
    await dv.notePeaks(9400, [
        { platform: 'twitch', viewers: 5 },
        { platform: 'kick', viewers: null },
        { platform: 'youtube', viewers: 9 },
    ]);
    await dv.notePeaks(9400, [{ platform: 'twitch', viewers: 3 }, { platform: 'twitch', viewers: 8 }]);
    const peaks = await db.getDestinationPeaks([9400, 999999]);
    assert.deepStrictEqual(peaks, { 9400: { twitch: 8, youtube: 9 } }, 'each platform keeps its own peak; a null count keeps none');
    assert.deepStrictEqual(await db.getDestinationPeaks([]), {}, 'no streams, no peaks');

    console.log('destination viewers (Live): the merge, the cache and the peaks');
})().catch((err) => { console.error(err); process.exit(1); });
