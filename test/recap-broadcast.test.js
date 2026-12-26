'use strict';
// After-show report of a resumed broadcast (plan-continuity "cross-part viewer and chat totals", one report per
// broadcast): streams sharing streams.broadcast_id are one broadcast; the terminal part's report gathers viewers,
// chat, takes, tips, speech, health and Media items across every part; pending waits for the grace on an unexpected
// end and skips non-terminal parts; getRecap from an earlier part resolves the report stored on the terminal part.
const assert = require('assert');
const http = require('http');
const express = require('express');
const db = require('../server/db/database');
const recap = require('../server/recap/recap');

// Every stamp comes from one reading of the clock: read per call, a second boundary between A's start and B's (the
// inserts run in between) made B start 2401 s after A and the restart gap read 601 s.
const NOW = Date.now();
const ts = (minsAgo) => new Date(NOW - minsAgo * 60000).toISOString().replace('T', ' ').slice(0, 19);

(async () => {
    await db.initDb();
    const mk = async (username) => Number((await db.run('INSERT INTO users (username, email, password_hash, display_name, stream_key) VALUES (?, NULL, ?, ?, ?) RETURNING id',
        [username, 'x', username[0].toUpperCase() + username.slice(1), username.padEnd(32, '0')])).lastInsertRowid);
    const host = await mk('chainhost'), fan = await mk('chainfan');
    const insertStream = async (fields) => Number((await db.run(`INSERT INTO streams
        (user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, peak_viewers, broadcast_id, end_reason, deliberate_end)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [
        host, fields.title || 'Resumed show', 'irl', 'webrtc', fields.live ? 1 : 0, fields.started, fields.ended || null,
        fields.duration || 0, fields.peak == null ? 0 : fields.peak, fields.broadcast == null ? null : fields.broadcast,
        fields.reason || null, fields.deliberate ? 1 : 0,
    ])).lastInsertRowid);

    // A (unexpected end, 65 min ago) and its resumed part B (deliberate streamer end, 10 min ago): one broadcast.
    // A ended 5 minutes before B started, inside the 30-minute grace.
    const startA = ts(100);
    const A = await insertStream({ title: 'Robot build', started: startA, ended: ts(65), duration: 1800, peak: 6, reason: 'ingest_ended' });
    const B = await insertStream({ title: 'Robot build (resumed)', started: ts(60), ended: ts(10), duration: 3000, peak: 9, broadcast: A, reason: 'streamer', deliberate: true });
    // C: unexpected end 5 min ago, no later part: still inside the grace, so no report yet.
    const C = await insertStream({ title: 'Still in grace', started: ts(30), ended: ts(5), duration: 1200, peak: 2, reason: 'ingest_ended' });
    // D: a deliberate single-part end 5 min ago: eligible immediately.
    const D = await insertStream({ title: 'Finished clearly', started: ts(30), ended: ts(5), duration: 1200, peak: 3, reason: 'streamer', deliberate: true });
    // E -> F live: the broadcast has not ended, so its earlier part is not pending and cannot build a report.
    const E = await insertStream({ title: 'Still running', started: ts(50), ended: ts(20), duration: 1500, peak: 4, reason: 'heartbeat_lost' });
    const F = await insertStream({ title: 'Still running (resumed)', started: ts(15), live: true, broadcast: E, duration: 0, peak: 1 });

    let pend = (await recap.pending()).map(r => r.id);
    assert.ok(pend.includes(B), 'the terminal part of a resumed broadcast is pending');
    assert.ok(!pend.includes(A), 'an earlier part of the resumed broadcast is not a separate report');
    assert.ok(!pend.includes(C), 'an unexpected end inside the 30-minute grace waits to see if it resumes');
    assert.ok(pend.includes(D), 'a deliberate end is terminal immediately');
    assert.ok(!pend.includes(E) && !pend.includes(F), 'a broadcast with a live resumed part is not pending');
    assert.strictEqual(await recap.gather(E), null, 'a chain with a live part has no report yet');
    assert.strictEqual(await recap.buildRecap(E), null, 'and buildRecap answers null for the whole chain');
    await db.run('UPDATE streams SET ended_at = ?, started_at = ? WHERE id = ?', [ts(31), ts(60), C]);
    pend = (await recap.pending()).map(r => r.id);
    assert.ok(pend.includes(C), 'after the 30-minute grace expires an unexpected end is eligible');

    // Seed the broadcast's data across both parts: viewers, chat, takes, tips, speech, history and Media rows.
    for (const [sid, recorded, viewers, chat5] of [[A, ts(95), 4, 6], [A, ts(80), 5, 8], [B, ts(40), 7, 9], [B, ts(20), 9, 11]]) {
        await db.run('INSERT INTO viewer_snapshots (stream_id, viewer_count, chat_messages_5m, recorded_at) VALUES (?,?,?,?)', [sid, viewers, chat5, recorded]);
    }
    const chatReads = require('../server/chat/chat-reads');
    const calls = { stats: [], top: [], window: null };
    chatReads.streamStats = async (id) => { calls.stats.push(Number(id)); return Number(id) === A ? { messages: 5, chatters: 2, sounds: 1 } : { messages: 7, chatters: 3, sounds: 2 }; };
    chatReads.windowStats = async (o) => { calls.window = o; return { messages: 13, chatters: 4 }; };
    chatReads.topChatters = async (o) => { calls.top.push(o); return [{ user_id: fan, username: 'chainfan', display_name: 'Chainfan', count: 8 }, { user_id: host, username: 'chainhost', display_name: 'Chainhost', count: 99 }]; };
    const topic = (await db.run("INSERT INTO rundown_topics (slug, title, kind, first_seen_at, last_seen_at) VALUES ('robot-arms', 'Robot arms', 'tech', ?, ?) RETURNING id", [ts(110), ts(110)])).lastInsertRowid;
    await db.run('INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, score, quotes_json, vod_id, said_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [A, host, topic, 100, 110, 'A take', 'a', 3, JSON.stringify([{ text: 'first part quote', sec: 105, en: null }]), 700, ts(90)]);
    await db.run('INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, score, quotes_json, vod_id, said_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [B, host, topic, 20, 30, 'B take', 'b', 4, JSON.stringify([{ text: 'second part quote', sec: 25, en: null }]), 701, ts(30)]);
    await require('../server/monetization/channel-tips').record({ toUserId: host, fromUserId: fan, streamId: A, amount: 2, source: 'vibes', ref: 'chain-tip-1' });
    await require('../server/monetization/channel-tips').record({ toUserId: host, fromUserId: fan, streamId: B, amount: 3, source: 'vibes', ref: 'chain-tip-2' });
    await db.run('INSERT INTO follows (follower_id, streamer_id, created_at) VALUES (?,?,?)', [fan, host, ts(40)]);
    await db.run('INSERT INTO stream_timeline_events (stream_id, kind, start_sec, text, text_en) VALUES (?,?,?,?,?)', [A, 'speech', 10, 'part one words', 'part one words']);
    await db.run('INSERT INTO stream_timeline_events (stream_id, kind, start_sec, text, text_en) VALUES (?,?,?,?,?)', [B, 'speech', 5, 'part two words', 'part two words']);
    // Real stream history: A's part ends at +1800s; B starts at +2400s on the broadcast clock (started 60m vs 100m
    // ago), so the restart gap is 600s and is counted once in the merged health.
    await db.run('INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail) VALUES (?,?,?,?,?,?)', [A, 'part', 0, 1800, 700, JSON.stringify({ part: 1 })]);
    await db.run('INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id, detail) VALUES (?,?,?,?,?,?)', [B, 'part', 0, 3000, 701, JSON.stringify({ part: 1, why: 'a recording restart' })]);
    const media = require('../server/media-client');
    const mediaCalls = { vods: [], clips: [] };
    media.listVods = async (q) => {
        mediaCalls.vods.push(Number(q.stream_id));
        return Number(q.stream_id) === A
            ? { vods: [{ id: 700, watch_id: 'w700', visibility: 'public', status: 'ready', duration_seconds: 1800, thumbnail_url: null }, { id: 999, status: 'processing', duration_seconds: 0 }] }
            : { vods: [{ id: 701, watch_id: 'w701', visibility: 'public', status: 'ready', duration_seconds: 3000, thumbnail_url: null }, { id: 700, watch_id: 'w700', visibility: 'public', status: 'ready', duration_seconds: 1800, thumbnail_url: null }] };
    };
    media.listClips = async (q) => {
        mediaCalls.clips.push(Number(q.stream_id));
        return Number(q.stream_id) === A
            ? { clips: [{ id: 10, title: 'A clip', is_public: 1, view_count: 5, duration_seconds: 10 }, { id: 11, title: 'Shared clip', is_public: 1, view_count: 4, duration_seconds: 8 }] }
            : { clips: [{ id: 11, title: 'Shared clip', is_public: 1, view_count: 4, duration_seconds: 8 }, { id: 12, title: 'B clip', is_public: 1, view_count: 9, duration_seconds: 12 }] };
    };

    const r = await recap.buildRecap(B);
    assert.ok(r && r.write && r.write.headline, 'the terminal part gets the report');
    assert.strictEqual(r.stream.id, B);
    assert.strictEqual(r.stream.started_at, startA, 'the report spans from the first part start');
    assert.strictEqual(r.stream.duration_seconds, 4800, 'duration is the sum of both parts');
    assert.strictEqual(r.stream.peak_viewers, 9, 'peak is the broadcast peak, not reset on resume');
    assert.strictEqual(r.viewers.curve.length, 4, 'the viewer curve carries every part');
    assert.deepStrictEqual(r.viewers.curve.map(p => p[1]), [4, 5, 7, 9]);
    assert.strictEqual(r.chat.messages, 13, 'chat totals span the broadcast conversation');
    assert.strictEqual(r.chat.chatters, 4, 'unique chatters come from the broadcast window, not a per-part sum');
    assert.strictEqual(r.chat.sounds, 3, 'sounds sum across parts');
    assert.deepStrictEqual(r.chat.top.map(x => [x.username, x.n]), [['chainfan', 8]], 'top chatters keep the broadcast leader and drop the host');
    assert.strictEqual(calls.window.channelUserId, host);
    assert.ok(calls.window.since < calls.window.until, 'chat window spans the broadcast');
    assert.strictEqual(calls.top.at(-1).until, calls.window.until, 'top chatters are bounded by the broadcast end too');
    assert.deepStrictEqual(r.takes.map(x => x.title), ['B take', 'A take']);
    assert.strictEqual(r.takes.find(x => x.title === 'A take').sec, 105, 'the first part take keeps its time');
    assert.ok(r.takes.find(x => x.title === 'B take').sec > 2400, 'the resumed part take is shifted onto the broadcast clock');
    assert.deepStrictEqual([r.love.tips, r.love.tips_total, r.love.follows], [2, 5, 1], 'tips across parts and follows in the broadcast window');
    assert.strictEqual(r.speech.lines, 2, 'speech lines from both parts are counted');
    assert.deepStrictEqual(r.health, { count: 1, total_s: 600, longest_s: 600, causes: { restart: 1, network: 0, away: 0, source: 0, transport: 0, unknown: 0 } }, 'restart gap between parts is counted once');
    assert.deepStrictEqual([r.vod && r.vod.id, r.vod && r.vod.watch_id, r.vod && r.vod.duration_seconds], [701, 'w701', 3000], 'the longest ready VOD across parts is the report VOD');
    assert.deepStrictEqual(r.clips.map(c => c.id), [12, 10, 11], 'clips from every part, deduped and ranked');
    assert.deepStrictEqual(mediaCalls.vods.sort(), [A, B].sort());
    assert.deepStrictEqual(mediaCalls.clips.sort(), [A, B].sort());
    assert.strictEqual((await recap.getRecap(A)).stream.id, B, 'an earlier part resolves the one report stored on the terminal part');
    assert.strictEqual((await recap.getRecap(B)).stream.id, B);
    assert.strictEqual(await recap.getRecap(C), null);
    // The HTTP route answers an earlier part's URL with the one report on the terminal part; a chain with a live
    // terminal part is still live (409), never an old partial report.
    const app = express();
    app.use('/api/recap', require('../server/recap/routes'));
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const routeBase = `http://127.0.0.1:${server.address().port}/api/recap`;
        const earlier = await fetch(`${routeBase}/${A}`);
        assert.strictEqual(earlier.status, 200, await earlier.clone().text());
        assert.strictEqual((await earlier.json()).recap.stream.id, B, 'an earlier part URL answers the terminal report');
        assert.strictEqual((await fetch(`${routeBase}/${E}`)).status, 409, 'a broadcast with a live resumed part is still live');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    // Stored once under the terminal stream; the terminal part is no longer pending.
    const rows = await db.all('SELECT stream_id FROM stream_recaps WHERE stream_id IN (?, ?)', [A, B]);
    assert.deepStrictEqual(rows.map(x => Number(x.stream_id)), [B]);
    assert.ok(!(await recap.pending()).map(x => x.id).includes(B));

    // A short resumed part is still a reportable broadcast when the first part makes the total length >= 8 minutes.
    const G = await insertStream({ title: 'Long start', started: ts(220), ended: ts(195), duration: 1800, peak: 3, reason: 'ingest_ended' });
    const H = await insertStream({ title: 'Short resume', started: ts(190), ended: ts(180), duration: 300, peak: 4, broadcast: G, reason: 'streamer', deliberate: true });
    assert.ok((await recap.pending()).map(x => x.id).includes(H), 'a short terminal part is pending on the whole broadcast length');
    const hr = await recap.buildRecap(H);
    assert.strictEqual(hr.stream.duration_seconds, 2100, 'the report length is the whole broadcast, not the terminal part alone');
    assert.strictEqual(hr.stream.id, H);

    // A single-part stream keeps its exact old behavior (no window aggregation, own id).
    const single = await insertStream({ title: 'Solo', started: ts(50), ended: ts(10), duration: 2400, peak: 5, reason: 'streamer', deliberate: true });
    calls.stats.length = 0; calls.top.length = 0; calls.window = null;
    const sr = await recap.buildRecap(single);
    assert.strictEqual(sr.stream.id, single);
    assert.strictEqual(sr.stream.duration_seconds, 2400);
    assert.strictEqual(calls.window, null, 'a single-part report still asks streamStats, not the channel window');
    assert.deepStrictEqual(calls.stats, [single]);
    assert.deepStrictEqual(calls.top.map(x => [x.streamId, x.limit]), [[single, 5]]);

    console.log('recap-broadcast: OK');
})().catch(e => { console.error(e); process.exit(1); });
