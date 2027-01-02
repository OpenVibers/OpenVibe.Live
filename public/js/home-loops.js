/* OpenVibe.Live — the home's "On a loop" row (home-loops.js, the "homeLoops" feature in public/features.json). Always on
 * (LIVE_RERUNS): channels playing their recordings again while nobody is live, from the stream list's `on_a_loop`. The row
 * stands below real streams and the Agents row, and its cards never say LIVE: each says "Rerun", the day it was
 * recorded and the rerun's own viewers. app-home.js loads this file only when the list has a channel. */
(function () {
    'use strict';

    function recorded(at) {
        const d = at ? new Date(at) : null;
        return d && !Number.isNaN(d.getTime()) ? `Recorded ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}` : '';
    }

    function section() {
        let el = document.getElementById('home-loops');
        if (el) return el;
        const after = document.getElementById('home-agents');
        if (!after || !after.parentNode) return null;
        el = document.createElement('div');
        el.id = 'home-loops';
        el.className = 'home-agents home-loops';
        el.setAttribute('role', 'region');
        el.setAttribute('aria-label', 'Channels on a loop');
        el.hidden = true;
        const head = document.createElement('div');
        head.className = 'section-header';
        const h = document.createElement('h2');
        const icon = document.createElement('i');
        icon.setAttribute('data-ov-icon', 'history');
        icon.setAttribute('aria-hidden', 'true');
        const kicker = document.createElement('small');
        kicker.className = 'section-kicker';
        kicker.textContent = 'recordings played again, not live';
        h.append(icon, ' On a loop', kicker);
        head.append(h);
        const grid = document.createElement('div');
        grid.className = 'agent-cards';
        grid.id = 'home-loops-grid';
        el.append(head, grid);
        after.parentNode.insertBefore(el, after.nextSibling);
        return el;
    }

    function card(c) {
        const a = document.createElement('a');
        a.className = 'agent-card home-loop-card';
        a.href = `/@${encodeURIComponent(c.username)}`;
        const media = document.createElement('div');
        media.className = 'agent-card-media';
        const pic = c.thumbnail_url || c.avatar_url;
        if (pic) {
            const img = document.createElement('img');
            img.src = pic; img.alt = ''; img.loading = 'lazy';
            if (!c.thumbnail_url) img.className = 'home-loop-face';
            media.append(img);
        }
        const chip = document.createElement('span');
        chip.className = 'agent-label home-loop-chip';
        chip.textContent = 'Rerun';
        media.append(chip);
        const body = document.createElement('div');
        body.className = 'agent-card-body';
        const title = document.createElement('h3');
        title.className = 'agent-card-title';
        title.textContent = c.display_name || c.username;
        const meta = document.createElement('p');
        meta.className = 'agent-card-meta';
        const n = Number(c.viewers) || 0;
        meta.textContent = [recorded(c.recorded_at), n ? `${n} watching` : '', c.title || ''].filter(Boolean).join(' · ');
        body.append(title, meta);
        a.append(media, body);
        return a;
    }

    /** Draw the row from the stream list's `on_a_loop`; an empty or missing list hides it. */
    window.homeLoops = function homeLoops(list) {
        const rows = Array.isArray(list) ? list.filter((c) => c && c.rerun === true && c.username) : [];
        const el = rows.length ? section() : document.getElementById('home-loops');
        if (!el) return;
        const grid = el.querySelector('#home-loops-grid');
        grid.replaceChildren(...rows.slice(0, 12).map(card));
        el.hidden = !rows.length;
    };
})();
