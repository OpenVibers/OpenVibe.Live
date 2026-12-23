/**
 * OpenVibe.Live — Voice Channels Client
 *
 * Discord-style voice channel UI for the Chat tab.
 * Manages channel list, device setup preview, joining/leaving, and renders
 * participant grids. Delegates actual WebRTC signaling to call.js.
 *
 * Loaded after call.js — uses callState and call.js functions directly.
 */

/* ── VC State ──────────────────────────────────────────────── */
const vcState = {
    channels: [],
    selectedChannelId: null,
    /** @type {MediaStream|null} Preview stream for setup panel */
    previewStream: null,
    previewAudioCtx: null,
    previewAnalyser: null,
    previewSource: null,
    previewLevelInterval: null,
    previewTestNode: null,
    testing: false,
    settingsOpen: false,
    pollTimer: null,
    pollInterval: 30000,   // safety net; the server pushes the list on every change
    lastJoinedChannelId: null,
    joinSeq: 0,
    leaving: false,   // vcLeave is ending the session (vcRenderUI leaves it to it)
    channelName: null,   // the room's name as joined, for the dock when the list no longer has it
    status: 'idle',
};

/* ── Channel List ──────────────────────────────────────────── */

let _vcFetchSeq = 0;
async function vcFetchChannels() {
    const seq = ++_vcFetchSeq;
    try {
        const token = typeof _getAuthToken === 'function' ? _getAuthToken() : null;
        const resp = await fetch('/api/streams/voice-channels', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        if (!resp.ok || seq !== _vcFetchSeq) return; // a newer answer already landed
        const data = await resp.json();
        vcApplyChannels(data.channels || data || []);
    } catch {}
}
/** The list from a fetch or a server push. */
function vcApplyChannels(channels) {
    const next = Array.isArray(channels) ? channels : [];
    // The server's push is the public list; a private call this viewer can see (they were invited
    // or created it) is only in their own fetch, so it is carried over rather than dropped.
    const keep = vcState.channels.filter((c) => c.private && !next.some((n) => n.id === c.id));
    vcState.channels = keep.length ? [...next, ...keep] : next;
    vcRenderChannelList();
    vcUpdateMiniBar();
}

/**
 * The channel list is updated in place, keyed by channel id: an item that is still there keeps its
 * node (a click that straddles an update is not lost, nothing flickers), new ones slide in, gone
 * ones fade out.
 */
function vcRenderChannelList() {
    const list = document.getElementById('vc-channel-list');
    if (!list) return;
    const joinedId = (callState.joined || callState.connecting) ? (callState.channelId || null) : null;
    // A chip that is fading out is not reused: a room that comes back meanwhile gets a fresh chip, or the fade's timer
    // would take the room off the list for good.
    const live = [...list.querySelectorAll(':scope > .vc-channel-item:not(.is-leaving)')];
    const have = new Map(live.map((el) => [el.dataset.channelId, el]));
    // The chip with the keyboard focus. A browser drops the focus of a node that is redrawn or moved (a push or a poll
    // that reorders the rooms), and of one that fades out: it is put back on the same room, or on its neighbour.
    const focusedChip = live.includes(document.activeElement) ? document.activeElement : null;
    const focusedAt = focusedChip ? live.indexOf(focusedChip) : -1;
    let cursor = null;
    for (const ch of vcState.channels) {
        const fresh = vcChannelItem(ch, joinedId);
        const old = have.get(String(ch.id));
        let node;
        if (old) {
            have.delete(String(ch.id));
            if (old.dataset.sig !== fresh.dataset.sig) { old.replaceWith(fresh); node = fresh; } else node = old;
        } else {
            fresh.classList.add('is-entering');
            node = fresh;
        }
        const anchor = cursor ? cursor.nextSibling : list.firstChild;
        if (node !== anchor) list.insertBefore(node, anchor);
        cursor = node;
    }
    for (const [, el] of have) {
        el.classList.add('is-leaving');
        el.style.pointerEvents = 'none';
        setTimeout(() => el.remove(), 220);
    }
    if (focusedChip) vcFocusChip(focusedChip.dataset.channelId, focusedAt);
}

function vcChannelItem(ch, joinedId) {
    const item = document.createElement('div');
    item.className = 'vc-channel-item' + (ch.id === joinedId ? ' joined' : '') + (ch.private ? ' is-private' : '');
    item.dataset.channelId = ch.id;

    const icon = document.createElement('span');
    icon.className = 'vc-channel-icon';
    if (ch.streamId) { icon.innerHTML = '<i class="fa-solid fa-broadcast-tower"></i>'; icon.title = 'Stream channel'; }
    else if (ch.permanent) { icon.innerHTML = '<i class="fa-solid fa-globe"></i>'; icon.title = 'Public channel'; }
    else if (ch.private) { icon.innerHTML = '<i class="fa-solid fa-phone"></i>'; icon.title = 'Private call'; }
    else icon.innerHTML = '<i class="fa-solid fa-headset"></i>';

    const nameRow = document.createElement('div');
    nameRow.className = 'vc-channel-name-row';
    const name = document.createElement('span');
    name.className = 'vc-channel-name';
    name.textContent = ch.name;
    nameRow.appendChild(name);
    // The channel's kind is a glyph with its words for screen readers and in its tooltip (12-12: "Voice+Cam" as a badge
    // on every chip was most of the strip).
    const mode = document.createElement('span');
    mode.className = 'vc-channel-mode';
    const modeName = ch.mode === 'mic' ? 'Voice' : ch.mode === 'cam+mic' ? 'Video' : 'Voice+Cam';
    mode.title = ch.mode === 'mic' ? 'Voice only' : ch.mode === 'cam+mic' ? 'Video: cameras on' : 'Voice, cameras welcome';
    const modeIcon = document.createElement('i');
    modeIcon.className = `fa-solid ${ch.mode === 'mic' ? 'fa-microphone' : 'fa-video'}`;
    modeIcon.setAttribute('aria-hidden', 'true');
    const modeText = document.createElement('span');
    modeText.className = 'vc-mode-text';
    modeText.textContent = modeName;
    mode.append(modeIcon, modeText);
    nameRow.appendChild(mode);

    const count = document.createElement('span');
    count.className = 'vc-channel-count';
    const pc = ch.participantCount || 0;
    count.innerHTML = `<i class="fa-solid fa-user"></i> ${pc}`;
    count.title = pc ? `${pc} in the channel` : 'Nobody yet: be the first';
    if (pc >= (ch.maxParticipants || 8)) count.classList.add('full');
    if (!pc) count.classList.add('is-empty');

    const participantList = document.createElement('div');
    participantList.className = 'vc-participant-list';
    const parts = ch.participants || [];
    parts.slice(0, 6).forEach(p => {
        const row = document.createElement('div');
        row.className = 'vc-participant-row';
        const av = document.createElement('div');
        av.className = 'vc-avatar-mini';
        if (p.avatarUrl) {
            av.style.backgroundImage = `url("${String(p.avatarUrl).replace(/["\\]/g, '')}")`;
        } else {
            const initial = (p.displayName || p.username || p.anonId || '?')[0].toUpperCase();
            if (p.profileColor) av.style.background = p.profileColor;
            av.textContent = initial;
        }
        const pname = document.createElement('span');
        pname.className = 'vc-participant-name';
        pname.textContent = p.displayName || p.username || p.anonId || 'Anonymous';
        row.appendChild(av);
        row.appendChild(pname);
        if (p.muted) {
            const mu = document.createElement('i');
            mu.className = 'fa-solid fa-microphone-slash vc-participant-muted';
            row.appendChild(mu);
        } else if (p.speaking) row.classList.add('speaking');
        participantList.appendChild(row);
    });
    if (parts.length > 6) {
        const more = document.createElement('div');
        more.className = 'vc-participant-more';
        more.textContent = `+${parts.length - 6} more`;
        participantList.appendChild(more);
    }

    const body = document.createElement('div');
    body.className = 'vc-channel-body';
    body.appendChild(nameRow);
    body.appendChild(participantList);
    item.appendChild(icon);
    item.appendChild(body);
    item.appendChild(count);
    // What a re-render compares: identical content keeps the existing node.
    item.dataset.sig = [ch.name, ch.mode, pc, ch.maxParticipants, ch.id === joinedId ? 1 : 0, ...parts.map(p => `${p.peerId}:${p.displayName || p.username || p.anonId}:${p.muted ? 1 : 0}:${p.speaking ? 1 : 0}:${p.avatarUrl || ''}`)].join('|');
    item.onclick = () => vcSelectChannel(ch.id);
    // A channel is a button for the keyboard too (it was a click-only div).
    item.setAttribute('role', 'button');
    item.tabIndex = 0;
    item.setAttribute('aria-label', `${ch.id === joinedId ? 'In' : 'Join'} ${ch.name}, ${modeName.toLowerCase()}, ${pc} in it`);
    item.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); vcSelectChannel(ch.id); } };
    return item;
}

