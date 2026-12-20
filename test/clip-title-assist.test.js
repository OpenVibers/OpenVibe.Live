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
    const titles = require('../server/ai/clip-title');
    const db = require('../server/db/database');
    await db.initDb();
    const aiService = require('../server/ai/ai-service');
    const aiAnalysis = require('../server/ai/ai-analysis');
    const chatReads = require('../server/chat/chat-reads');
    const media = require('../server/media-client');
    let aiReady = true;
    aiAnalysis.sharedKeyReady = async () => aiReady;   // Live's AI-off/spend admission gate

    const calls = [];
    let answer = { title: '"Cat Knocks Mug Over, Chat Loses It"' };
    aiService.structured = async (workflow, input, opts) => { calls.push({ workflow, input, opts }); return answer; };
    // Chat read (stream-scoped, newest-first pages): in-window lines at source 52s/58s and a later one.
    const chatClient = require('../server/chat/chat-client');
    const chatCalls = [];
    let chatPage2 = null;
    chatClient.readMessages = async (q) => {
        chatCalls.push({ ...q });
        assert.strictEqual(q.stream_id, 9, 'chat is read stream-scoped, never the channel newest page');
        if (q.before_id != null && chatPage2) return { messages: chatPage2 };
        return { messages: [
            { id: 3, message: 'much later hype', timestamp: '2026-01-01 02:00:00' },
            { id: 2, message: 'clip it', timestamp: '2026-01-01 00:00:58' },
            { id: 1, message: 'NO WAY', timestamp: '2026-01-01 00:00:52' },
        ] };
    };
    // Frames: one inside the window, one far away that must never be substituted for it.
    db.getStreamMemoriesInRange = async () => [{ offset_seconds: 55, description: 'the cat walks across the desk' }];
    db.getStreamMemories = async () => [{ offset_seconds: 5000, description: 'unrelated far frame' }];

    // Transcript on the VOD: lines at source seconds 50-55 and 90-95.
    await db.run('INSERT INTO vod_ai_state (vod_id, ai_transcript_json) VALUES (?, ?) ON CONFLICT (vod_id) DO UPDATE SET ai_transcript_json = excluded.ai_transcript_json',
        [55, JSON.stringify([
            { start: 50, end: 55, text: 'the cat is walking across the desk' },
            { start: 58, end: 62, text: 'the mug just fell over' },
            { start: 90, end: 95, text: 'unrelated later segment' },
        ])]);
    const clip = { id: 77, user_id: 7, stream_id: 9, vod_id: 55, start_time: 42, end_time: 102, duration: 60 };
    const stream = { id: 9, user_id: 8, title: 'Cozy desk setup', category: 'Games', started_at: '2026-01-01T00:00:00Z' };

    // ── canAssist: maker or channel owner, nobody else ──
    assert.strictEqual(titles.canAssist(7, clip, stream), true, 'the maker may');
    assert.strictEqual(titles.canAssist(8, clip, stream), true, 'the channel owner may');
    assert.strictEqual(titles.canAssist(99, clip, stream), false, 'a stranger may not');
    assert.strictEqual(titles.canAssist(8, clip, null), false, 'owner rights need the stream row');
    assert.strictEqual(titles.canAssist(null, clip, stream), false, 'signed-out may not');
    assert.strictEqual(titles.canAssist(55, clip, stream, { vodOwnerId: 55 }), true, 'the recorded VOD owner may (Save accepts them)');
    assert.strictEqual(titles.canAssist(56, clip, stream, { slotOwnerId: 56 }), true, 'the managed slot owner may');
    assert.strictEqual(titles.canAssist(57, clip, stream, { lineageOwnerId: 57 }), true, 'the lineage (VOD-parent) channel owner may');
    assert.strictEqual(titles.canAssist(58, clip, stream, { vodOwnerId: 55 }), false, 'a stranger with unrelated owners may not');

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
    assert.match(calls[0].input.context, /NO WAY/, 'in-window chat is in the context');
    assert.doesNotMatch(calls[0].input.context, /much later hype/, 'chat outside the clip window stays out');
    assert.match(calls[0].input.context, /On screen: the cat walks across the desk/, 'the in-window frame is in the context');
    assert.doesNotMatch(calls[0].input.context, /unrelated far frame/, 'a far-away frame is never substituted');
    assert.strictEqual(calls[0].opts.meter.kind, 'clip_title_assist');
    assert.strictEqual(calls[0].opts.meter.ownerUserId, 7, 'metered to the asking person');

    // ── Older window: paging reaches back past the newest page to the clip's own seconds ──
    chatPage2 = [{ id: 0, message: 'early words', timestamp: '2026-01-01 00:00:44' }];
    const older = await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 5 });
    assert.ok(older.title, 'older window still assists');
    assert.match(calls[calls.length - 1].input.context, /early words/, 'paged-back in-window chat reaches an older clip');
    assert.doesNotMatch(calls[calls.length - 1].input.context, /much later hype/, 'newer chat stays out of an older window');
    chatPage2 = null;

    // ── Empty draft: a proposal from context alone still works ──
    answer = { title: 'Desk Cat Chaos' };
    const proposed = await titles.assistTitle({ clip, stream, userId: 8, draft: '', a: 0, b: 60 });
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

    // ── Joined recording clip: speech lives on the stream timeline, mapped through the part join ──
    {
        const realGetVod = media.getVod, realGetTimeline = db.getTimeline;
        const recordings = require('../server/streaming/recordings');
        const realPresentParts = recordings.presentParts;
        recordings.presentParts = async () => [
            { start_sec: 0, duration_sec: 60, stream_offset_sec: 0 },
            { start_sec: 60, duration_sec: 60, stream_offset_sec: 120 },
        ];
        db.getTimeline = async () => [{ kind: 'speech', start_sec: 130, end_sec: 134, text: 'joined part two words' }];
        // Media-side part rows (recording clock) the windowSummary part lookup reads.
        media.getVod = async (id) => (Number(id) === 56
            ? { id: 56, stream_id: 9, recording: { vod_id: 56, hls_url: 'https://media.test/r.m3u8', parts: [
                { vod_id: 56, start_ms: 0, duration_ms: 60000, stream_offset_ms: 0 },
                { vod_id: 57, start_ms: 60000, duration_ms: 60000, stream_offset_ms: 120000 }] } }
            : { id: Number(id), stream_id: 9 });
        const joined = { id: 78, user_id: 7, stream_id: 9, vod_id: 56, start_time: 65, end_time: 75, duration: 10, time_base: 'recording' };
        answer = { title: 'Joined Clip Title' };
        const before = calls.length;
        const outJ = await titles.assistTitle({ clip: joined, stream, userId: 7, draft: '', a: 0, b: 10 });
        assert.strictEqual(outJ.title, 'Joined Clip Title');
        assert.match(calls[before].input.context, /joined part two words/, 'stream-timeline speech joins a recording clip (stream 130s = recording 70s, inside 65-75)');
        // A window spanning the join fetches EACH part, both ends mapped (no outside-trim speech).
        await db.run('INSERT INTO vod_ai_state (vod_id, ai_transcript_json) VALUES (?, ?) ON CONFLICT (vod_id) DO UPDATE SET ai_transcript_json = excluded.ai_transcript_json',
            [56, JSON.stringify([{ start: 57, end: 59, text: 'first part tail' }])]);
        await db.run('INSERT INTO vod_ai_state (vod_id, ai_transcript_json) VALUES (?, ?) ON CONFLICT (vod_id) DO UPDATE SET ai_transcript_json = excluded.ai_transcript_json',
            [57, JSON.stringify([{ start: 2, end: 4, text: 'second part head' }, { start: 30, end: 32, text: 'second part far' }])]);
        const spanning = { id: 79, user_id: 7, stream_id: 9, vod_id: 56, start_time: 55, end_time: 65, duration: 10, time_base: 'recording' };
        const beforeSpan = calls.length;
        await titles.assistTitle({ clip: spanning, stream, userId: 7, draft: '', a: 0, b: 10 });
        assert.match(calls[beforeSpan].input.context, /first part tail/, 'the first part contributes its in-window tail');
        assert.match(calls[beforeSpan].input.context, /second part head/, 'the second part contributes its in-window head');
        assert.doesNotMatch(calls[beforeSpan].input.context, /second part far/, 'speech past the trim end stays out');
        assert.doesNotMatch(calls[beforeSpan].input.context, /joined part two words/, 'stream speech at recording 70s is outside the 55-65 trim');
        media.getVod = realGetVod; recordings.presentParts = realPresentParts; db.getTimeline = realGetTimeline;
    }

    // ── Rate limit: ASSIST_LIMIT per person per hour, others unaffected ──
    titles.resetTitleAssist();
    answer = { title: 'Fine Title' };
    for (let i = 0; i < titles.ASSIST_LIMIT; i++) await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10 });
    await assert.rejects(() => titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10 }),
        (e) => e.status === 429 && e.code === 'clip.title_assist_rate', 'the 13th ask in the hour is refused');
    await titles.assistTitle({ clip, stream, userId: 8, draft: 'x', a: 0, b: 10 }); // the owner still can

    console.log('clip-title-assist: maker/owner only, windowed context (title, transcript, chat), cleaned result, rate limit, resting-AI fallback');
})().catch((err) => { console.error(err); process.exit(1); });
