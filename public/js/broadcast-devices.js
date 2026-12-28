'use strict';
/* ─────────────────────────────────────────────────────────────────
   broadcast-devices.js — Camera/microphone enumeration,
   permission requests, and device-selection sync helpers.
   ─────────────────────────────────────────────────────────────── */

/* ── Device Enumeration ──────────────────────────────────────── */
/**
 * Refresh all device lists without requesting new permissions.
 * Useful after the user plugs in a new device or changes system defaults.
 * Call after navigator.mediaDevices.enumerateDevices() via the refresh button.
 */
async function refreshDeviceLists() {
    try {
        // Try to get labels — if we already have permission, this will work without prompting.
        // If we don't have permission, we'll get unlabeled devices but still refresh the lists.
        const devices = await navigator.mediaDevices.enumerateDevices();
        _populateCreateDeviceDropdowns(devices);
        // Also refresh the settings panel selects
        const camSelect = document.getElementById('bc-forceCamera');
        const audioSelect = document.getElementById('bc-forceAudio');
        if (camSelect) {
            const prev = camSelect.value;
            camSelect.innerHTML = '<option value="default">Automatic</option>';
            devices.filter(d => d.kind === 'videoinput').forEach(d => {
                const opt = document.createElement('option');
                opt.value = d.deviceId;
                opt.textContent = d.label || `Camera ${d.deviceId.slice(0, 8)}`;
                camSelect.appendChild(opt);
            });
            _setSelectValueIfPresent(camSelect, prev);
        }
        _bcFillMicSelect(audioSelect, devices);
        // Refresh screen share device selects too
        _bcFillMicSelect(document.getElementById('bc-ws-screen-mic-select'), devices);
        const screenCamSelect = document.getElementById('bc-ws-screen-cam-select');
        if (screenCamSelect) {
            const prev = screenCamSelect.value;
            screenCamSelect.innerHTML = '<option value="default">Default Camera</option>';
            devices.filter(d => d.kind === 'videoinput').forEach(d => {
                const opt = document.createElement('option');
                opt.value = d.deviceId;
                opt.textContent = d.label || `Camera ${d.deviceId.slice(0, 8)}`;
                screenCamSelect.appendChild(opt);
            });
            _setSelectValueIfPresent(screenCamSelect, prev);
        }
        if (typeof toast === 'function') toast('Device list refreshed', 'success');
    } catch (err) {
        console.warn('[Broadcast] refreshDeviceLists failed:', err.message);
        if (typeof toast === 'function') toast('Could not refresh devices: ' + err.message, 'error');
    }
}

async function populateDeviceLists() {
    try {
        // Try to get a temp stream for permission/label enumeration.
        // On Android, combined audio+video can fail — fall back to separate requests.
        // Skip getUserMedia if we already have labels (permissions already granted) to
        // avoid racing with startMediaCapture() which is called right after this.
        let tempStream = null;
        const preDevices = await navigator.mediaDevices.enumerateDevices();
        const alreadyHaveLabels = preDevices.some(d => d.label);
        if (!alreadyHaveLabels) {
            // Ask for camera and mic SEPARATELY, each behind its own explainer, instead of
            // firing one combined {audio,video} prompt with no warning. A combined request
            // is also all-or-nothing: denying the camera used to cost the microphone too,
            // which left the streamer with no audio and no clue why.
            if (window.bcMediaSetup) {
                await window.bcMediaSetup.request('mic').catch(() => null);
                await window.bcMediaSetup.request('camera').catch(() => null);
            } else {
                try {
                    tempStream = await _getUserMediaWithTimeout({ audio: _bcSoundWishes(), video: true }, 8000);
                } catch {
                    // Separate fallback for Android
                    try {
                        tempStream = new MediaStream();
                        const vs = await _getUserMediaWithTimeout({ video: true }, 6000).catch(() => null);
                        const as = await _getUserMediaWithTimeout({ audio: _bcSoundWishes() }, 6000).catch(() => null);
                        if (vs) vs.getTracks().forEach(t => tempStream.addTrack(t));
                        if (as) as.getTracks().forEach(t => tempStream.addTrack(t));
                    } catch {}
                }
            }
        }
        const devices = await navigator.mediaDevices.enumerateDevices();
        const camSelect = document.getElementById('bc-forceCamera');
        const audioSelect = document.getElementById('bc-forceAudio');
        if (!camSelect || !audioSelect) return;
        camSelect.innerHTML = '<option value="default">Automatic</option>';
        audioSelect.innerHTML = '<option value="default">Automatic</option>';
        devices.forEach(d => {
            const opt = document.createElement('option');
            opt.value = d.deviceId;
            // An empty label means we hold no permission for that KIND yet — the entry is
            // a placeholder whose deviceId is blank, so selecting it captures the OS
            // default. Re-run this after a grant rather than trying to relabel in place.
            opt.textContent = d.label || `Device ${(d.deviceId || '').slice(0, 8) || 'unavailable'}`;
            if (d.kind === 'videoinput') camSelect.appendChild(opt);
            if (d.kind === 'audioinput') audioSelect.appendChild(opt.cloneNode(true));
        });
        const preferredCamera = broadcastState.settings.forceCamera || localStorage.getItem('bc-last-camera') || 'default';
        _syncCameraSelectionUI(preferredCamera, { persist: false });
        _syncAudioSelectionUI(broadcastState.settings.forceAudio || 'default', { persist: false });
        if (tempStream) tempStream.getTracks().forEach(t => t.stop());
    } catch (err) { console.warn('Could not enumerate devices:', err.message); }
}

