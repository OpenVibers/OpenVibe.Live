/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — Global chat page (/chat): AI summary panel and timeline browser.

   Split out of app.js, which every page used to download and parse. This file loads with its
   route (public/features.json); it runs after app.js and relies on app.js globals.
   ═══════════════════════════════════════════════════════════════ */
/* ── Global Chat Page ──────────────────────────────────────── */
function loadChatPage() {
    // OpenVibe.Chat's own app, signed in as you, with the voice channels above it (12-11). Live's own chat is the way
    // back when the frame cannot sign in (a browser that keeps no cookie in a frame) or does not answer.
    if (_chatAppMount()) return;
    _loadLiveChatPage();
}

/* ── OpenVibe.Chat in the page (the owner, 2026-12-11: "Just use openvibe.chat … make sure that it just uses the same
   code unified from openvibe.chat … On openvibe.live, you should use the same freaking thing, but also have a voice
   channel at the top"). Chat's /embed/app (OpenVibe.Chat server/web/app-embed-pages.js) says hello from every page it
   opens; the answer is your Network token, posted only to Chat's origin, so the frame is signed in as you (a
   Partitioned cookie, kept only under openvibe.live). ?classic=1 keeps Live's own chat. ── */
const CHAT_APP_ORIGIN = (typeof window !== 'undefined' && window.OV_CHAT_APP_ORIGIN) || 'https://openvibe.chat';
const CHAT_APP_WAIT_MS = 12000;
let _chatApp = null;   // { wrap, frame, timer, sent, refresh }

function _chatAppToken() {
    try { return typeof getStoredAuthToken === 'function' ? (getStoredAuthToken() || null) : null; } catch { return null; }
}

function _chatAppMount() {
    if (/[?&]classic=1(?:&|$)/.test(location.search || '')) return false;
    const layout = document.querySelector('#page-chat .chat-voice-layout');
    const main = layout && layout.querySelector('.global-chat-main');
    if (!layout || !main) return false;
    if (_chatApp && _chatApp.failed) return false;
    if (_chatApp && _chatApp.wrap.isConnected) return true;
    const wrap = document.createElement('div');
    wrap.className = 'chat-app-frame';
    const frame = document.createElement('iframe');
    frame.title = 'OpenVibe.Chat';
    frame.setAttribute('allow', 'microphone; camera; display-capture; autoplay; clipboard-write; fullscreen');
    frame.referrerPolicy = 'origin';
    frame.src = `${CHAT_APP_ORIGIN}/embed/app?path=${encodeURIComponent('/')}`;
    // Waiting is the mark's (12-16): the frame stays out of sight until Chat's own page says hello, then fades in.
    const wait = document.createElement('p');
    wait.className = 'chat-app-wait';
    wait.setAttribute('role', 'status');
    const mark = document.createElement('span');
    mark.className = 'ov-mark'; mark.setAttribute('data-state', 'busy'); mark.setAttribute('data-size', '44'); mark.setAttribute('aria-hidden', 'true');
    const words = document.createElement('span');
    words.textContent = 'Opening chat';
    wait.append(mark, words);
    wrap.append(frame, wait);
    layout.insertBefore(wrap, main);
    layout.classList.add('is-app');
    main.hidden = true;
    _chatApp = { wrap, frame, sent: false, failed: false, timer: setTimeout(() => _chatAppFallback('no answer'), CHAT_APP_WAIT_MS), refresh: null };
    if (!window._chatAppListening) {
        window._chatAppListening = true;
        window.addEventListener('message', _chatAppOnMessage);
        // Another account (or signing out): the frame opens again as that person.
        window.addEventListener('openvibe-auth-changed', () => { if (_chatApp && !_chatApp.failed && _chatApp.frame.isConnected) _chatApp.frame.src = _chatApp.frame.src; });
        // Another theme picked while the chat is open: the frame takes it too.
        if (typeof MutationObserver === 'function' && document.documentElement) {
            let soon = 0;
            new MutationObserver(() => { clearTimeout(soon); soon = setTimeout(() => _chatAppSendTheme(), 120); })
                .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
        }
    }
    // The token Chat holds lasts an hour: a fresh one every half hour, besides the one each page gets when it opens.
    _chatApp.refresh = setInterval(() => _chatAppSendToken(), 30 * 60 * 1000);
    return true;
}

