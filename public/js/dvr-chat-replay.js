'use strict';
/**
 * The DVR chat replay (plan-dvr §5, owner 2026-12-17: "Chat replay in sync with the timeline when you rewind").
 *
 * While the channel player is rewound, the chat sidebar shows the stream's public chat and broadcast timeline
 * events up to the video's stream moment, advancing as the recording plays and returning to live chat on Go live.
 * It reads OpenVibe.Chat's /api/chat/:streamId/replay (the same clean public history as the watch pages, optional
 * auth for the viewer's blocks); timestamp parsing is client-side because chat_messages.timestamp is UTC
 * 'YYYY-MM-DD HH:MM:SS' text, not ISO. No stream-player changes: it watches dvrState and the video element, and
 * inserts its own panel in the channel's chat sidebar, so live chat.js keeps running untouched underneath.
 */
const DVR_CHAT_REPLAY_MAX_ROWS = 300;
const DVR_CHAT_REPLAY_REFRESH_MS = 15000;
const dvrChatReplayState = {
    streamId: null,
    startMs: 0,
    status: 'idle', // idle | loading | ready | error
    entries: [],
    gen: 0,
    retryAt: 0,
    fetchedAt: 0,
    fetching: false,
    stick: true,
    shown: [],
    panel: null,
    list: null,
    timeEl: null,
    lastSec: null,
};

/** A UTC timestamp: chat uses 'YYYY-MM-DD HH:MM:SS'; timeline events and fits may be ISO. Returns ms or NaN. */
function _dvrChatReplayMs(value) {
    if (value == null) return NaN;
    const s = String(value).trim();
    if (!s) return NaN;
    const iso = /[TtZz]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : NaN;
}

/** Seconds as M:SS or H:MM:SS. */
function _dvrChatReplayClock(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const s = n % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** One line of plain words for a broadcast timeline event. */
function _dvrChatReplayEventText(ev) {
    if (!ev || typeof ev !== 'object') return '';
    const kind = String(ev.kind || '');
    if (kind === 'reconnect') return ev.gap_s ? `Stream reconnected after ${_dvrChatReplayClock(ev.gap_s)}` : 'Stream reconnected';
    if (kind === 'source') return ev.to_source ? `Stream source is now ${ev.to_source}` : 'Stream source changed';
    if (kind === 'device') {
        const device = ev.to_device || ev.device;
        return device ? `Stream device is now ${device}` : 'Stream device changed';
    }
    if (kind === 'orientation') return ev.orientation ? `Stream orientation is now ${ev.orientation}` : 'Stream orientation changed';
    return '';
}

/**
 * Chat messages and timeline events from a replay answer as stream-second rows, oldest first. Only plain chat
 * lines, public/visible rows, and known event kinds are kept; timestamps are parsed in UTC and mapped against
 * the verified stream start.
 */
function _dvrChatReplayBuild(payload, startMs) {
    const rows = [];
    const seen = new Set();
    const messages = payload && Array.isArray(payload.messages) ? payload.messages : [];
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m || typeof m !== 'object' || m.is_deleted || m.is_filtered) continue;
        if (m.message_type !== 'chat') continue;
        const at = _dvrChatReplayMs(m.timestamp);
        if (!Number.isFinite(at)) continue;
        const offset = (at - startMs) / 1000;
        if (!Number.isFinite(offset) || offset < -1) continue;
        const key = m.id != null ? 'm:' + m.id : 'm:i:' + i;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({
            key, order: rows.length, kind: 'chat', offset: Math.max(0, offset),
            name: String(m.display_name || m.username || 'anon'),
            is_ai: window.ovChatAiMark.isMessage(m),
            text: m.message == null ? '' : String(m.message),
        });
    }
    const events = payload && Array.isArray(payload.events) ? payload.events : [];
    for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (!ev || typeof ev !== 'object') continue;
        const text = _dvrChatReplayEventText(ev);
        if (!text) continue;
        const at = _dvrChatReplayMs(ev.timestamp);
        if (!Number.isFinite(at)) continue;
        const offset = (at - startMs) / 1000;
        if (!Number.isFinite(offset) || offset < -1) continue;
        const key = ev.id != null ? 'e:' + ev.id : 'e:i:' + i;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({ key, order: rows.length, kind: 'event', offset: Math.max(0, offset), text });
    }
    rows.sort((a, b) => a.offset - b.offset || a.order - b.order);
    return rows;
}

