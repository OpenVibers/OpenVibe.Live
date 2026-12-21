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

const DEFAULT_TIME = '2026-12-20 12:00:00';

function withRowDefaults(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    return { stream_id: 1, timestamp: DEFAULT_TIME, ...row };
}

function botDummies(count, { withIds = false } = {}) {
    const out = [];
    for (let i = 0; i < count; i += 1) {
        const row = {
            username: 'joiner', message: `dummy ${i + 1}`, message_type: 'chat', is_ai_viewer: true,
            stream_id: 1, timestamp: DEFAULT_TIME,
        };
        if (withIds) row.id = 100000 + i;
        out.push(row);
    }
    return out;
}

function humanRow(id, message, extra = {}) {
    return {
        id, username: 'human_account', message, message_type: 'chat', source_platform: null,
        stream_id: 1, timestamp: DEFAULT_TIME, ...extra,
    };
}

function botRow(id, message, extra = {}) {
    return {
        id, username: 'Sora (AI)', message, message_type: 'chat', source_platform: 'ai', is_ai: true,
        metadata: { bot: 1, bot_id: id, source: 'ambient' }, stream_id: 1, timestamp: DEFAULT_TIME, ...extra,
    };
}

function realLines(rows, options = {}) {
    const windows = buildRealismWindows([...rows.map(withRowDefaults), ...botDummies(rows.length)], {
        windowLines: 1,
        maxWindows: 100,
        ...options,
    });
    return windows.map((window) => window.real[0]);
}