function vcSelectChannel(channelId) {
    // Already in (or joining) this channel
    if ((callState.joined || callState.connecting) && callState.channelId === channelId) return;

    const ch = vcState.channels.find(c => c.id === channelId);
    if (!ch) { vcFetchChannels(); return; }

    // Leave the current one first, even one that is still connecting, so a quick second click
    // cannot leave you in A with B's name on the panel.
    if (callState.joined || callState.connecting) vcLeave({ switching: true });

    vcJoinChannel(ch);
}

/* ── Discord-style Direct Join ─────────────────────────────── */

async function vcJoinChannel(ch) {
    if (!ch) return;
    const seq = ++vcState.joinSeq;

    // Configure callState for channel-based join
    callState.channelId = ch.id;
    callState.streamId = ch.id; // backward compat with call.js internals
    callState.callMode = ch.mode;
    callState.isStreamer = false;
    callState.broadcastMode = false;
    callState.vcMode = true;
    callState.startCameraOff = true; // always start with camera off

    vcState.lastJoinedChannelId = ch.id;
    vcState.channelName = ch.name;

    // Show the panel at once, empty and marked "connecting" (the previous channel's tiles used to
    // stay on screen until the new welcome arrived).
    const connPanel = document.getElementById('vc-connected-panel');
    if (connPanel) { connPanel.style.display = ''; connPanel.classList.add('is-open'); }
    const grid = document.getElementById('vc-participants-grid');
    if (grid) grid.innerHTML = '';
    vcSetStatus('connecting');

    const channelLabel = document.getElementById('vc-connected-channel');
    if (channelLabel) channelLabel.textContent = ch.name;
    // Leave names the room it leaves, so after a switch a screen reader hears the new one.
    const leaveBtn = document.getElementById('vc-btn-leave');
    if (leaveBtn) { leaveBtn.setAttribute('aria-label', `Leave ${ch.name}`); leaveBtn.title = `Leave ${ch.name}`; }

    // Show/hide camera button based on channel mode
    const camBtn = document.getElementById('vc-btn-camera');
    if (camBtn) camBtn.style.display = ch.mode === 'mic' ? 'none' : '';
    const camSwitchGroup = document.getElementById('vc-cam-switch-group');
    if (camSwitchGroup) camSwitchGroup.style.display = ch.mode === 'mic' ? 'none' : '';

    // Sync in-call input mode settings
    const inputModeSwitch = document.getElementById('vc-input-mode-switch');
    if (inputModeSwitch) inputModeSwitch.value = callState.inputMode;
    vcOnInputModeChange(callState.inputMode);

    try {
        await joinCall();
    } catch (err) {
        if (seq !== vcState.joinSeq) return;
        console.error('[VC] Join failed:', err);
        toast(`Failed to join voice channel: ${err.message || 'Unknown error'}`, 'error');
        // A full leave: the half-open call is closed (it stayed "connecting"), the chat leaves Voice mode, and a focus
        // in the panel goes back to the room's Join.
        vcLeave();
        return;
    }
    // Another channel was chosen meanwhile, or the call ended before it started (the relay is down, or the server
    // refused it): vcLeave or vcRenderUI has already put everything back.
    if (seq !== vcState.joinSeq) return;

    // Device pickers, now that the microphone is open and labels are readable.
    vcEnumerateDevices(ch.mode).catch(() => {});
    vcRenderChannelList();
    if (typeof updateChatModeVoiceOption === 'function') updateChatModeVoiceOption(true);
    vcUpdateMiniBar();
}

