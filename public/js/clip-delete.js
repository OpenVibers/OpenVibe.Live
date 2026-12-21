/* clip-delete.js: Delete in "Trim & Name Your Clip" (the owner, 12-20: "add delete clip button with no warning").
   Loaded the first time Delete is pressed (features.json → clip-delete), so the player and every embed stay as small as
   they were. One tap deletes: no question and no waiting window. "Clip deleted" is said only once it is verified: the
   server answered the DELETE with success, or it answered 404 and the clip really is gone (a 404 can also be a refusal,
   so a GET checks; the person may delete it, so they can see it while it exists). One delete per clip at a time. A delete
   in flight when the page is left still goes (keepalive) and is remembered; the next load checks it and says how it went. */
(function () {
    'use strict';
    const KEY = 'ov-clip-delete-pending';
    const busy = new Set();
    const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]').filter((x) => Number.isInteger(x)); } catch { return []; } };
    const write = (ids) => { try { if (ids.length) localStorage.setItem(KEY, JSON.stringify(ids)); else localStorage.removeItem(KEY); } catch { /* private mode */ } };
    const remember = (id, on) => { const ids = read().filter((x) => x !== id); if (on) ids.push(id); write(ids); };
    const call = (id, method, keepalive) => {
        let token = null;
        try { token = localStorage.getItem('token'); } catch { /* */ }
        return fetch(`/api/clips/${id}`, { method, keepalive: !!keepalive, headers: token ? { Authorization: `Bearer ${token}` } : {} });
    };
    // gone = the clip no longer exists for this person (true), still there (false), or no answer (null)
    const gone = (id) => call(id, 'GET').then((r) => (r.status === 404 ? true : r.ok ? false : null), () => null);
    const failed = () => toast('Could not delete the clip: it is still there', 'error');
    const unknown = () => toast('Could not reach the server: the clip may not be deleted yet', 'warning');

    function ovClipDelete(clipId) {
        const id = Number(clipId);
        if (!Number.isInteger(id) || id <= 0 || busy.has(id)) return Promise.resolve(null);
        busy.add(id);
        remember(id, true);
        return call(id, 'DELETE', true)
            .then((r) => (r.ok ? true : r.status === 404 ? gone(id) : false), () => null)
            .then((done) => {
                busy.delete(id);
                if (done === null) { unknown(); return 'unknown'; }   // remembered: the next load checks it
                remember(id, false);
                if (done) toast('Clip deleted', 'success'); else failed();
                return done ? 'deleted' : 'failed';
            });
    }

    window.ovClipDelete = ovClipDelete;
    window.ovClipDeleting = (clipId) => busy.has(Number(clipId));

    // A delete the last page left in flight: check it, finish it, and say how it went.
    const left = read();
    if (left.length) {
        left.forEach((id) => {
            gone(id).then((g) => {
                if (g === true) { remember(id, false); toast('Clip deleted', 'success'); return; }
                if (g === null) return;   // no answer: try again on the next load
                return call(id, 'DELETE', false).then((r) => r.ok, () => null).then((ok) => {
                    if (ok === null) return;
                    remember(id, false);
                    if (ok) toast('Clip deleted', 'success'); else failed();
                });
            });
        });
    }
})();
