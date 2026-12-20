/**
 * AI viewers v3 — pacing. Planned lines go into a per-stream queue and are released
 * humanly: a minimum gap between any two bot lines, a per-minute ceiling, slow-mode
 * awareness, no bot twice in a row, and a rolling bot-to-bot share cap.
 *
 * Bursts (plan-ai-viewers-1219 point 4): the lines for one moment go out together —
 * short lines first, spread over about ten seconds with human jitter, never two from
 * the same bot back to back — and the room then cools down before the next ambient
 * line. planBurstOffsets is the pure planner; enqueue(lines, { burst: true }) uses it.
 */
'use strict';

function rint(a, b, rand = Math.random) { return a + Math.floor(rand() * (b - a + 1)); }
function wordCount(text) { return String(text || '').trim().split(/\s+/).filter(Boolean).length; }

const BURST_MS = 10000;
const BURST_MIN_GAP_MS = 800;
const BURST_MAX_LINES = 8;

/** Order one moment's lines short-first and spread them over ~10 s (gaps >= 800 ms). */
function planBurstOffsets(lines, rand = Math.random) {
    const ordered = (lines || []).slice(0, BURST_MAX_LINES).sort((a, b) => wordCount(a.text) - wordCount(b.text));
    const n = ordered.length;
    if (!n) return [];
    const room = n > 1 ? Math.max(BURST_MIN_GAP_MS, Math.floor(BURST_MS / (n - 1)) - 400) : BURST_MIN_GAP_MS;
    const offsets = [Math.floor(rand() * BURST_MIN_GAP_MS)];
    for (let i = 1; i < n; i++) offsets.push(offsets[i - 1] + BURST_MIN_GAP_MS + Math.floor(rand() * (room - BURST_MIN_GAP_MS + 1)));
    return ordered.map((line, i) => ({ line, offset: offsets[i] }));
}

class Scheduler {
    constructor(worker, deps) {
        this.worker = worker;           // { streamId, settings, ... }
        this.deps = deps;               // { post(line), now() }
        this.queue = [];                // [{ bot, text, target, replyTo, threadId, postAt, prio, reason }]
        this.recent = [];               // [{ at, target, bot }] last 40 posted
        this.lastPostAt = 0;
        this.lastBot = null;
        this.timer = null;
        this.stopped = false;
        this.burstSeq = 0;
        this.cooldownUntil = 0;
        // Injectable clock/timers/random: production defaults, tests drive a fake clock.
        this.nowFn = (deps && deps.now) || Date.now;
        this.setTimeoutFn = (deps && deps.setTimeout) || setTimeout;
        this.clearTimeoutFn = (deps && deps.clearTimeout) || clearTimeout;
        this.rand = (deps && deps.rand) || Math.random;
    }

    settings() { return this.worker.settings || {}; }

