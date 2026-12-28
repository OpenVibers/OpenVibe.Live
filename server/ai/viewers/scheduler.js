/**
 * AI viewers v3 — pacing. Planned lines go into a per-stream queue and are released
 * humanly: a minimum gap between any two bot lines, a per-minute ceiling, slow-mode
 * awareness, no bot twice in a row, and a rolling bot-to-bot share cap.
 *
 * Bursts (plan-ai-viewers-1219 point 4): the lines for one moment go out together —
 * short lines first (cap applied after sorting, so a late short line is never the one
 * dropped), spread over about ten seconds with human jitter, the room's slow mode and
 * bot alternation enforced across burst and ambient transitions alike, never an
 * ambient line splitting a burst — and the room then cools down before the next
 * ambient line, including when the burst's last line was dropped or expired.
 * planBurstOffsets is the pure planner; enqueue(lines, { burst: true }) uses it.
 * Lines that the rate cap pushes past their moment expire (burst lines after twice
 * the burst window, ambient lines after two minutes queued) instead of trickling out
 * minutes later. Every drain schedules the earliest eligible line.
 */
'use strict';

function rint(a, b, rand = Math.random) { return a + Math.floor(rand() * (b - a + 1)); }
function wordCount(text) { return String(text || '').trim().split(/\s+/).filter(Boolean).length; }

const BURST_MS = 10000;
const BURST_MIN_GAP_MS = 800;
const BURST_MAX_LINES = 8;
const BURST_EXPIRE_MS = 2 * BURST_MS;
const AMBIENT_EXPIRE_MS = 120000;

/** Order one moment's lines short-first and spread them over ~10 s (gaps >= 800 ms). */
function planBurstOffsets(lines, rand = Math.random) {
    // Keep only the shortest BURST_MAX_LINES during the scan (wordCount read once per
    // line): a huge generated burst is never copied or sorted whole before the cap.
    // Insertion after equals keeps the order stable, matching the old sort-then-cap.
    const sorted = [];
    for (const line of lines || []) {
        const wc = wordCount(line.text);
        let at = sorted.length;
        while (at > 0 && sorted[at - 1].wc > wc) at--;
        if (at >= BURST_MAX_LINES) continue;
        sorted.splice(at, 0, { ...line, wc });
        if (sorted.length > BURST_MAX_LINES) sorted.pop();
    }
    // No bot twice in a row where the moment's lines allow it: repeatedly take the shortest
    // remaining line from a different bot than the previous pick (adjacency only when every
    // remaining line is the previous bot's).
    const pool = sorted.slice();
    const arranged = [];
    let prevBot = null;
    while (pool.length) {
        let idx = pool.findIndex(l => l.bot !== prevBot);
        if (idx < 0) idx = 0;
        const [picked] = pool.splice(idx, 1);
        const { wc, ...line } = picked;
        arranged.push(line);
        prevBot = line.bot;
    }
    const n = arranged.length;
    if (!n) return [];
    const room = n > 1 ? Math.max(BURST_MIN_GAP_MS, Math.floor(BURST_MS / (n - 1)) - 400) : BURST_MIN_GAP_MS;
    const offsets = [Math.floor(rand() * BURST_MIN_GAP_MS)];
    for (let i = 1; i < n; i++) offsets.push(offsets[i - 1] + BURST_MIN_GAP_MS + Math.floor(rand() * (room - BURST_MIN_GAP_MS + 1)));
    return arranged.map((line, i) => ({ line, offset: offsets[i] }));
}

// Low novelty backoff (plan card 68, AI-MEDIA-02): when most of a director pass's lines are novelty
// drops, the director is asking too often for a room with nothing new, so its interval doubles per
// such pass in a row, up to this many times longer. Off unless the worker's noveltyBackoff is true.
const NOVELTY_BACKOFF_MAX = 4;

class Scheduler {
    constructor(worker, deps) {
        this.worker = worker;           // { streamId, settings, ... }
        this.deps = deps || {};         // { post(line), now(), setTimeout(), clearTimeout(), rand(), slowModeMs?(), dropped?(line, reason), novelty? }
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
        this.burstSeq = 0;
        this.cooldownUntil = 0;
        this._sending = false;   // an async post is in flight: spacing/cooldown advance at settle, not at send start
        this.lastPass = null;           // { checked, dropped } novelty counts of the last director pass
        this.lowNoveltyPasses = 0;      // director passes in a row where most checked lines were dropped
    }

    settings() { return this.worker.settings || {}; }

