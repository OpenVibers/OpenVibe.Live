'use strict';
/**
 * A channel's offline "Top content" (GET /api/streams/channel/:username/popular) and its channel page lists
 * (GET /api/streams/channel/:username) hold only what everyone may see: finished public recordings and public clips,
 * read by their current audience (lookups.isPublic), as topContentRanges already did. A recording shared with named
 * people, or a clip shared by link, can still say public in its old visibility column; it stays off both answers for
 * visitors. The streamer still sees their own on the channel page; a clip someone else took of the channel and shared
 * with named people stays with them and staff. The channel's Clips Taken tab follows the same rule.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/channel-shared-only-recordings.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

// OpenVibe.Media stand-in: its lists filter on the old visibility column only, as include_private=0 does.
const VODS = [
    { id: 101, user_id: 3, stream_id: 1, title: 'Shared with friends', visibility: 'public', audience: 'people', view_count: 900, status: 'ready' },
    { id: 102, user_id: 3, stream_id: 2, title: 'Open night', visibility: 'public', audience: 'public', view_count: 50, status: 'ready' },
    { id: 103, user_id: 3, stream_id: 3, title: 'Old public night', is_public: 1, view_count: 40, status: 'ready' },
    { id: 104, user_id: 3, stream_id: 4, title: 'Still recording', visibility: 'public', is_recording: true, view_count: 30, status: 'recording' },
];
const CLIPS = [
    { id: 201, user_id: 3, channel_user_id: 3, title: 'Link-only moment', visibility: 'public', audience: 'link', view_count: 800, auto_generated: false },
    { id: 202, user_id: 3, channel_user_id: 3, title: 'Open moment', visibility: 'public', view_count: 20, auto_generated: false },
    { id: 203, user_id: 4, channel_user_id: 3, title: 'Bob kept this one close', visibility: 'public', audience: 'people', view_count: 700, auto_generated: false },
    { id: 204, user_id: 4, channel_user_id: 3, title: 'Bob shared this', visibility: 'public', view_count: 10, auto_generated: false },
];
const ids = (rows) => (rows || []).map((r) => r.id).sort((a, b) => a - b);
const HIDDEN_WORDS = ['Shared with friends', 'Link-only moment', 'Bob kept this one close'];

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const addUser = (id, username) => raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'streamer', '2025-01-01 00:00:00') ON CONFLICT DO NOTHING`).run(id, username, username, `${username}@x`);
    await addUser(3, 'carol');
    await addUser(4, 'bob');
    await addUser(5, 'dave');
    await db.ensureChannel(3);

    const media = require('../server/media-client');
    const byViews = (rows, q) => (q.order === 'views' ? [...rows].sort((a, b) => b.view_count - a.view_count) : rows);
    media.listVods = async (q = {}) => {
        const rows = byViews(VODS.filter((v) => String(v.user_id) === String(q.user_id)), q);
        return { vods: rows.map((v) => ({ ...v })), total: rows.length };
    };
    media.listClips = async (q = {}) => {
        const rows = byViews(CLIPS.filter((c) => (q.user_id == null || String(c.user_id) === String(q.user_id))
            && (q.channel_user_id == null || String(c.channel_user_id) === String(q.channel_user_id))
            && (q.auto_generated == null || Number(c.auto_generated) === Number(q.auto_generated))), q);
        return { clips: rows.map((c) => ({ ...c })), total: rows.length };
    };
    media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    media.getVod = async () => { throw new media.MediaApiError('not found', 404, null); };
    const pastesClient = require('../server/pastes-client');
    pastesClient.request = async () => ({ pastes: [], total: 0 });
    pastesClient.listPastes = async () => ({ pastes: [], total: 0 });

    const express = require('express');
    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const call = async (p, user) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: user ? { 'x-test-user': String(user) } : {} });
        return { status: r.status, json: await r.json() };
    };

    quiet('Channel: recordings shared only with named people');

    await check('the offline popular answer leaves out the shared-only recording and clip, everywhere in it', async () => {
        const r = await call('/api/streams/channel/carol/popular');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.vod && r.json.vod.id, 102, 'the top recording is the most-viewed public, finished one');
        assert.strictEqual(r.json.clip && r.json.clip.id, 202, 'the top clip is the most-viewed public one');
        assert.deepStrictEqual(ids(r.json.vods), [102, 103], 'no shared-only or unfinished recording');
        assert.deepStrictEqual(ids(r.json.clips), [202, 204], 'no shared-only clip');
        const text = JSON.stringify(r.json);
        for (const w of HIDDEN_WORDS) assert.ok(!text.includes(w), `"${w}" is nowhere in the answer`);
        for (const id of [101, 201, 203]) assert.ok(!new RegExp(`"id":${id}\\b`).test(text), `id ${id} is nowhere in the answer`);
    });

    await check('the offline screen falls back to a public card when the ranges are empty', async () => {
        // The client's fallback is data.vod / data.clip; the ranges came back with nothing here.
        const r = await call('/api/streams/channel/carol/popular');
        const fallback = [r.json.vod, r.json.clip].filter(Boolean).map((x) => x.id);
        assert.deepStrictEqual(fallback.sort(), [102, 202]);
    });

    await check('the channel page lists only what everyone may see to a visitor and to a signed-in stranger', async () => {
        for (const who of [null, 5]) {
            const r = await call('/api/streams/channel/carol', who);
            assert.strictEqual(r.status, 200);
            assert.deepStrictEqual(ids(r.json.vods), [102, 103], `${who ? 'stranger' : 'visitor'}: recordings`);
            assert.deepStrictEqual(ids(r.json.clips), [202], `${who ? 'stranger' : 'visitor'}: clips by carol`);
            assert.deepStrictEqual(ids(r.json.clipsOfStreams), [202, 204], `${who ? 'stranger' : 'visitor'}: clips of carol's streams`);
            const text = JSON.stringify(r.json);
            for (const w of HIDDEN_WORDS) assert.ok(!text.includes(w), `"${w}" is nowhere on the page`);
        }
    });

    await check('the streamer still sees their own recordings and clips; a clip Bob shared with named people stays his', async () => {
        const owner = await call('/api/streams/channel/carol', 3);
        assert.deepStrictEqual(ids(owner.json.vods), [101, 102, 103, 104]);
        assert.deepStrictEqual(ids(owner.json.clips), [201, 202]);
        assert.deepStrictEqual(ids(owner.json.clipsOfStreams), [201, 202, 204], "Bob's shared-only clip is not carol's to see");
        const bob = await call('/api/streams/channel/carol', 4);
        assert.deepStrictEqual(ids(bob.json.clipsOfStreams), [202, 203, 204], 'Bob sees the clip he took');
        assert.deepStrictEqual(ids(bob.json.vods), [102, 103], "carol's shared-only recording is not Bob's to see");
    });

    await check("the channel's Clips Taken tab shows a stranger only the public clips; the streamer sees all of theirs", async () => {
        const stranger = await call('/api/streams/channel/carol/clips-taken?includeSelf=1', 5);
        assert.strictEqual(stranger.status, 200);
        assert.deepStrictEqual(ids(stranger.json.clips), [202]);
        assert.ok(!JSON.stringify(stranger.json).includes('Link-only moment'));
        const owner = await call('/api/streams/channel/carol/clips-taken?includeSelf=1', 3);
        assert.deepStrictEqual(ids(owner.json.clips), [201, 202]);
    });

    await check('an empty row in Media\'s list of clips of the channel is dropped, for a visitor, a stranger and the streamer alike', async () => {
        const listClips = media.listClips;
        media.listClips = async (q = {}) => {
            const out = await listClips(q);
            return q.channel_user_id != null ? { ...out, clips: [null, ...out.clips] } : out;
        };
        try {
            for (const who of [null, 5, 3]) {
                const r = await call('/api/streams/channel/carol', who);
                assert.strictEqual(r.status, 200, `viewer ${who}: the channel page still answers`);
                assert.ok(r.json.clipsOfStreams.every(Boolean), `viewer ${who}: no empty card`);
                assert.ok(r.json.clipsOfStreams.some((c) => c.id === 202), `viewer ${who}: the public clips are still listed`);
            }
        } finally { media.listClips = listClips; }
    });

    server.close();
    console.log = quiet;
    if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
    console.log('channel shared-only recordings: all checks passed');
    process.exit(0);
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
