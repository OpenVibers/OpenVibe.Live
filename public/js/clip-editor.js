// The shell loads this feature when an edit survives navigation. A per-clip Web
// Lock covers the journal check, dispatch and receipt, including between tabs.
const clipEdits = (() => {
    const prefix = 'ov.clip-edit.';
    const day = 86400000;
    const timers = new Map();
    const notices = new Map();
    const observed = new Set();
    const drafts = new Map();
    const key = (actor, id) => prefix + actor + '.' + id;
    const read = k => JSON.parse(localStorage.getItem(k) || 'null');
    const write = r => localStorage.setItem(key(r.actor, r.id), JSON.stringify(r));
    const session = () => ({ actor: currentUser?.id, token: getStoredAuthToken() });
    // The edit belongs to an account, not to one token: a refresh of the same account's token keeps
    // it (renew picks the new token up), and verify proves the token is that account's before any use.
    const active = s => !!s.actor && currentUser?.id === s.actor && !!getStoredAuthToken();
    const renew = s => { if (!active(s)) return false; s.token = getStoredAuthToken(); return true; };
    const busy = r => r && (r.state === 'waiting' || r.state === 'sent');
    const lock = (id, fn) => navigator.locks.request(prefix + id, fn);
    const unavailable = () => toast('Could not store the clip edit. Try again.', 'error');

    function request(s, path, options = {}) {
        if (!active(s)) throw new Error('The signed-in account changed');
        return api(path, { ...options, _retried: true, credentials: 'omit', signal: AbortSignal.timeout(20000),
            headers: { 'X-Clip-Actor': String(s.actor), Authorization: 'Bearer ' + s.token, ...options.headers } });
    }

    // True once the stored token is proven to be the initiating account's; false for another
    // account's. A token refreshed while the check ran is checked again, never taken as a refusal.
    let verified;
    async function verify(s) {
        for (let tries = 0; tries < 3; tries++) {
            if (!renew(s)) return false;
            const token = s.token;
            if (verified?.actor === s.actor && verified.token === token) return true;
            const { user } = await request(s, '/auth/me');
            if (user?.id !== s.actor || !active(s)) return false;
            if (getStoredAuthToken() === token) { verified = { actor: s.actor, token }; s.token = token; return true; }
        }
        throw new Error('The sign-in changed during the check');
    }

    function restoreFocus(opener) {
        // An editor still open in this document takes the focus back before the page behind it.
        const editor = [...openClipEditors.values()].reverse().find(e => e.overlay.isConnected);
        const field = editor && (editor.overlay.querySelector('input[type=text]') || editor.overlay.querySelector('button'));
        if (field) { field.focus({ preventScroll: true }); if (document.activeElement === field) return; }
        if (opener?.isConnected && opener !== document.body) {
            opener.focus({ preventScroll: true });
            if (document.activeElement === opener) return;
        }
        const main = document.getElementById('app');
        if (main) { main.tabIndex = -1; main.focus({ preventScroll: true }); }
    }

    function clearNotice(k) {
        clearTimeout(timers.get(k));
        timers.delete(k);
        const notice = notices.get(k);
        if (!notice) return;
        const focused = notice.el.contains(document.activeElement);
        notice.el.remove();
        notices.delete(k);
        fitClipUndo();
        if (focused) restoreFocus(notice.opener);
    }

    function later(k, fn, ms) {
        clearTimeout(timers.get(k));
        timers.set(k, setTimeout(() => fn().catch(unavailable), ms));
    }

    function waiting(s, r, opener) {
        const k = key(r.actor, r.id);
        if (!notices.has(k)) {
            const el = document.createElement('div');
            el.className = 'toast info clip-undo';
            el.style.animation = 'none';
            el.setAttribute('role', 'status');
            const message = document.createElement('span');
            message.textContent = 'Clip queued for deletion';
            const undo = document.createElement('button');
            undo.type = 'button';
            undo.className = 'btn btn-small';
            undo.textContent = 'Undo';
            undo.style.cssText = 'min-width:44px;min-height:44px';
            // Whoever is signed in now cancels, once verified as the initiating account:
            // a refreshed token for the same account keeps Undo working, another account never can.
            undo.onclick = () => lock(r.id, async () => {
                const now = session();
                if (now.actor !== r.actor || !await verify(now)) return;
                const row = read(k);
                if (!active(now) || row?.op !== r.op || row.state !== 'waiting') return;
                localStorage.removeItem(k);
                drafts.delete(k);
                clearNotice(k);
                toast('Clip kept', 'success');
            }).catch(unavailable);
            el.append(message, undo);
            document.getElementById('toast-container').appendChild(el);
            notices.set(k, { el, opener });
            // An editor of this clip (another tab queued the deletion, or its load is still
            // running) would cover Undo and could not save anyway.
            openClipEditors.get(r.id)?.close();
            // An editor of another clip stays, below Undo and clear of it.
            fitClipUndo();
            if (opener || document.activeElement === document.body) undo.focus({ preventScroll: true });
        }
        later(k, () => resumeOne(k), Math.max(0, r.until - Date.now()));
    }

    // An outcome goes to the account that made the edit, signed in now with whatever token it
    // holds (a refresh replaces the one the edit was sent with), once that token is verified as
    // the account. Another account never sees it: that account's return delivers it then.
    async function display(r) {
        const k = key(r.actor, r.id);
        const s = session();
        if (s.actor !== r.actor) return;
        let ok = false, failed = false;
        try { ok = await verify(s); } catch { failed = true; }
        if (!ok) {
            // A check that could not finish, or a token refreshed while it ran, is asked again.
            if (session().actor === r.actor && (failed || session().token !== s.token)) later(k, () => resumeOne(k), 1500);
            return;
        }
        if (!observed.has(r.op)) {
            observed.add(r.op);
            if (r.state === 'deleted') {
                document.dispatchEvent(new CustomEvent('ov-clip-delete', { detail: { id: r.id, actor: r.actor, state: r.state } }));
            }
            const draft = drafts.get(k);
            drafts.delete(k);
            if (draft?.op === r.op && r.state === 'failed' && r.status === 403 && draft.url === location.href) {
                showClipEditor(r.id, s, draft.opener, draft).catch(unavailable);
            }
        }
        if (!r.announced && !document.hidden) {
            if (r.job) window.OVClipJobs.follow(r.id, r.job, trimHandlers, 'trim', r.actor);
            toast(r.message, r.state === 'failed' ? 'error' : 'success');
            write({ ...r, announced: true });
        }
    }

    const trimHandlers = {
        onReady: () => toast('Clip trimmed & saved!', 'success'),
        onFailed: msg => toast('The trimmed clip could not be cut: ' + msg, 'error'),
        onRetry: job => toast(`Still working on your clip (attempt ${job.attempts + 1} of ${job.max_attempts})…`, 'info'),
    };

    async function finish(r, status, data = {}) {
        const ok = status >= 200 && status < 300;
        r.state = ok ? (r.kind === 'delete' ? 'deleted' : 'saved') : 'failed';
        r.status = status;
        r.job = ok && data.job_id || null;
        if (ok) r.message = r.state === 'deleted' ? 'Clip deleted' : (r.job ? 'Saving your trimmed clip…' : 'Clip saved!');
        else if (status === 404 || !status || status >= 500) r.message = r.kind === 'delete'
            ? 'Deletion could not be confirmed.' : 'The clip save could not be confirmed.';
        else r.message = data.error || 'The clip edit was refused.';
        write(r);
        await display(r);
        return ok;
    }

    async function send(s, r, body) {
        const k = key(r.actor, r.id);
        r.state = 'sent';
        r.sent = Date.now();
        write(r);
        clearNotice(k);
        const method = { delete: 'DELETE', trim: 'POST', title: 'PUT' }[r.kind];
        const suffix = r.kind === 'delete' ? '' : '/' + r.kind;
        try {
            const data = await request(s, '/clips/' + r.id + suffix, { method, body, keepalive: true, headers: { 'X-Clip-Operation': r.op } });
            const confirmed = r.kind === 'trim' ? Number(data.id) === r.id
                : data.message === (r.kind === 'delete' ? 'Clip deleted' : 'Clip title updated');
            if (confirmed) return await finish(r, 200, data);
        } catch (err) {
            if (err.status && err.status < 500 && err.data?.code !== 'clip_edit_submitted') {
                return finish(r, err.status, err.data);
            }
        }
        // A broken response, including a transport retry of the same operation,
        // is ambiguous. Read the receipt without sending another mutation.
        if (active(s)) toast('No answer yet. Checking the clip edit.', 'info');
        later(k, () => resumeOne(k), 1000);
        return false;
    }

    async function resumeOne(k) {
        const s = session();
        if (!active(s) || !k.startsWith(prefix + s.actor + '.')) { clearNotice(k); return; }
        if (notices.has(k) && read(k)?.state !== 'waiting') clearNotice(k);
        const id = Number(k.split('.').pop());
        await lock(id, async () => {
            const r = read(k);
            if (!renew(s) || !r || r.actor !== s.actor) { drafts.delete(k); clearNotice(k); return; }
            if (r.announced && Date.now() - r.at >= day) {
                localStorage.removeItem(k);
                clearNotice(k);
                return;
            }
            if (r.state === 'waiting') {
                let ok;
                // A check that could not finish keeps Undo and asks again; only another account drops it.
                try { ok = await verify(s); } catch { later(k, () => resumeOne(k), 1500); return; }
                if (!ok) { clearNotice(k); return; }
                if (Date.now() < r.until) waiting(s, r);
                else await send(s, r);
                return;
            }
            clearNotice(k);
            if (r.state !== 'sent') { await display(r); return; }
            // A destroyed page releases its browser lock while Live can still be
            // writing. A missing receipt during handoff is not a clip 404.
            let receipt;
            try { receipt = await request(s, '/clips/' + id + '/edits/' + r.op); } catch { /* retry the read */ }
            if (receipt?.status && active(s)) await finish(r, receipt.status, receipt);
            else if (Date.now() - r.sent > 120000) await finish(r, 0);
            else later(k, () => resumeOne(k), 1500);
        });
    }

    function resume() {
        window.OVClipJobs?.resume(null, { trim: trimHandlers }, 'trim');
        for (const k of notices.keys()) if (!k.startsWith(prefix + currentUser?.id + '.')) clearNotice(k);
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k?.startsWith(prefix)) resumeOne(k).catch(unavailable);
        }
    }

    async function begin(s, id, kind, body, previous, onWaiting) {
        if (!renew(s)) return false;
        if (busy(read(key(s.actor, id)))) { toast('This clip already has an edit in progress.', 'info'); return false; }
        return lock(id, async () => {
            const old = read(key(s.actor, id));
            if (!await verify(s)) return false;
            for (const k of Object.keys(localStorage)) {
                if (k.startsWith(prefix) && k.endsWith('.' + id) && k !== key(s.actor, id)) {
                    const other = read(k);
                    if (busy(other) && Date.now() - other.at < day) return false;
                }
            }
            if (busy(old) || old?.state === 'deleted' || old?.op !== previous) {
                toast('This clip has another edit. Reopen it to see its current state.', 'info');
                return false;
            }
            const r = { id, kind, actor: s.actor, op: crypto.randomUUID(), at: Date.now() };
            if (!onWaiting) return send(s, r, body);
            Object.assign(r, { state: 'waiting', until: r.at + 5000 });
            write(r);
            const draft = onWaiting();
            drafts.set(key(s.actor, id), { ...draft, op: r.op, url: location.href });
            waiting(s, r, draft.opener);
            return true;
        });
    }

    window.addEventListener('pagehide', () => drafts.clear());
    window.addEventListener('popstate', () => drafts.clear());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) resume(); });
    window.addEventListener('openvibe-auth-changed', () => {
        for (const k of drafts.keys()) if (!k.startsWith(prefix + currentUser?.id + '.')) drafts.delete(k);
        for (const k of notices.keys()) if (!k.startsWith(prefix + currentUser?.id + '.')) clearNotice(k);
    });
    window.addEventListener('storage', e => {
        if (e.key?.startsWith(prefix)) resumeOne(e.key).catch(unavailable);
    });
    return { active, renew, request, begin, resume, busy, restoreFocus,
        record: (s, id) => read(key(s.actor, id)) };
})();

