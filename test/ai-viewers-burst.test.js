'use strict';
// AI viewers point 4 (plan-ai-viewers-1219): a moment's lines go out as a burst — short lines first,
// spread over about ten seconds with at least 800 ms between lines, no bot twice in a row — and the
// room cools down before the next ambient line. Ambient pacing (minimum gap) is unchanged off-burst.
//   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-burst.test.js
const assert = require('assert');
const { Scheduler, planBurstOffsets, BURST_MS, BURST_MIN_GAP_MS, BURST_MAX_LINES } = require('../server/ai/viewers/scheduler');

function mulberry(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function fakeClock() {
    let t = 0; let id = 0;
    const timers = new Map();
    return {
        now: () => t,
        setTimeout: (fn, ms) => { const i = ++id; timers.set(i, { at: t + Math.max(0, ms || 0), fn }); return i; },
        clearTimeout: (i) => timers.delete(i),
        advance(ms) {
            const end = t + ms;
            for (;;) {
                let next = null;
                for (const [i, tm] of timers) if (tm.at <= end && (!next || tm.at < next.at)) next = { i, ...tm };
                if (!next) break;
                timers.delete(next.i); t = next.at; next.fn();
            }
            t = end;
        },
    };
}
function rig(settings = {}, extraDeps = {}) {
    const clock = fakeClock();
    const posted = [];
    const scheduler = new Scheduler({ streamId: 7, settings }, {
        post: (line) => posted.push({ ...line, at: clock.now() }),
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, rand: mulberry(42),
        ...extraDeps,
    });
    return { clock, posted, scheduler };
}
const L = (bot, text, extra = {}) => ({ bot, text, target: 'room', ...extra });

(async () => {
    // planBurstOffsets: short first, capped, spread inside the burst window with real gaps.
    {
        const lines = Array.from({ length: 12 }, (_, i) => L(`b${i}`, 'word '.repeat(i + 1).trim()));
        const planned = planBurstOffsets(lines, mulberry(7));
        assert.strictEqual(planned.length, BURST_MAX_LINES, 'a burst is at most eight lines');
        assert.deepStrictEqual(planned.map(p => p.line.text.split(/\s+/).length), [1, 2, 3, 4, 5, 6, 7, 8], 'shortest lines first, longest dropped');
        assert.ok(planned[0].offset >= 0 && planned[0].offset < BURST_MIN_GAP_MS);
        for (let i = 1; i < planned.length; i++) assert.ok(planned[i].offset - planned[i - 1].offset >= BURST_MIN_GAP_MS, `gap ${i} >= ${BURST_MIN_GAP_MS}ms`);
        assert.ok(planned[planned.length - 1].offset <= BURST_MS, 'whole burst inside about ten seconds');
        assert.deepStrictEqual(planBurstOffsets([], mulberry(1)), []);
        assert.deepStrictEqual(planBurstOffsets(null), []);
    }

    // A burst goes out short-first inside the window, then the room cools down.
    {
        const { clock, posted, scheduler } = rig({ burst_cooldown_sec: 20, lines_per_min: 60 });
        scheduler.enqueue([
            L('ana', 'what a run that was honestly incredible'),
            L('bo', 'W'),
            L('cy', 'rip'),
            L('di', 'that ending though'),
        ], { burst: true });
        clock.advance(BURST_MS);
        assert.deepStrictEqual(posted.map(p => p.text), ['W', 'rip', 'that ending though', 'what a run that was honestly incredible']);
        assert.ok(posted[posted.length - 1].at <= BURST_MS, 'burst finished inside the window');
        for (let i = 1; i < posted.length; i++) assert.ok(posted[i].at - posted[i - 1].at >= BURST_MIN_GAP_MS, 'burst lines keep human spacing');
        // Ambient talk waits out the cooldown; a new moment's burst does not.
        const before = posted.length;
        scheduler.enqueue([L('ana', 'ambient thought')]);
        clock.advance(10000);
        assert.strictEqual(posted.length, before, 'no ambient line during cooldown');
        scheduler.enqueue([L('bo', 'lets gooo')], { burst: true });
        clock.advance(2000);
        assert.strictEqual(posted.length, before + 1, 'a fresh burst is not held by the old cooldown');
        assert.strictEqual(posted[posted.length - 1].text, 'lets gooo');
        scheduler.stop();
    }

    // Off-burst pacing is unchanged: the room minimum gap still applies to ambient lines.
    {
        const { clock, posted, scheduler } = rig({ min_gap_sec: 4, lines_per_min: 60 });
        scheduler.enqueue([L('ana', 'first'), L('bo', 'second')]);
        clock.advance(2500);
        assert.strictEqual(posted.length, 0, 'first ambient line still waits for its jittered postAt');
        clock.advance(60000);
        assert.strictEqual(posted.length, 2);
        assert.ok(posted[1].at - posted[0].at >= 4000, 'ambient lines keep the 4 s minimum gap');
        scheduler.stop();
    }

    // (4) Cap after sorting: the shortest line is kept even when it arrives ninth.
    {
        const lines = [...Array.from({ length: 8 }, (_, i) => L(`b${i}`, 'word '.repeat(5).trim() + i)), L('short', 'tiny')];
        const planned = planBurstOffsets(lines, mulberry(3));
        assert.strictEqual(planned.length, BURST_MAX_LINES);
        assert.strictEqual(planned[0].line.text, 'tiny', 'shortest line kept (and first) even arriving ninth');
    }

    // (1) Slow mode and alternation hold inside a burst: no 800 ms firehose in a 9 s slow-mode room,
    // and sorting short-first never puts the same bot back to back.
    {
        const { clock, posted, scheduler } = rig({ burst_cooldown_sec: 20, lines_per_min: 60 }, { slowModeMs: () => 9000 });
        scheduler.enqueue([L('ana', 'one'), L('ana', 'two two'), L('bo', 'three three three')], { burst: true });
        clock.advance(60000);
        assert.deepStrictEqual(posted.map(p => p.bot), ['ana', 'bo', 'ana'], 'burst lines alternate bots: ' + posted.map(p => p.bot).join(','));
        for (let i = 1; i < posted.length; i++) assert.ok(posted[i].at - posted[i - 1].at >= 9000, 'burst lines respect the 9 s slow mode');
        scheduler.stop();
    }

    // (1) Alternation across the ambient -> burst transition: a burst never opens with the ambient poster.
    {
        const { clock, posted, scheduler } = rig({ lines_per_min: 60, burst_cooldown_sec: 20 });
        scheduler.enqueue([L('ana', 'ambient first')]);
        clock.advance(10000);
        assert.strictEqual(posted.length, 1);
        scheduler.enqueue([L('ana', 'burst ana short'), L('bo', 'longer bo burst line')], { burst: true });
        clock.advance(20000);
        assert.deepStrictEqual(posted.slice(1).map(p => p.bot), ['bo', 'ana'], 'the burst opens with the other bot');
        scheduler.stop();
    }

    // (2) An ambient line never splits a burst.
    {
        const { clock, posted, scheduler } = rig({ lines_per_min: 60, burst_cooldown_sec: 5 });
        scheduler.enqueue([L('ana', 'burst one'), L('bo', 'two burst lines'), L('cy', 'three burst lines')], { burst: true });
        clock.advance(1000);
        scheduler.enqueue([L('di', 'ambient intruder')]);
        clock.advance(60000);
        assert.deepStrictEqual(posted.slice(0, 3).map(p => p.text), ['burst one', 'two burst lines', 'three burst lines'], 'burst stays together');
        assert.strictEqual(posted[3].text, 'ambient intruder', 'ambient follows the burst (and its cooldown)');
        scheduler.stop();
    }

    // (2) Dropping the final ratio-blocked burst line still cools the room down after the last posted reaction.
    {
        const { clock, posted, scheduler } = rig({ lines_per_min: 60, burst_cooldown_sec: 20, bot_to_bot_ratio: 0 });
        scheduler.enqueue([L('ana', 'directed at a bot', { target: 'bot' })]);
        clock.advance(10000);
        assert.strictEqual(posted.length, 1, 'the priming bot-target line posted');
        scheduler.enqueue([
            L('bo', 'room short'),
            L('cy', 'reply too room'),
            L('di', 'directed long line at the bot', { target: 'bot' }),
        ], { burst: true });
        clock.advance(15000);
        assert.deepStrictEqual(posted.slice(1).map(p => p.bot), ['bo', 'cy'], 'room lines of the burst posted, ratio-blocked line did not');
        const lastBurstAt = posted[posted.length - 1].at;
        scheduler.enqueue([L('ana', 'ambient after')]);
        clock.advance(30000);
        const ambient = posted[posted.length - 1];
        assert.strictEqual(ambient.text, 'ambient after');
        assert.ok(ambient.at >= lastBurstAt + 20000, 'ambient waited out the cooldown from the last posted reaction: ambient ' + ambient.at + ' vs last burst ' + lastBurstAt);
        scheduler.stop();
    }

    // (3) Under a tight per-minute cap, excess burst lines expire instead of trickling out for minutes.
    {
        const { clock, posted, scheduler } = rig({ lines_per_min: 3, burst_cooldown_sec: 20 });
        scheduler.enqueue(Array.from({ length: 8 }, (_, i) => L('b' + i, ('w' + i + ' ' + 'x '.repeat(i)).trim())), { burst: true });
        clock.advance(180000);
        assert.strictEqual(posted.length, 3, 'the burst trims to the rate instead of trickling: posted ' + posted.length);
        assert.ok(posted[2].at < 30000, 'kept lines went out with the burst, not over two minutes');
        assert.strictEqual(scheduler.pending(), 0, 'excess lines expired rather than staying queued');
        scheduler.stop();
    }

    // (4) A huge generated burst must not be copied/sorted whole before the cap: each
    // line's text is read once and only the shortest BURST_MAX_LINES survive.
    {
        let reads = 0;
        const N = 5000;
        const lines = Array.from({ length: N }, (_, i) => {
            const line = { bot: 'b' + (i % 4) };
            const text = 'x '.repeat((i % 17) + 5).trim();
            Object.defineProperty(line, 'text', { get() { reads++; return text; } });
            return line;
        });
        const planned = planBurstOffsets(lines, mulberry(7));
        assert.strictEqual(planned.length, BURST_MAX_LINES, 'huge burst still capped at ' + BURST_MAX_LINES);
        assert.ok(reads <= N, 'planning read each line once, not per sort comparison: reads ' + reads + ' for ' + N + ' lines');
        for (const p of planned) {
            const wc = String(p.line.text).trim().split(/\s+/).filter(Boolean).length;
            assert.ok(wc <= 5, 'only shortest lines survive a huge burst, got ' + wc);
        }
    }

    // (5) Ambient-only: the only due line sends even when it repeats the last bot; a future
    // other-bot line must not hold it (alternation ordering applies to burst lines).
    {
        const { clock, posted, scheduler } = rig({ lines_per_min: 60, min_gap_sec: 1 });
        scheduler.enqueue([L('ana', 'first ambient line')]);
        clock.advance(10000);
        assert.strictEqual(posted.length, 1, 'priming ambient line posted');
        scheduler.enqueue([
            L('ana', 'second ana line soon'),
            L('bo', 'bo line much later', { delay_ms: 30000 }),
        ]);
        clock.advance(6000);
        assert.ok(posted.some((x) => x.text === 'second ana line soon'), 'only-due-line sends without waiting for a future other-bot line: ' + posted.map(x => x.text).join(','));
        scheduler.stop();
    }

    // (6) Two queued moments post in order, never interleaved.
    {
        const { clock, posted, scheduler } = rig({ lines_per_min: 60, burst_cooldown_sec: 5 });
        scheduler.enqueue([L('ana', 'alpha moment one'), L('bo', 'bravo moment one'), L('cy', 'charlie moment one')], { burst: true });
        scheduler.enqueue([L('ana', 'delta moment two'), L('bo', 'echo moment two')], { burst: true });
        clock.advance(60000);
        assert.deepStrictEqual(posted.map(x => x.text), ['alpha moment one', 'bravo moment one', 'charlie moment one', 'delta moment two', 'echo moment two'], 'moments post sequentially, no interleave');
        scheduler.stop();
    }

    // (7) Async sends serialize: spacing counts from settle, not send start; a failed send
    // abandons its novelty record; stop() during flight posts nothing further.
    {
        const clock = fakeClock();
        const calls = [];
        let settleSend = null;
        const scheduler = new Scheduler({ streamId: 7, settings: { lines_per_min: 60, min_gap_sec: 1 } }, {
            post: (line) => { calls.push({ ...line, at: clock.now() }); return new Promise((res, rej) => { settleSend = { res, rej }; }); },
            now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, rand: mulberry(42),
        });
        const flush = async () => { await new Promise((r) => setImmediate(r)); };
        scheduler.enqueue([L('ana', 'first async line'), L('bo', 'second async line', { delay_ms: 5000 })]);
        clock.advance(10000);
        assert.strictEqual(calls.length, 1, 'second line waits for the first send to settle');
        const settledAt = clock.now();
        settleSend.res();
        await flush();
        clock.advance(10000);
        assert.strictEqual(calls.length, 2, 'second line sends after the first settles');
        assert.ok(calls[1].at >= settledAt + 1000, 'spacing counts from settle: second at ' + calls[1].at + ' vs settle ' + settledAt);
        settleSend.rej(new Error('boom'));
        await flush();
        assert.equal(scheduler.novelty.check('second async line', { bot: 'bo' }).ok, true, 'failed send abandons its novelty record');
        assert.strictEqual(scheduler.enqueue([L('bo', 'second async line')]).length, 1, 'the failed line can be planned again');
        settleSend.res();
        await flush();
        scheduler.enqueue([L('ana', 'third async line')]);
        clock.advance(10000);
        const before = calls.length;
        scheduler.stop();
        settleSend.res();
        await flush();
        clock.advance(10000);
        assert.strictEqual(calls.length, before, 'stop during flight: nothing further posts');
    }

    // Main's constructor (Live#1762) survives the burst merge: missing deps or a non-function
    // clock/timer/rand fall back to the production defaults instead of throwing.
    {
        const bare = new Scheduler({ streamId: 9, settings: {} });
        try {
            assert.strictEqual(bare.enqueue([L('ana', 'the harbor bell rings twice tonight')]).length, 1, 'no deps: a line queues');
            assert.strictEqual(bare.enqueue([L('bo', 'the harbor bell rings twice tonight')]).length, 0, 'no deps: a repeat is dropped without a dropped() hook');
        } finally { bare.stop(); }
        const odd = new Scheduler({ streamId: 9, settings: {} }, { post: () => {}, now: 5, setTimeout: 'x', clearTimeout: null, rand: 1 });
        try {
            assert.strictEqual(odd.now, Date.now, 'a non-function now falls back to Date.now');
            assert.strictEqual(odd.enqueue([L('ana', 'a quiet line for the odd deps')]).length, 1, 'non-function deps: a line queues');
        } finally { odd.stop(); }
    }

    console.log('ai-viewers burst: plan offsets, short-first burst inside the window, cooldown, ambient pacing unchanged');
})().catch((err) => { console.error(err); process.exit(1); });
