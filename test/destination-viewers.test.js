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
    await raw.prepare(`INSERT INTO streams (id, user_id, title, category, protocol, is_live, started_at) OVERRIDING SYSTEM VALUE VALUES (9401, 940, 'Dest stream again', 'irl', 'rtmp', 1, ov_now())`).run();

    // The actual mirror lookup is part of the reader; only upstream replies are fixtures.
    const bind = (id, slot) => raw.prepare(`INSERT INTO openre_sessions
        (session_id, managed_stream_id, stream_id, state) VALUES (?, ?, ?, 'live')`).run(`session-${id}`, slot, id);
    const reply = (id, destinations) => ({ live: true, session_id: `session-${id}`, destinations });
    await bind(9400, 77);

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
    const observedAt = Date.now();
    const fakeClient = {
        enabled: () => true,
        destinationViewers: async () => {
            calls++;
            if (down) throw new Error('openre down');
            return reply(9400, [{ platform: 'twitch', viewers: 3, at: observedAt }]);
        },
    };
    assert.deepStrictEqual(await dv.destinationsForSlot(77, { streamId: 9400, startedAt: observedAt - 1000, injected: fakeClient }), { destinations: [{ platform: 'twitch', viewers: 3, at: observedAt }], peakDestinations: [{ platform: 'twitch', viewers: 3, at: observedAt }], complete: true });
    await dv.destinationsForSlot(77, { streamId: 9400, startedAt: observedAt - 1000, injected: fakeClient });
    assert.strictEqual(calls, 1, 'the second read within the minute is cached');
    down = true;
    // After the cache expires, an outage keeps the last known sample but marks it incomplete.
    const realNow = Date.now;
    Date.now = () => realNow() + dv.CACHE_MS + 1;
    assert.deepStrictEqual(await dv.destinationsForSlot(77, { streamId: 9400, startedAt: observedAt - 1000, injected: fakeClient }),
        { destinations: [{ platform: 'twitch', viewers: 3, at: observedAt }], peakDestinations: [], complete: false }, 'an outage keeps the known sample but marks it incomplete');
    Date.now = realNow;
    dv._reset();
    assert.deepStrictEqual(await dv.destinationsForSlot(78, { streamId: 9402, startedAt: observedAt - 1000, injected: fakeClient }), { destinations: [], peakDestinations: [], complete: false }, 'down with nothing cached answers no destinations, never counts, and is incomplete');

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
    assert.strictEqual(counted.total, 47, 'known subtotal includes the twitch count even when kick is unknown');
    assert.strictEqual(counted.complete, false, 'a live destination with no count makes the total incomplete');
    const cc = await viewerTotals.liveCounts({ id: 9400, user_id: 940, managed_stream_id: 77, viewer_count: 5 });
    assert.deepStrictEqual(cc.ext.breakdown.map((b) => [b.platform, b.count]), [['twitch', 42], ['kick', null]], 'the breakdown carries each platform once');
    assert.strictEqual(cc.externalComplete, false);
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

    // ── A restart in the same slot within the minute (12-17): the new broadcast fetches fresh and the old
    // broadcast's 42 can never become its peak; an outage answers the new broadcast nothing, never the old count ──
    {
        dv._reset();
        const t0 = new Date(Date.now() - 100_000);
        const at = (ms) => new Date(t0.getTime() + ms).toISOString();
        let n = 0; let outage = false;
        await bind(9401, 88);
        await bind(9402, 89);
        const seq = {
            sessionForStream: async (id) => ({ session_id: `session-${id}`, managed_stream_id: 88, state: 'live' }),
            enabled: () => true,
            destinationViewers: async () => {
                n++;
                if (outage) throw new Error('openre down');
                return n === 1
                    ? reply(9400, [{ platform: 'youtube', viewers: 42, at: at(50_000) }])
                    : reply(9401, [{ platform: 'youtube', viewers: 2, at: at(95_000) }]);
            },
        };
        const first = await dv.destinationsForSlot(88, { streamId: 9400, startedAt: at(0), injected: seq });
        assert.deepStrictEqual(first.destinations.map((d) => d.viewers), [42], 'the first broadcast reads its 42');
        assert.strictEqual(first.complete, true);
        const second = await dv.destinationsForSlot(88, { streamId: 9401, startedAt: at(80_000), injected: seq });
        assert.deepStrictEqual(second.destinations.map((d) => d.viewers), [2], 'a restart in the same slot within the minute fetches fresh, never the cached 42');
        assert.strictEqual(n, 2, 'the restart made its own read');
        // Even if a stale 42 sample is handed to the new broadcast, its peak is never written.
        await dv.notePeaks(9401, [{ platform: 'youtube', viewers: 42, at: at(50_000) }], at(80_000));
        await dv.notePeaks(9401, [{ platform: 'youtube', viewers: 42 }], at(80_000));
        assert.deepStrictEqual((await db.getDestinationPeaks([9401]))[9401] || {}, {}, 'a sample from before this broadcast (or with no sample time) writes no peak');
        await dv.notePeaks(9401, [{ platform: 'youtube', viewers: 2, at: at(95_000) }], at(80_000));
        assert.deepStrictEqual((await db.getDestinationPeaks([9401]))[9401], { youtube: 2 }, 'a sample inside this broadcast writes its peak');
        // And a sample that predates the broadcast is not even shown for it.
        const staleClient = { enabled: () => true, destinationViewers: async () => reply(9402, [{ platform: 'youtube', viewers: 42, at: at(50_000) }]) };
        const stale = await dv.destinationsForSlot(89, { streamId: 9402, startedAt: at(80_000), injected: staleClient });
        assert.deepStrictEqual(stale, { destinations: [], peakDestinations: [], complete: false }, 'a carried-over sample from before the broadcast is dropped and incomplete');
        assert.deepStrictEqual(await dv.destinationsForSlot(89, { streamId: 9402, startedAt: at(80_000), injected: staleClient }),
            { destinations: [], peakDestinations: [], complete: false }, 'the cached empty stale result keeps complete false');
        // Outage within the minute: the new broadcast gets nothing — never the previous broadcast's cached count.
        outage = true;
        assert.deepStrictEqual(await dv.destinationsForSlot(88, { streamId: 9403, startedAt: at(100_000), injected: seq }), { destinations: [], peakDestinations: [], complete: false },
            'upstream down for the new broadcast answers none, not the old broadcast\'s cache');
        const realNow2 = Date.now;
        Date.now = () => realNow2() + dv.CACHE_MS + 1;
        assert.deepStrictEqual(await dv.destinationsForSlot(88, { streamId: 9401, startedAt: at(80_000), injected: seq }), { ...second, peakDestinations: [], complete: false },
            'the same broadcast down still answers its own last good sample, marked incomplete');
        Date.now = realNow2;
    }

    console.log('destination viewers (Live): the merge, the cache and the peaks');
})().catch((err) => { console.error(err); process.exit(1); });