// One editor per clip in this document.
const openClipEditors = new Map();

// A pending Undo sits in the toast container. While one is there the container rises above
// every clip editor (z-index 10000), and an editor it would overlap moves down clear of it:
// opening any clip, here or in another tab, never covers Undo.
function fitClipUndo() {
    const box = document.getElementById('toast-container');
    if (!box) return;
    if (!fitClipUndo.watching && typeof ResizeObserver === 'function') {
        fitClipUndo.watching = true;
        new ResizeObserver(() => fitClipUndo()).observe(box);
        window.addEventListener('resize', () => fitClipUndo());
    }
    const pending = !!box.querySelector('.clip-undo');
    box.style.zIndex = pending ? '10001' : '';
    const area = box.getBoundingClientRect();
    for (const { overlay } of openClipEditors.values()) {
        if (!overlay.isConnected) continue;   // still loading: fitted when it mounts
        overlay.dataset.padTop ??= overlay.style.paddingTop;
        overlay.style.paddingTop = overlay.dataset.padTop;
        const modal = overlay.firstElementChild;
        if (!pending || !modal) continue;
        const m = modal.getBoundingClientRect();
        if (area.left < m.right && area.right > m.left) overlay.style.paddingTop = Math.ceil(area.bottom + 8) + 'px';
    }
}

