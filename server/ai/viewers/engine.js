/**
 * AI Chat Viewers v3 — engine.
 *
 * Per live stream: a worker holds the roster, settings, a cached stable prompt prefix,
 * a scheduler, and pending intents. A DIRECTOR pass runs on a cadence (or immediately
 * on a priority intent), assembles the unified context (only deltas), makes ONE
 * structured LLM call that plans several lines, and hands them to the scheduler.
 * Streamer mentions get a guaranteed answer via a fast path when the next pass is far.
 * Nothing runs when nothing changed. Spend degrades gracefully toward the streamer's cap.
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
const { createRefusalBackoff } = require('./refusal');
const { createSceneMomentSource } = require('./scene-moments');

const ACTIVE_WINDOW_MS = 45000;
const SKIP_LOG_EVERY_MS = 5 * 60 * 1000;
const STREAMER_QUIET_MS = 8000;   // after answering the streamer, hold ambient chatter briefly
const STYLE_CHAT_FRESH_MS = 2000; // a Chat style confirmation older than this at dispatch is stale: unstyled
const VISION_WAIT_MS = 12000;     // an addressed look waits this long for the frame, counted from the capture's start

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

class AiViewersEngineV3 {
    constructor() {
        this.workers = new Map(); this.waiting = new Map(); this.version = 'v3';
        this.countSyncs = new Map();        // one ordered count write per stream: pause/stop can never be overtaken by an earlier nonzero write
        this.streamGenerations = new Map(); // current worker generation per stream: an old worker's count write is ignored
        this.channelControl = new Map();    // per channel: synchronous pause intent + generation of pending settings commands
        this.channelOps = new Map();        // one ordered settings-command queue per channel (persisted intent is compare-and-set by seq)
        this.configGenerations = new Map(); // newest applyConfig per channel owns the worker/roster commit
        this.startFences = new Map();       // bumped by stopForStream: a pending startup for that stream must not register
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
    /** The roster slots actually active in a worker: running, not paused, and not muted (the same rule the director uses). */
    activeBots(w) {
        if (!w || w.stopped || w.paused || !Array.isArray(w.bots)) return [];
        const muted = new Set(((w.settings && w.settings.runtime && w.settings.runtime.muted) || []).map((x) => String(x).toLowerCase()));
        return w.bots.filter((b) => !muted.has(String((b && b.username) || '').toLowerCase()));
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
            this._pushIntent(w, { kind: 'streamer', text: `The streamer (${uname}) said: "${clip(text, 220)}"${det.bots.length ? ` — addressed to ${det.bots.join(', ')}` : ' — addressed to chat'}. A reply is REQUIRED.`, bots: det.bots, line: text, at: Date.now(), msgId: ev.msgId || null });
            this._fastPath(w, { line: text, bots: det.bots, replyTo: uname, msgId: ev.msgId || null }).catch(() => {});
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
    _pushIntent(w, intent) {
        w.intents.push(intent);
        // Hard intents first; keep the queue short so a burst can't stack ten replies.
        w.intents.sort((a, b) => (a.soft ? 1 : 0) - (b.soft ? 1 : 0) || a.at - b.at);
        if (w.intents.length > 6) w.intents = w.intents.slice(0, 6);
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
                    case 'nudge': if (w) { this._scheduleTick(w, 500); return 'Nudged the director.'; } return 'AI viewers are not running right now.';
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

    async _tick(w) {
        if (!this._isCurrent(w) || w.ticking) return;
        w.ticking = true;
        let offered = [];
        const s = w.settings;
        try {
            const killedAtStart = await this._killActive();
            if (!this._isCurrent(w)) return;   // a delayed old tick never stops a replacement worker
            if (killedAtStart) { await this._stopOwn(w, { fold: false }); return; }
            let freshStream = null;
            try { freshStream = await db.getStreamById(w.streamId); } catch { /* */ }
            if (!this._isCurrent(w)) return;
            if (freshStream) w.stream = freshStream;
            if (!w.stream || !w.stream.is_live) { await this._stopOwn(w); return; }
            const hardIntents = w.intents.filter(i => !i.soft);
            const st = await budget.status(w.userId);
            if (!await this._stillOwned(w)) return;
            w.mode = st.mode;
            w.noveltyBackoff = await this._noveltyBackoffOn();
            if (!this._isCurrent(w)) return;
            const quiet = settingsMod.isQuietNow(s);
            if (w.paused || (quiet && !(s.quiet_allow_replies && hardIntents.length)) || st.mode === 'silent' || !st.active) {
                w.intents = [];
                this._logSkip(w, w.paused ? 'paused' : quiet ? 'quiet hours' : (st.reason || st.mode));
                return;
            }
            if (st.mode === 'streamer_only' && !hardIntents.some(i => i.kind === 'streamer')) { w.intents = []; this._logSkip(w, 'budget: streamer replies only'); return; }
            if (st.mode === 'replies_only') w.intents = w.intents.filter(i => !i.soft ? true : i.kind === 'viewer');
            // AI refused the last run: send it nothing (no vision, no director) until the wait is over; intents stay.
            // Checked after the pause/quiet/budget cleanup above, so a pause inside a wait still drops the old intents.
            const refusedMs = this._refusal(w).remainingMs();
            if (refusedMs > 0) { this._logSkip(w, `AI refused the last run, next try in ${Math.ceil(refusedMs / 1000)}s`); return; }

            // Vision: look at the screen through the shared memory pipeline when it is stale.
            await this._maybeVision(w, hardIntents.length > 0, { mode: st.mode });
            if (!await this._stillOwned(w)) return;

            const bots = this.activeBots(w);
            if (!bots.length) { this._logSkip(w, 'all viewers muted'); return; }
            const stable = await context.stablePrefix({ userId: w.userId, stream: w.stream, bots, settings: s, cacheHolder: w });
            if (!await this._stillOwned(w)) return;
            const linesAllowed = Math.max(1, Math.min(s.lines_per_tick, st.mode === 'economy' ? s.lines_per_tick - 1 : s.lines_per_tick));
            offered = w.intents.slice(0, 5);
            const tail = await context.volatileTail({
                userId: w.userId, stream: w.stream, settings: s, sinceChatId: w.lastChatId,
                botNames: new Set(w.bots.map(b => b.username.toLowerCase())),
                intents: offered, mode: st.mode, linesAllowed, botShare: w.scheduler.botShare(),
            });
            if (!await this._stillOwned(w)) return;
            const awaiting = tail.threads.some(t => t.awaiting);
            // A new memory row is not a new picture: the vision pass writes one every capture, the same scene included.
            // Only the scene producer's cue (scene-moments.js: the live frame's description and tags changed since the
            // last one this worker saw, the first one a silent baseline) invites a reaction. Asked only while the tail
            // carries a memory, so 'see' off or resting (context.seenBlock) never looks.
            const sceneCue = s.react_to_scene_changes && tail.delta.memoryId && tail.delta.memoryId !== w.lastSeenMemoryId
                ? await this._sceneSource(w).poll(w.stream) : null;
            const sceneChanged = !!sceneCue;
            if (!await this._stillOwned(w)) return;
            const sound = s.react_to_sounds && tail.delta.latestSound && (Date.now() - w.lastTickAt) < 120000 ? tail.delta.latestSound : null;
            const changed = tail.hash !== w.lastVolatileHash;
            if (!changed && !w.intents.length && !awaiting && !sceneChanged) { this._logSkip(w, 'nothing new'); return; }
            if (!tail.delta.newChat && !tail.delta.speechLines && !w.intents.length && !awaiting && !sceneChanged && w.scheduler.pending()) { this._logSkip(w, 'lines still queued'); return; }
            w.lastVolatileHash = tail.hash;
            if (tail.delta.memoryId) w.lastSeenMemoryId = tail.delta.memoryId;
            let volatileText = tail.text;
            let tailCarries = tail.carries || ['hear', 'see'];
            if (sceneChanged && !w.intents.length) {
                // The tail shows the newest memory of any source (a cached thumbnail can follow the live frame), the cue
                // is the live frame that changed: the invitation is about that frame, shown in the tail's picture slot.
                const bound = context.bindScene(tail, sceneCue);
                volatileText = bound.text + '\n\nNote: what is on screen just changed — an ambient reaction is welcome.';
                tailCarries = bound.carries;
            }
            if (sound) volatileText += `\n\nNote: a "${sound.label}" sound was just detected on stream.`;

            if (!await this._stillOwned(w)) return;
            const provider = await this._providerFor(w);
            if (!await this._stillOwned(w)) return;
            const allowed = this._aiGuard(w);
            const admit = this._aiAdmit(w, allowed);
            // The offered intents stay queued until a plan renders them; a pass that sends nothing keeps the hard ones only.
            const keepHard = () => { if (this._isCurrent(w)) w.intents = w.intents.filter(i => !offered.includes(i) || !i.soft); };
            if (!await admit()) {
                // Another run of this worker was refused while this pass was building: the streamer still gets an answer later.
                if (this._refusal(w).remainingMs() > 0) keepHard();
                return;
            }
            const ticket = this._refusal(w).begin();
            let attempt = null;
            const res = await director.plan({
                stableText: stable.text, volatileText, maxLines: linesAllowed,
                provider, ownerUserId: w.userId, cacheKey: `aiv:${w.userId}`, guard: admit, onOutcome: (a) => { attempt = a; },
                carries: [...new Set([...(stable.carries || ['hear', 'see']), ...tailCarries])],
                prepareVolatile: (fence) => this._prepareDirectorText(w, volatileText, () => this._maySendFor(w), admit, fence),
            });
            const waitMs = this._settleRun(w, ticket, attempt);
            if (!await this._stillOwned(w) || !await allowed()) return;
            w.lastTickAt = Date.now();
            w.lastChatId = Math.max(w.lastChatId, tail.chatMaxId || 0);
            w.stats.ticks++;
            // Only acknowledge intentions that were actually rendered, not new ones that arrived in an await.
            if (!res) {
                keepHard();
                const refused = attempt && attempt.kind === 'refused';
                await poster.log(w, { event: 'error', reason: refused ? `AI refused the director run (${attempt.code}), next try in ${Math.ceil(waitMs / 1000)}s`
                    : waitMs > 0 ? `director run held: AI refused another run, next try in ${Math.ceil(waitMs / 1000)}s` : 'director call failed or provider quiet' });
                return;
            }
            w.intents = w.intents.filter(i => !offered.includes(i));
            w.stats.cost += res.cost || 0;
            const receipt = {};
            const accepted = await this._acceptPlan(w, res.plan, bots, offered, receipt);
            if (!await this._stillOwned(w)) return;
            await poster.log(w, {
                event: 'tick', reason: passReason(res.plan.notes || (res.plan.skip ? 'director: skip' : `planned ${accepted} line(s)`), receipt.pass),
                text: accepted ? res.plan.lines.slice(0, accepted).map(l => `${l.bot} to ${l.target}${l.reply_to ? '@' + l.reply_to : ''}`).join(', ') : null,
                tokens_in: res.usage.input, tokens_cached: res.usage.cached, tokens_out: res.usage.output, cost_usd: res.cost, model: res.model,
            });
            for (const id of res.plan.threads_close || []) { const n = parseInt(id, 10); if (n) { try { await db.closeAiViewerThread(n); } catch { /* */ } } }
            try { await db.closeStaleAiViewerThreads(w.userId, s.thread_idle_close_sec, s.max_thread_turns); } catch { /* */ }
        } finally {
            w.ticking = false;
            if (this._isCurrent(w)) {
                if (await this._killActive()) await this._stopOwn(w, { fold: false });
                // A hard intent that arrived during the pass comes soon, but never inside AI's refusal wait.
                else if (this._isCurrent(w)) this._scheduleTick(w, w.intents.some(i => !i.soft && !offered.includes(i))
                    ? Math.max(2500, this._refusal(w).remainingMs()) : this._cadenceMs(w));
            }
        }
    }

    async _logSkip(w, reason) {
        w.stats.skips++;
        if (Date.now() - w.lastSkipLogAt > SKIP_LOG_EVERY_MS) { w.lastSkipLogAt = Date.now(); await poster.log(w, { event: 'skip', reason }); }
    }

    /**
     * Validate + enqueue a plan. Returns the number of accepted lines. When the plan reaches the scheduler as a
     * director pass, receipt.pass gets that pass's own counts and factors (nothing for a skip or an empty plan).
     */
    async _acceptPlan(w, plan, bots, consumed, receipt = {}) {
        if (!plan || plan.skip || !plan.lines.length) return 0;
        const s = w.settings;
        const byName = new Map(bots.map(b => [b.username.toLowerCase(), b]));
        const streamerIntent = consumed.find(i => i.kind === 'streamer');
        const out = [];
        let botTargets = 0;
        let lastBot = null;
        let repeats = 0;   // word-for-word repeats of recent lines: not new, counted for the backoff
        for (const raw of plan.lines) {
            const bot = byName.get(String(raw.bot || '').toLowerCase());
            if (!bot) continue;
            if (lastBot === bot.username) continue;
            let text = poster.clean(raw.text, s.max_words);
            if (!text) continue;
            const n = norm(text);
            if (w.recentLines.includes(n)) { repeats++; continue; }
            const mod = poster.moderate(text);
            if (!mod.ok) { await poster.log(w, { event: 'skip', bot_username: bot.username, text, reason: mod.reason }); continue; }
            const target = ['viewer', 'bot', 'streamer', 'ambient'].includes(raw.target) ? raw.target : 'ambient';
            if (target === 'bot') {
                const maxBot = Math.floor((s.bot_to_bot_ratio || 0) * Math.max(1, plan.lines.length) + 0.5);
                if (botTargets >= Math.max(0, maxBot) && (s.bot_to_bot_ratio || 0) < 0.79) { await poster.log(w, { event: 'skip', bot_username: bot.username, text, reason: 'bot-to-bot ratio' }); continue; }
                botTargets++;
            }
            // Threads and the recent-lines memory are side effects of admission, not of
            // planning: they happen below, only for lines the scheduler actually accepted —
            // a novelty-rejected line must neither open a thread nor suppress later lines.
            lastBot = bot.username;
            const spec = raw.thread || null;
            const threadId = spec && /^\d+$/.test(String(spec)) ? parseInt(spec, 10) : null;
            out.push({ bot: bot.username, botRow: bot, text, target, replyTo: raw.reply_to || null, threadId, threadSpec: spec, topic: raw.topic || null, delay_ms: Math.max(0, Math.min(45000, parseInt(raw.delay_ms, 10) || 0)), reason: clip(raw.reason, 120), replyToId: (target === 'streamer' && streamerIntent) ? streamerIntent.msgId : null });
        }
        const passed = out.length || repeats;
        const accepted = passed ? w.scheduler.enqueue(out, { pass: true, repeats }) : [];
        // This pass's own counts for its tick receipt, read right after the enqueue and before any await,
        // so a second pass running at the same time cannot put its numbers on this receipt.
        const sch = w.scheduler;
        if (passed && sch.lastPass && typeof sch.backoffFactor === 'function') receipt.pass = { ...sch.lastPass, factor: this._noveltyFactor(w), would: sch.backoffFactor(), on: w.noveltyBackoff === true };
        // Thread creation is a side effect only for lines the scheduler accepted, and a line with
        // `thread: new` must not be posted before its thread exists (the scheduler may fire in
        // 250 ms while the DB lookup is slow). Attach a ready promise to each accepted new-thread
        // line synchronously, serially so max_open_threads is honored, and have _post await it.
        const pendingThreads = [];
        let threadChain = Promise.resolve();
        for (const item of accepted) {
            const n = norm(item.text);
            w.recentLines.push(n); if (w.recentLines.length > 30) w.recentLines.shift();
            if (item.threadSpec === 'new' && item.threadId == null) {
                const prev = threadChain;
                const ready = prev.then(async () => {
                    try {
                        const kind = item.target === 'bot' ? 'bot_bot' : item.target === 'streamer' ? 'bot_streamer' : 'bot_viewer';
                        const open = await db.getOpenAiViewerThreads(w.userId, 10);
                        if (open.length < (s.max_open_threads || 3)) {
                            const t = await db.createAiViewerThread({ channel_user_id: w.userId, stream_id: w.streamId, kind, participants: [item.bot, item.replyTo].filter(Boolean), topic: item.topic ? clip(item.topic, 80) : null, awaiting: item.target === 'bot' ? item.replyTo : null });
                            item.threadId = t && t.id;
                        }
                    } catch { item.threadId = null; }
                });
                threadChain = ready.catch(() => {});
                item.threadReady = ready.catch(() => {});
                pendingThreads.push(item.threadReady);
            }
        }
        // The backoff note is logged only after every accepted new-thread line has its ready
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
        // A `thread: new` line waits here until its thread row exists, so a slow DB lookup by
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
    async _fastPath(w, { line, bots: named, replyTo, msgId }) {
        const s = w.settings;
        const waitMs = Math.max(0, (s.mention_fast_path_sec || 0) * 1000);
        const nextIn = w.nextTickAt ? w.nextTickAt - Date.now() : Infinity;
        if (nextIn <= waitMs + 1500) { this._scheduleTick(w, Math.min(nextIn, 1500)); return; }   // the director will handle it in time
        if (this._refusal(w).remainingMs() > 0) return;   // AI refused the last run: the streamer intent stays queued for the tick
        const st = await budget.status(w.userId);
        if (!st.active || st.mode === 'silent' || w.paused) return;
        const muted = new Set(((s.runtime && s.runtime.muted) || []).map(x => String(x).toLowerCase()));
        const pool = w.bots.filter(b => !muted.has(b.username.toLowerCase()));
        if (!pool.length) return;
        const bot = (named.length && pool.find(b => b.username === named[0])) || pool[Math.floor(Math.random() * pool.length)];
        await this._maybeVision(w, true, { mode: st.mode });
        const stable = await context.stablePrefix({ userId: w.userId, stream: w.stream, bots: pool, settings: s, cacheHolder: w });
        const heard = await context.heardBlock(w.stream, s);
        const seen = await context.seenBlock(w.stream, s);
        const situation = [
            heard.text ? `Heard on stream recently:\n${heard.text.split('\n').slice(-6).join('\n')}` : '',
            seen.text ? `On screen (${context.ago(seen.ageMs)}): ${seen.text}` : '',
        ].filter(Boolean).join('\n\n');
        const allowed = this._aiGuard(w);
        const admit = this._aiAdmit(w, allowed);
        const provider = await this._providerFor(w);
        if (!await admit()) return;
        const carries = [...new Set([...(stable.carries || ['hear', 'see']), ...context.carriedBy({ text: heard.text }, seen)])];
        const ticket = this._refusal(w).begin();
        let attempt = null;
        const r = await director.quickReply({ stableText: stable.text, situationText: situation, bot, streamerLine: clip(line, 220), maxWords: s.max_words, provider, ownerUserId: w.userId, cacheKey: `aiv:${w.userId}`, guard: admit, carries, onOutcome: (a) => { attempt = a; } });
        this._settleRun(w, ticket, attempt);
        if (!r || !r.text || !await allowed()) return;
        const text = poster.clean(r.text, s.max_words);
        const mod = text ? poster.moderate(text) : { ok: false, reason: 'empty' };
        if (!mod.ok) { await poster.log(w, { event: 'skip', bot_username: bot.username, text, reason: mod.reason }); return; }
        w.stats.cost += r.cost || 0;
        w.intents = w.intents.filter(i => i.kind !== 'streamer');   // handled — the next pass must not double-reply
        w.recentLines.push(norm(text)); if (w.recentLines.length > 30) w.recentLines.shift();
        await poster.log(w, { event: 'mention', bot_username: bot.username, target: `streamer:${replyTo}`, text, reason: 'fast path — streamer addressed chat', tokens_in: r.usage.input, tokens_cached: r.usage.cached, tokens_out: r.usage.output, cost_usd: r.cost, model: r.model });
        w.scheduler.enqueue([{ bot: bot.username, botRow: bot, text, target: 'streamer', replyTo, threadId: null, delay_ms: 0, reason: 'answering the streamer', replyToId: msgId || null }], { basePrio: 3 });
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
        const seen = await context.seenBlock(w.stream, s);
        const bar = periodicDue ? Math.min(maxAgeSec, periodicSec) : maxAgeSec;
        if (seen.ageMs != null && seen.ageMs < bar * 1000) return;
        if (this._refusal(w).remainingMs() > 0) return;   // refused while the memory was being read
        const provider = await this._providerFor(w);
        if (provider && !provider.credentialSubject) return;            // no usable payer: never the site's AI by accident
        const allowFfmpeg = policy !== 'thumbnail';
        const credentialSubject = provider ? provider.credentialSubject : null;
        const guard = this._lookGuard(w, { addressed, allowFfmpeg, credentialSubject });
        const meter = { ownerUserId: w.userId, source: budget.SOURCE, credentialSubject, guard, hears: this._lookHears(w, guard),
            reserve: () => budget.reserveLook(w.userId) };
        if (periodicDue) w.lastPeriodicVisionAt = now;
        const p = Promise.resolve().then(() => context.wantFreshFrame(w.stream, { maxAgeSec: bar, allowFfmpeg, meter })).catch(() => false);
        if (!addressed) {
            p.then(async (ok) => { if (ok) await poster.log(w, { event: 'vision', reason: 'periodic frame analyzed' }); }).catch(() => {});
            return;
        }
        let timer = null;
        const t = new Promise((res) => { timer = setTimeout(() => res(false), VISION_WAIT_MS); });
        const analyzed = await Promise.race([p, t]);
        clearTimeout(timer);
        if (analyzed === true) await poster.log(w, { event: 'vision', reason: 'fresh frame analyzed (shared memory pipeline)' });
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
            senses: { heard_age_ms: heard.ageMs, heard_lines: heard.count, seen_age_ms: seen.ageMs, seen_text: seen.text, stable_prefix_chars: w.stable ? w.stable.text.length : null, stable_cached_since: w.stable ? w.stable.at : null } };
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
        const stable = await context.stablePrefix({ userId: w.userId, stream: w.stream, bots: w.bots, settings: s, cacheHolder: temp ? null : w });
        const tail = await context.volatileTail({ userId: w.userId, stream: w.stream, settings: s, sinceChatId: Math.max(0, (w.lastChatId || 0) - 25), botNames: new Set(w.bots.map(b => b.username.toLowerCase())), intents: w.intents, mode: 'normal', linesAllowed: s.lines_per_tick, botShare: w.scheduler.botShare() });
        let volatileText = tail.text;
        const live = () => temp ? ((this.workerForUser(userId)?.streamId ?? w.streamId) === w.streamId) : this._isCurrent(w);
        const res = await director.plan({
            stableText: stable.text, volatileText: tail.text, maxLines: s.lines_per_tick, provider: await this._providerFor(w),
            ownerUserId: w.userId, cacheKey: `aiv:${w.userId}`, temperature: 0.9,
            carries: [...new Set([...(stable.carries || ['hear', 'see']), ...(tail.carries || ['hear', 'see'])])],
            guard: live, prepareVolatile: async (fence) => {
                const prepared = await this._prepareDirectorText(w, tail.text, live, null, fence);
                volatileText = prepared ?? tail.text;
                return prepared;
            },
        });
        return { plan: res ? res.plan : null, usage: res ? res.usage : null, cost: res ? res.cost : null, model: res ? res.model : null, context: { stable_chars: stable.text.length, volatile_chars: volatileText.length, sources: tail.sources }, stable_preview: stable.text.slice(0, 1200), volatile_preview: volatileText.slice(0, 1500) };
    }

    nudge(userId) { const w = this.workerForUser(userId); if (!w) return false; this._scheduleTick(w, 500); return true; }
}

module.exports = new AiViewersEngineV3();
