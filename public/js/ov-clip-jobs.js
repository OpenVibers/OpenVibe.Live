/**
 * Following a clip cut on the server (OpenVibe.Media's clip.cut job; roadmap WS-G task 3).
 *
 * A clip the server cuts answers with its job id. The page follows the job until the clip is ready
 * and survives a reload: pending cuts are kept in localStorage (ov_clip_jobs, 30 minutes at most) and
 * the next page that loads this reattaches to them. A 403/404 answer does not end the cut: only a terminal job
 * status or stop(clipId) after a confirmed deletion does (or the 30 minutes). Once another tab has ended it, or the
 * clip's deletion is confirmed in the clip editor's journal, a late answer is not announced.
 *
 * A cut followed for an account (`actor`) is that account's: each poll sends the token stored now with X-Clip-Actor
 * (the server answers 409 for another account's token), so a refreshed token carries on; while another account is
 * signed in the cut is parked, and it resumes when its own account is back.
 *
 *   OVClipJobs.follow(clipId, jobId, { onReady(clip), onFailed(message), onRetry(job) }, kind?, actor?)
 *   OVClipJobs.resume({ onReady, onFailed, onRetry }, byKind?)   follow what an earlier page left pending
 *   OVClipJobs.pending()                                  [{ clipId, jobId, kind, at }]
 *
 * `kind` names what the cut is for ('trim': a clip cut down in its editor), so a reload resumes it with that kind's
 * handlers (byKind[kind]) instead of a new clip's (which open the editor again); without one, the first handlers.
 */
