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
function rig(settings = {}) {
    const clock = fakeClock();
    const posted = [];
    const scheduler = new Scheduler({ streamId: 7, settings }, {
        post: (line) => posted.push({ ...line, at: clock.now() }),
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, rand: mulberry(42),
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

    console.log('ai-viewers burst: plan offsets, short-first burst inside the window, cooldown, ambient pacing unchanged');
})().catch((err) => { console.error(err); process.exit(1); });
