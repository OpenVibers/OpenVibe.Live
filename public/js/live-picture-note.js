/* "Your stream may need the 18+ mark": the streamer's private note (server/ai/live-picture-note.js). Vision saw nudity on
 * one of their live public streams that has no 18+ mark. A quiet row at the top of the studio and of the dashboard,
 * only for the owner (the server answers only their own streams), with two presses: Mark it 18+ and It is fine.
 * Never inside a frame (an overlay or a captured page) and never on a page viewers see: only the dashboard and broadcast
 * features load it. While the switch is not on, the server says so and the page stops asking. */
(function () {
    'use strict';
    if (window.top !== window.self || window.LivePictureNote) return;
    const EVERY_MS = 2 * 60 * 1000;
    const PAGES = ['page-broadcast', 'page-dashboard'];
    let on = true;
    let busy = false;
    let epoch = 0;   // an account switch makes an answer in flight for the last account worthless

    const signedIn = () => typeof currentUser !== 'undefined' && !!currentUser;
    const send = (path, opts) => (typeof api === 'function' ? api(path, opts) : Promise.reject(new Error('no api')));

    function rows() { return document.querySelectorAll('.ov-pnote'); }

    function row(note) {
        const box = document.createElement('div');
        box.className = 'ov-pnote';
        box.setAttribute('role', 'status');
        box.dataset.stream = String(note.stream_id);
        const text = document.createElement('div');
        text.className = 'ov-pnote-txt';
        const t = document.createElement('b');
        t.textContent = 'Your stream may need the 18+ mark';
        const d = document.createElement('span');
        d.textContent = (note.title ? `"${note.title}": ` : '') + 'a picture of it may show nudity. Only you see this.';
        text.append(t, d);
        const acts = document.createElement('div');
        acts.className = 'ov-pnote-acts';
        for (const [answer, label, cls] of [['mark', 'Mark it 18+', 'btn-primary'], ['fine', 'It is fine', 'btn-outline']]) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `btn ${cls}`;
            b.dataset.answer = answer;
            b.textContent = label;
            acts.append(b);
        }
        box.append(text, acts);
        return box;
    }

    function draw(notes) {
        const want = notes.length ? notes[0] : null;
        for (const id of PAGES) {
            const page = document.getElementById(id);
            if (!page) continue;
            const mount = page.querySelector('.broadcast-main, .container') || page;
            const have = mount.querySelector(':scope > .ov-pnote');
            if (have && (!want || have.dataset.stream !== String(want.stream_id))) have.remove();
            if (want && !mount.querySelector(':scope > .ov-pnote')) mount.prepend(row(want));
        }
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

    document.addEventListener('click', async (e) => {
        const b = e.target && e.target.closest && e.target.closest('.ov-pnote button[data-answer]');
        if (!b) return;
        const box = b.closest('.ov-pnote');
        const answer = b.dataset.answer;
        box.querySelectorAll('button').forEach((x) => { x.disabled = true; });
        try {
            await send(`/live-pictures/note/${encodeURIComponent(box.dataset.stream)}`, { method: 'POST', body: { answer } });
            rows().forEach((r) => { if (r.dataset.stream === box.dataset.stream) r.remove(); });
            if (typeof toast === 'function') toast(answer === 'mark' ? 'Your stream is marked 18+.' : 'Thanks. Staff can see your answer.', 'success');
        } catch (err) {
            if (err && err.status === 409) { rows().forEach((r) => { if (r.dataset.stream === box.dataset.stream) r.remove(); }); return; }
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
