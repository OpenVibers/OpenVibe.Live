/**
 * AI viewers v3 — pacing. Planned lines go into a per-stream queue and are released
 * humanly: a minimum gap between any two bot lines, a per-minute ceiling, slow-mode
 * awareness, no bot twice in a row, and a rolling bot-to-bot share cap.
 */
'use strict';

function rint(a, b, rand = Math.random) { return a + Math.floor(rand() * (b - a + 1)); }

// Low novelty backoff (plan card 68, AI-MEDIA-02): when most of a director pass's lines are novelty
// drops, the director is asking too often for a room with nothing new, so its interval doubles per
// such pass in a row, up to this many times longer. Off unless the worker's noveltyBackoff is true.
const NOVELTY_BACKOFF_MAX = 4;

class Scheduler {
    constructor(worker, deps) {
        this.worker = worker;           // { streamId, settings, ... }
        this.deps = deps || {};         // { post(line), now(), setTimeout(), clearTimeout(), rand(), dropped?(line, reason), novelty? }
        // Deterministic clock/timers/random for replay tests (defaults are production behavior).
        this.now = typeof this.deps.now === 'function' ? this.deps.now : Date.now;
        this.setTimeoutFn = typeof this.deps.setTimeout === 'function' ? this.deps.setTimeout : setTimeout;
        this.clearTimeoutFn = typeof this.deps.clearTimeout === 'function' ? this.deps.clearTimeout : clearTimeout;
        this.rand = typeof this.deps.rand === 'function' ? this.deps.rand : Math.random;
        // Novelty (plan-ai-viewers-1219 point 2): repeated phrases, another bot's opener/emoji,
        // agree replies and fatigued topics never enter the queue. Accepted lines are noted here so
        // a burst spams neither itself nor the last 40 posted lines.
        this.novelty = this.deps.novelty || require('./novelty').createNovelty();
        this.queue = [];                // [{ bot, text, target, replyTo, threadId, postAt, prio, reason }]
        this.recent = [];               // [{ at, target, bot }] last 40 posted
        this.lastPostAt = 0;
        this.lastBot = null;
        this.timer = null;
        this.stopped = false;
        this.lastPass = null;           // { checked, dropped } novelty counts of the last director pass
        this.lowNoveltyPasses = 0;      // director passes in a row where most checked lines were dropped
    }

    settings() { return this.worker.settings || {}; }

    /**
     * Queue planned lines. Returns the queued items accepted. `pass: true` marks a director pass:
     * its novelty drops are counted for the interval backoff (a quick reply is not a pass).
     * `repeats` is how many of the pass's lines the caller already dropped as word-for-word repeats
     * of recent lines: they are not new either, so they count as checked and dropped.
     */
    enqueue(lines, { basePrio = 1, pass = false, repeats = 0 } = {}) {
        const now = this.now();
        let accepted = [];
        let checked = Math.max(0, repeats | 0);
        let dropped = checked;
        for (const l of lines) {
            // Only a verified direct answer to the streamer (replyToId grounded in a real
            // streamer message) is exempt from the novelty check; the target label alone
            // proves nothing, so ungrounded streamer-labelled lines check like any other.
            // Exempt lines are still noted pending, so no bot echoes the answer back.
            const verifiedStreamer = l.target === 'streamer' && l.replyToId != null && l.replyToId !== '';
            if (!verifiedStreamer) {
                checked++;
                const verdict = this.novelty.check(l.text, { bot: l.bot, target: l.target });
                if (!verdict.ok) { dropped++; this.deps.dropped && this.deps.dropped(l, verdict.reason); continue; }
            }
            const noveltyId = this.novelty.notePending(l.text, l.bot);
            const jitter = rint(0, 2500, this.rand);
            const prio = verifiedStreamer ? 3 : basePrio;
            const item = { ...l, prio, noveltyId, postAt: now + (prio === 3 ? Math.min(l.delay_ms || 0, 4000) : (l.delay_ms || 0)) + jitter };
            this.queue.push(item);
            accepted.push(item);
        }
        // Keep the queue bounded: newest plans win over stale unposted ambient chatter.
        // Evicted lines abandon their pending novelty record — never posted, never suppressing.
        if (this.queue.length > 12) {
            const kept = this.queue.sort((a, b) => b.prio - a.prio || a.postAt - b.postAt).slice(0, 12);
            for (const q of this.queue) if (!kept.includes(q)) this.novelty.abandonPending(q.noveltyId);
            this.queue = kept;
            accepted = accepted.filter((q) => kept.includes(q));
        }
        if (pass) this._notePass(checked, dropped);
        this._arm();
        return accepted;
    }