function _getPreferredCameraId() {
    return broadcastState.settings.forceCamera || localStorage.getItem('bc-last-camera') || 'default';
}

function _setSelectValueIfPresent(select, value) {
    if (!select) return;
    const normalized = value || 'default';
    const hasExact = Array.from(select.options || []).some(opt => opt.value === normalized);
    select.value = hasExact ? normalized : 'default';
    if (select.id === 'bc-create-audio' || select.id === 'bc-create-camera') _bcSyncPicks();
}

function _syncCameraSelectionUI(cameraId, { persist = true } = {}) {
    const normalized = cameraId || 'default';
    // The camera chosen on each side is remembered too, so Flip and the Front / Back buttons go back to it.
    if (persist && normalized !== 'default') {
        try {
            const sel = document.getElementById('bc-create-camera');
            const opt = sel && Array.from(sel.options).find((o) => o.value === normalized);
            const facing = opt && (opt.dataset.facing || 'usb');
            if (facing) localStorage.setItem(`bc-last-camera-${facing}`, normalized);
        } catch { /* */ }
    }
    const goLiveSelect = document.getElementById('bc-create-camera');
    const changed = !!goLiveSelect && goLiveSelect.value !== normalized;
    _setSelectValueIfPresent(document.getElementById('bc-forceCamera'), normalized);
    _setSelectValueIfPresent(goLiveSelect, normalized);
    _setSelectValueIfPresent(document.getElementById('bc-screen-camera'), normalized);
    broadcastState.settings.forceCamera = normalized;
    _bcRenderCameraChooser();
    // Tell the page, as a person's own pick from the list does: the camera settings (its side, its lens) are saved and
    // the preview switches now, not at the next check (Back used to keep the front camera's side, 11-12).
    if (changed && goLiveSelect.value === normalized) goLiveSelect.dispatchEvent(new Event('change', { bubbles: true }));
    if (persist) {
        saveBroadcastSettings();
        try { localStorage.setItem('bc-last-camera', normalized); } catch {}
        // If currently streaming (non-screen-share), switch the live camera track
        const ss = getActiveStreamState();
        if (ss && ss.localStream && !broadcastState.settings.screenShare) {
            // Queued inside _switchActiveCamera when a switch is already running (the latest pick wins).
            _switchActiveCamera(normalized).catch(err => {
                console.warn('[Broadcast] Live camera switch failed:', err.message);
            });
        }
    }
}

let _switchingAudio = false;
function _syncAudioSelectionUI(audioId, { persist = true } = {}) {
    const normalized = audioId || 'default';
    _setSelectValueIfPresent(document.getElementById('bc-forceAudio'), normalized);
    _setSelectValueIfPresent(document.getElementById('bc-create-audio'), normalized);
    _setSelectValueIfPresent(document.getElementById('bc-screen-audio'), normalized);
    broadcastState.settings.forceAudio = normalized;
    if (persist) {
        saveBroadcastSettings();
        try { localStorage.setItem('bc-last-audio', normalized); } catch {}
        const ss = getActiveStreamState();
        const streamId = broadcastState.activeStreamId;
        if (ss && ss.localStream && streamId && !_switchingAudio) {
            _switchingAudio = true;
            if (broadcastState.settings.screenShare) {
                // During screen share: rebuild the audio mix with the new mic instead of blocking
                _rebuildScreenShareAudio(normalized, streamId).catch(err => {
                    console.warn('[Broadcast] Screen share audio rebuild failed:', err.message);
                    toast('Could not switch mic during screen share: ' + err.message, 'error');
                }).finally(() => { _switchingAudio = false; });
            } else {
                // Normal camera mode: replace the live audio track
                _switchActiveAudio(normalized).catch(err => {
                    console.warn('[Broadcast] Live audio switch failed:', err.message);
                    toast('Could not switch mic: ' + err.message, 'error');
                }).finally(() => { _switchingAudio = false; });
            }
        }
    }
}

