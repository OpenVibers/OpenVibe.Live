'use strict';
(() => {
    const user = decodeURIComponent(location.pathname.split('/').pop()).replace(/^@/, '');
    const embedParam = (k) => { const m = new RegExp('[?&]' + k + '=([^&]*)').exec(location.search || ''); try { return m ? decodeURIComponent(m[1]) : ''; } catch { return m ? m[1] : ''; } };
    const wantStream = Number(embedParam('stream')) || 0;
    const wantSource = embedParam('source');
    const wantSlot = embedParam('slot');
    const video = document.getElementById('video-element');
    const box = document.getElementById('video-container');
    let origins;
    try { origins = JSON.parse(box.getAttribute('data-ov-embed-origins')); } catch { /* malformed data cannot grant an origin */ }
    const safeOrigins = new Set(Array.isArray(origins) ? origins : []);
    const allowedOrigin = (origin) => safeOrigins.has(origin) || /^https:\/\/(?:[a-z0-9-]+\.)+openvibe\.website$/.test(origin);
    let state = { live: false, muted: true, playing: false, title: '', username: user, viewers: 0, aiViewers: 0 };
    let currentStreamId = null;
    let playerRejected = false;
    let soundChange = 0;
    window.OVChannelEmbedMuted = parent !== window || embedParam('sound') !== '1';
    let pausedByParent = false;
    const approved18 = new Set();
    const continueButton = document.getElementById('continue');
    const send = () => { if (parent !== window) parent.postMessage({ type: 'ov-embed', event: 'state', ...state }, '*'); };
    const paint = () => { document.getElementById('live').hidden = !state.live; send(); };
    const setMuted = (muted) => {
        const wanted = !!muted;
        window.OVChannelEmbedMuted = wanted;
        const change = ++soundChange;
        const streamId = currentStreamId;
        if (typeof setVolume === 'function') setVolume((getSavedVolume() || 75) / 100, { muted: wanted });
        video.muted = wanted;
        if (!wanted && !pausedByParent && (video.srcObject || video.currentSrc)) video.play().catch(() => {
            if (change !== soundChange || streamId !== currentStreamId || pausedByParent) return;
            setMuted(true);
            video.play().catch(() => {});
        });
        state.muted = wanted;
        send();
    };
    const setPlaying = (playing) => {
        const wanted = !!playing;
        pausedByParent = !wanted;
        if (playerRejected) return;
        if (state.playing !== wanted) document.getElementById('btn-play-pause')?.click();
        state.playing = wanted;
        send();
    };
    addEventListener('message', (event) => {
        if (!allowedOrigin(event.origin) || event.source !== parent || event.data?.type !== 'ov-embed') return;
        if (event.data.cmd === 'mute') setMuted(true);
        if (event.data.cmd === 'unmute') setMuted(false);
        if (event.data.cmd === 'play') setPlaying(true);
        if (event.data.cmd === 'pause') setPlaying(false);
    });
    video.addEventListener('volumechange', () => { state.muted = video.muted; send(); });
    video.addEventListener('playing', () => { if (playerRejected) return; state.playing = true; send(); });
    video.addEventListener('pause', () => { state.playing = false; send(); });
    video.addEventListener('canplay', () => {
        const streamId = currentStreamId;
        const change = soundChange;
        setTimeout(() => {
            if (streamId === null || currentStreamId !== streamId || change !== soundChange || pausedByParent || !video.paused || video.muted || video.readyState < 2) return;
            setMuted(true);
            video.play().catch(() => {});
        }, 1500);
    });
    box.addEventListener('click', (event) => {
        if (!state.live || event.target.closest('#gate')) return;
        if (typeof unlockSound === 'function' && unlockSound()) return;
        setMuted(!state.muted);
    });
    const start = (stream) => {
        currentStreamId = stream.id;
        video.muted = state.muted = window.OVChannelEmbedMuted;
        document.getElementById('offline').style.display = 'none';
        playerRejected = initPlayer(stream) === false;
        state.playing = !playerRejected;
    };
    let asked = 0, shown = 0;
    const load = async () => {
        const n = ++asked;
        try {
            // The slot's name first: a named unlisted slot opens by its name, never by its number (the picture-in-picture
            // pop-out sends both; a listed slot's stream is there either way).
            const r = await fetch(`/api/streams/channel/${encodeURIComponent(user)}?pollOnly=1${wantSlot || wantSource ? `&slot=${encodeURIComponent(wantSlot || wantSource)}` : ''}`);
            if (!r.ok) throw new Error('offline');
            const data = await r.json();
            if (n < shown) return;
            shown = n;
            const all = (data.liveStreams || data.streams || []).filter((s) => s.is_live);
            const exact = wantStream && all.find((s) => Number(s.id) === wantStream);
            // The channel API returns newest first. A stable slot never falls back to another camera.
            const stream = wantSource ? all.find((s) => String(s.managed_stream_id) === wantSource)
                : wantSlot ? exact || all.find((s) => s.managed_stream_slug === wantSlot || s.slug === wantSlot)
                : wantStream ? exact : all[0] || data.liveStream;
            continueButton.onclick = null;
            const channel = data.channel || data;
            state.username = channel.username || user; state.title = stream?.title || '';
            state.viewers = Number(stream?.total_viewer_count ?? stream?.viewer_count ?? 0);
            state.aiViewers = Math.max(0, Number(stream?.ai_viewer_count) || 0);
            state.live = !!stream;
            if (!stream) {
                if (currentStreamId !== null) { destroyPlayer(); currentStreamId = null; state.playing = false; }
                document.getElementById('gate').style.display = 'none';
                const box = document.getElementById('offline');
                box.style.display = 'block'; box.innerHTML = `<img alt="" src="${String(channel.avatar_url || '').replace(/["<>]/g,'')}"><strong>${String(channel.display_name || user).replace(/[<>]/g,'')} is offline</strong>`;
            } else if ((stream.is_nsfw || data.channel?.force_nsfw || data.channel?.is_nsfw) && !approved18.has(String(stream.id))) {
                document.getElementById('gate').style.display = 'grid';
                if (currentStreamId !== null) { destroyPlayer(); currentStreamId = null; state.playing = false; }
                continueButton.onclick = () => { approved18.add(String(stream.id)); document.getElementById('gate').style.display = 'none'; start(stream); };
            } else {
                document.getElementById('gate').style.display = 'none';
                if (String(currentStreamId) !== String(stream.id)) start(stream);
            }
            paint();
        } catch {
            if (n < shown) return;
            shown = n;
            continueButton.onclick = null;
            document.getElementById('gate').style.display = 'none';
            if (currentStreamId !== null) { destroyPlayer(); currentStreamId = null; state.playing = false; }
            document.getElementById('offline').textContent = `${user} is offline`; document.getElementById('offline').style.display = 'block'; state.live = false; paint();
        }
    };
    paint(); load(); setInterval(load, 15000);
})();
