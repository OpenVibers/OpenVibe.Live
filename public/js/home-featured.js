/**
 * home-featured.js — the featured live stream at the top of the home page.
 *
 * Whenever someone is live, the home page opens on a stream: picked by the server from everyone
 * live (busiest first, rotating every few minutes so a quiet stream gets its turn), as its newest
 * thumbnail, with the newest AI "right now" description beside it and one button into the
 * stream and its chat. Loaded only when a stream is live (features.json: featured), so an empty
 * site pays nothing for it.
 *
 * Nothing plays by itself (the owner, 2027-01-01: "allows live streams to autoplay, we should get rid of that … Use the
 * thumbnail … if the user hovers their mouse … shows like a preview of the live feed"): no player, no video and none of
 * their scripts until somebody asks for the live picture. A mouse resting on the picture shows it while it is there; on a
 * touch screen, holding the picture or the Preview button (also for the keyboard) turns it on, until it is pressed again
 * or the card turns to another stream; off the screen it pauses.
 *
 * Playback by protocol, without the channel page's player (which is bound to that page's DOM):
 *   rtmp    → HTTP-FLV through flv.js, the same relay the channel uses as its backup
 *   jsmpeg  → the JSMPEG relay socket into a canvas
 *   webrtc  → the stream's own room on Live's SFU, through the picture-in-picture's viewer
 *             (ov-webrtc-viewer.js, loaded only when the picture is asked for); else the
 *             recording's live-edge HLS playlist from Media (preview_url: an MP4 recording
 *             only), a few seconds behind; live frames when neither works.
 * Sound is never on by itself; the Unmute button asks the browser for it. Playback pauses when
 * the tab is hidden or the box scrolls away, and stops when the reader leaves the home page.
 *
 * Off switch: the × in the corner (and "Show featured stream" in the Live Now header to undo it).
 * Remembered in localStorage.
 */
