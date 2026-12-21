'use strict';
require('./helpers/no-db-guard.js');
const assert = require('node:assert/strict');
const { channelStyle, MAX_SAMPLES, MAX_TEXT } = require('../server/ai/viewers/style');

assert.deepStrictEqual(channelStyle([]), { samples: 0, length: null, emote_rate: null, question_rate: null });
assert.deepStrictEqual(channelStyle(null), { samples: 0, length: null, emote_rate: null, question_rate: null });
assert.deepStrictEqual(channelStyle([{ message: 'ignored', source_platform: 'ai' }, { message: 'ignored too', is_bot: true }, { message: 'framed', frame: { is_ai: true } }, '   ']),
    { samples: 0, length: null, emote_rate: null, question_rate: null }, 'AI and empty rows do not calibrate people');

const rows = [
    'hi :wave:',
    { message: 'what is this question?' },
    { message: '  this line has a lot :cat: of words   now?  ' },
    { message: 'x'.repeat(MAX_TEXT + 1) },
    { message: 'bot line', origin: 'ai' },
];
const style = channelStyle(rows);
assert.equal(style.samples, 3, 'only bounded real chat rows count');
assert.equal(style.length.median_words, 4);
assert.deepStrictEqual(style.length.mix, { short: 1 / 3, medium: 1 / 3, long: 1 / 3 });
assert.equal(style.emote_rate, 2 / 3);
assert.equal(style.question_rate, 2 / 3);
assert.deepStrictEqual(channelStyle(rows), style, 'aggregates are deterministic');

const newest = channelStyle(rows, { max: 2 });
assert.equal(newest.samples, 2, 'keeps the newest bounded window');
assert.equal(newest.length.median_words, 6.5);
assert.deepStrictEqual(newest.length.mix, { short: 0, medium: 1 / 2, long: 1 / 2 });
assert.equal(newest.emote_rate, 1 / 2);
assert.equal(newest.question_rate, 1);

const many = Array.from({ length: MAX_SAMPLES + 25 }, () => 'short');
assert.equal(channelStyle(many, { max: MAX_SAMPLES * 3 }).samples, MAX_SAMPLES, 'sample cap is bounded');
assert.equal(channelStyle(many, { max: 0 }).samples, MAX_SAMPLES, 'invalid max falls back to the cap');
assert.equal(channelStyle(many, { max: 7 }).samples, 7);

console.log('ai-viewer-style: bounded channel style aggregates (length mix, emotes, questions)');
