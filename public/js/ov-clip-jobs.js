/**
 * Following a clip cut on the server (OpenVibe.Media's clip.cut job; roadmap WS-G task 3).
 *
 * A clip the server cuts answers with its job id. The page follows the job until the clip is ready
 * and survives a reload: pending cuts are kept in localStorage (ov_clip_jobs, 30 minutes at most) and
 * the next page that loads this reattaches to them.
 *
 *   OVClipJobs.follow(clipId, jobId, { onReady(clip, { account }), onFailed(message), onRetry(job) }, kind?, account?)
 *   OVClipJobs.resume({ onReady, onFailed, onRetry }, byKind?)   follow what an earlier page left pending
 *   OVClipJobs.pending()                                  [{ clipId, jobId, kind, account, at }]
 *   OVClipJobs.drop(clipId)                               a clip deleted on this page: its cuts are no longer followed
 *
 * `kind` names what the cut is for ('trim': a clip cut down in its editor), so a reload resumes it with that kind's
 * handlers (byKind[kind]) instead of a new clip's (which open the editor again); without one, the first handlers.
 * `account` is who pressed Clip: the cut is followed, and its handlers run, only while that account is the page's (the
 * clip editor opens for it alone); under another account the page stops following it and keeps it for the initiator.
 */
(function () {
    'use strict';
    var KEY = 'ov_clip_jobs';
    var MAX_AGE_MS = 30 * 60 * 1000;
    var followed = {};   // jobId -> its clip's id, while this page follows it

    function load() {
        try {
            var list = JSON.parse(localStorage.getItem(KEY) || '[]');
            return Array.isArray(list) ? list.filter(function (e) { return e && e.clipId && e.jobId && Date.now() - e.at < MAX_AGE_MS; }) : [];
        } catch (e) { return []; }
    }
    function save(list) { try { localStorage.setItem(KEY, JSON.stringify(list.slice(-10))); } catch (e) { /* storage off: this page still follows */ } }
    function forget(jobId) { save(load().filter(function (e) { return e.jobId !== jobId; })); delete followed[jobId]; }
    function remember(clipId, jobId, kind, account) {
        var list = load().filter(function (e) { return e.jobId !== jobId; });
        var entry = { clipId: clipId, jobId: jobId, at: Date.now() };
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

    function follow(clipId, jobId, h, kind, account) {
        h = h || {};
        account = account ? String(account) : '';
        if (!clipId || !jobId || followed[jobId]) return;
        followed[jobId] = String(clipId);
        remember(clipId, jobId, kind, account);
        var started = Date.now(), tries = 0, retried = 0;
        // Another account on the page: stop here, and leave the cut stored for the account that started it.
        var other = function () { if (account && pageAccount() !== account) { delete followed[jobId]; return true; } return false; };
        (function poll() {
            if (!followed[jobId] || other()) return;
            if (Date.now() - started > MAX_AGE_MS) { forget(jobId); return; }
            fetch('/api/clips/' + encodeURIComponent(clipId) + '/job?job=' + encodeURIComponent(jobId), { headers: headers(), credentials: 'same-origin' })
                .then(function (r) { return r.status === 404 || r.status === 403 ? { gone: true } : (r.ok ? r.json() : null); })
                .then(function (d) {
                    if (!followed[jobId] || other()) return;   // dropped, or the account changed, while this poll ran
                    if (d && d.gone) { forget(jobId); return; }
                    var job = d && d.job;
                    if (job && job.status === 'succeeded') { forget(jobId); if (h.onReady) h.onReady(d.clip || { id: clipId }, { account: account }); return; }
                    if (job && (job.status === 'failed' || job.status === 'cancelled')) { forget(jobId); if (h.onFailed) h.onFailed(job.error || 'The clip could not be cut'); return; }
                    // A failed attempt waits for its retry (the server backs off): say so once per attempt.
                    if (job && job.status === 'queued' && job.attempts > retried) { retried = job.attempts; if (h.onRetry) h.onRetry(job); }
                    tries++;
                    setTimeout(poll, job && job.attempts > 0 ? 5000 : Math.min(4000, 800 + tries * 200));
                })
                .catch(function () { tries++; setTimeout(poll, Math.min(15000, 2000 * tries)); });
        })();
    }

    function resume(h, byKind) {
        load().forEach(function (e) {
            var own = e.kind && byKind && Object.prototype.hasOwnProperty.call(byKind, e.kind) ? byKind[e.kind] : null;
            follow(e.clipId, e.jobId, own || h, e.kind, e.account);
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
