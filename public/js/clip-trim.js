// This editor is only needed after someone opens an editable clip, not on an embed.
export function buildClipTrimModal(clipId, dur, defaultTitle, toast, clipTrimHandlers) {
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
        <div style="position:relative;margin:10px 0 14px">
            <input type="text" id="clip-trim-title" class="form-input" placeholder="Name it (optional: the AI names it if you leave it empty)" aria-label="Clip name"
                   maxlength="200" style="width:100%;box-sizing:border-box;font-size:1rem;padding:10px 52px 10px 12px;height:44px">
            <button type="button" id="clip-trim-ai" aria-label="Improve title with AI" title="Improve title with AI" style="position:absolute;right:4px;top:50%;transform:translateY(-50%);width:44px;height:44px;display:flex;align-items:center;justify-content:center;border:0;background:transparent;cursor:pointer;border-radius:10px;color:var(--ov-accent-text,#7dd3fc);font-size:1.05rem"><i class="fa-solid fa-wand-magic-sparkles"></i></button>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
            <button id="clip-trim-skip" class="btn" style="opacity:0.7">Skip</button>
            <button id="clip-trim-save" class="btn btn-primary"><i class="fa-solid fa-check"></i> Save Clip</button>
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

    const aiBtn = modal.querySelector('#clip-trim-ai');
    const aiIcon = aiBtn.innerHTML;
    let aiSnapshot = null, aiRequest = null;
    const cancelAssist = () => {
        aiRequest?.abort();
        aiRequest = null;
        aiBtn.innerHTML = aiIcon;
    };
    const close = () => { cancelAssist(); try { video.pause(); } catch {} overlay.remove(); document.removeEventListener('keydown', onDocKey); };
    const doSave = async () => {
        // Enter in the title field also saves: a second press while the first save runs would trim the narrowed clip again.
        if (saveBtn.disabled) return;
        cancelAssist();
        aiBtn.disabled = true;
        const title = titleInput.value.trim();
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Saving...';
        try {
            const token = localStorage.getItem('token');
            const resp = await fetch(`/api/clips/${clipId}/trim`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ start: startT, end: endT, title }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) throw new Error(data.error || 'Failed to save');
            close();
            // A trim is cut again on the server: follow that cut like the first one.
            if (data.job_id && window.OVClipJobs) {
                toast('Saving your trimmed clip…', 'info');
                window.OVClipJobs.follow(clipId, data.job_id, clipTrimHandlers, 'trim');
            } else {
                toast(data.unchanged ? 'Clip saved!' : 'Clip trimmed & saved!', 'success');
            }
        } catch (err) {
            toast('Failed to save clip: ' + (err.message || 'error'), 'error');
            saveBtn.disabled = false;
            aiBtn.disabled = false;
            saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> Save Clip';
        }
    };

    saveBtn.onclick = doSave;
    skipBtn.onclick = close;
    // The sparkle inside the field: the AI rewrites the typed words (or proposes one) from the clip's
    // context. The result stays editable; Escape puts the person's own words back (a second Escape closes).
    // A late reply applies only to the exact draft and trim it was asked for, while this dialog is still
    // open and not saving — typed-over words, a changed trim, a close or a save all win silently.
    aiBtn.onclick = async () => {
        if (aiRequest || saveBtn.disabled) return;
        const draftBefore = titleInput.value;
        const snap = { title: draftBefore, start: startT, end: endT };
        const request = aiRequest = new AbortController();
        // Every outcome of this ask (applied title AND error/unchanged toasts) is current only while
        // the draft and trim it was asked for are untouched and no save has begun.
        const current = () => aiRequest === request && modal.isConnected && titleInput.value === snap.title && startT === snap.start && endT === snap.end && !saveBtn.disabled;
        aiBtn.disabled = true;
        aiBtn.innerHTML = '<span class="ov-mark" data-state="busy"></span>';
        try {
            const token = localStorage.getItem('token');
            const r = await fetch(`/api/clips/${Number(clipId)}/title-assist`, { method: 'POST', signal: request.signal, credentials: 'include', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ title: draftBefore, start: startT, end: endT }) });
            const data = await r.json().catch(() => ({}));
            if (!current()) return;
            if (!r.ok || !data.title) toast(data.error || 'The AI could not improve the title just now.');
            else if (data.unchanged) toast('Kept your wording.');
            else { aiSnapshot = snap.title; titleInput.value = data.title; titleInput.focus(); }
        } catch { if (current()) toast('The AI could not improve the title just now.'); }
        finally {
            if (aiRequest === request) {
                aiRequest = null;
                aiBtn.disabled = false;
                aiBtn.innerHTML = aiIcon;
            }
        }
    };
    const onEscape = (e) => {
        if (e.key !== 'Escape') return;
        if (aiSnapshot !== null) { e.preventDefault(); e.stopPropagation(); titleInput.value = aiSnapshot; aiSnapshot = null; toast('Your words are back.'); }
        else close();
    };
    titleInput.onkeydown = (e) => { if (e.key === 'Enter') doSave(); else onEscape(e); };
    aiBtn.onkeydown = onEscape;
    // While the assist runs its button is disabled and focus falls to the page, so Escape is also
    // caught at the document (busy only): restore-or-close, exactly like the field.
    const onDocKey = (e) => { if (e.key === 'Escape' && aiRequest) onEscape(e); };
    document.addEventListener('keydown', onDocKey);
    overlay.onclick = (e) => { if (e.target === overlay) close(); };
}