// A pending Undo the person is on keeps the focus when an editor opens.
const clipUndoFocused = () => !!document.activeElement?.closest?.('.clip-undo');

// `here` says whether the visitor is still on the route the editor was asked for on
// (clipEditorRoute, captured before any load): leaving it during a load opens nothing there.
async function showClipEditor(clipId, session, opener, draft, here = clipEditorRoute()) {
    if (!Number.isSafeInteger(clipId) || clipId <= 0 || openClipEditors.has(clipId) || !clipEdits.renew(session)) return;
    const previous = clipEdits.record(session, clipId);
    if (clipEdits.busy(previous) || previous?.state === 'deleted') { clipEdits.resume(); return; }
    const overlay = document.createElement('div');
    const entry = { overlay, close };
    openClipEditors.set(clipId, entry);
    function close() {
        overlay.querySelector('video')?.pause();
        const focused = overlay.contains(document.activeElement);
        overlay.remove();
        if (openClipEditors.get(clipId) === entry) openClipEditors.delete(clipId);
        window.removeEventListener('openvibe-auth-changed', checkAccount);
        window.removeEventListener('pagehide', close);
        window.removeEventListener('popstate', close);
        if (focused) clipEdits.restoreFocus(opener);
        return opener;
    }
    // A refreshed token for the same account keeps the editor and its draft; another account closes it.
    function checkAccount() { if (!clipEdits.active(session)) close(); }
    async function submit(kind, body, button) {
        if (button.disabled || !overlay.isConnected) return;
        if (!clipEdits.renew(session)) { close(); return; }
        const label = button.querySelector('span');
        const original = label.textContent;
        label.textContent = kind === 'delete' ? 'Deleting…' : 'Saving…';
        const buttons = [...overlay.querySelectorAll('button')].filter(b => !b.id.endsWith('-skip'));
        buttons.forEach(b => { b.disabled = true; });
        try {
            if (await clipEdits.begin(session, clipId, kind, body, edit.previous, kind === 'delete' ? suspend : null)) {
                if (overlay.isConnected) close();
            } else if (overlay.isConnected && clipEdits.active(session)) {
                const last = clipEdits.record(session, clipId);
                if (last?.state === 'failed') edit.previous = last.op;
            }
        } catch {
            toast('Could not store the clip edit. Try again.', 'error');
        } finally {
            label.textContent = original;
            buttons.forEach(b => { b.disabled = false; });
            if (overlay.isConnected) button.focus();
        }
    }
    function suspend() {
        const title = overlay.querySelector('#clip-trim-title').value;
        const start = overlay.querySelector('#clip-trim-start').value;
        const end = overlay.querySelector('#clip-trim-end').value;
        close();
        return { opener, title, start, end };
    }
    const edit = { overlay, close, submit, previous: previous?.op };
    window.addEventListener('openvibe-auth-changed', checkAccount);
    window.addEventListener('pagehide', close);
    window.addEventListener('popstate', close);
    // Still this editor, for this account, on the route it was asked for on (Back closes it).
    const current = () => openClipEditors.get(clipId) === entry && clipEdits.active(session) && here();
    try {
        const { clip } = await clipEdits.request(session, '/clips/' + clipId);
        // The visitor left while this loaded: nothing opens on the page they are reading now, its
        // fullscreen stays, and the focus (a queued Undo's included) stays where it is.
        if (!current()) { close(); return; }
        // Another tab may have queued an edit while this one loaded: never mount over its
        // Undo or take the focus from it. Show that edit's state instead.
        const latest = clipEdits.record(session, clipId);
        if (clipEdits.busy(latest) || latest?.state === 'deleted') { close(); clipEdits.resume(); return; }
        if (document.fullscreenElement) {
            await document.exitFullscreen().catch(() => {});
            if (!current()) { close(); return; }
        }
        if (clip?.file_path && clip.vod_id && clip.duration_seconds > 0) {
            _buildClipTrimModal(clipId, Number(clip.duration_seconds), clip.title || '', clip.can_delete === true, edit);
            if (draft) {
                overlay.querySelector('#clip-trim-title').value = draft.title;
                for (const field of ['end', 'start']) {
                    const range = overlay.querySelector('#clip-trim-' + field);
                    range.value = draft[field];
                    range.dispatchEvent(new Event('input'));
                }
            }
        } else {
            overlay.id = 'clip-title-overlay';
            overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.7);z-index:10000;display:flex;align-items:center;justify-content:center';
            _buildClipTitleModal(overlay, edit);
        }
        fitClipUndo();
    } catch (err) {
        const shown = current();
        close();
        if (shown) toast(err.message || 'Could not open the clip', 'error');
    }
}

