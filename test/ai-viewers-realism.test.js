'use strict';
require('./helpers/no-db-guard.js');
// AI viewers realism score helpers (plan-ai-viewers-1219 V4): deterministic blind pairs of real-chat and
// bot windows, a judge prompt with no key in it, and a strict scorer (realism = share of pairs where the
// judge picked the bot window as the real chat).
const assert = require('assert');
const { makeBlindPairs, judgePrompt, scoreBlindAnswers, DEFAULT_MAX_LINES, DEFAULT_MAX_CHARS, DEFAULT_MAX_PAIRS, DEFAULT_MAX_PROMPT_CHARS } = require('../server/ai/viewers/realism');

const windows = [
    { id: 'w1', real: ['did you see that shot?', 'no way lol'], bot: ['that was a great play !', 'what a moment !'] },
    { real: 'one line\nanother line', bot: ['we are all watching', 'nice.'] },
    { id: 'w3', real: [''], bot: ['still here'] },
    { id: 'w4', real: ['real chat'], bot: [] },
    { id: 'w5', real: Array.from({ length: 12 }, (_, i) => `real ${i}`), bot: ['x'.repeat(500), 'short'] },
];

const one = makeBlindPairs(windows, { seed: 7 });
assert.strictEqual(one.pairs.length, 3, 'windows missing a side are skipped');
assert.deepStrictEqual(one.pairs.map((p) => p.id), ['1', '2', '3']);
assert.deepStrictEqual(one.key.map((k) => Object.keys(k).sort()), [['id', 'realSide'], ['id', 'realSide'], ['id', 'realSide']]);
for (const p of one.pairs) {
    assert.ok(Array.isArray(p.a) && Array.isArray(p.b));
    assert.ok(p.a.length > 0 && p.b.length > 0);
    assert.ok(p.a.every((line) => line.length <= 400) && p.b.every((line) => line.length <= 400), 'lines are clipped');
    assert.ok(p.a.length <= 8 && p.b.length <= 8, 'windows are capped');
}
assert.deepStrictEqual(makeBlindPairs(windows, { seed: 7 }), one, 'same seed, same pairing');
let differs = false;
for (let seed = 8; seed < 40 && !differs; seed += 1) {
    if (JSON.stringify(makeBlindPairs(windows, { seed }).key) !== JSON.stringify(one.key)) differs = true;
}
assert.ok(differs, 'another seed flips at least one side');

// The prompt never leaks which side is real.
const prompt = judgePrompt(one.pairs);
assert.ok(prompt.includes('Pair 1') && prompt.includes('A:') && prompt.includes('B:') && prompt.includes('JSON'));
assert.ok(!prompt.includes('realSide') && !prompt.includes('real_side'));
assert.ok(prompt.includes(windows[0].real[0]) && prompt.includes(windows[0].bot[0]));

// Scoring: picking the real side earns judgment accuracy; picking the bot side (fooled) counts realism.
const truth = one.key;
const allReal = Object.fromEntries(truth.map(({ id, realSide }) => [id, realSide.toUpperCase()]));
assert.deepStrictEqual(scoreBlindAnswers(truth, allReal), { pairs: 3, judged: 3, fooled: 0, real_correct: 3, realism: 0, judge_accuracy: 100 });
const allBot = Object.fromEntries(truth.map(({ id, realSide }) => [id, realSide === 'a' ? 'b' : 'a']));
assert.deepStrictEqual(scoreBlindAnswers(truth, allBot), { pairs: 3, judged: 3, fooled: 3, real_correct: 0, realism: 100, judge_accuracy: 0 });
const half = Object.fromEntries(truth.map(({ id, realSide }, i) => [id, i === 0 ? (realSide === 'a' ? 'b' : 'a') : realSide]));
const scored = scoreBlindAnswers(truth, half);
assert.strictEqual(scored.fooled, 1);
assert.strictEqual(scored.real_correct, 2);
assert.strictEqual(scored.realism, 33.3);
assert.strictEqual(scored.judge_accuracy, 66.7);
// Missing, unknown, invalid and non-string answers are skipped, never guessed.
const partial = scoreBlindAnswers(truth, { '1': 'a', 'nope': 'b', '2': 'blue', '3': null });
assert.deepStrictEqual({ pairs: partial.pairs, judged: partial.judged }, { pairs: 3, judged: 1 });
assert.deepStrictEqual(scoreBlindAnswers(truth, {}), { pairs: 3, judged: 0, fooled: 0, real_correct: 0, realism: null, judge_accuracy: null });
assert.deepStrictEqual(scoreBlindAnswers([], null), { pairs: 0, judged: 0, fooled: 0, real_correct: 0, realism: null, judge_accuracy: null });
// A single pair: realism is 0 or 100; the advertised prompt key ("1") scores, source IDs do not.
const onePair = makeBlindPairs([windows[0]], { seed: 1 });
const singleKey = onePair.key[0].id;
const r = onePair.key[0].realSide;
assert.strictEqual(singleKey, '1');
assert.ok(judgePrompt(onePair.pairs).includes('Pair 1'));
assert.strictEqual(scoreBlindAnswers(onePair.key, { '1': r }).realism, 0);
assert.strictEqual(scoreBlindAnswers(onePair.key, { '1': r === 'a' ? 'b' : 'a' }).realism, 100);
assert.strictEqual(scoreBlindAnswers(onePair.key, { w1: r }).judged, 0, 'a source ID is not a prompt key');

