/**
 * Following a clip cut on the server (OpenVibe.Media's clip.cut job; roadmap WS-G task 3).
 *
 * A clip the server cuts answers with its job id. The page follows the job until the clip is ready
 * and survives a reload: pending cuts are kept in localStorage (ov_clip_jobs, 30 minutes at most) and
 * the next page that loads this reattaches to them.
 *
 *   OVClipJobs.follow(clipId, jobId, { onReady(clip, { account }), onFailed(message, clip), onRetry(job), onKept(message, clip),
 *                     onDeleted(clipId) }, kind?, account?, { pending }?)
 *   OVClipJobs.resume({ onReady, onFailed, onRetry, onKept, onDeleted }, byKind?)   follow what an earlier page left pending
 *   OVClipJobs.pending()                                  [{ clipId, jobId, kind, account, at }]
 *   OVClipJobs.drop(clipId)                               a clip deleted on this page: its cuts are no longer followed
 *
 * `kind` names what the cut is for ('trim': a clip cut down in its editor), so a reload resumes it with that kind's
 * handlers (byKind[kind]) instead of a new clip's (which open the editor again); without one, the first handlers.
 * `account` is who pressed Clip: the cut is followed, and its handlers run, only while that account is the page's (the
 * clip editor opens for it alone); under another account the page stops following it and keeps it for the initiator.
 * `pending` is a clip Media waits to make until the recording's parts it covers are prepared (POST /api/vods/clips
 * answered 202 { pending: true, job_id }): that can take hours, not minutes. It is kept and followed for 6 hours, polled
 * when Media says it looks again (the job's run_after, every 5 to 60 s), and its waits are not retries to announce.
 *
 * What is said comes from the server's `outcome` (GET /api/clips/:id/job), never from the job alone: onReady only once
 * the clip itself is ready, onKept when the cut failed but the clip still plays (an instant clip, or the cut it had
 * before a trim), onFailed when it does not (clip.will_retry: Media tries it again later), onDeleted when the server
 * says the clip was deleted. Any other answer, a succeeded job over a clip not ready yet included, is asked again.
 */
(function () {
    'use strict';
    var KEY = 'ov_clip_jobs';
    var MAX_AGE_MS = 30 * 60 * 1000;
    var PENDING_MAX_AGE_MS = 6 * 60 * 60 * 1000;   // Media's longest wait for a recording's parts is about 3.5 hours
    var followed = {};   // jobId -> its clip's id, while this page follows it

    function load() {
        try {
            var list = JSON.parse(localStorage.getItem(KEY) || '[]');
            return Array.isArray(list) ? list.filter(function (e) { return e && e.clipId && e.jobId && Date.now() - e.at < (e.pending ? PENDING_MAX_AGE_MS : MAX_AGE_MS); }) : [];
        } catch (e) { return []; }
    }
    function save(list) { try { localStorage.setItem(KEY, JSON.stringify(list.slice(-10))); } catch (e) { /* storage off: this page still follows */ } }
    function forget(jobId) { save(load().filter(function (e) { return e.jobId !== jobId; })); delete followed[jobId]; }
    function remember(clipId, jobId, kind, account, pending, at) {
        var list = load().filter(function (e) { return e.jobId !== jobId; });
        var entry = { clipId: clipId, jobId: jobId, at: at || Date.now() };
        if (pending) entry.pending = true;
        if (kind) entry.kind = String(kind);
        if (account) entry.account = String(account);
        list.push(entry);
        save(list);
    }
    function pageAccount() {
        return typeof currentUser !== 'undefined' && currentUser && currentUser.id != null ? String(currentUser.id) : '';
    }
    function headers() {
        var t = null;
        try { t = localStorage.getItem('token'); } catch (e) { /* none */ }
        return t ? { Authorization: 'Bearer ' + t } : {};
    }

    // When to ask again about a pending clip: when Media says it looks again, at least 5 s and at most 60 s from now.
    function pendingDelay(job) {
        var at = job && job.run_after != null ? (typeof job.run_after === 'number' ? job.run_after : Date.parse(job.run_after)) : NaN;
        var wait = isFinite(at) ? at - Date.now() : 30000;
        return Math.max(5000, Math.min(60000, wait));
    }

    function follow(clipId, jobId, h, kind, account, opts) {
        h = h || {};
        account = account ? String(account) : '';
        var pending = !!(opts && opts.pending);
        if (!clipId || !jobId || followed[jobId]) return;
        followed[jobId] = String(clipId);
        // A resumed one keeps the time it was first asked for: its age is counted from then, not from each reload.
        var started = (opts && opts.at) || Date.now(), tries = 0, retried = 0;
        remember(clipId, jobId, kind, account, pending, started);
        // Another account on the page: stop here, and leave the cut stored for the account that started it.
        var other = function () { if (account && pageAccount() !== account) { delete followed[jobId]; return true; } return false; };
        (function poll() {
            if (!followed[jobId] || other()) return;
            if (Date.now() - started > (pending ? PENDING_MAX_AGE_MS : MAX_AGE_MS)) { forget(jobId); return; }
            fetch('/api/clips/' + encodeURIComponent(clipId) + '/job?job=' + encodeURIComponent(jobId), { headers: headers(), credentials: 'same-origin' })
                .then(function (r) {
                    if (r.status === 404) return r.json().catch(function () { return null; }).then(function (b) { return { gone: true, deleted: !!(b && b.code === 'clip_deleted') }; });
                    return r.status === 403 ? { gone: true } : (r.ok ? r.json() : null);
                })
                .then(function (d) {
                    if (!followed[jobId] || other()) return;   // dropped, or the account changed, while this poll ran
                    if (d && d.gone) { forget(jobId); if (d.deleted && h.onDeleted) h.onDeleted(clipId); return; }
                    var job = d && d.job, clip = (d && d.clip) || { id: clipId }, outcome = d && d.outcome;
                    var why = (job && job.error) || 'The clip could not be cut';
                    if (outcome === 'ready') { forget(jobId); if (h.onReady) h.onReady(clip, { account: account }); return; }
                    if (outcome === 'plays') { forget(jobId); if (h.onKept) h.onKept(why, clip); return; }
                    if (outcome === 'failed') { forget(jobId); if (h.onFailed) h.onFailed(clip.will_retry ? why + '. It will be tried again later' : why, clip); return; }
                    // A failed attempt waits for its retry (the server backs off): say so once per attempt.
                    if (!pending && job && job.status === 'queued' && job.attempts > retried) { retried = job.attempts; if (h.onRetry) h.onRetry(job); }
                    tries++;
                    setTimeout(poll, pending ? pendingDelay(job) : job && job.attempts > 0 ? 5000 : Math.min(4000, 800 + tries * 200));
                })
                .catch(function () { tries++; setTimeout(poll, Math.min(15000, 2000 * tries)); });
        })();
    }

    function resume(h, byKind) {
        load().forEach(function (e) {
            var own = e.kind && byKind && Object.prototype.hasOwnProperty.call(byKind, e.kind) ? byKind[e.kind] : null;
            follow(e.clipId, e.jobId, own || h, e.kind, e.account, { pending: !!e.pending, at: e.at });
        });
    }

    // The clip editor's Delete (clip-editor.js): no "saved" toast or reopened editor for a clip that is gone.
    function drop(clipId) {
        var id = String(clipId);
        load().forEach(function (e) { if (String(e.clipId) === id) forget(e.jobId); });
        Object.keys(followed).forEach(function (jobId) { if (followed[jobId] === id) delete followed[jobId]; });
    }

    window.OVClipJobs = { follow: follow, resume: resume, pending: load, drop: drop };
})();