function _describeCameraRole(device, index = 0) {
    const label = String(device?.label || '').toLowerCase();
    if (label.includes('back') || label.includes('rear') || label.includes('environment') || label.includes('world')) {
        return { icon: 'fa-solid fa-camera', title: 'Rear Camera', detail: 'Best for outward-facing mobile video.' };
    }
    if (label.includes('front') || label.includes('user') || label.includes('face') || label.includes('facetime')) {
        return { icon: 'fa-solid fa-user', title: 'Front Camera', detail: 'Best for selfie-style streaming.' };
    }
    if (label.includes('external') || label.includes('usb') || label.includes('webcam') || label.includes('obs')) {
        return { icon: 'fa-solid fa-video', title: 'External Camera', detail: 'Detected as an external or USB camera.' };
    }
    return { icon: 'fa-solid fa-camera-retro', title: `Camera ${index + 1}`, detail: 'Available video input device.' };
}

function _getCameraFacingHint(device) {
    const label = String(device?.label || '').toLowerCase();
    if (label.includes('back') || label.includes('rear') || label.includes('environment') || label.includes('world')) return 'environment';
    if (label.includes('front') || label.includes('user') || label.includes('face') || label.includes('facetime')) return 'user';
    return null;
}

/**
 * The cameras as people know them (owner, 2026-10-27: "camera 1, facing front … unformatted camera names is trash").
 * A phone's cameras are named by side: "Front camera" / "Back camera", and when a side has more than one, by lens:
 * an iPhone names its lenses ("Back Ultra Wide Camera" → lens "Ultra wide", and the plain one is then "Wide"); Android
 * only numbers them ("camera 0, facing back" is the main one, the list comes in no useful order) → "Main", "Lens 2"…
 * A computer's camera keeps its name without the USB ids ("HD Pro Webcam C920 (046d:082d)" → "HD Pro Webcam C920").
 * Entries with the same label are one camera (some phones list a logical camera twice).
 * Returns [{ deviceId, label, name, lens, facing: 'user'|'environment'|null, side: 1-based index on its side, sides }].
 */
const _BC_LENSES = [[/ultra\s*wide/i, 'Ultra wide', 1], [/tele(photo)?/i, 'Telephoto', 2], [/dual\s*wide/i, 'Dual wide', 3], [/dual/i, 'Dual', 4], [/triple/i, 'Triple', 5]];
function _bcCameraChoices(devices) {
    const seen = new Set();
    const list = [];
    for (const d of devices || []) {
        if (d.kind && d.kind !== 'videoinput') continue;
        const key = d.label || d.deviceId;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const num = /camera2?\s*(\d+)/i.exec(d.label || '');
        const lens = _BC_LENSES.find(([re]) => re.test(d.label || ''));
        list.push({ deviceId: d.deviceId, label: d.label || '', facing: _getCameraFacingHint(d), order: num ? Number(num[1]) : 1000 + list.length,
            lensName: lens ? lens[1] : null, lensRank: lens ? lens[2] : 0 });
    }
    const sides = { user: list.filter((c) => c.facing === 'user'), environment: list.filter((c) => c.facing === 'environment') };
    for (const side of Object.values(sides)) side.sort((a, b) => a.lensRank - b.lensRank || a.order - b.order);
    let other = 0;
    for (const c of list) {
        if (c.facing) {
            const mine = sides[c.facing];
            c.side = mine.indexOf(c) + 1;
            c.sides = mine.length;
            const base = c.facing === 'user' ? 'Front camera' : 'Back camera';
            const named = mine.some((x) => x.lensName);
            c.lens = c.lensName || (c.side === 1 ? (named ? 'Wide' : 'Main') : `Lens ${c.side}`);
            c.name = c.side === 1 ? base : c.lensName ? `${base} (${c.lensName.toLowerCase()})` : `${base} ${c.side}`;
        } else {
            other += 1;
            const clean = c.label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').trim();
            c.name = clean || `Camera ${other}`;
            c.lens = c.name;
        }
        delete c.lensName; delete c.lensRank;
    }
    // Front cameras first, then back, then the rest, each side in the phone's order.
    const rank = (c) => (c.facing === 'user' ? 0 : c.facing === 'environment' ? 1 : 2);
    return list.sort((a, b) => rank(a) - rank(b) || (a.side || 0) - (b.side || 0) || a.order - b.order);
}