    _notePass(checked, dropped) {
        this.lastPass = { checked, dropped };
        if (!checked) return;   // only verified streamer answers: says nothing about the room's novelty
        if (dropped * 2 > checked) this.lowNoveltyPasses = Math.min(this.lowNoveltyPasses + 1, 10);
        else this.lowNoveltyPasses = 0;
    }

    /** Whether the last director pass had most of its checked lines dropped as not new. */
    lastPassLowNovelty() { const p = this.lastPass; return !!(p && p.checked && p.dropped * 2 > p.checked); }

    /** How many times longer the director would wait if the switch were on (the pass receipts show it while off). */
    backoffFactor() { return this.lowNoveltyPasses ? Math.min(NOVELTY_BACKOFF_MAX, 2 ** this.lowNoveltyPasses) : 1; }

    /** How many times longer the director should wait (1 = normal; 1 whenever the switch is off). */
    intervalFactor() { return this.worker.noveltyBackoff === true ? this.backoffFactor() : 1; }

    /** Drop everything not yet posted (config change / pause / stop). */
    clear() {
        for (const q of this.queue) this.novelty.abandonPending(q.noveltyId);
        this.queue = [];
        if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; }
    }

    stop() { this.stopped = true; this.clear(); }

    pending() { return this.queue.length; }

    /** Share of bot→bot lines over the last 20 posts (0..1). */
    botShare() {
        const last = this.recent.slice(-20);
        if (!last.length) return 0;
        return last.filter(r => r.target === 'bot').length / last.length;
    }
    linesLastMinute() { const cut = this.now() - 60000; return this.recent.filter(r => r.at > cut).length; }

    _slowModeMs() {
        try { const cs = require('../../chat/chat-delivery'); return cs.slowModeByStream ? (cs.slowModeByStream.get(this.worker.streamId) || 0) : 0; } catch { return 0; }
    }

    _arm(delay = null) {
        if (this.stopped || this.timer || !this.queue.length) return;
        const next = Math.min(...this.queue.map(q => q.postAt));
        const wait = delay != null ? delay : Math.max(250, next - this.now());
        this.timer = this.setTimeoutFn(() => { this.timer = null; this._drain(); }, wait);
    }

    _drain() {
        if (this.stopped || !this.queue.length) return;
        const s = this.settings();
        const now = this.now();
        const minGap = Math.max((s.min_gap_sec || 4) * 1000, this._slowModeMs());
        if (now - this.lastPostAt < minGap) return this._arm(minGap - (now - this.lastPostAt));
        const perMin = Math.max(0.5, s.lines_per_min || 3);
        if (this.linesLastMinute() >= perMin) return this._arm(5000);

        // Pick the highest-priority due line that doesn't violate the alternation/ratio rules.
        const due = this.queue.filter(q => q.postAt <= now).sort((a, b) => b.prio - a.prio || a.postAt - b.postAt);
        if (!due.length) return this._arm();
        let pick = null;
        for (const q of due) {
            if (q.bot === this.lastBot && due.length > 1) continue;
            if (q.target === 'bot' && this.botShare() >= (s.bot_to_bot_ratio || 0) + 0.05 && q.prio < 3) continue;
            pick = q; break;
        }
        if (!pick) {
            // Everything due is blocked by the ratio/alternation rules — drop stale bot↔bot chatter.
            const stale = due.find(q => q.target === 'bot' && q.prio < 3);
            if (stale) { this.queue = this.queue.filter(q => q !== stale); this.novelty.abandonPending(stale.noveltyId); this.deps.dropped && this.deps.dropped(stale, 'bot-to-bot share cap'); }
            return this._arm(3000);
        }
        this.queue = this.queue.filter(q => q !== pick);
        // Novelty side effects land only now, on actual admission: a successful post confirms
        // the pending record into posted history; a failed post abandons it.
        try { this.deps.post(pick); this.novelty.confirmPosted(pick.noveltyId); }
        catch (e) { console.warn('[AI-Viewers] post failed:', e.message); this.novelty.abandonPending(pick.noveltyId); }
        this.lastPostAt = this.now();
        this.lastBot = pick.bot;
        this.recent.push({ at: this.lastPostAt, target: pick.target, bot: pick.bot });
        if (this.recent.length > 40) this.recent.shift();
        this._arm();
    }
}

module.exports = { Scheduler };
