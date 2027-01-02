/* The live studio on a phone (owner, 2026-10-16: "I can't change cameras on the whim… all these buttons that don't
   really mean anything"). While a stream from this browser is live on a narrow screen, the camera fills the screen
   and the controls sit on the picture, the way phone streaming apps work:

     top      LIVE, time live, people watching, restreams, connection, End
     right    Flip (front ↔ back in one tap), Mic, Camera, Light (a back camera's torch), Chat, Clip, More
     picture  pinch to zoom the camera, double tap for 1×
     bottom   the stream chat, over the picture
     More     a sheet: share, watch as a viewer, any camera, screen, media requests, a longer clip, chat read
              aloud, restreams, stream health, all settings and the full page

   It drives what broadcast.js already has (_switchActiveCamera, stopBroadcast, createBroadcastClip, …) and reads
   the page's own counters, so there is no second copy of the streaming state. Mic and camera off set
   MediaStreamTrack.enabled = false: viewers get silence or black while the stream and its recording go on. Each
   stream keeps its own choice (its state's _micOff/_camOff), applied again every second and by broadcast.js before a
   replaced track (a camera switch, a recovery) is handed on, so a replaced track keeps it.

   Before going live, a phone also keeps "Go live" in reach (a bar at the bottom while the slot's own button is off
   screen). window.bcStudio (toggleMic, toggleCamera, flip, open) also serves the desktop control row. */
