/**
 * A recording made private takes what the AI made from it out of AI Moments, and gives it back once it is public again
 * (server/media-proxy/recording-shown.js, used by server/content/feed.js). The rows themselves never change: Media
 * still lists the auto-clip as public and Community the frames, as rows written before the recording turned private
 * do. Checked on GET /api/content/moments (the /moments page, the home's Moments row), on the server-rendered
 * /moments page and on the streamer's server-rendered channel page /@dana (its AI Moments list, and so its .md twin),
 * with the clock moved past the 60 s an answer is kept.
 *
 *   node test/moments-private-recording.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const db = require('../server/db/database');

(async () => {
await db.initDb();
const raw = db.getDb();
await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
    VALUES (51, 'dana', 'Dana', 'dana@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
await db.ensureChannel(51);
const chan = await db.getChannelByUserId(51);
const newStream = async (title) => {
    const id = Number((await db.createStream({ user_id: 51, channel_id: chan.id, title, protocol: 'rtmp' })).lastInsertRowid);
    await db.endStream(id);
    return id;
};
const streamId = await newStream('Late night');
await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 600, 21)", [streamId]);
const unrecorded = await newStream('Never recorded');
const removed = await newStream('Replay taken down');
await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 600, 22)", [removed]);
await db.run("UPDATE streams SET replay_removed_at = ov_now(), replay_removed_by = 'streamer' WHERE id = ?", [removed]);

const at = (minsAgo) => new Date(Date.now() - minsAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19);

// ── OpenVibe.Media: the recordings as they are now, and the listing as it was written ──
const media = require('../server/media-client');
const NOW = { 21: { visibility: 'public' }, 22: { visibility: 'public' } };
let mediaDown = false;
const vodAsks = [];
media.getVod = async (id) => {
    vodAsks.push(Number(id));
    await new Promise((r) => setTimeout(r, 20));
    if (mediaDown) throw new media.MediaApiError('Media unreachable', 0);
    const v = NOW[id];
    if (!v) throw new media.MediaApiError('Not found', 404);
    return { id: Number(id), user_id: 51, stream_id: streamId, status: 'ready', is_public: v.visibility === 'public', ...v };
};
const clip = { id: 31, user_id: 51, channel_user_id: 51, vod_id: 21, title: 'SECRET AUTO CLIP', visibility: 'public', is_public: true, status: 'ready', auto_generated: true, duration_seconds: 20, view_count: 0, created_at: at(5), thumbnail_url: '/t/clip-31.jpg' };
media.listClips = async (q = {}) => ({ clips: Number(q.auto_generated) === 1 && !q.offset ? [{ ...clip }] : [], total: 1 });
// A streamer's recordings as they are now, private ones too: what server/media-proxy/hidden-streams.js asks.
media.listVods = async (q = {}) => {
    if (!q.include_private || Number(q.user_id) !== 51 || Number(q.offset)) return { vods: [], total: 0 };
    if (mediaDown) throw new media.MediaApiError('Media unreachable', 0);
    const vods = Object.entries(NOW).map(([id, v]) => ({ id: Number(id), user_id: 51, stream_id: Number(id) === 22 ? removed : streamId, status: 'ready', is_public: v.visibility === 'public', ...v }));
    return { vods, total: vods.length };
};

// ── OpenVibe.Community: the AI's frames, public as written ──
const pastesClient = require('../server/pastes-client');
const shot = (slug, mins, title, metadata, extra = {}) => ({ id: slug.length, slug, origin: 'ai', type: 'screenshot', title, content: 'x', visibility: 'public', burn_after_read: false, views: 0, likes: 0, stream_id: streamId, screenshot_url: `https://media.test/f/${slug}.jpg`, ai_summary: `${title} words`, metadata: JSON.stringify(metadata), created_at: at(mins), ...extra });
const PASTES = [
    shot('from-vod', 6, 'SECRET FRAME', { ai_moment: true, vod_id: 21, vod_link: '/vod/21?t=42' }),
    shot('caught-live', 7, 'SECRET LIVE FRAME', { ai_moment: true, live: true, stream_id: streamId, vod_link: null }),
    shot('old-frame', 8, 'SECRET OLD FRAME', { ai_moment: true, vod_link: '/vod/21?t=9' }),
    shot('no-recording', 9, 'UNRECORDED FRAME', { ai_moment: true, live: true, vod_link: null }, { stream_id: unrecorded }),
    shot('taken-down', 10, 'TAKEN DOWN FRAME', { ai_moment: true, live: true, vod_link: null }, { stream_id: removed }),
];
pastesClient.request = async (method, p, { query = {} } = {}) => ({ pastes: query.origin === 'ai' && !Number(query.offset) ? PASTES : [], total: PASTES.length });

// ── Live's own AI recap of the stream ──
await raw.prepare('INSERT INTO stream_recaps (stream_id, user_id, json, ai, created_at) VALUES (?, 51, ?, 1, ?)').run(streamId,
    JSON.stringify({ stream: { id: streamId, title: 'Late night', duration_seconds: 600, peak_viewers: 3 }, write: { headline: 'SECRET RECAP', summary: 'words', grade: 'A' }, vod: { id: 21, thumbnail_url: 'https://media.test/t/vod-21.jpg' } }), at(11));

const feed = require('../server/content/feed');
const routes = require('../server/content/routes');
const seo = require('../server/seo/pages');
const express = require('express');
const app = express();
app.use('/api/content', routes);
const server = http.createServer(app).listen(0);
await new Promise((r) => server.on('listening', r));
const get = (p) => new Promise((resolve, reject) => {
    routes._kept.clear();
    http.get({ port: server.address().port, path: p }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve(JSON.parse(text)));
    }).on('error', reject);
});
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const later = () => { offset += 61_000; seo._clearCache(); };
const keys = async () => (await get('/api/content/moments?limit=30')).items.map((i) => i.key).sort();
const ssr = async () => { seo._clearCache(); return JSON.stringify(await seo._pageMeta('/moments')); };
const channelPage = async () => { seo._clearCache(); return JSON.stringify(await seo._pageMeta('/@dana')); };
const SHOWN = ['clip:31', 'paste:caught-live', 'paste:from-vod', 'paste:old-frame', `recap:${streamId}`].sort();

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet(`  ok - ${name}`); }
    catch (e) { failures++; quiet(`  FAIL - ${name}\n    ${e.stack.split('\n').slice(0, 4).join('\n    ')}`); }
}

await check('a public recording: its auto-clip, frames and recap are in Moments and on the /moments page', async () => {
    feed._reset();
    assert.deepStrictEqual(await keys(), SHOWN);
    const page = await ssr();
    for (const word of ['SECRET AUTO CLIP', 'SECRET FRAME', 'SECRET LIVE FRAME', 'SECRET RECAP']) assert.ok(page.includes(word), `${word} on /moments`);
    const channel = await channelPage();
    assert.ok(channel.includes('AI Moments') && channel.includes('SECRET AUTO CLIP'), 'the auto-clip under AI Moments on /@dana');
});

await check('a stream with no known recording, or whose replay was taken down, shows no frame', async () => {
    const text = JSON.stringify((await get('/api/content/moments?limit=30')).items);
    assert.ok(!text.includes('UNRECORDED FRAME'), 'no recording known: closed');
    assert.ok(!text.includes('TAKEN DOWN FRAME'), 'the replay was taken down');
});

for (const [word, visibility] of [['private', 'private'], ['link-only', 'link'], ['people-only', 'people'], ['deleted', null]]) {
    await check(`made ${word}: everything from it leaves Moments and /moments once the kept answer is a minute old; public again: it comes back`, async () => {
        if (visibility) NOW[21] = { visibility }; else delete NOW[21];
        later();
        assert.deepStrictEqual(await keys(), [], `nothing of a ${word} recording`);
        const page = await ssr();
        assert.ok(!/SECRET/.test(page), `the server-rendered /moments page names nothing of a ${word} recording`);
        const channel = await channelPage();
        assert.ok(!channel.includes('SECRET AUTO CLIP') && !channel.includes('/clip/31'), `/@dana lists no auto-clip of a ${word} recording`);
        NOW[21] = { visibility: 'public' };
        later();
        assert.deepStrictEqual(await keys(), SHOWN);
        assert.ok((await ssr()).includes('SECRET FRAME'));
        assert.ok((await channelPage()).includes('SECRET AUTO CLIP'), `/@dana lists the auto-clip again once its recording is public`);
    });
}

await check('a share audience narrower than public counts, whatever the visibility column says', async () => {
    NOW[21] = { visibility: 'public', audience: 'people' };
    later();
    assert.deepStrictEqual(await keys(), []);
    NOW[21] = { visibility: 'public' };
    later();
    assert.deepStrictEqual(await keys(), SHOWN);
});

await check('Media unable to answer is not a yes: closed, and back once it answers', async () => {
    mediaDown = true;
    later();
    assert.deepStrictEqual(await keys(), []);
    const channel = await seo._pageMeta('/@dana');
    assert.ok(channel && !JSON.stringify(channel).includes('SECRET AUTO CLIP'), 'the channel page still answers, without the auto-clip');
    assert.ok(channel.cacheTtlMs < 60_000, 'and is kept only briefly');
    mediaDown = false;
    offset += 11_000;   // an error is kept 10 s
    assert.deepStrictEqual(await keys(), SHOWN);
});

await check('one recording is asked once a minute, even by two pages at once', async () => {
    later();
    vodAsks.length = 0;
    const [a, b] = await Promise.all([keys(), keys()]);
    assert.deepStrictEqual(a, SHOWN);
    assert.deepStrictEqual(b, SHOWN);
    assert.deepStrictEqual(vodAsks.filter((id) => id === 21), [21], 'VOD 21 asked once');
    await keys();
    assert.strictEqual(vodAsks.filter((id) => id === 21).length, 1, 'kept within the minute');
});

Date.now = realNow;
server.close();
if (failures) { quiet(`\n${failures} check(s) failed`); process.exit(1); }
quiet('moments private recording: all checks passed');
process.exit(0);
})().catch((e) => { quiet(e); process.exit(1); });
