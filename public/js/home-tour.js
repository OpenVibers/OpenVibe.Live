/**
 * home-tour.js — "One stream. Everywhere." — the restream pipeline on the home page.
 *
 * Redrawn 12-16 (the owner's shots of the 12-15 version: "the connecting pieces of this and the animations and effects
 * and honestly the overall design of this kinda sucks try again", the row of ways in "need labels", "the sizing and
 * overall vibe of it just feels off", and the words: "improve the text/branding/marketing/wording … show off cool ass
 * features").
 *
 * 12-16, later (the owner's phone shot: "make this less square and there's less background, so like the lines connect
 * directly to the branding of each platform, and it's like more fluid and connected, and has more like animation effect
 * things to it … making more modular"): no boxes. Every way in and every site is a round mark in its own colour, the
 * sites sit on an arc around the hub, and each wire runs from the hub's ring straight into a mark.
 *
 *   1. You send: every way in, labelled, its mark at the end of the row (a column of marks under their names on a
 *      phone). One is live at a time; it turns by itself and a tap holds it.
 *   2. The hub: OpenVibe.Live, an arc turning round it, a burst as each trip of the stream arrives.
 *   3. It lands on: every site OpenRestream sends to (its server/ui/platforms.js), RobotStreamer and any RTMP server, on
 *      an arc (to the right of the hub, or under it on a phone), the arc measured from the page and bent by the flow's
 *      --tour-orbit-* properties; and the line on what carries it: openre.stream, with your OpenVibe account.
 *   4. What comes with it: the features as tiles.
 *   The light: in from the live way, a burst at the hub, then out along every wire at once, each mark ringing as it
 *   lands. It takes the colour of what you send.
 *
 * Static content, no API. The light is Web Animations of transform and opacity only (the compositor's), all on one clock;
 * it runs only while the tour is on screen (.is-on, an IntersectionObserver), Calm sends one packet a wire and slower,
 * Off and rs-lite hold the diagram still with the live way lit. Mounted into #home-tour-mount under the hero buttons.
 */