function sideRows(prefix, count, extra = {}) {
    const out = [];
    for (let i = 0; i < count; i += 1) {
        out.push({
            username: 'u', message: `${prefix}${i + 1}`, message_type: 'chat',
            stream_id: 1, timestamp: DEFAULT_TIME, ...extra,
        });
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
        { id: 28, username: '[Twitch] bot_relay', message: 'relayed bot viewer conflict', message_type: 'chat', source_platform: 'twitch', is_ai_viewer: true },
        { id: 29, username: '[Mystery] relay', message: 'ambiguous relay platform', message_type: 'chat', source_platform: 'mystery' },
        { id: 30, username: 'conflict2', message: 'human relay plus metadata bot', message_type: 'chat', source_platform: 'kick', metadata: { bot: 1, source: 'ambient' } },
    ];
    const verifiedSplit = buildRealismWindows([...baseExcluded, ...excludedRows.map(withRowDefaults)], { windowLines: 2, maxWindows: 10 });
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
            { ...withRowDefaults(row), id: 5 },
        ];
        assert.deepStrictEqual(buildRealismWindows(rows, { windowLines: 2, maxWindows: 10 }), [{
            id: '1', real: ['h one', 'h two'], bot: ['b one', 'b two'],
        }], `excluded row stays out of both windows: ${row.message}`);
    }
    for (const row of excludedRows) assertExcluded(row);

    // Verified viewer-bot variants all land in the bot window.
    function pairedSide(row, side, message, options = {}) {
        const rowWithId = { ...withRowDefaults(row), id: side === 'bot' ? 2 : 1 };
        const rows = side === 'bot'
            ? [humanRow(1, 'human line'), rowWithId]
            : [rowWithId, botRow(2, 'bot line')];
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
    pairedSide({ username: '[Twitch] relay_bot', message: 'relayed verified bot', message_type: 'chat', is_ai_viewer: true }, 'bot', 'relayed verified bot');
    pairedSide({ username: '[Kick] sora3', message: 'relayed ai origin bot', message_type: 'chat', origin: 'ai' }, 'bot', 'relayed ai origin bot');
    // Finding 1: a configured botNames username match alone NEVER makes a row a bot; native and relay human
    // rows sharing a bot name stay real, while explicit verified AI origin still makes a bot.
    pairedSide({ username: 'SoRa', message: 'shares bot name', message_type: 'chat' }, 'real', 'shares bot name', { botNames: [' sOrA '] });
    pairedSide({ username: 'KAI', message: 'shares bot name two', message_type: 'chat' }, 'real', 'shares bot name two', { botNames: ['kai'] });
    pairedSide({ username: 'SoRa', message: 'relayhuman shares bot name', message_type: 'chat', source_platform: 'twitch' }, 'real', 'relayhuman shares bot name', { botNames: ['sora'] });
    pairedSide({ username: 'SoRa', message: 'verified bot by name', message_type: 'chat', is_ai_viewer: true, source_platform: 'ai' }, 'bot', 'verified bot by name', { botNames: ['sora'] });
    pairedSide({ username: 'SoRa', message: 'real name is not proof', message_type: 'chat' }, 'real', 'real name is not proof');

    // Verified human viewer chat rows land in the real window.
    const humanVariants = [
        [humanRow(0, 'native human chat', { username: 'ann', user_id: 7 }), 'native human chat'],
        [{ username: 'minimal', message: 'simple native chat' }, 'simple native chat'],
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
        { username: 'SoRa', message: 'basic bot ten', message_type: 'chat', is_ai_viewer: true, source_platform: 'ai' },
        { username: 'KAI', message: 'basic bot eleven', message_type: 'chat', is_ai_viewer: true, source_platform: 'ai' },
    ];
    const basic = buildRealismWindows([...basicRealRows.map(withRowDefaults), ...basicBotRows.map(withRowDefaults)], {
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
        withRowDefaults({ id: 6, username: 'KAI', message: 'named bot line', message_type: 'chat', is_ai_viewer: true }),
    ], { windowLines: 1, maxWindows: 20, botNames: ['kai'] });
    assert.deepStrictEqual(labelExtra.map((w) => w.real[0]), ['extra human 1', 'extra human 2', 'extra human 3']);
    assert.deepStrictEqual(labelExtra.map((w) => w.bot[0]), ['great moment', 'wow that was close', 'named bot line']);
    assert.ok(!/\(ai\)|\[ai|\bai\s*:/i.test(JSON.stringify(labelExtra)));
    assert.ok(!JSON.stringify(labelExtra).includes('viewerbot') && !JSON.stringify(labelExtra).includes('botfan'));

    // Finding 3: inline handles, mentions, relay tags and AI labels never reach the blind judge.
    const inlineRows = [
        humanRow(1, 'hey @alice, nice shot!', { username: 'alice' }),
        humanRow(2, 'hey @bob_2 check this', { username: 'bob' }),
        humanRow(3, 'alice: hi there', { username: 'bob_2' }),
        humanRow(4, 'reply to alice please', { username: 'ann' }),
        humanRow(5, '[twitch] alice_1: hello relay', { username: '[Twitch] alice_1', source_platform: 'twitch' }),
        humanRow(6, 'twitch:dave_3: hello platform', { username: 'dave_3', source_platform: 'twitch' }),
        humanRow(7, 'ping @mix.d_3-x and mix.d_3-x: again', { username: 'mix.d_3-x' }),
        humanRow(8, 'repeat repeat, (repeat) repeat! keep', { username: 'repeat' }),
        botRow(9, 'hey Sora (AI) nice shot', { username: 'Sora (AI)' }),
        botRow(10, 'KAI_Bot: bot says hi', { username: 'KAI_Bot' }),
        botRow(11, 'wow (AI) that was close', { username: 'helper' }),
        botRow(12, 'reply to @Sora and @KAI_Bot', { username: 'helper2' }),
        botRow(13, '[AI] great moment', { username: 'botfan' }),
        botRow(14, 'alice said hello in chat', { username: 'alfred' }),
        botRow(15, 'bobfan: short line', { username: 'bobfan' }),
        botRow(16, 'ambient_name says hi (AI)', { username: 'otherbot' }),
    ];
    const inlineWindows = buildRealismWindows(inlineRows, {
        windowLines: 1, maxWindows: 20, botNames: ['KAI_Bot', 'ambient_name'],
    });
    assert.strictEqual(inlineWindows.length, 8, 'all real and bot rows pair in one broadcast');
    const inlineJson = JSON.stringify(inlineWindows);
    const inlineJsonLower = inlineJson.toLowerCase();
    const inlinePrompt = judgePrompt(makeBlindPairs(inlineWindows, { seed: 11 }).pairs);
    const inlinePromptLower = inlinePrompt.toLowerCase();
    const inlineReal = inlineWindows.map((w) => w.real[0]);
    const inlineBot = inlineWindows.map((w) => w.bot[0]);
    assert.ok(inlineReal.includes('hey someone, nice shot!'), `mention neutralized: ${inlineReal.join(' | ')}`);
    assert.ok(inlineReal.some((line) => line.includes('check this') && !line.includes('@')));
    assert.ok(inlineReal.includes('hi there'), 'leading known handle prefix stripped');
    assert.ok(inlineReal.some((line) => line.includes('reply to someone') && line.includes('please')));
    assert.ok(inlineReal.includes('hello relay'), 'relay bracket tag + handle stripped');
    assert.ok(inlineReal.includes('hello platform'), 'platform:user prefix stripped');
    assert.ok(inlineReal.some((line) => line.includes('ping someone') && line.includes('again')));
    assert.ok(inlineReal.some((line) => line.includes('keep') && line.includes('someone')));
    assert.ok(inlineBot.some((line) => line.includes('nice shot') && line.includes('someone')));
    assert.ok(inlineBot.some((line) => line.includes('bot says hi')));
    assert.ok(inlineBot.includes('wow that was close'));
    assert.ok(inlineBot.some((line) => line.includes('reply to someone') && line.includes('and someone')));
    assert.ok(inlineBot.includes('great moment'));
    assert.ok(inlineBot.some((line) => line.includes('said hello in chat')));
    assert.ok(inlineBot.includes('short line'));
    assert.ok(inlineBot.some((line) => line.includes('says hi')));
    for (const handle of [
        'alice', 'bob', 'bob_2', 'ann', 'alice_1', 'dave_3', 'mix.d_3-x', 'repeat',
        'Sora', 'KAI_Bot', 'helper', 'helper2', 'botfan', 'alfred', 'ambient_name', 'otherbot', 'joiner',
    ]) {
        assert.ok(!inlineJsonLower.includes(handle.toLowerCase()), `built windows never contain inline handle ${handle}`);
        assert.ok(!inlinePromptLower.includes(handle.toLowerCase()), `judge prompt never contains inline handle ${handle}`);
    }
    for (const text of [inlineJson, inlinePrompt]) {
        assert.ok(!text.includes('@'), 'no @mention reaches built windows or the judge prompt');
        assert.ok(!/\(ai\)|\[ai(?:\s*viewer|\s*bot)?\]|\bai\s*:|\[twitch\]|\bplatform:/i.test(text),
            'no AI label or relay tag reaches built windows or the judge prompt');
    }
    assert.ok(!inlinePromptLower.includes('realside') && !inlinePromptLower.includes('real_side'));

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
        { username: 'future_user', message: 'kept future', message_type: 'chat', auto_delete_at: '2999-01-01 00:00:00' },
        { username: 'kept_user', message: 'first', message_type: 'chat' },
        { username: 'kept_user2', text: 'second', message_type: 'chat' },
    ]);
    assert.deepStrictEqual(skipped, ['kept future', 'first', 'second']);

    const rowsWithIds = [
        { id: 10, username: 'u', message: 'ten', message_type: 'chat' },
        { id: 2, username: 'u', message: 'two', message_type: 'chat' },
        { id: 1, username: 'u', message: 'one', message_type: 'chat' },
    ].map(withRowDefaults);
    const ordered = buildRealismWindows([...rowsWithIds, ...botDummies(3, { withIds: true })], {
        windowLines: 1,
        maxWindows: 10,
    });
    assert.deepStrictEqual(ordered.map((w) => w.real[0]), ['one', 'two', 'ten']);

    const stringIds = [
        { id: '10', username: 'u', message: 'ten', message_type: 'chat' },
        { id: '2', username: 'u', message: 'two', message_type: 'chat' },
        { id: '1', username: 'u', message: 'one', message_type: 'chat' },
    ].map(withRowDefaults);
    const orderedStrings = buildRealismWindows([...stringIds, ...botDummies(3, { withIds: true })], {
        windowLines: 1,
        maxWindows: 10,
    });
    assert.deepStrictEqual(orderedStrings.map((w) => w.real[0]), ['one', 'two', 'ten']);

    const inputOrder = [
        { username: 'u', message: 'a', message_type: 'chat' },
        { username: 'u', message: 'b', message_type: 'chat' },
        { username: 'u', message: 'c', message_type: 'chat' },
    ].map(withRowDefaults);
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
        if (id % 2 === 1) alternating.push(withRowDefaults({ id, username: 'u', message: `r${id}`, message_type: 'chat' }));
        else alternating.push(withRowDefaults({ id, username: 'u', message: `b${id}`, message_type: 'chat', is_ai_viewer: true }));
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
    ].map(withRowDefaults), { windowLines: 1, maxRows: 2 });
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

    // Null/channel-only rows have no known broadcast identity: they never pair, even at the same time.
    const missingPair = buildRealismWindows([
        { id: 1, username: 'h', message: 'missing human 1', message_type: 'chat', stream_id: null, timestamp: DEFAULT_TIME },
        { id: 2, username: 'h', message: 'missing human 2', message_type: 'chat', timestamp: DEFAULT_TIME },
        { id: 3, username: 'b', message: 'missing bot 1', message_type: 'chat', is_ai_viewer: true, stream_id: '', timestamp: DEFAULT_TIME },
        { id: 4, username: 'b', message: 'missing bot 2', message_type: 'chat', is_ai_viewer: true, stream_id: null, timestamp: DEFAULT_TIME },
    ], { windowLines: 2 });
    assert.deepStrictEqual(missingPair, [], 'rows with missing broadcast/stream ids cannot pair');
    assert.deepStrictEqual(buildRealismWindows([
        streamHuman(1, 50, 'explicit human 1'),
        streamHuman(2, 50, 'explicit human 2'),
        { id: 3, username: 'b', message: 'no-id bot 1', message_type: 'chat', is_ai_viewer: true, timestamp: DEFAULT_TIME },
        { id: 4, username: 'b', message: 'no-id bot 2', message_type: 'chat', is_ai_viewer: true, timestamp: DEFAULT_TIME },
    ], { windowLines: 2 }), [], 'explicit stream ids never silently mix with missing ids');
    assert.deepStrictEqual(buildRealismWindows([
        { id: 1, username: 'h', message: 'no-id human 1', message_type: 'chat', channel_id: 50, timestamp: DEFAULT_TIME },
        { id: 2, username: 'h', message: 'no-id human 2', message_type: 'chat', channel_id: 50, timestamp: DEFAULT_TIME },
        streamBot(3, 51, 'explicit bot 1'),
        streamBot(4, 51, 'explicit bot 2'),
    ], { windowLines: 2 }), [], 'channel fallback and known broadcast never mix');
    assert.deepStrictEqual(buildRealismWindows([
        { id: 1, username: 'h', message: 'ch-same human 1', message_type: 'chat', channel_id: 50, timestamp: DEFAULT_TIME },
        { id: 2, username: 'h', message: 'ch-same human 2', message_type: 'chat', channel_id: 50, timestamp: DEFAULT_TIME },
        { id: 3, username: 'b', message: 'ch-same bot 1', message_type: 'chat', is_ai_viewer: true, channel_id: 50, timestamp: DEFAULT_TIME },
        { id: 4, username: 'b', message: 'ch-same bot 2', message_type: 'chat', is_ai_viewer: true, channel_id: 50, timestamp: DEFAULT_TIME },
    ], { windowLines: 2 }), [], 'same channel fallback id is not a known broadcast and cannot pair');

    // Distinct explicit stream ids never mix, and null/id aliases stay deterministic.
    assert.deepStrictEqual(buildRealismWindows([
        streamHuman(1, 52, 'human 52 1'),
        streamHuman(2, 52, 'human 52 2'),
        streamBot(3, 53, 'bot 53 1'),
        streamBot(4, 53, 'bot 53 2'),
    ], { windowLines: 2 }), [], 'two different explicit stream ids cannot pair');

    const aliasPair = buildRealismWindows([
        { id: 1, username: 'h', message: 'alias human 1', message_type: 'chat', broadcast_id: 'b77', timestamp: DEFAULT_TIME },
        { id: 2, username: 'h', message: 'alias human 2', message_type: 'chat', broadcast_id: 'b77', timestamp: DEFAULT_TIME },
        { id: 3, username: 'b', message: 'alias bot 1', message_type: 'chat', is_ai_viewer: true, broadcast_id: 'b77', timestamp: DEFAULT_TIME },
        { id: 4, username: 'b', message: 'alias bot 2', message_type: 'chat', is_ai_viewer: true, broadcast_id: 'b77', timestamp: DEFAULT_TIME },
    ], { windowLines: 2 });
    assert.deepStrictEqual(aliasPair, [{ id: '1', real: ['alias human 1', 'alias human 2'], bot: ['alias bot 1', 'alias bot 2'] }]);
    const aliasCamel = buildRealismWindows([
        { id: 1, username: 'h', message: 'camel human 1', message_type: 'chat', streamId: 78, timestamp: DEFAULT_TIME },
        { id: 2, username: 'h', message: 'camel human 2', message_type: 'chat', streamId: 78, timestamp: DEFAULT_TIME },
        { id: 3, username: 'b', message: 'camel bot 1', message_type: 'chat', is_ai_viewer: true, broadcastId: '78', timestamp: DEFAULT_TIME },
        { id: 4, username: 'b', message: 'camel bot 2', message_type: 'chat', is_ai_viewer: true, broadcastId: '78', timestamp: DEFAULT_TIME },
    ], { windowLines: 2 });
    assert.deepStrictEqual(aliasCamel, [{ id: '1', real: ['camel human 1', 'camel human 2'], bot: ['camel bot 1', 'camel bot 2'] }]);
    // broadcast_id takes precedence over stream_id, so two rows sharing a broadcast pair across stream slots.
    assert.deepStrictEqual(buildRealismWindows([
        { id: 1, username: 'h', message: 'pref human 1', message_type: 'chat', broadcast_id: 'b-over', stream_id: 900, timestamp: DEFAULT_TIME },
        { id: 2, username: 'h', message: 'pref human 2', message_type: 'chat', broadcast_id: 'b-over', stream_id: 900, timestamp: DEFAULT_TIME },
        { id: 3, username: 'b', message: 'pref bot 1', message_type: 'chat', is_ai_viewer: true, broadcast_id: 'b-over', stream_id: 901, timestamp: DEFAULT_TIME },
        { id: 4, username: 'b', message: 'pref bot 2', message_type: 'chat', is_ai_viewer: true, broadcast_id: 'b-over', stream_id: 901, timestamp: DEFAULT_TIME },
    ], { windowLines: 2 }), [{ id: '1', real: ['pref human 1', 'pref human 2'], bot: ['pref bot 1', 'pref bot 2'] }]);
    assert.deepStrictEqual(buildRealismWindows([
        { id: 1, username: 'h', message: 'ch5 human 1', message_type: 'chat', channel_id: 5, timestamp: DEFAULT_TIME },
        { id: 2, username: 'h', message: 'ch5 human 2', message_type: 'chat', channel_id: 5, timestamp: DEFAULT_TIME },
        { id: 3, username: 'b', message: 'ch6 bot 1', message_type: 'chat', is_ai_viewer: true, channel_id: 6, timestamp: DEFAULT_TIME },
        { id: 4, username: 'b', message: 'ch6 bot 2', message_type: 'chat', is_ai_viewer: true, channel_id: 6, timestamp: DEFAULT_TIME },
    ], { windowLines: 2 }), [], 'distinct channel fallback ids never mix');

    // Newest broadcast chosen by timestamp when rows have no numeric ids (windows overlap in time per broadcast).
    const timeOrdered = buildRealismWindows([
        { stream_id: 60, username: 'h', message: 'old time human 1', message_type: 'chat', timestamp: '2026-12-19 10:00:00' },
        { stream_id: 60, username: 'h', message: 'old time human 2', message_type: 'chat', timestamp: '2026-12-19 10:00:01' },
        { stream_id: 60, username: 'b', message: 'old time bot 1', message_type: 'chat', is_ai_viewer: true, timestamp: '2026-12-19 10:00:00' },
        { stream_id: 60, username: 'b', message: 'old time bot 2', message_type: 'chat', is_ai_viewer: true, timestamp: '2026-12-19 10:00:01' },
        { stream_id: 61, username: 'h', message: 'new time human 1', message_type: 'chat', timestamp: '2026-12-20 10:00:00' },
        { stream_id: 61, username: 'h', message: 'new time human 2', message_type: 'chat', timestamp: '2026-12-20 10:00:01' },
        { stream_id: 61, username: 'b', message: 'new time bot 1', message_type: 'chat', is_ai_viewer: true, timestamp: '2026-12-20 10:00:00' },
        { stream_id: 61, username: 'b', message: 'new time bot 2', message_type: 'chat', is_ai_viewer: true, timestamp: '2026-12-20 10:00:01' },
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

    // Finding 2: full windows pair only when their own time spans overlap in the same known broadcast.
    const timedHuman = (id, streamId, message, timestamp) => humanRow(id, message, { stream_id: streamId, timestamp });
    const timedBot = (id, streamId, message, timestamp) => botRow(id, message, { stream_id: streamId, timestamp });
    const epochMs = Date.UTC(2026, 11, 20, 10, 0, 0);

    // Same broadcast, overlapping windows: SQL, ISO and numeric epoch-ms timestamps all parse; touching
    // endpoints overlap (closed intervals).
    const overlappingTimes = buildRealismWindows([
        timedHuman(1, 100, 'overlap real 1', '2026-12-20 10:00:00'),
        timedHuman(2, 100, 'overlap real 2', '2026-12-20 10:00:05'),
        timedBot(3, 100, 'overlap bot 1', '2026-12-20T10:00:05Z'),
        timedBot(4, 100, 'overlap bot 2', String(epochMs + 10000)),
    ], { windowLines: 2 });
    assert.deepStrictEqual(overlappingTimes, [{
        id: '1', real: ['overlap real 1', 'overlap real 2'], bot: ['overlap bot 1', 'overlap bot 2'],
    }], 'same broadcast overlapping windows pair across SQL/ISO/numeric timestamps');

    // Eight hours apart (same broadcast): zero pairs, even when one member pair is only 5 seconds apart
    // while the full window spans stay disjoint.
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 101, 'far real 1', '2026-12-20 00:00:00'),
        timedHuman(2, 101, 'far real 2', '2026-12-20 00:00:01'),
        timedBot(3, 101, 'far bot 1', '2026-12-20 08:00:00'),
        timedBot(4, 101, 'far bot 2', '2026-12-20 08:00:01'),
    ], { windowLines: 2 }), [], 'windows eight hours apart never pair');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 102, 'spread real 1', '2026-12-20 00:00:00'),
        timedHuman(2, 102, 'spread real 2', '2026-12-20 04:00:00'),
        timedHuman(3, 102, 'spread real 3', '2026-12-20 08:00:00'),
        timedBot(4, 102, 'spread bot 1', '2026-12-20 08:00:05'),
        timedBot(5, 102, 'spread bot 2', '2026-12-20 08:00:06'),
        timedBot(6, 102, 'spread bot 3', '2026-12-20 08:00:07'),
    ], { windowLines: 3 }), [], 'a five-second member gap cannot pair disjoint full window spans');

    // Finding 2: a sparse window cannot pair across its own internal gap in either cohort, even when
    // the other cohort's burst lies inside its span; dense and touching windows still pair.
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 1021, 'sparse real 0h', '2026-12-20 00:00:00'),
        timedHuman(2, 1021, 'sparse real 8h', '2026-12-20 08:00:00'),
        timedBot(3, 1021, 'burst bot 4h one', '2026-12-20 04:00:00'),
        timedBot(4, 1021, 'burst bot 4h two', '2026-12-20 04:00:01'),
    ], { windowLines: 2 }), [], 'a sparse real window cannot pair with a burst inside its gap');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 1022, 'burst real 4h one', '2026-12-20 04:00:00'),
        timedHuman(2, 1022, 'burst real 4h two', '2026-12-20 04:00:01'),
        timedBot(3, 1022, 'sparse bot 0h', '2026-12-20 00:00:00'),
        timedBot(4, 1022, 'sparse bot 8h', '2026-12-20 08:00:00'),
    ], { windowLines: 2 }), [], 'a sparse bot window cannot pair with a burst inside its gap');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 1023, 'sparse three 0h', '2026-12-20 00:00:00'),
        timedHuman(2, 1023, 'sparse three 4h', '2026-12-20 04:00:00'),
        timedHuman(3, 1023, 'sparse three 8h', '2026-12-20 08:00:00'),
        timedBot(4, 1023, 'burst bot 4h', '2026-12-20 04:00:00'),
        timedBot(5, 1023, 'burst bot 4h b', '2026-12-20 04:00:01'),
        timedBot(6, 1023, 'burst bot 4h c', '2026-12-20 04:00:02'),
    ], { windowLines: 3 }), [], 'any internal gap over the bound rejects the sparse window');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 1024, 'dense real 0h', '2026-12-20 00:00:00'),
        timedHuman(2, 1024, 'dense real 0h 1s', '2026-12-20 00:00:01'),
        timedBot(3, 1024, 'dense bot 0h 1s', '2026-12-20 00:00:01'),
        timedBot(4, 1024, 'dense bot 0h 2s', '2026-12-20 00:00:02'),
    ], { windowLines: 2 }), [{
        id: '1', real: ['dense real 0h', 'dense real 0h 1s'], bot: ['dense bot 0h 1s', 'dense bot 0h 2s'],
    }], 'dense windows with a touching endpoint still pair');

    // 5s overlap / near-match boundaries: gap fails, 5s positive overlap pairs, exact endpoint touch pairs.
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 103, 'gap real 1', '2026-12-20 10:00:00'),
        timedHuman(2, 103, 'gap real 2', '2026-12-20 10:00:01'),
        timedBot(3, 103, 'gap bot 1', '2026-12-20 10:00:06'),
        timedBot(4, 103, 'gap bot 2', '2026-12-20 10:00:07'),
    ], { windowLines: 2 }), [], 'a 5-second gap between window spans never pairs');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 104, 'gap real 1', String(epochMs)),
        timedHuman(2, 104, 'gap real 2', String(epochMs + 5000)),
        timedBot(3, 104, 'gap bot 1', String(epochMs + 5001)),
        timedBot(4, 104, 'gap bot 2', String(epochMs + 6000)),
    ], { windowLines: 2 }), [], 'a 1ms gap never pairs');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 104, 'touch real 1', '2026-12-20 10:00:00'),
        timedHuman(2, 104, 'touch real 2', '2026-12-20 10:00:05'),
        timedBot(3, 104, 'touch bot 1', '2026-12-20 10:00:05'),
        timedBot(4, 104, 'touch bot 2', '2026-12-20 10:00:10'),
    ], { windowLines: 2 }), [{
        id: '1', real: ['touch real 1', 'touch real 2'], bot: ['touch bot 1', 'touch bot 2'],
    }], 'touching window endpoints count as overlap');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 105, 'five real 1', '2026-12-20 10:00:00'),
        timedHuman(2, 105, 'five real 2', '2026-12-20 10:00:05'),
        timedBot(3, 105, 'five bot 1', '2026-12-20 10:00:00'),
        timedBot(4, 105, 'five bot 2', '2026-12-20 10:00:10'),
    ], { windowLines: 2 }), [{
        id: '1', real: ['five real 1', 'five real 2'], bot: ['five bot 1', 'five bot 2'],
    }], 'a 5-second overlap pairs');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 106, 'ms-touch real 1', String(epochMs)),
        timedHuman(2, 106, 'ms-touch real 2', String(epochMs + 5000)),
        timedBot(3, 106, 'ms-touch bot 1', String(epochMs + 5000)),
        timedBot(4, 106, 'ms-touch bot 2', String(epochMs + 10000)),
    ], { windowLines: 2 }), [{
        id: '1', real: ['ms-touch real 1', 'ms-touch real 2'], bot: ['ms-touch bot 1', 'ms-touch bot 2'],
    }], 'numeric timestamps touching at the endpoint pair');

    // Unequal counts pair only overlapping available windows and skip unmatched windows (one-to-one).
    const allDaysIso = (offset) => new Date(epochMs + offset * 1000).toISOString();
    const unequalTimed = buildRealismWindows([
        timedHuman(1, 107, 'uneq real 1', allDaysIso(0)),
        timedHuman(2, 107, 'uneq real 2', allDaysIso(10)),
        timedHuman(3, 107, 'uneq real 3', allDaysIso(20)),
        timedBot(4, 107, 'uneq bot 1', allDaysIso(0)),
        timedBot(5, 107, 'uneq bot 2', allDaysIso(20)),
    ], { windowLines: 1 });
    assert.deepStrictEqual(unequalTimed, [
        { id: '1', real: ['uneq real 1'], bot: ['uneq bot 1'] },
        { id: '2', real: ['uneq real 3'], bot: ['uneq bot 2'] },
    ], 'unmatched real windows are skipped and ids renumber chronologically');
    const unequalBotHeavy = buildRealismWindows([
        timedHuman(1, 108, 'ub real 1', allDaysIso(0)),
        timedHuman(2, 108, 'ub real 2', allDaysIso(20)),
        timedBot(3, 108, 'ub bot 1', allDaysIso(0)),
        timedBot(4, 108, 'ub bot 2', allDaysIso(10)),
        timedBot(5, 108, 'ub bot 3', allDaysIso(20)),
    ], { windowLines: 1 });
    assert.deepStrictEqual(unequalBotHeavy, [
        { id: '1', real: ['ub real 1'], bot: ['ub bot 1'] },
        { id: '2', real: ['ub real 2'], bot: ['ub bot 3'] },
    ], 'unmatched bot windows are skipped');

    // Missing or invalid timestamps cannot pair; a window containing any invalid member is invalid.
    assert.deepStrictEqual(buildRealismWindows([
        { id: 1, username: 'h', message: 'notime real 1', message_type: 'chat', stream_id: 109 },
        { id: 2, username: 'h', message: 'notime real 2', message_type: 'chat', stream_id: 109 },
        timedBot(3, 109, 'notime bot 1', DEFAULT_TIME),
        timedBot(4, 109, 'notime bot 2', DEFAULT_TIME),
    ], { windowLines: 2 }), [], 'missing timestamps cannot pair');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 110, 'badtime real 1', 'not-a-time'),
        timedHuman(2, 110, 'badtime real 2', ''),
        timedBot(3, 110, 'badtime bot 1', '2026-12-20 10:00:00'),
        timedBot(4, 110, 'badtime bot 2', '2026-12-20 10:00:01'),
    ], { windowLines: 2 }), [], 'invalid timestamps cannot pair');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 111, 'partialbad real 1', '2026-12-20 10:00:00'),
        timedHuman(2, 111, 'partialbad real 2', 'nope'),
        timedBot(3, 111, 'partialbad bot 1', '2026-12-20 10:00:00'),
        timedBot(4, 111, 'partialbad bot 2', '2026-12-20 10:00:01'),
    ], { windowLines: 2 }), [], 'a window with one invalid timestamp member cannot pair');

    // Different broadcasts with overlapping times stay separate; unknown newer groups never steal the result.
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 112, 'cross real 1', '2026-12-20 10:00:00'),
        timedHuman(2, 112, 'cross real 2', '2026-12-20 10:00:01'),
        timedBot(3, 113, 'cross bot 1', '2026-12-20 10:00:00'),
        timedBot(4, 113, 'cross bot 2', '2026-12-20 10:00:01'),
    ], { windowLines: 2 }), [], 'different broadcasts overlapping in time stay separate');
    assert.deepStrictEqual(buildRealismWindows([
        timedHuman(1, 114, 'known real 1', '2026-12-20 10:00:00'),
        timedHuman(2, 114, 'known real 2', '2026-12-20 10:00:01'),
        timedBot(3, 114, 'known bot 1', '2026-12-20 10:00:00'),
        timedBot(4, 114, 'known bot 2', '2026-12-20 10:00:01'),
        timedHuman(5, null, 'fallback newer real 1', '2026-12-21 10:00:00'),
        timedHuman(6, null, 'fallback newer real 2', '2026-12-21 10:00:00'),
        timedBot(7, null, 'fallback newer bot 1', '2026-12-21 10:00:00'),
        timedBot(8, null, 'fallback newer bot 2', '2026-12-21 10:00:00'),
    ].map((row) => (row.message.startsWith('fallback') ? { ...row, channel_id: 777 } : row)), { windowLines: 2 }), [{
        id: '1', real: ['known real 1', 'known real 2'], bot: ['known bot 1', 'known bot 2'],
    }], 'newer channel-fallback rows without a known broadcast cannot pair and do not mask older known pairs');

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

    // ── Codex 3 follow-up: non-ASCII handles, timestamp ordering, native Vibe sender ──
    // A stored YouTube handle made only of non-ASCII letters, inline and after a relay prefix, is masked.
    const unicodeLines = realLines([
        { username: 'Алиса', message: 'привет Алиса and 視聴者', source_platform: 'youtube' },
        { username: '[YouTube] 視聴者', message: 'hello 視聴者 thanks', source_platform: 'youtube' },
        { username: 'ゆき', message: 'ping ゆき please', source_platform: 'youtube' },
    ], { maxLineChars: 100 });
    assert.deepStrictEqual(unicodeLines, ['привет someone and someone', 'hello someone thanks', 'ping someone please']);
    for (const handle of ['Алиса', '視聴者', 'ゆき']) {
        assert.ok(!JSON.stringify(unicodeLines).includes(handle), `non-ASCII handle is masked: ${handle}`);
    }

    // Finding 3: Unicode normalization handles decomposed names; combining marks are part of whole
    // bare and @ handles so a Devanagari mention suffix never reaches the judge prompt.
    const normalizedLines = realLines([
        { username: 'Jose\u0301', message: 'hola Jos\u00e9 and @Jose\u0301!', source_platform: 'youtube' },
        { username: 'Jos\u00e9', message: 'decomposed Jose\u0301 bare please', source_platform: 'youtube' },
        { username: '\u0930\u093e\u092e', message: '\u0928\u092e\u0938\u094d\u0924\u0947 @\u0930\u093e\u092e\u0915\u0941\u092e\u093e\u0930 and \u0930\u093e\u092e!', source_platform: 'youtube' },
    ], { maxLineChars: 100 });
    assert.deepStrictEqual(normalizedLines, [
        'hola someone and someone!',
        'decomposed someone bare please',
        '\u0928\u092e\u0938\u094d\u0924\u0947 someone and someone!',
    ], 'decomposed/composed names and Devanagari bare/@ handles are masked whole');
    for (const text of normalizedLines) {
        assert.ok(!text.includes('@'), `no @mention reaches output: ${text}`);
        assert.ok(!text.includes('\u0930\u093e\u092e'), `whole Devanagari handle is masked: ${text}`);
    }
    const decomposedBotName = realLines([
        { username: 'viewer', message: 'hello Cafe\u0301!', source_platform: 'youtube' },
    ], { botNames: ['Caf\u00e9'], maxLineChars: 100 });
    assert.deepStrictEqual(decomposedBotName, ['hello someone!']);

    // Rows arrive in id order, but capture timestamps are out of order: chunk by parsed timestamp, not id.
    const nonMonotonic = buildRealismWindows([
        timedHuman(1, 200, 'nm real id1 00:00', '2026-12-20 00:00:00'),
        timedHuman(2, 200, 'nm real id2 10:00', '2026-12-20 10:00:00'),
        timedHuman(3, 200, 'nm real id3 00:01', '2026-12-20 00:00:01'),
        timedHuman(4, 200, 'nm real id4 10:01', '2026-12-20 10:00:01'),
        timedBot(5, 200, 'nm bot id5 05:00', '2026-12-20 05:00:00'),
        timedBot(6, 200, 'nm bot id6 05:01', '2026-12-20 05:00:01'),
        timedBot(7, 200, 'nm bot id7 05:02', '2026-12-20 05:00:02'),
        timedBot(8, 200, 'nm bot id8 05:03', '2026-12-20 05:00:03'),
    ], { windowLines: 2 });
    assert.deepStrictEqual(nonMonotonic, [], 'non-monotonic capture timestamps are sorted before chunking and do not pair across disjoint spans');

    // A native human named Vibe stays real; the name fallback excludes only the source_platform 'ai' assistant row.
    const vibeRows = buildRealismWindows([
        humanRow(1, 'native sender line 1', { username: 'Vibe' }),
        humanRow(2, 'native sender line 2', { username: 'Vibe' }),
        botRow(3, 'viewer bot line 1'),
        botRow(4, 'viewer bot line 2'),
        humanRow(5, 'source-ai assistant excluded', { username: 'Vibe', source_platform: 'ai' }),
        humanRow(6, 'second source-ai assistant excluded', { username: 'Vibe', source_platform: 'ai' }),
    ], { windowLines: 2 });
    assert.deepStrictEqual(vibeRows, [{
        id: '1',
        real: ['native sender line 1', 'native sender line 2'],
        bot: ['viewer bot line 1', 'viewer bot line 2'],
    }], 'native Vibe rows are human chat; only source_platform ai Vibe assistant rows are excluded');

    // Finding 1: producer provenance separates Vibe Voice from verified Vibe-named viewer clones;
    // native and relay humans named Vibe stay real.
    const vibeCloneRows = buildRealismWindows([
        humanRow(1, 'clone cohort human 1', { username: 'Vibe' }),
        humanRow(2, 'clone cohort human 2', { username: '[Twitch] Vibe', source_platform: 'twitch' }),
        botRow(3, 'clone named Vibe one', { username: 'Vibe', metadata: { bot: 1, source: 'clone' } }),
        botRow(4, 'ambient named Vibe two', { username: 'Vibe', metadata: { bot: 1, source: 'ambient' } }),
        humanRow(5, 'voice reply excluded', { username: 'Vibe', source_platform: 'ai', metadata: { bot: 1, source: 'vibe-voice' } }),
        humanRow(6, 'legacy voice excluded', { username: 'Vibe', source_platform: 'ai' }),
        humanRow(7, 'sanitized voice excluded', { username: 'Vibe', source_platform: 'ai', metadata: '{"bot":true,"source":"vibe-voice"}' }),
    ], { windowLines: 2 });
    assert.deepStrictEqual(vibeCloneRows, [{
        id: '1',
        real: ['clone cohort human 1', 'clone cohort human 2'],
        bot: ['clone named someone one', 'ambient named someone two'],
    }], 'Vibe-named clones stay bots; Vibe Voice and legacy assistant rows stay excluded');

    const vibeCloneSplit = buildRealismWindows([
        humanRow(1, 'human one', { username: 'ann', source_platform: 'twitch' }),
        botRow(2, 'sanitized clone line', { username: 'Vibe', source_platform: 'ai', is_ai: true, metadata: '{"bot":true,"source":"clone"}' }),
    ], { windowLines: 1 });
    assert.deepStrictEqual(vibeCloneSplit, [{ id: '1', real: ['human one'], bot: ['sanitized clone line'] }]);
    const vibeMarkerBot = buildRealismWindows([
        humanRow(1, 'human one', { username: 'ann' }),
        { ...withRowDefaults({ username: 'Vibe', message: 'marked clone line', message_type: 'chat', source_platform: 'ai', is_ai_viewer: true }), id: 2 },
    ], { windowLines: 1 });
    assert.deepStrictEqual(vibeMarkerBot, [{ id: '1', real: ['human one'], bot: ['marked clone line'] }], 'explicit viewer marker keeps a source-ai Vibe row a bot');

    // ── Finding 4: fresh still-visible reads, no stale cache on outage ──
    // readRealismWindows with an injected reader: args, limit, failure, non-array, missing channel.
    const readRows = [
        { id: 1, username: 'ann', message: 'hello', message_type: 'chat' },
        { id: 2, username: 'bob', message: 'yo', message_type: 'chat' },
        { id: 3, username: 'Sora (AI)', message: 'nice', message_type: 'chat', is_ai_viewer: true },
        { id: 4, username: 'Sora (AI)', message: 'wow', message_type: 'chat', is_ai_viewer: true },
    ].map(withRowDefaults);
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
            { id: 6, username: 'bot_user', message: 'kept bot', message_type: 'chat', is_ai_viewer: true },
            { id: 7, username: 'amb', message: 'mystery', message_type: 'chat', source_platform: 'mystery' },
        ].map(withRowDefaults)),
        windowLines: 1,
    });
    assert.deepStrictEqual(injectedFiltered, [{ id: '1', real: ['kept real'], bot: ['kept bot'] }]);

    // Finding 4 (Live side): moderation/filter/relay-hidden/expiry fields and deterministic now boundary.
    const liveNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    const boundaryHidden = await readRealismWindows(9005, {
        now: liveNow,
        windowLines: 3,
        readMessages: async () => ([
            humanRow(1, 'visible real one', { username: 'ann' }),
            humanRow(2, 'auto expiry boundary', { username: 'ann', auto_delete_at: '2026-12-20 12:00:00' }),
            humanRow(3, 'auto expiry past', { username: 'ann', auto_delete_at: '2026-12-20 11:59:59' }),
            humanRow(4, 'auto expiry future', { username: 'ann', auto_delete_at: '2026-12-20 12:00:01' }),
            humanRow(5, 'expires_at boundary', { username: 'ann', expires_at: '2026-12-20 12:00:00' }),
            humanRow(6, 'expires_at past', { username: 'ann', expires_at: '2026-12-20 11:00:00' }),
            humanRow(7, 'expires_at future', { username: 'ann', expires_at: '2026-12-20 13:00:00' }),
            humanRow(8, 'expired flag row', { username: 'ann', expired: true }),
            humanRow(9, 'is_expired flag row', { username: 'ann', is_expired: '1' }),
            humanRow(10, 'filtered flag row', { username: 'ann', filtered: true }),
            humanRow(11, 'is_filtered row', { username: 'ann', is_filtered: 1 }),
            humanRow(12, 'hidden flag row', { username: 'ann', hidden: true }),
            humanRow(13, 'moderated row', { username: 'ann', moderated: true }),
            humanRow(14, 'moderation_hidden row', { username: 'ann', moderation_hidden: true }),
            humanRow(15, 'relay hidden row', { username: '[Twitch] alice_1', source_platform: 'twitch', relay_hidden: true }),
            humanRow(16, 'relay masked row', { username: '[Kick] bob_2', source_platform: 'kick', relay_masked: true }),
            humanRow(17, 'ambiguous hidden flag', { username: 'ann', hidden: 'maybe' }),
            botRow(18, 'visible bot one'),
            botRow(19, 'visible bot two'),
            botRow(20, 'visible bot three'),
            botRow(21, 'filtered bot row', { is_filtered: 1 }),
        ]),
    });
    assert.deepStrictEqual(boundaryHidden, [{
        id: '1',
        real: ['visible real one', 'auto expiry future', 'expires_at future'],
        bot: ['visible bot one', 'visible bot two', 'visible bot three'],
    }], 'expiry boundaries, expires_at, expired, filtered, hidden, moderated and relay-masked rows are excluded');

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

    // Finding 4 (default reader): consent-scoped Chat human read + bot-only ordinary stream history,
    // fresh on every call, fail closed when the scoped read is unavailable; stale cache is never used.
    const chatClient = require('../server/chat/chat-client');
    const chatReads = require('../server/chat/chat-reads');
    const db = require('../server/db/database');
    const originalReadMessages = chatClient.readMessages;
    const originalReadViewerStyleMessages = chatClient.readViewerStyleMessages;
    const originalChannelMessages = chatReads.channelMessages;
    const originalGetStreamByUserId = db.getStreamByUserId;
    const originalPublishedStyleBroadcast = db.getCurrentPublishedStyleBroadcast;
    const originalStrictConsent = db.isAiDerivationEnabledStrict;
    let staleCacheCalls = 0;
    let defaultReadCalls = [];
    let scopedReadCalls = [];
    let serverRows = [];
    let scopedRows = [];
    let liveStreamId = 300;
    const expiredAt = '2000-01-01 00:00:00';
    const futureAt = '2999-01-01 00:00:00';
    try {
        chatReads.channelMessages = async () => {
            staleCacheCalls += 1;
            return [{ id: 999, username: 'stale', message: 'stale deleted line', message_type: 'chat' }];
        };
        db.getCurrentPublishedStyleBroadcast = async (userId) => (liveStreamId == null ? null : { id: liveStreamId, user_id: Number(userId), is_live: 1, visibility: 'public' });
        db.isAiDerivationEnabledStrict = async () => true;
        const stubScoped = async (params) => {
            scopedReadCalls.push(params);
            return { messages: scopedRows.slice() }; // Chat answers newest-first
        };
        const stubGeneric = async (params) => {
            defaultReadCalls.push(params);
            return { messages: serverRows.slice() }; // Chat answers newest-first
        };
        const installReaders = () => {
            chatClient.readViewerStyleMessages = stubScoped;
            chatClient.readMessages = stubGeneric;
        };
        installReaders();

        // Opted-out human text in generic history never reaches the builder or judge; only the scoped
        // human rows and verified bot-producer rows from the generic stream history are used.
        serverRows = [
            botRow(26, '(AI) bot new', { stream_id: 300 }),
            humanRow(25, 'newest fresh', { stream_id: 300 }),
            botRow(24, 'bot old', { stream_id: 300 }),
            humanRow(23, 'deleted line', { stream_id: 300, is_deleted: 1 }),
            humanRow(22, 'expiring later', { stream_id: 300, auto_delete_at: futureAt }),
            humanRow(21, 'already expired', { stream_id: 300, auto_delete_at: expiredAt }),
            humanRow(20, 'donation line', { stream_id: 300, message_type: 'donation' }),
            humanRow(19, 'OPTED_OUT_SECRET_LINE', { stream_id: 300 }),
        ];
        scopedRows = [
            humanRow(25, 'newest fresh', { stream_id: 300 }),
            humanRow(22, 'expiring later', { stream_id: 300, auto_delete_at: futureAt }),
        ];
        const firstFresh = await readRealismWindows(9001, { windowLines: 2, maxRows: 50 });
        assert.deepStrictEqual(firstFresh, [{
            id: '1',
            real: ['expiring later', 'newest fresh'],
            bot: ['bot old', 'bot new'],
        }]);
        assert.strictEqual(staleCacheCalls, 0, 'default reader never uses chat-reads cached channelMessages');
        assert.strictEqual(scopedReadCalls.length, 2, 'preflight and final scoped snapshots');
        assert.deepStrictEqual(scopedReadCalls[0], { stream_id: 300, channel_user_id: 9001, limit: 50 });
        assert.deepStrictEqual(scopedReadCalls[1], { stream_id: 300, channel_user_id: 9001, limit: 50 });
        assert.strictEqual(defaultReadCalls.length, 1);
        assert.deepStrictEqual(defaultReadCalls[0], { stream_id: 300, limit: 50, types: ['chat'] });
        assert.ok(!JSON.stringify(firstFresh).includes('deleted line'));
        assert.ok(!JSON.stringify(firstFresh).includes('already expired'));
        assert.ok(!JSON.stringify(firstFresh).includes('donation line'));
        assert.ok(!JSON.stringify(firstFresh).includes('OPTED_OUT_SECRET_LINE'), 'opted-out generic human text never reaches windows');
        const firstPrompt = judgePrompt(makeBlindPairs(firstFresh, { seed: 3 }).pairs);
        assert.ok(!firstPrompt.includes('OPTED_OUT_SECRET_LINE'), 'opted-out generic human text never reaches the judge prompt');

        // Injected consent-scoped + generic readers keep the same separation.
        const injectedConsent = await readRealismWindows(777, {
            streamId: 55,
            windowLines: 1,
            readViewerStyleMessages: async () => ({ messages: [humanRow(2, 'consented human', { stream_id: 55 })] }),
            readMessages: async () => ({ messages: [
                botRow(4, 'bot reply', { stream_id: 55 }),
                humanRow(3, 'OPTED_OUT_INJECTED', { stream_id: 55 }),
                humanRow(1, 'another opted out', { stream_id: 55 }),
            ] }),
        });
        assert.deepStrictEqual(injectedConsent, [{ id: '1', real: ['consented human'], bot: ['bot reply'] }]);
        assert.ok(!JSON.stringify(injectedConsent).includes('OPTED_OUT_INJECTED'));

        // Time/id progresses: the previously visible row expires/deletes, new rows arrive; fresh call returns current rows.
        serverRows = [
            botRow(30, '(AI) bot newest', { stream_id: 300 }),
            humanRow(29, 'fresh after deletion', { stream_id: 300 }),
            botRow(28, 'bot middle', { stream_id: 300 }),
            humanRow(27, 'newest fresh', { stream_id: 300 }),
            humanRow(22, 'expiring later', { stream_id: 300, auto_delete_at: expiredAt }),
            humanRow(23, 'deleted line', { stream_id: 300, deleted: true }),
        ];
        scopedRows = [
            humanRow(29, 'fresh after deletion', { stream_id: 300 }),
            humanRow(27, 'newest fresh', { stream_id: 300 }),
        ];
        const secondFresh = await readRealismWindows(9001, { windowLines: 2, maxRows: 50 });
        assert.strictEqual(scopedReadCalls.length, 4, 'a fresh scoped read happens on every call');
        assert.strictEqual(defaultReadCalls.length, 2, 'a fresh bot-source read happens on every call (no cache/TTL reuse)');
        assert.deepStrictEqual(secondFresh, [{
            id: '1',
            real: ['newest fresh', 'fresh after deletion'],
            bot: ['bot middle', 'bot newest'],
        }]);
        assert.ok(!JSON.stringify(secondFresh).includes('expiring later'));
        assert.ok(!JSON.stringify(secondFresh).includes('deleted line'));
        assert.strictEqual(staleCacheCalls, 0);

        // Fresh default Chat read with raw Chat-shaped rows: mixed visible/deleted/expired/filtered/hidden/
        // moderated/relay-masked rows around a deterministic expiry boundary; hidden rows never appear.
        liveStreamId = 301;
        serverRows = [
            botRow(40, 'visible bot newest', { stream_id: 301 }),
            humanRow(39, 'visible newest', { stream_id: 301 }),
            botRow(38, 'visible bot older', { stream_id: 301 }),
            humanRow(37, 'filtered newest', { stream_id: 301, is_filtered: 1 }),
            humanRow(36, 'filtered bool newest', { stream_id: 301, filtered: true }),
            humanRow(35, 'hidden newest', { stream_id: 301, hidden: true }),
            humanRow(34, 'moderated newest', { stream_id: 301, moderated: true }),
            humanRow(33, 'expired flag newest', { stream_id: 301, expired: true }),
            humanRow(32, 'expiry boundary newest', { stream_id: 301, auto_delete_at: '2026-12-20 12:00:00' }),
            humanRow(31, 'expiry future valid', { stream_id: 301, auto_delete_at: '2026-12-20 12:00:01' }),
            humanRow(30, 'expires past newest', { stream_id: 301, expires_at: '2026-12-20 11:00:00' }),
            humanRow(29, 'relay masked newest', { stream_id: 301, username: '[Twitch] alice_1', source_platform: 'twitch', relay_hidden: true }),
            humanRow(28, 'deleted newest', { stream_id: 301, is_deleted: 1 }),
            humanRow(27, 'OPTED_OUT_THIRD', { stream_id: 301 }),
        ];
        scopedRows = [
            humanRow(39, 'visible newest', { stream_id: 301 }),
            humanRow(31, 'expiry future valid', { stream_id: 301, auto_delete_at: '2026-12-20 12:00:01' }),
        ];
        const thirdFresh = await readRealismWindows(9001, { windowLines: 2, maxRows: 50, now: liveNow });
        assert.deepStrictEqual(thirdFresh, [{
            id: '1',
            real: ['expiry future valid', 'visible newest'],
            bot: ['visible bot older', 'visible bot newest'],
        }]);
        const thirdJson = JSON.stringify(thirdFresh);
        for (const hiddenText of [
            'filtered newest', 'filtered bool newest', 'hidden newest', 'moderated newest', 'expired flag newest',
            'expiry boundary newest', 'expires past newest', 'relay masked newest', 'deleted newest', 'OPTED_OUT_THIRD',
        ]) {
            assert.ok(!thirdJson.includes(hiddenText), `fresh read omits hidden row: ${hiddenText}`);
        }
        assert.strictEqual(scopedReadCalls.length, 6, 'each fresh call asks Chat scoped reader again');
        assert.strictEqual(defaultReadCalls.length, 3, 'each fresh call asks the generic bot reader again');
        assert.deepStrictEqual(scopedReadCalls[4], { stream_id: 301, channel_user_id: 9001, limit: 50 });
        assert.deepStrictEqual(scopedReadCalls[5], { stream_id: 301, channel_user_id: 9001, limit: 50 });
        assert.deepStrictEqual(defaultReadCalls[2], { stream_id: 301, limit: 50, types: ['chat'] });
        assert.strictEqual(staleCacheCalls, 0, 'fresh read never uses the cached channelMessages reader');
        liveStreamId = 300;

        // Bot-source outage after a good scoped human read answers [] — never stale rows or generic humans.
        scopedRows = [humanRow(51, 'outage human', { stream_id: 300 })];
        serverRows = [botRow(52, 'outage bot', { stream_id: 300 })];
        for (const reader of [
            async (params) => { defaultReadCalls.push(params); return null; },
            async () => { throw new Error('Chat down'); },
            async () => ({ ok: false }),
            async () => ({ messages: 'not-an-array' }),
        ]) {
            chatClient.readMessages = reader;
            assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), []);
        }
        installReaders();

        // Scoped consent read outage/disable/absence fails closed before any generic human fallback.
        serverRows = [
            botRow(53, 'must not read bots', { stream_id: 300 }),
            humanRow(54, 'OPTED_OUT_GENERIC_ONLY', { stream_id: 300 }),
        ];
        scopedRows = [humanRow(51, 'outage human', { stream_id: 300 })];
        for (const reader of [
            async (params) => { scopedReadCalls.push(params); return null; },
            async () => { throw new Error('scoped down'); },
            async () => ({ ok: false }),
            async () => ({ messages: 'not-an-array' }),
        ]) {
            chatClient.readViewerStyleMessages = reader;
            const genericBefore = defaultReadCalls.length;
            assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), []);
            assert.strictEqual(defaultReadCalls.length, genericBefore, 'scoped failure never falls back to generic human history');
        }
        chatClient.readViewerStyleMessages = undefined;
        const genericBeforeMissing = defaultReadCalls.length;
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), []);
        assert.strictEqual(defaultReadCalls.length, genericBeforeMissing, 'missing scoped reader fails closed');
        installReaders();

        // Missing/errored/mismatched current stream and invalid explicit stream id fail closed before reads.
        scopedRows = [humanRow(55, 'stream human', { stream_id: 300 })];
        serverRows = [botRow(56, 'stream bot', { stream_id: 300 })];
        const scopedBefore = scopedReadCalls.length;
        const genericBefore = defaultReadCalls.length;
        db.getCurrentPublishedStyleBroadcast = async () => null;
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), [], 'unpublished reservation is not a current stream');
        db.getCurrentPublishedStyleBroadcast = async () => { throw new Error('db down'); };
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), []);
        db.isAiDerivationEnabledStrict = async () => false;
        db.getCurrentPublishedStyleBroadcast = async (userId) => ({ id: 300, user_id: Number(userId), is_live: 1 });
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), [], 'consent denial fails closed');
        db.isAiDerivationEnabledStrict = async () => { throw new Error('consent lookup down'); };
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), [], 'consent lookup errors fail closed');
        db.isAiDerivationEnabledStrict = async () => true;
        db.getCurrentPublishedStyleBroadcast = async (userId) => ({ id: 999, user_id: Number(userId) + 1, is_live: 1 });
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1 }), [], 'stream owner mismatch fails closed');
        assert.deepStrictEqual(await readRealismWindows(9001, { windowLines: 1, streamId: 0 }), [], 'invalid explicit stream id fails closed');
        assert.strictEqual(scopedReadCalls.length, scopedBefore);
        assert.strictEqual(defaultReadCalls.length, genericBefore);
        db.getCurrentPublishedStyleBroadcast = async (userId) => (liveStreamId == null ? null : { id: liveStreamId, user_id: Number(userId), is_live: 1, visibility: 'public' });
        assert.strictEqual(staleCacheCalls, 0, 'aggregate outage never falls back to the cached reader');

        // Default reads pass the bounded limit to both Chat reads.
        scopedRows = [];
        serverRows = [];
        await readRealismWindows(9001, { maxRows: 900 });
        assert.deepStrictEqual(scopedReadCalls.pop(), { stream_id: 300, channel_user_id: 9001, limit: 500 });
        assert.deepStrictEqual(defaultReadCalls.pop(), { stream_id: 300, limit: 500, types: ['chat'] });
        await readRealismWindows(9001, { maxRows: 123 });
        assert.deepStrictEqual(scopedReadCalls.pop(), { stream_id: 300, channel_user_id: 9001, limit: 123 });
        assert.deepStrictEqual(defaultReadCalls.pop(), { stream_id: 300, limit: 123, types: ['chat'] });
        await readRealismWindows('9002', {});
        assert.deepStrictEqual(scopedReadCalls.pop(), { stream_id: 300, channel_user_id: 9002, limit: 500 });
        assert.deepStrictEqual(defaultReadCalls.pop(), { stream_id: 300, limit: 500, types: ['chat'] });

        // Chat's newest-first rows without ids are reversed to chronological order by the default reader.
        liveStreamId = 1;
        scopedRows = [
            { username: 'h', message: 'newest human', message_type: 'chat' },
            { username: 'h', message: 'oldest human', message_type: 'chat' },
        ].map(withRowDefaults);
        serverRows = [
            { username: 'b', message: 'newest bot', message_type: 'chat', is_ai_viewer: true },
            { username: 'b', message: 'oldest bot', message_type: 'chat', is_ai_viewer: true },
        ].map(withRowDefaults);
        assert.deepStrictEqual(await readRealismWindows(9004, { windowLines: 2 }), [{
            id: '1',
            real: ['oldest human', 'newest human'],
            bot: ['oldest bot', 'newest bot'],
        }]);
        assert.deepStrictEqual(scopedReadCalls.pop(), { stream_id: 1, channel_user_id: 9004, limit: 500 });
        assert.deepStrictEqual(defaultReadCalls.pop(), { stream_id: 1, limit: 500, types: ['chat'] });

        // Finding 2: the later ordinary-history read cannot leave judge input stale. The final
        // consent-scoped snapshot is taken after ordinary history, so opt-out/deletion/filter/relay/
        // expiry/stream changes there replace the earlier preflight rows or drop the result.
        let liveScoped = [
            humanRow(1, 'stale human one', { stream_id: 55 }),
            humanRow(2, 'stale human two', { stream_id: 55 }),
        ];
        const order = [];
        const revalidated = await readRealismWindows(9010, {
            streamId: 55,
            windowLines: 2,
            readViewerStyleMessages: async () => { order.push('scoped'); return { messages: liveScoped.slice() }; },
            readMessages: async () => {
                order.push('generic');
                liveScoped = [
                    humanRow(2, 'fresh human two', { stream_id: 55 }),
                    humanRow(3, 'fresh human three', { stream_id: 55 }),
                ];
                return { messages: [
                    botRow(4, 'bot line one', { stream_id: 55 }),
                    botRow(5, 'bot line two', { stream_id: 55 }),
                ] };
            },
        });
        assert.deepStrictEqual(order, ['scoped', 'generic', 'scoped'], 'eligibility recheck happens after ordinary history');
        assert.deepStrictEqual(revalidated, [{ id: '1', real: ['fresh human two', 'fresh human three'], bot: ['bot line one', 'bot line two'] }]);
        assert.ok(!JSON.stringify(revalidated).includes('stale human'));

        // If the final snapshot is empty (opt-out/deletion/moderation/relay/expiry/stream replacement),
        // the earlier preflight rows never leak.
        let emptied = true;
        const emptyRecheck = await readRealismWindows(9012, {
            streamId: 55,
            windowLines: 2,
            readViewerStyleMessages: async (params) => {
                if (!emptied) return { messages: [] };
                emptied = false;
                return { messages: [humanRow(1, 'preflight human', { stream_id: 55 }), humanRow(2, 'preflight human two', { stream_id: 55 })] };
            },
            readMessages: async () => ({ messages: [botRow(4, 'bot one', { stream_id: 55 }), botRow(5, 'bot two', { stream_id: 55 })] }),
        });
        assert.deepStrictEqual(emptyRecheck, [], 'empty final snapshot drops preflight humans and returns []');

        // Stream replacement / consent revocation after ordinary history discards before final snapshot.
        let resolveCalls = 0;
        let scopedAfterSwitch = 0;
        const switched = await readRealismWindows(9013, {
            resolveStreamId: async () => (++resolveCalls === 1 ? 55 : 56),
            windowLines: 2,
            readViewerStyleMessages: async () => { scopedAfterSwitch++; return { messages: [humanRow(1, 'human A', { stream_id: 55 }), humanRow(2, 'human B', { stream_id: 55 })] }; },
            readMessages: async () => ({ messages: [botRow(4, 'bot A', { stream_id: 55 }), botRow(5, 'bot B', { stream_id: 55 })] }),
        });
        assert.deepStrictEqual(switched, [], 'stream replacement between snapshots discards the result');
        assert.strictEqual(resolveCalls, 2);
        assert.strictEqual(scopedAfterSwitch, 1, 'no final scoped read after the stream changed');

        // A bot row made ineligible during the final snapshot await is dropped at handoff.
        let botRowMut = botRow(4, 'bot mut one', { stream_id: 55 });
        let scopedCallsMut = 0;
        const botRecheck = await readRealismWindows(9014, {
            streamId: 55,
            windowLines: 2,
            readViewerStyleMessages: async () => {
                scopedCallsMut++;
                if (scopedCallsMut === 2) botRowMut.is_deleted = 1;
                return { messages: [humanRow(1, 'human A', { stream_id: 55 }), humanRow(2, 'human B', { stream_id: 55 })] };
            },
            readMessages: async () => ({ messages: [botRowMut] }),
        });
        assert.deepStrictEqual(botRecheck, [], 'bot cohort eligibility is rechecked at handoff after the final snapshot');
    } finally {
        chatClient.readMessages = originalReadMessages;
        chatClient.readViewerStyleMessages = originalReadViewerStyleMessages;
        chatReads.channelMessages = originalChannelMessages;
        db.getStreamByUserId = originalGetStreamByUserId;
        db.getCurrentPublishedStyleBroadcast = originalPublishedStyleBroadcast;
        db.isAiDerivationEnabledStrict = originalStrictConsent;
    }

    console.log('ai viewers realism windows: all checks passed');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
