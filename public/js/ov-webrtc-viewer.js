/* ───────────────────────────────────────────────────────────────
   ov-webrtc-viewer.js — one viewer session of a live stream's mediasoup room, without a page around it.

   The picture-in-picture (stream-pip.js) and the home page's live card (home-featured.js) watch a browser (WebRTC)
   stream through this: its own /ws/broadcast viewer socket, one recv transport and a consumer per producer, as the
   channel's player speaks to the server. The socket is where every rule is asked (broadcast-server.js: a live stream
   only, a named unlisted slot by its name, an agent stream's ticket, bans at the upgrade), and an open socket is
   counted as one viewer until it closes, so a caller closes its session the moment its picture is not wanted.
   Lifted out of stream-pip.js on 2027-01-01 so the home card can use it too; the home loads it only when somebody
   asks for the live picture.

   const v = ovWebrtcViewer.open({ streamId, slot, alive, onDrop, onTrackEnded });
   await v.ready   → a MediaStream, or null when alive() said no (or close() came) along the way
   v.close()       → consumers, transport and socket gone at once
   ─────────────────────────────────────────────────────────────── */
(function () {
    'use strict';
    if (window.ovWebrtcViewer) return;

    // The channel's player has its loader (stream-player.js); without it the same file is imported (the module map
    // keeps one copy either way).
    const loadClient = () => (typeof window.loadMediasoupClient === 'function'
        ? window.loadMediasoupClient() : import('/js/vendor/mediasoup-client-3.18.7.min.js'));

    function waitFor(ws, type, timeoutMs = 15000) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { ws.removeEventListener('message', on); reject(new Error(`viewer: timeout ${type}`)); }, timeoutMs);
            function on(ev) {
                let m; try { m = JSON.parse(ev.data); } catch { return; }
                if (m.type === type) { clearTimeout(timer); ws.removeEventListener('message', on); resolve(m); }
                else if (m.type === 'sfu-error' || m.type === 'sfu-viewer-error' || m.type === 'sfu-source-unavailable') {
                    clearTimeout(timer); ws.removeEventListener('message', on); reject(new Error(m.error || 'viewer: source unavailable'));
                }
            }
            ws.addEventListener('message', on);
        });
    }

    async function connect(v, opts) {
        const live = () => !v.closed && (!opts.alive || opts.alive());
        const lost = () => { if (live() && opts.onDrop) opts.onDrop(); };
        const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const ws = v.ws = new WebSocket(`${proto}://${window.location.host}/ws/broadcast?streamId=${encodeURIComponent(opts.streamId)}&role=viewer${opts.slot ? `&slot=${encodeURIComponent(opts.slot)}` : ''}`);
        await new Promise((res, rej) => {
            ws.addEventListener('open', res, { once: true });
            ws.addEventListener('error', () => rej(new Error('viewer: websocket failed')), { once: true });
        });
        if (!live()) return null;
        ws.addEventListener('close', lost);
        ws.send(JSON.stringify({ type: 'watch' }));
        const ready = await waitFor(ws, 'sfu-viewer-ready', 20000);
        if (!live()) return null;

        const mod = await loadClient();
        const Device = mod.Device || mod.default?.Device;
        const device = new Device();
        await device.load({ routerRtpCapabilities: ready.rtpCapabilities });
        if (!live()) return null;

        ws.send(JSON.stringify({ type: 'sfu-viewer-create-transport' }));
        const tp = await waitFor(ws, 'sfu-viewer-transport-created');
        if (!live()) return null;
        const iceServers = (typeof sanitizeIceServers === 'function' ? sanitizeIceServers(tp.iceServers) : tp.iceServers) || [];
        const transport = v.transport = device.createRecvTransport({
            id: tp.id, iceParameters: tp.iceParameters, iceCandidates: tp.iceCandidates, dtlsParameters: tp.dtlsParameters,
            iceServers,   // no public STUN fallback (12-18)
        });
        transport.on('connect', ({ dtlsParameters }, cb, errb) => {
            ws.send(JSON.stringify({ type: 'sfu-viewer-connect-transport', transportId: transport.id, dtlsParameters }));
            waitFor(ws, 'sfu-viewer-transport-connected').then(() => cb()).catch(errb);
        });
        transport.on('connectionstatechange', (st) => { if (st === 'failed' || st === 'closed') lost(); });

        const media = new MediaStream();
        for (const prod of (ready.producers || [])) {
            ws.send(JSON.stringify({ type: 'sfu-viewer-consume', transportId: transport.id, producerId: prod.id, rtpCapabilities: device.rtpCapabilities }));
            const cp = await waitFor(ws, 'sfu-viewer-consumed');
            if (!live()) return null;
            const consumer = await transport.consume({ id: cp.id, producerId: cp.producerId, kind: cp.kind, rtpParameters: cp.rtpParameters });
            v.consumers.push(consumer);
            consumer.track.addEventListener('ended', () => { if (live() && opts.onTrackEnded) opts.onTrackEnded(); });
            media.addTrack(consumer.track);
            ws.send(JSON.stringify({ type: 'sfu-viewer-resume', consumerId: cp.id }));
        }
        return live() ? media : null;
    }

    function open(opts) {
        const v = {
            ws: null, transport: null, consumers: [], closed: false,
            close() {
                v.closed = true;
                for (const c of v.consumers) { try { c.close(); } catch { /* */ } }
                v.consumers = [];
                try { v.transport?.close(); } catch { /* */ }
                v.transport = null;
                try { v.ws?.close(); } catch { /* */ }
                v.ws = null;
            },
        };
        v.ready = connect(v, opts || {});
        v.ready.catch(() => {});
        return v;
    }

    window.ovWebrtcViewer = { open };
})();
