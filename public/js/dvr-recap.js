'use strict';
/**
 * "While you were away" return recap (plan-dvr §5, option): when a viewer comes back to a live channel after
 * actually leaving (tab hidden, page hidden/closed while visible) and the channel's verified DVR timeline has
 * highlights since their departure, offer a compact recap of up to five markers and play them as a short ≤30 s reel
 * before returning to live. Departure and return use the viewer's own position: a viewer who was rewound when they
 * left is offered the highlights from their playhead on, not only those after the live edge. That playhead is read only
 * once it is verified (the element on the source the player gave it, loaded, no seek under way) and mapped through the
 * history's own row for that source's recording, which after a rollover to a new part is still the old one; a return
 * waits for it rather than guess the live edge. How long the viewer was away is wall-clock time; which highlights they
 * missed runs from their playhead when they left to their playhead now.
 *
 * It reads only the verified marker rows dvr-markers.js already bound to the current recording part/revision
 * (`_dvrMarkerRows(_dvrModel())`), records departures against the verified server clock under the canonical channel
 * name, and uses the existing verified seek resolver (`_dvrGo`) so it never lands in a gap, the pending tail or another
 * part. Leaving a hidden tab or the channel via in-app navigation never overwrites the departure checkpoint,
 * uninterrupted viewing never offers a recap, each replayed marker is revalidated against the current session/part
 * before seeking, unplayable current-part markers are skipped instead of seeking an earlier part, and Skip / replay
 * cleanup act only on the original player while live instead of restarting the live player.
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
    away: false,
    arrivalPending: true,
    sessionKey: null,
    playerKey: null,
    page: null,
    departureKind: null,
    departurePlayerKey: null,
    lastPlayhead: null,
    arrival: null,
};

/** The canonical channel identity (username, case-insensitive; never the signed-in viewer or raw URL path). */
function _dvrRecapChannelKey() {
    let raw = '';
    if (typeof currentChannelUsername !== 'undefined' && currentChannelUsername) raw = String(currentChannelUsername);
    else if (typeof location !== 'undefined' && location) {
        const m = /^\/@([^/]+)/.exec(String(location.pathname || ''));
        if (m) { try { raw = decodeURIComponent(m[1]); } catch { raw = m[1]; } }
    }
    raw = raw.trim().replace(/^@+/, '').toLowerCase();
    return raw || '';
}

function _dvrRecapStorageKey() {
    const channel = _dvrRecapChannelKey();
    return channel ? `ov.dvr.lastSeen:${channel}` : null;
}

/** Where the viewer was watching when they left, beside the departure checkpoint (see _dvrRecapLoad). */
function _dvrRecapWatchedKey() {
    const channel = _dvrRecapChannelKey();
    return channel ? `ov.dvr.lastWatched:${channel}` : null;
}

/** Whether the app is on a channel route (not Home/etc.): only there may an arrival rearm the recap. */
function _dvrRecapOnChannelRoute() {
    if (dvrRecapState.page) return dvrRecapState.page === 'channel';
    if (typeof currentPage !== 'undefined' && currentPage) return currentPage === 'channel';
    if (typeof location !== 'undefined' && location) return /^\/@[^/]+(?:\/|$)/.test(String(location.pathname || ''));
    return false;
}

/**
 * The live wall-clock moment (epoch ms) from the server's verified stream start and server clock, or null while
 * either is unknown (never a browser wall-clock estimate).
 */
function _dvrRecapClockMs() {
    const st = typeof dvrState !== 'undefined' && dvrState ? dvrState : null;
    if (!st) return null;
    const start = Number(st.streamStartTime) || 0;
    if (!start || st.serverNow == null || typeof _dvrLiveEdge !== 'function') return null;
    const live = Number(_dvrLiveEdge());
    if (!Number.isFinite(live) || live <= 0) return null;
    return start + live * 1000;
}

/**
 * A recording's own start in stream seconds, from the history's row for that VOD: the recording part's (activeAt with
 * the activeVod the same answer gave) or an earlier part's. Null while the history does not list it yet, as between a
 * rollover's new VOD and the history that places it: nothing is mapped through another recording's start.
 */