/**
 * The microphones by name: the system default first ("Default", or "Default · Blue Yeti" when the browser says which),
 * then each one once, without USB ids. Chrome lists the default and Windows' "Communications" device as entries of
 * their own that repeat a real microphone: the default becomes the first choice, Communications is left out.
 */
function _bcMicChoices(devices) {
    const clean = (label) => String(label || '').replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)/gi, '').trim();
    const mics = (devices || []).filter((d) => d.kind === 'audioinput');
    const def = mics.find((d) => d.deviceId === 'default');
    const defOf = def && /^default\s+-\s+(.+)$/i.exec(clean(def.label));
    const out = [{ deviceId: 'default', name: defOf ? `Default · ${defOf[1]}` : 'Default' }];
    const seen = new Set();
    for (const d of mics) {
        if (d.deviceId === 'default' || d.deviceId === 'communications') continue;
        const name = clean(d.label) || `Microphone ${out.length}`;
        if (!d.deviceId || seen.has(name)) continue;
        seen.add(name);
        out.push({ deviceId: d.deviceId, name });
    }
    return out;
}

/** Fills a microphone select with _bcMicChoices, keeping its choice. */
function _bcFillMicSelect(select, devices) {
    if (!select) return;
    const prev = select.value;
    select.replaceChildren(...(_bcMicChoices(devices).map((m) => {
        const opt = document.createElement('option');
        opt.value = m.deviceId;
        opt.textContent = m.name;
        return opt;
    })));
    _setSelectValueIfPresent(select, prev);
}

/** The setup card's rows show their select's choice ([data-pick-for] → the select's id). */
function _bcSyncPicks() {
    document.querySelectorAll('[data-pick-for]').forEach((el) => {
        const sel = document.getElementById(el.dataset.pickFor);
        const opt = sel && sel.selectedOptions && sel.selectedOptions[0];
        // "your camera" (data-pick-default) until a device is chosen by name: "Picture from Default" said nothing.
        el.textContent = opt && opt.value !== 'default' ? opt.textContent : (el.dataset.pickDefault || (opt ? opt.textContent : 'Automatic'));
    });
}

/** The fix box on the go-live card: what went wrong and what to tap (the words are OVCapture's 'explain' part). */
/**
 * 12-12 (ui-note #615: after "No camera and microphone found" the card below still said "Picture from your camera,
 * Sound from your microphone"): while the camera cannot be opened, What viewers will get says that nothing is ready to
 * send yet and why; its rows wait, dimmed, until the camera comes on.
 */
function _glMarkPreflight(fix, tail = 'Press Try again above, or use a screen or an app instead.') {
    document.querySelectorAll('.bc-preflight').forEach((pre) => {
        let line = pre.querySelector('.bc-preflight-blocked');
        if (!fix) { pre.removeAttribute('data-blocked'); if (line) line.remove(); return; }
        pre.setAttribute('data-blocked', '');
        if (!line) {
            line = document.createElement('p');
            line.className = 'bc-preflight-blocked';
            line.setAttribute('role', 'status');
            const head = pre.querySelector('.bc-preflight-h');
            if (head) head.after(line); else pre.prepend(line);
        }
        line.textContent = `Nothing is ready to send yet: ${String(fix.title || 'the camera is not on').replace(/\.$/, '').toLowerCase()}. ${tail}`;
    });
}

/**
 * The fix box: what went wrong and what to tap. `box` is which one ('gl-fix' for the camera step, 'gl-golive-fix' when
 * Go Live was pressed); `actions` are buttons under the steps, each { label, primary, run } — pressing one clears the box
 * and runs it (Try again, Go live with sound only, Pick another camera …); `preflight` is how the "nothing is ready
 * to send yet" line ends, when it is not the usual "Press Try again above, or use a screen or an app instead."
 */
function _glShowFix(fix, { box: boxId = 'gl-fix', actions = [], preflight } = {}) {
    _glMarkPreflight(fix, preflight);
    const box = document.getElementById(boxId) || document.getElementById('gl-fix');
    if (!box) return false;
    if (!fix) { box.hidden = true; box.replaceChildren(); return true; }
    const title = document.createElement('p');
    title.className = 'gl-fix-title';
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-circle-info';
    icon.setAttribute('aria-hidden', 'true');
    title.append(icon, document.createTextNode(fix.title));
    const list = document.createElement('ol');
    list.className = 'gl-fix-steps';
    for (const s of fix.steps) { const li = document.createElement('li'); li.textContent = s; list.append(li); }
    const parts = [title, list];
    if (actions.length) {
        const row = document.createElement('div');
        row.className = 'gl-fix-actions';
        for (const a of actions) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = a.primary ? 'btn btn-primary' : 'btn btn-secondary';
            b.textContent = a.label;
            b.addEventListener('click', () => {
                box.hidden = true; box.replaceChildren();
                try { a.run(); } catch (e) { console.warn('[Broadcast] fix action failed:', e && e.message); }
            });
            row.append(b);
        }
        parts.push(row);
    }
    box.replaceChildren(...parts);
    box.hidden = false;
    return true;
}

