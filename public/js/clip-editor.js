/**
 * The clip editor: the dialog after making a clip (trim, name, Save, Skip, Delete), and the title-only prompt for a clip
 * that cannot be previewed. stream-player.js opens it (openClipTrimEditor). It loads with the player on the site's pages
 * (features.json "player"); the embed and the popout cannot clip and do not carry it (their script budget,
 * test/channel-embed.test.js).
 *
 * Save and Delete outlive the dialog that started them (Skip, Escape or a click outside close it while one runs, and the
 * clip's editor can open again), so the work on a clip is kept per clip for the page's life (_clipWork): one Save or
 * Delete at a time over all its dialogs, which wait for it; a clip deleted here closes its dialogs, never opens one
 * again, and its pending cuts are no longer followed (OVClipJobs.drop), so no "saved" and no editor come after "deleted".
 * A Save that went through, or may have (no answer), moves the clip on (work.rev): every dialog still open for it reads
 * the clip again (?fresh=1) and shows its saved title and length, so no stale range or title is sent on top of it.
 * An answer is one of three (_clipOutcome): confirmed (2xx), refused (4xx: the server changed nothing) or unknown (no
 * answer, 5xx: it may have happened); only a confirmed one is called done, and an unknown one is never called "not".
 * Both act only as the account that pressed Clip (the initiator, passed in by stream-player.js and kept with a pending
 * cut by ov-clip-jobs.js): no dialog opens for another account, the request names it (X-OV-Expected-Account) and the
 * server refuses any other, also when a token refresh brought another (server/media-proxy/clips.js); the dialog
 * closes when the page's account changes.
 */

const _clipWork = new Map();
/** The work on one clip over every dialog opened for it: busy ('save' | 'delete' | ''), gone (deleted here), views. */
function _clipWorkOf(clipId) {
    const key = String(clipId);
    if (!_clipWork.has(key)) _clipWork.set(key, { busy: '', gone: false, rev: 0, views: new Set() });
    return _clipWork.get(key);
}
function _clipWorkChanged(work) { for (const view of [...work.views]) view(); }
/** The page's signed-in account, '' when none. */
function _clipAccount() {
    return typeof currentUser !== 'undefined' && currentUser && currentUser.id != null ? String(currentUser.id) : '';
}
/** What an answer proves: 'confirmed' (2xx), 'refused' (4xx but 408: nothing was changed) or 'unknown' (no answer, 5xx). */
function _clipOutcome(status) {
    const n = Number(status);
    if (n >= 200 && n < 300) return 'confirmed';
    return n >= 400 && n < 500 && n !== 408 ? 'refused' : 'unknown';
}
/** The clip as the server has it now (an authority read: no shared cache, no view counted), or null. */
async function _clipRead(clipId) {
    try {
        const token = localStorage.getItem('token');
        const resp = await fetch(`/api/clips/${clipId}?fresh=1`, token ? { headers: { 'Authorization': `Bearer ${token}` } } : undefined);
        const data = await resp.json().catch(() => ({}));
        return resp.ok && data.clip ? data.clip : null;
    } catch { return null; }
}
/** A clip the editor can preview and trim; anything else gets the title-only prompt. */
const _clipEditable = (clip) => !!(clip && clip.file_path && clip.vod_id && Number(clip.duration_seconds) > 0);

/**
 * Show a modal prompt for the user to title their clip after creation.
 * @param {number} clipId - The newly created clip's ID
 * @param {string} owner - The account that made it: the prompt is for it only
 */
function promptClipTitle(clipId, owner) {
    if (_clipWorkOf(clipId).gone || !owner || _clipAccount() !== owner) return;
    // Exit fullscreen first — the browser top layer hides body-appended overlays
    const showOverlay = () => {
        const overlay = document.createElement('div');
        overlay.id = 'clip-title-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.7);z-index:10000;display:flex;align-items:center;justify-content:center;';
        _buildClipTitleModal(overlay, clipId, owner);
    };
    if (document.fullscreenElement) {
        document.exitFullscreen().then(showOverlay).catch(showOverlay);
    } else {
        showOverlay();
    }
}

