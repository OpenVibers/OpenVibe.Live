/* Raid (server/raid/routes.js, LIVE_RAID): the streamer's sheet (openRaidSheet, from Go live beside End stream) and
   the viewers' bar on the channel page (raidWatch, from the channel's poll when a raid counts there). A viewer moves
   only for a raid whose countdown this page showed, never after "Stay here", and never twice in a minute. The target's
   notice (raidIncoming) says in their Go live panel who is coming to them. */
(function () {
    'use strict';
    const MOVED_KEY = 'ov-raid-moved-at';
    function el(tag, attrs, ...kids) {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v == null || v === false) continue;
            if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v;
            else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v === true ? '' : v);
        }
        for (const kid of kids) if (kid != null && kid !== false) n.append(kid);
        return n;
    }
    const name = (p) => (p && (p.display_name || p.username)) || '';
    const secs = (ms) => Math.max(0, Math.ceil(ms / 1000));
    // app.js's globals are lexical (let), not on window.
    const here = () => (typeof currentChannelUsername === 'undefined' ? null : currentChannelUsername);
    function liveFor(at) {
        const t = Date.parse(String(at || '').includes('T') ? at : `${String(at).replace(' ', 'T')}Z`);
        const m = Math.max(1, Math.round((Date.now() - t) / 60000));
        return Number.isNaN(t) ? '' : (m < 60 ? `live ${m} min` : `live ${Math.floor(m / 60)} h ${m % 60} min`);
    }

    /* ── The streamer's sheet ── */
    let sheet = null;
    function closeRaidSheet() { if (sheet) { clearInterval(sheet.timer); sheet.wrap.remove(); if (sheet.back && sheet.back.focus) sheet.back.focus(); sheet = null; } }
    async function openRaidSheet(streamId) {
        closeRaidSheet();
        const id = Number(streamId || (typeof broadcastState !== 'undefined' && broadcastState.activeStreamId)) || 0;
        const list = el('ul', { class: 'raid-list', 'aria-label': 'Live now' });
        const say = el('p', { class: 'raid-say', role: 'status', 'aria-live': 'polite' });
        const search = el('input', { type: 'search', class: 'raid-search', placeholder: 'Search who is live', 'aria-label': 'Search who is live', oninput: () => draw() });
        const go = el('button', { type: 'button', class: 'raid-go', disabled: true, onclick: () => start() }, 'Take everybody there');
        const stop = el('button', { type: 'button', class: 'raid-stop', hidden: true, onclick: () => halt() }, 'Stop');
        const box = el('div', { class: 'raid-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'raid-t' },
            el('div', { class: 'raid-head' }, el('h3', { id: 'raid-t', text: 'Raid: take everybody to the next stream' }),
                el('button', { type: 'button', class: 'raid-x', 'aria-label': 'Close', onclick: closeRaidSheet }, '×')),
            el('p', { class: 'raid-note', text: 'Everybody watching you on OpenVibe comes along. Viewers on Twitch, Kick and YouTube stay there for now.' }),
            search, list, say, el('div', { class: 'raid-acts' }, stop, go));
        const wrap = el('div', { class: 'raid-wrap', onclick: (e) => { if (e.target === wrap) closeRaidSheet(); }, onkeydown: (e) => { if (e.key === 'Escape') closeRaidSheet(); } }, box);
        sheet = { wrap, live: [], pick: null, timer: 0, back: document.activeElement };
        const mine = sheet;
        document.body.append(wrap);
        search.focus();
        function draw() {
            const q = search.value.trim().toLowerCase();
            const shownList = mine.live.filter((p) => !q || `${p.username} ${p.display_name} ${p.title}`.toLowerCase().includes(q));
            list.replaceChildren(...shownList.map((p) => el('li', null, el('button', { type: 'button', class: 'raid-pick', 'aria-pressed': String(mine.pick === p.username),
                onclick: () => { mine.pick = p.username; go.disabled = false; draw(); } },
            p.avatar_url ? el('img', { src: p.avatar_url, alt: '', width: 40, height: 40 }) : el('span', { class: 'raid-pic', 'aria-hidden': 'true', text: name(p).charAt(0).toUpperCase() }),
            el('span', { class: 'raid-who' }, el('b', { text: name(p) }), el('span', { text: p.title })),
            el('span', { class: 'raid-meta', text: `${p.followed ? 'You follow · ' : ''}${p.viewers} watching · ${liveFor(p.started_at)}` })))));
            if (!shownList.length) list.append(el('li', { class: 'raid-none', text: mine.live.length ? 'Nobody live by that name.' : 'Nobody else is live on OpenVibe now.' }));
        }
        function counting(raid) {
            const end = Date.now() + raid.left_ms;
            go.hidden = true; stop.hidden = false; search.disabled = true; list.hidden = true;
            const tick = () => {
                const left = end - Date.now();
                say.textContent = left > 0 ? `Going to ${name(raid.to)} in ${secs(left)} s. Your viewers see the countdown.` : `Everybody is on the way to ${name(raid.to)}.`;
                if (left <= 0) { clearInterval(mine.timer); stop.hidden = true; }
            };
            tick(); mine.timer = setInterval(tick, 1000);
        }
        async function start() {
            go.disabled = true; say.textContent = '';
            try { const r = await api(`/raid/stream/${id}`, { method: 'POST', body: { to: mine.pick } }); if (sheet === mine) counting(r.raid); } catch (e) { say.textContent = e.message || 'The raid could not start.'; go.disabled = false; }
        }
        async function halt() {
            try {
                const r = (await api(`/raid/stream/${id}`, { method: 'DELETE' })).raid;
                if (sheet !== mine) return;
                clearInterval(mine.timer); stop.hidden = true;
                say.textContent = r && r.state === 'go' ? `Too late: everybody is on the way to ${name(r.to)}.` : 'Raid stopped. Nobody moves.';
            } catch (e) { say.textContent = e.message || 'Could not stop it. Try again.'; }
        }
        try {
            const [t, now] = await Promise.all([api('/raid/targets'), api(`/raid/stream/${id}`).catch(() => ({}))]);
            if (sheet !== mine) return;
            mine.live = t.live || [];
            draw();
            if (now.raid && now.raid.state === 'counting') counting(now.raid);
        } catch (e) { say.textContent = e.message || 'Who is live could not load.'; }
    }

    /* ── The viewers' bar ── */
    const seen = new Set(), stayed = new Set();
    let watch = null;
    function endBar(text, ms) {
        if (!watch) return;
        const w = watch; watch = null;
        clearInterval(w.timer); clearInterval(w.poll);
        w.text.textContent = text; w.stay.remove();
        setTimeout(() => w.bar.remove(), ms);
    }
    async function raidWatch(streamId) {
        const id = Number(streamId) || 0;
        if (!id || (watch && watch.id === id)) return;
        const channel = here();
        let raid;
        try { raid = (await api(`/raid/stream/${id}`)).raid; } catch { return; }
        if (!raid || raid.state !== 'counting' || stayed.has(raid.id) || (watch && watch.id === id)) return;
        if (watch) endBar('', 0);
        document.querySelectorAll('.raid-bar').forEach((n) => n.remove());   // the last raid's words, still fading
        seen.add(raid.id);
        const text = el('span', { class: 'raid-bar-t' });
        const stay = el('button', { type: 'button', class: 'raid-stay', onclick: () => { stayed.add(raid.id); endBar('You stay here.', 3000); } }, 'Stay here');
        const line = el('i');
        const bar = el('div', { class: 'raid-bar', role: 'status', 'aria-live': 'polite' }, el('div', { class: 'raid-bar-row' }, text, stay), el('div', { class: 'raid-bar-line', 'aria-hidden': 'true' }, line));
        document.body.append(bar);
        const w = watch = { id, bar, text, stay, end: Date.now() + raid.left_ms, total: raid.left_ms || 1 };
        const tick = () => {
            if (watch !== w) return;
            if (here() !== channel) return endBar('', 0);
            const left = w.end - Date.now();
            text.replaceChildren('Raid: everybody goes to ', el('b', { text: name(raid.to) }), ` in ${secs(left)} s`);
            line.style.transform = `scaleX(${Math.max(0, left) / w.total})`;
            if (left <= 0) { clearInterval(w.timer); check(); }
        };
        const check = async () => {
            let now;
            try { now = (await api(`/raid/stream/${id}`)).raid; } catch {
                if (watch !== w) return;
                if (!w.retried) { w.retried = true; setTimeout(check, 1000); return; }
                return endBar('The raid could not be checked. You stay here.', 5000);
            }
            if (watch !== w) return;
            if (!now || now.id !== raid.id || now.state === 'stopped') return endBar('The raid was stopped. You stay here.', 5000);
            if (now.state === 'gone') return endBar(`${name(now.to)} has ended. Nobody moves.`, 8000);
            if (now.state === 'counting') { w.end = Date.now() + now.left_ms; if (now.left_ms <= 0) setTimeout(check, 500); else w.timer = setInterval(tick, 1000); return; }
            let last = 0;
            try { last = Number(localStorage.getItem(MOVED_KEY)) || 0; } catch { /* a private window moves every time */ }
            if (!seen.has(now.id) || stayed.has(now.id) || Date.now() - last < 60000) return endBar(`The raid went to ${name(now.to)}.`, 5000);
            try { localStorage.setItem(MOVED_KEY, String(Date.now())); } catch { /* */ }
            endBar(`Going to ${name(now.to)}…`, 1500);
            navigate(`/@${encodeURIComponent(now.to.username)}`);
        };
        w.poll = setInterval(async () => {
            if (watch !== w || w.end - Date.now() < 1500) return;
            try { const now = (await api(`/raid/stream/${id}`)).raid; if (watch === w && (!now || now.state !== 'counting')) check(); } catch { /* next time */ }
        }, 5000);
        tick(); w.timer = setInterval(tick, 1000);
    }

    /* ── The target's notice in Go live (#gl-raid-in, asked every 10 s while live): who comes, with how many ── */
    let asked = 0;
    async function raidIncoming() {
        const mine = ++asked;
        let list;
        try { list = (await api('/raid/incoming')).incoming || []; } catch { return; }
        const box = document.getElementById('gl-raid-in');
        if (!box || mine !== asked) return;   // a later answer is on its way, or drawn already
        const many = (n) => (n > 0 ? ` with ${n} ${n === 1 ? 'person' : 'people'}` : '');
        box.replaceChildren(...list.map((r) => el('p', { class: 'raid-in-row' }, el('i', { class: 'fa-solid fa-people-arrows', 'aria-hidden': 'true' }), el('b', { text: name(r.from) }),
            r.state === 'go' ? ` came${many(r.viewers)}. Say hello!` : ` is coming${many(r.viewers)}.`)));
        box.hidden = !list.length;
    }

    window.openRaidSheet = openRaidSheet;
    window.raidIncoming = raidIncoming;
    window.closeRaidSheet = closeRaidSheet;
    window.raidWatch = raidWatch;
})();
