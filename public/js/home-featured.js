/**
 * home-featured.js — the featured live stream at the top of the home page.
 *
 * Whenever someone is live, the home page opens on a stream: picked by the server from everyone
 * live (busiest first, rotating every few minutes so a quiet stream gets its turn), playing muted
 * and inline, with the newest AI "right now" description beside it and one button into the
 * stream and its chat. Loaded only when a stream is live (features.json: featured), so an empty
 * site pays nothing for it.
 *
 * Playback by protocol, without the channel page's player (which is bound to that page's DOM):
 *   rtmp    → HTTP-FLV through flv.js, the same relay the channel uses as its backup
 *   jsmpeg  → the JSMPEG relay socket into a canvas
 *   webrtc  → live frames (the stream's thumbnail, refreshed) with a "tap to watch" note; a
 *             mediasoup viewer session is the channel page's job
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
    const POLL_MS = 30000;
    const FRAME_MS = 10000;
    const CHAT_POLL_MS = 5000;
    const CHAT_LIMIT = 6;

    const st = { el: null, current: null, poll: 0, frame: 0, player: null, unmuted: false, visible: true, io: null, gen: 0, skip: null, retryTimer: 0, retries: 0, broken: false,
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

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const have = document.querySelector(`script[data-hf-src="${src}"]`);
            if (have) { if (have.dataset.loaded) resolve(); else { have.addEventListener('load', resolve); have.addEventListener('error', reject); } return; }
            const s = document.createElement('script');
            s.src = src; s.async = true; s.dataset.hfSrc = src;
            s.onload = () => { s.dataset.loaded = '1'; resolve(); };
            s.onerror = () => reject(new Error('script failed: ' + src));
            document.head.appendChild(s);
        });
    }

    // ── Players ────────────────────────────────────────────────────────────────
    function destroyPlayer() {
        const p = st.player;
        st.player = null;
        if (!p) return;
        try { p.destroy(); } catch { /* */ }
    }
    async function playFlv(url, media) {
        if (typeof flvjs === 'undefined') await loadScript('/js/vendor/flv-1.6.2.min.js');
        if (typeof flvjs === 'undefined' || !flvjs.isSupported()) throw new Error('flv unsupported');
        const video = document.createElement('video');
        video.muted = !st.unmuted; video.autoplay = true; video.playsInline = true; video.setAttribute('playsinline', '');
        media.appendChild(video);
        const player = flvjs.createPlayer({ type: 'flv', url, isLive: true }, { enableStashBuffer: false, stashInitialSize: 128, lazyLoad: false, autoCleanupSourceBuffer: true, autoCleanupMaxBackwardDuration: 20, autoCleanupMinBackwardDuration: 8 });
        player.attachMediaElement(video);
        player.load();
        // A dropped network or a source that went quiet leaves the picture standing still: the
        // player picks itself up (the owner's rule, 2026-10-31) instead of asking for a reload.
        player.on('error', (errType, errDetail) => {
            console.warn('[Featured] The live feed failed:', errType, errDetail);
            scheduleRetry();
        });
        video.addEventListener('error', () => { console.warn('[Featured] The live video failed'); scheduleRetry(); });
        video.play().catch(() => { /* muted autoplay is allowed; a refusal only means no sound */ });
        return {
            video,
            pause() { try { video.pause(); } catch { /* */ } },
            resume() { video.play().catch(() => { }); },
            setMuted(m) { video.muted = m; if (!m) video.play().catch(() => { }); },
            destroy() { try { player.pause(); player.unload(); player.detachMediaElement(); player.destroy(); } catch { /* */ } video.remove(); },
        };
    }
    async function playJsmpeg(endpoint, media) {
        if (typeof JSMpeg === 'undefined') await loadScript('/js/jsmpeg.min.js');
        const port = endpoint.videoPort || endpoint.video_port || endpoint.wsPort || 9710;
        const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:${port}`;
        const canvas = document.createElement('canvas');
        media.appendChild(canvas);
        const player = new JSMpeg.Player(url, { canvas, audio: st.unmuted, disableGl: false, pauseWhenHidden: true, videoBufferSize: 1024 * 1024 });
        return {
            pause() { try { player.pause(); } catch { /* */ } },
            resume() { try { player.play(); } catch { /* */ } },
            setMuted(m) { try { if (player.audioOut) player.audioOut.volume = m ? 0 : 1; if (!m && player.audioOut && player.audioOut.unlock) player.audioOut.unlock(); } catch { /* */ } },
            destroy() { try { player.destroy(); } catch { /* */ } canvas.remove(); },
        };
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
        st.frame = setInterval(tick, FRAME_MS);
        return { pause() { }, resume() { }, setMuted() { }, destroy() { clearInterval(st.frame); st.frame = 0; img.remove(); } };
    }

    // ── Live chat preview ─────────────────────────────────────────────────────
    // The last 6 chat lines of the featured stream (3 on a phone, by CSS) are built as DOM nodes from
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
        rs: { icon: 'robot', label: 'RobotStreamer' },
        robotstreamer: { icon: 'robot', label: 'RobotStreamer' },
        ai: { icon: 'spark', label: 'AI' },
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
    function setNowLine(text) {
        const next = String(text || '').trim();
        let box = $('.hf-now');
        if (box && box.dataset.src === 'moment') return;
        if (!next) { if (box) box.remove(); return; }
        if (!box) {
            const chat = $('.hf-livechat');
            if (!chat) return;
            box = document.createElement('div');
            box.className = 'hf-now';
            box.dataset.src = 'summary';
            box.innerHTML = '<span class="hf-now-head"><i data-ov-icon="spark" aria-hidden="true"></i> Right now <span></span></span><span class="hf-now-v"></span>';
            chat.before(box);
        }
        const v = box.querySelector('.hf-now-v');
        if (v && v.textContent !== next) v.textContent = next;
    }
    function renderChatEmpty(list) {
        if (!list) return;
        const li = document.createElement('li');
        li.className = 'hf-chat-empty';
        const icon = document.createElement('i');
        icon.setAttribute('data-ov-icon', 'chat');
        icon.setAttribute('aria-hidden', 'true');
        const span = document.createElement('span');
        span.textContent = 'Quiet so far. Say hi first!';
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
    /** A chat colour that reads on the card: below 3.2:1 against the card it is mixed toward white (dark theme) or black
     *  (light) until it does. Colours that already read are left exactly as chosen. */
    function rgbOf(c) {
        const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c || '').trim());
        if (m) { const h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1]; return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); }
        const r = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(String(c || ''));
        return r ? [Number(r[1]), Number(r[2]), Number(r[3])] : null;
    }
    function lum(rgb) {
        const [r, g, b] = rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    function readableColor(color) {
        const c = rgbOf(color);
        if (!c) return color;
        let bg = null;
        try { bg = rgbOf(getComputedStyle(st.el).getPropertyValue('--bg-card').trim()) || rgbOf(getComputedStyle(document.body).backgroundColor); } catch { /* */ }
        if (!bg) return color;
        const lb = lum(bg), toward = lb < 0.4 ? 255 : 0;
        const ratio = (x) => { const a = lum(x), hi = Math.max(a, lb), lo = Math.min(a, lb); return (hi + 0.05) / (lo + 0.05); };
        if (ratio(c) >= 3.2) return color;
        let mixed = c;
        for (let k = 1; k <= 10 && ratio(mixed) < 3.2; k++) mixed = c.map((v) => Math.round(v + (toward - v) * k / 10));
        return `rgb(${mixed[0]}, ${mixed[1]}, ${mixed[2]})`;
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
        for (const kind of (Array.isArray(m.badges) ? m.badges : [])) {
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
        const color = readableColor(safeChatColor(m.color));
        if (color) { name.style.color = color; dot.style.background = color; }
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
            if (!list.querySelector('.hf-chat-empty')) renderChatEmpty(list);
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
    }
    // ── Auto-rotate (12-18, the owner: "auto scroll thru them") ──────────────────
    // With two or more streams live the card moves to the next one by itself every 14 s of being watched: only while it
    // is on screen and the tab is visible, never while a pointer rests on it, a control inside has focus, a finger touched
    // it in the last 10 s, or its sound is on. A line along Next fills up to the switch.
    const ROTATE_MS = 14000;
    function armRotate(d) {
        st.count = Number(d && d.count) || 0;
        st.rotLeft = ROTATE_MS;
        st.rotLast = Date.now();
        if (!st.rotTimer && typeof setInterval === 'function') st.rotTimer = setInterval(rotateTick, 500);
        paintRotate();
    }
    function rotatePaused() {
        return (st.count || 0) < 2 || !chatActive() || st.unmuted || !!st.hover || Date.now() < (st.touchUntil || 0)
            || !!(st.el && st.el.matches && st.el.matches(':focus-within'));
    }
    function rotateTick() {
        const now = Date.now(), dt = now - (st.rotLast || now);
        st.rotLast = now;
        if (rotatePaused()) { paintRotate(); return; }
        st.rotLeft -= dt;
        if (st.rotLeft <= 0 && st.current) { st.rotLeft = ROTATE_MS; st.skip = st.current.id; load(true); return; }
        paintRotate();
    }
    function paintRotate() {
        const next = $('.hf-next');
        if (!next) return;
        const on = (st.count || 0) > 1;
        next.style.setProperty('--hf-rot', on ? String(Math.max(0, Math.min(1, 1 - (st.rotLeft ?? ROTATE_MS) / ROTATE_MS))) : '0');
        next.classList.toggle('is-paused', on && rotatePaused());
    }
    function stopRotate() { if (st.rotTimer) { clearInterval(st.rotTimer); st.rotTimer = 0; } }
    function chatActive() {
        return !!(st.el && !st.el.hidden && st.current && st.visible && !document.hidden && !isOff());
    }
    function stopChat() {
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
            // Chat away (available:false) keeps the last lines already shown, or the "Say hi first" state, never wipes them.
            if (data && data.available === false) return;
            const msgs = Array.isArray(data && data.messages) ? data.messages : [];
            let emotes = st.chat.emotes;
            if (msgs.length && !emotes) {
                emotes = await loadPreviewEmotes(s.id);
                if (gen !== st.chat.gen || !chatActive()) return;
            }
            updateChatList(list, msgs, emotes || new Map());
        } catch { /* keep the last lines; the next tick tries again */ } finally {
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
        renderChatEmpty($('.hf-livechat-list'));
        setNowLine(chatNowText(st.lastData, s));
        if (chatActive()) scheduleChat(0);
    }

    // ── Render ─────────────────────────────────────────────────────────────────
    function render(d) {
        const s = d.stream;
        const m = d.moment;
        // The note alone: the raw speech-to-text after " — heard:" is the AI's context, not something to show (it can be
        // 500 characters of another language; the server strips it too, server/db/database.js publicMemoryText).
        const now = momentText(m);
        const chan = typeof channelPath === 'function' ? channelPath(s.username, s.managed_stream_slug || s.managed_stream_id || null) : `/@${s.username}`;
        const viewers = Number(s.total_viewer_count || s.viewer_count || 0);
        const up = (typeof formatUptime === 'function' && s.started_at) ? formatUptime(s.started_at) : '';
        const canPlay = !constrained() && (s.protocol === 'rtmp' || s.protocol === 'jsmpeg');
        // 2026-11-11 (owner: "you don't need the featured live text on that area … have it floating on top of it"): the
        // stream's title, who and how long ride on the picture, so the card is the picture and what it says right now.
        const inferred = s.ai_category && s.ai_category === s.category;
        const labelAttr = typeof ovLabelsAttr === 'function' ? ovLabelsAttr(s) : '';
        const labelChips = typeof ovLabelChips === 'function' ? ovLabelChips(s) : '';
        const nowText = chatNowText(d, s);
        const lead = now || nowText;
        const leadAgo = now && m.captured_at && typeof timeAgo === 'function' ? timeAgo(m.captured_at) : '';
        const who = '@' + (s.username || s.display_name || 'them');
        st.lastData = d;
        st.el.innerHTML = `
            <div class="hf" data-stream-id="${escText(s.id)}"${labelAttr}>
                <div class="hf-media">
                    ${s.thumbnail_url ? `<div class="hf-poster" style="background-image:url('${escText(s.thumbnail_url)}')"></div>` : ''}
                    <a class="hf-media-link" href="${escText(chan)}" onclick="return handleLinkClick(event, '${escText(chan)}')" aria-label="Watch ${escText(s.title || 'the stream')} with ${escText(s.display_name || s.username)}"></a>
                    <div class="hf-top">
                        <span class="hf-live" title="Featured live stream"><i class="hf-live-dot" aria-hidden="true"></i> LIVE</span>
                        <span class="hf-viewers" title="Watching now"><i data-ov-icon="eye" aria-hidden="true"></i> ${viewers.toLocaleString()}</span>
                        ${canPlay || !constrained() ? '' : '<span class="hf-preview-note" title="Saving data: a new frame every few seconds">Frames · saving data</span>'}
                        <span class="hf-top-end">
                            ${canPlay ? `<button type="button" class="hf-sound" aria-pressed="${st.unmuted}" aria-label="${st.unmuted ? 'Mute' : 'Unmute'}" title="${st.unmuted ? 'Mute' : 'Unmute'}"><i data-ov-icon="${st.unmuted ? 'volume' : 'mute'}" aria-hidden="true"></i></button>` : ''}
                            <button type="button" class="hf-hide" title="Hide the featured stream (bring it back from the Live Now header)" aria-label="Hide the featured stream"><i data-ov-icon="close" aria-hidden="true"></i></button>
                        </span>
                    </div>
                    <div class="hf-cap" aria-hidden="true">
                        <h3 class="hf-title">${escText(s.title || 'Untitled Stream')}</h3>
                        <span class="hf-who">
                            ${typeof _avatarSpan === 'function' ? _avatarSpan(s.avatar_url, s.username, s.profile_color) : ''}
                            <b>${escText('@' + (s.username || s.display_name || ''))}</b>
                            ${typeof _catChipHtml === 'function' ? _catChipHtml(s.category, inferred, 'hf-tag') : (s.category ? `<span class="hf-tag">${escText(s.category)}</span>` : '')}
                            ${up ? `<span class="hf-up"><i data-ov-icon="clock" aria-hidden="true"></i> ${escText(up)}</span>` : ''}
                        </span>
                        ${labelChips}
                    </div>
                </div>
                <div class="hf-panel">
                    <div class="hf-head">
                        <h3 class="hf-title">${escText(s.title || 'Untitled Stream')}</h3>
                        <a class="hf-who" href="${escText(chan)}" onclick="return handleLinkClick(event, '${escText(chan)}')">
                            ${typeof _avatarSpan === 'function' ? _avatarSpan(s.avatar_url, s.username, s.profile_color) : ''}
                            <b>${escText('@' + (s.username || s.display_name || ''))}</b>
                            ${s.category ? `<span class="hf-tag">${escText(s.category)}</span>` : ''}
                            ${up ? `<span class="hf-up"><i data-ov-icon="clock" aria-hidden="true"></i> ${escText(up)}</span>` : ''}
                        </a>
                        ${labelChips}
                    </div>
                    ${lead ? `<div class="hf-now" data-src="${now ? 'moment' : 'summary'}"><span class="hf-now-head"><i data-ov-icon="spark" aria-hidden="true"></i> Right now <span>${escText(leadAgo)}</span></span><span class="hf-now-v">${escText(lead)}</span></div>` : ''}
                    <a class="hf-livechat" href="${escText(chan)}" onclick="return handleLinkClick(event, '${escText(chan)}')" aria-label="Watch &amp; chat on ${escText(s.display_name || s.username || 'the stream')}">
                        <span class="hf-lc-head"><span class="hf-lc-pulse" aria-hidden="true"></span>Live chat</span>
                        <ul class="hf-livechat-list" aria-label="Live chat preview"></ul>
                        <span class="hf-say"><span class="hf-say-text">Say hi to ${escText(who)}…</span><span class="hf-say-hint">No account needed</span><span class="hf-say-go" aria-hidden="true"><i data-ov-icon="send"></i></span></span>
                    </a>
                    <div class="hf-actions">
                        <a class="hf-watch" href="${escText(chan)}" onclick="return handleLinkClick(event, '${escText(chan)}')"><i data-ov-icon="play" aria-hidden="true"></i> Watch &amp; chat</a>
                        ${d.count > 1 ? `<button type="button" class="hf-next" title="The next live stream"><i data-ov-icon="fast-forward" aria-hidden="true"></i> Next <small>${d.count} live</small></button>` : ''}
                    </div>
                </div>
            </div>`;
        $('.hf-hide').addEventListener('click', () => setOff(true));
        const sound = $('.hf-sound');
        if (sound) sound.addEventListener('click', () => {
            st.unmuted = !st.unmuted;
            if (st.player) st.player.setMuted(!st.unmuted);
            sound.setAttribute('aria-pressed', String(st.unmuted));
            sound.setAttribute('aria-label', st.unmuted ? 'Mute' : 'Unmute'); sound.title = st.unmuted ? 'Mute' : 'Unmute';
            sound.innerHTML = `<i data-ov-icon="${st.unmuted ? 'volume' : 'mute'}" aria-hidden="true"></i>`;
        });
        const next = $('.hf-next');
        if (next) next.addEventListener('click', () => { st.skip = s.id; load(true); });
        armRotate(d);
        startPlayer(s);
        startChat(s);
    }

    async function startPlayer(s) {
        destroyPlayer();
        const media = $('.hf-media');
        if (!media) return;
        const gen = ++st.gen;
        let p = null;
        try {
            if (constrained()) p = playFrames(s, media);
            else if (s.protocol === 'rtmp' && s.endpoint && s.endpoint.flvUrl) p = await playFlv(s.endpoint.flvUrl, media);
            else if (s.protocol === 'jsmpeg' && s.endpoint) p = await playJsmpeg(s.endpoint, media);
            else p = playFrames(s, media);
        } catch {
            p = playFrames(s, media);
        }
        if (gen !== st.gen) { try { p.destroy(); } catch { /* */ } return; }
        st.player = p;
        st.broken = false;
        if (!st.visible || document.hidden) p.pause();
    }

    /**
     * The live feed failed (a dropped network, a source that went away): try again by ourselves,
     * and fall back to the live frames when it keeps failing — a picture that stands still is
     * better than a broken player, and the reader can always open the channel.
     */
    function scheduleRetry(delay = 4000) {
        if (st.retryTimer) return;
        st.broken = true;
        st.retryTimer = setTimeout(() => {
            st.retryTimer = 0;
            if (!st.current || !st.el || st.el.hidden) return;
            st.retries++;
            if (st.retries > 4) {
                console.warn('[Featured] The live feed keeps failing — showing the live frames instead');
                destroyPlayer();
                st.player = playFrames(st.current, $('.hf-media'));
                return;
            }
            console.warn(`[Featured] Trying the live feed again (${st.retries}/4)`);
            startPlayer(st.current);
        }, delay);
    }

    /** Only the parts that change between polls; the player stays put unless the stream changed. */
    function update(d) {
        const s = d.stream;
        st.count = Number(d.count) || 0;
        const v = $('.hf-viewers');
        if (v) v.innerHTML = `<i data-ov-icon="eye" aria-hidden="true"></i> ${Number(s.total_viewer_count || s.viewer_count || 0).toLocaleString()}`;
        for (const t of st.el.querySelectorAll('.hf-title')) if (t.textContent !== (s.title || 'Untitled Stream')) t.textContent = s.title || 'Untitled Stream';
        const m = d.moment;
        const text = momentText(m);
        if (text) {
            if (!$('.hf-now')) setNowLine(text);
            const now = $('.hf-now');
            const body = now && now.querySelector('.hf-now-v');
            if (now) now.dataset.src = 'moment';
            if (body && body.textContent !== text) {
                now.classList.add('is-updating');
                setTimeout(() => { body.textContent = text; const span = now.querySelector('.hf-now-head span'); if (span) span.textContent = typeof timeAgo === 'function' && m.captured_at ? timeAgo(m.captured_at) : ''; now.classList.remove('is-updating'); }, 300);
            }
        }
        if (st.player && st.player.video === undefined && s.thumbnail_url && st.current) st.current.thumbnail_url = s.thumbnail_url;
        if (d.stream) {
            st.lastData = { ...(st.lastData || {}), ...d };
            setNowLine(chatNowText(d, s));
            if (st.chat.id === s.id && !st.chat.timer && !st.chat.loading && chatActive()) scheduleChat(0);
        }
    }

    async function load(force) {
        if (!st.el || isOff()) return;
        let d;
        try { d = await api('/home/featured' + (st.skip ? `?not=${encodeURIComponent(st.skip)}` : '')); } catch { return; }
        st.skip = null;
        if (!d || !d.stream) { stop(); return; }
        const changed = !st.current || st.current.id !== d.stream.id || force;
        if (changed) {
            const media = $('.hf-media');
            if (media) { media.classList.add('is-switching'); await new Promise((r) => setTimeout(r, 220)); }
            st.current = d.stream;
            st.retries = 0;      // a new stream starts with a clean sheet
            render(d);
        } else update(d);
        st.el.hidden = false;
        if (!st.chat.timer && !st.chat.loading && chatActive()) scheduleChat(0);
        markGrid();
    }

    function watchVisibility() {
        if (st.io) return;
        const onVis = () => {
            if (st.player) (document.hidden || !st.visible) ? st.player.pause() : st.player.resume();
            if (chatActive()) {
                if (!st.chat.timer && !st.chat.loading) scheduleChat(0);
            } else {
                if (st.chat.timer) { clearTimeout(st.chat.timer); st.chat.timer = 0; }
                if (st.chat.ctrl) { try { st.chat.ctrl.abort(); } catch { /* */ } st.chat.ctrl = null; }
            }
        };
        document.addEventListener('visibilitychange', onVis);
        st.el.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') st.hover = true; });
        st.el.addEventListener('pointerleave', () => { st.hover = false; });
        st.el.addEventListener('touchstart', () => { st.touchUntil = Date.now() + 10000; }, { passive: true });
        try {
            st.io = new IntersectionObserver((entries) => { st.visible = !!(entries[0] && entries[0].isIntersecting); onVis(); }, { threshold: 0.15 });
            st.io.observe(st.el);
        } catch { st.io = { disconnect() { } }; }
        document.addEventListener('ov:page', (e) => { if (!e.detail || e.detail.page !== 'home') stop(); });
        // The network came back: a feed that had failed tries again by itself.
        window.addEventListener('online', () => { if (st.broken) scheduleRetry(500); });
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
        st.el = document.getElementById('home-featured');
        if (!st.el || !st.hasLive || isOff()) { stop(); return; }
        if (st.poll) return; // already running; the live-list poll calls this every 20 s
        watchVisibility();
        load(false);
        clearInterval(st.poll);
        st.poll = setInterval(() => { if (!document.hidden) load(false); }, POLL_MS);
    }
    function stop() {
        clearInterval(st.poll); st.poll = 0;
        stopRotate();
        if (st.retryTimer) { clearTimeout(st.retryTimer); st.retryTimer = 0; }
        stopChat();
        destroyPlayer();
        st.current = null;
        st.lastData = null;
        if (st.el) { st.el.hidden = true; st.el.innerHTML = ''; }
        markGrid();
    }

    window.homeFeatured = { boot, stop, setOff, isOff, markGrid };
})();
