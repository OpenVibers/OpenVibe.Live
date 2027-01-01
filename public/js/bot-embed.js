/*
   OpenVibe.Live — a channel's OpenVibe.Bot robot panel (roadmap T15 R9). The channel JSON carries
   `bot_embed: { enabled, robot_id, url }` only with LIVE_BOT_EMBED on (server/bot/embed.js); app-channel.js
   loads this file (feature "botEmbed") only when that url is set, so with the flag off nothing here runs.

     iframeAttrs(botEmbed)       → the iframe's attributes, or null unless url is https (or http://localhost)
                                   and ends in /embed
     mount(container, botEmbed)  → puts one iframe in container and unhides its section; removes it and hides
                                   the section when there is nothing to show. Same url twice keeps the frame
                                   (an operator's session survives a channel refresh).
     listen({ frame, botEmbed, requestTicket, onRefused })  → stop(): answers the framed panel (OpenVibe.Bot
                                   public/panel.js and refused.js), only from that frame and Bot's origin, for
                                   this robot only:
                                     ov-bot-ticket-request → await requestTicket() ({ ticket } or { message }) →
                                       ov-bot-ticket { ticket } or ov-bot-ticket-none { message }: Drive without a
                                       popup or a second sign-in on openvibe.bot
                                     ov-bot-embed-refused  → onRefused(): the owner has not turned the panel on
                                     ov-bot-controls       → while the panel drives ({ active, keys, pad }), the keys
                                       it named and this page's gamepad go to it (ov-bot-key, ov-bot-pad) when the
                                       person is on the page and not in the frame: WASD and a controller drive from
                                       the stream page. Never a key typed into chat or a field, never with Ctrl/Alt/⌘.
                                     ov-bot-keys           → onKeys(px): its stage game takes keys ({ keys, height });
                                       a phone held upright gives them a strip under the picture (0: none)

   The stage's Viewer Deck (12-04: a `deck` stage element): ov-bot-deck-want → this page's deck (viewer-deck.js
   OVViewerDeck.snapshot(): the words each button says for this viewer) as ov-bot-deck { deck }, again on every
   ov-viewer-deck; ov-bot-deck-press { id } → OVViewerDeck.press(id), as if tapped under the stream (every check is the
   server's), at most one press every 400 ms from the frame.

   It also hands the panel the page's look and follows its height: ov-bot-theme { tokens } from this page's computed
   style on the frame's load and on ov:theme/ov:display (openvibe-shared/theme-loader.js); ov-bot-size { height } from
   the panel sets the frame between 160 and 720 px and stops the hand resize.

   Plain script for the browser (window.BotEmbed) and require() for the tests.
*/
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.BotEmbed = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms';

    // 'activity': the robot's live activity feed alone (the Activity tab, 12-05); 'panel-tabbed': the panel without it.
    const PANEL_MODES = ['panel', 'overlay', 'compact', 'controllers', 'activity', 'panel-tabbed'];
    // 12-01, the owner: the row and the panel are one; pop-out and hide are icons. A stored 'compact' (the old row)
    // opens as the panel.
    const LEGACY_VIEWS = { compact: 'panel' };
    // Where a viewer puts the controls: over the video, a row under it (Bot's compact view), the full panel, or hidden.
    // 'window' (ask 356, 2026-11-11: "can be popped out … and resized"): the full panel in the shared window (ov-window.js).
    // 'controllers': the Controllers tab, setting up a gamepad, flight stick or other device (OpenVibe.Bot ?mode=controllers).
    const VIEW_MODES = ['overlay', 'panel', 'controllers', 'window', 'hidden'];
    const CHOICE_KEY = 'ov:live:bot-controls';

    function embedSrc(botEmbed, mode = null) {
        if (!botEmbed || typeof botEmbed.url !== 'string' || !botEmbed.url) return null;
        let u;
        try { u = new URL(botEmbed.url); } catch { return null; }
        if (u.username || u.password) return null;
        const local = u.hostname === 'localhost' || u.hostname.endsWith('.localhost');
        if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
        if (!/\/embed$/.test(u.pathname)) return null;
        if (mode != null) {
            if (!PANEL_MODES.includes(mode)) return null;
            u.searchParams.set('mode', mode);
        }
        // This page already plays the robot's stream: the framed panel draws no second video (OpenVibe.Bot ?video=0).
        u.searchParams.set('video', '0');
        return u.href;
    }

    function iframeAttrs(botEmbed, { mode = null } = {}) {
        const src = embedSrc(botEmbed, mode);
        if (!src) return null;
        return {
            src,
            title: 'Robot control panel',
            loading: 'lazy',
            referrerpolicy: 'strict-origin-when-cross-origin',
            allow: 'gamepad',
            sandbox: SANDBOX,
        };
    }

    function sectionOf(container) {
        return (container.closest && container.closest('section')) || container.parentNode || null;
    }

    function mount(container, botEmbed, { mode = null, toggleSection = true } = {}) {
        if (!container) return null;
        const section = toggleSection ? sectionOf(container) : null;
        const attrs = iframeAttrs(botEmbed, { mode });
        if (!attrs) {
            container.replaceChildren();
            if (section) section.hidden = true;
            return null;
        }
        const current = container.firstChild;
        if (current && current.tagName === 'IFRAME' && current.getAttribute('src') === attrs.src) {
            if (section) section.hidden = false;
            return current;
        }
        const frame = container.ownerDocument.createElement('iframe');
        for (const [k, v] of Object.entries(attrs)) frame.setAttribute(k, v);
        container.replaceChildren(frame);
        if (section) section.hidden = false;
        return frame;
    }

    // ── The viewer's choice, per channel and robot ────────────────────────────────────────────────────
    // No account is needed: localStorage only. A stored valid choice beats the streamer's default; without one
    // the channel's `bot_embed.controls_mode` decides, and 'panel' is the old behaviour.
    function choiceKey(channel, robotId) {
        return `${CHOICE_KEY}:${String(channel || '')}:${String(robotId || '')}`;
    }
    function validView(mode) {
        const m = LEGACY_VIEWS[mode] || mode;
        return VIEW_MODES.includes(m) ? m : null;
    }
    // The streamer's default, except that on a phone held upright the full panel starts on the video (ask 353,
    // 2026-11-11: the panel under the player took the whole screen and the chat could not be reached; Maticus, 11-10:
    // the stick and the head slider over the stream "would be great for phone"). A streamer's row stays a row.
    function defaultMode(botEmbed, { phone = false } = {}) {
        const m = botEmbed && botEmbed.controls_mode;
        if (m === 'overlay') return m;
        if (m === 'compact') return 'panel';
        return phone ? 'overlay' : 'panel';
    }
    function effectiveMode(botEmbed, stored, opts) {
        const v = validView(stored);
        // A phone has no floating windows: its full panel is the Robot tab.
        if (v === 'window' && opts && opts.phone) return 'panel';
        return v || defaultMode(botEmbed, opts);
    }
    function readChoice(win, channel, robotId) {
        try {
            const s = win && win.localStorage;
            return s ? validView(s.getItem(choiceKey(channel, robotId))) : null;
        } catch { return null; }
    }
    function writeChoice(win, channel, robotId, mode) {
        if (!validView(mode)) return false;
        try {
            const s = win && win.localStorage;
            if (!s) return false;
            s.setItem(choiceKey(channel, robotId), mode);
            return true;
        } catch { return false; }
    }

    // A visit's offline presentation is independent of the saved control placement. Unknown is not offline.
    const OFFLINE_GRACE_MS = 10 * 60 * 1000;
    function createAvailability({ now = Date.now, setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout, onChange = () => {} } = {}) {
        let online = null, collapsed = false, manual = null, forcePanel = false, lastOnlineAt = null;
        let offlineSince = null, timer = null, stopped = false;
        const state = () => ({ online, collapsed, forcePanel, lastOnlineAt });
        const stopTimer = () => { if (timer !== null) cancel(timer); timer = null; };
        const changed = (before) => { if (before.online !== online || before.collapsed !== collapsed || before.forcePanel !== forcePanel) onChange(before, state()); };
        function schedule() {
            if (timer !== null || manual || online !== false || offlineSince === null) return;
            timer = later(() => {
                timer = null;
                if (stopped || manual || online !== false) return;
                const before = state(); collapsed = true; changed(before);
            }, Math.max(0, offlineSince + OFFLINE_GRACE_MS - now()));
        }
        function update(value) {
            if (stopped || typeof value !== 'boolean') return;
            const before = state(); online = value;
            if (value) {
                lastOnlineAt = now(); offlineSince = null; stopTimer();
                if (!manual) collapsed = false;
            } else if (manual) {
                // The existing hide/placement controls and the row toggle both express a choice for this visit.
                collapsed = manual === 'closed';
            } else if (lastOnlineAt === null) {
                collapsed = true;
            } else {
                if (offlineSince === null) offlineSince = now();
                if (!collapsed) schedule();
            }
            changed(before);
        }
        function unavailable({ refused = false } = {}) {
            if (stopped) return;
            const before = state(); online = null; offlineSince = null; stopTimer();
            // A refused public watch must not leave the robot's last public status visible.
            if (refused) { collapsed = false; forcePanel = false; lastOnlineAt = null; }
            changed(before);
        }
        function select(mode) {
            if (stopped) return;
            manual = mode === 'hidden' ? 'closed' : 'open';
            forcePanel = false; collapsed = manual === 'closed' && online === false; stopTimer();
        }
        function toggle(open = collapsed) {
            if (stopped) return;
            const before = state(); collapsed = !open; manual = collapsed ? 'closed' : 'open'; forcePanel = !collapsed;
            stopTimer(); changed(before);
        }
        return { state, update, unavailable, select, toggle, stop() { stopped = true; stopTimer(); } };
    }

    // Bot's public embed already watches this same read-only status feed. The framed panel does not post its
    // online flag to the parent today. Keep only the Boolean for this bound robot; no ticket, controls or telemetry.
    function watchStatus(botEmbed, { win = typeof window !== 'undefined' ? window : null, onStatus = () => {}, onUnavailable = () => {} } = {}) {
        const src = embedSrc(botEmbed), id = botEmbed && botEmbed.robot_id;
        if (!src || typeof id !== 'string' || !win || typeof win.WebSocket !== 'function') return () => {};
        const url = new URL(src);
        if (url.pathname !== `/panel/${encodeURIComponent(id)}/embed`) return () => {};
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.pathname = '/watch'; url.search = ''; url.hash = '';
        let socket = null, timer = null, stopped = false, tries = 0;
        const connect = () => {
            if (stopped) return;
            let ws;
            try { ws = new win.WebSocket(url.href); } catch { onUnavailable(); return; }
            socket = ws;
            ws.onopen = () => { if (!stopped && socket === ws) ws.send(JSON.stringify({ v: 1, type: 'join', robot_id: id })); };
            ws.onmessage = (event) => {
                if (stopped || socket !== ws || typeof event.data !== 'string' || event.data.length > 262144) return;
                let msg; try { msg = JSON.parse(event.data); } catch { return; }
                if (!msg) return;
                if (msg.type === 'error' && (msg.code === 'bot.not_an_operator' || msg.code === 'bot.robot_not_found')) {
                    stop(); onUnavailable({ refused: true }); return;
                }
                const s = msg.state;
                if ((msg.type !== 'joined' && msg.type !== 'robot_state') || !s || s.robot_id !== id || typeof s.online !== 'boolean') return;
                tries = 0; onStatus(s.online);
            };
            ws.onclose = (event) => {
                if (socket !== ws || stopped) return;
                socket = null;
                if (event && event.code === 4003) { stop(); onUnavailable({ refused: true }); return; }
                onUnavailable();
                timer = win.setTimeout(() => { timer = null; connect(); }, Math.min(30000, 1000 * 2 ** Math.min(5, tries++)));
            };
            ws.onerror = () => { if (!stopped && socket === ws) onUnavailable(); };
        };
        function stop() {
            stopped = true;
            if (timer !== null) win.clearTimeout(timer);
            timer = null;
            const ws = socket; socket = null;
            if (ws) { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; try { ws.close(); } catch { /* closed */ } }
        }
        connect();
        return stop;
    }

    /** The control rectangles from ov-bot-size.hit → a clip-path path, or null when there is nothing usable. */
    function clipPathFor(hit) {
        if (!Array.isArray(hit)) return null;
        const rects = hit.filter((r) => r && [r.x, r.y, r.w, r.h].every((n) => Number.isFinite(Number(n))) && Number(r.w) > 0 && Number(r.h) > 0)
            .slice(0, 12)
            .map((r) => ({ x: Math.max(0, Number(r.x)), y: Math.max(0, Number(r.y)), w: Number(r.w), h: Number(r.h) }));
        if (!rects.length) return null;
        const path = rects.map((r) => `M${Math.round(r.x)} ${Math.round(r.y)} H${Math.round(r.x + r.w)} V${Math.round(r.y + r.h)} H${Math.round(r.x)} Z`).join(' ');
        return `path("${path}")`;
    }
    function applyClip(frame, message) {
        try {
            if (!frame || !frame.style) return;
            const overlay = message && message.mode === 'overlay';
            // An explicit empty list is a zero-area overlay, not a request to remove clipping.
            const path = overlay && Array.isArray(message.hit) && !message.hit.length
                ? 'path("M0 0 Z")' : overlay ? clipPathFor(message.hit) : null;
            frame.style.clipPath = path || '';
        } catch { /* a fake frame in the tests */ }
    }

    /** Ask the frame to switch view; it reloads itself in that view (its controls come from the robot's profile). */
    function setMode(frame, botEmbed, mode) {
        const src = embedSrc(botEmbed, mode);
        if (!frame || !src || !frame.contentWindow) return false;
        try {
            frame.contentWindow.postMessage({ type: 'ov-bot-mode', robot_id: botEmbed.robot_id, mode }, new URL(src).origin);
            return true;
        } catch { return false; }
    }

    /**
     * Where along one axis object-position puts the picture: `free` is the box's size less the picture's (negative when
     * the picture overflows), `start`/`end` the axis's keywords, `spec` that axis's tokens (a keyword, an offset, or a
     * keyword and its offset). Centred when the value cannot be read.
     */
    function positionOffset(spec, free, start, end) {
        // A length, a percentage, or the calc() of their sum a browser computes an edge offset to: Chrome reports
        // `right 10px bottom 20px` as `calc(100% - 10px) calc(100% - 20px)`.
        const NUM = '(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?';
        const one = new RegExp(`^([+-]?${NUM})(%|px)?$`);
        const term = new RegExp(`\\s*([+-])?\\s*([+-]?${NUM})(%|px)\\s*`, 'y');
        const len = (t) => {
            const m = one.exec(t || '');
            if (m) {
                const n = Number(m[1]);
                return m[2] === '%' ? free * n / 100 : (m[2] === 'px' || n === 0 ? n : null);
            }
            const c = /^calc\((.*)\)$/.exec(t || '');
            if (!c) return null;
            let sum = 0;
            term.lastIndex = 0;
            for (let first = true; term.lastIndex < c[1].length; first = false) {
                const at = term.lastIndex;
                const p = term.exec(c[1]);
                if (!p || p.index !== at || (!first && !p[1])) return null;
                const n = Number(p[2]) * (p[1] === '-' ? -1 : 1);
                sum += p[3] === '%' ? free * n / 100 : n;
            }
            return Number.isFinite(sum) ? sum : null;
        };
        if (!spec.length) return free / 2;
        if (spec.length === 1) {
            if (spec[0] === start) return 0;
            if (spec[0] === end) return free;
            if (spec[0] === 'center') return free / 2;
            const v = len(spec[0]);
            return v === null ? free / 2 : v;
        }
        const v = len(spec[1]);
        if (v === null) return free / 2;
        if (spec[0] === start) return v;
        if (spec[0] === end) return free - v;
        return free / 2;
    }

    /**
     * object-position as left and top offsets of the picture in its box (12-22, plan 84: a page that pins the picture to an
     * edge). The computed value: one or two keywords or lengths, edge-and-offset pairs, or the calc() of a percentage and px
     * Chrome computes an edge offset to; anything else falls back to the centre.
     */
    function objectPosition(pos, freeX, freeY) {
        // Split at spaces outside parentheses, so a calc() stays one token.
        const tokens = [];
        let depth = 0, cur = '';
        for (const ch of String(pos || '').trim().toLowerCase()) {
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
            if (/\s/.test(ch) && depth === 0) { if (cur) tokens.push(cur); cur = ''; } else cur += ch;
        }
        if (cur) tokens.push(cur);
        if (!tokens.length || tokens.length > 4 || depth !== 0) return { x: freeX / 2, y: freeY / 2 };
        const isY = (t) => t === 'top' || t === 'bottom';
        const isX = (t) => t === 'left' || t === 'right';
        let xs, ys;
        if (tokens.length === 1) {
            if (isY(tokens[0])) { xs = []; ys = tokens; } else { xs = tokens; ys = []; }
        } else if (tokens.length === 2) {
            if (isY(tokens[0]) || isX(tokens[1])) { xs = [tokens[1]]; ys = [tokens[0]]; } else { xs = [tokens[0]]; ys = [tokens[1]]; }
        } else {
            // Three or four: each edge keyword takes the offset after it, if one follows.
            const groups = [];
            for (const t of tokens) {
                if (/^[a-z]+$/.test(t)) groups.push([t]);
                else if (groups.length && groups[groups.length - 1].length === 1) groups[groups.length - 1].push(t);
                else return { x: freeX / 2, y: freeY / 2 };
            }
            if (groups.length !== 2) return { x: freeX / 2, y: freeY / 2 };
            if (isY(groups[0][0]) || isX(groups[1][0])) groups.reverse();
            [xs, ys] = groups;
        }
        return { x: positionOffset(xs, freeX, 'left', 'right'), y: positionOffset(ys, freeY, 'top', 'bottom') };
    }

    /**
     * Where the picture is drawn inside the frame (12-12, Maticus: on a PC the stage "hugs the top but stops short of the
     * sides and bottom"): the video element's box, the picture in it by its object-fit (contain letterboxes; cover fills the
     * box and crops the rest; fill stretches; none keeps the stream's own pixels; scale-down is the smaller of none and
     * contain) placed by its object-position, as a rect in the frame's own coordinates, clipped to the video's box and to the
     * frame. null when there is nothing to measure.
     */
    function drawnRect(vr, fr, natW, natH, fit, pos) {
        if (!vr || !fr || !(natW > 0) || !(natH > 0) || !(vr.width > 0) || !(vr.height > 0)) return null;
        let w = vr.width, h = vr.height;
        if (fit !== 'fill') {
            const contain = Math.min(vr.width / natW, vr.height / natH);
            const s = fit === 'cover' ? Math.max(vr.width / natW, vr.height / natH)
                : fit === 'none' ? 1
                    : fit === 'scale-down' ? Math.min(1, contain)
                        : contain;
            w = natW * s; h = natH * s;
        }
        const at = objectPosition(pos, vr.width - w, vr.height - h);
        const x = vr.left + at.x, y = vr.top + at.y;
        const x0 = Math.max(x, vr.left, fr.left), y0 = Math.max(y, vr.top, fr.top);
        const x1 = Math.min(x + w, vr.left + vr.width, fr.left + fr.width), y1 = Math.min(y + h, vr.top + vr.height, fr.top + fr.height);
        if (x1 - x0 < 8 || y1 - y0 < 8) return null;
        return { x: Math.round(x0 - fr.left), y: Math.round(y0 - fr.top), w: Math.round(x1 - x0), h: Math.round(y1 - y0) };
    }

    /**
     * The element that shows the stream's picture (12-23, plan 84: a JSMPEG stream told the stage nothing while live, and
     * the drawn rect only once a viewer rewound to the recording): the <video> while it has a picture (WebRTC, HLS, FLV,
     * and every recording the DVR plays), else the JSMPEG canvas while it is shown and its decoder has sized it (a canvas
     * no decoder sized is the browser's empty 300x150, not the stream). The same choice as player-shape.js's.
     */
    function shownPicture(video, canvas) {
        if (video && Number(video.videoWidth) > 0) return video;
        if (!canvas || (canvas.style && canvas.style.display === 'none')) return video || null;
        const sized = typeof canvas.hasAttribute === 'function' && canvas.hasAttribute('width') && canvas.hasAttribute('height');
        return sized && Number(canvas.width) > 0 && Number(canvas.height) > 0 ? canvas : video || null;
    }

    /** Tell the frame the pointer is moving on the page (the overlay wakes from its idle fade). */
    function notifyActivity(frame, botEmbed) {
        const src = embedSrc(botEmbed);
        if (!frame || !src || !frame.contentWindow) return false;
        try {
            frame.contentWindow.postMessage({ type: 'ov-bot-activity', robot_id: botEmbed.robot_id }, new URL(src).origin);
            return true;
        } catch { return false; }
    }

    // The panel takes the page's colours (OpenVibe.Bot public/embed-frame.js): these tokens, read from the page's
    // computed style. Plain colours only on the Bot side; --color-scheme is 'dark' or 'light'.
    const THEME_TOKENS = ['--bg-primary', '--bg-card', '--text-primary', '--text-secondary', '--accent', '--accent-strong', '--on-accent-strong', '--border'];
    const MIN_HEIGHT = 160;
    const COMPACT_MIN = 96;
    const MAX_HEIGHT = 720;

    function pageTheme(win) {
        try {
            const doc = win.document;
            const cs = win.getComputedStyle ? win.getComputedStyle(doc.documentElement) : null;
            if (!cs) return null;
            const tokens = {};
            for (const name of THEME_TOKENS) {
                const value = String(cs.getPropertyValue(name) || '').trim();
                if (value) tokens[name] = value;
            }
            let scheme = String(cs.getPropertyValue('--color-scheme') || '').trim();
            const root = doc.documentElement;
            if (scheme !== 'dark' && scheme !== 'light' && root && typeof root.getAttribute === 'function') scheme = root.getAttribute('data-theme-mode');
            if (scheme !== 'dark' && scheme !== 'light') {
                scheme = win.matchMedia && win.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
            }
            tokens['--color-scheme'] = scheme;
            return tokens;
        } catch { return null; }
    }

    // Ordinary player controls in the overlay's own CSS pixels. The old bottom strip remains unchanged.
    // Clip to the frame, and round outwards so a fractional edge doesn't leave a visible strip unaccounted for.
    function safeAreaSender({ frame, player, win, bottom, send }) {
        let last = null;
        function boxes() {
            if (!player || !frame || !frame.getBoundingClientRect) return [];
            const f = frame.getBoundingClientRect();
            const out = [];
            for (const [kind, selector] of [['sound', '.unmute-overlay .unmute-pill, .muted-hint'], ['pip', '.ov-pip:not(.is-tucked), .ov-pip.is-tucked .ov-pip-tab, .ov-player-pip']]) {
                for (const el of player.querySelectorAll(selector)) {
                    let hidden = false;
                    for (let node = el; node && node !== player.parentElement; node = node.parentElement) {
                        const css = win && win.getComputedStyle ? win.getComputedStyle(node) : null;
                        if (node.hidden || (css && (css.display === 'none' || css.visibility === 'hidden' || css.visibility === 'collapse' || css.opacity === '0'))) { hidden = true; break; }
                    }
                    if (hidden) continue;
                    const r = el.getBoundingClientRect();
                    const l = Math.max(r.left, f.left), t = Math.max(r.top, f.top);
                    const right = Math.min(r.right, f.right), down = Math.min(r.bottom, f.bottom);
                    if (!(right > l && down > t)) continue;
                    const x = Math.floor(l - f.left), y = Math.floor(t - f.top);
                    out.push({ kind, x, y, w: Math.ceil(right - f.left) - x, h: Math.ceil(down - f.top) - y });
                }
            }
            return out;
        }
        return {
            reset() { last = null; },
            send() {
                if (typeof bottom !== 'function' && !player) return;
                const px = typeof bottom === 'function' ? Math.max(0, Math.round(Number(bottom()) || 0)) : 0;
                const data = { type: 'ov-bot-safe', bottom: px, boxes: boxes() };
                const key = JSON.stringify(data);
                if (key === last) return;
                last = key;
                send(data);
            },
        };
    }

    // ── A stage game's keys under the picture (the owner, 12-31: "controllable keys … like arrow keys") ───────────────
    // A game that takes keys (OpenVibe.Bot meta.input.keys) draws them at the frame's foot. On a phone held upright the
    // picture is about 219 px high and the keys would cover it, so the page gives them a strip of their own under it:
    // ov-bot-keys { keys, height } from the frame (height: what its keys need; KEYS_ROOM when it says none). The answer
    // is kept per robot, so the next visit holds the strip before the frame has loaded; a game without keys forgets it.
    const KEYS_KEY = 'ov:live:bot-keys';
    const KEYS_ROOM = 190, KEYS_MIN = 120, KEYS_MAX = 320;
    const KEYS_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
    /** ov-bot-keys → the strip's height in px, 0 for none. */
    function keysRoom(d) {
        if (!d || d.keys !== true) return 0;
        const h = Number(d.height);
        return Number.isFinite(h) && h > 0 ? Math.max(KEYS_MIN, Math.min(KEYS_MAX, Math.round(h))) : KEYS_ROOM;
    }
    function readKeys(win, robotId, now = Date.now()) {
        try {
            const s = win && win.localStorage;
            if (!s || typeof robotId !== 'string' || !robotId) return 0;
            const v = JSON.parse(s.getItem(`${KEYS_KEY}:${robotId}`) || 'null');
            return v && now - Number(v.at) < KEYS_KEEP_MS ? keysRoom({ keys: true, height: v.h }) : 0;
        } catch { return 0; }
    }
    function writeKeys(win, robotId, room, now = Date.now()) {
        try {
            const s = win && win.localStorage;
            if (!s || typeof robotId !== 'string' || !robotId) return;
            if (room > 0) s.setItem(`${KEYS_KEY}:${robotId}`, JSON.stringify({ h: room, at: now }));
            else s.removeItem(`${KEYS_KEY}:${robotId}`);
        } catch { /* storage off: this visit only */ }
    }

    function listen({ frame, botEmbed, requestTicket, onRefused = () => {}, onOpenPanel = () => {}, onFocusPlayer = () => {}, onSize = null, onStage = () => {}, onIdle = () => {}, onKeys = null, safeBottom = null, video = null, canvas = null, win = typeof window !== 'undefined' ? window : null }) {
        const src = embedSrc(botEmbed);
        if (!frame || !src || !win || typeof requestTicket !== 'function') return () => {};
        const origin = new URL(src).origin;
        const robotId = botEmbed.robot_id;
        let asking = false;
        const reply = (msg) => {
            try { if (frame.contentWindow) frame.contentWindow.postMessage(Object.assign({ robot_id: robotId }, msg), origin); } catch { /* the frame went away */ }
        };
        // The panel's height: it measures its content (a ResizeObserver on its end, at most 5×/s) and the page sets
        // the card around the frame to it, between MIN_HEIGHT and MAX_HEIGHT. Once it has spoken the card is no
        // longer hand-resizable (#ch-bot-container's resize handle in public/css/features/channel.css).
        const setHeight = (value, mode) => {
            const height = Number(value);
            if (!Number.isFinite(height) || height <= 0) return;
            // The row (Bot's compact view) is about 120 px: it keeps its own height, the panel at least MIN_HEIGHT.
            const clamped = Math.max(mode === 'compact' ? COMPACT_MIN : MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(height)));
            try {
                // In a window the window's size is the frame's: the panel scrolls inside it.
                if (typeof frame.closest === 'function' && frame.closest('.ovw')) return;
                const card = typeof frame.closest === 'function' ? frame.closest('#ch-bot-container') : null;
                const host = card || frame;
                host.style.height = `${clamped}px`;
                host.style.resize = 'none';
                if (card) frame.style.height = '100%';   // the card grows; the frame fills it (channel.css)
            } catch { /* a fake frame in the tests */ }
        };
        // The page's theme, now (a kept frame) and again when the shared loader repaints one: ov:theme on first apply
        // and every change, ov:display when comfort/OLED settings change the tokens under it. Bot's loader has no
        // openvibe-theme-changed; ov:theme is its real event (openvibe-shared/theme-loader.js).
        const sendTheme = () => {
            const tokens = pageTheme(win);
            if (!tokens) return;
            try { if (frame.contentWindow) frame.contentWindow.postMessage({ type: 'ov-bot-theme', robot_id: robotId, tokens }, origin); } catch { /* the frame went away */ }
        };
        const onTheme = () => sendTheme();
        const onLoad = () => sendTheme();
        sendTheme();
        if (typeof frame.addEventListener === 'function') frame.addEventListener('load', onLoad);
        if (typeof win.addEventListener === 'function') {
            win.addEventListener('ov:theme', onTheme);
            win.addEventListener('ov:display', onTheme);
        }

        // The page's keyboard and gamepad while the panel drives (Maticus, 2026-10-27: "WASD keyboard AND game controller"
        // on the stream page). The panel says which keys its controls take; only those are sent and kept from the
        // page's own shortcuts (the player's arrows and Space), and only until it says it stopped.
        let controls = null;          // { keys, lower, pad } while the panel drives
        const held = new Set();       // codes sent down and not yet up
        let padLoop = 0, padLast = 0, padAt = 0, padSent = '';
        const typing = (t) => !!t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') || t.isContentEditable === true);
        const wanted = (e) => controls.keys.has(e.code) || (typeof e.key === 'string' && controls.lower.has(e.key.toLowerCase()));
        const onKeyDown = (e) => {
            if (!controls || typing(e.target) || e.ctrlKey || e.metaKey || e.altKey || !wanted(e)) return;
            e.preventDefault(); e.stopPropagation();
            held.add(e.code);
            reply({ type: 'ov-bot-key', code: e.code, key: e.key, down: true, repeat: e.repeat === true });
        };
        const onKeyUp = (e) => {
            if (!held.has(e.code)) return;
            held.delete(e.code);
            e.preventDefault(); e.stopPropagation();
            reply({ type: 'ov-bot-key', code: e.code, key: e.key, down: false });
        };
        const releaseKeys = () => { for (const code of held) reply({ type: 'ov-bot-key', code, key: '', down: false }); held.clear(); };
        const onHidden = () => { if (win.document && win.document.hidden) releaseKeys(); };
        const connected = () => [...((win.navigator && win.navigator.getGamepads && win.navigator.getGamepads()) || [])].filter((g) => g && g.connected);
        // About 30 states a second while they change, one every 200 ms while they do not (the panel lets go after 500 ms
        // without one), and none while this window is not the one in front.
        const padTick = () => {
            padLoop = 0;
            if (!controls || !controls.pad) return;
            const g = connected()[0];
            if (!g) return;                       // gamepadconnected starts it again
            const now = Date.now();
            if (now - padLast >= 33 && (!win.document || win.document.hasFocus())) {
                padLast = now;
                // The device's name and mapping ride along: the panel reads it through that controller's own setup
                // (OpenVibe.Bot public/controllers.js, the Controllers tab), a flight stick as a flight stick (12-01).
                const state = { id: String(g.id || '').slice(0, 200), mapping: g.mapping === 'standard' ? 'standard' : '',
                    axes: [...g.axes].slice(0, 10).map((v) => Math.round(Number(v) * 1000) / 1000 || 0), buttons: [...g.buttons].slice(0, 20).map((b) => !!(b && b.pressed)) };
                const text = JSON.stringify(state);
                if (text !== padSent || now - padAt >= 200) { reply(Object.assign({ type: 'ov-bot-pad' }, state)); padSent = text; padAt = now; }
            }
            padLoop = win.requestAnimationFrame(padTick);
        };
        const padStart = () => { if (!padLoop && controls && controls.pad && typeof win.requestAnimationFrame === 'function') padLoop = win.requestAnimationFrame(padTick); };
        const deactivate = () => {
            if (!controls) return;
            releaseKeys();
            controls = null;
            win.removeEventListener('keydown', onKeyDown, true);
            win.removeEventListener('keyup', onKeyUp, true);
            win.removeEventListener('blur', releaseKeys);
            win.removeEventListener('gamepadconnected', padStart);
            if (win.document && win.document.removeEventListener) win.document.removeEventListener('visibilitychange', onHidden);
            if (padLoop && typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(padLoop);
            padLoop = 0; padSent = '';
        };
        const setControls = (d) => {
            const keys = (Array.isArray(d.keys) ? d.keys : []).filter((k) => typeof k === 'string' && k && k.length <= 40).slice(0, 64);
            if (d.active !== true || !keys.length) return deactivate();
            const fresh = !controls;
            controls = { keys: new Set(keys), lower: new Set(keys.map((k) => k.toLowerCase())), pad: d.pad === true };
            for (const code of [...held]) if (!controls.keys.has(code)) { held.delete(code); reply({ type: 'ov-bot-key', code, key: '', down: false }); }
            if (fresh) {
                win.addEventListener('keydown', onKeyDown, true);
                win.addEventListener('keyup', onKeyUp, true);
                win.addEventListener('blur', releaseKeys);
                win.addEventListener('gamepadconnected', padStart);
                if (win.document && win.document.addEventListener) win.document.addEventListener('visibilitychange', onHidden);
            }
            padStart();
        };
        // The stage's Viewer Deck: once the frame asks, it gets this page's deck and every change to it.
        let deckWanted = false;
        let deckSent = '';
        let deckPressAt = 0;
        const sendDeck = () => {
            if (!deckWanted) return;
            const D = win.OVViewerDeck;
            const deck = D && typeof D.snapshot === 'function' ? D.snapshot() : null;
            const text = JSON.stringify(deck);
            if (text === deckSent) return;
            deckSent = text;
            reply({ type: 'ov-bot-deck', deck });
        };
        const onDeck = () => sendDeck();
        const onMessage = async (e) => {
            if (e.origin !== origin || !frame.contentWindow || e.source !== frame.contentWindow) return;
            const d = e.data || {};
            // The panel's size is about this frame, not about driving: accept it with or without the id, but never
            // for another robot.
            if (d.type === 'ov-bot-size') {
                if (d.robot_id == null || d.robot_id === robotId) {
                    // An overlay fills the player; its clip keeps the presses outside the controls going through.
                    if (d.mode === 'overlay') applyClip(frame, d);
                    else { applyClip(frame, null); setHeight(d.height, d.mode); }
                    if (typeof onSize === 'function') onSize(d);
                }
                return;
            }
            if (!d || d.robot_id !== robotId) return;
            if (d.type === 'ov-bot-open-panel') { onOpenPanel(); return; }
            if (d.type === 'ov-bot-deck-want') {
                if (!deckWanted) { deckWanted = true; win.addEventListener('ov-viewer-deck', onDeck); }
                deckSent = '';
                sendDeck();
                return;
            }
            if (d.type === 'ov-bot-deck-press') {
                const D = win.OVViewerDeck;
                const now = Date.now();
                if (!D || typeof D.press !== 'function' || typeof d.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(d.id) || now - deckPressAt < 400) return;
                deckPressAt = now;
                D.press(d.id);
                return;
            }
            // The robot's stage has a game (OpenVibe.Bot public/stage-view.js, 12-03): it is played over the video.
            if (d.type === 'ov-bot-stage') { onStage({ game: d.game === true }); return; }
            // Its game takes keys, and how high they stand: a phone gives them a strip under the picture.
            if (d.type === 'ov-bot-keys') { if (typeof onKeys === 'function') onKeys(keysRoom(d)); return; }
            // The stage's chips faded while its player sits still (12-12, plan 10j): the page's own bar fades with them.
            if (d.type === 'ov-bot-idle') { onIdle(d.idle === true); return; }
            if (d.type === 'ov-bot-blur-controls') { onFocusPlayer(); return; }
            if (d.type === 'ov-bot-embed-refused') { onRefused(); return; }
            if (d.type === 'ov-bot-controls') { setControls(d); return; }
            if (d.type !== 'ov-bot-ticket-request' || asking) return;
            asking = true;
            try {
                const out = await requestTicket();
                if (out && typeof out.ticket === 'string') reply({ type: 'ov-bot-ticket', ticket: out.ticket });
                else reply({ type: 'ov-bot-ticket-none', message: String((out && out.message) || 'You cannot drive this robot from here.').slice(0, 200) });
            } catch (err) {
                reply({ type: 'ov-bot-ticket-none', message: String((err && err.message) || 'You cannot drive this robot from here.').slice(0, 200) });
            } finally { asking = false; }
        };
        win.addEventListener('message', onMessage);
        // The stream's own shape (12-03, the stage): the frame over the player lays a game on the video, and a stream that
        // is not 16:9 would put every tap off. Sent when the frame loads and whenever the video's size changes.
        let videoEl = null;
        let canvasEl = null;
        let canvasWatch = null;
        let shapeSent = '';
        const sendShape = () => {
            const v = typeof video === 'function' ? video() : video;
            if (v !== videoEl) {
                if (videoEl && typeof videoEl.removeEventListener === 'function') { videoEl.removeEventListener('loadedmetadata', sendShape); videoEl.removeEventListener('resize', sendShape); videoEl.removeEventListener('transitionend', sendShape); }
                videoEl = v || null;
                // transitionend: a surface is revealed from scale(1.03) (channel.css .is-revealed); its box is measured
                // again once it has settled, not 2 s later.
                if (videoEl && typeof videoEl.addEventListener === 'function') { videoEl.addEventListener('loadedmetadata', sendShape); videoEl.addEventListener('resize', sendShape); videoEl.addEventListener('transitionend', sendShape); }
            }
            // A JSMPEG stream draws its live picture on a canvas (12-23, plan 84): its decoder sets the canvas's size, so a
            // new picture size or the canvas shown again is said at once, as a video's own events do.
            const c = typeof canvas === 'function' ? canvas() : canvas;
            if (c !== canvasEl) {
                if (canvasWatch) { canvasWatch.disconnect(); canvasWatch = null; }
                if (canvasEl && typeof canvasEl.removeEventListener === 'function') canvasEl.removeEventListener('transitionend', sendShape);
                canvasEl = c || null;
                if (canvasEl && typeof canvasEl.addEventListener === 'function') canvasEl.addEventListener('transitionend', sendShape);
                const MO = win.MutationObserver || (typeof MutationObserver === 'function' ? MutationObserver : null);
                if (canvasEl && typeof MO === 'function') {
                    try { canvasWatch = new MO(sendShape); canvasWatch.observe(canvasEl, { attributes: true, attributeFilter: ['width', 'height', 'style'] }); } catch { canvasWatch = null; }
                }
            }
            const el = shownPicture(videoEl, canvasEl);
            const w = !el ? 0 : el === canvasEl ? Number(el.width) : Number(el.videoWidth);
            const h = !el ? 0 : el === canvasEl ? Number(el.height) : Number(el.videoHeight);
            if (!(w > 0 && h > 0)) return;
            // The picture as drawn (12-12): the stage lays its play area on exactly that, not a guess from the shape.
            let rect = null;
            try {
                if (typeof frame.getBoundingClientRect === 'function' && typeof el.getBoundingClientRect === 'function') {
                    const style = typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
                    rect = drawnRect(el.getBoundingClientRect(), frame.getBoundingClientRect(), w, h, style ? style.objectFit : 'contain', style ? style.objectPosition : '');
                }
            } catch { rect = null; }
            const text = `${w}x${h}${rect ? `@${rect.x},${rect.y},${rect.w},${rect.h}` : ''}`;
            if (text === shapeSent) return;
            shapeSent = text;
            reply(Object.assign({ type: 'ov-bot-video', width: w, height: h }, rect ? { rect } : {}));
        };
        // How much of the frame's foot the page's own controls cover (12-12, Maticus: a stage's join card sat under the
        // player's scrub bar): the stage keeps its sheets and chips above it. Sent with the shape, when it changes.
        const safeArea = safeAreaSender({ frame, player: frame.closest ? frame.closest('#video-container') : null, win, bottom: safeBottom, send: reply });
        const sendSafe = () => safeArea.send();
        const shapeLoad = () => { shapeSent = ''; safeArea.reset(); sendShape(); sendSafe(); };
        if ((video || safeBottom) && typeof frame.addEventListener === 'function') frame.addEventListener('load', shapeLoad);
        const shapeTimer = (video || safeBottom) && typeof win.setInterval === 'function' ? win.setInterval(() => { sendShape(); sendSafe(); }, 2000) : 0;   // a new element or a moved control
        if (video) sendShape();
        sendSafe();
        // A new size of the window moves the drawn picture: say it again at once (the interval is the fallback).
        const onWinResize = () => { if (video) sendShape(); sendSafe(); };
        if (typeof win.addEventListener === 'function') win.addEventListener('resize', onWinResize);
        return () => {
            deactivate();
            win.removeEventListener('message', onMessage);
            if (deckWanted) win.removeEventListener('ov-viewer-deck', onDeck);
            if (shapeTimer && typeof win.clearInterval === 'function') win.clearInterval(shapeTimer);
            if (typeof win.removeEventListener === 'function') win.removeEventListener('resize', onWinResize);
            if (typeof frame.removeEventListener === 'function') frame.removeEventListener('load', shapeLoad);
            if (videoEl && typeof videoEl.removeEventListener === 'function') { videoEl.removeEventListener('loadedmetadata', sendShape); videoEl.removeEventListener('resize', sendShape); videoEl.removeEventListener('transitionend', sendShape); }
            if (canvasWatch) { canvasWatch.disconnect(); canvasWatch = null; }
            if (canvasEl && typeof canvasEl.removeEventListener === 'function') canvasEl.removeEventListener('transitionend', sendShape);
            if (typeof frame.removeEventListener === 'function') frame.removeEventListener('load', onLoad);
            if (typeof win.removeEventListener === 'function') {
                win.removeEventListener('ov:theme', onTheme);
                win.removeEventListener('ov:display', onTheme);
            }
        };
    }

    return { keysRoom, readKeys, writeKeys, KEYS_ROOM, createAvailability, watchStatus, OFFLINE_GRACE_MS, drawnRect, shownPicture, safeAreaSender, iframeAttrs, mount, listen, embedSrc, choiceKey, validView, defaultMode, effectiveMode, readChoice, writeChoice, clipPathFor, applyClip, setMode, notifyActivity, VIEW_MODES, PANEL_MODES, THEME_TOKENS, MIN_HEIGHT, MAX_HEIGHT };
});
