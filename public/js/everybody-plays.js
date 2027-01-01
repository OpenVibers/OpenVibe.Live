/* Everybody plays (server/polls/routes.js, LIVE_POLLS): one poll a stream, counted by OpenRestream from every chat and
   from the buttons here (anons too, once OpenRestream counts them: the poll says `anon_votes`). The channel page shows it
   under the player (#ch-poll); the studio's live controls get "Ask everybody" (a question, 2 to 5 answers, 1, 2 or 5
   minutes, and the OBS overlay's address with Copy) once the streamer switched it on for the slot.
   The script runs once a session (it is in both the channel and the broadcast features) while their fragments come and
   go on SPA navigation, so each part binds when its element appears, and again when a new one replaces it. */
(function () {
    function el(tag, props, ...kids) {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(props || {})) {
            if (k === 'text') n.textContent = v;
            else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
            else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
        }
        n.append(...kids.filter(Boolean));
        return n;
    }
    const votes = (n) => `${n} ${n === 1 ? 'vote' : 'votes'}`;
    const keyOf = (id) => `ov-poll-vote:${id}`;
    const mine = (id) => { try { return Number(sessionStorage.getItem(keyOf(id))) || 0; } catch { return 0; } };
    const typeHint = (p) => `On Twitch or Kick, type ${p.options.length === 2 ? '1 or 2' : `a number from 1 to ${p.options.length}`} in chat.`;
    function result(p) {
        if (!p.total) return 'No votes.';
        const top = Math.max(...p.options.map((o) => o.votes));
        const won = p.options.filter((o) => o.votes === top);
        return won.length > 1 ? `A tie: ${won.map((o) => o.label).join(' and ')}, ${votes(top)} each.` : `${won[0].label} wins with ${top} of ${votes(p.total)}.`;
    }
    const left = (p) => { const s = Math.max(0, Math.ceil((Date.parse(p.ends_at) - Date.now()) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} left`; };

    /** Draws poll p in box; vote(n) makes the answers buttons, or how says why there are none. A redraw of the same poll
     *  moves the bars only, so focus stays. */
    function draw(box, p, vote, how) {
        const open = p.state === 'open';
        const key = `${p.id}:${p.state}:${vote ? 1 : how ? 2 : 0}`;
        if (box.dataset.poll !== key) {
            box.dataset.poll = key;
            const qid = `${box.id}-q`;
            box.setAttribute('aria-labelledby', qid);
            box.replaceChildren(
                el('h3', { class: 'ov-poll-q', id: qid, text: p.question }),
                el('p', { class: 'ov-poll-how', text: open ? (vote ? `Choose one. ${typeHint(p)}` : `${how ? `${how} ` : ''}${typeHint(p)}`) : 'Result' }),
                el('ul', { class: 'ov-poll-opts', role: 'list' }, ...p.options.map((o) => el('li', {},
                    el(open && vote ? 'button' : 'div', { class: 'ov-poll-opt', 'data-n': o.n, ...(open && vote ? { type: 'button', 'aria-pressed': 'false', onclick: () => vote(o.n) } : {}) },
                        el('span', { class: 'ov-poll-bar', 'aria-hidden': 'true' }),
                        el('span', { class: 'ov-poll-label', text: `${o.n}. ${o.label}` }),
                        el('span', { class: 'ov-poll-count' }))))),
                el('p', { class: 'ov-poll-meta' }),
                el('p', { class: 'ov-poll-say', role: 'status' }));
            if (!open) box.querySelector('.ov-poll-say').textContent = result(p);
        }
        const picked = mine(p.id);
        for (const o of p.options) {
            const row = box.querySelector(`.ov-poll-opt[data-n="${o.n}"]`);
            const share = p.total ? Math.round((o.votes / p.total) * 100) : 0;
            row.querySelector('.ov-poll-bar').style.width = `${share}%`;
            row.querySelector('.ov-poll-count').textContent = `${votes(o.votes)}, ${share}%`;
            row.classList.toggle('is-mine', picked === o.n);
            if (row.tagName === 'BUTTON') row.setAttribute('aria-pressed', String(picked === o.n));
        }
        box.querySelector('.ov-poll-meta').textContent = open ? `${votes(p.total)} · ${left(p)}` : votes(p.total);
    }

    // ── The channel page: under the player ─────────────────────────────────────────────────────────────
    /** Binds the card under the player; tick() is its second. */
    function channelCard(card) {
        let nextAt = 0, askedFor = '', asking = false, off = false, poll = null;
        const slotAsk = () => { const m = /^\/@[^/]+\/([^/?#]+)/.exec(location.pathname); return m ? `?slot=${m[1]}` : ''; };
        const hide = () => { card.hidden = true; card.dataset.poll = ''; poll = null; };
        const signedIn = () => typeof currentUser !== 'undefined' && !!currentUser;
        // Signed in, or an anon once OpenRestream counts anons (each by this connection, server/polls/routes.js): the
        // buttons. An anon before that reads how to vote instead, never a button that cannot count.
        const canVote = (p) => signedIn() || p.anon_votes === true;
        const paint = () => draw(card, poll, canVote(poll) ? vote : null, canVote(poll) ? '' : 'Sign in to vote here.');
        async function vote(n) {
            const say = card.querySelector('.ov-poll-say');
            const id = poll.id;
            try {
                const r = await api(`/polls/${id}/votes${slotAsk()}`, { method: 'POST', body: { choice: n, stream: Number(currentStreamId) } });
                try { sessionStorage.setItem(keyOf(id), String(n)); } catch { /* private mode: the mark is not kept */ }
                if (!poll || poll.id !== id) return;   // another stream or poll meanwhile
                if (r.poll && r.poll.id === id) { poll = r.poll; paint(); }
                say.textContent = `You voted for ${n}. You can change it until the end.`;
            } catch (err) { say.textContent = (err && err.message) || 'Your vote was not counted. Try again.'; }
        }
        async function refresh() {
            const sid = Number(typeof currentStreamId !== 'undefined' ? currentStreamId : 0);
            if (!sid || !location.pathname.startsWith('/@')) { hide(); return; }
            asking = true;
            let wait = 20000;
            try {
                const r = await api(`/polls/stream/${sid}${slotAsk()}`);
                if (sid !== Number(currentStreamId)) return;
                if (!r.poll) { hide(); wait = r.on ? 10000 : 30000; return; }
                poll = r.poll;
                wait = poll.state === 'open' ? 2000 : 10000;
                paint();
                card.hidden = false;
            } catch (err) {
                // Off here: stop asking. Not found: nothing to show. Away: keep what is drawn and ask again soon.
                if (err && err.status === 404) { if (/not on/.test(err.message || '')) off = true; hide(); } else wait = 5000;
            } finally { asking = false; nextAt = Date.now() + wait; }
        }
        const here = () => `${typeof currentStreamId !== 'undefined' ? currentStreamId : ''}|${location.pathname}`;
        return { el: card, tick() {
            if (off || document.hidden || asking) return;
            if (poll && poll.state === 'open') card.querySelector('.ov-poll-meta').textContent = `${votes(poll.total)} · ${left(poll)}`;
            const now = here();
            if (now !== askedFor || Date.now() >= nextAt) { askedFor = now; refresh(); }
        } };
    }

    // ── The studio's live controls: "Ask everybody" ────────────────────────────────────────────────────
    /** Adds Ask everybody and its panel to the live controls' buttons; tick() is its second. */
    function studioControls(buttons) {
        const ask = el('button', { type: 'button', class: 'bc-ctrl-btn', id: 'bc-btn-poll', 'aria-expanded': 'false', 'aria-controls': 'bc-poll-panel', hidden: true },
            el('i', { class: 'fa-solid fa-square-poll-horizontal', 'aria-hidden': 'true' }), ' Ask everybody');
        const panel = el('section', { class: 'vod-clip-panel ov-poll-studio', id: 'bc-poll-panel', 'aria-label': 'Ask everybody', hidden: true });
        buttons.append(ask);
        buttons.after(panel);
        let streamId = 0, running = null, nextAt = 0, asking = false, formOpen = false, overlay = '';
        // The OBS overlay's address (public/obs/poll.html), with Copy: a browser source, 1920 x 1080.
        function obsRow() {
            if (!overlay) return null;
            const url = `${location.origin}${overlay}`;
            const say = el('span', { class: 'ov-poll-copied', role: 'status' });
            const field = el('input', { type: 'text', class: 'form-input', readonly: true, value: url, 'aria-label': 'Overlay link for OBS', onfocus: (e) => e.target.select() });
            return el('div', { class: 'ov-poll-obs' }, el('span', { class: 'ov-poll-field', text: 'On your stream: add this link in OBS as a browser source, 1920 × 1080.' }),
                el('div', { class: 'ov-poll-obs-row' }, field, el('button', { type: 'button', class: 'btn btn-outline', text: 'Copy', onclick: async () => {
                    try { await navigator.clipboard.writeText(url); } catch { field.select(); document.execCommand('copy'); }
                    say.textContent = 'Copied';
                } })), say);
        }
        const sid = () => Number((typeof getActiveStreamState === 'function' && getActiveStreamState()?.streamData?.id) || 0);
        const slot = () => Number((typeof getActiveStreamState === 'function' && getActiveStreamState()?.streamData?.managed_stream_id) || 0);
        function form() {
            const answers = el('div', { class: 'ov-poll-answers' });
            const addAnswer = () => {
                const n = answers.children.length + 1;
                answers.append(el('label', { class: 'ov-poll-field' }, `Answer ${n}`, el('input', { type: 'text', class: 'form-input', name: 'answer', maxlength: '40', required: n <= 2 })));
                more.hidden = answers.children.length >= 5;
            };
            const more = el('button', { type: 'button', class: 'btn btn-small btn-outline', text: 'Add an answer', onclick: () => { addAnswer(); answers.lastChild.querySelector('input').focus(); } });
            const say = el('p', { class: 'ov-poll-say', role: 'status' });
            const f = el('form', { class: 'ov-poll-form' },
                el('label', { class: 'ov-poll-field' }, 'Question', el('input', { type: 'text', class: 'form-input', name: 'question', maxlength: '200', required: true })),
                answers, more,
                el('fieldset', { class: 'ov-poll-time' }, el('legend', { text: 'How long' }),
                    ...[[60, '1 minute'], [120, '2 minutes'], [300, '5 minutes']].map(([s, words], i) =>
                        el('label', {}, el('input', { type: 'radio', name: 'seconds', value: String(s), checked: i === 0 }), ` ${words}`))),
                el('div', { class: 'ov-poll-actions' },
                    el('button', { type: 'submit', class: 'btn btn-primary', text: 'Ask' }),
                    el('button', { type: 'button', class: 'btn btn-outline', text: 'Cancel', onclick: () => toggle(false) })),
                say, obsRow());
            addAnswer(); addAnswer();
            f.addEventListener('submit', async (e) => {
                e.preventDefault();
                const body = { question: f.question.value, options: [...f.querySelectorAll('[name=answer]')].map((i) => i.value).filter((v) => v.trim()),
                    seconds: Number(f.querySelector('[name=seconds]:checked').value) };
                try {
                    const r = await api(`/polls/slot/${slot()}`, { method: 'POST', body });
                    formOpen = false; show(r.poll);
                } catch (err) { say.textContent = (err && err.message) || 'The poll did not start. Try again.'; }
            });
            return f;
        }
        function show(p) {
            running = p;
            if (formOpen) return;
            if (!p) { panel.hidden = true; panel.dataset.poll = ''; ask.setAttribute('aria-expanded', 'false'); return; }
            draw(panel, p, null);
            if (p.state === 'open' && !panel.querySelector('.ov-poll-end')) {
                panel.append(el('button', { type: 'button', class: 'btn btn-outline ov-poll-end', text: 'End now', onclick: async () => {
                    try { show((await api(`/polls/slot/${slot()}/end`, { method: 'POST' })).poll); } catch (err) { panel.querySelector('.ov-poll-say').textContent = (err && err.message) || 'Try again.'; }
                } }));
            }
            if (!panel.querySelector('.ov-poll-obs')) { const row = obsRow(); if (row) panel.append(row); }
            panel.hidden = false;
        }
        function toggle(open) {
            formOpen = open;
            ask.setAttribute('aria-expanded', String(open));
            if (open) { panel.dataset.poll = ''; panel.removeAttribute('aria-labelledby'); panel.replaceChildren(form()); panel.hidden = false; panel.querySelector('input').focus(); } else { show(running); if (!running) ask.focus(); }
        }
        ask.addEventListener('click', () => (running && running.state === 'open' ? show(running) : toggle(!formOpen)));
        async function refresh() {
            asking = true;
            let wait = 30000;
            const asked = streamId;
            try {
                const r = await api(`/polls/stream/${asked}`);
                if (asked !== streamId) return;
                ask.hidden = !r.on;
                overlay = typeof r.overlay === 'string' && r.overlay.startsWith('/obs/poll/') ? r.overlay : '';
                wait = r.poll && r.poll.state === 'open' ? 2000 : 15000;
                show(r.poll);
            } catch (err) { if (err && err.status === 404) ask.hidden = true; else wait = 5000; } finally { asking = false; nextAt = Date.now() + wait; }
        }
        return { el: buttons, ask, panel, tick() {
            const now = sid();
            if (now !== streamId) { streamId = now; nextAt = 0; running = null; formOpen = false; ask.hidden = true; show(null); }
            if (!streamId || document.hidden || asking || Date.now() < nextAt) return;
            refresh();
        } };
    }

    // ── Each part binds when its element is in the page (SPA navigation inserts the fragments), once each element ──
    let channel = null, studio = null;
    function each() {
        const card = document.getElementById('ch-poll');
        if (card !== (channel && channel.el)) channel = card ? channelCard(card) : null;
        const buttons = document.querySelector('#bc-live-section .bc-ctrl-buttons');
        if (buttons !== (studio && studio.el) || (studio && !studio.ask.isConnected)) {
            if (studio) { studio.ask.remove(); studio.panel.remove(); }
            studio = buttons ? studioControls(buttons) : null;
        }
        if (channel) channel.tick();
        if (studio) studio.tick();
    }
    each();
    setInterval(each, 1000);
})();
