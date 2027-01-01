/**
 * AI Chat Viewers v3 — engine.
 *
 * Per live stream: a worker holds the roster, settings, a cached stable prompt prefix,
 * a scheduler, and pending intents. A DIRECTOR pass runs on a cadence (or immediately
 * on a priority intent), assembles the unified context (only deltas), makes ONE
 * structured LLM call that plans several lines, and hands them to the scheduler.
 * Streamer mentions get a guaranteed answer via a fast path when the next pass is far.
 * Nothing runs when nothing changed. Spend degrades gracefully toward the streamer's cap.
 *
 * Ambient highlight moments are neither addressed nor replies: quiet hours, replies_only and
 * streamer_only drop them (they only run in active normal/economy budget, quiet off), they never
 * trigger addressed fresh-frame Vision, and every tick/post rechecks current broadcast identity,
 * public/live state, fresh AI derivation consent (fail-closed) and AI viewers config/slot
 * permission after awaits. Only the exact presented intent snapshot is consumed; intents arriving
 * during context/provider/director waits stay queued for the next prompt tick.
 */
'use strict';
const { performance } = require('node:perf_hooks');
const db = require('../../db/database');
const chatReads = require('../../chat/chat-reads');
const chatClient = require('../../chat/chat-client');
const styleGuide = require('./style-guide');
const settingsMod = require('./settings');
const roster = require('./roster');
const budget = require('./budget');
const context = require('../context');
const director = require('./director');
const poster = require('./poster');
const mention = require('./mention');
const fold = require('./fold');
const { Scheduler } = require('./scheduler');
const highlightGates = require('./highlights-live');
const { createHighlightMomentSource } = require('./highlights');
const { createRefusalBackoff } = require('./refusal');
const { createSceneMomentSource } = require('./scene-moments');

const ACTIVE_WINDOW_MS = 45000;
const SKIP_LOG_EVERY_MS = 5 * 60 * 1000;
const MAX_INTENTS = 6;
const VISION_DEADLINE_MS = 12000;   // an addressed look waits this long for the frame (running while it is grabbed)
const STREAMER_QUIET_MS = 8000;   // after answering the streamer, hold ambient chatter briefly
const HIGHLIGHT_FRESH_MS = 2 * 60 * 1000;   // a highlight older than this no longer wakes a pass
const NUDGE_FRESH_MS = 2 * 60 * 1000;       // nor an owner's nudge that no answered run used up
const SPEECH_FRESH_SEC = 20;                // the latest transcript line only wakes a pass while this recent
const STYLE_CHAT_FRESH_MS = 2000; // a Chat style confirmation older than this at dispatch is stale: unstyled

// The senses a moment is made from: a highlight is rated on speech and frames together.
const MOMENT_SENSES = { speech: ['hear'], audio: ['hear'], vision: ['see'], highlight: ['hear', 'see'] };
/**
 * What a director plan carries ("Nothing leaves this computer", viewers/local-only.js): the prefix's and the tail's
 * senses and the waking moment's. A part that does not say counts as carrying both.
 */
function planCarries(stable, tail, moment) {
    return [...new Set([...((stable && stable.carries) || ['hear', 'see']), ...((tail && tail.carries) || ['hear', 'see']),
        ...((moment && MOMENT_SENSES[moment.source]) || [])])];
}
function clip(str, n) { return (str || '').toString().replace(/\s+/g, ' ').trim().slice(0, n); }
const LOG_REASON_MAX = 300;   // database.addAiViewerLog keeps this much of a reason
/**
 * A director pass's receipt: its reason, then the pass's novelty counts and interval factor (plan card 68), so an
 * operator can watch the backoff in the activity feed and the admin log before turning ai_viewers_novelty_backoff
 * on. The reason is shortened so a long director note never cuts the counts off.
 */
function passReason(base, pass) {
    if (!pass) return base;
    const wait = pass.on ? `director waits ${pass.factor}x` : `backoff off, would wait ${pass.would}x`;
    const counts = `novelty: ${pass.dropped} of ${pass.checked} line(s) not new, ${wait}`;
    return `${clip(base, LOG_REASON_MAX - counts.length - 3)} · ${counts}`;
}
function norm(t) { return String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim(); }
/** The open bot-to-bot thread on this stream between exactly these two bots (the one waiting on `speaker` first), or null. */
function continuationOf(open, streamId, speaker, other) {
    const low = (x) => String(x || '').toLowerCase();
    const pair = [low(speaker), low(other)].sort().join('\n');
    const same = (open || []).filter((t) => {
        if (!t || streamId == null || String(t.stream_id) !== String(streamId) || (t.kind && t.kind !== 'bot_bot')) return false;
        let who = t.participants_json != null ? t.participants_json : t.participants;
        if (typeof who === 'string') { try { who = JSON.parse(who); } catch { return false; } }
        return Array.isArray(who) && who.length === 2 && who.map(low).sort().join('\n') === pair;
    });
    return same.find((t) => low(t.awaiting) === low(speaker)) || same[0] || null;
}

/** Highlight moments are ambient: never addressed, never a reply/streamer-only exception. */
function isAmbientIntent(intent) {
    return !!intent && (intent.ambient === true || intent.kind === 'highlight');
}
/** Only a real streamer/mention/reply hard intent counts as addressed or as a quiet-hours reply. */
function isGenuineReplyIntent(intent) {
    return !!intent && !intent.soft && !isAmbientIntent(intent)
        && ['streamer', 'mention', 'reply', 'viewer'].includes(intent.kind);
}

const intentPriority = (intent) => intent.soft ? 0 : (isAmbientIntent(intent) ? 1 : 2);

/** Durable broadcast/stream identity compared after every await before a prompt or post. */
function streamIdentity(stream, fallbackUserId) {
    if (!stream || typeof stream !== 'object') return null;
    const id = stream.id != null ? String(stream.id) : '';
    const uid = stream.user_id != null ? String(stream.user_id) : (fallbackUserId != null ? String(fallbackUserId) : '');
    const broadcast = stream.broadcast_id != null ? String(stream.broadcast_id) : '';
    const started = stream.started_at != null ? String(stream.started_at) : '';
    return `${id}\u0000${uid}\u0000${broadcast}\u0000${started}`;
}

function streamIsLive(stream) {
    if (!stream || typeof stream !== 'object') return false;
    if (!(stream.is_live === true || Number(stream.is_live) === 1)) return false;
    if (stream.ended_at != null && stream.ended_at !== '') return false;
    for (const key of ['ended', 'is_ended', 'has_ended', 'offline', 'is_offline']) {
        const v = stream[key];
        if (v != null && !highlightGates.isOff(v)) return false;
    }
    if (typeof stream.state === 'string' && ['ended', 'offline', 'not_live', 'stopped'].includes(stream.state.toLowerCase())) return false;
    return true;
}

function streamIsLivePublic(stream, worker) {
    if (!streamIsLive(stream)) return false;
    const candidate = stream.user_id != null || !worker ? stream : { ...stream, user_id: worker.userId };
    return highlightGates.isEligibleLiveStream(candidate);
}

class AiViewersEngineV3 {
    constructor() {
        this.workers = new Map(); this.waiting = new Map(); this.version = 'v3';
        this.countSyncs = new Map();        // one ordered count write per stream: pause/stop can never be overtaken by an earlier nonzero write
        this.streamGenerations = new Map(); // current worker generation per stream: an old worker's count write is ignored
        this.channelControl = new Map();    // per channel: synchronous pause intent + generation of pending settings commands
        this.channelOps = new Map();        // one ordered settings-command queue per channel (persisted intent is compare-and-set by seq)
        this.configGenerations = new Map(); // newest applyConfig per channel owns the worker/roster commit
        this.startFences = new Map();       // bumped by stopForStream: a pending startup for that stream must not register
        this.highlights = createHighlightMomentSource();   // the auto-clip detector's kept scores, per stream (noteHighlight)
        this.visionDeadlineMs = VISION_DEADLINE_MS;        // how long one look may take (a test on a busy machine gives it longer)
        this.pendingLooks = new Set();                     // periodic looks still running (never awaited by the tick): a test waits for them
    }
    _withChannelLock(userId, fn) {
        const id = Number(userId);
        const prev = this.channelOps.get(id);
        const run = Promise.resolve(prev ? prev.catch(() => {}).then(fn) : fn());
        this.channelOps.set(id, run);
        run.finally(() => { if (this.channelOps.get(id) === run) this.channelOps.delete(id); }).catch(() => {});
        return run;
    }

    /**
     * A browser stream counts as live before its camera reaches us, and sometimes it never does (11-25: streams 3096
     * and 3097 sent no picture and no sound for minutes while twelve AI viewers chatted at an empty page). So a webrtc
     * stream with no producer yet waits for its first picture or sound (the SFU's producer-added), then starts; the wait
     * ends with the stream (stopForStream) or after 30 minutes. → true when it is waiting (the caller does not start).
     */
    _waitsForMedia(stream, sfu = null, openreLive = false, alive = null) {
        if (String((stream && stream.protocol) || '') !== 'webrtc') return false;
        // A WebRTC session OpenRestream holds (a robot's camera; Live #1114 made it a 'webrtc' row) never reaches this
        // SFU: its media is OpenRestream's, and a live session there has it (12-01: the owner's robot stream never got
        // AI viewers, they waited for a producer that could not come).
        if (openreLive) return false;
        if (!sfu) { try { sfu = require('../../streaming/webrtc-sfu'); } catch { return false; } }
        if (!sfu || typeof sfu.findProducerByKind !== 'function' || typeof sfu.on !== 'function') return false;
        if (alive && !alive()) return false;   // stopped/disabled while the stream row was being read: install no waiter
        const room = `stream-${stream.id}`;
        if (sfu.findProducerByKind(room, 'video') || sfu.findProducerByKind(room, 'audio')) return false;
        const prior = this.waiting.get(stream.id);
        if (prior) {
            let live = true;
            try { live = !prior.alive || !!prior.alive(); } catch { live = false; }
            if (live) return true;
            try { prior(); } catch { /* clean up a stale fence */ }   // a refresh never inherits a dead owner's waiter
        }
        let timer = null;
        const onProducer = (ev) => {
            if (!ev || ev.roomId !== room) return;
            cleanup();
            if (alive && !alive()) return;     // a stopped stream's late producer never starts a worker
            this.startForStream(stream).catch(() => {});
        };
        const cleanup = () => {
            sfu.removeListener('producer-added', onProducer);
            if (timer) clearTimeout(timer);
            if (this.waiting.get(stream.id) === cleanup) this.waiting.delete(stream.id);
        };
        cleanup.alive = alive || null;
        timer = setTimeout(cleanup, 30 * 60000);
        if (typeof timer.unref === 'function') timer.unref();
        sfu.on('producer-added', onProducer);
        this.waiting.set(stream.id, cleanup);
        console.log(`[AI-Viewers v3] stream ${stream.id}: waiting for its first picture or sound before starting`);
        return true;
    }

    hasWorker(streamId) { return this.workers.has(streamId); }
    /** The roster slots the owner has not muted, whether or not posting is paused (what an owner Preview plans with). */
    unmutedBots(w) {
        if (!w || !Array.isArray(w.bots)) return [];
        const muted = new Set(((w.settings && w.settings.runtime && w.settings.runtime.muted) || []).map((x) => String(x).toLowerCase()));
        return w.bots.filter((b) => !muted.has(String((b && b.username) || '').toLowerCase()));
    }
    /** The roster slots actually active in a worker: running, not paused, and not muted (the same rule the director uses). */
    activeBots(w) {
        if (!w || w.stopped || w.paused) return [];
        return this.unmutedBots(w);
    }
    /**
     * The auto-clip detector kept a live moment (server/ai/auto-clip-job.js): remember its salience for this stream so
     * the next director pass is woken by it. Only { at, salience } is kept; nothing about the moment's content.
     */
    noteHighlight(stream, rated, opts = {}) {
        try { return this.highlights.fromRated(stream, rated, opts); } catch { return null; }
    }
    /**
     * The one local moment that woke this pass, as the director's typed evidence ({ source, kind, salience }; never
     * text, names or ids), and what it consumes. A fresh highlight wins, then an addressed/question chat intent, then
     * the latest speech, a scene change, a sound and the owner's nudge. An owner Preview is a deliberate nudge itself.
     * highlight: false (quiet hours, or a budget mode that allows no ambient line) leaves the highlight unused.
     */
    _wakeMoment(w, { consumed = [], tail = null, sceneChanged = false, preview = false, highlight = true, now = Date.now() } = {}) {
        const s = w.settings || {};
        const hl = w.streamId != null ? this.highlights.snapshot(w.streamId) : null;
        // A highlight is rated on the site's speech and frames: it wakes the pass only while both senses may leave
        // (tail.senses, read on the channel's config as the tail was built); else the moment waits, unused.
        const sensesOk = !!(tail && tail.senses && tail.senses.hear && tail.senses.see);
        if (highlight && hl && sensesOk && now - hl.at <= HIGHLIGHT_FRESH_MS && hl.at > (w.lastHighlightAt || 0)) {
            return { moment: { source: 'highlight', kind: 'salient', salience: hl.salience }, mark: { lastHighlightAt: hl.at } };
        }
        // The live highlight bridge's ambient intent (onHighlightMoment, admitted after the clip was cut and its gates)
        // is the same moment by the same rules: both senses, fresh since Live learned of it, used up with the intent.
        const hi = highlight && sensesOk ? consumed.find((i) => i && i.kind === 'highlight' && typeof i.salience === 'number'
            && Number.isFinite(i.salience) && Number.isFinite(i.at) && now - i.at <= HIGHLIGHT_FRESH_MS) : null;
        if (hi) return { moment: { source: 'highlight', kind: 'salient', salience: hi.salience }, mark: {} };
        const said = (i) => String((i && (i.line || i.text)) || '');
        if (consumed.some((i) => i && !i.soft && (i.kind === 'mention' || (i.kind === 'streamer' && Array.isArray(i.bots) && i.bots.length)))) {
            return { moment: { source: 'chat', kind: 'mention', salience: null }, mark: {} };
        }
        if (consumed.some((i) => i && /[?？]/u.test(said(i)))) return { moment: { source: 'chat', kind: 'question', salience: null }, mark: {} };
        const heard = tail && tail.data && Array.isArray(tail.data.transcript_last_minute) ? tail.data.transcript_last_minute : [];
        const last = heard[heard.length - 1];
        if (last && Number(last.age_sec) <= SPEECH_FRESH_SEC) {
            const text = String(last.text || '').trim();
            if (/[?？]$/u.test(text)) return { moment: { source: 'speech', kind: 'question', salience: null }, mark: {} };
            if (/[!！]$/u.test(text)) return { moment: { source: 'speech', kind: 'exclamation', salience: null }, mark: {} };
        }
        if (sceneChanged) return { moment: { source: 'vision', kind: 'scene_change', salience: null }, mark: {} };
        const sound = s.react_to_sounds && tail && tail.delta ? tail.delta.latestSound : null;
        if (sound && sound.at != null && sound.at !== w.lastSoundAt) return { moment: { source: 'audio', kind: 'sound', salience: null }, mark: { lastSoundAt: sound.at } };
        if (this._nudgeFresh(w, now) || preview) return { moment: { source: 'manual', kind: 'nudge', salience: null }, mark: {} };
        return { moment: null, mark: {} };
    }
    /** Topics the room has already worn out (novelty's topic fatigue over the bots' own posted lines). */
    _bannedTopics(w) {
        try {
            const n = w && w.scheduler && w.scheduler.novelty;
            return n && typeof n.bannedTopics === 'function' ? [...n.bannedTopics()] : [];
        } catch { return []; }
    }
    /** Active roster slots in this live stream's running AI viewer worker (Task CO: counted as `ai`). */
    activeViewerCount(streamId) {
        return this.activeBots(this.workers.get(Number(streamId))).length;
    }
    /**
     * Queue one count write per stream; the count is read when its turn runs, so a pause/stop always wins. A write
     * bound to an older worker generation is dropped instead of overwriting the current worker's count/peak.
     */
    _queueAiCount(streamId, resolveCount, generation) {
        const sid = Number(streamId);
        const gen = generation == null ? null : Number(generation);
        const prev = this.countSyncs.get(sid) || Promise.resolve();
        const run = prev.catch(() => {}).then(async () => {
            if (gen != null && this.streamGenerations.get(sid) !== gen) return;
            let count = 0;
            try { count = Math.max(0, Math.floor(Number(resolveCount()) || 0)); } catch { count = 0; }
            await db.updateAiViewerCount(sid, count).catch(() => {});
        });
        this.countSyncs.set(sid, run);
        run.finally(() => { if (this.countSyncs.get(sid) === run) this.countSyncs.delete(sid); }).catch(() => {});
        return run;
    }
    /** Keep the saved live AI count and its human-separate peak in step with the one active rule. */
    _syncAiViewerCount(w) {
        if (!w) return Promise.resolve();
        return this._queueAiCount(w.streamId, () => this.activeBots(w).length, w.generation);
    }
    _control(userId) {
        const id = Number(userId);
        let c = this.channelControl.get(id);
        if (!c) { c = { paused: null, seq: 0, pending: 0 }; this.channelControl.set(id, c); }
        return c;
    }
    /** The owner's authoritative command intent, else the fresh persisted runtime state. */
    _pausedNow(userId, settings) {
        const c = this.channelControl.get(Number(userId));
        if (c && c.paused === true) return true;
        if (c && c.paused === false) return false;
        return !!(settings && settings.runtime && settings.runtime.paused);
    }
    workerForUser(userId) { for (const w of this.workers.values()) if (w.userId === userId) return w; return null; }