/* ── Device Setup Panel ────────────────────────────────────── */

async function vcEnumerateDevices(mode) {
    try {
        // First try enumerating without a temp stream — if permission was already
        // granted, browsers return labeled devices. This avoids acquiring a temp
        // getUserMedia stream that can steal the audio device from an active broadcast
        // on Linux/PipeWire.
        // Runs after the call's own microphone is open, so labels are readable without opening a
        // second one (two getUserMedia calls at once fought over the device on PipeWire).
        const devices = await navigator.mediaDevices.enumerateDevices();
        const audioInputs = devices.filter(d => d.kind === 'audioinput');
        const videoInputs = devices.filter(d => d.kind === 'videoinput');

        const micSelects = ['vc-mic-select', 'vc-mic-switch'].map(id => document.getElementById(id)).filter(Boolean);
        const camSelects = ['vc-cam-select', 'vc-cam-switch'].map(id => document.getElementById(id)).filter(Boolean);

        micSelects.forEach(sel => {
            sel.innerHTML = '<option value="default">Default Microphone</option>';
            audioInputs.forEach(d => {
                const opt = document.createElement('option');
                opt.value = d.deviceId;
                opt.textContent = d.label || `Microphone ${sel.options.length}`;
                sel.appendChild(opt);
            });
            if ([...sel.options].some(o => o.value === callState.selectedMic)) sel.value = callState.selectedMic;
        });

        camSelects.forEach(sel => {
            sel.innerHTML = '<option value="default">Default Camera</option>';
            videoInputs.forEach(d => {
                const opt = document.createElement('option');
                opt.value = d.deviceId;
                opt.textContent = d.label || `Camera ${sel.options.length}`;
                sel.appendChild(opt);
            });
            if ([...sel.options].some(o => o.value === callState.selectedCam)) sel.value = callState.selectedCam;
        });
    } catch (err) {
        console.warn('[VC] Device enumeration failed:', err.message);
    }
}

function vcOnInputModeChange(value) {
    if (!['open', 'ptt', 'vad'].includes(value)) return;
    callState.inputMode = value;
    _saveCallUserSettings();

    // Sync both setup and in-call selects
    ['vc-input-mode', 'vc-input-mode-switch'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = value;
    });

    // Show/hide PTT / VAD groups in setup
    const showPtt = value === 'ptt';
    const showVad = value === 'vad';
    ['vc-ptt-group', 'vc-ptt-switch-group'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = showPtt ? '' : 'none';
    });
    ['vc-vad-group', 'vc-vad-switch-group'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = showVad ? '' : 'none';
    });

    // PTT status in connected panel
    const pttStatus = document.getElementById('vc-ptt-status');
    if (pttStatus) pttStatus.style.display = (showPtt && callState.joined) ? '' : 'none';

    if (callState.joined) {
        _applyLocalAudioGate();
    }
}

function vcOnPttKeyChange(value) {
    if (!value) return;
    callState.pttKey = value;
    _saveCallUserSettings();

    ['vc-ptt-key', 'vc-ptt-key-switch'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = value;
    });

    const keyDisplay = document.getElementById('vc-ptt-status-key');
    if (keyDisplay) {
        const map = {
            Space: 'Space', KeyV: 'V', KeyT: 'T', KeyB: 'B', KeyX: 'X',
            AltLeft: 'Left Alt', AltRight: 'Right Alt',
            ControlLeft: 'Left Ctrl', ShiftLeft: 'Left Shift',
            Mouse3: 'Middle Click', Mouse4: 'Mouse 4', Mouse5: 'Mouse 5',
        };
        keyDisplay.textContent = map[value] || value;
    }
}

function vcOnVadChange(value) {
    const num = Math.max(5, Math.min(80, parseInt(value, 10) || 32));
    callState.vadThreshold = num;
    _saveCallUserSettings();

    ['vc-vad-threshold', 'vc-vad-threshold-switch'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = num;
    });
    ['vc-vad-value', 'vc-vad-switch-value'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = `${num}%`;
    });
}

