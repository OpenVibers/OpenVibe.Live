/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — the shared player's buttons over Live's picture
   ═══════════════════════════════════════════════════════════════
 * LIVE_SHARED_PLAYER (off by default; plan-one-player step 4, docs/player-controls.md). stream-player.js fetches this
 * file only when the switch is on for this viewer (_spSharedRow), so a viewer with it off, and every embed and pop-out,
 * never downloads it (test/channel-embed.test.js keeps the embed's scripts under 38 KiB). It runs beside
 * stream-player.js, a plain script like it, and uses its sound rules, its pause intent and loadExternalScriptOnce.
 *
 * openvibe-shared player.js is laid in place in the overlay (OVPlayer.create, preset live, inPlace): its play, sound and
 * full screen, with Live's own buttons in its slot, and its rewind bar (ov-timeline.js in the row: the one slim row,
 * ov-player-row.js), which Live's DVR engine feeds (_spTimeline) and which asks Live to seek. The picture, its methods,
 * the parts and their seams, reconnecting, the keys, the mini player and picture in picture stay Live's, and so do the
 * sound rules: a press on the shared play, mute or volume goes through them, and a press on the picture does what it
 * does today. Live's row and bar stay until the shared ones are up (the first press is never later).
 */
const _SP_SLOT = ['dvr-time-display', 'dvr-live-btn', 'viewer-count-badge', 'uptime-badge', 'btn-stats', 'ch-bot-mode-inline', 'btn-fs-chat', 'btn-clip'];
let _spShared = null;
/** The shared row up (stream-player.js _spSharedRow calls it only with the switch on and no JSMpeg canvas). */
function _spSharedRowOn() {
    const video = document.getElementById('video-element'), box = document.getElementById('video-container'), overlay = document.getElementById('video-overlay');
    if (!video || !box || !overlay) return _spSharedRowOff();
    if (_spShared) return;
    const sp = _spShared = { gone: false, off: null, player: null, tl: null, key: '', zero: null, drawn: null };
    const core = (window.ov && ov.url) ? ov.url('/shared/ov-player-core.js') : '/shared/ov-player-core.js';
    loadExternalScriptOnce(core, () => !!window.OVPlayer).then(() => {
        if (sp.gone) return;
        // A core that loads but brings no OVPlayer is a failed load: Live's row stays, and a later on starts over.
        if (!window.OVPlayer) return _spSharedRowOff();
        // A shared release before the in-place bar (4.571.0, which also brought ov-player-canvas.js) would wrap the picture.
        if (!OVPlayer.files('live', { canvas: {} }).includes('ov-player-canvas.js')) return _spSharedRowOff();
        // player.js puts its own kept sound on a video with no muted attribute: here Live's sound rules decide it.
        const own = video.hasAttribute('muted');
        video.setAttribute('muted', '');
        const level = getSavedVolume();
        if (level > 0) video.volume = level / 100;
        sp.player = OVPlayer.create(video, { preset: 'live', controls: { prefs: false, timeline: _spBar(sp, video), player: {
            inPlace: true, live: true, mount: overlay, fullscreen: box, label: 'Live player',
            buttons: _SP_SLOT.map((id) => document.getElementById(id)).filter(Boolean) } } });
        return sp.player.ready.finally(() => { if (!own) video.removeAttribute('muted'); }).then(() => {
            const api = sp.player.part('player');
            if (sp.gone || !api) return sp.gone || _spSharedRowOff();
            api.slot.classList.add('video-controls');   // Live's own buttons keep their look and their phone rules
            // Once a second, and at once when the controls wake (a pointer, a touch, a key): never a place a second old.
            // The wake is Shared's row's too. Live's overlay shows and fades the row (channel.css), and Live already lets
            // a press on a hidden or fading overlay only show it (ovControlsWake). But player.js lets a press through
            // only on a row it thinks awake, and on a phone nothing woke it (the picture's taps are Live's): the first
            // press on a row in plain sight did nothing. Live's wake comes before the press reaches the row.
            const presses = _spSharedPresses(api.root, video, box), tick = setInterval(() => _spBarTick(sp, box), 1000);
            const wake = () => { api.root.dispatchEvent(new Event('pointermove')); _spBarTick(sp, box); };
            window.addEventListener('ov-player-bar-wake', wake);
            sp.off = () => { clearInterval(tick); window.removeEventListener('ov-player-bar-wake', wake); presses(); };
            box.classList.add('ov-shared-row');
            _spBarTick(sp, box);
        });
    }).catch((e) => { console.warn('[Player] shared row:', e && e.message); if (_spShared === sp) _spSharedRowOff(); });
}