function _buildClipTitleModal(overlay, edit) {
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg-card);border:1px solid var(--border, #333);border-radius:12px;padding:24px;max-width:400px;width:90%;text-align:center;';
    modal.innerHTML = `
        <h3 style="margin:0 0 8px 0"><i class="fa-solid fa-scissors"></i> Name Your Clip</h3>
        <p style="margin:0 0 16px 0;opacity:0.7;font-size:0.9rem">Say what happened, or skip it and the AI names it from what was said and shown.</p>
        <input type="text" id="live-clip-title-input" class="form-input" placeholder="What happened?" aria-label="Clip name"
               maxlength="200" style="width:100%;box-sizing:border-box;margin-bottom:16px;font-size:1rem;padding:10px 12px">
        <div style="display:flex;gap:8px;justify-content:center">
            <button id="live-clip-title-save" class="btn btn-primary" style="flex:1">
                <i class="fa-solid fa-check"></i> <span>Save Title</span>
            </button>
            <button id="live-clip-title-skip" class="btn" style="flex:0.6;opacity:0.7">
                Skip
            </button>
        </div>
    `;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    const input = modal.querySelector('#live-clip-title-input');
    if (!clipUndoFocused()) input.focus();

    const save = modal.querySelector('#live-clip-title-save');
    const skip = () => { edit.close(); toast('Skipped: the AI will name it', 'info'); };
    save.onclick = () => {
        const title = input.value.trim();
        return title ? edit.submit('title', { title }, save) : skip();
    };
    modal.querySelector('#live-clip-title-skip').onclick = skip;
    input.onkeydown = e => { if (e.key === 'Enter' && !e.repeat) save.onclick(); if (e.key === 'Escape') skip(); };
    overlay.onclick = e => { if (e.target === overlay) skip(); };
}

