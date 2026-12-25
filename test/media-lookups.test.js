/**
 * The readers that used to query Live's frozen vods/clips/pastes tables now ask OpenVibe.Media and
 * OpenVibe.Community (register C-73 step 2, server/media-proxy/lookups.js). This runs them against
 * in-process stand-ins for both and checks what they ask for (hidden items only on owner/staff paths),
 * what they answer, and that the routes built on them keep their response shapes.
 *
 *   node test/media-lookups.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const db = require('../server/db/database');

// ── Sign-in stub (before any router captures the middleware) ──
const auth = require('../server/auth/auth');
const signIn = async (req) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) { req.user = u; req.authSource = 'network'; }
    return u;
};
auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

let raw, chanA, msA, s1, s2;
const addUser = (id, username, role) => raw.prepare(
    `INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
     VALUES (?, ?, ?, ?, 'x', ?, '2025-01-01 00:00:00')`).run(id, username, username.toUpperCase(), `${username}@x`, role);
const mkStream = async (title) => {
    const id = Number((await db.createStream({ user_id: 3, channel_id: chanA.id, managed_stream_id: msA, title, protocol: 'rtmp' })).lastInsertRowid);
    await db.endStream(id);
    return id;
};

// ── OpenVibe.Media stand-in (the media-client functions lookups.js calls) ──
const media = require('../server/media-client');
const asked = [];
const day = (n) => new Date(Date.now() - n * 86400_000).toISOString().replace('T', ' ').slice(0, 19);
let VODS = [], CLIPS = [];
const matches = (row, q) => ['user_id', 'stream_id', 'vod_id', 'managed_stream_id', 'channel_user_id']
    .every((k) => q[k] == null || String(row[k]) === String(q[k]));
const visible = (row, q) => q.include_private || row.visibility === 'public';
media.listVods = async (q = {}) => {
    asked.push({ kind: 'vods', ...q });
    let rows = VODS.filter((v) => matches(v, q) && visible(v, q) && (q.include_recording || !v.is_recording));
    if (q.order === 'views') rows = rows.sort((a, b) => b.view_count - a.view_count);
    // A stream's parts come the way Media lists them (its server/db/database.js): newest first, unless the oldest are asked for.
    else if (q.include_parts && q.stream_id != null) rows = rows.sort((a, b) => (q.order === 'oldest' ? 1 : -1) * (Date.parse(a.created_at) - Date.parse(b.created_at)));
    return { vods: rows.slice(q.offset || 0, (q.offset || 0) + (q.limit || 50)), total: rows.length };
};
media.listClips = async (q = {}) => {
    asked.push({ kind: 'clips', ...q });
    let rows = CLIPS.filter((c) => matches(c, q) && visible(c, q) && (!q.hide_self || c.channel_user_id !== c.user_id));
    if (q.order === 'views') rows = rows.sort((a, b) => b.view_count - a.view_count);
    return { clips: rows.slice(0, q.limit || 50), total: rows.length };
};
media.request = async (method, p) => {
    if (p === '/stats') return { vods: 11, clips: 22, pastes: 33, pasteImages: 3, pasteText: 30, durationSeconds: 7200, recent: { vods: { d: 1, w: 2, m: 3 } } };
    throw new media.MediaApiError('unexpected', 500);
};
// A stream's recording (media-client.getRecording goes through Media's own request helper, so it is stood in here).
// Each check says what Media answers; with nothing set it answers as it does for a stream that has no recording.
const recordingAsked = [];
let recordingAnswer = null;
media.getRecording = async (key, opts) => {
    recordingAsked.push({ key, opts });
    if (!recordingAnswer) throw new media.MediaApiError('Recording not found', 404);
    return await recordingAnswer(key);
};

// ── OpenVibe.Community stand-in (pastes-client.request) ──
const pastesClient = require('../server/pastes-client');
const PASTES = [
    { id: 1, slug: 'pub', type: 'paste', title: 'Public', visibility: 'public', ai_summary: 'about cats', created_at: day(1) },
    { id: 2, slug: 'hid', type: 'paste', title: 'Hidden', visibility: 'private', ai_summary: 'secret', created_at: day(2) },
    { id: 3, slug: 'ava', type: 'screenshot', title: 'Avatar upload', visibility: 'unlisted', screenshot_url: 'https://media.test/f/a.png', metadata: '{"kind":"avatar"}', created_at: day(3) },
    { id: 4, slug: 'shot', type: 'screenshot', title: 'Shot', visibility: 'public', screenshot_url: 'https://media.test/f/s.png', metadata: null, created_at: day(4) },
];
const communityCalls = [];
pastesClient.request = async (method, p, { query = {}, act = {} } = {}) => {
    communityCalls.push({ method, path: p, query, act });
    if (p === '/admin/stats') return { stats: { total: 44, textPastes: 40, screenshots: 4 } };
    if (query.username !== 'alice') return { pastes: [], total: 0 };
    const hidden = query.include_unlisted && (act.staff || act.liveUserId === 3);
    const rows = PASTES.filter((x) => (hidden || x.visibility === 'public') && (!query.type || x.type === query.type));
    return { pastes: rows.slice(0, query.limit || 50), total: rows.length };
};

const lookups = require('../server/media-proxy/lookups');

const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/streams', require('../server/streaming/routes'));
app.use('/api/auth', require('../server/auth/routes'));
app.use('/api/chat-ai', require('../server/ai/chat-ai-routes'));
app.use('/api/admin', require('../server/admin/routes'));
const server = http.createServer(app).listen(0);
function call(method, p, user) {
    return new Promise((resolve, reject) => {
        const headers = { 'content-type': 'application/json' };
        if (user) headers['x-test-user'] = String(user);
        const req = http.request({ port: server.address().port, path: p, method, headers }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text }); });
        });
        req.on('error', reject);
        req.end();
    });
}

let failures = 0;
async function check(name, fn) {
    try { asked.length = 0; communityCalls.length = 0; recordingAsked.length = 0; recordingAnswer = null; lookups._resetCaches(); await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

(async () => {
    await db.initDb();
    raw = db.getDb();
    await addUser(1, 'admin', 'admin');
    await addUser(3, 'alice', 'streamer');
    await addUser(7, 'mallory', 'user');
    await db.ensureChannel(3);
    chanA = await db.getChannelByUserId(3);
    await raw.prepare("INSERT INTO managed_streams (user_id, channel_id, slug, title, protocol, stream_key) VALUES (3, ?, 'main', 'Main', 'rtmp', ?)").run(chanA.id, 'k'.repeat(40));
    msA = (await raw.prepare('SELECT id FROM managed_streams WHERE user_id = 3').get()).id;
    s1 = await mkStream('first'); s2 = await mkStream('second');
    // endStream stamps ended_at at second resolution; give the two sessions distinct times so "the
    // latest ended session" (s2) is unambiguous.
    await raw.prepare('UPDATE streams SET started_at = ?, ended_at = ? WHERE id = ?').run(day(4), day(3), s1);
    await raw.prepare('UPDATE streams SET started_at = ?, ended_at = ? WHERE id = ?').run(day(2), day(1), s2);

    if (!server.listening) await new Promise((r) => server.once('listening', r));

    VODS = [
        { id: 10, user_id: 3, stream_id: s1, managed_stream_id: msA, visibility: 'public', is_public: true, view_count: 5, created_at: day(2), thumbnail_url: 'https://media.test/t/10.jpg', duration_seconds: 60, file_path: 'a.webm' },
        { id: 11, user_id: 3, stream_id: s1, managed_stream_id: msA, visibility: 'private', is_public: false, view_count: 99, created_at: day(1), thumbnail_url: 'https://media.test/t/11.jpg' },
        { id: 12, user_id: 3, stream_id: s2, managed_stream_id: msA, visibility: 'unlisted', is_public: false, view_count: 1, created_at: day(40) },
        { id: 13, user_id: 3, stream_id: s2, managed_stream_id: msA, visibility: 'public', is_public: true, view_count: 50, created_at: day(40), thumbnail_url: 'https://media.test/t/13.jpg' },
    ];
    CLIPS = [
        { id: 20, user_id: 7, channel_user_id: 3, stream_id: s1, vod_id: 10, visibility: 'public', start_time: 42.7, view_count: 3, created_at: day(1) },
        { id: 21, user_id: 3, channel_user_id: 3, stream_id: s2, vod_id: 13, visibility: 'private', start_time: 0, view_count: 0, created_at: day(1) },
        { id: 22, user_id: 3, channel_user_id: 9, stream_id: 999, vod_id: 10, visibility: 'public', start_time: 7.2, view_count: 9, created_at: day(20) },
        { id: 23, user_id: 3, channel_user_id: 9, stream_id: 998, visibility: 'private', start_time: 1, view_count: 0, created_at: day(2) },
    ];

    await check('stream VODs: public only, newest per stream; hidden ones never asked for on public paths', async () => {
        const m = await lookups.publicVodIdsByStream(3);
        assert.strictEqual(m.complete, true);
        assert.deepStrictEqual([...m.byStream.entries()].sort(), [[s1, 10], [s2, 13]]);
        assert.ok(asked.every((q) => !q.include_private));
        const saved = media.listVods;
        media.listVods = async () => { throw new media.MediaApiError('down', 0); };
        try { assert.strictEqual((await lookups.publicVodIdsByStream(3)).complete, false, 'Media down is reported'); }
        finally { media.listVods = saved; }
    });

    await check('GET /api/streams/recent keeps its VOD fields, filled from Media (public VOD only)', async () => {
        const r = await call('GET', '/api/streams/recent');
        assert.strictEqual(r.status, 200);
        const row = r.json.streams.find((s) => s.user_id === 3);
        assert.strictEqual(row.id, s2, 'the latest ended session');
        assert.strictEqual(row.vod_id, 13);
        assert.strictEqual(row.vod_is_public, 1);
        assert.strictEqual(row.vod_thumbnail_url, 'https://media.test/t/13.jpg');
        assert.ok('vod_duration' in row);
    });

    // A stream recorded in parts (a reconnect rolls the recording to a new part), on a stream id of its own so the rows
    // above stay as they are: n public parts of `len` seconds each, the first the oldest, each carrying Media's recording
    // summary when the parts are grouped.
    const SID = 987655;
    const partsOf = (n, len, grouped = true) => Array.from({ length: n }, (_, i) => ({
        id: 8001 + i, user_id: 3, stream_id: SID, managed_stream_id: msA, visibility: 'public', is_public: true, view_count: 0,
        created_at: day(30 - i), thumbnail_url: `https://media.test/t/${8001 + i}.jpg`, duration_seconds: len,
        ...(grouped ? { recording: { recording_id: 'rec_1', seq: i + 1, parts: n, start_ms: i * len * 1000, duration_ms: n * len * 1000, first_vod_id: 8001 } } : {}),
    }));
    const joinedParts = (rows) => rows.map((r) => ({ vod_id: r.id }));
    const replayFacts = (v) => [v.vod_id, v.vod_is_public, v.vod_thumbnail_url, v.vod_duration, v.vod_preview_url, v.vod_preview_webm_url];
    const withParts = async (rows, fn) => {
        VODS.push(...rows); lookups._resetCaches();
        try { return await fn(); } finally { VODS.splice(VODS.length - rows.length, rows.length); lookups._resetCaches(); }
    };

    await check('the tile length is the joined recording\'s once Media confirms it plays whole', async () => {
        // 12-17, the X8 audit: a 2:36 stream recorded as 0:58 + 0:07 + 0:24 opened its first part, which said 0:58. The
        // card shows what its video plays: here Media has joined the parts (hls_url), so the joined video's own length,
        // which is neither the first part's nor the parts added up.
        await withParts(partsOf(2, 20), async () => {
            recordingAnswer = (key) => ({ id: 'rec_1', key, state: 'closed', duration_ms: 79_400, duration_seconds: 79, vod_id: 8001,
                parts: [{ seq: 1, vod_id: 8001, start_ms: 0, duration_ms: 19_400 }, { seq: 2, vod_id: 8002, start_ms: 19_400, duration_ms: 60_000 }],
                hls_url: 'https://media.test/o/rec_1/master.m3u8' });
            const [row] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(row.vod_id, 8001, 'the first part is the one that opens');
            assert.strictEqual(row.vod_duration, 79, 'Media\'s own length for the joined video: not 20 (the first part) and not 40 (the parts added up)');
            assert.deepStrictEqual(recordingAsked.map((r) => r.key), [`stream:${SID}`], 'Media\'s recording for this stream is the judge');
            assert.ok(recordingAsked.every((r) => r.opts && r.opts.timeoutMs > 0 && r.opts.timeoutMs <= 5000), 'and the read has a short deadline');
        });
    });

    await check('a warm parts list cannot lend the card another first VOD or recording’s duration', async () => {
        await withParts(partsOf(2, 20), async () => {
            const joined = { id: 'rec_1', key: `stream:${SID}`, vod_id: 8001, duration_seconds: 79,
                parts: joinedParts(partsOf(2, 20)), hls_url: '/joined.m3u8' };
            await lookups.publicPartsForStreams([SID]);  // an old summary may still be used by other callers
            recordingAnswer = () => joined;
            const [warm] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(warm.vod_duration, 79);
            for (const change of [{ vod_id: 8002 }, { id: 'rec_replacement' }, { key: 'stream:1' }, { vod_id: null }]) {
                recordingAnswer = () => ({ ...joined, ...change });
                const [card] = await lookups.attachPublicVods([{ id: SID }]);
                assert.deepStrictEqual([card.vod_id, card.vod_duration], [8001, 20]);
            }
            assert.strictEqual(asked.filter((q) => q.kind === 'vods' && q.stream_id === SID).length, 6, 'every published replay was checked outside the warm cache');
        });
    });

    await check('a warm public replay disappears after revocation, even with a tenant playlist', async () => {
        const two = partsOf(2, 20).map((v) => ({ ...v, preview_url: '/preview.mp4', preview_webm_url: '/preview.webm' }));
        await withParts(two, async () => {
            const joined = { id: 'rec_1', key: `stream:${SID}`, vod_id: 8001, duration_seconds: 79, parts: joinedParts(two) };
            recordingAnswer = () => ({ ...joined, hls_url: '/joined.m3u8' });
            await lookups.publicPartsForStreams([SID]);
            const [warm] = await lookups.attachPublicVods([{ id: SID }]);
            assert.ok(replayFacts(warm).every((v) => v !== null));
            for (const visibility of ['private', 'unlisted']) {
                two.forEach((v) => { v.visibility = visibility; });
                recordingAnswer = () => ({ ...joined, hls_url: visibility === 'private' ? '/joined.m3u8?sig=private' : '/joined.m3u8' });
                const checks = recordingAsked.length;
                const [absent] = await lookups.attachPublicVods([{ id: SID }]);
                assert.deepStrictEqual(replayFacts(absent), Array(6).fill(null));
                assert.strictEqual(recordingAsked.length, checks, 'playlists cannot authorize an ineligible first part');
            }
            two[0].visibility = 'public';
            const [partOnly] = await lookups.attachPublicVods([{ id: SID }]);
            assert.deepStrictEqual([partOnly.vod_id, partOnly.vod_duration], [8001, 20], 'a nonpublic second part cannot lend duration');
            two[0].audience = 'people';
            const [restricted] = await lookups.attachPublicVods([{ id: SID }]);
            assert.deepStrictEqual(replayFacts(restricted), Array(6).fill(null), 'named-person sharing is not public even with the legacy visibility bit');
            const saved = media.listVods;
            media.listVods = async () => { throw new media.MediaApiError('Public authority unavailable', 0); };
            try {
                const [unverified] = await lookups.attachPublicVods([{ id: SID }]);
                assert.deepStrictEqual(replayFacts(unverified), Array(6).fill(null));
            } finally { media.listVods = saved; }
        });
    });

    await check('the whole page shares one budget and cannot emit a late public list', async () => {
        const saved = media.listVods;
        let release, signal, calls = 0;
        media.listVods = async (q, opts) => {
            calls++;
            signal = opts.signal;
            return new Promise((resolve) => { release ||= resolve; });
        };
        try {
            const ids = Array.from({ length: 12 }, (_, i) => ({ id: SID + i }));
            const cards = await lookups.attachPublicVods(ids);
            assert.strictEqual(calls, 6, 'no new calls start after the page deadline');
            assert.strictEqual(signal.aborted, true, 'the same deadline cancels upstream auth and fetch');
            assert.ok(cards.every((card) => replayFacts(card).every((v) => v === null)));
            release({ vods: partsOf(2, 20) });
            await new Promise((resolve) => setImmediate(resolve));
            assert.ok(cards.every((card) => replayFacts(card).every((v) => v === null)), 'late results are ignored');
        } finally { media.listVods = saved; }
    });

    await check('optional stalls cannot starve a seventh card of its public check', async () => {
        const ids = Array.from({ length: 7 }, (_, i) => ({ id: SID + i }));
        const rows = ids.flatMap(({ id }, i) => partsOf(i === 6 ? 1 : 2, 20).map((v, j) => ({ ...v, stream_id: id, id: 8001 + i * 2 + j,
            recording: { recording_id: `rec_${i}`, parts: i === 6 ? 1 : 2, first_vod_id: 8001 + i * 2 } })));
        await withParts(rows, async () => {
            recordingAnswer = () => new Promise(() => {});
            const cards = await lookups.attachPublicVods(ids);
            assert.strictEqual(recordingAsked.length, 6, 'the optional lookups stalled all six slots');
            assert.strictEqual(asked.filter((q) => q.kind === 'vods' && q.stream_id >= SID).length, 7);
            assert.deepStrictEqual(cards.map((c) => [c.vod_id, c.vod_duration]), ids.map((_, i) => [8001 + i * 2, 20]));
        });
    });

    await check('recording lookups for a page are bounded and retain the right duration for each card', async () => {
        const ids = Array.from({ length: 14 }, (_, i) => ({ id: SID + i }));
        const rows = ids.flatMap(({ id }, i) => partsOf(2, 20).map((v, j) => ({ ...v, stream_id: id, id: 8001 + i * 2 + j,
            recording: { recording_id: `rec_${i}`, parts: 2, first_vod_id: 8001 + i * 2 } })));
        await withParts(rows, async () => {
            let active = 0, peak = 0;
            recordingAnswer = async (key) => {
                const i = Number(key.split(':')[1]) - SID;
                peak = Math.max(++active, peak);
                await new Promise((resolve) => setImmediate(resolve));
                active--;
                return { key, id: `rec_${i}`, vod_id: 8001 + i * 2, duration_seconds: 70 + i, parts: joinedParts(rows.slice(i * 2, i * 2 + 2)), hls_url: '/joined.m3u8' };
            };
            const cards = await lookups.attachPublicVods(ids);
            assert.ok(peak > 1 && peak <= 6, `peak recording reads: ${peak}`);
            assert.deepStrictEqual(cards.map((c) => c.vod_duration), ids.map((_, i) => 70 + i));
        });
    });

    await check('the tile length is the first part\'s own until Media has joined the parts', async () => {
        const two = partsOf(2, 20);
        // Grouped, but not joined yet (a part Media has not cut): the first part plays alone.
        await withParts(two, async () => {
            recordingAnswer = (key) => ({ id: 'rec_1', key, state: 'open', duration_ms: 40_000, duration_seconds: 40, vod_id: 8001, parts: [] });
            const [row] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(row.vod_id, 8001);
            assert.strictEqual(row.vod_duration, 20, 'the first part\'s own length, never the 40 the parts would add up to');
        });
        // Joined, but Media gives it no length of its own: the part's own, rather than nothing.
        await withParts(two, async () => {
            recordingAnswer = (key) => ({ id: 'rec_1', key, state: 'closed', vod_id: 8001, hls_url: 'https://media.test/o/rec_1/master.m3u8' });
            const [noLen] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(noLen.vod_duration, 20, 'joined, with no length of its own');
            recordingAnswer = (key) => ({ id: 'rec_1', key, state: 'closed', duration_ms: 0, duration_seconds: 0, vod_id: 8001, hls_url: 'https://media.test/o/rec_1/master.m3u8' });
            const [zero] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(zero.vod_duration, 20, 'joined, with a length of zero');
        });
        // Media has no recording for it, or does not answer: still the first part's own.
        await withParts(two, async () => {
            const [none] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(none.vod_duration, 20, 'no recording at Media (404)');
            recordingAnswer = () => { throw new media.MediaApiError('Media unreachable', 0); };
            const [down] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(down.vod_duration, 20, 'Media down');
        });
        // A recording of one part: that part is the video, and there is nothing to ask about.
        await withParts(partsOf(1, 20), async () => {
            const before = recordingAsked.length;
            const [row] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(row.vod_duration, 20);
            assert.strictEqual(recordingAsked.length, before, 'one part is its own video');
        });
        // Parts Media never grouped: nothing to ask about.
        await withParts(partsOf(2, 20, false), async () => {
            const before = recordingAsked.length;
            const [row] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(row.vod_duration, 20);
            assert.strictEqual(recordingAsked.length, before, 'a stream with no recording is not asked about');
        });
        // The first part is hidden: the card opens the second, which plays alone.
        await withParts(two.map((p, i) => (i ? p : { ...p, visibility: 'private', is_public: false })), async () => {
            const before = recordingAsked.length;
            const [row] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(row.vod_id, 8002);
            assert.strictEqual(row.vod_duration, 20);
            assert.strictEqual(recordingAsked.length, before, 'a later part is not the recording\'s face');
        });
        const [one] = await lookups.attachPublicVods([{ id: s2 }]);
        assert.strictEqual(one.vod_duration, 0, 'a recording with no length stays at zero');
        const [none] = await lookups.attachPublicVods([{ id: 987654 }]);
        assert.deepStrictEqual([none.vod_id, none.vod_is_public, none.vod_duration], [null, null, null], 'no recording: nulls');
    });

    await check('more parts than the page holds: part one still opens, and the length is never a sum of the page', async () => {
        // 25 parts and a page of 20: asked newest first, part one is not on the page and the card would open part six.
        const many = partsOf(25, 20);
        await withParts(many, async () => {
            recordingAnswer = (key) => ({ id: 'rec_1', key, state: 'closed', duration_ms: 499_000, duration_seconds: 499, vod_id: 8001, parts: joinedParts(many),
                hls_url: 'https://media.test/o/rec_1/master.m3u8' });
            const [row] = await lookups.attachPublicVods([{ id: SID }]);
            const ask = asked.find((q) => q.kind === 'vods' && q.stream_id === SID);
            assert.deepStrictEqual([ask.order, ask.limit, ask.include_parts], ['oldest', 20, 1], 'the oldest parts are asked for');
            assert.strictEqual(row.vod_id, 8001, 'the first part is on the page and opens');
            assert.strictEqual(row.vod_duration, 499, 'Media\'s own length for the joined video: not the 400 the page\'s parts add up to');
        });
        await withParts(many, async () => {
            recordingAnswer = (key) => ({ id: 'rec_1', key, state: 'open', duration_ms: 500_000, duration_seconds: 500, vod_id: 8001 });
            const [row] = await lookups.attachPublicVods([{ id: SID }]);
            assert.strictEqual(row.vod_id, 8001);
            assert.strictEqual(row.vod_duration, 20, 'not joined: the first part\'s own length, never the 400 of the page');
        });
    });

    await check('workspace history: each session gets its VOD (private included, owner only)', async () => {
        const r = await call('GET', `/api/streams/managed/${msA}/history`, 3);
        assert.strictEqual(r.status, 200);
        const byId = Object.fromEntries(r.json.sessions.map((s) => [s.id, s]));
        assert.strictEqual(byId[s1].vod_id, 11, 'newest VOD of the session, private included');
        assert.strictEqual(byId[s2].vod_id, 13);
        assert.ok('vod_file_path' in byId[s1]);
        assert.ok(asked.some((q) => q.managed_stream_id === msA && q.include_private && q.include_recording));
        assert.deepStrictEqual((await call('GET', `/api/streams/managed/${msA}/history`, 7)).json.sessions, [], 'someone else sees no sessions');
    });

    await check('clip start times: by stream and by VOD, any visibility, sorted, zero dropped', async () => {
        assert.deepStrictEqual(await lookups.clipStartTimes(s1, 10), [7, 42]);
        assert.ok(asked.every((q) => q.include_private), 'an internal signal: all clips');
    });

    await check('stream analytics: the clip count arrives from Media after the stream ends', async () => {
        await db.computeAndCacheStreamAnalytics(s1);
        assert.strictEqual((await db.getStreamAnalytics(s1)).clips_created, 0, 'the synchronous pass keeps the last value');
        // The write-back runs after the stream-end write, on its own: wait for it (up to 3 s), not a fixed time.
        for (let i = 0; i < 100 && !(await db.getStreamAnalytics(s1)).clips_created; i++) await new Promise((r) => setTimeout(r, 30));
        assert.strictEqual((await db.getStreamAnalytics(s1)).clips_created, 1, 'Media counted one clip of the stream');
    });

    await check('clips taken: counted like the tab lists them, private only when asked', async () => {
        assert.strictEqual(await lookups.countClipsTaken(3), 1);
        assert.strictEqual(await lookups.countClipsTaken(3, { includePrivate: true }), 2);
        assert.ok(asked.every((q) => String(q.hide_self) === '1'));
    });

    await check('channel badges: pastes from Community, taken clips from Media; hidden ones for owner/staff only', async () => {
        const anon = await call('GET', '/api/streams/channel/alice');
        assert.strictEqual(anon.status, 200, anon.text.slice(0, 200));
        assert.strictEqual(anon.json.pasteTotal, 2);
        assert.strictEqual(anon.json.clipsTakenTotal, 1);
        lookups._resetCaches();
        const owner = await call('GET', '/api/streams/channel/alice', 3);
        assert.strictEqual(owner.json.pasteTotal, 4);
        assert.strictEqual(owner.json.clipsTakenTotal, 2);
        assert.ok(communityCalls.some((c) => c.act.liveUserId === 3 && c.query.include_unlisted === 1), 'the owner is asked as themselves');
        lookups._resetCaches();
        const staff = await call('GET', '/api/streams/channel/alice', 1);
        assert.strictEqual(staff.json.pasteTotal, 4);
        assert.ok(communityCalls.some((c) => c.act.staff && c.query.include_unlisted === 1), 'staff are vouched for with X-OV-Staff');
        lookups._resetCaches();
        communityCalls.length = 0;
        await call('GET', '/api/streams/channel/alice', 7);
        assert.ok(communityCalls.every((c) => !c.query.include_unlisted && !c.act.staff && !c.act.liveUserId), 'anyone else: public only');
        const poll = await call('GET', '/api/streams/channel/alice?pollOnly=1');
        assert.strictEqual(poll.json.pasteTotal, 0, 'the status poll asks nobody');
    });

    await check('channel vods: multi-part recordings carry every part row at whole length (review Live#1625)', async () => {
        // The stand-in does not collapse parts in a plain list the way Media does; the endpoint's
        // enrichment must still attach every part row to the recording's first part.
        VODS.push(
            { id: 901, stream_id: 4242, user_id: 3, visibility: 'public', title: 'Long Show', duration_seconds: 600, created_at: day(1), recording: { recording_id: 55, seq: 1, parts: 3, duration_ms: 2100000, first_vod_id: 901 } },
            { id: 902, stream_id: 4242, user_id: 3, visibility: 'public', title: 'Long Show (Part 2)', duration_seconds: 700, created_at: day(1), recording: { recording_id: 55, seq: 2, parts: 3, duration_ms: 2100000, first_vod_id: 901 } },
            { id: 903, stream_id: 4242, user_id: 3, visibility: 'public', title: 'Long Show (Part 3)', duration_seconds: 800, created_at: day(1), recording: { recording_id: 55, seq: 3, parts: 3, duration_ms: 2100000, first_vod_id: 901 } },
        );
        asked.length = 0;
        try {
            const r = await call('GET', '/api/streams/channel/alice?vodLimit=48');
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            const first = r.json.vods.find((v) => v.id === 901);
            assert.ok(first, 'the recording first part is listed');
            assert.strictEqual(first.duration_seconds, 2100, 'reads at whole-recording length from the start');
            assert.strictEqual(first.part_duration_seconds, 600, 'its own part length kept');
            assert.deepStrictEqual((first.recording_parts || []).map((pp) => pp.id), [901, 902, 903], 'every part row attached');
            assert.ok(asked.some((q) => q.include_parts === 1 && Number(q.stream_id) === 4242), 'parts asked of Media with include_parts');
        } finally {
            for (let i = VODS.length - 1; i >= 0; i--) if (VODS[i].id >= 901 && VODS[i].id <= 903) VODS.splice(i, 1);
        }
    });

    await check('channel vods: the page is counted in recordings, so a 14-part recording neither loses parts nor crowds out older ones (review Live#1625)', async () => {
        // Media's own list (server/vod/routes.js, include_parts): a recording's later parts are listed only when
        // asked for, and the first part carries the recording summary. The default 12-row page therefore holds
        // 12 recordings; the 14 parts come from the per-recording read, oldest first.
        const saved = VODS; const plain = media.listVods;
        const rec = (seq) => ({ recording_id: 77, seq, parts: 14, start_ms: (seq - 1) * 600000, duration_ms: 8400000, first_vod_id: 9101 });
        const parts = Array.from({ length: 14 }, (_, i) => ({ id: 9101 + i, stream_id: 5151, user_id: 3, visibility: 'public',
            title: i ? `Long Show (Part ${i + 1})` : 'Long Show', duration_seconds: 600, created_at: day(0.5 - i / 100), recording: rec(i + 1) }));
        const older = Array.from({ length: 11 }, (_, i) => ({ id: 9201 + i, stream_id: 5200 + i, user_id: 3, visibility: 'public',
            title: `Older ${i + 1}`, duration_seconds: 60, created_at: day(2 + i) }));
        VODS = [...parts, ...older];
        media.listVods = async (q = {}, o) => {
            const out = await plain(q, o);
            if (!q.include_parts) {
                const kept = out.vods.length;
                out.vods = VODS.filter((v) => matches(v, q) && visible(v, q) && !(v.recording && v.recording.seq > 1))
                    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(q.offset || 0, (q.offset || 0) + (q.limit || 50));
                out.total -= kept - out.vods.length;
            }
            return out;
        };
        try {
            const r = await call('GET', '/api/streams/channel/alice');
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            const main = asked.find((q) => q.kind === 'vods' && Number(q.user_id) === 3 && q.stream_id == null);
            assert.ok(main && !main.include_parts, 'the channel page lists recordings, not parts');
            assert.deepStrictEqual(r.json.vods.map((v) => v.id), [9101, ...older.map((v) => v.id)], 'one row for the recording, every older recording still on the page');
            const first = r.json.vods[0];
            assert.strictEqual(first.duration_seconds, 8400, '2h20m, not the first part\'s 10:00');
            assert.deepStrictEqual((first.recording_parts || []).map((pp) => pp.id), parts.map((pp) => pp.id), 'parts 1 to 14, none dropped');
            assert.ok(!first.recording_parts_partial, 'every part was read');
        } finally {
            VODS = saved; media.listVods = plain;
        }
    });

    await check('setup hub: the paste task counts the person\'s own pastes', async () => {
        const r = await call('GET', '/api/streams/setup-progress', 3);
        assert.strictEqual(r.status, 200);
        const task = r.json.tasks.find((t) => t.id === 'paste');
        assert.strictEqual(task.count, 4);
        assert.strictEqual(task.done, true);
    });

    await check('setup hub: the emote count and moderator count come from OpenVibe.Chat', async () => {
        const moderation = require('../server/chat/moderation-client');
        const origCount = moderation.getEmoteCount, origMod = moderation.getChannelModeration;
        moderation.getEmoteCount = async () => 5;
        moderation.getChannelModeration = async () => ({ settings: { updated_at: '2026-09-01 00:00:00' }, moderator_ids: [7, 2] });
        try {
            const r = await call('GET', '/api/streams/setup-progress', 3);
            assert.strictEqual(r.status, 200);
            const task = (id) => r.json.tasks.find((t) => t.id === id);
            assert.deepStrictEqual([task('emote').count, task('emote').done], [5, true]);
            assert.deepStrictEqual([task('mods').count, task('mods').done], [2, true]);
            assert.strictEqual(task('moderation').done, true, 'a saved settings row (updated_at) ticks the rules task');
            moderation.getChannelModeration = async () => ({ settings: {}, moderator_ids: [] });
            const r2 = await call('GET', '/api/streams/setup-progress', 3);
            const t2 = (id) => r2.json.tasks.find((t) => t.id === id);
            assert.strictEqual(t2('moderation').done, false, 'Chat defaults (no row) do not');
        } finally { moderation.getEmoteCount = origCount; moderation.getChannelModeration = origMod; }
    });

    await check('avatar history: the avatar-tagged screenshots, from Community', async () => {
        await raw.prepare("UPDATE users SET avatar_url = 'https://media.test/f/a.png' WHERE id = 3").run();
        const r = await call('GET', '/api/auth/avatar/history', 3);
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json.avatars.map((a) => [a.slug, a.url, a.active]), [['ava', 'https://media.test/f/a.png', true]]);
        assert.ok(communityCalls.every((c) => c.query.type === 'screenshot' && c.act.liveUserId === 3));
    });

    await check('offline-screen ranges: most-viewed public VOD and clip per window', async () => {
        const r = await call('GET', '/api/streams/channel/alice/popular');
        assert.strictEqual(r.status, 200);
        const { ranges } = r.json;
        assert.strictEqual(ranges.week.vod.id, 10, 'this week: the private 11 is never a candidate');
        assert.strictEqual(ranges.all.vod.id, 13, 'all time: 13 has the most views');
        assert.strictEqual(ranges.month.vod.id, 10, 'the 40-day-old VOD is outside the month');
        assert.strictEqual(ranges.week.clip.id, 20);
        assert.strictEqual(ranges.all.vod.username, 'alice', "the streamer's name rides along");
    });

    await check('AI timeline: session VOD links from Media; nothing shown or cached while Media is down; none of a stream with a private recording', async () => {
        await db.addStreamMemory({ stream_id: s1, user_id: 3, offset_seconds: 5, description: 'a memory', tags: '[]' });
        await raw.prepare("UPDATE streams SET ai_overview = 'what happened' WHERE id IN (?, ?)").run(s1, s2);
        const saved = media.listVods;
        media.listVods = async () => { throw new media.MediaApiError('down', 0); };
        try {
            const r = await call('GET', '/api/chat-ai/timeline/alice');
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            assert.deepStrictEqual(r.json.sessions, [], 'nobody can say whether the recordings are still public');
            assert.strictEqual(await db.readStreamerAiTimelineCache(3), null, 'nothing cached');
        } finally { media.listVods = saved; }
        const hidden = require('../server/media-proxy/hidden-streams');
        const mixed = await call('GET', '/api/chat-ai/timeline/alice');
        assert.deepStrictEqual(mixed.json.sessions, [], '11 is private and 12 link-only: the notes do not say which recording they are from');
        const all = VODS;
        VODS = VODS.filter((v) => v.visibility === 'public');
        hidden._reset();
        const r = await call('GET', '/api/chat-ai/timeline/alice');
        VODS = all;
        hidden._reset();
        const byId = Object.fromEntries(r.json.sessions.map((s) => [s.id, s]));
        assert.deepStrictEqual([byId[s1].vod_id, byId[s2].vod_id], [10, 13]);
        assert.ok(await db.readStreamerAiTimelineCache(3), 'cached once Media answered');
    });

    await check('admin: VOD counts from Media; AI explorer pastes from Community and VODs/clips from Media', async () => {
        await raw.prepare('INSERT INTO vod_ai_state (vod_id, ai_overview, ai_transcript_json) VALUES (11, ?, ?)').run('private overview', JSON.stringify([{ start: 0, text: 'hello' }, { start: 2, text: 'there' }]));
        const st = await call('GET', '/api/admin/stats', 1);
        assert.strictEqual(st.status, 200, st.text.slice(0, 200));
        assert.deepStrictEqual(st.json.vods, { total: 4, public: 2 });
        const ex = await call('GET', '/api/admin/ai/explorer/3', 1);
        assert.strictEqual(ex.status, 200, ex.text.slice(0, 200));
        assert.deepStrictEqual(ex.json.pastes.map((p) => p.slug), ['pub', 'hid', 'ava', 'shot'], 'staff see every visibility');
        const v11 = ex.json.vods.find((v) => v.id === 11);
        assert.strictEqual(v11.ai_overview, 'private overview');
        assert.strictEqual(v11.ai_transcript, 'hello there');
        assert.strictEqual(ex.json.counts.clips, 3);
        assert.strictEqual((await call('GET', '/api/admin/stats', 7)).status, 403, 'still admin-only');
    });

    await check('admin storage: only a verified Live ID supplies the recording owner label', async () => {
        const path = '/api/admin/storage/vods';
        assert.strictEqual((await call('GET', path, 7)).status, 403);
        assert.strictEqual(asked.length, 0, 'no request to Media for a non-admin');
        const labels = require('../server/auth/request-labels');
        const lookup = labels.verifiedNamesByUserId;
        const saved = media.listVods;
        const data = [{ id: 88, user_id: '3', username: 'mallory', file_size: 123 },
            { id: 89, user_id: 7, owner_display_name: 'Unverified' }, { id: 90, user_id: '03' },
            { id: 91, user_id: 3, app_id: 'other' }, { id: 92, user_id: [3] }, { id: 93, user_id: '9007199254740992' }];
        media.listVods = async () => ({ vods: data, total: 300 });
        try {
            await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (3, 'network', '103', ?)")
                .run(require('openvibe-contracts').ids.newId('user'));
            const r = await call('GET', path, 1);
            assert.strictEqual(r.status, 200);
            assert.deepStrictEqual(r.json.vods.map(v => v.owner_display_name), ['ALICE', null, null, null, null, null]);
            assert.strictEqual(r.json.total, 300);
            assert.strictEqual(r.json.vods[0].diskSize, 123);
            assert.ok(!('subject_id' in r.json.vods[0]));
            labels.verifiedNamesByUserId = async () => { throw new Error('lookup unavailable'); };
            const degraded = await call('GET', path, 1);
            assert.strictEqual(degraded.status, 200, 'the storage list still loads');
            assert.deepStrictEqual(degraded.json.vods.map(v => v.owner_display_name), data.map(() => null));
        } finally { media.listVods = saved; labels.verifiedNamesByUserId = lookup; }
    });

    await check('home stats: Live counts none of the archive itself; Media and Community fill it in', async () => {
        const local = await db._computeHomeStats();
        for (const k of ['vods', 'clips', 'pastes', 'pasteImages', 'pasteText', 'streamHours']) assert.strictEqual(local[k], null, k);
        assert.strictEqual(await db.getHomeStatSeries('vods'), null, 'the vods series is Media\'s');
        const s = await lookups.withArchiveStats({ ...local });
        assert.strictEqual(s.vods, 11);
        assert.strictEqual(s.streamHours, 2);
        assert.strictEqual(s.pastes, 44, 'Community owns the paste count');
        assert.strictEqual(s.pasteImages, 4);
        assert.strictEqual(s.recent.vods.w, 2);
    });

    await check('streamer overview job: memories are the signal', async () => {
        const due = (await db.getStreamersNeedingOverview({ limit: 10 })).map((r) => r.user_id);
        assert.deepStrictEqual(due, [3], 'alice has a memory; nobody else has any signal');
    });

    await check('recently online: the slot thumbnail comes from Media (null in SQL)', async () => {
        const rows = await db.getRecentlyOnlineStreamers(10, 0);
        const slots = JSON.parse(rows.find((r) => r.user_id === 3).managed_streams_json);
        assert.ok(slots.length && slots.every((s) => 'vod_thumbnail' in s && s.vod_thumbnail === null));
    });

    server.close();
    if (failures) { quiet(`\n${failures} check(s) failed`); process.exit(1); }
    quiet('media lookups: all checks passed');
    process.exit(0);
})().catch((err) => { quiet(err); server.close(); process.exit(1); });