(function () {
    'use strict';
    // A phone held upright, or turned sideways (wide but short, with a touch screen).
    const NARROW = window.matchMedia('(max-width: 760px), (pointer: coarse) and (max-height: 520px)');
    let studioMountGen = 0;   // bumped at unmount: a captions start still in flight then is abandoned (04:46)
    const st = {
        root: null, micOff: false, camOff: false, torch: false, chatHidden: false, busy: false, viewer: null, viewerMute: 0,
        dismissedFor: null, hadLocal: false, sheet: null, confirm: null, parked: [], cameras: 0, lastFocus: null,
        choices: [], startingSince: 0, healthOpen: false, side: 'chat', usersTimer: 0,
        // Full screen (12-13, Maticus): only the picture, the chat and who is watching; forced: asked for on a bigger screen.
        clean: false, forced: false, noMicSince: 0, captionsSession: null, captionsBusy: false,
        carried: null,   // the private test's Mic and Camera choices, waiting for the stream they go live as (carry)
    };

    const $ = (id) => document.getElementById(id);
    // The preview shows what viewers get (the owner, 2026-11-01: "it shows everything flipped, like mirrored… when
    // you watch the VOD, it's correct"). Viewers and the recording always get the camera's true picture; a mirrored
    // self-view, like a selfie camera, is the person's choice for their own preview only, remembered on this device.
    const MIRROR_KEY = 'ov_bc_mirror_preview';
    function mirrorWanted() { try { return localStorage.getItem(MIRROR_KEY) === '1'; } catch { return false; } }
    function toggleMirror() {
        const mirror = !mirrorWanted();
        try { localStorage.setItem(MIRROR_KEY, mirror ? '1' : '0'); } catch { /* a private window keeps the default */ }
        if (window._glCamSettings) {
            window._glCamSettings.mirror = mirror;
            if (window.OVCapture) OVCapture.settings.save({ mirror });   // the camera choices (openvibe-shared ov-capture.js)
        }
        refresh();
    }
    /** Is the preview mirrored right now: asked for, a front camera, and not a shared screen. */
    function mirrored() { return mirrorWanted() && facing() === 'user' && !screenSharing(); }
    function el(tag, attrs, ...kids) {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v == null || v === false) continue;
            if (k === 'class') n.className = v;
            else if (k === 'text') n.textContent = v;
            else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
            else n.setAttribute(k, v === true ? '' : v);
        }
        for (const kid of kids) if (kid != null && kid !== false) n.append(kid);
        return n;
    }
    const icon = (name) => el('i', { class: `fa-solid ${name}`, 'aria-hidden': 'true' });
    const say = (text, kind) => { if (typeof toast === 'function') toast(text, kind || 'info'); };

    function streamState() {
        try { return typeof getActiveStreamState === 'function' ? getActiveStreamState() : null; } catch { return null; }
    }
    function localStream() { const ss = streamState(); return ss && ss.localStream ? ss.localStream : null; }
    function activeId() { try { return typeof broadcastState !== 'undefined' ? broadcastState.activeStreamId : null; } catch { return null; } }
    function screenSharing() { try { return !!broadcastState.settings.screenShare; } catch { return false; } }
    const MIRROR_NOTE_MS = 6000;
    const NO_MIC_NOTE_MS = 8000;   // how long "No microphone" shows when a stream starts without one   // how long "Preview mirrored" shows each time the mirror comes on
    /**
     * No microphone in what goes out (11-29: the owner's "irl" slot was "camera only"; the studio showed Mute while
     * Twitch, Kick and Live heard nothing, and chat's TTS, which plays through the same audio, was silent
     * too). True when the stream is captured and carries no audio track at all.
     */
    function noMic() {
        const ls = localStream();
        try { return !!ls && ls.getAudioTracks().length === 0; } catch { return false; }
    }
    function videoTrack() { const s = localStream(); return s ? s.getVideoTracks()[0] || null : null; }
    function onBroadcastPage() { const p = $('page-broadcast'); return !!(p && p.classList.contains('active')); }
    function browserViewShown() { const v = $('bc-browser-broadcast'); return !!(v && v.style.display !== 'none'); }
    // The studio is up for the whole session: while the camera starts, while a recovery reopens it, and live. Tying it to
    // "a camera stream exists right now" showed the full page for a moment on every start (it mounted on the next
    // second's tick) and for the whole of every recovery, with "Error" and a stray Connecting box (owner, 2026-10-27).
    function sessionHere() { return onBroadcastPage() && browserViewShown() && !!streamState(); }
    function liveHere() { return sessionHere() && !!localStream(); }
    /** 'starting' (no camera yet), 'recovering' (the media restarts) or 'live'. */
    function phase() {
        const ss = streamState();
        if (!ss) return null;
        if (ss.mediaRecoveryInProgress || ss.mediaRecoveryTimer) return 'recovering';
        return ss.localStream ? 'live' : 'starting';
    }
    // A camera that never starts (permission refused) gives the page back after a while, with its error.
    const STARTING_GIVE_UP_MS = 25000;
    function wanted() {
        if (!sessionHere()) { st.startingSince = 0; st.forced = false; return false; }
        if (!(NARROW.matches || st.forced) || st.dismissedFor === activeId()) return false;
        if (phase() === 'starting') {
            if (!st.startingSince) st.startingSince = Date.now();
            return Date.now() - st.startingSince < STARTING_GIVE_UP_MS;
        }
        st.startingSince = 0;
        return true;
    }

    // ── Mic, camera and light: the choice holds across replaced tracks ──
    // The switches belong to the stream they were set on (plan 71): the studio shows the active stream's, and a stream
    // started beside another one does not take that one's Mic off.
    function switches() {
        const ss = streamState();
        if (ss) { st.micOff = !!ss._micOff; st.camOff = !!ss._camOff; }
        return ss;
    }
    function setSwitch(key, off) {
        st[key] = off;
        const ss = streamState();
        if (ss) ss[key === 'micOff' ? '_micOff' : '_camOff'] = off;
    }
    function applyTracks() {
        switches();
        const s = localStream();
        if (!s) return;
        for (const t of s.getAudioTracks()) if (t.enabled === st.micOff) t.enabled = !st.micOff;
        for (const t of s.getVideoTracks()) if (t.enabled === st.camOff) t.enabled = !st.camOff;
        keepZoom();
    }
    function torchCapable() {
        const t = videoTrack();
        try { return !!(t && typeof t.getCapabilities === 'function' && t.getCapabilities().torch); } catch { return false; }
    }
    function facing() {
        const t = videoTrack();
        if (!t) return null;
        const s = (t.getSettings && t.getSettings()) || {};
        if (s.facingMode) return s.facingMode;
        return typeof _getCameraFacingHint === 'function' ? _getCameraFacingHint({ label: t.label }) : null;
    }

    // ── Pinch to zoom (owner, 2026-10-20: "some way to zoom while you're live on phone") ──
    // Two fingers on the picture drive the camera's own zoom (MediaStreamTrack `zoom`: the lens or a sensor crop, so
    // viewers get a sharp picture, never a stretched one); a double tap goes back to 1×. A camera without zoom says so
    // once. The level holds across a replaced track (a recovery on the same camera) and resets when the camera changes.
    const zoom = { level: null, deviceId: null, startLevel: 0, startDist: 0, busy: false, pending: null, lastTap: 0, told: false, badgeTimer: 0, surface: null };
    function zoomRange() {
        const t = videoTrack();
        try { const c = t && typeof t.getCapabilities === 'function' && t.getCapabilities().zoom; return c && c.max > c.min ? c : null; } catch { return null; }
    }
    function trackZoom() { const t = videoTrack(); const s = (t && t.getSettings && t.getSettings()) || {}; return Number(s.zoom) || (zoomRange() || {}).min || 1; }
    function trackDevice() { const t = videoTrack(); return (t && t.getSettings && t.getSettings().deviceId) || null; }
    function showZoom(z) {
        const b = $('bcs-zoom');
        if (!b) return;
        b.textContent = `${(Math.round(z * 10) / 10).toFixed(1)}×`;
        b.hidden = false;
        clearTimeout(zoom.badgeTimer);
        zoom.badgeTimer = setTimeout(() => { b.hidden = true; }, 1200);
    }
    function setZoom(level) {
        const r = zoomRange();
        const t = videoTrack();
        if (!r || !t) return;
        const step = r.step > 0 ? r.step : 0.1;
        const z = Math.min(r.max, Math.max(r.min, r.min + Math.round((level - r.min) / step) * step));
        zoom.level = z;
        zoom.deviceId = trackDevice();
        showZoom(z);
        if (zoom.busy) { zoom.pending = z; return; }   // one applyConstraints at a time; the newest level wins
        zoom.busy = true;
        t.applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {}).finally(() => {
            zoom.busy = false;
            if (zoom.pending != null) { const next = zoom.pending; zoom.pending = null; setZoom(next); }
        });
    }
    const fingers = (e) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    function onZoomTouchStart(e) {
        if (e.touches.length === 2) {
            if (!zoomRange()) {
                if (!zoom.told) { zoom.told = true; say('This camera cannot zoom'); }
                return;
            }
            e.preventDefault();
            zoom.startDist = fingers(e);
            zoom.startLevel = zoom.level != null ? zoom.level : trackZoom();
        } else if (e.touches.length === 1) {
            const now = Date.now();
            const r = zoomRange();
            if (r && now - zoom.lastTap < 320) { e.preventDefault(); zoom.lastTap = 0; setZoom(r.min); } else zoom.lastTap = now;
        }
    }
    function onZoomTouchMove(e) {
        if (e.touches.length !== 2 || !zoom.startDist) return;
        e.preventDefault();
        setZoom(zoom.startLevel * (fingers(e) / zoom.startDist));
    }
    function onZoomTouchEnd(e) { if (e.touches.length < 2) zoom.startDist = 0; }
    function attachZoom() {
        const v = $('bc-video-preview');
        const surface = v && v.closest('.bc-video-container');
        if (!surface || zoom.surface === surface) return;
        detachZoom();
        zoom.surface = surface;
        surface.addEventListener('touchstart', onZoomTouchStart, { passive: false });
        surface.addEventListener('touchmove', onZoomTouchMove, { passive: false });
        surface.addEventListener('touchend', onZoomTouchEnd);
        surface.addEventListener('touchcancel', onZoomTouchEnd);
    }
    function detachZoom() {
        const s = zoom.surface;
        if (!s) return;
        s.removeEventListener('touchstart', onZoomTouchStart);
        s.removeEventListener('touchmove', onZoomTouchMove);
        s.removeEventListener('touchend', onZoomTouchEnd);
        s.removeEventListener('touchcancel', onZoomTouchEnd);
        zoom.surface = null;
    }
    /** The chosen zoom, again on a replaced track of the same camera; forgotten when the camera changes. */
    function keepZoom() {
        if (zoom.level == null || zoom.busy) return;
        if (trackDevice() !== zoom.deviceId) { zoom.level = null; return; }
        const r = zoomRange();
        if (r && Math.abs(trackZoom() - zoom.level) > (r.step > 0 ? r.step : 0.1) / 2) setZoom(zoom.level);
    }

    function toggleMic() {
        if (noMic()) {
            say('This stream has no microphone, so nobody hears you. End it, then in Go live choose "Camera & Mic" instead of "Camera Only" and go live again.', 'error');
            return;
        }
        switches(); setSwitch('micOff', !st.micOff); applyTracks(); refresh();
        if (!st.root) syncDesktopButtons();   // on the page too, muted ends the captions at once
    }
    function toggleCamera() { switches(); setSwitch('camOff', !st.camOff); applyTracks(); refresh(); }
    /**
     * The private test's Mic and Camera choices for the stream it goes live as (plan 71), for the slot it was made in;
     * null forgets them. They wait here, touching no stream, until a go-live in that slot takes them (pick, at the press,
     * then keep); a refusal, a failed start and its "Try again" keep them, and only a stream that has fully started
     * retires them (retire). Returns the choice as held, which is what pick hands back.
     */
    function carry(choice) {
        st.carried = choice ? { micOff: !!choice.micOff, camOff: !!choice.camOff, slot: choice.slot == null ? null : String(choice.slot) } : null;
        return st.carried;
    }
    /** The carried choice a go-live in `slot` goes out with, read once when it is pressed, so a slot chosen or a test
     *  opened while it waits (a save, the camera) does not rebind it. null: none for this slot. */
    function pick(slot) {
        const c = st.carried;
        return c && (c.slot == null || c.slot === (slot == null ? null : String(slot))) ? c : null;
    }
    /**
     * Going live, its camera opened and not yet sent anywhere: `choice` (from pick) becomes that stream's own switches
     * (`ss`, the stream's state) and its tracks follow them at once. True when there was a choice to take.
     */
    function keep(ss, choice) {
        const c = choice && typeof choice === 'object' ? choice : null;
        if (!ss || !c) return false;
        ss._micOff = !!c.micOff;
        ss._camOff = !!c.camOff;
        const s = ss.localStream;
        if (s) {
            for (const t of s.getAudioTracks()) t.enabled = !c.micOff;
            for (const t of s.getVideoTracks()) t.enabled = !c.camOff;
        }
        return true;
    }
    /** The stream that took `choice` has fully started: it is used up, unless a newer test has carried its own since. */
    function retire(choice) {
        if (choice && st.carried === choice) st.carried = null;
    }
    async function toggleLight() {
        const t = videoTrack();
        if (!t || !torchCapable()) return;
        const on = !st.torch;
        try { await t.applyConstraints({ advanced: [{ torch: on }] }); st.torch = on; } catch { say('This camera cannot turn its light on', 'error'); }
        refresh();
    }

    async function loadCameras() {
        if (typeof _enumerateBroadcastVideoInputs !== 'function') return st.choices;
        const cams = await _enumerateBroadcastVideoInputs({ ensureLabels: false });
        st.cameras = cams.length;
        st.choices = typeof _bcCameraChoices === 'function' ? _bcCameraChoices(cams) : cams.map((d, i) => ({ deviceId: d.deviceId, name: `Camera ${i + 1}`, facing: _getCameraFacingHint(d) }));
        return st.choices;
    }
    const rememberSide = (facing, id) => { try { if (facing && id) localStorage.setItem(`bc-last-camera-${facing}`, id); } catch { /* */ } };
    const lastOnSide = (facing) => { try { return localStorage.getItem(`bc-last-camera-${facing}`); } catch { return null; } };
    async function useCamera(choice) {
        if (st.busy || !choice) return;
        if (screenSharing()) return say('You are sharing your screen. Stop sharing to use the camera.');
        if (typeof _switchActiveCamera !== 'function') return;
        st.busy = true;
        refresh();
        try {
            st.torch = false;
            zoom.level = null;
            // Quietly: the picture changing is the answer; a toast on every flip covered the chat.
            await _switchActiveCamera(choice.deviceId, { quiet: true });
            rememberSide(choice.facing, choice.deviceId);
            applyTracks();
        } catch (err) {
            say('Could not switch camera: ' + ((err && err.message) || 'unknown error'), 'error');
        } finally {
            st.busy = false;
            refresh();
        }
    }
    /** One tap: the other side, on the camera last used there (a phone's main one the first time); else the next camera. */
    async function flip() {
        if (st.busy) return;
        const choices = await loadCameras();
        if (choices.length < 2) { say('This device has only one camera'); return; }
        const nowId = (videoTrack() && videoTrack().getSettings && videoTrack().getSettings().deviceId) || null;
        const current = choices.find((c) => c.deviceId === nowId);
        const was = facing() || (current && current.facing);
        const otherSide = was === 'user' ? 'environment' : was === 'environment' ? 'user' : null;
        let next = null;
        if (otherSide) {
            const side = choices.filter((c) => c.facing === otherSide);
            next = side.find((c) => c.deviceId === lastOnSide(otherSide)) || side[0] || null;
        }
        if (!next) { const i = choices.findIndex((c) => c.deviceId === nowId); next = choices[(i + 1) % choices.length]; }
        await useCamera(next);
    }
    /** Every camera, by side, the one in use ticked: what holding Flip opens when there are more than two. */
    async function openCameras() {
        const choices = await loadCameras();
        closeSheet();
        st.lastFocus = document.activeElement;
        const nowId = (videoTrack() && videoTrack().getSettings && videoTrack().getSettings().deviceId) || null;
        const group = (title, list) => list.length ? el('div', { class: 'bcs-cam-group' }, el('h3', { text: title }),
            el('div', { class: 'bcs-cam-list' }, ...list.map((c) => el('button', {
                type: 'button', class: 'bcs-cam', 'aria-pressed': String(c.deviceId === nowId),
                onclick: () => { closeSheet(); if (c.deviceId !== nowId) useCamera(c); },
            }, icon(c.facing === 'user' ? 'fa-user' : c.facing === 'environment' ? 'fa-mountain-sun' : 'fa-video'),
            el('span', { text: c.name }), c.deviceId === nowId ? icon('fa-check') : null)))) : null;
        const sheet = el('div', { class: 'bcs-sheet bcs-cam-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'bcs-cam-title' },
            el('div', { class: 'bcs-grab', 'aria-hidden': 'true' }),
            el('div', { class: 'bcs-sheet-head' },
                el('div', { class: 'bcs-sheet-who' }, el('b', { id: 'bcs-cam-title', text: 'Cameras' }), el('small', { text: 'Tap Flip to switch sides; this one is remembered for its side' })),
                el('button', { type: 'button', class: 'bcs-x', 'aria-label': 'Close', onclick: closeSheet }, icon('fa-xmark'))),
            group('Front', choices.filter((c) => c.facing === 'user')),
            group('Back', choices.filter((c) => c.facing === 'environment')),
            group('Other cameras', choices.filter((c) => !c.facing)));
        st.sheet = el('div', { class: 'bcs-sheet-wrap', onclick: (e) => { if (e.target === st.sheet) closeSheet(); } }, sheet);
        document.body.append(st.sheet);
        const on = sheet.querySelector('.bcs-cam[aria-pressed="true"]') || sheet.querySelector('.bcs-cam');
        if (on) on.focus();
    }
    /** Flip's button: a tap flips; holding it (or a long press) lists every camera when there are more than two. */
    function flipButton() {
        const b = railButton('flip', 'fa-camera-rotate', 'Flip', null);
        b.append(el('span', { class: 'bcs-more-cams', hidden: true, 'aria-hidden': 'true' }));
        let timer = 0, held = false;
        const many = () => st.choices.length > 2;
        b.addEventListener('pointerdown', () => {
            held = false;
            clearTimeout(timer);
            if (!many()) return;
            timer = setTimeout(() => { held = true; try { navigator.vibrate && navigator.vibrate(12); } catch { /* */ } openCameras(); }, 450);
        });
        for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, () => clearTimeout(timer));
        b.addEventListener('contextmenu', (e) => e.preventDefault());
        b.addEventListener('click', () => { if (held) { held = false; return; } flip(); });
        return b;
    }

    function quickClip(seconds) {
        if (typeof createBroadcastClip !== 'function' || typeof _getBroadcastUptimeSeconds !== 'function') return;
        const end = Math.floor(_getBroadcastUptimeSeconds());
        if (end < 5) return say('Stream a few more seconds first, then clip it');
        // The clip panel's marks are what createBroadcastClip reads.
        if (seconds === 30 && typeof setBroadcastClipLast30 === 'function') setBroadcastClipLast30();
        else { try { _bcClipEnd = end; _bcClipStart = Math.max(0, end - seconds); } catch { /* the panel's own defaults stand */ } }
        const title = $('bc-clip-title');
        if (title) title.value = '';
        // The Clip button spins until the clip is saved; then broadcast.js's card offers to name it (or skip, and the
        // AI names it).
        const b = st.root && st.root.querySelector('[data-act="clip"]');
        if (b && b.classList.contains('is-busy')) return;
        const look = (busy) => {
            if (!b) return;
            b.classList.toggle('is-busy', busy);
            b.querySelector('i').className = `fa-solid ${busy ? 'fa-spinner fa-spin' : 'fa-scissors'}`;
            b.querySelector('.bcs-lbl').textContent = busy ? 'Clipping' : 'Clip';
        };
        look(true);
        Promise.resolve(createBroadcastClip()).catch(() => null).finally(() => look(false));
    }

    /** Your stream's address, the one to share: openvibe.live/@name (never a stream's slug, never /broadcast). */
    function streamLink() {
        const user = typeof currentUser !== 'undefined' && currentUser ? currentUser.username : null;
        return user ? `${location.origin}/@${encodeURIComponent(user)}` : null;
    }

    /** Copies the channel link, and says so on the button that asked. (The system share sheet takes a phone away from
     *  this tab, which pauses the camera, so a phone copies.) → whether it was copied. */
    function copyLink(btn, { quiet = false } = {}) {
        const url = streamLink();
        if (!url) return Promise.resolve(false);
        const label = btn && btn.querySelector ? btn.querySelector('span') : null;
        const done = (ok) => {
            if (label) {
                const was = label.dataset.was || label.textContent;
                label.dataset.was = was;
                if (ok) { btn.classList.add('is-copied'); label.textContent = ' Copied'; setTimeout(() => { btn.classList.remove('is-copied'); label.textContent = was; }, 2200); }
            }
            if (!quiet) say(ok ? 'Link copied. Paste it anywhere to share your stream.' : url, ok ? 'success' : 'info');
            return ok;
        };
        if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(url).then(() => done(true), () => done(false));
        if (typeof copyToClipboard === 'function') { copyToClipboard(url); return Promise.resolve(done(true)); }
        return Promise.resolve(done(false));
    }
    function share() { copyLink(null); }

    /**
     * The moment a stream from this browser goes live (the owner, 2026-10-28: "I've seen them struggle to share the
     * URL… they try and copy the URL that's in the browser"): a card says you're live and hands over the link,
     * openvibe.live/@name, with one tap to copy (never the system share sheet, which takes a phone off this tab). It goes by itself after 20 seconds, a hand
     * or focus on it holds it, and it shows once per stream.
     */
    const CARD_MS = 20000;
    function celebrate(streamId) {
        const url = streamLink();
        if (!url) return false;
        try { const key = `ov-golive-card:${streamId || 'x'}`; if (streamId && sessionStorage.getItem(key)) return false; sessionStorage.setItem(key, '1'); } catch { /* still show it */ }
        document.querySelectorAll('.bcs-livecard').forEach((n) => n.remove());
        const copy = el('button', { type: 'button', class: 'bcs-gl-copy' }, icon('fa-copy'), el('span', { text: ' Copy link' }));
        const close = el('button', { type: 'button', class: 'bcs-gl-x', 'aria-label': 'Close' }, icon('fa-xmark'));
        const sub = el('p', { class: 'bcs-gl-sub', text: 'Share this link. It always opens your stream:' });
        const code = el('code', { text: (window.brandedAddress || ((u) => String(u).replace(/^https?:\/\//, '')))(url) });
        const bar = el('i');
        const card = el('div', { class: 'bcs-livecard', role: 'status', 'aria-live': 'polite' },
            el('div', { class: 'bcs-gl-burst', 'aria-hidden': 'true' }, ...Array.from({ length: 10 }, (_, i) => el('i', { style: `--a:${i * 36}deg;--d:${(i % 3) * 50}ms` }))),
            el('div', { class: 'bcs-gl-head' }, el('span', { class: 'bcs-gl-dot', 'aria-hidden': 'true' }), el('b', { text: 'You\u2019re live!' }), close),
            sub,
            el('div', { class: 'bcs-gl-link' }, code, copy),
            el('div', { class: 'bcs-gl-bar', 'aria-hidden': 'true' }, bar));
        document.body.append(card);
        let left = CARD_MS, last = Date.now(), held = false;
        const end = () => { clearInterval(timer); card.classList.add('is-out'); setTimeout(() => card.remove(), 260); };
        const timer = setInterval(() => {
            const now = Date.now();
            if (!held) left -= now - last;
            last = now;
            bar.style.transform = `scaleX(${Math.max(0, left / CARD_MS)})`;
            if (left <= 0 || !card.isConnected) end();
        }, 200);
        for (const ev of ['pointerenter', 'touchstart', 'focusin']) card.addEventListener(ev, () => { held = true; }, { passive: true });
        for (const ev of ['pointerleave', 'focusout']) card.addEventListener(ev, () => { held = false; last = Date.now(); });
        close.addEventListener('click', end);
        copy.addEventListener('click', () => copyLink(copy, { quiet: true }).then((ok) => {
            if (ok) { sub.textContent = 'Copied. Paste it in a group chat, on Discord or in a post.'; left = Math.min(left, 4000); return; }
            // No clipboard here: the link is selected, so a long press or Ctrl+C copies it.
            try { const r = document.createRange(); r.selectNodeContents(code); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); } catch { /* */ }
            sub.textContent = 'Press and hold the link to copy it.';
        }));
        return true;
    }

    // ── Staying on this tab ──
    // A phone pauses the camera of a tab it leaves, and the stream ends a minute later: every way out of the page
    // while live either stays in it (the viewer preview below), asks first (leaving), or says what happened.
    /** What viewers see, over the page: the channel in a frame, its sound off (the phone's mic would hear it). */
    function showViewer(url) {
        closeViewer();
        document.querySelectorAll('.bcs-livecard').forEach((n) => n.remove());   // the "You're live" card is done by now
        const frame = el('iframe', { class: 'bcs-viewer-frame', src: url, title: 'Your stream, as viewers see it' });
        const box = el('div', { class: 'bcs-viewer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'What viewers see' },
            el('div', { class: 'bcs-viewer-head' },
                el('div', null, el('b', { text: 'What viewers see' }), el('small', { text: 'A few seconds behind you, sound off. It plays your stream a second time: close it to save battery.' })),
                el('button', { type: 'button', class: 'bcs-x', 'aria-label': 'Close', onclick: closeViewer }, icon('fa-xmark'))),
            frame);
        st.viewer = el('div', { class: 'bcs-sheet-wrap bcs-center', onclick: (e) => { if (e.target === st.viewer) closeViewer(); } }, box);
        document.body.append(st.viewer);
        st.viewerMute = setInterval(() => {
            try { for (const m of frame.contentDocument.querySelectorAll('video, audio')) { m.muted = true; m.volume = 0; } } catch { /* not loaded yet */ }
        }, 400);
    }
    function closeViewer() {
        clearInterval(st.viewerMute);
        if (st.viewer) { st.viewer.remove(); st.viewer = null; }
    }
    window.addEventListener('beforeunload', (e) => {
        if (!localStream()) return;
        e.preventDefault();
        e.returnValue = 'You are live. Leaving this page ends your stream.';
    });
    let hiddenAt = 0;
    document.addEventListener('visibilitychange', () => {
        if (!localStream()) { hiddenAt = 0; return; }
        if (document.hidden) { hiddenAt = Date.now(); return; }
        if (hiddenAt && NARROW.matches && Date.now() - hiddenAt > 3000) say('Keep this tab open in front while you are live. A phone pauses the camera in other tabs and apps, and the stream ends after a minute.');
        hiddenAt = 0;
    });

    // ── Where people are watching (owner, 2026-10-26): the count adds up OpenVibe, Twitch, Kick and
    // YouTube (broadcast.js broadcastViewerPlaces), and a tap on it lists them (viewer-places.js), under the pill.
    function viewerPlaces() { return typeof broadcastViewerPlaces === 'function' ? broadcastViewerPlaces() : []; }
    function toggleViewers() {
        // Full screen with the chat as a column: the count opens who is watching in that column (Maticus: "you can go look at
        // guest list"), and again goes back to the chat.
        if (st.clean && columns()) { sideShow(st.side === 'viewers' ? 'chat' : 'viewers'); return; }
        if (!window.OVViewerPlaces) return;
        closeSheet();
        closeHealth();
        OVViewerPlaces.toggle($('bcs-viewers'), viewerPlaces, {
            below: true,
            // Restreams sit with the places they send to ("Also on 1" was a second chip for the same thing).
            extra: () => ({ title: 'Restreams', rows: restreamRows(), action: restreamRows().length ? { label: 'Manage restreams', onClick: () => { OVViewerPlaces.close(); openSheet('restreams'); } } : null }),
        });
    }

    // ── Full screen (12-13, Maticus streaming from his robot's phone: "one tap for full screen with chat/userlist or just
    // chat and viewer count and you can go look at guest list or something... and no massive red bar there") ──
    // One tap (the top bar's Full screen) hides every control and every warning flag but the small live pill and the count:
    // the picture, the chat (its column sideways, with the Viewers tab) and who is watching. The browser's own bars go too
    // (the Fullscreen API, where the browser allows it). A tap on the picture, or the same button, brings the controls back.
    function columns() { return document.body.classList.contains('bcs-columns') || matchMedia('(orientation: landscape) and (max-height: 520px)').matches; }
    function setClean(on) {
        st.clean = !!on;
        document.body.classList.toggle('bcs-clean', st.clean);
        const b = $('bcs-focus');
        if (b) {
            b.setAttribute('aria-pressed', String(st.clean));
            b.setAttribute('aria-label', st.clean ? 'Show the controls' : 'Full screen: only the picture, the chat and who is watching');
            const i = b.querySelector('i');
            if (i) i.className = `fa-solid ${st.clean ? 'fa-compress' : 'fa-expand'}`;
            const t = b.querySelector('.bcs-focus-t');
            if (t) t.textContent = st.clean ? 'Controls' : 'Full screen';
        }
        if (st.clean) {
            closeSheet();
            closeHealth();
            if (window.OVViewerPlaces) OVViewerPlaces.close();
            const d = document.documentElement;
            if (!document.fullscreenElement && d.requestFullscreen) d.requestFullscreen({ navigationUI: 'hide' }).catch(() => { /* the browser keeps its bars */ });
        } else if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
    }
    /** A tap on the picture brings the controls back (a double tap is the zoom's: wait to see which it is). */
    let cleanTap = 0;
    // A row is timed from receipt, independently of how long the viewer peeks at the chat.
    const CHAT_AGE_MS = 20000;
    // A later reconnect can restore a missing row with a newer server timestamp.
    // Keep its first receipt until we leave this room, independently of hydration.
    const chatReceipts = new Map();
    let receiptRoom, peekAt = -Infinity;
    let chatList, chatAgeObserver, chatAgeTimer = 0;
    function ageChatRows() {
        clearTimeout(chatAgeTimer);
        if (!chatList) return;
        const now = performance.now();
        if (receiptRoom !== chatList.dataset.room) {
            receiptRoom = chatList.dataset.room;
            chatReceipts.clear();
            peekAt = -Infinity;
        }
        let next = Infinity;
        function ageRow(row, id) {
            let receipt = row._bcsReceipt ?? chatReceipts.get(id);
            if (receipt == null) {
                receipt = now;
                if (row._chatHistoryAt !== undefined) {
                    const age = Date.now() - row._chatHistoryAt;
                    receipt -= Number.isFinite(age) && age >= 0 ? age : CHAT_AGE_MS;
                }
            }
            row._bcsReceipt = receipt;
            if (id) chatReceipts.set(id, receipt);
            const deadline = receipt + CHAT_AGE_MS;
            const left = (deadline <= peekAt ? peekAt + CHAT_AGE_MS : deadline) - now;
            row.classList.toggle('bcs-chat-aged', left <= 0);
            if (left > 0) next = Math.min(next, left);
            return left <= 0;
        }
        for (const row of chatList.children) {
            // Shared ov-scroll's rail and "Jump to the end" live in the list too (data-ov-scroll="overlay end"):
            // they are controls, not rows, and never age out.
            if (row.classList.contains('ovs-rail') || row.classList.contains('ovs-end')) continue;
            if (row.classList.contains('chat-stream-ev')) {
                let allAged = true;
                for (const event of row.children) {
                    const id = event.dataset.streamEvId;
                    if (!ageRow(event, id && 'event:' + id)) allAged = false;
                }
                row.classList.toggle('bcs-chat-aged', allAged);
            } else {
                ageRow(row, row.dataset.msgId || (row.dataset.deployId && 'deploy:' + row.dataset.deployId));
            }
        }
        if (next !== Infinity) chatAgeTimer = setTimeout(ageChatRows, Math.ceil(next));
    }
    function watchChatAge(list) {
        if (chatList === list) return;
        chatAgeObserver?.disconnect();
        chatList = list;
        if (list) {
            chatAgeObserver = new MutationObserver(ageChatRows);
            chatAgeObserver.observe(list, { childList: true, subtree: true });
        } else {
            chatAgeObserver = null;
            receiptRoom = undefined;
            chatReceipts.clear();
            peekAt = -Infinity;
        }
        ageChatRows();
    }
    function onChatPeek(e) {
        if (columns() || !matchMedia('(orientation: portrait)').matches) return;
        const side = $('bc-chat-sidebar');
        const list = side && side.querySelector('.chat-messages');
        if (!list) return;
        const r = list.getBoundingClientRect();
        if (!r.width || !r.height || e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
        // Reveal only after the click target is fixed; this tap cannot activate a newly shown link.
        peekAt = performance.now();
        ageChatRows();
    }
    function onPictureTap(e) {
        if (!st.clean || !st.root) return;
        if (e.target.closest('#bc-chat-sidebar, .bcs-top, button, a, input, textarea')) return;
        if (!e.target.closest('#bc-video-container, #bc-video-preview, .bcs')) return;
        clearTimeout(cleanTap);
        cleanTap = setTimeout(() => setClean(false), 280);
    }
    function onPictureDoubleTap() { clearTimeout(cleanTap); }

    // ── On its side: the chat as a column, and who is watching (12-12, Maticus, GrassBot 2:54: "when going live in
    // landscape mode, would be nice for the streamer to have full screen video with chat/USERS visable") ──
    // Two tabs at the column's head (shown sideways only, broadcast.css): Chat, and Viewers, the chat's own list of who
    // is here (its get-users answer, drawn by chat.js into the open .chat-users-panel), asked again every 10 s while shown.
    function askUsers() {
        try { if (typeof chatWs !== 'undefined' && chatWs && chatWs.readyState === 1) chatWs.send(JSON.stringify({ type: 'get-users' })); } catch { /* the chat is reconnecting */ }
        setTimeout(refresh, 900);   // the tab's count, once the answer is drawn
    }
    function sideShow(which) {
        st.side = which === 'viewers' ? 'viewers' : 'chat';
        document.body.classList.toggle('bcs-side-viewers', st.side === 'viewers');
        const panel = document.querySelector('#bc-chat-sidebar .chat-users-panel');
        if (panel) panel.classList.toggle('open', st.side === 'viewers');
        clearInterval(st.usersTimer);
        st.usersTimer = 0;
        if (st.side === 'viewers') { askUsers(); st.usersTimer = setInterval(askUsers, 10000); }
        const tabs = $('bcs-side-tabs');
        if (tabs) for (const b of tabs.querySelectorAll('[role="tab"]')) b.setAttribute('aria-selected', String(b.dataset.side === st.side));
    }
    function sideTabs() {
        const side = $('bc-chat-sidebar');
        if (!side || $('bcs-side-tabs')) return;
        const tab = (which, ico, label) => el('button', { type: 'button', role: 'tab', class: 'bcs-side-tab', 'data-side': which, 'aria-selected': String(which === 'chat'), onclick: () => sideShow(which) },
            icon(ico), el('span', { text: label }), which === 'viewers' ? el('b', { class: 'bcs-side-n', id: 'bcs-side-n', text: '' }) : null);
        side.prepend(el('div', { class: 'bcs-side-tabs', id: 'bcs-side-tabs', role: 'tablist', 'aria-label': 'Beside the picture' },
            tab('chat', 'fa-comment', 'Chat'), tab('viewers', 'fa-users', 'Viewers')));
        sideShow('chat');
    }
    function sideTabsGone() {
        clearInterval(st.usersTimer);
        st.usersTimer = 0;
        document.body.classList.remove('bcs-side-viewers');
        const panel = document.querySelector('#bc-chat-sidebar .chat-users-panel');
        if (panel) panel.classList.remove('open');
        const tabs = $('bcs-side-tabs');
        if (tabs) tabs.remove();
    }

    // ── The overlay ──
    function railButton(act, ico, label, onClick) {
        return el('button', { type: 'button', class: 'bcs-btn', 'data-act': act, onclick: onClick },
            el('span', { class: 'bcs-ico' }, icon(ico)), el('span', { class: 'bcs-lbl', text: label }));
    }
    function build() {
        // LIVE and the time were two pills saying one thing (owner, 2026-10-27): one red pill, its dot pulsing, the time in it.
        const top = el('div', { class: 'bcs-top' },
            el('div', { class: 'bcs-top-l' },
                el('span', { class: 'bcs-live', id: 'bcs-live', role: 'status' }, el('span', { class: 'bcs-live-dot', 'aria-hidden': 'true' }),
                    el('span', { class: 'bcs-live-t', id: 'bcs-time', text: '0:00' })),
                el('button', { type: 'button', class: 'bcs-pill bcs-viewers', id: 'bcs-viewers', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', onclick: toggleViewers },
                    icon('fa-eye'), el('b', { text: '0' }))),
            el('div', { class: 'bcs-top-r' },
                el('button', { type: 'button', class: 'bcs-pill bcs-focus', id: 'bcs-focus', 'aria-pressed': 'false', 'aria-label': 'Full screen: only the picture, the chat and who is watching', onclick: () => setClean(!st.clean) },
                    icon('fa-expand'), el('span', { class: 'bcs-focus-t', text: 'Full screen' })),
                el('button', { type: 'button', class: 'bcs-pill bcs-health', id: 'bcs-health', 'aria-expanded': 'false', 'aria-controls': 'bc-stats-overlay', onclick: toggleHealth },
                    el('span', { class: 'bcs-dot', 'aria-hidden': 'true' }), el('span', { class: 'bcs-health-t', text: 'Connecting' })),
                el('button', { type: 'button', class: 'bcs-end', id: 'bcs-end', onclick: openConfirm }, 'End')));
        const rail = el('div', { class: 'bcs-rail', role: 'toolbar', 'aria-label': 'Live controls', 'aria-orientation': 'vertical' },
            flipButton(),
            railButton('mic', 'fa-microphone', 'Mic', toggleMic),
            railButton('cam', 'fa-video', 'Camera', toggleCamera),
            railButton('light', 'fa-bolt', 'Light', toggleLight),
            railButton('chat', 'fa-comment', 'Chat', () => { st.chatHidden = !st.chatHidden; refresh(); }),
            railButton('clip', 'fa-scissors', 'Clip', () => quickClip(30)),
            railButton('captions', 'fa-align-left', 'Captions', toggleCaptionsPanel),
            railButton('more', 'fa-ellipsis', 'More', () => openSheet()));
        // While the camera starts or a recovery reopens it, the picture says so instead of freezing on its last frame.
        const stateCard = el('div', { class: 'bcs-state', id: 'bcs-state', hidden: true, role: 'status' },
            el('span', { class: 'bcs-state-spin', 'aria-hidden': 'true' }), el('b', { class: 'bcs-state-t' }), el('small', { class: 'bcs-state-d' }));
        return el('div', { class: 'bcs', id: 'bc-studio' }, top, el('div', { class: 'bcs-flags', id: 'bcs-flags', 'aria-live': 'polite' }), rail,
            el('div', { class: 'bcs-zoom', id: 'bcs-zoom', hidden: true, 'aria-live': 'polite' }), captionsPanel(), stateCard);
    }

    // ── Live captions (M30): engines behind one interface (live-captions.js, /v1/audio/stream's
    // sibling client). The words preview here on the studio; travelling them to viewers is step 4.
    // Web Speech is offered only with its note on screen, and pressing "Turn captions on" while it
    // shows is the opt-in for that engine — it never starts by itself. ──
    const CAPTIONS_KEY = 'ov_bc_captions';
    const CAPTIONS_MUTED_NOTE = 'Your mic is muted. Unmute it to turn captions on.';
    function captionsApi() { return window.OpenVibeLiveCaptions || null; }
    // ONE options builder for the picker and for start (Review 4): the server engine tests
    // available only WITH a transport, so testing it without one disabled the fallback in
    // the real UI. The transport rides the signaling socket (broadcast.js) and is built the
    // same way here as at start; an explicit OV_LIVE_CAPTIONS_CONFIG.transport still wins.
    function captionsOptions() {
        const cfg = window.OV_LIVE_CAPTIONS_CONFIG || {};
        const transport = cfg.transport || (typeof window.OVLiveCaptionsTransport === 'function' ? window.OVLiveCaptionsTransport(activeId()) : null);
        return { ...cfg, transport };
    }
    function captionsEnabled() { return window.__bcCaptionsEnabled === true; }
    function captionsPanel() {
        const sel = el('select', { id: 'bcs-cap-engine', class: 'bcs-cap-sel', 'aria-label': 'Captions from' });
        sel.addEventListener('change', () => refreshCaptionsPanel(true));
        return el('div', { class: 'bcs-captions', id: 'bcs-captions', hidden: true, role: 'group', 'aria-label': 'Live captions' },
            el('div', { class: 'bcs-cap-row' },
                el('label', { class: 'bcs-cap-lbl', for: 'bcs-cap-engine' }, 'Captions from'), sel),
            el('p', { class: 'bcs-cap-note', id: 'bcs-cap-note' }),
            el('p', { class: 'bcs-cap-note', id: 'bcs-cap-where' }),
            el('p', { class: 'bcs-cap-preview', id: 'bcs-cap-preview', 'aria-live': 'polite' }, 'Your words will preview here.'),
            el('div', { class: 'bcs-cap-row' },
                el('button', { type: 'button', class: 'bcs-cap-btn', id: 'bcs-cap-toggle', onclick: toggleCaptions }, 'Turn captions on'),
                el('small', { class: 'bcs-cap-stats', id: 'bcs-cap-stats' })));
    }
    function refreshCaptionsPanel(keepChoice) {
        const api = captionsApi();
        const sel = $('bcs-cap-engine');
        const note = $('bcs-cap-note');
        if (!api || !sel) return;
        const current = keepChoice ? sel.value : '';
        let saved = '';
        try { saved = (JSON.parse(localStorage.getItem(CAPTIONS_KEY) || '{}') || {}).engine || ''; } catch { saved = ''; }
        const list = api.engineList(api.detectCapabilities(), captionsOptions());
        sel.replaceChildren(...list.map((e) => {
            const o = document.createElement('option');
            o.value = e.id;
            o.textContent = e.available ? e.label : `${e.label} — unavailable`;
            o.disabled = !e.available;
            return o;
        }));
        const hit = list.find((e) => e.id === (current || saved) && e.available) || list.find((e) => e.available);
        if (hit) sel.value = hit.id;
        const shown = list.find((e) => e.id === sel.value) || list[0];
        if (note) note.textContent = shown ? (shown.available ? shown.note : shown.reason) : '';
        const where = $('bcs-cap-where');
        if (where) where.textContent = `Viewers see your words on the picture.${window.ovRestreamCaptions && window.ovRestreamCaptions.offered() ? ' Restreams with captions on get them too.' : ''}`;
        const btn = $('bcs-cap-toggle');
        if (btn) {
            btn.disabled = !list.some((e) => e.available);
            if (!st.captionsBusy) btn.textContent = st.captionsSession ? 'Turn captions off' : 'Turn captions on';
        }
    }
    function toggleCaptionsPanel() {
        const panel = $('bcs-captions');
        if (!panel) return;
        panel.hidden = !panel.hidden;
        if (!panel.hidden) refreshCaptionsPanel(false);
    }
    /** The same panel on the page itself, under its row of controls (a computer, or a phone with the studio closed). */
    function pageCaptions() {
        const host = $('bc-captions-host');
        if (!host || st.root) return;
        if (!$('bcs-captions')) {
            const panel = captionsPanel();
            panel.classList.add('is-page');
            host.append(panel);
        }
        toggleCaptionsPanel();
        syncDesktopButtons();
    }
    /** What ends captions by itself, in the studio and on the page alike. */
    function captionsGuard() {
        if (!st.captionsSession) return;
        if (!captionsEnabled()) stopCaptions('Captions stopped: they are not enabled on this server.');
        else if (!localStream()) stopCaptions('Captions stopped: the microphone stream ended.');
        else if (st.micOff) stopCaptions('Captions stopped: your mic is muted. Turn them on again after you unmute.');
    }
    function captionStatsText() {
        const s = st.captionsSession && st.captionsSession.stats();
        if (!s || !s.engineId) return '';
        const bits = [`${s.cues} caption${s.cues === 1 ? '' : 's'}`];
        if (typeof s.lastLatencyMs === 'number') bits.push(`last took ${Math.round(s.lastLatencyMs)} ms`);
        return bits.join(' · ');
    }
    function stopCaptions(note) {
        if (st.captionsSession) { try { st.captionsSession.stop(); } catch { /* already gone */ } st.captionsSession = null; }
        const btn = $('bcs-cap-toggle');
        if (btn) btn.textContent = 'Turn captions on';
        const stats = $('bcs-cap-stats');
        if (stats) stats.textContent = '';
        if (note) { const n = $('bcs-cap-note'); if (n) n.textContent = note; }
        refresh();
        syncDesktopButtons();
    }
    /** Is this captions session still the visible slot's live one (Review 6)? Delayed cues,
     *  stats and errors from a session whose slot was switched away from — or which a newer
     *  session replaced — must not paint over the current slot's preview. The SEND path is
     *  deliberately not gated by this: cues always travel to the stream their session
     *  started on, whichever slot is visible when they land. */
    function captionSessionCurrent(session, sessionStreamId) {
        return Boolean(session) && st.captionsSession === session && activeId() === sessionStreamId;
    }
    /** The language of the words in the preview (plan 67): the cue's own tag, so a screen reader
     *  voices them in that language, or '' (unknown) when the cue has none or a malformed one,
     *  never the tag of the line before it or the page's language. */
    function captionPreviewLang(cue) {
        const l = cue && cue.lang;
        return typeof l === 'string' && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(l) ? l.toLowerCase() : '';
    }
    async function toggleCaptions() {
        if (st.captionsSession) { stopCaptions(); return; }
        if (st.captionsBusy) return;
        const api = captionsApi();
        const note = $('bcs-cap-note');
        const btn = $('bcs-cap-toggle');
        if (!api) { if (note) note.textContent = 'Captions are not available on this page.'; return; }
        if (!captionsEnabled()) { if (note) note.textContent = 'Captions are not enabled on this server.'; return; }
        // Muted means nobody gets your words (12-23): browser voices listen to the default mic, not
        // the muted track, so captions never start while the mic is off.
        if (st.micOff) { if (note) note.textContent = CAPTIONS_MUTED_NOTE; return; }
        const cfg = captionsOptions();
        const engineId = ($('bcs-cap-engine') || {}).value || '';
        const entry = api.engineList(api.detectCapabilities(), cfg).find((e) => e.id === engineId);
        if (!entry || !entry.available) {
            if (note) note.textContent = (entry && entry.reason) || 'That caption engine cannot run here.';
            return;
        }
        const stream = localStream();
        const def = api.engineById(engineId);
        if (def && def.needsAudio && (!stream || !stream.getAudioTracks().length)) {
            if (note) note.textContent = 'No microphone track in this stream. Add a mic above, or use browser built-in voices.';
            return;
        }
        const gen0 = studioMountGen;
        const sessionStreamId = activeId();   // bound for the session's life (Review 5)
        const bound = {};                      // the session object, once createSession returns it
        st.captionsBusy = true;
        if (btn) btn.textContent = 'Starting…';
        try {
            const session = api.createSession({
                stream, engineId, lang: (navigator.language || 'en'),
                optIn: entry.id === 'webspeech',   // the note is on screen; pressing the button is the go-ahead
                transport: cfg.transport,
                modelUrl: cfg.modelUrl, loadModel: cfg.loadModel,
                onCue: (cue) => {
                    const pv = $('bcs-cap-preview');
                    if (pv && cue && cue.text && captionSessionCurrent(bound.session, sessionStreamId)) { pv.textContent = cue.text; pv.lang = captionPreviewLang(cue); }
                    // Travel with the stream (step 4): browser-engine words go out now; server
                    // cues are already relayed by the server that recognised them. Always to the
                    // stream this session STARTED on (Review 5), never to whatever slot is
                    // current when the cue lands.
                    // Fenced after unmount (05:16): a cue landing when the studio is
                    // gone (or this session was stopped/replaced) never sends.
                    // Never while muted (12-23): checked again at each send, not only when Mute is pressed.
                    if (cue && cue.final && cue.engine !== 'server' && typeof window.OVLiveCaptionsSendCue === 'function'
                        && bound.session && st.captionsSession === bound.session && !st.micOff) {
                        window.OVLiveCaptionsSendCue(sessionStreamId, cue);
                    }
                    const stats = $('bcs-cap-stats');
                    if (stats && captionSessionCurrent(bound.session, sessionStreamId)) stats.textContent = captionStatsText();
                },
                onError: (e) => {
                    if (!captionSessionCurrent(bound.session, sessionStreamId)) return;
                    const n = $('bcs-cap-note');
                    if (n) n.textContent = `Captions: ${(e && e.message) || e}`;
                },
            });
            bound.session = session;
            await session.start();
            if (gen0 !== studioMountGen) {   // unmounted while starting (04:46): stop, never assign
                try { session.stop(); } catch { /* already gone */ }
                return;
            }
            if (st.micOff) {   // muted while it started (12-23): stop, never assign
                try { session.stop(); } catch { /* already gone */ }
                if (activeId() === sessionStreamId) {
                    if (note) note.textContent = CAPTIONS_MUTED_NOTE;
                    if (btn) btn.textContent = 'Turn captions on';
                }
                return;
            }
            st.captionsSession = session;
            try { localStorage.setItem(CAPTIONS_KEY, JSON.stringify({ engine: session.engineId })); } catch { /* a private window keeps nothing */ }
            if (captionSessionCurrent(session, sessionStreamId)) {
                if (btn) btn.textContent = 'Turn captions off';
                refresh();
                syncDesktopButtons();
            }
        } catch (e) {
            if (activeId() === sessionStreamId) {
                if (note) note.textContent = (e && e.message) || 'Captions could not start.';
                if (btn) btn.textContent = 'Turn captions on';
            }
        } finally {
            st.captionsBusy = false;
        }
    }

    function mount() {
        document.body.classList.add('bc-studio-on');
        // Asked for on a bigger screen (a tablet, a computer): the chat as a column beside the picture, as sideways on a phone.
        document.body.classList.toggle('bcs-columns', !NARROW.matches);
        document.addEventListener('click', onPictureTap, true);
        document.addEventListener('click', onChatPeek, true);
        document.addEventListener('dblclick', onPictureDoubleTap, true);
        const onPage = $('bcs-captions');
        if (onPage) onPage.remove();
        st.root = build();
        document.body.append(st.root);
        attachZoom();
        // The overlay chat replaces the phone chat sheet.
        try { if (typeof _bcMobileChatOpen !== 'undefined' && _bcMobileChatOpen && typeof toggleBroadcastMobileChat === 'function') toggleBroadcastMobileChat(); } catch { /* not open */ }
        // The studio chat has no emote or GIF buttons: a picker opened before it would have no way to close.
        try { if (typeof closeEmotePicker === 'function') closeEmotePicker(); if (typeof closeGifPicker === 'function') closeGifPicker(); } catch { /* none open */ }
        const v = $('bc-video-preview');
        if (v) v.play().catch(() => {});
        const msgs = $('bc-chat-messages');
        if (msgs) msgs.scrollTop = msgs.scrollHeight;
        sideTabs();
        loadCameras().then(() => refresh(), () => {});
        refresh();
    }
    function unmount() {
        studioMountGen++;
        // Closed while the stream goes on here (Full screen left, the phone's full page): captions go on, and the page's button says so.
        if (!(sessionHere() && localStream())) stopCaptions();
        sideTabsGone();
        if (window.OVViewerPlaces) OVViewerPlaces.close();
        closeHealth();
        closeSheet();
        closeConfirm();
        closeViewer();
        document.body.classList.remove('bc-studio-on', 'bc-studio-chat-off', 'bcs-columns');
        document.removeEventListener('click', onPictureTap, true);
        document.removeEventListener('click', onChatPeek, true);
        watchChatAge(null);
        document.removeEventListener('dblclick', onPictureDoubleTap, true);
        clearTimeout(cleanTap);
        if (st.clean) setClean(false);
        detachZoom();
        if (st.root) st.root.remove();
        st.root = null;
        const v = $('bc-video-preview');
        if (v) { v.classList.remove('bcs-mirror'); v.play().catch(() => {}); }
    }

    function text(id) { const n = $(id); return n ? n.textContent.trim() : ''; }
    /** Each restream and its state, read from the page's restream panels: [{ name, state: 'ok'|'warn'|'bad'|'idle', text }]. */
    function restreamRows() {
        const rows = [];
        const stateOf = (n) => n.querySelector('.bc-restream-status-live') ? ['ok', 'Live']
            : n.querySelector('.bc-restream-status-starting') ? ['warn', 'Connecting']
                : n.querySelector('.bc-restream-status-error, .bc-restream-status-failed') ? ['bad', 'Failed'] : ['idle', 'Off'];
        const panel = $('bc-restream-control');
        if (panel && panel.style.display !== 'none') {
            for (const r of panel.querySelectorAll('.bc-restream-row')) {
                const nameEl = r.querySelector('.bc-restream-name');
                const name = nameEl ? (nameEl.firstChild && nameEl.firstChild.nodeType === 3 ? nameEl.firstChild.textContent : nameEl.textContent).trim() : 'Restream';
                const [state, text] = stateOf(r);
                rows.push({ name, state, text });
            }
        }
        return rows;
    }
    function restreamSummary() {
        const scope = [$('bc-restream-control')].filter((n) => n && n.style.display !== 'none');
        let live = 0, starting = 0, failed = 0;
        for (const n of scope) {
            live += n.querySelectorAll('.bc-restream-status-live').length;
            starting += n.querySelectorAll('.bc-restream-status-starting').length;
            failed += n.querySelectorAll('.bc-restream-status-error, .bc-restream-status-failed').length;
        }
        if (failed) return { cls: 'is-bad', text: failed === 1 ? 'Restream failed' : `${failed} restreams failed` };
        if (starting) return { cls: 'is-warn', text: 'Restream connecting' };
        if (live) return { cls: 'is-ok', text: `Also on ${live}` };
        return null;
    }
    const HEALTH = {
        good: ['is-ok', 'Good'], fair: ['is-warn', 'Weak'], weak: ['is-warn', 'Weak'], poor: ['is-bad', 'Poor'], offline: ['is-bad', 'Offline'],
        connecting: ['is-warn', 'Connecting'], measuring: ['is-warn', 'Checking'],
        'no picture': ['is-bad', 'No picture'],   // the server gets no video while the camera is on (ingest-health)
    };

    /** Brings the overlay up to date with the page (once a second, and after every action). */
    function refresh() {
        // The Viewers tab counts the list it shows (the chat's get-users answer, chat.js _chatUsersData); before one came, the
        // stream's own count from the top pill.
        {
            const n = $('bcs-side-n');
            let c = '';
            try { if (typeof _chatUsersData !== 'undefined' && _chatUsersData) c = String((_chatUsersData.logged || []).length + (Number(_chatUsersData.anonCount) || 0)); } catch { /* chat.js not here */ }
            if (!c) { const v = document.querySelector('#bcs-viewers b'); c = v ? v.textContent : ''; }
            if (n) n.textContent = c;
        }
        applyTracks();
        syncDesktopButtons();
        if (!st.root) return;
        document.body.classList.toggle('bc-studio-chat-off', st.chatHidden);
        // 0:05:07 → 5:07 while under an hour; while the camera starts or comes back, the pill says so.
        const ph = phase();
        const up = /^(\d+):(\d\d):(\d\d)$/.exec(text('bc-uptime'));
        const time = up ? (up[1] === '0' ? `${Number(up[2])}:${up[3]}` : `${up[1]}:${up[2]}:${up[3]}`) : (text('bc-uptime') || '0:00');
        const livePill = $('bcs-live');
        livePill.dataset.phase = ph || 'live';
        $('bcs-time').textContent = ph === 'starting' ? 'Starting' : time;
        livePill.setAttribute('aria-label', ph === 'starting' ? 'Starting your stream' : `Live for ${time}`);
        const stateCard = $('bcs-state');
        const stateText = ph === 'starting' ? ['Starting your camera…', 'Viewers see you in a moment']
            : ph === 'recovering' ? ['Reconnecting your camera…', 'You are still live; viewers wait a few seconds'] : null;
        stateCard.hidden = !stateText;
        if (stateText) { stateCard.querySelector('.bcs-state-t').textContent = stateText[0]; stateCard.querySelector('.bcs-state-d').textContent = stateText[1]; }
        const viewers = $('bcs-viewers').querySelector('b');
        viewers.textContent = text('bc-viewer-count') || '0';
        const places = viewerPlaces();
        const where = places.length > 1 && window.OVViewerPlaces ? `: ${OVViewerPlaces.summary(places)}` : '';
        const aiN = places.filter((p) => p.key === 'ai').reduce((n, p) => n + (Number(p.count) || 0), 0);
        const aiWords = aiN > 0 ? ` · ${aiN} AI` : '';
        $('bcs-viewers').title = `${viewers.textContent} watching now${aiWords}${where}`;
        $('bcs-viewers').setAttribute('aria-label', `${viewers.textContent} watching now${aiWords}${where}. Show where`);

        // A restream connecting or failed marks the viewers pill; its list is in the pill's panel.
        const rs = restreamSummary();
        $('bcs-viewers').dataset.rs = rs ? rs.cls.replace('is-', '') : '';
        if (rs && rs.cls !== 'is-ok') $('bcs-viewers').setAttribute('aria-label', `${viewers.textContent} watching now${aiWords}${where}. ${rs.text}. Show where`);
        if (window.OVViewerPlaces && OVViewerPlaces.isOpen()) OVViewerPlaces.update();

        const conn = $('bc-connection-status');
        const bad = conn && conn.classList.contains('bc-status-bad');
        const [cls, label] = ph === 'recovering' || bad ? ['is-bad', 'Reconnecting'] : ph === 'starting' ? ['is-warn', 'Starting']
            : (HEALTH[text('bc-stat-health').toLowerCase()] || ['is-warn', 'Connecting']);
        const health = $('bcs-health');
        health.className = `bcs-pill bcs-health ${cls}`;
        health.querySelector('.bcs-health-t').textContent = label;
        health.setAttribute('aria-label', `Connection: ${label}. Show stream health`);

        const set = (act, { on, ico, label: lbl, hidden, busy }) => {
            const b = st.root.querySelector(`[data-act="${act}"]`);
            if (!b) return;
            b.hidden = !!hidden;
            if (on !== undefined) b.setAttribute('aria-pressed', on ? 'true' : 'false');
            if (ico) b.querySelector('i').className = `fa-solid ${ico}`;
            if (lbl) b.querySelector('.bcs-lbl').textContent = lbl;
            b.classList.toggle('is-off', act === 'mic' ? st.micOff : act === 'cam' ? st.camOff : false);
            b.classList.toggle('is-busy', !!busy);
        };
        set('flip', { hidden: st.cameras === 1 || screenSharing(), busy: st.busy, ico: st.busy ? 'fa-spinner fa-spin' : 'fa-camera-rotate' });
        // More than two cameras: a small "+" on Flip says holding it lists them.
        const moreCams = st.root.querySelector('.bcs-more-cams');
        if (moreCams) moreCams.hidden = st.choices.length <= 2;
        const flipBtn = st.root.querySelector('[data-act="flip"]');
        if (flipBtn) flipBtn.setAttribute('aria-label', st.choices.length > 2 ? 'Flip camera. Hold to choose a camera' : 'Flip camera');
        const silent = noMic();
        set('mic', { on: st.micOff || silent, ico: st.micOff || silent ? 'fa-microphone-slash' : 'fa-microphone', label: silent ? 'No mic' : st.micOff ? 'Unmute' : 'Mute' });
        const micBtn = st.root.querySelector('[data-act="mic"]');
        if (micBtn) { micBtn.classList.toggle('is-off', st.micOff || silent); micBtn.setAttribute('aria-label', silent ? 'No microphone in this stream. How to add one' : st.micOff ? 'Unmute' : 'Mute'); }
        set('cam', { on: st.camOff, ico: st.camOff ? 'fa-video-slash' : 'fa-video', label: st.camOff ? 'Camera on' : 'Camera' });
        set('light', { hidden: !torchCapable(), on: st.torch, label: st.torch ? 'Light off' : 'Light' });
        set('chat', { on: !st.chatHidden, ico: st.chatHidden ? 'fa-comment-slash' : 'fa-comment', label: st.chatHidden ? 'Show chat' : 'Chat' });
        set('captions', { on: !!st.captionsSession, hidden: !captionsEnabled(), label: 'Captions' });
        captionsGuard();

        const flags = [];
        // No microphone at all (a robot's phone streams without one): said for a few seconds when it starts, then the Mic
        // button keeps saying "No mic" (12-13, Maticus: "no massive red bar there"). Muting yourself stays said: you did it.
        if (silent && !st.noMicSince) st.noMicSince = Date.now();
        if (!silent) st.noMicSince = 0;
        if (silent && Date.now() - st.noMicSince < NO_MIC_NOTE_MS) flags.push(['fa-microphone-slash', 'No microphone: viewers hear nothing']);
        else if (st.micOff) flags.push(['fa-microphone-slash', 'Mic off: viewers hear nothing']);
        if (st.camOff) flags.push(['fa-video-slash', 'Camera off: viewers see black']);
        const v = $('bc-video-preview');
        // What only informs (a hidden or mirrored preview) is calm glass, and "mirrored" says it for 6 seconds each time
        // the mirror comes on, then leaves the picture (11-29, the owner's phone: a red "Preview mirrored" pill sat over
        // his face for the whole stream, looking like a fault). What is wrong (no sound, no picture) stays red.
        const isMirrored = !!(v && v.style.display !== 'none' && mirrored());
        const now = Date.now();
        if (!isMirrored) st.mirrorSince = 0; else if (!st.mirrorSince) st.mirrorSince = now;
        if (v && v.style.display === 'none') flags.push(['fa-eye-slash', 'Preview hidden, still live', 'info']);
        else if (isMirrored && now - st.mirrorSince < MIRROR_NOTE_MS) flags.push(['fa-left-right', 'Preview mirrored: viewers see it the right way', 'info']);
        const box = $('bcs-flags');
        const sig = JSON.stringify(flags);
        if (box.dataset.sig !== sig) {
            box.dataset.sig = sig;
            box.replaceChildren(...flags.map(([i, t, kind]) => el('span', { class: kind === 'info' ? 'bcs-flag is-info' : 'bcs-flag' }, icon(i), t)));
            // 12-20: the camera notes stack under these flags, never on top of them (they shared the same top)
            document.body.style.setProperty('--bcs-flags-h', flags.length ? `${box.offsetHeight + 8}px` : '8px');
        }
        if (v) v.classList.toggle('bcs-mirror', mirrored());
    }

    // ── Desktop row: the same Mute / Camera off / Flip ──
    function syncDesktopButtons() {
        captionsGuard();
        const live = !!localStream();
        const cc = $('bc-btn-captions');
        if (cc) {
            const host = $('bc-captions-host'), panel = $('bcs-captions'), on = !!st.captionsSession;
            cc.style.display = live && captionsEnabled() ? '' : 'none';
            if (host) host.hidden = !live;
            cc.classList.toggle('is-on', on);
            cc.setAttribute('aria-expanded', panel && !st.root && !panel.hidden ? 'true' : 'false');
            cc.replaceChildren(icon('fa-closed-captioning'), on ? ' Captions on' : ' Captions');
        }
        const mic = $('bc-btn-mic-mute');
        if (mic) {
            mic.style.display = live && !screenSharing() ? '' : 'none';
            mic.classList.toggle('bc-ctrl-btn-active', st.micOff);
            mic.setAttribute('aria-pressed', st.micOff ? 'true' : 'false');
            mic.replaceChildren(icon(st.micOff ? 'fa-microphone-slash' : 'fa-microphone'), st.micOff ? ' Unmute' : ' Mute');
        }
        const cam = $('bc-btn-cam-off');
        if (cam) {
            cam.style.display = live && !screenSharing() ? '' : 'none';
            cam.classList.toggle('bc-ctrl-btn-active', st.camOff);
            cam.setAttribute('aria-pressed', st.camOff ? 'true' : 'false');
            cam.replaceChildren(icon(st.camOff ? 'fa-video-slash' : 'fa-video'), st.camOff ? ' Camera on' : ' Camera off');
        }
        const fl = $('bc-btn-flip');
        if (fl) fl.style.display = live && !screenSharing() && st.cameras > 1 ? '' : 'none';
        const back = $('bcs-return');
        if (back) back.hidden = !(NARROW.matches && sessionHere() && st.dismissedFor === activeId());
    }

    // ── More ──
    // ── Video quality, changed while live (owner, 2026-10-25: "adjustable settings for mobile") ──
    // Resolution and frame rate apply at once (the camera and the encoder, no restart: broadcast.js
    // applyBroadcastQuality) and become the slot's defaults. Battery saver is this phone's own setting.
    const RES_KBPS = { '480': 1200, '720': 2500, '1080': 4500 };
    const suggestedKbps = (res, fps) => Math.round(((RES_KBPS[res] || 2500) * (Number(fps) >= 50 ? 1.5 : 1)) / 100) * 100;
    let qualityQueue = Promise.resolve();
    function videoSection() {
        const s = broadcastState.settings;
        const saver = typeof batterySaverOn === 'function' && batterySaverOn();
        const seg = (label, options, current, key) => el('div', { class: 'bcs-seg', role: 'group', 'aria-label': label },
            ...options.map(([v, text]) => el('button', {
                type: 'button', class: 'bcs-seg-b', 'aria-pressed': String(!saver && String(current) === v), disabled: saver,
                onclick: () => setQuality({ [key]: v }),
            }, text)));
        return el('div', { class: 'bcs-sec bcs-video', id: 'bcs-video' },
            el('div', { class: 'bcs-video-head' }, el('h3', { text: 'Video' }), el('small', { class: 'bcs-video-now', id: 'bcs-video-now', 'aria-live': 'polite' })),
            seg('Resolution', [['480', '480p'], ['720', '720p'], ['1080', '1080p']], s.broadcastRes, 'broadcastRes'),
            seg('Frame rate', [['30', '30 fps'], ['60', '60 fps']], s.broadcastFps, 'broadcastFps'),
            el('div', { class: 'bcs-row' },
                el('div', null, el('b', { id: 'bcs-saver-t', text: 'Battery saver' }), el('small', { text: '480p at 30 fps: a cooler phone and a longer stream' })),
                el('button', { type: 'button', class: 'bcs-switch', role: 'switch', 'aria-checked': String(saver), 'aria-labelledby': 'bcs-saver-t',
                    onclick: () => setQuality({ batterySaver: !saver }) }, el('span', { class: 'bcs-switch-k', 'aria-hidden': 'true' }))));
    }
    function showVideoNow(info) {
        const n = $('bcs-video-now');
        if (!n || !info || !info.width) return;
        n.textContent = `Sending ${info.width}×${info.height} · ${info.fps} fps${info.codec ? ` · ${info.codec}` : ''}`;
    }
    function setQuality(patch) {
        const s = broadcastState.settings;
        if ('batterySaver' in patch) setBatterySaver(patch.batterySaver);
        else {
            Object.assign(s, patch);
            s.broadcastBps = String(suggestedKbps(String(s.broadcastRes), s.broadcastFps));
            if (typeof saveBroadcastSettings === 'function') saveBroadcastSettings();
            const ss = streamState();
            const msId = ss && ss.streamData ? ss.streamData.managed_stream_id : null;
            if (typeof _wsRememberQuality === 'function') _wsRememberQuality(msId, { resolution: s.broadcastRes, fps: s.broadcastFps, bitrate: s.broadcastBps }).catch(() => {});
        }
        const old = $('bcs-video');
        if (old) old.replaceWith(videoSection());
        qualityQueue = qualityQueue.then(() => applyBroadcastQuality()).then(showVideoNow, () => {});
    }

    function tile(ico, label, onClick, hint) {
        return el('button', { type: 'button', class: 'bcs-tile', onclick: onClick },
            icon(ico), el('span', { class: 'bcs-tile-t', text: label }), hint ? el('small', { text: hint }) : null);
    }
    /** The full page, optionally scrolled to `target` (a selector); a button brings the studio back. */
    function leave(target) {
        st.dismissedFor = activeId();
        // Leaving for the whole page takes the "You're live" card along (12-12, Maticus: "full page is broken": it stayed
        // over the page, on the warnings and the controls).
        document.querySelectorAll('.bcs-livecard').forEach((n) => n.remove());
        st.forced = false;   // a Full screen asked for on the full page ends here too
        unmount();
        ensureReturn();
        syncDesktopButtons();
        if (target) { const n = document.querySelector(target); if (n) n.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    }
    /* "● You're live · Back to the studio" (plan L23 R5, owner 2026-10-31): moving around the site never stops the
       broadcast, so on every other page a pill under the navbar says the stream is still on and takes the streamer
       back in one tap. */
    function syncLivePill() {
        const show = !!localStream() && !onBroadcastPage();
        let pill = $('bc-live-pill');
        if (!show) { if (pill) pill.hidden = true; return; }
        if (!pill) {
            pill = el('button', { type: 'button', class: 'bc-live-pill', id: 'bc-live-pill',
                onclick: () => { if (typeof navigate === 'function') navigate('/broadcast'); else location.href = '/broadcast'; } },
            el('span', { class: 'bc-live-pill-dot', 'aria-hidden': 'true' }), el('b', { text: "You're live" }), el('span', { text: 'Back to the studio' }));
            document.body.append(pill);
        }
        pill.hidden = false;
    }

    function ensureReturn() {
        if ($('bcs-return')) return;
        document.body.append(el('button', { type: 'button', class: 'bcs-return', id: 'bcs-return', hidden: true,
            onclick: () => { st.dismissedFor = null; tick(); } }, icon('fa-mobile-screen'), ' Back to live studio'));
    }

    function openSheet(section) {
        closeSheet();
        if (window.OVViewerPlaces) OVViewerPlaces.close();
        st.lastFocus = document.activeElement;
        const ss = streamState();
        const title = (ss && ss.streamData && ss.streamData.title) || 'Your stream';
        const user = typeof currentUser !== 'undefined' && currentUser ? currentUser.username : '';
        const preview = $('bc-video-preview');
        const previewHidden = preview && preview.style.display === 'none';
        const canScreen = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) && typeof toggleScreenShare === 'function';
        const after = (fn) => () => { closeSheet(); fn(); };

        const grid = el('div', { class: 'bcs-grid' },
            tile('fa-tv', 'Watch as a viewer', after(() => openViewerPreview())),
            tile('fa-camera', 'Cameras', after(() => openCameras()), st.choices.length > 2 ? `${st.choices.length} on this phone` : null),
            canScreen ? tile('fa-display', screenSharing() ? 'Stop sharing screen' : 'Share screen', after(() => toggleScreenShare())) : null,
            tile('fa-film', 'Media requests', after(() => toggleMediaPip())),
            tile('fa-scissors', 'Clip last minute', after(() => quickClip(60))),
            tile(previewHidden ? 'fa-eye' : 'fa-eye-slash', previewHidden ? 'Show my preview' : 'Hide my preview', after(() => toggleBroadcastPreview()), previewHidden ? null : 'Saves battery'),
            // 12-20 (the owner, on this tile beside "Watch as a viewer": "why two"): it says what it is and whether it is on
            tile('fa-left-right', mirrorWanted() ? 'Mirror my preview: on' : 'Mirror my preview: off', after(() => toggleMirror()), mirrorWanted() ? 'Only you see it mirrored' : 'Like a selfie; viewers always see it right'),
            tile('fa-sliders', 'All settings', after(() => leave('#bc-live-section .bc-settings-group'))),
            tile('fa-up-right-and-down-left-from-center', 'Full page', after(() => leave())));

        const voice = el('div', { class: 'bcs-row' },
            el('div', null, el('b', { text: 'Chat read aloud' }), el('small', { text: 'Messages are spoken on this device' })),
            el('div', { class: 'bcs-row-acts' },
                el('button', { type: 'button', class: 'bcs-chip', onclick: () => testTTS() }, 'Test'),
                el('button', { type: 'button', class: 'bcs-chip', onclick: () => cancelTTS() }, 'Skip current')));

        const restreams = el('div', { class: 'bcs-sec', id: 'bcs-restreams' }, el('h3', { text: 'Restreams' }));
        for (const id of ['bc-restream-control']) {
            const n = $(id);
            if (!n || n.style.display === 'none' || !n.childElementCount) continue;
            const mark = document.createComment(`bc-studio:${id}`);
            n.before(mark);
            st.parked.push({ node: n, mark });
            restreams.append(n);
        }

        const sheet = el('div', { class: 'bcs-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'bcs-sheet-title' },
            el('div', { class: 'bcs-grab', 'aria-hidden': 'true' }),
            el('div', { class: 'bcs-sheet-head' },
                el('div', { class: 'bcs-sheet-who' }, el('b', { id: 'bcs-sheet-title', text: title }), user ? el('small', { text: `OpenVibe.Live/@${user}` }) : null),
                el('button', { type: 'button', class: 'bcs-chip bcs-chip-strong', onclick: share }, icon('fa-link'), ' Copy link'),
                el('button', { type: 'button', class: 'bcs-x', 'aria-label': 'Close', onclick: closeSheet }, icon('fa-xmark'))),
            grid, typeof applyBroadcastQuality === 'function' ? videoSection() : null, voice, st.parked.length ? restreams : null);
        st.sheet = el('div', { class: 'bcs-sheet-wrap', onclick: (e) => { if (e.target === st.sheet) closeSheet(); } }, sheet);
        document.body.append(st.sheet);
        const focus = section === 'restreams' && st.parked.length ? restreams : sheet.querySelector('.bcs-tile');
        if (section === 'restreams' && st.parked.length) restreams.scrollIntoView({ block: 'start' });
        if (focus && focus.focus) focus.focus({ preventScroll: section === 'restreams' });
        if (typeof broadcastVideoInfo === 'function') showVideoNow(broadcastVideoInfo());
    }
    function closeSheet() {
        for (const { node, mark } of st.parked.splice(0)) { mark.replaceWith(node); }
        if (st.sheet) { st.sheet.remove(); st.sheet = null; if (st.lastFocus && st.lastFocus.focus) st.lastFocus.focus(); }
    }

    function healthCard() { return $('bc-stats-overlay'); }
    function closeHealth() {
        clearTimeout(st.healthFold); st.healthFold = 0;
        const c = healthCard();
        if (c && c.style.display !== 'none') c.style.display = 'none';
        const p = $('bcs-health');
        if (p) p.setAttribute('aria-expanded', 'false');
        document.removeEventListener('pointerdown', onHealthOutside, true);
    }
    function onHealthOutside(e) {
        const c = healthCard(), p = $('bcs-health');
        if ((c && c.contains(e.target)) || (p && p.contains(e.target))) return;
        closeHealth();
    }
    function toggleHealth() {
        const c = healthCard();
        if (!c) return;
        if (c.style.display !== 'none') { closeHealth(); return; }
        if (window.OVViewerPlaces) OVViewerPlaces.close();
        c.style.display = 'grid';
        const p = $('bcs-health');
        if (p) p.setAttribute('aria-expanded', 'true');
        if (st.root) document.addEventListener('pointerdown', onHealthOutside, true);
        // 12-20 (the owner: status messages "conflict"): a card opened over the picture folds away by itself
        clearTimeout(st.healthFold); st.healthFold = setTimeout(closeHealth, 8000);
    }

    function openConfirm() {
        closeConfirm();
        st.lastFocus = document.activeElement;
        const keep = el('button', { type: 'button', class: 'bcs-chip', onclick: closeConfirm }, 'Keep streaming');
        const box = el('div', { class: 'bcs-confirm', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'bcs-confirm-t', 'aria-describedby': 'bcs-confirm-d' },
            el('h3', { id: 'bcs-confirm-t', text: 'End your stream?' }),
            el('p', { id: 'bcs-confirm-d', text: 'Viewers will see it end. Restreams stop too, and the recording goes to your VODs.' }),
            el('div', { class: 'bcs-confirm-acts' }, keep,
                typeof _wsState !== 'undefined' && _wsState.raidOffered && el('button', { type: 'button', class: 'bcs-chip', onclick: () => { closeConfirm(); openRaidSheet(); } }, 'Raid'),
                el('button', { type: 'button', class: 'bcs-end', onclick: () => { closeConfirm(); stopBroadcast(); } }, 'End stream')));
        st.confirm = el('div', { class: 'bcs-sheet-wrap bcs-center', onclick: (e) => { if (e.target === st.confirm) closeConfirm(); } }, box);
        document.body.append(st.confirm);
        keep.focus();
    }
    function closeConfirm() {
        if (st.confirm) { st.confirm.remove(); st.confirm = null; if (st.lastFocus && st.lastFocus.focus) st.lastFocus.focus(); }
    }

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (st.viewer) closeViewer();
        else if (st.confirm) closeConfirm();
        else if (st.sheet) closeSheet();
    });

    // ── Before going live on a phone: "Go live" stays in reach ──
    // The slot workspace puts the real Go Live button below the title, method, capture mode, quality and devices,
    // about two screens down on a phone. While it is out of view, a bar at the bottom presses it.
    // A floating button (OVFloat.action) is fixed, so it has no offsetParent: it still counts as shown.
    const shown = (b) => !!b && (!!b.offsetParent || b.dataset.ovFab === 'floating');
    function goLiveButton() { const b = $('bc-ws-golive-btn'); return shown(b) ? b : null; }
    // Nothing until the page knows the streamer's streams (broadcast.js loadExistingStreams): the bar said "Go live" for
    // a moment on every load, and while a stream of theirs was already live (owner, 2026-10-27). With one live and this
    // page not holding it, the bar resumes it instead of starting another.
    function inView(n) { if (!n || !n.offsetParent) return false; const r = n.getBoundingClientRect(); return r.top < window.innerHeight - 8 && r.bottom > 0; }
    // The bar does not appear and vanish: it rises into place, and when the real button comes into view the bar's
    // button travels to it and hands over (the owner, 2026-11-10: "the button flashes in. It should … go back to
    // where you want it on screen rather than flash"). With Motion off it is simply there or not.
    function showDock(dock, on, real) {
        if ((dock.dataset.on === '1') === on) return;
        dock.dataset.on = on ? '1' : '0';
        clearTimeout(dock._leave);
        const btn = dock.querySelector('.bcs-golive-btn');
        const still = document.documentElement.getAttribute('data-ov-motion') === 'off';
        btn.style.transform = '';
        if (on) {
            dock.hidden = false;
            dock.classList.remove('is-leaving');
            if (still) return;
            dock.classList.add('is-entering');
            requestAnimationFrame(() => requestAnimationFrame(() => dock.classList.remove('is-entering')));
            return;
        }
        if (still) { dock.hidden = true; return; }
        if (real && inView(real)) {
            const from = btn.getBoundingClientRect(), to = real.getBoundingClientRect();
            if (from.width && from.height) btn.style.transform = `translate(${(to.left + to.width / 2) - (from.left + from.width / 2)}px, ${(to.top + to.height / 2) - (from.top + from.height / 2)}px) scale(${to.width / from.width}, ${to.height / from.height})`;
        }
        dock.classList.add('is-leaving');
        dock._leave = setTimeout(() => { dock.hidden = true; dock.classList.remove('is-leaving'); btn.style.transform = ''; }, 280);
    }
    // The bar rides above the footer once the footer is on screen: it never lies over the page's last lines.
    function liftDockOverFooter() {
        const dock = $('bcs-golive'), foot = document.getElementById('ov-footer');
        if (!dock || dock.hidden || !foot) return;
        const top = foot.getBoundingClientRect().top;
        const edge = window.innerHeight - (parseFloat(getComputedStyle(document.body).getPropertyValue('--ovnav-appbar-h')) || 0);
        dock.style.setProperty('--bcs-lift', `${Math.max(0, Math.round(edge - top))}px`);
    }
    // The owner, 2026-11-13: "this camera button will flash in and out … a single button with smart positioning". The
    // card's "Turn on camera" and "Go live" become floating actions (OVFloat.action): on a phone, while the card is off
    // screen, the same button rides at the bottom above the tab bar and the keyboard, and glides home when the card comes
    // back. Each is attached once; a page without OVFloat.action keeps the old dock.
    const floatHandles = {};
    function floatActions() {
        // 12-11 (the owner: "the go live button … how it tries to follow you around the page … it doesn't really work"):
        // the card's Go Live and Test sit in one bar (#gl-go-bar), fixed at the bottom on a phone. Nothing glides; any float
        // still attached from an older card goes.
        if ($('gl-go-bar')) {
            for (const id of Object.keys(floatHandles)) { try { floatHandles[id].destroy(); } catch { /* gone */ } delete floatHandles[id]; }
            return true;
        }
        const F = window.OVFloat;
        if (!F || typeof F.action !== 'function') return false;
        for (const id of ['bc-perm-btn', 'bc-ws-golive-btn']) {
            const el = $(id), was = floatHandles[id];
            if (was && was.el === el) continue;
            // The card was drawn again: the old button's float goes with it.
            if (was) { try { was.destroy(); } catch { /* already gone */ } delete floatHandles[id]; }
            if (!el) continue;
            // One button floats (the owner, 11-21: "you can see the button behind it … it's glitched out"): Go Live already
            // turns the camera on first, so while it is on the page the card's "Turn on camera" stays in its card.
            // And Go Live waits while the card's camera step is on screen: that step is the action there, one button at a time.
            const alone = id === 'bc-perm-btn' ? () => !shown($('bc-ws-golive-btn')) : () => !inView($('bc-perm-btn'));
            floatHandles[id] = F.action(el, { when: () => NARROW.matches && onBroadcastPage() && !localStream() && shown(el) && !el.disabled && alone(), maxWidth: 520, side: 'both' });
        }
        return true;
    }
    /** The live stream on the slot open in My Streams, or null. */
    function slotLiveStream() {
        const id = Number(typeof _wsState !== 'undefined' && _wsState ? _wsState.selectedId : NaN);
        if (!Number.isFinite(id)) return null;
        return (window._bcMyLive || []).find((x) => Number(x.managed_stream_id) === id) || null;
    }
    function syncGoLiveDock() {
        // Not while the page says the stream goes on in another window: its Continue here is the one button.
        const ready = NARROW.matches && onBroadcastPage() && !!window._bcMyLoaded && !$('bc-elsewhere');
        const liveMine = ready ? (window._bcMyLive || []) : [];
        let mode = null, real = null;
        // Live: no dock. The studio's own small End (top right, with its confirm) ends the stream, and its red pill keeps the
        // time (Maticus and Jackool, 11-30: "nix the GIANT END STREAM button on phone … the big ass red End Stream button
        // needs to go"; it filled the bottom of the screen under the controls, saying again what the top bar says).
        if (ready && localStream()) mode = null;
        else if (ready && st.startingSince && Date.now() - st.startingSince < 30000) mode = 'connecting';
        // Resume only where it means something (12-05, the owner: "Resume your stream" showed under Desktop while Adeept
        // was the live one). Active Streams: none, its cards have Resume. My Streams: only on the slot that is live, for
        // that slot's stream; any other slot gets its own Go live.
        else if (ready && liveMine.length && window._bcTopTab === 'active') mode = null;
        else if (ready && slotLiveStream()) mode = 'resume';
        else if (ready) {
            real = goLiveButton();
            // With the shared floating action (openvibe-shared 4.239.0) the card's own buttons float themselves: one
            // element glides from its place to the bottom and back, so the copy below is not drawn for these two.
            if (floatActions()) real = null;
            else if (real && !inView(real)) mode = !window._glCameraAllowed && (_wsState?.selectedMs?.browser_mode || _wsState?.profile?.browserMode || 'camera') !== 'screen' ? 'allow' : 'golive';
        }
        let dock = $('bcs-golive');
        if (mode && !dock) {
            dock = el('div', { class: 'bcs-golive', id: 'bcs-golive' },
                el('button', { type: 'button', class: 'bcs-golive-btn', onclick: () => {
                    if (dock.dataset.mode === 'connecting') return;
                    if (dock.dataset.mode === 'allow') { $('bc-perm-btn')?.click(); return; }
                    if (dock.dataset.mode === 'resume') { const s = slotLiveStream(); if (s && typeof resumeStream === 'function') resumeStream(s.id); return; }
                    const b = goLiveButton(); if (b && !b.disabled) { st.startingSince = Date.now(); b.click(); syncGoLiveDock(); }
                } }, icon('fa-tower-broadcast'), el('span', { class: 'bcs-golive-t', text: 'Go live' })),
                el('small', { class: 'bcs-golive-where' }));
            document.body.append(dock);
        }
        if (dock) {
            showDock(dock, !!mode, real || goLiveButton());
            if (mode) dock.dataset.mode = mode;   // while it leaves it keeps the words it had
            if (ready && localStream()) st.startingSince = 0;
            if (mode === 'connecting') {
                dock.querySelector('.bcs-golive-btn i').className = 'fa-solid fa-circle-notch fa-spin';
                dock.querySelector('.bcs-golive-t').textContent = 'Connecting…';
                dock.querySelector('.bcs-golive-where').textContent = 'Opening your studio';
                dock.querySelector('.bcs-golive-btn').disabled = true;
            } else if (mode === 'allow') {
                const onlyMic = (_wsState?.selectedMs?.browser_mode || _wsState?.profile?.browserMode) === 'mic_only';
                dock.querySelector('.bcs-golive-btn i').className = onlyMic ? 'fa-solid fa-microphone' : 'fa-solid fa-video';
                dock.querySelector('.bcs-golive-t').textContent = onlyMic ? 'Turn on microphone' : 'Turn on camera';
                dock.querySelector('.bcs-golive-where').textContent = 'Step 1 of 3 · your browser asks, tap Allow';
                dock.querySelector('.bcs-golive-btn').disabled = false;
            } else if (mode === 'resume') {
                const s = slotLiveStream();
                const since = s && Date.parse(s.started_at || s.created_at || '');
                const mins = Number.isFinite(since) ? Math.max(1, Math.round((Date.now() - since) / 60000)) : 0;
                const long = !mins ? '' : mins < 60 ? ` · ${mins} min` : ` · ${Math.floor(mins / 60)} h ${mins % 60} min`;
                dock.querySelector('.bcs-golive-btn i').className = 'fa-solid fa-play';
                // A browser slot comes back to this device's camera; any other (OBS, a robot, WHIP) opens its live controls.
                const ms = typeof _wsState !== 'undefined' && _wsState ? _wsState.selectedMs : null;
                const browser = ((ms && (ms.streaming_method || ms.protocol)) || '') === 'browser';
                dock.querySelector('.bcs-golive-t').textContent = browser ? 'Resume here' : 'Open live controls';
                dock.querySelector('.bcs-golive-where').textContent = `Live now${long}${browser ? ' · your camera takes over again' : ''}`;
                dock.querySelector('.bcs-golive-btn').disabled = false;
            } else if (mode === 'golive') {
                dock.querySelector('.bcs-golive-btn i').className = 'fa-solid fa-tower-broadcast';
                dock.querySelector('.bcs-golive-t').textContent = 'Go live';
                const where = real.parentElement && real.parentElement.querySelector('.bc-create-reassurance');
                dock.querySelector('.bcs-golive-where').textContent = where ? `Ready · ${where.textContent.trim()}` : 'Ready';
                dock.querySelector('.bcs-golive-btn').disabled = !!real.disabled;
            }
        }
        document.body.classList.toggle('bc-golive-dock-on', !!mode);
        liftDockOverFooter();
    }
    document.addEventListener('scroll', () => { if ($('bcs-golive') || goLiveButton()) syncGoLiveDock(); }, { capture: true, passive: true });
    if (window.visualViewport) window.visualViewport.addEventListener('resize', () => {
        const vv = window.visualViewport;
        document.documentElement.style.setProperty('--gl-keyboard', `${Math.max(0, window.innerHeight - vv.height - vv.offsetTop)}px`);
    });

    // ── Once a second: mount, update or leave ──
    function tick() {
        // A hidden tab draws nothing: no work until it shows again (visibilitychange below).
        if (document.hidden) return;
        const has = !!localStream();
        if (has !== st.hadLocal) {
            st.hadLocal = has;
            // The camera button was hidden when the live view showed before the camera started.
            if (typeof syncBroadcastLiveButtonVisibility === 'function') syncBroadcastLiveButtonVisibility();
            if (has) loadCameras().then(() => { syncDesktopButtons(); refresh(); }, () => {});
            // A camera gone because the stream ended resets the switches; one gone for a recovery keeps them.
            if (!has && !streamState()) { st.micOff = false; st.camOff = false; st.torch = false; st.dismissedFor = null; }
        }
        if (wanted()) {
            if (!st.root) mount();
            watchChatAge($('bc-chat-messages'));
            refresh();
            const pv = $('bc-video-preview');
            if (pv && pv.paused && pv.srcObject && pv.style.display !== 'none') pv.play().catch(() => {});
        }
        else { if (st.root) unmount(); applyTracks(); syncDesktopButtons(); }
        // A preview that stopped drawing while the camera still sends is attached again (broadcast-state.js, 12-15).
        if (typeof _bcPreviewWatch === 'function' && streamState()) _bcPreviewWatch($('bc-video-preview'), streamState(), st.pv || (st.pv = {}));
        syncGoLiveDock();
        syncLivePill();
    }
    setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    document.addEventListener('bc-session', tick);
    if (NARROW.addEventListener) NARROW.addEventListener('change', tick);
    ensureReturn();

    window.bcStudio = { toggleMic, toggleCamera, captions: pageCaptions, carry, pick, keep, retire, flip, showViewer, copyLink, celebrate, streamLink, phone: () => NARROW.matches, open: () => { st.dismissedFor = null; tick(); },
        // The full page's Full screen: the studio on any screen, controls hidden (12-13, Maticus).
        fullscreen: () => { st.forced = true; st.dismissedFor = null; tick(); if (st.root) setClean(true); },
        _state: st };
})();
