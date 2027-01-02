/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — Stream Player (JSMPEG / WebRTC / HLS)
   ═══════════════════════════════════════════════════════════════ */

let player = null;
let playerType = null;
// _playerGen guard
let _playerGen = 0;

// mediasoup-client for SFU viewer consumption
let _mediasoupModulePromise = null;
let _mediasoupDevice = null;

async function loadMediasoupClient() {
    if (!_mediasoupModulePromise) {
        // From Live itself (scripts/vendor/mediasoup-client.js): esm.sh was a new origin and a waterfall of modules.
        _mediasoupModulePromise = import('/js/vendor/mediasoup-client-3.18.7.min.js');
        _mediasoupModulePromise.catch(() => { _mediasoupModulePromise = null; });
    }
    return _mediasoupModulePromise;
}

/**
 * Fullscreen on every browser (2026-11-20): an iPhone has no element fullscreen, only a video's own
 * (webkitEnterFullscreen), and older Safari only the prefixed call. The live player's button threw
 * "container.requestFullscreen is not a function" 18 times in real visits (RUM). Toggles; the order is
 * openvibe-shared/player.js's.
 */
function _spToggleFullscreen(box, video) {
    const d = document;
    if (d.fullscreenElement || d.webkitFullscreenElement) {
        const exit = d.exitFullscreen || d.webkitExitFullscreen;
        try { const p = exit && exit.call(d); if (p && p.catch) p.catch(() => {}); } catch { /* already out */ }
        return;
    }
    if (box && box.requestFullscreen) { box.requestFullscreen().catch(() => {}); return; }
    if (box && box.webkitRequestFullscreen) { try { box.webkitRequestFullscreen(); } catch { /* refused */ } return; }
    if (video && video.webkitEnterFullscreen) { try { video.webkitEnterFullscreen(); } catch { /* not ready yet */ } }
}

// Viewer manual play/pause intent. Tracked on the (persistent) <video> element so a
// stream reconnect — e.g. the streamer's connection cuts out and comes back — does NOT
// force a stream the viewer deliberately paused back into playback. Reset on every fresh
// stream load (initPlayer), set by the play/pause button, and enforced by a one-time
// 'play' listener that re-pauses any autoplay-attribute resume while intent is paused.
function viewerWantsPaused() {
    const v = document.getElementById('video-element');
    return !!(v && v._viewerPaused);
}
function setViewerPausedIntent(paused) {
    const v = document.getElementById('video-element');
    if (v) v._viewerPaused = !!paused;
}

// Module-level failure counter — prevents infinite reconnect loops
let _totalIceFailures = 0;
const MAX_ICE_FAILURES = 25;
// Guard: prevents concurrent handleSfuViewerReady() executions causing cascading re-watches
let _sfuViewerSetupInProgress = false;

// Clip recording state (rolling buffer for live clips)
let clipRecorder = null;
let clipHeaderChunk = null;  // First chunk contains the WebM EBML header — must be preserved
let clipChunks = [];
let clipStreamId = null;
let streamRef = null; // current stream object for clip recording
let clipSourceStream = null;
let clipRecorderMimeType = null;
let clipTimingBaseMs = 0;
let _jsmpegClipSetupTimer = null;
const CLIP_BUFFER_SECONDS = 30;
const externalScriptPromises = new Map();
const PLAYER_SIGNALING_MAX_BUFFERED_AMOUNT = 256 * 1024;
const PLAYER_VOLUME_KEY = 'openvibe_player_volume';
const PLAYER_MUTED_KEY = 'openvibe_player_muted';
const PLAYER_DIAGNOSTIC_EVENT_LIMIT = 80;
const PLAYER_PHASE_SLOW_TIMEOUTS = {
    signal: 8000,
    source: 10000,
    queue: 12000,
    engine: 7000,
    transport: 12000,
    buffer: 18000,
    reconnect: 15000,
};
const PLAYER_PHASE_SLOW_HINTS = {
    signal: 'The player is still opening the viewer session. If this hangs, the stream service or websocket path may be unavailable.',
    source: 'The broadcaster is live, but the source is still being attached for viewers.',
    queue: 'The live shell exists, but usable audio/video has not reached the viewer path yet.',
    engine: 'The playback engine is still loading. A browser extension, cached script error, or blocked dependency can stall here.',
    transport: 'ICE / DTLS negotiation is taking longer than expected. TURN or firewall issues are common causes here.',
    buffer: 'The player is connected but still waiting for usable frames or segments. This usually means the live source is not producing clean media yet.',
    reconnect: 'The player is retrying automatically. If this repeats, copy the diagnostics so we can see where the stream pipeline is stalling.',
};
const PLAYER_PHASE_DISPLAY_LABELS = {
    signal: 'Connecting',
    source: 'Finding stream',
    queue: 'Waiting for video',
    engine: 'Starting player',
    transport: 'Opening secure link',
    buffer: 'Finishing up',
    reconnect: 'Reconnecting',
    live: 'Live',
    error: 'Needs attention',
    ended: 'Stream ended',
};
const PLAYER_PHASE_BRIEF_COPY = {
    signal: 'Getting your viewer ready.',
    source: 'The stream is online and warming up.',
    queue: 'Looking for the live feed.',
    engine: 'Starting the playback engine.',
    transport: 'Opening a secure media path.',
    buffer: 'Bringing in the first live moments.',
    reconnect: 'Trying again automatically.',
    live: 'Everything is flowing.',
    error: 'Something interrupted playback.',
    ended: 'Thanks for hanging out.',
};
const PLAYER_STEP_LABELS = {
    signal: 'Signal',
    source: 'Source',
    engine: 'Engine',
    transport: 'Transport',
    buffer: 'Buffer',
    live: 'Live',
};
const PLAYER_STEP_SETS = {
    webrtc: ['signal', 'source', 'engine', 'transport', 'buffer', 'live'],
    hls: ['signal', 'engine', 'buffer', 'live'],
    rtmp: ['signal', 'engine', 'buffer', 'live'],
    flv: ['signal', 'engine', 'buffer', 'live'],
    jsmpeg: ['engine', 'transport', 'buffer', 'live'],
    default: ['signal', 'buffer', 'live'],
};
const PLAYER_PHASE_TO_STEP = {
    idle: 'signal',
    signal: 'signal',
    source: 'source',
    queue: 'source',
    engine: 'engine',
    transport: 'transport',
    buffer: 'buffer',
    reconnect: 'signal',
    live: 'live',
    error: 'buffer',
    ended: 'live',
};

let playerLoadState = null;
let _playerSlowTimer = null;
let _playerPlaceholderHideTimer = null;

function _getPlayerProtocolLabel(protocol) {
    switch (protocol) {
        case 'webrtc': return 'WebRTC SFU';
        case 'jsmpeg': return 'JSMPEG Relay';
        case 'flv': return 'HTTP-FLV';
        case 'rtmp':
        case 'hls': return 'HLS / RTMP';
        default: return 'Live Stream';
    }
}

function _getPlayerPhaseDisplayLabel(phase) {
    return PLAYER_PHASE_DISPLAY_LABELS[phase] || 'Loading';
}

function _getPlayerBriefCopy(phase) {
    return PLAYER_PHASE_BRIEF_COPY[phase] || 'Getting things ready.';
}

function _createPlayerLoadState(protocol = 'default', stream = null) {
    return {
        sessionId: Math.random().toString(36).slice(2, 10),
        protocol,
        streamId: stream?.id || null,
        streamSlug: stream?.slug || stream?.stream_slug || stream?.endpoint?.slug || '',
        phase: 'signal',
        title: 'Getting the stream ready',
        detail: 'Preparing the live player.',
        hint: '',
        severity: 'info',
        showDiagnostics: false,
        isSlow: false,
        startedAt: Date.now(),
        events: [],
    };
}

function _ensurePlayerLoadState(protocol = playerType || streamRef?.protocol || 'default', stream = streamRef) {
    const streamId = stream?.id || null;
    if (!playerLoadState || playerLoadState.protocol !== protocol || playerLoadState.streamId !== streamId) {
        playerLoadState = _createPlayerLoadState(protocol, stream);
    }
    return playerLoadState;
}

function _clearPlayerSlowTimer() {
    if (_playerSlowTimer) {
        clearTimeout(_playerSlowTimer);
        _playerSlowTimer = null;
    }
}

function _clearPlayerPlaceholderHideTimer() {
    if (_playerPlaceholderHideTimer) {
        clearTimeout(_playerPlaceholderHideTimer);
        _playerPlaceholderHideTimer = null;
    }
}

function _pushPlayerDiagnostic(event, detail = '') {
    const state = _ensurePlayerLoadState();
    state.events.push({ at: Date.now(), event, detail: String(detail || '') });
    if (state.events.length > PLAYER_DIAGNOSTIC_EVENT_LIMIT) {
        state.events.splice(0, state.events.length - PLAYER_DIAGNOSTIC_EVENT_LIMIT);
    }
}

function _resetPlayerLoadState(protocol = playerType || streamRef?.protocol || 'default', stream = streamRef) {
    _clearPlayerSlowTimer();
    playerLoadState = _createPlayerLoadState(protocol, stream);
    _pushPlayerDiagnostic('session.start', `${_getPlayerProtocolLabel(protocol)} session created`);
}

function _getPlayerStepStates(protocol, phase) {
    const steps = PLAYER_STEP_SETS[protocol] || PLAYER_STEP_SETS.default;
    const currentStep = PLAYER_PHASE_TO_STEP[phase] || 'signal';
    const currentIndex = Math.max(steps.indexOf(currentStep), 0);
    return steps.map((step, index) => ({
        key: step,
        label: PLAYER_STEP_LABELS[step] || step,
        state: index < currentIndex ? 'done' : (index === currentIndex ? 'current' : 'pending'),
    }));
}

function _getPlayerProgressMeta(protocol, phase) {
    const steps = PLAYER_STEP_SETS[protocol] || PLAYER_STEP_SETS.default;
    const currentStep = PLAYER_PHASE_TO_STEP[phase] || 'signal';
    const currentIndex = Math.max(steps.indexOf(currentStep), 0);
    const maxIndex = Math.max(steps.length - 1, 1);
    return {
        currentIndex,
        totalSteps: steps.length,
        progressPercent: phase === 'live' ? 100 : Math.round((currentIndex / maxIndex) * 100),
        stepText: phase === 'live' ? 'Ready to watch' : `Step ${Math.min(currentIndex + 1, steps.length)} of ${steps.length}`,
    };
}

function _collectPlayerRuntimeSnapshot() {
    const video = document.getElementById('video-element');
    const stream = video?.srcObject;
    const tracks = stream?.getTracks?.() || [];
    return {
        page: window.location.href,
        readyState: video?.readyState ?? 'n/a',
        networkState: video?.networkState ?? 'n/a',
        paused: video ? String(video.paused) : 'n/a',
        muted: video ? String(video.muted) : 'n/a',
        currentTime: video?.currentTime != null ? Number(video.currentTime).toFixed(2) : 'n/a',
        videoSize: video ? `${video.videoWidth || 0}x${video.videoHeight || 0}` : 'n/a',
        signalingWs: player?.ws ? player.ws.readyState : 'n/a',
        sfuTransport: player?._sfuRecvTransport?.connectionState || 'n/a',
        trackSummary: tracks.length
            ? tracks.map((track) => `${track.kind}:${track.readyState}:muted=${track.muted}:enabled=${track.enabled}`).join(', ')
            : 'none',
        networkHint: navigator.connection?.effectiveType || 'unknown',
    };
}

function _buildPlayerDiagnosticsText() {
    const state = _ensurePlayerLoadState();
    const snapshot = _collectPlayerRuntimeSnapshot();
    const lines = [
        'OpenVibe.Live playback diagnostics',
        `session=${state.sessionId}`,
        `stream_id=${state.streamId || 'unknown'}`,
        `stream_slug=${state.streamSlug || 'unknown'}`,
        `protocol=${state.protocol}`,
        `phase=${state.phase}`,
        `title=${state.title}`,
        `detail=${state.detail || '-'}`,
        `hint=${state.hint || '-'}`,
        `page=${snapshot.page}`,
        `ready_state=${snapshot.readyState}`,
        `network_state=${snapshot.networkState}`,
        `paused=${snapshot.paused}`,
        `muted=${snapshot.muted}`,
        `current_time=${snapshot.currentTime}`,
        `video_size=${snapshot.videoSize}`,
        `signaling_ws=${snapshot.signalingWs}`,
        `sfu_transport=${snapshot.sfuTransport}`,
        `tracks=${snapshot.trackSummary}`,
        `network_hint=${snapshot.networkHint}`,
        `user_agent=${navigator.userAgent}`,
        'events:',
    ];
    for (const entry of state.events) {
        lines.push(`- ${new Date(entry.at).toISOString()} | ${entry.event}${entry.detail ? ` | ${entry.detail}` : ''}`);
    }
    return lines.join('\n');
}

async function copyPlayerDiagnostics() {
    const text = _buildPlayerDiagnosticsText();
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const el = document.createElement('textarea');
            el.value = text;
            el.style.position = 'fixed';
            el.style.opacity = '0';
            document.body.appendChild(el);
            el.focus();
            el.select();
            document.execCommand('copy');
            el.remove();
        }
        if (typeof toast === 'function') toast('Playback diagnostics copied', 'success');
    } catch (err) {
        console.warn('[Player] Failed to copy diagnostics:', err.message);
        if (typeof toast === 'function') toast('Could not copy playback diagnostics', 'error');
    }
}

function reloadPlayerPage() {
    window.location.reload();
}

if (typeof window !== 'undefined') {
    window.copyPlayerDiagnostics = copyPlayerDiagnostics;
    window.reloadPlayerPage = reloadPlayerPage;
}

function _resetPlayerRevealState() {
    const container = document.getElementById('video-container');
    const placeholder = document.querySelector('.video-placeholder');
    const video = document.getElementById('video-element');
    const canvas = document.getElementById('video-canvas');

    _clearPlayerPlaceholderHideTimer();
    container?.classList.remove('player-handoff-active', 'player-handoff-complete');
    placeholder?.classList.remove('is-exiting');
    if (placeholder && placeholder.style.display === 'none' && playerLoadState?.phase !== 'live') {
        placeholder.style.display = '';
    }
    video?.classList.remove('is-revealed');
    canvas?.classList.remove('is-revealed');
}

function _revealPlayerSurface(surface = (playerType === 'jsmpeg' ? 'canvas' : 'video')) {
    const container = document.getElementById('video-container');
    const placeholder = document.querySelector('.video-placeholder');
    const video = document.getElementById('video-element');
    const canvas = document.getElementById('video-canvas');

    _clearPlayerPlaceholderHideTimer();
    container?.classList.remove('player-handoff-complete');
    container?.classList.add('player-handoff-active');

    if (surface === 'canvas') {
        canvas?.classList.add('is-revealed');
        video?.classList.remove('is-revealed');
    } else {
        video?.classList.add('is-revealed');
        canvas?.classList.remove('is-revealed');
    }

    requestAnimationFrame(() => {
        container?.classList.add('player-handoff-complete');
    });

    if (placeholder) {
        placeholder.style.display = '';
        placeholder.classList.add('is-exiting');
        _playerPlaceholderHideTimer = setTimeout(() => {
            placeholder.style.display = 'none';
            placeholder.classList.remove('is-exiting');
            _playerPlaceholderHideTimer = null;
        }, 520);
    }
}

function _ensurePlayerLoaderStructure(placeholder) {
    if (placeholder._playerLoaderEls?.shell && placeholder.contains(placeholder._playerLoaderEls.shell)) {
        return placeholder._playerLoaderEls;
    }

    placeholder.innerHTML = `
        <div class="player-loader-shell">
            <div class="player-loader-visual" aria-hidden="true">
                <div class="player-loader-halo halo-a"></div>
                <div class="player-loader-halo halo-b"></div>
                <div class="player-loader-orb orb-a"></div>
                <div class="player-loader-orb orb-b"></div>
                <div class="player-loader-core">
                    <div class="player-loader-core-ring"></div>
                    <div class="player-loader-core-dot"></div>
                </div>
                <div class="player-loader-grid"></div>
                <div class="player-loader-sheen"></div>
            </div>
            <div class="player-loader-copy">
                <div class="player-loader-kicker">
                    <span class="player-loader-badge"></span>
                    <span class="player-loader-meta"></span>
                </div>
                <div class="player-loader-summary">
                    <h3 class="player-loader-title"></h3>
                    <p class="player-loader-brief"></p>
                </div>
                <div class="player-loader-progress">
                    <div class="player-loader-progress-rail"><span class="player-loader-progress-fill"></span></div>
                    <div class="player-loader-steps"></div>
                </div>
                <div class="player-loader-expanded">
                    <p class="player-loader-detail"></p>
                    <p class="player-loader-hint">
                        <i class="fa-solid fa-sparkles"></i>
                        <span></span>
                    </p>
                    <div class="player-loader-actions">
                        <button class="player-loader-action" type="button" data-action="copy-diagnostics">
                            <i class="fa-solid fa-bug"></i> Copy debug info
                        </button>
                        <button class="player-loader-action secondary" type="button" data-action="reload-player">
                            <i class="fa-solid fa-rotate-right"></i> Refresh player
                        </button>
                        <button class="player-loader-action secondary" type="button" data-action="dismiss-player">
                            <i class="fa-solid fa-xmark"></i> Close notice
                        </button>
                    </div>
                    <details class="player-loader-diagnostics">
                        <summary>Technical details</summary>
                        <pre tabindex="0"></pre>
                    </details>
                </div>
            </div>
        </div>`;

    placeholder._playerLoaderEls = {
        shell: placeholder.querySelector('.player-loader-shell'),
        badge: placeholder.querySelector('.player-loader-badge'),
        meta: placeholder.querySelector('.player-loader-meta'),
        title: placeholder.querySelector('.player-loader-title'),
        brief: placeholder.querySelector('.player-loader-brief'),
        progressFill: placeholder.querySelector('.player-loader-progress-fill'),
        steps: placeholder.querySelector('.player-loader-steps'),
        expanded: placeholder.querySelector('.player-loader-expanded'),
        detail: placeholder.querySelector('.player-loader-detail'),
        hint: placeholder.querySelector('.player-loader-hint'),
        hintText: placeholder.querySelector('.player-loader-hint span'),
        actions: placeholder.querySelector('.player-loader-actions'),
        diagnostics: placeholder.querySelector('.player-loader-diagnostics'),
        diagnosticsSummary: placeholder.querySelector('.player-loader-diagnostics summary'),
        diagnosticsPre: placeholder.querySelector('.player-loader-diagnostics pre'),
    };

    if (!placeholder._playerLoaderEls?.actionsListenerAttached) {
        const actionsEl = placeholder._playerLoaderEls.actions;
        if (actionsEl) {
            actionsEl.addEventListener('click', (event) => {
                const button = event.target.closest('button[data-action]');
                if (!button) return;
                const action = button.dataset.action;
                if (action === 'copy-diagnostics') {
                    copyPlayerDiagnostics();
                } else if (action === 'reload-player') {
                    reloadPlayerPage();
                } else if (action === 'dismiss-player') {
                    _hidePlayerPlaceholder();
                }
            });
            placeholder._playerLoaderEls.actionsListenerAttached = true;
        }
    }

    return placeholder._playerLoaderEls;
}

// The network's one loading look (Shared 4.21 loading.js; the owner, 2026-10-28, of the old card: "old and outdated…
// consider the latest frames of the stream… no borders and wasted space and padding… minimalistic… a better animation").
// It covers the player edge to edge: the stream's own thumbnail blurred behind, the phase in a word with one line under
// it, a thin line that fills step by step; help (Try again, Copy details) only when it is slow or fails. Live's phases,
// timers and diagnostics are unchanged; without loading.js the card above is still drawn.
function _renderSharedLoader(placeholder, state, progress, briefCopy, showExpanded) {
    let l = placeholder._ovLoader;
    if (!l || !placeholder.contains(l.element)) {
        placeholder.textContent = '';
        placeholder._playerLoaderEls = null;
        placeholder.classList.add('ovld-host');
        l = placeholder._ovLoader = window.OpenVibeLoading.mount(placeholder, { poster: placeholder.dataset.thumb || '', steps: progress.totalSteps });
    }
    const actions = [
        { label: 'Try again', onClick: () => reloadPlayerPage() },
        { label: 'Copy details', onClick: () => copyPlayerDiagnostics() },
    ];
    if (state.severity === 'error') {
        l.fail({ title: state.title || 'Playback stopped', detail: state.detail || briefCopy, actions });
        return;
    }
    // An ended stream is not loading: the same picture and words, still (no ring turning, no line filling).
    const ended = state.phase === 'ended';
    l.element.classList.toggle('is-still', ended);
    l.update({ label: ended ? (state.title || 'Stream has ended') : _getPlayerPhaseDisplayLabel(state.phase), sub: ended ? (state.detail || briefCopy) : briefCopy,
        ...(ended ? {} : { step: progress.currentIndex, steps: progress.totalSteps }) });
    if (showExpanded && !ended) l.slow({ hint: state.hint || state.detail || 'This is taking longer than usual.', actions });
}

function _animatePlayerLoaderStatus(shell) {
    if (!shell) return;
    shell.classList.remove('is-phase-changing');
    void shell.offsetWidth;
    shell.classList.add('is-phase-changing');
    clearTimeout(shell._playerPhaseTimer);
    shell._playerPhaseTimer = setTimeout(() => {
        shell.classList.remove('is-phase-changing');
    }, 420);
}

/** The player off the screen carries .is-offscreen, and its loader holds still there (channel.css): one observer a
 *  player, made the first time the loader shows. */
function _watchPlayerOnScreen(container) {
    if (!container || container._ovOnScreen || typeof IntersectionObserver !== 'function') return;
    container._ovOnScreen = new IntersectionObserver((entries) => {
        const off = !entries[entries.length - 1].isIntersecting;
        if (container.classList.contains('is-offscreen') !== off) container.classList.toggle('is-offscreen', off);
    });
    container._ovOnScreen.observe(container);
}

function _renderPlayerPlaceholder() {
    const placeholder = document.querySelector('.video-placeholder');
    if (!placeholder) return;

    const state = _ensurePlayerLoadState();
    const protocol = state.protocol || 'default';
    const video = document.getElementById('video-element');
    if (_isVideoPlaybackLive(video) && state.phase !== 'ended') {
        state.phase = 'live';
        state.isSlow = false;
        state.showDiagnostics = false;
        _hidePlayerPlaceholder();
        return;
    }
    const steps = _getPlayerStepStates(protocol, state.phase);
    const progress = _getPlayerProgressMeta(protocol, state.phase);
    const showExpanded = state.isSlow || state.severity === 'error';
    const showTroubleshooting = showExpanded && (state.showDiagnostics || state.severity === 'error');
    const briefCopy = _getPlayerBriefCopy(state.phase);
    const renderSignature = `${state.phase}|${state.title}|${showExpanded}|${showTroubleshooting}|${state.severity}`;

    _clearPlayerPlaceholderHideTimer();
    _watchPlayerOnScreen(placeholder.closest('.video-container'));
    placeholder.style.display = '';
    placeholder.classList.add('player-placeholder-rich');
    placeholder.classList.remove('is-exiting');
    placeholder.dataset.protocol = protocol;
    placeholder.dataset.phase = state.phase || 'signal';
    placeholder.dataset.severity = state.severity || 'info';

    if (window.OpenVibeLoading) {
        _renderSharedLoader(placeholder, state, progress, briefCopy, showExpanded);
        return;
    }
    const els = _ensurePlayerLoaderStructure(placeholder);
    if (placeholder.dataset.renderSignature !== renderSignature) {
        _animatePlayerLoaderStatus(els.shell);
        placeholder.dataset.renderSignature = renderSignature;
    }

    els.shell.classList.toggle('is-slow', state.isSlow);
    els.shell.classList.toggle('is-expanded', showExpanded);
    els.shell.classList.toggle('is-error', state.severity === 'error');
    els.badge.textContent = _getPlayerProtocolLabel(protocol);
    els.meta.textContent = showExpanded ? _getPlayerPhaseDisplayLabel(state.phase) : progress.stepText;
    els.title.textContent = state.title;
    els.brief.textContent = briefCopy;
    els.progressFill.style.width = `${progress.progressPercent}%`;
    els.steps.innerHTML = steps.map((step) => `<span class="player-loader-step is-${step.state}">${step.label}</span>`).join('');
    els.expanded.classList.toggle('is-visible', showExpanded);
    els.detail.textContent = state.detail || briefCopy;
    els.detail.classList.toggle('is-visible', showExpanded && !!state.detail);
    els.hintText.textContent = state.hint || '';
    els.hint.classList.toggle('is-visible', showExpanded && !!state.hint);
    els.actions.classList.toggle('is-visible', showTroubleshooting);
    els.diagnostics.classList.toggle('is-visible', showTroubleshooting);
    els.diagnosticsSummary.textContent = state.severity === 'error' ? 'Technical details' : 'Need help? Open technical details';
    els.diagnosticsPre.textContent = showTroubleshooting ? _buildPlayerDiagnosticsText() : '';
    if (showTroubleshooting) {
        els.diagnostics.open = state.severity === 'error';
    } else {
        els.diagnostics.open = false;
    }
}

function _setPlayerStatus({
    protocol = playerLoadState?.protocol || playerType || streamRef?.protocol || 'default',
    phase = 'signal',
    title = 'Getting the stream ready',
    detail = '',
    hint = '',
    severity = 'info',
    showDiagnostics = false,
    slowAfterMs,
} = {}) {
    const state = _ensurePlayerLoadState(protocol, streamRef);
    state.protocol = protocol;
    state.phase = phase;
    state.title = title;
    state.detail = detail;
    state.hint = hint;
    state.severity = severity;
    state.showDiagnostics = showDiagnostics || severity === 'error';
    state.isSlow = false;

    _pushPlayerDiagnostic(`phase.${phase}`, `${title}${detail ? ` — ${detail}` : ''}`);
    _renderPlayerPlaceholder();

    _clearPlayerSlowTimer();
    const slowThreshold = slowAfterMs === undefined ? PLAYER_PHASE_SLOW_TIMEOUTS[phase] : slowAfterMs;
    if (slowThreshold && severity !== 'error' && phase !== 'live' && phase !== 'ended') {
        _playerSlowTimer = setTimeout(() => {
            const currentState = _ensurePlayerLoadState(protocol, streamRef);
            if (currentState.phase !== phase || currentState.severity === 'error') return;
            currentState.isSlow = true;
            currentState.showDiagnostics = true;
            if (!currentState.hint) currentState.hint = PLAYER_PHASE_SLOW_HINTS[phase] || '';
            _pushPlayerDiagnostic(`phase.${phase}.slow`, `Exceeded ${slowThreshold}ms`);
            _renderPlayerPlaceholder();
        }, slowThreshold);
    }
}

function _hidePlayerPlaceholder(surface = (playerType === 'jsmpeg' ? 'canvas' : 'video')) {
    _revealPlayerSurface(surface);
    _clearPlayerSlowTimer();
    const placeholder = document.querySelector('.video-placeholder');
    if (placeholder) {
        placeholder.style.display = 'none';
        placeholder.classList.remove('is-exiting');
    }
    if (playerLoadState) {
        playerLoadState.phase = 'live';
        playerLoadState.isSlow = false;
        _pushPlayerDiagnostic('phase.live', 'Playback is rendering live media');
    }
    // Real-user measurements (js/ov-rum.js): when the first live picture showed, for a channel opened directly.
    if (window.__ovFirstFrameAt == null) {
        try { const nav = performance.getEntriesByType('navigation')[0]; if (nav && new URL(nav.name).pathname === location.pathname) { window.__ovFirstFrameAt = Math.round(performance.now()); window.__ovFirstFrameVia = playerType; } } catch { /* */ }
    }
}

/** Real-user measurements of a WebRTC viewer's steps (2026-11-28: on phones the first picture came 12.5 s after
 *  opening at p50, 8 s of it after the player started, and nothing said which step): when the signaling socket opened
 *  (ws), the server attached the viewer to the stream (ready), the media connection came up (ice) and the first track
 *  arrived (track), each from navigation, once, for a channel opened directly. js/ov-rum.js sends them as rtc_*. */
function _rtcMark(step) {
    const at = window.__ovRtcAt = window.__ovRtcAt || {};
    if (at[step] != null) return;
    try { const nav = performance.getEntriesByType('navigation')[0]; if (nav && new URL(nav.name).pathname === location.pathname) at[step] = Math.round(performance.now()); } catch { /* not measured */ }
}

/** The viewer socket the page's head opened for this stream as soon as the channel's data said it is live
 *  (server/seo/pages.js VIEWER_EARLY, 12-15): taken once, for the same address, while it is opening or open and fresh.
 *  Any other is closed: a different stream, a sign-in since, OpenRestream's signaling. */
function _takeEarlySocket(url) {
    const box = window.__ovEarly;
    const k = box && box.ws;
    if (!k) return null;
    delete box.ws;
    if (k.url === url && k.ws && k.ws.readyState <= WebSocket.OPEN && Date.now() - k.at < 20000) return k;
    try { k.ws.close(); } catch { /* gone */ }
    return null;
}

function _isVideoPlaybackLive(video) {
    return !!video && !video.paused && !video.ended && video.readyState >= 3 && (video.currentTime > 0 || video.readyState >= 4);
}

function _maybeHidePlayerPlaceholderForLiveVideo(video) {
    if (_isVideoPlaybackLive(video)) {
        _hidePlayerPlaceholder();
        return true;
    }
    return false;
}

// DVR state (live stream seeking via server-side VOD recording)
let dvrState = {
    active: false,       // DVR feature is available (live VOD exists)
    isLive: true,        // Currently showing real-time stream (vs rewound)
    vodId: null,         // Live VOD ID
    vodFile: null,       // the live VOD's file URL (HTTP src while seeking back)
    duration: 0,         // Current total duration (seconds) from server
    seekable: false,     // Seekable copy available
    pollTimer: null,     // Interval for polling live-info
    updateTimer: null,   // Interval for UI updates
    streamId: null,      // the stream whose DVR this is
    epoch: 0,            // increments on every init/destroy: a delayed response from an old stream/player is ignored
    playerGen: null,     // _playerGen of this DVR session
    streamStartTime: 0,  // verified server stream start timestamp (ms); never a browser-clock estimate
    clockChecked: false, // the server history answered (its started_at is verified, or absent)
    clockUnavailable: false, // history answered without a stream start: wall-clock moments cannot be resolved
    momentUnavailable: null, // why sharing/opening a wall-clock moment is unavailable
    savedSrcObject: null, // WebRTC MediaStream saved when switching to DVR
    savedLivePlayer: null, // HLS/FLV player saved when switching to DVR
    seeking: false,      // User is dragging the DVR progress bar
    hlsUrl: null,        // an MP4 recording's DVR playlist (Media /v/<id>/dvr.m3u8): seeking with no snapshot copy
    dvrHls: null,        // the hls.js instance playing it while rewound
    dvrNative: false,    // or the browser's own HLS (Safari) playing it
    dvrSrc: null,        // the source the rewound video is playing (the recording's playlist or file, or an earlier part's)
    framesUrl: null,     // hover-preview frames index URL (Media /v1/timelines/<objectId>, M24)
    frames: null,        // the loaded frames index (sheets/recent/template)
    ranges: null,        // D17 snapshot watchable ranges on the object (elapsed ms, M27)
    gaps: null,          // D17 snapshot gaps on the object (elapsed ms + reason, M27)
    framesReadAt: 0,     // last frames snapshot request (same URL refreshes on the DVR poll)
    framesPreloaded: new Set(), // frame URLs already preloaded near the pointer
    framesImages: new Map(),    // frame URL → 'loading' | 'ok' | 'failed' (the preview paints only 'ok')
    framesVod: null,            // the recording part the frames state above belongs to
    previewX: null,             // the pointer x the hover preview was last painted for
    framesRetry: null,        // { url, n, waiting } bounded-backoff tracker for the frames fetch (per active object)
    // A broadcaster who reconnects is recorded in parts, each its own VOD (the stream's history: GET /streams/:id/history).
    // The bar spans them all, in stream time: an earlier part plays from its own VOD.
    earlier: [],         // every part before the recording one: [{ vodId, at, end, src, hls, playable }] (at/end: stream
                         // seconds; end: null or playable: false → nothing to play it with, it stays on the bar)
    activeAt: null,      // where the recording part starts, in stream seconds (null: no history, the bar is that part)
    activeVod: null,     // the recording part's VOD id, as the same history gave it with activeAt
    hlsVod: null, fileVod: null,   // the VOD each of hlsUrl and vodFile was set for
    playingPart: null,   // the earlier part playing while rewound, or null for the recording part
    playingFrom: null,   // what the rewound video was given: { src, vodId, t } (the source, its VOD, the seek's own time)
    partEnds: {},        // a finished part's end, read from its own recording's length, by VOD id (the history may not carry it)
    recorded: null,      // seconds of the recording part its DVR playlist really has (null: not measured yet)
    serverNow: null,     // the stream's elapsed time as the server told it (history now_sec), and when it said so
    serverNowAt: 0,
    seekSeq: 0,          // the newest seek asked for: an older one still waiting for the playlist gives up
    linkSeek: null,      // the ?t=<ISO|relative> deep link to land on once the bar is ready
    linkSeekTarget: null, // the stream-second target frozen on the first authoritative clock (a relative moment cannot chase live)
    linkSeekDone: false,
    linkSeekUnavailable: false, // a wall-clock deep link could not be resolved (stream start unknown)
    linkSeekProbeAt: 0,  // when the playlist was last re-read while waiting for a shared moment the recording has not reached
    linkSeekClockProbeAt: 0, // when history was last re-read while waiting for the verified stream start
    linkSeekLiveProbeAt: 0, // when history was last re-read while waiting for a future shared moment to enter the stream
};