function _dvrRecapVodAt(vodId) {
    if (vodId == null) return null;
    const id = String(vodId);
    if (dvrState.activeVod != null && String(dvrState.activeVod) === id && dvrState.activeAt != null) {
        const at = Number(dvrState.activeAt);
        return Number.isFinite(at) ? at : null;
    }
    const earlier = Array.isArray(dvrState.earlier) ? dvrState.earlier : [];
    const row = earlier.find((p) => p && p.vodId != null && String(p.vodId) === id);
    const at = row ? Number(row.at) : NaN;
    return Number.isFinite(at) ? at : null;
}

/** Whether the video element is actually on the given source (not the one before it while the new one is set up). */
function _dvrRecapOnSource(video, src) {
    const hls = dvrState.dvrHls;
    if (hls) return hls.media === video;
    const cur = String(video.currentSrc || video.src || '');
    return !!cur && cur.indexOf(String(src)) >= 0;
}

/**
 * The stream second the rewound video is verifiably at, or null while it cannot be read. Verified means the source the
 * player last gave the video (dvrState.playingFrom) is still the attached one (dvrSrc), the element is on it (a playlist
 * still loading its player leaves the previous source on the element), it has a frame at the playhead
 * (readyState ≥ HAVE_CURRENT_DATA) and no seek is under way. It maps by that source's own recording, through the
 * history's row for its VOD: after a rollover the video still plays the old recording, which starts earlier than the
 * bar's new recording part.
 */
function _dvrRecapPlayheadSec() {
    const from = dvrState.playingFrom;
    if (!from || !from.src || from.src !== dvrState.dvrSrc) return null;
    const video = typeof document !== 'undefined' && document && typeof document.getElementById === 'function'
        ? document.getElementById('video-element') : null;
    if (!video || video.seeking || !(Number(video.readyState) >= 2) || !_dvrRecapOnSource(video, from.src)) return null;
    const local = Number(video.currentTime);
    const at = _dvrRecapVodAt(from.vodId);
    if (at == null || !Number.isFinite(local) || local < 0) return null;
    const sec = at + local;
    return Number.isFinite(sec) && sec >= 0 ? sec : null;
}

/**
 * The moment the viewer is actually watching (epoch ms): the live edge at live, else the verified rewound playhead
 * (never later than the verified live moment). Null while the server clock is unknown or the rewound playhead cannot
 * be verified yet: the caller waits instead of guessing the live edge.
 */
function _dvrRecapWatchedMs() {
    const live = _dvrRecapClockMs();
    if (live == null) return null;
    if (dvrState.isLive !== false) return live;
    const sec = _dvrRecapPlayheadSec();
    if (sec == null) return null;
    const ms = Math.min(live, Number(dvrState.streamStartTime) + sec * 1000);
    dvrRecapState.lastPlayhead = { from: dvrState.playingFrom, ms };
    return ms;
}

/**
 * Where a departure is checkpointed (it cannot wait): the verified watched moment; while a rewound playhead cannot be
 * read, the later of the last verified reading for the same attached source and the moment its seek asked for (when its
 * recording is placed by the history); the live edge only when neither is known.
 */
function _dvrRecapDepartureMs() {
    const watched = _dvrRecapWatchedMs();
    if (watched != null) return watched;
    const live = _dvrRecapClockMs();
    if (live == null) return null;
    const from = dvrState.isLive === false ? dvrState.playingFrom : null;
    if (!from) return live;
    const at = _dvrRecapVodAt(from.vodId);
    const t = Number(from.t);
    let ms = at != null && Number.isFinite(t) && t >= 0 ? Number(dvrState.streamStartTime) + (at + t) * 1000 : NaN;
    const last = dvrRecapState.lastPlayhead;
    if (last && last.from === from && Number.isFinite(last.ms) && !(last.ms <= ms)) ms = last.ms;
    return Number.isFinite(ms) ? Math.min(live, ms) : live;
}

/**
 * The departure checkpoint: { wall, seen } — the verified live moment the viewer left at (how long they were away is
 * measured from it, on the wall clock) and the moment they were watching then (the highlights after it are the missed
 * ones). The checkpoint key keeps one number, the live moment, as the previous release wrote and reads it (a tab still
 * on it shares this storage); the watched moment is "wall,seen" under its own key, and counts only beside the very
 * checkpoint it was saved with: a checkpoint written without it (an older tab) is a viewer at live.
 */
