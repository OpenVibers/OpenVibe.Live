'use strict';
/**
 * Plan 319: the people a private agent stream is shared with watch its private recording, asked of the sharing system
 * exactly as the stream's view ticket is (POST /api/streams/agent/:id/view-ticket).
 *
 *   - a person on the share opens the recording (GET /api/vods/:id, its agent steps, the /vod/:id page status) and
 *     plays it from a signed URL; a signed-in stranger and an anon get the missing-VOD answer, as before;
 *   - on every person the recording answers what the view ticket answers;
 *   - the share taken back closes the recording at once, also when it is taken back while the page is being read;
 *   - the stream made public (its private recording stays private) or unlisted: the share no longer opens it;
 *   - a failed share read, a recording of someone else's slot, a clip and the download link open nothing new.
 *
 * Sign-in is stubbed with an x-test-user header and Media is stubbed; the sharing system, the database, the agent
 * stream routes, the VOD routes and the page status are production.
 *
 *   node test/agent-recording-shared.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const SID = { ann: 'usr_01JAB2C3D4E5F6G7H8J9K0RSA1', bob: 'usr_01JAB2C3D4E5F6G7H8J9K0RSB2', cat: 'usr_01JAB2C3D4E5F6G7H8J9K0RSC3' };
// Ids of this file's own, so it runs beside the other agent-stream tests on one database.
const ANN = 9481;
const BOB = 9482;
const CAT = 9483;

let failures = 0;
let ended = false;
process.on('exit', (code) => { if (!ended && code === 0) { quiet('\nstopped before the last check'); process.exitCode = 1; } });
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = async (id, username, role, subject) => {
        await raw.prepare(
            `INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE
             VALUES (?, ?, ?, ?, 'x', ?, 0) ON CONFLICT (id) DO NOTHING`).run(id, username, username, `${username}@x`, role);
        await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?) ON CONFLICT DO NOTHING")
            .run(id, String(100 + id), subject);
    };
    await addUser(ANN, 'rsann', 'streamer', SID.ann);
    await addUser(BOB, 'rsbob', 'user', SID.bob);
    await addUser(CAT, 'rscat', 'user', SID.cat);
    const users = {};
    for (const id of [ANN, BOB, CAT]) users[id] = await db.getUserById(id);

    // Sign-in, before any router takes the middleware.
    const auth = require('../server/auth/auth');
    const signIn = (req) => { const u = users[Number(req.headers['x-test-user'] || 0)] || null; if (u) { req.user = u; req.authSource = 'network'; } return u; };
    auth.requireAuth = async (req, res, next) => (signIn(req) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { signIn(req); next(); };
    require('../server/media-proxy/comments').commentCount = async () => 0;

    const sharing = require('../server/agent-streams/sharing');
    const names = { [SID.ann]: 'rsann', [SID.bob]: 'rsbob', [SID.cat]: 'rscat' };
    sharing._setNetwork({
        json: async ({ path, json }) => {
            if (path === '/internal/identity/resolve-batch') {
                const results = {};
                for (const id of (json && json.subject_ids) || []) results[id] = { subject: { type: 'user', id }, username: names[id] || 'someone', display_name: names[id] || 'someone', avatar_url: null };
                return { results };
            }
            return {};
        },
    });
    const service = require('../server/agent-streams/service');

    // Media: the recordings are private (a private agent stream records private); signing is written down.
    const media = require('../server/media-client');
    const vods = new Map();
    const signed = [];
    media.getVod = async (id) => {
        const v = vods.get(Number(id));
        if (!v) throw new media.MediaApiError('VOD not found', 404, { error: 'VOD not found' });
        return { ...v };
    };
    media.signedMediaUrl = async (kind, id, ttl) => {
        signed.push([kind, Number(id), ttl]);
        const exp = Math.floor(Date.now() / 1000) + Number(ttl);
        return { url: `/v/${id}?exp=${exp}&sig=stub`, expires_at: new Date(exp * 1000).toISOString() };
    };
    media.listClips = async () => ({ clips: [] });
    let clipRow = null;
    media.getClip = async () => (clipRow ? { ...clipRow } : null);
    media.viewCounts = async () => ({});
    media.getObjectV2 = async () => { throw new Error('no object'); };
    media.updateVod = async () => ({});

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { signIn(req); next(); });
    app.use('/api/streams/agent', require('../server/agent-streams/routes'));
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const shareRouter = sharing.router({
        authenticate: async (req) => {
            const user = signIn(req);
            if (!user) return null;
            const subject = await require('../server/agent-streams/auth').viewerSubject(user);
            return subject ? { subject: { type: 'user', id: subject }, staff: false } : null;
        },
        describe: async () => ({}),
    });
    assert.ok(shareRouter, 'the pinned openvibe-sdk has sharing');
    app.use((req, res, next) => { sharing.watchShareWrite(req, res); shareRouter(req, res, next); });
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, { as = ANN, body, headers = {} } = {}) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: { 'Content-Type': 'application/json', 'x-test-user': String(as), ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let data; try { data = JSON.parse(text); } catch { data = text; }
        return { status: res.status, data };
    };
    const pageStatus = require('../server/web/page-status');
    const page = async (id, as) => { pageStatus.clearCache(); return await pageStatus.statusFor({ path: `/vod/${id}`, user: users[as] || null, headers: {} }); };

    const chan = await db.ensureChannel(ANN);
    let vodSeq = 770000 + (Date.now() % 10000) * 10;
    const recorded = async (visibility, { owner = ANN } = {}) => {
        const row = await service.create({ user: users[ANN], title: `A ${visibility} desk`, task: { source: 'codes', ref: `tsk_rs_${vodSeq}`, title: 'Fix the build' }, visibility });
        const session = await db.run(
            `INSERT INTO streams (user_id, channel_id, title, protocol, is_live, managed_stream_id, started_at, ended_at)
             VALUES (?, ?, ?, 'webrtc', 0, ?, now() - interval '1 hour', now()) RETURNING id`, [ANN, chan.id, row.title, row.managed_stream_id]);
        const vodId = ++vodSeq;
        vods.set(vodId, { id: vodId, user_id: owner, stream_id: Number(session.lastInsertRowid), title: row.title, visibility: 'private', is_public: 0, status: 'ready', duration_seconds: 600 });
        await db.run('UPDATE agent_streams SET vod_id = ? WHERE managed_stream_id = ?', [String(vodId), row.managed_stream_id]);
        return { row, vodId };
    };
    const shareWith = async (id, subjects) => {
        const put = await call('PUT', `/api/v1/agent-stream/${id}/share`, {
            body: { audience: 'people', members: subjects.map((s) => ({ subject: { type: 'user', id: s }, role: 'viewer' })) },
            headers: { 'sec-fetch-site': 'same-origin' },
        });
        assert.strictEqual(put.status, 200, `share PUT answered ${put.status} ${JSON.stringify(put.data)}`);
        await sharing._followed();
    };
    const ticket = async (id, as) => (await call('POST', `/api/streams/agent/${id}/view-ticket`, { as, body: {} })).status;
    const watch = async (vodId, as) => await call('GET', `/api/vods/${vodId}`, { as });
    const MISSING = { error: 'VOD not found' };

    try {
        quiet('agent streams: a private stream\'s recording opens to the people it is shared with');
        const desk = await recorded('private');
        const id = desk.row.public_id;
        await shareWith(id, [SID.bob]);

        await check('a person on the share watches the recording from a signed URL; its steps and page open too', async () => {
            const r = await watch(desk.vodId, BOB);
            assert.strictEqual(r.status, 200, JSON.stringify(r.data));
            assert.strictEqual(r.data.vod.id, desk.vodId);
            assert.match(r.data.vod.playback_url, new RegExp(`/v/${desk.vodId}\\?exp=\\d+&sig=stub$`));
            assert.strictEqual(r.data.vod.file_url, r.data.vod.playback_url);
            assert.deepStrictEqual(signed.at(-1), ['vod', desk.vodId, 900]);
            assert.strictEqual((await call('GET', `/api/vods/${desk.vodId}/agent-steps`, { as: BOB })).status, 200);
            assert.strictEqual(await page(desk.vodId, BOB), 200);
        });

        await check('a signed-in stranger and an anon get the missing-VOD answer, and no URL is signed for them', async () => {
            const before = signed.length;
            for (const as of [CAT, 0]) {
                const r = await watch(desk.vodId, as);
                assert.strictEqual(r.status, 404, `${as}: ${r.status}`);
                assert.deepStrictEqual(r.data, MISSING);
                assert.strictEqual((await call('GET', `/api/vods/${desk.vodId}/agent-steps`, { as })).status, 404);
                assert.strictEqual(await page(desk.vodId, as), 404);
            }
            assert.strictEqual(signed.length, before);
        });

        await check('the recording answers every person what the stream\'s view ticket answers', async () => {
            for (const [as, yes] of [[ANN, true], [BOB, true], [CAT, false], [0, false]]) {
                assert.strictEqual(await ticket(id, as), yes ? 200 : 403, `ticket for ${as}`);
                assert.strictEqual((await watch(desk.vodId, as)).status, yes ? 200 : 404, `recording for ${as}`);
            }
        });

        // Media signs a private recording's HLS playlist for MEDIA_HLS_PLAYLIST_TTL_S (6 h by default) and Live cannot
        // ask for less: a person on the share gets no URL that outlives the 15 minutes, so taking them off closes it.
        const longest = (data) => Math.max(0, ...[...JSON.stringify(data).matchAll(/exp=(\d+)/g)].map((m) => Number(m[1]) - Math.floor(Date.now() / 1000)));
        const sixHours = () => Math.floor(Date.now() / 1000) + 21600;

        await check('a recording with a 6-hour signed playlist: the person on the share gets only the 15-minute file', async () => {
            const hls = `https://media.test/o/med_rs/master.m3u8?exp=${sixHours()}&sig=six`;
            vods.set(desk.vodId, { ...vods.get(desk.vodId), hls_url: hls, hls_expires_at: new Date(Date.now() + 21600e3).toISOString() });
            try {
                const r = await watch(desk.vodId, BOB);
                assert.strictEqual(r.status, 200, JSON.stringify(r.data));
                assert.ok(!r.data.vod.hls_url && !r.data.vod.hls_expires_at, `hls handed over: ${r.data.vod.hls_url}`);
                assert.match(r.data.vod.playback_url, new RegExp(`/v/${desk.vodId}\\?exp=\\d+&sig=stub$`));
                assert.ok(longest(r.data) <= 900, `a URL lives ${longest(r.data)} s`);
                const own = await watch(desk.vodId, ANN);
                assert.strictEqual(own.data.vod.hls_url, hls, 'the owner keeps the playlist');
            } finally {
                const v = vods.get(desk.vodId); delete v.hls_url; delete v.hls_expires_at;
            }
        });

        await check('a recording in parts joined by a 6-hour playlist: the person on the share gets the part, not the playlist', async () => {
            const first = await recorded('private');
            await shareWith(first.row.public_id, [SID.bob]);
            const second = first.vodId + 5000;
            vods.set(second, { ...vods.get(first.vodId), id: second, duration_seconds: 300 });
            const hls = `https://media.test/o/rec_rs/master.m3u8?exp=${sixHours()}&sig=six`;
            vods.get(first.vodId).recording = { id: 'rec_rs', vod_id: first.vodId, hls_url: hls, hls_expires_at: new Date(Date.now() + 21600e3).toISOString(),
                duration_ms: 900000, parts: [{ vod_id: first.vodId, start_ms: 0, duration_ms: 600000 }, { vod_id: second, start_ms: 600000, duration_ms: 300000 }] };
            const own = await watch(first.vodId, ANN);
            assert.strictEqual(own.data.vod.hls_url, hls, 'the owner plays the joined recording');
            assert.strictEqual(own.data.vod.duration_seconds, 900);
            const r = await watch(first.vodId, BOB);
            assert.strictEqual(r.status, 200, JSON.stringify(r.data));
            assert.ok(!r.data.vod.hls_url && !r.data.vod.hls_expires_at, `hls handed over: ${r.data.vod.hls_url}`);
            assert.ok(longest(r.data) <= 900, `a URL lives ${longest(r.data)} s`);
            assert.strictEqual(r.data.vod.recording.joined, false, 'the parts are played one by one');
            assert.strictEqual(r.data.vod.duration_seconds, 600, 'the part\'s own length');
            assert.strictEqual(r.data.vod.recording.parts.length, 2);
        });

        await check('the owner\'s own read is unchanged: not signed by Live, the plain file', async () => {
            const before = signed.length;
            const r = await watch(desk.vodId, ANN);
            assert.strictEqual(r.status, 200);
            assert.ok(!/sig=stub/.test(r.data.vod.playback_url), r.data.vod.playback_url);
            assert.strictEqual(signed.length, before);
        });

        await check('the download link stays with the owner', async () => {
            assert.strictEqual((await call('GET', `/api/vods/${desk.vodId}/download-url`, { as: BOB })).status, 404);
        });

        await check('the share taken back closes the recording at once', async () => {
            await shareWith(id, [SID.cat]);
            assert.strictEqual((await watch(desk.vodId, BOB)).status, 404);
            assert.strictEqual(await page(desk.vodId, BOB), 404);
            assert.strictEqual((await watch(desk.vodId, CAT)).status, 200);
        });

        await check('a share taken back while the page was being read answers the missing VOD, no signed URL', async () => {
            const before = signed.length;
            // The owner takes Cat off the share after the first check, while the page's clips are read.
            const list = media.listClips;
            let took = false;
            media.listClips = async (...args) => { if (!took) { took = true; await shareWith(id, [SID.bob]); } return await list(...args); };
            try {
                const r = await watch(desk.vodId, CAT);
                assert.ok(took, 'the share was changed mid-read');
                assert.strictEqual(r.status, 404, JSON.stringify(r.data));
                assert.deepStrictEqual(r.data, MISSING);
                assert.strictEqual(signed.length, before);
            } finally { media.listClips = list; }
        });

        await check('a failed share read opens nothing', async () => {
            const canView = sharing.canView;
            sharing.canView = async () => { throw new Error('sharing store down'); };
            try {
                assert.strictEqual((await watch(desk.vodId, BOB)).status, 404);
                assert.strictEqual(await page(desk.vodId, BOB), 404);
            } finally { sharing.canView = canView; }
            const realGet = db.get;
            db.get = async (sql, ...rest) => { if (/FROM streams WHERE id = \?/.test(sql)) throw new Error('db down'); return await realGet(sql, ...rest); };
            try { assert.strictEqual(await service.maySeeRecording(vods.get(desk.vodId), users[BOB]), false); }
            finally { db.get = realGet; }
        });

        await check('the stream made public or unlisted: its private recording is its owner\'s again', async () => {
            const pub = await recorded('private');
            await shareWith(pub.row.public_id, [SID.bob]);
            assert.strictEqual((await watch(pub.vodId, BOB)).status, 200);
            await db.run("UPDATE agent_streams SET visibility = 'public' WHERE managed_stream_id = ?", [pub.row.managed_stream_id]);
            assert.strictEqual((await watch(pub.vodId, BOB)).status, 404, 'public stream, private recording');
            await db.run("UPDATE agent_streams SET visibility = 'unlisted' WHERE managed_stream_id = ?", [pub.row.managed_stream_id]);
            assert.strictEqual((await watch(pub.vodId, BOB)).status, 404, 'unlisted stream');
        });

        await check('a recording on the slot that is not the stream owner\'s, and a clip, open nothing', async () => {
            const other = await recorded('private', { owner: CAT });
            await shareWith(other.row.public_id, [SID.bob]);
            assert.strictEqual(await ticket(other.row.public_id, BOB), 200, 'Bob may watch the stream');
            assert.strictEqual((await watch(other.vodId, BOB)).status, 404);
            const access = require('../server/media-proxy/access');
            clipRow = { id: desk.vodId, user_id: ANN, stream_id: vods.get(desk.vodId).stream_id, visibility: 'private' };
            await shareWith(id, [SID.bob]);
            assert.strictEqual(await access.canView(users[BOB], clipRow), false, 'canView (clips) is unchanged');
            pageStatus.clearCache();
            assert.strictEqual(await pageStatus.statusFor({ path: `/clip/${desk.vodId}`, user: users[BOB], headers: {} }), 404);
        });
    } finally {
        server.close();
        ended = true;
        quiet(failures ? `\n${failures} failed` : '\nall passed');
        process.exit(failures ? 1 : 0);
    }
})().catch((e) => { quiet(e); ended = true; process.exit(1); });