    /** Low novelty backoff (plan card 68): off unless the site setting ai_viewers_novelty_backoff is on. */
    async _noveltyBackoffOn() {
        try { const v = await db.getSetting('ai_viewers_novelty_backoff'); return v === true || v === 'true' || v === 1 || v === '1'; } catch { return false; }
    }
    async _killSwitch() { const v = await db.getSetting('ai_viewers_enabled'); return v === false || v === 'false' || v === 0 || v === '0'; }
    /** The global Kill switch, failing closed if its setting cannot be read. */
    async _killActive() { try { return await this._killSwitch(); } catch { return true; } }
    /** The worker's own scene-change producer (its baseline leaves with the worker). */
    _sceneSource(w) { return w.scenes || (w.scenes = createSceneMomentSource()); }
    /** Whether this exact worker still owns its stream slot. */
    _isCurrent(w) { return !!w && !w.stopped && this.workers.get(w.streamId) === w; }
    /** Stop only the worker we still own (a delayed old result never stops a replacement). */
    async _stopOwn(w, opts = {}) {
        if (!this._isCurrent(w)) return;
        await this.stopForStream(w.streamId, { ...opts, expected: w });
    }
    /** Recheck ownership and Kill after an await; stop our own worker without folding if globally killed. */
    async _stillOwned(w) {
        if (!this._isCurrent(w)) return false;
        const killed = await this._killActive();
        if (!this._isCurrent(w)) return false;
        if (killed) { await this._stopOwn(w, { fold: false }); return false; }
        return true;
    }
    /** Pause intent for a worker: the synchronous channel command intent, else the persisted runtime. */
    async _pausedFor(w) {
        if (!w) return true;
        const ctrl = this.channelControl.get(Number(w.userId));
        if (ctrl && ctrl.paused === true) return true;
        if (ctrl && ctrl.paused === false) return false;
        try {
            const current = await settingsMod.getSettings(w.userId);
            if (current) return this._pausedNow(w.userId, current);
        } catch { /* settings unreadable: fall through to the cached state */ }
        return !!(w.paused || (w.settings && w.settings.runtime && w.settings.runtime.paused));
    }
    /** The in-process Stop/Pause fence, including a command still waiting to persist. */
    _maySendFor(w) {
        if (!this._isCurrent(w)) return false;
        const paused = this.channelControl.get(Number(w.userId))?.paused;
        return paused !== true && (!w.paused || paused === false);
    }
    /** A stop/Kill/Pause fence for one worker, rechecked after awaits before any AI request or write. */
    _aiGuard(w) {
        return async () => {
            if (!this._isCurrent(w)) return false;
            // Read Pause before the final Kill check: a Kill turned on while the persisted Pause is being read must
            // still block, and a synchronous Pause landed during the Kill read wins after it returns.
            if (await this._pausedFor(w)) return false;
            if (await this._killActive()) return false;
            return this._maySendFor(w);
        };
    }
    _quietNow(settings) {
        if (!settings || typeof settings !== 'object') return true;
        try { return !!settingsMod.isQuietNow(settings); } catch { return true; }
    }
    /** Budget status read that fails closed on a throw, a tally failure or a malformed answer. */
    async _budgetStatusSafe(userId) {
        try {
            const st = await budget.status(userId);
            if (!st || typeof st !== 'object' || Array.isArray(st)) return null;
            if (typeof st.mode !== 'string' || typeof st.active !== 'boolean') return null;
            return st;
        } catch { return null; }
    }
    /** Strict AI-derivation consent: a failed channel read fails closed, never "on by default". */
    async _consentOk(userId) {
        try { return await highlightGates.isDerivationEnabledStrict(userId) === true; } catch { return false; }
    }
    /** Channel AI viewers config + per-slot permission, fresh from the database (fail closed). */
    async _permissionOk(w, stream) {
        let cfg = null;
        try { cfg = await db.getChannelAiConfig(w.userId); } catch { return false; }
        if (!highlightGates.configEnabled(cfg)) return false;
        return highlightGates.slotEnabled(cfg, stream || w.stream || {});
    }
    /**
     * Guard passed into the shared stream-memory pipeline: rechecks worker ownership, current
     * broadcast identity, live/public state, pause/kill, consent, config/slot permission and an
     * active budget (tally errors fail closed) at the actual capture/analysis handoff: normal/economy
     * for a periodic look; an addressed one (options.addressed) in any mode but silent, as _lookGuard.
     */
    _visionGuard(w, baseline, options = {}) {
        const opts = options && typeof options === 'object' ? options : {};
        const budgetOk = (st) => opts.addressed === true
            ? !!st && st.mode !== 'silent' && highlightGates.budgetAllows({ ...st, mode: 'normal' })
            : highlightGates.budgetAllows(st);
        const allowFfmpeg = typeof opts.allowFfmpeg === 'boolean'
            ? opts.allowFfmpeg
            : !(w && w.settings && w.settings.vision_policy === 'thumbnail');
        const visionSettingsOk = (freshSettings) => {
            if (!freshSettings || typeof freshSettings !== 'object') return false;
            if (this._pausedNow(w.userId, freshSettings)) return false;
            // Recheck the current Vision mode at the dispatch handoff too: an off switch or a switch
            // to thumbnail-only capture must stop an in-flight refresh from capturing/calling the model.
            if (freshSettings.vision_policy === 'off') return false;
            if (allowFfmpeg && freshSettings.vision_policy === 'thumbnail') return false;
            return true;
        };
        return async () => {
            try {
                const snapshot = async () => {
                    if (!this._isCurrent(w)) return null;
                    const base = baseline || streamIdentity(w.stream, w.userId);
                    let check = await this._checkTick(w, base);
                    if (!check.ok || !this._isCurrent(w)) return null;
                    let freshSettings = null;
                    try { freshSettings = await settingsMod.getSettings(w.userId); } catch { return null; }
                    if (!this._isCurrent(w) || !visionSettingsOk(freshSettings)) return null;
                    const st = await this._budgetStatusSafe(w.userId);
                    if (!this._isCurrent(w) || !st || !budgetOk(st)) return null;
                    // Recheck broadcast, consent/permission, Vision and budget after those awaits so every
                    // gate holds at the actual capture/analysis handoff.
                    check = await this._checkTick(w, base);
                    if (!check.ok || !this._isCurrent(w)) return null;
                    try { freshSettings = await settingsMod.getSettings(w.userId); } catch { return null; }
                    if (!this._isCurrent(w) || !visionSettingsOk(freshSettings)) return null;
                    const finalBudget = await this._budgetStatusSafe(w.userId);
                    if (!this._isCurrent(w) || !finalBudget || !budgetOk(finalBudget)) return null;
                    // Final confirmation after the budget read too (a revocation while it was in flight
                    // must still fail closed at the handoff).
                    check = await this._checkTick(w, base);
                    if (!check.ok || !this._isCurrent(w)) return null;
                    try { freshSettings = await settingsMod.getSettings(w.userId); } catch { return null; }
                    if (!this._isCurrent(w) || !visionSettingsOk(freshSettings)) return null;
                    return JSON.stringify([
                        streamIdentity(check.fresh, w.userId),
                        String(freshSettings.vision_policy || ''),
                        this._pausedNow(w.userId, freshSettings) === true,
                        String(finalBudget.mode || ''),
                        finalBudget.active === true,
                        String(finalBudget.reason || ''),
                    ]);
                };
                // Confirm the complete gate twice so a revocation during any read (broadcast, consent,
                // Vision policy, pause/kill or budget) fails closed before the capture/AI handoff.
                let prev = null;
                for (let attempt = 0; attempt < 2; attempt++) {
                    const sig = await snapshot();
                    if (sig == null) return false;
                    if (prev != null && sig === prev) return this._isCurrent(w);
                    prev = sig;
                }
                return false;
            } catch { return false; }
        };
    }
    _dropAmbient(w) {
        if (!w || !Array.isArray(w.intents)) return;
        this._removeIntents(w, w.intents.filter(isAmbientIntent));
    }
    _clearTickWork(w) {
        if (!w) return;
        w.intents = [];
        w.intentReservation = null;
        if (w.scheduler && typeof w.scheduler.clear === 'function') { try { w.scheduler.clear(); } catch { /* */ } }
    }
    _resetBroadcastState(w, fresh) {
        if (!w) return;
        if (fresh) w.stream = fresh;
        w.lastChatId = 0;
        w.lastVolatileHash = null;
        w.lastDispatchedObservation = null;
        w.handledChatIds = null;
        w.stable = null;
        w.lastSeenMemoryId = null;
        w.lastHighlightAt = null;
        try {
            if (typeof chatReads.invalidate === 'function') chatReads.invalidate(`ch:${w.userId}:`);
        } catch { /* cache warmup is optional */ }
    }
    /**
     * Recheck the worker's current broadcast identity, live/public stream, pause/kill state,
     * derivation consent and AI viewers config/slot permission. Every awaited check is fail-closed.
     */
    async _checkTick(w, baseline) {
        if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
        let allowed;
        try { allowed = await this._aiGuard(w)(); } catch { allowed = false; }
        if (!allowed) return { ok: false, kind: 'guard' };
        if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
        let fresh = null;
        try { fresh = await db.getStreamById(w.streamId); } catch { fresh = null; }
        if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
        if (!fresh) return { ok: false, kind: 'stream_read' };
        // Current publication proof (CURRENT_ANNOUNCE + media/openre publication), not just a live-looking row.
        try {
            const proof = await db.getCurrentPublishedBroadcast(w.streamId);
            if (!proof) return { ok: false, kind: 'stream_not_public', fresh };
            fresh = { ...fresh, ...proof };
        } catch { return { ok: false, kind: 'stream_not_public', fresh }; }
        if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
        if (String(fresh.user_id) !== String(w.userId)) return { ok: false, kind: 'broadcast_changed', fresh };
        const freshId = streamIdentity(fresh, w.userId);
        if (fresh.id != null && String(fresh.id) !== String(w.streamId)) return { ok: false, kind: 'broadcast_changed', fresh };
        if (!streamIsLivePublic(fresh, w)) return { ok: false, kind: 'stream_not_public', fresh };
        if (baseline && freshId !== baseline) return { ok: false, kind: 'broadcast_changed', fresh };
        if (!freshId) return { ok: false, kind: 'stream_read' };
        if (!await this._consentOk(w.userId)) return { ok: false, kind: 'consent' };
        if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
        if (!await this._permissionOk(w, fresh)) return { ok: false, kind: 'permission' };
        if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
        return { ok: true, fresh };
    }
    /** Fresh budget/quiet/mode check just before dispatch; an ambient highlight needs active normal/economy, quiet off. */
    async _dispatchCheck(w, baseline, presented) {
        let base = await this._checkTick(w, baseline);
        if (!base.ok) return base;
        if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
        const st = await this._budgetStatusSafe(w.userId);
        if (!st) return { ok: false, kind: 'budget', fresh: base.fresh };
        if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
        if (!st.active || st.mode === 'silent') return { ok: false, kind: 'budget', reason: st.reason || st.mode, fresh: base.fresh };
        base = await this._checkTick(w, baseline);
        if (!base.ok) return base;
        if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
        const s = w.settings || {};
        const quiet = this._quietNow(s);
        const listed = Array.isArray(w.intents) ? w.intents : [];
        const shown = Array.isArray(presented) ? presented : [];
        const ambientInTick = shown.some(isAmbientIntent);
        const ambientWaiting = listed.some(isAmbientIntent);
        const replyHard = listed.some(isGenuineReplyIntent) || shown.some(isGenuineReplyIntent);
        if (quiet) {
            if (ambientInTick || !(s.quiet_allow_replies && replyHard)) {
                return { ok: false, kind: 'budget', reason: 'quiet hours', fresh: base.fresh };
            }
        }
        if (st.mode !== 'normal' && st.mode !== 'economy') {
            if (ambientInTick) return { ok: false, kind: 'budget', reason: st.reason || st.mode, fresh: base.fresh };
            if (st.mode === 'replies_only') {
                if (quiet && ambientWaiting) return { ok: false, kind: 'budget', reason: 'quiet hours', fresh: base.fresh };
            } else if (st.mode === 'streamer_only') {
                const hasStreamer = listed.some(i => !i.soft && i.kind === 'streamer') || shown.some(i => !i.soft && i.kind === 'streamer');
                if (!hasStreamer) return { ok: false, kind: 'budget', reason: 'budget: streamer replies only', fresh: base.fresh };
            } else {
                return { ok: false, kind: 'budget', reason: st.reason || String(st.mode), fresh: base.fresh };
            }
        } else if (ambientInTick && !highlightGates.budgetAllows(st)) {
            return { ok: false, kind: 'budget', reason: st.reason || 'budget', fresh: base.fresh };
        }
        if (quiet && ambientInTick) return { ok: false, kind: 'budget', reason: 'quiet hours', fresh: base.fresh };
        return { ok: true, fresh: base.fresh, st };
    }
    async _handleTickAbort(w, res) {
        if (!res || res.ok || !w) return;
        if (res.kind === 'stopped') return;
        if (res.kind === 'guard') {
            // Paused: the queued intents are dropped (as the paused branch of _tick does), so after a resume no bot
            // answers a line said before the pause, also when the pause falls inside an AI refusal wait.
            // The same reading of Pause as _aiGuard: the worker's own flag (unless a resume is pending), else the
            // channel's command or persisted runtime.
            const ctrl = this.channelControl.get(Number(w.userId));
            let paused = !!(w.paused && !(ctrl && ctrl.paused === false));
            if (!paused) { try { paused = await this._pausedFor(w); } catch { paused = true; } }
            if (paused && this._isCurrent(w)) { this._clearTickWork(w); await this._logSkip(w, 'paused'); return; }
            this._dropAmbient(w);
            return;
        }
        if (res.kind === 'broadcast_changed') {
            const idChanged = res.fresh && res.fresh.id != null && String(res.fresh.id) !== String(w.streamId);
            const userChanged = res.fresh && res.fresh.user_id != null && w.userId != null && String(res.fresh.user_id) !== String(w.userId);
            this._resetBroadcastState(w, res.fresh);
            this._clearTickWork(w);
            await this._logSkip(w, 'broadcast changed');
            if (idChanged || userChanged) await this._stopOwn(w, { fold: false });
            return;
        }
        if (res.kind === 'stream_not_public') {
            if (!streamIsLive(res.fresh)) { await this._stopOwn(w); return; }
            this._clearTickWork(w);
            await this._logSkip(w, 'stream not public');
            return;
        }
        if (res.kind === 'consent' || res.kind === 'permission') {
            this._clearTickWork(w);
            await this._logSkip(w, res.kind === 'consent' ? 'AI derivation disabled or unreadable' : 'AI viewers permission disabled');
            return;
        }
        this._dropAmbient(w);
        await this._logSkip(w, 'stream unreadable');
    }
    async _handleDispatchAbort(w, res, consumed) {
        if (!res || res.ok || !w) return;
        if (res.kind !== 'budget') { await this._handleTickAbort(w, res); return; }
        // The in-flight snapshot already reserves its queue slots. Keep only unsent critical
        // work; don't reinsert stale work or alter newer arrivals.
        const consumedList = Array.isArray(consumed) ? consumed : null;
        if (consumedList) this._removeIntents(w, consumedList.filter(i => i.soft || isAmbientIntent(i)));
        else this._dropAmbient(w);
        if (res.fresh && streamIdentity(w.stream, w.userId) !== streamIdentity(res.fresh, w.userId)) {
            this._resetBroadcastState(w, res.fresh);
            this._clearTickWork(w);
            await this._logSkip(w, 'broadcast changed');
            return;
        }
        await this._logSkip(w, res.reason || 'budget check failed');
    }
    _removeIntents(w, items) {
        if (!w || !Array.isArray(w.intents) || !Array.isArray(items) || !items.length) return;
        const remove = new Set(items);
        w.intents = w.intents.filter(i => !remove.has(i));
        this._releaseIntents(w, remove);
    }
    _reserveIntents(w, items) {
        const claims = w.intentReservation || new Set();
        const owned = new Set(items.filter(i => w.intents.includes(i) && !claims.has(i)));
        for (const i of owned) claims.add(i);
        if (claims.size) w.intentReservation = claims;
        return owned;
    }
    _releaseIntents(w, owned) {
        if (!w.intentReservation) return;
        for (const i of owned) w.intentReservation.delete(i);
        if (!w.intentReservation.size) w.intentReservation = null;
    }
    _rememberHandledChat(w, id) {
        if (id == null || id === '') return;
        const known = w.handledChatIds || (w.handledChatIds = new Set());
        known.add(String(id));
        if (known.size > 64) known.delete(known.values().next().value);
    }
    _deferPresented(w, items) {
        this._removeIntents(w, items.filter(i => i.soft));
    }