    /** Queue planned lines (from a director pass). Burst lines are one moment's reaction. */
    enqueue(lines, { basePrio = 1, burst = false } = {}) {
        const now = this.nowFn();
        const burstId = burst ? ++this.burstSeq : 0;
        const planned = burst
            ? planBurstOffsets(lines, this.rand).map(({ line, offset }) => ({ line, offset }))
            : lines.map((line) => ({ line, offset: 0 }));
        for (const { line: l, offset } of planned) {
            const prio = l.target === 'streamer' ? 3 : basePrio;
            const at = burst
                ? now + offset
                : now + (prio === 3 ? Math.min(l.delay_ms || 0, 4000) : (l.delay_ms || 0)) + rint(0, 2500, this.rand);
            this.queue.push({ ...l, prio, burstId, postAt: at });
        }
        // Keep the queue bounded: newest plans win over stale unposted ambient chatter.
        if (this.queue.length > 12) this.queue = this.queue.sort((a, b) => b.prio - a.prio || a.postAt - b.postAt).slice(0, 12);
        // A new line can be due sooner than the pending wake (a burst during a cooldown): re-arm.
        if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; }
        this._arm();
    }

    /** Drop everything not yet posted (config change / pause / stop). */
    clear() { this.queue = []; this.cooldownUntil = 0; if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; } }

    stop() { this.stopped = true; this.clear(); }

    pending() { return this.queue.length; }

    /** Share of bot→bot lines over the last 20 posts (0..1). */
    botShare() {
        const last = this.recent.slice(-20);
        if (!last.length) return 0;
        return last.filter(r => r.target === 'bot').length / last.length;
    }
    linesLastMinute() { const cut = Date.now() - 60000; return this.recent.filter(r => r.at > cut).length; }

    _slowModeMs() {
        try { const cs = require('../../chat/chat-delivery'); return cs.slowModeByStream ? (cs.slowModeByStream.get(this.worker.streamId) || 0) : 0; } catch { return 0; }
    }

    _arm(delay = null) {
        if (this.stopped || this.timer || !this.queue.length) return;
        const now = this.nowFn();
        const next = Math.min(...this.queue.map(q => q.postAt));
        const wait = delay != null ? delay : Math.max(250, next - now);
        this.timer = this.setTimeoutFn(() => { this.timer = null; this._drain(); }, wait);
    }

    /** Ambient lines wait out a burst's cooldown; burst lines and streamer answers never do. */
    _cooling(q, now) { return !q.burstId && q.prio < 3 && now < this.cooldownUntil; }

    _drain() {
        if (this.stopped || !this.queue.length) return;
        const s = this.settings();
        const now = this.nowFn();
        const perMin = Math.max(0.5, s.lines_per_min || 3);
        if (this.linesLastMinute() >= perMin) return this._arm(5000);

        // Pick the highest-priority due line that doesn't violate the alternation/ratio/cooldown rules.
        // Burst lines may follow each other quickly; ambient lines keep the room's minimum gap.
        const gapFor = (q) => q.burstId ? BURST_MIN_GAP_MS : Math.max((s.min_gap_sec || 4) * 1000, this._slowModeMs());
        const elapsed = now - this.lastPostAt;
        const dueAll = this.queue.filter(q => q.postAt <= now && !this._cooling(q, now)).sort((a, b) => b.prio - a.prio || a.postAt - b.postAt);
        const due = dueAll.filter(q => elapsed >= gapFor(q));
        if (!due.length) {
            if (dueAll.length) return this._arm(Math.min(...dueAll.map(q => gapFor(q) - elapsed)));
            // Nothing pickable yet: wake when the first queued line could become pickable
            // (its postAt, or the cooldown end for a line the cooldown is holding).
            let wake = Infinity;
            for (const q of this.queue) wake = Math.min(wake, this._cooling(q, now) ? this.cooldownUntil : q.postAt);
            return this._arm(Math.max(250, wake - now));
        }
        let pick = null;
        for (const q of due) {
            if (q.bot === this.lastBot && due.length > 1) continue;
            if (q.target === 'bot' && this.botShare() >= (s.bot_to_bot_ratio || 0) + 0.05 && q.prio < 3) continue;
            pick = q; break;
        }
        if (!pick) {
            // Everything due is blocked by the ratio/alternation rules — drop stale bot↔bot chatter.
            const stale = due.find(q => q.target === 'bot' && q.prio < 3);
            if (stale) { this.queue = this.queue.filter(q => q !== stale); this.deps.dropped && this.deps.dropped(stale, 'bot-to-bot share cap'); }
            return this._arm(3000);
        }
        this.queue = this.queue.filter(q => q !== pick);
        try { this.deps.post(pick); } catch (e) { console.warn('[AI-Viewers] post failed:', e.message); }
        this.lastPostAt = this.nowFn();
        // The burst is over when its last line has gone out: cool down before ambient talk.
        if (pick.burstId && !this.queue.some(q => q.burstId === pick.burstId)) {
            this.cooldownUntil = this.lastPostAt + Math.max(0, s.burst_cooldown_sec == null ? 20 : s.burst_cooldown_sec) * 1000;
        }
        this.lastBot = pick.bot;
        this.recent.push({ at: this.lastPostAt, target: pick.target, bot: pick.bot });
        if (this.recent.length > 40) this.recent.shift();
        this._arm();
    }
}

module.exports = { Scheduler, planBurstOffsets, BURST_MS, BURST_MIN_GAP_MS, BURST_MAX_LINES };
