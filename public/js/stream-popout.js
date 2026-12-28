'use strict';
/*
 * A stream's popout (12-02, the owner: "a popout version of the stream … not include any of the chat or page javascript
 * … i can use this as a browser source or others can too where it only shows the cam … just sound and video. full
 * screen. make it so you can still adjust volume"). /@user/popout plays the channel's live stream and
 * /@user/<slot>/popout that slot's (its slug or number), filling the window, with the site's own player
 * (stream-player.js) and nothing else. A volume control shows while the mouse moves or a key is pressed and hides
 * after a moment, so a browser source (OBS) shows only the picture. Keys: up and down for the volume, M to mute, F or a
 * double click for full screen. ?muted=1 starts it muted; for a browser source, ?fit=cover fills the frame (crops instead
 * of black bars) and ?bg=transparent leaves the bars clear (12-02).
 * ?overlay=1 (the picture alone, nothing else on a clear ground) and ?controls=0 (no volume control) are classes the
 * server puts on <html> (server/streaming/channel-embed.js presentation(), plan 176).
 */
(() => {
    const box = document.getElementById('video-container');
    let cfg;
    try { cfg = JSON.parse(box.getAttribute('data-ov-popout')); } catch { /* no config */ }
    if (!cfg || typeof cfg.username !== 'string') return;
    const user = String(cfg.username || '');
    const slotId = cfg.slotId != null ? String(cfg.slotId) : null;
    // The read names the slot as the page's address did (its name when it has one): a named unlisted slot opens by its
    // name only. A page from the release before has no slotRef: its number, as before.
    const slotRef = cfg.slotRef != null ? String(cfg.slotRef) : slotId;
    const video = document.getElementById('video-element');
    const ui = document.getElementById('pv');
    const slider = document.getElementById('pv-vol');
    const muteBtn = document.getElementById('pv-mute');
    const offline = document.getElementById('offline');
    const startMuted = /[?&]muted=1\b/.test(location.search);
    if (/[?&](fit=cover|fill=1)\b/.test(location.search)) document.documentElement.classList.add('pv-fill');
    if (/[?&](bg=transparent|transparent=1)\b/.test(location.search)) document.documentElement.classList.add('pv-clear');
    const approved18 = new Set();
    let current = null;

    // Volume: the player's own setter (it reaches every kind of stream, the canvas ones too) and its saved level.
    const level = () => (typeof getSavedVolume === 'function' ? getSavedVolume() : 75);
    const isMuted = () => (video ? video.muted || video.volume === 0 : true);
    function paintVolume() {
        const muted = isMuted();
        slider.value = String(muted ? 0 : Math.round((video && video.volume ? video.volume : level() / 100) * 100));
        muteBtn.dataset.muted = muted ? 'true' : 'false';
        muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
        muteBtn.title = muted ? 'Unmute (M)' : 'Mute (M)';
    }
    function setLevel(pct) {
        const v = Math.max(0, Math.min(100, Math.round(pct)));
        if (typeof setVolume === 'function') setVolume(v / 100, { muted: v === 0 });
        else if (video) { video.volume = v / 100; video.muted = v === 0; }
        if (v > 0 && video && video.paused) video.play().catch(() => {});
        paintVolume();
    }
    slider.addEventListener('input', () => setLevel(Number(slider.value)));
    muteBtn.addEventListener('click', () => setLevel(isMuted() ? (level() || 75) : 0));
    if (video) video.addEventListener('volumechange', paintVolume);

    // The control shows on movement and hides itself; the cursor goes with it.
    let idle = 0;
    function wake() {
        document.body.classList.add('pv-awake');
        clearTimeout(idle);
        idle = setTimeout(() => { if (!ui.matches(':hover, :focus-within')) document.body.classList.remove('pv-awake'); }, 2500);
    }
    for (const t of ['pointermove', 'pointerdown', 'touchstart']) addEventListener(t, wake, { passive: true });
    addEventListener('keydown', (e) => {
        wake();
        if (e.target === slider) return;
        if (e.key === 'ArrowUp') { e.preventDefault(); setLevel(Number(slider.value) + 5); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); setLevel(Number(slider.value) - 5); }
        else if (e.key === 'm' || e.key === 'M') setLevel(isMuted() ? (level() || 75) : 0);
        else if (e.key === 'f' || e.key === 'F') fullscreen();
    });
    function fullscreen() {
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        else document.documentElement.requestFullscreen?.().catch(() => {});
    }
    box.addEventListener('dblclick', fullscreen);

    function start(stream) {
        current = String(stream.id);
        window.OVChannelEmbedForceMuted = startMuted;
        offline.hidden = true;
        initPlayer(stream);
        setTimeout(paintVolume, 500);
    }
    function stop(text) {
        if (current !== null && typeof destroyPlayer === 'function') destroyPlayer();
        current = null;
        offline.textContent = text;
        offline.hidden = false;
    }
    const gate = document.getElementById('gate');
    async function load() {
        try {
            const r = await fetch(`/api/streams/channel/${encodeURIComponent(user)}?pollOnly=1${slotRef ? `&slot=${encodeURIComponent(slotRef)}` : ''}`);
            if (!r.ok) throw new Error('offline');
            const data = await r.json();
            const streams = (data.streams || (data.stream ? [data.stream] : [])).filter((s) => s && s.is_live);
            const stream = slotId ? streams.find((s) => String(s.managed_stream_id) === slotId) : streams[0];
            if (!stream) { gate.hidden = true; stop(`${cfg.label || user} is offline`); return; }
            const adult = stream.is_nsfw || (data.channel && (data.channel.force_nsfw || data.channel.is_nsfw));
            if (adult && !approved18.has(String(stream.id))) {
                if (current !== null) stop('');
                offline.hidden = true;
                gate.hidden = false;
                document.getElementById('continue').onclick = () => { approved18.add(String(stream.id)); gate.hidden = true; start(stream); };
                return;
            }
            gate.hidden = true;
            if (current !== String(stream.id)) start(stream);
        } catch {
            stop(`${cfg.label || user} is offline`);
        }
    }
    paintVolume();
    load();
    setInterval(load, 15000);
})();
