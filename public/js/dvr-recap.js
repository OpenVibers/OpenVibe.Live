'use strict';
/**
 * "While you were away" return recap (plan-dvr §5, option): when a viewer comes back to a live channel after
 * leaving (or the tab was hidden) and the channel's verified DVR timeline has highlights since their last visit,
 * offer a compact recap of up to five markers and play them as a short ≤30 s reel before returning to live.
 *
 * It reads only the verified marker rows dvr-markers.js already bound to the current recording part/revision
 * (`_dvrMarkerRows(_dvrModel())`), saves the last live wall-clock moment in localStorage per channel, and uses the
 * existing verified seek resolver (`_dvrGo`) so it never lands in a gap, the pending tail or another part. Both
 * Play and Skip return to the live edge; closing/reloading the tab while away keeps the last-seen marker.
 */
const DVR_RECAP_LIMIT = 5;
const DVR_RECAP_STEP_MS = 6000;
const DVR_RECAP_MIN_AWAY_MS = 30000;
const dvrRecapState = {
    inited: false,
    playing: false,
    rows: [],
    step: 0,
    timer: null,
    gen: 0,
    panel: null,
    title: null,
    sub: null,
    playBtn: null,
    skipBtn: null,
    interval: null,
};

function _dvrRecapStorageKey() {
    const name = typeof currentUsername !== 'undefined' && currentUsername
        ? String(currentUsername)
        : (typeof location !== 'undefined' ? String(location.pathname || '') : '');
    return `ov.dvr.lastSeen:${name}`;
}

/** The current live moment on the verified server clock (epoch ms), or null until the stream clock is known. */
function _dvrRecapClockMs() {
    const start = Number(typeof dvrState !== 'undefined' && dvrState ? dvrState.streamStartTime : 0) || 0;
    if (!start || typeof _dvrLiveEdge !== 'function') return null;
    const live = Number(_dvrLiveEdge());
    if (!Number.isFinite(live) || live <= 0) return null;
    return start + live * 1000;
}

function _dvrRecapLoadLast() {
    try { return Number(localStorage.getItem(_dvrRecapStorageKey())) || 0; } catch { return 0; }
}

function _dvrRecapSaveLast(ms = _dvrRecapClockMs()) {
    if (!Number.isFinite(ms) || ms <= 0) return false;
    try { localStorage.setItem(_dvrRecapStorageKey(), String(Math.round(ms))); return true; } catch { return false; }
}

/** Up to five validated highlight rows missed since lastSeenMs, oldest first; empty until away long enough. */
function _dvrRecapCollect(lastSeenMs, nowMs) {
    if (typeof dvrState === 'undefined' || !dvrState || !Array.isArray(dvrState.markers)) return [];
    if (!Number.isFinite(lastSeenMs) || !Number.isFinite(nowMs) || nowMs - lastSeenMs < DVR_RECAP_MIN_AWAY_MS) return [];
    const start = Number(dvrState.streamStartTime) || 0;
    if (!start || typeof _dvrModel !== 'function' || typeof _dvrMarkerRows !== 'function') return [];
    let rows = [];
    try { rows = _dvrMarkerRows(_dvrModel()) || []; } catch { return []; }
    const missed = [];
    for (const row of rows) {
        if (!row || !Number.isFinite(row.streamSec)) continue;
        const wall = start + row.streamSec * 1000;
        if (wall > lastSeenMs && wall <= nowMs) missed.push(row);
    }
    missed.sort((a, b) => a.streamSec - b.streamSec || String(a.id || '').localeCompare(String(b.id || '')));
    return missed.slice(-DVR_RECAP_LIMIT);
}

function _dvrRecapSeconds(rows) {
    const n = Array.isArray(rows) ? rows.length : 0;
    return Math.min(30, Math.round(n * DVR_RECAP_STEP_MS / 1000));
}

function _dvrRecapEnsurePanel() {
    const box = typeof document !== 'undefined' && document ? document.getElementById('video-container') : null;
    if (!box) return null;
    let panel = document.getElementById('dvr-recap');
    if (panel && panel.parentNode !== box) { if (panel.parentNode && panel.parentNode.removeChild) panel.parentNode.removeChild(panel); panel = null; }
    if (!panel) {
        panel = document.createElement('section');
        panel.id = 'dvr-recap';
        panel.className = 'dvr-recap';
        panel.hidden = true;
        panel.setAttribute('aria-label', 'While you were away recap');
        const title = document.createElement('p');
        title.className = 'dvr-recap-title';
        title.textContent = 'While you were away';
        const sub = document.createElement('p');
        sub.className = 'dvr-recap-sub';
        const actions = document.createElement('div');
        actions.className = 'dvr-recap-actions';
        const play = document.createElement('button');
        play.type = 'button'; play.id = 'dvr-recap-play'; play.className = 'dvr-recap-primary'; play.textContent = 'Play recap';
        play.addEventListener('click', () => _dvrRecapPlay());
        const skip = document.createElement('button');
        skip.type = 'button'; skip.id = 'dvr-recap-skip'; skip.className = 'dvr-recap-skip'; skip.textContent = 'Skip live';
        skip.addEventListener('click', () => _dvrRecapSkip());
        actions.appendChild(play); actions.appendChild(skip);
        panel.appendChild(title); panel.appendChild(sub); panel.appendChild(actions);
        box.appendChild(panel);
        dvrRecapState.title = title; dvrRecapState.sub = sub; dvrRecapState.playBtn = play; dvrRecapState.skipBtn = skip;
    }
    dvrRecapState.panel = panel;
    if (!dvrRecapState.title) dvrRecapState.title = panel.querySelector('.dvr-recap-title');
    if (!dvrRecapState.sub) dvrRecapState.sub = panel.querySelector('.dvr-recap-sub');
    return panel;
}