(function () {
    'use strict';
    // Every way in. The pairs are real ingest paths (server/streaming/*): WebRTC from the browser, RTMP and WHIP from
    // encoders, the JSMPEG relay for scripts and small boards.
    const SRC = [
        { id: 'cam', icon: 'fa-solid fa-video', label: 'Camera', sub: 'phone or browser, no app', color: '#fb7185' },
        { id: 'screen', icon: 'fa-solid fa-display', label: 'Screen', sub: 'a window, a tab, a game', color: '#60a5fa' },
        { id: 'obs', icon: 'fa-solid fa-sliders', label: 'OBS', sub: 'Streamlabs, RTMP, WHIP', color: '#a78bfa' },
        { id: 'code', icon: 'fa-solid fa-terminal', label: 'Code', sub: 'ffmpeg, scripts and bots', color: '#34d399' },
        { id: 'robot', icon: 'fa-solid fa-robot', label: 'Robot', sub: 'a robot your chat drives', color: '#fbbf24' },
        { id: 'encoder', icon: 'fa-solid fa-microchip', label: 'Encoder', sub: 'hardware, Larix, drones', color: '#fb923c' },
    ];
    // Where OpenRestream sends it today (OpenRestream server/ui/platforms.js) and RobotStreamer; any RTMP server closes
    // the list. A new site is one more row.
    const DST = [
        { id: 'twitch', icon: 'fa-brands fa-twitch', label: 'Twitch', color: '#a970ff' },
        { id: 'youtube', icon: 'fa-brands fa-youtube', label: 'YouTube', color: '#ff3b3b' },
        { id: 'kick', word: 'K', label: 'Kick', color: '#53fc18' },
        { id: 'x', icon: 'fa-brands fa-x-twitter', label: 'X', color: '#e7e9ea' },
        { id: 'tiktok', icon: 'fa-brands fa-tiktok', label: 'TikTok', color: '#fe2c55' },
        { id: 'facebook', icon: 'fa-brands fa-facebook', label: 'Facebook', color: '#3b8df2' },
        { id: 'linkedin', word: 'in', label: 'LinkedIn', color: '#3a8fd9' },
        { id: 'rs', icon: 'fa-solid fa-robot', label: 'RobotStreamer', color: '#7dd3fc' },
        { id: 'rtmp', icon: 'fa-solid fa-plus', label: 'Any RTMP', color: '#cbd5e1' },
    ];
    // What comes with it. Restreaming itself is the diagram above, so it is not said again here. Each its own colour.
    const FEATURES = [
        ['fa-bolt', 'Under a second', 'WebRTC, nothing to install', '#fbbf24'],
        ['fa-comments', 'One chat', 'every platform in one window', '#60a5fa'],
        ['fa-language', 'Any language', 'chat translated both ways', '#34d399'],
        ['fa-face-grin-squint-tears', 'Your emotes', '7TV, BTTV and FFZ, ready', '#f472b6'],
        ['fa-volume-high', 'Sound commands', 'viewers play your sounds', '#a78bfa'],
        ['fa-gamepad', 'Chat drives', 'viewers steer real robots', '#fb923c'],
        ['fa-scissors', 'Auto clips', 'AI finds your best moments', '#2dd4bf'],
        ['fa-newspaper', 'The Rundown', 'your show, written up', '#e879f9'],
        ['fa-chart-line', 'Show report', 'a grade, viewer curve, top chatters', '#38bdf8'],
        ['fa-brands fa-github', 'Open source', 'every line, free to fork', '#cbd5e1'],
    ];
    const NUM = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
    const TRIP_MS = 2400;     // in, the pulse at the hub, out to every site
    const CALM_TRIP_MS = 3600;
    const TRIPS_PER_WAY = 2;  // a way in stays live for two whole trips, and the next one starts as a trip begins
    // The trip, as parts of one period: in until IN_END, the hub's pulse, out from OUT_START to OUT_END, the sites light.
    const IN_END = 0.36, OUT_START = 0.42, OUT_END = 0.86;

    let _on = false, _src = 0, _timer = 0, _heldUntil = 0, _anims = [], _inAnims = [], _geo = null, _drawQueued = 0, _t0 = null, _mode = '';

    const motion = () => document.documentElement.getAttribute('data-ov-motion') || '';
    const still = () => motion() === 'off' || document.documentElement.classList.contains('rs-lite') || typeof Element === 'undefined' || typeof Element.prototype.animate !== 'function';
    const modeKey = () => `${motion()}|${still()}`;
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    function mount() {
        const el = document.getElementById('home-tour-mount');
        if (!el || el.dataset.mounted) return;
        el.dataset.mounted = '1';
        const n = NUM[DST.length] || String(DST.length);
        el.innerHTML = `
            <section class="tour" aria-label="Stream from OpenVibe.Live and restream everywhere">
                <div class="tour-head">
                    <p class="tour-kicker"><i class="fa-solid fa-tower-broadcast" aria-hidden="true"></i>Restreaming, built in</p>
                    <h2>One stream. <span class="tour-every">Everywhere.</span></h2>
                    <p class="tour-lede">Go live once, from your phone, OBS, a script or a robot. The same stream lands on Twitch, YouTube, Kick and every site you switch on, at the same moment, and it all comes back to one place: one chat, your emotes, your clips.</p>
                </div>
                <div class="tour-flow" id="tour-stage" style="--src:${SRC[0].color}">
                    <svg class="tour-wires" aria-hidden="true" focusable="false"></svg>
                    <div class="tour-pkts" aria-hidden="true"></div>
                    <figure class="tour-in">
                        <figcaption class="tour-step"><span class="tour-step-n">1</span>You send</figcaption>
                        <div class="tour-in-list" role="group" aria-label="Ways to go live">
                            ${SRC.map((s, i) => `<button type="button" class="tour-in-pick${i ? '' : ' is-on'}" data-i="${i}" style="--c:${s.color};--i:${i}" aria-pressed="${i ? 'false' : 'true'}"><span class="tour-in-txt"><b>${esc(s.label)}</b><small>${esc(s.sub)}</small></span><span class="tour-in-ico"><i class="${s.icon}" aria-hidden="true"></i></span></button>`).join('')}
                        </div>
                    </figure>
                    <figure class="tour-hub">
                        <div class="tour-core" data-node="core">
                            <span class="tour-core-disc">
                                <span class="tour-core-spin" aria-hidden="true"></span>
                                <span class="tour-core-burst" aria-hidden="true"></span>
                                <span class="tour-core-logo"><span class="ov-mark" data-size="38" data-tone="white"></span></span>
                            </span>
                            <b>OpenVibe.Live</b>
                            <small>one stream in, ${n} out</small>
                        </div>
                    </figure>
                    <figure class="tour-out" aria-label="Where it plays">
                        <figcaption class="tour-step"><span class="tour-step-n">2</span>Everywhere at once</figcaption>
                        <ul class="tour-sites">
                            ${DST.map((d, i) => `<li class="tour-site" style="--c:${d.color};--i:${i}" data-node="${d.id}"><span class="tour-site-ico" aria-hidden="true"><span class="tour-site-ring"></span>${d.icon ? `<i class="${d.icon}"></i>` : `<span class="tour-site-word">${d.word}</span>`}<span class="tour-site-live"></span></span><span class="tour-site-name">${esc(d.label)}</span></li>`).join('')}
                        </ul>
                    </figure>
                </div>
                <p class="tour-out-note"><i class="fa-solid fa-circle-nodes" aria-hidden="true"></i><span>Powered by <a href="https://openre.stream" rel="noopener" data-ov-site>OpenRe.Stream</a> and your OpenVibe account: switch sites on and off in one place. New ones keep arriving.</span></p>
                <ul class="tour-features">${FEATURES.map(([i, t, s, c], k) => `<li class="tour-feat" style="--i:${k};--c:${c}"><span class="tour-feat-ico"><i class="${i.startsWith('fa-brands') ? i : 'fa-solid ' + i}" aria-hidden="true"></i></span><span class="tour-feat-txt"><b>${esc(t)}</b><small>${esc(s)}</small></span></li>`).join('')}</ul>
                <!-- Filled by setupNextUp() in guides-live.js: the progress quest for signed-in streamers, the join
                     panel for everyone else. The link below is the no-JS fallback and what a crawler sees. -->
                <div class="tour-quest-slot" id="tour-next-up" data-fx-viewport>
                    <a class="btn btn-outline btn-lg" href="/broadcast?guide=golive:restream" onclick="event.preventDefault(); if (typeof startRestreamGuide === 'function') startRestreamGuide();"><i class="fa-solid fa-satellite-dish"></i> Set up restreaming</a>
                </div>
            </section>`;
        // Signed-in streamers get a context-aware button: the next thing they haven't set up.
        const nextUp = () => {
            if (typeof setupNextUp === 'function') setupNextUp(document.getElementById('tour-next-up'));
            if (typeof setupHeroNextUp === 'function') setupHeroNextUp(document.getElementById('hero-next-up'));
        };
        setTimeout(nextUp, 900); setTimeout(nextUp, 3500);
        // OpenRe.Stream drawn as itself, its mark and its name (openvibe-shared 4.453.0 site chips; the owner, 12-16: "make it
        // stand out better and have a clear/clean visual"). An older Shared leaves the link as words.
        try { if (window.OpenVibeNavbar && typeof OpenVibeNavbar.upgradeSiteLinks === 'function') OpenVibeNavbar.upgradeSiteLinks(el); } catch { /* the link stays a link */ }

        const tour = el.querySelector('.tour');
        const flow = el.querySelector('.tour-flow');
        el.querySelectorAll('.tour-in-pick').forEach((b) => b.addEventListener('click', () => {
            // A pick holds that way in for a while before the list turns on by itself again.
            _heldUntil = Date.now() + 12000;
            show(el, Number(b.dataset.i));
        }));
        // A site under the pointer lights its own wire.
        el.querySelectorAll('.tour-site').forEach((s, k) => {
            s.addEventListener('pointerenter', () => flow.querySelectorAll(`.tour-wire--out[data-k="${k}"]`).forEach((p) => p.classList.add('is-hot')));
            s.addEventListener('pointerleave', () => flow.querySelectorAll('.tour-wire--out.is-hot').forEach((p) => p.classList.remove('is-hot')));
        });
        // The wires follow the layout: drawn once it settles, again when it changes size or the fonts arrive.
        queueDraw(el);
        if (typeof ResizeObserver === 'function') new ResizeObserver(() => queueDraw(el)).observe(flow);
        else window.addEventListener('resize', () => queueDraw(el));
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => queueDraw(el)).catch(() => {});
        // Motion only while the tour is on screen: the list's turn, the light and the hub.
        if ('IntersectionObserver' in window) {
            new IntersectionObserver((entries) => {
                for (const en of entries) {
                    _on = en.isIntersecting;
                    tour.classList.toggle('is-on', _on);
                    if (_on) start(el); else stop();
                }
            }, { rootMargin: '120px 0px' }).observe(tour);
        } else {
            _on = true; tour.classList.add('is-on'); start(el);
        }
        // Off or Calm chosen while the page is open: the light follows.
        _mode = modeKey();
        if (typeof MutationObserver === 'function') {
            new MutationObserver(() => {
                if (modeKey() === _mode) return;   // the root's class changes for many reasons; only these matter
                _mode = modeKey();
                if (_on) start(el); else stop();
            }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-ov-motion', 'class'] });
        }
    }

    function show(el, i) {
        _src = (i + SRC.length) % SRC.length;
        el.querySelectorAll('.tour-in-pick').forEach((b, k) => { b.classList.toggle('is-on', k === _src); b.setAttribute('aria-pressed', String(k === _src)); });
        const flow = el.querySelector('.tour-flow');
        if (flow) flow.style.setProperty('--src', SRC[_src].color);
        el.querySelectorAll('.tour-wire--in').forEach((p) => p.classList.toggle('is-on', Number(p.dataset.k) === _src));
        // The light comes in along the new way, on the same clock.
        if (_on && _geo) lightIn(el);
    }

    // ── The orbit and the wires ────────────────────────────────────────────────
    // The sites sit on an arc around the hub (to its right on a wide screen, under it on a phone), each a round mark in
    // its own colour, and every wire runs from the hub's ring straight into a mark. The arc's span and size are the
    // flow's custom properties (--tour-orbit-*, --tour-bubble), so a page can bend it its own way.
    function queueDraw(el) {
        if (_drawQueued) return;
        const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
        _drawQueued = raf(() => { _drawQueued = 0; draw(el); }) || 1;
    }
    const f1 = (v) => v.toFixed(1);
    const num = (v, d) => { const x = parseFloat(v); return Number.isFinite(x) ? x : d; };
    // An S between a and b that leaves and arrives level (across) or upright (down).
    const curve = (a, b, across) => {
        if (across) { const m = (b.x - a.x) * 0.55; return `M${f1(a.x)} ${f1(a.y)} C${f1(a.x + m)} ${f1(a.y)} ${f1(b.x - m)} ${f1(b.y)} ${f1(b.x)} ${f1(b.y)}`; }
        const m = (b.y - a.y) * 0.55;
        return `M${f1(a.x)} ${f1(a.y)} C${f1(a.x)} ${f1(a.y + m)} ${f1(b.x)} ${f1(b.y - m)} ${f1(b.x)} ${f1(b.y)}`;
    };
    // A sweep between the hub's ring and a mark: level at the hub, bending on the way, so the fan of them opens like light
    // from the hub and never dips over its words. out: from the hub (a) to a mark (b); else from a mark (a) to the hub (b).
    const sweep = (a, b, out) => {
        const dx = b.x - a.x, dy = b.y - a.y;
        const c1 = out ? { x: a.x + dx * 0.45, y: a.y + dy * 0.06 } : { x: a.x + dx * 0.3, y: a.y + dy * 0.1 };
        const c2 = out ? { x: a.x + dx * 0.7, y: a.y + dy * 0.9 } : { x: a.x + dx * 0.55, y: b.y };
        return `M${f1(a.x)} ${f1(a.y)} C${f1(c1.x)} ${f1(c1.y)} ${f1(c2.x)} ${f1(c2.y)} ${f1(b.x)} ${f1(b.y)}`;
    };
    // How far a site's name reaches under its mark (down the page the next wire starts under it).
    const nameHeight = (s) => { const nm = s.querySelector('.tour-site-name'); return nm ? nm.offsetHeight + 5 : 18; };
    function draw(el) {
        const flow = el.querySelector('.tour-flow');
        const svg = flow && flow.querySelector('.tour-wires');
        const disc = flow && flow.querySelector('.tour-core-disc');
        const out = flow && flow.querySelector('.tour-out');
        const list = flow && flow.querySelector('.tour-in-list');
        if (!svg || !disc || !out || !list || typeof getComputedStyle !== 'function') return;
        if (!flow.getBoundingClientRect().width) return;
        const cs = getComputedStyle(flow);
        const picks = [...flow.querySelectorAll('.tour-in-pick')];
        const sites = [...flow.querySelectorAll('.tour-site')];
        picks.forEach((p) => { p.style.translate = ''; });
        const across = list.getBoundingClientRect().right <= disc.getBoundingClientRect().left + 1;
        el.querySelector('.tour').classList.toggle('tour--down', !across);
        const B = num(cs.getPropertyValue('--tour-bubble'), 34);
        if (across) out.style.minHeight = '';
        const box = flow.getBoundingClientRect();
        const rel = (node) => { const r = node.getBoundingClientRect(); return { l: r.left - box.left, t: r.top - box.top, r: r.right - box.left, b: r.bottom - box.top, w: r.width, h: r.height, cx: r.left - box.left + r.width / 2, cy: r.top - box.top + r.height / 2 }; };
        const hub = rel(disc), o = rel(out);
        const hc = { x: hub.cx, y: hub.cy }, hr = hub.w / 2;
        const toward = (p, from, r) => { const dx = p.x - from.x, dy = p.y - from.y, l = Math.hypot(dx, dy) || 1; return { x: from.x + dx / l * r, y: from.y + dy / l * r }; };
        // A point on the hub's ring facing p, kept near level (across), so no wire meets the hub's words under it.
        const ring = (p, side, lim) => {
            let t = Math.atan2(p.y - hc.y, (p.x - hc.x) * side);
            t = Math.max(-lim, Math.min(lim, t));
            return { x: hc.x + Math.cos(t) * (hr + 2) * side, y: hc.y + Math.sin(t) * (hr + 2) };
        };
        const core = rel(flow.querySelector('.tour-core'));
        const wires = [];
        // 1. The ways in lean round the hub too (their ends nearer it), and a wire leaves each mark.
        if (across) {
            const lr = rel(list);
            const ys = picks.map((p) => rel(p).cy);
            const maxDy = Math.max(1, ...ys.map((y) => Math.abs(y - hc.y)));
            const lean = Math.min(num(cs.getPropertyValue('--tour-lean'), 46), Math.max(0, (hub.l - lr.r) * 0.45));
            picks.forEach((p, k) => { const t = (ys[k] - hc.y) / maxDy; p.style.translate = `${f1(lean * t * t)}px 0`; });
        }
        picks.forEach((p, k) => {
            const m = rel(p.querySelector('.tour-in-ico'));
            if (across) {
                const a = { x: m.r + 2, y: m.cy };
                wires.push({ kind: 'in', k, d: sweep(a, ring(a, -1, 0.55), false) });
            } else {
                const a = { x: m.cx, y: m.b + 2 };
                wires.push({ kind: 'in', k, d: curve(a, toward(a, hc, hr + 2), false) });
            }
        });
        // 2. The sites. Across: an arc round the hub's right, a mark a row (evenly down, so no name meets the next mark),
        // the ends leaning in. Down: columns that hang from the hub, a wire to the top of each and on down it, the middle
        // column a little lower, so the light branches and then falls.
        const n = sites.length;
        const at = [];   // per site: its point, and the site the light reaches it from (null: the hub)
        let depth = 0;
        if (across) {
            const step = Math.max(B + 6, Math.min(num(cs.getPropertyValue('--tour-row-step'), 46), (o.h - B - 12) / Math.max(1, n - 1)));
            const halfH = (n - 1) / 2 * step;
            const halfSpan = Math.max(20, Math.min(85, num(cs.getPropertyValue('--tour-orbit-span'), 120) / 2)) * Math.PI / 180;
            const R = halfH / Math.sin(halfSpan) || 1;
            const rx = Math.max(hr + B * 2, Math.min(num(cs.getPropertyValue('--tour-orbit-rx'), 330), o.r - hc.x - num(cs.getPropertyValue('--tour-name-room'), 150)));
            for (let i = 0; i < n; i++) {
                const dy = (i - (n - 1) / 2) * step;
                at.push({ p: { x: hc.x + rx * Math.sqrt(Math.max(0, 1 - (dy / R) * (dy / R))), y: hc.y + dy }, from: null, depth: 0 });
            }
        } else {
            const cols = Math.max(1, Math.round(num(cs.getPropertyValue('--tour-cols-down'), 3)));
            const colW = o.w / cols;
            const nameH = 18, step = B + nameH + num(cs.getPropertyValue('--tour-row-gap-down'), 30);
            const sag = num(cs.getPropertyValue('--tour-sag-down'), 22);
            const top = core.b + num(cs.getPropertyValue('--tour-drop-down'), 50) + B / 2;
            for (let i = 0; i < n; i++) {
                const c = i % cols, r = Math.floor(i / cols);
                const mid = (cols - 1) / 2, t = mid ? (c - mid) / mid : 0;
                at.push({ p: { x: o.l + colW * (c + 0.5), y: top + r * step + sag * (1 - t * t) }, from: r ? i - cols : null, depth: r });
                depth = Math.max(depth, r);
            }
            const last = Math.max(...at.map((x) => x.p.y));
            out.style.minHeight = `${Math.ceil(last + B / 2 + nameH + 40 - o.t)}px`;
        }
        sites.forEach((s, k) => {
            const p = at[k].p;
            const w = across ? B : s.offsetWidth;
            s.style.left = `${f1(p.x - o.l - w / 2)}px`;
            s.style.top = `${f1(p.y - o.t - B / 2)}px`;
            const c = s.style.getPropertyValue('--c').trim();
            if (at[k].from == null && across) {
                wires.push({ kind: 'out', k, depth: 0, d: sweep(ring(p, 1, 0.55), toward(hc, p, B / 2 + 3), true), c });
            } else if (at[k].from == null) {
                // Down: out from under the hub's words, branching to the top of each column.
                const a = { x: hc.x + (p.x - hc.x) * 0.12, y: core.b + 6 };
                wires.push({ kind: 'out', k, depth: 0, d: curve(a, { x: p.x, y: p.y - B / 2 - 3 }, false), c });
            } else {
                // On down a column: from under the name above to the top of this mark.
                const q = at[at[k].from].p;
                wires.push({ kind: 'out', k, depth: at[k].depth, d: `M${f1(q.x)} ${f1(q.y + B / 2 + nameHeight(sites[at[k].from]) + 4)} L${f1(p.x)} ${f1(p.y - B / 2 - 3)}`, c, chain: true });
            }
        });
        out.classList.add('is-placed');
        const W = Math.round(box.width), H = Math.round(box.height);
        svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
        svg.setAttribute('width', String(W)); svg.setAttribute('height', String(H));
        svg.innerHTML = `<defs>${wires.filter((w) => w.kind === 'out').map((w) => {
            const m = /^M([\d.-]+) ([\d.-]+) [CL].*?([\d.-]+) ([\d.-]+)$/.exec(w.d);
            return `<linearGradient id="tw-g${w.k}" gradientUnits="userSpaceOnUse" x1="${m[1]}" y1="${m[2]}" x2="${m[3]}" y2="${m[4]}"><stop offset="0" style="stop-color:var(--src)"/><stop offset="1" style="stop-color:${w.c}"/></linearGradient>`;
        }).join('')}</defs>${wires.map((w) => w.kind === 'in'
            ? `<path class="tour-wire tour-wire--in${w.k === _src ? ' is-on' : ''}" data-k="${w.k}" d="${w.d}"/>`
            : `<path class="tour-wire tour-wire--out${w.chain ? ' tour-wire--chain' : ''}" data-k="${w.k}" data-depth="${w.depth}" d="${w.d}" stroke="url(#tw-g${w.k})"/>`).join('')}`;
        _geo = { across, depth, sites: sites.map((s, k) => ({ s, k, depth: at[k].depth })) };
        if (_on) light(el);
    }

    // ── The light ──────────────────────────────────────────────────────────────
    // Points along a path, as translate() keyframes between two parts of the period (unseen outside them).
    function travel(path, from, to) {
        const len = path.getTotalLength();
        const steps = Math.max(8, Math.min(28, Math.round(len / 14)));
        const frames = [{ offset: 0, opacity: 0, transform: pt(path, 0) }];
        for (let s = 0; s <= steps; s++) {
            const f = s / steps;
            frames.push({ offset: from + (to - from) * f, opacity: s === 0 ? 0 : (s === steps ? 0.2 : 1), transform: pt(path, len * f) });
        }
        if (to < 1) frames.push({ offset: 1, opacity: 0, transform: pt(path, len) });
        return frames;
    }
    function pt(path, at) {
        const p = path.getPointAtLength(at);
        return `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px)`;
    }
    const cancel = (list) => { list.forEach((a) => { try { a.cancel(); } catch { /* gone */ } }); list.length = 0; };
    function clear() { cancel(_anims); cancel(_inAnims); }
    const period = () => (motion() === 'calm' ? CALM_TRIP_MS : TRIP_MS);
    // Every animation of the light runs on one clock (_t0), so a way in picked mid-trip joins the trip already under way.
    function runner(list) {
        return (node, frames, phase, opts) => {
            const a = node.animate(frames, Object.assign({ duration: period(), iterations: Infinity, easing: 'linear' }, opts || {}));
            if (_t0 != null) a.startTime = _t0 + (phase || 0);
            list.push(a);
            return a;
        };
    }
    // In: along the live way's wire (two packets, one under Calm).
    function lightIn(el) {
        cancel(_inAnims);
        const flow = el.querySelector('.tour-flow');
        const layer = flow && flow.querySelector('.tour-pkts');
        if (!layer) return;
        layer.querySelectorAll('.tour-pkt--in').forEach((d) => d.remove());
        if (still() || !_geo) return;
        const inWire = flow.querySelector('.tour-wire--in.is-on');
        if (!inWire) return;
        const run = runner(_inAnims);
        const copies = motion() === 'calm' ? 1 : 2;
        for (let c = 0; c < copies; c++) {
            const d = document.createElement('i'); d.className = 'tour-pkt tour-pkt--in'; layer.appendChild(d);
            run(d, travel(inWire, 0.02 + c * 0.07, IN_END - (copies - 1 - c) * 0.07));
        }
    }
    function light(el) {
        clear();
        const flow = el.querySelector('.tour-flow');
        const layer = flow && flow.querySelector('.tour-pkts');
        if (!layer) return;
        layer.textContent = '';
        if (still() || !_geo) return;
        const calm = motion() === 'calm';
        if (_t0 == null) _t0 = document.timeline ? document.timeline.currentTime : null;
        const run = runner(_anims);
        lightIn(el);
        // The hub: a ring of light and a little bump as the stream arrives.
        const burst = flow.querySelector('.tour-core-burst');
        if (burst) run(burst, [
            { offset: 0, opacity: 0, transform: 'scale(.7)' }, { offset: IN_END - 0.02, opacity: 0, transform: 'scale(.7)' },
            { offset: IN_END + 0.02, opacity: 0.9, transform: 'scale(1)' }, { offset: OUT_START + 0.16, opacity: 0, transform: `scale(${calm ? 1.6 : 2.3})` },
            { offset: 1, opacity: 0, transform: 'scale(.7)' }]);
        const logo = flow.querySelector('.tour-core-logo');
        if (logo) run(logo, [
            { offset: 0, transform: 'scale(1)' }, { offset: IN_END - 0.01, transform: 'scale(1)' },
            { offset: IN_END + 0.04, transform: `scale(${calm ? 1.04 : 1.09})` }, { offset: OUT_START + 0.06, transform: 'scale(1)' },
            { offset: 1, transform: 'scale(1)' }], 0, { easing: 'ease-out' });
        // Out: along every wire from the hub at once, so every site gets the same stream at the same moment; down a column
        // (a phone) it runs on from mark to mark, a beat each.
        const D = _geo.depth || 0;
        const first = D ? OUT_START + (OUT_END - OUT_START) * 0.55 : OUT_END;
        const lands = (d) => (d ? first + d * (OUT_END - first) / D : first);
        flow.querySelectorAll('.tour-wire--out').forEach((w) => {
            const x = _geo.sites[Number(w.dataset.k)];
            const d = Number(w.dataset.depth) || 0;
            const p = document.createElement('i'); p.className = 'tour-pkt tour-pkt--out'; layer.appendChild(p);
            if (x) p.style.setProperty('--c', x.s.style.getPropertyValue('--c').trim());
            run(p, travel(w, d ? lands(d - 1) : OUT_START, lands(d)));
        });
        // Each mark rings as the stream lands, and its live dot jumps.
        _geo.sites.forEach((x) => {
            const A = lands(x.depth || 0);
            const ring = x.s.querySelector('.tour-site-ring');
            const live = x.s.querySelector('.tour-site-live');
            const ico = x.s.querySelector('.tour-site-ico');
            if (ring) run(ring, [
                { offset: 0, opacity: 0, transform: 'scale(1)' }, { offset: A - 0.005, opacity: 0, transform: 'scale(1)' },
                { offset: A + 0.01, opacity: 0.95, transform: 'scale(1)' }, { offset: Math.min(0.995, A + 0.13), opacity: 0, transform: `scale(${calm ? 1.45 : 1.9})` },
                { offset: 1, opacity: 0, transform: 'scale(1)' }]);
            if (live) run(live, [
                { offset: 0, transform: 'scale(1)' }, { offset: A, transform: 'scale(1)' }, { offset: A + 0.03, transform: 'scale(1.7)' },
                { offset: Math.min(0.995, A + 0.1), transform: 'scale(1)' }, { offset: 1, transform: 'scale(1)' }]);
            if (ico) run(ico, [
                { offset: 0, transform: 'scale(1)' }, { offset: A - 0.005, transform: 'scale(1)' }, { offset: A + 0.025, transform: `scale(${calm ? 1.05 : 1.12})` },
                { offset: Math.min(0.995, A + 0.09), transform: 'scale(1)' }, { offset: 1, transform: 'scale(1)' }], 0, { easing: 'ease-out' });
        });
    }

    function start(el) {
        stop();
        _t0 = document.timeline ? document.timeline.currentTime : null;
        if (_geo) light(el);
        if (still()) return;
        // The next way in takes over as a trip begins: the clock started now, so every TRIPS_PER_WAY periods from now.
        _timer = setInterval(() => {
            if (!_on || document.hidden || Date.now() < _heldUntil) return;
            show(el, _src + 1);
        }, period() * TRIPS_PER_WAY);
    }
    function stop() {
        if (_timer) { clearInterval(_timer); _timer = 0; }
        clear();
        document.querySelectorAll('#home-tour-mount .tour-pkts').forEach((l) => { l.textContent = ''; });
    }

    window.OVHomeTour = { mount, SRC, DST, FEATURES, _draw: draw };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