/* ── Join / Leave ──────────────────────────────────────────── */

function vcLeave(opts = {}) {
    const leftId = callState.channelId;
    const focusBack = vcFocusFrom();
    vcState.joinSeq++;
    // leaveCall redraws the call (vcRenderUI), which must not end the session itself: this one does, knowing whether it
    // is a switch.
    vcState.leaving = true;
    try { leaveCall(); } finally { vcState.leaving = false; }
    vcEndSession(leftId, focusBack, opts);
}

/**
 * Leave pressed from the keyboard hides its own controls: is the focus in them? 'panel' (the Chat page's call panel),
 * 'dock' (the call bar on every other page) or null (somewhere else, which a Leave leaves alone).
 */
function vcFocusFrom() {
    const active = document.activeElement;
    if (!active || active === document.body) return null;
    const panel = document.getElementById('vc-connected-panel');
    if (panel && panel.contains(active)) return 'panel';
    const dock = document.getElementById('vc-mini-bar');
    if (dock && dock.contains(active)) return 'dock';
    return null;
}

/**
 * Everything a call that ended puts back, whoever ended it (Leave, a switch, a refusal, a relay that is down, a kick):
 * the panel closes, the status is idle, the chat leaves Voice mode (not on a switch), and a focus that was in the
 * panel goes back to the room's chip, where Join was; one that was in the call bar goes to the page under it.
 */
function vcEndSession(leftId, focusBack, opts = {}) {
    callState.channelId = null;
    callState.vcMode = false;
    vcState.lastJoinedChannelId = null;
    vcState.channelName = null;
    vcState.settingsOpen = false;

    const connPanel = document.getElementById('vc-connected-panel');
    if (connPanel) { connPanel.style.display = 'none'; connPanel.classList.remove('is-open'); }
    const grid = document.getElementById('vc-participants-grid');
    if (grid) grid.innerHTML = '';
    // streamId doubles as the channel id in this mode; left set, call.js would ask the stream API
    // about a channel that is not a stream.
    callState.streamId = null;
    vcSetStatus('idle');

    const settingsPanel = document.getElementById('vc-incall-settings');
    if (settingsPanel) settingsPanel.style.display = 'none';

    vcState.selectedChannelId = null;
    vcRenderChannelList();
    if (focusBack === 'panel') vcFocusChip(leftId);

    // Switching channels keeps the chat where it is; a real leave goes back to global.
    if (!opts.switching && typeof updateChatModeVoiceOption === 'function') updateChatModeVoiceOption(false);

    // Hide mini VC bar
    vcUpdateMiniBar();
    if (focusBack === 'dock') vcFocusPage();
}

/** The call bar is gone with the focus in it: the page showing under it takes the focus, as Skip to content does. */
function vcFocusPage() {
    const page = document.querySelector('#app > .page.active') || document.getElementById('app');
    if (!page || document.activeElement === page) return;
    if (!page.hasAttribute('tabindex')) page.setAttribute('tabindex', '-1');
    page.classList.add('is-skip-target');
    page.focus({ preventScroll: true });
}

/**
 * Focus a channel's chip. When that channel is gone (a private call that ended with you, a room that emptied), the chip
 * now at its place in the list, or the last one, or the button that creates a room when the list is empty.
 */
function vcFocusChip(channelId, at = 0) {
    const list = document.getElementById('vc-channel-list');
    if (!list) return;
    const chips = [...list.querySelectorAll(':scope > .vc-channel-item:not(.is-leaving)')];
    const target = chips.find((el) => el.dataset.channelId === String(channelId))
        || chips[Math.min(Math.max(at, 0), chips.length - 1)]
        || document.querySelector('.vc-sidebar .vc-create-btn');
    if (target && document.activeElement !== target) target.focus({ preventScroll: true });
}

/** Status pill: connecting / connected / reconnecting. */
function vcSetStatus(state) {
    vcState.status = state;
    const badge = document.querySelector('#vc-connected-panel .vc-connected-badge');
    if (!badge) return;
    const label = { connecting: 'Connecting\u2026', connected: 'Voice Connected', reconnecting: 'Reconnecting\u2026' }[state] || 'Voice';
    badge.className = `vc-connected-badge is-${state}`;
    badge.innerHTML = `<i class="fa-solid fa-circle"></i> ${label}`;
}

/* ── Controls ──────────────────────────────────────────────── */

function vcToggleMute() {
    toggleCallMute();
    vcUpdateControlButtons();
    vcUpdateMiniBar();
}

function vcToggleCamera() {
    toggleCallCamera(); // re-renders the panel itself when the track is up
}

/** Share a screen, a window or a tab as the call's video (call.js toggleCallScreen); again to stop. */
function vcToggleScreen() {
    toggleCallScreen();
}

/** The call dock's pictures: large, small, or hidden (the bar alone). Remembered on this device. */
const VC_DOCK_SIZES = ['large', 'small', 'off'];
function vcDockSize() {
    try { const v = localStorage.getItem('ov:vc-dock-size'); if (VC_DOCK_SIZES.includes(v)) return v; } catch { /* storage blocked */ }
    return 'large';
}
function vcDockCycleSize() {
    const next = VC_DOCK_SIZES[(VC_DOCK_SIZES.indexOf(vcDockSize()) + 1) % VC_DOCK_SIZES.length];
    try { localStorage.setItem('ov:vc-dock-size', next); } catch { /* storage blocked */ }
    vcUpdateMiniBar();
}