/** Back to Live's own row: its buttons go home in their order, and the shared row is taken away. */
function _spSharedRowOff() {
    const sp = _spShared;
    if (!sp) return;
    _spShared = null;
    sp.gone = true;
    if (sp.off) sp.off();
    const row = document.querySelector('#video-overlay > .video-controls');
    const at = (sel) => { const n = row.querySelector(sel); return n && n.parentNode === row ? n : null; };
    // Held first: taking the shared row away puts what was in its More back in its slot, which goes with it.
    const own = _SP_SLOT.map((id) => [id, document.getElementById(id)]);
    if (sp.player) sp.player.destroy();
    if (row) for (const [id, el] of own) if (el && !row.contains(el)) row.insertBefore(el, at(id === 'dvr-time-display' ? '.vc-spacer' : '#btn-fullscreen'));
    document.getElementById('video-container')?.classList.remove('ov-shared-row', 'ov-shared-bar');
}

/** A press on the shared row's play, mute and volume, and on the picture, under Live's rules (the old row's handlers). */
function _spSharedPresses(root, video, box) {
    const offs = [];
    const on = (t, type, f) => { t.addEventListener(type, f, true); offs.push(() => t.removeEventListener(type, f, true)); };
    const mute = () => {
        if (unlockSound()) return;   // sound the browser held back: the first press turns it on
        const now = !(video.muted || video.volume === 0);
        setVolume(now ? 0 : (getSavedVolume() || 75) / 100, { muted: now, persistLevel: !now });
        if (!now) { video.play().catch(() => {}); document.getElementById('unmute-overlay')?.remove(); }
    };
    on(root, 'click', (e) => {
        const t = e.target && e.target.closest ? e.target : null;
        if (t && t.closest('.ov-player-play')) setViewerPausedIntent(!video.paused);
        // Go live is Live's: straight to the live picture (the bar would stop at the recording's end).
        else if (t && t.closest('.ovtl-btn.is-golive')) { e.stopPropagation(); _spTakeover(); jumpToLive(); }
        else if (t && t.closest('.ov-player-mute')) { e.stopPropagation(); mute(); }
    });
    on(root, 'input', (e) => {
        if (!e.target.classList || !e.target.classList.contains('ov-player-volume-slider')) return;
        e.stopPropagation();
        const v = Math.max(0, Math.min(1, Number(e.target.value) || 0));
        setVolume(v, { muted: v === 0 });
        if (v > 0) { video.play().catch(() => {}); document.getElementById('unmute-overlay')?.remove(); }
    });
    on(root, 'keydown', (e) => {
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        // The arrows on the shared bar's slider are Live's rewind keys (10 s, then 5; 5 on), not its own 10 s steps.
        if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.target.closest && e.target.closest('.ovtl-track')) { e.stopPropagation(); return _dvrKey(e); }
        if (e.key === 'k' || e.key === 'K' || (e.key === ' ' && e.target.tagName !== 'BUTTON')) setViewerPausedIntent(!video.paused);
        else if (e.key === 'm' || e.key === 'M') { e.preventDefault(); e.stopPropagation(); mute(); }
        else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.target.tagName !== 'INPUT') {
            e.preventDefault(); e.stopPropagation();   // the shared row's volume keys, kept as the person's
            const v = Math.round(Math.max(0, Math.min(1, (video.muted ? 0 : video.volume) + (e.key === 'ArrowUp' ? 0.05 : -0.05))) * 100) / 100;
            setVolume(v, { muted: v === 0 });
        }
    });
    // The picture: no click to pause, double tap to seek or double click to full screen of player.js's (Live has none).
    for (const type of ['pointerup', 'dblclick']) on(box, type, (e) => { if (e.target === video) e.stopPropagation(); });
    return () => offs.splice(0).forEach((off) => off());
}

/* ── The shared rewind bar: openvibe-shared ov-timeline.js draws it, Live's DVR engine (dvr-time.js) feeds it ──
 * The bar's clock is the wall clock (epoch ms): the verified stream start plus stream seconds. Until the server says
 * when the stream started, a start read off this browser's clock draws it (the moment link waits for the real one). */
function _spZero(sp) {
    if (Number(dvrState.streamStartTime) > 0) return Number(dvrState.streamStartTime);
    const key = `${dvrState.epoch}:${dvrState.streamId}`;
    if (!sp.zero || sp.zero.key !== key) sp.zero = { key, at: Date.now() - _dvrLiveEdge() * 1000 };
    return sp.zero.at;
}

/** Live's rewind as the shared bar's timeline: its parts, the recording, the live edge and the highlights. Kept while it
 * reads the same to the second, so the bar is drawn again only when something on it moved. Null: nothing to rewind (and
 * nothing kept: the same timeline after it is a new one, so the bar comes back). */
function _spTimeline(sp) {
    if (!dvrState.active || !(dvrState.seekable || dvrState.earlier.length)) { sp.key = ''; return (sp.tl = null); }
    const m = _dvrModel(), zero = _spZero(sp), ms = (s) => Math.round(zero + s * 1000), whole = (s) => Math.floor((zero + s * 1000) / 1000) * 1000;
    const ranges = m.parts.map((p) => ({ from: ms(p.at), to: ms(p.end), source: 'earlier' }));
    const end = m.streamSec(_dvrLandable(m));   // the recording's end, or live when it is that close
    if (dvrState.seekable && end > m.recordingStart) ranges.push({ from: ms(m.recordingStart), to: Math.max(ms(m.recordingStart) + 1, whole(end)) });
    const markers = (typeof _dvrMarkerRows === 'function' ? _dvrMarkerRows(m) : []).map((r) => ({ at: ms(r.streamSec), label: r.label, kind: r.kind }));
    const t = { start: ms(m.start), ranges, liveEdge: whole(m.start + m.total), markers };
    const key = JSON.stringify(t);
    if (key !== sp.key) { sp.key = key; sp.tl = t; }
    return sp.tl;
}

