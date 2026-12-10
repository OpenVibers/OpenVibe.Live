/* Live playback across the page's life (12-10, the owner on a phone: "often never recovers … especially if you switch
 * apps", and "enable background play for all the different streaming methods … more modular and cohesive").
 *
 * One place for what every live method needs when the page goes behind another app and comes back, whatever plays the
 * stream (WebRTC, HLS, HTTP-FLV, JSMpeg). stream-player.js gives it one adapter per session:
 *
 *   OVPlaybackLife.attach({
 *     kind: 'webrtc' | 'hls' | 'hls-native' | 'flv' | 'jsmpeg',
 *     media,                 // the <video> it plays in (null for JSMpeg's canvas)
 *     audible() → bool,      // playing with sound right now
 *     onHide(),              // the page went behind another app (or the screen locked)
 *     onShow(awayMs),        // back in front after awayMs; the adapter checks itself and repairs what died
 *     onNetwork(),           // the network came back
 *     play(), pause(),       // the phone's media controls
 *   })
 *
 * What it does itself:
 *  - Sound keeps playing behind other apps: the browser lets audible media play on (it pauses muted media, which is
 *    the viewer's sound choice, not ours); nothing here pauses anything.
 *  - The phone's media controls (lock screen, notification, a headset's button): the stream's title, the channel, its
 *    picture; play, pause and stop; picture-in-picture where the browser offers it (feature-detected).
 *  - Back in front (visibilitychange, pageshow from the back-forward cache, the Page Lifecycle's resume after a
 *    freeze): the adapter's onShow with how long the page was away, once per return.
 *  - guardSocket(ws): a WebSocket still connecting after 10 s is closed, so its own close handler retries (a phone
 *    that changed networks in the background left sockets connecting for minutes, and nothing retried them).
 */