function _buildClipTitleModal(overlay, clipId, owner) {
    if (_clipWorkOf(clipId).gone || _clipAccount() !== owner) return;
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg-card);border:1px solid var(--border, #333);border-radius:12px;padding:24px;max-width:400px;width:90%;text-align:center;';
    modal.innerHTML = `
        <h3 style="margin:0 0 8px 0"><i class="fa-solid fa-scissors"></i> Name Your Clip</h3>
        <p style="margin:0 0 16px 0;opacity:0.7;font-size:0.9rem">Say what happened, or skip it and the AI names it from what was said and shown.</p>
        <input type="text" id="live-clip-title-input" class="form-input" placeholder="What happened?" aria-label="Clip name"
               maxlength="200" style="width:100%;box-sizing:border-box;margin-bottom:16px;font-size:1rem;padding:10px 12px">
        <div style="display:flex;gap:8px;justify-content:center">
            <button id="live-clip-title-save" class="btn btn-primary" style="flex:1">
                <i class="fa-solid fa-check"></i> Save Title
            </button>
            <button id="live-clip-title-skip" class="btn" style="flex:0.6;opacity:0.7">
                Skip
            </button>
        </div>
    `;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    const input = document.getElementById('live-clip-title-input');
    input.focus();

    const saveTitle = async () => {
        const title = input.value.trim();
        if (!title) return skip();   // nothing typed: the AI names it (server/ai/clip-title.js)
        if (_clipAccount() !== owner) return overlay.remove();
        try {
            const token = localStorage.getItem('token');
            const resp = await fetch(`/api/clips/${clipId}/title`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`, 'X-OV-Expected-Account': owner },
                body: JSON.stringify({ title }),
            });
            if (!resp.ok) throw new Error('Failed to save');
            toast('Clip titled!', 'success');
        } catch (err) {
            toast('Failed to save title: ' + err.message, 'error');
        }
        overlay.remove();
    };

    const skip = () => { overlay.remove(); toast('Skipped: the AI will name it', 'info'); };

    document.getElementById('live-clip-title-save').onclick = saveTitle;
    document.getElementById('live-clip-title-skip').onclick = skip;
    input.onkeydown = (e) => { if (e.key === 'Enter') saveTitle(); if (e.key === 'Escape') skip(); };
    overlay.onclick = (e) => { if (e.target === overlay) skip(); };
}

// Preview/trim reuses the clip ID; Media stores only the final cut. No preview or source means title-only.
// by: the account that pressed Clip (stream-player.js, or kept with its pending cut): the editor is for it only.
async function openClipTrimEditor(clipId, by) {
    // A clip deleted on this page stays closed: a late cut, or the same moment clipped again, does not bring it back.
    const work = _clipWorkOf(clipId);
    const owner = by == null ? '' : String(by);
    const mine = () => !!owner && _clipAccount() === owner;
    if (work.gone || !mine()) return;
    const rev = work.rev;   // what the read below shows: a Save that lands meanwhile makes the dialog read it again
    const clip = await _clipRead(clipId);
    if (work.gone || !mine()) return;
    // Can't preview or trim: fall back to the simple title prompt.
    if (!_clipEditable(clip)) return promptClipTitle(clipId, owner);
    const show = () => _buildClipTrimModal(clipId, Number(clip.duration_seconds), clip.title || '', owner, rev);
    if (document.fullscreenElement) document.exitFullscreen().then(show).catch(show);
    else show();
}

function _buildClipTrimModal(clipId, dur, defaultTitle, owner, rev) {
    const work = _clipWorkOf(clipId);
    if (work.gone || !owner || _clipAccount() !== owner) return;
    let base = rev == null ? work.rev : rev;   // the saved state of the clip this dialog shows
    const fmt = (s) => {
        s = Math.max(0, s);
        const m = Math.floor(s / 60);
        const sec = (s % 60).toFixed(1).padStart(4, '0');
        return `${m}:${sec}`;
    };

    let startT = 0, endT = dur;

    const overlay = document.createElement('div');
    overlay.id = 'clip-trim-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.78);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;';
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg-card);border:1px solid var(--border,#333);border-radius:14px;padding:22px;max-width:600px;width:100%;box-sizing:border-box;max-height:92vh;overflow:auto;';
    modal.innerHTML = `
        <h3 style="margin:0 0 4px 0"><i class="fa-solid fa-scissors"></i> Trim &amp; Name Your Clip</h3>
        <p style="margin:0 0 14px 0;opacity:0.7;font-size:0.88rem">Drag the handles to trim the start and end. Only the final cut is saved.</p>
        <div style="position:relative;background:#000;border-radius:10px;overflow:hidden;margin-bottom:14px">
            <video id="clip-trim-video" src="/api/clips/${Number(clipId)}/file" muted playsinline autoplay
                   style="width:100%;max-height:46vh;display:block;background:#000"></video>
        </div>
        <div style="margin-bottom:10px">
            <div id="clip-trim-track" style="position:relative;height:8px;border-radius:6px;background:var(--border,#333);margin:6px 2px 4px">
                <div id="clip-trim-region" style="position:absolute;top:0;bottom:0;left:0;right:0;background:var(--accent,#8b5cf6);border-radius:6px;opacity:0.65"></div>
            </div>
            <div style="display:flex;justify-content:space-between;font-size:0.8rem;opacity:0.85;margin-bottom:8px">
                <span>Start: <strong id="clip-trim-start-lbl">0:00.0</strong></span>
                <span>Length: <strong id="clip-trim-len-lbl">${fmt(dur)}</strong></span>
                <span>End: <strong id="clip-trim-end-lbl">${fmt(dur)}</strong></span>
            </div>
            <label for="clip-trim-start" style="display:block;font-size:0.78rem;opacity:0.7;margin:2px 0">Start</label>
            <input type="range" id="clip-trim-start" min="0" max="${dur}" step="0.1" value="0" style="width:100%;min-height:44px">
            <label for="clip-trim-end" style="display:block;font-size:0.78rem;opacity:0.7;margin:6px 0 2px">End</label>
            <input type="range" id="clip-trim-end" min="0" max="${dur}" step="0.1" value="${dur}" style="width:100%;min-height:44px">
        </div>
        <div style="position:relative;margin:10px 0 14px">
            <input type="text" id="clip-trim-title" class="form-input" placeholder="Name it (optional: the AI names it if you leave it empty)" aria-label="Clip name"
                   maxlength="200" style="width:100%;box-sizing:border-box;font-size:1rem;padding:10px 52px 10px 12px;height:44px">
            <button type="button" id="clip-trim-ai" aria-label="Improve title with AI" title="Improve title with AI" style="position:absolute;right:4px;top:50%;transform:translateY(-50%);width:44px;height:44px;display:flex;align-items:center;justify-content:center;border:0;background:transparent;cursor:pointer;border-radius:10px;color:var(--ov-accent-text,#7dd3fc);font-size:1.05rem"><i class="fa-solid fa-wand-magic-sparkles"></i></button>
        </div>
        <div id="clip-trim-actions" style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
            <button id="clip-trim-delete" type="button" class="btn btn-outline" style="min-height:44px;margin-right:auto;color:var(--danger-text,var(--danger))"><i class="fa-solid fa-trash"></i> Delete</button>
            <button id="clip-trim-skip" class="btn btn-outline" style="min-height:44px">Skip</button>
            <button id="clip-trim-save" class="btn btn-primary" style="min-height:44px"><i class="fa-solid fa-check"></i> Save Clip</button>
        </div>
        <div id="clip-trim-ask" role="group" aria-labelledby="clip-trim-ask-text" style="display:none;gap:8px;justify-content:flex-end;align-items:center;flex-wrap:wrap">
            <span id="clip-trim-ask-text" style="margin-right:auto;font-weight:600">Delete this clip? You can’t undo this.</span>
            <button id="clip-trim-keep" type="button" class="btn btn-outline" style="min-height:44px">Keep it</button>
            <button id="clip-trim-delete-yes" type="button" class="btn btn-outline" style="min-height:44px;color:var(--danger-text,var(--danger))"><i class="fa-solid fa-trash"></i> Delete it</button>
        </div>
    `;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    const video = modal.querySelector('#clip-trim-video');
    const startSl = modal.querySelector('#clip-trim-start');
    const endSl = modal.querySelector('#clip-trim-end');
    const region = modal.querySelector('#clip-trim-region');
    const startLbl = modal.querySelector('#clip-trim-start-lbl');
    const endLbl = modal.querySelector('#clip-trim-end-lbl');
    const lenLbl = modal.querySelector('#clip-trim-len-lbl');
    const titleInput = modal.querySelector('#clip-trim-title');
    const saveBtn = modal.querySelector('#clip-trim-save');
    const skipBtn = modal.querySelector('#clip-trim-skip');
    const aiBtn = modal.querySelector('#clip-trim-ai');
    const aiIcon = aiBtn.innerHTML;
    const deleteBtn = modal.querySelector('#clip-trim-delete');
    const actionsRow = modal.querySelector('#clip-trim-actions'), askRow = modal.querySelector('#clip-trim-ask');
    const keepBtn = modal.querySelector('#clip-trim-keep'), yesBtn = modal.querySelector('#clip-trim-delete-yes');
    // A default name (a Clip button's, or "Clip: <stream title>") stays out of the box: empty means the AI names it.
    const showTitle = (t) => { titleInput.value = t && !/^(clip from stream|untitled clip|clip: .*)$/i.test(t.trim()) ? t : ''; };
    showTitle(defaultTitle);

    const MIN_LEN = 1;
    const refresh = () => {
        startLbl.textContent = fmt(startT);
        endLbl.textContent = fmt(endT);
        lenLbl.textContent = fmt(endT - startT);
        region.style.left = (dur > 0 ? (startT / dur) * 100 : 0) + '%';
        region.style.right = (dur > 0 ? (1 - endT / dur) * 100 : 0) + '%';
    };
    refresh();

    startSl.addEventListener('input', () => {
        startT = parseFloat(startSl.value);
        if (startT > endT - MIN_LEN) { startT = Math.max(0, endT - MIN_LEN); startSl.value = startT; }
        try { video.currentTime = startT; } catch { /* */ }
        refresh();
    });
    endSl.addEventListener('input', () => {
        endT = parseFloat(endSl.value);
        if (endT < startT + MIN_LEN) { endT = Math.min(dur, startT + MIN_LEN); endSl.value = endT; }
        try { video.currentTime = Math.max(startT, endT - 0.15); } catch { /* */ }
        refresh();
    });

    // Loop playback within the selected [start, end] window.
    video.addEventListener('timeupdate', () => {
        if (video.currentTime >= endT - 0.04 || video.currentTime < startT - 0.4) {
            try { video.currentTime = startT; } catch { /* */ }
        }
    });
    video.play().catch(() => {});

    // Every dialog of the clip follows its work: busy while a Save or Delete runs (this dialog's or one closed before),
    // closed once the clip is deleted or the page's account is no longer the one that opened it, and read again once a
    // Save moved the clip on (rebase): its ranges and title are then the saved clip's, not what it was opened with.
    const mine = () => _clipAccount() === owner;
    let closed = false, rebasing = false;
    // The AI title assist in flight (an AbortController) and the person's own words before its answer landed (Escape
    // puts them back). Closing, saving, deleting, a rebase or another account all end it without a word.
    let aiRequest = null, aiSnapshot = null;
    const cancelAssist = () => {
        aiRequest?.abort();
        aiRequest = null;
        aiBtn.innerHTML = aiIcon;
    };
    const close = () => {
        closed = true;
        cancelAssist();
        work.views.delete(sync);
        window.removeEventListener('openvibe-auth-changed', sync);
        document.removeEventListener('keydown', onDocKey);
        try { video.pause(); } catch {}
        overlay.remove();
    };
    function sync() {
        if (closed) return;
        if (work.gone || !mine()) return close();
        if (base !== work.rev && !rebasing && !work.busy) rebase();
        saveBtn.disabled = deleteBtn.disabled = yesBtn.disabled = !!work.busy || rebasing;
        if (work.busy || rebasing) cancelAssist();
        aiBtn.disabled = !!work.busy || rebasing || !!aiRequest;
    }
    async function rebase() {
        rebasing = true;
        const rev = work.rev;
        const clip = await _clipRead(clipId);
        rebasing = false;
        if (closed) return;
        // Gone, unreadable, or no longer trimmable (its cut is running): nothing safe to edit, so the dialog goes.
        if (!_clipEditable(clip) || clip.status === 'processing') { toast('The clip changed: open it again to edit it', 'info'); return close(); }
        base = rev;
        dur = Number(clip.duration_seconds);
        startT = 0; endT = dur;
        for (const sl of [startSl, endSl]) sl.max = String(dur);
        startSl.value = '0'; endSl.value = String(dur);
        showTitle(clip.title || '');
        try { video.load(); } catch { /* */ }
        refresh();
        sync();
    }
    work.views.add(sync);
    window.addEventListener('openvibe-auth-changed', sync);
    sync();

    const doSave = async () => {
        // Enter in the title field also saves: a second press while the first save runs would trim the narrowed clip again,
        // and so would a press before this dialog has read the clip a Save moved on.
        if (work.busy || work.gone || rebasing || base !== work.rev) return;
        if (!mine()) return close();
        cancelAssist();
        const title = titleInput.value.trim();
        work.busy = 'save';
        _clipWorkChanged(work);
        saveBtn.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Saving...';
        let data = {}, outcome = 'unknown', error = '';
        try {
            const token = localStorage.getItem('token');
            const resp = await fetch(`/api/clips/${clipId}/trim`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`, 'X-OV-Expected-Account': owner },
                body: JSON.stringify({ start: startT, end: endT, title }),
            });
            data = await resp.json().catch(() => ({}));
            outcome = _clipOutcome(resp.status);
            error = data.error || `Server error (${resp.status})`;
        } catch (err) {
            error = err.message || 'no answer';
        }
        work.busy = '';
        saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> Save Clip';
        // Saved, or perhaps saved: the clip moved on, so every dialog of it (this one too, when it stays) reads it again.
        if (outcome !== 'refused') work.rev++;
        if (outcome !== 'confirmed') {
            _clipWorkChanged(work);
            return outcome === 'refused' ? toast('Clip not saved: ' + error, 'error')
                : toast(`Could not confirm the clip was saved (${error}): it is shown as it is now`, 'warning');
        }
        close();
        _clipWorkChanged(work);
        if (data.title_saved === false) toast('The clip was trimmed, but its title could not be saved: open it again to name it', 'warning');
        else if (data.title_saved === null) toast('The clip was trimmed. Whether its title was saved is not known: open it again to check', 'warning');
        // A trim is cut again on the server: follow that cut like the first one.
        if (data.job_id && window.OVClipJobs) {
            toast('Saving your trimmed clip…', 'info');
            window.OVClipJobs.follow(clipId, data.job_id, _clipTrimHandlers, 'trim', owner);
        } else {
            toast(data.unchanged ? 'Clip saved!' : 'Clip trimmed & saved!', 'success');
        }
    };

    // Delete asks first, in the dialog itself (the owner, 12-23): the question takes the buttons' place, the safe answer
    // holds the focus, and only "Delete it" sends anything. Escape is "Keep it", and Enter in the name saves nothing meanwhile.
    let asking = false;
    const ask = (on) => {
        if (asking === on) return;
        asking = on;
        actionsRow.style.display = on ? 'none' : 'flex';
        askRow.style.display = on ? 'flex' : 'none';
        if (!closed) (on ? keepBtn : deleteBtn).focus();
    };

    // "Clip deleted" only when the server says it deleted it: its 404
    // is not that (it is also the answer for a clip this account may not see), so it is a refusal like any other. No
    // answer, or a 5xx (which can come after Media deleted it), is neither: the dialog stays and says it is not known.
    const doDelete = async () => {
        if (!asking || work.busy || work.gone) return;
        if (!mine()) return close();
        ask(false);
        work.busy = 'delete';
        _clipWorkChanged(work);
        let outcome = 'confirmed', error = '';
        try {
            await api(`/clips/${clipId}`, { method: 'DELETE', headers: { 'X-OV-Expected-Account': owner } });
        } catch (err) {
            outcome = _clipOutcome(err?.status);
            error = err?.message || 'no answer';
        }
        work.busy = '';
        if (outcome === 'confirmed') {
            work.gone = true;
            window.OVClipJobs?.drop?.(clipId);
        }
        _clipWorkChanged(work);
        if (outcome === 'confirmed') toast('Clip deleted', 'success');
        else if (outcome === 'refused') toast('Clip not deleted: ' + error, 'error');
        else toast(`Could not confirm the clip was deleted (${error}): check your clips before pressing again`, 'warning');
    };

    // The sparkle inside the field: the AI rewrites the typed words (or proposes some) from the clip's context, as the
    // account that pressed Clip (X-OV-Expected-Account, like Save). The result stays editable; Escape puts the person's
    // own words back (a second Escape closes). A reply applies only to the exact draft and trim it was asked for, while
    // this dialog is open, still the initiator's, and no Save or Delete runs: anything else wins silently.
    aiBtn.onclick = async () => {
        if (aiRequest || work.busy || work.gone || rebasing || base !== work.rev || asking) return;
        if (!mine()) return close();
        const snap = { title: titleInput.value, start: startT, end: endT, rev: base };
        const request = aiRequest = new AbortController();
        const current = () => aiRequest === request && !closed && modal.isConnected && mine() && !work.busy && !work.gone && !rebasing
            && base === snap.rev && titleInput.value === snap.title && startT === snap.start && endT === snap.end;
        aiBtn.disabled = true;
        aiBtn.innerHTML = '<span class="ov-mark" data-state="busy"></span>';
        try {
            const token = localStorage.getItem('token');
            const r = await fetch(`/api/clips/${Number(clipId)}/title-assist`, {
                method: 'POST', signal: request.signal, credentials: 'include',
                headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-OV-Expected-Account': owner },
                body: JSON.stringify({ title: snap.title, start: snap.start, end: snap.end }),
            });
            const data = await r.json().catch(() => ({}));
            if (!current()) return;
            if (!r.ok || !data.title) toast(data.error || 'The AI could not improve the title just now.');
            else if (data.unchanged) toast('Kept your wording.');
            else { aiSnapshot = snap.title; titleInput.value = data.title; titleInput.focus(); }
        } catch { if (current()) toast('The AI could not improve the title just now.'); }
        finally {
            if (aiRequest === request) {
                aiRequest = null;
                aiBtn.innerHTML = aiIcon;
                if (!closed) sync();
            }
        }
    };
    const onEscape = (e) => {
        if (e.key !== 'Escape') return;
        if (aiSnapshot !== null) { e.preventDefault(); e.stopPropagation(); titleInput.value = aiSnapshot; aiSnapshot = null; toast('Your words are back.'); }
        else close();
    };
    aiBtn.onkeydown = onEscape;
    // While the assist runs its button is disabled and focus falls to the page, so Escape is also caught at the
    // document (busy only): restore-or-close, exactly like the field.
    function onDocKey(e) { if (e.key === 'Escape' && aiRequest) onEscape(e); }
    document.addEventListener('keydown', onDocKey);

    saveBtn.onclick = doSave;
    deleteBtn.onclick = () => ask(true);
    keepBtn.onclick = () => ask(false);
    yesBtn.onclick = doDelete;
    askRow.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); ask(false); } };
    skipBtn.onclick = close;
    titleInput.onkeydown = (e) => { if (e.key === 'Enter' && !asking) doSave(); else onEscape(e); };
    overlay.onclick = (e) => { if (e.target === overlay) close(); };
}
