/* Somebody in the chat may need help (OpenVibe.Chat server/chat/help-notice.js): a calm notice at the very top of the
   streamer's dashboard while one is open. It says who, the whole line, the two lines before it and the time, with the
   help numbers to pass on (Copy), Answer in chat, Open the line and Done.
   - It reads GET /api/chat/channels/:id/moderation/help-notices, and takes Chat's `help_notice` frames on one chat
     socket, so a new notice (or a follow-up's count) shows without a reload.
   - For the room's owner and the room's moderators, and only when Chat's own settings for the room carry
     `help_notice_enabled` (Chat knows the address) and it is on: else nothing is asked, nothing shows and nothing is logged.
   - A notice is for a room this person owns or moderates; a frame about any other room is dropped. A moderated room
     counts only once Chat answered its read: a 403 (Chat does not show moderators the notices yet, or the person is no
     longer a moderator) takes the room's notices away, and its frames are dropped from then on.
   - A line from Twitch, Kick or YouTube says so ("NightOwl on Twitch"). Live's relays only read those
     chats, so the notice says an answer here does not reach them.
   - Never a sound, never in a frame (an overlay or a captured page). Done asks Chat (POST …/help-notices/:id/done) to close
     it for all of the room's staff; Chat's frame then says who, "Done by NAME", for a moment. While Chat has no such route
     (its notices carry no `done_by` yet) or the call fails, Done is kept in this browser, with the notice's count: a follow-up (more lines since) brings it back.
   - The list is read again each time the socket (re)opens, so a notice sent while it was down still shows; a failed read
     is tried again, and never stops the socket. The list is what is open: a notice Chat has closed since (Done by a
     moderator, a week old, its writer erased) goes, and a frame with `done_at` takes it away at once.
   - Switched off, or signed out in another tab: what shows goes at once and the socket closes. The session changed in
     another tab (another token, another account, a new sign-in): what shows goes too, and comes back only once Live's
     /auth/me says the session is still this page's person. Signed in, out or as another person in this tab
     (`openvibe-auth-changed`): the old person's notices go, and the new person's are read.
   - The browser studio (/broadcast, a phone going live has it open, not the dashboard): the same card at the top of the
     stream chat, for the streamer's own room only. Its frames come on the studio's own chat socket (chat.js hands
     `help_notice` and each join's `auth` on as `ov:chat-frame`; a join reads the list again), so no second socket.
     Answer in chat goes to the chat's box; Open the line opens a new tab, so the stream goes on.
   - Never in what is streamed: the card is in the chat beside the picture, never on the canvas. A shared screen or
     tab would show this page to viewers, so from the moment one is asked for until it ends the card is left out, and
     one line says why (it shows whether or not a notice is open, so it says nothing about anybody). */
