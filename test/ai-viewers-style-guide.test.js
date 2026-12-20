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

console.log('ai-viewer-style-guide: channel style aggregates become bounded director calibration lines');
