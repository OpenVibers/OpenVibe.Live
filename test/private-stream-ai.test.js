/**
 * What the AI wrote down of a stream leaves with its recording (server/media-proxy/hidden-streams.js). On 2026-12-23 a
 * private stream's whole transcript, its moments and their pictures still answered anybody who asked with its number, and
 * the channel's AI Timeline listed the numbers. Checked as a stranger on every public reader: the AI Timeline, the name
 * card's memories, the transcript, the pictures, and what the public overview is written from.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/private-stream-ai.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
const say = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) say(...a); };
console.warn = () => {};

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    await db.getDb().prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (61, 'erin', 'Erin', 'erin@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
    await db.ensureChannel(61);
    const channel = await db.getChannelByUserId(61);
    const pictures = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-private-ai-'));
    const stream = async (title, vodId) => {
        const id = Number((await db.createStream({ user_id: 61, channel_id: channel.id, title, protocol: 'rtmp' })).lastInsertRowid);
        if (title !== 'LIVE NOW') await db.endStream(id);
        if (vodId) await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 600, ?)", [id, vodId]);
        await db.run('INSERT INTO stream_memories (stream_id, user_id, offset_seconds, captured_at, description, tags, thumbnail_url, transcript_json) VALUES (?, 61, 20, ov_now(), ?, ?, ?, ?)',
            [id, `MEMORY OF ${title}`, '[]', `/data/ai-moments/${id}/20.jpg`, JSON.stringify([{ start: 1, end: 4, text: `WORDS OF ${title}` }])]);
        fs.mkdirSync(path.join(pictures, String(id)));
        fs.writeFileSync(path.join(pictures, String(id), '20.jpg'), 'jpeg');
        return id;
    };
    const ids = {
        open: await stream('OPEN', 71), closed: await stream('CLOSED', 72), link: await stream('LINK ONLY', 73), people: await stream('FOR PEOPLE', 74), gone: await stream('DELETED', 75),
        joined: await stream('RECONNECTED', 80), taken: await stream('TAKEN DOWN', 76), mixed: await stream('TWO PARTS', 77), early: await stream('BEFORE HISTORY'), never: await stream('NEVER RECORDED'), live: await stream('LIVE NOW', 79),
    };
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 600, 900, 78)", [ids.mixed]);
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 600, 900, 81)", [ids.joined]);
    await db.run('UPDATE streams SET replay_removed_at = ov_now() WHERE id = ?', [ids.taken]);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [ids.live]);

    // OpenVibe.Media, as the recordings are now
    const media = require('../server/media-client');
    const vod = (id, streamId, visibility, extra = {}) => ({ id, user_id: 61, stream_id: streamId, visibility, is_public: visibility === 'public', status: 'ready', ...extra });
    let rows = [vod(71, ids.open, 'public'), vod(72, ids.closed, 'private'), vod(73, ids.link, 'unlisted'), vod(74, ids.people, 'public', { audience: 'people' }), vod(76, ids.taken, 'public'),
        vod(77, ids.mixed, 'public'), vod(78, ids.mixed, 'private', { part_of: 77 }), vod(80, ids.joined, 'public'), vod(81, ids.joined, 'public', { part_of: 80 }), vod(70, ids.early, 'private'), vod(79, ids.live, 'private', { is_recording: true })];
    let down = false, asked = 0;
    media.listVods = async (q = {}) => {
        if (q.include_private) asked++;
        if (down) throw new media.MediaApiError('Media unreachable', 0);
        // Like Media: a joined recording is one row, its first part, unless the parts are asked for.
        const list = rows.filter((v) => (q.include_parts || !v.part_of) && (q.include_private || v.visibility === 'public') && (!q.stream_id || v.stream_id === Number(q.stream_id)));
        return { vods: list.slice(Number(q.offset) || 0, (Number(q.offset) || 0) + (Number(q.limit) || 50)), total: list.length };
    };
    media.getVod = async (id) => rows.find((v) => v.id === Number(id)) || null;

    const hidden = require('../server/media-proxy/hidden-streams');
    const express = require('express');
    const app = express();
    app.use('/api/chat-ai', require('../server/ai/chat-ai-routes'));
    app.use('/data/ai-moments', hidden.pictureGate, express.static(pictures, { maxAge: '5m', index: false }));
    // What server/index.js mounts at /data/ai-moments: the frame router (ai/moment-frames.js), which keeps the same rule.
    process.env.AI_MOMENTS_PATH = pictures;
    app.use('/served', require('../server/ai/moment-frames').createRoutes({ db, media }));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`); return { status: r.status, text: await r.text(), cache: r.headers.get('cache-control') }; };

    const SHOWN = ['open', 'joined', 'never', 'live'], HIDDEN = ['closed', 'link', 'people', 'gone', 'taken', 'mixed', 'early'];
    assert.deepStrictEqual([...(await hidden.forUser(61)).hidden].sort((a, b) => a - b), HIDDEN.map((k) => ids[k]).sort((a, b) => a - b), 'private, link, people, deleted, taken down, one private part, from before the history');

    const timeline = JSON.parse((await get('/api/chat-ai/timeline/erin')).text);
    assert.deepStrictEqual(timeline.sessions.map((s) => s.id).sort((a, b) => a - b), SHOWN.map((k) => ids[k]).sort((a, b) => a - b));
    assert.deepStrictEqual([timeline.index.length, timeline.sessionCount, timeline.momentCount], [4, 4, 4], 'the counts tell nothing either');
    const card = await get('/api/chat-ai/user/61');
    for (const name of ['CLOSED', 'LINK ONLY', 'FOR PEOPLE', 'DELETED', 'TAKEN DOWN', 'TWO PARTS', 'BEFORE HISTORY']) assert.ok(!card.text.includes(name) && !JSON.stringify(timeline).includes(name), name);
    for (const key of HIDDEN) {
        const t = await get(`/api/chat-ai/transcript/${ids[key]}`), p = await get(`/data/ai-moments/${ids[key]}/20.jpg`);
        assert.deepStrictEqual([JSON.parse(t.text), p.status, t.cache, p.cache], [{ streamId: ids[key], vodId: null, parts: [], segments: [], events: [], coverageSec: 0 }, 404, 'no-store', 'no-store'], key);
        const s = await get(`/served/${ids[key]}/20.jpg`);
        assert.deepStrictEqual([s.status, s.cache], [404, 'private, no-store'], `the served picture of ${key}`);
    }
    for (const key of SHOWN) {
        const t = await get(`/api/chat-ai/transcript/${ids[key]}`), p = await get(`/data/ai-moments/${ids[key]}/20.jpg`);
        assert.deepStrictEqual([t.status, p.status, t.text.includes('WORDS')], [200, 200, true], key);
        assert.ok(/max-age=300\b/.test(p.cache) && !/immutable/.test(p.cache), 'no cache keeps a picture for a month');
        const s = await get(`/served/${ids[key]}/20.jpg`);
        assert.deepStrictEqual([s.status, s.text, s.cache], [200, 'jpeg', 'private, no-store'], `the served picture of ${key}`);
    }
    assert.deepStrictEqual(JSON.parse((await get('/api/chat-ai/transcript/999999')).text).segments, [], 'an unknown stream');

    // The public overview is written from what everybody may watch.
    const seen = (await db.getStreamMemoriesByUser(61, 4, { without: (await hidden.forUser(61)).hidden })).map((m) => m.stream_id).sort((a, b) => a - b);
    assert.deepStrictEqual(seen, SHOWN.map((k) => ids[k]).sort((a, b) => a - b), 'private ones do not use up the limit');

    assert.strictEqual(await db.countStreamMemoriesByUser(61, { without: (await hidden.forUser(61)).hidden }), 4, 'nor does the tab\'s number');

    // An overview written before is withheld until it is written again without them, and again when one more goes private.
    await db.upsertStreamerOverview(61, { overview: 'Erin talks about CLOSED things at home.', sources: JSON.stringify({ memories: 9 }) });
    assert.strictEqual(await hidden.overviewFor(61), null, 'written when nobody asked');
    assert.ok(String((await db.getStreamerOverview(61)).generated_at).startsWith('2000-01-01'), 'the job takes it next');
    assert.ok(!(await get('/api/chat-ai/user/61')).text.includes('CLOSED things') && !(await get('/api/chat-ai/timeline/erin')).text.includes('CLOSED things'));
    const left = [...(await hidden.forUser(61)).hidden];
    await db.upsertStreamerOverview(61, { overview: 'Erin plays games with friends.', sources: JSON.stringify({ without: left }) });
    assert.ok((await hidden.overviewFor(61)).overview.includes('plays games') && (await get('/api/chat-ai/user/61')).text.includes('plays games'));
    await db.upsertStreamerOverview(61, { overview: 'Erin plays games with friends.', sources: JSON.stringify({ without: left.slice(1) }) });
    assert.strictEqual(await hidden.overviewFor(61), null, 'one more is hidden than it left out');

    // Going private takes effect though the timeline itself is kept 15 minutes; one minute's answers cost one question.
    asked = 0;
    await Promise.all([get('/api/chat-ai/timeline/erin'), get(`/data/ai-moments/${ids.open}/20.jpg`), get(`/api/chat-ai/transcript/${ids.open}`)]);
    assert.strictEqual(asked, 0, 'kept for a minute');
    rows = rows.map((v) => (v.id === 71 ? { ...v, visibility: 'private', is_public: false } : v));
    hidden._reset();
    assert.ok(!(await get('/api/chat-ai/timeline/erin')).text.includes('MEMORY OF OPEN'), 'the kept timeline drops it');
    assert.strictEqual((await get(`/data/ai-moments/${ids.open}/20.jpg`)).status, 404);
    assert.strictEqual((await get(`/served/${ids.open}/20.jpg`)).status, 404, 'the served picture goes private with it');

    // Media silent: a last good answer serves for a while, without one nothing is shown.
    down = true;
    hidden._reset();
    assert.deepStrictEqual(JSON.parse((await get('/api/chat-ai/timeline/erin')).text).sessions, []);
    assert.ok(!(await get(`/api/chat-ai/transcript/${ids.never}`)).text.includes('WORDS'));
    assert.strictEqual((await get(`/served/${ids.never}/20.jpg`)).status, 404, 'nor a served picture while it cannot be known');
    down = false;
    assert.ok((await get(`/api/chat-ai/transcript/${ids.never}`)).text.includes('WORDS'), 'and back when Media answers');
    assert.strictEqual((await get(`/served/${ids.never}/20.jpg`)).status, 200, 'the served picture too');

    server.close();
    fs.rmSync(pictures, { recursive: true, force: true });
    console.log('private streams: the AI timeline, the name card, transcripts, pictures and the overview leave with the recording');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