function loadExternalScriptOnce(src, ready) {
    if (!src) return Promise.reject(new Error('Missing script URL'));
    if (externalScriptPromises.has(src)) return externalScriptPromises.get(src);

    const key = encodeURIComponent(src);
    const request = new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[data-external-src="${key}"]`);
        if (existing) {
            if (existing.dataset.loaded === 'true') {
                resolve();
                return;
            }
            existing.addEventListener('load', () => resolve(), { once: true });
            existing.addEventListener('error', () => { existing.remove(); reject(new Error(`Failed to load ${src}`)); }, { once: true });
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
        // Forget the failed element with its promise: a retry cannot wait on an already-fired error.
        script.onerror = () => { script.remove(); reject(new Error(`Failed to load ${src}`)); };
        document.head.appendChild(script);
    });
    // A caller that needs an export may reject an empty download. A failed or empty load forgets its tag as well as
    // the promise: a dead tag left behind would take a retry's listeners and never answer it.
    const promise = (ready ? request.then(() => {
        if (!ready()) throw new Error(`Incomplete script load: ${src}`);
    }) : request).catch((err) => {
        document.querySelector(`script[data-external-src="${key}"]`)?.remove();
        externalScriptPromises.delete(src);
        throw err;
    });

    externalScriptPromises.set(src, promise);
    return promise;
}

function getJsmpegBufferProfile() {
    const connectionType = navigator.connection?.effectiveType || '';
    if (connectionType === 'slow-2g' || connectionType === '2g') {
        return { videoBufferSize: 256 * 1024, audioBufferSize: 64 * 1024 };
    }
    return { videoBufferSize: 512 * 1024, audioBufferSize: 128 * 1024 };
}

/* ── Reconnecting indicator (overlay on video) ────────────────── */
function _showReconnectingIndicator() {
    if (document.getElementById('reconnecting-indicator')) return;
    const container = document.getElementById('video-container');
    if (!container) return;
    const el = document.createElement('div');
    el.id = 'reconnecting-indicator';
    el.style.cssText = 'position:absolute;top:12px;right:12px;z-index:25;background:rgba(0,0,0,0.7);color:#fbbf24;padding:6px 14px;border-radius:8px;font-size:0.85rem;display:flex;align-items:center;gap:8px;pointer-events:none;';
    el.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> The streamer is reconnecting…';
    container.appendChild(el);
}

function _hideReconnectingIndicator() {
    document.getElementById('reconnecting-indicator')?.remove();
}

/* ── Camera paused (the server: video stopped, the sound goes on) ── */
function _showCameraPausedNote() {
    if (document.getElementById('camera-paused-note')) return;
    const container = document.getElementById('video-container');
    if (!container) return;
    const el = document.createElement('div');
    el.id = 'camera-paused-note';
    el.className = 'camera-paused-note';
    el.setAttribute('role', 'status');
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-video-slash';
    icon.setAttribute('aria-hidden', 'true');
    const words = document.createElement('span');
    words.textContent = 'Camera paused: the streamer stepped into another app. The sound goes on.';
    el.append(icon, words);
    container.appendChild(el);
}

/**
 * The camera or the screen share shows only black (12-12; VOD 6908): viewers are told what is black, and that it is not
 * their player. `screen` is what the server says the picture is; a note that is already up takes the new words.
 */
function _showCameraDarkNote(screen) {
    // 12-20 (the owner: "the black detection is bad and in the way"): a short pill at the foot of the picture; the whole
    // sentence is its title and what a screen reader hears. Only the picture: this viewer may have the sound off.
    const text = screen ? 'Screen share is black' : 'Camera is black';
    const full = screen
        ? 'The streamer\'s screen share shows only black right now. Your player is fine.'
        : 'The streamer\'s camera shows only black right now. Your player is fine.';
    const shown = document.getElementById('camera-dark-note');
    if (shown) { shown.querySelector('span').textContent = text; shown.title = full; shown.setAttribute('aria-label', full); return; }
    const container = document.getElementById('video-container');
    if (!container) return;
    const el = document.createElement('div');
    el.id = 'camera-dark-note';
    el.className = 'camera-paused-note camera-dark-note';
    el.setAttribute('role', 'status');
    el.title = full; el.setAttribute('aria-label', full);
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-eye-slash';
    icon.setAttribute('aria-hidden', 'true');
    const words = document.createElement('span');
    words.textContent = text;
    el.append(icon, words);
    container.appendChild(el);
}

function _hideCameraDarkNote() {
    document.getElementById('camera-dark-note')?.remove();
}

function _hideCameraPausedNote() {
    document.getElementById('camera-paused-note')?.remove();
}

/* ── The source, not this viewer (12-16): most freeze reports were the source (camera paused/black,
   producer dead, ingest stalled). The health monitor waits for the source instead of restarting
   transports (stream 3363 burned 27 s on the ladder); the server's own messages set these flags. */
function _setSourceFlag(flag, on) {
    if (!player) return;
    player[flag] = !!on;
    _holdViewerForSource();
}

/** Why the picture stands still because of the source ('' when the source is fine). */
function _sourceHoldReason() {
    if (!player) return '';
    if (player._sourceGone) return 'source-gone';
    if (player._sourcePaused) return 'source-paused';
    if (player._sourceBlack) return 'source-black';
    return '';
}

/** Tell the health monitor to wait for the source, or to stop waiting. */
function _holdViewerForSource() {
    if (!player?._viewerHealth) return;
    const why = _sourceHoldReason();
    try { why ? player._viewerHealth.hold(true, why) : player._viewerHealth.hold(false); } catch { /* the monitor is optional */ }
}

/* Transport restarts this viewer needed lately (12-16, stream 3393: four in a minute, none brought a picture). The
   health monitor gives a session that has needed them more asks and more time before the next one; they are kept here
   so a rebuilt session (a new player object) still knows about them. */
const _viewerRestartLog = { streamId: null, at: [] };
function _recentViewerRestarts(streamId) {
    if (_viewerRestartLog.streamId !== streamId) { _viewerRestartLog.streamId = streamId; _viewerRestartLog.at = []; }
    const now = Date.now();
    _viewerRestartLog.at = _viewerRestartLog.at.filter(at => now - at < 120000);
    return _viewerRestartLog.at.length;
}
function _noteViewerRestart(streamId) {
    _recentViewerRestarts(streamId);
    _viewerRestartLog.at.push(Date.now());
}

/**
 * The viewer-health monitor for a transport (12-17): one per viewer session. Later transports join the
 * monitor already watching, so a catch-up cannot forget its cooldown by restarting (a fresh monitor
 * restarted a far-behind viewer again and again). `make()` returns this transport's monitor options;
 * null when this transport is not the one to watch (or already is).
 */
function _monitorForTransport(transport, make) {
    if (!window.OVViewerHealth || !player || player._sfuRecvTransport !== transport) return null;
    if (player._viewerHealthFor === transport) return null;
    player._viewerHealthFor = transport;
    const options = make();
    const current = player._viewerHealth;
    if (current && !current.stopped && typeof current.retarget === 'function') { current.retarget(options); return current; }
    const health = window.OVViewerHealth.createMonitor(options);
    player._viewerHealth = health;
    health.start();
    return health;
}

/** A WebSocket that is closed when it is still connecting after 10 s, so its own close handler retries (ov-wake.js,
 *  12-10: a phone that changed networks behind another app left sockets connecting for minutes). */
function _guardSocket(ws) {
    return window.OVWake ? window.OVWake.guardSocket(ws) : ws;
}

function sendPlayerSignal(msg) {
    if (!player?.ws || player.ws.readyState !== WebSocket.OPEN) return false;
    if (player.ws.bufferedAmount > PLAYER_SIGNALING_MAX_BUFFERED_AMOUNT) return false;
    player.ws.send(JSON.stringify(msg));
    // When this socket last asked to watch (12-10): a second ask right behind the first makes the server build a second
    // transport and drop the first one mid-setup ("Transport not found", ~3 s lost on a return to the page).
    if (msg && msg.type === 'watch') player._watchSentAt = { ws: player.ws, at: Date.now() };
    return true;
}
/** This socket asked to watch less than `ms` ago (12-10). */
function _watchedJustNow(ms = 3000) {
    const w = player && player._watchSentAt;
    return !!(w && w.ws === player.ws && Date.now() - w.at < ms);
}

function isValidIceServerUrl(url) {
    return /^(stun|turn|turns):[^/][^\s]*$/i.test(String(url || '').trim());
}

function sanitizeIceServers(iceServers) {
    if (!Array.isArray(iceServers)) return [];
    const sanitized = [];
    for (const server of iceServers) {
        if (!server || typeof server !== 'object') continue;
        const urls = server.urls;
        const candidates = Array.isArray(urls) ? urls : [urls];
        const validUrls = candidates
            .filter((url) => isValidIceServerUrl(url))
            .map((url) => String(url).trim());
        if (!validUrls.length) continue;
        const safeServer = { urls: validUrls.length === 1 ? validUrls[0] : validUrls };
        if (server.username) safeServer.username = server.username;
        if (server.credential) safeServer.credential = server.credential;
        sanitized.push(safeServer);
    }
    return sanitized;
}

function createRecvTransportWithIceFallback(device, params, iceServers) {
    try {
        return device.createRecvTransport({ ...params, iceServers });
    } catch (error) {
        // WebKit rejects the valid ?transport=tcp TURN form while Chromium accepts it.
        // Keep the base TURN endpoint and credentials, then retry the same transport.
        if (error?.name !== 'SyntaxError') throw error;
        // The list this browser accepts: the plain TURN URL loses its transport query, the TLS URL keeps
        // its own, and a URL the browser refuses is left out.
        const list = (keepTlsQuery) => {
            const out = [];
            const seen = new Set();
            for (const server of iceServers) {
                const urls = [];
                for (const raw of [].concat(server.urls || [])) {
                    const url = String(raw || '').trim();
                    const next = /^turns:/i.test(url) && keepTlsQuery ? url : url.replace(/\?.*$/, '');
                    if (!next || seen.has(next)) continue;
                    seen.add(next);
                    urls.push(next);
                }
                if (urls.length) out.push({ ...server, urls: urls.length === 1 ? urls[0] : urls });
            }
            return out;
        };
        // One unusable URL makes the browser refuse the whole list, so each URL is offered on its own.
        const accepted = () => {
            const out = [];
            for (const server of iceServers) {
                const urls = [].concat(server.urls || []).filter((url) => {
                    try { new RTCPeerConnection({ iceServers: [{ urls: url, username: server.username, credential: server.credential }], iceTransportPolicy: 'relay' }).close(); return true; }
                    catch { return false; }
                });
                if (urls.length) out.push({ ...server, urls: urls.length === 1 ? urls[0] : urls });
            }
            return out;
        };
        for (const build of [() => list(true), () => list(false), () => accepted()]) {
            const compatible = build();
            if (!compatible.length || JSON.stringify(compatible) === JSON.stringify(iceServers)) continue;
            try {
                console.warn('[Player] Browser rejected the ICE list; retrying with the endpoints it accepts');
                return device.createRecvTransport({ ...params, iceServers: compatible });
            } catch (err) {
                if (err?.name !== 'SyntaxError') throw err;
            }
        }
        // Every retry failed: the first error names the list the operator configured, so it is the one to raise.
        throw error;
    }
}

function isMediaRecorderSupported() {
    return typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function';
}

function getLiveStreamElapsedSeconds() {
    if (dvrState.streamStartTime && Number.isFinite(dvrState.streamStartTime) && dvrState.streamStartTime > 0) {
        return Math.max(0, (Date.now() - dvrState.streamStartTime) / 1000);
    }

    const startedAt = streamRef?.started_at || streamRef?.created_at;
    if (startedAt) {
        const normalized = typeof startedAt === 'string' && !startedAt.includes('T')
            ? `${startedAt.replace(' ', 'T')}Z`
            : startedAt;
        const ts = new Date(normalized).getTime();
        if (Number.isFinite(ts) && ts > 0) {
            return Math.max(0, (Date.now() - ts) / 1000);
        }
    }

    return Math.max(0, CLIP_BUFFER_SECONDS);
}

function buildClipRecorderCandidates(stream) {
    const hasVideo = !!stream?.getVideoTracks?.().length;
    const hasAudio = !!stream?.getAudioTracks?.().length;
    const candidates = [];

    if (!hasVideo) return candidates;

    const pushCandidate = (mimeType, options = {}) => {
        candidates.push({ mimeType, options });
    };

    const canUse = (mimeType) => !mimeType || !isMediaRecorderSupported() || MediaRecorder.isTypeSupported(mimeType);

    if (hasAudio) {
        [
            'video/webm;codecs=vp9,opus',
            'video/webm;codecs=vp8,opus',
            'video/webm;codecs=vp8',
            'video/webm',
        ].forEach((mimeType) => {
            if (canUse(mimeType)) {
                pushCandidate(mimeType, { videoBitsPerSecond: 2500000, audioBitsPerSecond: 128000 });
            }
        });
    }

    [
        'video/webm;codecs=vp9',
        'video/webm;codecs=vp8',
        'video/webm',
        '',
    ].forEach((mimeType) => {
        if (canUse(mimeType)) {
            pushCandidate(mimeType, { videoBitsPerSecond: 2200000 });
        }
    });

    return candidates;
}

function createClipRecorder(stream) {
    if (typeof MediaRecorder === 'undefined') {
        throw new Error('MediaRecorder is not available in this browser');
    }

    const candidates = buildClipRecorderCandidates(stream);
    if (!candidates.length) {
        throw new Error('No supported recording codecs for this media stream');
    }

    let lastError = null;
    for (const candidate of candidates) {
        try {
            const opts = { ...candidate.options };
            if (candidate.mimeType) opts.mimeType = candidate.mimeType;
            const recorder = new MediaRecorder(stream, opts);
            return { recorder, mimeType: candidate.mimeType || recorder.mimeType || 'video/webm', sourceStream: stream };
        } catch (err) {
            lastError = err;
        }
    }

    const videoTracks = stream?.getVideoTracks?.() || [];
    const audioTracks = stream?.getAudioTracks?.() || [];
    if (videoTracks.length && audioTracks.length && typeof MediaStream !== 'undefined') {
        try {
            const videoOnlyStream = new MediaStream(videoTracks);
            const videoOnlyCandidates = buildClipRecorderCandidates(videoOnlyStream);
            for (const candidate of videoOnlyCandidates) {
                try {
                    const opts = { ...candidate.options };
                    if (candidate.mimeType) opts.mimeType = candidate.mimeType;
                    const recorder = new MediaRecorder(videoOnlyStream, opts);
                    console.warn('[Clip] Falling back to video-only recording for compatibility');
                    return { recorder, mimeType: candidate.mimeType || recorder.mimeType || 'video/webm', sourceStream: videoOnlyStream };
                } catch (err) {
                    lastError = err;
                }
            }
        } catch (err) {
            lastError = err;
        }
    }

    throw lastError || new Error('Unable to initialize MediaRecorder');
}

// Client-side clip recording is only needed when the SERVER can't cut clips itself.
// When streamRef.server_clip is true, the browser skips the continuous MediaRecorder
// rolling buffer (and the JSMPEG/HLS canvas capture) entirely — a big CPU/battery win.
function _clientClipRecordingEnabled() { return !(streamRef && streamRef.server_clip); }
function startClipRecordingIfNeeded(stream, streamId) {
    if (!stream) return;
    if (!_clientClipRecordingEnabled()) return;
    if (clipRecorder && clipSourceStream === stream && clipStreamId === streamId) return;
    clipSourceStream = stream;
    startClipRecording(stream, streamId);
}

/**
 * Initialize the appropriate player based on stream protocol.
 * @param {Object} stream - Stream object with protocol, endpoint info
 */
// Dress the loading screen with the stream's own thumbnail (blurred) and a colour sampled
// from it, so the "connecting" state feels like a sleek preview of that streamer rather than
// a generic spinner.
function _applyLoaderThumb(stream) {
    const placeholder = document.querySelector('.video-placeholder');
    if (!placeholder) return;
    const thumb = stream && stream.thumbnail_url;
    // Reset any previous stream's theming.
    placeholder.classList.remove('has-thumb');
    ['--loader-thumb', '--loader-a', '--loader-b', '--loader-c', '--accent-light'].forEach(v => placeholder.style.removeProperty(v));
    delete placeholder.dataset.thumb;
    if (!thumb) {
        // Shared's reused loader has no clear-poster update. On the next render,
        // mount it without a poster rather than retaining the last stream's.
        placeholder._ovLoader?.destroy();
        return;
    }
    placeholder.style.setProperty('--loader-thumb', `url("${thumb}")`);
    placeholder.classList.add('has-thumb');
    placeholder.dataset.thumb = thumb;   // the shared loader's picture (loading.js), now or when it mounts
    if (placeholder._ovLoader && placeholder.contains(placeholder._ovLoader.element)) placeholder._ovLoader.update({ poster: thumb });
    try {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
            if (placeholder.dataset.thumb !== thumb) return;
            // The thumbnail is the stream's shape: the box takes it until the picture arrives.
            if (window.OVPlayerShape && img.naturalWidth && img.naturalHeight) {
                window.OVPlayerShape.hint(document.getElementById('video-container'), img.naturalWidth / img.naturalHeight);
            }
            try {
                // Cluster the thumbnail's colours by hue and pull the TWO strongest, most
                // saturated clusters → a real two-tone palette to theme the loader with.
                const S = 28;
                const cv = document.createElement('canvas'); cv.width = S; cv.height = S;
                const ctx = cv.getContext('2d'); ctx.drawImage(img, 0, 0, S, S);
                const d = ctx.getImageData(0, 0, S, S).data;
                const bins = Array.from({ length: 12 }, () => ({ r: 0, g: 0, b: 0, w: 0 }));
                for (let i = 0; i < d.length; i += 4) {
                    if (d[i + 3] < 100) continue;
                    const r = d[i], g = d[i + 1], b = d[i + 2];
                    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), dlt = mx - mn;
                    if (mx < 30 || (mx > 236 && dlt < 22)) continue; // skip black / white-grey
                    let h = 0;
                    if (dlt > 0) {
                        if (mx === r) h = ((g - b) / dlt) % 6; else if (mx === g) h = (b - r) / dlt + 2; else h = (r - g) / dlt + 4;
                        h *= 60; if (h < 0) h += 360;
                    }
                    const sat = mx === 0 ? 0 : dlt / mx;
                    const w = sat * (dlt + 12);
                    const bin = Math.floor(h / 30) % 12;
                    bins[bin].r += r * w; bins[bin].g += g * w; bins[bin].b += b * w; bins[bin].w += w;
                }
                const cols = bins.filter(x => x.w > 0).map(x => ({ r: x.r / x.w, g: x.g / x.w, b: x.b / x.w, w: x.w })).sort((a, b) => b.w - a.w);
                if (cols.length && document.querySelector('.video-placeholder') === placeholder) {
                    const boost = c => Math.min(255, Math.round(c * 1.12 + 16));
                    const rgb = c => `rgb(${boost(c.r)}, ${boost(c.g)}, ${boost(c.b)})`;
                    const a = cols[0];
                    const c = cols[1] || cols[0];
                    const mid = { r: (a.r + c.r) / 2, g: (a.g + c.g) / 2, b: (a.b + c.b) / 2 };
                    placeholder.style.setProperty('--loader-a', rgb(a));
                    placeholder.style.setProperty('--accent-light', rgb(a));   // the shared loader's ring and line take the stream's colour
                    placeholder.style.setProperty('--loader-b', rgb(mid));
                    placeholder.style.setProperty('--loader-c', rgb(c));
                }
            } catch { /* tainted canvas (cross-origin) — blurred thumb still applies */ }
        };
        img.src = thumb;
    } catch { /* */ }
}

// Views (Task 14, 12-16): the live player comes from openvibe-shared's OpenVibeViews (4.457.0). The shared
// navbar loads ov-views.js by itself for any page with a [data-ov-view] element, so the player's own element
// carries the stream's data-ov-view ref; the hook waits for window.OpenVibeViews to arrive (and does nothing
// before the pin has it). One <video> plays many streams in a page lifetime: a small facade records the listeners
// player() adds and removes them on stop, so a new stream never counts against the stream before it. Live streams
// never send of_seconds (live: true).
let _ovViewsPlayer = null;
let _ovViewsRetry = 0;
let _ovViewsPending = null;
function _ovViewsStop() {
    if (_ovViewsRetry) { clearTimeout(_ovViewsRetry); _ovViewsRetry = 0; }
    _ovViewsPending = null;
    if (_ovViewsPlayer) {
        try { _ovViewsPlayer.stop(); } catch (e) { /* */ }
        _ovViewsPlayer = null;
    }
}
function _ovViewsLivePlayer(stream) {
    _ovViewsStop();
    try {
        const video = document.getElementById('video-element');
        if (!video || !stream || stream.id == null) return;
        if (typeof ovViewsOptedOut === 'function' && ovViewsOptedOut()) { video.removeAttribute('data-ov-view'); return; }
        const streamId = String(stream.id);
        video.setAttribute('data-ov-view', `live:stream:${streamId}`);
        let tries = 0;
        const attach = () => {
            _ovViewsRetry = 0;
            if (!_ovViewsPending || _ovViewsPending.streamId !== streamId) return;
            const api = window.OpenVibeViews;
            if (!api || typeof api.player !== 'function') {
                if (tries++ < 80) _ovViewsRetry = setTimeout(attach, 150);
                return;
            }
            const added = [];
            const facade = new Proxy(video, {
                get(target, prop) {
                    if (prop === 'addEventListener') return (type, fn, opts) => { added.push([type, fn, opts]); target.addEventListener(type, fn, opts); };
                    const v = target[prop];
                    return typeof v === 'function' ? v.bind(target) : v;
                },
            });
            const handle = api.player(facade, { service: 'live', kind: 'stream', id: streamId, live: true });
            if (!handle) return;
            const stop = handle.stop;
            _ovViewsPlayer = {
                stop() {
                    try { stop(); } catch (e) { /* */ }
                    for (const [type, fn, opts] of added) { try { video.removeEventListener(type, fn, opts); } catch (e) { /* */ } }
                },
            };
        };
        _ovViewsPending = { streamId };
        attach();
    } catch (e) { /* counting is optional */ }
}

function initPlayer(stream) {
    // Clips this browser asked for before a reload are still being cut: reattach to them.
    if (window.OVClipJobs && !initPlayer._clipsResumed) { initPlayer._clipsResumed = true; window.OVClipJobs.resume(_clipCutHandlers, { trim: _clipTrimHandlers }); }
    destroyPlayer();
    const proto = stream?.protocol;
    if (proto !== 'jsmpeg' && proto !== 'webrtc' && proto !== 'rtmp') {
        // A missing or unknown format is not a JSMPEG offer. Keep the previous
        // session torn down and don't start any new transports or viewer helpers.
        _applyLoaderThumb(null);
        _setPlayerStatus({
            protocol: 'default',
            phase: 'error',
            title: 'Unsupported playback format',
            detail: 'This stream did not provide a playback format this player can use.',
            severity: 'error',
        });
        return false;
    }
    _ovViewsLivePlayer(stream);
    // Camera overlay is a separate viewer session against another slot's live stream;
    // attach it alongside whichever protocol the main stream uses, and let it fail
    // quietly — a camera that is offline must never stop the screen share playing.
    try { window.streamPip?.attach(stream); } catch (e) { console.warn('[PiP] attach failed:', e.message); }
    setViewerPausedIntent(false); // fresh stream — always start playing
    streamRef = stream; // Store for clip recording across all protocols
    // What the phone's media controls show for this stream (lock screen, notification; ov-playback-life.js, 12-10).
    try {
        if (window.OVPlaybackLife) {
            const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch { return ''; } };
            window.OVPlaybackLife.setMeta({
                title: String(stream.title || 'Live').slice(0, 120),
                artist: String(stream.display_name || stream.username || '').slice(0, 80),
                artwork: [stream.avatar_url, stream.thumbnail_url].map(abs).filter(Boolean).map((src) => ({ src })),
            });
        }
    } catch { /* the controls are a courtesy: never stop playback */ }
    // Content labels (L1): each viewer's own choice covers or hides the player (Shared ov-labels.js), and the chips
    // under the title say what it carries.
    try {
        ovMarkLabels(document.getElementById('video-container'), stream, { opened: true });
        const chips = document.getElementById('stream-labels');
        if (chips) chips.innerHTML = ovLabelChips(stream);
    } catch { /* labels are a courtesy: never stop playback */ }
    _resetPlayerRevealState();
    _applyLoaderThumb(stream);
    const endpoint = stream.endpoint || {};
    // Real-user measurements (js/ov-rum.js): when the player started, for a channel opened directly, so the time to the
    // first picture splits into the page and its data before this and the media after it (2026-11-19: p75 8-10 s, and
    // nothing said where).
    if (window.__ovPlayerStartAt == null) {
        try { const nav = performance.getEntriesByType('navigation')[0]; if (nav && new URL(nav.name).pathname === location.pathname) window.__ovPlayerStartAt = Math.round(performance.now()); } catch { /* not measured */ }
    }

    _resetPlayerLoadState(proto, stream);
    _setPlayerStatus({
        protocol: proto,
        phase: 'signal',
        title: 'Getting the stream ready',
        detail: 'Preparing the live player and checking which playback path to use.',
    });

    switch (proto) {
        case 'jsmpeg':
            initJSMPEG(endpoint, stream);
            break;
        case 'webrtc':
            window.OVLiveStreamOffers?.start(stream) || initWebRTC(stream);
            break;
        case 'rtmp':
            initHLS(endpoint, stream);
            break;
    }

    setupVideoControls();

    // The timeline decides whether the selected stream actually offers DVR.
    initDVR(stream);
    syncLiveCaptions(stream);
    return true;
}

/* ── JSMPEG (FFmpeg → HTTP → WebSocket → Canvas) ─────────────── */
function initJSMPEG(endpoint, stream) {
    const canvas = document.getElementById('video-canvas');
    const placeholder = document.querySelector('.video-placeholder');

    // Build WS URL
    const host = window.location.hostname;
    const port = endpoint.videoPort || endpoint.video_port || endpoint.wsPort || 9710;
    const wsProtocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    // The server names the relay's own host (a CDN in front of the site does not pass its ports). A named unlisted slot's
    // picture opens with its name (jsmpeg-relay.js asks stream-gate.js), as its other reads by number do; one no name
    // opens, with the view ticket its streamer or staff were given (the relay's host gets no ov_token cookie).
    const ask = [stream && stream.unlisted && stream.managed_stream_slug && `slot=${encodeURIComponent(stream.managed_stream_slug)}`,
        endpoint.viewTicket && `ticket=${encodeURIComponent(endpoint.viewTicket)}`].filter(Boolean).join('&');
    const wsUrl = `${endpoint.wsUrl || `${wsProtocol}://${host}:${port}`}${ask ? `/?${ask}` : ''}`;
    const bufferProfile = getJsmpegBufferProfile();

    _setPlayerStatus({
        protocol: 'jsmpeg',
        phase: 'engine',
        title: 'Starting instant playback',
        detail: 'Preparing the JSMPEG decoder and websocket video relay.',
        hint: 'If this hangs, the relay script may be blocked or the websocket endpoint may still be starting.',
    });

    // Check if JSMpeg lib is loaded (local copy preferred, CDN fallback)
    if (typeof JSMpeg === 'undefined') {
        loadExternalScriptOnce('/js/jsmpeg.min.js').then(() => {
            _pushPlayerDiagnostic('jsmpeg.script', 'Loaded local JSMPEG bundle');
            startJSMPEG(wsUrl, canvas, placeholder, bufferProfile);
        }).catch(() => {
            // Local copy failed — try CDN fallback
            console.warn('[Player] Local jsmpeg.min.js failed, trying CDN');
            _pushPlayerDiagnostic('jsmpeg.script.fallback', 'Local JSMPEG bundle failed, trying CDN fallback');
            loadExternalScriptOnce('https://jsmpeg.com/jsmpeg.min.js').then(() => {
                _pushPlayerDiagnostic('jsmpeg.script', 'Loaded CDN JSMPEG bundle');
                startJSMPEG(wsUrl, canvas, placeholder, bufferProfile);
            }).catch(() => {
                console.error('Failed to load JSMpeg library');
                showStreamError('JSMPEG player not available. The decoder script could not be loaded.');
            });
        });
    } else {
        _pushPlayerDiagnostic('jsmpeg.script', 'Using preloaded JSMPEG bundle');
        startJSMPEG(wsUrl, canvas, placeholder, bufferProfile);
    }

    playerType = 'jsmpeg';
}

function startJSMPEG(wsUrl, canvas, placeholder, bufferProfile = getJsmpegBufferProfile()) {
    try {
        canvas.style.display = 'block';
        if (placeholder) placeholder.style.display = '';
        _setPlayerStatus({
            protocol: 'jsmpeg',
            phase: 'transport',
            title: 'Opening the live feed',
            detail: 'Connecting to the server-side MPEG-TS websocket relay for instant playback.',
            hint: 'If this stalls, the relay service may be offline or blocked by a proxy/firewall.',
        });

        if (_jsmpegClipSetupTimer) {
            clearTimeout(_jsmpegClipSetupTimer);
            _jsmpegClipSetupTimer = null;
        }

        player = new JSMpeg.Player(wsUrl, {
            canvas: canvas,
            autoplay: true,
            audio: true,
            // Behind another app OVPlaybackLife decides (12-10): with sound it keeps decoding, without it rests.
            pauseWhenHidden: false,
            videoBufferSize: bufferProfile.videoBufferSize,
            audioBufferSize: bufferProfile.audioBufferSize,
            preserveDrawingBuffer: true,
            onSourceEstablished: () => {
                console.log('[JSMPEG] Source established — applying saved volume and checking audio context');
                _setPlayerStatus({
                    protocol: 'jsmpeg',
                    phase: 'live',
                    title: 'You’re live',
                    detail: 'The decoder is receiving frames from the server relay.',
                    slowAfterMs: 0,
                });
                _hidePlayerPlaceholder('canvas');
                const audioPrefs = getSavedPlayerAudioState();
                _jsmpegSetVolume(player, audioPrefs.muted ? 0 : audioPrefs.volume);
                // Check if AudioContext is suspended (autoplay policy)
                const audioCtx = player?.audioOut?.context || player?.audioOut?.destination?.context;
                if (audioCtx && audioCtx.state === 'suspended' && !audioPrefs.muted) {
                    console.warn('[JSMPEG] AudioContext suspended — sound comes on with the first touch');
                    showUnmuteOverlay(null);
                }

                // Delay clip recording start so JSMpeg has time to decode & render
                // frames. Using an offscreen 2D canvas avoids WebGL captureStream issues.
                _jsmpegClipSetupTimer = setTimeout(() => {
                    _jsmpegClipSetupTimer = null;
                    // Server cuts clips from its own recording → skip the CPU-heavy 30fps
                    // canvas capture + rolling MediaRecorder on the viewer's machine.
                    if (!_clientClipRecordingEnabled()) return;
                    try {
                        const offCanvas = document.createElement('canvas');
                        offCanvas.width = canvas.width || 640;
                        offCanvas.height = canvas.height || 480;
                        const offCtx = offCanvas.getContext('2d');
                        if (!offCtx) throw new Error('Unable to create canvas context');
                        const clipStream = offCanvas.captureStream(30);

                        // Draw JSMpeg's canvas onto our offscreen 2D canvas at ~30fps
                        const _jsmpegDrawInterval = setInterval(() => {
                            if (canvas.width && canvas.height) {
                                if (offCanvas.width !== canvas.width) offCanvas.width = canvas.width;
                                if (offCanvas.height !== canvas.height) offCanvas.height = canvas.height;
                            }
                            offCtx.drawImage(canvas, 0, 0, offCanvas.width, offCanvas.height);
                        }, 33);
                        window._jsmpegDrawInterval = _jsmpegDrawInterval;

                        // Try to capture JSMpeg's Web Audio output for clip audio
                        try {
                            const audioCtx = player.audioOut?.context || player.audioOut?.destination?.context;
                            const gainNode = player.audioOut?.gain || player.audioOut;
                            if (audioCtx && gainNode && gainNode.connect) {
                                const audioDest = audioCtx.createMediaStreamDestination();
                                gainNode.connect(audioDest);
                                for (const track of audioDest.stream.getAudioTracks()) {
                                    clipStream.addTrack(track);
                                }
                                console.log('[JSMPEG] Audio capture attached to clip recorder');
                            }
                        } catch (audioErr) {
                            console.warn('[JSMPEG] Audio capture not available:', audioErr.message);
                        }
                        startClipRecordingIfNeeded(clipStream, streamRef?.id);
                    } catch (err) {
                        console.warn('[JSMPEG] Clip recording setup failed:', err.message);
                    }
                }, 2500); // Wait 2.5s for frames to be decoded & rendered
            },
            onSourceCompleted: () => {
                console.log('[JSMPEG] Source completed (stream ended?)');
                showStreamEnded();
            },
        });
        _attachJsmpegLife(player);
    } catch (e) {
        console.error('JSMPEG init failed:', e);
        canvas.style.display = 'none';
        showStreamError('Failed to connect to the JSMPEG live relay.');
    }
}

/** JSMpeg's volume (0..1). It keeps it in audioOut.volume and applies it to the gain on every audio chunk; the player
 *  used to write audioOut.gain.value, a property nothing reads, so a JSMpeg viewer's volume and mute never applied
 *  (found 12-10). */
function _jsmpegSetVolume(jp, v) {
    if (!jp) return;
    const vol = Math.max(0, Math.min(1, Number(v) || 0));
    try { jp.volume = vol; } catch { if (jp.audioOut) jp.audioOut.volume = vol; }
}
/** Sound is coming out: an audio output that runs, at a volume above zero. */
function _jsmpegAudible(jp) {
    const out = jp && jp.audioOut;
    if (!out || !out.context || out.context.state !== 'running') return false;
    return Number(out.volume) > 0;
}
/**
 * JSMpeg behind another app (12-10): it decodes from requestAnimationFrame, which a hidden page never
 * runs, so sound died on app-switch. Audible: a timer drives the same update while hidden (each tick
 * cancels its animation request). Silent: it rests and returns at the live edge.
 */
function _attachJsmpegLife(jp) {
    if (!window.OVPlaybackLife || !jp) return;
    const stopDriver = () => { if (jp._ovHiddenTimer) { clearInterval(jp._ovHiddenTimer); jp._ovHiddenTimer = 0; } };
    const adapter = {
        kind: 'jsmpeg',
        media: null,
        audible: () => _jsmpegAudible(jp),
        paused: () => !!jp.paused,
        onHide: () => {
            if (player !== jp || jp.paused) return;
            if (!_jsmpegAudible(jp)) { jp._ovRested = true; jp.pause(); return; }
            if (jp._ovHiddenTimer) return;
            if (jp.animationId) { cancelAnimationFrame(jp.animationId); jp.animationId = 0; }
            jp._ovHiddenTimer = setInterval(() => {
                if (player !== jp) { stopDriver(); return; }
                try { jp.update(); } catch (e) { /* one bad chunk; the next tick goes on */ }
                if (jp.animationId) { cancelAnimationFrame(jp.animationId); jp.animationId = 0; }
            }, 1000 / 30);
        },
        onShow: () => {
            if (player !== jp) return;
            const wasDriven = !!jp._ovHiddenTimer;
            stopDriver();
            if (wasDriven) { jp.animationId = 0; jp.play(); }
            else if (jp._ovRested && !viewerWantsPaused()) { jp._ovRested = false; jp.play(); }
            // The relay socket (12-10, the rig: back from a frozen page JSMpeg waited out its own 5 s reconnect). A
            // closed one is opened again now; an open one that brought no new frame within 1.5 s is replaced.
            const src = jp.source;
            if (!src || typeof src.start !== 'function') return;
            const fresh = () => { clearTimeout(src.reconnectTimeoutId); try { if (src.socket) { src.socket.onclose = null; src.socket.onerror = null; src.socket.close(); } } catch { /* */ } try { src.start(); } catch { /* */ } };
            if (src.socket && src.socket.readyState > 1) { console.log('[JSMPEG] Relay closed while away — reconnecting now'); fresh(); return; }
            const t0 = jp.video ? jp.video.currentTime : 0;
            setTimeout(() => {
                if (player !== jp || jp.paused || document.visibilityState !== 'visible') return;
                if (jp.video && jp.video.currentTime > t0) return;
                console.warn('[JSMPEG] No new frame since the return — a new relay connection');
                fresh();
            }, 1500);
        },
        onNetwork: () => { /* JSMpeg's websocket source reconnects by itself every 5 s */ },
        play: () => { setViewerPausedIntent(false); if (player === jp) { stopDriver(); jp.animationId = 0; jp.play(); } },
        pause: () => { setViewerPausedIntent(true); if (player === jp) { stopDriver(); jp.pause(); } },
    };
    jp._ovLife = adapter;
    window.OVPlaybackLife.attach(adapter);
}

/* ── WebRTC (Browser Broadcast via Signaling Relay) ───────────── */
async function initWebRTC(stream, options = {}) {
    const video = document.getElementById('video-element');
    const placeholder = document.querySelector('.video-placeholder');
    streamRef = stream; // set module-level ref for clip recording

    try {
        video.playsInline = true;
        video.preload = 'auto';
        // Keep placeholder visible ("Connecting to stream...") until video actually plays
        // The video element stays hidden until ontrack + playing event
        if (dvrState.isLive) video.style.display = 'none';
        playerType = 'webrtc';
        // The WebRTC client loads while the viewer session is negotiated (2026-11-19: it was fetched only after the
        // server's answer, one step after another before the first frame).
        loadMediasoupClient().catch(() => { /* the session's own step retries it */ });

        // Status phase tracking — shown in the rich placeholder so the viewer can see what is happening.
        let _sessionEnded = false;   // the server said stream-ended: nothing still under way covers the ended card
        const _updateStatus = (text, options = {}) => {
            if (!dvrState.isLive) return; // a background live reconnect must not cover the DVR
            if (_sessionEnded) return;
            _setPlayerStatus({
                protocol: 'webrtc',
                phase: options.phase || 'signal',
                title: text,
                detail: options.detail || '',
                hint: options.hint || '',
                severity: options.severity || 'info',
                showDiagnostics: options.showDiagnostics || false,
                slowAfterMs: options.slowAfterMs,
            });
        };
        _updateStatus('Joining the stream', {
            phase: 'signal',
            detail: 'Connecting to the stream service and preparing a low-latency viewer session.',
            hint: 'If this hangs, the websocket path or stream service may be unavailable.',
        });

        // The media library loads while the socket connects (12-15): it was imported only after the server's
        // sfu-viewer-ready, a download and a compile on the way to a phone's first frame.
        loadMediasoupClient().catch(() => {});
        // Connect to the broadcast signaling relay as a viewer
        const host = window.location.hostname;
        const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const portSuffix = window.location.port ? `:${window.location.port}` : '';
        const token = localStorage.getItem('token') || '';
        // A stream OpenRestream holds (a robot's camera, a WHIP encoder on an OpenRestream slot) is watched on its own
        // viewer signaling: the same sfu-viewer-* messages, and Live's token never travels there.
        const openreSignal = stream.endpoint && /^wss:\/\/[a-z0-9.-]+(:\d+)?\/w\/ses_[0-9A-Z]{26}$/.test(String(stream.endpoint.signalingUrl || ''))
            ? stream.endpoint.signalingUrl : null;
        const offeredUrl = typeof options.signalingUrl === 'string' ? options.signalingUrl : null;
        // A named unlisted slot's stream joins by its name (broadcast-server.js asks stream-gate.js), as its other reads
        // by number do. The page's early socket (seo/pages.js VIEWER_EARLY) starts from a bare /@name read, which never
        // carries such a stream, so its address stays this one.
        const slotAsk = stream.unlisted && stream.managed_stream_slug ? `&slot=${encodeURIComponent(stream.managed_stream_slug)}` : '';
        const wsUrl = offeredUrl || openreSignal || `${protocol}://${host}${portSuffix}/ws/broadcast?streamId=${streamRef.id}&role=viewer${slotAsk}&token=${token}`;

        const handed = offeredUrl && options.socket?.ws && options.socket.url === wsUrl ? options.socket : null;
        const early = handed || _takeEarlySocket(wsUrl);
        const ws = _guardSocket(early ? early.ws : new WebSocket(wsUrl));
        player = { ws, video, myPeerId: null, watchSent: false, _wsUrl: wsUrl, _offeredUrl: offeredUrl, _serverIceServers: null, _viewerRestarts: 0 };
        const _myGen = _playerGen; // this session's generation; stale once destroyPlayer bumps it
        let _broadcasterDisconnectTimer = null;
        let _viewerReconnectTimer = null;
        let _viewerReconnectDelay = 3000; // exponential backoff: 3s → 30s max
        let _viewerIntentionalClose = false;
        let _viewerRewatchTimer = null;
        let _watchOnWelcome = false; // the open handler's ask goes as soon as the server says it listens ('welcome')
        let _watchOfferTimer = null; // generic timeout: sent 'watch' but never got a usable response
        let _rewatchCount = 0;
        const MAX_REWATCH_ATTEMPTS = 12;

        // A transport the server may still hold for this page: one that is up, with its key. A wake leaves it to the
        // take-back below (12-30, OVWake.wakeAction 'take-back'): a watch beside it could beat the answer and turn a
        // seamless take-back into a rebuild.
        const _takeBackDue = () => {
            const held = player && player._sfuResume, transport = player && player._sfuRecvTransport;
            return !!held && !!transport && transport.id === held.transportId && transport.connectionState === 'connected';
        };
        // A new socket after the old one closed (a Live restart on a media plane, docs/media-plane.md): a transport that is
        // still up is asked back with its key instead of building a new one, so the picture never stops and this viewer is
        // counted once. Nothing is asked for a transport that is down: that one watches again as before.
        const _takeBackSfuViewer = () => {
            const held = player && player._sfuResume;
            if (!_takeBackDue() || held.ws === player.ws) return false;
            // A cleared watchSent armed the open handler's fallback. Only the take-back
            // (or its refusal) should decide whether this connected transport needs a watch.
            _watchOnWelcome = false;
            if (_viewerRewatchTimer) { clearTimeout(_viewerRewatchTimer); _viewerRewatchTimer = null; }
            held.ws = player.ws;
            if (sendPlayerSignal({ type: 'sfu-viewer-resume', transportId: held.transportId, key: held.key })) return true;
            // The ask could not go (the socket is backed up or closing): no answer will come, so watch again now.
            _watchAgainNow('the take-back could not be sent');
            return false;
        };
        // Watch again at once: the server no longer holds this viewer's transport, or could not be asked for it.
        const _watchAgainNow = (why) => {
            console.log(`[Player] ${why} — watching again`);
            player._sfuResume = null;
            player.watchSent = false;
            sendPlayerSignal({ type: 'watch' });
            player.watchSent = true;
            startWatchOfferTimeout();
        };

        // Start a timer when 'watch' is sent — if the server never acknowledges it with a
        // queue/source/transport response, re-request the watch session.
        const startWatchOfferTimeout = () => {
            if (_watchOfferTimer) clearTimeout(_watchOfferTimer);
            _watchOfferTimer = setTimeout(() => {
                _watchOfferTimer = null;
                if (!player || _viewerIntentionalClose || _myGen !== _playerGen) return;
                // Check total ICE failure cap first
                if (_totalIceFailures >= MAX_ICE_FAILURES) {
                    console.error('[Player] Too many total ICE failures — stream may require a TURN server');
                    showStreamError('Could not establish media connection. Your network may be blocking WebRTC traffic.');
                    return;
                }
                // No response received — the broadcaster or SFU publish path may still be warming up.
                if (_rewatchCount < MAX_REWATCH_ATTEMPTS) {
                    console.warn(`[Player] No watch response received within 6s (attempt ${_rewatchCount + 1}/${MAX_REWATCH_ATTEMPTS})`);
                    _updateStatus('Still warming up', {
                        phase: 'queue',
                        detail: 'The server has not acknowledged the viewer watch request yet. Retrying automatically.',
                        hint: 'If this keeps repeating, the broadcaster may still be spinning up the SFU publish transport.',
                        showDiagnostics: true,
                    });
                    scheduleViewerRewatch(500);
                } else {
                    // Never "refresh the page" (the owner's rule, 2026-10-31): after the quick attempts it keeps trying
                    // every 15 s while the viewer is looking (12-10).
                    console.warn('[Player] No watch response after the quick attempts — retrying every 15 s');
                    _updateStatus('Still trying to reach the stream', {
                        phase: 'reconnect',
                        detail: 'The stream service has not answered yet. Trying again every 15 seconds.',
                        showDiagnostics: true,
                    });
                    scheduleViewerRewatch(15000);
                }
            }, 6000);
        };

        const scheduleViewerRewatch = (delay = 1500) => {
            if (_viewerIntentionalClose || !player || _myGen !== _playerGen) return;
            // Past the quick attempts, one every 15 s at most, and none while the page is behind another app (its return
            // resumes the session): never a give-up that asks for a reload (12-10).
            if (_rewatchCount >= MAX_REWATCH_ATTEMPTS) delay = Math.max(delay, 15000);
            if (_viewerRewatchTimer) clearTimeout(_viewerRewatchTimer);
            _viewerRewatchTimer = setTimeout(() => {
                _viewerRewatchTimer = null;
                if (!player?.ws || player.ws.readyState !== WebSocket.OPEN) return;
                // The site's page only (ov-playback-life.js): the embed and the popout, an OBS browser source among them,
                // which reports itself hidden while it is in neither program nor preview, play and ask while hidden (12-30).
                if (window.OVPlaybackLife?.hidden) return;   // the return watches again
                // Another path asked a moment ago: its answer is on the way (and if none comes, the timeout asks again).
                if (_watchedJustNow(2000)) { startWatchOfferTimeout(); return; }
                _rewatchCount++;
                player.watchSent = false;
                sendPlayerSignal({ type: 'watch' });
                player.watchSent = true;
                startWatchOfferTimeout();
            }, delay);
        };

        // A player that comes back to the front, or a network that comes back, recovers by itself
        // (the owner's rule, 2026-10-31): never a reload, never "refresh the page".
        //
        // When the signaling socket is gone we cannot do anything here — the socket's own close
        // handler reconnects it. When it is open but the media transport died (a phone that moved
        // from Wi-Fi to cellular, a laptop that woke up), we watch again and the server hands us
        // a fresh transport. When the transport still looks fine, the monitor's poll decides
        // whether the picture is actually moving; a frozen picture is the ladder's business.
        //
        // A wake (wake = true: back in front, resumed after a freeze, the network back, a long gap between two ticks)
        // looks once at the facts, OVWake.wakeAction (12-29: after a 20 s freeze the picture stood still 18 s,
        // because the server had dropped the transport with its socket while the transport still said "connected",
        // until ICE gave up). A transport whose socket closed is gone; one that says "connected" gets about 1 s for
        // packets or frames to arrive. Nothing arriving: the same watch again as below, once a wake, never beside one
        // under way. Paused, the past (DVR), ended, or hidden (background listening): left alone, no look and no watch (a
        // dead socket still opens again). The embed and the popout load ov-wake.js too (12-30): the same cure there.
        let _wakeLookAt = 0;
        const _wakeFacts = (arriving) => ({
            live: !!player && !player._ended && !_sessionEnded, ended: !!(player && player._ended) || _sessionEnded,
            paused: viewerWantsPaused(), past: !!(dvrState.active && !dvrState.isLive), hidden: document.visibilityState === 'hidden',
            transport: player?._sfuRecvTransport?.connectionState || 'none',
            lost: !!player?._sfuRecvTransport && player._sfuLostWith === player._sfuRecvTransport, held: _takeBackDue(), arriving,
        });
        const _wakeAction = (arriving) => (window.OVWake ? window.OVWake.wakeAction(_wakeFacts(arriving)) : 'none');
        // What arrived on the transport so far: the picture's decoded frames, or the sound's packets when there is no
        // picture or the streamer's camera paused (OVWake.arrived); null when it cannot say.
        const _arrivedCount = async (transport) => {
            try { return window.OVWake.arrived(await transport.getStats(), !!player._sourcePaused); } catch { return null; }
        };
        const _watchAgain = (why, state) => {
            // A socket that just opened asks by itself (its open handler), and an ask a moment ago is being answered.
            if (_viewerRewatchTimer || _watchedJustNow() || _sfuViewerSetupInProgress) return;
            console.warn(`[Player] SFU viewer resuming after ${why} (transport=${state}) — watching again`);
            player.watchSent = false;
            if (!player.ws || player.ws.readyState !== WebSocket.OPEN) return;   // the socket's open handler asks
            sendPlayerSignal({ type: 'watch' });
            player.watchSent = true;
        };
        const _lookAfterWake = async (why) => {
            const transport = player._sfuRecvTransport;
            const before = await _arrivedCount(transport);
            let arriving = null;
            for (let i = 0; i < 4 && before !== null; i++) {
                await new Promise((r) => setTimeout(r, 250));
                const n = await _arrivedCount(transport);
                arriving = n === null ? null : n > before;
                if (arriving || n === null) break;
            }
            if (!player || _myGen !== _playerGen || _viewerIntentionalClose || player._sfuRecvTransport !== transport) return;   // replaced meanwhile
            if (arriving === null) { if (player._viewerHealth) { try { player._viewerHealth.poll(); } catch { /* */ } } return; }
            if (_wakeAction(arriving) === 'reconnect') _watchAgain(`${why}, nothing arrived in 1 s`, transport.connectionState);
        };
        const _resumeIfNeeded = (why, wake = false) => {
            if (!player || _myGen !== _playerGen || _viewerIntentionalClose) return;
            // A phone's browser pauses the video while the page is behind another app (and sometimes when a sheet or the
            // keyboard opens): its decoder keeps counting frames, so the freeze watchdog saw nothing wrong while the picture
            // stood still (the owner, 12-05: "when you … open chat or switch out of the browser app it freezes up").
            _playIfBrowserPaused(why);
            const action = _wakeAction();
            // One look and at most one try a wake: visibilitychange, resume, a tick gap and online can all say it.
            if (wake && action !== 'none') {
                if (Date.now() - _wakeLookAt < 5000) wake = false;
                else _wakeLookAt = Date.now();
            }
            // A socket that closed while the page was away waits out a backoff of up to 30 s; back in front the viewer
            // is looking at a black player, so it reconnects now (12-10). One still connecting is the guard's: it is
            // closed after 10 s and retried.
            const wsDead = !!player.ws && player.ws.readyState >= WebSocket.CLOSING;
            if (wsDead) _reconnectSignaling(0);
            // Left alone: no look, no watch. Or a media plane's: the new socket's welcome asks for the transport back, and
            // a "no" watches again (resetting watchSent here made its open handler ask to watch beside it).
            if (wake && (action === 'none' || action === 'take-back')) return;
            // A transport whose socket is gone is gone too: the new socket's open handler asks to watch again.
            if (wake && (action === 'reconnect' || (action === 'look' && wsDead))) { _watchAgain(why, wsDead ? 'lost with its socket' : _wakeFacts().transport); return; }
            if (wake && action === 'look') { _lookAfterWake(why); return; }
            if (wsDead || !player.ws || player.ws.readyState !== WebSocket.OPEN) return;
            const state = player._sfuRecvTransport?.connectionState;
            if (state !== 'connected') { _watchAgain(why, state || 'none'); return; }
            // The transport looks alive: ask the monitor to look at the decoder's numbers now.
            if (player._viewerHealth) { try { player._viewerHealth.poll(); } catch { /* */ } }
        };
        // The browser paused it, not the viewer: play again (muted if sound is refused without a tap).
        const _playIfBrowserPaused = (why) => {
            const v = document.getElementById('video-element');
            if (!v || !v.paused || v.ended || !v.srcObject || document.hidden || viewerWantsPaused()) return;
            console.warn(`[Player] The video was paused by the browser (${why}) — playing again`);
            const p = v.play();
            if (p) p.catch(() => { v.muted = true; v.play().catch(() => {}); if (typeof showUnmuteOverlay === 'function') showUnmuteOverlay(v); });
        };
        const _videoEl = document.getElementById('video-element');
        const _onBrowserPause = () => { setTimeout(() => _playIfBrowserPaused('a pause nobody asked for'), 400); };
        if (_videoEl && !_videoEl._ovPauseGuard) { _videoEl._ovPauseGuard = true; _videoEl.addEventListener('pause', _onBrowserPause); }
        const _onPageShow = () => _resumeIfNeeded('the page was shown again');
        window.addEventListener('focus', _onPageShow);
        player._onPageShow = _onPageShow;
        const lifeHost = window.OVPlaybackLife || window.OVWake;
        if (lifeHost) {
            // The page's life in one place for every method (ov-playback-life.js, 12-10): back in front, the network back,
            // the phone's media controls (the embed and the popout: ov-wake.js alone, no phone controls). The browser
            // keeps audible WebRTC playing behind other apps; the health monitor waits while the page is hidden.
            const life = {
                kind: 'webrtc',
                media: video,
                audible: () => !video.paused && !video.muted && video.volume > 0,
                onHide: () => {},
                onShow: (away) => _resumeIfNeeded(`the tab came back to the front after ${Math.round(away / 1000)} s`, true),
                onWake: (away) => _resumeIfNeeded(`the page slept ${Math.round(away / 1000)} s`, true),
                onNetwork: () => _resumeIfNeeded('the network came back', true),
                play: () => {
                    setViewerPausedIntent(false);
                    const p = video.play();
                    if (p) p.catch(() => { video.muted = true; video.play().catch(() => {}); });
                },
                pause: () => { setViewerPausedIntent(true); video.pause(); },
            };
            player._ovLife = life;
            lifeHost.attach(life);
        }

        ws.onopen = () => {
            console.log('[Player] Broadcast signaling connected');
            _rtcMark('ws');
            _updateStatus('Looking for the live feed', {
                phase: 'queue',
                detail: 'The viewer session is open. Waiting for a live source to be attached.',
                hint: 'If this sits here, the broadcaster may not be publishing media into the SFU yet.',
                showDiagnostics: true,
            });
            _viewerReconnectDelay = 3000; // reset backoff on successful connect
            const sfuState = player?._sfuRecvTransport?.connectionState;
            if (!player.watchSent || sfuState === 'failed' || sfuState === 'disconnected' || sfuState === 'closed') {
                // The ask goes when the server's 'welcome' says it is listening (12-15): a fixed 250 ms wait cost every
                // viewer of an OBS/WHIP stream a quarter second, and lost the ask whenever the server's checks took
                // longer. This is the fallback for a welcome that does not come.
                _watchOnWelcome = true;
                scheduleViewerRewatch(1500);
            }
        };

        ws.onmessage = async (e) => {
            try {
                const msg = JSON.parse(e.data);
                switch (msg.type) {
                    case 'caption-cue':
                        _pushLiveCaption(msg);
                        break;
                    case 'welcome':
                        player.myPeerId = msg.peerId;
                        // Store server-provided ICE servers (includes TURN if configured)
                        if (msg.iceServers && Array.isArray(msg.iceServers)) {
                            player._serverIceServers = msg.iceServers;
                        }
                        console.log('[Player] Welcome, peerId:', msg.peerId, 'iceServers:', (player._serverIceServers || []).length);
                        _updateStatus('Waiting for the live feed', {
                            phase: 'queue',
                            detail: 'The viewer session is ready. Waiting for the broadcaster or SFU source to become available.',
                            hint: 'If this takes a while, the live feed may still be warming up on the server.',
                            showDiagnostics: true,
                        });
                        _takeBackSfuViewer();
                        // The server sends this as it starts listening, so the open handler's ask goes now. A studio
                        // that is connected said 'broadcaster-ready' first and that ask already went: never a second.
                        if (_watchOnWelcome) {
                            _watchOnWelcome = false;
                            if (_viewerRewatchTimer && !_watchedJustNow(2000)) scheduleViewerRewatch(0);
                        }
                        break;
                    case 'sfu-viewer-resumed':
                        // The answer to the take-back: kept, the picture never stopped; not kept, watch again as today.
                        if (!player?._sfuResume) break;
                        if (msg.ok) {
                            console.log('[Player] The server restarted and gave this viewer its transport back');
                            // The socket's close marked this transport lost; the server has just handed it back, so it is
                            // healthy and the next wake looks instead of rebuilding it.
                            if (player._sfuLostWith === player._sfuRecvTransport) player._sfuLostWith = null;
                            break;
                        }
                        _watchAgainNow('The server no longer holds this viewer\'s transport');
                        break;
                    case 'broadcaster-ready':
                        // Broadcaster connected/reconnected — request to watch
                        console.log('[Player] Broadcaster ready, requesting watch');
                        _updateStatus('Stream found', {
                            phase: 'source',
                            detail: 'The broadcaster is live. Asking the server to attach this viewer to the SFU.',
                            hint: 'If this stalls, the broadcaster may still be starting the SFU publish transport.',
                        });
                        // Cancel any pending rewatch timer (prevents double-watch race)
                        if (_viewerRewatchTimer) { clearTimeout(_viewerRewatchTimer); _viewerRewatchTimer = null; }
                        // Cancel any pending disconnect grace timer
                        if (_broadcasterDisconnectTimer) {
                            clearTimeout(_broadcasterDisconnectTimer);
                            _broadcasterDisconnectTimer = null;
                        }
                        // Reset retry count — broadcaster is back
                        _rewatchCount = 0;
                        // Hide reconnecting indicator if shown
                        _hideReconnectingIndicator();
                        // Skip re-negotiation if the existing media path is still healthy.
                        if (player._sfuRecvTransport) {
                            const state = player._sfuRecvTransport.connectionState;
                            if (state === 'connected') {
                                console.log('[Player] SFU recv transport still healthy, skipping re-watch');
                                break;
                            }
                        }
                        player.watchSent = false; // allow re-watch on reconnect
                        _rewatchCount++;
                        sendPlayerSignal({ type: 'watch' });
                        player.watchSent = true;
                        startWatchOfferTimeout();
                        break;
                    case 'sfu-viewer-ready':
                        // Server has SFU producers — use mediasoup-client RecvTransport
                        console.log('[Player] SFU viewer ready — starting mediasoup-client flow');
                        _rtcMark('ready');
                        _updateStatus('Starting playback', {
                            phase: 'engine',
                            detail: 'The server has a healthy live source. Preparing the low-latency viewer engine.',
                            hint: 'If this hangs, the mediasoup viewer client may have failed to initialize.',
                        });
                        if (_watchOfferTimer) { clearTimeout(_watchOfferTimer); _watchOfferTimer = null; }
                        _rewatchCount = 0;
                        _hideReconnectingIndicator();
                        _clearStreamError();
                        // Prevent concurrent executions: a second sfu-viewer-ready can arrive while
                        // the first is still mid-await (JS async yields to the event loop).
                        if (_sfuViewerSetupInProgress) {
                            console.warn('[Player] SFU viewer setup already in progress — ignoring duplicate sfu-viewer-ready');
                            break;
                        }
                        _sfuViewerSetupInProgress = true;
                        try {
                            await handleSfuViewerReady(msg, player.ws, video, _updateStatus, scheduleViewerRewatch);
                        } finally {
                            _sfuViewerSetupInProgress = false;
                        }
                        break;
                    case 'broadcaster-disconnected':
                        console.log('[Player] Broadcaster signaling disconnected — media may still be active');
                        _pushPlayerDiagnostic('signal.disconnect', 'Broadcaster signaling disconnected while viewer session remained open');
                        // Show a subtle indicator — the WebRTC PeerConnection is independent
                        // of the signaling WS so video likely still works
                        _showReconnectingIndicator();
                        // Wait as long as the server keeps the stream (graceMs, 5 min by default: a phone that
                        // reboots comes back on the same stream). Only show "ended" if both the signaling AND
                        // the PeerConnection are dead by then.
                        if (_broadcasterDisconnectTimer) clearTimeout(_broadcasterDisconnectTimer);
                        _broadcasterDisconnectTimer = setTimeout(() => {
                            _broadcasterDisconnectTimer = null;
                            // Check if the SFU receive transport is still delivering media
                            const sfuState = player?._sfuRecvTransport?.connectionState;
                            if (sfuState === 'connected') {
                                // Transport still working — don't show "ended", just log
                                console.log('[Player] Broadcaster signaling gone but SFU transport still connected, waiting...');
                                return;
                            }
                            console.log('[Player] Broadcaster did not reconnect and SFU transport is dead, stream ended');
                            _hideReconnectingIndicator();
                            showStreamEnded();
                        }, Math.max(30000, Number(msg.graceMs) || 300000) + 5000);
                        break;
                    case 'stream-ended':
                        console.log('[Player] Stream ended by server');
                        if (_broadcasterDisconnectTimer) clearTimeout(_broadcasterDisconnectTimer);
                        _hideReconnectingIndicator();
                        _viewerIntentionalClose = true; // don't reconnect on explicit end
                        // A set-up still under way (a moved source's watch a moment before) ends with the stream: its
                        // transport is retired, so its late answers neither say "Almost there" nor play again.
                        _sessionEnded = true;
                        if (player) {
                            player._ended = true;
                            try { player._viewerHealth?.stop(); } catch { /* the monitor is optional */ }
                            const current = player._sfuRecvTransport;
                            player._sfuRecvTransport = null;
                            try { if (current) current.close(); } catch { /* */ }
                        }
                        showStreamEnded();
                        break;
                    case 'video-paused':
                        // The streamer's camera paused (a phone in another app) while the sound goes on (12-11).
                        if (msg.paused) _showCameraPausedNote(); else _hideCameraPausedNote();
                        _setSourceFlag('_sourcePaused', msg.paused);
                        break;
                    case 'picture-dark':
                        // The streamer's camera or screen share shows only black (their studio's OVCapture.light, 12-12).
                        if (msg.black) _showCameraDarkNote(msg.screen); else _hideCameraDarkNote();
                        _setSourceFlag('_sourceBlack', msg.black);
                        break;
                    case 'viewer-count':
                        // The channel's count adds the restream platforms' viewers to it (app-channel.js).
                        if (typeof setLiveViewerCount === 'function') setLiveViewerCount('socket', msg.count || 0);
                        break;
                    case 'sfu-source-unavailable':
                        // Server: ingest source is gone or stale — stop aggressive retrying.
                        // We will poll gently every 10 s; if the source comes back, the server
                        // sends sfu-viewer-ready (or broadcaster-ready) and we resume.
                        console.warn(`[Player] SFU source unavailable (reason: ${msg.reason || 'unknown'}) — waiting for recovery`);
                        _setSourceFlag('_sourceGone', true);
                        if (_watchOfferTimer) { clearTimeout(_watchOfferTimer); _watchOfferTimer = null; }
                        if (_viewerRewatchTimer) { clearTimeout(_viewerRewatchTimer); _viewerRewatchTimer = null; }
                        _rewatchCount = 0; // source loss does not count as a retry failure
                        _updateStatus('Hang tight — reconnecting', {
                            phase: 'queue',
                            // Why the server says so: the stream has producers but none is healthy for viewers yet
                            // (ingest_stale), or the source this viewer had dropped out after it was playing — its
                            // producer went (producer_removed) or the studio's send transport went down (ingest_down).
                            detail: msg.reason === 'producer_removed' || msg.reason === 'ingest_down'
                                ? 'Stream source temporarily unavailable. The live source dropped out after it was already playing. Waiting for the broadcaster to publish again.'
                                : 'Stream source temporarily unavailable. The server sees the stream, but it does not have a healthy live source for viewers yet.',
                            hint: 'Copy the playback log if this keeps looping so we can see whether the stall is before publish, during transport setup, or after media starts.',
                            showDiagnostics: true,
                        });
                        _showReconnectingIndicator();
                        // Clear the SFU frozen checker — a new one will start after recovery
                        if (player._sfuFrozenInterval) { clearInterval(player._sfuFrozenInterval); player._sfuFrozenInterval = null; }
                        // Gentle poll: send watch every 10 s WITHOUT starting the watch-response timeout.
                        // The server will respond with sfu-viewer-ready, sfu-source-unavailable, or watch-queued.
                        _viewerRewatchTimer = setTimeout(() => {
                            _viewerRewatchTimer = null;
                            if (!player?.ws || player.ws.readyState !== WebSocket.OPEN || _viewerIntentionalClose) return;
                            player.watchSent = false;
                            sendPlayerSignal({ type: 'watch' });
                            player.watchSent = true;
                            // intentionally NOT calling _startWatchOfferTimeout() — SFU never responds with 'offer'
                        }, 10000);
                        break;
                    case 'watch-queued':
                        // Server: no broadcaster or healthy SFU yet — viewer added to pending queue, with the reason
                        // (warming_up, awaiting_broadcaster, connecting, sfu_error).
                        // Stop the watch→offer timeout; we'll receive broadcaster-ready when ready.
                        console.log(`[Player] Watch queued (${msg.reason || 'no reason'}) — waiting for stream source to become available`);
                        if (_watchOfferTimer) { clearTimeout(_watchOfferTimer); _watchOfferTimer = null; }
                        _rewatchCount = 0;
                        // Nobody is sending to the stream: whatever the page says, it is not really live.
                        const notLive = msg.reason === 'awaiting_broadcaster';
                        // A no-source frame that carries no words of its own must not fall back to the stream-is-live
                        // line under the Not-live heading (12-17): it says what the server says for that reason.
                        const queueFallback = notLive
                            ? 'This stream shows as live, but nobody is sending to it right now. It starts playing as soon as the streamer does.'
                            : 'The stream is live, but the viewer path is still warming up and waiting for usable media.';
                        _updateStatus(notLive ? 'Not live right now' : 'Waiting for the stream', {
                            phase: 'queue',
                            detail: msg.detail || queueFallback,
                            hint: notLive
                                ? 'The page keeps checking, and plays the stream as soon as the streamer starts sending.'
                                : 'If this takes a while, the broadcaster may still be establishing the SFU publish transport or the ingest may be unhealthy.',
                            showDiagnostics: true,
                        });
                        break;
                    case 'sfu-source-moved':
                        // The broadcaster reconnected and produces on a new transport; this viewer was still on the old
                        // producers (a frozen picture, no sound). Watching again gets the current ones, with no reload.
                        console.log('[Player] The stream moved to a new producer — watching it');
                        _setSourceFlag('_sourceGone', false);
                        if (!player?.ws || player.ws.readyState !== WebSocket.OPEN || _viewerIntentionalClose) break;
                        player.watchSent = false;
                        sendPlayerSignal({ type: 'watch' });
                        player.watchSent = true;
                        break;
                    case 'sfu-keyframe-requested':
                        // Server acknowledged the re-watch by requesting a keyframe from the producer.
                        // Clear the offer timeout so we don't loop into "Still warming up".
                        // The playing event or frozen-frame detector will dismiss the overlay once frames arrive.
                        console.log('[Player] SFU keyframe requested by server — clearing watch timeout, waiting for first frame');
                        if (_watchOfferTimer) { clearTimeout(_watchOfferTimer); _watchOfferTimer = null; }
                        _rewatchCount = 0;
                        // The server also says what the source is doing. One that sends nothing or is gone is not something
                        // a keyframe, a new transport or a new session can fix: the monitor waits for it instead.
                        if (msg.source) {
                            try { player?._viewerHealth?.sourceStatus(msg.source); } catch { /* the monitor is optional */ }
                            if (msg.source === 'silent' || msg.source === 'gone') {
                                console.warn(`[Player] The stream's source ${msg.source === 'silent' ? 'is not sending video' : 'is gone'} — waiting for it instead of reconnecting`);
                            }
                        }
                        break;
                }
            } catch (err) {
                console.error('[Player] Message error:', err);
            }
        };

        ws.onerror = () => {
            console.error('[Player] Broadcast signaling error');
            _updateStatus('Reconnecting', {
                phase: 'reconnect',
                detail: 'The viewer session hit a websocket error. Reconnecting automatically.',
                hint: 'If this persists, the stream service may be restarting or blocked upstream.',
                showDiagnostics: true,
            });
        };

        ws.onclose = (ev) => {
            console.log(`[Player] Broadcast signaling closed (code=${ev.code})`);
            // Stale session (player was torn down / replaced) — never reconnect.
            if (_viewerIntentionalClose || _myGen !== _playerGen) return;
            // The server drops this socket's transport with it (broadcast-server.js handleDisconnect): a wake reads it.
            if (player && player._sfuRecvTransport) player._sfuLostWith = player._sfuRecvTransport;
            _updateStatus('Reconnecting', {
                phase: 'reconnect',
                detail: 'The viewer session disconnected and is retrying automatically.',
                hint: 'If this keeps bouncing, copy the playback log so we can inspect the disconnect pattern.',
                showDiagnostics: true,
            });
            // Reconnect signaling WS with exponential backoff
            // The WebRTC peer connection may still be delivering media even without signaling
            if (player && streamRef) {
                // Jittered so every viewer dropped by one server restart does not reconnect in lockstep.
                const delay = _viewerReconnectDelay * (0.75 + Math.random() * 0.5);
                _viewerReconnectDelay = Math.min(_viewerReconnectDelay * 1.5, 30000);
                _reconnectSignaling(delay);
            }
        };
        // The head's socket: its ask to watch is this session's (it asked on 'broadcaster-ready', else on 'welcome'), the
        // times it opened and was answered are the real ones (rtc_ws, rtc_ready), and what the server said meanwhile is
        // handled now, in order, except a broadcaster-ready the head already answered (a second watch builds a second
        // transport). One still opening just carries on with these handlers.
        if (early) {
            const at = window.__ovRtcAt = window.__ovRtcAt || {};
            if (early.watchAt) { player.watchSent = true; player._watchSentAt = { ws, at: early.watchAt }; }
            if (ws.readyState === WebSocket.OPEN) {
                if (early.openAt && at.ws == null) at.ws = Math.round(early.openAt);
                ws.onopen();
                if (early.watchAt) startWatchOfferTimeout();
            }
            for (const m of early.buf.splice(0)) {
                if (m.answered) continue;
                if (at.ready == null && /"type"\s*:\s*"sfu-viewer-ready"/.test(String(m.ev.data))) at.ready = Math.round(m.t);
                ws.onmessage(m.ev);
            }
        }
        // A new signaling socket with this session's handlers, after `delay` ms (0 = now; a pending one is replaced).
        // Behind another app it waits: a hidden page's timers are throttled and the socket would only die again, so the
        // return reconnects at once instead (_resumeIfNeeded).
        function _reconnectSignaling(delay) {
            if (_viewerReconnectTimer) { clearTimeout(_viewerReconnectTimer); _viewerReconnectTimer = null; }
            if (!player || _viewerIntentionalClose || _myGen !== _playerGen) return;
            console.log(`[Player] Reconnecting signaling in ${Math.round(delay)}ms`);
            _viewerReconnectTimer = setTimeout(() => {
                _viewerReconnectTimer = null;
                if (!player || _viewerIntentionalClose || _myGen !== _playerGen) return;
                if (player.ws && player.ws.readyState <= WebSocket.OPEN) return;   // another path reconnected already
                if (window.OVPlaybackLife?.hidden) return;   // the return reconnects (the site's page only, as above)
                try {
                    const newWs = _guardSocket(new WebSocket(wsUrl));
                    player.ws = newWs;
                    // Re-attach all handlers to the new WS
                    newWs.onopen = ws.onopen;
                    newWs.onmessage = ws.onmessage;
                    newWs.onerror = ws.onerror;
                    newWs.onclose = ws.onclose;
                } catch (err) {
                    console.error('[Player] Signaling reconnect failed:', err);
                }
            }, Math.max(0, delay));
        }
    } catch (e) {
        console.error('[Player] WebRTC init failed:', e);
        showStreamError('WebRTC not available');
    }
}