(function () {
    'use strict';
    if (window.homeFeatured) return;

    const OFF_KEY = 'ov_home_featured_off';
    const ROTATE_PAUSE_KEY = 'ov_home_featured_pause';
    const POLL_MS = 30000;
    const FRAME_MS = 30000;   // a new thumbnail while only the picture is shown
    const PEEK_WAIT_MS = 300;  // how long a mouse rests on the picture, or a finger holds it, before the live picture starts
    const CHAT_POLL_MS = 5000;
    const CHAT_LIMIT = 6;

    const st = { el: null, current: null, poll: 0, frame: 0, player: null, unmuted: false, visible: true, peek: '', peekTimer: 0, io: null, playback: null, request: null, retryTimer: 0, retries: 0, broken: false,
        chat: { id: null, timer: 0, ctrl: null, gen: 0, messages: [], emotes: null, emotesFor: null, loading: false, ready: false } };
    const $ = (sel) => st.el && st.el.querySelector(sel);
    const escText = (v) => (typeof esc === 'function' ? esc(String(v == null ? '' : v)) : String(v == null ? '' : v));
    const constrained = () => {
        try {
            const c = navigator.connection || {};
            return !!(c.saveData || /(^|[^3-9])2g/.test(String(c.effectiveType || '')));
        } catch { return false; }
    };

    function isOff() { try { return localStorage.getItem(OFF_KEY) === '1'; } catch { return false; } }
    function setOff(off) {
        try { off ? localStorage.setItem(OFF_KEY, '1') : localStorage.removeItem(OFF_KEY); } catch { /* */ }
        const t = document.getElementById('home-featured-toggle');
        if (t) t.hidden = !off || !st.hasLive;
        if (off) stop(); else boot(true);
    }

    // 12-22 review: a load its last waiter gives up on (a start deadline, a cancelled card) is retired: its element is
    // removed and forgotten, and the next load asks for the script again under a URL of its own. A new element for the
    // same URL would only rejoin the browser's request that is still open (Blink reuses a resource while it loads), so a
    // request that hangs would hang every retry. A retired element that arrives late resolves nobody's start.
    const retiredLoads = new Map();
    function loadScript(src, signal) {
        if (signal.aborted) return Promise.reject(signal.reason);
        let script = document.querySelector(`script[data-hf-src="${src}"]`);
        if (script?.dataset.loaded) return Promise.resolve();
        if (!script) {
            const retired = retiredLoads.get(src) || 0;
            script = document.createElement('script');
            script.src = retired ? `${src}?hf-retry=${retired}` : src;
            script.async = true;
            script.dataset.hfSrc = src;
            script.hfWaiters = 0;
            script.onload = () => { script.dataset.loaded = '1'; };
            script.onerror = () => script.remove();
            document.head.appendChild(script);
        }
        const el = script;
        el.hfWaiters++;
        return new Promise((resolve, reject) => {
            let done = false;
            const leave = () => {
                if (done) return false;
                done = true;
                el.hfWaiters--;
                return true;
            };
            el.addEventListener('load', () => { if (leave()) resolve(); }, { once: true, signal });
            el.addEventListener('error', (e) => { if (leave()) reject(e); }, { once: true, signal });
            signal.addEventListener('abort', () => {
                if (!leave()) return;
                if (!el.hfWaiters && !el.dataset.loaded && el.isConnected) {
                    el.onload = el.onerror = null;
                    el.remove();
                    retiredLoads.set(src, (retiredLoads.get(src) || 0) + 1);
                }
                reject(signal.reason);
            }, { once: true });
        });
    }
    // One start's own lifetime: it ends with the card's (signal) and when the start itself ends (its first-frame
    // deadline, a failure, or success), so a script load still waiting for it is let go and retired.
    function startScope(signal) {
        const scope = new AbortController();
        const end = () => scope.abort(signal.reason);
        if (signal.aborted) end();
        else signal.addEventListener('abort', end, { once: true, signal: scope.signal });
        return scope;
    }
    // 12-22 review: a start is a picture and an accepted play(), in either order. A frame alone is not one: a play()
    // still in flight can be refused, and a refusal that lands with the frame must fail the start, not be lost while the
    // card promotes a paused frame with a sound control. A 'playing' event is an accepted play too.
    function startGate(resolve) {
        let framed = false;
        let played = false;
        return {
            started: false,
            framed() { framed = true; this.check(); },
            played() { played = true; this.check(); },
            check() { if (framed && played && !this.started) { this.started = true; resolve(); } },
        };
    }

    // ── Players ────────────────────────────────────────────────────────────────
    // keepStill: a restart of the same card keeps its live frames on screen until the new player has a picture
    // (startPlayer drops them then); everything else takes them down with the player.
    function destroyPlayer(keepStill = false) {
        st.playback?.abort();
        st.playback = null;
        clearTimeout(st.retryTimer);
        st.retryTimer = 0;
        st.broken = false;
        let p = st.player;
        st.player = null;
        st.unmuted = false;
        syncSound();
        if (keepStill && p?.frames && p.el.isConnected && !st.still) { st.still = p; p = null; }
        if (!keepStill || !st.still?.el.isConnected) dropStill();
        if (!p) return;
        try { p.destroy(); } catch { /* */ }
    }
    function dropStill() {
        const still = st.still;
        st.still = null;
        try { still?.destroy(); } catch { /* */ }
    }
    // 12-21 (plan 68): an OBS (RTMP) card follows the same first-frame contract as HLS. Its video stays hidden over the
    // still until the relay delivers a picture; a relay that errors or sends nothing for 10 s is released and retried
    // (startPlayer); and any cancellation (Next, Hide, page exit, a hidden tab, scrolled away) releases it at once, so a
    // late frame can neither show a black box nor install a sound control.
    // 12-22 review: the 10 s deadline covers the whole start, flv.js's script load included (a script that never
    // arrives is a start that never arrives); a refused play() is a failed start, so the still stays the picture and
    // the card retries instead of showing a paused frame with a sound control; and a decoder that throws while it is
    // built or torn down still leaves no hidden video, network reader or listener behind.
    const FLV_SRC = '/js/vendor/flv-1.6.2.min.js';
    async function playFlv(url, media, signal) {
        let video = null;
        let player = null;
        function destroy() {
            const p = player;
            player = null;
            // Each step on its own: a step that throws (flv.js's unload on a half-open source) must not skip the rest.
            for (const step of ['pause', 'unload', 'detachMediaElement', 'destroy']) {
                try { p?.[step](); } catch { /* the next step still runs */ }
            }
            video?.remove();
        }
        let deadline;
        const scope = startScope(signal);
        try {
            await new Promise((resolve, reject) => {
                const gate = startGate(resolve);
                // A dropped network or a source that went quiet leaves the picture standing still: the
                // player picks itself up (the owner's rule, 2026-10-31) instead of asking for a reload. Before the start
                // it is a failed start; after it (promoted, or about to be) the card's retry takes over.
                const fail = (detail) => {
                    if (signal.aborted) return;
                    console.warn('[Featured] The live feed failed:', detail || 'video error');
                    if (gate.started) scheduleRetry();
                    else reject(new Error('flv: playback failed'));
                };
                const frameReady = () => {
                    if (video.readyState >= 2 && video.videoWidth && video.videoHeight) gate.framed();
                };
                deadline = setTimeout(() => {
                    const err = new Error('flv: no first frame');
                    reject(err);
                    scope.abort(err);
                }, 10000);
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                async function attach() {
                    if (typeof flvjs === 'undefined') await loadScript(FLV_SRC, scope.signal);
                    // The script may finish after the card or its first-frame deadline is gone.
                    if (scope.signal.aborted) return;
                    if (typeof flvjs === 'undefined' || !flvjs.isSupported()) throw Object.assign(new Error('flv unsupported'), { permanent: true });
                    video = document.createElement('video');
                    video.muted = true; video.autoplay = true; video.playsInline = true; video.setAttribute('playsinline', '');
                    video.className = 'hf-pending';
                    media.appendChild(video);
                    player = flvjs.createPlayer({ type: 'flv', url, isLive: true }, { enableStashBuffer: false, stashInitialSize: 128, lazyLoad: false, autoCleanupSourceBuffer: true, autoCleanupMaxBackwardDuration: 20, autoCleanupMinBackwardDuration: 8 });
                    player.on('error', (errType, errDetail) => fail(`${errType} ${errDetail || ''}`.trim()));
                    // Closed properly by the server (an update of Live): a live feed is never complete, so the card tries again.
                    player.on('loading_complete', () => fail('the server closed the feed'));
                    video.addEventListener('error', () => fail(), { signal });
                    video.addEventListener('loadeddata', frameReady, { signal });
                    video.addEventListener('canplay', frameReady, { signal });
                    video.addEventListener('resize', frameReady, { signal });
                    video.addEventListener('playing', () => gate.played(), { signal });
                    player.attachMediaElement(video);
                    player.load();
                    // A refusal is a start that did not happen (an AbortError is only a pause or teardown cutting it
                    // short: autoplay's 'playing', or the deadline, decides then).
                    video.play().then(() => gate.played(), (err) => { if (err?.name !== 'AbortError') fail(`play refused: ${err?.name || err}`); });
                }
                attach().catch(reject);
            });
        } catch (err) {
            destroy();
            throw err;
        } finally {
            clearTimeout(deadline);
            deadline = 0;
            scope.abort();
        }
        video.classList.remove('hf-pending');
        // 12-22 recheck: flv.js keeps appending while the video is paused (the card scrolled away, a hidden tab), and a
        // plain play() went on from the pause, as far behind live as the pause lasted, for good (15 s away: 15.8 s
        // behind). Back in view it jumps to just behind the newest media, as the channel page does.
        function toLiveEdge() {
            const b = video.buffered;
            if (b.length && b.end(b.length - 1) - video.currentTime > 3) video.currentTime = b.end(b.length - 1) - 0.6;
        }
        return {
            video,
            pause() { try { video.pause(); } catch { /* */ } },
            resume() { try { toLiveEdge(); } catch { /* */ } video.play().catch(() => { }); },
            setMuted(m) { video.muted = m; if (!m) video.play().catch(() => { }); },
            destroy,
        };
    }
    // 12-20 (the owner: "how come some of these when it goes next don't let the stream autoplay video, it's showing
    // thumbnail preview only while others show the actual video feed?"): a browser (WebRTC) stream has no FLV or JSMPEG
    // relay, so it got frames. Media already serves its recording as an EVENT HLS playlist at the live edge (the same
    // preview_url the hover previews play): play that, muted like the rest. A playlist that never answers (a private or
    // WebM recording: Media says 404) throws here, and startPlayer shows the frames instead and tries again a few times.
    const HLS_SRC = '/js/vendor/hls-1.7.4.min.js';
    // 12-20 review: a card whose content labels this viewer blurs or hides (openvibe-shared ov-labels.js) plays no live
    // media, only its frames, until they open it; opening it starts the player.
    const gated = () => {
        const card = st.el && st.el.querySelector('.hf');
        if (!card || !card.hasAttribute('data-ov-labels')) return false;
        const state = card.dataset.ovLabelsState;
        if (card.hasAttribute('data-ov-gate') && card.dataset.ovGateState !== 'open') return true;
        return state !== 'show' && state !== 'shown';
    };
    function watchGate() {
        st.gateObs?.disconnect();
        const card = st.el && st.el.querySelector('.hf');
        // data-ov-labels-all: the streamer's own card is unmarked for them, and marked again if they sign out or switch.
        // data-ov-labels alone: a tab still on the previous release's app.js, which loads this file after a deploy.
        if (!card || !(card.hasAttribute('data-ov-labels-all') || card.hasAttribute('data-ov-labels')) || typeof MutationObserver === 'undefined') return;
        let was = gated();
        st.gateObs = new MutationObserver(() => {
            const now = gated();
            if (was !== now && st.current) { if (now) st.peek = ''; syncPeek(); startPlayer(st.current); }
            was = now;
        });
        st.gateObs.observe(card, { attributes: true, attributeFilter: ['data-ov-labels', 'data-ov-labels-state', 'data-ov-gate', 'data-ov-gate-state'] });
    }
    const playableHls = (s) => !!(s && typeof s.preview_url === 'string' && /^https:\/\/[^\s"'<>]+\.m3u8(\?[^\s"'<>]*)?$/.test(s.preview_url));
    // 2027-01-01 (bhavv, a browser stream in VP8: the button went to pressed and no picture came): Media has a DVR
    // playlist only for an MP4 recording, and a browser that sends VP8/VP9 is recorded as WebM. The live picture is the
    // stream's room on Live's SFU (the server says when a producer sends there: endpoint.webrtc), watched by the
    // viewer the picture-in-picture has, loaded only now. Muted; its socket is one viewer while the picture is on and
    // is closed the moment the card lets it go (destroyPlayer), out of view too. The playlist is the second choice.
    const VIEWER_SRC = '/js/ov-webrtc-viewer.js';
    const webrtcReady = (s) => !!(s && s.protocol === 'webrtc' && s.endpoint?.webrtc === true && typeof RTCPeerConnection === 'function');
    async function playWebrtc(s, media, signal) {
        const video = document.createElement('video');
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.className = 'hf-pending';
        let viewer = null;
        function destroy() {
            viewer?.close();
            viewer = null;
            video.srcObject = null;
            video.remove();
        }
        let deadline;
        const scope = startScope(signal);
        try {
            await new Promise((resolve, reject) => {
                const gate = startGate(resolve);
                const fail = () => {
                    if (signal.aborted) return;
                    if (gate.started) scheduleRetry();
                    else reject(new Error('webrtc: the picture went'));
                };
                deadline = setTimeout(() => {
                    const err = new Error('webrtc: no first frame');
                    reject(err);
                    scope.abort(err);
                }, 10000);
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                const frameReady = () => { if (video.readyState >= 2 && video.videoWidth && video.videoHeight) gate.framed(); };
                for (const type of ['loadeddata', 'canplay', 'resize']) video.addEventListener(type, frameReady, { signal });
                video.addEventListener('playing', () => gate.played(), { signal });
                (async () => {
                    const src = window.ov && typeof ov.url === 'function' ? ov.url(VIEWER_SRC) : VIEWER_SRC;
                    if (!window.ovWebrtcViewer) await loadScript(src, scope.signal);
                    if (scope.signal.aborted) return;
                    viewer = window.ovWebrtcViewer.open({ streamId: s.id, alive: () => !signal.aborted && (gate.started || !scope.signal.aborted), onDrop: fail, onTrackEnded: fail });
                    const stream = await viewer.ready;
                    if (!stream) return;
                    // #2367 review: a room that gave only sound (its camera went between the poll and the press) has no
                    // frame to wait for; said at once, not after the 10 s wait and four retries under a pressed button.
                    if (!stream.getVideoTracks().length) {
                        const err = new Error('webrtc: sound alone, no picture');
                        err.permanent = err.noPicture = true;
                        throw err;
                    }
                    media.appendChild(video);
                    video.srcObject = stream;
                    video.play().then(() => gate.played(), fail);
                })().catch(reject);
            });
        } catch (err) {
            destroy();
            throw err;
        } finally {
            clearTimeout(deadline);
            scope.abort();
        }
        video.classList.remove('hf-pending');
        return {
            video,
            holdsViewer: true,
            pause() { video.pause(); },
            resume() { video.play().catch(() => {}); },
            setMuted(m) { video.muted = m; if (!m) video.play().catch(() => {}); },
            destroy,
        };
    }
    /** A browser stream: its room first, then Media's playlist when there is one. */
    async function playBrowserStream(s, media, signal) {
        if (webrtcReady(s)) {
            try { return await playWebrtc(s, media, signal); } catch (err) { if (signal.aborted || !playableHls(s)) throw err; }
        }
        return playHls(s.preview_url, media, signal);
    }
    // 12-21 review: hls.js goes first and the browser's own HLS is the fallback, so a device that has both (Safari, iOS
    // 17.1+) still plays when hls.js stalls or fails before its first frame. A failure that is not "this browser cannot play
    // HLS at all" goes to startPlayer as a retryable one.
    async function playHls(url, media, signal) {
        let failure = Object.assign(new Error('hls unsupported'), { permanent: true });
        for (const native of [false, true]) {
            try {
                return await attemptHls(url, media, signal, native);
            } catch (err) {
                if (signal.aborted) throw err;
                if (!err?.permanent) failure = err;
            }
        }
        throw failure;
    }
    async function attemptHls(url, media, signal, native) {
        const video = document.createElement('video');
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        // Not drawn until its first frame: the still under it stays the picture (featured.css .hf-pending).
        video.className = 'hf-pending';
        let hls = null;
        function destroy() {
            hls?.destroy();
            video.removeAttribute('src');
            video.load();
            video.remove();
        }
        function seekLiveEdge() {
            const r = video.seekable;
            if (r.length && r.end(r.length - 1) - video.currentTime > 12) video.currentTime = Math.max(0, r.end(r.length - 1) - 6);
        }
        const unsupported = () => Object.assign(new Error('hls unsupported'), { permanent: true });
        let deadline;
        const scope = startScope(signal);
        try {
            await new Promise((resolve, reject) => {
                const gate = startGate(resolve);
                const fail = () => {
                    if (signal.aborted) return;
                    if (gate.started) scheduleRetry();
                    else reject(new Error('hls: playback failed'));
                };
                const frameReady = () => {
                    if (video.readyState >= 2 && video.videoWidth && video.videoHeight) gate.framed();
                };
                deadline = setTimeout(() => {
                    const err = new Error('hls: no first frame');
                    reject(err);
                    scope.abort(err);
                }, 10000);
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                video.addEventListener('error', fail, { signal });
                video.addEventListener('loadeddata', frameReady, { signal });
                video.addEventListener('canplay', frameReady, { signal });
                video.addEventListener('resize', frameReady, { signal });
                video.addEventListener('playing', () => gate.played(), { signal });
                async function attach() {
                    if (native) {
                        if (!video.canPlayType('application/vnd.apple.mpegurl')) throw unsupported();
                        media.appendChild(video);
                        video.addEventListener('loadedmetadata', seekLiveEdge, { once: true, signal });
                        video.src = url;
                    } else {
                        if (typeof Hls === 'undefined') await loadScript(HLS_SRC, scope.signal).catch(() => {});
                        // The script may finish after the card or its first-frame deadline is gone.
                        if (scope.signal.aborted) return;
                        if (typeof Hls === 'undefined' || !Hls.isSupported()) throw unsupported();
                        media.appendChild(video);
                        hls = new Hls({ maxBufferLength: 10, backBufferLength: 0, liveSyncDurationCount: 2, startLevel: 0, capLevelToPlayerSize: true });
                        hls.on(Hls.Events.ERROR, (_e, data) => { if (data?.fatal) fail(); });
                        hls.loadSource(url);
                        hls.attachMedia(video);
                    }
                    video.play().then(() => gate.played(), fail);
                }
                attach().catch(reject);
            });
        } catch (err) {
            destroy();
            throw err;
        } finally {
            clearTimeout(deadline);
            deadline = 0;
            scope.abort();
        }
        video.classList.remove('hf-pending');
        return {
            video,
            pause() { video.pause(); },
            // 12-22 recheck: a resume after a pause starts at the live edge too (20 s away was 22 s behind, for good).
            resume() { try { seekLiveEdge(); } catch { /* */ } video.play().catch(() => {}); },
            setMuted(m) { video.muted = m; if (!m) video.play().catch(() => {}); },
            destroy,
        };
    }
    // 12-22 (plan 68): JSMpeg reopened a closed relay socket by itself every 5 s and never said so, and an open socket can
    // bring no picture: either way the card stayed a black canvas, with an Unmute that had no sound, for good. Like
    // attemptHls, the canvas is now not drawn until its first decoded frame (the still stays the picture), JSMpeg's own
    // reconnect is off, and a closed socket (noticed within 2 s) or 10 s without a new frame is a failure: before the first
    // frame startPlayer retries over the still, after it scheduleRetry does. Time paused (hidden tab, scrolled away) is
    // not counted.
    const RELAY_TICK_MS = 2000;
    const RELAY_QUIET_TICKS = 5;
    const JSMPEG_SRC = '/js/jsmpeg.min.js';
    async function playJsmpeg(endpoint, media, signal) {
        // 12-23 (#1754 review): the player script's load has the same 10 s as the first frame (as flv.js's has): a request
        // that never answered left the card with no picture, no still and no retry, for good. Past it startPlayer
        // shows the stills and retries, and the retry asks for the script under a URL of its own (loadScript).
        if (typeof JSMpeg === 'undefined') {
            const scope = startScope(signal);
            const deadline = setTimeout(() => scope.abort(new Error('jsmpeg: the player script did not arrive')), RELAY_TICK_MS * RELAY_QUIET_TICKS);
            try {
                await loadScript(JSMPEG_SRC, scope.signal);
            } finally {
                clearTimeout(deadline);
                scope.abort();
            }
        }
        signal.throwIfAborted();
        const url = endpoint.wsUrl || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:${relayPort(endpoint)}`;
        const canvas = document.createElement('canvas');
        canvas.className = 'hf-pending';
        let player = null;
        let frames = 0;
        let seen = 0;
        let quiet = 0;
        let watch = 0;
        let paused = false;
        let playing = false;
        let done = false;
        let fail = () => {};
        function destroy() {
            done = true;
            clearTimeout(watch);
            watch = 0;
            try { player?.destroy(); } catch { /* */ }
            canvas.remove();
        }
        function tick() {
            watch = 0;
            if (done || signal.aborted) return;
            if (Number(player?.source?.socket?.readyState) > 1) { fail('the relay socket closed'); return; }
            if (frames !== seen || paused) { seen = frames; quiet = 0; }
            else if (++quiet >= RELAY_QUIET_TICKS) { fail(playing ? 'the relay stopped sending a picture' : 'no first frame from the relay'); return; }
            watch = setTimeout(tick, RELAY_TICK_MS);
        }
        const handle = {
            pause() { paused = true; try { player.pause(); } catch { /* */ } },
            resume() { paused = false; quiet = 0; try { player.play(); } catch { /* */ } },
            setMuted: null,
            destroy,
        };
        try {
            await new Promise((resolve, reject) => {
                fail = (why) => reject(new Error('jsmpeg: ' + why));
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                media.appendChild(canvas);
                player = new JSMpeg.Player(url, {
                    canvas, audio: true, disableGl: false, pauseWhenHidden: true, videoBufferSize: 1024 * 1024, reconnectInterval: 0,
                    onVideoDecode: () => { if (done || signal.aborted) return; frames++; resolve(); },
                });
                if (player.audioOut) player.audioOut.volume = 0;
                watch = setTimeout(tick, RELAY_TICK_MS);
            });
        } catch (err) {
            destroy();
            throw err;
        }
        playing = true;
        fail = (why) => {
            if (done || signal.aborted) return;
            console.warn('[Featured] The live relay failed:', why);
            if (st.player === handle) scheduleRetry();
            else destroy();
        };
        canvas.classList.remove('hf-pending');
        if (player.audioOut) handle.setMuted = (m) => {
            player.audioOut.volume = m ? 0 : 1;
            if (!m) player.audioOut.unlock?.();
        };
        return handle;
    }
    function playFrames(stream, media) {
        const img = document.createElement('img');
        img.className = 'hf-frame'; img.alt = ''; img.decoding = 'async';
        img.src = stream.thumbnail_url || '';
        img.onerror = () => { img.style.display = 'none'; }; // a frame that fails to load shows nothing, not a broken-image icon
        media.appendChild(img);
        const tick = () => {
            if (!st.current || !st.visible || !stream.thumbnail_url) return;
            const next = new Image();
            const src = stream.thumbnail_url + (stream.thumbnail_url.includes('?') ? '&' : '?') + 't=' + Date.now();
            next.onload = () => { img.style.opacity = '0'; setTimeout(() => { img.src = src; img.style.opacity = '1'; }, 250); };
            next.src = src;
        };
        const timer = st.frame = setInterval(tick, FRAME_MS);
        return { frames: true, el: img, pause() { }, resume() { }, destroy() { clearInterval(timer); if (st.frame === timer) st.frame = 0; img.remove(); } };
    }

    // ── Live chat preview ─────────────────────────────────────────────────────
    // The last 6 chat lines of the featured stream (newest 3 visible) are built as DOM nodes from
    // text only: names and messages are textContent/text nodes, emotes are <img> elements created with
    // document.createElement, and nothing a chatter typed can become markup. Polling (every 5 s) runs
    // only while the card is on screen and the tab is visible.
    const SAFE_CHAT_COLOR = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}(?:\.\d+)?(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i;
    const CHAT_BADGES = {
        admin: { icon: 'shield', label: 'Staff' },
        global_mod: { icon: 'shield', label: 'Global mod' },
        streamer: { icon: 'live', label: 'Streamer' },
        moderator: { icon: 'gavel', label: 'Moderator' },
        subscriber: { icon: 'star', label: 'Subscriber' },
        twitch: { icon: 'video', label: 'Twitch' },
        kick: { icon: 'zap', label: 'Kick' },
        youtube: { icon: 'play', label: 'YouTube' },
        yt: { icon: 'play', label: 'YouTube' },
        vip: { icon: 'crown', label: 'VIP' },
    };
    const safeChatColor = (c) => (typeof c === 'string' && SAFE_CHAT_COLOR.test(c.trim()) ? c.trim() : '');
    const safeImage = (u) => {
        const v = String(u == null ? '' : u).trim();
        return /^https?:\/\//i.test(v) || (v.startsWith('/') && !v.startsWith('//')) ? v : '';
    };
    function chatNowText(d, s) {
        const fromServer = d && d.now && typeof d.now === 'object' ? String(d.now.text || '').trim() : '';
        if (fromServer) return fromServer;
        const overview = s ? String(s.ai_overview_short || '').trim() : '';
        if (overview) return overview;
        return d && d.topic && typeof d.topic === 'object' ? String(d.topic.title || '').trim() : '';
    }
    /** The moment's note alone: the raw speech-to-text after " — heard:" is the AI's context, not something to show. */
    function momentText(m) {
        return m && m.description ? String(m.description).replace(/\s+—\s+heard:[\s\S]*$/, '').trim() : '';
    }
    /** The card says what is happening once (the owner, 12-18: "duped text"): the fresh moment wins; the stream's
     *  current summary fills the same "Right now" line only while there is no moment. */
    function setNowLine(text, capturedAt) {
        const next = String(text || '').trim();
        let box = $('.hf-now');
        // A chat remount can supply a summary, not retract the last authoritative moment.
        if (capturedAt === undefined && box?.dataset.src === 'moment') return;
        if (!next) { if (box) box.remove(); return; }
        if (!box) {
            const chat = $('.hf-livechat');
            if (!chat) return;
            box = document.createElement('div');
            box.className = 'hf-now';
            box.innerHTML = '<span class="hf-now-head"><i data-ov-icon="spark" aria-hidden="true"></i> Right now <span></span></span><span class="hf-now-v"></span>';
            chat.before(box);
        }
        box.dataset.src = capturedAt ? 'moment' : 'summary';
        const body = box.querySelector('.hf-now-v');
        if (body.textContent !== next) body.textContent = next;
        const stamp = box.querySelector('.hf-now-head span');
        const age = capturedAt && typeof timeAgo === 'function' ? timeAgo(capturedAt) : '';
        if (stamp.textContent !== age) stamp.textContent = age;
    }
    function updateNowLine(d) {
        const text = d.moment?.captured_at ? momentText(d.moment) : '';
        setNowLine(text || chatNowText(d, d.stream), text ? d.moment.captured_at : null);
    }
    function renderChatEmpty(list, state = 'empty') {
        if (!list || list.firstElementChild?.dataset.previewState === state) return;
        const li = document.createElement('li');
        li.className = 'hf-chat-empty';
        li.dataset.previewState = state;
        const icon = document.createElement('i');
        icon.setAttribute('data-ov-icon', 'chat');
        icon.setAttribute('aria-hidden', 'true');
        const span = document.createElement('span');
        span.textContent = { loading: 'Loading chat preview…', empty: 'No messages yet.', withheld: 'Live chat preview unavailable.', retrying: 'Chat preview temporarily unavailable.' }[state];
        li.append(icon, span);
        list.replaceChildren(li);
    }
    function renderChatText(el, text, emotes) {
        const raw = String(text == null ? '' : text);
        if (!emotes || !emotes.size) { el.textContent = raw; return; }
        const parts = raw.split(/(\s+)/);
        for (const part of parts) {
            if (!part) continue;
            if (!/^\s+$/.test(part) && emotes.has(part)) {
                const e = emotes.get(part);
                const src = e && safeImage(e.url);
                if (src) {
                    const img = document.createElement('img');
                    img.className = 'hf-emote' + (e.animated ? ' hf-emote--animated' : '');
                    img.src = src;
                    img.alt = part;
                    img.title = part;
                    img.loading = 'lazy';
                    img.decoding = 'async';
                    img.draggable = false;
                    el.appendChild(img);
                    continue;
                }
            }
            el.appendChild(document.createTextNode(part));
        }
    }
    // Resolve the colours the Chat serializer accepts, plus the browser's computed sRGB background.
    const clamp = (x, max) => Math.min(max, Math.max(0, Number(x)));
    function rgbaOf(value) {
        const c = String(value || '').trim().toLowerCase();
        if (c === 'transparent') return [0, 0, 0, 0];
        const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(c);
        if (hex) {
            const h = hex[1].length < 5 ? hex[1].replace(/./g, '$&$&') : hex[1];
            return [0, 2, 4, 6].map((i) => i === 6 && h.length === 6 ? 1 : parseInt(h.slice(i, i + 2), 16) / (i === 6 ? 255 : 1));
        }
        const tuple = c.match(/^(rgba?|hsla?|color)\((.+)\)$/);
        if (!tuple || (tuple[1] === 'color' && !tuple[2].startsWith('srgb '))) return null;
        const parts = tuple[2].replace(/^srgb\s+/, '').split(/(?:\s*[,/]\s*|\s+)/);
        if (parts.length < 3 || parts.length > 4 || !parts.every((v) => /^-?(?:\d*\.)?\d+(?:e[-+]?\d+)?(?:%|deg)?$/.test(v))) return null;
        const a = parts[3] == null ? 1 : clamp(parseFloat(parts[3]) / (parts[3].endsWith('%') ? 100 : 1), 1);
        if (!tuple[1].startsWith('hsl')) {
            return [...parts.slice(0, 3).map((v) => v.endsWith('%') ? clamp(parseFloat(v), 100) * 2.55
                : tuple[1] === 'color' ? clamp(v, 1) * 255 : clamp(v, 255)), a];
        }
        const h = ((parseFloat(parts[0]) % 360) + 360) % 360;
        const l = clamp(parseFloat(parts[2]), 100) / 100;
        const sat = clamp(parseFloat(parts[1]), 100) / 100;
        const channel = (n) => {
            const k = (n + h / 30) % 12;
            return 255 * (l - sat * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
        };
        return [channel(0), channel(8), channel(4), a];
    }
    function lum(rgb) {
        const [r, g, b] = rgb.slice(0, 3).map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const blend = (a, b, k) => a.slice(0, 3).map((v, i) => Math.round(v + (b[i] - v) * k));
    const black = [0, 0, 0], white = [255, 255, 255];
    function chatBackground() {
        const read = (el) => el && getComputedStyle(el);
        const panel = $('.hf-livechat');
        const css = read(panel);
        const color = rgbaOf(css?.backgroundColor);
        if (color?.[3] === 1) return { rgb: color, target: 4.5 };
        const card = rgbaOf(read($('.hf'))?.backgroundColor);
        const base = rgbaOf(read(document.body)?.backgroundColor);
        const neutral = css?.colorScheme === 'light' ? white : black;
        const under = card ? blend(base ? blend(neutral, base, base[3]) : neutral, card, card[3]) : (base || neutral);
        // Glass also paints a sheen over the blurred backdrop. The flat color sample
        // is deliberately approximate, so leave contrast headroom on this surface.
        const target = css?.backgroundImage && css.backgroundImage !== 'none' ? 5.25 : 4.5;
        return { rgb: color ? blend(under, color, color[3]) : under, target };
    }
    function readableColor(color, bg, target = 4.5) {
        const c = rgbaOf(color) || [154, 154, 154, 1];
        const shown = blend(bg, c, c[3]);
        const lb = lum(bg);
        const edge = contrast(0, lb) >= contrast(1, lb) ? black : white;
        // Keep the sender color when it meets the target; otherwise blend toward the higher-contrast endpoint.
        let ink = shown;
        for (let step = 1; step <= 20 && contrast(lum(ink), lb) < target; step++) ink = blend(shown, edge, step / 20);
        const li = lum(ink);
        const initials = contrast(0, li) >= contrast(1, li) ? '#000' : '#fff';
        return { ink: `rgb(${ink.join(', ')})`, initials };
    }
    function paintChatLine(li, { rgb, target }) {
        const { ink, initials } = readableColor(li._chatColor, rgb, target);
        const name = li.querySelector('.hf-chat-name');
        const dot = li.querySelector('.hf-chat-dot');
        if (name) name.style.color = ink;
        if (dot) { dot.style.backgroundColor = ink; dot.style.color = initials; }
    }
    function repaintChatInk() {
        const list = $('.hf-livechat-list');
        if (!list || !st.chat.messages.length) return;
        const bg = chatBackground();
        for (const li of list.querySelectorAll('.hf-chat-line')) paintChatLine(li, bg);
    }
    function buildChatLine(m, emotes, isNew) {
        const li = document.createElement('li');
        li.className = `hf-chat-line${isNew ? ' is-new' : ''}`;
        li.dataset.msgId = String(m.id);
        li._sig = JSON.stringify([m.name, m.color, m.badges, m.text]);
        const dot = document.createElement('span');
        dot.className = 'hf-chat-dot';
        dot.setAttribute('aria-hidden', 'true');
        dot.textContent = Array.from(String(m.name || 'A').replace(/^@/, '').trim() || 'A')[0].toUpperCase();
        const body = document.createElement('span');
        body.className = 'hf-chat-body';
        const meta = document.createElement('span');
        meta.className = 'hf-chat-meta';
        const badges = document.createElement('span');
        badges.className = 'hf-chat-badges';
        for (const kind of new Set(Array.isArray(m.badges) ? m.badges : [])) {
            // The public preview API serializes Chat's authoritative AI flag as the "ai" badge.
            if (kind === 'ai') {
                badges.insertAdjacentHTML('beforeend', window.ovChatAiMark.html({ source_platform: 'ai' }));
                continue;
            }
            const metaBadge = CHAT_BADGES[String(kind)];
            if (!metaBadge) continue;
            const b = document.createElement('span');
            b.className = `hf-chat-badge hf-chat-badge--${String(kind).replace(/[^a-z0-9-]/gi, '')}`;
            b.title = metaBadge.label;
            b.setAttribute('aria-label', metaBadge.label);
            b.setAttribute('role', 'img');
            const icon = document.createElement('i');
            icon.setAttribute('data-ov-icon', metaBadge.icon);
            icon.setAttribute('aria-hidden', 'true');
            b.appendChild(icon);
            badges.appendChild(b);
        }
        if (badges.childNodes.length) meta.appendChild(badges);
        const name = document.createElement('span');
        name.className = 'hf-chat-name';
        name.textContent = String(m.name || 'Anon');
        li._chatColor = safeChatColor(m.color);
        meta.appendChild(name);
        const text = document.createElement('span');
        text.className = 'hf-chat-text';
        renderChatText(text, m.text, emotes);
        body.append(meta, text);
        // Name on its own small line above the message; the oldest lines are dropped by updateChatList/CSS, never names cut.
        li.append(dot, body);
        return li;
    }
    async function loadPreviewEmotes(streamId) {
        if (st.chat.emotesFor === streamId && st.chat.emotes) return st.chat.emotes;
        const map = new Map();
        try {
            const data = await api(`/emotes/all/${encodeURIComponent(String(streamId))}`);
            if (data && typeof data === 'object') {
                for (const key of ['bttv', '7tv', 'ffz', 'defaults', 'global', 'channel']) {
                    for (const e of (Array.isArray(data[key]) ? data[key] : [])) {
                        if (!e || !e.code || !e.url) continue;
                        const code = String(e.code);
                        const url = safeImage(e.url);
                        if (code && url && !map.has(code)) map.set(code, { url, animated: !!e.animated });
                    }
                }
            }
        } catch { /* plain text is fine */ }
        st.chat.emotes = map;
        st.chat.emotesFor = streamId;
        return map;
    }
    function updateChatList(list, messages, emotes) {
        if (!list) return;
        const unique = [];
        const seen = new Set();
        for (const m of messages || []) {
            if (!m || m.id == null || seen.has(String(m.id))) continue;
            seen.add(String(m.id));
            unique.push(m);
        }
        const clean = unique.slice(-CHAT_LIMIT);
        if (!clean.length) {
            renderChatEmpty(list);
            st.chat.messages = [];
            st.chat.ready = true;
            return;
        }
        const existing = new Map();
        for (const li of Array.from(list.querySelectorAll('.hf-chat-line'))) existing.set(li.dataset.msgId, li);
        const wanted = new Set(clean.map((m) => String(m.id)));
        for (const li of Array.from(list.children)) {
            if (li.classList.contains('hf-chat-empty')) li.remove();
            else if (li.dataset.msgId && !wanted.has(li.dataset.msgId)) li.remove();
        }
        for (const m of clean) {
            const id = String(m.id);
            let li = existing.get(id);
            const sig = JSON.stringify([m.name, m.color, m.badges, m.text]);
            if (li && li._sig !== sig) {
                const fresh = buildChatLine(m, emotes, false);
                li.replaceWith(fresh);
                existing.set(id, fresh);
                continue;
            }
            if (li) continue;
            li = buildChatLine(m, emotes, st.chat.ready);
            list.appendChild(li);
            existing.set(id, li);
        }
        // Keep the DOM in the server's order (oldest → newest).
        let cursor = list.firstElementChild;
        for (const m of clean) {
            const li = existing.get(String(m.id));
            if (!li) continue;
            if (li !== cursor) list.insertBefore(li, cursor);
            else cursor = cursor.nextElementSibling;
        }
        st.chat.messages = clean;
        st.chat.ready = true;
        repaintChatInk();
        // 12-20: six lines in a bounded box: keep the newest at its bottom edge (an overflowing scroll box spills
        // downward whatever the alignment), so the older lines are the ones that leave, through the fade at the top.
        list.scrollTop = list.scrollHeight;
        // 12-20 review: the tall fade only when older lines are cut off (a lone line is never dimmed)
        list.classList.toggle('is-overflowing', list.scrollHeight > list.clientHeight + 1);
    }
    // The server chooses only the initial card. The local timer counts time spent watching this card.
    const ROTATE_MS = 14000;
    const reducedMotion = () => ['off', 'reduced', 'calm'].includes(document.documentElement.dataset.ovMotion)
        || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const rotationOff = () => !!(st.userPaused || st.keyboardPaused);
    try { st.userPaused = localStorage.getItem(ROTATE_PAUSE_KEY) === '1'; } catch { /* session only */ }
    function resetRotate() { st.rotLeft = ROTATE_MS; st.rotLast = Date.now(); }
    function syncRotateControls(d) {
        const wasMultiple = st.count > 1;
        st.count = Number(d?.count) || 0;
        const multiple = st.count > 1;
        if (wasMultiple !== multiple) resetRotate();
        const next = $('.hf-next');
        const toggle = $('.hf-auto');
        if (next) {
            const count = next.querySelector('small');
            const label = `${st.count} live`;
            if (count.textContent !== label) count.textContent = label;
            if (!multiple && document.activeElement === next) $('.hf-watch')?.focus({ preventScroll: true });
            next.hidden = !multiple;
        }
        if (toggle) {
            const hide = !multiple || reducedMotion();
            if (hide && document.activeElement === toggle) $('.hf-watch')?.focus({ preventScroll: true });
            toggle.hidden = hide;
            const label = rotationOff() ? 'Resume automatic switching' : 'Pause automatic switching';
            if (toggle.getAttribute('aria-label') !== label) {
                toggle.setAttribute('aria-label', label);
                toggle.title = label;
                toggle.innerHTML = `<i data-ov-icon="${rotationOff() ? 'play' : 'pause'}" aria-hidden="true"></i>`;
            }
        }
        if (multiple && !st.rotTimer) st.rotTimer = setInterval(rotateTick, 500);
        else if (!multiple) stopRotate();
        paintRotate();
    }
    function armRotate(d) { resetRotate(); syncRotateControls(d); }
    function rotatePaused() {
        return (st.count || 0) < 2 || rotationOff() || reducedMotion() || !chatActive() || st.unmuted
            || !!st.hover || Date.now() < (st.touchUntil || 0) || !!st.el?.matches(':focus-within');
    }
    function rotateTick() {
        const now = Date.now(), dt = Math.max(0, Math.min(600, now - (st.rotLast ?? now)));
        st.rotLast = now;
        if (!rotatePaused()) {
            st.rotLeft = Math.max(0, st.rotLeft - dt);
            if (!st.rotLeft && !st.request) { resetRotate(); void load('auto'); }
        }
        paintRotate();
    }
    function paintRotate() {
        const next = $('.hf-next');
        if (!next || next.hidden) return;
        next.style.setProperty('--hf-rot', String(1 - (st.rotLeft ?? ROTATE_MS) / ROTATE_MS));
        next.classList.toggle('is-paused', rotatePaused());
    }
    function stopRotate() { if (st.rotTimer) { clearInterval(st.rotTimer); st.rotTimer = 0; } }
    function chatActive() {
        return !!(st.el && !st.el.hidden && st.current && st.visible && !document.hidden && !isOff());
    }
    function stopChat() {
        window.removeEventListener('ov:theme', repaintChatInk);
        if (st.chat.timer) { clearTimeout(st.chat.timer); st.chat.timer = 0; }
        if (st.chat.ctrl) { try { st.chat.ctrl.abort(); } catch { /* */ } st.chat.ctrl = null; }
        st.chat.gen++;
        st.chat.id = null;
        st.chat.messages = [];
        st.chat.emotes = null;
        st.chat.emotesFor = null;
        st.chat.loading = false;
        st.chat.ready = false;
    }
    function scheduleChat(delay = CHAT_POLL_MS) {
        if (st.chat.timer) clearTimeout(st.chat.timer);
        st.chat.timer = 0;
        if (!chatActive()) return;
        st.chat.timer = setTimeout(() => {
            st.chat.timer = 0;
            if (chatActive()) pollChat();
        }, delay);
    }
    async function pollChat() {
        const s = st.current;
        const list = $('.hf-livechat-list');
        if (!s || !list || !chatActive() || st.chat.loading) return;
        const gen = st.chat.gen;
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        st.chat.ctrl = ctrl;
        st.chat.loading = true;
        try {
            const data = await api(`/home/featured/chat?stream_id=${encodeURIComponent(String(s.id))}&limit=${CHAT_LIMIT}`, ctrl ? { signal: ctrl.signal } : {});
            if (gen !== st.chat.gen || !chatActive() || !st.current || String(st.current.id) !== String(s.id)) return;
            if (!data || String(data.stream_id) !== String(s.id)) return;
            // A known policy denial or an ended stream revokes already-rendered lines. An outage is not a denial.
            if (data.withheld === true || data.live === false) {
                st.chat.messages = [];
                st.chat.ready = false;
                renderChatEmpty(list, 'withheld');
                return;
            }
            if (data.available !== true || !Array.isArray(data.messages)) {
                if (!st.chat.ready && !list.querySelector('[data-preview-state="withheld"]')) renderChatEmpty(list, 'retrying');
                return;
            }
            const msgs = data.messages;
            let emotes = st.chat.emotes;
            if (msgs.length && !emotes) {
                emotes = await loadPreviewEmotes(s.id);
                if (gen !== st.chat.gen || !chatActive()) return;
            }
            updateChatList(list, msgs, emotes || new Map());
        } catch {
            if (gen === st.chat.gen && chatActive() && !st.chat.ready && !list.querySelector('[data-preview-state="withheld"]')) renderChatEmpty(list, 'retrying');
        } finally {
            if (gen === st.chat.gen) {
                st.chat.loading = false;
                if (st.chat.ctrl === ctrl) st.chat.ctrl = null;
                scheduleChat();
            }
        }
    }
    function startChat(s) {
        stopChat();
        if (!s) return;
        st.chat.id = s.id;
        renderChatEmpty($('.hf-livechat-list'), 'loading');
        window.addEventListener('ov:theme', repaintChatInk);
        setNowLine(chatNowText(st.lastData, s));
        if (chatActive()) scheduleChat(0);
    }

    // Same-stream identity updates leave the player, chat and link nodes in place.
    function updateIdentity(s, fresh = false) {
        const who = s.display_name || s.username || 'the streamer';
        const handle = s.username ? `@${s.username}` : '';
        const slot = s.managed_stream_slug || s.managed_stream_id || null;
        const chan = typeof channelPath === 'function' ? channelPath(s.username, slot) : (s.username ? `/@${encodeURIComponent(s.username)}` : '/');
        const decoration = typeof _ovNameAttr === 'function' ? _ovNameAttr({ subject: s.creator_subject_id, username: s.username }) : '';
        const refreshDecoration = fresh || decoration !== st.nameDecoration;
        st.nameDecoration = decoration;
        for (const oldName of st.el.querySelectorAll('.hf-who .hf-name')) {
            let name = oldName;
            if (refreshDecoration) {
                // Shared can add decorations next to the bold name. Replace just that name on an identity
                // mapping change, so delayed work for the old identity cannot decorate the current one.
                const template = document.createElement('template');
                template.innerHTML = `<b class="hf-name"${decoration}><span></span></b>`;
                name = template.content.firstElementChild;
                const textId = oldName.firstElementChild.id;
                if (textId) name.firstElementChild.id = textId;
                for (let prior = oldName.previousElementSibling; prior?.matches('.ov-hat, .ov-badge'); prior = oldName.previousElementSibling) prior.remove();
                oldName.replaceWith(name);
            }
            if (name.firstElementChild.textContent !== who) name.firstElementChild.textContent = who;
            if (handle) name.title = handle;
            else name.removeAttribute('title');
        }
        for (const link of st.el.querySelectorAll('.hf-media-link, .hf-head .hf-who, .hf-livechat, .hf-watch')) {
            if (link.getAttribute('href') !== chan) link.setAttribute('href', chan);
        }
        $('.hf-media-link').setAttribute('aria-label', `Watch ${s.title || 'the stream'} with ${who}`);
        const say = $('.hf-say-text');
        const action = `Open chat with ${who}`;
        if (say.textContent !== action) say.textContent = action;
        if (refreshDecoration && typeof homeDecorateNames === 'function') homeDecorateNames(st.el);
    }

    // ── Two counts, two pictures (the owner, 12-22: "Why 2 view counters use same icon"; no tooltip under a finger) ──
    // People and "watching" = right now, on every site it goes out to. The eye and "views" = opened on OpenVibe since
    // it started; on a phone that one is only in the panel a tap on the first opens.
    const streamViews = s => (typeof cardViews === 'function' ? cardViews(s) : null);
    const viewsText = n => `${n.toLocaleString()} view${n === 1 ? '' : 's'}`;
    function watchPlaces() {
        const s = st.counted || {}, c = s.viewer_counts || {};
        const total = Number(s.total_viewer_count ?? s.viewer_count ?? 0), ai = Math.max(0, Number(s.ai_viewer_count) || 0);
        const external = Math.max(0, Number(c.external ?? s.external_viewer_count) || 0);
        const places = [{ key: 'openvibe', name: 'On OpenVibe', count: Math.max(0, Number(c.native ?? total - external - (s.ai_counted === false ? 0 : ai)) || 0) }];
        if (external) places.push({ key: 'custom', name: 'Twitch, Kick and other sites', count: external });
        if (ai) places.push({ key: 'ai', name: 'AI viewers', count: ai, counted: s.ai_counted !== false });
        return places;
    }
    function watchExtra() {
        const n = streamViews(st.counted || {});
        return n == null ? null : { title: 'Since it started', rows: [{ name: 'Views on OpenVibe', icon: 'eye', state: 'idle', text: n.toLocaleString() }] };
    }
    function updateCounts(s) {
        st.counted = s;
        const total = Number(s.total_viewer_count ?? s.viewer_count ?? 0), ai = Math.max(0, Number(s.ai_viewer_count) || 0);
        const b = $('.hf-viewers');
        if (b) {
            b.innerHTML = `<i data-ov-icon="members" aria-hidden="true"></i> ${total.toLocaleString()} watching${ai > 0 ? ` <span class="hf-ai">· ${ai} AI</span>` : ''}`;
            b.title = `Watching now${ai > 0 ? (s.ai_counted === false ? ` · ${ai} AI viewers not counted` : ` · includes ${ai} AI viewers`) : ''}`;
            b.setAttribute('aria-label', `${total.toLocaleString()} watching now. Show where`);
        }
        const v = $('.hf-views'), n = streamViews(s);
        if (v) {
            v.hidden = n == null;
            if (n != null) { v.innerHTML = `<i data-ov-icon="eye" aria-hidden="true"></i> ${viewsText(n)}`; v.title = 'Opened on OpenVibe since it started'; }
        }
        if (window.OVViewerPlaces) OVViewerPlaces.update();
    }
    function toggleCounts(anchor) {
        const open = () => { if (anchor.isConnected && window.OVViewerPlaces) OVViewerPlaces.toggle(anchor, watchPlaces, { below: true, extra: watchExtra }); };
        if (window.OVViewerPlaces) open(); else if (window.ov) ov.load('viewerPlaces').then(open, () => {});
    }

    // ── Render ─────────────────────────────────────────────────────────────────
    const labelsAttr = s => typeof ovLabelsAttr === 'function' ? ovLabelsAttr(s) : '';
    function render(d) {
        const s = d.stream;
        const up = (typeof formatUptime === 'function' && s.started_at) ? formatUptime(s.started_at) : '';
        // 2026-11-11 (owner: "you don't need the featured live text on that area … have it floating on top of it"): the
        // stream's title, who and how long ride on the picture, so the card is the picture and what it says right now.
        const inferred = s.category_inferred != null ? !!s.category_inferred : (s.ai_category && s.ai_category === s.category);
        const labelAttr = st.labelAttr = labelsAttr(s);
        const viewAttr = typeof ovViewAttr === 'function' ? ovViewAttr('stream', s.id) : '';
        const labelChips = typeof ovLabelChips === 'function' ? ovLabelChips(s) : '';
        st.lastData = d;
        st.el.innerHTML = `
            <div class="hf" data-stream-id="${escText(s.id)}"${viewAttr}${labelAttr}>
                <div class="hf-media">
                    ${s.thumbnail_url ? `<div class="hf-poster" style="background-image:url('${escText(s.thumbnail_url)}')"></div>` : ''}
                    <a class="hf-media-link"></a>
                    <div class="hf-top">
                        <span class="hf-live" title="Featured live stream"><i class="hf-live-dot" aria-hidden="true"></i> LIVE</span>
                        <button type="button" class="hf-viewers" aria-haspopup="dialog" aria-expanded="false"></button>
                        ${!constrained() ? '' : '<span class="hf-preview-note" title="Saving data: a new frame every few seconds">Frames · saving data</span>'}
                        <span class="hf-top-end">
                            <button type="button" class="hf-auto" hidden></button>
                            <button type="button" class="hf-peek" aria-pressed="false" hidden></button>
                            <button type="button" class="hf-sound" hidden></button>
                            <button type="button" class="hf-hide" title="Hide the featured stream (bring it back from the Live Now header)" aria-label="Hide the featured stream"><i data-ov-icon="close" aria-hidden="true"></i></button>
                        </span>
                    </div>
                    <div class="hf-cap" aria-hidden="true">
                        <h3 class="hf-title">${escText(s.title || 'Untitled Stream')}</h3>
                        <span class="hf-who">
                            ${typeof _avatarSpan === 'function' ? _avatarSpan(s.avatar_url, s.username, s.profile_color) : ''}
                            <b class="hf-name"><span></span></b>
                            ${typeof _catChipHtml === 'function' ? _catChipHtml(s.category, inferred, 'hf-tag') : (s.category ? `<span class="hf-tag">${escText(s.category)}</span>` : '')}
                            ${up ? `<span class="hf-up"><i data-ov-icon="clock" aria-hidden="true"></i> ${escText(up)}</span>` : ''}
                        </span>
                        ${labelChips}
                    </div>
                </div>
                <div class="hf-panel">
                    <div class="hf-head">
                        <h3 class="hf-title">${escText(s.title || 'Untitled Stream')}</h3>
                        <a class="hf-who" aria-labelledby="hf-featured-name">
                            ${typeof _avatarSpan === 'function' ? _avatarSpan(s.avatar_url, s.username, s.profile_color) : ''}
                            <b class="hf-name"><span id="hf-featured-name"></span></b>
                            ${s.category ? `<span class="hf-tag">${escText(s.category)}</span>` : ''}
                            <span class="hf-views" hidden></span>
                            ${up ? `<span class="hf-up"><i data-ov-icon="clock" aria-hidden="true"></i> ${escText(up)}</span>` : ''}
                        </a>
                        ${labelChips}
                    </div>
                    <a class="hf-livechat" aria-labelledby="hf-featured-chat-action">
                        <span class="hf-lc-head"><span class="hf-lc-pulse" aria-hidden="true"></span>Live chat</span>
                        <ul class="hf-livechat-list" aria-label="Live chat preview"></ul>
                        <span class="hf-say"><span class="hf-say-text" id="hf-featured-chat-action"></span><span class="hf-say-go" aria-hidden="true"><i data-ov-icon="arrow-right"></i></span></span>
                    </a>
                    <div class="hf-actions">
                        <a class="hf-watch"><i data-ov-icon="play" aria-hidden="true"></i> Watch &amp; chat</a>
                        <button type="button" class="hf-next" title="The next live stream" hidden><i data-ov-icon="fast-forward" aria-hidden="true"></i> Next <small></small></button>
                    </div>
                </div>
            </div>`;
        updateIdentity(s, true);
        for (const link of st.el.querySelectorAll('.hf-media-link, .hf-head .hf-who, .hf-livechat, .hf-watch')) {
            link.addEventListener('click', (event) => {
                if (typeof handleLinkClick === 'function') handleLinkClick(event, event.currentTarget.getAttribute('href'));
            });
        }
        updateCounts(s);
        $('.hf-viewers').addEventListener('click', (event) => toggleCounts(event.currentTarget));
        $('.hf-hide').addEventListener('click', () => setOff(true));
        const sound = $('.hf-sound');
        sound.addEventListener('click', () => {
            if (!st.player?.setMuted) return;
            st.unmuted = !st.unmuted;
            st.rotLast = Date.now();
            st.player.setMuted(!st.unmuted);
            syncSound();
        });
        $('.hf-next').addEventListener('click', () => { if (st.count > 1) void load('next'); });
        $('.hf-auto').addEventListener('click', () => {
            st.userPaused = !rotationOff();
            st.keyboardPaused = false;
            try { localStorage.setItem(ROTATE_PAUSE_KEY, st.userPaused ? '1' : '0'); } catch { /* session only */ }
            syncRotateControls(st.lastData);
        });
        st.peek = '';
        watchPeek();
        armRotate(d);
        updateNowLine(d);
        watchGate();
        startPlayer(s);
        startChat(s);
    }

    function syncSound() {
        const sound = $('.hf-sound');
        if (!sound) return;
        sound.hidden = !st.player?.setMuted;
        if (sound.hidden) return;
        const label = st.unmuted ? 'Mute' : 'Unmute';
        sound.setAttribute('aria-pressed', String(st.unmuted));
        sound.setAttribute('aria-label', label);
        sound.title = label;
        sound.innerHTML = `<i data-ov-icon="${st.unmuted ? 'volume' : 'mute'}" aria-hidden="true"></i>`;
    }

    /** Whether this card has a live picture to show at all (labels, saving data and the kind of stream can say no). */
    const canPeek = (s) => !!s && !constrained() && !gated() && !!(relayEndpoint(s) || webrtcReady(s) || playableHls(s));
    /** The live picture on ('hover' while the mouse is there, 'held' until turned off) or off (''). */
    function peek(how) {
        clearTimeout(st.peekTimer); st.peekTimer = 0;
        if (how && !canPeek(st.current)) return;
        if (st.peek === how || (st.peek === 'held' && how === 'hover')) return;
        const was = !!st.peek;
        st.peek = how;
        syncPeek();
        if (was !== !!how && st.current) { st.retries = 0; st.broken = false; startPlayer(st.current); }
    }
    function syncPeek() {
        const b = $('.hf-peek'), on = !!st.peek;
        $('.hf-media')?.classList.toggle('is-peeking', on);
        if (!b) return;
        b.hidden = !canPeek(st.current);
        const label = on ? 'Stop the live preview' : 'Show the live picture here';
        b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', label); b.title = label;
        b.innerHTML = `<i data-ov-icon="${on ? 'pause' : 'play'}" aria-hidden="true"></i><span>${on ? 'Stop' : 'Preview'}</span>`;
    }
    /** The ways to ask for the live picture, on a card that was just drawn. */
    function watchPeek() {
        const media = $('.hf-media'), link = $('.hf-media-link'), button = $('.hf-peek');
        if (!media || !button) return;
        syncPeek();
        button.addEventListener('click', () => peek(st.peek ? '' : 'held'));
        media.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') st.peekTimer = setTimeout(() => peek('hover'), PEEK_WAIT_MS); });
        media.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'mouse') return; clearTimeout(st.peekTimer); if (st.peek === 'hover') peek(''); });
        // A finger that stays on the picture: the live picture comes, and letting go opens nothing. Moving is scrolling.
        let at = null, held = false;
        const letGo = () => { clearTimeout(st.peekTimer); at = null; };
        link.addEventListener('pointerdown', (e) => {
            held = false;
            if (e.pointerType === 'mouse') return;
            at = [e.clientX, e.clientY];
            st.peekTimer = setTimeout(() => { if (at && canPeek(st.current)) { held = true; peek('held'); } }, PEEK_WAIT_MS);
        });
        link.addEventListener('pointermove', (e) => { if (at && Math.hypot(e.clientX - at[0], e.clientY - at[1]) > 10) letGo(); }, { passive: true });
        for (const ev of ['pointerup', 'pointercancel']) link.addEventListener(ev, letGo);
        link.addEventListener('contextmenu', (e) => { if (held || at) e.preventDefault(); });
        link.addEventListener('click', (e) => { if (held) { held = false; e.preventDefault(); e.stopImmediatePropagation(); } }, true);
    }

    function canStart() {
        return st.visible && !document.hidden && st.request?.leaving !== st.current;
    }

    // 12-23 (#1754 review): a JSMPEG endpoint names its relay (an address or a port). One without (the relay has no channel
    // for the stream; an older server still sends { videoPort: null }) is no relay: guessing port 9710 opened another
    // stream's picture under this card's title.
    const relayPort = (e) => Number(e && (e.videoPort || e.video_port || e.wsPort)) || 0;
    function relayEndpoint(s) {
        if (s.protocol === 'rtmp') return s.endpoint?.flvUrl;
        if (s.protocol === 'jsmpeg' && (s.endpoint?.wsUrl || relayPort(s.endpoint))) return s.endpoint;
    }
    function relayKey(s) {
        const e = relayEndpoint(s);
        return e && typeof e === 'object' ? `${e.wsUrl || ''} ${relayPort(e)}` : String(e || '');
    }

    async function startPlayer(s) {
        destroyPlayer(true);
        const media = $('.hf-media');
        syncPeek();
        if (!media || !canStart()) { dropStill(); return; }
        st.playback = new AbortController();
        const { signal } = st.playback;
        let p;
        try {
            const relay = relayEndpoint(s);
            if (!st.peek || constrained() || gated()) p = playFrames(s, media);
            else if (relay && s.protocol === 'rtmp') p = await playFlv(relay, media, signal);
            else if (relay) p = await playJsmpeg(relay, media, signal);
            else if (webrtcReady(s) || playableHls(s)) p = await playBrowserStream(s, media, signal);
            else p = playFrames(s, media);
        } catch (err) {
            if (signal.aborted) return;
            // #2367 review: the room has no picture after all. The card forgets it (the next poll names it again once a
            // camera sends), the live picture goes off and the button with it, unless a playlist is left to offer.
            if (err?.noPicture && st.current === s) {
                s.endpoint = null;
                destroyPlayer();
                st.peek = '';
                syncPeek();
                st.player = playFrames(s, media);
                return;
            }
            // 12-21 review: a failure before the first frame (a playlist not written yet, a dropped request) is retried
            // like a failure during playback; only a browser that cannot play the kind at all keeps the frames for good.
            // Any cancellation (destroyPlayer) clears the retry timer.
            if (!err?.permanent && st.current === s) {
                scheduleRetry();
                if (st.player) return;
            }
            destroyPlayer();
            st.player = playFrames(s, media);
            return;
        }
        if (signal.aborted) { p.destroy(); return; }
        st.player = p;
        dropStill();
        syncSound();
    }

    /**
     * The live feed failed (a dropped network, a source that went away): try again by ourselves,
     * showing live frames between attempts and keeping them after the last retry.
     */
    function scheduleRetry(delay = 4000) {
        if (st.retryTimer) return;
        if (!st.current || !st.el || st.el.hidden) return;
        destroyPlayer();
        st.player = playFrames(st.current, $('.hf-media'));
        st.broken = true;
        if (st.retries >= 4) return;
        st.retryTimer = setTimeout(() => {
            st.retryTimer = 0;
            if (!canStart()) return;
            st.retries++;
            startPlayer(st.current);
        }, delay);
    }

    /** Only the parts that change between polls; the player stays put unless the stream changed. */
    function update(d) {
        const s = d.stream;
        st.lastData = { ...(st.lastData || {}), ...d };
        if (labelsAttr(s) !== st.labelAttr) {
            // A previous reveal belongs to the previous set of labels.
            st.current = s;
            render(d);
            return;
        }
        // 12-23 (#1754 review): the relay the poll names is the stream's now (a JSMPEG channel made after the card loaded,
        // or made again on other ports); the card and its retries open that one, not the address it first got.
        const relayMoved = relayKey(s) !== relayKey(st.current);
        if (relayMoved) st.current.endpoint = s.endpoint;
        let moved = relayMoved;
        if (s.preview_url !== st.current.preview_url) {
            st.current.preview_url = s.preview_url;
            if (!relayEndpoint(s) && !relayMoved && !webrtcReady(s)) moved = true;
        }
        // The room's picture came (or went): a card not already watching it moves, the button learns of it.
        if (webrtcReady(s) !== webrtcReady(st.current)) {
            st.current.endpoint = s.endpoint;
            if (!st.player?.holdsViewer) moved = true;
        }
        // Only a live picture that is on moves to the new address; the thumbnail stays as it is, and the button learns of it.
        if (moved && st.peek) { st.retries = 0; startPlayer(st.current); }
        else if (moved) syncPeek();
        syncRotateControls(d);
        updateCounts(s);
        for (const t of st.el.querySelectorAll('.hf-title')) if (t.textContent !== (s.title || 'Untitled Stream')) t.textContent = s.title || 'Untitled Stream';
        updateIdentity(s);
        updateNowLine(d);
        if (st.player && st.player.video === undefined && s.thumbnail_url && st.current) st.current.thumbnail_url = s.thumbnail_url;
        if (d.stream) {
            if (st.chat.id === s.id && !st.chat.timer && !st.chat.loading && chatActive()) scheduleChat(0);
        }
    }

    async function load(reason = 'refresh') {
        if (!st.el?.isConnected || isOff()) return;
        if (st.request && (reason !== 'next' || st.request.reason === 'next')) return;
        const request = st.request = { reason, el: st.el };
        const leaveCurrent = () => {
            request.leaving = st.current;
            if (!st.player || st.retryTimer) destroyPlayer();
        };
        if (reason === 'next') leaveCurrent();
        const id = st.current?.id;
        const current = () => st.request === request && st.el === request.el && st.el.isConnected && !isOff();
        try {
            const query = id == null ? '' : `?${reason === 'refresh' ? 'current' : 'not'}=${encodeURIComponent(id)}`;
            const d = await api('/home/featured' + query);
            if (!current() || (reason === 'auto' && rotatePaused())) return;
            if (!d || !d.stream) { stop(); return; }
            if (id != null && String(id) === String(d.stream.id)) { update(d); return; }
            // An older server ignores ?current=. Do not interpret a different default pick as our stream ending.
            if (id != null && reason === 'refresh' && d.current_live !== false) return;
            if (id != null && reason !== 'next') leaveCurrent();
            const media = $('.hf-media');
            if (media && !reducedMotion()) {
                media.classList.add('is-switching');
                await new Promise((r) => setTimeout(r, 220));
                media.classList.remove('is-switching');
                if (!current() || (reason === 'auto' && rotatePaused())) return;
            }
            const focused = document.activeElement;
            const actions = ['.hf-next', '.hf-auto', '.hf-watch', '.hf-sound', '.hf-hide', '.hf-media-link', '.hf-livechat', '.hf-head .hf-who'];
            const restore = st.el.contains(focused) && actions.find(sel => focused.matches(sel));
            st.current = d.stream;
            st.retries = 0;
            render(d);
            st.el.hidden = false;
            if (restore) {
                const control = $(restore);
                (control && !control.hidden ? control : $('.hf-watch'))?.focus({ preventScroll: true });
            }
            if (!st.chat.timer && !st.chat.loading && chatActive()) scheduleChat(0);
            markGrid();
        } catch { /* The current stream stays visible on a transient network failure. */ }
        finally {
            if (st.request === request) {
                st.request = null;
                if (request.leaving === st.current && st.current && !st.player && !st.playback) startPlayer(st.current);
            }
        }
    }

    function watchVisibility() {
        if (st.io) return;
        if (!st.onVis) {
            st.onVis = () => {
                st.rotLast = Date.now();
                if (document.hidden || !st.visible) {
                    if (st.peek === 'hover') { st.peek = ''; syncPeek(); destroyPlayer(); }
                    else if (st.player && !st.player.holdsViewer) st.player.pause();
                    else destroyPlayer(true);
                } else if (st.current && canStart()) {
                    if ((!st.player && !st.playback) || (st.broken && !st.retryTimer && st.retries < 4)) startPlayer(st.current);
                    else st.player?.resume();
                }
                if (chatActive()) {
                    if (!st.chat.timer && !st.chat.loading) scheduleChat(0);
                } else {
                    if (st.chat.timer) { clearTimeout(st.chat.timer); st.chat.timer = 0; }
                    if (st.chat.ctrl) { try { st.chat.ctrl.abort(); } catch { /* */ } st.chat.ctrl = null; }
                }
            };
            document.addEventListener('visibilitychange', st.onVis);
            document.addEventListener('ov:page', (e) => { if (!e.detail || e.detail.page !== 'home') stop(); });
            window.addEventListener('online', () => { if (st.broken) scheduleRetry(500); });
            window.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener?.('change', () => syncRotateControls(st.lastData));
        }
        const el = st.el;
        const vis = st.visibility = new AbortController();
        const bind = (event, fn) => el.addEventListener(event, fn, { passive: true, signal: vis.signal });
        const boundary = () => { st.rotLast = Date.now(); paintRotate(); };
        bind('pointerenter', (e) => { if (e.pointerType === 'mouse') { st.hover = true; boundary(); } });
        bind('pointerleave', () => { st.hover = false; boundary(); });
        bind('touchstart', () => { st.touchUntil = Date.now() + 10000; boundary(); });
        bind('focusin', (e) => {
            if (!e.target.matches('.hf-auto') && e.target.matches(':focus-visible')) st.keyboardPaused = true;
            boundary();
            if (st.keyboardPaused) syncRotateControls(st.lastData);
        });
        bind('focusout', boundary);
        try {
            st.io = new IntersectionObserver(([entry]) => {
                if (st.el !== el || vis.signal.aborted) return;
                st.visible = !!entry?.isIntersecting && entry.intersectionRatio >= 0.15;
                st.onVis();
            }, { threshold: 0.15 });
            st.io.observe(el);
        } catch { st.io = { disconnect() {} }; }
    }

    /**
     * The featured stream's card in the Live Now grid carries .is-featured. Live Now lists every live stream (owner,
     * 2026-11-11: a streamer live on two slots showed one); only when the featured stream is the one stream live does a
     * phone leave the grid out, so it is not drawn twice 1,000 px apart (2026-10-31; features/home.css).
     */
    function markGrid() {
        const id = st.current && !st.el?.hidden ? String(st.current.id) : '';
        for (const c of document.querySelectorAll('#stream-grid-live .stream-card[data-stream-id]')) c.classList.toggle('is-featured', !!id && c.dataset.streamId === id);
    }

    /** Called by the home page once the live list has arrived. */
    function boot(hasLive) {
        st.hasLive = !!hasLive;
        const t = document.getElementById('home-featured-toggle');
        if (t) { t.hidden = !(isOff() && st.hasLive); t.onclick = () => setOff(false); }
        const el = document.getElementById('home-featured');
        if (st.el && st.el !== el) stop();
        st.el = el;
        if (!st.el || !st.hasLive || isOff()) { stop(); return; }
        if (st.poll) return; // already running; the live-list poll calls this every 20 s
        watchVisibility();
        void load();
        clearInterval(st.poll);
        st.poll = setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    }
    function stop() {
        clearInterval(st.poll); st.poll = 0;
        stopRotate();
        st.request = null;
        st.visibility?.abort();
        st.io?.disconnect();
        st.io = null;
        st.visible = true;
        st.hover = false;
        st.touchUntil = 0;
        clearTimeout(st.peekTimer); st.peekTimer = 0; st.peek = '';
        st.keyboardPaused = false;
        st.gateObs?.disconnect(); st.gateObs = null;
        stopChat();
        destroyPlayer();
        st.current = null;
        st.lastData = null;
        if (st.el) { st.el.hidden = true; st.el.innerHTML = ''; }
        markGrid();
    }

    window.homeFeatured = { boot, stop, setOff, isOff, markGrid };
})();
