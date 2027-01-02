/* "Your stream may need the 18+ mark": the streamer's private note (server/ai/live-picture-note.js). Vision saw nudity on
 * one of their live public streams that has no 18+ mark. It is a card in the place of the help notices
 * (dashboard-help-notices.js): at the top of the dashboard, right under the help notices, in their look. Only the owner
 * sees it (the server answers only their own streams), with two presses: Mark it 18+ and It is fine.
 * Never inside a frame (an overlay or a captured page) and never on a page viewers see: only the dashboard feature loads
 * it. While the switch is not on, the server says so and the page stops asking. */
(function () {
    'use strict';
    if (window.top !== window.self || window.LivePictureNote) return;
    const EVERY_MS = 2 * 60 * 1000;
    let on = true;
    let busy = false;
    let epoch = 0;   // an account switch makes an answer in flight for the last account worthless

    const signedIn = () => typeof currentUser !== 'undefined' && !!currentUser;
    const send = (path, opts) => (typeof api === 'function' ? api(path, opts) : Promise.reject(new Error('no api')));

    function rows() { return document.querySelectorAll('.dash-picture-note'); }

    function card(note) {
        const box = document.createElement('article');
        box.className = 'dash-help-notice dash-picture-note';
        box.dataset.stream = String(note.stream_id);
        const head = document.createElement('p');
        head.className = 'dash-help-head';
        const t = document.createElement('strong');
        t.textContent = 'Your stream may need the 18+ mark';
        head.append(t);
        const d = document.createElement('p');
        d.className = 'dash-help-before';
        d.textContent = (note.title ? `"${note.title}": ` : '') + 'a picture of it may show nudity. Only you see this.';
        const acts = document.createElement('div');
        acts.className = 'dash-help-actions';
        for (const [answer, label, cls] of [['mark', 'Mark it 18+', 'btn-primary'], ['fine', 'It is fine', 'btn-outline']]) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `btn ${cls}`;
            b.dataset.answer = answer;
            b.textContent = label;
            acts.append(b);
        }
        box.append(head, d, acts);
        return box;
    }

    /** One card, at the top of the dashboard: right after the help notices' box when it is there (it keeps the very top). */
    function draw(notes) {
        const want = notes.length ? notes[0] : null;
        const top = document.querySelector('#page-dashboard .container');
        let box = document.getElementById('dash-picture-notes');
        if (!top) { if (box) box.remove(); return; }
        if (!box) {
            box = document.createElement('div');
            box.id = 'dash-picture-notes';
            box.className = 'dash-help-notices';
            box.setAttribute('role', 'region');
            box.setAttribute('aria-label', 'About your stream');
            box.setAttribute('aria-live', 'polite');
        }
        const help = document.getElementById('dash-help-notices');
        const after = help && help.parentElement === top ? help : null;
        if (after ? after.nextElementSibling !== box : top.firstElementChild !== box) {
            if (after) after.after(box); else top.prepend(box);
        }
        const have = box.querySelector('.dash-picture-note');
        if (have && (!want || have.dataset.stream !== String(want.stream_id))) have.remove();
        if (want && !box.querySelector('.dash-picture-note')) box.append(card(want));
        box.hidden = !box.childElementCount;
    }

    async function look() {
        if (!on || busy || document.hidden || !signedIn()) return;
        busy = true;
        const asked = epoch;
        try {
            const out = await send('/live-pictures/note');
            if (asked !== epoch) return;
            on = out && out.on === true;
            draw(on && Array.isArray(out.notes) ? out.notes : []);
        } catch { /* signed out, or Live is busy: ask again later */ } finally { if (asked === epoch) busy = false; }
    }

    function gone(stream) {
        rows().forEach((r) => { if (r.dataset.stream === stream) r.remove(); });
        const box = document.getElementById('dash-picture-notes');
        if (box) box.hidden = !box.childElementCount;
    }

    document.addEventListener('click', async (e) => {
        const b = e.target && e.target.closest && e.target.closest('.dash-picture-note button[data-answer]');
        if (!b) return;
        const box = b.closest('.dash-picture-note');
        const answer = b.dataset.answer;
        box.querySelectorAll('button').forEach((x) => { x.disabled = true; });
        try {
            await send(`/live-pictures/note/${encodeURIComponent(box.dataset.stream)}`, { method: 'POST', body: { answer } });
            gone(box.dataset.stream);
            if (typeof toast === 'function') toast(answer === 'mark' ? 'Your stream is marked 18+.' : 'Thanks. Staff can see your answer.', 'success');
        } catch (err) {
            if (err && err.status === 409) { gone(box.dataset.stream); return; }
            box.querySelectorAll('button').forEach((x) => { x.disabled = false; });
            if (typeof toast === 'function') toast('That did not save. Please try again.', 'error');
        }
    });
    document.addEventListener('visibilitychange', look);
    window.addEventListener('openvibe-auth-changed', () => { epoch += 1; busy = false; on = true; draw([]); look(); });
    setInterval(look, EVERY_MS);
    look();
    window.LivePictureNote = { look };
})();
