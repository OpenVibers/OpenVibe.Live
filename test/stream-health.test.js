'use strict';
// Task AC — stream health in plain words: pure summary + validation, the studio's session events
// stored in Live's existing stream_history table, and the owner summary shape.
const assert = require('assert');
const health = require('../server/streaming/stream-health');

const stream = { id: 7, started_at: '2026-12-17 20:00:00' };
const isoAt = (h, m) => `2026-12-17T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;

// 1. Drops on mobile data: count, longest gap, all on mobile data, Wi-Fi tip.
let s = health.summarize(stream, { events: [
    { kind: 'reconnect', gap_s: 25, network: 'mobile', timestamp: isoAt(20, 10) },
    { kind: 'reconnect', gap_s: 8, network: 'mobile', timestamp: isoAt(20, 25) },
    { kind: 'reconnect', gap_s: 4, network: 'mobile', timestamp: isoAt(20, 40) },
] });
assert.strictEqual(s.has_data, true);
assert.strictEqual(s.drops.count, 3);
assert.strictEqual(s.drops.longest_gap_s, 25);
assert.strictEqual(s.drops.networks.mobile, 3);
assert.strictEqual(s.lines[0], 'Dropped 3 times, all on mobile data · longest gap 25 s');
assert.strictEqual(s.tip, '3 of 3 drops were on mobile data — try Wi-Fi or another connection if you can');

// 2. Two mobile drops -> the example's tip; mixed networks name the main one.
s = health.summarize(stream, { events: [
    { kind: 'reconnect', gap_s: 10, network: 'mobile', timestamp: isoAt(20, 10) },
    { kind: 'reconnect', gap_s: 5, network: 'mobile', timestamp: isoAt(20, 20) },
] });
assert.strictEqual(s.tip, '2 of 2 drops were on mobile data — try Wi-Fi or another connection if you can');
s = health.summarize(stream, { events: [
    { kind: 'reconnect', gap_s: 10, network: 'mobile' }, { kind: 'reconnect', gap_s: 5, network: 'wifi' }, { kind: 'reconnect', gap_s: 3, network: 'mobile' },
] });
assert.strictEqual(s.lines[0], 'Dropped 3 times, 2 on mobile data · longest gap 10 s');

// 2b. Mixed sources: the server's reconnect baseline is kept, and one browser observation only labels its match.
s = health.summarize(stream, {
    reconnects: [{ at: 10, gap_s: 25 }, { at: 60, gap_s: 4 }],
    events: [{ kind: 'reconnect', gap_s: 25, network: 'mobile', timestamp: '2026-12-17T20:00:10.000Z' }],
});
assert.strictEqual(s.drops.count, 2, 'both server reconnects remain (one browser event does not discard the baseline)');
assert.strictEqual(s.drops.longest_gap_s, 25);
assert.deepStrictEqual(s.drops.networks, { mobile: 1, unknown: 1 });
assert.strictEqual(s.lines[0], 'Dropped 2 times, 1 on mobile data · longest gap 25 s');
s = health.summarize(stream, {
    reconnects: [{ at: 10, gap_s: 4 }, { at: 60, gap_s: 4 }],
    events: [{ kind: 'reconnect', gap_s: 25, network: 'mobile', timestamp: isoAt(21, 0) }],
});
assert.strictEqual(s.drops.count, 2, 'an unmatched browser observation does not replace or duplicate the server baseline');
assert.strictEqual(s.drops.longest_gap_s, 4);

// 3. Server reconnect rows without network still give a kind line.
s = health.summarize(stream, { reconnects: [{ at: 10, gap_s: 12 }, { at: 30, gap_s: 25 }] });
assert.strictEqual(s.lines[0], 'Dropped 2 times · longest gap 25 s');
assert.strictEqual(s.tip, null);

// 4. Device/source/orientation switches at their times, and a single drop has no tip.
s = health.summarize(stream, { events: [
    { kind: 'device', from_device: 'phone', device: 'desktop', timestamp: isoAt(21, 14) },
    { kind: 'source', from_source: 'camera', to_source: 'screen', timestamp: isoAt(21, 15) },
    { kind: 'orientation', orientation: 'portrait', timestamp: isoAt(21, 16) },
    { kind: 'reconnect', gap_s: 3, network: 'wifi', timestamp: isoAt(21, 17) },
] });
assert.deepStrictEqual(s.lines, [
    'Dropped 1 time, all on Wi-Fi · longest gap 3 s',
    'Switched phone → desktop at 21:14',
    'Camera → screen share at 21:15',
    'Turned portrait at 21:16',
]);
assert.strictEqual(s.tip, null);
// Shapes fill in an orientation turn when the client sent no orientation event.
s = health.summarize(stream, { shapes: [{ at: 10, width: 1080, height: 1920 }, { at: 20, width: 1920, height: 1080 }] });
assert.ok(s.lines.some((l) => /^Turned landscape at 20:00/.test(l)), JSON.stringify(s.lines));
// Interruptions between recording parts (a broadcast resumed/restarted as another part): count, length and causes.
s = health.summarize(stream, {
    parts: [{ at: 0, end: 100 }, { at: 125, end: 200 }, { at: 205, end: 300 }],
    reconnects: [{ at: 205, gap_s: 20 }],
});
assert.deepStrictEqual(s.interruptions, {
    count: 2, total_s: 30, longest_s: 25, causes: { restart: 1, network: 1, away: 0 },
    breaks: [
        { from_s: 100, to_s: 125, gap_s: 25, cause: 'restart' },
        { from_s: 200, to_s: 205, gap_s: 5, cause: 'network' },
    ],
});
assert.ok(s.lines.includes('Interrupted 2 times between parts · total 30 s · longest 25 s · 1 on network, 1 on a recording restart'), JSON.stringify(s.lines));
assert.strictEqual(s.has_data, true);
// A single-part stream has no inter-part interruptions and no extra line.
s = health.summarize(stream, { parts: [{ at: 0, end: 100 }] });
assert.deepStrictEqual(s.interruptions, { count: 0, total_s: 0, longest_s: 0, causes: { restart: 0, network: 0, away: 0 }, breaks: [] });
assert.deepStrictEqual(s.lines, []);
// No facts: hidden.
s = health.summarize(stream, {});
assert.strictEqual(s.has_data, false);
assert.deepStrictEqual(s.lines, []);

// 5. Validation keeps only the closed vocabulary.
assert.deepStrictEqual(health.normalizeEvent({ kind: 'reconnect', gap_s: 25, network: 'mobile', timestamp: isoAt(20, 10) }),
    { kind: 'reconnect', gap_s: 25, network: 'mobile', timestamp: isoAt(20, 10) });
assert.deepStrictEqual(health.normalizeEvent({ kind: 'device', device: 'phone', from_device: 'desktop', orientation: 'portrait' }),
    { kind: 'device', device: 'phone', from_device: 'desktop', orientation: 'portrait' });
assert.strictEqual(health.normalizeEvent({ kind: 'source', from_source: 'camera', to_source: 'camera' }), null);
assert.strictEqual(health.normalizeEvent({ kind: 'device', device: 'toaster' }), null);
assert.strictEqual(health.normalizeEvent({ kind: 'reconnect', gap_s: 0 }), null);
assert.strictEqual(health.normalizeEvent({ kind: 'network', network: 'unknown' }), null);
assert.strictEqual(health.normalizeEvent({ kind: 'x' }), null);
assert.strictEqual(health.normalizeEvent({ kind: 'reconnect', gap_s: 5, extra: 1 }), null);

// 6. History rows: healthEvent / healthForStream round-trip in the existing stream_history table.
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
                       VALUES (81, 'healthstreamer', 'Health', 'h@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
    await db.ensureChannel(81);
    const chan = await db.getChannelByUserId(81);
    const sid = Number((await db.createStream({ user_id: 81, channel_id: chan.id, title: 'Health', protocol: 'webrtc' })).lastInsertRowid);
    const start = Math.floor(Date.now() / 1000) * 1000 - 600 * 1000;
    await raw.prepare('UPDATE streams SET is_live = 1, started_at = ? WHERE id = ?').run(new Date(start).toISOString().slice(0, 19).replace('T', ' '), sid);
    const hist = require('../server/streaming/stream-history');
    assert.strictEqual(await hist.healthEvent(sid, { kind: 'reconnect', gap_s: 25, network: 'mobile', timestamp: new Date().toISOString() }), true);
    assert.strictEqual(await hist.healthEvent(sid, { kind: 'device', device: 'desktop', from_device: 'phone' }), true);
    const evs = await hist.healthForStream(sid);
    assert.deepStrictEqual(evs.map((e) => e.kind), ['reconnect', 'device']);
    assert.ok(evs.every((e) => Number.isFinite(e.at) && e.at >= 0));
    const sum = health.summarize({ id: sid, started_at: new Date(start).toISOString() }, { events: evs });
    assert.strictEqual(sum.lines[0], 'Dropped 1 time, all on mobile data · longest gap 25 s');
    assert.ok(sum.lines.some((l) => /^Switched phone → desktop/.test(l)));
    console.log('stream-health: plain-words drops/network/longest gap, device/source/orientation lines, Wi-Fi tip, validation, stream_history rows');
    try { await db.close(); } catch { /* */ }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
