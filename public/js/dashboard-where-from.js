/* Dashboard, Where from: who came from where (GET /api/analytics/where-from, server/analytics/where-from.js).
   One plain sentence, viewers on each place minute by minute with the stream's moments under them, each place's
   average and peak, and the last 30 days side by side by title, category and hour. Counts only; a place that gives
   no number says so. While the stream is live it reads again every minute. Built with DOM nodes, no innerHTML.
   Above it, once OpenRestream sent them, the stream's totals on each place (public/js/audience-recap.js) and the last
   30 days of its slot (public/js/audience-days.js). */
'use strict';

(function () {
    const h = (tag, attrs, ...kids) => {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
        for (const kid of kids) if (kid != null) el.append(kid);
        return el;
    };
    const svg = (tag, attrs) => {
        const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
        return el;
    };
    const clock = (minute) => new Date(`${minute.replace(' ', 'T')}:00Z`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const num = (n) => (n == null ? 'no number' : String(n));
    let timer = null;

    function chart(data) {
        const mins = data.minutes;
        const max = Math.max(1, ...mins.flatMap((m) => Object.values(m.counts).filter((n) => n != null)));
        const x = (i) => (mins.length > 1 ? (i / (mins.length - 1)) * 1000 : 500);
        const box = svg('svg', { viewBox: '0 0 1000 110', preserveAspectRatio: 'none', class: 'wf-chart', 'aria-hidden': 'true' });
        for (const mo of data.moments) {
            const i = mins.findIndex((m) => m.minute === mo.minute);
            if (i > 0) box.append(svg('line', { x1: x(i), x2: x(i), y1: 0, y2: 110, class: 'wf-moment-line' }));
        }
        for (const p of data.places) {
            let pts = [];
            const flush = () => { if (pts.length) box.append(svg('polyline', { points: pts.join(' '), class: `wf-line wf-c-${p.place}` })); pts = []; };
            mins.forEach((m, i) => { const n = m.counts[p.place]; if (n == null) flush(); else pts.push(`${x(i)},${105 - (n / max) * 100}`); });
            flush();
        }
        const legend = h('ul', { class: 'wf-legend' }, ...data.places.map((p) => h('li', {}, h('span', { class: `wf-dot wf-c-${p.place}`, 'aria-hidden': 'true' }), p.name)));
        const span = mins.length ? `${clock(mins[0].minute)} to ${clock(mins[mins.length - 1].minute)}, at most ${max} on one place` : '';
        return h('figure', { class: 'wf-figure' }, box, h('figcaption', { class: 'muted' }, span), legend);
    }

    function table(caption, head, rows) {
        return h('div', { class: 'wf-table-wrap' }, h('table', { class: 'wf-table' }, h('caption', {}, caption),
            h('thead', {}, h('tr', {}, ...head.map((c) => h('th', { scope: 'col' }, c)))),
            h('tbody', {}, ...rows.map((r) => h('tr', {}, h('th', { scope: 'row' }, r[0]), ...r.slice(1).map((c) => h('td', {}, c)))))));
    }

    function render(body, data, pick) {
        body.replaceChildren();
        if (!data.stream) {
            body.append(h('p', {}, 'Nothing counted yet. Turn on "Who came from where" for a slot in Go live, then go live: each minute counts how many watch here and on each platform you restream to.'));
            return;
        }
        const select = h('select', { class: 'wf-pick', 'aria-label': 'Stream' }, ...data.streams.map((s) => {
            const o = h('option', { value: s.id }, `${s.is_live ? 'Live now: ' : ''}${s.title || 'Untitled'} (${new Date(`${String(s.started_at).replace(' ', 'T')}Z`).toLocaleDateString()})`);
            if (s.id === data.stream.id) o.selected = true;
            return o;
        }));
        select.addEventListener('change', () => pick(select.value));
        body.append(select, h('p', { class: 'wf-sentence' }, data.sentence));
        body.append(chart(data));
        if (data.moments.length) {
            body.append(h('h4', {}, 'Moments'), h('ul', { class: 'wf-moments' }, ...data.moments.map((m) =>
                h('li', {}, h('time', {}, clock(m.minute)), ` ${m.kind === 'title' ? 'Title' : 'Category'}: ${m.text || 'none'}`))));
        }
        body.append(table('Each place, this stream', ['Place', 'On average', 'At most', 'Minutes without a number'],
            data.places.map((p) => [p.name, num(p.average), num(p.peak), String(p.unknown)])));
        body.append(h('p', { class: 'muted wf-note' }, 'Not to be had yet: how long people stayed, who chats and who came back. Twitch, Kick and YouTube count viewers, not people, so this page shows how many watched, never who.'));
        const places = [...new Set(Object.values(data.side).flat().flatMap((g) => Object.keys(g.average)))];
        const names = places.map((p) => data.names[p] || p);
        const rows = (list) => list.map((g) => [g.key, ...places.map((p) => num(g.average[p]))]);
        body.append(h('h4', {}, 'Last 30 days, side by side (viewers on average)'));
        for (const [kind, label] of [['title', 'By title'], ['category', 'By category'], ['hour', 'By hour']]) {
            if (data.side[kind].length) body.append(table(label, [label.replace('By ', '').replace(/^./, (c) => c.toUpperCase()), ...names], rows(data.side[kind])));
        }
    }

    async function load(streamId) {
        clearTimeout(timer);
        const body = document.getElementById('dash-wf-body');
        if (!body) return;
        const q = new URLSearchParams({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' });
        if (streamId) q.set('stream', String(streamId));
        let data;
        try { data = await api(`/analytics/where-from?${q}`); } catch { body.replaceChildren(h('p', { class: 'muted' }, 'Could not load this. Try again in a minute.')); return; }
        render(body, data, load);
        // The stream's totals on each place from OpenRestream, when it sent them (public/js/audience-recap.js).
        if (window.OVAudienceRecap) window.OVAudienceRecap.load(document.getElementById('dash-wf-recap'), data.stream ? data.stream.id : null).catch(() => {});
        // And the last 30 days of its slot, asked of OpenRestream by Live's server (public/js/audience-days.js).
        if (window.OVAudienceDays) window.OVAudienceDays.load(document.getElementById('dash-wf-days'), data.stream ? data.stream.id : null).catch(() => {});
        if (data.stream && data.stream.is_live) {
            // Read again each minute while this tab is open; on another tab it waits, off the dashboard it stops.
            const again = () => {
                if (!location.pathname.startsWith('/dashboard')) return;
                if (document.getElementById('dash-panel-wherefrom')?.classList.contains('active')) load(data.stream.id);
                else timer = setTimeout(again, 60000);
            };
            timer = setTimeout(again, 60000);
        }
    }

    window._dashTabLoaders = window._dashTabLoaders || {};
    window._dashTabLoaders.wherefrom = () => load(null);
})();
