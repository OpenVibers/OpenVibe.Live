'use strict';
require('./helpers/no-db-guard.js');
const assert = require('node:assert/strict');
const { styleGuidance, withinFreshInterval } = require('../server/ai/viewers/style-guide');

// Synthetic timing metadata only: the confirmation budget starts before its read and ends at handoff.
for (const [start, end, limit, expected, label] of [
    [0, 0, 2000, true, 'instant confirmation'],
    [100, 1400, 2000, true, 'prompt confirmation and final check'],
    [100, 2100, 2000, true, 'inclusive freshness boundary'],
    [100, 2100.01, 2000, false, 'past the freshness boundary'],
    [100, 4200, 2000, false, 'slow confirmation, even with no later delay'],
    [100, 99, 2000, false, 'clock reading went backwards'],
    [undefined, 250, 2000, false, 'unknown start'],
    [100, undefined, 2000, false, 'unknown finish'],
    [null, 250, 2000, false, 'missing start'],
    [NaN, 250, 2000, false, 'nonfinite start'],
    [100, Infinity, 2000, false, 'nonfinite finish'],
    [-10, 250, 2000, false, 'negative clock input'],
    ['100', 250, 2000, false, 'non-number clock input'],
    [100, 250, undefined, false, 'unknown allowed interval'],
    [100, 250, Infinity, false, 'unbounded interval is not confirmation'],
    [100, 100, -1, false, 'negative allowed interval'],
]) assert.equal(withinFreshInterval(start, end, limit), expected, label);
console.log('ai-viewers-style-guide: 16 synthetic confirmation freshness cases');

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

// aggregate(): trusted, stream-scoped Chat wire only; three stable identities
// must occur inside the bounded retained sample, not just anywhere in the reply.
const { aggregate } = require('../server/ai/viewers/style-guide');
const now = Date.parse('2026-01-02T03:04:05Z');
const opts = { broadcasterId: 7, streamId: 56, now };
function row(id, user_id, message = 'hi', over = {}) {
    return { id, user_id, anon_id: null, username: `display${id}`, message, message_type: 'chat',
        is_global: 0, stream_id: 56, channel_user_id: 7, source_platform: null,
        is_deleted: 0, is_filtered: 0, timestamp: '2026-01-02 03:03:58', metadata: null,
        auto_delete_at: null, ...over };
}
const fixed = [row(1, 101, 'lol'), row(2, 102, 'what is that?')];
const reject = [
    { message_type: 'donation' }, { message_type: 'system' }, { message_type: null },
    { source_platform: 'ai' }, { source_platform: 'vibe-voice' }, { source_platform: 'clone' },
    { metadata: { opted_out: true } }, { metadata: { is_streamer: true } },
    { is_deleted: 1 }, { is_filtered: 1 }, { auto_delete_at: new Date(now).toISOString() },
    { auto_delete_at: 'unknown' }, { timestamp: '2026-01-02 03:03:04' }, { timestamp: '2026-01-02 03:04:06' },
    { user_id: 7 }, { user_id: null }, { user_id: 0 },
    { user_id: null, source_platform: 'twitch', username: 'mutableAlias' },
    { stream_id: undefined }, { stream_id: 57 }, { channel_user_id: 9 }, { is_global: 1 },
];
for (const over of reject) assert.equal(aggregate([...fixed, row(3, 103, 'disallowed', over)], opts).samples, 0, JSON.stringify(over));
assert.equal(aggregate([...fixed, row(3, 101, 'another alias')], opts).samples, 0);
assert.equal(aggregate([...fixed, row(2, 103, 'duplicate identifier')], opts).samples, 0);
assert.equal(aggregate([...fixed, row(3, null, 'known guest', { anon_id: 'guest-session' })], opts).samples, 3);
const agg = aggregate([...fixed, row(3, 103, 'big play right there :PogChamp:'),
    row(4, 104, 'a much longer line with quite a few words in it yes indeed')], opts);
assert.equal(agg.samples, 4);
assert.equal(agg.length.median_words, 4);
assert.deepStrictEqual(styleGuidance(agg), [
    'Length: aim for about 4 words per line (50% short, 25% medium, 25% long).',
    'Emotes: about 25% of lines carry a colon emote.',
    'Questions: about 25% of lines end with a question.',
]);
const many = Array.from({ length: 2000 }, (_, i) => row(i + 2, 101 + (i % 2), 'same two people'));
assert.equal(aggregate([row(1, 103), ...many], opts).samples, 0, 'viewer outside the capped sample cannot qualify it');
assert.equal(aggregate([...many, row(2002, 103), row(1, 104)].reverse(), opts).samples, 2000, 'newest retained identities count, not response ordering');
assert.equal(aggregate([...fixed, row(3, 103, 'ordinary'), row(4, 104, 'eligible', { auto_delete_at: '2026-01-02 03:04:30' })], opts).samples, 4);
console.log('ai-viewer-style-guide: bounded scoped aggregates; exact visibility, identities and expiration');