function _dvrRecapLoad() {
    const key = _dvrRecapStorageKey();
    if (!key) return null;
    let raw = null;
    try { raw = localStorage.getItem(key); } catch { return null; }
    const wall = Number(raw == null ? '' : raw);
    if (!(wall > 0)) return null;
    let seen = wall;
    try {
        const [w, s] = String(localStorage.getItem(_dvrRecapWatchedKey()) || '').split(',').map(Number);
        if (w === wall && s > 0) seen = Math.min(s, wall);
    } catch { /* the live moment alone */ }
    return { wall, seen };
}

/** The watched moment of the departure checkpoint (0: none). */
function _dvrRecapLoadLast() {
    const cp = _dvrRecapLoad();
    return cp ? cp.seen : 0;
}

/**
 * The return being decided: { wall, seen } — the verified live moment the viewer came back at, and where they were
 * watching then (null until it can be read). The decision may wait (a playhead still loading, a marker feed still in
 * flight); what plays on screen meanwhile was watched, not missed, and is not time away. A playhead first read later is
 * taken back by the time on screen since the return.
 */
function _dvrRecapNoteArrival() {
    const clock = _dvrRecapClockMs();
    if (clock == null) return null;
    let a = dvrRecapState.arrival;
    if (!a) a = dvrRecapState.arrival = { wall: clock, seen: null };
    if (a.seen == null) {
        const watched = _dvrRecapWatchedMs();
        if (watched != null) a.seen = watched - Math.max(0, clock - a.wall);
    }
    return a;
}

/** Save the checkpoint: the watched moment `ms`, left at the verified live moment `wall` (the same moment at live). */
function _dvrRecapSaveLast(ms = _dvrRecapClockMs(), wall = ms) {
    const key = _dvrRecapStorageKey();
    if (!key || !Number.isFinite(ms) || ms <= 0) return false;
    const seen = Math.round(ms);
    const left = Number.isFinite(wall) && Math.round(wall) > seen ? Math.round(wall) : seen;
    try { localStorage.setItem(key, String(left)); } catch { return false; }
    try { localStorage.setItem(_dvrRecapWatchedKey(), `${left},${seen}`); } catch { /* read as a viewer at live */ }
    return true;
}

/** Identity of the original live player (stream session), stable across marker-feed refreshes. */
function _dvrRecapPlayerKey() {
    const st = typeof dvrState !== 'undefined' && dvrState ? dvrState : null;
    if (!st || !st.active) return '';
    const channel = _dvrRecapChannelKey();
    if (!channel) return '';
    return JSON.stringify([
        channel,
        st.streamId == null ? '' : String(st.streamId),
        Number(st.streamStartTime) || 0,
        st.epoch == null ? '' : String(st.epoch),
        st.playerGen == null ? '' : String(st.playerGen),
    ]);
}

/** Identity of the current DVR session/recording part; queued recap seeks are abandoned when it changes. */
function _dvrRecapSessionKey() {
    const st = typeof dvrState !== 'undefined' && dvrState ? dvrState : null;
    if (!st || !st.active) return '';
    const channel = _dvrRecapChannelKey();
    if (!channel) return '';
    return JSON.stringify([
        channel,
        st.streamId == null ? '' : String(st.streamId),
        Number(st.streamStartTime) || 0,
        st.epoch == null ? '' : String(st.epoch),
        st.markerObjectId == null ? '' : String(st.markerObjectId),
        st.markerRevision == null ? '' : String(st.markerRevision),
        st.activeAt == null ? '' : String(st.activeAt),
        st.vodId == null ? '' : String(st.vodId),
        st.hlsUrl == null ? '' : String(st.hlsUrl),
    ]);
}

/**
 * Up to five validated highlight rows between the watched moments lastSeenMs and nowMs, oldest first; empty until away
 * long enough. How long the viewer was away is wall-clock time (awayMs; by default the span itself): a rewound viewer
 * who comes back after 5 s is not "away" because their playhead was far behind, and one away for 45 s whose playhead
 * moved 20 s still missed what it passed.
 */
function _dvrRecapCollect(lastSeenMs, nowMs, awayMs = nowMs - lastSeenMs) {
    if (typeof dvrState === 'undefined' || !dvrState || !Array.isArray(dvrState.markers)) return [];
    if (!Number.isFinite(lastSeenMs) || !Number.isFinite(nowMs) || !(awayMs >= DVR_RECAP_MIN_AWAY_MS)) return [];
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
    dvrRecapState.step = 0;
    if (dvrRecapState.playBtn) { dvrRecapState.playBtn.disabled = false; dvrRecapState.playBtn.textContent = 'Play recap'; }
    if (save) _dvrRecapSaveLast();
}

