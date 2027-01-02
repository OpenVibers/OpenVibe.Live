/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — Dashboard (Streamer Panel)
   ═══════════════════════════════════════════════════════════════ */

let activeStreamData = null;
let activeStreams = [];

/* ── Tabbed dashboard ──────────────────────────────────────────────
   Cards are authored in a hidden #dash-staging grid, then relocated by id
   into their tab panel. Each tab's data loads lazily the first time it's opened
   (so the dashboard paints instantly and only does the work you look at). Other
   modules (e.g. moderation) register their loader on window._dashTabLoaders. */
const _DASH_TAB_CARDS = {
    home:       ['dash-card-profile', 'dash-card-views-share', 'dash-card-schedule', 'dash-card-recordings', 'dash-card-ai-derivation', 'dash-card-offline'],
    chatai:     ['dash-card-vibe', 'dash-aibot-card', 'dash-bench-stream', 'dash-card-chatlogs'],
    // 12-16 (the owner: "their own overlays tab"): everything you add to OBS or a phone app as a browser source.
    overlays:   ['dash-card-ovl-guide', 'dash-card-overlay', 'dash-card-viewers', 'dash-card-alerts', 'dash-card-stream-source', 'dash-card-scenes'],
    moderation: [],  // injected by dashboard-moderation.js into #dash-grid-moderation
    controls:   ['dash-card-elements', 'dash-card-bot-embed', 'dash-card-tokens'],
    money:      ['dash-card-bucks', 'dash-card-goals', 'dash-card-tips-page', 'dash-powerchat-card'],
    points:     ['dash-card-points-config', 'dash-card-rewards', 'dash-card-redemptions'],
    content:    [],  // content cards go into sub-grids (see _DASH_CONTENT_SUBCARDS)
};
// Content tab has its own sub-tabs; each card relocates into a sub-grid.
const _DASH_CONTENT_SUBCARDS = {
    videos:      ['dash-my-videos-card'],
    streamclips: ['dash-card-streamclips'],
    myclips:     ['dash-card-myclips'],
    aimoments:   ['dash-card-aimoments'],
    pastes:      ['dash-card-pastes'],
};
window._dashTabLoaders = window._dashTabLoaders || {};
let _dashRelocated = false;
const _dashLoadedTabs = new Set();
const _dashLoadedContentSubs = new Set();

function _dashRelocateCards() {
    if (_dashRelocated) return;
    _dashRelocated = true;
    for (const [tab, ids] of Object.entries(_DASH_TAB_CARDS)) {
        const grid = document.getElementById('dash-grid-' + tab);
        if (!grid) continue;
        for (const id of ids) {
            const card = document.getElementById(id);
            if (card && card.parentElement !== grid) grid.appendChild(card);
        }
    }
    // Content sub-tabs.
    for (const [sub, ids] of Object.entries(_DASH_CONTENT_SUBCARDS)) {
        const grid = document.getElementById('dash-grid-content-' + sub);
        if (!grid) continue;
        for (const id of ids) {
            const card = document.getElementById(id);
            if (card && card.parentElement !== grid) grid.appendChild(card);
        }
    }
}

// Content sub-tab loaders (lazy per sub-tab).
const _DASH_CONTENT_LOADERS = {
    videos:      () => _call('loadDashVods'),
    streamclips: () => { _call('loadDashStreamClips'); _call('loadClipSettings'); },
    myclips:     () => _call('loadDashMyClips'),
    aimoments:   () => _call('loadDashAiClips'),
    pastes:      () => _call('loadDashPastes'),
};
function switchDashContentTab(sub, btn) {
    document.querySelectorAll('#dash-content-subtabs .ch-tab').forEach(b => {
        b.classList.toggle('active', b === btn || b.dataset.cdtab === sub);
    });
    document.querySelectorAll('#dash-panel-content .dash-subpanel').forEach(p => p.classList.remove('active'));
    const panel = document.getElementById('dash-content-' + sub);
    if (panel) panel.classList.add('active');
    if (!_dashLoadedContentSubs.has(sub)) {
        _dashLoadedContentSubs.add(sub);
        try { (_DASH_CONTENT_LOADERS[sub] || (() => {}))(); } catch (e) { console.warn('[dash] content sub', sub, e); }
    }
}
window.switchDashContentTab = switchDashContentTab;