/** The video's stream second while rewound, or null while live / without a player. */
function _dvrChatReplayStreamSec(dvr, video) {
    if (!dvr || !dvr.active || dvr.isLive || !video) return null;
    const part = dvr.playingPart || null;
    const base = part && Number.isFinite(Number(part.at))
        ? Number(part.at)
        : (Number.isFinite(Number(dvr.activeAt)) ? Number(dvr.activeAt) : 0);
    const local = Number(video.currentTime);
    if (!Number.isFinite(local)) return null;
    return Math.max(0, base + local);
}

function _dvrChatReplayInvalidate() {
    const state = dvrChatReplayState;
    state.gen++;
    state.streamId = null;
    state.startMs = 0;
    state.status = 'idle';
    state.entries = [];
    state.shown = [];
    state.retryAt = 0;
    state.fetchedAt = 0;
    state.fetching = false;
    state.lastSec = null;
    if (state.list) while (state.list.firstChild) state.list.removeChild(state.list.firstChild);
}

function _dvrChatReplaySetHidden() {
    const sidebar = document.getElementById('chat-sidebar');
    if (sidebar) sidebar.classList.remove('dvr-chat-replaying');
    if (dvrChatReplayState.panel) dvrChatReplayState.panel.hidden = true;
    _dvrChatReplayInvalidate();
}

function _dvrChatReplayEnsure(sidebar, live) {
    let panel = document.getElementById('dvr-chat-replay');
    if (panel && panel.parentNode !== sidebar) {
        if (panel.parentNode && panel.parentNode.removeChild) panel.parentNode.removeChild(panel);
        panel = null;
    }
    if (!panel) {
        // A remounted sidebar gets a fresh list; old references would suppress painting the rows.
        dvrChatReplayState.shown = [];
        panel = document.createElement('section');
        panel.className = 'dvr-chat-replay';
        panel.id = 'dvr-chat-replay';
        panel.setAttribute('aria-label', 'Chat replay');
        panel.hidden = true;
        const head = document.createElement('div');
        head.className = 'dvr-chat-replay-head';
        const title = document.createElement('span');
        title.className = 'dvr-chat-replay-title';
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-clock-rotate-left';
        icon.setAttribute('aria-hidden', 'true');
        title.appendChild(icon);
        title.appendChild(document.createTextNode(' Chat replay'));
        const time = document.createElement('time');
        time.className = 'dvr-chat-replay-time';
        head.appendChild(title);
        head.appendChild(time);
        const list = document.createElement('div');
        list.className = 'dvr-chat-replay-list';
        list.setAttribute('role', 'log');
        list.setAttribute('aria-live', 'off');
        panel.appendChild(head);
        panel.appendChild(list);
        if (live && live.parentNode === sidebar) sidebar.insertBefore(panel, live);
        else sidebar.appendChild(panel);
        if (typeof list.addEventListener === 'function') {
            list.addEventListener('scroll', () => {
                const st = dvrChatReplayState;
                st.stick = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
            });
        }
    }
    const list = panel.querySelector('.dvr-chat-replay-list');
    const timeEl = panel.querySelector('.dvr-chat-replay-time');
    if (dvrChatReplayState.panel !== panel || dvrChatReplayState.list !== list) dvrChatReplayState.shown = [];
    dvrChatReplayState.panel = panel;
    dvrChatReplayState.list = list;
    dvrChatReplayState.timeEl = timeEl;
}

function _dvrChatReplayShowNote(text) {
    const state = dvrChatReplayState;
    const list = state.list;
    if (!list) return;
    const current = list.firstChild;
    if (state.shown.length || !current || current.className !== 'dvr-chat-replay-note' || current.textContent !== text) {
        while (list.firstChild) list.removeChild(list.firstChild);
        const note = document.createElement('div');
        note.className = 'dvr-chat-replay-note';
        note.textContent = text;
        list.appendChild(note);
        state.shown = [];
    }
}

