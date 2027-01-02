/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — Chat Client (WebSocket)
   ═══════════════════════════════════════════════════════════════ */

let chatWs = null;
let chatStreamId = null;
let chatChannelUserId = null; // streamer's user id — stable room across slots + offline
let chatRenderTargetId = null;

// `esc` is app.js's (one escaping function, not two racing on load order).
// Spoilers masked in plain text (reply snippets, TTS): chat-spoilers.js
const _spoilFree = (t) => (window.OpenVibeSpoilers ? OpenVibeSpoilers.mask(t) : t);
// A closing delimiter may be beyond the preview limit. Until the spoiler renderer loads,
// withhold a marked quote; the row's raw message remains available for editing.
function chatReplySnippet(raw) {
    if (raw.includes('||') && !window.OpenVibeSpoilers) return '';
    return _spoilFree(raw).slice(0, 100);
}

// Names wear their items (12-16, the owner: "users are still missing their hats/equips/name effects … on user's names
// everywhere"): openvibe-shared 4.457.0's navbar dresses every element with data-ov-subject="usr_…" (or
// data-ov-user="<username>" when only the username is known). A marked name does not also draw Live's old per-message
// badge, hat, name effect or particles (the hat would show twice); the old drawing stays only for a name that cannot be
// marked: anonymous, or a relayed platform name.
const OV_NAME_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const OV_NAME_USER = /^[A-Za-z0-9_.-]{1,40}$/;
function chatNameAttrs(msg, username) {
    const subj = msg && (msg.subject || msg.subject_id || msg.sender_subject_id);
    if (typeof subj === 'string' && OV_NAME_SUBJECT.test(subj)) return ` data-ov-subject="${esc(subj)}"`;
    const u = username != null ? username : (msg && msg.core_username);
    if (typeof u === 'string' && OV_NAME_USER.test(u)) return ` data-ov-user="${esc(u)}"`;
    return '';
}

// A display name is only text; keep username/core_username unchanged for menu
// actions, handles and relayed platform identities (including prefix-only history).
function chatRawUsername(msg) {
    return msg.username || msg.displayName || `anon${msg.anonId || ''}`;
}

function chatPersonLabel(msg) {
    const username = chatRawUsername(msg);
    const platform = String(msg.source_platform || parseRelayUsername(username).platform).toLowerCase();
    if (msg.role === 'external' || Object.hasOwn(RELAY_BADGE, platform)) return username;
    return msg.display_name || msg.displayName || username;
}

// Live announces an equip/unequip through Chat: every open chat redraws the person's existing
// messages with the shared items renderer (name effect, hat, community badge, particles).
function decorRender(decor) {
    const d = decor && typeof decor === 'object' ? decor : {};
    const slots = {}, defs = new Map(), hat = d.hatFX;
    if (d.nameFX && /^name-fx-[a-z]{2,24}$/.test(String(d.nameFX.cssClass || ''))) slots['live.name_effect'] = { token: d.nameFX.cssClass };
    if (d.badgeFX && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(d.badgeFX.mediaId || ''))) slots['network.badge'] = { media_id: d.badgeFX.mediaId };
    if (hat && ((typeof hat.hatChar === 'string' && hat.hatChar) || /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(hat.mediaId || '')))) {
        const art = /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(hat.mediaId || '')) ? hat.mediaId : null;
        const glyph = typeof hat.hatChar === 'string' ? hat.hatChar.slice(0, 8) : '';
        defs.set('decor:hat', { art: Object.assign(art ? { media_id: art } : {}, glyph ? { emoji: glyph } : {}), attributes: { animated: ['float', 'pulse', 'warp'].includes(hat.animated) ? hat.animated : null } });
        slots['live.hat'] = { definition_id: 'decor:hat' };
    }
    if (d.particleFX && /^px-[a-z]{2,24}$/.test(String(d.particleFX.cssClass || '')) && typeof d.particleFX.chars === 'string' && d.particleFX.chars) {
        defs.set('decor:particle', { attributes: { chars: d.particleFX.chars.slice(0, 16) } });
        slots['live.particle'] = { token: d.particleFX.cssClass, definition_id: 'decor:particle' };
    }
    return { slots, defs };
}
// Latest announced decor per person, kept for rows drawn later (and while shared items.js loads).
const _decorUpdates = new Map();
let _decorItemsPromise = null;
const DECOR_NAME_SELECTOR = '.chat-user[data-user-id], .chat-name[data-user-id], .fullscreen-chat-user[data-user-id]';

function applyNameDecor(el, decor) {
    if (!el || !window.OpenVibeItems || typeof window.OpenVibeItems.apply !== 'function') return false;
    const rendered = decorRender(decor);
    try {
        window.OpenVibeItems.apply(el, rendered.slots, rendered.defs);
        if (el.dataset) el.dataset.ovItems = '1';
        return true;
    } catch { return false; }
}
function _applyAllDecorUpdates() {
    if (!window.OpenVibeItems || typeof window.OpenVibeItems.apply !== 'function' || !_decorUpdates.size) return;
    document.querySelectorAll(DECOR_NAME_SELECTOR).forEach((el) => {
        const id = Number(el.dataset.userId);
        if (id && _decorUpdates.has(id)) applyNameDecor(el, _decorUpdates.get(id));
    });
}
function _applyKnownDecor(root) {
    if (!root || !_decorUpdates.size) return;
    if (!window.OpenVibeItems || typeof window.OpenVibeItems.apply !== 'function') { _ensureDecorItems(); return; }
    root.querySelectorAll(DECOR_NAME_SELECTOR).forEach((el) => {
        const id = Number(el.dataset.userId);
        if (id && _decorUpdates.has(id)) applyNameDecor(el, _decorUpdates.get(id));
    });
}
function _ensureDecorItems() {
    if (window.OpenVibeItems && typeof window.OpenVibeItems.apply === 'function') return Promise.resolve(true);
    if (_decorItemsPromise) return _decorItemsPromise;
    _decorItemsPromise = new Promise((resolve) => {
        const finish = (ok) => resolve(!!ok && !!(window.OpenVibeItems && typeof window.OpenVibeItems.apply === 'function'));
        try {
            if (!document.querySelector('link[href*="items.css"]')) {
                const l = document.createElement('link');
                l.rel = 'stylesheet';
                l.href = (window.ov && typeof window.ov.url === 'function') ? window.ov.url('/shared/items.css') : '/shared/items.css';
                document.head.appendChild(l);
            }
            if (window.ov && typeof window.ov.load === 'function') {
                window.ov.load('items').then(() => finish(true), () => finish(false));
                return;
            }
            const existing = document.querySelector('script[src*="items.js"]');
            if (existing) {
                existing.addEventListener('load', () => finish(true), { once: true });
                existing.addEventListener('error', () => finish(false), { once: true });
                return;
            }
            const sc = document.createElement('script');
            sc.src = (window.ov && typeof window.ov.url === 'function') ? window.ov.url('/shared/items.js') : '/shared/items.js';
            sc.async = true;
            sc.onload = () => finish(true);
            sc.onerror = () => finish(false);
            document.head.appendChild(sc);
        } catch { finish(false); }
    }).then((ok) => {
        if (ok) _applyAllDecorUpdates();
        else _decorItemsPromise = null;
        return ok;
    });
    return _decorItemsPromise;
}
function _applyDecorUpdated(msg) {
    if (!msg || msg.user_id == null) return;
    const id = Number(msg.user_id);
    if (!id) return;
    const decor = msg.decor && typeof msg.decor === 'object' ? msg.decor : {};
    _decorUpdates.set(id, decor);
    if (window.OpenVibeItems && typeof window.OpenVibeItems.apply === 'function') _applyAllDecorUpdates();
    else _ensureDecorItems();
}


// ── toast() moved to chat-core.js (2026-11-07): every page needs it, the chat UI does not.

// ── Chat mode (Global / Voice Call) ──────────────────────────
let chatMode = 'global'; // 'global' or 'voice'

// ── the floating chat button state moved to chat-core.js (2026-11-07): every page needs it, the chat UI does not.
let _fcwUnread = 0;
let _fcwDragging = false;
let _fcwDragOffset = { x: 0, y: 0 };

// ── Background broadcast chat ────────────────────────────────
// When the user is broadcasting and navigates away, the chat WS
// is kept alive in the background so TTS messages still play.
let _bgBroadcastWs = null;
let _bgBroadcastStreamId = null;

// ── Chat auto-reconnect state ────────────────────────────────
let _chatReconnectTimer = null;
let _chatReconnectDelay = 2000;
const CHAT_RECONNECT_BASE = 2000;
const CHAT_RECONNECT_MAX = 30000;
let _chatIntentionalClose = false;
let _chatActive = false; // true whenever we have an active/desired chat connection (including global)
let _chatIsReconnecting = false; // true during auto-reconnect to prevent clearing messages

// ── Voice-call invite overlays + sounds ─────────────────────
let _incomingVcCall = null;
let _incomingVcCallTimeout = null;
let _outgoingVcCall = null;
let _vcRingLoopTimer = null;
let _vcAudioCtx = null;

// ── Cross-feed: secondary global WS for piping messages into stream chat ──
let _globalFeedWs = null;
let _globalFeedReconnectTimer = null;
let _globalFeedReconnectDelay = 3000;
const _GLOBAL_FEED_RECONNECT_MAX = 20000;

// ── Slow mode state ─────────────────────────────────────────
let chatSlowModeSeconds = 0;
let chatSlowModeCooldownTimer = null;
let chatSlowModeCooldownEnd = 0;

// ── Reply-to state ──────────────────────────────────────────
let _chatReplyTo = null; // message id or typed event ref; the active composer owns it
let _chatEditing = null; // { id, muted, draft }: your own message, being changed in the chat box

// Relay username colors, keyed by source_platform. Used for BOTH live and history
// so external (Twitch/Kick/YouTube) names keep a consistent color — history rows
// don't persist a color, so without this they'd fall back to grey.
const PLATFORM_NAME_COLORS = { twitch: '#9146ff', kick: '#53fc18', youtube: '#ff0000', yt: '#ff0000', discord: '#5865f2', telegram: '#26a5e4' };
function relayColorFor(msg) {
    let sp = msg && msg.source_platform ? String(msg.source_platform).toLowerCase() : '';
    // Global-forwarded relay history messages can arrive without source_platform — fall back
    // to the "[Twitch]/[Kick]/…" username prefix so they keep their platform colour (not grey).
    if (!PLATFORM_NAME_COLORS[sp] && msg) {
        const fromName = parseRelayUsername(msg.username || msg.displayName || '').platform;
        if (fromName) sp = fromName.toLowerCase();
    }
    return PLATFORM_NAME_COLORS[sp] || null;
}

// Relay platform → icon badge (replaces the old "[Twitch]/[Kick]" text prefixes).
const RELAY_BADGE = {
    twitch:        { icon: 'fa-brands fa-twitch',  color: '#9146ff', label: 'Twitch' },
    kick:          { icon: 'fa-solid fa-bolt',     color: '#53fc18', label: 'Kick' },
    youtube:       { icon: 'fa-brands fa-youtube', color: '#ff0000', label: 'YouTube' },
    yt:            { icon: 'fa-brands fa-youtube', color: '#ff0000', label: 'YouTube' },
    // The chat places (Go live's "Also in"): the colours of OpenVibe.Chat's list of platforms (public/web/relay-platforms.js).
    discord:       { icon: 'fa-brands fa-discord',  color: '#5865f2', label: 'Discord' },
    telegram:      { icon: 'fa-brands fa-telegram', color: '#26a5e4', label: 'Telegram' },
};
// The badge says where the line comes from: its hover tip and its name for a screen reader are "from <site>".
function relayBadgeHTML(platform) {
    const key = (platform || '').toLowerCase();
    const b = RELAY_BADGE[key];
    if (!b) return '';
    const mark = `<i class="${b.icon}" aria-hidden="true"></i>`;
    return `<span class="chat-badge chat-relay-badge" data-relay="${key}" data-tip="from ${b.label}" role="img" aria-label="from ${b.label}" style="--relay-color:${b.color}">${mark}</span>`;
}

// ── the chat settings moved to chat-core.js (2026-11-07): every page needs it, the chat UI does not.
let chatSettingsPanelOpen = false;
// ── CHAT_SELF_DELETE_MINUTES moved to chat-core.js (2026-11-07): every page needs it, the chat UI does not.
let chatSelfDeletePolicy = {
    allowAutoDelete: true,
    allowDeleteAll: true,
    minMinutes: CHAT_SELF_DELETE_MINUTES,
};
const FULLSCREEN_CHAT_IDLE_MS = 2600;
const FULLSCREEN_CHAT_FADE_MS = 9000;
const FULLSCREEN_CHAT_MAX_MESSAGES = 7;
// Cap on the main chat container so a busy session doesn't accumulate unbounded nodes.
const MAIN_CHAT_MAX_MESSAGES = 500;
let _fullscreenChatIdleTimer = null;
let _fullscreenChatRecent = [];

// ── normalizeChatAutoDeleteMinutes() moved to chat-core.js (2026-11-07): every page needs it, the chat UI does not.

function canUseViewerAutoDeleteHere() {
    return !chatStreamId || !!chatSelfDeletePolicy.allowAutoDelete;
}

function canUseViewerDeleteAllHere() {
    return !chatStreamId || !!chatSelfDeletePolicy.allowDeleteAll;
}

// ── the settings sync timer moved to chat-core.js (2026-11-07): every page needs it, the chat UI does not.

// ── the settings functions moved to chat-core.js (2026-11-07): every page needs it, the chat UI does not.

function _vcEnsureAudioContext() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!_vcAudioCtx) {
        try { _vcAudioCtx = new Ctx(); } catch { return null; }
    }
    if (_vcAudioCtx.state === 'suspended') {
        _vcAudioCtx.resume().catch(() => { });
    }
    return _vcAudioCtx;
}

function _vcPlayTone(frequency, durationMs = 150, { type = 'sine', gain = 0.05, delayMs = 0 } = {}) {
    const ctx = _vcEnsureAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime + (delayMs / 1000);
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(frequency, now);
    amp.gain.setValueAtTime(0.0001, now);
    amp.gain.exponentialRampToValueAtTime(Math.max(gain, 0.0001), now + 0.02);
    amp.gain.exponentialRampToValueAtTime(0.0001, now + (durationMs / 1000));

    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + (durationMs / 1000) + 0.03);
}

function _vcPlayPattern(steps) {
    let offset = 0;
    for (const step of steps) {
        if (step.freq) {
            _vcPlayTone(step.freq, step.ms || 140, {
                type: step.type || 'sine',
                gain: step.gain ?? 0.055,
                delayMs: offset,
            });
        }
        offset += step.ms || 0;
        offset += step.pause || 0;
    }
    return offset;
}

function _vcStopRingLoop() {
    if (_vcRingLoopTimer) {
        clearInterval(_vcRingLoopTimer);
        _vcRingLoopTimer = null;
    }
}

function _vcStartIncomingRing() {
    _vcStopRingLoop();
    const pattern = [
        { freq: 740, ms: 130, pause: 70, gain: 0.065 },
        { freq: 988, ms: 170, pause: 820, gain: 0.075 },
    ];
    const loopMs = _vcPlayPattern(pattern) + 40;
    _vcRingLoopTimer = setInterval(() => _vcPlayPattern(pattern), loopMs);
}

function _vcStartOutgoingRingback() {
    _vcStopRingLoop();
    const pattern = [
        { freq: 440, ms: 150, pause: 90, gain: 0.05 },
        { freq: 440, ms: 150, pause: 900, gain: 0.05 },
    ];
    const loopMs = _vcPlayPattern(pattern) + 40;
    _vcRingLoopTimer = setInterval(() => _vcPlayPattern(pattern), loopMs);
}

function _vcPlayAcceptedTone() {
    _vcPlayPattern([
        { freq: 523, ms: 110, pause: 40, gain: 0.06 },
        { freq: 659, ms: 130, pause: 30, gain: 0.06 },
        { freq: 784, ms: 180, gain: 0.06 },
    ]);
}

function _vcPlayDeclinedTone() {
    _vcPlayPattern([
        { freq: 370, ms: 150, pause: 60, gain: 0.06, type: 'triangle' },
        { freq: 262, ms: 220, gain: 0.06, type: 'triangle' },
    ]);
}

function _dismissIncomingVcCallOverlay() {
    if (_incomingVcCall?.el?.parentNode) _incomingVcCall.el.parentNode.removeChild(_incomingVcCall.el);
    _incomingVcCall = null;
    if (_incomingVcCallTimeout) {
        clearTimeout(_incomingVcCallTimeout);
        _incomingVcCallTimeout = null;
    }
    _vcStopRingLoop();
}

function _dismissOutgoingVcCallOverlay() {
    if (_outgoingVcCall?.el?.parentNode) _outgoingVcCall.el.parentNode.removeChild(_outgoingVcCall.el);
    _outgoingVcCall = null;
    _vcStopRingLoop();
}

function _showOutgoingVcCallOverlay(targetName, targetUserId, channelId, channelName) {
    _dismissOutgoingVcCallOverlay();

    const safeTargetName = esc(targetName || 'User');
    const overlay = document.createElement('div');
    overlay.className = 'vc-call-toast-overlay vc-call-toast-outgoing';
    overlay.innerHTML = `
        <div class="vc-call-toast-card">
            <div class="vc-call-toast-ring"></div>
            <div class="vc-call-toast-main">
                <div class="vc-call-toast-title">Calling ${safeTargetName}</div>
                <div class="vc-call-toast-subtitle" data-vc-call-status>Ringing...</div>
            </div>
            <button class="vc-call-toast-action vc-call-toast-cancel" type="button" data-vc-cancel-call>
                <i class="fa-solid fa-xmark"></i>
                Cancel
            </button>
        </div>
    `;
    document.body.appendChild(overlay);

    overlay.querySelector('[data-vc-cancel-call]')?.addEventListener('click', () => {
        _dismissOutgoingVcCallOverlay();
        toast('Call canceled', 'info');
    });

    _outgoingVcCall = {
        el: overlay,
        statusEl: overlay.querySelector('[data-vc-call-status]'),
        targetUserId: Number(targetUserId) || 0,
        targetName,
        channelId: String(channelId || ''),
        channelName: channelName || 'Voice Channel',
    };

    _vcStartOutgoingRingback();
}

function _setOutgoingVcCallStatus(text, tone = null, autoDismissMs = 1800) {
    if (!_outgoingVcCall) return;
    if (_outgoingVcCall.statusEl) _outgoingVcCall.statusEl.textContent = text;
    _vcStopRingLoop();
    if (tone === 'accepted') _vcPlayAcceptedTone();
    if (tone === 'declined') _vcPlayDeclinedTone();
    if (autoDismissMs > 0) {
        setTimeout(() => {
            _dismissOutgoingVcCallOverlay();
        }, autoDismissMs);
    }
}

async function _sendVcCallResponse({ callerUserId, channelId, channelName, status }) {
    if (!callerUserId || !channelId || !status) return;
    try {
        await api('/streams/voice-channels/call-user/respond', {
            method: 'POST',
            body: {
                caller_user_id: Number(callerUserId),
                channel_id: String(channelId),
                channel_name: String(channelName || 'Voice Channel'),
                status: String(status),
            },
        });
    } catch {
        // Non-fatal. Joining/declining should still continue client-side.
    }
}

function _showIncomingVcCallOverlay(msg) {
    const callerUserId = Number(msg.fromUserId || 0);
    const channelId = String(msg.channelId || '');
    if (!callerUserId || !channelId) return;

    if (typeof callState !== 'undefined' && callState.joined && callState.channelId !== channelId) {
        _sendVcCallResponse({
            callerUserId,
            channelId,
            channelName: msg.channelName || 'Voice Channel',
            status: 'busy',
        });
        if (typeof toast === 'function') toast(`${msg.fromDisplayName || msg.fromUsername || 'Someone'} tried to call you`, 'info');
        return;
    }

    if (chatSettings.autoDeclineCalls) {
        _sendVcCallResponse({
            callerUserId,
            channelId,
            channelName: msg.channelName || 'Voice Channel',
            status: 'declined',
        });
        return;
    }

    _dismissIncomingVcCallOverlay();

    const callerName = esc(msg.fromDisplayName || msg.fromUsername || 'Someone');
    const channelName = esc(String(msg.channelName || 'Voice Channel'));
    const avatarUrl = msg.fromAvatarUrl ? esc(String(msg.fromAvatarUrl)) : '';

    const overlay = document.createElement('div');
    overlay.className = 'vc-call-overlay';
    overlay.innerHTML = `
        <div class="vc-call-card">
            <div class="vc-call-ring"></div>
            <div class="vc-call-avatar-wrap">
                ${avatarUrl ? `<img class="vc-call-avatar" src="${avatarUrl}" alt="${callerName}">` : '<div class="vc-call-avatar vc-call-avatar-fallback"><i class="fa-solid fa-user"></i></div>'}
            </div>
            <div class="vc-call-heading">Incoming Call</div>
            <div class="vc-call-caller">${callerName}</div>
            <div class="vc-call-channel">${channelName}</div>
            <div class="vc-call-actions">
                <button type="button" class="vc-call-btn vc-call-btn-decline" data-vc-decline>
                    <i class="fa-solid fa-phone-slash"></i>
                    Decline
                </button>
                <button type="button" class="vc-call-btn vc-call-btn-accept" data-vc-accept>
                    <i class="fa-solid fa-phone"></i>
                    Accept
                </button>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    _incomingVcCall = {
        el: overlay,
        callerUserId,
        callerName: msg.fromDisplayName || msg.fromUsername || 'Someone',
        channelId,
        channelName: msg.channelName || 'Voice Channel',
    };

    overlay.querySelector('[data-vc-decline]')?.addEventListener('click', async () => {
        const state = _incomingVcCall;
        _dismissIncomingVcCallOverlay();
        if (!state) return;
        await _sendVcCallResponse({
            callerUserId: state.callerUserId,
            channelId: state.channelId,
            channelName: state.channelName,
            status: 'declined',
        });
        toast('Call declined', 'info');
    });

    overlay.querySelector('[data-vc-accept]')?.addEventListener('click', async () => {
        const state = _incomingVcCall;
        _dismissIncomingVcCallOverlay();
        if (!state) return;
        await _sendVcCallResponse({
            callerUserId: state.callerUserId,
            channelId: state.channelId,
            channelName: state.channelName,
            status: 'accepted',
        });
        await acceptVcInvite(state.channelId, state.channelName);
    });

    _incomingVcCallTimeout = setTimeout(async () => {
        const state = _incomingVcCall;
        _dismissIncomingVcCallOverlay();
        if (!state) return;
        await _sendVcCallResponse({
            callerUserId: state.callerUserId,
            channelId: state.channelId,
            channelName: state.channelName,
            status: 'no-answer',
        });
    }, 30000);

    _vcStartIncomingRing();
}

function _handleVcCallResponse(msg) {
    if (!_outgoingVcCall) return;
    const expectedUser = Number(_outgoingVcCall.targetUserId || 0);
    const fromUser = Number(msg.fromUserId || 0);
    if (expectedUser && fromUser && expectedUser !== fromUser) return;
    if (_outgoingVcCall.channelId && msg.channelId && _outgoingVcCall.channelId !== msg.channelId) return;

    const who = msg.fromDisplayName || msg.fromUsername || _outgoingVcCall.targetName || 'User';
    const status = String(msg.status || '').toLowerCase();
    if (status === 'accepted') {
        _setOutgoingVcCallStatus(`${who} accepted`, 'accepted', 1400);
        if (typeof toast === 'function') toast(`${who} accepted your call`, 'success');
        return;
    }
    if (status === 'busy') {
        _setOutgoingVcCallStatus(`${who} is busy`, 'declined', 2000);
        if (typeof toast === 'function') toast(`${who} is already in another call`, 'info');
        return;
    }
    if (status === 'no-answer') {
        _setOutgoingVcCallStatus(`No answer from ${who}`, 'declined', 2200);
        if (typeof toast === 'function') toast(`${who} did not answer`, 'info');
        return;
    }
    _setOutgoingVcCallStatus(`${who} declined`, 'declined', 1800);
    if (typeof toast === 'function') toast(`${who} declined your call`, 'error');
}

// Scroll containment for chat panes is CSS now (overscroll-behavior: contain in chat-shared.css).
// The old version was a non-passive wheel/touchmove handler that walked computed styles on every
// wheel tick and cancelled scrolls at the edges — the source of stuck and jumpy scrolling.
function bindContainedChatScroll() { /* kept for callers; nothing to bind */ }

function applyChatSettings() {
    bindContainedChatScroll();
    // Font size
    document.querySelectorAll('.chat-messages, .global-chat-messages').forEach(el => {
        el.classList.remove('chat-font-small', 'chat-font-large');
        if (chatSettings.fontSize === 'small') el.classList.add('chat-font-small');
        if (chatSettings.fontSize === 'large') el.classList.add('chat-font-large');
    });
    // Animated emotes
    document.documentElement.classList.toggle('chat-no-animated-emotes', !chatSettings.animatedEmotes);
    // Emote scale
    document.documentElement.classList.remove('chat-emote-small', 'chat-emote-large');
    if (chatSettings.emoteScale === 'small') document.documentElement.classList.add('chat-emote-small');
    if (chatSettings.emoteScale === 'large') document.documentElement.classList.add('chat-emote-large');
    // Avatars
    document.documentElement.classList.toggle('chat-hide-avatars', !chatSettings.showAvatars);
    // Badges
    document.documentElement.classList.toggle('chat-hide-badges', !chatSettings.showBadges);
    // Alternate backgrounds
    document.documentElement.classList.toggle('chat-alt-bg', chatSettings.alternateBackground);
    // System messages
    document.documentElement.classList.toggle('chat-hide-system', !chatSettings.showSystemMessages);
    // Lines hidden from viewers: an admin may keep them out of their own chat. A line that follows one gets its name back.
    const heldOff = _heldOff();
    if (document.documentElement.classList.contains('chat-hide-held') !== heldOff) {
        document.documentElement.classList.toggle('chat-hide-held', heldOff);
        document.querySelectorAll('.chat-rows').forEach((el) => _chatRowsPass(el));
        if (_chatPinned) scrollChatToBottom();
    }
    // Broadcast timeline cards (Task AA)
    document.documentElement.classList.toggle('chat-hide-stream-events', chatSettings.showStreamEvents === false);
    // Cross-slot chat visibility ("Show All Chats Under This Streamer")
    document.documentElement.classList.toggle('chat-hide-otherslots', chatSettings.showOtherSlotsInStream === false);
    // Compact mode (used by popout and any surface that renders .pc-msgs or .chat-messages)
    document.querySelectorAll('.chat-messages, .global-chat-messages, #pc-msgs').forEach(el => {
        el.classList.toggle('compact', !!chatSettings.compactMode);
    });
    // ... and the room around it: the sheet's header, the goal bar and the channel line take less (ask 366).
    document.documentElement.classList.toggle('chat-compact', !!chatSettings.compactMode);
    // Term chips: the user's setting turns the site/feature links on or off without re-rendering messages.
    if (typeof _chatSyncTermChips === 'function') _chatSyncTermChips(document);
    // Sync all settings panel checkboxes/selects if any are open
    syncSettingsPanelUI();
    updateFullscreenChatOverlayState();
}
function syncSettingsPanelUI() {
    document.querySelectorAll('.chat-settings-panel').forEach(panel => {
        panel.querySelectorAll('[data-admin-only]').forEach((el) => { el.hidden = !_chatIsAdmin(); });
        panel.querySelectorAll('[data-setting]').forEach(el => {
            const key = el.dataset.setting;
            if (key === 'friendlyGlobal') el.checked = _friendlyOn();
            else if (el.type === 'checkbox') el.checked = chatSettings[key];
            else if (el.type === 'range') el.value = chatSettings[key];
            else if (el.tagName === 'SELECT') el.value = chatSettings[key];
        });

        const autoDeleteSelect = panel.querySelector('[data-setting="autoDeleteMinutes"]');
        if (autoDeleteSelect) {
            autoDeleteSelect.disabled = !canUseViewerAutoDeleteHere();
        }

        const deleteBtn = panel.querySelector('.csp-delete-own-btn');
        if (deleteBtn) {
            deleteBtn.disabled = !canUseViewerDeleteAllHere();
            deleteBtn.title = canUseViewerDeleteAllHere()
                ? 'Delete all of your messages from this chat'
                : 'Disabled by the streamer for this chat';
        }

        const hint = panel.querySelector('.csp-self-delete-hint');
        if (hint) {
            const scopeLabel = chatStreamId ? 'this stream chat' : 'global chat';
            if (!chatStreamId) {
                hint.textContent = `Applies to your own new messages in ${scopeLabel}. Minimum ${chatSelfDeletePolicy.minMinutes} minutes.`;
            } else if (!canUseViewerAutoDeleteHere() && !canUseViewerDeleteAllHere()) {
                hint.textContent = 'This streamer has disabled viewer self-delete tools in this chat.';
            } else if (!canUseViewerAutoDeleteHere()) {
                hint.textContent = 'Manual delete-all is allowed here, but auto-delete timers are disabled by the streamer.';
            } else if (!canUseViewerDeleteAllHere()) {
                hint.textContent = `Auto-delete is allowed here, but manual delete-all is disabled by the streamer. Minimum ${chatSelfDeletePolicy.minMinutes} minutes.`;
            } else {
                hint.textContent = `Applies to your own new messages in ${scopeLabel}. Minimum ${chatSelfDeletePolicy.minMinutes} minutes.`;
            }
        }
    });
    syncTTSToggleButtons();
}

function isBroadcastingLiveForTTS() {
    return typeof isStreaming === 'function' && isStreaming();
}

// ── Own-channel TTS: one speaking tab per device ─────────────────────────────
// One tab per browser speaks the streamer's own-channel TTS: a tab showing their own chat (or broadcast page)
// takes a Web Lock; the rest stand by and take over when it closes or leaves (owner, 2026-10-18). No Web Locks:
// every tab speaks.
const _ownTtsLocks = typeof navigator !== 'undefined' && 'locks' in navigator;
let _ownTtsLeader = !_ownTtsLocks;
let _ownTtsRelease = null;   // ends this tab's held (or queued) lock request
// The live studio speaks (11-29: on the owner's phone an older tab of his own channel held the lock, Android froze it
// in the background, and the studio he was live from never spoke: every TTS line reached the phone and none played).
// A tab that goes live takes the lock from whichever tab has it (steal), once per broadcast; the tab it was taken from
// stands by and queues again, so it speaks once the studio is done.
let _ownTtsTook = false;
// One speaking tab per ROOM, not per device (11-30, Maticus: with two of his own streams open, the second one's TTS was
// never read: each live stream has its own TTS queue, delivered only to that stream's room, and one device-wide lock let
// one tab speak for both). A live stream's room is its stream id; an offline channel chat is the channel's room.
let _ownTtsKey = null;   // the room this tab's held (or queued) lock is for
function _ownTtsRoomKey() {
    if (typeof chatStreamId !== 'undefined' && chatStreamId) return `openvibe-own-channel-tts:s:${chatStreamId}`;
    if (typeof chatChannelUserId !== 'undefined' && chatChannelUserId) return `openvibe-own-channel-tts:c:${chatChannelUserId}`;
    return 'openvibe-own-channel-tts';
}
function _ownTtsRequest(steal) {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    _ownTtsRelease = release;
    _ownTtsKey = _ownTtsRoomKey();
    try {
        // Queued (not ifAvailable) request = proper leader election: the INSTANT the
        // speaking tab closes or leaves, the browser grants the lock to the next one.
        navigator.locks.request(_ownTtsKey, steal ? { steal: true } : {}, () => {
            if (_ownTtsRelease !== release) return undefined;   // left before it was granted
            _ownTtsLeader = true;
            return held;
        }).catch((err) => {
            if (_ownTtsRelease !== release) return;
            if (err && err.name === 'AbortError') {
                // The live studio took the lock: stand by, and queue to speak again after it.
                _ownTtsLeader = false;
                _ownTtsRelease = null;
                _syncOwnTtsLeadership();
                return;
            }
            _ownTtsLeader = true;   // lock machinery failed → don't go silent
        });
    } catch { _ownTtsLeader = true; }
}
function _syncOwnTtsLeadership() {
    if (!_ownTtsLocks) return;
    const live = isBroadcastingLiveForTTS();
    if (!live) _ownTtsTook = false;
    if (live && !_ownTtsLeader && !_ownTtsTook) {
        _ownTtsTook = true;
        if (_ownTtsRelease) { const queued = _ownTtsRelease; _ownTtsRelease = null; queued(); }
        _ownTtsRequest(true);
        return;
    }
    const wanted = _isOwnChannelChat() || live;
    // This tab moved to another of the streamer's rooms (another stream, or offline): let the old room's lock go first.
    if (wanted && _ownTtsRelease && _ownTtsKey !== _ownTtsRoomKey()) {
        const old = _ownTtsRelease;
        _ownTtsRelease = null;
        _ownTtsLeader = false;
        old();
    }
    if (wanted && !_ownTtsRelease) {
        _ownTtsRequest(false);
    } else if (!wanted && _ownTtsRelease) {
        const release = _ownTtsRelease;
        _ownTtsRelease = null;
        _ownTtsLeader = false;
        release();
    }
}
function isOwnChannelTtsSpeaker() { _syncOwnTtsLeadership(); return _ownTtsLeader; }
window.addEventListener('openvibe-auth-changed', () => { try { _syncOwnTtsLeadership(); } catch { /* */ } });

// Is the ACTIVE chat surface the logged-in user's OWN channel? Works on every
// surface — channel page, offline chat, popout — unlike isStreaming(), which only
// exists on the broadcast page (that gap is why own-channel TTS died in popouts
// after a live-stream swap).
function _isOwnChannelChat() {
    return !!(typeof currentUser !== 'undefined' && currentUser && chatChannelUserId
        && Number(chatChannelUserId) === Number(currentUser.id));
}
// Own-channel TTS gating: live context (a stream id is joined) follows "TTS On My
// Channel When Live"; offline channel chat follows "TTS On My Channel When Offline".
function _ownChannelTtsWanted() {
    return chatStreamId ? !!chatSettings.streamingTtsEnabled : !!chatSettings.channelTtsAlways;
}

// Who this socket is chatting as, refreshed by authenticated identity updates.
let _myChatIdentity = null;
// Set before a same-socket surface rejoin (live↔offline swap) so the re-issued auth
// confirmation doesn't post a second "Chatting as …" notice.
let _suppressNextAuthNotice = false;

// A user must NEVER hear their own message's TTS locally. The speaker button under
// the input is a SENDER-side control (does your message get read out on the
// streamer's end), not a local monitor — playing it locally meant senders heard
// every message twice: once in their tab, once through the stream audio. The one
// exception is the streamer listening to their OWN channel while live (they ARE the
// audience there) — those paths deliberately don't call this filter.
function _isOwnTtsMessage(msg) {
    try {
        if (msg.sender_key && _myChatIdentity && _myChatIdentity.key) {
            return msg.sender_key === _myChatIdentity.key;
        }
        // Legacy payloads without sender_key: match by name.
        const name = String(msg.core_username || msg.username || '');
        if (!name || !_myChatIdentity) return false;
        return name === _myChatIdentity.name || (!!_myChatIdentity.core && name === _myChatIdentity.core);
    } catch { return false; }
}

// ── Cross-tab settings sync ──────────────────────────────────────────────────
// chatSettings persist in localStorage; the storage event fires in every OTHER
// tab on save, so a toggle flipped anywhere applies everywhere immediately —
// turning TTS off in one tab silences all of them instead of looking broken.
window.addEventListener('storage', (e) => {
    if (e.key !== CHAT_SETTINGS_KEY || !e.newValue) return;
    try {
        const next = JSON.parse(e.newValue);
        if (!next || typeof next !== 'object') return;
        const ttsWasOn = !!chatSettings.ttsEnabled;
        const streamTtsWasOn = !!chatSettings.streamingTtsEnabled;
        const alwaysWasOn = !!chatSettings.channelTtsAlways;
        chatSettings = { ...CHAT_SETTINGS_DEFAULTS, ...next };
        chatSettings.autoDeleteMinutes = normalizeChatAutoDeleteMinutes(chatSettings.autoDeleteMinutes);
        applyChatSettings();
        syncTTSToggleButtons();
        // TTS switched off elsewhere → stop anything already queued/speaking here too.
        if ((ttsWasOn && !chatSettings.ttsEnabled) || (streamTtsWasOn && !chatSettings.streamingTtsEnabled)
            || (alwaysWasOn && !chatSettings.channelTtsAlways)) cancelAllTTS();
    } catch { /* ignore malformed writes */ }
});

/** True when the main chat WS is connected to the user's own broadcast stream */
function _isViewingOwnBroadcastChat() {
    if (!isBroadcastingLiveForTTS()) return false;
    // If background WS exists, we navigated away from our own broadcast page
    if (_bgBroadcastStreamId) return false;
    return true;
}

function getChatTTSSettingKey(options = {}) {
    if (options.button) {
        const inBroadcastPage = !!options.button.closest('#page-broadcast');
        if (inBroadcastPage && isBroadcastingLiveForTTS()) return 'streamingTtsEnabled';
    }
    if (options.streaming || options.forceStreaming || options.page === 'broadcast') {
        return 'streamingTtsEnabled';
    }
    return 'ttsEnabled';
}

function isChatTTSEnabled(options = {}) {
    const key = getChatTTSSettingKey(options);
    return !!chatSettings[key];
}

/** Chat sound clips (soundboard + channel !sound commands) — independent of TTS. */
function isChatSoundsEnabled() {
    return chatSettings.soundsEnabled !== false;
}

/**
 * Apply the streamer's per-channel emote display size. `percent` is 50–300
 * (100 = default). Sets a CSS variable read by the .chat-emote height rules.
 */
function applyChannelEmoteScale(percent) {
    let pct = parseInt(percent, 10);
    if (!Number.isFinite(pct)) pct = 100;
    pct = Math.min(300, Math.max(50, pct));
    try { document.documentElement.style.setProperty('--chat-emote-scale', String(pct / 100)); } catch { /* no-op */ }
}

/** Returns true if TTS should fire for a message with the given source_platform string */
function _isTTSEnabledForSource(sourcePlatform) {
    const src = (sourcePlatform || '').toLowerCase();
    if (!src || src === 'native' || src === 'live') return chatSettings.ttsSrcNative !== false;
    if (src === 'kick') return chatSettings.ttsSrcKick !== false;
    if (src === 'youtube') return chatSettings.ttsSrcYoutube !== false;
    if (src === 'twitch') return chatSettings.ttsSrcTwitch !== false;
    return true; // unknown source: allow by default
}

function refreshChatTTSContext() {
    syncTTSToggleButtons();
    syncSettingsPanelUI();
}
// Initialize on load
loadChatSettings();

// ── Context menu state ───────────────────────────────────────
let activeContextMenu = null;

/**
 * Detect which chat UI is active (channel page vs broadcast page vs global chat page vs offline)
 * and return the correct input + messages container elements.
 */
function getChatEl() {
    // History renders into a detached staging element and is swapped in at once (hydrateActiveChatHistory).
    if (_chatStaging) return _chatStaging;
    // Global chat page
    const chatPage = document.getElementById('page-chat');
    if (chatPage && chatPage.classList.contains('active')) {
        return {
            input: document.getElementById('global-chat-input'),
            messages: document.getElementById('global-chat-messages'),
            isGlobal: true,
        };
    }
    // Offline channel page with global chat — only if the channel page is actually active
    const channelPage = document.getElementById('page-channel');
    if (channelPage && channelPage.classList.contains('active')) {
        const offlineArea = document.getElementById('ch-offline-area');
        if (offlineArea && offlineArea.style.display !== 'none') {
            const offlineChat = document.getElementById('offline-chat-messages');
            if (offlineChat) {
                return {
                    input: document.getElementById('offline-chat-input'),
                    messages: offlineChat,
                    isGlobal: true,
                };
            }
        }
    }
    const bcPage = document.getElementById('page-broadcast');
    const isBroadcast = bcPage && bcPage.classList.contains('active');
    if (isBroadcast) {
        return {
            input: document.getElementById('bc-chat-input'),
            messages: document.getElementById('bc-chat-messages'),
        };
    }
    const popoutMessages = document.getElementById('pc-msgs');
    if (popoutMessages) {
        return {
            input: document.getElementById('pc-input'),
            messages: popoutMessages,
            isPopout: true,
        };
    }
    return {
        input: document.getElementById('chat-input'),
        messages: document.getElementById('chat-messages'),
    };
}

function getChatRenderTargetId() {
    return getChatEl().messages?.id || null;
}

// ── The feed card: what the streamer is building, live ─────
// Vibe coding feeds live on OpenVibe.Chat (its server/feeds/, openvibe.chat/feeds): a streamer shows one on a channel
// slot, and Chat answers which feed a slot shows. Its card is Chat's own embed, framed above the chat; it folds itself
// and tells this page its height. Chat also sends the slot's chat the steps as `vibe-coding` frames (not needed here).
const FEED_ORIGIN = 'https://openvibe.chat';
const _feedCard = { key: null, frame: null, seq: 0 };

function _feedCardContext() {
    let streamData = currentStreamData;
    if ((!streamData || streamData.id !== chatStreamId) && typeof broadcastState !== 'undefined' && broadcastState?.streams && chatStreamId) {
        const stateEntry = broadcastState.streams instanceof Map
            ? broadcastState.streams.get(chatStreamId)
            : broadcastState.streams[chatStreamId];
        if (stateEntry?.streamData) {
            streamData = stateEntry.streamData;
        }
    }
    const managedStreamId = streamData?.managed_stream_id || null;
    return managedStreamId ? { managedStreamId } : null;
}

function _removeFeedCard() {
    _feedCard.seq++;
    if (_feedCard.frame) _feedCard.frame.remove();
    _feedCard.frame = null;
    _feedCard.key = null;
}

function _feedCardTheme() {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(document.body).backgroundColor || '');
    return m && (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) > 140 ? 'light' : 'dark';
}

async function refreshFeedCard() {
    const context = _feedCardContext();
    if (!context) { _removeFeedCard(); return; }
    const key = String(context.managedStreamId);
    if (_feedCard.key === key && (!_feedCard.frame || _feedCard.frame.isConnected)) return;
    _removeFeedCard();
    _feedCard.key = key;
    const seq = _feedCard.seq;
    let feed = null;
    try {
        const res = await fetch(`${FEED_ORIGIN}/api/chat/feeds?slot=${encodeURIComponent(key)}`, { credentials: 'omit' });
        feed = res.ok ? ((await res.json()).feeds || [])[0] || null : null;
    } catch { feed = null; }
    if (seq !== _feedCard.seq || !feed) return;
    const { messages } = getChatEl();
    const host = messages && (messages.closest('#chat-sidebar, .chat-sidebar, .bc-chat-sidebar, .chat-panel, .bc-ws-panel, .bc-chat-panel') || messages.parentElement);
    if (!host) return;
    const frame = document.createElement('iframe');
    frame.className = 'chat-feed-card';
    frame.title = feed.title || 'Vibe coding, live';
    frame.src = `${FEED_ORIGIN}/embed/feed/${encodeURIComponent(feed.id)}?theme=${_feedCardTheme()}`;
    const header = host.querySelector('.chat-header, .global-chat-header');
    if (header) header.after(frame); else host.prepend(frame);
    _feedCard.frame = frame;
}

window.addEventListener('message', (e) => {
    if (e.origin !== FEED_ORIGIN || !_feedCard.frame || e.source !== _feedCard.frame.contentWindow) return;
    if (!e.data || e.data.ov !== 'chat' || e.data.type !== 'feed-height') return;
    _feedCard.frame.style.height = `${Math.min(340, Math.max(42, Number(e.data.height) || 0))}px`;
});

function getFullscreenChatEls() {
    return {
        container: document.getElementById('video-container'),
        overlay: document.getElementById('fullscreen-chat-overlay'),
        messages: document.getElementById('fullscreen-chat-messages'),
        input: document.getElementById('fullscreen-chat-input'),
    };
}

function isFullscreenChatActive() {
    const { container } = getFullscreenChatEls();
    const page = document.getElementById('page-channel');
    return !!(
        chatSettings.fullscreenOverlayChat &&
        container &&
        document.fullscreenElement === container &&
        page &&
        page.classList.contains('active') &&
        document.getElementById('ch-live-area')?.style.display !== 'none'
    );
}

function clearFullscreenChatMessages() {
    const { messages } = getFullscreenChatEls();
    if (messages) messages.innerHTML = '';
}

function scheduleFullscreenChatIdle() {
    if (_fullscreenChatIdleTimer) clearTimeout(_fullscreenChatIdleTimer);
    const { container, input } = getFullscreenChatEls();
    if (!isFullscreenChatActive() || !container) return;
    if (input && document.activeElement === input) return;
    _fullscreenChatIdleTimer = setTimeout(() => {
        if (!isFullscreenChatActive()) return;
        if (input && document.activeElement === input) return;
        container.classList.add('fs-chat-idle');
    }, FULLSCREEN_CHAT_IDLE_MS);
}

function markFullscreenChatActivity() {
    const { container } = getFullscreenChatEls();
    if (!container) return;
    container.classList.remove('fs-chat-idle');
    scheduleFullscreenChatIdle();
}

function renderFullscreenChatRecent() {
    const { messages } = getFullscreenChatEls();
    if (!messages) return;
    messages.innerHTML = '';
    _fullscreenChatRecent.slice(-(_fsPortrait() ? FULLSCREEN_CHAT_MAX_MESSAGES * 6 : FULLSCREEN_CHAT_MAX_MESSAGES)).forEach(entry => {
        const el = _fsEntryEl(entry);
        messages.appendChild(el);
        scheduleFullscreenChatFade(el);
    });
    // Upright the list has its own space and scrolls: it opens at the newest, as the chat beside the player does.
    if (_fsPortrait()) messages.scrollTop = messages.scrollHeight;
}

/* 12-11 (the owner on a phone: "Chat needs to be more aware of other elements"; "there's space on mobile to just have
   the chat at the bottom"; "in full screen there should be like a button … to make it appear"; "controls are kind of
   massive"). Held upright, the picture sits at the top at the stream's own shape and the chat fills the space under it:
   its messages stay and scroll (no fading), the composer at the bottom, never over the player's bar. Held sideways on a
   phone, the chat waits behind a Chat button on the bar (a count of new messages on it); on a computer it is as before. */
const _fsPortrait = () => !!(window.matchMedia && window.matchMedia('(orientation: portrait)').matches);
const _fsPhoneSideways = () => !!(window.matchMedia && window.matchMedia('(orientation: landscape) and (pointer: coarse)').matches);
let _fsChatNew = 0;

function _fsSyncShape() {
    const { container } = getFullscreenChatEls();
    const v = document.getElementById('video-element');
    if (!container) return;
    const ar = v && v.videoWidth && v.videoHeight ? v.videoWidth / v.videoHeight : 16 / 9;
    container.style.setProperty('--fs-ar', String(Math.max(0.5, Math.min(3, ar))));
}

function _fsChatNewCount(n) {
    _fsChatNew = n;
    const badge = document.getElementById('fs-chat-new');
    if (badge) { badge.hidden = !n; badge.textContent = n > 99 ? '99+' : String(n); }
}

function toggleFullscreenChatPanel(force) {
    const { container } = getFullscreenChatEls();
    const btn = document.getElementById('btn-fs-chat');
    if (!container) return;
    const show = force === undefined ? container.classList.contains('fs-chat-hidden') : !!force;
    container.classList.toggle('fs-chat-hidden', !show);
    if (btn) { btn.setAttribute('aria-pressed', show ? 'true' : 'false'); btn.setAttribute('aria-label', show ? 'Hide chat' : 'Show chat'); }
    if (show) { _fsChatNewCount(0); renderFullscreenChatRecent(); markFullscreenChatActivity(); }
}
window.toggleFullscreenChatPanel = toggleFullscreenChatPanel;

function updateFullscreenChatOverlayState() {
    const { container, overlay, input } = getFullscreenChatEls();
    if (!container || !overlay) return;

    const active = isFullscreenChatActive();
    const was = container.classList.contains('fs-chat-enabled');
    container.classList.toggle('fs-chat-enabled', active);
    if (active) {
        _fsSyncShape();
        // Entering full screen sideways on a phone: the chat waits behind its button; upright it is always there.
        if (!was) toggleFullscreenChatPanel(!_fsPhoneSideways());
        else if (_fsPortrait()) toggleFullscreenChatPanel(true);
    } else {
        container.classList.remove('fs-chat-hidden');
        _fsChatNewCount(0);
    }
    if (!active) {
        container.classList.remove('fs-chat-idle');
        overlay.setAttribute('aria-hidden', 'true');
        if (_fullscreenChatIdleTimer) { clearTimeout(_fullscreenChatIdleTimer); _fullscreenChatIdleTimer = null; }
        return;
    }

    overlay.setAttribute('aria-hidden', 'false');
    renderFullscreenChatRecent();
    if (input) _autoResizeTextarea(input);
    markFullscreenChatActivity();
}

function scheduleFullscreenChatFade(el) {
    if (!el) return;
    // Upright, the chat has its own space under the picture: its messages stay, like the chat beside the player.
    if (_fsPortrait()) return;
    if (el._fadeTimer) clearTimeout(el._fadeTimer);
    if (el._removeTimer) clearTimeout(el._removeTimer);
    el.classList.remove('is-fading');
    el._fadeTimer = setTimeout(() => {
        el.classList.add('is-fading');
    }, FULLSCREEN_CHAT_FADE_MS);
    el._removeTimer = setTimeout(() => {
        el.remove();
    }, FULLSCREEN_CHAT_FADE_MS + 550);
}

// One fullscreen line from its kept entry: drawn again from it (renderFullscreenChatRecent) it looks the same, a relayed
// line's paid chip and linked person included (_fsRelayLine).
function _fsEntryEl(entry) {
    const el = document.createElement('div');
    el.className = `fullscreen-chat-msg ${entry.kind || 'chat'}`.trim();
    if (entry.id != null) el.dataset.lineId = String(entry.id);
    el.innerHTML = entry.html;
    _applyKnownDecor(el);
    if (typeof _chatLinkTerms === 'function') _chatLinkTerms(el);
    el._ovEntry = entry;
    _fsRelayLine(el, entry);
    return el;
}

function queueFullscreenChatEntry(entry) {
    { const { container } = getFullscreenChatEls(); if (container && container.classList.contains('fs-chat-hidden') && isFullscreenChatActive()) _fsChatNewCount(_fsChatNew + 1); }
    if (!entry?.html) return;
    _fullscreenChatRecent.push(entry);
    if (_fullscreenChatRecent.length > FULLSCREEN_CHAT_MAX_MESSAGES * 2) {
        _fullscreenChatRecent = _fullscreenChatRecent.slice(-FULLSCREEN_CHAT_MAX_MESSAGES * 2);
    }

    if (!isFullscreenChatActive()) return;

    const { messages } = getFullscreenChatEls();
    if (!messages) return;
    const el = _fsEntryEl(entry);
    // Upright: follow the newest unless the viewer scrolled up to read.
    const upright = _fsPortrait();
    const atEnd = !upright || messages.scrollHeight - messages.scrollTop - messages.clientHeight < 40;
    messages.appendChild(el);

    const keep = upright ? FULLSCREEN_CHAT_MAX_MESSAGES * 6 : FULLSCREEN_CHAT_MAX_MESSAGES;
    while (messages.children.length > keep) {
        messages.firstElementChild?.remove();
    }
    if (upright && atEnd) messages.scrollTop = messages.scrollHeight;

    scheduleFullscreenChatFade(el);
}

function buildFullscreenChatEntry(msg) {
    const badge = chatSettings.showBadges ? getBadgeHTML(msg.role) : '';
    let nameColor = relayColorFor(msg) || msg.color || msg.profile_color || getRoleColor(msg.role);
    // The fullscreen overlay is dark in every theme (.fullscreen-chat-msg): names are judged on it, always (12-10).
    nameColor = ensureReadableColor(nameColor, [12, 15, 24]);
    const displayName = esc(chatPersonLabel(msg));
    const _relayPlatform = (msg.source_platform || parseRelayUsername(msg.username || msg.displayName || '').platform || '').toLowerCase();
    const _relayBadge = relayBadgeHTML(_relayPlatform);
    const _visibleName = _relayBadge ? esc((msg.username || msg.displayName || '').replace(/^\[[^\]]+\]\s*/, '')) : displayName;
    const rawText = msg.message || msg.text || '';
    const text = (typeof parseEmotes === 'function') ? parseEmotes(rawText) : esc(rawText);
    const replyLine = msg.reply_to ? `<div style="font-size:0.72em;opacity:0.5;margin-bottom:1px"><i class="fa-solid fa-reply fa-flip-horizontal" style="font-size:0.65em"></i> @${esc(msg.reply_to.display_name || msg.reply_to.displayName || msg.reply_to.username || 'unknown')}</div>` : '';
    const nameAttrs = chatNameAttrs(msg);
    // A relayed line (as buildChatMessageEl tells one) keeps what ov-relay-lines draws on it: what was paid, and the person.
    const relay = msg.role === 'external' || isRelayPlatform(_relayPlatform) ? { platform: _relayPlatform, metadata: msg.metadata,
        colour: relayColorFor(msg) || '', line: msg.line_person && typeof msg.line_person === 'object' ? msg.line_person : null } : undefined;
    return {
        kind: 'chat',
        relay,
        html: `${replyLine}<div class="fullscreen-chat-meta"><span class="fullscreen-chat-user"${nameAttrs} data-user-id="${esc(String(msg.user_id || ''))}" style="color:${esc(nameColor)}">${badge}${_relayBadge}${window.ovChatAiMark.html(msg)}${_visibleName}</span></div><div class="fullscreen-chat-text">${text}</div>`,
    };
}

function setupFullscreenChatOverlay() {
    document.addEventListener('fullscreenchange', updateFullscreenChatOverlayState);
    // Turning the phone moves the chat (under the picture, or behind its button); a new stream shape moves the picture.
    try { window.matchMedia('(orientation: portrait)').addEventListener('change', updateFullscreenChatOverlayState); } catch { /* an older browser */ }
    document.getElementById('video-element')?.addEventListener('resize', () => { if (isFullscreenChatActive()) _fsSyncShape(); });
    document.addEventListener('keydown', () => {
        if (isFullscreenChatActive()) markFullscreenChatActivity();
    }, { passive: true });
    document.addEventListener('focusin', (e) => {
        if (e.target?.id === 'fullscreen-chat-input') markFullscreenChatActivity();
    });
    document.addEventListener('focusout', (e) => {
        if (e.target?.id === 'fullscreen-chat-input') scheduleFullscreenChatIdle();
    });
    ['mousemove', 'mousedown', 'touchstart'].forEach(type => {
        document.addEventListener(type, (e) => {
            const { container } = getFullscreenChatEls();
            if (!container || !isFullscreenChatActive()) return;
            if (e.target === container || container.contains(e.target)) markFullscreenChatActivity();
        }, { passive: true });
    });
}

/**
 * History without jumps: (1) this room's last local copy paints at once; (2) the fetched history renders
 * into a detached element and is swapped in with one DOM operation, the reader kept where they were, older
 * rows added above a piece at a time; (3) rows that arrived live during the fetch are re-added. A newer
 * hydrate (room switch) makes an older one give up (generation check).
 */
let _chatStaging = null;
let _chatHydrating = false;
let _chatLiveDuringHydrate = [];
let _chatLiveCrossfeedDuringHydrate = [];
let _chatHydrateGen = 0;
let _chatRejoinGen = 0;
let _chatHydrateRoom = null;
const _chatDelivery = new Map();
// Live notices (system lines, stream events, donations, goals) shown while history is fetched: the swap
// replaces the pane, so they are put back after it (the shown node itself, or a quiet re-render of a
// stream event), in arrival order with the raced chat rows. Their sound, particles and fullscreen
// entry already happened once.
let _chatLiveNoticesDuringHydrate = [];
let _chatLiveSeq = 0;
const _chatLiveSeqOf = new WeakMap();
const _chatId = (id) => id == null || id === '' ? null : String(id);
const _chatActiveScope = () => chatChannelUserId ? `c${chatChannelUserId}` : _chatRoomKey(chatStreamId);
function _chatDeliveryState(scope) {
    let state = _chatDelivery.get(scope);
    if (!state) {
        state = { ids: new Set(), ranges: [], clearedAt: 0, afterClear: new Set() };
        _chatDelivery.set(scope, state);
        const oldest = _chatDelivery.size > 8 && [..._chatDelivery.keys()].find((key) => key !== 'global' && key !== scope);
        if (oldest) _chatDelivery.delete(oldest);
    }
    return state;
}
function _chatRemember(set, id) {
    if (id == null) return;
    set.delete(id);
    set.add(id);
    if (set.size > 2000) set.delete(set.values().next().value);
}
const _chatRememberDropped = (id, scope) => _chatRemember(_chatDeliveryState(scope).ids, _chatId(id));
function _chatMsgTimeMs(msg) {
    const stamp = msg?.timestamp ?? msg?.created_at;
    return stamp == null || stamp === '' ? NaN : _parseMsgTime(stamp).getTime();
}
function _chatGlobalPost(msg) {
    if ([true, 1, '1', 'true'].includes(msg.is_global)) return true;
    if ([false, 0, '0', 'false'].includes(msg.is_global)) return false;
    return !(msg.stream_id || msg.source_stream_id || msg.channel_user_id || msg.stream_channel || msg.source_channel);
}
function _chatInRange(msg, scope, range) {
    const t = _chatMsgTimeMs(msg);
    if (!Number.isFinite(t) || t < range.from || t > range.to) return false;
    if (scope === 'global') return _chatGlobalPost(msg); // Global time purge excludes stream mirrors.
    return !range.stream || _chatId(msg.stream_id || msg.source_stream_id) === range.stream;
}
// Rows that came over a socket (added while no history is rendering). Their expiry follows _chatLineExpired's rule:
// judged against the server's own send time, so a browser clock that runs fast never hides a live line. Fetched and
// cached rows go by this browser's clock. An expiry that cannot be read counts as passed.
const _chatSocketRows = new WeakSet();
function _chatNoteSocketRow(msg) {
    if (msg && typeof msg === 'object' && !_loadingHistory) _chatSocketRows.add(msg);
}
const _chatExpiryRaw = (msg) => msg && (msg.auto_delete_at || msg.expires_at || msg.expire_at);
function _chatExpired(msg) {
    const raw = _chatExpiryRaw(msg);
    if (!raw) return false;
    return _chatLineExpired({ auto_delete_at: raw, timestamp: msg.timestamp }, _chatSocketRows.has(msg) ? undefined : Date.now());
}
// When this browser takes a drawn row down: its expiry, moved onto this browser's clock for a socket row.
function _chatExpiresAt(msg) {
    const raw = _chatExpiryRaw(msg);
    const until = raw ? _parseMsgTime(raw).getTime() : NaN;
    if (!Number.isFinite(until) || !_chatSocketRows.has(msg)) return until;
    const sent = msg.timestamp ? _parseMsgTime(msg.timestamp).getTime() : NaN;
    return Number.isFinite(sent) ? Date.now() + (until - sent) : until;
}
function _chatMessageGone(msg) {
    return !!msg && (!!msg.deleted_at || ['is_deleted', 'deleted', 'removed', 'is_removed', 'is_filtered', 'expired']
        .some((k) => [true, 1, '1', 'true'].includes(msg[k])) || _chatExpired(msg));
}
function _chatObserveRemoved(rows, scope) {
    const gone = (rows || []).filter((m) => _chatId(m?.id) != null && _chatMessageGone(m)).map((m) => m.id);
    if (gone.length) removeMessagesFromDom(gone, scope);
}
function _chatKeep(msg, scope, live = false) {
    if (!msg || _chatMessageGone(msg)) return false;
    const state = _chatDelivery.get(scope);
    if (!state) return true;
    const id = _chatId(msg.id);
    if (state.ids.has(id) || state.ranges.some((r) => _chatInRange(msg, scope, r))) return false;
    if (!state.clearedAt) return true;
    // Received socket frames are ordered after a clear on that source. Fetched/cached rows must
    // be newer than the normal clear time or known from a post-clear live arrival.
    if (live) { _chatRemember(state.afterClear, id); return true; }
    return state.afterClear.has(id) || _chatMsgTimeMs(msg) > state.clearedAt;
}
function _chatQueuePending(queue, msg) {
    const id = _chatId(msg.id);
    if (id == null || !queue.some((m) => _chatId(m.id) === id)) { queue.push(msg); _chatLiveSeqOf.set(msg, ++_chatLiveSeq); }
}
// A notice drawn live (never from history) while history is being fetched.
function _chatHoldNotice(entry) {
    if (_chatHydrating && !_loadingHistory) _chatLiveNoticesDuringHydrate.push({ ...entry, seq: ++_chatLiveSeq });
}
// A live notice the history swap took off the pane, unless it was removed meanwhile or history has the same row.
function _chatPutBackNotice(container, n) {
    if (n.ev) {
        if (_chatKeepEvent(n.ev)) renderStreamEventCard(n.ev, { ...n.opts, replay: true });
        return;
    }
    const el = n.node;
    // A restart line of an event the history brought too: one is enough.
    if (el?.dataset?.streamEvId && container.querySelector(`.chat-divider[data-stream-ev-id="${CSS.escape(el.dataset.streamEvId)}"]`)) return;
    if (!el || el.classList.contains('chat-msg-deleted') || el.isConnected) return;
    const id = _chatId(el.dataset.msgId);
    if (id != null && _chatRowAlreadyRendered(container, id, el.dataset.chatScope || _chatActiveScope())) return;
    el.classList.remove('chat-msg-new');   // already shown once: no second entrance
    container.appendChild(el);
    scrollChat();
}

// Stream events (device, source, reconnect cards) have ids of their own, so a clear fences them by time only.
function _chatKeepEvent(ev, scope = _chatActiveScope()) {
    const clearedAt = _chatDelivery.get(scope)?.clearedAt;
    return !!ev && (!clearedAt || _chatMsgTimeMs(ev) > clearedAt);
}
function _chatDropPendingQueues(match) {
    _chatLiveDuringHydrate = _chatLiveDuringHydrate.filter((m) => !match(m, _chatActiveScope()));
    _chatLiveCrossfeedDuringHydrate = _chatLiveCrossfeedDuringHydrate.filter((m) => !match(m, 'global'));
}
let _chatExpiryTimer = null, _chatExpiryDue = Infinity;
function _chatScheduleExpiry(at) {
    if (!Number.isFinite(at) || at >= _chatExpiryDue) return;
    clearTimeout(_chatExpiryTimer);
    _chatExpiryDue = at;
    _chatExpiryTimer = setTimeout(() => {
        _chatExpiryDue = Infinity;
        const ids = new Map();
        document.querySelectorAll('.chat-msg[data-chat-until]:not(.chat-msg-deleted)').forEach((el) => {
            const until = Number(el.dataset.chatUntil);
            if (until > Date.now()) { _chatScheduleExpiry(until); return; }
            const id = _chatId(el.dataset.msgId), scope = el.dataset.chatScope;
            if (id == null) { _fadeRemoveMsg(el); return; }
            if (!ids.has(scope)) ids.set(scope, []);
            ids.get(scope).push(id);
        });
        for (const [scope, gone] of ids) removeMessagesFromDom(gone, scope);
    }, Math.max(0, Math.min(2147483647, at - Date.now())));
}
function _chatMarkRow(el, msg, scope) {
    el.dataset.chatScope = scope;
    const id = _chatId(msg.id);
    if (id != null) el.dataset.msgId = id;
    const at = msg.timestamp ?? msg.created_at ?? msg.at;
    if (at != null) el.dataset.timestamp = at;
    const stream = msg.stream_id || msg.source_stream_id;
    if (stream != null) el.dataset.chatStream = String(stream);
    else delete el.dataset.chatStream;
    el.dataset.chatGlobalPost = _chatGlobalPost(msg) ? '1' : '0';
    const until = _chatExpiresAt(msg);
    if (Number.isFinite(until)) { el.dataset.chatUntil = String(until); _chatScheduleExpiry(until); }
    else delete el.dataset.chatUntil;
}
const _chatRowData = (el) => ({ id: el.dataset.msgId, timestamp: el.dataset.timestamp, stream_id: el.dataset.chatStream, is_global: el.dataset.chatGlobalPost });
function _chatAlreadyShown(row, scope) {
    if (!row) return false;
    if (scope !== 'global' && row.dataset.chatScope === 'global') { row.remove(); return false; }
    return true;
}
function _chatRowAlreadyRendered(container, id, scope = _chatActiveScope()) {
    if (id == null) return false;
    const staged = _chatStaging?.skipIds?.get(id);
    return _chatAlreadyShown(container?.querySelector(`[data-msg-id="${CSS.escape(id)}"]:not(.chat-msg-deleted)`)
        || (staged?.isConnected ? staged : null), scope);
}

let _fcwHistoryBuffer = null;
function _renderHistoryOffscreen(chatEl, payload, widget = true, skipIds = null, skipEvents = null) {
    const staging = document.createElement('div');
    _chatStaging = { ...chatEl, messages: staging, skipIds, skipEvents };
    _fcwHistoryBuffer = [];
    const prevLoading = _loadingHistory;
    _loadingHistory = true;
    try { _renderHistoryPayload(payload); } finally { _chatStaging = null; _loadingHistory = prevLoading; }
    if (chatEl.messages.id === 'bc-chat-messages') {
        // Cached, fetched and paged-in rows use their original times, including rich cards.
        const times = new Map();
        for (const msg of [...(payload?.data?.messages || []), ...(payload?.globalMsgs || [])]) {
            if (msg.id != null && msg.timestamp) times.set(String(msg.id), _parseMsgTime(msg.timestamp).getTime());
        }
        for (const row of staging.children) {
            const id = row.dataset.msgId || row.dataset.deployId;
            row._chatHistoryAt = times.get(id)
                ?? Number(row.dataset.lastAt || row.dataset.evAt || 0);
        }
    }
    // The floating widget gets the same history, once, in the background (it is hidden on most
    // pages; mirroring 500 rows into it one by one cost as much as rendering the main chat).
    const forWidget = widget ? _fcwHistoryBuffer.slice(-200) : [];
    _fcwHistoryBuffer = null;
    // These rows were given to the reader of now: once somebody else is here (signed out before the browser was idle), they are not drawn.
    const widgetGen = _fcwGen;
    if (forWidget.length) _idle(() => { if (widgetGen !== _fcwGen) return; const prev = _loadingHistory; _loadingHistory = true; try { forWidget.forEach((m) => _fcwAddMessage(m)); } finally { _loadingHistory = prev; } });
    return staging;
}
const _idle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 1200 }) : setTimeout(fn, 60));

/** A payload as pieces in time order (as the renderer merges them), newest first: `first` rows, then `n` each. */
function _historyPieces(p, n, first = n) {
    if (!p || !p.data) return [p];
    const t = (m) => { const d = Date.parse(String(m.timestamp || '').replace(' ', 'T')); return isNaN(d) ? 0 : d; };
    const scope = p.kind === 'global' ? 'global' : _chatActiveScope();
    _chatObserveRemoved(p.data.messages, scope);
    _chatObserveRemoved(p.globalMsgs, 'global');
    const seen = new Set();
    const unique = (rows, source) => (rows || []).filter((m) => {
        const id = _chatId(m?.id);
        if (!_chatKeep(m, source) || (id != null && seen.has(id))) return false;
        if (id != null) seen.add(id);
        return true;
    });
    // Prefer the original room's row before detaching older history chunks.
    const all = unique(p.data.messages, scope).map((m) => [m, 0])
        .concat(unique(p.globalMsgs, 'global').map((m) => [m, 1]))
        .concat((p.data.events || []).map((e) => [e, 2]))
        .sort((a, b) => t(a[0]) - t(b[0]));
    const out = [];
    for (let end = all.length, k = first; end > 0; end -= k, k = n) {
        const part = all.slice(Math.max(0, end - k), end);
        out.push({ ...p, data: { ...p.data,
            messages: part.filter((x) => x[1] === 0).map((x) => x[0]),
            events: part.filter((x) => x[1] === 2).map((x) => x[0]) },
            globalMsgs: part.filter((x) => x[1] === 1).map((x) => x[0]) });
    }
    if (out.length) return out;
    if (!p.data.messages?.length && !p.globalMsgs?.length && !p.data.events?.length) return [p];
    return [{ ...p, data: { ...p.data, messages: [], events: [] }, globalMsgs: [] }];
}

function _swapChatHistory(container, staging) {
    const pinned = _chatPinned || !container.children.length;
    // Read only when it is used (11-29): pinned (as a page opens), the old position is not needed, and reading it forced
    // a layout of the page while it was still being built (a live channel's phone load at 4x CPU).
    const fromBottom = pinned ? 0 : container.scrollHeight - container.scrollTop;
    const status = container.querySelector(':scope > .chat-conn-status');
    // A divider this page drew (a switch: not in Chat's history) stays, at its time; one from a stream event comes back with the history.
    const dividers = [...container.querySelectorAll(':scope > .chat-divider:not([data-stream-ev-id])')];
    container.replaceChildren(...staging.childNodes);
    for (const d of dividers) {
        // The history has it when one of its own stands at about the same time, not when some restart of hours ago does.
        if ([...container.querySelectorAll(`:scope > .chat-divider[data-kind="${d.dataset.kind}"]`)].some((el) => Math.abs(Number(el.dataset.at || 0) - Number(d.dataset.at || 0)) <= _CHAT_DIVIDER_FOLD_MS)) continue;
        const after = [...container.querySelectorAll(':scope > .chat-msg[data-timestamp]')].find((el) => _parseMsgTime(el.dataset.timestamp).getTime() > Number(d.dataset.at || 0) + 1000);
        container.insertBefore(d, after || null);
    }
    if (status) container.appendChild(status);
    container.scrollTop = pinned ? container.scrollHeight : Math.max(0, container.scrollHeight - fromBottom);
    renderChatStreamHops();
}

function _chatRoomKey(streamId) {
    if (streamId) return `s${streamId}`;
    if (chatChannelUserId) return `c${chatChannelUserId}`;
    return 'global';
}

async function _fetchHistoryPayload(streamId) {
    if (streamId) {
        const [data, globalMsgs] = await Promise.all([api(`/chat/${streamId}/history?limit=500`), _fetchGlobalHistoryForMerge()]);
        return { kind: 'stream', data, globalMsgs };
    }
    if (chatChannelUserId) {
        const [data, globalMsgs] = await Promise.all([api(`/chat/channel/${chatChannelUserId}/history?limit=500`), _fetchGlobalHistoryForMerge()]);
        return { kind: 'channel', data, globalMsgs };
    }
    return { kind: 'global', data: await api('/chat/global/history?limit=500') };
}

function _renderHistoryPayload(p) {
    if (!p || !p.data) return;
    if (p.kind === 'global') _renderGlobalHistoryMessages(p.data.messages || []);
    else _renderChatHistoryData(p.data, p.globalMsgs || []);
}

/**
 * Pages without a chat pane (home, VODs, pastes…) only have the floating widget. History used to
 * be fetched exclusively through the main pane's hydrate, so the widget opened empty there and
 * stayed empty until someone typed. Fill it directly: cached copy first, then the network.
 */
let _fcwHydratedAt = 0, _fcwHydrating = false, _fcwRefreshedAt = 0, _fcwSendRetries = 0, _fcwGen = 0;
const _FCW_PAGE = '/chat/global/history?limit=500';
/**
 * Bring the widget up to date: empty → the cached copy, then a delta from its cursor; rows → a delta (ids newer than
 * the newest row); a gap too large (`complete:false`) → a fresh page. On every open, (re)connect, tab focus and coming
 * back online (a 10-minute guard left stale rows after the router tore the socket down); a short throttle merges them.
 */
async function hydrateWidgetOnly({ reason = 'open' } = {}) {
    const container = document.getElementById('fcw-messages');
    if (!container || _fcwHydrating) return;
    const hasRows = !!container.querySelector('.chat-msg');
    if (hasRows && _fcwLastId && Date.now() - _fcwRefreshedAt < 1500) return;
    _fcwHydrating = true;
    // An answer asked for by the account that was here before (signed out while it came: _chatReaderChanged) is that
    // account's: neither drawn nor kept in this browser's copy.
    const gen = _fcwGen, stale = () => gen !== _fcwGen;
    let cardsRead = false;
    const feed = (rows) => {
        if (!Array.isArray(rows) || !rows.length) return 0;
        const prev = _loadingHistory; _loadingHistory = true;
        try { rows.slice(-200).forEach((m) => _fcwAddMessage(m)); } finally { _loadingHistory = prev; }
        _fcwScrollToBottom();
        return rows.length;
    };
    const fresh = async () => {
        const page = await api(_FCW_PAGE);
        if (stale()) return;
        container.replaceChildren();
        _fcwIds.clear(); _fcwLastId = 0;
        feed(page && page.messages);
        _chatEvLiveNewsList(page?.messages);
        const visible = getChatEl().messages?.querySelectorAll(_CHAT_EV_GLOBAL_CARD);
        const covered = new Set((Array.isArray(page?.messages) ? page.messages : []).filter(m => typeof m.live_card?.live === 'boolean').map(m => String(m.id)));
        cardsRead = !visible || [...visible].every(el => covered.has(el.dataset.evId));
        try { _chatCacheWrite('global', { kind: 'global', data: page }); } catch { /* */ }
    };
    try {
        if (!hasRows) {
            const cached = _chatCacheRead('global');
            if (cached) feed(cached.data.messages);
            try { if (typeof loadEmotes === 'function') await loadEmotes(); } catch { /* plain text is fine */ }
            if (stale()) return;
        }
        if (_fcwLastId) {
            const d = await api(`/chat/global/history?after_id=${_fcwLastId}&limit=200`);
            if (stale()) return;
            if (!d || d.complete === false) await fresh();
            else {
                if (d.messages && d.messages.length) { feed(d.messages); _fcwCacheAppend(d.messages); }
                // What was deleted while the widget was away (Chat returns deleted_ids with cursor reads).
                if (Array.isArray(d.deleted_ids) && d.deleted_ids.length) removeMessagesFromDom(d.deleted_ids, 'global');
                _chatEvLiveNewsList(d.live_cards);
                cardsRead = Array.isArray(d.live_cards);
            }
        } else {
            await fresh();
        }
        if (stale()) return;
        _fcwHydratedAt = _fcwRefreshedAt = Date.now();
        return cardsRead;
    } catch (err) {
        console.warn(`[chat] widget history (${reason}) failed:`, err && err.message);
    } finally { if (!stale()) _fcwHydrating = false; }
}
/**
 * Whose rows these are. Chat gives who moderates the lines automod holds back (`held`, drawn red with Show and Delete)
 * and a writer their own held line, and both were drawn for that account. Signed out (or another account in this page)
 * the red rows go from every list, and the floating window's list, which outlives pages and only asks for what came
 * after its newest row, starts again as the one here now. Signing in from a guest loses nothing a guest may not see.
 */
function _chatReaderNow() {
    return (typeof currentUser !== 'undefined' && currentUser && currentUser.id != null) ? `u${currentUser.id}` : 'anon';
}
let _chatReaderSeen = _chatReaderNow();   // who this page's rows are drawn for from the start
function _chatReaderChanged() {
    const was = _chatReaderSeen, now = _chatReaderNow();
    _chatReaderSeen = now;
    if (was === now || (now !== 'anon' && (was === null || was === 'anon'))) return false;
    document.querySelectorAll('.chat-msg.chat-msg-held').forEach((el) => el.remove());
    // Chat gives a writer their own held line unmarked (it looks posted to them): every row of the account that left
    // goes too, its public ones coming back with the next reader's history (_chatReaderRehydrate).
    const wasId = /^u(.+)$/.exec(was || '')?.[1];
    if (wasId) {
        document.querySelectorAll(`.chat-msg [data-user-id=${JSON.stringify(wasId)}]`).forEach((name) => name.closest('.chat-msg')?.remove());
    }
    clearFullscreenChatMessages();
    _fullscreenChatRecent = [];
    // The room's copy in the making belongs to who left: it is dropped, with its timer, and a read of theirs that is still
    // on its way (a history, a rejoin's catch-up) is not drawn or kept for the next reader.
    _chatCacheForget();
    _chatEvCardStates.clear();
    _chatHydrateGen++;
    _chatRejoinGen++;
    _chatHydrating = false;
    _fcwGen++;
    _fcwHydrating = false;
    const container = document.getElementById('fcw-messages');
    if (!container) return true;
    const had = !!container.querySelector('.chat-msg');
    container.replaceChildren();
    _fcwIds.clear(); _fcwLastId = 0;
    if (_fcwOpen || had) hydrateWidgetOnly({ reason: 'account' }).catch(() => {});
    return true;
}
/** The main pane drawn again for who is here now (no new socket was built to bring their history). */
function _chatReaderRehydrate() {
    const { messages } = getChatEl();
    if (messages && (_chatActive || messages.querySelector('.chat-msg'))) hydrateActiveChatHistory(chatStreamId, { clear: true }).catch(() => {});
}
/**
 * A viewer who stayed through a break and re-joined the same channel's new live part keeps the
 * already-rendered scrollback (initChat's same-channel branch). Fetch the new part's history/events
 * and append only rows not already on screen: events dedupe by their durable stream-event id and
 * messages by message id, so a persisted resume card is caught up without duplicating anything
 * that arrived live over the socket.
 */
async function _catchUpRejoinedStream(streamId, container) {
    if ((!streamId && !chatChannelUserId) || !container) return;
    const gen = ++_chatRejoinGen;
    const current = () => gen === _chatRejoinGen && chatStreamId === streamId && getChatEl().messages === container;
    // Only what is newer than the newest line on screen (Chat's history spans the channel, so the lines of the stream
    // before are still the room's); without one on screen, the newest page.
    const after = _chatNewestId(container);
    const base = streamId ? `/chat/${streamId}/history` : `/chat/channel/${chatChannelUserId}/history`;
    let data = null;
    try { data = await api(`${base}?${after ? `after_id=${after}&` : ''}limit=500`); } catch { if (current()) _chatStaleLater(container); return; }
    if (!data || !current()) return;
    const room = _chatRoomKey(streamId);
    if (after && data.complete === false) {
        // More was said than one read brings: the newest page, drawn as a room's history is.
        container.dataset.room = room;
        return hydrateActiveChatHistory(streamId);
    }
    const scope = _chatActiveScope();
    _chatObserveRemoved(data.messages, scope);
    if (after && Array.isArray(data.deleted_ids) && data.deleted_ids.length) removeMessagesFromDom(data.deleted_ids, scope);
    // The new stream's live slots: the bar above the chat must not name the stream this is.
    if (Array.isArray(data.liveSlots)) chatLiveSlots = data.liveSlots;
    if (data.activeManagedId != null) chatCurrentManagedId = data.activeManagedId;
    renderChatStreamHops();
    const rows = [];
    const stamp = (v) => { const t = Date.parse(String(v || '').replace(' ', 'T')); return isNaN(t) ? 0 : t; };
    for (const ev of (data.events || [])) {
        if (!ev || ev.id == null || !_chatKeepEvent(ev, scope)) continue;
        rows.push({ t: stamp(ev.timestamp), kind: 'event', ev, id: String(ev.id) });
    }
    for (const m of (data.messages || [])) {
        if (!m || m.id == null) continue;
        rows.push({ t: stamp(m.timestamp), kind: 'message', m, id: String(m.id) });
    }
    rows.sort((a, b) => a.t - b.t || (a.kind === 'event' ? 0 : 1) - (b.kind === 'event' ? 0 : 1));
    const prevLoading = _loadingHistory;
    _loadingHistory = true;
    try {
        for (const row of rows) {
            if (!current()) return;
            const previous = container.lastElementChild;
            if (row.kind === 'event') {
                if (container.querySelector(`[data-stream-ev-id="${CSS.escape(row.id)}"]`)) continue;
                renderStreamEventCard(row.ev, { isGlobal: !!chatSettings.showTimestamps });
            } else {
                if (_chatRowAlreadyRendered(container, row.id, scope)) continue;
                _renderHistoryMainMsg(row.m);
            }
            if (container.id === 'bc-chat-messages' && container.lastElementChild !== previous) {
                const stamp = (row.m || row.ev).timestamp;
                container.lastElementChild._chatHistoryAt = stamp ? _parseMsgTime(stamp).getTime() : 0;
            }
        }
    } finally {
        _loadingHistory = prevLoading;
    }
    container.dataset.room = room;
    container.dataset.channel = chatChannelUserId ? String(chatChannelUserId) : '';
    _chatStaleDone(container);
    if (chatSettings.autoScroll && _chatPinned) scrollChatToBottom();
}

/** Delta rows extend the cached global copy so the next cold open starts from them. */
function _fcwCacheAppend(rows) {
    if (!_chatCacheMayKeep()) return;
    try {
        const key = _chatCacheKey('global');
        const raw = localStorage.getItem(key);
        const entry = raw ? JSON.parse(raw) : { kind: 'global', data: { messages: [] } };
        _chatCacheOwn(entry);
        const seen = new Set((entry.data.messages || []).map((m) => String(m.id)));
        for (const m of rows) {
            const id = _chatId(m?.id);
            if (id != null && !seen.has(id) && _chatKeep(m, 'global')) { entry.data.messages.push(m); seen.add(id); }
        }
        if (entry.data.messages.length > _CHAT_CACHE_ROWS) entry.data.messages.splice(0, entry.data.messages.length - _CHAT_CACHE_ROWS);
        entry.at = Date.now();
        localStorage.setItem(key, JSON.stringify(entry));
    } catch { /* best effort */ }
}
/** The widget refreshes itself whenever the page comes back: tab focus, network back, socket back. */
function _fcwRefreshIfRelevant(reason) {
    const container = document.getElementById('fcw-messages');
    if (!container) return;
    if (!_fcwOpen && !container.querySelector('.chat-msg')) return; // never opened: nothing to keep current
    return hydrateWidgetOnly({ reason }).catch(() => {});
}

async function hydrateActiveChatHistory(streamId, { clear = false } = {}) {
    const chatEl = getChatEl();
    const { messages } = chatEl;
    if (!messages) { if (!streamId) hydrateWidgetOnly(); return; }
    const gen = ++_chatHydrateGen;
    const room = _chatRoomKey(streamId);
    const channel = chatChannelUserId ? String(chatChannelUserId) : '';
    _watchChatPin(messages);

    // 1. Instant paint from this browser's last copy of the room.
    const roomChanged = messages.dataset.room !== room;
    // Another stream of the same channel: its history is the channel's, so the lines on screen stay and only the newer
    // ones are read. A stored copy is painted only into an empty chat (12-28: it replaced lines a minute old with ones
    // two hours old, and nothing told the reader).
    if (roomChanged && !clear && channel && messages.dataset.channel === channel && _chatNewestId(messages)) {
        _chatHydrating = false;
        return _catchUpRejoinedStream(streamId, messages);
    }
    if (roomChanged || clear || !messages.querySelector('.chat-msg')) {
        const cached = _chatCacheRead(room);
        if (cached) {
            _chatPinned = true;
            _swapChatHistory(messages, _renderHistoryOffscreen(chatEl, _historyPieces(cached, 50)[0]));
            messages.dataset.room = room;
            messages.dataset.channel = channel;
        } else if (clear || roomChanged) {
            messages.innerHTML = '<div class="chat-loading-history"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Loading history…</div>';
            messages.dataset.room = room;
            messages.dataset.channel = channel;
        }
    }

    if (_chatHydrateRoom !== room || !_chatHydrating) {
        _chatLiveDuringHydrate = [];
        _chatLiveCrossfeedDuringHydrate = [];
        _chatLiveNoticesDuringHydrate = [];
    }
    _chatHydrateRoom = room;
    _chatHydrating = true;
    let payload = null;
    try {
        // Emotes first — otherwise parseEmotes falls back to plain text and historical messages show
        // raw codes (e.g. "PepeD"). Deduped with the connect-time load, so it's a single fetch; it runs
        // alongside the history request instead of before it.
        const emotes = (typeof loadEmotes === 'function') ? Promise.resolve(loadEmotes(streamId)).catch(() => { }) : null;
        // At most 1.5 s on the emotes (2026-11-20: Chat's emote list took 8 s while a provider did not answer, and every
        // chat's history waited on it): a few codes as text beat an empty chat.
        const emotesOrLate = emotes ? Promise.race([emotes, new Promise((r) => setTimeout(r, 1500))]) : null;
        [payload] = await Promise.all([_fetchHistoryPayload(streamId), emotesOrLate, chatEl.isGlobal ? _friendlyEnsureRules() : null]);
    } catch {
        payload = null;
    } finally {
        if (gen === _chatHydrateGen) _chatHydrating = false;
    }
    if (gen !== _chatHydrateGen) return; // a newer room took over
    const now = getChatEl();
    if (now.messages !== messages) return;  // the page changed under us

    if (payload) {
        // The newest 50 rows first (more than a chat pane shows); older scrollback goes above them 10 rows at a
        // time, as many as fit in each idle moment, so no task blocks a phone (all 1000 rows at once took 2.7 s;
        // 25 rows were still ~75 ms), keeping the reader where they are.
        const pieces = _historyPieces(payload, 10, 50);
        _swapChatHistory(messages, _renderHistoryOffscreen(now, pieces[0]));
        messages.dataset.room = room;
        messages.dataset.channel = channel;
        _chatStaleDone(messages);
        _chatCacheWrite(room, payload);
        // 3. Live messages that raced the fetch (main timeline and cross-feed), merged by stable id with the
        // swapped history and each other; deletion/expiry/removal notices issued during the fetch win.
        const seq = (m) => _chatLiveSeqOf.get(m) || 0;
        const late = _chatLiveDuringHydrate.map((m) => ({ seq: seq(m), run: () => { if (_chatKeep(m, _chatActiveScope())) addChatMessage(m); } }))
            .concat(_chatLiveCrossfeedDuringHydrate.map((m) => ({ seq: seq(m), run: () => { if (_chatKeep(m, 'global')) _handleGlobalFeedMessage(m); } })))
            .concat(_chatLiveNoticesDuringHydrate.map((n) => ({ seq: n.seq, run: () => _chatPutBackNotice(messages, n) })));
        _chatLiveDuringHydrate = [];
        _chatLiveCrossfeedDuringHydrate = [];
        _chatLiveNoticesDuringHydrate = [];
        late.sort((a, b) => a.seq - b.seq).forEach((x) => x.run());
        // Older rows as the reader scrolls up to them (a sentinel above the oldest row, 400 px ahead), so a visit does
        // not build ~1000 rows a phone then has to lay out on every new message. 11-29: no rows built ahead in idle
        // moments either. That built ~150 more at every load (201 rows, 2,722 of an offline channel's 7,371 nodes, for
        // a 238 px box below a phone's fold), ten rows a task with two forced layouts each: ~1.1 s of a phone's load at
        // 4x CPU, the long tasks that held the offline picture's paint. Without IntersectionObserver: the idle way.
        let i = 1, more = null, io = null;
        const stale = () => gen !== _chatHydrateGen || getChatEl().messages !== messages;
        const add = (max, dl) => {
            const top = messages.scrollTop, h = messages.scrollHeight, stick = _chatPinned && h - top - messages.clientHeight < 80;
            let n = 0;
            do {
                const seen = (selector, attr) => new Map([...messages.querySelectorAll(selector + ':not(.chat-msg-deleted)')].map((el) => [el.dataset[attr], el]));
                const ids = seen('.chat-msg[data-msg-id]', 'msgId');
                const events = seen('[data-ev-key]', 'evKey');
                const rows = _renderHistoryOffscreen(getChatEl(), pieces[i++], false, ids, events).childNodes;
                if (more) more.after(...rows); else messages.prepend(...rows);
            } while (i < pieces.length && ++n < max && (!dl || dl.timeRemaining() > 20));
            messages.scrollTop = stick ? messages.scrollHeight : top + messages.scrollHeight - h;
            if (i >= pieces.length && more) { io.disconnect(); more.remove(); more = null; }
        };
        const older = () => i < pieces.length && _idle((dl) => {
            if (stale()) return;
            if (!window.IntersectionObserver) { add(Infinity, dl); return older(); }
            more = document.createElement('div');
            more.className = 'chat-history-more';
            messages.prepend(more);
            io = new IntersectionObserver((es) => { if (stale()) io.disconnect(); else if (es.some((e) => e.isIntersecting)) add(5); }, { root: messages, rootMargin: '400px 0px 0px 0px' });
            io.observe(more);
        });
        older();
    } else {
        _chatLiveDuringHydrate = [];
        _chatLiveCrossfeedDuringHydrate = [];
        _chatLiveNoticesDuringHydrate = [];
        messages.querySelector(':scope > .chat-loading-history')?.remove();
        _chatStaleLater(messages);
    }

    applyChatSettings();
    if (_chatPinned) scrollChatToBottom();
    _fcwScrollToBottom();
}

/** The newest id of the room's own lines on screen (a cross-feed line has an id of the site-wide chat). */
function _chatNewestId(container) {
    let max = 0;
    for (const el of container.querySelectorAll('.chat-msg[data-msg-id]:not(.chat-msg-deleted)')) {
        if (el.dataset.chatScope === 'global' || !/^\d+$/.test(el.dataset.msgId)) continue;
        max = Math.max(max, Number(el.dataset.msgId));
    }
    return max || null;
}
// A read of the room's lines that failed (offline, the socket down, Chat slow to answer): the lines on screen stay, one
// line at the end says how far they go, and the read is tried again by itself when the network or the socket is back,
// else after 2, 5 and 15 s, then every 30 s. The line goes once the newer lines are there.
const _CHAT_STALE_WAITS = [2000, 5000, 15000, 30000];
let _chatStaleTries = 0, _chatStaleTimer = 0;
function _chatStaleLater(container) {
    if (!container || getChatEl().messages !== container) return;
    const times = [...container.querySelectorAll('.chat-msg[data-timestamp]')].map((el) => _parseMsgTime(el.dataset.timestamp).getTime()).filter((t) => t > 0);
    let row = container.querySelector(':scope > .chat-stale-note');
    if (times.length) {
        if (!row) { row = document.createElement('div'); row.className = 'chat-msg system chat-stale-note'; row.setAttribute('role', 'status'); }
        const at = new Date(Math.max(...times)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        row.textContent = `Lines up to ${at}. Newer ones come when you are back online.`;
        if (row !== container.lastElementChild) container.appendChild(row);
        scrollChat();
    } else row?.remove();
    clearTimeout(_chatStaleTimer);
    _chatStaleTimer = setTimeout(_chatStaleRetry, _CHAT_STALE_WAITS[Math.min(_chatStaleTries++, _CHAT_STALE_WAITS.length - 1)]);
}
function _chatStaleRetry() {
    clearTimeout(_chatStaleTimer);
    _chatStaleTimer = 0;
    if (!_chatStaleTries || !_chatActive || _chatIntentionalClose) return;
    hydrateActiveChatHistory(chatStreamId).catch(() => {});
}
function _chatStaleDone(container) {
    _chatStaleTries = 0;
    clearTimeout(_chatStaleTimer);
    _chatStaleTimer = 0;
    container?.querySelector(':scope > .chat-stale-note')?.remove();
}

// ── Local history cache ──────────────────────────────────────────────────────────────────────
// Public room history only, per signed-in user (or "anon"), the newest 200 rows of up to 6 rooms.
// Storage can be full, disabled or cleared at any time: every read and write is best-effort.
const _CHAT_CACHE_PREFIX = 'ovchat:v1:';
const _CHAT_CACHE_ROWS = 200;
const _CHAT_CACHE_ROOMS = 6;
function _chatCacheKey(room) {
    const who = (typeof currentUser !== 'undefined' && currentUser && currentUser.id) ? `u${currentUser.id}` : 'anon';
    return `${_CHAT_CACHE_PREFIX}${who}:${room}`;
}
// The sign-in this page's reader came with: its token's subject (the token itself when it is not a JWT), read when this file
// loads and at each sign-in or sign-out in this page. A sign-out in another window of this browser (app.js logout(), the
// /logout page) forgets every copy, and this page's currentUser never hears of it: a signed-in reader's copy is written only
// while the browser still holds that same sign-in, so a late line, card, edit or read here does not put it back for whoever
// is at the browser now. A token the other window renewed for the same sign-in keeps the copy going.
function _chatSignInMark() {
    let t = null;
    try { t = localStorage.getItem('token'); } catch { return null; }
    if (!t) return null;
    try {
        const claims = JSON.parse(atob(String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        const sub = claims && (claims.sub ?? claims.id);
        if (sub != null && sub !== '') return `sub:${sub}`;
    } catch { /* not a JWT */ }
    return `token:${t}`;
}
// Taken again first thing in this page's own sign-in or sign-out (the 'openvibe-auth-changed' handler below, before it
// rebuilds the socket or draws the pane again).
let _chatCacheSignIn = _chatSignInMark();
function _chatCacheMayKeep() {
    const signedIn = typeof currentUser !== 'undefined' && currentUser && currentUser.id;
    return !signedIn || _chatSignInMark() === _chatCacheSignIn;
}
/**
 * Whose copy this is. A held line (`held`: Chat gives it only to who moderates the room) is kept in a copy stamped with
 * its reader's key. One without the stamp (written before it existed, or by a late write of the account that was here
 * before) loses its held lines before it is drawn or extended: the history read gives a moderator theirs again.
 */
function _chatCacheOwn(entry) {
    const who = _chatCacheKey('');
    if (entry.who === who) return entry;
    const strip = (rows) => (Array.isArray(rows) ? rows.filter((m) => !(m && m.held)) : rows);
    if (entry.data) entry.data.messages = strip(entry.data.messages);
    if (Array.isArray(entry.globalMsgs)) entry.globalMsgs = strip(entry.globalMsgs);
    entry.who = who;
    return entry;
}
function _chatCacheRead(room) {
    try {
        const raw = localStorage.getItem(_chatCacheKey(room));
        if (!raw) return null;
        const v = JSON.parse(raw);
        if (!v || !v.data || !Array.isArray(v.data.messages)) return null;
        if (Date.now() - (v.at || 0) > 3 * 86400000) return null; // older than three days: not worth showing
        // A kept line whose expiry has passed since (the sweep's delete came while this page was away) is neither
        // painted nor kept: judged by this browser's clock, as the copy is only a head start the fetch then replaces.
        // Nor is a held line in a copy not stamped as this reader's (_chatCacheOwn).
        const mine = v.who === _chatCacheKey('');
        const now = Date.now(), live = (rows) => (Array.isArray(rows) ? rows.filter((m) => !_chatLineExpired(m, now) && (mine || !(m && m.held))) : rows);
        const messages = live(v.data.messages), globalMsgs = live(v.globalMsgs);
        if (messages.length !== v.data.messages.length || (Array.isArray(globalMsgs) && globalMsgs.length !== v.globalMsgs.length)) {
            v.data.messages = messages;
            if (Array.isArray(globalMsgs)) v.globalMsgs = globalMsgs;
            try { localStorage.setItem(_chatCacheKey(room), JSON.stringify(v)); } catch { /* the copy is optional */ }
        }
        return v;
    } catch { return null; }
}
function _chatCacheWrite(room, payload) {
    if (!_chatCacheMayKeep()) { _chatCacheForget(); return; }
    try {
        const scope = payload.kind === 'global' ? 'global' : _chatActiveScope();
        const trim = (arr, source) => (Array.isArray(arr) ? arr.filter((m) => _chatKeep(m, source)).slice(-_CHAT_CACHE_ROWS) : []);
        const data = { ...payload.data, messages: trim(payload.data?.messages, scope) };
        if (Array.isArray(data.events)) data.events = data.events.filter((ev) => _chatKeepEvent(ev, scope));
        const entry = { at: Date.now(), who: _chatCacheKey(''), kind: payload.kind, scope, data, globalMsgs: trim(payload.globalMsgs, 'global') };
        if (room === _chatRoomKey(chatStreamId)) {
            _chatCacheLive.room = room;
            _chatCacheLive.entry = entry;
            _chatCacheLive.key = _chatCacheKey(room);
        }
        localStorage.setItem(_chatCacheKey(room), JSON.stringify(entry));
        // Keep at most N rooms: drop the oldest.
        const mine = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(_CHAT_CACHE_PREFIX)) { try { mine.push([k, JSON.parse(localStorage.getItem(k)).at || 0]); } catch { mine.push([k, 0]); } }
        }
        mine.sort((a, b) => b[1] - a[1]).slice(_CHAT_CACHE_ROOMS).forEach(([k]) => localStorage.removeItem(k));
    } catch { /* quota or disabled storage: the cache is only a head start */ }
}
// Live messages extend the cached copy (debounced), so the next reload is current too.
// `key` is the storage key the entry was read for: its rows are that reader's (a moderator's held lines among them), so
// a write that fires once another reader is here (signed out, another account) is dropped, never kept under their key.
const _chatCacheLive = { room: null, entry: null, key: null, timer: 0 };
function _chatCacheForget() {
    const c = _chatCacheLive;
    clearTimeout(c.timer);
    c.timer = 0; c.room = null; c.entry = null; c.key = null;
}
/** The live entry, while it is still the copy of who is here now. */
function _chatCacheLiveEntry() {
    const c = _chatCacheLive;
    if (c.entry && (c.key !== _chatCacheKey(c.room) || !_chatCacheMayKeep())) _chatCacheForget();
    return c.entry;
}
function _chatCacheNoteLive(msg) {
    const c = _chatCacheLive;
    if (!_chatCacheLiveEntry() || !msg || msg.id == null || !msg.message) return;
    if (c.room !== _chatRoomKey(chatStreamId)) return;
    c.entry.data.messages.push({ ...msg, message: msg.message || msg.text, user_id: msg.user_id, timestamp: msg.timestamp || new Date().toISOString() });
    if (c.entry.data.messages.length > _CHAT_CACHE_ROWS) c.entry.data.messages.splice(0, c.entry.data.messages.length - _CHAT_CACHE_ROWS);
    clearTimeout(c.timer);
    const { entry } = c;
    c.timer = setTimeout(() => {
        if (c.entry !== entry || _chatCacheLiveEntry() !== entry) return;
        try { entry.at = Date.now(); localStorage.setItem(c.key, JSON.stringify(entry)); } catch { /* */ }
    }, 2000);
}
// Whose rows a cached room holds. Entries cached before scopes were stored have none: a sibling slot of the
// channel in view (a live slot, or rows that name the channel) is this channel's room, not a room of its own.
function _chatCacheScope(entry, room) {
    if (entry.kind === 'global') return 'global';
    if (entry.scope) return entry.scope;
    if (room === _chatRoomKey(chatStreamId)) return _chatActiveScope();
    const sid = /^s(\d+)$/.exec(room)?.[1];
    const uid = chatChannelUserId != null ? String(chatChannelUserId) : null;
    if (sid && uid && ((chatLiveSlots || []).some((s) => String(s.live_session_id) === sid)
        || (entry.data.messages || []).some((m) => m && String(m.channel_user_id) === uid))) return `c${uid}`;
    return room;
}
function _chatCacheDrop(match, eventMatch = null) {
    const c = _chatCacheLive;
    _chatCacheLiveEntry();
    const drop = (entry, room) => {
        if (!entry?.data) return;
        const scope = _chatCacheScope(entry, room);
        if (Array.isArray(entry.data.messages)) entry.data.messages = entry.data.messages.filter((m) => !match(m, scope));
        if (eventMatch && Array.isArray(entry.data.events)) entry.data.events = entry.data.events.filter((ev) => !eventMatch(ev, scope));
        if (Array.isArray(entry.globalMsgs)) entry.globalMsgs = entry.globalMsgs.filter((m) => !match(m, 'global'));
    };
    drop(c.entry, c.room);
    try {
        const prefix = _chatCacheKey('');
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key?.startsWith(prefix)) continue;
            const room = key.slice(prefix.length);
            try {
                const entry = room === c.room && c.entry ? c.entry : JSON.parse(localStorage.getItem(key));
                drop(entry, room);
                if (entry) localStorage.setItem(key, JSON.stringify(entry));
            } catch { /* one bad cached room must not stop the rest */ }
        }
    } catch { /* cache is optional */ }
}
/** A message's link cards, kept in the chat cache so a reload draws them without waiting for Chat. */
function _chatCacheEmbeds(id, embeds) {
    const c = _chatCacheLive;
    if (!_chatCacheLiveEntry()) return;
    for (const row of c.entry.data.messages) if (String(row.id) === String(id)) row.embeds = embeds.slice(0, _CHAT_EMBEDS_MAX);
    try { localStorage.setItem(c.key, JSON.stringify(c.entry)); } catch { /* cache is optional */ }
}

function _chatCacheEdit(id, message) {
    const c = _chatCacheLive;
    if (!_chatCacheLiveEntry()) return;
    for (const row of c.entry.data.messages) if (String(row.id) === String(id)) { row.message = message.message; row.edited_at = message.edited_at; row.card = message.card || null; }
    try { localStorage.setItem(c.key, JSON.stringify(c.entry)); } catch { /* cache is optional */ }
}

/* ── Chat rows beside the Shared scroll parts ── */
/* A list with data-ov-scroll="overlay end" (Global chat, the broadcast page's chat) also holds Shared ov-scroll's own
   parts: its rail kept first and its "Jump to the end" button kept last. They are not chat rows: the last row, the
   number of rows and the oldest row skip them, or a new row never groups with the one before it, an empty list counts
   as two rows, and a trim takes the rail. */
function _chatIsScrollPart(node) {
    return !!(node && node.classList && (node.classList.contains('ovs-rail') || node.classList.contains('ovs-end')));
}
function _chatLastRow(container) {
    let node = container ? container.lastElementChild : null;
    while (node && _chatIsScrollPart(node)) node = node.previousElementSibling;
    return node;
}
function _chatRowCount(container) {
    if (!container) return 0;
    const n = container.children.length;
    return container.classList && container.classList.contains('ovs-host')
        ? n - container.querySelectorAll(':scope > .ovs-rail, :scope > .ovs-end').length : n;
}
/** Remove the oldest `count` rows (not the scroll parts). */
function _chatDropOldest(container, count) {
    let node = container.firstChild;
    for (let i = 0; i < count && node; i++) {
        while (node && _chatIsScrollPart(node)) node = node.nextSibling;
        if (!node) break;
        const next = node.nextSibling;
        container.removeChild(node);
        node = next;
    }
}
/* ── end of chat rows beside the Shared scroll parts ── */

/**
 * Remove the oldest rows past `max`. Only a reader who has scrolled back needs the offset given back,
 * and that is measured once for the whole batch rather than per row.
 */
function _chatTrim(container, max) {
    const extra = _chatRowCount(container) - max;
    if (extra <= 0) return;
    const keep = !_chatPinned;
    const before = keep ? container.scrollHeight : 0;
    _chatDropOldest(container, extra);
    _chatOriginRuns(container);   // the row that carried a run's badge may be among them
    if (keep) container.scrollTop = Math.max(0, container.scrollTop - (before - container.scrollHeight));
}

// Name/hat effects animate only while their row is on screen; 500 glitching names in scrollback
// cost a style recalculation every frame for nothing. And only the newest few (fx-live): most effects animate a
// filter, a shadow, a background or the text, which the compositor cannot run, so each one repaints the whole page
// every frame (12-02, a viewer: "its spiking my cpu": five 2fat names on screen kept half a core busy). An older
// row rests on its styled look; hovering it plays its effect (cosmetics.css).
const CHAT_FX_LIVE = 3;
const _chatFxLive = [];
let _chatFxIO = null;
function _chatFxObserve(el) {
    if (!('IntersectionObserver' in window)) return;
    el.classList.add('has-fx', 'fx-live');
    _chatFxLive.push(el);
    while (_chatFxLive.length > CHAT_FX_LIVE) _chatFxLive.shift().classList.remove('fx-live');
    if (!_chatFxIO) {
        _chatFxIO = new IntersectionObserver((entries) => {
            for (const e of entries) e.target.classList.toggle('fx-on', e.isIntersecting);
        }, { rootMargin: '120px 0px' });
    }
    _chatFxIO.observe(el);
}

/**
 * Initialize chat for a stream.
 * Idempotent — if already connected to the same stream, skip reconnection.
 */
// The chat input that belongs to each render surface (for carrying a typed draft
// across a live↔offline swap).
function _chatInputIdForTarget(targetId) {
    return {
        'chat-messages': 'chat-input',
        'offline-chat-messages': 'offline-chat-input',
        'global-chat-messages': 'global-chat-input',
        'bc-chat-messages': 'bc-chat-input',
        'pc-msgs': 'pc-input',
    }[targetId] || null;
}

let _chatReauthAt = 0;
const CHAT_REAUTH_EVERY_MS = 60000;

function initChat(streamId, channelUserId = null) {
    if (window.OVChatComposer) window.OVChatComposer.mount();
    const prevChannelUserId = chatChannelUserId;
    chatChannelUserId = channelUserId || null;
    _syncOwnTtsLeadership();
    const nextTargetId = getChatRenderTargetId();

    // Same CHANNEL, different surface — a live stream ended (stream id → null) or the
    // channel just went live (null → new id). The chat room is keyed by the STREAMER,
    // not the session, so a full teardown is pointless churn that wiped the scrollback,
    // dropped the socket, and ate whatever the viewer was typing. Instead: rejoin on
    // the SAME socket, move the rendered history and the input draft to the new
    // surface, and the viewer keeps chatting the moment the swap happens.
    // 12-28 (the owner, a modem restart): a switch while the socket was down took the full teardown, and the lines on
    // screen gave way to this browser's old copy of the room. A socket that is not open now reconnects to the new stream
    // instead, keeping the lines; the catch-up below brings what is newer.
    if (chatWs && _chatActive
        && channelUserId && prevChannelUserId === channelUserId && chatStreamId !== streamId) {
        const prevTargetId = chatRenderTargetId;
        const prevMsgs = prevTargetId ? document.getElementById(prevTargetId) : null;
        const prevInputId = _chatInputIdForTarget(prevTargetId);
        const prevInput = prevInputId ? document.getElementById(prevInputId) : null;
        _chatRejoinGen++;   // the stream/render surface actually changed: invalidate the old catch-up
        chatStreamId = streamId;
        chatWs._replyRefSupported = false;
        chatRenderTargetId = nextTargetId;
        _suppressNextAuthNotice = true;
        if (chatWs.readyState === WebSocket.OPEN) {
            try {
                const token = localStorage.getItem('token');
                chatWs.send(JSON.stringify({ type: 'join', streamId, channelUserId, token: token || undefined }));
            } catch { /* send failed → the onclose reconnect path takes over */ }
        } else {
            if (_chatReconnectTimer) { clearTimeout(_chatReconnectTimer); _chatReconnectTimer = null; }
            if (!_chatConnDropAt) _chatConnDropAt = Date.now();
            _reconnectChatWs(streamId);
        }
        // History continuity: transplant the already-rendered messages into the new
        // container instead of clearing + refetching (no skeleton, no jump).
        const nextMsgs = nextTargetId ? document.getElementById(nextTargetId) : null;
        if (nextMsgs && prevMsgs && nextMsgs !== prevMsgs && _chatRowCount(prevMsgs)) {
            nextMsgs.innerHTML = '';
            // The rows move; a list's own Shared ov-scroll parts stay with it.
            for (const node of Array.from(prevMsgs.childNodes)) if (!_chatIsScrollPart(node)) nextMsgs.appendChild(node);
            // Same channel: a failed catch-up must not let the retry paint an older copy over these rows.
            nextMsgs.dataset.channel = String(channelUserId);
            _catchUpRejoinedStream(streamId, nextMsgs).catch(() => { });
        } else if (nextMsgs && !_chatRowCount(nextMsgs)) {
            hydrateActiveChatHistory(streamId, { clear: true }).catch(() => { });
        } else if (nextMsgs) {
            // The same surface (or transplanted scrollback): catch up the new part without clearing it.
            _catchUpRejoinedStream(streamId, nextMsgs).catch(() => { });
        }
        // Draft continuity: carry the half-typed message to the new surface's input.
        const nextInputId = _chatInputIdForTarget(nextTargetId);
        const nextInput = nextInputId ? document.getElementById(nextInputId) : null;
        if (prevInput && nextInput && prevInput !== nextInput && prevInput.value && !nextInput.value) {
            nextInput.value = prevInput.value;
            prevInput.value = '';
            try { _autoResizeTextarea(nextInput); } catch { /* */ }
        }
        refreshFeedCard().catch(() => { });
        applyChatSettings();
        scrollChatToBottom();
        return;
    }

    // Already connected or actively connecting to this stream — nothing to do
    if (chatWs && chatStreamId === streamId) {
        if (chatWs.readyState === WebSocket.OPEN || chatWs.readyState === WebSocket.CONNECTING) {
            const { messages } = getChatEl();
            const targetChanged = nextTargetId && nextTargetId !== chatRenderTargetId;
            const needsHydrate = chatWs.readyState === WebSocket.OPEN && (!messages || !_chatRowCount(messages));
            if (targetChanged) _chatRejoinGen++;   // only a real surface change invalidates a catch-up
            chatRenderTargetId = nextTargetId;
            if (targetChanged || needsHydrate) {
                hydrateActiveChatHistory(streamId, { clear: true }).catch(() => { });
            }
            refreshFeedCard().catch(() => { });
            applyChatSettings();
            return;
        }
    }

    // Reclaim background broadcast WS if it's connected to the same stream
    if (_bgBroadcastWs && _bgBroadcastWs.readyState === WebSocket.OPEN && _bgBroadcastStreamId === streamId) {
        refreshFeedCard().catch(() => { });
        destroyChat(); // close any existing foreground chat
        chatChannelUserId = channelUserId || null; // destroyChat() clears the old page's channel; this is the new page's
        _syncOwnTtsLeadership();
        chatWs = _bgBroadcastWs;
        chatStreamId = _bgBroadcastStreamId;
        chatRenderTargetId = nextTargetId;
        _bgBroadcastWs = null;
        _bgBroadcastStreamId = null;
        _chatIntentionalClose = false;
        _chatActive = true;
        // Reattach full message handler
        chatWs.onmessage = (e) => {
            try {
                const msg = JSON.parse(e.data);
                handleChatMessage(msg);
            } catch { /* ignore */ }
        };
        chatWs.onclose = (e) => {
            if (e && e.code === 4029) _chatReconnectDelay = CHAT_RECONNECT_MAX; // per-address cap: back off
            addSystemMessage('Chat disconnected');
            if (!_chatIntentionalClose && _chatActive) {
                _scheduleChatReconnect(chatStreamId);
            }
        };
        chatWs.onerror = () => { addSystemMessage('Chat connection error'); };
        // Load history and apply settings
        hydrateActiveChatHistory(streamId, { clear: true }).catch(() => { });
        applyChatSettings();
        return;
    }

    destroyChat();
    // destroyChat() clears the old page's channel scope. Without setting it again every fresh socket joined with no
    // channel, and a streamer's own channel page took their chat for someone else's, so their own messages were never
    // read aloud there while everyone else's were (owner, 2026-10-17; since 2026-09-19).
    chatChannelUserId = channelUserId || null;
    _syncOwnTtsLeadership();
    chatStreamId = streamId;
    chatRenderTargetId = nextTargetId;
    refreshFeedCard().catch(() => { });

    const host = window.location.hostname;
    const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const token = localStorage.getItem('token');

    // The stream goes in the URL; the token only in the join message (never in a URL, where proxies log it).
    const params = new URLSearchParams();
    if (streamId) params.set('stream', streamId);
    const wsUrl = `${protocol}://${host}:${port}/ws/chat?${params.toString()}`;

    const ws = _chatGuard(new WebSocket(wsUrl));
    ws._authToken = token || null;
    chatWs = ws;

    _chatIntentionalClose = false;
    _chatActive = true;
    _chatReconnectDelay = CHAT_RECONNECT_BASE;
    if (_chatReconnectTimer) { clearTimeout(_chatReconnectTimer); _chatReconnectTimer = null; }

    // All handlers capture `ws` so stale close/error events from a
    // previously-destroyed WebSocket can't trigger spurious reconnects.
    ws.onopen = () => {
        if (chatWs !== ws) return; // stale — a newer WS replaced us
        ws.send(JSON.stringify({
            type: 'join',
            streamId: streamId,
            channelUserId: chatChannelUserId || undefined,
            token: token || undefined
        }));
        ws._authToken = token || null;
        _chatReconnectDelay = CHAT_RECONNECT_BASE; // reset backoff on success
        addRichSystemMessage('<i class="fa-solid fa-plug-circle-check" style="margin-right:5px;opacity:0.8"></i> Connected to chat', 'conn');
        // A fresh socket after the router tore the last one down: the widget may hold rows from
        // before the gap. Pull what it missed instead of waiting for someone to type.
        _fcwRefreshIfRelevant('connect');
    };

    // Load emotes + channel sounds for this stream context
    if (typeof loadEmotes === 'function') loadEmotes(streamId);
    if (typeof loadChannelSounds === 'function') loadChannelSounds(streamId);

    ws.onmessage = (e) => {
        if (chatWs !== ws) return;
        try {
            const msg = JSON.parse(e.data);
            if (msg.type === 'auth') {
                ws._openvibenetworkUserId = msg.user_id || null;
                ws._openvibenetworkAuthenticated = !!msg.authenticated;
            }
            handleChatMessage(msg);
        } catch { /* ignore */ }
    };

    // An error is followed by its close, which shows the one connection line: no line of its own.
    ws.onerror = () => {};

    ws.onclose = (e) => {
        if (chatWs !== ws) return; // stale close from old socket — ignore
        if (e && e.code === 4029) _chatReconnectDelay = CHAT_RECONNECT_MAX; // per-address cap: back off
        // Auto-reconnect unless intentionally closed (navigation/destroy)
        // For global chat, chatStreamId is null — use _chatActive to track connection intent
        if (!_chatIntentionalClose && _chatActive) {
            _scheduleChatReconnect(chatStreamId);
        }
    };

    // Load history
    hydrateActiveChatHistory(streamId).catch(() => { });

    // Apply persisted settings to DOM
    applyChatSettings();

    // Start cross-feed if enabled and we're in a stream chat
    _syncGlobalFeed();

    // Follow new messages unless the reader scrolls back (see _watchChatPin).
    _watchChatPin(getChatEl().messages);
}

/** The popout's box to write in says who you chat as, instead of a "Chatting as" line among the messages. */
function _chatComposerNamesYou(msg) {
    const { input, isPopout } = getChatEl();
    if (!isPopout || !input) return;
    const name = String(msg.display_name || msg.displayName || msg.username || '').slice(0, 40);
    if (!name) return;
    input.placeholder = msg.authenticated ? `Message as ${name}` : `Message as ${name} (not signed in)`;
    input.setAttribute('aria-label', input.placeholder);
}

/**
 * A quiet hair line across the chat with a few words: the stream restarted, ended, or is live (12-28, in place of
 * "Back after 44 s" in a box and a sentence about the switch). The same thing within three minutes changes the line
 * that is there instead of adding one: the switch and the studio's "back after" are one line, "Stream restarted, 44 s".
 */
const _CHAT_DIVIDER_FOLD_MS = 3 * 60 * 1000;
function addChatDivider(kind, { gapS = 0, id = '', at = Date.now() } = {}) {
    const { messages: container } = getChatEl();
    if (!container) return null;
    if (id && container.querySelector(`.chat-divider[data-stream-ev-id="${CSS.escape(String(id))}"]`)) return null;
    // The nearest one it can be the same thing as. Two that both carry an event's id are two things, however close.
    const apart = (el) => Math.abs(at - Number(el.dataset.at || 0));
    let row = [...container.querySelectorAll(':scope > .chat-divider')]
        .filter((el) => el.dataset.kind === kind && !(id && el.dataset.streamEvId) && apart(el) <= _CHAT_DIVIDER_FOLD_MS)
        .sort((x, y) => apart(x) - apart(y))[0] || null;
    if (!row) {
        row = document.createElement('div');
        row.className = 'chat-msg system chat-divider';
        row.setAttribute('role', 'separator');
        row.dataset.kind = kind;
        row.dataset.at = String(at);
        const words = document.createElement('span');
        row.appendChild(words);
        // A line from history goes where its time is; a new one at the end, before the connection line.
        const after = _loadingHistory ? null : [...container.querySelectorAll(':scope > .chat-msg[data-timestamp]')].find((el) => _parseMsgTime(el.dataset.timestamp).getTime() > at + 1000);
        if (after) container.insertBefore(row, after); else container.appendChild(row);
        _chatHoldNotice({ node: row });
    }
    if (id) row.dataset.streamEvId = String(id);
    if (gapS) row.dataset.gap = String(Math.max(1, Math.round(gapS)));
    const label = { restarted: 'Stream restarted', ended: 'Stream ended', live: 'Live now' }[kind] || 'Stream restarted';
    row.firstChild.textContent = row.dataset.gap ? `${label}, ${row.dataset.gap} s` : label;
    row.setAttribute('aria-label', row.firstChild.textContent);
    if (chatSettings.autoScroll) scrollChat();
    return row;
}
window.addChatDivider = addChatDivider;

/**
 * Schedule a chat reconnect with exponential backoff.
 */
/**
 * Connection state shown to the reader, in one place instead of a new line per attempt.
 *
 * Each failed attempt used to append "Chat disconnected" and "Reconnecting in Ns…" to the log, so a
 * two-minute outage buried the conversation under dozens of system lines. There is now one status
 * row (updated in place, removed once connected) plus the site-wide pill (ovConnectionPill in app.js).
 */
let _chatConnDropAt = 0;
let _chatServerUpdating = false;
let _chatUpdatingTimer = 0;
// One line at the end that changes its words and goes 4 s after all is well (12-28: never a second one, never between
// messages; _chatRowsPass keeps it last).
let _chatConnDoneTimer = 0;
function _chatConnState(state, detail) {
    const { messages: container } = getChatEl();
    if (container) {
        const rows = container.querySelectorAll(':scope > .chat-conn-status');
        for (let i = 1; i < rows.length; i++) rows[i].remove();
        let row = rows[0] || null;
        clearTimeout(_chatConnDoneTimer);
        if (state === 'connected') {
            if (row) {
                row.dataset.state = 'connected'; row.textContent = 'Back online.';
                _chatConnDoneTimer = setTimeout(() => { if (row.dataset.state === 'connected') row.remove(); }, 4000);
            }
        } else {
            if (!row) { row = document.createElement('div'); row.className = 'chat-msg system chat-conn-status'; row.setAttribute('role', 'status'); }
            if (row !== _chatLastRow(container)) container.appendChild(row);
            row.dataset.state = state;
            row.textContent = state === 'updating' ? 'OpenVibe is updating. Chat is back in a moment…'
                : state === 'offline' ? 'You are offline. Chat comes back with your connection.'
                : `Reconnecting${detail ? ` (${detail})` : '…'}`;
            scrollChat();
        }
    }
    // The popout has the line in the chat only: the site's pill there was a second one, over its buttons.
    if (typeof window.ovConnectionPill === 'function' && !getChatEl().isPopout) window.ovConnectionPill(state, 'chat');
}

function _scheduleChatReconnect(streamId) {
    if (_chatReconnectTimer) return; // already scheduled
    if (!_chatConnDropAt) _chatConnDropAt = Date.now();
    // Jittered backoff: every client dropped by the same restart must not come back in the same
    // millisecond. A deploy notice makes the first retry a short random wait instead.
    let delay = _chatReconnectDelay * (0.75 + Math.random() * 0.5);
    if (_chatServerUpdating) delay = Math.min(delay, 1000 + Math.random() * 3000);
    _chatReconnectDelay = Math.min(_chatReconnectDelay * 1.5, CHAT_RECONNECT_MAX);
    if (navigator.onLine === false) { _chatConnState('offline'); }
    else _chatConnState(_chatServerUpdating ? 'updating' : 'reconnecting');
    _chatReconnectTimer = setTimeout(() => {
        _chatReconnectTimer = null;
        if (_chatIntentionalClose || !_chatActive) return;
        // Reconnect to current stream or global (null)
        const targetStream = chatStreamId ?? streamId ?? null;
        console.log('[Chat] Auto-reconnecting to', targetStream || 'global');
        // Reconnect the WebSocket WITHOUT clearing messages or tearing down the DOM.
        // This prevents the flash/clear that users see during server restarts.
        _reconnectChatWs(targetStream);
    }, delay);
}

// Coming back online retries immediately instead of waiting out the backoff.
window.addEventListener('online', () => {
    if (_chatStaleTries && chatWs && chatWs.readyState === WebSocket.OPEN) _chatStaleRetry();
    if (!_chatReconnectTimer || _chatIntentionalClose || !_chatActive) return;
    clearTimeout(_chatReconnectTimer); _chatReconnectTimer = null;
    _reconnectChatWs(chatStreamId ?? null);
});
// Back in front: a socket that dropped while the phone was in another app reconnects now, not after a backoff that
// kept growing in the background (up to 30 s of "Reconnecting…" on the live studio, 2026-10-27).
// 12-10 (the owner, on a phone: "Reconnecting…" that "often never recovers … especially if you switch apps"): a socket
// can also come back looking open but dead (a phone that changed networks behind another app keeps no route for it),
// or still connecting with nothing to end it. After a minute or more away, the return reconnects whatever it looks like,
// keeping the messages and refilling what was missed; a socket still connecting is _chatGuard's.
let _chatHiddenAt = document.visibilityState === 'hidden' ? Date.now() : 0;
const CHAT_STALE_AFTER_MS = 60000;
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { if (!_chatHiddenAt) _chatHiddenAt = Date.now(); return; }
    const away = _chatHiddenAt ? Date.now() - _chatHiddenAt : 0;
    _chatHiddenAt = 0;
    if (_chatIntentionalClose || !_chatActive) return;
    const open = chatWs && chatWs.readyState === WebSocket.OPEN;
    const connecting = chatWs && chatWs.readyState === WebSocket.CONNECTING;
    if (connecting) return;
    if (open && away < CHAT_STALE_AFTER_MS) return;
    if (_chatReconnectTimer) { clearTimeout(_chatReconnectTimer); _chatReconnectTimer = null; }
    _chatReconnectDelay = CHAT_RECONNECT_BASE;
    // Messages sent while the page was away are only in the history: the reconnect refills it (onopen, outage > 1.5 s).
    if (open && !_chatConnDropAt) _chatConnDropAt = Date.now() - away;
    _reconnectChatWs(chatStreamId ?? null);
});
// Mobile browsers freeze the page (and often the socket) in the background; on return, the widget
// asks for what it missed rather than trusting rows that may be an hour old.
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !_fcwOpen) return;
    if (!chatWs || chatWs.readyState !== WebSocket.OPEN) { try { initChat(null); } catch { /* */ } }
    _fcwRefreshIfRelevant('focus');
});
window.addEventListener('offline', () => { if (_chatActive && !_chatIntentionalClose) _chatConnState('offline'); });

/** A chat socket still connecting after 10 s is closed, so its own onclose schedules the retry (12-10: one that hung while
 *  connecting kept "Reconnecting…" up for good, and nothing retried it). */
function _chatGuard(ws) {
    const t = setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) { try { ws.close(); } catch { /* */ } } }, 10000);
    try { ws.addEventListener('open', () => clearTimeout(t), { once: true }); ws.addEventListener('close', () => clearTimeout(t), { once: true }); } catch { /* */ }
    return ws;
}

/**
 * Reconnect just the WebSocket without clearing the chat UI.
 * Preserves all existing messages — only new messages are appended after reconnect.
 */
function _reconnectChatWs(streamId) {
    _chatIsReconnecting = true;
    // Close stale WS if any
    if (chatWs) {
        try { chatWs.onclose = null; chatWs.onerror = null; chatWs.close(); } catch { }
        chatWs = null;
    }
    chatStreamId = streamId;

    const host = window.location.hostname;
    const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const token = localStorage.getItem('token');

    const params = new URLSearchParams();
    if (streamId) params.set('stream', streamId);
    const wsUrl = `${protocol}://${host}:${port}/ws/chat?${params.toString()}`;

    const ws = _chatGuard(new WebSocket(wsUrl));
    ws._authToken = token || null;
    chatWs = ws;
    _chatIntentionalClose = false;
    _chatActive = true;

    ws.onopen = () => {
        if (chatWs !== ws) return;
        _chatIsReconnecting = false;
        ws.send(JSON.stringify({ type: 'join', streamId, channelUserId: chatChannelUserId || undefined, token: token || undefined }));
        _chatReconnectDelay = CHAT_RECONNECT_BASE;
        _chatServerUpdating = false;
        const outage = _chatConnDropAt ? Date.now() - _chatConnDropAt : 0;
        _chatConnDropAt = 0;
        _chatConnState('connected');
        // Messages sent while we were away are only in the history. Refill it — but not under a reader
        // who has scrolled back, since reloading history redraws the list.
        const refreshHistory = (outage > 1500 && !_chatUserScrolledUp) || _chatStaleTries;
        if (refreshHistory) hydrateActiveChatHistory(streamId).catch(() => {});
        const widgetRefresh = _fcwRefreshIfRelevant('reconnect');
        if (!refreshHistory && !streamId && !chatChannelUserId) {
            Promise.resolve(widgetRefresh).then(cardsRead => { if (!cardsRead) _chatEvRefreshGlobalCards(ws); });
        }
    };

    ws.onmessage = (e) => {
        if (chatWs !== ws) return;
        try {
            const msg = JSON.parse(e.data);
            if (msg.type === 'auth') {
                ws._openvibenetworkUserId = msg.user_id || null;
                ws._openvibenetworkAuthenticated = !!msg.authenticated;
            }
            handleChatMessage(msg);
        } catch { }
    };

    ws.onerror = () => {
        if (chatWs !== ws) return;
        _chatIsReconnecting = false;   // onclose follows and schedules the retry
    };

    ws.onclose = (e) => {
        if (chatWs !== ws) return;
        _chatIsReconnecting = false;
        if (e && e.code === 4029) _chatReconnectDelay = CHAT_RECONNECT_MAX; // per-address cap: back off
        if (!_chatIntentionalClose && _chatActive) {
            _scheduleChatReconnect(chatStreamId);
        }
    };

    // Restart cross-feed if applicable
    _syncGlobalFeed();
}

function destroyChat(forceClose = false) {
    if (_chatReplyTo) clearChatReply();
    _chatRejoinGen++;   // leaving the room invalidates any catch-up in flight
    _chatHydrateGen++;
    _chatHydrating = false;
    _chatHydrateRoom = null;
    _chatLiveDuringHydrate = [];
    _chatLiveCrossfeedDuringHydrate = [];
    _chatLiveNoticesDuringHydrate = [];
    _chatStaleTries = 0;   // a read of the room left behind is not tried again
    clearTimeout(_chatStaleTimer);
    _removeFeedCard();
    _chatIntentionalClose = true;
    _chatActive = false;
    _closeGlobalFeed();
    if (_chatReconnectTimer) { clearTimeout(_chatReconnectTimer); _chatReconnectTimer = null; }
    // When broadcasting, keep the chat WS alive in the background so TTS
    // messages continue to play while the user browses other pages.
    const isBroadcasting = typeof isStreaming === 'function' && isStreaming();
    if (!forceClose && isBroadcasting && chatWs && chatWs.readyState === WebSocket.OPEN && chatStreamId) {
        // Transfer to background — only process TTS/audio, skip rendering
        _bgBroadcastWs = chatWs;
        _bgBroadcastStreamId = chatStreamId;
        // Replace the message handler with a TTS-only handler
        _bgBroadcastWs.onmessage = (e) => {
            try {
                const msg = JSON.parse(e.data);
                _handleBgBroadcastMessage(msg);
            } catch { /* ignore */ }
        };
        _bgBroadcastWs.onclose = () => {
            _bgBroadcastWs = null;
            _bgBroadcastStreamId = null;
        };
        _bgBroadcastWs.onerror = () => { };
        chatWs = null;
        chatStreamId = null;
    } else {
        if (chatWs) {
            chatWs.close();
            chatWs = null;
        }
        chatStreamId = null;
    }
    // The channel scope belongs to the page that set it; a later global fetch must not inherit it.
    chatChannelUserId = null;
    _syncOwnTtsLeadership();
    chatRenderTargetId = null;
    clearFullscreenChatMessages();
    _fullscreenChatRecent = [];
    // Clean up stale background WS (disconnected while in bg)
    if (_bgBroadcastWs && _bgBroadcastWs.readyState !== WebSocket.OPEN) {
        try { _bgBroadcastWs.close(); } catch { }
        _bgBroadcastWs = null;
        _bgBroadcastStreamId = null;
    }
    // Clear all chat containers (only on intentional navigation, not auto-reconnect)
    if (!_chatIsReconnecting) {
        for (const id of ['chat-messages', 'bc-chat-messages', 'global-chat-messages', 'offline-chat-messages']) {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '';
        }
    }
    dismissContextMenu();
}

/**
 * Background broadcast message handler — only processes TTS messages
 * so they continue playing while the broadcaster navigates other pages.
 */
function _handleBgBroadcastMessage(msg) {
    // Own-channel audio while browsing elsewhere. This socket is joined to the
    // streamer's OWN stream, so everything here is their channel's chat — but it must
    // still honor the "TTS On My Channel When Live" toggle (it used to play
    // unconditionally, so turning the setting off "didn't work"), the per-source
    // filters, and the one-speaking-tab-per-device rule.
    switch (msg.type) {
        case 'tts':
            if (!isOwnChannelTtsSpeaker() || !isChatTTSEnabled({ streaming: true }) || !_isTTSEnabledForSource(msg.source_platform)) return;
            if (typeof broadcastState !== 'undefined' && broadcastState.settings?.ttsMode === 'self') {
                if (typeof speakBroadcastTTS === 'function') {
                    speakBroadcastTTS(msg.message || msg.text, msg.username);
                }
            }
            break;
        case 'tts-audio':
            if (!isOwnChannelTtsSpeaker() || !isChatTTSEnabled({ streaming: true }) || !_isTTSEnabledForSource(msg.source_platform)) return;
            if (_ttsRecentlyPlayed(msg)) return; // bg socket + main socket can both deliver
            if (typeof playBroadcastTTSAudio === 'function' && typeof broadcastState !== 'undefined') {
                playBroadcastTTSAudio(msg);
            }
            break;
        case 'soundboard-audio':
            if (!isOwnChannelTtsSpeaker() || !isChatSoundsEnabled()) return;
            if (typeof playBroadcastTTSAudio === 'function' && typeof broadcastState !== 'undefined') {
                playBroadcastTTSAudio(msg);
            }
            break;
    }
}

/**
 * Close the background broadcast chat WS (call when broadcast ends).
 */
function destroyBgBroadcastChat() {
    if (_bgBroadcastWs) {
        try { _bgBroadcastWs.close(); } catch { }
        _bgBroadcastWs = null;
        _bgBroadcastStreamId = null;
    }
}

/* ── Chat auto-translation (non-English streamers) ─────────────
   The server translates foreign chat → English for everyone, and English → the channel's
   language when the streamer doesn't read English (JapaneseOldGuy's chat was the reason).
   Translations arrive a beat after the message as { type:'chat_translation', id, from, to, text }
   and are persisted in chat_messages.metadata.translation for history. */
const _LANG_LABEL = { en: 'English', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', ru: 'Russian', uk: 'Ukrainian', ar: 'Arabic', th: 'Thai', he: 'Hebrew', el: 'Greek', hi: 'Hindi', es: 'Spanish', pt: 'Portuguese', fr: 'French', de: 'German', it: 'Italian', tr: 'Turkish', vi: 'Vietnamese', id: 'Indonesian', pl: 'Polish', nl: 'Dutch' };
let _chatChannelLang = 'en';
function _msgTranslation(msg) {
    if (!msg) return null;
    if (msg.translation && msg.translation.text) return msg.translation;
    if (msg.metadata) {
        try {
            const m = typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata;
            if (m && m.translation && m.translation.text) return m.translation;
        } catch { /* not JSON */ }
    }
    return null;
}
function _translationEl(tr) {
    const d = document.createElement('div');
    d.className = 'chat-translation';
    d.title = `Auto-translated from ${_LANG_LABEL[tr.from] || tr.from || '?'} to ${_LANG_LABEL[tr.to] || tr.to || '?'}`;
    d.innerHTML = `<i class="fa-solid fa-language"></i> <span class="chat-translation-text">${esc(tr.text)}</span>`;
    return d;
}
function _applyChatTranslation(evt) {
    if (!evt || evt.id == null || !evt.text) return;
    document.querySelectorAll(`.chat-msg[data-msg-id="${CSS.escape(String(evt.id))}"]`).forEach((el) => {
        if (el.querySelector('.chat-translation')) return;
        el.appendChild(_translationEl(evt));
    });
}
// The viewer's own language (browser setting, 2-letter), used by the on-demand translate button.
function _viewerLang() { try { return String(navigator.language || 'en').slice(0, 2).toLowerCase() || 'en'; } catch { return 'en'; } }
/* ── Translating for this viewer ────────────────────────────────
   Which lines are in another language is decided here, without a network call (public/js/lang-detect.js, the
   same rules the server uses): only those get a translate button, and only they are ever sent. Translations are
   kept for the session (sessionStorage), so a re-render, a room switch back or a reload never asks twice; the
   server keeps its own cache too, shared by every viewer. Auto-translate (opt-in, remembered) sends the room's
   foreign lines in batches: one request per ~0.8 s for up to 20 lines, answered from the cache where it can and
   with one model call for the rest. */
const _TR_KEY = 'ov_tr_cache_v1';
const _trCache = (() => { try { return new Map(JSON.parse(sessionStorage.getItem(_TR_KEY) || '[]')); } catch { return new Map(); } })();
let _trSaveT = 0;
function _trRemember(to, text, val) {
    _trCache.set(to + '\u0001' + text, val);
    if (_trCache.size > 400) _trCache.delete(_trCache.keys().next().value);
    clearTimeout(_trSaveT);
    _trSaveT = setTimeout(() => { try { sessionStorage.setItem(_TR_KEY, JSON.stringify([..._trCache].slice(-400))); } catch { /* full */ } }, 800);
}
function _trShow(el, d, to) {
    if (!d || !d.text || el.querySelector(`.chat-translation[data-to="${CSS.escape(to)}"]`)) return;
    const node = _translationEl({ from: d.from, to, text: d.text });
    node.dataset.to = to;
    el.appendChild(node);
}
async function _translateForMe(el, text, btn) {
    const to = _viewerLang();
    const existing = el.querySelector(`.chat-translation[data-to="${CSS.escape(to)}"]`);
    if (existing) { existing.hidden = !existing.hidden; return; }
    const hit = _trCache.get(to + '\u0001' + text);
    if (hit) { _trShow(el, hit, to); return; }
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span>'; }
    try {
        const d = await api('/i18n/translate', { method: 'POST', body: { text, to } });
        if (d && d.same) { toast(`Already in ${_LANG_LABEL[to] || to}`, 'info'); return; }
        if (!d || !d.text) { toast('Translation unavailable right now', 'error'); return; }
        _trRemember(to, text, { from: d.from, text: d.text });
        _trShow(el, d, to);
    } catch (err) { toast(err?.message || 'Translation failed', 'error'); }
    finally { if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-language"></i>'; } }
}
const _autoTr = {
    on: (() => { try { return localStorage.getItem('ov_chat_autotr') === '1'; } catch { return false; } })(),
    seen: 0, queue: [], timer: 0,
    add(el, text) {
        this.seen++;
        if (this.seen === 1) _autoTrChip();
        if (!this.on) return;
        const to = _viewerLang(), hit = _trCache.get(to + '\u0001' + text);
        if (hit) { if (hit.text) _trShow(el, hit, to); return; }
        this.queue.push([el, text]);
        if (this.queue.length > 40) this.queue.splice(0, this.queue.length - 40);   // a history load: the newest lines
        if (!this.timer) this.timer = setTimeout(() => this.flush(), 800);
    },
    async flush() {
        this.timer = 0;
        const batch = this.queue.splice(0, 20).filter(([el]) => el.isConnected);
        if (this.queue.length) this.timer = setTimeout(() => this.flush(), 1500);
        if (!batch.length) return;
        const to = _viewerLang(), texts = [...new Set(batch.map(([, t]) => t))];
        try {
            const d = await api('/i18n/translate-batch', { method: 'POST', body: { texts, to } });
            (d && d.results || []).forEach((r, i) => { if (r) _trRemember(to, texts[i], r.text ? { from: r.from, text: r.text } : { same: true }); });
            for (const [el, t] of batch) { const r = _trCache.get(to + '\u0001' + t); if (r && r.text) _trShow(el, r, to); }
        } catch { /* off or busy: the button still works */ }
    },
    toggle() {
        this.on = !this.on;
        try { localStorage.setItem('ov_chat_autotr', this.on ? '1' : '0'); } catch { /* */ }
        _autoTrChip();
        if (this.on) document.querySelectorAll('.chat-msg[data-lang]').forEach((el) => { if (el._ovRaw) this.add(el, el._ovRaw); });
    },
};
// The switch shows in the tools row once a line in another language has been seen (a room of one language never shows it).
function _autoTrChip() {
    if (!_autoTr.seen) return;
    document.querySelectorAll('.chat-tools-row').forEach((row) => {
        let b = row.querySelector('.chat-autotr');
        if (!b) { b = document.createElement('button'); b.type = 'button'; b.className = 'chat-autotr'; b.addEventListener('click', () => _autoTr.toggle()); row.appendChild(b); }
        b.classList.toggle('is-on', _autoTr.on);
        b.setAttribute('aria-pressed', String(_autoTr.on));
        b.title = _autoTr.on ? `Lines in other languages are translated to ${_LANG_LABEL[_viewerLang()] || 'your language'} as they arrive. Click to stop.` : `Translate lines in other languages to ${_LANG_LABEL[_viewerLang()] || 'your language'} automatically`;
        b.innerHTML = `<i class="fa-solid fa-language"></i> <span>${_autoTr.on ? 'Translating' : 'Translate chat'}</span>`;
    });
}
// "Auto-translated ↔ Japanese" pill in every chat tools row while in a non-English channel.
function _updateTranslateHint(lang) {
    _chatChannelLang = lang || 'en';
    document.querySelectorAll('.chat-tools-row').forEach((row) => {
        let pill = row.querySelector('.chat-translate-hint');
        if (_chatChannelLang === 'en') { if (pill) pill.remove(); return; }
        if (!pill) { pill = document.createElement('span'); pill.className = 'chat-translate-hint'; row.appendChild(pill); }
        const name = _LANG_LABEL[_chatChannelLang] || _chatChannelLang;
        pill.title = `This streamer reads ${name}. Type in YOUR language — every message is auto-translated to ${name} for them, and their ${name} is translated to English for you.`;
        pill.innerHTML = `<i class="fa-solid fa-language"></i> <span>Auto-translated with ${esc(name)}</span>`;
    });
}

/* ── Message handling ─────────────────────────────────────────── */
/* ── VIP member badge ──────────────────────────────────────────
   OpenVibe.Chat marks a member's messages with the creator's VIP badge ({ creator, perk, name,
   badge, label }): on the message itself, as metadata.vip_badge on history, or a beat later as
   { type:'chat_vip_badge', id, vip_badge }. It is plain data, rendered as text only. */
function _msgVipBadge(msg) {
    if (!msg) return null;
    if (msg.vip_badge && typeof msg.vip_badge === 'object') return msg.vip_badge;
    if (msg.metadata) {
        try {
            const m = typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata;
            if (m && m.vip_badge && typeof m.vip_badge === 'object') return m.vip_badge;
        } catch { /* not JSON */ }
    }
    return null;
}
function _vipBadgeEl(b) {
    const el = document.createElement('span');
    el.className = 'chat-badge chat-vip-badge';
    el.textContent = String(b.label || b.name || 'Member').slice(0, 24);
    el.dataset.tip = `${String(b.name || 'VIP member').slice(0, 60)}`;
    return el;
}
function _placeVipBadge(el, b) {
    if (!el || !b || el.querySelector('.chat-vip-badge')) return;
    el.querySelectorAll('.chat-badge-sub').forEach((s) => s.remove());   // VIP supersedes Live's own subscriber star
    const user = el.querySelector('.chat-user');
    if (user) user.parentNode.insertBefore(_vipBadgeEl(b), user);
}
function _applyChatVipBadge(evt) {
    if (!evt || evt.id == null || !evt.vip_badge) return;
    document.querySelectorAll(`.chat-msg[data-msg-id="${CSS.escape(String(evt.id))}"]`).forEach((el) => _placeVipBadge(el, evt.vip_badge));
}
/** "edited": one quiet word right after the message's words, on its line; the time it changed on hover. */
function _chatEditedMark(el, at) {
    const text = el.querySelector('.chat-text');
    if (!text) return;
    let mark = el.querySelector('.chat-edited');
    if (!mark) { mark = document.createElement('small'); mark.className = 'chat-edited'; }
    if (mark.previousSibling !== text) text.after(mark);
    const when = at ? new Date(at) : null;
    mark.textContent = 'edited';
    mark.title = when && !isNaN(when) ? `Edited at ${when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'Edited';
}

/** One cluster of a message's actions (reply, edit, translate), at its corner, shown on hover, focus or a tap. */
function _chatActions(el) {
    let acts = el.querySelector(':scope > .chat-msg-actions');
    if (!acts) { acts = document.createElement('span'); acts.className = 'chat-msg-actions'; el.appendChild(acts); }
    if (!el.hasAttribute('tabindex')) el.tabIndex = 0;
    return acts;
}
function _chatActionBtn(cls, icon, label) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.title = label; b.setAttribute('aria-label', label);
    b.innerHTML = `<i class="fa-solid ${icon}" aria-hidden="true"></i>`;
    return b;
}


/* A reply names the persisted row, not its position or the text a stranger typed.
 * Chat message IDs and stream-timeline IDs have separate namespaces. No ID means
 * a local-only notice: no invented durable ref. The server independently checks scope. */
function _chatReplyUrl(value) {
    try {
        const v = String(value || '');
        const u = v.startsWith('/') && !v.startsWith('//') ? new URL(v, 'https://openvibe.live') : new URL(v);
        if (u.protocol === 'https:' && !u.username && !u.password && !u.port &&
            ['openvibe.live','openvibe.chat','openvibe.video','openvibe.network'].includes(u.hostname)) return u.href;
    } catch { /* no address */ }
    return null;
}
function _chatReplyTitle(value) {
    return String(value || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
}
function _chatEventReply(namespace, id, title, url, glyph = '↪') {
    const key = String(id ?? '');
    const safe = _chatReplyUrl(url);
    const label = _chatReplyTitle(_spoilFree(title)) || 'Event';
    if (!/^[1-9]\d{0,15}$/.test(key)) return { localEvent: true, title: label, glyph };
    return { ref: { kind: 'event', id: namespace + ':' + key, title: label, ...(safe ? { url: safe } : {}) }, glyph };
}
function _chatReplyTarget(row) { return row && (row._ovReply || row._ovMsg); }
function _chatRowReply(el, reply) {
    if (!reply) return;
    el._ovReply = reply;
    const acts = _chatActions(el);
    if (!acts.querySelector('.chat-reply-btn')) acts.prepend(_chatActionBtn('chat-reply-btn', 'fa-reply', 'Reply'));
    el.classList.add('chat-msg-hoverable');
    if (reply.ref) el.dataset.replyEventId = reply.ref.id;
}
function _chatEventReplyFor(ev) {
    const title = ev.kind === 'live' ? ev.name + ' went live' :
        ev.kind === 'vod' ? ev.name + ' saved a broadcast: ' + ev.title : ev.name + ' on The Rundown: ' + ev.title;
    return _chatEventReply('chat', ev.id, title, ev.url, ev.kind === 'live' ? '●' : ev.kind === 'vod' ? '▣' : '▤');
}
function _chatMessageReply(msg, text) {
    const type = msg.message_type || 'chat';
    if (['system','clip','donation','callout','news'].includes(type)) {
        const title = type === 'clip' ? (msg.clip?.title || text || 'New clip') : text;
        return _chatEventReply('chat', msg.id, title, type === 'clip' && msg.clip?.clip_id ? videoHref('clip', msg.clip.clip_id) : null,
            type === 'clip' ? '✂' : type === 'donation' ? '♥' : '↪');
    }
    return { id: msg.id, username: msg.username || msg.displayName || 'anon', display_name: msg.display_name || msg.displayName || null,
        source_platform: msg.source_platform || null, role: msg.role || null, user_id: msg.user_id, message: chatReplySnippet(text) };
}
function _chatAttachReply(msg, reply, supported, limit = 500) {
    if (!reply) return;
    if (!reply.ref && !reply.localEvent) { if (reply.id != null) msg.reply_to_id = reply.id; return; }
    const ref = reply.ref;
    const title = _chatReplyTitle(ref?.title || reply.title);
    const url = _chatReplyUrl(ref?.url);
    if (ref?.kind === 'event' && /^(chat|stream):[1-9]\d{0,15}$/.test(ref.id) && title) {
        msg.reply_ref = { kind: 'event', id: ref.id, title, ...(url ? {url} : {}) };
    }
    // Older Chat ignores the field. Keep the answer meaningful on the single ordinary
    // message; no second send or retry. Preserve the existing muted-TTS leading dot.
    if ((!supported || !msg.reply_ref) && title) {
        const muted = msg.message.startsWith('.');
        const candidate = (muted ? '.' : '') + title + ' — ' + (muted ? msg.message.slice(1) : msg.message);
        if (candidate.length <= limit) msg.message = candidate;
    }
}
function _chatNewQuote(reply) {
    if (!reply?.ref || reply.ref.kind !== 'event' || !/^(chat|stream):[1-9]\d{0,15}$/.test(reply.ref.id)) return null;
    const title = _chatReplyTitle(reply.title);
    if (!title) return null;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chat-reply-header chat-event-quote'; b.dataset.replyEvent = reply.ref.id;
    const url = _chatReplyUrl(reply.url); if (url) b.dataset.replyUrl = url;
    const glyph = document.createElement('span'); glyph.textContent = '↪'; glyph.setAttribute('aria-hidden','true');
    const text = document.createElement('span'); text.className = 'chat-reply-snippet'; text.textContent = title;
    b.append(glyph, text); b.addEventListener('click', () => scrollToReplyTarget(b));
    return b;
}
function _chatReplyAlias(el, reply) {
    if (!reply?.ref) return;
    if (!el._ovReplyAliases) el._ovReplyAliases = new Set();
    el._ovReplyAliases.add(reply.ref.id);
}
/* A fold keeps the actual rows and their IDs. Native disclosure keeps each reply
 * keyboard-reachable; a quote opens its folded row before scrolling. */
function _chatAppendEvent(container, el, kind) {
    const labels = { vod: 'recordings saved', rundown: 'Rundown episodes', live: 'stream notices' };
    const last = _chatLastRow(container);
    el.dataset.foldKind = kind;
    if (!labels[kind] || !last || last.dataset.foldKind !== kind ||
        last.classList.contains('chat-msg-deleted') || (last.classList.contains('chat-event-fold') && last.children.length >= 7) ||
        (last.dataset.chatScope && el.dataset.chatScope && last.dataset.chatScope !== el.dataset.chatScope)) {
        container.appendChild(el); return;
    }
    let group = last;
    if (!last.classList.contains('chat-event-fold')) {
        group = document.createElement('details');
        group.className = 'chat-msg chat-event-fold'; group.dataset.foldKind = kind;
        if (el.dataset.chatScope) group.dataset.chatScope = el.dataset.chatScope;
        const summary = document.createElement('summary'); group.append(summary);
        container.insertBefore(group, last); group.append(last);
    }
    group.append(el);
    group.firstElementChild.textContent = (group.children.length - 1) + ' ' + labels[kind];
}

function _applyChatEdited(evt) {
    const m = evt && evt.message;
    if (!m || !Number.isSafeInteger(Number(evt.id))) return;
    document.querySelectorAll(`.chat-msg[data-msg-id="${CSS.escape(String(evt.id))}"]`).forEach((el) => {
        const text = el.querySelector('.chat-text');
        if (!text) return;
        const raw = String(m.message || '');
        const muted = raw.trimStart().startsWith('.');
        el.classList.toggle('chat-msg-tts-off', muted);
        const shown = muted ? raw.replace(/^\s*\.\s?/, '') : raw;
        text.innerHTML = typeof parseEmotes === 'function' ? parseEmotes(shown) : esc(shown);
        text.removeAttribute('data-chat-terms');
        _chatLinkTerms(text);
        _chatEditedMark(el, m.edited_at);
        if (el._ovPaid && window.OVRelayLines) _relayDecorate(el, text, el._ovPaid[0], el._ovPaid[1]);   // its chip stays
        el._ovRaw = raw;
        if (el._ovMsg) el._ovMsg.message = chatReplySnippet(raw);
        if (el._ovReply) el._ovReply.message = chatReplySnippet(raw);
    });
    _chatCacheEdit(evt.id, m);
}

/*
 * Link cards (plan §Y.1 A8): OpenVibe.Chat reads the addresses a message carries and, a moment after the line, sends
 * `chat_embeds` { id, embeds } to the stream's chat; a history row carries its `embeds`. Shared's OVLinkCard draws them
 * (openvibe-shared 4.320.0, loaded the first time a message has one): https links, OpenVibe.Media pictures only, all
 * text. Two per message at most: a stream chat moves fast.
 */
const _CHAT_EMBEDS_MAX = 2;
let _linkCardLoad = null;
function _linkCardReady() {
    if (window.OVLinkCard) return Promise.resolve(window.OVLinkCard);
    if (!_linkCardLoad) {
        _linkCardLoad = new Promise((resolve) => {
            const sc = document.createElement('script');
            sc.src = (window.ov && ov.url) ? ov.url('/shared/ov-linkcard.js') : '/shared/ov-linkcard.js'; sc.async = true;
            sc.onload = () => resolve(window.OVLinkCard || null);
            // A failed load is tried again after five minutes, not on every line that carries an address.
            sc.onerror = () => { setTimeout(() => { _linkCardLoad = null; }, 300000); resolve(null); };
            document.head.appendChild(sc);
        });
    }
    return _linkCardLoad;
}
// A video's card plays it in place and opens its description and top comments (openvibe-shared 4.566.0; Chat reads them from
// YouTube when somebody asks, GET /api/chat/link-details). A card that grew: a reader at the end stays there, but never past
// the top of the card they just opened.
const _CHAT_EMBEDS_OPTS = { max: _CHAT_EMBEDS_MAX, play: true, details: (url) => api(`/chat/link-details?url=${encodeURIComponent(url)}`) };
function _chatEmbedsGrew(e) {
    const { messages: container } = getChatEl();
    if (!container || !container.contains(e.target) || !_chatPinned || _chatUserScrolledUp) return;
    container.scrollTop = container.scrollHeight;
    const above = container.getBoundingClientRect().top - e.target.getBoundingClientRect().top;
    if (e.detail && e.detail.change > 0 && above > 0) container.scrollTop -= above + 8;
}
const _chatEmbedsHost = (el) => Array.prototype.find.call(el.children || [], (c) => c.classList && c.classList.contains('chat-embeds')) || null;
function _chatDrawEmbeds(el, embeds) {
    if (!el || !Array.isArray(embeds)) return;
    const list = embeds.filter((e) => e && typeof e === 'object').slice(0, _CHAT_EMBEDS_MAX);
    const old = _chatEmbedsHost(el);
    if (!list.length) { if (old) old.remove(); return; }
    _linkCardReady().then((M) => {
        if (!M) return;
        const { messages: container } = getChatEl();
        const pinned = !!(container && _chatPinned && !_chatUserScrolledUp);
        let host = _chatEmbedsHost(el);
        if (!host) { host = document.createElement('div'); host.className = 'chat-embeds'; host.addEventListener('ov-linkcard-size', _chatEmbedsGrew); el.appendChild(host); }
        if (!M.render(host, list, _CHAT_EMBEDS_OPTS)) host.remove();
        if (pinned && container) container.scrollTop = container.scrollHeight;
    });
}
function _applyChatEmbeds(evt) {
    if (!evt || !Number.isSafeInteger(Number(evt.id)) || !Array.isArray(evt.embeds)) return;
    document.querySelectorAll(`.chat-msg[data-msg-id="${CSS.escape(String(evt.id))}"]`).forEach((el) => _chatDrawEmbeds(el, evt.embeds));
    _chatCacheEmbeds(evt.id, evt.embeds);
}

function handleChatMessage(msg) {
    // Somebody may need help (OpenVibe.Chat's private frame to the room's staff) and each join's answer: the studio shows
    // the notices at the top of its chat (dashboard-help-notices.js), from this socket.
    if (msg.type === 'help_notice' || msg.type === 'auth') { try { document.dispatchEvent(new CustomEvent('ov:chat-frame', { detail: msg })); } catch { /* */ } }
    switch (msg.type) {
        case 'chat_translation':
            _applyChatTranslation(msg);
            break;
        case 'chat_vip_badge':
            _applyChatVipBadge(msg);
            break;
        case 'chat_edited':
            _applyChatEdited(msg);
            break;
        case 'chat_embeds':
            _applyChatEmbeds(msg);
            break;
        case 'line-person':
            _applyLinePerson(msg);
            break;
        case 'live-card':
            _chatEvLiveNews(msg.message);
            break;
        case 'decor-updated':
            _applyDecorUpdated(msg);
            break;
        case 'chat':
            if (_chatLineExpired(msg)) break;   // already past its expiry: never drawn, never spoken
            addChatMessage(msg);
            // Self-mode TTS: speak every incoming chat message via browser synthesis
            // Only use broadcast TTS when viewing own channel chat
            if (_isViewingOwnBroadcastChat() && broadcastState?.settings?.ttsMode === 'self') {
                if (typeof speakBroadcastTTS === 'function' && _isTTSEnabledForSource(msg.source_platform)) {
                    speakBroadcastTTS(msg.message || msg.text, msg.username);
                }
            }
            break;
        case 'gotti':
            addGottiMessage(msg);
            break;
        case 'system':
            if (_chatEventOf(msg)) addChatMessage(msg);
            else addSystemMessage(msg.message || msg.text, false, msg);
            break;
        case 'stream-event':
            renderStreamEventCard(msg);
            _chatHoldNotice({ ev: msg, opts: {} });
            break;
        case 'donation':
            addDonationMessage(msg);
            break;
        case 'goal-update':
            if (typeof updateGoalInWidget === 'function' && msg.goal) updateGoalInWidget(msg.goal);
            break;
        case 'goal-reached':
            addDonationGoalMessage(msg);
            if (typeof goalReachedInWidget === 'function' && msg.goal) goalReachedInWidget(msg.goal);
            break;
        case 'user-count':
            updateViewerCount(msg.count, msg.stream_id);
            updateTabViewerCount(msg.stream_id, msg.count);
            // Also update broadcast page viewer count element
            if (typeof updateViewerCountBroadcast === 'function') updateViewerCountBroadcast(msg.count);
            break;
        case 'users-list':
            renderChatUsersList(msg.users);
            break;
        case 'auth':
            if (chatWs) chatWs._replyRefSupported = msg.reply_ref_supported === true;
            _friendlyNoteNewcomer(msg.newcomer);
            // Remember who WE are in this chat (stable key + display name) so TTS of
            // our own messages can be skipped locally (see _isOwnTtsMessage).
            _myChatIdentity = {
                key: msg.core_username ? `user:${msg.core_username}` : `anon:${msg.username}`,
                name: String(msg.username || ''),
                core: msg.core_username || null,
            };
            _syncOwnTtsLeadership();   // signed in by now: an own-channel surface joins the speaker election
            _updateTranslateHint(msg.channel_language);
            // A surface rejoin (live↔offline swap on the same socket) re-issues this
            // confirmation — skip the duplicate "Chatting as" notice, but still run
            // the rest of the sync below (slow mode, gifs, emote scale, …).
            const _quietAuth = _suppressNextAuthNotice;
            _suppressNextAuthNotice = false;
            _chatComposerNamesYou(msg);
            if (msg.authenticated) {
                if (!_quietAuth) addRichSystemMessage(`<i class="fa-solid fa-user-check" style="margin-right:5px;opacity:0.8"></i> Chatting as ${esc(msg.display_name || msg.displayName || msg.username)}`, 'conn');
            } else {
                // Server didn't authenticate us — show as anon
                const hasToken = !!localStorage.getItem('token');
                if (hasToken) {
                    // We think we're logged in but the server rejected the token —
                    // token may be expired/invalid. Reconnect chat after loadUser refreshes auth.
                    if (!_quietAuth) addRichSystemMessage(`<i class="fa-solid fa-user" style="margin-right:5px;opacity:0.8"></i> Chatting as ${esc(msg.display_name || msg.displayName || msg.username)} (not logged in)`, 'conn');
                    console.warn('[Chat] Token rejected by server — will attempt re-auth');
                    // Re-validate token; if still valid, reconnect chat with fresh state. At most once a minute (12-15):
                    // a token Live accepts and Chat refuses made every reconnect answer the same, and chat rebuilt itself
                    // seven times a second (history, emotes and the feed card fetched each time) for as long as the page
                    // stayed open. Meanwhile it chats as a guest, as the line above says.
                    if (typeof loadUser === 'function' && Date.now() - _chatReauthAt >= CHAT_REAUTH_EVERY_MS) {
                        _chatReauthAt = Date.now();
                        loadUser().then(() => {
                            if (typeof currentUser !== 'undefined' && currentUser) {
                                // Token was actually valid (race condition) — reconnect chat
                                console.log('[Chat] Re-auth succeeded, reconnecting chat');
                                const sid = chatStreamId, ch = chatChannelUserId;
                                destroyChat();
                                if (sid || ch) initChat(sid || null, ch);
                            } else {
                                // Token truly expired — clear it and update UI
                                addSystemMessage('Session expired. Please log in again.');
                                if (typeof onAuthChange === 'function') onAuthChange();
                            }
                        }).catch(() => { });
                    }
                } else {
                    if (!_quietAuth) addRichSystemMessage(`<i class="fa-solid fa-user-check" style="margin-right:5px;opacity:0.8"></i> Chatting as ${esc(msg.display_name || msg.displayName || msg.username)}`, 'conn');
                }
            }
            // Sync slow mode state from server on join
            if (typeof msg.slowmode_seconds === 'number') {
                chatSlowModeSeconds = msg.slowmode_seconds;
                updateSlowModeIndicator();
            }
            if (typeof setGifsEnabled === 'function') {
                setGifsEnabled(msg.gifs_enabled !== false);
            }
            // Streamer-controlled emote display size for this channel (percent → CSS scale)
            applyChannelEmoteScale(msg.emote_scale);
            chatSelfDeletePolicy = {
                allowAutoDelete: msg.allow_auto_delete !== false,
                allowDeleteAll: msg.allow_self_delete_all !== false,
                minMinutes: Math.max(CHAT_SELF_DELETE_MINUTES, parseInt(msg.min_auto_delete_minutes, 10) || CHAT_SELF_DELETE_MINUTES),
            };
            syncSettingsPanelUI();
            break;
        case 'slowmode':
            chatSlowModeSeconds = msg.seconds || 0;
            updateSlowModeIndicator();
            break;
        case 'user-updated': {
            // Admin renamed us — update local identity
            if (msg.user && typeof currentUser !== 'undefined' && currentUser && currentUser.id === msg.user.id) {
                const oldUsername = currentUser.username;
                const oldDisplay = currentUser.display_name;
                if (msg.user.username) currentUser.username = msg.user.username;
                if (msg.user.display_name) currentUser.display_name = msg.user.display_name;
                if (_myChatIdentity?.core && msg.user.username) {
                    _myChatIdentity = {
                        key: `user:${msg.user.username}`,
                        core: msg.user.username,
                        name: msg.user.display_name || msg.user.username,
                    };
                } else if (_myChatIdentity?.core && msg.user.display_name) {
                    _myChatIdentity.name = msg.user.display_name;
                }
                if (msg.user.role) currentUser.role = msg.user.role;
                if (msg.user.avatar_url !== undefined) currentUser.avatar_url = msg.user.avatar_url;
                if (msg.user.profile_color) currentUser.profile_color = msg.user.profile_color;
                // Refresh auth-dependent UI
                if (typeof onAuthChange === 'function') onAuthChange();
                // Notify user of what changed
                if (msg.user.username && msg.user.username !== oldUsername) {
                    addSystemMessage(`Your username was changed to @${msg.user.username}`);
                }
                if (msg.user.display_name && msg.user.display_name !== oldDisplay) {
                    addSystemMessage(`Your display name was changed to ${msg.user.display_name}`);
                }
            }
            break;
        }
        case 'clear': {
            _chatApplyClear(_chatActiveScope());
            addSystemMessage('Chat was cleared by a moderator');
            break;
        }
        case 'chat_held': {
            // Automod held these after all (red, for who moderates here), or somebody let them through (no longer red).
            (Array.isArray(msg.ids) ? msg.ids : []).forEach((id) => {
                document.querySelectorAll(`.chat-msg[data-msg-id="${Number(id)}"]`).forEach((el) => _chatMarkHeld(el, msg.why));
                const line = _heldForScreen.get(String(id));
                if (msg.why) _chatScreenDrop([id]);
                else if (line) { _heldForScreen.delete(String(id)); _chatScreenLine({ ...line, held: undefined }); }
            });
            document.querySelectorAll('.chat-rows').forEach((el) => _chatRowsPass(el));   // who stands with whom changed
            break;
        }
        case 'delete-messages': {
            // Remove specific messages from the DOM by their IDs (for other viewers;
            // the acting moderator already removed them optimistically).
            removeMessagesFromDom(msg.ids, _chatActiveScope());
            break;
        }
        case 'purge': {
            // Time-range purge — remove messages within the range from DOM and pending replay queues
            _chatApplyPurgeRange(msg);
            addSystemMessage(`Messages purged by ${msg.by || 'a moderator'}`);
            break;
        }
        case 'self-delete-result': {
            const scopeLabel = msg.scope === 'stream' ? 'this chat' : 'your chat history';
            toast(`Deleted ${msg.count || 0} of your message(s) from ${scopeLabel}`, 'success');
            break;
        }
        case 'tts':
            if (_chatLineExpired(msg)) break;
            // Shown as a chat line too (people heard /tts and saw nothing); speaking below is unchanged.
            addChatMessage({ ...msg, type: 'chat', message_type: 'tts' });
            // Legacy browser-side TTS (Self TTS mode)
            // Only use broadcast TTS path when viewing own channel chat
            if (_isViewingOwnBroadcastChat() && broadcastState?.settings?.ttsMode === 'self') {
                // Own channel while live: one speaking tab per device.
                if (isOwnChannelTtsSpeaker() && isChatTTSEnabled({ streaming: true }) && typeof speakBroadcastTTS === 'function' && _isTTSEnabledForSource(msg.source_platform)) {
                    speakBroadcastTTS(msg.message || msg.text, msg.username);
                }
            } else if (_isOwnChannelChat()) {
                // Own channel on any surface (popout / channel page): the streamer IS
                // the audience — no self-filter, one speaking tab per device, gated by
                // the live/offline own-channel TTS options.
                if (isOwnChannelTtsSpeaker() && _ownChannelTtsWanted() && _isTTSEnabledForSource(msg.source_platform)) {
                    speakTTS(msg.message || msg.text, msg.voiceFX, msg.username);
                }
            } else if (chatSettings.ttsHearWatching && isChatTTSEnabled() && (chatSettings.ttsHearOwn || !_isOwnTtsMessage(msg)) && _isTTSEnabledForSource(msg.source_platform)) {
                speakTTS(msg.message || msg.text, msg.voiceFX, msg.username);
            }
            break;
        case 'tts-audio':
            // Server-synthesized TTS audio (Site-Wide TTS mode)
            // Only route through broadcast audio when on own channel
            if (_isViewingOwnBroadcastChat() && typeof playBroadcastTTSAudio === 'function') {
                if (isOwnChannelTtsSpeaker() && isChatTTSEnabled({ streaming: true }) && _isTTSEnabledForSource(msg.source_platform)
                    && !_ttsRecentlyPlayed(msg)) playBroadcastTTSAudio(msg);
            } else if (_isOwnChannelChat()) {
                if (isOwnChannelTtsSpeaker() && _ownChannelTtsWanted() && _isTTSEnabledForSource(msg.source_platform)) playTTSAudio(msg);
            } else if (chatSettings.ttsHearWatching && isChatTTSEnabled() && (chatSettings.ttsHearOwn || !_isOwnTtsMessage(msg)) && _isTTSEnabledForSource(msg.source_platform)) {
                playTTSAudio(msg);
            }
            break;
        case 'soundboard-audio':
            // Chat sound clips (101soundboards + channel !sound commands) — play through the
            // audio queue with pitch/speed modifiers. Gated on the sounds toggle, NOT TTS.
            // Own-channel clips follow the one-speaking-tab rule like TTS, on every surface.
            if (_isViewingOwnBroadcastChat() && typeof playBroadcastTTSAudio === 'function') {
                if (isOwnChannelTtsSpeaker() && isChatSoundsEnabled()) playBroadcastTTSAudio(msg);
            } else if (_isOwnChannelChat()) {
                if (isOwnChannelTtsSpeaker() && isChatSoundsEnabled()) playTTSAudio(msg);
            } else if (isChatSoundsEnabled()) {
                playTTSAudio(msg);
            }
            break;
        case 'ban':
        case 'timeout':
            addSystemMessage(msg.message || `User ${msg.username} was ${msg.type === 'ban' ? 'banned' : 'timed out'}`);
            break;
        case 'error':
            addSystemMessage(msg.message, true);
            break;
        case 'emotes-updated':
            // A channel emote was added/removed — refresh so it works without a reload.
            if (typeof reloadChannelEmotes === 'function') reloadChannelEmotes(chatStreamId);
            break;
        case 'sounds-updated':
            // A channel sound command changed — refresh the picker's Channel Sounds.
            if (typeof reloadChannelSounds === 'function') reloadChannelSounds(chatStreamId);
            break;
        case 'server_restart':
            // A deploy is restarting the chat server. No reload needed: if the socket drops it reconnects
            // on its own (with a short random delay, so everyone does not arrive at once), and only then
            // does the reader see "updating". A restart that never drops this socket says nothing: the
            // notice used to show "updating" at once and clear it only on a reconnect, so it stuck when
            // the socket stayed up (owner's popout, 2026-10-18).
            _chatServerUpdating = true;
            clearTimeout(_chatUpdatingTimer);
            _chatUpdatingTimer = setTimeout(() => { _chatServerUpdating = false; }, 60000);
            break;
        case 'update': {
            // Deploy notice: one rolling card per run of deploys, replaced in place by id (never duplicated).
            // Asked first which commits only touched workshop files, so a release of those never moves the card.
            const deploy = { id: msg.id, commits: msg.commits, deploys: msg.deploys, first_at: msg.first_at || msg.timestamp, updated_at: msg.updated_at || msg.timestamp, fresh: msg.fresh };
            _deployAskFiles(deploy.commits).then(() => renderDeployCard(deploy, { live: true }));
            break;
        }
        case 'coin_earned':
            if (typeof handleCoinEarned === 'function') handleCoinEarned(msg);
            break;
        case 'redemption': {
            const { messages: rContainer } = getChatEl();
            if (rContainer && typeof renderRedemption === 'function') renderRedemption(msg, rContainer);
            break;
        }
        case 'vc-call-invite': {
            _showIncomingVcCallOverlay(msg);
            break;
        }
        case 'vc-call-response': {
            _handleVcCallResponse(msg);
            break;
        }
        case 'voice-channels': {
            // The server pushes the sidebar list on every change; the voice code applies it when loaded.
            if (typeof vcApplyChannels === 'function') vcApplyChannels(msg.channels);
            break;
        }
    }
}


// ── Friendly global chat ────────────────────────────────────────────────────────────────────
// Viewer-side only: rows that match server/chat/moderation-utils.js FRIENDLY_FILTER_CATEGORIES are
// folded into a "hidden by Friendly chat · Show" line in global chat. On by default for a viewer's
// first day (the server says so in the chat `auth` message); the viewer's own choice always wins.
// Until the server has answered for a new browser, it is on — first impressions are the point.
const _FRIENDLY_RULES_KEY = 'ovchat:friendly-rules:v1';
const _FRIENDLY_NEWCOMER_KEY = 'ovchat:newcomer:v1';
let _friendlyRules = null;
let _friendlyRulesLoading = null;
let _friendlyNewcomer = (() => { try { const v = JSON.parse(localStorage.getItem(_FRIENDLY_NEWCOMER_KEY)); return v && typeof v.newcomer === 'boolean' ? v.newcomer : null; } catch { return null; } })();

function _friendlyOn() {
    if (chatSettings.friendlyGlobal === true || chatSettings.friendlyGlobal === false) return chatSettings.friendlyGlobal;
    return _friendlyNewcomer !== false;
}
function _friendlyNoteNewcomer(v) {
    if (typeof v !== 'boolean') return;
    const was = _friendlyOn();
    _friendlyNewcomer = v;
    try { localStorage.setItem(_FRIENDLY_NEWCOMER_KEY, JSON.stringify({ newcomer: v, at: Date.now() })); } catch { /* */ }
    syncSettingsPanelUI();
    // Found out this browser is not new after all: show what was folded away.
    if (was && !_friendlyOn()) document.querySelectorAll('.chat-friendly-group').forEach((g) => _friendlyReveal(g));
}
function _friendlyCompile(cats) {
    return (cats || []).map((c) => ({ key: c.key, res: (c.patterns || []).map((p) => { try { return new RegExp(p, 'i'); } catch { return null; } }).filter(Boolean) }));
}
function _friendlyEnsureRules() {
    if (_friendlyRules) return Promise.resolve(_friendlyRules);
    if (!_friendlyRulesLoading) {
        try { const c = JSON.parse(localStorage.getItem(_FRIENDLY_RULES_KEY)); if (c && Array.isArray(c.categories)) _friendlyRules = _friendlyCompile(c.categories); } catch { /* */ }
        _friendlyRulesLoading = api('/chat/filters/friendly').then((d) => {
            _friendlyRules = _friendlyCompile(d.categories);
            try { localStorage.setItem(_FRIENDLY_RULES_KEY, JSON.stringify({ categories: d.categories, at: Date.now() })); } catch { /* */ }
            return _friendlyRules;
        }).catch(() => _friendlyRules);
    }
    return _friendlyRules ? Promise.resolve(_friendlyRules) : _friendlyRulesLoading;
}
/**
 * A line of text with the words the friendly filter folds out of chat masked (12-10, Maticus: global chat's AI summary
 * showed the very words the filter hides from a newcomer). The first letter stays, the rest are dots; nothing changes
 * when the filter is off for this viewer. Global chat's AI strip, panel and timeline use it (app-chatpage.js).
 */
function friendlyText(text) {
    const s = String(text == null ? '' : text);
    if (!_friendlyOn() || !_friendlyRules) return s;
    let out = s;
    for (const c of _friendlyRules) {
        for (const re of c.res) {
            const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
            out = out.replace(g, (m) => m.charAt(0) + '\u2022'.repeat(Math.max(2, m.length - 1)));
        }
    }
    return out;
}
window.ovFriendlyText = friendlyText;
window.ovFriendlyReady = () => _friendlyEnsureRules();

function _friendlyHides(msg) {
    if (!_friendlyOn() || !_friendlyRules || !msg || msg.held) return false;   // a held line is there to be seen by who moderates
    const type = msg.message_type || 'chat';
    if (type !== 'chat' && type !== 'tts') return false;
    // Never fold a viewer's own words away from them.
    const me = typeof getCurrentUsername === 'function' ? getCurrentUsername() : '';
    if (me && String(msg.username || '').toLowerCase() === String(me).toLowerCase()) return false;
    const text = String(msg.message || msg.text || '');
    if (!text) return false;
    const n = normalizeSlurPatternText(text);
    const raw = text.toLowerCase();
    return _friendlyRules.some((c) => c.res.some((re) => re.test(n) || re.test(raw)));
}
/** Append a folded row: consecutive folded rows share one "N hidden" line. */
function _friendlyAppend(container, el) {
    el.classList.add('chat-friendly-hidden');
    let group = _chatLastRow(container);
    if (!group || !group.classList.contains('chat-friendly-group') || group.classList.contains('is-open')) {
        group = document.createElement('div');
        group.className = 'chat-friendly-group';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chat-friendly-toggle';
        btn.innerHTML = '<i class="fa-solid fa-eye-slash" aria-hidden="true"></i><span class="chat-friendly-count"></span><span class="chat-friendly-show">Show</span>';
        group.appendChild(btn);
        container.appendChild(group);
    }
    group.appendChild(el);
    const n = group.querySelectorAll(':scope > .chat-msg').length;
    group.querySelector('.chat-friendly-count').textContent = `${n} message${n === 1 ? '' : 's'} hidden by Friendly chat`;
}
function _friendlyReveal(group) {
    group.classList.add('is-open');
    group.querySelector('.chat-friendly-toggle')?.remove();
}
function _friendlyToggleInfo(btn) {
    const text = btn.closest('.csp-section')?.querySelector('.csp-info-text');
    if (!text) return;
    text.hidden = !text.hidden;
    btn.setAttribute('aria-expanded', String(!text.hidden));
}

/* ── Term chips (plan-link-graph-1218 piece 5): OpenVibe site names and features as light chips in live chat ──
   The registry is Network's public GET /api/v1/terms. We keep only site and feature terms, compile the shared
   ov-terms matcher once, and link each message's rendered .chat-text DOM (OVTerms.linkDom skips existing links,
   code, quotes and headings). The user's "Site and feature chips" setting removes/restores the anchors' hrefs, so
   off leaves plain text, not hidden words. Any failure leaves the chat text untouched. */
const CHAT_TERM_KINDS = new Set(['site', 'feature']);
const CHAT_TERM_DEFAULT_REGISTRY = 'https://openvibe.network/api/v1/terms';
const _chatTermState = { matcher: null, pending: null, script: null, started: false, done: false, failedAt: 0 };

function _chatTermRegistryUrl() {
    const meta = document.querySelector ? document.querySelector('meta[name="ov-terms-url"]') : null;
    return (meta && meta.content) || CHAT_TERM_DEFAULT_REGISTRY;
}

function _chatEnsureOVTerms() {
    if (window.OVTerms && typeof window.OVTerms.compile === 'function') return Promise.resolve(window.OVTerms);
    if (_chatTermState.script) return _chatTermState.script;
    _chatTermState.script = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = (window.ov && ov.url) ? ov.url('/shared/ov-terms.js') : '/shared/ov-terms.js';
        s.async = true;
        s.onload = () => { _chatTermState.script = null; resolve(window.OVTerms || null); };
        s.onerror = () => { _chatTermState.script = null; resolve(null); };
        (document.head || document.documentElement).appendChild(s);
    });
    return _chatTermState.script;
}

function _chatLoadTermMatcher() {
    if (_chatTermState.matcher) return Promise.resolve(_chatTermState.matcher);
    if (_chatTermState.pending) return _chatTermState.pending;
    if (_chatTermState.done || Date.now() - _chatTermState.failedAt < 60000) return Promise.resolve(null);
    _chatTermState.pending = (async () => {
        const terms = await _chatEnsureOVTerms();
        if (!terms || typeof terms.compile !== 'function') return null;
        const res = await fetch(_chatTermRegistryUrl(), {
            credentials: 'omit',
            headers: { Accept: 'application/json' },
        });
        if (!res || !res.ok) throw new Error('terms registry unavailable');
        const body = await res.json();
        if (!body || !Array.isArray(body.terms)) throw new Error('terms registry malformed');
        const publicTerms = body.terms.filter((t) => t && CHAT_TERM_KINDS.has(String(t.kind || '')));
        _chatTermState.done = true;
        if (!publicTerms.length) return null;
        const matcher = terms.compile(publicTerms, { version: typeof body.version === 'string' ? body.version : null });
        _chatTermState.matcher = matcher && matcher.size ? matcher : null;
        return _chatTermState.matcher;
    })().catch(() => {
        _chatTermState.failedAt = Date.now();
        return null;
    }).finally(() => { _chatTermState.pending = null; });
    return _chatTermState.pending;
}

function _chatSyncTermChips(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    const links = [];
    if (scope.matches && scope.matches('a.ov-term')) links.push(scope);
    for (const a of scope.querySelectorAll('a.ov-term')) links.push(a);
    const on = chatSettings.chatTermChips !== false;
    for (const a of links) {
        if (!a.hasAttribute('data-ov-href')) {
            const href = a.getAttribute('href');
            if (!href) continue;
            a.setAttribute('data-ov-href', href);
        }
        const href = a.getAttribute('data-ov-href');
        if (!href) continue;
        if (on) {
            if (a.getAttribute('href') !== href) a.setAttribute('href', href);
            a.setAttribute('target', '_blank');
            a.setAttribute('rel', 'noopener noreferrer');
        } else {
            a.removeAttribute('href');
            a.removeAttribute('target');
            a.removeAttribute('rel');
        }
    }
}

function _chatApplyTermChips(scope, matcher) {
    if (!scope || typeof scope.querySelectorAll !== 'function' || !matcher || !window.OVTerms ||
        typeof window.OVTerms.linkDom !== 'function') return 0;
    const targets = [];
    if (scope.matches && scope.matches('.chat-text, .fullscreen-chat-text') && !scope.dataset.chatTerms) targets.push(scope);
    for (const el of scope.querySelectorAll('.chat-text, .fullscreen-chat-text')) if (!el.dataset.chatTerms) targets.push(el);
    let linked = 0;
    for (const el of targets) {
        if (!el.textContent || !el.textContent.trim()) continue;
        el.dataset.chatTerms = '1';
        try {
            const mentions = window.OVTerms.linkDom(el, { matcher, density: 0 });
            linked += Array.isArray(mentions) ? mentions.length : 0;
        } catch { /* leave the message plain */ }
    }
    return linked;
}

/** Link the message text in `root` with the cached matcher, loading it once; safe to call per render. */
function _chatLinkTerms(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    if (_chatTermState.matcher) {
        _chatApplyTermChips(scope, _chatTermState.matcher);
        _chatSyncTermChips(scope);
        return;
    }
    if (_chatTermState.done || _chatTermState.started || Date.now() - _chatTermState.failedAt < 60000) return;
    _chatTermState.started = true;
    _chatLoadTermMatcher().then((matcher) => {
        _chatTermState.started = false;
        if (!matcher) return;
        _chatApplyTermChips(document, matcher);
        _chatSyncTermChips(document);
    });
}

if (typeof document !== 'undefined') _chatLinkTerms(document);
/* ── end term chips ── */

/* ── A message for who moderates the room (`held`) ── a red row with its reason and the two things to do with it. */
// `banned`: a linked person banned or timed out in this room, writing from Twitch, Kick or YouTube (OpenVibe.Chat linked-acts.js).
const _HELD_WHY = { word: 'Anti-Slur Nudge', name: 'Anti-Slur Nudge, for the name it was said under', sender: 'Anti-Slur Nudge, they kept trying',
    banned: 'banned or timed out here' };
const _chatIsAdmin = () => !!currentUser && (currentUser.role === 'admin' || currentUser.role === 'owner');
/** An admin who turned them off in the chat's settings (chat-core.js showHeldMessages); for anybody else the switch means nothing. */
const _heldOff = () => chatSettings.showHeldMessages === false && _chatIsAdmin();
// The chat over a fullscreen picture is what viewers see: a held line comes there when somebody lets it through.
const _heldForScreen = new Map();   // id -> the line, newest 50
function _chatScreenLine(msg) {
    if (!msg.held) { queueFullscreenChatEntry({ ...buildFullscreenChatEntry(msg), id: msg.id }); return; }
    if (msg.id == null) return;
    _heldForScreen.set(String(msg.id), msg);
    if (_heldForScreen.size > 50) _heldForScreen.delete(_heldForScreen.keys().next().value);
}
function _chatScreenDrop(ids) {
    const gone = new Set(ids.map(String));
    for (const id of gone) _heldForScreen.delete(id);
    _fullscreenChatRecent = _fullscreenChatRecent.filter((e) => !(e.id != null && gone.has(String(e.id))));
    getFullscreenChatEls().messages?.querySelectorAll('[data-line-id]').forEach((el) => { if (gone.has(el.dataset.lineId)) el.remove(); });
}
function _chatMarkHeld(el, why) {
    if (!el) return;
    el.querySelector(':scope > .chat-held-bar')?.remove();
    el.classList.toggle('chat-msg-held', !!why);
    if (!why) return;
    const bar = document.createElement('div');
    bar.className = 'chat-held-bar';
    const say = document.createElement('span');
    say.textContent = `Hidden from viewers: ${_HELD_WHY[why] || _HELD_WHY.word}`;
    bar.appendChild(say);
    for (const [what, label, title] of [['show', 'Show', 'Show it to everyone'], ['delete', 'Delete', 'Delete it, for its writer too']]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.title = title;
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            bar.querySelectorAll('button').forEach((b) => { b.disabled = true; });
            try {
                await api(`/chat/held/${encodeURIComponent(el.dataset.msgId)}`, { method: 'POST', body: { do: what } });
                if (what === 'delete') el.remove(); else _chatMarkHeld(el, null);
            } catch (err) {
                bar.querySelectorAll('button').forEach((b) => { b.disabled = false; });
                toast((err && err.message) || 'That did not work. Try again.', 'error');
            }
        });
        bar.appendChild(btn);
    }
    el.appendChild(bar);
}

/*
 * A line from Twitch, Kick, YouTube and the others: what was paid (metadata.paid, gift, member_months) and the OpenVibe
 * person behind a linked account (`line_person` on a history row, Chat's `line-person` frame), drawn by openvibe-shared's
 * ov-relay-lines, the same as OpenVibe.Chat draws them. Only a relayed line is read: nothing typed here is ever shown as
 * paid. Without the shared file (an older openvibe-shared) every line looks as before.
 */
const _RELAY_NAME = '.chat-user, .chat-name';
const _RELAY_ROWS = { rows: '.chat-msg', id: 'data-msg-id', name: _RELAY_NAME, mark: '.chat-relay-badge', picture: 'img.chat-avatar' };
const _relayPeopleBy = new WeakMap();   // chat list → its OVRelayLines.people
function _relayPeople(box) {
    let p = _relayPeopleBy.get(box);
    if (!p) { p = window.OVRelayLines.people({ ..._RELAY_ROWS, root: box }); _relayPeopleBy.set(box, p); }
    return p;
}
// A linked name keeps what the platform's name carried: its classes, colour and the relay identity the menu acts on.
function _relayNameKeep(row) {
    const was = row._ovName, link = row.querySelector(':scope a.ovln-person:not([data-ov-wired])');
    if (!was || !link) return null;
    was.classList.forEach((c) => link.classList.add(c));
    for (const a of ['style', 'data-username', 'data-core-username', 'data-user-id', 'data-anon']) if (was.hasAttribute(a)) link.setAttribute(a, was.getAttribute(a));
    link.setAttribute('data-ov-wired', '1');
    return link;
}
function _relayPersonWire(scope) {
    const rows = scope.matches && scope.matches('.chat-msg') ? [scope] : scope.querySelectorAll('.chat-msg');
    rows.forEach(_relayNameKeep);
}
// What was paid, in the amount its writer meant. OpenRestream (server/chat/paid.js minorDigits) writes amount_minor in
// Intl's minor-unit digits ('en'), as the contract tells the sender, and OpenVibe.Chat (public/web/paid-lines.js) reads it
// so; ov-relay-lines (v4.604.0) reads ISO 4217's, which differ for a few currencies (IDR, HUF, COP, PKR, IQD …): a Super
// Chat of 50,000 IDR, written 50000, would show as IDR 500.00. Until the contract settles one scale for every side, the
// chip says the writer's reading, the same as Chat's; bits and the rest stay ov-relay-lines' own.
function _relayMoney(metadata) {
    let meta = metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { return ''; } }
    const shaped = window.OVRelayLines.shape(meta), p = shaped && shaped.paid;
    if (!p || p.kind === 'bits') return '';
    try {
        const money = new Intl.NumberFormat('en', { style: 'currency', currency: p.currency });
        const digits = money.resolvedOptions().maximumFractionDigits;
        let s = String(p.amount_minor);
        if (digits > 0) { s = s.padStart(digits + 1, '0'); s = `${s.slice(0, -digits)}.${s.slice(-digits)}`; }
        return money.format(s);   // a decimal string: a large amount stays exact
    } catch { return ''; }
}
function _relayDecorate(row, text, metadata, colour) {
    const p = window.OVRelayLines.decorate(row, text, metadata, colour);
    const chip = p && p.chip && text.querySelector(':scope > .ovln-chip');
    const shown = chip ? _relayMoney(metadata) : '';
    if (shown) { chip.textContent = shown; p.chip = shown; }
    return p;
}
function _chatRelayLine(el, msg) {
    const R = window.OVRelayLines;
    if (!R || el.dataset.isRelay !== '1') return;
    el._ovPaid = [msg.metadata, relayColorFor(msg) || ''];
    _relayDecorate(el, el.querySelector('.chat-text'), el._ovPaid[0], el._ovPaid[1]);
    el._ovName = el.querySelector(_RELAY_NAME);
    const lp = msg.line_person;
    if (lp && typeof lp === 'object' && R.person(el, lp.person, lp.as, _RELAY_ROWS)) _relayPersonWire(el);
}
// The chat over a fullscreen picture (buildFullscreenChatEntry): its lines are drawn again from their kept entries, so what
// was paid and the person live on the entry, and a line on the screen is drawn from it. Its name opens their profile in
// a new tab: the picture keeps playing.
const _FS_RELAY_ROWS = { name: '.fullscreen-chat-user', mark: '.chat-relay-badge' };
function _fsRelayPerson(el, r) {
    const lp = r.line;
    if (!window.OVRelayLines.person(el, lp && lp.person, lp && lp.as, _FS_RELAY_ROWS)) return;
    const link = _relayNameKeep(el);
    if (link) { link.target = '_blank'; link.rel = 'noopener'; }
}
function _fsRelayLine(el, entry) {
    const r = entry && entry.relay;
    if (!window.OVRelayLines || !r) return;
    if (isRelayPlatform(r.platform)) el.dataset.sourcePlatform = r.platform;
    _relayDecorate(el, el.querySelector('.fullscreen-chat-text'), r.metadata, r.colour);
    el._ovName = el.querySelector(_FS_RELAY_ROWS.name);
    if (r.line) _fsRelayPerson(el, r);
}
// A `line-person` frame reaches the kept entries (its ids; with `every`, each entry of that account) and the lines shown.
function _fsLinePerson(frame) {
    const ids = new Set(frame.ids.slice(0, 500).map(String));
    const account = /^[0-9a-f]{16,64}$/.test(String(frame.account || '')) ? String(frame.account) : null;
    const line = { person: frame.person, as: frame.as }, changed = new Set();
    for (const e of _fullscreenChatRecent) {
        if (!e.relay || e.id == null) continue;
        const own = ids.has(String(e.id));
        if (own && account) e.relay.account = account;
        if (own || (frame.every && account && e.relay.account === account)) { e.relay.line = line; changed.add(e); }
    }
    if (!changed.size) return;
    getFullscreenChatEls().messages?.querySelectorAll(':scope > .fullscreen-chat-msg').forEach((el) => {
        if (changed.has(el._ovEntry)) _fsRelayPerson(el, el._ovEntry.relay);
    });
}
function _applyLinePerson(frame) {
    if (!window.OVRelayLines || !frame || !Array.isArray(frame.ids)) return;
    _fsLinePerson(frame);
    const sel = frame.ids.slice(0, 500).map(String).filter((id) => /^[A-Za-z0-9_-]{1,80}$/.test(id)).map((id) => `.chat-msg[data-msg-id="${id}"]`);
    if (/^[0-9a-f]{16,64}$/.test(String(frame.account || ''))) sel.push(`.chat-msg[data-linked-account="${frame.account}"]`);
    const boxes = new Set();
    if (sel.length) document.querySelectorAll(sel.join(',')).forEach((row) => { if (row.parentElement) boxes.add(row.parentElement); });
    boxes.forEach((box) => { _relayPeople(box).frame(frame); _relayPersonWire(box); });
}
// The line's menu for a linked name: who they are on OpenVibe, where they write as whom, and their profile.
function _relayPersonMenu(menu, target) {
    const link = target && target.closest && target.closest('a.ovln-person');
    if (!link) return;
    const name = menu.querySelector('.ctx-name'), meta = menu.querySelector('.ctx-info .ctx-meta');
    const shown = link.querySelector('.ovln-name');
    if (name && shown) name.textContent = shown.textContent;
    if (meta && link.dataset.writesAs) meta.textContent = link.dataset.writesAs;
    const acts = menu.querySelector('.ctx-actions');
    if (!acts) return;
    const a = document.createElement('a');
    a.className = 'ctx-btn'; a.href = link.href; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = 'Their profile';
    acts.prepend(a);
}
// A plain press on a linked name opens the line's menu, as the platform's name did; a middle or modified press follows
// the link to the person's profile.
if (typeof document !== 'undefined' && document.addEventListener && !window._chatLinkedNameWired) {
    window._chatLinkedNameWired = true;
    const linked = (e) => (e.target.closest ? e.target.closest('.chat-msg a.ovln-person[data-username]') : null);
    const open = (e, link) => showChatContextMenu({ currentTarget: link, target: e.target, clientX: e.clientX, clientY: e.clientY, preventDefault() {}, stopPropagation() {} });
    document.addEventListener('click', (e) => {
        const link = linked(e);
        if (!link || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        open(e, link);
    });
    document.addEventListener('contextmenu', (e) => {
        const link = linked(e);
        if (link) { e.preventDefault(); open(e, link); }
    });
}

/**
 * Build one chat row. Shared by every surface — the stream/channel chat, the global /chat page,
 * the popout, the broadcast desk and the floating widget (opts.widget: compact, no avatar,
 * timestamp or hover actions, with opts.prefixHtml as its source badge) — so they all get the
 * same badges, cosmetics, reply headers, translations and the tap-for-menu username.
 */
// The room a line was said in: a line from another slot or stream (source_stream_id) is not this room's. A guest's
// label names a guest in one room only, so moderation on a line goes to the line's room (chatLineRoomFor).
function chatLineRoom(msg) {
    const id = msg && (msg.source_stream_id || msg.stream_id || msg.streamId);
    return id ? String(id) : '';
}
// The room the menu's actions on a guest go to: the clicked line's (a forwarded line carries its own, '' when it was
// said in no stream room), else the room on screen.
function chatLineRoomFor(msgEl) {
    if (msgEl && msgEl.dataset && msgEl.dataset.room !== undefined) return msgEl.dataset.room;
    return chatStreamId ? String(chatStreamId) : '';
}

function buildChatMessageEl(msg, opts = {}) {
    const el = document.createElement('div');
    el.className = 'chat-msg';
    if (chatLineRoom(msg)) el.dataset.room = chatLineRoom(msg);

    // Attach message ID for reply targeting
    if (msg.id) el.dataset.msgId = msg.id;
    // Attach timestamp for time-range purge
    if (msg.timestamp) el.dataset.timestamp = msg.timestamp;
    // Attach source platform for relay user identification
    // Live relay messages carry role 'external'; history-loaded ones don't (null role),
    // and messages forwarded to the GLOBAL feed can arrive without source_platform at all —
    // so also detect relay from the "[Twitch]/[Kick]/…" username prefix. Keep dataset.isRelay
    // and dataset.sourcePlatform in sync with the badge/avatar (which already use this
    // fallback) so the right-click menu shows the relay menu, not the generic profile one.
    const _relayPlatformDetected = (isRelayPlatform(msg.source_platform) ? msg.source_platform : '') ||
        (isRelayPlatform(parseRelayUsername(msg.username || '').platform) ? parseRelayUsername(msg.username || '').platform : '');
    if (msg.source_platform) el.dataset.sourcePlatform = msg.source_platform;
    else if (_relayPlatformDetected) el.dataset.sourcePlatform = _relayPlatformDetected;
    if (msg.role === 'external' || _relayPlatformDetected) el.dataset.isRelay = '1';
    if (msg.message_type === 'news') el.classList.add('news');
    if (msg.message_type === 'soundboard') el.classList.add('soundboard');

    const isGlobal = !!opts.isGlobal;
    const widget = !!opts.widget;
    const isVoiceMsg = !!msg.voiceChannelId;

    // Timestamps — normalize to UTC then display in browser local time
    const showTs = !widget && (isGlobal || chatSettings.showTimestamps);
    let tsSource;
    if (msg.timestamp) {
        tsSource = _parseMsgTime(msg.timestamp);
    } else {
        tsSource = new Date();
    }
    const tsOpts = chatSettings.timestampFormat === '24h'
        ? { hour: 'numeric', minute: '2-digit', hour12: false }
        : { hour: 'numeric', minute: '2-digit' };
    const timestamp = showTs
        ? `<span class="chat-time-inline">${ovDateText(tsSource, [], tsOpts)}</span> `
        : '';

    // Stream source badge for global chat: show the STREAM TITLE (username fallback).
    // This renderer is Live's classic chat (`/chat?classic=1`); the default `/chat` mounts OpenVibe.Chat's own app.
    // Live → click opens the live stream; offline → opens the streamer's channel.
    let streamBadge = widget ? (opts.prefixHtml || '') : '';
    if (isGlobal && !widget) {
        const srcUser = msg.stream_channel || msg.stream_username || '';
        if (srcUser) {
            const label = esc(msg.source_stream_title || srcUser);
            const chEsc = esc(srcUser);
            const ref = esc(msg.source_slug || msg.source_managed_id || '');
            if (msg.source_is_live) {
                const liveHref = typeof channelPath === 'function' ? channelPath(srcUser, ref || null) : `/@${encodeURIComponent(srcUser)}${ref ? '/' + encodeURIComponent(ref) : ''}`;
                streamBadge = `<a class="chat-stream-badge chat-stream-badge-live" href="${esc(liveHref)}" title="Live: ${label} — click to watch" data-channel="${chEsc}" data-ref="${ref}" onclick="return hopToStreamSlot(this,event)"><span class="csb-t">${label}</span></a> `;
            } else {
                streamBadge = `<span class="chat-stream-badge" title="From ${chEsc} (offline) — open channel" data-channel="${chEsc}" onclick="navigate(channelPath(this.dataset.channel))"><span class="csb-t">${label}</span></span> `;
            }
        }
    }

    // Cross-slot origin badge: tag messages that came from a DIFFERENT live slot of
    // this same streamer. Keyed on the SLOT (managed_stream_id), not the session id,
    // so older sessions of the slot you're watching don't get tagged. Applies to both
    // live cross-slot messages and streamer-wide history — consistently.
    const _curManagedId = ((typeof currentStreamData !== 'undefined' && currentStreamData && currentStreamData.managed_stream_id != null)
        ? currentStreamData.managed_stream_id : chatCurrentManagedId);
    const _srcManagedId = (msg.source_managed_id != null) ? Number(msg.source_managed_id) : null;
    const isOtherSlot = !isGlobal && !widget && _srcManagedId != null && _curManagedId != null
        && _srcManagedId !== Number(_curManagedId) && (msg.source_stream_title || msg.source_slug);
    if (isOtherSlot) {
        el.classList.add('chat-msg-otherslot');
        el.dataset.originSlot = String(_srcManagedId);
        _chatOriginNote(el);
        const srcTitle = esc(msg.source_stream_title || msg.source_slug || 'other stream');
        const ch = esc(msg.source_channel || chatChannel || '');
        const ref = esc(String(msg.source_slug || msg.source_managed_id || ''));
        if (msg.source_is_live && ch && ref) {
            streamBadge += `<span class="chat-stream-badge chat-origin-badge" title="From this streamer's other live stream — click to watch" data-channel="${ch}" data-ref="${ref}" onclick="hopToStreamSlot(this)"><span class="csb-t">${srcTitle}</span></span> `;
        } else {
            streamBadge += `<span class="chat-stream-badge chat-origin-badge chat-origin-offline" title="From this streamer's stream: ${srcTitle}"><span class="csb-t">${srcTitle}</span></span> `;
        }
    }

    // Voice call badge (shown in global mode for voice-tagged messages)
    let voiceBadge = '';
    if (isGlobal && isVoiceMsg && chatMode === 'global') {
        voiceBadge = `<span class="chat-voice-badge" title="Voice Channel"><i class="fa-solid fa-headset"></i> VC</span> `;
    }

    // Game chat badge
    let gameBadge = '';
    if (isGlobal && msg.is_game_chat) {
        gameBadge = `<span class="chat-game-badge" title="Game Chat"><i class="fa-solid fa-gamepad"></i></span> `;
    }

    const badge = chatSettings.showBadges ? getBadgeHTML(msg.role) : '';
    let nameColor = relayColorFor(msg) || msg.color || msg.profile_color || getRoleColor(msg.role);
    // Readable colors — ensure minimum contrast against dark backgrounds
    if (chatSettings.readableColors || _chatLightTheme()) nameColor = ensureReadableColor(nameColor);

    const displayName = esc(chatPersonLabel(msg));
    const coreUsername = esc(msg.core_username || '');
    const nameAttrs = chatNameAttrs(msg);
    const nameMarked = !!nameAttrs;
    // Avatar initial: strip any "[Twitch]/[Kick]" relay prefix so external
    // users show their real first letter instead of "[".
    const _rawName = chatPersonLabel(msg).replace(/^\[[^\]]+\]\s*/, '');
    const avatarInitial = esc((_rawName.charAt(0) || '?').toUpperCase());
    // Relay platform badge (icon) replaces the "[Twitch]/[Kick]" text prefix. The
    // visible name is the clean name; data-username keeps the prefix so relay
    // moderation still identifies the platform + external user.
    const _relayPlatform = (msg.source_platform || parseRelayUsername(msg.username || '').platform || '').toLowerCase();
    const _relayBadge = relayBadgeHTML(_relayPlatform);
    const _aiBadge = window.ovChatAiMark.html(msg);
    const _visibleName = _relayBadge ? esc(_rawName) : displayName;
    const rawText = msg.message || msg.text || '';
    // Messages prefixed with "." skipped TTS — mark them muted and hide the "." marker.
    const ttsOff = (!msg.message_type || msg.message_type === 'chat') && rawText.trimStart().startsWith('.');
    if (ttsOff) el.classList.add('chat-msg-tts-off');
    const displayRaw = ttsOff ? rawText.replace(/^\s*\.\s?/, '') : rawText;
    let text = (typeof parseEmotes === 'function') ? parseEmotes(displayRaw) : esc(displayRaw);
    // Append clickable source link for news headlines
    if (msg.message_type === 'news' && msg.url) {
        text += ` <a href="${esc(msg.url)}" target="_blank" rel="noopener" class="news-link"><i class="fa-solid fa-arrow-up-right-from-square"></i></a>`;
    }
    // Clip-published announcement — render a clickable clip card (thumbnail + title).
    if (msg.message_type === 'clip') {
        let clip = msg.clip;
        if (!clip && msg.metadata) { try { clip = typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata; } catch { clip = null; } }
        if (clip && clip.clip_id) {
            const dur = (clip.duration && typeof formatDuration === 'function') ? formatDuration(clip.duration) : '';
            const isAuto = !!clip.auto;
            const thumb = clip.thumbnail_url
                ? `<div class="clip-chat-thumb"><img src="${esc(clip.thumbnail_url)}" alt="" loading="lazy">${dur ? `<span class="clip-chat-dur">${esc(dur)}</span>` : ''}<span class="clip-chat-play"><i class="fa-solid fa-play"></i></span></div>`
                : `<div class="clip-chat-thumb clip-chat-thumb-ph"><i class="fa-solid fa-scissors"></i></div>`;
            const label = isAuto
                ? `<div class="clip-chat-label"><i class="fa-solid fa-sparkles"></i> AI clip</div>`
                : `<div class="clip-chat-label"><i class="fa-solid fa-scissors"></i> New clip</div>`;
            const creator = esc(clip.creator || msg.username || 'someone');
            const avatar = clip.creator_avatar
                ? `<img class="clip-chat-avatar" src="${esc(ovImgW(clip.creator_avatar, 64))}" data-full="${esc(clip.creator_avatar)}" alt="" loading="lazy" onerror="${OV_IMG_RETRY}">`
                : `<span class="clip-chat-avatar clip-chat-avatar-ltr" style="background:${esc(clip.creator_color || 'var(--accent)')}">${creator.charAt(0).toUpperCase()}</span>`;
            const metaLine = isAuto
                ? `<div class="clip-chat-meta"><i class="fa-solid fa-robot"></i> Auto-generated highlight</div>`
                : `<div class="clip-chat-meta">${avatar}<span>Clipped by ${creator}</span></div>`;
            text = `<a class="clip-chat-card${isAuto ? ' clip-chat-card-ai' : ''}" href="${videoHref('clip', clip.clip_id)}" onclick="return handleLinkClick(event, '${videoHref('clip', clip.clip_id)}')" title="Watch clip">
                ${thumb}
                <div class="clip-chat-info">
                    ${label}
                    <div class="clip-chat-title">${esc(clip.title || 'Untitled Clip')}</div>
                    ${metaLine}
                    <span class="clip-chat-cta">Watch clip <i class="fa-solid fa-arrow-right"></i></span>
                </div>
            </a>`;
        }
    }
    if (msg.message_type === 'soundboard' && msg.soundboard) {
        const title = esc(msg.soundboard.title || `Sound ${msg.soundboard.soundId || ''}`);
        const sourceUrl = esc(msg.soundboard.sourceUrl || '#');
        const soundId = esc(String(msg.soundboard.soundId || ''));
        const pitch = Number(msg.soundboard.pitch || 1);
        const speed = Number(msg.soundboard.speed || 1);
        const mods = [];
        if (Math.abs(pitch - 1) > 0.001) mods.push(`Pitch ${pitch.toFixed(2)}x`);
        if (Math.abs(speed - 1) > 0.001) mods.push(`Speed ${speed.toFixed(2)}x`);
        text = `
            <div class="soundboard-card">
                <div class="soundboard-card-label"><i class="fa-solid fa-volume-high"></i> 101soundboards</div>
                <a class="soundboard-card-title" href="${sourceUrl}" target="_blank" rel="noopener">${title}</a>
                <div class="soundboard-card-meta">ID ${soundId}${mods.length ? ` · ${esc(mods.join(' · '))}` : ''}</div>
            </div>
        `;
    }
    if (msg.message_type === 'tts') text = `<span class="chat-tts-tag" title="Read aloud (/tts)"><i class="fa-solid fa-volume-high"></i> TTS</span> ${text}`;
    if (msg.message_type === 'channel-sound') {
        const cmd = esc((msg.sound && msg.sound.command) || '');
        const sSpeed = Number((msg.sound && msg.sound.speed) || 1);
        const sPitchShift = Number((msg.sound && msg.sound.pitchShift) || 0);
        const argStr = esc((msg.sound && msg.sound.args) || '');
        let modBadges = '';
        if (Math.abs(sSpeed - 1) > 0.001) {
            modBadges += `<span class="channel-sound-mod" style="display:inline-flex;align-items:center;gap:3px;padding:1px 7px;border-radius:10px;background:rgba(0,0,0,0.25);font-size:0.82em"><i class="fa-solid fa-gauge-high"></i> ${sSpeed.toFixed(2)}x</span>`;
        }
        if (Math.abs(sPitchShift) > 0.5) {
            const sign = sPitchShift > 0 ? '+' : '';
            modBadges += `<span class="channel-sound-mod" style="display:inline-flex;align-items:center;gap:3px;padding:1px 7px;border-radius:10px;background:rgba(0,0,0,0.25);font-size:0.82em"><i class="fa-solid fa-music"></i> ${sign}${Math.round(sPitchShift)}</span>`;
        }
        // If the command has an emote attached, show the emote + "!" (emote+sound combo)
        // instead of the "played !cmd" pill.
        const emoteCode = (msg.sound && msg.sound.emoteCode) || '';
        const emote = emoteCode && typeof emoteMap !== 'undefined' && emoteMap.get ? emoteMap.get(emoteCode) : null;
        if (emote) {
            const cls = emote.animated ? 'chat-emote chat-emote-animated' : 'chat-emote';
            const sz = Number(emote.size);
            const sizeStyle = (sz && sz !== 100) ? ` style="height:calc(1.6em * var(--chat-emote-scale,1) * ${Math.max(0.25, Math.min(4, sz / 100))})"` : '';
            text = `<span class="channel-sound-emote" style="display:inline-flex;align-items:center;gap:2px" title="!${cmd}"><span style="font-weight:700;color:var(--accent,#e0a44a)">!</span><img class="${cls}"${sizeStyle} src="${esc(emote.url)}" alt="!${cmd}" draggable="false">${modBadges}</span>`;
        } else {
            const label = argStr ? `played !${cmd} ${argStr}` : `played !${cmd}`;
            text = `<span class="channel-sound-pill" style="display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:12px;background:color-mix(in srgb,var(--accent,#e0a44a) 18%,transparent);color:var(--accent,#e0a44a);font-weight:600;font-size:0.92em"><i class="fa-solid fa-volume-high"></i> ${label}${modBadges}</span>`;
        }
    }
    // A guest gets the guest menu: also a Guest-XXXXX line with no anon_id (Chat's guest labels, plan 139).
    const isAnon = displayName.startsWith('anon') || OpenVibeChat.isGuestLine(msg);

    // Mention highlighting
    const currentUsername = getCurrentUsername();
    const isMention = currentUsername && rawText.toLowerCase().includes(`@${currentUsername.toLowerCase()}`);
    if (isMention && chatSettings.mentionHighlight) {
        el.classList.add('chat-msg-mention');
        // Only alert (tab flash / sound) for LIVE mentions — not when replaying
        // chat history, where old, already-seen mentions would otherwise falsely
        // flash the tab title as if someone just mentioned you.
        if (!_loadingHistory && !widget) {
            if (chatSettings.flashOnMention) flashTabTitle(displayName);
            if (chatSettings.soundOnMention) playMentionSound();
        }
    }

    // Avatar (respects showAvatars setting via CSS class on root, but still render for toggle)
    const avatarHtml = widget ? '' : msg.avatar_url
        ? `<img class="chat-avatar" src="${esc(ovImgW(msg.avatar_url, 64))}" data-full="${esc(msg.avatar_url)}" alt="" onerror="${OV_IMG_RETRY}this.style.display='none';this.nextElementSibling.style.display=''">`
        + `<span class="chat-avatar-letter" style="display:none;background:${esc(nameColor)}">${avatarInitial}</span>`
        : `<span class="chat-avatar-letter" style="background:${esc(nameColor)}">${avatarInitial}</span>`;

    const userId = esc(String(msg.user_id || ''));

    // ── Cosmetic rendering ───────────────────────────────
    // Hat emoji before name
    let hatHtml = '';
    // A community badge (the Workshop): its reviewed image on OpenVibe.Media, before the hat and the name. Media's 96 px
    // raster (12-12): the SVG originals were invalid XML (a doubled xmlns, SDK 0.206 fixes new ones) and showed broken.
    if (!nameMarked && msg.badgeFX && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(msg.badgeFX.mediaId || ''))) {
        hatHtml += `<img class="chat-ws-badge" src="https://openvibe.media/o/${msg.badgeFX.mediaId}?w=96" alt="" width="16" height="16" loading="lazy" aria-hidden="true">`;
    }
    if (!nameMarked && msg.hatFX && msg.hatFX.hatChar) {
        const animClass = msg.hatFX.animated ? ` hat-${esc(msg.hatFX.animated)}` : '';
        hatHtml += `<span class="chat-hat${animClass}">${esc(msg.hatFX.hatChar)}</span>`;
    }

    // Name effect CSS class on username
    const nameFXClass = !nameMarked && msg.nameFX?.cssClass ? ` ${esc(msg.nameFX.cssClass)}` : '';

    // Particle wrapper
    const hasParticles = !nameMarked && msg.particleFX?.chars;
    const particleWrapOpen = hasParticles ? `<span class="chat-particle-wrap ${esc(msg.particleFX.cssClass || '')}">` : '';
    const particleWrapClose = hasParticles ? `</span>` : '';

    // Reply header (if this message is a reply)
    let replyHtml = '';
    if (msg.reply_to && !msg.reply_to.ref) {
        const replyUser = esc(msg.reply_to.display_name || msg.reply_to.displayName || msg.reply_to.username || 'unknown');
        const replySnippet = esc(_spoilFree(msg.reply_to.message || ''));
        const replyMsgId = msg.reply_to.id ? `data-reply-target="${esc(String(msg.reply_to.id))}"` : '';
        replyHtml = `<div class="chat-reply-header" ${replyMsgId} onclick="scrollToReplyTarget(this)"><i class="fa-solid fa-reply fa-flip-horizontal"></i> <span class="chat-reply-user">@${replyUser}</span> <span class="chat-reply-snippet">${replySnippet}</span></div>`;
    }

    // tts-off messages drop the ":" so it reads "name 🔇 message" after the mute marker.
    const separator = (ttsOff || msg.message_type === 'soundboard' || msg.message_type === 'channel-sound') ? ' ' : ': ';
    // Who said a plain line, for the lines of one person standing together (_chatRowsPass); a reply starts a run, so it names them.
    if (!widget && (!msg.message_type || msg.message_type === 'chat')) el.dataset.author = `${_relayPlatform}|${msg.user_id || ''}|${chatRawUsername(msg)}`;
    if (msg.reply_to) el.dataset.replyHead = '1';
    el.innerHTML = `${replyHtml}${timestamp}${streamBadge}${voiceBadge}${gameBadge}${widget ? '' : `<span class="chat-avatar-wrap">${avatarHtml}</span>`}${badge}${_relayBadge}${_aiBadge}${hatHtml}${particleWrapOpen}<span class="chat-user${nameFXClass}" style="color:${esc(nameColor)}" data-username="${esc(chatRawUsername(msg))}" data-core-username="${coreUsername}" data-user-id="${userId}" data-anon="${isAnon ? '1' : ''}"${nameAttrs} oncontextmenu="showChatContextMenu(event)" onclick="showChatContextMenu(event)">${_visibleName}</span>${particleWrapClose}<span class="chat-sep">${separator}</span><span class="chat-text">${text}</span>`;
    const eventQuote = _chatNewQuote(msg.reply_to);
    if (eventQuote) el.prepend(eventQuote);
    _chatLinkTerms(el);
    if (msg.edited_at) _chatEditedMark(el, msg.edited_at);

    // Auto-translation under the message (live 'chat_translation' event, or persisted
    // metadata.translation on history). See server/i18n/translate.js for the direction rules.
    const _tr = _msgTranslation(msg);
    if (_tr) el.appendChild(_translationEl(_tr));
    if (chatSettings.showBadges) _placeVipBadge(el, _msgVipBadge(msg));

    // Reply / translate actions. No per-message listeners: one delegated handler (bottom of this
    // file) reads what it needs from these expandos, so 500 rows cost 0 listeners, not 1,000.
    if (msg.id) {
        // 12-20 review: the name, platform and role ride along, so Reply (quick or from the menu) names the person as the row does
        el._ovMsg = { id: msg.id, username: msg.username || msg.displayName || 'anon', display_name: msg.display_name || msg.displayName || null,
            source_platform: msg.source_platform || null, role: msg.role || null, user_id: msg.user_id, message: chatReplySnippet(rawText) };
        el._ovRaw = rawText;
        const acts = _chatActions(el);
        acts.appendChild(_chatActionBtn('chat-reply-btn', 'fa-reply', 'Reply'));
        _chatRowReply(el, _chatMessageReply(msg, rawText));
        if (!widget && (!msg.message_type || msg.message_type === 'chat') && typeof currentUser !== 'undefined' && currentUser && Number(msg.user_id) === Number(currentUser.id)) {
            acts.appendChild(_chatActionBtn('chat-edit-btn', 'fa-pen', 'Edit your message'));
            acts.appendChild(_chatActionBtn('chat-delete-btn', 'fa-trash-can', 'Delete your message'));
        }
        // "Translate to my language", only on lines confidently in another language than the viewer's (decided
        // locally, public/js/lang-detect.js) and not already translated into it by the channel's auto-translation.
        const _me = _viewerLang();
        const _foreign = window.OVLang ? OVLang.foreignFor(displayRaw || '', _me) : null;
        if (_foreign && !(_tr && _tr.to === _me)) {
            el.dataset.lang = _foreign;
            const trBtn = _chatActionBtn('chat-translate-btn', 'fa-language', `Translate from ${_LANG_LABEL[_foreign] || _foreign} to ${_LANG_LABEL[_me] || 'my language'}`);
            acts.prepend(trBtn);
            _autoTr.add(el, displayRaw);
        }
        el.classList.add('chat-msg-hoverable');
    }

    // Cosmetics: particles only burst for messages arriving now (a 500-row history used to start
    // ~2,000 animations at once); name/hat effects run only while the row is on screen.
    if (hasParticles && !_loadingHistory && !document.hidden) {
        const wrap = el.querySelector('.chat-particle-wrap');
        if (wrap) spawnChatParticles(wrap, msg.particleFX.chars);
    }
    if (!nameMarked && (nameFXClass || (msg.hatFX && msg.hatFX.animated))) _chatFxObserve(el);

    // Freeze animated emotes if setting is off
    if (!chatSettings.animatedEmotes) {
        el.querySelectorAll('.chat-emote-animated').forEach(img => {
            freezeGifEmote(img);
        });
    }

    // A history row carries its link cards; a new line gets them a moment later (chat_embeds).
    if (Array.isArray(msg.embeds) && msg.embeds.length) _chatDrawEmbeds(el, msg.embeds);
    _applyKnownDecor(el);

    _chatRelayLine(el, msg);
    if (msg.held && msg.held.why) _chatMarkHeld(el, msg.held.why);
    return el;
}

/**
 * A stream's name badge once per run (12-27, the owner: "make it only show badge for first message in that chat"): a
 * message from the same other stream as the message before it keeps the badge out. System rows between them do not
 * break a run; a message from this stream or a third one does. Once a frame, however many rows came in.
 * A row hands itself in when it is built and is looked up where it landed: older messages are built off screen in
 * pieces and moved into the chat afterwards.
 */
const _chatOriginLanded = new Set();
let _chatOriginFrame = 0;
function _chatOriginNote(row) {
    _chatOriginLanded.add(row);
    if (!_chatOriginFrame) _chatOriginFrame = requestAnimationFrame(_chatOriginPass);
}
function _chatOriginPass() {
    _chatOriginFrame = 0;
    const chats = new Set();
    for (const row of _chatOriginLanded) if (row.isConnected && row.parentElement) chats.add(row.parentElement);
    _chatOriginLanded.clear();
    chats.forEach(_chatOriginRuns);
}
function _chatOriginRuns(container) {
    let before = '';
    for (const row of container.children) {
        if (!row.classList.contains('chat-msg') || row.classList.contains('system')) continue;
        const from = row.dataset.originSlot || '';
        if (from) row.classList.toggle('is-origin-repeat', from === before);
        before = from;
    }
}
function addChatMessage(msg) {
    const chatEl = getChatEl();
    const container = chatEl.messages;
    const scope = _chatActiveScope();
    _chatNoteSocketRow(msg);
    if (_chatMessageGone(msg)) { _chatObserveRemoved([msg], scope); return; }
    if (!_chatKeep(msg, scope, !_loadingHistory)) return;
    msg = _deployRowForSurface(msg);   // a release notice shows its visitor news only
    if (!msg) return;
    if (_chatHydrating && !_loadingHistory) _chatQueuePending(_chatLiveDuringHydrate, msg);
    if (_chatRowAlreadyRendered(container, _chatId(msg.id))) return;
    if (typeof acTrackUser === 'function') acTrackUser(msg);

    // Voice Call mode filter: skip messages not tagged with our voice channel
    const isVoiceMsg = !!msg.voiceChannelId;
    if (chatMode === 'voice' && !isVoiceMsg) {
        // Still mirror to floating widget even if filtered from main view
        _fcwAddMessage(msg);
        return;
    }
    if (chatMode === 'voice' && isVoiceMsg) {
        // Only show messages from the same channel
        if (typeof callState !== 'undefined' && callState.joined && msg.voiceChannelId !== callState.channelId) {
            _fcwAddMessage(msg);
            return;
        }
    }

    if (!container) {
        _fcwAddMessage(msg);
        return;
    }
    // A go-live or Rundown notice is an event card, like the deploy card (2026-11-07, the owner: "make it more
    // properly styled like the rest of chat").
    const deploy = msg.message_type === 'system' ? _deployFromRow(msg) : null;
    if (deploy) { renderDeployCard(deploy); _fcwAddMessage(msg); return; }
    const ev = _chatEventOf(msg);
    if (ev) { renderChatEventCard(ev, { isGlobal: chatEl.isGlobal, delivery: { msg, scope } }); return; }
    const el = buildChatMessageEl(msg, { isGlobal: chatEl.isGlobal });
    _chatMarkRow(el, msg, scope);
    if (!_loadingHistory) el.classList.add('chat-msg-new');

    if (chatEl.isGlobal && _friendlyHides(msg)) _friendlyAppend(container, el);
    else container.appendChild(el);
    if (!_loadingHistory) {
        _chatTrim(container, MAIN_CHAT_MAX_MESSAGES);
        _chatCacheNoteLive(msg);
    }
    if (chatSettings.autoScroll) {
        if (_loadingHistory) {
            // During history loading, force-scroll without the nearBottom guard
            // to avoid false "user scrolled up" detection from rapid DOM appends
            scrollChatToBottom();
        } else {
            scrollChat();
            // If user is scrolled up, show the new-messages indicator instead
            if (_chatUserScrolledUp) _onNewChatMessageWhileScrolledUp();
        }
    }

    // Mirror message to floating chat widget (for non-chat pages)
    _fcwAddMessage(msg);
    _chatScreenLine(msg);
}

/**
 * Spawn small particle characters around a name element
 */
function spawnChatParticles(wrap, chars) {
    const charArr = [...chars];
    const count = 3 + Math.floor(Math.random() * 3); // 3-5 particles
    for (let i = 0; i < count; i++) {
        const p = document.createElement('span');
        p.className = 'chat-particle';
        p.textContent = charArr[Math.floor(Math.random() * charArr.length)];
        const dx = (Math.random() - 0.5) * 40;
        const dy = -10 - Math.random() * 25;
        p.style.setProperty('--px-dx', `${dx}px`);
        p.style.setProperty('--px-dy', `${dy}px`);
        p.style.left = `${Math.random() * 80}%`;
        p.style.top = `${Math.random() * 60}%`;
        p.style.animationDelay = `${Math.random() * 0.4}s`;
        wrap.appendChild(p);
        // Clean up after animation
        setTimeout(() => p.remove(), 2200);
    }
}

function addSystemMessage(text, isError = false, source = null) {
    const { messages: container } = getChatEl();
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'chat-msg system';
    if (source) _chatMarkRow(el, source, _chatActiveScope());
    if (isError) el.style.color = 'var(--danger)';
    if (source?.id != null) el.classList.add('chat-event-note');
    el.textContent = text;
    _chatRowReply(el, _chatEventReply('chat', source?.id, text));
    container.appendChild(el);
    _chatHoldNotice({ node: el });
    scrollChat();
    if (_chatUserScrolledUp) _onNewChatMessageWhileScrolledUp();
    if (text) {
        queueFullscreenChatEntry({
            kind: 'system',
            html: `<div class="fullscreen-chat-text">${esc(text)}</div>`,
        });
    }
}

/**
 * Build avatar HTML for a chat message (reusable helper).
 * Returns an <img> with letter fallback, or just a letter span for anon users.
 */
function getChatAvatarHTML(msg) {
    let nameColor = relayColorFor(msg) || msg.color || msg.profile_color || getRoleColor(msg.role);
    if (chatSettings.readableColors || _chatLightTheme()) nameColor = ensureReadableColor(nameColor);
    // Strip any "[Twitch]/[Kick]" relay prefix so the initial is the real letter.
    const raw = chatPersonLabel(msg).replace(/^\[[^\]]+\]\s*/, '');
    const initial = esc((raw.charAt(0) || '?').toUpperCase());
    return msg.avatar_url
        ? `<img class="chat-avatar" src="${esc(ovImgW(msg.avatar_url, 64))}" data-full="${esc(msg.avatar_url)}" alt="" onerror="${OV_IMG_RETRY}this.style.display='none';this.nextElementSibling.style.display=''">`
        + `<span class="chat-avatar-letter" style="display:none;background:${esc(nameColor)}">${initial}</span>`
        : `<span class="chat-avatar-letter" style="background:${esc(nameColor)}">${initial}</span>`;
}

function addGottiMessage(msg) {
    const { messages: container } = getChatEl();
    if (!container) return;

    const el = document.createElement('div');
    el.className = 'chat-msg gotti';

    const badge = chatSettings.showBadges ? getBadgeHTML(msg.role) : '';
    const _aiBadge = window.ovChatAiMark.html(msg);
    const avatarHtml = getChatAvatarHTML(msg);
    const nameAttrs = chatNameAttrs(msg);
    const nameMarked = !!nameAttrs;
    const hatHtml = !nameMarked && msg.hatFX?.emoji ? `<span class="chat-hat" aria-hidden="true">${esc(msg.hatFX.emoji)}</span>` : '';
    let nameColor = relayColorFor(msg) || msg.color || msg.profile_color || getRoleColor(msg.role);
    if (chatSettings.readableColors || _chatLightTheme()) nameColor = ensureReadableColor(nameColor);

    const displayName = esc(chatPersonLabel(msg));
    const coreUsername = esc(msg.core_username || '');
    const userId = esc(String(msg.user_id || ''));
    const isAnon = !msg.user_id;
    const nameFXClass = !nameMarked && msg.nameFX?.cssClass ? ` ${esc(msg.nameFX.cssClass)}` : '';
    const hasParticles = !nameMarked && msg.particleFX?.chars;
    const particleWrapOpen = hasParticles ? `<span class="chat-particle-wrap ${esc(msg.particleFX.cssClass || '')}">` : '';
    const particleWrapClose = hasParticles ? '</span>' : '';
    const gifUrl = esc(msg.gif_url || '');
    const sourceUrl = esc(msg.source_url || gifUrl);
    const caption = esc(msg.message || 'GOTTI!');

    el.innerHTML = `${badge}${hatHtml}${particleWrapOpen}<span class="chat-avatar-wrap">${avatarHtml}</span>${_aiBadge}<span class="chat-user${nameFXClass}" style="color:${esc(nameColor)}" data-username="${esc(chatRawUsername(msg))}" data-core-username="${coreUsername}" data-user-id="${userId}" data-anon="${isAnon ? '1' : ''}"${nameAttrs} oncontextmenu="showChatContextMenu(event)" onclick="showChatContextMenu(event)">${displayName}</span>${particleWrapClose}<div class="gotti-card"><div class="gotti-card-media"><img class="gotti-card-image" src="${gifUrl}" alt="${caption}" loading="lazy"></div><div class="gotti-card-copy"><div class="gotti-card-title">${caption}</div><a class="gotti-card-link" href="${sourceUrl}" target="_blank" rel="noopener">Open source GIF</a></div></div>`;

    if (hasParticles) {
        const wrap = el.querySelector('.chat-particle-wrap');
        if (wrap) spawnChatParticles(wrap, msg.particleFX.chars);
    }

    if (msg.id) {
        _chatRowReply(el, _chatMessageReply(msg, msg.message || 'Gotti'));
        _chatMarkRow(el, msg, _chatActiveScope());
    }
    container.appendChild(el);
    _applyKnownDecor(el);
    if (chatSettings.autoScroll) {
        scrollChat();
        if (_chatUserScrolledUp) _onNewChatMessageWhileScrolledUp();
    }

    _fcwAddMessage({
        ...msg,
        message: `${msg.message || 'GOTTI!'} ${msg.source_url || msg.gif_url || ''}`,
    });

    queueFullscreenChatEntry({
        kind: 'gotti',
        html: `<div class="fullscreen-chat-meta"><span class="fullscreen-chat-user"${nameAttrs} data-user-id="${esc(String(msg.user_id || ''))}" style="color:${esc(nameColor)}">${badge}${_aiBadge}${displayName}</span></div><div class="fullscreen-chat-text">${caption}</div><img class="fullscreen-chat-gotti" src="${gifUrl}" alt="${caption}" loading="lazy">`,
    });
}

/**
 * Add a rich system message that supports HTML (links, formatting).
 * @param {string} html - Pre-escaped HTML content
 * @param {'warning'|'update'|'info'} style - Visual style variant
 */
function addRichSystemMessage(html, style = 'info', source = null) {
    const { messages: container } = getChatEl();
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'chat-msg system';
    if (source) _chatMarkRow(el, source, _chatActiveScope());
    if (style === 'warning') el.style.color = 'var(--warning, #f59e0b)';
    else if (style === 'update') el.style.color = 'var(--accent)';
    // "Connected to chat" and "Chatting as …": chat over a picture (the phone studio, a phone watching a portrait
    // stream) leaves them out.
    else if (style === 'conn') {
        // The popout leaves them out (12-28): its box to write in names who you are (_chatComposerNamesYou), and the
        // connection has its one line.
        if (getChatEl().isPopout) return;
        el.classList.add('chat-conn-note');
    }
    el.innerHTML = html;
    if (style !== 'conn') { if (source?.id != null) el.classList.add('chat-event-note'); _chatRowReply(el, _chatEventReply('chat', source?.id, el.textContent)); }
    container.appendChild(el);
    _chatHoldNotice({ node: el });
    scrollChat();
    if (_chatUserScrolledUp) _onNewChatMessageWhileScrolledUp();
}

/* ── Event cards: someone went live, a Rundown episode is out ──────────────────
 * Live posts these as system rows ("🔴 <name> is live. Share the stream: <url>", metadata.kind 'live_link';
 * "📰 <name>: “<title>” at <url>", metadata.rundown_episode). They were italic blue sentences with a bare URL; now
 * each is a small card like the deploy card: what happened, who, when (with the viewer's timestamp setting, always in
 * global chat as messages are), a Watch/Read button and a copy-link button. Old rows are recognised by their text.
 * The same person going live again within 15 minutes updates the card instead of adding another. Built from DOM
 * nodes; a link is used only when it is an OpenVibe address. */
const _CHAT_EV_LIVE_RE = /^\s*\u{1F534}\s*(.+?) is live\. Share the stream:\s*(https?:\/\/\S+)\s*$/u;
const _CHAT_EV_RUNDOWN_RE = /^\s*\u{1F4F0}\s*(.+?):\s*[“"](.+)[”"]\s+(?:\u2192|at)\s+(https?:\/\/\S+)\s*$/u;
// A saved broadcast (server/media-proxy/vod-notify.js): "📼 name saved a broadcast: “title” (1h 02m) at url".
const _CHAT_EV_VOD_RE = /^\s*\u{1F4FC}\s*(.+?) saved a broadcast:\s*[“"](.+)[”"](?:\s*\(([^)]{1,16})\))?\s+at\s+(https?:\/\/\S+)\s*$/u;
const _CHAT_EV_FOLD_MS = 15 * 60 * 1000;
function _chatEvSafeUrl(u) {
    try {
        let x; try { x = new URL(String(u || '')); } catch { x = new URL(String(u || ''), window.location.origin); }
        if (x.protocol !== 'https:' && x.origin !== window.location.origin) return null;
        const h = x.hostname.toLowerCase();
        if (x.origin === window.location.origin || h === 'openvibe.live' || h.endsWith('.openvibe.live')) {
            // A go-live card opens the channel, never a section a shared address may have named (ask 285).
            if (/^\/@[A-Za-z0-9_]{3,24}(?:\/[^/?#]+)?\/?$/.test(x.pathname)) {
                x.hash = '';
                x.searchParams.delete('section');
            }
            return x.href;
        }
    } catch { /* not a URL */ }
    return null;
}
/** A go-live card's preview: only Live's own stream pictures (/api/thumbnails/<name> on openvibe.live or this site). */
function _chatEvThumb(u) {
    try {
        const x = new URL(String(u || ''), window.location.origin);
        const h = x.hostname.toLowerCase();
        if (!(x.origin === window.location.origin || (x.protocol === 'https:' && (h === 'openvibe.live' || h.endsWith('.openvibe.live'))))) return null;
        return /^\/api\/thumbnails\/[A-Za-z0-9._-]{1,120}$/.test(x.pathname) && !x.search ? x.href : null;
    } catch { return null; }
}
function _chatEventOf(m) {
    if (!m || m.message_type !== 'system') return null;
    let meta = null; try { meta = typeof m.metadata === 'string' ? JSON.parse(m.metadata) : m.metadata; } catch { meta = null; }
    const text = String(m.message || m.text || '');
    const at = m.timestamp || m.created_at || null;
    const live = text.match(_CHAT_EV_LIVE_RE);
    if ((meta && meta.kind === 'live_link') || live) {
        const url = _chatEvSafeUrl((meta && meta.url) || (live && live[2]));
        if (!url) return null;
        // The streamer, never the sender (02:37): both Live producers post as
        // OpenVibe.Live and stamp the streamer's name, username and subject in the
        // metadata. Identity folds by verified subject (then stamped username);
        // an ambiguous legacy row never folds with another.
        const subject = meta && typeof meta.streamer_subject === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(meta.streamer_subject) ? meta.streamer_subject : null;
        const streamerUsername = meta && typeof meta.username === 'string' && meta.username ? meta.username : null;
        const name = (live && live[1]) || (meta && meta.name) || streamerUsername || 'Someone';
        const key = subject ? `live-subj:${subject}` : streamerUsername ? `live-user:${streamerUsername.toLowerCase()}` : `live-row:${m.id}`;
        const thumb = _chatEvThumb(meta && meta.thumb);
        // The stream it announced (12-23): Live names its first frame first-<stream id>.jpg; a channel's own row also
        // carries the stream, a global one does not. Its card asks whether that broadcast is still on.
        const sid = Number((/\/api\/thumbnails\/first-(\d{1,12})\.jpg$/.exec(thumb || '') || [])[1]) || (!m.is_global && Number(m.stream_id)) || 0;
        // Chat can give the current display state for either copy of the announcement, including older rows without a stream id.
        // Keep the reported boolean and stamp for drawing; an identified stream can still supply its own richer state.
        const liveCard = m.live_card && typeof m.live_card.live === 'boolean' ? { live: m.live_card.live } : null;
        if (liveCard) liveCard.checked_at = _chatEvCardTime(m.live_card);
        return { kind: 'live', id: m.id, name, username: streamerUsername, url, subject, at, key, thumb, streamId: Number.isSafeInteger(sid) && sid > 0 ? sid : null, liveCard, channelCopy: !m.is_global };
    }
    const rd = text.match(_CHAT_EV_RUNDOWN_RE);
    if ((meta && meta.rundown_episode) || rd) {
        const url = _chatEvSafeUrl((meta && meta.url) || (rd && rd[3]));
        if (!url) return null;
        const episode = /^\/rundown\/e\/([1-9]\d{0,11})$/.exec(new URL(url).pathname);
        const path = episode && `/api/rundown/e/${episode[1]}/picture`;
        // Never take an image origin from chat. Older notices lack the field but name the same episode.
        const picture = path && (!meta || ((meta.rundown_episode == null || String(meta.rundown_episode) === episode[1]) &&
            (meta.picture_url == null || meta.picture_url === new URL(path, url).href))) ? path : null;
        return { kind: 'rundown', picture, id: m.id, name: rd ? rd[1] : 'A streamer', title: rd ? rd[2] : 'A new episode', url, at, key: `rundown:${url}` };
    }
    const vod = text.match(_CHAT_EV_VOD_RE);
    if ((meta && meta.kind === 'vod_link') || vod) {
        const url = _chatEvSafeUrl((meta && meta.url) || (vod && vod[4]));
        if (!url) return null;
        const title = (meta && typeof meta.title === 'string' && meta.title) || (vod && vod[2]) || 'A broadcast';
        const vodId = Number((meta && meta.vod_id) || (/\/vod\/(\d+)/.exec(url) || [])[1]) || null;
        const thumb = meta && typeof meta.thumbnail_url === 'string' && /^https:\/\/openvibe\.media\/t\/[^?#\s]+$/.test(meta.thumbnail_url) ? meta.thumbnail_url : null;
        return { kind: 'vod', id: m.id, name: vod ? vod[1] : 'A streamer', title, length: vod && vod[3] ? vod[3] : '', seconds: Number(meta && meta.duration) || 0, vodId, thumb, resumed: Math.max(0, Number(meta && meta.resumed) || 0), url, at, key: `vod:${url}` };
    }
    return null;
}
function _chatEvCss() {
    if (document.getElementById('chat-ev-css')) return;
    const st = document.createElement('style'); st.id = 'chat-ev-css';
    // 12-16 (the owner's shot, "the styling/padding of some chat widgets still need improvements"): a Rundown card had no
    // room, its name squeezed to nothing and its title cut to one line. Rundown and broadcast cards are two lines now (who,
    // then the title up to two lines, then the time), 8 px inside, 6 px between every card and the messages; in a line,
    // "on The Rundown" gives way before the name does.
    // One row a card (the owner, 2026-11-10: "they just take up a lot of space in the chat versus chat messages"): the
    // streamer's picture with the live ring round it, who and what in one line with the time after it, and a small
    // Watch or Read. The whole row opens it (the button's own link is stretched over the card), so the button can be
    // small without being hard to hit; the link's own menu copies its address.
    // 12-23 (the owner at 1280 px: names cut to "i…", "T…"): the name comes first, on its own line the card's width,
    // with "is live" (or "stream ended") and the time small under it; the picture gives way under 380 px.
    st.textContent = `.chat-msg.system.chat-ev,.chat-msg.system.chat-ev *{font-style:normal}
.chat-ev{--ev:var(--accent,#3b82f6);--ev-ink:var(--on-accent,#fff);container-type:inline-size;position:relative;flex-shrink:0;display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:0 8px;min-height:36px;margin:6px 0;padding:3px 5px 3px 4px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ev) 26%,transparent);background:linear-gradient(90deg,color-mix(in srgb,var(--ev) 13%,transparent),color-mix(in srgb,var(--ev) 3%,transparent) 75%);color:var(--text-secondary,#a8b3c4);font-size:.84rem;line-height:1.3;transition:border-color .15s ease,background-color .15s ease}
.chat-ev:hover{border-color:color-mix(in srgb,var(--ev) 55%,transparent)}
.chat-ev--live{--ev-ink:#fff;--ev:var(--live,#ef4444)}
.chat-ev--rundown,.chat-ev--vod{border-radius:14px;padding:8px 8px 8px 8px;gap:0 10px}
.chat-ev--rundown .chat-ev-icon,.chat-ev--vod .chat-ev-icon{width:34px;height:34px;border-radius:10px;font-size:.85rem}
.chat-ev--rundown .chat-ev-icon--picture{width:72px;height:38px;overflow:hidden}
.chat-ev-icon--picture img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;border-radius:inherit}
.chat-ev--rundown .chat-ev-body,.chat-ev--vod .chat-ev-body{display:flex;flex-direction:column;gap:2px}
.chat-ev--rundown .chat-ev-line,.chat-ev--vod .chat-ev-line{font-size:.75rem;color:var(--text-secondary,#a8b3c4)}
.chat-ev--rundown .chat-ev-title,.chat-ev--vod .chat-ev-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal;overflow-wrap:anywhere;color:var(--text-primary,#e6edf7);font-weight:650;font-size:.86rem;line-height:1.28}
.chat-ev.chat-msg-new{animation:chatEvIn .32s var(--ov-ease-out,cubic-bezier(.2,.8,.2,1)) both}
@keyframes chatEvIn{from{opacity:0;transform:translateY(calc(6px * var(--ov-move,1))) scale(.98)}to{opacity:1;transform:none}}
.chat-ev-icon{position:relative;display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:color-mix(in srgb,var(--ev) 18%,transparent);color:var(--ev);font-size:.78rem;flex:none}
.chat-ev-face{position:absolute;inset:0;width:100%;height:100%;border-radius:50%;object-fit:cover}
.chat-ev--live .chat-ev-icon{box-shadow:0 0 0 2px var(--ev)}
.chat-ev--fresh .chat-ev-icon::after{content:'';position:absolute;inset:0;border-radius:50%;box-shadow:0 0 0 2px color-mix(in srgb,var(--ev) 55%,transparent);animation:chatEvRing 1.8s ease-out infinite;pointer-events:none}
@keyframes chatEvRing{from{transform:scale(1);opacity:.9}to{transform:scale(calc(1 + .45 * var(--ov-move,1)));opacity:0}}
html[data-ov-motion=off] .chat-ev--fresh .chat-ev-icon::after{animation:none;opacity:0}
.chat-ev--live .chat-ev-icon::before{content:'';width:9px;height:9px;border-radius:50%;background:var(--ev)}
.chat-ev--live .chat-ev-icon:has(.chat-ev-face)::before{content:none}
.chat-ev-body{min-width:0}
.chat-ev-line{display:flex;align-items:baseline;column-gap:.3em;min-width:0;color:var(--text-primary,#e6edf7);white-space:nowrap}.chat-ev-line b{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;font-weight:700;color:var(--text-primary,#e6edf7)}
.chat-ev-what{flex:0 1000 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.chat-ev-title{display:block;min-width:0;color:var(--text-secondary,#a8b3c4);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chat-ev-meta{flex:none;margin-left:.2em;font-size:.75rem;color:var(--text-muted,#7d8aa0)}
.chat-ev-acts{display:flex;align-items:center;gap:6px}
.chat-ev-thumb{display:block;width:48px;height:27px;border-radius:6px;object-fit:cover;flex:none;background:color-mix(in srgb,var(--ev) 14%,transparent);box-shadow:0 0 0 1px color-mix(in srgb,var(--ev) 35%,transparent)}
.chat-ev-cta{display:inline-flex;align-items:center;gap:5px;min-height:28px;padding:0 11px;border-radius:999px;background:var(--ev);color:var(--ev-ink,#fff);font-weight:700;font-size:.75rem;text-decoration:none;white-space:nowrap;transition:transform .12s ease,filter .15s ease}
.chat-ev-cta::after{content:'';position:absolute;inset:-4px 0}
.chat-ev-cta i{font-size:.68rem}
.chat-ev:hover .chat-ev-cta{filter:brightness(1.1)}.chat-ev:active .chat-ev-cta{transform:scale(.95)}
.chat-ev-cta:focus-visible{outline:2px solid var(--ev);outline-offset:2px}
.chat-ev-cta[hidden]{display:none}
.chat-ev--asking .chat-ev-cta{opacity:0}
.chat-ev--live.chat-ev--over{--ev:var(--text-muted,#7d8aa0);--ev-ink:var(--text-primary,#e6edf7)}
.chat-ev--over .chat-ev-what{color:var(--text-muted,#7d8aa0)}
.chat-ev-replay{display:inline-flex;align-items:center;gap:5px;min-height:28px;padding:0 11px;border-radius:999px;border:1px solid var(--border,#1f2d47);background:var(--bg-card,transparent);color:var(--text-primary,#e6edf7);font-weight:700;font-size:.75rem;text-decoration:none;white-space:nowrap}
.chat-ev-replay::after{content:'';position:absolute;inset:-4px 0}
.chat-ev-replay i{font-size:.68rem}
.chat-ev-replay:focus-visible{outline:2px solid var(--accent,#3b82f6);outline-offset:2px}
@container (max-width:230px){.chat-ev-cta{padding:0;width:28px;justify-content:center;font-size:0}.chat-ev-cta i{font-size:.7rem}.chat-ev-meta{display:none}.chat-ev-thumb{display:none}}
.chat-ev--here{grid-template-columns:auto minmax(0,1fr);min-height:30px}.chat-ev--here .chat-ev-icon{width:22px;height:22px}
.chat-ev--live .chat-ev-line{flex-wrap:wrap}.chat-ev--live .chat-ev-line b{flex:1 1 100%}
.chat-ev--live .chat-ev-what,.chat-ev--live .chat-ev-meta{font-size:.72rem;line-height:1.25;color:var(--text-secondary,#a8b3c4)}
.chat-ev--live .chat-ev-meta{display:inline;margin-left:0}.chat-ev--live .chat-ev-what+.chat-ev-meta::before{content:'· '}
.chat-ev--over:not(:has(.chat-ev-replay)){grid-template-columns:auto minmax(0,1fr)}.chat-ev--over .chat-ev-acts:not(:has(.chat-ev-replay)){display:none}
@container (max-width:380px){.chat-ev--live .chat-ev-thumb{display:none}}
@container (max-width:230px){.chat-ev-replay{padding:0;width:28px;justify-content:center;font-size:0}.chat-ev-replay i{font-size:.7rem}.chat-ev--over:has(.chat-ev-replay) .chat-ev-meta{display:none}}

.chat-ev--pic{display:grid;grid-template-columns:auto minmax(0,1fr);gap:0 10px;align-items:center;margin:6px 0;padding:6px;border-radius:14px;position:relative;flex-shrink:0;min-height:0}
.chat-ev-pic{position:relative;display:block;width:128px;aspect-ratio:16/9;border-radius:9px;overflow:hidden;background:color-mix(in srgb,var(--ev) 14%,var(--bg-tertiary,#151c28));flex:none}
.chat-ev-pic img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity .25s}
.chat-ev-pic.has-pic img{opacity:1}
.chat-ev-pic-ph{position:absolute;inset:0;display:grid;place-items:center;color:var(--ev);font-size:1.1rem;opacity:.75}
.chat-ev-pic.has-pic .chat-ev-pic-ph{display:none}
.chat-ev-play{position:absolute;left:50%;top:50%;width:30px;height:30px;margin:-15px 0 0 -15px;border-radius:50%;display:grid;place-items:center;background:rgba(0,0,0,.55);color:#fff;font-size:.68rem;transition:transform .18s var(--ov-ease-out,ease),background .18s}
.chat-ev-play i{margin-left:2px}
.chat-ev--pic:hover .chat-ev-play,.chat-ev--pic:focus-within .chat-ev-play{transform:scale(calc(1 + .1 * var(--ov-move,1)));background:var(--ev);color:var(--ev-ink)}
.chat-ev-len{position:absolute;right:4px;bottom:4px;padding:1px 5px;border-radius:5px;background:rgba(0,0,0,.75);color:#fff;font-size:.68rem;font-weight:600;line-height:1.35;font-variant-numeric:tabular-nums}
.chat-ev--pic .chat-ev-body{display:flex;flex-direction:column;gap:2px;min-width:0}
.chat-ev--pic .chat-ev-line{font-size:.78rem;color:var(--text-secondary,#a8b3c4)}
.chat-ev--pic .chat-ev-line b{flex:none;max-width:60%;color:var(--text-primary,#e6edf7)}
.chat-ev--pic .chat-ev-what{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.chat-ev--pic .chat-ev-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal;overflow:hidden;color:var(--text-primary,#e6edf7);font-weight:650;line-height:1.25;text-decoration:none;overflow-wrap:anywhere}
.chat-ev--pic .chat-ev-title::after{content:'';position:absolute;inset:0;border-radius:inherit}
.chat-ev--pic .chat-ev-title:focus-visible{outline:none}.chat-ev--pic:has(.chat-ev-title:focus-visible){outline:2px solid var(--ev);outline-offset:2px}
.chat-ev-sub{font-size:.72rem;color:var(--text-muted,#7d8aa0);font-variant-numeric:tabular-nums}
@container (max-width:250px){.chat-ev-pic{width:96px}}`;
    document.head.appendChild(st);
}
function _chatEvTime(at) {
    const d = at ? _parseMsgTime(at) : new Date();
    const t = d instanceof Date && !isNaN(d) ? d : new Date();
    const opts = chatSettings.timestampFormat === '24h' ? { hour: 'numeric', minute: '2-digit', hour12: false } : { hour: 'numeric', minute: '2-digit' };
    return { date: t, text: ovDateText(t, [], opts) };
}
/** Is a live card about what this page already is? { mine } on the streamer's own broadcast page, {} on that channel. */
function _chatEvIsHere(ev) {
    const name = String(ev.name || '').toLowerCase();
    if (!name) return null;
    const me = typeof currentUser !== 'undefined' && currentUser ? String(currentUser.username || '').toLowerCase() : '';
    const studio = !!document.querySelector('#page-broadcast.active') || /^\/@[^/]+\/studio\b/.test(location.pathname);
    if (studio && me && me === name) return { mine: true };
    const m = /^\/@([^/?#]+)/.exec(location.pathname);
    if (m && decodeURIComponent(m[1]).toLowerCase() === name && !studio) return { mine: false };
    return null;
}
/**
 * A go-live card's ring pulses for its first ten minutes only (2026-11-20): a channel page left open kept every old
 * card in its chat pulsing for good, a box-shadow repainted every frame (5 cards: 540 style recalcs in 3 idle s on a
 * slow laptop) and a "live" ring for streams long over. The pulse is a transform/opacity ring the compositor runs.
 */
const _CHAT_EV_FRESH_MS = 10 * 60 * 1000;
function _chatEvFreshen(el, at) {
    const left = _CHAT_EV_FRESH_MS - (Date.now() - at);
    clearTimeout(el._ovFresh);
    el.classList.toggle('chat-ev--fresh', left > 0);
    if (left > 0) el._ovFresh = setTimeout(() => el.classList.remove('chat-ev--fresh'), left);
}
/* Is the stream a go-live card announced still on (12-23, the owner on a channel's chat: lines from 10:50 and 11:52
 * still had a red Watch hours later)? Each card names its stream; the page asks GET /api/streams/states for all of
 * them at once, a line loaded from history the same as a new one. An ended one loses Watch, says "stream ended" and
 * offers its public recording when there is one. A failed read changes nothing (Watch stays) and is asked again;
 * an answer that comes late lands on whatever card names that stream then, never on one a fold moved on. */
// Global's pictureless cards have a message id, not necessarily a stream id. Chat already supplies the public
// display state in history and in live-card updates. Keep only that boolean and its stamp, never guess a stream.
const _chatEvCardStates = new Map();
const _CHAT_EV_GLOBAL_CARD = '.chat-ev--live[data-chat-scope="global"][data-chat-global-post="1"]:not([data-ev-stream]):not(.chat-msg-deleted):not(.chat-ev--here)';
function _chatEvCardTime(st) {
    const at = Number(st?.checked_at);
    return Number.isFinite(at) && at > 0 ? at : 0;
}
function _chatEvCardState(id, st, news = false) {
    if (!id || !/^\d+$/.test(id)) return st || null;
    const was = _chatEvCardStates.get(id), at = _chatEvCardTime(st);
    if (!st || typeof st.live !== 'boolean' || (was && (was.checked_at > at || (was.checked_at === at && !news)))) return was || null;
    const state = { live: st.live, checked_at: at };
    _chatEvCardStates.delete(id); _chatEvCardStates.set(id, state);
    if (_chatEvCardStates.size > 1000) _chatEvCardStates.delete(_chatEvCardStates.keys().next().value);
    return state;
}
function _chatEvLiveNews(msg) {
    const id = _chatId(msg?.id), st = msg?.live_card;
    if (!id || !/^\d+$/.test(id) || !_chatGlobalPost(msg) || typeof st?.live !== 'boolean' || !_chatEvCardTime(st)) return;
    const state = _chatEvCardState(id, st, true);
    for (const el of document.querySelectorAll(_CHAT_EV_GLOBAL_CARD)) if (el.dataset.evId === id) _chatEvApply(el, state);
}
function _chatEvLiveNewsList(rows) {
    if (Array.isArray(rows)) rows.forEach(_chatEvLiveNews);
}
// A Global reconnect that does not redraw history (e.g. a reader scrolled up) needs only the existing
// public delta's card states. No rows are added, no other history is touched, and a replaced page ignores it.
// The socket is either standalone Global's (chatWs, no channel open) or the cross-feed beside a channel
// (_globalFeedWs): its Global cards missed the same updates while it was away. A reply that comes after its
// socket was replaced, or after the page moved to another room, is dropped.
function _chatEvCardFeedCurrent(ws) {
    if (!ws) return false;
    if (ws === chatWs) return !chatStreamId && !chatChannelUserId;
    return ws === _globalFeedWs && !!(chatStreamId || chatChannelUserId);
}
async function _chatEvRefreshGlobalCards(ws) {
    const container = getChatEl().messages, gen = _chatHydrateGen;
    if (!_chatEvCardFeedCurrent(ws) || !container) return;
    const rows = [...container.querySelectorAll(_CHAT_EV_GLOBAL_CARD)];
    const after = Math.max(0, ...rows.map(el => /^\d+$/.test(el.dataset.evId || '') ? Number(el.dataset.evId) : 0));
    if (!after) return;
    try {
        const data = await api(`/chat/global/history?after_id=${after}&limit=200`);
        if (!_chatEvCardFeedCurrent(ws) || gen !== _chatHydrateGen || getChatEl().messages !== container) return;
        _chatEvLiveNewsList(data?.live_cards);
    } catch { /* an unknown answer leaves the existing public state */ }
}
const _chatEvStates = new Map();   // stream id → { live, vod_id, settled }
const _chatEvAskedAt = new Map();  // stream id → when it was last asked
const _chatEvAsking = new Set();   // stream ids in flight
const _CHAT_EV_RECHECK_MS = 2 * 60 * 1000;
// A read slower than this counts as failed: the card stops waiting (Watch shows) and the stream is asked again. Without
// it a Live that was slow to answer kept a live stream's Watch hidden for as long as the request stayed open.
const _CHAT_EV_READ_MS = 6000;
let _chatEvAskT = null, _chatEvRecheckT = null;
function _chatEvApply(el, st) {
    const over = !!st && st.live === false;
    el.classList.remove('chat-ev--asking');
    el.classList.toggle('chat-ev--over', over);
    if (over) { clearTimeout(el._ovFresh); el.classList.remove('chat-ev--fresh'); }
    const what = el.querySelector('.chat-ev-what');
    // The quiet line on the channel (or studio) it announced says it in the past: went live, then stream ended.
    const here = el.classList.contains('chat-ev--here'), mine = here && el.dataset.evMine === '1';
    if (what) what.textContent = mine ? (over ? 'Your stream ended' : 'You went live') : over ? 'stream ended' : here ? 'went live' : 'is live';
    if (el._ovReply?.ref) {
        const who = el.querySelector('.chat-ev-line b');
        if (who) el._ovReply.ref.title = _chatReplyTitle(who.textContent + (over ? ' — stream ended' : here ? ' went live' : ' is live'));
    }
    const cta = el.querySelector('.chat-ev-cta');
    if (cta) cta.hidden = over;
    let replay = el.querySelector('.chat-ev-replay');
    const vodId = over ? Number(st.vod_id) : 0;
    if (!(Number.isSafeInteger(vodId) && vodId > 0)) { if (replay) replay.remove(); return; }
    if (!replay) {
        replay = document.createElement('a');
        replay.className = 'chat-ev-replay';
        replay.innerHTML = '<i class="fa-solid fa-film" aria-hidden="true"></i> Replay';
        const acts = el.querySelector('.chat-ev-acts');
        if (acts) acts.appendChild(replay);
    }
    // Recordings play on OpenVibe.Video: a plain link off Live (public/js/app.js videoHref), no SPA navigation.
    replay.href = videoHref('vod', vodId);
    const who = el.querySelector('.chat-ev-line b');
    replay.setAttribute('aria-label', who && who.textContent ? `Watch the replay of ${who.textContent}'s stream` : 'Watch the replay');
}
/** Point a card at its stream (or at none) and ask about it. */
function _chatEvTrack(el, sid, liveCard = null, channelCopy = false) {
    el._ovLiveCard = channelCopy ? liveCard : null;
    if (!sid) {
        delete el.dataset.evStream;
        const state = el.matches(_CHAT_EV_GLOBAL_CARD) ? _chatEvCardState(el.dataset.evId, liveCard) : liveCard;
        _chatEvApply(el, state);
        return;
    }
    el.dataset.evStream = String(sid);
    const st = _chatEvStates.get(sid);
    // A channel copy can say the stream ended before the exact-stream status has arrived.
    _chatEvApply(el, st && !st.unknown ? st : el._ovLiveCard || st || null);
    if (!st && !el._ovLiveCard) el.classList.add('chat-ev--asking');
    if (!st || !st.settled) _chatEvAsk(250);
}
function _chatEvAsk(wait) {
    if (_chatEvAskT) return;
    _chatEvAskT = setTimeout(_chatEvAskNow, wait);
}
function _chatEvAskNow() {
    _chatEvAskT = null;
    clearTimeout(_chatEvRecheckT); _chatEvRecheckT = null;
    const now = Date.now();
    const want = new Set(), open = new Set();
    for (const el of document.querySelectorAll('.chat-ev--live[data-ev-stream]')) {
        const sid = Number(el.dataset.evStream);
        const st = _chatEvStates.get(sid);
        if (st && st.settled) continue;
        open.add(sid);
        if (_chatEvAsking.has(sid)) continue;
        // Known once: asked again every two minutes until settled, and not while the tab is hidden.
        if (st && (document.hidden || now - (_chatEvAskedAt.get(sid) || 0) < _CHAT_EV_RECHECK_MS - 1000)) continue;
        want.add(sid);
    }
    if (open.size) _chatEvRecheckT = setTimeout(() => _chatEvAsk(0), _CHAT_EV_RECHECK_MS);
    const ids = [...want];
    for (let i = 0; i < ids.length; i += 24) _chatEvRead(ids.slice(i, i + 24));
}
async function _chatEvRead(ids) {
    for (const sid of ids) { _chatEvAsking.add(sid); _chatEvAskedAt.set(sid, Date.now()); }
    let got = null;
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const limit = ctl ? setTimeout(() => ctl.abort(), _CHAT_EV_READ_MS) : null;
    try {
        const r = await fetch(`/api/streams/states?ids=${ids.join(',')}`, { credentials: 'same-origin', ...(ctl ? { signal: ctl.signal } : {}) });
        if (r.ok) { const d = await r.json(); if (d && d.streams && typeof d.streams === 'object') got = d.streams; }
    } catch { /* not known this time (failed, or past the time limit) */ } finally { clearTimeout(limit); }
    for (const sid of ids) {
        _chatEvAsking.delete(sid);
        // A stream the site does not know is left as it was, and not asked about again.
        const one = got && got[sid];
        const st = !got ? null : one ? { live: one.live !== false, vod_id: one.vod_id || null, settled: one.live === false && !!one.settled } : { live: true, vod_id: null, settled: true, unknown: true };
        if (st) _chatEvStates.set(sid, st);
        const known = st || _chatEvStates.get(sid);
        for (const el of document.querySelectorAll(`.chat-ev--live[data-ev-stream="${sid}"]`)) _chatEvApply(el, known && !known.unknown ? known : el._ovLiveCard || known || null);
    }
}
/* A saved broadcast as a picture card (12-15, the owner: "add thumbnails to these and other info maybe", "the design/
   styling of these is messed up … could be sized better and maybe full width even which would allow a bit bigger
   thumbnail"): the recording's picture with its length and a play mark, who saved it, its title on up to two lines and
   the time. The whole card opens it. The picture comes with the line (Live sends it since 12-15), else it is asked for
   once per recording when the card comes into view. */
const _chatVodThumbs = new Map();   // vod id → Promise of a picture address or null
function _chatVodThumb(vodId) {
    if (!vodId) return Promise.resolve(null);
    if (!_chatVodThumbs.has(vodId)) {
        _chatVodThumbs.set(vodId, fetch(`/api/vods/${vodId}`, { credentials: 'same-origin' })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => { const u = d && (d.vod || d).thumbnail_url; return typeof u === 'string' && /^https:\/\/openvibe\.media\/t\/[^?#\s]+$/.test(u) ? u : null; })
            .catch(() => null));
    }
    return _chatVodThumbs.get(vodId);
}
let _chatVodSeen = null;
function _chatVodWatch(pic, vodId) {
    const load = () => _chatVodThumb(vodId).then((u) => { if (u && pic.isConnected) _chatVodPicture(pic, u); });
    if (!('IntersectionObserver' in window)) { load(); return; }
    if (!_chatVodSeen) _chatVodSeen = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { _chatVodSeen.unobserve(e.target); e.target._ovLoad && e.target._ovLoad(); } }, { rootMargin: '200px' });
    pic._ovLoad = load;
    _chatVodSeen.observe(pic);
}
function _chatVodPicture(pic, url) {
    if (pic.querySelector('img')) return;
    const img = document.createElement('img');
    img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
    img.src = `${url}?w=320&fmt=webp`;
    img.onload = () => pic.classList.add('has-pic');
    img.onerror = () => img.remove();
    pic.prepend(img);
}
function _chatVodLength(seconds, text) {
    const s = Math.round(Number(seconds) || 0);
    if (!s) return text || '';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}
function _renderVodCard(ev, container, opts = {}) {
    _chatEvCss();
    const when = _chatEvTime(ev.at);
    const showTime = !!opts.isGlobal || !!chatSettings.showTimestamps;
    const el = document.createElement('div');
    el.className = 'chat-msg system chat-ev chat-ev--vod chat-ev--pic';
    if (!_loadingHistory) el.classList.add('chat-msg-new');
    if (opts.delivery) _chatMarkRow(el, opts.delivery.msg, opts.delivery.scope);
    else if (ev.id != null) el.dataset.msgId = String(ev.id);
    el.dataset.evKey = ev.key;
    el.dataset.evAt = String(when.date.getTime());
    el.setAttribute('role', 'article');
    const pic = document.createElement('div');
    pic.className = 'chat-ev-pic';
    pic.setAttribute('aria-hidden', 'true');
    pic.innerHTML = '<i class="fa-solid fa-film chat-ev-pic-ph"></i><span class="chat-ev-play"><i class="fa-solid fa-play"></i></span>';
    const len = _chatVodLength(ev.seconds, ev.length);
    if (len) { const l = document.createElement('span'); l.className = 'chat-ev-len'; l.textContent = len; pic.appendChild(l); }
    if (ev.thumb) _chatVodPicture(pic, ev.thumb); else if (ev.vodId) _chatVodWatch(pic, ev.vodId);
    const body = document.createElement('div');
    body.className = 'chat-ev-body';
    const line = document.createElement('div');
    line.className = 'chat-ev-line';
    const who = document.createElement('b'); who.textContent = ev.name;
    const what = document.createElement('span'); what.className = 'chat-ev-what';
    what.textContent = ev.resumed > 0 ? `saved a broadcast · resumed ${ev.resumed}×` : 'saved a broadcast';
    line.append(who, what);
    const title = document.createElement('a');
    title.className = 'chat-ev-title';
    title.href = ev.url;
    title.textContent = ev.title;
    title.setAttribute('aria-label', `Watch ${ev.name}'s broadcast: ${ev.title}`);
    title.addEventListener('click', (e) => {
        try { const u = new URL(ev.url); if (u.origin === window.location.origin && typeof handleLinkClick === 'function') handleLinkClick(e, u.pathname + u.search + u.hash); } catch { /* a normal link */ }
    });
    body.append(line, title);
    if (showTime) { const sub = document.createElement('span'); sub.className = 'chat-ev-sub'; sub.textContent = when.text; body.appendChild(sub); }
    el.append(pic, body);
    _chatRowReply(el, _chatEventReplyFor(ev));
    el.classList.add('chat-event-compact','chat-event-picture');
    _chatAppendEvent(container, el, 'vod');
    if (!_loadingHistory) {
        if (typeof _chatTrim === 'function') _chatTrim(container, MAIN_CHAT_MAX_MESSAGES);
        if (typeof queueFullscreenChatEntry === 'function') queueFullscreenChatEntry({ kind: 'system', html: `<div class="fullscreen-chat-text">${esc(`${ev.name} saved a broadcast: “${ev.title}”`)}</div>` });
    }
    scrollChat();
    if (_chatUserScrolledUp) _onNewChatMessageWhileScrolledUp();
}

/** A stream tag whose title does not fit reads itself out: scrolled once to its end and back (style.css .is-reading). */
function _chatStreamBadgeRead(b) {
    const t = b && b.querySelector('.csb-t');
    if (!t) return false;
    const over = t.scrollWidth - b.clientWidth + 10;
    if (over <= 10) return false;
    const dur = Math.min(8, 1.6 + over / 45);
    b.style.setProperty('--csb-x', `${-over}px`);
    b.style.setProperty('--csb-dur', `${dur.toFixed(2)}s`);
    b.classList.remove('is-reading'); void b.offsetWidth; b.classList.add('is-reading');
    clearTimeout(b._csbT);
    b._csbT = setTimeout(() => b.classList.remove('is-reading'), (dur + 0.4) * 1000);
    return true;
}
(function _chatStreamBadgesInstall() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function' || document._ovCsb) return;
    document._ovCsb = true;
    // A mouse reads it on hover; its title tooltip stays too.
    document.addEventListener('pointerover', (e) => {
        if (e.pointerType !== 'mouse') return;
        const b = e.target && e.target.closest && e.target.closest('.chat-stream-badge');
        if (b && !b.classList.contains('is-reading')) _chatStreamBadgeRead(b);
    });
    // A finger: the first tap on a title that does not fit reads it out, the next one opens it.
    document.addEventListener('click', (e) => {
        const b = e.target && e.target.closest && e.target.closest('.chat-stream-badge');
        if (!b || b._csbRead) return;
        let touch = false; try { touch = window.matchMedia('(hover: none)').matches; } catch { /* a mouse */ }
        if (!touch) return;
        if (_chatStreamBadgeRead(b)) { b._csbRead = true; e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);
})();

function renderChatEventCard(ev, opts = {}) {
    const { messages: container } = getChatEl();
    if (!container || !ev) return;
    _chatEvCss();
    const scope = opts.delivery?.scope || _chatActiveScope();
    const staged = _chatStaging?.skipEvents?.get(ev.key);
    if ((staged?.isConnected && _chatAlreadyShown(staged, scope)) || _chatRowAlreadyRendered(container, _chatId(ev.id), scope)) return;
    // The channel and Global carry one recording/episode under the same key.
    const prior = container.querySelector(`[data-ev-key="${CSS.escape(ev.key)}"]:not(.chat-msg-deleted)`);
    if (ev.kind !== 'live' && _chatAlreadyShown(prior, scope)) { _chatReplyAlias(prior, _chatEventReplyFor(ev)); return; }
    if (ev.kind === 'vod') { _renderVodCard(ev, container, opts); return; }
    const when = _chatEvTime(ev.at);
    const showTime = !!opts.isGlobal || !!chatSettings.showTimestamps;
    // The same person going live again within 15 minutes: the card they already have is brought up to date.
    if (ev.kind === 'live') {
        let recent = [...container.querySelectorAll('[data-ev-key]')].slice(-12).reverse().find((c) => c.dataset?.evKey === ev.key && !c.classList.contains('chat-msg-deleted'));
        if (recent?.dataset.chatScope && recent.dataset.chatScope !== scope) {
            if (_chatAlreadyShown(recent, scope)) return;
            recent = null;
        }
        // A delayed pre-rename row arriving AFTER the rename fold must not rewrite the card
        // back to the old identity (03:10): older same-subject rows are ignored wholesale.
        // Timestamp ties break by message id -- the stable event order (03:27): at the same
        // instant a lower-id copy is stale and a higher-id row is a legitimate newer
        // announcement; with no comparable ids the order is ambiguous and the known
        // identity stands (03:18), the fold then only freshens the time.
        const prevAt = recent ? Number(recent.dataset.evAt || 0) : 0;
        const prevId = recent ? Number(recent.dataset.evId || 0) : 0;
        const curId = ev.id != null ? Number(ev.id) : null;
        const atMs = when.date.getTime();
        if (recent && prevAt > atMs) return;
        if (recent && prevAt === atMs && curId != null && prevId && curId < prevId) return;
        if (recent && Math.abs(when.date - Number(recent.dataset.evAt || 0)) < _CHAT_EV_FOLD_MS) {
            if (!recent.classList.contains('chat-ev--here')) _chatEvFreshen(recent, when.date.getTime());
            _chatReplyAlias(recent, recent._ovReply);
            recent.dataset.evAt = String(atMs);
            if (curId != null) recent.dataset.evId = String(curId);
            if (atMs > prevAt || (atMs === prevAt && curId != null && prevId && curId > prevId)) _chatRowReply(recent, _chatEventReplyFor(ev));
            if (opts.delivery && atMs >= prevAt) _chatMarkRow(recent, opts.delivery.msg, opts.delivery.scope);
            let meta = recent.querySelector('.chat-ev-meta');
            if (!meta) { meta = document.createElement('span'); meta.className = 'chat-ev-meta'; recent.querySelector('.chat-ev-line').appendChild(meta); }
            meta.textContent = showTime ? `${when.text} · again` : 'again';
            // A rename between the two announcements: the folded card takes the new identity's
            // name, Watch address and picture, not the first announcement's (02:51). Identity
            // moves only forward in the stable (time, id) order.
            if (atMs > prevAt || (atMs === prevAt && curId != null && prevId && curId > prevId)) {
            const whoEl = recent.querySelector('.chat-ev-line b');
            if (whoEl) whoEl.textContent = ev.name;
            const ctaEl = recent.querySelector('.chat-ev-cta');
            if (ctaEl) { ctaEl.href = ev.url; ctaEl.setAttribute('aria-label', `Watch ${ev.name} live`); }
            if (ev.thumb) {
                let pic = recent.querySelector('.chat-ev-thumb');
                if (!pic) {
                    pic = document.createElement('img');
                    pic.className = 'chat-ev-thumb';
                    pic.alt = ''; pic.loading = 'lazy'; pic.decoding = 'async';
                    pic.setAttribute('aria-hidden', 'true');
                    pic.onerror = () => pic.remove();
                    const actsEl = recent.querySelector('.chat-ev-acts');
                    if (actsEl) actsEl.insertBefore(pic, ctaEl);
                }
                pic.src = ev.thumb;
            }
            const faceEl = recent.querySelector('.chat-ev-face');
            if (faceEl && ev.username) faceEl.src = ev.subject ? `https://openvibe.network/avatar/u/${ev.subject}?s=64` : `https://openvibe.network/avatar/${encodeURIComponent(ev.username)}?s=64`;
            // The newer announcement's stream is the one the card is about now (an ended first one must not hide Watch).
            // The quiet line on its own channel asks too: Chat gives a channel's copy no live_card, Live knows the stream.
            _chatEvTrack(recent, ev.streamId, ev.liveCard, ev.channelCopy);
            }
            return;
        }
    }
    // A live card that points at what this person is already on: their own studio (they are the stream) or the
    // channel page they are watching. A quiet line, no Watch button (in the phone studio's narrow chat the button
    // and the copy link crushed "is live" to a letter per line, moosely 11-08).
    const here = ev.kind === 'live' && _chatEvIsHere(ev);
    const el = document.createElement('div');
    el.className = `chat-msg system chat-ev chat-ev--${ev.kind}${here ? ' chat-ev--here' : ''}`;
    if (here && here.mine) el.dataset.evMine = '1';
    if (!_loadingHistory) el.classList.add('chat-msg-new');
    if (opts.delivery) _chatMarkRow(el, opts.delivery.msg, opts.delivery.scope);
    else if (ev.id != null) el.dataset.msgId = String(ev.id);
    el.dataset.evKey = ev.key;
    el.dataset.evAt = String(when.date.getTime());
    if (ev.id != null) el.dataset.evId = String(ev.id);
    el.setAttribute('role', 'article');
    if (ev.kind === 'live' && !here) _chatEvFreshen(el, when.date.getTime());

    const icon = document.createElement('span');
    icon.className = 'chat-ev-icon';
    icon.setAttribute('aria-hidden', 'true');
    if (ev.kind === 'rundown') {
        icon.innerHTML = '<i class="fa-solid fa-newspaper" aria-hidden="true"></i>';
        if (ev.picture) {
            icon.classList.add('chat-ev-icon--picture');
            icon.removeAttribute('aria-hidden');
            const img = document.createElement('img');
            img.alt = ev.title; img.width = 72; img.height = 38; img.loading = 'lazy'; img.decoding = 'async';
            img.style.opacity = '0';
            img.onload = () => { img.style.opacity = '1'; icon.firstElementChild.hidden = true; };
            img.onerror = () => img.remove();
            img.src = typeof ovImgW === 'function' ? ovImgW(ev.picture, 96) : ev.picture;
            icon.appendChild(img);
        }
    }
    if (ev.kind === 'vod') icon.innerHTML = '<i class="fa-solid fa-film"></i>';
    // The streamer's own picture: by verified subject, else by the producer-stamped
    // username. A legacy row with neither keeps the live dot -- a display name is not
    // a username and must never look up some other person's picture (02:51).
    if (ev.kind === 'live' && (ev.subject || (ev.username && /^[A-Za-z0-9_]{2,32}$/.test(String(ev.username))))) {
        const face = document.createElement('img');
        face.className = 'chat-ev-face';
        face.alt = ''; face.loading = 'lazy'; face.decoding = 'async';
        face.src = ev.subject ? `https://openvibe.network/avatar/u/${ev.subject}?s=64` : `https://openvibe.network/avatar/${encodeURIComponent(ev.username)}?s=64`;
        face.onerror = () => face.remove();
        icon.appendChild(face);
    }

    const body = document.createElement('div');
    body.className = 'chat-ev-body';
    const line = document.createElement('div');
    line.className = 'chat-ev-line';
    const who = document.createElement('b');
    who.textContent = ev.name;
    const what = document.createElement('span');
    what.className = 'chat-ev-what';
    if (here && here.mine) {
        what.textContent = 'You went live';
        line.append(what);
    } else if (ev.kind === 'live') {
        what.textContent = here ? 'went live' : 'is live';
        line.append(who, what);
    } else if (ev.kind === 'vod') {
        what.textContent = ev.resumed > 0 ? `saved a broadcast · resumed ${ev.resumed}×` : 'saved a broadcast';
        line.append(who, what);
    } else {
        what.textContent = 'on The Rundown';
        line.append(who, what);
    }
    // The time, with the viewer's timestamp setting, after the words on the same line (the Watch/Read button is the
    // link, so no address is repeated).
    // A Rundown card's time goes under its title, as a saved broadcast's does (12-16, the owner's shot: the time beside
    // "on The Rundown" squeezed the streamer's name to "findit…"); a live card keeps it on its one line.
    const timeUnder = ev.kind === 'rundown' || ev.kind === 'vod';
    if (showTime && !timeUnder) {
        const meta = document.createElement('span');
        meta.className = 'chat-ev-meta';
        meta.textContent = when.text;
        line.appendChild(meta);
    }
    body.appendChild(line);
    if (ev.kind === 'rundown' || ev.kind === 'vod') {
        const title = document.createElement('span'); title.className = 'chat-ev-title';
        title.textContent = ev.kind === 'vod' && ev.length ? `“${ev.title}” · ${ev.length}` : `“${ev.title}”`;
        body.appendChild(title);
        if (showTime) { const sub = document.createElement('span'); sub.className = 'chat-ev-sub'; sub.textContent = when.text; body.appendChild(sub); }
    }

    const acts = document.createElement('div');
    acts.className = 'chat-ev-acts';
    const cta = document.createElement('a');
    cta.className = 'chat-ev-cta';
    cta.href = ev.url;
    cta.innerHTML = ev.kind === 'rundown' ? '<i class="fa-solid fa-book-open" aria-hidden="true"></i> Read' : '<i class="fa-solid fa-play" aria-hidden="true"></i> Watch';
    cta.setAttribute('aria-label', ev.kind === 'live' ? `Watch ${ev.name} live` : ev.kind === 'vod' ? `Watch ${ev.name}'s broadcast` : `Read ${ev.name}'s Rundown episode`);
    cta.addEventListener('click', (e) => {
        try {
            // The anchor's CURRENT href (02:58): a folded rename rewrites it, and a
            // handler closing over the first announcement's URL would open the old handle.
            const u = new URL(cta.href);
            if (u.origin === window.location.origin && typeof handleLinkClick === 'function') handleLinkClick(e, u.pathname + u.search + u.hash);
        } catch { /* a normal link */ }
    });
    // A small picture of the stream beside Watch (the owner's register #812), when Live sent one; never on a narrow chat.
    if (ev.kind === 'live' && ev.thumb) {
        const pic = document.createElement('img');
        pic.className = 'chat-ev-thumb';
        pic.alt = ''; pic.loading = 'lazy'; pic.decoding = 'async';
        pic.setAttribute('aria-hidden', 'true');
        pic.src = ev.thumb;
        pic.onerror = () => pic.remove();
        acts.append(pic);
    }
    acts.append(cta);
    if (here) el.append(icon, body);
    else el.append(icon, body, acts);
    _chatRowReply(el, _chatEventReplyFor(ev));
    el.classList.add('chat-event-compact');
    _chatAppendEvent(container, el, ev.kind);
    // Every go-live line asks about its stream, the quiet one on its own channel as well (it is the copy people reopen).
    if (ev.kind === 'live') _chatEvTrack(el, ev.streamId, ev.liveCard, ev.channelCopy);
    if (!_loadingHistory) {
        if (typeof _chatTrim === 'function') _chatTrim(container, MAIN_CHAT_MAX_MESSAGES);
        if (typeof queueFullscreenChatEntry === 'function') {
            queueFullscreenChatEntry({ kind: 'system', html: `<div class="fullscreen-chat-text">${esc(ev.kind === 'live' ? `${ev.name} went live` : `${ev.name} on The Rundown: “${ev.title}”`)}</div>` });
        }
    }
    scrollChat();
    if (_chatUserScrolledUp) _onNewChatMessageWhileScrolledUp();
}

/* ── Broadcast timeline cards (Task AA) ──────────────────────────
 * Quiet cards in stream chat when the broadcast changes: device class, orientation, source switch,
 * or coming back after a drop. Facts come from the studio via OpenVibe.Chat's chat_timeline_events
 * (scope 'stream'); strings are built from a fixed vocabulary and set with textContent, never markup.
 * Consecutive events within a minute share one compact card; viewers can hide them with the
 * persisted "Show stream events" setting (.chat-hide-stream-events). */
function _streamEvCss() {
    if (document.getElementById('chat-stream-ev-css')) return;
    const st = document.createElement('style'); st.id = 'chat-stream-ev-css';
    st.textContent = `.chat-msg.system.chat-stream-ev,.chat-msg.system.chat-stream-ev *{font-style:normal}
.chat-stream-ev{container-type:inline-size;flex-shrink:0;display:flex;flex-direction:column;gap:2px;margin:4px 0;padding:4px 9px;border-radius:12px;border:1px solid color-mix(in srgb,var(--accent,#3b82f6) 18%,transparent);background:color-mix(in srgb,var(--accent,#3b82f6) 4%,transparent);color:var(--text-secondary,#a8b3c4);font-size:.78rem;line-height:1.35}
.chat-stream-ev-row{display:flex;align-items:center;gap:6px;min-width:0}
.chat-stream-ev-ico{flex:none;font-size:.8rem;line-height:1}
.chat-stream-ev-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chat-stream-ev-text b{color:var(--text-primary,#e6edf7);font-weight:650}
.chat-stream-ev-meta{flex:none;margin-left:auto;padding-left:6px;font-size:.7rem;color:var(--text-muted,#7d8aa0);font-variant-numeric:tabular-nums}
.chat-stream-ev.chat-msg-new{animation:chatEvIn .32s var(--ov-ease-out,cubic-bezier(.2,.8,.2,1)) both}
html.chat-hide-stream-events .chat-stream-ev{display:none !important}
@container (max-width:200px){.chat-stream-ev-meta{display:none}}`;
    document.head.appendChild(st);
}
function _streamEventView(ev) {
    if (!ev || typeof ev !== 'object') return null;
    const name = typeof ev.name === 'string' ? ev.name.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    const label = { camera: 'Camera', screen: 'screen share', audio: 'Audio', app: 'App' };
    switch (ev.kind) {
        case 'device': {
            if (ev.device !== 'desktop' && ev.device !== 'phone' && ev.device !== 'tablet') return null;
            if (ev.device === 'desktop') return { icon: '\u{1F5A5}', text: 'Back on desktop' };
            const who = name ? `${name} switched to ${ev.device}` : `Switched to ${ev.device}`;
            const ori = ev.orientation === 'portrait' || ev.orientation === 'landscape' ? ` · ${ev.orientation}` : '';
            return { icon: ev.device === 'tablet' ? '\u{1F4F2}' : '\u{1F4F1}', text: who + ori };
        }
        case 'orientation':
            if (ev.orientation !== 'portrait' && ev.orientation !== 'landscape') return null;
            return { icon: '\u{1F504}', text: name ? `${name} · now ${ev.orientation}` : `Now ${ev.orientation}` };
        case 'source': {
            if (!Object.hasOwn(label, ev.from_source) || !Object.hasOwn(label, ev.to_source)) return null;
            return { icon: '\u{1F3A5}', text: `${label[ev.from_source]} → ${label[ev.to_source]}` };
        }
        case 'reconnect': {
            const s = Math.max(1, Math.round(Number(ev.gap_s) || 0));
            if (!s) return null;
            return { icon: '\u{21A9}', text: `Back after ${s} s` };
        }
        default: return null;
    }
}
function renderStreamEventCard(ev, opts = {}) {
    const view = _streamEventView(ev);
    if (!view) return;
    const { messages: container, isPopout } = getChatEl();
    if (!container) return;
    // The popout: a broadcast back after a drop is the one quiet divider, folded with the switch to its new number.
    if (isPopout && ev.kind === 'reconnect') {
        const when = ev.timestamp ? _parseMsgTime(ev.timestamp).getTime() : Date.now();
        addChatDivider('restarted', { gapS: Number(ev.gap_s) || 0, id: ev.id != null ? ev.id : '', at: when > 0 ? when : Date.now() });
        return;
    }
    _streamEvCss();
    // A replay after the history swap (see _chatPutBackNotice) draws the row only: no sound, trim or fullscreen entry again.
    const quiet = _loadingHistory || !!opts.replay;
    const id = ev.id != null ? String(ev.id) : '';
    if (id && container.querySelector(`[data-stream-ev-id="${CSS.escape(id)}"]`)) return;
    const when = ev.timestamp ? _parseMsgTime(ev.timestamp) : new Date();
    const at = when instanceof Date && !isNaN(when) ? when.getTime() : Date.now();
    const showTime = !!chatSettings.showTimestamps || !!opts.isGlobal;
    const timeText = () => { const d = new Date(at); const o = chatSettings.timestampFormat === '24h' ? { hour: 'numeric', minute: '2-digit', hour12: false } : { hour: 'numeric', minute: '2-digit' }; try { return ovDateText(d, [], o); } catch { return d.toLocaleTimeString([], o); } };
    const last = _chatLastRow(container);
    let card = null;
    if (last && last.classList && last.classList.contains('chat-stream-ev')) {
        const lastAt = Number(last.dataset.lastAt || 0);
        const rows = last.querySelectorAll('.chat-stream-ev-row').length;
        if (last.querySelector('[data-stream-ev-id]') && Math.abs(at - lastAt) <= 60000 && rows < 6) card = last;
    }
    const makeRow = () => {
        const row = document.createElement('div');
        row.className = 'chat-stream-ev-row';
        row.setAttribute('role', 'listitem');
        if (id) row.dataset.streamEvId = id;
        if (_loadingHistory) row._chatHistoryAt = ev.timestamp ? when.getTime() : 0;
        const ico = document.createElement('span'); ico.className = 'chat-stream-ev-ico'; ico.setAttribute('aria-hidden', 'true'); ico.textContent = view.icon;
        const txt = document.createElement('span'); txt.className = 'chat-stream-ev-text'; txt.textContent = view.text;
        row.append(ico, txt);
        if (showTime) { const meta = document.createElement('time'); meta.className = 'chat-stream-ev-meta'; meta.textContent = timeText(); if (when instanceof Date && !isNaN(when)) meta.dateTime = when.toISOString(); row.appendChild(meta); }
        _chatRowReply(row, _chatEventReply('stream', ev.id, view.text, null, view.icon));
        return row;
    };
    if (card) {
        card.appendChild(makeRow());
        card.dataset.lastAt = String(at);
    } else {
        card = document.createElement('div');
        card.className = 'chat-msg system chat-stream-ev';
        card.setAttribute('role', 'list');
        card.setAttribute('aria-label', 'Stream events');
        card.dataset.lastAt = String(at);
        if (!quiet) card.classList.add('chat-msg-new');
        card.appendChild(makeRow());
        container.appendChild(card);
    }
    if (!quiet) {
        if (typeof _chatTrim === 'function') _chatTrim(container, MAIN_CHAT_MAX_MESSAGES);
        if (chatSettings.showStreamEvents !== false && typeof queueFullscreenChatEntry === 'function') queueFullscreenChatEntry({ kind: 'system', html: `<div class="fullscreen-chat-text">${esc(view.text)}</div>` });
    }
    if (chatSettings.autoScroll) {
        if (_loadingHistory) scrollChatToBottom(); else { scrollChat(); if (!quiet && _chatUserScrolledUp) _onNewChatMessageWhileScrolledUp(); }
    }
}

/* ── Deploy notices ─────────────────────────────────────────────
 * One card for a run of deploys: "🚀 5 updates shipped", the time range, the commit subjects (each
 * listed once), a link to the full notes. Rendered from data (metadata.kind === 'deploy'), so times
 * come from ISO timestamps and are always correct. Same card in global, channel, popout and widget
 * chat because they all render through this file. Legacy one-line rows are folded on the way in. */
function _deployCss() {
    if (document.getElementById('chat-deploy-css')) return;
    const st = document.createElement('style'); st.id = 'chat-deploy-css';
    st.textContent = `.chat-msg.system.chat-deploy,.chat-msg.system.chat-deploy *{font-style:normal}
.chat-deploy{margin:6px 0;padding:7px 10px;border-radius:12px;border:1px solid color-mix(in srgb,var(--accent,#3b82f6) 28%,transparent);background:color-mix(in srgb,var(--accent,#3b82f6) 6%,transparent);color:var(--text-secondary,#a8b3c4);font-size:.84rem;line-height:1.45;container-type:inline-size}
.chat-deploy-h{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:1px 8px;width:100%;margin:0;padding:0;border:0;background:none;font:inherit;text-align:left;cursor:pointer;color:var(--text-primary,#e6edf7)}.chat-deploy.is-collapsed .chat-deploy-t{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chat-deploy-h>*{grid-column:1;min-width:0}.chat-deploy-h::after{content:'▾';grid-column:2;grid-row:1/span 2;font-size:.75rem;color:var(--text-muted,#7d8aa0);transition:transform .2s}.chat-deploy:not(.is-collapsed) .chat-deploy-h::after{transform:rotate(180deg)}.chat-deploy-h:focus-visible{outline:2px solid var(--accent,#3b82f6);outline-offset:3px;border-radius:6px}
.chat-deploy.is-collapsed ul,.chat-deploy.is-collapsed .chat-deploy-more,.chat-deploy.is-collapsed .chat-deploy-f a{display:none}.chat-deploy.is-collapsed .chat-deploy-f{margin-top:6px;padding-top:0;border-top:0}.chat-deploy.is-collapsed .chat-deploy-f:not(:has(.chat-deploy-reload)){display:none}.chat-deploy-h b{font-weight:700}.chat-deploy-t{font-size:.76rem;color:var(--text-muted,#7d8aa0)}
.chat-deploy ul{list-style:none;margin:8px 0 0;padding:0;display:grid;gap:4px}
.chat-deploy li{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px;align-items:baseline}.chat-deploy li.is-hidden{display:none}.chat-deploy.is-open li.is-hidden{display:grid}
.chat-deploy li a{font-family:ui-monospace,Menlo,monospace;font-size:.75rem;color:var(--accent-light,var(--accent,#60a5fa));text-decoration:none}
.chat-deploy li span{min-width:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.chat-deploy.is-open li span{display:block}
.chat-deploy li.is-fresh span{color:var(--text-primary,#e6edf7)}
.chat-deploy-f{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-top:9px;padding-top:8px;border-top:1px solid color-mix(in srgb,var(--accent,#3b82f6) 16%,transparent)}
.chat-deploy-a{margin-left:auto;display:flex;align-items:center;gap:12px}
.chat-deploy-f a,.chat-deploy-more{color:var(--accent-light,var(--accent,#60a5fa));text-decoration:none;font:600 .78rem/1 inherit;cursor:pointer;background:none;border:0;padding:4px 0;min-height:24px}
.chat-deploy-more::after{content:' ▾';font-size:.7em}.chat-deploy-more[aria-expanded=true]::after{content:' ▴'}
.chat-deploy{flex-shrink:0}.chat-deploy-top{display:flex;align-items:center;gap:8px;min-width:0}.chat-deploy-top .chat-deploy-h{flex:1 1 auto;min-width:0}
.chat-deploy-reload{flex:none;display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 11px 0 9px;border:0;border-radius:999px;background:var(--accent-strong, var(--accent, #3472d8));color:var(--on-accent-strong, var(--on-accent,#fff));font:700 .74rem/1 inherit;cursor:pointer;transition:filter .15s,transform .15s}
.chat-deploy-reload i{font-size:.8rem;transition:transform .45s var(--ov-ease-out,ease)}.chat-deploy-reload:hover i{transform:rotate(calc(180deg * var(--ov-move,1)))}.chat-deploy-reload:active{transform:scale(.96)}
@media (pointer:coarse){.chat-deploy-reload{height:36px}}
.chat-deploy-short .chat-deploy-h{cursor:default}.chat-deploy-short .chat-deploy-h::after{display:none}.chat-deploy-short .chat-deploy-reload{min-height:44px;min-width:44px}
.chat-deploy-d{margin:6px 0 0;font-size:.8rem;line-height:1.35;color:var(--text-secondary,#a8b3c4);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}.chat-deploy.is-open .chat-deploy-d,.chat-deploy:not(.is-collapsed) .chat-deploy-d{-webkit-line-clamp:unset}
.chat-deploy-f a:focus-visible,.chat-deploy-more:focus-visible,.chat-deploy-reload:focus-visible{outline:2px solid var(--accent,#3b82f6);outline-offset:2px;border-radius:6px}
@container (max-width:300px){.chat-deploy li{grid-template-columns:minmax(0,1fr)}.chat-deploy li a{display:none}.chat-deploy-a{margin-left:0;width:100%;justify-content:space-between}}`;
    document.head.appendChild(st);
}
function _deployTime(d, forceDate) {
    const opts = chatSettings.timestampFormat === '24h' ? { hour: 'numeric', minute: '2-digit', hour12: false } : { hour: 'numeric', minute: '2-digit' };
    const today = !forceDate && new Date().toDateString() === d.toDateString();
    return (today ? '' : ovDateText(d, [], { month: 'short', day: 'numeric' }) + ' ') + ovDateText(d, [], opts);
}
function renderDeployCard(data, opts = {}) {
    const container = opts.container || getChatEl().messages;
    if (!container) return;
    _deployCss();
    const id = data.id != null ? String(data.id) : '';
    let el = !opts.detached && id ? container.querySelector('.chat-deploy[data-deploy-id="' + id.replace(/[^\w-]/g, '') + '"]') : null;
    // Raw event subjects remain in the full patch notes. Only visitor news belongs on the card.
    // If the helper has not loaded, do not fall back to showing internal prose.
    const commits = _deployVisible(data.commits);

    // A redraw (Live named workshop-only commits) changes what the card lists, nothing else: it stays where it is,
    // is not announced again, and keeps the Reload button a live update gave it.
    const redraw = !!opts.redraw;
    const live = redraw ? !!(el && el._ovLive) : !!opts.live;
    // Chat already filtered the whole event. Only that literal empty live payload gets the short notice.
    const shortOnly = live && Array.isArray(data.commits) && !data.commits.length && Array.isArray(data.fresh) && data.fresh.length > 0 && typeof OpenVibeDeployNews !== 'undefined';
    if (!commits.length && !shortOnly) { if (el) el.remove(); return; }
    if (shortOnly && el && el._ovLive && !redraw && el._ovDeploy?.updated_at === data.updated_at && el.classList.contains('chat-deploy-short')) return el;
    const fresh = new Set(data.fresh || []);
    // An old Chat consumer can fold a workshop-only release into an existing visible card.
    // Do not move or re-announce that card when no fresh commit is visitor news.
    if (live && !redraw && !shortOnly && fresh.size && !commits.some(c => fresh.has(c.hash))) return;
    const first = _parseMsgTime(data.first_at) || new Date(), last = _parseMsgTime(data.updated_at) || first;
    const SHOW = 3;
    const wasOpen = el && el.classList.contains('is-open');
    // One line until opened: a run of deploys is context, not the conversation (the list and notes are a tap away).
    const wasExpanded = !el || !el.classList.contains('is-collapsed');
    if (!el) { el = document.createElement('div'); el.className = 'chat-msg system chat-deploy'; if (id) el.dataset.deployId = id.replace(/[^\w-]/g, ''); }
    el._ovLive = live;
    el.classList.toggle('chat-deploy-short', shortOnly);
    el._ovDeploy = data;   // redrawn from this when Live names a commit as workshop-only (_deployRedraw)
    const range = first.getTime() === last.getTime() || Math.abs(last - first) < 60000 ? _deployTime(last) : _deployTime(first, first.toDateString() !== last.toDateString()) + ' – ' + _deployTime(last, first.toDateString() !== last.toDateString());
    const deploys = Number(data.deploys) || 1;
    const rest = commits.length - SHOW;
    // The card's head: what and when, the open/close toggle, and Reload beside it as a small icon button (12-15, the
    // owner: "rename 'Reload to update' to just Reload and make it a nice icon button"); under it, a line saying what
    // the run brings, written once per run on the server (_deploySummary).
    const reloadable = live && !_broadcastingHere();
    const summaryKey = commits.map(c => c.hash).filter(h => /^[0-9a-f]{40}$/.test(h || '')).sort().join(',');
    if (el.dataset.summaryKey !== summaryKey) {
        delete el.dataset.summary; el.dataset.summaryKey = summaryKey;
    }
    const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const top = make('div', 'chat-deploy-top');
    const toggle = make(shortOnly ? 'div' : 'button', 'chat-deploy-h');
    if (!shortOnly) { toggle.type = 'button'; toggle.setAttribute('aria-expanded', String(!!wasExpanded)); }
    const title = shortOnly ? 'Updates shipped' : commits.length + ' update' + (commits.length === 1 ? '' : 's') + ' shipped';
    const clock = make('span', 'chat-deploy-t', range + (deploys > 1 ? ' · ' + deploys + ' deploys' : '')); clock.title = last.toLocaleString();
    toggle.append(make('b', '', '🚀 ' + title), clock); top.append(toggle);
    if (reloadable) { const reload = _chatActionBtn('chat-deploy-reload','fa-rotate-right','Reload'); reload.append(make('span','','Reload')); top.append(reload); }
    const desc = make('p','chat-deploy-d', el.dataset.summary || ''); desc.hidden = !el.dataset.summary;
    const list = make('ul');
    commits.forEach((c,i) => {
        const li = make('li'); li.classList.toggle('is-hidden',i>=SHOW); li.classList.toggle('is-fresh',fresh.has(c.hash));
        if (/^[0-9a-f]{40}$/.test(c.hash || '')) { const a=make('a','',c.short || String(c.hash).slice(0,7)); a.href='https://github.com/OpenVibers/OpenVibe.Live/commit/'+c.hash; a.target='_blank'; a.rel='noopener'; li.append(a); }
        else li.append(make('i'));
        li.append(make('span','',c.subject)); list.append(li);
    });
    const foot = make('div','chat-deploy-f');
    if (rest > 0) { const more=make('button','chat-deploy-more',wasOpen?'Show fewer':'and '+rest+' more'); more.type='button'; more.setAttribute('aria-expanded',String(!!wasOpen)); foot.append(more); }
    const links=make('span','chat-deploy-a'); const notes=make('a','','Patch notes'); notes.href='/updates'; notes.target='_blank'; notes.rel='noopener'; links.append(notes); foot.append(links);
    if (shortOnly) el.replaceChildren(top);
    else el.replaceChildren(top,desc,list,foot);
    _chatRowReply(el,_chatEventReply('chat', data.id, title, '/updates', '🚀'));
    for (const alias of data.ids || []) _chatReplyAlias(el,_chatEventReply('chat', alias, title, '/updates','🚀'));
    if (id) el.dataset.msgId = id;
    if (!shortOnly) _deploySummary(el, commits);
    if (wasOpen) el.classList.add('is-open');
    el.classList.toggle('is-collapsed', !shortOnly && !wasExpanded);
    const head = el.querySelector('.chat-deploy-h');
    if (!shortOnly) head.addEventListener('click', () => { const open = el.classList.toggle('is-collapsed') === false; head.setAttribute('aria-expanded', String(open)); });
    const more = el.querySelector('.chat-deploy-more');
    if (more) more.addEventListener('click', () => { const open = el.classList.toggle('is-open'); more.textContent = open ? 'Show fewer' : 'and ' + rest + ' more'; more.setAttribute('aria-expanded', String(open)); });
    const reload = el.querySelector('.chat-deploy-reload');
    if (reload) reload.addEventListener('click', () => {
        // Reloading the broadcast page ends a stream sent from this browser (the owner lost one that way, 10-16).
        if (_broadcastingHere()) { if (typeof toast === 'function') toast('Reloading would end your stream. Reload after you end it.', 'info'); return; }
        location.href = location.pathname + '?_=' + Date.now();
    });
    // A live update moves the card to the end (it IS the newest message); history keeps its position.
    if (!opts.detached && (!el.isConnected || (live && !redraw))) container.appendChild(el);
    if (!opts.detached && !opts.container) { scrollChat(); if (live && !redraw && _chatUserScrolledUp) _onNewChatMessageWhileScrolledUp(); }
    return el;
}
/**
 * What a run of deploys brings, in a line (12-15, the owner: "have a brief description based on the data which updates
 * as more of them combine together and it leverages free ai usage or extremely cheap methods only"): the server writes
 * it once per set of commits with the cheapest model and keeps it (server/chat/deploy-summary.js); the page asks once
 * per set and remembers the answer for the visit.
 */
const _deploySummaries = new Map();   // the commits' key → Promise of a line or ''
function _deploySummary(el, commits) {
    const hashes = commits.map((c) => c.hash).filter((h) => /^[0-9a-f]{40}$/.test(h || ''));
    if (!hashes.length) return;
    const key = hashes.slice().sort().join(',');
    if (el.dataset.summaryKey === key && el.dataset.summary) return;
    if (!_deploySummaries.has(key)) {
        _deploySummaries.set(key, fetch(`/api/updates/summary?c=${hashes.slice(0, 40).map((h) => h.slice(0, 12)).join(',')}`, { credentials: 'same-origin' })
            .then((r) => (r.ok ? r.json() : null)).then((d) => (d && typeof d.summary === 'string' ? d.summary : '')).catch(() => ''));
    }
    _deploySummaries.get(key).then((line) => {
        if (!line || !el.isConnected || el.dataset.summaryKey !== key) return;
        el.dataset.summaryKey = key; el.dataset.summary = line;
        const p = el.querySelector('.chat-deploy-d');
        if (p) { p.textContent = line; p.hidden = false; }
    });
}
/**
 * Commits that only touched test, script, docs, workflow or lockfile files. The release event keeps every commit with
 * no file lists, so the page asks Live (GET /api/updates/held, server/chat/deploy-summary.js) and leaves those off every
 * deploy surface. Until the answer comes the title rule alone decides; when it names one, the cards and plain rows
 * already drawn are redrawn without it (_deployRedraw). A failed ask leaves the title rule.
 */
const _deployFiles = { held: new Set(), asked: new Set(), pending: new Set(), flight: null, rows: new Map() };
/** The commits a deploy surface shows: the shared visitor-news rule, without the workshop-only ones Live named. */
function _deployVisible(commits) {
    if (typeof OpenVibeDeployNews === 'undefined') return [];
    const list = (Array.isArray(commits) ? commits : []).filter(c => !(c && c.hash && _deployFiles.held.has(c.hash)));
    _deployAskFiles(list);
    return OpenVibeDeployNews.visibleCommits(list);
}
/** Ask Live about commits not asked yet (40 a request); resolves once every ask so far is answered. */
function _deployAskFiles(commits) {
    const f = _deployFiles;
    for (const c of Array.isArray(commits) ? commits : []) {
        if (c && /^[0-9a-f]{40}$/.test(c.hash || '') && !f.asked.has(c.hash)) { f.asked.add(c.hash); f.pending.add(c.hash); }
    }
    if (f.flight || !f.pending.size) return f.flight || Promise.resolve();
    f.flight = (async () => {
        while (f.pending.size) {
            const batch = [...f.pending].slice(0, 40);
            batch.forEach(h => f.pending.delete(h));
            const r = typeof fetch !== 'function' ? null : await fetch(`/api/updates/held?c=${batch.map(h => h.slice(0, 12)).join(',')}`, { credentials: 'same-origin',
                signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined })   // a live card waits on this
                .then(x => (x.ok ? x.json() : null)).catch(() => null);
            let named = false;
            for (const h of (r && Array.isArray(r.held) ? r.held : [])) if (batch.includes(h) && !f.held.has(h)) { f.held.add(h); named = true; }
            if (named) { try { _deployRedraw(); } catch { /* a surface went away */ } }
        }
    })().catch(() => {}).finally(() => { f.flight = null; if (f.pending.size) _deployAskFiles([]); });
    return f.flight;
}
/** Draw again what is on screen once Live has named workshop-only commits: the cards, the plain rows, the widget's buffer. */
function _deployRedraw() {
    const { messages: container } = getChatEl();
    if (container) for (const el of [...container.querySelectorAll('.chat-deploy[data-deploy-id]')]) if (el._ovDeploy) renderDeployCard(el._ovDeploy, { redraw: true });
    const widget = document.getElementById('fcw-messages');
    if (widget && widget !== container) for (const el of widget.querySelectorAll?.('.chat-deploy[data-deploy-id]') || []) if (el._ovDeploy) renderDeployCard(el._ovDeploy, { redraw:true, container:widget });
    for (const [id, m] of [..._deployFiles.rows]) {
        const shown = _deployRowForSurface(m);
        for (const el of [...document.querySelectorAll(`.chat-msg[data-msg-id="${CSS.escape(id)}"]:not(.chat-deploy)`)]) {
            const text = el.querySelector('.chat-text');
            if (!text || !/^🚀/.test(text.textContent.trim())) continue;   // only the notice's own line
            if (!shown) el.remove();
            else text.textContent = shown.message;
        }
    }
    if (Array.isArray(_fcwHistoryBuffer)) {
        _fcwHistoryBuffer = _fcwHistoryBuffer.map(b => (b && b.id != null && _deployFiles.rows.has(String(b.id)) ? _deployRowForSurface(_deployFiles.rows.get(String(b.id))) : b)).filter(Boolean);
    }
}
/** Is this browser sending a live stream (the broadcast page's camera or screen)? Then nothing here may reload it. */
function _broadcastingHere() {
    try { return typeof broadcastState !== 'undefined' && [...broadcastState.streams.values()].some((s) => s && s.localStream); } catch { return false; }
}
/** Old rows were prose: "🚀 Server restarted (abc1234) — a · b · c (2m ago)". Pull the subjects back out. */
function _legacyDeploy(m) {
    const t = String(m.message || '');
    if (!/^🚀\s*Server restarted/.test(t)) return null;
    const body = t.replace(/^🚀\s*Server restarted\s*(\([^)]*\)\s*)?—\s*/, '').replace(/\s*\((just now|\d+[mhd] ago)\)\s*$/, '');
    const short = (/\(([0-9a-f]{6,12})\)/.exec(t) || [])[1] || '';
    return body.split(' · ').map(x => x.trim()).filter(Boolean).map((subject, i) => ({ subject, short: i === 0 ? short : '', hash: '' }));
}
/** A deploy notice for history rows: structured rows as they are, consecutive legacy rows folded into one. */
function _deployFromRow(m) {
    let meta = null; try { meta = typeof m.metadata === 'string' ? JSON.parse(m.metadata) : m.metadata; } catch { meta = null; }
    if (meta && meta.kind === 'deploy') return { id: m.id, commits: meta.commits, deploys: meta.deploys, first_at: meta.first_at, updated_at: meta.updated_at };
    const legacy = _legacyDeploy(m);
    return legacy ? { id: m.id ?? null, legacy: true, commits: legacy, deploys: 1, first_at: m.timestamp || m.created_at, updated_at: m.timestamp || m.created_at } : null;
}
/**
 * A stored deploy notice as a plain chat line (the floating widget, the cross feed, a live system row) may draw it.
 * Chat keeps the unfiltered subjects as text, so those surfaces must not print `message`: null when the notice has no
 * visitor news (also when the news helper did not load), else a copy whose text lists only the visitor news. Any other
 * row comes back as it is.
 */
function _deployRowForSurface(m) {
    if (!m || m.message_type !== 'system') return m;
    const d = _deployFromRow(m);
    if (!d) return m;
    if (m.id != null) {   // kept (the newest 200) so a later answer from Live can redraw it
        _deployFiles.rows.delete(String(m.id)); _deployFiles.rows.set(String(m.id), m);
        if (_deployFiles.rows.size > 200) _deployFiles.rows.delete(_deployFiles.rows.keys().next().value);
    }
    const shown = _deployVisible(d.commits);
    if (!shown.length) return null;
    const text = `🚀 ${shown.length} update${shown.length === 1 ? '' : 's'} shipped: ${shown.slice(0, 3).map(c => c.subject).join(' · ')}${shown.length > 3 ? ` · and ${shown.length - 3} more` : ''}`;
    const copy = { ...m, message: text };
    if ('text' in copy) copy.text = text;
    if (_chatSocketRows.has(m)) _chatSocketRows.add(copy);
    return copy;
}
function _foldDeployRows(msgs) {
    const out = [];
    for (const m of msgs) {
        const d = m.message_type === 'system' ? _deployFromRow(m) : null;
        if (d && !_deployVisible(d.commits).length) continue;
        const prev = out[out.length - 1];
        if (d && prev && prev.__deploy) {
            // Newest first inside the card; each subject once.
            prev.__deploy.commits = d.commits.concat(prev.__deploy.commits);
            prev.__deploy.deploys += d.deploys || 1;
            prev.__deploy.updated_at = d.updated_at;
            if (d.id != null) { prev.__deploy.ids = [...(prev.__deploy.ids || []), prev.__deploy.id].filter(x => x != null); prev.__deploy.id = d.id; }
        } else out.push(d ? { __deploy: d } : m);
    }
    return out;
}

function addDonationMessage(msg) {
    const { messages: container } = getChatEl();
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'chat-msg donation';
    _chatMarkRow(el, msg, _chatActiveScope());

    const donorName = esc(msg.username || msg.from || 'Anonymous');
    const donorAttrs = chatNameAttrs(msg, msg.core_username || null);
    // A supporter can hide the amount (Tips privacy.hide_amount): the amount arrives as null and the line says "sent a tip".
    const hidden = msg.amount == null;
    const amount = hidden ? 0 : Math.round(msg.amount || 0);
    const did = hidden ? 'sent a tip' : `donated <strong>${window.ovVibes.text(amount)} Vibes</strong>`;
    const rawDonText = msg.message || '';
    const text = rawDonText ? `: ${(typeof parseEmotes === 'function') ? parseEmotes(rawDonText) : esc(rawDonText)}` : '';

    el.innerHTML = `<i class="fa-solid fa-coins" style="color:var(--accent)"></i> <strong${donorAttrs}>${donorName}</strong> ${did}${text}`;
    _chatRowReply(el, _chatEventReply('chat', msg.id, String(msg.username || msg.from || 'Anonymous') + ' sent a tip', null, '♥'));

    container.appendChild(el);
    _chatHoldNotice({ node: el });
    scrollChat();
    if (_chatUserScrolledUp) _onNewChatMessageWhileScrolledUp();
    queueFullscreenChatEntry({
        kind: 'donation',
        html: `<div class="fullscreen-chat-meta"><span class="fullscreen-chat-user"${donorAttrs} data-user-id="${esc(String(msg.user_id || ''))}" style="color:var(--accent)"><i class="fa-solid fa-coins"></i> ${donorName}</span></div><div class="fullscreen-chat-text">${did}${text}</div>`,
    });

    // TTS for donations (never replay audio for a history/catch-up row)
    if (!_loadingHistory && document.getElementById('tts-checkbox')?.checked) {
        speakTTS(`${donorName} ${hidden ? 'sent a tip' : `donated ${window.ovVibes.text(amount)} Vibes`}. ${msg.message || ''}`);
    }
}

// Flashy animated "donation goal reached" celebration card (with the streamer's goal
// image/video if set). Persisted to history so late-joiners see it too.
function addDonationGoalMessage(msg) {
    const { messages: container } = getChatEl();
    if (!container) return;
    const g = msg.goal || {};
    const by = esc(msg.by || 'the community');
    const title = esc(g.title || 'Goal');
    const target = (g.target_amount != null && g.target_amount !== '') ? `${window.ovVibes.text(g.target_amount)} Vibes` : '';
    const media = g.image_url
        ? (g.media_type === 'video'
            ? `<video class="cgr-media" src="${esc(g.image_url)}" muted loop autoplay playsinline></video>`
            : `<img class="cgr-media" src="${esc(g.image_url)}" alt="">`)
        : (typeof goalArtHTML === 'function' ? goalArtHTML(g, 'cgr-media') : '');
    const el = document.createElement('div');
    el.className = 'chat-msg goal-reached-msg';
    _chatMarkRow(el, msg, _chatActiveScope());
    el.innerHTML = `
        <div class="cgr-card">
            <div class="cgr-shine"></div>
            ${media}
            <div class="cgr-inner">
                <div class="cgr-badge"><i class="fa-solid fa-trophy"></i> GOAL REACHED!</div>
                <div class="cgr-title">${title}</div>
                <div class="cgr-sub">${target ? target + ' raised — ' : ''}thanks to ${by}!</div>
            </div>
        </div>`;
    container.appendChild(el);
    _chatHoldNotice({ node: el });
    _chatRowReply(el, _chatEventReply('chat', msg.id, 'Goal reached: ' + (g.title || 'Goal'), null, '★'));
    try { spawnChatParticles(el.querySelector('.cgr-card') || el, '🎉🎊✨💰⭐'); } catch { /* */ }
    scrollChat();
    if (_chatUserScrolledUp) _onNewChatMessageWhileScrolledUp();
    queueFullscreenChatEntry({
        kind: 'goal-reached',
        html: `<div class="fullscreen-chat-text">🎉 <strong>Goal reached:</strong> ${title}${target ? ' (' + target + ')' : ''} — thanks to ${by}!</div>`,
    });
    if (!_loadingHistory && document.getElementById('tts-checkbox')?.checked) {
        speakTTS(`Donation goal reached! ${g.title || ''}`);
    }
}

/* ── Slow Mode Indicator ───────────────────────────────────── */
function getOrCreateSlowModeBanner(inputArea) {
    let banner = inputArea.querySelector('.chat-slowmode-banner');
    if (!banner) {
        banner = document.createElement('div');
        banner.className = 'chat-slowmode-banner';
        banner.innerHTML = `
            <div class="chat-slowmode-info">
                <i class="fa-solid fa-clock"></i>
                <span class="chat-slowmode-label">Slow mode</span>
                <span class="chat-slowmode-duration"></span>
            </div>
            <div class="chat-slowmode-bar"><div class="chat-slowmode-fill"></div></div>
        `;
        // Insert before the input row
        const row = inputArea.querySelector('.chat-input-row');
        if (row) inputArea.insertBefore(banner, row);
        else inputArea.prepend(banner);
    }
    return banner;
}

function updateSlowModeIndicator() {
    document.querySelectorAll('.chat-input-area').forEach(area => {
        const banner = getOrCreateSlowModeBanner(area);
        if (chatSlowModeSeconds > 0) {
            banner.style.display = '';
            banner.querySelector('.chat-slowmode-duration').textContent = `${chatSlowModeSeconds}s`;
        } else {
            banner.style.display = 'none';
            // Clear any active cooldown
            clearSlowModeCooldown();
        }
    });
}

function startSlowModeCooldown() {
    if (chatSlowModeSeconds <= 0) return;
    chatSlowModeCooldownEnd = Date.now() + chatSlowModeSeconds * 1000;

    // Disable send buttons and update all banners
    document.querySelectorAll('.chat-input-area').forEach(area => {
        const banner = getOrCreateSlowModeBanner(area);
        banner.classList.add('cooldown');
        const fill = banner.querySelector('.chat-slowmode-fill');
        if (fill) {
            fill.style.transition = 'none';
            fill.style.width = '100%';
            // Force reflow then animate
            fill.offsetHeight; // eslint-disable-line no-unused-expressions
            fill.style.transition = `width ${chatSlowModeSeconds}s linear`;
            fill.style.width = '0%';
        }
        const sendBtn = area.querySelector('.chat-send-btn');
        if (sendBtn) sendBtn.classList.add('disabled');
    });

    // Countdown tick
    if (chatSlowModeCooldownTimer) clearInterval(chatSlowModeCooldownTimer);
    chatSlowModeCooldownTimer = setInterval(() => {
        const remaining = Math.max(0, Math.ceil((chatSlowModeCooldownEnd - Date.now()) / 1000));
        document.querySelectorAll('.chat-slowmode-banner.cooldown .chat-slowmode-duration').forEach(el => {
            el.textContent = remaining > 0 ? `${remaining}s` : `${chatSlowModeSeconds}s`;
        });
        if (remaining <= 0) {
            clearSlowModeCooldown();
        }
    }, 250);
}

function clearSlowModeCooldown() {
    if (chatSlowModeCooldownTimer) { clearInterval(chatSlowModeCooldownTimer); chatSlowModeCooldownTimer = null; }
    chatSlowModeCooldownEnd = 0;
    document.querySelectorAll('.chat-input-area').forEach(area => {
        const banner = area.querySelector('.chat-slowmode-banner');
        if (banner) {
            banner.classList.remove('cooldown');
            const dur = banner.querySelector('.chat-slowmode-duration');
            if (dur && chatSlowModeSeconds > 0) dur.textContent = `${chatSlowModeSeconds}s`;
            const fill = banner.querySelector('.chat-slowmode-fill');
            if (fill) { fill.style.transition = 'none'; fill.style.width = '0%'; }
        }
        const sendBtn = area.querySelector('.chat-send-btn');
        if (sendBtn) sendBtn.classList.remove('disabled');
    });
}

/* ── Send ──────────────────────────────────────────────────────── */

// ── Message history (up/down arrow recall) ───────────────────
const _chatMsgHistory = [];
let _chatHistoryIndex = -1;
let _chatHistoryDraft = '';
const CHAT_HISTORY_MAX = 50;
const CHAT_TEXTAREA_MAX_LINES = 4;

function normalizeSlurPatternText(input) {
    const map = {
        '0': 'o', '1': 'i', '2': 'z', '3': 'e', '4': 'a',
        '5': 's', '6': 'g', '7': 't', '8': 'b', '9': 'g',
        '@': 'a', '$': 's', '!': 'i', '|': 'i', '+': 't',
    };
    const lower = String(input || '').toLowerCase();
    const mapped = lower.split('').map((ch) => map[ch] || ch).join('');
    const ascii = mapped.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    return ascii.replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function sendChat(overrideInput = null) {
    const input = overrideInput || getChatEl().input;
    if (!input) return;
    let text = input.value.trim();
    if (_chatEditing) { _saveChatEdit(input, text); return; }
    if (!text) return;

    // TTS-off toggle: when the TTS button for this chat surface is OFF, prepend a
    // "." so the message is skipped by the TTS pipeline (server + all clients).
    // Users can also type "." manually for the same effect.
    // (Skip commands/sounds like "!clip" or "/tts" — only plain chat text is TTS'd.)
    const _ttsBtn = input.closest('.chat-input-area, .pc-input-area')?.querySelector('.chat-tts-toggle');
    if (_ttsBtn && !_ttsBtn.classList.contains('tts-active') && !/^[.!/]/.test(text)) {
        text = '.' + text;
    }

    // WS down (Chat restarting): the message stays in the box until the socket is back. It is never
    // re-routed to another room (the REST send is a bot API, not a browser fallback).
    if (!chatWs || chatWs.readyState !== WebSocket.OPEN) {
        addSystemMessage('Chat is reconnecting. Your message is still in the box: send it again in a moment.');
        return;
    }

    // Client-side cooldown enforcement
    if (chatSlowModeCooldownEnd > Date.now()) {
        const remaining = Math.ceil((chatSlowModeCooldownEnd - Date.now()) / 1000);
        addSystemMessage(`Slow mode: wait ${remaining}s`);
        return;
    }

    // Save to message history
    if (_chatMsgHistory[0] !== text) {
        _chatMsgHistory.unshift(text);
        if (_chatMsgHistory.length > CHAT_HISTORY_MAX) _chatMsgHistory.pop();
    }
    _chatHistoryIndex = -1;
    _chatHistoryDraft = '';

    const msg = {
        type: 'chat',
        message: text,
        streamId: chatStreamId,
    };

    const autoDeleteMinutes = normalizeChatAutoDeleteMinutes(chatSettings.autoDeleteMinutes);
    if (autoDeleteMinutes >= (chatSelfDeletePolicy.minMinutes || CHAT_SELF_DELETE_MINUTES) && canUseViewerAutoDeleteHere()) {
        msg.auto_delete_minutes = autoDeleteMinutes;
    }

    const reply = !_chatReplyTo?.widget ? _chatReplyTo : null;
    const replyLimit = input.id !== 'pc-input' && input.maxLength > 0 ? input.maxLength : _channelChatLimits.max_message_length;
    _chatAttachReply(msg, reply, chatWs._replyRefSupported === true, replyLimit);

    // Tag message with voice channel ID if in voice call chat mode
    if (chatMode === 'voice' && typeof callState !== 'undefined' && callState.joined && callState.channelId) {
        msg.voiceChannelId = callState.channelId;
    }

    chatWs.send(JSON.stringify(msg));

    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    _autoResizeTextarea(input);
    // Back to the box with a mouse, or when it had focus; a phone's keyboard is not raised by sending (12-14: emotes from
    // the menu, then Send, with no keyboard at all).
    let touch = false; try { touch = window.matchMedia('(pointer: coarse)').matches; } catch { /* a mouse */ }
    if (!touch || document.activeElement === input) input.focus();
    if (reply) clearChatReply();
    if (input.id === 'fullscreen-chat-input') markFullscreenChatActivity();
    startSlowModeCooldown();
}

/* ── Reply-to helpers ─────────────────────────────────────────── */

/**
 * Set the reply target — shows the reply bar above the chat input.
 */
function setChatReply(replyData, row = null) {
    if (_chatEditing) clearChatEdit();
    if (_chatReplyTo) clearChatReply();
    const widget = !!row?.closest('#fcw-messages');
    replyData = { ...replyData, widget };
    _chatReplyTo = replyData;
    // Pane and popout mirror the room; the floating composer sends to global.
    const event = replyData.ref || replyData.localEvent;
    const name = event ? (replyData.glyph || '↪') + ' ' + (replyData.ref?.title || replyData.title) : chatPersonLabel(replyData);
    const snippet = event ? '' : _spoilFree(replyData.message || '');
    document.querySelectorAll(widget ? '.fcw-input-area' : '.chat-input-area:not(.fcw-input-area), .pc-input-area:not(.fcw-input-area)').forEach(area => {
        // The shared box says it inside itself, joined to it, with its own × (ask 371, 11-13: "more connected to the
        // actual composer"); clearing it there clears the reply here.
        const ovc = area.querySelector('form.ovc-v2')?.__ovc;
        if (ovc && typeof ovc.reply === 'function') {
            ovc.reply({ name, text: snippet, data: replyData, onClear: () => { if (_chatReplyTo === replyData) clearChatReply(); } });
            return;
        }
        let bar = area.querySelector('.chat-reply-bar:not(.chat-edit-bar)');
        if (!bar) {
            bar = document.createElement('div');
            bar.className = 'chat-reply-bar';
            // Insert before the chat-input-row
            const inputRow = area.querySelector('.chat-input-row');
            if (inputRow) {
                area.insertBefore(bar, inputRow);
            } else {
                area.prepend(bar);
            }
        }
        const content = document.createElement('div'); content.className = 'chat-reply-bar-content';
        const label = document.createElement('strong'); label.textContent = name;
        const quote = document.createElement('span'); quote.className = 'chat-reply-bar-snippet'; quote.textContent = snippet;
        content.append(document.createTextNode('Replying to '), label, quote);
        const close = _chatActionBtn('chat-reply-bar-close', 'fa-xmark', 'Cancel reply'); close.addEventListener('click', clearChatReply);
        bar.replaceChildren(content, close);
        bar.style.display = '';
    });
    // Focus the relevant input
    const input = row?.closest('#fcw-messages') ? document.getElementById('fcw-chat-input') : getChatEl().input;
    if (input) input.focus();
}

/**
 * Clear the reply target — hides the reply bar.
 */
function clearChatReply() {
    const was = _chatReplyTo;
    _chatReplyTo = null;
    if (was) document.querySelectorAll('.chat-input-area form.ovc-v2, .pc-input-area form.ovc-v2, .fcw-input-area form.ovc-v2').forEach(f => { if (f.__ovc && f.classList.contains('is-replying')) f.__ovc.clearBar(); });
    document.querySelectorAll('.chat-reply-bar:not(.chat-edit-bar)').forEach(bar => {
        bar.style.display = 'none';
    });
}

/* ── Editing your own message, in the chat box ───────────────────── */

/** The box takes the message's words and a bar says so: Enter saves, Escape (or ×) puts back what was in the box. */
function setChatEdit(row) {
    if (!row || !row._ovMsg) return;
    if (_chatReplyTo) clearChatReply();
    const input = getChatEl().input;
    if (!input) return;
    const raw = String(row._ovRaw || '');
    const muted = raw.trimStart().startsWith('.');
    if (!_chatEditing) _chatEditing = { draft: input.value };
    Object.assign(_chatEditing, { id: row._ovMsg.id, muted });
    document.querySelectorAll('.chat-msg.is-editing').forEach((r) => r.classList.remove('is-editing'));
    row.classList.add('is-editing');
    document.querySelectorAll('.chat-input-area').forEach((area) => {
        let bar = area.querySelector('.chat-edit-bar');
        if (!bar) {
            bar = document.createElement('div');
            bar.className = 'chat-reply-bar chat-edit-bar';
            const inputRow = area.querySelector('.chat-input-row');
            if (inputRow) area.insertBefore(bar, inputRow); else area.prepend(bar);
            const content = document.createElement('div'); content.className = 'chat-reply-bar-content';
            content.innerHTML = '<i class="fa-solid fa-pen" aria-hidden="true"></i> <strong>Editing your message</strong><span class="chat-reply-bar-snippet">Enter saves · Esc cancels</span>';
            const close = document.createElement('button');
            close.type = 'button'; close.className = 'chat-reply-bar-close'; close.title = 'Stop editing'; close.setAttribute('aria-label', 'Stop editing');
            close.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
            close.addEventListener('click', () => clearChatEdit());
            bar.append(content, close);
        }
        bar.style.display = '';
        area.classList.add('is-editing');
    });
    input.value = muted ? raw.replace(/^\s*\.\s?/, '') : raw;
    _autoResizeTextarea(input);
    input.focus();
    requestAnimationFrame(() => { input.selectionStart = input.selectionEnd = input.value.length; });
}

function clearChatEdit({ keepText = false } = {}) {
    const was = _chatEditing;
    _chatEditing = null;
    document.querySelectorAll('.chat-edit-bar').forEach((bar) => { bar.style.display = 'none'; });
    document.querySelectorAll('.chat-input-area.is-editing').forEach((a) => a.classList.remove('is-editing'));
    document.querySelectorAll('.chat-msg.is-editing').forEach((r) => r.classList.remove('is-editing'));
    const input = getChatEl().input;
    if (input && was && !keepText) { input.value = was.draft || ''; _autoResizeTextarea(input); }
}


/* Delete one of your own messages (12-13: a line sent to Global chat could not be taken back, only a whole history).
   Asks once on the button itself (a second press within four seconds deletes), then OpenVibe.Chat's
   DELETE /api/chat/messages/:id; the line goes at once here and, through delete-messages, everywhere else. */
function _chatDeleteOwn(row, btn) {
    const id = row._ovMsg && row._ovMsg.id;
    if (!id) return;
    if (!btn.classList.contains('is-confirming')) {
        btn.classList.add('is-confirming');
        btn.setAttribute('aria-label', 'Press again to delete your message');
        btn.title = 'Press again to delete your message';
        clearTimeout(btn._ovConfirm);
        btn._ovConfirm = setTimeout(() => { btn.classList.remove('is-confirming'); btn.setAttribute('aria-label', 'Delete your message'); btn.title = 'Delete your message'; }, 4000);
        return;
    }
    clearTimeout(btn._ovConfirm);
    btn.disabled = true;
    fetch(`/api/chat/messages/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'include' })
        .then((r) => r.json().catch(() => ({})).then((b) => ({ ok: r.ok, b })))
        .then(({ ok, b }) => {
            if (!ok) { btn.disabled = false; btn.classList.remove('is-confirming'); toast(b.error || 'Your message could not be deleted', 'error'); return; }
            document.querySelectorAll(`.chat-msg[data-msg-id="${CSS.escape(String(id))}"]`).forEach((el) => el.remove());
        })
        .catch(() => { btn.disabled = false; btn.classList.remove('is-confirming'); toast('Your message could not be deleted. Check your connection.', 'error'); });
}

function _saveChatEdit(input, text) {
    const ed = _chatEditing;
    if (!ed || ed.saving) return;   // one save at a time: the shared composer and Live's own Enter both hear the key
    if (!text) { addSystemMessage('A message can\'t be empty. To take it back, delete it from its menu.'); return; }
    const body = ed.muted && !text.startsWith('.') ? '.' + text : text;
    ed.saving = true;
    input.disabled = true;
    fetch(`/api/chat/messages/${encodeURIComponent(ed.id)}`, { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: body }) })
        .then(async (r) => {
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw Error(data.error || 'Could not change that message');
            _applyChatEdited({ id: ed.id, message: data.message });
            clearChatEdit();
        })
        .catch((err) => addSystemMessage(err.message))
        .finally(() => { ed.saving = false; input.disabled = false; input.focus(); });
}

/**
 * Scroll to and highlight the message being replied to.
 */
function scrollToReplyTarget(headerEl) {
    const eventId = headerEl?.dataset?.replyEvent;
    const targetId = headerEl?.dataset?.replyTarget;
    const pane = headerEl.closest('.chat-messages, #pc-msgs, #fcw-messages, #global-chat-messages') || getChatEl().messages;
    let target = null;
    if (eventId && pane) {
        target = pane.querySelector('[data-reply-event-id="' + CSS.escape(eventId) + '"]');
        if (!target) target = [...pane.querySelectorAll('.chat-msg-hoverable')].find(row => row._ovReplyAliases?.has(eventId));
        if (target?.closest('.chat-stream-ev') && chatSettings.showStreamEvents === false) target = null;
    } else if (targetId && pane) target = pane.querySelector('.chat-msg[data-msg-id="' + CSS.escape(targetId) + '"]:not(.chat-msg-deleted)');
    if (target && !target.classList.contains('chat-msg-deleted')) {
        const fold = target.closest('details.chat-event-fold'); if (fold) fold.open = true;
        target.scrollIntoView({ behavior: document.documentElement.dataset.ovMotion === 'off' ? 'instant' : 'smooth', block: 'center' });
        target.classList.add('chat-msg-reply-flash');
        setTimeout(() => target.classList.remove('chat-msg-reply-flash'), 1500);
    } else if (eventId) {
        const url = _chatReplyUrl(headerEl.dataset.replyUrl);
        if (url) window.open(url, '_blank', 'noopener,noreferrer');
    }
}
/**
 * Auto-resize a chat textarea to fit content, up to max lines.
 */
function _autoResizeTextarea(el) {
    if (!el || el.tagName !== 'TEXTAREA') return;
    // 2026-11-28: setting the height to auto lays the whole page out again (a phone's live channel page: ~40 ms per key
    // at 4x CPU, half of each keystroke). While the words still fit and nothing was taken away, there is nothing to measure.
    const len = el.value.length, before = el._ovLen || 0;
    el._ovLen = len;
    if (len >= before && el.style.height && el.scrollHeight <= el.clientHeight) return;
    el.style.height = 'auto';
    // Clamp to max-height set in CSS (~120px = 5 lines)
    el.style.height = Math.min(el.scrollHeight, 120) + 'px';
    // Toggle overflow once content exceeds max
    el.style.overflowY = el.scrollHeight > 120 ? 'auto' : 'hidden';
}

/**
 * Handle keydown for chat textareas:
 *  - Enter (no shift) = send
 *  - Shift+Enter = newline (up to max lines)
 *  - ArrowUp/Down = message history
 */
function _chatTextareaKeydown(e) {
    const el = e.target;
    const isFcw = el.id === 'fcw-chat-input';
    const isFullscreen = el.id === 'fullscreen-chat-input';

    if (e.key === 'Enter' && !e.shiftKey) {
        // Let autocomplete handle Enter when its menu is open
        if (typeof acIsActive === 'function' && acIsActive()) return;
        e.preventDefault();
        if (isFcw) fcwSendChat();
        else if (isFullscreen) sendChat(el);
        else sendChat();
        return;
    }

    // Escape: stop editing, or clear the reply
    if (e.key === 'Escape' && _chatEditing) {
        clearChatEdit();
        e.preventDefault();
        return;
    }
    if (e.key === 'Escape' && _chatReplyTo) {
        clearChatReply();
        e.preventDefault();
        return;
    }

    // Shift+Enter: allow newline but enforce line limit
    if (e.key === 'Enter' && e.shiftKey) {
        const lines = (el.value.substring(0, el.selectionStart).match(/\n/g) || []).length + 1;
        if (lines >= CHAT_TEXTAREA_MAX_LINES) {
            e.preventDefault();
            return;
        }
        // Let the newline insert, then resize
        requestAnimationFrame(() => _autoResizeTextarea(el));
        return;
    }

    // Arrow Up — recall older messages
    if (e.key === 'ArrowUp' && el.selectionStart === 0 && !e.shiftKey) {
        if (_chatMsgHistory.length === 0) return;
        if (_chatHistoryIndex === -1) _chatHistoryDraft = el.value;
        if (_chatHistoryIndex < _chatMsgHistory.length - 1) {
            _chatHistoryIndex++;
            el.value = _chatMsgHistory[_chatHistoryIndex];
            _autoResizeTextarea(el);
            requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = el.value.length; });
            e.preventDefault();
        }
        return;
    }

    // Arrow Down — recall newer messages
    if (e.key === 'ArrowDown' && el.selectionEnd === el.value.length && !e.shiftKey) {
        if (_chatHistoryIndex > 0) {
            _chatHistoryIndex--;
            el.value = _chatMsgHistory[_chatHistoryIndex];
            _autoResizeTextarea(el);
            requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = el.value.length; });
            e.preventDefault();
        } else if (_chatHistoryIndex === 0) {
            _chatHistoryIndex = -1;
            el.value = _chatHistoryDraft;
            _autoResizeTextarea(el);
            requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = el.value.length; });
            e.preventDefault();
        }
        return;
    }
}

// Attach handlers to all chat textareas (delegated for dynamic elements too)
document.addEventListener('keydown', (e) => {
    if (e.target.classList.contains('chat-textarea')) _chatTextareaKeydown(e);
}, true);
let _autoResizeTimer = null;
document.addEventListener('input', (e) => {
    if (!e.target.classList.contains('chat-textarea')) return;
    const el = e.target;
    // The shared composer (form.ovc-v2) grows its own box on input; a second resize 40 ms later laid the page out again
    // and pulled the box back to 120 px after the composer had grown it (2026-11-28). style.css caps it at 120 px instead.
    if (el.closest('form.ovc-v2')) return;
    clearTimeout(_autoResizeTimer);
    _autoResizeTimer = setTimeout(() => _autoResizeTextarea(el), 40);
}, true);

/* ── History ──────────────────────────────────────────────────── */
// Cross-stream context populated from the history response.
let chatLiveSlots = [];   // [{managed_stream_id, slug, title, live_session_id}]
let chatChannel = null;   // broadcaster username (for building hop links)
let chatCurrentManagedId = null; // watched slot's managed_stream_id (fallback for badge keying)

// Fetch global/cross-feed history to merge into a stream/channel timeline — only when
// the viewer has "Show Global Chat" (or "Show All Streams") enabled.
async function _fetchGlobalHistoryForMerge() {
    if (!(chatSettings.showGlobalInStream || chatSettings.showAllStreamsInStream)) return [];
    try { const g = await api('/chat/global/history?limit=500'); return g.messages || []; }
    catch { return []; }
}

// Kept for callers outside this file; both go through the same staged, cached path.
async function loadChatHistory(streamId) { if (streamId) return hydrateActiveChatHistory(streamId); }
async function loadChannelChatHistory(userId) { if (userId) return hydrateActiveChatHistory(null); }

function _renderChatHistoryData(data, globalMsgs = []) {
    _chatObserveRemoved(data.messages, _chatActiveScope());
    _chatObserveRemoved(globalMsgs, 'global');
    const msgs = (data.messages || []).filter((m) => _chatKeep(m, _chatActiveScope()));
    chatLiveSlots = data.liveSlots || [];
    chatCurrentManagedId = data.activeManagedId != null ? data.activeManagedId : chatCurrentManagedId;
    chatChannel = data.channel || null;
    renderChatStreamHops();
    // Clear any loading skeleton / stale messages before inserting history
    const { messages: container } = getChatEl();
    if (container) container.innerHTML = '';

    // Merge in global / cross-feed history when the viewer has it enabled — mirrors the
    // live global-feed filter so reloading/going-offline keeps global messages visible.
    const mainIds = new Set(msgs.map(m => _chatId(m.id)).filter(v => v != null));
    const curChan = (data.channel || '').toString().trim().toLowerCase();
    const cross = [];
    const seenCross = new Set();
    for (const g of (globalMsgs || [])) {
        if (!_chatKeep(g, 'global')) continue;
        const shown = _deployRowForSurface(g);   // Chat stores a release notice as unfiltered text
        if (!shown) continue;
        const gid = _chatId(g.id);
        if (gid != null && (mainIds.has(gid) || seenCross.has(gid))) continue;             // already in main or repeated history
        const hasStreamChannel = !!g.stream_channel;
        if (!chatSettings.showAllStreamsInStream && hasStreamChannel) continue;            // pure-global only when "all streams" off
        if (hasStreamChannel && curChan && String(g.stream_channel).trim().toLowerCase() === curChan) continue; // our own channel (already in main)
        if (gid != null) seenCross.add(gid);
        cross.push(shown);
    }

    // Interleave by timestamp so the reloaded timeline reads chronologically.
    const evs = (data.events || []).map((ev) => ({ ev, m: { __streamEvent: ev, timestamp: ev.timestamp } }));
    const combined = msgs.map(m => ({ m, cf: false })).concat(cross.map(m => ({ m, cf: true }))).concat(evs);
    const tOf = (x) => { const d = Date.parse(String(x.m && x.m.timestamp || '').replace(' ', 'T')); return isNaN(d) ? 0 : d; };
    combined.sort((a, b) => tOf(a) - tOf(b));

    for (const it of combined) {
        if (it.ev) { if (_chatKeepEvent(it.ev)) renderStreamEventCard(it.ev, { isGlobal: !!chatSettings.showTimestamps }); continue; }
        if (it.cf) {
            // Global's copy of a go-live / recording / Rundown notice is the same card as the channel's (one per key)
            const ev = _chatEventOf(it.m);
            if (_chatRowAlreadyRendered(container, _chatId(it.m.id), 'global')) continue;
            if (ev) renderChatEventCard(ev, { isGlobal: true, delivery: { msg: it.m, scope: 'global' } });
            else if (container) { const row = _buildCrossfeedEl(it.m); if (row) container.appendChild(row); }
        }
        else _renderHistoryMainMsg(it.m);
    }
}

// Render a single stream/channel history row (donation/goal events render richly).
function _renderHistoryMainMsg(m) {
    if (_chatMessageGone(m)) { _chatObserveRemoved([m], _chatActiveScope()); return; }
    if (!_chatKeep(m, _chatActiveScope()) || _chatRowAlreadyRendered(getChatEl().messages, _chatId(m.id))) return;
    const deploy = m.message_type === 'system' ? _deployFromRow(m) : null;
    if (deploy) { renderDeployCard(deploy); return; }
    // Sound rows persist their rich payload in metadata — rebuild the fields
    // the live renderer expects (audio is never replayed from history).
    if ((m.message_type === 'channel-sound' || m.message_type === 'soundboard') && m.metadata) {
        let meta = null;
        try { meta = typeof m.metadata === 'string' ? JSON.parse(m.metadata) : m.metadata; } catch { meta = null; }
        if (meta && meta.sound && !m.sound) m.sound = meta.sound;
        if (meta && meta.soundboard && !m.soundboard) m.soundboard = meta.soundboard;
    }
    if (m.message_type === 'donation' && m.metadata) {
        let meta = null;
        try { meta = typeof m.metadata === 'string' ? JSON.parse(m.metadata) : m.metadata; } catch { meta = null; }
        if (meta && meta.kind === 'goal-reached') {
            addDonationGoalMessage({ ...m, goal: { title: meta.title, target_amount: meta.target, image_url: meta.image, media_type: meta.media_type }, by: meta.by });
            return;
        }
        if (meta && meta.kind === 'donation') {
            addDonationMessage({ ...m, username: meta.username, amount: meta.amount, message: meta.message, avatar_url: meta.avatar_url, user_id: meta.user_id });
            return;
        }
    }
    addChatMessage({
        ...m,
        username: m.username || m.display_name || `anon${m.user_id || ''}`,
        display_name: m.display_name,
        core_username: m.core_username || null,
        message: m.message,
        message_type: m.message_type,
        sound: m.sound,
        soundboard: m.soundboard,
        metadata: m.metadata,
        role: m.role || 'user',
        color: m.color,
        avatar_url: m.avatar_url,
        profile_color: m.profile_color,
        user_id: m.user_id,
        subject: m.subject || undefined,
        timestamp: m.timestamp,
        reply_to: m.reply_to || null,
        source_platform: m.source_platform || undefined,
        is_ai: m.is_ai === true,
        // Cosmetics (name/particle/hat effects + tag) so history matches live
        nameFX: m.nameFX || undefined,
        particleFX: m.particleFX || undefined,
        hatFX: m.hatFX || undefined,
        badgeFX: m.badgeFX || undefined,
        tag: m.tag || undefined,
        // Source-stream context (for the per-message origin/channel badge)
        stream_id: m.stream_id,
        source_stream_title: m.source_stream_title,
        source_managed_id: m.source_managed_id,
        source_is_live: m.source_is_live,
        source_slug: m.source_slug,
        source_channel: m.source_channel,
        stream_channel: m.stream_channel || m.source_channel || undefined,
    });
}

// Navigate to another of the streamer's live slots (from an origin badge or hop bar).
// True when the user is actively broadcasting via the browser here — navigating
// away (a stream hop) would tear down their live broadcast, so we disable hops.
function _chatHopWouldEndBroadcast() {
    try {
        if (typeof currentPage !== 'undefined' && currentPage === 'broadcast') return true;
        if (typeof broadcastState !== 'undefined' && broadcastState && broadcastState.streams) {
            for (const [, ss] of broadcastState.streams) { if (ss && ss.localStream) return true; }
        }
    } catch { /* */ }
    return false;
}

function hopToStreamSlot(el, ev) {
    // A modified click keeps the anchor's own behaviour (new tab/window).
    if (ev && (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey)) return true;
    if (_chatHopWouldEndBroadcast()) {
        if (typeof toast === 'function') toast("You're live in this tab — stop your broadcast before switching streams", 'info');
        return false;
    }
    const ch = el && el.dataset ? el.dataset.channel : '';
    const ref = el && el.dataset ? el.dataset.ref : '';
    if (!ch || typeof channelPath !== 'function') return true;
    // A live chip is a page change. The SPA router mounted the channel inside /chat (two page shells), so always navigate
    // the document to the channel URL; this also gives middle-click/back the normal page behaviour.
    window.location.assign(channelPath(ch, ref || null));
    return false;
}

// Render a "Also live:" hop bar above the chat when the streamer has other live slots.
function renderChatStreamHops() {
    const { messages } = getChatEl();
    if (!messages || !messages.parentNode) return;
    let bar = document.getElementById('chat-stream-hops');
    // Only the channel's OTHER streams that are live (12-28: "Also live" named the very stream the popout was in, after
    // it came back under a new number: the same slot, an older answer). The popout tells which are live now.
    const liveNow = Array.isArray(window.ovChatLiveStreamIds) ? new Set(window.ovChatLiveStreamIds.map(Number)) : null;
    const seen = new Set();
    const others = (chatLiveSlots || []).filter((s) => {
        if (Number(s.live_session_id) === Number(chatStreamId)) return false;
        if (chatStreamId != null && chatCurrentManagedId != null && Number(s.managed_stream_id) === Number(chatCurrentManagedId)) return false;
        if (liveNow && !liveNow.has(Number(s.live_session_id))) return false;
        if (seen.has(String(s.managed_stream_id))) return false;
        seen.add(String(s.managed_stream_id));
        return true;
    });
    // Hide the hop bar entirely while broadcasting here (hopping would end the stream).
    if (!chatChannel || others.length === 0 || _chatHopWouldEndBroadcast()) {
        if (bar) bar.remove();
        return;
    }
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'chat-stream-hops';
        bar.className = 'chat-stream-hops';
        messages.parentNode.insertBefore(bar, messages);
    }
    bar.innerHTML = `<span class="chat-stream-hops-label"><i class="fa-solid fa-tower-broadcast"></i> Also live:</span> ` +
        others.map(s => {
            const ref = s.slug || s.managed_stream_id;
            return `<button class="chat-stream-hop" data-channel="${esc(chatChannel)}" data-ref="${esc(String(ref))}" onclick="hopToStreamSlot(this)">${esc(s.title || 'Stream')}</button>`;
        }).join('');
}

async function loadGlobalChatHistory() {
    // No single-streamer context in global mode — clear any hop bar.
    chatLiveSlots = [];
    chatChannel = null;
    renderChatStreamHops();
    return hydrateActiveChatHistory(null);
}

function _renderGlobalHistoryMessages(msgs) {
    _chatObserveRemoved(msgs, 'global');
    chatLiveSlots = [];
    chatChannel = null;
    _foldDeployRows(msgs.filter((m) => _chatKeep(m, 'global'))).forEach(m => {
        if (_chatRowAlreadyRendered(getChatEl().messages, _chatId(m.id ?? m.__deploy?.id), 'global')) return;
        if (m.__deploy) {
            renderDeployCard(m.__deploy);
        } else if (m.message_type === 'system' && _chatEventOf(m)) {
            renderChatEventCard(_chatEventOf(m), { isGlobal: true, delivery: { msg: m, scope: 'global' } });
        } else if (m.message_type === 'system') {
            // Other system messages keep the plain system styling
            addRichSystemMessage(esc(m.message), 'update', m);
        } else if (m.message_type === 'donation') {
            // Donations carry their payload in metadata — render the rich card here
            // too, not a plain text line. Global history renders through addChatMessage
            // directly rather than _renderHistoryMainMsg, so it needs its own hook.
            let meta = null;
            try { meta = typeof m.metadata === 'string' ? JSON.parse(m.metadata) : m.metadata; } catch { meta = null; }
            if (meta && meta.kind === 'goal-reached') {
                addDonationGoalMessage({ ...m, goal: { title: meta.title, target_amount: meta.target, image_url: meta.image, media_type: meta.media_type }, by: meta.by });
            } else if (meta && meta.kind === 'donation') {
                addDonationMessage({ ...m, username: meta.username, amount: meta.amount, message: meta.message, avatar_url: meta.avatar_url, user_id: meta.user_id });
            } else {
                addRichSystemMessage(esc(m.message), 'update', m);
            }
        } else {
            addChatMessage({
                ...m,
                username: m.username || m.display_name || `anon${m.user_id || ''}`,
                display_name: m.display_name,
                core_username: m.core_username || null,
                message: m.message,
                role: m.role || 'user',
                color: m.color,
                avatar_url: m.avatar_url,
                profile_color: m.profile_color,
                user_id: m.user_id,
                subject: m.subject || null,
                timestamp: m.timestamp,
                stream_id: m.stream_id || null,
                stream_channel: m.stream_channel || null,
                source_stream_id: m.stream_id || null,
                source_stream_title: m.source_stream_title || null,
                source_slug: m.source_slug || null,
                source_managed_id: m.source_managed_id || null,
                source_is_live: m.source_is_live ? 1 : 0,
                is_ai: window.ovChatAiMark.isMessage(m),
                hatFX: m.hatFX || null,
                badgeFX: m.badgeFX || null,
                nameFX: m.nameFX || null,
                particleFX: m.particleFX || null,
                reply_to: m.reply_to || null,
            });
        }
    });
}

/* ═══════════════════════════════════════════════════════════════
   CONTEXT MENU
   ═══════════════════════════════════════════════════════════════ */

// Middle-click a chat username → open their channel (real users), or open the right-click
// context menu for relay / anon / system names that have no channel to visit.
(function _wireChatUsernameMiddleClick() {
    if (window._chatUsernameMiddleClickWired) return;
    window._chatUsernameMiddleClickWired = true;
    // Suppress the browser's middle-click autoscroll when starting on a username.
    document.addEventListener('mousedown', (e) => {
        if (e.button === 1 && e.target.closest && e.target.closest('.chat-user[data-username]:not(.ovln-person)')) e.preventDefault();
    });
    document.addEventListener('auxclick', (e) => {
        if (e.button !== 1) return; // middle button only
        const target = e.target.closest && e.target.closest('.chat-user[data-username]:not(.ovln-person)');   // a linked name is a link
        if (!target) return;
        e.preventDefault();
        const username = target.dataset.username;
        if (!username) return;
        const msgEl = target.closest('.chat-msg');
        const sourcePlatform = msgEl?.dataset?.sourcePlatform || '';
        const isRelay = msgEl?.dataset?.isRelay === '1' || isRelayPlatform(sourcePlatform)
            || isRelayPlatform(parseRelayUsername(username || '').platform);
        const isAnon = target.dataset.anon === '1';
        // Relay / anon / system users have no channel page — show their context menu instead.
        if (isRelay || isAnon || isSystemUsername(username)) {
            // showChatContextMenu reads event.currentTarget; in this delegated listener that
            // would be `document`, so hand it a synthetic event anchored to the username span.
            showChatContextMenu({
                currentTarget: target, target: e.target,
                clientX: e.clientX, clientY: e.clientY,
                preventDefault() {}, stopPropagation() {},
            });
        } else {
            ctxViewChannel(target.dataset.coreUsername || username);
        }
    });
})();

function showChatContextMenu(event) {
    event.preventDefault();
    event.stopPropagation();
    dismissContextMenu();

    const target = event.currentTarget || event.target.closest('[data-username]');
    if (!target) return;
    const username = target.dataset.username;
    const coreUsername = target.dataset.coreUsername || username;
    const userId = target.dataset.userId;
    const isAnon = target.dataset.anon === '1';
    if (!username) return;

    // Extract message data from parent .chat-msg for reply support
    const msgEl = target.closest('.chat-msg');
    const msgId = msgEl?.dataset?.msgId || null;
    const sourcePlatform = msgEl?.dataset?.sourcePlatform || '';
    // Fall back to source_platform AND the "[Twitch]/[Kick]/…" username prefix so relay
    // users are recognised even when a message was forwarded to the global feed without
    // role/source_platform — otherwise they'd get the generic profile menu (Message/Channel)
    // instead of the relay menu with AI Insight.
    const isRelay = msgEl?.dataset?.isRelay === '1' || isRelayPlatform(sourcePlatform)
        || isRelayPlatform(parseRelayUsername(username || '').platform);

    const menu = document.createElement('div');
    menu.className = 'chat-context-menu';
    if (msgId) {
        menu.dataset.replyMsgId = msgId;
        menu.dataset.replyUsername = username;
        // 12-20 (the owner: the set display name, throughout): the bar says who you answer as their name, not their handle.
        // 12-21 review: a crossfeed row of someone else carries the same facts as _ovReply (reply only, never _ovMsg,
        // which is what Edit and Delete act on), and the quote is the message's own text: the row shows a display name
        // or a relay name without its "[Twitch] " prefix, so splitting the row's text on the handle found nothing.
        const person = msgEl && (msgEl._ovMsg || msgEl._ovReply);
        menu._replyRow = msgEl;
        if (msgEl?._ovReply?.ref) menu._eventReply = msgEl._ovReply;
        if (person) menu.dataset.replyName = chatPersonLabel(person);
        menu.dataset.replyUserId = userId || '';
        if (person && typeof person.message === 'string') {
            menu.dataset.replyMessage = person.message;
        } else {
            // Older rows can have only rendered text. Replace spoiler spans in a copy:
            // their textContent no longer has the delimiters needed by the plain-text mask.
            const body = msgEl.querySelector('.chat-text');
            const copy = (body || msgEl).cloneNode(true);
            copy.querySelectorAll('.chat-spoiler').forEach((span) => span.replaceWith('[spoiler]'));
            const quote = body ? copy.textContent : copy.textContent.split(username + ':').slice(1).join(':');
            menu.dataset.replyMessage = chatReplySnippet(quote.trim());
        }
    }
    // Store message and relay data for moderation actions
    menu.dataset.msgId = msgId || '';
    menu.dataset.isRelay = isRelay ? '1' : '';
    menu.dataset.sourcePlatform = sourcePlatform;
    menu.dataset.room = chatLineRoomFor(msgEl);
    // The basic card at once (the name, Message, Channel), upgraded when the profile arrives: a click never waits on a
    // "Loading..." box (11-03: Maticus's sat for minutes while Chat restarted in a deploy round).
    menu.innerHTML = basicContextCard(username);

    // Position near the click
    document.body.appendChild(menu);
    positionContextMenu(menu, event.clientX, event.clientY);
    activeContextMenu = menu;

    // The official system account (changelog / server messages) is not a real user —
    // show a locked-down info menu: no AI/logs/moderation/ban, no profile fetch.
    if (isSystemUsername(username)) {
        renderSystemContextMenu(menu, username);
    } else if (isRelay) {
        renderRelayContextMenu(menu, username, sourcePlatform);
        _relayPersonMenu(menu, target);
    } else {
        loadContextMenuProfile(menu, coreUsername, userId, isAnon);
    }

    // Clicks inside the menu shouldn't dismiss it (needed for rename submenu toggle etc.)
    menu.addEventListener('click', (e) => e.stopPropagation());

    // Click outside to dismiss
    setTimeout(() => {
        document.addEventListener('click', dismissContextMenu, { once: true });
    }, 10);
}

function positionContextMenu(menu, x, y) {
    // Initial position — invisible until we measure
    menu.style.visibility = 'hidden';
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';

    // ── Robust viewport-aware positioning ────────────────────
    // Runs after DOM paint so getBoundingClientRect has real dimensions.
    // Also handles profile card load (which changes menu height) via
    // a MutationObserver.
    const reposition = () => {
        const rect = menu.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const pad = 8;

        let finalX = x;
        let finalY = y;

        // Horizontal: prefer right of cursor, flip left if needed
        if (finalX + rect.width > vw - pad) {
            finalX = Math.max(pad, x - rect.width);
        }
        if (finalX < pad) finalX = pad;

        // Vertical: prefer below cursor, flip above if needed
        if (finalY + rect.height > vh - pad) {
            finalY = Math.max(pad, y - rect.height);
        }
        if (finalY < pad) finalY = pad;

        // Last resort: if it still overflows, pin to edges and allow internal scroll
        if (rect.height > vh - pad * 2) {
            finalY = pad;
            menu.style.maxHeight = (vh - pad * 2) + 'px';
            menu.style.overflowY = 'auto';
        }

        menu.style.left = finalX + 'px';
        menu.style.top = finalY + 'px';
        menu.style.visibility = '';
    };

    requestAnimationFrame(reposition);

    // Re-position when content changes (profile card load, rename submenu toggle)
    const observer = new MutationObserver(() => requestAnimationFrame(reposition));
    observer.observe(menu, { childList: true, subtree: true, characterData: true });
    menu._repositionObserver = observer;

    // Re-position on window resize
    const onResize = () => {
        if (!menu.isConnected) {
            window.removeEventListener('resize', onResize);
            return;
        }
        reposition();
    };
    window.addEventListener('resize', onResize);
    menu._resizeHandler = onResize;
}

function dismissContextMenu() {
    if (activeContextMenu) {
        // Clean up observers
        if (activeContextMenu._repositionObserver) activeContextMenu._repositionObserver.disconnect();
        if (activeContextMenu._resizeHandler) window.removeEventListener('resize', activeContextMenu._resizeHandler);
        activeContextMenu.remove();
        activeContextMenu = null;
    }
}

async function loadContextMenuProfile(menu, username, userId, isAnon) {
    if (isAnon) {
        renderAnonContextMenu(menu, username, userId);
        return;
    }
    // Only the newest try may draw: a late answer from an earlier one never replaces a newer card.
    const attempt = (menu._profileAttempt || 0) + 1;
    menu._profileAttempt = attempt;
    try {
        // At most eight seconds: a profile that takes longer leaves the basic card, which already works.
        const profile = await api(`/chat/user/${encodeURIComponent(username)}/profile`, { signal: AbortSignal.timeout(8000) });
        if (!menu.isConnected || menu._profileAttempt !== attempt) return;   // dismissed or retried meanwhile
        redrawContextCardKeepingFocus(menu, () => renderContextMenu(menu, profile, username));
    } catch (err) {
        if (!menu.isConnected || menu._profileAttempt !== attempt) return;
        // A timeout, a dropped connection or a server error (Chat restarting in a deploy) can pass: offer to try
        // again. A 4xx answer (no such person, not allowed) will not change, so the plain card stays.
        const status = Number(err && err.status) || 0;
        const canRetry = !(status >= 400 && status < 500 && status !== 408 && status !== 429);
        redrawContextCardKeepingFocus(menu, () => { menu.innerHTML = basicContextCard(username, { retry: canRetry }); });
        const btn = menu.querySelector('.ctx-retry');
        if (btn) btn.addEventListener('click', () => {
            // aria-disabled, not disabled: a disabled button gives the keyboard focus back to the page.
            if (btn.getAttribute('aria-disabled') === 'true') return;
            btn.setAttribute('aria-disabled', 'true');
            btn.lastChild.textContent = ' Trying again…';
            loadContextMenuProfile(menu, username, userId, false);
        });
    }
}

/**
 * Redraw the name card without losing the keyboard focus. The redraw replaces the button that had it (Try again, or
 * Message while the profile loads), and the browser would hand the focus to the page: it goes to the same action in
 * the new card, else to Try again, else to the card's first button. A card the focus had already left is not taken
 * over, and a closed card is never redrawn (the callers return first).
 */
function redrawContextCardKeepingFocus(menu, draw) {
    const had = document.activeElement;
    const inside = !!had && had !== menu && menu.contains(had);
    const action = inside ? had.getAttribute('onclick') : null;
    draw();
    if (!inside || menu.contains(document.activeElement)) return;
    const target = (action && Array.from(menu.querySelectorAll('[onclick]')).find((el) => el.getAttribute('onclick') === action))
        || menu.querySelector('.ctx-retry')
        || menu.querySelector('button:not([disabled]), a[href]');
    if (target) { target.focus(); return; }
    menu.tabIndex = -1;
    menu.focus();
}

/**
 * The name card before (or without) the profile: the name, Message and Channel. Shown at once, never a spinner.
 * With `retry`, the profile did not arrive in time: a short note and a Try again button follow the actions.
 */
function basicContextCard(username, { retry = false } = {}) {
    const name = String(username || '?');
    const retryHtml = retry ? `
            <div class="ctx-divider"></div>
            <div class="ctx-system-note ctx-retry-note" role="status">The rest of this card didn't load.</div>
            <div class="ctx-actions">
                <button type="button" class="ctx-btn ctx-retry"><i class="fa-solid fa-rotate-right"></i> Try again</button>
            </div>` : '';
    return `
            <div class="ctx-header">
                <span class="ctx-avatar-letter">${esc(name)[0].toUpperCase()}</span>
                <div class="ctx-info">
                    <span class="ctx-name">${esc(name)}</span>
                </div>
            </div>
            <div class="ctx-actions">
                <button class="ctx-btn" data-username="${esc(name)}" onclick="ctxWhisper(this.dataset.username)"><i class="fa-solid fa-comment"></i> Message</button>
                <button class="ctx-btn" data-username="${esc(name)}" onclick="ctxViewChannel(this.dataset.username)"><i class="fa-solid fa-user"></i> Channel</button>
            </div>${retryHtml}
        `;
}

// Reserved usernames that represent the site itself (system/changelog messages), not a
// real user. They get a locked-down context menu and can't be registered by anyone.
const SYSTEM_USERNAMES = new Set(['live']);
function isSystemUsername(name) { return SYSTEM_USERNAMES.has(String(name || '').trim().toLowerCase()); }

function renderSystemContextMenu(menu, username) {
    // Markup lives in chat-shared.js (OpenVibeChat.buildUserMenu) — shared with the /kiosk page.
    menu.innerHTML = OpenVibeChat.buildUserMenu({ kind: 'system', username });
}

function renderAnonContextMenu(menu, username, userId) {
    // Markup lives in chat-shared.js (OpenVibeChat.buildUserMenu) — shared with the /kiosk page.
    menu.innerHTML = OpenVibeChat.buildUserMenu({
        kind: 'anon', username, userId, room: menu.dataset.room,
        msgId: menu.dataset.msgId, replyMsgId: menu.dataset.replyMsgId,
        ctx: { currentUser, chatStreamId, currentStreamData, canMod: canModerateCurrentStream() },
    });

    // Async: first-seen (when their anon number was assigned) + first-chat time + count.
    (async () => {
        try {
            const d = await api(`/chat/anon/${encodeURIComponent(username)}`);
            const el = menu.querySelector('.ctx-anon-meta');
            if (!el) return;
            const a = d && d.anon;
            if (a && (a.first_seen || a.first_chat)) {
                const mc = a.message_count || 0;
                const seen = a.first_seen ? `First seen ${timeAgoShort(a.first_seen)}` : '';
                const chat = a.first_chat ? `First chat ${timeAgoShort(a.first_chat)}` : '';
                const parts = [seen, chat].filter(Boolean).join(' &middot; ');
                el.innerHTML = `<i class="fa-solid fa-clock"></i> ${parts} &middot; ${formatNumber(mc)} msg${mc === 1 ? '' : 's'}`;
            } else {
                el.remove();
            }
        } catch { menu.querySelector('.ctx-anon-meta')?.remove(); }
    })();
}

function renderContextMenu(menu, profile, username) {
    // Markup lives in chat-shared.js (OpenVibeChat.buildUserMenu) — shared with the /kiosk page.
    menu.innerHTML = OpenVibeChat.buildUserMenu({
        kind: 'user', profile, username,
        msgId: menu.dataset.msgId, replyMsgId: menu.dataset.replyMsgId,
        ctx: { currentUser, chatStreamId, currentStreamData, canMod: canModerateCurrentStream() },
        deps: { timeAgoShort, formatNumber },
    });
}

/* ── Context menu actions ─────────────────────────────────────── */
function ctxReply() {
    const menu = activeContextMenu;
    if (!menu?.dataset?.replyMsgId) return;
    if (menu._eventReply) { setChatReply({...menu._eventReply}, menu._replyRow); dismissContextMenu(); return; }
    setChatReply({
        id: parseInt(menu.dataset.replyMsgId),
        username: menu.dataset.replyUsername,
        display_name: menu.dataset.replyName || undefined,
        user_id: menu.dataset.replyUserId ? parseInt(menu.dataset.replyUserId) : null,
        message: menu.dataset.replyMessage || '',
    }, menu._replyRow);
    dismissContextMenu();
}

async function ctxWhisper(username) {
    dismissContextMenu();
    if (!currentUser) { toast('Sign in to send messages', 'error'); return; }
    try {
        const users = (await api(`/dm/users/search?q=${encodeURIComponent(username)}`)).users || [];
        const target = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
        if (!target) { toast(`User "${username}" not found`, 'error'); return; }
        await api('/dm/conversations', { method: 'POST', body: { user_ids: [target.id] } });
        window.OpenVibeNavbar?.openDock('chats');
    } catch { toast('Failed to open messages', 'error'); }
}

async function ctxCallUser(username, userId) {
    dismissContextMenu();
    if (!currentUser) {
        toast('Log in to call users', 'error');
        return;
    }
    try {
        const data = await api('/streams/voice-channels/call-user', {
            method: 'POST',
            body: { user_id: Number(userId) || null, username },
        });
        if (!data?.channel?.id) throw new Error('Call channel not available');
        await _joinVoiceChannelFromInvite(data.channel.id, data.channel.name || 'Voice Channel', false);
        _showOutgoingVcCallOverlay(username, userId, data.channel.id, data.channel.name || 'Voice Channel');
        toast(`Calling ${username}...`, 'success');
    } catch (err) {
        _dismissOutgoingVcCallOverlay();
        toast(err.message || 'Failed to place call', 'error');
    }
}

// ── the voice-call invite join moved to chat-core.js (2026-11-07): every page needs it, the chat UI does not.

function ctxViewChannel(username) {
    dismissContextMenu();
    // Channel pages live at /@username (the router requires the @ prefix).
    navigate(typeof channelPath === 'function' ? channelPath(username) : `/@${username}`);
}

function ctxViewLogs(username, userId) {
    dismissContextMenu();
    openChatLogsModal(username, userId);
}

// Chat logs for a bridged external (relay) chatter — keyed by platform + username.
function ctxViewRelayLogs(platform, username) {
    dismissContextMenu();
    openChatLogsModal(username, null, { platform, username });
}

// Chat logs for an anonymous chatter — keyed by their anon_id.
function ctxViewAnonLogs(anonId) {
    dismissContextMenu();
    openChatLogsModal(anonId, null, { anon: anonId });
}

/**
 * Can the current user moderate the chat stream they're viewing?
 * Checks global mod capability OR stream ownership.
 */
function canModerateCurrentStream() {
    if (!currentUser) return false;
    if (currentUser.capabilities?.moderate_global) return true;
    // Stream owner can moderate their own stream
    if (currentStreamData && currentStreamData.user_id === currentUser.id) return true;
    // Channel owner viewing their own channel while OFFLINE (no live stream data) —
    // so the streamer can still manage emotes/sounds/settings from the [+] modal.
    try { if (typeof _activeChannelUserId !== 'undefined' && _activeChannelUserId && _activeChannelUserId === currentUser.id) return true; } catch { /* */ }
    // Channel mods — if the server told us we can moderate, the chatStreamId will match
    // For now, channel mods use /ban command in chat. Context menu covers global mods + owners.
    return false;
}

const _roomOr = (room) => (room === undefined || room === null ? (chatStreamId ? String(chatStreamId) : '') : String(room));

function ctxStreamBan(username, userId, anonId, room, msgId) {
    dismissContextMenu();
    const streamId = _roomOr(room);
    if (!streamId) return toast('Not in a stream chat', 'error');
    const where = streamId === String(chatStreamId || '') ? 'this stream' : 'the stream this line came from';
    if (!confirm(`Ban ${username} from ${where}?`)) return;
    const body = { stream_id: streamId, reason: 'Banned via chat' };
    if (userId) body.user_id = userId;
    if (anonId) body.anon_id = anonId;
    if (msgId) body.message_id = msgId;   // a guest label is banned as the author of this line
    api('/mod/stream-ban', { method: 'POST', body })
        .then(() => toast(`${username} banned from stream`, 'success'))
        .catch(e => toast(e.message || 'Ban failed', 'error'));
}

function ctxGlobalBan(username, userId) {
    dismissContextMenu();
    // Prefer staff console ban UI if available (has reason/duration prompt + audit logging)
    if (typeof staffBanUser === 'function') {
        staffBanUser(userId, username, 'Banned via chat', 0);
        return;
    }
    if (!confirm(`⚠️ GLOBAL BAN: Ban ${username} from the entire site? This also IP-bans them.`)) return;
    api('/mod/global-ban', { method: 'POST', body: { user_id: userId, reason: 'Banned via chat' } })
        .then(() => toast(`${username} globally banned`, 'success'))
        .catch(e => toast(e.message || 'Ban failed', 'error'));
}

// A guest's address lookup. A guest label (Guest-XXXXX) names a guest in one room only, so it goes with the room the
// clicked line was said in (room; undefined: the room on screen) and that line (msgId): its author is the one looked up.
function anonIpPath(anonName, room, msgId) {
    const sid = _roomOr(room);
    const q = [sid ? `stream_id=${encodeURIComponent(sid)}` : '', msgId ? `message_id=${encodeURIComponent(msgId)}` : ''].filter(Boolean).join('&');
    return `/mod/ip/anon/${encodeURIComponent(anonName)}${q ? `?${q}` : ''}`;
}

function ctxGlobalBanAnon(anonName, room, msgId) {
    dismissContextMenu();
    if (!confirm(`⚠️ GLOBAL BAN: Ban ${anonName} from the entire site? This will IP-ban them and all associated accounts.`)) return;
    // Look up anon IP first, then ban-all on that IP
    api(anonIpPath(anonName, room, msgId))
        .then(data => {
            if (!data.current_ip) {
                toast('Could not determine IP for this anon.', 'error');
                return;
            }
            return api('/mod/ip/ban-all', { method: 'POST', body: { ip: data.current_ip, reason: `Banned via chat (${anonName})` } });
        })
        .then(result => {
            if (result) toast(`${anonName} IP-banned (${result.banned_user_ids?.length || 0} associated accounts also banned)`, 'success');
        })
        .catch(e => toast(e.message || 'Ban failed', 'error'));
}

/* ── Message deletion actions ─────────────────────────────────── */

// ── Optimistic DOM removal ───────────────────────────────────
// Delete/ban actions relied solely on the server's WS broadcast to remove
// messages from the DOM, which doesn't reliably round-trip to the acting
// moderator's own chat connection — so their view didn't update until refresh.
// These helpers remove matching messages locally the moment the API confirms.
function _fadeRemoveMsg(el) {
    el.classList.add('chat-msg-deleted');
    el.setAttribute('aria-hidden', 'true');
    el.inert = true;
    setTimeout(() => {
        const group = el.parentElement?.classList.contains('chat-event-fold') ? el.parentElement : null;
        el.remove();
        if (group) { const n = group.children.length - 1; if (n <= 0) group.remove(); else if (n === 1) group.replaceWith(group.lastElementChild); else group.firstElementChild.textContent = n + ' ' + ({vod:'recordings saved',rundown:'Rundown episodes',live:'stream notices'}[group.dataset.foldKind] || 'events'); }
    }, 300);
}
function _chatRemoveMatching(match, eventMatch = null) {
    _chatDropPendingQueues(match);
    _chatCacheDrop(match, eventMatch);
    document.querySelectorAll('.chat-msg[data-chat-scope]').forEach((el) => {
        if (match(_chatRowData(el), el.dataset.chatScope)) _fadeRemoveMsg(el);
    });
}
function _chatApplyPurgeRange(msg, scope = _chatActiveScope()) {
    const from = msg?.from == null ? NaN : _parseMsgTime(msg.from).getTime();
    const to = msg?.to == null ? NaN : _parseMsgTime(msg.to).getTime();
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return;
    const range = { from, to, stream: scope === 'global' ? null : _chatId(msg.streamId ?? msg.stream_id ?? chatStreamId) };
    const state = _chatDeliveryState(scope);
    state.ranges.push(range);
    if (state.ranges.length > 32) state.ranges.shift();
    _chatRemoveMatching((m, source) => source === scope && _chatInRange(m, scope, range));
}
function _chatApplyClear(scope) {
    const state = _chatDeliveryState(scope);
    state.clearedAt = Date.now();
    state.afterClear.clear();
    _chatRemoveMatching((m, source) => {
        if (scope !== source) return false;
        _chatRememberDropped(m.id, scope);
        return true;
    }, (ev, source) => source === scope);
    if (scope !== _chatActiveScope()) return;
    // The pane's own unmarked rows (system lines, stream-event cards, Gotti) belong to this room too.
    _chatLiveNoticesDuringHydrate = _chatLiveNoticesDuringHydrate.filter((n) => !n.ev);
    getChatEl().messages?.querySelectorAll('.chat-msg:not([data-chat-scope]):not(.chat-conn-status):not(.chat-msg-deleted)').forEach(_fadeRemoveMsg);
}
function removeMessagesFromDom(ids, scope = null) {
    if (!Array.isArray(ids) || !ids.length) return;
    const idSet = new Set(ids.map(_chatId).filter((id) => id != null));
    _chatScreenDrop([...idSet]);
    // Local confirmed action can retire every copy. A socket only speaks for its own feed.
    for (const source of (scope ? [scope] : new Set(['global', _chatActiveScope()]))) {
        for (const id of idSet) _chatRememberDropped(id, source);
    }
    _chatRemoveMatching((m, source) => (scope == null || source === scope) && idSet.has(_chatId(m.id)));
}
function removeUserMessagesFromDom({ username = null, userId = null } = {}) {
    if (!username && !userId) return;
    const matches = (m) => m && ((username && String(m.username || '') === username)
        || (userId && Number(m.user_id) === Number(userId)));
    _chatDropPendingQueues((m, scope) => {
        if (!matches(m)) return false;
        if (m && m.id != null) _chatRememberDropped(m.id, scope);
        return true;
    });
    document.querySelectorAll('.chat-msg').forEach(el => {
        const nameEl = el.querySelector('[data-username]');
        if (!nameEl) return;
        if ((username && nameEl.dataset.username === username) ||
            (userId && nameEl.dataset.userId === String(userId))) {
            _fadeRemoveMsg(el);
        }
    });
}

function ctxDeleteMessage(msgId) {
    dismissContextMenu();
    if (!msgId) return;
    api('/mod/delete-message', { method: 'POST', body: { message_id: msgId, stream_id: chatStreamId || null } })
        .then(() => { removeMessagesFromDom([msgId]); toast('Message deleted', 'success'); })
        .catch(e => toast(e.message || 'Delete failed', 'error'));
}

function ctxDeleteAllUserMessages(userId) {
    dismissContextMenu();
    if (!userId) return;
    const scope = currentUser?.capabilities?.moderate_global ? 'globally' : 'from this stream';
    if (!confirm(`Delete ALL messages from this user ${scope}?`)) return;
    const body = { user_id: userId };
    if (chatStreamId) body.stream_id = chatStreamId;
    api('/mod/delete-user-messages', { method: 'POST', body })
        .then(r => { removeUserMessagesFromDom({ userId }); toast(`Deleted ${r.count || 0} message(s)`, 'success'); })
        .catch(e => toast(e.message || 'Delete failed', 'error'));
}

function ctxDeleteAllAnonMessages(anonId, room, msgId) {
    dismissContextMenu();
    if (!anonId) return;
    // The clicked line's room; a line said in no stream room (a forwarded Global line) keeps the room on screen, as
    // before: a global mod's Delete all is never widened to every stream by the line it was clicked on. (A guest label
    // on such a line is refused by the server: its line is not this room's.)
    const streamId = room ? String(room) : _roomOr(undefined);
    // An offline channel's chat has no stream to send, and Chat deletes a guest's lines in one stream or everywhere,
    // never in one channel: Delete all by a guest label there (on the channel's line or a forwarded Global one) would
    // erase that guest's lines in every stream. Refused before the confirmation; its lines go one by one.
    const offlineChannel = !streamId && chatChannelUserId ? String(chatChannelUserId) : '';
    if (offlineChannel && OpenVibeChat.isGuestLabel(anonId)) {
        return toast(`Delete all for ${anonId} cannot be kept to this channel's chat: delete its lines one by one`, 'error');
    }
    const scope = currentUser?.capabilities?.moderate_global ? 'globally' : 'from this stream';
    if (!confirm(`Delete ALL messages from ${anonId} ${scope}?`)) return;
    const body = { anon_id: anonId };
    if (streamId) body.stream_id = streamId;
    else if (offlineChannel) body.channel_user_id = offlineChannel;   // the room on screen, so the server can refuse too
    if (msgId) body.message_id = msgId;   // a guest label's messages are its line's author's
    // The page takes down the lines Chat deleted (their ids), never every line showing this name: a label can be two
    // guests' at once, or another's after its holder left.
    api('/mod/delete-user-messages', { method: 'POST', body })
        .then(r => { removeMessagesFromDom(Array.isArray(r && r.ids) ? r.ids : []); toast(`Deleted ${r.count || 0} message(s)`, 'success'); })
        .catch(e => toast(e.message || 'Delete failed', 'error'));
}

function ctxDeleteRelayMessages(relayUsername) {
    dismissContextMenu();
    if (!relayUsername) return;
    const scope = currentUser?.capabilities?.moderate_global ? 'globally' : 'from this stream';
    if (!confirm(`Delete ALL messages from ${relayUsername} ${scope}?`)) return;
    const body = { relay_username: relayUsername };
    if (chatStreamId) body.stream_id = chatStreamId;
    api('/mod/delete-user-messages', { method: 'POST', body })
        .then(r => { removeUserMessagesFromDom({ username: relayUsername }); toast(`Deleted ${r.count || 0} message(s)`, 'success'); })
        .catch(e => toast(e.message || 'Delete failed', 'error'));
}

/* ── Relay user moderation ────────────────────────────────────── */

/**
 * Parse a relay username like "[Twitch] foobar" into { platform, externalUsername }.
 */
// A message is a relay (external-platform mirror) if it came from one of these
// source platforms. Live relay messages also carry role 'external', but
// history-loaded ones have a null user role, so source_platform is the reliable
// signal for BOTH cases.
function isRelayPlatform(p) {
    p = (p || '').toLowerCase();
    return p === 'twitch' || p === 'kick' || p === 'youtube' || p === 'discord' || p === 'telegram';
}

function parseRelayUsername(prefixedUsername) {
    const match = prefixedUsername.match(/^\[(\w+)\]\s*(.+)$/);
    if (match) return { platform: match[1].toLowerCase(), externalUsername: match[2] };
    return { platform: '', externalUsername: prefixedUsername };
}

function ctxHideRelayUser(prefixedUsername) {
    dismissContextMenu();
    const { platform, externalUsername } = parseRelayUsername(prefixedUsername);
    if (!platform) return toast('Could not identify platform', 'error');
    if (!confirm(`Hide [${platform}] ${externalUsername} from this stream? Their messages will no longer appear.`)) return;
    api('/mod/relay-user/hide', {
        method: 'POST',
        body: {
            channel_id: currentStreamData?.channel_id || null,
            platform,
            external_username: externalUsername,
            action: 'hide',
            reason: 'Hidden via chat context menu',
        },
    })
        .then(() => toast(`[${platform}] ${externalUsername} hidden`, 'success'))
        .catch(e => toast(e.message || 'Hide failed', 'error'));
}

function ctxBanRelayUser(prefixedUsername) {
    dismissContextMenu();
    const { platform, externalUsername } = parseRelayUsername(prefixedUsername);
    if (!platform) return toast('Could not identify platform', 'error');
    if (!confirm(`⚠️ Ban [${platform}] ${externalUsername}? Their messages will be hidden and future messages blocked.`)) return;
    // Ban the relay user AND delete their messages
    const body = {
        channel_id: currentStreamData?.channel_id || null,
        platform,
        external_username: externalUsername,
        action: 'ban',
        reason: 'Banned via chat context menu',
    };
    api('/mod/relay-user/hide', { method: 'POST', body })
        .then(() => {
            // Also delete their existing messages
            const deleteBody = { relay_username: prefixedUsername };
            if (chatStreamId) deleteBody.stream_id = chatStreamId;
            return api('/mod/delete-user-messages', { method: 'POST', body: deleteBody });
        })
        .then(r => { removeUserMessagesFromDom({ username: prefixedUsername }); toast(`[${platform}] ${externalUsername} banned — ${r?.count || 0} message(s) deleted`, 'success'); })
        .catch(e => toast(e.message || 'Ban failed', 'error'));
}

function ctxUnbanRelayUser(prefixedUsername) {
    dismissContextMenu();
    const { platform, externalUsername } = parseRelayUsername(prefixedUsername);
    if (!platform) return toast('Could not identify platform', 'error');
    // Lifts a ban/hide for this exact relay identity only (never a registered account).
    const body = {
        channel_id: currentStreamData?.channel_id || null,
        platform,
        external_username: externalUsername,
        action: 'unban',
    };
    api('/mod/relay-user/hide', { method: 'POST', body })
        .then(() => toast(`[${platform}] ${externalUsername} unbanned — they can chat again`, 'success'))
        .catch(e => toast(e.message || 'Unban failed', 'error'));
}

/**
 * Render context menu for relayed external users (Twitch, Kick, YouTube).
 */
function renderRelayContextMenu(menu, username, sourcePlatform) {
    const { platform, externalUsername } = parseRelayUsername(username);
    const displayPlatform = platform.charAt(0).toUpperCase() + platform.slice(1);
    // Markup lives in chat-shared.js (OpenVibeChat.buildUserMenu) — shared with the /kiosk page.
    menu.innerHTML = OpenVibeChat.buildUserMenu({
        kind: 'relay', username, platform, externalUsername, displayPlatform,
        msgId: menu.dataset.msgId, replyMsgId: menu.dataset.replyMsgId,
        ctx: { currentUser, chatStreamId, currentStreamData, canMod: canModerateCurrentStream() },
    });

    // Async: their first message time = "join date" (+ message count).
    (async () => {
        try {
            const d = await api(`/chat/relay-user/${encodeURIComponent(platform)}/${encodeURIComponent(externalUsername)}`);
            const el = menu.querySelector('.ctx-relay-joined');
            if (!el) return;
            if (d && d.relayUser && d.relayUser.first_seen) {
                const mc = d.relayUser.message_count || 0;
                el.innerHTML = `<i class="fa-solid fa-clock"></i> First seen ${timeAgoShort(d.relayUser.first_seen)} &middot; ${formatNumber(mc)} msg${mc === 1 ? '' : 's'}`;
            } else {
                el.remove();
            }
        } catch { menu.querySelector('.ctx-relay-joined')?.remove(); }
    })();
}

/* ═══════════════════════════════════════════════════════════════
   ADMIN TOOLS PANEL
   ═══════════════════════════════════════════════════════════════ */

/**
 * Open the Admin Tools modal for a user or anon.
 * Shows: IP info, GeoIP, IP history, linked accounts (alts), ban controls.
 */
async function ctxAdminTools(username, userId, anonId, room, msgId) {
    dismissContextMenu();
    closeModal();

    const overlay = document.getElementById('modal-overlay');
    const content = document.getElementById('modal-content');
    if (!overlay || !content) return;

    const isAnon = !userId || userId === '';
    const displayName = username;

    content.innerHTML = `
        <div class="admin-tools-modal">
            <div class="admin-tools-header">
                <h3><i class="fa-solid fa-shield-halved"></i> Admin Tools — ${esc(displayName)}</h3>
                <button class="modal-close-btn" onclick="closeModal()"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <div class="admin-tools-body">
                <div class="admin-tools-loading"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Loading IP intelligence...</div>
            </div>
        </div>
    `;
    overlay.classList.add('show');

    try {
        let data;
        if (isAnon) {
            data = await api(anonIpPath(anonId || username, room, msgId));
            renderAdminToolsAnon(content.querySelector('.admin-tools-body'), data, username);
        } else {
            data = await api(`/mod/ip/user/${encodeURIComponent(userId)}`);
            renderAdminToolsUser(content.querySelector('.admin-tools-body'), data, username);
        }
    } catch (err) {
        content.querySelector('.admin-tools-body').innerHTML = `
            <div class="admin-tools-error"><i class="fa-solid fa-triangle-exclamation"></i> Failed to load: ${esc(err.message)}</div>
        `;
    }
}

function renderAdminToolsUser(container, data, username) {
    const { user, ips, linked_accounts, live_ip } = data;

    // Current IP section
    const currentIp = live_ip || (ips.length ? ips[0].ip_address : 'Unknown');
    const currentGeo = ips.length ? ips[0] : {};

    let html = `
        <div class="at-section">
            <h4><i class="fa-solid fa-user"></i> User Info</h4>
            <div class="at-info-grid">
                <span class="at-label">Username</span><span class="at-value">@${esc(user.username)}</span>
                <span class="at-label">Display Name</span><span class="at-value">${esc(user.display_name || user.username)}</span>
                <span class="at-label">Role</span><span class="at-value at-role-${esc(user.role)}">${esc(user.role)}</span>
                <span class="at-label">Joined</span><span class="at-value">${user.created_at ? new Date(user.created_at).toLocaleDateString() : '?'}</span>
                <span class="at-label">Status</span><span class="at-value ${user.is_banned ? 'at-banned' : 'at-active'}">${user.is_banned ? '⛔ BANNED' : '✅ Active'}${user.ban_reason ? ' — ' + esc(user.ban_reason) : ''}</span>
            </div>
        </div>

        <div class="at-section">
            <h4><i class="fa-solid fa-globe"></i> Current IP</h4>
            <div class="at-ip-card at-ip-current">
                <span class="at-ip-address" title="Click to copy" onclick="copyWords('${esc(currentIp)}', 'IP copied')">${esc(currentIp)}</span>
                ${live_ip ? '<span class="at-live-badge">● LIVE</span>' : ''}
                ${formatGeoLine(currentGeo)}
            </div>
        </div>
    `;

    // IP History
    if (ips.length) {
        html += `
            <div class="at-section">
                <h4><i class="fa-solid fa-clock-rotate-left"></i> IP History (${ips.length})</h4>
                <div class="at-ip-list">
                    ${ips.map(ip => `
                        <div class="at-ip-card">
                            <div class="at-ip-row">
                                <span class="at-ip-address" title="Click to copy" onclick="copyWords('${esc(ip.ip_address)}', 'IP copied')">${esc(ip.ip_address)}</span>
                                <span class="at-ip-hits">${ip.hit_count} hits</span>
                            </div>
                            ${formatGeoLine(ip)}
                            <div class="at-ip-times">
                                <span>First: ${timeAgoShort(ip.first_seen)}</span>
                                <span>Last: ${timeAgoShort(ip.last_seen)}</span>
                                <span>Actions: ${esc(ip.actions || '')}</span>
                            </div>
                        </div>
                    `).join('')}
                </div>
            </div>
        `;
    }

    // Linked accounts (alts)
    if (linked_accounts && linked_accounts.length) {
        html += `
            <div class="at-section">
                <h4><i class="fa-solid fa-users"></i> Linked Accounts — Alt Detection (${linked_accounts.length})</h4>
                <div class="at-alts-list">
                    ${linked_accounts.map(alt => `
                        <div class="at-alt-card ${alt.is_banned ? 'at-alt-banned' : ''}">
                            <div class="at-alt-row">
                                <span class="at-alt-name" onclick="ctxAdminTools('${esc(alt.username)}', '${alt.id}')" title="Open admin tools for this user">@${esc(alt.username)}</span>
                                <span class="at-alt-role at-role-${esc(alt.role)}">${esc(alt.role)}</span>
                                ${alt.is_banned ? '<span class="at-banned-badge">BANNED</span>' : ''}
                            </div>
                            <div class="at-alt-detail">
                                <span>${alt.shared_ip_count} shared IP${alt.shared_ip_count > 1 ? 's' : ''}</span>
                                <span>Last shared: ${timeAgoShort(alt.last_shared_activity)}</span>
                            </div>
                        </div>
                    `).join('')}
                </div>
            </div>
        `;
    } else {
        html += `
            <div class="at-section">
                <h4><i class="fa-solid fa-users"></i> Linked Accounts</h4>
                <div class="at-empty">No linked accounts found (no shared IPs)</div>
            </div>
        `;
    }

    // Quick actions
    html += `
        <div class="at-section at-actions">
            <h4><i class="fa-solid fa-bolt"></i> Quick Actions</h4>
            <div class="at-action-grid">
                ${currentIp !== 'Unknown' ? `<button class="btn btn-sm at-action-btn" onclick="adminToolsIpBanAll('${esc(currentIp)}', '${esc(username)}')"><i class="fa-solid fa-ban"></i> Ban IP + All Accounts</button>` : ''}
                <button class="btn btn-sm at-action-btn" onclick="ctxViewLogs('${esc(username)}', '${data.user.id}');closeModal()"><i class="fa-solid fa-clock-rotate-left"></i> View Chat Logs</button>
            </div>
        </div>

        <div class="at-section" id="at-tts-voice" data-kind="user" data-id="${esc(user.username)}">
            <h4><i class="fa-solid fa-microphone-lines"></i> TTS Voice</h4>
            <div class="at-tts-body"><div class="admin-tools-loading"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Loading voice…</div></div>
        </div>
    `;

    container.innerHTML = html;
    loadAdminTtsVoice('user', user.username, container.querySelector('#at-tts-voice .at-tts-body'));
}

function renderAdminToolsAnon(container, data, username) {
    const { anon_id, current_ip, geo, linked_accounts } = data;

    let html = `
        <div class="at-section">
            <h4><i class="fa-solid fa-ghost"></i> Anon</h4>
            <div class="at-info-grid">
                <span class="at-label">Anon ID</span><span class="at-value">${esc(anon_id)}</span>
            </div>
        </div>

        <div class="at-section">
            <h4><i class="fa-solid fa-globe"></i> IP Address</h4>
            <div class="at-ip-card at-ip-current">
                <span class="at-ip-address" title="Click to copy" onclick="copyWords('${esc(current_ip || 'unknown')}', 'IP copied')">${esc(current_ip || 'Unknown')}</span>
                ${geo ? formatGeoFromObj(geo) : '<span class="at-geo">No geo data</span>'}
            </div>
        </div>
    `;

    // Linked accounts
    if (linked_accounts && linked_accounts.length) {
        html += `
            <div class="at-section">
                <h4><i class="fa-solid fa-users"></i> Linked Accounts — Alt Detection (${linked_accounts.length})</h4>
                <div class="at-alts-list">
                    ${linked_accounts.map(alt => `
                        <div class="at-alt-card ${alt.is_banned ? 'at-alt-banned' : ''}">
                            <div class="at-alt-row">
                                <span class="at-alt-name" onclick="ctxAdminTools('${esc(alt.username || 'anon')}', '${alt.id || ''}')" title="Open admin tools">${alt.username ? '@' + esc(alt.username) : 'Anonymous'}</span>
                                ${alt.role ? `<span class="at-alt-role at-role-${esc(alt.role)}">${esc(alt.role)}</span>` : ''}
                                ${alt.is_banned ? '<span class="at-banned-badge">BANNED</span>' : ''}
                            </div>
                            <div class="at-alt-detail">
                                <span>${alt.shared_ip_count} shared IP${alt.shared_ip_count > 1 ? 's' : ''}</span>
                            </div>
                        </div>
                    `).join('')}
                </div>
            </div>
        `;
    }

    // Quick actions
    if (current_ip) {
        html += `
            <div class="at-section at-actions">
                <h4><i class="fa-solid fa-bolt"></i> Quick Actions</h4>
                <div class="at-action-grid">
                    <button class="btn btn-sm at-action-btn" onclick="adminToolsIpBanAll('${esc(current_ip)}', '${esc(username)}')"><i class="fa-solid fa-ban"></i> Ban IP + All Accounts</button>
                </div>
            </div>
        `;
    }

    html += `
        <div class="at-section" id="at-tts-voice" data-kind="anon" data-id="${esc(anon_id || username)}">
            <h4><i class="fa-solid fa-microphone-lines"></i> TTS Voice</h4>
            <div class="at-tts-body"><div class="admin-tools-loading"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Loading voice…</div></div>
        </div>`;

    container.innerHTML = html;
    loadAdminTtsVoice('anon', anon_id || username, container.querySelector('#at-tts-voice .at-tts-body'));
}

/* ── Admin: per-user TTS voice editor ─────────────────────────── */
async function loadAdminTtsVoice(kind, id, bodyEl) {
    if (!bodyEl) return;
    try {
        const d = await api(`/mod/tts-voice/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`);
        renderAdminTtsVoice(bodyEl, kind, id, d);
    } catch (err) {
        bodyEl.innerHTML = `<div class="admin-tools-error"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(err.message || 'Failed to load voice')}</div>`;
    }
}

/*
 * The admin voice editor (12-02, the owner: "the admin feature for changing voices needs to be more customizable and
 * work properly"; Maticus wanted a voice slowed down). Any voice: a plain robot voice with its own pitch and words per
 * minute, or any voice of the catalog (Google, Polly, the character voices); then Speed and Pitch for every voice. Chat
 * keeps it and speaks it over the voice the person equipped.
 */
const AT_VOICE_GROUPS = [['espeak-ng', 'Character voices'], ['google-cloud', 'Google voices'], ['amazon-polly', 'Amazon Polly voices'], ['browser', 'Simple voices']];
function renderAdminTtsVoice(bodyEl, kind, id, d) {
    const p = d.params || {};
    const [pLo, pHi] = (d.bounds?.pitch) || [0, 99];
    const [sLo, sHi] = (d.bounds?.speed) || [80, 450];
    const [rLo, rHi] = (d.bounds?.rate) || [0.5, 2];
    const [stLo, stHi] = (d.bounds?.semitones) || [-12, 12];
    const current = p.voice_id ? `cat:${p.voice_id}` : `plain:${p.voice || 'en'}`;
    const opt = (value, label) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`;
    const plainVoices = [...new Set([...(d.voices || ['en']), ...(p.voice_id ? [] : [p.voice || 'en'])])];
    const plain = `<optgroup label="Robot voices (their own pitch and words per minute)">${plainVoices.map(v => opt(`plain:${v}`, v)).join('')}</optgroup>`;
    const catalog = AT_VOICE_GROUPS.map(([engine, label]) => {
        const list = (d.catalog || []).filter(v => v.engine === engine);
        return list.length ? `<optgroup label="${esc(label)}">${list.map(v => opt(`cat:${v.id}`, `${v.emoji ? v.emoji + ' ' : ''}${v.name}`)).join('')}</optgroup>` : '';
    }).join('');
    const rate = Number(p.rate) || 1;
    const semis = Number(p.semitones) || 0;
    const presets = (d.presets || []).map(pr =>
        `<button type="button" class="btn btn-sm at-voice-preset" data-params='${esc(JSON.stringify(pr.params))}'>${esc(pr.label)}</button>`).join('');
    bodyEl.innerHTML = `
        <p class="at-tts-status">${d.isOverride ? '<i class="fa-solid fa-user-pen"></i> Custom voice: every message they send uses it, over any voice they equipped' : '<i class="fa-solid fa-dice"></i> Auto-assigned voice (or the one they equipped)'}</p>
        <div class="at-voice-presets">${presets}</div>
        <div class="at-voice-grid">
            <label class="at-voice-wide">Voice <select class="at-voice-field" id="atv-voice">${plain}${catalog}</select></label>
            <label>Speed <span class="at-voice-num" id="atv-rate-n">${rate.toFixed(2)}×</span>
                <input type="range" class="at-voice-field" id="atv-rate" min="${rLo}" max="${rHi}" step="0.05" value="${rate}"></label>
            <label>Pitch <span class="at-voice-num" id="atv-semis-n">${semis > 0 ? '+' : ''}${semis}</span> semitones
                <input type="range" class="at-voice-field" id="atv-semis" min="${stLo}" max="${stHi}" step="1" value="${semis}"></label>
            <label class="at-voice-plain">Robot pitch <span class="at-voice-num" id="atv-pitch-n">${p.pitch}</span>
                <input type="range" class="at-voice-field" id="atv-pitch" min="${pLo}" max="${pHi}" value="${p.pitch}"></label>
            <label class="at-voice-plain">Words per minute <span class="at-voice-num" id="atv-speed-n">${p.speed}</span>
                <input type="range" class="at-voice-field" id="atv-speed" min="${sLo}" max="${sHi}" value="${p.speed}"></label>
        </div>
        <div class="at-voice-actions">
            <button type="button" class="btn btn-sm" id="atv-preview"><i class="fa-solid fa-play"></i> Preview</button>
            <button type="button" class="btn btn-sm" id="atv-reroll"><i class="fa-solid fa-dice"></i> Re-roll</button>
            <button type="button" class="btn btn-sm" id="atv-reset"><i class="fa-solid fa-rotate-left"></i> Reset to auto</button>
            <button type="button" class="btn btn-sm btn-primary" id="atv-save"><i class="fa-solid fa-floppy-disk"></i> Save</button>
        </div>`;

    const $ = (s) => bodyEl.querySelector(s);
    const isPlain = () => $('#atv-voice').value.startsWith('plain:');
    const getParams = () => {
        const v = $('#atv-voice').value;
        return { voice: v.startsWith('plain:') ? v.slice(6) : 'en', voice_id: v.startsWith('cat:') ? v.slice(4) : null,
            pitch: +$('#atv-pitch').value, speed: +$('#atv-speed').value, rate: +$('#atv-rate').value, semitones: +$('#atv-semis').value };
    };
    // A robot voice's own pitch and words per minute show only for a robot voice.
    const paintKind = () => bodyEl.querySelectorAll('.at-voice-plain').forEach(el => { el.hidden = !isPlain(); });
    paintKind();
    $('#atv-voice').addEventListener('change', paintKind);
    $('#atv-pitch').addEventListener('input', () => { $('#atv-pitch-n').textContent = $('#atv-pitch').value; });
    $('#atv-speed').addEventListener('input', () => { $('#atv-speed-n').textContent = $('#atv-speed').value; });
    $('#atv-rate').addEventListener('input', () => { $('#atv-rate-n').textContent = `${(+$('#atv-rate').value).toFixed(2)}×`; });
    $('#atv-semis').addEventListener('input', () => { const s = +$('#atv-semis').value; $('#atv-semis-n').textContent = `${s > 0 ? '+' : ''}${s}`; });
    bodyEl.querySelectorAll('.at-voice-preset').forEach(b => b.addEventListener('click', () => {
        const pr = JSON.parse(b.dataset.params);
        // The preset's voice (a catalog voice or a robot voice), added to the list if it is not there, then selected.
        const sel = $('#atv-voice');
        const value = pr.voice_id ? `cat:${pr.voice_id}` : `plain:${pr.voice || 'en'}`;
        if (![...sel.options].some(o => o.value === value)) sel.add(new Option(`${pr.voice_id || pr.voice} (preset)`, value));
        sel.value = value;
        const set = (field, v, text) => { $(field).value = v; $(`${field}-n`).textContent = text; };
        if (pr.pitch != null) set('#atv-pitch', pr.pitch, pr.pitch);
        if (pr.speed != null) set('#atv-speed', pr.speed, pr.speed);
        const r = pr.rate != null ? pr.rate : 1; set('#atv-rate', r, `${Number(r).toFixed(2)}×`);
        const s = pr.semitones != null ? pr.semitones : 0; set('#atv-semis', s, `${s > 0 ? '+' : ''}${s}`);
        paintKind();
    }));
    $('#atv-preview').addEventListener('click', async () => {
        const btn = $('#atv-preview'); btn.disabled = true; btn.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Playing…';
        try {
            const r = await api('/mod/tts-voice/preview', { method: 'POST', body: getParams() });
            if (r.url || r.audio) { const a = new Audio(r.url || `data:${r.mimeType};base64,${r.audio}`); await a.play().catch(() => {}); }
        } catch (e) { toast(e.message || 'Preview failed', 'error'); }
        btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-play"></i> Preview';
    });
    $('#atv-reroll').addEventListener('click', async () => {
        try { const r = await api(`/mod/tts-voice/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, { method: 'PUT', body: { reroll: true } });
            renderAdminTtsVoice(bodyEl, kind, id, { ...d, isOverride: true, params: r.params }); toast('Re-rolled voice', 'success'); }
        catch (e) { toast(e.message || 'Failed', 'error'); }
    });
    $('#atv-reset').addEventListener('click', async () => {
        try { const r = await api(`/mod/tts-voice/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, { method: 'PUT', body: { reset: true } });
            renderAdminTtsVoice(bodyEl, kind, id, { ...d, isOverride: false, params: r.params }); toast('Reset to auto-assigned voice', 'success'); }
        catch (e) { toast(e.message || 'Failed', 'error'); }
    });
    $('#atv-save').addEventListener('click', async () => {
        try { const r = await api(`/mod/tts-voice/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, { method: 'PUT', body: getParams() });
            renderAdminTtsVoice(bodyEl, kind, id, { ...d, isOverride: true, params: r.params }); toast('Voice saved', 'success'); }
        catch (e) { toast(e.message || 'Failed to save', 'error'); }
    });
}

function formatGeoLine(ip) {
    const parts = [];
    if (ip.geo_city) parts.push(ip.geo_city);
    if (ip.geo_region) parts.push(ip.geo_region);
    if (ip.geo_country) parts.push(ip.geo_country);
    if (!parts.length) return '';
    return `<span class="at-geo"><i class="fa-solid fa-location-dot"></i> ${esc(parts.join(', '))}${ip.geo_isp ? ' — ' + esc(ip.geo_isp) : ''}</span>`;
}

function formatGeoFromObj(geo) {
    const parts = [];
    if (geo.city) parts.push(geo.city);
    if (geo.region) parts.push(geo.region);
    if (geo.country) parts.push(geo.country);
    if (!parts.length) return '<span class="at-geo">No geo data</span>';
    return `<span class="at-geo"><i class="fa-solid fa-location-dot"></i> ${esc(parts.join(', '))}${geo.isp ? ' — ' + esc(geo.isp) : ''}</span>`;
}

async function adminToolsIpBanAll(ip, username) {
    if (!confirm(`⚠️ IP BAN: Ban ${ip} and ALL associated accounts?\n\nThis will:\n- IP-ban this address\n- Global-ban every account that has ever used this IP\n- Return 404 for all pages from this IP\n\nThis action cannot be easily undone.`)) return;
    try {
        const result = await api('/mod/ip/ban-all', { method: 'POST', body: { ip, reason: `IP ban via Admin Tools (user: ${username})` } });
        toast(`IP banned: ${ip} — ${result.banned_user_ids?.length || 0} account(s) banned`, 'success');
        // Refresh the admin tools panel if still open
        const body = document.querySelector('.admin-tools-body');
        if (body) {
            body.innerHTML = '<div class="admin-tools-loading"><i class="fa-solid fa-check" style="color:var(--success-text, var(--success))"></i> Ban applied. Close and reopen to refresh.</div>';
        }
    } catch (e) {
        toast(e.message || 'Ban failed', 'error');
    }
}

/* ═══════════════════════════════════════════════════════════════
   CHAT LOGS MODAL
   ═══════════════════════════════════════════════════════════════ */

function openChatLogsModal(username, userId, relay) {
    // Close existing modal overlay if open
    closeModal();

    const overlay = document.getElementById('modal-overlay');
    const content = document.getElementById('modal-content');
    if (!overlay || !content) return;

    content.innerHTML = `
        <div class="chat-logs-modal">
            <div class="chat-logs-header">
                <h3><i class="fa-solid fa-clock-rotate-left"></i> Chat Logs${username ? ` — ${esc(username)}` : ''}</h3>
                <div class="chat-logs-search-row">
                    <input type="text" id="chat-logs-search" class="chat-logs-search" placeholder="Search messages..." onkeydown="if(event.key==='Enter')searchChatLogs()">
                    <button class="btn btn-sm" onclick="searchChatLogs()"><i class="fa-solid fa-search"></i></button>
                </div>
            </div>
            <div class="chat-logs-body" id="chat-logs-body">
                <div class="chat-logs-loading" role="status">Loading…</div>
            </div>
            <div class="chat-logs-footer" id="chat-logs-footer"></div>
        </div>
    `;

    overlay.classList.add('show');

    // Store context on the modal for pagination. The 3rd arg is an options object:
    // { platform, username } for relay logs, or { anon } for an anonymous chatter.
    content._logsCtx = {
        username, userId,
        relay: (relay && relay.platform) ? relay : null,
        anon: (relay && relay.anon) ? relay.anon : null,
        offset: 0, query: '',
    };

    loadChatLogs();
}

async function loadChatLogs() {
    const content = document.getElementById('modal-content');
    if (!content?._logsCtx) return;
    const ctx = content._logsCtx;
    const body = document.getElementById('chat-logs-body');
    const footer = document.getElementById('chat-logs-footer');
    if (!body) return;

    body.innerHTML = '<div class="chat-logs-loading" role="status">Loading…</div>';
    // At most ten seconds for a page of logs (11-03: a request held while Chat restarted kept this up for minutes).
    const signal = AbortSignal.timeout(10000);

    try {
        let url, result;
        if (ctx.anon) {
            // Anonymous chatter history — matched by anon_id.
            const params = new URLSearchParams({ limit: '50', offset: String(ctx.offset) });
            if (ctx.query) params.set('q', ctx.query);
            url = `/chat/anon/${encodeURIComponent(ctx.anon)}/logs?${params}`;
            result = await api(url, { signal });
        } else if (ctx.relay) {
            // Relay (external-platform) user history — matched by platform + username.
            const params = new URLSearchParams({ limit: '50', offset: String(ctx.offset) });
            if (ctx.query) params.set('q', ctx.query);
            url = `/chat/relay-user/${encodeURIComponent(ctx.relay.platform)}/${encodeURIComponent(ctx.relay.username)}/logs?${params}`;
            result = await api(url, { signal });
        } else if (ctx.userId && !ctx.query) {
            // User history mode
            url = `/chat/user/${ctx.userId}/history?limit=50&offset=${ctx.offset}`;
            result = await api(url, { signal });
        } else {
            // Search mode
            const params = new URLSearchParams({ limit: '50', offset: String(ctx.offset) });
            if (ctx.query) params.set('q', ctx.query);
            if (ctx.userId) params.set('user_id', String(ctx.userId));
            url = `/chat/search?${params}`;
            result = await api(url, { signal });
        }

        const msgs = result.messages || [];
        const total = result.total || 0;

        if (msgs.length === 0) {
            body.innerHTML = '<p class="muted" style="text-align:center;padding:20px">No messages found</p>';
        } else {
            body.innerHTML = msgs.map(m => {
                const ts = m.timestamp ? new Date(m.timestamp.replace(' ', 'T') + (m.timestamp.includes('Z') ? '' : 'Z')).toLocaleString() : '';
                const name = esc(m.display_name || m.username || 'anon');
                const stream = m.stream_title ? ` <span class="log-stream">${esc(m.stream_title)}</span>` : '';
                return `<div class="log-entry">
                    <span class="log-time">${ts}</span>${stream}
                    <span class="log-user" style="color:${esc(m.profile_color || '#999')}">${name}</span>:
                    <span class="log-text">${esc(m.message)}</span>
                </div>`;
            }).join('');
        }

        // Pagination
        const pages = Math.ceil(total / 50);
        const curPage = Math.floor(ctx.offset / 50) + 1;
        if (pages > 1 && footer) {
            footer.innerHTML = `
                <button class="btn btn-sm" ${ctx.offset <= 0 ? 'disabled' : ''} onclick="chatLogsPrev()"><i class="fa-solid fa-chevron-left"></i></button>
                <span class="log-page-info">Page ${curPage} of ${pages} (${total} msgs)</span>
                <button class="btn btn-sm" ${curPage >= pages ? 'disabled' : ''} onclick="chatLogsNext()"><i class="fa-solid fa-chevron-right"></i></button>
            `;
        } else if (footer) {
            footer.innerHTML = total > 0 ? `<span class="log-page-info">${total} messages</span>` : '';
        }
    } catch (err) {
        body.innerHTML = `<p class="muted" style="text-align:center;padding:20px">${err && err.name === 'TimeoutError' ? 'The logs are taking too long right now.' : 'Failed to load logs.'} <button type="button" class="btn btn-sm" onclick="loadChatLogs()">Try again</button></p>`;
    }
}

function searchChatLogs() {
    const content = document.getElementById('modal-content');
    if (!content?._logsCtx) return;
    const input = document.getElementById('chat-logs-search');
    content._logsCtx.query = input?.value?.trim() || '';
    content._logsCtx.offset = 0;
    loadChatLogs();
}

function chatLogsPrev() {
    const content = document.getElementById('modal-content');
    if (!content?._logsCtx) return;
    content._logsCtx.offset = Math.max(0, content._logsCtx.offset - 50);
    loadChatLogs();
}

function chatLogsNext() {
    const content = document.getElementById('modal-content');
    if (!content?._logsCtx) return;
    content._logsCtx.offset += 50;
    loadChatLogs();
}

/* ── Helpers ──────────────────────────────────────────────────── */
// Role badges — icon-only chips with an animated hover tooltip (see .chat-badge CSS).
function getBadgeHTML(role) {
    switch (role) {
        // Network staff. Admin + Owner both read "Staff - Admin".
        case 'owner':
        case 'admin': return '<span class="chat-badge chat-badge-admin" data-tip="Staff - Admin"><i class="fa-solid fa-shield-halved"></i></span>';
        case 'global_mod': return '<span class="chat-badge chat-badge-mod" data-tip="Staff - Mod"><i class="fa-solid fa-shield"></i></span>';
        case 'streamer': return '<span class="chat-badge chat-badge-streamer" data-tip="Streamer"><i class="fa-solid fa-tower-broadcast"></i></span>';
        // Channel moderator (per-channel, not network staff).
        case 'mod':
        case 'moderator': return '<span class="chat-badge chat-badge-cmod" data-tip="Moderator"><i class="fa-solid fa-gavel"></i></span>';
        case 'subscriber': return '<span class="chat-badge chat-badge-sub" data-tip="Subscriber"><i class="fa-solid fa-star"></i></span>';
        default: return '';
    }
}

function getRoleColor(role) {
    switch (role) {
        case 'admin': return '#f39c12';
        case 'streamer': return '#e74c3c';
        case 'global_mod':
        case 'mod':
        case 'moderator': return '#2ecc71';
        case 'subscriber': return '#3498db';
        default: return '#9a9a9a';
    }
}

let _chatUserScrolledUp = false;
let _chatUnreadCount = 0;
let _loadingHistory = false;

/**
 * Is the reader following the live edge? Kept by the scroll listener, not measured in scrollChat() after a message
 * was appended: that message's own height made a reader at the bottom look "scrolled up", and chat stopped following
 * (the most-felt bug in live chat). An append fires no scroll event, so this is the value from before it.
 */
let _chatPinned = true;
/**
 * Follow the conversation unless the READER scrolled back: a scroll away from the bottom unpins only when a wheel,
 * touch, key or scrollbar drag started it, so content that grows by itself (images, translations, the mobile
 * keyboard) is followed instead of unpinning chat.
 */
function _watchChatPin(container) {
    if (!container || container._ovPinWatch) return;
    container._ovPinWatch = true;
    let intentAt = 0;
    let queued = false;
    const intent = () => { intentAt = performance.now(); };
    const stick = () => {
        if (!_chatPinned || queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; if (_chatPinned) container.scrollTop = container.scrollHeight; });
    };
    container.addEventListener('wheel', intent, { passive: true });
    container.addEventListener('touchstart', intent, { passive: true });
    container.addEventListener('touchmove', intent, { passive: true });
    container.addEventListener('pointerdown', intent, { passive: true });
    container.addEventListener('keydown', intent);
    container.addEventListener('scroll', () => {
        const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (dist < 80) {
            _chatPinned = true;
            _chatUserScrolledUp = false;
            _chatUnreadCount = 0;
            _hideChatNewMessagesIndicator();
        } else if (performance.now() - intentAt < 1200) {
            _chatPinned = false;
            _chatUserScrolledUp = true;
        } else {
            stick();
        }
    }, { passive: true });
    container.addEventListener('load', stick, true);   // an avatar or emote finished loading
    container.addEventListener('error', stick, true);
    if ('ResizeObserver' in window) new ResizeObserver(stick).observe(container); // viewport / mobile keyboard
    // Anything else that changes the content height without a scroll: a translation line appearing,
    // a clip card resolving, a folded Friendly-chat group opening.
    if ('MutationObserver' in window) new MutationObserver(stick).observe(container, { childList: true, subtree: true });
    if ('MutationObserver' in window) new MutationObserver(() => { _chatTailLast(container); _chatRowsSoon(container); }).observe(container, { childList: true });
}

/* ── Rows that are easy to tell apart (12-28, the owner: "the way the popout chat displays messages is confusing") ──
 * After rows come or go: the connection line (and the dated line of a late read) stay the last rows, and, once a
 * frame, in a list with .chat-rows (the popout, the channel page) the plain lines of one person within 3 minutes stand
 * together: the first carries picture, badges, name and clock, the next ones only their words (.is-cont, style.css). */
const _CHAT_GROUP_MS = 3 * 60 * 1000;
const _chatRowsQueued = new Set();
let _chatRowsFrame = 0;
function _chatRowsSoon(container) {
    _chatRowsQueued.add(container);
    if (!_chatRowsFrame) _chatRowsFrame = requestAnimationFrame(() => {
        _chatRowsFrame = 0;
        const lists = [..._chatRowsQueued];
        _chatRowsQueued.clear();
        lists.forEach(_chatRowsPass);
    });
}
function _chatRowAt(row) {
    if (row._ovAt === undefined) row._ovAt = row.dataset.timestamp ? _parseMsgTime(row.dataset.timestamp).getTime() || 0 : 0;
    return row._ovAt;
}
// At once (a mutation's own callback, before anything else runs), not a frame later.
function _chatTailLast(container) {
    const tail = [container.querySelector(':scope > .chat-stale-note'), container.querySelector(':scope > .chat-conn-status')].filter(Boolean);
    let at = _chatLastRow(container);
    for (let i = tail.length - 1; i >= 0 && at === tail[i]; i--) { tail.pop(); at = at.previousElementSibling; }
    if (tail.length) {
        const end = container.lastElementChild && _chatIsScrollPart(container.lastElementChild) ? container.lastElementChild : null;
        for (const row of [container.querySelector(':scope > .chat-stale-note'), container.querySelector(':scope > .chat-conn-status')]) if (row) container.insertBefore(row, end);
    }
}
function _chatRowsPass(container) {
    if (!container || !container.isConnected || !container.classList.contains('chat-rows')) return;
    let prev = null;
    const heldOff = _heldOff();
    for (const row of container.children) {
        if (heldOff && row.classList.contains('chat-msg-held')) continue;   // not on screen: the lines around it stand together
        const who = row.dataset.author;
        let cont = false;
        if (who && prev && prev.dataset.author === who && !row.dataset.replyHead && (row.dataset.originSlot || '') === (prev.dataset.originSlot || '')
            && (row.dataset.chatScope || '') === (prev.dataset.chatScope || '')) {
            const gap = _chatRowAt(row) - _chatRowAt(prev);
            cont = !!_chatRowAt(prev) && gap >= -1000 && gap <= _CHAT_GROUP_MS;
        }
        if (row.classList.contains('is-cont') !== cont) row.classList.toggle('is-cont', cont);
        prev = who && !row.classList.contains('chat-msg-deleted') ? row : null;
    }
}

function scrollChat() {
    const { messages: container } = getChatEl();
    if (!container) return;
    // Attach here rather than only on the cold-connect path: initChat() returns early when a
    // stream goes live or offline, and that swaps the render container — which used to leave the
    // new one with no listener at all, so scrolling back to the bottom never re-armed following.
    _watchChatPin(container);
    if (_chatPinned) {
        container.scrollTop = container.scrollHeight;
        _chatUserScrolledUp = false;
        _chatUnreadCount = 0;
        _hideChatNewMessagesIndicator();
    } else {
        _chatUserScrolledUp = true;
    }
}

/** Force-scroll chat to the very bottom (ignoring nearBottom guard). Used after loading history. */
function scrollChatToBottom() {
    const { messages: container } = getChatEl();
    if (!container) return;
    _chatPinned = true;
    container.scrollTop = container.scrollHeight;
    _chatUserScrolledUp = false;
    _chatUnreadCount = 0;
    _hideChatNewMessagesIndicator();
}

function _showChatNewMessagesIndicator() {
    const { messages: container } = getChatEl();
    if (!container) return;
    const parent = container.parentElement;
    if (!parent) return;
    let indicator = parent.querySelector('.chat-new-msgs-indicator');
    if (!indicator) {
        indicator = document.createElement('button');
        indicator.className = 'chat-new-msgs-indicator';
        indicator.onclick = () => scrollChatToBottom();
        // Insert directly above the chat-input-area so it doesn't overlap the input
        const inputArea = parent.querySelector('.chat-input-area');
        if (inputArea) {
            parent.insertBefore(indicator, inputArea);
        } else {
            parent.appendChild(indicator);
        }
    }
    indicator.innerHTML = `<i class="fa-solid fa-arrow-down"></i> ${_chatUnreadCount} new message${_chatUnreadCount !== 1 ? 's' : ''}`;
    indicator.style.display = 'flex';
    // One way back to the newest: while this says how many are below, Shared ov-scroll's "Jump to the end" in the same
    // list steps aside (style.css .chat-new-below), and a keyboard on it moves here rather than falling to the page.
    const jump = container.querySelector(':scope > .ovs-end');
    const hadFocus = !!jump && document.activeElement === jump;
    container.classList.add('chat-new-below');
    if (hadFocus) { try { indicator.focus({ preventScroll: true }); } catch { /* */ } }
}

function _hideChatNewMessagesIndicator() {
    const { messages: container } = getChatEl();
    if (!container) return;
    container.classList.remove('chat-new-below');
    const indicator = container.parentElement?.querySelector('.chat-new-msgs-indicator');
    if (indicator) indicator.style.display = 'none';
}

function _onNewChatMessageWhileScrolledUp() {
    _chatUnreadCount++;
    _showChatNewMessagesIndicator();
}

/* ═══════════════════════════════════════════════════════════════
   Cross-Feed: Secondary Global WS (show global/all-stream msgs in stream chat)
   ═══════════════════════════════════════════════════════════════ */

/**
 * Sync the global feed WS connection based on current chat settings.
 * Opens a secondary WS to global chat when the user is in a stream chat
 * and has enabled showGlobalInStream or showAllStreamsInStream.
 */
function _syncGlobalFeed() {
    // Run on any channel context — a live stream OR an offline channel page (channelUserId)
    // — so global messages keep arriving live even while the streamer is offline.
    const wantFeed = (chatStreamId || chatChannelUserId) && (chatSettings.showGlobalInStream || chatSettings.showAllStreamsInStream);
    if (wantFeed && !_globalFeedWs) {
        _openGlobalFeed();
    } else if (!wantFeed && _globalFeedWs) {
        _closeGlobalFeed();
    }
}

function _openGlobalFeed() {
    _closeGlobalFeed();
    const host = window.location.hostname;
    const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const token = localStorage.getItem('token');

    const params = new URLSearchParams();
    // No stream param = global chat
    const wsUrl = `${protocol}://${host}:${port}/ws/chat?${params.toString()}`;
    const ws = new WebSocket(wsUrl);
    _globalFeedWs = ws;

    ws.onopen = () => {
        if (_globalFeedWs !== ws) return;
        _globalFeedReconnectDelay = 3000; // back to the first step only once a socket opened
        ws.send(JSON.stringify({ type: 'join', token: token || undefined }));
        console.log('[CrossFeed] Global feed connected');
        // Global cards already beside the channel missed any live-card update while this feed was away.
        _chatEvRefreshGlobalCards(ws);
    };

    ws.onmessage = (e) => {
        if (_globalFeedWs !== ws) return;
        try {
            const msg = JSON.parse(e.data);
            _handleGlobalFeedMessage(msg);
        } catch { /* ignore */ }
    };

    ws.onclose = (e) => {
        if (_globalFeedWs !== ws) return;
        _globalFeedWs = null;
        if (e && e.code === 4029) _globalFeedReconnectDelay = _GLOBAL_FEED_RECONNECT_MAX; // per-address cap: back off
        // Auto-reconnect if still desired, spread like the main socket so viewers do not all retry at once
        const wantFeed = (chatStreamId || chatChannelUserId) && (chatSettings.showGlobalInStream || chatSettings.showAllStreamsInStream);
        if (wantFeed) {
            const delay = _globalFeedReconnectDelay * (0.75 + Math.random() * 0.5);
            _globalFeedReconnectTimer = setTimeout(() => {
                _globalFeedReconnectTimer = null;
                if ((chatStreamId || chatChannelUserId) && (chatSettings.showGlobalInStream || chatSettings.showAllStreamsInStream)) {
                    _openGlobalFeed();
                }
            }, delay);
            _globalFeedReconnectDelay = Math.min(_globalFeedReconnectDelay * 1.5, _GLOBAL_FEED_RECONNECT_MAX);
        }
    };

    ws.onerror = () => {
        if (_globalFeedWs !== ws) return;
        console.warn('[CrossFeed] Global feed WS error');
    };
}

function _closeGlobalFeed() {
    if (_globalFeedReconnectTimer) {
        clearTimeout(_globalFeedReconnectTimer);
        _globalFeedReconnectTimer = null;
    }
    if (_globalFeedWs) {
        const ws = _globalFeedWs;
        _globalFeedWs = null;
        try { ws.close(); } catch { }
    }
}

function _handleGlobalFeedMessage(msg) {
    if (!msg) return;
    if (msg.type === 'live-card') { _chatEvLiveNews(msg.message); return; }
    if (msg.type === 'decor-updated') { _applyDecorUpdated(msg); return; }
    if (msg.type === 'delete-messages') { removeMessagesFromDom(msg.ids, 'global'); return; }
    if (msg.type === 'purge') { _chatApplyPurgeRange(msg, 'global'); return; }
    if (msg.type === 'clear') { _chatApplyClear('global'); return; }
    // Who wrote a relayed line, for every row of it here: another stream's, shown by Show All Streams, included.
    if (msg.type === 'line-person') { _applyLinePerson(msg); return; }
    if (_chatLineExpired(msg)) return;   // Global's copy of a line already past its expiry
    _chatNoteSocketRow(msg);
    if (_chatMessageGone(msg)) { _chatObserveRemoved([msg], 'global'); return; }
    const ev = _chatEventOf(msg);
    if ((!ev && msg.type !== 'chat') || !_chatKeep(msg, 'global', !_loadingHistory)) return;
    if (!ev) { msg = _deployRowForSurface(msg); if (!msg) return; }

    const hasStreamChannel = !!msg.stream_channel;

    // Filter based on settings:
    // - showAllStreamsInStream: show everything (global + all streams)
    // - showGlobalInStream only: show global messages (those WITHOUT stream_channel)
    if (!chatSettings.showAllStreamsInStream && hasStreamChannel) {
        return; // only global messages when showAllStreams is off
    }

    // Don't duplicate messages from the channel we're currently viewing (its own
    // messages already render in the main timeline). Works live AND offline. The
    // local copy always takes precedence over the cross-feed one.
    // Fallback chain matters: in a popout pinned to an expired stream id,
    // currentStreamData is empty — chatChannel (set by the history load) and the
    // joined channel user id still identify the channel, so compare those too or
    // every own message renders twice (local + cross-feed copy).
    if (hasStreamChannel || msg.channel_user_id) {
        const currentStreamChannel = (currentStreamData && currentStreamData.username)
            || (typeof currentChannelUsername !== 'undefined' && currentChannelUsername)
            || (typeof chatChannel !== 'undefined' && chatChannel)
            || null;
        if (hasStreamChannel && currentStreamChannel) {
            const currentChannelNorm = String(currentStreamChannel).trim().toLowerCase();
            const sourceChannelNorm = String(msg.stream_channel).trim().toLowerCase();
            if (currentChannelNorm && currentChannelNorm === sourceChannelNorm) {
                return;
            }
        }
        if (msg.channel_user_id && typeof chatChannelUserId !== 'undefined' && chatChannelUserId
            && Number(msg.channel_user_id) === Number(chatChannelUserId)) {
            return;
        }
    }

    // Render into the ACTIVE chat container (live sidebar, offline chat, or broadcast).
    const { messages: container } = getChatEl();
    if (!container) return;

    // Socket-only notices must survive the history swap too.
    if (_chatHydrating && !_loadingHistory) _chatQueuePending(_chatLiveCrossfeedDuringHydrate, msg);
    if (_chatRowAlreadyRendered(container, _chatId(msg.id), 'global')) return;
    if (ev) { renderChatEventCard(ev, { isGlobal: true, delivery: { msg, scope: 'global' } }); return; }

    const el = _buildCrossfeedEl(msg);
    if (!el) return;

    // Auto-scroll management
    if (!_chatUserScrolledUp) {
        container.appendChild(el);
        container.scrollTop = container.scrollHeight;
    } else {
        container.appendChild(el);
        _onNewChatMessageWhileScrolledUp();
    }
    // Trim old messages
    const extra = _chatRowCount(container) - 500;
    if (extra > 0) _chatDropOldest(container, extra);
}

// Build a cross-feed (.chat-msg-crossfeed) element — shared by the live global feed
// AND history rehydration so global messages look identical whether live or reloaded.
// Parse a chat message timestamp as UTC. Live messages arrive as ISO (with 'Z'); history from
// SQLite arrives as a bare "YYYY-MM-DD HH:MM:SS" (UTC, no zone) which `new Date()` would wrongly
// read as LOCAL time. Normalise both so every render path shows the same, correct time.
function _parseMsgTime(raw) {
    if (raw == null || raw === '') return new Date();
    if (raw instanceof Date) return raw;
    if (typeof raw === 'number') return new Date(raw);
    const s = String(raw);
    const isUTC = s.includes('Z') || s.includes('+') || s.includes('T');
    return new Date(isUTC ? s : s.replace(' ', 'T') + 'Z');
}

/**
 * True when a chat line's expiry (auto_delete_at) has passed, so no panel may draw it (plan card 44, CHAT-UX-02).
 * Chat no longer pushes such a line live (OpenVibe.Chat#1030) and its history reads leave it out; this covers a Chat
 * release from before that (a relay's late retry, Global's mirror copy) and this browser's cached copy of a room.
 * A socket line is judged against the server's own send time (its `timestamp`), so a browser clock that runs fast
 * never hides a live line; pass `now` to judge by another clock. No zone means UTC; an expiry that cannot be read
 * counts as passed, as Chat reads it.
 */
function _chatLineExpired(msg, now) {
    const raw = msg && msg.auto_delete_at;
    if (raw == null || raw === '') return false;
    const at = typeof raw === 'string' ? _parseMsgTime(raw).getTime() : NaN;
    if (!Number.isFinite(at)) return true;
    let ref = now != null ? Number(now) : (msg.timestamp ? _parseMsgTime(msg.timestamp).getTime() : NaN);
    if (!Number.isFinite(ref)) ref = Date.now();
    return !(at > ref);
}

function _buildCrossfeedEl(msg) {
    const deploy = msg.message_type === 'system' ? _deployFromRow(msg) : null;
    if (deploy) { const card=renderDeployCard(deploy,{detached:true}); if(card) _chatMarkRow(card,msg,'global'); return card || null; }
    const hasStreamChannel = !!msg.stream_channel;
    const el = document.createElement('div');
    el.className = 'chat-msg chat-msg-crossfeed';
    el.dataset.room = chatLineRoom(msg);   // always: a forwarded line is never the viewed room's by default
    let sourceBadge = '';
    if (hasStreamChannel) {
        // Real anchor so middle-click / ctrl-click opens the stream in a new tab; left-click stays SPA.
        const chUrl = '/@' + esc(msg.stream_channel);
        sourceBadge = `<a class="chat-crossfeed-badge chat-crossfeed-stream" style="text-decoration:none" title="From ${esc(msg.stream_channel)}'s stream" href="${chUrl}" onclick="return handleLinkClick(event, '${chUrl}')"><i class="fa-solid fa-tower-broadcast"></i> ${esc(msg.stream_channel)}</a> `;
    } else {
        sourceBadge = `<a class="chat-crossfeed-badge chat-crossfeed-global" style="text-decoration:none" title="Open Global Chat" href="/chat" onclick="return handleLinkClick(event, '/chat')"><i class="fa-solid fa-globe"></i> Global</a> `;
    }
    const badge = chatSettings.showBadges ? getBadgeHTML(msg.role) : '';
    let nameColor = relayColorFor(msg) || msg.color || msg.profile_color || getRoleColor(msg.role);
    if (chatSettings.readableColors || _chatLightTheme()) nameColor = ensureReadableColor(nameColor);
    const displayName = esc(chatPersonLabel(msg));
    const _relayPlatform = (msg.source_platform || parseRelayUsername(msg.username || msg.displayName || '').platform || '').toLowerCase();
    const _relayBadge = relayBadgeHTML(_relayPlatform);
    const _aiBadge = window.ovChatAiMark.html(msg);
    const _visibleName = _relayBadge ? esc((msg.username || msg.displayName || '').replace(/^\[[^\]]+\]\s*/, '')) : displayName;
    const rawText = msg.message || msg.text || '';
    const text = (typeof parseEmotes === 'function') ? parseEmotes(rawText) : esc(rawText);
    let tsHtml = '';
    if (chatSettings.showTimestamps) {
        const tsSource = _parseMsgTime(msg.timestamp);
        const tsOpts = chatSettings.timestampFormat === '24h'
            ? { hour: 'numeric', minute: '2-digit', hour12: false }
            : { hour: 'numeric', minute: '2-digit' };
        tsHtml = `<span class="chat-time-inline">${ovDateText(tsSource, [], tsOpts)}</span> `;
    }
    // Make crossfeed names clickable like normal chat: flag relay messages so they
    // get the relay context menu (AI insight / chat logs / mod), and carry the ids
    // real + anon users need for their menus.
    const isRelayMsg = msg.role === 'external' || isRelayPlatform(msg.source_platform) || !!_relayBadge;
    if (isRelayMsg) { el.dataset.isRelay = '1'; el.dataset.sourcePlatform = _relayPlatform || msg.source_platform || ''; }
    _chatMarkRow(el, msg, 'global');
    const cfUserId = msg.user_id || '';
    const cfIsAnon = !cfUserId && !isRelayMsg;
    const cfCore = msg.core_username || (isRelayMsg ? '' : (msg.username || ''));
    const cfNameAttrs = chatNameAttrs(msg);
    el.innerHTML = `${tsHtml}${sourceBadge}${badge}${_relayBadge}${_aiBadge}<span class="chat-name" style="color:${nameColor}" data-username="${esc(chatRawUsername(msg))}" data-core-username="${esc(cfCore)}" data-user-id="${esc(String(cfUserId))}" data-anon="${cfIsAnon ? '1' : ''}"${cfNameAttrs} oncontextmenu="showChatContextMenu(event)" onclick="showChatContextMenu(event)">${_visibleName}</span>: <span class="chat-text">${text}</span>${msg.edited_at ? `<small class="chat-edited" title="Edited at ${esc(new Date(msg.edited_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}">edited</small>` : ''}`;
    _chatLinkTerms(el);
    if (msg.id && (!msg.message_type || msg.message_type === 'chat') && typeof currentUser !== 'undefined' && currentUser && Number(msg.user_id) === Number(currentUser.id)) {
        el._ovMsg = { id: msg.id, username: msg.username, display_name: msg.display_name || msg.displayName || null,
            source_platform: msg.source_platform || null, role: msg.role || null, user_id: msg.user_id, message: chatReplySnippet(rawText) };
        el._ovRaw = rawText;
        _chatActions(el).appendChild(_chatActionBtn('chat-edit-btn', 'fa-pen', 'Edit your message'));
        _chatActions(el).appendChild(_chatActionBtn('chat-delete-btn', 'fa-trash-can', 'Delete your message'));
        el.classList.add('chat-msg-hoverable');
    } else if (msg.id) {
        // Someone else's line: what the name menu's Reply needs (who and what), with no claim to edit or delete it
        el._ovReply = { id: msg.id, username: msg.username, display_name: msg.display_name || msg.displayName || null,
            source_platform: msg.source_platform || null, role: msg.role || null, user_id: msg.user_id || null, message: chatReplySnippet(rawText) };
    }
    if (msg.id) _chatRowReply(el, _chatMessageReply(msg, rawText));
    const eventQuote = _chatNewQuote(msg.reply_to); if (eventQuote) el.prepend(eventQuote);
    _chatRelayLine(el, msg);
    if (msg.held && msg.held.why) _chatMarkHeld(el, msg.held.why);   // the same marks as in its own room (buildChatMessageEl)
    _applyKnownDecor(el);
    return el;
}

/**
 * Freeze a GIF emote by drawing its first frame onto a canvas and replacing the src.
 */
function freezeGifEmote(img) {
    if (img._frozen) return;
    img._frozen = true;
    img._origSrc = img.src;
    const freeze = () => {
        try {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth || 28;
            c.height = img.naturalHeight || 28;
            c.getContext('2d').drawImage(img, 0, 0);
            img.src = c.toDataURL('image/png');
        } catch { /* CORS — leave as-is, CSS will hide animation */ }
    };
    if (img.complete) freeze();
    else img.addEventListener('load', freeze, { once: true });
}

function updateViewerCount(count, streamId) {
    // The channel player's count, which adds the restream platforms' viewers to it (app-channel.js).
    if (typeof setLiveViewerCount === 'function') setLiveViewerCount('chat', count, streamId);
}

/**
 * Update the viewer count badge in the live stream tab for a given stream.
 */
function updateTabViewerCount(streamId, count) {
    if (!streamId) return;
    const tab = document.querySelector(`.live-tab[data-stream-id="${streamId}"]`);
    if (!tab) return;
    // Chat counts OpenVibe's people only; the tab's number also has the restreams and the counted AI viewers
    // (data-rest, app-channel.js), and its "· N AI" note stays.
    const n = tab.querySelector('.live-tab-viewers .live-tab-n');
    if (n) n.textContent = String(Math.max(0, Number(count) || 0) + (Number(tab.dataset.rest) || 0));
}

function viewProfile(username) {
    if (username.startsWith('anon')) return;
    navigate(typeof channelPath === 'function' ? channelPath(username) : `/@${username}`);
}

function formatNumber(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return String(n);
}

function timeAgoShort(dateStr) {
    const d = new Date(dateStr.includes('T') ? dateStr : dateStr.replace(' ', 'T') + 'Z');
    const diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 60) return 'just now';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    if (diff < 2592000) return Math.floor(diff / 86400) + 'd ago';
    if (diff < 31536000) return Math.floor(diff / 2592000) + 'mo ago';
    return Math.floor(diff / 31536000) + 'y ago';
}

/* ── Per-channel chat limits (max message length + max TTS length) ── */
let _channelChatLimits = { max_message_length: 500, tts_max_length: 200 };
function applyChatLimits(limits) {
    if (limits && typeof limits === 'object') {
        _channelChatLimits = {
            max_message_length: Math.max(1, Number(limits.max_message_length) || 500),
            tts_max_length: Math.max(10, Number(limits.tts_max_length) || 200),
        };
    }
    window._channelChatLimits = _channelChatLimits;
    // Cap the chat input(s) to the streamer's max message length.
    ['chat-input', 'fullscreen-chat-input', 'offline-chat-input', 'pc-input'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.setAttribute('maxlength', String(_channelChatLimits.max_message_length));
    });
    // Refresh the streamer settings popover if it's open.
    if (typeof _syncChatLimitsPopover === 'function') _syncChatLimitsPopover();
}
function _ttsMaxLen() { return (window._channelChatLimits && window._channelChatLimits.tts_max_length) || 200; }

// Streamer/mod control: show the "Chat limits" button + remember which channel to save to.
let _chatLimitsChannelId = null;
function setChatLimitsContext(channelId, canManage) {
    _chatLimitsChannelId = channelId || null;
    document.querySelectorAll('.chat-limits-btn').forEach(b => { b.style.display = (canManage && channelId) ? '' : 'none'; });
    if (!canManage) { const p = document.getElementById('chat-limits-popover'); if (p) p.remove(); }
}
function _syncChatLimitsPopover() {
    const L = window._channelChatLimits || {};
    const a = document.getElementById('clp-maxmsg'), b = document.getElementById('clp-maxtts');
    if (a && L.max_message_length) a.value = L.max_message_length;
    if (b && L.tts_max_length) b.value = L.tts_max_length;
}
function toggleChatLimitsPopover(btn) {
    const existing = document.getElementById('chat-limits-popover');
    if (existing) { existing.remove(); return; }
    const L = window._channelChatLimits || { max_message_length: 500, tts_max_length: 200 };
    const _msgCap = (currentUser?.role === 'admin') ? 6000 : 4000;
    const pop = document.createElement('div');
    pop.id = 'chat-limits-popover';
    pop.className = 'chat-limits-popover';
    pop.innerHTML = `
        <div class="clp-title"><i class="fa-solid fa-sliders"></i> Chat limits</div>
        <label class="clp-row"><span>Max message length</span><input type="number" id="clp-maxmsg" min="1" max="${_msgCap}" value="${Number(L.max_message_length) || 500}"></label>
        <label class="clp-row"><span>Max TTS length</span><input type="number" id="clp-maxtts" min="10" max="1200" value="${Number(L.tts_max_length) || 200}"></label>
        <div class="clp-actions"><button class="btn btn-small btn-primary" onclick="saveChatLimits()"><i class="fa-solid fa-check"></i> Save</button></div>
        <div class="clp-hint">Applies to everyone in your chat.</div>`;
    document.body.appendChild(pop);
    const r = btn.getBoundingClientRect();
    pop.style.position = 'fixed';
    pop.style.left = Math.min(Math.max(8, r.left), window.innerWidth - pop.offsetWidth - 8) + 'px';
    pop.style.bottom = (window.innerHeight - r.top + 8) + 'px';
    setTimeout(() => {
        const closer = (e) => { if (!pop.contains(e.target) && !e.target.closest('.chat-limits-btn')) { pop.remove(); document.removeEventListener('click', closer); } };
        document.addEventListener('click', closer);
    }, 0);
}
async function saveChatLimits() {
    if (!_chatLimitsChannelId) { toast('No channel selected', 'error'); return; }
    const _msgCap = (currentUser?.role === 'admin') ? 6000 : 4000;
    const maxmsg = Math.min(_msgCap, Math.max(1, parseInt(document.getElementById('clp-maxmsg')?.value, 10) || 500));
    const maxtts = Math.min(1200, Math.max(10, parseInt(document.getElementById('clp-maxtts')?.value, 10) || 200));
    try {
        await api(`/chat/channels/${_chatLimitsChannelId}/moderation`, { method: 'PUT', body: { max_message_length: maxmsg, tts_max_length: maxtts } });
        applyChatLimits({ max_message_length: maxmsg, tts_max_length: maxtts });
        toast('Chat limits saved', 'success');
        document.getElementById('chat-limits-popover')?.remove();
    } catch (e) { toast(e.message || 'Failed to save chat limits', 'error'); }
}

/* ── TTS ──────────────────────────────────────────────────────── */

/** Browser-side TTS using SpeechSynthesis API (Self TTS / legacy fallback) */
function speakTTS(text, voiceFX, username) {
    if (!('speechSynthesis' in window)) return;
    // "." prefix = TTS explicitly skipped (regardless of any per-viewer setting).
    if (String(text || '').trimStart().startsWith('.')) return;
    // Replace real links with TTS-friendly descriptions (shared with broadcast.js + server).
    let cleanText = OpenVibeChat.ttsReplaceLinks(_spoilFree(text), username);
    // Cap TTS to the streamer's max TTS length.
    const _ttsMax = _ttsMaxLen();
    if (cleanText.length > _ttsMax) cleanText = cleanText.slice(0, _ttsMax);
    // 12-11: openvibe-shared's speech engine where the navbar has loaded it (pieces under Chrome's 15-second cut, a stuck
    // end given up, the engine opened by the first tap); the browser's own otherwise.
    if (window.OVCompat && window.OVCompat.speech && window.OVCompat.speech.available) {
        window.OVCompat.speech.speak(cleanText, { rate: voiceFX?.rate || 1, pitch: voiceFX?.pitch || 1, volume: (chatSettings.ttsVolume || 80) / 100 });
        return;
    }
    const utter = new SpeechSynthesisUtterance(cleanText);
    utter.rate = voiceFX?.rate || 1;
    utter.pitch = voiceFX?.pitch || 1;
    utter.volume = (chatSettings.ttsVolume || 80) / 100;
    speechSynthesis.speak(utter);
}

// ── One player for chat's sounds and voices (12-12, Maticus: "mobile cuts off soundbytes audio before they finish playing
// and maybe tts too"). Each clip made its own AudioContext and closed it the moment its element said "ended"; on a phone
// the clip's last part is still on its way out then (phone speakers and Bluetooth hold 0.1-0.5 s, the pitch shifter
// another 0.1 s), and closing the context threw it away. Now one context for the page, woken by any tap; a clip lets go
// of its nodes only after that tail has played, and the next clip waits for it. A context that cannot run yet (no tap)
// plays the clip straight from its element rather than silently.
let _sfxCtx = null;
function _sfxContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!_sfxCtx || _sfxCtx.state === 'closed') { try { _sfxCtx = new AC(); } catch { _sfxCtx = null; } }
    return _sfxCtx;
}
function _sfxWake() { if (_sfxCtx && _sfxCtx.state === 'suspended') _sfxCtx.resume().catch(() => {}); }
for (const t of ['pointerdown', 'keydown', 'touchend']) document.addEventListener(t, _sfxWake, { capture: true, passive: true });
/** Milliseconds a clip's last sound is still on its way out after its element ends. */
function _sfxTailMs(ctx, shifted) {
    const lat = Math.max(0, Number(ctx && ctx.outputLatency) || 0) + Math.max(0, Number(ctx && ctx.baseLatency) || 0);
    return Math.round((Math.min(1.2, lat) + (shifted ? 0.2 : 0) + 0.25) * 1000);
}
/**
 * Play one clip at a volume (0-1) and a pitch shift (units, 100 = +1 octave); done(err) once, after its sound has really
 * finished. err: null; a NotAllowedError (no tap yet: the caller requeues); or { kind: 'media' } (its source refused).
 */
function _sfxPlay(audio, { volume = 1, pitchShift = 0 } = {}, done) {
    let over = false;
    const finish = (err, afterMs = 0) => { if (over) return; over = true; setTimeout(() => done(err || null), afterMs); };
    const mediaErr = () => Object.assign(new Error('the clip did not load'), { kind: 'media' });
    const direct = () => {
        try { audio.volume = Math.max(0, Math.min(1, volume)); } catch { /* read-only on iOS */ }
        audio.onended = () => finish(null, 150);
        audio.onerror = () => finish(mediaErr());
        audio.play().catch((e) => finish(e || new Error('play')));
    };
    const ctx = _sfxContext();
    if (!ctx) { direct(); return; }
    let started = false;
    const go = () => {
        if (started) return;
        started = true;
        if (ctx.state !== 'running') { direct(); return; }
        const nodes = [];
        let shifter = null;
        const release = () => { if (shifter) shifter.stop(); for (const n of nodes) { try { n.disconnect(); } catch { /* */ } } };
        try {
            const source = ctx.createMediaElementSource(audio);
            nodes.push(source);
            const gain = ctx.createGain();
            gain.gain.value = volume;
            nodes.push(gain);
            if (pitchShift) {
                try {
                    shifter = _createJunglePitchShifter(ctx);
                    shifter.setPitchOffset(pitchShift / 100);
                    source.connect(shifter.input);
                    shifter.output.connect(gain);
                } catch { if (shifter) shifter.stop(); shifter = null; source.connect(gain); }
            } else {
                source.connect(gain);
            }
            gain.connect(ctx.destination);
        } catch { release(); direct(); return; }
        audio.onended = () => { const ms = _sfxTailMs(ctx, !!shifter); setTimeout(release, ms); finish(null, ms); };
        audio.onerror = () => { release(); finish(mediaErr()); };
        audio.play().catch((e) => { release(); finish(e || new Error('play')); });
    };
    if (ctx.state === 'running') go();
    else { ctx.resume().then(go, go); setTimeout(go, 400); }
}
// ── end of the one player

/** Server-synthesized TTS audio playback queue */
let _ttsAudioQueue = [];
let _ttsAudioPlaying = false;

/**
 * Set playback SPEED as a pure tempo change (pitch preserved) so it stays
 * independent of the pitch shifter below. "!sound 2" → 2× tempo, same pitch.
 */
function _setSoundSpeed(audio, speedMod) {
    const s = Math.max(0.25, Math.min(4.0, Number(speedMod) || 1.0));
    audio.playbackRate = s;
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
    audio.webkitPreservesPitch = true;
}

// ── Real-time PITCH shifter (independent of speed) ───────────────────────
// Compact version of the classic Web Audio "Jungle" pitch shifter: two
// crossfaded, sawtooth-modulated delay lines. setPitchOffset(o) shifts by
// o octaves (o≈[-1,1]); pitchShift units map o = units/100 (100 = +1 octave).
function _jungleFadeBuffer(context, activeTime, fadeTime) {
    const length1 = activeTime * context.sampleRate;
    const length = length1 + fadeTime * context.sampleRate;
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const p = buffer.getChannelData(0);
    const fadeLength = fadeTime * context.sampleRate;
    const fadeIndex1 = fadeLength;
    const fadeIndex2 = length1 - fadeLength;
    for (let i = 0; i < length1; ++i) {
        let v;
        if (i < fadeIndex1) v = Math.sqrt(i / fadeLength);
        else if (i >= fadeIndex2) v = Math.sqrt(1 - (i - fadeIndex2) / fadeLength);
        else v = 1;
        p[i] = v;
    }
    for (let i = length1; i < length; ++i) p[i] = 0;
    return buffer;
}
function _jungleDelayBuffer(context, activeTime, fadeTime, shiftUp) {
    const length1 = activeTime * context.sampleRate;
    const length = length1 + fadeTime * context.sampleRate;
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const p = buffer.getChannelData(0);
    for (let i = 0; i < length1; ++i) p[i] = shiftUp ? (length1 - i) / length : i / length;
    for (let i = length1; i < length; ++i) p[i] = 0;
    return buffer;
}
function _createJunglePitchShifter(context) {
    const delayTime = 0.100, fadeTime = 0.050, bufferTime = 0.100;
    const input = context.createGain();
    const output = context.createGain();

    const mod1 = context.createBufferSource(), mod2 = context.createBufferSource();
    const mod3 = context.createBufferSource(), mod4 = context.createBufferSource();
    const shiftDown = _jungleDelayBuffer(context, bufferTime, fadeTime, false);
    const shiftUp = _jungleDelayBuffer(context, bufferTime, fadeTime, true);
    mod1.buffer = shiftDown; mod2.buffer = shiftDown; mod3.buffer = shiftUp; mod4.buffer = shiftUp;
    mod1.loop = mod2.loop = mod3.loop = mod4.loop = true;

    const mod1Gain = context.createGain(), mod2Gain = context.createGain();
    const mod3Gain = context.createGain(), mod4Gain = context.createGain();
    mod3Gain.gain.value = 0; mod4Gain.gain.value = 0;
    mod1.connect(mod1Gain); mod2.connect(mod2Gain); mod3.connect(mod3Gain); mod4.connect(mod4Gain);

    const modGain1 = context.createGain(), modGain2 = context.createGain();
    mod1Gain.connect(modGain1); mod3Gain.connect(modGain1);
    mod2Gain.connect(modGain2); mod4Gain.connect(modGain2);

    const delay1 = context.createDelay(), delay2 = context.createDelay();
    modGain1.connect(delay1.delayTime); modGain2.connect(delay2.delayTime);

    const fade1 = context.createBufferSource(), fade2 = context.createBufferSource();
    const fadeBuffer = _jungleFadeBuffer(context, bufferTime, fadeTime);
    fade1.buffer = fadeBuffer; fade2.buffer = fadeBuffer;
    fade1.loop = true; fade2.loop = true;
    const mix1 = context.createGain(), mix2 = context.createGain();
    mix1.gain.value = 0; mix2.gain.value = 0;
    fade1.connect(mix1.gain); fade2.connect(mix2.gain);

    input.connect(delay1); input.connect(delay2);
    delay1.connect(mix1); delay2.connect(mix2);
    mix1.connect(output); mix2.connect(output);

    const t = context.currentTime + 0.050;
    const t2 = t + bufferTime - fadeTime;
    mod1.start(t); mod2.start(t2); mod3.start(t); mod4.start(t2);
    fade1.start(t); fade2.start(t2);

    return {
        input, output,
        stop() {
            for (const s of [mod1, mod2, mod3, mod4, fade1, fade2]) { try { s.stop(); } catch { /* */ } }
            try { input.disconnect(); output.disconnect(); } catch { /* */ }
        },
        setPitchOffset(mult) {
            const up = mult > 0;
            mod1Gain.gain.value = up ? 0 : 1;
            mod2Gain.gain.value = up ? 0 : 1;
            mod3Gain.gain.value = up ? 1 : 0;
            mod4Gain.gain.value = up ? 1 : 0;
            const g = 0.5 * delayTime * Math.abs(mult);
            modGain1.gain.value = g;
            modGain2.gain.value = g;
        },
    };
}

// Last line of defense against double TTS: the SAME utterance delivered twice (two
// sockets in one tab, a re-broadcast) plays once. Keyed by the server's per-message
// ttsKey — so a user legitimately typing the same text again IS read again. The
// content fallback for keyless payloads uses a 2s window: wide enough for a racing
// double delivery, far too narrow to eat a real repeat.
const _recentTtsPlays = new Map();
function _ttsRecentlyPlayed(msg) {
    const keyed = !!msg.ttsKey;
    const key = keyed ? `k:${msg.ttsKey}` : `${msg.username || ''}|${String(msg.message || msg.text || '').slice(0, 200)}`;
    const windowMs = keyed ? 30000 : 2000;
    const now = Date.now();
    const last = _recentTtsPlays.get(key);
    if (last && now - last < windowMs) return true;
    _recentTtsPlays.set(key, now);
    if (_recentTtsPlays.size > 200) {
        for (const [k, t] of _recentTtsPlays) if (now - t > 60000) _recentTtsPlays.delete(k);
    }
    return false;
}

function playTTSAudio(msg) {
    if (msg.engine !== 'browser' && (!msg.audio || !msg.mimeType)) return;
    // "." prefix = TTS explicitly skipped.
    if (String(msg.message || msg.text || '').trimStart().startsWith('.')) return;
    if (msg.type === 'tts-audio' && _ttsRecentlyPlayed(msg)) return;
    _ttsAudioQueue.push(msg);
    _processTTSAudioQueue();
}

// Autoplay-policy recovery: a tab promoted to TTS speaker that never saw a user
// gesture gets its audio.play() rejected (NotAllowedError) — without this the queue
// would silently drop messages. Requeue and drain on the first interaction.
let _ttsUnlockArmed = false;
function _handleTtsPlayBlocked(msg, cleanupUrl) {
    try { if (cleanupUrl) URL.revokeObjectURL(cleanupUrl); } catch { /* */ }
    _ttsAudioQueue.unshift(msg);
    _ttsAudioPlaying = false;
    if (_ttsUnlockArmed) return;
    _ttsUnlockArmed = true;
    const resume = () => {
        _ttsUnlockArmed = false;
        document.removeEventListener('pointerdown', resume, true);
        document.removeEventListener('keydown', resume, true);
        _processTTSAudioQueue();
    };
    document.addEventListener('pointerdown', resume, true);
    document.addEventListener('keydown', resume, true);
    // Cap the backlog so a long-unattended tab doesn't burst-read 50 messages later.
    if (_ttsAudioQueue.length > 5) _ttsAudioQueue = _ttsAudioQueue.slice(-5);
}

function _processTTSAudioQueue() {
    if (_ttsAudioPlaying || _ttsAudioQueue.length === 0) return;
    _ttsAudioPlaying = true;
    const msg = _ttsAudioQueue.shift();
    if (msg.engine === 'browser') {
        const next = () => { _ttsAudioPlaying = false; _processTTSAudioQueue(); };
        if (!window.speechSynthesis) { next(); return; }
        // One person's share of the day, or what OpenVibe spends on cloud voices: both say until when.
        if (msg.notice && (msg.code === 'ai.allowance_spent' || msg.code === 'ai.speech_cap_reached')) {
            const whose = msg.code === 'ai.allowance_spent' ? (msg.sender_key || msg.username || '') : 'everybody';
            const key = 'ov:voice-notice:' + whose + ':' + String(msg.retryAt || '').slice(0, 10);
            const at = msg.retryAt ? new Date(msg.retryAt) : null;
            const far = at && at - Date.now() > 86400000;
            const until = at && !isNaN(at) ? ` until ${ovDateText(at, [], far ? { month: 'long', day: 'numeric' } : { hour: 'numeric', minute: '2-digit' })}` : ' for now';
            try { if (!sessionStorage.getItem(key)) { addSystemMessage(`Using this device’s voice${until}: the free cloud voices for ${far ? 'this month' : 'today'} are used up.`); sessionStorage.setItem(key, '1'); } } catch { /* storage unavailable */ }
        }
        const text = OpenVibeChat.ttsReplaceLinks(_spoilFree(msg.message || msg.text || ''), msg.username).slice(0, _ttsMaxLen());
        if (window.OVCompat?.speech?.available) {
            Promise.resolve(window.OVCompat.speech.speak(text, { volume: (chatSettings.ttsVolume ?? 80) / 100 })).then(result => result === 'locked' ? _handleTtsPlayBlocked(msg) : next(), next);
        } else {
            const utter = new SpeechSynthesisUtterance(text);
            utter.volume = (chatSettings.ttsVolume ?? 80) / 100;
            let ended = false;
            const done = () => { if (ended) return; ended = true; clearTimeout(timer); next(); };
            const timer = setTimeout(done, Math.max(4000, text.length * 150));
            utter.onend = done;
            utter.onerror = (event) => { if (event.error === 'not-allowed') { ended = true; clearTimeout(timer); _handleTtsPlayBlocked(msg); } else done(); };
            speechSynthesis.speak(utter);
        }
        return;
    }
    try {
        const binaryStr = atob(msg.audio);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
        const blob = new Blob([bytes], { type: msg.mimeType });
        // A retry after the element rejected the blob URL plays from a data: URL instead
        // (some browsers/shields block blob audio; CSP allows both).
        const url = msg._forceDataUrl ? `data:${msg.mimeType};base64,${msg.audio}` : URL.createObjectURL(blob);
        const _revoke = () => { if (!msg._forceDataUrl) URL.revokeObjectURL(url); };
        const audio = new Audio(url);
        // Sound clips (!sound / soundboard) use the independent sound volume; TTS uses TTS volume.
        const _isSoundClip = msg.type === 'soundboard-audio' || msg.message_type === 'channel-sound' || msg.message_type === 'soundboard';
        const _volPref = _isSoundClip ? chatSettings.soundVolume : chatSettings.ttsVolume;
        const volume = (Number.isFinite(_volPref) ? _volPref : 80) / 100;
        // Speed = tempo (pitch preserved); pitch = independent shift (units, 100=+1oct)
        const speedMod = msg.speed || 1.0;
        const pitchShift = Number(msg.pitchShift || 0);
        _setSoundSpeed(audio, speedMod);
        // The page's one player (Web Audio gain: Audio.volume is unreliable on PipeWire/Steam Deck), to the clip's real end.
        _sfxPlay(audio, { volume, pitchShift }, (err) => {
            if (err && err.name === 'NotAllowedError') { _handleTtsPlayBlocked(msg, url); return; }
            _revoke();
            // A source the element refused (some browsers/shields block blob audio) is tried once more as a data: URL.
            if (err && err.kind === 'media' && !msg._forceDataUrl) { msg._forceDataUrl = true; _ttsAudioQueue.unshift(msg); }
            _ttsAudioPlaying = false;
            _processTTSAudioQueue();
        });
    } catch {
        _ttsAudioPlaying = false;
        _processTTSAudioQueue();
    }
}

/** Cancel all TTS (both browser and server audio) */
function cancelAllTTS() {
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    _ttsAudioQueue = [];
    _ttsAudioPlaying = false;
}

/** Toggle TTS on/off from the chat input button */
function toggleChatTTS(btn) {
    const key = getChatTTSSettingKey({ button: btn });
    chatSettings[key] = !chatSettings[key];
    saveChatSettings();
    if (btn) {
        const enabled = !!chatSettings[key];
        btn.classList.toggle('tts-active', enabled);
        btn.title = enabled ? 'TTS On (click to mute)' : 'TTS Off (click to enable)';
    }
    if (!chatSettings[key]) cancelAllTTS();
}

/** Update TTS toggle button state (called after settings load) */
function syncTTSToggleButtons() {
    document.querySelectorAll('.chat-tts-toggle').forEach(btn => {
        const enabled = isChatTTSEnabled({ button: btn });
        btn.classList.toggle('tts-active', enabled);
        btn.title = enabled ? 'TTS On (click to mute)' : 'TTS Off (click to enable)';
    });
}

/* ── Chat settings panel ──────────────────────────────────────── */
function toggleChatSettings(btn) {
    // Find the closest chat container (sidebar, global, offline, broadcast)
    let container = btn ? btn.closest('.chat-sidebar, .offline-global-chat, .global-chat-main') : null;
    // Popout window: the gear sits in the page header OUTSIDE the chat column — use
    // the column, so the popout gets the exact same settings panel as everywhere else.
    if (!container && document.getElementById('pc-msgs')) container = document.querySelector('.pc-chat-col');
    if (!container) return;
    let panel = container.querySelector('.chat-settings-panel');
    if (panel) {
        panel.remove();
        chatSettingsPanelOpen = false;
        return;
    }
    chatSettingsPanelOpen = true;
    panel = document.createElement('div');
    panel.className = 'chat-settings-panel';
    panel.innerHTML = buildSettingsPanelHTML();
    // Insert after chat-header
    const header = container.querySelector('.chat-header, .global-chat-header');
    if (header) {
        header.after(panel);
    } else {
        container.prepend(panel);
    }
    syncSettingsPanelUI();
    _voiceRow(panel.querySelector('[data-voice-row]'));
    _keepMineRow(panel);
    // Close when clicking outside (the voice picker opens in the page's top layer: inside too)
    setTimeout(() => {
        const closer = (e) => {
            if (!panel.contains(e.target) && !e.target.closest('.chat-settings-btn, .ovp, .ovp-veil')) {
                panel.remove();
                chatSettingsPanelOpen = false;
                document.removeEventListener('click', closer);
            }
        };
        document.addEventListener('click', closer);
    }, 0);
}

/**
 * "Keep mine on OpenVibe" (Chat's /api/chat/one-chat/keep-mine): this person's lines never go out with One chat
 * everywhere. Shown only to a signed-in person while Chat has One chat everywhere switched on (`available`).
 */
async function _keepMineRow(panel) {
    const parts = panel ? panel.querySelectorAll('[data-keep-mine]') : [];
    if (!parts.length || !currentUser) return;
    let s = null;
    try { s = await api('/chat/one-chat'); } catch { return; }
    if (!s || s.available !== true || !panel.isConnected) return;
    const input = panel.querySelector('label[data-keep-mine] input');
    input.checked = !!s.keep_mine;
    parts.forEach((n) => { n.hidden = false; });
}

async function _keepMineSet(input) {
    input.disabled = true;
    try {
        const s = await api('/chat/one-chat/keep-mine', { method: 'PUT', body: { keep: input.checked } });
        input.checked = !!(s && s.keep_mine);
    } catch (e) {
        input.checked = !input.checked;
        toast((e && e.message) || 'Could not save that. Try again.', 'error');
    } finally {
        input.disabled = false;
    }
}

function deleteMyChatMessagesNow() {
    if (!chatWs || chatWs.readyState !== WebSocket.OPEN) {
        toast('Chat must be connected before deleting your history', 'error');
        return;
    }
    if (!canUseViewerDeleteAllHere()) {
        toast('This streamer has disabled viewer self-delete for this chat', 'error');
        return;
    }

    const scopeLabel = chatStreamId
        ? 'from this stream chat'
        : 'from your OpenVibe.Live chat history';
    if (!confirm(`Delete all of your messages ${scopeLabel}? This cannot be undone.`)) return;

    chatWs.send(JSON.stringify({
        type: 'self-delete-history',
        streamId: chatStreamId || null,
    }));
}

function buildSettingsPanelHTML() {
    return `
        <div class="csp-section">
            <div class="csp-title"><i class="fa-solid fa-paintbrush"></i> Appearance</div>
            <label class="csp-row">
                <span>Show Timestamps</span>
                <input type="checkbox" data-setting="showTimestamps" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Time Format</span>
                <select data-setting="timestampFormat" onchange="onChatSettingChange(this)">
                    <option value="12h">12 hour</option>
                    <option value="24h">24 hour</option>
                </select>
            </label>
            <label class="csp-row">
                <span>Font Size</span>
                <select data-setting="fontSize" onchange="onChatSettingChange(this)">
                    <option value="small">Small</option>
                    <option value="default">Default</option>
                    <option value="large">Large</option>
                </select>
            </label>
            <label class="csp-row">
                <span>Compact view</span>
                <input type="checkbox" data-setting="compactMode" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Show Avatars</span>
                <input type="checkbox" data-setting="showAvatars" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Show Badges</span>
                <input type="checkbox" data-setting="showBadges" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Readable Colors</span>
                <input type="checkbox" data-setting="readableColors" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Alternating Backgrounds</span>
                <input type="checkbox" data-setting="alternateBackground" onchange="onChatSettingChange(this)">
            </label>
        </div>
        <div class="csp-section">
            <div class="csp-title"><i class="fa-solid fa-face-grin-squint-tears"></i> Emotes</div>
            <label class="csp-row">
                <span>Animated Emotes</span>
                <input type="checkbox" data-setting="animatedEmotes" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Emote Size</span>
                <select data-setting="emoteScale" onchange="onChatSettingChange(this)">
                    <option value="small">Small</option>
                    <option value="default">Default</option>
                    <option value="large">Large</option>
                </select>
            </label>
        </div>
        <div class="csp-section">
            <div class="csp-title"><i class="fa-solid fa-sliders"></i> Behavior</div>
            <div class="csp-row csp-row-friendly">
                <label class="csp-friendly-label"><span>Friendly global chat</span>
                    <input type="checkbox" data-setting="friendlyGlobal" onchange="onChatSettingChange(this)">
                </label>
                <button type="button" class="csp-info-btn" aria-expanded="false" aria-label="About friendly global chat" onclick="_friendlyToggleInfo(this)"><i class="fa-solid fa-circle-info"></i></button>
            </div>
            <p class="csp-info-text" hidden>Hides slurs, hate slogans, threats and sexual content in global chat — on your screen only, with a tap to see it anyway. It's on for your first day so people checking OpenVibe out (including partners) get a good first look. OpenVibe is all for free speech: nothing is deleted and nobody is banned for it, and you can switch it off any time.</p>
            <label class="csp-row">
                <span>Show Deleted Messages</span>
                <input type="checkbox" data-setting="showDeletedMessages" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Show System Messages</span>
                <input type="checkbox" data-setting="showSystemMessages" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row" data-admin-only hidden title="Lines viewers do not see, in red with Show and Delete. Off keeps them out of your own chat; viewers never see them either way.">
                <span>Show lines hidden from viewers</span>
                <input type="checkbox" data-setting="showHeldMessages" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Show stream events</span>
                <input type="checkbox" data-setting="showStreamEvents" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row" title="Show OpenVibe site names and features as light chips in chat. Off leaves the words as plain text.">
                <span>Site and feature chips</span>
                <input type="checkbox" data-setting="chatTermChips" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Highlight @Mentions</span>
                <input type="checkbox" data-setting="mentionHighlight" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Auto-Scroll</span>
                <input type="checkbox" data-setting="autoScroll" onchange="onChatSettingChange(this)">
            </label>
        </div>
        <div class="csp-section">
            <div class="csp-title"><i class="fa-solid fa-user-shield"></i> Privacy</div>
            <label class="csp-row" data-keep-mine hidden>
                <span>Keep mine on OpenVibe</span>
                <input type="checkbox" onchange="_keepMineSet(this)">
            </label>
            <p class="csp-hint" data-keep-mine hidden>Your lines stay here: they never go out to Twitch, Kick or YouTube chats.</p>
            <p class="csp-hint csp-self-delete-hint">Control how long your own messages stay in chat history.</p>
            <label class="csp-row">
                <span>Auto-Delete My Messages</span>
                <select data-setting="autoDeleteMinutes" onchange="onChatSettingChange(this)">
                    <option value="0">Off</option>
                    <option value="3">3 minutes</option>
                    <option value="5">5 minutes</option>
                    <option value="10">10 minutes</option>
                    <option value="30">30 minutes</option>
                    <option value="60">1 hour</option>
                    <option value="360">6 hours</option>
                    <option value="1440">24 hours</option>
                </select>
            </label>
            <div style="margin-top:10px">
                <button class="btn btn-small btn-danger csp-delete-own-btn" onclick="deleteMyChatMessagesNow()">
                    <i class="fa-solid fa-trash-can"></i> Delete All My Messages
                </button>
            </div>
        </div>
        <div class="csp-section">
            <div class="csp-title"><i class="fa-solid fa-bell"></i> Notifications</div>
            <label class="csp-row">
                <span>Flash Tab on @Mention</span>
                <input type="checkbox" data-setting="flashOnMention" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Sound on @Mention</span>
                <input type="checkbox" data-setting="soundOnMention" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Auto-Decline Incoming Calls</span>
                <input type="checkbox" data-setting="autoDeclineCalls" onchange="onChatSettingChange(this)">
            </label>
        </div>
        <div class="csp-section">
            <div class="csp-title"><i class="fa-solid fa-window-restore"></i> Widget</div>
            <label class="csp-row">
                <span>Floating Chat Button</span>
                <input type="checkbox" data-setting="showFloatingChat" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Fullscreen Overlay Chat</span>
                <input type="checkbox" data-setting="fullscreenOverlayChat" onchange="onChatSettingChange(this)">
            </label>
        </div>
        <div class="csp-section">
            <div class="csp-title"><i class="fa-solid fa-tower-broadcast"></i> Cross-Feed</div>
            <p class="csp-hint">Show messages from other sources while watching a stream.</p>
            <label class="csp-row">
                <span>Show Global Chat</span>
                <input type="checkbox" data-setting="showGlobalInStream" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Show All Streams</span>
                <input type="checkbox" data-setting="showAllStreamsInStream" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Show All Chats Under This Streamer</span>
                <input type="checkbox" data-setting="showOtherSlotsInStream" onchange="onChatSettingChange(this)">
            </label>
            <p class="csp-hint" style="margin-top:2px">When this streamer runs several live slots, show chat from all of them. Click a stream title to hop to that slot. Off = only the slot you're watching.</p>
        </div>
        <div class="csp-section">
            <div class="csp-title"><i class="fa-solid fa-volume-high"></i> Text-to-Speech</div>
            <div class="csp-voice" data-voice-row></div>
            <!-- No "Enable TTS" row here — the speaker button under the chat input IS
                 that toggle; a second switch for the same thing just confused people. -->
            <label class="csp-row" title="Controls TTS in your own channel chat while you are live (plays in one tab only, synced across your tabs). Whether your own messages are read aloud is the speaker button under the chat input.">
                <span>TTS On My Channel When Live</span>
                <input type="checkbox" data-setting="streamingTtsEnabled" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row" title="Also read your channel's chat aloud while you are OFFLINE (same one-tab-per-device + cross-tab sync as the live option).">
                <span>TTS On My Channel When Offline</span>
                <input type="checkbox" data-setting="channelTtsAlways" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row" title="The stream's audio already has its chat read aloud (the streamer plays it). Turn this on to also hear it read in this browser.">
                <span>Read TTS Aloud On Channels I Watch</span>
                <input type="checkbox" data-setting="ttsHearWatching" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row" title="On channels you watch, your own messages are not read in your browser (the streamer reads them on the stream, so you would hear them twice). Turn this on to hear them here too, for example to test your voice.">
                <span>Also Read My Own Messages</span>
                <input type="checkbox" data-setting="ttsHearOwn" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>TTS Volume</span>
                <input type="range" min="0" max="100" step="5" data-setting="ttsVolume" onchange="onChatSettingChange(this)" oninput="onChatSettingChange(this)">
            </label>
            <label class="csp-row" title="Play soundboard clips and channel !sound commands (separate from TTS).">
                <span>Chat Sounds</span>
                <input type="checkbox" data-setting="soundsEnabled" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row" title="Volume for chat !sound / soundboard clips — independent of TTS volume.">
                <span>Sound Volume</span>
                <input type="range" min="0" max="100" step="5" data-setting="soundVolume" onchange="onChatSettingChange(this)" oninput="onChatSettingChange(this)">
            </label>
            <div class="csp-sub-title" style="margin-top:8px;font-size:0.8rem;color:var(--text-muted)">TTS Sources</div>
            <label class="csp-row">
                <span>Native chat</span>
                <input type="checkbox" data-setting="ttsSrcNative" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Kick relay</span>
                <input type="checkbox" data-setting="ttsSrcKick" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>YouTube relay</span>
                <input type="checkbox" data-setting="ttsSrcYoutube" onchange="onChatSettingChange(this)">
            </label>
            <label class="csp-row">
                <span>Twitch relay</span>
                <input type="checkbox" data-setting="ttsSrcTwitch" onchange="onChatSettingChange(this)">
            </label>
        </div>
        <div class="csp-footer">
            <button class="btn btn-small" onclick="resetChatSettings()">Reset to Defaults</button>
        </div>
    `;
}

function onChatSettingChange(el) {
    const key = el.dataset.setting;
    if (!key) return;
    if (key === 'autoDeleteMinutes') {
        chatSettings[key] = normalizeChatAutoDeleteMinutes(el.value);
        el.value = String(chatSettings[key]);
    } else if (el.type === 'checkbox') chatSettings[key] = el.checked;
    else if (el.type === 'range') chatSettings[key] = parseInt(el.value, 10);
    else chatSettings[key] = el.value;
    saveChatSettings();
    if (key === 'ttsEnabled' || key === 'streamingTtsEnabled') syncTTSToggleButtons();
    if (key === 'ttsHearWatching' && !chatSettings.ttsHearWatching && typeof cancelAllTTS === 'function') cancelAllTTS();
    if (key === 'showFloatingChat') _fcwUpdateVisibility();
    if (key === 'showGlobalInStream' || key === 'showAllStreamsInStream') _syncGlobalFeed();
    if (key === 'friendlyGlobal') { _friendlyEnsureRules().then(() => { if (getChatEl().isGlobal) hydrateActiveChatHistory(chatStreamId).catch(() => { }); }); }
}

/* ── Your voice: the voice your messages are read in, a sample, and a picker (the library's, loaded when needed) ──
   Free voices come from Chat (GET /api/tts/voices: free, kind, how it sounds; a sample at /voices/:id/sample), the
   ones you have and what you wear from Live's /api/cosmetics/inventory, and a pick goes through PUT /api/cosmetics/voice
   (Inventory is not reachable from this page). Chat's or Inventory's part missing: the voice, and a link instead. */
const VOICE_INVENTORY_URL = 'https://openvibe.my/inventory';
let _voicePickerLoad = null;
let _voicePickNotReady = false;   // Inventory answered 404 to a pick: links from now on, on this page
let _voiceAudio = null;
let _voiceAudioSrc = '';
function _voicePicker() {
    if (window.OpenVibePicker) return Promise.resolve(window.OpenVibePicker);
    if (!_voicePickerLoad) _voicePickerLoad = new Promise((ok, no) => {
        const s = document.createElement('script');
        s.src = (window.ov && ov.url) ? ov.url('/shared/ov-picker.js') : '/shared/ov-picker.js';
        s.onload = () => (window.OpenVibePicker ? ok(window.OpenVibePicker) : no(new Error('no picker')));
        s.onerror = () => { _voicePickerLoad = null; s.remove(); no(new Error('the picker did not load')); };
        document.head.appendChild(s);
    });
    return _voicePickerLoad;
}
function _voiceEl(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function _voiceStop() { if (_voiceAudio) { try { _voiceAudio.pause(); } catch { /* */ } _voiceAudio = null; } _voiceAudioSrc = ''; }

async function _voiceRow(row) {
    if (!row) return;
    row.replaceChildren(_voiceEl('span', 'csp-voice-label', 'Your voice'));
    if (!currentUser) {
        const out = _voiceEl('div', 'csp-voice-line');
        const link = _voiceEl('a', 'btn btn-small csp-voice-act', 'Sign in');
        link.href = '/api/auth/sso/login?next=' + encodeURIComponent(location.pathname + location.search);
        out.append(_voiceEl('span', 'csp-voice-name csp-voice-muted', 'A voice needs an account.'), link);
        row.append(out);
        return;
    }
    const name = _voiceEl('span', 'csp-voice-name', 'Loading…');
    const line = _voiceEl('div', 'csp-voice-line');
    const note = _voiceEl('p', 'csp-voice-note');
    note.setAttribute('role', 'status');
    line.append(name);
    row.append(line, note);
    const [mine, list] = await Promise.all([api('/cosmetics/inventory').catch(() => null), api('/tts/voices').catch(() => null)]);
    if (!row.isConnected) return;
    const voices = Array.isArray(list && list.voices) ? list.voices.filter((v) => v && typeof v.id === 'string') : [];
    const chatReady = voices.some((v) => typeof v.free === 'boolean');
    const byId = new Map(voices.map((v) => [v.id, v]));
    const owned = ((mine && mine.categories && mine.categories.voice) || []).filter((c) => c && c.itemId);
    const nameOf = (id) => (byId.get(id) && byId.get(id).name) || (owned.find((c) => c.itemId === id) || {}).name || id;
    let current = (mine && mine.equipped && mine.equipped.voice) || null;

    const draw = () => {
        name.textContent = current ? nameOf(current) : mine ? 'Picked for your name' : 'Not loaded';
        line.replaceChildren(name);
        if (current && chatReady) {
            const play = _voiceEl('button', 'csp-voice-play');
            play.type = 'button';
            play.setAttribute('aria-label', `Hear ${nameOf(current)}`);
            play.innerHTML = '<i class="fa-solid fa-play" aria-hidden="true"></i>';
            play.onclick = () => {
                const v = byId.get(current);
                const src = v && typeof v.sample === 'string' && /^\/api\/tts\//.test(v.sample) ? v.sample : `/api/tts/voices/${encodeURIComponent(current)}/sample`;
                const again = !!_voiceAudio && _voiceAudioSrc === src;   // a second press stops it
                _voiceStop();
                if (again) return;
                const a = new Audio(src);
                a.volume = Math.max(0, Math.min(1, (Number(chatSettings.ttsVolume) || 0) / 100));
                a.onended = () => { if (_voiceAudio === a) _voiceAudio = null; };
                _voiceAudio = a; _voiceAudioSrc = src;
                a.play().catch(() => { if (_voiceAudio === a) _voiceAudio = null; note.textContent = 'That sample could not play.'; });
            };
            line.append(play);
        }
        if (!chatReady || _voicePickNotReady || !mine) {
            const link = _voiceEl('a', 'btn btn-small csp-voice-act', 'Change');
            link.href = VOICE_INVENTORY_URL; link.target = '_blank'; link.rel = 'noopener';
            link.setAttribute('aria-label', 'Change your voice in your inventory (opens openvibe.my)');
            line.append(link);
            return;
        }
        const change = _voiceEl('button', 'btn btn-small csp-voice-act', 'Change');
        change.type = 'button';
        change.setAttribute('aria-haspopup', 'dialog');
        change.onclick = () => pick(change);
        line.append(change);
    };

    const pick = async (anchor) => {
        let P;
        try { P = await _voicePicker(); } catch { note.textContent = 'The voice list did not load. Try again.'; return; }
        if (!row.isConnected) return;
        const have = new Set(owned.map((c) => c.itemId));
        const sounds = (v) => String(v.sounds || v.description || v.kind || '').slice(0, 80);
        const sections = [
            { title: '', rows: [{ id: '', name: 'A voice picked for my name', line: 'Chat picks one from your name' }] },
            { title: 'Yours', rows: owned.map((c) => ({ id: c.itemId, name: nameOf(c.itemId), line: byId.get(c.itemId) ? sounds(byId.get(c.itemId)) : String(c.desc || '') })) },
            { title: 'Free', rows: voices.filter((v) => v.free === true && v.available !== false && !have.has(v.id)).map((v) => ({ id: v.id, name: v.name || v.id, line: sounds(v) })) },
        ].filter((x) => x.rows.length);
        P.open({
            anchor, title: 'Your voice', intro: 'Chat reads your messages in this voice.', sections, value: current || '', search: true,
            onPick: async (r) => {
                const next = r && r.id ? r.id : null;
                _voiceStop();
                note.textContent = 'Saving…';
                try {
                    await api('/cosmetics/voice', { method: 'PUT', body: { voice: next } });
                    current = next;
                    note.textContent = `Your next message uses ${current ? nameOf(current) : 'a voice picked for your name'}.`;
                } catch (err) {
                    if (err && err.status === 404) { _voicePickNotReady = true; note.textContent = 'Picking here is not ready yet. Change it in your inventory.'; }
                    else note.textContent = (err && err.message) || 'That did not save. Try again.';
                }
                if (row.isConnected) draw();
            },
        });
    };
    draw();
}

function resetChatSettings() {
    chatSettings = { ...CHAT_SETTINGS_DEFAULTS };
    saveChatSettings();
    _syncGlobalFeed();
    syncSettingsPanelUI();
    toast('Chat settings reset to defaults', 'info');
}

/* ── Helpers for mention features ─────────────────────────────── */
function getCurrentUsername() {
    try {
        const token = localStorage.getItem('token');
        if (!token) return null;
        const payload = JSON.parse(atob(token.split('.')[1]));
        return payload.username || payload.name || null;
    } catch { return null; }
}

let _tabFlashInterval = null;
let _originalTitle = document.title;
function flashTabTitle(fromUser) {
    if (document.hasFocus()) return;
    if (_tabFlashInterval) return; // already flashing
    let flash = true;
    _tabFlashInterval = setInterval(() => {
        document.title = flash ? `💬 ${fromUser} mentioned you!` : _originalTitle;
        flash = !flash;
    }, 1000);
    const stopFlash = () => {
        clearInterval(_tabFlashInterval);
        _tabFlashInterval = null;
        document.title = _originalTitle;
        window.removeEventListener('focus', stopFlash);
    };
    window.addEventListener('focus', stopFlash);
}

function playMentionSound() {
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.frequency.value = 800;
        gain.gain.value = 0.15;
        osc.start();
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
        osc.stop(ctx.currentTime + 0.3);
    } catch { }
}

// A light theme (theme-loader sets data-theme-mode): pale name colours there vanish on white, so names are always made
// readable, darkened rather than brightened (contrast probe, 2026-11-01: 1.56:1 for a pale name on Daylight).
function _chatLightTheme() {
    try { return document.documentElement.getAttribute('data-theme-mode') === 'light'; } catch { return false; }
}
// A name's colour readable on the chat it is shown in (12-10, UI note #443: on light chat surfaces #8155e4 was 4.14:1,
// #8d6e44 4.05:1, #4c7f98 3.76:1, because the old rule judged brightness against pure white, not contrast against the
// chat's own background). WCAG contrast against the surface: under 4.5:1 the colour is darkened (a light surface) or
// lightened (a dark one), the least that reaches 4.5:1, its hue kept; a chosen colour is never refused. The surface is
// the chat list's own background (read at most once a second), or one given (the fullscreen overlay is always dark).
const _readableNames = new Map();
let _chatSurface = null, _chatSurfaceAt = 0;
function _rgbOfCss(css) {
    const v = String(css || '').trim();
    let m = /^#([0-9a-f]{3})$/i.exec(v);
    if (m) return [...m[1]].map((x) => parseInt(x + x, 16)).concat(1);
    m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(v);
    if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)).concat(m[2] ? parseInt(m[2], 16) / 255 : 1);
    m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(v);
    if (m) {
        const a = m[4] === undefined ? 1 : (m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
        return [Math.round(+m[1]), Math.round(+m[2]), Math.round(+m[3]), a];
    }
    return null;
}
function _relLum([r, g, b]) {
    const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function _contrastRatio(a, b) {
    const x = _relLum(a), y = _relLum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function _chatSurfaceRgb() {
    const now = Date.now();
    if (_chatSurface && now - _chatSurfaceAt < 1000) return _chatSurface;
    _chatSurfaceAt = now;
    let found = null;
    try {
        for (const id of ['chat-messages', 'global-chat-messages', 'bc-chat-messages', 'offline-chat-messages']) {
            let el = document.getElementById(id);
            // Only a list on screen (12-13, Codex's note #443): a hidden one first in this order (the live chat's, on
            // an offline channel page) gave the white page behind it, and names passed there but not on the visible
            // Cloud surface (#e8eef8: #8155e4 at 4.14:1, #4c7f98 at 3.76:1).
            if (!el || !el.isConnected || !el.getClientRects().length) continue;
            while (el && el.nodeType === 1) {
                const c = _rgbOfCss(getComputedStyle(el).backgroundColor);
                if (c && c[3] > 0.5) { found = c.slice(0, 3); break; }
                el = el.parentElement;
            }
            if (found) break;
        }
    } catch { /* no document: the default below */ }
    _chatSurface = found || (_chatLightTheme() ? [255, 255, 255] : [16, 20, 29]);
    return _chatSurface;
}
function ensureReadableColor(hex, surface) {
    try {
        const fg = _rgbOfCss(hex);
        if (!fg) return hex;
        const bg = (surface || _chatSurfaceRgb()).slice(0, 3);
        const key = `${hex}|${bg.join(',')}`;
        const known = _readableNames.get(key);
        if (known) return known;
        let out = hex;
        const rgb = fg.slice(0, 3);
        if (_contrastRatio(rgb, bg) < 4.5) {
            const lightSurface = _relLum(bg) > 0.4;
            // t = 0 is the colour itself; t = 1 is black (a light surface) or white (a dark one). The least t that reads.
            const at = (t) => rgb.map((c) => Math.round(lightSurface ? c * (1 - t) : c + (255 - c) * t));
            let lo = 0, hi = 1;
            for (let i = 0; i < 14; i++) {
                const mid = (lo + hi) / 2;
                if (_contrastRatio(at(mid), bg) >= 4.5) hi = mid; else lo = mid;
            }
            out = `#${at(hi).map((v) => v.toString(16).padStart(2, '0')).join('')}`;
        }
        if (_readableNames.size > 500) _readableNames.clear();
        _readableNames.set(key, out);
        return out;
    } catch { return hex; }
}

/* ── Close context menu on Escape ─────────────────────────────── */
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') dismissContextMenu();
});

/* ── Apply settings on initial page load ──────────────────────── */
applyChatSettings();
setupFullscreenChatOverlay();

/* ═══════════════════════════════════════════════════════════════
   MOBILE CHAT — Bottom Sheet Toggle
   ═══════════════════════════════════════════════════════════════ */
let _mobileChatOpen = false;
let _mobileChatUnread = 0;

function isMobileChatLayout() {
    return window.matchMedia('(max-width: 1180px)').matches;
}

function toggleMobileChat() {
    // Determine which chat surface is currently active.
    // IMPORTANT: do NOT use offsetParent === null to detect "offline" mode —
    // .chat-sidebar is position:fixed on mobile, so offsetParent is always null
    // even when the live stream is running.
    const liveArea = document.getElementById('ch-live-area');
    const isLive = liveArea && liveArea.style.display !== 'none';

    let sidebar;
    if (isLive) {
        sidebar = document.getElementById('chat-sidebar');
    } else {
        sidebar = document.getElementById('offline-global-chat') || document.getElementById('chat-sidebar');
    }
    if (!sidebar) return;

    // The FAB can always reopen the on-page chat, even if a popout hid it.
    _setChatPoppedOut(sidebar, false);

    const fab = document.getElementById('mobile-chat-toggle');

    _mobileChatOpen = !_mobileChatOpen;
    sidebar.classList.toggle('mobile-chat-open', _mobileChatOpen);
    document.body.classList.toggle('mobile-chat-visible', _mobileChatOpen);
    // A channel with a robot starts its full panel on the Robot tab. Reopening the mobile sheet is a chat action, so
    // select Chat; Robot and Activity stay one tap away in the panel.
    if (_mobileChatOpen) {
        try { window._applyBotEmbed?.setTab?.('chat'); } catch { /* no robot panel on this page */ }
    }
    const siteFooter = document.getElementById('ov-footer');
    if (siteFooter) siteFooter.hidden = _mobileChatOpen;

    if (fab) {
        // The channel's sheet button turns through its own marks and only says it is open (12-15); a plain button swaps
        // its one icon for a close mark.
        fab.classList.toggle('is-open', _mobileChatOpen);
        const icon = fab.classList.contains('ch-fab') ? null : fab.querySelector('i');
        if (icon) icon.className = _mobileChatOpen ? 'fa-solid fa-xmark' : 'fa-solid fa-comment';
    }

    if (_mobileChatOpen) {
        _mobileChatUnread = 0;
        setUnreadBadge(document.getElementById('mobile-chat-badge'), 0);
        scrollChat();
    }
}

/**
 * One place that decides whether an unread badge is on screen.
 *
 * Three call sites each set .textContent and .style.display by hand, and a badge reading "0" was
 * reaching the screen — a count of nothing, drawn in alert red, is worse than no badge at all.
 * Visibility is now a function of the number, and setUnreadBadge is the only way to change it.
 * The observer is the backstop: if anything else ever clears the inline display while the count
 * is zero, it gets hidden again on the next tick.
 */
function setUnreadBadge(el, n) {
    if (!el) return;
    const count = Math.max(0, Number(n) || 0);
    el.textContent = count > 99 ? '99+' : String(count);
    el.style.display = count > 0 ? '' : 'none';
    el.hidden = count === 0;
}

(function guardUnreadBadges() {
    const IDS = ['mobile-chat-badge', 'bc-mobile-chat-badge', 'fcw-unread-badge', 'ch-reopen-badge'];
    const isZero = (el) => {
        const t = (el.textContent || '').trim();
        return t === '' || t === '0';
    };
    const sweep = () => {
        for (const id of IDS) {
            const el = document.getElementById(id);
            if (el && isZero(el) && el.style.display !== 'none') { el.style.display = 'none'; el.hidden = true; }
        }
    };
    const start = () => {
        sweep();
        for (const id of IDS) {
            const el = document.getElementById(id);
            if (!el || el._ovBadgeGuard) continue;
            el._ovBadgeGuard = true;
            try {
                new MutationObserver(sweep).observe(el, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['style'] });
            } catch { /* */ }
        }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
    // Channel and broadcast markup arrive as fragments on first visit (ov-loader.js).
    document.addEventListener('ov:fragment', start);
})();

/** A live channel with its chat folded away: the button that brings it back counts what was said since. */
function countFoldedChat() {
    const re = document.getElementById('ch-chat-reopen');
    if (!re || re.hidden) return;
    const now = performance.now();
    if (!re._ovSince) re._ovSince = now;
    if (now - re._ovSince < 4000) return;
    re._ovUnread = (re._ovUnread || 0) + 1;
    setUnreadBadge(document.getElementById('ch-reopen-badge'), re._ovUnread);
}

function incrementMobileChatUnread() {
    countFoldedChat();
    if (!isMobileChatLayout() || _mobileChatOpen) return;
    _mobileChatUnread++;
    setUnreadBadge(document.getElementById('mobile-chat-badge'), _mobileChatUnread);
}

// Hook into addChatMessage to count unread on mobile
const _origAddChatMessage = typeof addChatMessage === 'function' ? addChatMessage : null;
// We can't easily wrap addChatMessage since it's already defined, so we use MutationObserver
(function () {
    const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
            if (m.addedNodes.length > 0) {
                incrementMobileChatUnread();
            }
        }
    });
    // Start observing when the channel chat panel exists. It used to re-check every second on every
    // page until someone opened a channel; the channel markup now announces itself when inserted.
    function _tryObserve() {
        const container = document.getElementById('chat-messages');
        if (container && !container._ovUnreadObserved) {
            container._ovUnreadObserved = true;
            observer.observe(container, { childList: true });
        }
    }
    _tryObserve();
    document.addEventListener('ov:fragment', _tryObserve);

    // Close mobile chat on Escape
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && _mobileChatOpen) toggleMobileChat();
    });

    // Close mobile chat when navigating away from channel page
    window.addEventListener('popstate', () => {
        if (_mobileChatOpen) toggleMobileChat();
    });

    // Close mobile chat when tapping the backdrop scrim. The open sheet is #chat-sidebar on a
    // LIVE channel but #offline-global-chat on an offline one — checking only the live one made
    // every tap inside the offline chat (the input, the emote button…) count as "outside" and
    // slam the sheet shut. Anything chat-owned that renders outside the sheet (pickers, modals,
    // toasts) is inside too.
    const INSIDE = ['#chat-sidebar', '#offline-global-chat', '#mobile-chat-toggle', '.emote-picker', '.emote-picker-panel', '.gif-picker', '.soundboard-panel', '.chat-picker', '.modal', '.modal-overlay', '.toast', '.tts-voice-picker', '.chat-context-menu', '.ovp', '.ovp-veil'];
    document.addEventListener('click', (e) => {
        if (!_mobileChatOpen || !isMobileChatLayout()) return;
        const t = e.target;
        if (!t || !(t instanceof Element)) return;
        // Inside or outside is read from the event's path, fixed when the tap happened (12-09, UI notes #287/#385: the
        // chat button opened the chat and this closed it in the same tap, every time). Opening swaps the button's icon,
        // the glyph script redraws it before the click reaches here, and the tapped icon is no longer in the page:
        // t.closest() found no button. A tap on something that has left the page is never a tap on the scrim.
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        if (path.some((n) => n instanceof Element && INSIDE.some((sel) => n.matches(sel)))) return;
        if (!t.isConnected) return;
        if (INSIDE.some(sel => t.closest(sel))) return;
        // Only the scrim (the page behind the sheet) closes it.
        toggleMobileChat();
    });

    // Reset state on resize crossing the breakpoint
    let _wasMobile = isMobileChatLayout();
    window.addEventListener('resize', () => {
        const nowMobile = isMobileChatLayout();
        if (_wasMobile && !nowMobile && _mobileChatOpen) {
            // Went from mobile → desktop while chat was open: reset
            _mobileChatOpen = false;
            for (const id of ['chat-sidebar', 'offline-global-chat']) { const sb = document.getElementById(id); if (sb) sb.classList.remove('mobile-chat-open'); }
            document.body.classList.remove('mobile-chat-visible');
            const fab = document.getElementById('mobile-chat-toggle');
            if (fab) {
                fab.classList.remove('is-open');
                const icon = fab.classList.contains('ch-fab') ? null : fab.querySelector('i');
                if (icon) icon.className = 'fa-solid fa-comment';
            }
        }
        _wasMobile = nowMobile;
    });

    // Touch swipe-down on chat header to close bottom sheet
    let _touchStartY = 0;
    document.addEventListener('touchstart', (e) => {
        if (!_mobileChatOpen) return;
        const header = e.target.closest('.chat-header');
        if (header) _touchStartY = e.touches[0].clientY;
    }, { passive: true });
    document.addEventListener('touchend', (e) => {
        if (!_mobileChatOpen || !_touchStartY) return;
        const dy = e.changedTouches[0].clientY - _touchStartY;
        _touchStartY = 0;
        if (dy > 60) toggleMobileChat(); // swipe down > 60px = close
    }, { passive: true });
})();

/* ═══════════════════════════════════════════════════════════════
   CHAT MODE (Global / Voice Call)
   ═══════════════════════════════════════════════════════════════ */

/**
 * Called when the chat mode dropdown changes.
 * 'global' — show all messages (default)
 * 'voice'  — show only messages tagged with the user's current voice channel
 */
function onChatModeChange(mode) {
    if (!['global', 'voice'].includes(mode)) return;
    chatMode = mode;
    const titleEl = document.getElementById('chat-mode-title');
    const subtitleEl = document.getElementById('chat-mode-subtitle');
    if (mode === 'voice') {
        if (titleEl) titleEl.textContent = 'Voice Call Chat';
        if (subtitleEl) subtitleEl.textContent = 'Messages only shared with your voice channel';
    } else {
        if (titleEl) titleEl.textContent = 'Global Chat';
        if (subtitleEl) subtitleEl.textContent = 'Live messages from all streams and the lobby';
    }
}

/**
 * Enable/disable the Voice Call option in the dropdown based on VC connection state.
 * Called from voice-channels.js when joining/leaving.
 */
function updateChatModeVoiceOption(enabled) {
    const opt = document.getElementById('chat-mode-voice-opt');
    if (opt) opt.disabled = !enabled;
    // Auto-switch back to global if voice channel disconnected
    if (!enabled && chatMode === 'voice') {
        chatMode = 'global';
        const sel = document.getElementById('chat-mode-select');
        if (sel) sel.value = 'global';
        onChatModeChange('global');
    }
}

/* ═══════════════════════════════════════════════════════════════
   FLOATING CHAT WIDGET
   ═══════════════════════════════════════════════════════════════ */

// ── _fcwUpdateVisibility() moved to chat-core.js (2026-11-07): every page needs it, the chat UI does not.

function fcwToggle() {
    _fcwOpen = !_fcwOpen;
    const widget = document.getElementById('floating-chat-widget');
    if (widget) widget.style.display = _fcwOpen ? '' : 'none';

    if (_fcwOpen) {
        // Clear unread
        _fcwUnread = 0;
        setUnreadBadge(document.getElementById('fcw-unread-badge'), 0);

        // Ensure chat is connected (global)
        if (!chatWs || chatWs.readyState !== WebSocket.OPEN) {
            initChat(null);
        }
        // OpenVibe.Chat itself in the window (chat-window.js), for an anon too. A browser the frame does not work in keeps this list.
        ov.load('chatWindow').then(() => { if (_fcwOpen) window.OVLiveChatWindow?.mount(); }).catch(() => { /* the list below is there */ });
        // The widget is its own chat surface on pages without a pane: give it the history —
        // a delta from the newest row it holds, or a fresh page when it has nothing.
        hydrateWidgetOnly({ reason: 'open' });

        // Scroll to bottom
        const msgs = document.getElementById('fcw-messages');
        if (msgs) msgs.scrollTop = msgs.scrollHeight;
    }
}

function fcwMinimize() {
    _fcwOpen = false;
    const widget = document.getElementById('floating-chat-widget');
    if (widget) widget.style.display = 'none';
}

function fcwClose() {
    fcwMinimize();
}

function fcwSendChat() {
    const input = document.getElementById('fcw-chat-input');
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    if (!chatWs || chatWs.readyState !== WebSocket.OPEN) {
        // The router closes the socket on navigation; bring it back and send once it is open.
        _fcwSendRetries = (_fcwSendRetries || 0) + 1;
        if (_fcwSendRetries > 4) { _fcwSendRetries = 0; return; }
        try { initChat(null); } catch { /* */ }
        setTimeout(() => { if (document.getElementById('fcw-chat-input')) fcwSendChat(); }, 900);
        return;
    }
    _fcwSendRetries = 0;

    // Save to shared message history
    if (_chatMsgHistory[0] !== text) {
        _chatMsgHistory.unshift(text);
        if (_chatMsgHistory.length > CHAT_HISTORY_MAX) _chatMsgHistory.pop();
    }
    _chatHistoryIndex = -1;
    _chatHistoryDraft = '';

    const msg = { type: 'chat', message: text, streamId: null };
    const reply = _chatReplyTo?.widget ? _chatReplyTo : null;
    _chatAttachReply(msg, reply, chatWs._replyRefSupported === true, input.maxLength > 0 ? input.maxLength : 500);
    chatWs.send(JSON.stringify(msg));
    if (reply) clearChatReply();
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    _autoResizeTextarea(input);
    input.focus();
}

/** Scroll the floating chat widget to bottom */
function _fcwScrollToBottom() {
    const container = document.getElementById('fcw-messages');
    if (container) container.scrollTop = container.scrollHeight;
}

/** Mirror a chat message to the floating widget */
/** Resolve a short "where did this come from" label for a widget message. */
function _fcwSourceLabel(msg) {
    // Prefer explicit stream attribution (title → username) — a message forwarded from
    // a stream carries these even though its own is_global flag may be set on the wire.
    const title = msg.source_stream_title || msg.stream_title;
    const chan = msg.stream_channel || msg.source_channel || msg.stream_username;
    const sid = msg.source_stream_id || msg.stream_id || msg.streamId || null;
    if (title || chan) return { text: title || chan, cls: '' };
    if (sid && !(msg.scope === 'global' || msg.is_global)) {
        return { text: (window._fcwStreamLabels && window._fcwStreamLabels[sid]) || `Stream #${sid}`, cls: '' };
    }
    return { text: 'Global', cls: 'fcw-src-global' };
}

function _chatTrimWidget(container) {
    while (container.children.length > 200) container.removeChild(container.firstChild);
}

// Ids the widget has shown, kept past the 200-row DOM trim so a trimmed row cannot come back
// through a delta, and the cursor the next delta read starts from.
const _fcwIds = new Set();
let _fcwLastId = 0;
function _fcwRemember(id) {
    _fcwIds.add(String(id));
    const n = Number(id);
    if (Number.isFinite(n) && n > _fcwLastId) _fcwLastId = n;
    if (_fcwIds.size > 1500) { const it = _fcwIds.values(); for (let i = 0; i < 500; i++) _fcwIds.delete(it.next().value); }
}
// Rows arrive out of order when a delta lands under live rows that beat it; keep the list in id order.
function _fcwInsertOrdered(container, el, id) {
    const n = Number(id);
    let ref = null;
    if (Number.isFinite(n)) {
        for (let node = container.lastElementChild; node; node = node.previousElementSibling) {
            const nid = Number(node.dataset && node.dataset.msgId);
            if (!Number.isFinite(nid) || nid <= n) break;
            ref = node;
        }
    }
    if (ref) container.insertBefore(el, ref); else container.appendChild(el);
}
function _fcwAddMessage(msg) {
    _chatNoteSocketRow(msg);
    if (!_chatKeep(msg, 'global')) return;
    msg = _deployRowForSurface(msg);   // a release notice shows its visitor news only, here too
    if (!msg) return;
    if (_fcwHistoryBuffer) { _fcwHistoryBuffer.push(msg); return; }
    const container = document.getElementById('fcw-messages');
    if (!container) return;
    const mid = msg && msg.id != null ? String(msg.id) : null;
    if (mid && (_fcwIds.has(mid) || container.querySelector(`[data-msg-id="${CSS.escape(mid)}"]`))) return;
    if (mid) _fcwRemember(mid);

    // Stream source badge — clickable stream TITLE (live → watch, offline → channel).
    const src = _fcwSourceLabel(msg);
    const srcUser = msg.stream_channel || msg.source_channel || msg.stream_username;
    let srcBadge;
    if (srcUser && src.cls !== 'fcw-src-global') {
        const chEsc = esc(srcUser);
        const ref = esc(msg.source_slug || msg.source_managed_id || '');
        if (msg.source_is_live) {
            srcBadge = `<span class="fcw-msg-source" style="cursor:pointer" title="Live: ${esc(src.text)} — click to watch" data-channel="${chEsc}" data-ref="${ref}" onclick="hopToStreamSlot(this)">${esc(src.text)}</span>`;
        } else {
            srcBadge = `<span class="fcw-msg-source" style="cursor:pointer" title="From ${chEsc} (offline)" data-channel="${chEsc}" onclick="navigate(channelPath(this.dataset.channel))">${esc(src.text)}</span>`;
        }
    } else {
        srcBadge = `<span class="fcw-msg-source ${src.cls}" title="Sent from ${esc(src.text)}">${esc(src.text)}</span>`;
    }

    // Same row as every other surface (badges, cosmetics, and a username that opens the
    // user menu on tap — the widget's own renderer had no menu at all).
    const deploy = msg.message_type === 'system' ? _deployFromRow(msg) : null;
    const el = deploy ? renderDeployCard(deploy, {container,detached:true}) : buildChatMessageEl(msg, { widget: true, prefixHtml: srcBadge });
    if (!el) return;
    _chatMarkRow(el, msg, 'global');
    if (_friendlyHides(msg)) _friendlyAppend(container, el);
    else _fcwInsertOrdered(container, el, mid);

    _chatTrimWidget(container);
    // One scroll per frame, however many rows arrived in it (history mirrors hundreds at once).
    if (!container._fcwScrollQueued) {
        container._fcwScrollQueued = true;
        const force = _loadingHistory;
        requestAnimationFrame(() => {
            container._fcwScrollQueued = false;
            if (!container.offsetParent) return; // widget closed: nothing to scroll
            if (force || container.scrollHeight - container.scrollTop - container.clientHeight < 120) container.scrollTop = container.scrollHeight;
        });
    }

    // Increment unread if widget is closed and not on chat page
    if (!_fcwOpen) {
        const chatPage = document.getElementById('page-chat');
        const isOnChatPage = chatPage && chatPage.classList.contains('active');
        if (!isOnChatPage) {
            _fcwUnread++;
            setUnreadBadge(document.getElementById('fcw-unread-badge'), _fcwUnread);
        }
    }
}

/** Dragging support for the floating widget header */
function fcwStartDrag(e) {
    if (e.button !== 0 || e.target.closest('button')) return;
    const widget = document.getElementById('floating-chat-widget');
    if (!widget || !_fcwHeaderCanDrag(widget)) return;
    _fcwDragging = true;
    widget.classList.add('is-moving');
    const rect = widget.getBoundingClientRect();
    _fcwDragOffset.x = e.clientX - rect.left;
    _fcwDragOffset.y = e.clientY - rect.top;
    document.addEventListener('mousemove', _fcwDrag);
    document.addEventListener('mouseup', _fcwStopDrag);
    e.preventDefault();
}

// The stylesheet owns whether the header is a grip or part of a pinned panel.
function _fcwHeaderCanDrag(widget) {
    const header = widget.querySelector('.fcw-header');
    return !!header && getComputedStyle(header).cursor === 'move';
}

function _fcwDrag(e) {
    if (!_fcwDragging) return;
    const widget = document.getElementById('floating-chat-widget');
    if (!widget || !_fcwHeaderCanDrag(widget)) { _fcwStopDrag(); return; }
    const x = Math.max(0, Math.min(window.innerWidth - 100, e.clientX - _fcwDragOffset.x));
    const y = Math.max(0, Math.min(window.innerHeight - 80, e.clientY - _fcwDragOffset.y));
    widget.style.left = x + 'px';
    widget.style.top = y + 'px';
    widget.style.right = 'auto';
    widget.style.bottom = 'auto';
}

function _fcwStopDrag() {
    _fcwDragging = false;
    document.getElementById('floating-chat-widget')?.classList.remove('is-moving');
    document.removeEventListener('mousemove', _fcwDrag);
    document.removeEventListener('mouseup', _fcwStopDrag);
}

/** Resize support for the floating widget */
let _fcwResizing = false;
let _fcwResizeStart = { x: 0, y: 0, w: 0, h: 0 };

function fcwStartResize(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    _fcwResizing = true;
    const widget = document.getElementById('floating-chat-widget');
    if (!widget) return;
    widget.classList.add('is-moving');
    const rect = widget.getBoundingClientRect();
    _fcwResizeStart = { x: e.clientX, y: e.clientY, w: rect.width, h: rect.height };
    document.addEventListener('mousemove', _fcwResize);
    document.addEventListener('mouseup', _fcwStopResize);
}

function _fcwResize(e) {
    if (!_fcwResizing) return;
    const widget = document.getElementById('floating-chat-widget');
    if (!widget) return;
    const dw = e.clientX - _fcwResizeStart.x;
    const dh = e.clientY - _fcwResizeStart.y;
    const newW = Math.max(260, Math.min(window.innerWidth - 40, _fcwResizeStart.w + dw));
    const newH = Math.max(200, Math.min(window.innerHeight - 40, _fcwResizeStart.h + dh));
    widget.style.width = newW + 'px';
    widget.style.height = newH + 'px';
}

function _fcwStopResize() {
    _fcwResizing = false;
    document.getElementById('floating-chat-widget')?.classList.remove('is-moving');
    document.removeEventListener('mousemove', _fcwResize);
    document.removeEventListener('mouseup', _fcwStopResize);
}

// Page markup that arrives later (ov-loader.js fragments) gets the same one-time setup the
// boot-time markup got: font-size classes and scroll containment, GIF buttons.
// (The GIF pickers initialise when the chat extras load — features.json → chatExtras.after —
// not here: calling them on every page fetched /api/chat/gif/providers on every page, the home
// page included.)
document.addEventListener('ov:fragment', () => {
    try { applyChatSettings(); } catch { /* */ }
    if (typeof initGifPickers === 'function') { try { initGifPickers(); } catch { /* */ } }
});

// The floating chat button's visibility and the ?vcInvite= deep link moved to chat-core.js
// (2026-11-07): both belong to every page, not to the chat UI.

// ── Re-authenticate chat WebSocket on login/logout ───────────
// When the user logs in or registers, the navbar updates but the existing
// WebSocket still carries the old anonymous identity. Re-send a `join`
// message with the new token so the server upgrades the connection.
// On logout, reconnect so the server assigns a fresh anon identity.
window.addEventListener('openvibe-auth-changed', (e) => {
    // The sign-in whose copies of the rooms this page may keep (_chatCacheMayKeep), before anything here writes one.
    _chatCacheSignIn = _chatSignInMark();
    const readerChanged = _chatReaderChanged();
    let rebuilt = false;
    const token = e.detail?.token || null;
    // The socket remembers the token it authenticated with (set when it was created and on join).
    // That is the identity to compare against. The old check looked at a flag set only when someone
    // signed in AFTER the socket opened, so a visitor who arrived signed in and then logged out — or
    // switched accounts — kept chatting as the previous account until they reloaded.
    if (chatWs && (chatWs.readyState === WebSocket.OPEN || chatWs.readyState === WebSocket.CONNECTING)) {
        const had = chatWs._authToken || null;
        if (had === token) {
            // Same identity (auth events also fire for profile refreshes): nothing to do.
        } else if (!had && token && chatWs.readyState === WebSocket.OPEN) {
            // Anonymous → signed in: the server upgrades an anonymous connection in place.
            chatWs.send(JSON.stringify({ type: 'join', streamId: chatStreamId, token }));
            chatWs._openvibeAuthed = true;
            chatWs._authToken = token;
        } else {
            // Signed out, or a different account: a connection's identity is never swapped in place.
            const sid = chatStreamId, ch = chatChannelUserId;
            destroyChat(true);
            initChat(sid || null, ch);
            rebuilt = true;
        }
    }
    // Another reader, and no new socket to bring their history (this one was closed, waiting to reconnect): the pane is
    // drawn again for them now, not left with what the last account was shown until a reconnect, which may not refill it.
    if (readerChanged && !rebuilt) _chatReaderRehydrate();

    // Also re-auth background broadcast WS if active
    if (token && _bgBroadcastWs && _bgBroadcastWs.readyState === WebSocket.OPEN) {
        _bgBroadcastWs.send(JSON.stringify({
            type: 'join',
            streamId: _bgBroadcastStreamId,
            token,
        }));
    }
});

/* ═══════════════════════════════════════════════════════════════
   POPOUT CHAT WINDOWS
   Open global chat or stream chat in a standalone popup window.
   ═══════════════════════════════════════════════════════════════ */
let _popoutChatWindows = new Map(); // key → Window reference

/**
 * Return the on-page chat container(s) that should be hidden while a popout
 * of the given mode is open (and re-shown when it closes).
 */
// The on-page chat hidden while it has its own window, and its layout told so by a class of its own (channel.css gives the
// sidebar's width back; asking the layout with :has() made phones recalculate the whole page).
function _setChatPoppedOut(el, on) {
    el.classList.toggle('chat-popped-out', on);
    const layout = el.closest('.stream-layout');
    if (layout) layout.classList.toggle('has-chat-popped-out', on);
}
function _getChatPopoutContainers(mode) {
    if (mode === 'global') {
        return [document.querySelector('.global-chat-main')].filter(Boolean);
    }
    // Stream mode — hide whichever on-page stream chat sidebar is present
    // (live sidebar, broadcast sidebar, or the offline channel chat).
    return [
        document.getElementById('chat-sidebar'),
        document.getElementById('bc-chat-sidebar'),
        document.getElementById('offline-global-chat'),
    ].filter(Boolean);
}

function popoutChat(mode = 'global', streamId = null, username = null, slot = null) {
    // Key by channel, not stream id: the popout follows the channel's live state, so
    // re-clicking the button after a stream swap should focus the same window.
    const key = mode === 'stream' ? `chan-${(username || streamId)}` : 'global';

    // If already open and alive, focus it
    const existing = _popoutChatWindows.get(key);
    if (existing && !existing.closed) {
        existing.focus();
        return;
    }

    const w = 400, h = 600;
    const left = window.screenX + window.outerWidth - w - 20;
    const top = window.screenY + 80;

    // Pretty URL: /popout/<username>[/<streamId>] (the popout auto-follows the
    // channel's live state from there). NOT /chat/… — that's the SPA's global chat
    // page. Legacy query form only when no username is known.
    let url;
    if (mode === 'stream' && username) {
        // ?slot=: the slot's name, so the pop-out finds a named unlisted stream (never found by its number alone).
        url = `/popout/${encodeURIComponent(username)}${streamId ? '/' + streamId : ''}${slot ? `?slot=${encodeURIComponent(slot)}` : ''}`;
    } else if (mode === 'stream' && streamId) {
        url = `/popout-chat.html?popout=1&mode=stream&stream=${encodeURIComponent(streamId)}`; // popout resolves + upgrades
    } else {
        url = '/popout/global';
    }

    const popup = window.open(url, `openvibe_chat_${key}`,
        `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=no`);
    if (!popup) {
        toast('Popup blocked — please allow popups for this site', 'error');
        return;
    }

    _popoutChatWindows.set(key, popup);

    // Hide the on-page chat surface while it's popped out.
    _getChatPopoutContainers(mode).forEach(el => _setChatPoppedOut(el, true));

    // Clean up on popup close — and re-show the on-page chat.
    const checkClosed = setInterval(() => {
        if (popup.closed) {
            clearInterval(checkClosed);
            _popoutChatWindows.delete(key);
            _getChatPopoutContainers(mode).forEach(el => _setChatPoppedOut(el, false));
        }
    }, 1000);
}

/** Convenience: popout global chat */
function popoutGlobalChat() { popoutChat('global'); }

/** Convenience: popout the current channel's chat (live stream OR offline channel). */
function popoutStreamChat() {
    // Channel identity — enough on its own for an offline channel popout, and it also
    // gives the popout its pretty /popout/<user>[/<id>] live-following URL.
    const username = (typeof currentStreamData !== 'undefined' && currentStreamData && currentStreamData.username)
        || (typeof currentChannelUsername !== 'undefined' && currentChannelUsername)
        || (typeof chatChannel !== 'undefined' && chatChannel) || null;
    if (!chatStreamId && !username) {
        toast('Not in a channel chat', 'error');
        return;
    }
    // The slot of the page's own address (/@name/<slot>), as the channel page asks with it (_slotAsk).
    const m = /^\/@[^/]+\/([^/?#]+)/.exec(location.pathname);
    let slot = null;
    try { slot = m ? decodeURIComponent(m[1]) : null; } catch { slot = m ? m[1] : null; }
    popoutChat('stream', chatStreamId || null, username, slot);
}

/* ── Chat Users List ──────────────────────────────────────────── */

/** Current users data cache */
let _chatUsersData = null;

/**
 * Toggle the chat users panel open/closed.
 * On open, request the users list from the server.
 */
function toggleChatUsers(btn) {
    // Find the nearest chat container and its users panel
    const chatContainer = btn ? btn.closest('.chat-sidebar, .global-chat-container, .offline-global-chat') : null;
    const panels = chatContainer
        ? [chatContainer.querySelector('.chat-users-panel')]
        : document.querySelectorAll('.chat-users-panel');

    for (const panel of panels) {
        if (!panel) continue;
        const isOpen = panel.classList.toggle('open');
        if (isOpen && chatWs && chatWs.readyState === WebSocket.OPEN) {
            chatWs.send(JSON.stringify({ type: 'get-users' }));
        }
    }
}

/**
 * Where a "who's here" row links and which picture it shows (plan 06 ID-02). Chat's list carries each person's
 * subject; their username is the one they joined with, so after a rename /@old is someone else's, or nobody's.
 * A known subject links /u/<subject> (the app's router looks it up in place, openChannelBySubject; a full load is sent
 * on by the server's channelGuard) and swaps a picture addressed by the old name for the one by subject. No subject:
 * the row stays as it was.
 */
function chatUserRowRefs(u) {
    const subject = u && typeof u.subject === 'string' && OV_NAME_SUBJECT.test(u.subject) ? u.subject : null;
    let avatar = (u && u.avatar_url) || null;
    if (subject && avatar && /^https:\/\/openvibe\.network\/avatar\/(?!u\/)[^/?#]+(?:[?#].*)?$/.test(avatar)) {
        avatar = `https://openvibe.network/avatar/u/${subject}?s=64`;
    }
    return { href: subject ? `/u/${subject}` : `/@${(u && u.username) || ''}`, avatar };
}

/**
 * Render the users list into all open panels, and hand it to the popout's own panel.
 */
function renderChatUsersList(users) {
    if (!users) return;
    // Every reader of the list (these panels, the popout's own, the @-mention suggestions) gets the picture by subject.
    users = { ...users, logged: (Array.isArray(users.logged) ? users.logged : []).map((u) => ({ ...u, avatar_url: chatUserRowRefs(u).avatar })) };
    _chatUsersData = users;
    const { logged, anonCount = 0 } = users;
    const total = logged.length + anonCount;

    // Build the shared list markup once, reused by on-page panels and the popout.
    let listHtml = '<div class="chat-users-list">';
    for (const u of logged) {
        const ref = chatUserRowRefs(u);   // the link; u.avatar_url is already the picture by subject (above)
        const avatar = u.avatar_url
            // A picture that fails twice (the resized copy, then the original) becomes the plain avatar, never the
            // browser's broken-image mark (12-10, Maticus: Alfio's row showed one for days).
            ? `<img src="${esc(ovImgW(u.avatar_url, 64))}" data-full="${esc(u.avatar_url)}" class="chat-users-avatar" alt="" loading="lazy" onerror="${OV_IMG_RETRY}this.onerror=null;this.outerHTML='&lt;div class=&quot;chat-users-avatar chat-users-avatar-default&quot;&gt;&lt;i class=&quot;fa-solid fa-user&quot;&gt;&lt;/i&gt;&lt;/div&gt;'">`
            : `<div class="chat-users-avatar chat-users-avatar-default"><i class="fa-solid fa-user"></i></div>`;
        const badge = getBadgeHTML(u.role);
        // An in-app move for /u/<subject> too (the router resolves it): a page load would end a call or a browser broadcast.
        listHtml += `<div class="chat-users-row"><a href="${esc(ref.href)}" class="chat-users-link" onclick="if(typeof handleLinkClick==='function') handleLinkClick(event, this.getAttribute('href'))">${avatar}<span class="chat-users-name"${chatNameAttrs(u, u.username)}>${esc(u.display_name)}</span>${badge}</a></div>`;
    }
    if (anonCount > 0) {
        listHtml += `<div class="chat-users-row chat-users-anon"><div class="chat-users-avatar chat-users-avatar-default"><i class="fa-solid fa-user-secret"></i></div><span class="chat-users-name">${anonCount} anon${anonCount !== 1 ? 's' : ''}</span></div>`;
    }
    if (total === 0) {
        listHtml += '<div class="chat-users-empty">No one here yet</div>';
    }
    listHtml += '</div>';

    // On-page panels (channel / broadcast / global) — only the open ones.
    const panels = document.querySelectorAll('.chat-users-panel');
    for (const panel of panels) {
        if (!panel.classList.contains('open')) continue;
        panel.innerHTML = `<div class="chat-users-header"><span>Users — ${total}</span><button class="chat-users-close" onclick="closeChatUsersPanel(this)" title="Close"><i class="fa-solid fa-xmark"></i></button></div>` + listHtml;
    }

    // The popout draws its own panel (popout-guests.js).
    window.dispatchEvent(new CustomEvent('openvibe-chat-users', { detail: users }));
}

function closeChatUsersPanel(btn) {
    const panel = btn?.closest('.chat-users-panel');
    if (panel) panel.classList.remove('open');
}

/* Chat link trust-domain system + linkify moved to chat-shared.js
   (window.handleChatLinkClick / showLinkContextMenu / OpenVibeChat.linkify),
   shared with the /kiosk page. */

/* Resizing the channel page's chat (every layout, mouse and touch): public/js/channel-chat-resize.js. */

// Reply / translate buttons and folded Friendly-chat groups, for every chat surface: one listener.
(function _wireChatRowActions() {
    if (window._chatRowActionsWired) return;
    window._chatRowActionsWired = true;
    let touch = null, lastGesture = null;
    const cancelTouch = () => { if (touch) clearTimeout(touch.timer); touch = null; };
    const activate = row => { const target = _chatReplyTarget(row); if (target && row.isConnected) setChatReply({ ...target }, row); };
    // A swipe or a hold opens the reply, and the reply bar can move the list under the finger: the browser's click
    // after that touch lands on whatever slid there (a card's link, a fold, a button). Swallow that one click wherever
    // it lands; the next touch clears this, so a plain tap still presses.
    const gesture = row => { lastGesture = {until:0}; activate(row); };
    document.addEventListener('pointerdown', e => { if(e.pointerType === 'mouse') lastGesture = null; }, {passive:true});
    document.addEventListener('touchstart', e => {
        lastGesture = null;
        if (e.touches.length !== 1) { cancelTouch(); return; }
        const action = e.target.closest('.chat-msg-actions button');
        if (action) { action.closest('.chat-msg-hoverable')?.classList.add('is-acting'); return; }
        if (e.target.closest('button,input,textarea,summary,.chat-user,.chat-name')) return;
        const row = e.target.closest('.chat-msg-hoverable'); if (!_chatReplyTarget(row)) return;
        const p=e.touches[0]; cancelTouch();
        touch = {row, id:p.identifier, x:p.clientX, y:p.clientY};
        touch.timer = setTimeout(() => { if (touch?.row === row) { cancelTouch(); gesture(row); } }, 500);
    }, {passive:true});
    const moved = p => {
        if (!touch || !p || touch.id !== p.identifier) return;
        const dx=p.clientX-touch.x, dy=p.clientY-touch.y;
        if (Math.abs(dy)>18) { cancelTouch(); return; }
        if (Math.abs(dx)>45) { const row=touch.row; cancelTouch(); gesture(row); }
        else if (Math.abs(dx)>12) clearTimeout(touch.timer);
    };
    document.addEventListener('touchmove', e => { if (e.touches.length !== 1) cancelTouch(); else moved(e.touches[0]); }, {passive:true});
    document.addEventListener('touchend', e => {
        moved(e.changedTouches[0]); cancelTouch();
        if (lastGesture && !lastGesture.until) lastGesture.until = Date.now() + 1000;
    }, {passive:true});
    document.addEventListener('touchcancel', () => { cancelTouch(); lastGesture = null; }, {passive:true});
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && _chatReplyTo && !e.defaultPrevented) { clearChatReply(); e.preventDefault(); return; }
        if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.chat-msg-hoverable')) {
            const target = _chatReplyTarget(e.target); if (target) { e.preventDefault(); activate(e.target); }
        }
    });
    document.addEventListener('click', e => {
        if (lastGesture?.until && Date.now() < lastGesture.until && e.detail > 0) {
            lastGesture = null; e.preventDefault(); e.stopImmediatePropagation();
        }
    }, true);
    document.addEventListener('click', (e) => {
        const t = e.target;
        if (!t || !t.closest) return;
        const reply = t.closest('.chat-reply-btn');
        if (reply) {
            const row = reply.closest('.chat-msg-hoverable');
            const selected = _chatReplyTarget(row);
            if (selected) { e.stopPropagation(); row.classList.remove('is-acting'); setChatReply({ ...selected }, row); }
            return;
        }
        const edit = t.closest('.chat-edit-btn');
        if (edit) {
            const row = edit.closest('.chat-msg');
            if (row && row._ovMsg) { e.stopPropagation(); setChatEdit(row); }
            return;
        }
        const del = t.closest('.chat-delete-btn');
        if (del) {
            const row = del.closest('.chat-msg');
            if (row && row._ovMsg) { e.stopPropagation(); _chatDeleteOwn(row, del); }
            return;
        }
        const row = t.closest('.chat-msg-hoverable');
        if (!t.closest('.chat-msg-actions')) {
            document.querySelectorAll('.chat-msg-hoverable.is-acting').forEach((r) => { if (r !== row) r.classList.remove('is-acting'); });
            if (row && window.matchMedia && matchMedia('(hover: none)').matches && !t.closest('a, button, .chat-name, .chat-user, .chat-avatar-wrap, input, textarea, [contenteditable]')) row.classList.toggle('is-acting');
        }
        const tr = t.closest('.chat-translate-btn');
        if (tr) {
            const row = tr.closest('.chat-msg');
            if (row) { e.stopPropagation(); _translateForMe(row, row._ovRaw || '', tr); }
            return;
        }
        const fold = t.closest('.chat-friendly-toggle');
        if (fold) { e.stopPropagation(); _friendlyReveal(fold.closest('.chat-friendly-group')); }
    });
})();
