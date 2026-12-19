'use strict';
/**
 * The home hero's AI copy rules (server/ai/hero-copy.js): the 2026-10-17 batch put "testicle banter crew" and
 * "qeqweqwe watchers" on the front page. Keyboard mashes, "free" copy, profanity and a child beside bare skin are
 * refused (describing people and bodies is fine, owner 2026-10-31); ordinary audiences and
 * quips pass, and so does "goosely’s loyal 3 viewers" (the prompt's own example of a joke the channel makes about
 * itself).
 *
 *   node test/hero-copy.test.js
 */
const assert = require('assert');
const { publicOk, cleanActivities } = require('../server/ai/hero-copy');

const refused = ['qeqweqwe watchers', 'free streaming fans', 'shitpost central', 'asdfgh chill crew', 'horny chat crew',
    'shirtless kids crew', 'naked kids crew', 'nude teen fans',
    // Test accounts (2026-11-07: "Live streaming for testing_testers crew testing" was the home's first line).
    'testing_testers crew testing', 'test_user fans', 'alex_test hype squad', 'tester2 chat crew',
    // Probe accounts (2026-12-16, UI note #1266: "ovprobe_merge_keep QR codes: scan or forever wonder").
    'ovprobe_merge_keep QR codes: scan or forever wonder', 'ovprobe_signup_1 fans'];
for (const s of refused) assert.strictEqual(publicOk(s), false, `refused: ${s}`);
const kept = ['2fat’s hype squad', 'JustTwoCuteBesties fans', 'Maticus and crew', 'JessePlays rhythm lovers', 'meme spike mob', 'van-dwelling coders',
    'multi-GPU benchmark junkies', 'goosely’s loyal 3 viewers', 'class clowns', 'ara007 shirtless thoughts', 'figure-drawing nude art fans', 'button mashers', 'from Tesla GPUs to spicy memes', 'throttle the hype, not the vibes', 'Goosely chaos chat',
    'contest_king fans', 'speed-testing crew', 'testing new overlays together', 'probe-curious science fans', 'space probe watchers'];
for (const s of kept) assert.strictEqual(publicOk(s), true, `kept: ${s}`);
// UI note #1152: a handle with an explicit word inside it is not the headline's audience; bodies, nudity and words that
// only contain the letters stay.
for (const s of ['BigDickEnergy fans', 'pussyslayer99 fans', 'xX_cum_lord_Xx crew', 'SexGod99 watchers', 'onlyfansqueen viewers']) assert.strictEqual(publicOk(s), false, `refused: ${s}`);
for (const s of ['Dickens readers', 'document lovers', 'Sussex gamers', 'analysis nerds', 'cocktail mixers', 'Scunthorpe fans', 'swanky streamers', 'thorny rose growers', 'figure-drawing nude art fans', 'naked mole rat fans']) assert.strictEqual(publicOk(s), true, `kept: ${s}`);
const phrases = [' Live CODING ', 'live coding', 'Robot racing', 'Late-night chatting!', 'ÉLECTRONICS   REPAIR',
    'YouTube tutorials', 'Minecraft builds', 'nude kids', 'OVProbe_six', 'https://example.com/live',
    '@someone games', 'Five content words are too many', 'a'.repeat(61), 1234, null];
assert.deepStrictEqual(cleanActivities(phrases), ['Live coding', 'Robot racing', 'Late-night chatting', 'Électronics repair']);
const many = Array.from({ length: 26 }, (_, i) => 'Drawing ' + String.fromCharCode(97 + i));
assert.deepStrictEqual(cleanActivities(many), many.slice(0, 24), 'preserve order at the 24-phrase cap');
assert.deepStrictEqual(cleanActivities(null), []);
console.log('hero copy: all checks passed');
