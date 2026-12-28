'use strict';
// Plan card 68 (AI-MEDIA-02) fitted to main's thread rule (Live#1606): _acceptPlan attaches each accepted
// `thread: new` line's ready promise synchronously after the enqueue, so the scheduler can never post it with
// thread_id null. The pass receipt's low novelty note ("the director now waits 2x longer") is an awaited log write:
// it must come after that, or a slow log lets the scheduler post the line before its thread exists. A scheduler
// without the backoff's methods (main's stubs) still accepts plans and gets no receipt. Under the director's scoped
// context (Live#1568) only a bot-to-bot line (target `bot`, `reply_to` another bot) continues or opens a thread, so
// that is the new-thread line here.
const assert = require('assert');
const engine = require('../server/ai/viewers/engine');
const db = require('../server/db/database');
const settingsMod = require('../server/ai/viewers/settings');
const poster = require('../server/ai/viewers/poster');

(async () => {
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const posted = [];
    const logs = [];
    const bots = [{ id: 1, username: 'ana' }, { id: 2, username: 'bo' }, { id: 3, username: 'cy' }];
    db.getOpenAiViewerThreads = async () => { await gate; return []; };
    const created = [];
    db.createAiViewerThread = async (t) => { created.push(t); return { id: 77 }; };
    db.touchAiViewerThread = async () => {};
    settingsMod.getSettings = async () => ({ runtime: { paused: false } });
    poster.clean = (text) => String(text || '').trim();
    poster.moderate = () => ({ ok: true });
    poster.post = async (_w, _bot, text, opts) => { posted.push({ text, threadId: opts.threadId }); return 1; };
    // A slow log write: while the info note is being written, the scheduler's timer fires.
    poster.log = async (_w, row) => { logs.push(row); if (row.event === 'info') await new Promise((r) => setTimeout(r, 10)); };
    // The broadcast here counts as live, public and consented (Live#1659's _post recheck has its own tests).
    engine._checkTick = async (w) => ({ ok: true, fresh: w.stream });
    const makeWorker = (scheduler) => ({
        userId: 42, streamId: 7, stream: { id: 7 }, paused: false, stopped: false, noveltyBackoff: true,
        settings: { max_words: 50, max_open_threads: 3, bot_to_bot_ratio: 1, runtime: {} },
        bots, stats: { lines: 0, skips: 0 }, recentLines: ['old one', 'old two'], botLines: new Map(),
        lastStreamerReplyAt: 0, lastTickAt: 0, lastChatId: 0, scheduler,
    });
    const plan = { lines: [
        { bot: 'ana', text: 'old one', target: 'ambient' },
        { bot: 'bo', text: 'old two', target: 'ambient' },
        { bot: 'cy', text: 'a brand new thread', target: 'bot', reply_to: 'bo', thread: 'new' },
    ] };

    // 1. Low novelty pass with the switch on and a new-thread line: the line waits for its thread.
    let postPromise = null;
    const w = makeWorker({
        lastPass: null,
        enqueue(lines, opts) {
            this.lastPass = { checked: lines.length + opts.repeats, dropped: opts.repeats };
            postPromise = new Promise((resolve) => setTimeout(() => resolve(engine._post(w, lines[0])), 0));
            return lines;
        },
        intervalFactor() { return 2; },
        backoffFactor() { return 2; },
        lastPassLowNovelty() { return true; },
    });
    const receipt = {};
    const running = engine._acceptPlan(w, plan, bots, [], receipt);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(posted.length, 0, 'the scheduler post waits for the thread even while the backoff note is written');
    releaseGate();
    assert.strictEqual(await running, 1);
    await postPromise;
    assert.strictEqual(posted.length, 1);
    assert.strictEqual(posted[0].threadId, 77, 'the posted line carries its new thread id, never null');
    assert.deepStrictEqual(created.map((t) => [t.kind, t.participants]), [['bot_bot', ['cy', 'bo']]], 'one bot-to-bot thread between the two bots');
    const info = logs.find((r) => r.event === 'info');
    assert.ok(info && /2 of 3 planned line\(s\) were not new; the director now waits 2x longer/.test(info.reason), 'the backoff note is still written');
    assert.deepStrictEqual(receipt.pass, { checked: 3, dropped: 2, factor: 2, would: 2, on: true });

    // 2. A scheduler without the backoff's methods (only enqueue): plans still go through, no receipt, no throw.
    let calls = 0;
    const w2 = makeWorker({ enqueue(lines) { calls++; return lines; } });
    const r2 = {};
    assert.strictEqual(await engine._acceptPlan(w2, plan, bots, [], r2), 1);
    assert.strictEqual(r2.pass, undefined, 'no receipt counts without the backoff');
    // Main's rule (#1789): a plan of repeats alone still reaches the scheduler as a pass (with no lines),
    // so it counts as not new; a scheduler without the backoff accepts nothing and gives no receipt.
    let lastOpts = null;
    const w3 = makeWorker({ enqueue(lines, opts) { calls++; lastOpts = opts; return lines; } });
    const r3 = {};
    assert.strictEqual(await engine._acceptPlan(w3, { lines: plan.lines.slice(0, 2) }, bots, [], r3), 0);
    assert.strictEqual(calls, 2, 'a repeats-only plan is enqueued as a pass, as on main');
    assert.deepStrictEqual(lastOpts, { pass: true, repeats: 2 });
    assert.strictEqual(r3.pass, undefined, 'no receipt counts without the backoff');
    // 3. Merged with Live#1659's line allowance: the receipt is the fifth argument (main's) and the pass's line cap the
    // sixth. The cap still holds and the receipt still gets the pass's counts.
    let queued = null;
    const w4 = makeWorker({
        lastPass: null,
        enqueue(lines, opts) { queued = lines; this.lastPass = { checked: lines.length + opts.repeats, dropped: opts.repeats }; return lines; },
        intervalFactor() { return 1; },
        backoffFactor() { return 1; },
        lastPassLowNovelty() { return false; },
    });
    w4.recentLines = [];
    const fresh = { lines: [
        { bot: 'ana', text: 'first new line', target: 'ambient' },
        { bot: 'bo', text: 'second new line', target: 'ambient' },
        { bot: 'cy', text: 'third new line', target: 'ambient' },
    ] };
    const r4 = {};
    assert.strictEqual(await engine._acceptPlan(w4, fresh, bots, [], r4, 2), 2, 'the line allowance caps the pass');
    assert.deepStrictEqual(queued.map((l) => l.text), ['first new line', 'second new line']);
    assert.deepStrictEqual(r4.pass, { checked: 2, dropped: 0, factor: 1, would: 1, on: true }, 'and the receipt has its counts');
    console.log('ai-viewers pass receipt: the backoff note never lets a new-thread line post before its thread');
})().catch((err) => { console.error(err); process.exit(1); });
