/**
 * ov-density.js — per-section "how many cards per row" control.
 *
 * The number of columns a feed should use is not a fixed design decision; it depends on the
 * viewport, the reader's eyesight and what they are doing. So rather than hard-coding counts per
 * breakpoint, this measures the container and offers every column count that still leaves a card
 * wide enough to be worth looking at.
 *
 * The range is computed, not guessed:
 *   max columns = floor(containerWidth / MIN_CARD) capped at HARD_MAX
 *   min columns = 1
 * MIN_CARD is the narrowest a 16:9 card can be and still show a legible title and avatar. On a
 * 412px phone that yields 1-2 columns; at 1400px it yields up to 6. Nobody is offered a choice
 * that would produce unreadable cards, which is why there is no separate mobile special case.
 *
 * The choice is remembered per section. If the viewport later cannot honour it — rotate to
 * portrait, shrink the window — the applied value is clamped to what fits while the stored
 * preference is kept, so rotating back restores it.
 *
 *   OVDensity.attach(grid, { key: 'vods', header: headerEl })
 */
(function () {
    'use strict';
    if (typeof window === 'undefined' || window.OVDensity) return;

    const MIN_CARD = 148;   // px — below this a 16:9 card's title is unreadable
    const HARD_MAX = 6;     // more than six across stops being a grid and starts being a filmstrip
    const STORE = 'ov_density_v1';

    const readStore = () => { try { return JSON.parse(localStorage.getItem(STORE) || '{}') || {}; } catch { return {}; } };
    const writeStore = (o) => { try { localStorage.setItem(STORE, JSON.stringify(o)); } catch { /* */ } };

    const CSS = `
.ovd {
    display: inline-flex; align-items: center; gap: 3px; padding: 3px;
    border-radius: 10px; flex: none; order: 2; margin-left: auto;
    background: color-mix(in srgb, var(--sc-on, var(--accent)) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--sc-on, var(--accent)) 20%, transparent);
}
.ovd-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 2px;
    width: 26px; height: 24px; padding: 0; cursor: pointer; border: 0; border-radius: 7px;
    background: none; color: var(--text-muted); font: inherit; line-height: 1;
    transition: background .16s, color .16s, transform .16s;
}
.ovd-btn:hover { color: var(--text-primary); background: color-mix(in srgb, var(--sc-on, var(--accent)) 16%, transparent); }
.ovd-btn:active { transform: scale(.93); }
.ovd-btn[aria-pressed="true"] {
    color: color-mix(in srgb, var(--sc-on, var(--accent)) 92%, #fff);
    background: color-mix(in srgb, var(--sc-on, var(--accent)) 24%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sc-on, var(--accent)) 42%, transparent);
}
.ovd-btn:focus-visible { outline: 2px solid var(--sc-on, var(--accent)); outline-offset: 2px; }
/* Each button draws its own count as bars, so it reads at a glance without a legend. */
.ovd-bar { display: block; width: 2.5px; border-radius: 1px; background: currentColor; height: 11px; }
.ovd-btn[data-n="1"] .ovd-bar { width: 9px; }
.ovd-btn[data-n="2"] .ovd-bar { width: 5px; }
/* The grid honours the chosen count; without a choice it keeps its own auto-fit behaviour. */
[data-ovd-cols] { grid-template-columns: repeat(var(--ovd-cols), minmax(0, 1fr)) !important; }
`;

    function ensureCss() {
        if (document.getElementById('ovd-css')) return;
        const st = document.createElement('style'); st.id = 'ovd-css'; st.textContent = CSS;
        document.head.appendChild(st);
    }

    /**
     * How many columns this container can hold without cards becoming unreadable.
     *
     * Sections can raise the floor: a "Recently online" card carries an avatar, a name and a
     * "streamed 2h ago" line side by side, so it needs more width than a VOD thumbnail before it
     * stops looking cramped. attach() stores that per grid.
     */
    function maxColumns(el, knownWidth) {
        const w = knownWidth != null ? knownWidth : (el.getBoundingClientRect().width || el.clientWidth || 0);
        if (!w) return 1;
        const min = Number(el.dataset.ovdMin) || MIN_CARD;
        return Math.max(1, Math.min(HARD_MAX, Math.floor(w / min)));
    }

    function attach(grid, { key, header, minCard } = {}) {
        if (!grid || !key) return;
        if (minCard) grid.dataset.ovdMin = String(minCard);
        if (grid.dataset.ovdBound) { apply(grid, key); return; }
        grid.dataset.ovdBound = '1';
        ensureCss();

        const host = header || grid.previousElementSibling;
        let ctrl = host && host.querySelector(`.ovd[data-key="${key}"]`);
        if (host && !ctrl) {
            ctrl = document.createElement('div');
            ctrl.className = 'ovd';
            ctrl.dataset.key = key;
            ctrl.setAttribute('role', 'group');
            ctrl.setAttribute('aria-label', 'Cards per row');
            host.appendChild(ctrl);
        }

        // Measurements are taken where layout is already clean — in the ResizeObserver callback — and
        // cached per width. Measuring inside render() forced a synchronous layout every time a feed
        // re-rendered its cards: ~0.5s of the home page's load on a 4x-throttled phone profile.
        let measured = null; // { w, max, natural }
        // Drop an override this function applied on a previous pass before measuring. The
        // stylesheet's natural column count has to be read with our own clamp *off*: reading
        // it with the clamp on returns the clamp, the comparison below then goes false, the
        // clamp is removed, the next pass re-applies it — the grid flickers between one and
        // two columns forever. A preference-driven override is not ours to remove.
        const unclamp = () => {
            if (grid.dataset.ovdAuto === '1') {
                delete grid.dataset.ovdAuto;
                delete grid.dataset.ovdCols;
                grid.style.removeProperty('--ovd-cols');
            }
        };
        const read = (width) => { measured = { w: width, max: maxColumns(grid, width), natural: autoColumns(grid, HARD_MAX) }; };
        const measure = (width) => { unclamp(); read(width); };
        const render = () => {
            if (!measured) measure(grid.getBoundingClientRect().width || grid.clientWidth || 0);
            const { max, natural } = measured;
            const store = readStore();
            const wanted = Number(store[key]) || 0;

            // Honour the preference where possible, clamp where not, and keep it either way.
            let active = wanted ? Math.min(wanted, max) : 0;
            let auto = false;
            // With no preference the stylesheet decides — but it picked its column count from a
            // media query, not from this container's actual width. Where that lands above what
            // fits legibly, override it down; otherwise leave the CSS alone.
            if (!active && natural > max) { active = max; auto = true; }

            if (active) {
                grid.dataset.ovdCols = String(active);
                if (auto) grid.dataset.ovdAuto = '1';
                grid.style.setProperty('--ovd-cols', String(active));
            } else {
                delete grid.dataset.ovdCols;
                delete grid.dataset.ovdAuto;
                grid.style.removeProperty('--ovd-cols');
            }
            // What the grid shows, said before anything about the control: a grid with no control on the page still
            // tells its rail (app-home.js waits for this event before filling the last row).
            const effective = active || Math.min(natural, max);
            if (grid._ovdEffective !== effective) {
                grid._ovdEffective = effective;
                // Rails fill their last row to this count (app-home.js listens).
                try { grid.dispatchEvent(new CustomEvent('ovd:columns', { detail: { columns: effective } })); } catch { /* */ }
            }
            if (!ctrl) return;

            // One button per achievable count. A container that only fits one column offers no
            // choice at all, so the control hides rather than showing a single dead button.
            if (max < 2) { ctrl.hidden = true; return; }
            ctrl.hidden = false;
            const want = [];
            for (let n = 1; n <= max; n++) want.push(n);
            const have = [...ctrl.querySelectorAll('.ovd-btn')].map(b => Number(b.dataset.n));
            if (have.join(',') !== want.join(',')) {
                ctrl.textContent = '';
                for (const n of want) {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.className = 'ovd-btn';
                    b.dataset.n = String(n);
                    b.title = `${n} per row`;
                    b.setAttribute('aria-label', `${n} per row`);
                    for (let i = 0; i < Math.min(n, 3); i++) {
                        const bar = document.createElement('span'); bar.className = 'ovd-bar'; b.appendChild(bar);
                    }
                    b.addEventListener('click', () => {
                        const s = readStore();
                        // Clicking the active count clears the preference and returns to auto.
                        s[key] = (Number(s[key]) === n) ? 0 : n;
                        writeStore(s);
                        render();
                    });
                    ctrl.appendChild(b);
                }
            }
            for (const b of ctrl.querySelectorAll('.ovd-btn')) {
                const pressed = String(Number(b.dataset.n) === effective);
                if (b.getAttribute('aria-pressed') !== pressed) b.setAttribute('aria-pressed', pressed);
            }
        };

        // Follow the container, not the window: a resize, an orientation change and a sidebar
        // opening are all the same event as far as "how many cards fit" is concerned.
        // Only a width change can change how many columns fit. The grid's height changes constantly —
        // skeletons resolving, images loading, Load more — and each of those used to re-run the whole
        // render, rewriting the control and, through the page's mutation observers, the reveal pass.
        let observing = false;
        try {
            sizes().observe(grid);
            watched.set(grid, { lastW: -1, unclamp, read, render });
            observing = true;   // the first callback arrives after this frame's layout, before paint
        } catch { window.addEventListener('resize', () => { measured = null; render(); }, { passive: true }); }
        if (!observing) render();
        // Re-renders of the grid's cards ask for a refresh; one per frame is plenty, and the cached
        // measurement stays valid because only a width change can change how many columns fit.
        let queued = 0;
        grid._ovdRender = () => {
            if (queued) return;
            queued = requestAnimationFrame(() => { queued = 0; render(); });
        };
    }

    // One ResizeObserver for every grid (2026-11-19). Each grid had its own, and each callback undid its clamp, read the
    // grid's columns and wrote the result: the next grid's read then forced the layout the last one had just invalidated,
    // once a grid (four on the home page). Now every grid is unclamped, then all are read (one layout), then all render.
    const watched = new Map();   // grid -> { lastW, unclamp, read, render }
    let shared = null;
    function sizes() {
        if (shared) return shared;
        shared = new ResizeObserver((entries) => {
            const due = [];
            for (const e of entries) {
                const h = watched.get(e.target);
                if (!h) continue;
                const w = Math.round(e.contentRect ? e.contentRect.width : e.target.clientWidth);
                if (w === h.lastW) continue;
                h.lastW = w;
                due.push([h, w]);
            }
            for (const [h] of due) h.unclamp();
            for (const [h, w] of due) h.read(w);
            for (const [h] of due) h.render();
        });
        return shared;
    }

    /** What the browser's own auto-fit is currently producing, so the control can show it. */
    function autoColumns(grid, max) {
        const cs = getComputedStyle(grid);
        // A row that scrolls sideways (the home's Catch up rails, 12-15) has a column per card: the cards it shows at a
        // time are its --rail-n (features/home.css), the reader's choice or the stylesheet's count for the width.
        const rail = typeof cs.getPropertyValue === 'function' ? parseInt(cs.getPropertyValue('--rail-n'), 10) : 0;
        if (rail > 0) return Math.max(1, Math.min(max, rail));
        const n = (cs.gridTemplateColumns || '').split(' ').filter(Boolean).length;
        return Math.max(1, Math.min(max, n || 1));
    }

    /** Re-apply after a re-render replaced the grid's children. */
    function apply(grid, key) { if (grid && typeof grid._ovdRender === 'function') grid._ovdRender(); }

    /** How many cards a grid shows per row right now (the reader's choice, else what fits). */
    function columns(grid) {
        if (!grid) return 1;
        const forced = Number(grid.dataset.ovdCols) || 0;
        if (forced) return forced;
        if (grid._ovdEffective) return grid._ovdEffective;
        return autoColumns(grid, HARD_MAX);
    }

    /**
     * The columns a grid shows, when that is known without a layout read: the reader's choice or the last measurement
     * (the shared ResizeObserver's, after layout); 0 before the first. A caller that gets 0 waits for the grid's
     * ovd:columns event, which the first measurement sends (11-20: the home's rails asked columns() right after
     * inserting their cards, before that, and each forced a layout of the page: ~290 ms at 4x CPU).
     */
    function known(grid) {
        if (!grid) return 0;
        return Number(grid.dataset && grid.dataset.ovdCols) || grid._ovdEffective || 0;
    }

    window.OVDensity = { attach, apply, columns, known, MIN_CARD, HARD_MAX };
})();
