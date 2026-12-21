'use strict';
require('./helpers/no-db-guard.js');
const assert = require('node:assert/strict');
const { styleGuidance } = require('../server/ai/viewers/style-guide');

assert.deepStrictEqual(styleGuidance(null), []);
assert.deepStrictEqual(styleGuidance({}), []);
assert.deepStrictEqual(styleGuidance({ samples: 0, length: null, emote_rate: null, question_rate: null }), [], 'no real chat: no guidance');

const style = {
    samples: 500,
    length: { median_words: 4, mix: { short: 0.25, medium: 0.5, long: 0.25 } },
    emote_rate: 0.18,
    question_rate: 0.06,
};
assert.deepStrictEqual(styleGuidance(style), [
    'Length: aim for about 4 words per line (25% short, 50% medium, 25% long).',
    'Emotes: about 18% of lines carry a colon emote.',
    'Questions: about 6% of lines end with a question.',
]);

assert.deepStrictEqual(styleGuidance({ samples: 10, length: { median_words: 1, mix: { short: 0.7, medium: 0.2, long: 0.1 } } }),
    ['Length: aim for about 1 word per line (70% short, 20% medium, 10% long).']);
assert.deepStrictEqual(styleGuidance({ samples: 10, length: { median_words: 6.5, mix: null } }),
    ['Length: aim for about 6.5 words per line.']);
assert.deepStrictEqual(styleGuidance({ samples: 10, length: null, emote_rate: 0.333, question_rate: 1 }),
    ['Emotes: about 33% of lines carry a colon emote.', 'Questions: about 100% of lines end with a question.']);
assert.deepStrictEqual(styleGuidance({ samples: 10, length: null, emote_rate: 1.4, question_rate: -0.2 }),
    ['Emotes: about 100% of lines carry a colon emote.', 'Questions: about 0% of lines end with a question.'], 'rates are clamped');
assert.deepStrictEqual(styleGuidance({ samples: 10, length: { median_words: 5, mix: { short: 0.2, medium: 0.6, long: 'x' } }, emote_rate: NaN, question_rate: undefined }),
    ['Length: aim for about 5 words per line.'], 'partial/non-numeric aggregates are skipped');
assert.deepStrictEqual(styleGuidance({ samples: 10, length: { median_words: -1, mix: { short: 0.2, medium: 0.6, long: 0.2 } }, emote_rate: 0.1 }),
    ['Emotes: about 10% of lines carry a colon emote.'], 'negative median is ignored');

// aggregate(): real chat only, bounded, in styleGuidance's shape (fails without aggregate).
const { aggregate } = require('../server/ai/viewers/style-guide');
assert.deepStrictEqual(aggregate(null).samples, 0);
assert.deepStrictEqual(aggregate([{ message: 'hi', isBot: true }, { message: 'bot line here now', is_ai: 1 }]).samples, 0, 'bot lines never calibrate');
const agg = aggregate([
    { username: 'ana', message: 'lol' },
    { username: 'bo', message: 'what is that?' },
    { username: 'cy', message: 'big play right there :PogChamp:' },
    { username: 'di', message: 'a much longer line with quite a few words in it yes indeed' },
    { username: 'botty', message: 'ignored bot', isBot: true },
]);
assert.equal(aggregate([{ username: 'ana', message: 'one viewer only' }]).samples, 0, 'one viewer is no style');
assert.equal(aggregate([
    { username: 'ana', message: 'hi' }, { username: 'bo', message: 'yo' }, { username: 'host', message: 'broadcaster words here' },
], { broadcaster: 'host' }).samples, 0, 'broadcaster excluded: only two viewers remain');
assert.equal(aggregate([
    { username: 'ana', message: 'hi' }, { username: 'bo', message: 'yo' }, { username: 'cy', message: 'hey' },
    { username: 'di', message: 'donated', type: 'donation' }, { username: 'ed', message: 'gone', moderated: true },
    { username: 'fy', message: 'no', optedOut: true }, { username: 'gy', message: 'old', streamId: 9 },
], { streamId: 7 }).samples, 3, 'donation/moderated/opted-out/other-stream rows excluded');
assert.equal(agg.samples, 4);
assert.equal(agg.length.median_words, 4);
assert.ok(Math.abs(agg.question_rate - 0.25) < 1e-9 && Math.abs(agg.emote_rate - 0.25) < 1e-9);
assert.deepStrictEqual(styleGuidance(agg), [
    'Length: aim for about 4 words per line (50% short, 25% medium, 25% long).',
    'Emotes: about 25% of lines carry a colon emote.',
    'Questions: about 25% of lines end with a question.',
]);
assert.equal(aggregate(Array.from({ length: 2500 }, (_, i) => ({ username: 'v' + (i % 50), message: 'x ' + i }))).samples, 2000, 'samples capped');

console.log('ai-viewer-style-guide: channel style aggregates become bounded director calibration lines');