async function _loadSfuViewerDevice(Device, rtpCapabilities) {
    const options = { routerRtpCapabilities: rtpCapabilities };
    let device;
    try {
        device = new Device();
    } catch (error) {
        // A browser can implement WebRTC even if its UA is not recognized (notably HeadlessChrome).
        // Only recover from auto-detection, never from a normal handler's load or a signaling error.
        const Peer = globalThis.RTCPeerConnection;
        if (error?.name !== 'UnsupportedError' || typeof Peer !== 'function'
            || typeof globalThis.RTCRtpTransceiver !== 'function'
            || !['addTransceiver', 'getTransceivers', 'createOffer', 'createAnswer', 'setLocalDescription', 'setRemoteDescription']
                .every((method) => typeof Peer.prototype[method] === 'function')) throw error;
        for (const handlerName of ['Chrome111', 'Firefox120', 'Safari12']) {
            // Firefox120 probes a canvas-capture track to get its native SDP extensions.
            if (handlerName === 'Firefox120' && typeof globalThis.HTMLCanvasElement?.prototype?.captureStream !== 'function') continue;
            try {
                const candidate = new Device({ handlerName });
                // The handler probes native capabilities through local offers; no SFU transport is created here.
                await candidate.load(options);
                return candidate;
            } catch (unsupported) {
                if (unsupported?.name !== 'UnsupportedError' && unsupported?.name !== 'NotSupportedError') throw unsupported;
            }
        }
        throw error;
    }
    await device.load(options);
    return device;
}