    /**
     * Queue planned lines (from a director pass). Burst lines are one moment's reaction.
     * Returns the queued items accepted (novelty-rejected and trim-evicted lines excluded).
     * `pass: true` marks a director pass: its novelty drops are counted for the interval backoff
     * (a quick reply is not a pass). `repeats` is how many of the pass's lines the caller already
     * dropped as word-for-word repeats of recent lines: they are not new either, so they count as
     * checked and dropped.
     */
    enqueue(lines, { basePrio = 1, burst = false, pass = false, repeats = 0 } = {}) {
        const now = this.now();
        const burstId = burst ? ++this.burstSeq : 0;
        const planned = burst
            ? planBurstOffsets(lines, this.rand).map(({ line, offset }) => ({ line, offset }))
            : lines.map((line) => ({ line, offset: 0 }));
        let accepted = [];
        let checked = Math.max(0, repeats | 0);
        let dropped = checked;
        for (const { line: l, offset } of planned) {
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
            const prio = verifiedStreamer ? 3 : basePrio;
            const at = burst
                ? now + offset
                : now + (prio === 3 ? Math.min(l.delay_ms || 0, 4000) : (l.delay_ms || 0)) + rint(0, 2500, this.rand);
            const item = { ...l, prio, burstId, noveltyId, postAt: at };
            this.queue.push(item);
            accepted.push(item);
        }
        this._expire(now);
        // Keep the queue bounded: newest plans win over stale unposted ambient chatter.
        // Evicted lines abandon their pending novelty record — never posted, never suppressing.
        if (this.queue.length > 12) {
            const burstIds = new Set(this.queue.filter(q => q.burstId).map(q => q.burstId));
            const kept = this.queue.sort((a, b) => b.prio - a.prio || a.postAt - b.postAt).slice(0, 12);
            for (const q of this.queue) if (!kept.includes(q)) this.novelty.abandonPending(q.noveltyId);
            this.queue = kept;
            accepted = accepted.filter((q) => kept.includes(q));
            for (const id of burstIds) this._burstGone(id);
        }
        if (pass) this._notePass(checked, dropped);
        // A new line can be due sooner than the pending wake (a burst during a cooldown): re-arm.
        if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; }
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
        this.queue = []; this.cooldownUntil = 0;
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
        if (typeof this.deps.slowModeMs === 'function') {
            try { return this.deps.slowModeMs() || 0; } catch { return 0; }
        }
        try { const cs = require('../../chat/chat-delivery'); return cs.slowModeByStream ? (cs.slowModeByStream.get(this.worker.streamId) || 0) : 0; } catch { return 0; }
    }

    _gapFor(q, s) {
        // Burst lines keep their human spacing but never outrun the room's slow mode.
        return q.burstId ? Math.max(BURST_MIN_GAP_MS, this._slowModeMs()) : Math.max((s.min_gap_sec || 4) * 1000, this._slowModeMs());
    }

    /** A burst that emptied without posting its last line (dropped or expired) still cools the room down. */
    _burstGone(burstId) {
        if (!burstId || this.queue.some(q => q.burstId === burstId)) return;
        const s = this.settings();
        const cd = Math.max(0, s.burst_cooldown_sec == null ? 20 : s.burst_cooldown_sec) * 1000;
        this.cooldownUntil = Math.max(this.cooldownUntil, (this.lastPostAt || this.now()) + cd);
    }

    /** Lines whose moment has passed expire instead of trickling out minutes later under a rate cap. */
    _expire(now) {
        const gone = new Set();
        this.queue = this.queue.filter(q => {
            const stale = q.burstId ? now > q.postAt + BURST_EXPIRE_MS : now > q.postAt + AMBIENT_EXPIRE_MS;
            if (!stale) return true;
            this.novelty.abandonPending(q.noveltyId);
            if (q.burstId) gone.add(q.burstId);
            this.deps.dropped && this.deps.dropped(q, 'expired');
            return false;
        });
        for (const id of gone) this._burstGone(id);
    }

    _arm(delay = null) {
        if (this.stopped || this.timer || !this.queue.length) return;
        const now = this.now();
        const next = Math.min(...this.queue.map(q => q.postAt));
        const wait = delay != null ? delay : Math.max(250, next - now);
        this.timer = this.setTimeoutFn(() => { this.timer = null; this._drain(); }, wait);
    }

    /** Ambient lines wait out a burst's cooldown; burst lines and streamer answers never do. */
    _cooling(q, now) { return !q.burstId && q.prio < 3 && now < this.cooldownUntil; }

    _drain() {
        if (this.stopped || !this.queue.length) return;
        if (this._sending) return this._arm(250);
        const s = this.settings();
        const now = this.now();
        this._expire(now);
        if (!this.queue.length) return;
        const perMin = Math.max(0.5, s.lines_per_min || 3);
        if (this.linesLastMinute() >= perMin) {
            const oldest = Math.min(...this.recent.filter(r => r.at > now - 60000).map(r => r.at));
            return this._arm(Math.max(250, oldest + 60000 - now));
        }

        // Bursts are moments, taken in order: only the oldest queued burst competes;
        // later bursts wait behind it instead of interleaving their lines into it.
        const burstIds = this.queue.filter(q => q.burstId).map(q => q.burstId);
        const activeBurstId = burstIds.length ? Math.min(...burstIds) : 0;
        const burstActive = activeBurstId !== 0;
        // When this line could next post, before alternation: its planned time, the spacing
        // gap, any burst cooldown. Ambient lines are never eligible while a burst is
        // pending, so no ambient post can split a burst.
        const baseAt = (q) => {
            if (q.burstId) { if (q.burstId !== activeBurstId) return Infinity; }
            else if (burstActive && q.prio < 3) return Infinity;
            let t = Math.max(q.postAt, this.lastPostAt + this._gapFor(q, s));
            if (this._cooling(q, now)) t = Math.max(t, this.cooldownUntil);
            return t;
        };
        // Alternation from eligible candidates, applied where it is needed: burst lines
        // only. A burst never opens with (or repeats) the bot that just posted while
        // another bot's burst line is pending. Ambient lines keep the base behavior — a
        // due ambient line sends even when it is the only due line, never held for a
        // future other-bot line — and lines a burst makes ineligible (baseAt Infinity)
        // never hold burst lines behind them.
        const eligibleAt = (q) => {
            const t = baseAt(q);
            if (!Number.isFinite(t)) return t;
            if (q.burstId && q.bot === this.lastBot && this.lastBot != null) {
                let other = Infinity;
                for (const o of this.queue) if (o !== q && o.bot !== q.bot) other = Math.min(other, baseAt(o));
                if (other !== Infinity) return Math.max(t, other);
            }
            return t;
        };
        const ratioBlocked = (q) => q.target === 'bot' && q.prio < 3 && this.botShare() >= (s.bot_to_bot_ratio || 0) + 0.05;

        // Priority first, then alternation: at the moment a held same-bot line releases, the
        // other bot's line goes first, not the line that was made to wait.
        const due = this.queue.filter(q => eligibleAt(q) <= now && !ratioBlocked(q))
            .sort((a, b) => b.prio - a.prio || ((a.bot === this.lastBot) - (b.bot === this.lastBot)) || a.postAt - b.postAt);
        if (!due.length) {
            // Everything eligible is ratio-blocked: drop stale bot↔bot chatter (one per cycle, as
            // before); if that empties a burst, its cooldown still applies.
            const stale = this.queue.filter(q => eligibleAt(q) <= now && ratioBlocked(q)).sort((a, b) => a.postAt - b.postAt)[0];
            if (stale) {
                this.queue = this.queue.filter(q => q !== stale);
                this.novelty.abandonPending(stale.noveltyId);
                this.deps.dropped && this.deps.dropped(stale, 'bot-to-bot share cap');
                this._burstGone(stale.burstId);
                if (this.queue.length) return this._arm(3000);
                return;
            }
            // Schedule the earliest eligible line (never a wake computed from a blocked line alone).
            let wake = Infinity;
            for (const q of this.queue) wake = Math.min(wake, eligibleAt(q));
            return this._arm(Math.max(250, wake - now));
        }
        const pick = due[0];
        this.queue = this.queue.filter(q => q !== pick);
        // Sends are async in production: spacing, cooldown and the novelty record advance
        // when the send settles, not when it starts — a slow send must not let the next
        // line out early or too close behind it. Success confirms the pending novelty
        // record into posted history; failure abandons it (the line may be re-planned).
        this._sending = true;
        const settle = (ok) => {
            this._sending = false;
            if (ok) this.novelty.confirmPosted(pick.noveltyId);
            else this.novelty.abandonPending(pick.noveltyId);
            if (this.stopped) return;
            this.lastPostAt = this.now();
            // The burst is over when its last line has gone out: cool down before ambient talk.
            if (pick.burstId && !this.queue.some(q => q.burstId === pick.burstId)) {
                this.cooldownUntil = this.lastPostAt + Math.max(0, s.burst_cooldown_sec == null ? 20 : s.burst_cooldown_sec) * 1000;
            }
            this.lastBot = pick.bot;
            this.recent.push({ at: this.lastPostAt, target: pick.target, bot: pick.bot });
            if (this.recent.length > 40) this.recent.shift();
            this._arm();
        };
        let sent;
        try { sent = this.deps.post(pick); } catch (e) { console.warn('[AI-Viewers] post failed:', e.message); settle(false); return; }
        if (sent && typeof sent.then === 'function') {
            sent.then(() => settle(true), (e) => { console.warn('[AI-Viewers] post failed:', e && e.message); settle(false); });
        } else settle(true);
    }
}

module.exports = { Scheduler, planBurstOffsets, BURST_MS, BURST_MIN_GAP_MS, BURST_MAX_LINES };