(function () {
    'use strict';
    if (window.OVPlaybackLife) return;

    const now = () => (window.performance && window.performance.now ? window.performance.now() : Date.now());
    let current = null;          // the attached adapter
    let hiddenAt = document.visibilityState === 'hidden' ? now() : 0;
    let meta = null;             // { title, artist, artwork }
    const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : null;

    const safe = (fn, ...args) => { try { return fn && fn(...args); } catch (e) { console.warn('[PlaybackLife]', e && e.message); return undefined; } };

    function goneBehind() {
        if (hiddenAt) return;
        hiddenAt = now();
        if (current) safe(current.onHide);
        syncState();
    }
    function cameBack(why) {
        if (document.visibilityState === 'hidden') return;
        // One onShow per return: a page frozen while hidden gets both visibilitychange and resume. freeze and a
        // back-forward restore record when the page went away, so every real return has hiddenAt.
        if (!hiddenAt) return;
        const away = Math.round(now() - hiddenAt);
        hiddenAt = 0;
        if (current) safe(current.onShow, away, why);
        syncState();
    }

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') goneBehind(); else cameBack('visible');
    });
    // A frozen page (the Page Lifecycle API: a phone freezes a background tab) is resumed without a visibilitychange
    // when it was frozen while visible-but-occluded; a page restored from the back-forward cache gets pageshow only.
    document.addEventListener('freeze', () => { if (!hiddenAt) hiddenAt = now(); });
    document.addEventListener('resume', () => cameBack('resume'));
    window.addEventListener('pageshow', (e) => { if (e.persisted) { if (!hiddenAt) hiddenAt = now() - 60000; cameBack('pageshow'); } });
    window.addEventListener('online', () => { if (current) safe(current.onNetwork); });

    /* ── the phone's media controls ─────────────────────────────────────────────── */
    function setHandler(action, fn) {
        if (!ms || typeof ms.setActionHandler !== 'function') return false;
        try { ms.setActionHandler(action, fn); return true; } catch (e) { return false; }   // an action this browser lacks
    }
    function syncMeta() {
        if (!ms || typeof window.MediaMetadata !== 'function') return;
        if (!current || !meta) { try { ms.metadata = null; } catch (e) { /* */ } return; }
        try {
            ms.metadata = new window.MediaMetadata({
                title: meta.title || 'Live',
                artist: meta.artist || '',
                album: 'OpenVibe.Live',
                artwork: (meta.artwork || []).filter((a) => a && a.src),
            });
        } catch (e) { /* a browser that refuses an artwork shape */ }
    }
    function syncState() {
        if (!ms || !current) return;
        const m = current.media;
        let state = 'playing';
        if (m && typeof m.paused === 'boolean') state = m.paused ? 'paused' : 'playing';
        else if (typeof current.paused === 'function') state = current.paused() ? 'paused' : 'playing';
        try { ms.playbackState = state; } catch (e) { /* */ }
    }
    function bindControls(a) {
        setHandler('play', () => { safe(a.play); syncState(); });
        setHandler('pause', () => { safe(a.pause); syncState(); });
        setHandler('stop', () => { safe(a.pause); syncState(); });
        // A live stream has no seeking from the lock screen.
        ['seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack'].forEach((x) => setHandler(x, null));
        // Picture-in-picture when the viewer leaves (Chrome 134+ desktop calls this for audible media; feature-detected,
        // so a browser that does not know the action simply skips it). Only a <video> can float.
        const v = a.media;
        const canFloat = v && typeof v.requestPictureInPicture === 'function' && document.pictureInPictureEnabled && !v.disablePictureInPicture;
        setHandler('enterpictureinpicture', canFloat ? () => {
            if (document.pictureInPictureElement === v) return;
            v.requestPictureInPicture().catch(() => { /* refused without a gesture, or no frame yet */ });
        } : null);
    }
    function unbindControls() {
        ['play', 'pause', 'stop', 'enterpictureinpicture'].forEach((x) => setHandler(x, null));
        if (ms) { try { ms.playbackState = 'none'; ms.metadata = null; } catch (e) { /* */ } }
    }
    const onMediaState = () => syncState();

    /* ── sockets that never finish connecting ───────────────────────────────────── */
    function guardSocket(ws, connectMs = 10000) {
        if (!ws || typeof ws.readyState !== 'number') return ws;
        const t = setTimeout(() => {
            if (ws.readyState === 0) {   // still CONNECTING: close it so its own onclose retries
                console.warn('[PlaybackLife] A socket was still connecting after ' + connectMs + ' ms; closing it so it retries');
                try { ws.close(); } catch (e) { /* */ }
            }
        }, connectMs);
        const done = () => clearTimeout(t);
        try { ws.addEventListener('open', done, { once: true }); ws.addEventListener('close', done, { once: true }); } catch (e) { /* */ }
        return ws;
    }

    /* ── MSE players: back to the live edge after a pause ──────────────────────── */
    /** How far behind the newest buffered media the picture is (s); 0 when unknown. */
    function behindLive(video) {
        try {
            const b = video && video.buffered;
            if (!b || !b.length) return 0;
            return Math.max(0, b.end(b.length - 1) - video.currentTime);
        } catch (e) { return 0; }
    }
    /** Jump to just behind the newest buffered media when more than maxBehind seconds back. */
    function catchUp(video, maxBehind = 4, margin = 0.6) {
        const lag = behindLive(video);
        if (lag <= maxBehind) return false;
        try {
            const b = video.buffered;
            video.currentTime = Math.max(0, b.end(b.length - 1) - margin);
            return true;
        } catch (e) { return false; }
    }

    window.OVPlaybackLife = {
        /** The session now playing; replaces any earlier one. Returns a detach function. */
        attach(adapter) {
            if (current && current !== adapter) this.detach(current);
            current = adapter;
            if (adapter.media) { adapter.media.addEventListener('play', onMediaState); adapter.media.addEventListener('pause', onMediaState); }
            bindControls(adapter);
            syncMeta();
            syncState();
            return () => this.detach(adapter);
        },
        detach(adapter) {
            if (!adapter || current !== adapter) return;
            if (adapter.media) { adapter.media.removeEventListener('play', onMediaState); adapter.media.removeEventListener('pause', onMediaState); }
            current = null;
            unbindControls();
        },
        /** What the phone shows: { title, artist, artwork: [{ src, sizes, type }] }. */
        setMeta(m) { meta = m || null; syncMeta(); },
        get current() { return current; },
        get hidden() { return !!hiddenAt; },
        /** How long the page has been hidden (ms), 0 when in front. */
        hiddenFor() { return hiddenAt ? Math.round(now() - hiddenAt) : 0; },
        guardSocket,
        behindLive,
        catchUp,
    };
})();
