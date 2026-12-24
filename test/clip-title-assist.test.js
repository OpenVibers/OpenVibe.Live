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
    const speechReads = [];
    const db = {
        getStreamById: async (id) => Number(id) === 9 ? stream : null,
        getVodAiState: async (id) => ({ ai_transcript_json: JSON.stringify(transcripts.get(Number(id)) || []) }),
        getStreamMemoriesInRange: async () => [{ offset_seconds: 55, description: 'the cat walks across the desk' }],
        getTimeline: async () => [],
        getTimelineByVod: async () => [],
        getTimelineSpeechInWindow: async (opts) => {
            const { streamId, vodId, from, to, firstCue } = opts;
            speechReads.push(opts);
            const rows = await (streamId ? db.getTimeline(streamId) : db.getTimelineByVod(vodId));
            return rows.filter((r) => r.kind === 'speech' && r.start_sec >= firstCue && r.start_sec < to &&
                (r.end_sec ?? (r.start_sec + 5)) > Math.max(r.start_sec, from));
        },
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
    // main's rule (hidden-streams.js): a stream whose recording is not everyone's any more lends its AI notes to nobody but its streamer.
    const hiddenStreams = new Set();
    const hiddenAsks = [];
    stub('../server/media-proxy/hidden-streams', { isHidden: async (id) => { hiddenAsks.push(Number(id)); return hiddenStreams.has(Number(id)); } });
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

    // ── A requested window never reaches past the clip itself, even when Media reports no duration yet ──
    transcripts.get(55).push({ start: 105, end: 110, text: 'words after the clip ends' });
    const unsized = { ...clip, duration: 0, duration_seconds: 0 };
    await titles.assistTitle({ clip: unsized, stream, userId: 7, draft: 'x', a: 0, b: 500 });
    assert.match(calls[calls.length - 1].input.context, /mug just fell over/, 'the clip\'s own speech is read');
    assert.doesNotMatch(calls[calls.length - 1].input.context, /words after the clip ends/, 'speech after end_time stays out');
    await titles.assistTitle({ clip: { ...unsized, end_time: null }, stream, userId: 7, draft: 'x', a: 0, b: 500 });
    assert.doesNotMatch(calls[calls.length - 1].input.context, /Said in the clip|On screen|Chat in the clip/,
        'a clip of unknown extent lends no source context at all');
    transcripts.get(55).pop();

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


    // A trim can start in part two even when a valid overlapping cue began in part one.
    const secondOnly = { ...joined, start_time: 60 };
    const speech = (start, end, text) => ({ kind: 'speech', start_sec: start, end_sec: end, text });
    transcripts.clear();
    second.stream_offset_ms = 60000;
    db.getTimeline = async () => [
        speech(58, 60, 'ends at join'), speech(59, 61, 'heard across join'),
        speech(60, 60.5, 'at join'), speech(61, 63, 'starts at trim end'),
    ];
    speechReads.length = 0;
    const carried = await titles.buildAssistContext(secondOnly, null, 0, 1);
    assert.match(carried, /heard across join at join/, 'join carries the still-audible cue in order');
    assert.doesNotMatch(carried, /ends at join|starts at trim end/);
    assert.deepStrictEqual(speechReads.map(({ streamId, firstCue, from, to }) => [streamId, firstCue, from, to]), [[9, 0, 60, 61]]);
    const across = await titles.buildAssistContext({ ...joined, start_time: 59 }, null, 0, 2);
    assert.strictEqual((across.match(/heard across join/g) || []).length, 1, 'a single cue spanning two queried slices is emitted once');

    // A real gap breaks the carry, including a long cue from before that gap.
    second.stream_offset_ms = 120000;
    db.getTimeline = async () => [
        speech(59, 123, 'old part not carried'), speech(90, 124, 'no speech from gap'),
        speech(120, 121, 'new part heard'),
    ];
    speechReads.length = 0;
    const afterGap = await titles.buildAssistContext(secondOnly, null, 0, 1);
    assert.match(afterGap, /new part heard/);
    assert.doesNotMatch(afterGap, /old part not carried|no speech from gap/);
    assert.deepStrictEqual(speechReads.map(({ firstCue, from, to }) => [firstCue, from, to]), [[120, 120, 121]]);

    // Do not choose between two whole-clip transcripts by length: each play slice
    // chooses its own source. Nonoverlapping stored rows cannot hide live speech.
    transcripts.set(56, [{ start: 57, end: 59, text: 'long stored speech from the first playable part only' }]);
    transcripts.set(57, [{ start: 20, end: 22, text: 'stored outside selected window' }]);
    db.getTimeline = async () => [speech(57, 59, 'stream duplicate of first'), speech(122, 124, 'live second')];
    const mixed = await titles.buildAssistContext(joined, null, 0, 10);
    assert.match(mixed, /long stored speech from the first playable part only live second/);
    assert.doesNotMatch(mixed, /stream duplicate|stored outside/);

    // A stored first-part cue and its live copy can straddle the same contiguous
    // boundary. Only the copy in the other slice is eligible; keep a genuine repeat.
    second.stream_offset_ms = 60000;
    transcripts.set(56, [{ start: 59, end: 61, text: 'shared words' }]);
    db.getTimeline = async () => [speech(59, 61, 'shared words'), speech(62, 63, 'shared words')];
    const repeated = await titles.buildAssistContext({ ...joined, start_time: 59 }, null, 0, 5);
    assert.strictEqual((repeated.match(/shared words/g) || []).length, 2, 'one shared cue plus the distinct later utterance');

    // Inside one slice (no join), an overlapping copy of a cue is emitted once and a later repeat is kept.
    transcripts.clear();
    db.getTimeline = async () => [speech(55, 57, 'same slice words'), speech(55.5, 57, 'same slice words'), speech(58, 59, 'same slice words')];
    speechReads.length = 0;
    const sameSlice = await titles.buildAssistContext(joined, null, 0, 4);
    assert.strictEqual((sameSlice.match(/same slice words/g) || []).length, 2, 'overlapping copy dropped, distinct repeat kept');
    assert.deepStrictEqual(speechReads.map(({ from, to }) => [from, to]), [[55, 59]], 'one read for the one slice');

    // ── Rate limit: ASSIST_LIMIT per person per hour, others unaffected ──
    titles.resetTitleAssist();
    answer = { title: 'Fine Title' };
    for (let i = 0; i < titles.ASSIST_LIMIT; i++) await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10 });
    await assert.rejects(() => titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10 }),
        (e) => e.status === 429 && e.code === 'clip.title_assist_rate', 'the 13th ask in the hour is refused');
    await titles.assistTitle({ clip, stream, userId: 8, channelOwnerId: 8, draft: 'x', a: 0, b: 10 }); // the owner still can

    // A refused source (the maker may no longer read it) costs none of the person's hourly asks.
    titles.resetTitleAssist();
    const hidden = calls.length;
    for (let i = 0; i <= titles.ASSIST_LIMIT; i++) {
        assert.strictEqual(await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10, mayReadVod: () => false }), null);
    }
    assert.strictEqual(calls.length, hidden, 'no AI run for an unreadable source');
    assert.strictEqual((await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10, mayReadVod: () => true })).title, 'Fine Title',
        'refusals did not use up the quota');

    // A stream gone private (its recording made private or taken down) gives the clip's maker no AI context and costs
    // no ask; its own streamer is never asked about and still gets a title.
    titles.resetTitleAssist();
    hiddenStreams.add(9);
    hiddenAsks.length = 0;
    const beforeHidden = calls.length;
    for (let i = 0; i <= titles.ASSIST_LIMIT; i++) {
        assert.strictEqual(await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10, mayReadVod: () => true }), null,
            'a maker gets nothing from a stream that went private');
    }
    assert.ok(hiddenAsks.length && hiddenAsks.every((id) => id === 9), 'the clip\'s own stream is the one asked about');
    assert.strictEqual(calls.length, beforeHidden, 'no AI run reads a hidden stream for a stranger to it');
    hiddenAsks.length = 0;
    assert.strictEqual((await titles.assistTitle({ clip, stream, userId: 8, channelOwnerId: 8, draft: 'x', a: 0, b: 10 })).title, 'Fine Title',
        'the streamer still improves a clip of their own private stream');
    assert.deepStrictEqual(hiddenAsks, [], 'the streamer is not checked against their own stream');
    hiddenStreams.delete(9);
    titles.resetTitleAssist();
    assert.strictEqual((await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10 })).title, 'Fine Title',
        'refusals for a hidden stream did not use up the maker\'s quota');

    // Askers whose last ask left the hour are forgotten, so the limiter's memory stays bounded.
    const realNow = Date.now;
    try {
        assert.strictEqual(titles.trackedTitleAssists(), 1);
        Date.now = () => realNow() + 3600_000 + 1;
        assert.strictEqual(titles.consumeTitleAssist(1234), true);
        assert.strictEqual(titles.trackedTitleAssists(), 1, 'only the new asker is still tracked');
    } finally { Date.now = realNow; }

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
    const send = (viewer, expected) => new Promise((resolve, reject) => {
        const headers = { 'content-type': 'application/json', 'x-test-viewer': viewer, ...(expected == null ? {} : { 'x-ov-expected-account': expected }) };
        const req = http.request({ method: 'POST', host: '127.0.0.1', port: server.address().port,
            path: '/api/clips/77/title-assist', headers }, (res) => {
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
        assert.strictEqual(await send(8, '8'), 200, 'the account that pressed Clip, named, is served');
        const meter = calls.length;
        // The clip editor names the account that pressed Clip (main's rule for Save and Delete): a request that now
        // signs in as another one is refused before anything is read or the AI runs.
        assert.strictEqual(await send(8, '7'), 409, 'another account than the one that opened the editor');
        assert.strictEqual(calls.length, meter, 'an account switch never runs AI');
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
