/**
 * Following a clip cut on the server (OpenVibe.Media's clip.cut job; roadmap WS-G task 3).
 *
 * A clip the server cuts answers with its job id. The page follows the job until the clip is ready
 * and survives a reload: pending cuts are kept in localStorage (ov_clip_jobs, 30 minutes at most) and
 * the next page that loads this reattaches to them. A 403/404 answer does not end the cut: only a terminal job
 * status or stop(clipId) after a confirmed deletion does (or the 30 minutes).
 *
 *   OVClipJobs.follow(clipId, jobId, { onReady(clip), onFailed(message), onRetry(job) }, kind?)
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
    var followed = {};

    function load() {
        try {
            var list = JSON.parse(localStorage.getItem(KEY) || '[]');
            return Array.isArray(list) ? list.filter(function (e) { return e && e.clipId && e.jobId && Date.now() - e.at < MAX_AGE_MS; }) : [];
        } catch (e) { return []; }
    }
    function save(list) { try { localStorage.setItem(KEY, JSON.stringify(list.slice(-10))); } catch (e) { /* storage off: this page still follows */ } }
    function forget(jobId) { save(load().filter(function (e) { return e.jobId !== jobId; })); delete followed[jobId]; }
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

    function follow(clipId, jobId, h, kind, actor) {
        h = h || {};
        if (!clipId || !jobId || followed[jobId]) return;
        if (actor != null && currentUser?.id !== actor) return;
        const bound = actor == null ? null : getStoredAuthToken();
        if (actor != null && !bound) return;
        const mine = () => actor == null || (currentUser?.id === actor && getStoredAuthToken() === bound);
        const watch = { clipId: String(clipId) };
        followed[jobId] = watch;
        remember(clipId, jobId, kind, actor);
        function stored() { return load().some(function (e) { return e.jobId === jobId; }); }
        var kept = stored();       // storage off: no other tab can end it, so only a terminal status does
        var started = Date.now(), tries = 0, retried = 0;
        (function poll() {
            if (followed[jobId] !== watch) return;
            if (!mine()) { delete followed[jobId]; return; }
            if (Date.now() - started > MAX_AGE_MS) { forget(jobId); return; }
            fetch('/api/clips/' + encodeURIComponent(clipId) + '/job?job=' + encodeURIComponent(jobId), { headers: bound ? { Authorization: 'Bearer ' + bound, 'X-Clip-Actor': String(actor) } : headers(), credentials: bound ? 'omit' : 'same-origin' })
                .then(function (r) { return r.status === 404 || r.status === 403 ? { hidden: true } : (r.ok ? r.json() : null); })
                .then(function (d) {
                    if (followed[jobId] !== watch) return;
                    if (!mine()) { delete followed[jobId]; return; }
                    // A 403/404 is ambiguous: the server hides clips this account may not see, and Media can
                    // miss briefly. Only a terminal status or a confirmed deletion (stop(), from this tab
                    // or another one through storage) ends the cut; otherwise back off and ask again.
                    if (d && d.hidden) {
                        if (kept && !stored()) { delete followed[jobId]; return; }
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

    function stop(clipId) {
        Object.keys(followed).forEach(function (jobId) {
            if (followed[jobId].clipId === String(clipId)) delete followed[jobId];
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

    window.OVClipJobs = { follow: follow, stop: stop, resume: resume, pending: load };
})();
