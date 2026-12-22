/* Channel-page negotiated-playback consumer (plan card 46 VP-03): OVStreamPlayer validates, orders and falls back over
 * streaming.offer@1; the webrtc tech opens only the offered signaling URL, consumes the public local SFU on the existing
 * video element, and never claims a live MediaStream is seekable or widens the offer. */
(function () {
    'use strict';
    const P = window.OVStreamPlayer;
    if (!P) return;
    let activeStream = null, currentCtl = null;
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
            u.searchParams.set('streamId', String(streamId)); u.searchParams.set('role', 'viewer');
            return u.href;
        } catch { return null; }
    }
    const isPublicDirect = (o) => !!o && o.tech === 'webrtc' && typeof o.url === 'string'
        && /^wss:\/\/[^/?#]+(?:\/[^?#]*)?$/i.test(o.url) && o.audience === 'public'
        && o.authorization === 'anonymous' && o.delivery === 'direct' && o.container === 'rtp';
    async function playOffer(box, offer, { signal } = {}) {
        const streamId = activeStream && activeStream.id, url = streamId != null ? socketUrl(offer.url, streamId) : null;
        const video = (box && box.querySelector && box.querySelector('#video-element')) || document.getElementById('video-element');
        if (!url) throw new Error('The offered playback address is not a secure signaling URL.');
        if (!video || typeof window.WebSocket !== 'function') throw new Error('The viewer is not available.');
        const ws = new window.WebSocket(url);
        let done = false, failedNotified = false, transport = null, mediaStream = null;
        const tracks = [], failedFns = new Set();
        const notifyFailed = () => {
            if (done || failedNotified) return; failedNotified = true;
            for (const fn of [...failedFns]) { try { fn(); } catch { /* the controller owns failure */ } }
        };
        const cleanup = () => {
            if (done) return; done = true; signal && signal.removeEventListener('abort', cleanup);
            try { ws.close(); } catch { /* closed */ }
            if (transport) { try { transport.close(); } catch { /* closed */ } }
            for (const t of tracks) { try { t.stop(); } catch { /* ended */ } }
            if (mediaStream && video.srcObject === mediaStream) video.srcObject = null;
        };
        if (signal && signal.aborted) { cleanup(); throw new Error('offer cancelled'); }
        signal && signal.addEventListener('abort', cleanup, { once: true });
        const waitFor = (want, timeoutMs = 10000) => new Promise((resolve, reject) => {
            let timer, settled = false;
            const finish = (err, value) => {
                if (settled) return; settled = true; clearTimeout(timer);
                ws.removeEventListener('message', onMessage); ws.removeEventListener('close', onClose); ws.removeEventListener('error', onError);
                signal && signal.removeEventListener('abort', onAbort);
                err ? reject(err) : resolve(value);
            };
            const onAbort = () => finish(new Error('offer cancelled'));
            const onClose = () => finish(new Error('The stream service closed the viewer connection.'));
            const onError = () => finish(new Error('The stream service could not be reached.'));
            const onMessage = (ev) => {
                let msg; try { msg = JSON.parse(ev.data); } catch { return; }
                if (!msg || typeof msg !== 'object') return;
                if (msg.type === 'sfu-viewer-error') return finish(new Error(String(msg.error || 'The stream service refused playback.')));
                try { const ok = want(msg); if (ok) finish(null, ok === true ? msg : ok); } catch (err) { finish(err); }
            };
            timer = setTimeout(() => finish(new Error('Timed out waiting for the stream service.')), timeoutMs);
            ws.addEventListener('message', onMessage); ws.addEventListener('close', onClose); ws.addEventListener('error', onError);
            signal && signal.addEventListener('abort', onAbort, { once: true });
            if (ws.readyState === 3) onClose();
        });
        const ask = (type, expect, extra = {}, match = null) => {
            const pending = waitFor((m) => (m.type === expect && (!match || match(m)) ? m : null));
            ws.send(JSON.stringify({ type, ...extra })); return pending;
        };
        const active = () => { if (done || (signal && signal.aborted)) throw new Error('offer cancelled'); };
        try {
            await waitFor((m) => m.type === 'welcome' && m); active();
            ws.send(JSON.stringify({ type: 'watch' }));
            const ready = await waitFor((m) => {
                if (m.type === 'sfu-viewer-ready') return m;
                if (m.type === 'watch-queued' || m.type === 'sfu-source-unavailable') throw new Error(String(m.detail || 'The stream source is not available right now.'));
                return null;
            }); active();
            if (!ready.rtpCapabilities || !Array.isArray(ready.producers) || !ready.producers.length) throw new Error('The stream service has no live tracks.');
            const mod = await window.loadMediasoupClient(); active();
            if (!mod || !mod.Device) throw new Error('The media client did not load.');
            const device = await window._loadSfuViewerDevice(mod.Device, ready.rtpCapabilities); active();
            const params = await ask('sfu-viewer-create-transport', 'sfu-viewer-transport-created'); active();
            const tp = { id: params.id, iceParameters: params.iceParameters, iceCandidates: params.iceCandidates, dtlsParameters: params.dtlsParameters };
            transport = window.createRecvTransportWithIceFallback(device, tp, window.sanitizeIceServers(params.iceServers));
            transport.on('connect', ({ dtlsParameters }, callback, errback) => {
                ask('sfu-viewer-connect-transport', 'sfu-viewer-transport-connected', { transportId: transport.id, dtlsParameters }).then(() => callback(), errback); });
            const streamTracks = new MediaStream();
            for (const producer of ready.producers) {
                if (!producer || (producer.kind !== 'video' && producer.kind !== 'audio')) continue;
                const consumed = await ask('sfu-viewer-consume', 'sfu-viewer-consumed',
                    { transportId: transport.id, producerId: producer.id, rtpCapabilities: device.rtpCapabilities }, (m) => m.producerId === producer.id);
                active();
                const consumer = await transport.consume({ id: consumed.id, producerId: consumed.producerId, kind: consumed.kind, rtpParameters: consumed.rtpParameters });
                active();
                if (!consumer || !consumer.track) throw new Error('The stream track could not be received.');
                tracks.push(consumer.track); streamTracks.addTrack(consumer.track);
            }
            if (!tracks.length) throw new Error('The stream service has no playable tracks.');
            mediaStream = streamTracks; video.srcObject = streamTracks; video.style.display = 'block';
            video.playsInline = true; video.autoplay = true; video.muted = true;
            try { const p = video.play(); if (p && p.catch) p.catch(() => {}); } catch { /* autoplay may need a gesture */ }
            ws.addEventListener('close', notifyFailed, { once: true });
            for (const track of tracks) track.addEventListener('ended', notifyFailed, { once: true });
            ws.addEventListener('message', (ev) => {
                try { const m = JSON.parse(ev.data); if (m && m.type === 'caption-cue' && typeof window._pushLiveCaption === 'function') window._pushLiveCaption(m); } catch { /* captions are optional */ }
            });
            return {
                element: video, ws, transport, video, capabilities: { seek: false, volume: true, clock: 'media' }, stop: cleanup,
                on(event, fn) {
                    if (event !== 'failed' || typeof fn !== 'function') return () => {};
                    if (failedNotified) { try { fn(); } catch { /* listener */ } return () => {}; }
                    failedFns.add(fn); return () => failedFns.delete(fn);
                },
            };
        } catch (err) { cleanup(); throw err; }
    }
    P.register('webrtc', { canPlay: (offer, env) => isPublicDirect(offer) && !!socketUrl(offer.url, 1) && !!env && env.webrtc === true && env.websocket === true, play: playOffer });
    function start(stream, options = {}) {
        stop();
        const offers = offersFor(stream);
        if (!offers) return null;
        const box = document.getElementById('video-container'), video = document.getElementById('video-element');
        if (!box || !video) return null;
        activeStream = stream;
        currentCtl = P.play(box, offers, {
            startTimeoutMs: options.startTimeoutMs,
            onTech: () => {
                const handle = currentCtl && currentCtl.current && currentCtl.current.handle;
                try { playerType = 'webrtc'; player = { ws: handle && handle.ws ? handle.ws : null, video, _offerHandle: handle || null }; } catch { /* standalone use */ }
                if (typeof window._clearStreamError === 'function') window._clearStreamError();
                if (typeof window._maybeHidePlayerPlaceholderForLiveVideo === 'function') {
                    const hide = () => window._maybeHidePlayerPlaceholderForLiveVideo(video);
                    if (video.readyState >= 2) hide(); else video.addEventListener('loadeddata', hide, { once: true });
                    video.addEventListener('playing', hide, { once: true });
                }
            },
            onError: (error) => { Promise.resolve().then(() => {
                if (!error || error.code !== 'no_playable_offer') return;
                stop(); try { player = null; playerType = null; } catch { /* standalone use */ }                if (stream.endpoint && typeof window.initWebRTC === 'function') { window.initWebRTC(stream); return; }
                if (typeof window._applyLoaderThumb === 'function') window._applyLoaderThumb(stream);
                if (typeof window.showStreamError === 'function') window.showStreamError('No playable path was offered for this live stream. Try again once the streamer is live.');
            }); },
        });
        return currentCtl;
    }
    function stop() {
        const ctl = currentCtl;
        currentCtl = null; activeStream = null;
        if (ctl && typeof ctl.stop === 'function') { try { ctl.stop(); } catch { /* already stopped */ } }
    }
    window.OVLiveStreamOffers = { offersFor, start, stop, current: () => currentCtl };
})();
