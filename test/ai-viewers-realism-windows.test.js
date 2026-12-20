'use strict';
// Window builder for the blind AI viewers realism score (plan-ai-viewers-1219, V4).
// Builds deterministic, anonymized real/bot chat windows for Live#1620 makeBlindPairs() without touching its helpers.

const assert = require('assert');
const { buildRealismWindows, readRealismWindows } = require('../server/ai/viewers/realism-windows');

// Faithful copy of Live#1620 (cc/live-ai-viewers-realism-1220, commit 48c7c3e6) server/ai/viewers/realism.js:
// #1620 is not merged to main yet, so the round-trip uses the exact published makeBlindPairs/judgePrompt/
// scoreBlindAnswers behavior rather than reimplementing only part of it.
const DEFAULT_MAX_LINES = 8;
const DEFAULT_MAX_CHARS = 400;
function clipLines(value, maxLines, maxChars) {
    const lines = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n/) : [];
    const out = [];
    for (const raw of lines) {
        const line = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, maxChars);
        if (!line) continue;
        out.push(line);
        if (out.length >= maxLines) break;
    }
    return out;
}
function seededRandom(seed) {
    let state = (Number(seed) || 0) >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), state | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function makeBlindPairs(windows, { seed = 1, maxLines = DEFAULT_MAX_LINES, maxChars = DEFAULT_MAX_CHARS } = {}) {
    const rng = seededRandom(seed);
    const pairs = [];
    const key = [];
    let n = 0;
    for (const window of Array.isArray(windows) ? windows : []) {
        if (!window || typeof window !== 'object') continue;
        const real = clipLines(window.real, maxLines, maxChars);
        const bot = clipLines(window.bot, maxLines, maxChars);
        if (!real.length || !bot.length) continue;
        n += 1;
        const id = typeof window.id === 'string' && window.id.trim() ? window.id.trim() : `pair-${n}`;
        const realFirst = rng() < 0.5;
        pairs.push(realFirst ? { id, a: real, b: bot } : { id, a: bot, b: real });
        key.push({ id, realSide: realFirst ? 'a' : 'b' });
    }
    return { pairs, key };
}
function judgePrompt(pairs) {
    const list = Array.isArray(pairs) ? pairs : [];
    const out = [
        'You are shown pairs of chat windows. In each pair one window is a real chat from human viewers and the other is written by AI viewers.',
        'For each pair say which window is the real chat: reply with JSON mapping the pair number to "A" or "B".',
        '',
    ];
    list.forEach((pair, i) => {
        out.push(`Pair ${i + 1}`);
        out.push('A:');
        for (const line of Array.isArray(pair && pair.a) ? pair.a : []) out.push(`- ${line}`);
        out.push('B:');
        for (const line of Array.isArray(pair && pair.b) ? pair.b : []) out.push(`- ${line}`);
        out.push('');
    });
    return out.join('\n').trimEnd();
}
function scoreBlindAnswers(key, answers) {
    const entries = Array.isArray(key) ? key : [];
    const picks = answers && typeof answers === 'object' ? answers : {};
    let judged = 0;
    let fooled = 0;
    for (const entry of entries) {
        if (!entry || typeof entry.id !== 'string') continue;
        if (entry.realSide !== 'a' && entry.realSide !== 'b') continue;
        const raw = picks[entry.id];
        if (typeof raw !== 'string') continue;
        const pick = raw.trim().toLowerCase();
        if (pick !== 'a' && pick !== 'b') continue;
        judged += 1;
        if (pick !== entry.realSide) fooled += 1;
    }
    const pct = (part) => (judged ? Math.round((part / judged) * 1000) / 10 : null);
    return {
        pairs: entries.length,
        judged,
        fooled,
        real_correct: judged - fooled,
        realism: pct(fooled),
        judge_accuracy: pct(judged - fooled),
    };
}

function botDummies(count, { withIds = false } = {}) {
    const out = [];
    for (let i = 0; i < count; i += 1) {
        const row = { username: 'joiner', message: `dummy ${i + 1}`, message_type: 'chat', is_ai_viewer: true };
        if (withIds) row.id = 100000 + i;
        out.push(row);
    }
    return out;
}

function humanRow(id, message, extra = {}) {
    return { id, username: 'human', message, message_type: 'chat', source_platform: null, ...extra };
}

function botRow(id, message, extra = {}) {
    return { id, username: 'Sora (AI)', message, message_type: 'chat', source_platform: 'ai', is_ai: true, metadata: { bot: 1, bot_id: id, source: 'ambient' }, ...extra };
}

function realLines(rows, options = {}) {
    const windows = buildRealismWindows([...rows, ...botDummies(rows.length)], {
        windowLines: 1,
        maxWindows: 100,
        ...options,
    });
    return windows.map((window) => window.real[0]);
}

function sideRows(prefix, count, extra = {}) {
    const out = [];
    for (let i = 0; i < count; i += 1) {
        out.push({ username: 'u', message: `${prefix}${i + 1}`, message_type: 'chat', ...extra });
    }
    return out;
}

