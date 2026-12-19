/* Agent stream viewer (Agent Streams S1): the small player the owner's page and the embed share.
 *
 * It speaks the same mediasoup signaling as the site's full player (/js/stream-player.js): connect to /ws/broadcast as
 * a viewer, send `watch`, then Device → recv transport → consume each producer. It is deliberately small — no DVR, no
 * clips, no chat — because an agent stream has none of those in S1, and the embed must stay light enough for a
 * third-party iframe.
 *
 * A private or unlisted agent stream is joined with a view ticket (`?vt=wvt_…`); the socket refuses the join without
 * one, and this player only ever has what the page was allowed to mint.
 */
/* global window, document, WebSocket, MediaStream */
(function () {
    'use strict';
    let clientPromise = null;
    function loadClient() {
        if (!clientPromise) {
            clientPromise = import('/js/vendor/mediasoup-client-3.18.7.min.js');
            clientPromise.catch(() => { clientPromise = null; });
        }
        return clientPromise;
    }

    function create(options) {
        const { streamId, viewTicket = '', video, state: stateEl, curtain: curtainEl, viewers: viewersEl, onViewers } = options;
        const setState = (text) => { if (stateEl) { stateEl.textContent = text; stateEl.hidden = !text; } };
        let ws = null;
        let closed = false;
        let retries = 0;
        let device = null;
        let transport = null;
        let stopFrameWatch = () => {};
        let lastCatchUp = -Infinity; // per viewer, survives a new receive transport
        let curtainUp = false;
        let waiters = new Map();
        const tapToPlay = () => { if (video.paused) video.play().catch(() => {}); };
        if (video) video.addEventListener('click', tapToPlay);

        function waitFor(type, timeoutMs = 12000) {
            return new Promise((resolve, reject) => {
                const list = waiters.get(type) || [];
                const timer = setTimeout(() => {
                    waiters.set(type, (waiters.get(type) || []).filter((w) => w.resolve !== resolve));
                    reject(new Error(`${type} timed out`));
                }, timeoutMs);
                list.push({ resolve: (msg) => { clearTimeout(timer); resolve(msg); }, reject });
                waiters.set(type, list);
            });
        }
        function settle(type, msg) {
            const list = waiters.get(type) || [];
            if (!list.length) return false;
            const [first, ...rest] = list;
            waiters.set(type, rest);
            first.resolve(msg);
            return true;
        }

        function send(message) {
            if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
        }

        // Both timestamps are in THIS viewer's performance clock. A callback delivered late, an old
        // sender clock, and the jitter buffer's lifetime average are not evidence of queued pictures.
        function watchFrames(media, recv, socket) {
            stopFrameWatch();
            if (!video.requestVideoFrameCallback || !media.getVideoTracks().length) return;
            let id, active = true, late = 0;
            const frame = (now, m) => {
                if (!active || closed || recv !== transport || socket !== ws || video.srcObject !== media) return;
                const behind = Number.isFinite(m.presentationTime) && Number.isFinite(m.receiveTime)
                    && m.receiveTime >= 0 && m.presentationTime <= now && m.presentationTime - m.receiveTime >= 2000;
                late = behind && !video.paused && !document.hidden && !curtainUp && (!curtainEl || curtainEl.hidden)
                    ? late + 1 : 0;
                if (late >= 2 && now - lastCatchUp >= 120000 && socket.readyState === WebSocket.OPEN) {
                    lastCatchUp = now;
                    stopFrameWatch();
                    // The existing peer-scoped restart discards this receiver's queue. Its new decoder
                    // starts from a keyframe; other viewers and the publisher keep running.
                    recv.close();
                    transport = null;
                    video.srcObject = null;
                    setState('Catching up to the live screen…');
                    send({ type: 'sfu-viewer-restart' });
                    return;
                }
                id = video.requestVideoFrameCallback(frame);
            };
            id = video.requestVideoFrameCallback(frame);
            stopFrameWatch = () => {
                active = false;
                if (video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(id);
                stopFrameWatch = () => {};
            };
        }

        async function setup(rtpCapabilities, producers) {
            const socket = ws;
            setState('Starting playback…');
            const mod = await loadClient();
            const Device = mod.Device;
            if (!Device) throw new Error('mediasoup-client unavailable');
            device = new Device();
            await device.load({ routerRtpCapabilities: rtpCapabilities });

            const asked = waitFor('sfu-viewer-transport-created');
            send({ type: 'sfu-viewer-create-transport' });
            const params = await asked;
            const iceServers = Array.isArray(params.iceServers) && params.iceServers.length
                ? params.iceServers
                : [];   // no public STUN (12-18)
            const recv = transport = device.createRecvTransport({
                id: params.id,
                iceParameters: params.iceParameters,
                iceCandidates: params.iceCandidates,
                dtlsParameters: params.dtlsParameters,
                iceServers,
            });
            recv.on('connect', ({ dtlsParameters }, callback, errback) => {
                const connected = waitFor('sfu-viewer-transport-connected');
                send({ type: 'sfu-viewer-connect-transport', transportId: recv.id, dtlsParameters });
                connected.then(() => callback()).catch(errback);
            });

            const media = new MediaStream();
            for (const producer of producers) {
                const consumed = waitFor('sfu-viewer-consumed');
                send({ type: 'sfu-viewer-consume', transportId: recv.id, producerId: producer.id, rtpCapabilities: device.rtpCapabilities });
                const info = await consumed;
                const consumer = await recv.consume({
                    id: info.id,
                    producerId: info.producerId,
                    kind: info.kind,
                    rtpParameters: info.rtpParameters,
                });
                media.addTrack(consumer.track);
                if (info.kind === 'video') {
                    consumer.track.addEventListener('unmute', () => { if (video && video.paused) video.play().catch(() => {}); });
                }
            }
            if (video && !closed && socket === ws && recv === transport) {
                video.srcObject = media;
                watchFrames(media, recv, socket);
                video.autoplay = true;
                video.muted = true;
                video.playsInline = true;
                video.play().then(() => setState('')).catch(() => setState('Tap to play'));
            }
        }

        function connect() {
            if (closed) return;
            const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
            const vt = viewTicket ? `&vt=${encodeURIComponent(viewTicket)}` : '';
            ws = new WebSocket(`${proto}://${window.location.host}/ws/broadcast?streamId=${encodeURIComponent(streamId)}&role=viewer${vt}`);
            ws.addEventListener('open', () => { setState('Connecting…'); send({ type: 'watch' }); });
            ws.addEventListener('message', (event) => {
                let msg;
                try { msg = JSON.parse(event.data); } catch { return; }
                if (msg.type && settle(msg.type, msg)) return;   // an answer the setup is awaiting
                switch (msg.type) {
                    case 'sfu-viewer-ready':
                        retries = 0;
                        if (msg.producers && msg.producers.length) {
                            setup(msg.rtpCapabilities, msg.producers).catch((err) => {
                                console.warn('[AgentPlayer] setup failed:', err && err.message);
                                setState('Reconnecting…');
                                setTimeout(() => { send({ type: 'watch' }); }, 2500);
                            });
                        } else {
                            setState('Waiting for video…');
                            setTimeout(() => send({ type: 'watch' }), 3000);
                        }
                        break;
                    case 'watch-queued':
                        setState('Waiting for video…');
                        setTimeout(() => send({ type: 'watch' }), 3000);
                        break;
                    case 'sfu-source-unavailable':
                        setState('Waiting for video…');
                        break;
                    case 'curtain':
                        curtainUp = !!msg.up;
                        if (curtainEl) curtainEl.hidden = !msg.up;
                        break;
                    case 'viewer-count':
                        if (typeof onViewers === 'function') { try { onViewers(msg.count); } catch { /* the page's own problem */ } }
                        if (viewersEl) {
                            viewersEl.textContent = msg.count === 1 ? '1 watching' : `${msg.count} watching`;
                            viewersEl.hidden = false;
                        }
                        break;
                    case 'stream-ended':
                        stopFrameWatch();
                        setState('Stream ended');
                        if (curtainEl) curtainEl.hidden = true;
                        break;
                    case 'sfu-viewer-error':
                        console.warn('[AgentPlayer]', msg.error);
                        setState('Reconnecting…');
                        break;
                    default:
                        break;
                }
            });
            ws.addEventListener('close', () => {
                stopFrameWatch();
                if (closed) return;
                if (retries >= 8) { setState('Stream not available'); return; }
                retries++;
                setState('Reconnecting…');
                setTimeout(connect, Math.min(1000 * retries, 8000));
            });
            ws.addEventListener('error', () => { /* close follows */ });
        }

        connect();
        return {
            close() {
                closed = true;
                if (video) video.removeEventListener('click', tapToPlay);
                stopFrameWatch();
                try { if (ws) ws.close(); } catch { /* */ }
                try { if (transport) transport.close(); } catch { /* */ }
            },
        };
    }

    window.AgentPlayer = { create };
})();
