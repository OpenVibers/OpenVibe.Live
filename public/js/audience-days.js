/* Who came from where, the last 30 days, in the dashboard's Where from tab (GET /api/analytics/audience-days,
   server/openre/audience-days.js, LIVE_AUDIENCE_RECAP). OpenRestream counts them; Live shows them here, so nobody is
   sent to openre.stream. One line per place with its bar, "When people come" as a week by hour in the browser's time
   zone, and "What brought most" by title and category from 5 streams on, else how many streams are missing. What a
   place did not give is said by its name. Nothing to show (off, nothing counted yet): the box stays hidden, no error.
   DOM nodes only, no innerHTML. Needs public/js/audience-recap.js (the same feature) first. */
'use strict';

(function () {
    const { h, missingLine } = window.OVAudienceRecap;
    const fmt = (n) => Number(n).toLocaleString('en-US');
    const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
    const zone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

    function places(view) {
        const list = h('ul', 'ar-places');
        for (const p of view.places) {
            const bar = h('span', 'ar-bar');
            bar.setAttribute('aria-hidden', 'true');
            if (p.share != null) {
                const fill = h('i', 'ar-fill');
                fill.style.width = `${Math.max(4, Math.min(100, Number(p.share) || 0))}%`;
                bar.append(fill);
            }
            const part = p.part_minutes ? h('span', 'ar-missing', `${p.name} gave numbers for only some of its channels in ${plural(p.part_minutes, 'minute', 'minutes')}.`) : null;
            list.append(h('li', 'ar-place', h('b', 'ar-name', p.name), bar,
                h('span', 'ar-said', [`In ${plural(p.streams, 'stream', 'streams')}.`, p.text].filter(Boolean).join(' ')), missingLine(p), part));
        }
        return list;
    }

    /* 7 rows of 24 hours: the darker, the more people watched then; an empty cell, never live then. It fits 390 px: the
       hours share the row, and only 00, 06, 12 and 18 are written over them. */
    function week(w) {
        const grid = h('div', 'ad-week');
        grid.setAttribute('role', 'img');
        grid.setAttribute('aria-label', `${w.best || 'The week by hour.'} Darker is more people watching; an empty box, you were not live then.`);
        grid.append(h('span', 'ad-corner'));
        for (const hr of [0, 6, 12, 18]) grid.append(h('span', 'ad-hours', `${String(hr).padStart(2, '0')}:00`));
        w.hours.forEach((row, d) => {
            grid.append(h('span', 'ad-day', w.weekdays[d]));
            for (const v of row) {
                const cell = h('i', v == null ? 'ad-cell ad-none' : 'ad-cell');
                if (v != null) cell.style.setProperty('--ad-level', `${Math.round(15 + 85 * (w.max ? v / w.max : 0))}%`);
                grid.append(cell);
            }
        });
        return h('div', 'ad-part', h('h4', 'ad-h', 'When people come'), w.best ? h('p', 'ad-tip', w.best) : null, grid,
            h('p', 'ar-fine', 'Darker: more people watching. Empty: you were not live then.'));
    }

    function brought(b) {
        if (!b.given) {
            return h('div', 'ad-part', h('h4', 'ad-h', 'What brought most'),
                h('p', 'ar-said', `From 5 streams on, this compares your titles and categories. ${plural(b.missing, 'more stream', 'more streams')} to go.`));
        }
        const rows = (title, list) => (list.length ? [h('p', 'ad-sub', title), h('ol', 'ad-list', ...list.map((r) => h('li', 'ad-row',
            h('b', 'ar-name', r.name), h('span', 'ar-said', [plural(r.streams, 'stream', 'streams'), r.average != null ? `${fmt(r.average)} watching on average` : 'no viewer numbers'].join(', ')))))] : []);
        return h('div', 'ad-part', h('h4', 'ad-h', 'What brought most'), ...rows('Titles', b.titles), ...rows('Categories', b.categories));
    }

    function render(el, view) {
        if (!el) return false;
        el.replaceChildren();
        if (!view || !Array.isArray(view.places) || !view.places.length || !view.streams) { el.hidden = true; return false; }
        const title = h('h3', 'ar-title', `The last ${view.days || 30} days`);
        title.id = `${el.id || 'ad'}-h`;
        const card = h('section', 'ar-card', h('div', 'ar-head', h('span', 'ar-dot'), title, h('span', 'ar-sub', plural(view.streams, 'stream', 'streams'))),
            places(view), h('p', 'ar-fine', 'Minutes watched is an estimate: viewers of each counted minute added up.'), week(view.week), brought(view.brought));
        card.setAttribute('aria-labelledby', title.id);
        el.append(card);
        el.hidden = false;
        return true;
    }

    /** Fill `el` with the last 30 days of the slot of one of the streamer's streams (their newest when streamId is empty). */
    async function load(el, streamId, tz = zone()) {
        if (!el) return false;
        const gen = (el._adGen = (el._adGen || 0) + 1);
        const q = new URLSearchParams({ tz });
        if (streamId) q.set('stream', String(streamId));
        let data = null;
        try { data = await api(`/analytics/audience-days?${q}`); } catch { data = null; }
        if (gen !== el._adGen) return false;   // a newer load for this box came first
        return render(el, data && data.days);
    }

    window.OVAudienceDays = { load, render };
})();
