/*
   OpenVibe.Live — the stream beside the popout chat when the window has room for it (12-27, the owner, with a popout
   filling a whole screen: "improve styling on full width and make it more rich embedded and responsive sizing and good
   usage of space and better layouts for all").

   One panel, #pc-stage, in the chat's own column (.pc-chat-col), so the list of people still docks on any side of both:

     picture   the stream's newest still, taken again with every live check (20 s). A press plays the stream there
               (/@name/popout, the picture-only player). Nothing plays by itself: a popout is often open beside the
               channel page, where the same stream already plays.
     words     the title, the streamer, how long it has been on and how many watch
     clips     the channel's newest clips, or its last ones when nobody is live

   It shows from 1,000 px of room; the header's button puts it away, and this browser remembers that. A narrower window
   is the chat alone, as before. Everything is built from DOM nodes: titles are other people's text.
*/
(function () {
    'use strict';
    const KEY = 'openvibe_popout_stage';
    const ROOM = 1000;
    const CLIPS = 4;
    const col = document.querySelector('.pc-chat-col');
    const button = document.getElementById('pc-btn-stage');
    if (!col || !button) return;

    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    };
    const icon = (name) => { const i = el('i', `fa-solid ${name}`); i.setAttribute('aria-hidden', 'true'); return i; };

    let wanted = true;
    try { wanted = localStorage.getItem(KEY) !== 'off'; } catch { /* a private window */ }

    // ── The panel ───────────────────────────────────────────────────────────
    const stage = el('aside', 'ps');
    stage.id = 'pc-stage';
    stage.setAttribute('aria-label', 'The stream');
    const screen = el('div', 'ps-screen');
    const still = el('img', 'ps-still');
    still.alt = '';
    still.decoding = 'async';
    still.onerror = () => { still.hidden = true; };
    still.onload = () => { still.hidden = false; };
    still.hidden = true;
    const play = el('button', 'ps-play');
    play.type = 'button';
    play.append(icon('fa-play'), el('span', '', 'Watch here'));
    // An 18+ still is blurred until this browser confirmed (style.css), as on the cards. Only the still: the button over it
    // and the player, which asks for itself, stay clear.
    const media = el('div', 'ps-media');
    media.setAttribute('data-ov-labels-media', '');
    media.append(still);
    screen.append(media, play);
    const title = el('h2', 'ps-title');
    const facts = el('p', 'ps-facts');
    const open = el('a', 'ps-open');
    open.target = '_blank';
    open.rel = 'noopener';
    open.append(icon('fa-up-right-from-square'), el('span', '', 'Open the channel'));
    const words = el('div', 'ps-words');
    words.append(title, facts, open);
    const more = el('section', 'ps-more');
    const moreHead = el('h3', '', 'Clips');
    const clips = el('div', 'ps-clips');
    more.append(moreHead, clips);
    more.hidden = true;
    stage.append(screen, words, more);
    stage.hidden = true;
    col.append(stage);
    button.setAttribute('aria-controls', 'pc-stage');

    // ── What it shows ───────────────────────────────────────────────────────
    let now = { mode: 'global', name: null, slot: null, stream: null };
    let playing = null;          // the stream whose player is in the panel
    let clipsOf = null;          // the channel whose clips were asked for
    let clipsAsk = 0;            // which asking: an answer that comes after a newer one was asked for changes nothing
    let clock = 0;

    const channelPath = () => `/@${encodeURIComponent(now.name)}${now.slot ? `/${encodeURIComponent(now.slot)}` : ''}`;
    const started = (s) => {
        const raw = String((s && s.started_at) || '');
        const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`);
        return Number.isFinite(t) ? t : 0;
    };
    const long = (ms) => {
        const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
        const two = (n) => String(n).padStart(2, '0');
        return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
    };
    function words1s() {
        const s = now.stream;
        if (!s) { facts.textContent = now.name ? 'Not live right now' : ''; return; }
        const since = started(s);
        const n = Number(s.total_viewer_count != null ? s.total_viewer_count : s.viewer_count) || 0;
        facts.textContent = [now.name && `@${now.name}`, since && `live for ${long(Date.now() - since)}`, `${n} watching`].filter(Boolean).join(' · ');
    }
    function stopPlayer() {
        const frame = screen.querySelector('iframe');
        if (frame) frame.remove();
        screen.classList.remove('is-playing');
        playing = null;
    }
    play.addEventListener('click', () => {
        if (!now.stream || !now.name) return;
        stopPlayer();
        const frame = el('iframe', 'ps-frame');
        frame.title = `${now.name}'s stream`;
        frame.allow = 'autoplay; fullscreen; picture-in-picture';
        frame.src = `${channelPath()}/popout`;
        screen.append(frame);
        screen.classList.add('is-playing');
        playing = now.stream.id;
    });

    async function loadClips() {
        const name = now.name;
        if (!name || clipsOf === name) return;
        clipsOf = name;
        const ask = ++clipsAsk;
        try {
            const r = await fetch(`/api/streams/channel/${encodeURIComponent(name)}?clipsOfLimit=${CLIPS}&clipsOfOffset=0`);
            if (!r.ok) throw new Error(`clips: ${r.status}`);   // asked again with the next live check, like a lost connection
            const data = await r.json();
            if (ask !== clipsAsk || name !== now.name) return;
            if (data && data.clipsOfFailed) throw new Error('clips: the recordings service did not answer');
            const rows = data && Array.isArray(data.clipsOfStreams) ? data.clipsOfStreams.slice(0, CLIPS) : [];
            clips.replaceChildren(...rows.map((c) => {
                const a = el('a', 'ps-clip');
                a.href = videoHref('clip', c.id);
                a.target = '_blank';
                a.rel = 'noopener';
                const pic = el('span', 'ps-clip-pic');
                pic.setAttribute('data-ov-labels-media', '');   // an 18+ clip's picture is covered like everywhere else
                if (/^https:\/\//.test(String(c.thumbnail_url || ''))) {
                    const img = el('img');
                    img.alt = '';
                    img.loading = 'lazy';
                    img.decoding = 'async';
                    img.src = c.thumbnail_url;
                    img.onerror = () => img.remove();
                    pic.append(img);
                }
                const secs = Number(c.duration_seconds || c.duration) || 0;
                if (secs) pic.append(el('span', 'ps-clip-len', long(secs * 1000)));
                a.append(pic, el('span', 'ps-clip-title', c.title || 'Clip'));
                a.psClip = c;
                labelClip(a);
                return a;
            }));
            more.hidden = !rows.length;
        } catch { if (ask === clipsAsk) clipsOf = null; /* asked again with the next live check */ }
    }

    // ── Room for it ─────────────────────────────────────────────────────────
    function lay() {
        const possible = now.mode === 'channel' && !!now.name && col.clientWidth >= ROOM;
        const show = possible && wanted;
        button.hidden = !possible;
        button.classList.toggle('active', show);
        button.setAttribute('aria-pressed', String(show));
        stage.hidden = !show;
        col.classList.toggle('has-stage', show);
        if (!show) { stopPlayer(); clearInterval(clock); clock = 0; return; }
        if (!clock) clock = setInterval(words1s, 1000);
        words1s();
        loadClips();
    }
    button.addEventListener('click', () => {
        wanted = stage.hidden;
        try { localStorage.setItem(KEY, wanted ? 'on' : 'off'); } catch { /* */ }
        lay();
    });
    // Somebody else at this browser: what the clips list held for the person before (their own private ones) goes at once, an
    // answer still on its way is dropped, and the list is asked for as the one who is here now.
    // Signed in or out in this window, or in another one of this browser (app.js _signalLiveSessionChange and its token).
    // After the other window's change this page's own currentUser may be out of date: nothing here counts as the viewer's own until the
    // server has said it is still the same person (another tab renewing the sign-in sends the same signal).
    let unsure = false, whoAsk = 0;
    async function whoIsHere() {
        const ask = ++whoAsk; let me = null;
        try { const r = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' }); if (r.ok) me = (await r.json()).user; } catch { /* not known: covered */ }
        const mine = typeof currentUser !== 'undefined' && currentUser;
        if (ask === whoAsk && me && mine && String(me.id) === String(mine.id)) { unsure = false; label(); }
    }
    const otherPerson = () => { clipsAsk += 1; clipsOf = null; clips.replaceChildren(); more.hidden = true; label(); lay(); };
    // Marked by the page's own rule (app.js), so a sign-in, a sign-out or another person here decides again whose it is. The stream's
    // labels are its screen's alone: each clip below has its own.
    function labelClip(a) {
        const c = a.psClip;
        if (typeof ovMarkLabels === 'function') ovMarkLabels(a, { ...c, username: unsure ? '' : c.clip_creator_username || c.username });
    }
    function label() {
        const s = now.stream;
        for (const a of clips.children) labelClip(a);
        if (typeof ovMarkLabels === 'function') ovMarkLabels(screen, s ? { ...s, username: unsure ? '' : s.username || now.name, is_nsfw: Number(s.is_nsfw) || now.mature ? 1 : 0 } : {});
    }
    window.addEventListener('openvibe-auth-changed', () => { whoAsk += 1; unsure = false; otherPerson(); });
    window.addEventListener('storage', (e) => { if (e.key === null || /^(ov_live_session_epoch|token|ov_token|ov_sso_hint)$/.test(e.key)) { unsure = true; otherPerson(); whoIsHere(); } });
    if (typeof ResizeObserver === 'function') new ResizeObserver(lay).observe(col);
    else window.addEventListener('resize', lay);

    /** The popout says where it is after every live check: { mode, name, slot, stream } (stream null = nobody is live). */
    window.OvPopoutStage = {
        update(next) {
            now = { ...now, ...next };
            if (playing != null && (!now.stream || now.stream.id !== playing)) stopPlayer();
            stage.classList.toggle('is-live', !!now.stream);
            label();
            play.hidden = !now.stream;
            title.textContent = now.stream ? (now.stream.title || 'Live') : `${now.name || ''}`;
            if (now.name) open.href = channelPath();
            const pic = String((now.stream && now.stream.thumbnail_url) || '');
            if (/^\/api\/thumbnails\/[A-Za-z0-9._-]+$/.test(pic) || /^https:\/\//.test(pic)) { if (still.getAttribute('src') !== pic) still.src = pic; } else still.hidden = true;
            lay();
        },
    };
})();
