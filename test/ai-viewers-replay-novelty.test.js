'use strict';
// Plan item 11 (plan-ai-viewers-1219 point 2): novelty and echo control replayed deterministically
// with the configured room cooldown. The scheduler accepts an injected clock/timers/random, so a
// scripted room runs without real time; lines that repeat, echo another bot, agree with a bot,
// reuse a fatigued topic or exceed the configured bot-to-bot share never post, and posted lines
// keep the configured minimum gap / per-minute ceiling / room slow mode from Chat's presence map.
const assert = require('node:assert/strict');
const { Scheduler } = require('../server/ai/viewers/scheduler');
const { createNovelty } = require('../server/ai/viewers/novelty');

function fakeClock(start = 1_000_000) {
    let t = start; let id = 0;
    const timers = new Map();
    return {
        now: () => t,
        setTimeout(fn, ms) { const i = ++id; timers.set(i, { at: t + Math.max(0, ms || 0), fn, i }); return i; },
        clearTimeout(i) { timers.delete(i); },
        pending: () => timers.size,
        advance(ms) {
            const end = t + ms;
            for (;;) {
                let next = null;
                for (const tm of timers.values()) {
                    if (tm.at <= end && (!next || tm.at < next.at || (tm.at === next.at && tm.i < next.i))) next = tm;
                }
                if (!next) break;
                timers.delete(next.i); t = next.at; next.fn();
            }
            t = end;
            return t;
        },
    };
}

function rig(settings = {}) {
    const clock = fakeClock();
    const posted = [];
    const dropped = [];
    const novelty = createNovelty({ now: clock.now });
    const scheduler = new Scheduler({ streamId: 7, settings }, {
        post: (line) => posted.push({ bot: line.bot, text: line.text, target: line.target, at: clock.now() }),
        dropped: (line, why) => dropped.push({ bot: line.bot, text: line.text, why }),
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        rand: () => 0.5, novelty,
    });
    return { clock, posted, dropped, novelty, scheduler };
}

const L = (bot, text, extra = {}) => ({ bot, text, target: 'ambient', ...extra });

try {
    // A scripted room: repeats, same opener, agree replies and a verified streamer answer.
    {
        const { clock, posted, dropped, scheduler } = rig({ min_gap_sec: 4, lines_per_min: 60, bot_to_bot_ratio: 0.3 });
        scheduler.enqueue([
            L('ana', 'boss dungeon fight is huge'),
            L('bo', 'boss dungeon fight is huge'),
            L('bo', 'what a wild fight'),
            L('cy', 'exactly', { target: 'bot' }),
            L('cy', 'golden dungeon treasure glows'),
            L('di', 'what another line from me'),
            L('ana', 'boss dungeon fight is huge', { target: 'streamer', replyToId: 4242 }),
        ]);
        clock.advance(120000);
        assert.deepEqual(dropped.map(d => d.why).sort(), ['agree-reply', 'repeat-phrase', 'same-opener'].sort());
        assert.equal(posted[0].target, 'streamer', 'verified streamer answer posts first');
        assert.ok(posted.some(p => p.text === 'what a wild fight'));
        assert.ok(posted.some(p => p.text === 'golden dungeon treasure glows'));
        assert.equal(scheduler.pending(), 0);
        // Topic fatigue after two posted uses; decay after the configured 10-minute window.
        scheduler.enqueue([L('eve', 'dungeon again what next')]);
        assert.deepEqual(dropped[dropped.length - 1], { bot: 'eve', text: 'dungeon again what next', why: 'topic-fatigue' });
        clock.advance(11 * 60 * 1000);
        scheduler.enqueue([L('eve', 'dungeon returns to the room now')]);
        clock.advance(120000);
        assert.ok(posted.some(p => p.text === 'dungeon returns to the room now'), 'decayed topic is allowed again');
        scheduler.stop();
    }

    // Configured room cooldown: minimum gap, slow mode and per-minute ceiling all hold on the fake clock.
    {
        const { clock, posted, scheduler } = rig({ min_gap_sec: 6, lines_per_min: 3, bot_to_bot_ratio: 0.3 });
        scheduler.enqueue([
            L('ana', 'first fresh moment here'),
            L('bo', 'second fresh moment here'),
            L('cy', 'third fresh moment here'),
            L('di', 'fourth fresh moment here'),
            L('eve', 'fifth fresh moment here'),
        ]);
        clock.advance(180000);
        assert.equal(posted.length, 5, 'all fresh scripted lines post');
        for (let i = 1; i < posted.length; i++) {
            assert.ok(posted[i].at - posted[i - 1].at >= 6000, `minimum gap holds: ${posted[i].at - posted[i - 1].at}`);
            const prior = posted.filter(p => p.at > posted[i].at - 60000 && p.at <= posted[i].at);
            assert.ok(prior.length <= 3, `per-minute ceiling holds: ${prior.length}`);
        }
        scheduler.stop();
    }
    {
        // The room's configured slow mode comes from Chat's presence map, as in production.
        const chatDelivery = require('../server/chat/chat-delivery');
        chatDelivery.slowModeByStream.set(7, 9000);
        try {
            const { clock, posted, scheduler } = rig({ min_gap_sec: 4, lines_per_min: 60, bot_to_bot_ratio: 0.3 });
            scheduler.enqueue([
                L('ana', 'meadow lanterns glow tonight'),
                L('bo', 'river rapids rush loudly'),
                L('cy', 'mountain summit catches snow'),
            ]);
            clock.advance(120000);
            assert.equal(posted.length, 3, 'slow-mode lines post');
            for (let i = 1; i < posted.length; i++) assert.ok(posted[i].at - posted[i - 1].at >= 9000, `room slow-mode gap holds: ${posted[i].at - posted[i - 1].at}`);
            scheduler.stop();
        } finally { chatDelivery.slowModeByStream.delete(7); }
    }

    // Echo control: bot-to-bot replies below the configured share; stale bot↔bot chatter is dropped.
    {
        const { clock, posted, dropped, scheduler } = rig({ min_gap_sec: 4, lines_per_min: 60, bot_to_bot_ratio: 0.1 });
        const phrases = [
            'alpha meadow opens today', 'bravo river rushes loudly', 'charlie mountain catches snow',
            'delta forest whispers softly', 'echo canyon walls answer', 'foxtrot lanterns glow warm',
            'golf harbor waves settle', 'hotel avenue traffic moves', 'india garden blooms early',
            'juliet kettle steams gently', 'kilo orchard apples ripen', 'lima window shutters rattle',
            'mike bakery smells sweet', 'november clouds gather north',
        ];
        const lines = phrases.map((text, i) => L(i % 2 ? 'bo' : 'ana', text, i % 4 === 0 ? { target: 'bot' } : {}));
        scheduler.enqueue(lines);
        clock.advance(300000);
        const botReplies = posted.filter(p => p.target === 'bot').length;
        assert.ok(posted.length >= 8, `scripted ambient lines post (${posted.length})`);
        assert.ok(botReplies / posted.length <= 0.25, `bot-to-bot share stays under configured cap (${botReplies}/${posted.length})`);
        assert.ok(dropped.some(d => d.why === 'bot-to-bot share cap'), 'excess bot↔bot chatter is dropped');
        scheduler.stop();
    }
    console.log('ai-viewers replay novelty: deterministic novelty/echo/cooldown replay passed');
} catch (err) {
    // Clean up any fake-rig real timers that would keep the process alive on old code.
    try { const { scheduler } = rig({}); scheduler.stop(); } catch { /* */ }
    throw err;
}
