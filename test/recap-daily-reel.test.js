'use strict';
// Automatic UTC-day recap reels (plan-media-brain item 160): pure selection rules and the channel/day route,
// preserving report visibility, checking current clip/recording access, and excluding private/non-public media.
const assert = require('assert');
const http = require('http');
const express = require('express');
const db = require('../server/db/database');
const { buildDailyReel, utcDayBounds } = require('../server/recap/daily-reel');

(async () => {
    process.env.TZ = 'America/Los_Angeles';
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
    assert.ok(reel.clips.every((c) => c.day === undefined && c._when === undefined && c._source === undefined));
    assert.ok(!reel.clips.some((c) => c.clip_id === 12), 'private clip excluded');
    assert.throws(() => buildDailyReel(recaps, 'nope'), /Invalid UTC day/);

    const many = [{ stream: stream(4, '2026-12-18T05:00:00Z'), clips: Array.from({ length: 20 }, (_, i) => ({ id: 100 + i, title: 'c' + i, duration_seconds: 10, view_count: 20 - i })) }];
    const capped = buildDailyReel(many, '2026-12-18');
    assert.strictEqual(capped.clip_count, 12);
    assert.strictEqual(capped.total_duration_seconds, 120);

    const fractional = [{ stream: stream(5, '2026-12-18T06:00:00Z'), clips: Array.from({ length: 12 }, (_, i) => ({ id: 200 + i, title: 'f' + i, duration_seconds: 15.49, view_count: 100 - i, start_time: i })) }];
    const fr = buildDailyReel(fractional, '2026-12-18');
    assert.strictEqual(fr.clip_count, 11, '180 seconds is enforced on actual 15.49s durations');
    assert.strictEqual(fr.total_duration_seconds, 170.39);

    const unrounded = [{ stream: stream(55, '2026-12-18T06:10:00Z'), clips: Array.from({ length: 12 }, (_, i) => ({ id: 250 + i, title: 'u' + i, duration_seconds: 15.0004, view_count: 100 - i })) }];
    const ur = buildDailyReel(unrounded, '2026-12-18');
    assert.strictEqual(ur.clip_count, 11, '180 seconds is enforced without millisecond rounding');
    assert.strictEqual(ur.total_duration_seconds, 165.0044);

    const subMicron = buildDailyReel([{ stream: stream(56, '2026-12-18T06:20:00Z'), clips: Array.from({ length: 12 }, (_, i) => ({ id: 260 + i, title: 's' + i, duration_seconds: 15.0000004, view_count: 100 - i })) }], '2026-12-18');
    assert.strictEqual(subMicron.clip_count, 11, 'the raw 180s cap catches durations under one microsecond over');

    const overlap = buildDailyReel([
        { stream: stream(8, '2026-12-18T10:00:00Z'), clips: [{ id: 801, title: 'late', duration_seconds: 10, view_count: 5, start_time: 3600 }] },
        { stream: stream(9, '2026-12-18T10:50:00Z'), clips: [{ id: 901, title: 'early', duration_seconds: 10, view_count: 4, start_time: 20 }] },
    ], '2026-12-18');
    assert.deepStrictEqual(overlap.clips.map((c) => c.clip_id), [901, 801], 'overlapping streams sort by actual UTC moment');

    const bareUtc = buildDailyReel([{ stream: stream(6, '2026-12-18 23:45:00'), clips: [{ id: 61, title: 'Late UTC', duration_seconds: 10, view_count: 1 }] }], '2026-12-18');
    assert.deepStrictEqual(bareUtc.clips.map((c) => c.clip_id), [61], 'bare database timestamps are UTC, not local time');

    const bySource = buildDailyReel([{ stream: stream(7, '2026-12-18T07:00:00Z'), clips: [
        { id: 900, title: 'Earlier source', duration_seconds: 10, view_count: 10, start_time: 20 },
        { id: 100, title: 'Later source', duration_seconds: 10, view_count: 10, start_time: 120 },
    ] }], '2026-12-18');
    assert.deepStrictEqual(bySource.clips.map((c) => c.clip_id), [900, 100], 'clips within one stream sort by source time, not id');

    // Route: current Media access + metadata override stored reports; public cache is never used for a revocable reel.
    await db.initDb();
    const visibility = require('../server/rundown/visibility');
    const media = require('../server/media-client');
    await db.createUser({ username: 'dailyrecap', email: 'dailyrecap@x', password_hash: 'x', display_name: 'dailyrecap', stream_key: 'dailyrecap'.padEnd(32, '0') });
    const owner = Number((await db.get('SELECT id FROM users WHERE username = ?', ['dailyrecap'])).id);
    const subject = 'usr_01J0000000000000000000000C';
    await db.run("INSERT INTO linked_accounts (user_id,service,service_user_id,service_username,subject_id) VALUES (?,'network','12','dailyrecap',?)", [owner, subject]);
    const clips = new Map(), vods = new Map();
    const mk = async (title, started, vis = 'public') => {
        const id = Number((await db.createStream({ user_id: owner, title, category: 'Just Chatting', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("UPDATE streams SET is_live = 0, duration_seconds = 7200, started_at = ? WHERE id = ?", [started, id]);
        await db.run('INSERT INTO rundown_episodes (stream_id, user_id, title, vod_id) VALUES (?, ?, ?, ?)', [id, owner, title, id + 9000]).catch(() => {});
        await db.run('INSERT INTO stream_recaps (stream_id, user_id, json, ai, created_at) VALUES (?, ?, ?, 0, ov_now())', [id, owner, JSON.stringify({
            stream: { id, title, started_at: started },
            vod: { id: id + 9000, title: title + ' VOD' },
            clips: [
                { id: id * 10 + 1, title: title + ' clip', duration_seconds: 30, view_count: 10, thumbnail_url: null },
                { id: id * 10 + 2, title: title + ' private', duration_seconds: 30, view_count: 99, is_public: 0 },
            ],
        })]);
        vods.set(id + 9000, { id: id + 9000, stream_id: id, status: 'ready', visibility: vis });
        clips.set(id * 10 + 1, { id: id * 10 + 1, stream_id: id, vod_id: id + 9000, title: title + ' clip', duration_seconds: 30, view_count: 10, thumbnail_url: null, start_time: 10, status: 'ready', visibility: 'public', is_public: 1 });
        clips.set(id * 10 + 2, { id: id * 10 + 2, stream_id: id, vod_id: id + 9000, title: title + ' private', duration_seconds: 30, view_count: 99, thumbnail_url: null, start_time: 20, status: 'ready', visibility: vis === 'private' ? 'private' : 'public', is_public: vis === 'private' ? 0 : 1 });
        return id;
    };
    const calls = [];
    media.getClip = () => { throw new Error('detail clip read must not be called'); };
    media.getVod = () => { throw new Error('detail vod read must not be called'); };
    media.listClips = async (q = {}, opts = {}) => {
        calls.push({ name: 'listClips', q, opts });
        const list = [...clips.values()].filter((c) => (q.stream_id == null || Number(c.stream_id) === Number(q.stream_id))
            && c.is_public !== 0 && c.visibility !== 'private');
        return { clips: list };
    };
    media.listVods = async (q = {}, opts = {}) => {
        calls.push({ name: 'listVods', q, opts });
        const list = [...vods.values()].filter((v) => (q.stream_id == null || Number(v.stream_id) === Number(q.stream_id))
            && v.is_public !== 0 && v.visibility !== 'private');
        return { vods: list };
    };
    const pub = await mk('Public day', '2026-12-18T10:00:00Z', 'public');
    const priv = await mk('Private day', '2026-12-18T11:00:00Z', 'private');
    await visibility.noteVodVisibility(pub, 'public');
    await visibility.noteVodVisibility(priv, 'private');
    const app = express();
    app.use('/api/recap', require('../server/recap/routes'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const r = await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-12-18`);
        assert.strictEqual(r.status, 200);
        assert.doesNotMatch(r.headers.get('cache-control') || '', /public/);
        assert.match(r.headers.get('cache-control') || '', /no-store/);
        const body = await r.json();
        assert.strictEqual(body.day, '2026-12-18');
        assert.deepStrictEqual(body.reel.clips.map((c) => c.clip_id), [pub * 10 + 1]);
        assert.strictEqual(body.reel.total_duration_seconds, 30);
        assert.ok(calls.length >= 2 && calls.every((c) => c.opts && c.opts.headers && c.opts.headers['x-ov-fresh-read'] === '1' && c.opts.signal), 'reads are fresh read-only list reads with a shared abort signal');
        assert.ok(calls.every((c) => c.name === 'listClips' || c.name === 'listVods'), 'no detail reads are made');
        const strict = await fetch(`${base}/api/recap/channel/by-subject/${subject}/daily/2026-12-18`);
        assert.strictEqual(strict.status, 200);
        assert.match(strict.headers.get('cache-control') || '', /no-store/);
        assert.strictEqual((await strict.json()).subject_id, subject);
        assert.strictEqual((await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-02-30`)).status, 400);
        assert.strictEqual((await fetch(`${base}/api/recap/channel/nobody/daily/2026-12-18`)).status, 404);

        const publicClip = clips.get(pub * 10 + 1), publicVod = vods.get(pub + 9000);
        publicClip.title = 'Renamed current clip';
        const renamed = await (await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-12-18`)).json();
        assert.strictEqual(renamed.reel.clips[0].title, 'Renamed current clip', 'current metadata is returned');
        publicClip.visibility = 'private';
        assert.strictEqual((await (await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-12-18`)).json()).reel.clip_count, 0, 'a later private clip leaves the reel');
        publicClip.visibility = 'public';
        publicClip.audience = 'private';
        assert.strictEqual((await (await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-12-18`)).json()).reel.clip_count, 0, 'conflicting clip visibility fails closed');
        delete publicClip.audience;
        publicVod.visibility = 'private';
        assert.strictEqual((await (await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-12-18`)).json()).reel.clip_count, 0, 'a private recording never enters the reel');
        publicVod.visibility = 'public';
        publicVod.stream_id = null;
        assert.strictEqual((await (await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-12-18`)).json()).reel.clip_count, 0, 'an unlinked recording leaves the reel');
        publicVod.stream_id = pub;
        delete publicVod.stream_id;
        assert.strictEqual((await (await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-12-18`)).json()).reel.clip_count, 0, 'a recording with a missing stream link fails closed');
        publicVod.stream_id = pub;
        clips.delete(pub * 10 + 1);
        assert.strictEqual((await (await fetch(`${base}/api/recap/channel/dailyrecap/daily/2026-12-18`)).json()).reel.clip_count, 0, 'a withdrawn clip leaves the reel');
        notes('recap daily reel: UTC-day selection/caps/privacy/source order and current Media access pass');
    } finally { server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e.stack || e); process.exit(1); });

function notes(message) { console.log(message); }
