/* clip-delete.js: Delete in "Trim & Name Your Clip" (the owner, 12-20: "add delete clip button with no warning": no
   question, and an Undo for 5 s, which is not a warning). Loaded on first use (features.json → clip-delete), and on any
   page load while a delete of this account waits or is unconfirmed. The pending delete is written by the player itself,
   before this file loads (stream-player.js _cdMark), so leaving at once loses nothing.
   Per clip and account, in localStorage ov-clip-delete-v2: waiting (the Undo window) → sent → deleted | gone | refused |
   unknown. "Clip deleted" only on the server's success; a 404 is "no longer there" (it may be a masked refusal); a
   refusal keeps the clip; no answer tries again on the next load, three times. Each outcome is said once, on whichever
   page the person is on; tombstones stay a day so a late trim result about a deleted clip stays silent. */
(function () {
    'use strict';
    const K = 'ov-clip-delete-v2', WAIT = 5000, DAY = 864e5, TRIES = 3;
    const timers = new Map(), notices = new Map(), flying = new Set();   // flying: a DELETE of this page still unanswered
    let back = null;   // what the Delete press came from: focus returns there when its notice goes
    const acct = () => (window.currentUser && window.currentUser.id) || null;
    const all = () => { try { const v = JSON.parse(localStorage.getItem(K) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
    const save = (rows) => { try { if (rows.length) localStorage.setItem(K, JSON.stringify(rows)); else localStorage.removeItem(K); } catch { /* */ } };
    const mine = (r) => r && r.acct === acct() && acct() !== null;
    const get = (id) => all().find((r) => r.id === id && mine(r)) || null;
    const set = (id, patch) => save(all().map((r) => (r.id === id && mine(r) ? Object.assign({}, r, patch) : r)));
    const drop = (id) => save(all().filter((r) => !(r.id === id && mine(r))));
    const tell = (id, state) => { try { document.dispatchEvent(new CustomEvent('ov-clip-delete', { detail: { id, state } })); } catch { /* */ } };

    function unnotice(id) {
        const n = notices.get(id);
        if (!n) return;
        notices.delete(id);
        const had = n.contains(document.activeElement);
        n.remove();
        if (had && back && back.isConnected) back.focus({ preventScroll: true });
    }
    // One notice per waiting clip: "Clip deleted" and a 44 px Undo in the theme's own toast colours (text on its card,
    // the AA pair every toast uses). It stays in the toast stack while it waits, even if other toasts push it out.
    function notice(id, focus) {
        let n = notices.get(id);
        const c = document.getElementById('toast-container');
        if (!c) return null;
        if (!n) {
            n = document.createElement('div');
            n.className = 'toast info ov-clip-undo';
            n.setAttribute('role', 'status');
            const t = document.createElement('span'); t.className = 'toast-text'; t.textContent = 'Clip deleted';
            const b = document.createElement('button');
            b.type = 'button'; b.textContent = 'Undo';
            b.setAttribute('aria-label', 'Undo: keep the clip');
            b.style.cssText = 'min-height:44px;min-width:44px;margin-left:auto;padding:0 14px;border:1px solid currentColor;border-radius:10px;background:transparent;color:inherit;font:inherit;font-weight:700;cursor:pointer';
            b.addEventListener('click', (e) => { e.stopPropagation(); undo(id); });
            n.append(t, b);
            n.addEventListener('click', (e) => e.stopPropagation());   // a toast click dismisses; this one only by Undo
            notices.set(id, n);
        }
        if (!n.isConnected) c.appendChild(n);
        if (focus) n.querySelector('button').focus({ preventScroll: true });
        return n;
    }
    function undo(id) {
        const r = get(id);
        if (!r || r.state !== 'waiting') return;
        clearTimeout(timers.get(id)); timers.delete(id);
        drop(id);
        unnotice(id);
        tell(id, 'kept');
        toast('Clip kept', 'success');
    }
    function outcome(id, state) {
        set(id, { state, at: Date.now(), said: true });
        tell(id, state);
        if (state === 'deleted') toast('Clip deleted', 'success');
        else if (state === 'gone') toast('That clip is no longer there', 'info');
        else if (state === 'refused') toast('Could not delete the clip: it is still there', 'error');
        else if (state === 'unknown') toast('Could not reach the server: the clip may not be deleted', 'warning');
    }
    function send(id, keepalive) {
        const r = get(id);
        if (!r || (r.state !== 'waiting' && r.state !== 'sent') || flying.has(id)) return Promise.resolve(null);
        clearTimeout(timers.get(id)); timers.delete(id);
        flying.add(id);
        set(id, { state: 'sent', tries: (r.tries || 0) + 1 });
        unnotice(id);
        let token = null;
        try { token = localStorage.getItem('token'); } catch { /* */ }
        return fetch(`/api/clips/${id}`, { method: 'DELETE', keepalive: !!keepalive, headers: token ? { Authorization: `Bearer ${token}` } : {} })
            .then((res) => res.status, () => 0)
            .then((s) => {
                flying.delete(id);
                if (!get(id) || get(id).state !== 'sent') return null;   // another tab or an account change got there first
                if (s >= 200 && s < 300) return outcome(id, 'deleted');
                if (s === 404) return outcome(id, 'gone');
                if (s >= 400 && s < 500) return outcome(id, 'refused');
                if ((get(id).tries || 0) >= TRIES) return outcome(id, 'unknown');
                return null;   // no answer: the next load tries again
            });
    }
    function start(id, focus) {
        const r = get(id);
        if (!r) return;
        if (r.state === 'waiting') {
            const left = (r.until || 0) - Date.now();
            if (left <= 0) { send(id, false); return; }
            notice(id, focus);
            clearTimeout(timers.get(id));
            timers.set(id, setTimeout(() => send(id, false), left));
        } else if (r.state === 'sent') {
            send(id, false);
        } else if (!r.said) {
            outcome(id, r.state);
        }
    }
    // Every delete of this account: resume the waiting ones, finish the sent ones, say an outcome not yet said, and
    // forget the tombstones older than a day. Other accounts' rows are kept for them.
    function resume() {
        const now = Date.now();
        save(all().filter((r) => !(mine(r) && /^(deleted|gone|refused|unknown)$/.test(r.state) && r.said && now - (r.at || 0) > DAY)));
        all().filter(mine).forEach((r) => start(r.id, false));
    }

    window.ovClipDelete = (clipId, opener) => {
        const id = Number(clipId);
        if (!Number.isInteger(id) || id <= 0) return;
        if (opener) back = opener;
        start(id, true);
    };
    // Leaving during the Undo window: the delete goes now (keepalive); its answer is read on the next load.
    addEventListener('pagehide', () => { all().filter((r) => mine(r) && r.state === 'waiting').forEach((r) => send(r.id, true)); });
    addEventListener('pageshow', (e) => { if (e.persisted) resume(); });
    document.addEventListener('openvibe-auth-changed', () => {
        timers.forEach((t) => clearTimeout(t)); timers.clear();
        [...notices.keys()].forEach(unnotice);
        resume();
    });
    // A waiting notice pushed out of the toast stack by other toasts comes back while it waits.
    const box = document.getElementById('toast-container');
    if (box && typeof MutationObserver === 'function') {
        new MutationObserver(() => { notices.forEach((n, id) => { if (!n.isConnected && get(id) && get(id).state === 'waiting') box.appendChild(n); }); })
            .observe(box, { childList: true });
    }
    resume();
})();
