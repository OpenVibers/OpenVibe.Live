'use strict';
/**
 * Why OBS was refused, where the streamer looks (server/streaming/obs-refused.js, GET /api/streams/obs-refused): one
 * plain sentence with the way to fix it, for 10 minutes or until a stream of that slot runs. Only ever textContent.
 *   ObsRefused.read()             → [{ managed_stream_id, title, words }], or null when it cannot tell
 *   ObsRefused.line(el, words)    Go live's state line (.gl-wait): why, while there are words; else waiting again
 *   ObsRefused.watch(el, slotId)  reads every 5 s while that line is on the page
 *   ObsRefused.dashboard(box)     the dashboard: a note per slot, read every 15 s while the dashboard shows
 */
(function () {
    const LEAD = 'OBS connected, but Live cannot take its picture';

    async function read() {
        try {
            const d = await api('/streams/obs-refused');
            return Array.isArray(d && d.refused) ? d.refused : null;
        } catch { return null; }
    }

    function line(el, words) {
        const b = el && el.querySelector('b'), s = el && el.querySelector('small');
        if (!b || !s) return;
        if (!('obsWait' in el.dataset)) { el.dataset.obsWait = b.textContent; el.dataset.obsHow = s.textContent; }
        el.classList.toggle('is-refused', !!words);
        b.textContent = words ? LEAD : el.dataset.obsWait;
        s.textContent = words || el.dataset.obsHow;
    }

    // One loop each: a newer watch() or dashboard() ends the one before, also while its read is on the way.
    let lineTimer = null, lineGen = 0;
    function watch(el, slotId) {
        clearTimeout(lineTimer);
        const gen = ++lineGen;
        if (!el) return;
        const tick = async () => {
            if (gen !== lineGen || !el.isConnected) return;   // another slot, or it went live: the panel was drawn again
            const list = document.hidden ? null : await read();
            if (gen !== lineGen) return;
            if (list && el.isConnected) line(el, (list.find((r) => r.managed_stream_id === Number(slotId)) || {}).words || null);
            lineTimer = setTimeout(tick, 5000);
        };
        tick();
    }

    function note(r) {
        const box = document.createElement('div');
        box.className = 'ov-obs-refused';
        const lead = document.createElement('strong');
        lead.textContent = r.title ? `${r.title}: ${LEAD}` : LEAD;
        const words = document.createElement('span');
        words.textContent = r.words;
        box.append(lead, words);
        return box;
    }

    let dashTimer = null, dashGen = 0;
    function dashboard(box) {
        clearTimeout(dashTimer);
        const gen = ++dashGen;
        if (!box) return;
        const shows = () => gen === dashGen && box.isConnected && !!box.closest('.page.active');
        const tick = async () => {
            if (!shows()) return;   // left the dashboard: it starts again on the next visit
            const list = document.hidden ? null : await read();
            if (gen !== dashGen) return;
            if (list && shows()) box.replaceChildren(...list.map(note));
            dashTimer = setTimeout(tick, 15000);
        };
        tick();
    }

    window.ObsRefused = { LEAD, read, line, watch, dashboard };
})();