/**
 * The camera before going live (owner, 2026-10-27: "rather than a drop down … tap a camera button that looks like the
 * front or back camera … remember whichever you last had selected"; then "the camera design conflicts with the
 * microphone section … total overhaul"). One row of the setup card, like the microphone's, over the go-live camera
 * select (#bc-create-camera), which stays the source of truth.
 *
 * On a phone or tablet whose cameras are on two sides (or a USB camera besides): a Front | Back switch in the row, and
 * when the chosen side has more than one lens, a Lens row under it (Wide · Ultra wide · Telephoto on an iPhone, Main ·
 * Lens 2 on Android). Elsewhere, or with one side only: the row shows the camera's name and opens the list. Picking one
 * goes through _syncCameraSelectionUI (remembered as the last camera, and as the last on its side).
 */
function _bcRenderCameraChooser() {
    const sel = document.getElementById('bc-create-camera');
    if (!sel) return;
    const group = document.getElementById('bc-ws-camera-group');
    const head = sel.closest('.bc-setup-row');
    const pickRow = sel.closest('.bc-cam-select-row');
    let box = document.getElementById('bc-cam-chooser');
    let lensRow = document.getElementById('bc-cam-lens-row');
    const options = Array.from(sel.options).filter((o) => o.value && o.value !== 'default');
    const choices = options.map((o) => ({ deviceId: o.value, name: o.textContent, lens: o.dataset.lens || o.textContent, facing: o.dataset.facing || null }));
    const phone = window.matchMedia && window.matchMedia('(max-width: 760px), (pointer: coarse)').matches;
    const groups = [['user', 'Front', 'fa-user'], ['environment', 'Back', 'fa-mountain-sun'], [null, 'USB', 'fa-video']]
        .map(([facing, label, icon]) => ({ facing, label, icon, list: choices.filter((c) => c.facing === facing) }))
        .filter((g) => g.list.length);
    // "Default" is whatever the browser picks: show (and use) a real camera instead, the front one on a phone.
    if (choices.length && !choices.some((c) => c.deviceId === sel.value)) {
        const front = choices.find((c) => c.facing === 'user');
        _syncCameraSelectionUI((phone && front ? front : choices[0]).deviceId, { persist: false });
        return;
    }
    _bcSyncPicks();
    const switcher = phone && groups.length > 1;
    if (pickRow) pickRow.hidden = switcher;
    if (box) box.hidden = !switcher;
    if (!switcher) { if (lensRow) lensRow.hidden = true; return; }
    if (!box) {
        box = document.createElement('div');
        box.id = 'bc-cam-chooser';
        box.className = 'bc-cam-sides';
        box.setAttribute('role', 'group');
        box.setAttribute('aria-label', 'Camera');
        (head || sel.parentElement).append(box);
    }
    const current = choices.find((c) => c.deviceId === sel.value) || null;
    const pick = (id) => { if (id && id !== sel.value) _syncCameraSelectionUI(id); };
    const lastOn = (facing) => { try { return localStorage.getItem(`bc-last-camera-${facing || 'usb'}`); } catch { return null; } };
    const seg = (cls, on, html, label, onClick) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = cls + (on ? ' is-on' : '');
        b.setAttribute('aria-pressed', String(on));
        if (label) b.setAttribute('aria-label', label);
        b.innerHTML = html;
        b.addEventListener('click', onClick);
        return b;
    };
    box.replaceChildren(...groups.map((g) => seg('bc-cam-side', !!current && current.facing === g.facing,
        `<i class="fa-solid ${g.icon}" aria-hidden="true"></i><span>${g.label}</span>`, null,
        () => pick((g.list.find((c) => c.deviceId === lastOn(g.facing)) || g.list[0]).deviceId))));
    const side = current ? groups.find((g) => g.facing === current.facing) : null;
    if (!side || side.list.length < 2) { if (lensRow) lensRow.hidden = true; return; }
    if (!lensRow) {
        lensRow = document.createElement('div');
        lensRow.id = 'bc-cam-lens-row';
        lensRow.className = 'bc-setup-row bc-setup-sub';
        lensRow.innerHTML = '<span class="bc-setup-label">Lens</span><div class="bc-cam-lenses" role="group" aria-label="Lens"></div>';
        (head || box).after(lensRow);
    }
    lensRow.hidden = false;
    lensRow.querySelector('.bc-cam-lenses').replaceChildren(...side.list.map((c) => {
        const b = seg('bc-cam-lens', c.deviceId === sel.value, '', c.name, () => pick(c.deviceId));
        b.textContent = c.lens;
        b.title = c.name;
        return b;
    }));
    if (group) group.classList.add('bc-cam-has-chooser');
}