/**
 * The whole call, over the page (12-02, the owner: "clicking the fullscreen doesnt actually open the gui for it even
 * though i called 2fat directly"): it went to the Chat page, which lists voice channels and never showed a direct call.
 * The dock grows to fill the window, every person's tile large (a picture or their avatar), the controls under them;
 * the same button or Escape brings the bar back. (The call's own page on openvibe.chat is the next step: plan.)
 */
function vcOpenFullCall() { vcSetFullCall(!vcState.full); }
function vcSetFullCall(on) {
    const bar = document.getElementById('vc-mini-bar');
    if (!bar) return;
    vcState.full = !!on && bar.style.display !== 'none';
    bar.classList.toggle('vc-full', vcState.full);
    bar.setAttribute('aria-modal', vcState.full ? 'true' : 'false');
    const btn = document.getElementById('vc-mini-full');
    if (btn) {
        btn.innerHTML = vcState.full ? '<i class="fa-solid fa-down-left-and-up-right-to-center"></i>' : '<i class="fa-solid fa-up-right-and-down-left-from-center"></i>';
        btn.title = vcState.full ? 'Back to the small call bar (Esc)' : 'Open the whole call';
        btn.setAttribute('aria-label', btn.title);
        btn.setAttribute('aria-pressed', String(vcState.full));
    }
    document.documentElement.classList.toggle('vc-full-open', vcState.full);
    if (typeof callState !== 'undefined' && callState.joined) vcRenderUI();
}
document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (vcState.dockSettings) { vcToggleDockSettings(false); return; }
    if (vcState.full) vcSetFullCall(false);
});

/**
 * The call's settings, from the bar on any page (12-02, the owner: "there should be a settings button that brings you
 * to mic settings"): microphone, camera, speaker and how the microphone opens. Built when first opened, so pages that
 * never open it carry none of it.
 */
function vcToggleDockSettings(force) {
    const bar = document.getElementById('vc-mini-bar');
    if (!bar) return;
    const open = typeof force === 'boolean' ? force : !vcState.dockSettings;
    let panel = document.getElementById('vc-dock-settings');
    if (open && !panel) panel = vcBuildDockSettings(bar);
    vcState.dockSettings = open;
    if (panel) panel.hidden = !open;
    const btn = document.getElementById('vc-mini-settings');
    if (btn) { btn.classList.toggle('is-on', open); btn.setAttribute('aria-expanded', String(open)); }
    if (open) vcFillDockDevices();
}
function vcBuildDockSettings(bar) {
    const panel = document.createElement('div');
    panel.id = 'vc-dock-settings';
    panel.className = 'vc-dock-settings';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Call settings');
    const row = (label, icon, id) => {
        const wrap = document.createElement('label');
        wrap.className = 'vc-dock-setting';
        const name = document.createElement('span');
        name.className = 'vc-dock-setting-name';
        const i = document.createElement('i');
        i.className = `fa-solid ${icon}`;
        i.setAttribute('aria-hidden', 'true');
        name.append(i, document.createTextNode(` ${label}`));
        const select = document.createElement('select');
        select.id = id;
        select.className = 'form-input form-input-sm';
        wrap.append(name, select);
        return { wrap, select };
    };
    const title = document.createElement('p');
    title.className = 'vc-dock-settings-title';
    title.textContent = 'Call settings';
    const mic = row('Microphone', 'fa-microphone', 'vc-dock-mic');
    mic.select.addEventListener('change', () => vcSwitchMic(mic.select.value));
    const cam = row('Camera', 'fa-video', 'vc-dock-cam');
    cam.select.addEventListener('change', () => vcSwitchCam(cam.select.value));
    const speaker = row('Speaker', 'fa-volume-high', 'vc-dock-speaker');
    speaker.select.addEventListener('change', () => vcSwitchSpeaker(speaker.select.value));
    const mode = row('Microphone opens', 'fa-wave-square', 'vc-dock-input-mode');
    for (const [v, t] of [['open', 'Always (open mic)'], ['ptt', 'Push to talk'], ['vad', 'When I speak']]) {
        const o = document.createElement('option');
        o.value = v; o.textContent = t;
        mode.select.append(o);
    }
    mode.select.addEventListener('change', () => vcOnInputModeChange(mode.select.value));
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'vc-dock-settings-close';
    close.textContent = 'Done';
    close.addEventListener('click', () => vcToggleDockSettings(false));
    panel.append(title, mic.wrap, cam.wrap, speaker.wrap, mode.wrap, close);
    bar.append(panel);
    return panel;
}
async function vcFillDockDevices() {
    let devices = [];
    try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { /* no devices to list */ }
    const fill = (id, kind, selected, fallback) => {
        const select = document.getElementById(id);
        if (!select) return;
        const list = devices.filter((d) => d.kind === kind);
        select.replaceChildren();
        const def = document.createElement('option');
        def.value = 'default'; def.textContent = fallback;
        select.append(def);
        list.forEach((d, i) => {
            if (d.deviceId === 'default' || !d.deviceId) return;
            const o = document.createElement('option');
            o.value = d.deviceId;
            o.textContent = d.label || `${fallback.replace(/^The /, '')} ${i + 1}`;
            select.append(o);
        });
        select.value = [...select.options].some((o) => o.value === selected) ? selected : 'default';
        const wrap = select.closest('.vc-dock-setting');
        if (wrap) wrap.hidden = !list.length && kind !== 'audioinput';
    };
    fill('vc-dock-mic', 'audioinput', callState.selectedMic, 'The default microphone');
    fill('vc-dock-cam', 'videoinput', callState.selectedCam, 'The default camera');
    fill('vc-dock-speaker', 'audiooutput', callState.selectedSpeaker || 'default', 'The default speaker');
    const speakerRow = document.getElementById('vc-dock-speaker')?.closest('.vc-dock-setting');
    if (speakerRow && !('setSinkId' in HTMLMediaElement.prototype)) speakerRow.hidden = true;   // the browser picks the speaker
    const mode = document.getElementById('vc-dock-input-mode');
    if (mode) mode.value = callState.inputMode || 'open';
}
function vcSwitchSpeaker(deviceId) {
    callState.selectedSpeaker = deviceId;
    if (typeof _saveCallUserSettings === 'function') _saveCallUserSettings();
    for (const peer of callState.peers.values()) {
        if (peer.audioEl && typeof peer.audioEl.setSinkId === 'function') peer.audioEl.setSinkId(deviceId === 'default' ? '' : deviceId).catch(() => {});
    }
}

