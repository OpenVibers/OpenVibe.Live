'use strict';
/**
 * AI viewers novelty (plan-ai-viewers-1219 design point 2): a planned line is
 * rejected when it repeats a recent phrase, reuses another bot's opener or
 * emoji pattern, agrees with a bot, or leans on a topic the room has already
 * used twice inside the decay window. The scheduler applies the filter at
 * enqueue time and reports drops through deps.dropped like its ratio drops.
 * Pure: fake clock, no server boot.
 */
const assert = require('node:assert/strict');
const { createNovelty } = require('../server/ai/viewers/novelty');
const { Scheduler } = require('../server/ai/viewers/scheduler');

let now = 1_000_000;
const nov = () => createNovelty({ now: () => now });

// Repeat phrase: trigram overlap above 0.5 against the last 40 lines rejects.
{
    const n = nov();
    n.note('the purple lighting in this room is unreal tonight', 'bot-a');
    const r = n.check('the purple lighting in this room is unreal honestly', { bot: 'bot-b' });
    assert.equal(r.ok, false, 'near-identical line rejected');
    assert.equal(r.reason, 'repeat-phrase');
    assert.equal(n.check('completely different thing entirely now', { bot: 'bot-b' }).ok, true, 'a fresh line passes');
    n.note('gg', 'bot-a');
    assert.equal(n.check('gg', { bot: 'bot-a' }).reason, 'repeat-phrase', 'an identical short line is a repeat too');
}
// Same opener as another bot's recent line rejects; your own opener does not.
{
    const n = nov();
    n.note('wow that boss fight was rough', 'bot-a');
    assert.equal(n.check('wow chapter three already', { bot: 'bot-b' }).reason, 'same-opener');
    assert.equal(n.check('wow chapter three already', { bot: 'bot-a' }).ok, true, 'own opener is not another bot\'s');
}
// Emoji pattern of another bot's line rejects.
{
    const n = nov();
    n.note('nice shot 🔥', 'bot-a');
    assert.equal(n.check('great play 🔥', { bot: 'bot-b' }).reason, 'emoji-pattern');
    assert.equal(n.check('great play', { bot: 'bot-b' }).ok, true, 'no emoji, no pattern clash');
}
// Agree replies to a bot reject; the same words aimed at the streamer pass.
{
    const n = nov();
    assert.equal(n.check('exactly!', { bot: 'bot-b', target: 'bot' }).reason, 'agree-reply');
    assert.equal(n.check('exactly!', { bot: 'bot-b', target: 'streamer' }).ok, true);
}
// Topic fatigue: a content word used in two noted lines is banned until it decays.
{
    const n = nov();
    n.note('the speedrun route skips half the dungeon', 'bot-a');
    n.note('that dungeon skip was clean', 'bot-b');
    assert.equal(n.check('another dungeon question here', { bot: 'bot-c' }).reason, 'topic-fatigue');
    assert.deepEqual([...n.bannedTopics()], ['dungeon']);
    now += 11 * 60 * 1000; // past the ten-minute decay
    assert.equal(n.check('another dungeon question here', { bot: 'bot-c' }).ok, true, 'decayed topic is free again');
    assert.deepEqual([...n.bannedTopics()], []);
}
// Only the last 40 noted lines count for phrase/opener checks.
{
    const n = nov();
    n.note('harbor lights over the marina tonight', 'bot-a');
    for (let i = 0; i < 40; i++) n.note(`filler line number ${i} here`, 'bot-b');
    assert.equal(n.check('harbor lights over the marina tonight', { bot: 'bot-c' }).ok, true, 'line 41 back is out of the window');
}
// Scheduler wiring: repeats/agreements never reach post(); fresh lines do.
{
    const posted = [];
    const dropped = [];
    const s = new Scheduler({ streamId: 1, settings: {} }, {
        post: (l) => posted.push(l),
        dropped: (l, why) => dropped.push([l.text, why, l.target]),
    });
    s.enqueue([
        { bot: 'bot-a', text: 'that final boss was brutal', target: 'ambient' },
        { bot: 'bot-b', text: 'that final boss was brutal honestly', target: 'ambient' },
        { bot: 'bot-c', text: 'exactly', target: 'bot' },
        { bot: 'bot-b', text: 'rip the pacifist run', target: 'ambient' },
        // A streamer-labelled repeat with no grounded replyToId is ungrounded: it checks like any other line.
        { bot: 'bot-a', text: 'that final boss was brutal', target: 'streamer' },
        // A verified direct answer (replyToId from a real streamer message) is exempt.
        { bot: 'bot-a', text: 'that final boss was brutal', target: 'streamer', replyToId: 4242 },
    ]);
    for (const q of s.queue) q.postAt = Date.now();
    s.lastPostAt = 0;
    s._drain();
    assert.equal(posted.length, 1, 'one line posts per drain');
    assert.equal(posted[0].target, 'streamer', 'the verified streamer answer posts first (priority) and is never novelty-dropped');
    assert.ok(dropped.some(([t, why]) => why === 'repeat-phrase' && t.includes('honestly')), 'repeat reported as dropped');
    assert.ok(dropped.some(([t, why]) => why === 'agree-reply' && t === 'exactly'), 'agreement reported as dropped');
    assert.ok(dropped.some(([t, why, target]) => target === 'streamer' && why === 'repeat-phrase'), 'ungrounded streamer-labelled repeat is checked and dropped');
    s.stop();
}
// Non-Latin lines are not empty: Japanese, Hebrew and Arabic pass the filter, as does an emoji-only line.
{
    const n = nov();
    assert.equal(n.check('これは新しいボスの攻略情報です', { bot: 'bot-a' }).ok, true, 'Japanese line passes');
    assert.equal(n.check('זהו קו בעברית עם תוכן אמיתי', { bot: 'bot-a' }).ok, true, 'Hebrew line passes');
    assert.equal(n.check('هذا سطر عربي حقيقي بمحتوى', { bot: 'bot-a' }).ok, true, 'Arabic line passes');
    assert.equal(n.check('🔥🔥', { bot: 'bot-a' }).ok, true, 'emoji-only line passes');
    assert.equal(n.check('   ', { bot: 'bot-a' }).reason, 'empty', 'a truly empty line still rejects');
    n.note('これは新しいボスの攻略情報です', 'bot-a');
    assert.equal(n.check('これは新しいボスの攻略情報です', { bot: 'bot-b' }).reason, 'repeat-phrase', 'identical Japanese line is a repeat');
}
// Pending vs posted: pending lines count for checks but record no side effects until admitted.
{
    const n = nov();
    const id = n.notePending('the harbor dungeon gate is open', 'bot-a');
    assert.equal(n.check('the harbor dungeon gate is open', { bot: 'bot-b' }).reason, 'repeat-phrase', 'pending line counts against its own batch');
    assert.equal(n.check('another dungeon question here', { bot: 'bot-b' }).ok, true, 'pending line fatigues no topic yet');
    assert.equal(n.abandonPending(id), true);
    assert.equal(n.check('the harbor dungeon gate is open', { bot: 'bot-b' }).ok, true, 'abandoned pending line suppresses nobody');
    const id2 = n.notePending('the harbor dungeon gate is open', 'bot-a');
    const id3 = n.notePending('that dungeon skip was clean', 'bot-b');
    assert.equal(n.check('another dungeon question here', { bot: 'bot-c' }).ok, true, 'two pending topic uses still do not ban');
    assert.equal(n.confirmPosted(id2), true);
    assert.equal(n.confirmPosted(id3), true);
    assert.equal(n.check('another dungeon question here', { bot: 'bot-c' }).reason, 'topic-fatigue', 'admitted lines fatigue topics');
}
// Scheduler drop paths abandon pending records: cleared/evicted lines suppress nobody later.
{
    const posted = [];
    const s = new Scheduler({ streamId: 1, settings: {} }, { post: (l) => posted.push(l), dropped: () => {} });
    s.enqueue([{ bot: 'bot-a', text: 'the cryptic harbor chant echoes', target: 'ambient' }]);
    s.clear();
    assert.equal(s.novelty.check('the cryptic harbor chant echoes', { bot: 'bot-b' }).ok, true, 'cleared line is not remembered');
    s.enqueue([{ bot: 'bot-a', text: 'the cryptic harbor chant echoes', target: 'ambient' }]);
    for (const q of s.queue) q.postAt = Date.now();
    s.lastPostAt = 0;
    s._drain();
    assert.equal(posted.length, 1, 'the re-planned line posts normally');
    assert.equal(s.novelty.check('the cryptic harbor chant echoes', { bot: 'bot-b' }).reason, 'repeat-phrase', 'posted line is remembered');
    s.stop();
}

console.log('ai-viewers-novelty: all checks passed');