/** A press on the bar takes the player back from the highlights reel, as one on Live's bar does. */
function _spTakeover() {
    if (typeof dvrRecapState === 'object' && dvrRecapState.playing && typeof _dvrRecapHide === 'function') _dvrRecapHide(true);
}

/** Where the picture is on the bar's clock: the live edge, or the rewound part's own time on the stream. */
function _spPlayhead(sp, video) {
    const t = _spTimeline(sp);
    if (!t) return NaN;
    return dvrState.isLive ? t.liveEdge : _spZero(sp) + _dvrModel().at(dvrState.playingPart, video.currentTime) * 1000;
}

/** The shared timeline part's options: every seek is Live's (_dvrSeekStream: a part, the recording or live). */
function _spBar(sp, video) {
    return {
        labels: { share: 'Copy link to this moment' }, skipGaps: false, gapCard: false,
        ranges: () => _spTimeline(sp),
        playhead: () => _spPlayhead(sp, video),
        seek(at) {
            _spTakeover();
            _dvrSeekStream(() => (at - _spZero(sp)) / 1000).catch(() => {});
        },
        // Hover pictures: Live's own resolver for the recording part (_dvrFramesCell, as Live's bar), from where that part
        // starts: never a still from across a gap in it, the newest still at the live end, the 640 px still while paused.
        // Only a picture that has loaded is one (as on Live's bar): one still loading or failed is the time alone, with
        // no box (emptyPicture), and when it loads or fails the open preview is drawn again (_spPreviewRepaint). Over an
        // earlier part: the time alone.
        emptyPicture: 'time',
        thumbAt(at) {
            const ms = at - _spZero(sp) - (dvrState.activeAt != null ? dvrState.activeAt : _dvrModel().start) * 1000;
            if (!dvrState.frames || !(ms >= 0)) return null;
            _dvrPreloadFrames(ms);
            const cell = _dvrFramesCell(ms, video.paused);
            return cell && _dvrFrameImage(cell.url) === 'ok' ? cell : null;
        },
        // The moment link is Live's: the moment the picture shows, on the verified clock only (else none at all).
        shareUrl: (at) => (_spClockSure() && OVDvrTime.momentLink(location.href, at)) || '',
        onShare() {
            const words = document.querySelector('#video-overlay .ovtl-share .ovtl-btn-t');
            _dvrShareMoment(null).then((link) => {
                // No link at all (the clock went away) says so in a toast; a copy that failed says so here, as Live's does.
                if (!words || (!link && dvrState.momentUnavailable)) return;
                words.textContent = link ? 'Link copied' : 'Could not copy link';
                setTimeout(() => { words.textContent = 'Share'; }, 1600);
            });
        },
    };
}

/** A hover picture loaded or failed (_dvrFrameImage), or the frames answer changed: the shared bar's open preview is drawn
 * again where it is, with the picture it now has (none when it failed), without the pointer moving. */
function _spPreviewRepaint() {
    const part = _spShared && _spShared.player && _spShared.player.part('timeline'), tl = part && part.timeline;
    if (tl && typeof tl.repaintPreview === 'function') tl.repaintPreview();
}

/** Once a second: the bar's timeline and place while someone sees it, and which bar is up (the shared one, once drawn). */
function _spBarTick(sp, box) {
    const part = sp.player && sp.player.part('timeline');
    if (!part) return;
    // Drawn again only when the timeline is a new one (setTimeline redraws the whole bar): a wake on a press, a focus or
    // a key, and a tick with nothing new, leave the bar under the finger as it is.
    const t = _spTimeline(sp), seen = ovPlayerBarSeen();
    if (t && t !== sp.drawn && (seen || !part.timeline)) { part.setTimeline(t); sp.drawn = t; }
    const up = !!(t && box.querySelector('#video-overlay .ovp-timeline'));
    if (box.classList.contains('ov-shared-bar') !== up) box.classList.toggle('ov-shared-bar', up);
    if (!up || !seen) return;
    part.setPosition(_spPlayhead(sp, document.getElementById('video-element')));
    const share = box.querySelector('#video-overlay .ovtl-share'), sure = _spClockSure();
    if (share && share.disabled === sure) {
        share.disabled = !sure;
        share.title = sure ? 'Copy link to this moment' : 'Moment link unavailable: the stream clock is not verified yet.';
    }
}

/** The server has said when the stream started and where live is: a moment on the bar is a moment a link may name. */
function _spClockSure() {
    return Number(dvrState.streamStartTime) > 0 && dvrState.serverNow != null;
}
