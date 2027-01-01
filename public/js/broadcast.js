'use strict';
/* ═══════════════════════════════════════════════════════════════
   broadcast.js — Core streaming: WebRTC signaling, RTMP, JSMPEG,
   restream, RobotStreamer, live controls, TTS, clip creation.
   State foundation  → broadcast-state.js
   Device enumeration→ broadcast-devices.js
   Workspace UI      → broadcast-workspace.js
   ═══════════════════════════════════════════════════════════════ */


/* ── Per-slot RobotStreamer config ───────────────────────────── */
// Each stream slot (managed stream) can carry its own RobotStreamer
// token + robot, configured in the slot's Restream Destinations panel.
// RobotStreamer is per slot only: a slot without its own config does not
// restream to RobotStreamer (there is no account-level fallback).
const _rsSlotIntegrationCache = new Map(); // managed_stream_id → { fetchedAt, integration|null }
const _rsSlotIntents = new Map();

function rsSlotIntent(slotId, writing = false) {
    const key = Number(slotId || 0);
    let intent = _rsSlotIntents.get(key);
    if (writing) {
        intent = { pending: true };
        _rsSlotIntents.set(key, intent);
        _rsSlotIntegrationCache.delete(key);
    }
    const startedDuringWrite = !writing && intent?.pending;
    const current = () => !startedDuringWrite && _rsSlotIntents.get(key) === intent;
    current.finish = () => { if (writing && current()) intent.pending = false; };
    return current;
}

async function fetchSlotRsIntegration(managedStreamId, { force = false } = {}) {
    if (!managedStreamId) return null;
    const key = Number(managedStreamId);
    const current = rsSlotIntent(key);
    if (!current()) return null;
    const cached = _rsSlotIntegrationCache.get(key);
    if (!force && cached && Date.now() - cached.fetchedAt < 60000) return cached.integration;
    try {
        const data = await api(`/robotstreamer/integration?managed_stream_id=${key}&settings_only=1`);
        if (!current()) return _rsSlotIntegrationCache.get(key)?.integration ?? null;
        const integration = data.exists ? data.integration : null;
        _rsSlotIntegrationCache.set(key, { fetchedAt: Date.now(), integration });
        return integration;
    } catch {
        return _rsSlotIntegrationCache.get(key)?.integration ?? null;
    }
}

function rsSlotIntegrationUsable(slotRs) {
    return !!(slotRs?.enabled && slotRs?.has_token && slotRs?.robot_id);
}

/* ── RS Restream Slot ────────────────────────────────────────── */
// Only one stream at a time can restream to RobotStreamer.
// Slot is stored as 'm:<managed_stream_id>' only.
// Legacy 's:<streamId>' and bare-integer formats are auto-migrated on read.
function parseRsRestreamSlotValue() {
    const raw = localStorage.getItem('bc-rs-restream-slot');
    if (!raw) return null;
    if (raw.startsWith('m:')) {
        const id = parseInt(raw.slice(2), 10);
        return Number.isFinite(id) && id > 0 ? { managedStreamId: id } : null;
    }
    // Legacy 's:<streamId>' or bare integer — migrate on read:
    // try to resolve to a managed_stream_id; if not possible, clear the slot.
    const legacyId = raw.startsWith('s:') ? parseInt(raw.slice(2), 10) : parseInt(raw, 10);
    if (Number.isFinite(legacyId) && legacyId > 0) {
        // Find corresponding managed stream among active broadcast streams
        for (const [, ss] of (typeof broadcastState !== 'undefined' ? broadcastState.streams : new Map())) {
            if (ss.streamData?.id === legacyId && ss.streamData?.managed_stream_id) {
                // Migrate to managed format in-place
                const migratedId = ss.streamData.managed_stream_id;
                localStorage.setItem('bc-rs-restream-slot', `m:${migratedId}`);
                console.log(`[RS Slot] Migrated legacy s:${legacyId} to m:${migratedId}`);
                return { managedStreamId: migratedId };
            }
        }
        // Could not migrate (stream not active) — clear stale legacy slot
        localStorage.removeItem('bc-rs-restream-slot');
        console.log(`[RS Slot] Cleared stale legacy slot value: ${raw}`);
    }
    return null;
}
function getRsRestreamSlotStreamId() {
    const value = parseRsRestreamSlotValue();
    if (!value) return null;

    if (value.managedStreamId) {
        for (const [id, ss] of broadcastState.streams) {
            if (ss.localStream && ss.streamData?.managed_stream_id === value.managedStreamId) {
                return id;
            }
        }
        return null;
    }

    return null;
}
function setRsRestreamSlot(streamId) {
    if (!streamId) {
        localStorage.removeItem('bc-rs-restream-slot');
        return;
    }
    const ss = getStreamState(streamId);
    if (ss?.streamData?.managed_stream_id) {
        localStorage.setItem('bc-rs-restream-slot', `m:${ss.streamData.managed_stream_id}`);
    } else {
        // Stream has no managed_stream_id — cannot store a slot-safe reference; clear slot.
        console.warn(`[RS Slot] Cannot assign RS slot for stream ${streamId}: no managed_stream_id`);
        localStorage.removeItem('bc-rs-restream-slot');
    }
}
function isRsRestreamAssigned(streamId) {
    const value = parseRsRestreamSlotValue();
    if (!value) return true; // no slot assigned → any stream can be used
    const ss = getStreamState(streamId);
    if (!ss) return false;
    // Only managed_stream_id-based slots are now valid
    return ss.streamData?.managed_stream_id === value.managedStreamId;
}
/** Toggle RS restream for the currently active stream */
function toggleRsRestreamSlot() {
    const streamId = broadcastState.activeStreamId;
    if (!streamId) return;
    const ss = getStreamState(streamId);
    if (!ss) return;
    const currentSlot = getRsRestreamSlotStreamId();
    if (currentSlot === streamId) {
        // Unassign — stop restream
        setRsRestreamSlot(null);
        stopRobotStreamerRestream(streamId).catch(() => {});
        toast('RS restream stopped', 'info');
    } else {
        // Assign this stream — stop restream on old slot first
        if (currentSlot) {
            const oldSs = getStreamState(currentSlot);
            if (oldSs?.robotStreamer?.active) {
                stopRobotStreamerRestream(currentSlot, { quiet: true }).catch(() => {});
            }
        }
        setRsRestreamSlot(streamId);
        if (ss.localStream && canUseRobotStreamerRestream()) {
            startRobotStreamerRestream(streamId).catch(() => {});
        }
        toast('RS restream assigned to this stream', 'success');
    }
    updateRsRestreamSlotUI();
}

/** Assign RS restream to a specific stream (from dropdown) */
function assignRsRestreamToStream(streamId) {
    streamId = parseInt(streamId);
    if (!streamId || !Number.isFinite(streamId)) return;
    const currentSlot = getRsRestreamSlotStreamId();
    if (currentSlot && currentSlot !== streamId) {
        stopRobotStreamerRestream(currentSlot, { quiet: true }).catch(() => {});
    }
    setRsRestreamSlot(streamId);
    const ss = getStreamState(streamId);
    if (ss?.localStream && canUseRobotStreamerRestream()) {
        startRobotStreamerRestream(streamId).catch(() => {});
    }
    updateRsRestreamSlotUI();
}

/**
 * Stop RS restream and clear the slot. `streamId`, from a Go Live row, is the stream that row showed: only it stops,
 * never the RS slot of another stream slot.
 */
function stopRsRestream(streamId) {
    const slot = getRsRestreamSlotStreamId();
    const own = Number(streamId) || slot;
    if (own && own === slot) stopRobotStreamerRestream(slot).catch(() => {});
    // The video actually leaves from the server: tell it to close the robot session, or
    // RobotStreamer keeps showing the robot live with a black picture. The session stopped is the
    // one whose Live the panel showed (the RS slot's, else the panel slot's), never a sibling's.
    const target = own || (rsServerPassthrough() ? rsServerStreamIdFor(null) : null);
    if (target && rsServerPassthrough()) {
        const version = ++_rsServerActionVersion;
        api('/robotstreamer/restream/stop', { method: 'POST', body: { stream_id: target } })
            .then(() => {
                if (version !== _rsServerActionVersion) return;
                ++_rsServerActionVersion; // Discard polls taken before Stop settled.
                _lastRsServerStatuses[target] = null;
                setRobotStreamerStatus('RobotStreamer restream stopped.', 'info', 'bc-rsLiveStatus');
                updateRestreamControlPanel();
            }).catch(err => {
                if (version !== _rsServerActionVersion) return;
                ++_rsServerActionVersion;
                toast(err?.message || 'Could not stop the RobotStreamer restream', 'error');
            });
    }
    // The RS slot is released only when it is the stream stopped (or there is none).
    if (!slot || own === slot) setRsRestreamSlot(null);
    updateRsRestreamSlotUI();
}

let _rsServerActionVersion = 0;

function showRsServerState(streamId, state, waiting = false, error = '') {
    const selected = getRsRestreamSlotStreamId() || broadcastState.activeStreamId;
    if (selected && Number(selected) !== Number(streamId)) return;
    const target = 'bc-rsLiveStatus';
    if (error || state?.state === 'failed') {
        setRobotStreamerStatus(error || 'RobotStreamer restream failed. Try again.', 'error', target);
    } else if (state?.state === 'live') {
        setRobotStreamerStatus('Restreaming to RobotStreamer via server (raw passthrough, no re-encode).', 'success', target);
    } else if (state?.state === 'restarting') {
        setRobotStreamerStatus('RobotStreamer restream is reconnecting…', 'info', target);
    } else if (state?.state === 'starting' || waiting) {
        setRobotStreamerStatus('RobotStreamer restream is starting…', 'info', target);
    }
}

/** Ask the server to (re)start passthrough; accepted is not necessarily live. */
async function startRsServerRestream(streamId) {
    const version = ++_rsServerActionVersion;
    const binding = rsSlotIntent(getStreamState(streamId)?.streamData?.managed_stream_id);
    const current = () => binding() && version === _rsServerActionVersion;
    if (!current()) return;
    showRsServerState(streamId, null, true);
    try {
        const data = await api('/robotstreamer/restream/start', { method: 'POST', body: { stream_id: streamId } });
        if (!current()) return;
        ++_rsServerActionVersion; // A pending poll may have sampled before the Start reply.
        if (data?.status) _lastRsServerStatuses[streamId] = data.status;
        showRsServerState(streamId, data?.status, true);
    } catch (err) {
        if (!current()) return;
        ++_rsServerActionVersion;
        const message = err?.message || 'Could not start the RobotStreamer restream';
        showRsServerState(streamId, null, false, message);
        toast(message, 'error');
    }
    updateRestreamControlPanel();
    updateRsRestreamSlotUI();
}

/** Start or retry RS restream for the current slot / active stream */
function startOrRetryRsRestream() {
    const slotStreamId = getRsRestreamSlotStreamId();
    let targetId = slotStreamId || broadcastState.activeStreamId;
    const slotValue = parseRsRestreamSlotValue();

    // If a managed slot is reserved but not currently live, do not auto-assign a different stream.
    if (!targetId && slotValue?.managedStreamId) {
        toast('RobotStreamer slot is reserved for a different stream slot.', 'info');
        return;
    }

    if (!targetId) return;
    // Server passthrough: the server forwards whatever the stream's source is (browser, OBS/WHIP),
    // so there is no local media requirement — just ask it to (re)start.
    if (rsServerPassthrough()) {
        setRsRestreamSlot(targetId);
        startRsServerRestream(targetId);
        return;
    }
    const ss = getStreamState(targetId);
    if (!ss?.localStream) {
        if (slotStreamId) {
            // Slot stream is reserved but not live yet.
            toast('RobotStreamer slot stream is not live yet.', 'info');
            updateRsRestreamSlotUI();
            return;
        }
        targetId = broadcastState.activeStreamId;
        if (!targetId) return;
    }
    const targetSs = getStreamState(targetId);
    if (targetSs) {
        targetSs._rsConsecutiveShortLived = 0;
        targetSs._rsReconnectDelay = RS_RECONNECT_BASE_DELAY;
    }
    setRsRestreamSlot(targetId);
    stopRobotStreamerRestream(targetId, { quiet: true })
        .catch(() => {})
        .then(() => {
            startRobotStreamerRestream(targetId).catch(() => {});
        });
    updateRsRestreamSlotUI();
}

/** Update RS restream control panel in live controls */
function updateRsRestreamSlotUI() {
    updateRestreamControlPanel();
    const panel = document.getElementById('bc-rs-control');
    if (!panel) return;

    // If RS not configured (neither account-level nor any live slot config), hide the panel
    const hasSlotRs = [...broadcastState.streams.values()].some(s => rsSlotIntegrationUsable(s._rsSlotIntegration));
    if (!canUseRobotStreamerRestream() && !hasSlotRs) {
        panel.style.display = 'none';
        return;
    }
    panel.style.display = '';

    const liveStreams = [];
    for (const [id, ss] of broadcastState.streams) {
        if (ss.localStream && ss.streamData) {
            liveStreams.push({ id, title: ss.streamData.title || `Stream ${id}`, ss });
        }
    }

    const slotId = getRsRestreamSlotStreamId();
    const slotSs = slotId ? getStreamState(slotId) : null;
    const rsSrv = rsServerPassthrough() ? rsServerStatusFor(slotId) : null;
    const isLive = rsSrv ? rsSrv.state === 'live' : !!(slotSs?.robotStreamer?.active);
    const isStarting = rsSrv ? (rsSrv.state === 'starting' || rsSrv.state === 'restarting') : !!(slotSs?._rsRestreamStarting);
    const hasFailed = rsSrv ? rsSrv.state === 'failed'
        : (!isLive && !isStarting && slotSs && !slotSs.robotStreamer && (slotSs._rsConsecutiveShortLived || 0) >= RS_MAX_SHORT_LIVED_RETRIES);

    let html = '';

    // Stream picker (only when multi-streaming)
    if (liveStreams.length > 1) {
        html += `<div class="bc-rs-stream-picker">
            <label><i class="fa-solid fa-tower-broadcast"></i> Stream:</label>
            <select onchange="assignRsRestreamToStream(this.value)">`;
        if (!slotId) html += `<option value="">— Select stream —</option>`;
        for (const s of liveStreams) {
            const sel = slotId === s.id ? 'selected' : '';
            html += `<option value="${s.id}" ${sel}>${s.title}</option>`;
        }
        html += `</select></div>`;
    }

    // Status + action buttons
    html += '<div class="bc-rs-status-row">';
    if (isLive) {
        html += rsNoSound(rsSrv)
            ? `<span class="bc-rs-status bc-rs-connecting"><i class="fa-solid fa-volume-xmark"></i> Live on RobotStreamer, no sound</span>`
            : `<span class="bc-rs-status bc-rs-live"><i class="fa-solid fa-circle"></i> Live on RobotStreamer</span>`;
        html += `<button class="bc-ctrl-btn bc-ctrl-btn-sm" onclick="stopRsRestream()"><i class="fa-solid fa-stop"></i> Stop</button>`;
    } else if (isStarting) {
        html += `<span class="bc-rs-status bc-rs-connecting"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Connecting…</span>`;
        html += `<button class="bc-ctrl-btn bc-ctrl-btn-sm" onclick="stopRsRestream()"><i class="fa-solid fa-stop"></i> Cancel</button>`;
    } else if (hasFailed) {
        html += `<span class="bc-rs-status bc-rs-error"><i class="fa-solid fa-circle-exclamation"></i> RobotStreamer failed</span>`;
        html += `<button class="bc-ctrl-btn bc-ctrl-btn-sm" onclick="startOrRetryRsRestream()"><i class="fa-solid fa-rotate-right"></i> Retry</button>`;
    } else if (slotId && slotSs?.localStream) {
        // Slot assigned but not started yet (could be reconnecting)
        const isReconnecting = !!(slotSs._rsReconnectTimer);
        if (isReconnecting) {
            html += `<span class="bc-rs-status bc-rs-connecting"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Reconnecting…</span>`;
            html += `<button class="bc-ctrl-btn bc-ctrl-btn-sm" onclick="stopRsRestream()"><i class="fa-solid fa-stop"></i> Cancel</button>`;
        } else {
            html += `<span class="bc-rs-status bc-rs-ready"><i class="fa-solid fa-robot"></i> RobotStreamer ready</span>`;
            html += `<button class="bc-ctrl-btn bc-ctrl-btn-sm" onclick="startOrRetryRsRestream()"><i class="fa-solid fa-play"></i> Start</button>`;
        }
    } else {
        // No slot assigned
        html += `<span class="bc-rs-status bc-rs-off"><i class="fa-solid fa-robot"></i> RobotStreamer off</span>`;
        html += `<button class="bc-ctrl-btn bc-ctrl-btn-sm" onclick="startOrRetryRsRestream()"><i class="fa-solid fa-play"></i> Start</button>`;
    }
    html += '</div>';
    html += rsSrv ? rsDetailLine(rsSrv) : rsSignoffLine();

    panel.innerHTML = html;
}
/** Conditionally start RS restream — only from the stream's own slot config */
async function maybeStartRsRestream(streamId) {
    const ss = getStreamState(streamId);
    const msId = ss?.streamData?.managed_stream_id || null;
    const current = rsSlotIntent(msId);
    const slotRs = await fetchSlotRsIntegration(msId);
    if (!current() || ss?.streamData?.managed_stream_id !== msId) return;
    // No slot, or a slot without its own RobotStreamer config: nothing to restream.
    if (!slotRs) return;
    // This slot has its own RS config — it restreams independently of other slots.
    if (ss) ss._rsSlotIntegration = slotRs;
    if (rsSlotIntegrationUsable(slotRs)) {
        startRobotStreamerRestream(streamId).catch(() => {});
        updateRsRestreamSlotUI();
    }
}

// M30 step 3: caption transport over the signaling socket for the studio's server engine.
// Segments ride as base64 PCM16 (320 ms ≈ 10 KB → ~13 KB on the wire); cues ride back and are
// fanned out ONLY to the caption session bound to that cue's stream (Review 5: listeners are
// per-stream, never one global set — with two slots live, slot A's words must not preview or
// forward as slot B's). The sequence counter never resets within a page load and the server
// forgets it on disconnect, so a reconnect cannot replay stale segments.
const _captionCueListeners = new Map();   // streamId → Set<cb>
function _dispatchCaptionCue(streamId, msg) {
    const set = _captionCueListeners.get(streamId);
    if (!set) return;
    for (const cb of [...set]) { try { cb(msg); } catch { /* a listener is gone */ } }
}
let _captionSeq = Math.floor(Math.random() * 1000000);
function _pcm16ToBase64(pcm16) {
    const bytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return btoa(bin);
}
window.OVLiveCaptionsSendCue = function (streamId, cue) {
    const ss = getStreamState(streamId);
    if (!ss || !ss.signalingWs || ss.signalingWs.readyState !== WebSocket.OPEN || !cue || !cue.text) return false;
    try {
        // lang: the browser engine's language (live-captions.js checked it); the server checks it again.
        const lang = typeof cue.lang === 'string' && cue.lang ? { lang: cue.lang.slice(0, 35) } : {};
        ss.signalingWs.send(JSON.stringify({ type: 'caption-cue-out', cue: { text: String(cue.text), engine: cue.engine || 'browser', t0_ms: +cue.t0_ms || 0, t1_ms: +cue.t1_ms || 0, ...lang } }));
        return true;
    } catch { return false; }
};
window.OVLiveCaptionsTransport = function (streamId) {
    return {
        isOpen() {
            const ss = getStreamState(streamId);
            return !!(ss && ss.signalingWs && ss.signalingWs.readyState === WebSocket.OPEN);
        },
        sendSegment(pcm16, t0_ms) {
            const ss = getStreamState(streamId);
            if (!ss || !ss.signalingWs || ss.signalingWs.readyState !== WebSocket.OPEN) return false;
            try {
                ss.signalingWs.send(JSON.stringify({ type: 'caption-segment', seq: ++_captionSeq, t0_ms: Math.round(t0_ms) || 0, pcm16: _pcm16ToBase64(pcm16) }));
                return true;
            } catch { return false; }
        },
        // Captions off (05:06): tell the server to discard queued transcriptions for
        // this stream instead of publishing them to viewers after the toggle.
        sendStop() {
            const ss = getStreamState(streamId);
            if (!ss || !ss.signalingWs || ss.signalingWs.readyState !== WebSocket.OPEN) return false;
            try { ss.signalingWs.send(JSON.stringify({ type: 'caption-segment-stop' })); return true; } catch { return false; }
        },
        onCue(cb) {
            let set = _captionCueListeners.get(streamId);
            if (!set) { set = new Set(); _captionCueListeners.set(streamId, set); }
            set.add(cb);
            return () => { set.delete(cb); if (!set.size) _captionCueListeners.delete(streamId); };
        },
    };
};

function sendBroadcastSignal(ss, msg) {
    if (!ss?.signalingWs || ss.signalingWs.readyState !== WebSocket.OPEN) return false;
    if (ss.signalingWs.bufferedAmount > BROADCAST_SIGNALING_MAX_BUFFERED_AMOUNT) return false;
    ss.signalingWs.send(JSON.stringify(msg));
    return true;
}

function _ensureSfuBroadcastReady(streamId, reason = 'startup') {
    const ss = getStreamState(streamId);
    if (!ss?.localStream || !ss?.signalingWs || ss.signalingWs.readyState !== WebSocket.OPEN) return Promise.resolve(false);
    // Answers true only when the studio is producing afterwards: false when producing failed, was skipped, or made
    // neither a picture nor a sound (so a caller can report what came of a recovery).
    return _handleSfuProduceRequest(streamId).then((ok) => ok === true).catch((err) => {
        console.warn(`[SFU Produce] Auto-start failed for stream ${streamId} during ${reason}:`, err.message);
        return false;
    });
}

/**
 * Attach diagnostic logging to track/stream events.
 *
 * IMPORTANT: These handlers NO LONGER trigger recovery directly.
 * Recovery is driven exclusively by the frame watchdog in startTrackKeepalive().
 *
 * On Steam Deck / PipeWire / Gamescope, track 'ended' and stream 'inactive'
 * events fire spuriously every few minutes during normal operation (GPU
 * compositing switches, power state transitions, PipeWire pipeline
 * renegotiations). Reacting to these events caused the stream to go black
 * and restart constantly. The watchdog approach only triggers recovery when
 * frames actually stop being produced for 20+ seconds.
 */
function attachLocalStreamRecoveryHandlers(streamId) {
    const ss = getStreamState(streamId);
    if (!ss?.localStream) return;
    const currentStream = ss.localStream;

    const isStillCurrent = () => {
        const latest = getStreamState(streamId);
        return latest && latest.localStream === currentStream;
    };

    currentStream.getTracks().forEach((track) => {
        track.addEventListener('ended', () => {
            if (!isStillCurrent()) return;
            console.log(`[Broadcast] Track '${track.kind}' ended event (readyState: ${track.readyState}) — watchdog will handle if persistent`);
            _bcCamDiag(getStreamState(streamId), `${track.kind}-ended`);
        }, { once: true });

        track.addEventListener('mute', () => {
            if (!isStillCurrent()) return;
            console.log(`[Broadcast] Track '${track.kind}' muted (readyState: ${track.readyState})`);
            _bcCamDiag(getStreamState(streamId), `${track.kind}-mute`);
            if (track.kind === 'video') {
                const ss2 = getStreamState(streamId);
                if (ss2) ss2._videoTrackMutedAt = Date.now();
            }
        });
        track.addEventListener('unmute', () => {
            if (!isStillCurrent()) return;
            console.log(`[Broadcast] Track '${track.kind}' unmuted (readyState: ${track.readyState})`);
            _bcCamDiag(getStreamState(streamId), `${track.kind}-unmute`);
            if (track.kind === 'video') {
                const ss2 = getStreamState(streamId);
                if (ss2) {
                    ss2._videoTrackMutedAt = null;
                    ss2._watchdogResetRequested = true; // signal watchdog to reset timer
                }
            }
        });
    });

    if (typeof currentStream.addEventListener === 'function') {
        currentStream.addEventListener('inactive', () => {
            if (!isStillCurrent()) return;
            const latest = getStreamState(streamId);
            if (latest._suppressRecovery) return;
            console.log('[Broadcast] MediaStream inactive event — watchdog will handle if persistent');
        }, { once: true });
    }
}

function scheduleMediaRecovery(streamId, reason = 'media interrupted') {
    const ss = getStreamState(streamId);
    if (!ss || ss.mediaRecoveryInProgress || ss.mediaRecoveryTimer || !broadcastState.streams.has(streamId)) return;
    // A phone cannot open its camera from the background: the resume check runs when the tab is in front again.
    if (document.hidden && isMobileBroadcaster()) {
        console.log(`[Broadcast] Recovery waits for the tab to be in front (${reason})`);
        return;
    }

    // Recovery cooldown — if media was just recovered, spurious track events from
    // the fresh capture pipeline should be ignored. This prevents rapid recovery
    // loops on Steam Deck / PipeWire where tracks can fire ended events briefly
    // after a new getUserMedia call.
    const RECOVERY_COOLDOWN_MS = 60000;
    if (ss._lastRecoveryCompletedAt && (Date.now() - ss._lastRecoveryCompletedAt) < RECOVERY_COOLDOWN_MS) {
        console.log(`[Broadcast] Ignoring recovery trigger during cooldown (${reason})`);
        return;
    }

    if (broadcastState.settings.broadcastLimit === 'stop') {
        toast(`Broadcast input lost (${reason}). Stream stopping.`, 'error');
        api(`/streams/${streamId}`, { method: 'DELETE' }).catch(() => {}).finally(() => cleanupStream(streamId));
        return;
    }

    const delay = Math.min(2000 * (ss.mediaRecoveryAttempts + 1), 10000);
    _bcCamDiag(ss, 'recovery', { reason: String(reason).slice(0, 80), attempt: ss.mediaRecoveryAttempts + 1 });
    ss.mediaRecoveryAttempts += 1;
    ss._recoveryStartedAt = Date.now();
    if (broadcastState.activeStreamId === streamId) {
        updateBroadcastStatus('checking');
        // Only show warning toast on first attempt — subsequent retries log silently
        if (ss.mediaRecoveryAttempts <= 1) {
            toast(`Broadcast interrupted — attempting recovery (${reason})`, 'warning');
        } else {
            console.warn(`[Broadcast] Media recovery retry ${ss.mediaRecoveryAttempts} (${reason})`);
        }
    }
    ss.mediaRecoveryTimer = setTimeout(() => {
        ss.mediaRecoveryTimer = null;
        recoverStreamMedia(streamId, reason).catch((err) => {
            console.warn('[Broadcast] Media recovery failed:', err.message);
            const latest = getStreamState(streamId);
            if (!latest) return;
            latest.mediaRecoveryInProgress = false;
            if (latest.mediaRecoveryAttempts < 4) {
                scheduleMediaRecovery(streamId, err.message || reason);
            } else if (broadcastState.activeStreamId === streamId) {
                updateBroadcastStatus('error');
                toast('Broadcast recovery failed — please restart the stream', 'error');
            }
        });
    }, delay);
}

async function recoverStreamMedia(streamId, reason = 'media interrupted') {
    const ss = getStreamState(streamId);
    if (!ss || ss.mediaRecoveryInProgress) return;
    ss.mediaRecoveryInProgress = true;
    _bcSessionChanged();   // the phone studio stays up and says "Reconnecting" while the media restarts
    await uploadVodRecording(streamId, { finalizeStream: false });

    // Stop the RS restream BEFORE nulling localStream — prevents the
    // "localStream lost before join" race if an RS start is in-flight.
    const hadRsRestream = !!ss.robotStreamer?.active;
    await stopRobotStreamerRestream(streamId, { quiet: true }).catch(() => {});
    _cleanupSfuProduce(streamId);

    // Suppress recovery and null-out localStream BEFORE stopping tracks.
    // This ensures the ended/inactive handlers see a different localStream
    // reference and bail out, preventing re-entrant recovery loops.
    stopTrackKeepalive(streamId);
    ss._suppressRecovery = true;
    if (ss.localStream) {
        const oldStream = ss.localStream;
        ss.localStream = null;
        try { oldStream.getTracks().forEach((track) => track.stop()); } catch {}
    }

    await startMediaCapture(streamId);
    ss._suppressRecovery = false; // new stream handlers are now attached
    startVodRecording(streamId);

    if (!ss.signalingWs || ss.signalingWs.readyState !== WebSocket.OPEN) {
        connectSignaling(streamId);
    } else {
        _ensureSfuBroadcastReady(streamId, 'media-recovery');
    }

    // Full RS restart after new media is acquired — old producers are dead
    // after a track-ended event so replaceTrack won't work.
    if (hadRsRestream || canUseRobotStreamerRestream()) {
        startRobotStreamerRestream(streamId).catch((err) => {
            console.warn('[RS Restream] Restart after media recovery failed:', err.message);
        });
    }

    ss.mediaRecoveryAttempts = 0;
    ss.mediaRecoveryInProgress = false;
    ss._lastRecoveryCompletedAt = Date.now();
    _bcSessionChanged();
    if (broadcastState.activeStreamId === streamId) {
        updateBroadcastStatusFromConnections(streamId);
        // Only show success toast if recovery was slow enough for the user to notice
        const elapsed = Date.now() - (ss._recoveryStartedAt || 0);
        if (elapsed > 5000) {
            toast(`Broadcast recovered after ${reason}`, 'success');
        } else {
            console.log(`[Broadcast] Silent recovery succeeded in ${elapsed}ms (${reason})`);
        }
    }
}

/** Get the active stream's state, or null */
function getActiveStreamState() {
    return broadcastState.activeStreamId != null ? broadcastState.streams.get(broadcastState.activeStreamId) || null : null;
}

/** Get specific stream state by ID */
function getStreamState(streamId) {
    return broadcastState.streams.get(streamId) || null;
}

/** Whether any streams are currently active */
function isStreaming() {
    return broadcastState.streams.size > 0;
}

/* ── Broadcast Tabs Management ──────────────────────────────── */

/**
 * Switch between broadcast tabs (Go Live, Past Streams, Broadcast Settings)
 */
function switchBroadcastTab(tabName) {
    // If switching away from the live broadcast view to a page-level tab,
    // hide the live/instructions panels so the tab content is visible
    const hidePanels = ['bc-browser-broadcast', 'bc-rtmp-instructions', 'bc-jsmpeg-instructions', 'bc-webrtc-obs-instructions'];
    for (const id of hidePanels) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    }

    // Show the page tabs nav (it may be hidden during live view)
    const tabsNav = document.querySelector('.broadcast-page-tabs-nav');
    if (tabsNav) tabsNav.style.display = '';

    // Hide all tab content
    const allTabs = document.querySelectorAll('.broadcast-tab-content');
    allTabs.forEach(tab => tab.classList.remove('active'));

    // Show selected tab content
    const selectedTab = document.querySelector(`.broadcast-tab-content[data-tab="${tabName}"]`);
    if (selectedTab) {
        selectedTab.classList.add('active');
    }

    // Update tab button states
    const allButtons = document.querySelectorAll('.broadcast-page-tab-btn');
    allButtons.forEach(btn => btn.classList.remove('active'));

    const activeButton = document.querySelector(`.broadcast-page-tab-btn[data-tab="${tabName}"]`);
    if (activeButton) {
        activeButton.classList.add('active');
        updateTabIndicator(activeButton);
    }

    // Load tab content if needed
    if (tabName === 'broadcast-settings') {
        loadBroadcastSettingsForm();
    } else if (tabName === 'go-live') {
        // If there's an active stream, restore the live broadcast view
        const ss = getActiveStreamState?.();
        if (ss && ss.localStream) {
            showBrowserBroadcast();
        }
    }

    // Save active tab preference
    try {
        localStorage.setItem('openvibe_active_broadcast_tab', tabName);
    } catch {}
}

/**
 * Update the tab indicator position
 */
function updateTabIndicator(activeButton) {
    const indicator = document.querySelector('.broadcast-page-tabs-indicator');
    if (!indicator || !activeButton) return;

    const container = document.querySelector('.broadcast-page-tabs-container');
    if (!container) return;

    const buttonRect = activeButton.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const relativeLeft = buttonRect.left - containerRect.left;

    indicator.style.left = `${relativeLeft}px`;
    indicator.style.width = `${buttonRect.width}px`;
}

/**
 * Initialize broadcast tabs on page load
 */
function initBroadcastTabs() {
    // Restore saved tab preference
    let savedTab = 'go-live';
    try {
        savedTab = localStorage.getItem('openvibe_active_broadcast_tab') || 'go-live';
    } catch {}

    switchBroadcastTab(savedTab);

    // Add resize listener for indicator
    window.addEventListener('resize', () => {
        const activeButton = document.querySelector('.broadcast-page-tab-btn.active');
        updateTabIndicator(activeButton);
    });
}

/* ── Load/Save Settings ──────────────────────────────────────── */
function loadBroadcastSettings() {
    try {
        const saved = localStorage.getItem('openvibe_broadcast_settings');
        if (saved) broadcastState.settings = { ...broadcastState.settings, ...JSON.parse(saved) };
    } catch { /* ignore */ }
}
function saveBroadcastSettings() {
    try { localStorage.setItem('openvibe_broadcast_settings', JSON.stringify(broadcastState.settings)); } catch {}
    // Persist to server for the selected managed stream (fire-and-forget)
    const msSelect = document.getElementById('bc-managed-stream');
    const msId = msSelect?.value ? parseInt(msSelect.value) : null;
    if (msId) {
        api('/streams/broadcast-settings', {
            method: 'PUT',
            body: { managed_stream_id: msId, settings: broadcastState.settings },
        }).catch(() => {});
    }
}

async function loadManagedStreamSettings(managedStreamId) {
    if (!managedStreamId) return;
    try {
        const data = await api(`/streams/broadcast-settings?managed_stream_id=${managedStreamId}`);
        if (data.settings && Object.keys(data.settings).length > 0) {
            broadcastState.settings = { ...broadcastState.settings, ...data.settings };
            try { localStorage.setItem('openvibe_broadcast_settings', JSON.stringify(broadcastState.settings)); } catch {}
        }
    } catch { /* ignore — use localStorage fallback */ }
}

function setRobotStreamerStatus(message, tone = 'info', targetId = 'bc-rsStatus') {
    const el = document.getElementById(targetId);
    if (!el) return;
    const colors = {
        success: 'var(--success, #22c55e)',
        error: 'var(--danger, #ef4444)',
        warning: 'var(--warning, #f59e0b)',
        info: 'var(--text-muted, #9ca3af)',
    };
    el.textContent = message;
    el.style.color = colors[tone] || colors.info;
}

function populateRobotStreamerSelect(rs, { keepChoice = false } = {}) {
    const select = document.getElementById('bc-rsRobotSelect');
    if (!select) return;
    const previous = keepChoice && select.value;
    const selectedId = String(rs.robotId || '');
    const items = Array.isArray(rs.availableRobots) ? rs.availableRobots : [];
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = rs.robotListAvailable === false ? 'RobotStreamer list unavailable'
        : rs.robotListAvailable === true ? (items.length ? 'Select a RobotStreamer stream' : 'No robots returned by RobotStreamer')
            : 'Validate to load your RobotStreamer streams';
    select.replaceChildren(placeholder);
    for (const robot of items) {
        const option = document.createElement('option');
        option.value = robot.robot_id;
        const count = robot.viewers;
        const viewers = Number.isInteger(count) && count >= 0 ? `${count} viewer${count === 1 ? '' : 's'}` : 'viewer count unknown';
        option.textContent = `${robot.robot_name || `Robot ${robot.robot_id}`} (${robot.robot_id}) • ${robot.status || 'unknown'} • ${viewers}`;
        select.appendChild(option);
    }
    if (selectedId && !items.some(robot => String(robot.robot_id) === selectedId)) {
        const saved = document.createElement('option');
        saved.value = selectedId;
        saved.textContent = `${rs.streamName || `Robot ${selectedId}`} (saved)`;
        select.appendChild(saved);
    }
    select.value = previous && Array.from(select.options).some(option => option.value === previous) ? previous : selectedId;
}

let _rsPanelRead = 0, _rsPanelWrite = 0;

function _rsPanelSettings(integration, slot) {
    return {
        loaded: true, managedStreamId: slot || null,
        enabled: !!integration.enabled, mirrorChat: integration.mirror_chat !== false,
        hasToken: !!integration.has_token, robotId: String(integration.robot_id || ''),
        ownerId: String(integration.owner_id || ''), ownerName: integration.owner_name || '',
        streamName: integration.stream_name || '', passthrough: !!integration.passthrough,
    };
}

function _rsSamePanelTarget(a, b) {
    return a.managedStreamId === b.managedStreamId && a.hasToken === b.hasToken
        && a.ownerId === b.ownerId && a.ownerName === b.ownerName && a.robotId === b.robotId;
}

function _rsPanelRoster(integration, previous) {
    return typeof integration.robot_list_available === 'boolean' ? {
        availableRobots: integration.available_robots || [], robotListAvailable: integration.robot_list_available,
    } : {
        availableRobots: previous?.availableRobots || [], robotListAvailable: previous?.robotListAvailable ?? null,
    };
}

function syncRobotStreamerUI() {
    const rs = broadcastState.robotStreamer;
    const setCheck = (id, value) => { const el = document.getElementById(id); if (el) el.checked = !!value; };
    const setVal = (id, value) => { const el = document.getElementById(id); if (el) el.value = value || ''; };

    setCheck('bc-rsEnabled', rs.enabled);
    setCheck('bc-rsMirrorChat', rs.mirrorChat);
    setVal('bc-rsRobotInput', rs.robotId);
    populateRobotStreamerSelect(rs);

    const tokenEl = document.getElementById('bc-rsToken');
    if (tokenEl) tokenEl.placeholder = rs.hasToken
        ? 'Saved token on file — paste a new one only if you want to replace it'
        : 'Paste your robotstreamer-token cookie or JWT';

    const summary = !rs.managedStreamId
        ? 'Pick a stream slot: RobotStreamer is set up per stream slot.'
        : rs.ownerName || rs.streamName
            ? `Configured for ${rs.streamName || `Robot ${rs.robotId}`} as ${rs.ownerName || rs.ownerId || 'unknown owner'}.`
            : 'RobotStreamer restreaming works with browser WebRTC broadcasting. Paste your RobotStreamer token, validate a robot, then go live.';
    setRobotStreamerStatus(summary, rs.hasToken ? 'success' : 'info', 'bc-rsStatus');

    // Update live status based on current state
    const liveStatusEl = document.getElementById('bc-rsLiveStatus');
    if (liveStatusEl) {
        // Don't overwrite active status messages from ongoing restream
        const currentText = liveStatusEl.textContent;
        const isActiveStatus = currentText.includes('live') || currentText.includes('connecting') || currentText.includes('reconnect') || currentText.includes('Loading') || currentText.includes('Joining') || currentText.includes('Sending') || currentText.includes('Negotiating') || currentText.includes('Creating');
        if (!isActiveStatus) {
            if (rs.enabled && rs.hasToken && rs.robotId) {
                setRobotStreamerStatus('RobotStreamer restream ready — will start when you go live.', 'info', 'bc-rsLiveStatus');
                // If we're already live but RS isn't running, trigger start now
                // (fixes race condition where integration loads after go-live)
                for (const [streamId, ss] of broadcastState.streams) {
                    if (ss.localStream && !ss.robotStreamer?.active && !ss._rsRestreamStarting && isRsRestreamAssigned(streamId)) {
                        console.log('[RS Sync] Integration loaded while live — triggering RS start for stream', streamId);
                        maybeStartRsRestream(streamId);
                        break;
                    }
                }
            } else if (!rs.enabled) {
                setRobotStreamerStatus('RobotStreamer restream is disabled.', 'info', 'bc-rsLiveStatus');
            } else {
                setRobotStreamerStatus('RobotStreamer needs configuration — validate settings above.', 'info', 'bc-rsLiveStatus');
            }
        }
    }
    updateRsRestreamSlotUI();
}

async function loadRobotStreamerIntegration() {
    const request = ++_rsPanelRead;
    const write = _rsPanelWrite;
    const managedStreamId = _restreamPanelSlotId();
    const intent = rsSlotIntent(managedStreamId);
    const current = () => intent() && _rsPanelRead === request && _rsPanelWrite === write && _restreamPanelSlotId() === managedStreamId;
    const doLoad = async () => {
        if (!current()) return;
        try {
            // Settings are available without waiting for the optional provider roster.
            const url = managedStreamId ? `/robotstreamer/integration?managed_stream_id=${managedStreamId}` : '/robotstreamer/integration';
            const data = await api(managedStreamId ? `${url}&settings_only=1` : url);
            if (!current()) return;
            const integration = data.integration || {};
            const next = _rsPanelSettings(integration, managedStreamId);
            const previous = broadcastState.robotStreamer;
            const state = broadcastState.robotStreamer = {
                ...next, ..._rsPanelRoster(integration, _rsSamePanelTarget(previous, next) ? previous : null),
            };
            syncRobotStreamerUI();
            if (managedStreamId && state.hasToken) {
                // A preference-only save updates this same object. A replacement
                // credential, target, account or slot cannot inherit its roster request.
                const applyRoster = (roster) => {
                    if (broadcastState.robotStreamer !== state || _restreamPanelSlotId() !== managedStreamId) return;
                    if (roster && (!_rsSamePanelTarget(state, _rsPanelSettings(roster, managedStreamId))
                        || roster.robot_list_available == null)) return;
                    Object.assign(state, _rsPanelRoster(roster || { robot_list_available: false }));
                    populateRobotStreamerSelect(state, { keepChoice: true });
                };
                api(url).then(({ integration: roster }) => { if (roster) applyRoster(roster); }, () => applyRoster(null));
            }
        } catch (err) {
            if (!current()) return;
            broadcastState.robotStreamer.loaded = true;
            setRobotStreamerStatus(err.message || 'Failed to load RobotStreamer settings', 'error');
        }
    };
    _robotStreamerIntegrationPromise = doLoad();
    return _robotStreamerIntegrationPromise;
}

function getRobotStreamerFormData() {
    const selectRobot = document.getElementById('bc-rsRobotSelect')?.value || '';
    const inputRobot = document.getElementById('bc-rsRobotInput')?.value.trim() || '';
    return {
        enabled: !!document.getElementById('bc-rsEnabled')?.checked,
        mirror_chat: !!document.getElementById('bc-rsMirrorChat')?.checked,
        token: document.getElementById('bc-rsToken')?.value.trim() || '',
        robot_input: inputRobot && inputRobot !== String(broadcastState.robotStreamer.robotId || '')
            ? inputRobot : selectRobot || inputRobot,
        managed_stream_id: _restreamPanelSlotId() || null,
    };
}

/** RobotStreamer settings belong to a stream slot; say so instead of calling the server without one. */
function _rsNeedsSlot(payload) {
    if (payload.managed_stream_id) return false;
    setRobotStreamerStatus('Pick a stream slot first: RobotStreamer is set up per stream slot.', 'error');
    return true;
}

async function validateRobotStreamerIntegration() {
    const payload = getRobotStreamerFormData();
    if (_rsNeedsSlot(payload)) return;
    const write = ++_rsPanelWrite;
    const intent = rsSlotIntent(payload.managed_stream_id);
    const current = () => intent() && write === _rsPanelWrite && _restreamPanelSlotId() === payload.managed_stream_id;
    if (!current()) return;
    setRobotStreamerStatus('Validating RobotStreamer settings…', 'info');
    try {
        const data = await api('/robotstreamer/integration/validate', { method: 'POST', body: payload });
        if (!current()) return;
        const integration = data.integration || {};
        const next = _rsPanelSettings(integration, payload.managed_stream_id);
        const previous = broadcastState.robotStreamer;
        broadcastState.robotStreamer = {
            ...next, enabled: previous.enabled, mirrorChat: previous.mirrorChat, ..._rsPanelRoster(integration),
        };
        syncRobotStreamerUI();
        setRobotStreamerStatus(`Validated ${integration.stream_name || `robot ${integration.robot_id}`}.`, 'success');
        toast('RobotStreamer settings validated', 'success');
    } catch (err) {
        if (!current()) return;
        setRobotStreamerStatus(err.message || 'RobotStreamer validation failed', 'error');
        toast(err.message || 'RobotStreamer validation failed', 'error');
    }
}

async function saveRobotStreamerIntegration() {
    const payload = getRobotStreamerFormData();
    if (_rsNeedsSlot(payload)) return;
    const write = ++_rsPanelWrite;
    const intent = rsSlotIntent(payload.managed_stream_id, true);
    const panelCurrent = () => write === _rsPanelWrite && _restreamPanelSlotId() === payload.managed_stream_id;
    setRobotStreamerStatus('Saving RobotStreamer settings…', 'info');
    try {
        const data = await api('/robotstreamer/integration', { method: 'PUT', body: payload });
        if (!intent() || !panelCurrent()) return;
        const integration = data.integration || {};
        _rsSlotIntegrationCache.set(Number(payload.managed_stream_id), { fetchedAt: Date.now(), integration });
        const next = _rsPanelSettings(integration, payload.managed_stream_id);
        const previous = broadcastState.robotStreamer;
        const preferencesOnly = !payload.token && integration.robot_list_available == null
            && _rsSamePanelTarget(previous, next);
        if (preferencesOnly) Object.assign(previous, next);
        else broadcastState.robotStreamer = { ...next, ..._rsPanelRoster(integration) };
        const tokenEl = document.getElementById('bc-rsToken');
        if (tokenEl) tokenEl.value = '';
        syncRobotStreamerUI();
        setRobotStreamerStatus('RobotStreamer settings saved.', 'success');
        // Never restart a different slot or resurrect an earlier browser publish.
        intent.finish();
        const restreamTargets = [...broadcastState.streams.entries()]
            .filter(([, state]) => state?.localStream && state.streamData?.managed_stream_id === payload.managed_stream_id)
            .map(([streamId]) => streamId);
        for (const streamId of restreamTargets) {
            const ss = getStreamState(streamId);
            if (ss) ss._rsSlotIntegration = integration;
        }
        for (const streamId of data.changed === false ? [] : restreamTargets) {
            if (integration.enabled && isRsRestreamAssigned(streamId)) {
                stopRobotStreamerRestream(streamId, { quiet: true })
                    .catch(() => {})
                    .finally(() => { if (intent() && getStreamState(streamId)?.streamData?.managed_stream_id === payload.managed_stream_id) startRobotStreamerRestream(streamId).catch(() => {}); });
            } else {
                stopRobotStreamerRestream(streamId).catch(() => {});
            }
        }
        if (panelCurrent()) toast('RobotStreamer settings saved', 'success');
    } catch (err) {
        if (!intent() || !panelCurrent()) return;
        setRobotStreamerStatus(err.message || 'Failed to save RobotStreamer settings', 'error');
        toast(err.message || 'Failed to save RobotStreamer settings', 'error');
    } finally { intent.finish(); }
}

/* ── Broadcast Chat Helper ───────────────────────────────────── */
/**
 * Single entry point for broadcast-page chat. Shows the sidebar and
 * ensures a chat WebSocket is connected for the given stream.
 * Idempotent — safe to call multiple times for the same stream.
 */
function ensureBroadcastChat(streamId) {
    const sidebar = document.getElementById('bc-chat-sidebar');
    if (sidebar) sidebar.style.display = '';
    // The broadcast page is the signed-in streamer's own channel: say so, or chat takes it for someone else's and
    // never reads the streamer's own messages aloud (chat.js _isOwnChannelChat).
    if (streamId) withChatUi(() => initChat(streamId, (typeof currentUser !== 'undefined' && currentUser && currentUser.id) || null));
}

/* ── Sign-in gate ────────────────────────────────────────────── */
/**
 * Going live needs an OpenVibe account. For a guest, /broadcast shows the sign-in gate in place of
 * the slot workspace and nothing else runs: no slot, restream or RobotStreamer request, and no way
 * to create anything (the empty workspace used to offer "Create stream slot" and swallow the 401).
 * Returns whether the page may load.
 */
function _broadcastSignInGate(signedIn) {
    const gate = document.getElementById('bc-signin-gate');
    const manager = document.getElementById('bc-stream-manager');
    if (gate) gate.hidden = !!signedIn;
    if (manager) manager.classList.toggle('bc-guest', !signedIn);
    return !!signedIn;
}

/* ── Initialize Broadcast Page ───────────────────────────────── */
async function loadBroadcastPage() {
    if (!_broadcastSignInGate(!!currentUser)) {
        showStreamManager();
        return;
    }
    loadBroadcastSettings();
    loadRobotStreamerIntegration().catch(() => {});
    loadRestreamDestinations().catch(() => {});

    // Init workspace (replaces loadBroadcastManagedStreams)
    initBroadcastWorkspace().catch(err => console.warn('[Broadcast] Workspace init failed:', err));

    // If THIS tab has active browser WebRTC streams (localStream exists), restore UI
    if (broadcastState.streams.size > 0 && broadcastState.activeStreamId != null) {
        const ss = getActiveStreamState();
        if (ss && ss.streamData?.protocol === 'webrtc' && ss.localStream) {
            await buildBroadcastTabs(broadcastState.activeStreamId);
            showBrowserBroadcast();
            const preview = document.getElementById('bc-video-preview');
            if (preview) { preview.srcObject = ss.localStream; preview.muted = true; preview.play().catch(() => {}); }
            const ph = document.getElementById('bc-video-placeholder');
            if (ph) ph.style.display = 'none';
            ensureBroadcastChat(ss.streamData.id);
            startGlobalDisplayTimers();
            updateRsRestreamSlotUI();
            startRestreamStatusPolling();
            return;
        }
    }

    // Always show stream manager — never auto-resume WebRTC streams from other tabs/devices
    // (connecting signaling would override the existing broadcaster)
    hideBroadcastTabs();
    showStreamManager();
    loadExistingStreams().catch(() => {});
}

/* ── Stream Manager (Step 0) ─────────────────────────────────── */
function showStreamManager() {
    const ids = ['bc-stream-manager', 'bc-browser-broadcast', 'bc-rtmp-instructions', 'bc-jsmpeg-instructions', 'bc-webrtc-obs-instructions'];
    ids.forEach((id, i) => { const el = document.getElementById(id); if (el) el.style.display = i === 0 ? '' : 'none'; });
    const chat = document.getElementById('bc-chat-sidebar'); if (chat) chat.style.display = 'none';
    const info = document.getElementById('bc-info-bar'); if (info) info.style.display = 'none';
}

/** Pre-fill broadcast form with last-used title/description from localStorage */
function _restoreLastBroadcastFields() {
    const titleEl = document.getElementById('bc-title');
    if (titleEl && !titleEl.value) titleEl.value = localStorage.getItem('bc-last-title') || '';
    const descEl = document.getElementById('bc-description');
    if (descEl && !descEl.value) descEl.value = localStorage.getItem('bc-last-description') || '';
    // Populate username in create reassurance text
    const usernameEl = document.getElementById('bc-create-username');
    if (usernameEl && currentUser?.username) usernameEl.textContent = currentUser.username;
}

async function loadBroadcastManagedStreams() {
    const select = document.getElementById('bc-managed-stream');
    if (!select) return;
    try {
        const data = await api('/streams/managed');
        const managed = data.managed_streams || [];
        select.innerHTML = managed.length
            ? managed.map(ms => `<option value="${ms.id}">${esc(ms.title || 'Untitled')}${ms.slug ? ` (${esc(ms.slug)})` : ''}</option>`).join('')
            : '<option value="">Default stream</option>';
        // Load server-side settings for the initially selected managed stream
        if (managed.length && select.value) {
            loadManagedStreamSettings(parseInt(select.value)).then(() => syncSettingsUI()).catch(() => {});
        }
        // On change, load settings for the newly selected managed stream
        select.addEventListener('change', async () => {
            const msId = select.value ? parseInt(select.value) : null;
            if (msId) {
                await loadManagedStreamSettings(msId);
                syncSettingsUI();
            }
        });
    } catch {
        select.innerHTML = '<option value="">Default stream</option>';
    }
}

/* ── Broadcast Stream Tabs ───────────────────────────────────── */

/**
 * Build/rebuild the broadcast tab bar from the user's active streams.
 * @param {number|null} activeStreamId - Stream to mark active, or null for [+] tab
 * @param {number|null} excludeStreamId - Stream ID to exclude (just-ended, DELETE pending)
 */
async function buildBroadcastTabs(activeStreamId, excludeStreamId = null) {
    // The top per-stream tab bar is redundant with the dedicated "Active Streams"
    // tab, so it's disabled. Kept as a no-op so existing call sites don't break.
    hideBroadcastTabs();
    return;
    /* eslint-disable no-unreachable */
    const bar = document.getElementById('bc-tabs-bar');
    const scroll = document.getElementById('bc-tabs-scroll');
    if (!bar || !scroll) return;

    let liveStreams = [];
    try {
        const data = await api('/streams/mine');
        liveStreams = (data.streams || []).filter(s => s.is_live && s.id !== excludeStreamId);
    } catch {}

    if (liveStreams.length === 0 && !activeStreamId) {
        hideBroadcastTabs();
        return;
    }

    bar.style.display = '';

    // Mark [+] add button active state
    const addBtn = bar.querySelector('.bc-tab-add');
    if (addBtn) addBtn.classList.toggle('active', activeStreamId === null);

    scroll.innerHTML = liveStreams.map(s => {
        const isActive = s.id === activeStreamId;
        const title = esc(s.title || 'Untitled');
        const truncTitle = title.length > 25 ? title.slice(0, 23) + '…' : title;
        // Show a broadcasting indicator if this stream has active media state
        const hasBrowserState = broadcastState.streams.has(s.id) && broadcastState.streams.get(s.id).localStream;
        const dotClass = hasBrowserState ? 'bc-tab-dot bc-tab-dot-broadcasting' : 'bc-tab-dot';
        const vc = s.viewer_count || 0;
        return `<button class="bc-tab ${isActive ? 'active' : ''}"
                    onclick="switchToStreamTab(${s.id})"
                    data-stream-id="${s.id}" title="${title}">
            <span class="${dotClass}"></span>
            <span>${truncTitle}</span>
            <span class="bc-tab-viewers" data-stream-id="${s.id}"><i class="fa-solid fa-user-group"></i> ${vc}</span>
            <span class="bc-tab-close" onclick="event.stopPropagation();endBroadcastTab(${s.id})" title="End stream"><i class="fa-solid fa-xmark"></i></span>
        </button>`;
    }).join('');
}

function hideBroadcastTabs() {
    const bar = document.getElementById('bc-tabs-bar');
    if (bar) bar.style.display = 'none';
}

/**
 * Switch to a live stream's controls view when its tab is clicked.
 */
async function switchToStreamTab(streamId) {
    // Update tab highlight
    const scroll = document.getElementById('bc-tabs-scroll');
    if (scroll) scroll.querySelectorAll('.bc-tab').forEach(t => t.classList.toggle('active', parseInt(t.dataset.streamId) === streamId));
    const addBtn = document.querySelector('.bc-tab-add');
    if (addBtn) addBtn.classList.remove('active');

    // If we have active state for this stream, just switch the preview (no teardown)
    const ss = getStreamState(streamId);
    if (ss && ss.localStream) {
        broadcastState.activeStreamId = streamId;
        showBrowserBroadcast();
        const preview = document.getElementById('bc-video-preview');
        if (preview) { preview.srcObject = ss.localStream; preview.muted = true; preview.play().catch(() => {}); }
        const ph = document.getElementById('bc-video-placeholder');
        if (ph) ph.style.display = 'none';
        startGlobalDisplayTimers();
        updateBroadcastStatusFromConnections(streamId);
        ensureBroadcastChat(streamId);
        if (!ss.robotStreamer?.active) maybeStartRsRestream(streamId);
        updateRsRestreamSlotUI();
        return;
    }

    // No active state — load stream data and resume
    try {
        const data = await api(`/streams/${streamId}`);
        const stream = data.stream;
        if (!stream || !stream.is_live) {
            toast('Stream is no longer live', 'error');
            await buildBroadcastTabs(null);
            showStreamManager();
            loadExistingStreams();
            return;
        }
        await resumeStreamView(stream);
    } catch (e) {
        toast(e.message || 'Failed to load stream', 'error');
    }
}

/**
 * Show the create-stream form from the [+] button.
 * Keeps tabs visible so user can switch back to active streams.
 */
async function showCreateStreamPanel() {
    // Mark [+] as active, deactivate stream tabs
    const scroll = document.getElementById('bc-tabs-scroll');
    if (scroll) scroll.querySelectorAll('.bc-tab').forEach(t => t.classList.remove('active'));
    const addBtn = document.querySelector('.bc-tab-add');
    if (addBtn) addBtn.classList.add('active');

    // Don't tear down active browser streams — just hide the panels
    const ids = ['bc-browser-broadcast', 'bc-rtmp-instructions', 'bc-jsmpeg-instructions', 'bc-webrtc-obs-instructions'];
    ids.forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });
    const chat = document.getElementById('bc-chat-sidebar'); if (chat) chat.style.display = 'none';
    const info = document.getElementById('bc-info-bar'); if (info) info.style.display = 'none';

    // Show just the create section (hide existing streams panel since tabs replace it)
    const mgr = document.getElementById('bc-stream-manager');
    if (mgr) mgr.style.display = '';
    const existingEl = document.getElementById('bc-existing-streams');
    if (existingEl) existingEl.style.display = 'none';
    const createEl = document.getElementById('bc-create-section');
    if (createEl) createEl.style.display = '';

    // Restore last-used form fields from localStorage
    _restoreLastBroadcastFields();

    // Populate device selectors for the create form
    await populateCreateFormDevices();
}

/**
 * End a stream directly from its tab's close button (×).
 */
async function endBroadcastTab(streamId) {
    if (!confirm('End this stream?')) return;
    try {
        // Detach VOD state and clean up immediately — VOD finalize + DELETE happen in background
        const ss = getStreamState(streamId);
        let bgCtx = null;
        if (ss) {
            bgCtx = _detachVodForBackground(streamId);
            cleanupStream(streamId);
        }
        toast('Stream ended', 'info');
        _backgroundStreamEnd(streamId, bgCtx);

        // Rebuild tabs (exclude stopped stream — DELETE hasn't fired yet)
        const data = await api('/streams/mine');
        const remaining = (data.streams || []).filter(s => s.is_live && s.id !== streamId);
        if (remaining.length > 0) {
            // Keep tabs visible but return user to the create panel.
            // Do NOT auto-switch into another live stream — let the user click its tab explicitly.
            await buildBroadcastTabs(null, streamId);
            await showCreateStreamPanel();
        } else {
            hideBroadcastTabs();
            clearGlobalDisplayTimers();
            setNavLiveIndicator(false);
            showStreamManager();
            loadExistingStreams(streamId);
            // Scroll create section into view so user lands on "Create New Stream"
            const createSec = document.getElementById('bc-create-section');
            if (createSec) createSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    } catch (e) {
        toast(e.message || 'Failed to end stream', 'error');
        // Fallback — stream was already cleaned up, make sure UI recovers
        showStreamManager();
        loadExistingStreams(streamId);
    }
}

/**
 * Switch to a stream — if we have active state, just swap preview; otherwise resume fully.
 */
async function switchOrResumeStream(stream) {
    const ss = getStreamState(stream.id);
    if (ss && ss.localStream) {
        broadcastState.activeStreamId = stream.id;
        showBrowserBroadcast();
        const preview = document.getElementById('bc-video-preview');
        if (preview) { preview.srcObject = ss.localStream; preview.muted = true; preview.play().catch(() => {}); }
        const ph = document.getElementById('bc-video-placeholder');
        if (ph) ph.style.display = 'none';
        startGlobalDisplayTimers();
        updateBroadcastStatusFromConnections(stream.id);
        ensureBroadcastChat(stream.id);
        if (!ss.robotStreamer?.active) maybeStartRsRestream(stream.id);
    } else {
        await resumeStreamView(stream);
    }
}

/**
 * Show the appropriate UI for a stream without re-creating the stream session.
 * Called when switching tabs or loading the page with active streams.
 */
async function resumeStreamView(stream) {
    // Hide all panels first
    const ids = ['bc-stream-manager', 'bc-browser-broadcast', 'bc-rtmp-instructions', 'bc-jsmpeg-instructions', 'bc-webrtc-obs-instructions'];
    ids.forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });

    // Fetch and sync call mode from server
    try {
        const callData = await api(`/streams/${stream.id}/call`);
        _broadcastCallMode = callData.call_mode || null;
    } catch { _broadcastCallMode = null; }

    if (stream.protocol === 'webrtc') {
        // Check if we already have active state for this stream
        const existing = getStreamState(stream.id);
        if (existing && existing.localStream) {
            // Already broadcasting — just switch preview
            broadcastState.activeStreamId = stream.id;
            showBrowserBroadcast();
            const preview = document.getElementById('bc-video-preview');
            if (preview) { preview.srcObject = existing.localStream; preview.muted = true; preview.play().catch(() => {}); }
            const ph = document.getElementById('bc-video-placeholder');
            if (ph) ph.style.display = 'none';
            ensureBroadcastChat(stream.id);
            startGlobalDisplayTimers();
            if (!existing.robotStreamer?.active) maybeStartRsRestream(stream.id);
            showBroadcastCallControls(); updateBroadcastCallUI();
            updateRsRestreamSlotUI();
            return;
        }
        // Not yet broadcasting — create per-stream state and start capture
        const ss = createStreamState(stream);
        ss.startedAt = stream.started_at || new Date().toISOString();
        broadcastState.streams.set(stream.id, ss);
        broadcastState.activeStreamId = stream.id;
        setNavLiveIndicator(true);
        updateWorkspaceLiveStatus();
        showBrowserBroadcast();
        _bcOptional(populateDeviceLists, populateTTSVoices, syncSettingsUI);
        ensureBroadcastChat(stream.id);
        if (typeof refreshChatTTSContext === 'function') refreshChatTTSContext();
        startHeartbeat(stream.id);
        _bcPressedFor.add(stream.id);   // only a person's tap gets here (Resume, a stream's tab, Continue here)
        await startMediaCapture(stream.id); connectSignaling(stream.id); maybeStartRsRestream(stream.id); startVodRecording(stream.id);
        startGlobalDisplayTimers();
        acquireWakeLock();
        showBroadcastCallControls(); updateBroadcastCallUI();
        updateRsRestreamSlotUI();
        startRestreamStatusPolling();
    } else if (stream.protocol === 'rtmp') {
        const ss = createStreamState(stream);
        ss.startedAt = stream.started_at || new Date().toISOString();
        broadcastState.streams.set(stream.id, ss);
        broadcastState.activeStreamId = stream.id;
        setNavLiveIndicator(true);
        updateWorkspaceLiveStatus();
        showRTMPInstructions(stream);
        startHeartbeat(stream.id);
        startGlobalDisplayTimers();
        ensureBroadcastChat(stream.id);
        if (typeof refreshChatTTSContext === 'function') refreshChatTTSContext();
        showBroadcastCallControls(); updateBroadcastCallUI();
        startRestreamStatusPolling();
    } else if (stream.protocol === 'jsmpeg') {
        const ss = createStreamState(stream);
        ss.startedAt = stream.started_at || new Date().toISOString();
        broadcastState.streams.set(stream.id, ss);
        broadcastState.activeStreamId = stream.id;
        setNavLiveIndicator(true);
        updateWorkspaceLiveStatus();
        showJSMPEGInstructions(stream);
        startHeartbeat(stream.id);
        startGlobalDisplayTimers();
        ensureBroadcastChat(stream.id);
        if (typeof refreshChatTTSContext === 'function') refreshChatTTSContext();
        showBroadcastCallControls(); updateBroadcastCallUI();
        startRestreamStatusPolling();
    }
}

async function loadExistingStreams(excludeStreamId) {
    const activeListEl = document.getElementById('bc-active-list');
    if (!activeListEl) return;
    
    try {
        // Use the /mine endpoint to get all user's streams (the newest ended ones with their replays)
        const data = await api('/streams/mine?limit=30&vods=1');
        // Exclude the just-ended stream (background DELETE may not have fired yet)
        const all = (data.streams || []).filter(s => !excludeStreamId || s.id !== excludeStreamId);

        // The live ones as cards, then the last few streams with their replays: the tab was one small card on an
        // empty screen (owner, 2026-10-27).
        const live = all.filter(s => s.is_live);
        const ended = all.filter(s => !s.is_live).slice(0, 4);
        activeListEl.innerHTML = live.map(s => renderStreamItem(s)).join('')
            + (ended.length ? `<div class="bc-last-streams"><h3>Your last streams</h3>${ended.map(_renderEndedStream).join('')}</div>` : '');
        // The streamer's own recent session health, in plain words (Task AC): the just-ended stream if it
        // is the one excluded from the list, else the newest ended stream.
        const healthStream = (excludeStreamId && (data.streams || []).find(s => Number(s.id) === Number(excludeStreamId) && !s.is_live))
            || (data.streams || []).find(s => !s.is_live);
        _bcLoadHealthSummary(healthStream ? healthStream.id : null).catch(() => {});
        window._bcMyLive = live;
        window._bcMyLoaded = true;
        // Live on any slot from any device: the Go live AI card is for someone who has never streamed.
        if (typeof _glAiIntroGone === 'function') _glAiIntroGone();
        _updateBroadcastTopTabs(live.length, live);
        // The slot row marks the live ones from this list (any device), so it redraws when the list changes.
        if (typeof _wsRenderSidebar === 'function') _wsRenderSidebar();
    } catch (err) {
        console.error('[Broadcast] Failed to load active streams:', err);
        window._bcMyLoaded = true;
        _updateBroadcastTopTabs(0);
    }
}

/** How long ago, in words ("3 min", "2 h", "Oct 25"). */
function _bcAgo(iso) {
    const t = iso ? Date.parse(String(iso).replace(' ', 'T') + (String(iso).includes('Z') ? '' : 'Z')) : NaN;
    if (!Number.isFinite(t)) return '';
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    if (m < 24 * 60) return `${Math.round(m / 60)} h ago`;
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function _renderEndedStream(s) {
    const len = s.duration_seconds ? formatDuration(s.duration_seconds) : (s.vod_duration ? formatDuration(s.vod_duration) : '');
    const thumb = s.vod_thumbnail_url
        ? `<img src="${esc(s.vod_thumbnail_url)}" alt="" loading="lazy" onerror="this.remove()">`
        : '<i class="fa-solid fa-video" aria-hidden="true"></i>';
    // Icon buttons where the row is narrow, with their words where there is room (a container query on the list): the
    // labels wrapped under the row on a phone and doubled its height (the owner, 12-05: "terrible design … wasted space").
    const name = esc(s.title || 'this stream');
    const acts = s.vod_id
        ? `<span class="bc-last-acts"><a class="bc-act bc-act--replay" href="${esc(videoHref('vod', s.vod_id))}" aria-label="Replay ${name}" title="Replay"><i class="fa-solid fa-play" aria-hidden="true"></i><span class="bc-act-label">Replay</span></a><button type="button" class="bc-act bc-act--delete" data-vod="${esc(String(s.vod_id))}" data-title="${esc(s.title || 'Untitled')}" onclick="bcDeleteRecording(this)" aria-label="Delete the recording of ${name}" title="Delete"><i class="fa-solid fa-trash-can" aria-hidden="true"></i><span class="bc-act-label">Delete</span></button></span>`
        : '';
    // A stream ended in the last hour with no recording yet is still being saved by OpenVibe.Media.
    const t = Date.parse(String(s.ended_at || '').replace(' ', 'T') + (String(s.ended_at || '').includes('Z') ? '' : 'Z'));
    const saving = !s.vod_id && Number.isFinite(t) && Date.now() - t < 60 * 60 * 1000 ? ' · saving the recording…' : '';
    const lenBadge = len ? `<span class="bc-last-len">${esc(len)}</span>` : '';
    const thumbHtml = s.vod_id ? `<a class="bc-last-thumb" href="${esc(videoHref('vod', s.vod_id))}" tabindex="-1" aria-hidden="true">${thumb}${lenBadge}</a>` : `<span class="bc-last-thumb">${thumb}${lenBadge}</span>`;
    return `<div class="bc-last-item">${thumbHtml}
        <span class="bc-last-meta"><b>${esc(s.title || 'Untitled')}</b><small>${esc(_bcAgo(s.ended_at || s.started_at))}${saving || (!s.vod_id ? ' · no recording' : '')}</small></span>${acts}</div>`;
}

/** Delete a recording from "Your last streams" (DELETE /api/vods/:id, the same call as the dashboard's). */
async function bcDeleteRecording(btn) {
    const id = btn && btn.dataset.vod;
    if (!id) return;
    // The sheet (feature vodDelete, 12-12) offers what came from it as well; without it, the old question.
    let choice = null;
    try { await ov.load('vodDelete'); choice = await window.VodDelete.ask(id, { title: btn.dataset.title || '' }); }
    catch { choice = confirm(`Delete the recording of "${btn.dataset.title || 'this stream'}"? It is removed from your channel and OpenVibe.Video for good.`) ? { with: [] } : null; }
    if (!choice) return;
    btn.disabled = true;
    try {
        const r = await api(`/vods/${encodeURIComponent(id)}`, { method: 'DELETE', body: { with: choice.with } });
        const item = btn.closest('.bc-last-item');
        if (item) item.remove();
        toast(window.VodDelete ? window.VodDelete.said(r).replace(/^Video/, 'Recording') : 'Recording deleted', 'success');
        if (window.VodDelete && window.VodDelete.after) window.VodDelete.after(r, { noun: 'Recording' });   // a stored copy still going (plan 16)
    } catch (e) { btn.disabled = false; toast(e.message || 'Could not delete the recording', 'error'); }
}
window.bcDeleteRecording = bcDeleteRecording;
/** After a stream ends, list it again once the server has ended it, then once its recording is saved. */
function _bcRefreshEndedSoon() {
    for (const ms of [8000, 45000]) setTimeout(() => { try { if (document.querySelector('#page-broadcast.active')) loadExistingStreams(); } catch { /* left the page */ } }, ms);
}

/** Switch the top-level Go Live tab ('active' | 'mine'). */
function switchBroadcastTopTab(tab) {
    window._bcTopTab = tab;
    document.querySelectorAll('.bc-top-tab').forEach(b => b.classList.toggle('active', b.dataset.bctab === tab));
    document.querySelectorAll('.bc-top-tab-panel').forEach(p => p.classList.toggle('active', p.dataset.bctabpanel === tab));
}

/**
 * Show/hide the "Active Streams" tab based on whether any stream is live.
 * With no live streams the tab bar hides and only "My Streams" shows; the page
 * defaults to "My Streams" so slot config is front-and-center.
 */
function _updateBroadcastTopTabs(activeCount, liveStreams = []) {
    const count = Number(activeCount) || 0;
    const hasActive = count > 0;
    const bar = document.getElementById('bc-top-tabs');
    const activeBtn = document.querySelector('.bc-top-tab[data-bctab="active"]');
    const badge = document.getElementById('bc-active-count');
    if (bar) bar.style.display = hasActive ? 'flex' : 'none';
    if (activeBtn) activeBtn.style.display = hasActive ? '' : 'none';
    if (badge) {
        badge.textContent = count;
        badge.style.display = hasActive ? '' : 'none';
    }
    if (!hasActive) {
        switchBroadcastTopTab('mine');       // no active streams → always My Streams
        try { localStorage.removeItem('openvibe-device-active-stream'); } catch { /* */ }
    } else if (!window._bcTopTab) {
        // If THIS device started one of the currently-live streams, open Active
        // Streams so they can resume it (e.g. after a refresh/reboot). Otherwise My Streams.
        let deviceStarted = false;
        try {
            const tok = JSON.parse(localStorage.getItem('openvibe-device-active-stream') || 'null');
            const liveIds = new Set((liveStreams || []).map(s => s.id));
            deviceStarted = !!(tok && liveIds.has(tok.stream_id));
            if (tok && !deviceStarted) localStorage.removeItem('openvibe-device-active-stream'); // stale token
        } catch { /* */ }
        switchBroadcastTopTab(deviceStarted ? 'active' : 'mine');
    }
}

function renderStreamItem(s) {
    if (s.is_live) return _renderLiveStreamCard(s);
    const badge = s.is_live ? '<span class="badge badge-live">LIVE</span>' : '<span class="badge badge-offline">Ended</span>';
    const time = s.started_at ? new Date(String(s.started_at).includes('T') ? s.started_at : s.started_at.replace(' ', 'T') + 'Z').toLocaleString() : '';
    const duration = s.duration_seconds ? formatDuration(s.duration_seconds) : '';
    const hasBrowserState = broadcastState.streams.has(s.id);
    const resumeLabel = hasBrowserState ? 'Continue' : 'Resume';
    return `<div class="bc-stream-item ${s.is_live ? 'bc-stream-live' : ''}">
        <div class="bc-stream-info">
            <strong>${esc(s.title || 'Untitled')}</strong>
            <span class="muted">${(s.protocol || 'webrtc').toUpperCase()} · ${time}${duration ? ' · ' + duration : ''}${s.viewer_count ? ' · ' + s.viewer_count + ' viewer' + (s.viewer_count === 1 ? '' : 's') : ''}</span>
        </div>
        <div class="bc-stream-actions">
            ${s.is_live ? `<button class="btn btn-small btn-primary" onclick="resumeStream(${s.id})"><i class="fa-solid fa-play"></i> ${resumeLabel}</button> <button class="btn btn-small btn-danger" onclick="endExistingStream(${s.id})"><i class="fa-solid fa-stop"></i> End</button>` : ''}
            ${badge}
        </div>
    </div>`;
}

/**
 * A stream that is live right now: how long and how many are watching, and what to do with it — resume it here (this
 * page lost it: a reload, another device), end it, or open the channel.
 */
function _renderLiveStreamCard(s) {
    const started = s.started_at ? Date.parse(String(s.started_at).replace(' ', 'T') + 'Z') : NaN;
    const mins = Number.isFinite(started) ? Math.max(0, Math.round((Date.now() - started) / 60000)) : null;
    const forTime = mins == null ? '' : mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${mins % 60} min`;
    const here = broadcastState.streams.has(s.id);
    const user = typeof currentUser !== 'undefined' && currentUser ? currentUser.username : '';
    const via = { webrtc: 'from a browser', whip: 'from an app (WHIP)', rtmp: 'from OBS or an app (RTMP)', jsmpeg: 'from a command line' }[s.protocol] || '';
    return `<div class="bc-live-card">
        <div class="bc-live-card-top"><span class="bc-live-card-pill"><span class="bc-live-card-dot" aria-hidden="true"></span>Live${forTime ? ` · ${forTime}` : ''}</span>
            <span class="bc-live-card-watch"><i class="fa-solid fa-user-group" aria-hidden="true"></i> ${Number(s.total_viewer_count ?? s.viewer_count) || 0} watching${Number(s.ai_viewer_count) > 0 ? ` · ${Number(s.ai_viewer_count)} AI` : ''}</span></div>
        <h3 class="bc-live-card-title">${esc(s.title || 'Untitled')}</h3>
        <p class="bc-live-card-sub">${via ? `Streaming ${esc(via)}` : 'Streaming'}${here ? ' · on this page' : ''}</p>
        <div class="bc-live-card-acts">
            <button type="button" class="bc-live-card-main" onclick="resumeStream(${s.id})"><i class="fa-solid fa-play" aria-hidden="true"></i> ${here ? 'Back to the stream' : 'Resume here'}</button>
            ${user ? `<a class="bc-act" href="/@${encodeURIComponent(user)}" target="_blank" rel="noopener" aria-label="Watch your channel" title="Watch"><i class="fa-solid fa-eye" aria-hidden="true"></i><span class="bc-act-label">Watch</span></a>` : ''}
            <button type="button" class="bc-act bc-act--end" onclick="endExistingStream(${s.id})" aria-label="End ${esc(s.title || 'this stream')}" title="End"><i class="fa-solid fa-stop" aria-hidden="true"></i><span class="bc-act-label">End</span></button>
        </div>
    </div>`;
}

async function resumeStream(streamId) {
    try {
        const data = await api(`/streams/${streamId}`);
        const stream = data.stream;
        if (!stream || !stream.is_live) { toast('Stream is no longer live', 'error'); return loadExistingStreams(); }

        // Build tabs and activate this stream
        await buildBroadcastTabs(stream.id);
        await resumeStreamView(stream);
    } catch (e) { toast(e.message || 'Failed to resume stream', 'error'); }
}

async function endExistingStream(streamId) {
    try {
        const ss = getStreamState(streamId);
        let bgCtx = null;
        if (ss) {
            bgCtx = _detachVodForBackground(streamId);
            cleanupStream(streamId);
        }
        _backgroundStreamEnd(streamId, bgCtx);
        toast('Stream ended', 'info');

        // Stay on stream manager — just refresh tabs and stream list
        const data = await api('/streams/mine');
        const remaining = (data.streams || []).filter(s => s.is_live && s.id !== streamId);
        if (remaining.length > 0) {
            await buildBroadcastTabs(null, streamId);
        } else {
            hideBroadcastTabs();
            clearGlobalDisplayTimers();
            if (!isStreaming()) setNavLiveIndicator(false);
        }
        loadExistingStreams(streamId);
    } catch (e) {
        toast(e.message || 'Failed to end stream', 'error');
        loadExistingStreams(streamId);
    }
}

/* ── Method Selection ────────────────────────────────────────── */
const _methodExplainers = {
    browser: '<strong>Browser</strong> lets you stream directly from this browser tab using your camera, microphone, or screen — no extra software needed. Just click Create Stream and you\'re live.',
    whip: '<strong>WHIP</strong> sends video from OBS Studio (or any WHIP-compatible encoder) to our server via WebRTC. After creating the stream, you\'ll get a <strong>WHIP URL</strong> and <strong>Bearer Token</strong> to paste into OBS.',
    rtmp: '<strong>RTMP</strong> sends video from a dedicated streaming app (OBS Studio, Streamlabs, IRL Pro, etc.) to our server. After creating the stream, you\'ll get a <strong>Server URL</strong> and <strong>Stream Key</strong> to paste into your app. This gives you the best video quality and most customization.',
    cli: '<strong>CLI / FFmpeg</strong> uses a single FFmpeg command in your terminal to send video. It\'s the most lightweight method — ideal for Raspberry Pi, security cameras, headless Linux servers, and 24/7 unattended streams. After creating the stream, you\'ll get a ready-to-paste terminal command.',
    // Legacy aliases
    webrtc: '<strong>WebRTC</strong> lets you stream directly from this browser tab using your camera, microphone, or screen — no extra software needed.',
    jsmpeg: '<strong>JSMPEG</strong> uses a single FFmpeg command in your terminal to send video.',
};
function selectStreamMethod(method) {
    broadcastState.selectedMethod = method;
    document.querySelectorAll('.bc-method-card').forEach(el => el.classList.toggle('selected', el.dataset.method === method));
    const sub = document.getElementById('bc-webrtc-sub');
    if (sub) sub.style.display = (method === 'browser' || method === 'webrtc') ? 'block' : 'none';
    // Update method explainer text
    const explainer = document.getElementById('bc-method-explainer-text');
    if (explainer && _methodExplainers[method]) explainer.innerHTML = _methodExplainers[method];
    // Update step 3 header based on method
    _syncStep3Header(method);
    _syncBrowserSourceUI();
}
/** Update the step 3 header text/visibility based on the selected method */
function _syncStep3Header(method) {
    const hdr = document.getElementById('bc-step3-header');
    if (!hdr) return;
    const textEl = hdr.querySelector('.bc-step-text span');
    if (!textEl) return;
    if (method === 'browser' || method === 'webrtc') {
        hdr.style.display = '';
        textEl.textContent = 'Set up your camera, mic, or screen share';
    } else if (method === 'whip') {
        hdr.style.display = 'none';
    } else if (method === 'rtmp') {
        hdr.style.display = 'none';
    } else if (method === 'cli' || method === 'jsmpeg') {
        hdr.style.display = 'none';
    }
}
function selectWebRTCSub(sub) {
    broadcastState.selectedWebRTCSub = sub;
    document.querySelectorAll('[data-sub]').forEach(el => el.classList.toggle('selected', el.dataset.sub === sub));
    _syncBrowserSourceUI();
}
function selectBrowserSource(src) {
    broadcastState.selectedBrowserSource = src;
    document.querySelectorAll('[data-bsrc]').forEach(el => el.classList.toggle('selected', el.dataset.bsrc === src));
    _syncBrowserSourceUI();
}
/** Select screen capture source type from the visual picker buttons */
function selectScreenCaptureSource(source) {
    updateBroadcastSetting('screenCaptureSource', source);
    // Update visual picker buttons
    document.querySelectorAll('#bc-source-picker .bc-source-btn').forEach(btn => {
        btn.classList.toggle('selected', btn.dataset.source === source);
    });
    // Also sync the settings panel dropdown + create-form dropdown
    const settingsEl = document.getElementById('bc-screenCaptureSource');
    if (settingsEl) settingsEl.value = source;
    const createEl = document.getElementById('bc-screenCaptureSource-create');
    if (createEl) createEl.value = source;
}
/** Sync screen share capture option dropdowns in the create form to match settings */
function _syncScreenShareCreateOptions() {
    const s = broadcastState.settings;
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    const setCheck = (id, v) => { const el = document.getElementById(id); if (el) el.checked = v; };
    // Sync picker buttons
    document.querySelectorAll('#bc-source-picker .bc-source-btn').forEach(btn => {
        btn.classList.toggle('selected', btn.dataset.source === (s.screenCaptureSource || 'auto'));
    });
    setVal('bc-screenSystemAudio-create', s.screenSystemAudio || 'include');
    setVal('bc-screenSelfBrowser-create', s.screenSelfBrowser || 'exclude');
    setVal('bc-screenSurfaceSwitching-create', s.screenSurfaceSwitching || 'include');
    setCheck('bc-screenPreferCurrentTab-create', s.screenPreferCurrentTab || false);
}
/** Show/hide the correct device pickers based on current method/sub/source selection */
function _syncBrowserSourceUI() {
    const isBrowser = broadcastState.selectedMethod === 'webrtc' && broadcastState.selectedWebRTCSub === 'browser';
    const srcChoice = document.getElementById('bc-browser-source-choice');
    const camDevices = document.getElementById('bc-create-devices');
    const screenSetup = document.getElementById('bc-screen-share-setup');
    if (srcChoice) srcChoice.style.display = isBrowser ? 'block' : 'none';
    if (camDevices) camDevices.style.display = (isBrowser && broadcastState.selectedBrowserSource === 'camera') ? 'block' : 'none';
    if (screenSetup) {
        screenSetup.style.display = (isBrowser && broadcastState.selectedBrowserSource === 'screen') ? 'block' : 'none';
        if (isBrowser && broadcastState.selectedBrowserSource === 'screen') _syncScreenShareCreateOptions();
    }
}

/* ── Create New Stream ───────────────────────────────────────── */
/**
 * Go live. `accept` is what the streamer already chose when the camera gave nothing: 'sound-only' or 'no-picture'.
 * A browser stream opens its camera or screen first and makes the stream only once there is a picture to send.
 */
async function createNewStream(accept = null) {
    const title = document.getElementById('bc-title')?.value.trim();
    const description = document.getElementById('bc-description')?.value.trim() || '';
    const method = broadcastState.selectedMethod;
    if (!title) return toast('Stream title is required', 'error');
    // The slot this press is for, read once before anything is waited for (plan 71): a slot chosen while the camera
    // opens does not move the stream, nor the private test's Mic and Camera choices for this one (bcStudio.pick).
    const originSlot = document.getElementById('bc-managed-stream')?.value || null;
    const choice = window.bcStudio && typeof bcStudio.pick === 'function' ? bcStudio.pick(originSlot) : null;

    const isBrowserStream = method === 'webrtc' && broadcastState.selectedWebRTCSub === 'browser';
    const isScreenMode = isBrowserStream && broadcastState.selectedBrowserSource === 'screen';

    // Auto-request camera/mic permissions if user hasn't clicked "Allow Camera & Mic" yet (camera mode only)
    if (isBrowserStream && !isScreenMode) {
        const permReq = document.getElementById('bc-perm-request');
        if (permReq && permReq.style.display !== 'none') {
            await requestMediaPermissions();
            _goLiveMark('perm');
            // If permissions failed, bc-perm-request will still be visible — abort
            if (permReq.style.display !== 'none') {
                return; // requestMediaPermissions() already showed the error toast
            }
        }
    }

    // Persist last-used values so they pre-fill next time
    localStorage.setItem('bc-last-title', title);
    localStorage.setItem('bc-last-description', description);

    // Restore existing-streams panel visibility for next time
    const existingEl = document.getElementById('bc-existing-streams');
    if (existingEl) existingEl.style.display = '';

    // Read device selection from create form (camera mode) and sync to broadcastState
    const createCamera = document.getElementById('bc-create-camera')?.value || 'default';
    const createAudio = document.getElementById('bc-create-audio')?.value || 'default';
    _syncCameraSelectionUI(createCamera);
    _syncAudioSelectionUI(createAudio);

    // Read screen share device selections.
    //
    // These four IDs never existed. The screen-share panel is rendered by
    // broadcast-workspace.js as bc-ws-screen-mic / -mic-select / -cam / -cam-select, and the
    // old bc-screen-* names were left behind here when that panel was rewritten. Every lookup
    // therefore returned null, and the `?? true` / `|| 'default'` defaults quietly papered
    // over it:
    //   - the chosen microphone was discarded and capture always fell back to the system
    //     default device, which is why viewers heard nothing whenever the OS default was not
    //     the mic the streamer picked, and why the UI kept reporting "Default";
    //   - screenCamEnabled defaulted to FALSE, so the camera overlay never ran at all.
    // The workspace's own sync helpers wrote into the same dead ids (_wsPopulateInlineDevices
    // ('bc-screen-audio', ...)), so nothing surfaced the breakage.
    //
    // Read the real controls, keeping the legacy ids as a fallback so any other host page
    // that still renders them keeps working.
    const _el = (...ids) => ids.map(id => document.getElementById(id)).find(Boolean) || null;
    const micToggleEl = _el('bc-ws-screen-mic', 'bc-screen-mic-enabled');
    const camToggleEl = _el('bc-ws-screen-cam', 'bc-screen-cam-enabled');
    const screenMicEnabled = micToggleEl ? !!micToggleEl.checked : true;
    const screenCamEnabled = camToggleEl ? !!camToggleEl.checked : false;
    const screenAudio = _el('bc-ws-screen-mic-select', 'bc-screen-audio')?.value || 'default';
    const screenCamera = _el('bc-ws-screen-cam-select', 'bc-screen-camera')?.value || 'default';
    console.log('[Broadcast] Screen-share devices — mic:', screenMicEnabled ? screenAudio : 'off',
                '| camera:', screenCamEnabled ? screenCamera : 'off');

    // A browser stream: the picture comes first. The camera or the screen is opened and checked before anything
    // is made on the server, so nobody is told a stream is live, and no viewer waits for a broadcaster, until there is
    // something to send. A camera that gives nothing says so here, with what can be pressed.
    let pending = null;
    let carried = false;   // the private test's Mic and Camera choices (choice) were taken by this stream (bcStudio.keep)
    if (isBrowserStream) {
        const soundOnly = accept === 'sound-only';
        broadcastState.settings.screenShare = isScreenMode;
        saveBroadcastSettings();
        pending = createStreamState(null);
        pending._cameraOverlayEnabled = isScreenMode && screenCamEnabled;
        pending._soundOnly = soundOnly;   // stays with the stream when its media is opened again (a recovery)
        const captureOpts = isScreenMode
            ? { audioId: screenMicEnabled ? screenAudio : null, cameraId: screenCamEnabled ? screenCamera : null, skipMic: !screenMicEnabled, deferOverlay: true }
            : { cameraId: createCamera, audioId: createAudio, soundOnly };
        try {
            await captureMediaInto(pending, captureOpts);
            _goLiveMark('capture');
        } catch (e) {
            _releaseCapture(pending);
            _goLiveMediaProblem({ error: e, mode: _goLiveCaptureMode(accept) });
            return;
        }
        const mode = _goLiveCaptureMode(accept);   // what was really opened (a phone asked for a screen gets its camera)
        const verdict = await _bcMediaVerdict(pending);
        if (!_bcVerdictAccepted(verdict, accept)) {
            const audio = pending.localStream && pending.localStream.getAudioTracks()[0];
            const sound = !!audio && audio.readyState === 'live';
            _releaseCapture(pending);
            _goLiveMediaProblem({ verdict, mode, sound });
            return;
        }
        // Camera and microphone were both asked for and the microphone is not there: the picture goes out, and says so.
        const mic = pending.localStream && pending.localStream.getAudioTracks()[0];
        if (mode === 'camera' && !(mic && mic.readyState === 'live')) toast('Your microphone did not start, so the stream goes out without sound', 'warning');
        // The private test's Mic and Camera choices hold from the first frame sent, before the stream exists (plan 71: a
        // mic turned off in the test stays off when it goes live). Only in the slot the test was made in, and only on
        // this stream: they become its own switches (pending._micOff/_camOff), not those of another live stream.
        if (choice && typeof bcStudio.keep === 'function') carried = !!bcStudio.keep(pending, choice);
        if (typeof _glShowFix === 'function') _glShowFix(null, { box: 'gl-golive-fix' });   // the picture is there: an old warning goes
    }

    let _diagStreamId = null; // captured in catch for diagnostic logging
    try {
        const managedStreamId = originSlot ? parseInt(originSlot) : null;
        const data = await api('/streams', {
            method: 'POST',
            body: {
                title,
                description,
                place_name: document.getElementById('bc-place-name')?.value || null,
                place_url: document.getElementById('bc-place-url')?.value || null,
                protocol: method,
                is_nsfw: document.getElementById('bc-nsfw')?.checked || false,
                managed_stream_id: managedStreamId,
            }
        });
        _goLiveMark('create');
        const streamData = data.stream || data;
        if (streamData?.place_url) {
            try {
                const next = new URL(window.location.href);
                next.searchParams.delete('place'); next.searchParams.delete('place_url'); next.searchParams.delete('title');
                history.replaceState(history.state, '', next.pathname + next.search + next.hash);
            } catch { /* the stream is already created */ }
        }
        _diagStreamId = streamData?.id;

        // Per-stream state: the camera or screen opened above is already in it
        const ss = pending || createStreamState(streamData);
        ss.streamData = streamData;
        ss.startedAt = new Date().toISOString();
        broadcastState.streams.set(streamData.id, ss);
        broadcastState.activeStreamId = streamData.id;
        // Remember that THIS device started this session, so after a refresh/reboot
        // the broadcast page can open the Active Streams tab to resume it.
        try {
            localStorage.setItem('openvibe-device-active-stream', JSON.stringify({
                stream_id: streamData.id, managed_stream_id: streamData.managed_stream_id || null, ts: Date.now(),
            }));
        } catch { /* */ }
        setNavLiveIndicator(true);
        updateWorkspaceLiveStatus();

        // Init call controls (disabled by default, streamer enables after going live)
        _broadcastCallMode = null;

        // Build/refresh tabs with new stream active
        await buildBroadcastTabs(streamData.id);
        _goLiveMark('tabs');

        if (isBrowserStream) {
            showBrowserBroadcast(); _bcOptional(populateDeviceLists, populateTTSVoices, syncSettingsUI);
            _syncScreenShareUI();
            ensureBroadcastChat(streamData.id);

            // The camera bubble on a screen share: now that the stream's row exists, so it can be a stream of its own.
            if (isScreenMode && ss._cameraOverlayEnabled) await captureScreenCameraOverlay(ss, { cameraId: screenCamEnabled ? screenCamera : null });
            wireMediaCapture(streamData.id);
            // The live view showed before the camera started, which hid the camera buttons.
            syncBroadcastLiveButtonVisibility();

            _bcPressedFor.add(streamData.id);
            connectSignaling(streamData.id);
            maybeStartRsRestream(streamData.id);
            startHeartbeat(streamData.id); startVodRecording(streamData.id);
            startGlobalDisplayTimers();
            acquireWakeLock();
            showBroadcastCallControls(); updateBroadcastCallUI();
            updateRsRestreamSlotUI();
            startRestreamStatusPolling();
            // Show/hide screen share live controls
            _syncScreenShareLiveControls(ss);
            // How going live went on this device (12-13, the owner: "improve our logs and device info … so it's really good
            // across all operating systems and devices"): every go-live says it, not only a failed one.
            try {
                fetch('/api/streams/diag-log', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
                    body: JSON.stringify({ kind: 'ok', stream_id: streamData.id, method, sub: broadcastState?.selectedWebRTCSub, browser_source: broadcastState?.selectedBrowserSource,
                        ua: navigator.userAgent, handed_over: !!getStreamState(streamData.id)?._cameraHandedOver, ..._goLiveDiag(getStreamState(streamData.id)) }) }).catch(() => {});
            } catch { /* a report never stops going live */ }
            // You're live: a card hands over the link to share (broadcast-studio.js celebrate); the plain toast without it.
            if (!(window.bcStudio && typeof bcStudio.celebrate === 'function' && bcStudio.celebrate(streamData.id))) toast('You are now LIVE!', 'success');
        } else if (method === 'webrtc' && broadcastState.selectedWebRTCSub === 'obs') {
            showWHIPInstructions(streamData); startHeartbeat(streamData.id);
            ensureBroadcastChat(streamData.id);
            showBroadcastCallControls(); updateBroadcastCallUI();
            startRestreamStatusPolling();
            toast('Stream created — configure OBS with the details below', 'success');
        } else if (method === 'rtmp') {
            showRTMPInstructions(streamData); startHeartbeat(streamData.id);
            ensureBroadcastChat(streamData.id);
            showBroadcastCallControls(); updateBroadcastCallUI();
            startRestreamStatusPolling();
            toast('Stream created — configure your streaming software', 'success');
        } else if (method === 'jsmpeg') {
            showJSMPEGInstructions(streamData); startHeartbeat(streamData.id);
            ensureBroadcastChat(streamData.id);
            showBroadcastCallControls(); updateBroadcastCallUI();
            startRestreamStatusPolling();
            toast('Stream created — start FFmpeg with the command below', 'success');
        }
        // Started in full: the test's choices are this stream's own now. Until here a refusal, or a failure after the
        // row was made (rolled back below), keeps them for Try again.
        if (carried && typeof bcStudio.retire === 'function') bcStudio.retire(choice);
    } catch (e) {
        toast(_goLiveErrorWords(e), 'error');
        // Diagnostic: log the error to server so we can see it in logs
        fetch('/api/streams/diag-log', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: JSON.stringify({
                stream_id: _diagStreamId,
                error_name: e?.name,
                error_message: e?.message,
                causes: Array.isArray(e?.causes) ? e.causes.slice(0, 6) : undefined,
                method: broadcastState?.selectedMethod,
                sub: broadcastState?.selectedWebRTCSub,
                browser_source: broadcastState?.selectedBrowserSource,
                ua: navigator.userAgent,
                ..._goLiveDiag(),
            }),
        }).catch(() => {});
        // The camera or screen opened above: the row was not made, or cleanupStream has just stopped it
        if (pending) _releaseCapture(pending);
        // Clean up the orphaned stream state and server record if stream was created
        if (_diagStreamId) {
            cleanupStream(_diagStreamId);
            api(`/streams/${_diagStreamId}`, { method: 'DELETE' }).catch(() => {});
        }
    }
}

/** Panel setup that a stream does not need (device lists, voices, the settings form): each runs on its own, and a browser
 *  that lacks something it uses loses that one panel, never the stream (12-11). */
function _bcOptional(...steps) {
    for (const step of steps) { try { step(); } catch (e) { console.warn('[Broadcast] optional setup failed:', step.name, e && e.message); } }
}

/** What a failed go-live says to the person (12-11: "speechSynthesis is not defined" was shown seven times): the camera's
 *  own refusals in plain words, anything of ours as ours. */
/**
 * What a go-live report says about this device (12-13): how long since Go live was pressed, whether the page was shown, the
 * connection the browser reports, the browser's own device hints, and the camera as it opened. Nothing that names a person
 * or a place; the server adds the country Cloudflare saw.
 */
/**
 * How long each step of going live took, in ms since Go live (12-13: two go-lives on Android over mobile data took 12 s
 * to report and nothing said which step): perm (camera permission), create (the stream on the server), tabs, capture.
 */
function _goLiveMark(name) {
    try {
        if (!window._goLiveStartedAt) return;
        (window._goLiveMarks = window._goLiveMarks || {})[name] = Math.round(performance.now() - window._goLiveStartedAt);
    } catch { /* a mark never stops going live */ }
}
/**
 * The steps after the camera, each marked once per go-live (12-14, the owner: "make it start stream faster"): signal (the
 * studio's socket open), sfu (the media library loaded and the server's capabilities in), transport (the connection to
 * the server up), produce (the camera's picture going out). When the last two are in, one "ready" line goes to the
 * server's log with every step: the time until the server has the picture, not only until the camera opened.
 */
let _goLiveReadyFor = null;
function _goLiveMarkOnce(name, streamId) {
    try {
        const m = window._goLiveMarks;
        if (!window._goLiveStartedAt || !m || m[name] != null) return;
        if (streamId != null && broadcastState.activeStreamId != null && streamId !== broadcastState.activeStreamId) return;
        _goLiveMark(name);
        if (m.transport == null || m.produce == null || _goLiveReadyFor === m) return;
        _goLiveReadyFor = m;
        const ss = getStreamState(streamId != null ? streamId : broadcastState.activeStreamId);
        if (!ss || !ss.streamData) return;
        fetch('/api/streams/diag-log', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: JSON.stringify({ kind: 'ready', stream_id: ss.streamData.id, method: 'webrtc', sub: broadcastState?.selectedWebRTCSub, browser_source: broadcastState?.selectedBrowserSource,
                ua: navigator.userAgent, handed_over: !!ss._cameraHandedOver, ..._goLiveDiag(ss) }) }).catch(() => {});
    } catch { /* a mark never stops going live */ }
}

function _goLiveDiag(ss) {
    const out = {};
    try {
        if (window._goLiveStartedAt) out.ms_since_go_live = Math.round(performance.now() - window._goLiveStartedAt);
        if (window._goLiveMarks) out.steps = { ...window._goLiveMarks };
        out.visible = document.visibilityState;
        const c = navigator.connection;
        if (c) out.net = { type: c.effectiveType || null, rtt: Number.isFinite(c.rtt) ? c.rtt : null, down: Number.isFinite(c.downlink) ? c.downlink : null, save: !!c.saveData };
        const u = navigator.userAgentData;
        if (u) out.device = { mobile: !!u.mobile, platform: u.platform || null, brands: (u.brands || []).map((b) => `${b.brand} ${b.version}`).slice(0, 4) };
        out.cores = navigator.hardwareConcurrency || null;
        out.memory = navigator.deviceMemory || null;
        const v = ss && ss.localStream && ss.localStream.getVideoTracks()[0];
        if (v && typeof v.getSettings === 'function') {
            const st = v.getSettings();
            out.camera = { w: st.width || null, h: st.height || null, fps: st.frameRate ? Math.round(st.frameRate) : null, facing: st.facingMode || null };
        }
    } catch { /* a report never stops anything */ }
    return out;
}

function _goLiveErrorWords(e) {
    const name = e && e.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'Your browser blocked the camera or microphone. Allow them for openvibe.live in the site settings, then try again.';
    if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera or microphone was found. Plug one in or pick another in the settings, then try again.';
    if (name === 'NotReadableError' || name === 'AbortError') return 'Another app is using your camera or microphone. Close it, then try again.';
    // 12-11: an app's built-in browser (Instagram, TikTok …) or an old WebView has no camera API at all.
    if (name === 'NotSupportedError' || !(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function')) {
        const app = window.OVCompat && window.OVCompat.inApp ? window.OVCompat.inApp() : '';
        return app ? `${app === 'an app' ? 'This app' : app}'s built-in browser can't use your camera or microphone. Open openvibe.live in Chrome or Safari to go live.`
            : "This browser can't use a camera or microphone. Open openvibe.live in a current Chrome, Firefox, Edge or Safari to go live.";
    }
    if (name === 'ReferenceError' || name === 'TypeError' || name === 'SyntaxError' || !e || !e.message) return 'Going live stopped because of a problem on our page in this browser. We have been told about it. Try again, or use Chrome or Firefox.';
    return e.message;
}

/* ── Show Method-Specific Panels ─────────────────────────────── */
function showBrowserBroadcast() {
    document.getElementById('bc-stream-manager').style.display = 'none';
    document.getElementById('bc-browser-broadcast').style.display = '';
    document.getElementById('bc-rtmp-instructions').style.display = 'none';
    document.getElementById('bc-jsmpeg-instructions').style.display = 'none';
    document.getElementById('bc-webrtc-obs-instructions').style.display = 'none';
    document.getElementById('bc-chat-sidebar').style.display = '';
    const lb = document.getElementById('bc-live-badge'); if (lb) lb.style.display = '';
    const ib = document.getElementById('bc-info-bar'); if (ib) ib.style.display = '';
    _startViewerPlacesPoll();
    syncBroadcastLiveButtonVisibility();
    _bcSessionChanged();
}

let _rtmpStatusPollTimer = null;

/* ── Controls Status + Live Profile Switcher ────────────────── */
async function showRTMPInstructions(stream) {
    document.getElementById('bc-stream-manager').style.display = 'none';
    document.getElementById('bc-browser-broadcast').style.display = 'none';
    document.getElementById('bc-rtmp-instructions').style.display = '';
    document.getElementById('bc-jsmpeg-instructions').style.display = 'none';
    document.getElementById('bc-webrtc-obs-instructions').style.display = 'none';
    document.getElementById('bc-chat-sidebar').style.display = '';
    const ib = document.getElementById('bc-info-bar'); if (ib) ib.style.display = '';
    _startViewerPlacesPoll();
    syncBroadcastLiveButtonVisibility();
    try {
        const data = await api(`/streams/${stream.id}/endpoint`);
        const ep = data.endpoint || {};
        const rtmpUrl = ep.rtmpUrl || `rtmp://${location.hostname}:1935/live`;
        // An OpenRestream-ingested slot never returns its key here, only a hint (Regenerate shows a new key once).
        const streamKey = ep.streamKey || data.stream_key || ep.streamKeyHint || 'N/A';
        document.getElementById('bc-rtmp-url').textContent = rtmpUrl;
        document.getElementById('bc-rtmp-key').textContent = streamKey;
        // Mirror into IRL Pro guide fields
        const irlUrl = document.getElementById('bc-irlpro-url');
        const irlKey = document.getElementById('bc-irlpro-key');
        const irlCombined = document.getElementById('bc-irlpro-combined');
        if (irlUrl) irlUrl.textContent = rtmpUrl;
        if (irlKey) irlKey.textContent = streamKey;
        if (irlCombined) irlCombined.textContent = `${rtmpUrl}/${streamKey}`;
        // Populate FFmpeg CLI commands
        const fullUrl = `${rtmpUrl}/${streamKey}`;
        const camEl = document.getElementById('bc-rtmp-ffmpeg-cam');
        if (camEl) camEl.textContent = `ffmpeg -f v4l2 -i /dev/video0 -f alsa -i default -c:v libx264 -preset veryfast -tune zerolatency -b:v 2500k -maxrate 2500k -bufsize 5000k -g 60 -c:a aac -b:a 128k -ar 44100 -f flv ${fullUrl}`;
        const screenEl = document.getElementById('bc-rtmp-ffmpeg-screen');
        if (screenEl) screenEl.textContent = `ffmpeg -f x11grab -s 1920x1080 -r 30 -i :0.0 -f pulse -i default -c:v libx264 -preset veryfast -tune zerolatency -b:v 3000k -g 60 -c:a aac -b:a 128k -ar 44100 -f flv ${fullUrl}`;
        const printerEl = document.getElementById('bc-rtmp-ffmpeg-printer');
        if (printerEl) printerEl.textContent = `ffmpeg -f v4l2 -framerate 10 -video_size 1280x720 -i /dev/video0 -c:v libx264 -preset ultrafast -b:v 500k -maxrate 600k -bufsize 1200k -g 100 -an -f flv ${fullUrl}`;
    } catch {
        document.getElementById('bc-rtmp-url').textContent = `rtmp://${location.hostname}:1935/live`;
        document.getElementById('bc-rtmp-key').textContent = 'Error loading key';
    }
    // Start polling RTMP feed status
    startRtmpStatusPoll(stream.id);
}

// Was the encoder's feed received at the last poll, and has it been lost since? Losing it is a disconnect.
let _rtmpWasReceiving = false;
let _rtmpFeedLost = false;

function startRtmpStatusPoll(streamId) {
    stopRtmpStatusPoll();
    setRtmpStatusUI(false);
    const poll = async () => {
        try {
            const data = await api(`/streams/${streamId}/rtmp-status`);
            setRtmpStatusUI(data.receiving, data.connected_at);
        } catch { /* ignore */ }
    };
    poll();
    _rtmpStatusPollTimer = setInterval(poll, 3000);
}

function stopRtmpStatusPoll() {
    if (_rtmpStatusPollTimer) { clearInterval(_rtmpStatusPollTimer); _rtmpStatusPollTimer = null; }
    _rtmpWasReceiving = false;
    if (_rtmpFeedLost) { _rtmpFeedLost = false; dismissDisconnectAlert(); }
}

function setRtmpStatusUI(receiving, connectedAt) {
    // The encoder's feed stopping after it was received is a disconnect: the same banner and the same
    // opt-in sound as a browser broadcast. Only browser connection states raised it before, so the
    // encoder settings' "Disconnect Audio" toggle never sounded.
    if (!receiving && _rtmpWasReceiving) { _rtmpFeedLost = true; showDisconnectAlert('the encoder\'s RTMP feed stopped'); }
    else if (receiving && _rtmpFeedLost) { _rtmpFeedLost = false; dismissDisconnectAlert(); }
    _rtmpWasReceiving = !!receiving;
    const wrap = document.getElementById('bc-rtmp-status');
    if (!wrap) return;
    const spinner = document.getElementById('bc-rtmp-status-spinner');
    const ok = document.getElementById('bc-rtmp-status-ok');
    const label = document.getElementById('bc-rtmp-status-label');
    const detail = document.getElementById('bc-rtmp-status-detail');
    if (receiving) {
        wrap.className = 'bc-rtmp-status receiving';
        spinner.style.display = 'none';
        ok.style.display = '';
        label.textContent = 'Receiving RTMP feed';
        if (connectedAt) {
            const secs = Math.floor((Date.now() - new Date(connectedAt).getTime()) / 1000);
            const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
            const dur = h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
            detail.textContent = `Connected for ${dur}`;
        } else {
            detail.textContent = 'Your stream is live and connected';
        }
        // Start live thumbnail preview for RTMP
        const ss = getActiveStreamState();
        if (ss?.streamData?.id) startRtmpPreview(ss.streamData.id);
    } else {
        wrap.className = 'bc-rtmp-status waiting';
        spinner.style.display = '';
        ok.style.display = 'none';
        label.textContent = 'Waiting for stream...';
        detail.textContent = 'Start streaming in OBS or your app to connect';
        stopRtmpPreview();
    }
}

/* ── Stream Key Regeneration ─────────────────────────────────── */
async function regenerateStreamKey() {
    if (!confirm('Generate a new stream key? Your current key will stop working immediately. You will need to update it in OBS/Streamlabs/etc.')) return;
    try {
        let newKey;
        // Use the managed-stream endpoint if the active stream has a managed_stream_id
        const activeSS = getActiveStreamState();
        const managedId = activeSS?.streamData?.managed_stream_id;
        if (managedId) {
            const data = await api(`/streams/managed/${managedId}/regenerate-key`, { method: 'POST' });
            newKey = data.stream_key;
        } else {
            // Fallback: user-level key (legacy / unmanaged streams)
            const data = await api('/auth/stream-key/regenerate', { method: 'POST' });
            newKey = data.stream_key;
        }
        // Update all visible key displays
        const keyEl = document.getElementById('bc-rtmp-key');
        if (keyEl) keyEl.textContent = newKey;
        const irlKey = document.getElementById('bc-irlpro-key');
        if (irlKey) irlKey.textContent = newKey;
        const irlCombined = document.getElementById('bc-irlpro-combined');
        if (irlCombined) {
            const rtmpUrl = document.getElementById('bc-rtmp-url')?.textContent || '';
            irlCombined.textContent = `${rtmpUrl}/${newKey}`;
        }
        toast('Stream key regenerated — update your streaming software', 'success');
    } catch (e) {
        toast(e.message || 'Failed to regenerate stream key', 'error');
    }
}

/* ── Sync TTS/settings from external method panels (RTMP/JSMPEG/WHIP) ─ */
function syncExternalTTSSetting(key, value) {
    // Mirror the value into the main WebRTC TTS controls so all methods share the same state
    const mainEl = document.getElementById('bc-' + key);
    if (mainEl) {
        if (mainEl.type === 'range' || mainEl.tagName === 'SELECT') mainEl.value = value;
        else if (mainEl.type === 'checkbox') mainEl.checked = !!value;
    }
    // Trigger the same save logic as the WebRTC settings
    updateBroadcastSetting(key, value);
}

async function showJSMPEGInstructions(stream) {
    document.getElementById('bc-stream-manager').style.display = 'none';
    document.getElementById('bc-browser-broadcast').style.display = 'none';
    document.getElementById('bc-rtmp-instructions').style.display = 'none';
    document.getElementById('bc-jsmpeg-instructions').style.display = '';
    document.getElementById('bc-webrtc-obs-instructions').style.display = 'none';
    document.getElementById('bc-chat-sidebar').style.display = '';
    const ib = document.getElementById('bc-info-bar'); if (ib) ib.style.display = '';
    _startViewerPlacesPoll();
    syncBroadcastLiveButtonVisibility();
    try {
        const data = await api(`/streams/${stream.id}/endpoint`);
        const ep = data.endpoint || {};
        const host = location.hostname;
        // An OpenRestream-ingested slot: OpenRestream's JSMPEG server (video and audio share it) and only a key hint.
        const videoServer = ep.jsmpegUrl ? ep.jsmpegUrl.replace(/\/$/, '') : ep.videoServer || `http://${host}:${ep.videoPort || 9710}`;
        const audioServer = ep.jsmpegUrl ? videoServer : ep.audioServer || `http://${host}:${ep.audioPort || 9711}`;
        const key = data.stream_key || ep.streamKeyHint || 'N/A';
        const baseUrl = `${videoServer}/${key}/640/480/`;
        const audioUrl = `${audioServer}/${key}/`;
        const hdUrl = `${videoServer}/${key}/1280/720/`;

        // Video + Audio
        document.getElementById('bc-jsmpeg-cmd').textContent = ep.ffmpegCommand || `ffmpeg -f v4l2 -i /dev/video0 -f alsa -i default -f mpegts -codec:v mpeg1video -s 640x480 -b:v 350k -bf 0 -codec:a mp2 -b:a 128k -ar 44100 -ac 1 -muxdelay 0.001 ${baseUrl}`;
        // Video only
        const videoOnlyEl = document.getElementById('bc-jsmpeg-cmd-videoonly');
        if (videoOnlyEl) videoOnlyEl.textContent = ep.ffmpegVideoOnly || `ffmpeg -f v4l2 -i /dev/video0 -f mpegts -codec:v mpeg1video -s 640x480 -b:v 350k -bf 0 -muxdelay 0.001 ${baseUrl}`;
        // Screen capture
        const screenEl = document.getElementById('bc-jsmpeg-cmd-screen');
        if (screenEl) screenEl.textContent = ep.ffmpegScreen || `ffmpeg -f x11grab -s 1920x1080 -r 24 -i :0.0 -f pulse -i default -f mpegts -codec:v mpeg1video -s 640x480 -b:v 500k -bf 0 -codec:a mp2 -b:a 128k -ar 44100 -ac 1 -muxdelay 0.001 ${baseUrl}`;
        // OBS Virtual Camera
        const obsEl = document.getElementById('bc-jsmpeg-cmd-obs');
        if (obsEl) obsEl.textContent = ep.ffmpegOBS || `ffmpeg -f v4l2 -i /dev/video2 -f pulse -i default -f mpegts -codec:v mpeg1video -s 640x480 -b:v 500k -bf 0 -codec:a mp2 -b:a 128k -ar 44100 -ac 1 -muxdelay 0.001 ${baseUrl}`;
        // Audio only
        const audioEl = document.getElementById('bc-jsmpeg-cmd-audioonly');
        if (audioEl) audioEl.textContent = ep.ffmpegAudioOnly || `ffmpeg -f alsa -i default -f mpegts -codec:a mp2 -b:a 128k -ar 44100 -ac 1 ${audioUrl}`;
        // HD 720p
        const hdEl = document.getElementById('bc-jsmpeg-cmd-hd');
        if (hdEl) hdEl.textContent = ep.ffmpegHD || `ffmpeg -f v4l2 -video_size 1280x720 -framerate 30 -i /dev/video0 -f alsa -i default -f mpegts -codec:v mpeg1video -s 1280x720 -b:v 1200k -r 30 -bf 0 -codec:a mp2 -b:a 128k -ar 44100 -ac 2 -muxdelay 0.001 ${hdUrl}`;
        // 3D Printer / long-running (low bitrate, 10fps, no audio)
        const printerEl = document.getElementById('bc-jsmpeg-cmd-printer');
        if (printerEl) printerEl.textContent = `ffmpeg -f v4l2 -framerate 10 -video_size 640x480 -i /dev/video0 -f mpegts -codec:v mpeg1video -s 640x480 -b:v 250k -bf 0 -muxdelay 0.001 ${baseUrl}`;
        // IP camera (RTSP) → JSMPEG
        const ipcamEl = document.getElementById('bc-jsmpeg-cmd-ipcam');
        if (ipcamEl) ipcamEl.textContent = `ffmpeg -rtsp_transport tcp -i rtsp://CAMERA_IP:554/stream -f mpegts -codec:v mpeg1video -s 640x480 -b:v 350k -bf 0 -muxdelay 0.001 ${baseUrl}`;
    } catch { document.getElementById('bc-jsmpeg-cmd').textContent = 'Error loading command'; }
}

/* getStoredAuthToken was redefined here, and because broadcast.js loads after app.js this plain
   `||` chain was the one that actually ran everywhere. It has no expiry awareness and no
   write-back, so it would hand back a stale localStorage `token` even when a fresh valid
   `ov_token` was sitting right next to it — a good candidate for "randomly signed out until I
   clear storage". app.js's version parses the JWT expiry, discards expired candidates, picks the
   longest-lived and writes it back; it is now the only one. */

async function showWHIPInstructions(stream) {
    document.getElementById('bc-stream-manager').style.display = 'none';
    document.getElementById('bc-browser-broadcast').style.display = 'none';
    document.getElementById('bc-rtmp-instructions').style.display = 'none';
    document.getElementById('bc-jsmpeg-instructions').style.display = 'none';
    document.getElementById('bc-webrtc-obs-instructions').style.display = '';
    document.getElementById('bc-chat-sidebar').style.display = '';
    const ib = document.getElementById('bc-info-bar'); if (ib) ib.style.display = '';
    _startViewerPlacesPoll();
    syncBroadcastLiveButtonVisibility();
    const isLocalHost = /^(localhost|127\.|\[::1\])$/.test(location.hostname);
    let whipBaseUrl = null;
    let openreWhip = null;
    try {
        const data = await api(`/streams/${stream.id}/endpoint`);
        // An OpenRestream-ingested slot: OpenRestream's WHIP URL takes the key (only its hint is known here).
        if (data.endpoint?.whipUrl) openreWhip = `${data.endpoint.whipUrl.replace(/\/$/, '')}/${data.endpoint.streamKeyHint || 'N/A'}`;
        whipBaseUrl = data.endpoint?.whipUrlBase || null;
        if (data.endpoint?.whipUrlSource === 'request_host') {
            console.warn('[WHIP] Server did not provide a configured WHIP URL. Request-host fallback is being used; please configure WHIP_PUBLIC_URL or WEBRTC_PUBLIC_URL to avoid incorrect client endpoints.');
        }
    } catch (err) {
        console.warn('[WHIP] Failed to load canonical WHIP endpoint from server:', err.message);
    }
    if (!whipBaseUrl && !openreWhip) {
        whipBaseUrl = location.origin;
        if (!isLocalHost) {
            console.warn('[WHIP] Falling back to the current page origin for WHIP URL outside of localhost. This is only safe for local development. Configure WHIP_PUBLIC_URL or WEBRTC_PUBLIC_URL in the registry to fix this.');
        }
    }
    document.getElementById('bc-whip-url').textContent = openreWhip || `${whipBaseUrl}/whip/${stream.id}`;
    // Live's sign-in token is never offered as the Bearer for OpenRestream's WHIP.
    const token = (!openreWhip && getStoredAuthToken()) || 'N/A';
    const tokenEl = document.getElementById('bc-whip-token');
    if (tokenEl) {
        tokenEl.dataset.value = token;
        tokenEl.textContent = token === 'N/A' ? token : 'hidden';
    }
    const toggleBtn = document.getElementById('bc-whip-token-toggle');
    if (toggleBtn) {
        toggleBtn.textContent = token === 'N/A' ? 'Show' : 'Show';
        toggleBtn.dataset.showing = 'false';
    }
}

function toggleWhipToken() {
    const tokenEl = document.getElementById('bc-whip-token');
    const toggleBtn = document.getElementById('bc-whip-token-toggle');
    if (!tokenEl || !toggleBtn) return;
    const actualToken = tokenEl.dataset.value || 'N/A';
    const showing = toggleBtn.dataset.showing === 'true';
    if (showing) {
        tokenEl.textContent = actualToken === 'N/A' ? actualToken : 'hidden';
        toggleBtn.textContent = 'Show';
        toggleBtn.dataset.showing = 'false';
    } else {
        tokenEl.textContent = actualToken;
        toggleBtn.textContent = 'Hide';
        toggleBtn.dataset.showing = 'true';
    }
}

function copyWhipToken() {
    const tokenEl = document.getElementById('bc-whip-token');
    if (!tokenEl) return;
    copyToClipboard(tokenEl.dataset.value || tokenEl.textContent || '');
}

/* ── End Setup Stream (for non-browser methods) ──────────────── */
async function endSetupStream() {
    stopRtmpStatusPoll();
    const ss = getActiveStreamState();
    const endingStreamId = ss?.streamData?.id || broadcastState.activeStreamId;
    try { if (endingStreamId) await api(`/streams/${endingStreamId}`, { method: 'DELETE' }); } catch {}
    if (endingStreamId) cleanupStream(endingStreamId);

    // Check if other streams are still live (exclude just-ended stream)
    try {
        const data = await api('/streams/mine');
        const remaining = (data.streams || []).filter(s => s.is_live && s.id !== endingStreamId);
        if (remaining.length > 0) {
            // Keep tabs visible but return user to the create panel.
            // Do NOT auto-switch into another live stream — let the user click its tab explicitly.
            await buildBroadcastTabs(null, endingStreamId);
            await showCreateStreamPanel();
            toast('Stream ended', 'info');
            return;
        }
    } catch {}

    hideBroadcastTabs();
    clearGlobalDisplayTimers();
    if (!isStreaming()) setNavLiveIndicator(false);
    showStreamManager(); loadExistingStreams(endingStreamId); _bcRefreshEndedSoon(); toast('Stream ended. Its recording shows under Your last streams, where you can keep or delete it.', 'info');
}

/* Device enumeration functions → broadcast-devices.js */
/* ── TTS Voice Population ─────────────────────────────────────── */
// The browser's speech engine, or null where it has none (12-11: @thedonald's Android browser has no speechSynthesis; the
// bare global threw "speechSynthesis is not defined" while going live, seven times, and each stream ended in a second).
function _bcSpeech() { return (typeof window !== 'undefined' && window.speechSynthesis) || null; }
function populateTTSVoices() {
    const select = document.getElementById('bc-ttsVoice');
    if (!select) return;
    const speech = _bcSpeech();
    if (!speech) { select.innerHTML = '<option value="">Not available in this browser</option>'; select.disabled = true; return; }
    const loadVoices = () => {
        const voices = speech.getVoices();
        select.innerHTML = '';
        voices.forEach((v, i) => {
            const opt = document.createElement('option'); opt.value = i;
            opt.textContent = `${v.name} (${v.lang})`; select.appendChild(opt);
        });
        if (broadcastState.settings.ttsVoice) select.value = broadcastState.settings.ttsVoice;
    };
    loadVoices();
    if (speech.onvoiceschanged !== undefined) speech.onvoiceschanged = loadVoices;
}

/* ── Sync Settings UI ────────────────────────────────────────── */
function syncSettingsUI() {
    const s = broadcastState.settings;
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    const setCheck = (id, v) => { const el = document.getElementById(id); if (el) el.checked = v; };
    setVal('bc-ttsVolume', s.ttsVolume); setVal('bc-ttsPitch', s.ttsPitch); setVal('bc-ttsRate', s.ttsRate);
    setVal('bc-ttsDuration', s.ttsDuration); setVal('bc-ttsNames', s.ttsNames); setVal('bc-ttsQueue', s.ttsQueue);
    setVal('bc-notificationVolume', s.notificationVolume); setVal('bc-manualGain', s.manualGain);
    setCheck('bc-autoGain', s.autoGain); setCheck('bc-echoCancellation', s.echoCancellation);
    setCheck('bc-noiseSuppression', s.noiseSuppression); setCheck('gl-noise-cut', s.noiseSuppression); setCheck('bc-manualGainEnabled', s.manualGainEnabled);
    setCheck('bc-force48kSampleRate', s.force48kSampleRate);
    // Restore the opt-in alerts from localStorage (not synced to server — local preferences). Both
    // disconnect toggles (browser and encoder settings) show the one preference.
    try {
        const discAudio = localStorage.getItem('bc-disconnect-audio') === '1';
        _disconnectAudioEnabled = discAudio;
        setCheck('bc-disconnectAudio', discAudio);
        setCheck('bc-ext-disconnectAudio', discAudio);
        const lowBitrate = localStorage.getItem('bc-lowbitrate-audio') === '1';
        _lowBitrateAlertEnabled = lowBitrate;
        setCheck('bc-lowBitrateAudio', lowBitrate);
    } catch {}
    setVal('bc-broadcastRes', s.broadcastRes); setVal('bc-broadcastFps', s.broadcastFps);
    setVal('bc-broadcastCodec', s.broadcastCodec); setVal('bc-broadcastBps', s.broadcastBps);
    setVal('bc-broadcastBpsMin', s.broadcastBpsMin); setVal('bc-broadcastLimit', s.broadcastLimit);
    setCheck('bc-serverReconnect', s.serverReconnect !== false);
    setVal('bc-allowSounds', s.allowSounds); setVal('bc-soundVolume', s.soundVolume);
    _syncAudioSelectionUI(s.forceAudio || 'default', { persist: false });
    setCheck('bc-screenShare', s.screenShare);
    // Screen share capture settings
    setVal('bc-screenCaptureSource', s.screenCaptureSource || 'auto');
    setVal('bc-screenSystemAudio', s.screenSystemAudio || 'include');
    setVal('bc-screenSelfBrowser', s.screenSelfBrowser || 'exclude');
    setVal('bc-screenSurfaceSwitching', s.screenSurfaceSwitching || 'include');
    setCheck('bc-screenPreferCurrentTab', s.screenPreferCurrentTab || false);
    _syncCameraSelectionUI(s.forceCamera || _getPreferredCameraId(), { persist: false });
    _syncScreenShareUI();
    syncRobotStreamerUI();
}

function updateBroadcastSetting(key, value) {
    broadcastState.settings[key] = value; saveBroadcastSettings();
    // Size, frame rate and bitrate apply to a live broadcast at once (no restart).
    if (['broadcastRes', 'broadcastFps', 'broadcastBps'].includes(key) && broadcastState.activeStreamId) applyBroadcastQuality().catch(() => {});
    if (['screenShare', 'micOnly'].includes(key)) {
        for (const [, ss] of broadcastState.streams) {
            try { _bcObserveEvents(ss); } catch { /* optional */ }
            try { _bcHealthObserve(ss); } catch { /* optional */ }
        }
    }
}

/**
 * Detach VOD recording state from a stream so it can be finalized in the background.
 * Redirects the recorder's ondataavailable to a standalone array, then nulls the
 * stream state's recorder reference so cleanupStream() won't touch it.
 */
function _detachVodForBackground(streamId) {
    const ss = getStreamState(streamId);
    if (!ss) return null;

    const recorder = ss.vodRecorder;
    const streamDataId = ss.streamData?.id;
    const finalized = ss.vodFinalized;
    const segmentId = ss.vodSegmentId || 0;
    const chunks = ss.vodChunks ? ss.vodChunks.splice(0) : [];

    // Redirect any final ondataavailable events to our standalone array
    if (recorder) {
        recorder.ondataavailable = (e) => {
            if (e.data && e.data.size > 0) chunks.push(e.data);
        };
    }

    // Prevent cleanupStream from stopping the recorder or clearing chunks
    ss.vodRecorder = null;
    ss.vodChunks = [];

    return { recorder, chunks, streamDataId, finalized, segmentId };
}

/**
 * Background: stop recorder, upload remaining VOD chunks, finalize, and delete stream.
 * Fire-and-forget — errors are logged but never surface to the UI.
 */
function _backgroundStreamEnd(streamId, vodCtx) {
    (async () => {
        if (vodCtx) {
            try {
                // Stop recorder — triggers final ondataavailable into vodCtx.chunks
                if (vodCtx.recorder && vodCtx.recorder.state !== 'inactive') {
                    try { vodCtx.recorder.stop(); } catch {}
                    await new Promise(r => setTimeout(r, 600));
                }

                // Upload remaining chunks
                if (vodCtx.chunks.length > 0 && vodCtx.streamDataId) {
                    const blob = new Blob(vodCtx.chunks, { type: 'video/webm' });
                    if (blob.size >= 100) {
                        const fd = new FormData();
                        fd.append('chunk', blob, `chunk-${streamId}-final.webm`);
                        fd.append('segmentId', String(vodCtx.segmentId || 1));
                        await fetch(`/api/vods/stream/${vodCtx.streamDataId}/chunk`, {
                            method: 'POST',
                            headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
                            body: fd,
                        });
                    }
                }

                // Tell server to remux for seeking
                if (vodCtx.streamDataId && !vodCtx.finalized) {
                    await fetch(`/api/vods/stream/${vodCtx.streamDataId}/finalize`, {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${localStorage.getItem('token')}`,
                            'Content-Type': 'application/json',
                        },
                    });
                    console.log('[VOD] Background finalize complete for stream', streamId);
                }
            } catch (err) {
                console.warn('[VOD] Background finalization error:', err.message);
            }
        }

        // Delete stream on server
        try { await api(`/streams/${streamId}`, { method: 'DELETE' }); } catch {}
    })();
}

/* ── Stop Broadcasting ───────────────────────────────────────── */
async function stopBroadcast() {
    const activeId = broadcastState.activeStreamId;
    let bgCtx = null;

    if (activeId) {
        bgCtx = _detachVodForBackground(activeId);
        cleanupStream(activeId);
    }

    // Fire background DELETE early so the server knows immediately
    if (activeId) _backgroundStreamEnd(activeId, bgCtx);

    // Check if other streams are still live (exclude the stopped stream — DELETE may be in-flight)
    try {
        const data = await api('/streams/mine');
        const remaining = (data.streams || []).filter(s => s.is_live && s.id !== activeId);
        if (remaining.length > 0) {
            // Keep tabs visible but return user to the create panel.
            // Do NOT auto-switch into another live stream — let the user click its tab explicitly.
            await buildBroadcastTabs(null, activeId);
            await showCreateStreamPanel();
            toast('Stream ended', 'info');
            return;
        }
    } catch {}

    hideBroadcastTabs();
    clearGlobalDisplayTimers();
    if (!isStreaming()) setNavLiveIndicator(false);
    showStreamManager(); loadExistingStreams(activeId); _bcRefreshEndedSoon(); toast('Stream ended. Its recording shows under Your last streams, where you can keep or delete it.', 'info');
    // Scroll create section into view so user lands on "Create New Stream"
    const createSec = document.getElementById('bc-create-section');
    if (createSec) createSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/**
 * Clean up a single stream's state (media, signaling, timers).
 */
function cleanupStream(streamId) {
    const ss = broadcastState.streams.get(streamId);
    if (!ss) return;
    setTimeout(_bcSessionChanged, 0);   // after the state below is gone

    // Leave the broadcast call if we're in one for this stream
    if (callState.broadcastMode && callState.streamId === streamId) {
        leaveBroadcastCall();
    }

    // Stop media tracks (suppress recovery so ended events don't trigger it)
    stopTrackKeepalive(streamId);
    ss._suppressRecovery = true;
    _cleanupComposite(ss);
    if (window.OVCamPip) OVCamPip.stop(streamId);   // the camera's own stream ends with this one
    if (ss._screenStream) { ss._screenStream.getTracks().forEach(t => t.stop()); ss._screenStream = null; }
    if (ss.localStream) { ss.localStream.getTracks().forEach(t => t.stop()); ss.localStream = null; }
    _stopBroadcastLight(ss);
    _teardownAudioMixer(ss);
    clearTimeout(ss._vodWatch); _bcRecOffer(streamId, null);   // the recording offer goes with the stream
    stopRobotStreamerRestream(streamId, { quiet: true }).catch(() => {});
    _cleanupSfuProduce(streamId);

    // Clear RS restream slot if this stream had it
    if (getRsRestreamSlotStreamId() === streamId) setRsRestreamSlot(null);

    // Close signaling WS
    ss.signalingIntentionalClose = true;
    ss.signalingReconnectDelay = 3000;
    if (ss.signalingReconnectTimer) { clearTimeout(ss.signalingReconnectTimer); ss.signalingReconnectTimer = null; }
    if (ss.mediaRecoveryTimer) { clearTimeout(ss.mediaRecoveryTimer); ss.mediaRecoveryTimer = null; }
    ss.mediaRecoveryAttempts = 0;
    ss.mediaRecoveryInProgress = false;
    if (ss.signalingWs) { try { ss.signalingWs.close(); } catch {} ss.signalingWs = null; }

    // Close audio context
    if (ss.audioContext) { ss.audioContext.close().catch(() => {}); ss.audioContext = null; }

    // Stop VOD recording (chunks already safely on server)
    if (ss.vodRecorder && ss.vodRecorder.state !== 'inactive') { try { ss.vodRecorder.stop(); } catch {} }
    ss.vodRecorder = null; ss.vodChunks = []; ss.vodUploading = false;

    // Clear per-stream timers
    clearInterval(ss.heartbeatInterval);
    ss.heartbeatInterval = null;

    // Remove from map
    broadcastState.streams.delete(streamId);
    _perStreamViewerCounts.delete(streamId);
    _updateTotalViewerCount();

    // Stop the viewer count poll if no streams are left
    if (broadcastState.streams.size === 0) _stopViewerPlacesPoll();

    // If this was the active stream, clear the preview.
    // Do NOT auto-switch to a sibling stream — the caller (endBroadcastTab, stopBroadcast, etc.)
    // is responsible for deciding what to show next.
    if (broadcastState.activeStreamId === streamId) {
        broadcastState.activeStreamId = null;
        const preview = document.getElementById('bc-video-preview'); if (preview) preview.srcObject = null;
    }

    if (!isStreaming()) {
        setNavLiveIndicator(false);
        clearGlobalDisplayTimers();
        releaseWakeLock();
        stopRestreamStatusPolling();
        followRsSignoff();
        // Close any background broadcast chat WS now that we're no longer live
        if (typeof destroyBgBroadcastChat === 'function') destroyBgBroadcastChat();
    }

    if (typeof refreshChatTTSContext === 'function') refreshChatTTSContext();

    updateBroadcastMobileChatFab();
    updateRsRestreamSlotUI();
    updateWorkspaceLiveStatus();
}

/**
 * Clean up ALL streams (full teardown).
 */
function cleanupAllStreams() {
    for (const streamId of [...broadcastState.streams.keys()]) {
        cleanupStream(streamId);
    }
    clearGlobalDisplayTimers();
    broadcastState.activeStreamId = null;
    setNavLiveIndicator(false);
}

function setNavLiveIndicator(isLive) {
    if (window.LiveNav) window.LiveNav.setLive(!!isLive);
    const dot = document.getElementById('nav-live-dot');
    if (dot) dot.style.display = isLive ? '' : 'none';
    const link = document.getElementById('nav-broadcast');
    if (link) {
        link.classList.toggle('nav-live', isLive);
        link.dataset.tooltip = isLive ? 'LIVE' : 'Go Live';
    }
}

/* ── Global Display Timers (Stats + Uptime) ──────────────────── */

/**
 * The picture the encoder sends changed size (the phone turned, WebRTC lowered the resolution): tell the server, which
 * keeps it in the stream's history (server/streaming/stream-history.js) for seeks and the record. Only what the encoder
 * really sends counts (its outbound stats), and only a change.
 */
function _reportBroadcastShape(ss, resolution, how = {}) {
    const m = /^(\d+)x(\d+)$/.exec(resolution || '');
    if (!m || ss._reportedShape === resolution) return;
    const ws = ss.signalingWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try { ws.send(JSON.stringify({ type: 'shape', width: Number(m[1]), height: Number(m[2]), why: how.why || null, kbps: how.kbps || null })); ss._reportedShape = resolution; } catch { /* next tick */ }
    // A new shape can be an orientation change: the timeline card follows the same moment.
    try { _bcObserveEvents(ss); } catch { /* the card is optional */ }
    try { _bcHealthObserve(ss); } catch { /* optional */ }
}

/**
 * How much the camera sees (12-12; VOD 6908: a phone streamed five minutes of black, brightness 0 to 1.3 of 255, and
 * nobody was told). OVCapture.light (openvibe-shared 4.419.0; nothing before) reads the outgoing picture once a second:
 * the studio says so on the preview when it is black or very dark, and tells the server, which tells viewers when the
 * picture is all black. A camera switch is a new stream: the watcher follows it. A screen share is not a camera, and
 * what is black is said as a screen share (12-18).
 */
const BC_LIGHT_READ = { everyMs: 2500, holdMs: 5000 };   // the light watch: a reading every 2.5 s, a change said once it held 5 s
/**
 * The video tracks that carry a screen share: the ones getDisplayMedia gave the studio, and the canvas a screen share is
 * composited on with a camera overlay. A WeakSet, so a stopped track goes with its stream. Only the outgoing track can
 * say what the picture is right now: the studio's screen-share setting is one switch for every slot and every moment (a
 * camera slot beside a screen one, a toggle whose track has not changed hands yet, a phone that cannot share its
 * screen), and a composite's canvas track reports no displaySurface at all.
 */
const _bcScreenTracks = typeof WeakSet === 'function' ? new WeakSet() : null;
function _bcMarkScreenTrack(track) { if (_bcScreenTracks && track && typeof track === 'object') _bcScreenTracks.add(track); }
/** Is the picture this outgoing track carries a screen share, not a camera? Where the studio got the track, or what the browser says it shows. */
function _bcLightIsScreen(track) {
    try {
        if (_bcScreenTracks && track && typeof track === 'object' && _bcScreenTracks.has(track)) return true;
        const st = track && typeof track.getSettings === 'function' ? track.getSettings() : null;
        return !!(st && st.displaySurface);
    } catch { return false; }
}
// Shared skips readings while hidden, muted or waiting for a decoded frame. A warning lasts
// at most three sample intervals without fresh evidence. Losing the picture also retires pending grabs.
function _bcLightEvidence(track, everyMs, onUnknown, preview) {
    // Shared and the confirming read use one playback sink, even for a slot without an on-screen preview.
    const usesPreview = preview?.srcObject?.getVideoTracks?.()[0] === track;
    let timer, stopped = false;
    const watch = {
        video: usesPreview ? preview : _bcOpenFrameProbe(track),
        reading: 0,
        available: () => !document.hidden && track.readyState === 'live' && !track.muted && track.enabled !== false,
        warned: false,
        confirmed(state) {
            clearTimeout(timer);
            watch.warned = state === 'black' || state === 'dark';
            if (watch.warned) timer = setTimeout(unknown, 3 * everyMs);
        },
        stop() {
            stopped = true;
            watch.reading++;
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', visibility);
            track.removeEventListener('mute', unknown);
            track.removeEventListener('ended', unknown);
            if (!usesPreview) _bcCloseFrameProbe(watch.video);
        },
    };
    function unknown() {
        if (stopped) return;
        clearTimeout(timer);
        watch.reading++;
        watch.warned = false;
        onUnknown();
    }
    function visibility() { if (document.hidden) unknown(); }
    document.addEventListener('visibilitychange', visibility);
    track.addEventListener('mute', unknown);
    track.addEventListener('ended', unknown);
    return watch;
}
function _watchBroadcastLight(ss) {
    if (!ss || !window.OVCapture || typeof OVCapture.light !== 'function') return;
    const stream = ss.localStream;
    const track = stream && stream.getVideoTracks()[0];
    if (!track) { _stopBroadcastLight(ss); return; }
    // The camera, not the stream (12-14, the owner: "it says the stream's black when it isn't … after I flipped camera"):
    // a flip swaps the track inside the same stream (switchCamera: removeTrack, addTrack), and the watcher kept reading
    // the stopped one, whose frames read as black. A new or ended track starts a new watch.
    // 12-14 (the owner: "my gf's phone got so hot"): the watch read its own hidden copy of the camera, a second video
    // pipeline for the whole stream. When the studio's preview shows this camera, it reads that instead; and it reads
    // every 2.5 s (a full frame copied off the GPU each time), saying a change once it has held 5 s.
    const source = _bcLightPreview(track);
    if (ss._lightStream === stream && ss._lightTrack === track && ss._lightSource === source && track.readyState === 'live') return;
    _stopBroadcastLight(ss);
    ss._lightStream = stream;
    ss._lightTrack = track;
    ss._lightSource = source;
    const screen = _bcLightIsScreen(track);
    const watch = ss._lightWatch = _bcLightEvidence(track, BC_LIGHT_READ.everyMs, () => {
        if (ss._lightState === 'black' || ss._lightState === 'dark') _bcReportLight(ss, 'ok', screen);
    }, source);
    try {
        ss._stopLight = OVCapture.light(watch.video, async (d) => {
            if (ss._lightWatch !== watch) return;
            const reading = ++watch.reading;
            // 12-13: with its tab hidden the studio may not see its own picture (a page in the background can stop drawing
            // it), so it never says black then; and it says its light again every 15 s, so a server that missed a change
            // (a reconnect, a dropped message) hears it. Stream 3321 stayed "black" for its viewers over a picture.
            // Only the camera that is live now may speak: a watch that outlived a switch (its next tick came late while
            // the switch held the stats) read the stopped track as black (12-14, reproduced headless after a reopen).
            const current = ss.localStream && ss.localStream.getVideoTracks()[0];
            if (current !== track || track.readyState !== 'live' || ss._lightTrack !== track) { if (ss._lightTrack === track) _stopBroadcastLight(ss); return; }
            // Shared reports a held state. While a warning is up, even a coarse 'ok'
            // needs a fresh frame to renew, change or clear it.
            const wasDark = ss._lightState === 'dark';
            const standing = watch.warned;
            const darkQuietUntil = Math.max(ss._lightOkUntil || 0, ss._lightQuietUntil || 0);
            const candidate = d.state === 'black' || (d.state === 'dark' && Date.now() >= darkQuietUntil);
            let state = 'ok';
            if (watch.available() && (standing || candidate)) {
                const seen = await _bcCameraLuma(track, watch);
                if (ss._lightWatch !== watch || watch.reading !== reading || track.readyState !== 'live'
                    || ss.localStream?.getVideoTracks()[0] !== track) return;
                if (seen == null || !watch.available()) {
                    if (!standing) return;
                } else {
                    state = _bcLightOf(seen);
                    if (state === 'ok') {
                        if (wasDark) ss._lightQuietUntil = Date.now() + 600000;
                        ss._lightOkUntil = Date.now() + 60000;
                        if (candidate) _bcCamDiag(ss, 'light-false', { said: d.state, luma: d.luma, frame_luma: Math.round(seen.mean), frame_p90: Math.round(seen.p90) });
                        if (!standing && d.state === 'dark') { _stopBroadcastLight(ss); return; }
                    } else {
                        if (!standing && state === 'dark' && Date.now() < darkQuietUntil) state = 'ok';
                        _bcCamDiag(ss, 'light', { state, luma: d.luma, frame_luma: Math.round(seen.mean), frame_p90: Math.round(seen.p90) });
                    }
                }
            }
            watch.confirmed(state);
            _bcReportLight(ss, state, screen);
        }, BC_LIGHT_READ);
    } catch { _stopBroadcastLight(ss); }
}
function _bcReportLight(ss, state, screen) {
    const now = Date.now();
    const changed = state !== ss._lightState;
    // 12-20 (review of #1626): a note put away for a while comes back once its time is up if the picture is still black
    if (!changed && (state === 'black' || state === 'dark') && ss === getActiveStreamState() && !document.getElementById('bc-light-note')) {
        _showBroadcastLightNote(state, screen);
    }
    if (changed) {
        ss._lightState = state;
        if (ss === getActiveStreamState()) _showBroadcastLightNote(state, screen);
    } else if (now - (ss._lightSentAt || 0) < 15000) return;
    const ws = ss.signalingWs;
    if (ws && ws.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify({ type: 'picture', state, screen })); ss._lightSentAt = now; } catch { /* the next tick */ } }
}
/** The studio's own preview when it is on screen, playing and showing this camera: the light watch reads it. */
function _bcLightPreview(track) {
    const pv = document.getElementById('bc-video-preview');
    if (!pv || pv.paused || !pv.srcObject || typeof pv.srcObject.getVideoTracks !== 'function') return null;
    if (pv.srcObject.getVideoTracks()[0] !== track || !pv.isConnected || pv.offsetParent === null) return null;
    return pv;
}

// A pixel read (including ImageCapture.grabFrame) can succeed on a frozen picture.
// Only sample a newly presented frame from this watcher's playback sink.
async function _bcCameraLuma(track, watch) {
    const video = watch.video;
    const showsTrack = () => track.readyState === 'live' && video?.srcObject?.getVideoTracks?.()[0] === track;
    if (!showsTrack()) return null;
    if (typeof video.requestVideoFrameCallback === 'function') {
        return new Promise((resolve) => {
            const id = video.requestVideoFrameCallback(() => {
                clearTimeout(timer);
                resolve(showsTrack() ? _bcVideoLuma(video) : null);
            });
            const timer = setTimeout(() => { video.cancelVideoFrameCallback(id); resolve(null); }, 1500);
        });
    }
    // Older playback sinks can prove progress by their displayed-frame count.
    const quality = video.getVideoPlaybackQuality?.();
    const count = quality && quality.totalVideoFrames - quality.droppedVideoFrames;
    const advanced = Number.isFinite(watch.frames) && count > watch.frames;
    watch.frames = count;
    return advanced ? _bcVideoLuma(video) : null;
}
/** Read pixels from the same already-decoded frame used for the readiness check. */
function _bcVideoLuma(video) {
    if (!_bcProbeHasFrame(video)) return null;
    try {
        const c = document.createElement('canvas'); c.width = 64; c.height = 36;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(video, 0, 0, 64, 36);
        return _bcLumaStats(g.getImageData(0, 0, 64, 36).data);
    } catch { return null; }
}

/**
 * A frame's pixels (RGBA, `width` to a row) → { mean, p90, p95, p99 } of their brightness, 0-255, and `lit`: how many
 * pixels the largest group of touching pixels at 12 or more has. Something in the picture (a window, a loading bar, a
 * line of text) lights neighbours together, while a sensor's noise lights single pixels.
 */
function _bcLumaStats(px, width = 64) {
    const v = [];
    for (let i = 0; i < px.length; i += 4) v.push(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]);
    if (!v.length) return null;
    let lit = 0;
    const seen = new Uint8Array(v.length);
    for (let i = 0; i < v.length; i++) {
        if (seen[i] || v[i] < 12) continue;
        const group = [i];
        seen[i] = 1;
        for (let n = 0; n < group.length; n++) {
            const x = group[n] % width;
            for (const dx of [-1, 0, 1]) {
                if (x + dx < 0 || x + dx >= width) continue;   // the next row's first pixel is no neighbour
                for (const dy of [-width, 0, width]) {
                    const at = group[n] + dx + dy;
                    if (v[at] >= 12 && !seen[at]) { seen[at] = 1; group.push(at); }
                }
            }
        }
        lit = Math.max(lit, group.length);
    }
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    v.sort((a, b) => a - b);
    const at = (q) => v[Math.min(v.length - 1, Math.floor(q * v.length))];
    return { mean, p90: at(0.9), p95: at(0.95), p99: at(0.99), lit };
}
/**
 * Black, very dark or fine (the same rule as OVCapture.light, openvibe-shared 4.441.0). 12-15, the owner on Go Live: "dark
 * detector is too sensitive and imprecise": a dim room with his face and a lit wall plainly visible averaged under 28 and
 * was called very dark, and then ("still way too sensitive") a dimmer frame where his face, a twentieth of the picture,
 * was plainly visible. The average alone cannot tell a dim room from a dark one: what is lit decides. Black is a picture
 * whose brightest twentieth is still under 12 (a covered lens); very dark is an average under 20 whose brightest
 * twentieth is under 36 too: nothing in it, not even a face, is lit enough to see. A plain number is an average only.
 */
// 12-20 (the owner, on "Your camera shows only black" over his dim but visible face, and "very dark" over a lit street at
// night: "the black detection is bad and in the way … same with dark detection in general"). His studio's own readings
// that evening (cam ev=light, production): "black" at an average of 7 with the brightest tenth at 10 while his face showed;
// "dark" at averages 9-18 (brightest tenth 14-30), flipping dark/ok every 20-100 s through a whole night walk. So: black
// is a covered lens or a dead camera (average under 4 and even the brightest hundredth under 8: a light anywhere in the
// picture is not black), and very dark is a picture with almost nothing in it (average under 6, the brightest twentieth
// under 12). A dim room, a face lit by a phone, a street at night: fine. 12-21: a lit window or a screen across a dark
// room is smaller than a hundredth of the picture, so four lit pixels that touch, in any shape, are not black either.
function _bcLightOf(v) {
    const s = typeof v === 'number' ? { mean: v, p95: null, p99: null } : (v || {});
    if (!Number.isFinite(s.mean)) return 'ok';
    if (s.mean < 4 && Number.isFinite(s.p99) && s.p99 < 8 && !(s.lit >= 4)) return 'black';
    if (s.mean < 6 && (s.p95 == null || s.p95 < 12)) return 'dark';
    return 'ok';
}

/* What the camera did while live, in the server's log (12-14, the owner: "the cam just freezes in the middle of the stream,
   and it's saying it's black"; five of his streams that evening each said black a few minutes in and were restarted, and
   nothing told what the camera had done). Each end, mute and unmute of a track, camera switch or reopen, failed hand-over
   to the stream server, media recovery and light reading goes to /api/streams/diag-log as kind cam: at most 60 a stream,
   one of a kind every 3 s. No picture, no device name. */
function _bcCamDiag(ss, event, detail) {
    try {
        if (!ss || !ss.streamData || !ss.streamData.id) return;
        const now = Date.now();
        const log = ss._camDiag || (ss._camDiag = { n: 0, last: {} });
        if (log.n >= 60 || now - (log.last[event] || 0) < 3000) return;
        log.n += 1; log.last[event] = now;
        const t = ss.localStream && ss.localStream.getVideoTracks()[0];
        const st = (t && typeof t.getSettings === 'function' && t.getSettings()) || {};
        const frames = t && typeof _trackFrameCount === 'function' ? _trackFrameCount(t) : null;
        const track = t ? { state: t.readyState, muted: !!t.muted, enabled: !!t.enabled, w: st.width || 0, h: st.height || 0,
            fps: Math.round(st.frameRate || 0), facing: st.facingMode || '', frames } : null;
        const since = ss.streamData.started_at ? Date.parse(ss.streamData.started_at) : NaN;
        fetch('/api/streams/diag-log', { method: 'POST', keepalive: true,
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: JSON.stringify({ kind: 'cam', stream_id: ss.streamData.id, event, track, detail: detail || null,
                live_s: Number.isFinite(since) ? Math.round((now - since) / 1000) : null, visible: document.visibilityState,
                // A server from before kind cam logs these two (its err= line), so nothing is lost while it is the older one.
                error_name: `cam:${event}`, error_message: JSON.stringify({ track, detail: detail || null }).slice(0, 160) }) }).catch(() => {});
    } catch { /* a report never stops the stream */ }
}

function _stopBroadcastLight(ss) {
    if (!ss) return;
    ss._lightWatch?.stop();
    if (ss._stopLight) { try { ss._stopLight(); } catch { /* already stopped */ } }
    // A watcher that stops takes its black with it (12-13): the server and viewers never keep a claim nobody makes.
    const ws = ss.signalingWs;
    if (ss._lightState === 'black' && ws && ws.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify({ type: 'picture', state: 'ok' })); } catch { /* gone */ } }
    ss._stopLight = null; ss._lightWatch = null; ss._lightStream = null; ss._lightTrack = null; ss._lightSource = null; ss._lightState = ''; ss._lightSentAt = 0;
    if (ss === getActiveStreamState()) _showBroadcastLightNote('ok');
}

/** The studio's own words on its preview: what the camera shows and what to try. 'ok' takes them away. */
/**
 * The studio's notes over the picture (what the camera sees, the recording offer), one stack: at the foot of the preview,
 * and in the phone studio at the top under its bar. Empty, it goes.
 */
function _bcNotes(make) {
    let box = document.getElementById('bc-notes');
    if (box || !make) return box;
    const container = document.querySelector('.bc-video-container');
    if (!container) return null;
    box = document.createElement('div');
    box.id = 'bc-notes';
    box.className = 'bc-notes';
    container.appendChild(box);
    return box;
}
function _bcNotesTidy() { const box = _bcNotes(false); if (box && !box.children.length) box.remove(); }

// 12-20 (the owner: "in the way … the interfaces need to be better thought out and not conflict with each other"): the
// note was a wide banner across the top of the picture, under the Chat and Viewers tabs. Now it is a small chip at the
// left under the studio's bar: it opens with its one-line tip when it first appears, folds to the chip after 6 s, opens
// again on a tap, and × puts it away (dark: for the rest of this stream; black: for 2 minutes).
const _bcLightPutAway = new Map();   // `${streamId}:${state}` -> until (ms)
function _showBroadcastLightNote(state, screen) {
    let note = document.getElementById('bc-light-note');
    const away = `${broadcastState.activeStreamId}:${state}`;
    if ((state !== 'black' && state !== 'dark') || (_bcLightPutAway.get(away) || 0) > Date.now()) {
        if (note) { clearTimeout(note._fold); note.remove(); _bcNotesTidy(); }
        return;
    }
    if (!note) {
        const box = _bcNotes(true);
        if (!box) return;
        note = document.createElement('div');
        note.id = 'bc-light-note';
        note.className = 'bc-light-note';
        note.setAttribute('role', 'status');
        box.prepend(note);
        const chip = document.createElement('button');
        chip.type = 'button'; chip.className = 'bc-light-chip';
        const icon = document.createElement('i'); icon.setAttribute('aria-hidden', 'true');
        const short = document.createElement('b'); short.className = 'bc-light-short';
        chip.append(icon, short);
        const more = document.createElement('span'); more.className = 'bc-light-more'; more.id = 'bc-light-more';
        chip.setAttribute('aria-controls', 'bc-light-more');
        const close = document.createElement('button');
        close.type = 'button'; close.className = 'bc-light-x'; close.setAttribute('aria-label', 'Put this note away');
        close.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
        chip.addEventListener('click', () => _bcLightOpen(note, !note.classList.contains('is-open')));
        close.addEventListener('click', () => {
            const st = note.dataset.state;
            _bcLightPutAway.set(`${broadcastState.activeStreamId}:${st}`, Date.now() + (st === 'black' ? 120000 : 6 * 3600000));
            clearTimeout(note._fold); note.remove(); _bcNotesTidy();
        });
        note.append(chip, close, more);
    }
    const was = note.dataset.state;
    note.dataset.state = state;
    note.querySelector('.bc-light-chip i').className = state === 'black' ? 'fa-solid fa-eye-slash' : 'fa-solid fa-moon';
    note.querySelector('.bc-light-short').textContent = state === 'black'
        ? (screen ? 'Screen share looks black' : 'Camera looks black')
        : 'Very dark picture';
    note.querySelector('.bc-light-more').textContent = state === 'black'
        ? (screen ? 'Viewers see nothing. Is the window you share dark, minimized or on another screen?'
            : 'Viewers see nothing. Is the lens covered or the light off? Try another camera.')
        : (screen ? 'Viewers can hardly see it. Brighten the window you share.' : 'Viewers can hardly see you. A light or a window helps.');
    if (was !== state) _bcLightOpen(note, true, 6000);
}
function _bcLightOpen(note, open, foldAfter = 8000) {
    clearTimeout(note._fold);
    note.classList.toggle('is-open', open);
    const chip = note.querySelector('.bc-light-chip');
    if (chip) chip.setAttribute('aria-expanded', String(open));
    if (open) note._fold = setTimeout(() => _bcLightOpen(note, false), foldAfter);
}

/*
 * A picture that stops while live heals itself (12-14, the owner: "The frame freezes shortly after I start stream. If I flip
 * camera, it fixes it."). Once a second, with the studio in front, two counters are compared: the frames the camera gives
 * (track.stats) and the frames the encoder makes for viewers (outbound-rtp framesEncoded).
 * - The camera's frames stop for 3 s: it is opened again in place, as Flip and the return from another app do.
 * - The camera's frames come while the encoder makes none for 4 s: the encoder is switched off and on again (a new one
 *   starts on a key frame); if it is still stuck 4 s later, the camera is opened again.
 * At most once every 30 s, never during a media recovery, a screen share, sound only, or with the camera turned off.
 * Every step goes to the server's log (_bcCamDiag), so a freeze says which of the two it was.
 */
const BC_FREEZE_CAMERA_MS = 3000, BC_FREEZE_ENCODER_MS = 4000, BC_FREEZE_EVERY_MS = 30000;
let _bcFreezeTimer = null;
function _bcFreezeTick() {
    const ss = getActiveStreamState();
    if (!ss) return;
    _watchBroadcastLight(ss);
    if (document.hidden) return;   // the watch waits too (a phone pauses a background tab's camera on purpose)
    const sfuState = _sfuProduceStates.get(broadcastState.activeStreamId);
    const producer = sfuState && sfuState.videoProducer;
    // The camera's frame count is read every second (a property); the encoder's stats every other second (12-14: the
    // phone's battery), which still sees a stuck encoder within its 4 s.
    ss._fzTicks = (ss._fzTicks || 0) + 1;
    if (!producer || producer.closed || typeof producer.getStats !== 'function' || ss._fzTicks % 2) { _bcFreezeWatch(ss, sfuState, null); return; }
    if (ss._fzStatsPending) return;
    ss._fzStatsPending = true;
    producer.getStats().then((report) => {
        let encoded = null;
        report.forEach((r) => { if (r.type === 'outbound-rtp' && r.kind === 'video' && typeof r.framesEncoded === 'number') encoded = (encoded || 0) + r.framesEncoded; });
        _bcFreezeWatch(ss, sfuState, encoded);
    }).catch(() => {}).finally(() => { ss._fzStatsPending = false; });
}
function _bcFreezeWatch(ss, sfuState, framesEncoded) {
    try {
        if (!ss || !ss.localStream || document.hidden || !isStreaming() || ss.mediaRecoveryInProgress || ss.mediaRecoveryTimer
            || ss._suppressRecovery || broadcastState.settings.screenShare || broadcastState.settings.micOnly) { if (ss) ss._fz = null; return; }
        const track = ss.localStream.getVideoTracks()[0];
        if (!track || track.readyState !== 'live' || !track.enabled) { ss._fz = null; return; }
        const now = Date.now();
        const cam = typeof _trackFrameCount === 'function' ? _trackFrameCount(track) : null;
        let fz = ss._fz;
        if (!fz || fz.track !== track) fz = ss._fz = { track, cam, enc: framesEncoded, camAt: now, encAt: now, healedAt: fz ? fz.healedAt : 0, encReset: false };
        if (cam != null && cam !== fz.cam) { fz.cam = cam; fz.camAt = now; }
        if (framesEncoded != null && framesEncoded !== fz.enc) { fz.enc = framesEncoded; fz.encAt = now; fz.encReset = false; }
        if (ss._fzBusy) return;
        const producer = sfuState && sfuState.videoProducer;
        const sending = !!(producer && !producer.closed && sfuState.transport && ['connected', 'completed'].includes(sfuState.transport.connectionState));
        const camStuck = cam != null && now - fz.camAt >= BC_FREEZE_CAMERA_MS;
        const encStuck = sending && framesEncoded != null && cam != null && now - fz.camAt < 1500 && now - fz.encAt >= BC_FREEZE_ENCODER_MS;
        if (!camStuck && !encStuck) return;
        // An encoder already switched off and on gets the camera reopened next; anything else waits out the 30 s.
        if (!(encStuck && fz.encReset && now - fz.healedAt >= BC_FREEZE_ENCODER_MS) && now - fz.healedAt < BC_FREEZE_EVERY_MS) return;
        ss._fzBusy = true;
        fz.healedAt = now;
        (async () => {
            try {
                if (encStuck && !fz.encReset && producer.rtpSender && typeof producer.rtpSender.setParameters === 'function') {
                    fz.encReset = true;
                    _bcCamDiag(ss, 'encoder-stuck', { s: Math.round((now - fz.encAt) / 1000), frames: framesEncoded });
                    const sender = producer.rtpSender;
                    const off = sender.getParameters();
                    (off.encodings || []).forEach((e) => { e.active = false; });
                    await sender.setParameters(off);
                    await new Promise((r) => setTimeout(r, 250));
                    const on = sender.getParameters();
                    (on.encodings || []).forEach((e) => { e.active = true; });
                    await sender.setParameters(on);
                    fz.encAt = Date.now();
                    return;
                }
                _bcCamDiag(ss, camStuck ? 'camera-stuck' : 'encoder-still-stuck', { s: Math.round((now - (camStuck ? fz.camAt : fz.encAt)) / 1000) });
                const deviceId = (track.getSettings && track.getSettings().deviceId) || _getPreferredCameraId() || 'default';
                await _switchActiveCamera(deviceId, { force: true, quiet: true });
                if (typeof updateBroadcastStatusFromConnections === 'function') updateBroadcastStatusFromConnections(broadcastState.activeStreamId);
            } catch (err) {
                _bcCamDiag(ss, 'heal-failed', { error: `${err && err.name}: ${String(err && err.message).slice(0, 100)}` });
            } finally { ss._fzBusy = false; }
        })();
    } catch { /* the watch never breaks the stream */ }
}

function startGlobalDisplayTimers() {
    // Stats polling — reads from active stream
    clearInterval(_globalStatsInterval);
    // Once a second (the stats below are every 6 s): the light watch follows the live camera, and the freeze watch reads
    // the video sender's own stats (small) next to the camera's frame count.
    clearInterval(_bcFreezeTimer);
    _bcFreezeTimer = setInterval(_bcFreezeTick, 1000);
    _globalStatsInterval = setInterval(async () => {
        const ss = getActiveStreamState();
        if (!ss || ss.statsPollPending) return;
        ss.statsPollPending = true;
        let totalBytesSent = 0, frameRate = 0, resolution = '', connState = 'waiting', codec = '';
        let hasStats = false;
        try {
            // Helper: extract video stats from an RTCStatsReport
            const extractStats = (stats) => {
                let bytes = 0;
                stats.forEach(r => {
                    if (r.type === 'outbound-rtp' && r.kind === 'video') {
                        bytes += r.bytesSent || 0;  // sum all video layers (simulcast)
                        if (r.framesPerSecond) frameRate = r.framesPerSecond;
                        if (r.frameWidth && r.frameHeight) resolution = `${r.frameWidth}x${r.frameHeight}`;
                        // Why the browser lowered the picture (12-13: streams went 854×480 → 318×180 and back dozens of
                        // times; cpu and bandwidth call for different fixes): kept with each size change.
                        if (r.qualityLimitationReason) ss._qualityWhy = r.qualityLimitationReason;
                    }
                    if (r.type === 'codec' && r.mimeType?.startsWith('video/')) codec = r.mimeType.replace('video/', '');
                });
                return bytes;
            };

            // Primary source: the SFU produce transport — this IS the broadcaster's
            // real ingest uplink, so its byte counter and connection state are the
            // authoritative numbers to show.
            const sfuState = _sfuProduceStates.get(ss.streamData?.id);
            if (sfuState?.transport) {
                try {
                    connState = sfuState.transport.connectionState || connState;
                    totalBytesSent = extractStats(await sfuState.transport.getStats());
                    hasStats = totalBytesSent > 0;
                } catch {}
            }

            // Fallback: local stream settings (when no WebRTC stats available yet).
            // Don't claim "connected" here — report the true transport/signaling state
            // so the overlay never shows a fake healthy status.
            if (!hasStats && ss.localStream) {
                const vt = ss.localStream.getVideoTracks()[0];
                if (vt) {
                    const st = vt.getSettings();
                    resolution = `${st.width || '?'}x${st.height || '?'}`;
                    frameRate = st.frameRate || 0;
                }
                connState = sfuState?.transport?.connectionState
                    || (ss.signalingWs?.readyState === WebSocket.OPEN ? 'checking' : 'disconnected');
            }

            // Compute bitrate from byte deltas
            const now = Date.now();
            let bitrateKbps = 0;
            if (ss.lastStatTime > 0 && totalBytesSent > 0) {
                const db = totalBytesSent - ss.lastStatBytes;
                const dm = now - ss.lastStatTime;
                if (dm > 0 && db >= 0) bitrateKbps = Math.round((db * 8) / dm);
            }
            ss.lastStatBytes = totalBytesSent;
            ss.lastStatTime = now;

            // Format bitrate for display
            const setT = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
            let bitrateText;
            if (hasStats && bitrateKbps > 0) {
                bitrateText = bitrateKbps >= 1000 ? `${(bitrateKbps / 1000).toFixed(1)} Mbps` : `${bitrateKbps} kbps`;
            } else if (hasStats) {
                bitrateText = 'measuring...';
            } else {
                // No WebRTC stats — show target bitrate as estimate
                const targetKbps = parseInt(broadcastState.settings.broadcastBps, 10) || 0;
                bitrateText = targetKbps > 0 ? `~${targetKbps >= 1000 ? (targetKbps / 1000).toFixed(1) + ' Mbps' : targetKbps + ' kbps'}` : '--';
            }
            setT('bc-stat-bitrate', bitrateText);
            setT('bc-stat-fps', `${Math.round(frameRate)} fps`);
            setT('bc-stat-resolution', resolution || '--');
            _reportBroadcastShape(ss, hasStats ? resolution : '', { why: ss._qualityWhy || null, kbps: bitrateKbps || null });
            setT('bc-stat-status', ({ connected: 'Connected', completed: 'Connected', checking: 'Connecting', new: 'Connecting', disconnected: 'Dropped', failed: 'Failed', closed: 'Closed' })[connState] || connState || '--');
            setT('bc-stat-codec', codec || '--');

            // Health classification
            const healthEl = document.getElementById('bc-stat-health');
            if (healthEl) {
                let health = 'unknown', color = '#888';
                if (connState === 'connected' || connState === 'completed') {
                    const fps = Math.round(frameRate);
                    if (bitrateKbps >= 500 && fps >= 20) {
                        health = 'Good'; color = '#22c55e';
                    } else if (bitrateKbps >= 200 || fps >= 10) {
                        health = 'Weak'; color = '#f59e0b';   // 12-20: the same word as the studio's pill (it said Weak, this Fair)
                    } else if (bitrateKbps > 0 || fps > 0) {
                        health = 'Poor'; color = '#ef4444';
                    } else {
                        health = 'Measuring'; color = '#888';
                    }
                } else if (connState === 'disconnected' || connState === 'failed') {
                    health = 'Offline'; color = '#ef4444';
                } else if (connState === 'checking' || connState === 'new') {
                    health = 'Connecting'; color = '#f59e0b';
                }
                // The server's word wins: a camera that is on while no picture reaches the server (ingest-health).
                if (ss.ingestNoPicture) { health = 'No picture'; color = '#ef4444'; }
                healthEl.textContent = health;
                healthEl.style.color = color;
                const ing = ss.ingestHealth && ss.ingestHealth.video;
                healthEl.title = ing && ing.kbps != null ? `The server receives ${ing.kbps >= 1000 ? (ing.kbps / 1000).toFixed(1) + ' Mbps' : ing.kbps + ' kbps'} of video` : '';
                const card = document.getElementById('bc-stats-overlay');
                if (card) card.dataset.health = ({ Good: 'good', Weak: 'fair', Fair: 'fair', Poor: 'poor', Offline: 'offline', 'No picture': 'poor' })[health] || 'checking';
            }
            _checkLowBitrate(ss, hasStats ? bitrateKbps : 0, connState);
        } finally {
            if (ss) ss.statsPollPending = false;
        }
    }, 6000);

    // Uptime — reads from active stream
    clearInterval(_globalUptimeInterval);
    _globalUptimeInterval = setInterval(() => {
        const ss = getActiveStreamState();
        if (!ss || !ss.startedAt) return;
        let raw = ss.startedAt;
        if (typeof raw === 'string' && !raw.includes('T')) raw = raw.replace(' ', 'T') + 'Z';
        const start = new Date(raw).getTime();
        if (isNaN(start)) return;
        const d = Date.now() - start;
        const h = Math.floor(d / 3600000), m = Math.floor((d % 3600000) / 60000), sec = Math.floor((d % 60000) / 1000);
        const el = document.getElementById('bc-uptime');
        if (el) el.textContent = `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    }, 1000);
}

function clearGlobalDisplayTimers() {
    clearInterval(_globalStatsInterval); _globalStatsInterval = null;
    clearInterval(_bcFreezeTimer); _bcFreezeTimer = null;
    clearInterval(_globalUptimeInterval); _globalUptimeInterval = null;
    _stopViewerPlacesPoll();
}

/* ── Broadcast timeline events (Task AA) ────────────────────────
   Device class, orientation, source switch and reconnect-after-drop are detected at the studio
   (public/js/broadcast-events.js) and posted to /api/streams/:id/broadcast-event, which forwards
   them to OpenVibe.Chat's timeline (chat_timeline_events, scope 'stream'). One card a minute per
   kind is enforced in the detector and again on the server. */
function _bcCurrentOrientation(ss) {
    const E = window.OVBroadcastEvents;
    if (!E) return null;
    const v = document.getElementById('bc-video-preview');
    if (v && v.videoWidth && v.videoHeight) return E.orientationOf(v.videoWidth, v.videoHeight);
    const track = ss && ss.localStream && ss.localStream.getVideoTracks()[0];
    const set = track && typeof track.getSettings === 'function' ? track.getSettings() : null;
    if (set && set.width && set.height) return E.orientationOf(set.width, set.height);
    if (screen.orientation && /^(portrait|landscape)/.test(screen.orientation.type || '')) return screen.orientation.type.split('-')[0];
    if (window.innerWidth && window.innerHeight) return E.orientationOf(window.innerWidth, window.innerHeight);
    return null;
}
function _bcCurrentSource(ss) {
    const E = window.OVBroadcastEvents;
    if (!E) return null;
    const ms = (ss && ss.streamData) || {};
    return E.sourceOf({
        method: ms.streaming_method || ms.protocol || (typeof broadcastState !== 'undefined' ? broadcastState.selectedMethod : null) || 'browser',
        screenShare: !!(typeof broadcastState !== 'undefined' && broadcastState.settings && broadcastState.settings.screenShare),
        micOnly: !!(typeof broadcastState !== 'undefined' && broadcastState.settings && broadcastState.settings.micOnly),
        browser_mode: ms.browser_mode || (typeof broadcastState !== 'undefined' && broadcastState.settings && broadcastState.settings.browserMode),
    });
}
/* The last device is persisted server-side against the logical broadcast (the stream slot when there
   is one, else the live stream): a fresh studio on another device reads it from streamData.broadcast_device
   and emits the switch, never relying on the other device's browser storage. */
function _bcRememberedDevice(ss) {
    const d = ss && ss.streamData;
    const v = d && d.broadcast_device;
    return v && ['desktop', 'phone', 'tablet'].includes(v) ? v : null;
}
function _bcRememberDevice(ss, device) {
    const d = ss && ss.streamData;
    if (!d || !device || ss._bcSavedDevice === device || ss._bcSavingDevice === device) return;
    // Saved means the server answered ok: until then another observe retries. A failed write must not leave the
    // local baseline marked saved or the in-flight state stuck, or another device never hears this one's choice.
    ss._bcSavingDevice = device;
    const clear = () => { if (ss._bcSavingDevice === device) ss._bcSavingDevice = null; };
    try {
        const req = fetch(`/api/streams/${d.id}/broadcast-device`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: JSON.stringify({ device }),
            keepalive: true,
        });
        if (!req || typeof req.then !== 'function') { clear(); return; }
        req.then((r) => {
            if (!r || !r.ok) { clear(); return; }
            ss._bcSavedDevice = device;
            d.broadcast_device = device;
            clear();
        }, clear);
    } catch { clear(); /* a device never stops the stream */ }
}
function _bcPostBroadcastEvent(ss, event) {
    if (!ss || !ss.streamData || !event) return;
    const sid = ss.streamData.id;
    const rememberRejected = () => {
        if (!Array.isArray(ss._bcRejectedEvents)) ss._bcRejectedEvents = [];
        if (!ss._bcRejectedEvents.some((e) => e.kind === event.kind && e.timestamp === event.timestamp)) ss._bcRejectedEvents.push(event);
        if (ss._bcRejectedEvents.length > 5) ss._bcRejectedEvents.shift();
    };
    try {
        const req = fetch(`/api/streams/${sid}/broadcast-event`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: JSON.stringify(event),
            keepalive: true,
        });
        if (!req || typeof req.then !== 'function') return;
        req.then((r) => {
            if (!r || r.ok) return;
            if (r.status === 409) rememberRejected();
        }).catch(() => {});
    } catch { /* a card never stops the stream */ }
}
function _bcRetryRejectedBroadcastEvent(ss) {
    if (!ss || !ss.streamData || !Array.isArray(ss._bcRejectedEvents) || !ss._bcRejectedEvents.length || ss._bcRetryingEvent) return;
    ss._bcRejectedRetries = (ss._bcRejectedRetries || 0) + 1;
    if (ss._bcRejectedRetries > 20) { ss._bcRejectedEvents = []; ss._bcRejectedRetries = 0; return; }
    const event = ss._bcRejectedEvents[0];
    ss._bcRetryingEvent = true;
    const clear = () => { if (ss._bcRetryingEvent === event) ss._bcRetryingEvent = false; };
    ss._bcRetryingEvent = event;
    try {
        const req = fetch(`/api/streams/${ss.streamData.id}/broadcast-event`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: JSON.stringify(event),
            keepalive: true,
        });
        if (!req || typeof req.then !== 'function') { clear(); return; }
        req.then((r) => {
            if (r && (r.ok || r.status !== 409)) {
                ss._bcRejectedEvents.shift();
                ss._bcRejectedRetries = 0;
            }
        }, () => {}).then(clear, clear);
    } catch { clear(); /* a card never stops the stream */ }
}
function _bcRefreshDeviceBaseline(ss) {
    if (!ss || !ss.streamData || !ss.streamData.id || ss._bcRefreshingDevice) return;
    const sid = ss.streamData.id;
    let req;
    try {
        req = fetch(`/api/streams/${sid}`, {
            headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
        });
    } catch { return; }
    if (!req || typeof req.then !== 'function') return;
    ss._bcRefreshingDevice = req.then((r) => {
        if (!r || !r.ok || typeof r.json !== 'function') return null;
        return r.json();
    }).then((data) => {
        const row = data && (data.stream || data);
        if (!row || !ss.streamData || Number(ss.streamData.id) !== Number(sid)) return;
        if (row.broadcast_id != null) ss.streamData.broadcast_id = row.broadcast_id;
        ss.streamData.broadcast_device = row.broadcast_device || null;
        ss.streamData.broadcast_device_pending = Boolean(row.broadcast_device_pending);
        if (!ss.streamData.broadcast_device_pending) {
            ss._bcDevicePending = false;
            try { _bcObserveEvents(ss); } catch { /* the card is optional */ }
        }
    }).catch(() => {}).then(() => { ss._bcRefreshingDevice = null; });
}
function _bcOnStreamLive(detail) {
    if (!detail || typeof broadcastState === 'undefined' || !broadcastState || !broadcastState.streams) return;
    const streamId = Number(detail.stream_id);
    if (!Number.isFinite(streamId) || streamId <= 0 || typeof broadcastState.streams.get !== 'function') return;
    const ss = broadcastState.streams.get(streamId);
    if (!ss || !ss.streamData) return;
    if (ss._bcDevicePending || ss.streamData.broadcast_device_pending) {
        _bcRefreshDeviceBaseline(ss);
    } else {
        try { _bcObserveEvents(ss); } catch { /* the card is optional */ }
    }
    _bcRetryRejectedBroadcastEvent(ss);
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('openvibe:stream-live', (e) => {
        try { _bcOnStreamLive(e && e.detail); } catch { /* the card is optional */ }
    });
}
function _bcObserveEvents(ss, { reconnectGapMs = null } = {}) {
    const E = window.OVBroadcastEvents;
    if (!E || !ss || !ss.streamData || typeof WebSocket === 'undefined' || !ss.signalingWs) return;
    if (ss.streamData.broadcast_device_pending) {
        ss._bcDevicePending = true;
        _bcRefreshDeviceBaseline(ss);
        return;
    }
    if (ss._bcDevicePending) ss._bcDevicePending = false;
    if (!ss._bcEvents) ss._bcEvents = E.create({ limitMs: 60000 });
    const obs = { device: E.deviceClass(navigator), orientation: _bcCurrentOrientation(ss), source: _bcCurrentSource(ss) };
    if (!ss._bcEvents.snapshot()) {
        const last = _bcRememberedDevice(ss);
        ss._bcEvents.init(last && last !== obs.device ? { device: last, orientation: obs.orientation, source: obs.source } : obs);
    }
    if (reconnectGapMs != null && reconnectGapMs >= 1000) {
        const rec = ss._bcEvents.reconnect(reconnectGapMs);
        if (rec) _bcPostBroadcastEvent(ss, rec);
    }
    const events = ss._bcEvents.observe(obs) || [];
    for (const ev of events) _bcPostBroadcastEvent(ss, ev);
    _bcRetryRejectedBroadcastEvent(ss);
    if (obs.device) _bcRememberDevice(ss, obs.device);
}

/* ── Stream health session facts (Task AC) ──────────────────────
   The streamer's own studio reports device/orientation/source/network/reconnect facts to Live
   (POST /api/streams/:id/health-event, owner-only, stored in stream_history scope) and, after the
   stream, shows GET /api/streams/:id/health-summary in plain words. Same facts Task AA reports. */
function _bcHealthOrientation(ss) {
    try {
        const E = window.OVStreamHealthEvents;
        if (!E) return null;
        const v = document.getElementById('bc-video-preview');
        if (v && v.videoWidth && v.videoHeight) return E.orientationOf(v.videoWidth, v.videoHeight);
        const track = ss && ss.localStream && ss.localStream.getVideoTracks()[0];
        const set = track && typeof track.getSettings === 'function' ? track.getSettings() : null;
        if (set && set.width && set.height) return E.orientationOf(set.width, set.height);
        if (screen.orientation && /^(portrait|landscape)/.test(screen.orientation.type || '')) return screen.orientation.type.split('-')[0];
        if (window.innerWidth && window.innerHeight) return E.orientationOf(window.innerWidth, window.innerHeight);
    } catch { /* optional */ }
    return null;
}
function _bcHealthSnapshot(ss) {
    const E = window.OVStreamHealthEvents;
    if (!E) return null;
    const ms = (ss && ss.streamData) || {};
    return {
        device: E.deviceClass(navigator),
        orientation: _bcHealthOrientation(ss),
        source: E.sourceOf({
            method: ms.streaming_method || ms.protocol || (typeof broadcastState !== 'undefined' ? broadcastState.selectedMethod : null) || 'browser',
            screenShare: !!(typeof broadcastState !== 'undefined' && broadcastState.settings && broadcastState.settings.screenShare),
            micOnly: !!(typeof broadcastState !== 'undefined' && broadcastState.settings && broadcastState.settings.micOnly),
            browserMode: ms.browser_mode || (typeof broadcastState !== 'undefined' && broadcastState.settings && broadcastState.settings.browserMode),
        }),
        network: E.networkKind(typeof navigator !== 'undefined' ? navigator : null),
    };
}
function _bcHealthPost(ss, event) {
    if (!ss || !ss.streamData || !event) return;
    try {
        fetch(`/api/streams/${ss.streamData.id}/health-event`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: JSON.stringify(event),
            keepalive: true,
        }).catch(() => {});
    } catch { /* never stops the stream */ }
}
function _bcHealthTracker(ss) {
    if (!window.OVStreamHealthEvents || !ss || !ss.streamData) return null;
    if (!ss._bcHealth) ss._bcHealth = window.OVStreamHealthEvents.create({ post: (ev) => _bcHealthPost(ss, ev) });
    return ss._bcHealth;
}
function _bcHealthObserve(ss) {
    const tr = _bcHealthTracker(ss);
    if (!tr) return;
    const snap = _bcHealthSnapshot(ss);
    if (!snap) return;
    if (!tr.snapshot()) { tr.init(snap); return; }
    tr.observe(snap);
}
function _bcHealthDrop(ss) { try { const tr = _bcHealthTracker(ss); if (tr && tr.snapshot()) tr.dropped(); } catch { /* optional */ } }
function _bcHealthReconnect(ss, gapMs) { try { const tr = _bcHealthTracker(ss); if (tr && tr.snapshot()) tr.reconnect(gapMs); } catch { /* optional */ } }
async function _bcLoadHealthSummary(streamId) {
    const el = document.getElementById('bc-stream-health');
    if (!el) return;
    if (!streamId) { el.hidden = true; el.replaceChildren(); return; }
    try {
        const summary = await api(`/streams/${streamId}/health-summary`);
        if (window.OVStreamHealthEvents) window.OVStreamHealthEvents.renderSummary(el, summary);
        else { el.hidden = true; el.replaceChildren(); }
    } catch { el.hidden = true; el.replaceChildren(); }
}

/* ── Per-Stream Heartbeat ────────────────────────────────────── */

function startHeartbeat(streamId) {
    const ss = getStreamState(streamId);
    if (!ss || !ss.streamData) return;
    clearInterval(ss.heartbeatInterval);
    const sid = ss.streamData.id;
    ss.heartbeatInterval = setInterval(async () => {
        try {
            // The mic switch rides along (12-17): a stream that is quiet because its streamer muted their mic is not told
            // it has no sound. 'none' when there is no audio track at all.
            const tracks = (ss.localStream && ss.localStream.getAudioTracks) ? ss.localStream.getAudioTracks() : [];
            const mic = !tracks.length ? 'none' : tracks.every((t) => !t.enabled) ? 'off' : 'on';
            const res = await fetch(`/api/streams/${sid}/heartbeat`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${localStorage.getItem('token')}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ mic }),
            });
            if (!res.ok) {
                // Server might be restarting — retry several times before giving up.
                // During a deploy the server is briefly unavailable, and the stale-stream
                // cleanup could end our stream before our heartbeat comes through.
                // Actual ingest activity is still authoritative; this heartbeat is a
                // resilience fallback to keep the stream record alive during browser-side
                // reconnects and setup delays.
                ss._heartbeatFailCount = (ss._heartbeatFailCount || 0) + 1;
                if (ss._heartbeatFailCount < 5) {
                    console.warn(`[Heartbeat] Stream ${streamId} returned ${res.status} — retry ${ss._heartbeatFailCount}/5`);
                    return;
                }
                console.warn(`[Heartbeat] Stream ${streamId} heartbeat failed ${ss._heartbeatFailCount} times — cleaning up`);
                cleanupStream(streamId);
                if (!isStreaming()) {
                    hideBroadcastTabs();
                    clearGlobalDisplayTimers();
                    setNavLiveIndicator(false);
                    showStreamManager();
                    loadExistingStreams();
                }
                return;
            }
            // Reset fail counter on success
            ss._heartbeatFailCount = 0;
        } catch {
            // Network error — don't clean up, server may be restarting
        }
        try { _bcHealthObserve(ss); } catch { /* optional */ }
        try { _bcObserveEvents(ss); } catch { /* the card is optional */ }
        // Only capture thumbnail if this is the active stream (has the preview element)
        if (broadcastState.activeStreamId === streamId) captureLiveThumbnail(streamId);
    }, 30000);
}

function captureLiveThumbnail(streamId) {
    const ss = getStreamState(streamId);
    if (!ss || !ss.streamData) return;
    if (document.hidden) return;
    if (Date.now() - (ss.lastThumbnailAt || 0) < BROADCAST_THUMBNAIL_INTERVAL_MS) return;
    const sid = ss.streamData.id;
    const video = document.getElementById('bc-video-preview');
    if (!video || !video.videoWidth) return;
    try {
        const canvas = ss.thumbnailCanvas || document.createElement('canvas');
        ss.thumbnailCanvas = canvas;
        ss.thumbnailCtx = ss.thumbnailCtx || canvas.getContext('2d', { alpha: false });
        const ctx = ss.thumbnailCtx;
        if (!ctx) return;
        const scale = 320 / Math.max(video.videoWidth, 1);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
        ss.lastThumbnailAt = Date.now();
        api(`/thumbnails/live/${sid}`, { method: 'POST', body: { image: dataUrl } }).catch(() => {});
    } catch {}
}

/* ── Per-Stream VOD Recording (Incremental Chunk Upload) ─────── */

/**
 * Start recording a stream and incrementally uploading chunks to the server.
 * Every 30 seconds a chunk is captured and uploaded, so:
 *  - VOD is viewable while the stream is still live
 *  - If the browser/stream dies unexpectedly, the VOD is preserved
 */
function startVodRecording(streamId) {
    const ss = getStreamState(streamId);
    if (!ss || !ss.localStream) return;
    if (ss.vodRecorder && ss.vodRecorder.state !== 'inactive') return;
    if (ss.vodServerRecording) return;   // server ingest is recording this stream — no browser chunks
    if (ss.vodOff) return;               // the channel records nothing
    // This recorder is only the fallback for a stream the server does not record itself (Media ingest from the SFU):
    // a second encode of the camera on the streamer's device for the whole stream. It is the streamer's choice (12-14, the
    // owner: "My gf's phone got so hot … It should be opt-in though, if they want to record using their phone if the
    // server's offline. But it shouldn't even offer that option if the server's handling it anyway"): the server is asked
    // first; only while it is not recording does the studio offer it (_bcRecOffer), and only a yes starts it.
    if (ss.vodAsk !== 'done') { if (!ss.vodAsk) { ss.vodAsk = 'asking'; _vodAskServer(streamId, 0); } return; }
    if (!ss.vodDevice) return;
    try {
        const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m));
        if (!mimeType) { console.warn('[VOD] No supported codec'); return; }

        ss.vodChunks = [];          // pending chunks queue
        ss.vodUploading = false;    // upload lock
        ss.vodFinalized = false;    // prevent double finalize on actual stream end
        ss.vodSegmentId = (ss.vodSegmentId || 0) + 1;
        _bcHoldSwitches(ss);   // the recording starts as the stream's Mic and Camera switches say (plan 71)
        const recorder = new MediaRecorder(ss.localStream, {
            mimeType,
            videoBitsPerSecond: Math.max(600000, Math.round(getTargetVideoBitrate() * 0.85)),
            audioBitsPerSecond: 128000,
        });
        ss.vodRecorder = recorder;

        recorder.ondataavailable = (e) => {
            if (ss.vodRecorder !== recorder) return;   // a recorder replaced by restartVodRecording: its last slice is dropped
            if (e.data.size > 0) {
                ss.vodChunks.push(e.data);
                uploadVodChunk(streamId);   // try to flush immediately
            }
        };

        // Capture chunks every 30 seconds
        ss.vodRecorder.start(30000);
        console.log('[VOD] Incremental recording started for stream', streamId, 'segment', ss.vodSegmentId);
    } catch (err) { console.warn('[VOD] Failed to start:', err); }
}

const VOD_ASK_TRIES = 4;          // 0, 8, 16, 24 s after going live: the server opens its recording within seconds
const VOD_ASK_EVERY_MS = 8000;
const VOD_WATCH_EVERY_MS = 30000;   // while the server is not recording: asked again, and the offer goes once it is
async function _vodAskServer(streamId, attempt) {
    const ss = getStreamState(streamId);
    if (!ss || !ss.localStream || !ss.streamData) return;
    let st = null;
    try { st = await api(`/vods/stream/${ss.streamData.id}/recording`); } catch { st = null; }
    if (getStreamState(streamId) !== ss || !ss.localStream) return;
    if (st && st.recording === false) { ss.vodOff = true; ss.vodAsk = 'done'; _bcRecOffer(streamId, null); console.log('[VOD] This channel records nothing — no browser recording'); return; }
    if (st && st.server) {
        ss.vodServerRecording = true; ss.vodAsk = 'done';
        _bcRecOffer(streamId, null);
        if (ss.vodDevice) { ss.vodDevice = false; uploadVodRecording(streamId, { finalizeStream: false }).catch(() => {}); console.log('[VOD] The server records this stream again — this device stops'); }
        else console.log('[VOD] Server-side recording active — no browser recording');
        return;
    }
    // Not recording yet, or no answer: ask again. An unanswered question is never a reason to encode twice on a phone
    // (it used to start the browser's recorder at once).
    if (attempt + 1 < VOD_ASK_TRIES) { setTimeout(() => _vodAskServer(streamId, attempt + 1), VOD_ASK_EVERY_MS); return; }
    ss.vodAsk = 'done';
    if (!ss.vodDevice && !ss.vodOfferDismissed) { _bcRecOffer(streamId, 'offer'); console.log('[VOD] The server is not recording this stream — offering this device'); }
    clearTimeout(ss._vodWatch);
    ss._vodWatch = setTimeout(() => _vodAskServer(streamId, VOD_ASK_TRIES - 1), VOD_WATCH_EVERY_MS);
}

/**
 * The offer to save the stream on this device, shown only while the server is not recording it: 'offer' asks, 'saving'
 * says it is and can stop, null takes it away.
 */
function _bcRecOffer(streamId, mode) {
    const ss = getStreamState(streamId);
    let card = document.getElementById('bc-rec-offer');
    if (!mode || !ss || streamId !== broadcastState.activeStreamId) { if (card) { card.remove(); _bcNotesTidy(); } return; }
    const box = _bcNotes(true);
    if (!box) return;
    if (!card) {
        card = document.createElement('div');
        card.id = 'bc-rec-offer';
        card.className = 'bc-light-note bc-rec-offer';
        card.setAttribute('role', 'status');
        box.append(card);
    }
    const here = isMobileBroadcaster() ? 'this phone' : 'this computer';
    const icon = document.createElement('i'); icon.setAttribute('aria-hidden', 'true');
    const words = document.createElement('div'); words.className = 'bc-rec-words';
    const acts = document.createElement('div'); acts.className = 'bc-rec-acts';
    const button = (text, cls, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = text; b.addEventListener('click', fn); return b; };
    card.dataset.state = mode;
    if (mode === 'offer') {
        icon.className = 'fa-solid fa-hard-drive';
        const head = document.createElement('b'); head.textContent = 'This stream isn\u2019t being saved';
        const sub = document.createElement('span'); sub.textContent = `Our server can\u2019t record it right now. Save it on ${here} instead? It uses more battery while you\u2019re live.`;
        acts.append(
            button(`Save on ${here}`, 'bc-rec-yes', () => _vodDeviceSave(streamId)),
            button('Not now', 'bc-rec-no', () => { ss.vodOfferDismissed = true; _bcRecOffer(streamId, null); }));
        words.append(head, sub, acts);
    } else {
        icon.className = 'fa-solid fa-circle-dot';
        const sub = document.createElement('span'); sub.textContent = `Saving on ${here} until our server can again.`;
        acts.append(button('Stop', 'bc-rec-no', () => _vodDeviceStop(streamId)));
        words.append(sub, acts);
    }
    card.replaceChildren(icon, words);
}
function _vodDeviceSave(streamId) {
    const ss = getStreamState(streamId);
    if (!ss || ss.vodServerRecording || ss.vodOff) { _bcRecOffer(streamId, null); return; }
    ss.vodDevice = true;
    startVodRecording(streamId);
    _bcRecOffer(streamId, ss.vodRecorder ? 'saving' : null);
    if (!ss.vodRecorder) { ss.vodDevice = false; if (typeof showToast === 'function') showToast('This browser cannot record the stream.', 'error'); }
}
function _vodDeviceStop(streamId) {
    const ss = getStreamState(streamId);
    if (!ss) return;
    ss.vodDevice = false;
    ss.vodOfferDismissed = true;
    _bcRecOffer(streamId, null);
    uploadVodRecording(streamId, { finalizeStream: false }).catch(() => {});
}

/**
 * Start a fresh MediaRecorder for a stream whose recording the server has to open again (needs-header): only a
 * recorder's first slice carries the WebM header, so the pending slices are dropped and the next upload starts a
 * playable file.
 */
function restartVodRecording(streamId) {
    const ss = getStreamState(streamId);
    if (!ss) return;
    const old = ss.vodRecorder;
    ss.vodRecorder = null;
    ss.vodChunks = [];
    if (old && old.state !== 'inactive') { try { old.stop(); } catch {} }
    console.log('[VOD] Restarting the browser recorder so the next slice starts a new file');
    startVodRecording(streamId);
}

/**
 * Upload the next pending VOD chunk to the server.
 * Sequential — only one upload at a time per stream to maintain chunk order.
 */
async function uploadVodChunk(streamId) {
    const ss = getStreamState(streamId);
    if (!ss || ss.vodUploading || !ss.vodChunks.length || !ss.streamData) return;

    ss.vodUploading = true;
    try {
        // Drain all pending chunks into one blob for this upload
        const blob = new Blob(ss.vodChunks.splice(0), { type: 'video/webm' });
        if (blob.size < 100) { ss.vodUploading = false; return; }

        const fd = new FormData();
        fd.append('chunk', blob, `chunk-${streamId}-${Date.now()}.webm`);
        fd.append('segmentId', String(ss.vodSegmentId || 1));

        const resp = await fetch(`/api/vods/stream/${ss.streamData.id}/chunk`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: fd,
        });

        if (resp.ok) {
            const data = await resp.json();
            if (data.vodId) ss.vodId = data.vodId;
            if (data.status === 'server-recording') {
                // The server records this stream itself (Media ingest) — browser chunks are not
                // needed and would only make orphan VOD shells. Stop the local recorder for good.
                ss.vodServerRecording = true;
                ss.vodDevice = false;
                _bcRecOffer(streamId, null);
                ss.vodChunks = [];
                if (ss.vodRecorder && ss.vodRecorder.state !== 'inactive') { try { ss.vodRecorder.stop(); } catch {} }
                ss.vodRecorder = null;
                console.log('[VOD] Server-side recording active — browser chunk upload stopped');
            }
        } else if (resp.status === 403) {
            // Recording is off for this channel (or the stream is not this account's): every later slice would be
            // refused too, so the recorder stops instead of encoding and uploading for the rest of the stream.
            ss.vodOff = true;
            ss.vodChunks = [];
            const old = ss.vodRecorder; ss.vodRecorder = null;
            if (old && old.state !== 'inactive') { try { old.stop(); } catch {} }
            console.log('[VOD] The server refuses this recording — browser recording stopped');
        } else if (resp.status === 409) {
            const data = await resp.json().catch(() => ({}));
            if (data.status === 'stream-ended') {
                // The server ended this stream: nothing more to record, and no new VOD should start from it.
                ss.vodChunks = [];
                const old = ss.vodRecorder; ss.vodRecorder = null;
                if (old && old.state !== 'inactive') { try { old.stop(); } catch {} }
                console.log('[VOD] The stream has ended on the server — browser recording stopped');
            } else if (data.status === 'needs-header') {
                restartVodRecording(streamId);
            }
        } else {
            console.warn('[VOD] Chunk upload HTTP error:', resp.status);
        }
    } catch (err) {
        console.warn('[VOD] Chunk upload failed:', err.message);
    }
    ss.vodUploading = false;

    // If more chunks arrived while we were uploading, flush again
    if (ss.vodChunks.length > 0) uploadVodChunk(streamId);
}

/**
 * Stop recording and finalize the VOD.
 * Flushes remaining chunks and tells the server to remux for seeking.
 */
async function uploadVodRecording(streamId, { finalizeStream = true } = {}) {
    const ss = getStreamState(streamId);
    if (!ss) return;

    // Stop the MediaRecorder (triggers final ondataavailable)
    if (ss.vodRecorder && ss.vodRecorder.state !== 'inactive') {
        try { ss.vodRecorder.stop(); } catch {}
        await new Promise(r => setTimeout(r, 500)); // wait for final chunk
    }

    // Flush any remaining chunks
    if (ss.vodChunks && ss.vodChunks.length > 0) {
        await uploadVodChunk(streamId);
        // Wait for upload to complete
        let retries = 0;
        while (ss.vodUploading && retries++ < 20) await new Promise(r => setTimeout(r, 300));
    }

    // Tell server to finalize (remux for seeking, update duration)
    if (finalizeStream && ss.streamData && !ss.vodFinalized) {
        ss.vodFinalized = true;
        try {
            await fetch(`/api/vods/stream/${ss.streamData.id}/finalize`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${localStorage.getItem('token')}`,
                    'Content-Type': 'application/json',
                },
            });
            console.log('[VOD] Finalized for stream', streamId);
        } catch (err) {
            console.warn('[VOD] Finalize request failed (server will auto-finalize):', err.message);
        }
    }

    ss.vodChunks = [];
    ss.vodRecorder = null;
    if (finalizeStream) ss.vodSegmentId = 0;
}

// Upload last chunk on page unload as best-effort
if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => {
        for (const [streamId, ss] of broadcastState.streams) {
            if (ss.vodChunks && ss.vodChunks.length > 0 && ss.streamData) {
                // Use sendBeacon for reliable last-chance upload
                const blob = new Blob(ss.vodChunks.splice(0), { type: 'video/webm' });
                if (blob.size > 100) {
                    const fd = new FormData();
                    fd.append('chunk', blob, `chunk-${streamId}-final.webm`);
                    fd.append('segmentId', String(ss.vodSegmentId || 1));
                    navigator.sendBeacon(`/api/vods/stream/${ss.streamData.id}/chunk?token=${localStorage.getItem('token')}`, fd);
                }
            }
        }
    });
}

/* ── Per-Stream Media Capture ────────────────────────────────── */

const BROADCAST_RES_SIZES = { '360': { w: 640, h: 360 }, '480': { w: 854, h: 480 }, '720': { w: 1280, h: 720 }, '1080': { w: 1920, h: 1080 }, '1440': { w: 2560, h: 1440 } };

/**
 * Apply the quality settings to a live broadcast without restarting it (the phone studio's Video quality): the camera
 * is asked for the new size and frame rate, and the encoder for the new limits. Returns what is sent now.
 */
async function applyBroadcastQuality(streamId = broadcastState.activeStreamId) {
    const ss = getStreamState(streamId);
    if (!ss || !ss.localStream) return null;
    const s = broadcastState.settings;
    const res = BROADCAST_RES_SIZES[getBroadcastResolution()] || BROADCAST_RES_SIZES['720'];
    const fps = getBroadcastFrameRate();
    const track = ss.localStream.getVideoTracks()[0];
    // A screen share and the audio-only card keep their own capture.
    if (track && !s.screenShare && !s.micOnly && typeof track.applyConstraints === 'function') {
        try { await track.applyConstraints({ width: { ideal: res.w }, height: { ideal: res.h }, frameRate: { ideal: fps } }); }
        catch (err) { console.warn('[Broadcast] The camera kept its size:', err.message || err); }
    }
    const state = _sfuProduceStates.get(streamId);
    if (state && state.videoProducer && typeof state.videoProducer.setRtpEncodingParameters === 'function') {
        try { await state.videoProducer.setRtpEncodingParameters({ maxBitrate: getTargetVideoBitrate(), maxFramerate: fps }); }
        catch (err) { console.warn('[Broadcast] The encoder kept its limits:', err.message || err); }
    }
    return broadcastVideoInfo(streamId);
}

/** What the broadcast's video is now: the camera's size and frame rate, and the codec viewers get. */
function broadcastVideoInfo(streamId = broadcastState.activeStreamId) {
    const ss = getStreamState(streamId);
    const track = ss && ss.localStream ? ss.localStream.getVideoTracks()[0] : null;
    const set = track && track.getSettings ? track.getSettings() : {};
    const state = _sfuProduceStates.get(streamId);
    const mime = state && state.videoProducer && state.videoProducer.rtpParameters && state.videoProducer.rtpParameters.codecs && state.videoProducer.rtpParameters.codecs[0] ? state.videoProducer.rtpParameters.codecs[0].mimeType : '';
    return {
        width: set.width || 0, height: set.height || 0, fps: Math.round(set.frameRate || 0),
        codec: mime ? (/h264/i.test(mime) ? 'H.264' : mime.split('/')[1]) : '',
    };
}

/**
 * Build getDisplayMedia() constraints from the user's screen share settings.
 * Modular helper — each constraint is independent so partial browser support is fine.
 * @param {object} [resolution] - {w, h} — video resolution to request
 * @returns {MediaStreamConstraints}
 */
function _buildDisplayMediaConstraints(resolution) {
    const s = broadcastState.settings;
    const res = resolution || { w: 1280, h: 720 };

    const videoConstraints = {
        width: { ideal: res.w },
        height: { ideal: res.h },
        frameRate: { ideal: getBroadcastFrameRate() },
    };

    // Display surface preference: which type of source the picker should prefer
    // 'auto' = let browser decide (no constraint), 'monitor'|'window'|'browser' = hint
    if (s.screenCaptureSource && s.screenCaptureSource !== 'auto') {
        videoConstraints.displaySurface = s.screenCaptureSource;
    }

    // Audio: system/tab audio capture
    let audioConstraint = true; // default: request audio
    if (s.screenSystemAudio === 'exclude') {
        audioConstraint = false;
    } else if (s.screenSystemAudio === 'include') {
        // Some browsers support systemAudio constraint on the top-level
        audioConstraint = { systemAudio: 'include' };
    }
    // 'auto' leaves it as `true` (let browser decide)

    const constraints = { video: videoConstraints, audio: audioConstraint };

    // Self browser surface: whether the current tab appears in the picker
    // 'exclude' prevents accidentally capturing your own broadcast page
    if (s.screenSelfBrowser === 'exclude') {
        constraints.selfBrowserSurface = 'exclude';
    } else if (s.screenSelfBrowser === 'include') {
        constraints.selfBrowserSurface = 'include';
    }

    // Surface switching: allow changing the shared surface while live (browser support varies)
    if (s.screenSurfaceSwitching === 'include') {
        constraints.surfaceSwitching = 'include';
    } else if (s.screenSurfaceSwitching === 'exclude') {
        constraints.surfaceSwitching = 'exclude';
    }

    // Prefer current tab (useful for tab capture workflows)
    if (s.screenPreferCurrentTab) {
        constraints.preferCurrentTab = true;
    }

    // Mono audio hint for screen audio (reduces bandwidth)
    if (constraints.audio && typeof constraints.audio === 'object') {
        constraints.audio.channelCount = { ideal: 2 };
    }

    console.log('[Broadcast] Display media constraints:', JSON.stringify(constraints));
    return constraints;
}

/**
 * Is this the browser's final answer, whatever else is asked of the camera? A refusal, an unanswered prompt or no camera
 * API at all: asking again three more ways only delays what the streamer is told (12-13, savita on Android: five go-lives
 * each spent 1 m 45 s on retries while the stream was already "live" with no picture).
 */
function _cameraAnswerIsFinal(err) {
    const name = err && err.name;
    return name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotSupportedError' || name === 'TimeoutError';
}

/**
 * Is the camera busy (another app has it, or it was only just let go)? A combined request is answered the same however
 * it is asked: only the picture and the sound on their own can still open, so those are what is tried next (12-17).
 */
function _cameraAnswerIsBusy(err) {
    const name = err && err.name;
    return name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError';
}

/**
 * Start media capture for a specific stream.
 * @param {number} streamId
 * @param {object} [opts] - Optional device overrides
 * @param {string} [opts.cameraId] - Camera device ID (overrides global setting)
 * @param {string} [opts.audioId] - Audio device ID (overrides global setting)
 */

async function startMediaCapture(streamId, opts = {}) {
    const ss = getStreamState(streamId);
    if (!ss) return;
    await captureMediaInto(ss, opts);
    wireMediaCapture(streamId);
}

/**
 * Open the camera or the screen into `ss` (`ss.localStream`, and what goes with it: the screen, the microphone, the
 * mixer). Nothing here needs the stream's row on the server: going live opens the picture first and makes the stream
 * only once there is one to send (12-17, the X8 audit: 15 streams in a week were rows with no media at all, some of
 * them live for 1 m 48 s while viewers waited for a broadcaster who never came).
 */
async function captureMediaInto(ss, opts = {}) {
    const s = broadcastState.settings;
    const soundOnly = !!opts.soundOnly || !!(ss && ss._soundOnly);   // the streamer's own choice stays with the stream
    const forceCamera = opts.cameraId || s.forceCamera;
    const forceAudio = (opts.skipMic) ? null : (opts.audioId || s.forceAudio);
    const res = BROADCAST_RES_SIZES[getBroadcastResolution()] || BROADCAST_RES_SIZES['720'];
    let videoConstraints, audioConstraints;

    // Phones and tablets cannot capture their screen (no getDisplayMedia): a screen-mode slot opened
    // there broadcasts the camera instead of failing to start. The slot keeps its mode (browser_mode
    // puts screen sharing back on the next time it goes live from a computer).
    if (s.screenShare && !navigator.mediaDevices?.getDisplayMedia) {
        s.screenShare = false;
        if (typeof _syncScreenShareUI === 'function') _syncScreenShareUI();
        toast('This browser cannot share its screen, so your camera is broadcast instead', 'warning');
    }

    if (s.screenShare) {
        // Stop any previous composite resources
        _cleanupComposite(ss);

        const displayConstraints = _buildDisplayMediaConstraints(res);
        let screenStream;
        // This tab may be what gets shared: the help notices leave the chat before the picker opens (dashboard-help-notices.js).
        // `ask` pairs this ask with its answer; the answer hands the shared stream over (`ss` may be no stream's yet: goLive's pending).
        const ask = {};
        const asking = (on, stream) => { try { document.dispatchEvent(new CustomEvent('ov:display-capture', { detail: { asking: on, ask, stream } })); } catch { /* */ } };
        asking(true);
        try {
            screenStream = await navigator.mediaDevices.getDisplayMedia(displayConstraints);
        } catch (err) {
            // Some browsers don't support all constraint keys — retry with minimal constraints
            if (err.name === 'TypeError' || err.name === 'OverconstrainedError') {
                console.warn('[Broadcast] getDisplayMedia constraints not fully supported, retrying with minimal:', err.message);
                screenStream = await navigator.mediaDevices.getDisplayMedia({
                    video: { width: { ideal: res.w }, height: { ideal: res.h }, frameRate: { ideal: getBroadcastFrameRate() } },
                    audio: s.screenSystemAudio !== 'exclude',
                }).catch((e) => { asking(false); throw e; });
            } else {
                asking(false);
                throw err; // permission denied, user cancelled, etc — let caller handle
            }
        }
        ss._screenStream = screenStream;
        asking(false, screenStream);   // from here its live track says it
        // Remembered per track, so what is black is said as a screen share whatever the setting says later.
        screenStream.getVideoTracks().forEach(_bcMarkScreenTrack);

        // Handle user cancelling screen share picker (track ended immediately)
        const screenTrack = screenStream.getVideoTracks()[0];
        if (screenTrack) {
            screenTrack.addEventListener('ended', () => {
                // User clicked "Stop sharing" in browser UI — switch back to camera
                if (broadcastState.settings.screenShare && !ss._suppressRecovery) {
                    console.log('[Broadcast] Screen share ended by user/OS — switching back to camera');
                    broadcastState.settings.screenShare = false; saveBroadcastSettings();
                    _syncScreenShareUI();
                    _syncScreenShareLiveControls(ss);
                    // Re-acquire camera
                    const sid = broadcastState.activeStreamId;
                    if (sid && ss === getStreamState(sid)) {
                        ss._suppressRecovery = true;
                        _cleanupComposite(ss);
                        startMediaCapture(sid).then(() => {
                            _replaceAllViewerTracks(sid);
                            startVodRecording(sid);
                            ss._suppressRecovery = false;
                        }).catch(() => { ss._suppressRecovery = false; });
                    }
                }
            }, { once: true });
        }

        // Get mic audio separately (unless skipped). Desktop audio comes from getDisplayMedia.
        let micStream = null;
        let relaxedMic = false;
        if (forceAudio !== null) {
            audioConstraints = buildAudioConstraints(s, forceAudio); // uses exact for explicit devices
            try {
                micStream = await _getUserMediaWithTimeout({ audio: audioConstraints, video: false });
            } catch (micErr) {
                // Exact constraint rejected — retry soft
                if ((micErr.name === 'OverconstrainedError' || micErr.name === 'NotFoundError') && forceAudio && forceAudio !== 'default') {
                    try {
                        const softAudio = buildAudioConstraints(s, forceAudio, { soft: true });
                        micStream = await _getUserMediaWithTimeout({ audio: softAudio, video: false });
                        relaxedMic = true;
                    } catch { /* screen sharing can continue without a microphone */ }
                }
            }
        }
        if (micStream) {
            // Own the newly opened mic before diagnostics or Web Audio setup can fail.
            ss._micStream = micStream;
            if (relaxedMic) _warnDeviceMismatch('mic');
            else if (forceAudio && forceAudio !== 'default') {
                const appliedMic = micStream.getAudioTracks()[0]?.getSettings?.().deviceId;
                if (appliedMic && appliedMic !== forceAudio) {
                    console.warn('[Broadcast] Screen share mic mismatch: requested', forceAudio, 'got', appliedMic);
                    _warnDeviceMismatch('mic');
                }
            }
        }
        ss._micEnabled = forceAudio !== null;

        // Always publish the mixer's output, even when only one source exists right now:
        // the mic can be toggled at any point during the stream, and a stable output track
        // is what makes that invisible to the VOD recorder, the SFU producer, the
        // RobotStreamer producer and every viewer connection.
        const screenAudioTracks = screenStream.getAudioTracks();
        _ensureAudioMixer(ss);
        if (screenAudioTracks.length > 0) _mixSetSource(ss, 'desktop', new MediaStream(screenAudioTracks));
        if (micStream) _mixSetSource(ss, 'mic', micStream);
        const finalAudioTrack = _mixOutputTrack(ss);

        // The screen and the sound are in. A camera bubble is added once the stream's row exists, because its own
        // picture-in-picture stream is made from it: captureScreenCameraOverlay(ss, opts), below.
        const combined = new MediaStream();
        screenStream.getVideoTracks().forEach(t => combined.addTrack(t));
        if (finalAudioTrack) combined.addTrack(finalAudioTrack);
        ss.localStream = combined;
        // Without a camera overlay, a camera that was its own stream ends with this one.
        if (!ss._cameraOverlayEnabled && window.OVCamPip) OVCamPip.stop(ss.streamData && ss.streamData.id);
        if (ss._cameraOverlayEnabled && !opts.deferOverlay) await captureScreenCameraOverlay(ss, opts);
    } else {
        // Hoist these so post-capture verification below can see them regardless of
        // which inner branch ran (micOnly / cameraOnly / standard).
        let hasExplicitCamera = forceCamera && forceCamera !== 'default';
        let hasExplicitAudio  = forceAudio  && forceAudio  !== 'default' && forceAudio !== null;
        let _captureFellBack = false;
        // Mic-only and camera-only open their own: a preview handed over at Go live is let go first (12-13).
        if ((s.micOnly || s.cameraOnly || soundOnly) && window._glHandoff) _takeGoLiveHandoff({ hasExplicitCamera: true, forceCamera: null });

        // ── Mic-only mode: audio only, generate a placeholder video canvas ──
        // (also the streamer's own choice, "go live with sound only", when the camera could not be opened: it stays with
        // the stream, so that a later re-capture is sound only too)
        if (s.micOnly || soundOnly) {
            audioConstraints = buildAudioConstraints(s, forceAudio);
            try {
                const audioStream = await _getUserMediaWithTimeout({ video: false, audio: audioConstraints });
                // Create a placeholder canvas video track (dark with mic icon)
                const canvas = document.createElement('canvas');
                canvas.width = 640;
                canvas.height = 360;
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#1a1a2e';
                ctx.fillRect(0, 0, 640, 360);
                // The OpenVibe mic glyph (openvibe.design/icons/mic), drawn on its 24-unit grid at 2.5x.
                ctx.save();
                ctx.translate(320 - 30, 160 - 30);
                ctx.scale(2.5, 2.5);
                ctx.strokeStyle = 'rgba(255,255,255,0.15)';
                ctx.lineWidth = 2;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.stroke(new Path2D('M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3Z'));
                ctx.stroke(new Path2D('M5 11a7 7 0 0 0 14 0M12 18v3'));
                ctx.restore();
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.font = '18px sans-serif';
                ctx.fillStyle = 'rgba(255,255,255,0.4)';
                ctx.fillText('Audio Only', 320, 220);
                const canvasStream = canvas.captureStream(1);
                ss.localStream = new MediaStream();
                canvasStream.getVideoTracks().forEach(t => ss.localStream.addTrack(t));
                audioStream.getAudioTracks().forEach(t => ss.localStream.addTrack(t));
                ss._micOnlyCanvas = canvas;  // keep reference to prevent GC
            } catch (e) {
                console.error('[Broadcast] Mic-only capture failed:', e.message);
                throw e;   // the browser's own error: its name is what the streamer's words are chosen from
            }
        // ── Camera-only mode: video only, no microphone ──
        } else if (s.cameraOnly) {
            videoConstraints = {
                width: { ideal: res.w },
                height: { ideal: res.h },
                frameRate: { ideal: getBroadcastFrameRate() },
            };
            if (hasExplicitCamera) videoConstraints.deviceId = { exact: forceCamera };
            try {
                ss.localStream = await _getUserMediaWithTimeout({ video: videoConstraints, audio: false });
            } catch (e) {
                console.warn('[Broadcast] Camera-only exact constraint failed, trying fallback:', e.message);
                try {
                    ss.localStream = await _getUserMediaWithTimeout({ video: true, audio: false });
                } catch (e2) {
                    throw e2;
                }
            }
        // ── Standard camera + mic mode ──
        } else {
        videoConstraints = {
            width: { ideal: res.w },
            height: { ideal: res.h },
            frameRate: { ideal: getBroadcastFrameRate() },
        };
        // Use exact deviceId for explicit selections so Chrome must use the chosen camera.
        // On exact failure (OverconstrainedError / NotFoundError) we fall back and warn.
        if (hasExplicitCamera) videoConstraints.deviceId = { exact: forceCamera };
        audioConstraints = buildAudioConstraints(s, forceAudio); // uses exact internally
        // The Go live preview's camera and mic, still open, when they are the ones asked for (12-13: reopening a camera the
        // preview had just let go of hung or failed on some phones).
        const handed = _takeGoLiveHandoff({ forceCamera, forceAudio, hasExplicitCamera, hasExplicitAudio });
        if (handed) { ss.localStream = handed; ss._cameraHandedOver = true; }
        const tried = [];   // every answer the browser gave, for the report when nothing opens
        if (!ss.localStream) try {
            ss.localStream = await _getUserMediaWithTimeout({ video: videoConstraints, audio: audioConstraints });
        } catch (firstErr) {
            tried.push(firstErr);
            if (_cameraAnswerIsFinal(firstErr)) throw firstErr;
            // If exact constraint was the cause (OverconstrainedError / NotFoundError), relax and warn
            const isExactFail = firstErr.name === 'OverconstrainedError' || firstErr.name === 'NotFoundError';
            if (isExactFail && (hasExplicitCamera || hasExplicitAudio)) {
                console.warn('[Broadcast] Exact device constraint rejected, relaxing:', firstErr.message);
                _captureFellBack = true;
                // Retry with soft (ideal) constraints for the selected devices
                const softVideo = { ...videoConstraints };
                if (hasExplicitCamera) softVideo.deviceId = forceCamera; // soft
                const softAudio = buildAudioConstraints(s, forceAudio, { soft: true });
                try {
                    ss.localStream = await _getUserMediaWithTimeout({ video: softVideo, audio: softAudio });
                } catch (softErr) {
                    tried.push(softErr);
                    if (_cameraAnswerIsFinal(softErr)) throw softErr;   // the prompt can come on the retry: that is the answer
                }
            }
            // A busy camera answers a combined request the same however it is asked: go straight to the picture and the
            // sound on their own (12-17).
            if (!ss.localStream && !_cameraAnswerIsBusy(tried[tried.length - 1])) {
                // Fallback 1: drop deviceId, use facingMode (common mobile fix)
                console.warn('[Broadcast] getUserMedia failed, trying facingMode fallback:', firstErr.message);
                try {
                    const fallbackVideo = { facingMode: 'user', width: { ideal: res.w }, height: { ideal: res.h } };
                    const fallbackAudio = buildAudioConstraints(s, 'default', { soft: true });
                    ss.localStream = await _getUserMediaWithTimeout({ video: fallbackVideo, audio: fallbackAudio });
                } catch (secondErr) {
                    tried.push(secondErr);
                    if (_cameraAnswerIsFinal(secondErr)) throw secondErr;
                    // Fallback 2: bare minimum — any camera, any microphone, heard as chosen
                    console.warn('[Broadcast] facingMode fallback failed, trying bare minimum:', secondErr.message);
                    try {
                        ss.localStream = await _getUserMediaWithTimeout({ video: true, audio: _bcSoundWishes(s) });
                    } catch (thirdErr) {
                        tried.push(thirdErr);
                        if (_cameraAnswerIsFinal(thirdErr)) throw thirdErr;
                    }
                }
            }
            if (!ss.localStream) {
                // Fallback 3: video and audio separately
                console.warn('[Broadcast] Combined capture failed, trying separate:', tried[tried.length - 1].message);
                let vStream = null, aStream = null, lastErr = tried[tried.length - 1];
                try { vStream = await _getUserMediaWithTimeout({ video: true }); } catch (e) { lastErr = e; tried.push(e); }
                try { aStream = await _getUserMediaWithTimeout({ audio: _bcSoundWishes(s) }); } catch (e) { lastErr = e; tried.push(e); }
                // The browser's own reasons ride along (12-13: the report said only "Could not access any camera"),
                // and the words people see follow the real one (blocked, busy, not found).
                if (!vStream && !aStream) throw Object.assign(new Error('Could not access any camera or microphone'), {
                    name: (lastErr && lastErr.name) || 'Error',
                    causes: tried.filter(Boolean).map((e) => `${e.name || 'Error'}: ${String(e.message || '').slice(0, 120)}`),
                });
                ss.localStream = new MediaStream();
                if (vStream) vStream.getTracks().forEach(t => ss.localStream.addTrack(t));
                if (aStream) aStream.getTracks().forEach(t => ss.localStream.addTrack(t));
            }
        }
        } // end standard camera+mic mode

        // Post-capture device verification — detect if browser silently used a different device
        if (ss.localStream) {
            const vt = ss.localStream.getVideoTracks()[0];
            const at = ss.localStream.getAudioTracks()[0];
            if (vt && hasExplicitCamera) {
                const appliedCam = vt.getSettings?.().deviceId;
                if (appliedCam && appliedCam !== forceCamera) {
                    console.warn('[Broadcast] Camera mismatch: requested', forceCamera, 'got', appliedCam);
                    _warnDeviceMismatch('camera');
                } else if (_captureFellBack) {
                    console.warn('[Broadcast] Camera constraint was relaxed — browser may not have used the selected camera.');
                    _warnDeviceMismatch('camera');
                }
            }
            if (at && hasExplicitAudio) {
                const appliedMic = at.getSettings?.().deviceId;
                if (appliedMic && appliedMic !== forceAudio) {
                    console.warn('[Broadcast] Mic mismatch: requested', forceAudio, 'got', appliedMic);
                    _warnDeviceMismatch('mic');
                } else if (_captureFellBack) {
                    console.warn('[Broadcast] Audio constraint was relaxed — browser may not have used the selected mic.');
                    _warnDeviceMismatch('mic');
                }
            }
        }
    }
}

/**
 * The camera on a screen share: a stream of its own (broadcast-cam-pip.js) or drawn into the picture. The screen goes
 * out alone when the camera cannot be opened, and the streamer is told.
 */
async function captureScreenCameraOverlay(ss, opts = {}) {
    const forceCamera = opts.cameraId || broadcastState.settings.forceCamera;
    const res = BROADCAST_RES_SIZES[getBroadcastResolution()] || BROADCAST_RES_SIZES['720'];
    const screenStream = ss._screenStream;
    const screenTrack = screenStream?.getVideoTracks()[0];
    const current = () => !!screenTrack && screenTrack.readyState === 'live' && ss._screenStream === screenStream
        && (!opts.isCurrent || opts.isCurrent());
    if (!current()) return false;

    let camStream, failure;
    try {
        const camConstraints = { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: getBroadcastFrameRate() } };
        if (forceCamera && forceCamera !== 'default') camConstraints.deviceId = { exact: forceCamera };
        camStream = await _getUserMediaWithTimeout({ video: camConstraints, audio: false });
    } catch (err) {
        failure = err;
        if (current() && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError') && forceCamera && forceCamera !== 'default') {
            try {
                const softCam = { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: getBroadcastFrameRate() }, deviceId: forceCamera };
                camStream = await _getUserMediaWithTimeout({ video: softCam, audio: false });
                if (current()) _warnDeviceMismatch('camera');
            } catch (softErr) { failure = softErr; }
        }
    }
    const releaseCamera = () => camStream?.getTracks().forEach(t => t.stop());
    if (!current()) { releaseCamera(); return false; }
    if (camStream?.getVideoTracks()[0]?.readyState !== 'live') {
        releaseCamera();
        ss._cameraOverlayEnabled = false;
        toast(`${_deviceProblemWords(failure || { name: 'NotFoundError' }, 'camera_only')} Your screen share is still live.`, 'warning');
        return false;
    }

    const pip = window.OVCamPip;
    if (pip && pip.wanted(ss)) {
        const prepared = await Promise.resolve().then(() => pip.prepare(ss)).catch(() => false);
        if (!current()) {
            if (prepared) pip.stop(ss.streamData?.id);
            releaseCamera();
            return false;
        }
        if (prepared) {
            // This camera owns its own stream. The screen and its audio/recorder have not changed.
            const publish = async () => {
                try {
                    const started = await pip.start(ss, camStream, { reportFailure: false });
                    if (started && current()) return true;
                    if (started) pip.stop(ss.streamData?.id);
                } catch (err) {
                    pip.stop(ss.streamData?.id);
                    console.warn('[Broadcast] Camera overlay did not publish:', err);
                }
                releaseCamera();
                if (current()) {
                    toast('The camera overlay could not go live. Your screen share is still live.', 'warning');
                    ss._cameraOverlayEnabled = false;
                    if (!opts.isCurrent && ss === getActiveStreamState()) _syncScreenShareLiveControls(ss);
                }
                return false;
            };
            // Starting a whole broadcast must not wait on the optional camera's own transport.
            if (!opts.isCurrent) { publish(); return true; }
            return await publish();
        }
    }

    ss._cameraOverlayStream = camStream;
    try {
        _startPipComposite(ss, screenStream, screenTrack, camStream, _mixOutputTrack(ss), res);
        return true;
    } catch (err) {
        _cleanupCameraOverlay(ss);
        ss._cameraOverlayEnabled = false;
        console.warn('[Broadcast] Camera overlay could not be drawn:', err);
        toast('The camera overlay could not be added. Your screen share is still live.', 'warning');
        return false;
    }
}

/** Wire what captureMediaInto opened to the stream that now exists: gain, recovery, the frame watchdog, the preview. */
function wireMediaCapture(streamId) {
    const ss = getStreamState(streamId);
    if (!ss) return;
    optimizeOutgoingStream(streamId);
    applyManualGain(streamId);
    // A camera or microphone opened again (a recovery) starts on: the stream's own Mic and Camera off hold on it before
    // it is recorded or sent (plan 71).
    _bcHoldSwitches(ss);
    attachLocalStreamRecoveryHandlers(streamId);
    startTrackKeepalive(streamId);

    // Only attach to preview if this is the active stream
    if (broadcastState.activeStreamId === streamId) {
        const preview = document.getElementById('bc-video-preview');
        if (preview) { preview.srcObject = ss.localStream; preview.muted = true; preview.play().catch(() => {}); }
        const ph = document.getElementById('bc-video-placeholder'); if (ph) ph.style.display = 'none';

        // Detect vertical video and add class for responsive mobile layout
        _detectBroadcastVerticalPreview(ss.localStream);

        // Listen for video dimension changes (e.g., device rotation mid-stream)
        if (preview) {
            preview.addEventListener('resize', () => _detectBroadcastVerticalPreview(ss.localStream));
        }
    }
    updateBroadcastMobileChatFab();
}

/** A fresh video sink proves a frame reached playback; track state and metadata alone do not. */
function _bcProbeHasFrame(probe) {
    return !!(probe && probe.readyState >= 2 && probe.videoWidth > 0 && probe.videoHeight > 0);
}

function _bcCloseFrameProbe(probe) {
    if (!probe) return;
    try { probe.pause(); } catch { /* */ }
    probe.srcObject = null;   // the capture stream owns the track; do not stop it on a successful probe
    probe.remove();
}

function _bcOpenFrameProbe(track) {
    let probe = null;
    try {
        probe = document.createElement('video');
        probe.muted = true;
        probe.playsInline = true;
        probe.setAttribute('aria-hidden', 'true');
        probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
        // Attach the same track to a muted inline sink, not a second camera or screen capture.
        probe.srcObject = new MediaStream([track]);
        document.body.append(probe);
        probe.play()?.catch(() => {});   // a refused play still takes the same bounded readiness path
        return probe;
    } catch {
        _bcCloseFrameProbe(probe);
        return null;
    }
}

function _bcTrackHasFrames(track, probe, timeoutMs = 3000) {
    if (!probe) return Promise.resolve(false);
    return new Promise((resolve) => {
        let timer, poll;
        const finish = (result) => {
            clearTimeout(timer); clearInterval(poll);
            resolve(result);
        };
        function check() {
            if (track.readyState !== 'live') return finish(false);
            // HAVE_CURRENT_DATA (not HAVE_METADATA) means a frame can be read from this playback sink.
            if (!track.muted && track.enabled !== false && _bcProbeHasFrame(probe)) finish(true);
        }
        poll = setInterval(check, 80);
        timer = setTimeout(() => finish(false), timeoutMs);
        check();
    });
}

/**
 * What the camera or the screen really gives, once it is open: 'ok', or why there is no picture to send.
 *   'sound-only'  no camera track, the microphone works
 *   'ended'       the track ended (the screen share was stopped, the camera was taken)
 *   'no-frames'   a track, but not one frame since it opened (a busy camera, a window that is hidden)
 *   'black'       frames, all of them black (a covered lens, a virtual camera that is off)
 *   'no-sound'    the microphone was the one asked for (an audio-only stream), and there is none
 * A browser that cannot say (no frame to read) is never called black.
 */
async function _bcMediaVerdict(ss, { framesMs = 3000 } = {}) {
    const stream = ss && ss.localStream;
    const video = stream && stream.getVideoTracks()[0];
    const audio = stream && stream.getAudioTracks()[0];
    const live = (t) => !!t && t.readyState === 'live';
    if (broadcastState.settings.micOnly || ss._soundOnly) return live(audio) ? 'ok' : 'no-sound';
    if (!video) return live(audio) ? 'sound-only' : 'nothing';
    if (!live(video)) return 'ended';
    const probe = _bcOpenFrameProbe(video);
    try {
        if (!await _bcTrackHasFrames(video, probe, framesMs)) return live(video) ? 'no-frames' : 'ended';
        if (broadcastState.settings.screenShare) return 'ok';
        // Early camera frames may be dark; only diagnose black if three samples half a second apart agree.
        for (let i = 0; i < 3; i++) {
            if (!live(video)) return 'ended';
            if (video.muted || !_bcProbeHasFrame(probe)) return 'no-frames';
            const seen = _bcVideoLuma(probe);
            if (seen == null || _bcLightOf(seen) !== 'black') return 'ok';
            if (i < 2) await new Promise((r) => setTimeout(r, 500));
        }
        return 'black';
    } finally {
        _bcCloseFrameProbe(probe);
    }
}

/** Did the streamer already say what to do about it? 'no-picture' accepts a confirmed black camera frame, never a missing frame. */
function _bcVerdictAccepted(verdict, accept) {
    if (verdict === 'ok') return true;
    return accept === 'no-picture' && verdict === 'black';
}

/** Let go of whatever captureMediaInto opened, with no stream to clean up: every track stopped, the mixer closed. */
function _releaseCapture(ss) {
    if (!ss) return;
    ss._suppressRecovery = true;
    try { _cleanupComposite(ss); } catch { /* */ }
    for (const stream of [ss.localStream, ss._screenStream, ss._micStream, ss._cameraOverlayStream]) {
        try { stream && stream.getTracks().forEach((t) => t.stop()); } catch { /* */ }
    }
    try { _teardownAudioMixer(ss); } catch { /* */ }
    ss.localStream = null; ss._screenStream = null; ss._micStream = null; ss._cameraOverlayStream = null;
}

/** What going live opens: 'screen', 'camera', 'camera_only' or 'mic_only' (the streamer's own choice, "sound only"). */
function _goLiveCaptureMode(accept = null) {
    const s = broadcastState.settings;
    if (s.screenShare) return 'screen';
    if (s.micOnly || accept === 'sound-only') return 'mic_only';
    if (s.cameraOnly) return 'camera_only';
    return 'camera';
}

/** Press Go Live again, with the streamer's choice: nothing (try again), 'sound-only' or 'no-picture'. */
function _goLiveAgain(accept = null) {
    if (typeof goLiveFromWorkspace === 'function') return goLiveFromWorkspace(accept || undefined);
    return createNewStream(accept);
}

/**
 * The camera or the screen gave nothing at Go live: say what happened and what can be pressed, and report it. No stream
 * was made, so there is nothing to end. The words for a browser's own refusal are OVCapture's (explain); the ones for
 * a camera or screen that opened and gave nothing are here. `mode` is what was asked for ('screen', 'camera',
 * 'camera_only' or 'mic_only'): a go-live that asked for no camera is never told to pick another one.
 */
function _goLiveMediaProblem({ error = null, verdict = null, mode = 'camera', sound = false }) {
    const screen = mode === 'screen';
    const camera = mode === 'camera' || mode === 'camera_only';
    const again = (label) => ({ label, primary: true, run: () => _goLiveAgain(null) });
    const otherCamera = { label: 'Pick another camera', run: () => { if (typeof _glPreviewControl === 'function') _glPreviewControl('lens'); } };
    const otherWays = { label: 'Use a screen or an app instead', run: () => { if (typeof _glOtherWays === 'function') _glOtherWays(); } };
    const soundOnly = { label: 'Go live with sound only', run: () => _goLiveAgain('sound-only') };
    const anyway = { label: 'Go live anyway', run: () => _goLiveAgain('no-picture') };
    let fix = null;
    let actions = [];
    let preflight;   // how the "nothing is ready to send yet" line ends, when it is not the usual words
    if (error) {
        const instead = screen ? '' : (typeof GL_SCREEN_INSTEAD === 'string' ? GL_SCREEN_INSTEAD : '');
        fix = window.OVCapture && typeof OVCapture.explain === 'function'
            ? OVCapture.explain(error, mode, { instead })
            : { title: _goLiveErrorWords(error), steps: ['Then press Go Live again.'] };
        actions = screen ? [again('Pick a screen or window again')] : camera ? [again('Try again'), otherCamera, otherWays] : [again('Try again'), otherWays];
        if (screen) preflight = 'Press Go Live again to pick a screen or window.';
    } else if (screen) {
        if (verdict === 'no-frames') {
            fix = { title: 'The screen you picked is not sending a picture', steps: ['A window that is minimised or hidden may send nothing. Pick it again and keep it open until its picture arrives.'] };
            actions = [again('Pick a screen or window again')];
            preflight = 'Press Go Live again to pick another window.';
        } else {
            fix = { title: 'Screen sharing stopped before the stream started', steps: ['Press Pick a screen or window again, choose what to share, then press Share.'] };
            actions = [again('Pick a screen or window again')];
            preflight = 'Press Go Live again to pick a screen or window.';
        }
    } else if (verdict === 'sound-only') {
        fix = { title: 'Your camera did not start, but your microphone is on', steps: ['Close anything else that uses the camera (a call, the Camera app, another tab), or open its cover.', 'Then press Try again.', 'Or go live with sound only: viewers hear you and see an Audio Only card.'] };
        actions = [again('Try again'), otherCamera, soundOnly, otherWays];
        preflight = 'Press Try again above, or go live with sound only.';
    } else if (verdict === 'ended' || verdict === 'no-frames') {
        fix = verdict === 'ended'
            ? { title: 'Your camera stopped before the stream started', steps: ['Close anything else that uses the camera, then press Try again.'] }
            : { title: 'Your camera is not sending a picture', steps: ['It opened, but no picture came. Close anything else that uses the camera, or check its cover, then press Try again.'] };
        actions = [again('Try again'), otherCamera, ...(sound ? [soundOnly] : []), otherWays];
        if (sound) preflight = 'Press Try again above, go live with sound only, or use a screen or an app instead.';
    } else if (verdict === 'black') {
        fix = { title: 'Your camera shows only black', steps: ['Check that the lens is not covered and that the camera is switched on.', 'Press Check again, or go live anyway if a black picture is what you want.'] };
        actions = [again('Check again'), otherCamera, anyway];
        preflight = 'Press Check again above, or go live anyway if a black picture is what you want.';
    } else if (verdict === 'no-sound') {
        fix = { title: 'Your microphone did not start', steps: ['Check that the microphone is allowed for this site and that nothing else is using it.', 'Then press Try again.'] };
        actions = [again('Try again'), otherWays];
    } else if (mode === 'camera_only') {
        fix = { title: 'Your camera did not start', steps: ['Close anything else that uses the camera (a call, the Camera app, another tab), or open its cover.', 'Then press Try again.'] };
        actions = [again('Try again'), otherCamera, otherWays];
    } else {
        fix = { title: 'Your camera and microphone did not start', steps: ['Press Try again. Still stuck? Reload this page, or try Chrome or Safari.'] };
        actions = [again('Try again'), otherCamera, otherWays];
    }
    try {
        fetch('/api/streams/diag-log', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: JSON.stringify({
                stream_id: null,
                error_name: verdict ? 'Media' : (error && error.name) || 'Error',
                error_message: verdict || (error && error.message) || '',
                causes: Array.isArray(error && error.causes) ? error.causes.slice(0, 6) : undefined,
                method: broadcastState?.selectedMethod,
                sub: broadcastState?.selectedWebRTCSub,
                browser_source: broadcastState?.selectedBrowserSource,
                ua: navigator.userAgent,
                ..._goLiveDiag(),
            }),
        }).catch(() => {});
    } catch { /* a report never stops anything */ }
    const box = typeof _glShowFix === 'function' ? _glShowFix(fix, { box: 'gl-golive-fix', actions, preflight }) : false;
    const shown = document.getElementById('gl-golive-fix');
    if (shown) shown.scrollIntoView({ behavior: 'smooth', block: 'center' });
    else if (typeof toast === 'function') toast(fix.steps && fix.steps.length ? `${fix.title}. ${fix.steps[0]}` : fix.title, 'error');
    return box;
}

/**
 * How the microphone hears, as the person set it: the room as it is, unless they turned a cleaner on. Always said, never
 * left out: a browser that is asked for plain sound (`audio: true`) switches its own cleaning on, and an Android phone then
 * goes into call mode (a gate, narrow sound) for the whole stream (12-26, @Maticus: the preview's microphone went live
 * that way, and only leaving the page and coming back brought the good sound). Wishes, not demands: no phone refuses them.
 */
function _bcSoundWishes(s = broadcastState.settings) {
    return { autoGainControl: !!s.autoGain, echoCancellation: !!s.echoCancellation, noiseSuppression: !!s.noiseSuppression };
}

/** One switch for a noisy place (the go-live card's "Cut background noise"): the three cleaners together. */
function _bcSetNoiseCut(on) {
    for (const key of ['autoGain', 'echoCancellation', 'noiseSuppression']) {
        broadcastState.settings[key] = !!on;
        const box = document.getElementById(`bc-${key}`);
        if (box) box.checked = !!on;
    }
    saveBroadcastSettings();
}

function buildAudioConstraints(s, forceAudio, { soft = false } = {}) {
    const audio = {};
    const audioDevice = forceAudio || s.forceAudio;
    // Use exact deviceId for explicit selections so the browser must use the chosen mic.
    // Pass soft:true only for fallback paths where we intentionally relax the constraint.
    if (audioDevice && audioDevice !== 'default') {
        audio.deviceId = soft ? audioDevice : { exact: audioDevice };
    }
    Object.assign(audio, _bcSoundWishes(s));
    if (s.force48kSampleRate) audio.sampleRate = 48000;
    return audio;
}

function applyManualGain(streamId) {
    const ss = getStreamState(streamId);
    if (!broadcastState.settings.manualGainEnabled || !ss || !ss.localStream) return;
    try {
        const audioTrack = ss.localStream.getAudioTracks()[0]; if (!audioTrack) return;
        const ctx = new AudioContext(); const source = ctx.createMediaStreamSource(new MediaStream([audioTrack]));
        const gain = ctx.createGain(); gain.gain.value = broadcastState.settings.manualGain / 100;
        source.connect(gain); const dest = ctx.createMediaStreamDestination(); gain.connect(dest);
        // Mic off moves to the track that goes out (plan 71): the studio's Mute and Unmute work on that one, and a
        // source left off (a mic turned off in the private test) would keep Unmute silent for the whole stream.
        const out = dest.stream.getAudioTracks()[0];
        out.enabled = audioTrack.enabled && !ss._micOff;
        audioTrack.enabled = true;
        ss.localStream.removeTrack(audioTrack); ss.localStream.addTrack(out);
        ss.audioContext = ctx; ss.gainNode = gain;
    } catch (err) { console.warn('[Broadcast] Manual gain failed:', err); }
}

/* ── Multi-Platform Restream Destinations ──────────────────── */

const MARK_BUSY_16 = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span>';
const statusIcon = (icon) => icon === 'busy' ? MARK_BUSY_16 : `<i class="${icon}"></i>`;
const RESTREAM_PLATFORM_META = {
    youtube:       { name: 'YouTube',       icon: 'fa-brands fa-youtube', color: '#ff0000' },
    twitch:        { name: 'Twitch',        icon: 'fa-brands fa-twitch',  color: '#9146ff' },
    kick:          { name: 'Kick',          icon: 'fa-brands fa-kick',     color: '#53fc18' },
    custom:        { name: 'Custom',        icon: 'fa-solid fa-globe',    color: '#888' },
    // RobotStreamer uses WebSocket (not RTMP) so it is NOT a standard RTMP destination.
    // It is listed here so the UI can show its status card and link to its own settings panel.
    robotstreamer: { name: 'RobotStreamer', icon: 'fa-solid fa-robot',    color: '#00bcd4', isRobotStreamer: true },
};

/** Client-side cache of loaded destinations */
let _restreamDestinations = [];
let _restreamDestinationsLoads = 0;
let _restreamStatusPollInterval = null;

/** The slot the restream panel is showing: the active stream's, else the one picked in the form. */
function _restreamPanelSlotId() {
    const activeSS = getActiveStreamState();
    const selectedManagedStream = document.getElementById('bc-managed-stream')?.value;
    return activeSS?.streamData?.managed_stream_id || (selectedManagedStream ? parseInt(selectedManagedStream, 10) : null);
}

/** Load restream destinations from server */
async function loadRestreamDestinations() {
    try {
        // Slot-only, like the server's restream control: a slot lists its own destinations;
        // no slot lists only the unbound (legacy) ones — never the whole account's.
        const managedStreamId = _restreamPanelSlotId() || null;
        const load = ++_restreamDestinationsLoads;
        const url = managedStreamId ? `/restream/destinations?managed_stream_id=${managedStreamId}` : '/restream/destinations';
        const data = await api(url);
        // A slower load overtaken by a newer one, or for a slot the panel has left, is not this slot's list.
        if (load !== _restreamDestinationsLoads || (_restreamPanelSlotId() || null) !== managedStreamId) return;
        _restreamDestinations = (data.destinations || []).filter(d => (d.managed_stream_id || null) === managedStreamId);
    } catch (err) {
        console.warn('[Restream] Failed to load destinations:', err.message);
    }
}

/** The loaded destinations that belong to the slot the panel shows now (none while another slot's list is loaded). */
function _restreamPanelDestinations() {
    const slot = Number(_restreamPanelSlotId()) || null;
    return _restreamDestinations.filter((d) => (Number(d.managed_stream_id) || null) === slot);
}

// An issue belongs to the exact row shown on Go Live, not Studio's selected-slot cache.
function restreamIssueDestination(destId) {
    const slot = Number(_restreamPanelSlotId()) || null;
    return _restreamDestinations.find((d) => Number(d.id) === Number(destId) && (Number(d.managed_stream_id) || null) === slot) || null;
}

/** Start restream for a specific destination */
async function startRestreamDest(destId) {
    let answer = null;
    try {
        const payload = broadcastState.activeStreamId ? { streamId: broadcastState.activeStreamId } : {};
        answer = await api(`/restream/destinations/${destId}/start`, { method: 'POST', body: payload });
        toast('Restream starting…', 'info');
    } catch (err) {
        toast(err.message || 'Failed to start restream', 'error');
    } finally {
        _restreamIntentFence(answer, destId);
    }
    // Poll status immediately
    await pollRestreamStatus();
}

/** Stop restream for a specific destination */
async function stopRestreamDest(destId) {
    let answer = null;
    try {
        answer = await api(`/restream/destinations/${destId}/stop`, { method: 'POST' });
        toast('Restream stopped', 'info');
    } catch (err) {
        toast(err.message || 'Failed to stop restream', 'error');
    } finally {
        _restreamIntentFence(answer, destId, { stopped: !!answer });
    }
    await pollRestreamStatus();
}

/**
 * Poll restream status from the server and update the control panel.
 * Called periodically while streaming.
 */
let _lastRestreamStatuses = {};
/** streamId → server-side RobotStreamer passthrough status (null when no relay session). */
let _lastRsServerStatuses = {};
let _rsSignoffNote = null, _rsSignoffPending = false, _rsSignoffTimer = null;
/** streamId → its slot (null for none), from the same answer; null when the server sent none. */
let _lastRestreamSlots = null;
/** Server clock minus this browser's, so retry countdowns follow the server's clock. */
let _restreamClockSkewMs = 0;
let _restreamPollSent = 0;
/** The answer on screen: when the server read it ({ boot, sample }) and which request it answered (sent). */
let _restreamShown = { boot: 0, sample: 0, sent: 0 };
/** The last Start or Stop: nothing read before it is shown ({ boot, sample } from its answer, else by request). */
let _restreamFloor = { boot: 0, sample: 0, sent: 0 };
/**
 * destId → the last Start or Stop the server confirmed for it ({ kind, attempt, boot, sample, sent }), until a
 * read taken after it is on screen: the row shows that intent, not the read from before it, even when the read the
 * action sends afterwards fails.
 */
let _restreamIntents = {};
/** destId → the newest attempt this page has seen for it (Start's answer or a shown poll), in `_restreamAttemptBoot`. */
let _restreamAttemptFloor = {};
let _restreamAttemptBoot = 0;

/** Whether the server read `a` after the point `b` (both { boot, sample }); null when either has no order. */
function _restreamReadAfter(a, b) {
    if (!(a.boot > 0 && a.sample > 0) || !(b.boot > 0 && b.sample > 0)) return null;
    return a.boot !== b.boot ? a.boot > b.boot : a.sample > b.sample;
}

/**
 * A Start or Stop took effect (or may have): any status read before it describes the earlier attempt, so it is
 * never shown, even when the poll sent after it fails and an older one lands later. Its answer says when the server
 * applied it and which attempt it made; without one (a failed or older server) every request sent before now counts.
 */
function _restreamIntentFence(answer, destId, { stopped = false } = {}) {
    const point = { boot: Number(answer?.boot) || 0, sample: Number(answer?.sample) || 0 };
    // Two actions' answers can land in either order: the floor only ever moves forward.
    const later = _restreamReadAfter(point, _restreamFloor) === false ? _restreamFloor : point;
    _restreamFloor = { boot: later.boot, sample: later.sample, sent: _restreamPollSent + 1 };
    const attempt = Number(answer?.attempt) || 0;
    if (attempt > 0 && _restreamAttemptsFor(point.boot)) {
        _restreamAttemptFloor[Number(destId)] = Math.max(_restreamAttemptFloor[Number(destId)] || 0, attempt);
    }
    // The server confirmed the action (a failed request may not have reached it: it changes no row).
    if (answer) _restreamNoteIntent(answer, destId, stopped ? 'stop' : 'start');
    updateRestreamControlPanel();
}

/**
 * Remember a confirmed Start or Stop as its row's current intent. Its answer can land after a read taken later (that
 * read already shows the outcome) or after a later action on the same row (that one is newer): in either order the
 * newer word stands. With no order from the server, the action answered last wins.
 */
function _restreamNoteIntent(answer, destId, kind) {
    const id = Number(destId);
    const intent = {
        kind, attempt: Number(answer?.attempt) || 0,
        boot: Number(answer?.boot) || 0, sample: Number(answer?.sample) || 0, sent: _restreamPollSent + 1,
    };
    if (_restreamReadAfter(_restreamShown, intent) === true) return;
    const prev = _restreamIntents[id];
    if (prev && _restreamReadAfter(prev, intent) === true) return;
    _restreamIntents[id] = intent;
}

/**
 * The rows' statuses as the panel draws them: each slot's current attempt from the read on screen, except where a
 * confirmed Start or Stop came after that read. A Start shows its own attempt as starting (or the read's status when it
 * is that very attempt); a Start that made no attempt, or a Stop, shows the row idle.
 */
function _restreamRowStatuses(dests) {
    const map = restreamStatusMap(dests, _lastRestreamStatuses, _lastRestreamSlots, _restreamAttemptFloor);
    for (const d of dests || []) {
        const id = Number(d.id);
        const intent = _restreamIntents[id];
        if (!intent) continue;
        const shown = map[id];
        if (intent.kind === 'start' && intent.attempt > 0) {
            if (shown && (Number(shown.attempt) || 0) === intent.attempt) continue;
            // Pending until a read shows this attempt's own result: a Start's answer certifies nothing.
            map[id] = { destId: id, status: 'starting', attempt: intent.attempt };
        } else {
            delete map[id];
        }
    }
    return map;
}

/** The attempt floors belong to one server process: a newer one numbers attempts from 1 again. */
function _restreamAttemptsFor(boot) {
    if (!(boot > 0)) return false;
    if (boot !== _restreamAttemptBoot) { _restreamAttemptFloor = {}; _restreamAttemptBoot = boot; }
    return true;
}

/** The attempts a shown answer puts on screen become their destinations' floors: an older one never comes back. */
function _restreamNoteAttempts(boot, shown) {
    if (!_restreamAttemptsFor(boot)) return;
    for (const [id, s] of Object.entries(shown || {})) {
        const attempt = Number(s.attempt) || 0;
        if (attempt > (_restreamAttemptFloor[id] || 0)) _restreamAttemptFloor[id] = attempt;
    }
}

/** Whether a status answer is newer than what is on screen and than the last Start or Stop. */
function _restreamAnswerIsCurrent(data, sent) {
    const read = { boot: Number(data?.boot) || 0, sample: Number(data?.sample) || 0 };
    // Ordered by when the server read it: a poll sent later can be read earlier (and the reverse).
    const afterShown = _restreamReadAfter(read, _restreamShown);
    if (afterShown === false || (afterShown === null && sent <= _restreamShown.sent)) return false;
    const afterIntent = _restreamReadAfter(read, _restreamFloor);
    if (afterIntent === false || (afterIntent === null && sent < _restreamFloor.sent)) return false;
    return true;
}

async function pollRestreamStatus() {
    const sent = ++_restreamPollSent, action = _rsServerActionVersion;
    try {
        const data = await api('/restream/status');
        // An answer read before the one on screen, or before the Start or Stop the streamer pressed, would put an
        // earlier attempt back on screen: it is dropped.
        if (!_restreamAnswerIsCurrent(data, sent)) return;
        _restreamShown = { boot: Number(data.boot) || 0, sample: Number(data.sample) || 0, sent };
        // This read was taken after every Start and Stop answered so far (older reads are dropped above): it shows
        // their outcome, and the rows follow it again.
        _restreamIntents = {};
        _lastRestreamStatuses = data.statuses || {};
        _lastRestreamSlots = data.slots && typeof data.slots === 'object' ? data.slots : null;
        _restreamClockSkewMs = Number.isFinite(data.serverTime) ? data.serverTime - Date.now() : 0;
        if (_restreamAttemptsFor(_restreamShown.boot)) {
            _restreamNoteAttempts(_restreamShown.boot, restreamStatusMap(_restreamDestinations, _lastRestreamStatuses, _lastRestreamSlots, _restreamAttemptFloor));
        }
        // A RobotStreamer Start or Stop that settled after this poll was sent is newer than its relay state.
        if (action === _rsServerActionVersion) {
            _lastRsServerStatuses = data.robotstreamer || {};
            _rsSignoffNote = typeof data.robotstreamer_signoff === 'string' ? data.robotstreamer_signoff : null;
            _rsSignoffPending = data.robotstreamer_signoff_pending === true;
            const streamId = rsServerStreamIdFor(null);
            if (rsServerPassthrough() && streamId) showRsServerState(streamId, _lastRsServerStatuses[streamId]);
        }
        updateRestreamControlPanel();
        updateRsRestreamSlotUI();
    } catch {
        // Silent — polling failure is non-critical
    }
}

/** Is the RobotStreamer video path the server-side passthrough (true) or the browser publisher? */
function rsServerPassthrough() {
    return !!broadcastState.robotStreamer?.passthrough;
}

/**
 * The stream whose server passthrough the panel shows: the RS slot's stream (or the one asked for) when it has a
 * relay session; with none picked, the stream live on the panel's own slot (the server auto-starts the passthrough
 * on go-live, and OBS/WHIP sources never assign a browser-side slot). Never a sibling slot's stream: its Live and
 * Stop belong to that slot.
 */
function rsServerStreamIdFor(streamId, { panel = false } = {}) {
    const id = streamId || getRsRestreamSlotStreamId();
    // The Go Live panel shows its own slot only: an RS slot on another stream slot lends it nothing, and the panel
    // looks for its own slot's relay instead.
    if (id && (!panel || _restreamOnPanelSlot(id))) return _lastRsServerStatuses[id] ? id : null;
    if (!_lastRestreamSlots) return null;
    const slot = Number(_restreamPanelSlotId()) || null;
    for (const [sid, v] of Object.entries(_lastRsServerStatuses)) {
        if (v && Object.prototype.hasOwnProperty.call(_lastRestreamSlots, sid) && (Number(_lastRestreamSlots[sid]) || null) === slot) return Number(sid);
    }
    return null;
}

/** Server passthrough status for the RS slot's stream (or the panel slot's live stream). */
function rsServerStatusFor(streamId, opts) {
    const id = rsServerStreamIdFor(streamId, opts);
    return id ? _lastRsServerStatuses[id] : null;
}

/** The stream slot a live stream is on (the status answer's, else this page's own stream); undefined when unknown. */
function _restreamStreamSlot(streamId) {
    if (_lastRestreamSlots && Object.prototype.hasOwnProperty.call(_lastRestreamSlots, streamId)) return Number(_lastRestreamSlots[streamId]) || null;
    const ss = getStreamState(Number(streamId));
    return ss?.streamData ? (Number(ss.streamData.managed_stream_id) || null) : undefined;
}

/** Whether a stream is on the slot the Go Live panel shows. */
function _restreamOnPanelSlot(streamId) {
    const slot = _restreamStreamSlot(streamId);
    return slot !== undefined && slot === (Number(_restreamPanelSlotId()) || null);
}

/**
 * The RobotStreamer row of the Go Live panel, for the slot the panel shows. RobotStreamer takes one stream at a time:
 * when the RS slot is another stream slot's, this row shows no Live, Stop or Start of that slot's (the RobotStreamer
 * panel's stream picker moves it); it still shows, and can stop, a server relay of this slot's own stream.
 */
function restreamRsRowHtml() {
    const rsSlotId = getRsRestreamSlotStreamId();
    const slotId = rsSlotId && _restreamOnPanelSlot(rsSlotId) ? rsSlotId : null;
    const elsewhere = !!rsSlotId && !slotId;
    const slotSs = slotId ? getStreamState(slotId) : null;
    const srvId = rsServerPassthrough() ? rsServerStreamIdFor(slotId, { panel: true }) : null;
    const rsSrv = srvId ? _lastRsServerStatuses[srvId] : null;
    const isRsLive = !!(slotSs?.robotStreamer?.active);
    const isRsStarting = !!(slotSs?._rsRestreamStarting);

    let fallback = { cls: 'bc-restream-status-idle', icon: 'fa-solid fa-circle', text: elsewhere ? 'Other slot' : 'Idle', active: false };
    if (isRsLive) fallback = { cls: 'bc-restream-status-live', icon: 'fa-solid fa-circle', text: 'Live', active: true };
    else if (isRsStarting || slotSs?._rsReconnectTimer) fallback = { cls: 'bc-restream-status-starting', icon: 'busy', text: isRsStarting ? 'Starting…' : 'Reconnecting…', active: true };
    const b = rsBadgeFor(rsSrv, fallback);
    const robot = broadcastState.robotStreamer?.robotId || rsSrv?.robot_id;
    // Stop names the stream this row showed; Start and Retry act on the RS slot, so not while it is another slot's.
    const target = srvId || slotId;
    let actions = '';
    if (b.active) actions = `<button class="bc-ctrl-btn-sm" onclick="stopRsRestream(${target ? Number(target) : ''})" title="Take the robot offline"><i class="fa-solid fa-stop"></i> Stop</button>`;
    else if (!elsewhere) actions = `<button class="bc-ctrl-btn-sm" onclick="startOrRetryRsRestream()" title="${rsSrv?.state === 'failed' ? 'Try again' : 'Send this stream to the robot'}"><i class="fa-solid ${rsSrv?.state === 'failed' ? 'fa-rotate-right' : 'fa-play'}"></i> ${rsSrv?.state === 'failed' ? 'Retry' : 'Start'}</button>`;

    return `<div class="bc-restream-row" data-dest="rs"${elsewhere && !rsSrv ? ' title="RobotStreamer is sending another stream slot"' : ''}>
            <span class="bc-restream-platform-icon" style="color:#4a9eff"><i class="fa-solid fa-robot"></i></span>
            <span class="bc-restream-name">RobotStreamer${robot ? ` <span class="bc-restream-transport" title="Robot id">#${esc(String(robot))}</span>` : ''}</span>
            <span class="bc-restream-status-badge ${b.cls}">${statusIcon(b.icon)} ${b.text}</span>
            <div class="bc-restream-actions">
                ${actions}
            </div>
            ${rsSrv ? rsDetailLine(rsSrv) : rsSignoffLine()}
        </div>`;
}

/** What the server says after a RobotStreamer restream ended (rs-signoff.js), or nothing once RobotStreamer shows it off. */
function rsSignoffLine() {
    return _rsSignoffNote ? `<div class="bc-restream-detail"><span class="bc-restream-warn">${esc(_rsSignoffNote)}</span></div>` : '';
}

/**
 * After the last stream ended the status poll stops; RobotStreamer is looked at 2.5 minutes later. So ask again every
 * 30 s for 3 minutes, and on while the server still looks or has something to say (2 hours at most).
 */
function followRsSignoff(n = 0) {
    clearTimeout(_rsSignoffTimer);
    if (isStreaming() || n >= 240 || !canUseRobotStreamerRestream()) return;
    _rsSignoffTimer = setTimeout(async () => {
        if (isStreaming()) return;
        await pollRestreamStatus();
        if (n < 6 || _rsSignoffPending || _rsSignoffNote) followRsSignoff(n + 1);
    }, 30000);
}

function fmtUptime(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60), h = Math.floor(m / 60);
    return h ? `${h}h ${m % 60}m` : `${m}m ${s % 60}s`;
}

/**
 * One line of detail under a restream badge: what it is doing, or why it is not.
 * Built from the server's status so the streamer never has to read the server log.
 */
function restreamDetailLine(st) {
    if (!st) return '';
    const bits = [];
    const now = Date.now() + _restreamClockSkewMs;
    // 12-18: a problem is one plain issue with its one button (restream-issue.js), not the platform's raw text.
    if (st.issue && st.status !== 'live' && st.status !== 'starting' && window.ovRestreamIssue) {
        const retryInSec = st.issue.retry === 'auto' && st.nextRestartAt > now ? Math.max(1, Math.ceil((st.nextRestartAt - now) / 1000)) : null;
        return window.ovRestreamIssue.html(st.issue, { destId: st.destId, compact: true, retryInSec });
    }
    if (st.status === 'live') {
        if (st.uptimeMs) bits.push(`up ${fmtUptime(st.uptimeMs)}`);
        const p = st.progress;
        if (p) {
            if (p.fps) bits.push(`${Math.round(p.fps)} fps`);
            if (p.bitrate_kbps) bits.push(`${Math.round(p.bitrate_kbps)} kbps`);
            if (p.speed != null && p.speed < 0.95) bits.push(`<span class="bc-restream-warn">encoder at ${p.speed.toFixed(2)}× — falling behind</span>`);
            if (p.dropped) bits.push(`${p.dropped} dropped`);
        }
        if (st.restartAttempts) bits.push(`${st.restartAttempts} reconnect${st.restartAttempts === 1 ? '' : 's'}`);
    } else if (st.status === 'starting') {
        bits.push('connecting to the ingest…');
    } else if (st.status === 'error') {
        bits.push('The last restream attempt did not complete.');
        if (st.nextRestartAt && st.nextRestartAt > now) bits.push(`retry in ${Math.max(1, Math.round((st.nextRestartAt - now) / 1000))}s (${st.restartAttempts}/${st.maxRestartAttempts || '∞'})`);
    } else if (st.status === 'failed') {
        bits.push('Restream stopped after repeated failures.');
    } else if (st.status === 'cooldown') {
        bits.push('Restream is paused after repeated failures.');
    }
    return bits.length ? `<div class="bc-restream-detail">${bits.join(' · ')}</div>` : '';
}

/** Same, for the server-side RobotStreamer passthrough status. */
function rsDetailLine(rs) {
    if (!rs) return '';
    const bits = [];
    const now = Date.now();
    if (rs.state === 'live') {
        bits.push(`live for ${fmtUptime(rs.uptime_ms || 0)}`);
        // 11-30: silence or a dead audio leg is not healthy because the video is (rs-audio-watch.js writes the note).
        if (rsNoSound(rs) && rs.audio.note) bits.push(`<span class="bc-restream-warn">${esc(rs.audio.note)}</span>`);
        else if (!rs.has_audio) bits.push('<span class="bc-restream-warn">no sound reaching RobotStreamer</span>');
        if (rs.rs) {
            if (rs.rs.rtt_ms != null) bits.push(`${rs.rs.rtt_ms} ms delay`);
            if (rs.rs.loss_pct != null && rs.rs.loss_pct >= 1) bits.push(`<span class="bc-restream-warn">${rs.rs.loss_pct}% loss</span>`);
            if (rs.rs.stalled_ms > 1500) bits.push(`<span class="bc-restream-warn">source stalled ${Math.round(rs.rs.stalled_ms / 1000)}s</span>`);
        }
        if (rs.restarts) bits.push(rs.restarts === 1 ? 'reconnected once' : `reconnected ${rs.restarts} times`);
    } else if (rs.state === 'starting') {
        bits.push('connecting to RobotStreamer…');
    } else if (rs.state === 'restarting') {
        if (rs.last_restart_reason) bits.push(`<span class="bc-restream-err">${esc(rs.last_restart_reason)}</span>`);
        if (rs.next_restart_at && rs.next_restart_at > now) bits.push(`retry in ${Math.max(1, Math.round((rs.next_restart_at - now) / 1000))}s (#${rs.restarts})`);
    } else if (rs.state === 'failed') {
        bits.push(`<span class="bc-restream-err">${esc(rs.last_error || 'gave up after repeated failures')}</span>`);
    }
    return bits.length ? `<div class="bc-restream-detail">${bits.join(' · ')}</div>` : '';
}

/** Live on RobotStreamer, but the server's audio watch says no sound gets there (silent, stalled or failing). */
function rsNoSound(rs) { return !!(rs && rs.state === 'live' && rs.audio && rs.audio.ok === false); }

/** Badge class/icon/text for a server-side RS passthrough state. */
function rsBadgeFor(rs, clientFallback) {
    if (rs) {
        if (rsNoSound(rs)) return { cls: 'bc-restream-status-starting', icon: 'fa-solid fa-volume-xmark', text: 'Live, no sound', active: true };
        if (rs.state === 'live') return { cls: 'bc-restream-status-live', icon: 'fa-solid fa-circle', text: 'Live', active: true };
        if (rs.state === 'starting') return { cls: 'bc-restream-status-starting', icon: 'busy', text: 'Starting…', active: true };
        if (rs.state === 'restarting') return { cls: 'bc-restream-status-starting', icon: 'busy', text: 'Reconnecting…', active: true };
        if (rs.state === 'failed') return { cls: 'bc-restream-status-failed', icon: 'fa-solid fa-circle-xmark', text: 'Failed', active: false };
    }
    return clientFallback;
}

/**
 * destId → the status of its current attempt. A destination bound to a slot takes it only from that slot's stream,
 * an unbound one only from a stream with no slot, so a second slot or older unbound settings never lend a row their
 * badge, link or buttons; a stream the answer gives no slot for lends nothing. A status older than the newest attempt
 * this page has seen for the destination (`attemptFloor`) is an earlier run's. When several still answer, the newest
 * attempt wins.
 */
function restreamStatusMap(dests, statuses, slots, attemptFloor) {
    const slotOf = new Map((dests || []).map((d) => [Number(d.id), Number(d.managed_stream_id) || null]));
    const map = {};
    if (!slots || typeof slots !== 'object') return map;
    for (const [streamId, list] of Object.entries(statuses || {})) {
        if (!Object.prototype.hasOwnProperty.call(slots, streamId)) continue;
        for (const s of (list || [])) {
            const id = Number(s.destId);
            if (!slotOf.has(id)) continue;
            if ((Number(slots[streamId]) || null) !== slotOf.get(id)) continue;
            if (attemptFloor && (Number(s.attempt) || 0) < (attemptFloor[id] || 0)) continue;
            const prev = map[id];
            if (!prev || (Number(s.attempt) || 0) > (Number(prev.attempt) || 0)) map[id] = s;
        }
    }
    return map;
}

/** Start polling restream status (called when going live) */
function startRestreamStatusPolling() {
    stopRestreamStatusPolling();
    pollRestreamStatus();
    _restreamStatusPollInterval = setInterval(pollRestreamStatus, 5000);
}

/** Stop polling */
function stopRestreamStatusPolling() {
    if (_restreamStatusPollInterval) {
        clearInterval(_restreamStatusPollInterval);
        _restreamStatusPollInterval = null;
    }
}

/**
 * Update the restream control panel in the live controls section.
 * Shows all RTMP destinations + RS status as a unified bar.
 */
function updateRestreamControlPanel() {
    const panel = document.getElementById('bc-restream-control');
    if (!panel) return;

    const enabledDests = _restreamPanelDestinations().filter(d => d.enabled);
    const hasRs = canUseRobotStreamerRestream();

    if (enabledDests.length === 0 && !hasRs) {
        panel.style.display = 'none';
        return;
    }

    const statusMap = _restreamRowStatuses(enabledDests);

    let html = '';

    // RTMP destinations
    for (const dest of enabledDests) {
        const meta = RESTREAM_PLATFORM_META[dest.platform] || RESTREAM_PLATFORM_META.custom;
        const status = statusMap[dest.id];
        const statusLabel = status?.status || 'idle';

        let badgeClass = 'bc-restream-status-idle';
        let badgeIcon = 'fa-solid fa-circle';
        let badgeText = 'Idle';

        if (statusLabel === 'live') {
            badgeClass = 'bc-restream-status-live';
            badgeText = 'Live';
        } else if (statusLabel === 'starting') {
            badgeClass = 'bc-restream-status-starting';
            badgeIcon = 'busy';
            badgeText = 'Starting…';
        } else if (statusLabel === 'error') {
            badgeClass = 'bc-restream-status-error';
            badgeIcon = 'fa-solid fa-circle-exclamation';
            badgeText = 'Error';
        } else if (statusLabel === 'failed') {
            badgeClass = 'bc-restream-status-failed';
            badgeIcon = 'fa-solid fa-circle-xmark';
            badgeText = 'Failed';
        }

        else if (statusLabel === 'cooldown' || (!status && dest.cooldown_ms > 0)) {
            badgeClass = 'bc-restream-status-failed';
            badgeIcon = 'fa-solid fa-pause';
            badgeText = 'Paused';
        }

        const isActive = statusLabel === 'live' || statusLabel === 'starting' || statusLabel === 'error';
        const transport = dest.transport === 'srt' ? '<span class="bc-restream-transport" title="SRT (MPEG-TS)">SRT</span>' : '';
        const cooldown = !status && dest.cooldown_ms > 0;
        const issue = status?.issue || (cooldown ? dest.issue : null);
        const detail = status ? restreamDetailLine(status)
            : (cooldown ? restreamDetailLine({ status: 'cooldown', issue, destId: dest.id }) : '');
        const issueHasRetry = !!window.ovRestreamIssue && !isActive && issue?.action?.kind === 'retry';

        html += `<div class="bc-restream-row" data-dest="${dest.id}">
            <span class="bc-restream-platform-icon" style="color:${meta.color}"><i class="${meta.icon}"></i></span>
            <span class="bc-restream-name">${esc(dest.name || meta.name)}${transport}</span>
            <span class="bc-restream-status-badge ${badgeClass}">${statusIcon(badgeIcon)} ${badgeText}</span>
            <div class="bc-restream-actions">
                ${issueHasRetry ? '' : (isActive
                    ? `<button class="bc-ctrl-btn-sm" onclick="stopRestreamDest(${dest.id})" title="Stop pushing to this destination"><i class="fa-solid fa-stop"></i> Stop</button>`
                    : `<button class="bc-ctrl-btn-sm" onclick="startRestreamDest(${dest.id})" title="${statusLabel === 'failed' || dest.cooldown_ms > 0 ? 'Clear the failure and try again' : 'Start pushing to this destination'}"><i class="fa-solid ${statusLabel === 'failed' || dest.cooldown_ms > 0 ? 'fa-rotate-right' : 'fa-play'}"></i> ${statusLabel === 'failed' || dest.cooldown_ms > 0 ? 'Retry' : 'Start'}</button>`
                )}
            </div>
            ${detail}
        </div>`;
    }

    // RS status row (if configured). With the server passthrough the truth lives on the server
    // (polled every 5s); the browser publisher's own state is the fallback.
    if (hasRs) html += restreamRsRowHtml();

    // A poll can change a countdown while the streamer is poised on an action.
    if (panel._restreamPanelHtml !== html) {
        const active = document.activeElement;
        const focused = active?.matches('.ovri-act') && panel.contains(active)
            ? { id: active.closest('[data-dest]')?.dataset.dest, action: active.dataset.ovri, code: active.closest('.ovri')?.dataset.code }
            : null;
        panel.innerHTML = html;
        panel._restreamPanelHtml = html;
        if (focused) {
            const row = [...panel.querySelectorAll('.bc-restream-row')].find((e) => e.dataset.dest === focused.id);
            const replacement = row && [...row.querySelectorAll('.ovri-act')].find((e) =>
                e.dataset.ovri === focused.action && e.closest('.ovri')?.dataset.code === focused.code);
            // Don't focus a different problem's action or steal focus from outside the panel.
            if (replacement) replacement.focus({ preventScroll: true });
        }
    }
    panel.style.display = html ? '' : 'none';
}

/* ── RobotStreamer Restream ─────────────────────────────────── */

let _robotStreamerMediasoupModulePromise = null;
let _robotStreamerIntegrationPromise = null;
const RS_RECONNECT_BASE_DELAY = 3000;
const RS_RECONNECT_MAX_DELAY = 60000;
const RS_STABLE_CONNECTION_MS = 30000; // connection must survive 30s to reset backoff
const RS_MAX_SHORT_LIVED_RETRIES = 15;  // give up after this many consecutive short-lived sessions

function canUseRobotStreamerRestream() {
    const rs = broadcastState.robotStreamer;
    return !!(rs?.enabled && rs?.hasToken && rs?.robotId);
}

/** Wait for the RS integration to finish loading (resolves immediately if already loaded). */
async function ensureRobotStreamerLoaded() {
    if (broadcastState.robotStreamer.loaded) return;
    if (_robotStreamerIntegrationPromise) {
        await _robotStreamerIntegrationPromise;
    }
}

function getRobotStreamerPublishUrl(streamId) {
    const host = window.location.hostname;
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const portSuffix = window.location.port ? `:${window.location.port}` : '';
    const token = localStorage.getItem('token');
    return `${protocol}://${host}${portSuffix}/ws/robotstreamer-publish?token=${encodeURIComponent(token || '')}&streamId=${encodeURIComponent(streamId)}`;
}

function buildRobotStreamerDeviceDescriptor(device /*, stream — no longer needed */) {
    // Construct a descriptor matching what the RS SFU expects from the
    // official robotstreamer.com web client (HAR protocol analysis).
    // The RS client serializes the mediasoup Device class which exposes
    // underscore-prefixed internal properties. We replicate this structure
    // using the Device's public API for compatibility.
    return {
        _handlerName: device.handlerName,
        _loaded: device.loaded,
        _canProduceByKind: {
            audio: device.canProduce('audio'),
            video: device.canProduce('video'),
        },
        _sctpCapabilities: device.sctpCapabilities || { numStreams: { OS: 1024, MIS: 1024 } },
    };
}

function createRobotStreamerRpc(ws) {
    let nextId = 1;
    const pending = new Map();
    const RPC_TIMEOUT_MS = 15000;

    ws.addEventListener('message', (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (!msg?.response || !pending.has(msg.id)) return;
        const deferred = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(deferred.timer);
        if (msg.ok === false) {
            console.warn('[RS RPC] Error response for', deferred.method, ':', msg.error || msg.reason);
            deferred.reject(new Error(msg.error || msg.reason || 'RobotStreamer request failed'));
        } else {
            console.log('[RS RPC] Response OK for', deferred.method);
            deferred.resolve(msg.data);
        }
    });

    const rejectAll = (error) => {
        for (const deferred of pending.values()) { clearTimeout(deferred.timer); deferred.reject(error); }
        pending.clear();
    };

    ws.addEventListener('close', (ev) => {
        const detail = ev.reason ? ` (${ev.code}: ${ev.reason})` : ev.code ? ` (code ${ev.code})` : '';
        rejectAll(new Error(`RobotStreamer publish connection closed${detail}`));
    });
    ws.addEventListener('error', () => rejectAll(new Error('RobotStreamer publish connection failed')));

    return {
        async request(method, data = {}) {
            if (ws.readyState !== WebSocket.OPEN) throw new Error('RobotStreamer publish connection is not open');
            const id = nextId++;
            const payload = { request: true, id, method, data };
            console.log('[RS RPC] Sending:', method, '(id:', id + ')');
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    if (pending.has(id)) {
                        pending.delete(id);
                        console.error('[RS RPC] Timeout after', RPC_TIMEOUT_MS, 'ms for', method, '(id:', id + ')');
                        reject(new Error(`RobotStreamer RPC timeout: ${method} (no response in ${RPC_TIMEOUT_MS / 1000}s)`));
                    }
                }, RPC_TIMEOUT_MS);
                pending.set(id, { resolve, reject, timer, method });
                ws.send(JSON.stringify(payload));
            });
        },
    };
}

async function loadRobotStreamerMediasoup() {
    if (!_robotStreamerMediasoupModulePromise) {
        _robotStreamerMediasoupModulePromise = import('/js/vendor/mediasoup-client-3.18.7.min.js');
        // Clear cache on rejection so the next call retries instead of being
        // permanently broken by a transient network error or CSP violation.
        _robotStreamerMediasoupModulePromise.catch(() => {
            _robotStreamerMediasoupModulePromise = null;
        });
    }
    return _robotStreamerMediasoupModulePromise;
}

async function startRobotStreamerRestream(streamId) {
    const ss = getStreamState(streamId);
    if (!ss?.localStream) { console.log('[RS Restream] No localStream, skipping'); return null; }

    // Wait for integration settings to load first (fixes race condition on page load)
    await ensureRobotStreamerLoaded();

    // Only the stream's own slot config counts: no slot config, no RobotStreamer.
    const slotId = ss.streamData?.managed_stream_id || null;
    const current = rsSlotIntent(slotId);
    if (!current()) return null;
    const slotRs = ss._rsSlotIntegration || await fetchSlotRsIntegration(slotId);
    if (!current() || ss.streamData?.managed_stream_id !== slotId) return null;
    if (slotRs) ss._rsSlotIntegration = slotRs;

    if (!slotRs) {
        console.log('[RS Restream] No RobotStreamer config on this stream slot — skipping');
        return null;
    }
    if (!rsSlotIntegrationUsable(slotRs)) {
        console.log('[RS Restream] Slot config not usable — enabled:', slotRs.enabled, 'hasToken:', slotRs.has_token, 'robotId:', slotRs.robot_id);
        if (!slotRs.enabled) setRobotStreamerStatus('RobotStreamer restream is disabled for this stream slot.', 'info', 'bc-rsLiveStatus');
        return null;
    }
    if (ss.robotStreamer?.active) return ss.robotStreamer;

    // Server-side RAW passthrough owns this robot — the server forwards our already-encoded
    // stream to RobotStreamer with zero re-encode, so the browser must NOT publish a second
    // (double) encode. Skip the client publish entirely.
    if (slotRs.passthrough || broadcastState.robotStreamer?.passthrough) {
        console.log('[RS Restream] Server passthrough active — skipping browser publish for stream', streamId);
        showRsServerState(streamId, _lastRsServerStatuses[streamId], true);
        return null;
    }

    // Guard against concurrent startRobotStreamerRestream calls
    if (ss._rsRestreamStarting) {
        console.log('[RS Restream] Already starting for stream', streamId, '— skipping duplicate');
        return null;
    }
    ss._rsRestreamStarting = true;

    /** Check localStream availability — if media recovery is in progress, abort gracefully
     *  (recovery flow will restart RS restream when done). */
    const requireLocalStream = (step) => {
        if (!getStreamState(streamId)) throw new _RSAbortError('stream state gone');
        if (ss.localStream) return true;
        if (ss.mediaRecoveryInProgress || ss.mediaRecoveryTimer) {
            console.log(`[RS Restream] localStream null at ${step} — media recovery active, aborting gracefully`);
            throw new _RSAbortError('media recovery in progress');
        }
        console.log(`[RS Restream] localStream null at ${step} — no recovery active, will retry`);
        return false;
    };

    setRobotStreamerStatus('Connecting RobotStreamer restream…', 'info', 'bc-rsLiveStatus');
    console.log('[RS Restream] Starting for stream', streamId);

    let ws = null;
    try {
        console.log('[RS Restream] Step 1/7: Loading mediasoup-client…');
        setRobotStreamerStatus('Loading mediasoup library…', 'info', 'bc-rsLiveStatus');
        const mod = await loadRobotStreamerMediasoup();
        const Device = mod.Device || mod.default?.Device;
        if (!Device) throw new Error('mediasoup-client failed to load');
        console.log('[RS Restream] Step 1/7 done: mediasoup-client loaded');

        console.log('[RS Restream] Step 2/7: Opening WebSocket to proxy…');
        setRobotStreamerStatus('Connecting to RobotStreamer proxy…', 'info', 'bc-rsLiveStatus');
        const wsUrl = getRobotStreamerPublishUrl(streamId);
        console.log('[RS Restream] WS URL:', wsUrl.replace(/token=[^&]+/, 'token=***'));
        ws = new WebSocket(wsUrl);
        await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', () => reject(new Error('RobotStreamer publish websocket failed')), { once: true });
            ws.addEventListener('close', (ev) => reject(new Error(`RobotStreamer publish websocket closed (${ev.code})`)), { once: true });
        });
        console.log('[RS Restream] Step 2/7 done: WebSocket open');

        const rpc = createRobotStreamerRpc(ws);

        console.log('[RS Restream] Step 3/7: Getting router RTP capabilities…');
        setRobotStreamerStatus('Negotiating RobotStreamer capabilities…', 'info', 'bc-rsLiveStatus');
        const routerRtpCapabilities = await rpc.request('getRouterRtpCapabilities', {});
        console.log('[RS Restream] Step 3/7 done: Got', routerRtpCapabilities?.codecs?.length || 0, 'codecs');

        const device = new Device();
        await device.load({ routerRtpCapabilities });
        console.log('[RS Restream] Device loaded, handler:', device.handlerName);

        console.log('[RS Restream] Step 4/7: Creating WebRTC transport…');
        setRobotStreamerStatus('Creating RobotStreamer transport…', 'info', 'bc-rsLiveStatus');
        const transportInfo = await rpc.request('createWebRtcTransport', { producing: true, consuming: false });
        console.log('[RS Restream] Step 4/7 done: Transport ID:', transportInfo?.id);

        console.log('[RS Restream] Step 5/7: Joining room…');
        setRobotStreamerStatus('Joining RobotStreamer room…', 'info', 'bc-rsLiveStatus');
        if (!requireLocalStream('join')) throw new Error('localStream unavailable for join');
        await rpc.request('join', {
            device: buildRobotStreamerDeviceDescriptor(device),
            rtpCapabilities: device.rtpCapabilities,
        });
        console.log('[RS Restream] Step 5/7 done: Joined');

        console.log('[RS Restream] Step 6/7: Creating send transport…');
        const transport = device.createSendTransport(transportInfo);
        transport.on('connect', ({ dtlsParameters }, callback, errback) => {
            rpc.request('connectWebRtcTransport', { transportId: transport.id, dtlsParameters })
                .then(() => callback())
                .catch(errback);
        });
        transport.on('produce', ({ kind, rtpParameters, appData }, callback, errback) => {
            rpc.request('produce', { transportId: transport.id, kind, rtpParameters, appData })
                .then((data) => callback({ id: data?.id }))
                .catch(errback);
        });
        let _rsDisconnectTimer = null;
        transport.on('connectionstatechange', (state) => {
            console.log('[RS Restream] Transport state:', state);
            // Clear any pending disconnect timer on any state change
            if (_rsDisconnectTimer) { clearTimeout(_rsDisconnectTimer); _rsDisconnectTimer = null; }
            if (state === 'connected') {
                setRobotStreamerStatus('RobotStreamer restream is live.', 'success', 'bc-rsLiveStatus');
            } else if (state === 'connecting') {
                setRobotStreamerStatus('RobotStreamer restream is connecting…', 'info', 'bc-rsLiveStatus');
            } else if (state === 'disconnected') {
                // ICE disconnected — may recover on its own, but if it stays
                // disconnected for 15s, treat it as a failure and reconnect.
                setRobotStreamerStatus('RobotStreamer restream disconnected — waiting for recovery…', 'warning', 'bc-rsLiveStatus');
                _rsDisconnectTimer = setTimeout(() => {
                    _rsDisconnectTimer = null;
                    if (ss.robotStreamer === session && session.active) {
                        console.warn('[RS Restream] Transport stuck in disconnected state for 15s — reconnecting');
                        setRobotStreamerStatus('RobotStreamer restream timed out — will retry.', 'error', 'bc-rsLiveStatus');
                        scheduleRobotStreamerReconnect(streamId);
                    }
                }, 15000);
            } else if (state === 'failed' || state === 'closed') {
                setRobotStreamerStatus('RobotStreamer restream connection failed — will retry.', 'error', 'bc-rsLiveStatus');
                scheduleRobotStreamerReconnect(streamId);
            }
        });

        const session = {
            active: true,
            ws,
            rpc,
            device,
            transport,
            videoProducer: null,
            audioProducer: null,
            reconnectTimer: null,
            intentionalClose: false,
            connectedAt: Date.now(),
        };
        ss.robotStreamer = session;

        // Start a stability timer — if connection survives RS_STABLE_CONNECTION_MS,
        // reset the backoff delay and consecutive failure counter.
        ss._rsStabilityTimer = setTimeout(() => {
            ss._rsStabilityTimer = null;
            if (ss.robotStreamer === session && session.active) {
                console.log('[RS Restream] Connection stable for', RS_STABLE_CONNECTION_MS / 1000, 's — resetting backoff');
                ss._rsReconnectDelay = RS_RECONNECT_BASE_DELAY;
                ss._rsConsecutiveShortLived = 0;
            }
        }, RS_STABLE_CONNECTION_MS);

        console.log('[RS Restream] Step 7/7: Producing tracks…');
        setRobotStreamerStatus('Sending media to RobotStreamer…', 'info', 'bc-rsLiveStatus');
        if (!requireLocalStream('produce')) {
            // Clean up partially-built session
            try { transport.close(); } catch {}
            try { ws.close(1000); } catch {}
            ss.robotStreamer = null;
            throw new Error('localStream unavailable for produce');
        }
        _bcHoldSwitches(ss);   // sent as the stream's Mic and Camera switches say (plan 71)
        const videoTrack = ss.localStream.getVideoTracks()[0] || null;
        const audioTrack = ss.localStream.getAudioTracks()[0] || null;
        console.log('[RS Restream] Tracks — video:', !!videoTrack, 'audio:', !!audioTrack);
        if (videoTrack) {
            // stopTracks: false — the broadcast owns these tracks, not the RS producer.
            // Without this, Producer.close() calls track.stop() on the ORIGINAL broadcast
            // tracks, killing the stream when RS reconnects.
            session.videoProducer = await transport.produce({ track: videoTrack, stopTracks: false });
            console.log('[RS Restream] Video producer ID:', session.videoProducer.id);
        }
        if (audioTrack) {
            session.audioProducer = await transport.produce({ track: audioTrack, stopTracks: false });
            console.log('[RS Restream] Audio producer ID:', session.audioProducer.id);
        }

        // Monitor producer track-ended events — on Steam Deck / PipeWire, these
        // fire spuriously during normal Gamescope compositing. Do NOT trigger an
        // independent RS reconnect — the frame watchdog in startTrackKeepalive()
        // will detect if the stream is truly dead and trigger media recovery,
        // which will restart the RS restream as part of its flow.
        const onProducerTrackEnded = (kind) => {
            if (ss.robotStreamer !== session || !session.active) return;
            // If media recovery is already in progress, it will restart RS when done
            if (ss.mediaRecoveryInProgress || ss.mediaRecoveryTimer) {
                console.log(`[RS Restream] ${kind} producer trackended — media recovery active, will restart after`);
                return;
            }
            // Log but do NOT reconnect — let the watchdog decide
            console.log(`[RS Restream] ${kind} producer trackended — deferring to frame watchdog`);
        };
        if (session.videoProducer) {
            session.videoProducer.on('trackended', () => onProducerTrackEnded('video'));
        }
        if (session.audioProducer) {
            session.audioProducer.on('trackended', () => onProducerTrackEnded('audio'));
        }

        ws.addEventListener('close', (ev) => {
            if (ss.robotStreamer === session) {
                const sessionAge = Date.now() - (session.connectedAt || 0);
                session.active = false;
                if (!session.intentionalClose) {
                    console.warn(`[RS Restream] WebSocket closed unexpectedly — code: ${ev.code}, reason: ${ev.reason || '(none)'}, session age: ${sessionAge}ms`);
                    const detail = ev.reason ? ` — ${ev.reason}` : '';
                    setRobotStreamerStatus(`RobotStreamer restream disconnected${detail} — reconnecting…`, 'warning', 'bc-rsLiveStatus');
                    scheduleRobotStreamerReconnect(streamId);
                } else {
                    console.log(`[RS Restream] WebSocket closed intentionally — code: ${ev.code}, session age: ${sessionAge}ms`);
                }
            }
        });

        console.log('[RS Restream] Live! stream:', streamId);
        setRobotStreamerStatus('RobotStreamer restream is live.', 'success', 'bc-rsLiveStatus');
        ss._rsRestreamStarting = false;
        return session;
    } catch (err) {
        ss._rsRestreamStarting = false;
        // If this was a graceful abort (media recovery active), don't schedule reconnect —
        // the recovery flow will restart RS restream when it's done.
        if (err instanceof _RSAbortError) {
            console.log('[RS Restream] Gracefully aborted:', err.message);
            // Clean up WS if it was opened
            if (ws && ws.readyState === WebSocket.OPEN) { try { ws.close(1000); } catch {} }
            ss.robotStreamer = null;
            return null;
        }
        ss.robotStreamer = null;
        setRobotStreamerStatus(err.message || 'RobotStreamer restream failed — will retry.', 'error', 'bc-rsLiveStatus');
        console.warn('[RS Restream] Failed:', err.message);
        scheduleRobotStreamerReconnect(streamId);
        return null;
    }
}

/** Sentinel error class for graceful RS restream aborts (no reconnect needed) */
class _RSAbortError extends Error { constructor(msg) { super(msg); this.name = '_RSAbortError'; } }

function scheduleRobotStreamerReconnect(streamId) {
    const ss = getStreamState(streamId);
    if (!ss?.localStream || !canUseRobotStreamerRestream()) return;

    // Track short-lived sessions (connection lasted < RS_STABLE_CONNECTION_MS)
    const session = ss.robotStreamer;
    if (session?.connectedAt) {
        const sessionAge = Date.now() - session.connectedAt;
        if (sessionAge < RS_STABLE_CONNECTION_MS) {
            ss._rsConsecutiveShortLived = (ss._rsConsecutiveShortLived || 0) + 1;
        }
    }

    // Cancel stability timer since connection is being torn down
    if (ss._rsStabilityTimer) { clearTimeout(ss._rsStabilityTimer); ss._rsStabilityTimer = null; }

    // Give up after too many consecutive short-lived sessions
    if ((ss._rsConsecutiveShortLived || 0) >= RS_MAX_SHORT_LIVED_RETRIES) {
        console.warn(`[RS Restream] Giving up after ${ss._rsConsecutiveShortLived} consecutive short-lived sessions`);
        setRobotStreamerStatus(
            `RobotStreamer restream failed after ${ss._rsConsecutiveShortLived} attempts — click Retry to try again.`,
            'error', 'bc-rsLiveStatus'
        );
        ss._rsReconnectDelay = RS_RECONNECT_BASE_DELAY; // reset for manual retry
        return;
    }

    // Use stream-state-level delay so it persists across sessions
    const delay = ss._rsReconnectDelay || RS_RECONNECT_BASE_DELAY;
    const nextDelay = Math.min(delay * 1.5, RS_RECONNECT_MAX_DELAY);
    ss._rsReconnectDelay = nextDelay;

    console.log(`[RS Restream] Scheduling reconnect in ${delay}ms (attempt ${ss._rsConsecutiveShortLived || 0}/${RS_MAX_SHORT_LIVED_RETRIES}, next delay: ${nextDelay}ms)`);

    // Dedup: clear any previously scheduled reconnect for this stream
    if (ss._rsReconnectTimer) { clearTimeout(ss._rsReconnectTimer); ss._rsReconnectTimer = null; }
    if (session?.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }

    const timer = setTimeout(async () => {
        ss._rsReconnectTimer = null;
        // Only reconnect if local stream is still live and RS is still enabled
        const currSs = getStreamState(streamId);
        if (!currSs?.localStream || !canUseRobotStreamerRestream()) return;
        console.log('[RS Restream] Attempting reconnect for stream', streamId);

        // Clean up old session
        await stopRobotStreamerRestream(streamId, { quiet: true }).catch(() => {});

        // Start fresh
        await startRobotStreamerRestream(streamId);
    }, delay);

    // Store timer on BOTH stream state and session for reliable dedup
    ss._rsReconnectTimer = timer;
    if (session) {
        session.reconnectTimer = timer;
    }
}

async function syncRobotStreamerTracks(streamId) {
    const ss = getStreamState(streamId);
    const session = ss?.robotStreamer;
    if (!session?.active || !ss?.localStream) return;
    _bcHoldSwitches(ss);
    const videoTrack = ss.localStream.getVideoTracks()[0] || null;
    const audioTrack = ss.localStream.getAudioTracks()[0] || null;

    // Check if producers are still usable — when a track ends, mediasoup closes
    // the producer and replaceTrack() will fail. Detect this and do a full restart.
    const isProducerDead = (p) => {
        if (!p) return false;
        try { return p.closed || p.track?.readyState === 'ended'; } catch { return true; }
    };

    if (isProducerDead(session.videoProducer) || isProducerDead(session.audioProducer)) {
        console.warn('[RS Restream] Producer(s) dead after track change — full restart needed');
        setRobotStreamerStatus('RobotStreamer restream restarting after track change…', 'warning', 'bc-rsLiveStatus');
        stopRobotStreamerRestream(streamId, { quiet: true })
            .catch(() => {})
            .then(() => startRobotStreamerRestream(streamId).catch(() => {}));
        return;
    }

    try {
        if (session.videoProducer && videoTrack) await session.videoProducer.replaceTrack({ track: videoTrack });
        // stopTracks: false, as where the restream starts (12-15): the broadcast owns these tracks; a restream producer that
        // closed (a reconnect) stopped the broadcast's own camera with mediasoup-client's default.
        else if (!session.videoProducer && videoTrack) session.videoProducer = await session.transport.produce({ track: videoTrack, stopTracks: false });

        if (session.audioProducer && audioTrack) await session.audioProducer.replaceTrack({ track: audioTrack });
        else if (!session.audioProducer && audioTrack) session.audioProducer = await session.transport.produce({ track: audioTrack, stopTracks: false });
    } catch (err) {
        console.warn('[RS Restream] Track sync failed:', err.message, '— restarting');
        setRobotStreamerStatus('RobotStreamer restream restarting…', 'warning', 'bc-rsLiveStatus');
        stopRobotStreamerRestream(streamId, { quiet: true })
            .catch(() => {})
            .then(() => startRobotStreamerRestream(streamId).catch(() => {}));
    }
}

async function stopRobotStreamerRestream(streamId, { quiet = false } = {}) {
    const ss = getStreamState(streamId);
    const session = ss?.robotStreamer;

    // Cancel any pending reconnect timer
    if (session?.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }
    if (ss?._rsReconnectTimer) { clearTimeout(ss._rsReconnectTimer); ss._rsReconnectTimer = null; }

    // Clear the "starting" guard so a fresh start can proceed
    if (ss) ss._rsRestreamStarting = false;

    if (!session) return;

    session.intentionalClose = true;
    // Cancel stability timer
    if (ss._rsStabilityTimer) { clearTimeout(ss._rsStabilityTimer); ss._rsStabilityTimer = null; }
    try { session.videoProducer?.close?.(); } catch {}
    try { session.audioProducer?.close?.(); } catch {}
    try { session.transport?.close?.(); } catch {}
    try { session.ws?.close?.(1000); } catch {}
    ss.robotStreamer = null;

    if (!quiet) setRobotStreamerStatus('RobotStreamer restream stopped.', 'info', 'bc-rsLiveStatus');
}

/**
 * The Go live preview's open camera and mic (broadcast-workspace.js hands them over as window._glHandoff), taken when they
 * are fresh, live and the devices asked for; anything else is let go so the studio opens its own (12-13). → stream | null
 */
function _takeGoLiveHandoff({ forceCamera, forceAudio, hasExplicitCamera, hasExplicitAudio }) {
    const h = window._glHandoff;
    window._glHandoff = null;
    if (!h || !h.stream) return null;
    const v = h.stream.getVideoTracks()[0];
    const a = h.stream.getAudioTracks()[0];
    const live = (t) => !!t && t.readyState === 'live';
    const id = (t) => (t && typeof t.getSettings === 'function' ? t.getSettings().deviceId : null);
    const ok = Date.now() - h.at < 60000 && live(v) && live(a)
        && (!hasExplicitCamera || id(v) === forceCamera) && (!hasExplicitAudio || id(a) === forceAudio);
    if (ok) return h.stream;
    try { h.stream.getTracks().forEach((t) => t.stop()); } catch { /* gone */ }
    return null;
}

/* ── Per-Stream Signaling ────────────────────────────────────── */

/** The open event of one signalling socket: ignored when that socket has already been replaced. An open is not yet
 * a resumed broadcast either: the server's welcome clears the fast update ladder only after it authorized this socket. */
function _bcSignalingOpened(ss, ws, streamId) {
    if (!ss || ss.signalingWs !== ws) return false;
    console.log(`[Broadcast] Signaling connected for stream ${streamId}`);
    _goLiveMarkOnce('signal', streamId);
    ss.signalingReconnectDelay = 3000; // reset backoff on successful connect
    const _bcGap = ss._bcDropAt ? Date.now() - ss._bcDropAt : null;
    if (_bcGap != null) ss._bcDropAt = null;
    try {
        if (_bcGap != null) { _bcHealthObserve(ss); _bcHealthReconnect(ss, _bcGap); } else _bcHealthObserve(ss);
    } catch { /* optional */ }
    try { _bcObserveEvents(ss, { reconnectGapMs: _bcGap }); } catch { /* the card is optional */ }
    // A media plane kept the send transport through a Live restart (docs/media-plane.md): take it back and go on
    // sending on the same producers. Otherwise the server's SFU room is fresh after a reconnect, so the old producers
    // are invalid and would cause "already-producing" false positives: clear them and produce again.
    if (_sfuTakeBackOnReconnect(streamId, ss)) {
        if (broadcastState.activeStreamId === streamId) updateBroadcastStatusFromConnections(streamId);
        return true;
    }
    if (_sfuProduceStates.has(streamId)) {
        console.log('[SFU Produce] Clearing stale produce state on signaling reconnect for stream', streamId);
        _cleanupSfuProduce(streamId);
    }
    _ensureSfuBroadcastReady(streamId, 'signaling-open');
    if (broadcastState.activeStreamId === streamId) updateBroadcastStatus('checking');
    return true;
}

/**
 * The new socket asks for the send transport back with the key the server gave this page for it. → whether it asked
 * (a live transport and a key); a refusal, or no answer in 5 s, clears it and produces again, as any reconnect does.
 */
function _sfuTakeBackOnReconnect(streamId, ss) {
    const state = _sfuProduceStates.get(streamId);
    if (!state || !state.resume || !_sfuStateProducing(streamId, state) || state.transport?.connectionState !== 'connected') return false;
    const answer = _waitForSfuMessage(streamId, 'sfu-resumed', 5000);
    if (!sendBroadcastSignal(ss, { type: 'sfu-resume', transportId: state.resume.transportId, key: state.resume.key })) {
        answer.catch(() => {});
        return false;
    }
    answer.catch(() => null).then((msg) => {
        if (_sfuProduceStates.get(streamId) !== state) return;   // replaced meanwhile: that attempt is the current one
        if (msg && msg.ok) {
            console.log('[SFU Produce] The server restarted and gave the send transport back for stream', streamId);
            return;
        }
        console.log('[SFU Produce] The server no longer holds the send transport — producing again for stream', streamId);
        _cleanupSfuProduce(streamId);
        _ensureSfuBroadcastReady(streamId, 'signaling-open');
    });
    return true;
}

/* One studio page holds a stream (broadcast-server.js STUDIO_ELSEWHERE_CODE; 12-29: a stream open in two pages of a
   phone threw itself off the air, each page reconnecting and throwing the other out). Every studio socket says this
   page's id; one a person pressed for (Go live, Resume, Continue here) also says take=1 until the server welcomed it,
   and takes the stream over. Told 4010 (another page took it) or 4011 (another page holds it), this page lets it go
   for good: no reconnect, its camera and microphone free for the other page, the stream itself going on. */
const BC_PAGE_ID = Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
const BC_ELSEWHERE_CODES = [4010, 4011];
const _bcPressedFor = new Set();
function _bcStudioSocketUrl(base, token, streamId) {
    return `${base}/ws/broadcast?token=${token}&streamId=${streamId}&role=broadcaster&page=${BC_PAGE_ID}${_bcPressedFor.has(streamId) ? '&take=1' : ''}`;
}
function _bcLetGoElsewhere(streamId, code) {
    console.log(`[Broadcast] Stream ${streamId} goes on in another page (code=${code}): this page lets it go`);
    _bcPressedFor.delete(streamId);
    cleanupStream(streamId);   // camera, microphone, timers, recorders and the socket; nothing that ends the stream
    if (isStreaming()) { toast('One of your streams goes on in another window.', 'info'); return; }
    hideBroadcastTabs(); clearGlobalDisplayTimers(); setNavLiveIndicator(false); showStreamManager();
    _bcShowElsewhere(streamId);
}
function _bcShowElsewhere(streamId) {
    const mgr = document.getElementById('bc-stream-manager');
    if (!mgr) return;
    let box = document.getElementById('bc-elsewhere');
    if (!box) {
        box = document.createElement('div');
        box.id = 'bc-elsewhere'; box.className = 'bc-elsewhere'; box.setAttribute('role', 'status');
        const h = document.createElement('h2'); h.textContent = 'Your stream goes on in another window';
        const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn btn-primary'; btn.textContent = 'Continue here';
        box.append(h, btn);
        mgr.prepend(box);
    }
    box.querySelector('button').onclick = () => _bcContinueHere(streamId);
    mgr.classList.add('bc-elsewhere-on');
    if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
}
function _bcContinueHere(streamId) {
    document.getElementById('bc-elsewhere')?.remove();
    document.getElementById('bc-stream-manager')?.classList.remove('bc-elsewhere-on');
    return resumeStream(streamId);   // a fresh camera, and a press: it takes the stream over
}

function connectSignaling(streamId) {
    const ss = getStreamState(streamId);
    if (!ss || !ss.streamData || !ss.localStream) return;

    // Clear any pending reconnect
    if (ss.signalingReconnectTimer) { clearTimeout(ss.signalingReconnectTimer); ss.signalingReconnectTimer = null; }

    // Close existing WS cleanly before creating a new one
    if (ss.signalingWs) {
        ss.signalingIntentionalClose = true;
        try { ss.signalingWs.close(); } catch {}
        ss.signalingWs = null;
    }

    const host = window.location.hostname;
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const portSuffix = window.location.port ? `:${window.location.port}` : '';
    const token = localStorage.getItem('token');
    const ws = new WebSocket(_bcStudioSocketUrl(`${protocol}://${host}${portSuffix}`, token, ss.streamData.id));
    ss.signalingWs = ws;
    ss._answered = new Promise((r) => { ss._answer = r; });   // the server's welcome, or its close
    ss._reportedShape = null;   // a new socket (or a restarted server) hears the current shape again
    ss.signalingIntentionalClose = false;

    ws.onopen = () => { _bcSignalingOpened(ss, ws, streamId); };

    ws.onmessage = async (e) => {
        if (ss.signalingWs !== ws) return;
        try { await handleSignalingMessage(streamId, JSON.parse(e.data), ws); }
        catch (err) { console.error('[Broadcast] Signaling message error:', err); }
    };

    ws.onerror = (err) => {
        if (ss.signalingWs !== ws) return;
        console.error(`[Broadcast] Signaling error for stream ${streamId}`);
        if (broadcastState.activeStreamId === streamId) updateBroadcastStatus('error');
    };

    ws.onclose = (ev) => {
        console.log(`[Broadcast] Signaling closed for stream ${streamId} (code=${ev.code}, intentional=${ss.signalingIntentionalClose})`);
        // A socket that was already replaced (connectSignaling swapped it, e.g. after a network change) says nothing about
        // the current one: its late close must not schedule a reconnect that tears the new socket down.
        if (ss.signalingWs !== ws) return;
        // Only reconnect if this was NOT an intentional close and the stream is still active
        if (ss.signalingIntentionalClose) return;
        if (ss._answer) ss._answer();
        if (BC_ELSEWHERE_CODES.includes(ev.code)) { _bcLetGoElsewhere(streamId, ev.code); return; }

        // 4005: the server ended this stream (the studio was gone longer than the server waited). Sending on would reach
        // nobody (stream 3407, 04:27: "No picture", 0 viewers, the timer still running), so stop and say so plainly.
        if (ev.code === 4005) {
            console.log(`[Broadcast] Stream ${streamId} has ended on the server — stopping`);
            if (broadcastState.activeStreamId === streamId) updateBroadcastStatus('disconnected');
            toast('Your stream ended while the studio was away. Tap Go live to start again.', 'warning');
            cleanupStream(streamId);
            if (!isStreaming()) {
                hideBroadcastTabs(); clearGlobalDisplayTimers();
                setNavLiveIndicator(false); showStreamManager(); loadExistingStreams();
            }
            return;
        }

        // If server reconnect is disabled, clean up the stream on signaling disconnect
        if (broadcastState.settings.serverReconnect === false) {
            if (broadcastState.activeStreamId === streamId) updateBroadcastStatus('disconnected');
            console.log(`[Broadcast] Server reconnect disabled — stopping stream ${streamId}`);
            toast('Server disconnected — stream stopped (auto-reconnect is off)', 'warning');
            cleanupStream(streamId);
            if (!isStreaming()) {
                hideBroadcastTabs(); clearGlobalDisplayTimers();
                setNavLiveIndicator(false); showStreamManager(); loadExistingStreams();
            }
            return;
        }

        if (broadcastState.streams.has(streamId) && ss.streamData) {
            if (!ss._bcDropAt) ss._bcDropAt = Date.now();
            try { _bcHealthDrop(ss); } catch { /* optional */ }
            // A server that announced an update first (a deploy) reconnects us as soon as it is back; only an
            // unannounced drop pays the normal backoff (up to 15 s, the server holds the stream for five minutes).
            const restartDelay = _bcServerRestartReconnectDelay(ss);
            const delay = restartDelay != null ? restartDelay : ss.signalingReconnectDelay;
            if (restartDelay == null) ss.signalingReconnectDelay = Math.min(ss.signalingReconnectDelay * 1.5, 15000);
            console.log(`[Broadcast] ${restartDelay != null ? 'Server update' : 'Reconnecting'} signaling for stream ${streamId} in ${Math.round(delay)}ms`);
            if (broadcastState.activeStreamId === streamId) {
                // Reconnecting, not dead — the server keeps the stream live during a grace
                // window, so show "Connecting…" rather than a scary "Disconnected".
                updateBroadcastStatus('checking');
                toast(restartDelay != null ? 'Server update — reconnecting...' : 'Server disconnected — reconnecting...', restartDelay != null ? 'info' : 'warning');
            }
            ss.signalingReconnectTimer = setTimeout(() => {
                ss.signalingReconnectTimer = null;
                if (broadcastState.streams.has(streamId)) connectSignaling(streamId);
            }, delay);
        }
    };
}

function updateBroadcastStatusFromConnections(streamId) {
    const ss = getStreamState(streamId);
    if (!ss) return;
    if (broadcastState.activeStreamId !== streamId) return; // Only update UI for active stream
    const signalingOpen = ss.signalingWs?.readyState === WebSocket.OPEN;
    const sfuState = _sfuProduceStates.get(streamId);
    const sfuConnState = sfuState?.transport?.connectionState;
    const hasHealthySfu = !!(sfuState && (sfuConnState === 'connected' || sfuConnState === 'completed' || sfuState.videoProducer || sfuState.audioProducer));

    if (hasHealthySfu) {
        updateBroadcastStatus('connected');
        return;
    }

    updateBroadcastStatus(signalingOpen ? 'checking' : 'disconnected');
}

/* ── SFU Produce for Server-Side Restreaming ─────────────────── */
// When the server needs WebRTC → RTMP restreaming, it asks the broadcaster
// to produce tracks into the Mediasoup SFU via the signaling WebSocket.
// This is similar to the RS restream flow but targets our own SFU.

/** Per-stream SFU produce state */
const _sfuProduceStates = new Map();

/** Pending SFU message resolvers, keyed by streamId */
const _sfuPendingMessages = new Map();

/** Produce retries after a lost transport, keyed by streamId: { n, timer } */
const _sfuProduceRetries = new Map();
const SFU_DISCONNECTED_MS = 12000;

/**
 * The send transport failed (or stayed disconnected) while the stream is live: drop it and produce again on a fresh
 * one, 1 s, 2 s, 4 s … 15 s apart, until one connects. Before 12-16 the page only cleaned up, and produced again only
 * after a whole signaling reconnect: stream 3407 (2026-12-17 03:57, a phone moving from mobile data to Wi-Fi) kept
 * its socket and sent no picture until the streamer reloaded. The server also asks again (broadcast-server
 * _scheduleSfuReproduce); the two cannot double up: a request that finds an attempt under way waits for that
 * attempt, and one that finds a live producer is answered "already-producing".
 */
/**
 * What the phone is really sending, for the server's log (the owner, 12-17: "frozen frames when you first start
 * streaming and it's kind of laggy"; the studio read 3 fps). Every 15 s the video producer's outbound stats are read;
 * a weak reading (under 15 fps, or limited by CPU or bandwidth) is reported at most once a minute, and the first
 * reading 30 s in always, so a stream's start can be judged.
 */
const BC_SEND_STATS_MS = 15000;
async function _bcSendStats(streamId) {
    const state = _sfuProduceStates.get(streamId);
    const ss = getStreamState(streamId);
    if (!state || !state.active || !state.videoProducer || state.videoProducer.closed || !ss) return;
    const stats = await state.videoProducer.getStats();
    let fps = null, limit = null, bytes = 0, rtt = null, w = 0, h = 0;
    stats.forEach((s) => {
        if (s.type === 'outbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) {
            if (s.framesPerSecond != null) fps = Math.max(fps || 0, Math.round(s.framesPerSecond));
            if (s.qualityLimitationReason && s.qualityLimitationReason !== 'none') limit = s.qualityLimitationReason;
            bytes += Number(s.bytesSent) || 0;
            w = Math.max(w, s.frameWidth || 0); h = Math.max(h, s.frameHeight || 0);
        }
        if (s.type === 'remote-inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video') && s.roundTripTime != null) rtt = Math.round(s.roundTripTime * 1000);
    });
    const now = Date.now();
    const prev = ss._sendStatsPrev;
    ss._sendStatsPrev = { bytes, at: now };
    const kbps = prev && now > prev.at ? Math.round(((bytes - prev.bytes) * 8) / (now - prev.at)) : null;
    const reading = { fps, limit, kbps, rtt_ms: rtt, w, h };
    const weak = (fps != null && fps < 15) || !!limit;
    if (!ss._sendStatsFirst && prev) { ss._sendStatsFirst = now; _bcCamDiag(ss, 'send-first', reading); return; }
    if (weak && now - (ss._sendWeakAt || 0) >= 60000) { ss._sendWeakAt = now; _bcCamDiag(ss, 'send-weak', reading); }
}

function _sfuProduceLost(streamId, why) {
    console.warn(`[SFU Produce] Transport lost for stream ${streamId} (${why}): producing again on a new one`);
    _cleanupSfuProduce(streamId);
    const r = _sfuProduceRetries.get(streamId) || { n: 0, timer: null };
    // The server's log gets it: why the send transport was lost, and what came of producing again.
    const lostAt = Date.now();
    const attempt = r.n + 1;
    _bcCamDiag(getStreamState(streamId), 'send-lost', { why: String(why || '').slice(0, 80), attempt });
    if (r.timer) clearTimeout(r.timer);
    const delay = Math.min(1000 * 2 ** r.n, 15000);
    r.n += 1;
    r.timer = setTimeout(() => {
        r.timer = null;
        if (!getStreamState(streamId)) { _sfuProduceRetries.delete(streamId); return; }   // the stream ended meanwhile
        _ensureSfuBroadcastReady(streamId, 'transport-lost').then((ok) => {
            _bcCamDiag(getStreamState(streamId), ok ? 'send-lost-ok' : 'send-lost-failed', { attempt, after_ms: Date.now() - lostAt });
        });
    }, delay);
    _sfuProduceRetries.set(streamId, r);
}

/**
 * The server asks this page to produce (sfu-produce-request). With `gone` it no longer holds the page's send transport:
 * the media plane that held it died (docs/media-plane.md). The page lets it go and produces again now, onto Live's own
 * worker, as when it sees the transport fail itself; before, it answered "already producing" until its connection
 * timed out, 15 to 20 s of no picture for its viewers.
 */
function _sfuProduceRequested(streamId, msg) {
    if (msg.gone && _sfuProduceStates.has(streamId)) return _sfuProduceLost(streamId, 'gone on the server');
    _handleSfuProduceRequest(streamId).catch((err) => console.warn('[SFU Produce] Failed:', err.message));
}

function _resolveSfuMessage(streamId, msg) {
    const pending = _sfuPendingMessages.get(streamId);
    if (!pending?.length) return;
    // Find the first pending handler that matches this message type
    const idx = pending.findIndex(p => p.type === msg.type);
    if (idx >= 0) {
        const handler = pending.splice(idx, 1)[0];
        if (msg.type === 'sfu-error') handler.reject(new Error(msg.error || 'SFU error'));
        else handler.resolve(msg);
    }
}

function _waitForSfuMessage(streamId, type, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        if (!_sfuPendingMessages.has(streamId)) _sfuPendingMessages.set(streamId, []);
        const pending = _sfuPendingMessages.get(streamId);
        const timer = setTimeout(() => {
            const idx = pending.findIndex(p => p.id === id);
            if (idx >= 0) pending.splice(idx, 1);
            reject(new Error(`SFU message timeout: ${type}`));
        }, timeoutMs);
        const id = Math.random();
        // Also listen for sfu-error as a rejection for any pending request
        pending.push({ id, type, resolve: (msg) => { clearTimeout(timer); resolve(msg); }, reject: (err) => { clearTimeout(timer); reject(err); } });
        pending.push({ id: id + 0.1, type: 'sfu-error', resolve: () => {}, reject: (err) => {
            clearTimeout(timer);
            const idx2 = pending.findIndex(p => p.id === id);
            if (idx2 >= 0) { pending.splice(idx2, 1); }
            reject(err);
        }});
    });
}

// How long producing waits for a camera that is still starting before it sends audio alone (the camera is produced
// later as soon as it arrives: _syncSfuProducerTracks).
const SFU_VIDEO_WAIT_MS = 8000;

/**
 * True only while this state is the stream's current one and has a producer that is still open. A state that was
 * cleaned up or replaced, or whose producers are closed, is not producing: whoever reports a recovery must not say
 * "ok" for it.
 */
function _sfuStateProducing(streamId, state) {
    if (!state || !state.active || _sfuProduceStates.get(streamId) !== state) return false;
    return [state.videoProducer, state.audioProducer].some((p) => !!p && !p.closed);
}

async function _handleSfuProduceRequest(streamId) {
    const ss = getStreamState(streamId);
    if (!ss?.localStream || !ss?.signalingWs) {
        console.warn('[SFU Produce] No local stream or signaling — cannot produce');
        sendBroadcastSignal(ss, { type: 'sfu-produce-status', status: 'skipped', detail: !ss?.localStream ? 'no-localStream' : 'no-signalingWs' });
        return false;   // nothing was produced: a caller that reports a recovery says it failed
    }

    // Already producing? Only a state that really has a live producer counts. An attempt that is still under way is
    // waited for and answers with its own outcome; a state left without a live producer answers false. A recovery that
    // arrived while another produce was starting, or after one that made nothing, used to be told "ok".
    const existing = _sfuProduceStates.get(streamId);
    if (existing) {
        if (_sfuStateProducing(streamId, existing)) {
            console.log('[SFU Produce] Already producing for stream', streamId);
            sendBroadcastSignal(ss, { type: 'sfu-produce-status', status: 'already-producing' });
            return true;   // the studio is producing
        }
        if (existing.outcome) return existing.outcome;   // the attempt under way answers for itself
        console.warn('[SFU Produce] A produce state without a live producer is left for stream', streamId);
        return false;   // nothing is being produced
    }

    console.log('[SFU Produce] Starting SFU produce for stream', streamId);
    const state = { active: true, transport: null, videoProducer: null, audioProducer: null, outcome: null };
    // A second request that finds this attempt under way waits on this and hears what became of it.
    let settleOutcome;
    state.outcome = new Promise((resolve) => { settleOutcome = resolve; });
    _sfuProduceStates.set(streamId, state);

    let answer = false;
    try {
        // The server's capabilities and a send transport are asked for together, and the media library loads meanwhile
        // (12-14: three waits in a row, each a round trip on a phone's network, were one after another). The answers are
        // waited for before asking, so an answer that comes first is not lost.
        const capsWait = _waitForSfuMessage(streamId, 'sfu-capabilities');
        const transportWait = _waitForSfuMessage(streamId, 'sfu-transport-created');
        transportWait.catch(() => {});   // awaited below; a failure before that point is reported once, by the first wait
        if (!sendBroadcastSignal(ss, { type: 'sfu-get-capabilities' })) {
            capsWait.catch(() => {});
            throw new Error('signaling WS not open — cannot send sfu-get-capabilities');
        }
        sendBroadcastSignal(ss, { type: 'sfu-create-transport' });

        // Load mediasoup-client (reuse the same loader as RS restream; the Go Live page has usually loaded it already)
        const mod = await loadRobotStreamerMediasoup();
        const Device = mod.Device || mod.default?.Device;
        if (!Device) throw new Error('mediasoup-client failed to load');

        const capsMsg = await capsWait;
        const device = new Device();
        await device.load({ routerRtpCapabilities: capsMsg.rtpCapabilities });
        state.device = device;
        _goLiveMarkOnce('sfu', streamId);

        const transportMsg = await transportWait;
        // On a media plane the transport outlives a Live restart: this key (this page's alone) takes it back.
        state.resume = transportMsg.resumeKey ? { transportId: transportMsg.id, key: transportMsg.resumeKey } : null;

        const transport = device.createSendTransport({
            id: transportMsg.id,
            iceParameters: transportMsg.iceParameters,
            iceCandidates: transportMsg.iceCandidates,
            dtlsParameters: transportMsg.dtlsParameters,
            iceServers: transportMsg.iceServers || [],   // no public STUN (12-18): the media server is reachable directly
        });
        state.transport = transport;

        console.log('[SFU Produce] Transport created — ICE candidates from server:', JSON.stringify(transportMsg.iceCandidates));
        console.log('[SFU Produce] ICE servers:', JSON.stringify(transportMsg.iceServers?.map(s => s.urls)));
        console.log('[SFU Produce] ICE parameters:', JSON.stringify(transportMsg.iceParameters));
        console.log('[SFU Produce] DTLS parameters:', JSON.stringify(transportMsg.dtlsParameters));

        // Hook into the internal RTCPeerConnection for ICE diagnostics
        try {
            const pc = transport._handler?._pc;
            if (pc) {
                pc.addEventListener('iceconnectionstatechange', () => {
                    console.log('[SFU Produce] PC iceConnectionState:', pc.iceConnectionState);
                });
                pc.addEventListener('icegatheringstatechange', () => {
                    console.log('[SFU Produce] PC iceGatheringState:', pc.iceGatheringState);
                });
                pc.addEventListener('icecandidate', (e) => {
                    console.log('[SFU Produce] PC icecandidate:', e.candidate ? e.candidate.candidate : 'null (gathering done)');
                });
                pc.addEventListener('signalingstatechange', () => {
                    console.log('[SFU Produce] PC signalingState:', pc.signalingState);
                });
                console.log('[SFU Produce] PC initial state — signaling:', pc.signalingState, 'ice:', pc.iceConnectionState, 'gathering:', pc.iceGatheringState);
            } else {
                console.log('[SFU Produce] Cannot access internal PC (handler not ready yet)');
            }
        } catch (e) {
            console.log('[SFU Produce] Could not hook PC events:', e.message);
        }

        transport.on('connect', ({ dtlsParameters }, callback, errback) => {
            sendBroadcastSignal(ss, {
                type: 'sfu-connect-transport',
                transportId: transport.id,
                dtlsParameters,
            });
            _waitForSfuMessage(streamId, 'sfu-transport-connected')
                .then(() => callback())
                .catch(errback);
        });

        transport.on('produce', ({ kind, rtpParameters }, callback, errback) => {
            sendBroadcastSignal(ss, {
                type: 'sfu-produce',
                transportId: transport.id,
                kind,
                rtpParameters,
            });
            _waitForSfuMessage(streamId, 'sfu-produced')
                .then((msg) => callback({ id: msg.id }))
                .catch(errback);
        });

        transport.on('connectionstatechange', (connState) => {
            console.log('[SFU Produce] Transport state:', connState);
            // Only the stream's current transport counts: a late event from one already replaced (or closed by
            // _cleanupSfuProduce itself) must not tear down the producers that replaced it.
            const current = () => { const s = _sfuProduceStates.get(streamId); return !!s && s.active && s.transport === transport; };
            if (state.disconnectTimer) { clearTimeout(state.disconnectTimer); state.disconnectTimer = null; }
            // The server's log gets the send connection's changes (a flip at 04:14 on 12-17 lost it with nothing logged).
            if (connState !== 'new' && connState !== 'connecting' && (connState !== 'connected' || state.wasLost)) {
                _bcCamDiag(getStreamState(streamId), 'sfu-' + connState, { after_ms: state.lostAt ? Date.now() - state.lostAt : null });
            }
            if (connState === 'disconnected' || connState === 'failed') { state.wasLost = true; if (!state.lostAt) state.lostAt = Date.now(); }
            if (connState === 'connected') { state.lostAt = 0; }
            if (connState === 'connected') {
                console.log('[SFU Produce] Transport connected — RTP data flowing to SFU');
                _goLiveMarkOnce('transport', streamId);
                _sfuProduceRetries.delete(streamId);
            }
            // Drive the broadcaster status label off the REAL ingest transport state,
            // not just the signaling socket — otherwise it stays stuck on "Connecting…".
            updateBroadcastStatusFromConnections(streamId);
            if (connState === 'disconnected') {
                // A phone changing networks often stays "disconnected" rather than reaching "failed": 12 s of it is a
                // lost transport too.
                state.disconnectTimer = setTimeout(() => {
                    state.disconnectTimer = null;
                    if (current() && transport.connectionState !== 'connected') _sfuProduceLost(streamId, 'disconnected 12 s');
                }, SFU_DISCONNECTED_MS);
            }
            if ((connState === 'failed' || connState === 'closed') && current()) {
                // Log ICE/DTLS stats before cleanup for debugging
                try {
                    transport.getStats().then(stats => {
                        stats.forEach(s => {
                            if (s.type === 'transport' || s.type === 'candidate-pair' || s.type === 'local-candidate' || s.type === 'remote-candidate') {
                                console.log(`[SFU Produce] Transport stats (${s.type}):`, JSON.stringify(s));
                            }
                        });
                    }).catch(() => {});
                } catch {}
                _sfuProduceLost(streamId, connState);
            }
        });

        // Step 4: Produce video + audio tracks. The server asks for this a second after the broadcaster connects; a
        // camera still starting then (or re-acquired by the recovery handlers) used to leave the stream audio only for
        // good: stream 2827 (2026-10-30) showed the streamer her own camera while viewers and the recording had no
        // picture. So wait a few seconds for a video track, and a track that arrives later is produced by
        // _syncSfuProducerTracks.
        const liveStream = () => (getStreamState(streamId) || ss).localStream;
        let videoTrack = liveStream() && liveStream().getVideoTracks()[0];
        if (!videoTrack) {
            console.warn('[SFU Produce] No video track yet: waiting up to ' + (SFU_VIDEO_WAIT_MS / 1000) + ' s for the camera');
            const until = Date.now() + SFU_VIDEO_WAIT_MS;
            while (!videoTrack && state.active && Date.now() < until) {
                await new Promise((r) => setTimeout(r, 250));
                videoTrack = liveStream() && liveStream().getVideoTracks()[0];
            }
        }
        const audioTrack = liveStream() && liveStream().getAudioTracks()[0];
        _bcHoldSwitches(getStreamState(streamId) || ss);   // sent as the stream's Mic and Camera switches say (plan 71)

        if (videoTrack) {
            const opts = sfuVideoProduceOptions(device, videoTrack);
            try {
                state.videoProducer = await transport.produce(opts);
            } catch (err) {
                // A browser that refuses the chosen codec sends the router's first, as before.
                if (!opts.codec) throw err;
                console.warn('[SFU Produce] ' + opts.codec.mimeType + ' refused (' + err.message + ') — sending the default codec');
                delete opts.codec;
                state.videoProducer = await transport.produce(opts);
            }
            await applyVideoSenderPrefs(state.videoProducer);
            const sent = state.videoProducer.rtpParameters && state.videoProducer.rtpParameters.codecs ? state.videoProducer.rtpParameters.codecs[0] : null;
            console.log('[SFU Produce] Video producer:', state.videoProducer.id, sent ? sent.mimeType : '', `≤${Math.round(getTargetVideoBitrate() / 1000)} kbps ≤${getBroadcastFrameRate()} fps`);
        }
        if (audioTrack) {
            state.audioProducer = await transport.produce({ track: audioTrack, stopTracks: false });
            console.log('[SFU Produce] Audio producer:', state.audioProducer.id);
        }

        console.log('[SFU Produce] Producing into local SFU for stream', streamId);
        if (state.videoProducer || state.audioProducer) _goLiveMarkOnce('produce', streamId);

        // Producers now exist — reflect "live" in the status label immediately,
        // even if the transport 'connected' event already fired before this point.
        updateBroadcastStatusFromConnections(streamId);

        // Log internal PC state after producing (PC is now fully set up)
        try {
            const pc = transport._handler?._pc;
            if (pc) {
                console.log('[SFU Produce] Post-produce PC state — signaling:', pc.signalingState, 'ice:', pc.iceConnectionState, 'gathering:', pc.iceGatheringState, 'connection:', pc.connectionState);
                const localDesc = pc.localDescription;
                const remoteDesc = pc.remoteDescription;
                console.log('[SFU Produce] Local SDP type:', localDesc?.type, 'Remote SDP type:', remoteDesc?.type);
                if (remoteDesc?.sdp) {
                    // Log ICE-related lines from remote SDP
                    const iceLines = remoteDesc.sdp.split('\n').filter(l => l.startsWith('a=candidate') || l.startsWith('a=ice-'));
                    console.log('[SFU Produce] Remote SDP ICE lines:', iceLines.join(' | '));
                }
            }
        } catch (e) {
            console.log('[SFU Produce] Could not log post-produce PC state:', e.message);
        }

        const tracks = liveStream() ? `tracks=v${liveStream().getVideoTracks().length}a${liveStream().getAudioTracks().length}` : 'tracks=none';
        sendBroadcastSignal(ss, { type: 'sfu-produce-status', status: 'ok', detail: `video=${!!state.videoProducer} audio=${!!state.audioProducer} ${tracks}` });
        if (state.statsTimer) clearInterval(state.statsTimer);
        state.statsTimer = setInterval(() => { _bcSendStats(streamId).catch(() => {}); }, BC_SEND_STATS_MS);
        if (!state.videoProducer) {
            // The streamer must know: their preview may still show the camera while viewers see none.
            toast('Viewers are not getting your camera yet. It will start as soon as the camera does; if it does not, switch the camera off and on.', 'warning');
        }
        // True only when something is really produced: a run that made neither a picture nor a sound is not a recovery,
        // and neither is one whose state was cleaned up or replaced while it ran.
        answer = _sfuStateProducing(streamId, state);
    } catch (err) {
        console.error('[SFU Produce] Failed:', err.message);
        sendBroadcastSignal(ss, { type: 'sfu-produce-status', status: 'error', error: err.message });
        // Only this attempt's own state is cleaned up: one that replaced it meanwhile keeps producing.
        if (_sfuProduceStates.get(streamId) === state) _cleanupSfuProduce(streamId);
    } finally {
        // Whoever waits on this attempt hears its outcome, whatever became of it.
        state.outcome = null;
        settleOutcome(answer);
    }
    return answer;
}

function _cleanupSfuProduce(streamId) {
    const state = _sfuProduceStates.get(streamId);
    if (!state) return;

    state.active = false;
    if (state.disconnectTimer) { clearTimeout(state.disconnectTimer); state.disconnectTimer = null; }
    if (state.statsTimer) { clearInterval(state.statsTimer); state.statsTimer = null; }
    if (state.videoProducer) { try { state.videoProducer.close(); } catch {} }
    if (state.audioProducer) { try { state.audioProducer.close(); } catch {} }
    if (state.transport) { try { state.transport.close(); } catch {} }
    _sfuProduceStates.delete(streamId);
    _sfuPendingMessages.delete(streamId);

    // Notify server we stopped producing
    const ss = getStreamState(streamId);
    if (ss) sendBroadcastSignal(ss, { type: 'sfu-stop-produce' });

    console.log('[SFU Produce] Cleaned up for stream', streamId);
}

/**
 * Replace video/audio tracks in the local SFU mediasoup producers after a live track switch.
 * This ensures server-side SFU consumers (VOD restream, etc.) receive the updated tracks.
 * Called after any track switch — camera, mic, screen share toggle, etc.
 */
/** Produce the video track on the send transport (the codec-less retry is the late-camera path's, kept). */
async function _sfuProduceVideoNow(state, videoTrack) {
    const opts = sfuVideoProduceOptions(state.device, videoTrack);
    try { return await state.transport.produce(opts); } catch (err) {
        if (!opts.codec) throw err;
        delete opts.codec;
        return await state.transport.produce(opts);
    }
}

async function _syncSfuProducerTracks(streamId) {
    const ss = getStreamState(streamId);
    if (!ss?.localStream) return;
    _bcHoldSwitches(ss);
    const state = _sfuProduceStates.get(streamId);
    if (!state?.active) return;
    const videoTrack = ss.localStream.getVideoTracks()[0] || null;
    const audioTrack = ss.localStream.getAudioTracks()[0] || null;
    // A kind with no producer yet (the camera or microphone arrived after producing started) is produced now, so it
    // reaches viewers and the recording (the server's recorder rolls to a part that has it).
    if (!state.videoProducer && videoTrack && state.transport && state.device && !state.transport.closed) {
        try {
            state.videoProducer = await _sfuProduceVideoNow(state, videoTrack);
            await applyVideoSenderPrefs(state.videoProducer);
            console.log('[SFU] Video producer created for a camera that arrived late:', state.videoProducer.id);
            sendBroadcastSignal(ss, { type: 'sfu-produce-status', status: 'ok', detail: 'video=true audio=' + !!state.audioProducer + ' late-video' });
            toast('Your camera is live now', 'success');
        } catch (e) {
            console.warn('[SFU] Late video produce failed:', e.message);
        }
    }
    if (!state.audioProducer && audioTrack && state.transport && !state.transport.closed) {
        try {
            state.audioProducer = await state.transport.produce({ track: audioTrack, stopTracks: false });
            console.log('[SFU] Audio producer created for a microphone that arrived late:', state.audioProducer.id);
        } catch (e) {
            console.warn('[SFU] Late audio produce failed:', e.message);
        }
    }
    if (state.videoProducer && videoTrack) {
        try {
            await state.videoProducer.replaceTrack({ track: videoTrack });
            console.log('[SFU] Video producer track replaced');
            // The encoder may now be sending frames built on the old camera's picture (a flip changes size and
            // orientation): a keyframe is what unfreezes viewers (stream 3407 froze for 34 s on a flip). The
            // server PLIs every consumer of this producer; when the size changed, a short mute/unmute blip also
            // makes Chrome restart its encoder at once instead of waiting for the next periodic keyframe.
            sendBroadcastSignal(ss, { type: 'sfu-track-replaced', kind: 'video' });
            if (ss._bcSwitchKeyframeBlip) {
                ss._bcSwitchKeyframeBlip = false;
                try {
                    videoTrack.enabled = false;
                    setTimeout(() => { if (videoTrack.readyState === 'live' && !ss._camOff) videoTrack.enabled = true; }, 60);
                } catch { /* the server's keyframe ask still went out */ }
            }
        } catch (e) {
            console.warn('[SFU] Video replaceTrack failed:', e.message);
            _bcCamDiag(ss, 'sfu-replace-failed', { error: String(e && e.message).slice(0, 100) });
            // A closed producer can never take the new track: produce it again now, in place, rather than leaving
            // viewers frozen until a full restart notices. (A dead transport is the produce-again path's; this is
            // a dead producer on a live one.)
            if (state.videoProducer.closed && state.transport && state.device && !state.transport.closed) {
                try { state.videoProducer.close(); } catch { /* */ }
                state.videoProducer = null;
                try {
                    state.videoProducer = await _sfuProduceVideoNow(state, videoTrack);
                    await applyVideoSenderPrefs(state.videoProducer);
                    console.log('[SFU] Video producer recreated after replaceTrack failure:', state.videoProducer.id);
                    sendBroadcastSignal(ss, { type: 'sfu-produce-status', status: 'ok', detail: 'video=true audio=' + !!state.audioProducer + ' replaced-failed' });
                } catch (e2) {
                    console.warn('[SFU] Video re-produce after replaceTrack failure failed:', e2.message);
                }
            }
        }
    }
    if (state.audioProducer && audioTrack) {
        try {
            await state.audioProducer.replaceTrack({ track: audioTrack });
            console.log('[SFU] Audio producer track replaced');
        } catch (e) {
            console.warn('[SFU] Audio replaceTrack failed:', e.message);
        }
    }
}

/**
 * Show a non-blocking UI warning when the browser attaches a different device
 * than was explicitly requested. Does not block the stream — just informs the user.
 */
function _warnDeviceMismatch(kind) {
    const label = kind === 'camera' ? 'camera' : 'microphone';
    console.warn(`[Broadcast] Device mismatch: browser may have attached a different ${label} than selected.`);
    // Show a non-intrusive info toast (not an error — stream is still live)
    toast(
        `Note: Chrome may not have used your selected ${label}. If the wrong device is active, try selecting it again or change Chrome’s site settings for this page.`,
        'info'
    );
}

/**
 * Re-enumerate devices and warn if the currently active device has been unplugged.
 * Called automatically on 'devicechange' events.
 */
async function _checkActiveDevicePresence() {
    const ss = getActiveStreamState();
    if (!ss?.localStream) return;
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoIds = new Set(devices.filter(d => d.kind === 'videoinput').map(d => d.deviceId));
        const audioIds = new Set(devices.filter(d => d.kind === 'audioinput').map(d => d.deviceId));
        const vt = ss.localStream.getVideoTracks()[0];
        const at = ss.localStream.getAudioTracks()[0];
        if (vt && vt.readyState !== 'ended') {
            const activeCam = vt.getSettings().deviceId;
            if (activeCam && activeCam !== 'default' && !videoIds.has(activeCam)) {
                console.warn('[Broadcast] Active camera device removed from system:', activeCam);
                toast('Camera device unplugged. Select a replacement camera to continue broadcasting.', 'error');
            }
        }
        if (at && at.readyState !== 'ended') {
            const activeMic = at.getSettings().deviceId;
            if (activeMic && activeMic !== 'default' && !audioIds.has(activeMic)) {
                console.warn('[Broadcast] Active microphone device removed from system:', activeMic);
                toast('Microphone device unplugged. Select a replacement mic to continue broadcasting.', 'error');
            }
        }
    } catch { /* non-critical */ }
}

/**
 * Rebuild the screen-share audio mix when the user changes mic during screen share.
 * Stops the old mic stream, acquires the new one, and re-mixes with desktop audio.
 * Propagates the new audio track to all viewer connections and SFU producers.
 */
async function _rebuildScreenShareAudio(audioId, streamId) {
    const ss = getStreamState(streamId);
    if (!ss || !ss._screenStream) return;
    const screenAudioTracks = ss._screenStream.getAudioTracks();

    // Stop existing mic stream
    if (ss._micStream) {
        ss._micStream.getTracks().forEach(t => t.stop());
        ss._micStream = null;
    }
    // The mixer keeps its output track across a device swap — see _ensureAudioMixer.

    // Acquire the new mic (if audioId is not null and mic is enabled)
    let newMicStream = null;
    if (audioId && ss._micEnabled) {
        const audioConstraints = buildAudioConstraints(broadcastState.settings, audioId);
        try {
            newMicStream = await _getUserMediaWithTimeout({ audio: audioConstraints, video: false });
            // Verify the device was attached correctly
            const appliedMic = newMicStream.getAudioTracks()[0]?.getSettings?.().deviceId;
            if (audioId !== 'default' && appliedMic && appliedMic !== audioId) {
                console.warn('[Broadcast] Screen share mic mismatch: requested', audioId, 'got', appliedMic);
                _warnDeviceMismatch('mic');
            }
        } catch (err) {
            // Exact constraint rejected — retry soft
            if ((err.name === 'OverconstrainedError' || err.name === 'NotFoundError') && audioId !== 'default') {
                const softAudio = buildAudioConstraints(broadcastState.settings, audioId, { soft: true });
                try { newMicStream = await _getUserMediaWithTimeout({ audio: softAudio, video: false }); _warnDeviceMismatch('mic'); } catch {}
            }
        }
    }

    // Point the mixer at the new device. Its OUTPUT track is unchanged, so viewers, the
    // VOD recorder and every restream carry on with the track they already hold — a mic
    // swap mid-stream is now inaudible as a glitch rather than a silent failure.
    _ensureAudioMixer(ss);
    if (screenAudioTracks.length > 0) _mixSetSource(ss, 'desktop', new MediaStream(screenAudioTracks));
    _mixSetSource(ss, 'mic', newMicStream);
    ss._micStream = newMicStream;

    const finalAudioTrack = _mixOutputTrack(ss);
    if (!finalAudioTrack) {
        if (!newMicStream) toast('Could not acquire microphone for screen share', 'error');
        return;
    }

    // Only touches anything on the one-off migration from a pre-mixer session.
    const published = ss.localStream?.getAudioTracks()[0] || null;
    if (published !== finalAudioTrack && ss.localStream) {
        if (published) ss.localStream.removeTrack(published);
        ss.localStream.addTrack(finalAudioTrack);
        _republishAudioTrack(streamId, finalAudioTrack);
    }
    toast(newMicStream ? 'Microphone updated (screen share mode)' : 'Microphone off (screen share mode)', 'success');
}

/**
 * What the server really receives (ingest-health, every 5 s; plan L23 R2). The sender's own stats can look fine while
 * no picture reaches the server (stream 2827: the camera was never produced), so two reports in a row with the camera
 * on and no video arriving mark the stream "No picture" (the health pill and card) and say once what to do.
 */
function _applyIngestHealth(streamId, ss, msg) {
    ss.ingestHealth = msg;
    const vt = ss.localStream && ss.localStream.getVideoTracks()[0];
    const camOn = !!(vt && vt.readyState === 'live' && vt.enabled);
    const video = msg.video || {};
    const noPicture = camOn && (!video.present || video.kbps === 0);
    ss._ingestBad = noPicture ? (ss._ingestBad || 0) + 1 : 0;
    ss.ingestNoPicture = ss._ingestBad >= 2;
    if (ss.ingestNoPicture && !ss._ingestWarned && broadcastState.activeStreamId === streamId) {
        ss._ingestWarned = true;
        toast('Viewers aren\'t getting your camera. Switch the camera off and on, or close any other app that uses it.', 'warning');
    }
    if (!ss.ingestNoPicture) ss._ingestWarned = false;
    // Nothing at all (11-28: streams 3080, 3096 and 3097 sent no picture and no sound for minutes while they counted as
    // live): with the camera off too, three reports in a row (~15 s) with neither picture nor sound say what to do, once.
    // A camera that is on is the warning above; sound or a picture arriving clears this one.
    const audio = msg.audio || {};
    const nothing = !video.present && !audio.present;
    ss._ingestEmpty = nothing ? (ss._ingestEmpty || 0) + 1 : 0;
    if (!camOn && ss._ingestEmpty >= 3 && !ss._emptyWarned && broadcastState.activeStreamId === streamId) {
        ss._emptyWarned = true;
        toast('You\'re live, but no picture or sound is reaching viewers yet. Turn on your camera or microphone, or share your screen.', 'warning');
    }
    if (!nothing) ss._emptyWarned = false;
}

async function handleSignalingMessage(streamId, msg, sourceWs = null) {
    const ss = getStreamState(streamId);
    if (!ss) return;
    // A delayed frame from a replaced socket must never change the active connection's retry schedule or status.
    if (sourceWs && ss.signalingWs !== sourceWs) return;
    switch (msg.type) {
        case 'caption-cue':
            _dispatchCaptionCue(streamId, msg);
            break;
        case 'ingest-health':
            _applyIngestHealth(streamId, ss, msg);
            break;
        case 'viewer-count':
            _perStreamViewerCounts.set(streamId, msg.count || 0);
            _updateTabViewerCount(streamId, msg.count || 0);
            _updateTotalViewerCount();
            break;
        case 'welcome':
            window.__bcCaptionsEnabled = msg.captions === true;
            console.log(`[Broadcast] Stream ${streamId} welcome:`, msg);
            // Only the server's authenticated welcome ends a deploy's fast reconnect ladder; a socket that opens but
            // closes before this (draining instance, auth failure) keeps retrying quickly.
            ss._serverRestartAt = 0;
            ss._serverRestartReconnectMs = 0;
            _bcPressedFor.delete(streamId);   // the press was heard: a later reconnect of this page is an automatic one
            if (ss._answer) ss._answer();
            // Store server-provided ICE servers (includes TURN if configured)
            if (msg.iceServers && Array.isArray(msg.iceServers)) {
                ss._serverIceServers = msg.iceServers;
            }
            break;
        case 'server-restarting':
            // A deploy announced itself: the next close reconnects right away, keeping this broadcast.
            _bcServerRestarting(ss, msg);
            if (broadcastState.activeStreamId === streamId) updateBroadcastStatus('checking');
            break;
        case 'error': toast(msg.message || 'Broadcast error', 'error'); break;
        // 11-17 (Maticus streamed 16 minutes not knowing the server could not record): the server says when it cannot
        // record this stream, once, and when it records again.
        case 'recording-status':
            if (msg.state === 'refused' && !ss._recordWarned) {
                ss._recordWarned = true;
                toast(msg.message || 'This stream is not being recorded right now. You are still live, and it keeps trying.', 'warning');
            } else if (msg.state === 'recording' && ss._recordWarned) {
                ss._recordWarned = false;
                toast('Recording again from here on.', 'success');
            }
            break;

        // ── SFU Produce (for server-side WebRTC → RTMP restreaming) ──
        case 'pong':
            ss._pongAt = Date.now();   // _bcCheckAfterNetworkChange: the socket answers
            break;
        case 'sfu-produce-request':
            // Server is asking us to produce our tracks into the Mediasoup SFU
            // so the restream manager can consume them via PlainRtpTransport
            _sfuProduceRequested(streamId, msg);
            break;
        case 'sfu-capabilities':
        case 'sfu-transport-created':
        case 'sfu-transport-connected':
        case 'sfu-produced':
        case 'sfu-resumed':
        case 'sfu-error':
            // These are handled by the SFU produce flow's promise-based handlers
            _resolveSfuMessage(streamId, msg);
            break;
    }
}

/* ── UI Updates ──────────────────────────────────────────────── */

/** Per-stream viewer counts from signaling, keyed by streamId */
const _perStreamViewerCounts = new Map();

function updateBroadcastStatus(state) {
    const el = document.getElementById('bc-connection-status'); if (!el) return;
    // Determine streaming method label from active stream
    // Connected says nothing (it used to print the protocol, "WEBRTC"); only trouble shows.
    const map = {
        connected:    { text: '',               cls: 'bc-status-good is-quiet' },
        checking:     { text: 'Connecting…',    cls: 'bc-status-warn' },
        completed:    { text: '',               cls: 'bc-status-good is-quiet' },
        disconnected: { text: 'Reconnecting…',  cls: 'bc-status-bad'  },
        failed:       { text: 'Failed',          cls: 'bc-status-bad'  },
        error:        { text: 'Error',           cls: 'bc-status-bad'  },
        new:          { text: 'Starting…',       cls: 'bc-status-warn' },
    };
    const s = map[state] || { text: state, cls: '' };
    el.textContent = s.text; el.className = 'bc-connection-status ' + s.cls;

    // Disconnect alert banner
    if (state === 'disconnected' || state === 'failed') {
        showDisconnectAlert(state === 'failed' ? 'connection failed' : 'reconnecting...');
    } else if (state === 'connected' || state === 'completed') {
        dismissDisconnectAlert();
    }
}

function _updateTabViewerCount(streamId, count) {
    const badge = document.querySelector(`.bc-tab-viewers[data-stream-id="${streamId}"]`);
    if (badge) badge.innerHTML = `<i class="fa-solid fa-user-group"></i> ${count}`;
}

/* ── Where people are watching: OpenVibe, RobotStreamer and each restream platform ──
   The broadcaster's count is the one viewers see: the server's places for the stream (server/streaming/viewer-places.js,
   in GET /streams/channel/<you>), from its own polls of Twitch, Kick, YouTube and RobotStreamer. This page used to ask
   with its restream panel's destination list, which was empty when the page loaded before a slot was picked, so a
   phone's count left every platform out (owner, 2026-10-26). OpenVibe's own count is the larger of signaling's count
   (instant) and the server's. A tap on the phone studio's count lists the places (broadcast-studio.js). */
let _viewerPlacesTimer = null;
let _viewerPlacesFirst = null;
let _serverViewerPlaces = [];

function _startViewerPlacesPoll() {
    if (_viewerPlacesTimer) return;
    _viewerPlacesFirst = setTimeout(_pollViewerPlaces, 3000);
    _viewerPlacesTimer = setInterval(_pollViewerPlaces, 20000);
}

function _stopViewerPlacesPoll() {
    clearTimeout(_viewerPlacesFirst); _viewerPlacesFirst = null;
    clearInterval(_viewerPlacesTimer); _viewerPlacesTimer = null;
    _serverViewerPlaces = [];
}

async function _pollViewerPlaces() {
    if (!currentUser || document.hidden) return;
    try {
        const data = await api(`/streams/channel/${encodeURIComponent(currentUser.username)}?pollOnly=1&mine=1`);
        const live = (data.streams || []).filter((s) => s && s.is_live);
        // The streams this page sends; a stream from OBS (or another device) is not in it, and then all of yours count.
        const here = live.filter((s) => broadcastState.streams.has(s.id));
        _serverViewerPlaces = _mergeViewerPlaces((here.length ? here : live).map((s) => (s.viewer_places && s.viewer_places.places) || []));
    } catch { /* keep the last answer */ }
    _updateTotalViewerCount();
}

/** Several streams' places as one list: the same platform's counts add up; null (live, no count) stays null alone. */
function _mergeViewerPlaces(lists) {
    const out = [];
    for (const list of lists) {
        for (const p of list) {
            const same = out.find((o) => o.key === p.key && o.name === p.name);
            if (!same) { out.push({ ...p }); continue; }
            if (p.count != null) same.count = (same.count || 0) + p.count;
            if (!same.url) same.url = p.url;
            if (p.counted === false) same.counted = false;
        }
    }
    return out;
}

/** This page's places, OpenVibe first. */
function broadcastViewerPlaces() {
    let signaled = 0;
    for (const [, c] of _perStreamViewerCounts) signaled += c;
    const server = _serverViewerPlaces.find((p) => p.key === 'openvibe');
    const here = Math.max(signaled, server ? Number(server.count) || 0 : 0);
    return [{ key: 'openvibe', name: 'OpenVibe', count: here }, ..._serverViewerPlaces.filter((p) => p.key !== 'openvibe')];
}

/** The info bar's count opens where people are watching (viewer-places.js), as the phone studio's pill does. */
function toggleBroadcastViewerPlaces(anchor) {
    if (window.OVViewerPlaces) OVViewerPlaces.toggle(anchor, broadcastViewerPlaces, { below: true });
}

function _updateTotalViewerCount() {
    const places = broadcastViewerPlaces();
    const total = places.reduce((n, p) => n + (p.counted === false ? 0 : (Number(p.count) || 0)), 0);
    // The browser view's info bar, and the OBS / JSMPEG / WHIP panels' own counts.
    for (const id of ['bc-viewer-count', 'bc-rtmp-viewer-count', 'bc-jsmpeg-viewer-count', 'bc-whip-viewer-count']) {
        const el = document.getElementById(id);
        if (el) el.textContent = total;
    }
    const rs = places.find((p) => p.key === 'robotstreamer');
    const rsEl = document.getElementById('bc-rs-viewer-count');
    if (rsEl) {
        if (rs && rs.count > 0) { rsEl.style.display = ''; rsEl.querySelector('strong').textContent = rs.count; }
        else rsEl.style.display = 'none';
    }
    _updatePlatformViewerBadges(places);
    if (window.OVViewerPlaces) OVViewerPlaces.update();
}

/** The info bar's line per place (OpenVibe too, once there is anywhere else): "5 on Twitch". RobotStreamer has its own. */
function _updatePlatformViewerBadges(places) {
    const container = document.getElementById('bc-platform-viewer-badges');
    if (!container) return;
    const shown = places.length > 1 ? places.filter((p) => p.key !== 'robotstreamer') : [];
    const colors = { openvibe: 'var(--accent)', twitch: '#9146ff', kick: '#53fc18', youtube: '#ff0000', custom: '#888' };
    const icons = { openvibe: 'fa-solid fa-house-signal', twitch: 'fa-brands fa-twitch', kick: 'fa-brands fa-kickstarter-k', youtube: 'fa-brands fa-youtube', custom: 'fa-solid fa-globe' };
    container.replaceChildren(...shown.map((p) => {
        const item = document.createElement('div');
        item.className = 'bc-info-item';
        item.style.color = colors[p.key] || colors.custom;
        const icon = document.createElement('i');
        icon.className = icons[p.key] || icons.custom;
        const n = document.createElement('strong');
        n.textContent = p.count == null ? 'live' : p.count;
        if (p.count == null) n.style.opacity = '0.7';
        item.append(icon, ' ', n, ` on ${p.name}`);
        return item;
    }));
}

/* ── Broadcaster Controls ─────────────────────────────────────── */

/** Toggle broadcast page mobile chat bottom sheet */
let _bcMobileChatOpen = false;
const _bcSheets = new Set();
const _bcSheetOpeners = new Map();
let _bcPageBeforeSheet = null;
let _bcSheetKeysBound = false;
function _bcLockSheet(id, opener) {
    if (_bcSheets.has(id)) return;
    if (!_bcPageBeforeSheet) {
        const html = document.documentElement, body = document.body, y = window.scrollY;
        const gap = Math.max(0, window.innerWidth - html.clientWidth);
        _bcPageBeforeSheet = { y, overflow: html.style.overflow, padding: html.style.paddingRight,
            position: body.style.position, top: body.style.top, left: body.style.left, right: body.style.right, width: body.style.width };
        if (gap) html.style.paddingRight = `${(parseFloat(getComputedStyle(html).paddingRight) || 0) + gap}px`;
        html.style.overflow = 'hidden';
        body.style.position = 'fixed'; body.style.top = `-${y}px`;
        body.style.left = '0'; body.style.right = '0'; body.style.width = '100%';
    }
    _bcSheets.add(id); _bcSheetOpeners.set(id, opener);
    if (!_bcSheetKeysBound) {
        _bcSheetKeysBound = true;
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            if (_bcSheets.has('camera')) { e.preventDefault(); closeCameraSwitcher(); }
            else if (_bcSheets.has('chat')) { e.preventDefault(); toggleBroadcastMobileChat(); }
        }, true);
    }
}
function _bcUnlockSheet(id) {
    if (!_bcSheets.delete(id)) return;
    const opener = _bcSheetOpeners.get(id); _bcSheetOpeners.delete(id);
    if (!_bcSheets.size && _bcPageBeforeSheet) {
        const s = _bcPageBeforeSheet, html = document.documentElement, body = document.body;
        _bcPageBeforeSheet = null;
        html.style.overflow = s.overflow; html.style.paddingRight = s.padding;
        body.style.position = s.position; body.style.top = s.top;
        body.style.left = s.left; body.style.right = s.right; body.style.width = s.width;
        window.scrollTo(0, s.y);
    }
    if (opener?.isConnected) opener.focus({ preventScroll: true });
}
function _bcDragSheet(head, panel, close) {
    if (!head || head.__bcDragSheet) return;
    head.__bcDragSheet = true;
    let start = null;
    head.addEventListener('pointerdown', (e) => {
        if (e.pointerType !== 'touch' || e.target.closest('button, a, input')) return;
        start = { id: e.pointerId, y: e.clientY };
        try { head.setPointerCapture(e.pointerId); } catch (_) { /* interrupted gesture */ }
    });
    head.addEventListener('pointermove', (e) => { if (start && start.id === e.pointerId) panel.style.translate = `0 ${Math.max(0, e.clientY - start.y)}px`; });
    const end = (e) => {
        if (!start || start.id !== e.pointerId) return;
        const dy = e.clientY - start.y; start = null; panel.style.translate = '';
        if (dy > 90) close();
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
}
function toggleBroadcastMobileChat() {
    const sidebar = document.getElementById('bc-chat-sidebar');
    const fab = document.getElementById('bc-mobile-chat-toggle');
    if (!sidebar) return;
    _bcMobileChatOpen = !_bcMobileChatOpen;
    sidebar.classList.toggle('mobile-chat-open', _bcMobileChatOpen);
    document.body.classList.toggle('mobile-chat-visible', _bcMobileChatOpen);
    if (_bcMobileChatOpen) {
        _bcLockSheet('chat', fab);
        _bcDragSheet(sidebar.querySelector('.chat-header'), sidebar, toggleBroadcastMobileChat);
    } else _bcUnlockSheet('chat');
    if (fab) {
        const icon = fab.querySelector('i');
        if (icon) icon.className = _bcMobileChatOpen ? 'fa-solid fa-xmark' : 'fa-solid fa-comment';
    }
    if (_bcMobileChatOpen) {
        const msgs = document.getElementById('bc-chat-messages');
        if (msgs) msgs.scrollTop = msgs.scrollHeight;
        // setUnreadBadge lives in chat.js and is the single decision point for badge visibility;
        // fall back to the manual reset if chat has not loaded on this page.
        const badge = document.getElementById('bc-mobile-chat-badge');
        if (typeof setUnreadBadge === 'function') setUnreadBadge(badge, 0);
        else if (badge) { badge.style.display = 'none'; badge.textContent = '0'; }
    }
}
/** Show/hide the broadcast mobile chat FAB based on screen size and live state */
function updateBroadcastMobileChatFab() {
    const fab = document.getElementById('bc-mobile-chat-toggle');
    if (!fab) return;
    const isLive = broadcastState.streams.size > 0;
    const isMobile = window.innerWidth <= 768;
    // On mobile, chat sidebar stacks below main content and may be scrolled off screen.
    // Show the FAB so users can toggle it as an overlay.
    fab.style.display = (isLive && isMobile) ? 'flex' : 'none';
}

/** Detect if the broadcast preview video is vertical and toggle a class on the container */
function _detectBroadcastVerticalPreview(stream) {
    const container = document.querySelector('.bc-video-container');
    if (!container || !stream) return;
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) return;
    const settings = videoTrack.getSettings();
    if (settings.width && settings.height) {
        container.classList.toggle('bc-vertical-preview', settings.height > settings.width);
    }
}

/** Re-detect vertical preview for the currently active stream */
function _refreshVerticalPreview() {
    try {
        const ss = getActiveStreamState();
        if (ss?.localStream) _detectBroadcastVerticalPreview(ss.localStream);
    } catch { /* ignore if no active stream */ }
}

/* ── Orientation & Resize Listeners for Camera Rotation ──── */
(function _initOrientationHandlers() {
    // Re-enumerate devices when hardware is connected/disconnected.
    // Preserves the desired selection and warns if the active device disappears.
    if (navigator.mediaDevices && !navigator.mediaDevices._openvibeDevicechangeListening) {
        navigator.mediaDevices._openvibeDevicechangeListening = true;
        navigator.mediaDevices.addEventListener('devicechange', async () => {
            console.log('[Broadcast] Device change detected — re-enumerating devices');
            // Enumerate-only: a hardware event is not a press, so it must never ask for the camera or mic here.
            // Permission still comes only from the "Turn on camera / microphone" press (requestMediaPermissions).
            await refreshDeviceLists().catch(() => {});
            // The Go Live card follows too (a camera or headset plugged in or out), so it needs no refresh button.
            if (document.getElementById('bc-create-camera') && navigator.mediaDevices) {
                await navigator.mediaDevices.enumerateDevices().then(_populateCreateDeviceDropdowns).catch(() => {});
            }
            await _checkActiveDevicePresence();
        });
    }
    // Listen for device orientation changes (mobile rotation)
    if ('orientation' in screen) {
        try {
            screen.orientation.addEventListener('change', () => {
                _refreshVerticalPreview();
                updateBroadcastMobileChatFab();
            });
        } catch { /* orientation API not supported */ }
    }
    // Fallback: legacy orientationchange event
    window.addEventListener('orientationchange', () => {
        // Delay slightly — track dimensions may take a moment to update
        setTimeout(() => {
            _refreshVerticalPreview();
            updateBroadcastMobileChatFab();
        }, 300);
    });
    // Also re-check on window resize
    let _resizeTimer;
    window.addEventListener('resize', () => {
        clearTimeout(_resizeTimer);
        _resizeTimer = setTimeout(() => {
            _refreshVerticalPreview();
            updateBroadcastMobileChatFab();
        }, 200);
    });
})();

function closeCameraSwitcher() {
    const sheet = document.getElementById('bc-camera-sheet');
    if (sheet) sheet.style.display = 'none';
    _bcUnlockSheet('camera');
}

function _renderCameraSwitcherChoices(devices, activeCameraId) {
    const list = document.getElementById('bc-camera-sheet-list');
    if (!list) return;
    list.innerHTML = '';

    const options = [{ deviceId: 'default', label: 'System Default Camera', _default: true }, ...devices];
    options.forEach((device, index) => {
        const current = (activeCameraId || 'default') === device.deviceId;
        const meta = device._default
            ? { icon: 'fa-solid fa-sparkles', title: 'Default Camera', detail: 'Let the browser choose the preferred camera for this device.' }
            : _describeCameraRole(device, index - 1);
        const titleText = device._default ? 'System Default Camera' : (device.label || meta.title);
        const subtitleText = device._default ? meta.detail : `${meta.title} • ${meta.detail}`;

        const button = document.createElement('button');
        button.type = 'button';
        button.className = `bc-camera-choice${current ? ' is-active' : ''}`;
        button.innerHTML = `
            <span class="bc-camera-choice-icon"><i class="${meta.icon}"></i></span>
            <span class="bc-camera-choice-body">
                <span class="bc-camera-choice-title">
                    <span>${titleText}</span>
                    ${current ? '<span class="bc-camera-choice-badge">Live</span>' : ''}
                </span>
                <span class="bc-camera-choice-subtitle">${subtitleText}</span>
            </span>
            <span class="bc-camera-choice-arrow"><i class="fa-solid fa-chevron-right"></i></span>
        `;
        button.addEventListener('click', () => chooseBroadcastCamera(device.deviceId, button));
        list.appendChild(button);
    });
}

async function openCameraSwitcher() {
    const sheet = document.getElementById('bc-camera-sheet');
    const list = document.getElementById('bc-camera-sheet-list');
    if (!sheet || !list) return;

    sheet.style.display = 'flex';
    _bcLockSheet('camera', document.getElementById('bc-btn-switch-cam'));
    _bcDragSheet(sheet.querySelector('.bc-camera-sheet-header'), sheet.querySelector('.bc-camera-sheet-panel'), closeCameraSwitcher);
    list.innerHTML = '<div class="bc-camera-sheet-empty"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span><span>Loading cameras…</span></div>';

    try {
        const devices = await _enumerateBroadcastVideoInputs({ ensureLabels: true });
        if (!devices.length) {
            list.innerHTML = '<div class="bc-camera-sheet-empty"><i class="fa-solid fa-camera-slash"></i><span>No cameras detected.</span></div>';
            return;
        }
        const ss = getActiveStreamState();
        const activeTrack = ss?.localStream?.getVideoTracks?.()[0] || null;
        const activeCameraId = activeTrack?.getSettings?.().deviceId || _getPreferredCameraId();
        _renderCameraSwitcherChoices(devices, activeCameraId);
    } catch (err) {
        list.innerHTML = `<div class="bc-camera-sheet-empty"><i class="fa-solid fa-circle-exclamation"></i><span>${err.message || 'Could not load cameras.'}</span></div>`;
    }
}

/**
 * Switch the live audio track to a different device while streaming.
 */
async function _switchActiveAudio(audioId) {
    const ss = getActiveStreamState();
    const streamId = broadcastState.activeStreamId;
    if (!ss || !ss.localStream || !streamId) return;

    const s = broadcastState.settings;
    const isExplicit = audioId && audioId !== 'default';
    // Use exact constraint for explicit device selections so Chrome must use the chosen mic.
    const audioConstraints = buildAudioConstraints(s, audioId);
    let newStream;
    try {
        newStream = await _getUserMediaWithTimeout({ audio: audioConstraints, video: false });
    } catch (err) {
        // Exact constraint rejected — retry with soft and warn
        if ((err.name === 'OverconstrainedError' || err.name === 'NotFoundError') && isExplicit) {
            console.warn('[Broadcast] Exact mic constraint rejected, relaxing:', err.message);
            const softConstraints = buildAudioConstraints(s, audioId, { soft: true });
            try {
                newStream = await _getUserMediaWithTimeout({ audio: softConstraints, video: false });
                _warnDeviceMismatch('mic');
            } catch (softErr) {
                throw Object.assign(new Error('Could not access microphone: ' + softErr.message), { name: softErr.name, cause: softErr });   // the name lets OVCapture.explain say why
            }
        } else {
            throw Object.assign(new Error('Could not access microphone: ' + err.message), { name: err.name, cause: err });
        }
    }
    const newTrack = newStream.getAudioTracks()[0];
    if (!newTrack) { newStream.getTracks().forEach(t => t.stop()); throw new Error('No audio track returned'); }

    // Post-switch device verification
    if (isExplicit) {
        const appliedMic = newTrack.getSettings?.().deviceId;
        if (appliedMic && appliedMic !== audioId) {
            console.warn('[Broadcast] Mic mismatch after switch: requested', audioId, 'got', appliedMic);
            _warnDeviceMismatch('mic');
        }
    }

    // Stop old audio track
    const oldTrack = ss.localStream.getAudioTracks()[0];
    if (oldTrack) { oldTrack.stop(); ss.localStream.removeTrack(oldTrack); }
    ss.localStream.addTrack(newTrack);

    // Apply manual gain if enabled, before the track is handed on: what goes out is the gain's output, so Mute (which
    // turns that one off) is what viewers hear, never the raw microphone behind it (plan 71).
    applyManualGain(streamId);

    // Replace on all viewer connections, RobotStreamer, and SFU producers
    _replaceAllViewerTracks(streamId);

    toast('Microphone switched', 'success');
}

/** Waits until a just-opened camera track actually delivers frames (unmute, a presented frame, or its own frame
 * counter moving), at most `timeoutMs`; resolves false on timeout — the caller swaps anyway, since a held last
 * frame beats delivering a track that has produced nothing yet. A flip swaps only once the new camera has a
 * picture (stream 3407, 12-17: the producer took the new track at once and viewers froze on the encoder's
 * reconfiguration). */
function _bcWaitTrackFrames(track, timeoutMs = 1500) {
    return new Promise((resolve) => {
        if (!track || track.readyState !== 'live') return resolve(false);
        let done = false;
        let timer = null, poll = null, rvc = 0;
        const base = _trackFrameCount(track);
        const cleanup = () => {
            clearTimeout(timer); clearInterval(poll);
            try { track.removeEventListener?.('unmute', check); } catch { /* */ }
            if (rvc && track.cancelVideoFrameCallback) { try { track.cancelVideoFrameCallback(rvc); } catch { /* */ } }
        };
        const finish = (v) => { if (!done) { done = true; cleanup(); resolve(v); } };
        function check() {
            if (track.readyState !== 'live') return finish(false);
            const c = _trackFrameCount(track);
            if (c != null && (base == null || c > base)) return finish(true);
            if (c == null && base == null && !track.muted) return finish(true); // no counter on this browser: live and unmuted is the signal there is
        }
        try { track.addEventListener?.('unmute', check); } catch { /* */ }
        if (typeof track.requestVideoFrameCallback === 'function') {
            try { rvc = track.requestVideoFrameCallback(() => finish(true)); } catch { /* */ }
        }
        poll = setInterval(check, 80);
        timer = setTimeout(() => finish(false), timeoutMs);
        check();
    });
}

async function _switchActiveCamera(cameraId, opts = {}) {
    const ss = getActiveStreamState();
    if (!ss) return;
    // One switch at a time (a flip-flip on a phone interleaved two opens and landed on neither): a switch asked
    // for while one runs is kept — the latest — and opened right after it, as the go-live preview kept its change.
    if (ss._cameraSwitch) { ss._cameraSwitchPending = { cameraId, opts }; return; }
    ss._cameraSwitch = true;
    try { await _switchActiveCameraNow(cameraId, opts); } finally {
        ss._cameraSwitch = false;
        const pending = ss._cameraSwitchPending;
        ss._cameraSwitchPending = null;
        if (pending) _switchActiveCamera(pending.cameraId, pending.opts).catch(() => {});
    }
}

async function _switchActiveCameraNow(cameraId, opts = {}) {
    const ss = getActiveStreamState();
    if (!ss || !ss.localStream) return;
    // The stream this switch is for, kept through the waits below: another tab made active meanwhile does not get its
    // tracks synced, nor lend its Mic and Camera switches to this one's new camera (plan 71).
    const streamId = broadcastState.activeStreamId;

    // Block live camera replacement during screen share — screen mode owns the video track.
    if (broadcastState.settings.screenShare) {
        toast('Camera selection saved. Turn off screen share to switch the live camera track.', 'info');
        return;
    }

    const videoTrack = ss.localStream.getVideoTracks()[0]; if (!videoTrack) return;
    const oldSettings = videoTrack.getSettings();
    const oldDeviceId = oldSettings.deviceId;
    // `force` reopens the same camera: the phone gave it to another app and this tab's track ended or froze.
    if (!opts.force && (cameraId || 'default') === (oldDeviceId || 'default')) return;

    _bcCamDiag(ss, opts.force ? 'cam-reopen' : 'cam-switch');
    const devices = await _enumerateBroadcastVideoInputs({ ensureLabels: false });
    const chosenDevice = devices.find(d => d.deviceId === cameraId) || null;
    const facingHint = _getCameraFacingHint(chosenDevice) || oldSettings.facingMode || 'user';
    // Ask in the camera's own (landscape) terms, as going live did. A phone held upright reports its track
    // turned (720×1280); asking the next camera for that made Chrome crop a tall slice of its landscape picture
    // and turn it sideways: a zoomed strip across the middle of the screen after every flip (owner, 2026-10-17).
    const trackWidth = Math.max(oldSettings.width || 0, oldSettings.height || 0) || 1280;
    const trackHeight = Math.min(oldSettings.width || 0, oldSettings.height || 0) || 720;
    const trackFrameRate = oldSettings.frameRate || getBroadcastFrameRate();

    const candidateConstraints = cameraId && cameraId !== 'default'
        ? [
            { video: { deviceId: { exact: cameraId }, width: { ideal: trackWidth }, height: { ideal: trackHeight }, frameRate: { ideal: trackFrameRate } } },
            { video: { deviceId: cameraId, width: { ideal: trackWidth }, height: { ideal: trackHeight }, frameRate: { ideal: trackFrameRate } } },
            { video: { deviceId: { ideal: cameraId }, facingMode: { ideal: facingHint }, width: { ideal: trackWidth }, height: { ideal: trackHeight }, frameRate: { ideal: trackFrameRate } } },
        ]
        : [
            { video: { facingMode: { ideal: facingHint }, width: { ideal: trackWidth }, height: { ideal: trackHeight }, frameRate: { ideal: trackFrameRate } } },
            { video: true },
        ];

    // A browser recording ends when its stream's tracks change (MediaRecorder stops with an error): close the
    // segment first and start the next one after the switch, as the screen share toggle does.
    const recording = !!(ss.vodRecorder && ss.vodRecorder.state !== 'inactive');
    if (recording) await uploadVodRecording(streamId, { finalizeStream: false });

    // Open the new camera before stopping the old one where the phone allows it, and either way keep the old
    // track in the stream until the new camera delivers frames (12-17, stream 3407: a flip froze every viewer
    // within 5 s — the old track stopped first, then the encoder had to reconfigure to the new camera with no
    // keyframe asked for). Android usually refuses a second camera beside the first, so that try is short; then
    // the old camera closes and the new one opens at once, the producer holding its last frame throughout rather
    // than going "source unavailable".
    let suppressTimeout = null;
    const suppressRecovery = () => {
        ss._suppressRecovery = true; // prevent track.ended from triggering recovery
        suppressTimeout = setTimeout(() => { ss._suppressRecovery = false; }, 15000);
    };
    let lastError = null;
    const tryOpen = async (timeoutMs) => {
        for (const constraints of candidateConstraints) {
            try {
                const s = await _getUserMediaWithTimeout(constraints, timeoutMs);
                if (s?.getVideoTracks?.().length) return s;
            } catch (err) { lastError = err; }
        }
        return null;
    };

    try {
        let newStream = await tryOpen(3000);
        if (!newStream) {
            // The phone will not open a second camera beside the first: close it and open the new one now.
            suppressRecovery();
            _stopBroadcastLight(ss);   // the light watch lets go of the camera it read before that camera stops (12-14)
            videoTrack.stop();
            ss.localStream.removeTrack(videoTrack);
            newStream = await tryOpen(15000);
        }
        if (!newStream?.getVideoTracks?.().length) throw (lastError || new Error('Could not access the selected camera'));

        const newTrack = newStream.getVideoTracks()[0];
        await _bcWaitTrackFrames(newTrack);
        if (!ss._suppressRecovery) suppressRecovery();
        _stopBroadcastLight(ss);
        if (videoTrack.readyState === 'live') videoTrack.stop();
        ss.localStream.removeTrack(videoTrack);
        // A new picture at a new size or orientation is exactly what stalls a phone encoder after replaceTrack
        // (stream 3407): flag it so the sync asks the server for a keyframe and blips the track (see there).
        const ns = newTrack.getSettings?.() || {};
        ss._bcSwitchKeyframeBlip = !!(ns.width && ns.height && oldSettings.width && oldSettings.height
            && (ns.width !== oldSettings.width || ns.height !== oldSettings.height));
        ss.localStream.addTrack(newTrack);
        _bcHoldSwitches(ss);   // the new camera opens on: Camera off holds on it before it is sent or shown
        syncRobotStreamerTracks(streamId).catch(() => {});
        _syncSfuProducerTracks(streamId).catch(() => {});
        const preview = document.getElementById('bc-video-preview'); if (preview) preview.srcObject = ss.localStream;
        _detectBroadcastVerticalPreview(ss.localStream);
        clearTimeout(suppressTimeout);
        ss._suppressRecovery = false;
        attachLocalStreamRecoveryHandlers(streamId);
        ss._watchdogResetRequested = true;   // the frame watchdog counts from the new track now, never the stopped one
        if (recording) startVodRecording(streamId);
        const appliedDeviceId = newTrack.getSettings?.().deviceId || cameraId || 'default';
        // Warn if browser gave us a different camera than requested
        if (cameraId && cameraId !== 'default' && appliedDeviceId && appliedDeviceId !== cameraId) {
            console.warn('[Broadcast] Camera mismatch after switch: requested', cameraId, 'got', appliedDeviceId);
            _warnDeviceMismatch('camera');
        }
        _syncCameraSelectionUI(appliedDeviceId);
        if (typeof _bcSessionChanged === 'function') _bcSessionChanged();
        _bcCamDiag(ss, 'cam-switched');
        if (!opts.quiet) toast('Camera switched', 'success');
    } catch (err) {
        console.error('[Broadcast] switch camera failed:', err);
        _bcCamDiag(ss, 'cam-switch-failed', { error: `${err && err.name}: ${String(err && err.message).slice(0, 100)}` });
        try {
            const recovery = await _getUserMediaWithTimeout({ video: { deviceId: oldDeviceId ? { ideal: oldDeviceId } : undefined, facingMode: { ideal: oldSettings.facingMode || 'user' }, width: { ideal: trackWidth }, height: { ideal: trackHeight }, frameRate: { ideal: trackFrameRate } } });
            const recoveryTrack = recovery.getVideoTracks()[0];
            const rs = recoveryTrack.getSettings?.() || {};
            ss._bcSwitchKeyframeBlip = !!(rs.width && rs.height && oldSettings.width && oldSettings.height
                && (rs.width !== oldSettings.width || rs.height !== oldSettings.height));
            ss.localStream.addTrack(recoveryTrack);
            _bcHoldSwitches(ss);
            syncRobotStreamerTracks(streamId).catch(() => {});
            _syncSfuProducerTracks(streamId).catch(() => {});
            const preview = document.getElementById('bc-video-preview'); if (preview) preview.srcObject = ss.localStream;
            _detectBroadcastVerticalPreview(ss.localStream);
            _syncCameraSelectionUI(oldDeviceId || 'default');
        } catch { /* truly stuck — no video track */ }
        clearTimeout(suppressTimeout);
        ss._suppressRecovery = false;
        attachLocalStreamRecoveryHandlers(streamId);
        ss._watchdogResetRequested = true;
        if (recording) startVodRecording(streamId);
        throw err;
    }
}

/** Tells the phone studio (broadcast-studio.js) the session changed, so it shows or updates at once, not a second later. */
function _bcSessionChanged() {
    try { document.dispatchEvent(new CustomEvent('bc-session')); } catch { /* */ }
}

/* ── Back in front after another app (owner, 2026-10-27) ─────────────────
   "It froze after I switched apps real quick": a phone gives the camera to the other app and pauses this tab's
   video, and the track comes back ended, or live but sending nothing. The frame watchdog only noticed 8–15 s later,
   restarted the whole stream (restreams included), and a second switch within its 60 s cooldown never recovered.

   Now, the moment the tab is in front again: the preview plays again, the audio mix resumes, and if no camera frame
   arrives within about a second and a half (or the track ended) the same camera is opened again and swapped into
   every connection in place (_switchActiveCamera force: viewers, restreams and the recording keep going, nothing
   restarts). A microphone that ended is opened again into the mix. The stream's signalling socket reconnects at once
   instead of waiting out its backoff. */
let _bcHiddenAt = 0;
let _bcResuming = null;
/** Whether the camera is sending frames: the preview's next frame, else the track's frame counter; null if unknowable. */
function _bcFramesFlowing(track, ms = 1500) {
    const preview = document.getElementById('bc-video-preview');
    const canWatch = preview && typeof preview.requestVideoFrameCallback === 'function' && preview.srcObject && preview.offsetParent !== null;
    if (canWatch) {
        return new Promise((resolve) => {
            let done = false;
            const finish = (v) => { if (!done) { done = true; resolve(v); } };
            try { preview.requestVideoFrameCallback(() => finish(true)); } catch { finish(null); }
            setTimeout(() => finish(false), ms);
        });
    }
    const first = typeof _trackFrameCount === 'function' ? _trackFrameCount(track) : null;
    if (first == null) return Promise.resolve(null);
    return new Promise((resolve) => setTimeout(() => {
        const next = _trackFrameCount(track);
        resolve(next == null ? null : next !== first);
    }, ms));
}
async function _bcResumeAfterBackground(awayMs) {
    const streamId = broadcastState.activeStreamId;
    const ss = getActiveStreamState();
    if (!ss || !ss.localStream || ss.mediaRecoveryInProgress) return 'busy';
    // The socket that carries the stream: back now, not after a backoff that grew while the phone was away. (Only while
    // live: the camera below is reopened for the preview too.)
    if (isStreaming() && !ss.signalingIntentionalClose && (!ss.signalingWs || ss.signalingWs.readyState > WebSocket.OPEN)) {
        if (ss.signalingReconnectTimer) { clearTimeout(ss.signalingReconnectTimer); ss.signalingReconnectTimer = null; }
        ss.signalingReconnectDelay = 3000;
        connectSignaling(streamId);
        // Before the camera: a page whose stream went on in another page hears so first and leaves the camera to it (an
        // iPhone gives the camera to one page only: taking it back here cut the other page's picture).
        if (ss._answered) await Promise.race([ss._answered, new Promise((r) => setTimeout(r, 5000))]);
        if (getActiveStreamState() !== ss) return 'elsewhere';
    }
    // A paused preview looks exactly like a frozen camera.
    const preview = document.getElementById('bc-video-preview');
    if (preview && preview.srcObject && preview.paused) preview.play().catch(() => {});
    try { if (ss._audioMix && ss._audioMix.ctx.state !== 'running') await ss._audioMix.ctx.resume(); } catch { /* */ }
    // The microphone, if the other app took it for good.
    const mic = ss._audioMix && ss._audioMix.mic;
    const micTrack = mic && mic.stream && mic.stream.getAudioTracks()[0];
    if (micTrack && micTrack.readyState === 'ended' && ss._micEnabled !== false) {
        try {
            const s = broadcastState.settings;
            const micStream = await _getUserMediaWithTimeout({ audio: buildAudioConstraints(s, micTrack.getSettings?.().deviceId || s.forceAudio), video: false });
            ss._micStream = micStream;
            _mixSetSource(ss, 'mic', micStream);
            console.log('[Broadcast] Microphone opened again after the app was in the background');
        } catch (err) { console.warn('[Broadcast] Could not reopen the microphone:', err.message); }
    }
    // The camera. Screen sharing owns its own track; a camera the streamer turned off sends nothing on purpose.
    if (broadcastState.settings.screenShare) return 'screen';
    const track = ss.localStream.getVideoTracks()[0];
    if (!track) {
        // 12-13 (stream 3337, Android 10 / Chrome 138 on mobile data: 127 s away while the phone changed networks): the
        // stream came back with no camera track at all and went on with sound only. A camera stream gets its media
        // restarted; a sound-only stream and the preview have no camera to miss.
        if (!isStreaming() || broadcastState.settings.micOnly) return 'none';
        console.warn(`[Broadcast] No camera after ${Math.round(awayMs / 1000)} s away: restarting the media`);
        ss._lastRecoveryCompletedAt = 0;
        scheduleMediaRecovery(streamId, 'camera missing after away');
        return 'missing';
    }
    if (!track.enabled) return 'off';
    let stale = track.readyState === 'ended';
    if (!stale) stale = (await _bcFramesFlowing(track)) === false;
    if (!stale) return 'ok';
    const deviceId = (track.getSettings && track.getSettings().deviceId) || _getPreferredCameraId() || 'default';
    console.warn(`[Broadcast] Camera ${track.readyState === 'ended' ? 'ended' : 'sent nothing'} after ${Math.round(awayMs / 1000)} s away: opening it again in place`);
    if (typeof updateBroadcastStatus === 'function') updateBroadcastStatus('checking');
    try {
        await _switchActiveCamera(deviceId, { force: true, quiet: true });
        if (isStreaming()) updateBroadcastStatusFromConnections(streamId);
        return 'reopened';
    } catch (err) {
        if (!isStreaming()) {
            // The preview: say so, and the camera button opens it again.
            console.warn('[Broadcast] Reopening the preview camera failed:', err.message);
            toast('Your camera did not come back from the other app. Tap Turn on camera to open it again.', 'warning');
            return 'failed';
        }
        console.warn('[Broadcast] Reopening the camera failed, restarting the media:', err.message);
        ss._lastRecoveryCompletedAt = 0;   // not a spurious event: let the full recovery run now
        scheduleMediaRecovery(streamId, 'camera lost while away');
        return 'recovery';
    }
}

/* Back from another app while live (12-13: @savita's picture paused and came back eight times in 25 minutes, the sound
   going on, and nothing said whether she had left the tab or the camera had failed). The server hears how long the
   studio was away and what became of the camera; the streamer hears, twice a stream at most, that viewers saw the
   picture paused, because a phone's browser stops its camera in another app. */
const BC_AWAY_NOTICES = 2;
function _bcAwayReport(awayMs, camera) {
    if (!isStreaming() || !(awayMs >= 2000)) return;
    const ss = getActiveStreamState();
    const streamId = broadcastState.activeStreamId;
    try {
        fetch('/api/streams/diag-log', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            body: JSON.stringify({ kind: 'away', stream_id: streamId, away_ms: Math.round(awayMs), camera_state: camera || 'unknown', ua: navigator.userAgent,
                net: (_goLiveDiag(ss) || {}).net }) }).catch(() => {});
    } catch { /* a report never stops the stream */ }
    if (camera !== 'reopened' && camera !== 'recovery' && camera !== 'missing') return;
    if (!ss) return;
    ss._awayNotices = (ss._awayNotices || 0) + 1;
    if (ss._awayNotices > BC_AWAY_NOTICES) return;
    const s = Math.max(1, Math.round(awayMs / 1000));
    toast(`You were in another app for ${s} s. A phone's browser stops the camera there, so your viewers saw "Camera paused" (they still heard you). Stay on this tab to stay on camera.`, 'info');
}
/** Tell the server the studio went to the background (true) or came back (false): a drop while away is waited for
    30 minutes, not 5 (broadcast-server AWAY_GRACE_MS; stream 3407 ended while the owner was in another app). */
function _bcSayAway(away) {
    for (const [, ss] of broadcastState.streams) {
        if (ss && ss.signalingWs && ss.signalingWs.readyState === WebSocket.OPEN) sendBroadcastSignal(ss, { type: 'away', away });
    }
}
document.addEventListener('visibilitychange', () => {
    if (document.hidden) { _bcHiddenAt = Date.now(); _bcSayAway(true); return; }
    const away = _bcHiddenAt ? Date.now() - _bcHiddenAt : 0;
    _bcHiddenAt = 0;
    _bcSayAway(false);
    // 12-11 (the owner: "when I went back to the tab after switching apps, I can't hear tts from chat anymore"): Chrome
    // on Android can leave its speech engine stuck after the tab was hidden, an utterance "speaking" that never plays,
    // so every later message was cut silently. Back in the tab, the engine starts over and the queue goes on.
    if (away) _bcResetSpeech();
    // 12-11 (the owner: "I started stream, ended stream … and then when it went back out it froze again"): the camera
    // comes back for the preview too, not only while live; a phone's camera is taken away in another app either way.
    if (!away || _bcResuming) return;
    if (!isStreaming() && !(getActiveStreamState() && getActiveStreamState().localStream)) return;
    // A moment for the browser to hand the camera back before judging it.
    _bcResuming = new Promise((r) => setTimeout(r, 400))
        .then(() => _bcResumeAfterBackground(away))
        .then((camera) => _bcAwayReport(away, camera))
        .catch((err) => console.warn('[Broadcast] Resume after background failed:', err.message))
        .finally(() => { _bcResuming = null; _bcSessionChanged(); });
});

/* A deploy that restarts ingest announces itself on the studio's signalling socket (plan-continuity-1217): remember
   when it said so, and reconnect in a quick, rising few hundred ms until the new process answers. An unannounced
   drop (a crash, a lost network) keeps the normal 3 s -> 15 s backoff. */
const BC_SERVER_RESTART_MS = 60000;
function _bcServerRestarting(ss, msg, now = Date.now()) {
    if (!ss) return;
    const raw = Number(msg && msg.reconnectInMs);
    const wait = Number.isFinite(raw) ? Math.min(3000, Math.max(250, Math.round(raw))) : 500;
    ss._serverRestartAt = now;
    ss._serverRestartReconnectMs = wait;
    ss.signalingReconnectDelay = 3000;
}
/** The next reconnect delay for an announced server update, or null when no fresh announcement applies. */
function _bcServerRestartReconnectDelay(ss, now = Date.now()) {
    if (!ss || !ss._serverRestartAt || now - ss._serverRestartAt > BC_SERVER_RESTART_MS) return null;
    const raw = Number(ss._serverRestartReconnectMs);
    const delay = Number.isFinite(raw) ? Math.min(3000, Math.max(250, Math.round(raw))) : 500;
    ss._serverRestartReconnectMs = Math.min(3000, Math.round(delay * 1.5));
    return delay;
}

/* The network came back (Wi-Fi to cellular, a tunnel, a router restart): every live stream's signalling socket
   reconnects now instead of waiting out a backoff that grew while the network was gone (plan L23 R1). The server
   keeps the stream live for five minutes meanwhile, and the SFU's own recovery handlers rebuild a transport that
   failed. */
function _bcReconnectNow(reason) {
    if (!isStreaming()) return;
    for (const [streamId, ss] of broadcastState.streams) {
        if (!ss || ss.signalingIntentionalClose || !ss.streamData) continue;
        if (ss.signalingWs && ss.signalingWs.readyState === WebSocket.OPEN) { _bcCheckAfterNetworkChange(streamId, ss, reason); continue; }
        if (ss.signalingWs && ss.signalingWs.readyState === WebSocket.CONNECTING) continue;
        if (ss.signalingReconnectTimer) { clearTimeout(ss.signalingReconnectTimer); ss.signalingReconnectTimer = null; }
        ss.signalingReconnectDelay = 3000;
        console.log(`[Broadcast] ${reason}: reconnecting signalling for stream ${streamId} now`);
        connectSignaling(streamId);
    }
}
/**
 * After the network changes, an open socket may be dead (a phone moving from mobile data to Wi-Fi leaves the old
 * connection half-open, still "open" to the page), and the send transport may be on the old network (stream 3407,
 * 2026-12-17: no picture until the streamer reloaded). The socket must answer a ping within 5 s or it is replaced; the
 * transport must be connected again within 5 s or it is produced again on a new one.
 */
const BC_NET_CHECK_MS = 5000;
function _bcCheckAfterNetworkChange(streamId, ss, reason) {
    const ws = ss.signalingWs;
    const t = Date.now();
    ss._pingSentAt = t;
    if (!sendBroadcastSignal(ss, { type: 'ping', t })) return;
    if (ss._netCheckTimer) clearTimeout(ss._netCheckTimer);
    ss._netCheckTimer = setTimeout(() => {
        ss._netCheckTimer = null;
        if (getStreamState(streamId) !== ss || ss.signalingIntentionalClose) return;
        if (ss.signalingWs === ws && ws.readyState === WebSocket.OPEN && !((ss._pongAt || 0) >= t)) {
            console.warn(`[Broadcast] ${reason}: the signalling socket did not answer in ${BC_NET_CHECK_MS / 1000} s: replacing it`);
            ss.signalingReconnectDelay = 3000;
            connectSignaling(streamId);   // closes the dead socket as intentional and opens a new one
            return;   // the new socket's open produces again on a fresh transport
        }
        const sfu = _sfuProduceStates.get(streamId);
        if (sfu && sfu.active && sfu.transport && sfu.transport.connectionState !== 'connected') {
            _sfuProduceLost(streamId, `${reason}, transport ${sfu.transport.connectionState}`);
        }
    }, BC_NET_CHECK_MS);
}
window.addEventListener('online', () => _bcReconnectNow('Network back'));
window.addEventListener('online', () => { try { for (const [, ss] of broadcastState.streams) _bcHealthObserve(ss); } catch { /* optional */ } });
try { if (navigator.connection) navigator.connection.addEventListener('change', () => { try { for (const [, ss] of broadcastState.streams) _bcHealthObserve(ss); } catch { /* optional */ } if (navigator.onLine !== false) _bcReconnectNow('Network changed'); }); } catch { /* */ }

/**
 * A camera, screen or microphone that failed while live, in the shared plain words (OVCapture.explain, the same as the
 * Go live help): what happened and the first thing to do, never the browser's "NotReadableError: Could not start video
 * source" (the owner, 12-18: errors "better and cleaner and smooth and seamless"). The details stay in the console.
 */
function _deviceProblemWords(err, mode) {
    try { console.warn('[Broadcast] device problem', mode, err); } catch { /* */ }
    const fallback = mode === 'mic_only' ? 'Your microphone did not start. Press it again to retry.'
        : mode === 'screen' ? 'Screen sharing did not start. Try again.' : 'Your camera did not start. Try again.';
    const name = err?.name;
    // Shared's go-live guide has camera-specific wording for these cases even in mic/screen mode.
    if (mode === 'mic_only' || mode === 'screen') {
        if (['NotReadableError', 'TrackStartError', 'AbortError'].includes(name)) {
            return mode === 'mic_only'
                ? 'Your microphone could not be opened. Close other apps using the microphone, then try again.'
                : 'The screen could not be captured. Try another window or tab, or check your screen recording permissions.';
        }
        if (name === 'OverconstrainedError') return mode === 'mic_only'
            ? 'Your microphone could not start with these settings. Select another microphone or use Default, then try again.'
            : 'This screen could not be shared with these settings. Try another window or tab.';
        if (mode === 'screen' && ['NotFoundError', 'DevicesNotFoundError'].includes(name)) {
            return 'No screen, window or tab was available to share. Try again and select one.';
        }
        if (name === 'NoApi') return mode === 'mic_only'
            ? 'This browser cannot use your microphone here. Open OpenVibe in your browser, then try again.'
            : 'This browser cannot share its screen here. Try a supported desktop browser.';
        if (!['NotAllowedError', 'PermissionDeniedError', 'SecurityError', 'NotFoundError', 'DevicesNotFoundError', 'TimeoutError'].includes(name)) return fallback;
    }
    const fix = window.OVCapture && typeof OVCapture.explain === 'function' ? OVCapture.explain(err || {}, mode) : null;
    return fix?.title ? `${fix.title}${fix.steps?.[0] ? `. ${fix.steps[0]}` : ''}` : fallback;
}

async function chooseBroadcastCamera(cameraId, buttonEl = null) {
    const previousCameraId = _getPreferredCameraId();
    const buttons = Array.from(document.querySelectorAll('#bc-camera-sheet .bc-camera-choice'));
    buttons.forEach(btn => btn.classList.add('is-loading'));
    if (buttonEl) buttonEl.classList.add('is-active');
    _syncCameraSelectionUI(cameraId);
    try {
        const ss = getActiveStreamState();
        if (ss?.localStream) await _switchActiveCamera(cameraId);
        closeCameraSwitcher();
    } catch (err) {
        _syncCameraSelectionUI(previousCameraId);
        toast(_deviceProblemWords(err, 'camera_only'), 'error');
    } finally {
        buttons.forEach(btn => btn.classList.remove('is-loading'));
    }
}

async function flipCamera() {
    await openCameraSwitcher();
}

async function toggleScreenShare() {
    const ss = getActiveStreamState();
    if (ss?._cameraOverlayChanging) {
        toast('Wait for the camera overlay to finish changing, then try again.', 'info');
        return;
    }
    const previous = broadcastState.settings.screenShare;
    broadcastState.settings.screenShare = !previous; saveBroadcastSettings();
    _syncScreenShareUI();
    const streamId = broadcastState.activeStreamId;
    if (ss && ss.localStream && streamId) {
        let openingDevice = false;
        try {
            await uploadVodRecording(streamId, { finalizeStream: false });
            ss._suppressRecovery = true;
            // Stop old tracks and composite
            _cleanupComposite(ss);
            ss.localStream.getTracks().forEach(t => t.stop());
            openingDevice = true;
            await startMediaCapture(streamId);
            openingDevice = false;
            startVodRecording(streamId);
            _replaceAllViewerTracks(streamId);
            ss._suppressRecovery = false;
            try { _bcObserveEvents(ss); } catch { /* the card is optional */ }
            try { _bcHealthObserve(ss); } catch { /* optional */ }
            toast(broadcastState.settings.screenShare ? 'Screen share on' : 'Camera on', 'success');
        } catch (err) {
            ss._suppressRecovery = false;
            const s = broadcastState.settings;
            const mode = s.screenShare ? 'screen' : (s.micOnly || ss._soundOnly) ? 'mic_only' : s.cameraOnly ? 'camera_only' : 'camera';
            if (openingDevice) toast(_deviceProblemWords(err, mode), 'error');
            else {
                console.warn('[Broadcast] Could not switch the live source:', err);
                toast('The live source could not be switched. Try again.', 'error');
            }
            s.screenShare = previous; saveBroadcastSettings();
            _syncScreenShareUI();
        }
    }
}

/** Toggle camera PiP overlay during screen share */
async function toggleCameraOverlay() {
    const ss = getActiveStreamState();
    const streamId = broadcastState.activeStreamId;
    if (!ss || !broadcastState.settings.screenShare) {
        toast('Camera overlay only works during screen share', 'info');
        return;
    }
    if (ss._cameraOverlayChanging) return;
    const screen = ss._screenStream;
    const screenTrack = screen?.getVideoTracks()[0];
    const current = () => getStreamState(streamId) === ss && broadcastState.settings.screenShare
        && ss._screenStream === screen && screenTrack?.readyState === 'live';
    if (!streamId || !ss.localStream || !current()) {
        toast('Start sharing your screen before turning on the camera overlay.', 'warning');
        return;
    }

    const btn = document.getElementById('bc-btn-cam-overlay');
    const wasOn = !!ss._cameraOverlayEnabled;
    const before = ss.localStream.getVideoTracks()[0];
    ss._cameraOverlayChanging = true;
    if (btn) btn.setAttribute('aria-busy', 'true');
    try {
        if (wasOn) {
            // Remove only the camera. Leave the screen picker, mic and mixer alone.
            if (ss._compositeCanvas) {
                const audio = _mixOutputTrack(ss) || ss.localStream.getAudioTracks()[0];
                ss.localStream = new MediaStream(audio ? [screenTrack, audio] : [screenTrack]);
            }
            _cleanupCameraOverlay(ss);
            window.OVCamPip?.stop(ss.streamData?.id);
            ss._cameraOverlayEnabled = false;
        } else {
            if (!await captureScreenCameraOverlay(ss, { isCurrent: current }) || !current()) return;
            ss._cameraOverlayEnabled = true;
        }
        if (before !== ss.localStream.getVideoTracks()[0]) {
            // Only a real output-track change needs to roll the recorder or republish.
            wireMediaCapture(streamId);
            const replaced = _replaceAllViewerTracks(streamId);
            if (wasOn && before && before !== screenTrack) Promise.resolve(replaced).finally(() => before.stop()).catch(() => {});
            try { await uploadVodRecording(streamId, { finalizeStream: false }); }
            catch (err) { console.warn('[Broadcast] Could not finish the old camera overlay recording segment:', err); }
            if (!current()) return;
            startVodRecording(streamId);
        }
        toast(ss._cameraOverlayEnabled ? 'Camera overlay on' : 'Camera overlay off', 'success');
    } catch (err) {
        console.warn('[Broadcast] Could not update the live camera overlay:', err);
        if (current()) toast('The live camera overlay could not be updated. Your screen share is still running.', 'warning');
    } finally {
        ss._cameraOverlayChanging = false;
        if (btn) btn.removeAttribute('aria-busy');
        if (getActiveStreamState() === ss) _syncScreenShareLiveControls(ss);
    }
}

/**
 * The stream's own Mic and Camera off (broadcast-studio.js keeps them on its state, plan 71) on the tracks it holds
 * now: a replaced camera or microphone (a switch, a recovery) is handed on as off, never on until the studio's next
 * second. It only turns tracks off; turning them on is the studio's switch.
 */
function _bcHoldSwitches(ss) {
    const s = ss && ss.localStream;
    if (!s) return;
    if (ss._micOff) for (const t of s.getAudioTracks()) t.enabled = false;
    if (ss._camOff) for (const t of s.getVideoTracks()) t.enabled = false;
}

/** Replace live tracks across all active outputs (RobotStreamer and SFU producers). */
function _replaceAllViewerTracks(streamId) {
    const ss = getStreamState(streamId);
    if (!ss || !ss.localStream) return;
    _bcHoldSwitches(ss);
    return Promise.all([syncRobotStreamerTracks(streamId).catch(() => {}),
        // Also update the local SFU mediasoup producers so server-side consumers get the new tracks.
        _syncSfuProducerTracks(streamId).catch(() => {})]);
}

/**
 * Start the PiP composite — draws screen + camera overlay onto a canvas.
 * Camera position is controlled by ss._pipX / _pipY / _pipW (fractions of canvas).
 */

/* ── Stable audio mixer ───────────────────────────────────────────────────────
   Every consumer of the broadcast audio binds to a track ONCE and keeps it:
   MediaRecorder snapshots its tracks at construction and never notices later
   ones, mediasoup Producers wrap a specific track, and viewer RTCPeerConnection
   senders hold their own reference. So the old approach — removeTrack/addTrack
   on ss.localStream whenever the mic toggled — changed nothing for anybody
   downstream: viewers kept hearing the previous track and the VOD kept
   recording it, silently, for the rest of the session.

   Instead, route all audio through one MediaStreamAudioDestinationNode. Its
   output track is created once and stays valid for the life of the context, so
   toggling the microphone is just connecting or disconnecting a source node and
   nothing downstream has to be told anything at all.
   ──────────────────────────────────────────────────────────────────────────── */

function _ensureAudioMixer(ss) {
    if (ss._audioMix) return ss._audioMix;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const dest = ctx.createMediaStreamDestination();
    // A zero-offset constant source keeps the graph running when nothing else is
    // connected, so the output track stays live (and silent) rather than ending
    // when the last real input goes away.
    const silence = ctx.createConstantSource();
    silence.offset.value = 0;
    silence.connect(dest);
    try { silence.start(); } catch { /* already started */ }
    ss._audioMix = { ctx, dest, silence, mic: null, desktop: null };
    return ss._audioMix;
}

/** Connect or disconnect one named input ('mic' | 'desktop'). Output track is untouched. */
function _mixSetSource(ss, key, stream) {
    const mix = _ensureAudioMixer(ss);
    if (mix[key]) {
        try { mix[key].node.disconnect(); } catch { /* */ }
        mix[key] = null;
    }
    if (stream && stream.getAudioTracks && stream.getAudioTracks().length) {
        try {
            const node = mix.ctx.createMediaStreamSource(stream);
            node.connect(mix.dest);
            mix[key] = { node, stream };
        } catch (err) {
            console.warn('[Broadcast] Could not add', key, 'to the audio mix:', err.message);
        }
    }
    return _mixOutputTrack(ss);
}

/** The one audio track the whole broadcast should ever publish. */
function _mixOutputTrack(ss) {
    try { return ss._audioMix?.dest.stream.getAudioTracks()[0] || null; } catch { return null; }
}

function _teardownAudioMixer(ss) {
    if (!ss?._audioMix) return;
    const mix = ss._audioMix;
    for (const key of ['mic', 'desktop']) {
        if (mix[key]) { try { mix[key].node.disconnect(); } catch { /* */ } }
    }
    try { mix.silence.stop(); } catch { /* */ }
    try { mix.ctx.close(); } catch { /* */ }
    ss._audioMix = null;
}

function _startPipComposite(ss, screenStream, screenTrack, camStream, finalAudioTrack, res) {
    const canvas = document.createElement('canvas');
    canvas.width = res.w; canvas.height = res.h;
    const ctx = canvas.getContext('2d');
    ss._compositeCanvas = canvas;
    ss._compositeCtx = ctx;

    // Hidden video elements for drawing
    const screenVid = document.createElement('video');
    screenVid.srcObject = screenStream; screenVid.muted = true; screenVid.playsInline = true; screenVid.play().catch(() => {});

    const camVid = document.createElement('video');
    camVid.srcObject = camStream; camVid.muted = true; camVid.playsInline = true; camVid.play().catch(() => {});

    const fps = getBroadcastFrameRate();
    const interval = 1000 / fps;
    let lastDraw = 0;

    function draw(now) {
        ss._compositeAnimFrame = requestAnimationFrame(draw);
        if (now - lastDraw < interval) return;
        lastDraw = now;

        // Draw screen full-canvas
        ctx.drawImage(screenVid, 0, 0, canvas.width, canvas.height);

        // Draw camera PiP if video is ready
        if (camVid.readyState >= 2) {
            const pw = Math.round(canvas.width * ss._pipW);
            const aspectRatio = camVid.videoHeight / camVid.videoWidth || 0.75;
            const ph = Math.round(pw * aspectRatio);
            const px = Math.round(canvas.width * ss._pipX);
            const py = Math.round(canvas.height * ss._pipY);

            // Rounded rectangle clip (with fallback for older browsers)
            const radius = 12;
            ctx.save();
            ctx.beginPath();
            if (ctx.roundRect) {
                ctx.roundRect(px, py, pw, ph, radius);
            } else {
                // Manual rounded rect fallback
                ctx.moveTo(px + radius, py);
                ctx.lineTo(px + pw - radius, py); ctx.arcTo(px + pw, py, px + pw, py + radius, radius);
                ctx.lineTo(px + pw, py + ph - radius); ctx.arcTo(px + pw, py + ph, px + pw - radius, py + ph, radius);
                ctx.lineTo(px + radius, py + ph); ctx.arcTo(px, py + ph, px, py + ph - radius, radius);
                ctx.lineTo(px, py + radius); ctx.arcTo(px, py, px + radius, py, radius);
            }
            ctx.clip();
            ctx.drawImage(camVid, px, py, pw, ph);
            ctx.restore();

            // Thin border
            ctx.strokeStyle = 'rgba(255,255,255,0.5)';
            ctx.lineWidth = 2;
            ctx.beginPath();
            if (ctx.roundRect) {
                ctx.roundRect(px, py, pw, ph, radius);
            } else {
                ctx.moveTo(px + radius, py);
                ctx.lineTo(px + pw - radius, py); ctx.arcTo(px + pw, py, px + pw, py + radius, radius);
                ctx.lineTo(px + pw, py + ph - radius); ctx.arcTo(px + pw, py + ph, px + pw - radius, py + ph, radius);
                ctx.lineTo(px + radius, py + ph); ctx.arcTo(px, py + ph, px, py + ph - radius, radius);
                ctx.lineTo(px, py + radius); ctx.arcTo(px, py, px + radius, py, radius);
            }
            ctx.stroke();
        }
    }
    ss._compositeAnimFrame = requestAnimationFrame(draw);

    // Capture composite as stream
    const compositeStream = canvas.captureStream(fps);
    try {
        if (finalAudioTrack) compositeStream.addTrack(finalAudioTrack);
        compositeStream.getVideoTracks().forEach(_bcMarkScreenTrack);   // the screen with the camera drawn on it
        ss.localStream = compositeStream;
    } catch (err) {
        compositeStream.getVideoTracks().forEach(t => t.stop()); // Never stop the original mixed audio.
        throw err;
    }
}

/** Sync screen share live controls (Mic toggle, Camera PiP button) for screen mode */
function _syncScreenShareLiveControls(ss) {
    const isScreen = broadcastState.settings.screenShare;
    const micBtn = document.getElementById('bc-btn-toggle-mic');
    const camBtn = document.getElementById('bc-btn-cam-overlay');

    // Show mic toggle only in screen share mode
    if (micBtn) {
        micBtn.style.display = isScreen ? '' : 'none';
        micBtn.classList.toggle('bc-ctrl-btn-active', !!(ss && ss._micEnabled));
        const icon = micBtn.querySelector('i');
        if (icon) {
            icon.className = (ss && ss._micEnabled) ? 'fas fa-microphone' : 'fas fa-microphone-slash';
        }
    }
    // Camera overlay button
    if (camBtn) {
        camBtn.style.display = isScreen ? '' : 'none';
        camBtn.classList.toggle('bc-ctrl-btn-active', !!(ss && ss._cameraOverlayEnabled));
    }
}

/** Toggle mic on/off during screen share */
async function toggleScreenShareMic() {
    const ss = getActiveStreamState();
    if (!ss || !broadcastState.settings.screenShare) return;

    if (ss._micEnabled) {
        // Disconnect the mic from the mix and release the device. The published track is
        // the mixer's output, which does not change — so viewers, the VOD recorder and
        // every restream keep the exact same track and simply stop hearing the mic.
        _mixSetSource(ss, 'mic', null);
        if (ss._micStream) {
            ss._micStream.getTracks().forEach(t => t.stop());
            ss._micStream = null;
        }
        ss._micEnabled = false;
        toast('Mic muted', 'info');
    } else {
        const s = broadcastState.settings;
        let micStream;
        try {
            micStream = await _getUserMediaWithTimeout({ audio: buildAudioConstraints(s, s.forceAudio), video: false });
        } catch (err) {
            toast(_deviceProblemWords(err, 'mic_only'), 'error');
            return;
        }
        ss._micStream = micStream;
        _mixSetSource(ss, 'mic', micStream);

        // If capture began before a mixer existed (older session, or a path that published
        // a raw track), the published track is NOT the mixer output — swap it in once, and
        // tell the consumers that hold their own reference.
        const mixed = _mixOutputTrack(ss);
        const published = ss.localStream?.getAudioTracks()[0] || null;
        if (mixed && published !== mixed && ss.localStream) {
            if (published) ss.localStream.removeTrack(published);
            ss.localStream.addTrack(mixed);
            _republishAudioTrack(broadcastState.activeStreamId, mixed);
        }
        ss._micEnabled = true;
        toast('Mic unmuted', 'info');
    }
    _syncScreenShareLiveControls(ss);
}

/**
 * Push a new audio track to everything that captured its own reference.
 *
 * Only needed when the published track genuinely changes identity — with the mixer in
 * place that is a one-off migration, not the normal path. MediaRecorder cannot swap
 * tracks at all, so the VOD segment is rolled instead; the chunked uploader already
 * treats segments as independent, so this costs a segment boundary and nothing else.
 */
function _republishAudioTrack(streamId, track) {
    const ss = getStreamState(streamId);
    if (!ss || !track) return;
    _bcHoldSwitches(ss);   // the new track is handed on as the stream's Mic switch says (plan 71)

    // Local SFU producer
    try {
        const st = _sfuProduceStates.get(streamId);
        st?.audioProducer?.replaceTrack({ track }).catch((e) => console.warn('[Broadcast] SFU audio replaceTrack failed:', e.message));
    } catch { /* */ }

    // RobotStreamer producer
    try {
        ss.robotStreamer?.audioProducer?.replaceTrack({ track }).catch((e) => console.warn('[RS Restream] audio replaceTrack failed:', e.message));
    } catch { /* */ }

    // VOD: MediaRecorder is bound to the tracks it was constructed with, so roll the
    // segment. uploadVodRecording({finalizeStream:false}) flushes what has been captured
    // so far without ending the recording server-side; startVodRecording() then opens a
    // fresh segment around the new track. The chunk uploader already treats segments as
    // independent units, so the cost is one segment boundary.
    (async () => {
        try {
            if (!ss.vodRecorder || ss.vodRecorder.state === 'inactive') return;
            console.log('[VOD] Rolling segment to pick up the new audio track');
            await uploadVodRecording(streamId, { finalizeStream: false });
            startVodRecording(streamId);
        } catch (e) { console.warn('[VOD] Could not roll segment for audio change:', e.message); }
    })();
}

/** Release only the camera/composite; screen and microphone may still be live. */
function _cleanupCameraOverlay(ss) {
    if (ss._compositeAnimFrame) { cancelAnimationFrame(ss._compositeAnimFrame); ss._compositeAnimFrame = null; }
    if (ss._cameraOverlayStream) { ss._cameraOverlayStream.getTracks().forEach(t => t.stop()); ss._cameraOverlayStream = null; }
    ss._compositeCanvas = null;
    ss._compositeCtx = null;
}

/** Cleanup the whole capture (screen-mode change or ending the stream). */
function _cleanupComposite(ss) {
    _cleanupCameraOverlay(ss);
    _teardownAudioMixer(ss);
    if (ss._micStream) { ss._micStream.getTracks().forEach(t => t.stop()); ss._micStream = null; }
}

/** Sync screen share button UI state */
function _syncScreenShareUI() {
    const active = broadcastState.settings.screenShare;
    const el = document.getElementById('bc-screenShare');
    if (el) el.checked = active;
    const btn = document.getElementById('bc-btn-screenshare');
    if (btn) btn.classList.toggle('bc-ctrl-btn-active', active);
    // Show/hide camera overlay button
    const camBtn = document.getElementById('bc-btn-cam-overlay');
    if (camBtn) camBtn.style.display = active ? '' : 'none';
    if (!active && camBtn) camBtn.classList.remove('bc-ctrl-btn-active');
}

/**
 * Sync which live-control buttons are visible/enabled based on the current active
 * stream's protocol.  Browser streams show Screen/Cam-PiP/Mic; RTMP/JSMPEG/WHIP do not.
 */
function syncBroadcastLiveButtonVisibility() {
    const isBrowser = !!(getActiveStreamState()?.localStream);
    const hasDisplayMedia = !!(navigator.mediaDevices?.getDisplayMedia);

    const screenBtn = document.getElementById('bc-btn-screenshare');
    const switchCamBtn = document.getElementById('bc-btn-switch-cam');

    if (screenBtn) {
        screenBtn.style.display = (isBrowser && hasDisplayMedia) ? '' : 'none';
        screenBtn.title = hasDisplayMedia ? 'Toggle screen share' : 'Screen sharing not supported in this browser';
    }
    if (switchCamBtn) {
        switchCamBtn.style.display = isBrowser ? '' : 'none';
    }
    // Mic / Cam PiP are further gated by _syncScreenShareLiveControls()
}

function toggleBroadcastStats() { const el = document.getElementById('bc-stats-overlay'); if (el) el.style.display = el.style.display === 'none' ? 'grid' : 'none'; }

/* ── Group Call Controls ───────────────────────────────────────── */
let _broadcastCallMode = null;
let _broadcastCallPollTimer = null;

/**
 * Show the broadcast call panel and auto-join the streamer's voice channel.
 * Delegates to initBroadcastCallPanel() in call.js which handles the actual
 * WebRTC call setup and auto-join.
 */
function showBroadcastCallControls() {
    if (typeof initBroadcastCallPanel !== 'function') return;
    const streamId = broadcastState.activeStreamId;
    const mode = _broadcastCallMode || 'mic+cam';
    if (!streamId) return;
    initBroadcastCallPanel(streamId, mode);
    const panel = document.getElementById('bc-call-panel');
    if (panel) panel.style.display = '';
}

function hideBroadcastCallControls() {
    if (typeof leaveBroadcastCall === 'function') leaveBroadcastCall();
    const panel = document.getElementById('bc-call-panel');
    if (panel) panel.style.display = 'none';
}

function updateBroadcastCallUI() {
    // call.js handles its own UI rendering via _renderCallUI()
}

function onCallModeChange(mode) {
    _broadcastCallMode = mode || null;
    if (!mode) {
        hideBroadcastCallControls();
        return;
    }
    if (isStreaming()) {
        showBroadcastCallControls();
    }
}

function endBroadcastCall() {
    hideBroadcastCallControls();
}

function _startCallStatusPoll() {}
function _stopCallStatusPoll() {
    if (_broadcastCallPollTimer) { clearInterval(_broadcastCallPollTimer); _broadcastCallPollTimer = null; }
}

/* ── Clipboard Helper ─────────────────────────────────────────── */
function copyToClipboard(text) {
    return copyWords(text, 'Copied to clipboard!');
}

/* ── TTS System ──────────────────────────────────────────────── */
function _bcResetSpeech() {
    const speech = (typeof window !== 'undefined' && window.speechSynthesis) || null;
    if (!speech) return;
    try { speech.cancel(); } catch { /* */ }
    try { speech.resume(); } catch { /* */ }
    // The broadcast queue's own flag: the cut utterance's end may never come back now.
    if (typeof ttsSpeaking !== 'undefined' && ttsSpeaking) { ttsSpeaking = false; setTimeout(() => { try { processTTSQueue(); } catch { /* */ } }, 300); }
}
let ttsQueue = [];
let ttsSpeaking = false;
let _bcTtsAudioQueue = [];
let _bcTtsAudioPlaying = false;

function testTTS() {
    const mode = broadcastState.settings.ttsMode || 'site-wide';
    if (mode === 'self') {
        speakBroadcastTTS('This is a TTS test message from OpenVibe.Live');
    } else {
        // For site-wide, request server synthesis so we hear the actual espeak-ng output
        api('/tts/admin/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'This is a TTS test message from OpenVibe.Live' }),
        }).then(result => {
            if (result?.audio && result?.mimeType) {
                playBroadcastTTSAudio(result);
            } else {
                toast('TTS test: no audio returned from server', 'warning');
            }
        }).catch(err => {
            console.warn('[TTS] Server test failed, falling back to browser TTS:', err.message);
            speakBroadcastTTS('This is a TTS test message from OpenVibe.Live');
        });
    }
}
function cancelTTS() {
    const speech = _bcSpeech(); if (speech) speech.cancel(); ttsQueue = []; ttsSpeaking = false;
    _bcTtsAudioQueue = []; _bcTtsAudioPlaying = false;
    toast('TTS reset', 'info');
}

function speakBroadcastTTS(text, username) {
    const s = broadcastState.settings;
    if (s.ttsMode === 'off') return;
    // "." prefix = TTS explicitly skipped.
    if (String(text || '').trimStart().startsWith('.')) return;
    const maxQueue = parseInt(s.ttsQueue) || 0;
    if (maxQueue > 0 && ttsQueue.length >= maxQueue) return;
    // Replace real links with TTS-friendly descriptions (shared with chat.js + server).
    let cleanText = OpenVibeChat.ttsReplaceLinks(text, username);
    // Cap to the channel's max TTS length.
    const _ttsMax = (window._channelChatLimits && window._channelChatLimits.tts_max_length) || 200;
    if (cleanText.length > _ttsMax) cleanText = cleanText.slice(0, _ttsMax);
    const fullText = s.ttsNames === 'on' && username ? `${OpenVibeChat.ttsUsername(username)} says: ${cleanText}` : cleanText;
    ttsQueue.push(fullText); processTTSQueue();
}

/** Play server-synthesized TTS audio on the broadcast page (site-wide mode) */
function playBroadcastTTSAudio(msg) {
    const s = broadcastState.settings;
    console.log('[TTS] playBroadcastTTSAudio called — mode:', s.ttsMode, 'hasAudio:', !!msg.audio, 'mimeType:', msg.mimeType);
    if (s.ttsMode !== 'site-wide') return;
    if (!msg.audio || !msg.mimeType) return;
    // "." prefix = TTS explicitly skipped.
    if (String(msg.message || msg.text || '').trimStart().startsWith('.')) return;
    const maxQueue = parseInt(s.ttsQueue) || 0;
    if (maxQueue > 0 && _bcTtsAudioQueue.length >= maxQueue) return;
    _bcTtsAudioQueue.push(msg);
    _processBcTtsAudioQueue();
}

function _processBcTtsAudioQueue() {
    if (_bcTtsAudioPlaying || _bcTtsAudioQueue.length === 0) return;
    _bcTtsAudioPlaying = true;
    const msg = _bcTtsAudioQueue.shift();
    try {
        const binaryStr = atob(msg.audio);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
        const blob = new Blob([bytes], { type: msg.mimeType });
        const url = msg._forceDataUrl ? `data:${msg.mimeType};base64,${msg.audio}` : URL.createObjectURL(blob);
        const audio = new Audio(url);
        audio.onerror = () => {
            if (!msg._forceDataUrl) { try { URL.revokeObjectURL(url); } catch { } msg._forceDataUrl = true; _bcTtsAudioPlaying = false; _bcTtsAudioQueue.unshift(msg); _processBcTtsAudioQueue(); }
        };
        const s = broadcastState.settings;
        const volume = (s.ttsVolume || 800) / 1000;
        // Speed = tempo (pitch preserved); pitch = independent shift (units, 100=+1oct).
        // Reuses the pitch-shifter helpers defined in chat.js (loaded first).
        const speedMod = Number(msg.speed) || 1.0;
        const pitchShift = Number(msg.pitchShift || 0);
        if (typeof _setSoundSpeed === 'function') { _setSoundSpeed(audio, speedMod); }
        else { audio.playbackRate = Math.max(0.25, Math.min(4.0, speedMod)); audio.preservesPitch = true; }
        // chat.js's one player (loaded first): the clip plays to its real end on a phone too (12-12, see _sfxPlay).
        if (typeof _sfxPlay === 'function') {
            _sfxPlay(audio, { volume, pitchShift }, (err) => {
                try { URL.revokeObjectURL(url); } catch { }
                if (err && err.kind === 'media' && !msg._forceDataUrl) { msg._forceDataUrl = true; _bcTtsAudioQueue.unshift(msg); }
                _bcTtsAudioPlaying = false;
                _processBcTtsAudioQueue();
            });
            return;
        }
        {
            // Fallback to Audio.volume if Web Audio API unavailable
            audio.volume = volume;
            audio.onended = () => { URL.revokeObjectURL(url); _bcTtsAudioPlaying = false; _processBcTtsAudioQueue(); };
            audio.onerror = () => { URL.revokeObjectURL(url); _bcTtsAudioPlaying = false; _processBcTtsAudioQueue(); };
            audio.play().catch(() => { URL.revokeObjectURL(url); _bcTtsAudioPlaying = false; _processBcTtsAudioQueue(); });
        }
    } catch {
        _bcTtsAudioPlaying = false;
        _processBcTtsAudioQueue();
    }
}

function processTTSQueue() {
    if (ttsSpeaking || ttsQueue.length === 0) return;
    const speech = _bcSpeech();
    if (!speech || typeof SpeechSynthesisUtterance === 'undefined') { ttsQueue = []; return; }   // no speech engine: nothing is read aloud
    ttsSpeaking = true;
    const text = ttsQueue.shift(); const s = broadcastState.settings;
    const dur = parseInt(s.ttsDuration) || 0;
    // 12-11: openvibe-shared's speech engine where the navbar has loaded it: long messages in pieces under Chrome's
    // 15-second cut, an end that never comes given up (the queue stalled for good on some Android browsers), and the
    // engine opened by the first tap.
    if (window.OVCompat && window.OVCompat.speech && window.OVCompat.speech.available) {
        const cap = dur > 0 ? setTimeout(() => window.OVCompat.speech.cancel(), dur * 1000) : null;
        const vi = parseInt(s.ttsVoice);
        window.OVCompat.speech.speak(text, { volume: s.ttsVolume / 1000, pitch: s.ttsPitch / 100, rate: s.ttsRate / 10, voice: isNaN(vi) ? undefined : vi })
            .then(() => { if (cap) clearTimeout(cap); ttsSpeaking = false; processTTSQueue(); });
        return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.volume = s.ttsVolume / 1000; utterance.pitch = s.ttsPitch / 100; utterance.rate = s.ttsRate / 10;
    const voices = speech.getVoices(); const voiceIdx = parseInt(s.ttsVoice);
    if (!isNaN(voiceIdx) && voices[voiceIdx]) utterance.voice = voices[voiceIdx];
    let timeout = null;
    if (dur > 0) timeout = setTimeout(() => speech.cancel(), dur * 1000);
    // An end that never comes must not hold the queue for good (12-11).
    let finished = false;
    const next = () => { if (finished) return; finished = true; if (timeout) clearTimeout(timeout); clearTimeout(stall); ttsSpeaking = false; processTTSQueue(); };
    const stall = setTimeout(() => { try { speech.cancel(); } catch { /* */ } next(); }, Math.max(8000, (text.length * 90) / Math.max(0.1, s.ttsRate / 10) + 5000));
    utterance.onend = next;
    utterance.onerror = next;
    speech.speak(utterance);
}

function cancelSounds() { toast('Sounds reset', 'info'); }

/* ── Settings Change Handlers ─────────────────────────────────── */
function initBroadcastSettingsListeners() {
    ['ttsVolume', 'ttsPitch', 'ttsRate', 'notificationVolume', 'soundVolume', 'manualGain'].forEach(key => {
        const el = document.getElementById(`bc-${key}`);
        if (el) el.addEventListener('input', () => updateBroadcastSetting(key, parseInt(el.value)));
    });
    ['ttsDuration', 'ttsNames', 'ttsQueue', 'ttsMode', 'broadcastLimit', 'broadcastBps', 'broadcastBpsMin',
     'broadcastRes', 'broadcastFps', 'broadcastCodec', 'allowSounds', 'ttsVoice'].forEach(key => {
        const el = document.getElementById(`bc-${key}`);
        if (el) el.addEventListener('change', () => updateBroadcastSetting(key, el.value));
    });
    const forceAudioEl = document.getElementById('bc-forceAudio');
    if (forceAudioEl) {
        forceAudioEl.addEventListener('change', () => _syncAudioSelectionUI(forceAudioEl.value));
    }
    const forceCameraEl = document.getElementById('bc-forceCamera');
    if (forceCameraEl) {
        forceCameraEl.addEventListener('change', () => _syncCameraSelectionUI(forceCameraEl.value));
    }
    ['autoGain', 'echoCancellation', 'noiseSuppression', 'manualGainEnabled', 'force48kSampleRate'].forEach(key => {
        const el = document.getElementById(`bc-${key}`);
        if (el) el.addEventListener('change', () => {
            updateBroadcastSetting(key, el.checked);
            if (key === 'noiseSuppression') { const cut = document.getElementById('gl-noise-cut'); if (cut) cut.checked = el.checked; }
            // Re-acquire audio track live if an audio processing setting changed while streaming
            if (['autoGain', 'echoCancellation', 'noiseSuppression', 'force48kSampleRate'].includes(key)) {
                const ss = getActiveStreamState();
                const streamId = broadcastState.activeStreamId;
                if (ss && ss.localStream && streamId && !broadcastState.settings.screenShare) {
                    _switchActiveAudio(broadcastState.settings.forceAudio).catch(err => {
                        console.warn('[Broadcast] Live audio re-acquire after settings change failed:', err.message);
                    });
                }
            }
        });
    });
    // Screen share checkbox: toggle live if streaming, otherwise just save setting
    const screenShareEl = document.getElementById('bc-screenShare');
    if (screenShareEl) {
        screenShareEl.addEventListener('change', () => {
            const ss = getActiveStreamState();
            if (ss && ss.localStream) {
                // Revert the checkbox — toggleScreenShare() will set it properly
                screenShareEl.checked = broadcastState.settings.screenShare;
                toggleScreenShare();
            } else {
                updateBroadcastSetting('screenShare', screenShareEl.checked);
                _syncScreenShareUI();
            }
        });
    }
    // Screen share capture preference dropdowns
    ['screenCaptureSource', 'screenSystemAudio', 'screenSelfBrowser', 'screenSurfaceSwitching'].forEach(key => {
        const el = document.getElementById(`bc-${key}`);
        if (el) el.addEventListener('change', () => updateBroadcastSetting(key, el.value));
    });
    const screenPreferEl = document.getElementById('bc-screenPreferCurrentTab');
    if (screenPreferEl) {
        screenPreferEl.addEventListener('change', () => updateBroadcastSetting('screenPreferCurrentTab', screenPreferEl.checked));
    }
}

/* ── Live Clip Creator ──────────────────────────────────────── */

let _bcClipStart = 0;
let _bcClipEnd = 0;

/** Get the current stream uptime in seconds */
function _getBroadcastUptimeSeconds() {
    const ss = getActiveStreamState();
    if (!ss || !ss.startedAt) return 0;
    let raw = ss.startedAt;
    if (typeof raw === 'string' && !raw.includes('T')) raw = raw.replace(' ', 'T') + 'Z';
    const start = new Date(raw).getTime();
    if (isNaN(start)) return 0;
    return Math.max(0, (Date.now() - start) / 1000);
}

function toggleBroadcastClipPanel() {
    const panel = document.getElementById('bc-clip-panel');
    if (!panel) return;
    const btn = document.getElementById('bc-btn-clip');
    const visible = panel.style.display !== 'none';
    panel.style.display = visible ? 'none' : 'block';
    if (btn) btn.classList.toggle('bc-ctrl-btn-active', !visible);
    if (!visible) {
        // Initialize marks: last 30s by default
        const now = _getBroadcastUptimeSeconds();
        _bcClipEnd = Math.floor(now);
        _bcClipStart = Math.max(0, _bcClipEnd - 30);
        _updateBroadcastClipUI();
    }
}

function setBroadcastClipMark(which) {
    const now = Math.floor(_getBroadcastUptimeSeconds());
    if (which === 'start') {
        _bcClipStart = now;
        if (_bcClipEnd <= _bcClipStart) _bcClipEnd = Math.min(_bcClipStart + 30, Math.floor(_getBroadcastUptimeSeconds()));
    } else {
        _bcClipEnd = now;
        if (_bcClipStart >= _bcClipEnd) _bcClipStart = Math.max(0, _bcClipEnd - 30);
    }
    _updateBroadcastClipUI();
}

function setBroadcastClipLast30() {
    const now = Math.floor(_getBroadcastUptimeSeconds());
    _bcClipEnd = now;
    _bcClipStart = Math.max(0, now - 30);
    _updateBroadcastClipUI();
}

function _formatClipTime(s) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = Math.floor(s % 60);
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    return `${m}:${String(sec).padStart(2, '0')}`;
}

function _updateBroadcastClipUI() {
    const startEl = document.getElementById('bc-clip-start');
    const endEl = document.getElementById('bc-clip-end');
    const durEl = document.getElementById('bc-clip-duration');
    if (startEl) startEl.value = _formatClipTime(_bcClipStart);
    if (endEl) endEl.value = _formatClipTime(_bcClipEnd);
    const dur = _bcClipEnd - _bcClipStart;
    if (durEl) {
        durEl.textContent = `${dur}s`;
        durEl.style.color = (dur > 60 || dur <= 0) ? '#e74c3c' : '';
    }
}

async function createBroadcastClip() {
    const ss = getActiveStreamState();
    if (!ss) { toast('No active stream', 'error'); return null; }

    if (!ss.streamData?.id) { toast('The stream is still starting — try again in a few seconds', 'error'); return null; }

    const duration = _bcClipEnd - _bcClipStart;
    if (duration <= 0) { toast('End time must be after start time', 'error'); return null; }
    if (duration > 60) { toast('Clip cannot exceed 60 seconds', 'error'); return null; }
    if (_bcClipStart < 0) { toast('Invalid start time', 'error'); return null; }
    // Who pressed Clip, taken before the request: its cut is followed, named and opened for this account only, also when the
    // page's account changed before the answer came (ov-clip-jobs.js, clip-editor.js).
    const by = currentUser?.id != null ? String(currentUser.id) : '';
    const still = () => (currentUser?.id != null ? String(currentUser.id) : '') === by;

    // No title typed: the server names it after the stream for now, and the card below offers to name it (or the AI
    // does, from what was said and shown: server/ai/clip-title.js).
    const typed = document.getElementById('bc-clip-title')?.value?.trim() || '';
    const btn = document.getElementById('bc-clip-create-btn');
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Creating…'; }

    try {
        const res = await fetch('/api/vods/clips', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // The marks are seconds since the stream started. A broadcaster who reconnects is recorded in parts, each
            // its own VOD, so the server picks the part that recorded the moment and turns the marks into its time
            // (stream 2795: these times sent to part 1 were past its end).
            body: JSON.stringify({
                stream_id: ss.streamData.id,
                stream_time: true,
                start_time: _bcClipStart,
                end_time: _bcClipEnd,
                title: typed,
            }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to create clip');

        const made = data.clip || {};
        const card = typed || !still() ? null : _offerClipName(made, duration, by);
        const name = () => (card && card.named) || typed;
        const said = (n) => (n ? `Clip "${n}"` : 'Your clip');
        // The server still makes it (202: Media's clip.cut job; `pending`: it waits for the recording's parts first): say
        // when it is ready, even after a reload.
        const jobId = data.job_id || (made.status === 'processing' ? made.job_id : null);
        const pending = data.pending === true || made.pending === true;
        if (made.id && jobId && window.OVClipJobs) {
            if (!card && still()) toast(pending ? `${said(typed)} is saved. It waits for the recording to be ready, which can take a while.` : `${said(typed)} is saved — cutting it now…`, pending ? 'info' : 'success');
            window.OVClipJobs.follow(made.id, jobId, {
                onReady: () => toast(`${said(name())} is ready`, 'success'),
                onFailed: (msg) => toast(`${said(name())} could not be cut: ${msg}`, 'error'),
                onKept: (msg) => toast(`${said(name())} plays, but its own copy could not be made: ${msg}`, 'warning'),
                onDeleted: () => toast(`${said(name())} was deleted`, 'info'),
            }, undefined, by, { pending });   // the cut is this account's: a reload under another does not follow it
        } else if (!card && still()) {
            toast(`${said(typed)} is saved`, 'success');
        }

        // Reset panel
        const titleInput = document.getElementById('bc-clip-title');
        if (titleInput) titleInput.value = '';
        // Update marks to current time
        const now = Math.floor(_getBroadcastUptimeSeconds());
        _bcClipEnd = now;
        _bcClipStart = Math.max(0, now - 30);
        _updateBroadcastClipUI();
        return made;
    } catch (err) {
        console.error('[Clip] Error:', err);
        toast(err.message || 'Failed to create clip', 'error');
        return null;
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-scissors"></i> Create Clip'; }
    }
}

/**
 * Right after a clip is made without a title (the phone studio's Clip button, the panel's Create Clip with the name
 * left empty): a card at the top offers to name it. It never blocks the stream's controls: Skip, Escape or 20 seconds
 * untouched close it, and a clip left unnamed is named by the AI from what was said and shown. The name is saved as `by`,
 * the account that made the clip, or not at all. Returns the card's state ({ named }) so later notices use the name.
 */
const CLIP_NAME_SECONDS = 20;
function _offerClipName(clip, seconds, by) {
    const state = { named: '' };
    if (!clip || !clip.id) return state;
    document.getElementById('bc-clip-name')?.remove();

    const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
    const card = make('form', 'bc-clip-name');
    card.id = 'bc-clip-name';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-labelledby', 'bc-clip-name-t');
    const head = make('div', 'bc-clip-name-head');
    const ico = make('i', 'fa-solid fa-scissors');
    ico.setAttribute('aria-hidden', 'true');
    const title = make('b', null, 'Clip saved');
    title.id = 'bc-clip-name-t';
    head.append(ico, title, make('small', null, `${Math.round(seconds) || 30} s, cutting now`));
    const input = make('input', 'bc-clip-name-input');
    Object.assign(input, { type: 'text', maxLength: 200, placeholder: 'Name it: what happened?', autocomplete: 'off', enterKeyHint: 'done' });
    input.setAttribute('aria-label', 'Clip name');
    const hint = make('p', 'bc-clip-name-hint', 'Or skip it, and the AI names it from what was said and shown.');
    const skip = make('button', 'bc-clip-name-skip', 'Skip');
    skip.type = 'button';
    const save = make('button', 'bc-clip-name-save', 'Save name');
    save.type = 'submit';
    const acts = make('div', 'bc-clip-name-acts');
    acts.append(skip, save);
    const timer = make('div', 'bc-clip-name-timer');
    timer.setAttribute('aria-hidden', 'true');
    timer.style.animationDuration = `${CLIP_NAME_SECONDS}s`;
    card.append(head, input, hint, acts, timer);
    document.body.appendChild(card);

    let closeAt = setTimeout(() => close(), CLIP_NAME_SECONDS * 1000);
    const hold = () => { clearTimeout(closeAt); closeAt = null; card.classList.add('is-held'); };
    const close = () => { clearTimeout(closeAt); card.remove(); document.removeEventListener('keydown', onKey, true); };
    const onKey = (e) => { if (e.key === 'Escape' && document.body.contains(card)) { e.stopPropagation(); close(); } };
    document.addEventListener('keydown', onKey, true);
    // Touching it or typing keeps it open: nobody loses a half-typed name to the timer.
    card.addEventListener('pointerdown', hold);
    input.addEventListener('input', hold);
    // A keyboard and mouse: ready to type. A phone: no keyboard pops up over the stream until the box is tapped.
    if (!window.matchMedia('(pointer: coarse)').matches) input.focus({ preventScroll: true });
    skip.addEventListener('click', () => { close(); toast('Skipped: the AI will name it', 'info'); });
    card.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) { input.focus(); return; }
        save.disabled = true;
        save.textContent = 'Saving…';
        try {
            const res = await fetch(`/api/clips/${encodeURIComponent(clip.id)}/title`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-OV-Expected-Account': by }, body: JSON.stringify({ title: name }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Could not save the name');
            state.named = name;
            close();
            toast(`Named "${name}"`, 'success');
        } catch (err) {
            save.disabled = false;
            save.textContent = 'Save name';
            toast(err.message || 'Could not save the name', 'error');
        }
    });
    return state;
}

/* ── /Live Clip Creator ────────────────────────────────────── */

/* ── PiP Drag & Resize on Preview ─────────────────────────── */
/**
 * Allow the streamer to drag/resize the camera PiP overlay by clicking on the preview video.
 * Works in screen share + camera overlay mode. The preview shows the composite canvas output.
 * - Click & drag inside PiP rect = move
 * - Click & drag bottom-right corner of PiP = resize
 * - Positions stored as fractions (0-1) in ss._pipX/_pipY/_pipW
 */
function _initPipDragResize() {
    const preview = document.getElementById('bc-video-preview');
    if (!preview) return;

    function _getCanvasRelPos(e, rect) {
        const cx = (e.clientX - rect.left) / rect.width;
        const cy = (e.clientY - rect.top) / rect.height;
        return { cx: Math.max(0, Math.min(1, cx)), cy: Math.max(0, Math.min(1, cy)) };
    }

    function _getPipRect(ss) {
        if (!ss || !ss._compositeCanvas) return null;
        const w = ss._pipW;
        const aspect = (ss._cameraOverlayStream?.getVideoTracks()[0]?.getSettings()?.height /
                        ss._cameraOverlayStream?.getVideoTracks()[0]?.getSettings()?.width) || 0.75;
        const h = w * aspect;
        return { x: ss._pipX, y: ss._pipY, w, h };
    }

    let _dragState = null; // { mode: 'move'|'resize', startCx, startCy, startPipX, startPipY, startPipW }

    function onPointerDown(e) {
        const ss = getActiveStreamState();
        if (!ss || !ss._cameraOverlayEnabled || !broadcastState.settings.screenShare) return;
        const rect = preview.getBoundingClientRect();
        const { cx, cy } = _getCanvasRelPos(e, rect);
        const pip = _getPipRect(ss);
        if (!pip) return;

        // Check if inside PiP rectangle
        if (cx >= pip.x && cx <= pip.x + pip.w && cy >= pip.y && cy <= pip.y + pip.h) {
            e.preventDefault();
            // Check if near bottom-right corner for resize (last 20% of pip)
            const resizeThresh = 0.2;
            const isResize = (cx > pip.x + pip.w * (1 - resizeThresh)) && (cy > pip.y + pip.h * (1 - resizeThresh));
            _dragState = {
                mode: isResize ? 'resize' : 'move',
                startCx: cx, startCy: cy,
                startPipX: ss._pipX, startPipY: ss._pipY, startPipW: ss._pipW,
            };
            preview.style.cursor = isResize ? 'nwse-resize' : 'grabbing';
            preview.setPointerCapture(e.pointerId);
        }
    }

    function onPointerMove(e) {
        if (!_dragState) {
            // Show grab cursor when hovering over PiP
            const ss = getActiveStreamState();
            if (ss && ss._cameraOverlayEnabled && broadcastState.settings.screenShare) {
                const rect = preview.getBoundingClientRect();
                const { cx, cy } = _getCanvasRelPos(e, rect);
                const pip = _getPipRect(ss);
                if (pip && cx >= pip.x && cx <= pip.x + pip.w && cy >= pip.y && cy <= pip.y + pip.h) {
                    const resizeThresh = 0.2;
                    const isResize = (cx > pip.x + pip.w * (1 - resizeThresh)) && (cy > pip.y + pip.h * (1 - resizeThresh));
                    preview.style.cursor = isResize ? 'nwse-resize' : 'grab';
                } else {
                    preview.style.cursor = '';
                }
            }
            return;
        }
        e.preventDefault();
        const ss = getActiveStreamState();
        if (!ss) { _dragState = null; return; }
        const rect = preview.getBoundingClientRect();
        const { cx, cy } = _getCanvasRelPos(e, rect);
        const dx = cx - _dragState.startCx;
        const dy = cy - _dragState.startCy;

        if (_dragState.mode === 'move') {
            ss._pipX = Math.max(0, Math.min(1 - ss._pipW, _dragState.startPipX + dx));
            // Estimate pip height for bounds clamping
            const aspect = (ss._cameraOverlayStream?.getVideoTracks()[0]?.getSettings()?.height /
                            ss._cameraOverlayStream?.getVideoTracks()[0]?.getSettings()?.width) || 0.75;
            const pipH = ss._pipW * aspect;
            ss._pipY = Math.max(0, Math.min(1 - pipH, _dragState.startPipY + dy));
        } else if (_dragState.mode === 'resize') {
            // Resize — change width proportionally, min 8%, max 50%
            const newW = Math.max(0.08, Math.min(0.50, _dragState.startPipW + dx));
            ss._pipW = newW;
        }
    }

    function onPointerUp(e) {
        if (_dragState) {
            _dragState = null;
            preview.style.cursor = '';
            try { preview.releasePointerCapture(e.pointerId); } catch {}
        }
    }

    preview.addEventListener('pointerdown', onPointerDown);
    preview.addEventListener('pointermove', onPointerMove);
    preview.addEventListener('pointerup', onPointerUp);
    preview.addEventListener('pointercancel', onPointerUp);
}

// This file is loaded on demand when /broadcast is opened, which is almost always after
// DOMContentLoaded has already fired — a listener added then never runs. Run immediately if the
// document is already parsed, and wait only when it genuinely is not.
const _bcBoot = () => {
    initBroadcastSettingsListeners();
    // Restoring the saved tab can issue broadcast API calls and force a layout on a hidden page.
    // Only do it once the broadcast desk is the route the visitor is actually on.
    const _bcPage = document.getElementById('page-broadcast');
    const _bcTabsOnce = () => {
        if (!_bcPage || !_bcPage.classList.contains('active')) return;
        if (_bcPage.dataset.tabsInit) return;
        _bcPage.dataset.tabsInit = '1';
        initBroadcastTabs();
    };
    _bcTabsOnce();
    if (_bcPage && 'MutationObserver' in window) {
        new MutationObserver(_bcTabsOnce).observe(_bcPage, { attributes: true, attributeFilter: ['class'] });
    }

    // Update mobile chat FAB visibility on resize
    window.addEventListener('resize', () => {
        updateBroadcastMobileChatFab();
        if (window.innerWidth > 768) {
            _bcMobileChatOpen = false;
            const sidebar = document.getElementById('bc-chat-sidebar');
            if (sidebar) sidebar.classList.remove('mobile-chat-open');
            document.body.classList.remove('mobile-chat-visible');
            closeCameraSwitcher();
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeCameraSwitcher();
    });

    const robotSelect = document.getElementById('bc-rsRobotSelect');
    if (robotSelect) {
        robotSelect.addEventListener('change', () => {
            const input = document.getElementById('bc-rsRobotInput');
            if (input && robotSelect.value) input.value = robotSelect.value;
        });
    }

    // Programmatic click handler for permission button — more reliable than inline onclick on mobile
    const permBtn = document.getElementById('bc-perm-btn');
    if (permBtn) {
        let _permTouchHandled = false;
        permBtn.addEventListener('click', (e) => {
            if (_permTouchHandled) { _permTouchHandled = false; return; }
            e.preventDefault();
            requestMediaPermissions();
        });
        // Belt-and-suspenders: also handle touch directly for mobile browsers
        permBtn.addEventListener('touchend', (e) => {
            e.preventDefault();
            _permTouchHandled = true;
            requestMediaPermissions();
        }, { passive: false });
    }

    // ── Screen share device toggle listeners ──
    const screenCamCheck = document.getElementById('bc-screen-cam-enabled');
    const screenCamSelect = document.getElementById('bc-screen-cam-select');
    if (screenCamCheck && screenCamSelect) {
        screenCamCheck.addEventListener('change', () => {
            screenCamSelect.style.display = screenCamCheck.checked ? 'block' : 'none';
        });
    }
    const screenMicCheck = document.getElementById('bc-screen-mic-enabled');
    const screenMicSelect = document.getElementById('bc-screen-mic-select');
    if (screenMicCheck && screenMicSelect) {
        screenMicCheck.addEventListener('change', () => {
            screenMicSelect.style.display = screenMicCheck.checked ? 'block' : 'none';
        });
    }

    // ── PiP drag/resize on preview ──
    _initPipDragResize();
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _bcBoot);
else _bcBoot();

// ═══════════════════════════════════════════════════════════════
// Media Request PiP Player (inline on broadcast page)
// ═══════════════════════════════════════════════════════════════
let _mediaPipState = null;     // { now_playing, queue, settings }
let _mediaPipPollTimer = null;
let _mediaPipSocket = null;
let _mediaPipCurrentId = null;
let _mediaPipHls = null;
const _mediaPipScriptPromises = new Map();

function toggleMediaPip() {
    const panel = document.getElementById('bc-media-pip');
    if (!panel) return;
    const btn = document.getElementById('bc-btn-media-pip');
    const visible = panel.style.display !== 'none';
    panel.style.display = visible ? 'none' : '';
    if (btn) btn.classList.toggle('bc-ctrl-btn-active', !visible);
    if (!visible) {
        _mediaPipRefresh();
        _startMediaPipPoll();
        _connectMediaPipSocket();
    } else {
        _stopMediaPipPoll();
        try { _mediaPipSocket?.close(); } catch {}
        _mediaPipSocket = null;
    }
}

function mediaPopout() {
    if (currentUser?.username) window.open(`/media/${currentUser.username}`, '_blank');
}

async function _mediaPipRefresh() {
    if (!currentUser?.username) return;
    try {
        const data = await api(`/media/channel/${encodeURIComponent(currentUser.username)}`);
        _mediaPipState = data.state;
        _renderMediaPip();
    } catch (e) {
        console.warn('[MediaPip] refresh error:', e.message);
    }
}

function _renderMediaPip() {
    const state = _mediaPipState;
    if (!state) return;

    const np = state.now_playing;
    const header = document.getElementById('bc-media-pip-now');
    const emptyEl = document.getElementById('bc-media-pip-empty');
    const loadingEl = document.getElementById('bc-media-pip-loading');
    const controlsEl = document.getElementById('bc-media-pip-controls');
    const hostEl = document.getElementById('bc-media-pip-host');
    const queueEl = document.getElementById('bc-media-pip-queue');

    // Now playing
    if (np) {
        header.textContent = np.title || 'Now Playing';
        emptyEl.style.display = 'none';
        controlsEl.style.display = '';
        document.getElementById('bc-media-pip-track').textContent = np.title || 'Unknown';
        document.getElementById('bc-media-pip-requester').textContent = `Requested by ${np.display_name || np.username || '?'}`;

        // Load player if different request
        if (_mediaPipCurrentId !== np.id) {
            _mediaPipCurrentId = np.id;
            _loadMediaPipPlayer(np);
        }
    } else {
        header.textContent = 'Media Requests';
        emptyEl.style.display = '';
        controlsEl.style.display = 'none';
        _destroyMediaPipPlayer();
    }

    // Queue
    const queue = state.queue || [];
    if (queue.length === 0) {
        queueEl.innerHTML = '<div class="bc-media-pip-queue-empty">Queue empty</div>';
    } else {
        queueEl.innerHTML = queue.slice(0, 10).map(q =>
            `<div class="bc-pip-queue-item">
                <span class="bc-pip-queue-title">${_escPip(q.title)}</span>
                <span class="bc-pip-queue-user">${_escPip(q.display_name || q.username)}</span>
            </div>`
        ).join('');
        if (queue.length > 10) {
            queueEl.innerHTML += `<div class="bc-media-pip-queue-empty">+${queue.length - 10} more</div>`;
        }
    }
}

function _escPip(s) {
    return String(s ?? '').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}

function _loadMediaPipScriptOnce(src) {
    if (!src) return Promise.reject(new Error('Missing script URL'));
    if (_mediaPipScriptPromises.has(src)) return _mediaPipScriptPromises.get(src);

    const promise = new Promise((resolve, reject) => {
        const key = encodeURIComponent(src);
        const existing = document.querySelector(`script[data-external-src="${key}"]`);
        if (existing) {
            if (existing.dataset.loaded === 'true') return resolve();
            existing.addEventListener('load', () => resolve(), { once: true });
            existing.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), { once: true });
            return;
        }

        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.dataset.externalSrc = key;
        script.onload = () => {
            script.dataset.loaded = 'true';
            resolve();
        };
        script.onerror = () => reject(new Error(`Failed to load ${src}`));
        document.head.appendChild(script);
    });

    _mediaPipScriptPromises.set(src, promise);
    return promise;
}

function _isMediaPipHlsUrl(url) {
    const value = String(url || '');
    return /\.m3u8(?:$|[?#])/i.test(value) || /\/api\/manifest\/(?:hls|dash)_playlist\//i.test(value);
}

async function _attachMediaPipSource(media, url) {
    if (!_isMediaPipHlsUrl(url)) {
        media.src = url;
        return;
    }

    if (media.canPlayType('application/vnd.apple.mpegurl')) {
        media.src = url;
        return;
    }

    await _loadMediaPipScriptOnce('/js/vendor/hls-1.7.4.min.js');
    if (typeof Hls === 'undefined' || !Hls.isSupported()) {
        throw new Error('HLS playback is not supported in this browser');
    }

    if (_mediaPipHls) {
        try { _mediaPipHls.destroy(); } catch {}
        _mediaPipHls = null;
    }

    _mediaPipHls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 30,
    });
    _mediaPipHls.loadSource(url);
    _mediaPipHls.attachMedia(media);
    _mediaPipHls.on(Hls.Events.ERROR, (_event, data) => {
        if (data?.fatal) {
            try { _mediaPipHls.destroy(); } catch {}
            _mediaPipHls = null;
            media.dispatchEvent(new Event('error'));
        }
    });
}

async function _loadMediaPipPlayer(request) {
    const host = document.getElementById('bc-media-pip-host');
    const empty = document.getElementById('bc-media-pip-empty');
    const loading = document.getElementById('bc-media-pip-loading');
    _destroyMediaPipPlayer();

    let url = request.stream_url;
    if (!url || request.download_status !== 'ready') {
        try {
            const data = await api(`/media/queue/${request.id}/stream-url`);
            url = data?.stream_url || null;
        } catch {
            url = null;
        }
    }

    const playUrl = url;

    if (!playUrl) {
        empty.style.display = '';
        empty.querySelector('span').textContent = 'Server is still preparing this media';
        loading.style.display = 'none';
        return;
    }

    const isAudio = request.provider === 'audio';
    const media = document.createElement(isAudio ? 'audio' : 'video');
    media.src = playUrl;
    media.autoplay = true;
    media.controls = true;
    if (!isAudio) media.style.cssText = 'width:100%;height:100%;display:block;background:#000';
    else media.style.cssText = 'width:100%;min-height:60px;display:block;background:#111';

    media.addEventListener('canplay', () => { loading.style.display = 'none'; });
    media.addEventListener('error', () => { loading.style.display = 'none'; });

    host.appendChild(media);
    empty.style.display = 'none';

    try {
        await _attachMediaPipSource(media, playUrl);
    } catch (err) {
        console.warn('[MediaPip] player attach error:', err.message);
        empty.style.display = '';
        empty.querySelector('span').textContent = err.message || 'Media failed to load';
    }
    loading.style.display = 'none';
}

function _destroyMediaPipPlayer() {
    if (_mediaPipHls) {
        try { _mediaPipHls.destroy(); } catch {}
        _mediaPipHls = null;
    }
    const host = document.getElementById('bc-media-pip-host');
    if (!host) return;
    const el = host.querySelector('video, audio');
    if (el) {
        try { el.pause?.(); } catch {}
        el.remove();
    }
    _mediaPipCurrentId = null;
}

async function mediaPipSkip() {
    const np = _mediaPipState?.now_playing;
    if (!np) { toast('Nothing playing', 'warning'); return; }
    try {
        await api('/media/advance', { method: 'POST', body: { status: 'skipped' } });
        _mediaPipRefresh();
    } catch (e) { toast(e.message, 'error'); }
}

async function mediaPipStartNext() {
    try {
        await api('/media/start', { method: 'POST' });
        _mediaPipRefresh();
    } catch (e) { toast(e.message, 'error'); }
}

function _startMediaPipPoll() {
    _stopMediaPipPoll();
    _mediaPipPollTimer = setInterval(_mediaPipRefresh, 8000);
}

function _stopMediaPipPoll() {
    if (_mediaPipPollTimer) { clearInterval(_mediaPipPollTimer); _mediaPipPollTimer = null; }
}

function _connectMediaPipSocket() {
    const activeId = broadcastState.activeStreamId;
    if (!activeId) return;
    if (_mediaPipSocket && _mediaPipSocket._sid === activeId && _mediaPipSocket.readyState <= 1) return;
    try { _mediaPipSocket?.close(); } catch {}

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = new URL(`${protocol}//${window.location.host}/ws/chat`);
    const token = localStorage.getItem('token');
    url.searchParams.set('stream', activeId);

    const ws = new WebSocket(url.toString());
    ws._sid = activeId;
    ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'join_stream', streamId: activeId, token: token || undefined }));
    });
    ws.addEventListener('message', (event) => {
        try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'media_queue_update' && msg.state) {
                _mediaPipState = msg.state;
                _renderMediaPip();
            } else if (msg.type === 'media_now_playing' && msg.request) {
                if (_mediaPipState) _mediaPipState.now_playing = msg.request;
                _renderMediaPip();
            }
        } catch {}
    });
    ws.addEventListener('close', () => {
        if (_mediaPipSocket === ws) _mediaPipSocket = null;
    });
    _mediaPipSocket = ws;
}
/**
 * Load Broadcast Settings form
 */
function loadBroadcastSettingsForm() {
    loadNewsPreference();
    try {
        const saved = localStorage.getItem('openvibe_broadcast_settings_form') || '{}';
        const settings = JSON.parse(saved);

        // Populate form fields
        if (settings.defaultMethod) {
            selectDefaultStreamingMethod(settings.defaultMethod);
            document.getElementById('bc-settings-default-method')?.setAttribute('value', settings.defaultMethod);
        }

        if (settings.camera) document.getElementById('bc-settings-camera').value = settings.camera;
        if (settings.microphone) document.getElementById('bc-settings-microphone').value = settings.microphone;
        if (settings.micGain) {
            document.getElementById('bc-settings-mic-gain').value = settings.micGain;
            document.getElementById('bc-settings-mic-gain-display').textContent = settings.micGain + '%';
        }
        if (settings.echoCancellation !== undefined) {
            document.getElementById('bc-settings-echo-cancellation').checked = settings.echoCancellation;
        }
        if (settings.noiseSuppression !== undefined) {
            document.getElementById('bc-settings-noise-suppression').checked = settings.noiseSuppression;
        }
        if (settings.resolution) document.getElementById('bc-settings-resolution').value = settings.resolution;
        if (settings.fps) document.getElementById('bc-settings-fps').value = settings.fps;
        if (settings.bitrate) document.getElementById('bc-settings-bitrate').value = settings.bitrate;
        if (settings.ttsMode) document.getElementById('bc-settings-tts-mode').value = settings.ttsMode;
        if (settings.ttsVoice) document.getElementById('bc-settings-tts-voice').value = settings.ttsVoice;
        if (settings.vodPublic !== undefined) {
            document.getElementById('bc-settings-vod-public').checked = settings.vodPublic;
        }
    } catch (err) {
        console.error('Error loading broadcast settings form:', err);
    }

    // Refresh restream destinations and RS config into the settings tab
    loadRestreamDestinations().catch(() => {});
    loadRobotStreamerIntegration().catch(() => {});
}

/**
 * Update broadcast settings form
 */
function updateBroadcastSettings() {
    // Update mic gain display
    const gain = document.getElementById('bc-settings-mic-gain');
    const display = document.getElementById('bc-settings-mic-gain-display');
    if (gain && display) {
        display.textContent = gain.value + '%';
    }
}

/**
 * Save broadcast settings form
 */
function saveBroadcastSettingsForm() {
    try {
        const settings = {
            defaultMethod: document.getElementById('bc-settings-default-method')?.value || 'webrtc',
            camera: document.getElementById('bc-settings-camera')?.value || 'default',
            microphone: document.getElementById('bc-settings-microphone')?.value || 'default',
            micGain: parseInt(document.getElementById('bc-settings-mic-gain')?.value || 100),
            echoCancellation: document.getElementById('bc-settings-echo-cancellation')?.checked === true,
            noiseSuppression: document.getElementById('bc-settings-noise-suppression')?.checked === true,
            resolution: document.getElementById('bc-settings-resolution')?.value || '480p',
            fps: document.getElementById('bc-settings-fps')?.value || '30',
            bitrate: parseInt(document.getElementById('bc-settings-bitrate')?.value || 2500),
            ttsMode: document.getElementById('bc-settings-tts-mode')?.value || 'off',
            ttsVoice: document.getElementById('bc-settings-tts-voice')?.value || 'en-us',
            vodPublic: document.getElementById('bc-settings-vod-public')?.checked !== false
        };

        localStorage.setItem('openvibe_broadcast_settings_form', JSON.stringify(settings));

        // Sync settings form values to the live broadcastState so go-live uses them
        if (settings.microphone) _syncAudioSelectionUI(settings.microphone);
        if (settings.echoCancellation !== undefined) {
            broadcastState.settings.echoCancellation = settings.echoCancellation;
        }
        if (settings.noiseSuppression !== undefined) {
            broadcastState.settings.noiseSuppression = settings.noiseSuppression;
        }
        saveBroadcastSettings();

        // Show save confirmation
        const status = document.getElementById('bc-settings-save-status');
        if (status) {
            status.textContent = '✓ Settings saved';
            status.style.color = 'var(--success, #22c55e)';
            setTimeout(() => {
                status.textContent = '';
            }, 3000);
        }
    } catch (err) {
        console.error('Error saving settings:', err);
    }
}

/**
 * Reset broadcast settings to defaults
 */
function resetBroadcastSettingsForm() {
    if (!confirm('Reset all settings to defaults?')) return;

    try {
        localStorage.removeItem('openvibe_broadcast_settings_form');
        loadBroadcastSettingsForm();

        // Show reset confirmation
        const status = document.getElementById('bc-settings-save-status');
        if (status) {
            status.textContent = '✓ Settings reset';
            status.style.color = 'var(--success, #22c55e)';
            setTimeout(() => {
                status.textContent = '';
            }, 3000);
        }
    } catch (err) {
        console.error('Error resetting settings:', err);
    }
}

/**
 * Select default streaming method (updates both form and hidden input)
 */
function selectDefaultStreamingMethod(method) {
    const cards = document.querySelectorAll('#bc-broadcast-settings-tab .bc-method-card');
    cards.forEach(card => {
        card.classList.toggle('selected', card.dataset.method === method);
    });
    
    const input = document.getElementById('bc-settings-default-method');
    if (input) input.value = method;
}

/**
 * Format duration in seconds to HH:MM:SS
 */
function formatDuration(seconds) {
    if (!seconds || seconds < 0) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Load Broadcast Settings values into the Go Live form
 */
function loadBroadcastSettingsToForm() {
    try {
        const saved = localStorage.getItem('openvibe_broadcast_settings_form') || '{}';
        const settings = JSON.parse(saved);

        // Select the streaming method
        if (settings.defaultMethod) {
            selectStreamMethod(settings.defaultMethod);
        }

        // Pre-select devices if saved
        if (settings.camera) {
            const cameraSelect = document.getElementById('bc-create-camera');
            if (cameraSelect) cameraSelect.value = settings.camera;
        }
        if (settings.microphone) {
            const micSelect = document.getElementById('bc-create-audio');
            if (micSelect) micSelect.value = settings.microphone;
        }

        // Show a confirmation message
        toast('✓ Defaults loaded from Broadcast Settings', 'success');
    } catch (err) {
        console.error('Error loading broadcast settings to form:', err);
        toast('Error loading settings', 'error');
    }
}

/* ── Breaking News Preference ────────────────────────────────── */
async function loadNewsPreference() {
    try {
        const data = await api('/news/my-settings');
        const cb = document.getElementById('bc-settings-news-enabled');
        const status = document.getElementById('bc-news-status');
        if (cb) cb.checked = !!data.enabled;
        if (status) status.textContent = data.enabled === null ? 'Inheriting global setting' : '';
    } catch { /* non-critical */ }
}

async function updateNewsPreference(enabled) {
    try {
        await api('/news/my-settings', { method: 'PUT', body: { enabled } });
        const status = document.getElementById('bc-news-status');
        if (status) status.textContent = enabled ? 'News headlines enabled for your streams' : 'News headlines disabled';
    } catch (err) {
        toast(err.message || 'Failed to update news setting', 'error');
    }
}

/* ── Preview Toggle ──────────────────────────────────────────── */
let _viewerPreviewWindow = null;

function toggleBroadcastPreview() {
    const video = document.getElementById('bc-video-preview');
    const btn = document.getElementById('bc-btn-toggle-preview');
    if (!video || !btn) return;
    if (video.style.display === 'none') {
        video.style.display = '';
        btn.innerHTML = '<i class="fa-solid fa-eye-slash"></i> Hide preview';
    } else {
        video.style.display = 'none';
        btn.innerHTML = '<i class="fa-solid fa-eye"></i> Show preview';
    }
}

/**
 * Open a viewer-style preview — shows what viewers actually see.
 * Opens the active stream's direct watch URL so the user sees the right stream
 * even if they have multiple slots.
 */
function openViewerPreview() {
    const streamId = broadcastState.activeStreamId;
    if (!streamId && !currentUser?.username) {
        toast('Log in to use viewer preview', 'error');
        return;
    }
    if (_viewerPreviewWindow && !_viewerPreviewWindow.closed) {
        _viewerPreviewWindow.focus();
        return;
    }
    // The channel page of this stream's slot, by the slot's slug, else the slot's id: what a viewer
    // opens. streamData is the stream row, so those are managed_stream_slug / managed_stream_id; it
    // has no `slug`, and the live stream's own id in the slot position opened another slot or none.
    const ss = streamId ? getStreamState(streamId) : null;
    const streamData = ss?.streamData || null;
    const slot = streamData?.managed_stream_slug || streamData?.managed_stream_id || null;
    const url = currentUser?.username ? channelPath(currentUser.username, slot) : '/';
    // On a phone a popup is a new tab, and a phone pauses the camera of the tab left behind: the stream ended
    // (owner, 10-16). There the preview opens over the page instead (broadcast-studio.js).
    // 12-12 (Maticus, GrassBot: "watch as viewer looks bad"): there, only the player (the stream's popout player), never the whole
    // channel page with a second chat inside the studio.
    if (window.bcStudio && bcStudio.phone() && getStreamState(streamId)?.localStream) {
        const player = currentUser?.username ? `/@${encodeURIComponent(currentUser.username)}${slot != null ? `/${encodeURIComponent(slot)}` : ''}/popout` : url;
        return bcStudio.showViewer(player);
    }
    _viewerPreviewWindow = window.open(
        url,
        'viewer-preview',
        'width=960,height=620,menubar=no,toolbar=no,location=no'
    );
}

/* ── Popout Chat ─────────────────────────────────────────────── */
function popoutBroadcastChat() {
    // Use the same lightweight popout as stream/global chat (consistent behavior)
    if (typeof popoutStreamChat === 'function') {
        popoutStreamChat();
    } else if (currentUser?.username) {
        window.open(channelPath(currentUser.username), '_blank', 'width=400,height=700');
    }
}

/* ── RTMP/JSMPEG Live Thumbnail Preview ──────────────────────── */
let _rtmpPreviewTimer = null;

function startRtmpPreview(streamId) {
    stopRtmpPreview();
    const el = document.getElementById('bc-rtmp-preview');
    const img = document.getElementById('bc-rtmp-preview-img');
    if (!el || !img) return;
    // The stream's current live thumbnail (server/media-proxy/thumbnails.js; the server grabs a new
    // frame about every 2 minutes). /thumbnails/… was never served, so this preview never showed.
    const update = () => {
        img.src = `/api/thumbnails/stream-${streamId}-live.jpg?t=${Date.now()}`;
        img.onerror = () => { el.style.display = 'none'; };
        img.onload = () => { el.style.display = ''; };
    };
    update();
    _rtmpPreviewTimer = setInterval(update, 10000);
}

function stopRtmpPreview() {
    if (_rtmpPreviewTimer) { clearInterval(_rtmpPreviewTimer); _rtmpPreviewTimer = null; }
    const el = document.getElementById('bc-rtmp-preview');
    if (el) el.style.display = 'none';
}

/* ── Disconnect Alert Banner + Audible Alert ─────────────────── */
let _disconnectAlertShown = false;
/** A stored opt-in (this browser only); off unless the broadcaster turned it on. */
function _alertOptIn(key) { try { return localStorage.getItem(key) === '1'; } catch { return false; } }
let _disconnectAudioEnabled = _alertOptIn('bc-disconnect-audio'); // Default off — user must opt in

/** Two short beeps through Web Audio (the pitch tells the alerts apart). */
function _playAlertBeep(frequency) {
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.frequency.value = frequency;
        osc.type = 'square';
        gain.gain.value = 0.3;
        osc.start();
        // Two beeps: 150ms on, 100ms off, 150ms on
        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.setValueAtTime(0, ctx.currentTime + 0.15);
        gain.gain.setValueAtTime(0.3, ctx.currentTime + 0.25);
        gain.gain.setValueAtTime(0, ctx.currentTime + 0.4);
        osc.stop(ctx.currentTime + 0.45);
        osc.onended = () => ctx.close();
    } catch { /* Web Audio not available */ }
}

/** Play the disconnect beep, if the broadcaster opted in */
function _playDisconnectBeep() {
    if (!_disconnectAudioEnabled) return;
    _playAlertBeep(800);
}

function showDisconnectAlert(reason) {
    if (_disconnectAlertShown) return;
    _disconnectAlertShown = true;
    let banner = document.getElementById('bc-disconnect-alert');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'bc-disconnect-alert';
        banner.className = 'bc-disconnect-alert';
    }
    // Above the browser preview, or above the RTMP feed status when the stream comes from an encoder
    // (the browser section is hidden then, and a banner inside it was never seen).
    const browserBox = document.getElementById('bc-browser-broadcast');
    const anchor = (browserBox && browserBox.style.display !== 'none' && document.querySelector('.bc-video-container'))
        || document.getElementById('bc-rtmp-status') || document.getElementById('bc-live-section');
    if (anchor && anchor.previousElementSibling !== banner) anchor.parentElement.insertBefore(banner, anchor);
    banner.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> <span>Connection lost — ${reason || 'reconnecting...'}</span><button class="btn btn-small btn-outline" onclick="dismissDisconnectAlert()"><i class="fa-solid fa-xmark"></i></button>`;
    banner.style.display = '';
    _playDisconnectBeep();
}

/* ── Low-Bitrate Alert (opt-in) ──────────────────────────────── */
let _lowBitrateAlertEnabled = _alertOptIn('bc-lowbitrate-audio'); // Default off — user must opt in
const LOW_BITRATE_RATIO = 0.3;       // measured upload under 30% of the target bitrate…
const LOW_BITRATE_SAMPLES = 3;       // …in three stats samples in a row (6 s apart, so ≈18 s)

/**
 * Called with every stats sample of the active browser stream. A connected stream whose upload stays
 * well under its target warns once per episode (toast + a lower beep), and only when the broadcaster
 * opted in: a still scene can legitimately send little, so this is never on by default.
 */
function _checkLowBitrate(ss, bitrateKbps, connState) {
    if (!ss) return;
    const targetKbps = getTargetVideoBitrate() / 1000;
    const connected = connState === 'connected' || connState === 'completed';
    const low = connected && bitrateKbps > 0 && bitrateKbps < targetKbps * LOW_BITRATE_RATIO;
    if (!low) { ss._lowBitrateSamples = 0; ss._lowBitrateAlerted = false; return; }
    ss._lowBitrateSamples = (ss._lowBitrateSamples || 0) + 1;
    if (ss._lowBitrateSamples < LOW_BITRATE_SAMPLES || ss._lowBitrateAlerted || !_lowBitrateAlertEnabled) return;
    ss._lowBitrateAlerted = true;
    toast(`Low bitrate: ${bitrateKbps} kbps of ${Math.round(targetKbps)} kbps — viewers may see stutter or blur`, 'warning');
    _playAlertBeep(440);
}

function dismissDisconnectAlert() {
    _disconnectAlertShown = false;
    const banner = document.getElementById('bc-disconnect-alert');
    if (banner) banner.style.display = 'none';
}