function _dvrChatReplayRow(entry) {
    const row = document.createElement('div');
    row.className = 'dvr-chat-replay-row' + (entry.kind === 'event' ? ' is-event' : '');
    if (entry.kind === 'event') {
        row.textContent = entry.text;
        return row;
    }
    const name = document.createElement('span');
    name.className = 'dvr-chat-replay-name';
    name.textContent = entry.name;
    const text = document.createElement('span');
    text.className = 'dvr-chat-replay-text';
    text.textContent = entry.text;
    if (entry.is_ai) row.insertAdjacentHTML('beforeend', window.ovChatAiMark.html(entry));
    row.appendChild(name);
    row.appendChild(text);
    return row;
}

function _dvrChatReplayPaint(streamSec) {
    const state = dvrChatReplayState;
    if (!state.list || !state.timeEl) return;
    if (state.status === 'loading' || state.status === 'idle') {
        state.timeEl.textContent = 'Loading…';
        _dvrChatReplayShowNote('Loading chat replay…');
        return;
    }
    if (state.status === 'error') {
        state.timeEl.textContent = 'Unavailable';
        _dvrChatReplayShowNote('Chat replay is unavailable right now.');
        return;
    }
    state.timeEl.textContent = 'Up to ' + _dvrChatReplayClock(streamSec);
    const visible = state.entries.filter((e) => e.offset <= streamSec + 0.25);
    if (!visible.length) {
        _dvrChatReplayShowNote('No chat at this moment.');
        return;
    }
    const desired = visible.slice(-DVR_CHAT_REPLAY_MAX_ROWS);
    const list = state.list;
    if (list.firstChild && list.firstChild.className === 'dvr-chat-replay-note') {
        while (list.firstChild) list.removeChild(list.firstChild);
        state.shown = [];
    }
    let same = desired.length >= state.shown.length;
    if (same) {
        for (let i = 0; i < state.shown.length; i++) {
            const a = desired[i], b = state.shown[i];
            if (a.key !== b.key || a.kind !== b.kind || a.name !== b.name || a.text !== b.text || a.offset !== b.offset) {
                same = false;
                break;
            }
        }
    }
    if (!same) {
        while (list.firstChild) list.removeChild(list.firstChild);
        for (const entry of desired) list.appendChild(_dvrChatReplayRow(entry));
        state.shown = desired;
        if (state.stick) list.scrollTop = list.scrollHeight;
        return;
    }
    if (desired.length > state.shown.length) {
        const follow = state.stick || list.scrollHeight - list.scrollTop - list.clientHeight < 48;
        for (let i = state.shown.length; i < desired.length; i++) list.appendChild(_dvrChatReplayRow(desired[i]));
        state.shown = desired;
        if (follow) {
            list.scrollTop = list.scrollHeight;
            state.stick = true;
        }
    }
}

async function _dvrChatReplayFetch(streamId, startMs, { refresh = false } = {}) {
    const state = dvrChatReplayState;
    const gen = ++state.gen;
    state.fetching = true;
    state.retryAt = 0;
    if (!refresh) {
        state.status = 'loading';
        state.entries = [];
        state.shown = [];
        state.stick = true;
    }
    try {
        const headers = { Accept: 'application/json' };
        if (typeof authHeaders === 'function') {
            const auth = authHeaders();
            if (auth && typeof auth === 'object') Object.assign(headers, auth);
        }
        const init = { headers, credentials: 'same-origin', cache: 'no-store' };
        if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(8000);
        const res = await fetch(`/api/chat/${encodeURIComponent(String(streamId))}/replay`, init);
        if (gen !== state.gen) return;
        if (!res || !res.ok) throw new Error('chat replay unavailable');
        const data = await res.json();
        if (gen !== state.gen) return;
        state.entries = _dvrChatReplayBuild(data, startMs);
        state.status = 'ready';
        state.fetchedAt = Date.now();
    } catch {
        if (gen !== state.gen) return;
        state.retryAt = Date.now() + 15000;
        state.status = 'error';
    } finally {
        if (gen === state.gen) state.fetching = false;
    }
    try { _dvrChatReplayTick(); } catch { /* the page may have gone */ }
}