function _dvrRecapHide(save = false) {
    _dvrRecapCancel(save);
    dvrRecapState.rows = [];
    dvrRecapState.sessionKey = null;
    dvrRecapState.playerKey = null;
    if (dvrRecapState.panel) dvrRecapState.panel.hidden = true;
}

function _dvrRecapShow(rows) {
    if (!Array.isArray(rows) || !rows.length) return false;
    const session = _dvrRecapSessionKey();
    const player = _dvrRecapPlayerKey();
    if (!session || !player) return false;
    const panel = _dvrRecapEnsurePanel();
    if (!panel) return false;
    dvrRecapState.sessionKey = session;
    dvrRecapState.playerKey = player;
    dvrRecapState.rows = rows.slice();
    dvrRecapState.step = 0;
    const secs = _dvrRecapSeconds(rows);
    if (dvrRecapState.sub) dvrRecapState.sub.textContent = `${rows.length} highlight${rows.length === 1 ? '' : 's'} since you left · ${secs} s recap`;
    if (dvrRecapState.playBtn) { dvrRecapState.playBtn.disabled = false; dvrRecapState.playBtn.textContent = 'Play recap'; }
    panel.hidden = false;
    return true;
}

function _dvrRecapAtLive() {
    return !(typeof dvrState !== 'undefined' && dvrState && dvrState.isLive === false);
}

/** Return the original player to live only when the active DVR player is still that same player. */
function _dvrRecapReturnLive(playerKey) {
    if (!playerKey || _dvrRecapPlayerKey() !== playerKey) return false;
    if (_dvrRecapAtLive()) return false;
    if (typeof jumpToLive === 'function') {
        try { jumpToLive(); return true; } catch { /* */ }
    }
    return false;
}

/** Record a real departure once, against the verified server clock and canonical channel; never overwrite away. */
function _dvrRecapRecordDeparture(kind = 'route') {
    if (dvrRecapState.away) return false;
    const departingKey = dvrRecapState.playerKey || _dvrRecapPlayerKey();
    dvrRecapState.away = true;
    dvrRecapState.departureKind = kind;
    dvrRecapState.departurePlayerKey = departingKey || null;
    dvrRecapState.arrivalPending = false;
    dvrRecapState.arrival = null;
    _dvrRecapHide(false);
    // Checkpoint where the viewer was watching, not the live edge: a rewound viewer has not seen the highlights
    // between their playhead and live yet.
    return _dvrRecapSaveLast(_dvrRecapDepartureMs(), _dvrRecapClockMs());
}

/** A route departure waits for the departed mini-player to go away (a new player session) before rearming. */
function _dvrRecapCanRearm() {
    if (!dvrRecapState.away || dvrRecapState.departureKind !== 'route') return true;
    const key = _dvrRecapPlayerKey();
    return !key || key !== dvrRecapState.departurePlayerKey;
}

function _dvrRecapRearm() {
    if (!_dvrRecapCanRearm()) return false;
    dvrRecapState.away = false;
    dvrRecapState.departureKind = null;
    dvrRecapState.departurePlayerKey = null;
    dvrRecapState.arrivalPending = true;
    dvrRecapState.arrival = null;
    _dvrRecapNoteArrival();
    return true;
}

function _dvrRecapSkip() {
    const bound = dvrRecapState.playerKey;
    const samePlayer = !!bound && _dvrRecapPlayerKey() === bound;
    const wasLive = samePlayer ? _dvrRecapAtLive() : true;
    _dvrRecapHide(samePlayer);
    if (samePlayer && !wasLive) _dvrRecapReturnLive(bound);
}

/** Re-find a captured bound marker in the current verified rows; null when its session/part/placement changed. */
function _dvrRecapMatchRow(m, row) {
    if (!row || typeof row.id !== 'string' || typeof _dvrMarkerRows !== 'function') return null;
    let rows = [];
    try { rows = _dvrMarkerRows(m) || []; } catch { return null; }
    for (const r of rows) {
        if (!r || r.id !== row.id) continue;
        if (r.recordingId !== row.recordingId || r.revision !== row.revision) continue;
        if (String(r.partVodId) !== String(row.partVodId)) continue;
        if (!Number.isFinite(r.localSec) || !Number.isFinite(row.localSec) || Math.abs(r.localSec - row.localSec) > 0.25) continue;
        if (!Number.isFinite(r.streamSec) || !Number.isFinite(row.streamSec) || Math.abs(r.streamSec - row.streamSec) > 0.25) continue;
        return r;
    }
    return null;
}

