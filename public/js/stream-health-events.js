/* Stream health session facts (Task AC): pure detection for the streamer's own summary and the
   rendering of the plain-words card after a stream. Same facts Task AA reports (device class,
   orientation, source, reconnect gap, network type where the browser reports it). */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.OVStreamHealthEvents = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';
    function deviceClass(nav) {
        const n = nav || {};
        const ua = String(n.userAgent || nav || '');
        const data = n.userAgentData || null;
        if (data && typeof data.mobile === 'boolean') {
            if (data.mobile) return 'phone';
            return /ipad|tablet/i.test(ua) ? 'tablet' : 'desktop';
        }
        if (/ipad|tablet|playbook|silk/i.test(ua)) return 'tablet';
        if (/mobi|iphone|ipod|android.*mobile|windows phone/i.test(ua)) return 'phone';
        if (/android/i.test(ua)) return 'tablet';
        return 'desktop';
    }
    function orientationOf(width, height) {
        const w = Number(width) || 0, h = Number(height) || 0;
        return w && h ? (w > h ? 'landscape' : 'portrait') : null;
    }
    function sourceOf(info) {
        const i = info || {};
        const method = String(i.method || 'browser').toLowerCase();
        if (method && method !== 'browser' && method !== 'webrtc') return 'app';
        if (i.screenShare) return 'screen';
        if (i.micOnly || i.browserMode === 'mic_only') return 'audio';
        if (i.browserMode === 'screen') return 'screen';
        return 'camera';
    }
    /** 'wifi' | 'mobile' | 'other' | 'unknown' from what the browser reports (connection.type). */
    function networkKind(nav) {
        const c = nav && (nav.connection || (nav.navigator && nav.navigator.connection));
        if (!c) return 'unknown';
        const t = String(c.type || '').toLowerCase();
        if (t === 'wifi' || t === 'ethernet') return 'wifi';
        if (/cellular|mobile/.test(t)) return 'mobile';
        if (t) return 'other';
        return 'unknown';
    }
    function create({ limitMs = 1000, now = () => Date.now(), post = () => {} } = {}) {
        let state = null;
        let dropNet = null;
        const lastSent = new Map();
        const stamp = () => new Date(now()).toISOString();
        function emit(ev) {
            const at = now();
            const prev = lastSent.get(ev.kind);
            if (prev != null && at - prev < limitMs) return null;
            lastSent.set(ev.kind, at);
            const out = { ...ev, timestamp: stamp() };
            try { post(out); } catch { /* a report never stops the stream */ }
            return out;
        }
        function norm(info) {
            const v = info || {};
            return {
                device: ['desktop', 'phone', 'tablet'].includes(v.device) ? v.device : null,
                orientation: ['portrait', 'landscape'].includes(v.orientation) ? v.orientation : null,
                source: ['camera', 'screen', 'audio', 'app'].includes(v.source) ? v.source : null,
                network: ['wifi', 'mobile', 'other', 'unknown'].includes(v.network) ? v.network : 'unknown',
            };
        }
        function init(info) { state = norm(info); dropNet = null; lastSent.clear(); return state; }
        function observe(info) {
            const next = norm(info);
            if (!state) { state = next; return null; }
            const cur = state;
            let out = null;
            if (next.device && cur.device && next.device !== cur.device) {
                out = emit({ kind: 'device', from_device: cur.device, device: next.device, ...(next.orientation ? { orientation: next.orientation } : {}), ...(next.network !== 'unknown' ? { network: next.network } : {}) });
                cur.device = next.device;
                if (next.orientation) cur.orientation = next.orientation;
            }
            if (next.orientation && cur.orientation && next.orientation !== cur.orientation) {
                const ev = emit({ kind: 'orientation', orientation: next.orientation });
                cur.orientation = next.orientation;
                if (!out) out = ev;
            }
            if (next.source && cur.source && next.source !== cur.source) {
                const ev = emit({ kind: 'source', from_source: cur.source, to_source: next.source });
                cur.source = next.source;
                if (!out) out = ev;
            }
            if (next.network && cur.network && next.network !== cur.network) {
                if (next.network !== 'unknown') {
                    const ev = emit({ kind: 'network', from_network: cur.network, network: next.network });
                    if (!out) out = ev;
                } else {
                    cur.network = 'unknown';
                }
                cur.network = next.network;
            }
            if (next.device && !cur.device) cur.device = next.device;
            if (next.orientation && !cur.orientation) cur.orientation = next.orientation;
            if (next.source && !cur.source) cur.source = next.source;
            return out;
        }
        /** The stream dropped now: remember the network it was on for the reconnect card/summary. */
        function dropped() { dropNet = state ? state.network : 'unknown'; }
        function reconnect(gapMs) {
            const s = Math.max(1, Math.round(Number(gapMs) / 1000));
            if (!Number.isFinite(s) || s < 1) return null;
            const net = dropNet || (state && state.network) || 'unknown';
            dropNet = null;
            return emit({ kind: 'reconnect', gap_s: Math.min(86400, s), ...(net !== 'unknown' ? { network: net } : {}) });
        }
        return { init, observe, dropped, reconnect, snapshot: () => (state ? { ...state } : null) };
    }

    /** Render the after-stream health summary into `el` (DOM nodes, textContent only). */
    function renderSummary(el, summary) {
        if (!el) return false;
        el.replaceChildren();
        if (!summary || !summary.has_data || !Array.isArray(summary.lines) || !summary.lines.length) {
            el.hidden = true;
            return false;
        }
        const make = (tag, cls, text) => {
            const n = document.createElement(tag);
            if (cls) n.className = cls;
            if (text != null) n.textContent = String(text);
            return n;
        };
        const card = make('div', 'bc-health-card');
        const head = make('div', 'bc-health-head');
        head.append(make('span', 'bc-health-dot'), make('b', 'bc-health-title', 'Stream health'), make('span', 'bc-health-sub', 'Last stream in plain words'));
        const list = make('ul', 'bc-health-lines');
        list.setAttribute('aria-label', 'Stream health summary');
        for (const line of summary.lines.slice(0, 5)) {
            if (typeof line === 'string' && line.trim()) list.appendChild(make('li', 'bc-health-line', line));
        }
        card.append(head, list);
        if (summary.tip) {
            const tip = make('p', 'bc-health-tip');
            const icon = document.createElement('i');
            icon.className = 'ovk-i'; icon.setAttribute('data-ov-icon', 'spark'); icon.setAttribute('aria-hidden', 'true');
            tip.append(icon, make('span', 'bc-health-tip-t', summary.tip));
            card.appendChild(tip);
        }
        el.appendChild(card);
        el.hidden = false;
        return true;
    }
    return { deviceClass, orientationOf, sourceOf, networkKind, create, renderSummary };
});
