/* Who came from where, after a stream: the recap card (GET /api/analytics/audience-recap, server/openre/audience-recap.js,
   LIVE_AUDIENCE_RECAP). Each place that was on, from the one that brought the most: a bar for its viewers on average, its
   numbers in plain words, and by its name what it did not give; a resumed broadcast added up over its parts. The last
   30 days are in the Where from tab itself (public/js/audience-days.js): nobody is sent to openre.stream. Shown on
   Go live's end screen (#bc-stream-audience) and the dashboard's Where from tab (#dash-wf-recap); with
   nothing to show (off, no card, one place) the box stays hidden. DOM nodes only, no innerHTML. */
'use strict';

(function () {
    const h = (tag, cls, ...kids) => {
        const el = document.createElement(tag);
        if (cls) el.className = cls;
        for (const kid of kids) if (kid != null && kid !== '') el.append(kid);
        return el;
    };
    const MISSING = { viewers: 'viewer numbers', chat: 'chat numbers' };

    function missingLine(p) {
        if (!p.missing || !p.missing.length) return null;
        const what = p.missing.map((m) => MISSING[m] || m).join(' or ');
        return h('span', 'ar-missing', `${p.name} gave no ${what}.`);
    }

    function render(el, recap) {
        if (!el) return false;
        el.replaceChildren();
        if (!recap || !Array.isArray(recap.places) || recap.places.length < 2) { el.hidden = true; return false; }
        const title = h('h3', 'ar-title', 'Who came from where');
        title.id = `${el.id || 'ar'}-h`;
        const sub = [recap.title ? `“${recap.title}”` : 'Your last stream', recap.parts > 1 ? `${recap.parts} parts added up` : ''].filter(Boolean).join(' · ');
        const head = h('div', 'ar-head', h('span', 'ar-dot'), title, h('span', 'ar-sub', sub));
        const list = h('ul', 'ar-places');
        for (const p of recap.places) {
            const bar = h('span', 'ar-bar');
            bar.setAttribute('aria-hidden', 'true');
            if (p.share != null) {
                const fill = h('i', 'ar-fill');
                fill.style.width = `${Math.max(4, Math.min(100, Number(p.share) || 0))}%`;
                bar.append(fill);
            }
            list.append(h('li', 'ar-place', h('b', 'ar-name', p.name), bar, p.text ? h('span', 'ar-said', p.text) : null, missingLine(p)));
        }
        const card = h('section', 'ar-card', head, recap.top ? h('p', 'ar-top', recap.top) : null, list,
            h('p', 'ar-fine', 'Minutes watched is an estimate: viewers of each counted minute added up.'));
        card.setAttribute('aria-labelledby', title.id);
        el.append(card);
        el.hidden = false;
        return true;
    }

    /** Fill `el` with the card of one of the streamer's streams (or their newest one with a card when streamId is empty). */
    async function load(el, streamId) {
        if (!el) return false;
        const gen = (el._arGen = (el._arGen || 0) + 1);
        let data = null;
        try { data = await api(`/analytics/audience-recap${streamId ? `?stream=${encodeURIComponent(streamId)}` : ''}`); } catch { data = null; }
        if (gen !== el._arGen) return false;   // a newer load for this box came first
        return render(el, data && data.recap);
    }

    window.OVAudienceRecap = { load, render, h, missingLine };
})();
