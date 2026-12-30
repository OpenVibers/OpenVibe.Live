/* Somebody in the chat may need help (OpenVibe.Chat server/chat/help-notice.js): a calm notice at the very top of the
   streamer's dashboard while one is open. It says who, the whole line, the two lines before it and the time, with the
   help numbers to pass on (Copy), Answer in chat, Open the line and Done.
   - It reads GET /api/chat/channels/:id/moderation/help-notices, and takes Chat's `help_notice` frames on one chat
     socket, so a new notice (or a follow-up's count) shows without a reload.
   - Only for the room's owner, and only when Chat's own settings for the room carry `help_notice_enabled` (Chat knows
     the address) and it is on: else nothing is asked, nothing shows and nothing is logged.
   - A notice is for this person's own room only; a frame about any other room is dropped.
   - Never a sound, never in a frame (an overlay or a captured page). Done is kept in this browser, with the notice's
     count: a follow-up (more lines since) brings it back.
   - The list is read again each time the socket (re)opens, so a notice sent while it was down still shows; a failed read
     is tried again, and never stops the socket.
   - Switched off, or signed out in another tab: what shows goes at once and the socket closes. */
(function () {
    'use strict';
    const S = { user: null, channel: null, notices: new Map(), ws: null, retry: 2000, timer: null, listTimer: null, listRetry: 2000 };
    const doneKey = () => `ov-help-done:${S.user}`;
    /** id → the count (`more`) it had when Done was pressed. */
    const doneIds = () => {
        try {
            const v = JSON.parse(localStorage.getItem(doneKey()) || '{}');
            if (Array.isArray(v)) return new Map(v.map((id) => [String(id), 0]));
            return new Map(Object.entries(v && typeof v === 'object' ? v : {}).map(([id, more]) => [id, Number(more) || 0]));
        } catch { return new Map(); }
    };
    const isDone = (gone, n) => gone.has(n.id) && (Number(n.more) || 0) <= gone.get(n.id);
    const onDashboard = () => location.pathname.startsWith('/dashboard');
    const lineOf = (n, key) => { try { return Number(new URL(n.link, location.origin).searchParams.get(key)) || 0; } catch { return 0; } };
    const pathOf = (n) => { try { const u = new URL(n.link, location.origin); return u.pathname.startsWith('/dashboard/moderation') ? u.pathname + u.search : '/dashboard/moderation'; } catch { return '/dashboard/moderation'; } };

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = String(text);
        return e;
    }
    function link(text, href, icon) {
        const a = el('a', 'btn btn-outline');
        a.href = href;
        a.append(el('i', `fa-solid ${icon}`), ` ${text}`);
        a.addEventListener('click', (e) => { if (typeof handleLinkClick === 'function') handleLinkClick(e, href); });
        return a;
    }
    function button(text, icon, cls, fn) {
        const b = el('button', `btn ${cls}`);
        b.type = 'button';
        b.append(el('i', `fa-solid ${icon}`), ` ${text}`);
        b.addEventListener('click', fn);
        return b;
    }

    function card(n) {
        const c = el('article', 'dash-help-notice');
        c.dataset.noticeId = n.id;
        const head = el('p', 'dash-help-head');
        const who = (n.who && n.who.name) || 'Somebody';
        const time = el('time', 'dash-help-time', new Date(n.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        time.dateTime = n.at;
        head.append(el('strong', null, `${who}${n.who && n.who.anon && !/^anon/i.test(who) ? ' (anon)' : ''} may need help`), time);
        c.append(head);
        for (const b of (Array.isArray(n.before) ? n.before : []).slice(-2)) c.append(el('p', 'dash-help-before', b));
        c.append(el('p', 'dash-help-line', n.line));
        if (n.more > 0) c.append(el('p', 'dash-help-more', `${n.more} more ${n.more === 1 ? 'line' : 'lines'} since`));
        const help = (n.help && n.help.text) || '';
        if (help) {
            const row = el('p', 'dash-help-numbers');
            row.append(el('span', null, help), button('Copy', 'fa-copy', 'btn-outline', () => {
                if (typeof copyWords === 'function') copyWords(help, 'Help numbers copied');
            }));
            c.append(row);
        }
        const acts = el('div', 'dash-help-actions');
        const me = typeof currentUser !== 'undefined' && currentUser && currentUser.username;
        if (me) acts.append(link('Answer in chat', `/@${encodeURIComponent(me)}`, 'fa-comment'));
        acts.append(link('Open the line', pathOf(n), 'fa-arrow-right'), button('Done', 'fa-check', 'btn-primary', () => done(n.id)));
        c.append(acts);
        return c;
    }

    function render() {
        const top = document.querySelector('#page-dashboard .container');
        if (!top) return;
        let box = document.getElementById('dash-help-notices');
        if (!box) {
            box = el('div', 'dash-help-notices');
            box.id = 'dash-help-notices';
            box.setAttribute('role', 'region');
            box.setAttribute('aria-label', 'Somebody may need help');
            box.setAttribute('aria-live', 'polite');
        }
        if (box.parentElement !== top || top.firstElementChild !== box) top.prepend(box);
        const gone = doneIds();
        const open = [...S.notices.values()].filter((n) => !isDone(gone, n)).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
        const tall = box.offsetHeight;
        box.replaceChildren(...open.map(card));
        box.hidden = !open.length;
        // Notices that come in after Open the line scrolled to its line push it down: keep the marked line in view.
        const mark = document.activeElement;
        if (box.offsetHeight !== tall && mark && mark.classList && mark.classList.contains('dash-mod-marked')) mark.scrollIntoView({ block: 'center' });
    }

    function take(n) {
        if (!n || typeof n.id !== 'string' || typeof n.line !== 'string' || !n.room) return;
        if (Number(n.room.channel_user_id) !== Number(S.user)) return;   // this person's own room only
        S.notices.set(n.id, { ...(S.notices.get(n.id) || {}), ...n });
        render();
    }
    function done(id) {
        const gone = doneIds();
        const n = S.notices.get(id);
        gone.delete(id);
        gone.set(id, Number(n && n.more) || 0);
        try { localStorage.setItem(doneKey(), JSON.stringify(Object.fromEntries([...gone].slice(-200)))); } catch { /* storage blocked: hidden until reload */ }
        render();
    }
    /** Forget what shows (switched off, signed out): nothing stays on the screen. */
    function forget() {
        S.channel = null;
        stop();
        S.notices.clear();
        render();
    }

    /** The open notices, read on every (re)open of the socket `ws`; a failed read is tried again while it is open. */
    async function refresh(ws) {
        clearTimeout(S.listTimer);
        const me = S.user, ch = S.channel;
        try {
            const data = await api(`/chat/channels/${ch}/moderation/help-notices`);
            if (S.ws !== ws || S.user !== me || S.channel !== ch) return;   // closed, switched off or another account meanwhile
            S.listRetry = 2000;
            for (const n of data.notices || []) take(n);
        } catch {
            if (S.ws !== ws || S.user !== me || S.channel !== ch) return;
            S.listTimer = setTimeout(() => refresh(ws), S.listRetry * (0.75 + Math.random() / 2));
            S.listRetry = Math.min(S.listRetry * 2, 60000);
        }
    }

    function connect() {
        if (S.ws || !S.channel || !onDashboard()) return;
        const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/chat`);
        S.ws = ws;
        ws.onopen = () => {
            if (S.ws !== ws) return;
            S.retry = 2000;
            ws.send(JSON.stringify({ type: 'join', token: localStorage.getItem('token') || undefined }));
            refresh(ws);
        };
        ws.onmessage = (e) => {
            if (S.ws !== ws) return;
            let m = null;
            try { m = JSON.parse(e.data); } catch { return; }
            if (m && m.type === 'help_notice') take(m.notice);
        };
        ws.onclose = () => {
            if (S.ws !== ws) return;
            S.ws = null;
            if (!S.channel || !onDashboard()) return;
            S.timer = setTimeout(connect, S.retry * (0.75 + Math.random() / 2));
            S.retry = Math.min(S.retry * 2, 60000);
        };
    }
    function stop() {
        clearTimeout(S.timer);
        clearTimeout(S.listTimer);
        const ws = S.ws;
        S.ws = null;
        if (ws) try { ws.close(); } catch { /* closed */ }
    }

    async function start() {
        if (window.self !== window.top) return;   // a captured or embedded dashboard shows none
        const me = typeof currentUser !== 'undefined' && currentUser ? Number(currentUser.id) : 0;
        if (!me) return;
        if (S.user !== me) { stop(); S.user = me; S.channel = null; S.notices.clear(); }
        render();
        let channels = [];
        try { channels = (await api('/chat/channels/moderation/mine')).channels || []; } catch { return; }
        if (S.user !== me) return;   // another account signed in meanwhile: its own start() has it
        const own = channels.find((c) => Number(c.user_id) === me);
        const settings = (own && own.moderation_settings) || {};
        // Chat names the switch only once it serves the notices; off (or unknown) asks nothing.
        if (!own || !('help_notice_enabled' in settings) || !Number(settings.help_notice_enabled)) { forget(); return; }
        const ch = Number(own.id);
        if (S.channel !== ch) { stop(); S.channel = ch; }
        connect();   // its open reads the list
    }

    document.addEventListener('ov:page', (e) => { if (e.detail && e.detail.page !== 'dashboard') stop(); });
    // Signed out in another tab: this tab's socket still speaks for the account, so it closes and what shows goes.
    window.addEventListener('storage', (e) => {
        if ((e.key === null || e.key === 'token') && S.user && !localStorage.getItem('token')) forget();
    });
    window.dashHelpNoticesStart = start;
    /** The open notice of line `id` (?line=) or held line `id` (?pending=), for the Moderation tab's search. */
    window.dashHelpNoticeFor = (key, id) => [...S.notices.values()].find((n) => lineOf(n, key) === Number(id)) || null;
})();