    // ── Lifecycle ─────────────────────────────────────────────
    _rosterSig(bots) {
        return JSON.stringify((bots || []).map(b => [b.id, b.username, b.display_name, b.is_active, b.source, b.avatar_color, b.persona_json, b.brain_json, b.updated_at]));
    }
    /**
     * One consistent startup snapshot of the owner's settings and roster. Reads settings/roster twice and only accepts
     * the pair when both consecutive reads agree (bounded retries); any unreadable settings/config declines to start.
     * A pause, disable or roster edit during startup therefore cannot leave stale settings or old bots attached.
     */
    async _startSnapshot(userId, full) {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const cfg = await db.getChannelAiConfig(userId);
                if (!cfg || !cfg.enabled) return null;
                const settings = await settingsMod.getSettings(userId);
                if (!settings) return null;
                if (await this._killSwitch()) return null;
                if (full.unlisted || (full.managed_stream_id && settings.slots && settings.slots[String(full.managed_stream_id)] === false)) return null;
                const bots = await roster.ensureRoster(userId, settings.roster_size);
                if (!bots || !bots.length) return null;
                const cfgAfter = await db.getChannelAiConfig(userId);
                if (!cfgAfter || !cfgAfter.enabled) return null;
                const settingsAfter = await settingsMod.getSettings(userId);
                if (!settingsAfter) return null;
                if (await this._killSwitch()) return null;
                if (full.unlisted || (full.managed_stream_id && settingsAfter.slots && settingsAfter.slots[String(full.managed_stream_id)] === false)) return null;
                const botsAfter = await roster.ensureRoster(userId, settingsAfter.roster_size);
                if (!botsAfter || !botsAfter.length) return null;
                const cfgSame = String(cfg.enabled) === String(cfgAfter.enabled) &&
                    String(cfg.settings_json || '') === String(cfgAfter.settings_json || '') &&
                    String(cfg.updated_at || '') === String(cfgAfter.updated_at || '') &&
                    String(cfg.use_shared_key) === String(cfgAfter.use_shared_key) &&
                    String(cfg.byo_in_ai) === String(cfgAfter.byo_in_ai);
                const settingsSame = JSON.stringify(settings) === JSON.stringify(settingsAfter);
                const botsSame = this._rosterSig(bots) === this._rosterSig(botsAfter);
                if (cfgSame && settingsSame && botsSame) return { cfg: cfgAfter, settings: settingsAfter, bots: botsAfter };
            } catch { return null; }
        }
        return null;
    }
    async startForStream(stream) {
        try {
            if (!stream || !stream.id || !stream.user_id) return;
            if (this.workers.has(stream.id)) return;
            // A refresh (enable/disable/roster) that completes while this startup awaits its snapshots owns the channel:
            // the older startup must not register a worker from its stale enabled config after the refresh finished.
            const uid = Number(stream.user_id);
            const sid = Number(stream.id);
            const configGeneration = this.configGenerations.get(uid) || 0;
            const configCurrent = () => (this.configGenerations.get(uid) || 0) === configGeneration;
            const startFence = this.startFences.get(sid) || 0;
            const startCurrent = () => (this.startFences.get(sid) || 0) === startFence;
            if (await this._killSwitch()) return;
            // Require a current live row before waiting or registering: an ended/missing stream must never get a
            // producer waiter or a worker from a stale stream object. A stop during this lookup invalidates the fence.
            let full = null;
            try { full = await db.getStreamById(stream.id); } catch { return; }
            if (!full || !(full.is_live === true || Number(full.is_live) === 1) || full.ended_at) return;
            if (!configCurrent() || !startCurrent()) return;
            let openreLive = false;
            if (String(full.protocol || '') === 'webrtc') {
                try { openreLive = await require('../../openre/mirror').hasLiveSession(full.id); } catch { openreLive = false; }
            }
            if (!configCurrent() || !startCurrent()) return;
            if (this._waitsForMedia(full, null, openreLive, () => configCurrent() && startCurrent())) return;
            const lastChatId = await chatReads.channelMaxIdPeek(stream.user_id);   // Chat's cursor, so the first tick does not replay old lines
            for (let attempt = 0; attempt < 3; attempt++) {
                if (this.workers.has(stream.id)) return;
                if (!configCurrent() || !startCurrent()) return;
                const snap = await this._startSnapshot(stream.user_id, full);
                if (!snap || !configCurrent() || !startCurrent()) return;
                if (this.workers.has(stream.id)) return;
                // Fresh config, kill switch, then fresh settings and roster immediately before registration: a pause,
                // disable, disabled slot or roster drift during startup retries/declines instead of registering stale
                // viewers. There is no await between the final checks and workers.set, so a later pause finds the worker.
                let freshCfg;
                try { freshCfg = await db.getChannelAiConfig(stream.user_id); } catch { return; }
                if (!freshCfg || !freshCfg.enabled) return;
                if (await this._killSwitch()) return;
                let freshSettings;
                try { freshSettings = await settingsMod.getSettings(stream.user_id); } catch { return; }
                if (!freshSettings) return;
                if (this.workers.has(stream.id)) return;
                if (full.unlisted || (full.managed_stream_id && freshSettings.slots && freshSettings.slots[String(full.managed_stream_id)] === false)) return;
                let freshBots;
                try { freshBots = await roster.ensureRoster(stream.user_id, freshSettings.roster_size); } catch { return; }
                if (!freshBots || !freshBots.length) return;
                let confirmSettings;
                try { confirmSettings = await settingsMod.getSettings(stream.user_id); } catch { return; }
                if (!confirmSettings) return;
                if (this.workers.has(stream.id) || !configCurrent() || !startCurrent()) return;
                if (full.unlisted || (full.managed_stream_id && confirmSettings.slots && confirmSettings.slots[String(full.managed_stream_id)] === false)) return;
                if (Number(confirmSettings.roster_size) !== Number(freshSettings.roster_size)
                    || Number(confirmSettings.roster_size) !== Number(snap.settings.roster_size)
                    || this._rosterSig(freshBots) !== this._rosterSig(snap.bots)) continue;
                let confirmBots;
                try { confirmBots = await roster.ensureRoster(stream.user_id, confirmSettings.roster_size); } catch { return; }
                if (!confirmBots || !confirmBots.length) return;
                if (this.workers.has(stream.id) || !configCurrent() || !startCurrent()) return;
                if (this._rosterSig(confirmBots) !== this._rosterSig(freshBots)) continue;
                let liveNow;
                try { liveNow = await db.getStreamById(stream.id); } catch { return; }
                if (!liveNow || !(liveNow.is_live === true || Number(liveNow.is_live) === 1) || liveNow.ended_at) return;
                if (this.workers.has(stream.id) || !configCurrent() || !startCurrent()) return;
                if (await this._killActive()) return;
                if (this.workers.has(stream.id) || !configCurrent() || !startCurrent()) return;
                full = liveNow;
                const pausedNow = this._pausedNow(stream.user_id, confirmSettings);
                const { cfg } = snap;
                const bots = confirmBots;
                const settings = pausedNow && !(confirmSettings.runtime && confirmSettings.runtime.paused)
                    ? { ...confirmSettings, runtime: { ...(confirmSettings.runtime || {}), paused: true } }
                    : confirmSettings;
                const generation = (this.streamGenerations.get(Number(stream.id)) || 0) + 1;
                this.streamGenerations.set(Number(stream.id), generation);
                const worker = {
                    streamId: stream.id, userId: stream.user_id, stream: full, cfg, settings, bots, generation,
                    stable: null,                       // cached stable prefix {text,hash,at}
                    lastChatId,                         // Chat's cursor, so the first tick does not replay old lines
                    lastTickAt: 0, nextTickAt: 0, tickTimer: null, foldTimer: null, foldDisabled: false, ticking: false,
                    lastRealInputAt: 0, lastStreamerReplyAt: 0, lastSkipLogAt: 0, lastVolatileHash: null,
                    intents: [],                        // [{ kind:'streamer'|'mention'|'sound'|'scene', text, bots:[], at }]
                    botLines: new Map(),                // botId → recent lines (memory fold)
                    recentLines: [],                    // normalized last 30 bot lines (dedupe)
                    lastSeenMemoryId: null, lastPeriodicVisionAt: 0,
                    paused: pausedNow,
                    noveltyBackoff: false,              // site switch ai_viewers_novelty_backoff, read each pass
                    mode: 'normal',
                    stats: { ticks: 0, lines: 0, skips: 0, cost: 0 },
                    startedAt: Date.now(), stopped: false,
                    refusal: createRefusalBackoff(),    // wait after AI refuses a run (refusal.js)
                };
                worker.scheduler = new Scheduler(worker, {
                    post: (line) => this._post(worker, line),
                    dropped: async (line, why) => await poster.log(worker, { event: 'skip', bot_username: line.bot, text: line.text, reason: why }),
                });
                this.workers.set(stream.id, worker);
                if (pausedNow && worker.scheduler) worker.scheduler.clear();
                await this._syncAiViewerCount(worker);
                // A stop or global Kill during the initial count write invalidates this startup: never arm timers for a dead worker.
                if (!this._isCurrent(worker)) return;
                if (await this._killActive()) { await this._stopOwn(worker, { fold: false }); return; }
                if (!this._isCurrent(worker)) return;
                // The peek above may have answered Live's mirror while Chat's cache was cold; refresh the
                // cursor from Chat before the first tick (4 s away) so it cannot replay lines from earlier.
                chatReads.channelMaxId(stream.user_id).then((id) => { if (this._isCurrent(worker)) worker.lastChatId = Math.max(worker.lastChatId || 0, id); }).catch(() => {});
                await poster.log(worker, { event: 'info', reason: `engine v3 started — ${bots.length} viewer(s), ${settings.activity} activity, director every ${settings.director_interval_sec}s` });
                if (!this._isCurrent(worker)) return;
                if (await this._killActive()) { await this._stopOwn(worker, { fold: false }); return; }
                if (!this._isCurrent(worker)) return;
                console.log(`[AI-Viewers v3] started for stream ${stream.id} (user ${stream.user_id}, ${bots.length} bots)`);
                this._scheduleTick(worker, 4000);
                this._armFoldTimer(worker);
                return;
            }
        } catch (e) { console.warn('[AI-Viewers v3] start failed:', e.message); }
    }

    async stopForStream(streamId, { fold = true, expected = null } = {}) {
        const sid = Number(streamId);
        const w = this.workers.get(streamId);
        if (expected && w !== expected) return;   // a stale stop never invalidates a newer worker's stream
        // Ending a stream invalidates any startup still awaiting a snapshot/roster: its fence no longer matches, so it
        // cannot register a worker or write a nonzero count after the stop.
        this.startFences.set(sid, (this.startFences.get(sid) || 0) + 1);
        const waiting = this.waiting.get(streamId);
        if (waiting) waiting();
        if (!w) return;
        w.stopped = true;
        w.foldDisabled = !fold;
        if (w.tickTimer) { clearTimeout(w.tickTimer); w.tickTimer = null; }
        if (w.foldTimer) { clearInterval(w.foldTimer); w.foldTimer = null; }
        w.scheduler.stop();
        this.workers.delete(streamId);
        await this._queueAiCount(streamId, () => 0, w.generation);
        try { await db.closeAllAiViewerThreads(w.userId); } catch { /* */ }
        // A global Kill suppresses the provider-facing memory fold; no provider call may follow Kill.
        if (fold && !await this._killActive()) this._fold(w, { requireCurrent: false }).catch(() => {});
        await poster.log(w, { event: 'info', reason: `stopped — ${w.stats.lines} line(s), ${w.stats.ticks} pass(es), $${w.stats.cost.toFixed(4)}` });
        console.log(`[AI-Viewers v3] stopped for stream ${streamId}`);
    }
    stopForUser(userId) { for (const [sid, w] of this.workers) if (w.userId === userId) this.stopForStream(sid); }

    /** Hot-apply config: reload settings/roster on live workers; start/stop as needed. */
    async applyConfigForUser(userId) {
        const uid = Number(userId);
        const generation = (this.configGenerations.get(uid) || 0) + 1;
        this.configGenerations.set(uid, generation);
        const current = () => this.configGenerations.get(uid) === generation;
        const ctrlBefore = this.channelControl.get(uid);
        const seqBefore = ctrlBefore ? ctrlBefore.seq : 0;
        const pendingBefore = ctrlBefore ? ctrlBefore.pending : 0;
        const writtenBefore = ctrlBefore ? (ctrlBefore.written || 0) : 0;
        const writingBefore = ctrlBefore ? (ctrlBefore.writing || 0) : 0;
        const cfg = await db.getChannelAiConfig(userId);
        if (!current()) return;
        const settings = await settingsMod.getSettings(userId, cfg);
        if (!settings || !current()) return;
        // A refresh reading stale settings must not overwrite an owner pause/resume intent, a command in flight or
        // a completed settings write.
        const ctrl = this._control(uid);
        if (ctrl.pending === 0 && pendingBefore === 0 && ctrl.seq === seqBefore
            && (ctrl.written || 0) === writtenBefore && writingBefore === 0 && (ctrl.writing || 0) === 0) {
            ctrl.paused = !!(settings.runtime && settings.runtime.paused);
        }
        const live = await (async () => { try { return await db.getLiveStreamsByUserId(userId) || []; } catch { return []; } })();
        if (!current()) return;
        for (const [sid, w] of [...this.workers]) {
            if (w.userId !== uid) continue;
            if (this.configGenerations.get(uid) !== generation) return;
            const killed = await this._killSwitch();
            if (this.configGenerations.get(uid) !== generation) return;
            if (!cfg.enabled || killed || live.some((x) => x.unlisted && Number(x.id) === Number(sid)) || (w.stream.managed_stream_id && settings.slots && settings.slots[String(w.stream.managed_stream_id)] === false)) {
                if (this.workers.get(sid) !== w || w.stopped) continue;   // a stale refresh never stops a newer worker
                await this.stopForStream(sid, { expected: w, fold: !killed });
                continue;
            }
            if (this.configGenerations.get(uid) !== generation) return;
            let nextBots = w.bots;
            try { nextBots = await roster.ensureRoster(userId, settings.roster_size); } catch { /* keep current roster */ }
            // Fence at commit: a newer refresh owns the roster/count; a pause/resume or mute/unmute command completed
            // (or still in flight) while the roster was loading stays authoritative and is never overwritten by the
            // refresh's stale settings snapshot.
            if (this.configGenerations.get(uid) !== generation) return;
            if (w.stopped) continue;
            let commitBase = settings;
            const ctrlCommit = this._control(uid);
            const fenced = ctrlCommit.seq !== seqBefore || ctrlCommit.pending > 0 || pendingBefore > 0
                || (ctrlCommit.written || 0) !== writtenBefore || (ctrlCommit.writing || 0) > 0 || writingBefore > 0;
            let freshCommit = !fenced;
            if (fenced) {
                // Fence on the shared settings revision: a mute/unmute or owner save starts and completes its write
                // under the same revision that worker updates advance, so a snapshot read while a write is in flight
                // or after its commit is never applied. A failed read or repeated invalidation keeps the worker's
                // newer runtime instead of reviving a stale mute list or overwriting the writer's newer state.
                let latest = null;
                for (let attempt = 0; attempt < 4; attempt++) {
                    const writtenRead = this._control(uid).written || 0;
                    let read = null;
                    try { read = await settingsMod.getSettings(userId); } catch { read = null; }
                    if (this.configGenerations.get(uid) !== generation) return;
                    if (w.stopped) break;
                    if (read && this._settingsStable(uid, writtenRead)) { latest = read; break; }
                }
                if (this.configGenerations.get(uid) !== generation) return;
                if (w.stopped) continue;
                if (latest) {
                    // The fresh persisted settings already include every completed write and newer owner save.
                    commitBase = latest;
                    freshCommit = true;
                } else {
                    // No stable snapshot: keep the worker's newer runtime; the writer's own commit (or the next
                    // refresh) owns the worker and its revision.
                    const workerRuntime = w.settings && w.settings.runtime;
                    commitBase = workerRuntime ? { ...settings, runtime: workerRuntime } : settings;
                }
            }
            const pausedAtCommit = this._pausedNow(uid, commitBase);
            const commitSettings = pausedAtCommit && !(commitBase.runtime && commitBase.runtime.paused)
                ? { ...commitBase, runtime: { ...(commitBase.runtime || {}), paused: true } }
                : commitBase;
            w.cfg = cfg; w.settings = commitSettings; w.paused = pausedAtCommit; w.bots = nextBots;
            // A fresh snapshot's worker update joins the shared revision; a fallback keeps the writer's revision intact.
            if (freshCommit) this._noteWorkerUpdate(uid);
            await this._syncAiViewerCount(w);
            if (!current()) return;
            if (this.workers.get(sid) !== w || w.stopped) continue;   // a stop during the count write wins
            const killedNow = await this._killActive();
            if (!current()) return;   // a newer refresh owns the worker; an old result never stops it
            if (this.workers.get(sid) !== w || w.stopped) continue;
            if (killedNow) { await this._stopOwn(w, { fold: false }); continue; }
            w.stable = null;  // prefix inputs may have changed
            this._armFoldTimer(w);
            await poster.log(w, { event: 'info', reason: 'settings applied' });
            if (!current()) return;
        }
        const killedAfter = await this._killSwitch();
        if (!current()) return;
        if (cfg.enabled && !killedAfter) for (const s of live) if (!this.workers.has(s.id)) this.startForStream(s).catch(() => {});
    }
    reloadForUser(userId) { return this.applyConfigForUser(userId); }
    /** Start a settings write: advance the revision before storage changes and mark the write in flight. */
    beginSettingsWrite(userId) {
        const c = this._control(Number(userId));
        c.written = (c.written || 0) + 1;
        c.writing = (c.writing || 0) + 1;
        return c.written;
    }
    /** Finish a settings write: another bump invalidates every read that overlapped the commit. */
    endSettingsWrite(userId) {
        const c = this._control(Number(userId));
        if (c.writing > 0) c.writing--;
        c.written = (c.written || 0) + 1;
        if ((c.writing || 0) === 0 && Array.isArray(c.writeWaiters) && c.writeWaiters.length) {
            for (const resolve of c.writeWaiters.splice(0)) resolve();
        }
        return c.written;
    }
    /** Resolves once no settings write is in flight (including a write that fails and ends in finally). */
    _whenWritesSettle(userId) {
        const c = this._control(Number(userId));
        if ((c.writing || 0) === 0) return Promise.resolve();
        return new Promise((resolve) => { (c.writeWaiters || (c.writeWaiters = [])).push(resolve); });
    }
    /** A settings write completed outside the command queue: bump the shared revision. */
    noteSettingsWrite(userId) {
        const c = this._control(Number(userId));
        c.written = (c.written || 0) + 1;
    }
    /** A worker settings update joins the same revision so delayed command/refresh snapshots fence on it. */
    _noteWorkerUpdate(userId) {
        const c = this._control(Number(userId));
        c.written = (c.written || 0) + 1;
        return c.written;
    }
    /** Nothing changed the settings revision and no write is in flight. */
    _settingsStable(userId, rev) {
        const c = this._control(Number(userId));
        return (c.written || 0) === rev && (c.writing || 0) === 0;
    }

    // ── Chat events (native, relayed, anon — everything public) ─
    onRealChatMessage(streamId, ev) { return this.onChatEvent(streamId, ev); }
    onChatEvent(streamId, ev = {}) {
        const w = this.workers.get(streamId);
        if (!w || w.stopped) return;
        const uname = String(ev.username || '');
        if (ev.isBot || w.bots.some(b => b.username.toLowerCase() === uname.toLowerCase())) return;   // never react to our own lines
        if (ev.platform && !w.settings.reply_to_relay_chat) return;
        const isStreamer = !!ev.isStreamer || (ev.userId && ev.userId === w.userId);
        const text = String(ev.message || '');
        // Streamer/mod shortcut: "!ai pause" etc. also works from relayed chat for the streamer.
        if (/^!ai\b/i.test(text) && (isStreamer || ev.isMod)) {
            this.onModCommand(w.userId, streamId, text.split(/\s+/).slice(1), { by: uname }).catch(() => { /* */ });
            return;
        }
        w.lastRealInputAt = Date.now();
        const det = mention.detect(text, w.bots, { isStreamer });
        if (isStreamer && (det.addressedChat || det.bots.length)) {
            const intent = { kind: 'streamer', text: `The streamer (${uname}) said: "${clip(text, 220)}"${det.bots.length ? ` — addressed to ${det.bots.join(', ')}` : ' — addressed to chat'}. A reply is REQUIRED.`, bots: det.bots, line: text, at: Date.now(), msgId: ev.msgId || null };
            if (intent.msgId != null && (w.handledChatIds?.has(String(intent.msgId))
                || w.intents.some(i => i.kind === 'streamer' && i.msgId != null && String(i.msgId) === String(intent.msgId)))) return;
            if (this._pushIntent(w, intent)) this._fastPath(w, { line: text, bots: det.bots, replyTo: uname, msgId: ev.msgId || null, intent }).catch(() => {});
            return;
        }
        if (det.bots.length) {
            this._pushIntent(w, { kind: 'mention', text: `${uname} addressed ${det.bots.join(', ')}: "${clip(text, 200)}" — that viewer should be answered.`, bots: det.bots, at: Date.now(), replyTo: uname });
            this._scheduleTick(w, 2500);
            return;
        }
        if (isStreamer) { this._scheduleTick(w, Math.min(6000, w.settings.director_interval_sec * 1000)); return; }
        // Regular viewer message: the director decides; reply probability trims how often
        // we even suggest it, and a burst of new chat pulls the next pass closer.
        if (Math.random() < (w.settings.reply_probability == null ? 0.6 : w.settings.reply_probability)) {
            this._pushIntent(w, { kind: 'viewer', text: `${uname} said: "${clip(text, 200)}" — consider replying to them.`, bots: [], at: Date.now(), replyTo: uname, soft: true });
        }
        if (Date.now() - w.lastTickAt > 8000) this._scheduleTick(w, 6000);
    }
    /** Six slots total, including presented work. Critical replies precede waiting ambient work,
     * which precedes soft suggestions. Reserved work is never evicted mid-pass. */
    _pushIntent(w, intent) {
        if (!w || !Array.isArray(w.intents) || !intent || typeof intent !== 'object') return false;
        // Don't promise the final slot to a new background observation while foreground work
        // can arrive during the director call.
        if (isAmbientIntent(intent) && w.intents.length >= MAX_INTENTS - 1) {
            const evictableSoft = w.intents.filter(i => i.soft && !w.intentReservation?.has(i)).length;
            if (evictableSoft <= Number(w.intents.length >= MAX_INTENTS)) return false;
        }
        if (w.intents.length >= MAX_INTENTS) {
            const priority = intentPriority(intent);
            const available = w.intents.map((item, index) => ({ item, index, priority: intentPriority(item) }))
                .filter(it => !w.intentReservation?.has(it.item) && !isAmbientIntent(it.item));
            const victim = available.filter(it => it.priority < priority)
                .sort((a, b) => a.priority - b.priority || a.index - b.index)[0];
            if (!victim) return false;
            w.intents.splice(victim.index, 1);
        }
        w.intents.push(intent);
        w.intents.sort((a, b) => intentPriority(b) - intentPriority(a) || ((a.at || 0) - (b.at || 0)));
        return true;
    }

    /**
     * A highlight moment from the live auto-clip bridge (server/ai/viewers/highlights-live.js) wakes the
     * stream's running worker with an ambient hard intent and an early director pass (~1s). Only the salience
     * number is used — the intent text is generic and carries no chat/transcript/title/user content. Missing or
     * stopped workers, a paused worker/channel, the kill switch, quiet hours, non-normal/economy budget modes
     * or caps, failed consent/permission reads and stale/duplicate timestamps stay quiet: every gate is
     * rechecked after its await and again at dispatch in _tick.
     */
    async onHighlightMoment(streamId, moment) {
        try {
            const w = this.workers.get(streamId) || this.workers.get(Number(streamId)) || null;
            if (!this._isCurrent(w)) return false;
            if (!moment || typeof moment !== 'object') return false;
            if (moment.source !== 'highlight' || moment.kind !== 'salient') return false;
            if (moment.streamId == null || String(moment.streamId) !== String(w.streamId)) return false;
            const salience = moment.salience;
            const at = moment.at;
            if (typeof salience !== 'number' || !Number.isFinite(salience) || salience < 0 || salience > 1) return false;
            if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return false;
            if (w.lastHighlightAt != null && at <= w.lastHighlightAt) return false;
            // AI refused a run of this worker: no early pass and no intent for a moment that would only be answered
            // after the wait (refusal.js).
            if (this._refusal(w).remainingMs() > 0) return false;
            if (w.paused) return false;
            if (await this._pausedFor(w)) return false;
            if (!this._isCurrent(w)) return false;
            if (w.paused) return false;
            if (await this._killActive()) return false;
            if (!this._isCurrent(w)) return false;
            const ctrl = this.channelControl.get(Number(w.userId));
            if (ctrl && ctrl.paused === true) return false;
            if (this._quietNow(w.settings)) return false;
            const baseline = w.stream ? streamIdentity(w.stream, w.userId) : null;
            let check = await this._checkTick(w, baseline);
            if (!check.ok) return false;
            w.stream = check.fresh;
            const st = await this._budgetStatusSafe(w.userId);
            if (!st || !highlightGates.budgetAllows(st)) return false;
            if (this._quietNow(w.settings)) return false;
            if (!this._isCurrent(w)) return false;
            check = await this._checkTick(w, baseline || streamIdentity(w.stream, w.userId));
            if (!check.ok) return false;
            if (this._quietNow(w.settings)) return false;
            if (this._refusal(w).remainingMs() > 0) return false;   // refused while the gates above were read
            w.stream = check.fresh;
            const admitted = this._pushIntent(w, {
                kind: 'highlight',
                text: `A highlight-worthy moment was detected (salience ${salience.toFixed(3)}). React to the moment.`,
                // The director is told only the typed moment built from this ({ source, kind, salience }, _wakeMoment).
                salience,
                bots: [],
                at: Date.now(),
            });
            if (!admitted) return false;
            w.lastHighlightAt = at;
            try { this._scheduleTick(w, 1000); } catch { /* the admitted intent is still queued */ }
            return true;
        } catch { return false; }
    }

    // ── Mod commands: /ai … or !ai … ─────────────────────────
    async onModCommand(channelUserId, streamId, args = [], { by = null } = {}) {
        const [cmd, ...rest] = (args || []).map(a => String(a || '').trim()).filter(Boolean);
        const channelWorkers = () => [...this.workers.values()].filter((x) => Number(x.userId) === Number(channelUserId));
        const w = streamId != null ? (this.workers.get(Number(streamId)) || null) : this.workerForUser(channelUserId);
        const command = String(cmd || 'status').toLowerCase();
        const ctrl = this._control(channelUserId);
        const isPauseState = command === 'pause' || command === 'resume';
        const changesSettings = isPauseState || command === 'mute' || command === 'unmute';
        let controlSeq = null;
        if (changesSettings) {
            controlSeq = ++ctrl.seq;
            ctrl.pending++;
            if (isPauseState) ctrl.paused = command === 'pause';
        }
        // A pause must take effect synchronously, before even reading or writing settings: another live slot may
        // have a line queued in its scheduler right now. Flip every worker and clear its queue first.
        const pausedList = channelWorkers();
        const targetList = pausedList.length ? pausedList : (w ? [w] : []);
        if (command === 'pause') {
            for (const x of targetList) { x.paused = true; if (x.scheduler) x.scheduler.clear(); }
        }
        try {
            // Serialize settings-writing commands per channel: an older Resume can never overwrite a newer Pause's
            // persisted runtime, and each command's commit is fenced by its seq against a newer owner intent.
            return await this._withChannelLock(channelUserId, async () => {
                const settings = await settingsMod.getSettings(channelUserId);
                const runtime = { paused: !!(settings.runtime && settings.runtime.paused), muted: (settings.runtime && settings.runtime.muted) || [] };
                const save = async () => {
                    const ctrlNow = this._control(channelUserId);
                    this.beginSettingsWrite(channelUserId);
                    try {
                        await settingsMod.updateSettings(channelUserId, { runtime });
                    } finally {
                        this.endSettingsWrite(channelUserId);
                    }
                    const myRev = ctrlNow.written || 0;
                    const fresh = await settingsMod.getSettings(channelUserId);
                    const ownStateWins = isPauseState && ctrlNow.seq === controlSeq;
                    // Fence the post-commit snapshot and its worker update on the same revision as every settings
                    // write: a newer owner save or command whose write started/completed while this read was in
                    // flight owns the workers; applying this older view would reactivate muted bots. Reconcile
                    // once the overlapping writer settles, because a failed owner save never calls applyConfigForUser
                    // and this command's successful persisted mute must still reach the workers.
                    if (!this._settingsStable(channelUserId, myRev)) {
                        await this._whenWritesSettle(channelUserId);
                        await this.applyConfigForUser(channelUserId).catch(() => {});
                        return;
                    }
                    if (ownStateWins) ctrlNow.paused = !!runtime.paused;
                    const pausedValue = ownStateWins ? !!runtime.paused : this._pausedNow(channelUserId, fresh);
                    const freshSettings = pausedValue && !(fresh.runtime && fresh.runtime.paused)
                        ? { ...fresh, runtime: { ...(fresh.runtime || {}), paused: true } }
                        : fresh;
                    // The runtime settings are the channel's: apply them to every running worker synchronously before
                    // any count write await (a newer Pause during the first write cannot have a second slot re-unpaused
                    // by this stale loop). If a newer command took over meanwhile, its save owns the stale count writes.
                    const targets = channelWorkers();
                    for (const x of targets) {
                        x.settings = freshSettings; x.paused = pausedValue; x.stable = null;
                        if (pausedValue && x.scheduler) x.scheduler.clear();
                    }
                    const committedRev = this._noteWorkerUpdate(channelUserId);
                    for (const x of targets) {
                        if (controlSeq != null && this._control(channelUserId).seq !== controlSeq) break;
                        if (!this._settingsStable(channelUserId, committedRev)) break;
                        await this._syncAiViewerCount(x);
                    }
                };
                switch (command) {
                    case 'pause': {
                        runtime.paused = true;
                        await save();
                        if (w) await poster.log(w, { event: 'pause', reason: `paused by ${by || 'mod'}` });
                        return 'AI viewers paused.';
                    }
                    case 'resume': {
                        runtime.paused = false; await save();
                        if (w) await poster.log(w, { event: 'pause', reason: `resumed by ${by || 'mod'}` });
                        if (this._control(channelUserId).seq === controlSeq) for (const x of channelWorkers()) this._scheduleTick(x, 3000);
                        return 'AI viewers resumed.';
                    }
                    case 'mute': { const n = String(rest[0] || '').replace(/^@/, '').toLowerCase(); if (!n) return 'Usage: /ai mute <viewer>'; if (!runtime.muted.includes(n)) runtime.muted.push(n); await save(); return `Muted ${n}.`; }
                    case 'unmute': { const n = String(rest[0] || '').replace(/^@/, '').toLowerCase(); runtime.muted = runtime.muted.filter(x => x !== n); await save(); return `Unmuted ${n}.`; }
                    case 'nudge': {
                        if (!w) return 'AI viewers are not running right now.';
                        // The same nudge as the control panel's: the pass it schedules runs even when nothing else is new.
                        if (w.paused) return 'AI viewers are paused: resume them to nudge the director.';
                        this._nudgeWorker(w);
                        return 'Nudged the director.';
                    }
                    default: {
                        if (!w) return `AI viewers: ${runtime.paused ? 'paused' : 'not running for a live stream'}${runtime.muted.length ? `, muted: ${runtime.muted.join(', ')}` : ''}.`;
                        return `AI viewers: ${w.paused ? 'paused' : 'running'} · ${this.activeViewerCount(w.streamId)} viewers · mode ${w.mode} · ${w.stats.lines} lines this stream${runtime.muted.length ? ` · muted: ${runtime.muted.join(', ')}` : ''}. Commands: pause, resume, mute <name>, unmute <name>, nudge.`;
                    }
                }
            });
        } finally {
            if (controlSeq != null) {
                if (ctrl.pending > 0) ctrl.pending--;
                if (isPauseState && ctrl.seq === controlSeq) ctrl.paused = command === 'pause';
            }
        }
    }

    // ── Director loop ────────────────────────────────────────
    _armFoldTimer(w) {
        if (!this._isCurrent(w)) return;
        if (w.foldTimer) clearInterval(w.foldTimer);
        w.foldTimer = setInterval(() => { this._foldIfCurrent(w).catch(() => {}); }, Math.max(3, w.settings && w.settings.memory_fold_min || 3) * 60000);
    }
    async _foldIfCurrent(w) {
        if (!this._isCurrent(w)) {
            if (w && w.foldTimer) { clearInterval(w.foldTimer); w.foldTimer = null; }
            return;
        }
        if (await this._killActive()) {
            if (this._isCurrent(w)) await this._stopOwn(w, { fold: false });
            else if (w && w.foldTimer) { clearInterval(w.foldTimer); w.foldTimer = null; }
            return;
        }
        if (!this._isCurrent(w)) return;
        await this._fold(w);
    }
    _scheduleTick(w, delayMs) {
        if (!this._isCurrent(w)) return;
        const at = Date.now() + Math.max(250, delayMs);
        if (w.tickTimer && w.nextTickAt <= at) return;         // an earlier tick is already armed
        if (w.tickTimer) clearTimeout(w.tickTimer);
        w.nextTickAt = at;
        w.tickTimer = setTimeout(() => { w.tickTimer = null; this._tick(w).catch(e => console.warn('[AI-Viewers v3] tick error:', e.message)); }, at - Date.now());
    }
    _cadenceMs(w) {
        const s = w.settings;
        const active = (Date.now() - w.lastRealInputAt) < ACTIVE_WINDOW_MS;
        let ms = (active ? s.director_interval_sec : s.idle_interval_sec) * 1000;
        if (w.mode === 'economy') ms *= 1.5;
        if (w.mode === 'replies_only') ms *= 2;
        // Most of the recent passes' lines were not new: ask the director less often (1 when the switch is off).
        ms *= this._noveltyFactor(w);
        return Math.max(ms, this._refusal(w).remainingMs());
    }
    /** The low novelty backoff's factor (1 when the switch is off, or for a scheduler without the backoff). */
    _noveltyFactor(w) { return w.scheduler && typeof w.scheduler.intervalFactor === 'function' ? w.scheduler.intervalFactor() : 1; }
    /** A one-off timer that never keeps the process alive (the held closing fold). */
    _later(fn, ms) { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; }
    /** The worker's wait after a refused AI run (created on first use for workers built elsewhere). */
    _refusal(w) { return w.refusal || (w.refusal = createRefusalBackoff()); }
    /**
     * The admission fence for an AI request: no wait after a refused run, then `guard` (stop/Pause/Kill), then the
     * wait again (another run of this worker may have been refused while the guard's reads were in flight). Used as
     * the final check before the request leaves (ai-service rechecks it after the token); never after a run, so a
     * line AI already wrote is not thrown away.
     */
    _aiAdmit(w, guard) {
        return async () => this._refusal(w).remainingMs() === 0 && await guard() && this._refusal(w).remainingMs() === 0;
    }
    /**
     * Book one run's typed answer (ai-run.js viewerAttempt()) against the ticket it took when admitted. Recorded even
     * when the worker was paused or stopped meanwhile: AI's refusal holds after a resume. → the wait now in force.
     */
    _settleRun(w, ticket, attempt) {
        const b = this._refusal(w);
        if (!attempt) return b.remainingMs();
        if (attempt.kind === 'refused') return b.refused(ticket, attempt);
        if (attempt.kind === 'ok' || attempt.kind === 'quiet') b.succeeded(ticket);
        return b.remainingMs();   // skipped: nothing was sent, nothing learned
    }
    // null = the site's AI; else the streamer's own key in AI, or { none } (quiet) — never the site's AI by accident.
    async _providerFor(w) { return w.cfg.use_shared_key ? null : (await budget.byoProvider(w.cfg) || { none: true }); }
    /** Lines allowed for a final budget mode: at most 8 a pass (main's #1568); economy loses one line (never below 1). */
    _linesAllowed(s, mode) {
        const base = Math.max(1, Math.min(8, Number(s && s.lines_per_tick) || 1));
        if (mode === 'economy') return Math.min(2, Math.max(1, base - 1));
        return base;
    }
    /**
     * Assemble the volatile context using a fresh budget snapshot and confirm that the budget/mode
     * (and therefore the prompt's mode/line allowance) did not change while context awaited. If it
     * did, rebuild the tail with the final mode/line allowance before returning it.
     */
    async _assembleTailForBudget(w, baseline, presented, s, bots = this.activeBots(w)) {
        for (let attempt = 0; attempt < 3; attempt++) {
            if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
            const pre = await this._dispatchCheck(w, baseline, presented);
            if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
            if (!pre.ok) return { ok: false, abort: pre };
            w.stream = pre.fresh;
            w.mode = pre.st.mode;
            const mode = pre.st.mode;
            const linesAllowed = this._linesAllowed(s, mode);
            // The director's own scoped context (main's #1568, context.viewerPlanTail): no human chat text leaves.
            // An unrelated director pass must not count the fast reply's line as new chat either.
            const excludeChatIds = new Set(w.handledChatIds || []);
            for (const i of w.intentReservation || []) {
                if (!presented.includes(i) && i.msgId != null) excludeChatIds.add(String(i.msgId));
            }
            const tail = await context.viewerPlanTail({
                userId: w.userId, stream: w.stream, settings: s, sinceChatId: w.lastChatId, bots,
                intents: presented, mode, linesAllowed, botShare: w.scheduler.botShare(), excludeChatIds,
            });
            if (!await this._stillOwned(w)) return { ok: false, kind: 'stopped' };
            const check = await this._checkTick(w, baseline);
            if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
            if (!check.ok) return { ok: false, abort: check };
            w.stream = check.fresh;
            const post = await this._dispatchCheck(w, baseline, presented);
            if (!this._isCurrent(w)) return { ok: false, kind: 'stopped' };
            if (!post.ok) return { ok: false, abort: post };
            w.stream = post.fresh;
            w.mode = post.st.mode;
            const finalLines = this._linesAllowed(s, post.st.mode);
            if (post.st.mode !== mode || finalLines !== linesAllowed) continue;
            return { ok: true, tail, dispatch: post, mode, linesAllowed, budget: post.st };
        }
        return { ok: false, changed: true };
    }

    async _tick(w) {
        if (!this._isCurrent(w) || w.ticking) return;
        w.ticking = true;
        const s = w.settings || {};
        let baseline = streamIdentity(w.stream, w.userId);
        let presented = null;
        let presentedSet = null;
        try {
            const killedAtStart = await this._killActive();
            if (!this._isCurrent(w)) return;   // a delayed old tick never stops a replacement worker
            if (killedAtStart) { await this._stopOwn(w, { fold: false }); return; }
            let check = await this._checkTick(w, baseline);
            if (!this._isCurrent(w)) return;
            if (!check.ok) { await this._handleTickAbort(w, check); return; }
            w.stream = check.fresh;
            if (!baseline) baseline = streamIdentity(w.stream, w.userId);
            const st = await this._budgetStatusSafe(w.userId);
            if (!this._isCurrent(w)) return;
            if (!st) {
                this._dropAmbient(w);
                await this._logSkip(w, 'budget check failed');
                return;
            }
            check = await this._checkTick(w, baseline);
            if (!this._isCurrent(w)) return;
            if (!check.ok) { await this._handleTickAbort(w, check); return; }
            w.stream = check.fresh;
            w.mode = st.mode;
            w.noveltyBackoff = await this._noveltyBackoffOn();
            if (!this._isCurrent(w)) return;
            const quiet = this._quietNow(s);
            const currentHard = (Array.isArray(w.intents) ? w.intents : []).filter(i => !i.soft);
            const replyHard = currentHard.filter(isGenuineReplyIntent);
            const hadAmbient = Array.isArray(w.intents) && w.intents.some(isAmbientIntent);
            const ambientOnly = hadAmbient && w.intents.every(isAmbientIntent);
            if (w.paused || (quiet && !(s.quiet_allow_replies && replyHard.length)) || st.mode === 'silent' || !st.active) {
                this._clearTickWork(w);
                await this._logSkip(w, w.paused ? 'paused' : quiet ? 'quiet hours' : (st.reason || st.mode));
                return;
            }
            if (quiet && hadAmbient) {
                // quiet_allow_replies permits genuine replies only; ambient highlights never ride on it.
                this._dropAmbient(w);
                if (ambientOnly) { await this._logSkip(w, 'quiet hours'); return; }
            }
            if (st.mode === 'streamer_only') {
                if (hadAmbient) this._dropAmbient(w);
                const hardNow = (Array.isArray(w.intents) ? w.intents : []).filter(i => !i.soft);
                if (!hardNow.some(i => i.kind === 'streamer')) { this._clearTickWork(w); await this._logSkip(w, 'budget: streamer replies only'); return; }
            } else if (st.mode === 'replies_only') {
                if (hadAmbient) this._dropAmbient(w);
                this._removeIntents(w, w.intents.filter(i => isAmbientIntent(i) || (i.soft && i.kind !== 'viewer')));
                if (ambientOnly) { await this._logSkip(w, 'budget: replies only'); return; }
            } else if (st.mode !== 'normal' && st.mode !== 'economy') {
                this._clearTickWork(w);
                await this._logSkip(w, st.reason || String(st.mode));
                return;
            }
            if (hadAmbient && !highlightGates.budgetAllows(st)) {
                this._dropAmbient(w);
                if (ambientOnly) { await this._logSkip(w, st.reason || 'budget'); return; }
            }
            // AI refused the last run: send it nothing (no vision, no director) until the wait is over; hard intents stay.
            // Checked after the pause/quiet/budget cleanup above, so a pause inside a wait still drops the old intents. A
            // highlight is a moment, not an answer owed: it is dropped, never reacted to minutes later when the wait ends.
            const refusedMs = this._refusal(w).remainingMs();
            if (refusedMs > 0) {
                this._dropAmbient(w);
                await this._logSkip(w, `AI refused the last run, next try in ${Math.ceil(refusedMs / 1000)}s`);
                return;
            }

            // Snapshot the exact intents presented to this pass before any context assembly await.
            const pending = Array.isArray(w.intents) ? w.intents : [];
            const fastPending = pending.some(i => w.intentReservation?.has(i));
            presentedSet = this._reserveIntents(w, pending.filter(i => !w.intentReservation?.has(i)).slice(0, 5));
            presented = [...presentedSet];
            const addressed = presented.some(isGenuineReplyIntent);

            // Vision: look at the screen through the shared memory pipeline when it is stale. An ambient
            // highlight is never addressed: only a genuine streamer/mention/reply intent can request the
            // allowFfmpeg fresh capture of the when_addressed/periodic path.
            await this._maybeVision(w, addressed, { mode: st.mode });
            if (!await this._stillOwned(w)) return;
            check = await this._checkTick(w, baseline);
            if (!this._isCurrent(w)) return;
            if (!check.ok) { await this._handleTickAbort(w, check); return; }
            w.stream = check.fresh;

            const bots = this.activeBots(w);
            if (!bots.length) { await this._logSkip(w, 'all viewers muted'); return; }
            const stable = await context.viewerPlanPrefix({ userId: w.userId, stream: w.stream, bots, settings: s, cacheHolder: w });
            if (!await this._stillOwned(w)) return;
            check = await this._checkTick(w, baseline);
            if (!this._isCurrent(w)) return;
            if (!check.ok) { await this._handleTickAbort(w, check); return; }
            w.stream = check.fresh;
            let assembled = await this._assembleTailForBudget(w, baseline, presented, s, bots);
            if (!this._isCurrent(w)) return;
            if (!assembled.ok) {
                if (assembled.abort) await this._handleDispatchAbort(w, assembled.abort, presented);
                else await this._logSkip(w, 'budget changed during context assembly');
                return;
            }
            let tail = assembled.tail;
            let linesAllowed = assembled.linesAllowed;
            let promptMode = assembled.mode;
            let dispatchPre = assembled.dispatch;
            w.stream = dispatchPre.fresh;
            w.mode = dispatchPre.st.mode;
            const awaiting = tail.threads.some(t => t.awaiting);
            // A new memory row is not a new picture: the vision pass writes one every capture, the same scene included.
            // Only the scene producer's cue (scene-moments.js: the live frame's description and tags changed since the
            // last one this worker saw, the first one a silent baseline) wakes a scene-change moment. Asked only while the
            // tail carries a memory, so 'see' off or resting (viewerPlanTail's seeOk) never looks. The moment is typed
            // evidence (no frame text reaches the director), and it carries 'see' (planCarries).
            const sceneCue = s.react_to_scene_changes && tail.delta.memoryId && tail.delta.memoryId !== w.lastSeenMemoryId
                ? await this._sceneSource(w).poll(w.stream) : null;
            const sceneChanged = !!sceneCue;
            if (!await this._stillOwned(w)) return;
            const changed = tail.hash !== w.lastVolatileHash;
            // The moment that woke this pass (main's #1568: typed evidence, never text), read before the skips: a fresh
            // highlight or the owner's nudge wakes a pass on its own, with nothing else new. The live highlight bridge's
            // ambient intent reaches the director only as that same typed moment, by the moment's rules (both senses may
            // leave, fresh, used up once); one that does not become the moment is dropped, never sent on its own. Every
            // highlight, the auto-clip note included, follows the bridge's quiet and budget rules as well (none in quiet
            // hours or outside normal/economy spending).
            const highlightOk = !quiet && (st.mode === 'normal' || st.mode === 'economy') && highlightGates.budgetAllows(st);
            const wakeOf = (t) => this._wakeMoment(w, { consumed: presented, tail: t, sceneChanged, highlight: highlightOk });
            let wake = wakeOf(tail);
            if (wake.moment?.source !== 'highlight' && presented.some(isAmbientIntent)) {
                const ambient = presented.filter(isAmbientIntent);
                this._removeIntents(w, ambient);
                presented = presented.filter((i) => !isAmbientIntent(i));
                for (const i of ambient) presentedSet.delete(i);
            }
            const nudged = this._nudgeFresh(w);
            const woke = !!nudged || wake.moment?.source === 'highlight';
            const observed = () => tail.observationHash ?? tail.hash;
            if (!presented.length && !woke && observed() === w.lastDispatchedObservation) {
                await this._logSkip(w, 'already dispatched this observation'); return;
            }
            if ((fastPending || tail.delta.excludedChat) && !presented.length && !tail.delta.newChat && !tail.delta.speechLines && !awaiting && !sceneChanged && !woke) {
                w.lastChatId = Math.max(w.lastChatId, tail.chatMaxId || 0);
                await this._logSkip(w, 'fast reply owns current work'); return;
            }
            if (!changed && !presented.length && !awaiting && !sceneChanged && !woke) { await this._logSkip(w, 'nothing new'); return; }
            if (!tail.delta.newChat && !tail.delta.speechLines && !presented.length && !awaiting && !sceneChanged && !woke && w.scheduler.pending()) { await this._logSkip(w, 'lines still queued'); return; }
            w.lastVolatileHash = tail.hash;
            if (tail.delta.memoryId) w.lastSeenMemoryId = tail.delta.memoryId;
            // The moment (and the nudge) are used up only by a run AI answered (below): one held by the admission, a
            // refusal wait, a withdrawn dispatch or a failed call wakes the next pass again.
            const consume = () => { if (!this._isCurrent(w)) return; Object.assign(w, wake.mark); if (w.nudgedAt === nudged) w.nudgedAt = null; };

            let provider = null;
            try { provider = await this._providerFor(w); } catch { this._deferPresented(w, presented); await poster.log(w, { event: 'error', reason: 'provider unavailable' }); return; }
            const applyAssembled = (next) => {
                tail = next.tail;
                linesAllowed = next.linesAllowed;
                promptMode = next.mode;
                dispatchPost = next.dispatch;
                w.stream = dispatchPost.fresh;
                w.mode = dispatchPost.st.mode;
                wake = wakeOf(tail);
                w.lastVolatileHash = tail.hash;
            };
            const rebuildBudget = async () => {
                const next = await this._assembleTailForBudget(w, baseline, presented, s, bots);
                if (!this._isCurrent(w)) return { ok: false, stopped: true };
                if (!next.ok) return next;
                applyAssembled(next);
                return { ok: true };
            };
            const deferBudget = async (err) => {
                if (err && err.abort) await this._handleDispatchAbort(w, err.abort, presented);
                else {
                    this._deferPresented(w, presented);
                    await this._logSkip(w, 'budget changed before director');
                }
            };
            let dispatchPost = await this._dispatchCheck(w, baseline, presented);
            if (!this._isCurrent(w)) return;
            if (!dispatchPost.ok) { await this._handleDispatchAbort(w, dispatchPost, presented); return; }
            w.stream = dispatchPost.fresh;
            w.mode = dispatchPost.st.mode;
            if (dispatchPost.st.mode !== promptMode || this._linesAllowed(s, dispatchPost.st.mode) !== linesAllowed) {
                // Budget changed while the provider resolved: rebuild the prompt with the final
                // mode/line allowance so the director never receives a stale budget.
                const built = await rebuildBudget();
                if (!this._isCurrent(w)) return;
                if (!built.ok) { await deferBudget(built); return; }
            }
            const consumeObserved = () => {
                w.lastDispatchedObservation = observed();
                for (const i of presented) if (i.kind === 'streamer') this._rememberHandledChat(w, i.msgId);
                this._removeIntents(w, presented);
                // Retire the exact already-dispatched context as well as its intent objects.
                // Do not re-read that chat window as new on the next tick after the budget recovers.
                w.lastChatId = Math.max(w.lastChatId, tail.chatMaxId || 0);
            };
            let res = null;
            let directorDone = false;
            let retryable = false;
            let runAttempt = null;   // ai-run.js viewerAttempt()'s typed answer for the last request (onOutcome)
            let waitMs = 0;          // the refusal wait in force after it (refusal.js)
            const refusedRun = () => !!runAttempt && runAttempt.kind === 'refused';
            for (let attempt = 0; attempt < 3 && !directorDone; attempt++) {
                let guardBlocked = null;
                let modeChanged = false;
                let attemptDispatched = false;
                let attemptUnsent = false;
                let attemptRefused = false;
                const onDispatch = () => { attemptDispatched = true; attemptRefused = false; };
                const onUnsent = () => { if (!attemptDispatched) attemptUnsent = true; };
                const onRefused = () => { attemptRefused = true; };
                // AI's refusal starts a wait (refusal.js): a refused request is never retried in the same pass.
                const canRetry = () => !refusedRun() && (attemptRefused || (attemptUnsent && !attemptDispatched));
                // AI refused a run of this worker (another run, or this pass's previous attempt) while this pass was
                // building: nothing is sent until the wait is over; the hard intents stay for the pass after it.
                const heldMs = this._refusal(w).remainingMs();
                if (heldMs > 0) {
                    this._deferPresented(w, presented);
                    await poster.log(w, { event: 'error', reason: `director run held: AI refused another run, next try in ${Math.ceil(heldMs / 1000)}s` });
                    return;
                }
                const allowed = async () => {
                    const r = await this._dispatchCheck(w, baseline, presented);
                    if (r.ok) {
                        if (r.fresh) w.stream = r.fresh;
                        if (r.st) w.mode = r.st.mode;
                        if (w.mode !== promptMode || this._linesAllowed(s, w.mode) !== linesAllowed) {
                            modeChanged = true;
                            return false;
                        }
                        return true;
                    }
                    if (!guardBlocked) guardBlocked = r;
                    return false;
                };
                if (!await allowed()) {
                    if (!this._isCurrent(w)) return;
                    if (modeChanged && !guardBlocked) {
                        const built = await rebuildBudget();
                        if (!this._isCurrent(w)) return;
                        if (built.ok) continue;
                        await deferBudget(built);
                        return;
                    }
                    await this._handleDispatchAbort(w, guardBlocked || { ok: false, kind: 'budget', reason: 'budget check failed' }, presented);
                    return;
                }
                res = null;
                runAttempt = null;
                const ticket = this._refusal(w).begin();
                const admit = this._aiAdmit(w, allowed);
                try {
                    res = await director.plan({
                        stableText: stable.text, contextData: tail.data, maxLines: linesAllowed,
                        moment: wake.moment, bannedTopics: this._bannedTopics(w),
                        provider, ownerUserId: w.userId, cacheKey: `aiv:${w.userId}`, guard: admit,
                        carries: planCarries(stable, tail, wake.moment),
                        refreshContext: tail.recheck,
                        onDispatch, onUnsent, onRefused, onOutcome: (a) => { runAttempt = a; },
                        // The channel's real-chat style is read right before the POST (main's #1667), after this
                        // pass's own dispatch fence; a withdrawn input sends nothing and counts as never sent.
                        prepareVolatile: (text, fence) => this._prepareDirectorText(w, text, () => this._maySendFor(w), admit, fence),
                    });
                } catch { res = null; }
                // Booked before the stop/Pause checks below, so AI's refusal holds after a resume.
                waitMs = this._settleRun(w, ticket, runAttempt);
                if (res) consume();
                if (!this._isCurrent(w)) return;
                // A refused run keeps its hard intents for the pass after the wait (nothing was answered).
                retryable = !res && (canRetry() || refusedRun());
                if (guardBlocked) {
                    if (!retryable) consumeObserved();
                    await this._handleDispatchAbort(w, guardBlocked, presented);
                    return;
                }
                if (modeChanged) {
                    if (res) {
                        // The provider already answered (a billable call): never call it again because
                        // the budget mode/allowance dropped after success. Adopt the final allowance and
                        // cap the accepted lines to it below.
                        promptMode = w.mode;
                        linesAllowed = this._linesAllowed(s, w.mode);
                        directorDone = true;
                        break;
                    }
                    // Retry with a rebuilt prompt only when no provider request was dispatched. A lost or
                    // unknown reply may already be billable, so never call the provider a second time.
                    if (!canRetry()) {
                        promptMode = w.mode;
                        linesAllowed = this._linesAllowed(s, w.mode);
                        directorDone = true;
                        break;
                    }
                    const built = await rebuildBudget();
                    if (!this._isCurrent(w)) return;
                    if (built.ok) { res = null; continue; }
                    await deferBudget(built);
                    return;
                }
                if (!await allowed()) {
                    if (!this._isCurrent(w)) return;
                    if (modeChanged && !guardBlocked) {
                        if (res) {
                            promptMode = w.mode;
                            linesAllowed = this._linesAllowed(s, w.mode);
                            directorDone = true;
                            break;
                        }
                        if (!canRetry()) {
                            promptMode = w.mode;
                            linesAllowed = this._linesAllowed(s, w.mode);
                            directorDone = true;
                            break;
                        }
                        const built = await rebuildBudget();
                        if (!this._isCurrent(w)) return;
                        if (built.ok) { res = null; continue; }
                        await deferBudget(built);
                        return;
                    }
                    if (!retryable) consumeObserved();
                    await this._handleDispatchAbort(w, guardBlocked || { ok: false, kind: 'budget', reason: 'budget check failed' }, presented);
                    return;
                }
                directorDone = true;
            }
            if (!directorDone) {
                // The budget kept moving during preflight/auth: defer without consuming the presented work.
                this._deferPresented(w, presented);
                await this._logSkip(w, 'budget changed before director');
                return;
            }
            w.lastTickAt = Date.now();
            w.stats.ticks++;
            // Only acknowledge intentions that were actually rendered, not new ones that arrived in an await.
            if (!res) {
                if (retryable) this._deferPresented(w, presented);
                else consumeObserved(); // dispatched/unknown: consuming is safer than billing twice
                await poster.log(w, { event: 'error', reason: refusedRun() ? `AI refused the director run (${runAttempt.code}), next try in ${Math.ceil(waitMs / 1000)}s`
                    : waitMs > 0 ? `director run held: AI refused another run, next try in ${Math.ceil(waitMs / 1000)}s` : 'director call failed or provider quiet' });
                return;
            }
            consumeObserved();
            w.stats.cost += res.cost || 0;
            const receipt = {};
            const accepted = await this._acceptPlan(w, res.plan, bots, presented, receipt, linesAllowed);
            if (!await this._stillOwned(w)) return;
            await poster.log(w, {
                event: 'tick', reason: passReason(res.plan.notes || (res.plan.skip ? 'director: skip' : `planned ${accepted} line(s)`), receipt.pass),
                text: accepted ? res.plan.lines.slice(0, accepted).map(l => `${l.bot} to ${l.target}${l.reply_to ? '@' + l.reply_to : ''}`).join(', ') : null,
                tokens_in: res.usage.input, tokens_cached: res.usage.cached, tokens_out: res.usage.output, cost_usd: res.cost, model: res.model,
            });
            const closure = await this._checkTick(w, baseline);
            if (!closure.ok) return;
            w.stream = closure.fresh;
            const threadScope = this._threadScope(w);
            for (const id of res.plan.threads_close || []) { const n = parseInt(id, 10); if (n) { try { await db.closeAiViewerThread(n, w.userId, threadScope); } catch { /* */ } } }
            try { await db.closeStaleAiViewerThreads(w.userId, s.thread_idle_close_sec, s.max_thread_turns, threadScope); } catch { /* */ }
        } finally {
            if (presentedSet) this._releaseIntents(w, presentedSet);
            w.ticking = false;
            if (this._isCurrent(w)) {
                if (await this._killActive()) await this._stopOwn(w, { fold: false });
                else if (this._isCurrent(w)) {
                    // Any intent that arrived after the presented snapshot (or while an early return
                    // skipped assembly) runs on a prompt tick instead of waiting for the cadence, but
                    // never inside AI's refusal wait.
                    const newPending = Array.isArray(w.intents) && w.intents.length > 0 && (!presentedSet || w.intents.some(i => !presentedSet.has(i)));
                    this._scheduleTick(w, newPending ? Math.max(1000, this._refusal(w).remainingMs()) : this._cadenceMs(w));
                }
            }
        }
    }

    async _logSkip(w, reason) {
        w.stats.skips++;
        if (Date.now() - w.lastSkipLogAt > SKIP_LOG_EVERY_MS) { w.lastSkipLogAt = Date.now(); await poster.log(w, { event: 'skip', reason }); }
    }

    /** Current broadcast/session scope used for open-thread limits and adoption. */
    _threadScope(w) {
        const stream = w && w.stream && typeof w.stream === 'object' ? w.stream : { id: w && w.streamId };
        return {
            stream,
            streamId: w && w.streamId != null ? w.streamId : stream.id,
            broadcastId: stream.broadcast_id != null ? stream.broadcast_id : undefined,
            startedAt: stream.started_at != null ? stream.started_at : undefined,
        };
    }
    _threadInCurrentSession(w, thread) {
        if (!thread || typeof thread !== 'object') return false;
        const uid = w && w.userId;
        if (thread.channel_user_id != null && uid != null && String(thread.channel_user_id) !== String(uid)) return false;
        if (thread.state != null && thread.state !== 'open') return false;
        return context.threadRowInStream(thread, w && w.stream, uid);
    }
    /**
     * Validate + enqueue a plan. Returns the number of accepted lines. When the plan reaches the scheduler as a
     * director pass, receipt.pass gets that pass's own counts and factors (nothing for a skip or an empty plan).
     * maxLines caps the accepted lines at the pass's line allowance (economy mode's when not given).
     */
    async _acceptPlan(w, plan, bots, consumed, receipt = {}, maxLines = null) {
        if (!plan || plan.skip || !plan.lines.length) return 0;
        const s = w.settings;
        const cap = Number.isFinite(Number(maxLines)) && Number(maxLines) > 0
            ? Math.floor(Number(maxLines))
            : (w.mode === 'economy' ? this._linesAllowed(s, 'economy') : Infinity);
        const byName = new Map(bots.map(b => [b.username.toLowerCase(), b]));
        const streamerIntent = consumed.find(i => i.kind === 'streamer');
        const out = [];
        let botTargets = 0;
        let lastBot = null;
        let repeats = 0;   // word-for-word repeats of recent lines: not new, counted for the backoff
        for (const raw of plan.lines) {
            if (out.length >= cap) break;
            const bot = byName.get(String(raw.bot || '').toLowerCase());
            if (!bot) continue;
            if (lastBot === bot.username) continue;
            let text = poster.clean(raw.text, s.max_words);
            if (!text) continue;
            const n = norm(text);
            if (w.recentLines.includes(n)) { repeats++; continue; }
            const mod = poster.moderate(text);
            if (!mod.ok) { await poster.log(w, { event: 'skip', bot_username: bot.username, text, reason: mod.reason }); continue; }
            const target = ['bot', 'streamer', 'ambient'].includes(raw.target) ? raw.target : null;
            if (!target) continue;
            const replyTo = target === 'bot' ? byName.get(String(raw.reply_to || '').toLowerCase()) : null;
            if (target === 'bot') {
                if (!replyTo || replyTo === bot) continue;
                const maxBot = Math.floor((s.bot_to_bot_ratio || 0) * Math.max(1, plan.lines.length) + 0.5);
                if (botTargets >= Math.max(0, maxBot) && (s.bot_to_bot_ratio || 0) < 0.79) { await poster.log(w, { event: 'skip', bot_username: bot.username, text, reason: 'bot-to-bot ratio' }); continue; }
                botTargets++;
            }
            // Threads and the recent-lines memory are side effects of admission, not of
            // planning: they happen below, only for lines the scheduler actually accepted —
            // a novelty-rejected line must neither open a thread nor suppress later lines.
            lastBot = bot.username;
            out.push({ bot: bot.username, botRow: bot, text, target, replyTo: replyTo?.username || null, threadId: null, threadSpec: raw.thread || null, topic: raw.topic || null, delay_ms: Math.max(0, Math.min(45000, parseInt(raw.delay_ms, 10) || 0)), reason: clip(raw.reason, 120), replyToId: (target === 'streamer' && streamerIntent) ? streamerIntent.msgId : null });
        }
        const passed = out.length || repeats;
        const accepted = passed ? w.scheduler.enqueue(out, { pass: true, repeats }) : [];
        // This pass's own counts for its tick receipt, read right after the enqueue and before any await,
        // so a second pass running at the same time cannot put its numbers on this receipt.
        const sch = w.scheduler;
        if (passed && sch.lastPass && typeof sch.backoffFactor === 'function') receipt.pass = { ...sch.lastPass, factor: this._noveltyFactor(w), would: sch.backoffFactor(), on: w.noveltyBackoff === true };
        // The director never sees or names an existing thread, so a bot-to-bot line continues the open thread of this
        // stream between exactly these two bots (the one waiting on the speaker first), matched here; only when there is
        // none may it open a new one. Posting the line advances the thread's turn and hands it to the other bot.
        // Thread lookup is a side effect only for lines the scheduler accepted, and such a line must not be posted
        // before its thread is known (the scheduler may fire in 250 ms while the DB lookup is slow). Attach a ready
        // promise to each accepted bot-to-bot line synchronously, serially so max_open_threads is honored, and have
        // _post await it.
        const pendingThreads = [];
        let threadChain = Promise.resolve();
        let open = null;
        for (const item of accepted) {
            const n = norm(item.text);
            w.recentLines.push(n); if (w.recentLines.length > 30) w.recentLines.shift();
            if (item.target !== 'bot' || !item.replyTo) continue;
            const ready = threadChain.then(async () => {
                try {
                    // Only this channel's open threads of the current broadcast/session are continued or count
                    // toward max_open_threads.
                    if (!open) open = ((await db.getOpenAiViewerThreads(w.userId, 10, this._threadScope(w))) || []).filter((t) => this._threadInCurrentSession(w, t));
                    const cont = continuationOf(open, w.streamId, item.bot, item.replyTo);
                    if (cont) { item.threadId = cont.id; cont.awaiting = item.replyTo; return; }
                    if (item.threadSpec === 'new' && (s.max_open_threads ?? 3) > 0 && open.length < (s.max_open_threads ?? 3)) {
                        const t = await db.createAiViewerThread({ channel_user_id: w.userId, stream_id: w.streamId, kind: 'bot_bot', participants: [item.bot, item.replyTo], topic: item.topic ? clip(item.topic, 80) : null, awaiting: item.replyTo });
                        item.threadId = t && t.id;
                        if (t) open.unshift(t);
                    }
                } catch { item.threadId = null; }
            });
            threadChain = ready.catch(() => {});
            item.threadReady = threadChain;
            pendingThreads.push(item.threadReady);
        }
        // The backoff note is logged only after every accepted bot-to-bot line has its ready
        // promise: awaiting the log earlier could let the scheduler post such a line first.
        const factor = passed ? this._noveltyFactor(w) : 1;
        if (factor > 1 && w.scheduler.lastPassLowNovelty()) {
            const p = w.scheduler.lastPass;
            await poster.log(w, { event: 'info', reason: `${p.dropped} of ${p.checked} planned line(s) were not new; the director now waits ${factor}x longer` });
        }
        if (pendingThreads.length) await Promise.all(pendingThreads);
        return accepted.length;
    }

    async _post(w, line) {
        if (!w || w.stopped || w.paused || (w.settings && w.settings.runtime && w.settings.runtime.paused)) return;
        // A bot-to-bot line waits here until its thread is known (continued or created), so a slow DB lookup by
        // _acceptPlan can never let the scheduler post it with thread_id null.
        if (line && line.threadReady) {
            try { await line.threadReady; } catch { /* none */ }
            if (w.stopped || w.paused) return;
        }
        // Recheck the owner's pause state right before sending: a pause may have landed after this worker registered
        // (or while a line was queued), without this worker's cached settings knowing.
        try {
            const current = await settingsMod.getSettings(w.userId);
            if (current && current.runtime && current.runtime.paused) {
                w.paused = true;
                w.settings = current;
                if (w.scheduler) w.scheduler.clear();
                await this._syncAiViewerCount(w);
                return;
            }
        } catch { /* settings unreadable: fall through to the cached state */ }
        if (w.stopped || w.paused) return;
        // Never post a line planned by an older broadcast or after consent/permission was revoked
        // while the line sat in the scheduler: recheck before the chat write and drop the queue.
        try {
            const r = await this._checkTick(w, streamIdentity(w.stream, w.userId));
            if (!r.ok) { await this._handleTickAbort(w, r); return; }
            w.stream = r.fresh;
        } catch { this._clearTickWork(w); return; }
        if (w.stopped || w.paused) return;
        const bot = line.botRow || w.bots.find(b => b.username === line.bot);
        if (!bot) return;
        const id = await poster.post(w, bot, line.text, { threadId: line.threadId, replyToId: line.replyToId });
        w.stats.lines++;
        if (line.target === 'streamer') w.lastStreamerReplyAt = Date.now();
        await poster.log(w, { event: 'line', bot_username: bot.username, target: line.target + (line.replyTo ? `:${line.replyTo}` : ''), thread_id: line.threadId || null, chat_message_id: id, text: line.text, reason: line.reason });
        const buf = w.botLines.get(bot.id) || []; buf.push(line.text); if (buf.length > 24) buf.shift(); w.botLines.set(bot.id, buf);
        if (line.threadId) {
            try { await db.touchAiViewerThread(line.threadId, { line: line.text, by: bot.username, awaiting: line.target === 'bot' ? (line.replyTo || null) : null }); } catch { /* */ }
            // A bot↔bot thread waiting on the other bot pulls the next pass closer.
            if (line.target === 'bot') this._scheduleTick(w, Math.min(this._cadenceMs(w), 12000));
        }
    }

    // ── Streamer fast path ───────────────────────────────────
    async _fastPath(w, { line, bots: named, replyTo, msgId, intent = null }) {
        const s = w.settings;
        const waitMs = Math.max(0, (s.mention_fast_path_sec || 0) * 1000);
        const nextIn = w.nextTickAt ? w.nextTickAt - Date.now() : Infinity;
        if (nextIn <= waitMs + 1500) { this._scheduleTick(w, Math.min(nextIn, 1500)); return; }   // the director will handle it in time
        if (this._refusal(w).remainingMs() > 0) return;   // AI refused the last run: the streamer intent stays queued for the tick
        const owned = intent ? this._reserveIntents(w, [intent]) : new Set();
        if (intent && !owned.size) return;
        try {
            const baseline = streamIdentity(w.stream, w.userId);
            let mode = w.mode || 'normal';   // the budget mode the last dispatch check read (the look's cadence follows it)
            const allowed = async () => {
                if (intent && (!w.intents.includes(intent) || !w.intentReservation?.has(intent))) return false;
                const checked = await this._dispatchCheck(w, baseline, [intent || { kind: 'streamer' }]);
                if (!checked.ok) return false;
                w.stream = checked.fresh;
                if (checked.st && checked.st.mode) mode = checked.st.mode;
                return this._isCurrent(w) && (!intent || (w.intents.includes(intent) && w.intentReservation?.has(intent)));
            };
            if (!await allowed()) return;
            const muted = new Set(((s.runtime && s.runtime.muted) || []).map(x => String(x).toLowerCase()));
            const pool = w.bots.filter(b => !muted.has(b.username.toLowerCase()));
            if (!pool.length) return;
            const bot = (named.length && pool.find(b => b.username === named[0])) || pool[Math.floor(Math.random() * pool.length)];
            await this._maybeVision(w, true, { mode });
            if (!await allowed()) return;
            const stable = await context.stablePrefix({ userId: w.userId, stream: w.stream, bots: pool, settings: s, cacheHolder: w });
            const heard = await context.heardBlock(w.stream, s);
            const seen = await context.seenBlock(w.stream, s);
            const situation = [
                heard.text ? `Heard on stream recently:\n${heard.text.split('\n').slice(-6).join('\n')}` : '',
                seen.text ? `On screen (${context.ago(seen.ageMs)}): ${seen.text}` : '',
            ].filter(Boolean).join('\n\n');
            if (!await allowed()) return;
            const admit = this._aiAdmit(w, allowed);
            const provider = await this._providerFor(w);
            if (!await admit()) return;
            const carries = [...new Set([...(stable.carries || ['hear', 'see']), ...context.carriedBy({ text: heard.text }, seen)])];
            let dispatched = false, unsent = false, refused = false;
            let r = null;
            const ticket = this._refusal(w).begin();
            let attempt = null;
            try {
                r = await director.quickReply({
                    stableText: stable.text, situationText: situation, bot, streamerLine: clip(line, 220), maxWords: s.max_words,
                    provider, ownerUserId: w.userId, guard: admit, carries, onOutcome: (a) => { attempt = a; },
                    idempotencyKey: msgId == null ? null : 'live-viewer-reply:' + require('node:crypto').createHash('sha256')
                        .update(JSON.stringify([baseline, String(msgId)])).digest('hex'),
                    onDispatch: () => { dispatched = true; refused = false; },
                    onUnsent: () => { if (!dispatched) unsent = true; },
                    onRefused: () => { refused = true; },
                });
            } catch { /* no receipt: the director must not repeat this unknown request */ }
            this._settleRun(w, ticket, attempt);
            // A refused reply keeps the streamer intent queued for the tick after the wait.
            const kept = refused || (unsent && !dispatched) || (!!attempt && (attempt.kind === 'refused' || attempt.kind === 'skipped'));
            if (intent && (r || !kept)) {
                if (this._isCurrent(w) && streamIdentity(w.stream, w.userId) === baseline) this._rememberHandledChat(w, msgId);
                this._removeIntents(w, [intent]);
            }
            if (!r?.text) return;
            // Recheck without requiring the already-consumed queue entry.
            const final = await this._dispatchCheck(w, baseline, [{ kind: 'streamer' }]);
            if (!final.ok || !this._isCurrent(w)) return;
            w.stream = final.fresh;
            const text = poster.clean(r.text, s.max_words);
            const mod = text ? poster.moderate(text) : { ok: false, reason: 'empty' };
            if (!mod.ok) { await poster.log(w, { event: 'skip', bot_username: bot.username, text, reason: mod.reason }); return; }
            w.stats.cost += r.cost || 0;
            w.recentLines.push(norm(text)); if (w.recentLines.length > 30) w.recentLines.shift();
            await poster.log(w, { event: 'mention', bot_username: bot.username, target: `streamer:${replyTo}`, text, reason: 'fast path — streamer addressed chat', tokens_in: r.usage.input, tokens_cached: r.usage.cached, tokens_out: r.usage.output, cost_usd: r.cost, model: r.model });
            w.scheduler.enqueue([{ bot: bot.username, botRow: bot, text, target: 'streamer', replyTo, threadId: null, delay_ms: 0, reason: 'answering the streamer', replyToId: msgId || null }], { basePrio: 3 });
        } finally {
            this._releaseIntents(w, owned);
        }
    }

    // ── Vision policy ────────────────────────────────────────
    // 12-19: a periodic look never holds up or breaks the director pass (it used to await the whole capture and then
    // call .then on the boolean it got, throwing before the director ran); a periodic look that is due asks for a frame
    // younger than the cadence, so a 90 s cadence is not skipped by a 120 s staleness bar; an addressed look waits at
    // most 12 s counted from when the capture starts, and logs success only when a new frame was analyzed. The look is
    // the viewers' spend: on the site's AI it is metered to the streamer under their daily cap, on their own key it
    // runs there, and with neither (a key not in OpenVibe.AI) there is no look. A periodic look is ambient, so it
    // stops once the budget is down to replies.
    // 12-21: the look runs in the background, so it carries its own admission (_lookGuard), asked before the frame
    // grab and before each run it pays for: a look that was pending when the streamer paused, the worker stopped,
    // Kill was turned on, the channel turned its viewers or seeing off, or the budget ran out never starts or bills.
    // 12-21 (review of #1612 on e5386dfa): the guard is also asked at the capture boundaries (before the RTMP decode or
    // the SFU consumer of the frame, before the audio chunk and its decode), and each billed run holds its spend until
    // it settles (budget.reserveLook), so two slots of one streamer, or many streamers, looking at once stay under the
    // streamer's cap and the global viewers cap.
    // 12-21 (review of #1612 on 93a58326): one reservation per look covers its frame and overview and is reconciled
    // once; the look hears only while Hearing is on (_lookHears), else it is seeing-only.
    async _maybeVision(w, addressed, { mode = 'normal' } = {}) {
        const s = w.settings;
        const policy = s.vision_policy;
        if (!policy || policy === 'off') return;
        if (this._refusal(w).remainingMs() > 0) return;   // AI refused a run of this worker: no vision look either
        const now = Date.now();
        const maxAgeSec = s.vision_max_age_sec || 120;
        const periodicSec = s.vision_periodic_sec || 90;
        const periodicDue = policy === 'periodic' && (mode === 'normal' || mode === 'economy')
            && (now - (w.lastPeriodicVisionAt || 0)) >= periodicSec * 1000 && (now - (w.lastRealInputAt || 0)) < 5 * 60000;
        if (!addressed && !periodicDue) return;
        const before = w.lastPeriodicVisionAt;
        if (periodicDue) w.lastPeriodicVisionAt = now;   // taken now so a second pass does not start one too
        // A look that does not start leaves the periodic cadence as it was: the next pass may look.
        const notStarted = () => { if (periodicDue && w.lastPeriodicVisionAt === now) w.lastPeriodicVisionAt = before; return false; };
        const stream = w.stream;
        const allowFfmpeg = policy !== 'thumbnail';
        // The requester's fence (_visionGuard: this broadcast, consent, the channel's settings and Pause, the budget),
        // and the payer's admission (_lookGuard), asked after it so the payer's fence stays the last thing asked.
        const check = this._visionGuard(w, streamIdentity(stream, w.userId), { allowFfmpeg, addressed });
        const controller = new AbortController();
        const { signal } = controller;
        // The whole look, its memory read included, is bounded: an addressed one waits at most this long (the wait is
        // running while the frame is grabbed), and work still going when it ends is aborted.
        let timer;
        const deadline = new Promise(resolve => {
            timer = setTimeout(() => { controller.abort(); resolve(false); }, this.visionDeadlineMs);
        });
        const waiting = () => this._refusal(w).remainingMs() > 0;
        const guard = async () => !signal.aborted && !waiting() && await check() && !signal.aborted && !waiting();
        const work = (async () => {
            const seen = await context.seenBlock(stream, s);
            if (signal.aborted) return notStarted();
            const bar = periodicDue ? Math.min(maxAgeSec, periodicSec) : maxAgeSec;
            if (seen.ageMs != null && seen.ageMs < bar * 1000) return notStarted();
            if (waiting()) return notStarted();   // refused while the memory was being read
            const provider = await this._providerFor(w);
            if (signal.aborted) return notStarted();
            if (provider && !provider.credentialSubject) return notStarted();   // no usable payer: never the site's AI by accident
            const credentialSubject = provider ? provider.credentialSubject : null;
            const look = this._lookGuard(w, { addressed, allowFfmpeg, credentialSubject });
            const payer = async () => !signal.aborted && await look() === true && !signal.aborted;
            const meter = { ownerUserId: w.userId, source: budget.SOURCE, credentialSubject, guard: payer, hears: this._lookHears(w, payer),
                reserve: () => budget.reserveLook(w.userId) };
            return await context.wantFreshFrame(stream, { maxAgeSec: bar, allowFfmpeg, meter, guard, signal });
        })().catch(() => false);
        const completion = Promise.race([work, deadline]).finally(() => clearTimeout(timer));
        const note = async (ok) => {
            if (ok === true && this._isCurrent(w)) {
                try { await poster.log(w, { event: 'vision', reason: addressed ? 'fresh frame analyzed (shared memory pipeline)' : 'periodic frame analyzed' }); } catch { /* best effort */ }
            }
        };
        if (addressed) await note(await completion);
        else {
            // A periodic capture never stalls the chat director. It is over once its work has settled (an aborted look
            // goes on until it sees the abort) and its note is written.
            const background = Promise.all([work, completion.then(note)]).catch(() => {});
            this.pendingLooks.add(background);
            void background.finally(() => this.pendingLooks.delete(background));
        }
    }

    /**
     * Admission for one look the AI viewers pay for, asked right before its frame grab and before each run it bills
     * (the frame, and the overview it may roll up). It reads the current state, never the look's start:
     *   - this worker still owns its stream, is not paused, Kill is off, and AI is not inside a refusal wait for this
     *     worker (the same fence as every viewer run)
     *   - the channel still has its AI viewers on, for this slot, and its seeing policy still allows this look
     *     (a periodic look needs 'periodic'; a fresh frame grab is not allowed once the policy is 'thumbnail')
     *   - the payer is the one the look started with (the site's AI, or the same own key in OpenVibe.AI)
     *   - the streamer's budget still admits it: not silent (their daily cap, the global viewers cap, the site's AI
     *     switch), and a periodic look only while the budget is normal or economy. OpenVibe.AI's per-streamer cap
     *     covers only live.viewers.* workflows, and a look runs live.stream.*: this is where the cap holds it.
     */
    _lookGuard(w, { addressed = false, allowFfmpeg = true, credentialSubject = null } = {}) {
        // The refusal wait, then stop/Pause/Kill, then the wait again (_aiAdmit): a run refused while the look was in
        // flight stops its next billed run too.
        const fence = this._aiAdmit(w, this._aiGuard(w));
        return async () => {
            try {
                if (!await fence()) return false;
                const cfg = await db.getChannelAiConfig(w.userId);
                if (!cfg || Number(cfg.enabled) !== 1) return false;
                const s = await settingsMod.getSettings(w.userId, cfg);
                const slot = w.stream && w.stream.managed_stream_id;
                if (slot && s.slots && s.slots[String(slot)] === false) return false;
                const policy = s.vision_policy;
                if (!policy || policy === 'off') return false;
                if (!addressed && policy !== 'periodic') return false;
                if (allowFfmpeg && policy === 'thumbnail') return false;
                const provider = cfg.use_shared_key ? null : await budget.byoProvider(cfg);
                if (!cfg.use_shared_key && !(provider && provider.credentialSubject)) return false;
                if ((provider ? provider.credentialSubject : null) !== (credentialSubject || null)) return false;
                const st = await budget.status(w.userId);
                if (!st || !st.active || st.mode === 'silent') return false;
                if (!addressed && st.mode !== 'normal' && st.mode !== 'economy') return false;
                return await fence();
            } catch { return false; }
        };
    }

    /**
     * Whether a look may hear: the channel's Hearing is on in its current settings, and the look's own guard still
     * admits it (ownership, this slot, consent, Pause, Stop, Kill, payer, budget; asked last, so nothing awaits after its
     * fence). Off, the look is seeing-only (12-21, review of #1612 on 93a58326: a saved Hearing Off still let a look
     * capture and decode fresh audio and read the stream's speech for its memory and overview).
     */
    _lookHears(w, guard) {
        return async () => {
            try {
                const s = await settingsMod.getSettings(w.userId);
                if (!s || s.hear_enabled !== true) return false;
                return await guard() === true;
            } catch { return false; }
        };
    }

    // ── Memory fold ──────────────────────────────────────────
    async _fold(w, { requireCurrent = true, held = false } = {}) {
        const allowed = async () => {
            if (!w || w.foldDisabled) return false;
            if (requireCurrent && !this._isCurrent(w)) return false;
            // Read Pause before the final Kill check and recheck every synchronous stop after the awaits: a Kill or
            // an explicit fold-disabling stop arriving while either is in flight must not dispatch the fold run.
            if (await this._pausedFor(w)) return false;
            if (await this._killActive()) return false;
            if (!w || w.foldDisabled) return false;
            if (requireCurrent && !this._isCurrent(w)) return false;
            const ctrl = this.channelControl.get(Number(w.userId));
            if (ctrl && ctrl.paused === true) return false;
            if (w.paused && !(ctrl && ctrl.paused === false)) return false;
            return true;
        };
        // The closing fold of a stopped worker has no next fold, so it is held until the wait is over (allowed() still
        // fences it then: Kill, Pause, a fold-disabling stop). Each hold arms one timer; a held fold may be held again
        // when a run still in flight at the stop was refused meanwhile and pushed the wait out.
        const holdClosing = (ms) => {
            w.closingFoldHeld = true;
            this._later(() => { this._fold(w, { requireCurrent: false, held: true }).catch(() => {}); }, ms);
        };
        try {
            // AI refused a run of this worker: the fold waits too (its lines stay in botLines for the next fold).
            const heldMs = this._refusal(w).remainingMs();
            if (heldMs > 0) {
                if (!requireCurrent && (held || !w.closingFoldHeld)) holdClosing(heldMs);
                return;
            }
            if (!await allowed()) return;
            // A held fold runs after the stream, up to the 10-minute cap later: the owner may have cleared or deleted a
            // bot meanwhile, so it folds the bots as they are now, never the worker's copy (a failed read folds nothing).
            if (held) {
                const fresh = [];
                for (const b of w.bots || []) { const row = await db.getChannelAiBot(b.id); if (row) fresh.push(row); }
                w.bots = fresh;
                if (!await allowed()) return;
            }
            const provider = await this._providerFor(w);
            if (!await allowed()) return;
            const ticket = this._refusal(w).begin();
            let attempt = null;
            const r = await fold.foldAll(w, { provider, guard: allowed, admit: async () => this._refusal(w).remainingMs() === 0, onOutcome: (a) => { attempt = a; } });
            this._settleRun(w, ticket, attempt);
            // A refusal of another run landed while the closing fold was being prepared, so nothing was sent: hold it.
            if (!r && !requireCurrent && (!attempt || attempt.kind === 'skipped')) {
                const ms = this._refusal(w).remainingMs();
                if (ms > 0) { holdClosing(ms); return; }
            }
            if (r) {
                if (!await allowed()) return;
                w.stats.cost += r.cost || 0;
                await poster.log(w, { event: 'fold', reason: `memory updated for ${r.updated} viewer(s)`, tokens_in: r.usage && r.usage.input, tokens_cached: r.usage && r.usage.cached, tokens_out: r.usage && r.usage.output, cost_usd: r.cost, model: r.model });
                if (!await allowed()) return;
                for (let i = 0; i < w.bots.length; i++) {
                    const fresh = await db.getChannelAiBot(w.bots[i].id);
                    if (!await allowed()) return;
                    if (fresh) w.bots[i] = fresh;
                }
                if (!await allowed()) return;
                w.stable = null;
            }
        } catch (e) { await poster.log(w, { event: 'error', reason: `fold: ${e.message}` }); }
    }

    // ── Status / preview (control panel) ─────────────────────
    async status(userId) {
        const w = this.workerForUser(userId);
        const st = await budget.status(userId);
        const timelineOn = await (async () => { try { return await require('../timeline-job').timelineEnabled(); } catch { return false; } })();
        const base = { engine: 'v3', running: !!w, mode: st.mode, budget_active: st.active, budget_reason: st.reason, spent_today_usd: st.spentToday, cap_usd: st.capUsd, timeline_enabled: timelineOn, kill_switch: await this._killSwitch() };
        if (!w) return base;
        const seen = await context.seenBlock(w.stream, w.settings);
        const heard = await context.heardBlock(w.stream, w.settings);
        return { ...base, stream_id: w.streamId, paused: w.paused, bots: w.bots.length, stats: w.stats, last_tick_at: w.lastTickAt || null, next_tick_in_ms: w.nextTickAt ? Math.max(0, w.nextTickAt - Date.now()) : null,
            ai_refused_wait_ms: this._refusal(w).remainingMs(),
            queued: w.scheduler.pending(), bot_share: w.scheduler.botShare(), lines_last_minute: w.scheduler.linesLastMinute(),
            novelty_interval_factor: this._noveltyFactor(w),
            senses: { heard_age_ms: heard.ageMs, heard_lines: heard.count, seen_age_ms: seen.ageMs, seen_text: seen.text, stable_prefix_chars: (w.viewerPlanStable || w.stable)?.text.length ?? null, stable_cached_since: (w.viewerPlanStable || w.stable)?.at ?? null } };
    }

    /**
     * Resolve real style at the final plan POST, after provider/budget/auth awaits. No raw chat escapes.
     * fence: viewerRun's final admission (stop/Kill/Pause and "Nothing leaves this computer", local-only.js), awaited
     * as the last step of every path that sends, so the switch is read after every read here and right before the POST.
     */
    async _prepareDirectorText(w, text, live, guard = null, fence = null) {
        const streamId = Number(w.streamId), broadcasterId = Number(w.userId);
        const admit = async () => (!fence || await fence()) && live();
        const plain = async () => (await admit() ? text : null);
        try {
            if (!live()) return null;
            const before = await db.getCurrentViewerDirectorStream(streamId, broadcasterId);
            if (!live() || !before || Number(before.id) !== streamId) return null;
            if (before.style_allowed !== true) return await plain();
            // The same broadcast as the first snapshot, still current, not private/unlisted/curtained,
            // no Kill (all one DB snapshot); anything else is no dispatch at all.
            const sameBroadcast = (row) => !!row && Number(row.id) === streamId && row.started_at === before.started_at
                && row.broadcast_id === before.broadcast_id;
            const scope = { streamId, broadcasterId };
            const readScoped = async () => {
                try {
                    const result = await chatClient.readViewerStyleMessages({ stream_id: streamId, channel_user_id: broadcasterId, limit: 500 });
                    return result?.ok === false ? null : result?.messages;
                } catch { return null; }
            };
            const retainedViewers = styleGuide.retainViewers(await readScoped(), scope);
            if (!live() || (guard && !await guard())) return null;
            const current = await db.getCurrentViewerDirectorStream(streamId, broadcasterId);
            if (!live() || !sameBroadcast(current)) return null;
            if (current.style_allowed !== true || !retainedViewers.size) return await plain();
            // Chat can withdraw a retained line while the Live guards are awaiting. Refresh
            // at handoff and count only the same eligible authors/rows.
            // Bound the whole confirming read and final Live checks, not only time after the response.
            const confirmationStarted = performance.now();
            const confirmed = await readScoped();
            const readAt = Date.now();
            if (!live() || (guard && !await guard())) return null;
            // Live's last DB snapshot follows the last Chat read: an end, replacement, private/
            // unlisted/curtain or Kill during that read sends nothing, a creator opt-out sends
            // no style. After it only the final fence is awaited, and the freshness bound below
            // counts that too: nothing is awaited between the bound and the POST.
            const final = await db.getCurrentViewerDirectorStream(streamId, broadcasterId);
            if (!live() || !sameBroadcast(final)) return null;
            if (!await admit()) return null;
            const now = Date.now();
            // Use monotonic time for the elapsed bound. Keep the wall-clock check as well, because
            // the sample's recency and expiry depend on the wall clock at dispatch.
            if (final.style_allowed !== true
                || !styleGuide.withinFreshInterval(confirmationStarted, performance.now(), STYLE_CHAT_FRESH_MS)
                || !styleGuide.withinFreshInterval(readAt, now, STYLE_CHAT_FRESH_MS)) return text;
            const lines = styleGuide.styleGuidance(styleGuide.aggregate(confirmed, { ...scope, retainedViewers, now }));
            return lines.length ? text + '\n\nChannel style (from real chat):\n' + lines.join('\n') : text;
        } catch { return null; } // no billable plan for a broadcast we cannot confirm still exists
    }

    /** Dry run: assemble the real context and ask the director what it would do (nothing posted). */
    async preview(userId) {
        let w = this.workerForUser(userId);
        let temp = false;
        if (!w) {
            const live = await (async () => { try { return await db.getLiveStreamsByUserId(userId) || []; } catch { return []; } })();
            if (!live.length) return { error: 'Go live first — the preview runs on your real stream context.' };
            const cfg = await db.getChannelAiConfig(userId); const settings = await settingsMod.getSettings(userId, cfg);
            const bots = await roster.ensureRoster(userId, settings.roster_size || 3);
            w = { streamId: live[0].id, userId, stream: await db.getStreamById(live[0].id) || live[0], cfg, settings, bots, lastChatId: Math.max(0, await chatReads.channelMaxIdPeek(userId) - 40), intents: [], scheduler: { botShare: () => 0 } };
            temp = true;
            // The peek above may answer Live's mirror on a cold cache; await Chat's cursor so the
            // preview never replays lines from before the window it means to show.
            try { w.lastChatId = Math.max(0, (await chatReads.channelMaxId(userId)) - 40); } catch { /* keep the peek */ }
        }
        const s = w.settings;
        // A dry run: paused posting does not stop the owner from previewing; only muting every bot does.
        const bots = this.unmutedBots(w);
        if (!bots.length) return { error: 'No AI viewers are available to preview.' };
        const stable = await context.viewerPlanPrefix({ userId: w.userId, stream: w.stream, bots, settings: s, cacheHolder: temp ? null : w });
        const tail = await context.viewerPlanTail({ userId: w.userId, stream: w.stream, settings: s, sinceChatId: Math.max(0, (w.lastChatId || 0) - 25), bots, intents: w.intents, mode: 'normal', linesAllowed: s.lines_per_tick, botShare: w.scheduler.botShare() });
        // Nothing is consumed: the Preview reads the same moment the next live pass would, else it is the owner's nudge.
        const wake = this._wakeMoment(w, { consumed: w.intents || [], tail, preview: true });
        // Only what a dispatch actually sent is reported (the last one: the 401 retry rebuilds it): a take the re-check
        // removed is not counted, and a text the fence withdrew is never shown as given to the director.
        let sent = null;   // { text, takes, styled }
        const live = () => temp ? ((this.workerForUser(userId)?.streamId ?? w.streamId) === w.streamId) : this._isCurrent(w);
        const res = await director.plan({
            stableText: stable.text, contextData: tail.data, maxLines: s.lines_per_tick, moment: wake.moment, bannedTopics: this._bannedTopics(w),
            provider: await this._providerFor(w), ownerUserId: w.userId, cacheKey: `aiv:${w.userId}`, temperature: 0.9,
            carries: planCarries(stable, tail, wake.moment),
            guard: live, refreshContext: tail.recheck, prepareVolatile: async (text, fence, data) => {
                sent = null;
                const prepared = await this._prepareDirectorText(w, text, live, null, fence);
                if (prepared != null) sent = { text: prepared, takes: Array.isArray(data?.rundown) ? data.rundown.length : 0, styled: prepared !== text };
                return prepared;
            },
        });
        // Nothing sent: nothing was shown to the director, the roster's prefix included.
        const stableText = sent ? stable.text : '';
        const volatileText = sent ? sent.text : '';
        const sources = { ...tail.sources, rundown: sent ? sent.takes : 0, chatStyle: !!(sent && sent.styled) };
        return { plan: res ? res.plan : null, usage: res ? res.usage : null, cost: res ? res.cost : null, model: res ? res.model : null, context: { stable_chars: stableText.length, volatile_chars: volatileText.length, sources }, stable_preview: stableText.slice(0, 1200), volatile_preview: volatileText.slice(0, 1500) };
    }

    nudge(userId) { const w = this.workerForUser(userId); if (!w) return false; this._nudgeWorker(w); return true; }
    _nudgeWorker(w) { w.nudgedAt = Date.now(); this._scheduleTick(w, 500); }
    /** The owner's nudge still waiting for a pass AI answered (its time, or null once it is older than NUDGE_FRESH_MS). */
    _nudgeFresh(w, now = Date.now()) {
        const at = w && w.nudgedAt;
        return at && now - at <= NUDGE_FRESH_MS ? at : null;
    }
}

module.exports = new AiViewersEngineV3();