function switchDashTab(tab, btn) {
    // The Arrange editor belongs to the Overlays tab: leaving it closes the editor (asking first about unsaved moves).
    if (tab !== 'overlays' && !dashArrangeLeaveTab()) return;
    // The tab is in the address (/dashboard/money), so a refresh or a shared link opens it again; Home is /dashboard.
    if (location.pathname.startsWith('/dashboard')) {
        const want = tab === 'home' ? '/dashboard' : '/dashboard/' + tab;
        if (location.pathname !== want) history.replaceState(history.state, '', want + location.search);
    }
    document.querySelectorAll('#dash-tabs .ch-tab').forEach(b => {
        const on = b === btn || b.dataset.dtab === tab;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('#page-dashboard .dash-tab-panel').forEach(p => p.classList.remove('active'));
    const panel = document.getElementById('dash-panel-' + tab);
    if (panel) panel.classList.add('active');
    // Lazy-load this tab's data once.
    if (!_dashLoadedTabs.has(tab)) {
        _dashLoadedTabs.add(tab);
        try { (window._dashTabLoaders[tab] || (() => {}))(); } catch (e) { console.warn('[dash] tab loader', tab, e); }
    }
}
window.switchDashTab = switchDashTab;

// Per-tab loaders (guarded so a missing fn never breaks the tab).
function _call(name) { try { if (typeof window[name] === 'function') window[name](); } catch (e) { console.warn('[dash]', name, e); } }
window._dashTabLoaders.home = () => { _call('loadDashViewsCard'); _call('loadSettingsProfile'); _call('loadAiDerivationSetting'); _call('loadAiRemovalStatus'); _call('loadRecordingVisibility'); _call('loadDashboardStreamSwitches'); _call('loadSettingsOffline'); _call('loadDashFunds'); };
window._dashTabLoaders.chatai = () => { _call('loadAiViewers'); loadDashVibe(); };
window._dashTabLoaders.overlays = () => { _call('updateDashObsOverlayUrl'); _call('updateDashScenes'); dashArrangeInit(); };

/* ── Arrange the Overlays tab (server/me/arrange.js, LIVE_ARRANGE_OVERLAYS; off, the read is 404 and nothing shows) ──
   The person orders and hides the tab's cards in openvibe-shared's Arrange editor; Save keeps it in their Network
   account for this device class, Reset to default clears it.
   - One column: no card covers another (the catalog's never_covers). Arrow Up and Down move a card one place in the
     order, and a drag moves it in the order the same way (_dashArrangeMoveTo for both), never onto a grid cell over
     its neighbour. The cards' DOM order is the order shown, so reading order and Tab follow what the person sees.
   - What the sheet offers is what the tab draws after Done: hidden, the order, the opacity, the label and the height.
   - The editor belongs to this tab and this person: another tab asks first, another page or another account closes it.
   - Save and Reset reach Network in the order they were pressed: one queue here, and each write carries this browser
     tab's writer id and a number that grows with each press, so Live sends them on in that order and refuses an older
     one that arrives late (server/me/arrange.js), even one sent before a reload. The tab draws the last one pressed; a
     write whose outcome is not known (no answer, a 5xx) stays pending, is tried again, and after a reload is sent again
     from this tab's sessionStorage with its own number. Only a refusal (a 4xx) drops it.
   - Save or Reset acknowledges only the layout it sent: a change made while it was on its way is still unsaved. */
const _DASH_ARRANGE_PARTS = { guide: 'dash-card-ovl-guide', chat: 'dash-card-overlay', viewers: 'dash-card-viewers', alerts: 'dash-card-alerts', stream: 'dash-card-stream-source', scenes: 'dash-card-scenes' };
const _DASH_ARRANGE_CELL = 64;   // the catalog's cell_px: a card's height in cells, drawn as a minimum height
const _dashArrangeDevice = () => (matchMedia('(max-width: 640px)').matches ? 'phone' : matchMedia('(max-width: 1024px)').matches ? 'tablet' : 'computer');
const _dashArrangeEntry = (layout, part) => (layout && Array.isArray(layout.parts) ? layout.parts.find((p) => p && p.id === part) : null) || null;
/** The parts top to bottom as the layout places them; the catalog's order breaks a tie and places a part it leaves out. */
function _dashArrangeOrder(layout) {
    const key = (part) => { const e = _dashArrangeEntry(layout, part); return e && e.place && Number.isFinite(e.place.y) ? e.place.y * 100 + (e.place.x || 0) : Infinity; };
    return Object.keys(_DASH_ARRANGE_PARTS).map((part, i) => ({ part, i, k: key(part) })).sort((a, b) => (a.k - b.k) || (a.i - b.i)).map((x) => x.part);
}
/** Puts the cards in the grid in the layout's order (the DOM order, so reading and Tab order are the order shown). */
function _dashArrangeSort(layout) {
    const grid = document.getElementById('dash-grid-overlays');
    if (!grid) return;
    const want = _dashArrangeOrder(layout).map((part) => document.getElementById(_DASH_ARRANGE_PARTS[part])).filter((el) => el && el.parentElement === grid);
    const have = [...grid.children].filter((el) => want.includes(el));
    if (want.every((el, i) => have[i] === el)) return;   // already in order: nothing moves (a drag keeps its pointer)
    const focused = document.activeElement;
    for (const el of want) grid.appendChild(el);
    if (focused && focused !== document.activeElement && grid.contains(focused)) focused.focus();
}
/** The tab outside the editor: the layout's order, hidden cards, opacity, label and height (null: the tab as authored). */
function _dashArrangeApply(layout) {
    _dashArrangeSort(layout);
    for (const [part, id] of Object.entries(_DASH_ARRANGE_PARTS)) {
        const el = document.getElementById(id);
        if (!el) continue;
        const e = _dashArrangeEntry(layout, part);
        const style = (e && e.style) || {};
        el.style.order = '';
        el.hidden = !!(e && e.visible === false);
        el.style.opacity = typeof style.opacity === 'number' && style.opacity < 1 ? String(style.opacity) : '';
        el.style.minHeight = e && e.place && Number.isInteger(e.place.h) && e.place.h > 0 ? `${e.place.h * _DASH_ARRANGE_CELL}px` : '';
        if (style.label === false) el.dataset.arrangeLabel = 'off'; else delete el.dataset.arrangeLabel;
    }
}
/**
 * `part` to place `k` (from 0) among the visible cards, restacked so no card covers another: { layout, at, of, from },
 * null when it is there already. The arrow keys and a drag both move a card with this, so they give the same layout.
 */
function _dashArrangeMoveTo(layout, part, k) {
    const parts = (layout.parts || []).map((p) => ({ ...p, place: { ...p.place } }));
    const seq = _dashArrangeOrder({ parts }).map((id) => parts.find((p) => p.id === id)).filter(Boolean);
    const me = seq.find((p) => p.id === part);
    if (!me || me.visible === false) return null;
    const shown = seq.filter((p) => p.visible !== false);
    const from = shown.indexOf(me);
    const others = shown.filter((p) => p !== me);
    const to = Math.max(0, Math.min(others.length, k));
    if (to === from) return null;
    seq.splice(seq.indexOf(me), 1);
    // Up: just before the card it passes; down: just after it (a hidden card between them stays where it was).
    if (to < from) seq.splice(seq.indexOf(others[to]), 0, me);
    else seq.splice(seq.indexOf(others[to - 1]) + 1, 0, me);
    let y = 0;
    for (const p of seq) { p.place = { x: 0, y, w: p.place.w, h: p.place.h }; y += p.place.h; }
    return { layout: { ...layout, parts }, at: to + 1, of: shown.length, from: from + 1 };
}
/** `part` one place up (-1) or down (1) among the visible cards (the arrow keys): as _dashArrangeMoveTo, or null at an end. */
function _dashArrangeMove(layout, part, dir) {
    const shown = _dashArrangeOrder(layout).filter((id) => { const e = _dashArrangeEntry(layout, id); return e && e.visible !== false; });
    const at = shown.indexOf(part);
    if (at < 0 || at + dir < 0 || at + dir >= shown.length) return null;
    return _dashArrangeMoveTo(layout, part, at + dir);
}

let _dashArr = null;   // this person's arranging: { user, device, path, catalog, confirmed, intent, queue, editor, … }
const _dashArrShown = (s) => (s.intent ? s.intent.layout : s.confirmed);
const _dashArrPendingKey = (s) => `ov-arrange-pending:${s.user}:${s.device}`;
const _DASH_ARR_WRITER = /^[A-Za-z0-9_-]{8,64}$/;
const _dashArrStamped = (v) => !!v && _DASH_ARR_WRITER.test(String(v.writer)) && Number.isSafeInteger(v.seq) && v.seq > 0;
function _dashArrPending(s, intent) {
    try {
        if (intent === undefined) { const v = JSON.parse(sessionStorage.getItem(_dashArrPendingKey(s)) || 'null'); return v && 'layout' in v ? v : null; }
        if (intent) sessionStorage.setItem(_dashArrPendingKey(s), JSON.stringify({ layout: intent.layout, writer: intent.writer, seq: intent.seq }));
        else sessionStorage.removeItem(_dashArrPendingKey(s));
    } catch { /* storage blocked: the queue still keeps the order */ }
    return null;
}
/**
 * This browser tab's name for its writes, kept across reloads, and a number larger than any it gave before (the clock,
 * or one more): server/me/arrange.js sends one tab's writes on in that order and refuses an older one that comes late.
 */
let _dashArrWriter = null, _dashArrSeq = 0;
function _dashArrStamp() {
    let writer = _dashArrWriter, last = _dashArrSeq;
    try {
        writer = writer || sessionStorage.getItem('ov-arrange-writer');
        last = Math.max(last, Number(sessionStorage.getItem('ov-arrange-seq')) || 0);
    } catch { /* storage blocked: this page's own order still holds */ }
    if (!_DASH_ARR_WRITER.test(String(writer || ''))) {
        writer = ((window.crypto && crypto.randomUUID) ? crypto.randomUUID() : `${Math.random()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
    }
    const seq = Math.max(Date.now(), last + 1);
    _dashArrWriter = writer; _dashArrSeq = seq;
    try { sessionStorage.setItem('ov-arrange-writer', writer); sessionStorage.setItem('ov-arrange-seq', String(seq)); } catch { /* as above */ }
    return { writer, seq };
}
/** Tried again after these waits when the outcome is not known; then it stays pending for the next visit. */
const _DASH_ARR_RETRY_MS = [1000, 3000, 10000];
/**
 * No answer, a timeout, a 5xx or too many writes: Network may or may not have it. Signed out, or this browser signed in
 * as someone else in another tab (Live refuses it as another account's): it waits for this person to sign in again.
 */
const _dashArrOtherAccount = (err) => !!(err && err.status === 409 && err.data && err.data.other_account);
const _dashArrUnknown = (err) => !err || !err.status || err.status === 401 || err.status === 408 || err.status === 429 || err.status >= 500 || _dashArrOtherAccount(err);
/**
 * One Save (a layout) or Reset (null), queued behind the ones pressed before it; the tab draws the last one pressed.
 * Resolves { ok: true } once Network has it, or { superseded: true } when a newer press took its place before an unknown
 * outcome could be tried again; rejects when it was refused (it is dropped) or is still unknown (it stays pending).
 */
function _dashArrWrite(s, layout, stamp) {
    const intent = { layout, ...(_dashArrStamped(stamp) ? { writer: stamp.writer, seq: stamp.seq } : _dashArrStamp()) };
    s.intent = intent;
    _dashArrPending(s, intent);
    if (s.wake) s.wake();   // an older write waiting to try again gives way to this one now
    // `user`: the account this page is signed in as. The session is the browser's, shared with its other tabs, so Live
    // refuses this write if it now carries someone else's (server/me/arrange.js): it is never kept in their account.
    const order = { writer: intent.writer, seq: intent.seq, user: s.user };
    const once = () => {
        // Another account signed in on this page: this person's write is not sent as them (it stays pending for them).
        if (s.gone) throw { message: 'You signed out; sign in again to keep this.' };
        return layout ? api(s.path, { method: 'PUT', body: { layout, ...order }, keepalive: true })
            : api(s.path.replace('?', '/reset?'), { method: 'POST', body: order, keepalive: true });
    };
    const send = async () => {
        for (let i = 0; ; i++) {
            try { await once(); return { ok: true }; } catch (err) {
                if (s.gone || !_dashArrUnknown(err) || (err && err.status === 401) || _dashArrOtherAccount(err) || i >= _DASH_ARR_RETRY_MS.length) throw err;
                if (s.intent !== intent) return { superseded: true };
                await new Promise((resolve) => { s.wake = resolve; setTimeout(resolve, _DASH_ARR_RETRY_MS[i]); });
                s.wake = null;
                if (s.gone) throw err;
                if (s.intent !== intent) return { superseded: true };
            }
        }
    };
    const done = s.queue.then(send).then((r) => {
        if (r.superseded) return r;
        s.confirmed = layout;
        if (s.intent === intent) { s.intent = null; _dashArrPending(s, null); }
        return r;
    }, (err) => {
        // Refused (a 4xx): dropped, and the tab goes back to what Network has. Not known: it stays shown and pending.
        if (s.intent === intent && !s.gone && !_dashArrUnknown(err)) {
            s.intent = null; _dashArrPending(s, null);
            if (!s.editor && _dashArr === s) _dashArrangeApply(_dashArrShown(s));
        }
        throw err;
    });
    s.queue = done.catch(() => {});
    return done;
}
/** The editor shows something Network has not acknowledged (only what a Save or Reset sent is acknowledged). */
const _dashArrUnsaved = (s) => !!(s && s.editor && s.saved !== JSON.stringify(s.editor.layout()));
/** Closes the editor. Unless forced (another page, another account), unsaved changes ask first; false: it stays open. */
function _dashArrClose(s, { force = false } = {}) {
    if (!s || !s.editor) return true;
    if (force) { s.editor.destroy(); return true; }
    if (_dashArrUnsaved(s) && !window.confirm('Leave without saving your arrangement?')) return false;
    s.leaveOk = true;   // asked once, or nothing is unsaved: the editor's own question would be the same one
    try { s.editor.close(); } finally { s.leaveOk = false; }
    return !s.editor;
}
/** Leaving the Overlays tab for another: false when the person chose to stay in the editor. */
function dashArrangeLeaveTab() { return _dashArrClose(_dashArr); }
function _dashArrTeardown() {
    const s = _dashArr;
    if (!s) return;
    _dashArr = null;
    s.gone = true;
    _dashArrClose(s, { force: true });
    if (s.bar) s.bar.remove();
    _dashArrangeApply(null);
}
document.addEventListener('ov:page', (e) => { if (_dashArr && e.detail && e.detail.page !== 'dashboard') _dashArrClose(_dashArr, { force: true }); });
window.addEventListener('openvibe-auth-changed', (e) => {
    const user = e && e.detail && e.detail.user;
    if (!_dashArr || (user && user.id === _dashArr.user)) return;
    _dashArrTeardown();
    const panel = document.getElementById('dash-panel-overlays');
    if (user && panel && panel.classList.contains('active')) dashArrangeInit();
});

async function dashArrangeInit() {
    const panel = document.getElementById('dash-panel-overlays');
    const user = (typeof currentUser !== 'undefined' && currentUser && currentUser.id) || null;
    if (!panel || !user) return;
    if (_dashArr && _dashArr.user === user) return;
    _dashArrTeardown();
    const device = _dashArrangeDevice();
    const s = { user, device, path: `/me/arrange/live.overlays?device=${device}`, catalog: null, confirmed: null, intent: null,
        queue: Promise.resolve(), editor: null, bar: null, saved: null, steps: [], gone: false, leaveOk: false, wake: null };
    _dashArr = s;
    let read;
    try { read = await api(s.path); } catch { if (_dashArr === s) _dashArr = null; return; }   // off (404), signed out or Network away: the tab as it is
    if (_dashArr !== s) return;   // another account while it was read
    s.catalog = read.catalog;
    s.confirmed = read.layout || null;
    const pending = _dashArrPending(s);
    // A Save or Reset a reload cut off: sent again with its own number, so a newer press still wins over it.
    if (pending) _dashArrWrite(s, pending.layout, pending).catch(() => {});
    _dashArrangeApply(_dashArrShown(s));
    s.bar = document.createElement('div');
    s.bar.className = 'dash-arrange';
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn btn-outline dash-arrange-btn'; btn.textContent = 'Arrange';
    btn.setAttribute('aria-label', 'Arrange this tab: move or hide its cards');
    s.bar.appendChild(btn);
    panel.insertBefore(s.bar, panel.firstChild);
    btn.addEventListener('click', () => _dashArrOpen(s, btn));
}

async function _dashArrOpen(s, btn) {
    if (s.editor || s.opening) return;
    s.opening = true;
    try {
        if (!window.OVArrange) {
            await new Promise((resolve) => { const sc = document.createElement('script'); sc.src = (window.ov && ov.url) ? ov.url('/shared/ov-arrange.js') : '/shared/ov-arrange.js'; sc.onload = sc.onerror = resolve; document.head.appendChild(sc); });
            if (!window.OVArrange) { toast('Could not open Arrange. Try again.', 'error'); return; }
        }
    } finally { s.opening = false; }
    // Still this person, on this page and this tab (the script took a moment)?
    const page = document.getElementById('page-dashboard'), panel = document.getElementById('dash-panel-overlays');
    if (_dashArr !== s || (page && !page.classList.contains('active')) || !panel || !panel.classList.contains('active')) return;
    const grid = document.getElementById('dash-grid-overlays');
    for (const [part, id] of Object.entries(_DASH_ARRANGE_PARTS)) {
        const el = document.getElementById(id);
        if (el) { el.dataset.ovPart = part; el.style.order = ''; el.style.opacity = ''; el.style.minHeight = ''; el.hidden = false; delete el.dataset.arrangeLabel; }
    }
    btn.disabled = true;
    s.steps = [];
    let observer = null, bar = null, gesture = null;
    const buttons = () => ({ undo: bar && bar.querySelector('[data-undo]'), save: bar && bar.querySelector('[data-save]'), done: bar && bar.querySelector('[data-done]'), status: bar && bar.querySelector('[data-status]') });
    const say = (text) => { const st = buttons().status; if (st) { st.textContent = text; st.dataset.tone = 'ok'; } };
    const now = () => JSON.stringify(s.editor.layout());
    const ownUndo = () => s.steps.length > 0 && s.steps[s.steps.length - 1].after === now();
    const nameOf = (part) => (s.catalog.parts.find((p) => p.id === part) || {}).name || part;
    /** A move of ours (the arrow keys or a drag): one Undo step, and Save offered. */
    const moved = (before, part, m) => {
        s.steps.push({ before: JSON.stringify(before), after: now() });
        const b = buttons(); if (b.undo) b.undo.disabled = false; if (b.save) b.save.disabled = false;
        _dashArrangeSort(s.editor.layout());
        say(`${nameOf(part)} moved ${m.at < m.from ? 'up' : 'down'}: ${m.at} of ${m.of}.`);
    };
    // Arrow Up / Down: one place in the order (the editor's own step would put the card over its neighbour).
    const onKey = (e) => {
        if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        const el = e.target && e.target.closest && e.target.closest('[data-ov-part]');
        if (!el || !grid.contains(el) || !s.editor) return;
        e.preventDefault(); e.stopPropagation();
        const before = s.editor.layout();
        const m = _dashArrangeMove(before, el.dataset.ovPart, e.key === 'ArrowUp' ? -1 : 1);
        if (!m) { say(`${nameOf(el.dataset.ovPart)} is already ${e.key === 'ArrowUp' ? 'first' : 'last'}.`); return; }
        s.editor.apply(m.layout);
        moved(before, el.dataset.ovPart, m);
    };
    // A drag moves the card in the order as the arrow keys do: it goes to the place among the other shown cards that
    // the pointer is over (past a card's middle), restacked. The editor's own drag would set a grid cell over its
    // neighbour (refused, or a layout the arrows never make), so once the pointer moves the editor's gesture is
    // cancelled (no long press, no grid move); a press that does not move stays the editor's (select, long press).
    // While it moves, the grid's rows show the order and the DOM is sorted only when it ends: moving the dragged card
    // in the DOM would cost it the pointer capture (no pointerup: the move would end unannounced, with no Undo step).
    const onDown = (e) => {
        if (!s.editor || !e.isTrusted || (e.button != null && e.button !== 0)) return;
        const el = e.target && e.target.closest && e.target.closest('[data-ov-part]');
        if (!el || !grid.contains(el) || el.hidden) return;
        gesture = { el, part: el.dataset.ovPart, id: e.pointerId, x: e.clientX, y: e.clientY, before: null, last: null };
    };
    const onMove = (e) => {
        if (!gesture || e.pointerId !== gesture.id || !s.editor) return;
        e.stopPropagation();   // the editor's drag never sees it
        if (!gesture.before) {
            if (Math.abs(e.clientX - gesture.x) + Math.abs(e.clientY - gesture.y) < 3) return;
            gesture.before = s.editor.layout();
            gesture.el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: e.pointerId }));
            gesture.el.setAttribute('data-ov-dragging', 'true');
        }
        const others = [...grid.children].filter((c) => c !== gesture.el && c.dataset.ovPart && !c.hidden);
        const k = others.filter((c) => { const r = c.getBoundingClientRect(); return r.top + r.height / 2 < e.clientY; }).length;
        const m = _dashArrangeMoveTo(s.editor.layout(), gesture.part, k);
        if (m) s.editor.apply(m.layout);
    };
    const onUp = (e) => {
        if (!gesture || e.pointerId !== gesture.id || !e.isTrusted) return;
        const g = gesture;
        gesture = null;
        if (!g.before || !s.editor) return;
        g.el.removeAttribute('data-ov-dragging');
        if (now() === JSON.stringify(g.before)) { _dashArrangeSort(s.editor.layout()); return; }
        const shownBefore = _dashArrangeOrder(g.before).filter((id) => { const x = _dashArrangeEntry(g.before, id); return x && x.visible !== false; });
        const shownNow = _dashArrangeOrder(s.editor.layout()).filter((id) => shownBefore.includes(id));
        moved(g.before, g.part, { from: shownBefore.indexOf(g.part) + 1, at: shownNow.indexOf(g.part) + 1, of: shownNow.length });
        g.el.focus();
    };
    const onUndo = (e) => {
        if (!ownUndo()) return;   // the editor's own step is the newer one: its Undo takes it
        e.stopImmediatePropagation(); e.preventDefault();
        s.editor.apply(JSON.parse(s.steps.pop().before));
        _dashArrangeSort(s.editor.layout());
        say('Undone.');
    };
    const afterUndo = () => { const b = buttons(); if (b.undo && ownUndo()) b.undo.disabled = false; };
    // Done asks once about anything unsaved, the editor's changes or these moves, then closes.
    const onDone = (e) => { e.stopImmediatePropagation(); e.preventDefault(); _dashArrClose(s); };
    /**
     * Save and Reset acknowledge only the layout they sent. The editor marks everything saved when its call resolves,
     * so a change made while the write was on its way is offered to Save again here, once the editor has done that.
     */
    const acked = (sent, r) => {
        if (!r.ok) return { ok: false, reasons: ['a newer change took its place'] };
        if (s.editor) s.saved = sent;
        setTimeout(() => {
            if (!_dashArrUnsaved(s)) return;
            const b = buttons(); if (b.save) b.save.disabled = false;
            say('Saved what you had when you pressed it. Your newer change is not saved yet.');
        });
        return { ok: true };
    };
    const notYet = (err) => (_dashArrUnknown(err) && !s.gone
        ? { ok: false, reasons: [`not known yet (${(err && err.message) || 'no answer'}); it is sent again when you come back`] }
        : { ok: false, reasons: [(err && err.message) || 'try again.'] });
    s.editor = window.OVArrange.open({
        surface: grid, catalog: s.catalog, layout: _dashArrShown(s), device: s.device,
        confirm: (msg) => s.leaveOk || window.confirm(msg),
        onSave: async (layout) => { const sent = JSON.stringify(layout); try { return acked(sent, await _dashArrWrite(s, layout)); } catch (err) { return notYet(err); } },
        onReset: async () => { const sent = now(); try { return acked(sent, await _dashArrWrite(s, null)); } catch (err) { return notYet(err); } },
        onClose: () => {
            grid.removeEventListener('keydown', onKey, true);
            grid.removeEventListener('pointerdown', onDown, true);
            window.removeEventListener('pointermove', onMove, true);
            window.removeEventListener('pointerup', onUp, true);
            window.removeEventListener('pointercancel', onUp, true);
            window.removeEventListener('lostpointercapture', onUp, true);
            gesture = null;
            if (observer) observer.disconnect();
            s.editor = null; s.saved = null; s.steps = [];
            btn.disabled = false;
            if (_dashArr === s) _dashArrangeApply(_dashArrShown(s));
            if (_dashArr === s && panel.classList.contains('active')) btn.focus();
        },
    });
    s.saved = now();   // what the editor opened with is what Network has (or is on its way there)
    bar = document.querySelector('.ov-arrange-bar');
    grid.addEventListener('keydown', onKey, true);
    grid.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    window.addEventListener('lostpointercapture', onUp, true);   // the gesture ends even if its pointerup never comes
    const b = buttons();
    if (b.undo) { b.undo.addEventListener('click', onUndo, true); b.undo.addEventListener('click', afterUndo); }
    if (b.done) b.done.addEventListener('click', onDone, true);
    // Any other change the editor makes (Undo, Reset, a hidden card, a resize) keeps the DOM in the order shown.
    observer = new MutationObserver(() => { if (s.editor && !(gesture && gesture.before)) _dashArrangeSort(s.editor.layout()); });
    for (const id of Object.values(_DASH_ARRANGE_PARTS)) { const el = document.getElementById(id); if (el) observer.observe(el, { attributes: true, attributeFilter: ['style', 'hidden'] }); }
}

/* ── Vibe on stream (server/ai/vibe-voice.js, /api/vibe/settings) ─────────────────── */
async function loadDashVibe() {
    const form = document.getElementById('dash-vibe-form');
    const status = document.getElementById('dash-vibe-status');
    if (!form || form.dataset.bound) return;
    form.dataset.bound = '1';
    const paintWord = (w) => document.querySelectorAll('[data-vibe-word]').forEach((el) => { el.textContent = w || 'hey vibe'; });
    const fill = (d) => {
        form.elements.enabled.checked = !!d.settings.enabled;
        form.elements.speak.checked = !!d.settings.speak;
        form.elements.call_word.value = d.settings.call_word || '';
        paintWord(d.settings.call_word);
        const note = document.getElementById('dash-vibe-note');
        if (note && d.hearing === false) note.textContent = 'Live captions are off on OpenVibe right now, so Vibe cannot hear your call word yet. Your settings are kept.';
    };
    try { fill(await api('/vibe/settings')); } catch (e) { status.textContent = 'Could not load your Vibe settings.'; }
    form.elements.call_word.addEventListener('input', () => paintWord(form.elements.call_word.value.trim()));
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        status.textContent = 'Saving…';
        try {
            fill(await api('/vibe/settings', { method: 'PUT', body: { enabled: form.elements.enabled.checked, speak: form.elements.speak.checked, call_word: form.elements.call_word.value.trim() || 'hey vibe' } }));
            status.textContent = form.elements.enabled.checked ? `Saved. Say "${form.elements.call_word.value}" on stream.` : 'Saved. Vibe is not listening.';
        } catch (err) { status.textContent = (err && err.message) || 'That did not save.'; }
    });
}
window._dashTabLoaders.controls = () => { loadDashElements(); _call('loadBotEmbedSetting'); _call('loadDashTokens'); };

/* ── Buttons for your viewers (OpenVibe Elements) ─────────────────
   The library from GET /api/me/elements, the deck switch (PUT /api/me/elements/settings), each button on or off
   (PATCH active) and removed (DELETE). Made with AI or installed on OpenVibe.Design; nothing here is drawn from
   markup an element carries: names and labels are text nodes. */
function _dashElNode(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
}
function _dashElSay(text, bad) {
    const s = document.getElementById('dash-el-status');
    if (s) { s.textContent = text || ''; s.classList.toggle('is-bad', !!bad); }
}
/** One line on what a button does: its own description, else what pressing costs and how often. */
function _dashElLine(e) {
    if (e.description) return e.description;
    const c = (e.recipe && e.recipe.conditions) || {};
    const bits = [];
    if (c.cost && c.cost.points) bits.push(`${Number(c.cost.points).toLocaleString()} points a press`);
    if (c.cooldown && c.cooldown.overall_seconds) bits.push(`once every ${c.cooldown.overall_seconds} s`);
    if (c.role && c.role !== 'everyone') bits.push(`${c.role}s only`);
    return bits.join(' · ') || 'Anyone signed in can press it.';
}
function _dashElRow(e) {
    const li = _dashElNode('li', 'dash-el-row' + (e.active ? '' : ' is-off'));
    const look = (e.look && e.look.label) || e.name || 'Button';
    const chip = _dashElNode('span', 'dash-el-chip', look);
    chip.setAttribute('aria-hidden', 'true');
    const text = _dashElNode('span', 'dash-el-text');
    text.append(_dashElNode('b', '', e.name || look), _dashElNode('small', '', _dashElLine(e)));
    const on = document.createElement('input');
    on.type = 'checkbox';
    on.checked = !!e.active;
    on.setAttribute('aria-label', `${e.name || look}: on your channel`);
    on.addEventListener('change', async () => {
        on.disabled = true;
        try {
            await api(`/me/elements/${encodeURIComponent(e.id)}`, { method: 'PATCH', body: { active: on.checked } });
            li.classList.toggle('is-off', !on.checked);
            _dashElSay(on.checked ? `${e.name} is on your channel.` : `${e.name} is off; viewers do not see it.`);
        } catch (err) { on.checked = !on.checked; _dashElSay(err.message || 'That could not be saved.', true); }
        finally { on.disabled = false; }
    });
    const sw = _dashElNode('label', 'dash-el-on');
    sw.append(on, _dashElNode('span', '', 'On'));
    const del = _dashElNode('button', 'btn-icon dash-el-del');
    del.type = 'button';
    del.title = 'Remove';
    del.setAttribute('aria-label', `Remove ${e.name || look}`);
    del.innerHTML = '<i class="fa-solid fa-trash-can" aria-hidden="true"></i>';
    del.addEventListener('click', async () => {
        if (!confirm(`Remove "${e.name || look}" from your channel? You can install it again from the gallery.`)) return;
        del.disabled = true;
        try {
            await api(`/me/elements/${encodeURIComponent(e.id)}`, { method: 'DELETE' });
            li.remove();
            _dashElSay(`${e.name || look} is removed.`);
            if (!document.querySelector('#dash-el-list .dash-el-row')) _dashElEmpty();
        } catch (err) { del.disabled = false; _dashElSay(err.message || 'That could not be removed.', true); }
    });
    li.append(chip, text, sw, del);
    return li;
}
function _dashElEmpty() {
    const list = document.getElementById('dash-el-list');
    if (!list) return;
    const li = _dashElNode('li', 'dash-el-empty');
    li.append(_dashElNode('b', '', 'No buttons yet.'), _dashElNode('span', '', ' Make one by describing it, or install free ones (there is a pack for the LOOI robot).'));
    list.replaceChildren(li);
}
function _dashElNote(enabled, count) {
    const note = document.getElementById('dash-el-enabled-note');
    if (!note) return;
    note.textContent = enabled
        ? (count ? 'On: viewers see your buttons under the stream.' : 'On, but there are no buttons yet: add one below.')
        : 'Off: viewers see nothing until you turn this on.';
}
async function loadDashElements() {
    const box = document.getElementById('dash-el-enabled');
    const list = document.getElementById('dash-el-list');
    if (!box || !list || !currentUser) return;
    const see = document.getElementById('dash-el-see');
    if (see && currentUser.username) { see.href = `/@${encodeURIComponent(currentUser.username)}`; see.hidden = false; }
    try {
        const out = await api('/me/elements');
        const elements = (out && out.elements) || [];
        box.checked = !!out.enabled;
        box.disabled = false;
        _dashElNote(!!out.enabled, elements.length);
        if (elements.length) list.replaceChildren(...elements.map(_dashElRow)); else _dashElEmpty();
    } catch (err) {
        _dashElSay(err.message || 'Your buttons could not be read just now.', true);
        return;
    }
    if (box.dataset.wired) return;
    box.dataset.wired = '1';
    box.addEventListener('change', async () => {
        box.disabled = true;
        try {
            const out = await api('/me/elements/settings', { method: 'PUT', body: { enabled: box.checked } });
            box.checked = !!(out && out.enabled);
            _dashElNote(box.checked, document.querySelectorAll('#dash-el-list .dash-el-row').length);
            _dashElSay(box.checked ? 'Your buttons show under your stream.' : 'Your buttons are hidden from viewers.');
        } catch (err) { box.checked = !box.checked; _dashElSay(err.message || 'That could not be saved.', true); }
        finally { box.disabled = false; }
    });
}
window._dashTabLoaders.money = () => { _call('loadDashFunds'); _call('loadDashGoals'); _call('loadDashTipsPage'); _call('loadPowerchatStatus'); _dashMoneyNotice(); };

/**
 * One plain line on the money tab while Billing says payments are closed (/api/payments/config). The cards stay: what
 * people hold still works (sending Vibes, goals, cashing out), and PowerChat never went through Billing's switch. No
 * answer from Billing says nothing.
 */
async function _dashMoneyNotice() {
    let payments = null;
    try { payments = (await api('/payments/config')).payments; } catch { /* no answer: no notice */ }
    const notice = document.getElementById('dash-card-money-closed');
    if (!payments || payments.open !== false) { if (notice) notice.remove(); return; }
    const grid = document.getElementById('dash-grid-money');
    if (notice || !grid) return;
    const card = document.createElement('div');
    card.className = 'dash-card';
    card.id = 'dash-card-money-closed';
    const h = document.createElement('h3');
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-circle-info';
    icon.setAttribute('aria-hidden', 'true');
    h.append(icon, document.createTextNode(' Buying Vibes is off for now'));
    const p = document.createElement('p');
    p.className = 'muted';
    p.style.fontSize = '0.9rem';
    p.textContent = 'Nobody can buy Vibes or memberships yet. What you have still works: sending Vibes, goals and cashing out.';
    card.append(h, p);
    grid.prepend(card);
}
window._dashTabLoaders.points = () => { _call('loadDashPointsConfig'); _call('loadDashRewards'); _call('loadDashRedemptions'); };
window._dashTabLoaders.content = () => { switchDashContentTab('videos', document.querySelector('#dash-content-subtabs .ch-tab[data-cdtab="videos"]')); _call('loadDashAiMomentsCount'); };
// moderation loader is registered by dashboard-moderation.js

/**
 * Load the dashboard page — build the tab layout, then load only the default (Home) tab.
 */
/* The Schedule card: this channel's next streams from OpenVibe.Today (/api/today/channel/:username). DOM nodes only. */
async function loadDashSchedule() {
    const list = document.getElementById('dash-schedule-list');
    if (!list || !currentUser || !currentUser.username) return;
    const cal = document.getElementById('dash-schedule-cal');
    if (cal) cal.href = `https://openvibe.today/@${encodeURIComponent(currentUser.username)}`;
    let events = [];
    try {
        const r = await fetch(`/api/today/channel/${encodeURIComponent(currentUser.username)}`);
        if (r.ok) events = (await r.json()).events || [];
    } catch { /* Today unreachable: the empty line below */ }
    list.replaceChildren();
    if (!events.length) {
        const li = document.createElement('li');
        li.className = 'muted';
        li.textContent = 'Nothing scheduled yet.';
        list.append(li);
        return;
    }
    for (const e of events) {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.href = e.url; a.target = '_blank'; a.rel = 'noopener';
        a.textContent = e.title;
        const time = document.createElement('time');
        time.dateTime = e.starts_at;
        try { time.textContent = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(e.starts_at)); } catch { time.textContent = e.starts_at; }
        li.append(time, a);
        if (e.status === 'live') { const b = document.createElement('span'); b.className = 'badge'; b.textContent = 'Live'; li.append(b); }
        list.append(li);
    }
}

/* The share card (plan card 56): Report's rounded card for the creator's last 30 days, from GET /api/v1/views/card
   (LIVE_DASHBOARD_SHARE_CARD, off: { card: null } and the card stays hidden). Only rounded words arrive ("12K+",
   "Under 10"). A late answer paints nothing: another load began, the account changed, or the dashboard was left.
   DOM nodes only; the Share button is the kit's, opened by the shared sheet, and sends Report's signed-out page. */
let _dashViewsCardRun = 0;
function _dashViewsCardHide() {
    _dashViewsCardRun++;
    const card = document.getElementById('dash-card-views-share');
    if (card) card.hidden = true;
}
window.addEventListener('openvibe-auth-changed', _dashViewsCardHide);
async function loadDashViewsCard() {
    _dashViewsCardHide();
    const run = _dashViewsCardRun;
    const card = document.getElementById('dash-card-views-share');
    const me = currentUser && currentUser.id;
    if (!card || me == null) return;
    let data = null;
    try { data = await api('/v1/views/card'); } catch { data = null; }
    if (run !== _dashViewsCardRun || !card.isConnected || !currentUser || currentUser.id !== me) return;
    const c = data && data.card;
    if (!c || !Array.isArray(c.figures) || !c.figures.length || !c.share) return;
    const text = (v) => String(v == null ? '' : v);
    document.getElementById('dash-vcard-who').textContent = text(c.who);
    document.getElementById('dash-vcard-period').textContent = text(c.period);
    const dl = document.getElementById('dash-vcard-figures');
    dl.replaceChildren(...c.figures.map((f) => {
        const row = document.createElement('div');
        const dt = document.createElement('dt');
        const dd = document.createElement('dd');
        dt.textContent = text(f.label);
        dd.textContent = text(f.value);
        row.append(dt, dd);
        return row;
    }));
    const actions = document.getElementById('dash-vcard-actions');
    const report = document.getElementById('dash-vcard-report');
    if (/^https:\/\/openvibe\.report\//.test(text(c.report_url))) report.href = c.report_url;
    const tpl = document.createElement('template');
    tpl.innerHTML = shareButtonHtml({ url: text(c.share.url), title: text(c.share.title), text: text(c.share.text) });
    actions.querySelectorAll('[data-ov-share-sheet]').forEach((b) => b.remove());
    actions.prepend(tpl.content);
    card.hidden = false;
}

async function loadDashboard() {
    if (!currentUser) {
        toast('Login required', 'error');
        return navigate('/');
    }
    loadDashChannel();
    loadDashSchedule();
    _call('dashHelpNoticesStart');   // somebody in the chat may need help: a notice at the very top (dashboard-help-notices.js)
    if (window.ObsRefused) ObsRefused.dashboard(document.getElementById('dash-obs-refused'));   // why OBS was refused (obs-refused.js)
    _dashRelocateCards();
    _dashLoadedTabs.clear();
    const fromUrl = (location.pathname.match(/^\/dashboard\/([a-z]+)/) || [])[1];
    const tab = fromUrl && document.querySelector(`#dash-tabs .ch-tab[data-dtab="${fromUrl}"]`) ? fromUrl : 'home';
    switchDashTab(tab, document.querySelector(`#dash-tabs .ch-tab[data-dtab="${tab}"]`));
}

/* ── Channel Info ──────────────────────────────────────────────── */
async function loadDashChannel() {
    // No-op: stream creation is handled by the Broadcast page
}

/* ── Stream Key ───────────────────────────────────────────────── */
async function loadDashStreamKey() {
    try {
        const data = await api('/auth/stream-key');
        const key = data.streamKey || data.stream_key || '';
        document.getElementById('dash-stream-key').value = key;
    } catch { /* silent */ }
}

function toggleKeyVisibility() {
    const el = document.getElementById('dash-stream-key');
    el.type = el.type === 'password' ? 'text' : 'password';
}

function copyStreamKey() {
    const key = document.getElementById('dash-stream-key').value;
    if (!key) return toast('No stream key', 'error');
    copyWords(key, 'Stream key copied!');
}

/* ── On your stream (12-16, the owner for finditfixit on IRL Pro): chat and the viewer count, each one link for OBS or a
   phone app with its look in the link, chosen on the card and seen in the viewer count's preview. ── */
function dashOverlayUrl(kind) {
    if (!currentUser?.username) return '';
    const card = document.querySelector(`.dash-ovl[data-ovl="${kind}"]`);
    const field = (name) => card?.querySelector(`[name="${name}"]`);
    const picked = (name) => card?.querySelector(`[name="${name}"]:checked`)?.value;
    const off = (name) => field(name) && !field(name).checked;
    const user = encodeURIComponent(currentUser.username);
    const q = new URLSearchParams();
    if (kind === 'chat') {
        // The chat overlay's own defaults (public/obs/chat.html): fade 30 s, 40 messages, 32 px, no band, an outline.
        const fade = picked('dash-ovl-fade') || '30';
        const max = field('dash-ovl-max')?.value || '40';
        const size = field('dash-ovl-fontsize')?.value || '32';
        if (fade !== '30') q.set('fade', fade);
        if (max !== '40') q.set('max', max);
        if (size !== '32') q.set('fontsize', size);
        if (field('dash-ovl-bg')?.checked) q.set('bg', '0b0f17b3');
        if (off('dash-ovl-shadow')) q.set('shadow', '0');
        return `${window.location.origin}/overlay/chat/${user}${q.toString() ? `?${q}` : ''}`;
    }
    if (kind === 'stream') {
        // Your stream as a source (plan 176): the popout's modes, each off unless switched on (server/streaming/channel-embed.js presentation()).
        if (field('dash-ovl-sclean')?.checked) q.set('overlay', '1');
        if (field('dash-ovl-sbare')?.checked) q.set('controls', '0');
        return `${window.location.origin}/@${user}/popout${q.toString() ? `?${q}` : ''}`;
    }
    if (kind === 'alerts') {
        // The alerts' defaults (public/obs/alerts.html): the Vibe theme, at the top.
        const theme = field('dash-ovl-atheme')?.value;
        if (theme && theme !== 'vibe') q.set('theme', theme);
        if (picked('dash-ovl-apos') === 'bottom') q.set('pos', 'bottom');
        return `${window.location.origin}/obs/alerts/${user}${q.toString() ? `?${q}` : ''}`;
    }
    // The viewer count's defaults (public/obs/viewers.html): total, logos, the word, Clean, 36 px, an outline, left.
    if (picked('dash-ovl-show') === 'platforms') q.set('show', 'platforms');
    if (off('dash-ovl-logos')) q.set('logos', '0');
    if (off('dash-ovl-label')) q.set('label', '0');
    const font = picked('dash-ovl-font');
    if (font && font !== 'clean') q.set('font', font);
    const size = field('dash-ovl-size')?.value || '36';
    if (size !== '36') q.set('size', size);
    if (field('dash-ovl-vbg')?.checked) q.set('bg', '1');
    if (off('dash-ovl-vshadow')) q.set('shadow', '0');
    const align = picked('dash-ovl-align');
    if (align && align !== 'left') q.set('align', align);
    return `${window.location.origin}/obs/viewers/${user}${q.toString() ? `?${q}` : ''}`;
}

// A preview frame shows the overlay with sample content (demo=1); the viewer count's stage takes its content's height.
const withDemo = (url) => `${url}${url.includes('?') ? '&' : '?'}demo=1`;
function setPreview(card, url) {
    const frame = card?.querySelector('.dash-ovl-preview');
    if (!frame || !url) return;
    const demo = withDemo(url);
    if (frame.dataset.src !== demo) { frame.dataset.src = demo; frame.src = demo; }
}
function fitViewerPreview() {
    const card = document.querySelector('.dash-ovl[data-ovl="viewers"]');
    const stage = card?.querySelector('.dash-ovl-stage');
    const frame = card?.querySelector('.dash-ovl-preview');
    try {
        const box = frame?.contentDocument?.getElementById('vc');
        if (!stage || !box) return;
        const h = Math.ceil(box.getBoundingClientRect().bottom) + 20;
        if (h > 40) stage.style.height = `${Math.max(96, Math.min(h, 420))}px`;
    } catch { /* not loaded yet */ }
}

function updateDashOverlays() {
    for (const out of document.querySelectorAll('.dash-ovl [data-ovl-out]')) {
        const input = document.querySelector(`.dash-ovl [name="${out.dataset.ovlOut}"]`);
        if (input) out.textContent = `${input.value}${input.dataset.unit || ''}`;
    }
    const chatUrl = dashOverlayUrl('chat');
    const chat = document.getElementById('dash-obs-chat-overlay-url');
    if (chat) chat.value = chatUrl;
    setPreview(document.querySelector('.dash-ovl[data-ovl="chat"]'), chatUrl);
    const themePick = document.querySelector('.dash-ovl [name="dash-ovl-atheme"]');
    if (themePick && !themePick.options.length) {
        // The same themes as the screens card: every OpenVibe theme, yours chosen first.
        const themes = (window.OpenVibeThemeLoader && window.OpenVibeThemeLoader.THEMES) || { vibe: {} };
        const mine = (window.OpenVibeThemeLoader && window.OpenVibeThemeLoader.getCurrent && window.OpenVibeThemeLoader.getCurrent()) || 'vibe';
        Object.keys(themes).sort().forEach((id) => { const o = document.createElement('option'); o.value = id; o.textContent = id.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' '); themePick.appendChild(o); });
        themePick.value = themes[mine] ? mine : 'vibe';
    }
    const alertsUrl = dashOverlayUrl('alerts');
    const alerts = document.getElementById('dash-obs-alerts-url');
    if (alerts) alerts.value = alertsUrl;
    setPreview(document.querySelector('.dash-ovl[data-ovl="alerts"]'), alertsUrl);
    const viewersUrl = dashOverlayUrl('viewers');
    const viewers = document.getElementById('dash-obs-viewers-url');
    if (viewers) viewers.value = viewersUrl;
    setPreview(document.querySelector('.dash-ovl[data-ovl="viewers"]'), viewersUrl);
    const stream = document.getElementById('dash-obs-stream-url');
    if (stream) stream.value = dashOverlayUrl('stream');
}
const DASH_OVL_COPIED = { chat: 'Chat overlay link copied', viewers: 'Viewer count link copied', alerts: 'Alerts link copied', stream: 'Stream link copied' };

// The guide's app picker: the steps for the app you use, remembered on this device.
function initDashOverlayGuide() {
    const guide = document.getElementById('dash-card-ovl-guide');
    if (!guide || guide.dataset.ovlReady) return;
    guide.dataset.ovlReady = '1';
    let app = 'obs';
    try { app = localStorage.getItem('ov-overlay-app') || 'obs'; } catch { /* private mode */ }
    const radio = guide.querySelector(`input[name="dash-ovl-app"][value="${app}"]`) || guide.querySelector('input[name="dash-ovl-app"]');
    if (radio) { radio.checked = true; guide.dataset.app = radio.value; }
    guide.addEventListener('change', (e) => {
        if (e.target.name !== 'dash-ovl-app') return;
        guide.dataset.app = e.target.value;
        try { localStorage.setItem('ov-overlay-app', e.target.value); } catch { /* private mode */ }
    });
}

function initDashOverlays() {
    initDashOverlayGuide();
    for (const card of document.querySelectorAll('.dash-ovl')) {
        if (card.dataset.ovlReady) continue;
        card.dataset.ovlReady = '1';
        const frame = card.querySelector('.dash-ovl-preview');
        if (frame && card.dataset.ovl === 'viewers') frame.addEventListener('load', () => { setTimeout(fitViewerPreview, 250); setTimeout(fitViewerPreview, 900); });
        // The chat preview draws the real 800 × 600 box and scales it to the stage's width.
        const chatStage = card.dataset.ovl === 'chat' && card.querySelector('.dash-ovl-stage--chat');
        if (chatStage && typeof ResizeObserver === 'function') {
            new ResizeObserver(([e]) => { chatStage.style.setProperty('--ovl-scale', String(Math.max(0.2, (e.contentRect.width || 480) / 800))); }).observe(chatStage);
        }
        card.addEventListener('input', updateDashOverlays);
        card.addEventListener('change', updateDashOverlays);
        card.addEventListener('click', (e) => {
            const kind = card.dataset.ovl;
            if (e.target.closest('[data-ovl-copy]')) {
                const url = dashOverlayUrl(kind);
                if (!url) return toast('Sign in to get your link', 'error');
                copyWords(url, DASH_OVL_COPIED[kind] || 'Link copied');
            } else if (e.target.closest('[data-ovl-open]')) {
                const url = dashOverlayUrl(kind);
                if (url) window.open(url, '_blank', 'noopener');
            } else if (e.target.closest('[data-ovl-test]')) {
                // A sample into your own room only (server/overlay/routes.js): no money moves, nobody else sees it.
                const btn = e.target.closest('[data-ovl-test]');
                btn.disabled = true;
                api('/overlay/test-alert', { method: 'POST', body: { kind: btn.dataset.ovlTest } })
                    .then(() => toast(`Test ${btn.textContent.trim().toLowerCase()} sent. Look at your stream.`, 'success'))
                    .catch((err) => toast(err?.message || 'The test did not send. Try again in a minute.', 'error'))
                    .finally(() => { setTimeout(() => { btn.disabled = false; }, 1500); });
            }
        });
    }
    updateDashOverlays();
}

// The names the dashboard's stubs and older markup call (public/features.json).
function getDashObsOverlayUrl() { return dashOverlayUrl('chat'); }

/* ── Scenes in your look (plan L45): /obs/scene/<kind>/<username>?theme=…&in=… ── */
const DASH_SCENES = [['starting', 'Starting soon', 'fa-hourglass-start'], ['brb', 'Be right back', 'fa-mug-hot'], ['ending', 'Thanks for watching', 'fa-hand']];
function dashSceneUrl(kind) {
    if (!currentUser?.username) return '';
    const q = new URLSearchParams();
    const theme = document.getElementById('dash-scene-theme')?.value;
    const mins = document.getElementById('dash-scene-in')?.value;
    if (theme && theme !== 'vibe') q.set('theme', theme);
    if (mins && kind !== 'ending') q.set('in', mins);
    const s = q.toString();
    const path = ['', 'obs', 'scene', kind, encodeURIComponent(currentUser.username)].join('/');   // a scene's address, not a channel link
    return `${window.location.origin}${path}${s ? `?${s}` : ''}`;
}
// Design checks the shared scene document once for all three URLs, not the streamer's channel.
function dashSceneLintText(report, theme) {
    const unavailable = 'Check unavailable';
    if (report?.kind !== 'scene' || report.theme !== theme ||
        !['pass', 'partial', 'fail'].includes(report.verdict) || !Array.isArray(report.contrast) ||
        !report.contrast.length || !Array.isArray(report.motion?.findings)) return unavailable;
    let weakest = null;
    const byEye = [], motion = [];
    for (const part of report.contrast) {
        if (!part || typeof part.label !== 'string' || !part.label.trim()) return unavailable;
        if (part.status === 'unassessed') { byEye.push(part.label); continue; }
        if (!['pass', 'fail'].includes(part.status) || !Number.isFinite(part.ratio) || part.ratio < 1 || part.ratio > 21) return unavailable;
        if (!weakest || part.ratio < weakest.ratio) weakest = part;
    }
    for (const finding of report.motion.findings) {
        if (!finding || !['advice', 'fail', 'unassessed'].includes(finding.severity) || typeof finding.say !== 'string' || !finding.say.trim()) return unavailable;
        (finding.severity === 'unassessed' ? byEye : motion).push(finding.say);
    }
    const failed = report.contrast.some(p => p.status === 'fail') || report.motion.findings.some(f => f.severity === 'fail');
    if (report.verdict !== (failed ? 'fail' : byEye.length ? 'partial' : 'pass')) return unavailable;
    return [failed ? 'Fails' : byEye.length ? 'Partly checked' : 'Passes',
        weakest && `Weakest contrast: ${weakest.label} ${weakest.ratio}:1`,
        motion.length ? 'Motion: ' + motion.join(' ') : report.motion.findings.length ? 'Motion not fully assessed' : 'No motion changes suggested',
        byEye.length && 'Read by eye: ' + byEye.join('; ')].filter(Boolean).join(' · ');
}
async function updateDashSceneLint(theme, notes) {
    let text = 'Check unavailable';
    try {
        const url = 'https://openvibe.design/api/v1/overlays/lint?' + new URLSearchParams({ kind: 'scene', theme });
        const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (res.ok) text = dashSceneLintText(await res.json(), theme);
    } catch { /* Offline and unreadable reports are not a pass. */ }
    // Every update owns new note nodes, even A → B → A. Never write a result into another render.
    if (notes[0]?.isConnected && document.getElementById('dash-scene-theme')?.value === theme) {
        for (const note of notes) note.textContent = text;
    }
}
function updateDashScenes() {
    const list = document.getElementById('dash-scenes');
    const pick = document.getElementById('dash-scene-theme');
    if (!list || !pick) return;
    if (!pick.options.length) {
        const themes = (window.OpenVibeThemeLoader && window.OpenVibeThemeLoader.THEMES) || { vibe: {} };
        const mine = (window.OpenVibeThemeLoader && window.OpenVibeThemeLoader.getCurrent && window.OpenVibeThemeLoader.getCurrent()) || 'vibe';
        Object.keys(themes).sort().forEach((id) => { const o = document.createElement('option'); o.value = id; o.textContent = id.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' '); pick.appendChild(o); });
        pick.value = themes[mine] ? mine : 'vibe';
    }
    const notes = [];
    list.replaceChildren(...DASH_SCENES.map(([kind, label, icon]) => {
        const li = document.createElement('li');
        const name = document.createElement('span'); name.className = 'dash-scene-name';
        const i = document.createElement('i'); i.className = `fa-solid ${icon}`; i.setAttribute('aria-hidden', 'true');
        name.append(i, ` ${label}`);
        const row = document.createElement('div'); row.className = 'key-display';
        const input = document.createElement('input'); input.type = 'text'; input.readOnly = true; input.className = 'form-input'; input.value = dashSceneUrl(kind); input.setAttribute('aria-label', `${label} scene URL`);
        const copy = document.createElement('button'); copy.className = 'btn btn-small'; copy.title = `Copy the ${label} URL`; copy.innerHTML = '<i class="fa-solid fa-copy" aria-hidden="true"></i> Copy';
        copy.addEventListener('click', () => copyWords(input.value, `${label} URL copied`));
        const open = document.createElement('a'); open.className = 'btn btn-small'; open.href = input.value; open.target = '_blank'; open.rel = 'noopener'; open.title = `Preview ${label}`; open.innerHTML = '<i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i> Preview';
        row.append(input, copy, open);
        const note = document.createElement('p');
        note.dataset.sceneLint = ''; note.id = 'dash-scene-lint-' + kind; note.textContent = 'Checking…';
        input.setAttribute('aria-describedby', note.id); open.setAttribute('aria-describedby', note.id);
        notes.push(note);
        li.append(name, row, note);
        return li;
    }));
    updateDashSceneLint(pick.value, notes);
}

function updateDashObsOverlayUrl() { initDashOverlays(); }

function copyDashObsOverlayUrl() {
    const url = getDashObsOverlayUrl();
    if (!url) return toast('Overlay URL unavailable', 'error');
    copyWords(url, 'Overlay URL copied!');
}

function openDashObsOverlay() {
    const url = getDashObsOverlayUrl();
    if (!url) return toast('Overlay URL unavailable', 'error');
    window.open(url, '_blank', 'noopener');
}

/**
 * The dashboard's own key rotation.
 *
 * This was called `regenerateStreamKey`, the same name broadcast.js uses. broadcast.js loads ten
 * scripts later, so its version won and the dashboard button silently ran it: that version writes
 * the new key into the broadcast page's fields, which do not exist on the dashboard, and never
 * touches #dash-stream-key. With a managed stream active it also rotated a *different* key than
 * the one on screen. The user clicked regenerate and saw the old key.
 */
async function regenerateDashStreamKey() {
    if (!confirm('Are you sure? Your old key will stop working.')) return;
    try {
        const data = await api('/auth/stream-key/regenerate', { method: 'POST' });
        const key = data.streamKey || data.stream_key || '';
        document.getElementById('dash-stream-key').value = key;
        toast('Stream key regenerated', 'success');
    } catch (e) { toast(e.message, 'error'); }
}

/* ── Go Live / End Stream ─────────────────────────────────────── */
// Stream creation is handled by the Broadcast page (/broadcast).
// goLive() has been removed — use broadcast.js instead.

async function loadDashActiveStreams() {
    const listEl = document.getElementById('dash-active-streams');
    if (!listEl) return;
    try {
        const data = await api('/streams/mine');
        const all = data.streams || [];
        activeStreams = all.filter(s => s.is_live);

        if (!activeStreams.length) {
            listEl.innerHTML = '<p class="muted">No active streams</p>';
            activeStreamData = null;
            document.getElementById('dash-endpoint-info').style.display = 'none';
            return;
        }

        listEl.innerHTML = activeStreams.map(s => {
            const proto = (s.protocol || 'webrtc').toUpperCase();
            const icon = s.protocol === 'jsmpeg' ? 'fa-terminal' : s.protocol === 'rtmp' ? 'fa-server' : 'fa-globe';
            const raw = s.started_at || '';
            const ts = raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z';
            const started = new Date(ts);
            const elapsed = Math.max(0, Math.floor((Date.now() - started.getTime()) / 1000));
            return `<div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--border)">
                <i class="fa-solid ${icon}" style="color:var(--accent)"></i>
                <div style="flex:1;min-width:0">
                    <strong style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(s.title || 'Untitled')}</strong>
                    <span class="muted" style="font-size:0.8rem">${proto} · ${formatDuration(elapsed)} live${s.destination_peaks ? ` · peak ${Object.entries(s.destination_peaks).map(([p, n]) => `${p[0].toUpperCase()}${p.slice(1)} ${n}`).join(' · ')}` : ''}</span>
                </div>
                <button class="btn btn-small" onclick="showEndpointInfoById(${s.id})"><i class="fa-solid fa-info-circle"></i></button>
                <button class="btn btn-small btn-danger" onclick="endStreamById(${s.id})"><i class="fa-solid fa-stop"></i> End</button>
            </div>`;
        }).join('');

        // Set first active stream if not already set
        if (!activeStreamData) activeStreamData = activeStreams[0];
    } catch { listEl.innerHTML = '<p class="muted">Failed to load streams</p>'; }
}

async function endStreamById(streamId) {
    try {
        await api(`/streams/${streamId}`, { method: 'DELETE' });
        toast('Stream ended', 'info');
        if (activeStreamData && activeStreamData.id === streamId) activeStreamData = null;
        activeStreams = activeStreams.filter(s => s.id !== streamId);
        loadDashActiveStreams();
    } catch (e) { toast(e.message, 'error'); }
}

async function endStream() {
    if (!activeStreamData) return;
    await endStreamById(activeStreamData.id);
}

function showEndpointInfoById(streamId) {
    const s = activeStreams.find(x => x.id === streamId);
    if (s) showEndpointInfo(s);
}

function showEndpointInfo(stream) {
    const el = document.getElementById('dash-endpoint-info');
    el.style.display = '';

    const host = window.location.hostname;
    const proto = stream.protocol || 'jsmpeg';

    let info = '';
    if (proto === 'jsmpeg') {
        const vp = stream.endpoint?.videoPort || stream.endpoint?.video_port || 9710;
        const server = stream.endpoint?.wsUrl ? stream.endpoint.wsUrl.replace(/^ws/, 'http') : `http://${host}:${vp}`;
        info = `Protocol: JSMPEG\n\nFFmpeg command:\nffmpeg -i <source> \\\n  -f mpegts \\\n  -codec:v mpeg1video -b:v 800k -r 24 \\\n  -codec:a mp2 -ar 44100 -ac 1 -b:a 64k \\\n  ${server}/stream_key`;
    } else if (proto === 'webrtc') {
        info = `Protocol: WebRTC\n\nUse the browser "Start Broadcasting" feature.\nYour webcam/screen will be shared via Mediasoup SFU.`;
    } else if (proto === 'rtmp') {
        info = `Protocol: RTMP\n\nServer: rtmp://${host}:1935/live\nStream Key: ${stream.stream_key || '(use your stream key)'}\n\nIn OBS: Settings, then Stream, then Custom, then paste above.`;
    }

    el.textContent = info;
}

/* ── Tip page on OpenVibe.Tips ─────────────────────────────────── */
// The channel links a creator's Tips page once it is on (server/monetization/elsewhere.js). This card says whether it
// is, and starts it in one step: openvibe.tips/start, signed in with the same account, one button. DOM nodes only.
async function loadDashTipsPage() {
    const box = document.getElementById('dash-tips-page-status');
    if (!box || !currentUser || !currentUser.username) return;
    let d = null;
    try { d = await api(`/payments/channel/${encodeURIComponent(currentUser.username)}/elsewhere`); } catch { d = null; }
    const link = (href, text, cls) => { const a = document.createElement('a'); a.href = href; a.target = '_blank'; a.rel = 'noopener'; if (cls) a.className = cls; a.textContent = text; return a; };
    const p = document.createElement('p');
    const row = document.createElement('div');
    row.className = 'dash-tips-actions';
    if (d && d.tips_url) {
        p.append('On at ', link(d.tips_url, d.tips_url.replace(/^https:\/\//, '')), '.');
        row.append(link(d.tips_url, 'Open my page', 'btn btn-outline'), link('https://openvibe.tips/dashboard', 'Settings and overlays', 'btn btn-outline'));
    } else {
        p.className = 'muted';
        p.textContent = 'Not on yet. One step: the page is made from this account.';
        row.append(link('https://openvibe.tips/start', 'Turn on my tip page', 'btn btn-primary'));
    }
    box.replaceChildren(p, row);
}

/* ── Goals ─────────────────────────────────────────────────────── */
async function loadDashGoals() {
    if (!currentUser) return;
    const list = document.getElementById('dash-goals-list');
    if (!list) return;
    try {
        const data = await api('/funds/goals/manage/mine');
        const goals = data.goals || [];
        window._dashGoals = goals;
        if (!goals.length) {
            list.innerHTML = '<p class="muted">No goals yet — add one for viewers to donate toward.</p>';
            return;
        }
        list.innerHTML = goals.map(dashGoalCardHTML).join('');
    } catch { list.innerHTML = '<p class="muted">Failed to load goals</p>'; }
}

function dashGoalCardHTML(g) {
    const pct = g.target_amount ? Math.min(100, Math.round((g.current_amount / g.target_amount) * 100)) : 0;
    const reached = !g.is_active && g.reached_at;
    const media = g.image_url
        ? (g.media_type === 'video'
            ? `<video class="dash-goal-thumb" src="${esc(g.image_url)}" muted loop autoplay playsinline></video>`
            : `<img class="dash-goal-thumb" src="${esc(g.image_url)}" alt="">`)
        : (typeof goalArtHTML === 'function' ? goalArtHTML(g, 'dash-goal-thumb') : '<div class="dash-goal-thumb dash-goal-thumb-ph"><i class="fa-solid fa-bullseye"></i></div>');
    return `
        <div class="dash-goal ${reached ? 'reached' : ''}">
            ${media}
            <div class="dash-goal-body">
                <div class="dash-goal-top">
                    <strong>${esc(g.title)}</strong>
                    <span class="muted">${pct}%${reached ? ' · ✓ reached' : (g.is_active ? '' : ' · closed')}</span>
                </div>
                <div class="goal-bar"><div class="goal-fill" style="width:${pct}%"></div></div>
                <div class="muted" style="font-size:0.8rem;margin-top:2px">${window.ovVibes.text(g.current_amount)} / ${window.ovVibes.text(g.target_amount)} Vibes</div>
                <div class="dash-goal-actions">
                    <button class="btn btn-xs btn-outline" onclick="editGoalModal(${g.id})"><i class="fa-solid fa-pen"></i> Edit</button>
                    ${g.is_active ? '' : `<button class="btn btn-xs btn-outline" onclick="reactivateGoal(${g.id})"><i class="fa-solid fa-rotate-left"></i> Reopen</button>`}
                    <button class="btn btn-xs btn-danger" onclick="deleteGoal(${g.id})"><i class="fa-solid fa-trash"></i></button>
                </div>
            </div>
        </div>`;
}

async function deleteGoal(id) {
    if (!confirm('Delete this donation goal?')) return;
    try { await api(`/funds/goals/${id}`, { method: 'DELETE' }); loadDashGoals(); }
    catch (e) { toast(e.message, 'error'); }
}
async function reactivateGoal(id) {
    try { await api(`/funds/goals/${id}`, { method: 'PUT', body: { is_active: true } }); loadDashGoals(); }
    catch (e) { toast(e.message, 'error'); }
}

/* ── VODs ──────────────────────────────────────────────────────── */
const DASH_PAGE_SIZE = 12;
let dashVodPage = 0, dashVodTotal = 0;
let dashMyClipsPage = 0, dashMyClipsTotal = 0;
let dashStreamClipsPage = 0, dashStreamClipsTotal = 0;

function dashPaginationHtml(prefix, page, total) {
    const totalPages = Math.ceil(total / DASH_PAGE_SIZE);
    if (totalPages <= 1) return '';
    return `<div class="dash-pagination" style="margin-top:12px;display:flex;gap:8px;align-items:center;justify-content:center">
        <button class="btn btn-small btn-outline" ${page <= 0 ? 'disabled' : ''} onclick="${prefix}GoPage(${page - 1})"><i class="fa-solid fa-chevron-left"></i> Prev</button>
        <span class="muted" style="font-size:0.85rem">Page ${page + 1} of ${totalPages}</span>
        <button class="btn btn-small btn-outline" ${page >= totalPages - 1 ? 'disabled' : ''} onclick="${prefix}GoPage(${page + 1})">Next <i class="fa-solid fa-chevron-right"></i></button>
    </div>`;
}

// ── Bulk selection wiring for the dashboard (uses the shared _sel system in app.js) ──
function _dashWrap(type, id, html) { return (typeof _selWrap === 'function') ? _selWrap(type, id, html) : html; }
function _dashReloadMedia() {
    loadDashVods();
    if (typeof loadDashMyClips === 'function') loadDashMyClips();
    if (typeof loadDashStreamClips === 'function') loadDashStreamClips();
    if (document.getElementById('dash-ai-clips')?.childElementCount) loadDashAiClips();
}
function _dashSelInit() { if (typeof _selSetContext === 'function') _selSetContext(true, _dashReloadMedia); }
function _dashSelSync() { if (typeof _selSyncAllBtns === 'function') _selSyncAllBtns(); }

async function loadDashVods() {
    const list = document.getElementById('dash-vods-list');
    _dashSelInit();
    try {
        const data = await api(`/vods/mine?limit=${DASH_PAGE_SIZE}&offset=${dashVodPage * DASH_PAGE_SIZE}`);
        const vods = data.vods || [];
        dashVodTotal = data.total ?? vods.length;
        if (!vods.length && dashVodPage === 0) {
            list.innerHTML = '<p class="muted">No recordings yet. Videos are created automatically when you stream.</p>';
            return;
        }
        list.innerHTML = vods.map(v => _dashWrap('vod', v.id, `
            <div class="stream-card" style="display:inline-block;width:240px;margin-right:12px;vertical-align:top">
                <div class="stream-card-thumb" style="height:135px">
                    ${typeof thumbImg === 'function' ? thumbImg(v.thumbnail_url, 'fa-video', v.title) : '<i class="fa-solid fa-video"></i>'}
                    ${_dashVisBadge(v.visibility, v.is_public)}
                    <span class="stream-card-viewers"><i class="fa-solid fa-clock"></i> ${formatDuration(v.duration_seconds || v.duration)}</span>
                </div>
                <div class="stream-card-info">
                    <div class="stream-card-title">${esc(v.title || 'Untitled Video')}</div>
                    <div class="muted" style="font-size:0.8rem;margin-bottom:4px">${ovNumber(cardViews(v) || 0)} views${typeof ownWatchedHTML === 'function' ? ownWatchedHTML('vod', v, { own: true }) : ''}</div>
                    <div style="display:flex;gap:6px;margin-top:6px">
                        ${!v.is_public
                            ? `<button class="btn btn-small btn-success" onclick="publishVod('${v.id}')"><i class="fa-solid fa-eye"></i> Publish</button>`
                            : `<button class="btn btn-small btn-outline" onclick="unpublishVod('${v.id}')"><i class="fa-solid fa-eye-slash"></i> Private</button>`}
                        <button class="btn btn-small" onclick="location.href=videoHref('vod', '${v.id}')" title="Watch on OpenVibe.Video"><i class="fa-solid fa-play"></i></button>
                        <button class="btn btn-small btn-danger" onclick="deleteVod('${v.id}')" aria-label="Delete ${esc(v.title || 'this video')}"><i class="fa-solid fa-trash-can" aria-hidden="true"></i> Delete</button>
                    </div>
                </div>
            </div>
        `)).join('') + dashPaginationHtml('dashVod', dashVodPage, dashVodTotal);
        if (typeof hydrateOwnWatched === 'function') hydrateOwnWatched(list);
        _dashSelSync();
    } catch { list.innerHTML = '<p class="muted">Failed to load videos</p>'; }
}

// 3-state visibility badge for dashboard media cards.
function _dashVisBadge(visibility, isPublic) {
    const vis = visibility || (isPublic ? 'public' : 'private');
    const map = { public: ['PUBLIC', 'var(--accent)'], unlisted: ['UNLISTED', 'var(--text-muted)'], private: ['PRIVATE', 'var(--text-muted)'] };
    const [label, bg] = map[vis] || map.public;
    return `<span class="stream-card-nsfw" style="background:${bg}">${label}</span>`;
}

function dashVodGoPage(page) { dashVodPage = page; loadDashVods(); }

async function publishVod(vodId) {
    try {
        await api(`/vods/${vodId}/publish`, { method: 'POST' });
        toast('Video published', 'success');
        loadDashVods();
    } catch (e) { toast(e.message, 'error'); }
}

async function unpublishVod(vodId) {
    try {
        await api(`/vods/${vodId}`, { method: 'PUT', body: { is_public: false } });
        toast('Video set to private', 'info');
        loadDashVods();
    } catch (e) { toast(e.message, 'error'); }
}

async function deleteVod(vodId) {
    // The sheet (feature vodDelete, 12-12) offers what came from it as well; without it, the old question.
    let choice = null;
    try { await ov.load('vodDelete'); choice = await window.VodDelete.ask(vodId); } catch { choice = confirm('Delete this video forever?') ? { with: [] } : null; }
    if (!choice) return;
    try {
        const r = await api(`/vods/${vodId}`, { method: 'DELETE', body: { with: choice.with } });
        toast(window.VodDelete ? window.VodDelete.said(r) : 'Video deleted', 'success');
        loadDashVods();
        if (window.VodDelete && window.VodDelete.after) window.VodDelete.after(r);   // a stored copy still going (plan 16)
    } catch (e) { toast(e.message, 'error'); }
}

async function dashBulkActionByAge() {
    const ageInput = document.getElementById('dash-bulk-delete-age-days');
    const vodsToggle = document.getElementById('dash-bulk-delete-vods');
    const clipsToggle = document.getElementById('dash-bulk-delete-clips');
    const action = document.getElementById('dash-bulk-action')?.value || 'delete';
    const olderThanDays = parseInt(ageInput?.value, 10);
    const deleteVods = !!vodsToggle?.checked;
    const deleteClips = !!clipsToggle?.checked;

    if (!Number.isFinite(olderThanDays) || olderThanDays < 1) {
        return toast('Enter a valid age in days (minimum 1)', 'error');
    }
    if (!deleteVods && !deleteClips) {
        return toast('Select VODs and/or Clips', 'error');
    }

    const targets = [deleteVods ? 'VODs' : null, deleteClips ? 'clips' : null].filter(Boolean).join(' and ');
    const verb = action === 'delete' ? 'Delete' : (action === 'public' ? 'Make public' : (action === 'unlisted' ? 'Unlist' : 'Make private'));
    const warn = action === 'delete' ? ' This cannot be undone.' : '';
    if (!confirm(`${verb} ${targets} older than ${olderThanDays} day(s)?${warn}`)) return;

    try {
        const result = await api('/vods/bulk-delete-old', {
            method: 'POST',
            body: { olderThanDays, deleteVods, deleteClips, action },
        });

        if (action === 'delete') {
            const deletedVods = result?.deleted?.vods || 0;
            const deletedClips = result?.deleted?.clips || 0;
            const fileErrors = result?.fileDeleteErrors || 0;
            toast(`Deleted ${deletedVods} VOD(s) and ${deletedClips} clip(s) older than ${olderThanDays} day(s)`, 'success');
            if (fileErrors > 0) toast(`Deleted records, but ${fileErrors} file(s) could not be removed`, 'warning');
        } else {
            const uv = result?.updated?.vods || 0;
            const uc = result?.updated?.clips || 0;
            toast(`${verb}: ${uv} VOD(s), ${uc} clip(s)`, 'success');
        }
        const failed = (result?.failed?.vods || 0) + (result?.failed?.clips || 0);
        if (failed > 0) toast(`${failed} item(s) could not be changed. Try again later.`, 'warning');

        if (deleteVods) loadDashVods();
        if (deleteClips) {
            loadDashMyClips();
            loadDashStreamClips();
        }
    } catch (e) {
        toast(e.message || 'Bulk action failed', 'error');
    }
}
// Back-compat alias.
const dashBulkDeleteByAge = dashBulkActionByAge;

/* ── My Clips (clips I created) ───────────────────────────────── */
async function loadDashMyClips() {
    const list = document.getElementById('dash-my-clips');
    if (!list) return;
    _dashSelInit();
    try {
        const data = await api(`/clips/mine?limit=${DASH_PAGE_SIZE}&offset=${dashMyClipsPage * DASH_PAGE_SIZE}`);
        const clips = data.clips || [];
        dashMyClipsTotal = data.total ?? clips.length;
        if (!clips.length && dashMyClipsPage === 0) {
            list.innerHTML = '<p class="muted">You haven\'t clipped anything yet. Use the clip button while watching a stream!</p>';
            _dashSelSync();
            return;
        }
        list.innerHTML = clips.map(cl => _dashWrap('clip', cl.id, `
            <div class="stream-card" style="display:inline-block;width:240px;margin-right:12px;vertical-align:top">
                <div class="stream-card-thumb" style="height:135px">
                    ${typeof thumbImg === 'function' ? thumbImg(cl.thumbnail_url, 'fa-scissors', cl.title) : '<i class="fa-solid fa-scissors"></i>'}
                    ${_dashVisBadge(cl.visibility, cl.is_public)}
                    <span class="stream-card-viewers"><i class="fa-solid fa-clock"></i> ${formatDuration(cl.duration_seconds)}</span>
                </div>
                <div class="stream-card-info">
                    <div class="stream-card-title">${esc(cl.title || 'Untitled Clip')}</div>
                    <div class="muted" style="font-size:0.8rem;margin-bottom:4px">${new Date(cl.created_at).toLocaleDateString()} · ${ovNumber(cardViews(cl) || 0)} views${typeof ownWatchedHTML === 'function' ? ownWatchedHTML('clip', cl, { own: true }) : ''}</div>
                    <div style="display:flex;gap:6px">
                        ${!cl.is_public
                            ? `<button class="btn btn-small btn-success" onclick="dashToggleClipVisibility(${cl.id}, true, 'mine')"><i class="fa-solid fa-eye"></i> Publish</button>`
                            : `<button class="btn btn-small btn-outline" onclick="dashToggleClipVisibility(${cl.id}, false, 'mine')"><i class="fa-solid fa-eye-slash"></i> Unlist</button>`}
                        <button class="btn btn-small" onclick="location.href=videoHref('clip', '${cl.id}')" title="Watch on OpenVibe.Video"><i class="fa-solid fa-play"></i></button>
                        ${cl.can_delete ? `<button class="btn btn-small btn-danger" onclick="dashDeleteClip(${cl.id}, 'mine')"><i class="fa-solid fa-trash"></i></button>` : ''}
                    </div>
                </div>
            </div>
        `)).join('') + dashPaginationHtml('dashMyClips', dashMyClipsPage, dashMyClipsTotal);
        if (typeof hydrateOwnWatched === 'function') hydrateOwnWatched(list);
        _dashSelSync();
    } catch { list.innerHTML = '<p class="muted">Failed to load clips</p>'; }
}

function dashMyClipsGoPage(page) { dashMyClipsPage = page; loadDashMyClips(); }

/* ── Clips of My Stream ───────────────────────────────────────── */
async function loadDashStreamClips() {
    const list = document.getElementById('dash-stream-clips');
    if (!list) return;
    _dashSelInit();
    try {
        // People's clips only; the AI's are under AI Moments (loadDashAiClips).
        const data = await api(`/clips/my-stream?auto_generated=0&limit=${DASH_PAGE_SIZE}&offset=${dashStreamClipsPage * DASH_PAGE_SIZE}`);
        const clips = data.clips || [];
        dashStreamClipsTotal = data.total ?? clips.length;
        if (!clips.length && dashStreamClipsPage === 0) {
            list.innerHTML = '<p class="muted">No one has clipped your streams yet.</p>';
            _dashSelSync();
            return;
        }
        list.innerHTML = clips.map(cl => _dashWrap('clip', cl.id, `
            <div class="stream-card" style="display:inline-block;width:240px;margin-right:12px;vertical-align:top">
                <div class="stream-card-thumb" style="height:135px">
                    ${typeof thumbImg === 'function' ? thumbImg(cl.thumbnail_url, 'fa-scissors', cl.title) : '<i class="fa-solid fa-scissors"></i>'}
                    ${_dashVisBadge(cl.visibility, cl.is_public)}
                    <span class="stream-card-viewers"><i class="fa-solid fa-clock"></i> ${formatDuration(cl.duration_seconds)}</span>
                </div>
                <div class="stream-card-info">
                    <div class="stream-card-title">${esc(cl.title || 'Untitled Clip')}</div>
                    <div class="muted" style="font-size:0.8rem;margin-bottom:4px">
                        <i class="fa-solid fa-scissors"></i> ${esc(cl.display_name || cl.username || 'Unknown')} &bull; ${new Date(cl.created_at).toLocaleDateString()} &bull; ${ovNumber(cardViews(cl) || 0)} views${typeof ownWatchedHTML === 'function' ? ownWatchedHTML('clip', cl, {}) : ''}
                    </div>
                    <div style="display:flex;gap:6px">
                        ${!cl.is_public
                            ? `<button class="btn btn-small btn-success" onclick="dashToggleClipVisibility(${cl.id}, true)"><i class="fa-solid fa-eye"></i> Publish</button>`
                            : `<button class="btn btn-small btn-outline" onclick="dashToggleClipVisibility(${cl.id}, false)"><i class="fa-solid fa-eye-slash"></i> Unlist</button>`}
                        <button class="btn btn-small" onclick="location.href=videoHref('clip', '${cl.id}')" title="Watch on OpenVibe.Video"><i class="fa-solid fa-play"></i></button>
                        <button class="btn btn-small btn-danger" onclick="dashDeleteClip(${cl.id}, 'stream')"><i class="fa-solid fa-trash"></i></button>
                    </div>
                </div>
            </div>
        `)).join('') + dashPaginationHtml('dashStreamClips', dashStreamClipsPage, dashStreamClipsTotal);
        if (typeof hydrateOwnWatched === 'function') hydrateOwnWatched(list);
        _dashSelSync();
    } catch { list.innerHTML = '<p class="muted">Failed to load clips</p>'; }
}

function dashStreamClipsGoPage(page) { dashStreamClipsPage = page; loadDashStreamClips(); }

/* ── AI Moments of My Stream (auto-clips) ─────────────────────────
   What the AI cut from my streams. Never in "My Clips" (the streamer did not make them) and never
   credited to a clipper; the count rides on the sub-tab. Built with DOM nodes: titles come from the AI. */
let dashAiClipsPage = 0;
let dashAiClipsTotal = 0;
function _setDashAiMomentsCount(n) {
    const el = document.getElementById('dash-ai-moments-count');
    if (!el) return;
    const num = Number(n) || 0;
    el.textContent = num ? String(num) : '';
    el.hidden = !num;
}
async function loadDashAiMomentsCount() {
    try { const d = await api('/clips/my-stream?auto_generated=1&limit=1'); _setDashAiMomentsCount(d.total); } catch { /* the count is a hint */ }
}
async function loadDashAiClips() {
    const list = document.getElementById('dash-ai-clips');
    if (!list) return;
    _dashSelInit();
    try {
        const data = await api(`/clips/my-stream?auto_generated=1&limit=${DASH_PAGE_SIZE}&offset=${dashAiClipsPage * DASH_PAGE_SIZE}`);
        const clips = data.clips || [];
        dashAiClipsTotal = data.total ?? clips.length;
        _setDashAiMomentsCount(dashAiClipsTotal);
        list.textContent = '';
        if (!clips.length && dashAiClipsPage === 0) {
            const p = document.createElement('p');
            p.className = 'muted';
            p.textContent = 'The AI has not cut any clips from your streams.';
            list.append(p);
            _dashSelSync();
            return;
        }
        list.innerHTML = clips.map(cl => _dashWrap('clip', cl.id, `
            <div class="stream-card" style="display:inline-block;width:240px;margin-right:12px;vertical-align:top">
                <div class="stream-card-thumb" style="height:135px">
                    ${typeof thumbImg === 'function' ? thumbImg(cl.thumbnail_url, 'fa-scissors', cl.title) : '<i class="fa-solid fa-scissors"></i>'}
                    ${_dashVisBadge(cl.visibility, cl.is_public)}
                    <span class="stream-card-viewers"><i class="fa-solid fa-clock"></i> ${formatDuration(cl.duration_seconds)}</span>
                </div>
                <div class="stream-card-info">
                    <div class="stream-card-title">${esc(cl.title || 'AI clip')}</div>
                    <div class="muted" style="font-size:0.8rem;margin-bottom:4px"><span class="dash-ai-badge">AI clip</span> ${new Date(cl.created_at).toLocaleDateString()}</div>
                    <div style="display:flex;gap:6px">
                        ${!cl.is_public
                            ? `<button class="btn btn-small btn-success" onclick="dashToggleClipVisibility(${Number(cl.id)}, true, 'ai')"><i class="fa-solid fa-eye"></i> Publish</button>`
                            : `<button class="btn btn-small btn-outline" onclick="dashToggleClipVisibility(${Number(cl.id)}, false, 'ai')"><i class="fa-solid fa-eye-slash"></i> Unlist</button>`}
                        <button class="btn btn-small" onclick="location.href=videoHref('clip', ${Number(cl.id)})" title="Watch on OpenVibe.Video"><i class="fa-solid fa-play"></i></button>
                        <button class="btn btn-small btn-danger" onclick="dashDeleteClip(${Number(cl.id)}, 'ai')"><i class="fa-solid fa-trash"></i></button>
                    </div>
                </div>
            </div>
        `)).join('') + dashPaginationHtml('dashAiClips', dashAiClipsPage, dashAiClipsTotal);
        _dashSelSync();
    } catch { list.innerHTML = '<p class="muted">Failed to load AI Moments</p>'; }
}
function dashAiClipsGoPage(page) { dashAiClipsPage = page; loadDashAiClips(); }

/* ── Recordings: the account's VOD and clip visibility, for every slot ───────
   channels.default_vod_visibility / default_clip_visibility; saving with apply_to_slots clears each slot's own choice
   (managed_streams NULL = follow the account), so every slot follows. A slot can still pick its own under Go live.
   The menus and Save stay off until the saved values are read (12-24): after a failed or timed-out read the menus
   would show their Public default, and Save would have written that over every slot's own choice. */
const _REC_VIS = ['public', 'unlisted', 'private'];
let _recVisRead = 0;       // the newest read; an older one that answers late changes nothing
let _recVisLoaded = false; // the menus show the saved values
let _recVisSaving = false;
function _recVisControls(on) {
    for (const id of ['dash-vod-visibility', 'dash-clip-visibility', 'dash-recordings-save']) {
        const el = document.getElementById(id);
        if (el) el.disabled = !on;
    }
}
/** The saved value from a channel row: null or missing on a real row means Public (the server reads it so); anything else is no answer. */
function _recVisOf(ch, key) {
    if (!ch || typeof ch !== 'object' || !(key in ch)) return null;
    const v = ch[key];
    if (v == null) return 'public';
    return _REC_VIS.includes(v) ? v : null;
}
async function loadRecordingVisibility() {
    const vod = document.getElementById('dash-vod-visibility');
    const clip = document.getElementById('dash-clip-visibility');
    const status = document.getElementById('dash-recordings-status');
    if (!vod || !clip) return;
    const read = ++_recVisRead;
    const me = typeof currentUser !== 'undefined' && currentUser ? currentUser.id : null;
    _recVisLoaded = false;
    _recVisControls(false);
    let v = null, c = null;
    try {
        const data = await api('/streams/channel');
        const ch = (data && data.channel) || data || {};
        v = _recVisOf(ch, 'default_vod_visibility');
        c = _recVisOf(ch, 'default_clip_visibility');
    } catch { /* said below */ }
    const meNow = typeof currentUser !== 'undefined' && currentUser ? currentUser.id : null;
    if (read !== _recVisRead || meNow !== me) return;
    if (!v || !c) {
        if (status) status.textContent = 'Could not load your recording settings, so Save is off. Reload the page to try again.';
        return;
    }
    vod.value = v;
    clip.value = c;
    if (status) status.textContent = '';
    _recVisLoaded = true;
    _recVisControls(true);
}
async function saveRecordingVisibility() {
    const vod = document.getElementById('dash-vod-visibility');
    const clip = document.getElementById('dash-clip-visibility');
    const status = document.getElementById('dash-recordings-status');
    if (!vod || !clip || !_recVisLoaded || _recVisSaving) return;
    const read = _recVisRead;
    _recVisSaving = true;
    _recVisControls(false);
    try {
        const out = await api('/streams/channel', { method: 'PUT', body: { default_vod_visibility: vod.value, default_clip_visibility: clip.value, apply_to_slots: 1 } });
        const n = Number(out && out.slots_following) || 0;
        const said = `New VODs ${vod.options[vod.selectedIndex].text.toLowerCase()}, new clips ${clip.options[clip.selectedIndex].text.toLowerCase()}${n ? ` · all ${n} slot${n === 1 ? '' : 's'} follow this` : ''}.`;
        if (status) status.textContent = said;
        toast('Saved for every slot', 'success');
    } catch (e) {
        toast(e.message || 'Save failed', 'error');
    } finally {
        _recVisSaving = false;
        // A read started while this saved owns the controls now.
        if (read === _recVisRead && _recVisLoaded) _recVisControls(true);
    }
}

/* The dashboard uses the same saved preferences as Go live, with the VOD switch scoped to each Live-owned slot. */
let _dashStreamSwitchRead = 0;
/* Saves still in flight, by person and switch ("7:about", "7:slot:3"). A read that starts while one is
   pending would show the old value and enable it; the loader waits for the save to settle, then reads. */
const _dashSwitchPending = new Map();
function _dashTrackSwitchWrite(key, write) {
    const settled = Promise.allSettled([_dashSwitchPending.get(key), write]).then(([before, now]) => {
        if (_dashSwitchPending.get(key) === settled) _dashSwitchPending.delete(key);
        return before.value === true || now.status === 'rejected';
    });
    _dashSwitchPending.set(key, settled);
    return write;
}
async function _dashSwitchSettled(prefix) {
    const waiting = [..._dashSwitchPending].filter(([key]) => key.startsWith(prefix)).map(([, p]) => p);
    return (await Promise.all(waiting)).includes(true);  // true: one of them was not saved
}
function _dashSummaryOn(ch) {
    return (ch.ai_overview_pref || (Number(ch.hide_ai_overview) ? 'hide' : 'auto')) !== 'hide';
}
function _dashVodOn(slot) {
    return !(slot.slot_vod_recording_enabled === 0 || slot.slot_vod_recording_enabled === '0' || slot.slot_vod_recording_enabled === false);
}
async function loadDashboardStreamSwitches() {
    const box = document.getElementById('dash-ai-about');
    const rows = document.getElementById('dash-vod-recording-slots');
    const aiStatus = document.getElementById('dash-ai-about-status');
    const recStatus = document.getElementById('dash-vod-recording-status');
    if (!box || !rows || !aiStatus || !recStatus) return;
    const read = ++_dashStreamSwitchRead;
    const uid = currentUser?.id;
    const current = () => read === _dashStreamSwitchRead && currentUser?.id === uid && box.isConnected && rows.isConnected;
    box.disabled = true;
    box.checked = false;
    box.onchange = null;
    rows.replaceChildren();
    aiStatus.textContent = recStatus.textContent = 'Loading…';
    if (!uid) { aiStatus.textContent = recStatus.textContent = 'Sign in to change your settings.'; return; }
    const bind = (input, status, key, saved, save, message) => {
        input.checked = saved;
        input.disabled = false;
        input.onchange = async () => {
            if (!current() || !input.isConnected || input.disabled) return;
            const on = input.checked;
            input.disabled = true;
            status.textContent = 'Saving…';
            try {
                await _dashTrackSwitchWrite(`${uid}:${key}`, save(on));
                if (!current() || !input.isConnected) return;
                saved = on;
                status.textContent = message(on);
            } catch {
                if (!current() || !input.isConnected) return;
                input.checked = saved;
                status.textContent = 'Could not save that. Try again.';
            } finally { if (current() && input.isConnected) input.disabled = false; }
        };
    };
    const loadAbout = async () => {
        let failed = false;
        try {
            if (_dashSwitchPending.has(`${uid}:about`)) { aiStatus.textContent = 'Saving…'; failed = await _dashSwitchSettled(`${uid}:about`); }
            if (!current()) return;
            const data = await api('/streams/channel'), ch = data?.channel || data;
            if (!ch || typeof ch !== 'object' || (!('ai_overview_pref' in ch) && !('hide_ai_overview' in ch))) throw Error('No channel setting');
            if (!current()) return;
            aiStatus.textContent = failed ? 'Could not save that. Try again.' : '';
            bind(box, aiStatus, 'about', _dashSummaryOn(ch), on => api('/streams/channel', {
                method: 'PUT', body: { ai_overview_pref: on ? 'show' : 'hide', hide_ai_overview: on ? 0 : 1 }
            }), on => on ? 'The AI summary shows in your About.' : 'The AI summary is hidden from your About.');
        } catch { if (current()) aiStatus.textContent = 'Could not load your AI summary setting.'; }
    };
    const loadSlots = async () => {
        let failed = false;
        try {
            if ([..._dashSwitchPending.keys()].some(key => key.startsWith(`${uid}:slot:`))) { recStatus.textContent = 'Saving…'; failed = await _dashSwitchSettled(`${uid}:slot:`); }
            if (!current()) return;
            const data = await api('/streams/managed');
            if (!Array.isArray(data?.managed_streams)) throw Error('No slot settings');
            if (!current()) return;
            recStatus.textContent = failed ? 'Could not save that. Try again.' : '';
            for (const slot of data.managed_streams) {
                if (slot?.ingest_authority !== 'live' || !Number.isSafeInteger(Number(slot.id)) || Number(slot.id) <= 0 || !('slot_vod_recording_enabled' in slot)) continue;
                const label = document.createElement('label'); label.className = 'ovk-set-row ovk-set-switch';
                const words = document.createElement('span'); words.className = 'ovk-set-text';
                const title = document.createElement('b'); title.textContent = slot.title || slot.name || 'Stream slot';
                const hint = document.createElement('small'); hint.textContent = 'Record VODs';
                words.append(title, hint);
                const input = document.createElement('input'); input.type = 'checkbox'; input.className = 'ovk-switch';
                input.setAttribute('role', 'switch');
                label.append(words, input); rows.append(label);
                bind(input, recStatus, `slot:${Number(slot.id)}`, _dashVodOn(slot), on => api(`/streams/managed/${Number(slot.id)}`, {
                    method: 'PUT', body: { slot_vod_recording_enabled: on ? 1 : 0 }
                }), on => title.textContent + (on ? ': recording on.' : ': recording off.'));
            }
            if (!rows.children.length) recStatus.textContent = 'No Live stream slots to change here.';
        } catch { if (current()) recStatus.textContent = 'Could not load your stream slots.'; }
    };
    await Promise.all([loadAbout(), loadSlots()]);
}

/* ── AI Moments from my streams: the channel's AI derivation switch ──────────
   channels.ai_derivation_enabled (on by default). Off: the auto-clip, AI moments and caught-live
   jobs skip this channel and its after-show report is the stats-only one. */
async function loadAiDerivationSetting() {
    const box = document.getElementById('dash-ai-derivation');
    if (!box) return;
    try {
        const data = await api('/streams/channel');
        const ch = (data && data.channel) || data || {};
        box.checked = ch.ai_derivation_enabled == null || Number(ch.ai_derivation_enabled) !== 0;
    } catch { /* keep the default */ }
}
async function saveAiDerivationSetting(box) {
    const status = document.getElementById('dash-ai-derivation-status');
    const on = !!box.checked;
    try {
        await api('/streams/channel', { method: 'PUT', body: { ai_derivation_enabled: on ? 1 : 0 } });
        if (status) status.textContent = on ? 'On: the AI may make Moments from your streams.' : 'Off: the AI makes no new Moments from your streams.';
        toast(on ? 'AI Moments turned on for your channel' : 'AI Moments turned off for your channel', 'success');
    } catch (e) {
        box.checked = !on;
        toast(e.message || 'Save failed', 'error');
    }
}

/* "Remove what's already there": the AI clips of my streams, through OpenVibe.Media like a normal delete
   (/api/clips/my-stream/ai-removal). It says how many and asks once; the run goes on on the server, and coming back
   (a reload, another tab) shows its count again. Clips a person made stay. The same run swaps the AI's write-up of my
   after-show reports for the plain stats one: the reports stay. */
let _aiRemovalTimer = null;
function _aiRemovalShow(run) {
    const status = document.getElementById('dash-ai-remove-status');
    const btn = document.getElementById('dash-ai-remove');
    if (!status || !btn) return false;
    const n = (k) => Number(run && run[k]) || 0;
    const clips = (x) => `${x} AI clip${x === 1 ? '' : 's'}`;
    const rc = (run && run.recaps) || {};
    const recaps = Number(rc.removed) ? ` Took the AI's words out of ${rc.removed} report${Number(rc.removed) === 1 ? '' : 's'}.` : '';
    const recapsLeft = Number(rc.failed) ? ` ${rc.failed} report${Number(rc.failed) === 1 ? '' : 's'} could not be changed just now.` : '';
    const running = !!run && run.state === 'running';
    btn.disabled = running;
    if (!run) status.textContent = '';
    else if (running) status.textContent = run.total == null ? 'Finding the AI clips…' : `Removing… ${n('removed') + n('kept') + n('failed')} of ${run.total}`;
    else if (run.state === 'failed') status.textContent = `${n('removed') ? `Removed ${clips(n('removed'))}. ` : ''}${recaps.trim() ? `${recaps.trim()} ` : ''}${run.error || 'Stopped.'}`;
    else status.textContent = `Removed ${clips(n('removed'))}.${recaps}${n('failed') ? ` ${n('failed')} clip${n('failed') === 1 ? '' : 's'} could not be removed just now: press again to try them again.` : ''}${recapsLeft}`;
    return running;
}
async function loadAiRemovalStatus() {
    clearTimeout(_aiRemovalTimer);
    const me = currentUser && currentUser.id;
    try {
        const data = await api('/clips/my-stream/ai-removal');
        if (!currentUser || currentUser.id !== me) return;
        if (_aiRemovalShow(data && data.run)) { _aiRemovalTimer = setTimeout(loadAiRemovalStatus, 1500); return; }
        if (data && data.run) {
            loadDashAiMomentsCount();
            if (document.getElementById('dash-ai-clips')?.childElementCount) loadDashAiClips();
        }
    } catch {
        // A channel-less account, or the status could not be read: no status line, and the button stays usable.
        const btn = document.getElementById('dash-ai-remove');
        if (btn) btn.disabled = false;
    }
}
async function removeAiClipsAlreadyMade(btn) {
    if (!currentUser || btn.disabled) return;
    const me = currentUser.id;
    let following = false;   // the status line owns the button from here on
    btn.disabled = true;
    try {
        const data = await api('/clips/my-stream/ai-removal?count=1');
        if (data.run && data.run.state === 'running') { following = true; loadAiRemovalStatus(); return; }
        const n = Number(data.count) || 0;
        const r = Number(data.recaps) || 0;
        if (!n && !r) { toast('There is nothing the AI made from your streams to remove', 'info'); return; }
        const parts = [];
        if (n) parts.push(`Remove ${n} AI clip${n === 1 ? '' : 's'} cut from your streams? They go for good, with their pages. Clips people made stay.`);
        if (r) parts.push(`${n ? 'Also take' : 'Take'} the AI's words out of ${r} after-show report${r === 1 ? '' : 's'}? The report${r === 1 ? '' : 's'} stay, with the stats.`);
        if (!confirm(parts.join('\n\n'))) return;
        if (!currentUser || currentUser.id !== me) return;
        const out = await api('/clips/my-stream/ai-removal', { method: 'POST', headers: { 'X-OV-Expected-Account': String(me) } });
        following = true;
        _aiRemovalShow(out && out.run);
        loadAiRemovalStatus();
    } catch (e) {
        toast(e.message || 'Could not remove the AI clips', 'error');
    } finally {
        if (!following) btn.disabled = false;
    }
}

/* ── Bot robot on the channel page (roadmap T15 R9) ──────────────────────────
   The card shows only when the channel JSON carries bot_embed (LIVE_BOT_EMBED on). Saving PUTs
   /api/streams/channel/<me>/bot; an empty id unbinds. */
async function loadBotEmbedSetting() {
    const card = document.getElementById('dash-card-bot-embed');
    if (!card || !currentUser) return;
    try {
        // mine=1: the streamer's own read, so a slot they made unlisted is in it too (migration 0078).
        const data = await api(`/streams/channel/${encodeURIComponent(currentUser.username)}?pollOnly=1&mine=1`);
        const be = data && data.bot_embed;
        if (!be || !be.enabled) { card.style.display = 'none'; return; }
        document.getElementById('dash-bot-robot-id').value = be.robot_id || '';
        const mode = document.getElementById('dash-bot-controls-mode');
        if (mode) mode.value = ['overlay', 'compact'].includes(be.controls_mode) ? be.controls_mode : 'panel';
        // The bound robot's Stage page on OpenVibe.Bot (12-03): games, counts, pictures and buttons over the stream.
        const stage = document.getElementById('dash-bot-stage-link');
        if (stage && be.robot_id && typeof be.url === 'string' && /^https:\/\/[^/]+\/panel\/[^/]+\/embed$/.test(be.url)) {
            stage.href = be.url.replace(/\/embed$/, '/stage');
            stage.textContent = 'Make your stage on OpenVibe.Bot';
        }
        card.style.display = '';
    } catch { card.style.display = 'none'; }
}
async function saveBotEmbedSetting() {
    const input = document.getElementById('dash-bot-robot-id');
    const mode = document.getElementById('dash-bot-controls-mode');
    const status = document.getElementById('dash-bot-robot-status');
    if (!input || !currentUser) return;
    const id = input.value.trim();
    try {
        const body = { robot_id: id || null };
        if (mode && ['overlay', 'compact', 'panel'].includes(mode.value)) body.controls_mode = mode.value;
        const data = await api(`/streams/channel/${encodeURIComponent(currentUser.username)}/bot`, { method: 'PUT', body });
        const bound = data && data.bot_embed && data.bot_embed.robot_id;
        if (status) status.textContent = bound ? `Bound to ${bound}` : 'No robot bound';
    } catch (e) {
        if (status) status.textContent = e.message || 'Save failed';
    }
}

async function loadClipSettings() {
    const el = document.getElementById('dash-clips-allow-creator-delete');
    if (!el) return;
    try {
        const data = await api('/clips/settings/channel');
        el.checked = !!data.clips_allow_creator_delete;
    } catch { /* silent */ }
}

async function saveClipSettings() {
    const el = document.getElementById('dash-clips-allow-creator-delete');
    if (!el) return;
    try {
        await api('/clips/settings/channel', { method: 'PUT', body: { clips_allow_creator_delete: el.checked ? 1 : 0 } });
        toast('Clip settings saved', 'success');
    } catch (e) { toast(e.message || 'Save failed', 'error'); }
}

async function loadDashPastes() {
    const list = document.getElementById('dash-pastes-list');
    if (!list || !currentUser?.username) return;
    try {
        const data = await api(`/pastes/by-user/${encodeURIComponent(currentUser.username)}?limit=30`);
        const pastes = data.pastes || [];
        if (!pastes.length) { list.innerHTML = '<p class="muted">You haven\'t shared any pastes yet.</p>'; return; }
        list.innerHTML = (typeof renderPasteCard === 'function')
            ? pastes.map(p => renderPasteCard(p)).join('')
            : '<p class="muted">Paste renderer unavailable</p>';
    } catch { list.innerHTML = '<p class="muted">Failed to load pastes</p>'; }
}

async function dashToggleClipVisibility(clipId, makePublic, source) {
    try {
        await api(`/clips/${clipId}/visibility`, {
            method: 'PUT',
            body: { is_public: makePublic }
        });
        toast(makePublic ? 'Clip published' : 'Clip unlisted', 'success');
        if (source === 'mine') loadDashMyClips();
        else if (source === 'ai') loadDashAiClips();
        else loadDashStreamClips();
    } catch (e) { toast(e.message || 'Failed to update visibility', 'error'); }
}

async function dashDeleteClip(clipId, source) {
    if (!confirm('Delete this clip permanently?')) return;
    try {
        await api(`/clips/${clipId}`, { method: 'DELETE' });
        toast('Clip deleted', 'success');
        if (source === 'mine') loadDashMyClips();
        else if (source === 'ai') loadDashAiClips();
        else loadDashStreamClips();
    } catch (e) { toast(e.message || 'Delete failed', 'error'); }
}

/* ── Vibes ───────────────────────────────────────────────── */
async function loadDashFunds() {
    if (!currentUser) return;
    try {
        const data = await api('/funds/balance');
        const bal = Math.round(parseFloat(data.balance || 0));
        const cash = Math.round(parseFloat(data.cashout_balance || 0));
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        // Vibes at Billing's scale (one currency: 500 units read 5.00 at par); USD is the cashout value (100 units = $1).
        window.ovVibes.learn(data.scale);
        set('dash-funds-amount', window.ovVibes.text(bal));
        set('dash-funds-usd', `(${window.ovVibes.text(bal)} Vibes)`);
        set('dash-cashout-amount', window.ovVibes.text(cash));
        set('dash-cashout-usd', `($${(cash / 100).toFixed(2)})`);
    } catch { /* silent */ }
}

// Spendable Vibes history — opened from the badge on the profile card.
function _bucksTxRow(t) {
    const me = currentUser?.id;
    const dt = new Date(t.created_at + (String(t.created_at).includes('Z') ? '' : 'Z'));
    const when = isNaN(dt) ? (t.created_at || '') : dt.toLocaleString();
    const amt = Math.round(parseFloat(t.amount || 0));
    // The label is the sentence billing.money-reason@1 made on the server ("for a tip to @alice");
    // the type only chooses the icon and the sign. A ledger key never reaches the page.
    let icon = 'fa-coins', label = t.label || 'transaction', sign = '', cls = '';
    if (t.type === 'purchase') { icon = 'fa-cart-shopping'; if (!t.label) label = 'Purchased Vibes'; sign = '+'; cls = 'pos'; }
    else if (t.type === 'donation' && t.from_user_id === me) { icon = 'fa-hand-holding-heart'; if (!t.label) label = `Tipped ${esc(t.to_display || t.to_username || 'a streamer')}`; sign = '−'; cls = 'neg'; }
    else if (t.type === 'donation') { icon = 'fa-gift'; if (!t.label) label = `Received from ${esc(t.from_display || t.from_username || 'someone')}`; sign = '+'; cls = 'pos'; }
    else if (t.type === 'cashout' || t.type === 'cashout_request') { icon = 'fa-money-bill-transfer'; if (!t.label) label = 'Cashout requested'; sign = '−'; cls = 'neg'; }
    else if (t.type === 'refund') { icon = 'fa-rotate-left'; if (!t.label) label = 'Cashout refunded'; sign = '+'; cls = 'pos'; }
    else if (t.type === 'recycle') { icon = 'fa-recycle'; if (!t.label) label = 'Moved cashout to spendable'; sign = ''; cls = ''; }
    const url = t.subject && t.subject.url;
    const text = url && /^https:\/\//.test(url)
        ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label);
    const note = t.message ? `<div class="bucks-log-note">${esc(t.message)}</div>` : '';
    return `<div class="bucks-log-row">
        <div class="bucks-log-icon"><i class="fa-solid ${icon}"></i></div>
        <div class="bucks-log-main"><div class="bucks-log-label">${text}</div><div class="bucks-log-when">${esc(when)}</div>${note}</div>
        <div class="bucks-log-amt ${cls}">${sign}${window.ovVibes.text(amt)} Vibes</div>
    </div>`;
}

async function showBucksLogs() {
    let rows = '<p class="muted">Loading…</p>';
    const overlay = document.createElement('div');
    overlay.className = 'bucks-log-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
    overlay.innerHTML = `<div class="bucks-log-modal">
        <div class="bucks-log-head"><h3><i class="fa-solid fa-coins"></i> Vibes history</h3>
        <button class="bucks-log-close" onclick="this.closest('.bucks-log-overlay').remove()"><i class="fa-solid fa-xmark"></i></button></div>
        <div class="bucks-log-body" id="bucks-log-body">${rows}</div></div>`;
    document.body.appendChild(overlay);
    try {
        const data = await api('/funds/history?limit=100');
        const txs = data.transactions || [];
        const body = document.getElementById('bucks-log-body');
        if (body) body.innerHTML = txs.length ? txs.map(_bucksTxRow).join('') : '<p class="muted">No Vibes activity yet.</p>';
    } catch {
        const body = document.getElementById('bucks-log-body');
        if (body) body.innerHTML = '<p class="muted">Failed to load history.</p>';
    }
}

// Move cashout balance → spendable Vibes (recycle / give back).
async function dashRecycleBucks() {
    const raw = prompt('How many Vibes to move from your cashout balance into your spendable balance?');
    if (raw === null) return;
    await window.ovVibes.ready();
    const amount = window.ovVibes.units(raw);
    if (!(amount > 0)) return toast('Enter a positive amount', 'error');
    try {
        await api('/funds/recycle', { method: 'POST', body: { amount } });
        toast(`Moved ${window.ovVibes.text(amount)} Vibes to your spendable balance`, 'success');
        loadDashFunds();
    } catch (e) { toast(e.message || 'Failed', 'error'); }
}

/* ── OpenCoins ─────────────────────────────────────────────── */
async function loadDashCoins() {
    if (!currentUser) return;
    try {
        const data = await api('/coins/balance');
        document.getElementById('dash-coins-amount').textContent = data.balance == null ? '—' : Number(data.balance).toLocaleString();
    } catch { /* silent */ }
}

/* ── API Tokens (Bot / Integration) ─────────────────────────── */
const DASH_TOKEN_DEFAULT_LIMIT = 10;
const DASH_TOKEN_SCOPE_FALLBACKS = Object.freeze([
    {
        id: 'chat',
        label: 'chat',
        title: 'Chat bot access',
        description: 'Send and receive authenticated chat messages via WebSocket and related chat APIs.',
    },
    {
        id: 'read',
        label: 'read',
        title: 'Read access',
        description: 'Read streams, VODs, user info, and other non-mutating integration surfaces.',
    },
    {
        id: 'stream',
        label: 'stream',
        title: 'Stream control',
        description: 'Start or stop streams and update stream state or metadata.',
    },
]);
const DASH_TOKEN_PRESET_FALLBACKS = Object.freeze([
    {
        id: 'chat-bot',
        label: 'Chat Bot',
        description: 'Recommended for bots that read chat and post messages back into chat.',
        suggested_label: 'Chat Bot',
        scopes: ['chat', 'read'],
    },
    {
        id: 'stream-controller',
        label: 'Stream Controller',
        description: 'Recommended for integrations that control live state and stream metadata.',
        suggested_label: 'Stream Controller',
        scopes: ['read', 'stream'],
    },
]);

// Scopes no longer offered (server/auth/routes.js RETIRED_TOKEN_SCOPE_DEFINITIONS): an older token that has one still
// works, and the list says what that scope does today.
const DASH_TOKEN_RETIRED_SCOPE_FALLBACKS = Object.freeze([
    { id: 'control', description: 'Retired on 2026-10-13, when robots moved to OpenVibe.Bot. It lets a token read, nothing more. To drive a robot, use OpenVibe.Bot\'s own API.', docs_url: 'https://openvibe.bot/docs' },
    { id: 'vibe_coding_publish', description: 'Retired on 2026-10-24, when vibe coding feeds moved to OpenVibe.Chat. It lets a token read, nothing more.', docs_url: 'https://openvibe.chat/feeds' },
]);
let dashTokenRetiredScopes = DASH_TOKEN_RETIRED_SCOPE_FALLBACKS;

function normalizeDashTokenRetiredScopes(definitions) {
    const source = Array.isArray(definitions) && definitions.length ? definitions : DASH_TOKEN_RETIRED_SCOPE_FALLBACKS;
    return source.map((definition) => ({
        id: String(definition?.id || '').trim(),
        description: String(definition?.description || '').trim(),
        docs_url: /^https:\/\//.test(String(definition?.docs_url || '')) ? String(definition.docs_url) : '',
    })).filter((definition) => definition.id);
}

// One token's scopes as the list shows them ("control (retired), read"), and the notes for the retired ones it holds.
function dashTokenScopeSummary(scopes) {
    const list = Array.isArray(scopes) ? scopes : [];
    const retired = list.map((scope) => (dashTokenRetiredScopes || []).find((entry) => entry.id === scope)).filter(Boolean);
    const text = list.map((scope) => retired.some((entry) => entry.id === scope) ? `${scope} (retired)` : scope).join(', ') || 'None';
    return { text, retired };
}

function renderDashTokenRetiredNotes(retired) {
    if (!retired.length) return '';
    return retired.map((entry) => `<p class="muted" style="font-size:0.78rem;margin:8px 0 0"><strong>${esc(entry.id)}</strong>: ${esc(entry.description)}${entry.docs_url ? ` <a href="${esc(entry.docs_url)}" target="_blank" rel="noopener">${entry.id === 'control' ? 'OpenVibe.Bot API' : 'Read more'}</a>` : ''}</p>`).join('');
}

let dashTokenScopeDefinitions = DASH_TOKEN_SCOPE_FALLBACKS.map((definition) => ({ ...definition }));
let dashTokenPresets = DASH_TOKEN_PRESET_FALLBACKS.map((preset) => ({ ...preset, scopes: [...preset.scopes] }));

function normalizeDashTokenScopeDefinitions(definitions) {
    const source = Array.isArray(definitions) && definitions.length ? definitions : DASH_TOKEN_SCOPE_FALLBACKS;
    const normalized = source.map((definition) => {
        const id = String(definition?.id || definition?.label || '').trim();
        if (!id) return null;
        return {
            id,
            label: String(definition?.label || id).trim() || id,
            title: String(definition?.title || definition?.label || id).trim() || id,
            description: String(definition?.description || '').trim(),
        };
    }).filter(Boolean);

    return normalized.length
        ? normalized
        : DASH_TOKEN_SCOPE_FALLBACKS.map((definition) => ({ ...definition }));
}

function normalizeDashTokenPresets(presets) {
    const validScopeIds = new Set((dashTokenScopeDefinitions || []).map((definition) => definition.id));
    const source = Array.isArray(presets) && presets.length ? presets : DASH_TOKEN_PRESET_FALLBACKS;
    const normalized = source.map((preset) => {
        const id = String(preset?.id || '').trim();
        if (!id) return null;
        const scopes = Array.isArray(preset?.scopes)
            ? [...new Set(preset.scopes.map((scope) => String(scope || '').trim()).filter((scope) => validScopeIds.has(scope)))]
            : [];
        if (!scopes.length) return null;
        return {
            id,
            label: String(preset?.label || id).trim() || id,
            description: String(preset?.description || '').trim(),
            suggested_label: String(preset?.suggested_label || '').trim(),
            scopes,
        };
    }).filter(Boolean);

    return normalized.length
        ? normalized
        : DASH_TOKEN_PRESET_FALLBACKS.map((preset) => ({ ...preset, scopes: [...preset.scopes] }));
}

function renderDashTokenScopeOptions(selectedScopes) {
    const selected = new Set(Array.isArray(selectedScopes) && selectedScopes.length ? selectedScopes : ['chat', 'read']);
    return (dashTokenScopeDefinitions || []).map((definition) => `
        <label style="font-size:0.85rem;display:flex;align-items:flex-start;gap:8px">
            <input type="checkbox" data-token-scope="${definition.id}" ${selected.has(definition.id) ? 'checked' : ''}>
            <span>
                <strong>${esc(definition.label || definition.id)}</strong>
                ${definition.description ? ` — ${esc(definition.description)}` : ''}
            </span>
        </label>`).join('');
}

function renderDashTokenPresetButtons() {
    if (!Array.isArray(dashTokenPresets) || !dashTokenPresets.length) {
        return '';
    }
    return `
        <div style="display:flex;flex-wrap:wrap;gap:8px">
            ${dashTokenPresets.map((preset) => `
                <button type="button" class="btn btn-small btn-outline" onclick="applyDashTokenPreset('${preset.id}')">
                    <i class="fa-solid fa-sparkles"></i> ${esc(preset.label)}
                </button>`).join('')}
        </div>
        <p class="muted" id="token-preset-hint" style="font-size:0.78rem;margin-top:8px">Use a preset to preselect the scopes needed for a common integration.</p>`;
}

function applyDashTokenPreset(presetId) {
    const preset = (dashTokenPresets || []).find((entry) => entry.id === presetId);
    if (!preset) return;

    const labelInput = document.getElementById('token-label');
    if (labelInput && (!labelInput.value || labelInput.value === 'Bot Token')) {
        labelInput.value = preset.suggested_label || preset.label || 'Bot Token';
    }

    document.querySelectorAll('[data-token-scope]').forEach((input) => {
        const scopeId = input?.dataset?.tokenScope;
        input.checked = !!scopeId && preset.scopes.includes(scopeId);
    });

    const hint = document.getElementById('token-preset-hint');
    if (hint) {
        hint.textContent = preset.description || 'Preset applied.';
    }
}

async function loadDashTokens() {
    const list = document.getElementById('dash-token-list');
    const summary = document.getElementById('dash-token-summary');
    const createButton = document.getElementById('dash-token-create-btn');
    if (!list) return;
    list.innerHTML = '<p class="muted" style="font-size:0.82rem">Loading tokens...</p>';
    try {
        const data = await api('/auth/tokens');
        dashTokenScopeDefinitions = normalizeDashTokenScopeDefinitions(data.scope_definitions);
        dashTokenPresets = normalizeDashTokenPresets(data.token_presets);
        dashTokenRetiredScopes = normalizeDashTokenRetiredScopes(data.retired_scopes);
        const tokens = Array.isArray(data.tokens) ? data.tokens : [];
        const maxActiveTokens = Number.isInteger(data.max_active_tokens)
            ? data.max_active_tokens
            : DASH_TOKEN_DEFAULT_LIMIT;
        const activeTokenCount = Number.isInteger(data.active_token_count)
            ? data.active_token_count
            : tokens.filter(token => token.is_active).length;

        if (summary) summary.textContent = `${activeTokenCount} / ${maxActiveTokens} active tokens`;
        if (createButton) {
            const atLimit = activeTokenCount >= maxActiveTokens;
            createButton.disabled = atLimit;
            createButton.title = atLimit
                ? `Maximum ${maxActiveTokens} active tokens reached`
                : 'Create a new API token';
        }

        if (!tokens.length) {
            list.innerHTML = '<p class="muted" style="font-size:0.82rem">No API tokens yet. Create one to connect bots or integrations.</p>';
            return;
        }
        const retiredHeld = new Map();
        list.innerHTML = `<div style="display:flex;flex-direction:column;gap:6px">${tokens.map(t => {
            const scopeInfo = dashTokenScopeSummary(t.scopes);
            if (t.is_active) scopeInfo.retired.forEach((entry) => retiredHeld.set(entry.id, entry));
            const scopes = scopeInfo.text;
            const created = t.created_at ? new Date(t.created_at).toLocaleDateString() : 'Unknown';
            const lastUsed = t.last_used_at ? new Date(t.last_used_at).toLocaleDateString() : 'Never';
            const expires = t.expires_at ? new Date(t.expires_at).toLocaleDateString() : 'Never';
            const statusClass = t.is_active ? 'color:var(--success-text, var(--success))' : 'color:var(--danger-text, var(--danger))';
            const statusLabel = t.is_active ? 'Active' : 'Revoked';
            return `<div style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--bg-secondary);border-radius:6px;border:1px solid var(--border)">
                <div style="flex:1;min-width:0">
                    <div style="font-weight:600;font-size:0.85rem">${esc(t.label)}</div>
                    <div style="font-size:0.75rem;color:var(--text-muted)">Scopes: ${esc(scopes)} · Created: ${created} · Last used: ${lastUsed} · Expires: ${expires} · <span style="${statusClass}">${statusLabel}</span></div>
                </div>
                ${t.is_active ? `<button class="btn btn-small btn-danger" onclick="revokeDashToken(${t.id})" title="Revoke"><i class="fa-solid fa-ban"></i></button>` : ''}
            </div>`;
        }).join('')}</div>${renderDashTokenRetiredNotes([...retiredHeld.values()])}`;
    } catch (e) {
        if (summary) summary.textContent = 'Failed to load tokens';
        if (createButton) {
            createButton.disabled = false;
            createButton.title = 'Create a new API token';
        }
        list.innerHTML = `<p class="muted" style="font-size:0.82rem">Failed to load tokens</p>`;
    }
}

function showCreateTokenModal() {
    const overlay = document.getElementById('modal-overlay');
    const content = document.getElementById('modal-content');
    const createButton = document.getElementById('dash-token-create-btn');
    if (createButton?.disabled) {
        return toast(createButton.title || 'Token limit reached', 'error');
    }
    if (!overlay || !content) return;
    content.innerHTML = `
        <div class="modal-header"><h3><i class="fa-solid fa-key"></i> Create API Token</h3></div>
        <div class="modal-body">
            <div class="form-group">
                <label>Label</label>
                <input type="text" id="token-label" class="form-input" placeholder="My Chat Bot" maxlength="50">
            </div>
            <div class="form-group">
                <label>Quick Presets</label>
                ${renderDashTokenPresetButtons()}
            </div>
            <div class="form-group">
                <label>Scopes</label>
                <div style="display:flex;flex-direction:column;gap:6px">
                    ${renderDashTokenScopeOptions(['chat', 'read'])}
                </div>
                <p class="muted" style="font-size:0.78rem;margin-top:8px">Showing your coding session live? Feeds have their own key on <a href="https://openvibe.chat/feeds" target="_blank" rel="noopener">openvibe.chat/feeds</a>.</p>
            </div>
            <div class="form-group">
                <label>Expires</label>
                <select id="token-expires" class="form-input">
                    <option value="">Never</option>
                    <option value="30">30 days</option>
                    <option value="90">90 days</option>
                    <option value="365">1 year</option>
                </select>
            </div>
            <div id="token-result" style="display:none;margin-top:12px;padding:12px;background:var(--bg-secondary);border:2px solid var(--accent);border-radius:8px">
                <p style="font-weight:700;color:var(--accent);margin-bottom:6px"><i class="fa-solid fa-triangle-exclamation"></i> Copy this token now — it will not be shown again!</p>
                <div style="display:flex;gap:6px">
                    <input type="text" id="token-raw-value" class="form-input" readonly style="font-family:monospace;font-size:0.82rem">
                    <button class="btn btn-small btn-primary" onclick="copyWords(document.getElementById('token-raw-value').value, 'Token copied!')"><i class="fa-solid fa-copy"></i></button>
                </div>
            </div>
        </div>
        <div class="modal-footer" id="token-create-footer">
            <button class="btn btn-outline" onclick="closeModal()">Cancel</button>
            <button class="btn btn-primary" id="token-create-btn" onclick="createDashToken()"><i class="fa-solid fa-plus"></i> Create Token</button>
        </div>
    `;
    overlay.classList.add('show');
}

async function createDashToken() {
    const label = document.getElementById('token-label')?.value?.trim() || 'Bot Token';
    const scopes = Array.from(document.querySelectorAll('[data-token-scope]'))
        .filter((input) => input.checked && input.dataset?.tokenScope)
        .map((input) => input.dataset.tokenScope);
    if (!scopes.length) { toast('Select at least one scope', 'error'); return; }

    const expDays = document.getElementById('token-expires')?.value;
    const expiresAt = expDays ? new Date(Date.now() + parseInt(expDays) * 86400000).toISOString() : null;

    const btn = document.getElementById('token-create-btn');
    btn.disabled = true;
    btn.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Creating...';

    try {
        const data = await api('/auth/tokens', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ label, scopes, expiresAt })
        });
        document.getElementById('token-raw-value').value = data.token;
        document.getElementById('token-result').style.display = '';
        document.getElementById('token-create-footer').style.display = 'none';
        toast('Token created!', 'success');
        loadDashTokens();
    } catch (e) {
        toast(`Failed: ${e.message}`, 'error');
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-plus"></i> Create Token';
    }
}