/** Where the call's tiles go: the Chat page's grid there, the floating call dock (#vc-mini-bar) on every other page. */
function vcCallGrid() {
    const chatTab = document.getElementById('page-chat');
    const onChat = !!(chatTab && chatTab.classList.contains('active'));
    return document.getElementById(onChat ? 'vc-participants-grid' : 'vc-dock-grid') || document.getElementById('vc-participants-grid');
}

function vcToggleSettings() {
    vcState.settingsOpen = !vcState.settingsOpen;
    const panel = document.getElementById('vc-incall-settings');
    if (panel) panel.style.display = vcState.settingsOpen ? '' : 'none';

    const btn = document.getElementById('vc-btn-settings');
    if (btn) btn.classList.toggle('active', vcState.settingsOpen);
}

function vcSwitchMic(deviceId) {
    callState.selectedMic = deviceId;
    if (typeof _saveCallUserSettings === 'function') _saveCallUserSettings();
    switchCallMic(deviceId);
}

function vcSwitchCam(deviceId) {
    callState.selectedCam = deviceId;
    if (typeof _saveCallUserSettings === 'function') _saveCallUserSettings();
    switchCallCam(deviceId);
}

function vcUpdateControlButtons() {
    // Show/hide the no-mic banner (when joined without microphone permission)
    const noMicBanner = document.getElementById('vc-no-mic-banner');
    if (noMicBanner) noMicBanner.style.display = (callState.joined && callState.noMic) ? '' : 'none';

    const muteBtn = document.getElementById('vc-btn-mute');
    if (muteBtn) {
        // Hide mute button when no mic is active — the enable-mic banner replaces it
        muteBtn.style.display = callState.noMic ? 'none' : '';
        const muted = callState.muted || callState.forceMuted;
        muteBtn.innerHTML = muted
            ? '<i class="fa-solid fa-microphone-slash"></i>'
            : '<i class="fa-solid fa-microphone"></i>';
        muteBtn.classList.toggle('active', muted);
        muteBtn.title = callState.forceMuted ? 'Force-muted' : (callState.muted ? 'Unmute' : 'Mute');
    }

    const camBtn = document.getElementById('vc-btn-camera');
    if (camBtn && callState.callMode !== 'mic') {
        const camOff = callState.cameraOff || callState.forceCameraOff;
        camBtn.innerHTML = camOff
            ? '<i class="fa-solid fa-video-slash"></i>'
            : '<i class="fa-solid fa-video"></i>';
        camBtn.classList.toggle('active', camOff);
    }
    vcUpdateDockButtons();
}

/** The call dock's camera and screen buttons follow the call (hidden in a voice-only call). */
function vcUpdateDockButtons() {
    const voiceOnly = callState.callMode === 'mic';
    const sharing = !!callState.screenTrack;
    const camOn = !callState.cameraOff && !callState.forceCameraOff && !sharing;
    const cam = document.getElementById('vc-mini-camera');
    if (cam) {
        cam.hidden = voiceOnly;
        cam.innerHTML = camOn ? '<i class="fa-solid fa-video"></i>' : '<i class="fa-solid fa-video-slash"></i>';
        cam.classList.toggle('is-on', camOn);
        cam.title = camOn ? 'Turn camera off' : 'Turn camera on';
        cam.setAttribute('aria-pressed', String(camOn));
    }
    const screen = document.getElementById('vc-mini-screen');
    if (screen) {
        screen.hidden = voiceOnly || !navigator.mediaDevices?.getDisplayMedia;
        screen.classList.toggle('is-on', sharing);
        screen.title = sharing ? 'Stop sharing your screen' : 'Share your screen';
        screen.setAttribute('aria-pressed', String(sharing));
    }
}

/* ── Participant Grid Rendering ────────────────────────────── */

/**
 * Called from the patched _renderCallUI when callState.vcMode is true.
 * Renders participants into the vc-participants-grid.
 */