async function handleSfuViewerReady(msg, ws, video, updateStatus, scheduleRewatch) {
    if (!player || player._ended) return;

    if (player._iceTimeout) { clearTimeout(player._iceTimeout); player._iceTimeout = null; }
    if (player._stallTimer) { clearTimeout(player._stallTimer); player._stallTimer = null; }
    if (player._playRetryTimer) { clearTimeout(player._playRetryTimer); player._playRetryTimer = null; }
    // Clear any post-play frozen-video checker from the previous SFU session
    if (player._sfuFrozenInterval) { clearInterval(player._sfuFrozenInterval); player._sfuFrozenInterval = null; }
    // The viewer-health monitor (telemetry + the recovery ladder) of the previous transport stays: one monitor watches
    // for as long as this viewer session lives, and the fresh transport is pointed out to it below (12-17).
    player._viewerHealthFor = null;
    // The server sends this only when the stream has a live producer to consume: a source that was gone is back.
    player._sourceGone = false;
    // Cancel pending ICE/DTLS connect timeout for any prior SFU transport
    if (player._sfuTransportConnectTimeout) {
        clearTimeout(player._sfuTransportConnectTimeout);
        player._sfuTransportConnectTimeout = null;
    }
    // Close previous SFU recv transport — null BEFORE close() so the old transport's
    // 'connectionstatechange' → 'closed' event handler sees null and does not cascade into
    // a spurious re-watch.
    if (player._sfuRecvTransport) {
        const _oldRecvTransport = player._sfuRecvTransport;
        player._sfuRecvTransport = null;
        try { _oldRecvTransport.close(); } catch {}
    }

    const { rtpCapabilities, producers } = msg;
    if (!rtpCapabilities || !producers?.length) {
        console.warn('[Player] sfu-viewer-ready missing capabilities or producers');
        scheduleRewatch(2000);
        return;
    }

    // Declared out here: the catch below closes it (a const inside the try was out of the catch's scope, so a
    // failed setup threw a ReferenceError there and never re-watched or showed an error).
    let recvTransport = null;
    // Which step the set-up is on, for the server's log when it fails (the server only knows how far it got).
    let setupStep = 'library';
    // The transport is asked for now, while the media library loads (12-15, a phone viewer's first frame: 11-15 s at
    // 150 ms; the library, the transport, then each track's consume came one after another, a round trip each). Its
    // answer is waited for at step 3; a setup that fails first lets the request time out quietly.
    const transportReq = _sfuViewerRequest(ws, 'sfu-viewer-create-transport', 'sfu-viewer-transport-created');
    transportReq.catch(() => {});
    try {
        // Step 1: Load mediasoup-client
        updateStatus('Starting playback', {
            phase: 'engine',
            detail: 'Loading the mediasoup viewer client and preparing router capabilities.',
            hint: 'If this stalls, the mediasoup client bundle may be blocked or failed to initialize.',
        });
        const mod = await loadMediasoupClient();
        const { Device } = mod;
        if (!Device) throw new Error('mediasoup-client Device not available');

        // Step 2: Create and load Device with router capabilities
        setupStep = 'device';
        const device = await _loadSfuViewerDevice(Device, rtpCapabilities);
        _mediasoupDevice = device;

        // Step 3: Request a recv transport from the server
        updateStatus('Securing the connection', {
            phase: 'transport',
            detail: 'Negotiating ICE and DTLS with the SFU so media can flow to this viewer.',
            hint: 'If this takes too long, TURN / firewall / ICE connectivity is the first thing to inspect.',
        });
        setupStep = 'transport';
        const transportParams = await transportReq;
        // On a media plane this transport outlives a Live restart, and this key (this page's alone) takes it back.
        player._sfuResume = transportParams.resumeKey ? { transportId: transportParams.id, key: transportParams.resumeKey, ws } : null;

        // Step 4: Create the local RecvTransport
        let iceServers = sanitizeIceServers(transportParams.iceServers);
        if (!iceServers.length) {
            iceServers = [];   // no public STUN (12-18): the media server is reachable directly
            console.warn('[Player] Falling back to default STUN-only ICE servers for mediasoup transport');
        }
        console.log('[Player] Using SFU ICE servers:', iceServers.map((s) => (Array.isArray(s.urls) ? s.urls.join(',') : s.urls)).join(' | '));

        recvTransport = createRecvTransportWithIceFallback(device, {
            id: transportParams.id,
            iceParameters: transportParams.iceParameters,
            iceCandidates: transportParams.iceCandidates,
            dtlsParameters: transportParams.dtlsParameters,
        }, iceServers);
        if (!player || player._ended) { try { recvTransport.close(); } catch { /* */ } return; }   // the stream ended meanwhile
        player._sfuRecvTransport = recvTransport;

        // Wire transport 'connect' event — mediasoup-client fires this when DTLS needs to start
        recvTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
            sendPlayerSignal({
                type: 'sfu-viewer-connect-transport',
                transportId: recvTransport.id,
                dtlsParameters,
            });
            // Wait for server confirmation
            _sfuViewerWaitFor(ws, 'sfu-viewer-transport-connected')
                .then(() => callback())
                .catch(errback);
        });

        // 15-second ICE/DTLS connect timeout — if transport never reaches 'connected', abandon and re-watch.
        // This fires before the stall timer (which only starts once connected) and handles stuck ICE.
        const _sfuConnectTimeout = setTimeout(() => {
            if (!player || player._sfuRecvTransport !== recvTransport) return;
            if (recvTransport.connectionState === 'connected') return;
            console.warn(`[Player] SFU recv transport failed to connect within 15s (state: ${recvTransport.connectionState}) — re-watching`);
            sendPlayerSignal({ type: 'sfu-viewer-setup', outcome: 'timeout', step: 'connect', detail: `transport ${recvTransport.connectionState} after 15 s` });
            if (player._stallTimer) { clearTimeout(player._stallTimer); player._stallTimer = null; }
            player._sfuTransportConnectTimeout = null;
            _totalIceFailures++;
            if (_totalIceFailures < MAX_ICE_FAILURES) {
                player.watchSent = false;
                sendPlayerSignal({ type: 'watch' });
                player.watchSent = true;
                // Do NOT call _startWatchOfferTimeout() — we are in SFU mode; the server
                // responds with sfu-viewer-ready, sfu-source-unavailable, or watch-queued.
            } else {
                showStreamError('Could not establish media connection. Try refreshing.');
            }
        }, 15000);
        player._sfuTransportConnectTimeout = _sfuConnectTimeout;

        recvTransport.on('connectionstatechange', (state) => {
            // Guard: ignore events from a transport that is no longer the active one.
            // This prevents the old transport's 'closed' event (fired when handleSfuViewerReady
            // explicitly closes it) from cascading into a spurious re-watch.
            if (!player || player._sfuRecvTransport !== recvTransport) return;
            console.log(`[Player] SFU recv transport state: ${state}`);
            if (state === 'connected') {
                _rtcMark('ice');
                // The ladder only escalates while the transport is up; the first frame (or the
                // first 1.5 s without one) decides what happens next.
                if (player._viewerHealth) { try { player._viewerHealth.connected(); } catch { /* */ } }
                updateStatus('Almost there', {
                    phase: 'buffer',
                    detail: 'ICE and DTLS are up. Waiting for the next keyframe and live media packets.',
                    hint: 'If this keeps spinning, the broadcaster may not be producing clean frames or the next keyframe has not arrived yet.',
                    showDiagnostics: true,
                    slowAfterMs: 20000,
                });
                // ICE + DTLS succeeded — clear the connect timeout
                if (player._sfuTransportConnectTimeout) {
                    clearTimeout(player._sfuTransportConnectTimeout);
                    player._sfuTransportConnectTimeout = null;
                }
                // Start the first-frame grace window NOW, from when media can actually flow.
                // OBS default keyint=250 @ 30fps = ~8.33s per keyframe. Allow 20s so a
                // late-joining viewer receives the next keyframe even under jitter/TCP fallback.
                if (!_hasVideoFrames && !player._stallTimer && player._viewerHealthFor !== recvTransport) {
                    console.log('[Player] SFU transport connected — starting 20s first-frame grace window');
                    player._stallTimer = setTimeout(() => {
                        // The player can be torn down (player = null) before this fires: RUM saw the TypeError.
                        if (!player) return;
                        player._stallTimer = null;
                        if (player._sfuRecvTransport !== recvTransport || _hasVideoFrames) return;
                        const streamTracks = video.srcObject?.getTracks() || [];
                        const trackInfo = streamTracks.map(t => `${t.kind}:${t.readyState}:enabled=${t.enabled}:muted=${t.muted}`).join(', ');
                        console.warn(`[Player] SFU video stall — no frames after 20s post-connect | readyState=${video.readyState} videoWidth=${video.videoWidth} paused=${video.paused} currentTime=${video.currentTime.toFixed(2)} networkState=${video.networkState} error=${video.error?.message || 'none'} srcObjectActive=${video.srcObject?.active} tracks=[${trackInfo}] transportState=${recvTransport.connectionState}`);
                        player.watchSent = false;
                        sendPlayerSignal({ type: 'watch' });
                        player.watchSent = true;
                        // Do NOT call _startWatchOfferTimeout() — SFU mode; server responds with
                        // sfu-viewer-ready / sfu-source-unavailable / watch-queued, never 'offer'.
                    }, 20000);
                }
                return;
            }
            if (state === 'failed' || state === 'closed') {
                // Transport is dead — clear both timers before re-watching
                if (player._viewerHealth) { try { player._viewerHealth.disconnected(); } catch { /* */ } }
                if (player._sfuTransportConnectTimeout) {
                    clearTimeout(player._sfuTransportConnectTimeout);
                    player._sfuTransportConnectTimeout = null;
                }
                if (player._stallTimer) { clearTimeout(player._stallTimer); player._stallTimer = null; }
                _totalIceFailures++;
                if (_totalIceFailures < MAX_ICE_FAILURES) {
                    console.warn(`[Player] SFU transport ${state} — re-watching`);
                    player.watchSent = false;
                    sendPlayerSignal({ type: 'watch' });
                    player.watchSent = true;
                    // Do NOT call _startWatchOfferTimeout() — SFU mode; server never responds with 'offer'.
                } else {
                    showStreamError('Could not establish media connection. Try refreshing.');
                }
            }
        });

        // Step 5: Consume each producer
        updateStatus('Bringing the feed in', {
            phase: 'buffer',
            detail: 'Subscribing to the live audio/video tracks and waiting for usable frames.',
            hint: 'If this stalls, the live source may exist but not be delivering healthy media yet.',
            showDiagnostics: true,
        });
        const mediaStream = new MediaStream();
        let _hasVideoFrames = false;
        let _playPending = false;
        const inFront = () => dvrState.isLive && player?._sfuRecvTransport === recvTransport && video.srcObject === mediaStream;

        const tryPlay = () => {
            if (_playPending || !inFront()) return;
            // Viewer deliberately paused — don't force playback on a reconnect.
            if (viewerWantsPaused()) { try { video.pause(); } catch {} return; }
            _playPending = true;
            if (player._playRetryTimer) { clearTimeout(player._playRetryTimer); player._playRetryTimer = null; }
            video.muted = true;
            video.volume = 1;

            console.log(`[Player] tryPlay() — video state: readyState=${video.readyState} videoWidth=${video.videoWidth} paused=${video.paused} srcObject tracks=${video.srcObject?.getTracks().length || 0}`);

            video.play().then(() => {
                _playPending = false;
                if (!inFront()) return;
                console.log(`[Player] SFU playback started (muted) — readyState=${video.readyState} videoWidth=${video.videoWidth}`);
                const audioPrefs = getSavedPlayerAudioState();
                if (!audioPrefs.muted) {
                    video.volume = Math.max(0.01, audioPrefs.volume);
                    video.muted = false;
                    const p = video.play();
                    if (p) p.catch(() => {
                        if (!inFront()) return;
                        video.muted = true;
                        video.play().catch(() => {});
                        showUnmuteOverlay(video);
                    });
                } else {
                    video.muted = true;
                    video.volume = 0;
                    document.getElementById('unmute-overlay')?.remove();
                    showMutedHint();
                }
                _maybeHidePlayerPlaceholderForLiveVideo(video);
            }).catch((err) => {
                _playPending = false;
                console.warn(`[Player] play() failed: ${err.name}: ${err.message} — readyState=${video.readyState} videoWidth=${video.videoWidth} networkState=${video.networkState}`);
                // A play() that settles after the player was torn down retries nothing (RUM: "Cannot set properties of
                // null (setting '_playRetryTimer')").
                if (!inFront()) return;
                const retryIn = err.name === 'AbortError' ? 300 : 1000;
                player._playRetryTimer = setTimeout(() => {
                    if (!inFront()) return;
                    player._playRetryTimer = null;
                    _playPending = false;
                    tryPlay();
                }, retryIn);
            });
        };

        let consumedCount = 0;
        let videoCodec = '';   // what the SFU negotiated for this viewer's video (e.g. "video/H264")
        // Every track's consume is asked for at once, each answer matched by its producer (12-15: the sound waited for
        // the picture's round trip); they are set up in order as before.
        const consumeReqs = producers.map((prod) => _sfuViewerRequest(ws, 'sfu-viewer-consume', 'sfu-viewer-consumed', {
            transportId: recvTransport.id,
            producerId: prod.id,
            rtpCapabilities: device.rtpCapabilities,
        }, (m) => m.producerId === prod.id));
        consumeReqs.forEach((r) => r.catch(() => {}));
        for (const [i, prod] of producers.entries()) {
            const consumerParams = await consumeReqs[i];

            const consumer = await recvTransport.consume({
                id: consumerParams.id,
                producerId: consumerParams.producerId,
                kind: consumerParams.kind,
                rtpParameters: consumerParams.rtpParameters,
            });
            _rtcMark('track');

            // Playout buffering: set NEITHER receiver's target. Forcing both to 0 removed the
            // slack A/V sync needs (audio held for its video frame via RTCP reports; at 0 it
            // renders instantly and runs ahead) and left no jitter buffer (late frame = frozen
            // frame). The browser's adaptive buffer targets the minimum workable delay itself.

            // Keep a handle on the VIDEO receiver so the freeze watchdog can read framesDecoded
            // when requestVideoFrameCallback isn't available.
            if (consumer.kind === 'video') {
                player._sfuVideoReceiver = consumer.rtpReceiver || null;
                videoCodec = consumerParams?.rtpParameters?.codecs?.[0]?.mimeType || videoCodec;
            }

            mediaStream.addTrack(consumer.track);
            console.log(`[Player] SFU consumed ${consumer.kind} track — enabled=${consumer.track.enabled} muted=${consumer.track.muted} readyState=${consumer.track.readyState} paused=${consumer.paused} id=${consumer.id}`);

            // Monitor track health
            consumer.track.addEventListener('ended', () => {
                console.warn(`[Player] SFU ${consumer.kind} track ended`);
                if (player?._sfuRecvTransport === recvTransport) {
                    player.watchSent = false;
                    sendPlayerSignal({ type: 'watch' });
                    player.watchSent = true;
                    // Do NOT call _startWatchOfferTimeout() — SFU mode; server never responds with 'offer'.
                }
            }, { once: true });

            consumer.track.addEventListener('mute', () => {
                console.warn(`[Player] SFU ${consumer.kind} track muted`);
            });
            consumer.track.addEventListener('unmute', () => {
                console.log(`[Player] SFU ${consumer.kind} track unmuted — data flowing`);
            });

            consumedCount++;
        }

        // Live may reconnect in the background while the shared video element plays a DVR part.
        if (player?._sfuRecvTransport !== recvTransport) return;
        _attachSfuLiveStream(video, mediaStream);

        // Start the viewer-health monitor with the media, not on the first painted frame: a
        // transport that connects but never delivers a decoded frame is exactly the freeze we
        // must catch (the old watchdog only started on 'playing', so a black picture waited for
        // the 20 s first-frame timer). The monitor asks for a keyframe after 1.5 s without a
        // decoded frame, restarts the transport after three asks (or 8 s of asking), then
        // rebuilds the whole viewer session. Telemetry goes to the server every 5 s.
        const startViewerHealth = () => {
            const health = _monitorForTransport(recvTransport, () => ({
                streamId: streamRef?.id,
                codec: videoCodec,
                // A transport that was restarted by the previous ladder starts at stage 2: the
                // keyframe asks were already spent, so a picture that stays frozen rebuilds the
                // session after the grace period instead of asking the same encoder again.
                startStage: player._viewerRestarts ? 2 : 0,
                // A session that needed a transport restart in the last two minutes gets more keyframe asks and more
                // time before the next restart (a decoder that cannot decode this stream was restarted four times in a
                // minute without a picture, stream 3393, 2026-12-16).
                restarts: _recentViewerRestarts(streamRef?.id),
                getReceiver: () => player?._sfuVideoReceiver || null,
                send: (m) => sendPlayerSignal(m),
                // A device that does not draw what arrives (12-30): the page makes room around this video, step by step.
                // Placed here because the embed's scripts are within bytes of their cap (channel-embed.test.js).
                roomSteps: window.OVViewerHealth.pageRoomSteps?.(() => video),
                notice: () => document.getElementById('ov-mini-player') || document.getElementById('video-container') || document.body,
                onFrame: () => { if (player) player._viewerRestarts = 0; },
                // A picture stuck on the screen while frames decode (12-10): the stream attached again, and a picture the
                // browser paused (not the viewer) played again. Judged only while the video is on screen.
                onScreen: () => {
                    if (!inFront() || video.paused || document.visibilityState !== 'visible') return false;
                    const r = video.getBoundingClientRect();
                    return r.width > 40 && r.height > 40 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
                },
                repaint: () => {
                    if (!inFront()) return;
                    video.srcObject = null;
                    video.srcObject = mediaStream;
                    const p = video.play();
                    if (p) p.catch(() => { if (inFront()) { video.muted = true; video.play().catch(() => {}); showUnmuteOverlay(video); } });
                    armPresented();
                },
                ensurePlaying: () => {
                    if (!inFront() || !video.paused) return false;
                    if (document.visibilityState !== 'visible' || viewerWantsPaused()) return false;
                    // The iPhone's own fullscreen player and the floating window have their own pause buttons.
                    if (video.webkitDisplayingFullscreen || document.pictureInPictureElement === video) return false;
                    const p = video.play();
                    if (p) p.catch(() => { if (inFront()) { video.muted = true; video.play().catch(() => {}); showUnmuteOverlay(video); } });
                    return true;
                },
                onStage: (stage) => {
                    if (stage === 'repaint') console.warn('[Player] SFU picture stuck on screen while frames decode — attaching it again');
                    if (stage === 1) console.warn('[Player] SFU video frozen — asking for a keyframe');
                    if (stage === 2) console.warn('[Player] SFU video still frozen — restarting the receive transport');
                    if (stage === 3) console.warn('[Player] SFU video still frozen — rebuilding the viewer session');
                    if (stage === 'catch-up') console.warn('[Player] SFU far behind the live edge — a fresh transport brings it back');
                },
                // Step 2: a fresh receive transport. The server drops this viewer's old one and
                // sends a new sfu-viewer-ready, so the media session is rebuilt without a reload.
                // The monitor lives across the restart, so these act on whichever transport is current.
                restartTransport: () => {
                    const current = player?._sfuRecvTransport;
                    if (!current) return;
                    player._viewerRestarts = (Number(player._viewerRestarts) || 0) + 1;
                    _noteViewerRestart(streamRef?.id);
                    player._sfuRecvTransport = null;
                    try { current.close(); } catch { /* */ }
                    sendPlayerSignal({ type: 'sfu-viewer-restart' });
                },
                // Far behind the live edge while the picture moves: a fresh transport starts again at the live edge. It is
                // not a freeze and not a failed recovery, so it is not counted as a restart.
                catchUp: () => {
                    const current = player?._sfuRecvTransport;
                    if (!current) return;
                    player._sfuRecvTransport = null;
                    try { current.close(); } catch { /* */ }
                    sendPlayerSignal({ type: 'sfu-viewer-restart' });
                },
                // Step 3: the whole viewer session — a new signaling socket and a new SFU session.
                rebuild: () => {
                    const stream = streamRef;
                    // The monitor watches one session: it ends with this one (the next session gets its own).
                    try { player?._viewerHealth?.stop(); } catch { /* */ }
                    try { if (player?.ws) player.ws.close(); } catch { /* */ }
                    try { if (player?._sfuRecvTransport) player._sfuRecvTransport.close(); } catch { /* */ }
                    const offeredUrl = player?._offeredUrl || null;
                    player = null;
                    _playerGen++;          // the old session's callbacks must not act any more
                    _sfuViewerSetupInProgress = false;
                    if (stream) initWebRTC(stream, offeredUrl ? { signalingUrl: offeredUrl } : undefined);
                },
            }));
            if (!health) return;
            // The monitor's 1.5 s rule replaces the 20 s first-frame timer.
            if (player._stallTimer) { clearTimeout(player._stallTimer); player._stallTimer = null; }
            if (recvTransport.connectionState === 'connected') health.connected();

            // Hidden tabs never PAINT frames, so requestVideoFrameCallback goes silent even though
            // the decoder keeps running. The monitor's primary signal is the decoded-frame count,
            // which keeps rising in a background tab; rVFC is only an extra, faster "a frame was
            // presented" signal.
            armPresented();
        };
        // Frames that reach the screen (requestVideoFrameCallback): one chain at a time, armed again after a re-attach
        // (a new srcObject may drop the pending callback).
        let _presentedChain = 0;
        function armPresented() {
            if (!inFront() || typeof video.requestVideoFrameCallback !== 'function') return;
            const chain = ++_presentedChain;
            const _onFrame = () => {
                const health = player?._viewerHealth;
                if (chain !== _presentedChain || !inFront() || !health) return;
                if (health.markPresented) health.markPresented(); else health.markFrame();
                try { video.requestVideoFrameCallback(_onFrame); } catch { /* */ }
            };
            try { video.requestVideoFrameCallback(_onFrame); } catch { /* not supported */ }
        }
        startViewerHealth();
        // A source that is paused or black stays that way across a new transport: the new monitor waits for it too.
        _holdViewerForSource();

        startClipRecordingIfNeeded(mediaStream, streamRef?.id);

        const _onVideoPlaybackProgress = () => {
            if (inFront() && _maybeHidePlayerPlaceholderForLiveVideo(video)) {
                video.removeEventListener('timeupdate', _onVideoPlaybackProgress);
                video.removeEventListener('loadeddata', _onVideoPlaybackProgress);
            }
        };
        video.addEventListener('timeupdate', _onVideoPlaybackProgress);
        video.addEventListener('loadeddata', _onVideoPlaybackProgress);
        if (inFront()) _maybeHidePlayerPlaceholderForLiveVideo(video);

        // Log MediaStream state
        const tracks = mediaStream.getTracks();
        console.log(`[Player] MediaStream set — active=${mediaStream.active} tracks=${tracks.length} (${tracks.map(t => `${t.kind}:${t.readyState}:enabled=${t.enabled}:muted=${t.muted}`).join(', ')})`);

        // Playing event — hide placeholder
        const onPlaying = () => {
            if (player?._sfuRecvTransport !== recvTransport) {
                video.removeEventListener('playing', onPlaying);
                return;
            }
            if (!inFront()) return; // this playing event belongs to DVR, not to the live receiver
            armPresented();
            _hasVideoFrames = true;
            if (player?._stallTimer) { clearTimeout(player._stallTimer); player._stallTimer = null; }
            console.log(`[Player] SFU video playing! videoWidth=${video.videoWidth} videoHeight=${video.videoHeight}`);
            _hidePlayerPlaceholder();
            if (!video.muted) document.getElementById('unmute-overlay')?.remove();

            // The viewer-health monitor is already running (it starts with the media above);
            // this event only records that the first frame reached the screen.
            player?._viewerHealth?.markFrame();
        };
        video.addEventListener('playing', onPlaying);
        recvTransport.observer?.once?.('close', () => {
            video.removeEventListener('playing', onPlaying);
            video.removeEventListener('timeupdate', _onVideoPlaybackProgress);
            video.removeEventListener('loadeddata', _onVideoPlaybackProgress);
        });

        // NOTE: the first-frame stall timer is armed in the 'connected'
        // connectionstatechange handler above. The health monitor takes over as soon as the
        // media is attached, so a connected transport with no frame is recovered in 1.5 s
        // rather than waiting out that 20 s grace window.

        // Start playback after all tracks consumed
        if (consumedCount >= 2) {
            tryPlay();
        } else if (inFront()) {
            player._playRetryTimer = setTimeout(() => {
                if (!inFront()) return;
                player._playRetryTimer = null;
                _playPending = false;
                tryPlay();
            }, 500);
        }

        console.log(`[Player] SFU viewer consuming ${consumedCount} track(s)`);

    } catch (err) {
        if (!player || player._ended) { try { if (recvTransport) recvTransport.close(); } catch (_) {} return; }
        // A browser mediasoup-client has no WebRTC handler for fails the same way on every try: say so now
        // instead of re-watching 25 times first.
        if (err && err.name === 'UnsupportedError') {
            console.warn('[Player] SFU viewing is not supported in this browser:', err.message);
            showStreamError('This browser cannot play this live stream. Try a current Chrome, Edge, Firefox or Safari.');
            return;
        }
        console.error('[Player] SFU viewer setup failed:', err);
        // The server only sees how far the set-up got: say which step failed, and why (it logs one line per report).
        try { sendPlayerSignal({ type: 'sfu-viewer-setup', outcome: 'failed', step: setupStep, detail: String((err && err.message) || err).slice(0, 160) }); } catch { /* the re-watch below matters more */ }
        // Close the transport explicitly so the server sees it as dead on the next
        // watch — otherwise the server's re-watch guard keeps the old transport alive
        // and never sends a fresh sfu-viewer-ready (root cause of the Firefox retry loop).
        if (recvTransport && player._sfuRecvTransport === recvTransport) {
            player._sfuRecvTransport = null;
        }
        try { if (recvTransport) recvTransport.close(); } catch (_) {}
        _totalIceFailures++;
        if (_totalIceFailures < MAX_ICE_FAILURES) {
            scheduleRewatch(2000);
        } else {
            showStreamError('Could not establish media connection. Try refreshing.');
        }
    }
}

/** A replacement live receiver belongs to Go live, not to the recording currently on screen. */
function _attachSfuLiveStream(video, mediaStream) {
    if (!dvrState.isLive) {
        dvrState.savedSrcObject = mediaStream;
        return;
    }
    video.srcObject = mediaStream;
    video.style.display = 'block';
}

/**
 * Send a signaling message and wait for a specific response type.
 * Returns the response message payload.
 */
function _sfuViewerRequest(ws, sendType, expectType, extra = {}, match = null) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error(`Timeout waiting for ${expectType}`));
        }, 10000);

        const handler = (e) => {
            try {
                const msg = JSON.parse(e.data);
                // `match` picks this request's answer when several of one type are in flight (the tracks' consumes).
                if (msg.type === expectType && (!match || match(msg))) {
                    cleanup();
                    resolve(msg);
                } else if (msg.type === 'sfu-viewer-error') {
                    cleanup();
                    reject(new Error(msg.error || 'SFU viewer error'));
                }
            } catch {}
        };

        const cleanup = () => {
            clearTimeout(timeout);
            ws.removeEventListener('message', handler);
        };

        ws.addEventListener('message', handler);
        sendPlayerSignal({ type: sendType, ...extra });
    });
}

/**
 * Wait for a specific message type on the WS (no sending).
 */
function _sfuViewerWaitFor(ws, expectType) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error(`Timeout waiting for ${expectType}`));
        }, 10000);

        const handler = (e) => {
            try {
                const msg = JSON.parse(e.data);
                if (msg.type === expectType) {
                    cleanup();
                    resolve(msg);
                } else if (msg.type === 'sfu-viewer-error') {
                    cleanup();
                    reject(new Error(msg.error || 'SFU viewer error'));
                }
            } catch {}
        };

        const cleanup = () => {
            clearTimeout(timeout);
            ws.removeEventListener('message', handler);
        };

        ws.addEventListener('message', handler);
    });
}

/* ── HLS / HTTP-FLV (RTMP transcoded) ──────────────────────────── */
function initHLS(endpoint, stream) {
    const video = document.getElementById('video-element');
    const placeholder = document.querySelector('.video-placeholder');

    const hlsUrl = endpoint.hls_url || endpoint.hlsUrl;
    const flvUrl = endpoint.flv_url || endpoint.flvUrl;

    if (!hlsUrl && !flvUrl) {
        showStreamError('RTMP stream endpoint not available. Ensure the RTMP server is running and your streaming software is connected.');
        return;
    }

    video.style.display = 'none';
    video.playsInline = true;
    video.preload = 'auto';
    if (placeholder) placeholder.style.display = '';
    playerType = 'hls';

    _setPlayerStatus({
        protocol: 'hls',
        phase: 'engine',
        title: 'Starting playback',
        detail: 'Loading the adaptive live player and checking which relay path is available.',
        hint: 'If this stalls, the relay or player script may still be starting.',
    });

    // Start clip recording when video begins playing (for any RTMP sub-method)
    const _startClipOnPlay = () => {
        video.removeEventListener('playing', _startClipOnPlay);
        video.style.display = 'block';
        _setPlayerStatus({
            protocol: 'hls',
            phase: 'live',
            title: 'You’re live',
            detail: 'Playback has enough media buffered to stay at the live edge.',
            slowAfterMs: 0,
        });
        _hidePlayerPlaceholder('video');
        // Skip all client-side clip capture (captureStream + the 30fps canvas fallback)
        // when the server records this stream and cuts clips itself.
        if (_clientClipRecordingEnabled()) try {
            const capturedStream = video.captureStream ? video.captureStream() :
                                   video.mozCaptureStream ? video.mozCaptureStream() : null;
            if (capturedStream) {
                startClipRecordingIfNeeded(capturedStream, streamRef?.id);
            } else {
                console.warn('[HLS] captureStream() not available — using canvas fallback for clips');
                // Canvas-based fallback: draw video frames to an offscreen canvas
                try {
                    const offCanvas = document.createElement('canvas');
                    offCanvas.width = video.videoWidth || 1280;
                    offCanvas.height = video.videoHeight || 720;
                    const ctx = offCanvas.getContext('2d');
                    if (!ctx) throw new Error('Unable to create fallback canvas context');
                    const fallbackStream = offCanvas.captureStream(30);

                    // Try to capture audio via captureStream on AudioContext
                    try {
                        const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
                        const source = audioCtx.createMediaElementSource(video);
                        const audioDest = audioCtx.createMediaStreamDestination();
                        source.connect(audioDest);
                        source.connect(audioCtx.destination); // keep audio audible
                        for (const track of audioDest.stream.getAudioTracks()) {
                            fallbackStream.addTrack(track);
                        }
                    } catch (audioErr) {
                        console.warn('[HLS] Audio capture fallback failed:', audioErr.message);
                    }

                    // Periodically draw video onto the offscreen canvas
                    let _canvasDrawInterval = setInterval(() => {
                        if (video.paused || video.ended) return;
                        if (video.videoWidth && video.videoHeight) {
                            offCanvas.width = video.videoWidth;
                            offCanvas.height = video.videoHeight;
                        }
                        ctx.drawImage(video, 0, 0, offCanvas.width, offCanvas.height);
                    }, 33); // ~30fps
                    // Store cleanup ref
                    window._rtmpCanvasDrawInterval = _canvasDrawInterval;

                    startClipRecordingIfNeeded(fallbackStream, streamRef?.id);
                } catch (fallbackErr) {
                    console.warn('[HLS] Canvas fallback also failed:', fallbackErr.message);
                }
            }
        } catch (err) {
            console.warn('[HLS] Clip recording setup failed:', err.message);
        }
    };
    video.addEventListener('playing', _startClipOnPlay);

    // Try HLS first
    if (hlsUrl) {
        // The browser's own HLS player only where hls.js cannot run: an iPhone (no classic MediaSource). 12-10: Chrome
        // answers "maybe" for HLS now (Android for years, desktop since 141), so every Chrome viewer got the native
        // player, which has no retry: on the rig a 20 s network drop left the picture in error 4 for good, while hls.js
        // retries, recovers its media errors and keeps to the live edge.
        if (typeof window.MediaSource !== 'function' && video.canPlayType('application/vnd.apple.mpegurl')) {
            _startNativeHls(hlsUrl, video);
            return;
        }

        // hls.js, loaded now if the page does not have it yet (one start for both; 12-10: the two copies had drifted).
        const start = () => _startHlsJs(hlsUrl, flvUrl, video);
        if (typeof Hls !== 'undefined') { start(); return; }
        _setPlayerStatus({
            protocol: 'hls',
            phase: 'engine',
            title: 'Loading the player',
            detail: 'Fetching the HLS playback engine for this browser.',
            hint: 'If this hangs, a CDN issue or browser extension may be blocking the player script.',
        });
        loadExternalScriptOnce('/js/vendor/hls-1.7.4.min.js').then(start).catch(() => {
            if (flvUrl) tryFlvPlayer(flvUrl, video);
            else showStreamError('HLS.js failed to load');
        });
    } else if (flvUrl) {
        tryFlvPlayer(flvUrl, video);
    }
}

/**
 * HLS through hls.js. A fatal error is not the end (12-10: a phone back from another app had a failed segment load,
 * which destroyed the player and fell to the backup feed at once): a network error reloads, three times with a growing
 * wait; a media error asks hls.js to recover, then to swap the audio codec; only then the HTTP-FLV backup.
 */
