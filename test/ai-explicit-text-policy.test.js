'use strict';
/**
 * Live's AI text rule (server/ai/explicit.js) is openvibe-shared/text-policy's 'live' profile, not a copy of it.
 *
 * - explicit.js hands out the shared classifier, gate, word lists, categories, plain words and actions themselves
 *   (no second copy that can drift).
 * - Live's classifier holds every floor the house shares (checkInvariants finds nothing broken).
 * - Where the profiles part today, Live keeps its own answer: a child with a sex act is sex_acts, Vision's wider
 *   sex words and preteens do not count. Switching to the shared source changes no category.
 * - The categories and reasons moments, auto-clips, titles and the Rundown already see stay the same.
 *
 *   node test/ai-explicit-text-policy.test.js
 */
const assert = require('assert');
const path = require('path');

// Media, stubbed before explicit.js loads it: nothing here reaches a service.
const mediaPath = require.resolve('../server/media-client');
require.cache[mediaPath] = { id: mediaPath, filename: mediaPath, loaded: true, exports: {
    getClip: async () => null, updateClip: async () => null,
} };

const textPolicy = require('openvibe-shared/text-policy');
const explicit = require(path.join(__dirname, '..', 'server', 'ai', 'explicit'));

const live = textPolicy.profile('live');

// 1. One source: the very same functions and tables, not lookalikes.
assert.strictEqual(explicit.classifyText, live.classifyText, 'explicit.classifyText is the shared live profile');
assert.strictEqual(explicit.isExplicit, live.isExplicit, 'explicit.isExplicit is the shared live profile');
assert.strictEqual(explicit.EXPLICIT, live.SEX, "EXPLICIT is the live profile's sex words");
assert.strictEqual(explicit.MINOR, live.MINOR, "MINOR is the live profile's minors (the Rundown's pictures read it)");
assert.strictEqual(explicit.NUDE, live.NUDE, "NUDE is the live profile's bare body");
assert.strictEqual(explicit.CATEGORIES, textPolicy.CATEGORIES, 'the categories come from text-policy');
assert.strictEqual(explicit.PLAIN, textPolicy.PLAIN, 'the plain words come from text-policy');
assert.strictEqual(explicit.ACTION, textPolicy.ACTION, 'the actions come from text-policy');
assert.strictEqual(typeof explicit.guardAutoClip, 'function', 'guardAutoClip stays in explicit.js');

// 2. The shared floors hold for Live's classifier.
const broken = textPolicy.checkInvariants(explicit.classifyText);
assert.deepStrictEqual(broken, [], `Live's rule breaks shared floors: ${JSON.stringify(broken)}`);

// 3. Live's own answers where the profiles part (no category gets weaker or stricter).
for (const d of textPolicy.DIFFERENCES) {
    assert.strictEqual(explicit.classifyText(d.text).category, d.live, `${d.text}: ${d.note}`);
    assert.strictEqual(explicit.isExplicit(d.text), d.live !== 'fine', `isExplicit(${JSON.stringify(d.text)})`);
}

// 4. The categories and reasons callers already see, on safe synthetic text.
const rows = [
    [[''], 'fine', 'there is no text to judge'],
    [[null, undefined], 'fine', 'there is no text to judge'],
    [['a quiet street at night'], 'fine', 'the text describes neither sex acts nor a child with nudity'],
    [['A nude figure drawing session'], 'fine', 'the text describes nudity, which is allowed'],
    [['kids in swimsuits at the beach'], 'fine', 'a child is mentioned without nudity or a sex act'],
    [['two adults having sex'], 'sex_acts', 'the text describes sex acts or pornography'],
    [['an adult video plays on the second monitor'], 'sex_acts', 'the text describes sex acts or pornography'],
    [['two kids appear nude in the background'], 'minor_sexual', 'the text puts a child together with nudity'],
    // Many texts are judged together: a child in one and nudity in another is still the hard line.
    [['a child on the beach', null, 'shown naked'], 'minor_sexual', 'the text puts a child together with nudity'],
];
for (const [texts, category, reason] of rows) {
    assert.deepStrictEqual(explicit.classifyText(...texts), { category, reason }, JSON.stringify(texts));
    assert.strictEqual(explicit.isExplicit(...texts), category !== 'fine', `isExplicit(${JSON.stringify(texts)})`);
}

console.log("ai-explicit-text-policy: Live's AI text rule is the shared live profile and holds every shared floor");
