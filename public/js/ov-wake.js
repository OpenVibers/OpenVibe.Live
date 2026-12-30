/* The page's wake, for every live player (12-30). Split out of ov-playback-life.js so the player other sites embed
 * (/embed/@name) and the popout hear it too: they load stream-player.js without the life module and its phone controls
 * (1.3 KB more in a 39 KB budget), so an embedded WebRTC picture stood still about 15 s after a sleep, as the site's did
 * before #2154. The site's page loads this file and ov-playback-life.js, which builds the phone's media controls on it.
 *
 *   OVWake.attach(adapter)   one follower at a time (a later one replaces it); returns a detach function
 *     onHide()               the page went behind another app (or the screen locked)
 *     onShow(awayMs, why)    back in front: visibilitychange, the Page Lifecycle's resume after a freeze, pageshow from
 *                            the back-forward cache; once per return
 *     onWake(awayMs, 'gap')  optional: a sleep that sent no event (a laptop that slept with the page in front), seen as a
 *                            gap between two of its 2 s ticks of more than 8 s
 *     onNetwork()            the network came back
 *   OVWake.detach(adapter), OVWake.hidden (the page is not in front)
 *   OVWake.guardSocket(ws)   a WebSocket still connecting after 10 s is closed, so its own close handler retries (a phone
 *                            that changed networks in the background left sockets connecting for minutes)
 *   OVWake.wakeAction(facts) the one rule for what a live player does at a wake
 *   OVWake.arrived(stats, soundOnly) how much has arrived on a receive transport, from its getStats()
 */
(function () {
    'use strict';
    if (window.OVWake) return;

    const now = () => (window.performance && window.performance.now ? window.performance.now() : Date.now());
    let current = null;
    let hiddenAt = document.visibilityState === 'hidden' ? now() : 0;
    const safe = (fn, ...args) => { try { return fn && fn(...args); } catch (e) { console.warn('[PlaybackLife]', e && e.message); return undefined; } };

    function cameBack(why) {
        if (document.visibilityState === 'hidden') return;
        // One onShow per return: a page frozen while hidden gets both visibilitychange and resume. freeze and a
        // back-forward restore record when the page went away, so every real return has hiddenAt.
        if (!hiddenAt) return;
        const away = Math.round(now() - hiddenAt);
        hiddenAt = 0;
        tickAt = wall();   // this return is told here: the next tick does not count the time away again
        if (current) safe(current.onShow, away, why);
    }
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'hidden') return cameBack('visible');
        if (hiddenAt) return;
        hiddenAt = now();
        if (current) safe(current.onHide);
    });
    // A frozen page (a phone freezes a background tab) is resumed without a visibilitychange when it was frozen while
    // visible-but-occluded; a page restored from the back-forward cache gets pageshow only.
    document.addEventListener('freeze', () => { if (!hiddenAt) hiddenAt = now(); });
    document.addEventListener('resume', () => cameBack('resume'));
    window.addEventListener('pageshow', (e) => { if (e.persisted) { if (!hiddenAt) hiddenAt = now() - 60000; cameBack('pageshow'); } });
    window.addEventListener('online', () => { if (current) safe(current.onNetwork); });

    // A sleep without any event: the wall clock, not performance.now() (the monotonic clock stands still while the
    // computer sleeps). Only while someone follows and the page is in front (a hidden page's timers are slowed on purpose).
    const wall = () => Date.now();
    const TICK_MS = 2000, GAP_MS = 6000;
    let tickTimer = null, tickAt = 0;
    function tick() {
        const t = wall(), gap = t - tickAt - TICK_MS;
        tickAt = t;
        tickTimer = setTimeout(tick, TICK_MS);
        if (gap > GAP_MS && !hiddenAt && document.visibilityState !== 'hidden' && current && current.onWake) safe(current.onWake, gap + TICK_MS, 'gap');
    }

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

    /**
     * What a live player does when the page wakes. Pure, so a test can walk it. The facts:
     *   live      a live session should be playing           ended     the stream ended
     *   paused    the viewer paused it                       past      the viewer watches the past (DVR)
     *   hidden    the page is not in front: background listening is left alone, and the return looks again
     *   transport the receive transport's connectionState ('none' without one)
     *   lost      the signaling socket that set the transport up closed meanwhile (the server drops its transport then)
     *   held      the server may still hold it (a media plane gave it a key) and it is up: the new socket asks it back
     *   arriving  media arrived in about the last second (arrived(), twice): true, false, or undefined (not looked)
     * → 'none' (left alone: no look, no watch) | 'look' (watch about 1 s for arriving, then ask again) | 'reconnect' |
     *   'take-back' (lost but held: only the new socket's ask for it back, whose "no" watches again; never both asks)
     */
    function wakeAction(f) {
        const x = f || {};
        if (!x.live || x.ended || x.paused || x.past || x.hidden) return 'none';
        if (x.lost && x.held && x.transport === 'connected') return 'take-back';
        if (x.transport !== 'connected' || x.lost) return 'reconnect';
        if (x.arriving === undefined || x.arriving === null) return 'look';
        return x.arriving ? 'none' : 'reconnect';
    }

    /**
     * How much has arrived, from a receive transport's getStats(): the video's decoded frames when the stream has a
     * picture (a frozen picture with its sound going on is not arriving), the sound's packets when it has only sound,
     * or when soundOnly (the streamer's camera paused while the sound goes on). Two readings a moment apart: more is
     * arriving. null when the report cannot be read.
     */
    function arrived(stats, soundOnly) {
        let frames = 0, packets = 0, video = false;
        try {
            stats.forEach((r) => {
                if (!r || r.type !== 'inbound-rtp') return;
                if ((r.kind || r.mediaType) === 'video') { video = true; frames += Number(r.framesDecoded) || 0; }
                else packets += Number(r.packetsReceived) || 0;
            });
        } catch (e) { return null; }
        return video && !soundOnly ? frames : packets;
    }

    window.OVWake = {
        attach(adapter) {
            if (current && current !== adapter) this.detach(current);
            current = adapter;
            if (!tickTimer) { tickAt = wall(); tickTimer = setTimeout(tick, TICK_MS); }
            return () => this.detach(adapter);
        },
        detach(adapter) {
            if (!adapter || current !== adapter) return;
            current = null;
            if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
        },
        get hidden() { return !!hiddenAt; },
        guardSocket,
        wakeAction,
        arrived,
    };
})();