function _startHlsJs(hlsUrl, flvUrl, video) {
    const gen = _playerGen;
    const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: true,
        backBufferLength: 30,
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 4,
        maxLiveSyncPlaybackRate: 1.5,
    });
    let netRetries = 0, mediaRecoveries = 0, retryTimer = 0, hlsOnShow = null;
    hls.loadSource(hlsUrl);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
        _setPlayerStatus({
            protocol: 'hls',
            phase: 'buffer',
            title: 'Loading the live feed',
            detail: 'The live playlist loaded. Waiting for enough media to start smoothly.',
            hint: 'If buffering never finishes, the RTMP/HLS relay may not be producing clean segments yet.',
            showDiagnostics: true,
        });
        video.playsInline = true;
        playThenSound(video, () => video.play());
    });
    hls.on(Hls.Events.FRAG_LOADED, () => { netRetries = 0; });
    hls.on(Hls.Events.ERROR, (event, data) => {
        if (!data.fatal || gen !== _playerGen) return;
        _pushPlayerDiagnostic('hls.fatal', `${data.type || 'unknown'}:${data.details || 'unknown'}`);
        // A network error loads again: three times, then the backup feed if there is one; without one it keeps trying
        // (every 30 s at most, and behind another app on the return), never a dead end.
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && (netRetries < 3 || !flvUrl)) {
            const wait = Math.min(30000, 2000 * Math.pow(2, Math.min(netRetries++, 4)));
            console.warn(`[HLS] Network error (${data.details}); loading again in ${wait} ms`);
            clearTimeout(retryTimer);
            const load = () => {
                if (gen !== _playerGen) return;
                if (window.OVPlaybackLife && window.OVPlaybackLife.hidden) { hlsOnShow = load; return; }
                try { hls.startLoad(); } catch { /* */ }
            };
            retryTimer = setTimeout(load, wait);
            return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
            console.warn(`[HLS] Media error (${data.details}); recovering`);
            if (mediaRecoveries++ === 1) { try { hls.swapAudioCodec(); } catch { /* */ } }
            try { hls.recoverMediaError(); } catch { /* */ }
            return;
        }
        console.warn('[HLS] Fatal error, trying HTTP-FLV fallback');
        clearTimeout(retryTimer);
        if (player && player.hls === hls && player._ovLife && window.OVPlaybackLife) window.OVPlaybackLife.detach(player._ovLife);
        hls.destroy();
        if (flvUrl) {
            _setPlayerStatus({
                protocol: 'flv',
                phase: 'transport',
                title: 'Trying the backup feed',
                detail: 'The HLS path failed, so the player is trying the direct live relay instead.',
                hint: 'If this also fails, copy the playback log so we can compare both relay attempts.',
                showDiagnostics: true,
            });
            tryFlvPlayer(flvUrl, video);
        } else showStreamError('HLS stream not available yet. Make sure your RTMP software is streaming.');
    });
    player = { hls, video };
    _attachMediaElementLife('hls', video, {
        // Back at the live edge: hls.js knows where live is; behind it by more than three segments, jump there.
        catchUp: () => {
            const live = hls.liveSyncPosition;
            if (Number.isFinite(live) && video.currentTime < live - 6) { video.currentTime = live; return true; }
            return window.OVPlaybackLife.catchUp(video, 8);
        },
        onShow: () => { const f = hlsOnShow; hlsOnShow = null; if (f) f(); },
        onNetwork: () => { hlsOnShow = null; try { hls.startLoad(); } catch { /* */ } },
        restart: () => {
            const b = video.buffered;
            const ahead = b && b.length ? b.end(b.length - 1) - video.currentTime : 0;
            if (ahead > 1) { try { hls.recoverMediaError(); } catch { /* */ } video.play().catch(() => {}); }
            else { try { hls.stopLoad(); hls.startLoad(-1); } catch { /* */ } }
        },
    });
}

/**
 * The last picture stays over the video until the next one is there: a feed that is built again never shows black.
 * Gone with the first new picture, with another stream, or after a minute.
 */
function _holdLastPicture(video) {
    const box = video.offsetParent;
    if (!box || !video.videoWidth || !video.offsetWidth || video._ovHeld) return;
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    try { c.getContext('2d').drawImage(video, 0, 0); } catch { return; }
    const look = getComputedStyle(video);
    const pct = (n, of) => `${(n / (of || 1)) * 100}%`;
    c.className = 'ov-held-picture';
    c.setAttribute('aria-hidden', 'true');
    Object.assign(c.style, {
        position: 'absolute', pointerEvents: 'none', maxWidth: 'none',
        left: pct(video.offsetLeft, box.clientWidth), top: pct(video.offsetTop, box.clientHeight),
        width: pct(video.offsetWidth, box.clientWidth), height: pct(video.offsetHeight, box.clientHeight),
        objectFit: look.objectFit, objectPosition: look.objectPosition, transform: look.transform,
    });
    const gen = _playerGen;
    const until = Date.now() + 60000;
    const drop = () => { clearInterval(watch); video.removeEventListener('loadeddata', drop); video._ovHeld = null; c.remove(); };
    const watch = setInterval(() => { if (gen !== _playerGen || !video.isConnected || Date.now() > until) drop(); }, 500);
    video.addEventListener('loadeddata', drop);
    video._ovHeld = drop;
    video.after(c);
}

// How long a dropped FLV feed waits before each new try: an update of Live is over in about three seconds, so the first
// tries come quickly; then it grows to 30 s. Each a little different, so a full room does not come back in one moment.
const FLV_WAITS = [400, 1000, 1500, 2000, 4000, 8000, 16000, 30000];

/**
 * HTTP-FLV through flv.js, the backup feed. An error, or an end the server closed properly (an update of Live: flv.js
 * says LOADING_COMPLETE, the browser calls the video ended and pauses it, and nothing else would ever start it again),
 * rebuilds it with a growing wait (FLV_WAITS) and never gives up while the viewer is looking (12-10: an error used to
 * end on "HTTP-FLV playback failed" for good); behind another app it waits for the return. A viewer's own pause stays.
 */
function tryFlvPlayer(flvUrl, video, attempt = 0) {
    _setPlayerStatus({
        protocol: 'flv',
        phase: 'transport',
        title: attempt ? 'Reconnecting the backup feed' : 'Connecting the backup feed',
        detail: 'Opening the backup live relay for browsers that cannot use HLS right now.',
        hint: 'If this stalls, the backup relay may be offline or still starting.',
        showDiagnostics: true,
    });
    const start = () => {
        if (typeof flvjs === 'undefined' || !flvjs.isSupported()) { showStreamError('Your browser does not support FLV playback'); return; }
        const gen = _playerGen;
        const flvPlayer = flvjs.createPlayer(
            { type: 'flv', url: flvUrl, isLive: true },
            {
                enableStashBuffer: false,
                stashInitialSize: 128,
                lazyLoad: false,
                autoCleanupSourceBuffer: true,
                autoCleanupMaxBackwardDuration: 30,
                autoCleanupMinBackwardDuration: 10,
            }
        );
        flvPlayer.attachMediaElement(video);
        let failed = false;
        const dropped = (type, detail, info) => {
            if (failed || gen !== _playerGen) return;
            failed = true;
            _pushPlayerDiagnostic('flv.error', `${type || 'unknown'}:${detail || 'unknown'}:${info ? JSON.stringify(info) : ''}`);
            const wait = Math.round(FLV_WAITS[Math.min(attempt, FLV_WAITS.length - 1)] * (0.85 + Math.random() * 0.3));
            console.warn(`[FLV] ${type || 'error'} (${detail || ''}); rebuilding in ${wait} ms`);
            _setPlayerStatus({
                protocol: 'flv',
                phase: 'reconnect',
                title: 'Reconnecting the backup feed',
                detail: 'The live relay dropped. Trying again automatically.',
                showDiagnostics: true,
            });
            const again = () => {
                if (gen !== _playerGen) return;
                if (window.OVPlaybackLife && window.OVPlaybackLife.hidden) { player._flvRetryOnShow = again; return; }
                _holdLastPicture(video);
                _destroyFlv(flvPlayer);
                tryFlvPlayer(flvUrl, video, attempt + 1);
            };
            setTimeout(again, wait);
        };
        flvPlayer.on?.(flvjs.Events.ERROR, dropped);
        flvPlayer.on?.(flvjs.Events.LOADING_COMPLETE, () => dropped('ended', 'the server closed the feed'));
        flvPlayer.on?.(flvjs.Events.STATISTICS_INFO, () => { if (attempt) attempt = 0; });
        flvPlayer.load();
        _setPlayerStatus({
            protocol: 'flv',
            phase: 'buffer',
            title: 'Loading the backup feed',
            detail: 'The HTTP-FLV relay is connected. Waiting for enough media to start playback.',
            hint: 'If this never starts, the backup relay may not be producing usable frames yet.',
            showDiagnostics: true,
        });
        video.playsInline = true;
        if (viewerWantsPaused()) video.autoplay = false;   // a feed that came back does not play over their pause
        else playThenSound(video, () => flvPlayer.play());
        if (player && player._ovLife && window.OVPlaybackLife) window.OVPlaybackLife.detach(player._ovLife);
        player = { flv: flvPlayer, video };
        const restartFlv = () => {
            if (gen !== _playerGen || failed) return;
            failed = true;
            _holdLastPicture(video);
            _destroyFlv(flvPlayer);
            tryFlvPlayer(flvUrl, video, attempt + 1);
        };
        _attachMediaElementLife('flv', video, {
            // flv.js keeps appending while the element is paused: back in front, jump to just behind the newest media.
            catchUp: () => window.OVPlaybackLife.catchUp(video, 3),
            onShow: () => {
                const f = player && player._flvRetryOnShow;
                if (f) { player._flvRetryOnShow = null; f(); return; }
                // Is media still arriving? A page the phone froze comes back with a connection that sends nothing (the
                // rig, 12-10): it played its buffer out and stood still. 1.5 s after the return the buffer must have
                // grown; if not, a new connection now rather than after the stall.
                const end = () => { const b = video.buffered; return b && b.length ? b.end(b.length - 1) : 0; };
                const before = end();
                setTimeout(() => {
                    if (gen !== _playerGen || failed || document.visibilityState !== 'visible' || viewerWantsPaused()) return;
                    if (end() > before + 0.3) return;
                    console.warn('[FLV] Nothing arrived since the return — a new connection');
                    restartFlv();
                }, 1500);
            },
            // A rebuilt connection is judged from its start (the first one may be slow to begin).
            judgeFromStart: attempt > 0,
            // A connection that went quiet (no error, no data): a new one, at the live edge.
            restart: () => restartFlv(),
        });
    };
    if (typeof flvjs !== 'undefined') start();
    else loadExternalScriptOnce('/js/vendor/flv-1.6.2.min.js').then(start).catch(() => showStreamError('Failed to load FLV player'));
}

function _destroyFlv(f) {
    try { f.pause(); } catch { /* */ }
    try { f.unload(); } catch { /* */ }
    try { f.detachMediaElement(); } catch { /* */ }
    try { f.destroy(); } catch { /* */ }
}

/**
 * The browser's own HLS player (an iPhone), with the recovery it lacks: an error or a dead source reloads the playlist
 * after 2, 4, 8, 16 then 30 s (back to 2 s once it plays), never while the page is behind another app (then on return),
 * and at once when the network comes back.
 */
function _startNativeHls(hlsUrl, video) {
    _setPlayerStatus({
        protocol: 'hls',
        phase: 'buffer',
        title: 'Loading the live feed',
        detail: 'Your browser can play HLS natively. Waiting for the first live segments.',
        hint: 'If this never starts, the HLS relay may not be producing segments yet.',
        showDiagnostics: true,
    });
    video.playsInline = true;
    video.autoplay = true;
    video.muted = true;
    video.src = hlsUrl;
    video.play().catch(() => {
        showUnmuteOverlay(video);
    });
    const me = { native: true, video, _nativeTimer: 0, _nativeAttempt: 0, _nativeOnShow: false };
    player = me;
    const dead = () => !!video.error || video.networkState === 3;   // NETWORK_NO_SOURCE
    const reload = (why) => {
        if (player !== me) return;
        clearTimeout(me._nativeTimer); me._nativeTimer = 0;
        if (window.OVPlaybackLife && window.OVPlaybackLife.hidden) { me._nativeOnShow = true; return; }
        console.log(`[HLS] Native player: loading the live feed again (${why})`);
        video.src = hlsUrl;
        video.load();
        const p = video.play();
        if (p) p.catch(() => { video.muted = true; video.play().catch(() => {}); });
    };
    const onError = () => {
        if (player !== me || me._nativeTimer) return;
        const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(me._nativeAttempt, 4)));
        me._nativeAttempt++;
        console.warn(`[HLS] Native player error ${video.error ? video.error.code : ''}; again in ${delay / 1000} s`);
        me._nativeTimer = setTimeout(() => { me._nativeTimer = 0; reload('after an error'); }, delay);
    };
    const onPlaying = () => { me._nativeAttempt = 0; };
    video.addEventListener('error', onError);
    video.addEventListener('playing', onPlaying);
    me._nativeOff = () => {
        clearTimeout(me._nativeTimer); me._nativeTimer = 0;
        video.removeEventListener('error', onError);
        video.removeEventListener('playing', onPlaying);
    };
    _attachMediaElementLife('hls-native', video, {
        onShow: () => { if (me._nativeOnShow || dead()) { me._nativeOnShow = false; reload('back in front'); } },
        onNetwork: () => { if (dead()) reload('the network came back'); },
        restart: () => reload('the picture stood still'),
    });
}

/**
 * The page-life adapter for a method that plays in the <video> element (HLS, native HLS, HTTP-FLV): the browser keeps
 * audible media playing behind other apps; back in front it plays again if the browser paused it (a muted video is
 * paused behind other apps) and goes back to the live edge, so the return is never minutes behind. `extra` may give
 * catchUp() and onShow()/onNetwork() of the method's own.
 */
function _attachMediaElementLife(kind, video, extra = {}) {
    if (!window.OVPlaybackLife || !player) return;
    const owner = player;
    const catchUp = extra.catchUp || (() => {
        // Native HLS: the seekable range's end is live.
        try {
            const sk = video.seekable;
            if (sk && sk.length) { const end = sk.end(sk.length - 1); if (end - video.currentTime > 8) { video.currentTime = end - 3; return true; } }
        } catch { /* */ }
        return false;
    });
    const resume = (why) => {
        if (player !== owner) return;
        if (extra.onShow) { try { extra.onShow(); } catch { /* */ } }
        if (player !== owner) return;   // onShow may have rebuilt the session
        if (viewerWantsPaused() || !dvrState.isLive) return;
        if (catchUp()) console.log(`[Player] Back at the live edge (${why})`);
        if (video.paused && !video.ended) {
            const p = video.play();
            if (p) p.catch(() => { video.muted = true; video.play().catch(() => {}); if (typeof showUnmuteOverlay === 'function') showUnmuteOverlay(video); });
        }
    };
    const life = {
        kind,
        media: video,
        audible: () => !video.paused && !video.muted && video.volume > 0,
        onHide: () => {},
        onShow: (away) => { owner._ovFastUntil = Date.now() + 10000; resume(`back in front after ${Math.round(away / 1000)} s`); },
        onNetwork: () => { owner._ovFastUntil = Date.now() + 10000; if (extra.onNetwork) { try { extra.onNetwork(); } catch { /* */ } } resume('the network came back'); },
        play: () => { setViewerPausedIntent(false); resume('play from the phone\'s controls'); if (video.paused) video.play().catch(() => {}); },
        pause: () => { setViewerPausedIntent(true); video.pause(); },
    };
    owner._ovLife = life;
    window.OVPlaybackLife.attach(life);
    // A picture that stands still (12-10, the rig: HTTP-FLV back from a frozen page played its buffer out and stopped,
    // with no error; HLS and FLV had no watchdog at all, only WebRTC did). While the page is in front, the video is not
    // paused and it is live, no progress for 5 s starts the feed again the method's own way (extra.restart); still
    // stuck, the next try waits longer (5, 10 … 25 s).
    if (extra.restart) {
        let lastT = -1, stillSince = 0, tries = 0, moved = !!extra.judgeFromStart;
        owner._ovStillWatch = setInterval(() => {
            if (player !== owner) { clearInterval(owner._ovStillWatch); owner._ovStillWatch = 0; return; }
            const t = video.currentTime;
            // Judged only once the picture has moved: a first connection that is slow is the method's own start-up.
            if (!moved || document.visibilityState !== 'visible' || video.paused || viewerWantsPaused() || !dvrState.isLive || t !== lastT) {
                if (t !== lastT && lastT >= 0 && !video.paused) { tries = 0; moved = true; }
                lastT = t; stillSince = 0;
                return;
            }
            const now = Date.now();
            if (!stillSince) { stillSince = now; return; }
            // Just back in front (or the network just back), a stall is a dead connection: 2 s, not 5.
            const limit = now < (owner._ovFastUntil || 0) && !tries ? 2000 : 5000 * Math.min(1 + tries, 5);
            if (now - stillSince < limit) return;
            stillSince = 0;
            tries++;
            console.warn(`[Player] ${kind}: the picture stood still — starting the feed again (try ${tries})`);
            try { extra.restart(tries); } catch (e) { console.warn('[Player] restart failed:', e && e.message); }
        }, 1000);
    }
}

/* ── DVR (Live Stream Seeking via Server-Side VOD) ───────────── */

/**
 * Initialize DVR capability for a live stream.
 * Checks if a server-side VOD recording exists, then enables seeking.
 */
async function initDVR(stream) {
    destroyDVR();
    const streamId = stream.id;
    dvrState.epoch = (Number(dvrState.epoch) || 0) + 1;
    dvrState.playerGen = typeof _playerGen === 'number' ? _playerGen : null;
    dvrState.streamId = streamId;
    try { if (localStorage.getItem('ov_dvr_landing') === '1') loadExternalScriptOnce('/js/dvr-landing.js').catch(() => {}); } catch { /* */ }
    // The stream start is a server fact, never the browser clock: when the stream object has none, ?t=<ISO> and the
    // share link wait for the stream history's verified started_at (see _pollDvrParts).
    let startedAt = stream.started_at;
    let startMs = 0;
    if (startedAt) {
        if (typeof startedAt === 'string' && !startedAt.includes('T')) startedAt = startedAt.replace(' ', 'T') + 'Z';
        const ms = new Date(startedAt).getTime();
        if (Number.isFinite(ms) && ms > 0) startMs = ms;
    }
    dvrState.streamStartTime = startMs;
    dvrState.clockChecked = startMs > 0;
    dvrState.clockUnavailable = false;
    dvrState.momentUnavailable = null;

    // A wall-clock moment in the page's own address (plan-dvr §1): ?t=2026-12-17T07:40:12Z or ?t=-90s. Applied when the
    // bar has readings to land in (pollDVR/updateDVRUI call _dvrApplyLinkSeek).
    dvrState.linkSeek = null; dvrState.linkSeekTarget = null; dvrState.linkSeekDone = false; dvrState.linkSeekProbeAt = 0; dvrState.linkSeekClockProbeAt = 0; dvrState.linkSeekLiveProbeAt = 0; dvrState.linkSeekUnavailable = false;
    try {
        const t = typeof location !== 'undefined' && new URLSearchParams(location.search).get('t');
        if (t) dvrState.linkSeek = t;
    } catch { /* */ }

    // Delay first check — give the broadcaster time to upload initial chunks
    dvrState.pollTimer = setTimeout(() => pollDVR(streamId), 5000);
}

/**
 * Poll the server for live VOD info and update DVR state.
 */
async function pollDVR(streamId) {
    const epoch = dvrState.epoch;
    const gen = typeof _playerGen === 'number' ? _playerGen : null;
    const alive = () => (dvrState.streamId === undefined || dvrState.streamId === streamId)
        && (dvrState.epoch === undefined || dvrState.epoch === epoch)
        && (gen == null || typeof _playerGen !== 'number' || _playerGen === gen);
    let recording = false;
    try {
        const data = await api(`/vods/stream/${streamId}/live`);
        if (!alive()) return;
        if (data && data.vod) {
            recording = true;
            const vod = data.vod;
            dvrState.vodId = vod.id;
            if (vod.file_path) {
                dvrState.vodFile = `/api/vods/${Number(vod.id)}/file`;
                dvrState.fileVod = vod.id;
            }

            // Fetch live-info for seekable status and duration
            try {
                const info = await api(`/vods/${vod.id}/live-info`);
                if (!alive()) return;
                dvrState.duration = info.duration || 0;
                dvrState.seekable = info.seekable || false;
                const hlsUrl = typeof info.dvr_hls === 'string' && /^https:\/\//.test(info.dvr_hls) ? info.dvr_hls : null;
                if (hlsUrl !== dvrState.hlsUrl) dvrState.recorded = null;   // another recording part: its playlist starts again
                dvrState.hlsUrl = hlsUrl;
                dvrState.hlsVod = vod.id;
                // The bar may only offer what the playlist really has (its own total), not the recording's wall clock.
                if (hlsUrl) await _probeDvrPlaylist();
                if (!alive()) return;
                const framesUrl = _dvrFramesUrl(info.frames_url, vod.id);
                // Another recording part (or another index): every picture state of the old one goes, even
                // where the index URL reads the same, so no still of the previous part can be painted.
                if (framesUrl !== dvrState.framesUrl || String(vod.id) !== String(dvrState.framesVod)) {
                    dvrState.framesUrl = framesUrl;
                    dvrState.framesVod = vod.id;
                    dvrState.frames = null;
                    dvrState.ranges = null;
                    dvrState.gaps = null;
                    dvrState.framesPreloaded = new Set();
                    dvrState.framesImages = new Map();
                    dvrState.framesRetry = null;
                    dvrState.framesReadAt = 0;
                    if (framesUrl) _loadDvrFrames();
                } else if (framesUrl && _dvrFramesRetrySpent() && Date.now() - dvrState.framesReadAt >= 19000) {
                    // Refresh the same snapshot on the existing 20 s DVR poll, and so ask again after the retries ran out:
                    // an answer with no pictures yet (pending) is never kept for the whole visit.
                    _loadDvrFrames();
                }
                if (typeof _updateDvrMarkerFeed === 'function') _updateDvrMarkerFeed(_dvrMarkerFeedFromInfo(info));
            } catch {
                if (!alive()) return;
                if (typeof _updateDvrMarkerFeed === 'function') _updateDvrMarkerFeed(null);
            }

        }
    } catch {
        // No live VOD yet — normal for first ~30-60s
        if (alive() && typeof _updateDvrMarkerFeed === 'function') _updateDvrMarkerFeed(null);
    }
    if (!alive()) return;
    if (recording) await _pollDvrParts(streamId);   // an ended stream (its live recording a 404) asks nothing more
    if (!alive()) return;
    // Show DVR controls when we have a seekable copy (or the recording's own playlist), or earlier parts to rewind into
    if ((dvrState.seekable && (dvrState.vodFile || dvrState.hlsUrl)) || dvrState.earlier.length) {
        dvrState.active = true;
        showDVRControls();
        if (dvrState.linkSeek != null) _dvrApplyLinkSeek();
        // The stream's recording is playing: the Share button now shares that recording's page.
        try { window.dispatchEvent(new CustomEvent('ov-live:dvr-ready')); } catch (_) { /* the page may be gone */ }
    }

    // Continue polling every 20s
    if (alive()) dvrState.pollTimer = setTimeout(() => pollDVR(streamId), 20000);
}

/**
 * The stream's recording parts (its history): every part before the recording one stays on the bar, and where the
 * recording one starts. A part can be played when the history gave a URL for it and its end is known: the history's
 * own, or the length of its finished recording. Nothing is guessed: a part with no URL for this viewer, or whose end
 * cannot be verified, is on the bar with nothing to play.
 */
async function _pollDvrParts(streamId) {
    const epoch = dvrState.epoch;
    const gen = typeof _playerGen === 'number' ? _playerGen : null;
    const alive = () => (dvrState.streamId === undefined || dvrState.streamId === streamId)
        && (dvrState.epoch === undefined || dvrState.epoch === epoch)
        && (gen == null || typeof _playerGen !== 'number' || _playerGen === gen);
    let h = null;
    // The slot's name (?slot=): a named unlisted stream's history answers only a read that names it.
    const sd = typeof currentStreamData !== 'undefined' ? currentStreamData : null;
    const ask = sd && Number(sd.id) === Number(streamId) && sd.managed_stream_slug ? `?slot=${encodeURIComponent(sd.managed_stream_slug)}` : '';
    try { h = await api(`/streams/${streamId}/history${ask}`); } catch { return; }
    if (!alive()) return;
    const parts = Array.isArray(h && h.parts) ? h.parts.filter((p) => Number.isFinite(p.at)) : [];
    // The server's stream start (its verified wall clock) and elapsed clock; never the browser's start estimate.
    if (h) {
        const rawStart = h.started_at;
        let serverStart = 0;
        if (rawStart) {
            const s = String(rawStart);
            const ms = Date.parse(/^\d{4}-\d{2}-\d{2} /.test(s) ? `${s.replace(' ', 'T')}Z` : s);
            if (Number.isFinite(ms) && ms > 0) serverStart = ms;
        }
        if (serverStart) {
            dvrState.streamStartTime = serverStart;
            dvrState.clockUnavailable = false;
            if (!dvrState.linkSeekUnavailable) dvrState.momentUnavailable = null;
        }
        dvrState.clockChecked = true;
        if (!(Number(dvrState.streamStartTime) > 0)) dvrState.clockUnavailable = true;
    }
    // The stream's own clock (seconds since it started), so the bar's live edge does not rest on the viewer's.
    if (h && Number.isFinite(h.now_sec)) { dvrState.serverNow = h.now_sec; dvrState.serverNowAt = Date.now(); }
    const rec = parts.find((p) => p.recording) || null;
    dvrState.activeAt = rec ? rec.at : null;
    dvrState.activeVod = rec ? rec.vod_id : null;
    const before = rec ? parts.filter((p) => !p.recording && p.at < rec.at) : [];
    const earlier = await Promise.all(before.map(async (p) => {
        const src = typeof p.src === 'string' && /^https:\/\//.test(p.src) ? p.src : null;
        let end = Number.isFinite(p.end) && p.end > p.at + 1 ? Math.min(p.end, rec.at) : null;
        if (src && end == null) {
            end = dvrState.partEnds[p.vod_id] ?? await _dvrPartEnd(p.vod_id, p.at, rec.at);
            if (!alive()) return null;
            if (end != null) dvrState.partEnds[p.vod_id] = end;
        }
        return { vodId: p.vod_id || null, at: p.at, end, src, hls: !!(src && p.hls), playable: !!(src && end != null) };
    }));
    if (!alive()) return;
    dvrState.earlier = earlier.filter(Boolean);
}

/**
 * Where a finished part ends, from the length of its own recording (GET /api/vods/:id/live-info, which answers 404 for
 * a recording this viewer may not see): only a recording that is no longer being written, with a length, whose end
 * falls before the recording part starts. Anything else is not an end: null.
 */
async function _dvrPartEnd(vodId, at, before) {
    if (!vodId) return null;
    try {
        const info = await api(`/vods/${vodId}/live-info`);
        const length = Number(info && info.duration);
        if (!info || info.isRecording || !Number.isFinite(length) || length <= 1) return null;
        const end = at + length;
        return end <= before ? end : null;
    } catch { return null; }
}

/**
 * How many seconds of the recording part can be played now: its DVR playlist's own total. (Media's `duration` is the
 * recording's wall clock, which runs ahead of the playlist: by a segment, or by everything once the playlist has stopped
 * growing.) While the playlist itself is playing, hls.js's last read of it is the freshest number there is.
 */
function _dvrRecorded() {
    if (dvrState.hlsUrl) {
        const hls = dvrState.dvrHls;
        const details = hls && hls.levels && hls.levels[0] && hls.levels[0].details;
        if (dvrState.dvrSrc === dvrState.hlsUrl && details && details.totalduration > 0) return details.totalduration;
        // Nothing has been read from the playlist yet (its first probe failed, or is on its way): the bar may not
        // offer the recorder's wall clock as if the playlist had it.
        return dvrState.recorded != null ? dvrState.recorded : 0;
    }
    return dvrState.duration;
}

/** Read the recording's DVR playlist for its own total (Media serves it CORS-open and never cached). */
async function _probeDvrPlaylist() {
    const url = dvrState.hlsUrl;
    if (!url) return;
    const epoch = dvrState.epoch;
    const streamId = dvrState.streamId;
    const gen = typeof _playerGen === 'number' ? _playerGen : null;
    const alive = () => dvrState.hlsUrl === url
        && (streamId === undefined || dvrState.streamId === streamId)
        && (dvrState.epoch === undefined || dvrState.epoch === epoch)
        && (gen == null || typeof _playerGen !== 'number' || _playerGen === gen);
    try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok || !alive()) return;   // the recording rolled to another part or the page moved to another stream
        const p = OVDvrTime.playlist(await res.text());
        if (p.total > 0 && alive()) dvrState.recorded = p.total;
    } catch { /* the last measurement stands */ }
}

/** The stream's raw live edge in stream seconds: the server's clock when the history gave it, else the uptime's. */
function _dvrLiveEdge(now = Date.now()) {
    return dvrState.serverNow != null
        ? dvrState.serverNow + Math.max(0, (now - dvrState.serverNowAt) / 1000)
        : getLiveStreamElapsedSeconds();
}

/**
 * The bar's time model (public/js/dvr-time.js): the parts, the recording's start and playable end, the raw live edge
 * (every decision), and the display edge the bar is drawn and pressed on (#1623: a poll's re-anchor does not jump it).
 */
function _dvrModel() {
    const now = Date.now();
    const raw = _dvrLiveEdge(now);
    const edge = (dvrState._edgeTracker ||= OVDvrTime.edgeTracker());
    return OVDvrTime.model({
        parts: dvrState.earlier,
        recordingStart: dvrState.activeAt != null ? dvrState.activeAt : 0,
        recorded: _dvrRecorded(),
        liveEdge: raw,
        displayEdge: edge(raw, { key: `${dvrState.epoch}:${dvrState.streamId}`, server: dvrState.serverNow != null, now: dvrState.serverNowAt, t: now }).smooth,
    });
}

/**
 * Where on the bar (0–1) the part a seek can land in ends: the recording's own end, or the bar's end when the recording
 * is within a few seconds of live (those last seconds are live for the viewer).
 */
function _dvrLandable(m) { return m.gap > OVDvrTime.LIVE_SLACK ? m.pending : 1; }

/**
 * The bar's span in seconds: from the earliest moment there is anything for to the live edge, in stream time.
 * → { start, total } (start in stream seconds).
 */
function _dvrSpan() {
    const m = _dvrModel();
    return { start: m.start, total: m.total };
}

/** Where the rewound video is on the bar, in seconds from its start. */
function _dvrBarTime(video) {
    const m = _dvrModel();
    return m.at(dvrState.playingPart, video ? video.currentTime : 0) - m.start;
}

/**
 * Is there anything to play the recording part with? Its playlist when it has one, and then only once its own total has
 * been read (its file is what a playlist that fails falls back to, not a second answer); else its file.
 */
function _dvrRecordingReady() {
    if (!dvrState.seekable) return false;
    if (dvrState.hlsUrl) return _dvrRecorded() > 0;
    return !!dvrState.vodFile;
}

/** Go where the model resolves a moment to: the recording part, the earlier part that holds it, or live. */
function _dvrGo(m, r) {
    if (r.toLive) return jumpToLive();
    if (!r.partRef && !_dvrRecordingReady()) {
        // Nothing to play the recording part with yet (its file or playlist is not there): the newest moment of the
        // part before it, instead of a picture with nothing behind it.
        const last = m.parts[m.parts.length - 1];
        if (!last || OVDvrTime.samePart(last.ref, dvrState.playingPart)) return;
        return switchToDVR(Math.max(0, last.end - last.at - OVDvrTime.END_MARGIN), last.ref);
    }
    switchToDVR(r.local, r.partRef || null);
}

/** Where each seek's first frame lands (MEDIA-04): /js/dvr-landing.js, loaded only with localStorage ov_dvr_landing=1. */
function _dvrArmLanding(video, part, local) { if (typeof OVDvrLanding === 'object') OVDvrLanding.arm(video, part, local); }
function _dvrCancelLanding() { if (typeof OVDvrLanding === 'object') OVDvrLanding.cancel(); }

/** Seek to a point of the bar (seconds from its start): the recording part, the earlier part that holds it, or live. */
function _dvrSeekBar(barTime) {
    const m = _dvrModel();
    _dvrGo(m, m.resolve(m.start + Math.max(0, Math.min(barTime, m.total))));
}

/** Stream seconds a ?t= deep link names, or null when malformed/unusable. */
function _dvrLinkSeekTarget(raw) {
    if (raw == null) return null;
    return OVDvrTime.parseSeek(raw, { streamStartMs: dvrState.streamStartTime, liveSec: _dvrLiveEdge() });
}

/**
 * Land on the moment the page was opened with (?t=<ISO> or ?t=-90s), once the bar has readings. A moment the recording
 * has not reached yet waits (its playlist is re-read at most every 1.5 s) instead of landing somewhere earlier.
 */
function _dvrApplyLinkSeek() {
    if (!dvrState.active || dvrState.linkSeek == null || dvrState.linkSeekDone) return;
    const raw = String(dvrState.linkSeek).trim();
    const needsClock = /^\d{4}-\d{2}-\d{2}T/.test(raw);
    const needsLiveClock = /^-(\d+(?:\.\d+)?)([smh])$/i.test(raw) && dvrState.serverNow == null;
    if (needsLiveClock) {
        // A relative moment needs the server's own live edge (now_sec), never the viewer's skewed clock or the short
        // clip fallback: stay pending until the stream history provides it.
        dvrState.linkSeekClockProbeAt = dvrState.linkSeekClockProbeAt || 0;
        if (typeof _pollDvrParts === 'function' && dvrState.streamId && Date.now() - dvrState.linkSeekClockProbeAt > 1500) {
            dvrState.linkSeekClockProbeAt = Date.now();
            _pollDvrParts(dvrState.streamId).then(() => { if (dvrState.active && !dvrState.linkSeekDone) _dvrApplyLinkSeek(); }).catch(() => {});
        }
        return;
    }
    if (needsClock && !(Number(dvrState.streamStartTime) > 0)) {
        // An ISO moment needs the verified server stream start: wait for stream history instead of guessing from the
        // browser clock; only when the server says there is no start is the moment explicitly unavailable.
        if (!dvrState.clockChecked && !dvrState.clockUnavailable) {
            dvrState.linkSeekClockProbeAt = dvrState.linkSeekClockProbeAt || 0;
            if (typeof _pollDvrParts === 'function' && dvrState.streamId && Date.now() - dvrState.linkSeekClockProbeAt > 1500) {
                dvrState.linkSeekClockProbeAt = Date.now();
                _pollDvrParts(dvrState.streamId).then(() => { if (dvrState.active && !dvrState.linkSeekDone) _dvrApplyLinkSeek(); }).catch(() => {});
            }
            return;
        }
        dvrState.linkSeekDone = true;
        dvrState.linkSeekUnavailable = true;
        dvrState.momentUnavailable = 'This shared moment is unavailable: the stream start time is unknown.';
        if (typeof _dvrSyncShareButton === 'function') _dvrSyncShareButton();
        if (typeof toast === 'function') toast(dvrState.momentUnavailable, 'info');
        return;
    }
    // Freeze the target on the first authoritative clock: a relative moment must not keep moving with the live edge
    // while the recording catches up.
    if (dvrState.linkSeekTarget == null) {
        const resolved = _dvrLinkSeekTarget(dvrState.linkSeek);
        if (resolved == null) { dvrState.linkSeekDone = true; return; }
        dvrState.linkSeekTarget = resolved;
    }
    const target = Number(dvrState.linkSeekTarget);
    const m = _dvrModel();
    if (target > m.live) {
        // A future ISO moment is not in the stream yet: keep it pending until the server's live edge reaches it
        // (never turn an unavailable future timestamp into Go Live).
        dvrState.linkSeekLiveProbeAt = dvrState.linkSeekLiveProbeAt || 0;
        if (typeof _pollDvrParts === 'function' && dvrState.streamId && Date.now() - dvrState.linkSeekLiveProbeAt > 1500) {
            dvrState.linkSeekLiveProbeAt = Date.now();
            _pollDvrParts(dvrState.streamId).then(() => { if (dvrState.active && !dvrState.linkSeekDone) _dvrApplyLinkSeek(); }).catch(() => {});
        }
        return;
    }
    if (target >= m.dvrEnd) {
        // The stream has reached the moment, but the recording has not yet: wait for it to enter the playable window
        // (dvrEnd is exclusive, so a timestamp exactly there still has to wait instead of resolving as Go Live).
        dvrState.linkSeekProbeAt = dvrState.linkSeekProbeAt || 0;
        if (dvrState.hlsUrl && Date.now() - dvrState.linkSeekProbeAt > 1500) {
            dvrState.linkSeekProbeAt = Date.now();
            _probeDvrPlaylist().then(() => { if (dvrState.active && !dvrState.linkSeekDone) _dvrApplyLinkSeek(); }).catch(() => {});
        }
        return;
    }
    const at = Math.max(m.start, Math.min(m.live, target));
    dvrState.linkSeekDone = true;
    _dvrSeekBar(at - m.start);
}