async function _enumerateBroadcastVideoInputs({ ensureLabels = false } = {}) {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    let tempStream = null;
    try {
        let devices = await navigator.mediaDevices.enumerateDevices();
        const missingLabels = devices.filter(d => d.kind === 'videoinput').some(d => !d.label);
        if (ensureLabels && missingLabels && navigator.mediaDevices?.getUserMedia) {
            try {
                tempStream = await _getUserMediaWithTimeout({ video: true, audio: false }, 8000);
                devices = await navigator.mediaDevices.enumerateDevices();
            } catch (err) {
                console.warn('[Broadcast] Could not refresh camera labels:', err.message);
            }
        }
        return devices.filter(d => d.kind === 'videoinput');
    } finally {
        if (tempStream) tempStream.getTracks().forEach(t => t.stop());
    }
}

/**
 * Check if we already have media permissions (devices have labels).
 * If so, show the device selects. Otherwise show the Request Permissions button.
 */
async function populateCreateFormDevices() {
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const hasLabels = devices.some(d => d.label);
        const permReq = document.getElementById('bc-perm-request');
        const devSelects = document.getElementById('bc-device-selects');
        if (hasLabels && window._glCameraAllowed) {
            // Already have permissions — show dropdowns directly
            if (permReq) permReq.style.display = 'none';
            if (devSelects) devSelects.style.display = '';
            _populateCreateDeviceDropdowns(devices);
        } else {
            // No permissions yet — show the request button
            if (permReq) permReq.style.display = '';
            if (devSelects) devSelects.style.display = 'none';
        }
    } catch (err) { console.warn('Could not enumerate devices for create form:', err.message); }
}

/**
 * The phone studio's pinch zooms the camera itself (MediaStreamTrack `zoom`, broadcast-studio.js), and Chrome lists
 * a camera's zoom in getCapabilities() only when the request asked for it. So on a touch screen, in a browser that
 * knows the constraint, every camera request asks: `zoom: true` is a wish, not a requirement (a camera without zoom
 * still opens). Without it the pinch said "This camera cannot zoom" on phones whose camera can (owner, 2026-10-20).
 */
function _withCameraZoom(constraints) {
    const video = constraints && constraints.video;
    if (!video) return constraints;
    try {
        if (!navigator.mediaDevices.getSupportedConstraints?.().zoom) return constraints;
        if (!window.matchMedia?.('(pointer: coarse)').matches) return constraints;
    } catch { return constraints; }
    if (video === true) return { ...constraints, video: { zoom: true } };
    return 'zoom' in video ? constraints : { ...constraints, video: { ...video, zoom: true } };
}

/**
 * Helper: call getUserMedia with a timeout to avoid indefinite hangs on mobile.
 * Also handles Android-specific quirks:
 *  - Some Android devices need the previous track fully stopped before re-acquiring
 *  - OverconstrainedError gets retried with relaxed constraints
 */
