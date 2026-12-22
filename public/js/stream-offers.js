/* Channel-page negotiated-playback consumer (plan card 46 VP-03): OVStreamPlayer validates, orders and falls back over
 * streaming.offer@1. The webrtc tech sets the session up: it opens only the offered signaling URL (scoped to this stream),
 * asks to watch, and waits for the server to say it has a live source for this viewer. A queue, a missing source, an
 * error, a closed socket or the startup deadline moves on to the next offer. Then it hands the socket, with everything the
 * server said, to the channel's WebRTC session (stream-player.js initWebRTC), which consumes the media on the existing
 * video element and owns every recovery from there: a moved source, the stream's end, the source's status and the viewer
 * count, the media transport, the network and the page coming back. A live MediaStream is never claimed seekable and
 * the offer is never widened. */
(function () {
    'use strict';
    const P = window.OVStreamPlayer;
    if (!P) return;
    let activeStream = null, currentCtl = null, stopping = false;
    const now = () => (window.performance && typeof window.performance.now === 'function' ? window.performance.now() : Date.now());
    function offersFor(stream) {
        const p = stream && stream.playback;
        if (!stream || stream.protocol !== 'webrtc' || !p || typeof p !== 'object') return null;
        if (p.live !== true || p.audience !== 'public' || String(p.stream_id) !== String(stream.id)) return null;
        return Array.isArray(p.offers) && p.offers.length ? p.offers : null;
    }
    function socketUrl(offerUrl, streamId) {
        try {
            const u = new URL(offerUrl);
            if (u.protocol !== 'wss:' || !u.hostname || u.username || u.password || u.search || u.hash) return null;
            u.searchParams.set('streamId', String(streamId));
            u.searchParams.set('role', 'viewer');
            return u.href;
        } catch { return null; }
    }
    /** The stream id of a scoped viewer address (wss, no credentials or fragment, exactly streamId and role=viewer). */
    function scopedStreamId(url) {
        try {
            const u = new URL(url);
            if (u.protocol !== 'wss:' || !u.hostname || u.username || u.password || u.hash) return null;
            const keys = [...u.searchParams.keys()];
            if (keys.length !== 2 || u.searchParams.get('role') !== 'viewer') return null;
            const id = u.searchParams.get('streamId');
            return /^[1-9]\d*$/.test(String(id)) ? id : null;
        } catch { return null; }
    }
    const isPublicDirect = (o) => !!o && o.tech === 'webrtc' && typeof o.url === 'string'
        && /^wss:\/\/[^/?#]+(?:\/[^?#]*)?$/i.test(o.url) && o.audience === 'public'
        && o.authorization === 'anonymous' && o.delivery === 'direct' && o.container === 'rtp';
    const isScoped = (o) => !!o && o.tech === 'webrtc' && o.audience === 'public' && o.authorization === 'anonymous'
        && o.delivery === 'direct' && o.container === 'rtp' && scopedStreamId(o.url) !== null;
    /**
     * Each stream's webrtc offer as its own viewer address. OVStreamPlayer remembers a failed tech and URL for the page's
     * life, and every stream on this site is offered the same signaling URL: unscoped, one stream's failure would send
     * every later stream on the page to the old path. A webrtc offer that is not a public direct one is dropped here.
     */
    function scopeOffers(offers, streamId) {
        const out = [];
        for (const o of offers) {
            if (!o || o.tech !== 'webrtc') { out.push(o); continue; }
            const url = isPublicDirect(o) ? socketUrl(o.url, streamId) : null;
            if (url) out.push({ ...o, url });
        }
        return out;
    }
    function playOffer(box, offer, { signal } = {}) {
        const stream = activeStream, url = offer && offer.url;
        if (!stream || !isScoped(offer) || scopedStreamId(url) !== String(stream.id)) {
            return Promise.reject(new Error('The offered playback address is not this stream\'s signaling URL.'));
        }
        if (typeof window.WebSocket !== 'function' || typeof window.initWebRTC !== 'function') {
            return Promise.reject(new Error('The viewer is not available.'));
        }
        if (signal && signal.aborted) return Promise.reject(new Error('offer cancelled'));
        // The page's head may have opened this stream's viewer socket already (server/seo/pages.js VIEWER_EARLY): the
        // same address is taken over instead of a second connection, and one for any other address is closed now.
        const early = typeof window._takeEarlySocket === 'function' ? window._takeEarlySocket(url + '&token=') : null;
        const ws = early ? early.ws : new window.WebSocket(url);
        if (early) {
            ws.onmessage = null;   // the head's handlers stop here: this tech listens from now on
            ws.onopen = null;
        }
        const buf = early && Array.isArray(early.buf) ? early.buf.splice(0) : [];
        let watchAt = early ? early.watchAt || 0 : 0, openAt = early ? early.openAt || 0 : 0;
        return new Promise((resolve, reject) => {
            let settled = false, timer = null;
            const detach = () => {
                clearTimeout(timer);
                ws.removeEventListener('open', onOpen);
                ws.removeEventListener('message', onMessage);
                ws.removeEventListener('close', onClose);
                ws.removeEventListener('error', onError);
                if (signal) signal.removeEventListener('abort', onAbort);
            };
            const fail = (message) => {
                if (settled) return;
                settled = true;
                detach();
                try { ws.close(); } catch { /* closed */ }
                reject(new Error(message));
            };
            const handOff = () => {
                if (settled) return;
                if (signal && signal.aborted) { fail('offer cancelled'); return; }
                settled = true;
                detach();
                const session = { url, ws, buf, openAt, watchAt, stopped: false };
                // Synchronous up to the replay of `buf`: no message can fall between this tech and the session.
                window.initWebRTC(stream, { signalingUrl: url, socket: session });
                resolve({
                    element: document.getElementById('video-element'), ws,
                    capabilities: { seek: false, volume: true, clock: 'media' },
                    stop() {
                        if (session.stopped) return;
                        session.stopped = true;
                        // destroyPlayer stops this controller first and then ends the session itself. Only a session
                        // the controller drops on its own (another player mounted on the box) is ended here.
                        if (stopping) return;
                        let current = false;
                        try { current = !!player && player._offeredUrl === url && !!streamRef && String(streamRef.id) === String(stream.id); } catch { /* standalone use */ }
                        if (current && typeof window.destroyPlayer === 'function') window.destroyPlayer();
                    },
                    // The session recovers by itself and never gives up, so there is no failure to report after this.
                    on() { return () => {}; },
                });
            };
            const sendWatch = () => {
                try { ws.send(JSON.stringify({ type: 'watch' })); } catch { fail('The stream service could not be reached.'); return; }
                watchAt = Date.now();
            };
            const take = (entry) => {
                let m;
                try { m = JSON.parse(entry.ev.data); } catch { return; }
                if (!m || typeof m !== 'object') return;
                if (m.type === 'sfu-viewer-error') { fail(String(m.error || 'The stream service refused playback.')); return; }
                if (m.type === 'watch-queued' || m.type === 'sfu-source-unavailable') {
                    fail(String(m.detail || 'The stream source is not available right now.'));
                    return;
                }
                if (!watchAt && (m.type === 'welcome' || m.type === 'broadcaster-ready')) {
                    // The ask goes once, as the head's and the session's do; the session must not answer this one again.
                    if (m.type === 'broadcaster-ready') entry.answered = true;
                    sendWatch();
                    return;
                }
                if (m.type === 'sfu-viewer-ready' && watchAt) {
                    if (!m.rtpCapabilities || !Array.isArray(m.producers) || !m.producers.length) {
                        fail('The stream service has no live tracks.');
                        return;
                    }
                    handOff();
                }
            };
            function onOpen() { if (!openAt) openAt = now(); }
            function onMessage(ev) {
                if (settled) return;
                const entry = { ev, t: now(), answered: false };
                buf.push(entry);
                take(entry);
            }
            function onClose() { fail('The stream service closed the viewer connection.'); }
            function onError() { fail('The stream service could not be reached.'); }
            function onAbort() { fail('offer cancelled'); }
            ws.addEventListener('open', onOpen);
            ws.addEventListener('message', onMessage);
            ws.addEventListener('close', onClose);
            ws.addEventListener('error', onError);
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => fail('Timed out waiting for the stream service.'), 10000);
            if (ws.readyState >= 2) { onClose(); return; }
            for (const entry of buf.slice()) {
                if (settled) break;
                take(entry);
            }
        });
    }
    P.register('webrtc', { canPlay: (offer, env) => isScoped(offer) && !!env && env.webrtc === true && env.websocket === true, play: playOffer });
    function start(stream, options = {}) {
        stop();
        const offers = offersFor(stream);
        if (!offers) return null;
        const box = document.getElementById('video-container'), video = document.getElementById('video-element');
        if (!box || !video) return null;
        activeStream = stream;
        let ctl = null;
        ctl = P.play(box, scopeOffers(offers, stream.id), {
            startTimeoutMs: options.startTimeoutMs,
            onTech: () => {
                const handle = ctl && ctl.current && ctl.current.handle;
                try { if (player && handle) player._offerHandle = handle; } catch { /* standalone use */ }
            },
            onError: (error) => {
                if (!error || error.code !== 'no_playable_offer') return;
                // Deferred: the controller can report this before play() returns it.
                Promise.resolve().then(() => {
                    if (!ctl || currentCtl !== ctl) return;   // a newer stream or a stop since
                    stop();
                    if (stream.endpoint && typeof window.initWebRTC === 'function') {
                        window.initWebRTC(stream);
                        return;
                    }
                    if (typeof window._applyLoaderThumb === 'function') window._applyLoaderThumb(stream);
                    if (typeof window.showStreamError === 'function') {
                        window.showStreamError('No playable path was offered for this live stream. Try again once the streamer is live.');
                    }
                });
            },
        });
        currentCtl = ctl;
        return ctl;
    }
    function stop() {
        const ctl = currentCtl;
        currentCtl = null;
        activeStream = null;
        if (!ctl || typeof ctl.stop !== 'function') return;
        stopping = true;
        try { ctl.stop(); } catch { /* already stopped */ }
        stopping = false;
    }
    window.OVLiveStreamOffers = { offersFor, start, stop, current: () => currentCtl };
})();