/** The wall-clock moment (epoch ms) the picture is showing: the live edge while live, the rewound stream time otherwise. */
function _dvrMomentMs() {
    const start = Number(dvrState.streamStartTime) || 0;
    if (!start || dvrState.serverNow == null) return null;   // wait for the server's verified clock, never the browser's
    let streamSec;
    if (dvrState.isLive) streamSec = _dvrLiveEdge();
    else {
        const video = document.getElementById('video-element');
        if (!video) return null;
        streamSec = _dvrModel().at(dvrState.playingPart, video.currentTime);
    }
    return start + Math.max(0, Number(streamSec) || 0) * 1000;
}

function _dvrLegacyCopy(text) {
    try {
        if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return false;
        const ta = document.createElement('textarea');
        ta.value = text; ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta); ta.select();
        const ok = !!(document.execCommand && document.execCommand('copy'));
        if (ta.remove) ta.remove();
        return ok;
    } catch { return false; }
}

function _dvrCopyText(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        return navigator.clipboard.writeText(text).then(() => true, () => _dvrLegacyCopy(text));
    }
    return Promise.resolve(_dvrLegacyCopy(text));
}

/** Keep the share button explicit while the verified stream start (and so a wall-clock link) is unavailable. */
function _dvrSyncShareButton() {
    const btn = document.getElementById('dvr-share-btn');
    if (!btn) return;
    // Its title and label are written only when they change: the bar runs once a second, and a write of the same words
    // still wakes every observer of the page.
    const label = (words) => {
        if (btn.title !== words) btn.title = words;
        if (typeof btn.getAttribute !== 'function' || btn.getAttribute('aria-label') !== words) btn.setAttribute('aria-label', words);
    };
    if (Number(dvrState.streamStartTime) > 0 && dvrState.serverNow != null) {
        const copied = !!(btn.classList && typeof btn.classList.contains === 'function' && btn.classList.contains('is-copied'));
        if (btn.disabled !== false) btn.disabled = false;
        if (btn.classList && typeof btn.classList.remove === 'function' && (typeof btn.classList.contains !== 'function' || btn.classList.contains('is-unavailable'))) btn.classList.remove('is-unavailable');
        dvrState.momentUnavailable = null;
        if (!copied) label('Copy link to this moment');
    } else {
        const why = Number(dvrState.streamStartTime) > 0
            ? 'Moment link unavailable: the stream clock is not verified yet.'
            : 'Moment link unavailable: the stream start time is unknown.';
        dvrState.momentUnavailable = why;
        if (btn.disabled !== true) btn.disabled = true;
        if (btn.classList && typeof btn.classList.add === 'function' && (typeof btn.classList.contains !== 'function' || !btn.classList.contains('is-unavailable'))) btn.classList.add('is-unavailable');
        label(why);
    }
}

/** Share at this moment: copy the channel page URL with this moment's wall-clock ?t=<ISO> (plan-dvr §1 & §4). */
function _dvrShareMoment(btn) {
    const ms = _dvrMomentMs();
    const href = (typeof location !== 'undefined' && location.href) ? location.href : '';
    const link = ms == null ? null : OVDvrTime.momentLink(href, ms);
    if (!link) {
        const why = Number(dvrState.streamStartTime) > 0
            ? 'Moment link unavailable: the stream clock is not verified yet.'
            : 'Moment link unavailable: the stream start time is unknown.';
        dvrState.momentUnavailable = why;
        if (btn) {
            btn.disabled = true;
            if (btn.classList && typeof btn.classList.add === 'function') btn.classList.add('is-unavailable');
            btn.title = why; btn.setAttribute('aria-label', why);
        }
        if (typeof toast === 'function') toast(why, 'info');
        return Promise.resolve(null);
    }
    dvrState.momentUnavailable = null;
    if (btn) { btn.disabled = false; if (btn.classList && typeof btn.classList.remove === 'function') btn.classList.remove('is-unavailable'); }
    const icon = btn && typeof btn.querySelector === 'function' ? btn.querySelector('i') : null;
    const reset = () => {
        if (!btn) return;
        btn.classList.remove('is-copied');
        if (icon) icon.className = 'fa-solid fa-link';
        btn.title = 'Copy link to this moment'; btn.setAttribute('aria-label', 'Copy link to this moment');
    };
    return _dvrCopyText(link).then((ok) => {
        if (btn) {
            btn.classList.toggle('is-copied', !!ok);
            if (icon) icon.className = ok ? 'fa-solid fa-check' : 'fa-solid fa-link';
            const label = ok ? 'Link copied' : 'Could not copy link';
            btn.title = label; btn.setAttribute('aria-label', ok ? 'Link copied' : 'Copy link to this moment');
            clearTimeout(btn._dvrShareTimer);
            btn._dvrShareTimer = setTimeout(reset, 1800);
        }
        return ok ? link : null;
    });
}

/** Move the rewound video by `delta` seconds: within what it is playing, or on to the part that holds the new time. */
function _dvrNudge(video, delta) {
    const m = _dvrModel();
    const playing = dvrState.playingPart || null;
    const r = m.resolve(m.at(playing, video.currentTime) + delta);
    if (r.toLive) return jumpToLive();
    if (OVDvrTime.samePart(r.partRef, playing)) { _dvrArmLanding(video, playing, r.local); video.currentTime = r.local; updateDVRUI(); return; }
    _dvrGo(m, r);
}

/** Five seconds on from where the rewound video is: within what the recording has, or back to live past its end. */
function _dvrForward(video) {
    const m = _dvrModel();
    if (m.resolve(_dvrBarTime(video) + m.start + 5).pending) return jumpToLive();
    _dvrNudge(video, 5);
}

/**
 * Show the DVR progress bar and related controls.
 */
function showDVRControls() {
    const wrap = document.getElementById('dvr-progress-wrap');
    const timeEl = document.getElementById('dvr-time-display');
    const liveBtn = document.getElementById('dvr-live-btn');
    const shareBtn = document.getElementById('dvr-share-btn');

    if (wrap) wrap.style.display = '';
    if (timeEl) timeEl.style.display = '';
    if (liveBtn) liveBtn.style.display = '';
    if (shareBtn) { shareBtn.hidden = false; if (typeof _dvrSyncShareButton === 'function') _dvrSyncShareButton(); }

    // Start UI update loop
    if (!dvrState.updateTimer) {
        dvrState.updateTimer = setInterval(() => updateDVRUI({ tick: true }), 1000);
        updateDVRUI();
    }

    setupDVRSeek();
}

function _dvrFmtTime(s) {
    if (!s || isNaN(s) || !isFinite(s)) return '0:00';
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
        : `${m}:${String(sec).padStart(2, '0')}`;
}

/**
 * Whether the player's bar is in front of someone (12-28, a page at rest does nothing): the page in front and the bar's
 * overlay drawn (a pointer over the player, a touch, a key; untouched it fades out), and `el`, when given, laid out (the
 * uptime steps aside on a phone). Without an overlay (a page of its own) the bar counts as seen.
 */
function ovPlayerBarSeen(el) {
    if (typeof document === 'undefined' || document.hidden) return false;
    const overlay = document.getElementById('video-overlay');
    if (el && typeof el.getClientRects === 'function' && !el.getClientRects().length) return false;
    if (!overlay || typeof getComputedStyle !== 'function') return true;
    return overlay.getClientRects().length > 0 && Number(getComputedStyle(overlay).opacity) > 0.01;
}
// The bar shows the moment someone is there: what it holds back while nobody sees it (the clock's seconds, the DVR bar's
// geometry) is written at once on a pointer, a touch or a key on the player (ov-player-bar-wake), not on the next tick.
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    let _ovWakeAt = 0;
    const wake = (e) => {
        const box = e.target && e.target.closest ? e.target.closest('#video-container') : null;
        if (!box || (e.type === 'pointerover' && e.relatedTarget && box.contains(e.relatedTarget))) return;
        const now = Date.now();
        if (e.type === 'pointerover' && now - _ovWakeAt < 250) return;
        _ovWakeAt = now;
        window.dispatchEvent(new CustomEvent('ov-player-bar-wake'));
    };
    for (const t of ['pointerover', 'pointerdown', 'focusin', 'keydown']) document.addEventListener(t, wake, { capture: true, passive: true });
    window.addEventListener('ov-player-bar-wake', () => { if (dvrState.active) updateDVRUI(); });
    // a tab in front again: in the back the bar ran at the minute, so it is brought to the second at once (12-28 review
    // on 3b5678cc: a bar left showing came back with a clock up to a minute old)
    document.addEventListener('visibilitychange', () => { if (!document.hidden) window.dispatchEvent(new CustomEvent('ov-player-bar-wake')); });
}

/**
 * Update the DVR progress bar and time display. The once-a-second tick ({ tick: true }) writes only what changed, and
 * leaves the bar's geometry, its label and its highlights alone while nobody sees the bar (ovPlayerBarSeen); a call of
 * any other kind (a seek, a wake, a new part) draws all of it.
 */
function updateDVRUI(opts) {
    if (!dvrState.active) return;
    if (dvrState.linkSeek != null && !dvrState.linkSeekDone) _dvrApplyLinkSeek();
    if (typeof _dvrSyncShareButton === 'function') _dvrSyncShareButton();

    const fill = document.getElementById('dvr-progress-fill');
    const pending = document.getElementById('dvr-progress-pending');
    const timeEl = document.getElementById('dvr-time-display');
    const container = document.getElementById('video-container');
    const m = _dvrModel();
    const landable = _dvrLandable(m);
    const seen = !(opts && opts.tick) || dvrState.seeking || ovPlayerBarSeen();
    // A write of what is already there is skipped (the browser reads a length back in its own words, so the last write
    // and its reading are kept: anything else that wrote the property since is written over again).
    const _dvrPct = (f) => (f * 100) + '%';
    const _dvrPut = (el, prop, value) => {
        if (!el) return;
        const last = el._ovPut || (el._ovPut = {});
        if (last[prop] && last[prop][0] === value && last[prop][1] === el.style[prop]) return;
        el.style[prop] = value;
        last[prop] = [value, el.style[prop]];
    };
    const _dvrHide = (el, hidden) => { if (el && el.hidden !== hidden) el.hidden = hidden; };

    // The part the recording does not have yet (its playlist's end → the live edge): drawn apart, never landed in.
    if (pending) {
        const was = pending.hidden;
        _dvrHide(pending, landable >= 0.999);
        if ((seen || was) && !pending.hidden) {   // it appears where it belongs, then follows only while seen
            _dvrPut(pending, 'left', _dvrPct(landable));
            _dvrPut(pending, 'width', _dvrPct(1 - landable));
        }
    }

    // The stretches with nothing to play (a part that cannot be played): drawn apart from the fill, never hit.
    const missing = document.getElementById('dvr-progress-missing');
    if (missing) {
        const holes = m.unavailable;
        while (missing.children.length < holes.length) missing.appendChild(document.createElement('div'));
        for (let i = 0; i < missing.children.length; i++) {
            const el = missing.children[i];
            const hole = holes[i];
            _dvrHide(el, !hole);
            if (!hole || !seen) continue;
            _dvrPut(el, 'left', _dvrPct(hole.from));
            _dvrPut(el, 'width', _dvrPct(hole.to - hole.from));
        }
        _dvrHide(missing, !holes.length);
    }

    if (dvrState.isLive) {
        // At the live edge the bar shows no time of its own: the uptime beside it is the one clock. This read the DVR
        // buffer's length, which trails the stream by a segment or more ("1:30:00 [LIVE]" next to "1:30:17").
        if (fill && !dvrState.seeking) _dvrPut(fill, 'width', '100%');   // while a press is held the thumb is where the pointer put it
        if (timeEl) { _dvrHide(timeEl, true); if (timeEl.textContent) timeEl.textContent = ''; }
        if (container && container.classList.contains?.('dvr-rewound') !== false) container.classList.remove('dvr-rewound');
    } else {
        // Rewound: how far behind live, with the position in the stream as its title
        const video = document.getElementById('video-element');
        if (seen && video && m.total > 0 && !dvrState.seeking) {
            const at = m.at(dvrState.playingPart, video.currentTime);
            if (fill) _dvrPut(fill, 'width', Math.min(m.fraction(at) * 100, 100) + '%');
            if (timeEl) {
                _dvrHide(timeEl, false);
                const words = `\u2212${_dvrFmtTime(m.live - at)}`, title = `${_dvrFmtTime(at)} of ${_dvrFmtTime(m.live)}; behind live`;
                if (timeEl.textContent !== words) timeEl.textContent = words;
                if (timeEl.title !== title) timeEl.title = title;
            }
        }
        if (container && container.classList.contains?.('dvr-rewound') !== true) container.classList.add('dvr-rewound');
    }
    _dvrGapPaint();
    if (seen && typeof _dvrMarkersPaint === 'function') _dvrMarkersPaint(m);
}

/**
 * Hover previews over the DVR bar (M24): frames from the recording's Media object, resolved by
 * ov-timeline's frameFor/frameUrlFor (loaded lazily; until the pin or the index lands, the preview
 * shows the time on the quiet glyph). This layer only paints: the bar's own mapping above is
 * untouched (X5's seek fix swaps the bar itself; this rides along).
 */

/**
 * The hover-preview frames index URL: Live's same-origin answer for one
 * recording part (/api/streams/<id>/dvr-frames/<vod>, kept from the stream's
 * own thumbnails; only the part being played, vodId), or — from before — any
 * credentialless https URL (Media's object timeline). Anything else is
 * ignored: the bar stays time-only.
 */
function _dvrFramesUrl(raw, vodId) {
    if (typeof raw !== 'string' || !raw) return null;
    try {
        const u = new URL(raw, window.location.origin);
        if (u.origin === window.location.origin) {
            const m = /^\/api\/streams\/\d+\/dvr-frames\/([A-Za-z0-9_-]{1,64})$/.exec(u.pathname);
            return m && vodId != null && m[1] === String(vodId) && !u.search && !u.hash ? u.href : null;
        }
        return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash ? u.href : null;
    } catch { return null; }
}

/** Elapsed ms on the recording object for a bar position (seconds from the span's start), or null in an earlier part. */
function _dvrObjectElapsedMs(barTimeSec) {
    const span = _dvrSpan();
    const t = span.start + Math.max(0, Math.min(barTimeSec, span.total));
    const base = dvrState.activeAt != null ? dvrState.activeAt : span.start;
    const sec = t - base;
    return sec >= 0 ? sec * 1000 : null;
}

/** The preview cell for an object moment: the 640 px still while paused, else the nearest sheet tile/recent frame. */
function _dvrFramesCell(elapsedMs, paused) {
    const fr = dvrState.frames;
    const OT = window.OpenVibeTimeline;
    if (!fr || !OT || elapsedMs == null) return null;
    // The snapshot's own ranges when Media sent them (a restarted recording is parts with gaps
    // between: a moment in a gap must not resolve to a frame across it); the whole-object span
    // only as the fallback for an older snapshot.
    // Confirmed-empty ranges (the snapshot sent ranges: []) stay empty — the whole-object span is
    // only the fallback for an UNKNOWN snapshot (null), never a licence to resolve across gaps.
    const ranges = Array.isArray(dvrState.ranges) ? dvrState.ranges
        : dvrState.duration > 0 ? [{ from: 0, to: dvrState.duration * 1000 }] : undefined;
    // Confirmed-empty snapshot: ov-timeline's resolver treats [] as unrestricted, so an empty
    // ranges list must short-circuit HERE, before any frame lookup (paused still included).
    if (Array.isArray(dvrState.ranges) && dvrState.ranges.length === 0) return null;
    if (paused && OT.frameUrlFor) {
        const u = OT.frameUrlFor(fr, elapsedMs, ranges);
        if (u) return { url: u, cover: true };
    }
    if (!OT.frameFor) return null;
    const near = OT.frameFor(fr, elapsedMs, ranges);
    if (near) return near;
    // The bar's live end, past the newest still: stills come every ~40 s, so the newest one is often further back than
    // the reach between two stills (and later than the index's last range, read up to 20 s ago). It counts there up to
    // one and a half of the stills' spacing (the index's spacing_ms) back, unless a newer part started in between.
    const spacing = +fr.spacing_ms;
    if (!(spacing > 0)) return null;
    let newest = -Infinity;
    for (const sh of fr.sheets || []) for (const t of (sh && sh.url && sh.tiles) || []) if (+t.at_ms > newest) newest = +t.at_ms;
    for (const f of fr.recent || []) if (f && f.url && +f.at_ms > newest) newest = +f.at_ms;
    if (!(elapsedMs >= newest) || elapsedMs - newest > spacing * 1.5) return null;
    if ((ranges || []).some((r) => r.from > newest && r.from <= elapsedMs)) return null;
    return OT.frameFor(fr, newest, ranges);
}

/** Preload the sheets around a moment (and recent frames in reach) once each: hovering never waits or storms. */
function _dvrPreloadFrames(elapsedMs) {
    const fr = dvrState.frames;
    if (!fr || !dvrState.framesPreloaded) return;
    const seen = dvrState.framesPreloaded;
    const load = (u) => { if (u && !seen.has(u)) { seen.add(u); _dvrFrameImage(u); } };
    const sheets = (fr.sheets || []).filter((sh) => sh && sh.url);
    if (sheets.length) {
        let idx = sheets.findIndex((sh) => elapsedMs >= +sh.from_ms && elapsedMs <= +sh.to_ms);
        if (idx < 0) {
            let bd = Infinity; idx = 0;
            sheets.forEach((sh, i) => { const d = Math.abs((+sh.from_ms + +sh.to_ms) / 2 - elapsedMs); if (d < bd) { bd = d; idx = i; } });
        }
        [idx - 1, idx, idx + 1].forEach((j) => { if (sheets[j]) load(sheets[j].url); });
    }
    const maxD = Number.isFinite(+fr.max_distance_ms) ? +fr.max_distance_ms : 10000;
    (fr.recent || []).forEach((f) => { if (f && f.url && Math.abs(+f.at_ms - elapsedMs) <= maxD) load(f.url); });
}

/**
 * Whether a hover picture really shows: 'ok' once it loaded, 'failed' when it did not (a 404, a
 * recent tile already pressed into a sheet, a broken file), 'loading' until then. The preview
 * paints only 'ok', so a missing picture never leaves an empty dark box beside the time; the
 * answer repaints the preview still open.
 */
function _dvrFrameImage(url) {
    const known = dvrState.framesImages || (dvrState.framesImages = new Map());
    const st = known.get(url);
    if (st) return st;
    known.set(url, 'loading');
    const settle = (to) => () => {
        if (dvrState.framesImages !== known || known.get(url) !== 'loading') return;   // another recording since
        known.set(url, to);
        const prev = document.getElementById('dvr-preview');
        if (prev && !prev.hidden && prev.dataset.pic === url && dvrState.previewX != null) _dvrPreviewPaint(dvrState.previewX, dvrState.previewFingerY);
        if (typeof _spPreviewRepaint === 'function') _spPreviewRepaint();   // the shared bar's (LIVE_SHARED_PLAYER)
    };
    const im = new Image();
    im.onload = settle('ok');
    im.onerror = settle('failed');
    im.src = url;
    return 'loading';
}

function _dvrAbsolutizeFrames(frames, base) {
    if (!frames || !base) return frames;
    const fix = (u) => {
        if (!u || /^(https?:|data:|blob:)/i.test(u)) return u;
        try { return new URL(u, base).toString(); } catch { return u; }
    };
    (frames.sheets || []).forEach((sh) => { sh.url = fix(sh.url); });
    (frames.recent || []).forEach((fr) => { fr.url = fix(fr.url); });
    frames.frame_url_template = fix(frames.frame_url_template);
    return frames;
}

/** ov-timeline rides in lazily (the pin carries it from 4.464.0); before that previews stay time-only. */
function _ensureOvTimeline() {
    if (window.OpenVibeTimeline || dvrState._otLoading) return;
    dvrState._otLoading = true;
    const sc = document.createElement('script');
    sc.src = (window.ov && ov.url) ? ov.url('/shared/ov-timeline.js') : '/shared/ov-timeline.js';
    sc.onload = () => { dvrState._otLoading = false; };
    sc.onerror = () => { dvrState._otLoading = false; };
    document.head.appendChild(sc);
}

const _DVR_FRAMES_BACKOFF = [2000, 5000, 15000, 30000, 60000];

/**
 * Retry the frames fetch for the ACTIVE object with bounded backoff (re-check): a failed or pending
 * answer retries the same URL (2s…60s, then stops), always re-checking that this URL is still the
 * active object's — switching recordings resets the tracker with the rest of the frames state.
 */
function _scheduleDvrFramesRetry(url) {
    if (!dvrState.framesRetry || dvrState.framesRetry.url !== url) dvrState.framesRetry = { url, n: 0 };
    const cur = dvrState.framesRetry;
    if (cur.n >= _DVR_FRAMES_BACKOFF.length) return;
    const delay = _DVR_FRAMES_BACKOFF[cur.n++];
    cur.waiting = true;
    setTimeout(() => { cur.waiting = false; if (dvrState.framesUrl === url) _loadDvrFrames(); }, delay);
}

/** No retry of the frames answer is waiting: none was needed, or every step of the backoff is spent and the last one
 * has asked (a step is counted when it is set, so the last one's 60 s wait is not yet spent: no 20 s poll beside it). */
function _dvrFramesRetrySpent() {
    const r = dvrState.framesRetry;
    return !r || r.url !== dvrState.framesUrl || (r.n >= _DVR_FRAMES_BACKOFF.length && !r.waiting);
}

async function _loadDvrFrames() {
    const url = dvrState.framesUrl;
    if (!url) return;
    dvrState.framesReadAt = Date.now();
    _ensureOvTimeline();
    try {
        const r = await fetch(url, { headers: { accept: 'application/json' } });
        if (dvrState.framesUrl !== url) return;
        if (!r.ok) { _scheduleDvrFramesRetry(url); return; }
        const body = await r.json();
        if (dvrState.framesUrl !== url || !body) return;
        if (body.frames) {
            dvrState.frames = _dvrAbsolutizeFrames(body.frames, url);
            // A fresh index may name a picture that failed before: let it try again.
            if (dvrState.framesImages) for (const [u, st] of dvrState.framesImages) if (st === 'failed') dvrState.framesImages.delete(u);
        }
        // The D17 snapshot fields ride the same answer (M27): ranges and gaps in elapsed ms on
        // the object, for the reconnecting chip and frame resolver. Markers come from the current
        // canonical marker feed below, never from this per-VOD (D15 physical) snapshot.
        if (Array.isArray(body.ranges)) {
            dvrState.ranges = body.ranges.map((r) => ({ from: +r.from_ms, to: +r.to_ms }))
                .filter((r) => Number.isFinite(r.from) && Number.isFinite(r.to) && r.to > r.from);
        }
        if (Array.isArray(body.gaps)) {
            dvrState.gaps = body.gaps.map((g) => ({ from: +g.from_ms, to: +g.to_ms, ...(g.reason ? { reason: String(g.reason) } : {}) }))
                .filter((g) => Number.isFinite(g.from) && Number.isFinite(g.to) && g.to > g.from);
        }
        if (dvrState.frames && dvrState.frames.status === 'pending') _scheduleDvrFramesRetry(url);
        else if (dvrState.framesRetry && dvrState.framesRetry.url === url) dvrState.framesRetry = null;
        if (typeof _spPreviewRepaint === 'function') _spPreviewRepaint();   // a new answer: the shared bar's open preview
    } catch {
        // Transient failure: bounded-backoff retry on the same active URL, never a dead end.
        if (dvrState.framesUrl === url) _scheduleDvrFramesRetry(url);
    }
}

const _DVR_GAP_WORDS = { restart: 'Stream restarted', network: 'Network lost', away: 'Unreachable', unavailable: 'No recording there' };

/** The D17 gap an object moment (elapsed ms) sits in, or null. */
function _dvrGapAt(elapsedMs) {
    if (elapsedMs == null || !Array.isArray(dvrState.gaps)) return null;
    return dvrState.gaps.find((g) => elapsedMs >= g.from && elapsedMs < g.to) || null;
}

/**
 * The reconnecting chip over the last frame (M27): shown while the rewound playhead sits in a
 * snapshot gap, naming the reason and the wait left in it. Painted from the 1 s DVR tick.
 */
function _dvrGapPaint() {
    const container = document.getElementById('video-container');
    if (!container) return;
    let chip = document.getElementById('dvr-reconnecting');
    const video = document.getElementById('video-element');
    const elapsedMs = (dvrState.active && video && !dvrState.isLive) ? _dvrObjectElapsedMs(_dvrBarTime(video)) : null;
    const gap = _dvrGapAt(elapsedMs);
    if (!gap) { if (chip && !chip.hidden) chip.hidden = true; return; }
    if (!chip) {
        chip = document.createElement('div');
        chip.className = 'dvr-reconnecting';
        chip.id = 'dvr-reconnecting';
        chip.setAttribute('role', 'status');
        const label = document.createElement('p');
        label.textContent = 'Reconnecting… ';
        const sub = document.createElement('span');
        sub.className = 'dvr-reconnecting-sub';
        label.appendChild(sub);
        chip.appendChild(label);
        container.appendChild(chip);
    }
    const leftSec = Math.max(0, (gap.to - elapsedMs) / 1000);
    const sub = chip.querySelector('.dvr-reconnecting-sub');
    if (sub) sub.textContent = `${_DVR_GAP_WORDS[gap.reason] || 'Gap in the stream'} · back in ${_dvrFmtTime(leftSec)}`;
    chip.hidden = false;
}

function _dvrPreviewHide() {
    const prev = document.getElementById('dvr-preview');
    if (prev) prev.hidden = true;
}

/** Paint the hover/scrub preview for a pointer x over the bar (fingerY: where a finger touches, for a touch drag). */
function _dvrPreviewPaint(clientX, fingerY) {
    const wrap = document.getElementById('dvr-progress-wrap');
    const prev = document.getElementById('dvr-preview');
    if (!wrap || !prev || !dvrState.active) return;
    const span = _dvrSpan();
    if (!(span.total > 0)) { _dvrPreviewHide(); return; }
    const wrapRect = wrap.getBoundingClientRect();
    const bar = document.getElementById('dvr-progress-bar');
    const rect = (bar || wrap).getBoundingClientRect();
    if (!rect.width) return;
    const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const barSec = pct * span.total;
    const t = span.start + barSec;
    const elapsedMs = _dvrObjectElapsedMs(barSec);
    const video = document.getElementById('video-element');
    const found = _dvrFramesCell(elapsedMs, !!(video && video.paused));
    dvrState.previewX = clientX;
    dvrState.previewFingerY = Number.isFinite(fingerY) ? fingerY : null;
    prev.dataset.pic = found && found.url ? found.url : '';
    // Only a picture that loaded paints: one still loading or failed is no picture (yet).
    const cell = found && found.url && _dvrFrameImage(found.url) === 'ok' ? found : null;
    if (found && found.kind === 'sheet' && elapsedMs != null) _dvrPreloadFrames(elapsedMs);
    // No picture near the pointer: the time shows alone, without an empty box.
    prev.classList.toggle('no-pic', !(cell && cell.url));
    const bEl = prev.querySelector('.dvr-preview-t b');
    const sEl = prev.querySelector('.dvr-preview-t span');
    if (bEl) bEl.textContent = _dvrFmtTime(t);
    const behind = span.total - barSec;
    if (sEl) {
        const gap = _dvrGapAt(elapsedMs);
        const marker = !gap && typeof _dvrNearMarker === 'function' ? _dvrNearMarker(t) : null;
        if (gap) {
            sEl.textContent = `Gap · ${_DVR_GAP_WORDS[gap.reason] || 'in the stream'} · ${_dvrFmtTime((gap.to - gap.from) / 1000)}`;
        } else if (marker) {
            const OT = window.OpenVibeTimeline;
            const badge = OT && OT.markerBadge ? OT.markerBadge(marker.kind) : (marker.kind ? marker.kind[0].toUpperCase() + marker.kind.slice(1) : '');
            sEl.textContent = marker.label ? `${badge}: ${marker.label}` : badge;
        } else {
            sEl.textContent = behind > 1 ? `\u2212${_dvrFmtTime(behind)} behind live` : 'Live edge';
        }
    }
    // Inside the player and the bar's row at both ends: the card's middle stays half its width (and 8 px) from their sides.
    const box = (document.getElementById('video-container') || wrap).getBoundingClientRect();
    const place = () => {
        prev.style.bottom = '';
        const half = (prev.offsetWidth || 168) / 2 + 8;
        const lo = Math.max(box.left, wrapRect.left) - wrapRect.left + half;
        const hi = Math.min(box.right, wrapRect.right) - wrapRect.left - half;
        prev.style.left = `${Math.max(lo, Math.min(clientX - wrapRect.left, Math.max(lo, hi)))}px`;
        const r = prev.getBoundingClientRect();
        if (dvrState.previewFingerY == null) return r.top >= box.top + 2;
        // A finger covers the bar under it, and a fingertip is about 44 px across: the card ends 24 px above where it
        // touches, and fits in the player above that.
        const raise = Math.max(0, r.bottom - (dvrState.previewFingerY - 24));
        if (raise) prev.style.bottom = `calc(100% + ${8 + Math.ceil(raise)}px)`;
        return r.top - raise >= box.top + 2;
    };
    prev.classList.remove('is-small', 'is-tight');
    prev.hidden = false;
    // A short player: a smaller picture, else the time alone, rather than a card cut off by the player's top.
    if (!place()) { prev.classList.add('is-small'); if (!place()) { prev.classList.replace('is-small', 'is-tight'); place(); } }
    const thumb = prev.querySelector('.dvr-preview-thumb');
    if (thumb && cell && cell.url) {
        thumb.classList.remove('is-empty');
        const dispW = thumb.clientWidth || 168;
        if (cell.cover || cell.kind === 'frame') {
            thumb.style.backgroundImage = `url("${cell.url}")`;
            thumb.style.backgroundSize = 'cover';
            thumb.style.backgroundPosition = '50% 50%';
            thumb.style.backgroundPositionX = '';
            thumb.style.backgroundPositionY = '';
        } else {
            const scale = dispW / (cell.w || 160);
            thumb.style.backgroundImage = `url("${cell.url}")`;
            thumb.style.backgroundSize = `${Math.round((cell.cols || 1) * dispW)}px ${Math.round((cell.rows || 1) * scale * (cell.h || 90))}px`;
            thumb.style.backgroundPosition = '';
            thumb.style.backgroundPositionX = `${-cell.x * scale}px`;
            thumb.style.backgroundPositionY = `${-cell.y * scale}px`;
        }
    } else if (thumb) {
        thumb.classList.add('is-empty');
        thumb.style.backgroundImage = '';
        thumb.style.backgroundSize = '';
        thumb.style.backgroundPosition = '';
        thumb.style.backgroundPositionX = '';
        thumb.style.backgroundPositionY = '';
    }
}

/**
 * Set up DVR seek bar interaction (click + drag).
 */
/** A press on the bar: to the moment `aim(model)` names (stream seconds; the shared bar's seek too, stream-player-shared.js). */
async function _dvrSeekStream(aim) {
    let m = _dvrModel();
    if (!(dvrState.seekable || dvrState.earlier.length) || m.total <= 0) return;
    const target = aim(m);
    const seq = ++dvrState.seekSeq;
    // Aimed at the part the recording may not have yet: ask its playlist again before deciding where that is
    // (hls.js's own read of the playlist, while it is playing, is fresher than any probe).
    const playing = dvrState.dvrHls && dvrState.dvrSrc === dvrState.hlsUrl;
    if (target >= m.dvrEnd && m.gap > OVDvrTime.LIVE_SLACK && dvrState.hlsUrl && !playing) {
        await _probeDvrPlaylist();
        if (seq !== dvrState.seekSeq) return;   // a newer seek, a key, live or another session took over meanwhile
        m = _dvrModel();
    }
    _dvrSeekBar(target - m.start);
}

function setupDVRSeek() {
    const wrap = document.getElementById('dvr-progress-wrap');
    const fill = document.getElementById('dvr-progress-fill');
    const liveBtn = document.getElementById('dvr-live-btn');
    if (!wrap) return;

    // Prevent duplicate listeners
    if (wrap._dvrListenersAttached) return;
    wrap._dvrListenersAttached = true;

    // The wrap also holds the share and highlight buttons (a flex row): only pointer events on the bar track map to a position.
    const shareBtn = document.getElementById('dvr-share-btn');
    const onShareControl = (e) => !!(shareBtn && e && e.target && typeof e.target.closest === 'function'
        && (e.target.closest('#dvr-share-btn') || e.target.closest('.dvr-step-btn')));
    if (shareBtn) {
        shareBtn.onclick = (e) => {
            if (e) { e.preventDefault(); e.stopPropagation(); }
            _dvrShareMoment(shareBtn);
        };
    }
    const prevMoment = document.getElementById('dvr-prev-marker');
    const nextMoment = document.getElementById('dvr-next-marker');
    if (prevMoment && typeof _dvrStepMarker === 'function') prevMoment.onclick = (e) => { if (e) { e.preventDefault(); e.stopPropagation(); } _dvrStepMarker(-1); };
    if (nextMoment && typeof _dvrStepMarker === 'function') nextMoment.onclick = (e) => { if (e) { e.preventDefault(); e.stopPropagation(); } _dvrStepMarker(1); };
    // Use the bar, not its padded hit area, to map pixels to recording time.
    const bar = document.getElementById('dvr-progress-bar');
    const pctAt = (clientX) => {
        const rect = (bar || wrap).getBoundingClientRect();
        return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };

    // While the pointer is down the thumb follows it, but stops where the part a seek can land in ends.
    const preview = (pct) => { if (fill) fill.style.width = Math.min(pct, _dvrLandable(_dvrModel())) * 100 + '%'; };

    const seekToPercent = (pct) => _dvrSeekStream((m) => m.streamSec(pct));

    wrap.addEventListener('click', (e) => {
        if (onShareControl(e)) return;
        if (!dvrState.active || !(dvrState.seekable || dvrState.earlier.length)) return;
        const pct = pctAt(e.clientX);
        seekToPercent(pct).catch(() => {});
    });

    // Drag to seek
    wrap.addEventListener('mousedown', (e) => {
        if (onShareControl(e)) return;
        if (!dvrState.active || !(dvrState.seekable || dvrState.earlier.length)) return;
        dvrState.seeking = true;
        const pct = pctAt(e.clientX);
        preview(pct);
    });

    const onMove = (e) => {
        if (!dvrState.seeking) return;
        const pct = pctAt(e.clientX);
        preview(pct);
        _dvrPreviewPaint(e.clientX);
    };
    const onUp = (e) => {
        if (!dvrState.seeking) return;
        dvrState.seeking = false;
        const pct = pctAt(e.clientX);
        seekToPercent(pct).catch(() => {});
        _dvrPreviewHide();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);

    // Touch seek (scoped to the bar so it works on mobile without a hover).
    wrap.addEventListener('touchstart', (e) => {
        if (onShareControl(e)) return;
        if (!dvrState.active || !(dvrState.seekable || dvrState.earlier.length) || !e.touches[0]) return;
        dvrState.seeking = true;
        const pct = pctAt(e.touches[0].clientX);
        preview(pct);
        _dvrPreviewPaint(e.touches[0].clientX, e.touches[0].clientY);
        e.preventDefault();
    }, { passive: false });
    wrap.addEventListener('touchmove', (e) => {
        if (!dvrState.seeking || !e.touches[0]) return;
        const pct = pctAt(e.touches[0].clientX);
        preview(pct);
        _dvrPreviewPaint(e.touches[0].clientX, e.touches[0].clientY);
        e.preventDefault();
    }, { passive: false });
    wrap.addEventListener('touchend', (e) => {
        if (!dvrState.seeking) return;
        dvrState.seeking = false;
        const t = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientX : 0;
        seekToPercent(pctAt(t)).catch(() => {});
        _dvrPreviewHide();
    });

    // Live button — jump back to real-time stream
    if (liveBtn) {
        liveBtn.onclick = () => jumpToLive();
    }

    // Hover preview (M24): a mouse hover paints the frame at that moment; scrubbing paints via
    // the existing move handlers above. Leaving the bar hides it unless scrubbing.
    wrap.addEventListener('pointermove', (e) => {
        if (onShareControl(e) || e.pointerType !== 'mouse' || dvrState.seeking) return;
        _dvrPreviewPaint(e.clientX);
    });
    wrap.addEventListener('mouseleave', () => { if (!dvrState.seeking) _dvrPreviewHide(); });
}

