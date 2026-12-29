/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — the shared player's buttons over Live's picture
   ═══════════════════════════════════════════════════════════════
 * LIVE_SHARED_PLAYER (off by default; plan-one-player step 4, docs/player-controls.md). stream-player.js fetches this
 * file only when the switch is on for this viewer (_spSharedRow), so a viewer with it off, and every embed and pop-out,
 * never downloads it (test/channel-embed.test.js keeps the embed's scripts under 38 KiB). It runs beside
 * stream-player.js, a plain script like it, and uses its sound rules, its pause intent and loadExternalScriptOnce.
 *
 * openvibe-shared player.js is laid in place in the overlay (OVPlayer.create, preset live, inPlace): its play, sound and
 * full screen, with Live's own buttons in its slot. The picture, its methods, the rewind bar, the keys, the mini player
 * and picture in picture stay Live's, and so do the sound rules: a press on the shared play, mute or volume goes through
 * them, and a press on the picture does what it does today. Live's row stays until the shared one is up (the first
 * press is never later).
 */
const _SP_SLOT = ['dvr-time-display', 'dvr-live-btn', 'viewer-count-badge', 'uptime-badge', 'btn-stats', 'ch-bot-mode-inline', 'btn-fs-chat', 'btn-clip'];
let _spShared = null;
/** The shared row up (stream-player.js _spSharedRow calls it only with the switch on and no JSMpeg canvas). */
function _spSharedRowOn() {
    const video = document.getElementById('video-element'), box = document.getElementById('video-container'), overlay = document.getElementById('video-overlay');
    if (!video || !box || !overlay) return _spSharedRowOff();
    if (_spShared) return;
    const sp = _spShared = { gone: false, off: null, player: null };
    const core = (window.ov && ov.url) ? ov.url('/shared/ov-player-core.js') : '/shared/ov-player-core.js';
    loadExternalScriptOnce(core).then(() => {
        if (sp.gone || !window.OVPlayer) return;
        // A shared release before the in-place bar (4.571.0, which also brought ov-player-canvas.js) would wrap the picture.
        if (!OVPlayer.files('live', { canvas: {} }).includes('ov-player-canvas.js')) return _spSharedRowOff();
        // player.js puts its own kept sound on a video with no muted attribute: here Live's sound rules decide it.
        const own = video.hasAttribute('muted');
        video.setAttribute('muted', '');
        const level = getSavedVolume();
        if (level > 0) video.volume = level / 100;
        sp.player = OVPlayer.create(video, { preset: 'live', controls: { prefs: false, timeline: false, player: {
            inPlace: true, live: true, mount: overlay, fullscreen: box, label: 'Live player',
            buttons: _SP_SLOT.map((id) => document.getElementById(id)).filter(Boolean) } } });
        return sp.player.ready.finally(() => { if (!own) video.removeAttribute('muted'); }).then(() => {
            const api = sp.player.part('player');
            if (sp.gone || !api) return sp.gone || _spSharedRowOff();
            api.slot.classList.add('video-controls');   // Live's own buttons keep their look and their phone rules
            sp.off = _spSharedPresses(api.root, video, box);
            box.classList.add('ov-shared-row');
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
    if (row) for (const id of _SP_SLOT) { const el = document.getElementById(id); if (el && !row.contains(el)) row.insertBefore(el, at(id === 'dvr-time-display' ? '.vc-spacer' : '#btn-fullscreen')); }
    document.getElementById('video-container')?.classList.remove('ov-shared-row');
    if (sp.player) sp.player.destroy();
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
