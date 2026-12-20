'use strict';
// The trim dialog's AI title button (server/ai/clip-title.js assistTitle + POST /api/clips/:id/title-assist):
// maker or channel owner only, Live's AI admission gate, per-person rate limit, context read from the
// requested window (stream title, transcript and stream-timeline speech in the window, in-window frame
// and chat), one live.clip.title call, the result cleaned and never a slur. Route is a thin shell over
// canAssist/assistTitle (with the channel-owner VOD fallback for the stream row).
//
//   node test/clip-title-assist.test.js
const assert = require('assert');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

(async () => {
    const stub = (p, exports) => { require.cache[require.resolve(p)] = { loaded: true, exports }; };
    const transcripts = new Map();
    const calls = [];
    let aiReady = true;
    let answer = { title: '"Cat Knocks Mug Over, Chat Loses It"' };
    const stream = { id: 9, user_id: 8, title: 'Cozy desk setup', category: 'Games', started_at: '2026-01-01T00:00:00Z' };
    const db = {
        getStreamById: async (id) => Number(id) === 9 ? stream : null,
        getVodAiState: async (id) => ({ ai_transcript_json: JSON.stringify(transcripts.get(Number(id)) || []) }),
        getStreamMemoriesInRange: async () => [{ offset_seconds: 55, description: 'the cat walks across the desk' }],
        getTimeline: async () => [],
        getTimelineByVod: async () => [],
    };
    const media = { getVod: async (id) => ({ id: Number(id), stream_id: 9, duration_seconds: 120 }) };
    const history = {
        partForVod: async (id) => Number(id) === 55 ? { stream_id: 9, at: 0, end: 120 } : null,
        vodOffsets: async () => new Map(),
    };
    stub('../server/db/database', db);
    stub('../server/media-client', media);
    stub('../server/streaming/stream-history', history);
    stub('../server/ai/ai-analysis', { sharedKeyReady: async () => aiReady });
    stub('../server/ai/ai-service', { structured: async (workflow, input, opts) => { calls.push({ workflow, input, opts }); return answer; } });
    const chatCalls = [];
    const message = (id, at, message, extra = {}) => ({ id, stream_id: 9, timestamp: new Date(Date.UTC(2026, 0, 1) + at * 1000).toISOString(), message, ...extra });
    let chatRows = [message(19, 52, 'later id tie'), message(2, 58, 'clip it'), message(1, 52, 'NO WAY'),
        message(7, 7200, 'much later hype'), message(3, 53, 'filtered out', { is_filtered: 1 }),
        message(4, 54, 'expired out', { auto_delete_at: '2025-01-01 00:00:00' }),
        message(5, 56, 'deleted out', { is_deleted: true }), message(6, 44, 'early words')];
    stub('../server/chat/chat-client', {
        readClipReplay: async (id, from, to) => {
            assert.strictEqual(id, 9, 'never read from any other stream');
            chatCalls.push([from, to]);
            return { messages: chatRows };
        },
    });
    const titles = require('../server/ai/clip-title');

    // Transcript on the VOD: lines at source seconds 50-55 and 90-95.
    transcripts.set(55, [
        { start: 50, end: 55, text: 'the cat is walking across the desk' },
        { start: 58, end: 62, text: 'the mug just fell over' },
        { start: 90, end: 95, text: 'unrelated later segment' },
    ]);
    const clip = { id: 77, user_id: 7, stream_id: 9, vod_id: 55, start_time: 42, end_time: 102, duration: 60 };

    // ── Maker or Save's one canonical owner, not the set of candidate IDs ──
    assert.strictEqual(titles.canAssist(7, clip, 8), true);
    assert.strictEqual(titles.canAssist(8, clip, 8), true);
    assert.strictEqual(titles.canAssist(8, clip), false);
    assert.strictEqual(titles.canAssist(55, clip, 8), false);
    assert.strictEqual(titles.canAssist(56, clip, 8), false);
    assert.strictEqual(titles.canAssist(null, clip, 8), false);

    titles.resetTitleAssist();
    await assert.rejects(() => titles.assistTitle({ clip, stream, userId: 99, draft: 'x', a: 10, b: 20 }),
        (e) => e.status === 403 && e.code === 'clip.title_assist_forbidden', 'a stranger is refused with the coded 403');
    assert.strictEqual(calls.length, 0, 'no AI call for a refused caller');

    // ── Maker, requested window 10-20s into the clip = source 52-62s ──
    const out = await titles.assistTitle({ clip, stream, userId: 7, draft: 'cat lol', a: 10, b: 20 });
    assert.strictEqual(out.title, 'Cat Knocks Mug Over, Chat Loses It', 'surrounding quotes stripped, wording kept');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].workflow, 'live.clip.title');
    assert.strictEqual(calls[0].input.draft, 'cat lol', 'the person\'s draft reaches the template verbatim');
    assert.match(calls[0].input.context, /Cozy desk setup/, 'context carries the stream title');
    assert.match(calls[0].input.context, /cat is walking across the desk/, 'context carries the in-window transcript');
    assert.match(calls[0].input.context, /mug just fell over/, 'the second in-window line is there');
    assert.doesNotMatch(calls[0].input.context, /unrelated later segment/, 'out-of-window transcript stays out');
    assert.match(calls[0].input.context, /NO WAY · later id tie/, 'same-second messages use their stable IDs');
    assert.doesNotMatch(calls[0].input.context, /filtered out|expired out|deleted out/);
    assert.doesNotMatch(calls[0].input.context, /much later hype/, 'chat outside the clip window stays out');
    assert.match(calls[0].input.context, /On screen: the cat walks across the desk/, 'the in-window frame is in the context');
    assert.doesNotMatch(calls[0].input.context, /unrelated far frame/, 'a far-away frame is never substituted');
    assert.strictEqual(calls[0].opts.meter.kind, 'clip_title_assist');
    assert.strictEqual(calls[0].opts.meter.ownerUserId, 7, 'metered to the asking person');

    // ── Older window: paging reaches back past the newest page to the clip's own seconds ──
    const older = await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 5 });
    assert.ok(older.title, 'older window still assists');
    assert.match(calls[calls.length - 1].input.context, /early words/, 'exact historical replay window reaches an older clip');
    assert.doesNotMatch(calls[calls.length - 1].input.context, /much later hype/, 'newer chat stays out of an older window');

    // ── Empty draft: a proposal from context alone still works ──
    answer = { title: 'Desk Cat Chaos' };
    const proposed = await titles.assistTitle({ clip, stream, userId: 8, channelOwnerId: 8, draft: '', a: 0, b: 60 });
    assert.strictEqual(proposed.title, 'Desk Cat Chaos', 'channel owner gets a proposal with no draft');

    // ── AI resting (null): the draft stands unchanged; no draft, no answer ──
    answer = null;
    assert.deepStrictEqual(await titles.assistTitle({ clip, stream, userId: 7, draft: 'keep mine', a: 0, b: 10 }),
        { title: 'keep mine', unchanged: true }, 'a resting AI hands the draft back untouched');
    assert.strictEqual(await titles.assistTitle({ clip, stream, userId: 7, draft: '', a: 0, b: 10 }), null, 'nothing to propose with');

    // ── A slur in the AI answer never reaches the dialog ──
    answer = { title: 'Faggot Insane Clutch' };   // a core slur (the SDK front-page detector's vocabulary)
    const safe = await titles.assistTitle({ clip, stream, userId: 7, draft: 'insane clutch', a: 0, b: 10 });
    assert.strictEqual(safe.title, 'insane clutch', 'a slurred suggestion falls back to the person\'s words');
    assert.strictEqual(safe.unchanged, true);

    // ── AI admission off: resting, no dispatch, no quota burned ──
    aiReady = false;
    const gatedCalls = calls.length;
    assert.strictEqual(await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 10, b: 20 }), null, 'AI off / over spend budget answers resting');
    assert.strictEqual(calls.length, gatedCalls, 'no dispatch behind the admission gate');
    aiReady = true;

    // Direct VOD-local seconds map through that part's nonzero stream offset.
    const direct = { ...clip, vod_id: 58, start_time: 10, duration: 10 };
    history.partForVod = async (id) => Number(id) === 58 ? { stream_id: 9, at: 40, end: 100 } : null;
    chatRows = [message(23, 55, 'correct wall chat'), message(24, 15, 'wrong zero chat')];
    db.getTimeline = async () => [
        { kind: 'speech', start_sec: 42, end_sec: 48, text: 'ended before trim' },
        { kind: 'speech', start_sec: 55, end_sec: 56, text: 'direct heard' },
        { kind: 'speech', start_sec: 60, end_sec: 63, text: 'after direct end' },
    ];
    let context = await titles.buildAssistContext(direct, stream, 0, 10);
    assert.match(context, /direct heard/);
    assert.match(context, /correct wall chat/);
    assert.doesNotMatch(context, /ended before trim|after direct end|wrong zero chat/);

    // Recording seconds skip the stream gap. Both parts supply their exact kept windows.
    const joined = { ...clip, vod_id: 56, stream_id: null, start_time: 55, end_time: 65, time_base: 'recording' };
    const first = { vod_id: 56, start_ms: 0, duration_ms: 60000, stream_offset_ms: 0 };
    const second = { vod_id: 57, start_ms: 60000, duration_ms: 60000, stream_offset_ms: 120000 };
    const recording = { vod_id: 56, hls_url: 'https://media.test/join.m3u8', parts: [first, second] };
    const realGetVod = media.getVod;
    media.getVod = async (id) => Number(id) === 56 ? { id: 56, stream_id: 9, recording } : realGetVod(id);
    chatRows = [
        message(44, 56, 'first part chat'), message(45, 90, 'gap chatter'),
        message(46, 120, 'second part chat'), message(47, 125, 'outside selected end'),
        message(48, 179, 'last frame chat'), message(49, 180, 'beyond final end'),
    ];
    const frameCalls = [];
    db.getStreamMemoriesInRange = async (id, from, to) => {
        frameCalls.push([id, from, to]);
        return [
            { offset_seconds: 60, description: 'gap frame' },
            { offset_seconds: 120, description: 'first frame of second part' },
            { offset_seconds: 180, description: 'past final frame' },
        ];
    };
    db.getTimeline = async () => [
        { kind: 'speech', start_sec: 55, end_sec: 58, text: 'joined first words' },
        { kind: 'speech', start_sec: 85, end_sec: 123, text: 'gap speech' },
        { kind: 'speech', start_sec: 120, end_sec: 121, text: 'joined second words' },
        { kind: 'speech', start_sec: 129, end_sec: 130, text: 'outside joined trim' },
        { kind: 'speech', start_sec: 179, end_sec: 182, text: 'final playable words' },
        { kind: 'speech', start_sec: 180, end_sec: 185, text: 'past final speech' },
    ];
    context = await titles.buildAssistContext(joined, null, 0, 10);
    assert.match(context, /joined first words joined second words/);
    assert.match(context, /first frame of second part/);
    assert.match(context, /first part chat · second part chat/);
    assert.match(context, /Cozy desk setup/, 'the parent supplies its stream when the clip has none');
    assert.doesNotMatch(context, /gap chatter|gap speech|gap frame|outside selected end|outside joined trim/);
    assert.deepStrictEqual(frameCalls, [[9, 55, 60], [9, 120, 125]]);
    const exactJoin = await titles.buildAssistContext({ ...joined, start_time: 60 }, null, 0, 1);
    assert.match(exactJoin, /joined second words/);
    assert.doesNotMatch(exactJoin, /joined first words|gap frame/);
    const final = await titles.buildAssistContext({ ...joined, start_time: 118 }, null, 0, 2);
    assert.match(final, /final playable words/);
    assert.match(final, /last frame chat/);
    assert.doesNotMatch(final, /past final|beyond final end/);
    second.start_ms = 65000;
    const gap = await titles.buildAssistContext({ ...joined, start_time: 61 }, null, 0, 3);
    assert.doesNotMatch(gap, /On screen|Chat in the clip|gap speech|joined (first|second) words/);
    second.start_ms = 60000;
    db.getTimeline = async () => [];
    transcripts.set(56, [{ start: 57, end: 59, text: 'first transcript tail' }]);
    transcripts.set(57, [{ start: 2, end: 4, text: 'second transcript head' },
        { start: 30, end: 32, text: 'second transcript far' }]);
    const local = await titles.buildAssistContext(joined, null, 0, 10);
    assert.match(local, /first transcript tail second transcript head/);
    assert.doesNotMatch(local, /second transcript far/);


    // ── Rate limit: ASSIST_LIMIT per person per hour, others unaffected ──
    titles.resetTitleAssist();
    answer = { title: 'Fine Title' };
    for (let i = 0; i < titles.ASSIST_LIMIT; i++) await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10 });
    await assert.rejects(() => titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10 }),
        (e) => e.status === 429 && e.code === 'clip.title_assist_rate', 'the 13th ask in the hour is refused');
    await titles.assistTitle({ clip, stream, userId: 8, channelOwnerId: 8, draft: 'x', a: 0, b: 10 }); // the owner still can

    // Test the installed title-assist route and Save's real lineage resolver.
    db.get = async (sql, [id]) => {
        if (sql.includes('FROM streams s LEFT JOIN')) return Number(id) === 9 ? { ...stream, managed_stream_id: 19 } : null;
        if (sql.includes('FROM managed_streams')) return Number(id) === 19 ? { id: 19, user_id: 56, slug: 'fixture' } : null;
        return null;
    };
    stub('../server/auth/auth', {
        requireAuth: (req, res, next) => {
            const id = Number(req.headers['x-test-viewer']);
            if (!id) return res.sendStatus(401);
            req.user = { id };
            next();
        },
        optionalAuth: (_req, _res, next) => next(),
    });
    const express = require('express');
    const http = require('node:http');
    const app = express();
    app.use(express.json());
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    const send = (viewer) => new Promise((resolve, reject) => {
        const req = http.request({ method: 'POST', host: '127.0.0.1', port: server.address().port,
            path: '/api/clips/77/title-assist', headers: { 'content-type': 'application/json', 'x-test-viewer': viewer } }, (res) => {
            res.resume(); res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end(JSON.stringify({ title: 'fixture draft', start: 0, end: 10 }));
    });
    try {
        titles.resetTitleAssist();
        const row = { ...clip, visibility: 'public' };
        const vod = { id: 55, stream_id: 9, managed_stream_id: 19, user_id: 55, visibility: 'public', duration_seconds: 120 };
        media.getClip = async () => row;
        media.getVod = async () => vod;
        assert.strictEqual(await send(8), 200, 'known stream owner');
        const meter = calls.length;
        assert.strictEqual(await send(55), 403, 'recorded VOD owner cannot override the stream owner');
        assert.strictEqual(await send(56), 403, 'slot owner cannot override the stream owner');
        assert.strictEqual(calls.length, meter, 'refusal never runs AI');
        row.stream_id = null;
        assert.strictEqual(await send(8), 200, 'otherwise the VOD parent stream owns');
        vod.stream_id = null;
        assert.strictEqual(await send(56), 200, 'otherwise the canonical VOD slot owns');
        assert.strictEqual(await send(55), 403, 'VOD owner is fallback only');
        vod.managed_stream_id = null;
        assert.strictEqual(await send(55), 200, 'otherwise the VOD owner owns');
        vod.visibility = 'private';
        const gated = calls.length;
        assert.strictEqual(await send(7), 503, 'a clip maker cannot send a source they cannot see');
        assert.strictEqual(calls.length, gated);
    } finally {
        await new Promise((ok) => server.close(ok));
    }

    // Check the real Chat adapter's historical rounded query, no credential
    // forwarding, and fail-closed response-size/window bounds.
    const clientPath = require.resolve('../server/chat/chat-client');
    const oldClient = require.cache[clientPath];
    const oldFetch = global.fetch;
    const oldUrl = process.env.OV_CHAT_INTERNAL_URL;
    const payloads = [];
    let oversized = false;
    try {
        delete require.cache[clientPath];
        process.env.OV_CHAT_INTERNAL_URL = 'http://127.0.0.1:46199';
        stub('../server/net/network-principal', {
            configured: () => true,
            serviceHeaders: () => assert.fail('public replay must never receive credentials'),
        });
        global.fetch = async (url, opts) => {
            payloads.push({ url: new URL(url), opts });
            return oversized ? new Response(Buffer.alloc(256 * 1024 + 1))
                : Response.json({ messages: [message(50, 52, 'visible replay row')] });
        };
        const transport = require('../server/chat/chat-client');
        const time = Date.UTC(2026, 0, 1);
        assert.strictEqual((await transport.readClipReplay(9, time + 52_250, time + 58_750)).messages.length, 1);
        const request = payloads[0];
        assert.strictEqual(request.url.pathname, '/api/chat/9/replay');
        assert.deepStrictEqual(Object.fromEntries(request.url.searchParams), { from: '2026-01-01 00:00:52', to: '2026-01-01 00:00:59' });
        assert.deepStrictEqual(request.opts.headers, { Accept: 'application/json' });
        assert.strictEqual(request.opts.redirect, 'error');
        assert.strictEqual(await transport.readClipReplay(9, time, time + 60_001), null);
        assert.strictEqual(payloads.length, 1);
        oversized = true;
        assert.strictEqual(await transport.readClipReplay(9, time, time + 1_000), null, 'oversized whole seconds supply no context');
    } finally {
        require.cache[clientPath] = oldClient;
        global.fetch = oldFetch;
        if (oldUrl == null) delete process.env.OV_CHAT_INTERNAL_URL;
        else process.env.OV_CHAT_INTERNAL_URL = oldUrl;
    }

    console.log('clip-title-assist: maker/owner only, windowed context (title, transcript, chat), cleaned result, rate limit, resting-AI fallback');
})().catch((err) => { console.error(err); process.exit(1); });
