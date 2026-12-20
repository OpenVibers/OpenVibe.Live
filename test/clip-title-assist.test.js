'use strict';
// The trim dialog's AI title button (server/ai/clip-title.js assistTitle + POST /api/clips/:id/title-assist):
// maker or channel owner only, per-person rate limit, context read from the requested window (stream
// title, transcript lines in the window, nearest frame, latest chat), one live.clip.title call, the
// result cleaned and never a slur. The route itself is a thin shell over canAssist/assistTitle.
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
    const chatReads = require('../server/chat/chat-reads');

    const calls = [];
    let answer = { title: '"Cat Knocks Mug Over, Chat Loses It"' };
    aiService.structured = async (workflow, input, opts) => { calls.push({ workflow, input, opts }); return answer; };
    chatReads.channelMessagesPeek = () => [{ text: 'NO WAY' }, { text: 'clip it' }];

    // Transcript on the VOD: lines at source seconds 50-55 and 90-95.
    await db.run('INSERT INTO vod_ai_state (vod_id, ai_transcript_json) VALUES (?, ?) ON CONFLICT (vod_id) DO UPDATE SET ai_transcript_json = excluded.ai_transcript_json',
        [55, JSON.stringify([
            { start: 50, end: 55, text: 'the cat is walking across the desk' },
            { start: 58, end: 62, text: 'the mug just fell over' },
            { start: 90, end: 95, text: 'unrelated later segment' },
        ])]);
    const clip = { id: 77, user_id: 7, stream_id: 9, vod_id: 55, start_time: 42, end_time: 102, duration: 60 };
    const stream = { id: 9, user_id: 8, title: 'Cozy desk setup', category: 'Games' };

    // ── canAssist: maker or channel owner, nobody else ──
    assert.strictEqual(titles.canAssist(7, clip, stream), true, 'the maker may');
    assert.strictEqual(titles.canAssist(8, clip, stream), true, 'the channel owner may');
    assert.strictEqual(titles.canAssist(99, clip, stream), false, 'a stranger may not');
    assert.strictEqual(titles.canAssist(8, clip, null), false, 'owner rights need the stream row');
    assert.strictEqual(titles.canAssist(null, clip, stream), false, 'signed-out may not');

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
    assert.match(calls[0].input.context, /NO WAY/, 'latest chat lines are in the context');
    assert.strictEqual(calls[0].opts.meter.kind, 'clip_title_assist');
    assert.strictEqual(calls[0].opts.meter.ownerUserId, 7, 'metered to the asking person');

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

    // ── Rate limit: ASSIST_LIMIT per person per hour, others unaffected ──
    titles.resetTitleAssist();
    answer = { title: 'Fine Title' };
    for (let i = 0; i < titles.ASSIST_LIMIT; i++) await titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10 });
    await assert.rejects(() => titles.assistTitle({ clip, stream, userId: 7, draft: 'x', a: 0, b: 10 }),
        (e) => e.status === 429 && e.code === 'clip.title_assist_rate', 'the 13th ask in the hour is refused');
    await titles.assistTitle({ clip, stream, userId: 8, draft: 'x', a: 0, b: 10 }); // the owner still can

    console.log('clip-title-assist: maker/owner only, windowed context (title, transcript, chat), cleaned result, rate limit, resting-AI fallback');
})().catch((err) => { console.error(err); process.exit(1); });