function _getUserMediaWithTimeout(constraints, timeoutMs = 15000) {
    // 12-11: an app's built-in browser or an old WebView has no camera API: say so (_goLiveErrorWords has the words).
    if (!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function')) {
        return window.OVCompat ? window.OVCompat.media(constraints) : Promise.reject(Object.assign(new Error("This browser can't use a camera or microphone"), { name: 'NotSupportedError' }));
    }
    const asked = _withCameraZoom(constraints);
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => { if (settled) return false; settled = true; clearTimeout(timer); fn(value); return true; };
        // 12-13 (@savita, Android 10 / Chrome 138: 5 of 8 go-lives ended "Could not access any camera or microphone", one
        // 1 m 45 s after Go live): a request that answered after its timeout gave its camera to nobody, and every later try
        // found the camera busy until the page was reloaded. A late answer now lets its camera and mic go at once.
        const take = (stream) => { if (!finish(resolve, stream)) { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* gone */ } } };
        const fail = (err) => { finish(reject, err); };
        const timer = setTimeout(() => fail(Object.assign(new Error('Camera/mic request timed out — try tapping Allow in the browser prompt'), { name: 'TimeoutError' })), timeoutMs);
        const ask = (c) => navigator.mediaDevices.getUserMedia(c);
        ask(asked).then(take).catch(err => {
            if (settled) return;
            // A browser that throws on the zoom wish: ask again as the caller asked.
            if (asked !== constraints && err.name === 'TypeError') {
                ask(constraints).then(take).catch(fail);
                return;
            }
            // On OverconstrainedError, retry with relaxed constraints
            if (err.name === 'OverconstrainedError') {
                const relaxed = {};
                if (constraints.video) relaxed.video = typeof constraints.video === 'object' ? { facingMode: constraints.video.facingMode || 'user' } : true;
                if (constraints.audio) {
                    // Any microphone, heard the way the caller asked (never the browser's call mode in its place).
                    const { autoGainControl, echoCancellation, noiseSuppression } = constraints.audio;
                    relaxed.audio = typeof constraints.audio === 'object' ? { autoGainControl, echoCancellation, noiseSuppression } : true;
                }
                console.warn('[Broadcast] OverconstrainedError, retrying with relaxed constraints:', relaxed);
                ask(relaxed).then(take).catch(fail);
                return;
            }
            // A camera another capture has just let go of can still be busy for a moment on some phones: once more after
            // a short pause, within the same timeout (12-13).
            if (err.name === 'NotReadableError' || err.name === 'AbortError') {
                setTimeout(() => { if (!settled) ask(asked).then(take).catch(fail); }, 1200);
                return;
            }
            fail(err);
        });
    });
}

/**
 * User clicked "Allow Camera & Mic" — request permissions, then populate lists.
 * On mobile Android, requesting audio+video together can silently fail,
 * so we try combined first, then individually.
 */
// Live's own last step in the camera help: there is always the screen (OVCapture.explain's { instead }).
const GL_SCREEN_INSTEAD = 'Or go live with your screen instead: "Use a screen or an app instead" below.';
// One ask at a time (12-23): a second press while the browser is still asking (Turn on camera beside Preview, a click
// and a touch) shares the first's answer instead of opening the camera twice. The answer: true when the camera (or the
// microphone) is on, false when it is not (the card's fix box says why).
let _bcPermAsk = null;
function requestMediaPermissions() {
    if (!_bcPermAsk) _bcPermAsk = _bcAskMediaPermissions().finally(() => { _bcPermAsk = null; });
    return _bcPermAsk;
}
async function _bcAskMediaPermissions() {
    console.log('[Broadcast] requestMediaPermissions() called');
    const permReq = document.getElementById('bc-perm-request');
    const devSelects = document.getElementById('bc-device-selects');
    const btn = document.getElementById('bc-perm-btn') || permReq?.querySelector('button');
    const dbg = document.getElementById('bc-perm-debug');
    const btnOrigText = btn?.innerHTML;

    // Immediate visual feedback — if user doesn't see spinner, the function isn't reached
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Requesting access...';
    }
    const permMode = _wsState?.selectedMs?.browser_mode || _wsState?.profile?.browserMode || 'camera';
    _glShowFix(null);
    if (dbg) dbg.textContent = 'Requesting permissions...';

    // Feature detection: an in-app browser (Discord, Instagram, TikTok) or a page outside HTTPS has no camera API.
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        console.warn('[Broadcast] Camera/mic API not available');
        _glShowFix(OVCapture.explain({ name: 'NoApi' }, permMode, { instead: GL_SCREEN_INSTEAD }));
        if (btn) { btn.disabled = false; btn.innerHTML = btnOrigText; }
        return false;
    }
    let failed = false;

    try {
        // The shared capture core opens it (openvibe-shared ov-capture.js: preferred, then separately, then basic, each
        // timed); a refusal stops at once, because asking another way would only ask again.
        const mode = _wsState.selectedMs?.browser_mode || _wsState.profile?.browserMode || 'camera';
        if (dbg) dbg.textContent = 'Requesting camera + mic...';
        if (typeof _glCaptureSetup === 'function') _glCaptureSetup();
        const tempStream = await OVCapture.open({ mode, facing: window._glCamSettings?.facing || 'user', resolution: window._glCamSettings?.resolution || '720' });
        const hasVideo = tempStream.getVideoTracks().length > 0;
        const hasAudio = tempStream.getAudioTracks().length > 0;
        tempStream.getTracks().forEach(t => t.stop());
        if (mode !== 'mic_only' && !hasVideo || mode !== 'camera_only' && !hasAudio) throw new DOMException('The requested device was not available', 'NotFoundError');
        if (dbg) dbg.textContent = 'Enumerating devices...';
        const devices = await OVCapture.devices();
        _populateCreateDeviceDropdowns(devices);
        const saved = window._glCamSettings;
        const camSelect = document.getElementById('bc-create-camera');
        const micSelect = document.getElementById('bc-create-audio');

        // After permission grant, re-check what the browser actually gave us
        // and try to match to the user's saved preference. If no preference exists,
        // the browser's default selection stands.
        const savedAudio = broadcastState.settings.forceAudio || localStorage.getItem('bc-last-audio');
        if (savedAudio && savedAudio !== 'default') {
            _syncAudioSelectionUI(savedAudio, { persist: false });
        }
        const savedCamera = broadcastState.settings.forceCamera || localStorage.getItem('bc-last-camera');
        if (savedCamera && savedCamera !== 'default') {
            _syncCameraSelectionUI(savedCamera, { persist: false });
        }
        if (camSelect && saved) {
            const preferred = [...camSelect.options].find((o) => o.value === saved.lens)
                || [...camSelect.options].find((o) => o.dataset.facing === saved.facing);
            if (preferred) _syncCameraSelectionUI(preferred.value, { persist: false });
        }
        if (saved?.mic && micSelect && [...micSelect.options].some((o) => o.value === saved.mic)) _syncAudioSelectionUI(saved.mic, { persist: false });

        if (permReq) permReq.style.display = 'none';
        if (devSelects) devSelects.style.display = '';
        window._glCameraAllowed = true;
        document.getElementById('gl-preview')?.classList.add('is-allowed');
        _glPreviewSync();
        toast(permMode === 'mic_only' ? 'Your microphone is on. Press Go Live when you are ready.' : 'Your camera is on. Check how you look, then press Go Live.', 'success');
    } catch (err) {
        // The details stay in the console for us; the person reads what happened and what to tap (OVCapture.explain).
        console.warn('[Broadcast] Permission request failed:', err.name, err.message);
        if (dbg) dbg.textContent = `${err.name || 'Error'}: ${err.message}`;
        failed = true;
        _glShowFix(OVCapture.explain(err, permMode, { instead: GL_SCREEN_INSTEAD }));
        document.getElementById('gl-fix')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = failed ? '<i class="fa-solid fa-rotate-right" aria-hidden="true"></i><span id="bc-perm-btn-text">Try again</span>' : btnOrigText;
        }
    }
    return !failed;
}

