'use strict';
require('./helpers/no-db-guard.js');
// AI viewers realism score helpers (plan-ai-viewers-1219 V4): deterministic blind pairs of real-chat and
// bot windows, a judge prompt with no key in it, and a strict scorer (realism = share of pairs where the
// judge picked the bot window as the real chat).
const assert = require('assert');
const { makeBlindPairs, judgePrompt, scoreBlindAnswers } = require('../server/ai/viewers/realism');

const windows = [
    { id: 'w1', real: ['did you see that shot?', 'no way lol'], bot: ['that was a great play !', 'what a moment !'] },
    { real: 'one line\nanother line', bot: ['we are all watching', 'nice.'] },
    { id: 'w3', real: [''], bot: ['still here'] },
    { id: 'w4', real: ['real chat'], bot: [] },
    { id: 'w5', real: Array.from({ length: 12 }, (_, i) => `real ${i}`), bot: ['x'.repeat(500), 'short'] },
];

const one = makeBlindPairs(windows, { seed: 7 });
assert.strictEqual(one.pairs.length, 3, 'windows missing a side are skipped');
assert.deepStrictEqual(one.pairs.map((p) => p.id), ['w1', 'pair-2', 'w5']);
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
const partial = scoreBlindAnswers(truth, { w1: 'a', 'nope': 'b', 'pair-2': 'blue', w5: null });
assert.deepStrictEqual({ pairs: partial.pairs, judged: partial.judged }, { pairs: 3, judged: 1 });
assert.deepStrictEqual(scoreBlindAnswers(truth, {}), { pairs: 3, judged: 0, fooled: 0, real_correct: 0, realism: null, judge_accuracy: null });
assert.deepStrictEqual(scoreBlindAnswers([], null), { pairs: 0, judged: 0, fooled: 0, real_correct: 0, realism: null, judge_accuracy: null });
// A single pair: realism is 0 or 100.
const onePair = makeBlindPairs([windows[0]], { seed: 1 });
const r = onePair.key[0].realSide;
assert.strictEqual(scoreBlindAnswers(onePair.key, { w1: r }).realism, 0);
assert.strictEqual(scoreBlindAnswers(onePair.key, { w1: r === 'a' ? 'b' : 'a' }).realism, 100);

console.log('ai-viewers-realism: blind pairing is deterministic and key-free; realism is the fooled share');
