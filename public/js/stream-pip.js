/* ───────────────────────────────────────────────────────────────
   stream-pip.js — the streams drawn over a live stream (picture-in-picture).

   A slot lists up to three other slots (stream_pips, migration 0021): the streamer's own (their camera while the main
   stream is a screen share) or anyone's on the site. Each is an ordinary stream in its own right, with its own VOD,
   clips, transcript and restreams, so each PIP here is a second, self-contained viewer session: its own websocket,
   mediasoup recv transport and consumers (an RTMP source plays its FLV through the same proxy as the main player). It
   deliberately does not reuse stream-player.js's machinery, which is written around module-level singletons.

   The server sends every PIP with the stream (`pip_overlays`: source slot, its live stream or null, the streamer's
   default place and sound). Only live ones are drawn. The list is asked for again every 30 s
   (GET /api/streams/:id/pips) AND at once when the page's live feed pushes news (M7-PIP, 12-20:
   `stream-live`/`stream-ended` for a source slot, `pips-changed` when the streamer edits the list on Go Live),
   so a source that ends and comes back as a new stream, and a list the streamer adds to, removes from or moves
   while you watch, reach the page in seconds — including when the slot had no PIPs at all when the page opened.

   Anywhere (owner, 2026-11-11: "move it anywhere … on top of shit … more solid feeling and more responsive"): the move,
   tuck, size, keys and kept place are openvibe-shared/ov-float.js now (it is the same code, lifted). This file keeps
   the viewer sessions, the waits and the actions. The behaviour:
   - a PIP lives in the player (docked) or over the page (floating, position: fixed, it stays on screen while the page
     scrolls); it follows the finger or the mouse with a transform each frame and lands with a spring (FLIP), dropped
     over the player it docks, anywhere else it floats; a flick carries on the way it was thrown;
   - thrown past the side of the screen (or of the player) it tucks into that side: it folds into a small handle at
     the edge (openvibe-shared 4.235.0; owner 11-13: "a small button that lets you pop it in and out"), the handle
     slides up and down its side, a tap opens it where it was and a pull brings it out under the finger;
   - it is never smaller than a 150 px wide 16:9 box on a phone and grows to the whole width of the window (past the
     player it floats over the page); two fingers pinch it, the corner sizes it, a double tap (or click) toggles small
     and large (on a phone, the screen's width); with focus the arrows move it, + and − size it, M mutes, T tucks, F
     pops it out of the player or back in, Home puts it back where the streamer put it;
   - popped out of the browser (its own window on top of everything), the box in the page steps aside until that
     window closes, so the picture is not shown twice.
   Waiting (owner: "this black thing that's just stuck there … use the OV animations"): until its first frame, and
   whenever its frames stop for 4 s, it shows the mark at work over its last picture, and tries again by itself after
   15 s and on a backoff when its connection drops (2, 4, 8, 15, 30 s); a source that ended leaves with an animation.

   Its place (the source's own shape: a portrait camera is shown whole, `w` is the width a 16:9 PIP would have and any
   other shape gets the same area, never more than 85% of its frame's height) is kept as FRACTIONS of its frame (the
   player, or the window when floating), per slot (not per session, so it is there next time the streamer is live) and
   per PIP: in this browser at once, and in the person's account when they are signed in (GET/PUT /api/me/layout,
   newest wins), so another device opens with it where they left it.
   ─────────────────────────────────────────────────────────────── */

