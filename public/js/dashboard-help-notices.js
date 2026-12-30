/* Somebody in the chat may need help (OpenVibe.Chat server/chat/help-notice.js): a calm notice at the very top of the
   streamer's dashboard while one is open. It says who, the whole line, the two lines before it and the time, with the
   help numbers to pass on (Copy), Answer in chat, Open the line and Done.
   - It reads GET /api/chat/channels/:id/moderation/help-notices, and takes Chat's `help_notice` frames on one chat
     socket, so a new notice (or a follow-up's count) shows without a reload.
   - Only for the room's owner, and only when Chat's own settings for the room carry `help_notice_enabled` (Chat knows
     the address) and it is on: else nothing is asked, nothing shows and nothing is logged.
   - A notice is for this person's own room only; a frame about any other room is dropped.
   - Never a sound, never in a frame (an overlay or a captured page). Done is kept in this browser. */
(function () {
    'use strict';
    const S = { user: null, channel: null, notices: new Map(), ws: null, retry: 2000, timer: null };
    const doneKey = () => `ov-help-done:${S.user}`;
    const doneIds = () => { try { return new Set(JSON.parse(localStorage.getItem(doneKey()) || '[]')); } catch { return new Set(); } };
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
        head.append(el('strong', null, `${who}${n.who && n.who.anon ? ' (guest)' : ''} may need help`), time);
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
        const open = [...S.notices.values()].filter((n) => !gone.has(n.id)).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
        box.replaceChildren(...open.map(card));
        box.hidden = !open.length;
    }

    function take(n) {
        if (!n || typeof n.id !== 'string' || typeof n.line !== 'string' || !n.room) return;
        if (Number(n.room.channel_user_id) !== Number(S.user)) return;   // this person's own room only
        S.notices.set(n.id, { ...(S.notices.get(n.id) || {}), ...n });
        render();
    }
    function done(id) {
        const gone = doneIds();
        gone.add(id);
        try { localStorage.setItem(doneKey(), JSON.stringify([...gone].slice(-200))); } catch { /* storage blocked: hidden until reload */ }
        render();
    }

    function connect() {
        if (S.ws || !S.channel || !onDashboard()) return;
        const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/chat`);
        S.ws = ws;
        ws.onopen = () => { S.retry = 2000; ws.send(JSON.stringify({ type: 'join', token: localStorage.getItem('token') || undefined })); };
        ws.onmessage = (e) => {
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
        if (!own || !('help_notice_enabled' in settings) || !Number(settings.help_notice_enabled)) { S.channel = null; stop(); return; }
        S.channel = Number(own.id);
        try {
            const data = await api(`/chat/channels/${S.channel}/moderation/help-notices`);
            if (S.user !== me) return;
            for (const n of data.notices || []) take(n);
        } catch { return; }
        connect();
    }

    document.addEventListener('ov:page', (e) => { if (e.detail && e.detail.page !== 'dashboard') stop(); });
    window.dashHelpNoticesStart = start;
    /** The open notice of line `id` (?line=) or held line `id` (?pending=), for the Moderation tab's search. */
    window.dashHelpNoticeFor = (key, id) => [...S.notices.values()].find((n) => lineOf(n, key) === Number(id)) || null;
})();