function _chatAppSendToken(target) {
    if (!_chatApp || _chatApp.failed) return;
    const win = target || (_chatApp.frame && _chatApp.frame.contentWindow);
    if (!win) return;
    const token = _chatAppToken();
    _chatApp.sent = !!token;
    try { win.postMessage({ type: 'ov-chat-token', token }, CHAT_APP_ORIGIN); } catch { /* the frame went away */ }
}

/* The page's look, for the frame (12-16, the owner: "feels less like an iframe and lazily thrown in … more built into the
   site and page", "make everything blend in better"): the theme's colours as this page has them, light or dark, and
   blend, so Chat lets this page's background show through (OpenVibe.Chat public/web/embed-app.js 'ov-chat-theme'). */
const CHAT_APP_THEME_VARS = ['--bg-primary', '--bg-secondary', '--bg-tertiary', '--bg-card', '--bg-hover', '--text-primary', '--text-secondary',
    '--text-muted', '--border', '--border-color', '--accent', '--accent-light', '--accent-strong', '--accent-hover', '--on-accent',
    '--on-accent-strong', '--danger', '--danger-text', '--success', '--success-text', '--warning', '--warning-text'];
function _chatAppLook() {
    if (typeof getComputedStyle !== 'function' || !document.documentElement) return null;
    const cs = getComputedStyle(document.documentElement);
    const vars = {};
    CHAT_APP_THEME_VARS.forEach((k) => { const v = cs.getPropertyValue(k).trim(); if (v && v.length <= 200) vars[k] = v; });
    if (!vars['--border-color'] && vars['--border']) vars['--border-color'] = vars['--border'];
    const scheme = /dark/.test(cs.colorScheme || '') && !/light/.test(cs.colorScheme || '') ? 'dark'
        : (/light/.test(cs.colorScheme || '') && !/dark/.test(cs.colorScheme || '') ? 'light' : (document.documentElement.classList.contains('light') ? 'light' : 'dark'));
    return { type: 'ov-chat-theme', vars, scheme, blend: true };
}
function _chatAppSendTheme(target) {
    if (!_chatApp || _chatApp.failed) return;
    const win = target || (_chatApp.frame && _chatApp.frame.contentWindow);
    const look = _chatAppLook();
    if (!win || !look) return;
    try { win.postMessage(look, CHAT_APP_ORIGIN); } catch { /* the frame went away */ }
}

function _chatAppOnMessage(e) {
    if (!_chatApp || _chatApp.failed || e.origin !== CHAT_APP_ORIGIN || !e.data || typeof e.data !== 'object') return;
    if (_chatApp.frame && e.source !== _chatApp.frame.contentWindow) return;
    if (e.data.type === 'ov-chat-hello') {
        clearTimeout(_chatApp.timer);
        _chatAppSendTheme(e.source);
        _chatAppSendToken(e.source);
        // Chat's own page (not the sign-in step) is up: it fades in, in this page's look.
        if (e.data.path && !/^\/embed\//.test(String(e.data.path))) _chatApp.wrap.classList.add('is-ready');
        // Tell Chat this host can take a live link to the top level; an older host stays silent and Chat leaves the link native.
        try { e.source.postMessage({ type: 'ov-chat-capabilities', navigate: true }, CHAT_APP_ORIGIN); } catch { /* the frame went away */ }
        return;
    }
    // A link inside the embedded Chat that belongs to Live (a live chip, a channel): the host changes the top-level page,
    // so the frame never becomes a second site inside Live. Chat sends the absolute href.
    if (e.data.type === 'ov-chat-navigate') {
        try {
            const u = new URL(String(e.data.href || ''), 'https://openvibe.live');
            if (u.origin !== 'https://openvibe.live' || !/^\/@[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_-]+)?\/?$/.test(u.pathname)) return;
            if (typeof _chatHopWouldEndBroadcast === 'function' && _chatHopWouldEndBroadcast()) {
                if (typeof toast === 'function') toast("You're live in this tab — stop your broadcast before switching streams", 'info');
                return;
            }
            window.location.assign(u.pathname + u.search + u.hash);
        } catch { /* a malformed href stays in the frame */ }
        return;
    }
    // "Sign in" inside Chat: Live's own sign-in, then the frame gets the token (12-11, never a sign-in inside the frame).
    if (e.data.type === 'ov-chat-signin') {
        if (typeof doLogin === 'function') doLogin();
        return;
    }
    if (e.data.type === 'ov-chat-ready') {
        // Sent a token but the frame is not signed in: this browser keeps no cookie in a frame. Live's own chat, then.
        if (_chatApp.sent && !e.data.signed_in) { _chatAppFallback('not signed in'); return; }
        // Shown once Chat's own page says hello (above), not this sign-in step's page.
    }
}