(function () {
    'use strict';
    var KEY = 'ov_clip_jobs';
    var MAX_AGE_MS = 30 * 60 * 1000;
    var EDITS = 'ov.clip-edit.';
    var followed = {};
    var parked = {};

    function load() {
        try {
            var list = JSON.parse(localStorage.getItem(KEY) || '[]');
            return Array.isArray(list) ? list.filter(function (e) { return e && e.clipId && e.jobId && Date.now() - e.at < MAX_AGE_MS; }) : [];
        } catch (e) { return []; }
    }
    function save(list) { try { localStorage.setItem(KEY, JSON.stringify(list.slice(-10))); } catch (e) { /* storage off: this page still follows */ } }
    function forget(jobId) { save(load().filter(function (e) { return e.jobId !== jobId; })); delete followed[jobId]; delete parked[jobId]; }
    function remember(clipId, jobId, kind, actor) {
        var list = load().filter(function (e) { return e.jobId !== jobId; });
        var entry = { clipId: clipId, jobId: jobId, at: Date.now() };
        if (actor != null) entry.actor = actor;
        if (kind) entry.kind = String(kind);
        list.push(entry);
        save(list);
    }
    function headers() {
        var t = null;
        try { t = localStorage.getItem('token'); } catch (e) { /* none */ }
        return t ? { Authorization: 'Bearer ' + t } : {};
    }

    function stored(jobId) { return load().some(function (e) { return e.jobId === jobId; }); }
    // A confirmed deletion of the clip in this browser (the clip editor's journal, any tab, any account).
    function deleted(clipId) {
        try {
            for (var i = 0; i < localStorage.length; i++) {
                var k = localStorage.key(i);
                if (!k || k.indexOf(EDITS) !== 0 || k.slice(k.lastIndexOf('.') + 1) !== String(clipId)) continue;
                var r = JSON.parse(localStorage.getItem(k) || 'null');
                if (r && r.state === 'deleted') return true;
            }
        } catch (e) { /* storage off */ }
        return false;
    }
    function token() { try { return typeof getStoredAuthToken === 'function' ? getStoredAuthToken() : null; } catch (e) { return null; } }
    function owner(actor) { return actor == null || (typeof currentUser !== 'undefined' && currentUser != null && currentUser.id === actor); }

    function follow(clipId, jobId, h, kind, actor) {
        h = h || {};
        if (!clipId || !jobId || followed[jobId]) return;
        // An account's cut stays that account's: while another one is signed in here it is parked, never polled
        // or announced, and it carries on when its account is back (openvibe-auth-changed, or a token change).
        var later = { clipId: clipId, jobId: jobId, h: h, kind: kind, actor: actor };
        if (!owner(actor) || (actor != null && !token())) { later.kept = stored(jobId); parked[jobId] = later; return; }
        delete parked[jobId];
        const watch = { clipId: String(clipId) };
        followed[jobId] = watch;
        remember(clipId, jobId, kind, actor);
        var kept = stored(jobId);  // storage off: no other tab can end it, so only a terminal status does
        later.kept = kept;
        var started = Date.now(), tries = 0, retried = 0;
        function park() { if (followed[jobId] === watch) delete followed[jobId]; parked[jobId] = later; }
        // Ended elsewhere: another tab finished it (and said so) or stopped it after a confirmed deletion, or
        // the clip's deletion is confirmed. A late answer to this page is then not announced.
        function ended() {
            if (deleted(clipId)) { forget(jobId); return true; }
            if (kept && !stored(jobId)) { delete followed[jobId]; return true; }
            return false;
        }
        (function poll() {
            if (followed[jobId] !== watch) return;
            if (!owner(actor)) { park(); return; }
            if (Date.now() - started > MAX_AGE_MS) { forget(jobId); return; }
            if (ended()) return;
            // Each poll uses the token stored now, so a refreshed token of the same account carries on. The server
            // answers 409 when that token is not the account in X-Clip-Actor (another account signed in elsewhere).
            var used = actor == null ? null : token();
            if (actor != null && !used) { park(); return; }
            fetch('/api/clips/' + encodeURIComponent(clipId) + '/job?job=' + encodeURIComponent(jobId), { headers: used ? { Authorization: 'Bearer ' + used, 'X-Clip-Actor': String(actor) } : headers(), credentials: used ? 'omit' : 'same-origin' })
                .then(function (r) {
                    if (used && r.status === 409) return { other: true };
                    return r.status === 404 || r.status === 403 ? { hidden: true } : (r.ok ? r.json() : null);
                })
                .then(function (d) {
                    if (followed[jobId] !== watch) return;
                    if (!owner(actor) || (d && d.other)) { park(); return; }
                    if (ended()) return;
                    // The token changed while this was asked: this answer belongs to the old token. Ask again
                    // with the new one, which the server checks is still this account, before announcing anything.
                    if (used && token() !== used) { setTimeout(poll, 0); return; }
                    // A 403/404 is ambiguous: the server hides clips this account may not see, and Media can
                    // miss briefly. Only a terminal status or a confirmed deletion (stop(), from this tab
                    // or another one through storage) ends the cut; otherwise back off and ask again.
                    if (d && d.hidden) {
                        tries++;
                        setTimeout(poll, Math.min(15000, 2000 * tries));
                        return;
                    }
                    var job = d && d.job;
                    if (job && job.status === 'succeeded') { forget(jobId); if (h.onReady) h.onReady(d.clip || { id: clipId }); return; }
                    if (job && (job.status === 'failed' || job.status === 'cancelled')) { forget(jobId); if (h.onFailed) h.onFailed(job.error || 'The clip could not be cut'); return; }
                    // A failed attempt waits for its retry (the server backs off): say so once per attempt.
                    if (job && job.status === 'queued' && job.attempts > retried) { retried = job.attempts; if (h.onRetry) h.onRetry(job); }
                    tries++;
                    setTimeout(poll, job && job.attempts > 0 ? 5000 : Math.min(4000, 800 + tries * 200));
                })
                .catch(function () { tries++; setTimeout(poll, Math.min(15000, 2000 * tries)); });
        })();
    }

    // Parked cuts of the account signed in now carry on, unless they ended meanwhile (another tab finished or
    // stopped them). An account never picks up another's.
    function wake() {
        Object.keys(parked).forEach(function (jobId) {
            var p = parked[jobId];
            if (!owner(p.actor)) return;
            if ((p.kept && !stored(jobId)) || deleted(p.clipId)) { delete parked[jobId]; return; }
            delete parked[jobId];
            follow(p.clipId, jobId, p.h, p.kind, p.actor);
        });
    }

    function stop(clipId) {
        Object.keys(followed).forEach(function (jobId) {
            if (followed[jobId].clipId === String(clipId)) delete followed[jobId];
        });
        Object.keys(parked).forEach(function (jobId) {
            if (String(parked[jobId].clipId) === String(clipId)) delete parked[jobId];
        });
        var pending = load();
        var keep = pending.filter(function (entry) { return String(entry.clipId) !== String(clipId); });
        if (keep.length !== pending.length) save(keep);
    }

    function resume(h, byKind, onlyKind) {
        load().forEach(function (e) {
            if (onlyKind && e.kind !== onlyKind) return;
            var own = e.kind && byKind && Object.prototype.hasOwnProperty.call(byKind, e.kind) ? byKind[e.kind] : null;
            follow(e.clipId, e.jobId, own || h, e.kind, e.actor);
        });
    }

    if (window.addEventListener) {
        window.addEventListener('openvibe-auth-changed', wake);
        window.addEventListener('storage', function (e) { if (e.key === 'token' || e.key === 'ov_token') wake(); });
    }

    window.OVClipJobs = { follow: follow, stop: stop, resume: resume, pending: load };
})();