function vcRenderUI() {
    if (!callState.joined) {
        // Still connecting — don't tear down the UI yet, just skip rendering
        if (callState.connecting) return;
        if (vcState.leaving) return; // vcLeave ends the session itself
        // Disconnected (kicked, banned, the relay is down, the call ended): the same end as Leave. The join that may
        // still be waiting on joinCall() stops there, so it does not switch the chat to Voice for a call that never was.
        const leftId = callState.channelId;
        const focusBack = vcFocusFrom();
        vcState.joinSeq++;
        vcEndSession(leftId, focusBack);
        return;
    }

    vcUpdateControlButtons();

    const grid = vcCallGrid();
    if (!grid) return;
    // One place at a time: the tiles' video elements are cached on the peers, so the other grid is emptied.
    const other = document.getElementById(grid.id === 'vc-dock-grid' ? 'vc-participants-grid' : 'vc-dock-grid');
    if (other && other.firstChild) other.replaceChildren();
    const dock = document.getElementById('vc-mini-bar');
    if (dock) dock.classList.toggle('has-video', !callState.cameraOff || [...callState.peers.values()].some((p) => !p.cameraOff && !p.forceCameraOff && !p.localCameraOff));
    // Keyed by peer: a tile that is still there is swapped for its fresh version (video elements are
    // cached on the peer, so the picture does not restart), newcomers pop in, leavers fade out.
    const wanted = [];
    wanted.push(_createParticipantTile({
        peerId: callState.myPeerId,
        username: callState.localUsername,
        displayName: callState.localDisplayName || (typeof currentUser !== 'undefined' ? (currentUser?.display_name || currentUser?.username) : 'You'),
        anonId: callState.localAnonId,
        userId: callState.localUserId || (typeof currentUser !== 'undefined' ? currentUser?.id : null),
        isStreamer: callState.isStreamer,
        muted: callState.muted || callState.forceMuted,
        speaking: callState.localSpeaking,
        cameraOff: callState.cameraOff || callState.forceCameraOff,
        forceMuted: callState.forceMuted,
        forceCameraOff: callState.forceCameraOff,
        nameFX: callState.localNameFX,
        avatarUrl: callState.localAvatarUrl || (typeof currentUser !== 'undefined' ? currentUser?.avatar_url : null),
        profileColor: callState.localProfileColor || (typeof currentUser !== 'undefined' ? currentUser?.profile_color : null),
        isLocal: true,
    }));
    for (const [peerId, peer] of callState.peers) {
        wanted.push(_createParticipantTile({
            peerId,
            username: peer.username,
            anonId: peer.anonId,
            displayName: peer.displayName,
            userId: peer.userId,
            isStreamer: peer.isStreamer,
            muted: peer.muted,
            speaking: peer.speaking,
            cameraOff: peer.cameraOff,
            forceMuted: peer.forceMuted,
            forceCameraOff: peer.forceCameraOff,
            nameFX: peer.nameFX,
            localMuted: peer.localMuted,
            localVolume: peer.localVolume,
            localCameraOff: peer.localCameraOff,
            videoStream: peer.videoStream,
            avatarUrl: peer.avatarUrl,
            profileColor: peer.profileColor,
            connecting: peer.connecting,
        }));
    }
    const have = new Map([...grid.querySelectorAll(':scope > .call-participant-tile:not(.is-leaving)')].map((el) => [el.dataset.peerId, el]));
    let cursor = null;
    for (const tile of wanted) {
        const old = have.get(tile.dataset.peerId);
        if (old) { have.delete(tile.dataset.peerId); if (old._ovLvl) { tile._ovLvl = old._ovLvl; tile.style.setProperty('--lvl', old.style.getPropertyValue('--lvl')); } old.replaceWith(tile); }
        else tile.classList.add('is-entering');
        const anchor = cursor ? cursor.nextSibling : grid.firstChild;
        if (tile !== anchor) grid.insertBefore(tile, anchor);
        cursor = tile;
    }
    for (const [, el] of have) { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 260); }

    // Hide camera switch in mic-only mode
    const camSwitchGroup = document.getElementById('vc-cam-switch-group');
    if (camSwitchGroup) camSwitchGroup.style.display = callState.callMode === 'mic' ? 'none' : '';

    // PTT status
    const pttStatus = document.getElementById('vc-ptt-status');
    if (pttStatus) pttStatus.style.display = callState.inputMode === 'ptt' ? '' : 'none';
    const pttKey = document.getElementById('vc-ptt-status-key');
    if (pttKey) {
        const map = { Space: 'Space', KeyV: 'V', KeyT: 'T', AltLeft: 'Left Alt' };
        pttKey.textContent = map[callState.pttKey] || callState.pttKey;
    }
}

/* ── Create Channel Modal ──────────────────────────────────── */

function vcShowCreateModal() {
    // Check if user already has a channel
    if (typeof currentUser !== 'undefined' && currentUser?.id) {
        const existing = vcState.channels.find(c => !c.permanent && !c.streamId && c.createdBy === currentUser.id);
        if (existing) {
            toast('You already have a voice channel. Delete it before creating a new one.', 'error');
            return;
        }
    }
    const modal = document.getElementById('vc-create-modal');
    if (modal) modal.style.display = '';
    const nameInput = document.getElementById('vc-create-name');
    if (nameInput) { nameInput.value = ''; nameInput.focus(); }
}

function vcHideCreateModal() {
    const modal = document.getElementById('vc-create-modal');
    if (modal) modal.style.display = 'none';
}

