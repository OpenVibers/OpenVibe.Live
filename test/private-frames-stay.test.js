/**
 * Pictures of private recordings never go to an outside AI provider (OpenVibe.Shared#1154, server/ai/frame-visibility.js).
 * Before any frame leaves for a vision run (the overview pass and the backfill's timeline anchors, the live capture),
 * Live asks Media what the item is now: private, link-only or unreadable sends no frame; one made private while the
 * pass runs keeps the frames not sent yet. Also: a day's AI use that cannot be read is not "within budget"
 * (server/ai/llm.js), and the admin gets the day's cap beside today's use.
 *
 * Real ffmpeg on a 4-second video, the real frame pipeline; Media and OpenVibe.AI are stubbed at their edges.
 * Without ffmpeg it is skipped, unless OV_REQUIRE_FFMPEG=1: CI's ffmpeg step runs it that way, so it never skips there.
 *
 *   node test/private-frames-stay.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const http = require('http');

// It needs a real ffmpeg. npm test's runner has none, so there it is listed as skipped; ci.yml's extra step installs
// ffmpeg and runs it again with OV_REQUIRE_FFMPEG=1, where no ffmpeg is a failure, not a skip (12-24: CI had no ffmpeg
// and this file failed main and every pull request on spawnSync ENOENT).
if (spawnSync('ffmpeg', ['-version']).status !== 0) {
    if (process.env.OV_REQUIRE_FFMPEG === '1') { console.error('private-frames-stay: required ffmpeg is not installed'); process.exit(1); }
    console.log('private-frames-stay: skipped (no ffmpeg)');
    process.exit(0);
}

process.env.NODE_ENV = 'test';
delete process.env.LIVE_MEDIA_ANALYSIS;   // the local pass, which takes the frames itself
delete process.env.AI_SERVICE;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
    if (process.env.OV_REQUIRE_FFMPEG === '1') { console.error('private-frames-stay: required ffmpeg/ffprobe is missing'); process.exit(1); }
    quiet('private-frames-stay: skipped (no ffmpeg/ffprobe)');
    process.exit(0);
}

const db = require('../server/db/database');
const media = require('../server/media-client');
const principal = require('../server/net/network-principal');
const ai = require('../server/ai/ai-analysis');
const llm = require('../server/ai/llm');
const memoryJob = require('../server/ai/stream-memory-job');
const vision = require('../server/ai/stream-vision');

(async () => {
    await db.initDb();
    await db.setSetting('ai_enabled', 'true');
    await db.setSetting('ai_stream_memory_enabled', 'true');
    await db.setSetting('ai_transcription_enabled', 'false');
    await db.setSetting('ai_live_pastes_enabled', 'false');
    await db.setSetting('ai_max_cost_usd_per_day', '0');
    // Run alone on a kept development database, too: what an earlier run wrote goes first.
    await db.run('DELETE FROM vod_ai_state WHERE vod_id BETWEEN 20 AND 25');
    await db.run('DELETE FROM clip_ai_state WHERE clip_id = 31');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-private-frames-'));
    const video = path.join(dir, 'four-seconds.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x120:rate=5', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', video]);
    const still = path.join(dir, 'still.jpg');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120', '-frames:v', '1', '-y', still]);

    // ── OpenVibe.Media: what each item is now ──
    const NOW = {};            // 'vod:21' → visibility, or 'down'
    let streamVods = [];       // what Media lists for the live stream's recording
    let listDown = false;
    const row = (kind, id) => {
        const v = NOW[`${kind}:${id}`];
        if (v === 'down' || v === undefined) throw new media.MediaApiError('Media unreachable', 0);
        return { id: Number(id), user_id: 51, status: 'ready', visibility: v, is_public: v === 'public' };
    };
    media.getVod = async (id) => row('vod', id);
    media.getClip = async (id) => row('clip', id);
    let listEndless = false;   // a Media whose list never ends
    // As Media pages it: ?limit (at most 500) and ?offset.
    media.listVods = async (q = {}) => {
        if (listDown) throw new media.MediaApiError('Media unreachable', 0);
        const limit = Math.min(500, Number(q.limit) || 50), offset = Number(q.offset) || 0;
        if (listEndless) return { vods: Array.from({ length: limit }, (_, i) => ({ id: 9000 + offset + i, stream_id: Number(q.stream_id), visibility: 'public' })), hasMore: true };
        const page = streamVods.slice(offset, offset + limit);
        return { vods: page.map((v) => ({ ...v })), total: streamVods.length, hasMore: offset + page.length < streamVods.length };
    };
    // The recording's bytes, as Media's signed URL serves them (any visibility).
    const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'video/mp4' }); fs.createReadStream(video).pipe(res); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const signedUrl = `http://127.0.0.1:${server.address().port}/rec.mp4`;
    media.signedMediaUrl = async () => ({ url: signedUrl });

    // ── OpenVibe.AI: every run that carries a picture is counted ──
    principal.serviceHeaders = async () => ({});
    const pictures = [];
    const runs = [];
    let onPicture = null;
    const AI_BASE = String(process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700').replace(/\/+$/, '');
    const realFetch = global.fetch;
    global.fetch = async (url, init = {}) => {
        if (!String(url).startsWith(AI_BASE + '/')) return realFetch(url, init);
        const body = init.body ? JSON.parse(init.body) : {};
        runs.push(body.workflow);
        let output = {};
        const img = body.input && body.input.image;
        if (img && (String(img.data_url || '').startsWith('data:image') || img.url)) {
            pictures.push(body.workflow);
            output = { description: 'A colour test pattern fills the screen', tags: ['test'] };
            if (onPicture) onPicture(pictures.length);
        }
        if (body.workflow === 'live.media.overview') output = { overview: 'An overview written from the words alone' };
        if (body.workflow === 'live.stream.summarize') output = { overview: 'A stream overview' };
        if (body.workflow === 'live.media.transcribe') output = { segments: [{ start: 0, end: 2, text: 'hello from the stream' }] };
        return new Response(JSON.stringify({ run: { id: `r${runs.length}`, status: 'succeeded', output } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    require('../server/ai/clip-title').soon = () => {};
    require('../server/ai/explicit').guardAutoClip = async () => {};

    const vodOverview = async (id) => (await db.get('SELECT ai_overview FROM vod_ai_state WHERE vod_id = ?', [id]) || {}).ai_overview || null;
    const reset = () => { pictures.length = 0; runs.length = 0; onPicture = null; };

    // ── The overview pass: a public recording sends its frames (the control) ──
    NOW['vod:20'] = 'public';
    await ai.generateVodOverview({ id: 20, user_id: 51, stream_id: null });
    assert.strictEqual(pictures.length, 2, `a public 4 s recording sends its two anchor frames (sent ${pictures.length})`);
    reset();

    // ── A private recording: no frame; the words still make its overview ──
    NOW['vod:21'] = 'private';
    await ai.generateVodOverview({ id: 21, user_id: 51, stream_id: null });
    assert.strictEqual(pictures.length, 0, 'a private recording sends no frame');
    assert.ok(runs.includes('live.media.overview'), 'its overview is still written from the words');
    assert.strictEqual(await vodOverview(21), 'An overview written from the words alone');
    reset();

    // ── An unlisted clip: no frame ──
    NOW['clip:31'] = 'unlisted';
    await ai.generateClipOverview({ id: 31, user_id: 51, stream_id: null, start_time: 0 });
    assert.strictEqual(pictures.length, 0, 'a clip that is not public sends no frame');
    reset();

    // ── Unreadable: nothing is sent, and the pass is not marked done (asked again) ──
    NOW['vod:22'] = 'down';
    assert.strictEqual(await ai.generateVodOverview({ id: 22, user_id: 51, stream_id: null }), null);
    assert.strictEqual(pictures.length, 0, 'a visibility that cannot be read sends nothing');
    assert.deepStrictEqual(runs, [], 'not even the words: the whole pass waits');
    assert.strictEqual(await vodOverview(22), null, 'not marked done: the backfill asks again');
    NOW['vod:22'] = 'public';
    await ai.generateVodOverview({ id: 22, user_id: 51, stream_id: null });
    assert.strictEqual(pictures.length, 2, 'asked again once Media answers: its frames go');
    reset();

    // ── Made private on the way: the frames not sent yet stay here ──
    NOW['vod:23'] = 'public';
    onPicture = (n) => { if (n === 1) NOW['vod:23'] = 'private'; };
    await ai.generateVodOverview({ id: 23, user_id: 51, stream_id: null });
    assert.strictEqual(pictures.length, 1, `made private after the first frame: the second stays here (sent ${pictures.length})`);
    reset();
    // ...and turned unreadable on the way: the rest stays, and the pass is asked again instead of marked done.
    NOW['vod:24'] = 'public';
    onPicture = (n) => { if (n === 1) NOW['vod:24'] = 'down'; };
    assert.strictEqual(await ai.generateVodOverview({ id: 24, user_id: 51, stream_id: null }), null);
    assert.strictEqual(pictures.length, 1);
    assert.strictEqual(await vodOverview(24), null, 'unreadable on the way: not marked done');
    reset();

    // ── The backfill's timeline anchors of a private recording: no frame ──
    await db.get(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (51, 'dana', 'Dana', 'dana@x', 'x', 'streamer', '2025-01-01 00:00:00') ON CONFLICT DO NOTHING RETURNING id`);
    await db.ensureChannel(51);
    const chan = await db.getChannelByUserId(51);
    const streamId = Number((await db.createStream({ user_id: 51, channel_id: chan.id, title: 'Late night', protocol: 'rtmp' })).lastInsertRowid);
    NOW['vod:25'] = 'private';
    await ai.ensureVodTimeline({ id: 25, user_id: 51, stream_id: streamId });
    assert.strictEqual(pictures.length, 0, 'the timeline anchors of a private recording send no frame');
    reset();

    // ── The live capture asks about the stream's recording now ──
    vision.captureFrame = async () => fs.readFileSync(still);
    const stream = { ...(await db.getStreamById(streamId)), id: streamId, user_id: 51, started_at: null };
    streamVods = [{ id: 40, stream_id: streamId, visibility: 'private' }];
    await memoryJob.captureMemoryNow(stream, { reason: 'test' });
    assert.strictEqual(pictures.length, 0, 'a live stream recording privately sends no frame');
    streamVods = [{ id: 40, stream_id: streamId, visibility: 'public' }, { id: 41, stream_id: streamId, visibility: 'link' }];
    await memoryJob.captureMemoryNow(stream, { reason: 'test' });
    assert.strictEqual(pictures.length, 0, 'one part that is link-only is enough to send none');
    listDown = true;
    await memoryJob.captureMemoryNow(stream, { reason: 'test' });
    assert.strictEqual(pictures.length, 0, 'Media silent: the live capture sends nothing');
    listDown = false;
    streamVods = [];
    await db.run("UPDATE channels SET default_vod_visibility = 'private' WHERE user_id = 51");
    await memoryJob.captureMemoryNow(stream, { reason: 'test' });
    assert.strictEqual(pictures.length, 0, 'no recording yet, and it will be made private: no frame');
    await db.run("UPDATE channels SET default_vod_visibility = 'public' WHERE user_id = 51");
    streamVods = [{ id: 40, stream_id: streamId, visibility: 'public' }];
    await memoryJob.captureMemoryNow(stream, { reason: 'test' });
    assert.strictEqual(pictures.length, 1, 'a public recording: the live frame goes (the control)');
    reset();
    // More rows than one page of Media's list: the private part on the second page is read too (review of 0d163431).
    streamVods = [...Array.from({ length: 50 }, (_, i) => ({ id: 100 + i, stream_id: streamId, visibility: 'public' })), { id: 150, stream_id: streamId, visibility: 'private' }];
    await memoryJob.captureMemoryNow(stream, { reason: 'test' });
    assert.strictEqual(pictures.length, 0, 'a private part past the first page of the list: no frame');
    streamVods = streamVods.slice(0, 50);
    await memoryJob.captureMemoryNow(stream, { reason: 'test' });
    assert.strictEqual(pictures.length, 1, 'fifty public parts, all of them read: the frame goes');
    reset();
    listEndless = true;
    await memoryJob.captureMemoryNow(stream, { reason: 'test' });
    assert.strictEqual(pictures.length, 0, 'a list that never ends is no answer: no frame');
    listEndless = false;
    streamVods = [{ id: 40, stream_id: streamId, visibility: 'public' }];
    reset();
    // Made private while the frame was converted: the request never leaves.
    const realImageInput = require('../server/ai/ai-service').imageInput;
    require('../server/ai/ai-service').imageInput = async (...a) => { const out = await realImageInput(...a); streamVods = [{ id: 40, stream_id: streamId, visibility: 'private' }]; return out; };
    await memoryJob.captureMemoryNow(stream, { reason: 'test' });
    assert.strictEqual(pictures.length, 0, 'made private between the conversion and the send: nothing leaves');
    require('../server/ai/ai-service').imageInput = realImageInput;
    reset();

    // ── A failed read of the day's AI cost waits, and the admin sees the cap beside today's use ──
    await db.setSetting('ai_max_cost_usd_per_day', '1');
    await db.run('DELETE FROM ai_usage');
    await db.recordAiUsage({ kind: 'budget_fixture', cost_usd: 0.25 });
    assert.strictEqual(await llm.withinBudget(), true, 'readable and under the cap: within budget');
    assert.deepStrictEqual(await llm.budgetToday(), { cap_usd: 1, used_today_usd: 0.25, words: '$0.25 of $1.00 used today' });
    const realCost = db.getAiCostToday;
    db.getAiCostToday = async () => { throw new Error('the database is busy'); };
    assert.strictEqual(await llm.withinBudget(), false, 'a cost that cannot be read is not within budget');
    assert.strictEqual(await llm.bulkWithinBudget(), false, 'bulk work waits too');
    const blind = await llm.budgetToday();
    assert.strictEqual(blind.used_today_usd, null);
    assert.match(blind.words, /could not be read, so AI waits/);
    const status = await ai.testStatus({ probe: false });
    assert.strictEqual(status.within_budget, false);
    assert.strictEqual(status.budget.cap_usd, 1);
    db.getAiCostToday = realCost;
    await db.setSetting('ai_max_cost_usd_per_day', '0');
    assert.deepStrictEqual(await llm.budgetToday(), { cap_usd: null, used_today_usd: 0.25, words: '$0.25 used today, no daily cap set' });

    // ── The dashboard says it beside the AI switch ──
    const dash = fs.readFileSync(path.join(__dirname, '../public/fragments/dashboard.html'), 'utf8');
    const card = dash.slice(dash.indexOf('id="dash-card-ai-derivation"'));
    assert.match(card.slice(0, 3000), /Pictures from a private recording, or from a clip that is not public, are never sent to an outside AI\./);

    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    quiet('private-frames-stay: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
