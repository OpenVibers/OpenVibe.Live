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
 * Both act only as the account that opened the dialog: the request names it (X-OV-Expected-Account) and the server
 * refuses any other, also when a token refresh brought another (server/media-proxy/clips.js); the dialog closes when
 * the page's account changes.
 */

const _clipWork = new Map();
/** The work on one clip over every dialog opened for it: busy ('save' | 'delete' | ''), gone (deleted here), views. */
function _clipWorkOf(clipId) {
    const key = String(clipId);
    if (!_clipWork.has(key)) _clipWork.set(key, { busy: '', gone: false, views: new Set() });
    return _clipWork.get(key);
}
function _clipWorkChanged(work) { for (const view of [...work.views]) view(); }
/** The page's signed-in account, '' when none. */
function _clipAccount() {
    return typeof currentUser !== 'undefined' && currentUser && currentUser.id != null ? String(currentUser.id) : '';
}

/**
 * Show a modal prompt for the user to title their clip after creation.
 * @param {number} clipId - The newly created clip's ID
 */
function promptClipTitle(clipId) {
    // Exit fullscreen first — the browser top layer hides body-appended overlays
    const showOverlay = () => {
        const overlay = document.createElement('div');
        overlay.id = 'clip-title-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.7);z-index:10000;display:flex;align-items:center;justify-content:center;';
        _buildClipTitleModal(overlay, clipId);
    };
    if (document.fullscreenElement) {
        document.exitFullscreen().then(showOverlay).catch(showOverlay);
    } else {
        showOverlay();
    }
}

function _buildClipTitleModal(overlay, clipId) {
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
        try {
            const token = localStorage.getItem('token');
            const resp = await fetch(`/api/clips/${clipId}/title`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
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
async function openClipTrimEditor(clipId) {
    // A clip deleted on this page stays closed: a late cut, or the same moment clipped again, does not bring it back.
    const work = _clipWorkOf(clipId);
    if (work.gone) return;
    let clip;
    try {
        const token = localStorage.getItem('token');
        const resp = await fetch(`/api/clips/${clipId}`, token ? { headers: { 'Authorization': `Bearer ${token}` } } : undefined);
        const data = await resp.json().catch(() => ({}));
        clip = data.clip;
    } catch { /* */ }
    if (work.gone) return;
    if (!clip || !clip.file_path || !clip.vod_id || !(clip.duration_seconds > 0)) {
        // Can't preview or trim — fall back to the simple title prompt.
        return promptClipTitle(clipId);
    }
    const dur = Number(clip.duration_seconds);

    const show = () => _buildClipTrimModal(clipId, dur, clip.title || '');
    if (document.fullscreenElement) document.exitFullscreen().then(show).catch(show);
    else show();
}

function _buildClipTrimModal(clipId, dur, defaultTitle) {
    const work = _clipWorkOf(clipId);
    const owner = _clipAccount();
    if (work.gone || !owner) return;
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
            <label style="display:block;font-size:0.78rem;opacity:0.7;margin:2px 0">Start</label>
            <input type="range" id="clip-trim-start" min="0" max="${dur}" step="0.1" value="0" style="width:100%">
            <label style="display:block;font-size:0.78rem;opacity:0.7;margin:6px 0 2px">End</label>
            <input type="range" id="clip-trim-end" min="0" max="${dur}" step="0.1" value="${dur}" style="width:100%">
        </div>
        <input type="text" id="clip-trim-title" class="form-input" placeholder="Name it (optional: the AI names it if you leave it empty)" aria-label="Clip name"
               maxlength="200" style="width:100%;box-sizing:border-box;margin:10px 0 14px;font-size:1rem;padding:10px 12px">
        <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
            <button id="clip-trim-delete" type="button" class="btn btn-outline" style="min-height:44px;margin-right:auto;color:var(--danger-text,var(--danger))"><i class="fa-solid fa-trash"></i> Delete</button>
            <button id="clip-trim-skip" class="btn btn-outline" style="min-height:44px">Skip</button>
            <button id="clip-trim-save" class="btn btn-primary" style="min-height:44px"><i class="fa-solid fa-check"></i> Save Clip</button>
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
    const deleteBtn = modal.querySelector('#clip-trim-delete');
    // A default name (a Clip button's, or "Clip: <stream title>") stays out of the box: empty means the AI names it.
    if (defaultTitle && !/^(clip from stream|untitled clip|clip: .*)$/i.test(defaultTitle.trim())) titleInput.value = defaultTitle;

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
    // closed once the clip is deleted or the page's account is no longer the one that opened it.
    const mine = () => _clipAccount() === owner;
    const close = () => {
        work.views.delete(sync);
        window.removeEventListener('openvibe-auth-changed', sync);
        try { video.pause(); } catch {}
        overlay.remove();
    };
    function sync() {
        if (work.gone || !mine()) return close();
        saveBtn.disabled = deleteBtn.disabled = !!work.busy;
    }
    work.views.add(sync);
    window.addEventListener('openvibe-auth-changed', sync);
    sync();

    const doSave = async () => {
        // Enter in the title field also saves: a second press while the first save runs would trim the narrowed clip again.
        if (work.busy || work.gone) return;
        if (!mine()) return close();
        const title = titleInput.value.trim();
        work.busy = 'save';
        _clipWorkChanged(work);
        saveBtn.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Saving...';
        let data = {}, error = '';
        try {
            const token = localStorage.getItem('token');
            const resp = await fetch(`/api/clips/${clipId}/trim`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`, 'X-OV-Expected-Account': owner },
                body: JSON.stringify({ start: startT, end: endT, title }),
            });
            data = await resp.json().catch(() => ({}));
            if (!resp.ok) error = data.error || 'Failed to save';
        } catch (err) {
            error = err.message || 'error';
        }
        work.busy = '';
        if (error) {
            saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> Save Clip';
            _clipWorkChanged(work);
            return toast('Failed to save clip: ' + error, 'error');
        }
        close();
        _clipWorkChanged(work);
        // A trim is cut again on the server: follow that cut like the first one.
        if (data.job_id && window.OVClipJobs) {
            toast('Saving your trimmed clip…', 'info');
            window.OVClipJobs.follow(clipId, data.job_id, _clipTrimHandlers, 'trim');
        } else {
            toast(data.unchanged ? 'Clip saved!' : 'Clip trimmed & saved!', 'success');
        }
    };

    // One press deletes, no question asked (the owner). "Clip deleted" only when the server says it deleted it: its 404
    // is not that (it is also the answer for a clip this account may not see), so it is a refusal like any other.
    const doDelete = async () => {
        if (work.busy || work.gone) return;
        if (!mine()) return close();
        work.busy = 'delete';
        _clipWorkChanged(work);
        let error = '';
        try {
            await api(`/clips/${clipId}`, { method: 'DELETE', headers: { 'X-OV-Expected-Account': owner } });
        } catch (err) {
            error = err?.message || 'error';
        }
        work.busy = '';
        if (!error) {
            work.gone = true;
            window.OVClipJobs?.drop?.(clipId);
        }
        _clipWorkChanged(work);
        toast(error ? 'Clip not deleted: ' + error : 'Clip deleted', error ? 'error' : 'success');
    };

    saveBtn.onclick = doSave;
    deleteBtn.onclick = doDelete;
    skipBtn.onclick = close;
    titleInput.onkeydown = (e) => { if (e.key === 'Enter') doSave(); if (e.key === 'Escape') close(); };
    overlay.onclick = (e) => { if (e.target === overlay) close(); };
}