function _dvrChatReplayHookChat() {
    if (typeof window === 'undefined') return;
    if (typeof window.handleChatMessage === 'function' && !window.handleChatMessage._dvrReplayHooked) {
        const orig = window.handleChatMessage;
        const wrapped = function (msg) {
            const out = orig.apply(this, arguments);
            if (msg && (msg.type === 'delete-messages' || msg.type === 'purge' || msg.type === 'clear')) {
                _dvrChatReplayInvalidate();
                try { _dvrChatReplayTick(); } catch { /* */ }
            }
            return out;
        };
        wrapped._dvrReplayHooked = true;
        try { window.handleChatMessage = wrapped; } catch { /* */ }
    }
    if (typeof window.removeMessagesFromDom === 'function' && !window.removeMessagesFromDom._dvrReplayHooked) {
        const orig = window.removeMessagesFromDom;
        const wrapped = function () {
            const out = orig.apply(this, arguments);
            _dvrChatReplayInvalidate();
            try { _dvrChatReplayTick(); } catch { /* */ }
            return out;
        };
        wrapped._dvrReplayHooked = true;
        try { window.removeMessagesFromDom = wrapped; } catch { /* */ }
    }
}

function _dvrChatReplayTick() {
    _dvrChatReplayHookChat();
    const page = document.getElementById('page-channel');
    const sidebar = document.getElementById('chat-sidebar');
    const live = document.getElementById('chat-messages');
    if (!page || !page.classList.contains('active') || !sidebar || !live) { _dvrChatReplaySetHidden(); return; }
    const dvr = typeof dvrState !== 'undefined' ? dvrState : null;
    const video = document.getElementById('video-element');
    const sec = _dvrChatReplayStreamSec(dvr, video);
    const streamId = dvr && dvr.streamId != null ? String(dvr.streamId) : null;
    const startMs = dvr && Number(dvr.streamStartTime) > 0 ? Number(dvr.streamStartTime) : 0;
    if (sec == null || streamId == null || !startMs) { _dvrChatReplaySetHidden(); return; }
    _dvrChatReplayEnsure(sidebar, live);
    const state = dvrChatReplayState;
    if (state.streamId !== streamId || state.startMs !== startMs) {
        state.streamId = streamId;
        state.startMs = startMs;
        state.status = 'idle';
        state.entries = [];
        state.shown = [];
        state.stick = true;
        state.lastSec = null;
        state.retryAt = 0;
        state.fetchedAt = 0;
        _dvrChatReplayFetch(streamId, startMs);
    } else if (state.status === 'idle' || (state.status === 'error' && Date.now() >= state.retryAt)) {
        _dvrChatReplayFetch(streamId, startMs);
    } else if (state.status === 'ready' && !state.fetching && Date.now() >= state.retryAt
        && Date.now() - state.fetchedAt >= DVR_CHAT_REPLAY_REFRESH_MS) {
        _dvrChatReplayFetch(streamId, startMs, { refresh: true });
    }
    sidebar.classList.add('dvr-chat-replaying');
    state.panel.hidden = false;
    if (state.lastSec != null && Math.abs(sec - state.lastSec) > 2) state.stick = true;
    state.lastSec = sec;
    _dvrChatReplayPaint(sec);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById && !window._ovDvrChatReplayStarted) {
    window._ovDvrChatReplayStarted = true;
    window.addEventListener('ov-live:dvr-ready', () => { try { _dvrChatReplayTick(); } catch { /* */ } });
    window.addEventListener('openvibe-auth-changed', () => {
        _dvrChatReplayInvalidate();
        try { _dvrChatReplayTick(); } catch { /* */ }
    });
    window.addEventListener('storage', (e) => {
        if (e && e.key && e.key !== 'token' && e.key !== 'ov_token') return;
        _dvrChatReplayInvalidate();
        try { _dvrChatReplayTick(); } catch { /* */ }
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) { try { _dvrChatReplayTick(); } catch { /* */ } }
    });
    setInterval(() => { try { _dvrChatReplayTick(); } catch { /* */ } }, 500);
    _dvrChatReplayTick();
}