// Source IDs of every shape (missing, text, numeric/nonordinal, duplicate, generated-collision, skipped
// windows) never leak into the prompt-to-score key: keys stay unique ordinals aligned with the prompt.
const idWindows = [
    { real: 'r0', bot: 'b0' },
    { id: 'w1', real: 'r1', bot: 'b1' },
    { id: '99', real: 'r2', bot: 'b2' },
    { id: 'dup', real: 'r3', bot: 'b3' },
    { id: 'dup', real: 'r4', bot: 'b4' },
    { id: 'pair-2', real: 'r5', bot: 'b5' },
    { id: 5, real: 'r6', bot: 'b6' },
    { real: [''], bot: 'skipped' },
    { id: 'pair-1', real: 'r7', bot: 'b7' },
    { id: '1', real: 'r8', bot: 'b8' },
];
const ids = makeBlindPairs(idWindows, { seed: 3 });
assert.deepStrictEqual(ids.pairs.map((p) => p.id), ['1', '2', '3', '4', '5', '6', '7', '8', '9']);
assert.deepStrictEqual(ids.key.map((k) => k.id), ids.pairs.map((p) => p.id));
assert.strictEqual(new Set(ids.key.map((k) => k.id)).size, ids.key.length, 'keys are unique');
const idsPrompt = judgePrompt(ids.pairs);
assert.ok(idsPrompt.includes('Pair 1') && idsPrompt.includes('Pair 9') && !idsPrompt.includes('Pair 10'));
const replies = JSON.parse(JSON.stringify(Object.fromEntries(ids.key.map(({ id, realSide }, i) => [id, i % 2 === 0 ? realSide.toUpperCase() : (realSide === 'a' ? 'B' : 'A')]))));
const replyScore = scoreBlindAnswers(ids.key, replies);
assert.deepStrictEqual([replyScore.pairs, replyScore.judged, replyScore.fooled], [9, 9, 4], 'every advertised-key reply is judged once');
assert.strictEqual(scoreBlindAnswers(ids.key, { dup: 'a', w1: 'a', 'pair-2': 'a', '99': 'a' }).judged, 0, 'duplicate source IDs cannot score');
assert.strictEqual(scoreBlindAnswers([{ id: '1', realSide: 'a' }, { id: '1', realSide: 'b' }], { '1': 'a' }).judged, 1, 'duplicate key entries count one answer once');

// Limits: finite validation, pair cap and total prompt budget, even for direct judgePrompt calls.
const many = Array.from({ length: 40 }, (_, i) => ({ real: `r${i}`, bot: `b${i}` }));
assert.strictEqual(makeBlindPairs(many, { seed: 1 }).pairs.length, DEFAULT_MAX_PAIRS, 'pair count is capped');
const huge = { real: Array.from({ length: 50 }, () => 'r'.repeat(1000)), bot: Array.from({ length: 50 }, () => 'b'.repeat(1000)) };
const bounded = makeBlindPairs([huge], { seed: 1, maxLines: Infinity, maxChars: NaN, maxPairs: Infinity, maxPromptChars: Infinity });
assert.strictEqual(bounded.pairs.length, 1);
assert.ok(bounded.pairs[0].a.length <= DEFAULT_MAX_LINES && bounded.pairs[0].b.length <= DEFAULT_MAX_LINES, 'nonfinite line cap falls back');
assert.ok(bounded.pairs[0].a.every((line) => line.length <= DEFAULT_MAX_CHARS), 'nonfinite char cap falls back');
const direct = judgePrompt([{ id: '1', a: huge.real, b: huge.bot }]);
assert.ok(direct.length <= DEFAULT_MAX_PROMPT_CHARS, 'direct judgePrompt is bounded');
assert.ok(direct.includes('Pair 1') && !direct.includes('r'.repeat(DEFAULT_MAX_CHARS + 1)), 'direct prompt clips lines');
const tight = judgePrompt([{ id: '1', a: huge.real, b: huge.bot }, { id: '2', a: ['x'], b: ['y'] }], { maxPairs: 1, maxLines: 2, maxChars: 20, maxPromptChars: 900 });
assert.ok(tight.length <= 900, 'custom prompt budget is enforced');
assert.ok(!tight.includes('Pair 2'), 'custom pair cap is enforced');
const big = Array.from({ length: DEFAULT_MAX_PAIRS }, () => ({ real: Array.from({ length: DEFAULT_MAX_LINES }, () => 'r'.repeat(DEFAULT_MAX_CHARS)), bot: Array.from({ length: DEFAULT_MAX_LINES }, () => 'b'.repeat(DEFAULT_MAX_CHARS)) }));
const budgeted = makeBlindPairs(big, { seed: 1 });
assert.ok(budgeted.pairs.length > 0 && budgeted.pairs.length < DEFAULT_MAX_PAIRS, 'prompt budget limits how many pairs are sent');
const budgetPrompt = judgePrompt(budgeted.pairs);
assert.ok(budgetPrompt.length <= DEFAULT_MAX_PROMPT_CHARS);
for (const k of budgeted.key) assert.ok(budgetPrompt.includes(`Pair ${k.id}`), 'every keyed pair is in the prompt');
assert.strictEqual(scoreBlindAnswers(budgeted.key, Object.fromEntries(budgeted.key.map(({ id }) => [id, 'A']))).judged, budgeted.key.length);

console.log('ai-viewers-realism: blind pairing is deterministic and key-free; realism is the fooled share');