(function () {
    'use strict';

    const LS_KEY = (slot, sourceMsid) => `ov-pip-${slot}-${sourceMsid}`;
    const LS_V1 = (streamId, sourceMsid) => `ov-pip-geom-${streamId}-${sourceMsid}`;   // per session, before 2026-11-11
    const MIN_W = 0.08, MAX_W = 1;   // a viewer may make it as wide as the window (the streamer's default stays ≤ 0.6)
    const POLL_MS = 30000;
    const BASE = 16 / 9;          // the shape `w` is measured for
    const MAX_H = 0.85;           // of the frame's height, whatever the shape
    const BIG_W = 0.5;            // a double tap's large size
    const MIN_PX = 150;           // the smallest 16:9 width on a phone-sized frame
    // A static box never gets narrower or lower than its controls (pip.css hides every button under a 48 px wide
    // content box, and under 62 px tall to a finger once it is 141 px wide; both plus the 1 px borders). Where the
    // source's exact shape would be smaller, the box keeps this room and the video is contained inside it.
    const CONTROLS_W = 50, CONTROLS_H = 64;
    const TAB_PX = 30;            // what stays on screen of a tucked PIP
    const STALL_MS = 4000;        // no new frame for this long: show the wait
    const RETRY_MS = 15000;       // still nothing: connect again
    const BACKOFF = [2000, 4000, 8000, 15000, 30000];

    let host = null;   // { streamId, slot, container, overlays: Map(source_msid → overlay), timer, gen }
    let gen = 0;

    const reduced = () => {
        const m = document.documentElement && document.documentElement.getAttribute('data-ov-motion');
        if (m === 'off') return true;
        try { return m !== 'on' && window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
    };

    /* ── the account copy (GET/PUT /api/me/layout; a site without it keeps the browser's copy only) ───────────── */

    const account = {
        data: null, loading: null, pending: {}, timer: 0, off: false,
        signedIn() { return typeof currentUser !== 'undefined' && !!currentUser; },
        load() {
            if (this.off || !this.signedIn() || typeof api !== 'function') return Promise.resolve(null);
            if (!this.loading) this.loading = api('/me/layout').then((d) => { this.data = d && typeof d === 'object' ? d : {}; return this.data; })
                .catch((e) => { if (e && (e.status === 404 || e.status === 401)) this.off = true; return null; });
            return this.loading;
        },
        get(key) { return (this.data && this.data.pip && this.data.pip[key]) || null; },
        put(key, value) {
            if (this.off || !this.signedIn() || typeof api !== 'function') return;
            this.pending[key] = value;
            if (this.data) { this.data.pip = this.data.pip || {}; this.data.pip[key] = value; }
            clearTimeout(this.timer);
            this.timer = setTimeout(() => {
                const pip = this.pending; this.pending = {};
                api('/me/layout', { method: 'PATCH', body: { pip } }).catch((e) => { if (e && e.status === 404) this.off = true; });
            }, 1500);
        },
    };

    /** The account plug the engine saves through; the key is Live's `<slot>:<source>`, not the browser key. */
    const pipStore = { load: () => account.load(), get: (key) => account.get(key), put: (key, value) => account.put(key, value) };

    /* ── geometry (the shared engine's; these adapters keep the shape test) ─────────────────────────────── */

    const engine = () => window.OVFloat;

    function clamp(v, lo, hi, dflt) {
        const n = Number(v);
        if (!Number.isFinite(n)) return dflt;
        return Math.min(hi, Math.max(lo, n));
    }

    function defaultsOf(pip) {
        const d = pip.defaults || {};
        // The streamer's choice; by default muted: the stream underneath already carries the voice, and two live audio
        // tracks would double every word.
        return { x: clamp(d.x, 0, 1, 0.72), y: clamp(d.y, 0, 1, 0.70), w: clamp(d.w, MIN_W, MAX_W, 0.25), mode: 'dock', tuck: null, muted: pip.muted !== false, at: 0 };
    }

    function shapeGeom(raw, fallback) {
        if (!raw || typeof raw !== 'object') return Object.assign({}, fallback);
        return {
            x: clamp(raw.x, 0, 1, fallback.x), y: clamp(raw.y, 0, 1, fallback.y), w: clamp(raw.w, MIN_W, MAX_W, fallback.w),
            mode: raw.mode === 'float' ? 'float' : 'dock',
            tuck: raw.tuck === 'left' || raw.tuck === 'right' ? raw.tuck : (raw.hidden ? 'right' : null),
            muted: typeof raw.muted === 'boolean' ? raw.muted : fallback.muted,
            at: Number(raw.at) || 0,
        };
    }

    /** The place this session had before 2026-11-11, if the per-slot one does not exist yet. */
    function legacyGeom(streamId, pip) {
        try { return JSON.parse(localStorage.getItem(LS_V1(streamId, pip.source_msid)) || 'null'); } catch { return null; }
    }

    /** This browser's copy, the streamer's place and the account are the engine's; Live keeps its own events and slots. */
    function saveGeom(o) {
        o.savedThisPage = true;   // this page's own choice outranks every layer read later (account, polls)
        o.geom.at = Date.now();
        try { localStorage.setItem(LS_KEY(o.slot, o.pip.source_msid), JSON.stringify(o.geom)); } catch { /* */ }
        account.put(`${o.slot}:${o.pip.source_msid}`, o.geom);
        try { window.dispatchEvent(new CustomEvent('ov:pip', { detail: { slot: o.slot, source: o.pip.source_msid, geom: { ...o.geom } } })); } catch { /* */ }
    }

    /** The source's shape, from the video itself: on its first frame and whenever it changes (a phone turned). */
    function watchShape(o, videoEl) {
        const read = () => {
            const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
            if (!vw || !vh) return;
            const a = vw / vh;
            if (o.aspect && Math.abs(o.aspect - a) < 0.01) return;
            o.aspect = a;
            if (o.float) o.float.setAspect(a);
            else if (host && host.overlays.get(o.pip.source_msid) === o) placeStatic(host);
        };
        videoEl.addEventListener('loadedmetadata', read);
        videoEl.addEventListener('resize', read);
    }

    const _test = {
        boxOf(o) {
            return engine()._test.boxOf(o.geom, o.container.getBoundingClientRect(), { aspect: o.aspect || BASE, minPx: MIN_PX });
        },
        settle(o) { return engine()._test.settle(o.geom, _test.boxOf(o)); },
        applyGeom(o) { engine()._test.paint(o.el, o.geom, _test.boxOf(o), { floating: false }); },
        BASE, MAX_H,
    };

    /* ── DOM ──────────────────────────────────────────────────── */

    function escapeHtml(s) {
        return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function muteButton(btn, muted, label) {
        btn.title = muted ? `Turn on ${label}'s sound` : `Mute ${label}`;
        btn.setAttribute('aria-label', btn.title);
        btn.setAttribute('aria-pressed', String(!muted));
        btn.innerHTML = `<i class="fa-solid ${muted ? 'fa-volume-xmark' : 'fa-volume-high'}"></i>`;
    }

    const STATE_TEXT = {
        connecting: (l) => `Connecting to ${l}`,
        waiting: (l) => `Waiting for ${l}'s picture`,
        offline: (l) => `${l} dropped · trying again`,
    };

    function setState(o, state) {
        if (!o.el || o.state === state) return;
        o.state = state;
        if (!o.noteTimer) paintState(o, state);
    }

    function paintState(o, state, text) {
        o.el.dataset.state = state;
        o.el.classList.toggle('is-offline', state === 'offline');
        const s = o.el.querySelector('.ov-pip-state');
        if (!s) return;
        const label = o.pip.title || 'the camera';
        const mark = s.querySelector('.ov-mark');
        if (mark) mark.setAttribute('data-state', state === 'offline' ? 'sleep' : 'busy');
        const t = s.querySelector('.ov-pip-state-t');
        if (t) t.textContent = text ?? STATE_TEXT[state]?.(label) ?? '';
    }

    function build(o, container) {
        const label = o.pip.title || 'Picture-in-picture';
        const href = o.pip.username ? `/@${encodeURIComponent(o.pip.username)}${o.pip.slug ? `/${encodeURIComponent(o.pip.slug)}` : ''}` : null;
        const el = document.createElement('div');
        el.className = 'ov-pip is-entering';
        el.dataset.pipSource = String(o.pip.source_msid);
        el.innerHTML = `
            <video class="ov-pip-video" autoplay playsinline muted></video>
            <div class="ov-pip-state" aria-live="polite"><span class="ov-mark" data-size="34" data-state="busy" aria-hidden="true"></span><span class="ov-pip-state-t"></span></div>
            <div class="ov-pip-bar">
                <span class="ov-pip-title" title="${escapeHtml(label)}"><span class="ov-pip-dot" aria-hidden="true"></span><span class="ov-pip-title-t">${href
                    ? `<a href="${escapeHtml(href)}" onclick="return handleLinkClick(event, '${escapeHtml(href)}')">${escapeHtml(label)}</a>` : escapeHtml(label)}</span></span>
                <span class="ov-pip-actions">
                    <button type="button" class="is-extra" data-act="listen" aria-pressed="false" title="Listen to ${escapeHtml(label)} instead of the stream" aria-label="Listen to ${escapeHtml(label)} instead of the stream"><i class="fa-solid fa-headphones"></i></button>
                    ${(() => { const native = typeof document !== 'undefined' && document.pictureInPictureEnabled; if (!native && !o.pip.username) return ''; return `<button type="button" class="is-extra" data-act="popout" title="${native ? `Out of the browser: ${escapeHtml(label)} in its own window on top of everything` : `Open ${escapeHtml(label)} in its own small window`}" aria-label="${native ? `Pop ${escapeHtml(label)} out of the browser` : `Open ${escapeHtml(label)} in a small player window`}"><i class="fa-solid fa-up-right-from-square"></i></button>`; })()}
                    <button type="button" data-act="mute"></button>
                    <button type="button" data-act="reset" title="Back to where the streamer put it" aria-label="Back to where the streamer put it"><i class="fa-solid fa-rotate-left"></i></button>
                    <button type="button" data-act="tuck" title="Tuck ${escapeHtml(label)} to the side" aria-label="Tuck ${escapeHtml(label)} to the side"><i class="fa-solid fa-angles-right"></i></button>
                </span>
            </div>
            <button type="button" class="ov-pip-tab" data-ov-float-tab title="Bring ${escapeHtml(label)} back" aria-label="Bring ${escapeHtml(label)} back"><span class="ov-pip-tab-l"><i class="fa-solid fa-chevron-left"></i></span><span class="ov-pip-tab-r"><i class="fa-solid fa-chevron-right"></i></span></button>
            <div class="ov-pip-resize" data-ov-float-resize title="Drag to resize" aria-hidden="true"></div>`;
        o.el = el;
        o.label = label;
        o.container = container;
        el.tabIndex = 0;
        el.setAttribute('role', 'group');
        el.setAttribute('aria-label', `${label}, picture-in-picture. Drag it anywhere; arrow keys move it, plus and minus size it, M mutes it, L listens to it instead of the stream, T tucks it aside, F floats it over the page${document.pictureInPictureEnabled || o.pip.username ? ', P pops it out of the browser' : ''}.`);
        muteButton(el.querySelector('[data-act="mute"]'), o.geom && typeof o.geom.muted === 'boolean' ? o.geom.muted : defaultsOf(o.pip).muted, label);
        watchShape(o, el.querySelector('.ov-pip-video'));
        setState(o, 'connecting');

        el.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-act]');
            if (!btn || !el.contains(btn)) return;
            e.stopPropagation();
            act(o, btn.dataset.act);
        });

        const OVFloat = window.OVFloat;
        if (OVFloat && typeof OVFloat.attach === 'function') {
            const legacy = shapeGeom(legacyGeom(o.hostId, o.pip), defaultsOf(o.pip));
            o.float = OVFloat.attach(el, {
                frame: container,
                key: LS_KEY(o.slot, o.pip.source_msid),
                accountKey: `${o.slot}:${o.pip.source_msid}`,
                store: pipStore,
                defaults: legacy,
                aspect: o.aspect || BASE,
                minPx: MIN_PX,
                bigW: BIG_W,
                tabPx: TAB_PX,
                hintClass: 'ov-pip-dock-hint',
                ignore: '[data-act], .ov-pip-resize, [data-ov-float-resize], a',
                onChange(geom) { o.geom = geom; saveGeom(o); },
            });
            o.geom = o.float.geom();
            muteButton(el.querySelector('[data-act="mute"]'), o.geom.muted, label);
            const v = el.querySelector('.ov-pip-video');
            v.muted = o.geom.muted;
        } else {
            // The player feature loads /shared/ov-float.js before this file; a page that did not gets the picture but
            // not the move rather than a broken player.
            console.warn('[PiP] openvibe-shared/ov-float.js is not loaded');
            o.geom = o.geom || defaultsOf(o.pip);
            container.appendChild(el);
        }
        wireMuteKey(o);
        wirePopout(o);
        setTimeout(() => el.classList.remove('is-entering'), 420);
    }

    /**
     * Out of the browser: while the browser's own picture-in-picture window shows this PIP, the box in the page steps
     * aside (owner, 11-13: "it just goes twice like this and ugly"), and comes back when that window closes.
     */
    function wirePopout(o) {
        const v = o.el.querySelector('.ov-pip-video');
        const btn = o.el.querySelector('[data-act="popout"]');
        const set = (out) => {
            o.el.classList.toggle('is-popped', out);
            if (btn) btn.setAttribute('aria-pressed', String(out));
            // The PiP window took the focus with it; handing it back when nothing holds it (focus fell to the
            // body) makes the next P work at once — without stealing it from wherever the viewer clicked since.
            if (!out && document.activeElement === document.body) { try { o.el.focus({ preventScroll: true }); } catch { /* */ } }
            if (!out && !reduced()) {
                o.el.classList.remove('is-entering');
                void o.el.offsetWidth;
                o.el.classList.add('is-entering');
                setTimeout(() => o.el && o.el.classList.remove('is-entering'), 420);
            }
        };
        v.addEventListener('enterpictureinpicture', () => set(true));
        v.addEventListener('leavepictureinpicture', () => set(false));
    }

    /** With focus, M mutes; the engine owns the arrows, + and −, T, F and Home. */
    function wireMuteKey(o) {
        o.el.addEventListener('keydown', (e) => {
            if (e.target !== o.el || e.altKey || e.ctrlKey || e.metaKey) return;
            const k = e.key;
            if (k === 'm' || k === 'M') { e.preventDefault(); act(o, 'mute'); }
            else if (k === 'l' || k === 'L') { e.preventDefault(); act(o, 'listen'); }
            else if (k === 'Home') { e.preventDefault(); act(o, 'reset'); }   // after the engine's own Home (attach-time defaults): re-place at the streamer's current defaults
            // P only where a pop-out exists for this card (native API, or a named person's embed window):
            // a legacy card neither advertises nor swallows the key (Live#1630 round 2).
            else if ((k === 'p' || k === 'P') && (document.pictureInPictureEnabled || o.pip.username)) { e.preventDefault(); act(o, 'popout'); }
        });
    }

    function act(o, what) {
        if (what === 'listen') {
            // Hear this one instead of the stream (and back): the stream's own video is muted while it is on, and gets
            // its sound back when it ends only if it had it.
            const v = o.el.querySelector('.ov-pip-video');
            const main = mainVideo(o);
            o.listening = !o.listening;
            if (o.listening) {
                o.mainWasMuted = main ? main.muted : null;
                if (main) main.muted = true;
                o.listenMuted = v.muted = false;
                v.play().catch(() => {});
            } else {
                if (main && o.mainWasMuted === false) main.muted = false;
                v.muted = o.geom.muted;
            }
            muteButton(o.el.querySelector('[data-act="mute"]'), v.muted, o.pip.title || 'Picture-in-picture');
            o.el.querySelector('[data-act="listen"]')?.setAttribute('aria-pressed', String(!!o.listening));
            o.el.classList.toggle('is-listening', !!o.listening);
            return;
        }
        if (what === 'popout') {
            // The browser's own picture-in-picture: a window on top of everything, even outside the browser.
            // Where the browser has none (Firefox), our own small player window does the same job (M7-PIP part 3).
            const v = o.el.querySelector('.ov-pip-video');
            if (document.pictureInPictureEnabled) {
                if (document.pictureInPictureElement === v) document.exitPictureInPicture().catch(() => {});
                else if (v) v.requestPictureInPicture().catch((e) => console.warn('[PiP] pop out refused:', e.message));
            } else popWindow(o);
            return;
        }
        if (!o.float) return;
        if (what === 'tuck') o.float.tuck();
        else if (what === 'reset') {
            // Home / the reset button: the streamer's place NOW (their Go Live defaults may have moved since
            // this box was drawn; the engine's attach-time defaults are stale), the viewer's own choices cleared.
            const d = defaultsOf(o.pip);
            o.mutedTouched = false;
            o.float.set({ x: d.x, y: d.y, w: d.w, mode: d.mode, tuck: d.tuck, muted: d.muted });
            o.geom = o.float.geom();
            const v = o.el.querySelector('.ov-pip-video');
            if (v && !o.listening) v.muted = d.muted;
            // The button shows what the box sounds like now (#1630): under Listen that is Listen's sound.
            muteButton(o.el.querySelector('[data-act="mute"]'), v ? v.muted : d.muted, o.pip.title || 'Picture-in-picture');
            saveGeom(o);
        }
        else if (what === 'float') { o.float.toggleMode(); }
        else if (what === 'mute') {
            o.mutedTouched = true;   // the viewer's own sound choice: a later Go Live default must not override it
            const v = o.el.querySelector('.ov-pip-video');
            const muted = !v.muted;
            v.muted = muted;
            if (o.listening) o.listenMuted = muted;
            if (!muted) v.play().catch(() => {});
            muteButton(o.el.querySelector('[data-act="mute"]'), muted, o.pip.title || 'Picture-in-picture');
            o.float.set({ muted }, { save: true });
            o.geom = o.float.geom();
        }
    }

    /** True while this PIP's fallback pop-out window (below) is open: its session is stepped aside. */
    const popOpen = (o) => !!(o.popWin && !o.popWin.closed);

    /**
     * Pop out where the browser has no picture-in-picture (M7-PIP part 3, the Firefox owner's ask): the
     * stream's own small player window (/embed/<username>, about 480x270, opened from the click). While it
     * is open the in-page box steps aside exactly as under the browser's own pop-out (wirePopout's is-popped)
     * and its session is torn down, so the stream is never received twice; closing the window brings the box
     * back where it was and reconnects it. A second pop-out asks the open window to come forward.
     */
    /** Show one line on the state pill for a few seconds, then hand the pill back to the session state. */
    function note(o, text) {
        if (!o.el) return;
        clearTimeout(o.noteTimer);
        o.el.classList.add('is-note');   // show the note even where the compact box hides its wait line
        paintState(o, 'waiting', text);
        o.noteTimer = setTimeout(() => clearNote(o), 3500);
    }

    function clearNote(o) {
        if (!o.noteTimer) return;
        clearTimeout(o.noteTimer);
        o.noteTimer = null;
        if (o.closed || !o.el) return;
        o.el.classList.remove('is-note');
        paintState(o, o.state);
    }

    function popWindow(o) {
        if (popOpen(o)) { try { o.popWin.focus(); } catch { /* */ } return; }
        const user = o.pip.username;
        if (!user || !o.el) return;
        // The managed slot survives camera restarts and renames. The session and slug also let an older
        // embed recognize the original stream if the page and popup are served by different versions.
        const qs = new URLSearchParams({ stream: o.pip.stream_id, source: o.pip.source_msid });
        if (o.pip.slug) qs.set('slot', o.pip.slug);
        if (!o.el.querySelector('.ov-pip-video').muted) qs.set('sound', '1');
        const hadFocus = o.el.contains(document.activeElement);
        const win = window.open(`/embed/${encodeURIComponent(user)}?${qs}`, `ov-pip-${o.pip.source_msid}`, 'popup=yes,width=480,height=270');
        if (!win) {
            console.warn('[PiP] pop-out window was blocked');
            note(o, 'Pop-up blocked — allow pop-ups on this site, then try again');
            return;
        }
        o.popWin = win;
        o.popHadFocus = hadFocus;
        o.popBusy = true;   // no in-page player until the close check claims the one restore
        clearNote(o);
        clearRetries(o);
        teardown(o);
        o.el.classList.add('is-popped');
        const btn = o.el.querySelector('[data-act="popout"]');
        if (btn) btn.setAttribute('aria-pressed', 'true');
        clearInterval(o.popTimer);
        o.popTimer = setInterval(() => {
            if (o.popWin && !o.popWin.closed) return;
            clearInterval(o.popTimer); o.popTimer = null; o.popWin = null;
            o.popBusy = false;   // this tick claims the restore: any poll landing from here works on the restored session, never a second one
            if (o.closed || !alive(o) || !o.el) return;
            if (!o.pip.live || !o.pip.stream_id) {
                host.overlays.delete(o.pip.source_msid);
                close(o, false);
                return;
            }
            o.el.classList.remove('is-popped');
            if (btn) btn.setAttribute('aria-pressed', 'false');
            if (!reduced()) {
                o.el.classList.remove('is-entering');
                void o.el.offsetWidth;
                o.el.classList.add('is-entering');
                setTimeout(() => o.el && o.el.classList.remove('is-entering'), 420);
            }
            connect(o);   // the one resumed session (connect() tears any stale one down first)
            if (o.listening) { const m = mainVideo(o); if (m) m.muted = true; }   // Listen's main-mute, restored
            // Leave another control (e.g. Chat) alone if the viewer went there while the popup was open.
            const focused = document.activeElement;
            if (o.popHadFocus && (focused === document.body || o.el.contains(focused))) {
                try { o.el.focus({ preventScroll: true }); } catch { /* */ }
            }
            o.popHadFocus = false;
        }, 500);
    }

    /** The stream's own video under the PIPs (the player's, not a PIP's). */
    function mainVideo(o) {
        const c = o.container || document.getElementById('video-container');
        return c ? Array.from(c.querySelectorAll('video')).find((v) => !v.closest('.ov-pip')) || null : null;
    }

    /* ── viewer sessions ──────────────────────────────────────── */

    function waitFor(ws, type, timeoutMs = 15000) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { ws.removeEventListener('message', on); reject(new Error(`pip: timeout ${type}`)); }, timeoutMs);
            function on(ev) {
                let m; try { m = JSON.parse(ev.data); } catch { return; }
                if (m.type === type) { clearTimeout(timer); ws.removeEventListener('message', on); resolve(m); }
                else if (m.type === 'sfu-error' || m.type === 'sfu-viewer-error' || m.type === 'sfu-source-unavailable') {
                    clearTimeout(timer); ws.removeEventListener('message', on); reject(new Error(m.error || 'pip: source unavailable'));
                }
            }
            ws.addEventListener('message', on);
        });
    }

    const alive = (o, session) => host && host.overlays.get(o.pip.source_msid) === o && o.gen === host.gen && !o.closed && (session == null || session === o.session);

    /** A WebRTC source: a viewer of its mediasoup room, like the main player. */
    async function connectWebrtc(o, videoEl, session) {
        const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const ws = new WebSocket(`${proto}://${window.location.host}/ws/broadcast?streamId=${o.pip.stream_id}&role=viewer${o.pip.slug ? `&slot=${encodeURIComponent(o.pip.slug)}` : ''}`);
        o.ws = ws;
        await new Promise((res, rej) => {
            ws.addEventListener('open', res, { once: true });
            ws.addEventListener('error', () => rej(new Error('pip: websocket failed')), { once: true });
        });
        if (!alive(o, session)) return;
        ws.addEventListener('close', () => { if (alive(o, session)) dropped(o); });
        ws.send(JSON.stringify({ type: 'watch' }));
        const ready = await waitFor(ws, 'sfu-viewer-ready', 20000);
        if (!alive(o, session)) return;

        const mod = await (window.loadMediasoupClient ? window.loadMediasoupClient() : Promise.reject(new Error('pip: mediasoup-client unavailable')));
        const Device = mod.Device || mod.default?.Device;
        const device = new Device();
        await device.load({ routerRtpCapabilities: ready.rtpCapabilities });
        if (!alive(o, session)) return;

        ws.send(JSON.stringify({ type: 'sfu-viewer-create-transport' }));
        const tp = await waitFor(ws, 'sfu-viewer-transport-created');
        if (!alive(o, session)) return;
        const iceServers = (typeof sanitizeIceServers === 'function' ? sanitizeIceServers(tp.iceServers) : tp.iceServers) || [];
        const transport = device.createRecvTransport({
            id: tp.id, iceParameters: tp.iceParameters, iceCandidates: tp.iceCandidates, dtlsParameters: tp.dtlsParameters,
            iceServers,   // no public STUN fallback (12-18)
        });
        o.transport = transport;
        transport.on('connect', ({ dtlsParameters }, cb, errb) => {
            ws.send(JSON.stringify({ type: 'sfu-viewer-connect-transport', transportId: transport.id, dtlsParameters }));
            waitFor(ws, 'sfu-viewer-transport-connected').then(() => cb()).catch(errb);
        });
        transport.on('connectionstatechange', (st) => { if ((st === 'failed' || st === 'closed') && alive(o, session)) dropped(o); });

        const media = new MediaStream();
        for (const prod of (ready.producers || [])) {
            ws.send(JSON.stringify({ type: 'sfu-viewer-consume', transportId: transport.id, producerId: prod.id, rtpCapabilities: device.rtpCapabilities }));
            const cp = await waitFor(ws, 'sfu-viewer-consumed');
            if (!alive(o, session)) return;
            const consumer = await transport.consume({ id: cp.id, producerId: cp.producerId, kind: cp.kind, rtpParameters: cp.rtpParameters });
            o.consumers.push(consumer);
            consumer.track.addEventListener('ended', () => { if (alive(o, session)) setState(o, 'waiting'); });
            media.addTrack(consumer.track);
            ws.send(JSON.stringify({ type: 'sfu-viewer-resume', consumerId: cp.id }));
        }
        videoEl.srcObject = media;
    }

    /** An RTMP source: its FLV through Live's proxy (flv.js, loaded by the main player when it needed it), by its slot's name
     *  when it has one: the proxy opens a named unlisted slot's picture by that name only. */
    async function connectFlv(o, videoEl, session) {
        if (typeof flvjs === 'undefined' || !flvjs.isSupported()) throw new Error('pip: flv.js unavailable');
        const player = flvjs.createPlayer({ type: 'flv', isLive: true, url: `/api/streams/rtmp-proxy/${o.pip.stream_id}.flv${o.pip.slug ? `?slot=${encodeURIComponent(o.pip.slug)}` : ''}` },
            { enableStashBuffer: false, liveBufferLatencyChasing: true });
        o.flv = player;
        player.attachMediaElement(videoEl);
        player.on(flvjs.Events.ERROR, () => { if (alive(o, session)) dropped(o); });
        player.load();
    }

    /** End this PIP's viewer session, keeping its element and its last picture. */
    function teardown(o) {
        o.session = (o.session || 0) + 1;
        try { o.consumers.forEach((c) => { try { c.close(); } catch { /* */ } }); } catch { /* */ }
        o.consumers = [];
        try { o.transport?.close(); } catch { /* */ }
        o.transport = null;
        try { o.ws?.close(); } catch { /* */ }
        o.ws = null;
        try { o.flv?.destroy(); } catch { /* */ }
        o.flv = null;
    }

    function clearRetries(o) {
        clearTimeout(o.retryTimer);
        o.retryTimer = 0;
        o.retryLater = false;
    }

    async function connect(o) {
        // Stepped aside into its pop-out window: no reconnect from any queued retry, source change or
        // visibility wake may run behind the window's back (review FIX on #1630). popBusy extends the hold
        // across the close check itself (round 2): a poll landing between the window closing and that check
        // must not start a player the restore then replaces — the check claims the one resumed session.
        if (!alive(o) || !o.pip.live || !o.pip.stream_id || popOpen(o) || o.popBusy) return;
        clearRetries(o); // a real connection consumes both a queued retry and one parked for visibility
        const videoEl = o.el.querySelector('.ov-pip-video');
        teardown(o);
        const session = o.session;
        o.started = performance.now();
        if (o.state !== 'offline') setState(o, 'connecting');
        try {
            if (o.pip.protocol === 'rtmp') await connectFlv(o, videoEl, session);
            else await connectWebrtc(o, videoEl, session);
            if (!alive(o, session)) return;
            // Listen starts audible, but a later manual mute must survive a reconnect or popup return.
            videoEl.muted = o.listening ? o.listenMuted : o.geom.muted;
            videoEl.play().catch(() => {});
            o.tries = 0;
            // Live once a frame arrives (watchFrames); until then it says it is waiting for the picture.
            if (o.state !== 'live') setState(o, 'waiting');
        } catch (err) {
            console.warn(`[PiP] ${o.pip.title || o.pip.source_msid} unavailable:`, err.message);
            if (alive(o, session)) dropped(o);
        }
    }

    /** The connection went: say so over the last picture and try again on a backoff while it is still listed. */
    function dropped(o) {
        if (o.closed) return;
        setState(o, 'offline');
        if (popOpen(o) || o.popBusy) return;   // stepped aside into its pop-out window; closing it reconnects (popWindow)
        if (o.retryTimer) return;
        const delay = BACKOFF[Math.min(o.tries || 0, BACKOFF.length - 1)];
        o.tries = (o.tries || 0) + 1;
        o.retryTimer = setTimeout(() => { o.retryTimer = 0; if (alive(o) && !document.hidden) connect(o); else if (alive(o)) o.retryLater = true; }, delay);
    }

    /** Frames: live while they come; the wait after STALL_MS without one; a new connection after RETRY_MS. */
    function watchFrames(o) {
        const v = o.el.querySelector('.ov-pip-video');
        o.lastFrame = 0;
        const seen = () => { o.lastFrame = performance.now(); if (o.state !== 'live') setState(o, 'live'); };
        if (v && typeof v.requestVideoFrameCallback === 'function') {
            const cb = () => { if (o.closed) return; seen(); v.requestVideoFrameCallback(cb); };
            v.requestVideoFrameCallback(cb);
        } else if (v) v.addEventListener('timeupdate', seen);
        o.watch = setInterval(() => {
            if (o.closed) { clearInterval(o.watch); return; }
            if (document.hidden) return;
            if (popOpen(o) || o.popBusy) return;   // in its pop-out window: no stall/retry reconnect behind its back
            if (o.retryLater) { connect(o); return; }
            const idle = performance.now() - Math.max(o.lastFrame || 0, o.started || 0);
            if (o.state === 'live' && idle > STALL_MS) setState(o, 'waiting');
            else if (o.state === 'waiting' && idle > RETRY_MS && !o.retryTimer) connect(o);
        }, 1000);
    }

    function close(o, animate) {
        if (o.listening) act(o, 'listen');   // the stream gets its sound back
        try { if (document.pictureInPictureElement && o.el && o.el.contains(document.pictureInPictureElement)) document.exitPictureInPicture().catch(() => {}); } catch { /* */ }
        o.closed = true;
        if (o.float) { try { o.float.destroy(); } catch { /* */ } o.float = null; }
        clearInterval(o.popTimer); o.popTimer = null;
        o.popBusy = false; o.popHadFocus = false;
        try { o.popWin?.close(); } catch { /* */ } o.popWin = null;
        clearTimeout(o.noteTimer);
        clearInterval(o.watch);
        clearRetries(o);
        clearTimeout(o.landTimer);
        teardown(o);
        const el = o.el;
        if (!el) return;
        if (animate && !reduced()) { el.classList.add('is-leaving'); setTimeout(() => { try { el.remove(); } catch { /* */ } }, 260); }
        else { try { el.remove(); } catch { /* */ } }
    }

    /* ── the list ─────────────────────────────────────────────── */

    // Without OVFloat the size container needs an explicit width and nobody can drag a covered picture out.
    // Try the streamer's places first. Up to three sources fit in separate corners even on a small player.
    function placeStatic(h) {
        const boxes = [...h.overlays.values()].filter(o => !o.float);
        if (!boxes.length) return;
        if (!h.staticResize && typeof ResizeObserver !== 'undefined') {
            h.staticResize = new ResizeObserver(() => { if (host === h) placeStatic(h); });
            h.staticResize.observe(h.container);
        }
        const W = h.container.clientWidth, H = h.container.clientHeight;
        if (!W || !H) return;
        // Each picture takes its real shape, with the area of the default 16:9 size where it fits.
        // Half-frame bounds when several are shown keep a corner free for each of them.
        const multi = boxes.length > 1;
        const placed = [];
        for (const o of boxes) {
            const d = o.geom;
            const a = Number.isFinite(o.aspect) && o.aspect > 0 ? o.aspect : BASE;
            const wMax = W / (multi ? 2 : 1), hMax = H * (multi ? 0.5 : MAX_H);
            const exact = Math.min(Math.max(MIN_PX, W * d.w) * Math.sqrt(a / BASE), wMax, hMax * a);
            // A tall 9:20 camera beside others on a phone is about 40 px wide: widen the box (or raise a very wide
            // one) to the controls' room inside the same bounds, so Mute stays reachable.
            const w = Math.min(Math.max(exact, CONTROLS_W), wMax), height = Math.min(Math.max(exact / a, CONTROLS_H), hMax);
            const right = Math.max(0, W - w), bottom = Math.max(0, H - height);
            const x = Math.min(W * d.x, right), y = Math.min(H * d.y, bottom);
            const free = ([l, t]) => placed.every(b => l >= b.x + b.w || l + w <= b.x || t >= b.y + b.h || t + height <= b.y);
            const distance = ([l, t]) => Math.hypot(l - x, t - y);
            const corners = [[0, 0], [right, 0], [0, bottom], [right, bottom]];
            const spot = free([x, y]) ? [x, y] : corners.sort((a, b) => distance(a) - distance(b)).find(free);
            placed.push({ el: o.el, a, box: w / height, w, h: height, x: spot?.[0], y: spot?.[1] });
        }
        // A large centred picture can straddle all four corners. Only then move the earlier boxes too.
        const grid = placed.some(b => b.x == null);
        placed.forEach((b, i) => {
            const x = grid ? (i % 2 ? W - b.w : 0) : b.x;
            const y = grid ? (i === 2 ? H - b.h : 0) : b.y;
            Object.assign(b.el.style, { boxSizing: 'border-box', aspectRatio: String(b.box), width: `${b.w}px`, left: `${x}px`, top: `${y}px` });
            b.el.classList.toggle('is-portrait', b.a < 1);
        });
    }

    /** Draw the live PIPs of `pips` and drop the rest; a PIP whose source restarted (a new stream) reconnects in place. */
    function sync(pips) {
        if (!host) return;
        // Every listed source slot, live or not (M7-PIP): the push handler matches a go-live/ended for a slot
        // that is listed but offline — it has no box yet, so the overlays map alone would miss it. The set only
        // ever grows (review FIX, 12-20): a slot removed from the list and later re-added must still match its
        // go-live push — the re-read's list is the truth, a stray poll for a formerly listed slot is harmless.
        if (!host.sources) host.sources = new Set();
        for (const p of (Array.isArray(pips) ? pips : [])) { const n = p && Number(p.source_msid); if (Number.isFinite(n)) host.sources.add(n); }
        const configured = new Map((Array.isArray(pips) ? pips : []).filter((p) => p?.source_msid).map((p) => [p.source_msid, p]));
        for (const [key, o] of host.overlays) {
            const pip = configured.get(key);
            if (pip?.live && pip.stream_id) continue;
            // A configured slot can go briefly offline during a restart. Its popup still follows that slot;
            // removing the slot from the host's configuration is different and closes it immediately.
            if (pip && o.popBusy) { o.pip = pip; continue; }
            close(o, true);
            host.overlays.delete(key);
        }
        configured.forEach((pip) => {
            if (!pip.live || !pip.stream_id) return;
            const cur = host.overlays.get(pip.source_msid);
            if (cur) {
                // The list under this box may have changed (Go Live edit): take its new title and defaults
                // either way, and reconnect in place only when the source restarted as a new stream (M7-PIP).
                // A viewer who never placed this box themselves (no saved geom: saveGeom stamps `at`) follows
                // the streamer's new place and sound default; their own placement and mute choice are theirs.
                const restarted = cur.pip.stream_id !== pip.stream_id;
                cur.pip = pip;
                paintTitle(cur);
                const nd = defaultsOf(pip);
                if (!cur.float) Object.assign(cur.geom, { x: nd.x, y: nd.y, w: nd.w });
                if (cur.float && !(cur.geom && cur.geom.at)) {
                    cur.float.set({ x: nd.x, y: nd.y, w: nd.w, mode: nd.mode, tuck: nd.tuck });
                    cur.geom = cur.float.geom();
                }
                // Owner defaults reach only a viewer with no layer of their own: not while Listen owns the sound
                // (main stays muted, the button stays pressed), not after their own mute tap, and not when saved
                // settings exist (geom.at) — those are local/account settings, preserved separately below.
                if (!cur.listening && !cur.mutedTouched && !(cur.geom && cur.geom.at) && cur.geom && cur.geom.muted !== nd.muted) {
                    cur.geom.muted = nd.muted;
                    if (cur.float) cur.float.set({ muted: nd.muted });   // the engine's geom stays the mute toggle's truth
                    const v = cur.el && cur.el.querySelector('.ov-pip-video');
                    if (v) v.muted = nd.muted;
                    const mb = cur.el && cur.el.querySelector('[data-act="mute"]');
                    if (mb) muteButton(mb, nd.muted, pip.title || 'Picture-in-picture');
                }
                if (restarted) { cur.tries = 0; connect(cur); }
                else if (cur.state === 'offline' && !cur.retryTimer && !cur.retryLater) connect(cur);
                return;
            }
            const o = { pip, slot: host.slot, hostId: host.streamId, gen: host.gen, geom: null, aspect: BASE, consumers: [], el: null, started: performance.now() };
            host.overlays.set(pip.source_msid, o);
            build(o, host.container);
            watchFrames(o);
            connect(o);
        });
        placeStatic(host);
    }

    /** The label on an existing box (and its tooltip) after the streamer's list changed under it (M7-PIP). */
    function paintTitle(o) {
        const t = o.el && o.el.querySelector('.ov-pip-title');
        if (!t) return;
        const label = o.pip.title || 'Picture-in-picture';
        const link = t.querySelector('a');
        if (link) link.textContent = label;
        else for (const n of t.childNodes) if (n.nodeType === 3 && n.textContent.trim()) { n.textContent = ` ${label}`; break; }
        t.title = label;
        // The buttons and the box itself carry the label too (screen-reader names, tooltips): a rename must
        // reach them all, or they keep announcing the old source name (review FIX, 12-20).
        const prev = o.label || '';
        o.label = label;
        if (prev && prev !== label && o.el) {
            const swap = (el2, attr) => { const v2 = el2.getAttribute(attr); if (v2 && v2.includes(prev)) el2.setAttribute(attr, v2.split(prev).join(label)); };
            swap(o.el, 'aria-label');
            for (const b of o.el.querySelectorAll('[data-act], [data-ov-float-tab]')) { swap(b, 'title'); swap(b, 'aria-label'); }
            const mb = o.el.querySelector('[data-act="mute"]');
            const v = o.el.querySelector('.ov-pip-video');
            if (mb && o.geom) muteButton(mb, v ? v.muted : o.geom.muted, label);
        }
    }

    /**
     * The account's saved place landing after the box was drawn (the setup race timed out at 900 ms): apply it
     * over the streamer's defaults a poll may already have applied — unless this page already chose its own
     * (a drag, a mute tap) or this browser's saved place exists (geom.at; the browser's copy wins). Keeping the
     * saved `at` stops the next poll's default-follow from washing it away (review FIX, 12-20).
     */
    function retuneSaved(o) {
        if (!o || o.savedThisPage || !o.float || !o.el || (o.geom && o.geom.at)) return;
        const saved = pipStore.get(`${o.slot}:${o.pip.source_msid}`);
        if (!saved) return;
        const g = shapeGeom(saved, defaultsOf(o.pip));
        o.float.set({ x: g.x, y: g.y, w: g.w, mode: g.mode, tuck: g.tuck });
        if (!o.mutedTouched) {
            o.float.set({ muted: g.muted });
            const v = o.el.querySelector('.ov-pip-video');
            if (v && !o.listening) v.muted = g.muted;
            const mb = o.el.querySelector('[data-act="mute"]');
            if (mb) muteButton(mb, v ? v.muted : g.muted, o.pip.title || 'Picture-in-picture');
        }
        o.geom = o.float.geom();
        if (g.at) o.geom.at = g.at;
    }

    /** Re-read the list now (debounced): the push feed says something changed, or the page came back visible. */
    function pollNow() {
        if (!host || document.hidden) return;
        clearTimeout(host.pollTimer);
        host.pollTimer = setTimeout(() => { if (host) poll(true); }, 250);
    }

    // fresh: a push or a catch-up read, which revalidates (cache: 'no-cache'): the answer may sit in a cache for 15 s
    // (public for a listed stream, private for an unlisted one, #1888), and a re-read must not get the copy it replaces.
    async function poll(fresh) {
        if (!host || document.hidden) return;
        const h = host;
        // Only an answer at least as new as the last applied one may apply (review FIX, 12-20, and #1630): a
        // slow older response landing after a fresher one must not resurrect a PiP the streamer just removed,
        // undo a source restart, or rewind a popped-out box's source.
        const request = ++h.pollIssued;
        try {
            const r = await fetch(`/api/streams/${encodeURIComponent(h.streamId)}/pips${h.ref ? `?slot=${encodeURIComponent(h.ref)}` : ''}`, fresh === true ? { credentials: 'same-origin', cache: 'no-cache' } : { credentials: 'same-origin' });
            if (!r.ok) return;
            const d = await r.json();
            if (host !== h || request < h.pollApplied) return;
            h.pollApplied = request;
            sync(d.pips);
            // A push that arrived while this poll was in flight (or before the first one applied) may
            // describe a newer state than this response: read once more instead of waiting out the poll.
            if (h.dirtyPush) { h.dirtyPush = false; pollNow(); }
        } catch { /* the next poll tries again */ }
    }

    /* ── public API ───────────────────────────────────────────── */

    /**
     * Draw the PIPs of a stream (`pip_overlays`, or the N-1 `pip_overlay`). Safe to call on every player init; it tears
     * down any previous ones first. The account's places are read first (one request, kept for the visit).
     */
    async function attach(stream) {
        detach();
        const container = document.getElementById('video-container');
        if (!container || !stream || !stream.id) return;
        const pips = Array.isArray(stream.pip_overlays) ? stream.pip_overlays
            : (stream.pip_overlay ? [Object.assign({ source_msid: stream.pip_overlay.source_msid || 0 }, stream.pip_overlay)] : []);
        // Always watch, even with no PIPs yet (M7-PIP): a streamer can add the first one on Go Live while this
        // page is open, and a page that never polls never learns. One small request a poll (instant on push).
        // ref: the slot's name, which the poll sends (a named unlisted stream's PIPs answer only a read that names it).
        const h = { streamId: stream.id, slot: stream.managed_stream_id || stream.id, ref: stream.managed_stream_slug || '', container, overlays: new Map(), gen: ++gen, timer: null, pollTimer: null, pollIssued: 0, pollApplied: 0, dirtyPush: false, sources: new Set(pips.map((p) => p && Number(p.source_msid)).filter(Number.isFinite)) };
        host = h;
        // Watch from the first instant (review FIX, 12-20): the push listeners and the poll timer go in BEFORE
        // the account read below, so an edit landing during page setup triggers a re-read instead of being
        // missed; the catch-up poll after setup settles whatever arrived meanwhile.
        h.onPush = (e) => {
            if (host !== h) return;
            const mid = Number(e && e.detail && e.detail.managed_id);
            if (!Number.isFinite(mid)) return;
            if (mid === h.slot || h.overlays.has(mid) || (h.sources && h.sources.has(mid))) pollNow();
            else if (!h.pollApplied) { h.dirtyPush = true; pollNow(); }   // first listing still pending: this push may be newer than it — re-read after it lands
        };
        window.addEventListener('openvibe:stream-live', h.onPush);
        window.addEventListener('openvibe:stream-ended', h.onPush);
        window.addEventListener('openvibe:pips-changed', h.onPush);
        h.onVis = () => {
            if (host !== h || document.hidden) return;
            // connect() consumes a parked retry itself, and refuses while the box is popped out (#1630).
            for (const o of h.overlays.values()) if (o.retryLater) connect(o);
            pollNow();   // polls were skipped while hidden; catch up at once on return
        };
        document.addEventListener('visibilitychange', h.onVis);
        h.timer = setInterval(poll, POLL_MS);
        if (pips.length) await Promise.race([account.load(), new Promise((r) => setTimeout(r, 900))]);
        account.load().then(() => { if (host === h) for (const o of h.overlays.values()) retuneSaved(o); }).catch(() => {});
        if (host !== h) return;
        if (!h.pollApplied) sync(pips);   // a poll that already applied fresher data during setup wins over this payload
        pollNow();
    }

    function detach() {
        gen++;
        if (!host) return;
        clearInterval(host.timer);
        host.staticResize?.disconnect();
        clearTimeout(host.pollTimer);
        document.removeEventListener('visibilitychange', host.onVis);
        window.removeEventListener('openvibe:stream-live', host.onPush);
        window.removeEventListener('openvibe:stream-ended', host.onPush);
        window.removeEventListener('openvibe:pips-changed', host.onPush);
        for (const o of host.overlays.values()) close(o, false);
        try { host.container.classList.remove('ov-pip-dock-hint'); } catch { /* */ }
        host = null;
    }

    /** Where every PIP of this stream is, for the page and for tools (the same shape the account keeps). */
    function layout() {
        if (!host) return [];
        return [...host.overlays.values()].map((o) => ({ slot: o.slot, source: o.pip.source_msid, title: o.pip.title || null, state: o.state, geom: o.float ? o.float.geom() : { ...o.geom } }));
    }

    window.streamPip = { attach, detach, layout, act: (source, what) => { const o = host && host.overlays.get(Number(source)); if (o) act(o, what); }, _test };
})();
