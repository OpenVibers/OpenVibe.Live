'use strict';
/* ═══════════════════════════════════════════════════════════════
   broadcast-workspace.js — Managed-stream workspace UI.

   State model (3 explicit classes):

   A. Persistent stream profile (server-backed, per managed stream):
      Structured columns: title, description, category, is_nsfw,
        protocol, slug
        Saved via: PUT /streams/managed/:id  (manual Save button)
      Broadcast settings blob: bitrate, fps, resolution, browserMode,
        micOnlyImage, screenShareOpts
        Saved via: PUT /streams/broadcast-settings  (manual Save button)

   B. Device-local preferences (this browser only):
      camera deviceId, mic deviceId, screen audio prefs
        Stored in: localStorage
        Labeled clearly in UI: "This Device Only"

   C. Live-session transient state (in-memory only):
      broadcastState.streams Map — active stream state,
        tracks, connections, timers, live session id
   ═══════════════════════════════════════════════════════════════ */

/* ── Workspace state ─────────────────────────────────────────── */

let _wsState = {
    managedStreams: [],
    selectionVersion: 0,    // changes even when returning to the same slot
    selectedId: null,       // currently selected managed stream ID
    selectedMs: null,       // Class A structured fields (from managed_streams table)
    streamKey: null,        // per-managed-stream key (shown in endpoint tools)
    openreRecording: null,  // a slot OpenRestream ingests: { mode, visibility, manageUrl } — what OpenRestream will really record
    profile: {},            // Class A blob: { bitrate, fps, resolution, browserMode, ... }
    dirty: false,           // any unsaved change (stream fields or profile blob)
    saving: false,
    history: [],
    activeTab: 'profile',   // current workspace tab
    _liveStatsTimer: null,  // interval for updating live stats
};

/* ── Init ────────────────────────────────────────────────────── */

// PowerChat relay controls only make sense for streamers with a connected PowerChat
// account — everything with .bc-ws-pc-only stays hidden until /powerchat/status says so.
async function _wsLoadPowerchatStatus() {
    let connected = false;
    try { const st = await api('/powerchat/status'); connected = !!(st && st.enabled && st.configured && st.connected); } catch { /* */ }
    _wsState.powerchatConnected = connected;
    document.body.classList.toggle('ws-has-powerchat', connected);
}

async function initBroadcastWorkspace() {
    _wsLoadPowerchatStatus();
    await _wsLoadManagedStreams();
    _wsRenderSidebar();
    if (_wsState.managedStreams.length > 0) {
        // Reopen the slot this device last had open, if it still exists.
        let openId = _wsState.managedStreams[0].id;
        try {
            const lastId = parseInt(localStorage.getItem('openvibe-ws-last-slot'), 10);
            if (lastId && _wsState.managedStreams.some(ms => ms.id === lastId)) openId = lastId;
        } catch { /* */ }
        await _wsSelectStream(openId);
    } else {
        _wsShowEmpty();
    }
}

async function _wsLoadManagedStreams() {
    try {
        const [data, ch] = await Promise.all([api('/streams/managed'), api('/streams/channel').catch(() => null)]);
        _wsState.managedStreams = data.managed_streams || [];
        _wsState.chatMomentsOffered = !!data.chat_moments_offered;   // the server's switch for "Clip when chats jump"
        _wsState.pollsOffered = !!data.everybody_plays_offered;   // the server's switch for "Ask everybody" (LIVE_POLLS)
        _wsState.captionsOffered = !!data.encoder_captions_offered;   // LIVE_CAPTIONS and the live transcript: Captions for an encoder
        _wsState.raidOffered = !!data.raid_offered;   // the server's switch for Raid (LIVE_RAID): beside Stop Stream and End
        { const raid = document.getElementById('bc-btn-raid'); if (raid) raid.style.display = _wsState.raidOffered ? '' : 'none'; }
        // The account's recording visibility (Dashboard, Recordings), which a slot with none of its own follows.
        const c = (ch && (ch.channel || ch)) || {};
        _wsState.channel = c;
        _wsState.channelKnown = !!ch;   // a failed read keeps {}: the AI card leaves out what it cannot know
        // Unknown after a failed read: the menus then say "Account default" without guessing Public.
        _wsState.accountVis = ch ? { vod: c.default_vod_visibility || 'public', clip: c.default_clip_visibility || 'public' } : null;
    } catch {
        _wsState.managedStreams = [];
    }
}

const _WS_VIS_NAME = { public: 'Public', unlisted: 'Unlisted (link only)', private: 'Private' };
/** A slot's visibility menu: "Account default (…)" first (the slot follows the account), then its own choices. */
function _wsVisOptions(own, kind) {
    const account = _wsState.accountVis && _WS_VIS_NAME[_wsState.accountVis[kind]];
    const mine = own || '';
    return [['', account ? `Account default (${account})` : 'Account default'], ['public', 'Public'], ['unlisted', 'Unlisted (link only)'], ['private', 'Private']]
        .map(([v, label]) => `<option value="${v}" ${mine === v ? 'selected' : ''}>${esc(label)}</option>`).join('');
}

/* ── Sidebar ─────────────────────────────────────────────────── */

function _wsRenderSidebar() {
    const list = document.getElementById('bc-ws-list');
    if (!list) return;
    const add = '<button type="button" class="gl-slot gl-slot--add" onclick="showCreateManagedStreamModal()" title="New slot"><i class="fa-solid fa-plus" aria-hidden="true"></i><span>New slot</span></button>';
    // No streams yet: the first-run card below has the ways to start, so the row stays empty (two "make one" buttons
    // that did the same thing confused new streamers).
    if (_wsState.managedStreams.length === 0) {
        list.innerHTML = '';
        return;
    }
    // Live slots first, so the one that is on air is never off the end of the row (the list's own order otherwise).
    const ordered = _wsState.managedStreams.map((ms, i) => ({ ms, i, live: _wsIsManagedStreamLive(ms.id) }))
        .sort((a, b) => (b.live - a.live) || (a.i - b.i)).map((x) => x.ms);
    list.innerHTML = ordered.map(ms => {
        const isSelected = ms.id === _wsState.selectedId;
        const isLive = _wsIsManagedStreamLive(ms.id);
        const method = ms.streaming_method || ms.protocol;
        return `<button type="button" class="gl-slot${isSelected ? ' is-on' : ''}${isLive ? ' is-live' : ''}" aria-pressed="${isSelected}" onclick="wsSelectStream(${ms.id})"
                title="${esc(_wsMethodLabel(method))}${ms.slug ? ' · /' + esc(ms.slug) : ''}">
                <i class="fa-solid fa-${_glMethodIcon(method, ms.browser_mode)}" aria-hidden="true"></i>
                <span class="gl-slot-name">${esc(ms.title || 'Untitled')}</span>
                ${isLive ? '<span class="gl-slot-live"><span class="gl-slot-live-dot" aria-hidden="true"></span>Live</span>' : ''}
                ${ms.unlisted ? '<span class="gl-unlisted-chip">Unlisted</span>' : ''}
            </button>`;
    }).join('') + add;
}

/** Human-readable method label for sidebar/panel */
function _wsMethodLabel(method) {
    if (method === 'browser') return 'Browser';
    if (method === 'whip') return 'WHIP';
    if (method === 'rtmp') return 'RTMP';
    if (method === 'cli') return 'CLI / FFmpeg';
    // Legacy protocol fallback
    if (method === 'webrtc') return 'Browser';
    if (method === 'jsmpeg') return 'CLI / FFmpeg';
    return (method || 'browser').toUpperCase();
}

/** The stream live on this slot right now, from any device (the server's list of your live streams), or null. */
function _wsLiveStreamFor(managedStreamId) {
    const id = Number(managedStreamId);
    return (window._bcMyLive || []).find((st) => Number(st.managed_stream_id) === id) || null;
}

// Live from this browser, or from anywhere (12-05, the owner: a slot live from another device showed no sign of it, so
// "Resume your stream" appeared under a different slot and nothing said which one was live).
function _wsIsManagedStreamLive(managedStreamId) {
    if (_wsLiveStreamFor(managedStreamId)) return true;
    if (!broadcastState?.streams) return false;
    for (const [, ss] of broadcastState.streams) {
        if (ss.streamData?.managed_stream_id === managedStreamId) return true;
    }
    return false;
}

/* ── Stream selection ────────────────────────────────────────── */

// Public – called from sidebar onclick
async function wsSelectStream(managedStreamId) {
    if (_wsState.selectedId === managedStreamId) return;
    await _wsFlushSave();
    await _wsSelectStream(managedStreamId);
}

function _wsSelectionCurrent(id, version) {
    return _wsState.selectedId === id && _wsState.selectionVersion === version;
}

async function _wsSelectStream(managedStreamId) {
    const version = ++_wsState.selectionVersion;
    _wsState.openreRecording = null;
    _wsState.selectedId = managedStreamId;
    _wsState.selectedMs = _wsState.managedStreams.find(ms => ms.id === managedStreamId) || null;
    _wsState.dirty = false;
    // Remember the last-opened slot for this device so it reopens next visit.
    try { localStorage.setItem('openvibe-ws-last-slot', String(managedStreamId)); } catch { /* */ }
    _wsRenderSidebar();

    const panel = document.getElementById('bc-ws-panel');
    const empty = document.getElementById('bc-ws-empty');
    if (empty) empty.style.display = 'none';
    if (panel) {
        panel.style.display = '';
        panel.innerHTML = '<div class="gl-loading" aria-busy="true"><span></span><span></span><span></span></div>';
    }

    await _wsLoadProfile(managedStreamId, version);
    if (!_wsSelectionCurrent(managedStreamId, version)) return;
    _wsRenderPanel();
    _wsLoadHistory(managedStreamId, version);
}

function _wsOpenreRecordingOf(data) {
    return {
        mode: data.recording_mode || null, visibility: data.recording_visibility || null,
        manageUrl: data.openre_manage_url || null, protocol: data.recording_protocol || null,
        supported: data.recording_supported,
    };
}

async function _wsLoadProfile(managedStreamId, version = _wsState.selectionVersion) {
    try {
        const data = await api(`/streams/managed/${managedStreamId}/profile`);
        if (!_wsSelectionCurrent(managedStreamId, version)) return;
        if (data.managed_stream) {
            _wsState.selectedMs = { ..._wsState.selectedMs, ...data.managed_stream };
        }
        _wsState.streamKey = data.stream_key || null;
        // OpenRestream-ingested slot: no key in the profile, only a hint (Regenerate shows a new key once).
        _wsState.streamKeyHint = data.stream_key_hint || null;
        _wsState.profile = data.broadcast_settings || {};
        _wsState.whipUrlBase = data.whip_url_base || null;
        _wsState.whipUrlSource = data.whip_url_source || null;
        _wsState.whipUrlWarning = data.whip_url_warning || null;
        _wsState.rtmpUrl = data.rtmp_url || null;
        // OpenRestream-ingested slot: OpenRestream's WHIP and JSMPEG servers (the key goes after each).
        _wsState.openreWhipUrl = data.whip_url || null;
        _wsState.openreJsmpegUrl = data.jsmpeg_url || null;
        // OpenRestream-ingested slot: OpenRestream records it by its own setting, which is what the Recording fold shows.
        _wsState.openreRecording = data.ingest_authority === 'openre'
            ? _wsOpenreRecordingOf(data) : null;
    } catch {
        if (!_wsSelectionCurrent(managedStreamId, version)) return;
        _wsState.profile = {};
        _wsState.openreRecording = null;
        _wsState.streamKey = _wsState.selectedMs?.stream_key || null;
        _wsState.streamKeyHint = null;
        _wsState.rtmpUrl = null;
        _wsState.openreWhipUrl = null;
        _wsState.openreJsmpegUrl = null;
    }
    _wsState.dirty = false;
}

/* ── Panel rendering ─────────────────────────────────────────── */

function _wsShowEmpty() {
    const empty = document.getElementById('bc-ws-empty');
    const panel = document.getElementById('bc-ws-panel');
    if (empty) empty.style.display = '';
    if (panel) panel.style.display = 'none';
    // "Check the card, press Go live" points at a card that does not exist yet.
    _wsSubtitle(_wsState.managedStreams.length ? null : 'Make your first stream, then press Go live on its card.');
}

/** The page's line under Go Live: `text`, or (null) the line for when a stream's card is shown. */
function _wsSubtitle(text) {
    const sub = document.getElementById('bc-page-subtitle');
    if (!sub) return;
    if (sub.dataset.withCard === undefined) sub.dataset.withCard = sub.textContent;
    sub.textContent = text || sub.dataset.withCard;
}

/** First run: make a browser stream in one press and open its card, where Go live is. */
async function wsFirstBrowserStream(btn) {
    if (!currentUser) { if (typeof _broadcastSignInGate === 'function') _broadcastSignInGate(false); return; }
    if (btn) btn.disabled = true;
    try {
        const name = String(currentUser.display_name || currentUser.username || '').trim();
        const data = await api('/streams/managed', {
            method: 'POST',
            body: { title: name ? `${name}'s stream`.slice(0, 140) : 'My stream', category: '', protocol: 'webrtc', streaming_method: 'browser' },
        });
        if (data && data.managed_stream) await onManagedStreamCreated(data.managed_stream.id);
    } catch (err) {
        toast('Your stream could not be made: ' + (err?.message || 'the server did not answer'), 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
}

/** First run with OBS, an encoder or FFmpeg: the full form, with RTMP picked. */
function wsFirstAppStream() {
    showCreateManagedStreamModal();
    if (typeof _cmsSelectMethod === 'function') _cmsSelectMethod('rtmp');
}

/** A Tours link may fill the studio. The streamer still presses Go live and can edit the title. */
function toursPlaceHandoff(search) {
    try {
        const q = new URLSearchParams(search);
        const name = String(q.get('place') || '').trim().slice(0, 120);
        const url = String(q.get('place_url') || '').trim();
        if (!name || !/^https:\/\/openvibe\.tours\/place\/[a-z0-9-]+-plc_[0-9A-HJKMNP-TV-Z]{26}$/.test(url)) return null;
        return { name, url, title: `At ${name}`.slice(0, 200) };
    } catch { return null; }
}

function _wsRenderPanel() {
    const empty = document.getElementById('bc-ws-empty');
    const panel = document.getElementById('bc-ws-panel');
    if (!panel) return;

    const ms = _wsState.selectedMs;
    if (!ms) { _wsShowEmpty(); return; }

    if (empty) empty.style.display = 'none';
    _wsSubtitle(null);
    panel.style.display = '';

    const p = _wsState.profile;
    const isLive = _wsIsManagedStreamLive(ms.id);
    const placeHandoff = isLive ? null : toursPlaceHandoff(window.location.search);
    const method = ms.streaming_method || 'browser';
    const streamKey = _wsState.streamKey || _wsState.streamKeyHint || '';

    // Class C: find active session
    let liveSessionId = null;
    let liveSessionData = null;
    if (broadcastState?.streams) {
        for (const [sid, ss] of broadcastState.streams) {
            if (ss.streamData?.managed_stream_id === ms.id) {
                liveSessionId = sid;
                liveSessionData = ss;
                break;
            }
        }
    }

    // Determine browser submode from managed stream or profile
    const browserMode = ms.browser_mode || p.browserMode || 'camera';

    // An unlisted slot's address is its name only (its number counts up): none to show until the save names it.
    const link = currentUser?.username
        ? (ms.slug || !ms.unlisted ? `OpenVibe.Live${channelPath(_glAddressName(currentUser), ms.slug || ms.id)}` : '')
        : (ms.slug ? `OpenVibe.Live/${ms.slug}` : `Stream #${ms.id}`);
    const isBrowser = method === 'browser';
    const endpoint = `            <div class="bc-ws-endpoint-section">
                <div class="bc-ws-endpoint-hd">
                    <h3><i class="fa-solid fa-plug"></i> Your server and key</h3>
                </div>
                <p class="bc-ws-endpoint-note">
                    This key belongs to <strong>${esc(ms.title || 'this stream slot')}</strong>.
                    Each slot has its own stable key. Regenerating invalidates the current key immediately.
                </p>
                <div class="bc-ws-key-row">
                    <div class="bc-ws-key-display">
                        <input type="password" id="bc-ws-stream-key" class="form-input form-input-sm bc-ws-key-input"
                            value="${esc(streamKey)}" readonly autocomplete="off" spellcheck="false"
                            aria-label="Stream key">
                        <button class="btn btn-small btn-ghost bc-ws-key-toggle"
                            onclick="_wsToggleKeyVisibility()" title="Show / hide key">
                            <i class="fa-solid fa-eye" id="bc-ws-key-eye"></i>
                        </button>
                        <button class="btn btn-small btn-ghost"
                            onclick="_wsCopyStreamKey()" title="Copy stream key">
                            <i class="fa-solid fa-copy"></i>
                        </button>
                    </div>
                    <button class="btn btn-small btn-outline bc-ws-regen-btn"
                        onclick="_wsRegenerateKey(${ms.id})">
                        <i class="fa-solid fa-arrows-rotate"></i> Regen Key
                    </button>
                </div>
                <div id="bc-ws-method-endpoint">${_wsRenderMethodEndpoint(method, streamKey, ms.id)}</div>
            </div>`;

    panel.innerHTML = `
        <!-- ── Live session banner (expanded with stats) ── -->
        <div id="bc-ws-live-banner" style="${liveSessionId ? '' : 'display:none'}">
            <div class="bc-ws-live-banner">
                <div class="bc-ws-live-banner-left">
                    <span class="bc-live-badge"><i class="fa-solid fa-circle"></i> LIVE</span>
                    <span class="gl-unlisted-chip" id="gl-live-unlisted" ${ms.unlisted ? '' : 'hidden'}>Unlisted</span>
                    <div class="bc-ws-uptime-wrap">
                        <i class="fa-solid fa-clock"></i>
                        <span id="bc-ws-uptime">${liveSessionId ? _wsFormatUptime(liveSessionData?.startedAt) : ''}</span>
                    </div>
                    ${liveSessionData?.streamData
                        ? `<span class="bc-ws-live-proto-badge">${esc(_wsMethodLabel(liveSessionData.streamData.protocol))}</span>`
                        : ''}
                </div>
                <div class="bc-ws-live-banner-right">
                    <button class="btn btn-small" onclick="_wsOpenPopoutChat()" title="Popout Chat">
                        <i class="fa-solid fa-comment-dots"></i>
                    </button>
                    <button class="btn btn-small" onclick="openViewerPreview()" title="Open viewer page">
                        <i class="fa-solid fa-eye"></i> View
                    </button>
                    <button class="btn btn-small btn-danger" onclick="_wsEndStream()" title="End this stream">
                        <i class="fa-solid fa-stop"></i> End Stream
                    </button>
                </div>
            </div>
            <div class="bc-ws-live-stats" id="bc-ws-live-stats">
                <div class="bc-ws-stat">
                    <span class="bc-ws-stat-val" id="bc-ws-stat-viewers">0</span>
                    <span class="bc-ws-stat-label">Viewers</span>
                </div>
                <div class="bc-ws-stat">
                    <span class="bc-ws-stat-val" id="bc-ws-stat-uptime">0:00</span>
                    <span class="bc-ws-stat-label">Uptime</span>
                </div>
                <div class="bc-ws-stat">
                    <span class="bc-ws-stat-val" id="bc-ws-stat-bitrate">--</span>
                    <span class="bc-ws-stat-label">Bitrate</span>
                </div>
            </div>
            <!-- Raid (LIVE_RAID): "Alex is coming with 12 people", filled by raidIncoming() in public/js/raid.js -->
            <div class="raid-in" id="gl-raid-in" role="status" aria-live="polite" hidden></div>
        </div>

        <div class="gl">
        <section class="gl-card${isBrowser ? ' is-browser' : ''}" aria-label="Your stream, ready to go live">
            ${_glSourceHTML(method, browserMode)}
            <div class="gl-title-row">
                <label class="gl-title-field" for="bc-title">
                    <span class="gl-title-k">Title</span>
                    <input type="text" id="bc-title" class="gl-title"
                        value="${esc(placeHandoff?.title || ms.title || '')}"
                        placeholder="What are you streaming?" maxlength="200"
                        oninput="_wsMarkDirty()">
                    <i class="fa-solid fa-pen gl-title-pen" aria-hidden="true"></i>
                </label>
                <div class="gl-title-tools">
                <button type="button" class="gl-suggest gl-auto" id="gl-auto-title" role="switch" aria-checked="false" onclick="_glAutoTitleToggle(this)" title="Auto title: the AI keeps your title up to date with what happens on stream, in your style">
                    <i data-ov-icon="spark" aria-hidden="true"></i><span>Auto title</span><b class="gl-auto-state" id="gl-auto-state">off</b>
                </button>
                <button type="button" class="gl-auto-how" id="gl-auto-how" onclick="_glAutoTitleHow()" aria-expanded="false" title="How Auto title writes your titles, and your past titles">
                    <i data-ov-icon="sliders" aria-hidden="true"></i><span>Your style</span>
                </button>
                <span id="bc-ws-save-status" class="bc-ws-save-status" role="status" aria-live="polite"></span>
                </div>
            </div>
            <div class="gl-auto-live" id="gl-auto-live" hidden></div>
            ${placeHandoff ? `<p class="gl-place-handoff">From <a href="${esc(placeHandoff.url)}" rel="noopener">${esc(placeHandoff.name)} on OpenVibe.Tours</a>. Your stream will be linked to this place after you choose Go live.</p><input type="hidden" id="bc-place-name" value="${esc(placeHandoff.name)}"><input type="hidden" id="bc-place-url" value="${esc(placeHandoff.url)}">` : ''}
            <div class="gl-ideas gl-auto-panel" id="gl-ideas" role="group" aria-label="Auto title" hidden></div>
            <div class="gl-chips">
                ${isBrowser ? '' : `<button type="button" class="gl-chip gl-chip--link" onclick="_glCopyLink()" title="Copy your stream's address">
                    <span class="gl-chip-i" aria-hidden="true"><i class="fa-solid fa-link"></i></span><span class="gl-chip-k">Address</span><span class="gl-chip-v" id="gl-link">${esc(link)}</span><i class="fa-regular fa-copy gl-chip-end" aria-hidden="true"></i>
                </button>`}
                <label class="gl-chip gl-chip--mature" title="18+: viewers confirm once that they are 18 or older before it plays">
                    <input type="checkbox" id="bc-nsfw" ${_glIsAdult(ms) ? 'checked' : ''} onchange="_glSetAdult(this.checked)">
                    <span class="gl-chip-i" aria-hidden="true"><i class="fa-solid fa-triangle-exclamation"></i></span><span class="gl-chip-k">18+</span><b class="gl-chip-v" id="gl-mature-v">${_glIsAdult(ms) ? 'on' : 'off'}</b>
                </label>
                <button type="button" class="gl-chip" onclick="_wsOpenPopoutChat()" title="Open your chat in its own window">
                    <span class="gl-chip-i" aria-hidden="true"><i class="fa-solid fa-comment-dots"></i></span><span class="gl-chip-k">Chat</span><b class="gl-chip-v">Open</b>
                </button>
            </div>

            ${isBrowser ? `
            <div class="bc-ws-golive-section is-browser" id="bc-ws-golive-section"${liveSessionId ? ' style="display:none"' : ''}>
            ${_glPreviewHTML(browserMode)}
                <!-- Class B: device-local choices (browser only): one card, a row each for the camera, its lens and
                     the microphone; remembered on this device, never saved with the slot. -->
                <div id="bc-ws-device-wrap">
                    <div id="bc-perm-request" class="bc-perm-request gl-allow">
                        <span class="gl-allow-mark ov-mark" data-size="48" data-tone="brand" aria-hidden="true"></span>
                        <strong id="gl-allow-title">${browserMode === 'mic_only' ? 'Turn on your microphone to go live' : 'Turn on your camera to go live'}</strong>
                        <p class="bc-perm-hint"><i class="fa-solid fa-shield-halved" aria-hidden="true"></i>
                            <span id="bc-perm-hint-text">${_wsPermHint(browserMode)}</span></p>
                        <!-- Three steps, ticked as they happen (the owner, 11-12: a streamer on a phone, "I don't understand …
                             my brain too tired to figure it out"). The fix box says what went wrong and what to tap. -->
                        <ol class="gl-steps" id="gl-steps" aria-label="Going live in three steps">
                            <li class="is-now" data-step="1"><span class="gl-step-n" aria-hidden="true">1</span><span>${browserMode === 'mic_only' ? 'Turn on your microphone' : 'Turn on your camera'}</span></li>
                            <li data-step="2"><span class="gl-step-n" aria-hidden="true">2</span><span>${browserMode === 'mic_only' ? 'Check the sound meter moves' : 'Check how you look and sound'}</span></li>
                            <li data-step="3"><span class="gl-step-n" aria-hidden="true">3</span><span>Press Go Live</span></li>
                        </ol>
                        <div class="gl-fix" id="gl-fix" role="alert" hidden></div>
                        <button id="bc-perm-btn" class="btn btn-primary" type="button"
                            onclick="requestMediaPermissions()">
                            <i class="fa-solid fa-video" aria-hidden="true"></i><span id="bc-perm-btn-text">Turn on camera</span>
                        </button>
                        <button type="button" class="gl-allow-other" onclick="_glOtherWays()">Use a screen or an app instead</button>
                        <p id="bc-perm-debug" hidden></p>
                    </div>
                    <div id="bc-device-selects" style="display:none">
                        <div class="gl-device-sheet-head"><strong>Camera settings</strong><button type="button" onclick="_glCloseDeviceSheet()" aria-label="Close camera settings"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></div>
                        <div class="bc-setup-card">
                            <div class="bc-setup-item" id="bc-ws-camera-group">
                                <div class="bc-setup-row">
                                    <span class="bc-setup-label"><i class="fa-solid fa-camera" aria-hidden="true"></i>Camera</span>
                                    <div class="bc-cam-select-row bc-setup-pick">
                                        <span class="bc-setup-val" data-pick-for="bc-create-camera" data-pick-default="Automatic">Automatic</span>
                                        <i class="fa-solid fa-chevron-down bc-setup-chev" aria-hidden="true"></i>
                                        <select id="bc-create-camera" class="bc-setup-native" aria-label="Camera">
                                            <option value="default">Automatic</option>
                                        </select>
                                    </div>
                                </div>
                            </div>
                            <div class="bc-setup-item" id="bc-ws-audio-group">
                                <div class="bc-setup-row">
                                    <span class="bc-setup-label"><i class="fa-solid fa-microphone" aria-hidden="true"></i>Microphone</span>
                                    <div class="bc-setup-pick">
                                        <span class="bc-setup-val" data-pick-for="bc-create-audio" data-pick-default="Automatic">Automatic</span>
                                        <i class="fa-solid fa-chevron-down bc-setup-chev" aria-hidden="true"></i>
                                        <select id="bc-create-audio" class="bc-setup-native" aria-label="Microphone">
                                            <option value="default">Automatic</option>
                                        </select>
                                    </div>
                                </div>
                                <label class="bc-setup-row bc-setup-sub bc-setup-switch">
                                    <span class="bc-setup-label">Cut background noise</span>
                                    <span class="bc-setup-pick">For a noisy place</span>
                                    <span class="bc-toggle"><input type="checkbox" role="switch" id="gl-noise-cut" onchange="_bcSetNoiseCut(this.checked)"${broadcastState.settings.noiseSuppression ? ' checked' : ''}><span class="bc-toggle-slider"></span></span>
                                </label>
                            </div>
                        </div>
                        <div class="gl-device-extras"><label>Resolution <select id="gl-sheet-resolution" onchange="document.getElementById('bc-ws-resolution').value=this.value;document.getElementById('bc-ws-resolution').dispatchEvent(new Event('change',{bubbles:true}))"><option value="480">480p</option><option value="720" selected>720p</option><option value="1080">1080p</option></select></label><label>Mirror my preview <input id="gl-sheet-mirror" type="checkbox" onchange="_glSheetMirror(this.checked)"></label></div>
                        <p class="bc-setup-note">
                            <span>Remembered on this device</span>
                            <button type="button" class="bc-setup-link" onclick="refreshDeviceLists()"><i class="fa-solid fa-rotate" aria-hidden="true"></i> Refresh devices</button>
                        </p>
                    </div>
                </div>

                <!-- Screen-share hidden defaults -->
                <input type="checkbox" id="bc-screen-mic-enabled" checked style="display:none">
                <input type="checkbox" id="bc-screen-cam-enabled" style="display:none">
                <input type="checkbox" id="bc-screenPreferCurrentTab-create" style="display:none">
                <select id="bc-screenSystemAudio-create" style="display:none"><option value="include" selected>Include</option><option value="auto">Auto</option><option value="exclude">Exclude</option></select>
                <select id="bc-screenSelfBrowser-create" style="display:none"><option value="exclude" selected>Exclude</option><option value="include">Include</option></select>
                <select id="bc-screenSurfaceSwitching-create" style="display:none"><option value="include" selected>Allow</option><option value="exclude">Disallow</option></select>
                <select id="bc-screen-audio" style="display:none"><option value="default">Automatic</option></select>
                <select id="bc-screen-camera" style="display:none"><option value="default">Automatic</option></select>

                ${_wsPreflight(browserMode)}

                <!-- What went wrong when Go Live was pressed and the camera or the screen gave nothing (broadcast.js
                     _goLiveMediaProblem): the cause, and what can be pressed. No stream was made. -->
                <div class="gl-fix" id="gl-golive-fix" role="alert" hidden></div>

                <!-- The AI card for someone who has never streamed (_glAiIntroLoad): before Go live, never over it. -->
                <section class="gl-ai-intro" id="gl-ai-intro" aria-labelledby="gl-ai-intro-title" hidden></section>
                <div class="gl-go-bar" id="gl-go-bar">
                <button class="btn btn-primary btn-lg bc-ws-golive-btn${browserMode !== 'screen' && !window._glCameraAllowed ? ' is-waiting' : ''}"
                    onclick="goLiveFromWorkspace()" id="bc-ws-golive-btn">
                    <span class="gl-go-main"><i class="fa-solid fa-tower-broadcast"></i> Go Live</span>
                    <small class="gl-go-sub" id="gl-go-sub"${browserMode !== 'screen' && !window._glCameraAllowed ? '' : ' hidden'}>${browserMode === 'mic_only' ? 'Turns on your microphone first' : 'Turns on your camera first'}</small>
                </button>
                ${browserMode === 'screen' ? '' : `<button type="button" class="gl-test-btn" id="gl-test-btn" onclick="_glPreviewOpen()">
                    <i class="fa-solid fa-eye" aria-hidden="true"></i><span id="gl-test-label">Preview</span><small>How viewers see you, only you</small>
                </button>`}
                </div>
                <!-- Where viewers find it (12-14, the owner: "make the link copyable … style it more like a link"): the address is a
                     real link (a new tab, so this setup stays) with Copy beside it. On a browser slot it is the one place
                     the address shows; the other methods keep the Address chip above. -->
                <div class="gl-live-at">
                    <span class="gl-live-at-k">Live at</span>
                    <a class="gl-live-at-a" id="gl-link" href="https://${esc(link)}" target="_blank" rel="noopener">${esc(link)}</a>
                    <button type="button" class="gl-live-at-copy" onclick="_glCopyLink()" title="Copy your stream's address" aria-label="Copy your stream's address"><i class="fa-regular fa-copy" aria-hidden="true"></i></button>
                </div>
            </div>
            ` : `
            ${_glAppPickHTML(method)}
            ${liveSessionId ? '' : '<section class="gl-ai-intro" id="gl-ai-intro" aria-labelledby="gl-ai-intro-title" hidden></section>'}
            <div class="gl-wait" id="bc-ws-golive-section" aria-live="polite"${liveSessionId ? ' style="display:none"' : ''}>
                <span class="gl-wait-dot" aria-hidden="true"></span>
                <div>
                    <b>Waiting for your ${method === 'rtmp' ? 'streaming app' : method === 'whip' ? 'WHIP encoder' : 'encoder'}…</b>
                    <small>This stream goes live by itself when ${method === 'rtmp' ? 'your app connects over RTMP'
                        : method === 'whip' ? 'your encoder connects over WHIP'
                        : 'FFmpeg or your tool sends to the address below'}. Nothing to press here.</small>
                </div>
            </div>
            ${_glCaptionsHTML(ms)}
            ${endpoint}
            `}
        </section>

        <div class="gl-folds">
            <details class="gl-fold" id="gl-details">
                <summary><i class="fa-solid fa-pen" aria-hidden="true"></i><span class="bc-sum-title">Details</span><small class="bc-sum-val" id="gl-details-sum">${_glDetailsSummary(ms)}</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                <div class="gl-fold-body">
                <div class="form-group">
                    <label>Description</label>
                    <textarea id="bc-description" class="form-input" rows="2"
                        placeholder="Optional description\u2026" maxlength="500"
                        oninput="_wsMarkDirty()">${esc(ms.description || '')}</textarea>
                </div>

                <!-- URL Slug -->
                <div class="form-group">
                    <label>URL Slug <span class="muted">(optional)</span></label>
                    <div style="display:flex;align-items:center;gap:6px">
                        <span class="muted" style="font-size:0.82rem;white-space:nowrap">OpenVibe.Live/@${esc(currentUser?.username || '')}/</span>
                        <input type="text" id="bc-slug" class="form-input form-input-sm"
                            value="${esc(ms.slug || '')}" placeholder="my-stream" maxlength="32"
                            oninput="_wsMarkDirty()">
                    </div>
                </div>
                <!-- 18+ is the card's own chip (12-12, the owner: "18+ and mature should be the same shit"): one switch, one
                     name. The other labels are noticed by the AI as the stream runs (server/ai/stream-memory-job.js). -->
                <div class="gl-switches" role="group" aria-label="Who sees what">
                    <label class="ovk-set-row ovk-set-switch">
                        <span class="ovk-set-text"><b>AI summary in your About</b><small>The AI's write-up of your past streams, beside your own words</small></span>
                        <input type="checkbox" class="ovk-switch" id="gl-ai-about" data-gl-flag="ai_about" role="switch" ${_glChannelFlag('ai_about') ? 'checked' : ''} onchange="_glSetChannelFlag('ai_about', this)">
                    </label>
                    <label class="ovk-set-row ovk-set-switch">
                        <span class="ovk-set-text"><b>AI Moments from your streams</b><small>Highlights the AI finds and posts; off leaves it to your own clips</small></span>
                        <input type="checkbox" class="ovk-switch" id="gl-ai-moments" data-gl-flag="ai_moments" role="switch" ${_glChannelFlag('ai_moments') ? 'checked' : ''} onchange="_glSetChannelFlag('ai_moments', this)">
                    </label>
                    ${_wsState.raidOffered && _wsState.channelKnown ? `<label class="ovk-set-row">
                        <span class="ovk-set-text"><b>Who may raid you</b><small>A raid brings another streamer's viewers to you</small></span>
                        <select class="form-input form-input-sm" id="gl-raids-from" style="width:auto;min-height:44px" onchange="_glSetRaidsFrom(this)">
                            ${[['everyone', 'Everyone'], ['follows', 'People I follow'], ['nobody', 'Nobody']].map(([v, t]) => `<option value="${v}"${(_wsState.channel?.raids_from || 'everyone') === v ? ' selected' : ''}>${t}</option>`).join('')}
                        </select>
                    </label>` : ''}
                </div>
                </div>
            </details>
            <!-- Restream Destinations -->
            <details class="gl-fold" id="bc-ws-restream-details">
                <summary><i class="fa-solid fa-share-nodes" aria-hidden="true"></i><span class="bc-sum-title">Restreams</span><small class="bc-sum-val" id="gl-rs-sum">…</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                <div class="bc-ws-slot-settings-inner">
                    <p class="muted" style="font-size:0.82rem;margin-bottom:10px">
                        Stream this slot to external platforms (Twitch, YouTube, Kick, etc.). Each slot can have its own destinations.
                    </p>
                    <div id="bc-ws-restream-list" class="bc-ws-restream-list">
                        <div class="bc-ws-loading">Loading your destinations…</div>
                    </div>
                    <button id="ws-add-restream-destination" class="btn btn-small btn-outline" style="margin-top:8px" onclick="_wsAddRestreamDest()">
                        <i class="fa-solid fa-plus"></i> Add Destination
                    </button>
                </div>
            </details>


            <details class="gl-fold" id="gl-how">
                <summary><i class="fa-solid fa-${_glMethodIcon(method, browserMode)}" aria-hidden="true"></i><span class="bc-sum-title">Capture options</span><small class="bc-sum-val" id="gl-how-sum">${esc(_glHowSummary(method, browserMode))}</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                <div class="gl-fold-body bc-ws-col--method">
                <!-- ═══ Streaming Method ═══ -->
                <div class="form-group">
                    <label>Where the picture comes from</label>
                    <div class="bc-method-picker bc-method-picker-sm" id="bc-ws-method-picker" role="radiogroup" aria-label="Streaming method">
                        ${_wsRenderMethodCards(method)}
                    </div>
                    <p class="bc-pick-hint" id="bc-ws-method-hint">${esc(_wsPickHint('method', method))}</p>
                </div>

                <!-- ═══ Browser Sub-mode (only when method is browser) ═══ -->
                <div id="bc-ws-browser-submodes" style="${method === 'browser' ? '' : 'display:none'}">
                    <div class="form-group">
                        <label>What your browser sends</label>
                        <div class="bc-method-picker bc-method-picker-sm" id="bc-ws-browser-mode-picker" role="radiogroup" aria-label="Browser capture mode">
                            ${_wsRenderBrowserModeCards(browserMode)}
                        </div>
                        <p class="bc-pick-hint" id="bc-ws-mode-hint">${esc(_wsPickHint('mode', browserMode))}</p>
                    </div>

                    <!-- Microphone Only: image upload -->
                    <div id="bc-ws-mic-only-opts" style="${browserMode === 'mic_only' ? '' : 'display:none'}">
                        <div class="form-group">
                            <label class="bc-file-pick" for="bc-ws-mic-image">
                                <span id="bc-ws-mic-image-preview" class="bc-ws-mic-image-preview">
                                    ${p.micOnlyImage ? `<img src="${esc(p.micOnlyImage)}" alt="">` : '<i class="fa-solid fa-image" aria-hidden="true"></i>'}
                                </span>
                                <span class="bc-file-pick-text"><b>Picture viewers see</b><small>Shown instead of video. Square, 400\u00d7400 or larger, up to 2 MB.</small></span>
                                <span class="bc-file-pick-btn">${p.micOnlyImage ? 'Change' : 'Choose'}</span>
                            </label>
                            <input type="file" id="bc-ws-mic-image" accept="image/*" class="bc-visually-hidden"
                                onchange="_wsMicImageChanged(this)">
                        </div>
                    </div>

                    <!-- Screen Share options -->
                    <div id="bc-ws-screen-opts" style="${browserMode === 'screen' ? '' : 'display:none'}">
                        <div class="bc-ws-screen-info">
                            <i class="fa-solid fa-circle-info"></i>
                            <span>Screen capture is requested when you click Go Live. Toggle the options below to add microphone or camera to your screen share.</span>
                        </div>

                        <div class="bc-ws-screen-section">
                            <label class="bc-ws-screen-section-label">Audio Sources</label>
                            <div class="bc-ws-screen-perm-item">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-screen-mic" ${(p.screenMic !== false) ? 'checked' : ''} onchange="_wsScreenMicToggle(this.checked)">
                                    <i class="fa-solid fa-microphone"></i> Microphone
                                </label>
                                <div id="bc-ws-screen-mic-device" class="bc-ws-screen-device-inline" style="display:none">
                                    <div style="display:flex;gap:4px;align-items:center">
                                        <select id="bc-ws-screen-mic-select" class="form-input form-input-sm" style="max-width:240px;flex:1" onchange="_wsOnMicDeviceChange()">
                                            <option value="default">Default Microphone</option>
                                        </select>
                                        <button type="button" class="btn btn-small btn-ghost" title="Refresh device list" onclick="refreshDeviceLists()" style="flex-shrink:0;padding:4px 7px"><i class="fa-solid fa-rotate"></i></button>
                                    </div>
                                    <div id="bc-ws-mic-meter-wrap" class="bc-mic-meter-wrap" style="display:none">
                                        <canvas id="bc-ws-mic-meter" class="bc-mic-meter" width="360" height="22"></canvas>
                                        <span id="bc-ws-mic-meter-status" class="bc-mic-meter-status">Listening…</span>
                                    </div>
                                </div>
                                <div id="bc-ws-screen-mic-perm" class="bc-ws-screen-perm-inline" style="display:none">
                                    <button class="btn btn-small btn-outline" onclick="_wsRequestMicPermission()">
                                        <i class="fa-solid fa-shield-halved"></i> Allow Microphone Access
                                    </button>
                                </div>
                            </div>
                            <div class="bc-ws-screen-perm-item" style="margin-top:6px">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-screen-sysaudio" ${(p.screenSysAudio !== false) ? 'checked' : ''} onchange="_wsMarkDirty();_wsUpdateCaptureSummary()">
                                    <i class="fa-solid fa-volume-high"></i> System / Tab Audio
                                </label>
                                <p class="muted" style="font-size:0.75rem;margin:2px 0 0 26px">Included in screen capture prompt. Chrome/Edge only.</p>
                            </div>
                        </div>

                        <div class="bc-ws-screen-section">
                            <label class="bc-ws-screen-section-label">Camera Overlay (PiP)</label>
                            <div class="bc-ws-screen-perm-item">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-screen-cam" ${p.screenCam ? 'checked' : ''} onchange="_wsScreenCamToggle(this.checked)">
                                    <i class="fa-solid fa-video"></i> Show camera as picture-in-picture
                                </label>
                                <div id="bc-ws-screen-cam-perm" class="bc-ws-screen-perm-inline" style="display:none">
                                    <button class="btn btn-small btn-outline" onclick="_wsRequestCamPermission()">
                                        <i class="fa-solid fa-shield-halved"></i> Allow Camera Access
                                    </button>
                                </div>
                                <div id="bc-ws-screen-cam-device" class="bc-ws-screen-device-inline" style="display:none">
                                    <div class="form-group" style="margin:0">
                                        <label style="font-size:0.78rem">Camera</label>
                                        <div style="display:flex;gap:4px;align-items:center">
                                            <select id="bc-ws-screen-cam-select" class="form-input form-input-sm" style="max-width:240px;flex:1" onchange="_wsOnCamDeviceChange()">
                                                <option value="default">Default Camera</option>
                                            </select>
                                            <button type="button" class="btn btn-small btn-ghost" title="Refresh device list" onclick="refreshDeviceLists()" style="flex-shrink:0;padding:4px 7px"><i class="fa-solid fa-rotate"></i></button>
                                        </div>
                                    </div>
                                </div>
                            </div>
                            <div id="bc-ws-screen-pip-opts" style="${p.screenCam ? '' : 'display:none'}">
                                <div class="form-group" style="margin:6px 0 0">
                                    <label style="font-size:0.78rem" for="bc-ws-screen-cam-mode">How the camera goes out</label>
                                    <select id="bc-ws-screen-cam-mode" class="form-input form-input-sm" onchange="_wsMarkDirty()">
                                        <option value="stream"${(p.screenCamMode || 'stream') === 'stream' ? ' selected' : ''}>Its own stream: its own VOD, viewers move or hide it</option>
                                        <option value="overlay"${p.screenCamMode === 'overlay' ? ' selected' : ''}>Drawn into the screen share: restreams show it too</option>
                                    </select>
                                    <small class="muted" style="font-size:0.74rem">As its own stream, the camera goes live on a slot of its own, shown over this one where you put it below. Twitch, YouTube and other restreams get the screen only.</small>
                                </div>
                                <div class="bc-ws-row" style="margin-top:6px">
                                    <div class="form-group" style="margin:0;flex:1">
                                        <label style="font-size:0.78rem">Position</label>
                                        <select id="bc-ws-screen-pip-pos" class="form-input form-input-sm" onchange="_wsMarkDirty()">
                                            <option value="bottom-right"${(p.screenPipPos || 'bottom-right') === 'bottom-right' ? ' selected' : ''}>Bottom Right</option>
                                            <option value="bottom-left"${p.screenPipPos === 'bottom-left' ? ' selected' : ''}>Bottom Left</option>
                                            <option value="top-right"${p.screenPipPos === 'top-right' ? ' selected' : ''}>Top Right</option>
                                            <option value="top-left"${p.screenPipPos === 'top-left' ? ' selected' : ''}>Top Left</option>
                                        </select>
                                    </div>
                                    <div class="form-group" style="margin:0;flex:1">
                                        <label style="font-size:0.78rem">Size</label>
                                        <select id="bc-ws-screen-pip-size" class="form-input form-input-sm" onchange="_wsMarkDirty()">
                                            <option value="small"${(p.screenPipSize || 'small') === 'small' ? ' selected' : ''}>Small</option>
                                            <option value="medium"${p.screenPipSize === 'medium' ? ' selected' : ''}>Medium</option>
                                            <option value="large"${p.screenPipSize === 'large' ? ' selected' : ''}>Large</option>
                                        </select>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div class="bc-ws-screen-section">
                            <label class="bc-ws-screen-section-label">What gets captured</label>
                            <div id="bc-ws-capture-summary"></div>
                        </div>

                        <details class="bc-ws-quality bc-ws-screen-quality">
                            <summary><i class="fa-solid fa-film"></i><span class="bc-sum-title">Screen quality</span><small class="bc-sum-val">${esc(p.screenResolution || '1080')}p · ${esc(p.screenFps || '30')} fps<span class="bc-sum-more"> · ${esc(p.screenBitrate || 3000)} kbps</span></small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                            <div class="bc-ws-quality-inner bc-ws-row">
                                <div class="form-group" style="margin:0;flex:1">
                                    <label style="font-size:0.82rem">Resolution</label>
                                    <select id="bc-ws-screen-resolution" class="form-input form-input-sm" onchange="_wsMarkDirty()">
                                        ${['720', '1080', '1440', '2160'].map(r =>
                                            `<option value="${r}"${(p.screenResolution || '1080') === r ? ' selected' : ''}>${r}p</option>`).join('')}
                                    </select>
                                </div>
                                <div class="form-group" style="margin:0;flex:1">
                                    <label style="font-size:0.82rem">FPS</label>
                                    <select id="bc-ws-screen-fps" class="form-input form-input-sm" onchange="_wsMarkDirty()">
                                        ${['15', '24', '30', '60'].map(f =>
                                            `<option value="${f}"${(p.screenFps || '30') === f ? ' selected' : ''}>${f}</option>`).join('')}
                                    </select>
                                </div>
                                <div class="form-group" style="margin:0;flex:2">
                                    <label style="font-size:0.82rem">Bitrate (kbps)</label>
                                    <input type="number" id="bc-ws-screen-bitrate" class="form-input form-input-sm"
                                        value="${p.screenBitrate || 3000}" min="500" max="12000" step="100"
                                        oninput="_wsMarkDirty()">
                                </div>
                            </div>
                        </details>
                    </div>
                </div>

                </div>
            </details>

                <!-- Video quality defaults (Class A blob, browser method only) -->
                <div id="bc-ws-quality-wrap" style="${method === 'browser' ? '' : 'display:none'}">
                <details class="gl-fold bc-ws-quality" id="gl-quality">
                    <summary><i class="fa-solid fa-film"></i><span class="bc-sum-title">Video quality</span><small class="bc-sum-val">${_wsQualitySummaryHTML(p.resolution || '720', p.fps || '30', p.bitrate || 2500)}</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="gl-q">
                        <div class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>Picture</b><small>How sharp: higher needs a faster connection</small></span>
                            <div class="ovk-seg gl-seg" role="radiogroup" aria-label="Resolution">${['360', '480', '720', '1080', '1440'].map((r) => `<label><input type="radio" name="gl-q-res" value="${r}"${(p.resolution || '720') === r ? ' checked' : ''} onchange="_glQSet('bc-ws-resolution', this.value)"><span>${r}p</span></label>`).join('')}</div>
                        </div>
                        <div class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>Smoothness</b><small>Frames a second: 60 for games and fast motion</small></span>
                            <div class="ovk-seg gl-seg" role="radiogroup" aria-label="Frames a second">${['24', '30', '60'].map((f) => `<label><input type="radio" name="gl-q-fps" value="${f}"${(p.fps || '30') === f ? ' checked' : ''} onchange="_glQSet('bc-ws-fps', this.value)"><span>${f} fps</span></label>`).join('')}</div>
                        </div>
                        <div class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>Bitrate <output id="gl-q-kbps">${(p.bitrate || 2500) >= 1000 ? ((p.bitrate || 2500) / 1000) + ' Mbps' : (p.bitrate || 2500) + ' kbps'}</output></b><small>More detail in motion; your upload must keep up</small></span>
                            <input type="range" id="gl-q-range" class="gl-q-range" min="500" max="10000" step="100" value="${p.bitrate || 2500}" aria-label="Bitrate in kbps" oninput="_glQSet('bc-ws-bitrate', this.value)">
                            <div class="ovk-seg gl-seg" role="radiogroup" aria-label="Bitrate presets">${[[1500, 'Light'], [2500, 'Good'], [4500, 'Sharp'], [6000, 'Max']].map(([k, n]) => `<label><input type="radio" name="gl-q-preset" value="${k}"${Number(p.bitrate || 2500) === k ? ' checked' : ''} onchange="_glQSet('bc-ws-bitrate', this.value)"><span>${n}</span></label>`).join('')}</div>
                        </div>
                        <label class="ovk-set-row ovk-set-switch"><span class="ovk-set-text"><b>Battery saver on this device</b><small>480p at 30 fps whatever is set above: a cooler phone, a longer stream</small></span>
                            <input type="checkbox" class="ovk-switch" role="switch" id="bc-ws-battery-saver"${typeof batterySaverOn === 'function' && batterySaverOn() ? ' checked' : ''}
                                onchange="setBatterySaver(this.checked); if (broadcastState.activeStreamId) applyBroadcastQuality().catch(() => {})">
                        </label>
                        <div class="bc-visually-hidden" aria-hidden="true">
                            <select id="bc-ws-resolution" tabindex="-1" onchange="_wsMarkDirty()">${['360', '480', '720', '1080', '1440'].map((r) => `<option value="${r}"${(p.resolution || '720') === r ? ' selected' : ''}>${r}p</option>`).join('')}</select>
                            <select id="bc-ws-fps" tabindex="-1" onchange="_wsMarkDirty()">${['24', '30', '60'].map((f) => `<option value="${f}"${(p.fps || '30') === f ? ' selected' : ''}>${f}</option>`).join('')}</select>
                            <input type="number" id="bc-ws-bitrate" tabindex="-1" value="${p.bitrate || 2500}" min="500" max="10000" step="100" oninput="_wsMarkDirty()">
                        </div>
                    </div>
                </details>
                </div>

                <!-- Picture-in-picture camera -->
                <details class="gl-fold" id="bc-ws-pip-details">
                    <summary><i class="fa-solid fa-clone" aria-hidden="true"></i><span class="bc-sum-title">Picture-in-picture</span><small class="bc-sum-val" id="gl-pip-sum">None</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner">
                        <p class="muted" style="font-size:0.82rem;margin-bottom:10px">
                            Show up to three other streams over this one: your webcam on a slot of its own, a second
                            angle, or anyone's stream on OpenVibe.Live. Each stays a stream in its own right, with its own
                            VOD, clips and restreams, and shows while it is live. Viewers can move, resize, mute or hide
                            each one; what you set here is where it starts. Changes here save at once.
                        </p>
                        <div id="bc-ws-pip-list" class="bc-ws-pip-list"></div>
                        <div id="bc-ws-pip-add" class="bc-ws-pip-add"></div>
                    </div>
                </details>


                <!-- Chat Overlay -->
                <details class="gl-fold">
                    <summary><i class="fa-solid fa-closed-captioning" aria-hidden="true"></i><span class="bc-sum-title">Chat overlay</span><small class="bc-sum-val">An OBS browser source</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner gl-ov" data-ov-base="${esc(_glOverlayBase(ms))}">
                        <p class="gl-ov-lede">A browser source for OBS: this slot's chat, restream chat included, over your stream.</p>
                        <div class="gl-ov-url">
                            <input type="text" readonly id="bc-ws-overlay-url" aria-label="Chat overlay address"
                                value="${esc(_glOverlayBase(ms))}" placeholder="Making your link\u2026">
                            <button type="button" class="gl-ov-btn" onclick="_wsCopyOverlayUrl()" title="Copy the address" aria-label="Copy the address"><i class="fa-solid fa-copy" aria-hidden="true"></i></button>
                            <button type="button" class="gl-ov-btn" onclick="_wsPreviewOverlay()" title="Open it" aria-label="Open the overlay"><i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></button>
                        </div>
                        <div class="gl-q gl-ov-opts" role="group" aria-label="How the overlay looks">
                            <div class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>Messages fade after</b><small>Each message leaves the screen after this long</small></span>
                                <div class="ovk-seg gl-seg" role="radiogroup" aria-label="Fade after">${[['0', 'Never'], ['15', '15 s'], ['30', '30 s'], ['60', '60 s']].map(([v, l]) => `<label><input type="radio" name="gl-ov-fade" value="${v}"${v === '30' ? ' checked' : ''} onchange="_glOverlayUrl()"><span>${l}</span></label>`).join('')}</div>
                            </div>
                            <label class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>At most <output id="gl-ov-max-v">40</output> messages</b><small>The oldest leave first</small></span>
                                <input type="range" class="gl-q-range" id="gl-ov-max" min="5" max="80" step="5" value="40" oninput="_glOverlayUrl()"></label>
                            <label class="ovk-set-row gl-set-stack"><span class="ovk-set-text"><b>Text size <output id="gl-ov-size-v">32 px</output></b><small>On a 1080p canvas, 32 px reads well</small></span>
                                <input type="range" class="gl-q-range" id="gl-ov-size" min="16" max="56" step="2" value="32" oninput="_glOverlayUrl()"></label>
                            <label class="ovk-set-row ovk-set-switch"><span class="ovk-set-text"><b>Dark background</b><small>A translucent band behind the chat</small></span>
                                <input type="checkbox" class="ovk-switch" role="switch" id="gl-ov-bg" onchange="_glOverlayUrl()"></label>
                            <label class="ovk-set-row ovk-set-switch"><span class="ovk-set-text"><b>Text outline</b><small>Keeps words readable over a busy picture</small></span>
                                <input type="checkbox" class="ovk-switch" role="switch" id="gl-ov-shadow" checked onchange="_glOverlayUrl()"></label>
                        </div>
                    </div>
                </details>

                <details class="gl-fold">
                    <summary><i class="fa-solid fa-code" aria-hidden="true"></i><span class="bc-sum-title">Vibe coding feed</span><small class="bc-sum-val">Set up on openvibe.chat</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner">
                        <p class="muted" style="font-size:0.82rem;margin-bottom:10px">
                            Show what you are building while you stream: Claude Code, Copilot or any tool sends each step (a prompt, a command, a file edited, the answer) and viewers follow along in a card above this slot's chat. Feeds live on OpenVibe Chat: make one there, pick this slot, and paste its Claude Code hooks. Secrets are wiped before anyone sees a step.
                        </p>
                        <a class="btn btn-small btn-outline" href="https://openvibe.chat/feeds" target="_blank" rel="noopener"><i class="fa-solid fa-arrow-up-right-from-square"></i> Set up a feed on openvibe.chat</a>
                    </div>
                </details>

                <!-- The robot this stream shows (12-12, per-stream robots): hidden until Live answers with the streamer's robots -->
                <details class="gl-fold" id="gl-bot-fold" hidden>
                    <summary><i class="fa-solid fa-robot" aria-hidden="true"></i><span class="bc-sum-title">Robot on this stream</span><small class="bc-sum-val" id="gl-bot-sum">${_glBotSumText(ms, null)}</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner">
                        <div id="gl-bot-picks"></div>
                        <p class="muted gl-bot-hint">Each stream can show its own robot or Stage game: one robot here, a game on another stream, nothing on a third. Chat's !forward and !say drive the robot the live stream shows.</p>
                    </div>
                </details>

                <!-- PowerChat overlay relay (shown only when PowerChat is connected) -->
                <details class="gl-fold bc-ws-pc-only">
                    <summary><i class="fa-solid fa-bolt" aria-hidden="true"></i><span class="bc-sum-title">PowerChat overlay</span><small class="bc-sum-val" id="gl-pc-sum">${ms.slot_powerchat_relay !== 0 ? 'Relaying chat' : 'Not relaying'}</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner">
                        <div class="bc-ws-row">
                            <div class="form-group" style="flex:1">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-powerchat-relay" ${ms.slot_powerchat_relay !== 0 ? 'checked' : ''}
                                        onchange="_wsSlotSettingChanged()">
                                    Relay this slot's chat to my PowerChat overlay
                                </label>
                                <p class="muted" style="font-size:0.78rem;margin:4px 0 0">
                                    Covers OpenVibe chat and every restream chat relay on this slot.
                                    Each restream destination below also has its own <strong>PowerChat</strong> switch, so you can keep e.g. Twitch chat on the overlay but leave Kick off.
                                </p>
                            </div>
                        </div>
                        <div class="bc-ws-row">
                            <div class="form-group" style="flex:1">
                                <p class="muted" style="font-size:0.78rem;margin:0">
                                    The viewer count sent to PowerChat is your <strong>total</strong> audience: OpenVibe viewers plus every restream platform's viewers. Untick <strong>count viewers</strong> on a restream destination below to leave that platform out.
                                </p>
                            </div>
                        </div>
                    </div>
                </details>

                <!-- AI Chat Viewers (v3) — compact per-slot controls; full panel lives on the dashboard -->
                <details class="gl-fold" id="bc-ws-aiv-details">
                    <summary><i class="fa-solid fa-robot" aria-hidden="true"></i><span class="bc-sum-title">AI chat viewers</span><small class="bc-sum-val">For this slot</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner"><div id="bc-ws-aiv" data-ms="${ms.id}"><span class="muted">Loading…</span></div></div>
                </details>

                <!-- Who finds this stream (migration 0078) -->
                <details class="gl-fold">
                    <summary><i class="fa-solid fa-eye" aria-hidden="true"></i><span class="bc-sum-title">Who finds it</span><small class="bc-sum-val" id="gl-listed-sum">${_glListedSummary(ms)}</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner">
                        <div class="bc-ws-row">
                            <div class="form-group" style="flex:1">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-unlisted" ${ms.unlisted ? 'checked' : ''}
                                        onchange="_wsSlotSettingChanged()">
                                    Unlisted
                                </label>
                                <div class="gl-unlisted-link" id="gl-unlisted-link" ${ms.unlisted ? '' : 'hidden'}>
                                    <code id="gl-unlisted-url">${esc(_glUnlistedLink(ms) || 'Making your link\u2026')}</code>
                                    <button type="button" class="btn btn-small" id="gl-unlisted-copy" onclick="_glCopyUnlistedLink()" ${_glUnlistedLink(ms) ? '' : 'disabled'}>
                                        <i class="fa-solid fa-copy" aria-hidden="true"></i> Copy link
                                    </button>
                                </div>
                                <p class="muted" style="font-size:0.78rem;margin:4px 0 0">
                                    Only people with the link can watch. It stays off the front page, your channel page and search, nobody is notified, and the AI takes a break (no titles, descriptions, transcript, moments or AI viewers). Restreams and chat keep going.
                                </p>
                            </div>
                        </div>
                    </div>
                </details>

                <!-- Who came from where (migration 0111): one switch, off to begin with -->
                <details class="gl-fold">
                    <summary><i class="fa-solid fa-chart-line" aria-hidden="true"></i><span class="bc-sum-title">Who came from where</span><small class="bc-sum-val" id="gl-where-from-sum">${ms.where_from ? 'On' : 'Off'}</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner">
                        <div class="bc-ws-row">
                            <div class="form-group" style="flex:1">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-where-from" ${ms.where_from ? 'checked' : ''}
                                        onchange="_wsSlotSettingChanged()">
                                    Count viewers on each platform
                                </label>
                                <p class="muted" style="font-size:0.78rem;margin:4px 0 0">
                                    Once a minute while you are live: how many watch here and on each platform you restream to, as that platform counts them. Numbers only, nothing about anyone. See them under Dashboard, <a href="/dashboard/wherefrom" onclick="return handleLinkClick(event, '/dashboard/wherefrom')">Where from</a>.
                                </p>
                            </div>
                        </div>
                    </div>
                </details>

                <!-- VOD / Clips Settings -->
                <details class="gl-fold">
                    <summary><i class="fa-solid fa-film" aria-hidden="true"></i><span class="bc-sum-title">Recording</span><small class="bc-sum-val" id="gl-rec-sum">${_glRecSummary(ms)}</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner">
                        ${_wsState.openreRecording ? _wsRenderOpenreRecording(ms) : `
                        <div class="bc-ws-row">
                            <div class="form-group" style="flex:1">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-vod-recording" ${ms.slot_vod_recording_enabled !== 0 ? 'checked' : ''}
                                        onchange="_wsSlotSettingChanged()">
                                    Record VODs
                                </label>
                            </div>
                            <div class="form-group" style="flex:1">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-clip-recording" ${ms.slot_clip_recording_enabled !== 0 ? 'checked' : ''}
                                        onchange="_wsSlotSettingChanged()">
                                    Allow Clips
                                </label>
                            </div>
                        </div>`}
                        <div class="bc-ws-row">
                            <div class="form-group" style="flex:1">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-clip-notify" ${ms.slot_clip_notify_enabled !== 0 ? 'checked' : ''}
                                        onchange="_wsSlotSettingChanged()">
                                    Announce new clips in chat
                                </label>
                            </div>
                        </div>
                        ${_wsState.chatMomentsOffered ? `<div class="bc-ws-row">
                            <div class="form-group" style="flex:1">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-chat-moments" ${ms.chat_moments ? 'checked' : ''}
                                        onchange="_wsSlotSettingChanged()">
                                    Clip when chats jump at once
                                </label>
                                <p class="muted" style="font-size:0.78rem;margin:4px 0 0">When people here and on Twitch, Kick or YouTube all react within the same 20 seconds, the AI may make a clip. Same limits as other automatic clips, and only while clips are allowed.</p>
                            </div>
                        </div>` : ''}
                        ${_wsState.pollsOffered ? `<div class="bc-ws-row">
                            <div class="form-group" style="flex:1">
                                <label class="bc-toggle-label">
                                    <input type="checkbox" id="bc-ws-everybody-plays" ${ms.everybody_plays ? 'checked' : ''}
                                        onchange="_wsSlotSettingChanged()">
                                    Ask everybody
                                </label>
                                <p class="muted" style="font-size:0.78rem;margin:4px 0 0">A poll button in your live controls. People vote under your stream, or by typing 1 or 2 in your Twitch and Kick chat. Each person counts once.</p>
                            </div>
                        </div>` : ''}
                        ${_wsState.openreRecording ? '' : `<div class="bc-ws-row">
                            <div class="form-group" style="flex:1">
                                <label>Default VOD Visibility</label>
                                <select id="bc-ws-vod-visibility" class="form-input" onchange="_wsSlotSettingChanged()">${_wsVisOptions(ms.default_vod_visibility, 'vod')}</select>
                            </div>
                            <div class="form-group" style="flex:1">
                                <label>Default Clip Visibility</label>
                                <select id="bc-ws-clip-visibility" class="form-input" onchange="_wsSlotSettingChanged()">${_wsVisOptions(ms.default_clip_visibility, 'clip')}</select>
                                <small class="muted" style="display:block;margin-top:4px;font-size:0.78rem">Change it for every slot at once on your <a href="/dashboard#dash-card-recordings">Dashboard</a>.</small>
                            </div>
                        </div>`}
                    </div>
                </details>

                <!-- Weather Widget Settings -->
                <details class="gl-fold">
                    <summary><i class="fa-solid fa-cloud-sun" aria-hidden="true"></i><span class="bc-sum-title">Weather on stream</span><small class="bc-sum-val" id="gl-weather-sum">${_glWeatherSummary(ms)}</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                    <div class="bc-ws-slot-settings-inner">
                        <div class="bc-ws-row">
                            <div class="form-group" style="flex:2">
                                <label>Zip/Location</label>
                                <input type="text" id="bc-ws-weather-zip" class="form-input form-input-sm"
                                    value="${esc(ms.weather_zip || '')}" placeholder="e.g. 90210"
                                    maxlength="20" oninput="_wsSlotSettingChanged()">
                            </div>
                            <div class="form-group" style="flex:1">
                                <label>Detail Level</label>
                                <select id="bc-ws-weather-detail" class="form-input" onchange="_wsSlotSettingChanged()">
                                    <option value="basic" ${(ms.weather_detail || 'basic') === 'basic' ? 'selected' : ''}>Current Only</option>
                                    <option value="hourly" ${ms.weather_detail === 'hourly' ? 'selected' : ''}>+ 8-Hour Forecast</option>
                                    <option value="detailed" ${ms.weather_detail === 'detailed' ? 'selected' : ''}>+ 24-Hour &amp; 7-Day</option>
                                    <option value="off" ${ms.weather_detail === 'off' ? 'selected' : ''}>Off</option>
                                </select>
                            </div>
                        </div>
                        <div class="form-group">
                            <label class="bc-toggle-label">
                                <input type="checkbox" id="bc-ws-weather-location" ${ms.weather_show_location ? 'checked' : ''}
                                    onchange="_wsSlotSettingChanged()">
                                <i class="fa-solid fa-map-marker-alt"></i> Show Location on Stream
                            </label>
                        </div>
                    </div>
                </details>


            ${isBrowser ? `
            <details class="gl-fold" id="gl-endpoint"${isBrowser ? ' hidden' : ''}>
                <summary><i class="fa-solid fa-plug" aria-hidden="true"></i><span class="bc-sum-title">Stream from an app instead</span><small class="bc-sum-val">OBS, WHIP or FFmpeg, with your key</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                <div class="gl-fold-body">${endpoint}</div>
            </details>` : ''}

            <details class="gl-fold" id="gl-history">
                <summary><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i><span class="bc-sum-title">Past streams</span><small class="bc-sum-val" id="gl-hist-sum">…</small><i class="fa-solid fa-chevron-down bc-sum-chev" aria-hidden="true"></i></summary>
                <div class="gl-fold-body">
                    <div id="bc-ws-history-list" class="bc-ws-history-list">
                        <p class="muted" style="padding:4px 0">Loading your past streams…</p>
                    </div>
                </div>
            </details>
            <div class="gl-end">
                <button type="button" class="gl-danger-btn" onclick="_wsConfirmDelete(${ms.id})"><i class="fa-solid fa-trash" aria-hidden="true"></i><span>Delete this slot</span></button>
            </div>
        </div>
        </div>

        <!-- Hidden element required by createNewStream() -->
        <select id="bc-managed-stream" hidden>
            <option value="${ms.id}" selected>${esc(ms.title || '')}</option>
        </select>
    `;

    _glSyncSummaries();
    _glPreviewWatch();
    // An app's slot, waiting: the line says why OBS was refused, if it was (obs-refused.js).
    if (!isBrowser && !liveSessionId && window.ObsRefused) ObsRefused.watch(document.getElementById('bc-ws-golive-section'), ms.id);
    ['bc-ws-resolution', 'bc-ws-fps', 'bc-ws-bitrate'].forEach((id) => document.getElementById(id)?.addEventListener('change', _glQSync));
    _glAutoTitleLoad(ms);
    _glBotPicks(ms);

    // Async post-render: check device permissions
    // Corner/size selects are derived from the stored {x,y,w} fractions.
    _wsPipLoad(ms.id);
    if (method === 'browser') {
        _wsInitDevicePicker(method, browserMode);
        _wsSyncScreenShareHiddenDefaults(browserMode);
    }

    // Start live stats timer if live
    _wsStartLiveStatsTimer(liveSessionId, liveSessionData);

    // Ensure floating save bar exists in document body
    _wsEnsureSaveBar();

    // Load restream destinations for this slot
    _wsLoadRestreamDests(ms.id);

    // AI viewers per-slot section (async; the panel HTML above only holds the placeholder).
    try { const aiv = document.getElementById('bc-ws-aiv'); if (aiv && window.aivRenderSlotSection) window.aivRenderSlotSection(aiv, aiv.dataset.ms); } catch { /* */ }
    _glAiIntroLoad();
}

/* ── The setup's one screen: summaries and chips (broadcast-workspace.js _wsRenderPanel) ── */

/** The icon a slot is known by: the camera, the microphone or the screen in a browser; the encoder otherwise. */
function _glMethodIcon(method, browserMode) {
    if (method === 'rtmp') return 'server';
    if (method === 'whip') return 'satellite-dish';
    if (method === 'cli' || method === 'jsmpeg') return 'terminal';
    const m = _WS_BROWSER_MODES.find((x) => x.id === (browserMode || 'camera'));
    return m ? m.icon : 'video';
}

function _glHowSummary(method, browserMode) {
    if (method !== 'browser' && method !== 'webrtc') return _wsMethodLabel(method);
    const m = _WS_BROWSER_MODES.find((x) => x.id === (browserMode || 'camera'));
    return `This browser · ${m ? m.label : 'Camera & Mic'}`;
}

function _glDetailsSummary(ms) {
    const adult = _glIsAdult(ms) ? ' · 18+' : '';
    const desc = (document.getElementById('bc-description')?.value ?? ms.description ?? '').trim();
    const slug = (document.getElementById('bc-slug')?.value ?? ms.slug ?? '').trim();
    return (`${desc ? 'Description set' : 'No description'} · ${slug ? '/' + esc(slug) : 'no short link'}`) + adult;
}

/**
 * The Recording fold of a slot that goes live through OpenRestream. OpenRestream records such a stream by its own
 * setting, so the fold says what OpenRestream will really do (a slot whose OpenRestream setting says "Do not record"
 * is not recorded, whatever Live's own switches say) and offers the one press that turns recording on.
 */
function _wsRenderOpenreRecording(ms) {
    const r = _wsState.openreRecording;
    if (!r) return '';
    const state = {
        vod: 'VOD recording is enabled for supported streams on this slot.',
        clips: 'OpenRe.Stream is set to record clips only on supported streams; there is no full replay.',
        none: 'This stream is not recorded: recording is off on OpenRe.Stream, so there will be no replay.',
    }[r.mode] || 'OpenRe.Stream did not say what it records for this stream.';
    const limited = r.protocol === 'jsmpeg' || r.supported === false;
    const fix = r.supported !== false && (r.mode === 'none' || r.mode === 'clips')
        ? `<button class="btn btn-small btn-outline" id="bc-ws-openre-rec-on" onclick="_wsOpenreRecordOn(${ms.id})"><i class="fa-solid fa-film" aria-hidden="true"></i> ${r.mode === 'none' ? 'Turn on recording' : 'Record the full stream'}</button>`
        : '';
    const manage = r.manageUrl ? `<a href="${esc(r.manageUrl)}" target="_blank" rel="noopener">Recording settings on OpenRe.Stream</a>` : '';
    const vis = r.visibility && !limited ? ` <span class="muted">VOD visibility: ${esc(r.visibility)}.</span>` : '';
    const protocolNote = limited
        ? '<p class="muted">JSMPEG is live-only on OpenRe.Stream. Use RTMP or WebRTC to record clips or a replay.</p>'
        : _wsState.openreJsmpegUrl ? '<p class="muted">JSMPEG is live-only on OpenRe.Stream; recording there applies to RTMP and WebRTC.</p>' : '';
    return `
                        <div class="bc-ws-row" id="bc-ws-openre-recording">
                            <div class="form-group" style="flex:1">
                                <p style="margin:0 0 8px">${state}${vis}</p>${protocolNote}
                                <p style="margin:0;display:flex;gap:12px;align-items:center;flex-wrap:wrap">${fix}${manage}</p>
                            </div>
                        </div>`;
}

/** The Go Live page's "Turn on recording" for a slot OpenRestream ingests: OpenRestream's own setting, changed as the owner. */
async function _wsOpenreRecordOn(managedStreamId) {
    const version = _wsState.selectionVersion;
    if (!_wsSelectionCurrent(managedStreamId, version)) return;
    const btn = document.getElementById('bc-ws-openre-rec-on');
    if (btn) btn.disabled = true;
    try {
        const data = await api(`/streams/managed/${managedStreamId}/openre-recording`, { method: 'POST' });
        if (!_wsSelectionCurrent(managedStreamId, version)) return;
        _wsState.openreRecording = _wsOpenreRecordingOf(data);
        const block = document.getElementById('bc-ws-openre-recording');
        if (block && _wsState.selectedMs) block.outerHTML = _wsRenderOpenreRecording(_wsState.selectedMs);
        _glSyncSummaries();
        if (data.recording_mode === 'vod') toast('Recording setting saved for RTMP and WebRTC', 'success');
        else toast('OpenRe.Stream did not turn recording on', 'error');
    } catch (err) {
        if (!_wsSelectionCurrent(managedStreamId, version)) return;
        if (btn) btn.disabled = false;
        toast(err?.message || 'OpenRe.Stream did not change the recording', 'error');
    }
}

function _glRecSummary(ms) {
    // A slot OpenRestream ingests is recorded (or not) by OpenRestream's own setting: say that, not Live's switches.
    const openre = _wsState.openreRecording;
    if (openre?.protocol === 'jsmpeg' || openre?.supported === false) return 'JSMPEG: live only';
    if (openre) return { vod: 'VOD on OpenRe.Stream', clips: 'Clips only', none: 'Off on OpenRe.Stream' }[openre.mode] || 'Set on OpenRe.Stream';
    const vis = { public: 'public', unlisted: 'unlisted', private: 'private' }[ms.default_vod_visibility || (_wsState.accountVis ? _wsState.accountVis.vod || 'public' : '')] || 'follow your account';
    if (ms.slot_vod_recording_enabled === 0) return ms.slot_clip_recording_enabled === 0 ? 'Off' : 'Clips only';
    return `VODs ${vis}${ms.slot_clip_recording_enabled === 0 ? ' · no clips' : ' · clips on'}`;
}

function _glListedSummary(ms) { return ms.unlisted ? 'Unlisted, link only' : 'Everybody'; }

/** The link an unlisted slot is watched at: by its saved name only. Its number counts up, so it is never the link
 *  offered; a slot turned unlisted gets a name nobody can guess when it is saved (db.updateManagedStream). */
function _glUnlistedLink(ms) {
    const name = String((ms && ms.slug) || '').trim();
    const user = (typeof currentUser !== 'undefined' && currentUser && currentUser.username) ? currentUser.username : '';
    if (!ms || !ms.unlisted || !name || !user || typeof channelPath !== 'function') return '';
    return `${location.origin}${channelPath(user, name)}`;
}

function _glSyncUnlisted(ms) {
    const box = document.getElementById('gl-unlisted-link');
    if (box) box.hidden = !ms.unlisted;
    const link = _glUnlistedLink(ms);
    const url = document.getElementById('gl-unlisted-url');
    if (url) url.textContent = link || 'Making your link\u2026';
    const copy = document.getElementById('gl-unlisted-copy');
    if (copy) copy.disabled = !link;
    const chip = document.getElementById('gl-live-unlisted');
    if (chip) chip.hidden = !ms.unlisted;
}

/** The chat overlay's address for OBS: the slot by its saved name, else its number. An unlisted slot opens by its name
 *  only once it has one (the number counts up), so until the save names it there is no address to give OBS. */
function _glOverlayBase(ms) {
    const name = String((ms && ms.slug) || '').trim();
    const user = (typeof currentUser !== 'undefined' && currentUser && currentUser.username) ? currentUser.username : '';
    if (!ms || (ms.unlisted && !name)) return '';
    return `${location.origin}/overlay/chat/${encodeURIComponent(user)}/${encodeURIComponent(name || String(ms.id))}`;
}

function _glCopyUnlistedLink() {
    const link = _glUnlistedLink(_wsState.selectedMs);
    if (link) _wsCopyText(link, 'Link copied');
}

function _glWeatherSummary(ms) {
    if (ms.weather_detail === 'off') return 'Off';
    return ms.weather_zip ? esc(ms.weather_zip) : 'No place set';
}

/** Every summary from what the fields hold now, so a change shows in its fold's line at once. */
function _glSyncSummaries() {
    const ms = _wsState.selectedMs;
    if (!ms) return;
    const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
    set('gl-details-sum', _glDetailsSummary(ms));
    const method = ms.streaming_method || 'browser', mode = ms.browser_mode || _wsState.profile?.browserMode || 'camera';
    set('gl-how-sum', esc(_glHowSummary(method, mode)));
    const howIcon = document.querySelector('#gl-how > summary > i:first-child');
    if (howIcon) howIcon.className = `fa-solid fa-${_glMethodIcon(method, mode)}`;
    set('gl-rec-sum', _glRecSummary(ms));
    set('gl-listed-sum', _glListedSummary(ms));
    _glSyncUnlisted(ms);
    // The chat overlay's address follows the saved slot: unlisted, its number would leave OBS waiting for chat.
    const ov = document.querySelector('.gl-ov');
    if (ov) { ov.dataset.ovBase = _glOverlayBase(ms); _glOverlayUrl(); }
    set('gl-weather-sum', _glWeatherSummary(ms));
    const pc = document.getElementById('bc-ws-powerchat-relay');
    if (pc) set('gl-pc-sum', pc.checked ? 'Relaying chat' : 'Not relaying');
    const nsfw = document.getElementById('bc-nsfw');
    if (nsfw) set('gl-mature-v', nsfw.checked ? 'on' : 'off');
    const slug = (document.getElementById('bc-slug')?.value ?? ms.slug ?? '').trim().toLowerCase();
    const user = (typeof currentUser !== 'undefined' && currentUser && currentUser.username) ? _glAddressName(currentUser) : '';
    if (user && typeof channelPath === 'function') {
        // Unlisted with no name yet: no address (its number would not open it once the save names it).
        const words = slug || !ms.unlisted ? `OpenVibe.Live${channelPath(user, slug || ms.id)}` : '';
        set('gl-link', esc(words));
        const a = document.getElementById('gl-link');
        if (a && a.tagName === 'A') { if (words) a.href = `https://${words}`; else a.removeAttribute('href'); }
    }
}

/** Restreams in the chip and its fold: the names of those that start with the stream. */
function _glSyncRestreams() {
    const on = (_wsRestreamDests || []).filter((d) => d.enabled !== 0 && d.enabled !== false)
        .map((d) => (_wsRestreamPlatforms[d.platform] || {}).name || d.name || d.platform);
    const chip = document.getElementById('gl-rs-v');
    const sum = document.getElementById('gl-rs-sum');
    const names = on.length > 2 ? `${on.slice(0, 2).join(', ')} +${on.length - 2}` : on.join(', ');
    if (chip) chip.textContent = on.length ? names : 'none';
    if (sum) sum.textContent = on.length ? `${on.length} on · ${names}` : 'None yet';
}

/* ── Auto title v2 (D20; server/streaming/managed-title-routes.js): the Auto title chip opens a sheet with
   suggested titles (GET /title-suggestions), a keyword, the creator's own seed title, and an Auto/Lock mode;
   saving PUTs /auto-title. While live the card reads the current title, latest reason and reasoned history
   (Undo restores a title and locks). "Your style" opens the same sheet on its instructions details. ── */
let _glAuto = null;   // v2: { msId, v2:true, enabled, mode, seed_title, keyword, instructions, next_check_at, last_signal, history }; legacy: { msId, v2:false, enabled, instructions, every_minutes, history }
let _glAutoSheet = null;
let _glAutoLoadSeq = 0;

function _glAutoApi(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {}, { 'X-OpenVibe-Auto-Title': '2' });
    return api(path, Object.assign({}, opts, { headers }));
}

/** Response metadata (api(..., { withMeta: true })): the server's X-OpenVibe-Auto-Title: 2 header is the only
 * proof this server offers v2; without it the legacy controls stay in charge. Plain stubbed responses count as legacy. */
function _glAutoMeta(res) {
    if (res && res.headers && Object.prototype.hasOwnProperty.call(res, 'data')) {
        const h = res.headers;
        const marker = typeof h.get === 'function' ? h.get('X-OpenVibe-Auto-Title') : (h['X-OpenVibe-Auto-Title'] || h['x-openvibe-auto-title']);
        return { data: res.data, v2: String(marker || '') === '2' };
    }
    return { data: res, v2: false };
}
/** Initial read WITHOUT the v2 marker: an off node or a pilot-miss account falls back to the legacy GET shape
 * (no capability header), while a v2 account gets the v2 shape plus the header. */
async function _glAutoRead(path) {
    return _glAutoMeta(await api(path, { withMeta: true }));
}

function _glAutoMerge(r) {
    if (!_glAuto || !r || typeof r !== 'object') return;
    if (typeof r.enabled === 'boolean') _glAuto.enabled = r.enabled;
    if (r.mode === 'auto' || r.mode === 'lock') _glAuto.mode = r.mode;
    if (typeof r.seed_title === 'string') _glAuto.seed_title = r.seed_title;
    if (typeof r.keyword === 'string') _glAuto.keyword = r.keyword;
    if (typeof r.instructions === 'string') _glAuto.instructions = r.instructions;
    if (Object.prototype.hasOwnProperty.call(r, 'next_check_at')) _glAuto.next_check_at = r.next_check_at || null;
    if (Object.prototype.hasOwnProperty.call(r, 'last_signal')) _glAuto.last_signal = r.last_signal || null;
    if (Array.isArray(r.history)) _glAuto.history = r.history;
}

function _glAutoTitlePaint() {
    const btn = document.getElementById('gl-auto-title');
    const state = document.getElementById('gl-auto-state');
    if (!btn || !_glAuto) return;
    btn.setAttribute('aria-checked', _glAuto.enabled ? 'true' : 'false');
    btn.classList.toggle('is-on', !!_glAuto.enabled);
    if (state) state.textContent = _glAuto.enabled
        ? (_glAuto.v2 === true ? (_glAuto.mode === 'lock' ? 'locked' : 'auto') : 'on')
        : 'off';
    // With Auto title on there is no title to type (12-15, the owner of the Go Live page, the title box circled: "no input
    // on auto title, pure vibes"): the AI names the stream when it goes live and keeps it named. Off, the box is back with
    // the slot's own title.
    const row = btn.closest('.gl-title-row');
    if (row) row.classList.toggle('is-auto', !!_glAuto.enabled);
    const field = document.getElementById('bc-title');
    if (field) field.disabled = !!_glAuto.enabled;
    // An open "Your style" panel follows the state too (turned on or off while it is open, or a save the server refused).
    const offNote = document.querySelector('#gl-ideas .gl-auto-off-note');
    if (offNote) offNote.hidden = !!_glAuto.enabled;
    _glAutoLivePaint();
}

// ── The robot this stream shows (12-12, Maticus: "the robot or game per stream is important. as is i can't run two
// robots"): the channel's (the default), one of the streamer's robots on OpenVibe.Bot, or none. Saved the moment it is
// picked (PUT /api/streams/managed/:id { bot }), apart from the slot's other settings.
function _glBotChoice(ms) {
    let a = ms && ms.bot_attach;
    if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = null; } }
    if (!a || typeof a !== 'object' || !Object.prototype.hasOwnProperty.call(a, 'robot_id')) return 'channel';
    return a.robot_id || 'none';
}
function _glBotSumText(ms, robots) {
    const c = _glBotChoice(ms);
    if (c === 'channel') return 'Same as your channel';
    if (c === 'none') return 'None';
    const r = (robots || []).find((x) => x.id === c);
    return (r && r.name) || 'Its own robot';
}
async function _glBotPicks(ms) {
    const fold = document.getElementById('gl-bot-fold');
    const box = document.getElementById('gl-bot-picks');
    if (!fold || !box || !ms) return;
    let data;
    try { data = await api('/streams/my-robots'); } catch { fold.hidden = true; return; }   // robots off on this site: no section
    if (_wsState.selectedMs && _wsState.selectedMs.id !== ms.id) return;                    // another slot was picked meanwhile
    const robots = Array.isArray(data.robots) ? data.robots : [];
    if (!robots.length && !data.channel_robot_id) { fold.hidden = true; return; }           // no robots: nothing to choose
    fold.hidden = false;
    const nameOf = (id) => { const r = robots.find((x) => x.id === id); return (r && r.name) || 'Your robot'; };
    const sum = document.getElementById('gl-bot-sum');
    const paint = () => {
        const now = _glBotChoice(ms);
        const seg = document.createElement('div');
        seg.className = 'ovk-seg gl-seg gl-bot-seg';
        seg.setAttribute('role', 'radiogroup');
        seg.setAttribute('aria-label', 'Robot on this stream');
        const opts = [['channel', data.channel_robot_id ? `Channel's (${nameOf(data.channel_robot_id)})` : 'Channel\'s (none)'],
            ...robots.map((r) => [r.id, r.name || 'Your robot']), ['none', 'None']];
        for (const [value, label] of opts) {
            const l = document.createElement('label');
            const i = document.createElement('input');
            i.type = 'radio'; i.name = 'gl-bot'; i.value = value; i.checked = now === value;
            i.addEventListener('change', async () => {
                if (!i.checked) return;
                seg.setAttribute('aria-busy', 'true');
                try {
                    const r = await api(`/streams/managed/${ms.id}`, { method: 'PUT', body: { bot: value } });
                    ms.bot_attach = r && r.managed_stream ? r.managed_stream.bot_attach : (value === 'channel' ? null : { robot_id: value === 'none' ? null : value });
                    if (_wsState.selectedMs && _wsState.selectedMs.id === ms.id) _wsState.selectedMs.bot_attach = ms.bot_attach;
                    toast(value === 'channel' ? 'This stream shows your channel\'s robot' : value === 'none' ? 'This stream shows no robot' : `This stream shows ${nameOf(value)}`, 'success');
                } catch (e) { toast((e && e.message) || 'Could not change the robot', 'error'); }
                paint();
            });
            const t = document.createElement('span');
            t.textContent = label;
            t.title = label;
            l.append(i, t);
            seg.append(l);
        }
        box.replaceChildren(seg);
        if (sum) sum.textContent = _glBotSumText(ms, robots);
    };
    paint();
}

/** The title the slot shows now: the newest kept title (AI or the creator's edit), else the title field. */
function _glAutoCurrentTitle() {
    const hist = _glAuto && Array.isArray(_glAuto.history) ? _glAuto.history : [];
    if (hist.length && hist[0] && hist[0].title) return String(hist[0].title);
    const field = document.getElementById('bc-title');
    if (field && field.value.trim()) return field.value.trim();
    return (_wsState.selectedMs && _wsState.selectedMs.title) || '';
}

/** While live: the current title (with an "auto" mark when the AI set it), the latest reason, and the reasoned history. */
function _glAutoLivePaint() {
    const box = document.getElementById('gl-auto-live');
    if (!box) return;
    const live = !!(_glAuto && _glAuto.v2 === true && _glAuto.msId && _wsState.selectedMs && _wsState.selectedMs.id === _glAuto.msId && _wsIsManagedStreamLive(_glAuto.msId));
    if (!live || !_glAuto.enabled) { box.hidden = true; box.replaceChildren(); delete box.dataset.paintKey; return; }
    const hist0 = Array.isArray(_glAuto.history) ? _glAuto.history : [];
    // A repaint with nothing new (the 15 s poll) leaves the card as it is, so a focused Undo keeps its focus.
    const key = JSON.stringify([_glAutoCurrentTitle(), _glAuto.mode, hist0.slice(0, 8).map((h) => (h ? [h.title, h.source, h.at, h.reason] : null))]);
    if (!box.hidden && box.dataset.paintKey === key && box.childNodes.length) return;
    const had = document.activeElement && box.contains(document.activeElement) && document.activeElement.classList.contains('gl-auto-undo')
        ? document.activeElement.dataset.title : null;
    box.hidden = false;
    box.replaceChildren();   // a repaint (the 15 s poll, a mode change) replaces the card, never stacks a second copy
    box.dataset.paintKey = key;
    const make = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    };
    const hist = hist0;
    const title = _glAutoCurrentTitle() || 'Untitled stream';
    const latest = hist[0] || null;
    const aiSet = !!(latest && latest.title === title && (latest.source === 'auto' || latest.source === 'start'));
    const head = make('div', 'gl-auto-live-head');
    const titleWrap = make('div', 'gl-auto-live-title-wrap');
    titleWrap.appendChild(make('strong', 'gl-auto-live-title', title));
    if (aiSet) { const mark = make('span', 'gl-auto-mark', 'auto'); mark.title = 'Set by Auto title'; titleWrap.appendChild(mark); }
    head.appendChild(titleWrap);
    head.appendChild(make('span', 'gl-auto-live-mode', _glAuto.mode === 'lock' ? 'Lock' : 'Auto'));
    box.appendChild(head);
    // Lock keeps the title (docs/auto-title-v2.md: a locked slot supersedes the AI), so only Auto says it updates.
    box.appendChild(make('p', 'gl-auto-live-hint', _glAuto.mode === 'lock' ? 'Locked: the title stays until you change it' : 'Updates when the stream moves on'));
    const reason = hist.find((h) => h && h.reason);
    if (reason) {
        const p = make('p', 'gl-auto-live-reason');
        p.appendChild(make('span', 'gl-auto-live-reason-k', 'Latest reason: '));
        p.appendChild(make('span', 'gl-auto-live-reason-v', String(reason.reason)));
        box.appendChild(p);
    }
    if (hist.length) {
        box.appendChild(make('p', 'gl-auto-live-k', 'Title history'));
        const list = make('ol', 'gl-auto-live-history');
        const words = { streamer: 'your edit', start: 'start', auto: 'auto' };
        const when = (iso) => {
            if (!iso) return '';
            const d = new Date(iso);
            return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
        };
        hist.slice(0, 8).forEach((h) => {
            if (!h || !h.title) return;
            const li = make('li', 'gl-auto-history-item');
            const main = make('div', 'gl-auto-history-main');
            main.appendChild(make('b', 'gl-auto-history-title', String(h.title)));
            const bits = [];
            if (h.reason) bits.push(String(h.reason));
            if (words[h.source] || h.source) bits.push(words[h.source] || h.source);
            if (h.at) bits.push(when(h.at));
            main.appendChild(make('small', 'gl-auto-history-meta', bits.filter(Boolean).join(' · ')));
            li.appendChild(main);
            const undo = make('button', 'ovk-btn ovk-btn--quiet ovk-btn--small gl-auto-undo');
            undo.type = 'button';
            const ic = document.createElement('i');
            ic.className = 'ovk-i'; ic.setAttribute('data-ov-icon', 'undo'); ic.setAttribute('aria-hidden', 'true');
            undo.append(ic, document.createTextNode('Undo'));
            undo.dataset.title = String(h.title);
            undo.addEventListener('click', () => _glAutoTitleUndo(h.title));
            li.appendChild(undo);
            list.appendChild(li);
        });
        if (list.childNodes.length) box.appendChild(list);
    }
    // A changed card: the focus goes back to the same title's Undo when it is still listed.
    if (had != null) {
        const again = [...box.querySelectorAll('.gl-auto-undo')].find((b) => b.dataset.title === had);
        if (again) again.focus({ preventScroll: true });
    }
}

async function _glAutoTitleLoad(ms) {
    if (!ms || !ms.id) return;
    _glAutoSheetClose();
    const seq = ++_glAutoLoadSeq;
    let read = { data: null, v2: false };
    try { read = await _glAutoRead(`/streams/managed/${ms.id}/auto-title`); } catch { read = { data: null, v2: false }; }
    // A late response after another slot was picked (or a newer load started) must never touch the controls.
    if (seq !== _glAutoLoadSeq) return;
    if (!_wsState.selectedMs || _wsState.selectedMs.id !== ms.id) return;
    const r = read.data || {};
    if (read.v2) {
        _glAuto = {
            msId: ms.id, v2: true,
            enabled: !!r.enabled,
            mode: r.mode === 'lock' ? 'lock' : 'auto',
            seed_title: r.seed_title || '',
            keyword: r.keyword || '',
            instructions: r.instructions || '',
            next_check_at: r.next_check_at || null,
            last_signal: r.last_signal || null,
            history: Array.isArray(r.history) ? r.history : [],
            _polledAt: Date.now(),
        };
    } else {
        _glAuto = {
            msId: ms.id, v2: false,
            enabled: !!r.enabled,
            instructions: r.instructions || '',
            every_minutes: r.every_minutes || 10,
            history: Array.isArray(r.history) ? r.history : [],
        };
    }
    _glAutoTitlePaint();
}

/** Legacy Auto title (servers without the v2 marker / accounts outside the pilot): direct save, inline panel. */
async function _glAutoTitleSave(patch) {
    if (!_glAuto) return null;
    const id = _glAuto.msId;
    const r = await api(`/streams/managed/${id}/auto-title`, { method: 'PUT', body: patch });
    if (!_glAuto || _glAuto.msId !== id) return r;
    Object.assign(_glAuto, { enabled: !!r.enabled, instructions: r.instructions || '', every_minutes: r.every_minutes || 10 });
    _glAutoTitlePaint();
    return r;
}

/** One history line's small print, from only the parts the server really sent: an old row without a source or a
 * time shows neither (never "null" or a 1970 date). */
function _glAutoHistoryMeta(h, words) {
    const bits = [];
    const src = h && typeof h.source === 'string' ? (words[h.source] || '') : '';
    if (src) bits.push(src);
    const d = h && h.at ? new Date(h.at) : null;
    if (d && Number.isFinite(d.getTime()) && d.getTime() > 0) bits.push(d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
    return bits.join(' · ');
}

/** What the legacy writer really does (server/streaming/auto-title.js runFor): it checks on a timer and changes the
 * title only when the stream moved on; the streamer's own edit holds for two checks; past titles are style examples. */
function _glAutoLegacyCheckLine(min) {
    return `Every ${min} min it checks what you say, what the camera shows and your chat. It changes the title only when the stream moved on, and waits two checks after you edit the title yourself.`;
}

function _glAutoTitleLegacyHow() {
    const box = document.getElementById('gl-ideas');
    const how = document.getElementById('gl-auto-how');
    if (!box || !_glAuto) return;
    const open = box.hidden;
    box.hidden = !open;
    if (how) how.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!open) return;
    const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter(Boolean)); return n; };
    const area = el('textarea', { id: 'gl-auto-instructions', rows: 3, maxLength: 600, placeholder: 'How your titles should sound, e.g. "short and funny, always say what game", "Polish", "no emoji"', value: _glAuto.instructions || '' });
    const every = el('select', { id: 'gl-auto-every' });
    const cur = Number(_glAuto.every_minutes) || 10;
    const mins = [5, 10, 15, 30, 60].includes(cur) ? [5, 10, 15, 30, 60] : [5, 10, 15, 30, 60, cur].sort((a, b) => a - b);
    mins.forEach((m) => every.append(el('option', { value: String(m), textContent: `${m} min`, selected: m === cur })));
    const checkLine = el('p', { className: 'gl-ideas-note gl-auto-check', textContent: _glAutoLegacyCheckLine(cur) });
    every.addEventListener('change', () => { checkLine.textContent = _glAutoLegacyCheckLine(Number(every.value) || cur); });
    const offLine = el('p', { className: 'gl-ideas-note gl-auto-off-note', textContent: 'Auto title is off. Save keeps these for when you turn it on.', hidden: !!_glAuto.enabled });
    const save = el('button', { type: 'button', className: 'ovk-btn gl-auto-legacy-save', textContent: 'Save style' });
    const slotId = _glAuto.msId;
    save.onclick = async () => {
        try {
            const r = await _glAutoTitleSave({ instructions: area.value, every_minutes: Number(every.value) });
            if (!r || !_glAuto || _glAuto.msId !== slotId) return;   // another slot was picked meanwhile
            // The words follow what the server confirmed, not what this panel last showed.
            offLine.hidden = !!r.enabled;
            toast(r.enabled ? 'Saved: the next check uses this style.' : 'Saved. Auto title is still off.', 'success');
        } catch (err) { toast((err && err.message) || 'Could not save', 'error'); }
    };
    const words = { streamer: 'you', start: 'Auto title, at the start', auto: 'Auto title' };
    const hist = (_glAuto.history || []).filter((h) => h && typeof h.title === 'string' && h.title.trim()).slice(0, 8);
    const list = el('ol', { className: 'gl-auto-history' }, ...hist.map((h) => {
        const meta = _glAutoHistoryMeta(h, words);
        return el('li', {}, el('b', { textContent: h.title }), meta ? el('small', { textContent: ` · ${meta}` }) : null);
    }));
    box.replaceChildren(
        el('label', { className: 'gl-auto-k', htmlFor: 'gl-auto-instructions', textContent: 'Your style, in your words' }), area,
        el('div', { className: 'gl-auto-row' }, el('label', { className: 'gl-auto-k', htmlFor: 'gl-auto-every', textContent: 'Check every' }), every, save),
        checkLine,
        el('p', { className: 'gl-ideas-note gl-auto-style-note', textContent: 'Your past titles show it your style. It writes a new title from them, not a copy of an old one.' }),
        offLine,
        hist.length ? el('p', { className: 'gl-auto-k', textContent: 'Titles this slot has had' }) : null,
        hist.length ? list : null,
    );
}

/** Turn Auto title off directly; turning it on opens the start sheet (v2). Legacy servers toggle in place. */
async function _glAutoTitleToggle(btn) {
    if (!_glAuto || !_glAuto.msId || (btn && btn.getAttribute('aria-busy') === 'true')) return;
    if (_glAuto.v2 !== true) {
        if (btn) btn.setAttribute('aria-busy', 'true');
        const slotId = _glAuto.msId;
        const want = !_glAuto.enabled;
        try {
            const r = await _glAutoTitleSave({ enabled: want });
            if (!r || !_glAuto || _glAuto.msId !== slotId) return;   // another slot was picked meanwhile
            if (!!r.enabled !== want) toast(`Auto title is still ${r.enabled ? 'on' : 'off'}: it did not change.`, 'error');
            else toast(r.enabled
                ? `Auto title is on: it names your stream when you go live, then checks every ${r.every_minutes || 10} min and changes the title only when the stream moved on.`
                : 'Auto title is off: write your own title.', 'info');
        } catch (err) { toast((err && err.message) || 'Could not change Auto title', 'error'); }
        finally { if (btn) btn.removeAttribute('aria-busy'); }
        return;
    }
    if (!_glAuto.enabled) { _glAutoTitleOpenSheet({ enabledOnSave: true }); return; }
    if (btn) btn.setAttribute('aria-busy', 'true');
    // Capture the slot and the selection generation before the PUT: a delayed reply after the user
    // picked another slot must never merge into (or paint over) that other slot's controls.
    const owner = _glAuto;
    const slotId = _glAuto.msId;
    const seq = _glAutoLoadSeq;
    try {
        const r = await _glAutoApi(`/streams/managed/${slotId}/auto-title`, {
            method: 'PUT',
            body: { enabled: false, mode: owner.mode, seed_title: owner.seed_title || '', keyword: owner.keyword || '', instructions: owner.instructions || '' },
        });
        if (seq !== _glAutoLoadSeq || _glAuto !== owner || _glAuto.msId !== slotId
            || !_wsState.selectedMs || _wsState.selectedMs.id !== slotId) return;
        _glAutoMerge(r);
        _glAutoTitlePaint();
        toast(_glAuto.enabled ? 'Auto title is still on: it did not change.' : 'Auto title is off: write your own title.', _glAuto.enabled ? 'error' : 'info');
    } catch (err) {
        if (seq === _glAutoLoadSeq && _glAuto === owner && _wsState.selectedMs && _wsState.selectedMs.id === slotId) {
            toast((err && err.message) || 'Could not change Auto title', 'error');
        }
    }
    finally { if (btn) btn.removeAttribute('aria-busy'); }
}

/** "Your style": the same sheet on v2, opened on the optional style instructions; the legacy inline panel otherwise. */
function _glAutoTitleHow() {
    if (!_glAuto || !_glAuto.msId) return;
    if (_glAuto.v2 !== true) { _glAutoTitleLegacyHow(); return; }
    _glAutoTitleOpenSheet({ enabledOnSave: !!_glAuto.enabled, focusStyle: true });
}

function _glAutoTitleOpenSheet({ enabledOnSave = true, focusStyle = false } = {}) {
    if (!_glAuto || !_glAuto.msId || _glAuto.v2 !== true) return;
    _glAutoSheetClose();
    const make = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    };
    const icon = (name) => {
        const i = document.createElement('i');
        i.className = 'ovk-i'; i.setAttribute('data-ov-icon', name); i.setAttribute('aria-hidden', 'true');
        return i;
    };
    const dlg = make('dialog', 'ovk-sheet gl-auto-sheet');
    dlg.id = 'gl-auto-sheet';
    dlg.setAttribute('aria-labelledby', 'gl-auto-sheet-title');
    const head = make('div', 'ovk-sheet-head');
    const h2 = make('h2', null, 'Auto title'); h2.id = 'gl-auto-sheet-title';
    const closeBtn = make('button', 'ovk-icon-btn'); closeBtn.type = 'button'; closeBtn.setAttribute('data-ovk-close', '');
    closeBtn.setAttribute('aria-label', 'Close'); closeBtn.title = 'Close'; closeBtn.appendChild(icon('close'));
    head.append(h2, closeBtn);

    const body = make('div', 'ovk-sheet-body gl-auto-sheet-body');
    body.append(make('p', 'gl-auto-lede', 'Pick how the title starts, then choose whether the AI updates it as the stream moves on.'));

    const sugSec = make('section', 'gl-auto-sec');
    const sugHead = make('div', 'gl-auto-sec-head');
    sugHead.appendChild(make('h3', null, 'Suggested titles'));
    const refresh = make('button', 'ovk-btn ovk-btn--quiet ovk-btn--small gl-auto-refresh');
    refresh.type = 'button';
    refresh.append(icon('retry'), document.createTextNode('Refresh'));
    sugHead.appendChild(refresh);
    const sugBox = make('div', 'gl-auto-suggestions');
    sugBox.setAttribute('role', 'group'); sugBox.setAttribute('aria-label', 'Suggested titles'); sugBox.setAttribute('aria-live', 'polite');
    sugSec.append(sugHead, sugBox);

    const kwField = make('label', 'gl-auto-field');
    kwField.appendChild(make('span', null, 'Try a keyword'));
    const kwInput = make('input', 'gl-auto-input');
    kwInput.type = 'text'; kwInput.id = 'gl-auto-keyword'; kwInput.maxLength = 68; kwInput.autocomplete = 'off';
    kwInput.placeholder = 'ferris wheel, park seattle'; kwInput.value = _glAuto.keyword || '';
    kwField.appendChild(kwInput);

    const seedField = make('label', 'gl-auto-field');
    seedField.appendChild(make('span', null, 'Use my own'));
    const seedInput = make('input', 'gl-auto-input');
    seedInput.type = 'text'; seedInput.id = 'gl-auto-seed'; seedInput.maxLength = 80; seedInput.autocomplete = 'off';
    seedInput.placeholder = 'Your own title'; seedInput.value = _glAuto.seed_title || '';
    seedField.appendChild(seedInput);

    const modeSec = make('section', 'gl-auto-sec');
    modeSec.appendChild(make('h3', null, 'Mode'));
    const seg = make('div', 'ovk-seg ovk-seg--fill gl-auto-mode');
    seg.setAttribute('role', 'radiogroup'); seg.setAttribute('aria-label', 'Auto title mode');
    const modeOpt = (value, label, glyph) => {
        const l = make('label', 'ovk-seg-item');
        const inp = make('input'); inp.type = 'radio'; inp.name = 'gl-auto-mode'; inp.value = value;
        inp.checked = (_glAuto.mode === 'lock' ? 'lock' : 'auto') === value;
        const sp = make('span'); sp.append(icon(glyph), document.createTextNode(label));
        l.append(inp, sp);
        return { l, inp };
    };
    const autoOpt = modeOpt('auto', 'Auto', 'spark');
    const lockOpt = modeOpt('lock', 'Lock', 'lock');
    seg.append(autoOpt.l, lockOpt.l);
    const modeNote = make('p', 'gl-auto-mode-note');
    const setNote = () => { modeNote.textContent = lockOpt.inp.checked ? 'Lock keeps the title you choose.' : 'Updates when the stream moves on.'; };
    autoOpt.inp.addEventListener('change', setNote);
    lockOpt.inp.addEventListener('change', setNote);
    setNote();
    modeSec.append(seg, modeNote);

    const styleDet = make('details', 'gl-auto-style');
    styleDet.id = 'gl-auto-style';
    const summary = make('summary');
    summary.append(make('span', null, 'Your style'), make('small', null, 'Optional instructions'));
    styleDet.appendChild(summary);
    const instr = make('textarea', 'gl-auto-input');
    instr.id = 'gl-auto-instructions'; instr.rows = 3; instr.maxLength = 600;
    instr.placeholder = 'How your titles should sound, e.g. "short and funny, always say what game"';
    instr.value = _glAuto.instructions || '';
    styleDet.appendChild(instr);
    if (focusStyle) styleDet.open = true;

    const errBox = make('div', 'gl-auto-error'); errBox.setAttribute('role', 'alert'); errBox.hidden = true;
    const actions = make('div', 'gl-auto-sheet-actions');
    const cancel = make('button', 'ovk-btn ovk-btn--quiet', 'Cancel'); cancel.type = 'button'; cancel.setAttribute('data-ovk-close', '');
    const save = make('button', 'ovk-btn ovk-btn--primary gl-auto-save', 'Save'); save.type = 'button';
    actions.append(cancel, save);
    body.append(sugSec, kwField, seedField, modeSec, styleDet, errBox, actions);
    dlg.append(head, body);

    const state = {
        dlg, msId: _glAuto.msId, enabledOnSave, seq: 0, kwTimer: 0, saving: false, closed: false,
        sugBox, kwInput, seedInput, instrInput: instr, lockInp: lockOpt.inp, autoInp: autoOpt.inp, errBox, saveBtn: save,
        howBtn: document.getElementById('gl-auto-how'), returnFocus: document.getElementById(focusStyle ? 'gl-auto-how' : 'gl-auto-title'),
    };
    state.close = () => {
        if (state.kwTimer) clearTimeout(state.kwTimer);
        state.kwTimer = 0; state.closed = true;
        if (state.howBtn) state.howBtn.setAttribute('aria-expanded', 'false');
        try { if (dlg.open) dlg.close(); } catch { /* already closed */ }
        dlg.remove();
        if (_glAutoSheet === state) _glAutoSheet = null;
        if (state.returnFocus && state.returnFocus.isConnected) { try { state.returnFocus.focus(); } catch { /* */ } }
    };
    _glAutoSheet = state;
    if (state.howBtn) state.howBtn.setAttribute('aria-expanded', 'true');
    dlg.addEventListener('click', (e) => {
        if (e.target === dlg || (e.target.closest && e.target.closest('[data-ovk-close]'))) { e.preventDefault(); state.close(); }
    });
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); state.close(); });
    refresh.addEventListener('click', () => _glAutoLoadSuggestions(state));
    kwInput.addEventListener('input', () => {
        clearTimeout(state.kwTimer);
        state.kwTimer = setTimeout(() => _glAutoLoadSuggestions(state), 260);
    });
    kwInput.addEventListener('change', () => { clearTimeout(state.kwTimer); _glAutoLoadSuggestions(state); });
    kwInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(state.kwTimer); _glAutoLoadSuggestions(state); } });
    seedInput.addEventListener('input', () => {
        const v = seedInput.value.trim();
        for (const b of sugBox.querySelectorAll('.gl-auto-suggestion')) b.setAttribute('aria-pressed', b.dataset.title === v ? 'true' : 'false');
    });
    save.addEventListener('click', () => _glAutoSaveSheet(state));

    document.body.appendChild(dlg);
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    _glAutoLoadSuggestions(state);
}

function _glAutoSuggestChips(state, list) {
    const box = state.sugBox;
    if (!list.length) {
        const p = document.createElement('p'); p.className = 'gl-auto-suggestions-empty';
        p.textContent = 'No suggestions yet. Try a keyword or use your own title.';
        box.replaceChildren(p);
        return;
    }
    box.replaceChildren();
    const chosen = state.seedInput.value.trim();
    for (const item of list) {
        if (!item || typeof item.title !== 'string' || !item.title.trim()) continue;
        const title = item.title.trim();
        const why = typeof item.why === 'string' ? item.why.trim() : '';
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'gl-auto-suggestion'; btn.dataset.title = title; btn.dataset.why = why;
        btn.title = why || title;
        btn.setAttribute('aria-pressed', chosen === title ? 'true' : 'false');
        const t = document.createElement('span'); t.className = 'gl-auto-suggestion-t'; t.textContent = title;
        btn.appendChild(t);
        if (why) {
            const w = document.createElement('span'); w.className = 'gl-auto-suggestion-why'; w.setAttribute('role', 'tooltip'); w.textContent = why;
            btn.appendChild(w);
        }
        let press = 0, hide = 0;
        btn.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'mouse') return;
            clearTimeout(press); clearTimeout(hide);
            press = setTimeout(() => btn.classList.add('is-tip'), 450);
        });
        const endTip = () => {
            clearTimeout(press); clearTimeout(hide);
            hide = setTimeout(() => btn.classList.remove('is-tip'), 1800);
        };
        btn.addEventListener('pointerup', endTip);
        btn.addEventListener('pointercancel', endTip);
        btn.addEventListener('pointerleave', endTip);
        btn.addEventListener('click', () => {
            clearTimeout(press); clearTimeout(hide);
            btn.classList.remove('is-tip');
            state.seedInput.value = title;
            for (const b of box.querySelectorAll('.gl-auto-suggestion')) b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        });
        box.appendChild(btn);
    }
    if (!box.childNodes.length) _glAutoSuggestChips(state, []);
}

async function _glAutoLoadSuggestions(state) {
    if (!state || state.closed || !_glAuto || _glAuto.msId !== state.msId) return;
    const seq = ++state.seq;
    const kw = state.kwInput.value.trim();
    state.sugBox.setAttribute('aria-busy', 'true');
    if (!state.sugBox.querySelector('.gl-auto-suggestion')) {
        const p = document.createElement('p'); p.className = 'gl-auto-suggestions-empty'; p.textContent = 'Thinking of titles…';
        state.sugBox.replaceChildren(p);
    }
    try {
        const url = `/streams/managed/${encodeURIComponent(String(state.msId))}/title-suggestions?limit=8${kw ? `&keyword=${encodeURIComponent(kw)}` : ''}`;
        const r = await _glAutoApi(url);
        if (state.closed || seq !== state.seq || !_glAuto || _glAuto.msId !== state.msId) return;
        const list = r && Array.isArray(r.suggestions) ? r.suggestions.slice(0, 10) : [];
        _glAutoSuggestChips(state, list);
    } catch (err) {
        if (state.closed || seq !== state.seq) return;
        const p = document.createElement('p'); p.className = 'gl-auto-suggestions-empty';
        p.textContent = err && err.status === 429 ? 'Try suggestions again in a minute.' : ((err && err.message) || 'Could not load suggestions.');
        state.sugBox.replaceChildren(p);
    } finally {
        if (seq === state.seq) state.sugBox.removeAttribute('aria-busy');
    }
}

async function _glAutoSaveSheet(state) {
    if (!state || state.closed || state.saving || !_glAuto) return;
    state.saving = true;
    state.saveBtn.disabled = true;
    state.saveBtn.setAttribute('data-state', 'busy');
    state.errBox.hidden = true; state.errBox.textContent = '';
    const mode = state.lockInp.checked ? 'lock' : 'auto';
    const seed_title = state.seedInput.value.trim();
    const keyword = state.kwInput.value.trim();
    const instructions = state.instrInput.value.trim();
    try {
        const r = await _glAutoApi(`/streams/managed/${state.msId}/auto-title`, {
            method: 'PUT',
            body: { enabled: !!state.enabledOnSave, mode, seed_title, keyword, instructions },
        });
        if (!_glAuto || _glAuto.msId !== state.msId) return;
        _glAutoMerge(r);
        _glAutoTitlePaint();
        state.close();
        // The words follow the state the server confirmed (merged above), not the one this sheet asked for.
        toast(!_glAuto.enabled ? 'Saved. Auto title is still off.'
            : (_glAuto.mode === 'lock' ? 'Saved: this title is locked.' : 'Saved: Auto title updates when the stream moves on.'), 'success');
    } catch (err) {
        state.errBox.hidden = false;
        state.errBox.textContent = err && err.status === 409
            ? 'Auto title v2 is unavailable on this server yet.'
            : (err && err.status === 429 ? 'Try again in a minute.' : ((err && err.message) || 'Could not save Auto title'));
    } finally {
        state.saving = false;
        state.saveBtn.disabled = false;
        state.saveBtn.removeAttribute('data-state');
    }
}

function _glAutoSheetClose() {
    if (_glAutoSheet && typeof _glAutoSheet.close === 'function') _glAutoSheet.close();
    _glAutoSheet = null;
}

/** Undo: restore that title on the slot and lock Auto title to it. */
async function _glAutoTitleUndo(title) {
    if (!_glAuto || _glAuto.v2 !== true || !_glAuto.msId || !title) return;
    const id = _glAuto.msId;
    const clean = String(title).slice(0, 140);
    try {
        await api(`/streams/managed/${id}`, { method: 'PUT', body: { title: clean } });
        if (_wsState.selectedMs && _wsState.selectedMs.id === id) {
            _wsState.selectedMs.title = clean;
            const field = document.getElementById('bc-title'); if (field) field.value = clean;
        }
        const r = await _glAutoApi(`/streams/managed/${id}/auto-title`, {
            method: 'PUT',
            body: { enabled: true, mode: 'lock', seed_title: clean, keyword: (_glAuto && _glAuto.keyword) || '', instructions: (_glAuto && _glAuto.instructions) || '' },
        });
        if (!_glAuto || _glAuto.msId !== id) return;
        _glAutoMerge(r);
        _glAutoTitlePaint();
        toast('Title restored and locked', 'success');
    } catch (err) { toast((err && err.message) || 'Could not undo that title', 'error'); }
}

/** While live, refresh the card's auto-title state now and then (the engine changes the title in the background). */
async function _glAutoTitleMaybePoll() {
    if (!_glAuto || _glAuto.v2 !== true || !_glAuto.enabled || !_glAuto.msId || !_wsIsManagedStreamLive(_glAuto.msId)) return;
    const now = Date.now();
    if (_glAuto._polling || now - (_glAuto._polledAt || 0) < 15000) return;
    _glAuto._polledAt = now; _glAuto._polling = true;
    const id = _glAuto.msId;
    try {
        const r = await _glAutoApi(`/streams/managed/${id}/auto-title`);
        if (_glAuto && _glAuto.msId === id && r) { _glAutoMerge(r); _glAutoTitlePaint(); }
    } catch { /* keep the last view */ }
    finally { if (_glAuto && _glAuto.msId === id) _glAuto._polling = false; }
}

/* ── Where the stream comes from, first in the card (12-11) ──
   Camera, Screen and Audio go live from this browser (method browser, modes camera, screen, mic_only); App is an
   encoder (OBS over RTMP, WHIP, FFmpeg), whose address and key the card then shows. Camera without a microphone, screen
   quality and the audio-only picture stay under Capture options. */
const _GL_SOURCES = [
    ['camera', 'fa-video', 'Camera'], ['screen', 'fa-display', 'Screen'], ['audio', 'fa-microphone', 'Audio'], ['app', 'fa-plug', 'App'],
];
function _glSourceOf(method, mode) {
    if (method && method !== 'browser') return 'app';
    return mode === 'screen' ? 'screen' : mode === 'mic_only' ? 'audio' : 'camera';
}
function _glSourceHTML(method, mode) {
    const now = _glSourceOf(method, mode);
    const canScreen = typeof _wsCanShareScreen !== 'function' || _wsCanShareScreen();
    return `<div class="gl-source" role="radiogroup" aria-label="Go live with">
        <span class="gl-source-k">Go live with</span>
        <div class="ovk-seg gl-seg gl-source-seg">${_GL_SOURCES.map(([id, icon, label]) => {
            const off = id === 'screen' && !canScreen;
            return `<label${off ? ' class="is-off" title="This browser cannot share a screen"' : ''}><input type="radio" name="gl-source" value="${id}"${now === id ? ' checked' : ''}${off ? ' disabled' : ''} onchange="_glSource(this.value)"><span><i class="fa-solid ${icon}" aria-hidden="true"></i> ${label}</span></label>`;
        }).join('')}</div>
    </div>`;
}
/** Captions for a stream from OBS or another encoder (server/ai/encoder-captions.js): one switch, the slot's, in its card
 *  while it waits and while it is live. Saved at once; a running stream hears it at its next line. Off to begin with. */
function _glCaptionsHTML(ms) {
    if (!_wsState.captionsOffered || !ms) return '';
    return `<label class="ovk-set-row ovk-set-switch gl-captions"><span class="ovk-set-text"><b>Captions</b><small>Your words are transcribed on OpenVibe servers and shown to viewers 5 to 15 seconds later.</small></span>
        <input type="checkbox" class="ovk-switch" role="switch" id="gl-encoder-captions" data-ms="${Number(ms.id)}"${ms.encoder_captions ? ' checked' : ''} onchange="_glCaptionsToggle(this)"></label>`;
}
async function _glCaptionsToggle(input) {
    const id = Number(input.dataset.ms), on = input.checked;
    input.disabled = true;
    try {
        const r = await api(`/streams/managed/${id}`, { method: 'PUT', body: { encoder_captions: on } });
        const saved = !!(r && r.managed_stream && r.managed_stream.encoder_captions);
        input.checked = saved;
        for (const ms of [_wsState.selectedMs, ...(_wsState.managedStreams || [])]) if (ms && ms.id === id) ms.encoder_captions = saved;
        toast(saved ? 'Captions on' : 'Captions off', 'success');
    } catch (e) {
        input.checked = !on;
        toast((e && e.message) || 'Could not change captions', 'error');
    }
    input.disabled = false;
}
function _glAppPickHTML(method) {
    const now = ['rtmp', 'whip', 'cli'].includes(method) ? method : 'rtmp';
    const apps = [['rtmp', 'OBS · RTMP'], ['whip', 'WHIP'], ['cli', 'FFmpeg']];
    return `<div class="gl-app-pick" role="radiogroup" aria-label="Your app sends with">
        <div class="ovk-seg gl-seg">${apps.map(([id, label]) => `<label><input type="radio" name="gl-app" value="${id}"${now === id ? ' checked' : ''} onchange="_wsSelectMethod(this.value)"><span>${label}</span></label>`).join('')}</div>
    </div>`;
}
function _glSource(src) {
    const ms = _wsState.selectedMs;
    if (!ms) return;
    if (src === 'app') {
        if (!['rtmp', 'whip', 'cli'].includes(ms.streaming_method)) _wsSelectMethod(['rtmp', 'whip', 'cli'].includes(_wsState.lastAppMethod) ? _wsState.lastAppMethod : 'rtmp');
        return;
    }
    if (['rtmp', 'whip', 'cli'].includes(ms.streaming_method)) _wsState.lastAppMethod = ms.streaming_method;
    const mode = src === 'screen' ? 'screen' : src === 'audio' ? 'mic_only' : 'camera';
    // Keep the title being typed: the card is drawn again.
    const typed = document.getElementById('bc-title');
    if (typed) ms.title = typed.value;
    _wsState.profile.browserMode = mode;
    ms.browser_mode = mode;
    if (ms.streaming_method !== 'browser') { _wsSelectMethod('browser'); return; }
    _wsMarkDirty();
    _wsRenderPanel();
}

/* The chat overlay's address follows its controls (12-11, the owner: "the customized drop down … looks crappy"): only
   what differs from the overlay's own defaults goes in (public/obs/chat.html: fade 30 s, 40 messages, 32 px, no
   background, an outline). The old help said bg=1 for a dark background; the overlay takes a colour. */
function _glOverlayUrl() {
    const box = document.querySelector('.gl-ov');
    const input = document.getElementById('bc-ws-overlay-url');
    if (!box || !input) return;
    const fade = box.querySelector('input[name="gl-ov-fade"]:checked')?.value || '30';
    const max = document.getElementById('gl-ov-max')?.value || '40';
    const size = document.getElementById('gl-ov-size')?.value || '32';
    const bg = !!document.getElementById('gl-ov-bg')?.checked;
    const outline = document.getElementById('gl-ov-shadow')?.checked !== false;
    const q = new URLSearchParams();
    if (fade !== '30') q.set('fade', fade);
    if (max !== '40') q.set('max', max);
    if (size !== '32') q.set('fontsize', size);
    if (bg) q.set('bg', '0b0f17b3');
    if (!outline) q.set('shadow', '0');
    const base = box.dataset.ovBase || '';
    input.value = base ? base + (q.toString() ? `?${q}` : '') : '';
    box.querySelectorAll('.gl-ov-url .gl-ov-btn').forEach((b) => { b.disabled = !base; });
    const mv = document.getElementById('gl-ov-max-v'); if (mv) mv.textContent = max;
    const sv = document.getElementById('gl-ov-size-v'); if (sv) sv.textContent = `${size} px`;
}

/* Channel switches in Details (12-11): the AI summary in About (ai_overview_pref: on by default; off hides it) and the
   AI's Moments (ai_derivation_enabled, on by default). Saved at once, through PUT /api/streams/channel. */
function _glChannelFlag(kind) {
    const c = _wsState.channel || {};
    if (kind === 'ai_about') return (c.ai_overview_pref || (Number(c.hide_ai_overview) ? 'hide' : 'auto')) !== 'hide';
    if (kind === 'ai_moments') return !(c.ai_derivation_enabled === 0 || c.ai_derivation_enabled === '0' || c.ai_derivation_enabled === false);
    return false;
}

async function _glSetChannelFlag(kind, input) {
    const on = !!input.checked;
    const body = kind === 'ai_about' ? { ai_overview_pref: on ? 'show' : 'hide', hide_ai_overview: on ? 0 : 1 } : { ai_derivation_enabled: on ? 1 : 0 };
    input.disabled = true;
    try {
        await api('/streams/channel', { method: 'PUT', body });
        Object.assign(_wsState.channel = _wsState.channel || {}, body);
        document.querySelectorAll(`input[data-gl-flag="${kind}"]`).forEach((el) => { el.checked = on; });
        toast(kind === 'ai_about' ? (on ? 'The AI summary shows in your About' : 'The AI summary is hidden from your About')
            : (on ? 'The AI may make Moments from your streams' : 'No AI Moments from your streams'), 'success');
    } catch (err) {
        input.checked = !on;
        toast((err && err.message) || 'Could not save that', 'error');
    } finally { input.disabled = false; }
}

/* Who may raid this channel (LIVE_RAID; channels.raids_from): saved at once, through PUT /api/streams/channel. */
async function _glSetRaidsFrom(select) {
    const was = _wsState.channel?.raids_from || 'everyone', to = select.value;
    select.disabled = true;
    try {
        await api('/streams/channel', { method: 'PUT', body: { raids_from: to } });
        (_wsState.channel = _wsState.channel || {}).raids_from = to;
        toast(to === 'nobody' ? 'Nobody can raid you now' : to === 'follows' ? 'Only people you follow can raid you' : 'Everyone can raid you', 'success');
    } catch (err) {
        select.value = was;
        toast((err && err.message) || 'Could not save that', 'error');
    } finally { select.disabled = false; }
}

/* The AI card (the owner, change list 11): someone who has never streamed sees what the AI does for them before the Go
   live button, never over it, each row with the switch that already stores it (Details: AI Moments and the AI summary;
   Recording: Record VODs; the AI viewers fold: /api/ai-viewers/config). Gone after the first stream or one press on Got
   it, kept on the account (server/streaming/ai-intro.js). A read that fails shows no card, and no row it cannot know. */
async function _glAiIntroLoad() {
    const box = document.getElementById('gl-ai-intro');
    const uid = currentUser && currentUser.id;
    const msId = _wsState.selectedId;
    if (!box || !uid || _glAiIntroDismissed.has(String(uid)) || _glAiIntroAnyLive()) return;
    try { if (!(await api('/streams/ai-intro')).show) return; } catch { return; }
    let aiv = null;
    // Only a status that answered "not switched off" offers the row: a failed status ({ error }) is not "allowed".
    try { const d = await api('/ai-viewers/config'); if (d.status && d.status.kill_switch === false) aiv = !!(d.config && d.config.enabled); } catch { aiv = null; }
    // The answers can come late: the card re-drawn, another slot picked, the account switched, a stream started on any
    // slot (and maybe ended again: _glAiIntroGone keeps that), or Got it pressed (its save may still be on the way, or
    // have failed) while the panel was drawn again.
    if (!box.isConnected || currentUser?.id !== uid || _glAiIntroDismissed.has(String(uid)) || _wsState.selectedId !== msId || _glAiIntroAnyLive()) return;
    const flags = _wsState.channelKnown === true;   // the channel read failed: AI Moments and the summary are not known
    const rec = document.getElementById('bc-ws-vod-recording');
    const row = (title, line, attrs, on) => `<label class="ovk-set-row ovk-set-switch"><span class="ovk-set-text"><b>${title}</b><small>${line}</small></span>`
        + `<input type="checkbox" class="ovk-switch" role="switch" ${attrs}${on ? ' checked' : ''}></label>`;
    box.dataset.uid = String(uid);
    box.innerHTML = `<div class="gl-ai-intro-head"><i data-ov-icon="spark" aria-hidden="true"></i><div>
            <h3 id="gl-ai-intro-title">Your stream comes with AI</h3><p>Built in, ready for your first stream.</p></div></div>
        <div class="gl-ai-intro-rows" role="group" aria-label="AI on your stream">
            ${flags ? row('Clips of your best moments', 'The AI cuts what chat goes wild for and posts it', 'data-gl-flag="ai_moments" onchange="_glAiIntroSet(\'ai_moments\', this)"', _glChannelFlag('ai_moments')) : ''}
            ${flags ? row('What they missed, written up', 'A write-up of your streams in your About', 'data-gl-flag="ai_about" onchange="_glAiIntroSet(\'ai_about\', this)"', _glChannelFlag('ai_about')) : ''}
            ${rec ? row('Searchable streams', 'Kept with every word written out, so people find you', 'id="gl-ai-intro-rec" onchange="_glAiIntroSet(\'rec\', this)"', rec.checked) : ''}
            ${aiv === null ? '' : row('AI viewers in a quiet chat', 'They watch and talk, so nobody walks into an empty room', 'data-aiv-enabled onchange="_glAiIntroSet(\'aiv\', this)"', aiv)}
        </div>
        <div class="gl-ai-intro-foot"><span>Change any time in your dashboard</span>
            <button type="button" class="btn btn-outline gl-ai-intro-ok" onclick="_glAiIntroDone()">Got it</button></div>`;
    box.hidden = false;
}

/** Got it on this page, per account: the panel is drawn again on every method or source pick, and the server may not
    have the save yet (or it failed), so the card must not come back from a fresh "show". */
const _glAiIntroDismissed = new Set();

/** A stream on any slot, not only the one picked: one from this browser, or one the server lists live (another
    device, OBS). Any of them is the first stream, and the card is for someone who has never streamed. */
function _glAiIntroAnyLive() {
    if (typeof broadcastState !== 'undefined' && broadcastState?.streams && broadcastState.streams.size) return true;
    return !!(typeof window !== 'undefined' && window._bcMyLive && window._bcMyLive.length);
}

/** Called whenever the live state changes (updateWorkspaceLiveStatus, the server's live list in broadcast.js): live on
    any slot, the card goes, and stays gone on this page after that stream ends too. */
function _glAiIntroGone() {
    if (!_glAiIntroAnyLive()) return;
    if (typeof currentUser !== 'undefined' && currentUser && currentUser.id) _glAiIntroDismissed.add(String(currentUser.id));
    document.getElementById('gl-ai-intro')?.remove();
}

/** A card drawn for one account never changes another's: after a switch it just goes. */
function _glAiIntroMine() {
    const box = document.getElementById('gl-ai-intro');
    if (box && box.dataset.uid && String(currentUser?.id || '') === box.dataset.uid) return true;
    if (box) box.remove();
    return false;
}

async function _glAiIntroSet(kind, input) {
    if (!_glAiIntroMine()) return;
    if (kind === 'ai_about' || kind === 'ai_moments') return _glSetChannelFlag(kind, input);
    if (kind === 'rec') {
        const el = document.getElementById('bc-ws-vod-recording');
        if (!el) { input.checked = !input.checked; return; }
        el.checked = input.checked;
        _wsSlotSettingChanged();
        return;
    }
    const on = !!input.checked;
    input.disabled = true;
    try {
        await api('/ai-viewers/config', { method: 'PUT', body: { enabled: on ? 1 : 0 } });
        document.querySelectorAll('input[data-aiv-enabled]').forEach((el) => { el.checked = on; });
        const fold = document.getElementById('bc-ws-aiv');
        if (fold && window.aivRenderSlotSection) window.aivRenderSlotSection(fold, fold.dataset.ms);
        toast(on ? 'AI viewers join your next stream' : 'No AI viewers on your channel', 'success');
    } catch (err) {
        input.checked = !on;
        toast((err && err.message) || 'Could not save that', 'error');
    } finally { input.disabled = false; }
}

async function _glAiIntroDone() {
    if (!_glAiIntroMine()) return;   // the card goes first, so a second press finds none
    _glAiIntroDismissed.add(String(currentUser.id));
    document.getElementById('gl-ai-intro')?.remove();
    try { await api('/streams/ai-intro/done', { method: 'POST', body: {} }); }
    catch { toast('Hidden for now. We could not save that, so it may show again.', 'error'); }
}

/* Video quality with the kit's controls (12-11, the owner: "The video quality section looks terrible. Redo that design
   completely"): the native fields stay (other code reads them), hidden; the choices drive them. */
function _glQSet(id, value) {
    const el = document.getElementById(id);
    if (!el || String(el.value) === String(value)) { _glQSync(); return; }
    el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    _glQSync();
}

function _glQSync() {
    const v = (id) => String(document.getElementById(id)?.value || '');
    document.querySelectorAll('#gl-quality input[name="gl-q-res"]').forEach((r) => { r.checked = r.value === v('bc-ws-resolution'); });
    document.querySelectorAll('#gl-quality input[name="gl-q-fps"]').forEach((r) => { r.checked = r.value === v('bc-ws-fps'); });
    const kbps = Number(v('bc-ws-bitrate')) || 2500;
    const range = document.getElementById('gl-q-range');
    if (range && Number(range.value) !== kbps) range.value = String(kbps);
    const out = document.getElementById('gl-q-kbps');
    if (out) out.textContent = kbps >= 1000 ? `${(kbps / 1000).toFixed(kbps % 1000 ? 1 : 0)} Mbps` : `${kbps} kbps`;
    document.querySelectorAll('#gl-quality input[name="gl-q-preset"]').forEach((r) => { r.checked = Number(r.value) === kbps; });
}

/** ✨ Suggest: three titles for the next stream (server/streaming/title-ideas.js); a tap puts one in the title. */
async function _glSuggestTitles(btn) {
    const ms = _wsState.selectedMs;
    const box = document.getElementById('gl-ideas');
    if (!ms || !box || btn.getAttribute('aria-busy') === 'true') return;
    const busy = window.OVMark && typeof OVMark.busy === 'function' ? OVMark.busy(btn) : null;
    btn.setAttribute('aria-busy', 'true');
    const now = new Date();
    const weekday = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][now.getDay()];
    try {
        const r = await api(`/streams/managed/${ms.id}/title-ideas`, { method: 'POST', body: { weekday, hour: now.getHours(), title: document.getElementById('bc-title')?.value || '' } });
        const titles = (r && Array.isArray(r.titles)) ? r.titles : [];
        box.replaceChildren(...titles.map((t) => {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'gl-idea'; b.textContent = t;
            b.onclick = () => {
                const input = document.getElementById('bc-title');
                if (input) { input.value = t; input.focus(); }
                box.hidden = true;
                _wsMarkDirty();
            };
            return b;
        }));
        box.hidden = !titles.length;
        if (busy) busy.done(titles.length ? 'Ideas' : 'None');
    } catch (err) {
        box.replaceChildren(Object.assign(document.createElement('p'), { className: 'gl-ideas-note', textContent: (err && err.message) || 'No ideas right now. Try again in a minute.' }));
        box.hidden = false;
        if (busy) busy.fail('Try again');
    } finally {
        btn.removeAttribute('aria-busy');
    }
}

function _glOpenFold(id) {
    const d = document.getElementById(id);
    if (!d) return;
    d.open = true;
    d.scrollIntoView({ block: 'start', behavior: (document.documentElement.getAttribute('data-ov-motion') === 'off') ? 'auto' : 'smooth' });
}

/**
 * The name in your stream's address as you set it (12-15, the owner on "Live at OpenVibe.Live/@alex/irl": "use display
 * name format"): "Alex" for alex. Channel addresses ignore case, so /@Alex/irl opens the same page. A display name that
 * is more than the username's capitals ("Alex David") cannot be an address, so the username stays.
 */
function _glAddressName(u) {
    const name = String((u && u.username) || '');
    const shown = String((u && u.display_name) || '').trim();
    return shown && shown.toLowerCase() === name.toLowerCase() ? shown : name;
}
function _glCopyLink() {
    const t = document.getElementById('gl-link')?.textContent?.trim();
    if (!t) return;
    _wsCopyText(`https://${t.replace(/^https?:\/\//, '')}`, 'Link copied');
    // The copy button beside the address turns into a tick for a moment, where the eye is.
    const btn = document.querySelector('.gl-live-at-copy');
    const ic = btn && btn.querySelector('i');
    if (!ic) return;
    btn.classList.add('is-copied'); ic.className = 'fa-solid fa-check'; btn.setAttribute('aria-label', 'Copied');
    clearTimeout(btn._ovCopied);
    btn._ovCopied = setTimeout(() => { btn.classList.remove('is-copied'); ic.className = 'fa-regular fa-copy'; btn.setAttribute('aria-label', 'Copy your stream\'s address'); }, 1600);
}

/* ── The ready card's preview (golive-setup redesign, part 2): what the camera sees, the microphone moving and the
   network, before going live. One watch, once a second, owns the camera: it opens it only while this page shows a
   browser slot that is not live, with permission already given, and lets go when the tab hides, the page changes, a
   stream starts or Go live is pressed. Turning it off is remembered on this device. ── */
const _glPv = { stream: null, key: '', starting: false, timer: 0, raf: 0, ctx: null, hold: 0, failed: '', stopMeter: null, pending: false };
const _GL_PV_OFF = 'ov_gl_preview_off';
// The camera is OpenVibe's shared capture core, served by Live itself: /shared/ov-capture.js (window.OVCapture, every
// part replaceable; openvibe-shared 4.216.0). Live and OpenVibe.Cam use the same one, and a signed-in person's camera
// choices (facing, resolution, mirror) follow them through Cam (the owner, 11-12: "OpenVibe.cam is actually fine …
// Harmony"). Until 11-12 the page loaded Cam's kit from openvibe.cam, which Live's content policy refused.
function _glOtherWays() {
    const fold = document.getElementById('gl-how');
    if (fold) { fold.open = true; fold.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
}
function _glPreviewControl(kind) {
    if (kind === 'flip') {
        const sel = document.getElementById('bc-create-camera');
        if (!sel) return;
        const current = sel.selectedOptions[0]?.dataset.facing || 'user';
        const next = [...sel.options].find((o) => o.dataset.facing && o.dataset.facing !== current);
        if (next) { sel.value = next.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
        else if (typeof toast === 'function') toast('No other camera found on this device', 'info');
    } else {
        document.body.classList.add('gl-device-sheet-open');
        if (kind === 'lens') document.getElementById('bc-create-camera')?.focus();
        else if (kind === 'mic') document.getElementById('bc-create-audio')?.focus();
        else if (kind === 'more') document.getElementById('gl-quality').open = true;
    }
}
function _glCloseDeviceSheet() { document.body.classList.remove('gl-device-sheet-open'); }
function _glSheetMirror(wanted) {
    try { localStorage.setItem('ov_bc_mirror_preview', wanted ? '1' : '0'); } catch {}
    const cam = document.getElementById('bc-create-camera');
    const settings = { facing: cam?.selectedOptions[0]?.dataset.facing || 'user', lens: cam?.value || 'main', mic: document.getElementById('bc-create-audio')?.value || 'default', resolution: document.getElementById('bc-ws-resolution')?.value || '720', mirror: wanted };
    // This device's camera choices are kept on this device (OVCapture's 'store' part): device ids are this browser's own.
    window._glCamSettings = OVCapture.settings.save(settings);
    _glPreviewSync();
}

function _glPreviewHTML(mode) {
    if (mode === 'screen') {
        return `<div class="gl-preview is-still" id="gl-preview">
            <div class="gl-pv-still"><i class="fa-solid fa-display" aria-hidden="true"></i><span>Your browser asks which screen, window or tab when you press Go live.</span></div>
        </div>`;
    }
    const audioOnly = mode === 'mic_only';
    const img = audioOnly && _wsState.profile && _wsState.profile.micOnlyImage ? `<img class="gl-pv-img" src="${esc(_wsState.profile.micOnlyImage)}" alt="">` : '';
    return `<div class="gl-preview${audioOnly ? ' is-audio' : ''}" id="gl-preview" data-state="idle">
            ${audioOnly ? img || '<div class="gl-pv-still"><i class="fa-solid fa-microphone" aria-hidden="true"></i><span>Viewers hear you, with the picture you choose under How you stream.</span></div>'
                : '<video id="gl-preview-video" muted playsinline autoplay aria-label="Your camera, as viewers will see it: tap for the full preview" onclick="_glPreviewOpen()"></video>'}
            <p class="gl-pv-note" id="gl-pv-note">${audioOnly ? '' : 'Allow the camera below to see yourself here.'}</p>
            <p class="gl-pv-light" id="gl-pv-light" role="status" hidden></p>
            <div class="gl-pv-chips">
                ${audioOnly ? '' : '<span class="gl-pv-chip"><i class="fa-solid fa-video" aria-hidden="true"></i><span data-pick-for="bc-create-camera" data-pick-default="Your camera">Your camera</span></span>'}
                ${mode === 'camera_only' ? '' : '<span class="gl-pv-chip gl-pv-mic" title="Your microphone level"><i class="fa-solid fa-microphone" aria-hidden="true"></i><span class="gl-pv-lvl" aria-hidden="true"><i id="gl-pv-lvl"></i></span></span>'}
                <span class="gl-pv-chip" id="gl-pv-net" hidden></span>
            </div>
            ${audioOnly ? '' : '<div class="gl-pv-controls"><button type="button" onclick="_glPreviewControl(\'flip\')" aria-label="Flip camera"><i class="fa-solid fa-camera-rotate" aria-hidden="true"></i></button><button type="button" onclick="_glPreviewControl(\'lens\')" aria-label="Choose lens"><i class="fa-solid fa-camera" aria-hidden="true"></i></button><button type="button" onclick="_glPreviewControl(\'mic\')" aria-label="Choose microphone"><i class="fa-solid fa-microphone" aria-hidden="true"></i></button><button type="button" onclick="_glPreviewControl(\'more\')" aria-label="More camera settings"><i class="fa-solid fa-ellipsis" aria-hidden="true"></i></button></div>'}
            <button type="button" class="gl-pv-off" id="gl-pv-off" onclick="_glPreviewToggle()" aria-pressed="false" title="Turn the preview off">
                <i class="fa-solid fa-eye-slash" aria-hidden="true"></i><span class="bc-visually-hidden">Turn the preview off</span>
            </button>
        </div>`;
}

function _glPreviewOff() { try { return localStorage.getItem(_GL_PV_OFF) === '1'; } catch { return false; } }

function _glPreviewToggle() {
    const off = !_glPreviewOff();
    try { localStorage.setItem(_GL_PV_OFF, off ? '1' : '0'); } catch { /* a private window: this page only */ }
    if (off) _glPreviewStop();
    _glPreviewSync();
}

/** What the preview should hold now: '' for nothing, else the devices it opens. */
function _glPreviewWant() {
    const box = document.getElementById('gl-preview');
    const ms = _wsState.selectedMs;
    if (!box || !box.isConnected || !ms || box.classList.contains('is-still') && !box.classList.contains('is-audio')) return '';
    if (document.hidden || _glPv.hold > Date.now() || _glPreviewOff() || !window._glCameraAllowed) return '';
    // The studio's page is shown (its address is /@you/studio or /broadcast); another page hides its section.
    if (!box.getClientRects().length) return '';
    if ((ms.streaming_method || 'browser') !== 'browser') return '';
    if (typeof broadcastState !== 'undefined' && broadcastState.streams && broadcastState.streams.size) return '';
    // Only once the browser may use the devices (the setup card shows them): the preview never asks by itself.
    const devices = document.getElementById('bc-device-selects');
    if (!devices || devices.style.display === 'none') return '';
    const mode = ms.browser_mode || (_wsState.profile && _wsState.profile.browserMode) || 'camera';
    if (mode === 'screen') return '';
    const cam = mode === 'mic_only' ? '-' : (document.getElementById('bc-create-camera')?.value || 'default');
    const mic = mode === 'camera_only' ? '-' : (document.getElementById('bc-create-audio')?.value || 'default');
    // The sound's choice is part of it: a phone changes how its microphone hears only when it is opened again.
    const sound = mic === '-' ? '' : Object.values(_bcSoundWishes()).map(Number).join('');
    return `${mode}|${cam}|${mic}|${document.getElementById('bc-ws-resolution')?.value || '720'}|${sound}`;
}

function _glPreviewStop() {
    if (_glT.rec) _glTestStop(true);
    cancelAnimationFrame(_glPv.raf);
    _glPv.raf = 0;
    if (_glPv.ctx) { try { _glPv.ctx.close(); } catch { /* */ } _glPv.ctx = null; }
    if (_glPv.stopMeter) { _glPv.stopMeter(); _glPv.stopMeter = null; }
    if (_glPv.stopLight) { _glPv.stopLight(); _glPv.stopLight = null; }
    if (_glPv.guard) { try { _glPv.guard.stop(); } catch { /* */ } _glPv.guard = null; }
    if (_glPv.stream) { _glPv.stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* */ } }); _glPv.stream = null; }
    _glPv.key = '';
    const v = document.getElementById('gl-preview-video');
    if (v) v.srcObject = null;
    const box = document.getElementById('gl-preview');
    if (box) box.dataset.state = _glPreviewOff() ? 'off' : 'idle';
    const off = document.getElementById('gl-pv-off');
    if (off) { off.setAttribute('aria-pressed', String(_glPreviewOff())); off.title = _glPreviewOff() ? 'Turn the preview on' : 'Turn the preview off'; }
    const note = document.getElementById('gl-pv-note');
    if (note && _glPreviewOff()) note.textContent = 'Preview off on this device.';
}

/*
 * A chosen camera is that camera (the owner, 11-12, a phone screenshot: "even though I have back selected, it didn't
 * actually flip the camera … make it work more reliably for all the controls"). The preview asked for the chosen
 * camera "ideally" and for the saved side "ideally" too, and the saved side was still the front one (picking Back set the
 * select without telling the page), so Android settled the two in favour of the front camera. Now: a chosen device is
 * asked for exactly, with no side beside it; if that id has gone stale, the next way asks for its side exactly (then any
 * camera); and the side always comes from the camera chosen, never from an older setting.
 */
function _glCaptureSetup() {
    if (!window.OVCapture || OVCapture.__glExact) return;
    OVCapture.__glExact = true;
    const before = OVCapture.use('constraints', (o = {}) => {
        const c = before(o);
        if (c.video && o.lens && o.lens !== 'main' && o.lens !== 'default' && o.lens !== '-') {
            const { facingMode, deviceId, ...rest } = c.video;
            c.video = { ...rest, deviceId: { exact: o.lens } };
        }
        // The preview's microphone is the one that goes live: heard as chosen, never in the browser's call mode.
        if (c.audio) c.audio = { ...(typeof c.audio === 'object' ? c.audio : {}), ..._bcSoundWishes() };
        return c;
    });
    OVCapture.strategies.add({
        name: 'side',
        note: 'The chosen camera\'s side exactly (its id changed): the back camera stays the back camera.',
        open: (o, c) => {
            if (!o.facing || o.video === false || o.mode === 'mic_only') throw new DOMException('No side to ask for', 'NotFoundError');
            const v = { facingMode: { exact: o.facing } };
            const h = Number(o.resolution) || 720;
            return c.part('getUserMedia')({ video: { ...v, width: { ideal: Math.round(h * 16 / 9) }, height: { ideal: h } }, audio: o.mode !== 'camera_only' && o.audio !== false && _bcSoundWishes() });
        },
    }, { before: 'basic' });
    OVCapture.strategies.replace('basic', {
        note: 'Any camera and any microphone, heard as chosen.',
        open: (o, c) => c.part('getUserMedia')({ video: o.mode !== 'mic_only' && o.video !== false, audio: o.mode !== 'camera_only' && o.audio !== false && _bcSoundWishes() }),
    });
}
/** The side of the camera chosen in the go-live select ('user' | 'environment' | null for a USB camera). */
function _glChosenFacing() {
    const opt = document.getElementById('bc-create-camera')?.selectedOptions?.[0];
    return (opt && opt.dataset.facing) || null;
}

async function _glPreviewStart(key) {
    // The media library going live needs, loaded while the preview runs (12-14, the owner: "make it start stream faster"):
    // a phone downloaded and compiled it after the press, on the way to its first frame.
    if (!window._glMediaWarm && typeof loadStudioMediasoup === 'function') {
        window._glMediaWarm = true;
        (window.requestIdleCallback || ((f) => setTimeout(f, 1200)))(() => { Promise.resolve(loadStudioMediasoup()).catch(() => { window._glMediaWarm = false; }); });
    }
    // One camera opens at a time; a change made meanwhile is kept and opened right after (it was dropped until the next
    // second's check, so a quick Front → Back → Front could land on the wrong one).
    if (_glPv.starting) { _glPv.pending = true; return; }
    _glPv.starting = true;
    _glPv.pending = false;
    _glPreviewStop();
    _glCaptureSetup();
    const [mode, cam, mic, resolution] = key.split('|');
    try {
        const facing = _glChosenFacing() || (cam === 'default' ? window._glCamSettings?.facing : null) || undefined;
        const stream = await OVCapture.open({ mode, video: cam !== '-', audio: mic !== '-', lens: cam, mic, facing, resolution });
        // Things moved on while the camera opened: let it go again.
        if (_glPreviewWant() !== key) { stream.getTracks().forEach((t) => t.stop()); return; }
        _glPv.stream = stream;
        _glPv.key = key;
        _glPv.failed = '';
        // Test privately was pressed before the camera was on: it records now that the preview has it.
        if (_glT.pending) { const what = _glT.pending; _glT.pending = false; setTimeout(what === 'preview' ? _glPreviewOpen : _glTestPrivately, 400); }
        // A private test is open (Flip or Settings reopened the camera): its Mic and Camera choices hold on the new one.
        _glTestHold(stream);
        const box = document.getElementById('gl-preview');
        const v = document.getElementById('gl-preview-video');
        if (v) {
            const sel = document.getElementById('bc-create-camera');
            const opt = sel && sel.selectedOptions && sel.selectedOptions[0];
            let mirror = false;
            try { mirror = localStorage.getItem('ov_bc_mirror_preview') === '1' && !!opt && opt.dataset.facing === 'user'; } catch { /* */ }
            v.classList.toggle('is-mirror', mirror);
            v.srcObject = stream;
            v.onloadedmetadata = () => {
                if (box && v.videoWidth && v.videoHeight) box.style.setProperty('--gl-pv-ratio', `${v.videoWidth} / ${v.videoHeight}`);
                v.play().catch(() => { /* muted autoplay: allowed */ });
            };
        }
        if (box) box.dataset.state = 'on';
        const note = document.getElementById('gl-pv-note');
        if (note) note.textContent = '';
        _glPvMeter(stream, mode);
        _glPvGuard(stream, mode);
        _glPvLight(stream);
    } catch (err) {
        _glPv.failed = key;
        const failedBox = document.getElementById('gl-preview');
        if (failedBox) failedBox.dataset.state = 'failed';
        // Preview was waiting for this camera: it did not open, so the button comes back now (the note says why).
        if (_glT.pending) { _glT.pending = false; _glTestLabel('Preview'); }
        const note = document.getElementById('gl-pv-note');
        if (note) note.textContent = err && err.name === 'NotReadableError' ? 'Another app is using the camera. Close it, then try again.'
            : 'The camera did not open. Choose another camera or turn it on again.';
    } finally {
        _glPv.starting = false;
        if (_glPv.pending) { _glPv.pending = false; _glPreviewSync(); }
    }
}

/**
 * How much the preview's camera sees (12-12; VOD 6908 was five minutes of black; ui-note #637: "no recovery hint if
 * the preview stays black"). OVCapture.light (openvibe-shared 4.419.0; nothing before) says black or very dark once it
 * has held a few seconds, and the preview says what to try, over the picture, before anyone goes live.
 */
function _glPvLight(stream) {
    if (_glPv.stopLight) { _glPv.stopLight(); _glPv.stopLight = null; }
    function clearHint() {
        const hint = document.getElementById('gl-pv-light');
        if (hint) { hint.hidden = true; hint.textContent = ''; hint.dataset.state = 'ok'; }
    }
    clearHint();
    const track = stream && stream.getVideoTracks()[0];
    if (!window.OVCapture || typeof OVCapture.light !== 'function' || !track || typeof _bcLightEvidence !== 'function') return;
    const options = { everyMs: 1600, holdMs: 3000 };
    const preview = document.getElementById('gl-preview-video');
    const watch = _glPv.lightWatch = _bcLightEvidence(track, options.everyMs, clearHint, preview);
    const current = () => _glPv.lightWatch === watch && _glPv.stream === stream
        && stream.getVideoTracks()[0] === track && track.readyState === 'live';
    try {
        const stop = OVCapture.light(watch.video, async (d) => {
            if (!current()) return;
            const reading = ++watch.reading;
            let state = 'ok';
            if (watch.available() && (watch.warned || d.state === 'black' || d.state === 'dark')) {
                const seen = await _bcCameraLuma(track, watch);
                if (!current() || watch.reading !== reading) return;
                if (watch.available()) state = _bcLightOf(seen);
            }
            watch.confirmed(state);
            if (state === 'ok') { clearHint(); return; }
            const hint = document.getElementById('gl-pv-light');
            if (!hint) return;
            const screen = _bcLightIsScreen(track);
            hint.dataset.state = state;
            hint.textContent = state === 'black'
                ? (screen ? 'Your screen share is black. Check that the window is visible.'
                    : 'Your picture is black. Uncover the lens, turn a light on, or try the other camera.')
                : (screen ? 'Your screen share is very dark. Brighten the window you share.'
                    : 'Your picture is very dark. Turn a light on or face a window.');
            hint.hidden = false;
        }, options);
        _glPv.stopLight = () => {
            _glPv.lightWatch = null;
            watch.stop();
            stop();
            clearHint();
        };
    } catch { watch.stop(); _glPv.lightWatch = null; }
}

/** The preview's microphone meter, on the stream the preview shows now. */
function _glPvMeter(stream, mode) {
    if (_glPv.stopMeter) { _glPv.stopMeter(); _glPv.stopMeter = null; }
    if (mode === 'camera_only' || !stream.getAudioTracks().length) return;
    _glPv.stopMeter = OVCapture.meter(stream, (level) => {
        const bar = document.getElementById('gl-pv-lvl');
        if (bar) bar.style.transform = `scaleX(${level.toFixed(3)})`;
    });
}

/* The preview's camera comes back by itself (12-11, the owner: "the camera just freezes randomly"; openvibe.design rule
   a-camera-comes-back-by-itself). A phone takes a page's camera away in another app; back on the card the preview
   stayed on its last frame, because the same choice is not opened again. OpenVibe's camera keep-alive (openvibe-shared
   OVCapture.guard) opens it again the way it was opened: a camera that ended, stays muted, or shows no new frame for
   8 s on screen. Off screen (scrolled away, or under Test privately) Chrome pauses a muted video, so the frame check
   gets no preview there and only an ended or muted camera counts. The microphone usually survives and is kept. */
function _glPvGuard(stream, mode) {
    if (_glPv.guard) { try { _glPv.guard.stop(); } catch { /* */ } _glPv.guard = null; }
    if (!window.OVCapture || typeof OVCapture.guard !== 'function' || !stream.getVideoTracks().length) return;
    _glPv.guard = OVCapture.guard(stream, {
        everyMs: 8000,
        video: () => {
            const v = document.getElementById('gl-preview-video');
            if (!v || document.body.classList.contains('bc-testing')) return null;
            const r = v.getBoundingClientRect();
            return r.width > 0 && r.bottom > 0 && r.top < (window.innerHeight || 0) ? v : null;
        },
        onReplace: (fresh) => {
            const was = _glPv.stream;
            const mic = fresh.getAudioTracks().length ? fresh.getAudioTracks() : (was ? was.getAudioTracks().filter((t) => t.readyState === 'live') : []);
            const next = new MediaStream([...fresh.getVideoTracks(), ...mic]);
            _glPv.stream = next;
            const v = document.getElementById('gl-preview-video');
            if (v) { v.srcObject = next; v.play().catch(() => { /* muted autoplay: allowed */ }); }
            if (fresh.getAudioTracks().length) _glPvMeter(next, mode);
            _glPvLight(next);
            console.log('[Go live] The preview camera came back');
        },
    });
}

/** The network in a word: navigator.connection where the browser has it, and offline everywhere. */
function _glPreviewNetwork() {
    const chip = document.getElementById('gl-pv-net');
    if (!chip) return;
    const shared = window.OVCapture ? OVCapture.network() : '';
    const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    let text = '', cls = '';
    if (shared === 'offline' || navigator.onLine === false) { text = 'Offline'; cls = 'is-bad'; }
    else if (shared || c && (c.effectiveType || c.downlink)) {
        const weak = shared === 'weak' || !shared && (/(^|-)(2g|3g)$/.test(c.effectiveType || '') || c.downlink && c.downlink < 2.5);
        text = weak ? 'Weak network · 720p suggested' : 'Good network';
        cls = weak ? 'is-warn' : 'is-ok';
    }
    chip.hidden = !text;
    chip.className = `gl-pv-chip gl-pv-net ${cls}`;
    chip.innerHTML = text ? `<i class="fa-solid fa-signal" aria-hidden="true"></i><span>${esc(text)}</span>` : '';
}

/** The Go Live button's line under it: "Turns on your camera first" until the camera is on. */
function _glSyncGoLive() {
    const btn = document.getElementById('bc-ws-golive-btn');
    const sub = document.getElementById('gl-go-sub');
    const waiting = !window._glCameraAllowed && (_wsState.selectedMs?.browser_mode || _wsState.profile?.browserMode || 'camera') !== 'screen';
    btn?.classList.toggle('is-waiting', waiting);
    if (sub) sub.hidden = !waiting;
}

function _glPreviewSync() {
    document.getElementById('gl-preview')?.classList.toggle('is-allowed', !!window._glCameraAllowed);
    _glPreviewFitWatch();
    _glKeyboardSync();   // a field drawn away with the focus sends no focusout
    _glPreviewFit();
    _glSyncGoLive();
    const want = _glPreviewWant();
    _glPreviewNetwork();
    if (!want) { if (_glPv.stream || _glPv.key) _glPreviewStop(); return; }
    if (want !== _glPv.key && want !== _glPv.failed) _glPreviewStart(want);
}

/** Place the preview again: its size (a phone held sideways), then its controls clear of what is fixed over its foot. */
function _glPreviewFit() {
    _glPreviewSize();
    _glPreviewLift();
}

/** A phone held sideways (broadcast.css, "A phone held sideways"): the preview is sticky in the left column. Its size comes
 *  from the real bars on the screen (12-21 review: a fixed guess let the Go Live bar cover it under a Stream health card
 *  or a slot row that wrapped, and at 1180 px a scrolled page put it behind the navbar): it sticks under the navbar (or the
 *  top of the box that scrolls it, whichever is lower) and ends above the Go Live bar wherever it sits now. Under a tall
 *  health card it is short at the top of the page and grows to its full height as the page scrolls it up to the navbar. */
function _glPreviewSize() {
    const pv = document.getElementById('gl-preview');
    if (!pv || !pv.style || typeof getComputedStyle !== 'function') return;
    const off = () => { pv.style.removeProperty('--gl-pv-h'); pv.style.removeProperty('--gl-pv-top'); pv.removeAttribute('data-no-room'); };
    // the media query of broadcast.css's sideways block: anywhere else nothing is read (this runs on every scroll)
    if (typeof matchMedia === 'function' && !matchMedia('(orientation: landscape) and (max-height: 540px) and (pointer: coarse)').matches) return off();
    const bar = document.getElementById('gl-go-bar');
    const css = pv.isConnected ? getComputedStyle(pv) : null;
    if (!css || css.position !== 'sticky' || !bar || getComputedStyle(bar).position !== 'fixed') return off();
    const barTop = bar.getBoundingClientRect().top;
    if (!(barTop > 0)) return;   // the bar steps aside while a field has the keyboard: keep the last size
    // the navbar where it rests (Live fixes it at the top, style.css .navbar): its phone auto-hide slides it away and
    // back with a transform, and the preview does not jump with it
    const nav = document.querySelector('#navbar-mount .openvibe-navbar, #navbar-mount .navbar');
    const navCss = nav && getComputedStyle(nav);
    const navBottom = !nav ? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--navbar-h')) || 0)
        : navCss.display === 'none' ? 0
            : navCss.position === 'fixed' ? nav.offsetTop + nav.offsetHeight
                : Math.max(0, nav.getBoundingClientRect().bottom);
    // the box a sticky element sticks in: the nearest ancestor that clips; the screen when none does
    let box = null;
    for (let el = pv.parentElement; !box && el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
        if (/auto|scroll|hidden/.test(getComputedStyle(el).overflowY)) box = el;
    }
    const boxTop = box ? box.getBoundingClientRect().top + box.clientTop : 0;
    const top = Math.max(navBottom, boxTop) + 6;
    // where the preview's place in the column starts now (below the navbar until the page scrolls it up there)
    const gl = pv.closest('.gl');
    const rest = gl ? gl.getBoundingClientRect().top + (parseFloat(getComputedStyle(gl).paddingTop) || 0) : top;
    pv.style.setProperty('--gl-pv-top', `${Math.round(top - boxTop)}px`);
    const h = Math.max(0, Math.floor(barTop - 6 - Math.max(top, rest)));
    pv.style.setProperty('--gl-pv-h', `${h}px`);
    // a sliver is no picture: hidden until the page scrolls it room
    pv.toggleAttribute('data-no-room', h < 48);
}

/** The preview's own controls (Flip, Lens, Mic, More) and its device chips stay where a thumb can reach them (plan 70,
 *  12-23). On a phone held upright the Go Live bar is fixed at the bottom, and on the first screen it covered the
 *  preview's lower edge, the controls with it (at 390x844 Flip sat 726-765 under the bar's 693-762). Now each group rides
 *  up to the lowest edge nothing covers over its own columns: the top of whatever is fixed at the bottom there (the Go
 *  Live bar, the app bar, the Go live dock, the Dock's bubble) or the screen's own edge (above a keyboard), never closer
 *  than 64 px to the preview's top (its eye and "Camera on" stay clear); with no room for that they wait at its foot.
 *  With nothing over the preview they sit at its foot as before. The lift is each group's own --gl-pv-lift (broadcast.css adds it to their bottom). */
function _glPreviewLift() {
    const pv = document.getElementById('gl-preview');
    if (!pv || typeof getComputedStyle !== 'function' || typeof pv.querySelectorAll !== 'function') return;
    const parts = [...pv.querySelectorAll('.gl-pv-controls, .gl-pv-chips')];
    const set = (el, px) => {
        if (!el.style || (parseFloat(el.style.getPropertyValue('--gl-pv-lift')) || 0) === px) return;
        if (px > 0) el.style.setProperty('--gl-pv-lift', `${px}px`);
        else el.style.removeProperty('--gl-pv-lift');
    };
    if (!pv.isConnected || !pv.getClientRects().length) return parts.forEach((el) => set(el, 0));
    const r = pv.getBoundingClientRect();
    // what is fixed at the bottom of the screen now, in its lower half (a bubble moved to a top corner is not under them)
    const covers = [];
    for (const el of [document.getElementById('gl-go-bar'), document.querySelector('.ovnav-appbar'), document.getElementById('bcs-golive'), document.querySelector('.ovdk-pill')]) {
        if (!el || !el.getClientRects().length) continue;
        const css = getComputedStyle(el);
        if (css.position !== 'fixed' || css.visibility === 'hidden') continue;
        const b = el.getBoundingClientRect();
        if (b.width && b.height && b.top + b.height / 2 > window.innerHeight / 2) covers.push(b);
    }
    const vv = window.visualViewport;
    const screen = vv && vv.height > 0 ? vv.offsetTop + vv.height : window.innerHeight;
    // the controls first (the actions), then the chips (readouts): a chip that would land on a control waits, hidden,
    // until the page gives both room (a narrow card stacks the chips over the controls)
    const placed = [];
    for (const el of parts.sort((a, b) => Number(b.classList.contains('gl-pv-controls')) - Number(a.classList.contains('gl-pv-controls')))) {
        if (el.classList.contains('gl-pv-chips')) el.removeAttribute('data-crowded');
        if (!el.getClientRects().length) { set(el, 0); continue; }
        const b = el.getBoundingClientRect();
        const lifted = parseFloat(el.style.getPropertyValue('--gl-pv-lift')) || 0;
        let edge = screen;
        for (const c of covers) if (c.right > b.left && c.left < b.right) edge = Math.min(edge, c.top);
        // the most it may rise (its own height above the preview's foot, 64 px clear of the top), and what it needs; a
        // group that cannot clear the edge stays at the foot, wholly under it: half a button over Go Live is a press on Go Live
        const most = Math.max(0, Math.floor(r.height - 64 - (r.bottom - b.top - lifted)));
        const need = Math.max(0, Math.ceil(r.bottom - edge));
        const lift = need <= most ? need : 0;
        const at = { left: b.left, right: b.right, top: b.top + lifted - lift, bottom: b.bottom + lifted - lift };
        if (placed.some((o) => o.right > at.left && o.left < at.right && o.bottom > at.top && o.top < at.bottom)) {
            el.setAttribute('data-crowded', '');
            set(el, 0);
            continue;
        }
        placed.push(at);
        set(el, lift);
    }
}

/** A field that types: the keyboard comes up for it (a list, a box to tick or a button opens none). */
const _GL_TYPING_FIELD = 'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="image"]), textarea, [contenteditable="true"], [contenteditable=""]';

/** html.gl-kb-up while the keyboard is up for a field on the Go Live page: the Go Live bar steps aside so it never covers
 *  the field (broadcast.css). 12-21 third review: that followed the focus alone, and a field keeps the focus after the
 *  keyboard is put away (Android's back gesture, iOS's Done): Go Live and Preview stayed hidden with nothing over them.
 *  Now the keyboard itself: the visible viewport shorter than the page's by more than 80 px (in screen pixels, so a pinch
 *  zoom is no keyboard). A browser without visualViewport keeps the old rule (the focus). `field` is the element that has,
 *  or is about to have, the focus (a focusout names the next one). */
function _glKeyboardSync(field) {
    const de = document.documentElement;
    if (!de || !de.classList) return;
    const f = field === undefined ? document.activeElement : field;
    let up = !!(f && f.nodeType === 1 && typeof f.matches === 'function' && f.matches(_GL_TYPING_FIELD) && f.closest('#page-broadcast'));
    const vv = window.visualViewport;
    if (up && vv && vv.height > 0) up = window.innerHeight - vv.height * (vv.scale || 1) > 80;
    if (de.classList.contains('gl-kb-up') === up) return;
    de.classList.toggle('gl-kb-up', up);
    _glPreviewFit();
}

/** Size the preview again whenever the screen, the scroll, what sits above the preview (a Stream health card, the slot
 *  row) or what sits under it (the Go Live bar, the app bar it rests on) changes. 12-21 third review: the shared app bar
 *  arrives after the page is drawn (html.ov-has-appbar), steps away while a field has the focus (html.ov-typing), and its
 *  height is a variable on <html>: none of that resized the page or scrolled it, so the preview kept its old height
 *  and the Go Live bar, moved up onto the bar, covered 76 px of it at 667x375 until the next scroll. <html>'s class and
 *  style are watched, and the Go Live bar and the app bar themselves. The listeners go on once; what is watched is
 *  looked up again on every render (the page, its Go Live bar and the app bar are drawn anew). */
function _glPreviewFitWatch() {
    if (typeof window.addEventListener !== 'function') return;
    const w = window._glPvFit || (window._glPvFit = { ro: null, seen: [] });
    if (!w.on) {
        w.on = true;
        const fit = () => _glPreviewFit();
        const view = () => { _glKeyboardSync(); _glPreviewFit(); };
        window.addEventListener('resize', view, { passive: true });
        if (window.visualViewport) window.visualViewport.addEventListener('resize', view, { passive: true });
        if (typeof document.addEventListener === 'function') {
            document.addEventListener('scroll', fit, { capture: true, passive: true });
            document.addEventListener('focusin', (e) => _glKeyboardSync(e.target), true);
            document.addEventListener('focusout', (e) => _glKeyboardSync(e.relatedTarget || null), true);
            // the preview's pop-in and a bar or a dock sliding in move them with no resize and no scroll
            const moved = (e) => { if (e.target && typeof e.target.matches === 'function' && e.target.matches('#gl-preview, #gl-go-bar, .ovnav-appbar, #bcs-golive, .ovdk-pill')) _glPreviewLift(); };
            document.addEventListener('animationend', moved, true);
            document.addEventListener('transitionend', moved, true);
        }
        if (typeof ResizeObserver === 'function') w.ro = new ResizeObserver(fit);
        if (typeof MutationObserver === 'function' && document.documentElement) {
            new MutationObserver(() => { _glPreviewFitWatch(); _glPreviewFit(); })
                .observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
        }
    }
    if (!w.ro) return;
    const now = ['bc-stream-manager', 'gl-go-bar'].map((id) => document.getElementById(id))
        .concat([document.querySelector('.ovnav-appbar')]).filter(Boolean);
    if (now.length === w.seen.length && now.every((el, i) => el === w.seen[i])) return;
    for (const el of w.seen) w.ro.unobserve(el);
    for (const el of now) w.ro.observe(el);
    w.seen = now;
}

/** Start the watch (once); each panel render calls it. */
function _glPreviewWatch() {
    _glPreviewSync();
    if (_glPv.timer) return;
    // Signed in: the choices that mean the same anywhere follow the person through OpenVibe.Cam (Live's /api/cam/settings
    // proxy); camera and microphone ids stay on this device.
    if (typeof currentUser !== 'undefined' && currentUser && !window._glCamSync && OVCapture.settings.sync) {
        window._glCamSync = OVCapture.settings.sync({
            load: () => fetch('/api/cam/settings', { credentials: 'include' }).then((r) => (r.ok ? r.json() : null)),
            save: (s) => fetch('/api/cam/settings', { method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) }),
        });
        OVCapture.on('synced', (e) => {
            const saved = e && e.settings;
            if (!saved) return;
            window._glCamSettings = saved;
            const res = document.getElementById('bc-ws-resolution');
            if (res && [...res.options].some((o) => o.value === saved.resolution)) res.value = saved.resolution;
            const sheetRes = document.getElementById('gl-sheet-resolution');
            if (sheetRes) sheetRes.value = saved.resolution;
            const sheetMirror = document.getElementById('gl-sheet-mirror');
            if (sheetMirror) sheetMirror.checked = !!saved.mirror;
            try { localStorage.setItem('ov_bc_mirror_preview', saved.mirror ? '1' : '0'); } catch {}
        });
    }
    Promise.resolve(OVCapture.settings.load()).then((saved) => {
        if (!saved) return;
        window._glCamSettings = saved;
        const cam = document.getElementById('bc-create-camera');
        const mic = document.getElementById('bc-create-audio');
        const res = document.getElementById('bc-ws-resolution');
        if (cam && [...cam.options].some((o) => o.value === saved.lens)) cam.value = saved.lens;
        if (mic && [...mic.options].some((o) => o.value === saved.mic)) mic.value = saved.mic;
        if (res && [...res.options].some((o) => o.value === saved.resolution)) res.value = saved.resolution;
        const sheetRes = document.getElementById('gl-sheet-resolution');
        if (sheetRes) sheetRes.value = saved.resolution;
        const sheetMirror = document.getElementById('gl-sheet-mirror');
        if (sheetMirror) sheetMirror.checked = saved.mirror;
        try { localStorage.setItem('ov_bc_mirror_preview', saved.mirror ? '1' : '0'); } catch {}
    }).catch(() => {});
    document.addEventListener('change', (event) => {
        if (!['bc-create-camera', 'bc-create-audio', 'bc-ws-resolution'].includes(event.target?.id)) return;
        const cam = document.getElementById('bc-create-camera');
        const settings = {
            facing: cam?.selectedOptions[0]?.dataset.facing || window._glCamSettings?.facing || 'user',
            lens: cam?.value || 'main', mic: document.getElementById('bc-create-audio')?.value || 'default',
            resolution: document.getElementById('bc-ws-resolution')?.value || '720',
            mirror: (() => { try { return localStorage.getItem('ov_bc_mirror_preview') === '1'; } catch { return true; } })(),
        };
        window._glCamSettings = OVCapture.settings.save(settings);
        _glPreviewSync();
    });
    _glPv.timer = setInterval(() => {
        // Under the studio (live) the setup page is not on screen: nothing to keep in step until it is back (12-14).
        if (document.body.classList.contains('bc-studio-on') || document.hidden) return;
        _glPreviewSync();
        // Off the page for good: nothing left to watch.
        if (!document.getElementById('gl-preview') && !_glPv.stream) { clearInterval(_glPv.timer); _glPv.timer = 0; }
    }, 1000);
    document.addEventListener('visibilitychange', _glPreviewSync);
    window.addEventListener('online', _glPreviewSync);
    window.addEventListener('offline', _glPreviewSync);
}

/* ── Test privately (golive-setup redesign, part 3): ten seconds of what the preview holds, recorded in this browser
   and played back in the card, so the camera and the microphone are heard and seen before anyone else does. Nothing
   is uploaded and nobody is told: the recording lives in this page's memory until Done. ── */
const _glT = { rec: null, chunks: [], timer: 0, left: 0, url: '', pending: false };

function _glTestType(audioOnly) {
    const list = audioOnly ? ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']
        : ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
    if (typeof MediaRecorder === 'undefined') return null;
    return list.find((t) => { try { return MediaRecorder.isTypeSupported(t); } catch { return false; } }) || '';
}

function _glTestLabel(text) { const l = document.getElementById('gl-test-label'); if (l) l.textContent = text; }

/* Preview (or the recorded test) pressed before the camera was on turns it on (the press is the person's own) and opens
   once the card has the picture. 12-12 new-account walk at 390: a phone with no camera kept "Turning on the camera…"
   while the card already said there was none. Now a turn-on that failed (no camera, a refusal, no camera API here)
   gives the button back at once, and the card's fix box says why; one that worked but brought no picture, after 8 s. */
function _glTurnOnThen(what) {
    const ask = {};
    _glT.pending = what;
    _glT.ask = ask;
    _glTestLabel('Turning on the camera…');
    const giveBack = () => { if (_glT.ask === ask && _glT.pending) { _glT.pending = false; _glTestLabel('Preview'); } };
    Promise.resolve().then(() => requestMediaPermissions())
        .then((on) => { if (on === false) giveBack(); else setTimeout(giveBack, 8000); }, giveBack);
}

/* ── Preview (12-15, the owner: "The preview and test features suck … it shows a cropped and not full preview and doesn't
   show you how the stream will look nor loads the streams controls and layout, instead its within this page itself …
   redo that make it nicer and more elegant and less confusing"). One button on every screen, full screen: what viewers
   get, laid out as the viewer page is on this screen (the whole picture at its own shape, not mirrored, the player's
   controls, the channel line, the chat), and a switch to the studio you go live into (_glTestStudio: Flip, Mic, Camera,
   Settings). Go Live is in its foot. Nothing is sent anywhere and only you see it. ── */
let _glVP = null;   // { root, video, timer, meter, opener }

function _glPreviewOpen() {
    if (_glVP) { _glViewerPreviewClose(); return; }
    if (_glTS) { _glTestStudioEnd(); return; }
    const stream = _glPv.stream;
    if (!stream || !stream.getTracks().some((t) => t.readyState === 'live')) {
        // Pressed before the camera was on: this press turns it on, and the preview opens once the card has the picture.
        const perm = document.getElementById('bc-perm-btn');
        if (!_glPreviewOff() && perm && perm.offsetParent !== null && typeof requestMediaPermissions === 'function' && !_glT.pending) {
            _glTurnOnThen('preview');
            return;
        }
        const note = document.getElementById('gl-pv-note');
        // A camera that was allowed but did not open keeps its own words (which camera, another app), not "Allow … below".
        if (note && !(_glPv.failed && note.textContent)) note.textContent = _glPreviewOff() ? 'Turn the preview on (the eye) to see how viewers see you.' : 'Allow the camera and microphone below to see how viewers see you.';
        return;
    }
    _glViewerPreview(stream);
}

function _glViewerPreview(stream) {
    const e = (tag, attrs = {}, ...kids) => {
        const n = document.createElement(tag);
        Object.entries(attrs).forEach(([k, v]) => { if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v); });
        kids.filter(Boolean).forEach((k) => n.append(k));
        return n;
    };
    const ic = (name) => e('i', { class: `fa-solid ${name}`, 'aria-hidden': 'true' });
    const me = (typeof currentUser !== 'undefined' && currentUser) || {};
    const name = String(me.display_name || me.username || 'You');
    const titleEl = document.getElementById('bc-title');
    const title = String((titleEl && (titleEl.value || titleEl.textContent)) || '').trim() || 'Your stream';
    const link = (document.getElementById('gl-link') || {}).textContent || '';

    // The player, as the viewer page draws it: the picture whole (black bars where the shapes differ), LIVE, how many
    // watch, how long, and the control bar. Volume shows your microphone level; full screen works.
    const video = e('video', { class: 'glvp-video', muted: '', playsinline: '', autoplay: '', 'aria-label': 'Your camera, as viewers get it' });
    video.muted = true;
    video.srcObject = stream;
    const up = e('span', { class: 'glvp-up', text: '0:00' });
    const lvl = e('span', { class: 'glvp-lvl-fill' });
    const player = e('div', { class: 'glvp-player' }, video,
        e('div', { class: 'glvp-badges' }, e('span', { class: 'glvp-live', text: 'LIVE' }), e('span', { class: 'glvp-badge' }, ic('fa-eye'), e('span', { text: '0' })), e('span', { class: 'glvp-badge' }, up)),
        e('div', { class: 'glvp-controls' },
            e('span', { class: 'glvp-ctl', title: 'Pause' }, ic('fa-pause')),
            e('span', { class: 'glvp-ctl glvp-vol', title: 'Your microphone, as viewers hear it' }, ic('fa-volume-high'), e('span', { class: 'glvp-lvl' }, lvl)),
            e('span', { class: 'glvp-gap' }),
            e('span', { class: 'glvp-ctl glvp-q', text: 'Auto' }),
            e('button', { type: 'button', class: 'glvp-ctl', title: 'Full screen', 'aria-label': 'Full screen', onclick: () => { try { (document.fullscreenElement ? document.exitFullscreen() : player.requestFullscreen()).catch(() => {}); } catch { /* no full screen here */ } } }, ic('fa-expand'))));
    const face = e('span', { class: 'glvp-face' });
    if (me.avatar_url) { const img = e('img', { src: me.avatar_url, alt: '' }); img.onerror = () => { img.remove(); face.textContent = name.charAt(0).toUpperCase(); }; face.append(img); } else face.textContent = name.charAt(0).toUpperCase();
    const info = e('div', { class: 'glvp-info' }, face,
        e('div', { class: 'glvp-who' }, e('b', { text: title }), e('span', { text: name })),
        e('span', { class: 'glvp-follow' }, ic('fa-heart'), e('span', { text: 'Follow' })));
    const chat = e('aside', { class: 'glvp-chat', 'aria-label': 'Chat, as viewers see it' },
        e('div', { class: 'glvp-chat-h' }, ic('fa-comment'), e('span', { text: 'Stream chat' })),
        e('div', { class: 'glvp-chat-list' },
            e('p', { class: 'glvp-chat-sys', text: 'Your chat shows here: messages, emotes, alerts and tips, from every site you restream to.' })),
        e('div', { class: 'glvp-chat-in', text: 'Send a message…' }));
    const page = e('div', { class: 'glvp-page' }, e('div', { class: 'glvp-main' }, player, info), chat);

    const sw = (view, label, icon) => e('button', { type: 'button', role: 'tab', class: 'glvp-tab', 'data-v': view, 'aria-selected': view === 'viewer' ? 'true' : 'false', onclick: () => {
        if (view === 'studio') { _glViewerPreviewClose({ keepFocus: true }); _glTestStudio(); }
    } }, ic(icon), e('span', { text: label }));
    const close = e('button', { type: 'button', class: 'glvp-close', 'aria-label': 'Close the preview', title: 'Close', onclick: () => _glViewerPreviewClose() }, ic('fa-xmark'));
    const top = e('div', { class: 'glvp-top' },
        e('span', { class: 'glvp-only' }, ic('fa-lock'), e('span', { text: 'Only you see this' })),
        e('div', { class: 'glvp-switch', role: 'tablist', 'aria-label': 'Preview' }, sw('viewer', 'Viewers', 'fa-eye'), sw('studio', 'Your studio', 'fa-sliders')),
        close);
    const foot = e('div', { class: 'glvp-foot' },
        e('p', { class: 'glvp-where' }, link ? e('span', { text: `Viewers find you at ${link}` }) : e('span', { text: 'This is how viewers see you.' })),
        e('button', { type: 'button', class: 'glvp-go', onclick: () => { _glViewerPreviewClose({ keepFocus: true }); if (typeof goLiveFromWorkspace === 'function') goLiveFromWorkspace(); } }, ic('fa-tower-broadcast'), e('span', { text: 'Go Live' })));
    const root = e('div', { class: 'glvp', id: 'glvp', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Preview: how viewers see you' }, top, page, foot);
    document.body.append(root);
    document.body.classList.add('bc-previewing');
    const opener = document.activeElement;
    const setShape = () => { if (video.videoWidth && video.videoHeight) root.style.setProperty('--glvp-r', `${video.videoWidth} / ${video.videoHeight}`); };
    video.addEventListener('loadedmetadata', setShape);
    video.addEventListener('resize', setShape);
    try { const playing = video.play(); if (playing && playing.catch) playing.catch(() => {}); } catch { /* it plays when it can */ }
    const t0 = Date.now();
    const timer = setInterval(() => { const s = Math.floor((Date.now() - t0) / 1000); up.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }, 1000);
    let meter = null;
    if (window.OVCapture && typeof OVCapture.meter === 'function' && stream.getAudioTracks().length) {
        try { meter = OVCapture.meter(stream, (v) => { lvl.style.width = `${Math.round(Math.min(1, v * 1.6) * 100)}%`; }); } catch { /* no meter */ }
    }
    const onKey = (ev) => { if (ev.key === 'Escape') _glViewerPreviewClose(); };
    document.addEventListener('keydown', onKey);
    _glVP = { root, video, timer, meter, opener, onKey };
    close.focus({ preventScroll: true });
}

function _glViewerPreviewClose({ keepFocus = false } = {}) {
    const vp = _glVP;
    if (!vp) return;
    _glVP = null;
    clearInterval(vp.timer);
    if (vp.meter) { try { vp.meter(); } catch { /* */ } }
    document.removeEventListener('keydown', vp.onKey);
    try { if (document.fullscreenElement && vp.root.contains(document.fullscreenElement)) document.exitFullscreen(); } catch { /* */ }
    vp.video.srcObject = null;
    vp.root.remove();
    document.body.classList.remove('bc-previewing');
    if (!keepFocus && vp.opener && typeof vp.opener.focus === 'function') { try { vp.opener.focus({ preventScroll: true }); } catch { /* */ } }
}

/* ── Test privately in the studio (12-11; the owner: "make the test privately thing actually use the main UI … it full
   screens it … give them like 30 [seconds] … they can stop it early in the top right … the end stream button becomes the
   end test button … if they adjust their settings or camera … in that test mode, it will save … so that when they go live,
   it'll be like the correct setting"). On a phone the test is the live studio's own look, full screen, for 30 s: the
   picture as viewers will get it, a microphone meter, Flip, Mute, Camera and Settings acting on the card's camera (so
   every change is the one going live uses), and End test where End is. Nothing is sent anywhere. ── */
const _GL_TEST_SECONDS = 30;
let _glTS = null;   // { root, video, timer, left, meter, poll }
const _glTestOnPhone = () => !!(window.matchMedia && window.matchMedia('(max-width: 760px), (pointer: coarse) and (max-height: 520px)').matches);

/** The open private test's Mic and Camera choices on `stream`'s tracks (plan 71): they belong to the test, not to one
 *  camera, so a camera opened again (Flip, Settings, a new lens) keeps them. Once Go live now is pressed they are the
 *  studio's (carried), and a camera that finishes opening then stays on for the readiness check (going live applies
 *  them before anything is sent). */
function _glTestHold(stream) {
    if (!_glTS || _glTS.going || !stream) return;
    for (const t of stream.getAudioTracks()) t.enabled = !_glTS.micOff;
    for (const t of stream.getVideoTracks()) t.enabled = !_glTS.camOff;
}

/** The test's Mic and Camera choices go live with it (plan 71): one turned off here stays off from the first frame
 *  sent. They wait in the studio for the stream this slot starts (a refusal's Try again included) and become that
 *  stream's own switches, so another stream live from this browser keeps its own. The tracks come back on here, on this
 *  device only, so the readiness check sees the real camera (a disabled one reads as giving nothing); going live turns
 *  them off again before the stream exists (broadcast.js bcStudio.keep). From here the test's switches are fixed
 *  (going). False: no studio to carry them. */
function _glTestCarry(ts) {
    ts.going = true;
    const studio = window.bcStudio;
    if (!studio || typeof studio.carry !== 'function') return false;
    studio.carry({ micOff: !!ts.micOff, camOff: !!ts.camOff, slot: typeof _wsState !== 'undefined' ? _wsState.selectedId : null });
    if (_glPv.stream) _glPv.stream.getTracks().forEach((t) => { t.enabled = true; });
    return true;
}

function _glTestStudio() {
    if (_glTS) { _glTestStudioEnd(); return; }
    const stream = _glPv.stream;
    // A new test starts with both on: choices kept from an earlier test's refused Go live now are forgotten.
    if (window.bcStudio && typeof window.bcStudio.carry === 'function') window.bcStudio.carry(null);
    const e = (tag, attrs = {}, ...kids) => {
        const n = document.createElement(tag);
        Object.entries(attrs).forEach(([k, v]) => { if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v); });
        kids.filter(Boolean).forEach((k) => n.append(k));
        return n;
    };
    const ic = (name) => e('i', { class: `fa-solid ${name}`, 'aria-hidden': 'true' });
    const btn = (act, icon, label, fn) => e('button', { type: 'button', class: 'bcs-btn', 'data-act': act, onclick: fn }, e('span', { class: 'bcs-ico' }, ic(icon)), e('span', { class: 'bcs-lbl', text: label }));
    const video = e('video', { class: 'bcs-test-video', muted: '', playsinline: '', autoplay: '', 'aria-label': 'Your camera, as viewers will get it' });
    video.muted = true;
    const left = e('span', { class: 'bcs-live-t', text: `0:${String(_GL_TEST_SECONDS).padStart(2, '0')}` });
    const level = e('span', { class: 'bcs-test-lvl-fill' });
    const top = e('div', { class: 'bcs-top' },
        e('div', { class: 'bcs-top-l' },
            e('span', { class: 'bcs-live bcs-test-pill', role: 'status' }, e('span', { class: 'bcs-live-dot', 'aria-hidden': 'true' }), e('span', { text: 'Test' }), left),
            e('span', { class: 'bcs-pill bcs-test-only' }, ic('fa-lock'), e('b', { text: 'Only you' }))),
        e('div', { class: 'bcs-top-r' },
            e('span', { class: 'bcs-pill bcs-test-lvl', title: 'Your microphone', 'aria-label': 'Microphone level' }, ic('fa-microphone'), e('span', { class: 'bcs-test-lvl-bar' }, level)),
            e('button', { type: 'button', class: 'bcs-end', onclick: () => _glTestStudioEnd() }, 'End test')));
    // The choice is the test's own (_glTS.micOff/camOff), held on whichever camera is open (_glTestHold).
    const toggle = (kind, b) => {
        // Going live already carries the choices made before the press: a later one (a key or a screen reader reaches the
        // dimmed rail) would show Mic off while the stream goes out with the mic on.
        if (!_glTS || _glTS.going) return;
        const k = kind === 'audio' ? 'micOff' : 'camOff';
        _glTS[k] = !_glTS[k];
        _glTestHold(_glPv.stream);
        b.classList.toggle('is-off', _glTS[k]);
        // Mic or Camera changes what the no-camera card says (muted, kept off): say it now, not at the next look.
        _glTestNoCamera(none, noneTitle, noneWhy);
    };
    const rail = e('div', { class: 'bcs-rail', role: 'toolbar', 'aria-label': 'Test controls', 'aria-orientation': 'vertical' },
        btn('flip', 'fa-camera-rotate', 'Flip', () => _glPreviewControl('flip')),
        btn('mic', 'fa-microphone', 'Mic', (ev) => toggle('audio', ev.currentTarget)),
        btn('cam', 'fa-video', 'Camera', (ev) => toggle('video', ev.currentTarget)),
        btn('more', 'fa-sliders', 'Settings', () => _glPreviewControl('more')));
    const note = e('p', { class: 'bcs-test-note', text: 'Change anything here: Go live uses it.' });
    const go = e('button', { type: 'button', class: 'bcs-test-go', onclick: () => _glTestGoLive() }, ic('fa-tower-broadcast'), e('span', { text: 'Go live now' }));
    // No live camera (none here, a refusal, one that stopped or did not reopen): the test says so over the black picture
    // rather than seeming to wait for one (12-12 walk at 390: "Turning on the camera…" with nothing turning on).
    const noneTitle = e('b', { text: 'No camera' });
    const noneWhy = e('span', { class: 'bcs-test-none-why' });
    const none = e('div', { class: 'bcs-test-none', role: 'status' }, ic('fa-video-slash'), noneTitle, noneWhy);
    none.hidden = true;
    const root = e('div', { class: 'bcs bcs-test', id: 'bcs-test', role: 'dialog', 'aria-label': 'Your studio, privately' }, top, none, rail, e('div', { class: 'bcs-test-foot' }, note, go));
    document.body.append(video, root);
    document.body.classList.add('bc-testing');
    _glTS = { root, video, left: _GL_TEST_SECONDS, timer: 0, meter: null, poll: 0, micOff: false, camOff: false };
    // The picture follows the card's camera (Flip and Settings reopen it); mirrored as the preview is.
    const follow = () => {
        if (!_glTS) return;
        if (video.srcObject !== _glPv.stream) {
            _glTestHold(_glPv.stream);
            video.srcObject = _glPv.stream || null;
            video.play().catch(() => {});
            if (_glTS.meter) { try { _glTS.meter(); } catch { /* */ } _glTS.meter = null; }
            if (_glPv.stream && window.OVCapture && typeof OVCapture.meter === 'function') {
                try { _glTS.meter = OVCapture.meter(_glPv.stream, (v) => { level.style.width = `${Math.round(Math.min(1, v * 1.6) * 100)}%`; }); } catch { /* no meter */ }
            }
        }
        const facing = document.getElementById('bc-create-camera')?.selectedOptions[0]?.dataset.facing || 'user';
        let mirror = false;
        try { mirror = localStorage.getItem('ov_bc_mirror_preview') === '1' && facing === 'user'; } catch { /* */ }
        video.classList.toggle('bcs-mirror', mirror);
        _glTestNoCamera(none, noneTitle, noneWhy);
    };
    follow();
    _glTS.poll = setInterval(follow, 500);
    _glTS.timer = setInterval(() => {
        if (!_glTS) return;
        _glTS.left -= 1;
        left.textContent = `0:${String(Math.max(0, _glTS.left)).padStart(2, '0')}`;
        if (_glTS.left <= 0) _glTestStudioEnd();
    }, 1000);
}

/** The test's "No camera" state, read from the card's camera each time the picture is followed: hidden while a camera
 *  is live (turned off with the test's Camera button counts as live) or one is opening (Flip, Settings); otherwise what
 *  is missing, and the card's own words when the camera failed to open. It says what this preview has, never what
 *  viewers will get: a camera that ended is not handed to going live (broadcast.js _takeGoLiveHandoff), so Go live now
 *  opens the camera again and sends its picture, kept off only when Camera was turned off here, with the Mic as set. */
function _glTestNoCamera(box, title, why) {
    const s = _glPv.stream;
    const live = (list) => list.some((t) => t.readyState === 'live');
    const cam = !!s && live(s.getVideoTracks());
    box.hidden = cam || !!_glPv.starting;
    if (box.hidden) return;
    const micLive = !!s && live(s.getAudioTracks());
    if (micLive) {
        const muted = !!(_glTS && _glTS.micOff) || !s.getAudioTracks().some((t) => t.readyState === 'live' && t.enabled !== false);
        const camOff = !!(_glTS && _glTS.camOff);
        title.textContent = muted ? 'No camera, microphone muted' : 'No camera, microphone on';
        why.textContent = camOff ? 'Go live now opens your camera again, kept off as you set it.'
            : 'Go live now may turn your camera back on.';
        return;
    }
    const note = document.getElementById('gl-pv-note');
    const said = _glPv.failed && note ? String(note.textContent || '').trim() : '';
    title.textContent = 'No camera or microphone';
    why.textContent = said || 'End the test, then turn them on in the card.';
}

/* Go live from the test (12-11, the owner: "other than just end test, you should be able to just start the official
   stream … on that page, and then it doesn't have to lag and reload the whole controls"). The test's screen stays up on
   the camera's last frame, saying "Going live", while the studio takes the camera over (a phone cannot open one camera
   twice), and gives way the moment the live studio is on; when nothing started (a refusal, no slot), straight back to
   the card. Everything changed in the test is what goes live: it is the card's own camera and settings. */
async function _glTestGoLive() {
    if (!_glTS || _glTS.going) return;
    const ts = _glTS;
    ts.going = true;
    clearInterval(ts.timer);
    clearInterval(ts.poll);
    ts.root.classList.add('is-going');
    const v = ts.video;
    try {
        const c = document.createElement('canvas');
        c.width = v.videoWidth || 0;
        c.height = v.videoHeight || 0;
        if (c.width && c.height) { c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); v.poster = c.toDataURL('image/jpeg', 0.72); }
    } catch { /* the frame could not be kept: the screen goes dark for a moment */ }
    v.srcObject = null;
    _glTestCarry(ts);
    const before = new Set(typeof broadcastState !== 'undefined' && broadcastState.streams ? broadcastState.streams.keys() : []);
    const pill = ts.root.querySelector('.bcs-test-pill');
    if (pill) pill.replaceChildren(Object.assign(document.createElement('span'), { className: 'bcs-live-dot' }), document.createTextNode('Going live'));
    const button = ts.root.querySelector('.bcs-test-go');
    if (button) { button.disabled = true; button.querySelector('span').textContent = 'Starting…'; }
    let settled = false;
    const studioOn = () => document.body.classList.contains('bc-studio-on');
    const done = () => {
        if (settled) return;
        settled = true;
        watch.disconnect();
        clearTimeout(limit);
        if (_glTS === ts) _glTestStudioEnd({ quiet: true });
    };
    const watch = new MutationObserver(() => { if (studioOn()) done(); });
    watch.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    const limit = setTimeout(done, 25000);
    try {
        await goLiveFromWorkspace();
    } catch (err) {
        done();
        throw err;
    }
    // A stream that was not live before this press (another one from this browser may have been).
    const started = typeof broadcastState !== 'undefined' && !!broadcastState.streams && [...broadcastState.streams.keys()].some((id) => !before.has(id));
    // Nothing started (a refusal, no slot): back to the card, and the choices stay for Try again (or the next Go Live
    // in this slot); a new test forgets them.
    if (studioOn() || !started) done();
}

function _glTestStudioEnd({ quiet = false } = {}) {
    if (!_glTS) return;
    clearInterval(_glTS.timer);
    clearInterval(_glTS.poll);
    if (_glTS.meter) { try { _glTS.meter(); } catch { /* */ } }
    ['audio', 'video'].forEach((k) => { const t = _glPv.stream && (k === 'audio' ? _glPv.stream.getAudioTracks() : _glPv.stream.getVideoTracks())[0]; if (t) t.enabled = true; });
    _glTS.video.srcObject = null;
    _glTS.video.remove();
    _glTS.root.remove();
    _glTS = null;
    document.body.classList.remove('bc-testing');
    _glCloseDeviceSheet();
    _glTestLabel('Preview');
    if (!quiet && typeof toast === 'function') toast('Test done. Your camera and settings stay as you left them for going live.', 'success');
}

function _glTestPrivately() {
    if (_glTS) { _glTestStudioEnd(); return; }
    if (_glT.rec) { _glTestStop(); return; }
    const stream = _glPv.stream;
    if (_glTestOnPhone() && stream && stream.getTracks().some((t) => t.readyState === 'live')) { _glTestStudio(); return; }
    const note = document.getElementById('gl-pv-note');
    if (!stream || !stream.getTracks().some((t) => t.readyState === 'live')) {
        // Pressed before the camera was on (12-08, the config agent's walk: the note went to a preview the card was not
        // showing, so nothing seemed to happen): this press is the person's own, so it turns the camera on, and the test
        // starts once the preview shows. If the camera cannot open, the card's fix box says why and the label comes back.
        const perm = document.getElementById('bc-perm-btn');
        if (!_glPreviewOff() && perm && perm.offsetParent !== null && typeof requestMediaPermissions === 'function' && !_glT.pending) {
            _glTurnOnThen(true);
            return;
        }
        if (note && !(_glPv.failed && note.textContent)) note.textContent = _glPreviewOff() ? 'Turn the preview on (the eye) to record a test.' : 'Allow the camera and microphone below, then record a test.';
        return;
    }
    const audioOnly = !stream.getVideoTracks().length;
    const type = _glTestType(audioOnly);
    if (type === null) { if (note) note.textContent = 'This browser cannot record a test. Going live still works.'; return; }
    _glTestClear();
    let rec;
    try { rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined); } catch { if (note) note.textContent = 'This browser cannot record a test. Going live still works.'; return; }
    _glT.rec = rec;
    _glT.chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) _glT.chunks.push(e.data); };
    rec.onstop = () => _glTestShow(rec.mimeType || type || (audioOnly ? 'audio/webm' : 'video/webm'), audioOnly);
    rec.start(1000);
    const btn = document.getElementById('gl-test-btn');
    if (btn) btn.classList.add('is-rec');
    _glT.left = _GL_TEST_SECONDS;
    _glTestLabel(`Recording · ${_glT.left} s · tap to stop`);
    _glT.timer = setInterval(() => {
        _glT.left -= 1;
        if (_glT.left <= 0) { _glTestStop(); return; }
        _glTestLabel(`Recording · ${_glT.left} s · tap to stop`);
    }, 1000);
}

/** Stop recording. discard: drop it (going live, or the page changing) rather than play it back. */
function _glTestStop(discard = false) {
    clearInterval(_glT.timer);
    _glT.timer = 0;
    const rec = _glT.rec;
    _glT.rec = null;
    const btn = document.getElementById('gl-test-btn');
    if (btn) btn.classList.remove('is-rec');
    _glTestLabel('Preview');
    if (rec && rec.state !== 'inactive') {
        if (discard) rec.onstop = null;
        try { rec.stop(); } catch { /* */ }
    }
    if (discard) _glTestClear();
}

function _glTestShow(type, audioOnly) {
    const box = document.getElementById('gl-preview');
    if (!box || !_glT.chunks.length) return;
    _glTestClear();
    _glT.url = URL.createObjectURL(new Blob(_glT.chunks, { type }));
    _glT.chunks = [];
    const wrap = document.createElement('div');
    wrap.className = 'gl-test-play';
    wrap.id = 'gl-test-play';
    const media = document.createElement(audioOnly ? 'audio' : 'video');
    media.src = _glT.url;
    media.controls = true;
    media.playsInline = true;
    media.setAttribute('aria-label', 'Your private test');
    const bar = document.createElement('div');
    bar.className = 'gl-test-bar';
    const say = document.createElement('span');
    say.textContent = 'Your test, only on this device. Check the picture and that you can hear yourself.';
    const done = document.createElement('button');
    done.type = 'button';
    done.className = 'gl-test-done';
    done.textContent = 'Done';
    done.onclick = _glTestClear;
    bar.append(say, done);
    wrap.append(media, bar);
    box.append(wrap);
    media.play().catch(() => { /* the controls are there: a tap plays it */ });
}

function _glTestClear() {
    const w = document.getElementById('gl-test-play');
    if (w) w.remove();
    if (_glT.url) { URL.revokeObjectURL(_glT.url); _glT.url = ''; }
}

/* ── Labels on the stream (L1, Live #477, common.content-labels@1): the creator sets them; the AI only suggests, and a
   suggestion is the creator's to confirm. Saved with the rest of the card (_wsSaveAll sends labels). ── */
const _GL_LABELS = [['nudity', 'Nudity'], ['language', 'Strong language'], ['graphic', 'Graphic'], ['18+', '18+'], ['flashing', 'Flashing lights'], ['spoilers', 'Spoilers']];
const _glLabelName = (id) => (_GL_LABELS.find(([k]) => k === id) || [id, id])[1];

function _glLabelsOf(ms) {
    let raw = ms && ms.content_labels;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
    const pick = (v) => (Array.isArray(v) ? v : []).filter((l) => _GL_LABELS.some(([k]) => k === l));
    return { labels: pick(raw && raw.labels), suggested: pick(raw && raw.suggested) };
}

function _glLabelsSummary(ms, short = false) {
    const { labels, suggested } = _glLabelsOf(ms);
    if (!labels.length) return suggested.length && !short ? `None · ${suggested.length} suggested` : 'none';
    if (short && labels.length > 2) return `${labels.length}`;
    return labels.map(_glLabelName).join(', ');
}

/**
 * 18+ is one setting and one switch, the 18+ chip on the card (the owner, 12-12: "why is my stream even marked 18+ … i
 * dont have my stream set to mature", then "18+ and mature should be the same shit"). It sets the 18+ label and the
 * older is_nsfw column together; a slot with either is 18+.
 */
function _glIsAdult(ms) {
    return !!(ms && (Number(ms.is_nsfw) || _glLabelsOf(ms).labels.includes('18+')));
}

/** 18+ on or off: the label (the home page, the gate) and is_nsfw together. */
function _glSetAdult(on) {
    const ms = _wsState.selectedMs;
    if (!ms) return;
    const cur = _glLabelsOf(ms);
    const labels = on ? [...new Set([...cur.labels, '18+'])] : cur.labels.filter((l) => l !== '18+');
    ms.content_labels = { labels, suggested: cur.suggested.filter((l) => !labels.includes(l)) };
    ms.is_nsfw = on ? 1 : 0;
    const chip = document.getElementById('bc-nsfw');
    if (chip) chip.checked = !!on;
    const v = document.getElementById('gl-mature-v');
    if (v) v.textContent = on ? 'on' : 'off';
    _wsMarkDirty();
}

/* ── Tab switching ───────────────────────────────────────────── */

function _wsTabSwitch(tabId) {
    const fold = { endpoint: 'gl-endpoint', history: 'gl-history', settings: 'bc-ws-restream-details' }[tabId];
    if (fold) _glOpenFold(fold);
}

/* ── Floating save bar (Discord-style) ───────────────────────── */

function _wsEnsureSaveBar() {
    return; // no save bar: changes save as they are made
    // eslint-disable-next-line no-unreachable
    if (document.getElementById('bc-ws-save-bar')) return;
    const bar = document.createElement('div');
    bar.className = 'bc-ws-save-bar hidden';
    bar.id = 'bc-ws-save-bar';
    bar.style.display = 'none';
    bar.innerHTML = `
        <span id="bc-ws-save-status" class="bc-ws-save-status bc-ws-dirty">Unsaved changes</span>
        <button class="btn btn-small bc-ws-discard-btn" onclick="_wsDiscardChanges()">
            Discard
        </button>
        <button class="btn btn-primary btn-small bc-ws-save-btn" id="bc-ws-save-btn"
            onclick="_wsSaveAll()">
            <i class="fa-solid fa-floppy-disk"></i> Save Changes
        </button>
    `;
    document.body.appendChild(bar);
}

function _wsDiscardChanges() {
    _wsState.dirty = false;
    _wsUpdateSaveButton();
    // Re-render panel to restore original values
    if (_wsState.selectedId) _wsSelectStream(_wsState.selectedId);
}

/**
 * Show a studio window in the browser's top layer (app.js `ovTopLayer`). On a phone the site's bar and the app bar lie over every
 * z-index a page can give: the restream window's title was under one and its Save button under the other (the owner, 12-27: "I don't
 * see a save button on this interface").
 */
function _wsShowOverlay(overlay) {
    overlay.setAttribute('data-ov-top', '');
    document.body.appendChild(overlay);
    if (typeof ovTopLayer === 'function') ovTopLayer(overlay, true);
}
function _wsHideOverlay(overlay) {
    if (typeof ovTopLayer === 'function') ovTopLayer(overlay, false);
    overlay.remove();
}

/* ── Custom confirm modal (replaces browser confirm()) ───────── */

/** Save, Discard or Cancel. `canSave: false`: what is there cannot be saved yet, so Save is not offered. */
function _wsConfirmUnsaved(message, { canSave = true } = {}) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'bc-ws-confirm-overlay';
        overlay.innerHTML = `
            <div class="bc-ws-confirm-dialog">
                <h3><i class="fa-solid fa-triangle-exclamation" style="color:var(--warning-text, var(--warning))"></i> Unsaved Changes</h3>
                <p>${esc(message || 'You have unsaved changes.')}</p>
                <div class="bc-ws-confirm-actions">
                    <button class="btn btn-small" id="bc-ws-confirm-cancel">${canSave ? 'Cancel' : 'Keep editing'}</button>
                    <button class="btn btn-small btn-outline" id="bc-ws-confirm-discard">Discard</button>
                    ${canSave ? `<button class="btn btn-small btn-primary" id="bc-ws-confirm-save">
                        <i class="fa-solid fa-floppy-disk"></i> Save
                    </button>` : ''}
                </div>
            </div>
        `;
        _wsShowOverlay(overlay);

        const cleanup = (result) => {
            _wsHideOverlay(overlay);
            resolve(result);
        };
        overlay.querySelector('#bc-ws-confirm-cancel').onclick = () => cleanup('cancel');
        overlay.querySelector('#bc-ws-confirm-discard').onclick = () => cleanup('discard');
        if (canSave) overlay.querySelector('#bc-ws-confirm-save').onclick = () => cleanup('save');
        overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup('cancel'); });
        // The keyboard is in the question while it is asked: Tab goes round its buttons, Escape is Cancel.
        const buttons = [...overlay.querySelectorAll('button')];
        overlay.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); cleanup('cancel'); }
            const end = e.shiftKey ? buttons[0] : buttons.at(-1);
            if (e.key === 'Tab' && document.activeElement === end) { e.preventDefault(); (e.shiftKey ? buttons.at(-1) : buttons[0]).focus(); }
        });
        overlay.querySelector(canSave ? '#bc-ws-confirm-save' : '#bc-ws-confirm-cancel').focus({ preventScroll: true });
    });
}

/** General-purpose confirm dialog (OK/Cancel) — for destructive actions like regenerate key, delete */
function _wsConfirmAction(message, { title = 'Are you sure?', okLabel = 'Confirm', okClass = 'btn-danger' } = {}) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'bc-ws-confirm-overlay';
        overlay.innerHTML = `
            <div class="bc-ws-confirm-dialog">
                <h3><i class="fa-solid fa-triangle-exclamation" style="color:var(--warning-text, var(--warning))"></i> ${esc(title)}</h3>
                <p>${esc(message)}</p>
                <div class="bc-ws-confirm-actions">
                    <button class="btn btn-small" id="bc-ws-confirm-cancel">Cancel</button>
                    <button class="btn btn-small ${okClass}" id="bc-ws-confirm-ok">${esc(okLabel)}</button>
                </div>
            </div>
        `;
        _wsShowOverlay(overlay);

        const cleanup = (result) => {
            _wsHideOverlay(overlay);
            resolve(result);
        };
        overlay.querySelector('#bc-ws-confirm-cancel').onclick = () => cleanup(false);
        overlay.querySelector('#bc-ws-confirm-ok').onclick = () => cleanup(true);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(false); });
    });
}

/**
 * Keep a quality change made while live (the phone studio's Video quality) as the slot's default for next time: the
 * slot's settings blob with the new resolution, frame rate and bitrate, and the Video quality form, when it shows that
 * slot.
 */
async function _wsRememberQuality(managedStreamId, { resolution, fps, bitrate }) {
    if (!managedStreamId || Number(managedStreamId) !== Number(_wsState.selectedId) || !_wsState.profile) return false;
    const profile = { ..._wsState.profile, resolution: String(resolution), fps: String(fps), bitrate: Number(bitrate) };
    await api('/streams/broadcast-settings', { method: 'PUT', body: { managed_stream_id: Number(managedStreamId), settings: profile } });
    _wsState.profile = profile;
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
    set('bc-ws-resolution', profile.resolution); set('bc-ws-fps', profile.fps); set('bc-ws-bitrate', profile.bitrate);
    _wsSyncQualitySummary();
    return true;
}

/** Video quality's row says what is set: "720p · 30 fps · 2500 kbps" (the bitrate drops off on the narrowest phones). */
function _wsQualitySummaryHTML(resolution, fps, bitrate) {
    return `${esc(String(resolution))}p · ${esc(String(fps))} fps<span class="bc-sum-more"> · ${esc(String(bitrate))} kbps</span>`;
}

function _wsSyncQualitySummary() {
    const val = (id) => document.getElementById(id)?.value;
    for (const [sel, pre, bitrate] of [['.bc-ws-quality:not(.bc-ws-screen-quality)', 'bc-ws-', 2500], ['.bc-ws-screen-quality', 'bc-ws-screen-', 3000]]) {
        const sum = document.querySelector(`${sel} .bc-sum-val`);
        if (sum && val(`${pre}resolution`)) sum.innerHTML = _wsQualitySummaryHTML(val(`${pre}resolution`), val(`${pre}fps`) || '30', val(`${pre}bitrate`) || bitrate);
    }
}

/* ── Live stats timer ────────────────────────────────────────── */

function _wsStartLiveStatsTimer(liveSessionId, liveSessionData) {
    if (_wsState._liveStatsTimer) clearInterval(_wsState._liveStatsTimer);
    if (!liveSessionId) return;

    const update = () => {
        const uptimeEl = document.getElementById('bc-ws-uptime');
        const statUptimeEl = document.getElementById('bc-ws-stat-uptime');
        const statViewersEl = document.getElementById('bc-ws-stat-viewers');
        const statBitrateEl = document.getElementById('bc-ws-stat-bitrate');

        if (uptimeEl && liveSessionData?.startedAt) {
            uptimeEl.textContent = _wsFormatUptime(liveSessionData.startedAt);
        }
        if (statUptimeEl && liveSessionData?.startedAt) {
            statUptimeEl.textContent = _wsFormatUptime(liveSessionData.startedAt);
        }
        if (statViewersEl && liveSessionData?.streamData) {
            const sd = liveSessionData.streamData;
            statViewersEl.textContent = String(Number(sd.total_viewer_count ?? sd.viewer_count) || 0);
            const places = Array.isArray(sd.viewer_places?.places) ? sd.viewer_places.places : null;
            if (places && places.length > 1)
                statViewersEl.title = places.map((p) => `${p.name} ${p.count == null ? 'live' : p.count}`).join(' · ');
            else statViewersEl.removeAttribute('title');
        }
        if (statBitrateEl) {
            // Try to read bitrate from broadcastState stats
            const stats = broadcastState?.stats;
            if (stats?.bitrate) {
                statBitrateEl.textContent = Math.round(stats.bitrate / 1000) + ' kbps';
            }
        }
    };

    update();
    let ticks = 0;
    const raids = () => { if (_wsState.raidOffered && typeof raidIncoming === 'function') raidIncoming(); };   // who raids you (LIVE_RAID)
    raids();
    _wsState._liveStatsTimer = setInterval(() => { update(); _glAutoTitleMaybePoll(); if (++ticks % 10 === 0) raids(); }, 1000);
}

/* ── End stream (remote kill) ────────────────────────────────── */

async function _wsEndStream() {
    const confirmed = await _wsConfirmUnsaved('End this live stream? Viewers will be disconnected.');
    if (confirmed === 'cancel') return;
    if (confirmed === 'save') await _wsSaveAll();

    // Find the active session for this managed stream
    const liveSessionId = _wsGetLiveSessionId(_wsState.selectedId);
    if (!liveSessionId) {
        toast('No active stream found', 'error');
        return;
    }

    try {
        await api(`/streams/${liveSessionId}`, { method: 'DELETE' });   // DELETE /api/streams/:id ends it (owner or staff)
        if (typeof stopBroadcast === 'function') stopBroadcast();
        toast('Stream ended', 'success');
        updateWorkspaceLiveStatus();
    } catch (err) {
        toast(err?.message || 'Failed to end stream', 'error');
    }
}

/* ── Popout chat ─────────────────────────────────────────────── */

function _wsOpenPopoutChat() {
    const ms = _wsState.selectedMs;
    if (!ms) return;
    // The channel's own chat: /popout/<username>[/<live session>] follows the channel's live state, so it is the
    // right window before going live too (never global chat).
    const liveSessionId = _wsGetLiveSessionId(ms.id) || null;
    const username = (typeof currentUser !== 'undefined' && currentUser && currentUser.username) || null;
    // An unlisted slot's name goes along: the pop-out finds a named unlisted stream by it, never by its number.
    if (typeof popoutChat === 'function' && (username || liveSessionId)) { popoutChat('stream', liveSessionId, username, ms.unlisted ? (ms.slug || null) : null); return; }
    if (!username) return;
    window.open(`/popout/${encodeURIComponent(username)}`, `openvibe_chat_chan-${username}`, 'width=400,height=600,menubar=no,toolbar=no,resizable=yes');
}

/* ── Method cards ────────────────────────────────────────────── */

const _WS_METHODS = [
    { id: 'browser', icon: 'globe', label: 'Browser', hint: 'Camera, mic, or screen from your browser' },
    { id: 'whip', icon: 'satellite-dish', label: 'WHIP', hint: 'OBS WHIP encoder / external WebRTC' },
    { id: 'rtmp', icon: 'server', label: 'RTMP', hint: 'OBS / Streamlabs / IRL Pro' },
    { id: 'cli', icon: 'terminal', label: 'CLI / FFmpeg', hint: 'FFmpeg, Pi, RTSP cameras' },
];
const _WS_BROWSER_MODES = [
    { id: 'camera', icon: 'video', label: 'Camera & Mic', hint: 'Webcam + microphone' },
    { id: 'camera_only', icon: 'camera', label: 'Camera Only', hint: 'Video only, no audio' },
    { id: 'mic_only', icon: 'microphone', label: 'Mic Only', hint: 'Audio-only with image' },
    { id: 'screen', icon: 'display', label: 'Screen Share', hint: 'Tab, window, or display' },
];

// Phones (and some browsers) cannot capture a screen at all.
function _wsCanShareScreen() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
}

/** What the chosen card is, in a line: under the pickers on a phone, where the cards show only their names. */
function _wsPickHint(kind, id) {
    if (kind === 'mode' && id === 'screen' && !_wsCanShareScreen()) return 'This browser cannot share a screen: go live from a computer for that';
    const m = (kind === 'method' ? _WS_METHODS : _WS_BROWSER_MODES).find((x) => x.id === id);
    return m ? m.hint : '';
}

/** The line over Allow …, before the browser may use the camera or microphone. */
/**
 * What viewers will get, said before the button (market outcome 6: a pre-flight summary of what will be captured; 5:
 * what can and cannot change once live, and the browsers). The device names are the setup card's own: each
 * [data-pick-for] here is kept current by _bcSyncPicks (broadcast-devices.js), like the card's rows.
 */
function _wsPreflight(mode) {
    // Until a device is picked by name, the line says whose it is ("your camera"), never the select's "Default".
    const cam = '<b data-pick-for="bc-create-camera" data-pick-default="your camera">your camera</b>';
    const mic = '<b data-pick-for="bc-create-audio" data-pick-default="your microphone">your microphone</b>';
    const rows = mode === 'mic_only' ? [['fa-microphone', `Sound from ${mic}`], ['fa-eye-slash', 'No picture']]
        : mode === 'camera_only' ? [['fa-video', `Picture from ${cam}`], ['fa-volume-xmark', 'No sound']]
        : mode === 'screen' ? [['fa-display', 'Your screen, a window or a tab: your browser asks which when you press Go Live'], ['fa-microphone', 'Your microphone and camera bubble, as set above']]
        : [['fa-video', `Picture from ${cam}`], ['fa-microphone', `Sound from ${mic}`]];
    const can = mode === 'screen' ? 'While live you can mute the microphone. Switching to your camera means a new stream.'
        : mode === 'mic_only' ? 'While live you can mute the microphone. Adding a picture means a new stream.'
        : mode === 'camera_only' ? 'While live you can turn the camera off or switch cameras. Sharing your screen instead means a new stream.'
        : 'While live you can mute, turn the camera off or switch cameras. Sharing your screen instead means a new stream.';
    return `<div class="bc-preflight" role="group" aria-labelledby="bc-preflight-h">
                    <p class="bc-preflight-h" id="bc-preflight-h">What viewers will get</p>
                    <ul>${rows.map(([icon, text]) => `<li><i class="fa-solid ${icon}" aria-hidden="true"></i><span>${text}</span></li>`).join('')}</ul>
                    <p class="bc-preflight-note">${can} Works in Chrome, Edge, Firefox and Safari.</p>
                </div>`;
}

function _wsPermHint(mode) {
    return mode === 'mic_only' ? 'Your browser will ask first: tap Allow. Nobody hears you until you press Go Live.'
        : mode === 'camera_only' ? 'Your browser will ask first: tap Allow. Nobody sees you until you press Go Live.'
        : mode === 'screen' ? 'Your browser asks which screen to share when you go live.'
        : 'Your browser will ask first: tap Allow. Nobody sees or hears you until you press Go Live.';
}

// The cards are buttons in a radio group: a tap or a key chooses one, and a screen reader says which is chosen.
function _wsRenderPickCards(list, selected, attr, handler) {
    return list.map(m => `
        <button type="button" role="radio" aria-checked="${selected === m.id}" class="bc-method-card-sm${selected === m.id ? ' selected' : ''}${m.id === 'screen' && !_wsCanShareScreen() ? ' is-unavailable' : ''}"
            ${attr}="${m.id}" onclick="${handler}('${m.id}')">
            <i class="fa-solid fa-${m.icon}" aria-hidden="true"></i>
            <strong>${m.label}</strong>
            <span class="bc-card-sm-hint">${m.hint}</span>
        </button>`).join('');
}

function _wsRenderMethodCards(selected) {
    return _wsRenderPickCards(_WS_METHODS, selected, 'data-wsmethod', '_wsSelectMethod');
}

function _wsRenderBrowserModeCards(selected) {
    return _wsRenderPickCards(_WS_BROWSER_MODES, selected, 'data-wsbrowsermode', '_wsSelectBrowserMode');
}

/* ── Method-specific endpoint info ───────────────────────────── */

// Live's WHIP takes the slot id in the path (key as Bearer token); OpenRestream's takes the key itself.
function _wsWhipUrl(managedStreamId, streamKey) {
    if (_wsState.openreWhipUrl) return `${_wsState.openreWhipUrl.replace(/\/$/, '')}/${streamKey}`;
    const whipBaseUrl = (_wsState.whipUrlBase || window.location.origin).replace(/\/$/, '');
    return `${whipBaseUrl}/whip/${managedStreamId || streamKey}`;
}

function _wsRenderMethodEndpoint(method, streamKey, managedStreamId) {
    if (!streamKey) return '';
    const rtmpServer = _wsState.rtmpUrl || 'rtmp://openvibe.live/live';
    const jsmpegServer = (_wsState.openreJsmpegUrl || 'http://openvibe.live:PORT').replace(/\/$/, '');

    if (method === 'rtmp') {
        return `
        <div class="bc-ws-method-info">
            <div class="bc-ws-method-info-row">
                <span class="bc-ws-method-info-label">RTMP Server</span>
                <div class="bc-ws-method-info-val">
                    <code>${esc(rtmpServer)}</code>
                    <button class="btn btn-xs btn-ghost" onclick="_wsCopyText('${esc(rtmpServer)}')" title="Copy">
                        <i class="fa-solid fa-copy"></i>
                    </button>
                </div>
            </div>
            <div class="bc-ws-method-info-row">
                <span class="bc-ws-method-info-label">Stream Key</span>
                <span class="bc-ws-method-info-note">Use the key shown above</span>
            </div>
            <p class="bc-ws-method-info-hint">
                <strong>OBS:</strong> Settings, then Stream, then Service: Custom, then paste server &amp; key above.<br>
                <strong>Streamlabs / IRL Pro:</strong> Use Custom RTMP with the same server &amp; key.
            </p>
        </div>`;
    }

    if (method === 'browser') {
        return `
        <div class="bc-ws-method-info">
            <div class="bc-ws-method-info-row">
                <span class="bc-ws-method-info-label">Browser Streaming</span>
                <span class="bc-ws-method-info-note">Use the Go Live button on the Stream tab &mdash; no extra config needed.</span>
            </div>
            <p class="bc-ws-method-info-hint">
                Your browser will capture camera, microphone, and/or screen depending on your selected capture mode.
                Make sure to allow permissions when prompted.
            </p>
        </div>`;
    }

    if (method === 'whip') {
        const whipUrl = _wsWhipUrl(managedStreamId, streamKey);
        return `
        <div class="bc-ws-method-info">
            <div class="bc-ws-method-info-row">
                <span class="bc-ws-method-info-label">WHIP URL</span>
                <div class="bc-ws-method-info-val">
                    <code style="word-break:break-all">${esc(whipUrl)}</code>
                    <button class="btn btn-xs btn-ghost" onclick="_wsCopyText('${esc(whipUrl)}')" title="Copy WHIP URL">
                        <i class="fa-solid fa-copy"></i>
                    </button>
                </div>
            </div>
            <div class="bc-ws-method-info-row">
                <span class="bc-ws-method-info-label">Bearer Token</span>
                <span class="bc-ws-method-info-note">Use the stream key shown above as the Bearer Token in OBS.</span>
            </div>
            <p class="bc-ws-method-info-hint">
                <strong>OBS WHIP setup:</strong> Settings, then Stream, then Service: WHIP, then paste URL above.
                Set Bearer Token to your stream key. Your stream will auto-start when OBS begins transmitting.
            </p>
        </div>`;
    }

    if (method === 'cli') {
        const whipUrl = _wsWhipUrl(managedStreamId, streamKey);
        return `
        <div class="bc-ws-method-info">
            <h4 style="margin:8px 0 4px"><i class="fa-solid fa-terminal"></i> CLI / FFmpeg Streaming</h4>
            <p class="bc-ws-method-info-hint" style="margin-bottom:8px">
                Stream from the command line using <strong>FFmpeg</strong>, <strong>GStreamer</strong>, or any tool that outputs to RTMP, WebRTC (WHIP), or JSMPEG.
                Pick the protocol that fits your use case below.
            </p>

            <div class="bc-ws-cli-tabs" id="bc-ws-cli-tabs">
                <button type="button" class="bc-ws-cli-tab active" onclick="_wsCliTab('jsmpeg')"><i class="fa-solid fa-bolt"></i> JSMPEG</button>
                <button type="button" class="bc-ws-cli-tab" onclick="_wsCliTab('rtmp')"><i class="fa-solid fa-server"></i> RTMP</button>
                <button type="button" class="bc-ws-cli-tab" onclick="_wsCliTab('whip')"><i class="fa-solid fa-satellite-dish"></i> WebRTC (WHIP)</button>
            </div>

            <!-- ═══ JSMPEG Tab ═══ -->
            <div class="bc-ws-cli-panel active" data-clipanel="jsmpeg">
                <p class="bc-ws-cli-desc"><strong>Lowest latency</strong> &mdash; uses MPEG-TS over HTTP. Best for robots, Raspberry Pi, or any scenario where sub-second latency matters. Limited to MPEG1 video codec.</p>
                <p class="muted" style="font-size:0.82rem"><i class="fa-solid fa-circle-info"></i> Port will be assigned once the stream session starts.</p>

                <h5><i class="fa-solid fa-video"></i> Camera + Audio</h5>
                <pre class="bc-ws-cli-code">ffmpeg -f v4l2 -framerate 24 -i /dev/video0 \\
  -f alsa -i default \\
  -f mpegts -codec:v mpeg1video -s 640x480 -b:v 350k \\
  -codec:a mp2 -b:a 96k -ar 44100 \\
  ${esc(jsmpegServer)}/${esc(streamKey)}/640/480/</pre>

                <h5><i class="fa-solid fa-display"></i> Screen Capture (Linux X11)</h5>
                <pre class="bc-ws-cli-code">ffmpeg -f x11grab -s 1280x720 -r 24 -i :0.0 \\
  -f pulse -i default \\
  -f mpegts -codec:v mpeg1video -s 640x480 -b:v 400k \\
  -codec:a mp2 -b:a 96k -ar 44100 \\
  ${esc(jsmpegServer)}/${esc(streamKey)}/640/480/</pre>

                <h5><i class="fa-solid fa-film"></i> MP4 / File Loop</h5>
                <pre class="bc-ws-cli-code">ffmpeg -re -stream_loop -1 -i video.mp4 \\
  -f mpegts -codec:v mpeg1video -s 640x480 -b:v 400k \\
  -codec:a mp2 -b:a 96k -ar 44100 \\
  ${esc(jsmpegServer)}/${esc(streamKey)}/640/480/</pre>

                <h5><i class="fa-solid fa-microchip"></i> Raspberry Pi Camera</h5>
                <pre class="bc-ws-cli-code"># Pi Camera v2 / libcamera to JSMPEG
rpicam-vid -t 0 --width 640 --height 480 --framerate 24 \\
  --codec yuv420 -o - | \\
  ffmpeg -f rawvideo -pix_fmt yuv420p -s 640x480 -r 24 -i - \\
  -f mpegts -codec:v mpeg1video -b:v 350k \\
  ${esc(jsmpegServer)}/${esc(streamKey)}/640/480/</pre>

                <h5><i class="fa-solid fa-camera-cctv"></i> RTSP / IP Camera</h5>
                <pre class="bc-ws-cli-code">ffmpeg -rtsp_transport tcp -i rtsp://user:pass@192.168.1.100:554/stream \\
  -f mpegts -codec:v mpeg1video -s 640x480 -b:v 400k \\
  -codec:a mp2 -b:a 96k -ar 44100 \\
  ${esc(jsmpegServer)}/${esc(streamKey)}/640/480/</pre>

                <details class="bc-ws-cli-note">
                    <summary>About JSMPEG</summary>
                    <p>JSMPEG uses MPEG1 video decoded in JavaScript — no native video element needed.
                    Quality is lower than H.264 but latency can be under 200ms.
                    Ideal for IoT, robots, and embedded hardware. Audio uses MP2 codec at 44100 Hz sample rate.</p>
                </details>
            </div>

            <!-- ═══ RTMP Tab ═══ -->
            <div class="bc-ws-cli-panel" data-clipanel="rtmp">
                <p class="bc-ws-cli-desc"><strong>Best compatibility</strong> &mdash; RTMP works with nearly all streaming tools (OBS, Streamlabs, FFmpeg, GStreamer). Supports H.264 video + AAC audio at high quality. Slightly higher latency than JSMPEG or WHIP.</p>

                <div class="bc-ws-method-info-row" style="margin-bottom:8px">
                    <span class="bc-ws-method-info-label">RTMP Server</span>
                    <div class="bc-ws-method-info-val">
                        <code>rtmp://openvibe.live/live</code>
                        <button class="btn btn-xs btn-ghost" onclick="_wsCopyText('rtmp://openvibe.live/live')" title="Copy"><i class="fa-solid fa-copy"></i></button>
                    </div>
                </div>

                <h5><i class="fa-solid fa-video"></i> Camera + Audio</h5>
                <pre class="bc-ws-cli-code">ffmpeg -f v4l2 -i /dev/video0 -f alsa -i default \\
  -c:v libx264 -preset veryfast -b:v 2500k \\
  -c:a aac -b:a 128k \\
  -f flv ${esc(rtmpServer)}/${esc(streamKey)}</pre>

                <h5><i class="fa-solid fa-display"></i> Screen Capture (Linux X11)</h5>
                <pre class="bc-ws-cli-code">ffmpeg -f x11grab -s 1920x1080 -r 30 -i :0.0 \\
  -f pulse -i default \\
  -c:v libx264 -preset veryfast -b:v 3000k \\
  -c:a aac -b:a 128k \\
  -f flv ${esc(rtmpServer)}/${esc(streamKey)}</pre>

                <h5><i class="fa-solid fa-display"></i> Screen Capture (macOS)</h5>
                <pre class="bc-ws-cli-code">ffmpeg -f avfoundation -framerate 30 -i "1:0" \\
  -c:v libx264 -preset veryfast -b:v 3000k \\
  -c:a aac -b:a 128k \\
  -f flv ${esc(rtmpServer)}/${esc(streamKey)}</pre>

                <h5><i class="fa-solid fa-film"></i> MP4 / File Loop</h5>
                <pre class="bc-ws-cli-code">ffmpeg -re -stream_loop -1 -i video.mp4 \\
  -c:v libx264 -preset veryfast -b:v 2500k \\
  -c:a aac -b:a 128k \\
  -f flv ${esc(rtmpServer)}/${esc(streamKey)}</pre>

                <h5><i class="fa-solid fa-camera-cctv"></i> RTSP / IP Camera</h5>
                <pre class="bc-ws-cli-code">ffmpeg -rtsp_transport tcp -i rtsp://user:pass@192.168.1.100:554/stream \\
  -c:v libx264 -preset veryfast -b:v 2000k \\
  -c:a aac -b:a 96k \\
  -f flv ${esc(rtmpServer)}/${esc(streamKey)}</pre>

                <h5><i class="fa-solid fa-microchip"></i> Raspberry Pi Camera</h5>
                <pre class="bc-ws-cli-code"># Pi Camera to RTMP
rpicam-vid -t 0 --width 1280 --height 720 --framerate 30 \\
  --codec h264 --bitrate 2000000 -o - | \\
  ffmpeg -f h264 -i - -c:v copy -an \\
  -f flv ${esc(rtmpServer)}/${esc(streamKey)}</pre>

                <h5><i class="fa-solid fa-robot"></i> GStreamer</h5>
                <pre class="bc-ws-cli-code">gst-launch-1.0 v4l2src ! videoconvert ! \\
  x264enc tune=zerolatency bitrate=2500 ! flvmux ! \\
  rtmpsink location="${esc(rtmpServer)}/${esc(streamKey)}"</pre>
            </div>

            <!-- ═══ WebRTC (WHIP) Tab ═══ -->
            <div class="bc-ws-cli-panel" data-clipanel="whip">
                <p class="bc-ws-cli-desc"><strong>Low latency + high quality</strong> &mdash; WHIP (WebRTC HTTP Ingest Protocol) takes H.264 (Constrained Baseline, no B-frames) or VP8 video with Opus audio, at sub-second latency. Requires FFmpeg 8.0+ (it added the WHIP muxer: <code>ffmpeg -muxers | grep whip</code>) or GStreamer with WHIP support.</p>

                <div class="bc-ws-method-info-row" style="margin-bottom:4px">
                    <span class="bc-ws-method-info-label">WHIP URL</span>
                    <div class="bc-ws-method-info-val">
                        <code style="word-break:break-all">${esc(whipUrl)}</code>
                        <button class="btn btn-xs btn-ghost" onclick="_wsCopyText('${esc(whipUrl)}')" title="Copy"><i class="fa-solid fa-copy"></i></button>
                    </div>
                </div>
                <div class="bc-ws-method-info-row" style="margin-bottom:8px">
                    <span class="bc-ws-method-info-label">Bearer Token</span>
                    <span class="bc-ws-method-info-note">Use the stream key above</span>
                </div>

                <h5><i class="fa-solid fa-video"></i> Camera + Audio (FFmpeg 8+)</h5>
                <pre class="bc-ws-cli-code">ffmpeg -f v4l2 -i /dev/video0 -f alsa -i default \\
  -c:v libx264 -profile:v baseline -pix_fmt yuv420p -bf 0 -g 60 -preset veryfast -tune zerolatency -b:v 2500k \\
  -c:a libopus -b:a 128k -ar 48000 \\
  -f whip "${esc(whipUrl)}"</pre>

                <h5><i class="fa-solid fa-display"></i> Screen Capture (FFmpeg 8+)</h5>
                <pre class="bc-ws-cli-code">ffmpeg -f x11grab -s 1920x1080 -r 30 -i :0.0 \\
  -f pulse -i default \\
  -c:v libx264 -profile:v baseline -pix_fmt yuv420p -bf 0 -g 60 -preset veryfast -tune zerolatency -b:v 3000k \\
  -c:a libopus -b:a 128k -ar 48000 \\
  -f whip "${esc(whipUrl)}"</pre>

                <h5><i class="fa-solid fa-film"></i> MP4 / File Loop (FFmpeg 8+)</h5>
                <pre class="bc-ws-cli-code">ffmpeg -re -stream_loop -1 -i video.mp4 \\
  -c:v libx264 -profile:v baseline -pix_fmt yuv420p -bf 0 -g 60 -preset veryfast -tune zerolatency -b:v 2500k \\
  -c:a libopus -b:a 128k -ar 48000 \\
  -f whip "${esc(whipUrl)}"</pre>

                <h5><i class="fa-solid fa-robot"></i> GStreamer WHIP</h5>
                <pre class="bc-ws-cli-code">gst-launch-1.0 v4l2src ! videoconvert ! \\
  x264enc tune=zerolatency bitrate=2500 ! video/x-h264,profile=baseline ! \\
  whipsink whip-endpoint="${esc(whipUrl)}"</pre>

                <details class="bc-ws-cli-note">
                    <summary>About WHIP via CLI</summary>
                    <p>WHIP support in FFmpeg requires version 7.0+ (released April 2024). Run <code>ffmpeg -version</code> to check.
                    On older systems, use the RTMP tab instead. GStreamer WHIP requires the <code>gst-plugins-rs</code> Rust plugins.
                    The Bearer token goes in the <code>Authorization</code> header automatically when using <code>-f whip</code>.</p>
                </details>
            </div>

            <!-- ═══ Common Reference ═══ -->
            <details class="bc-ws-cli-examples" style="margin-top:12px">
                <summary><i class="fa-solid fa-circle-question"></i> Input Device Reference</summary>
                <div class="bc-ws-cli-examples-inner">
                    <h5>Finding Devices</h5>
                    <pre class="bc-ws-cli-code"># Linux cameras
v4l2-ctl --list-devices

# Linux audio
arecord -l           # ALSA devices
pactl list sources   # PulseAudio sources

# macOS devices
ffmpeg -f avfoundation -list_devices true -i ""

# Windows devices
ffmpeg -f dshow -list_devices true -i dummy</pre>

                    <h5>Common Input Formats</h5>
                    <table class="bc-ws-cli-ref-table">
                        <tr><th>Platform</th><th>Video</th><th>Audio</th></tr>
                        <tr><td>Linux</td><td><code>-f v4l2 -i /dev/video0</code></td><td><code>-f alsa -i default</code> or <code>-f pulse -i default</code></td></tr>
                        <tr><td>macOS</td><td><code>-f avfoundation -i "0"</code></td><td><code>-f avfoundation -i ":0"</code></td></tr>
                        <tr><td>Windows</td><td><code>-f dshow -i video="cam"</code></td><td><code>-f dshow -i audio="mic"</code></td></tr>
                        <tr><td>Pi Camera</td><td><code>rpicam-vid -o -</code></td><td><code>-f alsa -i hw:0</code></td></tr>
                        <tr><td>RTSP</td><td colspan="2"><code>-rtsp_transport tcp -i rtsp://user:pass@ip:554/stream</code></td></tr>
                    </table>
                </div>
            </details>
        </div>`;
    }

    return '';
}

/* ── Device picker init (Class B) ────────────────────────────── */

async function _wsInitDevicePicker(method, browserMode) {
    const wrap = document.getElementById('bc-ws-device-wrap');
    if (wrap) wrap.style.display = method !== 'browser' ? 'none' : '';
    if (method !== 'browser') return;

    // In screen mode, hide the main permission/device section — handled inline
    if (browserMode === 'screen') {
        const permReq = document.getElementById('bc-perm-request');
        const devSelects = document.getElementById('bc-device-selects');
        if (permReq) permReq.style.display = 'none';
        if (devSelects) devSelects.style.display = 'none';
        // Check if mic/cam permissions already granted and show inline devices
        await _wsCheckScreenInlinePermissions();
        return;
    }

    // Hide camera selector in mic-only mode
    const camGroup = document.getElementById('bc-ws-camera-group');
    if (camGroup) camGroup.style.display = (browserMode === 'mic_only') ? 'none' : '';

    // Hide audio selector in camera-only mode
    const audioGroup = document.getElementById('bc-ws-audio-group');
    if (audioGroup) audioGroup.style.display = (browserMode === 'camera_only') ? 'none' : '';

    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const hasLabels = devices.some(d => d.label);
        const permReq = document.getElementById('bc-perm-request');
        const devSelects = document.getElementById('bc-device-selects');
        if (hasLabels && window._glCameraAllowed) {
            if (permReq) permReq.style.display = 'none';
            if (devSelects) devSelects.style.display = '';
            if (typeof populateCreateFormDevices === 'function') await populateCreateFormDevices();
            // Restore persisted device selections for this slot (localStorage first, then server profile)
            _wsRestoreSlotDevices();
            _wsRestoreDevicesFromProfile();
            const shared = window._glCamSettings;
            const cam = document.getElementById('bc-create-camera');
            const mic = document.getElementById('bc-create-audio');
            if (shared && cam) {
                const preferred = [...cam.options].find((o) => o.value === shared.lens) || [...cam.options].find((o) => o.dataset.facing === shared.facing);
                if (preferred) cam.value = preferred.value;
            }
            if (shared?.mic && mic && [...mic.options].some((o) => o.value === shared.mic)) mic.value = shared.mic;
            if (typeof _bcRenderCameraChooser === 'function') _bcRenderCameraChooser();
        } else {
            if (permReq) permReq.style.display = '';
            if (devSelects) devSelects.style.display = 'none';
        }
    } catch (err) {
        console.warn('[Workspace] Device enumeration failed:', err.message);
    }
}

/** Persist current device selections for the active slot */
function _wsPersistSlotDevices() {
    const slotId = _wsState.selectedId;
    if (!slotId) return;
    const camSel = document.getElementById('bc-create-camera');
    const audSel = document.getElementById('bc-create-audio');
    const data = {};
    if (camSel?.value && camSel.value !== 'default') data.camera = camSel.value;
    if (audSel?.value && audSel.value !== 'default') data.audio = audSel.value;
    if (Object.keys(data).length) {
        try { localStorage.setItem(`openvibe-slot-devices-${slotId}`, JSON.stringify(data)); } catch {}
    }
}

/** Restore persisted device selections for the active slot */
function _wsRestoreSlotDevices() {
    const slotId = _wsState.selectedId;
    if (!slotId) return;
    try {
        const raw = localStorage.getItem(`openvibe-slot-devices-${slotId}`);
        if (!raw) return;
        const data = JSON.parse(raw);
        const camSel = document.getElementById('bc-create-camera');
        const audSel = document.getElementById('bc-create-audio');
        if (data.camera && camSel) {
            const opt = Array.from(camSel.options).find(o => o.value === data.camera);
            if (opt) camSel.value = data.camera;
        }
        if (data.audio && audSel) {
            const opt = Array.from(audSel.options).find(o => o.value === data.audio);
            if (opt) audSel.value = data.audio;
        }
    } catch {}
}

/** Restore device selections from server-side profile (fallback when localStorage has nothing) */
function _wsRestoreDevicesFromProfile() {
    const p = _wsState.profile;
    if (!p) return;
    const camSel = document.getElementById('bc-create-camera');
    const audSel = document.getElementById('bc-create-audio');
    // Only apply if the selects are still on 'default' (localStorage didn't override)
    if (p.lastCameraDeviceId && camSel && camSel.value === 'default') {
        const opt = Array.from(camSel.options).find(o => o.value === p.lastCameraDeviceId);
        if (opt) camSel.value = p.lastCameraDeviceId;
    }
    if (p.lastAudioDeviceId && audSel && audSel.value === 'default') {
        const opt = Array.from(audSel.options).find(o => o.value === p.lastAudioDeviceId);
        if (opt) audSel.value = p.lastAudioDeviceId;
    }
}

/** Save device selections to server-side profile after going live */
async function _wsSaveDevicesToProfile() {
    const slotId = _wsState.selectedId;
    if (!slotId) return;
    const camSel = document.getElementById('bc-create-camera');
    const audSel = document.getElementById('bc-create-audio');
    const camDevice = camSel?.value || null;
    const audDevice = audSel?.value || null;
    if (!camDevice && !audDevice) return;

    try {
        const profileUpdate = { ..._wsState.profile };
        if (camDevice && camDevice !== 'default') profileUpdate.lastCameraDeviceId = camDevice;
        if (audDevice && audDevice !== 'default') profileUpdate.lastAudioDeviceId = audDevice;
        // Find labels for the selected devices
        if (camSel && camSel.selectedOptions?.[0]?.text) profileUpdate.lastCameraLabel = camSel.selectedOptions[0].text;
        if (audSel && audSel.selectedOptions?.[0]?.text) profileUpdate.lastAudioLabel = audSel.selectedOptions[0].text;
        await api('/streams/broadcast-settings', {
            method: 'PUT',
            body: { managed_stream_id: slotId, settings: profileUpdate },
        });
        _wsState.profile = profileUpdate;
    } catch (err) {
        console.warn('[Workspace] Failed to save device selections to profile:', err.message);
    }
}

/** Sync hidden screen-share checkbox defaults from profile blob */
function _wsSyncScreenShareHiddenDefaults(browserMode) {
    const micEl = document.getElementById('bc-screen-mic-enabled');
    const camEl = document.getElementById('bc-screen-cam-enabled');
    const syaEl = document.getElementById('bc-screenSystemAudio-create');
    if (micEl) micEl.checked = document.getElementById('bc-ws-screen-mic')?.checked ?? true;
    if (camEl) camEl.checked = document.getElementById('bc-ws-screen-cam')?.checked ?? false;
    if (syaEl) syaEl.value = document.getElementById('bc-ws-screen-sysaudio')?.checked ? 'include' : 'exclude';

    // Sync inline screen-mode device selects to hidden form selects
    const screenMicSel = document.getElementById('bc-ws-screen-mic-select');
    const screenCamSel = document.getElementById('bc-ws-screen-cam-select');
    const hiddenAudio = document.getElementById('bc-screen-audio');
    const hiddenCamera = document.getElementById('bc-screen-camera');
    if (screenMicSel && hiddenAudio && screenMicSel.value !== 'default') {
        hiddenAudio.value = screenMicSel.value;
    }
    if (screenCamSel && hiddenCamera && screenCamSel.value !== 'default') {
        hiddenCamera.value = screenCamSel.value;
    }

    // Sync PiP position/size to broadcastState for use in _startPipComposite
    const pipPos = document.getElementById('bc-ws-screen-pip-pos')?.value || 'bottom-right';
    const pipSize = document.getElementById('bc-ws-screen-pip-size')?.value || 'small';
    const camMode = document.getElementById('bc-ws-screen-cam-mode')?.value || 'stream';
    if (typeof broadcastState !== 'undefined') {
        broadcastState.settings.screenPipPos = pipPos;
        broadcastState.settings.screenPipSize = pipSize;
        broadcastState.settings.screenCamMode = camMode;   // broadcast-cam-pip.js: its own stream, or drawn in
    }
}

/* ── Stream key tools ────────────────────────────────────────── */

function _wsToggleKeyVisibility() {
    const input = document.getElementById('bc-ws-stream-key');
    const eye = document.getElementById('bc-ws-key-eye');
    if (!input) return;
    input.type = input.type === 'password' ? 'text' : 'password';
    if (eye) {
        eye.classList.toggle('fa-eye', input.type === 'password');
        eye.classList.toggle('fa-eye-slash', input.type === 'text');
    }
}

function _wsCopyStreamKey() {
    const key = _wsState.streamKey;
    if (!key) { toast('No stream key available', 'error'); return; }
    _wsCopyText(key, 'Stream key copied');
}

function _wsCopyText(text, message) {
    copyWords(text).then((ok) => {
        if (!ok) throw new Error('copy');
        toast(message || 'Copied!', 'success');
    }).catch(() => {
        prompt('Copy the value manually:', text);
    });
}

/** Switch CLI protocol tab */
function _wsCliTab(proto) {
    const tabs = document.querySelectorAll('.bc-ws-cli-tab');
    const panels = document.querySelectorAll('.bc-ws-cli-panel');
    tabs.forEach(t => t.classList.toggle('active', t.textContent.toLowerCase().includes(proto) || t.getAttribute('onclick')?.includes(proto)));
    panels.forEach(p => p.classList.toggle('active', p.dataset.clipanel === proto));
}

async function _wsRegenerateKey(managedStreamId) {
    const confirmed = await _wsConfirmAction('This will immediately invalidate the current key. Any active connections using the old key will be disconnected.', { title: 'Regenerate Stream Key?', okLabel: 'Regenerate', okClass: 'btn-danger' });
    if (!confirmed) return;
    try {
        const data = await api(`/streams/managed/${managedStreamId}/regenerate-key`, { method: 'POST' });
        _wsState.streamKey = data.stream_key;
        // OpenRestream's rotation answers with its ingest servers too.
        if (data.stream_key_managed_by === 'openre') {
            _wsState.rtmpUrl = data.rtmp_url || _wsState.rtmpUrl;
            _wsState.openreWhipUrl = data.whip_url || _wsState.openreWhipUrl;
            _wsState.openreJsmpegUrl = data.jsmpeg_url || _wsState.openreJsmpegUrl;
        }
        const input = document.getElementById('bc-ws-stream-key');
        if (input) input.value = data.stream_key;
        const methodEl = document.getElementById('bc-ws-method-endpoint');
        if (methodEl && _wsState.selectedMs) {
            methodEl.innerHTML = _wsRenderMethodEndpoint(_wsState.selectedMs.streaming_method || _wsState.selectedMs.protocol || 'browser', data.stream_key, _wsState.selectedMs.id);
        }
        toast('Stream key regenerated', 'success');
    } catch (err) {
        toast(err?.message || 'Failed to regenerate key', 'error');
    }
}

/* ── Dirty state / Manual Save ───────────────────────────────── */

let _wsAutoSaveTimer = null;
function _wsMarkDirty() {
    _wsState.dirty = true;
    _wsState.rev = (_wsState.rev || 0) + 1;
    _wsSyncQualitySummary();
    _glSyncSummaries();
    clearTimeout(_wsAutoSaveTimer);
    _wsAutoSaveTimer = setTimeout(() => { _wsSaveAll(); }, 900);
}

/** Save now what is waiting (before switching slots or going live). */
async function _wsFlushSave() {
    clearTimeout(_wsAutoSaveTimer);
    if (_wsState.savePromise) await _wsState.savePromise;
    if (_wsState.dirty) await _wsSaveAll();
}

function _wsUpdateSaveButton() {
    return; // saving is automatic now (_wsMarkDirty); kept for older callers
    // eslint-disable-next-line no-unreachable
    const bar = document.getElementById('bc-ws-save-bar');
    const btn = document.getElementById('bc-ws-save-btn');
    const status = document.getElementById('bc-ws-save-status');
    if (!bar) return;
    if (_wsState.dirty) {
        bar.style.display = '';
        bar.classList.remove('hidden');
        if (btn) btn.disabled = false;
        if (status) {
            status.textContent = 'Unsaved changes';
            status.className = 'bc-ws-save-status bc-ws-dirty';
        }
    } else {
        bar.classList.add('hidden');
        // Remove after animation
        setTimeout(() => {
            if (!_wsState.dirty && bar) bar.style.display = 'none';
        }, 200);
        if (btn) btn.disabled = true;
        if (status) {
            status.textContent = '';
            status.className = 'bc-ws-save-status';
        }
    }
}

function _wsShowSaveStatus(msg, cls) {
    const el = document.getElementById('bc-ws-save-status');
    if (!el) return;
    el.className = 'bc-ws-save-status' + (cls ? ' ' + cls : '');
    if (cls === 'bc-ws-save-error') {
        el.replaceChildren(document.createTextNode(msg + ' '));
        const again = document.createElement('button');
        again.type = 'button'; again.className = 'gl-retry'; again.textContent = 'Try again';
        again.onclick = () => { _wsState.dirty = true; _wsSaveAll(); };
        el.append(again);
    } else {
        el.textContent = msg;
    }
}

/** Save all changes (structured fields + profile blob) */
async function _wsSaveAll() {
    if (!_wsState.selectedId || !_wsState.dirty) return;
    if (_wsState.saving) { _wsState.saveAgain = true; return; }
    _wsState.saving = true;
    const rev = _wsState.rev || 0;
    let settle;
    _wsState.savePromise = new Promise((resolve) => { settle = resolve; });
    _wsShowSaveStatus('Saving\u2026', 'bc-ws-saving');

    try {
        // Read current values from DOM
        const ms = _wsState.selectedMs;
        const streamFields = {
            title: document.getElementById('bc-title')?.value.trim() || ms.title,
            description: document.getElementById('bc-description')?.value.trim() || '',
            is_nsfw: document.getElementById('bc-nsfw')?.checked ? 1 : 0,
            protocol: ms.protocol,
            streaming_method: ms.streaming_method || 'browser',
            browser_mode: ms.browser_mode || _wsState.profile.browserMode || 'camera',
            slug: document.getElementById('bc-slug')?.value.trim().toLowerCase() || null,
            // Slot-level settings
            default_vod_visibility: ms.default_vod_visibility || 'account',
            default_clip_visibility: ms.default_clip_visibility || 'account',
            slot_vod_recording_enabled: ms.slot_vod_recording_enabled !== undefined ? ms.slot_vod_recording_enabled : 1,
            slot_clip_recording_enabled: ms.slot_clip_recording_enabled !== undefined ? ms.slot_clip_recording_enabled : 1,
            slot_clip_notify_enabled: ms.slot_clip_notify_enabled !== undefined ? ms.slot_clip_notify_enabled : 1,
            unlisted: !!ms.unlisted,
            where_from: !!ms.where_from,
            ...(_wsState.chatMomentsOffered ? { chat_moments: !!ms.chat_moments } : {}),
            ...(_wsState.pollsOffered ? { everybody_plays: !!ms.everybody_plays } : {}),
            slot_powerchat_relay: ms.slot_powerchat_relay !== undefined ? ms.slot_powerchat_relay : 1,
            weather_zip: ms.weather_zip || null,
            weather_detail: ms.weather_detail || 'basic',
            weather_show_location: ms.weather_show_location || 0,
            // The creator's labels (L1): confirmed ones leave the AI's suggestions on the server too.
            labels: _glLabelsOf(ms).labels,
        };

        const profileBlob = {
            resolution: document.getElementById('bc-ws-resolution')?.value || '720',
            fps: document.getElementById('bc-ws-fps')?.value || '30',
            bitrate: parseInt(document.getElementById('bc-ws-bitrate')?.value) || 2500,
            browserMode: ms.browser_mode || _wsState.profile.browserMode || 'camera',
            micOnlyImage: _wsState.profile.micOnlyImage || null,
            // Screen share settings
            screenMic: document.getElementById('bc-ws-screen-mic')?.checked ?? true,
            screenCam: document.getElementById('bc-ws-screen-cam')?.checked ?? false,
            screenSysAudio: document.getElementById('bc-ws-screen-sysaudio')?.checked ?? true,
            screenPipPos: document.getElementById('bc-ws-screen-pip-pos')?.value || 'bottom-right',
            screenPipSize: document.getElementById('bc-ws-screen-pip-size')?.value || 'small',
            screenCamMode: document.getElementById('bc-ws-screen-cam-mode')?.value || 'stream',
            screenResolution: document.getElementById('bc-ws-screen-resolution')?.value || '1080',
            screenFps: document.getElementById('bc-ws-screen-fps')?.value || '30',
            screenBitrate: parseInt(document.getElementById('bc-ws-screen-bitrate')?.value) || 3000,
        };

        // Save structured fields
        const updated = await api(`/streams/managed/${_wsState.selectedId}`, {
            method: 'PUT',
            body: streamFields,
        });

        // Save profile blob
        await api('/streams/broadcast-settings', {
            method: 'PUT',
            body: { managed_stream_id: _wsState.selectedId, settings: profileBlob },
        });

        // Update local state
        if (updated.managed_stream) {
            // The name the server gave an unlisted slot goes in the name box, so the next save sends it back.
            const slugBox = document.getElementById('bc-slug');
            if (slugBox && !slugBox.value.trim() && updated.managed_stream.slug) slugBox.value = updated.managed_stream.slug;
            _wsState.selectedMs = { ..._wsState.selectedMs, ...updated.managed_stream };
            const idx = _wsState.managedStreams.findIndex(m => m.id === _wsState.selectedId);
            if (idx !== -1) _wsState.managedStreams[idx] = { ..._wsState.managedStreams[idx], ...updated.managed_stream };
        }
        _wsState.profile = profileBlob;
        // A change made while this was saving stays to save next.
        if ((_wsState.rev || 0) === rev) _wsState.dirty = false;

        _wsRenderSidebar();
        _glSyncSummaries();
        if (typeof _glOneTitleAfterSave === 'function') _glOneTitleAfterSave();
        _wsShowSaveStatus('Saved', 'bc-ws-saved');
        setTimeout(() => { if (!_wsState.dirty && !_wsState.saving) _wsShowSaveStatus(''); }, 2500);

        // Update sidebar method display
        const methodToProtocol = { browser: 'webrtc', whip: 'webrtc', cli: 'jsmpeg', rtmp: 'rtmp' };
        broadcastState.selectedMethod = methodToProtocol[streamFields.streaming_method] || streamFields.protocol;
    } catch (err) {
        _wsShowSaveStatus('Not saved: ' + (err?.message || 'the server did not answer') + '.', 'bc-ws-save-error');
    } finally {
        _wsState.saving = false;
        _wsState.savePromise = null;
        settle();
        if (_wsState.dirty && (_wsState.saveAgain || (_wsState.rev || 0) !== rev)) {
            _wsState.saveAgain = false;
            clearTimeout(_wsAutoSaveTimer);
            _wsAutoSaveTimer = setTimeout(() => { _wsSaveAll(); }, 900);
        }
    }
}

/* ── Method/mode selection ───────────────────────────────────── */

function _wsSelectMethod(method) {
    if (!_wsState.selectedMs) return;

    // Map user-facing method to protocol
    const methodToProtocol = { browser: 'webrtc', whip: 'webrtc', cli: 'jsmpeg', rtmp: 'rtmp' };
    const protocol = methodToProtocol[method] || 'webrtc';

    _wsState.selectedMs.streaming_method = method;
    _wsState.selectedMs.protocol = protocol;
    _wsMarkDirty();

    // Re-render the panel to update go-live/auto-detect section and endpoint
    _wsRenderPanel();
}

function _wsSelectBrowserMode(mode) {
    _wsState.profile.browserMode = mode;
    if (_wsState.selectedMs) _wsState.selectedMs.browser_mode = mode;
    _wsMarkDirty();

    document.querySelectorAll('[data-wsbrowsermode]').forEach(el => {
        el.classList.toggle('selected', el.dataset.wsbrowsermode === mode);
        el.setAttribute('aria-checked', String(el.dataset.wsbrowsermode === mode));
    });
    const modeHint = document.getElementById('bc-ws-mode-hint');
    if (modeHint) modeHint.textContent = _wsPickHint('mode', mode);

    // Show/hide sub-mode options
    const micOpts = document.getElementById('bc-ws-mic-only-opts');
    const screenOpts = document.getElementById('bc-ws-screen-opts');
    if (micOpts) micOpts.style.display = mode === 'mic_only' ? '' : 'none';
    if (screenOpts) screenOpts.style.display = mode === 'screen' ? '' : 'none';

    // Hide camera selector for mic-only; hide audio selector for camera-only
    const camGroup = document.getElementById('bc-ws-camera-group');
    if (camGroup) camGroup.style.display = (mode === 'mic_only' || mode === 'screen') ? 'none' : '';
    const audioGroup = document.getElementById('bc-ws-audio-group');
    if (audioGroup) audioGroup.style.display = mode === 'camera_only' ? 'none' : '';

    const permReq = document.getElementById('bc-perm-request');
    const devSelects = document.getElementById('bc-device-selects');

    if (mode === 'screen') {
        // In screen mode, hide the main permission/device section — handled inline
        if (permReq) permReq.style.display = 'none';
        if (devSelects) devSelects.style.display = 'none';
        _wsCheckScreenInlinePermissions();
    } else {
        _wsInitDevicePicker('browser', mode).catch(() => {});
        // Update permission button text/icon per mode
        const permHintText = document.getElementById('bc-perm-hint-text');
        const permBtnText = document.getElementById('bc-perm-btn-text');
        const permBtn = document.getElementById('bc-perm-btn');
        if (permHintText) {
            permHintText.textContent = _wsPermHint(mode);
        }
        if (permBtnText) {
            const labels = { mic_only: 'Turn on microphone', camera_only: 'Turn on camera',
                camera: 'Turn on camera' };
            permBtnText.textContent = labels[mode] || labels.camera;
        }
        if (permBtn) {
            const icon = permBtn.querySelector('i');
            if (icon) {
                icon.className = 'fa-solid ' + (mode === 'mic_only' ? 'fa-microphone' : 'fa-video');
            }
        }
    }

    _wsSyncScreenShareHiddenDefaults(mode);
}

/** Handle slot-level settings changes — sync to managed stream state */
function _wsSlotSettingChanged() {
    if (!_wsState.selectedMs) return;
    const ms = _wsState.selectedMs;
    // '' is "Account default": the slot keeps none of its own (null).
    // A slot OpenRestream ingests shows OpenRestream's own recording settings instead of these four (they are not on
    // the page): what is not on the page is not read, so a save never turns Live's switches off behind the streamer's back.
    { const el = document.getElementById('bc-ws-vod-visibility'); if (el) ms.default_vod_visibility = el.value || null; }
    { const el = document.getElementById('bc-ws-clip-visibility'); if (el) ms.default_clip_visibility = el.value || null; }
    { const el = document.getElementById('bc-ws-vod-recording'); if (el) ms.slot_vod_recording_enabled = el.checked ? 1 : 0; }
    { const el = document.getElementById('bc-ws-clip-recording'); if (el) ms.slot_clip_recording_enabled = el.checked ? 1 : 0; }
    ms.slot_clip_notify_enabled = document.getElementById('bc-ws-clip-notify')?.checked ? 1 : 0;
    { const el = document.getElementById('bc-ws-unlisted'); if (el) ms.unlisted = el.checked; }
    { const el = document.getElementById('bc-ws-chat-moments'); if (el) ms.chat_moments = el.checked; }
    { const el = document.getElementById('bc-ws-everybody-plays'); if (el) ms.everybody_plays = el.checked; }
    { const el = document.getElementById('bc-ws-where-from'); if (el) { ms.where_from = el.checked; const sum = document.getElementById('gl-where-from-sum'); if (sum) sum.textContent = el.checked ? 'On' : 'Off'; } }
    { const pc = document.getElementById('bc-ws-powerchat-relay'); if (pc) ms.slot_powerchat_relay = pc.checked ? 1 : 0; }
    ms.weather_zip = document.getElementById('bc-ws-weather-zip')?.value.trim() || null;
    ms.weather_detail = document.getElementById('bc-ws-weather-detail')?.value || 'basic';
    ms.weather_show_location = document.getElementById('bc-ws-weather-location')?.checked ? 1 : 0;
    { const rec = document.getElementById('gl-ai-intro-rec'); if (rec) rec.checked = ms.slot_vod_recording_enabled !== 0; }
    _wsMarkDirty();
}

/** Handle mic-only placeholder image selection */
function _wsMicImageChanged(input) {
    if (!input.files || !input.files[0]) return;
    const file = input.files[0];
    if (file.size > 2 * 1024 * 1024) {
        toast('Image too large (max 2MB)', 'error');
        return;
    }
    const reader = new FileReader();
    reader.onload = function (e) {
        _wsState.profile.micOnlyImage = e.target.result;
        const preview = document.getElementById('bc-ws-mic-image-preview');
        if (preview) {
            const img = document.createElement('img');
            img.src = e.target.result;
            img.alt = '';
            preview.replaceChildren(img);
            const btn = preview.parentElement && preview.parentElement.querySelector('.bc-file-pick-btn');
            if (btn) btn.textContent = 'Change';
        }
        _wsMarkDirty();
    };
    reader.readAsDataURL(file);
}

/** Toggle PiP options visibility when camera overlay checkbox changes */
function _wsScreenCamToggle(checked) {
    const opts = document.getElementById('bc-ws-screen-pip-opts');
    if (opts) opts.style.display = checked ? '' : 'none';
    _wsMarkDirty();
    if (checked) _wsRequestCamPermission();
    else _wsUpdateCaptureSummary();
}

function _wsScreenMicToggle(checked) {
    _wsMarkDirty();
    if (checked) {
        _wsRequestMicPermission();
    } else {
        // Release the preview device as soon as the mic is switched off — holding an
        // open input just to draw a meter would keep the OS "in use" indicator lit.
        window.bcMediaSetup?.stopMeter('bc-ws-mic-meter');
        _wsShowEl('bc-ws-mic-meter-wrap', false);
        _wsUpdateCaptureSummary();
    }
}

/** Check if mic/cam permissions are already granted and show inline device selects */
async function _wsCheckScreenInlinePermissions() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const mics = devices.filter(d => d.kind === 'audioinput' && d.label);
        const cams = devices.filter(d => d.kind === 'videoinput' && d.label);

        if (mics.length > 0) {
            _wsPopulateInlineDevices('bc-ws-screen-mic-select', mics);
            _wsShowEl('bc-ws-screen-mic-device', true);
            _wsShowEl('bc-ws-screen-mic-perm', false);
            // Grant already held (labels are populated), so preview straight away.
            if (window._glCameraAllowed && document.getElementById('bc-ws-screen-mic')?.checked) _wsStartMicMeter();
        } else if (document.getElementById('bc-ws-screen-mic')?.checked) {
            _wsShowEl('bc-ws-screen-mic-perm', true);
        }

        if (cams.length > 0 && document.getElementById('bc-ws-screen-cam')?.checked) {
            _wsPopulateInlineDevices('bc-ws-screen-cam-select', cams);
            _wsShowEl('bc-ws-screen-cam-device', true);
            _wsShowEl('bc-ws-screen-cam-perm', false);
        } else if (document.getElementById('bc-ws-screen-cam')?.checked) {
            _wsShowEl('bc-ws-screen-cam-perm', true);
        }
    } catch (err) {
        console.warn('[Workspace] Inline permission check failed:', err.message);
    }
    _wsUpdateCaptureSummary();
}

async function _wsRequestMicPermission() {
    // Explain first, then prompt, then REBUILD the list from a fresh enumerate —
    // labels and deviceIds are both empty until the grant exists, so a list built
    // beforehand can only show "Default" and can only ever select the OS default.
    // (There is no hidden bc-screen-audio mirror any more: createNewStream() reads
    // bc-ws-screen-mic-select directly.)
    const r = await window.bcMediaSetup.request('mic');
    if (!r.granted) {
        if (r.error && r.error !== 'cancelled') console.warn('[Workspace] Mic permission:', r.error);
        _wsShowEl('bc-ws-screen-mic-perm', true);
        _wsShowEl('bc-ws-screen-mic-device', false);
        _wsUpdateCaptureSummary();
        return;
    }
    _wsPopulateInlineDevices('bc-ws-screen-mic-select', r.devices);
    _wsShowEl('bc-ws-screen-mic-device', true);
    _wsShowEl('bc-ws-screen-mic-perm', false);
    _wsStartMicMeter();
    _wsUpdateCaptureSummary();
}

/** Preview the SELECTED mic so "can I be heard" is answerable before going live. */
function _wsStartMicMeter() {
    const sel = document.getElementById('bc-ws-screen-mic-select');
    const on = document.getElementById('bc-ws-screen-mic')?.checked;
    if (!on || !sel) { window.bcMediaSetup?.stopMeter('bc-ws-mic-meter'); return; }
    _wsShowEl('bc-ws-mic-meter-wrap', true);
    window.bcMediaSetup.startMeter('bc-ws-mic-meter', sel.value, 'bc-ws-mic-meter-status');
}

/** Called when the streamer picks a different microphone. */
function _wsOnMicDeviceChange() {
    _wsMarkDirty();
    _wsStartMicMeter();
    _wsUpdateCaptureSummary();
}

function _wsOnCamDeviceChange() {
    _wsMarkDirty();
    _wsUpdateCaptureSummary();
}

/** Keep the "what will be captured" panel honest as toggles change. */
function _wsUpdateCaptureSummary() {
    const el = document.getElementById('bc-ws-capture-summary');
    if (!el || !window.bcMediaSetup) return;
    const micOn = !!document.getElementById('bc-ws-screen-mic')?.checked;
    const camOn = !!document.getElementById('bc-ws-screen-cam')?.checked;
    const micSel = document.getElementById('bc-ws-screen-mic-select');
    const camSel = document.getElementById('bc-ws-screen-cam-select');
    const sysEl = document.getElementById('bc-ws-screen-sysaudio');   // checkbox, not a select
    const labelOf = (sel) => (sel && sel.selectedIndex >= 0 && sel.value !== 'default')
        ? sel.options[sel.selectedIndex].textContent : '';
    window.bcMediaSetup.renderSummary(el, {
        mic: micOn, micLabel: labelOf(micSel),
        camera: camOn, cameraLabel: labelOf(camSel),
        systemAudio: sysEl ? !!sysEl.checked : true,
    });
}

async function _wsRequestCamPermission() {
    // Same explain -> prompt -> re-enumerate flow as the microphone; see there.
    const r = await window.bcMediaSetup.request('camera');
    if (!r.granted) {
        if (r.error && r.error !== 'cancelled') console.warn('[Workspace] Camera permission:', r.error);
        _wsShowEl('bc-ws-screen-cam-perm', true);
        _wsShowEl('bc-ws-screen-cam-device', false);
        _wsUpdateCaptureSummary();
        return;
    }
    _wsPopulateInlineDevices('bc-ws-screen-cam-select', r.devices);
    _wsShowEl('bc-ws-screen-cam-device', true);
    _wsShowEl('bc-ws-screen-cam-perm', false);
    _wsUpdateCaptureSummary();
}


/* ── Picture-in-picture defaults ──────────────────────────────────────────────
   The API stores the starting geometry as FRACTIONS of the player box ({x,y,w}),
   so the overlay lands in the same relative place at any window size. Streamers
   should not have to think in fractions, so the UI offers a corner and a size and
   converts. 0.02 is the margin from each edge. */

const _PIP_MARGIN = 0.02;

function _wsPipCornerToXY(corner, w) {
    const h = w * 9 / 16;                       // the overlay is 16:9
    const right = 1 - w - _PIP_MARGIN;
    const bottom = 1 - h - _PIP_MARGIN;
    switch (corner) {
        case 'bl': return { x: _PIP_MARGIN, y: bottom };
        case 'tr': return { x: right, y: _PIP_MARGIN };
        case 'tl': return { x: _PIP_MARGIN, y: _PIP_MARGIN };
        default:   return { x: right, y: bottom };   // 'br'
    }
}

function _wsPipXYToCorner(x, y) {
    return (y < 0.5 ? 't' : 'b') + (x < 0.5 ? 'l' : 'r');
}

/* ── Picture-in-picture: the streams shown over this slot (stream_pips; PUT /streams/managed/:id/pips) ──
   Up to three, each one of your slots or anyone's, with where it starts (a corner and a size) and whether it starts
   with sound. The list saves on every change, apart from the slot's other settings. */
const _PIP_SIZES = [['0.18', 'Small'], ['0.25', 'Medium'], ['0.35', 'Large']];
const _PIP_CORNERS = [['br', 'Bottom right'], ['bl', 'Bottom left'], ['tr', 'Top right'], ['tl', 'Top left']];

function _wsEl(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v == null || v === false) continue;
        if (k === 'text') el.textContent = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids) if (kid != null) el.append(kid);
    return el;
}
function _wsSelect(options, value, onchange, label) {
    const sel = _wsEl('select', { class: 'form-input form-input-sm', 'aria-label': label, onchange });
    for (const [v, t] of options) sel.append(_wsEl('option', { value: v, selected: String(v) === String(value), text: t }));
    return sel;
}

async function _wsPipLoad(msId) {
    _wsState.pip = { msId, list: [], max: 3, found: null };
    const box = document.getElementById('bc-ws-pip-list');
    if (box) box.replaceChildren(_wsEl('div', { class: 'bc-ws-loading', text: 'Loading…' }));
    try {
        const d = await api(`/streams/managed/${msId}/pips`);
        if (!_wsState.pip || _wsState.pip.msId !== msId) return;
        _wsState.pip.list = d.pips || [];
        _wsState.pip.max = d.max || 3;
    } catch (e) {
        if (box) box.replaceChildren(_wsEl('p', { class: 'muted', text: `Could not load the picture-in-picture streams: ${e.message}` }));
        return;
    }
    _wsPipRender();
}

/** Save `list` (rows of { source_msid, x, y, w, muted }) and redraw from what the server kept. */
async function _wsPipSave(list) {
    const st = _wsState.pip;
    if (!st) return;
    try {
        const d = await api(`/streams/managed/${st.msId}/pips`, { method: 'PUT', body: { pips: list } });
        st.list = d.pips || [];
        toast('Picture-in-picture saved', 'success');
    } catch (e) {
        toast(e.message || 'Could not save the picture-in-picture streams', 'error');
    }
    _wsPipRender();
}

const _wsPipRow = (p) => ({ source_msid: p.source_msid, x: p.defaults.x, y: p.defaults.y, w: p.defaults.w, muted: p.muted });

function _wsPipRender() {
    const st = _wsState.pip;
    const box = document.getElementById('bc-ws-pip-list');
    const add = document.getElementById('bc-ws-pip-add');
    if (!st || !box || !add) return;
    const ps = document.getElementById('gl-pip-sum');
    if (ps) ps.textContent = st.list.length ? `${st.list.length} over this stream` : 'None';
    const mine = (_wsState.managedStreams || []);
    const ownIds = new Set(mine.map((m) => Number(m.id)));
    box.replaceChildren(...st.list.map((p, i) => {
        const change = (patch) => _wsPipSave(st.list.map((q, j) => (j === i ? { ..._wsPipRow(q), ...patch(q) } : _wsPipRow(q))));
        const w = [0.18, 0.25, 0.35].reduce((a, b) => (Math.abs(b - p.defaults.w) < Math.abs(a - p.defaults.w) ? b : a));
        const name = ownIds.has(p.source_msid) ? p.title : `${p.title} · @${p.username}`;
        return _wsEl('div', { class: 'bc-ws-pip-row' },
            _wsEl('div', { class: 'bc-ws-pip-name' },
                _wsEl('span', { class: `bc-ws-pip-dot${p.live ? ' is-live' : ''}`, title: p.live ? 'Live now' : 'Offline: shows when it goes live' }),
                _wsEl('span', { text: name })),
            _wsSelect(_PIP_CORNERS, _wsPipXYToCorner(p.defaults.x, p.defaults.y), (e) => change((q) => ({ ..._wsPipCornerToXY(e.target.value, q.defaults.w) })), `Where ${p.title} starts`),
            _wsSelect(_PIP_SIZES, String(w), (e) => change((q) => {
                const nw = Number(e.target.value);
                return { w: nw, ..._wsPipCornerToXY(_wsPipXYToCorner(q.defaults.x, q.defaults.y), nw) };
            }), `How big ${p.title} starts`),
            _wsEl('label', { class: 'bc-ws-pip-sound' },
                _wsEl('input', { type: 'checkbox', checked: !p.muted, onchange: (e) => change(() => ({ muted: !e.target.checked })) }),
                ' Sound'),
            _wsEl('button', { type: 'button', class: 'btn btn-sm btn-ghost', 'aria-label': `Remove ${p.title}`, title: 'Remove',
                onclick: () => _wsPipSave(st.list.filter((_, j) => j !== i).map(_wsPipRow)) }, _wsEl('i', { class: 'fa-solid fa-xmark' })));
    }));
    if (!st.list.length) box.append(_wsEl('p', { class: 'muted', style: 'font-size:0.82rem', text: 'No picture-in-picture streams yet.' }));

    const used = new Set(st.list.map((p) => p.source_msid));
    const full = st.list.length >= st.max;
    const append = (sourceMsid) => {
        const corner = ['br', 'bl', 'tr', 'tl'][st.list.length % 4];
        _wsPipSave([...st.list.map(_wsPipRow), { source_msid: Number(sourceMsid), w: 0.25, ..._wsPipCornerToXY(corner, 0.25), muted: true }]);
    };
    if (full) { add.replaceChildren(_wsEl('p', { class: 'muted', style: 'font-size:0.82rem', text: `That is the most (${st.max}). Remove one to add another.` })); return; }
    const own = mine.filter((m) => Number(m.id) !== st.msId && !used.has(Number(m.id)));
    const ownSel = _wsSelect([['', 'One of your slots…'], ...own.map((m) => [m.id, m.title || `Slot ${m.id}`])], '', (e) => { if (e.target.value) append(e.target.value); }, 'Add one of your slots');
    const who = _wsEl('input', { type: 'text', class: 'form-input form-input-sm', placeholder: '@streamer', 'aria-label': "Another streamer's name", maxlength: '64' });
    const found = _wsEl('div', { class: 'bc-ws-pip-found' });
    const find = async () => {
        const name = who.value.trim().replace(/^@/, '');
        if (!name) return;
        found.replaceChildren(_wsEl('span', { class: 'muted', text: 'Looking…' }));
        try {
            const d = await api(`/streams/pip-sources?username=${encodeURIComponent(name)}`);
            const slots = (d.slots || []).filter((sl) => sl.id !== st.msId && !used.has(sl.id));
            if (!slots.length) { found.replaceChildren(_wsEl('span', { class: 'muted', text: `@${d.username} has no other stream slot to show.` })); return; }
            found.replaceChildren(...slots.map((sl) => _wsEl('button', { type: 'button', class: 'btn btn-sm btn-secondary', onclick: () => append(sl.id) },
                `${sl.title || `@${d.username}'s stream`}${sl.live ? ' · live' : ''}${sl.nsfw ? ' · 18+' : ''}`)));
        } catch (e) {
            found.replaceChildren(_wsEl('span', { class: 'muted', text: e.message || 'No such streamer' }));
        }
    };
    who.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); find(); } });
    add.replaceChildren(
        _wsEl('div', { class: 'bc-ws-pip-add-row' }, _wsEl('span', { class: 'bc-ws-pip-add-label', text: 'Add' }), ownSel),
        _wsEl('div', { class: 'bc-ws-pip-add-row' }, _wsEl('span', { class: 'bc-ws-pip-add-label', text: 'or' }), who,
            _wsEl('button', { type: 'button', class: 'btn btn-sm btn-secondary', onclick: find }, 'Find their streams')),
        found);
}

function _wsPopulateInlineDevices(selectId, devices) {
    const sel = document.getElementById(selectId);
    if (!sel) return;
    const currentVal = sel.value;
    sel.innerHTML = '<option value="default">Automatic</option>' +
        devices.map(d => `<option value="${esc(d.deviceId)}">${esc(d.label || d.deviceId)}</option>`).join('');
    if (currentVal) sel.value = currentVal;
}

function _wsShowEl(id, show) {
    const el = document.getElementById(id);
    if (el) el.style.display = show ? '' : 'none';
}

/* ── Go Live ─────────────────────────────────────────────────── */

let _goLiveRunning = false;

/**
 * One go-live at a time. The flag is set before anything is awaited, so a second press (or a "Try again" from the fix
 * box) while the first is still saving or still asking for the camera starts nothing: it would open the camera twice.
 */
async function goLiveFromWorkspace(accept = null) {
    if (_goLiveRunning) return;
    _goLiveRunning = true;
    try {
        await startGoLiveFromWorkspace(accept);
    } finally {
        _goLiveRunning = false;
    }
}
/** What one press of Go Live does; goLiveFromWorkspace keeps the presses apart. */
async function startGoLiveFromWorkspace(accept = null) {
    if (!_wsState.selectedMs) {
        toast('Select a stream slot first', 'error');
        return;
    }
    if ((_wsState.selectedMs.streaming_method || 'browser') === 'browser' && (_wsState.selectedMs.browser_mode || _wsState.profile?.browserMode || 'camera') !== 'screen' && !window._glCameraAllowed) {
        // The big button always does the next step: here, step 1. The person sees themselves first, then presses again.
        document.getElementById('bc-perm-request')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        if (typeof requestMediaPermissions === 'function') await requestMediaPermissions();
        return;
    }

    // What was just typed (the title above all) is saved before the stream starts.
    const originId = _wsState.selectedId;
    await _wsFlushSave();
    // Another slot was chosen while that saved (plan 71): this press was for the slot it left, whose settings, camera
    // and private test's Mic and Camera choices are not the ones on screen now. Nothing goes live; the press is asked
    // again on the slot that is shown.
    if (_wsState.selectedId !== originId || !_wsState.selectedMs) {
        toast('You switched slots while this one was saving. Press Go live again.', 'info');
        return;
    }
    // A private test is still open and this press is not its Go live now (the card's Go Live behind it reached by a key,
    // a guide, a press made before the test was opened and waiting on the save): the camera handed over below is the
    // test's, with its Mic or Camera turned off, so its choices go live with it as Go live now's do (plan 71), and the
    // test gives way. Without that the studio's switches started on and turned the test's muted mic back on.
    if (_glTS && !_glTS.going && _glTestCarry(_glTS)) _glTestStudioEnd({ quiet: true });
    // The studio opens the camera itself: the preview lets go of it first (a phone cannot open one camera twice).
    // 12-13 (@savita, Android 10 / Chrome 138: closing the preview's camera and opening it again at once hung or failed
    // on 5 of 8 go-lives): a browser camera go-live takes the preview's open camera and mic as they are instead, when they
    // are the ones it asks for (broadcast.js _takeGoLiveHandoff); what it does not take is let go within a minute.
    _glPv.hold = Date.now() + 20000;
    _glTestStop(true);
    window._goLiveStartedAt = performance.now();
    window._goLiveMarks = {};
    {
        const msNow = _wsState.selectedMs || {};
        const camGoLive = (msNow.streaming_method || 'browser') === 'browser' && (msNow.browser_mode || _wsState.profile?.browserMode || 'camera') === 'camera';
        if (camGoLive && _glPv.stream) {
            const handoff = { stream: _glPv.stream, key: _glPv.key, at: Date.now() };
            window._glHandoff = handoff;
            _glPv.stream = null;
            setTimeout(() => { if (window._glHandoff === handoff) { window._glHandoff = null; try { handoff.stream.getTracks().forEach((t) => t.stop()); } catch { /* gone */ } } }, 60000);
        }
    }
    _glPreviewStop();

    const p = _wsState.profile;
    const ms = _wsState.selectedMs;
    const browserMode = ms.browser_mode || p.browserMode || 'camera';
    const streamingMethod = ms.streaming_method || 'browser';

    // Apply quality defaults from saved profile into broadcastState
    if (p.resolution) broadcastState.settings.broadcastRes = String(p.resolution);
    if (p.fps) broadcastState.settings.broadcastFps = String(p.fps);
    if (p.bitrate) broadcastState.settings.broadcastBps = String(p.bitrate);

    // Map streaming_method to protocol for broadcastState
    const methodToProtocol = { browser: 'webrtc', whip: 'webrtc', cli: 'jsmpeg', rtmp: 'rtmp' };
    const protocol = methodToProtocol[streamingMethod] || ms.protocol || 'webrtc';
    broadcastState.selectedMethod = protocol;

    if (streamingMethod === 'browser') {
        broadcastState.selectedWebRTCSub = 'browser';
        if (browserMode === 'screen') {
            broadcastState.selectedBrowserSource = 'screen';
            broadcastState.settings.screenShare = true;
            // Apply screen-specific quality settings if set
            if (p.screenResolution) broadcastState.settings.screenRes = String(p.screenResolution);
            if (p.screenFps) broadcastState.settings.screenFps = String(p.screenFps);
            if (p.screenBitrate) broadcastState.settings.screenBps = String(p.screenBitrate);
        } else if (browserMode === 'mic_only') {
            broadcastState.selectedBrowserSource = 'camera';
            broadcastState.settings.micOnly = true;
            broadcastState.settings.screenShare = false;
        } else if (browserMode === 'camera_only') {
            broadcastState.selectedBrowserSource = 'camera';
            broadcastState.settings.cameraOnly = true;
            broadcastState.settings.screenShare = false;
        } else {
            broadcastState.selectedBrowserSource = 'camera';
            broadcastState.settings.screenShare = false;
            broadcastState.settings.micOnly = false;
            broadcastState.settings.cameraOnly = false;
        }
    } else if (streamingMethod === 'whip') {
        broadcastState.selectedWebRTCSub = 'whip';
    }

    // Class B: sync local device selection
    const camSel = document.getElementById('bc-create-camera');
    const audSel = document.getElementById('bc-create-audio');
    if (camSel && camSel.value) _syncCameraSelectionUI(camSel.value, { persist: false });
    if (audSel && audSel.value) _syncAudioSelectionUI(audSel.value, { persist: false });

    // Persist device selections for this slot (localStorage)
    _wsPersistSlotDevices();

    // Sync screen-share hidden defaults
    _wsSyncScreenShareHiddenDefaults(browserMode);

    const goBtn = document.getElementById('bc-ws-golive-btn');
    if (goBtn) goBtn.disabled = true;
    try {
        await createNewStream(accept);
    } finally {
        if (goBtn) goBtn.disabled = false;
        // Live now (the studio holds the camera: the watch stays off), or it failed and the preview may come back.
        _glPv.hold = 0;
    }

    // After going live, save device selections to server-side profile
    _wsSaveDevicesToProfile();
}

/* ── Live status refresh (called from broadcast.js) ─────────── */

function updateWorkspaceLiveStatus() {
    _wsRenderSidebar();
    _glAiIntroGone();   // gone after the first stream, on whichever slot it is
    if (!_wsState.selectedId) return;
    const liveSessionId = _wsGetLiveSessionId(_wsState.selectedId);
    const banner = document.getElementById('bc-ws-live-banner');
    const goliveSection = document.getElementById('bc-ws-golive-section');
    if (banner) banner.style.display = liveSessionId ? '' : 'none';
    if (goliveSection) goliveSection.style.display = liveSessionId ? 'none' : '';
    _glAutoLivePaint();
}

function _wsGetLiveSessionId(managedStreamId) {
    if (!broadcastState?.streams) return null;
    for (const [sid, ss] of broadcastState.streams) {
        if (ss.streamData?.managed_stream_id === managedStreamId) return sid;
    }
    return null;
}

/* ── Uptime ──────────────────────────────────────────────────── */

function _wsFormatUptime(startedAt) {
    if (!startedAt) return '0:00';
    const secs = Math.max(0, Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000));
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${m}:${String(s).padStart(2, '0')}`;
}

/* ── Session history ─────────────────────────────────────────── */

async function _wsLoadHistory(managedStreamId, version = _wsState.selectionVersion) {
    const list = document.getElementById('bc-ws-history-list');
    if (!list) return;

    try {
        const data = await api(`/streams/managed/${managedStreamId}/history`);
        if (!_wsSelectionCurrent(managedStreamId, version)) return;
        _wsState.history = data.sessions || [];
        _wsRenderHistory(_wsState.history);
    } catch {
        if (!_wsSelectionCurrent(managedStreamId, version)) return;
        list.innerHTML = '<p class="muted">Could not load session history.</p>';
        const hs = document.getElementById('gl-hist-sum');
        if (hs) hs.textContent = 'Could not load';
    }
}

function _wsRenderHistory(sessions) {
    const list = document.getElementById('bc-ws-history-list');
    if (!list) return;
    const hs = document.getElementById('gl-hist-sum');
    if (hs) hs.textContent = sessions.length ? `${sessions.length} recent` : 'None yet';

    if (!sessions.length) {
        list.innerHTML = '<p class="muted" style="padding:8px 0">No past sessions yet. Go live to start your first session.</p>';
        return;
    }

    list.innerHTML = sessions.map(s => {
        const date = new Date(s.started_at || s.created_at);
        const dur = _wsFormatDuration(s.duration_seconds || 0);
        const peakStr = s.peak_viewers != null
            ? `<span><i class="fa-solid fa-user-group"></i> ${s.peak_viewers} peak</span>` : '';
        const vodStr = s.vod_id
            ? `<a class="btn btn-xs btn-outline" href="/vods/${s.vod_id}" target="_blank" rel="noopener">
                   <i class="fa-solid fa-film"></i> VOD</a>` : '';
        const liveStr = s.is_live
            ? '<span class="bc-live-badge" style="font-size:0.7rem"><i class="fa-solid fa-circle"></i> LIVE</span>' : '';
        const proto = s.protocol ? `<span class="bc-ws-item-proto">${esc(_wsMethodLabel(s.protocol))}</span>` : '';
        return `
            <div class="bc-ws-session">
                <div class="bc-ws-session-left">
                    <div class="bc-ws-session-title">${esc(s.title || 'Untitled')} ${liveStr}</div>
                    <div class="bc-ws-session-meta">
                        ${proto}
                        <span><i class="fa-solid fa-calendar"></i> ${date.toLocaleDateString()}</span>
                        <span><i class="fa-solid fa-clock"></i> ${dur}</span>
                        ${peakStr}
                    </div>
                </div>
                <div class="bc-ws-session-right">${vodStr}</div>
            </div>`;
    }).join('');
}

function _wsFormatDuration(secs) {
    secs = Math.round(secs);
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/* ── Managed stream CRUD helpers ─────────────────────────────── */

function showCreateManagedStreamModal() {
    // A guest cannot own a slot: show the sign-in gate instead of a form that would only 401.
    if (!currentUser) { if (typeof _broadcastSignInGate === 'function') _broadcastSignInGate(false); return; }
    showModal('create-managed-stream');
}

async function _wsConfirmDelete(managedStreamId) {
    const ms = _wsState.managedStreams.find(m => m.id === managedStreamId);
    if (!ms) return;
    if (_wsIsManagedStreamLive(managedStreamId)) {
        toast('Cannot delete a live stream slot. End the stream first.', 'error');
        return;
    }
    const confirmed = await _wsConfirmAction(`Past sessions and VODs are not affected. This cannot be undone.`, { title: `Delete "${ms.title || 'Untitled'}"?`, okLabel: 'Delete', okClass: 'btn-danger' });
    if (!confirmed) return;
    _wsDeleteManagedStream(managedStreamId);
}

async function _wsDeleteManagedStream(managedStreamId) {
    try {
        await api(`/streams/managed/${managedStreamId}`, { method: 'DELETE' });
        await _wsLoadManagedStreams();
        if (_wsState.selectedId === managedStreamId) {
            _wsState.selectedId = null;
            _wsState.selectedMs = null;
            _wsState.streamKey = null;
            _wsState.profile = {};
        }
        _wsRenderSidebar();
        if (_wsState.managedStreams.length > 0) {
            await _wsSelectStream(_wsState.managedStreams[0].id);
        } else {
            _wsShowEmpty();
        }
        toast('Stream slot deleted', 'success');
    } catch (err) {
        toast('Could not delete: ' + (err?.message || 'Server error'), 'error');
    }
}

/** Called after a new managed stream is created (e.g. from the create modal) */
async function onManagedStreamCreated(newManagedStreamId) {
    await _wsLoadManagedStreams();
    _wsRenderSidebar();
    if (newManagedStreamId) await _wsSelectStream(newManagedStreamId);
}

/* ══════════════════════════════════════════════════════════════
   RESTREAM DESTINATIONS (per-slot)
   ══════════════════════════════════════════════════════════════ */

const _wsRestreamPlatforms = {
    twitch:        { name: 'Twitch',        icon: 'fa-brands fa-twitch',  color: '#9146ff', defaultUrl: 'rtmps://live.twitch.tv/app' },
    youtube:       { name: 'YouTube',       icon: 'fa-brands fa-youtube', color: '#ff0000', defaultUrl: 'rtmp://a.rtmp.youtube.com/live2' },
    kick:          { name: 'Kick',          icon: 'fa-brands fa-kick',        color: '#53fc18', defaultUrl: '' },
    custom:        { name: 'Custom RTMP',   icon: 'fa-solid fa-globe',    color: '#888',    defaultUrl: '' },
};

let _wsRestreamDests = []; // cached for current slot
async function _wsLoadRestreamDests(managedStreamId) {
    const container = document.getElementById('bc-ws-restream-list');
    if (!container) return;
    try {
        const [data, places] = await Promise.all([
            api(`/restream/destinations?managed_stream_id=${managedStreamId}`),
            api('/restream/places').catch(() => null),
            _wsLoadOAuthStatus(),
        ]);
        if (_wsState.selectedId !== managedStreamId || !container.isConnected) return;
        _wsRestreamDests = data.destinations || [];
        window.ovRestreamCaptions?.took(data);   // the languages, while OpenRestream has captions on
        _wsRenderRestreamList(container);
        _wsShowRestreamPlaces(container, places);
        if (window.ovRestreamWhere) window.ovRestreamWhere.show(container, managedStreamId, { count: _wsRestreamDests.length, limit: places && places.limit, isCurrent: () => _wsState.selectedId === managedStreamId });
        if (window.ovRestreamHold) window.ovRestreamHold.show(container, managedStreamId, { isCurrent: () => _wsState.selectedId === managedStreamId });
        if (window.ovRestreamAlwaysOn) window.ovRestreamAlwaysOn.show(container, managedStreamId, { isCurrent: () => _wsState.selectedId === managedStreamId });   // Always on (LIVE_RERUNS)
        if (typeof _glOneDraw === 'function') _glOneDraw();   // one chat and your accounts, under the places
    } catch (err) {
        if (_wsState.selectedId !== managedStreamId || !container.isConnected) return;
        container.innerHTML = '<p class="muted" style="font-size:0.82rem"><i class="fa-solid fa-triangle-exclamation"></i> Failed to load restream destinations</p>';
    }
}

// How many places this person may send a stream to, and why (the owner, 12-07: by the order people first restream).
function _wsShowRestreamPlaces(container, p) {
    let line = container.parentElement ? container.parentElement.querySelector(':scope > .bc-ws-restream-places') : null;
    if (!p || !p.text) { if (line) line.remove(); return; }
    if (!line) { line = document.createElement('p'); line.className = 'bc-ws-restream-places'; container.before(line); }
    line.textContent = p.text;
    // Billing's quote for more places and a button to buy it, or the bought plan and a button to stop its renewal.
    let box = container.parentElement.querySelector(':scope > .bc-ws-restream-more');
    const more = p.more;
    if (!more || !more.text) { if (box) box.remove(); return; }
    if (!box) { box = document.createElement('div'); box.className = 'bc-ws-restream-more'; container.before(box); }
    const say = document.createElement('span');
    say.textContent = more.text;
    box.replaceChildren(say);
    const act = more.available && more.offer ? { label: 'Buy', run: () => _wsBuyRestreamPlaces(more, btn) }
        : (more.can_stop ? { label: 'Stop renewing', run: () => _wsStopRestreamPlaces(btn) } : null);
    if (!act) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn btn-small ${more.available ? 'btn-primary' : 'btn-outline'}`;
    btn.textContent = act.label;
    btn.addEventListener('click', act.run);
    box.append(btn);
}

// One Idempotency-Key per purchase: a retry after no answer sends the same one, so Billing charges at most once.
let _wsPlacesAttempt = null;
async function _wsBuyRestreamPlaces(more, btn) {
    const ok = await _wsConfirmAction(`${more.text} Paid from your Vibes to OpenVibe. It renews each month until you stop it.`,
        { title: 'More restream places', okLabel: `Pay ${more.price_text}`, okClass: 'btn-primary' });
    if (!ok) return;
    const sig = JSON.stringify(more.offer);
    if (!_wsPlacesAttempt || _wsPlacesAttempt.sig !== sig) {
        _wsPlacesAttempt = { sig, key: `places-${window.crypto && crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}` };
    }
    await _wsPlacesCall('/restream/places/buy', { offer: more.offer }, _wsPlacesAttempt.key, btn, 'Could not buy places');
}

async function _wsStopRestreamPlaces(btn) {
    const ok = await _wsConfirmAction('Your places stay until the month you paid for ends, then they stop.', { title: 'Stop renewing?', okLabel: 'Stop renewing' });
    if (ok) await _wsPlacesCall('/restream/places/stop', {}, `places-stop-${Date.now().toString(36)}`, btn, 'Could not stop renewing');
}

async function _wsPlacesCall(path, body, key, btn, failed) {
    btn.disabled = true;
    try {
        const out = await api(path, { method: 'POST', headers: { 'Idempotency-Key': key }, body });
        if (path.endsWith('/buy')) _wsPlacesAttempt = null;
        toast(out.text || 'Done', 'success');
        if (window.OpenVibeNavbar && typeof window.OpenVibeNavbar.refreshWallet === 'function') window.OpenVibeNavbar.refreshWallet();
    } catch (e) {
        // A refusal (no Vibes, a changed price) ends the attempt; no answer may have charged: keep the key for a retry.
        if (e && e.status >= 400 && e.status < 500) _wsPlacesAttempt = null;
        toast((e && e.message) || failed, 'error');
    } finally {
        btn.disabled = false;
    }
    await _wsLoadRestreamDests(_wsState.selectedId);
}

function _wsRenderRestreamList(container) {
    if (!container) container = document.getElementById('bc-ws-restream-list');
    if (!container) return;

    _glSyncRestreams();

    if (_wsRestreamDests.length === 0) {
        container.innerHTML = '<p class="muted" style="font-size:0.82rem">Nowhere else yet. Add Twitch, YouTube, Kick or any RTMP address, and this slot goes there too each time you go live.</p>';
        return;
    }

    container.innerHTML = _wsRestreamDests.map(d => {
        const plat = _wsRestreamPlatforms[d.platform] || _wsRestreamPlatforms.custom;
        const statusClass = d.enabled ? '' : ' disabled';
        const coolMs = Number(d.cooldown_ms) || 0;
        // A durable cooldown permits a future retry; it does not schedule one for this stream.
        const coolBanner = coolMs > 0 ? (d.issue && window.ovRestreamIssue
            ? window.ovRestreamIssue.html(d.issue, { destId: d.id })
            : `<div class="bc-ws-restream-cooldown">
                <span>Paused after repeated failures.</span>
                <button class="btn btn-small btn-outline" onclick="_wsRetryRestreamDest(${d.id})">Try now</button>
            </div>`) : '';
        const oauthSt = (_wsOAuthStatus && _wsOAuthStatus[d.platform]) || null;
        // Retry is per linked slot: only a destination this link owns and that has no key yet shows it; manual rows never do.
        const linkedNeedsKey = !!(d.platform === 'youtube' && d.connection_id != null && !d.has_key);
        const liveBanner = (linkedNeedsKey && oauthSt && oauthSt.connected) ? `
            <div class="bc-ws-restream-cooldown" style="background:rgba(255,193,7,0.08);border-color:rgba(255,193,7,0.35)">
                <span><i class="fa-solid fa-triangle-exclamation"></i> ${esc(oauthSt.live_message || (oauthSt.live_status === 'not_enabled' ? 'Linked. YouTube has not enabled live streaming on this channel yet: turn it on at youtube.com/features (it can take up to 24 hours), then press Retry' : 'Linked. Press Retry to fetch the stream key.'))}</span>
                <button class="btn btn-small btn-primary" onclick="_wsRetryPlatform('${d.platform}', ${d.id})"><i class="fa-solid fa-rotate-right"></i> Retry</button>
            </div>` : '';
        // The title kept there too (keep_title): what the site said the last time, and Link again when it needs a permission.
        const pageNote = d.keep_title ? `
            <div class="bc-ws-restream-page-note${d.page_error ? ' is-error' : ''}" role="status">
                <span>${d.page_error ? esc(d.page_error) : `Your title is kept on ${esc(plat.name)}.`}</span>
                ${d.page_relink_scope ? `<button type="button" class="btn btn-small btn-outline" onclick="_wsConnectPlatform('${d.platform}', '${esc(d.page_relink_scope)}')">Link again</button>` : ''}
            </div>` : '';
        return `
        <div class="bc-ws-restream-card${statusClass}${coolMs > 0 ? ' cooling' : ''}" data-restreamid="${d.id}">
            <div class="bc-ws-restream-card-hd">
                <span class="bc-ws-restream-platform" style="color:${plat.color}">
                    <i class="${plat.icon}"></i> ${esc(d.name || plat.name)}
                </span>
                <span class="bc-ws-restream-badges">
                    ${d.chat_relay ? '<span class="bc-ws-restream-badge" title="Chat relay enabled"><i class="fa-solid fa-comments"></i></span>' : ''}
                    ${d.chat_relay && d.powerchat_relay === false ? '<span class="bc-ws-restream-badge muted bc-ws-pc-only" title="Chat not relayed to your PowerChat overlay"><i class="fa-solid fa-bolt"></i><i class="fa-solid fa-slash" style="margin-left:-9px;font-size:0.7em"></i></span>' : ''}
                    ${d.powerchat_count_views === false ? '<span class="bc-ws-restream-badge muted bc-ws-pc-only" title="Viewers not counted toward your PowerChat viewer total"><i class="fa-solid fa-eye-slash"></i></span>' : ''}
                    ${d.auto_start ? '<span class="bc-ws-restream-badge" title="Auto-start"><i class="fa-solid fa-bolt"></i></span>' : ''}
                    ${!d.enabled ? '<span class="bc-ws-restream-badge muted" title="Disabled"><i class="fa-solid fa-pause"></i></span>' : ''}
                </span>
                <div class="bc-ws-restream-actions">
                    <button class="btn btn-small btn-outline" onclick="_wsEditRestreamDest(${d.id})" title="Edit">
                        <i class="fa-solid fa-pen"></i>
                    </button>
                    <button class="btn btn-small btn-outline" style="color:var(--danger-text, var(--danger))" onclick="_wsDeleteRestreamDest(${d.id})" title="Delete">
                        <i class="fa-solid fa-trash"></i>
                    </button>
                </div>
            </div>
            <div class="bc-ws-restream-card-info">
                <span class="muted" style="font-size:0.78rem">${esc(d.server_url || '')} · ${d.transport === 'srt' ? 'Stream ID' : 'Key'}: ****${esc(d.stream_key ? d.stream_key.slice(-4) : '')}</span>
                <span class="muted" style="font-size:0.78rem">${d.transport === 'srt' ? `SRT · ${d.srt_latency_ms || 120} ms latency${d.has_srt_passphrase ? ' · encrypted' : ''} · ` : ''}Quality: ${esc(d.quality_preset || 'auto')}${d.custom_encoder_preset ? ` · ${esc(d.custom_encoder_preset)}` : ''}</span>
            </div>
            ${coolBanner}${liveBanner}${pageNote}${_wsKeyFromNote(d, plat)}
            ${d.page_there && window.ovPageThere && window.ovPageThere.titles[d.platform] ? `<button type="button" class="ovk-btn ovk-btn--quiet bc-ws-page-there" onclick="ovPageThere.openSite(_wsState.selectedId, '${d.platform}')">${esc(window.ovPageThere.titles[d.platform])}</button>` : ''}
        </div>`;
    }).join('');
    window.ovRestreamCaptions?.mark(container, _wsRestreamDests);   // "Captions: on, in English", on OpenRestream
    if (window.ovRestreamWhere) window.ovRestreamWhere.mark(container);   // "OpenVibe's server took over", kept on a redraw
}

/**
 * A place whose key comes by itself (OpenRestream OPENRE_ACCOUNT_KEYS: the connected account gave it at go-live) says
 * so, and that a typed key wins; what the account could not do is said in its own words. Nothing for a typed key.
 */
function _wsKeyFromNote(d, plat) {
    const lines = [];
    if (d.stream_key_from === 'account') lines.push(`The key comes from your ${esc(plat.name)} account by itself. A key you type here is used instead.`);
    else if (!d.has_key && _wsKeyByItself(_wsAccountFor(d.platform))) lines.push(`The key comes from your ${esc(plat.name)} account by itself when you go live.`);
    if (d.stream_key_note) lines.push(esc(d.stream_key_note));
    return lines.length ? `<p class="bc-ws-restream-keynote">${lines.join(' ')}</p>` : '';
}

/** This person's account of a platform on OpenRestream (the Restreams part's /api/restream/accounts), or null: only
 *  people whose restreams go through OpenRestream have them, so nobody else's form changes. */
function _wsAccountFor(platform) {
    const all = typeof _glOne !== 'undefined' && _glOne.accounts;
    return (all || []).find((a) => a.platform === platform) || null;
}
/** Connected there with the video right: its key comes at go-live (OPENRE_ACCOUNT_KEYS), so none needs typing. */
const _wsKeyByItself = (a) => !!a && a.state === 'connected' && !a.from && (a.can || []).includes('video');

/** The key field of the add form for a person on OpenRestream: optional with the account connected, else Connect beside it. */
function _wsSyncKeyByAccount() {
    const key = document.getElementById('ws-rs-stream-key');
    if (!key) return;
    const platform = document.getElementById('ws-rs-platform')?.value;
    if (key.dataset.was === undefined) key.dataset.was = key.placeholder;
    key.parentElement.querySelector('.ws-rs-key-by')?.remove();
    delete key.dataset.byAccount;
    key.placeholder = key.dataset.was;
    const a = _wsAccountFor(platform);
    if (!a) return;
    const line = document.createElement('p');
    line.className = 'ws-rs-key-by';
    if (_wsKeyByItself(a)) {
        key.dataset.byAccount = '1';
        key.placeholder = 'Optional';
        line.textContent = `The key comes from your ${a.name} account by itself. Paste one only to use another.`;
    } else if (a.connect_url && typeof _glOneConnectUrl === 'function') {
        line.append(document.createTextNode(`Or connect ${a.name}, and the key comes by itself. `), _glOneGo(_glOneConnectUrl(a),
            a.state === 'connect_again' ? 'Connect again' : 'Connect', `${a.state === 'connect_again' ? 'Connect again' : 'Connect'} ${a.name}`));
    } else return;
    key.after(line);
}

/** Clear a destination's failure cooldown and immediately retry the restream. */
async function _wsRetryRestreamDest(id) {
    let answer = null;
    try {
        // POST /start clears the cooldown server-side and bypasses the circuit breaker for this try.
        answer = await api(`/restream/destinations/${id}/start`, { method: 'POST', body: {} });
        toast('Retrying restream…', 'success');
    } catch (err) {
        // A failed request may not even have reached the server. Never promise a queued retry.
        toast(err?.message || 'Could not start the restream. Try again or check the destination settings.', 'error');
    }
    // The Go Live panel shows nothing read before this Start (broadcast.js).
    if (typeof _restreamIntentFence === 'function') _restreamIntentFence(answer, id);
    try { await _wsLoadRestreamDests(_wsState.selectedId); } catch { /* */ }
}

function _wsAddRestreamDest() {
    _wsShowRestreamForm(null);
}

/** The sheet's footer line: what the person did (Save, connect) and how it went. */
function _wsSetRestreamStatus(message, tone = 'info') {
    const el = document.getElementById('ws-rs-status');
    if (!el) return;
    el.dataset.tone = tone;
    el.textContent = message;
}

function _wsCanRelinkRestreamDest(destId) {
    const dest = window.restreamIssueDestination?.(destId);
    return !!dest && !!dest.managed_stream_id && Number(dest.managed_stream_id) === Number(_wsState.selectedId);
}

function _wsEditRestreamDest(destId, { live = false } = {}) {
    // Go Live and Studio can be looking at different slots. Never fall through to a
    // different destination or silently treat a cache miss as an opened editor.
    const dest = live ? window.restreamIssueDestination?.(destId) : _wsRestreamDests.find(d => Number(d.id) === Number(destId));
    return dest ? _wsShowRestreamForm(dest, { recovery: live }) : false;
}

async function _wsDeleteRestreamDest(destId) {
    const confirmed = await _wsConfirmAction('This restream destination will be permanently removed.', {
        title: 'Delete Restream Destination?', okLabel: 'Delete', okClass: 'btn-danger'
    });
    if (!confirmed) return;
    try {
        await api(`/restream/destinations/${destId}`, { method: 'DELETE' });
        _wsRestreamDests = _wsRestreamDests.filter(d => d.id !== destId);
        _wsRenderRestreamList();
        toast('Restream destination deleted', 'success');
    } catch (err) {
        toast(err?.message || 'Failed to delete', 'error');
    }
}

/** Show the SRT options only for srt:// URLs and label the key field accordingly. */
function _wsSyncRestreamTransport() {
    const url = (document.getElementById('ws-rs-server-url')?.value || '').trim();
    const isSrt = /^srt:\/\//i.test(url);
    const srt = document.getElementById('ws-rs-srt-fields');
    if (srt) srt.style.display = isSrt ? '' : 'none';
    const keyLabel = document.getElementById('ws-rs-stream-key-label');
    if (keyLabel) keyLabel.textContent = isSrt ? 'Stream ID (streamid)' : 'Stream Key';
    const hint = document.getElementById('ws-rs-transport-hint');
    if (hint) hint.textContent = isSrt ? 'SRT: MPEG-TS over UDP in caller mode — lower latency than RTMP and survives packet loss.'
        : (/^rtmps:\/\//i.test(url) ? 'RTMPS: RTMP over TLS.' : (url ? 'RTMP (FLV).' : ''));
}

function _wsShowRestreamForm(existing, { recovery = false } = {}) {
    if (document.getElementById('ws-rs-platform')) return false;
    const slot = _wsState.selectedId;
    const trigger = document.activeElement;
    const liveDest = trigger?.closest('[data-dest]')?.dataset.dest;
    const liveAction = trigger?.dataset.ovri;
    const studioDest = trigger?.closest('[data-restreamid]')?.dataset.restreamid;
    const openerId = trigger?.id;
    const restoreTrigger = () => {
        let target = trigger?.isConnected && trigger !== document.body ? trigger : null;
        if (!target && liveDest && liveAction) {
            target = document.querySelector(`#bc-restream-control [data-dest="${CSS.escape(liveDest)}"] [data-ovri="${CSS.escape(liveAction)}"]`);
        }
        if (!target && studioDest) {
            target = document.querySelector(`#bc-ws-restream-list [data-restreamid="${CSS.escape(studioDest)}"] button[title="Edit"]`);
        }
        if (!target && openerId) target = document.getElementById(openerId);
        if (!target && !recovery) target = document.getElementById('ws-add-restream-destination');
        target?.focus({ preventScroll: true });
    };
    _wsRestreamEditDestId = existing ? existing.id : null;
    const isEdit = !!existing;
    const overlay = document.createElement('div');
    overlay.className = 'bc-ws-confirm-overlay bc-restream-overlay';

    const selPlatform = existing?.platform || 'twitch';
    const plats = Object.entries(_wsRestreamPlatforms).map(([id, p]) =>
        `<button type="button" class="bc-restream-platform-tile" data-restream-platform="${id}"
            aria-pressed="${selPlatform === id}"${isEdit ? ' disabled' : ''} style="--bc-platform-color:${p.color}">
            <i class="${p.icon}" aria-hidden="true"></i><span>${esc(p.name)}</span>
        </button>`
    ).join('');

    const qualityOpts = ['auto', 'low', 'medium', 'high', 'ultra', 'source'].map(q =>
        `<option value="${q}" ${(existing?.quality_preset || 'auto') === q ? 'selected' : ''}>${q.charAt(0).toUpperCase() + q.slice(1)}</option>`
    ).join('');

    overlay.innerHTML = `
    <div class="bc-ws-confirm-dialog bc-restream-sheet" role="dialog" aria-modal="true" aria-labelledby="ws-rs-title" tabindex="-1">
        <header class="bc-restream-sheet-header">
            <h3 id="ws-rs-title">${isEdit ? 'Edit' : 'Add'} Restream Destination</h3>
            <button type="button" class="bc-restream-close" id="ws-rs-close" aria-label="Close"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
        </header>
        <div class="bc-restream-sheet-body">
            <input type="hidden" id="ws-rs-platform" value="${esc(selPlatform)}">
            <fieldset class="bc-restream-choices">
                <legend>Platform</legend>
                <div class="bc-restream-platform-tiles">${plats}</div>
                ${isEdit ? '<small class="muted">Add a new destination to use a different platform.</small>' : ''}
            </fieldset>
            <div id="ws-rs-rtmp-fields">
                ${recovery ? '' : '<div id="ws-rs-connect" style="display:none"></div>'}
                <div class="form-group">
                    <label for="ws-rs-name">Name</label>
                    <input type="text" id="ws-rs-name" class="form-input form-input-sm" value="${esc(existing?.name || '')}" placeholder="e.g. My Twitch" maxlength="50">
                </div>
                <div class="form-group">
                    <label for="ws-rs-server-url">Server URL</label>
                    <input type="text" id="ws-rs-server-url" class="form-input form-input-sm" value="${esc(existing?.server_url || '')}" placeholder="rtmp://… rtmps://… or srt://host:port" oninput="_wsSyncRestreamTransport()">
                    <small class="muted" id="ws-rs-transport-hint"></small>
                </div>
                <div class="form-group">
                    <label id="ws-rs-stream-key-label" for="ws-rs-stream-key">Stream Key</label>
                    <input type="password" id="ws-rs-stream-key" class="form-input form-input-sm" value="" placeholder="${existing?.has_key || existing?.stream_key ? 'Key saved — leave blank to keep it' : (isEdit ? 'No key saved — leave blank to keep it so' : 'Paste stream key')}" autocomplete="off">
                </div>
                <div id="ws-rs-srt-fields" class="bc-ws-row" style="display:none;gap:8px">
                    <div class="form-group" style="flex:1;margin:0">
                        <label style="font-size:0.78rem">SRT latency (ms)</label>
                        <input type="number" id="ws-rs-srt-latency" class="form-input form-input-sm" value="${existing?.srt_latency_ms || ''}" placeholder="120" min="20" max="8000">
                        <small class="muted">Receiver buffer. 120 ms same-continent; 300–600 ms across oceans or on Wi-Fi.</small>
                    </div>
                    <div class="form-group" style="flex:1;margin:0">
                        <label style="font-size:0.78rem">SRT passphrase <span class="muted">(optional, 10–79 chars)</span></label>
                        <input type="password" id="ws-rs-srt-passphrase" class="form-input form-input-sm" value="" placeholder="${existing?.has_srt_passphrase ? '•••••••• (saved — leave blank to keep)' : 'None (unencrypted)'}" autocomplete="off" minlength="10" maxlength="79">
                        ${existing?.has_srt_passphrase ? '<label class="bc-toggle-label" style="font-size:0.75rem;margin-top:4px"><input type="checkbox" id="ws-rs-srt-clear-pass"> Remove passphrase</label>' : ''}
                    </div>
                </div>
                <div class="form-group">
                    <label for="ws-rs-channel-url">Channel URL <span class="muted">(for chat relay)</span></label>
                    <input type="text" id="ws-rs-channel-url" class="form-input form-input-sm" value="${esc(existing?.channel_url || '')}" placeholder="https://twitch.tv/username">
                </div>
                <div class="form-group">
                    <label for="ws-rs-quality">Quality Preset</label>
                    <select id="ws-rs-quality" class="form-input">${qualityOpts}</select>
                </div>
                <div class="bc-ws-toggle-group">
                    <div class="bc-ws-toggle-group-title"><i class="fa-solid fa-tower-broadcast"></i> Restream</div>
                    <div class="bc-ws-toggle-grid">
                        <label class="bc-toggle-label bc-ws-toggle-chip">
                            <input type="checkbox" id="ws-rs-enabled" ${existing ? (existing.enabled ? 'checked' : '') : 'checked'}>
                            <span>Enabled</span>
                        </label>
                        <label class="bc-toggle-label bc-ws-toggle-chip">
                            <input type="checkbox" id="ws-rs-auto-start" ${existing?.auto_start ? 'checked' : ''}>
                            <i class="fa-solid fa-bolt"></i><span>Auto-start</span>
                        </label>
                        <label class="bc-toggle-label bc-ws-toggle-chip" title="Mirror this platform's chat into your OpenVibe chat">
                            <input type="checkbox" id="ws-rs-chat-relay" ${existing?.chat_relay ? 'checked' : ''}>
                            <i class="fa-solid fa-comments"></i><span>Chat relay</span>
                        </label>
                        ${existing && existing.connection_id != null && ['twitch', 'youtube', 'kick'].includes(existing.platform) ? `
                        <label class="bc-toggle-label bc-ws-toggle-chip" title="Send the title you save here to this site too">
                            <input type="checkbox" id="ws-rs-keep-title" ${existing.keep_title ? 'checked' : ''}>
                            <i class="fa-solid fa-heading"></i><span>Keep title</span>
                        </label>` : ''}
                    </div>
                </div>
                <div class="bc-ws-toggle-group bc-ws-pc-only">
                    <div class="bc-ws-toggle-group-title"><i class="fa-solid fa-sparkles"></i> PowerChat overlay</div>
                    <div class="bc-ws-toggle-grid">
                        <label class="bc-toggle-label bc-ws-toggle-chip" title="Forward this platform's relayed chat to your PowerChat overlay (needs Chat relay)">
                            <input type="checkbox" id="ws-rs-powerchat-relay" ${(!existing || existing.powerchat_relay !== false) ? 'checked' : ''}>
                            <i class="fa-solid fa-comment-dots"></i><span>Send chat</span>
                        </label>
                        <label class="bc-toggle-label bc-ws-toggle-chip" title="Include this platform's viewers in the total viewer count sent to PowerChat">
                            <input type="checkbox" id="ws-rs-powerchat-views" ${(!existing || existing.powerchat_count_views !== false) ? 'checked' : ''}>
                            <i class="fa-solid fa-user-group"></i><span>Count viewers</span>
                        </label>
                    </div>
                </div>
                <details style="margin-top:8px">
                    <summary style="font-size:0.82rem;color:var(--text-secondary);cursor:pointer"><i class="fa-solid fa-sliders"></i> Custom encoding</summary>
                    <div class="bc-ws-row" style="margin-top:8px">
                        <div class="form-group" style="flex:1;margin:0">
                            <label style="font-size:0.78rem">Video Bitrate (kbps)</label>
                            <input type="number" id="ws-rs-video-bitrate" class="form-input form-input-sm" value="${existing?.custom_video_bitrate || ''}" placeholder="Auto" min="500" max="50000">
                        </div>
                        <div class="form-group" style="flex:1;margin:0">
                            <label style="font-size:0.78rem">Audio Bitrate (kbps)</label>
                            <input type="number" id="ws-rs-audio-bitrate" class="form-input form-input-sm" value="${existing?.custom_audio_bitrate || ''}" placeholder="Auto" min="32" max="512">
                        </div>
                        <div class="form-group" style="flex:1;margin:0">
                            <label style="font-size:0.78rem">FPS</label>
                            <input type="number" id="ws-rs-fps" class="form-input form-input-sm" value="${existing?.custom_fps || ''}" placeholder="Auto" min="15" max="120">
                        </div>
                        <div class="form-group" style="flex:1;margin:0">
                            <label style="font-size:0.78rem" title="x264 speed/quality trade-off. Faster presets use less CPU (safer with several destinations); slower ones look better at the same bitrate.">Encoder speed</label>
                            <select id="ws-rs-encoder-preset" class="form-input form-input-sm">
                                ${['', 'ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'].map(v => `<option value="${v}" ${(existing?.custom_encoder_preset || '') === v ? 'selected' : ''}>${v ? v : 'Auto (per preset)'}</option>`).join('')}
                            </select>
                        </div>
                    </div>
                    <p class="muted" style="font-size:.75rem;margin:6px 0 0">Browser and WHIP sources are re-encoded on the server with these settings; an OBS/RTMP source is forwarded as-is (codec copy), so only the destination sees them.</p>
                </details>
            </div>
        </div>
        <footer class="bc-restream-sheet-footer">
            <p id="ws-rs-status" role="status"></p>
            <div class="bc-ws-confirm-actions">
                <button type="button" class="btn" id="ws-rs-cancel">Cancel</button>
                <button type="button" class="btn btn-primary" id="ws-rs-save">Save</button>
            </div>
        </footer>
    </div>`;

    // Captions on the place (restream-captions.js): only while OpenRestream answers its switch.
    const captionsPart = window.ovRestreamCaptions?.part(existing) || null;
    if (captionsPart) overlay.querySelector('#ws-rs-rtmp-fields > details')?.before(captionsPart);
    _wsShowOverlay(overlay);
    const field = (id) => document.getElementById(id);
    const platformField = field('ws-rs-platform');
    const save = field('ws-rs-save');
    const cancel = field('ws-rs-cancel');
    const dialog = overlay.querySelector('.bc-restream-sheet');
    const holdFocus = (button) => {
        const moved = document.activeElement === button;
        if (moved) cancel.focus({ preventScroll: true });
        return () => moved && document.activeElement === cancel;
    };
    let saving = false;
    const syncSave = () => {
        // Editing, an empty key keeps what is saved (PUT leaves it out), a place without a key included: renaming or
        // turning one off never asks for the key it was made without, even when its account needs connecting again.
        const hasKey = isEdit || field('ws-rs-stream-key').value.trim() || field('ws-rs-stream-key').dataset.byAccount === '1';
        const ready = !!(field('ws-rs-name').value.trim() && field('ws-rs-server-url').value.trim() && hasKey);
        save.disabled = saving || _wsState.selectedId !== slot || !ready;
    };
    const close = () => {
        _wsHideOverlay(overlay);
        restoreTrigger();
    };
    // Closing it any other way than Cancel asks first when something was changed: a tap beside the window used to drop it without a word.
    let changed = false, asking = false;
    const leave = async () => {
        if (!changed) return close();
        if (asking) return;
        asking = true;
        const canSave = !save.disabled;
        const answer = await _wsConfirmUnsaved(canSave ? 'Your changes to this restream are not saved yet.'
            : 'Your changes to this restream cannot be saved yet: something it needs is still empty.', { canSave });
        asking = false;
        if (!overlay.isConnected) return;
        if (answer === 'discard') return close();
        dialog.focus({ preventScroll: true });
        if (answer === 'save') save.click();
    };
    const tiles = overlay.querySelectorAll('[data-restream-platform]');
    tiles.forEach(tile => tile.addEventListener('click', () => {
        const previous = platformField.value;
        const next = tile.dataset.restreamPlatform;
        // PUT edits the existing place, not its platform. Only a new destination can choose one.
        if (isEdit || previous === next || saving) return;
        const previousPlatform = _wsRestreamPlatforms[previous];
        if (field('ws-rs-name').value === previousPlatform?.name) field('ws-rs-name').value = '';
        if (field('ws-rs-server-url').value === previousPlatform?.defaultUrl) field('ws-rs-server-url').value = '';
        platformField.value = next;
        tiles.forEach(item => item.setAttribute('aria-pressed', String(item === tile)));
        _wsSetRestreamStatus('');
        _wsRestreamPlatformChanged();
        window.ovRestreamCaptions?.sync(captionsPart, next);
        _wsSyncRestreamTransport();
        _wsSyncKeyByAccount();
        syncSave();
    }));
    overlay.addEventListener('input', () => { changed = true; syncSave(); });
    overlay.addEventListener('change', () => { changed = true; syncSave(); });
    cancel.onclick = close;
    field('ws-rs-close').onclick = leave;
    overlay.addEventListener('click', event => { if (event.target === overlay) leave(); });
    overlay.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            leave();
        }
        if (event.key !== 'Tab') return;
        const focusable = Array.from(overlay.querySelectorAll('button, input, select, summary'))
            .filter(element => !element.disabled && element.getClientRects().length
                && (element.type !== 'radio' || element.checked));
        const first = focusable[0];
        const last = focusable.at(-1);
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
            event.preventDefault();
            last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
        }
    });

    _wsRestreamPlatformChanged();
    _wsSyncRestreamTransport();
    _wsSyncKeyByAccount();
    syncSave();
    if (!recovery) _wsLoadOAuthStatus().then(() => {
        if (overlay.isConnected) _wsRenderRestreamConnect(platformField.value);
    });

    const submit = async () => {
        const platform = platformField.value;
        const body = {
            platform,
            name: document.getElementById('ws-rs-name').value.trim(),
            server_url: document.getElementById('ws-rs-server-url').value.trim(),
            stream_key: document.getElementById('ws-rs-stream-key').value.trim(),
            channel_url: document.getElementById('ws-rs-channel-url').value.trim(),
            quality_preset: document.getElementById('ws-rs-quality').value,
            enabled: document.getElementById('ws-rs-enabled').checked,
            auto_start: document.getElementById('ws-rs-auto-start').checked,
            chat_relay: document.getElementById('ws-rs-chat-relay').checked,
            powerchat_relay: document.getElementById('ws-rs-powerchat-relay')?.checked !== false,
            powerchat_count_views: document.getElementById('ws-rs-powerchat-views')?.checked !== false,
            custom_video_bitrate: parseInt(document.getElementById('ws-rs-video-bitrate').value) || null,
            custom_audio_bitrate: parseInt(document.getElementById('ws-rs-audio-bitrate').value) || null,
            custom_fps: parseInt(document.getElementById('ws-rs-fps').value) || null,
            custom_encoder_preset: document.getElementById('ws-rs-encoder-preset')?.value || null,
            srt_latency_ms: parseInt(document.getElementById('ws-rs-srt-latency')?.value) || null,
        };
        if (!isEdit) body.managed_stream_id = slot;
        if (captionsPart) Object.assign(body, window.ovRestreamCaptions.fields(captionsPart, platform));
        const keepTitle = document.getElementById('ws-rs-keep-title');
        if (keepTitle) body.keep_title = keepTitle.checked;
        // Passphrase: blank keeps the saved one; the checkbox removes it; text replaces it.
        const passEl = document.getElementById('ws-rs-srt-passphrase');
        if (document.getElementById('ws-rs-srt-clear-pass')?.checked) body.srt_passphrase = '';
        else if (passEl && passEl.value) body.srt_passphrase = passEl.value;
        if (body.srt_passphrase && (body.srt_passphrase.length < 10 || body.srt_passphrase.length > 79)) {
            throw new Error('SRT passphrase must be 10–79 characters');
        }

        if (!body.stream_key) delete body.stream_key; // Keep the saved key.
        const url = isEdit ? `/restream/destinations/${existing.id}` : '/restream/destinations';
        const data = await api(url, { method: isEdit ? 'PUT' : 'POST', body });
        if (_wsState.selectedId === slot) {
            if (isEdit) {
                const idx = _wsRestreamDests.findIndex(d => d.id === existing.id);
                if (idx >= 0) _wsRestreamDests[idx] = data.destination;
            } else {
                _wsRestreamDests.push(data.destination);
            }
            _wsRenderRestreamList();
        }
        if (!recovery && overlay.isConnected) close();
        toast(isEdit ? 'Destination updated' : 'Destination added', 'success');
        if (recovery && typeof loadRestreamDestinations === 'function') {
            try {
                await loadRestreamDestinations();
                if (typeof pollRestreamStatus === 'function') await pollRestreamStatus();
            } finally {
                if (overlay.isConnected) close();
            }
        } else if (overlay.isConnected) close();
    };
    save.onclick = async () => {
        if (saving || _wsState.selectedId !== slot) return;
        const restoreFocus = holdFocus(save);
        saving = true;
        syncSave();
        _wsSetRestreamStatus('Saving…');
        try {
            await submit();
        } catch (err) {
            if (overlay.isConnected) _wsSetRestreamStatus(err?.message || 'Failed to save', 'error');
        } finally {
            saving = false;
            if (overlay.isConnected) {
                syncSave();
                if (restoreFocus() && !save.disabled) save.focus({ preventScroll: true });
            }
        }
    };
    (recovery ? field('ws-rs-name') : dialog).focus({ preventScroll: true });
    return true;
}

let _wsOAuthStatus = null; // { platform: { configured, connected, username, providesKey, ... } }
let _wsRestreamEditDestId = null; // the destination the edit form is changing, for Retry
const _wsRestreamLinkProof = {}; // platform → proof of a sign-in that came back in this page (restream-link-proof.js)
let _wsOAuthStatusFor; // the account _wsOAuthStatus was loaded for
let _wsOAuthStatusFeed = null; // keeps an older /oauth/status answer from replacing a newer one (restream-link-proof.js)

/** "Signed in as … at 14:02" for a sign-in that came back now; '' for a link saved earlier. */
function _wsFreshLinkLine(platform, st) {
    const L = window.OVRestreamLink;
    const p = L ? L.current(_wsRestreamLinkProof[platform], st, currentUser?.id) : null;
    if (!p) return '';
    const when = L.timeText(p);
    return `<p class="ws-rs-fresh" style="font-size:0.78rem;margin:6px 0 0;color:var(--success-text, var(--success))"><i class="fa-solid fa-circle-check"></i> Signed in${p.username ? ' as ' + esc(p.username) : ''}${when ? ' at ' + esc(when) : ''}.</p>`;
}

// ── Per-platform OAuth "Connect" (Twitch / YouTube / Kick) ──────────────
async function _wsLoadOAuthStatus() {
    const L = window.OVRestreamLink;
    if (!_wsOAuthStatusFeed && L && L.statusFeed) _wsOAuthStatusFeed = L.statusFeed();
    const ticket = _wsOAuthStatusFeed ? _wsOAuthStatusFeed.ask(currentUser?.id) : null;
    try {
        const data = await api('/restream/oauth/status');
        const taken = _wsOAuthStatusFeed ? _wsOAuthStatusFeed.take(ticket, data, currentUser?.id) : { statusFor: currentUser?.id ?? null };
        if (!taken) return _wsOAuthStatus; // an answer asked for later is already shown
        _wsOAuthStatus = {};
        (data.platforms || []).forEach(p => { _wsOAuthStatus[p.platform] = p; });
        _wsOAuthStatusFor = taken.statusFor;
    } catch (err) {
        _wsOAuthStatus = _wsOAuthStatus || {};
    }
    return _wsOAuthStatus;
}

/** Render the Connect box for the chosen platform inside #ws-rs-connect. */
function _wsRenderRestreamConnect(platform) {
    const box = document.getElementById('ws-rs-connect');
    if (!box) return;
    const supported = ['twitch', 'youtube', 'kick'];
    if (!platform || !supported.includes(platform)) { box.innerHTML = ''; box.style.display = 'none'; return; }
    box.style.display = '';

    const plat = _wsRestreamPlatforms[platform];
    const st = (_wsOAuthStatus && _wsOAuthStatus[platform]) || null;
    const providesKey = st ? st.providesKey : (platform !== 'kick');

    // Status not loaded yet — show a light placeholder
    if (!st) {
        box.innerHTML = `<div style="background:rgba(255,255,255,0.04);border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin:0 0 12px">
            <p class="muted" style="font-size:0.78rem;margin:0"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Checking ${esc(plat.name)} connection…</p></div>`;
        return;
    }

    const editDest = _wsRestreamEditDestId != null ? (_wsRestreamDests || []).find(d => Number(d.id) === Number(_wsRestreamEditDestId)) : null;
    const linkedPending = !!(st.connected && platform === 'youtube' && editDest && editDest.connection_id != null && !editDest.has_key);
    if (linkedPending) {
        box.innerHTML = `
        <div style="background:rgba(255,193,7,0.1);border:1px solid rgba(255,193,7,0.4);border-radius:8px;padding:10px 12px;margin:0 0 12px">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span style="color:${plat.color};font-weight:600"><i class="${plat.icon}"></i> Linked${st.username ? ' as ' + esc(st.username) : ''}</span>
                <span style="flex:1"></span>
                <button class="btn btn-small btn-primary" type="button" onclick="_wsRetryPlatform('${platform}', ${Number(_wsRestreamEditDestId) || 'null'})" title="Fetch the stream key again"><i class="fa-solid fa-rotate-right"></i> Retry</button>
                <button class="btn btn-small btn-outline" type="button" onclick="_wsConnectPlatform('${platform}')"><i class="fa-solid fa-right-to-bracket"></i> Sign in again</button>
                <button class="btn btn-small btn-outline" type="button" style="color:var(--danger-text, var(--danger))" onclick="_wsDisconnectPlatform('${platform}')"><i class="fa-solid fa-link-slash"></i> Disconnect</button>
            </div>
            ${_wsFreshLinkLine(platform, st)}
            <p class="muted" style="font-size:0.78rem;margin:6px 0 0">${esc(st.live_message || (st.live_status === 'not_enabled' ? 'Linked. YouTube has not enabled live streaming on this channel yet: turn it on at youtube.com/features (it can take up to 24 hours), then press Retry' : 'Linked. Press Retry to fetch the stream key.'))}</p>
        </div>`;
        return;
    }

    if (st.connected) {
        // A link saved earlier says "Linked"; only a sign-in that came back in this page says when it happened.
        const fresh = _wsFreshLinkLine(platform, st);
        box.innerHTML = `
        <div style="background:rgba(83,252,24,0.08);border:1px solid rgba(83,252,24,0.35);border-radius:8px;padding:10px 12px;margin:0 0 12px">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span style="color:${plat.color};font-weight:600"><i class="${plat.icon}"></i> Linked${st.username ? ' as ' + esc(st.username) : ''}</span>
                <span style="flex:1"></span>
                <button class="btn btn-small btn-outline" type="button" onclick="_wsConnectPlatform('${platform}')"><i class="fa-solid fa-right-to-bracket"></i> Sign in again</button>
                <button class="btn btn-small btn-outline" type="button" style="color:var(--danger-text, var(--danger))" onclick="_wsDisconnectPlatform('${platform}')"><i class="fa-solid fa-link-slash"></i> Disconnect</button>
            </div>
            ${fresh || '<p class="muted ws-rs-earlier" style="font-size:0.75rem;margin:6px 0 0">Linked before. Sign in again to check it still works.</p>'}
            <p class="muted" style="font-size:0.75rem;margin:6px 0 0">${providesKey
                ? 'Your ingest URL &amp; stream key are filled in automatically — just save.'
                : 'Account linked for chat &amp; viewer counts. Kick doesn’t expose stream keys via API, so paste your key below.'}</p>
        </div>`;
        return;
    }

    if (st.configured) {
        box.innerHTML = `
        <div style="background:rgba(74,158,255,0.08);border:1px solid rgba(74,158,255,0.3);border-radius:8px;padding:12px;margin:0 0 12px;text-align:center">
            <button class="btn btn-primary" type="button" style="background:${plat.color};border-color:${plat.color};width:100%;justify-content:center" onclick="_wsConnectPlatform('${platform}')">
                <i class="${plat.icon}"></i> Connect ${esc(plat.name)}
            </button>
            <p class="muted" style="font-size:0.75rem;margin:8px 0 0">${providesKey
                ? `One click to link your ${esc(plat.name)} account — we’ll fetch your ingest URL and stream key for you.`
                : `Link your ${esc(plat.name)} account for chat &amp; viewer counts. You’ll still paste your stream key below (Kick doesn’t share it via API).`}</p>
        </div>`;
        return;
    }

    // Configured=false → admin hasn't set up OAuth creds for this platform
    box.innerHTML = `
    <div style="background:rgba(255,255,255,0.04);border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin:0 0 12px">
        <p class="muted" style="font-size:0.78rem;margin:0"><i class="fa-solid fa-circle-info"></i> One-click connect for ${esc(plat.name)} isn’t enabled yet. Enter your server URL &amp; stream key manually below.</p>
    </div>`;
}

/** Open the OAuth popup and finish setup when it reports back. */
function _wsConnectPlatform(platform, scope) {
    const slot = _wsState.selectedId;
    // scope: one more permission a switched-on field needs (Keep title); the link keeps working without it.
    const url = `/api/restream/oauth/${platform}/start?managed_stream_id=${encodeURIComponent(slot)}${scope ? `&scope=${encodeURIComponent(scope)}` : ''}`;
    const w = 620, h = 800;
    const left = window.screenX + Math.max(0, (window.outerWidth - w) / 2);
    const top = window.screenY + Math.max(0, (window.outerHeight - h) / 2);
    const popup = window.open(url, 'restream_oauth', `width=${w},height=${h},left=${left},top=${top}`);
    const connectBox = document.getElementById('ws-rs-connect');
    const showError = (message) => {
        if (connectBox?.isConnected && document.getElementById('ws-rs-platform').value === platform) {
            _wsSetRestreamStatus(message, 'error');
        }
    };
    if (!popup) { showError('Allow popups to connect your account.'); return; }

    // Snapshot the current connection so only this sign-in's answer finishes it (an already linked account,
    // or an earlier window's late answer, never counts as a new sign-in).
    const L = window.OVRestreamLink;
    const startState = (_wsOAuthStatus && _wsOAuthStatus[platform]) || {};
    const startConnected = !!startState.connected;
    const startUsername = startState.username || '';
    const attempt = L ? L.start({ platform, ...startState }, currentUser?.id, _wsOAuthStatusFor ?? null) : null;
    delete _wsRestreamLinkProof[platform];

    // Show a live "connecting…" hint in the connect container.
    const box = document.getElementById('ws-rs-connect');
    if (box && !document.getElementById('ws-rs-connecting')) {
        box.insertAdjacentHTML('afterbegin',
            `<div id="ws-rs-connecting" style="text-align:center;padding:6px 0;color:var(--text-secondary);font-size:0.8rem"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Waiting for authorization…</div>`);
    }

    let finished = false;
    let pollTimer = null;
    let polls = 0;
    let bc = null;

    const cleanup = () => {
        try { window.removeEventListener('message', onMsg); } catch { /* */ }
        try { window.removeEventListener('storage', onStorage); } catch { /* */ }
        try { if (bc) bc.close(); } catch { /* */ }
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        const hint = document.getElementById('ws-rs-connecting');
        if (hint) hint.remove();
    };

    // Update the open form's connect container in place (and reload destinations),
    // then reopen it in edit mode bound to the freshly-provisioned destination so
    // the "Connected" state + auto-filled key show without a manual close/reopen.
    const finalize = async (payload, polled = null) => {
        if (finished) return;
        const verdict = payload && L ? L.fromCallback(attempt, payload) : null;
        if (verdict && verdict.kind === 'stale') return; // an earlier window's answer: keep waiting for this one
        finished = true;
        cleanup();
        const proof = (verdict && verdict.proof) || polled;
        if (proof) _wsRestreamLinkProof[platform] = proof;
        if (payload && payload.ok === false) {
            showError(payload.error || 'Connection failed');
            _wsRenderRestreamConnect(document.getElementById('ws-rs-platform')?.value);
            return;
        }
        await _wsLoadOAuthStatus();
        await _wsLoadRestreamDests(_wsState.selectedId);
        const dest = _wsRestreamDests.find(x => x.platform === platform);
        const oauthNow = _wsOAuthStatus?.[platform] || {};
        if ((payload && payload.live_status === 'not_enabled') || oauthNow.live_status === 'not_enabled') {
            const msg = (payload && payload.notice) || oauthNow.live_message || 'Linked. YouTube has not enabled live streaming on this channel yet: turn it on at youtube.com/features (it can take up to 24 hours), then press Retry';
            document.querySelectorAll('.bc-ws-confirm-overlay').forEach(o => o.remove());
            toast(msg, 'info');
            _wsRenderRestreamConnect(document.getElementById('ws-rs-platform')?.value || platform);
            return;
        }
        const uname = (payload && payload.username) || oauthNow.username || '';
        const needsKey = payload ? payload.needsManualKey : !!(dest && !dest.stream_key);
        document.querySelectorAll('.bc-ws-confirm-overlay').forEach(o => o.remove());
        toast(`Signed in to ${platform}${uname ? ' as ' + uname : ''}${needsKey ? ' — add your stream key to finish' : ''}`, needsKey ? 'info' : 'success');
        if (dest) _wsShowRestreamForm(dest);
        else _wsRenderRestreamConnect(platform);
    };

    // 1) postMessage (works when the popup keeps its opener reference)
    const onMsg = (e) => {
        if (e.origin !== window.location.origin) return;
        const d = e.data;
        if (!d || d.type !== 'restream-oauth' || d.platform !== platform) return;
        finalize(d);
    };
    const onStorage = (e) => {
        if (e.key !== 'restream-oauth' || !e.newValue) return;
        try { const d = JSON.parse(e.newValue); if (d && d.type === 'restream-oauth' && d.platform === platform) finalize(d); } catch { /* ignore */ }
    };
    window.addEventListener('message', onMsg);
    window.addEventListener('storage', onStorage);

    // 2) BroadcastChannel (survives COOP severing window.opener on cross-origin nav)
    try {
        bc = new BroadcastChannel('restream-oauth');
        bc.onmessage = (e) => {
            const d = e.data;
            if (d && d.type === 'restream-oauth' && d.platform === platform) finalize(d);
        };
    } catch { bc = null; }

    // 3) Polling fallback — the guaranteed path: re-check server status on a timer.
    pollTimer = setInterval(async () => {
        polls++;
        let nowConnected = false, uname = '', st = null;
        try {
            await _wsLoadOAuthStatus();
            st = _wsOAuthStatus && _wsOAuthStatus[platform];
            if (st && st.connected) { nowConnected = true; uname = st.username || ''; }
        } catch { /* keep polling */ }
        if (finished) return;
        // Finalize only on a genuine change: a newer sign-in (its generation went up), or, from a server that
        // reports no generation, a newly connected or different account.
        const polled = L && st ? L.fromPoll(attempt, { platform, ...st }) : null;
        if (polled) { finalize(null, polled); return; }
        if (nowConnected && (!L || attempt.unknown || st.generation == null) && (!startConnected || uname !== startUsername)) {
            finalize(null);
            return;
        }
        // Popup closed without a new connection (cancel or an error the message channels missed) → stop waiting and say so.
        if (popup && popup.closed && polls >= 2 && !finished) { cleanup(); finished = true; showError('The sign-in window closed before it finished. Try again.'); return; }
        if (polls >= 120 && !finished) { cleanup(); finished = true; showError('The sign-in window timed out. Try again.'); } // ~4 min safety cap
    }, 2000);
}

/** Re-run the linked account's stream-key fetch without a new login (e.g. after enabling YouTube live streaming). */
async function _wsRetryPlatform(platform, destId = null) {
    const status = document.getElementById('ws-rs-status');
    try {
        const r = await api(`/restream/oauth/${platform}/retry`, { method: 'POST', body: destId != null ? { destination_id: destId } : {} });
        await _wsLoadOAuthStatus();
        await _wsLoadRestreamDests(_wsState.selectedId);
        const sel = document.getElementById('ws-rs-platform')?.value;
        if (sel) _wsRenderRestreamConnect(sel);
        if (r && r.live_status === 'not_enabled') {
            toast(r.notice || r.message || 'Linked. YouTube has not enabled live streaming on this channel yet: turn it on at youtube.com/features (it can take up to 24 hours), then press Retry', 'info');
            return;
        }
        const dest = destId ? _wsRestreamDests.find(x => Number(x.id) === Number(destId)) : _wsRestreamDests.find(x => x.platform === platform);
        if (dest && document.querySelector('.bc-ws-confirm-overlay')) _wsShowRestreamForm(dest);
        toast(`${platform === 'youtube' ? 'YouTube' : platform} stream key updated`, 'success');
    } catch (err) {
        const message = err?.message || 'Could not fetch the stream key';
        if (status?.isConnected) _wsSetRestreamStatus(message, 'error');
        else if (!status) toast(message, 'error');
    }
}

async function _wsDisconnectPlatform(platform) {
    const status = document.getElementById('ws-rs-status');
    try {
        await api(`/restream/oauth/${platform}/connection`, { method: 'DELETE' });
        await _wsLoadOAuthStatus();
        _wsRenderRestreamConnect(document.getElementById('ws-rs-platform')?.value);
        toast(`Disconnected ${platform}`, 'success');
    } catch (err) {
        const message = err?.message || 'Failed to disconnect';
        if (status?.isConnected) _wsSetRestreamStatus(message, 'error');
        else if (!status) toast(message, 'error');
    }
}

function _wsRestreamPlatformChanged() {
    const platform = document.getElementById('ws-rs-platform')?.value;
    const urlInput = document.getElementById('ws-rs-server-url');
    const nameInput = document.getElementById('ws-rs-name');
    if (!platform) return;
    const plat = _wsRestreamPlatforms[platform];

    // Render the per-platform "Connect" (OAuth) UI
    _wsRenderRestreamConnect(platform);

    if (plat && urlInput && !urlInput.value) {
        urlInput.value = plat.defaultUrl || '';
    }
    if (plat && nameInput && !nameInput.value) {
        nameInput.value = plat.name;
    }
}

function _wsCopyOverlayUrl() {
    const input = document.getElementById('bc-ws-overlay-url');
    if (!input || !input.value) return;
    copyWords(input.value).then((ok) => { if (ok) toast('Overlay URL copied!', 'success'); else prompt('Copy manually:', input.value); });
}

function _wsPreviewOverlay() {
    const input = document.getElementById('bc-ws-overlay-url');
    if (!input || !input.value) return;
    window.open(input.value, '_blank', 'noopener');
}

/* ── One chat everywhere, and your accounts connected once (the Restreams fold) ──────────────
 * One quiet part under the places, closed to one line until it is opened. It holds Chat's "One chat everywhere"
 * (/api/chat/one-chat; Chat's CHAT_OPENRE_OUT) and the person's Twitch, Kick and YouTube on OpenRestream
 * (/api/restream/accounts; its OPENRE_ACCOUNTS). A part whose switch is off on its server is not drawn at all. With
 * both off there is no part, and the tab is as it was. Connect goes to the platform's sign-in through OpenRestream and
 * comes back to this tab (?restreams=accounts). While this browser is live it opens a new tab, so the stream goes on. */
const _GL_ONE_ICONS = { twitch: 'fa-brands fa-twitch', kick: 'fa-brands fa-kick', youtube: 'fa-brands fa-youtube' };
let _glOneSeq = 0;      // the newest read
// One lane per switch (on, anons): a switch's saves go one after the other, so its last answer is what the server has;
// the two never wait on each other (Chat keeps them apart), so a slow answer for one does not hold the other back.
const _glOneLanes = {};
let _glOneBusy = 0;     // saves not answered yet, either switch
let _glOneMissed = false;   // one failed: once every save is answered, read what the server has
let _glOneAway = false;
let _glOneBanOff = false;   // Chat said Ban once is not on for OpenVibe yet: not drawn again on this page
const _glOne = { chat: null, accounts: null, title: null, post: null, places: null };

function _glOneEl(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'text') n.textContent = v;
        else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
        else if (k in n && typeof v !== 'string') n[k] = v;
        else n.setAttribute(k, v === true ? '' : v);
    }
    n.append(...kids.filter(Boolean));
    return n;
}

async function _glOneDraw() {
    const seq = ++_glOneSeq;
    const [chat, accounts, title, post, places] = await Promise.all([
        api('/chat/one-chat').catch(() => null),
        api('/restream/accounts').then((r) => (r && Array.isArray(r.accounts) && r.accounts.length ? r.accounts : null)).catch(() => null),
        api('/restream/one-title').then((r) => (r && r.one_title) || null).catch(() => null),
        api('/restream/live-post').then((r) => (r && r.live_post && r.live_post.places ? r.live_post : null)).catch(() => null),
        _glOnePlacesRead(),
    ]);
    if (seq !== _glOneSeq) return;
    if (!_glOneTitleSaving) _glOneTitleSeq++;   // a title read begun before this one draws nothing (a save under way keeps its answer)
    // It writes as the connected accounts: for a person who has no such part (their restreams still run on Live) there is
    // nothing it could do, so it is not offered.
    // Chat's answer holds One chat (while Chat has it on) and Ban once (while its answer has the field).
    _glOne.chat = accounts && chat && (chat.available === true || typeof chat.ban_once === 'boolean') ? chat : null;
    _glOne.accounts = accounts;
    _glOne.title = accounts ? (_glOneTitleSaving ? _glOne.title : title) : null;   // beside the accounts only; a save under way draws its own answer
    _glOne.post = post;
    _glOne.places = places;
    _glOneRender();
    _glPostRender();
    _glOneCameBack();
}

function _glOneRender() {
    const add = document.getElementById('ws-add-restream-destination');
    let box = document.getElementById('gl-one');
    const { accounts } = _glOne;
    const shown = _glOne.chat && _glOneShown(_glOne.chat);
    const chat = shown && shown.available === true ? shown : null;
    const ban = shown && !_glOneBanOff && typeof shown.ban_once === 'boolean' ? shown : null;
    if (!add || !accounts) { if (box) box.remove(); return; }
    if (!box) {
        box = _glOneEl('details', { id: 'gl-one', class: 'gl-one' });
        add.after(box);
    }
    const sum = [];
    if (chat) sum.push(chat.on ? 'One chat on' : 'One chat off');
    if (accounts) sum.push(`${accounts.filter((a) => a.state === 'connected').length} of ${accounts.length} connected`);
    if (accounts && _glOne.title && _glOne.title.on) sum.push('One title on');
    if (ban && ban.ban_once) sum.push('Ban once on');
    const title = chat && accounts ? 'One chat and your accounts' : (chat ? 'One chat everywhere' : 'Your accounts');
    box.replaceChildren(
        _glOneEl('summary', {}, _glOneEl('span', { class: 'gl-one-t', text: title }), _glOneEl('small', { class: 'gl-one-v', text: sum.join(' · ') }),
            _glOneEl('i', { class: 'fa-solid fa-chevron-down gl-one-chev', 'aria-hidden': 'true' })),
        _glOneEl('div', { class: 'gl-one-body' }, _glOneAccounts(accounts), chat ? _glOneChat(chat, accounts) : null,
            _glOne.title ? _glOneTitle(_glOne.title) : null, ban ? _glOneBan(ban) : null),
    );
}

// What the server answered, with a switch still being saved shown as pressed (and not pressable again until answered).
function _glOneShown(chat) {
    const shown = { ...chat };
    for (const [field, lane] of Object.entries(_glOneLanes)) if (lane.busy) shown[field] = lane.want;
    return shown;
}

function _glOneSwitch(id, title, line, checked, onchange, disabled) {
    return _glOneEl('label', { class: 'ovk-set-row ovk-set-switch' },
        _glOneEl('span', { class: 'ovk-set-text' }, _glOneEl('b', { text: title }), _glOneEl('small', { text: line })),
        _glOneEl('input', { type: 'checkbox', class: 'ovk-switch', id, role: 'switch', checked: !!checked, onchange, disabled: !!disabled }));
}

function _glOneChat(chat, accounts) {
    const part = _glOneEl('div', { class: 'gl-one-chat', role: 'group', 'aria-label': 'One chat everywhere' },
        _glOneSwitch('gl-one-on', 'One chat everywhere', 'What people say in your chat here also shows in your Twitch, Kick and YouTube chats, with their name.',
            chat.on, (e) => _glOneSave({ on: e.target.checked }, e.target), _glOneLanes.on && _glOneLanes.on.busy));
    if (chat.on) part.append(_glOneSwitch('gl-one-anons', 'Anons count too', 'Lines from people without an account go out as well.',
        chat.anons !== false, (e) => _glOneSave({ anons: e.target.checked }, e.target), _glOneLanes.anons && _glOneLanes.anons.busy));
    if (accounts) {
        const names = accounts.filter((a) => a.state === 'connected' && (a.can || []).includes('chat')).map((a) => a.name);
        const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
        part.append(_glOneEl('p', { class: 'gl-one-where', text: list ? `It writes to ${list} now.`
            : 'It writes nowhere yet. Connect an account above and allow chat.' }));
    }
    if (chat.on && _glOne.places) part.append(_glOnePlaces(_glOne.places.places));
    return part;
}

/** Ban once (Chat's ban_once, beside One chat in /api/chat/one-chat): its own switch, in its own lane. Off by default. */
function _glOneBan(chat) {
    return _glOneEl('div', { class: 'gl-one-ban', role: 'group', 'aria-label': 'Ban once' },
        _glOneSwitch('gl-one-ban', 'Ban once', 'A ban or time-out in your chat here also counts on your Twitch and Kick.',
            chat.ban_once === true, (e) => _glOneSave({ ban_once: e.target.checked }, e.target), _glOneLanes.ban_once && _glOneLanes.ban_once.busy));
}

/* ── Also in (/api/restream/chat-places, server/openre/chat-places.js): a Discord channel and a Telegram group the one
 * chat writes in too, one quiet row each under One chat everywhere, only while OpenRestream answers for them. The pasted
 * secret is a password field, sent once and then cleared: the row shows the place's name and the secret's last 4. */
const _GL_ONE_PLACES = {
    discord: { name: 'Discord', icon: 'fa-brands fa-discord', secret: 'Webhook address', steps: [
        'In Discord, open the channel\'s settings, then Integrations.',
        'Press New Webhook.',
        'Press Copy Webhook URL and paste it here.'] },
    telegram: { name: 'Telegram', icon: 'fa-brands fa-telegram', secret: 'Bot token', room: true, steps: [
        'In Telegram, open @BotFather, send /newbot and copy the token it gives you.',
        'Add your new bot to the group.',
        'In @BotFather send /mybots, pick the bot, then Bot Settings, Group Privacy, Turn off.'] },
};
const _glOnePlaceOpen = new Set();   // the rows whose setup is open, kept across redraws
const _glOnePlaceSaid = {};          // place id → { ok, said }: what its last test line came back with

async function _glOnePlacesRead() {
    const slot = typeof _wsState !== 'undefined' && _wsState.selectedId;
    if (!slot) return null;
    const r = await api(`/restream/chat-places?managed_stream_id=${encodeURIComponent(slot)}`).catch(() => null);
    return r && r.chat_places && Array.isArray(r.chat_places.places) ? r.chat_places : null;
}

function _glOnePlaces(places) {
    return _glOneEl('div', { class: 'gl-one-also' }, _glOneEl('p', { class: 'gl-one-also-t', text: 'Also in' }),
        _glOneEl('ul', { class: 'gl-one-accts', 'aria-label': 'Also in' },
            ...Object.keys(_GL_ONE_PLACES).map((platform) => _glOnePlace(platform, places.find((p) => p.platform === platform) || null))));
}

function _glOnePlace(platform, p) {
    const k = _GL_ONE_PLACES[platform];
    const state = !p ? 'Not added' : [p.name !== k.name ? p.name : '', p.hint ? `ends in ${p.hint}` : ''].filter(Boolean).join(' · ') || 'Saved';
    const li = _glOneEl('li', { class: `gl-one-acct gl-one-place is-${p ? p.state : 'none'}`, 'data-platform': platform },
        _glOneEl('span', { class: 'gl-one-acct-name' }, _glOneEl('i', { class: k.icon, 'aria-hidden': 'true' }), ` ${k.name}`),
        _glOneEl('span', { class: 'gl-one-acct-state', text: state }));
    const open = !p ? _glOnePlaceOpen.has(platform) : p.state === 'connect_again';
    if (!p) li.append(_glOneEl('button', { type: 'button', class: 'btn btn-small btn-outline gl-one-off', id: `gl-one-place-add-${platform}`, text: 'Set up',
        'aria-expanded': String(open), 'aria-label': `Set up ${k.name}`, onclick: () => { _glOnePlaceOpen[open ? 'delete' : 'add'](platform); _glOnePlacesDrawn(`gl-one-place-add-${platform}`); } }));
    if (p && p.message) li.append(_glOneEl('p', { class: 'gl-one-line gl-one-place-full', text: p.message }));
    if (open) li.append(_glOnePlaceForm(platform, p));
    if (!p) return li;
    const said = _glOnePlaceSaid[p.id];
    li.append(_glOneSwitch(`gl-one-place-on-${platform}`, `Write in ${k.name}`, 'Lines from your chat go there too.', p.on,
        (e) => _glOnePlaceCall(platform, 'PATCH', p.id, { on: e.target.checked }, e.target)),
    _glOneEl('span', { class: 'gl-one-place-acts gl-one-place-full' },
        _glOneEl('button', { type: 'button', class: 'btn btn-small btn-outline gl-one-off', id: `gl-one-place-test-${platform}`, text: 'Send a test line',
            onclick: (e) => _glOnePlaceCall(platform, 'POST', `${p.id}/test`, undefined, e.currentTarget) }),
        _glOneEl('button', { type: 'button', class: 'btn btn-small btn-outline gl-one-off', text: 'Remove', 'aria-label': `Remove ${k.name}`,
            onclick: (e) => _glOnePlaceRemove(platform, p, e.currentTarget) })),
    _glOneEl('p', { class: `gl-one-line gl-one-place-full gl-one-place-said${said && !said.ok ? ' is-not' : ''}`, role: 'status', text: said ? said.said : '' }));
    return li;
}

function _glOnePlaceForm(platform, p) {
    const k = _GL_ONE_PLACES[platform];
    const field = (label, input) => _glOneEl('label', { class: 'gl-post-field' }, label, input);
    const form = _glOneEl('form', { class: 'gl-one-place-form gl-one-place-full', novalidate: true,
        onsubmit: (e) => { e.preventDefault(); _glOnePlaceSave(platform, p, e.currentTarget); } },
    _glOneEl('ol', { class: 'gl-one-line gl-one-steps' }, ...k.steps.map((t) => _glOneEl('li', { text: t }))),
    field(k.secret, _glOneEl('input', { type: 'password', name: 'secret', id: `gl-one-place-secret-${platform}`, class: 'form-input form-input-sm',
        autocomplete: 'off', spellcheck: 'false', required: true })));
    if (k.room && !p) form.append(field('Group', _glOneEl('input', { type: 'text', name: 'room', class: 'form-input form-input-sm',
        placeholder: '@yourgroup or -1001234567890', autocomplete: 'off', spellcheck: 'false', maxlength: '80' })));
    form.append(_glOneEl('button', { type: 'submit', class: 'btn btn-small btn-primary gl-one-go', text: 'Save' }));
    return form;
}

async function _glOnePlaceSave(platform, p, form) {
    const secret = form.elements.secret.value.trim();
    if (!secret) { form.elements.secret.focus(); return; }
    form.elements.secret.value = '';   // sent once, never kept on the page
    const body = p ? { secret } : { managed_stream_id: _wsState.selectedId, platform, secret, ...(form.elements.room ? { room: form.elements.room.value.trim() } : {}) };
    await _glOnePlaceCall(platform, p ? 'PATCH' : 'POST', p ? p.id : '', body, form.querySelector('button[type="submit"]'));
}

/** One change of a place there; what it has now is drawn, the focus back where it was. */
async function _glOnePlaceCall(platform, method, tail, body, control) {
    control.disabled = true;
    try {
        const r = await api(`/restream/chat-places${tail ? `/${tail}` : ''}`, { method, body });
        if (r && r.said) { _glOnePlaceSaid[r.place ? r.place.id : tail.split('/')[0]] = { ok: r.ok === true, said: r.said }; if (r.ok) toast('The test line went.', 'success'); }
        if (r && r.place) _glOnePlaceTake(r.place);
        if (method === 'POST' && !tail) { _glOnePlaceOpen.delete(platform); toast(`${_GL_ONE_PLACES[platform].name} is saved. Switch it on to write there.`, 'success'); }
    } catch (e) {
        toast((e && e.message) || 'Could not save that. Try again.', 'error');
        if (control.type === 'checkbox') control.checked = !control.checked;
        if (e && e.data && e.data.code === 'chat_places.off') _glOne.places = null;
        if (e && e.data && e.data.code === 'chat_places.gone') { _glOneDraw(); return; }
    } finally {
        control.disabled = false;
    }
    _glOnePlacesDrawn(control.id || `gl-one-place-test-${platform}`);
}

async function _glOnePlaceRemove(platform, p, button) {
    const name = _GL_ONE_PLACES[platform].name;
    if (!await _glOneAsk(`Remove ${name}?`, `Your chat stops writing in ${p.name}. You can set it up again later.`, 'Remove')) return;
    button.disabled = true;
    try {
        await api(`/restream/chat-places/${p.id}`, { method: 'DELETE' });
        if (_glOne.places) _glOne.places = { ..._glOne.places, places: _glOne.places.places.filter((x) => x.id !== p.id) };
        toast(`${name} is removed.`, 'success');
    } catch (e) {
        toast((e && e.message) || 'Could not remove it. Try again.', 'error');
        if (button.isConnected) button.disabled = false;
        return;
    }
    _glOnePlacesDrawn(`gl-one-place-add-${platform}`);
}

function _glOnePlaceTake(place) {
    _glOneSeq++;   // a read still under way may have been answered before this change
    if (!_glOne.places) return;
    const rest = _glOne.places.places.filter((x) => x.id !== place.id);
    _glOne.places = { ..._glOne.places, places: [...rest, place] };
}

function _glOnePlacesDrawn(focusId) {
    _glOneRender();
    const again = document.getElementById(focusId);
    if (again) again.focus();
    else { const box = document.getElementById('gl-one'); if (box) box.querySelector('summary').focus(); }
}

async function _glOneSave(body, input) {
    const field = Object.keys(body)[0];
    const lane = _glOneLanes[field] || (_glOneLanes[field] = { tail: Promise.resolve(), busy: 0, want: undefined });
    input.disabled = true;
    lane.busy++;
    lane.want = body[field];
    _glOneBusy++;
    const before = lane.tail;
    let over;
    lane.tail = new Promise((r) => { over = r; });
    await before;                  // this switch's save before it first
    try {
        const s = await api('/chat/one-chat', { method: 'PUT', body });
        // Only the field this save wrote: the other switch's value in this answer may be older than its own answer.
        if (s && (s.available === true || typeof s.ban_once === 'boolean')) _glOne.chat = { ...(_glOne.chat || s), available: s.available === true, [field]: s[field] };
        else if (body.on === false) _glOne.chat = null;
    } catch (e) {
        _glOneMissed = true;
        toast((e && e.message) || 'Could not save that. Try again.', 'error');
        const code = e && e.data && e.data.code;
        if (code === 'one_chat.off') _glOne.chat = _glOne.chat && typeof _glOne.chat.ban_once === 'boolean' ? { ..._glOne.chat, available: false } : null;
        if (code === 'one_chat.ban_once_off') _glOneBanOff = true;
    } finally {
        over();
        lane.busy--;
        _glOneBusy--;
        input.disabled = false;
    }
    _glOneSeq++;                         // a read still under way may have been answered before this save
    if (!_glOneBusy && _glOneMissed) {   // all answered and one failed: what the server really has
        _glOneMissed = false;
        _glOneDraw();
    }
    const box = document.getElementById('gl-one');
    const open = box ? box.open : false;
    _glOneRender();
    const again = document.getElementById('gl-one');
    if (again) { again.open = open; const same = document.getElementById(input.id); if (same) same.focus(); }
}

/* The rights an account is asked for: video always, then what each switch that is on needs there, never more. */
const _GL_ONE_NEEDS = [
    ['chat', (c) => c && c.available === true && c.on, ['twitch', 'kick', 'youtube'], 'write in your chat'],
    ['channel', () => !!(_glOneTitleSaving ? _glOneTitleSaving.on : _glOne.title && _glOne.title.on), ['twitch', 'kick'], 'change your title'],
    ['moderate', (c) => c && !_glOneBanOff && c.ban_once === true, ['twitch', 'kick'], 'ban or time out'],
];
const _glOneNeeds = (platform) => {
    const c = _glOne.chat && _glOneShown(_glOne.chat);
    return _GL_ONE_NEEDS.filter(([, on, where]) => where.includes(platform) && on(c));
};
/** Connected, but without a right a switch that is on needs: those rights, else []. Live's own connection is not asked. */
const _glOneLacks = (a) => (a.state !== 'connected' || a.from ? [] : _glOneNeeds(a.platform).filter(([right]) => !(a.can || []).includes(right)));

function _glOneConnectUrl(a) {
    const u = new URL(a.connect_url);
    // Asked again: the missing rights together with the ones it has.
    const had = ((_glOne.accounts || []).find((x) => x.platform === a.platform) || {}).can || [];
    u.searchParams.set('for', [...new Set(['video', ..._glOneNeeds(a.platform).map(([right]) => right), ...had])].join(','));
    u.searchParams.set('next', `${location.origin}/broadcast?restreams=accounts`);
    return u.toString();
}

/** Live from this browser: a Connect opens a new tab, so the stream goes on. */
const _glOneLive = () => typeof broadcastState !== 'undefined' && !!broadcastState.streams && broadcastState.streams.size > 0;
function _glOneGo(href, text, label, quiet = text !== 'Connect') {
    return _glOneEl('a', { class: `btn btn-small ${quiet ? 'btn-outline' : 'btn-primary'} gl-one-go`, href, text, 'aria-label': label,
        ...(_glOneLive() ? { target: '_blank', rel: 'noopener', onclick: () => { _glOneAway = true; } } : {}) });
}

function _glOneAccounts(accounts) {
    const list = _glOneEl('ul', { class: 'gl-one-accts', 'aria-label': 'Your accounts' });
    for (const a of accounts) {
        const lacks = _glOneLacks(a);
        const as = `Connected${a.login ? ` as ${a.login}` : ''}`;
        const state = a.state === 'connected' ? (lacks.length ? `${as}, but it may not ${lacks.map((n) => n[3]).join(' or ')} yet.` : as)
            : (a.state === 'connect_again' ? (a.message || 'It needs to be connected again.') : 'Not connected');
        const word = a.state === 'connect_again' || lacks.length ? 'Connect again' : 'Connect';
        const act = (a.state === 'connected' && !lacks.length) || !a.connect_url ? null : _glOneGo(_glOneConnectUrl(a), word, `${word} ${a.name}`);
        const off = a.state === 'connected' && !a.from ? _glOneEl('button', { type: 'button', class: 'btn btn-small btn-outline gl-one-off', text: 'Disconnect',
            'aria-label': `Disconnect ${a.name}`, onclick: (e) => _glOneDisconnect(a, e.currentTarget) }) : null;
        list.append(_glOneEl('li', { class: `gl-one-acct is-${a.state}${lacks.length ? ' is-lacks' : ''}`, 'data-platform': a.platform },
            _glOneEl('span', { class: 'gl-one-acct-name' }, _glOneEl('i', { class: _GL_ONE_ICONS[a.platform] || 'fa-solid fa-globe', 'aria-hidden': 'true' }), ` ${a.name}`),
            _glOneEl('span', { class: 'gl-one-acct-state', text: state }), act, off));
    }
    return _glOneEl('div', { class: 'gl-one-accounts' },
        _glOneEl('p', { class: 'gl-one-line', text: 'Connect each account once. Your places and your chat use it from then on.' }), list);
}

/** One question first, saying what stops; then OpenRestream forgets the account, and the part shows what it has now. */
async function _glOneDisconnect(a, button) {
    const stops = `Your places on ${a.name} stop getting their key from it, and ${['twitch', 'kick'].includes(a.platform) ? 'your chat, title and bans no longer reach it'
        : 'your chat no longer reaches it'}. You can connect it again later.`;
    if (!await _glOneAsk(`Disconnect ${a.name}?`, stops)) return;
    button.disabled = true;
    try {
        const r = await api(`/restream/accounts/${a.platform}`, { method: 'DELETE' });
        _glOneSeq++;   // a read still under way may have been answered before this change
        _glOne.accounts = r && Array.isArray(r.accounts) ? r.accounts
            : (_glOne.accounts || []).map((x) => (x.platform === a.platform ? { ...x, state: 'not_connected', login: null, can: [] } : x));
        toast(`${a.name} is disconnected.`, 'success');
    } catch (e) {
        toast((e && e.message) || 'Could not disconnect it. Try again.', 'error');
        if (button.isConnected) button.disabled = false;
        return;
    }
    _glOneRedraw();
}

function _glOneAsk(title, message, okLabel = 'Disconnect') {
    return typeof _wsConfirmAction === 'function' ? _wsConfirmAction(message, { title, okLabel }) : Promise.resolve(confirm(`${title} ${message}`));
}

/** Drawn again as it is, kept open or closed; the focus on its summary, for the button it was on is gone. */
function _glOneRedraw() {
    const box = document.getElementById('gl-one');
    const open = box ? box.open : false;
    _glOneRender();
    _glPostRender();
    const again = document.getElementById('gl-one');
    if (again) { again.open = open; again.querySelector('summary').focus(); }
}

/* One title everywhere (/api/restream/one-title, server/openre/one-title.js): the person's switch, and what each
 * platform said about the last title or category sent there. */
let _glOneTitleSeq = 0;
let _glOneTitleTimer = null;
// A save not answered yet ({ on }): like One chat's switches, it shows as pressed and cannot be pressed again, and a
// read of the whole part meanwhile neither draws the older state nor drops the save's answer.
let _glOneTitleSaving = null;
function _glOneTitle(t) {
    const names = (t.platforms || []).join(' and ');
    const part = _glOneEl('div', { class: 'gl-one-title', role: 'group', 'aria-label': 'One title everywhere' },
        _glOneSwitch('gl-one-title-on', 'One title everywhere', `The title and category you set here also go to ${names}, just as you wrote them. Keep title rests there while this is on.`,
            _glOneTitleSaving ? _glOneTitleSaving.on : t.on, (e) => _glOneTitleSave(e.target), !!_glOneTitleSaving));
    if (t.on && t.away) part.append(_glOneEl('p', { class: 'gl-one-line', text: `${names} cannot be reached just now. The next change tries again.` }));
    const said = t.on && t.last && Array.isArray(t.last.platforms) ? t.last.platforms : [];
    if (!said.length) return part;
    const list = _glOneEl('ul', { class: 'gl-one-said', 'aria-label': 'What each platform said', 'aria-live': 'polite' });
    for (const p of said) {
        const ok = p.state === 'set' || p.state === 'unchanged';
        const go = p.connect_url ? _glOneEl('a', { class: 'btn btn-small btn-outline gl-one-said-go', href: _glOneConnectUrl(p),
            text: 'Connect again', 'aria-label': `Connect ${p.name} again`, ...(_glOneLive() ? { target: '_blank', rel: 'noopener', onclick: () => { _glOneAway = true; } } : {}) }) : null;
        // Unsure of the name: the up to 5 of its own categories it offered, one press each.
        const pick = Array.isArray(p.choices) && p.choices.length ? _glOneEl('div', { class: 'gl-one-pick', role: 'group', 'aria-label': `${p.name}'s own categories` },
            ...p.choices.map((c) => _glOneEl('button', { type: 'button', class: 'btn btn-small btn-outline gl-one-pick-btn', text: c.name,
                'aria-label': `Use ${c.name} on ${p.name}`, onclick: (e) => _glOneTitlePick(p, c, e.currentTarget) }))) : null;
        list.append(_glOneEl('li', { class: `gl-one-said-row ${ok && !pick ? 'is-ok' : 'is-not'}`, 'data-platform': p.platform },
            _glOneEl('i', { class: `${_GL_ONE_ICONS[p.platform] || 'fa-solid fa-globe'} gl-one-said-mark`, 'aria-hidden': 'true' }),
            _glOneEl('span', { class: 'gl-one-said-text', text: p.message }), go, pick));
    }
    part.append(list);
    return part;
}

async function _glOneTitleRead() {
    if (_glOneTitleSaving) return;   // the save's answer says it
    const seq = ++_glOneTitleSeq;
    const r = await api('/restream/one-title').catch(() => null);
    if (seq !== _glOneTitleSeq || !_glOne.accounts) return;
    _glOne.title = (r && r.one_title) || null;
    const box = document.getElementById('gl-one');
    const open = box ? box.open : false;
    _glOneRender();
    const again = document.getElementById('gl-one');
    if (again) again.open = open;
}

/** After the slot is saved: what the platforms said comes a moment later. */
function _glOneTitleAfterSave() {
    if (!_glOne.title || !_glOne.title.on) return;
    clearTimeout(_glOneTitleTimer);
    _glOneTitleTimer = setTimeout(_glOneTitleRead, 2500);
}

async function _glOneTitleSave(input) {
    input.disabled = true;
    const on = input.checked;
    _glOneTitleSaving = { on };
    const seq = ++_glOneTitleSeq;   // an older answer draws nothing
    _glOneSeq++;                    // nor does a read of the whole part begun before this save
    try {
        const r = await api('/restream/one-title', { method: 'PUT', body: { on } });
        if (seq === _glOneTitleSeq) _glOne.title = (r && r.one_title) || null;
    } catch (e) {
        input.checked = !on;
        toast((e && e.message) || 'Could not save that. Try again.', 'error');
        if (seq === _glOneTitleSeq && e && e.data && e.data.code === 'one_title.off') _glOne.title = null;
    } finally {
        _glOneTitleSaving = null;
        input.disabled = false;
    }
    if (seq !== _glOneTitleSeq) return;
    const box = document.getElementById('gl-one');
    const open = box ? box.open : false;
    _glOneRender();
    const again = document.getElementById('gl-one');
    if (again) { again.open = open; const same = document.getElementById(input.id); if (same) same.focus(); }
}

/** One of a platform's own categories, picked under its row: it goes to that platform alone, and its row says so. */
async function _glOneTitlePick(p, c, button) {
    const group = button.closest('.gl-one-pick');
    for (const b of group.querySelectorAll('button')) b.disabled = true;
    const seq = ++_glOneTitleSeq;   // a read begun before this draws nothing
    _glOneSeq++;                    // nor does a read of the whole part
    let r = null;
    try {
        r = await api('/restream/one-title/category', { method: 'PUT', body: { platform: p.platform, id: c.id } });
    } catch (e) {
        toast((e && e.message) || 'Could not save that. Try again.', 'error');
        // Its choices are gone (a newer change came): what the platforms said now.
        if (seq === _glOneTitleSeq && e && e.data && e.data.code === 'one_title.no_choice') r = await api('/restream/one-title').catch(() => null);
    }
    if (seq !== _glOneTitleSeq) return;
    if (!r || !r.one_title) { if (group.isConnected) for (const b of group.querySelectorAll('button')) b.disabled = false; return; }
    _glOne.title = r.one_title;
    const box = document.getElementById('gl-one');
    const open = box ? box.open : false;
    _glOneRender();
    const again = document.getElementById('gl-one');
    if (!again) return;
    again.open = open;
    const row = again.querySelector(`.gl-one-said-row[data-platform="${p.platform}"]`);
    if (row) { row.tabIndex = -1; row.focus(); }
}

/** Back from a platform's sign-in: this tab opened on the part, and one word about how it went. */
function _glOneCameBack() {
    const q = new URLSearchParams(location.search);
    const which = q.get('restreams');
    if (which !== 'accounts' && which !== 'post') return;
    const platform = q.get('connected');
    const cancelled = q.get('connect') === 'cancelled';
    ['restreams', 'connected', 'connect'].forEach((k) => q.delete(k));
    history.replaceState(history.state, '', `${location.pathname}${q.toString() ? `?${q}` : ''}${location.hash}`);
    const box = document.getElementById(which === 'post' ? 'gl-post' : 'gl-one');
    if (!box) return;
    _glOpenFold('bc-ws-restream-details');
    box.open = true;
    const a = which === 'post' ? ((_glOne.post && _glOne.post.places) || []).find((x) => x.place === platform)
        : (_glOne.accounts || []).find((x) => x.platform === platform);
    if (a) toast(which === 'post' ? `${a.name} is connected. Switch it on to post there.` : `${a.name} is connected.`, 'success');
    else if (cancelled) toast('Nothing changed.', 'info');
}

/* ── Post when I go live (OpenRestream's OPENRE_LIVE_POST, /api/restream/live-post) ──────────────
 * One quiet row after the part above, closed to one line, only while OpenRestream has it on. Opened: Mastodon, Bluesky and
 * Nostr, each connected once (Mastodon and Bluesky sign in there and come back to ?restreams=post; Nostr takes a
 * bunker:// address), then switched on by the person. Nothing is posted until a place is switched on. */
const _GL_POST_ICONS = { mastodon: 'fa-brands fa-mastodon', bluesky: 'fa-brands fa-bluesky', nostr: 'fa-solid fa-bolt' };
const _GL_POST_END = { edit: 'Change it to say the stream ended', delete: 'Take the post away', keep: 'Leave it as it is' };
let _glPostSeq = 0;

function _glPostRender() {
    let box = document.getElementById('gl-post');
    const post = _glOne.post;
    const after = document.getElementById('gl-one') || document.getElementById('ws-add-restream-destination');
    if (!after || !post) { if (box) box.remove(); return; }
    const open = box ? box.open : false;
    if (!box) box = _glOneEl('details', { id: 'gl-post', class: 'gl-one' });
    after.after(box);
    const on = post.places.filter((p) => p.on).map((p) => p.name);
    box.replaceChildren(
        _glOneEl('summary', {}, _glOneEl('span', { class: 'gl-one-t', text: 'Post when I go live' }),
            _glOneEl('small', { class: 'gl-one-v', text: on.length ? `On for ${on.join(', ')}` : 'Off' }),
            _glOneEl('i', { class: 'fa-solid fa-chevron-down gl-one-chev', 'aria-hidden': 'true' })),
        _glOneEl('div', { class: 'gl-one-body' },
            _glOneEl('p', { class: 'gl-one-line', text: 'When a public stream starts, one post goes to each place you switch on: the picture, '
                + 'the title (or your words) and the link to watch. Once a stream, never for unlisted or private ones. What happens to it when the stream ends is yours to choose.' }),
            _glOneEl('ul', { class: 'gl-one-accts', 'aria-label': 'Where to post' }, ...post.places.map(_glPostPlace))));
    box.open = open;
}

function _glPostPlace(p) {
    const li = _glOneEl('li', { class: `gl-one-acct gl-post-place is-${p.state}`, 'data-place': p.place },
        _glOneEl('span', { class: 'gl-one-acct-name' }, _glOneEl('i', { class: _GL_POST_ICONS[p.place], 'aria-hidden': 'true' }), ` ${p.name}`));
    if (p.state === 'connected') {
        li.append(_glOneSwitch(`gl-post-${p.place}`, `Post to ${p.name}`, p.handle ? `As ${p.handle}` : 'Connected', p.on,
            (e) => _glPostSave(p.place, { on: e.target.checked }, e.target)));
        if (p.on) {
            const words = _glOneEl('input', { type: 'text', class: 'form-input form-input-sm', id: `gl-post-words-${p.place}`, maxlength: '250',
                value: p.words || '', placeholder: 'The stream\'s title', onchange: (e) => _glPostSave(p.place, { on: true, words: e.target.value.trim() }, e.target) });
            const end = _glOneEl('select', { class: 'form-input form-input-sm', id: `gl-post-end-${p.place}`,
                onchange: (e) => _glPostSave(p.place, { on: true, at_end: e.target.value }, e.target) },
                ...p.at_end_choices.map((c) => _glOneEl('option', { value: c, text: _GL_POST_END[c], selected: c === p.at_end })));
            li.append(_glOneEl('label', { class: 'gl-post-field', for: words.id, text: 'Your words' }), words);
            if (p.at_end_choices.length) li.append(_glOneEl('label', { class: 'gl-post-field', for: end.id, text: 'When the stream ends' }), end);
        }
        if (p.last) li.append(p.last.url ? _glOneEl('a', { class: 'gl-one-acct-state', href: p.last.url, target: '_blank', rel: 'noopener', text: 'Your last post' })
            : (p.last.message ? _glOneEl('span', { class: 'gl-one-acct-state', text: p.last.message }) : null));
        li.append(_glOneEl('button', { type: 'button', class: 'btn btn-small btn-outline gl-one-off', text: 'Disconnect', 'aria-label': `Disconnect ${p.name}`,
            onclick: (e) => _glPostDisconnect(p, e.currentTarget) }));
        return li;
    }
    if (p.message) li.append(_glOneEl('span', { class: 'gl-one-acct-state', text: p.message }));
    if (!p.connect) return li;
    const nostr = !!p.connect.bunker;
    const ask = nostr ? 'bunker:// address from your signer' : (p.connect.asks === 'server' ? 'Your server, like mastodon.social' : 'Your handle, like alex.bsky.social');
    const input = _glOneEl('input', { type: nostr ? 'password' : 'text', class: 'form-input form-input-sm gl-post-ask', id: `gl-post-ask-${p.place}`,
        placeholder: ask, 'aria-label': ask, autocomplete: 'off', spellcheck: 'false' });
    const go = _glOneEl('button', { type: 'button', class: 'btn btn-small btn-primary gl-one-go', text: p.state === 'connect_again' ? 'Connect again' : 'Connect',
        'aria-label': `Connect ${p.name}`, onclick: () => _glPostConnect(p, input, go) });
    li.append(_glOneEl('span', { class: 'gl-post-connect' }, input, go));
    return li;
}

async function _glPostConnect(p, input, go) {
    const value = input.value.trim();
    if (!value) { input.focus(); return; }
    if (!p.connect.bunker) {
        const u = new URL(p.connect.url);
        u.searchParams.set(p.connect.asks === 'server' ? 'server' : 'handle', value);
        u.searchParams.set('next', `${location.origin}/broadcast?restreams=post`);
        if (_glOneLive()) { _glOneAway = true; window.open(u.toString(), '_blank', 'noopener'); } else location.assign(u.toString());
        return;
    }
    go.disabled = true;
    try {
        const r = await api('/restream/live-post/nostr', { method: 'POST', body: { bunker: value } });
        _glPostTake(r && r.saved && !r.live_post ? _glPostKept('nostr', { state: 'connected', message: null, connect: null }) : r);
        toast('Nostr is connected. Switch it on to post there.', 'success');
    } catch (e) {
        toast((e && e.message) || 'Could not connect Nostr. Try again.', 'error');
        if (go.isConnected) go.disabled = false;
    }
}

async function _glPostSave(place, body, input) {
    const seq = ++_glPostSeq;   // an older save whose answer comes later draws nothing
    input.disabled = true;
    try {
        const r = await api(`/restream/live-post/${place}`, { method: 'PUT', body });
        if (seq === _glPostSeq) _glPostTake(r && r.saved && !r.live_post ? _glPostKept(place, body) : r, input.id);
    } catch (e) {
        toast((e && e.message) || 'Could not save that. Try again.', 'error');
        if (input.type === 'checkbox') input.checked = !input.checked;
        const code = e && e.data && e.data.code;
        // Switched off there: no row. Connected again or gone meanwhile: what it has now. Away: as it was, nothing changed.
        if (seq === _glPostSeq && code === 'live_post.off') _glPostTake(null);
        else if (seq === _glPostSeq && code === 'live_post.not_connected') _glOneDraw();
    } finally {
        input.disabled = false;
    }
}

/** One question first, saying what stops; then OpenRestream forgets the place and signs out there. */
async function _glPostDisconnect(p, button) {
    if (!await _glOneAsk(`Disconnect ${p.name}?`, `Nothing more is posted to ${p.name} when you go live, and OpenVibe signs out there. You can connect it again later.`)) return;
    button.disabled = true;
    try {
        const r = await api(`/restream/live-post/${p.place}`, { method: 'DELETE' });
        _glPostTake(r && r.saved && !r.live_post ? _glPostKept(p.place, { state: 'not_connected', on: false, handle: null, last: null }) : r);
        toast(p.place === 'nostr' ? 'Nostr is disconnected. Also remove OpenVibe from your Nostr signer.' : `${p.name} is disconnected.`, 'success');
        const box = document.getElementById('gl-post');
        if (box) box.querySelector('summary').focus();
    } catch (e) {
        toast((e && e.message) || 'Could not disconnect it. Try again.', 'error');
        if (button.isConnected) button.disabled = false;
    }
}

/** Saved there, but not read again ({ saved: true }): the places as shown, with this change in them. */
function _glPostKept(place, change) {
    const post = _glOne.post;
    if (!post) return null;
    return { live_post: { ...post, places: post.places.map((p) => (p.place === place ? { ...p, ...change } : p)) } };
}

function _glPostTake(r, focusId) {
    _glOneSeq++;   // a read still under way may have been answered before this change
    _glOne.post = r && r.live_post && r.live_post.places ? r.live_post : null;
    _glPostRender();
    const again = focusId && document.getElementById(focusId);
    if (again) again.focus();
}

// Connected in another tab while live here: read the accounts again when this tab is looked at.
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && _glOneAway && (document.getElementById('gl-one') || document.getElementById('gl-post'))) { _glOneAway = false; _glOneDraw(); }
});