function _populateCreateDeviceDropdowns(devices) {
    const camSelect = document.getElementById('bc-create-camera');
    const audioSelect = document.getElementById('bc-create-audio');
    if (camSelect) {
        camSelect.innerHTML = '<option value="default">Automatic</option>';
        for (const c of _bcCameraChoices(devices)) {
            const opt = document.createElement('option');
            opt.value = c.deviceId;
            opt.textContent = c.name;
            opt.dataset.lens = c.lens;
            if (c.facing) opt.dataset.facing = c.facing;
            camSelect.appendChild(opt);
        }
        _syncCameraSelectionUI(_getPreferredCameraId(), { persist: false });
        camSelect.onchange = () => _syncCameraSelectionUI(camSelect.value);
        _bcRenderCameraChooser();
    }
    if (audioSelect) {
        _bcFillMicSelect(audioSelect, devices);
        // Restore saved microphone selection (unified with broadcastState)
        _syncAudioSelectionUI(broadcastState.settings.forceAudio || localStorage.getItem('bc-last-audio') || 'default', { persist: false });
        audioSelect.onchange = () => _syncAudioSelectionUI(audioSelect.value);
    }

    // Also populate screen share device selects (same device lists)
    const screenAudioSelect = document.getElementById('bc-screen-audio');
    if (screenAudioSelect) {
        _bcFillMicSelect(screenAudioSelect, devices);
        // Sync from unified audio state
        _syncAudioSelectionUI(broadcastState.settings.forceAudio || 'default', { persist: false });
        screenAudioSelect.onchange = () => _syncAudioSelectionUI(screenAudioSelect.value);
    }
    const screenCamSelect = document.getElementById('bc-screen-camera');
    if (screenCamSelect) {
        screenCamSelect.innerHTML = '<option value="default">Default Camera</option>';
        devices.filter(d => d.kind === 'videoinput').forEach(d => {
            const opt = document.createElement('option');
            opt.value = d.deviceId;
            opt.textContent = d.label || `Camera ${d.deviceId.slice(0, 8)}`;
            screenCamSelect.appendChild(opt);
        });
        _syncCameraSelectionUI(_getPreferredCameraId(), { persist: false });
    }
}