function _chatAppFallback(why) {
    if (!_chatApp || _chatApp.failed) return;
    _chatApp.failed = true;
    clearTimeout(_chatApp.timer);
    clearInterval(_chatApp.refresh);
    const layout = _chatApp.wrap.parentElement;
    _chatApp.wrap.remove();
    if (layout) {
        layout.classList.remove('is-app');
        const main = layout.querySelector('.global-chat-main');
        if (main) main.hidden = false;
    }
    console.info('[chat] OpenVibe.Chat frame:', why, '- Live chat instead');
    _loadLiveChatPage();
}

function _loadLiveChatPage() {
    // Connect to global chat (no streamId). initChat loads the history itself — this page used to
    // load and render all 500 rows a second time right after it.
    withChatUi(() => initChat(null));
    // Global chat AI overview + timeline (refreshed periodically)
    loadGlobalChatAi();
    if (window._globalAiPollTimer) clearInterval(window._globalAiPollTimer);
    window._globalAiPollTimer = setInterval(loadGlobalChatAi, 90000);
}

async function loadGlobalChatAi() {
    const strip = document.getElementById('global-ai-strip');
    const panel = document.getElementById('global-ai-panel');
    if (!strip || !panel) return;
    let insight = null;
    try { insight = (await api('/chat/ai/global')).insight; } catch { /* silent */ }
    // The AI's words go through the same friendly filter as the chat they summarise (12-10, Maticus).
    try { if (typeof window.ovFriendlyReady === 'function') await window.ovFriendlyReady(); } catch { /* the words as they are */ }
    const ft = (t) => (typeof window.ovFriendlyText === 'function' ? window.ovFriendlyText(t) : String(t || ''));
    // A read older than 12 hours is not "now": the strip steps aside (the panel keeps the notes and the timeline). The
    // owner, 11-13: Global's line was three days old.
    if (insight && insight.updated_at && _gaiAgeMs(insight.updated_at) > 12 * 3600e3) insight = { ...insight, overview: '' };
    if (!insight || !insight.overview) {
        _gaiTicker(null, '');
        strip.style.display = 'none';
        // Keep the panel only if the user had already opened it.
        if (!panel.classList.contains('gai-user-opened')) panel.style.display = 'none';
        return;
    }
    // Header strip (compact)
    const stripText = document.getElementById('global-ai-strip-text');
    strip.style.display = 'flex';
    if (stripText) _gaiTicker(stripText, ft(insight.overview));

    // Full panel
    const ov = document.getElementById('global-ai-overview');
    if (ov) ov.textContent = ft(insight.overview);
    const meta = document.getElementById('global-ai-meta');
    if (meta) {
        const bits = [];
        if (insight.window_label) bits.push(insight.window_label);
        if (insight.updated_at) bits.push('updated ' + _aiTimeAgo(insight.updated_at));
        meta.textContent = bits.join(' · ');
    }
    // The timeline is now a browsable/searchable, infinite-scroll list (fed by /chat/ai/timeline).
    // Initialise once so polling doesn't clobber the user's scroll/search.
    if (document.getElementById('global-ai-timeline') && !_gaiTlInited) { _gaiTlInited = true; _gaiTlInit(); }
    const mem = document.getElementById('global-ai-memory');
    if (mem) mem.textContent = ft(insight.memory || '');
    if (mem && !insight.memory) { mem.innerHTML = '<span class="gai-empty">Still building a picture of the community…</span>'; }
}