async function vcCreateChannel() {
    const name = (document.getElementById('vc-create-name')?.value || '').trim();
    const mode = document.getElementById('vc-create-mode')?.value || 'mic+cam';
    const maxP = Math.min(8, parseInt(document.getElementById('vc-create-max')?.value, 10) || 8);

    if (!name) {
        const input = document.getElementById('vc-create-name');
        if (input) { input.classList.add('error'); setTimeout(() => input.classList.remove('error'), 1500); }
        return;
    }

    try {
        const token = localStorage.getItem('token');
        const resp = await fetch('/api/streams/voice-channels', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ name, mode, maxParticipants: maxP }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
            toast(data.error || 'Failed to create channel', 'error');
            return;
        }
        vcHideCreateModal();
        await vcFetchChannels();
        // Auto-join the newly created channel
        const newCh = vcState.channels.find(c => c.id === data.channel?.id);
        if (newCh) vcJoinChannel(newCh);
    } catch (err) {
        console.error('[VC] Create channel failed:', err);
    }
}

/* ── Channel Polling ───────────────────────────────────────── */

function vcStartPolling() {
    vcStopPolling();
    vcFetchChannels();
    vcState.pollTimer = setInterval(() => { if (!document.hidden) vcFetchChannels(); }, vcState.pollInterval);
}

function vcStopPolling() {
    if (vcState.pollTimer) {
        clearInterval(vcState.pollTimer);
        vcState.pollTimer = null;
    }
}

/* ── Participant Count Update (called from call.js) ────────── */

function vcUpdateParticipantCount(count) {
    // Update count in-place instead of triggering a full HTTP fetch per WS event
    const ch = vcState.channels.find(c => c.id === callState.channelId);
    if (ch) {
        ch.participantCount = count;
        vcRenderChannelList();
    }
}

/* ── Initialization ────────────────────────────────────────── */

/**
 * Called when the Chat tab becomes visible.
 * Starts polling for channel updates and renders the list.
 */
function vcInit() {
    vcStartPolling();
}

/**
 * Called when navigating away from the Chat tab.
 * Stops polling but does NOT leave the voice channel.
 */
function vcDeinit() {
    vcStopPolling();
}

/**
 * Start/stop voice polling with the Chat page and keep the mini bar in step with the route.
 *
 * This file is loaded on demand (public/features.json → voice), usually after DOMContentLoaded, so
 * it boots through the loader's after-hook. It used to attach one MutationObserver per page section
 * (about 16) just to toggle the mini bar; one listener for the router's page event replaces them.
 */
let _vcBooted = false;
function vcBoot() {
    if (_vcBooted) return;
    _vcBooted = true;
    const sync = () => {
        const chatTab = document.getElementById('page-chat');
        const isVisible = !!(chatTab && chatTab.classList.contains('active'));
        if (isVisible && !vcState.pollTimer) vcInit();
        else if (!isVisible && vcState.pollTimer) vcDeinit();
        vcUpdateMiniBar();
    };
    document.addEventListener('ov:page', sync);
    sync();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', vcBoot); else vcBoot();

/* ── Mini Voice Channel Bar ────────────────────────────────── */

/**
 * Show/hide the mini VC indicator bar based on:
 * - Whether user is connected to a voice channel
 * - Whether user is currently on the Chat tab (hide if on chat tab)
 */
function vcUpdateMiniBar() {
    const miniBar = document.getElementById('vc-mini-bar');
    if (!miniBar) return;

    const chatTab = document.getElementById('page-chat');
    const isOnChatTab = chatTab && chatTab.classList.contains('active');
    const isConnected = typeof callState !== 'undefined' && callState.joined && callState.vcMode;

    // The dock holds the call's tiles off the Chat page: when that changes, they are drawn again in the right place.
    const docked = !!(isConnected && !isOnChatTab);
    if (vcState.docked !== docked) {
        vcState.docked = docked;
        if (isConnected) vcRenderUI();
    }

    if (!(isConnected && !isOnChatTab) && vcState.full) vcSetFullCall(false);
    if (!(isConnected && !isOnChatTab) && vcState.dockSettings) vcToggleDockSettings(false);
    if (isConnected && !isOnChatTab) {
        miniBar.style.display = '';
        const size = vcDockSize();
        for (const s of VC_DOCK_SIZES) miniBar.classList.toggle(`vc-dock-${s}`, s === size);
        const sizeBtn = document.getElementById('vc-mini-size');
        if (sizeBtn) {
            sizeBtn.innerHTML = size === 'off' ? '<i class="fa-solid fa-eye"></i>' : size === 'large' ? '<i class="fa-solid fa-down-left-and-up-right-to-center"></i>' : '<i class="fa-solid fa-eye-slash"></i>';
            sizeBtn.title = size === 'off' ? 'Show the pictures' : size === 'large' ? 'Smaller pictures' : 'Hide the pictures';
        }
        vcUpdateDockButtons();
        // The room's name, and Leave says which room it leaves (it said "Disconnect" for every one).
        const ch = vcState.channels.find(c => c.id === callState.channelId);
        const name = (ch && ch.name) || vcState.channelName;
        const nameEl = document.getElementById('vc-mini-channel-name');
        if (nameEl) nameEl.textContent = name || 'Voice Channel';
        const leaveBtn = document.getElementById('vc-mini-leave');
        if (leaveBtn) {
            const label = name ? `Leave ${name}` : 'Leave the call';
            leaveBtn.setAttribute('aria-label', label);
            leaveBtn.title = label;
        }
        // Update mute button state
        const muteBtn = document.getElementById('vc-mini-mute');
        if (muteBtn) {
            const muted = callState.muted || callState.forceMuted;
            muteBtn.innerHTML = muted
                ? '<i class="fa-solid fa-microphone-slash"></i>'
                : '<i class="fa-solid fa-microphone"></i>';
            muteBtn.style.color = muted ? '#ef4444' : '';
        }
    } else {
        miniBar.style.display = 'none';
    }
}
