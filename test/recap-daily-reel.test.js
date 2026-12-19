'use strict';
// Automatic UTC-day recap reels (plan-media-brain item 160): pure selection rules and the channel/day route,
// preserving report visibility and excluding private/non-public clips.
const assert = require('assert');
const http = require('http');
const express = require('express');
const db = require('../server/db/database');
const { buildDailyReel, utcDayBounds } = require('../server/recap/daily-reel');

(async () => {
    assert.strictEqual(utcDayBounds('2026-12-18').startMs, Date.parse('2026-12-18T00:00:00Z'));
    assert.strictEqual(utcDayBounds('2026-02-30'), null);
    assert.strictEqual(utcDayBounds('bad'), null);
    const stream = (id, started_at, title = 'Stream ' + id) => ({ id, title, started_at });
    const recaps = [
        { stream: stream(2, '2026-12-18T12:00:00Z'), clips: [
            { id: 11, title: 'Late top', duration_seconds: 100, view_count: 100 },
            { id: 12, title: 'Late private', duration_seconds: 10, view_count: 500, is_public: 0 },
            { id: 11, title: 'Duplicate', duration_seconds: 20, view_count: 999 },
            { id: 13, title: 'Late second', duration_seconds: 90, view_count: 90 },
            { id: 14, title: 'Late fits after skip', duration_seconds: 10, view_count: 80 },
        ] },
        { stream: stream(1, '2026-12-18T01:00:00Z'), clips: [
            { id: 21, title: 'Morning', duration_seconds: 70, view_count: 70 },
        ] },
        { stream: stream(3, '2026-12-19T00:00:00Z'), clips: [{ id: 31, title: 'Next day', duration_seconds: 10, view_count: 9999 }] },
    ];
    const reel = buildDailyReel(recaps, '2026-12-18');
    assert.deepStrictEqual(reel.clips.map((c) => c.clip_id), [11, 13, 14]);
    assert.strictEqual(reel.total_duration_seconds, 120);
    assert.strictEqual(reel.clip_count, 3);
    assert.ok(reel.clips.every((c) => c.day === undefined && c._when === undefined));
    assert.ok(!reel.clips.some((c) => c.clip_id === 12), 'private clip excluded');
    assert.throws(() => buildDailyReel(recaps, 'nope'), /Invalid UTC day/);
    const many = [{ stream: stream(4, '2026-12-18T05:00:00Z'), clips: Array.from({ length: 20 }, (_, i) => ({ id: 100 + i, title: 'c' + i, duration_seconds: 10, view_count: 20 - i })) }];
    const capped = buildDailyReel(many, '2026-12-18');
    assert.strictEqual(capped.clip_count, 12);
    assert.strictEqual(capped.total_duration_seconds, 120);

    // Route: public reports only for readers; owner sees own; by-subject strict; invalid day 400; unknown 404.
    await db.initDb();
    const visibility = require('../server/rundown/visibility');
    await db.createUser({ username: 'dailyrecap', email: 'dailyrecap@x', password_hash: 'x', display_name: 'dailyrecap', stream_key: 'dailyrecap'.padEnd(32, '0') });
    const owner = Number((await db.get('SELECT id FROM users WHERE username = ?', ['dailyrecap'])).id);
    const subject = 'usr_01J0000000000000000000000C';
    await db.run("INSERT INTO linked_accounts (user_id,service,service_user_id,service_username,subject_id) VALUES (?,'network','12','dailyrecap',?)", [owner, subject]);
    const mk = async (title, started) => {
        const id = Number((await db.createStream({ user_id: owner, title, category: 'Just Chatting', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("UPDATE streams SET is_live = 0, duration_seconds = 7200, started_at = ? WHERE id = ?", [started, id]);
        await db.run('INSERT INTO rundown_episodes (stream_id, user_id, title, vod_id) VALUES (?, ?, ?, ?)', [id, owner, title, id + 9000]).catch(() => {});
        await db.run('INSERT INTO stream_recaps (stream_id, user_id, json, ai, created_at) VALUES (?, ?, ?, 0, ov_now())', [id, owner, JSON.stringify({
            stream: { id, title, started_at: started }, clips: [
                { id: id * 10 + 1, title: title + ' clip', duration_seconds: 30, view_count: 10, thumbnail_url: null },
                { id: id * 10 + 2, title: title + ' private', duration_seconds: 30, view_count: 99, is_public: 0 },
            ],
        })]);
        return id;
    };
    const pub = await mk('Public day', '2026-12-18T10:00:00Z');
    const priv = await mk('Private day', '2026-12-18T11:00:00Z');
    await visibility.noteVodVisibility(pub, 'public');
    await visibility.noteVodVisibility(priv, 'private');
    const app = express();
    app.use('/api/recap', require('../server/recap/routes'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const r = await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-12-18`);
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('cache-control') || '', /public/);
        const body = await r.json();
        assert.strictEqual(body.day, '2026-12-18');
        assert.deepStrictEqual(body.reel.clips.map((c) => c.clip_id), [pub * 10 + 1]);
        assert.strictEqual(body.reel.total_duration_seconds, 30);
        const strict = await fetch(`${base}/api/recap/channel/by-subject/${subject}/daily/2026-12-18`);
        assert.strictEqual(strict.status, 200);
        assert.match(strict.headers.get('cache-control') || '', /no-store/);
        assert.strictEqual((await strict.json()).subject_id, subject);
        assert.strictEqual((await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-02-30`)).status, 400);
        assert.strictEqual((await fetch(`${base}/api/recap/channel/nobody/daily/2026-12-18`)).status, 404);
        console.log('recap daily reel: UTC-day selection/caps/privacy and channel/day routes pass');
    } finally { server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
