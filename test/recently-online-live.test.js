'use strict';
// GET /api/streams/recently-online says who is live right now (server/streaming/routes.js): a streamer live on a slot
// gets `live` (started_at, viewer count summed over their live slots, title), that slot is marked is_live with its frame
// and listed first; an offline streamer gets neither. The home card reads them (public/js/app-home.js
// renderRecentlyOnline): LIVE instead of "last online 22h ago".
//   node --import ./test/helpers/pg-preload.mjs test/recently-online-live.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
(async () => {
    await db.initDb();
    const mk = async (username) => { await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') }); const id = (await db.get('SELECT id FROM users WHERE username = ?', [username])).id; await db.ensureChannel(id); return id; };
    const izor = await mk('izor'), quiet1 = await mk('quietone'), first = await mk('firsttimer'), loose = await mk('dreezy');
    const owner = await mk('goosely'), keyUser = await mk('finditfixit');
    const slot = async (uid, slug) => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id', [uid, slug, `${slug} title`, 'webrtc', `${slug}-key-${uid}`])).lastInsertRowid);
    const ranked = await slot(izor, 'ranked'), chill = await slot(izor, 'chill'), q = await slot(quiet1, 'main');
    const irl = await slot(owner, 'irl'), bench = await slot(keyUser, 'bench');
    const at = "to_char(now() - make_interval(mins => ?), 'YYYY-MM-DD HH24:MI:SS')";
    const stream = async (uid, ms, { live = false, startedAgo, endedAgo = null, viewers = 0 }) => await db.run(
        `INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, ended_at, thumbnail_url, media_seen_at, created_at)
         VALUES (?, ?, ?, 'webrtc', ?, ?, ${at}, ${live ? 'NULL' : at}, ?, ${at}, ov_now())`,
        live ? [uid, ms, 'DUO RANKED', 1, viewers, startedAgo, 'https://openvibe.media/live/frame.jpg', startedAgo] : [uid, ms, 'old', 0, 0, startedAgo, endedAgo, null, startedAgo]);
    await stream(izor, chill, { startedAgo: 3000, endedAgo: 2900 });
    await stream(izor, ranked, { startedAgo: 2000, endedAgo: 1900 });
    await stream(izor, ranked, { live: true, startedAgo: 120, viewers: 7 });
    await stream(quiet1, q, { startedAgo: 600, endedAgo: 500 });
    // A first stream, live now and on no slot; and a streamer whose only (ended) stream never had a slot.
    await stream(first, null, { live: true, startedAgo: 3, viewers: 1 });
    await stream(loose, null, { startedAgo: 300, endedAgo: 298 });
    // Streamers with slots and an account-key stream: one from months before their slots, one from after.
    await stream(owner, null, { startedAgo: 130000, endedAgo: 129900 });
    await stream(owner, irl, { startedAgo: 420, endedAgo: 400 });
    await stream(keyUser, bench, { startedAgo: 5000, endedAgo: 4900 });
    await stream(keyUser, null, { startedAgo: 700, endedAgo: 650 });

    // Media's answer for a slot-less stream's public recording (lookups asks Media by stream id).
    require('../server/media-proxy/lookups').publicVodsForStreams = async (ids) => new Map(ids.map((id) => [Number(id), { id: 9, thumbnail_url: '/t/dreezy-part-2.jpg' }]));
    // The history rows ask Media for each stream's own parts: none known here (never a network call in a test).
    require('../server/media-proxy/lookups').publicPartsForStreams = async () => new Map();
    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/recently-online?limit=10`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        const iz = body.streamers.find((s) => s.username === 'izor');
        const qu = body.streamers.find((s) => s.username === 'quietone');
        assert.ok(iz && qu, JSON.stringify(body.streamers.map((s) => s.username)));
        assert.deepStrictEqual([iz.live && iz.live.viewer_count, iz.live && iz.live.title], [7, 'DUO RANKED']);
        assert.deepStrictEqual(iz.managed_streams.map((m) => [m.slug, !!m.is_live]), [['ranked', true], ['chill', false]], 'the live slot first');
        assert.strictEqual(iz.managed_streams[0].live_thumbnail, 'https://openvibe.media/live/frame.jpg');
        assert.ok(!qu.live && !qu.managed_streams.some((m) => m.is_live), 'an offline streamer is not live');
        // Live on a first stream is listed (it used to wait for the stream to end), its slot-less stream live.
        const ft = body.streamers.find((s) => s.username === 'firsttimer');
        assert.ok(ft && ft.live, 'a first-timer live now is listed, live');
        assert.deepStrictEqual(ft.managed_streams.map((m) => [m.slug, !!m.is_live]), [[null, true]]);
        // A slot-less stream is the channel's entry, never "No streams".
        const dz = body.streamers.find((s) => s.username === 'dreezy');
        assert.deepStrictEqual(dz.managed_streams.map((m) => [m.slug, m.title, !!m.last_live_at]), [[null, 'old', true]]);
        assert.ok(String(dz.managed_streams[0].vod_thumbnail).endsWith('/t/dreezy-part-2.jpg'), "with its recording's picture");
        assert.strictEqual(dz.managed_streams[0].vod_id, 9, 'and the recording itself: the row opens its replay (2026-10-27)');
        // Next to slots, an account-key stream is listed only while it is what they streamed last: Go Live lists slots,
        // and a months-old one under them read as a slot nobody could find (owner, 2026-10-27).
        const go = body.streamers.find((s) => s.username === 'goosely');
        assert.deepStrictEqual(go.managed_streams.map((m) => m.slug), ['irl'], 'an old account-key stream is left out');
        const fx = body.streamers.find((s) => s.username === 'finditfixit');
        assert.deepStrictEqual(fx.managed_streams.map((m) => m.slug), [null, 'bench'], 'the newest one is listed, first');
        assert.strictEqual(body.total, 6);
        assert.ok(body.streamers.every(s => s.recent_facts && Array.isArray(s.recent_facts.streams)));
        assert.ok(body.streamers.find(s => s.username === 'izor').recent_facts.streams.length <= 2);
        console.log('recently-online live: all checks passed');
    } finally { server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

// The card renders recent streams from actual history and sends a recording to its replay.
{
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
    const body = src.slice(src.indexOf('function renderRecentlyOnline('), src.indexOf('async function loadHomeRecentVods('));
    assert.ok(body.includes('const replay = !h.is_live && h.vod_id && !didntStart;'));
    assert.ok(body.includes(': didntStart ? "Didn\'t start"'), 'a stream that never started says so, not "Not recorded"');
    assert.ok(body.includes("const row = el(didntStart ? 'div' : 'a',"), 'a never-started tile is noninteractive');
    assert.ok(body.includes("if (!didntStart) row.href = replay ? videoHref('vod', h.vod_id) : channelHref;"));
    // The picture says what was recorded: Live, the replay's own length (or "0:32 of 9:34"), or Not recorded.
    assert.ok(body.includes("const tag = h.is_live ? 'Live' + span(len)"));
    assert.ok(body.includes(": unrecorded ? 'Not recorded' + span(len)"));
}