/**
 * Switch from real-time stream to server-side VOD for seeking.
 * Handles all three protocols: WebRTC (save srcObject), JSMPEG (hide canvas),
 * and HLS/RTMP (detach live player).
 * @param {number} targetTime - Seek position in seconds
 */
function switchToDVR(targetTime, part = null) {
    if (!part && !_dvrRecordingReady()) return;

    const video = document.getElementById('video-element');
    const canvas = document.getElementById('video-canvas');
    if (!video) return;

    const liveBtn = document.getElementById('dvr-live-btn');

    // Save the live state for later restoration
    const leavingLive = dvrState.isLive;
    if (leavingLive) {
        if (playerType === 'webrtc' && video.srcObject) {
            dvrState.savedSrcObject = video.srcObject;
        } else if (playerType === 'jsmpeg') {
            // Pause JSMPEG player but keep it alive for quick restoration
            if (player && player.pause) player.pause();
            if (canvas) canvas.style.display = 'none';
        } else if (playerType === 'hls') {
            // Detach the HLS/FLV player from the video element
            dvrState.savedLivePlayer = player;
            if (player && player.hls) {
                try { player.hls.detachMedia(); } catch {}
            } else if (player && player.flv) {
                try { player.flv.pause(); player.flv.unload(); player.flv.detachMediaElement(); } catch {}
            }
        }
    }

    dvrState.isLive = false;

    // Show "Jump to Live" button in alert style
    if (liveBtn) {
        liveBtn.classList.add('dvr-behind');
        liveBtn.innerHTML = '<span class="live-dot"></span>Go live';
    }

    // Ensure the video element is visible (JSMPEG normally hides it)
    video.style.display = 'block';
    // A JSMPEG stream reveals its canvas, never the <video> (_revealPlayerSurface): without this the recording played
    // unseen (opacity 0, blurred) in a box scaled 1.03, and the stage measured that box, not the one live is drawn in.
    if (playerType === 'jsmpeg') video.classList.add('is-revealed');

    // Let go of the live picture when leaving it, and only then: setting srcObject again while the recording's own
    // source plays closes hls.js's MediaSource, which starts over, and goes back to where it was before the click when
    // its first segment arrives before the element is ready. The click is lost.
    if (leavingLive) video.srcObject = null;
    dvrState.playingPart = part;
    _dvrArmLanding(video, part, targetTime);
    if (part) {
        if (part.hls) _playDvrHls(video, targetTime, part.src);
        else _playDvrFile(video, targetTime, part.src);
    } else if (dvrState.hlsUrl) _playDvrHls(video, targetTime);
    else _playDvrFile(video, targetTime);

    console.log(`[DVR] Switched to ${part ? `part from ${Math.round(part.at)}s` : 'the recording'} at ${Math.round(targetTime)}s`);
}

/**
 * An earlier part played to its end: carry on at the start of the next part (or of the recording one). Its end is not
 * the place: the reconnect's gap lies between, and a seek there lands back in this part.
 */
function _dvrPartEnded() {
    const p = dvrState.playingPart;
    if (!p || dvrState.isLive) return;
    const next = _dvrModel().parts.find((x) => x.at > p.at);
    const at = next ? next.at : dvrState.activeAt;
    if (at == null) return;
    _dvrSeekBar(at - _dvrSpan().start + 0.01);
}

/** Record the source the rewound video is given and its VOD (the part's, or the recording's as paired with that URL). */
function _dvrGave(src, t) {
    const p = dvrState.playingPart;
    dvrState.playingFrom = { src, t, vodId: p ? p.vodId : src === dvrState.hlsUrl ? dvrState.hlsVod : dvrState.fileVod };
}

/** The recording's HTTP file (Media serves a seekable copy of it while it records). */
function _playDvrFile(video, targetTime, src = null) {
    const file = src || dvrState.vodFile;
    if (!file) return;
    _destroyDvrHls();
    dvrState.dvrSrc = file;
    _dvrGave(file, targetTime);
    video.src = src ? src : `${file}?t=${Date.now()}`;
    if (src) video.addEventListener('ended', _dvrPartEnded, { once: true });
    video.addEventListener('loadedmetadata', function _seekOnLoad() {
        video.removeEventListener('loadedmetadata', _seekOnLoad);
        // Use server duration or video.duration, whichever is valid
        const dur = isFinite(video.duration) ? video.duration : dvrState.duration;
        video.currentTime = Math.min(targetTime, dur);
        video.play().catch(() => {});
    });
}

/**
 * An MP4 recording's own playlist (Media /v/<id>/dvr.m3u8: slices of the file as it grows), with hls.js, or the
 * browser's HLS on Safari. A seek while already on it moves within it; a failure falls back to the file.
 */
function _playDvrHls(video, targetTime, src = null) {
    const url = src || dvrState.hlsUrl;
    _dvrGave(url, targetTime);
    if ((dvrState.dvrHls || dvrState.dvrNative) && dvrState.dvrSrc === url) { video.currentTime = targetTime; video.play().catch(() => {}); return; }
    _destroyDvrHls();
    dvrState.dvrSrc = url;
    // The recording's playlist falls back to its file; an earlier part has no other source.
    // A recording that rolled to a new part meanwhile has a new playlist and file: its old one is gone, so back to live.
    const fallback = () => {
        _destroyDvrHls();
        if (src) return;
        if (url !== dvrState.hlsUrl) { if (!dvrState.isLive) jumpToLive(); return; }
        dvrState.hlsUrl = null;
        if (!dvrState.isLive) _playDvrFile(video, targetTime);
    };
    loadExternalScriptOnce('/js/vendor/hls-1.7.4.min.js').then(() => {
        if (dvrState.isLive || dvrState.dvrSrc !== url) return;   // back to live, or another source, meanwhile
        if (src) video.addEventListener('ended', _dvrPartEnded, { once: true });
        if (!window.Hls || !Hls.isSupported()) {
            if (!video.canPlayType('application/vnd.apple.mpegurl')) return fallback();
            dvrState.dvrNative = true;
            video.src = url;
            video.addEventListener('loadedmetadata', () => { video.currentTime = targetTime; video.play().catch(() => {}); }, { once: true });
            return;
        }
        const hls = new Hls({ enableWorker: true, startPosition: targetTime, backBufferLength: 60, maxBufferLength: 30 });
        dvrState.dvrHls = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, () => { video.play().catch(() => {}); });
        hls.on(Hls.Events.ERROR, (_e, data) => {
            if (!data || !data.fatal) return;
            console.warn(`[DVR] ${src ? 'the earlier part\'s' : 'the recording\'s'} playlist failed${src ? '' : ', using its file'}:`, data.details);
            fallback();
        });
        hls.loadSource(url);
        hls.attachMedia(video);
    }).catch(fallback);
}

function _destroyDvrHls() {
    if (dvrState.dvrHls) { try { dvrState.dvrHls.destroy(); } catch {} dvrState.dvrHls = null; }
    dvrState.dvrNative = false;
    dvrState.dvrSrc = null;
    const video = document.getElementById('video-element');
    if (video) video.removeEventListener('ended', _dvrPartEnded);
}

/**
 * Jump back to the live (real-time) stream from DVR mode.
 * Handles all three protocols: WebRTC (restore srcObject),
 * JSMPEG (show canvas, resume player), HLS/RTMP (re-attach live player).
 */
function jumpToLive() {
    const video = document.getElementById('video-element');
    const canvas = document.getElementById('video-canvas');
    if (!video) return;

    const liveBtn = document.getElementById('dvr-live-btn');
    // Live is newer than a seek still waiting for the recording's playlist (_dvrSeekStream): its late answer seeks nowhere.
    ++dvrState.seekSeq;
    _destroyDvrHls();   // the recording's playlist lets go of the video element first
    _dvrCancelLanding();   // live is not a seek: nothing to measure

    if (playerType === 'webrtc') {
        // Restore WebRTC MediaStream
        if (dvrState.savedSrcObject) {
            video.removeAttribute('src');
            video.srcObject = dvrState.savedSrcObject;
            video.play().catch(() => {});
        }
    } else if (playerType === 'jsmpeg') {
        // Switch back to the JSMPEG canvas player
        video.pause();
        video.removeAttribute('src');
        video.srcObject = null;
        video.style.display = 'none';
        video.classList.remove('is-revealed');   // the canvas is the picture again (switchToDVR revealed the video)
        if (canvas) canvas.style.display = 'block';
        if (player && player.play) player.play();
    } else if (playerType === 'hls') {
        // Re-attach HLS/FLV live player to the video element
        video.removeAttribute('src');
        video.srcObject = null;
        if (dvrState.savedLivePlayer) {
            if (dvrState.savedLivePlayer.hls) {
                try {
                    dvrState.savedLivePlayer.hls.attachMedia(video);
                    player = dvrState.savedLivePlayer;
                    video.play().catch(() => {});
                } catch (err) {
                    console.warn('[DVR] HLS re-attach failed, re-initializing:', err.message);
                    if (streamRef) initHLS(streamRef.endpoint || {}, streamRef);
                }
            } else if (dvrState.savedLivePlayer.flv) {
                try {
                    dvrState.savedLivePlayer.flv.attachMediaElement(video);
                    dvrState.savedLivePlayer.flv.load();
                    dvrState.savedLivePlayer.flv.play();
                    player = dvrState.savedLivePlayer;
                } catch (err) {
                    console.warn('[DVR] FLV re-attach failed, re-initializing:', err.message);
                    if (streamRef) initHLS(streamRef.endpoint || {}, streamRef);
                }
            } else if (streamRef) {
                // The browser's own HLS (Safari) has no player object to re-attach: start it again.
                initHLS(streamRef.endpoint || {}, streamRef);
            }
        } else if (streamRef) {
            // Fallback: re-initialize the live player from scratch
            initHLS(streamRef.endpoint || {}, streamRef);
        }
    }

    dvrState.isLive = true;
    dvrState.playingPart = null;
    dvrState.playingFrom = null;

    // Reset live button
    if (liveBtn) {
        liveBtn.classList.remove('dvr-behind');
        liveBtn.innerHTML = '<span class="live-dot"></span>LIVE';
    }

    updateDVRUI();
    console.log('[DVR] Jumped back to live');
}

/**
 * Clean up DVR state and timers.
 */
function destroyDVR() {
    // Let the return recap record a real in-app departure (Home / another route / stream switch) from the
    // verified clock before the DVR session state is cleared.
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        try { window.dispatchEvent(new CustomEvent('ov-live:dvr-before-reset')); } catch { /* */ }
    }
    dvrState.epoch = (Number(dvrState.epoch) || 0) + 1;
    dvrState.playerGen = null;
    if (dvrState.pollTimer) { clearTimeout(dvrState.pollTimer); dvrState.pollTimer = null; }
    if (dvrState.updateTimer) { clearInterval(dvrState.updateTimer); dvrState.updateTimer = null; }
    _destroyDvrHls();
    _dvrCancelLanding();
    dvrState.landing = null;   // the last seek's first shown frame (public/js/dvr-landing.js)
    dvrState.hlsUrl = null;
    dvrState.earlier = [];
    dvrState.partEnds = {};
    dvrState.activeAt = null;
    dvrState.playingPart = null;
    dvrState.playingFrom = dvrState.activeVod = dvrState.hlsVod = dvrState.fileVod = null;
    dvrState.recorded = null;
    dvrState.serverNow = null;
    dvrState.serverNowAt = 0;
    dvrState._edgeTracker = null;   // a new session, its own edge (#1623)
    // On, never back to 0: a seek of the old session still waiting for its playlist must not match a new session's.
    dvrState.seekSeq = (Number(dvrState.seekSeq) || 0) + 1;
    dvrState.active = false;
    dvrState.isLive = true;
    dvrState.vodId = null;
    dvrState.vodFile = null;
    dvrState.duration = 0;
    dvrState.seekable = false;
    dvrState.streamId = null;
    dvrState.streamStartTime = 0;
    dvrState.clockChecked = false;
    dvrState.clockUnavailable = false;
    dvrState.momentUnavailable = null;
    if (typeof _resetDvrMarkers === 'function') _resetDvrMarkers();
    dvrState.framesReadAt = 0;
    dvrState.savedSrcObject = null;
    dvrState.savedLivePlayer = null;
    dvrState.seeking = false;
    dvrState.linkSeek = null;
    dvrState.linkSeekTarget = null;
    dvrState.linkSeekDone = false;
    dvrState.linkSeekUnavailable = false;
    dvrState.linkSeekProbeAt = 0;
    dvrState.linkSeekClockProbeAt = 0;
    dvrState.linkSeekLiveProbeAt = 0;

    // Hide DVR UI elements
    const wrap = document.getElementById('dvr-progress-wrap');
    const timeEl = document.getElementById('dvr-time-display');
    const liveBtn = document.getElementById('dvr-live-btn');
    const shareBtn = document.getElementById('dvr-share-btn');
    const prevMoment = document.getElementById('dvr-prev-marker');
    const nextMoment = document.getElementById('dvr-next-marker');
    const rail = document.getElementById('dvr-progress-markers');
    if (wrap) { wrap.style.display = 'none'; wrap._dvrListenersAttached = false; }
    if (timeEl) timeEl.style.display = 'none';
    if (liveBtn) liveBtn.style.display = 'none';
    if (shareBtn) shareBtn.hidden = true;
    if (prevMoment) { prevMoment.hidden = true; prevMoment.disabled = true; }
    if (nextMoment) { nextMoment.hidden = true; nextMoment.disabled = true; }
    if (rail) while (rail.firstChild) rail.removeChild(rail.firstChild);
}

/* ── Player controls ──────────────────────────────────────────── */
function setupVideoControls() {
    const btnPlay = document.getElementById('btn-play-pause');
    const btnVol = document.getElementById('btn-volume');
    const volSlider = document.getElementById('volume-slider');
    const btnFull = document.getElementById('btn-fullscreen');

    // Restore persisted volume (or default 75)
    const audioPrefs = getSavedPlayerAudioState();
    const savedVol = Math.round(audioPrefs.volume * 100);
    volSlider.value = savedVol;
    // Set the HLS level here; playThenSound unmutes after interaction. WebRTC and JSMPEG have their own startup paths.
    if (playerType === 'hls') {
        const hv = document.getElementById('video-element');
        if (audioPrefs.muted) setVolume(savedVol / 100, { muted: true });
        else if (hv) hv.volume = savedVol / 100;
    }

    let muted = audioPrefs.muted;
    let playing = true;

    // Sync mute button icon to initial state
    btnVol.innerHTML = muted
        ? '<i class="fa-solid fa-volume-xmark"></i>'
        : '<i class="fa-solid fa-volume-high"></i>';

    // The box takes the picture's shape (player-shape.js): its own ratio, eased when the broadcaster turns, the same box
    // when only the resolution drops, remembered per channel for the next first paint.
    const vid = document.getElementById('video-element');
    if (window.OVPlayerShape) {
        window.OVPlayerShape.watch(vid, document.getElementById('video-container'),
            { key: streamRef && streamRef.username, canvas: document.getElementById('video-canvas') });
    }
    if (vid) {

        // Sync local muted state when the browser auto-mutes for autoplay policy
        vid.addEventListener('volumechange', () => {
            // Reconnects preserve saved mute; an intentional unmute updates the preference first.
            if (getSavedMuted() && !vid.muted && vid.volume > 0) {
                vid.muted = true;
                vid.volume = 0;
                return; // this triggers volumechange again; next pass is consistent
            }
            const actuallyMuted = vid.muted || vid.volume === 0;
            if (actuallyMuted !== muted) {
                muted = actuallyMuted;
                btnVol.innerHTML = muted
                    ? '<i class="fa-solid fa-volume-xmark"></i>'
                    : '<i class="fa-solid fa-volume-high"></i>';
            }
        });
    }

    btnPlay.onclick = () => {
        playing = !playing;
        btnPlay.innerHTML = playing
            ? '<i class="fa-solid fa-pause"></i>'
            : '<i class="fa-solid fa-play"></i>';

        // Record intent BEFORE calling play()/pause() so the 'play' guard below
        // (and reconnect tryPlay()) knows this is a deliberate viewer choice.
        setViewerPausedIntent(!playing);

        if (playerType === 'jsmpeg' && player && dvrState.isLive) {
            playing ? player.play() : player.pause();
        } else {
            const vid = document.getElementById('video-element');
            playing ? vid.play().catch(() => {}) : vid.pause();
        }
    };
    // Install once: reconnect autoplay must honor pause intent; a deliberate resume clears it.
    if (vid && !vid._pauseIntentGuard) {
        vid._pauseIntentGuard = true;
        vid.addEventListener('play', () => {
            if (!vid._viewerPaused) return;
            try { vid.pause(); } catch {}
            const btn = document.getElementById('btn-play-pause');
            if (btn) btn.innerHTML = '<i class="fa-solid fa-play"></i>';
        });
    }
    // Start showing pause icon since autoplay
    btnPlay.innerHTML = '<i class="fa-solid fa-pause"></i>';

    // Small phones show a temporary slider; Safari on iPhone uses hardware volume.
    const volGroup = btnVol.closest('.vc-volume-group');
    const popVolume = () => {
        if (!volGroup || !window.matchMedia || !matchMedia('(max-width: 480px)').matches || !_volumeSettable()) return;
        volGroup.classList.add('is-popped');
        clearTimeout(popVolume.timer);
        popVolume.timer = setTimeout(() => volGroup.classList.remove('is-popped'), 3500);
    };
    volSlider.onpointerdown = popVolume;

    btnVol.onclick = () => {
        popVolume();
        // Sound the browser held back: the first press turns it on, never on and off again (the page-wide first touch
        // leaves this button to decide, and JSMPEG's held-back Web Audio never told `muted`).
        if (unlockSound()) { muted = false; return; }
        muted = !muted;
        btnVol.innerHTML = muted
            ? '<i class="fa-solid fa-volume-xmark"></i>'
            : '<i class="fa-solid fa-volume-high"></i>';
        setVolume(muted ? 0 : volSlider.value / 100, { muted, persistLevel: !muted });
        // User interacted — remove unmute overlay if unmuting
        if (!muted) {
            const vid = document.getElementById('video-element');
            if (vid && vid.muted) { vid.muted = false; vid.play().catch(() => {}); }
            document.getElementById('unmute-overlay')?.remove();
        }
    };

    volSlider.oninput = () => {
        popVolume();
        const v = volSlider.value / 100;
        setVolume(v, { muted: v === 0 });
        muted = v === 0;
        btnVol.innerHTML = muted
            ? '<i class="fa-solid fa-volume-xmark"></i>'
            : '<i class="fa-solid fa-volume-high"></i>';
        // User interacted — remove unmute overlay and ensure unmuted
        if (v > 0) {
            const vid = document.getElementById('video-element');
            if (vid && vid.muted) { vid.muted = false; vid.play().catch(() => {}); }
            document.getElementById('unmute-overlay')?.remove();
        }
    };

    btnFull.onclick = () => _spToggleFullscreen(document.getElementById('video-container'), document.getElementById('video-element'));

    // Clip button
    document.getElementById('btn-clip').onclick = () => {
        if (!currentUser) return showModal('login');
        createLiveClip();
    };

    // Stats button — toggle the live stream-stats overlay
    const btnStats = document.getElementById('btn-stats');
    if (btnStats) btnStats.onclick = () => toggleStreamStats();
    const btnStatsClose = document.getElementById('btn-stats-close');
    if (btnStatsClose) btnStatsClose.onclick = () => toggleStreamStats(false);

    // Keyboard shortcuts for DVR seeking
    const container = document.getElementById('video-container');
    if (container) {
        container.tabIndex = 0;
        container.addEventListener('keydown', _dvrKey);
    }
    _spSharedRow();
}

/** The rewind keys on the player (and on the shared bar's slider, stream-player-shared.js): ← 10 s, then 5 s; → 5 s. */
function _dvrKey(e) {
    if (!dvrState.active || !(dvrState.seekable || dvrState.earlier.length)) return;
    const video = document.getElementById('video-element');
    if (!video) return;
    const m = _dvrModel();
    // A key is newer than a press still waiting for the recording's playlist (_dvrSeekStream): that one gives up.
    if (e.key === 'ArrowLeft' || (e.key === 'ArrowRight' && !dvrState.isLive)) ++dvrState.seekSeq;

    switch (e.key) {
        case 'ArrowLeft':
            e.preventDefault();
            // First rewind: 10 s before the live edge; then 5 s more each time, into an earlier part when it gets there
            if (dvrState.isLive) _dvrSeekBar(Math.max(0, m.live - m.start - 10));
            else _dvrNudge(video, -5);
            break;
        case 'ArrowRight':
            e.preventDefault();
            if (!dvrState.isLive) _dvrForward(video);
            break;
    }
}

/* ── The shared player's buttons (LIVE_SHARED_PLAYER, off by default; plan-one-player step 4, docs/player-controls.md) ──
 * With the switch on (the channel answer's shared_player) the row under the rewind bar is openvibe-shared player.js laid
 * in place over Live's picture: public/js/stream-player-shared.js, fetched only then, so with the switch off (and in
 * every embed, which never turns it on) it costs no byte. A JSMpeg canvas keeps Live's row. */
function _spSharedRow() {
    const jsmpeg = playerType === 'jsmpeg' || (streamRef && streamRef.protocol === 'jsmpeg');
    if (window.OV_LIVE_SHARED_PLAYER !== true || jsmpeg) return typeof _spSharedRowOff === 'function' && _spSharedRowOff();
    if (typeof _spSharedRowOn === 'function') return _spSharedRowOn();
    const src = (window.ov && ov.url) ? ov.url('/js/stream-player-shared.js') : '/js/stream-player-shared.js';
    loadExternalScriptOnce(src).then(() => { if (typeof _spSharedRowOn === 'function') _spSharedRow(); }, (e) => console.warn('[Player] shared row:', e && e.message));
}

/* ── Clip Recording (rolling buffer with periodic cycling) ──── */
let _clipCycleTimer = null;
let _clipPrevSegment = null; // Backup from previous recorder cycle
let _clipCycleGen = 0;      // Generation counter — prevents stale recorder events from corrupting state

function startClipRecording(stream, streamId) {
    stopClipRecording();
    clipStreamId = streamId;
    _startNewRecorderCycle(stream);

    // Cycle the recorder every CLIP_BUFFER_SECONDS to keep WebM cluster
    // timestamps fresh. Without cycling, a 2-hour stream produces clusters
    // timestamped at ~7200s — browsers can't play files with no data at t=0.
    _clipCycleTimer = setInterval(() => {
        _cycleClipRecorder(stream);
    }, CLIP_BUFFER_SECONDS * 1000);
}

function _startNewRecorderCycle(stream) {
    const gen = ++_clipCycleGen;
    clipHeaderChunk = null;
    clipChunks = [];
    clipRecorderMimeType = null;
    clipTimingBaseMs = Date.now();

    try {
        const { recorder, mimeType } = createClipRecorder(stream);
        clipRecorder = recorder;
        clipRecorderMimeType = mimeType;
        const initialElapsedSeconds = getLiveStreamElapsedSeconds();
        clipTimingBaseMs = Date.now() - Math.round(initialElapsedSeconds * 1000);

        clipRecorder.ondataavailable = (e) => {
            // Ignore events from a stale recorder that was stopped during a cycle.
            // Without this guard, the old recorder's final ondataavailable fires
            // asynchronously AFTER _startNewRecorderCycle resets clipHeaderChunk,
            // causing a data chunk to be stored as the "header" (corrupt EBML).
            if (gen !== _clipCycleGen) return;

            if (e.data && e.data.size > 0) {
                const capturedAt = Date.now();
                const approxEndSeconds = Math.max(0, (capturedAt - clipTimingBaseMs) / 1000);
                const approxStartSeconds = Math.max(0, approxEndSeconds - 1);
                // The very first chunk contains the WebM EBML header + initialization
                // segment. We store it separately so the rolling window never discards it.
                if (!clipHeaderChunk) {
                    clipHeaderChunk = e.data;
                    console.log(`[Clip] Header chunk captured (${e.data.size} bytes)`);
                    return; // don't add to the timed buffer
                }
                clipChunks.push({
                    data: e.data,
                    time: capturedAt,
                    startStreamSeconds: approxStartSeconds,
                    endStreamSeconds: approxEndSeconds,
                });
                // Keep only last CLIP_BUFFER_SECONDS worth of data chunks
                const cutoff = capturedAt - (CLIP_BUFFER_SECONDS * 1000);
                clipChunks = clipChunks.filter(c => c.time >= cutoff);
            }
        };

        clipRecorder.onerror = (e) => {
            console.error('[Clip] MediaRecorder error:', e.error?.message || e);
        };

        // Record in 1-second intervals to fill the buffer
        clipRecorder.start(1000);
        console.log(`[Clip] Rolling buffer recording started (${mimeType}, tracks: ${stream.getTracks().map(t => t.kind).join(', ')})`);
    } catch (err) {
        console.warn('[Clip] MediaRecorder not available:', err.message);
    }
}

function _cycleClipRecorder(stream) {
    // Save current cycle as backup (so clips right after a cycle still have data)
    if (clipHeaderChunk && clipChunks.length) {
        _clipPrevSegment = {
            header: clipHeaderChunk,
            chunks: [...clipChunks],
            mimeType: clipRecorderMimeType,
        };
    }

    // Stop current recorder (triggers final ondataavailable)
    if (clipRecorder && clipRecorder.state !== 'inactive') {
        try { clipRecorder.stop(); } catch {}
    }

    // Start a fresh recorder with reset timestamps
    _startNewRecorderCycle(stream);
    console.log('[Clip] Recorder cycled — timestamps reset');
}

function stopClipRecording() {
    if (_clipCycleTimer) { clearInterval(_clipCycleTimer); _clipCycleTimer = null; }
    _clipCycleGen++; // invalidate any pending ondataavailable from the stopped recorder
    if (clipRecorder && clipRecorder.state !== 'inactive') {
        try { clipRecorder.stop(); } catch {}
    }
    clipRecorder = null;
    clipSourceStream = null;
    clipHeaderChunk = null;
    clipChunks = [];
    clipStreamId = null;
    clipRecorderMimeType = null;
    clipTimingBaseMs = 0;
    _clipPrevSegment = null;
}

let liveClipRequestInFlight = false;

function setClipButtonBusy(isBusy) {
    const btn = document.getElementById('btn-clip');
    if (!btn) return;
    btn.disabled = !!isBusy;
    btn.classList.toggle('is-busy', !!isBusy);
    btn.innerHTML = isBusy
        ? '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span>'
        : '<i class="fa-solid fa-scissors"></i>';
}

async function createLiveClip() {
    if (liveClipRequestInFlight) {
        toast('A clip is already being created — please wait a moment', 'info');
        return;
    }
    if (!streamRef || !streamRef.id) { toast('No stream selected', 'error'); return; }
    liveClipRequestInFlight = true;
    setClipButtonBusy(true);
    // Who pressed Clip: its editor, now or when its cut is ready, opens for this account only (clip-editor.js).
    const by = typeof currentUser !== 'undefined' && currentUser && currentUser.id != null ? String(currentUser.id) : '';
    try {
        // Prefer server clips even if server_clip is stale; use the buffer only when no recording exists.
        const result = await _serverLiveClipAttempt(false, by);
        if (result === 'no_recording') await _clientLiveClip(by);
    } catch (err) {
        toast('Failed to create clip: ' + (err.message || 'error'), 'error');
    } finally {
        liveClipRequestInFlight = false;
        setClipButtonBusy(false);
    }
}