(function () {
    'use strict';
    // rooms: the room's owner id → { ch: Chat's channel id, own, ok: Chat answered its read, wait: frames before that }. byWhom: id → "Done by" moment.
    const S = { user: null, rooms: new Map(), key: '', notices: new Map(), ws: null, retry: 2000, timer: null, listTimer: null, listRetry: 2000,
        gen: 0, seq: 0, seen: new Map(), closed: new Set(), unsure: false, byWhom: new Map(), saidTimer: null, closing: new Set(),
        feed: null, shareTimer: null, asked: new Set(), shares: new Set(), shared: false, startTimer: null, startRetry: 2000 };
    // feed: the studio's chat socket as the source (no socket of its own). asked: the shares being asked for (each
    // ov:display-capture's `ask`); shares: the video tracks they gave, live until they end.
    const SAID_MS = 4000;   // how long "Done by NAME" stays
    const roomOf = (n) => S.rooms.get(Number(n && n.room && n.room.channel_user_id));
    const keyOf = (rooms) => [...rooms].map(([owner, r]) => `${owner}:${r.ch}`).sort().join(',');
    /** What says who this tab is signed in as (staff-clone-notice.js reads the same keys). */
    const SESSION_KEYS = new Set(['token', 'ov_token', 'openvibe_active_account', 'ov_live_session_epoch']);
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
    /** Where the notices show: the dashboard, or the studio's chat (the go-live page with its chat). */
    const place = () => (location.pathname.startsWith('/dashboard') ? 'dashboard'
        : location.pathname.startsWith('/broadcast') && document.getElementById('bc-chat-sidebar') ? 'studio' : '');
    const onDashboard = () => place() === 'dashboard';
    const source = () => S.ws || S.feed;
    /** A screen or a tab shared from this browser, or one being asked for: viewers would see this page. */
    function sharing() {
        try {
            if (S.asked.size) return true;
            // What ov:display-capture handed over: the screen opened at Go live is in no stream yet (goLive's pending,
            // until Live answers POST /streams), and a call's screen share (call.js) is in none at all.
            for (const t of S.shares) {
                try { if (t.readyState === 'live') return true; else S.shares.delete(t); }
                catch { /* one unreadable track must not stop checking the others */ }
            }
            try { if (typeof callState !== 'undefined' && callState.screenTrack?.readyState === 'live') return true; }
            catch { /* still check the studio's streams */ }
            for (const ss of broadcastState.streams.values()) {
                // Read each source once, independently: one unavailable stream must not stop checking the others.
                const tracks = (key) => {
                    try {
                        const list = ss[key]?.getVideoTracks();
                        return Array.isArray(list) ? Array.from(list) : [];
                    } catch { return []; }
                };
                const screen = tracks('_screenStream');
                const shown = [...screen, ...tracks('localStream')];
                if (shown.some((t) => {
                    try { return t.readyState === 'live' && (screen.includes(t) || !!(t.getSettings && t.getSettings().displaySurface)); }
                    catch { return false; } // one unreadable track must not hide another track's settings
                })) return true;
            }
        } catch { /* no studio state yet */ }
        return false;
    }
    const lineOf = (n, key) => { try { return Number(new URL(n.link, location.origin).searchParams.get(key)) || 0; } catch { return 0; } };
    const pathOf = (n) => { try { const u = new URL(n.link, location.origin); return u.pathname.startsWith('/dashboard/moderation') ? u.pathname + u.search : '/dashboard/moderation'; } catch { return '/dashboard/moderation'; } };

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = String(text);
        return e;
    }
    function link(text, href, icon, away) {
        const a = el('a', 'btn btn-outline');
        a.href = href;
        a.append(el('i', `fa-solid ${icon}`), ` ${text}`);
        // From the studio, a new tab: leaving the page would leave the stream.
        if (away) { a.target = '_blank'; a.rel = 'noopener'; } else a.addEventListener('click', (e) => { if (typeof handleLinkClick === 'function') handleLinkClick(e, href); });
        return a;
    }
    function button(text, icon, cls, fn) {
        const b = el('button', `btn ${cls}`);
        b.type = 'button';
        b.append(el('i', `fa-solid ${icon}`), ` ${text}`);
        b.addEventListener('click', fn);
        return b;
    }

    function card(n, studio) {
        const c = el('article', 'dash-help-notice');
        c.dataset.noticeId = n.id;
        const head = el('p', 'dash-help-head');
        const who = (n.who && n.who.name) || 'Somebody';
        // A relayed line (Chat's who.platform_name): the streamer knows where the person is.
        const where = n.who && n.who.platform && typeof n.who.platform_name === 'string' ? n.who.platform_name : '';
        const time = el('time', 'dash-help-time', new Date(n.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        time.dateTime = n.at;
        head.append(el('strong', null, `${who}${n.who && n.who.anon && !/^anon/i.test(who) ? ' (anon)' : ''}${where ? ` on ${where}` : ''} may need help`), time);
        const room = roomOf(n);
        if (room && !room.own && n.room.name) head.append(el('span', 'dash-help-time', `in ${n.room.name}'s chat`));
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
        if (me && room && room.own) {
            const answer = studio ? button('Answer in chat', 'fa-comment', 'btn-outline', () => document.getElementById('bc-chat-input')?.focus())
                : link('Answer in chat', `/@${encodeURIComponent(me)}`, 'fa-comment');
            acts.append(answer);
            if (where) {
                // Live's relays (chat-relay-service.js) only read: nothing typed here goes back.
                const note = el('p', 'dash-help-where', `An answer in your chat does not reach ${where}. To reach ${who}, answer on ${where}.`);
                note.id = `dash-help-where-${n.id}`;
                answer.setAttribute('aria-describedby', note.id);
                c.append(note);
            }
        }
        acts.append(link('Open the line', pathOf(n), 'fa-arrow-right', studio), button('Done', 'fa-check', 'btn-primary', () => done(n.id)));
        c.append(acts);
        return c;
    }
    /** A notice somebody closed for the room's staff, for a moment: "Done by NAME". */
    function said(id) {
        const c = el('p', 'dash-help-done', `Done by ${S.byWhom.get(id).name}`);
        c.dataset.noticeId = id;
        c.setAttribute('role', 'status');
        return c;
    }

    function render() {
        const studio = place() === 'studio';
        const id = studio ? 'bc-help-notices' : 'dash-help-notices';
        const other = document.getElementById(studio ? 'dash-help-notices' : 'bc-help-notices');
        if (other) { other.replaceChildren(); other.hidden = true; }   // one place at a time
        const top = studio ? document.getElementById('bc-chat-sidebar') : document.querySelector('#page-dashboard .container');
        if (!top) return;
        let box = document.getElementById(id);
        if (!box) {
            box = el('div', studio ? 'dash-help-notices bc-help-notices' : 'dash-help-notices');
            box.id = id;
            box.setAttribute('role', 'region');
            box.setAttribute('aria-label', 'Somebody may need help');
            box.setAttribute('aria-live', 'polite');
        }
        // The studio: the chat's top, under its header (or the Chat and Viewers tabs when they show).
        if (!studio) { if (box.parentElement !== top || top.firstElementChild !== box) top.prepend(box); } else {
            const at = top.querySelector(':scope > :is(.chat-users-panel, .chat-messages)');
            if (box.parentElement !== top || box.nextElementSibling !== at) top.insertBefore(box, at);
        }
        const gone = doneIds();
        const open = [...S.notices.values()].filter((n) => !isDone(gone, n) && !S.closing.has(n.id) && (!studio || (roomOf(n) && roomOf(n).own)))
            .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
        const now = Date.now();
        for (const [id, b] of S.byWhom) if (b.until <= now) S.byWhom.delete(id);
        const tall = box.offsetHeight;
        S.shared = !!place() && !!S.rooms.size && sharing();
        if (S.shared) box.replaceChildren(el('p', 'dash-help-done', 'Help notices wait while you share a screen or a tab: viewers would see them here.'));
        else box.replaceChildren(...open.map((n) => card(n, studio)), ...[...S.byWhom.keys()].map(said));
        box.hidden = !box.childElementCount;
        // Notices that come in after Open the line scrolled to its line push it down: keep the marked line in view.
        const mark = document.activeElement;
        if (box.offsetHeight !== tall && mark && mark.classList && mark.classList.contains('dash-mod-marked')) mark.scrollIntoView({ block: 'center' });
    }

    function take(n, quiet) {
        if (!n || typeof n.id !== 'string' || typeof n.line !== 'string' || !n.room) return;
        const room = roomOf(n);
        if (!room) return;   // a room this person neither owns nor moderates
        // A moderated room counts once Chat answered its read: a frame before that waits for the answer (a 403 drops it).
        if (!room.own && !room.ok) { if (room.wait.length < 50) room.wait.push(n); return; }
        S.seen.set(n.id, ++S.seq);
        if (n.done_at || S.closed.has(n.id)) {
            // Closed by Chat (Done by the owner or a moderator): it goes, and an older read that still lists it never brings it back.
            // One that showed says who did it, for a moment.
            if (n.done_at && S.notices.has(n.id) && !isDone(doneIds(), S.notices.get(n.id)) && !S.byWhom.has(n.id)) {
                const name = n.done_by && typeof n.done_by.name === 'string' && n.done_by.name.trim() ? n.done_by.name.trim().slice(0, 60) : 'a moderator';
                S.byWhom.set(n.id, { name, until: Date.now() + SAID_MS });
                clearTimeout(S.saidTimer);   // one timer: the moment that ends last; render() takes the ones before it away
                S.saidTimer = setTimeout(render, SAID_MS + 50);
            }
            S.closed.add(n.id);
            if (S.closed.size > 500) S.closed.delete(S.closed.values().next().value);
            S.notices.delete(n.id);
        } else {
            const was = S.notices.get(n.id) || {};
            // A late read never lowers a follow-up's count a newer frame brought.
            S.notices.set(n.id, { ...was, ...n, more: Math.max(Number(was.more) || 0, Number(n.more) || 0) });
        }
        if (!quiet) render();
    }
    /** Done: Chat closes it for all of the room's staff (its frame, or its answer, says who). No route yet, or it failed: here only. */
    async function done(id) {
        const n = S.notices.get(id), room = roomOf(n), gen = S.gen, more = Number(n && n.more) || 0;
        if (!n || !room || S.closing.has(id)) return;
        // Chat's notices name done_by once it serves the route: before that, nothing is asked (no 404 in the console).
        if (!('done_by' in n)) { doneHere(id, more); return; }
        S.closing.add(id);   // it goes from the screen at once
        render();
        try {
            const d = await api(`/chat/channels/${room.ch}/moderation/help-notices/${encodeURIComponent(id)}/done`, { method: 'POST' });
            if (S.gen !== gen) return;
            if (!d || !d.notice || d.notice.id !== id || !d.notice.done_at) throw new Error('not closed');
            S.closing.delete(id);
            take(d.notice);
        } catch (e) {
            if (S.gen !== gen) return;
            S.closing.delete(id);
            if (e && e.status === 403 && !room.own) { leave(room); return; }   // no longer a moderator of the room
            doneHere(id, more);
        }
    }
    /** Done in this browser only, with the count it had when pressed: a follow-up (more lines since) brings it back. */
    function doneHere(id, more) {
        const gone = doneIds();
        gone.delete(id);
        gone.set(id, more);
        try { localStorage.setItem(doneKey(), JSON.stringify(Object.fromEntries([...gone].slice(-200)))); } catch { /* storage blocked: hidden until reload */ }
        render();
    }
    /** Forget what shows (switched off, signed out): nothing stays on the screen. */
    function forget() {
        S.gen++;   // whatever is still on its way (a start, a read) is for what was forgotten
        S.rooms = new Map();
        S.key = '';
        stop();
        S.notices.clear();
        S.seen.clear();
        S.closed.clear();
        S.byWhom.clear();
        clearTimeout(S.saidTimer);
        S.closing.clear();
        render();
    }
    /** A room Chat no longer shows this person (403): its notices go, and its frames are dropped from now on. */
    function leave(room) {
        for (const [owner, r] of S.rooms) if (r === room) S.rooms.delete(owner);
        for (const [id, n] of [...S.notices]) if (!roomOf(n)) { S.notices.delete(id); S.seen.delete(id); }
        render();
    }

    /** The open notices of every room, read on every (re)open of the socket `ws`; a failed read is tried again while it is open. */
    async function refresh(ws) {
        clearTimeout(S.listTimer);
        const me = S.user, key = S.key, gen = S.gen, mark = S.seq;
        const still = () => source() === ws && S.user === me && S.key === key && S.gen === gen;   // not closed, switched off or another account
        const reads = await Promise.all([...S.rooms.values()].map((room) => api(`/chat/channels/${room.ch}/moderation/help-notices`)
            .then((data) => ({ room, data }), (err) => ({ room, err }))));
        if (!still()) return;
        let again = false;
        for (const { room, data, err } of reads) {
            if (err && err.status === 403 && !room.own) { leave(room); continue; }   // Chat does not show this moderator the room
            // An answer without the list is not "none open": nothing goes, and it is read again.
            if (err || !data || !Array.isArray(data.notices)) { again = true; continue; }
            room.ok = true;
            const list = data.notices;
            const open = new Set(list.map((n) => n && n.id));
            // Not in the list: Chat closed it since. A frame that came in while the list was read is newer than the list and stays.
            for (const [id, n] of [...S.notices]) if (roomOf(n) === room && !open.has(id) && (S.seen.get(id) || 0) <= mark) { S.notices.delete(id); S.seen.delete(id); }
            for (const n of list) if (roomOf(n) === room) take(n, true);
            for (const n of room.wait.splice(0)) take(n, true);   // frames that came while it was read are newer than the list
        }
        render();
        if (!again) { S.listRetry = 2000; return; }
        S.listTimer = setTimeout(() => refresh(ws), S.listRetry * (0.75 + Math.random() / 2));
        S.listRetry = Math.min(S.listRetry * 2, 60000);
    }

    function connect() {
        if (S.ws || !S.rooms.size || !onDashboard()) return;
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
            if (!S.rooms.size || !onDashboard()) return;
            S.timer = setTimeout(connect, S.retry * (0.75 + Math.random() / 2));
            S.retry = Math.min(S.retry * 2, 60000);
        };
    }
    function stop() {
        clearTimeout(S.timer);
        clearTimeout(S.listTimer);
        clearInterval(S.shareTimer);
        S.shareTimer = null;
        clearTimeout(S.startTimer);
        S.feed = null;
        const ws = S.ws;
        S.ws = null;
        if (ws) try { ws.close(); } catch { /* closed */ }
    }

    async function start() {
        if (window.self !== window.top) return;   // a captured or embedded dashboard shows none
        clearTimeout(S.startTimer);   // this start asks again itself: a retry still waiting would only ask twice
        if (place() === 'studio' && S.ws) stop();   // the dashboard's socket: the studio's chat socket has the frames
        if (place() === 'dashboard' && S.feed) stop();
        const me = typeof currentUser !== 'undefined' && currentUser ? Number(currentUser.id) : 0;
        if (!me) return;
        if (S.user !== me) { forget(); S.user = me; }
        const gen = S.gen;
        render();
        if (S.unsure) {
            // Another tab changed the session: this page's person must still be who the session is, else nothing shows.
            let who = 0;
            try { const d = await api('/auth/me'); who = Number(((d && d.user) || d || {}).id) || 0; } catch (e) { again(e, gen); return; }
            if (S.gen !== gen || S.user !== me) return;
            if (who !== me) return;
            S.unsure = false;
        }
        let channels = [];
        try { channels = (await api('/chat/channels/moderation/mine')).channels || []; } catch (e) { again(e, gen); return; }
        if (S.gen !== gen || S.user !== me) return;   // another account, another session or switched off meanwhile: that has it
        S.startRetry = 2000;
        // The rooms this person owns or moderates. Chat names the switch only once it serves the notices; off (or unknown) asks nothing.
        const rooms = new Map();
        for (const c of channels) {
            const settings = (c && c.moderation_settings) || {};
            const owner = Number(c && c.user_id), ch = Number(c && c.id);
            if (!owner || !ch || rooms.has(owner) || !('help_notice_enabled' in settings) || !Number(settings.help_notice_enabled)) continue;
            rooms.set(owner, { ch, own: owner === me, ok: false, wait: [] });
        }
        if (!rooms.size) { forget(); return; }
        const key = keyOf(rooms);
        // keyOf(S.rooms): a room left on a 403 (leave()) is out of S.rooms but S.key still names it, so an answer that lists
        // it again (made a moderator again, or a 403 that has passed) builds the rooms again and reads it, not only a reload.
        if (S.key !== key || keyOf(S.rooms) !== key) {
            stop();
            S.rooms = rooms;
            S.key = key;
            for (const [id, n] of [...S.notices]) if (!roomOf(n)) S.notices.delete(id);
        }
        // The known local share state is also checked on both surfaces; a browser-only change may have no event.
        if (!S.shareTimer) S.shareTimer = setInterval(() => { if (!place()) stop(); else shareChanged(); }, 1000);
        if (place() !== 'studio') { connect(); return; }   // its open reads the lists
        S.feed = S.feed || {};
        refresh(S.feed);
    }

    /** A read start() needs failed (Chat or Live down, slow, a 5xx): not "no rooms", so it is asked again while the page
     *  shows the notices. The studio has nothing else that would ask (its chat socket stays up). A 4xx is an answer. */
    function again(err, gen) {
        const status = Number(err && err.status) || 0;
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) return;
        clearTimeout(S.startTimer);
        S.startTimer = setTimeout(() => { if (S.gen === gen && place()) start(); }, S.startRetry * (0.75 + Math.random() / 2));
        S.startRetry = Math.min(S.startRetry * 2, 60000);
    }

    document.addEventListener('ov:page', (e) => {
        const page = e.detail && e.detail.page;
        if (page === 'broadcast') start(); else if (page !== 'dashboard') stop();
    });
    // The studio's chat socket (chat.js): a help notice, and each (re)join, after which the list is read again.
    document.addEventListener('ov:chat-frame', (e) => {
        const m = e.detail;
        if (!m || place() !== 'studio') return;
        if (m.type === 'help_notice') { if (S.feed) take(m.notice); } else if (m.type === 'auth' && m.authenticated) start();
    });
    // A screen share is asked for (broadcast.js, call.js, before the browser's picker): the card goes before anything is
    // captured. Its answer hands over what was shared, which keeps the card out until each of its tracks ends.
    function shareChanged() {
        if (place() && S.rooms.size && sharing() !== S.shared) render();
    }
    document.addEventListener('ov:display-capture', (e) => {
        const d = e.detail || {};
        if (d.asking === true) S.asked.add(d.ask);
        else if (d.asking === false) S.asked.delete(d.ask);
        if (d.asking === false && d.stream) try {
            for (const t of d.stream.getVideoTracks()) if (t.readyState === 'live' && !S.shares.has(t)) {
                S.shares.add(t);
                t.addEventListener?.('ended', () => { S.shares.delete(t); shareChanged(); }, { once: true });
            }
        } catch { /* not a stream */ }
        shareChanged();
    });
    // The session changed in another tab (signed out, signed in as another person, a new token): this tab's socket and list
    // still speak for the old one, so they close and what shows goes. Shown again only once /auth/me says it is still them.
    window.addEventListener('storage', (e) => {
        if (e.key !== null && !SESSION_KEYS.has(e.key)) return;
        S.unsure = true;
        if (!S.user) return;
        forget();
        if (localStorage.getItem('token') && place()) start();
    });
    // Signed in, out or as another person in this tab: the old person's notices go, the new person's are read.
    window.addEventListener('openvibe-auth-changed', (e) => {
        const user = e && e.detail ? e.detail.user : null;
        const id = (user && Number(user.id)) || 0;
        if (!id) { if (S.user) { forget(); S.user = null; } return; }
        const was = S.user;
        if (was && was !== id) forget();
        if (place() && (was !== id || !source())) start();
    });
    window.dashHelpNoticesStart = start;
    if (place() === 'studio') start();   // loaded with the go-live page, after its ov:page
    /** The open notice of line `id` (?line=) or held line `id` (?pending=), for the Moderation tab's search. */
    window.dashHelpNoticeFor = (key, id) => [...S.notices.values()].find((n) => lineOf(n, key) === Number(id)) || null;
})();
