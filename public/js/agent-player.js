/* Agent stream viewer (Agent Streams S1): the small player the owner's page and the embed share.
 *
 * It speaks the same mediasoup signaling as the site's full player (/js/stream-player.js): connect to /ws/broadcast as
 * a viewer, send `watch`, then Device → recv transport → consume each producer. It is deliberately small — no DVR, no
 * clips, no chat — because an agent stream has none of those in S1, and the embed must stay light enough for a
 * third-party iframe.
 *
 * A private or unlisted agent stream is joined with a view ticket (`?vt=wvt_…`); the socket refuses the join without
 * one, and this player only ever has what the page was allowed to mint. A ticket lasts ten minutes and the page renews
 * it, so `viewTicket` may be a function: every new connection (a reconnect, a catch-up) joins with the page's current one.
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
        const { streamId, viewTicket: ticketOption = '', video, state: stateEl, curtain: curtainEl, viewers: viewersEl, onViewers } = options;
        const setState = (text) => { if (stateEl) { stateEl.textContent = text; stateEl.hidden = !text; } };
        if (stateEl) stateEl.classList?.remove('is-link-changed');
        let ws = null;
        let closed = false;
        let retries = 0;
        let reconnectTimer = null;
        let watchTimer = null;
        let setupGeneration = 0;
        let transport = null;
        let stopFrameWatch = () => {};
        let lastCatchUp = -Infinity; // per viewer, survives a new receive transport
        let curtainUp = false;
        const waiters = new Map();
        let catchUp = null;
        function stopCatchUp() {
            if (catchUp) clearTimeout(catchUp.timer);
            catchUp = null;
        }
        // A restart is not an acknowledgement. If its response or the new media never arrives,
        // reconnect this viewer with the same ticket. Never make more than three new connections.
        function armCatchUp(socket, delay = 12000) {
            const job = catchUp;
            if (!job || socket !== ws || closed) return;
            // Repeated failure notices must not postpone an earlier deadline.
            const due = Date.now() + delay;
            if (job.socket === socket && job.due <= due) return;
            clearTimeout(job.timer);
            job.socket = socket;
            job.due = due;
            job.timer = setTimeout(() => {
                if (job !== catchUp || socket !== ws || closed) return;
                socket.close(); // the close handler owns cleanup and the bounded backoff
            }, delay);
        }
        const tapToPlay = () => { if (video.paused) video.play().catch(() => {}); };
        if (video) video.addEventListener('click', tapToPlay);

        function waitFor(type, timeoutMs = 12000) {
            return new Promise((resolve, reject) => {
                const list = waiters.get(type) || [];
                const w = {resolve: msg => { clearTimeout(timer); resolve(msg); },
                    reject: err => { clearTimeout(timer); reject(err); }};
                const timer = setTimeout(() => {
                    waiters.set(type, (waiters.get(type) || []).filter(entry => entry !== w));
                    reject(new Error(`${type} timed out`));
                }, timeoutMs);
                list.push(w);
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

        function clearWaiters() {
            for (const list of waiters.values()) for (const w of list) w.reject(new Error('viewer closed'));
            waiters.clear();
        }

        function closeTransport() {
            const recv = transport;
            transport = null;
            if (recv) recv.close();
        }

        function closeViewer() {
            if (closed) return;
            closed = true;
            clearTimeout(reconnectTimer);
            clearTimeout(watchTimer);
            stopCatchUp();
            if (video) video.removeEventListener('click', tapToPlay);
            stopFrameWatch();
            clearWaiters();
            try { if (ws) ws.close(); } catch { /* */ }
            try { closeTransport(); } catch { /* */ }
        }

        function send(message) {
            if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
        }

        // Both timestamps are in THIS viewer's performance clock. A callback delivered late, an old
        // sender clock, and the jitter buffer's lifetime average are not evidence of queued pictures.
        function watchFrames(media, socket, ownsMedia) {
            stopFrameWatch();
            if (!media.getVideoTracks().length) return;
            const recovered = () => {
                if (!catchUp || catchUp.socket !== socket) return;
                stopCatchUp();
                retries = 0;
                if (!video.paused) setState('');
            };
            if (typeof video.requestVideoFrameCallback !== 'function') {
                // Without frame callbacks, require decoded video data from the attached stream.
                // Metadata, a playing audio track and the play promise alone do not prove this.
                // The same watchdog still expires if neither event proves a picture.
                if (!catchUp) return;
                const pictureReady = () => {
                    if (!ownsMedia() || !(video.readyState >= 2 && video.videoWidth > 0)) return; // HAVE_CURRENT_DATA
                    stopFrameWatch();
                    recovered();
                };
                video.addEventListener('loadeddata', pictureReady);
                video.addEventListener('playing', pictureReady);
                stopFrameWatch = () => {
                    video.removeEventListener('loadeddata', pictureReady);
                    video.removeEventListener('playing', pictureReady);
                    stopFrameWatch = () => {};
                };
                return;
            }
            let id, active = true, late = 0;
            const frame = (now, m) => {
                if (!active || !ownsMedia()) return;
                recovered(); // This callback proves a frame even without WebRTC's optional receiveTime.
                const behind = Number.isFinite(m.presentationTime) && Number.isFinite(m.receiveTime)
                    && m.receiveTime >= 0 && m.presentationTime <= now && m.presentationTime - m.receiveTime >= 2000;
                late = behind && !video.paused && !document.hidden && !curtainUp && (!curtainEl || curtainEl.hidden)
                    ? late + 1 : 0;
                if (late >= 2 && now - lastCatchUp >= 120000 && socket.readyState === WebSocket.OPEN) {
                    lastCatchUp = now;
                    clearTimeout(watchTimer);
                    stopFrameWatch();
                    // The existing peer-scoped restart discards this receiver's queue. Its new decoder
                    // starts from a keyframe; other viewers and the publisher keep running.
                    closeTransport();
                    video.srcObject = null;
                    setState('Catching up to the live screen…');
                    catchUp = { connections: 0 };
                    armCatchUp(socket);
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

        async function setup(rtpCapabilities, producers, socket, currentSetup) {
            setState('Starting playback…');
            const mod = await loadClient();
            const Device = mod.Device;
            if (!Device) throw new Error('mediasoup-client unavailable');
            const device = new Device();
            await device.load({ routerRtpCapabilities: rtpCapabilities });

            if (!currentSetup()) return;
            const asked = waitFor('sfu-viewer-transport-created');
            send({ type: 'sfu-viewer-create-transport' });
            const params = await asked;
            if (!currentSetup()) return;
            const iceServers = Array.isArray(params.iceServers) && params.iceServers.length
                ? params.iceServers
                : [];   // no public STUN (12-18)
            closeTransport();
            const recv = transport = device.createRecvTransport({
                id: params.id,
                iceParameters: params.iceParameters,
                iceCandidates: params.iceCandidates,
                dtlsParameters: params.dtlsParameters,
                iceServers,
            });
            const currentTransport = () => currentSetup() && recv === transport;
            recv.on('connect', ({ dtlsParameters }, callback, errback) => {
                if (!currentTransport()) return errback(new Error('viewer closed'));
                const connected = waitFor('sfu-viewer-transport-connected');
                send({ type: 'sfu-viewer-connect-transport', transportId: recv.id, dtlsParameters });
                connected.then(() => {
                    if (!currentTransport()) throw new Error('viewer closed');
                    callback();
                }).catch(errback);
            });

            const media = new MediaStream();
            const ownsMedia = () => currentTransport() && video.srcObject === media;
            for (const producer of producers) {
                if (!currentTransport()) return;
                const consumed = waitFor('sfu-viewer-consumed');
                send({ type: 'sfu-viewer-consume', transportId: recv.id, producerId: producer.id, rtpCapabilities: device.rtpCapabilities });
                const info = await consumed;
                if (!currentTransport()) return;
                const consumer = await recv.consume({
                    id: info.id,
                    producerId: info.producerId,
                    kind: info.kind,
                    rtpParameters: info.rtpParameters,
                });
                if (!currentTransport()) return;
                media.addTrack(consumer.track);
                if (info.kind === 'video' && video) {
                    consumer.track.addEventListener('unmute', () => {
                        if (ownsMedia() && video.paused) video.play().catch(() => {});
                    });
                }
            }
            if (video && currentTransport()) {
                // Audio alone cannot clear a stalled-picture recovery deadline.
                if (catchUp && !media.getVideoTracks().length) return;
                video.srcObject = media;
                watchFrames(media, socket, ownsMedia);
                video.autoplay = true;
                video.muted = true;
                video.playsInline = true;
                video.play().then(() => {
                    if (ownsMedia() && !catchUp) {
                        retries = 0;
                        setState('');
                    }
                }, () => {
                    if (ownsMedia()) setState('Tap to play');
                });
            }
        }

        function connect() {
            if (closed) return;
            const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
            const viewTicket = String((typeof ticketOption === 'function' ? ticketOption() : ticketOption) || '');
            const vt = viewTicket ? `&vt=${encodeURIComponent(viewTicket)}` : '';
            const socket = ws = new WebSocket(`${proto}://${window.location.host}/ws/broadcast?streamId=${encodeURIComponent(streamId)}&role=viewer${vt}`);
            if (catchUp) armCatchUp(socket); // includes a replacement socket that never opens
            socket.addEventListener('open', () => {
                if (closed || socket !== ws) return;
                setState('Connecting…'); send({ type: 'watch' });
            });
            // Replies are not tagged with request IDs. Never overlap setups on this socket:
            // a second READY cannot steal the one pending transport or consumer response.
            let settingUp = false;
            let movedWhileSettingUp = false;
            const watchAgain = () => {
                movedWhileSettingUp = false;
                clearTimeout(watchTimer);
                send({ type: 'watch' });
            };
            const retryWatch = delay => {
                if (catchUp) return armCatchUp(socket, delay);
                if (settingUp) return;
                clearTimeout(watchTimer);
                watchTimer = setTimeout(() => {
                    if (!closed && socket === ws && !settingUp && !catchUp) send({ type: 'watch' });
                }, delay);
            };
            socket.addEventListener('message', (event) => {
                if (closed || socket !== ws) return;
                let msg;
                try { msg = JSON.parse(event.data); } catch { return; }
                if (msg.type && settle(msg.type, msg)) return;   // an answer the setup is awaiting
                switch (msg.type) {
                    case 'sfu-viewer-ready':
                        if (settingUp) break;
                        if (msg.producers && msg.producers.length) {
                            clearTimeout(watchTimer);
                            settingUp = true;
                            const generation = ++setupGeneration;
                            const currentSetup = () => !closed && socket === ws && socket.readyState === WebSocket.OPEN
                                && generation === setupGeneration;
                            stopFrameWatch();
                            setup(msg.rtpCapabilities, msg.producers, socket, currentSetup).then(() => {
                                if (!currentSetup()) return;
                                settingUp = false;
                                if (movedWhileSettingUp) watchAgain(); // it set up the producers that just went
                            }, (err) => {
                                if (!currentSetup()) return;
                                console.warn('[AgentPlayer] setup failed:', err && err.message);
                                setState('Reconnecting…');
                                // Keep this socket unavailable for further setups: an old ACK can
                                // still arrive after its timeout. The bounded reconnect gets a clean wire.
                                if (catchUp) armCatchUp(socket, 2500);
                                else socket.close();
                            });
                        } else {
                            setState('Waiting for video…');
                            retryWatch(3000);
                        }
                        break;
                    case 'watch-queued':
                        setState('Waiting for video…');
                        retryWatch(3000);
                        break;
                    case 'sfu-source-unavailable':
                        armCatchUp(socket, 1000);
                        setState('Waiting for video…');
                        break;
                    case 'sfu-source-moved':
                        // The desk reconnected and produces anew; this viewer is on the old, dead producers. Watch
                        // again for the current ones (the site's player does the same), never in the middle of a setup.
                        if (settingUp) movedWhileSettingUp = true;
                        else watchAgain();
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
                        closeViewer();
                        setState('Stream ended');
                        if (curtainEl) curtainEl.hidden = true;
                        break;
                    case 'sfu-viewer-error':
                        armCatchUp(socket, 1000);
                        console.warn('[AgentPlayer]', msg.error);
                        setState('Reconnecting…');
                        break;
                    default:
                        break;
                }
            });
            socket.addEventListener('close', (event) => {
                if (socket !== ws) return;
                ws = null;
                if (!closed && event?.code === 4003) {
                    closeViewer();
                    // A terminal message covers the old picture without changing the privacy curtain.
                    if (stateEl) stateEl.classList?.add('is-link-changed');
                    setState("This stream's link changed");
                    return;
                }
                clearTimeout(watchTimer);
                clearWaiters();
                stopFrameWatch();
                closeTransport();
                if (catchUp) {
                    clearTimeout(catchUp.timer);
                    if (catchUp.connections < 3) {
                        const job = catchUp;
                        job.timer = setTimeout(() => { if (!closed && job === catchUp) connect(); },
                            1000 * ++job.connections);
                        return;
                    }
                    // Three fresh connections showed no picture (the source is gone for now, the
                    // curtain is up, the tab is hidden). Fall back to the ordinary reconnect, which
                    // waits for video, instead of ending a viewer who had a picture a minute ago.
                    stopCatchUp();
                }
                if (closed) return;
                if (retries >= 8) { setState('Stream not available'); return; }
                retries++;
                setState('Reconnecting…');
                reconnectTimer = setTimeout(connect, Math.min(1000 * retries, 8000));
            });
            ws.addEventListener('error', () => { /* close follows */ });
        }

        connect();
        return { close: closeViewer };
    }

    window.AgentPlayer = { create };
})();