// Fallback: assemble a clip from the browser's rolling MediaRecorder buffer and upload it.
// Used only when the server has no recording for this stream. Caller owns busy/in-flight state.
async function _clientLiveClip(by) {
    // Use current cycle if it has enough data, otherwise fall back to previous
    let header = clipHeaderChunk;
    let chunks = clipChunks;
    let mimeType = clipRecorderMimeType;

    if ((!header || chunks.length < 3) && _clipPrevSegment) {
        header = _clipPrevSegment.header;
        chunks = _clipPrevSegment.chunks;
        mimeType = _clipPrevSegment.mimeType;
    }

    // Client-side EBML header validation — first 4 bytes must be 1A 45 DF A3.
    // If the header chunk is corrupt (e.g. a stale data chunk), fall back to
    // the previous segment before the server rejects it.
    if (header && header.size >= 4) {
        try {
            const headerBytes = new Uint8Array(await header.slice(0, 4).arrayBuffer());
            const validEbml = headerBytes[0] === 0x1A && headerBytes[1] === 0x45
                           && headerBytes[2] === 0xDF && headerBytes[3] === 0xA3;
            if (!validEbml) {
                console.warn('[Clip] Current header chunk has invalid EBML magic — falling back to previous segment');
                if (_clipPrevSegment && _clipPrevSegment.header) {
                    const prevBytes = new Uint8Array(await _clipPrevSegment.header.slice(0, 4).arrayBuffer());
                    const prevValid = prevBytes[0] === 0x1A && prevBytes[1] === 0x45
                                   && prevBytes[2] === 0xDF && prevBytes[3] === 0xA3;
                    if (prevValid) {
                        header = _clipPrevSegment.header;
                        chunks = _clipPrevSegment.chunks;
                        mimeType = _clipPrevSegment.mimeType;
                    } else {
                        toast('Clip data is temporarily corrupt — please try again in a few seconds', 'warning');
                        return;
                    }
                } else {
                    toast('Clip data is temporarily corrupt — please try again in a few seconds', 'warning');
                    return;
                }
            }
        } catch (ebmlErr) {
            console.warn('[Clip] EBML validation failed:', ebmlErr.message);
        }
    }

    if (!header || !chunks.length || !clipStreamId) {
        toast('No clip data available yet — wait a moment', 'info');
        return;
    }

    toast('Creating clip…', 'info');

    try {
        // Assemble: header chunk first, then rolling buffer chunks.
        // The header contains the WebM EBML header + track initialization
        // which is required for the file to be playable.
        const blobs = [header, ...chunks.map(c => c.data)];
        // Always use 'video/webm' — MediaRecorder on all platforms produces WebM,
        // but some browsers set Blob.type to codec-qualified strings or empty,
        // which can trip the server's MIME filter.
        const clipBlob = new Blob(blobs, { type: 'video/webm' });

        const firstChunk = chunks[0];
        const lastChunk = chunks[chunks.length - 1];
        const startTime = Math.max(0, Math.floor(firstChunk.startStreamSeconds || 0));
        const endTime = Math.max(startTime + 1, Math.ceil(lastChunk.endStreamSeconds || startTime + chunks.length));
        const duration = Math.max(1, endTime - startTime);

        const formData = new FormData();
        formData.append('video', clipBlob, `clip-${Date.now()}.webm`);
        formData.append('stream_id', clipStreamId);
        formData.append('title', `Clip from stream`);
        formData.append('start_time', String(startTime));
        formData.append('end_time', String(endTime));

        const token = localStorage.getItem('token');
        const resp = await fetch('/api/vods/clips', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}` },
            body: formData,
        });

        if (!resp.ok) {
            let errMsg = 'Upload failed';
            try { const err = await resp.json(); errMsg = err.error || errMsg; } catch { errMsg = `Server error (${resp.status})`; }
            throw new Error(errMsg);
        }

        const data = await resp.json();
        const clipId = data.clip?.id;
        toast(`Clip created! (${Math.round(duration)}s) — Trim & title it`, 'success');

        // Let the user trim and title the clip (only the final cut is stored)
        if (clipId) {
            openClipTrimEditor(clipId, by);
        }
    } catch (err) {
        toast('Failed to create clip: ' + err.message, 'error');
    }
}

/**
 * Where a rewound viewer is watching, in stream seconds: the Clip button clips up to there. null while live (the live
 * edge); 'unknown' when rewound but the playing part's place in the stream is not known (the recording part without its
 * start in the history, or an earlier part the stream no longer reports): never another part's time or the part's own.
 */
function _clipPlayhead() {
    if (!dvrState.active || dvrState.isLive) return null;
    const video = document.getElementById('video-element');
    const local = video ? Number(video.currentTime) : NaN;
    if (!Number.isFinite(local) || local < 0) return 'unknown';
    const playing = dvrState.playingPart;
    let base = null;
    if (playing) {
        const known = _dvrModel().all.find((p) => OVDvrTime.samePart(p.ref, playing));
        base = known ? known.at : null;
    } else base = dvrState.activeAt;
    if (base == null || !Number.isFinite(Number(base))) return 'unknown';
    const at = Number(base) + local;
    return at >= 0 ? Math.round(at * 10) / 10 : 'unknown';
}

// Server cuts the clip from its own live recording — no client encoding/upload.
// Returns 'ok' | 'no_recording' | 'handled'. Shows escalating progress while the cut is
// slow, and auto-retries once when the recording is just spinning back up (e.g. after a
// server restart). Caller owns busy/in-flight state.
async function _serverLiveClipAttempt(isRetry, by) {
    let slow1, slow2;
    const startProgress = (label) => {
        toast(label, 'info');
        slow1 = setTimeout(() => toast('Still processing your clip… hang tight', 'info'), 6000);
        slow2 = setTimeout(() => toast('Almost there — finalizing the clip…', 'info'), 14000);
    };
    const clearSlow = () => { clearTimeout(slow1); clearTimeout(slow2); };
    startProgress(isRetry ? 'Retrying clip…' : 'Creating clip…');
    const playhead = _clipPlayhead();
    try {
        const token = localStorage.getItem('token');
        const resp = await fetch('/api/vods/clips', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ stream_id: streamRef.id, live: true, duration: CLIP_BUFFER_SECONDS, title: 'Clip from stream', ...(playhead != null ? { playhead } : {}) }),
        });
        const data = await resp.json().catch(() => ({}));
        clearSlow();
        if (!resp.ok) {
            // Recording is warming back up (post-restart heal) — auto-retry once.
            if (data.recording_starting && !isRetry) {
                toast('Recording is warming up — retrying in a few seconds…', 'info');
                await new Promise(r => setTimeout(r, 5000));
                return _serverLiveClipAttempt(true, by);
            }
            if (data.no_recording) return 'no_recording'; // caller falls back to the browser buffer
            if (resp.status === 429) { toast(data.error || 'You are clipping too fast — wait a moment', 'warning'); return 'handled'; }
            toast(data.error || 'Failed to create clip', 'error');
            return 'handled';
        }
        const clip = data.clip || {};
        const clipId = clip.id;
        const dedup = data.deduplicated || clip.deduplicated;
        // 202: Media still has to make it (a cut, or `pending`: it waits for the recording's parts). Follow that job, also
        // for a repeat of a clip still being made, rather than open the editor on a clip that is not there yet.
        const jobId = data.job_id || (clip.status === 'processing' ? clip.job_id : null);
        const pending = data.pending === true || clip.pending === true;
        if (clipId && jobId && window.OVClipJobs) {
            if (pending) toast(dedup ? 'That moment is already clipped. It is still waiting for the recording.' : 'Clip saved. It waits for the recording to be ready, which can take a while. We will tell you when it is done.', 'info');
            else toast(dedup ? 'That moment is already clipped — still cutting it…' : 'Clip created — cutting it on the server…', 'success');
            _followClipCut(clipId, jobId, by, pending);
        } else {
            if (dedup) toast('That moment is already clipped — opening it', 'info');
            if (!dedup) toast('Clip created! — Trim & title it', 'success');
            if (clipId) openClipTrimEditor(clipId, by);
        }
        return 'ok';
    } catch (err) {
        clearSlow();
        toast('Failed to create clip: ' + (err.message || 'error'), 'error');
        return 'handled';
    }
}

// A clip the server cuts (Media's clip.cut job, WS-G task 3): follow the job, then open the trim editor.
// A reload reattaches: ov-clip-jobs.js keeps the pending cut and who started it, and initPlayer resumes it; one kept
// without its starter (from before 12-22) says it is ready but opens no editor (it is in the starter's clips).
const _clipCutHandlers = {
    onReady: (clip, cut) => {
        if (!cut?.account) return toast('Your clip is ready', 'success');
        toast('Your clip is ready — Trim & title it', 'success');
        openClipTrimEditor(clip.id, cut.account);
    },
    onFailed: (msg) => toast('The clip could not be cut: ' + msg, 'error'),
    onKept: (msg) => toast('Your clip plays, but its own copy could not be made: ' + msg, 'warning'),
    onDeleted: () => toast('That clip was deleted', 'info'),
    onRetry: (job) => toast(`Still working on your clip (attempt ${job.attempts + 1} of ${job.max_attempts})…`, 'info'),
};
function _followClipCut(clipId, jobId, by, pending) { window.OVClipJobs.follow(clipId, jobId, _clipCutHandlers, undefined, by, { pending: !!pending }); }
// A trim saved in the clip editor is cut again on the server: its outcome is a toast only (the editor is done), also
// when a reload resumes it (ov-clip-jobs.js keeps its kind, 'trim').
const _clipTrimHandlers = {
    onReady: () => toast('Clip trimmed & saved!', 'success'),
    onFailed: (msg) => toast('The trimmed clip could not be cut: ' + msg, 'error'),
    onKept: (msg) => toast('Your clip still plays, but the new cut did not finish: ' + msg, 'warning'),
    onDeleted: () => _clipCutHandlers.onDeleted(),
    onRetry: (job) => _clipCutHandlers.onRetry(job),
};

// The clip editor (openClipTrimEditor: trim, name, Save, Skip, Delete) is public/js/clip-editor.js, loaded with the
// player on the site's pages; the embed and the popout, which cannot clip, do not carry it.

/** Whether this browser lets a page set a media element's volume (an iPhone's Safari does not: only mute). */
function _volumeSettable() {
    if (_volumeSettable.value == null) {
        try { const a = document.createElement('audio'); a.volume = 0.5; _volumeSettable.value = Math.abs(a.volume - 0.5) < 0.01; } catch { _volumeSettable.value = false; }
    }
    return _volumeSettable.value;
}

function setVolume(v) {
    const options = arguments[1] || {};
    const volume = Math.max(0, Math.min(1, Number(v) || 0));
    const muted = options.muted ?? (volume === 0);
    if (playerType === 'jsmpeg' && player && player.audioOut && dvrState.isLive) {
        _jsmpegSetVolume(player, muted ? 0 : volume);
    } else {
        const vid = document.getElementById('video-element');
        if (vid) {
            vid.volume = muted ? 0 : volume;
            vid.muted = muted;
        }
    }
    if (typeof window.OVChannelEmbedMuted === 'boolean') return; // Embed audio is local.
    try {
        if (options.persistLevel !== false) localStorage.setItem(PLAYER_VOLUME_KEY, String(Math.round(volume * 100)));
        localStorage.setItem(PLAYER_MUTED_KEY, muted ? '1' : '0');
        // The shared player choices (M25): the same volume/mute, synced to the account when signed in.
        const P = window.OVPlayerPrefs;
        if (P && options.persistLevel !== false) {
            if (Math.abs(P.get('volume') - volume) > 0.005) P.set('volume', volume);
            if (P.get('mute') !== muted) P.set('mute', muted);
        }
    } catch {}
}

function getSavedVolume() {
    // A choice synced through OVPlayerPrefs (M25) beats this site's older per-site copy; the
    // per-site keys stay the fallback until the shared pin carries player-prefs.
    const P = window.OVPlayerPrefs;
    if (P && P._state && 'volume' in P._state().v) return Math.round(Math.max(0, Math.min(1, P.get('volume'))) * 100);
    try {
        const v = parseInt(localStorage.getItem(PLAYER_VOLUME_KEY), 10);
        return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 75;
    } catch { return 75; }
}

function getSavedMuted() {
    if (typeof window.OVChannelEmbedMuted === 'boolean') return window.OVChannelEmbedMuted;
    if (window.OVChannelEmbedForceMuted) return true;
    const P = window.OVPlayerPrefs;
    if (P && P._state && 'mute' in P._state().v) return !!P.get('mute');
    try {
        return localStorage.getItem(PLAYER_MUTED_KEY) === '1';
    } catch {
        return false;
    }
}

/* ── Shared player preferences (M25): OVPlayerPrefs rides in lazily (the pin carries it from the
 * next shared release); until then the per-site saved volume above is the only store and nothing
 * here runs. When it lands, a synced volume/mute applies mid-session and follows later changes. */
function _prefsAudioApply() {
    const P = window.OVPlayerPrefs;
    if (!P) return;
    const { volume, muted } = getSavedPlayerAudioState();
    setVolume(volume, { muted, persistLevel: false });
    const slider = document.getElementById('volume-slider');
    if (slider) slider.value = Math.round(volume * 100);
    const volBtn = document.getElementById('btn-volume');
    if (volBtn) volBtn.innerHTML = (muted || volume === 0) ? '<i class="fa-solid fa-volume-xmark"></i>' : '<i class="fa-solid fa-volume-high"></i>';
}
function _ensurePlayerPrefs() {
    if (window.OVPlayerPrefs || _ensurePlayerPrefs._loading) return;
    _ensurePlayerPrefs._loading = true;
    const sc = document.createElement('script');
    sc.src = (window.ov && ov.url) ? ov.url('/shared/player-prefs.js') : '/shared/player-prefs.js';
    sc.onload = () => {
        _ensurePlayerPrefs._loading = false;
        const P = window.OVPlayerPrefs;
        if (!P) return;
        const st = P._state ? P._state() : { v: {} };
        if ('volume' in st.v || 'mute' in st.v) _prefsAudioApply();
        if (P.on) P.on((k) => { if (k === 'volume' || k === 'mute') _prefsAudioApply(); });
    };
    sc.onerror = () => { _ensurePlayerPrefs._loading = false; };
    document.head.appendChild(sc);
}
_ensurePlayerPrefs();

function getSavedPlayerAudioState() {
    return {
        volume: (getSavedVolume() || (window.OVChannelEmbedMuted === false ? 75 : 0)) / 100,
        muted: getSavedMuted(),
    };
}

/* ── Cleanup ──────────────────────────────────────────────────── */
// M30 step 4: live captions via the shared OVCaptions renderer (M25), lazy-loaded
// on the first cue (04:08) so viewer/embed/popout pages do not pay for it eagerly.
let _captionAssetsPromise = null;
function _ensureCaptionAssets() {
    if (window.OVCaptions && window.OVPlayerPrefs) return Promise.resolve(true);
    if (_captionAssetsPromise) return _captionAssetsPromise;
    _captionAssetsPromise = new Promise((resolve) => {
        let settled = false;
        const done = (ok) => { if (!settled) { settled = true; if (!ok) _captionAssetsPromise = null; resolve(ok); } };   // failed loads retry next cue (04:46)
        const load = (src, next) => {
            const el = document.createElement('script');
            el.src = src; el.async = true;
            el.onload = next; el.onerror = () => done(false);
            document.head.appendChild(el);
        };
        load('/shared/player-prefs.js', () => load('/shared/ov-captions.js', () => done(!!(window.OVCaptions && window.OVPlayerPrefs))));
        setTimeout(() => done(false), 8000);
    });
    return _captionAssetsPromise;
}
function _pushLiveCaption(msg) {
    const text = String((msg && msg.text) || '').trim();
    if (!text || !player) return;
    if (!window.OVCaptions || !window.OVPlayerPrefs) {
        // Queued cue is bound to its player generation (04:19): drop it on switch.
        const pl = player;
        const gen = (typeof _playerGen === 'number') ? _playerGen : 0;
        _ensureCaptionAssets().then((ok) => {
            if (!ok || player !== pl) return;
            if (gen !== ((typeof _playerGen === 'number') ? _playerGen : gen)) return;
            _renderLiveCaption(msg);
        });
        return;
    }
    _renderLiveCaption(msg);
}
function _renderLiveCaption(msg) {
    const text = String((msg && msg.text) || '').trim();
    if (!text || !player) return;
    const OC = window.OVCaptions;
    if (!OC || typeof OC.attach !== 'function') return;
    if (!player._ovCaptions) {
        const container = document.getElementById('video-container');
        if (!container) return;
        try { player._ovCaptions = OC.attach(container, { live: true }); } catch { player._ovCaptions = null; return; }
        if (!player._ovCaptions) return;
    }
    const span = (+msg.t1_ms || 0) - (+msg.t0_ms || 0);
    // The words' language (what the server decoded in) on each cue's own card, so a screen reader voices it in
    // that language: the renderer repaints its cards untagged, so each paint is tagged from the cue it shows.
    // No valid tag, or one text in two languages, is lang="" (unknown), never a neighbour's tag.
    const lang = typeof msg.lang === 'string' && /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i.test(msg.lang) ? msg.lang.toLowerCase() : '';
    try {
        const cap = player._ovCaptions;
        cap.push({ text, durMs: span > 0 ? Math.max(1500, Math.min(8000, span)) : 4000 });
        const cues = cap.cues();
        cues[cues.length - 1].lang = lang;
        const lines = cap.element.querySelector('.ovc-lines');
        const tag = () => { for (const card of lines.children) { let l; for (const c of cap.cues()) if (c.text === card.textContent) l = l === undefined || l === c.lang ? c.lang : ''; card.lang = l || ''; } };
        if (!cap._ovLang) (cap._ovLang = new MutationObserver(tag)).observe(lines, { childList: true });
        tag();
    } catch { /* captions never break playback */ }
}

/* ── Captions socket ───────────────────────────────────────────
 * A stream from OBS or another encoder with captions on (its answer says `captions: true`, server/ai/encoder-captions.js)
 * is watched through HLS, FLV or the JSMPEG canvas, none of which has a viewer socket. So the page opens one light
 * socket, /ws/broadcast?role=captions, that hears only its caption-cue lines: never counted as a viewer, no media. One
 * per page, opened only while the stream's answer (initPlayer, the channel's poll) says captions, closed with the
 * player. Refused (captions off, 4006; the stream gone) it waits for the answer to say captions again, no sooner than
 * its back-off; dropped, it tries again after the back-off, 3 s doubling to 5 min. */
const _capSock = { ws: null, streamId: null, slot: '', timer: null, tries: 0, notBefore: 0 };
const _CAPS_OFF_CODES = [4003, 4004, 4006, 4020];
function _liveCaptionsWanted(stream) {
    return !!(stream && stream.captions === true && stream.is_live !== false && stream.is_live !== 0
        && (stream.protocol === 'rtmp' || stream.protocol === 'jsmpeg')
        && streamRef && Number(streamRef.id) === Number(stream.id));   // the player itself may still be loading
}
function syncLiveCaptions(stream) {
    if (!_liveCaptionsWanted(stream)) { _stopLiveCaptions(); return; }
    const id = Number(stream.id);
    if (_capSock.streamId === id && (_capSock.ws || _capSock.timer)) return;   // open, or waiting to try again
    if (_capSock.streamId !== id) { _stopLiveCaptions(); _capSock.tries = 0; _capSock.notBefore = 0; }
    if (Date.now() < _capSock.notBefore) return;
    _capSock.streamId = id;
    _capSock.slot = stream.unlisted && stream.managed_stream_slug ? String(stream.managed_stream_slug) : '';
    _openLiveCaptions();
}
function _openLiveCaptions() {
    const id = _capSock.streamId, gen = _playerGen;
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const token = localStorage.getItem('token') || '';
    const url = `${proto}://${window.location.host}/ws/broadcast?streamId=${id}&role=captions`
        + (_capSock.slot ? `&slot=${encodeURIComponent(_capSock.slot)}` : '') + (token ? `&token=${encodeURIComponent(token)}` : '');
    let ws;
    try { ws = new WebSocket(url); } catch { _capSock.ws = null; _liveCaptionsLater(true); return; }
    _capSock.ws = ws;
    ws.onmessage = (e) => {
        if (_capSock.ws !== ws || gen !== _playerGen) return;
        let msg = null;
        try { msg = JSON.parse(e.data); } catch { return; }
        if (msg && msg.type === 'welcome') _capSock.tries = 0;
        else if (msg && msg.type === 'caption-cue') _pushLiveCaption(msg);
    };
    ws.onclose = (e) => {
        if (_capSock.ws !== ws) return;
        _capSock.ws = null;
        _liveCaptionsLater(!_CAPS_OFF_CODES.includes(e && e.code));
    };
}
/** Back off: `retry` tries again by itself (a dropped socket); else only the stream's next answer may (refused). */
function _liveCaptionsLater(retry) {
    const delay = Math.min(300000, 3000 * Math.pow(2, Math.min(_capSock.tries, 7)));
    _capSock.tries++;
    _capSock.notBefore = Date.now() + delay;
    if (!retry) return;
    const id = _capSock.streamId, gen = _playerGen;
    _capSock.timer = setTimeout(() => {
        _capSock.timer = null;
        if (gen === _playerGen && _capSock.streamId === id && streamRef && Number(streamRef.id) === id) _openLiveCaptions();
    }, delay);
}
function _stopLiveCaptions() {
    if (_capSock.timer) { clearTimeout(_capSock.timer); _capSock.timer = null; }
    const ws = _capSock.ws;
    _capSock.ws = null;
    _capSock.streamId = null;
    if (ws) { try { ws.onclose = null; ws.onmessage = null; ws.close(1000); } catch { /* gone */ } }
}

function destroyPlayer() {
    _stopLiveCaptions();
    try { window.OVLiveStreamOffers?.stop(); } catch {}
    if (player && player._ovCaptions) { try { player._ovCaptions.destroy(); } catch { /* already gone */ } if (player) player._ovCaptions = null; }
    _ovViewsStop();
    { const ovV = document.getElementById('video-element'); if (ovV) ovV.removeAttribute('data-ov-view'); }
    _playerGen++; // invalidate any in-flight WebRTC reconnect/rewatch closures from the old session
    // The mini player holds this session's video element: give it back before the player dies.
    try { window.OVMiniPlayer?.release(); } catch { /* */ }
    // The overlay owns a websocket and a mediasoup transport of its own, so it has to be
    // torn down explicitly — leaving it running would keep consuming a second stream.
    try { window.streamPip?.detach(); } catch { /* */ }
    stopClipRecording();
    destroyDVR();
    _hideReconnectingIndicator();
    _clearPlayerSlowTimer();
    _clearPlayerPlaceholderHideTimer();
    _resetPlayerRevealState();
    if (_jsmpegClipSetupTimer) {
        clearTimeout(_jsmpegClipSetupTimer);
        _jsmpegClipSetupTimer = null;
    }
    // Clean up RTMP canvas fallback interval
    if (window._rtmpCanvasDrawInterval) {
        clearInterval(window._rtmpCanvasDrawInterval);
        window._rtmpCanvasDrawInterval = null;
    }
    // Clean up JSMPEG offscreen canvas draw interval
    if (window._jsmpegDrawInterval) {
        clearInterval(window._jsmpegDrawInterval);
        window._jsmpegDrawInterval = null;
    }
    if (player) {
        if (player._onPageShow) { window.removeEventListener('focus', player._onPageShow); player._onPageShow = null; }
        if (player._viewerHealth) { try { player._viewerHealth.stop(); } catch { /* */ } player._viewerHealth = null; }
        // The page-life adapter (ov-playback-life.js, or ov-wake.js alone) and a JSMpeg's background decode timer go with the session.
        const lifeHost = window.OVPlaybackLife || window.OVWake;
        if (player._ovLife && lifeHost) { try { lifeHost.detach(player._ovLife); } catch { /* */ } player._ovLife = null; }
        if (player._ovHiddenTimer) { clearInterval(player._ovHiddenTimer); player._ovHiddenTimer = 0; }
        if (player._ovStillWatch) { clearInterval(player._ovStillWatch); player._ovStillWatch = 0; }
        if (playerType === 'jsmpeg' && player.destroy) player.destroy();
        if (playerType === 'webrtc') {
            if (player.ws) player.ws.close();
        }
        if (playerType === 'hls') {
            if (player._nativeOff) player._nativeOff();
            if (player.hls) player.hls.destroy();
            if (player.flv) { player.flv.pause(); player.flv.unload(); player.flv.detachMediaElement(); player.flv.destroy(); }
        }
        player = null;
    }
    playerType = null;
    streamRef = null;

    const canvas = document.getElementById('video-canvas');
    const video = document.getElementById('video-element');
    if (canvas) canvas.style.display = 'none';
    if (video) { video.style.display = 'none'; video.muted = true; video.srcObject = null; video.removeAttribute('src'); }
    document.getElementById('unmute-overlay')?.remove();

    // Clean up VOD & Clip video elements so they stop playing on navigation
    for (const id of ['vp-video', 'clp-video']) {
        const el = document.getElementById(id);
        if (el) {
            el.pause();
            el.removeAttribute('src');
            el.load(); // forces the browser to release the media resource
            el.style.display = 'none';
        }
    }

    const placeholder = document.querySelector('.video-placeholder');
    if (placeholder) {
        _resetPlayerLoadState('default', null);
        _setPlayerStatus({
            protocol: 'default',
            phase: 'signal',
            title: 'Getting the stream ready',
            detail: 'Preparing the live player.',
        });
    }
}

function showStreamEnded() {
    _hideReconnectingIndicator();
    _resetPlayerRevealState();
    destroyDVR();   // an ended stream has no live recording to seek in: stop asking for one
    _setPlayerStatus({
        protocol: playerType || streamRef?.protocol || playerLoadState?.protocol || 'default',
        phase: 'ended',
        title: 'Stream has ended',
        detail: 'Check back later for the next live session.',
        slowAfterMs: 0,
    });
    document.getElementById('video-canvas').style.display = 'none';
    document.getElementById('video-element').style.display = 'none';
    // Tell the channel page immediately. It owns the live/offline swap and the
    // go-live polling, and would otherwise only notice on its next 15s tick —
    // leaving viewers staring at this card long after a quick restart.
    try {
        window.dispatchEvent(new CustomEvent('openvibe:stream-ended', {
            detail: { streamId: streamRef?.id || null },
        }));
    } catch { /* non-critical accelerator */ }
}

function showStreamError(msg) {
    _resetPlayerRevealState();
    _setPlayerStatus({
        protocol: playerType || streamRef?.protocol || playerLoadState?.protocol || 'default',
        phase: 'error',
        title: 'Couldn’t start playback',
        detail: msg,
        hint: 'Copy the playback log below and send it our way if you want help debugging it faster.',
        severity: 'error',
        showDiagnostics: true,
        slowAfterMs: 0,
    });
}

/** Clear stream error and reset placeholder to default connecting state */
function _clearStreamError() {
    if (playerLoadState?.severity === 'error') {
        playerLoadState.severity = 'info';
        playerLoadState.showDiagnostics = false;
        playerLoadState.isSlow = false;
        const placeholder = document.querySelector('.video-placeholder');
        if (placeholder) placeholder.style.display = 'none';
    }
}

/* ── Sound, on with the first touch (2026-10-26): browsers hold sound until a touch, hiding it behind a
   pill people missed. The first tap/click/key anywhere turns held-back sound on (a chosen mute is kept),
   so reconnects come back audible by themselves; the pill stays as the hint until then. */
let _soundHeldBack = false;

// Embed choices last for this player window, not the site or account.
function hasEmbedSoundChoice() {
    return typeof window !== 'undefined' && typeof window.OVChannelEmbedMuted === 'boolean';
}

/** Turn on sound the browser held back. Returns whether there was any. */
function unlockSound() {
    if (!_soundHeldBack || getSavedMuted()) return false;
    _soundHeldBack = false;
    const savedVol = getSavedVolume();
    const vol = savedVol > 0 ? savedVol / 100 : 0.75;
    const ctx = player && player.audioOut && (player.audioOut.context || (player.audioOut.destination && player.audioOut.destination.context));
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    if (player && player.audioOut) _jsmpegSetVolume(player, vol);
    const video = document.getElementById('video-element');
    if (video && (video.srcObject || video.currentSrc)) {
        video.volume = vol;
        video.muted = false;
        // Still refused (no real activation, e.g. a synthetic event): muted again, and the hint comes back.
        video.play().catch(() => { video.muted = true; video.play().catch(() => {}); showUnmuteOverlay(video); });
    }
    if (hasEmbedSoundChoice()) window.OVChannelEmbedMuted = false;
    else { try { localStorage.setItem(PLAYER_MUTED_KEY, '0'); } catch {} }
    const slider = document.getElementById('volume-slider');
    if (slider) slider.value = Math.round(vol * 100);
    const volBtn = document.getElementById('btn-volume');
    if (volBtn) volBtn.innerHTML = '<i class="fa-solid fa-volume-high"></i>';
    document.getElementById('unmute-overlay')?.remove();
    return true;
}

// The first touch anywhere: a tap, a click, a key (the events that count as a person's activation). The volume control
// decides for itself (a click on the mute button means mute).
for (const type of ['pointerup', 'touchend', 'click', 'keydown']) {
    document.addEventListener(type, (e) => {
        // The embed handles its own clicks; a pointer-up unlock followed by its normal click would toggle again.
        if (!_soundHeldBack || (type !== 'keydown' && hasEmbedSoundChoice())) return;
        if (type === 'keydown' && (e.key === 'Escape' || e.key === 'Tab' || e.metaKey || e.ctrlKey || e.altKey)) return;
        if (e.target && e.target.closest && e.target.closest('#btn-volume, #volume-slider, .ov-player-mute, .ov-player-volume-slider')) return;
        unlockSound();
    }, { capture: true, passive: true });
}

// The media volume keys (UI Events names, and the older ones): while the browser holds the sound back, volume up is a tap.
document.addEventListener('keydown', (e) => {
    if (!/^(AudioVolumeUp|VolumeUp|AudioVolumeMute|VolumeMute)$/.test(e.key)) return;
    unlockSound();
});

/**
 * The browser held the stream's sound back: a "Tap for sound" pill on the picture until the first touch anywhere on
 * the page (unlockSound) turns it on. `video` is the element (null for JSMPEG's Web Audio).
 */
function showUnmuteOverlay(video) {
    void video;
    if (getSavedMuted()) return;   // the person's own mute: no hint of a block
    _soundHeldBack = true;
    if (document.getElementById('unmute-overlay')) return;
    const container = document.getElementById('video-container');
    if (!container) return;
    const overlay = document.createElement('div');
    overlay.id = 'unmute-overlay';
    overlay.className = 'unmute-overlay';
    overlay.setAttribute('role', 'button');
    overlay.setAttribute('tabindex', '0');
    overlay.setAttribute('aria-label', 'Turn the sound on');
    // The stream stays in view (owner, 2026-10-25): a small pill says the sound waits for a tap, anywhere on the page.
    overlay.innerHTML = '<span class="unmute-pill"><i class="fa-solid fa-volume-xmark"></i> Tap for sound</span>';
    overlay.addEventListener('click', (e) => { e.stopPropagation(); unlockSound(); });
    container.appendChild(overlay);
}

/**
 * Start an HLS or FLV stream: muted first (autoplay always allows that), then the sound, right away when the page has
 * been touched, else with the first touch (the pill). Muted by the person's choice: the short hint instead.
 */
function playThenSound(video, play) {
    video.autoplay = true;
    video.muted = true;
    Promise.resolve().then(play).then(() => {
        if (getSavedMuted()) { showMutedHint(); return; }
        const savedVol = getSavedVolume();
        video.volume = savedVol > 0 ? savedVol / 100 : 0.75;
        video.muted = false;
        const p = video.play();
        if (p) p.catch(() => { video.muted = true; video.play().catch(() => {}); showUnmuteOverlay(video); });
    }).catch(() => showUnmuteOverlay(video));
}

/** Muted because the person muted it (here or on another stream): say so for a few seconds, one tap turns it on. */
function showMutedHint() {
    const container = document.getElementById('video-container');
    if (!container || document.getElementById('unmute-overlay') || document.getElementById('muted-hint')) return;
    const hint = document.createElement('button');
    hint.type = 'button';
    hint.id = 'muted-hint';
    hint.className = 'unmute-pill muted-hint';
    hint.innerHTML = '<i class="fa-solid fa-volume-xmark"></i> Sound is off · tap to turn on';
    hint.addEventListener('click', (e) => {
        e.stopPropagation();
        hint.remove();
        if (hasEmbedSoundChoice()) window.OVChannelEmbedMuted = false;
        setVolume((getSavedVolume() || 75) / 100, { muted: false });
        const video = document.getElementById('video-element');
        if (video) video.play().catch(() => {});
        const slider = document.getElementById('volume-slider');
        if (slider) slider.value = getSavedVolume() || 75;
        const volBtn = document.getElementById('btn-volume');
        if (volBtn) volBtn.innerHTML = '<i class="fa-solid fa-volume-high"></i>';
    });
    container.appendChild(hint);
    setTimeout(() => hint.remove(), 6000);
}

/* ── Player stats overlay ─────────────────────────────────────
   Toggled by the gauge button. Shows the real streaming method, codec,
   bitrate, resolution, fps and loss — measured live from the video element
   and (for WebRTC/SFU) RTCPeerConnection/Transport getStats(). */
let _statsPoll = null;
/**
 * The stats gauge polls getStats() once a second and rewrites 18 nodes. destroyPlayer() never
 * cleared it, so opening the gauge once and then navigating away left it running — holding a
 * dead player closure — for the rest of the session.
 */
window.stopPlayerStatsPoll = function stopPlayerStatsPoll() {
    if (_statsPoll) { clearInterval(_statsPoll); _statsPoll = null; }
};
let _statsPrev = null;        // { id, ts, bytes } for the chosen video inbound-rtp
// The server's word on the stream (GET /api/streams/:id/health, 12-11): how it comes in and whether its sound does.
// Asked at most every 10 s while the panel is open.
let _statsHealth = null;      // { id, at, data }
const _INGEST_WORDS = { whip: 'WHIP (OBS or another app)', rtmp: 'RTMP (OBS or another app)', browser: 'Browser (WebRTC)', webrtc: 'WebRTC', jsmpeg: 'JSMPEG', openrestream: 'OpenRe.Stream', screen: 'Screen share' };
async function _streamHealthRows() {
    const sid = typeof currentStreamId !== 'undefined' ? currentStreamId : null;
    if (!sid) return [];
    if (!_statsHealth || _statsHealth.id !== sid || Date.now() - _statsHealth.at > 10000) {
        _statsHealth = { id: sid, at: Date.now(), data: _statsHealth && _statsHealth.id === sid ? _statsHealth.data : null };
        // The slot's name (?slot=): a named unlisted stream's health answers only a read that names it.
        const sd = typeof currentStreamData !== 'undefined' ? currentStreamData : null;
        const ask = sd && Number(sd.id) === Number(sid) && sd.managed_stream_slug ? `?slot=${encodeURIComponent(sd.managed_stream_slug)}` : '';
        try {
            const r = await fetch(`/api/streams/${encodeURIComponent(sid)}/health${ask}`, { credentials: 'same-origin' });
            if (r.ok) _statsHealth.data = await r.json();
        } catch { /* the last answer stands */ }
    }
    const h = _statsHealth.data;
    if (!h) return [];
    const rows = [['Sent with', _INGEST_WORDS[h.ingest] || String(h.ingest || 'Unknown')]];
    if (h.tracks) rows.push(['Tracks in', [h.tracks.video ? 'video' : null, h.tracks.audio ? 'audio' : null].filter(Boolean).join(' + ') || 'none yet']);
    const a = h.audio || {};
    if (a.state === 'silent') {
        const m = Math.round((a.silent_for_s || 0) / 60);
        rows.push(['Sound', m >= 1 ? `None from the streamer for ${m} min` : 'None from the streamer']);
    } else if (a.state === 'sound') rows.push(['Sound', `Heard (peak ${Math.round(a.peak_db)} dB)`]);
    else if (h.tracks && !h.tracks.audio) rows.push(['Sound', 'No audio track']);
    return rows;
}
let _statsPrevFrames = null;  // totalVideoFrames for the HLS/JSMPEG fps fallback

function toggleStreamStats(force) {
    const panel = document.getElementById('stream-stats-panel');
    if (!panel) return;
    const show = (force === undefined) ? (panel.style.display === 'none') : !!force;
    panel.style.display = show ? '' : 'none';
    if (show) {
        _statsPrev = null;
        _updateStreamStats();
        if (_statsPoll) clearInterval(_statsPoll);
        _statsPoll = setInterval(_updateStreamStats, 1000);
    } else if (_statsPoll) {
        clearInterval(_statsPoll); _statsPoll = null;
    }
}

function _getStatsSource() {
    // The mediasoup recv Transport exposes getStats()
    if (typeof player !== 'undefined' && player) {
        if (player._sfuRecvTransport && typeof player._sfuRecvTransport.getStats === 'function') return player._sfuRecvTransport;
    }
    return null;
}

async function _updateStreamStats() {
    const body = document.getElementById('stream-stats-body');
    if (!body) return;
    const vid = document.getElementById('video-element');
    const rows = [];
    let method = 'Unknown';
    try { method = (typeof _getPlayerProtocolLabel === 'function') ? _getPlayerProtocolLabel(playerType) : (typeof playerType !== 'undefined' ? playerType : 'Unknown'); } catch { /* */ }
    rows.push(['Watching with', method || 'Unknown']);
    for (const r of await _streamHealthRows()) rows.push(r);
    let haveRes = false;
    if (vid && vid.videoWidth) { rows.push(['Resolution', `${vid.videoWidth}×${vid.videoHeight}`]); haveRes = true; }

    let codec = null, fps = null, kbps = null, loss = null, jitter = null, level = null;
    const src = _getStatsSource();
    if (src) {
        try {
            const report = await src.getStats();
            // Pick the VIDEO inbound-rtp (kind/mediaType, or one that's decoding frames).
            // On the SFU path kind isn't always tagged, so fall back to the inbound
            // with the most bytes — never audio, which caused 0 kbps / odd loss.
            let inbound = null, bestBytes = -1;
            report.forEach(st => {
                if (st.type !== 'inbound-rtp') return;
                const isVideo = st.kind === 'video' || st.mediaType === 'video' || st.frameWidth > 0 || st.framesDecoded > 0;
                if (isVideo && (st.bytesReceived || 0) > bestBytes) { inbound = st; bestBytes = st.bytesReceived || 0; }
            });
            if (!inbound) report.forEach(st => { if (st.type === 'inbound-rtp' && (st.bytesReceived || 0) > bestBytes) { inbound = st; bestBytes = st.bytesReceived || 0; } });
            // What this viewer's audio receives (0 to 1): 0 for a long time means the streamer's sound is not coming.
            report.forEach(st => { if (st.type === 'inbound-rtp' && (st.kind === 'audio' || st.mediaType === 'audio') && typeof st.audioLevel === 'number') level = st.audioLevel; });
            if (inbound) {
                if (inbound.framesPerSecond) fps = Math.round(inbound.framesPerSecond);
                if (!haveRes && inbound.frameWidth) { rows.push(['Resolution', `${inbound.frameWidth}×${inbound.frameHeight}`]); haveRes = true; }
                if (typeof inbound.packetsLost === 'number') loss = Math.max(0, inbound.packetsLost);
                if (typeof inbound.jitter === 'number') jitter = Math.round(inbound.jitter * 1000);
                const now = inbound.timestamp, bytes = inbound.bytesReceived || 0, id = inbound.id;
                if (_statsPrev && _statsPrev.id === id && bytes >= _statsPrev.bytes && now > _statsPrev.ts) {
                    kbps = Math.max(0, Math.round(((bytes - _statsPrev.bytes) * 8) / (now - _statsPrev.ts))); // bits/ms = kbit/s
                }
                _statsPrev = { id, ts: now, bytes };
                if (inbound.codecId && report.get) { const c = report.get(inbound.codecId); if (c && c.mimeType) codec = c.mimeType.replace(/^(video|audio)\//, '').toUpperCase(); }
            }
        } catch { /* getStats unavailable */ }
    }
    // FPS fallback for HLS/JSMPEG (no peer connection)
    if (fps == null && vid && vid.getVideoPlaybackQuality) {
        try {
            const q = vid.getVideoPlaybackQuality();
            if (_statsPrevFrames != null) fps = Math.max(0, q.totalVideoFrames - _statsPrevFrames);
            _statsPrevFrames = q.totalVideoFrames;
        } catch { /* */ }
    }
    if (codec) rows.push(['Codec', codec]);
    if (kbps != null) rows.push(['Bitrate', kbps >= 1000 ? (kbps / 1000).toFixed(1) + ' Mbps' : kbps + ' kbps']);
    if (fps != null) rows.push(['FPS', String(fps)]);
    if (loss != null) rows.push(['Packets lost', String(loss)]);
    if (jitter != null) rows.push(['Jitter', jitter + ' ms']);
    if (level != null) rows.push(['Audio level', level > 0.001 ? `${Math.round(20 * Math.log10(level))} dB` : 'silent']);
    if (navigator.connection && navigator.connection.effectiveType) rows.push(['Network', navigator.connection.effectiveType]);
    const esc2 = (s) => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    body.innerHTML = rows.map(([k, v]) => `<span class="ssp-k">${esc2(k)}</span><span class="ssp-v">${esc2(v)}</span>`).join('');
}

// Waking controls must not seek, even when hover reveals them instantly.
(function ovControlsWake() {
    if (typeof document === 'undefined') return;
    let held = null, until = 0, hide, entered = -120;
    const guard = (e) => {
        const t = e.type, now = performance.now();
        if (t === 'pointerenter') {
            if (e.pointerType !== 'touch' && e.target.id === 'video-container') entered = e.target.classList.contains('always-show-controls') ? -120 : now;
        } else if (t === 'pointerdown') {
            held = null; until = 0;
            const o = e.target.closest?.('#video-overlay');
            if (!o) return;
            if (+getComputedStyle(o).opacity <= .98 || e.pointerType !== 'touch' && !o.style.opacity && now - entered < 120) held = e.pointerId;
            o.style.opacity = '1';
            clearTimeout(hide);
            hide = setTimeout(() => { o.style.opacity = ''; }, 3500);
            if (held === null) return;
            e.preventDefault(); e.stopImmediatePropagation();
        } else if ((t !== 'click' || e.detail) && (held !== null || now < until)) {
            if (e.pointerId === held && t[0] === 'p') { held = null; until = t === 'pointerup' ? now + 300 : 0; }
            if (t === 'click') until = 0;
            e.preventDefault(); e.stopImmediatePropagation();
        }
    };
    for (const t of 'pointerenter pointerdown touchstart mousedown pointerup touchend mouseup pointercancel touchcancel click'.split(' '))
        document.addEventListener(t, guard, { capture: true, passive: false });
})();
