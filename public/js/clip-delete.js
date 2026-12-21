/* clip-delete.js: Delete in "Trim & Name Your Clip" (the owner, 12-20: "add delete clip button with no warning").
   Loaded the first time Delete is pressed (features.json → clip-delete), so the player and every embed stay as small as
   they were. One tap: the dialog closes with no question, a toast says "Deleting clip…" with Undo, and 5 s later the clip
   is deleted on the server. "Clip deleted" is said only once the server confirmed it (a clip already gone counts), and a
   failure says the clip is still there. One pending delete per clip: a second press joins the first, so Undo always
   undoes it. Leaving the page mid-wait deletes at once (keepalive) and remembers the clip; the next page load (the
   player loads this file when something is remembered) finishes it and says how it went. */
(function () {
    'use strict';
    const KEY = 'ov-clip-delete-pending';
    const pending = new Map();
    const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]').filter((x) => Number.isInteger(x)); } catch { return []; } };
    const write = (ids) => { try { if (ids.length) localStorage.setItem(KEY, JSON.stringify(ids)); else localStorage.removeItem(KEY); } catch { /* private mode */ } };
    const remember = (id, on) => { const ids = read().filter((x) => x !== id); if (on) ids.push(id); write(ids); };
    const call = (id, keepalive) => {
        let token = null;
        try { token = localStorage.getItem('token'); } catch { /* */ }
        return fetch(`/api/clips/${id}`, { method: 'DELETE', keepalive: !!keepalive, headers: token ? { Authorization: `Bearer ${token}` } : {} });
    };
    const gone = (r) => !!r && (r.ok || r.status === 404);   // deleted now, or already gone
    const failed = () => toast('Could not delete the clip: it is still there', 'error');
    const refocus = (el) => { if (el && el.isConnected && typeof el.focus === 'function') { try { el.focus({ preventScroll: true }); } catch { /* */ } } };

    function ovClipDelete(clipId, opts) {
        const id = Number(clipId);
        if (!Number.isInteger(id) || id <= 0) return null;
        if (pending.has(id)) { refocus(pending.get(id).btn); return pending.get(id).api; }
        const o = opts || {};
        const waitMs = o.waitMs == null ? 5000 : o.waitMs;
        const back = o.focusBack || null;
        let state = 'waiting';   // waiting → sending → deleted | failed; or kept
        const el = document.createElement('div');
        el.className = 'toast info clip-undo-toast';
        el.setAttribute('role', 'status');
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-trash';
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = 'toast-text';
        text.textContent = ' Deleting clip…';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'clip-undo-btn';
        btn.textContent = 'Undo';
        btn.setAttribute('aria-label', 'Undo: keep the clip');
        btn.style.cssText = 'margin-left:12px;min-height:44px;min-width:44px;padding:0 16px;border-radius:999px;border:1px solid currentColor;background:transparent;color:inherit;font:inherit;font-weight:600;cursor:pointer';
        el.append(icon, text, btn);
        const box = document.getElementById('toast-container');
        if (box) box.appendChild(el);

        let timer = null;
        const end = () => {
            clearTimeout(timer);
            window.removeEventListener('pagehide', onHide);
            pending.delete(id);
            const hadFocus = el.contains(document.activeElement);
            el.remove();
            if (hadFocus) refocus(back);
        };
        const send = () => {
            if (state !== 'waiting') return Promise.resolve(state);
            state = 'sending';
            btn.remove();
            text.textContent = ' Deleting clip…';
            return call(id, false)
                .then((r) => { state = gone(r) ? 'deleted' : 'failed'; }, () => { state = 'failed'; })
                .then(() => {
                    end();
                    if (state === 'deleted') toast('Clip deleted', 'success'); else failed();
                    return state;
                });
        };
        const onHide = () => {
            if (state !== 'waiting') return;
            state = 'sending';
            remember(id, true);   // the next page load confirms it, or tries again and says so
            call(id, true).catch(() => { /* reported on the next load */ });
        };
        const undo = () => {
            if (state !== 'waiting') return;
            state = 'kept';
            end();
            refocus(back);
            toast('Clip kept', 'success');
        };
        btn.addEventListener('click', (e) => { e.stopPropagation(); undo(); });
        timer = setTimeout(send, waitMs);
        window.addEventListener('pagehide', onHide);
        refocus(btn);   // a keyboard user can undo with Enter right away
        const api = { undo, flush: send, state: () => state };
        pending.set(id, { api, btn });
        return api;
    }

    window.ovClipDelete = ovClipDelete;

    // A deletion the last page left mid-wait: finish it and say how it went.
    const left = read();
    if (left.length) {
        write([]);
        left.forEach((id) => {
            call(id, false).then((r) => { if (gone(r)) toast('Clip deleted', 'success'); else failed(); }, failed);
        });
    }
})();