/** Play the collected markers for DVR_RECAP_STEP_MS each, then land back at live. */
function _dvrRecapPlay() {
    if (dvrRecapState.playing || !dvrRecapState.rows.length) return false;
    const session = _dvrRecapSessionKey();
    const player = _dvrRecapPlayerKey();
    if (!session || !player || (dvrRecapState.sessionKey && dvrRecapState.sessionKey !== session)
        || (dvrRecapState.playerKey && dvrRecapState.playerKey !== player)) {
        _dvrRecapHide(false);
        return false;
    }
    dvrRecapState.sessionKey = session;
    dvrRecapState.playerKey = player;
    const rows = dvrRecapState.rows.slice();
    const gen = ++dvrRecapState.gen;
    dvrRecapState.playing = true;
    dvrRecapState.step = 0;
    if (dvrRecapState.playBtn) { dvrRecapState.playBtn.disabled = true; dvrRecapState.playBtn.textContent = 'Playing…'; }
    const cancelPlayback = (returnLive = false) => {
        if (gen !== dvrRecapState.gen) return;
        dvrRecapState.playing = false;
        _dvrRecapHide(false);
        if (returnLive) _dvrRecapReturnLive(player);
    };
    const finishPlayback = () => {
        const atLive = _dvrRecapAtLive();
        dvrRecapState.playing = false;
        _dvrRecapHide(true);
        if (!atLive) _dvrRecapReturnLive(player);
    };
    let seeked = false;
    const advance = () => {
        if (gen !== dvrRecapState.gen || !dvrRecapState.playing) return;
        // Back at live after a recap seek: the viewer went live themselves; stay there instead of rewinding again.
        if (seeked && _dvrRecapAtLive()) { _dvrRecapHide(true); return; }
        // A stream switch makes the queued seek stale and must never touch the new player.
        if (_dvrRecapPlayerKey() !== player) { cancelPlayback(false); return; }
        // A marker refresh or changed recording part on the same original player cancels the stale seek and
        // returns that player live instead of leaving it rewound.
        if (_dvrRecapSessionKey() !== session) { cancelPlayback(true); return; }
        const m = typeof _dvrModel === 'function' ? _dvrModel() : null;
        while (dvrRecapState.step < rows.length) {
            const row = rows[dvrRecapState.step++];
            const current = m ? _dvrRecapMatchRow(m, row) : null;
            if (!current) { cancelPlayback(true); return; }
            const r = typeof m.resolve === 'function' ? m.resolve(current.streamSec) : null;
            if (!r || r.toLive || r.pending) { cancelPlayback(true); return; }
            const part = r.partRef || null;
            const vodId = part ? (part.vodId != null ? part.vodId : (part.ref && part.ref.vodId))
                : (typeof dvrState !== 'undefined' && dvrState ? dvrState.vodId : null);
            if (vodId != null && String(vodId) !== String(current.partVodId)) { cancelPlayback(true); return; }
            // The current recording part is not playable yet: _dvrGo would fall back to the previous part.
            // Skip that marker instead of seeking somewhere else.
            if (!part && typeof _dvrRecordingReady === 'function' && !_dvrRecordingReady()) continue;
            if (typeof _dvrGo === 'function') {
                try { _dvrGo(m, r); } catch { /* the next marker or live still proceeds */ }
                seeked = true;
            }
            if (dvrRecapState.sub) dvrRecapState.sub.textContent = `Recap ${dvrRecapState.step}/${rows.length}${current.label ? ' · ' + current.label : ''}`;
            dvrRecapState.timer = setTimeout(advance, DVR_RECAP_STEP_MS);
            return;
        }
        finishPlayback();
    };
    advance();
    return true;
}

/**
 * The viewer took the player over during the reel (LIVE, the bar, a highlight step, play/pause, the seek keys): stop
 * the reel where they put it, never seek them away again, and count the recap as seen. Only what moves or stops the
 * picture counts: volume, fullscreen, chat, stats, clip and the moment's share link leave the reel playing.
 * The bar is taken on pointerdown: its touch seek cancels touchstart (stream-player.js setupDVRSeek), so a phone
 * never sends it a click, and a mouse drag released off the bar clicks somewhere else. The keys are the player's own
 * (ArrowLeft / ArrowRight anywhere in #video-container).
 */