/** The friendly filter over an AI line (12-10): the words it folds out of chat, masked, while it is on. */
function _gaiFt(t) { return typeof window.ovFriendlyText === 'function' ? window.ovFriendlyText(t) : String(t || ''); }

/** How old a read is; Chat's times are UTC with no zone ("2026-11-10 08:38:23"). */
function _gaiAgeMs(ts) {
    const s = String(ts || '');
    const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
    return Number.isFinite(t) ? Date.now() - t : 0;
}

/**
 * The strip reads like a ticker (the owner, 11-13: "make it scroll … scrolls through the summary … click to expand"):
 * one sentence at a time, each rolling in every five seconds; one longer than the strip pans to its end first. It
 * waits while a pointer is over it, while the panel is open and while the tab is hidden. With motion off the words
 * change in place.
 */
let _gaiTick = { timer: 0, parts: [], i: 0 };
function _gaiTicker(el, text) {
    clearInterval(_gaiTick.timer);
    const parts = (String(text || '').match(/[^.!?…]+[.!?…]+["”’)]*|[^.!?…]+$/g) || []).map((x) => x.trim()).filter(Boolean).slice(0, 4);
    _gaiTick = { timer: 0, parts, i: 0 };
    if (!el) return;
    const show = (i, roll) => {
        let t = el.querySelector('.gai-t');
        if (!t) { t = document.createElement('span'); t.className = 'gai-t'; el.replaceChildren(t); }
        t.textContent = parts[i] || '';
        el.classList.remove('gai-roll', 'gai-pan');
        void el.offsetWidth;
        if (roll) el.classList.add('gai-roll');
        const over = t.scrollWidth - el.clientWidth;
        if (over > 4) { el.style.setProperty('--gai-shift', `${-over - 8}px`); el.style.setProperty('--gai-pan-s', `${Math.min(9, 2 + over / 40)}s`); el.classList.add('gai-pan'); }
    };
    show(0, false);
    if (parts.length < 2 && !el.classList.contains('gai-pan')) return;
    _gaiTick.timer = setInterval(() => {
        if (document.hidden || !el.isConnected || el.matches(':hover') || el.closest('.global-ai-strip.open')) return;
        if (parts.length < 2) { show(0, false); return; }
        _gaiTick.i = (_gaiTick.i + 1) % parts.length;
        show(_gaiTick.i, true);
    }, 5200 + (el.classList.contains('gai-pan') ? 2000 : 0));
}

// ── Global chat AI timeline browser (search + period jump + infinite scroll) ─────────────
let _gaiTlInited = false;
let _gaiTl = { q: '', since: null, periodBefore: null, oldestTs: 0, loading: false, done: false, lastDay: null };
let _gaiTlSearchTimer = null;

function _gaiTlPeriodBounds(period) {
    const startOfToday = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })();
    switch (period) {
        case 'today': return { since: startOfToday, before: null };
        case 'yesterday': return { since: startOfToday - 86400000, before: startOfToday };
        case 'week': return { since: startOfToday - 6 * 86400000, before: null };
        case 'month': return { since: startOfToday - 29 * 86400000, before: null };
        default: return { since: null, before: null };
    }
}
function _gaiTlPeriod(period, btn) {
    document.querySelectorAll('#gai-tl-periods .gai-tl-chip').forEach(b => b.classList.toggle('active', b === btn));
    const b = _gaiTlPeriodBounds(period);
    _gaiTl.since = b.since; _gaiTl.periodBefore = b.before;
    _gaiTlInit();
}
function _gaiTlSearchDebounced(v) {
    clearTimeout(_gaiTlSearchTimer);
    _gaiTlSearchTimer = setTimeout(() => { _gaiTl.q = (v || '').trim(); _gaiTlInit(); }, 300);
}
function _gaiTlOnScroll(el) {
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 90) _gaiTlLoad(false);
}
async function _gaiTlInit() {
    _gaiTl.oldestTs = 0; _gaiTl.done = false; _gaiTl.loading = false; _gaiTl.lastDay = null;
    const el = document.getElementById('global-ai-timeline');
    if (el) { el.innerHTML = '<div class="loading-spinner"><span class="ov-mark" data-state="busy" data-size="32" aria-hidden="true"></span></div>'; el.scrollTop = 0; }
    await _gaiTlLoad(true);
}
async function _gaiTlLoad(reset) {
    if (_gaiTl.loading || (_gaiTl.done && !reset)) return;
    _gaiTl.loading = true;
    const p = new URLSearchParams({ limit: '25' });
    if (_gaiTl.q) p.set('q', _gaiTl.q);
    if (_gaiTl.since) p.set('since', String(_gaiTl.since));
    if (reset && _gaiTl.periodBefore) p.set('before', String(_gaiTl.periodBefore));
    else if (!reset && _gaiTl.oldestTs) p.set('before', String(_gaiTl.oldestTs));
    let data;
    try { data = await api('/chat/ai/timeline?' + p.toString()); } catch { _gaiTl.loading = false; return; }
    const el = document.getElementById('global-ai-timeline');
    if (!el) { _gaiTl.loading = false; return; }
    const events = data.events || [];
    if (reset) { el.innerHTML = ''; _gaiTl.lastDay = null; }
    if (events.length) {
        el.insertAdjacentHTML('beforeend', _gaiTlRenderGroups(events));
        _gaiTl.oldestTs = new Date(String(events[events.length - 1].ts).replace(' ', 'T') + 'Z').getTime();
    } else if (reset) {
        el.innerHTML = `<div class="gai-empty">${_gaiTl.q ? 'No moments match your search.' : 'No standout moments logged yet.'}</div>`;
    }
    _gaiTl.done = !data.hasMore;
    _gaiTl.loading = false;
}
function _gaiTlDayLabel(d) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const dd = new Date(d); dd.setHours(0, 0, 0, 0);
    const diff = Math.round((today - dd) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}