async function main() {
    // ── Finding 1: verified viewer provenance and eligible human chat lines ──
    const baseExcluded = [
        humanRow(1, 'hello there', { username: 'ann' }),
        humanRow(2, 'second line', { username: 'bob' }),
        botRow(3, 'nice shot'),
        botRow(4, 'what a play'),
    ];
    const excludedRows = [
        { id: 5, username: 'Vibe', message: 'assistant answer', message_type: 'chat', source_platform: 'ai', is_ai: true, frame: { role: 'user', is_ai: true }, metadata: { bot: 1, source: 'vibe-voice' } },
        { id: 6, username: 'Vibe', message: 'username-only assistant', message_type: 'chat', source_platform: 'ai' },
        { id: 7, username: 'Helper', message: 'assistant flag', message_type: 'chat', is_assistant: true, is_ai: true },
        { id: 8, username: 'Helper', message: 'assistant metadata', message_type: 'chat', source_platform: 'ai', metadata: { bot: 1, source: 'vibe-voice' } },
        { id: 9, username: 'Helper', message: 'assistant role', message_type: 'chat', role: 'assistant', is_ai: true },
        { id: 10, username: 'donor', message: 'tip text', message_type: 'donation', source_platform: null },
        { id: 11, username: 'donor', message: 'goal reached', message_type: 'donation', metadata: { kind: 'goal-reached' } },
        { id: 12, username: 'OpenVibe.Live', message: 'system line', message_type: 'system' },
        { id: 13, username: 'mod', message: 'moderation line', message_type: 'moderation' },
        { id: 14, username: 'tts', message: 'tts line', message_type: 'tts', source_platform: 'tips' },
        { id: 15, username: 'news', message: 'news line', message_type: 'news', source_platform: 'news' },
        { id: 16, username: 'gone', message: 'deleted flag', message_type: 'chat', deleted: true },
        { id: 17, username: 'gone', message: 'deleted timestamp', message_type: 'chat', deleted_at: '2026-12-19 10:00:00' },
        { id: 18, username: 'gone', message: 'is_deleted flag', message_type: 'chat', is_deleted: 1 },
        { id: 19, username: 'expired', message: 'expired line', message_type: 'chat', auto_delete_at: '2000-01-01 00:00:00' },
        { id: 20, username: 'filtered', message: 'filtered line', message_type: 'chat', is_filtered: 1 },
        { id: 21, username: 'empty', message: '   \u0000 ', message_type: 'chat' },
        { id: 22, username: 'mystery', message: 'unknown platform', message_type: 'chat', source_platform: 'mystery' },
        { id: 23, username: 'mystery', message: 'unknown origin', message_type: 'chat', origin: 'mystery' },
        { id: 24, username: 'mystery', message: 'ambiguous flag', message_type: 'chat', is_ai: 'maybe' },
        { id: 25, username: 'conflict', message: 'conflicting provenance', message_type: 'chat', source_platform: 'twitch', is_ai: true },
        { id: 26, message: 'no sender identity', message_type: 'chat' },
        { id: 27, username: 'role', message: 'system role', message_type: 'chat', role: 'system' },
    ];
    const verifiedSplit = buildRealismWindows([...baseExcluded, ...excludedRows], { windowLines: 2, maxWindows: 10 });
    assert.deepStrictEqual(verifiedSplit, [{
        id: '1',
        real: ['hello there', 'second line'],
        bot: ['nice shot', 'what a play'],
    }], 'Vibe assistant/donation/system/moderation/deleted/expired/ambiguous rows are excluded from both windows');

    // Each excluded row on its own must not leak into either side.
    function assertExcluded(row) {
        const rows = [
            humanRow(1, 'h one'),
            humanRow(2, 'h two'),
            botRow(3, 'b one'),
            botRow(4, 'b two'),
            { ...row, id: 5 },
        ];
        assert.deepStrictEqual(buildRealismWindows(rows, { windowLines: 2, maxWindows: 10 }), [{
            id: '1', real: ['h one', 'h two'], bot: ['b one', 'b two'],
        }], `excluded row stays out of both windows: ${row.message}`);
    }
    for (const row of excludedRows) assertExcluded(row);

    // Verified viewer-bot variants all land in the bot window.
    function pairedSide(row, side, message, options = {}) {
        const rows = side === 'bot'
            ? [humanRow(1, 'human line'), { ...row, id: 2 }]
            : [{ ...row, id: 1 }, botRow(2, 'bot line')];
        const out = buildRealismWindows(rows, { windowLines: 1, maxWindows: 10, ...options });
        assert.deepStrictEqual(out, [{
            id: '1',
            real: [side === 'real' ? message : 'human line'],
            bot: [side === 'bot' ? message : 'bot line'],
        }], `${side} classification for ${row.username || row.user_id || row.anon_id}: ${message}`);
    }
    const botVariants = [
        [{ username: 'b1', message: 'bot is_ai', message_type: 'chat', is_ai: true }, 'bot is_ai'],
        [{ username: 'b2', message: 'bot viewer flag', message_type: 'chat', is_ai_viewer: true }, 'bot viewer flag'],
        [{ username: 'b3', message: 'bot isBot', message_type: 'chat', isBot: true }, 'bot isBot'],
        [{ username: 'b4', message: 'bot is_bot', message_type: 'chat', is_bot: true }, 'bot is_bot'],
        [{ username: 'b5', message: 'bot fromAi', message_type: 'chat', fromAi: true }, 'bot fromAi'],
        [{ username: 'b6', message: 'bot ai platform', message_type: 'chat', source_platform: 'ai' }, 'bot ai platform'],
        [{ username: 'b7', message: 'bot origin ai', message_type: 'chat', origin: 'ai' }, 'bot origin ai'],
        [{ username: 'b8', message: 'bot kind ai', message_type: 'chat', kind: 'ai' }, 'bot kind ai'],
        [{ username: 'b9', message: 'bot frame ai', message_type: 'chat', frame: { is_ai: true } }, 'bot frame ai'],
        [{ username: 'b10', message: 'bot metadata source', message_type: 'chat', metadata: { bot: 1, source: 'ambient' } }, 'bot metadata source'],
        [{ username: 'b11', message: 'bot metadata json', message_type: 'chat', metadata: '{"bot":1,"bot_id":4,"source":"clone"}' }, 'bot metadata json'],
        [{ username: 'b12', message: 'bot metadata bot_id', message_type: 'chat', metadata: { bot_id: 12 } }, 'bot metadata bot_id'],
        [{ username: 'b13', message: 'bot metadata is_ai', message_type: 'chat', metadata: { is_ai: true } }, 'bot metadata is_ai'],
        [{ username: 'b14', message: 'bot viewer helper', message_type: 'chat', is_viewer_bot: true }, 'bot viewer helper'],
    ];
    for (const [row, message] of botVariants) pairedSide(row, 'bot', message);
    pairedSide({ username: 'SoRa', message: 'bot by name', message_type: 'chat' }, 'bot', 'bot by name', { botNames: [' sOrA '] });
    pairedSide({ username: 'KAI', message: 'bot by name two', message_type: 'chat' }, 'bot', 'bot by name two', { botNames: ['kai'] });
    pairedSide({ username: 'SoRa', message: 'real name is not proof', message_type: 'chat' }, 'real', 'real name is not proof');

    // Verified human viewer chat rows land in the real window.
    const humanVariants = [
        [humanRow(0, 'native human chat', { username: 'ann', user_id: 7 }), 'native human chat'],
        [{ username: 'minimal', message: 'minimal native chat' }, 'minimal native chat'],
        [{ username: '', anon_id: 'anon7', message: 'anonymous chat', message_type: 'chat' }, 'anonymous chat'],
        [{ user_id: 8, message: 'id-only chat', message_type: 'chat' }, 'id-only chat'],
        [{ username: '[Twitch] alice', message: 'relay twitch chat', message_type: 'chat', source_platform: 'twitch' }, 'relay twitch chat'],
        [{ username: '[Kick] bob', message: 'relay kick chat', message_type: 'chat', source_platform: 'kick' }, 'relay kick chat'],
        [{ username: '[YT] cid', message: 'relay youtube chat', message_type: 'chat', source_platform: 'youtube' }, 'relay youtube chat'],
        [{ username: '[RS] robot', message: 'relay rs chat', message_type: 'chat', source_platform: 'rs' }, 'relay rs chat'],
        [{ username: 'camuser', message: 'cam share chat', message_type: 'chat', source_platform: 'cam' }, 'cam share chat'],
        [{ username: 'AI_Human', message: 'name with ai is human', message_type: 'chat', is_ai: false, isBot: false, origin: 'human', kind: 'chat', source_platform: 'twitch' }, 'name with ai is human'],
        [{ username: '[AI] Human', message: 'false string flag is human', message_type: 'chat', is_ai: 'false' }, 'false string flag is human'],
    ];
    for (const [row, message] of humanVariants) pairedSide(row, 'real', message);

    // Existing basic split still works with basic honest rows and bot markers/botNames.
    const numberWords = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'];
    const basicRealRows = [
        { username: 'ann', message: 'basic real one', message_type: 'chat' },
        { username: 'bob', message: 'basic real two', message_type: 'chat' },
        { username: 'sora2', message: 'basic real three', message_type: 'chat' },
        ...numberWords.slice(3).map((word, i) => ({ username: `human${i + 4}`, message: `basic real ${word}`, message_type: 'chat' })),
    ];
    const basicBotRows = [
        { username: 'b1', message: 'basic bot one', message_type: 'chat', isBot: true },
        { username: 'b2', message: 'basic bot two', message_type: 'chat', is_ai: true },
        { username: 'b3', message: 'basic bot three', message_type: 'chat', is_bot: true },
        { username: 'b4', message: 'basic bot four', message_type: 'chat', fromAi: true },
        { username: 'b5', message: 'basic bot five', message_type: 'chat', is_ai_viewer: true },
        { username: 'b6', message: 'basic bot six', message_type: 'chat', source_platform: 'ai' },
        { username: 'b7', message: 'basic bot seven', message_type: 'chat', origin: 'ai' },
        { username: 'b8', message: 'basic bot eight', message_type: 'chat', kind: 'ai' },
        { username: 'b9', message: 'basic bot nine', message_type: 'chat', frame: { is_ai: true } },
        { username: 'SoRa', message: 'basic bot ten', message_type: 'chat' },
        { username: 'KAI', message: 'basic bot eleven', message_type: 'chat' },
    ];
    const basic = buildRealismWindows([...basicRealRows, ...basicBotRows], {
        windowLines: 1,
        maxWindows: 20,
        botNames: [' sOrA ', 'kAi'],
    });
    assert.strictEqual(basic.length, 11);
    for (let i = 0; i < 11; i += 1) {
        assert.deepStrictEqual(basic[i], {
            id: String(i + 1),
            real: [`basic real ${numberWords[i]}`],
            bot: [`basic bot ${numberWords[i]}`],
        });
    }

    // ── Finding 3: anonymous lines, AI label stripping, no handle leaks ──
    const formatted = realLines([
        { username: ' ann ', message: '  hello\n\tworld  ' },
        { username: 'bob', message: 'a\u0000b\u0007c\u001fd\r\ne' },
        { username: 'u'.repeat(60), message: 'long name' },
        { user_id: 7, anon_id: 'anon7', message: 'id only' },
        { username: 'precedence', message: 'from message', text: 'from text' },
        { username: 'fallback', message: null, text: 'from text' },
        { username: 'bodyonly', body: 'from body' },
    ], { maxLineChars: 100 });
    assert.deepStrictEqual(formatted, [
        'hello world',
        'a b c d e',
        'long name',
        'id only',
        'from message',
        'from text',
        'from body',
    ], 'lines are plain message text with control/whitespace collapsed; usernames are never emitted');

    const clippedMessage = '012345678901234567890123456789';
    const clipped = realLines([{ username: 'clip', message: clippedMessage }], { maxLineChars: 20 });
    assert.deepStrictEqual(clipped, [clippedMessage.slice(0, 20)]);
    assert.strictEqual(clipped[0].length, 20);
    const defaultClip = realLines([{ username: 'x', message: 'z'.repeat(500) }]);
    assert.strictEqual(defaultClip[0], 'z'.repeat(120));
    assert.strictEqual(defaultClip[0].length, 120);

    // Labels embedded in message text and own-handle echoes are stripped before clipping.
    const anonRows = [
        humanRow(1, 'plain human one', { username: 'ann' }),
        humanRow(2, 'plain human two', { username: 'AI_Human_42' }),
        humanRow(3, 'plain human three', { username: 'botfan' }),
        humanRow(4, 'plain human four', { username: 'Sora (AI)' }),
        botRow(5, '(AI) nice shot', { username: 'Sora (AI)' }),
        botRow(6, '[AI] what a play', { username: 'AI_Bot_9000' }),
        botRow(7, 'AI: hello there', { username: 'KAI' }),
        botRow(8, 'Sora (AI): labeled line', { username: 'Sora (AI)' }),
    ];
    const anonWindows = buildRealismWindows(anonRows, { windowLines: 1, maxWindows: 20 });
    const anonReal = anonWindows.map((w) => w.real[0]);
    const anonBot = anonWindows.map((w) => w.bot[0]);
    assert.strictEqual(anonWindows.length, 4);
    assert.deepStrictEqual(anonReal, ['plain human one', 'plain human two', 'plain human three', 'plain human four']);
    assert.deepStrictEqual(anonBot, ['nice shot', 'what a play', 'hello there', 'labeled line']);
    const anonJson = JSON.stringify(anonWindows);
    for (const handle of ['ann', 'AI_Human_42', 'botfan', 'Sora', 'KAI', 'AI_Bot_9000', 'joiner']) {
        assert.ok(!anonJson.includes(handle), `built windows never contain handle ${handle}`);
    }
    for (const line of [...anonReal, ...anonBot]) {
        assert.ok(!/\(ai\)|\[ai\]|\bai\s*:|\[ai viewer\]/i.test(line), `built line has no AI label: ${line}`);
    }

    const labelExtra = buildRealismWindows([
        humanRow(1, 'extra human 1', { username: 'ann' }),
        humanRow(2, 'extra human 2', { username: 'bob' }),
        humanRow(3, 'extra human 3', { username: 'AI_Viewer_Human' }),
        botRow(4, '[AI viewer] great moment', { username: 'viewerbot' }),
        botRow(5, 'wow (AI) that was close', { username: 'botfan' }),
        { id: 6, username: 'KAI', message: 'named bot line', message_type: 'chat' },
    ], { windowLines: 1, maxWindows: 20, botNames: ['kai'] });
    assert.deepStrictEqual(labelExtra.map((w) => w.real[0]), ['extra human 1', 'extra human 2', 'extra human 3']);
    assert.deepStrictEqual(labelExtra.map((w) => w.bot[0]), ['great moment', 'wow that was close', 'named bot line']);
    assert.ok(!/\(ai\)|\[ai|\bai\s*:/i.test(JSON.stringify(labelExtra)));
    assert.ok(!JSON.stringify(labelExtra).includes('viewerbot') && !JSON.stringify(labelExtra).includes('botfan'));

    // ── Finding 3: full Live#1620 prompt-to-score round trip with numeric ids ──
    const roundRows = [
        humanRow(1, 'real one', { username: 'ann', stream_id: 700 }),
        humanRow(2, 'real two', { username: 'AI_Human_42', stream_id: 700 }),
        botRow(3, 'bot one', { username: 'Sora (AI)', stream_id: 700 }),
        botRow(4, '(AI) bot two', { username: 'KAI_Bot', stream_id: 700 }),
        humanRow(5, 'real three', { username: 'bob', stream_id: 700 }),
        humanRow(6, 'real four', { username: 'botfan', stream_id: 700 }),
        botRow(7, '[AI] bot three', { username: 'AI_Bot_9000', stream_id: 700 }),
        botRow(8, 'AI: bot four', { username: 'Sora (AI)', stream_id: 700 }),
    ];
    const roundWindows = buildRealismWindows(roundRows, { windowLines: 2, maxWindows: 5 });
    assert.deepStrictEqual(roundWindows, [
        { id: '1', real: ['real one', 'real two'], bot: ['bot one', 'bot two'] },
        { id: '2', real: ['real three', 'real four'], bot: ['bot three', 'bot four'] },
    ]);
    assert.deepStrictEqual(roundWindows.map((w) => w.id), ['1', '2']);
    const blind = makeBlindPairs(roundWindows, { seed: 7 });
    assert.deepStrictEqual(blind.key.map((entry) => entry.id), ['1', '2'], 'makeBlindPairs keeps numeric pair ids');
    assert.strictEqual(blind.pairs.length, 2);
    const prompt = judgePrompt(blind.pairs);
    assert.ok(prompt.includes('Pair 1') && prompt.includes('Pair 2') && prompt.includes('A:') && prompt.includes('B:') && prompt.includes('JSON'));
    assert.ok(!prompt.includes('realSide') && !prompt.includes('real_side'), 'judge prompt never leaks the key');
    for (const text of ['real one', 'real two', 'bot one', 'bot two', 'real three', 'real four', 'bot three', 'bot four']) {
        assert.ok(prompt.includes(text), `judge prompt includes plain line ${text}`);
    }
    for (const handle of ['ann', 'bob', 'AI_Human_42', 'botfan', 'Sora', 'KAI', 'KAI_Bot', 'AI_Bot_9000']) {
        assert.ok(!prompt.includes(handle), `judge prompt never contains handle ${handle}`);
    }
    assert.ok(!/\(ai\)|\[ai\]|\bai\s*:/i.test(prompt), 'judge prompt never contains AI labels');
    const allRealAnswers = Object.fromEntries(blind.key.map(({ id, realSide }) => [id, realSide.toUpperCase()]));
    assert.deepStrictEqual(scoreBlindAnswers(blind.key, allRealAnswers), { pairs: 2, judged: 2, fooled: 0, real_correct: 2, realism: 0, judge_accuracy: 100 });
    const allBotAnswers = Object.fromEntries(blind.key.map(({ id, realSide }) => [id, realSide === 'a' ? 'B' : 'A']));
    assert.deepStrictEqual(scoreBlindAnswers(blind.key, allBotAnswers), { pairs: 2, judged: 2, fooled: 2, real_correct: 0, realism: 100, judge_accuracy: 0 });
    const mixedAnswers = {
        '1': blind.key[0].realSide === 'a' ? 'B' : 'A',
        '2': blind.key[1].realSide.toUpperCase(),
    };
    assert.deepStrictEqual(scoreBlindAnswers(blind.key, mixedAnswers), { pairs: 2, judged: 2, fooled: 1, real_correct: 1, realism: 50, judge_accuracy: 50 });
    assert.strictEqual(scoreBlindAnswers(blind.key, { 'window-1': 'A', 'window-2': 'B' }).judged, 0, 'old window-* keys would not match numeric judge answers');
    assert.strictEqual(scoreBlindAnswers([{ id: 'window-1', realSide: 'a' }], { '1': 'b' }).judged, 0);

    // ── Ordering, bounds, malformed rows ──
    const skipped = realLines([
        null,
        undefined,
        42,
        'nope',
        [],
        {},
        { username: 'empty', message: '   ', message_type: 'chat' },
        { username: 'empty2', message: '\u0000\u0001', message_type: 'chat' },
        { username: 'object', message: { bad: true }, message_type: 'chat' },
        { username: 'deleted1', message: 'gone', message_type: 'chat', deleted: true },
        { username: 'deleted2', message: 'gone', message_type: 'chat', is_deleted: 1 },
        { username: 'deleted3', message: 'gone', message_type: 'chat', deleted_at: '2026-12-19 10:00:00' },
        { username: 'expired', message: 'gone', message_type: 'chat', auto_delete_at: '2000-01-01 00:00:00' },
        { username: 'future', message: 'kept future', message_type: 'chat', auto_delete_at: '2999-01-01 00:00:00' },
        { username: 'kept', message: 'first', message_type: 'chat' },
        { username: 'kept2', text: 'second', message_type: 'chat' },
    ]);
    assert.deepStrictEqual(skipped, ['kept future', 'first', 'second']);

    const rowsWithIds = [
        { id: 10, username: 'u', message: 'ten', message_type: 'chat' },
        { id: 2, username: 'u', message: 'two', message_type: 'chat' },
        { id: 1, username: 'u', message: 'one', message_type: 'chat' },
    ];
    const ordered = buildRealismWindows([...rowsWithIds, ...botDummies(3, { withIds: true })], {
        windowLines: 1,
        maxWindows: 10,
    });
    assert.deepStrictEqual(ordered.map((w) => w.real[0]), ['one', 'two', 'ten']);

    const stringIds = [
        { id: '10', username: 'u', message: 'ten', message_type: 'chat' },
        { id: '2', username: 'u', message: 'two', message_type: 'chat' },
        { id: '1', username: 'u', message: 'one', message_type: 'chat' },
    ];
    const orderedStrings = buildRealismWindows([...stringIds, ...botDummies(3, { withIds: true })], {
        windowLines: 1,
        maxWindows: 10,
    });
    assert.deepStrictEqual(orderedStrings.map((w) => w.real[0]), ['one', 'two', 'ten']);

    const inputOrder = [
        { username: 'u', message: 'a', message_type: 'chat' },
        { username: 'u', message: 'b', message_type: 'chat' },
        { username: 'u', message: 'c', message_type: 'chat' },
    ];
    const preserved = buildRealismWindows([...inputOrder, ...botDummies(3)], { windowLines: 1, maxWindows: 10 });
    assert.deepStrictEqual(preserved.map((w) => w.real[0]), ['a', 'b', 'c']);

    const maxWindowRows = [
        ...sideRows('r', 10),
        ...sideRows('b', 10, { is_ai_viewer: true }),
    ];
    const newestTwo = buildRealismWindows(maxWindowRows, { windowLines: 2, maxWindows: 2 });
    assert.deepStrictEqual(newestTwo, [
        { id: '1', real: ['r7', 'r8'], bot: ['b7', 'b8'] },
        { id: '2', real: ['r9', 'r10'], bot: ['b9', 'b10'] },
    ]);

    const maxDefault = buildRealismWindows([
        ...sideRows('r', 22),
        ...sideRows('b', 22, { is_ai_viewer: true }),
    ], { windowLines: 2 });
    assert.strictEqual(maxDefault.length, 10);
    assert.deepStrictEqual(maxDefault[0].real, ['r3', 'r4']);
    assert.deepStrictEqual(maxDefault[9].real, ['r21', 'r22']);
    assert.strictEqual(maxDefault[0].id, '1');
    assert.strictEqual(maxDefault[9].id, '10');

    const alternating = [];
    for (let id = 1; id <= 8; id += 1) {
        if (id % 2 === 1) alternating.push({ id, username: 'u', message: `r${id}`, message_type: 'chat' });
        else alternating.push({ id, username: 'u', message: `b${id}`, message_type: 'chat', is_ai_viewer: true });
    }
    const lastFour = buildRealismWindows(alternating, { windowLines: 2, maxRows: 4 });
    assert.deepStrictEqual(lastFour, [
        { id: '1', real: ['r5', 'r7'], bot: ['b6', 'b8'] },
    ]);

    const noIdsSlice = buildRealismWindows([
        { username: 'u', message: 'a', message_type: 'chat' },
        { username: 'joiner', message: 'dummy 1', message_type: 'chat', is_ai_viewer: true },
        { username: 'joiner', message: 'dummy 2', message_type: 'chat', is_ai_viewer: true },
        { username: 'u', message: 'b', message_type: 'chat' },
    ], { windowLines: 1, maxRows: 2 });
    assert.deepStrictEqual(noIdsSlice, [
        { id: '1', real: ['b'], bot: ['dummy 2'] },
    ]);

    // Chunking: full windows only, older partial group dropped, newest complete windows in chronological order.
    const chunkEdges = buildRealismWindows([
        ...sideRows('r', 5),
        ...sideRows('b', 5, { is_ai_viewer: true }),
    ], { windowLines: 2 });
    assert.deepStrictEqual(chunkEdges, [
        { id: '1', real: ['r2', 'r3'], bot: ['b2', 'b3'] },
        { id: '2', real: ['r4', 'r5'], bot: ['b4', 'b5'] },
    ]);

    // ── Finding 2: comparable pairing within one broadcast/stream, never cross-broadcast ──
    const streamHuman = (id, streamId, message, extra = {}) => humanRow(id, message, { stream_id: streamId, ...extra });
    const streamBot = (id, streamId, message, extra = {}) => botRow(id, message, { stream_id: streamId, ...extra });

    // Unequal real/bot counts within one broadcast.
    const unequal = buildRealismWindows([
        streamHuman(1, 10, 'r1'),
        streamHuman(2, 10, 'r2'),
        streamHuman(3, 10, 'r3'),
        streamHuman(4, 10, 'r4'),
        streamHuman(5, 10, 'r5'),
        streamBot(6, 10, 'b1'),
        streamBot(7, 10, 'b2'),
        streamBot(8, 10, 'b3'),
    ], { windowLines: 2 });
    assert.deepStrictEqual(unequal, [
        { id: '1', real: ['r2', 'r3'], bot: ['b2', 'b3'] },
    ]);

    // Partial windows under windowLines on either side produce nothing.
    const partialRows = (realCount, botCount, streamId = 11) => {
        const rows = [];
        for (let i = 0; i < realCount; i += 1) rows.push(streamHuman(rows.length + 1, streamId, `hr${i + 1}`));
        for (let i = 0; i < botCount; i += 1) rows.push(streamBot(rows.length + 1, streamId, `hb${i + 1}`));
        return rows;
    };
    assert.deepStrictEqual(buildRealismWindows(partialRows(2, 5), { windowLines: 3 }), []);
    assert.deepStrictEqual(buildRealismWindows(partialRows(5, 1), { windowLines: 2 }), []);
    assert.deepStrictEqual(buildRealismWindows(partialRows(3, 3), { windowLines: 4 }), []);

    // Bot-only current broadcast + real-only older broadcast must not pair across broadcasts.
    const noCross = buildRealismWindows([
        streamHuman(1, 20, 'old human 1'),
        streamHuman(2, 20, 'old human 2'),
        streamBot(3, 21, 'new bot 1'),
        streamBot(4, 21, 'new bot 2'),
    ], { windowLines: 2 });
    assert.deepStrictEqual(noCross, [], 'bot-only current + real-only older produces zero pairs');
    const noCrossReverse = buildRealismWindows([
        streamBot(1, 22, 'old bot 1'),
        streamBot(2, 22, 'old bot 2'),
        streamHuman(3, 23, 'new human 1'),
        streamHuman(4, 23, 'new human 2'),
    ], { windowLines: 2 });
    assert.deepStrictEqual(noCrossReverse, [], 'real-only current + bot-only older produces zero pairs');

    // Real+bot current broadcast plus an older complete broadcast returns only current pairs.
    const currentOnly = buildRealismWindows([
        streamHuman(1, 30, 'old human 1'),
        streamHuman(2, 30, 'old human 2'),
        streamBot(3, 30, 'old bot 1'),
        streamBot(4, 30, 'old bot 2'),
        streamHuman(5, 31, 'cur human 1'),
        streamHuman(6, 31, 'cur human 2'),
        streamBot(7, 31, 'cur bot 1'),
        streamBot(8, 31, 'cur bot 2'),
    ], { windowLines: 2 });
    assert.deepStrictEqual(currentOnly, [
        { id: '1', real: ['cur human 1', 'cur human 2'], bot: ['cur bot 1', 'cur bot 2'] },
    ], 'older broadcast is never mixed into current pairs');

    // Interleaved rows across streams are grouped by stream before windowing.
    const interleaved = buildRealismWindows([
        streamHuman(1, 40, 'old40 human 1'),
        streamBot(2, 40, 'old40 bot 1'),
        streamHuman(3, 41, 'i41 human 1'),
        streamHuman(4, 40, 'old40 human 2'),
        streamBot(5, 41, 'i41 bot 1'),
        streamHuman(6, 41, 'i41 human 2'),
        streamBot(7, 40, 'old40 bot 2'),
        streamBot(8, 41, 'i41 bot 2'),
    ], { windowLines: 2 });
    assert.deepStrictEqual(interleaved, [
        { id: '1', real: ['i41 human 1', 'i41 human 2'], bot: ['i41 bot 1', 'i41 bot 2'] },
    ]);

    // Null/missing stream ids form one deterministic group and never mix with explicit ids.
    const missingPair = buildRealismWindows([
        { id: 1, username: 'h', message: 'missing human 1', message_type: 'chat', stream_id: null },
        { id: 2, username: 'h', message: 'missing human 2', message_type: 'chat' },
        { id: 3, username: 'b', message: 'missing bot 1', message_type: 'chat', is_ai_viewer: true, stream_id: '' },
        { id: 4, username: 'b', message: 'missing bot 2', message_type: 'chat', is_ai_viewer: true, stream_id: null },
    ], { windowLines: 2 });
    assert.deepStrictEqual(missingPair, [{ id: '1', real: ['missing human 1', 'missing human 2'], bot: ['missing bot 1', 'missing bot 2'] }]);
    assert.deepStrictEqual(buildRealismWindows([
        streamHuman(1, 50, 'explicit human 1'),
        streamHuman(2, 50, 'explicit human 2'),
        { id: 3, username: 'b', message: 'no-id bot 1', message_type: 'chat', is_ai_viewer: true },
        { id: 4, username: 'b', message: 'no-id bot 2', message_type: 'chat', is_ai_viewer: true },
    ], { windowLines: 2 }), [], 'explicit stream ids never silently mix with missing ids');
    assert.deepStrictEqual(buildRealismWindows([
        { id: 1, username: 'h', message: 'no-id human 1', message_type: 'chat' },
        { id: 2, username: 'h', message: 'no-id human 2', message_type: 'chat' },
        streamBot(3, 51, 'explicit bot 1'),
        streamBot(4, 51, 'explicit bot 2'),
    ], { windowLines: 2 }), [], 'missing ids never silently mix with an explicit stream id');

    // Distinct explicit stream ids never mix, and null/id aliases stay deterministic.
    assert.deepStrictEqual(buildRealismWindows([
        streamHuman(1, 52, 'human 52 1'),
        streamHuman(2, 52, 'human 52 2'),
        streamBot(3, 53, 'bot 53 1'),
        streamBot(4, 53, 'bot 53 2'),
    ], { windowLines: 2 }), [], 'two different explicit stream ids cannot pair');

    const aliasPair = buildRealismWindows([
        { id: 1, username: 'h', message: 'alias human 1', message_type: 'chat', broadcast_id: 'b77' },
        { id: 2, username: 'h', message: 'alias human 2', message_type: 'chat', broadcast_id: 'b77' },
        { id: 3, username: 'b', message: 'alias bot 1', message_type: 'chat', is_ai_viewer: true, broadcast_id: 'b77' },
        { id: 4, username: 'b', message: 'alias bot 2', message_type: 'chat', is_ai_viewer: true, broadcast_id: 'b77' },
    ], { windowLines: 2 });
    assert.deepStrictEqual(aliasPair, [{ id: '1', real: ['alias human 1', 'alias human 2'], bot: ['alias bot 1', 'alias bot 2'] }]);
    const aliasCamel = buildRealismWindows([
        { id: 1, username: 'h', message: 'camel human 1', message_type: 'chat', streamId: 78 },
        { id: 2, username: 'h', message: 'camel human 2', message_type: 'chat', streamId: 78 },
        { id: 3, username: 'b', message: 'camel bot 1', message_type: 'chat', is_ai_viewer: true, broadcastId: '78' },
        { id: 4, username: 'b', message: 'camel bot 2', message_type: 'chat', is_ai_viewer: true, broadcastId: '78' },
    ], { windowLines: 2 });
    assert.deepStrictEqual(aliasCamel, [{ id: '1', real: ['camel human 1', 'camel human 2'], bot: ['camel bot 1', 'camel bot 2'] }]);
    assert.deepStrictEqual(buildRealismWindows([
        { id: 1, username: 'h', message: 'ch5 human 1', message_type: 'chat', channel_id: 5 },
        { id: 2, username: 'h', message: 'ch5 human 2', message_type: 'chat', channel_id: 5 },
        { id: 3, username: 'b', message: 'ch6 bot 1', message_type: 'chat', is_ai_viewer: true, channel_id: 6 },
        { id: 4, username: 'b', message: 'ch6 bot 2', message_type: 'chat', is_ai_viewer: true, channel_id: 6 },
    ], { windowLines: 2 }), [], 'distinct channel fallback ids never mix');

    // Newest broadcast chosen by timestamp when rows have no numeric ids.
    const timeOrdered = buildRealismWindows([
        { stream_id: 60, username: 'h', message: 'old time human 1', message_type: 'chat', timestamp: '2026-12-19 10:00:00' },
        { stream_id: 60, username: 'h', message: 'old time human 2', message_type: 'chat', timestamp: '2026-12-19 10:00:01' },
        { stream_id: 60, username: 'b', message: 'old time bot 1', message_type: 'chat', is_ai_viewer: true, timestamp: '2026-12-19 10:00:02' },
        { stream_id: 60, username: 'b', message: 'old time bot 2', message_type: 'chat', is_ai_viewer: true, timestamp: '2026-12-19 10:00:03' },
        { stream_id: 61, username: 'h', message: 'new time human 1', message_type: 'chat', timestamp: '2026-12-20 10:00:00' },
        { stream_id: 61, username: 'h', message: 'new time human 2', message_type: 'chat', timestamp: '2026-12-20 10:00:01' },
        { stream_id: 61, username: 'b', message: 'new time bot 1', message_type: 'chat', is_ai_viewer: true, timestamp: '2026-12-20 10:00:02' },
        { stream_id: 61, username: 'b', message: 'new time bot 2', message_type: 'chat', is_ai_viewer: true, timestamp: '2026-12-20 10:00:03' },
    ], { windowLines: 2 });
    assert.deepStrictEqual(timeOrdered, [
        { id: '1', real: ['new time human 1', 'new time human 2'], bot: ['new time bot 1', 'new time bot 2'] },
    ]);

    // maxWindows bound inside a broadcast.
    const manyWindows = buildRealismWindows([
        ...Array.from({ length: 6 }, (_, i) => streamHuman(i + 1, 62, `mw human ${i + 1}`)),
        ...Array.from({ length: 6 }, (_, i) => streamBot(i + 7, 62, `mw bot ${i + 1}`)),
    ], { windowLines: 1, maxWindows: 2 });
    assert.deepStrictEqual(manyWindows, [
        { id: '1', real: ['mw human 5'], bot: ['mw bot 5'] },
        { id: '2', real: ['mw human 6'], bot: ['mw bot 6'] },
    ]);

    // windowLines behaviour: default 8, explicit size.
    const defaultEight = buildRealismWindows([
        ...sideRows('r', 15),
        ...sideRows('b', 15, { is_ai_viewer: true }),
    ]);
    assert.strictEqual(defaultEight.length, 1);
    assert.deepStrictEqual(defaultEight[0].real, [8, 9, 10, 11, 12, 13, 14, 15].map((n) => `r${n}`));
    assert.deepStrictEqual(defaultEight[0].bot, [8, 9, 10, 11, 12, 13, 14, 15].map((n) => `b${n}`));

    const sizeThree = buildRealismWindows([
        ...sideRows('r', 7),
        ...sideRows('b', 7, { is_ai_viewer: true }),
    ], { windowLines: 3 });
    assert.deepStrictEqual(sizeThree, [
        { id: '1', real: ['r2', 'r3', 'r4'], bot: ['b2', 'b3', 'b4'] },
        { id: '2', real: ['r5', 'r6', 'r7'], bot: ['b5', 'b6', 'b7'] },
    ]);

    // No real or no bot full window -> [].
    assert.deepStrictEqual(buildRealismWindows(sideRows('r', 10), { windowLines: 2 }), []);
    assert.deepStrictEqual(buildRealismWindows(sideRows('b', 10, { is_ai_viewer: true }), { windowLines: 2 }), []);
    assert.deepStrictEqual(buildRealismWindows([], { windowLines: 1 }), []);

    // Malformed inputs never throw.
    for (const bad of [null, undefined, 'x', 42, {}, { length: 3 }, [], [null, undefined, 7, 'str', [], {}]]) {
        let out;
        assert.doesNotThrow(() => { out = buildRealismWindows(bad); });
        assert.ok(Array.isArray(out));
    }
    const oddOptions = [
        null,
        undefined,
        'bad',
        42,
        [],
        { windowLines: 0, maxWindows: -1, maxRows: null, maxLineChars: Infinity, botNames: 'bad' },
        { windowLines: '2', maxWindows: '2', maxRows: '4', maxLineChars: '20', botNames: [null, 7, { x: 1 }] },
        { windowLines: 1e9, maxWindows: 1e9, maxRows: 1e9, maxLineChars: 1e9, botNames: new Array(50).fill('Joiner') },
    ];
    for (const options of oddOptions) {
        let out;
        assert.doesNotThrow(() => { out = buildRealismWindows([...sideRows('r', 6), ...sideRows('b', 6, { is_ai_viewer: true })], options); });
        assert.ok(Array.isArray(out));
        for (const window of out) {
            assert.ok(window.real.length <= 8 && window.bot.length <= 8);
            for (const line of [...window.real, ...window.bot]) assert.strictEqual(typeof line, 'string');
        }
    }
    const throwingRow = {};
    Object.defineProperty(throwingRow, 'username', { get() { throw new Error('boom'); } });
    let afterThrow;
    assert.doesNotThrow(() => { afterThrow = buildRealismWindows([...sideRows('r', 2), throwingRow, ...sideRows('b', 2, { is_ai_viewer: true })], { windowLines: 1 }); });
    assert.ok(Array.isArray(afterThrow));

    // Deterministic IDs and shape matching Live#1620 makeBlindPairs() input: [{ id, real, bot }].
    const shapeRows = [
        ...sideRows('r', 10),
        ...sideRows('b', 10, { is_ai_viewer: true }),
    ];
    const shapeOptions = { windowLines: 4, maxWindows: 2, maxLineChars: 60 };
    const firstShape = buildRealismWindows(shapeRows, shapeOptions);
    const secondShape = buildRealismWindows(shapeRows, shapeOptions);
    assert.deepStrictEqual(firstShape, secondShape);
    assert.strictEqual(firstShape.length, 2);
    firstShape.forEach((window, index) => {
        assert.deepStrictEqual(Object.keys(window).sort(), ['bot', 'id', 'real']);
        assert.strictEqual(window.id, String(index + 1));
        assert.ok(Array.isArray(window.real) && window.real.length === 4);
        assert.ok(Array.isArray(window.bot) && window.bot.length === 4);
        for (const line of [...window.real, ...window.bot]) {
            assert.strictEqual(typeof line, 'string');
            assert.ok(line.length > 0 && line.length <= 60);
        }
    });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(firstShape)), firstShape);

    // ── Finding 4: fresh still-visible reads, no stale cache on outage ──
    // readRealismWindows with an injected reader: args, limit, failure, non-array, missing channel.
    const readRows = [
        { id: 1, username: 'ann', message: 'hello', message_type: 'chat' },
        { id: 2, username: 'bob', message: 'yo', message_type: 'chat' },
        { id: 3, username: 'Sora (AI)', message: 'nice', message_type: 'chat' },
        { id: 4, username: 'Sora (AI)', message: 'wow', message_type: 'chat' },
    ];
    const calls = [];
    const reader = async (...args) => {
        calls.push(args);
        return readRows;
    };
    const expectedRead = [{
        id: '1',
        real: ['hello', 'yo'],
        bot: ['nice', 'wow'],
    }];
    const readResult = await readRealismWindows(9001, {
        readMessages: reader,
        botNames: ['sora (ai)'],
        windowLines: 2,
        maxRows: 200,
    });
    assert.deepStrictEqual(readResult, expectedRead);
    assert.deepStrictEqual(calls.pop(), [9001, { limit: 200 }]);

    const defaultLimitResult = await readRealismWindows(9001, {
        readMessages: reader,
        botNames: ['sora (ai)'],
        windowLines: 2,
    });
    assert.deepStrictEqual(defaultLimitResult, expectedRead);
    assert.deepStrictEqual(calls.pop(), [9001, { limit: 500 }]);

    await readRealismWindows(9001, { readMessages: reader, maxRows: 900 });
    assert.deepStrictEqual(calls.pop(), [9001, { limit: 500 }]);

    await readRealismWindows(9001, { readMessages: reader, maxRows: 123 });
    assert.deepStrictEqual(calls.pop(), [9001, { limit: 123 }]);

    const stringIdResult = await readRealismWindows('9002', {
        readMessages: reader,
        botNames: ['sora (ai)'],
        windowLines: 2,
        maxRows: 10,
    });
    assert.deepStrictEqual(stringIdResult, expectedRead);
    assert.deepStrictEqual(calls.pop(), ['9002', { limit: 10 }]);

    // Injected rows get the same visibility/provenance filter.
    const injectedFiltered = await readRealismWindows(9003, {
        readMessages: async () => ([
            { id: 1, username: 'ann', message: 'kept real', message_type: 'chat' },
            { id: 2, username: 'donor', message: 'tip', message_type: 'donation' },
            { id: 3, username: 'Vibe', message: 'assistant', message_type: 'chat', source_platform: 'ai', is_ai: true, metadata: { bot: 1, source: 'vibe-voice' } },
            { id: 4, username: 'deleted', message: 'gone', message_type: 'chat', deleted: true },
            { id: 5, username: 'expired', message: 'gone', message_type: 'chat', auto_delete_at: '2000-01-01 00:00:00' },
            { id: 6, username: 'bot', message: 'kept bot', message_type: 'chat', is_ai_viewer: true },
            { id: 7, username: 'amb', message: 'mystery', message_type: 'chat', source_platform: 'mystery' },
        ]),
        windowLines: 1,
    });
    assert.deepStrictEqual(injectedFiltered, [{ id: '1', real: ['kept real'], bot: ['kept bot'] }]);

    const throwingReader = async () => { throw new Error('read failed'); };
    assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: throwingReader, windowLines: 2 }), []);
    const syncThrowingReader = () => { throw new Error('sync failed'); };
    assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: syncThrowingReader, windowLines: 2 }), []);
    for (const badReturn of [null, undefined, {}, { messages: [] }, 'rows', 42]) {
        const badReader = async () => badReturn;
        assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: badReader, windowLines: 1 }), []);
    }
    assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: 42, windowLines: 1 }), []);

    let called = false;
    const spyReader = async () => { called = true; return readRows; };
    for (const badChannel of [undefined, null, 0, -5, 'abc', '', NaN, 1.5, {}]) {
        assert.deepStrictEqual(await readRealismWindows(badChannel, { readMessages: spyReader, windowLines: 1 }), []);
    }
    assert.strictEqual(called, false);
    assert.deepStrictEqual(await readRealismWindows(), []);
    assert.deepStrictEqual(await readRealismWindows(0, null), []);
    assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: async () => 'nope' }), []);

    // Default reader: direct uncached Chat read, fresh rows, deleted/expired filtering, failures answer [].
    const chatClient = require('../server/chat/chat-client');
    const chatReads = require('../server/chat/chat-reads');
    const originalReadMessages = chatClient.readMessages;
    const originalChannelMessages = chatReads.channelMessages;
    let staleCacheCalls = 0;
    let defaultReadCalls = [];
    let serverRows = [];
    const expiredAt = '2000-01-01 00:00:00';
    const futureAt = '2999-01-01 00:00:00';
    try {
        chatReads.channelMessages = async () => {
            staleCacheCalls += 1;
            return [{ id: 999, username: 'stale', message: 'stale deleted line', message_type: 'chat' }];
        };
        chatClient.readMessages = async (params) => {
            defaultReadCalls.push(params);
            return { messages: serverRows.slice() }; // Chat answers newest-first
        };

        serverRows = [
            botRow(26, '(AI) bot new', { stream_id: 300 }),
            humanRow(25, 'newest fresh', { stream_id: 300 }),
            botRow(24, 'bot old', { stream_id: 300 }),
            humanRow(23, 'deleted line', { stream_id: 300, is_deleted: 1 }),
            humanRow(22, 'expiring later', { stream_id: 300, auto_delete_at: futureAt }),
            humanRow(21, 'already expired', { stream_id: 300, auto_delete_at: expiredAt }),
            humanRow(20, 'donation line', { stream_id: 300, message_type: 'donation' }),
        ];
        const firstFresh = await readRealismWindows(9001, { windowLines: 2, maxRows: 50 });
        assert.deepStrictEqual(firstFresh, [{
            id: '1',
            real: ['expiring later', 'newest fresh'],
            bot: ['bot old', 'bot new'],
        }]);
        assert.strictEqual(staleCacheCalls, 0, 'default reader never uses chat-reads cached channelMessages');
        assert.strictEqual(defaultReadCalls.length, 1);
        assert.deepStrictEqual(defaultReadCalls[0], { channel_user_id: 9001, limit: 50, types: ['chat'] });
        assert.ok(!JSON.stringify(firstFresh).includes('deleted line'));
        assert.ok(!JSON.stringify(firstFresh).includes('already expired'));
        assert.ok(!JSON.stringify(firstFresh).includes('donation line'));

        // Time/id progresses: the previously visible row expires/deletes, new rows arrive; fresh call returns current rows.
        serverRows = [
            botRow(30, '(AI) bot newest', { stream_id: 300 }),
            humanRow(29, 'fresh after deletion', { stream_id: 300 }),
            botRow(28, 'bot middle', { stream_id: 300 }),
            humanRow(27, 'newest fresh', { stream_id: 300 }),
            humanRow(22, 'expiring later', { stream_id: 300, auto_delete_at: expiredAt }),
            humanRow(23, 'deleted line', { stream_id: 300, deleted: true }),
        ];
        const secondFresh = await readRealismWindows(9001, { windowLines: 2, maxRows: 50 });
        assert.strictEqual(defaultReadCalls.length, 2, 'a fresh read happens on every call (no cache/TTL reuse)');
        assert.deepStrictEqual(secondFresh, [{
            id: '1',
            real: ['newest fresh', 'fresh after deletion'],
            bot: ['bot middle', 'bot newest'],
        }]);
        assert.ok(!JSON.stringify(secondFresh).includes('expiring later'));
        assert.ok(!JSON.stringify(secondFresh).includes('deleted line'));
        assert.strictEqual(staleCacheCalls, 0);

        // Outages after a good read answer [] — never the last good rows, deleted lines or stale cache.
        chatClient.readMessages = async (params) => { defaultReadCalls.push(params); return null; };
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), []);
        chatClient.readMessages = async () => { throw new Error('Chat down'); };
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), []);
        chatClient.readMessages = async () => ({ ok: false });
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), []);
        chatClient.readMessages = async () => ({ messages: 'not-an-array' });
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), []);
        assert.strictEqual(staleCacheCalls, 0, 'aggregate outage never falls back to the cached reader');

        // Default read passes the bounded limit to Chat.
        chatClient.readMessages = async (params) => { defaultReadCalls.push(params); return { messages: [] }; };
        await readRealismWindows(9001, { maxRows: 900 });
        assert.deepStrictEqual(defaultReadCalls.pop(), { channel_user_id: 9001, limit: 500, types: ['chat'] });
        await readRealismWindows(9001, { maxRows: 123 });
        assert.deepStrictEqual(defaultReadCalls.pop(), { channel_user_id: 9001, limit: 123, types: ['chat'] });
        await readRealismWindows('9002', {});
        assert.deepStrictEqual(defaultReadCalls.pop(), { channel_user_id: 9002, limit: 500, types: ['chat'] });

        // Chat's newest-first rows without ids are reversed to chronological order by the default reader.
        chatClient.readMessages = async () => ({ messages: [
            { username: 'b', message: 'newest bot', message_type: 'chat', is_ai_viewer: true },
            { username: 'h', message: 'newest human', message_type: 'chat' },
            { username: 'b', message: 'oldest bot', message_type: 'chat', is_ai_viewer: true },
            { username: 'h', message: 'oldest human', message_type: 'chat' },
        ] });
        assert.deepStrictEqual(await readRealismWindows(9004, { windowLines: 2 }), [{
            id: '1',
            real: ['oldest human', 'newest human'],
            bot: ['oldest bot', 'newest bot'],
        }]);
    } finally {
        chatClient.readMessages = originalReadMessages;
        chatReads.channelMessages = originalChannelMessages;
    }

    console.log('ai viewers realism windows: all checks passed');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
