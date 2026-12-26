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
    let emptyBacking = null;
    let slowPart = false;
    let sketchFresh = null;
    let onPartRead = null;
    let partReadAborted = false;
    media.getVod = async (id, opts) => {
        seenOpts.vod.push(opts);
        if (vodDown) throw new Error('Media is down');
        if (Number(id) === 302 && emptyBacking) return { ...emptyBacking };
        if (Number(id) === 301) {
            if (onPartRead) await onPartRead();
            if (slowPart && opts?.signal) await new Promise((resolve, reject) => {
                const timer = setTimeout(resolve, 3000);
                opts.signal.addEventListener('abort', () => {
                    partReadAborted = true;
                    clearTimeout(timer);
                    reject(new Error('aborted'));
                }, { once: true });
            });
            return { id: 301, stream_id: 910, duration_seconds: 60, content_revision: 'b'.repeat(64) };
        }
        if (Number(id) !== 300) throw notFound('VOD');
        const payload = structuredClone(vodBacking);
        return sketchFresh && opts?.signal ? sketchFresh(payload) : payload;
    };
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
    assert.strictEqual(r.status, 200, 'a visible recording without agent steps is not missing');
    assert.deepStrictEqual(JSON.parse(r.body), { task: null, stream_id: null, steps: [] });
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'the fresh empty agent-steps read is never stored');
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1', 'the fresh empty agent-steps read carries the proof');
    assert.deepStrictEqual(seenOpts.vod.at(-1) && seenOpts.vod.at(-1).headers, { 'x-ov-fresh-read': '1' }, 'the fresh agent-steps read bypasses the shared Media read');
    r = await get('/api/vods/300/agent-steps', '203.0.113.8');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(JSON.parse(r.body), { task: null, stream_id: null, steps: [] });
    assert.ok(!r.headers['x-ov-fresh-read']);
    const missingSteps = await get('/api/vods/999999/agent-steps?fresh=1', '203.0.113.8');
    assert.strictEqual(missingSteps.status, 404);
    vodBacking.visibility = 'private'; vodBacking.is_public = 0;
    const privateSteps = await get('/api/vods/300/agent-steps?fresh=1', '203.0.113.8');
    assert.strictEqual(privateSteps.status, 404);
    assert.strictEqual(privateSteps.body, missingSteps.body, 'private and missing VODs are indistinguishable');
    vodBacking.visibility = 'public'; vodBacking.is_public = 1;

    r = await get('/api/rundown/e/424242', '203.0.113.9');
    assert.strictEqual(r.status, 404, 'no such episode');
    assert.ok(!r.headers['x-ov-fresh-read'], 'the normal Rundown read carries no proof');
    r = await get('/api/rundown/e/424242?fresh=1', '203.0.113.10');
    assert.strictEqual(r.status, 404, 'no such episode, fresh');
    assert.ok(!r.headers['x-ov-fresh-read'], 'no episode, no authority answer: the fresh Rundown 404 claims no proof (06:13)');
    const missingEpisode = r.body;
    // A source recording with no written episode has an empty answer, but a
    // private recording or a failed authority read must never certify absence.
    const emptyStream = Number((await db.createStream({ user_id: 3, title: 'Unwritten stream', category: 'Science', protocol: 'rtmp' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [emptyStream]);
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 60, 302)", [emptyStream]);
    emptyBacking = { ...vodBacking, id: 302, stream_id: emptyStream };
    r = await get(`/api/rundown/e/${emptyStream}`, '203.0.113.10');
    assert.strictEqual(r.status, 200);
    const emptyEpisode = JSON.parse(r.body);
    assert.deepStrictEqual([emptyEpisode.mine, emptyEpisode.episode, emptyEpisode.segments, emptyEpisode.more], [false, null, [], []]);
    assert.strictEqual(emptyEpisode.stream.id, emptyStream);
    assert.strictEqual(emptyEpisode.stream.user.username, 'alice', 'the browser can still render the stream shell');
    assert.ok(!r.headers['x-ov-fresh-read']);
    r = await get(`/api/rundown/e/${emptyStream}?fresh=1`, '203.0.113.10');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(JSON.parse(r.body), emptyEpisode);
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1');
    assert.strictEqual(r.headers['cache-control'], 'no-store');
    emptyBacking.visibility = 'private'; emptyBacking.is_public = 0;
    for (const suffix of ['', '?fresh=1']) {
        r = await get(`/api/rundown/e/${emptyStream}${suffix}`, '203.0.113.10');
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.body, missingEpisode, 'private and missing streams have identical bodies');
        assert.ok(!r.headers['x-ov-fresh-read']);
    }
    emptyBacking.visibility = 'public'; emptyBacking.is_public = 1;
    vodDown = true;
    r = await get(`/api/rundown/e/${emptyStream}?fresh=1`, '203.0.113.10');
    assert.strictEqual(r.status, 404, 'unavailable cannot prove an empty episode');
    assert.ok(!r.headers['x-ov-fresh-read']);
    vodDown = false;
    emptyBacking.stream_id = emptyStream + 10000;
    r = await get(`/api/rundown/e/${emptyStream}?fresh=1`, '203.0.113.10');
    assert.strictEqual(r.status, 404, 'another source cannot prove absence for this stream');
    assert.ok(!r.headers['x-ov-fresh-read']);
    emptyBacking.stream_id = emptyStream;
    await db.run('INSERT INTO arena_opt_outs (user_id) VALUES (?)', [3]);
    r = await get(`/api/rundown/e/${emptyStream}?fresh=1`, '203.0.113.10');
    assert.strictEqual(r.status, 404, 'opted out is not unwritten');
    assert.strictEqual(r.body, missingEpisode);
    await db.run('DELETE FROM arena_opt_outs WHERE user_id = ?', [3]);
    await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, status, aired_at) VALUES (?, 3, 'Hidden write-up', 'hidden', '2026-10-26 11:00:00')", [emptyStream]);
    r = await get(`/api/rundown/e/${emptyStream}?fresh=1`, '203.0.113.10');
    assert.strictEqual(r.status, 404, 'hidden is not unwritten');
    assert.strictEqual(r.body, missingEpisode);
    assert.ok(!r.headers['x-ov-fresh-read']);
    // A stream on air with no recording yet and nothing written up (what test/n-1 replays as /api/rundown/e/1):
    // the ordinary read answers the stream shell the N-1 client draws ("… is live"); with no recording to ask,
    // nothing proves it, so the fresh authority read still answers the missing page.
    const onAir = Number((await db.createStream({ user_id: 3, title: 'On air, unwritten', category: 'Science', protocol: 'rtmp' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [onAir]);
    r = await get(`/api/rundown/e/${onAir}`, '203.0.113.10');
    assert.strictEqual(r.status, 200, 'a live stream without a write-up is not missing');
    const onAirEpisode = JSON.parse(r.body);
    assert.deepStrictEqual([onAirEpisode.episode, onAirEpisode.segments, onAirEpisode.more], [null, [], []]);
    assert.deepStrictEqual([onAirEpisode.stream.id, onAirEpisode.stream.is_live, onAirEpisode.stream.user.username], [onAir, true, 'alice'], 'the N-1 client reads stream.is_live and stream.user');
    assert.ok(!r.headers['x-ov-fresh-read']);
    r = await get(`/api/rundown/e/${onAir}?fresh=1`, '203.0.113.10');
    assert.strictEqual(r.status, 404, 'no recording, no proof of an empty episode');
    assert.strictEqual(r.body, missingEpisode);
    assert.ok(!r.headers['x-ov-fresh-read']);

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
    // DDL fault injection uses the owner helper, not the real PG runtime role.
    await globalThis.__ovLiveDdl('ALTER TABLE rundown_visibility RENAME TO rundown_visibility_bak');
    try {
        r = await get(`/api/rundown/e/${epStream}`, '203.0.113.20');
        assert.ok(r.status !== 200 && !r.headers['x-ov-fresh-read'], `a failed local visibility lookup never certifies public (got ${r.status})`);
    } finally {
        await globalThis.__ovLiveDdl('ALTER TABLE rundown_visibility_bak RENAME TO rundown_visibility');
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
    sketchFresh = (v) => ({ ...v, content_revision: 'c'.repeat(64) });
    r = await get('/api/vods/300', '203.0.113.33');
    assert.strictEqual(r.status, 200);
    assert.ok(!('source_revision' in JSON.parse(r.body).vod), 'a snapshot that changed mid-read stamps nothing');
    sketchFresh = (v) => ({ ...v, duration_seconds: 61 });
    r = await get('/api/vods/300', '203.0.113.34');
    assert.strictEqual(r.status, 200);
    assert.ok(!('source_revision' in JSON.parse(r.body).vod), 'a duration that moved since the presented read stamps nothing');
    sketchFresh = null;
    // Real Media shape: geometry in ms, readiness through the master URL, and
    // absent raw offsets for older parts. Live resolves those from stream_history.
    const joined = { id: 'med_REC300', vod_id: 300, duration_ms: 120000,
        hls_url: 'https://openvibe.media/o/med_REC300/master.m3u8?signature=initial',
        parts: [
            { vod_id: 300, start_ms: 0, duration_ms: 60000, stream_offset_ms: 0, gap_before_ms: 0 },
            { vod_id: 301, start_ms: 60000, duration_ms: 60000, gap_before_ms: 0 },
        ] };
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (910, 'part', 60, 120, 301)");
    async function stamp(suffix) {
        const response = await get('/api/vods/300', '203.0.113.' + suffix);
        assert.strictEqual(response.status, 200, 'stamp refusal must not make the VOD unavailable');
        return JSON.parse(response.body).vod;
    }
    sketchFresh = (v) => ({ ...v, recording: joined });
    assert.strictEqual((await stamp(35)).source_revision, undefined,
        'joining a standalone response before the fresh proof withholds that now-bare presentation');
    sketchFresh = null;
    vodBacking.recording = structuredClone(joined);
    const original = await stamp(36);
    assert.strictEqual(original.recording.joined, true, 'the fixture presents the actual ready HLS master');
    assert.strictEqual(original.part_duration_seconds, 60, 'fresh Media reports the physical primary duration');
    assert.strictEqual(original.duration_seconds, 120, 'Live projects the full joined duration');
    assert.strictEqual(original.recording.parts[1].stream_offset_sec, 60, 'Live history fills the omitted Media offset');
    assert.match(original.source_revision || '', /^[0-9a-f]{64}$/, 'complete joined source using the history fallback stamps');
    sketchFresh = (v) => ({ ...v, recording: { ...v.recording, hls_url: v.recording.hls_url.replace('initial', 'new-url-token') } });
    assert.strictEqual((await stamp(37)).source_revision, original.source_revision,
        'an equivalent ready master with a regenerated signature keeps its stamp');
    sketchFresh = (v) => ({ ...v, recording: { ...v.recording, hls_url: null } });
    assert.strictEqual((await stamp(38)).source_revision, undefined, 'losing the master changes the primary playback mode');
    sketchFresh = (v) => ({ ...v, recording: { ...v.recording, vod_id: 301 } });
    assert.strictEqual((await stamp(39)).source_revision, undefined, 'changing the primary changes what this VOD plays');
    sketchFresh = (v) => ({ ...v, recording: null });
    assert.strictEqual((await stamp(40)).source_revision, undefined, 'detaching a joined response withholds its prior presentation');
    sketchFresh = null;
    onPartRead = async () => {
        vodBacking.recording.parts[1].stream_offset_ms = 61000;
    };
    assert.strictEqual((await stamp(41)).source_revision, undefined,
        'a changed Media map during the part read is caught by the closing primary read');
    onPartRead = null;
    delete vodBacking.recording.parts[1].stream_offset_ms;
    onPartRead = async () => {
        await db.run("UPDATE stream_history SET at_sec = 61 WHERE stream_id = 910 AND kind = 'part' AND vod_id = 301");
    };
    assert.strictEqual((await stamp(42)).source_revision, undefined,
        'a changed Live history fallback during the part read also invalidates the proof');
    onPartRead = null;
    const after = await stamp(43);
    assert.match(after.source_revision || '', /^[0-9a-f]{64}$/, 'a later stable read stamps the real current plan');
    assert.notStrictEqual(after.source_revision, original.source_revision, 'the retime produces another revision');
    const viewsBeforeFreshStamp = await views('vod', 300);
    r = await get('/api/vods/300?fresh=1', '203.0.113.44');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(JSON.parse(r.body).vod.source_revision, after.source_revision);
    assert.strictEqual(r.headers['x-ov-fresh-read'], '1');
    assert.strictEqual(r.headers['cache-control'], 'no-store');
    assert.strictEqual(await views('vod', 300), viewsBeforeFreshStamp, 'fresh proof still records no views');

    slowPart = true;
    const t0 = Date.now();
    assert.strictEqual((await stamp(45)).source_revision, undefined, 'a timed-out stamp is not half-proven');
    const elapsed = Date.now() - t0;
    assert.ok(partReadAborted && elapsed < 2900, `the stamp cancels the slow part (took ${elapsed}ms)`);
    slowPart = false;
    delete vodBacking.recording;

    server.close();
    console.log('vod-detail-fresh-read: authority reads bypass the shared cache, record no view, visibility unchanged');
})().catch((e) => { console.error(e); process.exit(1); });