function _buildClipTrimModal(clipId, dur, defaultTitle, canDelete, edit) {
    const fmt = (s) => {
        s = Math.max(0, s);
        const m = Math.floor(s / 60);
        const sec = (s % 60).toFixed(1).padStart(4, '0');
        return `${m}:${sec}`;
    };

    let startT = 0, endT = dur;

    const { overlay } = edit;
    overlay.id = 'clip-trim-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.78);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;';
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg-card);border:1px solid var(--border,#333);border-radius:14px;padding:clamp(12px,3vw,22px);max-width:600px;width:100%;box-sizing:border-box;max-height:min(92vh,100%);overflow:auto;';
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
        <div style="display:flex;gap:4px;justify-content:flex-end;flex-wrap:wrap">
            ${canDelete ? '<button type="button" id="clip-trim-delete" class="btn btn-small btn-outline" style="margin-inline-end:auto;min-height:44px;padding-inline:8px;color:var(--danger-text,var(--text))"><i data-ov-icon="trash" aria-hidden="true"></i> <span>Delete</span></button>' : ''}
            <button id="clip-trim-skip" class="btn btn-small" style="opacity:0.7">Skip</button>
            <button id="clip-trim-save" class="btn btn-small btn-primary" style="min-height:44px;padding-inline:8px"><span>Save Clip</span></button>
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

    const doSave = () => edit.submit('trim', { start: startT, end: endT, title: titleInput.value.trim() }, saveBtn);
    if (deleteBtn) deleteBtn.onclick = () => edit.submit('delete', null, deleteBtn);
    saveBtn.onclick = doSave;
    skipBtn.onclick = edit.close;
    overlay.addEventListener('keydown', e => { if (e.key === 'Enter' && e.repeat) e.preventDefault(); });
    titleInput.onkeydown = e => { if (e.key === 'Enter' && !e.repeat) doSave(); if (e.key === 'Escape') edit.close(); };
    overlay.onclick = e => { if (e.target === overlay) edit.close(); };
    if (!clipUndoFocused()) titleInput.focus();
}
