'use strict';
/**
 * The authority detail read (GET /api/vods/:id?fresh=1 and /api/clips/:id?fresh=1): other
 * services gate serve-time decisions on it, so it must (a) bypass media-client's shared-read
 * cache -- any header opts out -- by passing a header-carrying read, and (b) record no view.
 * The visibility rule is unchanged: fresh only changes freshness and counting.
 *
 *   node test/vod-detail-fresh-read.test.js
 */
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const vodBacking = { id: 300, app_id: 'live', user_id: 3, stream_id: null, title: 'Authority VOD', visibility: 'public', is_public: 1, status: 'ready', duration_seconds: 60, created_at: '2026-10-26T11:00:00.000Z' };
const clipBacking = { id: 400, app_id: 'live', user_id: 3, channel_user_id: 3, stream_id: null, vod_id: 300, title: 'Authority clip', visibility: 'public', is_public: 1, status: 'ready', start_time: 3, end_time: 15, duration_seconds: 12, created_at: '2026-10-26T11:00:00.000Z' };
const seenOpts = { vod: [], clip: [] };

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)`)
        .run(3, 'alice', 'alice', 'a'.repeat(32));

    const media = require('../server/media-client');
    const notFound = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    let vodDown = false;
    let slowPart = false;
    let freshRevMismatch = false;
    let freshDurMismatch = false;
    let freshPlanMismatch = false;
    media.getVod = async (id, opts) => { seenOpts.vod.push(opts); if (vodDown) throw new Error('Media is down'); if (Number(id) === 301) { if (slowPart && opts && opts.headers && opts.headers['x-ov-fresh-read'] === '1') await new Promise((resolve, reject) => { const t = setTimeout(resolve, 3000); if (opts.signal) opts.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true }); }); return { id: 301, content_revision: 'b'.repeat(64) }; } if (Number(id) !== 300) throw notFound('VOD'); if (freshRevMismatch && opts && opts.headers && opts.headers['x-ov-fresh-read'] === '1') return { ...vodBacking, content_revision: 'c'.repeat(64) }; if (freshDurMismatch && opts && opts.headers && opts.headers['x-ov-fresh-read'] === '1') return { ...vodBacking, duration_seconds: 61 }; if (freshPlanMismatch && opts && opts.headers && opts.headers['x-ov-fresh-read'] === '1') return { ...vodBacking, recording: { ...vodBacking.recording, parts: vodBacking.recording.parts.map((p) => p.vod_id === 301 ? { ...p, stream_offset_ms: 61000 } : p) } }; return { ...vodBacking }; };
    media.getClip = async (id, opts) => { seenOpts.clip.push(opts); if (Number(id) !== 400) throw notFound('Clip'); return { ...clipBacking }; };
    media.listClips = async () => ({ clips: [] });
    media.viewCounts = async () => ({});

    // Comment-count resolution is observable: threadFor can CREATE a Community thread on a
    // miss, so an authority read must never reach it (00:45).
    let commentCalls = 0;
    const commentsPath = require.resolve('../server/media-proxy/comments');
    require.cache[commentsPath] = { id: commentsPath, filename: commentsPath, loaded: true, exports: { commentCount: async () => { commentCalls++; return 7; } } };

    const express = require('express');
    const app = express();
    app.use('/api/vods', require('../server/media-proxy/vods'));
    app.use('/api/clips', require('../server/media-proxy/clips'));
    app.use('/api/rundown', require('../server/rundown/routes'));
    const server = http.createServer(app).listen(0);
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    const get = (path, ip) => new Promise((resolve, reject) => {
        http.get({ port: server.address().port, path, headers: { 'cf-connecting-ip': ip, 'x-forwarded-for': ip } }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
    });
    const views = async (kind, id) => Number((await db.get('SELECT COUNT(*) AS n FROM content_views WHERE content_type = ? AND content_id = ?', [kind, id])).n);

    // A normal detail read records a view for its address, with the plain shared read.
    let r = await get('/api/vods/300', '203.0.113.1');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(await views('vod', 300), 1, 'the normal read recorded one view');
    assert.strictEqual(commentCalls, 1, 'the normal read resolves the comment count');
    assert.ok(!seenOpts.vod.at(-1) || !seenOpts.vod.at(-1).headers, 'the normal read carries no bypass header');

    // Revoked: the authority read sees the revocation at once, and records nothing.
    vodBacking.visibility = 'private'; vodBacking.is_public = 0;
    r = await get('/api/vods/300?fresh=1', '203.0.113.2');
    assert.strictEqual(r.status, 404, 'fresh read after revocation: the missing-VOD answer');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh 404 is never stored by any cache');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh 404 carries the freshness proof header');
    assert.strictEqual(await views('vod', 300), 1, 'the authority read recorded no view');
    assert.strictEqual(commentCalls, 1, 'the authority read resolved no comment count (no thread-creation path)');
    assert.deepStrictEqual(seenOpts.vod.at(-1) && seenOpts.vod.at(-1).headers, { 'x-ov-fresh-read': '1' }, 'the authority read opts out of the shared Media read');

    // Public again: the authority read serves, still counting nothing from its new address.
    vodBacking.visibility = 'public'; vodBacking.is_public = 1;
    r = await get('/api/vods/300?fresh=1', '203.0.113.3');
    assert.strictEqual(r.status, 200, 'fresh read serves the public recording');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh 200 is never stored by any cache');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh 200 carries the freshness proof header');
    assert.strictEqual(await views('vod', 300), 1, 'still no authority-read view row');

    // Clips likewise.
    r = await get('/api/clips/400', '203.0.113.4');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(await views('clip', 400), 1, 'the normal clip read recorded one view');
    assert.strictEqual(commentCalls, 2, 'the normal clip read resolves the comment count');
    clipBacking.visibility = 'private'; clipBacking.is_public = 0;
    r = await get('/api/clips/400?fresh=1', '203.0.113.5');
    assert.strictEqual(r.status, 404, 'fresh clip read after revocation: 404');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh clip 404 is never stored either');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh clip 404 carries the proof header too');
    assert.strictEqual(await views('clip', 400), 1, 'the clip authority read recorded no view');
    assert.strictEqual(commentCalls, 2, 'the clip authority read resolved no comment count');
    assert.deepStrictEqual(seenOpts.clip.at(-1) && seenOpts.clip.at(-1).headers, { 'x-ov-fresh-read': '1' });

    // The chapter producers carry the same proof (06:06): MediaHub's sweep gates its
    // fresh memories / agent-steps / Rundown reads on x-ov-fresh-read, so each route
    // must actually send it -- on the 200 and on the gated 404 alike.
    r = await get('/api/vods/300/memories', '203.0.113.6');
    assert.strictEqual(r.status, 200, 'the normal memories read serves');
    assert.ok(!r.headers['x-ov-fresh-read'], 'the normal memories read carries no proof');
    r = await get('/api/vods/300/memories?fresh=1', '203.0.113.7');
    assert.strictEqual(r.status, 200, 'the fresh memories read serves');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh memories read is never stored');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh memories read carries the proof');
    assert.deepStrictEqual(seenOpts.vod.at(-1) && seenOpts.vod.at(-1).headers, { 'x-ov-fresh-read': '1' }, 'the fresh memories read bypasses the shared Media read');
    assert.strictEqual(await views('vod', 300), 1, 'the fresh memories read records no view');
    r = await get('/api/vods/300/agent-steps?fresh=1', '203.0.113.8');
    assert.strictEqual(r.status, 404, 'no agent steps for this recording');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh agent-steps 404 is never stored');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh agent-steps 404 carries the proof');
    assert.deepStrictEqual(seenOpts.vod.at(-1) && seenOpts.vod.at(-1).headers, { 'x-ov-fresh-read': '1' }, 'the fresh agent-steps read bypasses the shared Media read');
    r = await get('/api/rundown/e/424242', '203.0.113.9');
    assert.strictEqual(r.status, 404, 'no such episode');
    assert.ok(!r.headers['x-ov-fresh-read'], 'the normal Rundown read carries no proof');
    r = await get('/api/rundown/e/424242?fresh=1', '203.0.113.10');
    assert.strictEqual(r.status, 404, 'no such episode, fresh');
    assert.ok(!r.headers['x-ov-fresh-read'], 'no episode, no authority answer: the fresh Rundown 404 claims no proof (06:13)');
    // Revocation after warming the 60 s recording cache (06:13): the normal read still
    // serves the warmed answer, the fresh read bypasses the cache and sees private.
    const epStream = Number((await db.createStream({ user_id: 3, title: 'Fresh episode', category: 'Science', protocol: 'rtmp' })).lastInsertRowid);
    await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, logline, vod_id, minutes, aired_at) VALUES (?, ?, 'Fresh episode', 'x', 300, 5, '2026-10-26 11:00:00')", [epStream, 3]);
    r = await get(`/api/rundown/e/${epStream}`, '203.0.113.11');
    assert.strictEqual(r.status, 200, 'the episode serves and warms the recording cache');
    assert.ok(!r.headers['x-ov-fresh-read'], 'the normal episode read carries no proof');
    vodBacking.visibility = 'private'; vodBacking.is_public = 0;
    r = await get(`/api/rundown/e/${epStream}`, '203.0.113.12');
    assert.strictEqual(r.status, 200, 'the warmed normal read still serves from the 60 s cache');
    r = await get(`/api/rundown/e/${epStream}?fresh=1`, '203.0.113.13');
    assert.strictEqual(r.status, 404, 'the fresh read bypasses the cache and sees the revocation');
    assert.ok(!r.headers['x-ov-fresh-read'], 'a gated fresh 404 claims no proof');
    vodBacking.visibility = 'public'; vodBacking.is_public = 1;
    r = await get(`/api/rundown/e/${epStream}?fresh=1`, '203.0.113.14');
    assert.strictEqual(r.status, 200, 'the fresh read serves the public episode again');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh episode 200 is never stored');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh episode 200 carries the proof');
    assert.strictEqual(JSON.parse(r.body).episode.audience, 'public', 'the fresh decision and the proof come from the same read (06:26)');
    assert.deepStrictEqual(seenOpts.vod.at(-1) && seenOpts.vod.at(-1).headers, { 'x-ov-fresh-read': '1' }, 'the fresh episode read bypasses the shared Media read');
    vodDown = true;
    r = await get(`/api/rundown/e/${epStream}?fresh=1`, '203.0.113.15');
    assert.strictEqual(r.status, 200, 'the episode still serves from the last noted visibility while Media is down');
    assert.ok(!r.headers['x-ov-fresh-read'], 'authority unavailable: the proof is omitted, never claimed (06:13)');
    vodDown = false;
    // Canonical link audience (06:29): Media's share.v1 'link' is Link, never Public --
    // and an unrecognized audience value earns no freshness proof at all.
    vodBacking.audience = 'link'; vodBacking.visibility = 'unlisted'; vodBacking.is_public = 0;
    r = await get(`/api/rundown/e/${epStream}?fresh=1`, '203.0.113.16');
    assert.strictEqual(r.status, 200, 'a link recording episode serves fresh');
    assert.strictEqual(JSON.parse(r.body).episode.audience, 'link', 'the canonical link audience stays link, not public');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the recognized link answer carries the proof');
    vodBacking.audience = 'weird';
    r = await get(`/api/rundown/e/${epStream}?fresh=1`, '203.0.113.17');
    assert.strictEqual(r.status, 200, 'the episode serves from the last heard audience');
    assert.strictEqual(JSON.parse(r.body).episode.audience, 'link', 'the unrecognized value does not overwrite the last heard audience');
    assert.ok(!r.headers['x-ov-fresh-read'], 'an unrecognized audience emits no freshness proof');
    delete vodBacking.audience; vodBacking.visibility = 'public'; vodBacking.is_public = 1;
    // The episode's own audience rule applies to the fresh snapshot (06:36):
    // ownAudience is a string, and own Private must win over a public recording.
    await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, '{}'::jsonb, 'private')", [String(epStream)]);
    r = await get(`/api/rundown/e/${epStream}?fresh=1`, '203.0.113.18');
    assert.strictEqual(r.status, 404, 'own Private wins over the fresh public recording for a guest');
    await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(epStream)]);
    r = await get(`/api/rundown/e/${epStream}?fresh=1`, '203.0.113.19');
    assert.strictEqual(r.status, 200, 'without the own share row the fresh public episode serves again');
    // Failed local lookup (06:42): with the noted-visibility table gone, the normal
    // read fails closed to private for a guest instead of widening to public.
    await db.run('ALTER TABLE rundown_visibility RENAME TO rundown_visibility_bak');
    try {
        r = await get(`/api/rundown/e/${epStream}`, '203.0.113.20');
        assert.ok(r.status !== 200 && !r.headers['x-ov-fresh-read'], `a failed local visibility lookup never certifies public (got ${r.status})`);
    } finally {
        await db.run('ALTER TABLE rundown_visibility_bak RENAME TO rundown_visibility');
    }
    r = await get(`/api/rundown/e/${epStream}`, '203.0.113.21');
    assert.strictEqual(r.status, 200, 'the episode serves again once the lookup works');

    // Caption-source stamp (13:41): short-circuit, fresh authority, deadline.
    const readsBefore = seenOpts.vod.length;
    r = await get('/api/vods/300', '203.0.113.30');
    assert.strictEqual(r.status, 200);
    assert.ok(!('source_revision' in JSON.parse(r.body).vod), 'no primary revision on the presented read: no stamp');
    assert.strictEqual(seenOpts.vod.length, readsBefore + 1, 'no fresh stamp reads are spent without primary proof');
    vodBacking.content_revision = 'a'.repeat(64);
    // Media's detail never carries stream_started_at: the presented vod gains it
    // from Live's stream row, exactly as production overlays it (13:50/14:00).
    vodBacking.stream_id = 910;
    await db.run("INSERT INTO streams (id, user_id, title, started_at, ended_at) OVERRIDING SYSTEM VALUE VALUES (910, 3, 'stamp stream', '2026-10-26 11:00:00', '2026-10-26 11:01:00')");
    r = await get('/api/vods/300', '203.0.113.31');
    assert.match(JSON.parse(r.body).vod.source_revision || '', /^[0-9a-f]{64}$/, 'a complete bare VOD stamps from the fresh authority read');
    assert.deepStrictEqual(seenOpts.vod.at(-1) && seenOpts.vod.at(-1).headers, { 'x-ov-fresh-read': '1' }, 'the stamp read the primary fresh, never the cached copy');
    // A changed snapshot (fresh primary revision moved since the presented read) withholds.
    freshRevMismatch = true;
    r = await get('/api/vods/300', '203.0.113.33');
    assert.strictEqual(r.status, 200);
    assert.ok(!('source_revision' in JSON.parse(r.body).vod), 'a snapshot that changed mid-read stamps nothing');
    freshRevMismatch = false;
    freshDurMismatch = true;
    r = await get('/api/vods/300', '203.0.113.34');
    assert.strictEqual(r.status, 200);
    assert.ok(!('source_revision' in JSON.parse(r.body).vod), 'a duration that moved since the presented read stamps nothing');
    freshDurMismatch = false;
    // Media's actual joined shape: millisecond fields (Live presents seconds).
    vodBacking.recording = { id: 'med_REC300', vod_id: 300, joined: true, duration_ms: 120000, parts: [
        { vod_id: 300, start_ms: 0, duration_ms: 60000, stream_offset_ms: 0, gap_before_ms: 0 },
        { vod_id: 301, start_ms: 60000, duration_ms: 60000, stream_offset_ms: 60000, gap_before_ms: 0 },
    ] };
    r = await get('/api/vods/300', '203.0.113.35');
    assert.strictEqual(r.status, 200);
    assert.match(JSON.parse(r.body).vod.source_revision || '', /^[0-9a-f]{64}$/, 'a healthy joined recording stamps (normalized plans agree)');
    freshPlanMismatch = true;
    r = await get('/api/vods/300', '203.0.113.36');
    assert.strictEqual(r.status, 200);
    assert.ok(!('source_revision' in JSON.parse(r.body).vod), 'a mid-read recording-plan change (offset moved in the fresh read) withholds');
    freshPlanMismatch = false;
    slowPart = true;
    const t0 = Date.now();
    r = await get('/api/vods/300', '203.0.113.32');
    const elapsed = Date.now() - t0;
    assert.strictEqual(r.status, 200, 'a slow part read never breaks the detail');
    assert.ok(elapsed < 2900, `the stamp deadline bounds the wait (took ${elapsed}ms)`);
    assert.ok(!('source_revision' in JSON.parse(r.body).vod), 'the timed-out stamp is omitted, not half-proven');
    slowPart = false;
    delete vodBacking.recording;

    server.close();
    console.log('vod-detail-fresh-read: authority reads bypass the shared cache, record no view, visibility unchanged');
})().catch((e) => { console.error(e); process.exit(1); });
