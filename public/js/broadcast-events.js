/* Broadcast timeline events (Task AA): pure detection of device-class, orientation, source and
   reconnect changes at the broadcaster. The studio calls create() per live stream, initializes the
   baseline when it goes live, and observes on shape/source/reconnect moments; rate-limited to one
   event a minute per kind (the server repeats the limit). Browser + Node (unit tests) compatible. */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.OVBroadcastEvents = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /** Phone / tablet / desktop from a User-Agent string (+ optional navigator.userAgentData). */
    function deviceClass(nav) {
        const n = nav || {};
        const ua = String(n.userAgent || nav || '');
        const data = n.userAgentData || null;
        if (data && typeof data.mobile === 'boolean') {
            if (data.mobile) return 'phone';
            if (/ipad|tablet/i.test(ua)) return 'tablet';
            return 'desktop';
        }
        if (/ipad|tablet|playbook|silk/i.test(ua)) return 'tablet';
        if (/mobi|iphone|ipod|android.*mobile|windows phone/i.test(ua)) return 'phone';
        if (/android/i.test(ua)) return 'tablet';
        return 'desktop';
    }

    /** 'landscape' or 'portrait' from video/display dimensions. */
    function orientationOf(width, height) {
        const w = Number(width) || 0, h = Number(height) || 0;
        if (!w || !h) return null;
        return w > h ? 'landscape' : 'portrait';
    }

    /** Source class from the browser studio's method/mode/settings. */
    function sourceOf(info) {
        const i = info || {};
        const method = String(i.method || i.streaming_method || 'browser').toLowerCase();
        if (method && method !== 'browser' && method !== 'webrtc') return 'app';
        if (i.screenShare) return 'screen';
        if (i.micOnly || i.browser_mode === 'mic_only' || i.browserMode === 'mic_only') return 'audio';
        if (i.browser_mode === 'screen' || i.browserMode === 'screen') return 'screen';
        return 'camera';
    }

    const DEVICE_LABEL = { desktop: 'desktop', phone: 'phone', tablet: 'tablet' };
    const SOURCE_LABEL = { camera: 'camera', screen: 'screen share', audio: 'audio', app: 'app' };

    function create({ limitMs = 60000, now = () => Date.now() } = {}) {
        let state = null;             // { device, orientation, source }
        const lastSent = new Map();   // kind -> ms
        const norm = (v) => {
            const orientation = v && v.orientation === 'portrait' || v && v.orientation === 'landscape' ? v.orientation : null;
            const device = v && v.device && DEVICE_LABEL[v.device] ? v.device : null;
            const source = v && v.source && SOURCE_LABEL[v.source] ? v.source : null;
            return { device, orientation, source };
        };
        function emit(kind, fields) {
            const at = now();
            const prev = lastSent.get(kind);
            if (prev != null && at - prev < limitMs) return null;
            lastSent.set(kind, at);
            return { kind, ...fields, timestamp: new Date(at).toISOString() };
        }
        /** Set the baseline when going live (no event). */
        function init(info, at) {
            state = norm(info || {});
            lastSent.clear();
            if (at != null) state.at = at;
            return state;
        }
        /** Observe the current device/orientation/source; returns all events emitted (never drops a source
         *  switch that happens in the same observation as an orientation change). */
        function observe(info) {
            const next = norm(info || {});
            if (!state) { state = next; return []; }
            const cur = state;
            const events = [];
            const push = (ev) => { if (ev) events.push(ev); };
            if (next.device && cur.device && next.device !== cur.device) {
                // A device switch absorbs the orientation that came with it (phone · portrait).
                push(emit('device', { from_device: cur.device, device: next.device, ...(next.orientation ? { orientation: next.orientation } : {}) }));
                cur.device = next.device;
                if (next.orientation) cur.orientation = next.orientation;
            } else if (next.orientation && cur.orientation && next.orientation !== cur.orientation) {
                push(emit('orientation', { orientation: next.orientation }));
                cur.orientation = next.orientation;
            }
            if (next.device && !cur.device) cur.device = next.device;
            if (next.orientation && !cur.orientation) cur.orientation = next.orientation;
            if (next.source && cur.source && next.source !== cur.source) {
                push(emit('source', { from_source: cur.source, to_source: next.source }));
                cur.source = next.source;
            }
            if (next.source && !cur.source) cur.source = next.source;
            return events;
        }
        /** A reconnect after a drop: gapMs is how long the stream was disconnected. */
        function reconnect(gapMs) {
            const seconds = Math.max(1, Math.round(Number(gapMs) / 1000));
            if (!Number.isFinite(seconds) || seconds < 1) return null;
            return emit('reconnect', { gap_s: Math.min(86400, seconds) });
        }
        function reset() { state = null; lastSent.clear(); }
        function snapshot() { return state ? { ...state } : null; }
        return { init, observe, reconnect, reset, snapshot };
    }

    return { deviceClass, orientationOf, sourceOf, create, DEVICE_LABEL, SOURCE_LABEL };
});
