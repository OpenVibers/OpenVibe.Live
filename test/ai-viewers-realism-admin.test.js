'use strict';
require('./helpers/no-db-guard.js');
const assert = require('node:assert/strict');
const Module = require('node:module');
const {
    buildRealismAdminReport,
    sanitizeRealismAdminReport,
    formatRealismAdminJson,
    renderRealismAdminCard,
    renderRealismAdminReport,
    LIMITS,
} = require('../server/ai/viewers/realism-admin');

// Faithful local copy of the Live#1620 helper contract so these tests pass before ./realism merges.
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

function fixtureMakeBlindPairs(windows, { seed = 1, maxLines = 8, maxChars = 400 } = {}) {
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

function fixtureJudgePrompt(pairs) {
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

function fixtureScoreBlindAnswers(key, answers) {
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

const fixtureHelpers = {
    buildPairs: fixtureMakeBlindPairs,
    judgePrompt: fixtureJudgePrompt,
    scoreAnswers: fixtureScoreBlindAnswers,
};

const FIXED_NOW = () => '2026-12-20T21:00:00.000Z';

function fixedDeps(overrides = {}) {
    const pairs = overrides.pairs || [
        { id: 'p1', a: ['one a'], b: ['one b'] },
        { id: 'p2', a: ['two a'], b: ['two b'] },
    ];
    const key = overrides.key || [
        { id: 'p1', realSide: 'a' },
        { id: 'p2', realSide: 'b' },
    ];
    return {
        buildPairs: overrides.buildPairs || (() => ({ pairs, key })),
        judgePrompt: overrides.judgePrompt || (() => 'Judge these pairs.'),
        scoreAnswers: overrides.scoreAnswers || fixtureScoreBlindAnswers,
    };
}

async function runFixed(judge, { deps = {}, options = {} } = {}) {
    return buildRealismAdminReport({
        windows: [{ real: ['r'], bot: ['b'] }],
        deps: fixedDeps(deps),
        judge,
        now: FIXED_NOW,
        ...options,
    });
}

function pickSummary(report) {
    return {
        ok: report.ok,
        pairs: report.pairs,
        judged: report.judged,
        fooled: report.fooled,
        real_correct: report.real_correct,
        realism: report.realism,
        judge_accuracy: report.judge_accuracy,
        reason: report.reason,
    };
}

async function main() {
    // ── Full round trip with faithful helper fixture ──────────────
    const SECRETS = [
        '@alice_secret',
        'RAW_REAL_ONE',
        'RAW_REAL_TWO',
        'RAW_REAL_THREE',
        'RAW_REAL_FOUR',
        'BOT_LINE_ONE',
        'BOT_LINE_TWO',
        'BOT_LINE_THREE',
        'BOT_LINE_FOUR',
    ];
    const windows = [
        { id: 'w1', real: ['@alice_secret RAW_REAL_ONE', 'second real line'], bot: ['BOT_LINE_ONE', 'bot second line'] },
        { id: 'w2', real: ['RAW_REAL_TWO'], bot: ['BOT_LINE_TWO', 'extra bot line'] },
        { id: 'w3', real: ['RAW_REAL_THREE', 'real three b'], bot: ['BOT_LINE_THREE'] },
        { id: 'w4', real: ['RAW_REAL_FOUR'], bot: ['BOT_LINE_FOUR'] },
    ];
    const expectedBuilt = fixtureMakeBlindPairs(windows, { seed: 7, maxLines: 8, maxChars: 400 });
    assert.strictEqual(expectedBuilt.key.length, 4);
    const expectedAnswers = {};
    expectedBuilt.key.forEach((entry, i) => {
        expectedAnswers[entry.id] = i < 3
            ? (entry.realSide === 'a' ? 'B' : 'A')
            : (entry.realSide === 'a' ? 'A' : 'B');
    });

    let judgeCalls = 0;
    let capturedPrompt = null;
    let capturedOptions = null;
    const judge = async (prompt, options) => {
        judgeCalls += 1;
        capturedPrompt = prompt;
        capturedOptions = options;
        return expectedAnswers;
    };
    const report = await buildRealismAdminReport({
        windows,
        deps: fixtureHelpers,
        judge,
        seed: 7,
        maxTokens: 123,
        maxLines: 8,
        maxChars: 400,
        now: FIXED_NOW,
    });
    assert.strictEqual(judgeCalls, 1);
    assert.ok(capturedPrompt.includes('Pair 1'));
    assert.ok(capturedPrompt.includes('RAW_REAL_ONE'), 'the judge prompt carries the window lines');
    assert.ok(!capturedPrompt.includes('realSide'), 'the prompt never carries the key side marker');
    assert.ok(!capturedPrompt.includes('"key"'), 'the prompt never carries the key object');
    assert.deepStrictEqual(capturedOptions, { maxTokens: 123, timeoutMs: 15000 });
    assert.deepStrictEqual(report, {
        ok: true,
        realism: 75,
        judge_accuracy: 25,
        pairs: 4,
        judged: 4,
        fooled: 3,
        real_correct: 1,
        generated_at: '2026-12-20T21:00:00.000Z',
        window_count: 4,
        line_limits: { max_lines: 8, max_chars: 400 },
        max_windows: 10,
        seed: 7,
        reason: null,
    });

    const serialized = JSON.stringify(report);
    for (const secret of SECRETS) {
        assert.ok(!serialized.includes(secret), `report leaked ${secret}`);
    }
    assert.ok(!serialized.includes('Pair 1'));
    assert.ok(!serialized.includes('realSide'));
    assert.ok(!serialized.includes('judge prompt'));

    const card = renderRealismAdminCard(report);
    const html = renderRealismAdminReport(report);
    assert.strictEqual(card, renderRealismAdminCard(report), 'card rendering is deterministic');
    assert.strictEqual(html, renderRealismAdminReport(report), 'report rendering is deterministic');
    for (const output of [card, html]) {
        for (const secret of SECRETS) assert.ok(!output.includes(secret), `card leaked ${secret}`);
        assert.ok(!output.includes('Pair 1'));
        assert.ok(!output.includes('realSide'));
    }
    assert.ok(card.includes('<span class="ov-admin-realism-value">75%</span>'));
    assert.ok(card.includes('<dt>Judge accuracy</dt><dd>25%</dd>'));
    assert.ok(card.includes('<dt>Pairs</dt><dd>4</dd>'));
    assert.ok(card.includes('<dt>Judged</dt><dd>4</dd>'));
    assert.ok(card.includes('<dt>Fooled</dt><dd>3</dd>'));
    assert.ok(card.includes('Generated <time datetime="2026-12-20T21:00:00.000Z">2026-12-20T21:00:00.000Z</time>'));
    assert.ok(card.includes('4 windows'));
    assert.ok(card.includes('Reported only; never used to gate AI viewers.'));
    assert.ok(html.includes(card));
    assert.ok(html.includes('<article class="ov-admin-realism-report" aria-label="AI viewer realism report">'));
    assert.ok(html.includes('<h2 class="ov-admin-realism-title">AI viewer realism report</h2>'));
    assert.ok(html.includes('Blind pairs of a real-chat window and a bot window'));

    const json = formatRealismAdminJson(report);
    assert.strictEqual(json, formatRealismAdminJson(report), 'JSON rendering is deterministic');
    assert.deepStrictEqual(JSON.parse(json), report);
    for (const secret of SECRETS) assert.ok(!json.includes(secret));

    const polluted = {
        ...report,
        raw_chat: 'RAW_REAL_ONE',
        prompt: capturedPrompt,
        key: [{ realSide: 'a' }],
        handles: ['@alice_secret'],
    };
    assert.deepStrictEqual(sanitizeRealismAdminReport(polluted), report);
    const pollutedJson = formatRealismAdminJson(polluted);
    for (const secret of SECRETS) assert.ok(!pollutedJson.includes(secret));
    assert.ok(!renderRealismAdminCard(polluted).includes('RAW_REAL_ONE'));

    // Extra helper fields and key markers are stripped before the prompt builder sees pairs.
    let seenPairs = null;
    const secretHelper = {
        buildPairs: () => ({
            pairs: [{
                id: 'p1', a: ['one'], b: ['two'], realSide: 'a', key: 'KEY_SECRET', prompt: 'PROMPT_SECRET',
            }],
            key: [{ id: 'p1', realSide: 'a', key: 'KEY_SECRET' }],
        }),
        judgePrompt: (pairs) => {
            seenPairs = pairs;
            return 'Judge prompt';
        },
        scoreAnswers: fixtureScoreBlindAnswers,
    };
    const stripped = await buildRealismAdminReport({
        windows: [{ real: ['r'], bot: ['b'] }],
        deps: secretHelper,
        judge: async () => ({ p1: 'A' }),
        now: FIXED_NOW,
    });
    assert.ok(Array.isArray(seenPairs));
    assert.strictEqual(seenPairs.length, 1);
    assert.deepStrictEqual(Object.keys(seenPairs[0]).sort(), ['a', 'b', 'id']);
    assert.ok(!JSON.stringify(seenPairs).includes('KEY_SECRET'));
    assert.ok(!JSON.stringify(seenPairs).includes('PROMPT_SECRET'));
    assert.ok(!JSON.stringify(stripped).includes('KEY_SECRET'));
    assert.strictEqual(stripped.ok, true);
    assert.strictEqual(stripped.judged, 1);
    assert.strictEqual(stripped.realism, 0);

    // ── Judge answer parsing: object, string, fences, numeric keys, lowercase ──
    const lowerObject = await runFixed(async () => ({ p1: ' b ', p2: 'A' }));
    assert.deepStrictEqual(pickSummary(lowerObject), {
        ok: true, pairs: 2, judged: 2, fooled: 2, real_correct: 0,
        realism: 100, judge_accuracy: 0, reason: null,
    });

    const jsonString = await runFixed(async () => '{"p1":"A","p2":"B"}');
    assert.deepStrictEqual(pickSummary(jsonString), {
        ok: true, pairs: 2, judged: 2, fooled: 0, real_correct: 2,
        realism: 0, judge_accuracy: 100, reason: null,
    });

    const fenced = await runFixed(async () => '```json\n{"p1":"a","p2":"B","extra":"A"}\n```');
    assert.deepStrictEqual(pickSummary(fenced), {
        ok: true, pairs: 2, judged: 2, fooled: 0, real_correct: 2,
        realism: 0, judge_accuracy: 100, reason: null,
    });

    const fencedProse = await runFixed(async () => 'Here are my picks:\n```\n{"p1":"B","p2":"A"}\n```\nThanks');
    assert.deepStrictEqual(pickSummary(fencedProse), {
        ok: true, pairs: 2, judged: 2, fooled: 2, real_correct: 0,
        realism: 100, judge_accuracy: 0, reason: null,
    });

    const numericKeys = await runFixed(async () => '{"1":"A","2":"A"}', {
        deps: {
            pairs: [{ id: 'alpha', a: ['a'], b: ['b'] }, { id: 'beta', a: ['a'], b: ['b'] }],
            key: [{ id: 'alpha', realSide: 'a' }, { id: 'beta', realSide: 'b' }],
        },
    });
    assert.deepStrictEqual(pickSummary(numericKeys), {
        ok: true, pairs: 2, judged: 2, fooled: 1, real_correct: 1,
        realism: 50, judge_accuracy: 50, reason: null,
    });

    const numericObject = await runFixed(async () => ({ 1: 'a', 2: 'B' }), {
        deps: {
            pairs: [{ id: 'alpha', a: ['a'], b: ['b'] }, { id: 'beta', a: ['a'], b: ['b'] }],
            key: [{ id: 'alpha', realSide: 'a' }, { id: 'beta', realSide: 'b' }],
        },
    });
    assert.deepStrictEqual(pickSummary(numericObject), {
        ok: true, pairs: 2, judged: 2, fooled: 0, real_correct: 2,
        realism: 0, judge_accuracy: 100, reason: null,
    });

    const sequentialIds = await runFixed(async () => '{"1":"A","2":"B"}', {
        deps: {
            pairs: [{ id: '1', a: ['a'], b: ['b'] }, { id: '2', a: ['a'], b: ['b'] }],
            key: [{ id: '1', realSide: 'a' }, { id: '2', realSide: 'b' }],
        },
    });
    assert.deepStrictEqual(pickSummary(sequentialIds), {
        ok: true, pairs: 2, judged: 2, fooled: 0, real_correct: 2,
        realism: 0, judge_accuracy: 100, reason: null,
    }, 'sequential pair ids and displayed positions agree');

    const reorderedFull = await runFixed(async () => '{"1":"A","2":"B"}', {
        deps: {
            pairs: [{ id: '2', a: ['a'], b: ['b'] }, { id: '1', a: ['a'], b: ['b'] }],
            key: [{ id: '2', realSide: 'a' }, { id: '1', realSide: 'b' }],
        },
    });
    assert.deepStrictEqual(pickSummary(reorderedFull), {
        ok: true, pairs: 2, judged: 2, fooled: 0, real_correct: 2,
        realism: 0, judge_accuracy: 100, reason: null,
    }, 'displayed pair numbers bind to positions even when stored ids are reordered');

    const outOfOrderPartial = await runFixed(async () => ({ 1: 'A' }), {
        deps: {
            pairs: [{ id: '2', a: ['a'], b: ['b'] }, { id: '1', a: ['a'], b: ['b'] }],
            key: [{ id: '2', realSide: 'a' }, { id: '1', realSide: 'b' }],
        },
    });
    assert.deepStrictEqual(pickSummary(outOfOrderPartial), {
        ok: true, pairs: 2, judged: 1, fooled: 0, real_correct: 1,
        realism: 0, judge_accuracy: 100, reason: null,
    }, 'a partial numeric reply binds to displayed position 1, not stored id 1 of another pair');

    const reorderedPositionTwo = await runFixed(async () => ({ 2: 'B' }), {
        deps: {
            pairs: [{ id: '2', a: ['a'], b: ['b'] }, { id: '1', a: ['a'], b: ['b'] }],
            key: [{ id: '2', realSide: 'a' }, { id: '1', realSide: 'b' }],
        },
    });
    assert.deepStrictEqual(pickSummary(reorderedPositionTwo), {
        ok: true, pairs: 2, judged: 1, fooled: 0, real_correct: 1,
        realism: 0, judge_accuracy: 100, reason: null,
    }, 'numeric key "2" means displayed pair 2, not stored id "2" of pair 1');

    const mixedIdPosition = await runFixed(async () => ({ 1: 'A', p3: 'B' }), {
        deps: {
            pairs: [
                { id: '2', a: ['a'], b: ['b'] },
                { id: '1', a: ['a'], b: ['b'] },
                { id: 'p3', a: ['a'], b: ['b'] },
            ],
            key: [
                { id: '2', realSide: 'a' },
                { id: '1', realSide: 'b' },
                { id: 'p3', realSide: 'a' },
            ],
        },
    });
    assert.deepStrictEqual(pickSummary(mixedIdPosition), {
        ok: true, pairs: 3, judged: 2, fooled: 1, real_correct: 1,
        realism: 50, judge_accuracy: 50, reason: null,
    }, 'mixed displayed-position and stored-id keys both resolve without dropping valid picks');

    const unmatchedNumericStoredId = await runFixed(async () => ({ 2: 'B' }), {
        deps: {
            pairs: [{ id: '2', a: ['a'], b: ['b'] }],
            key: [{ id: '2', realSide: 'a' }],
        },
    });
    assert.deepStrictEqual(pickSummary(unmatchedNumericStoredId), {
        ok: true, pairs: 1, judged: 0, fooled: 0, real_correct: 0,
        realism: null, judge_accuracy: null, reason: 'no_judged_pairs',
    }, 'an unmatched numeric answer never falls back to a stored pair id');
    assert.ok(renderRealismAdminCard(unmatchedNumericStoredId).includes('not enough judged pairs'));
    assert.ok(!renderRealismAdminCard(unmatchedNumericStoredId).includes('%'));

    const conflictingPositionAndStoredId = await runFixed(async () => ({ 1: 'A', p1: 'B' }), {
        deps: {
            pairs: [{ id: 'p1', a: ['a'], b: ['b'] }, { id: 'p2', a: ['a'], b: ['b'] }],
            key: [{ id: 'p1', realSide: 'a' }, { id: 'p2', realSide: 'b' }],
        },
    });
    assert.deepStrictEqual(pickSummary(conflictingPositionAndStoredId), {
        ok: true, pairs: 2, judged: 0, fooled: 0, real_correct: 0,
        realism: null, judge_accuracy: null, reason: 'no_judged_pairs',
    }, 'conflicting displayed-position and stored-id picks for one pair are ignored');

    const agreeingPositionAndStoredId = await runFixed(async () => ({ 2: 'b', p2: 'B' }), {
        deps: {
            pairs: [{ id: 'p1', a: ['a'], b: ['b'] }, { id: 'p2', a: ['a'], b: ['b'] }],
            key: [{ id: 'p1', realSide: 'a' }, { id: 'p2', realSide: 'b' }],
        },
    });
    assert.deepStrictEqual(pickSummary(agreeingPositionAndStoredId), {
        ok: true, pairs: 2, judged: 1, fooled: 0, real_correct: 1,
        realism: 0, judge_accuracy: 100, reason: null,
    }, 'agreeing position and stored-id keys bind once when unambiguous');

    for (const storedId of ['0', '02', '-1', '1.0', '1e2']) {
        const numericStoredId = await runFixed(async () => ({ [storedId]: 'A' }), {
            deps: {
                pairs: [{ id: storedId, a: ['a'], b: ['b'] }],
                key: [{ id: storedId, realSide: 'a' }],
            },
        });
        assert.deepStrictEqual(pickSummary(numericStoredId), {
            ok: true, pairs: 1, judged: 0, fooled: 0, real_correct: 0,
            realism: null, judge_accuracy: null, reason: 'no_judged_pairs',
        }, `numeric answer ${storedId} never falls back to stored id`);
    }

    const positionalWithNumericStoredId = await runFixed(async () => ({ 1: 'A' }), {
        deps: {
            pairs: [{ id: '2', a: ['a'], b: ['b'] }],
            key: [{ id: '2', realSide: 'a' }],
        },
    });
    assert.deepStrictEqual(pickSummary(positionalWithNumericStoredId), {
        ok: true, pairs: 1, judged: 1, fooled: 0, real_correct: 1,
        realism: 0, judge_accuracy: 100, reason: null,
    }, 'displayed position 1 still binds when the stored id is numeric');

    const mixedUnmatchedNumericConflict = await runFixed(async () => ({ 2: 'A', p2: 'B' }), {
        deps: {
            pairs: [{ id: '2', a: ['a'], b: ['b'] }, { id: 'p2', a: ['a'], b: ['b'] }],
            key: [{ id: '2', realSide: 'a' }, { id: 'p2', realSide: 'b' }],
        },
    });
    assert.deepStrictEqual(pickSummary(mixedUnmatchedNumericConflict), {
        ok: true, pairs: 2, judged: 0, fooled: 0, real_correct: 0,
        realism: null, judge_accuracy: null, reason: 'no_judged_pairs',
    }, 'numeric key 2 binds displayed pair 2 (not stored id 2), and conflicts with its stored-id key are ignored');

    const ignoredPositionExtras = await runFixed(async () => ({ 0: 'A', 3: 'B', p1: 'A', p2: 'C' }));
    assert.deepStrictEqual(pickSummary(ignoredPositionExtras), {
        ok: true, pairs: 2, judged: 1, fooled: 0, real_correct: 1,
        realism: 0, judge_accuracy: 100, reason: null,
    }, 'out-of-range numeric keys and malformed values are ignored');

    const partial = await runFixed(async () => ({ p1: 'A', unknown: 'B' }));
    assert.deepStrictEqual(pickSummary(partial), {
        ok: true, pairs: 2, judged: 1, fooled: 0, real_correct: 1,
        realism: 0, judge_accuracy: 100, reason: null,
    });

    const malformedValues = await runFixed(async () => ({ p1: 'C', p2: 42, p3: null, other: 'A' }));
    assert.deepStrictEqual(pickSummary(malformedValues), {
        ok: true, pairs: 2, judged: 0, fooled: 0, real_correct: 0,
        realism: null, judge_accuracy: null, reason: 'no_judged_pairs',
    }, 'malformed answers never produce a deceptive zero score');
    assert.ok(renderRealismAdminCard(malformedValues).includes('not enough judged pairs'));
    assert.ok(!renderRealismAdminCard(malformedValues).includes('%'));

    const emptyObject = await runFixed(async () => ({}));
    assert.strictEqual(emptyObject.ok, true);
    assert.strictEqual(emptyObject.pairs, 2);
    assert.strictEqual(emptyObject.judged, 0);
    assert.strictEqual(emptyObject.realism, null);
    assert.strictEqual(emptyObject.judge_accuracy, null);
    assert.strictEqual(emptyObject.reason, 'no_judged_pairs');

    const badJudgeValues = [
        '', '   ', 'not json', '```json\n{bad}\n```', '[]', '[1]', '{"p1":"A"',
        'x'.repeat(LIMITS.judgeResponseChars + 1), 42, null, undefined, true, ['A', 'B'],
    ];
    for (const value of badJudgeValues) {
        const bad = await runFixed(async () => value);
        assert.deepStrictEqual(pickSummary(bad), {
            ok: true, pairs: 2, judged: 0, fooled: 0, real_correct: 0,
            realism: null, judge_accuracy: null, reason: 'judge_failed',
        }, `malformed judge output ${String(value).slice(0, 20)} is handled quietly`);
    }

    const deceptiveScore = await runFixed(async () => ({ p1: 'A', p2: 'B' }), {
        deps: {
            scoreAnswers: () => ({
                pairs: 2, judged: 0, fooled: 0, real_correct: 0, realism: 0, judge_accuracy: 0,
            }),
        },
    });
    assert.strictEqual(deceptiveScore.ok, true);
    assert.strictEqual(deceptiveScore.judged, 0);
    assert.strictEqual(deceptiveScore.realism, null);
    assert.strictEqual(deceptiveScore.judge_accuracy, null);
    assert.strictEqual(deceptiveScore.reason, 'no_judged_pairs');
    assert.ok(renderRealismAdminCard(deceptiveScore).includes('not enough judged pairs'));
    assert.ok(!renderRealismAdminCard(deceptiveScore).includes('%'));

    // ── Judge errors, rejections and timeouts ─────────────────────
    const thrown = await runFixed(() => { throw new Error('RAW_REAL_ONE judge exploded'); });
    assert.deepStrictEqual(pickSummary(thrown), {
        ok: true, pairs: 2, judged: 0, fooled: 0, real_correct: 0,
        realism: null, judge_accuracy: null, reason: 'judge_failed',
    });
    assert.ok(!JSON.stringify(thrown).includes('RAW_REAL_ONE'));
    assert.ok(!JSON.stringify(thrown).includes('exploded'));

    const rejected = await runFixed(() => Promise.reject(new Error('RAW_REAL_ONE rejected')));
    assert.deepStrictEqual(pickSummary(rejected), {
        ok: true, pairs: 2, judged: 0, fooled: 0, real_correct: 0,
        realism: null, judge_accuracy: null, reason: 'judge_failed',
    });
    assert.ok(!JSON.stringify(rejected).includes('RAW_REAL_ONE'));

    const started = Date.now();
    const timedOut = await runFixed(() => new Promise(() => {}), { options: { timeoutMs: 20 } });
    assert.ok(Date.now() - started < 2000, 'a hanging judge times out promptly');
    assert.deepStrictEqual(pickSummary(timedOut), {
        ok: true, pairs: 2, judged: 0, fooled: 0, real_correct: 0,
        realism: null, judge_accuracy: null, reason: 'judge_failed',
    });

    // ── Missing helpers / missing judge ───────────────────────────
    const noJudge = await buildRealismAdminReport({
        windows: [{ real: ['r'], bot: ['b'] }],
        deps: fixedDeps(),
        now: FIXED_NOW,
    });
    assert.deepStrictEqual(noJudge, { ok: false, reason: 'judge_unavailable' });
    const badJudge = await buildRealismAdminReport({
        windows: [{ real: ['r'], bot: ['b'] }],
        deps: fixedDeps(),
        judge: 'not a function',
        now: FIXED_NOW,
    });
    assert.deepStrictEqual(badJudge, { ok: false, reason: 'judge_unavailable' });
    assert.deepStrictEqual(await buildRealismAdminReport(), { ok: false, reason: 'judge_unavailable' });

    const originalLoad = Module._load;
    let interceptedRealism = 0;
    Module._load = function (request, parent, isMain) {
        if (request === './realism' && parent && typeof parent.filename === 'string'
            && parent.filename.endsWith('/server/ai/viewers/realism-admin.js')) {
            interceptedRealism += 1;
            const err = new Error('Cannot find module ./realism');
            err.code = 'MODULE_NOT_FOUND';
            throw err;
        }
        return originalLoad.apply(this, arguments);
    };
    let missingHelpers;
    try {
        missingHelpers = await buildRealismAdminReport({
            windows: [{ real: ['r'], bot: ['b'] }],
            judge: async () => ({ p1: 'A' }),
            now: FIXED_NOW,
        });
    } finally {
        Module._load = originalLoad;
    }
    assert.ok(interceptedRealism >= 1, 'the default ./realism helper require is lazy');
    assert.deepStrictEqual(missingHelpers, { ok: false, reason: 'helpers_unavailable' });

    let interceptedWindows = 0;
    Module._load = function (request, parent, isMain) {
        if (request === './realism-windows' && parent && typeof parent.filename === 'string'
            && parent.filename.endsWith('/server/ai/viewers/realism-admin.js')) {
            interceptedWindows += 1;
            const err = new Error('Cannot find module ./realism-windows');
            err.code = 'MODULE_NOT_FOUND';
            throw err;
        }
        return originalLoad.apply(this, arguments);
    };
    let missingWindows;
    try {
        missingWindows = await buildRealismAdminReport({
            channelUserId: 7,
            deps: fixtureHelpers,
            judge: async () => ({}),
            now: FIXED_NOW,
        });
    } finally {
        Module._load = originalLoad;
    }
    assert.ok(interceptedWindows >= 1, 'the default ./realism-windows reader require is lazy');
    assert.deepStrictEqual(missingWindows, { ok: false, reason: 'helpers_unavailable' });

    // ── Helper invocation failures and malformed helper results ──
    const buildFailures = [
        ['throws', { buildPairs: () => { throw new Error('RAW_REAL_ONE build failed'); } }],
        ['null', { buildPairs: () => null }],
        ['mismatched key', { buildPairs: () => ({ pairs: [{ id: 'p1', a: ['a'], b: ['b'] }], key: [] }) }],
        ['duplicate ids', {
            buildPairs: () => ({
                pairs: [
                    { id: 'p1', a: ['a'], b: ['b'] },
                    { id: 'p1', a: ['a2'], b: ['b2'] },
                ],
                key: [{ id: 'p1', realSide: 'a' }, { id: 'p1', realSide: 'b' }],
            }),
        }],
        ['bad realSide', {
            buildPairs: () => ({
                pairs: [{ id: 'p1', a: ['a'], b: ['b'] }],
                key: [{ id: 'p1', realSide: 'c' }],
            }),
        }],
        ['empty lines', {
            buildPairs: () => ({
                pairs: [{ id: 'p1', a: [], b: ['b'] }],
                key: [{ id: 'p1', realSide: 'a' }],
            }),
        }],
    ];
    for (const [label, depsOverride] of buildFailures) {
        let calls = 0;
        const bad = await runFixed(async () => {
            calls += 1;
            return { p1: 'A' };
        }, { deps: depsOverride });
        assert.deepStrictEqual(bad, { ok: false, reason: 'helper_failed' }, `buildPairs ${label}`);
        assert.strictEqual(calls, 0, `buildPairs ${label} never calls the judge`);
    }
    const tooManyPairs = await runFixed(async () => ({ p1: 'A' }), { options: { maxWindows: 1 } });
    assert.deepStrictEqual(tooManyPairs, { ok: false, reason: 'helper_failed' },
        'helper output over maxWindows is rejected');

    for (const judgePrompt of [
        () => { throw new Error('RAW_REAL_ONE prompt failed'); },
        () => 42,
        () => '   ',
        () => null,
    ]) {
        let calls = 0;
        const bad = await runFixed(async () => {
            calls += 1;
            return { p1: 'A' };
        }, { deps: { judgePrompt } });
        assert.deepStrictEqual(bad, { ok: false, reason: 'helper_failed' });
        assert.strictEqual(calls, 0, 'prompt failure never calls the judge');
    }

    const scoreFailures = [
        () => { throw new Error('RAW_REAL_ONE score failed'); },
        () => null,
        () => 'nope',
        () => [],
        () => ({}),
        () => ({ judged: 6, fooled: 0 }),
        () => ({ judged: 1, fooled: 2 }),
        () => ({ judged: '1', fooled: 0 }),
        () => ({ judged: 1, fooled: 0.5 }),
    ];
    for (const scoreAnswers of scoreFailures) {
        const bad = await runFixed(async () => ({ p1: 'A', p2: 'B' }), { deps: { scoreAnswers } });
        assert.deepStrictEqual(bad, { ok: false, reason: 'score_failed' });
    }

    // ── Window reader and window normalization ────────────────────
    let seenReader = null;
    const readReport = await buildRealismAdminReport({
        channelUserId: 42,
        deps: {
            buildPairs: () => ({
                pairs: [{ id: 'p1', a: ['hello'], b: ['yo'] }],
                key: [{ id: 'p1', realSide: 'a' }],
            }),
            judgePrompt: () => 'Judge these pairs.',
            scoreAnswers: fixtureScoreBlindAnswers,
            readWindows: async (channelUserId, options) => {
                seenReader = { channelUserId, options };
                return [{ id: 'w', real: ['hello'], bot: ['yo'] }];
            },
        },
        judge: async () => ({ p1: 'A' }),
        maxWindows: 3,
        maxLines: 5,
        maxChars: 50,
        botNames: ['AIBot', 7, '  ', 'Other', 'x'.repeat(200)],
        now: FIXED_NOW,
    });
    assert.deepStrictEqual(seenReader, {
        channelUserId: 42,
        options: {
            windowLines: 5,
            maxWindows: 3,
            maxLineChars: 50,
            botNames: ['AIBot', 'Other', 'x'.repeat(60)],
        },
    });
    assert.strictEqual(readReport.ok, true);
    assert.strictEqual(readReport.pairs, 1);
    assert.strictEqual(readReport.judged, 1);
    assert.strictEqual(readReport.fooled, 0);
    assert.strictEqual(readReport.realism, 0);
    assert.strictEqual(readReport.judge_accuracy, 100);
    assert.strictEqual(readReport.window_count, 1);
    assert.deepStrictEqual(readReport.line_limits, { max_lines: 5, max_chars: 50 });
    assert.strictEqual(readReport.max_windows, 3);

    for (const readWindows of [
        async () => { throw new Error('RAW_REAL_ONE reader failed'); },
        () => { throw new Error('RAW_REAL_ONE sync reader failed'); },
        async () => null,
        async () => 'nope',
        async () => ({ messages: [] }),
    ]) {
        let calls = 0;
        const empty = await buildRealismAdminReport({
            channelUserId: 5,
            deps: { ...fixedDeps(), readWindows },
            judge: async () => {
                calls += 1;
                return {};
            },
            now: FIXED_NOW,
        });
        assert.strictEqual(empty.ok, true);
        assert.strictEqual(empty.pairs, 0);
        assert.strictEqual(empty.judged, 0);
        assert.strictEqual(empty.fooled, 0);
        assert.strictEqual(empty.real_correct, 0);
        assert.strictEqual(empty.realism, null);
        assert.strictEqual(empty.judge_accuracy, null);
        assert.strictEqual(empty.window_count, 0);
        assert.strictEqual(empty.reason, 'no_pairs');
        assert.strictEqual(empty.generated_at, '2026-12-20T21:00:00.000Z');
        assert.strictEqual(calls, 0);
        assert.ok(!JSON.stringify(empty).includes('RAW_REAL_ONE'));
    }

    let readerCalls = 0;
    let emptyJudgeCalls = 0;
    const explicitEmpty = await buildRealismAdminReport({
        windows: [],
        channelUserId: 1,
        deps: {
            ...fixedDeps(),
            readWindows: async () => {
                readerCalls += 1;
                return [{ real: ['x'], bot: ['y'] }];
            },
        },
        judge: async () => {
            emptyJudgeCalls += 1;
            return {};
        },
        now: FIXED_NOW,
    });
    assert.strictEqual(readerCalls, 0, 'explicit windows never trigger the reader');
    assert.strictEqual(emptyJudgeCalls, 0, 'no pairs never calls the judge');
    assert.strictEqual(explicitEmpty.ok, true);
    assert.strictEqual(explicitEmpty.pairs, 0);
    assert.strictEqual(explicitEmpty.judged, 0);
    assert.strictEqual(explicitEmpty.realism, null);
    assert.strictEqual(explicitEmpty.judge_accuracy, null);
    assert.strictEqual(explicitEmpty.window_count, 0);
    assert.strictEqual(explicitEmpty.reason, 'no_pairs');

    let seenNormalized = null;
    const malformed = await buildRealismAdminReport({
        windows: [
            null, 7, 'x', [], { real: ['only real'] }, { bot: ['only bot'] }, { real: [], bot: [] },
            { id: 'ok', real: ['  r1  ', 'r2'], bot: ['b1'] },
        ],
        deps: {
            buildPairs: (normalizedWindows) => {
                seenNormalized = normalizedWindows;
                return { pairs: [], key: [] };
            },
            judgePrompt: () => 'prompt',
            scoreAnswers: fixtureScoreBlindAnswers,
        },
        judge: async () => ({}),
        now: FIXED_NOW,
    });
    assert.deepStrictEqual(seenNormalized, [{ id: 'ok', real: ['r1', 'r2'], bot: ['b1'] }]);
    assert.strictEqual(malformed.ok, true);
    assert.strictEqual(malformed.window_count, 1);
    assert.strictEqual(malformed.pairs, 0);
    assert.strictEqual(malformed.reason, 'no_pairs');
    assert.ok(!JSON.stringify(malformed).includes('r1'));

    for (const windowsValue of [null, undefined, 'nope', 42, {}, { length: 2 }]) {
        let calls = 0;
        const badWindows = await buildRealismAdminReport({
            windows: windowsValue,
            deps: fixedDeps(),
            judge: async () => {
                calls += 1;
                return {};
            },
            now: FIXED_NOW,
        });
        assert.strictEqual(badWindows.ok, true);
        assert.strictEqual(badWindows.pairs, 0);
        assert.strictEqual(badWindows.judged, 0);
        assert.strictEqual(badWindows.realism, null);
        assert.strictEqual(badWindows.judge_accuracy, null);
        assert.strictEqual(badWindows.window_count, 0);
        assert.strictEqual(badWindows.reason, 'no_pairs');
        assert.strictEqual(calls, 0);
    }

    let evilSeen = null;
    const evilWindow = { get real() { throw new Error('RAW_REAL_ONE getter'); }, bot: ['b'] };
    const evilReport = await buildRealismAdminReport({
        windows: [evilWindow, { real: ['r'], bot: ['b'] }],
        deps: {
            buildPairs: (normalizedWindows) => {
                evilSeen = normalizedWindows;
                return { pairs: [], key: [] };
            },
            judgePrompt: () => 'prompt',
            scoreAnswers: fixtureScoreBlindAnswers,
        },
        judge: async () => ({}),
        now: FIXED_NOW,
    });
    assert.strictEqual(evilSeen.length, 1);
    assert.strictEqual(evilReport.ok, true);
    assert.strictEqual(evilReport.window_count, 1);
    assert.strictEqual(evilReport.reason, 'no_pairs');

    // ── Bounds, clamping, truncation and deterministic seeds ──────
    let builtArgs = null;
    const longLines = ['  one   two  ', 'three', 'four', 'five'];
    const manyLinesWindows = Array.from({ length: 5 }, (_, i) => ({
        id: `w${i}`,
        real: longLines,
        bot: ['abcdefghijklmnop', 'second bot line'],
    }));
    const bounded = await buildRealismAdminReport({
        windows: manyLinesWindows,
        deps: {
            buildPairs: (normalizedWindows, options) => {
                builtArgs = { normalizedWindows, options };
                return fixtureMakeBlindPairs(normalizedWindows, options);
            },
            judgePrompt: fixtureJudgePrompt,
            scoreAnswers: fixtureScoreBlindAnswers,
        },
        judge: async () => ({}),
        maxWindows: 2,
        maxLines: 2,
        maxChars: 10,
        seed: 5,
        now: FIXED_NOW,
    });
    assert.ok(builtArgs);
    assert.strictEqual(builtArgs.normalizedWindows.length, 2);
    for (const window of builtArgs.normalizedWindows) {
        assert.ok(window.real.length <= 2);
        assert.ok(window.bot.length <= 2);
        for (const line of [...window.real, ...window.bot]) assert.ok(line.length <= 10);
    }
    assert.deepStrictEqual(builtArgs.options, { seed: 5, maxLines: 2, maxChars: 10 });
    assert.strictEqual(bounded.window_count, 2);
    assert.strictEqual(bounded.max_windows, 2);
    assert.deepStrictEqual(bounded.line_limits, { max_lines: 2, max_chars: 10 });
    assert.strictEqual(bounded.pairs, 2);
    assert.strictEqual(bounded.judged, 0);
    assert.strictEqual(bounded.realism, null);
    assert.strictEqual(bounded.reason, 'no_judged_pairs');

    function captureDeps(capture) {
        return {
            buildPairs: (normalizedWindows, options) => {
                capture.buildOptions = options;
                capture.windows = normalizedWindows;
                return {
                    pairs: [{ id: 'x', a: ['r'], b: ['b'] }],
                    key: [{ id: 'x', realSide: 'a' }],
                };
            },
            judgePrompt: () => 'prompt',
            scoreAnswers: () => ({ pairs: 1, judged: 1, fooled: 0, real_correct: 1, realism: 100, judge_accuracy: 100 }),
        };
    }

    const defaultCapture = {};
    const defaultReport = await buildRealismAdminReport({
        windows: [{ real: ['r'], bot: ['b'] }],
        deps: captureDeps(defaultCapture),
        judge: async (prompt, options) => {
            defaultCapture.judgeOptions = options;
            return { x: 'A' };
        },
        maxWindows: NaN,
        maxLines: -3,
        maxChars: 'bad',
        seed: 'bad',
        maxTokens: 0,
        timeoutMs: -1,
        now: FIXED_NOW,
    });
    assert.deepStrictEqual(defaultCapture.buildOptions, { seed: 1, maxLines: 8, maxChars: 400 });
    assert.deepStrictEqual(defaultCapture.judgeOptions, { maxTokens: 400, timeoutMs: 15000 });
    assert.strictEqual(defaultReport.ok, true);
    assert.strictEqual(defaultReport.max_windows, 10);
    assert.deepStrictEqual(defaultReport.line_limits, { max_lines: 8, max_chars: 400 });
    assert.strictEqual(defaultReport.seed, 1);
    assert.strictEqual(defaultReport.pairs, 1);
    assert.strictEqual(defaultReport.judged, 1);
    assert.strictEqual(defaultReport.fooled, 0);
    assert.strictEqual(defaultReport.realism, 0);
    assert.strictEqual(defaultReport.judge_accuracy, 100);
    assert.strictEqual(defaultReport.reason, null);

    const clampCapture = {};
    const clampReport = await buildRealismAdminReport({
        windows: [{ real: ['r'], bot: ['b'] }],
        deps: captureDeps(clampCapture),
        judge: async (prompt, options) => {
            clampCapture.judgeOptions = options;
            return { x: 'A' };
        },
        maxWindows: 9999,
        maxLines: 9999,
        maxChars: 9999,
        seed: 7,
        maxTokens: 9999,
        timeoutMs: 999999,
        now: FIXED_NOW,
    });
    assert.deepStrictEqual(clampCapture.buildOptions, {
        seed: 7,
        maxLines: LIMITS.maxLines,
        maxChars: LIMITS.maxChars,
    });
    assert.deepStrictEqual(clampCapture.judgeOptions, {
        maxTokens: LIMITS.maxTokens,
        timeoutMs: LIMITS.timeoutMs,
    });
    assert.strictEqual(clampReport.max_windows, LIMITS.maxWindows);
    assert.deepStrictEqual(clampReport.line_limits, {
        max_lines: LIMITS.maxLines,
        max_chars: LIMITS.maxChars,
    });

    let manySeen = null;
    const thirtyWindows = Array.from({ length: 30 }, (_, i) => ({
        id: `w${i}`, real: [`r${i}`], bot: [`b${i}`],
    }));
    let manyJudgeCalls = 0;
    const manyReport = await buildRealismAdminReport({
        windows: thirtyWindows,
        deps: {
            buildPairs: (normalizedWindows) => {
                manySeen = normalizedWindows;
                return { pairs: [], key: [] };
            },
            judgePrompt: () => 'prompt',
            scoreAnswers: fixtureScoreBlindAnswers,
        },
        judge: async () => {
            manyJudgeCalls += 1;
            return {};
        },
        maxWindows: 9999,
        now: FIXED_NOW,
    });
    assert.strictEqual(manySeen.length, LIMITS.maxWindows);
    assert.strictEqual(manyJudgeCalls, 0);
    assert.strictEqual(manyReport.ok, true);
    assert.strictEqual(manyReport.window_count, LIMITS.maxWindows);
    assert.strictEqual(manyReport.max_windows, LIMITS.maxWindows);
    assert.strictEqual(manyReport.pairs, 0);
    assert.strictEqual(manyReport.reason, 'no_pairs');

    const seedWindows = Array.from({ length: 6 }, (_, i) => ({
        id: `s${i}`,
        real: [`real secret ${i}`, `second real ${i}`],
        bot: [`bot secret ${i}`, `second bot ${i}`],
    }));
    async function capturePrompt(seed) {
        let prompt = null;
        const seedReport = await buildRealismAdminReport({
            windows: seedWindows,
            deps: fixtureHelpers,
            judge: async (value) => {
                prompt = value;
                return {};
            },
            seed,
            now: FIXED_NOW,
        });
        assert.strictEqual(seedReport.ok, true);
        assert.strictEqual(seedReport.seed, seed);
        assert.strictEqual(seedReport.judged, 0);
        assert.strictEqual(seedReport.reason, 'no_judged_pairs');
        return { prompt, report: seedReport };
    }
    const seedA = await capturePrompt(123);
    const seedB = await capturePrompt(123);
    const seedC = await capturePrompt(456);
    assert.strictEqual(seedA.prompt, seedB.prompt);
    assert.deepStrictEqual(seedA.report, seedB.report);
    assert.notStrictEqual(seedA.prompt, seedC.prompt, 'different seeds change the blind sides');
    const fixtureExpectation = fixtureMakeBlindPairs(seedWindows, { seed: 123, maxLines: 8, maxChars: 400 });
    assert.strictEqual(seedA.prompt, fixtureJudgePrompt(fixtureExpectation.pairs));

    // ── Safe HTML rendering, accessibility, escaping and malformed reports ──
    const sample = {
        ok: true,
        realism: 66.66,
        judge_accuracy: 33.34,
        pairs: 3,
        judged: 3,
        fooled: 2,
        real_correct: 1,
        generated_at: '2026-12-20T21:00:00.000Z',
        window_count: 3,
        line_limits: { max_lines: 8, max_chars: 400 },
        max_windows: 10,
        seed: 1,
        reason: null,
    };
    const cleanSample = sanitizeRealismAdminReport(sample);
    assert.strictEqual(cleanSample.realism, 66.7);
    assert.strictEqual(cleanSample.judge_accuracy, 33.3);
    const sampleCard = renderRealismAdminCard(sample);
    assert.ok(sampleCard.includes('<span class="ov-admin-realism-value">66.7%</span>'));
    assert.ok(sampleCard.includes('<dt>Judge accuracy</dt><dd>33.3%</dd>'));
    assert.ok(sampleCard.includes('<dt>Pairs</dt><dd>3</dd>'));
    assert.ok(sampleCard.includes('<dt>Judged</dt><dd>3</dd>'));
    assert.ok(sampleCard.includes('<dt>Fooled</dt><dd>2</dd>'));
    assert.ok(sampleCard.includes('<dl class="ov-admin-realism-metrics">'));
    assert.ok(sampleCard.includes('Generated <time datetime="2026-12-20T21:00:00.000Z">2026-12-20T21:00:00.000Z</time>'));
    assert.ok(sampleCard.includes('3 windows'));
    assert.ok(sampleCard.includes('aria-label="Realism score"'));
    assert.ok(sampleCard.includes('<h3 class="ov-admin-realism-card-title">Realism score</h3>'));
    assert.ok(sampleCard.includes('Reported only; never used to gate AI viewers.'));
    assert.strictEqual(sampleCard, renderRealismAdminCard(sample));
    const sampleReport = renderRealismAdminReport(sample);
    assert.ok(sampleReport.includes(sampleCard));
    assert.ok(sampleReport.includes('<article class="ov-admin-realism-report" aria-label="AI viewer realism report">'));
    assert.ok(sampleReport.includes('<h2 class="ov-admin-realism-title">AI viewer realism report</h2>'));
    assert.ok(sampleReport.includes('Blind pairs of a real-chat window and a bot window, judged by a model.'));
    assert.ok(sampleReport.includes('Reported only; never used to gate AI viewers.'));
    assert.ok(!sampleReport.includes('<script'));
    assert.ok(!sampleReport.includes(' style='));
    assert.ok(!sampleReport.includes('onclick'));
    assert.strictEqual(sampleReport, renderRealismAdminReport(sample));
    const sampleJson = formatRealismAdminJson(sample);
    assert.strictEqual(sampleJson, formatRealismAdminJson(sample));
    assert.deepStrictEqual(JSON.parse(sampleJson), cleanSample);

    // generated_at accepts only strict ISO dates/timestamps and normalizes to a canonical UTC instant.
    const validGeneratedAt = [
        ['2026-12-20T21:00:00.000Z', '2026-12-20T21:00:00.000Z'],
        ['2026-12-20T21:00:00Z', '2026-12-20T21:00:00.000Z'],
        ['2026-12-20T23:30:00+02:30', '2026-12-20T21:00:00.000Z'],
        ['2026-12-20', '2026-12-20T00:00:00.000Z'],
        ['  2026-12-20T21:00:00.123Z  ', '2026-12-20T21:00:00.123Z'],
    ];
    for (const [input, expected] of validGeneratedAt) {
        const reportWithTime = { ...sample, generated_at: input };
        const cleanWithTime = sanitizeRealismAdminReport(reportWithTime);
        assert.strictEqual(cleanWithTime.generated_at, expected);
        const cardWithTime = renderRealismAdminCard(reportWithTime);
        assert.ok(cardWithTime.includes(`Generated <time datetime="${expected}">${expected}</time>`));
        assert.ok(!cardWithTime.includes('ov-admin-realism-time">unknown</span>'));
        const jsonWithTime = formatRealismAdminJson(reportWithTime);
        assert.strictEqual(JSON.parse(jsonWithTime).generated_at, expected);
        assert.deepStrictEqual(JSON.parse(jsonWithTime), cleanWithTime);
    }

    const invalidGeneratedAt = [
        'not a date',
        'yesterday at noon',
        '2026-13-40T99:99:99Z',
        '2026-02-30T21:00:00Z',
        '2025-02-29T21:00:00Z',
        '2026-12-20T21:00:00',
        '2026-12-20 21:00:00Z',
        '2026-12-20T21:00:00.000+24:00',
        '2026-12-20T21:00:00.000Z trailing',
        '<script>alert(3)</script>&"\'',
        '<img src=x onerror=alert(4)>',
        'x'.repeat(65),
        '',
        '   ',
        null,
        undefined,
        1700000000000,
        new Date('2026-12-20T21:00:00.000Z'),
        {},
        ['2026-12-20'],
        { toString: () => '2026-12-20T21:00:00Z' },
        true,
    ];
    for (const value of invalidGeneratedAt) {
        const reportWithBadTime = { ...sample, generated_at: value };
        const cleanWithBadTime = sanitizeRealismAdminReport(reportWithBadTime);
        assert.strictEqual(cleanWithBadTime.generated_at, null, `invalid generated_at ${String(value).slice(0, 24)} becomes null`);
        const cardWithBadTime = renderRealismAdminCard(reportWithBadTime);
        assert.ok(cardWithBadTime.includes('Generated <span class="ov-admin-realism-time">unknown</span>'));
        assert.ok(!cardWithBadTime.includes('<script'));
        assert.ok(!cardWithBadTime.includes('<img'));
        if (typeof value === 'string' && value.trim()) {
            assert.ok(!cardWithBadTime.includes(value.trim()), 'invalid timestamp prose is not echoed in the card');
        }
        const jsonWithBadTime = formatRealismAdminJson(reportWithBadTime);
        assert.strictEqual(JSON.parse(jsonWithBadTime).generated_at, null);
        assert.deepStrictEqual(JSON.parse(jsonWithBadTime), cleanWithBadTime);
        if (typeof value === 'string' && value.trim()) {
            assert.ok(!jsonWithBadTime.includes(JSON.stringify(value.trim()).slice(1, -1)), 'invalid timestamp prose is not echoed in JSON');
        }
    }

    const zeroJudged = {
        ...sample,
        judged: 0,
        fooled: 0,
        real_correct: 0,
        realism: null,
        judge_accuracy: null,
        reason: 'no_judged_pairs',
    };
    const zeroCard = renderRealismAdminCard(zeroJudged);
    assert.ok(zeroCard.includes('not enough judged pairs'));
    assert.ok(!zeroCard.includes('%'));
    assert.ok(zeroCard.includes('The judge did not return a usable pick for any pair.'));
    assert.ok(zeroCard.includes('aria-label="Realism score"'));
    const zeroPercent = renderRealismAdminCard({ ...sample, realism: 0, judge_accuracy: 100 });
    assert.ok(zeroPercent.includes('<span class="ov-admin-realism-value">0%</span>'));
    assert.ok(zeroPercent.includes('<dt>Judge accuracy</dt><dd>100%</dd>'));

    const malformedReports = [
        null, undefined, 'nope', 42, [], {},
        { ok: false, reason: 'judge_unavailable' },
        { ok: false, reason: 'helpers_unavailable' },
        { ok: false, reason: 'helper_failed' },
        { ok: false, reason: 'score_failed' },
        { ok: false, reason: '<script>alert(1)</script>' },
        { ok: true },
    ];
    for (const value of malformedReports) {
        const renderCard = renderRealismAdminCard(value);
        const renderHtml = renderRealismAdminReport(value);
        const renderJson = formatRealismAdminJson(value);
        assert.strictEqual(typeof renderCard, 'string');
        assert.strictEqual(typeof renderHtml, 'string');
        assert.ok(renderCard.includes('Realism score'));
        assert.ok(renderCard.includes('aria-label="Realism score"'));
        assert.ok(renderHtml.includes('AI viewer realism report'));
        assert.ok(!renderCard.includes('<script'));
        assert.ok(!renderHtml.includes('<script'));
        JSON.parse(renderJson);
    }
    assert.ok(renderRealismAdminCard({ ok: false, reason: 'judge_unavailable' })
        .includes('No judge is configured for realism scoring.'));
    assert.ok(renderRealismAdminCard({ ok: false, reason: 'helpers_unavailable' })
        .includes('Realism scoring helpers are not available yet.'));
    const okEmpty = renderRealismAdminCard({ ok: true });
    assert.ok(okEmpty.includes('not enough judged pairs'));
    assert.ok(okEmpty.includes('—'));
    assert.deepStrictEqual(sanitizeRealismAdminReport(null), { ok: false, reason: 'invalid_report' });
    assert.deepStrictEqual(JSON.parse(formatRealismAdminJson(null)), { ok: false, reason: 'invalid_report' });

    const maliciousReport = {
        ok: true,
        realism: '"><script>alert(1)</script>',
        judge_accuracy: NaN,
        pairs: '<img src=x onerror=alert(2)>',
        judged: Infinity,
        fooled: -1,
        real_correct: { bad: true },
        generated_at: '<script>alert(3)</script>&"\'',
        window_count: '3"><svg onload=alert(4)>',
        line_limits: { max_lines: '<b>', max_chars: null },
        max_windows: '1e999',
        seed: null,
        reason: '<img src=x onerror=alert(5)>',
        raw_chat: 'RAW_REAL_SECRET',
        prompt: 'PROMPT_SECRET',
        handles: ['@handle_secret'],
        key: [{ realSide: 'a' }],
    };
    const maliciousCard = renderRealismAdminCard(maliciousReport);
    const maliciousHtml = renderRealismAdminReport(maliciousReport);
    const maliciousJson = formatRealismAdminJson(maliciousReport);
    const maliciousClean = sanitizeRealismAdminReport(maliciousReport);
    for (const output of [maliciousCard, maliciousHtml, maliciousJson]) {
        assert.ok(!output.includes('<script'));
        assert.ok(!output.includes('<img'));
        assert.ok(!output.includes('<svg'));
        assert.ok(!output.includes('onerror='));
        assert.ok(!output.includes('onload='));
        assert.ok(!output.includes('RAW_REAL_SECRET'));
        assert.ok(!output.includes('PROMPT_SECRET'));
        assert.ok(!output.includes('@handle_secret'));
        assert.ok(!output.includes('realSide'));
    }
    assert.ok(maliciousCard.includes('not enough judged pairs'));
    assert.ok(maliciousCard.includes('Generated <span class="ov-admin-realism-time">unknown</span>'));
    for (const output of [maliciousCard, maliciousHtml, maliciousJson]) {
        assert.ok(!output.includes('alert(3)'), 'prose generated_at is not echoed');
        assert.ok(!output.includes('&lt;script&gt;'), 'escaped script text is not echoed either');
    }
    assert.strictEqual(maliciousClean.ok, true);
    assert.strictEqual(maliciousClean.realism, null);
    assert.strictEqual(maliciousClean.judge_accuracy, null);
    assert.strictEqual(maliciousClean.pairs, null);
    assert.strictEqual(maliciousClean.judged, null);
    assert.strictEqual(maliciousClean.fooled, null);
    assert.strictEqual(maliciousClean.real_correct, null);
    assert.strictEqual(maliciousClean.window_count, null);
    assert.strictEqual(maliciousClean.line_limits, null);
    assert.strictEqual(maliciousClean.reason, null);
    assert.strictEqual(maliciousClean.generated_at, null);
    assert.deepStrictEqual(JSON.parse(maliciousJson), maliciousClean);

    console.log('ai-viewers-realism-admin: blind realism admin report is aggregate-only, safe and renderable');
}

main().catch((e) => { console.error(e); process.exit(1); });