const DVR_RECAP_TAKEOVER_CLICK = '#dvr-progress-wrap, #btn-play-pause, #dvr-live-btn';
function _dvrRecapTakeover(e) {
    if (!dvrRecapState.playing || !e) return false;
    const t = e.target;
    if (!t || typeof t.closest !== 'function') return false;
    if (e.type === 'keydown') {
        if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || !t.closest('#video-container')) return false;
    } else if (e.type === 'pointerdown') {
        if (!t.closest('#dvr-progress-wrap') || t.closest('#dvr-share-btn, .dvr-step-btn')) return false;
    } else if (!t.closest(DVR_RECAP_TAKEOVER_CLICK) || t.closest('#dvr-share-btn')) return false;
    _dvrRecapHide(true);
    return true;
}

function _dvrRecapRefreshMarkers() {
    if (typeof _loadDvrMarkers !== 'function' || typeof dvrState === 'undefined' || !dvrState) return;
    if (!dvrState.markerFeed || dvrState.markerFlight) return;
    try { _loadDvrMarkers(); } catch { /* the next poll retries */ }
}

function _dvrRecapCheck() {
    if (typeof dvrState === 'undefined' || !dvrState || !dvrState.active || dvrRecapState.playing) return false;
    if (typeof document !== 'undefined' && document && document.hidden) return false;
    if (!_dvrRecapOnChannelRoute()) {
        if (dvrRecapState.panel && !dvrRecapState.panel.hidden) _dvrRecapHide(false);
        return false;
    }
    if (dvrRecapState.panel && !dvrRecapState.panel.hidden) {
        if (dvrRecapState.sessionKey && _dvrRecapSessionKey() !== dvrRecapState.sessionKey) _dvrRecapHide(false);
        else return true;
    }
    if (!dvrRecapState.arrivalPending) return false;
    // The moment of the return, noted before any wait below, so that waiting never counts as time away.
    const arrival = _dvrRecapNoteArrival();
    if (dvrState.markerFlight) return false; // wait for the refreshed bound rows before deciding
    if (!_dvrRecapStorageKey()) return false;
    // The viewer's position when they came back: a player still rewound on return only owes the highlights it played
    // past while hidden, not the ones still ahead of it. A rewound playhead still loading is not a position: wait for
    // it (the arrival stays pending and the 3 s poll asks again) rather than consume the arrival or guess live.
    if (!arrival || arrival.seen == null) return false;
    const now = arrival.seen;
    const last = _dvrRecapLoad();
    if (!last) { dvrRecapState.arrivalPending = false; dvrRecapState.arrival = null; return false; }
    // Wait for the verified marker feed to resolve for this session before deciding.
    if (!Array.isArray(dvrState.markers)) return false;
    // Away: wall clock to wall clock, up to the return. Missed: playhead to playhead, up to the return.
    const rows = _dvrRecapCollect(last.seen, now, arrival.wall - last.wall);
    dvrRecapState.arrivalPending = false;
    dvrRecapState.arrival = null;
    if (!rows.length) return false;
    return _dvrRecapShow(rows);
}