async function revokeDashToken(id) {
    if (!confirm('Revoke this token? Any bots using it will immediately lose access.')) return;
    try {
        await api(`/auth/tokens/${id}`, { method: 'DELETE' });
        toast('Token revoked', 'success');
        loadDashTokens();
    } catch (e) {
        toast(`Failed: ${e.message}`, 'error');
    }
}

/* ── Chat Logs (Streamer Self-Service) ─────────────────────── */
let _chatLogPage = 1;

async function loadDashChatLogs(page) {
    _chatLogPage = page || 1;
    const results = document.getElementById('dash-chatlog-results');
    const pagination = document.getElementById('dash-chatlog-pagination');
    if (!results) return;

    const search = document.getElementById('dash-chatlog-search')?.value?.trim() || '';
    const username = document.getElementById('dash-chatlog-username')?.value?.trim() || '';
    const from = document.getElementById('dash-chatlog-from')?.value || '';
    const to = document.getElementById('dash-chatlog-to')?.value || '';

    // Find the user's most recent stream for scoping
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (username) params.set('username', username);
    if (from) params.set('from', new Date(from).toISOString());
    if (to) params.set('to', new Date(to).toISOString());
    params.set('page', String(_chatLogPage));
    params.set('limit', '50');

    results.innerHTML = '<p class="muted">Loading...</p>';

    try {
        // Use the owner-accessible admin logs endpoint (stream owner auth checks server-side)
        // The endpoint accepts streamId filter — query without it first (endpoint checks ownership server-side)
        const data = await api(`/chat/admin/logs?${params.toString()}`);
        const rows = data.rows || [];
        if (!rows.length) {
            results.innerHTML = '<p class="muted">No messages found for the selected filters.</p>';
            if (pagination) pagination.innerHTML = '';
            return;
        }

        results.innerHTML = `<table style="width:100%;border-collapse:collapse">
            <thead><tr style="text-align:left;border-bottom:1px solid var(--border)">
                <th style="padding:4px 8px">Time</th>
                <th style="padding:4px 8px">User</th>
                <th style="padding:4px 8px">Message</th>
            </tr></thead>
            <tbody>${rows.map(m => {
                const time = new Date(m.timestamp).toLocaleString();
                const user = esc(m.username || m.anon_id || '?');
                const msg = esc(m.message || '');
                return `<tr style="border-bottom:1px solid var(--border-light)">
                    <td style="padding:3px 8px;white-space:nowrap;font-size:0.78rem;color:var(--text-muted)">${time}</td>
                    <td style="padding:3px 8px;font-weight:600;font-size:0.82rem">${user}</td>
                    <td style="padding:3px 8px;font-size:0.82rem;word-break:break-word">${msg}</td>
                </tr>`;
            }).join('')}</tbody></table>`;

        // Pagination
        if (pagination && data.totalPages > 1) {
            let pHtml = '';
            if (_chatLogPage > 1) pHtml += `<button class="btn btn-small btn-outline" onclick="loadDashChatLogs(${_chatLogPage - 1})"><i class="fa-solid fa-chevron-left"></i></button>`;
            pHtml += `<span class="muted" style="font-size:0.82rem">Page ${_chatLogPage} of ${data.totalPages}</span>`;
            if (_chatLogPage < data.totalPages) pHtml += `<button class="btn btn-small btn-outline" onclick="loadDashChatLogs(${_chatLogPage + 1})"><i class="fa-solid fa-chevron-right"></i></button>`;
            pagination.innerHTML = pHtml;
        } else if (pagination) {
            pagination.innerHTML = '';
        }
    } catch (e) {
        results.innerHTML = `<p class="muted" style="color:var(--danger-text, var(--danger))">Failed to load chat logs: ${esc(e.message)}</p>`;
    }
}

async function dashPurgeChatRange() {
    const from = document.getElementById('dash-chatlog-from')?.value;
    const to = document.getElementById('dash-chatlog-to')?.value;
    if (!from || !to) {
        toast('Set both From and To dates to purge a range', 'error');
        return;
    }

    const fromISO = new Date(from).toISOString();
    const toISO = new Date(to).toISOString();

    try {
        // Preview count first (endpoint auto-scopes to user's stream when streamId absent for owner)
        const preview = await api('/chat/admin/purge/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: fromISO, to: toISO })
        });
        const count = preview.count || 0;
        if (count === 0) { toast('No messages in that range', 'info'); return; }
        if (!confirm(`Delete ${count} message(s) from ${new Date(from).toLocaleString()} to ${new Date(to).toLocaleString()}?`)) return;

        const result = await api('/chat/admin/purge', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: fromISO, to: toISO })
        });
        toast(`Purged ${result.deleted || 0} messages`, 'success');
        loadDashChatLogs(_chatLogPage);
    } catch (e) {
        toast(`Purge failed: ${e.message}`, 'error');
    }
}
