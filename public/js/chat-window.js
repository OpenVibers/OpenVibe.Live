/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — the floating Global Chat window is OpenVibe.Chat itself.

   The owner, 2026-12-26: "update this so it has the new version of global chat and our discord competitor
   openvibe.chat … so it shared same universal system with previews and rich embeds and cool shit". The window's
   frame is openvibe-shared's ov-chat-embed.js, as on /chat: one chat, one place to draw it. Live keeps the
   window (its bar, drag, resize, the unread count) and its own older list, which stands in when the frame cannot
   work here (no answer, or a browser that keeps no sign-in in a frame).

   Loaded by fcwToggle (chat.js) the first time the window opens: features.json "chatWindow".
   ═══════════════════════════════════════════════════════════════ */
(function (root) {
    'use strict';
    const doc = root.document;
    const ORIGIN = root.OV_CHAT_APP_ORIGIN || 'https://openvibe.chat';
    let state = null, failed = false;
    // Less than this between the page's height and what is left of it is a scrollbar or a browser bar, not a keyboard.
    const KEYBOARD_PX = 48;

    const token = () => { try { return typeof getStoredAuthToken === 'function' ? (getStoredAuthToken() || null) : null; } catch { return null; } };
    const box = () => doc.getElementById('floating-chat-widget');

    function unmount() {
        const s = state;
        if (!s) return;
        state = null;
        root.removeEventListener('message', onMessage);
        root.removeEventListener('openvibe-auth-changed', again);
        s.handle.destroy();
        s.host.remove();
        const w = box();
        if (w) w.classList.remove('is-chat-app', 'is-chat-ready');
        fit();
    }
    // Another account, or signed out: the frame signs in again from the start.
    function again() {
        if (!state) return;
        unmount();
        if (box()?.style.display !== 'none') mount();
    }
    /** A Live link pressed in the chat opens here, not in the frame (the same answer the /chat page gives). */
    function onMessage(e) {
        const s = state;
        if (!s || e.origin !== s.origin || e.source !== s.handle.frame?.contentWindow || !e.data || typeof e.data !== 'object') return;
        if (e.data.type === 'ov-chat-hello') {
            try { e.source.postMessage({ type: 'ov-chat-capabilities', navigate: true }, s.origin); } catch { /* the frame went away */ }
            return;
        }
        if (e.data.type !== 'ov-chat-navigate') return;
        let u;
        try { u = new URL(String(e.data.href || ''), 'https://openvibe.live'); } catch { return; }
        if (u.origin !== 'https://openvibe.live' || !/^\/@[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_-]+)?\/?$/.test(u.pathname)) return;
        if (typeof _chatHopWouldEndBroadcast === 'function' && _chatHopWouldEndBroadcast()) {
            if (typeof toast === 'function') toast("You're live in this tab: stop your broadcast before switching streams", 'info');
            return;
        }
        if (typeof navigate === 'function') navigate(u.pathname + u.search + u.hash); else root.location.assign(u.pathname + u.search + u.hash);
    }

    /** The height a keyboard on the screen leaves (the page itself keeps its own): beside the page on a low screen the window is that high.
        is-keyboard only while a keyboard takes part of the screen: a window that is simply low keeps the place it was dragged to. */
    function fit() {
        const v = root.visualViewport, w = box();
        if (!v || !w || v.scale > 1.01) return;
        w.style.setProperty('--fcw-vh', `${Math.round(v.height)}px`);
        const page = root.innerHeight;
        w.classList.toggle('is-keyboard', page > 0 && page - v.height >= KEYBOARD_PX);
    }

    /** Put the chat in the window. false = Live's own list stays (it is already there, and stays connected). */
    function mount() {
        fit();
        if (failed) return false;
        if (state && state.host.isConnected) return true;
        unmount();
        const w = box(), body = w && w.querySelector('.fcw-body'), embed = root.OpenVibeChatEmbed;
        if (!body || typeof embed?.mount !== 'function') return false;
        const host = doc.createElement('div');
        host.className = 'fcw-app';
        body.appendChild(host);
        const s = { host, origin: new URL(ORIGIN).origin, handle: null };
        s.handle = embed.mount(host, {
            base: s.origin, path: '/', shell: 'channel', blend: true, token, wait: 'Opening Global',
            opener: doc.getElementById('floating-chat-fab'),
            onSignin: () => { if (typeof doLogin === 'function') doLogin(); },
            onReady: () => { if (state === s) w.classList.add('is-chat-ready'); },
            onEscape: () => { if (typeof fcwMinimize === 'function') fcwMinimize(); },
            onFallback: (why) => { if (state !== s) return; failed = true; unmount(); console.info('[chat] OpenVibe.Chat window:', why, '- Live chat instead'); },
        });
        if (!s.handle) { host.remove(); return false; }
        state = s;
        w.classList.add('is-chat-app');
        root.addEventListener('message', onMessage);
        root.addEventListener('openvibe-auth-changed', again);
        fit();
        return true;
    }

    // The native list remains after the frame is gone, so its height follows the viewport for the page's lifetime.
    root.visualViewport?.addEventListener('resize', fit);
    fit();
    root.OVLiveChatWindow = { mount, unmount, get on() { return !!state; } };
})(window);