function _dvrRecapInit() {
    if (dvrRecapState.inited) return;
    dvrRecapState.inited = true;
    _dvrRecapEnsurePanel();
    if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
        window.addEventListener('ov-live:dvr-before-reset', () => {
            const hidden = typeof document !== 'undefined' && document && document.hidden;
            const oldDeparturePlayer = dvrRecapState.departurePlayerKey && _dvrRecapPlayerKey() === dvrRecapState.departurePlayerKey;
            if (!hidden && !dvrRecapState.away && !oldDeparturePlayer && typeof dvrState !== 'undefined' && dvrState && dvrState.active) {
                _dvrRecapRecordDeparture('route');
            } else if (dvrRecapState.playing || (dvrRecapState.panel && !dvrRecapState.panel.hidden)) {
                _dvrRecapHide(false);
            }
        });
        window.addEventListener('ov-live:dvr-ready', () => {
            _dvrRecapEnsurePanel();
            if (dvrRecapState.sessionKey && _dvrRecapSessionKey() !== dvrRecapState.sessionKey && !dvrRecapState.playing) _dvrRecapHide(false);
            const visible = !(typeof document !== 'undefined' && document && document.hidden);
            // A poll from the mini player on Home must never clear the departure; only the channel route rearms,
            // and a route departure waits for a new player session (the departed mini player must be torn down).
            if (!visible || !_dvrRecapOnChannelRoute()) return;
            if (dvrRecapState.away) {
                if (!_dvrRecapRearm()) return;
                _dvrRecapRefreshMarkers();
            }
            if (dvrRecapState.arrivalPending) _dvrRecapCheck();
        });
        window.addEventListener('pagehide', () => {
            if (typeof document !== 'undefined' && document && document.hidden) return; // keep the departure checkpoint
            _dvrRecapRecordDeparture('hidden');
        });
        window.addEventListener('pageshow', (e) => {
            if (!e || !e.persisted) return;
            if (!_dvrRecapOnChannelRoute() || (typeof document !== 'undefined' && document && document.hidden)) return;
            if (!_dvrRecapRearm()) return;
            dvrRecapState.arrivalPending = true;
            _dvrRecapEnsurePanel();
            _dvrRecapRefreshMarkers();
            _dvrRecapCheck();
        });
    }
    if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
        // Capture phase: runs before the control's own handler (some stop propagation).
        for (const type of ['click', 'pointerdown', 'keydown']) document.addEventListener(type, _dvrRecapTakeover, true);
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                if (!dvrRecapState.away) _dvrRecapRecordDeparture('hidden');
                return;
            }
            if (!_dvrRecapOnChannelRoute()) return;
            if (!_dvrRecapRearm()) return;
            dvrRecapState.arrivalPending = true;
            _dvrRecapEnsurePanel();
            _dvrRecapRefreshMarkers();
            _dvrRecapCheck();
        });
        document.addEventListener('ov:page', (e) => {
            const info = e && e.detail ? e.detail : {};
            if (info.page) dvrRecapState.page = String(info.page);
            const hidden = !!(document && document.hidden);
            if (info.page === 'channel') {
                if (!hidden && (dvrRecapState.away || info.changed)) {
                    // The old mini-player may still be running while Back renders the channel: keep the recorded
                    // departure until the new player session tears it down and becomes ready.
                    if (!_dvrRecapRearm()) return;
                    _dvrRecapEnsurePanel();
                    _dvrRecapRefreshMarkers();
                    _dvrRecapCheck();
                }
            } else if (info.changed && !hidden && typeof dvrState !== 'undefined' && dvrState && dvrState.active) {
                _dvrRecapRecordDeparture('route');
            }
        });
    }
    if (typeof setInterval === 'function') {
        dvrRecapState.interval = setInterval(() => {
            if (typeof document !== 'undefined' && document && document.hidden) return;
            // Keep a recent verified reading of a rewound playhead for a departure that finds it loading.
            if (typeof dvrState !== 'undefined' && dvrState && dvrState.isLive === false && !dvrRecapState.away) _dvrRecapWatchedMs();
            if (!_dvrRecapOnChannelRoute()) {
                if (!dvrRecapState.away && (dvrRecapState.playing || (dvrRecapState.panel && !dvrRecapState.panel.hidden))) _dvrRecapHide(false);
                return;
            }
            if (dvrRecapState.playing) {
                const bound = dvrRecapState.playerKey;
                if (bound && _dvrRecapPlayerKey() !== bound) {
                    dvrRecapState.playing = false;
                    _dvrRecapHide(false);
                } else if (dvrRecapState.sessionKey && _dvrRecapSessionKey() !== dvrRecapState.sessionKey) {
                    dvrRecapState.playing = false;
                    _dvrRecapHide(false);
                    _dvrRecapReturnLive(bound);
                }
                return;
            }
            if (dvrRecapState.panel && !dvrRecapState.panel.hidden) {
                if (dvrRecapState.playerKey && _dvrRecapPlayerKey() !== dvrRecapState.playerKey) _dvrRecapHide(false);
                else if (dvrRecapState.sessionKey && _dvrRecapSessionKey() !== dvrRecapState.sessionKey) _dvrRecapHide(false);
                return;
            }
            if (dvrRecapState.arrivalPending) _dvrRecapCheck();
        }, 3000);
    }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof window.addEventListener === 'function') _dvrRecapInit();