function _dvrRecapCancel(save = false) {
    dvrRecapState.gen++;
    if (dvrRecapState.timer) { clearTimeout(dvrRecapState.timer); dvrRecapState.timer = null; }
    dvrRecapState.playing = false;
    if (dvrRecapState.playBtn) { dvrRecapState.playBtn.disabled = false; dvrRecapState.playBtn.textContent = 'Play recap'; }
    if (save) _dvrRecapSaveLast();
}

function _dvrRecapHide(save = false) {
    _dvrRecapCancel(save);
    dvrRecapState.rows = [];
    if (dvrRecapState.panel) dvrRecapState.panel.hidden = true;
}

function _dvrRecapShow(rows) {
    if (!Array.isArray(rows) || !rows.length) return false;
    const panel = _dvrRecapEnsurePanel();
    if (!panel) return false;
    dvrRecapState.rows = rows.slice();
    dvrRecapState.step = 0;
    const secs = _dvrRecapSeconds(rows);
    if (dvrRecapState.sub) dvrRecapState.sub.textContent = `${rows.length} highlight${rows.length === 1 ? '' : 's'} since you left · ${secs} s recap`;
    if (dvrRecapState.playBtn) { dvrRecapState.playBtn.disabled = false; dvrRecapState.playBtn.textContent = 'Play recap'; }
    panel.hidden = false;
    return true;
}

function _dvrRecapSkip() {
    _dvrRecapHide(true);
    if (typeof jumpToLive === 'function') { try { jumpToLive(); } catch { /* */ } }
}

/** Play the collected markers for DVR_RECAP_STEP_MS each, then land back at live. */
function _dvrRecapPlay() {
    if (dvrRecapState.playing || !dvrRecapState.rows.length) return false;
    const rows = dvrRecapState.rows.slice();
    const gen = ++dvrRecapState.gen;
    dvrRecapState.playing = true;
    dvrRecapState.step = 0;
    if (dvrRecapState.playBtn) { dvrRecapState.playBtn.disabled = true; dvrRecapState.playBtn.textContent = 'Playing…'; }
    const advance = () => {
        if (gen !== dvrRecapState.gen || !dvrRecapState.playing) return;
        if (dvrRecapState.step >= rows.length) {
            dvrRecapState.playing = false;
            _dvrRecapHide(true);
            if (typeof jumpToLive === 'function') { try { jumpToLive(); } catch { /* */ } }
            return;
        }
        const row = rows[dvrRecapState.step++];
        const m = typeof _dvrModel === 'function' ? _dvrModel() : null;
        const r = m && typeof m.resolve === 'function' ? m.resolve(row.streamSec) : null;
        if (r && !r.toLive && !r.pending && typeof _dvrGo === 'function') {
            try { _dvrGo(m, r); } catch { /* the next marker or live still proceeds */ }
        }
        if (dvrRecapState.sub) dvrRecapState.sub.textContent = `Recap ${dvrRecapState.step}/${rows.length}${row.label ? ' · ' + row.label : ''}`;
        dvrRecapState.timer = setTimeout(advance, DVR_RECAP_STEP_MS);
    };
    advance();
    return true;
}

function _dvrRecapCheck() {
    if (typeof dvrState === 'undefined' || !dvrState || !dvrState.active || dvrRecapState.playing) return false;
    if (dvrRecapState.panel && !dvrRecapState.panel.hidden) return true;
    const now = _dvrRecapClockMs();
    if (now == null) return false;
    const last = _dvrRecapLoadLast();
    if (!last) { _dvrRecapSaveLast(now); return false; }
    const rows = _dvrRecapCollect(last, now);
    if (!rows.length) return false;
    return _dvrRecapShow(rows);
}

function _dvrRecapInit() {
    if (dvrRecapState.inited) return;
    dvrRecapState.inited = true;
    _dvrRecapEnsurePanel();
    if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
        window.addEventListener('ov-live:dvr-ready', () => { _dvrRecapEnsurePanel(); _dvrRecapCheck(); });
        window.addEventListener('pagehide', () => _dvrRecapCancel(true));
    }
    if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) _dvrRecapCancel(true);
            else _dvrRecapCheck();
        });
    }
    if (typeof setInterval === 'function') {
        dvrRecapState.interval = setInterval(() => {
            if (typeof document !== 'undefined' && document && document.hidden) return;
            if (!dvrRecapState.playing) _dvrRecapCheck();
        }, 3000);
    }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof window.addEventListener === 'function') _dvrRecapInit();
