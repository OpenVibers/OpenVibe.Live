/* ───────────────────────────────────────────────────────────────
   ov-viewer-health.js — the shared "is the picture actually moving?" layer for every player.

   The channel's live player, the home page's featured block and the VOD/clip player all show a
   picture that can stop moving while everything else looks fine: the signaling websocket is open,
   the transport says "connected", the audio keeps playing. The viewer sees a frozen picture and
   nothing else explains it (plan L23, 2026-10-31: stream 2833 froze a few seconds in and a
   reload played fine).

   This module is the one place that knows how to answer "is it frozen?" and what to do about it:

     · telemetry  every 5 s the player sends one small message with the decoder's own numbers
                  (framesDecoded, framesDropped, packetsLost, jitter, jitterBufferDelay, the codec
                  and the decoder implementation). The server counts the freezes it sees.
     · recovery  a ladder, in steps, cheapest first:
                     1. ask for a keyframe (the server asks the broadcaster's encoder for one,
                        at most one ask per consumer every 2 s),
                     2. restart the receive transport (a fresh one, the media session rebuilt),
                     3. rebuild the whole viewer session.
                  The page is never reloaded.
     · notice    a small "The picture froze. Reconnecting…" line with a "Copy debug info" button
                  that copies a report the owner can paste to us: the stream, the time, the
                  browser, the codec, the decoder, the last telemetry sample and the steps taken.
                  The report never carries a token, a cookie or anything else personal.

   The ladder is a plain state machine with no DOM in it, so a test can drive it with a fake
   clock (test/viewer-health.test.js) and check the order of the steps.
   ─────────────────────────────────────────────────────────────── */