function _gaiTlRenderGroups(events) {
    let html = '';
    for (const e of events) {
        const d = new Date(String(e.ts).replace(' ', 'T') + 'Z');
        const dayKey = d.toDateString();
        if (dayKey !== _gaiTl.lastDay) { _gaiTl.lastDay = dayKey; html += `<div class="gai-tl-day">${esc(_gaiTlDayLabel(d))}</div>`; }
        html += `<div class="gai-tl-item">
            <div class="gai-tl-when">${esc(_aiTimeAgo(e.ts))}</div>
            <div class="gai-tl-label">${esc(_gaiFt(e.label || ''))}</div>
            ${e.detail ? `<div class="gai-tl-detail">${esc(_gaiFt(e.detail))}</div>` : ''}
        </div>`;
    }
    return html;
}

function toggleGlobalAiPanel() {
    const panel = document.getElementById('global-ai-panel');
    const strip = document.getElementById('global-ai-strip');
    if (!panel) return;
    const showing = panel.style.display !== 'none' && panel.style.display !== '';
    if (showing) {
        panel.style.display = 'none';
        panel.classList.remove('gai-user-opened');
        if (strip) strip.classList.remove('open');
    } else {
        panel.style.display = 'block';
        panel.classList.add('gai-user-opened');
        if (strip) strip.classList.add('open');
        panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
}