(function () {
    'use strict';
    if (window.OVViewerHealth) return;

    /* How long a picture may stand still before we call it frozen, how many keyframes we ask
       for before we restart the transport, and how long each step is given. */
    const T = {
        freezeMs: 1500,          // no new decoded frame for this long while connected = frozen
        serverFreezeMs: 2000,    // the server's own threshold (a freeze it counts and logs)
        keyframeLimit: 3,        // three keyframe asks, then the transport is restarted
        keyframeIntervalMs: 2000,// the server takes one keyframe ask per consumer every 2 s
        restartAfterMs: 8000,    // eight seconds of asking = restart the transport anyway
        rebuildAfterMs: 8000,    // a restarted transport gets eight seconds before a full rebuild
        silentMs: 20000,         // no initial frame or video packets for this long: probe startup
        // A transport that has not shown a frame yet is starting, not frozen: its first frame needs a keyframe from
        // the encoder, and a restart of the viewer's own making must not be fed by its own start-up (12-17: six of
        // the week's freezes began within 15 s of a fresh transport, because its first frame had not come 1.5 s
        // after its packets). This is how long it gets from its first video packet; a freeze that begins then is
        // tagged, not hidden. After a restart this grace is capped by the existing rebuild deadline.
        firstFrameMs: 5000,
        telemetryMs: 5000,       // one telemetry message every five seconds
        pollMs: 1000,            // how often the decoder's numbers are read
        stuckMs: 4000,           // frames decode but none reaches the screen for this long, on screen = a stuck picture
        // How far behind live a viewer may drift before it is brought back to the live edge: the time the frames of
        // the last sample spent in the jitter buffer (the difference between two samples — the sum over the count is
        // the average since the stream started, not the delay now), over this many samples in a row while the picture
        // is moving. A fresh transport starts again at the live edge; the session averages seen in the 48 h to
        // 2026-12-17 peaked at 455 ms (stream 3408), so this is a guard, not an everyday event.
        behindLiveMs: 1500,
        behindLiveSamples: 3,
        catchUpEveryMs: 120000,  // …and never a catch-up more often than this, for as long as the viewer stays on
        // Pictures that arrive but are not drawn (12-30, Chrome 159: packetsLost=0 framesReceived=11254 framesDecoded=5235
        // framesDropped=2214 for an hour): more than a third of them over ten seconds, with nothing lost, is a device that
        // cannot keep up. A keyframe or a new transport cannot help it; the page makes room instead, one step every ten
        // seconds that the one before did not help, and gives it back after five minutes of a device that keeps up.
        deviceWindowMs: 10000,
        deviceShare: 1 / 3,
        roomStepMs: 10000,
        roomWellMs: 300000,
    };

    const STAGE_LABEL = {
        0: 'playing',
        1: 'asking for a keyframe',
        2: 'restarting the transport',
        3: 'rebuilding the session',
    };

    /* ── the recovery ladder ─────────────────────────────────────────────── */

    /**
     * The recovery ladder. Pure: it takes the time from opts.now() and returns the next step.
     *   markFrame()      a new decoded frame arrived (the picture moved)
     *   setConnected()   the transport is up (or down)
     *   setSourceHold()  the source's picture is paused, black, gone or not sending: wait for it
     *   tick()           → { action: 'keyframe' | 'restart-transport' | 'rebuild' | 'wait' | 'none' }
     */
    function createLadder(opts = {}) {
        const now = opts.now || (() => Date.now());
        const th = Object.assign({}, T, opts.thresholds || {});
        // A viewer who needed a restart a moment ago is given more keyframe asks, and more time, before the next one: a
        // decoder that cannot decode this stream, or a source that keeps stalling, was restarted four times in a minute
        // without a picture (stream 3393, 2026-12-16). The first restart is as quick as ever; opts.restarts is how many
        // the session has already had.
        let backoff = Math.pow(2, Math.max(0, Math.min(2, Number(opts.restarts) || 0)));
        let keyframeLimit = th.keyframeLimit * backoff;
        let restartAfterMs = th.restartAfterMs * backoff;
        let rebuildAfterMs = th.rebuildAfterMs * backoff;
        // A fresh transport that follows a ladder restart starts at stage 2: the keyframe asks
        // were already spent on the previous transport, so a still-frozen picture rebuilds the
        // whole session after the stage-2 grace period instead of asking all over again.
        let stage = Math.max(0, Math.min(3, Number(opts.startStage) || 0));
        let stageAt = now();
        let lastFrameAt = now();
        let lastAskAt = 0;
        let keyframeAsks = 0;
        let freezeCount = 0;
        let freezeMs = 0;
        let freezeStartedAt = null;   // when the picture stopped, or null while it moves (a clock may start at 0)
        let connected = false;
        let held = false;
        let holdReason = '';
        // Once this transport has shown a picture, a quiet sender may stay quiet indefinitely.
        // A first-frame timeout is not a post-start liveness test.
        let hasFrame = false;
        let packetsSinceFrame = false;
        let lastPacketAt = now();
        let firstPacketAt = null;     // when this transport's first video packet arrived (null until then)
        let lastFreezeFresh = false;  // the last freeze began before this transport showed a frame
        let device = false;           // pictures arrive but this device does not draw them (deviceCase): no recovery
        // Whose the last freeze was when it began: 'device' for one the ladder let be because this device does not draw
        // what arrives, '' for any other (a start-up without a first frame among them). Kept with the freeze like
        // lastFreezeFresh: a first frame that comes before the telemetry does not make a start-up freeze the device's.
        let lastFreezeCause = '';

        // A late first packet cannot extend the deadline of a transport the ladder already restarted.
        const inFirstFrameGrace = (at) => !hasFrame && firstPacketAt !== null
            && at - firstPacketAt < th.firstFrameMs
            && (stage < 2 || (stage === 2 && at - stageAt < rebuildAfterMs));

        const closeFreeze = (at) => {
            if (freezeStartedAt === null) return;
            freezeMs += Math.max(0, at - freezeStartedAt);
            freezeStartedAt = null;
        };

        return {
            thresholds: th,
            get stage() { return stage; },
            get stageLabel() { return STAGE_LABEL[stage] || 'playing'; },
            get keyframeAsks() { return keyframeAsks; },
            get freezeCount() { return freezeCount; },
            /** Total time the picture stood still, including the freeze that is running now. */
            get freezeMs() { return freezeMs + (freezeStartedAt !== null ? Math.max(0, now() - freezeStartedAt) : 0); },
            get connected() { return connected; },
            get hasFrame() { return hasFrame; },
            /** The last freeze began on a transport that had not shown a frame yet (its first frame never came in time). */
            get lastFreezeFresh() { return lastFreezeFresh; },
            /** Whose the last freeze was when it began: 'device' (the ladder let it be, see setDevice) or ''. */
            get lastFreezeCause() { return lastFreezeCause; },
            /**
             * This transport has not shown a frame yet and is inside its first-frame grace: starting, not frozen (the rule
             * tick() waits on). The telemetry carries it, so the server does not count what the player is waiting out.
             */
            get starting() {
                return connected && !held && inFirstFrameGrace(now());
            },
            get stalledFor() { return now() - lastFrameAt; },
            get held() { return held; },
            get holdReason() { return holdReason; },
            get backoff() { return backoff; },
            get device() { return device; },
            /**
             * Pictures arrive but this device does not draw them (deviceCase): a keyframe, a new transport or a new session
             * cannot help, so the ladder does not climb. A still picture is still a freeze, counted once (and reported as
             * cause=device, so it is not read as ours).
             */
            setDevice(on) {
                const next = !!on;
                if (next === device) return;
                device = next;
                stage = 0; stageAt = 0; keyframeAsks = 0; lastAskAt = 0;
            },
            /**
             * The source's picture is paused, black, gone or not sending: the viewer is not at fault, and nothing it does
             * (keyframe asks, a new transport, a new session) can bring the picture back. The ladder waits until the source
             * is back, then starts again from that moment. A picture that is still frozen while held is still a freeze, and
             * is counted and tagged (so a source outage is not read as the viewer's own fault).
             */
            setSourceHold(on, reason) {
                const next = !!on;
                if (next === held) { if (next && reason) holdReason = String(reason); return; }
                held = next;
                holdReason = next ? String(reason || 'source') : '';
                stage = 0; stageAt = 0; keyframeAsks = 0; lastAskAt = 0;
                // A picture that was already frozen stays one freeze, and its time keeps counting while held. On release the
                // ladder starts again from now, so a picture that comes back gets the usual grace for its first frame.
                if (!next) { lastFrameAt = now(); lastPacketAt = now(); packetsSinceFrame = false; firstPacketAt = null; }
            },
            /** The transport is up (or went down): a fresh transport has not delivered a frame yet. */
            setConnected(v) {
                const next = !!v;
                if (next === connected) return;
                connected = next;
                if (connected) { lastFrameAt = now(); lastPacketAt = now(); packetsSinceFrame = false; firstPacketAt = null; }
                else { stage = 0; stageAt = 0; keyframeAsks = 0; lastAskAt = 0; }
            },
            /**
             * How many transport restarts this viewer has needed lately (the back-off above). A monitor that lives
             * across restarts brings the number up to date when a fresh transport takes over.
             */
            setRestarts(n) {
                const next = Math.pow(2, Math.max(0, Math.min(2, Number(n) || 0)));
                if (next === backoff) return;
                backoff = next;
                keyframeLimit = th.keyframeLimit * backoff;
                restartAfterMs = th.restartAfterMs * backoff;
                rebuildAfterMs = th.rebuildAfterMs * backoff;
            },
            /**
             * A fresh transport is on its way — this ladder asked for it (a restart), or the player got one for another
             * reason (the source moved, the old transport failed). Until its stats arrive nothing is judged; then its
             * first frame gets the usual grace from that moment. `startStage` is where the new transport starts: 2 when
             * the keyframe asks were already spent on the one before, so a picture that stays frozen rebuilds the
             * session after the grace instead of asking the same encoder again.
             *
             * The freeze count starts again with the transport, as it does with a new monitor: the server starts a new
             * tracker for a fresh transport and reads a rise of this number as a new freeze.
             */
            freshTransport(startStage = 0) {
                connected = false;
                stage = Math.max(0, Math.min(3, Number(startStage) || 0));
                stageAt = now();
                lastFrameAt = now();
                lastAskAt = 0;
                keyframeAsks = 0;
                freezeCount = 0;
                freezeMs = 0;
                freezeStartedAt = null;
                hasFrame = false;
                packetsSinceFrame = false;
                lastPacketAt = now();
                firstPacketAt = null;
                lastFreezeFresh = false;
                lastFreezeCause = '';
            },
            /** A new decoded frame: the picture moved. */
            markFrame(at) {
                const t0 = typeof at === 'number' ? at : now();
                lastFrameAt = t0;
                hasFrame = true;
                packetsSinceFrame = false;
                if (stage !== 0) { stage = 0; stageAt = 0; keyframeAsks = 0; lastAskAt = 0; }
                closeFreeze(t0);
            },
            /** Video packets arrived (the inbound packet count rose). */
            markPackets(at) {
                lastPacketAt = typeof at === 'number' ? at : now();
                packetsSinceFrame = true;
                if (firstPacketAt === null) firstPacketAt = lastPacketAt;
            },
            /** One step of the ladder. Returns what the caller should do now. */
            tick() {
                const t0 = now();
                if (!connected) return { action: 'none', stage, reason: 'not-connected', stalledFor: 0 };
                const stalledFor = t0 - lastFrameAt;
                if (held) {
                    // Waiting for the source. A picture that is still counts as a freeze (once), tagged with the reason.
                    if (stalledFor >= th.freezeMs) {
                        if (freezeStartedAt === null) { freezeStartedAt = lastFrameAt; freezeCount++; lastFreezeFresh = !hasFrame; lastFreezeCause = ''; }
                    } else {
                        closeFreeze(t0);
                    }
                    return { action: 'none', stage, stalledFor, held: true, reason: 'source-held' };
                }
                // A fresh transport that has not shown a frame is probed as ever, on any device.
                if (device && hasFrame) {
                    if (stalledFor >= th.freezeMs && freezeStartedAt === null) { freezeStartedAt = lastFrameAt; freezeCount++; lastFreezeFresh = !hasFrame; lastFreezeCause = 'device'; }
                    else if (stalledFor < th.freezeMs) closeFreeze(t0);
                    return { action: 'none', stage, stalledFor, reason: 'device' };
                }
                if (stalledFor < th.freezeMs) {
                    closeFreeze(t0);
                    return { action: 'none', stage, stalledFor };
                }
                // No new decodable input is not a freeze after startup. Transport, track, and source events still
                // handle real disconnects. An unanswered startup (even with no RTP) still gets the timed probe.
                if (!packetsSinceFrame && (hasFrame || t0 - lastPacketAt < th.silentMs)) {
                    closeFreeze(t0);
                    return { action: 'none', stage, stalledFor, reason: 'quiet' };
                }
                // Suppress recovery only while both the first-frame grace and any existing rebuild budget last.
                if (inFirstFrameGrace(t0)) {
                    return { action: 'none', stage, stalledFor, reason: 'starting' };
                }
                // A freeze lasts from the moment the picture stopped. The 2 s threshold is the
                // server's rule for calling it a freeze; the duration is measured from the stop.
                if (freezeStartedAt === null) {
                    freezeStartedAt = lastFrameAt;
                    freezeCount++;
                    lastFreezeFresh = !hasFrame;
                    lastFreezeCause = '';
                }
                if (stage === 0) {
                    stage = 1; stageAt = t0; keyframeAsks = 1; lastAskAt = t0;
                    return { action: 'keyframe', stage, stalledFor, keyframeAsks };
                }
                if (stage === 1) {
                    if (keyframeAsks >= keyframeLimit || t0 - stageAt >= restartAfterMs) {
                        stage = 2; stageAt = t0;
                        return { action: 'restart-transport', stage, stalledFor, keyframeAsks };
                    }
                    if (t0 - lastAskAt >= th.keyframeIntervalMs) {
                        keyframeAsks++; lastAskAt = t0;
                        return { action: 'keyframe', stage, stalledFor, keyframeAsks };
                    }
                    return { action: 'wait', stage, stalledFor, keyframeAsks };
                }
                if (stage === 2) {
                    if (t0 - stageAt >= rebuildAfterMs) {
                        stage = 3; stageAt = t0;
                        return { action: 'rebuild', stage, stalledFor, keyframeAsks };
                    }
                    return { action: 'wait', stage, stalledFor, keyframeAsks };
                }
                return { action: 'wait', stage, stalledFor, keyframeAsks };
            },
        };
    }

    /* ── the device, not the network (12-30) ─────────────────────────────── */

    /**
     * Nothing arrives, or it arrives and is not drawn? From the decoder's own counts (cumulative, oldest first:
     * { at, framesReceived, framesDecoded, framesDropped, packetsLost }) over the last ten seconds:
     *   'device'   pictures arrive, none is lost, and more than a third of them are dropped or not decoded;
     *   'network'  nothing arrives, or some is lost: today's cure (a keyframe, a new transport) is right;
     *   'ok'       the device keeps up;
     *   'stuck'    pictures arrive, none is lost, and not one is decoded for the whole ten seconds: a decoder that
     *              cannot decode what it has (a lost reference waiting for a keyframe) is not a slow one, and a keyframe
     *              or a new transport is the cure again;
     *   ''         not enough to say (under ten seconds of counts, or a browser without them).
     * The undrawn are the pictures not decoded, or the dropped if those are more: Chrome counts its drops before the
     * decoder (framesDropped is part of received - decoded), so the two are never added up.
     */
    function deviceCase(samples, opts = {}) {
        const th = Object.assign({}, T, opts.thresholds || {});
        const list = (samples || []).filter((x) => x && typeof x.at === 'number');
        const last = list[list.length - 1];
        if (!last) return '';
        let base = null;
        for (let i = list.length - 2; i >= 0 && !base; i--) if (last.at - list[i].at >= th.deviceWindowMs) base = list[i];
        if (!base) return '';
        const d = (k) => { const a = num(last[k]), b = num(base[k]); return a === null || b === null ? null : a - b; };
        const received = d('framesReceived'), decoded = d('framesDecoded');
        if (received === null || decoded === null) return '';
        if (!(received > 0) || (d('packetsLost') || 0) > 0) return 'network';
        const share = Math.max(received - decoded, d('framesDropped') || 0, 0) / received;
        if (share <= th.deviceShare) return 'ok';
        return decoded > 0 ? 'device' : 'stuck';
    }

    const ROOM_KEY = 'ov_room';

    /**
     * The page makes room for a device that cannot keep up. `steps` ({ on(), off() }, cheapest first) are taken one at a
     * time: the first at once, each next one when the device still could not keep up ten seconds after the one before.
     * Five minutes of a device that keeps up, watched the whole time (unseen() starts them again), give everything back.
     * How far it went is kept for this visit (`store`, sessionStorage), so the next stream starts there (resume()).
     *   update(strained)  one fresh verdict: true = still not drawing, false = keeping up → 'step' | 'wait' | 'well' | 'undo' | 'none'
     */
    function createRoom({ now = () => Date.now(), steps = [], store = null, thresholds } = {}) {
        const th = Object.assign({}, T, thresholds || {});
        let level = 0, stepAt = 0, wellSince = null;
        const save = () => { try { if (store) { if (level) store.setItem(ROOM_KEY, String(level)); else store.removeItem(ROOM_KEY); } } catch { /* */ } };
        const up = (to) => { while (level < Math.min(to, steps.length)) { try { steps[level].on(); } catch { /* */ } level++; } stepAt = now(); };
        const down = () => { while (level > 0) { level--; try { steps[level].off(); } catch { /* */ } } wellSince = null; };
        return {
            get level() { return level; },
            get steps() { return steps.length; },
            resume() {
                let kept = 0;
                try { kept = Number(store && store.getItem(ROOM_KEY)) || 0; } catch { /* */ }
                if (kept > level) up(kept);
                return level;
            },
            update(strained) {
                const t = now();
                if (strained) {
                    wellSince = null;
                    if (level >= steps.length || (level && t - stepAt < th.roomStepMs)) return 'wait';
                    up(level + 1); save();
                    return 'step';
                }
                if (!level) return 'none';
                if (wellSince === null) wellSince = t;
                if (t - wellSince < th.roomWellMs) return 'well';
                down(); save();
                return 'undo';
            },
            /** The device is not watched for a while (hidden, off screen, held): the well minutes start again. */
            unseen() { wellSince = null; },
            /** The stream is left: the page is given back; how far it went stays kept for this visit. */
            release() { down(); },
        };
    }

    /**
     * The page's steps, on a page that shows `keep()` (the stream's own video):
     *   1. the page's own work: Calm (data-ov-motion=reduced) and lite (.rs-lite) on this page only, never the person's
     *      setting, with no glass blur and no motion in chat;
     *   2. other videos on the page (previews, moving thumbnails: the muted ones) pause, and stay paused while it lasts.
     */
    function pageRoomSteps(keep) {
        const html = () => document.documentElement;
        /**
         * The data-ov-motion the person's setting puts on the page now, as the Shared loader paints it (theme-loader.js
         * applyDisplay: Off → off, Calm (or Auto on a calm device) → reduced, Full → full, Auto → none), or undefined when
         * the loader cannot say. Read at the moment the page is given back, so a setting changed meanwhile is the one shown.
         */
        const chosenMotion = () => {
            try {
                const L = typeof window !== 'undefined' && window.OpenVibeThemeLoader;
                const D = L && L.display;
                if (!D || typeof D.get !== 'function' || typeof D.motion !== 'function') return undefined;
                const m = D.motion();
                return m === 'off' ? 'off' : m === 'calm' ? 'reduced' : D.get().motion === 'full' ? 'full' : null;
            } catch { return undefined; }
        };
        let motionWas, motionSet = false, liteAdded = false;
        const paused = new Set();
        const other = (v) => v && v.tagName === 'VIDEO' && v !== (keep && keep()) && v.muted;
        const onPlay = (e) => { const v = e.target; if (other(v)) { paused.add(v); try { v.pause(); } catch { /* */ } } };
        return [
            {
                on() {
                    const el = html();
                    ensureStyles();
                    el.setAttribute('data-ov-room', '');
                    motionWas = el.getAttribute('data-ov-motion');
                    motionSet = !motionWas || motionWas === 'full';
                    if (motionSet) el.setAttribute('data-ov-motion', 'reduced');
                    liteAdded = !el.classList.contains('rs-lite');
                    if (liteAdded) el.classList.add('rs-lite');
                },
                off() {
                    const el = html();
                    el.removeAttribute('data-ov-room');
                    // The person's own choice stays, made before or meanwhile (12-30, #2171's review: Full, then the room's
                    // Calm, then the person chose Calm, came back as Full): their setting now, not the attribute before.
                    if (motionSet) {
                        const chosen = chosenMotion();
                        if (chosen !== undefined) {
                            if (chosen) el.setAttribute('data-ov-motion', chosen); else el.removeAttribute('data-ov-motion');
                        } else if (el.getAttribute('data-ov-motion') === 'reduced') {
                            if (motionWas) el.setAttribute('data-ov-motion', motionWas); else el.removeAttribute('data-ov-motion');
                        }
                    }
                    if (liteAdded) el.classList.remove('rs-lite');
                    motionSet = liteAdded = false;
                },
            },
            {
                on() {
                    document.querySelectorAll('video').forEach((v) => { if (other(v) && !v.paused) { paused.add(v); try { v.pause(); } catch { /* */ } } });
                    document.addEventListener('play', onPlay, true);
                },
                off() {
                    document.removeEventListener('play', onPlay, true);
                    paused.forEach((v) => { if (v.isConnected && v.paused) { try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch { /* */ } } });
                    paused.clear();
                },
            },
        ];
    }

    /* ── the telemetry sample ───────────────────────────────────────────── */

    const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
    const str = (v, max = 64) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, max) : '');

    /**
     * The average time a frame spent in the jitter buffer since the receiver was created, in ms.
     * `jitterBufferDelay` is the SUM over every frame (seconds), so it needs `jitterBufferEmittedCount` to mean anything
     * (24 s over 668 frames is 37 ms a frame, not 24 s late). It is an average over the whole session, so it is not how
     * far behind live the viewer is now (delayMs is). Null when the browser does not report the counts.
     */
    function bufferMs(sample) {
        const s = sample || {};
        const delay = num(s.jitterBufferDelay);
        const count = num(s.jitterBufferEmittedCount);
        if (delay === null || count === null || !(count > 0)) return null;
        return (delay / count) * 1000;
    }

    /**
     * How far behind live the viewer is now, in ms: the time the frames emitted since the previous sample spent in the
     * jitter buffer. The sum over the count is the average since the receiver was created, which hides a viewer that
     * was 30 ms behind for an hour and is 3 s behind now (it reads as 110 ms). The difference between two samples is
     * what the last second cost.
     *
     * Null without a previous sample (nothing to compare with), when the browser does not report the counts, when no
     * frame was emitted since, or when the sums went down (a new receiver counts from zero).
     */
    function delayMs(sample, previous) {
        const s = sample || {};
        const p = previous || {};
        const delay = num(s.jitterBufferDelay);
        const count = num(s.jitterBufferEmittedCount);
        const lastDelay = num(p.jitterBufferDelay);
        const lastCount = num(p.jitterBufferEmittedCount);
        if (delay === null || count === null || lastDelay === null || lastCount === null) return null;
        const frames = count - lastCount;
        if (!(frames > 0) || !(delay >= lastDelay)) return null;
        return ((delay - lastDelay) / frames) * 1000;
    }

    /**
     * The numbers we send every 5 s, read from the browser's own RTCInboundRtpStreamStats.
     * Everything is optional: a browser that does not report a field simply leaves it out.
     */
    function readStats(sample) {
        const s = sample || {};
        return {
            framesDecoded: num(s.framesDecoded),
            framesDropped: num(s.framesDropped),
            framesReceived: num(s.framesReceived),
            framesDiscarded: num(s.framesDiscarded),
            keyFramesDecoded: num(s.keyFramesDecoded),
            framesPerSecond: num(s.framesPerSecond),
            packetsReceived: num(s.packetsReceived),
            packetsLost: num(s.packetsLost),
            jitter: num(s.jitter),
            jitterBufferDelay: num(s.jitterBufferDelay),
            jitterBufferEmittedCount: num(s.jitterBufferEmittedCount),
            frameWidth: num(s.frameWidth),
            frameHeight: num(s.frameHeight),
            nackCount: num(s.nackCount),
            pliCount: num(s.pliCount),
            decoderImplementation: str(s.decoderImplementation, 48),
            codecId: str(s.codecId, 24),
            // How this viewer's media reaches the server (udp/host, tcp/host, udp/relay = TURN) and the round trip.
            path: str(s.path, 24),
            rttMs: num(s.rttMs),
        };
    }

    /** A telemetry message, ready to be sent over the signaling websocket. */
    function buildTelemetry({ streamId, stats = {}, freezeCount = 0, freezeMs = 0, codec = '', decoder = '', hold = '', delayMs = null, fresh = false, starting = false, cause = '' }) {
        return {
            type: 'sfu-viewer-telemetry',
            streamId: str(streamId, 32),
            data: {
                ...readStats(stats),
                codec: str(codec || stats.codecId, 32),
                decoder: str(decoder || stats.decoderImplementation, 48),
                freezeCount: num(freezeCount) || 0,
                freezeMs: num(freezeMs) || 0,
                // How far behind live the viewer was at this sample, in ms (null when it could not be measured).
                delayMs: num(delayMs),
                // Why the ladder is waiting for the source rather than recovering ('' when it is not).
                hold: str(hold, 32),
                // The last freeze began before this transport showed a frame (a start-up that never got its first frame).
                fresh: !!fresh,
                // This transport has not shown a frame yet and is inside its first-frame grace: the server must not count
                // it as frozen while it waits.
                starting: !!starting,
                // 'device': pictures arrive but this device does not draw them (no keyframe asks, no new transport), so a
                // freeze in this sample is the device's, not ours. '' otherwise.
                cause: cause === 'device' ? 'device' : '',
                at: Date.now(),
            },
        };
    }

    /* ── the freeze notice ──────────────────────────────────────────────── */

    let noticeEl = null;
    let styleEl = null;

    function ensureStyles() {
        if (styleEl || typeof document === 'undefined') return;
        styleEl = document.createElement('style');
        styleEl.id = 'ov-viewer-health-style';
        styleEl.textContent = [
            '.ov-freeze-notice{position:absolute;left:50%;top:12px;transform:translateX(-50%);z-index:40;box-sizing:border-box;',
            'display:flex;align-items:center;gap:10px;width:max-content;max-width:calc(100% - 24px);min-height:44px;padding:6px 6px 6px 12px;border-radius:999px;',
            'background:rgba(10,12,18,.72);-webkit-backdrop-filter:blur(14px) saturate(1.3);backdrop-filter:blur(14px) saturate(1.3);color:#fff;',
            'font:500 13px/1.25 Inter,system-ui,-apple-system,Segoe UI,sans-serif;letter-spacing:0;text-align:left;',
            'box-shadow:0 8px 28px rgba(0,0,0,.4),inset 0 0 0 1px rgba(255,255,255,.1);animation:ov-freeze-in .32s cubic-bezier(.2,.9,.3,1) both}',
            '.ov-freeze-notice[hidden]{display:none}',
            '.ov-freeze-notice::before{content:"";flex:none;width:16px;height:16px;border-radius:50%;border:2.5px solid rgba(255,255,255,.22);',
            'border-top-color:#4f7cff;border-right-color:#8b5cf6;animation:ov-freeze-turn .9s linear infinite}',
            '.ov-freeze-notice-text{flex:0 1 auto;min-width:0;display:grid;gap:1px}',
            '.ov-freeze-notice b{display:block;font-size:13px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
            '.ov-freeze-notice small{display:block;font-size:12px;opacity:.72;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
            '.ov-freeze-notice small:empty{display:none}',
            '.ov-freeze-notice button{flex:none;display:inline-grid;place-items:center;width:32px;height:32px;padding:0;border:0;border-radius:50%;',
            'background:rgba(255,255,255,.12);color:#fff;cursor:pointer}',
            '.ov-freeze-notice button:hover,.ov-freeze-notice button:focus-visible{background:rgba(255,255,255,.24);outline:none}',
            '.ov-freeze-notice button svg{width:16px;height:16px}',
            // A device that cannot keep up (pageRoomSteps): no glass blur anywhere, no motion in chat.
            'html[data-ov-room] *{-webkit-backdrop-filter:none!important;backdrop-filter:none!important}',
            'html[data-ov-room] .chat-messages *{animation:none!important;transition:none!important}',
            '@keyframes ov-freeze-in{from{opacity:0;transform:translate(-50%,-6px) scale(.96)}}',
            '@keyframes ov-freeze-turn{to{transform:rotate(360deg)}}',
        ].join('');
        (document.head || document.documentElement).appendChild(styleEl);
    }

    /**
     * Show the "The picture froze. Reconnecting…" line with its Copy debug info button.
     * Returns the notice element (so the caller can remove it).
     */
    function showFreezeNotice({ container, title = 'The picture froze. Reconnecting…', detail = '', onCopy }) {
        if (typeof document === 'undefined') return null;
        ensureStyles();
        // The host can be a function: a picture that moved into the mini player must show its
        // notice in the mini player, not in the page it came from.
        const host = (typeof container === 'function' ? container() : container) || document.body;
        if (!host) return null;
        if (!noticeEl || noticeEl.parentElement !== host) {
            if (noticeEl && noticeEl.parentElement) { try { noticeEl.remove(); } catch { /* */ } }
            noticeEl = document.createElement('div');
            noticeEl.className = 'ov-freeze-notice';
            noticeEl.setAttribute('role', 'status');
            const text = document.createElement('div');
            text.className = 'ov-freeze-notice-text';
            const b = document.createElement('b');
            const small = document.createElement('small');
            text.appendChild(b);
            text.appendChild(small);
            const btn = document.createElement('button');
            btn.type = 'button';
            // An icon button; its word is the tooltip and the accessible name.
            btn.setAttribute('aria-label', 'Copy details for support');
            btn.title = 'Copy details for support';
            btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 9h10v10H9zM5 15V5h10"/></svg>';
            btn.addEventListener('click', () => { try { onCopy && onCopy(); } catch (e) { /* nothing to do */ } });
            noticeEl.appendChild(text);
            noticeEl.appendChild(btn);
            noticeEl._title = b;
            noticeEl._detail = small;
        }
        noticeEl._title.textContent = title;
        noticeEl._detail.textContent = detail || '';
        if (!noticeEl.parentElement) host.appendChild(noticeEl);
        noticeEl.hidden = false;
        return noticeEl;
    }

    function hideFreezeNotice() {
        if (noticeEl) noticeEl.hidden = true;
    }

    /* ── the debug report ───────────────────────────────────────────────── */

    /**
     * The report the "Copy debug info" button copies. It names the stream, the time, the browser,
     * the codec and the decoder, the last telemetry sample and the recovery steps taken — and
     * nothing else: no token, no cookie, no account, no personal data.
     */
    function buildDebugReport({ streamId, codec, decoder, telemetry, steps, browser, at }) {
        const t = telemetry || {};
        const lines = [
            'OpenVibe.Live viewer report',
            `time=${new Date(at || Date.now()).toISOString()}`,
            `stream_id=${streamId || 'unknown'}`,
            `browser=${browser || (typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown')}`,
            `codec=${codec || t.codec || 'unknown'}`,
            `decoder=${decoder || t.decoder || t.decoderImplementation || 'unknown'}`,
            'last_sample:',
        ];
        const fields = ['framesDecoded', 'framesDropped', 'framesReceived', 'framesDiscarded', 'keyFramesDecoded',
            'framesPerSecond', 'packetsReceived', 'packetsLost', 'jitter', 'jitterBufferDelay', 'jitterBufferEmittedCount', 'delayMs',
            'frameWidth', 'frameHeight', 'path', 'rttMs', 'nackCount', 'pliCount', 'freezeCount', 'freezeMs', 'hold'];
        for (const f of fields) {
            if (t[f] !== undefined && t[f] !== null) lines.push(`  ${f}=${t[f]}`);
        }
        lines.push('recovery:');
        const list = steps && steps.length ? steps : ['(nothing yet)'];
        for (const s of list) lines.push(`  - ${s}`);
        return lines.join('\n');
    }

    /* ── the monitor ────────────────────────────────────────────────────── */

    /**
     * Watches one playback session: reads the decoder's numbers, keeps the ladder, sends the
     * telemetry and shows the notice.
     *
     *   getReceiver()      → the RTCRtpReceiver (or null)
     *   send(message)      → send one signaling message
     *   codec              → the negotiated codec, e.g. "video/H264"
     *   restartTransport() → a fresh receive transport (ladder step 2)
     *   rebuild()          → a whole new viewer session (ladder step 3)
     */
    function createMonitor(opts = {}) {
        const now = opts.now || (() => Date.now());
        const ladder = createLadder({ now, thresholds: opts.thresholds, startStage: opts.startStage, restarts: opts.restarts });
        const steps = [];
        let timer = null;
        let lastStats = null;
        let lastFramesDecoded = null;
        let lastPacketsReceived = null;
        let lastFramesReceived = null;
        let lastSampleAt = 0;
        let stopped = false;
        let polling = false;
        // What belongs to one transport (retarget replaces these when a fresh one takes over).
        let codec = opts.codec;
        let repaint = opts.repaint;
        let ensurePlaying = opts.ensurePlaying;
        // Is this transport's video on screen? The player's answer is tied to one transport (it compares the current
        // one with its own), so the first transport's answer is false for ever once another takes over (12-30).
        let onScreen = opts.onScreen;
        // Bumped by retarget: a sample still being read from the transport that was just replaced is dropped.
        let generation = 0;
        // Waiting for the source (its picture is paused, black, gone, or it sends nothing): the ladder does not climb.
        let held = false;
        let holdReason = '';
        let behindSamples = 0;
        let lastCatchUpAt = -Infinity;   // the cooldown belongs to the viewer: a fresh transport does not start it again
        let lastDelay = null;            // the jitter-buffer sums of the previous sample
        let lastDelayMs = null;          // what the last sample measured
        // Behind another app (12-10, the owner: "often never recovers … especially if you switch apps"): a phone stops
        // decoding a hidden page's video while the packets keep coming, which is this ladder's own picture of a frozen
        // decoder. It climbed to a rebuild while the page was hidden and throttled, the rebuild never finished, and the
        // viewer came back to a black player. While the page is hidden nothing is judged; back in front, the count starts
        // again from that moment (a decoder that needs a keyframe gets one asked for after the usual grace).
        const isHidden = typeof opts.isHidden === 'function' ? opts.isHidden
            : () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
        let away = false;
        // A picture stuck on the screen (12-10, the owner's phone: "stuck on this", a still frame while the stream ran for
        // everyone else, and no freeze ever reported): the decoder's count kept rising, so the ladder saw nothing. A frame
        // that reaches the screen (requestVideoFrameCallback, markPresented) is a second signal: decoded frames with none
        // presented for 4 s while the video is on screen re-attach the picture (opts.repaint); a third time rebuilds the
        // session. And a picture the browser paused (not the viewer) plays again (opts.ensurePlaying).
        let lastDecodedAt = 0;
        let presentedAt = null;   // no frame presented yet (or no requestVideoFrameCallback)
        let lastRepaintAt = 0;
        let repaints = 0;
        // The decoder's counts over the last ten seconds (deviceCase), on screen and in front only, and the page's room.
        let counts = [];
        // When the room last took a step: the next step is judged only on counts from then on. The counts themselves are
        // kept, because they are also the stall clock that lets the device's verdict go (12-30, #2171's review: clearing them
        // at a step held a decoder that had stopped for 21 s without a keyframe ask instead of 10).
        let stepFrom = null;
        let store = null;
        try { store = opts.roomSteps && typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch { /* */ }
        const room = opts.roomSteps ? createRoom({ now, steps: opts.roomSteps, store, thresholds: opts.thresholds }) : null;
        if (room && room.resume()) setTimeout(() => note(`this device had a hard time earlier in this visit: the page keeps ${room.level} step(s) of room`), 0);

        const note = (step) => {
            steps.push(`${new Date(now()).toISOString()} — ${step}`);
            if (steps.length > 20) steps.splice(0, steps.length - 20);
        };

        /**
         * The source's picture is paused, black, gone or not sending: wait for it instead of recovering. Nothing the
         * viewer does can bring that picture back, and climbing the ladder only cost it a transport restart and a session
         * rebuild (stream 3363, 2026-12-15: 27 s frozen while the streamer's phone had its camera paused).
         */
        const hold = (on, reason) => {
            const next = !!on;
            const why = next ? String(reason || 'source') : '';
            if (next === held && why === holdReason) return;
            held = next;
            holdReason = why;
            ladder.setSourceHold(next, why);
            if (next) {
                hideFreezeNotice();   // the player says why the picture stands still; "Reconnecting…" would be a lie
                note(`the source is not sending a picture (${why}): waiting for it instead of reconnecting`);
            } else {
                note('the source is back: watching for a moving picture again');
            }
        };

        /** What the server said about the source when it answered a keyframe ask (sfu-keyframe-requested.source). */
        const sourceStatus = (state) => {
            if (state === 'silent') hold(true, 'source-silent');
            else if (state === 'gone') hold(true, 'source-gone');
            // 'sending' and 'unknown' leave the ladder alone; 'moved' comes with sfu-source-moved, which watches again.
        };

        /** A new decoded frame: the picture moved. The first one also means the media flows. */
        const noteFrame = () => {
            if (!ladder.connected) ladder.setConnected(true);
            if (held) hold(false);   // frames decode again: the source is back, whatever the server last said
            ladder.markFrame();
            hideFreezeNotice();
            if (opts.onFrame) { try { opts.onFrame(); } catch { /* the caller's bookkeeping never breaks playback */ } }
        };

        const isOnScreen = () => {
            try { return onScreen ? !!onScreen() : true; } catch { return false; }
        };

        /**
         * The device is not watched now (behind another app, off screen, the source held, no frame on this transport):
         * the counts start again, and so do the well minutes that give the room back (12-30: one good sample, then five
         * hidden minutes, gave the page back on the first verdict after coming back).
         */
        const unobserved = () => {
            counts = [];
            stepFrom = null;
            if (room) room.unseen();
        };

        const checkPicture = () => {
            if (ensurePlaying) {
                try { if (ensurePlaying()) note('the browser had paused the picture: playing it again'); } catch { /* */ }
            }
            // A device that does not draw what arrives is not helped by a re-attach or a new session.
            if (presentedAt === null || !repaint || ladder.device) return;
            const seen = isOnScreen();
            const t = now();
            if (!seen) { presentedAt = t; return; }   // off screen or paused: nothing is presented, and that is fine
            if (t - lastDecodedAt > 2000 || t - presentedAt < T.stuckMs || t - lastRepaintAt < T.stuckMs) return;
            lastRepaintAt = t;
            repaints++;
            if (repaints > 2 && opts.rebuild) {
                repaints = 0;
                note('the picture stayed stuck on screen after two re-attaches: rebuilt the viewer session');
                if (opts.onStage) opts.onStage(3, { action: 'rebuild', reason: 'stuck-picture' });
                opts.rebuild();
                return;
            }
            note('frames decode but the picture stood still on screen: attached it again');
            if (opts.onStage) opts.onStage('repaint', { action: 'repaint', reason: 'stuck-picture' });
            try { repaint(); } catch { /* */ }
        };

        const readReceiverStats = async () => {
            const receiver = opts.getReceiver && opts.getReceiver();
            if (!receiver || typeof receiver.getStats !== 'function') return null;
            try {
                const stats = await receiver.getStats();
                let inbound = null;
                let pair = null;
                const candidates = new Map();
                if (stats && typeof stats.forEach === 'function') {
                    stats.forEach((r) => {
                        if (!r) return;
                        if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inbound = r;
                        else if (r.type === 'local-candidate') candidates.set(r.id, r);
                        else if (r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded'))) pair = r;
                    });
                }
                if (!inbound) return null;
                // How this viewer's media reaches the server: udp/host, tcp/host, udp/relay (TURN) … and the round trip.
                const local = pair ? candidates.get(pair.localCandidateId) : null;
                const path = local ? `${local.protocol || 'udp'}/${local.candidateType || 'unknown'}` : '';
                const rttMs = pair && typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null;
                return { ...inbound, path, rttMs };
            } catch { return null; }
        };

        const poll = async () => {
            // getStats() can take longer than the 1 s tick under load; a second poll must not
            // tick the same ladder twice and ask for two keyframes.
            if (stopped || polling) return;
            if (isHidden()) {
                if (!away) {
                    away = true;
                    note('the page went behind another app: no freeze checks until it is back');
                    hideFreezeNotice();
                }
                return;
            }
            if (away) {
                away = false;
                note('the page is back in front: the freeze count starts again');
                if (ladder.connected) { ladder.setConnected(false); ladder.setConnected(true); }
                // Nothing is presented behind another app: the stuck-picture count starts again too.
                if (presentedAt !== null) presentedAt = now();
                lastRepaintAt = 0;
                unobserved();   // a hidden page decodes nothing: that time says nothing about the device
            }
            polling = true;
            const gen = generation;
            try {
                const sample = await readReceiverStats();
                if (stopped || gen !== generation) return;   // gone, or the transport was replaced while this was read
                // No video receiver (an audio-only stream) or no stats yet: nothing to judge, so the ladder waits.
                if (!sample) return;
                lastStats = sample;
                const fd = num(sample.framesDecoded);
                const firstSample = lastFramesDecoded === null;
                // Stats can arrive before the transport's connected event. Set up the ladder first so connecting does
                // not clear the first observed packet, then count a positive first cumulative RTP sample once.
                if (firstSample && !ladder.connected) ladder.setConnected(true);
                const pr = num(sample.packetsReceived);
                const packetsRose = pr !== null && pr > (lastPacketsReceived ?? 0);
                const fr = num(sample.framesReceived);
                const framesReceivedRose = fr !== null && lastFramesReceived !== null && fr > lastFramesReceived;
                const emitted = num(sample.jitterBufferEmittedCount);
                const previousEmitted = lastDelay?.jitterBufferEmittedCount;
                const emittedRose = emitted !== null && previousEmitted != null && emitted > previousEmitted;
                // After startup, demand actual video-frame progress. Packet counts alone include padding and RTX,
                // even on browsers exposing neither frame counter. Startup can still use packets to probe sooner.
                const videoProgress = framesReceivedRose || (fr === null && emittedRose) || (!ladder.hasFrame && packetsRose);
                if (videoProgress) ladder.markPackets();
                lastFramesReceived = fr;
                if (pr !== null) lastPacketsReceived = pr;
                // A silent source comes back when video returns, not when only padding returns.
                if (videoProgress && held && holdReason === 'source-silent') hold(false);
                // The first sample is where the decoded-frame count starts. Do not reset the restart ladder
                // (startStage 2) or lift a source hold simply because the initial counter is nonzero.
                // Until 2026-12-17 it was counted as a frame, so a restarted transport asked three more times and restarted
                // again (stream 3393: restarts one after another, never a rebuild).
                const framesMoved = fd !== null && !firstSample && fd !== lastFramesDecoded;
                if (fd !== null) lastFramesDecoded = fd;
                if (framesMoved || (firstSample && fd > 0 && ladder.stage === 0 && !held)) {
                    lastDecodedAt = now();
                    noteFrame();
                }
                // Far behind live while the picture moves: the frames of the last second waited longer than
                // behindLiveMs in the jitter buffer, behindLiveSamples samples in a row. A fresh transport starts again
                // at the live edge.
                const behind = delayMs(sample, lastDelay);
                lastDelay = { jitterBufferDelay: num(sample.jitterBufferDelay), jitterBufferEmittedCount: num(sample.jitterBufferEmittedCount) };
                lastDelayMs = behind;
                if (framesMoved && behind !== null && behind > ladder.thresholds.behindLiveMs) behindSamples++;
                else behindSamples = 0;
                // Jitter-buffer residence is not a live-edge clock: it measures how long frames waited here, not how far
                // the picture is behind the source. It stays telemetry (delayMs/onStage); only a real live-edge measure
                // may restart the transport.
                if (behind > 0 && opts.onStage) opts.onStage('buffer-delay', { action: 'telemetry', delayMs: behind });
                judgeDevice(sample);
                const step = ladder.tick();
                if (step.action === 'none' && !held) checkPicture();
                if (step.action === 'keyframe') {
                    note('asked for a keyframe');
                    if (opts.onStage) opts.onStage(1, step);
                    showNotice();
                    if (opts.send) opts.send({ type: 'sfu-viewer-keyframe' });
                } else if (step.action === 'restart-transport') {
                    note('restarted the receive transport');
                    if (opts.onStage) opts.onStage(2, step);
                    showNotice();
                    if (opts.restartTransport) opts.restartTransport();
                } else if (step.action === 'rebuild') {
                    note('rebuilt the viewer session');
                    if (opts.onStage) opts.onStage(3, step);
                    showNotice();
                    if (opts.rebuild) opts.rebuild();
                }
                // The telemetry goes out every 5 s, whatever the ladder is doing.
                if (now() - lastSampleAt >= T.telemetryMs) {
                    lastSampleAt = now();
                    sendTelemetry();
                }
            } finally {
                polling = false;
            }
        };

        /** Nothing arrives, or it arrives and is not drawn (deviceCase)? Only the second makes room, and stops the ladder. */
        const judgeDevice = (sample) => {
            if (!isOnScreen() || held || !ladder.hasFrame) { unobserved(); return; }
            const t = now();
            counts.push({ at: t, framesReceived: sample.framesReceived, framesDecoded: sample.framesDecoded, framesDropped: sample.framesDropped, packetsLost: sample.packetsLost });
            while (counts.length > 2 && t - counts[1].at >= ladder.thresholds.deviceWindowMs) counts.shift();
            const verdict = deviceCase(counts, { thresholds: opts.thresholds });
            if (verdict === 'device' && !ladder.device) {
                ladder.setDevice(true);
                hideFreezeNotice();
                note('pictures arrive but this device does not draw a third of them: no keyframe asks, the page makes room');
            } else if ((verdict === 'ok' || verdict === 'network' || verdict === 'stuck') && ladder.device) {
                ladder.setDevice(false);
                note(verdict === 'ok' ? 'the device keeps up again'
                    : verdict === 'stuck' ? 'pictures arrive but none is decoded: recovering as usual'
                        : 'pictures stopped arriving or were lost: recovering as usual');
            }
            if (!room || (verdict !== 'device' && verdict !== 'ok')) return;
            // The next verdict for the room is about the page as it is now: ten seconds of counts since the step.
            if (stepFrom !== null && t - stepFrom < ladder.thresholds.deviceWindowMs) return;
            const did = room.update(verdict === 'device');
            if (did === 'step') {
                note(`made room on the page: step ${room.level} of ${room.steps}`);
                stepFrom = t;
            } else if (did === 'undo') {
                note('the device kept up for five minutes: the page is as it was');
            }
            if (did === 'step' || did === 'undo') {
                // Logged here, not in the player: stream-player.js is also the embed's, which has a size cap (channel-embed.test.js).
                console.warn(`[Player] SFU pictures arrive but this device does not draw them — page room ${did} (level ${room.level})`);
                if (opts.onStage) opts.onStage('device', { action: did, level: room.level });
            }
        };

        const sendTelemetry = () => {
            if (!opts.send) return;
            const t = buildTelemetry({
                streamId: opts.streamId,
                stats: lastStats || {},
                freezeCount: ladder.freezeCount,
                freezeMs: ladder.freezeMs,
                codec,
                decoder: lastStats ? lastStats.decoderImplementation : '',
                hold: holdReason,
                delayMs: lastDelayMs,
                fresh: ladder.lastFreezeFresh,
                starting: ladder.starting,
                // The cause the last freeze had when it began, as fresh is (12-30, #2171's review: a start-up freeze on a
                // fresh transport whose first frame came just before this message was sent as the device's), and only while
                // the device's verdict still stands: a device freeze that is now read as stuck or lost is recovered as ours.
                cause: ladder.lastFreezeCause === 'device' && ladder.device ? 'device' : '',
            });
            try { opts.send(t); } catch { /* the socket is gone; the ladder still runs */ }
        };

        const showNotice = () => {
            if (!opts.notice) return;
            showFreezeNotice({
                container: opts.notice,
                title: 'Reconnecting…',
                detail: `The picture froze: ${ladder.stageLabel}`,
                onCopy: () => {
                    const text = buildDebugReport({
                        streamId: opts.streamId,
                        codec,
                        decoder: lastStats ? lastStats.decoderImplementation : '',
                        telemetry: {
                            ...(lastStats ? readStats(lastStats) : {}),
                            freezeCount: ladder.freezeCount,
                            freezeMs: ladder.freezeMs,
                            delayMs: lastDelayMs,
                        },
                        steps,
                    });
                    copyText(text);
                    if (opts.onCopy) opts.onCopy(text);
                },
            });
        };

        return {
            ladder,
            get steps() { return steps.slice(); },
            get lastStats() { return lastStats; },
            get held() { return held; },
            get holdReason() { return holdReason; },
            /** The source's picture is paused, black, gone or not sending: wait for it (true), or stop waiting (false). */
            hold,
            /** The server's answer to a keyframe ask about the source ('silent', 'gone', 'sending', 'unknown', 'moved'). */
            sourceStatus,
            /**
             * A fresh transport carries the picture now — the one this monitor asked for (a ladder restart, a catch-up),
             * or one the player got for another reason (the source moved, the old transport failed). Its receiver
             * counts from zero, so everything compared with the sample before starts again, and its ladder starts the
             * way a new monitor's does.
             *
             * What is kept is what belongs to the viewer rather than to one transport: the catch-up cooldown (a new
             * monitor began with a fresh one, so a viewer that stayed far behind live was given a fresh transport again
             * and again), the steps taken and the telemetry's cadence.
             *
             * `next` is the options object createMonitor takes; only the parts that belong to one transport are read
             * (codec, repaint, ensurePlaying, onScreen), plus `restarts` (how many restarts this viewer needed lately) and
             * `startStage` (2 when the keyframe asks were already spent on the transport before). Returns false for a
             * monitor that was stopped.
             */
            retarget(next = {}) {
                if (stopped) return false;
                if (typeof next.codec === 'string' && next.codec) codec = next.codec;
                if (next.repaint !== undefined) repaint = next.repaint;
                if (next.ensurePlaying !== undefined) ensurePlaying = next.ensurePlaying;
                if (next.onScreen !== undefined) onScreen = next.onScreen;
                if (next.restarts !== undefined) ladder.setRestarts(next.restarts);
                ladder.freshTransport(next.startStage);
                generation++;
                lastStats = null;
                lastFramesDecoded = null;
                lastPacketsReceived = null;
                lastFramesReceived = null;
                lastDelay = null;
                lastDelayMs = null;
                behindSamples = 0;
                lastDecodedAt = 0;
                presentedAt = null;
                lastRepaintAt = 0;
                repaints = 0;
                unobserved();   // the device's verdict stays: a fresh transport does not make it faster
                note('a fresh transport takes over: its first frame gets the usual grace');
                return true;
            },
            /** True once stop() ran: a stopped monitor is never pointed at a transport again. */
            get stopped() { return stopped; },
            /** How far behind live the last sample measured, in ms (null when it could not be measured). */
            get delayMs() { return lastDelayMs; },
            /** The transport is up: the ladder starts counting from now. */
            connected() { ladder.setConnected(true); },
            /** The transport is gone: no ladder steps until it is back. */
            disconnected() { ladder.setConnected(false); },
            /** A new frame arrived outside the stats (requestVideoFrameCallback): the picture moved. */
            markFrame() { noteFrame(); },
            /** A frame reached the screen (requestVideoFrameCallback): the picture moved where the viewer sees it. */
            markPresented() { presentedAt = now(); repaints = 0; noteFrame(); },
            start() {
                if (timer || stopped) return;
                timer = setInterval(() => { poll().catch(() => {}); }, T.pollMs);
            },
            stop() {
                stopped = true;
                if (timer) { clearInterval(timer); timer = null; }
                hideFreezeNotice();
                if (room) room.release();
            },
            /** One poll by hand (the test drives it, and a page that comes back to the front polls at once). */
            poll,
            /** The page's room for a device that cannot keep up (null when the player gave no steps). */
            get room() { return room; },
            /** True while the page is hidden and the ladder waits (12-10). */
            get away() { return away; },
            report() {
                return buildDebugReport({
                    streamId: opts.streamId,
                    codec,
                    decoder: lastStats ? lastStats.decoderImplementation : '',
                    telemetry: {
                        ...(lastStats ? readStats(lastStats) : {}),
                        freezeCount: ladder.freezeCount,
                        freezeMs: ladder.freezeMs,
                        delayMs: lastDelayMs,
                    },
                    steps,
                });
            },
        };
    }

    /** Copy text to the clipboard, with the old execCommand path for browsers without the async API. */
    function copyText(text) {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).catch(() => {});
                return true;
            }
        } catch { /* fall through */ }
        try {
            const el = document.createElement('textarea');
            el.value = text;
            el.style.position = 'fixed';
            el.style.opacity = '0';
            document.body.appendChild(el);
            el.focus();
            el.select();
            document.execCommand('copy');
            el.remove();
            return true;
        } catch { return false; }
    }

    window.OVViewerHealth = {
        thresholds: T,
        createLadder,
        createMonitor,
        deviceCase,
        createRoom,
        pageRoomSteps,
        readStats,
        bufferMs,
        delayMs,
        buildTelemetry,
        buildDebugReport,
        showFreezeNotice,
        hideFreezeNotice,
        copyText,
    };
})();
