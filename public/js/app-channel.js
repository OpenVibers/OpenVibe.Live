/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — Channel pages (/@user): player activation, tabs, about panels, weather, goals, media requests, analytics, offline screen, edit mode.

   Split out of app.js, which every page used to download and parse. This file loads with its
   route (public/features.json); it runs after app.js and relies on app.js globals.
   ═══════════════════════════════════════════════════════════════ */
let _streamSwitchToken = 0;

/**
 * The channel page's state, mirrored as classes for channel.css (2026-11-19): it asked the whole document with :has()
 * (body:has(#page-channel.active.ch-is-live), html:has(.openvibe-navbar.ovnav-hide) …), and with 107 such rules every
 * style recalc of a channel page cost 30 ms instead of 11 at 4x CPU (820 ms of one load). Now: body.on-channel (also
 * written by the server on a channel route, so the first paint has it), body.on-channel-live, body.on-channel-live-chat,
 * html.on-channel-live, html.ovnav-hidden; .stream-layout.has-vertical-video comes from player-shape.js. An observer
 * on #page-channel's and the navbar's class keeps them; a toggle to the same state writes nothing.
 */
function _mirrorChannelState() {
    const page = document.getElementById('page-channel');
    if (!page || page._ovMirrored) return;
    page._ovMirrored = true;
    const sync = () => {
        const on = page.classList.contains('active');
        const live = on && page.classList.contains('ch-is-live');
        const b = document.body, h = document.documentElement;
        // Only a class that changes is written: a toggle to the same state still rewrites the class attribute and wakes
        // every observer of the page (12-28: once a second while a stream played).
        const set = (el, name, v) => { if (el.classList.contains(name) !== v) el.classList.toggle(name, v); };
        set(b, 'on-channel', on);
        set(b, 'on-channel-live', live);
        set(b, 'on-channel-live-chat', live && !page.classList.contains('chat-collapsed'));
        set(h, 'on-channel-live', live);
    };
    sync();
    new MutationObserver(sync).observe(page, { attributes: true, attributeFilter: ['class'] });
    // Whether the navbar has slid away (a phone reading down): html.ovnav-hidden, for the sticky section bar to rise to the
    // top. 12-15 (the owner's phone: "why space above tab", the page showing above the stuck bar): this watched the bar
    // found at start, and openvibe-shared draws the bar again (a new element with the old one's classes), so after that it
    // watched a bar no longer on the page and the class never changed. Now it asks whichever bar is there, and Shared's own
    // html.ov-nav-hidden (4.347.0) says the same.
    const de = document.documentElement;
    const hidden = () => {
        const bar = document.querySelector('.openvibe-navbar');
        const off = de.classList.contains('ov-nav-hidden') || !!(bar && bar.classList.contains('ovnav-hide'));
        if (de.classList.contains('ovnav-hidden') !== off) de.classList.toggle('ovnav-hidden', off);
    };
    hidden();
    new MutationObserver(hidden).observe(de, { attributes: true, attributeFilter: ['class'] });
    const mount = document.getElementById('navbar-mount');
    if (mount) new MutationObserver(hidden).observe(mount, { attributes: true, attributeFilter: ['class'], subtree: true, childList: true });
}
_mirrorChannelState();

/**
 * A section's selection checkboxes show only while its Manage menu (.ch-owner-tools) is open: the section carries
 * .ch-manage-open for channel.css, a class and not :has(.ch-owner-tools[open]) (channel-state-classes.test.js keeps
 * channel.css at 20 :has() rules or fewer). A <details> 'toggle' does not bubble, so it is caught on the way down; it
 * fires for a click, a key and a script that sets .open alike.
 */
const _CH_MANAGE_SECTIONS = '#ch-panel-videos, #ch-panel-clips-taken, #ch-panel-pastes';
function _chSyncManageOpen(menu) {
    const section = menu && menu.closest ? menu.closest(_CH_MANAGE_SECTIONS) : null;
    if (!section) return;
    section.classList.toggle('ch-manage-open', !!section.querySelector('.ch-owner-tools[open]'));
}
document.addEventListener('toggle', (e) => {
    if (e.target && e.target.matches && e.target.matches('.ch-owner-tools')) _chSyncManageOpen(e.target);
}, true);

/* The player's viewer count: the watched stream's viewers everywhere it goes out, added up, and a tap lists them
   (viewer-places.js; owner, 2026-10-26: on a phone it left out Twitch, Kick and YouTube). The server's
   places (GET /streams/channel, on load and every poll) give the platforms. OpenVibe's own count also comes live from
   the player's socket ('viewer-count', stream-player.js) and from chat ('user-count', chat.js): the larger one shows. */
const _viewerCount = { streamId: null, places: [], socket: 0, chat: 0, aiCounted: true };
const _viewerAi = (places) => (places || []).filter((p) => p.key === 'ai').reduce((n, p) => n + (Number(p.count) || 0), 0);

/** The watched stream's places, OpenVibe first with its live count. */
function _watchedViewerPlaces() {
    const others = _viewerCount.places.filter((p) => p.key !== 'openvibe');
    return [{ key: 'openvibe', name: 'OpenVibe', count: Math.max(_viewerCount.socket, _viewerCount.chat) }, ...others];
}

/** A live count of OpenVibe viewers from 'socket' or 'chat'. A count for another stream than the watched one is ignored. */
function setLiveViewerCount(source, count, streamId) {
    if (streamId != null && _viewerCount.streamId != null && String(streamId) !== String(_viewerCount.streamId)) return;
    _viewerCount[source === 'socket' ? 'socket' : 'chat'] = Math.max(0, Number(count) || 0);
    _paintViewerCount();
}

function _setWatchedViewerPlaces(stream) {
    if (String(stream.id) !== String(_viewerCount.streamId)) Object.assign(_viewerCount, { streamId: stream.id, places: [], socket: 0, chat: 0, aiCounted: true });
    const places = stream.viewer_places && Array.isArray(stream.viewer_places.places) ? stream.viewer_places.places.slice() : null;
    const ai = Math.max(0, Number(stream.ai_viewer_count) || 0);
    _viewerCount.aiCounted = stream.ai_counted !== false;
    if (places) {
        // A server that predates the AI place still carries ai_viewer_count: keep the AI viewers beside OpenVibe.
        if (ai > 0 && !places.some((p) => p.key === 'ai')) places.splice(1, 0, { key: 'ai', name: 'AI viewers', count: ai, ...(_viewerCount.aiCounted ? {} : { counted: false }) });
        const aiPlace = places.find((p) => p.key === 'ai');
        if (aiPlace && aiPlace.counted === false) _viewerCount.aiCounted = false;
        _viewerCount.places = places;
        const here = places.find((p) => p.key === 'openvibe');
        if (here) _viewerCount.chat = Number(here.count) || 0;
    } else {
        // A server from before viewer_places (a deploy in progress): its own count, and one line for the rest.
        _viewerCount.places = [
            ...(ai > 0 ? [{ key: 'ai', name: 'AI viewers', count: ai, ...(_viewerCount.aiCounted ? {} : { counted: false }) }] : []),
            ...(stream.external_viewer_count ? [{ key: 'custom', name: 'Other platforms', count: stream.external_viewer_count }] : []),
        ];
        _viewerCount.chat = stream.viewer_count || 0;
    }
    _paintViewerCount();
}

function _paintViewerCount() {
    const places = _watchedViewerPlaces();
    const total = places.reduce((n, p) => n + (p.counted === false ? 0 : (Number(p.count) || 0)), 0);
    const ai = _viewerAi(places);
    const el = document.getElementById('vc-viewers');
    if (el) el.textContent = total;
    const aiEl = document.getElementById('vc-ai');
    if (aiEl) {
        aiEl.textContent = ai > 0 ? `· ${ai} AI` : '';
        aiEl.hidden = !(ai > 0);
    }
    const badge = document.getElementById('viewer-count-badge');
    if (badge) {
        const where = places.length > 1 && window.OVViewerPlaces ? `: ${OVViewerPlaces.summary(places)}` : '';
        const aiWords = ai > 0 ? ` · ${ai} AI` : '';
        badge.title = `${total} watching now${aiWords}${where}${ai > 0 ? (_viewerCount.aiCounted ? ` (includes ${ai} AI viewers)` : ` (${ai} AI viewers not counted)`) : ''}`;
        badge.setAttribute('aria-label', `${total} watching now${aiWords}${where}. Show where`);
        if (!badge.dataset.bound) {
            badge.dataset.bound = '1';
            badge.addEventListener('click', () => { if (window.OVViewerPlaces) OVViewerPlaces.toggle(badge, _watchedViewerPlaces); });
        }
    }
    if (window.OVViewerPlaces) OVViewerPlaces.update();
}

function _updateMicOnlyOverlay(browserMode, streamingMethod) {
    const container = document.getElementById('video-container');
    if (!container) return;
    const existing = container.querySelector('.mic-only-overlay');
    if (existing) existing.remove();
    if (browserMode !== 'mic_only' || (streamingMethod && streamingMethod !== 'browser')) return;
    const overlay = document.createElement('div');
    overlay.className = 'mic-only-overlay';
    overlay.innerHTML = `
        <div class="mic-only-visual">
            <div class="mic-only-icon"><i class="fa-solid fa-microphone"></i></div>
            <div class="mic-only-bars">
                <span class="mic-bar"></span><span class="mic-bar"></span><span class="mic-bar"></span>
                <span class="mic-bar"></span><span class="mic-bar"></span>
            </div>
            <div class="mic-only-label">Audio Only Stream</div>
        </div>`;
    container.appendChild(overlay);
}
let _activeChannelIsOwnerRank = false;

/**
 * The category pill. A category the AI inferred from the stream (ai_category) says so, "Gaming ·
 * inferred" (roadmap 33.4); one the streamer chose is shown plain. Stream rows carry `category` as
 * the shown value (the streamer's pick, else the AI's read) and the server's `category_inferred`.
 */
function _isInferredCategory(row) { return !!row && (row.category_inferred != null ? !!row.category_inferred : !!(row.ai_category && row.ai_category === row.category)); }
/** The channel's own pill: the server's shown_category (pick first), else the old AI-first read. */
function _channelCategory(ch) { return ch.shown_category !== undefined ? { value: ch.shown_category, inferred: !!ch.category_inferred } : { value: ch.ai_category || ch.category, inferred: !!ch.ai_category }; }
function _setCategoryBadge(el, value, inferred) {
    if (!el) return;
    const device = { desktop: 'Streams from a computer', mobile: 'Streams from a phone', browser: 'Streams from a browser' }[String(value || '').toLowerCase()];
    el.textContent = '';
    if (typeof _catIcon === 'function' && !device) { const ic = document.createElement('i'); ic.className = `fa-solid ${_catIcon(value)}`; ic.setAttribute('aria-hidden', 'true'); el.append(ic); }
    el.append(document.createTextNode(device || _capTag(value)));
    el.classList.toggle('is-inferred', !!inferred);
    // An inferred category says so in its tooltip only (12-12, the owner: "move that to a tooltip").
    if (inferred && !device) {
        el.title = "Category inferred by OpenVibe's AI from the stream";
    } else {
        el.removeAttribute('title');
    }
}
function _setChannelPresence(data, liveStreams) {
    const live = document.getElementById('ch-presence-live');
    const offline = document.getElementById('ch-presence-offline');
    if (live && liveStreams.length) {
        const count = liveStreams.reduce((n, s) => n + (s.total_viewer_count != null ? Number(s.total_viewer_count) : (Number(s.viewer_count) || 0) + (Number(s.ai_viewer_count) || 0)), 0);
        const ai = liveStreams.reduce((n, s) => n + (Number(s.ai_viewer_count) || 0), 0);
        live.textContent = `● Live now · ${count} watching${ai > 0 ? ` · ${ai} AI` : ''}`;
        live.classList.add('is-live');
    }
    if (!offline) return;
    const last = data.last_session;
    if (!last || !last.ended_at) { offline.hidden = true; return; }
    offline.hidden = false;
    offline.textContent = '';
    const dot = document.createElement('span');
    dot.className = 'ch-presence-dot';
    dot.textContent = '●';
    const elapsedDays = Math.floor((Date.now() - new Date(last.ended_at).getTime()) / 86400000);
    const when = elapsedDays > 1 ? `${elapsedDays} days ago` : elapsedDays === 1 ? 'yesterday' : timeAgo(last.ended_at);
    const duration = Math.max(0, Number(last.duration_seconds) || 0);
    const hours = Math.floor(duration / 3600);
    const minutes = Math.floor(duration % 3600 / 60);
    const length = hours ? `${hours} h ${minutes} m` : `${Math.max(1, minutes)} m`;
    offline.append(dot, ` Last live ${when} · ${length}`);
    if (last.title) {
        offline.append(' · ');
        if (last.vod_id) {
            const link = document.createElement('a');
            link.href = videoHref('vod', last.vod_id);
            link.textContent = last.title;
            offline.append(link);
        } else offline.append(last.title);
    }
    const starts = (data.recent_starts || []).map((at) => new Date(at)).filter((date) => !Number.isNaN(date.getTime()) && Date.now() - date.getTime() < 70 * 86400000);
    if (starts.length >= 8) {
        const counts = Array.from({ length: 7 }, () => 0);
        for (const date of starts) counts[date.getDay()]++;
        const days = counts.map((count, day) => ({ count, day })).filter(({ count }) => count >= 3)
            .sort((a, b) => b.count - a.count).slice(0, 2).sort((a, b) => a.day - b.day);
        if (days.length) {
            const label = days.map(({ day }) => new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(new Date(2026, 10, 8 + day))).join(' and ');
            const hours = starts.filter((date) => days.some(({ day }) => day === date.getDay())).map((date) => date.getHours());
            const evening = hours.length >= 6 && hours.filter((hour) => hour >= 17 && hour <= 22).length / hours.length >= .75;
            const schedule = document.createElement('span');
            schedule.className = 'ch-usual-schedule';
            schedule.textContent = `Usually live ${label}${evening ? ' evenings' : ''}`;
            offline.append(schedule);
            const about = document.getElementById('ch-about-facts'); if (about) about.append(schedule.cloneNode(true));
        }
    }
}
const CHANNEL_VODS_PAGE_SIZE = 12;
const CHANNEL_AUTO_PAGES = 2;
const CHANNEL_CLIPS_PAGE_SIZE = 12;
const channelVodsPageByUser = Object.create(null);
const channelClipsPageByUser = Object.create(null);
let _channelVisit = 0;
let _clipsOfList = { username: null, page: 1, pending: false };
let _aiClipList = { username: null, page: 1, pending: false };
/**
 * The rails' arrows, measured together (2026-11-19): each rail read its size and then changed its arrows in a frame of
 * its own, so every rail after the first made the browser lay the page out again (a channel's first load spent 254 ms
 * there at 4x CPU). One frame now runs every waiting rail's measure (reads only), then all their writes, and a write
 * only touches an arrow whose state changed.
 */
const _railWaiting = new Set();
let _railRaf = 0;
function _railFrame(measure) {
    _railWaiting.add(measure);
    if (_railRaf) return;
    _railRaf = requestAnimationFrame(() => {
        _railRaf = 0;
        const all = [..._railWaiting];
        _railWaiting.clear();
        const writes = all.map((f) => { try { return f(); } catch { return null; } });
        for (const w of writes) if (typeof w === 'function') w();
    });
}

function _channelRail(grid, offset, count, total, loadNext, old = []) {
    if (!grid) return;
    if (old.length) grid.prepend(...old);
    grid.querySelectorAll('img').forEach((img) => { img.width = 320; img.height = 180; img.loading = 'lazy'; });
    grid._railObserver?.disconnect();
    if (offset === 0) grid._railAuto = 0;
    const panel = grid.closest('.ch-clip-mode') || grid.closest('.ch-tab-panel');
    const bar = panel?.querySelector(':scope > .ch-panel-bar') || grid.closest('.ch-tab-panel')?.querySelector(':scope > .ch-panel-bar');
    if (bar && !bar.querySelector(`[data-rail-for="${grid.id}"]`)) {
        for (const [dir, icon] of [['prev', 'fa-chevron-left'], ['next', 'fa-chevron-right']]) {
            const arrow = document.createElement('button');
            arrow.type = 'button';
            arrow.className = 'ch-rail-arrow';
            arrow.dataset.railFor = grid.id;
            arrow.dataset.dir = dir;
            arrow.setAttribute('aria-label', `${dir === 'prev' ? 'Previous' : 'Next'} ${panel.querySelector('h2')?.textContent || 'items'}`);
            arrow.innerHTML = `<i class="fa-solid ${icon}" aria-hidden="true"></i>`;
            arrow.addEventListener('click', () => grid.scrollBy({ left: (dir === 'prev' ? -1 : 1) * grid.clientWidth * .75, behavior: _channelReduceMotion() ? 'auto' : 'smooth' }));
            bar.append(arrow);
        }
        // Read now, write later (_railFrame): every rail's arrows in one frame, all measured before any is changed.
        const update = () => {
            const overflow = grid.scrollWidth > grid.clientWidth + 2;
            const atStart = grid.scrollLeft < 2;
            const atEnd = grid.scrollLeft + grid.clientWidth >= grid.scrollWidth - 2;
            return () => bar.querySelectorAll(`[data-rail-for="${grid.id}"]`).forEach((arrow) => {
                const hide = !overflow || !grid.getClientRects().length;
                const off = arrow.dataset.dir === 'prev' ? atStart : atEnd;
                if (arrow.hidden !== hide) arrow.hidden = hide;
                if (arrow.disabled !== off) arrow.disabled = off;
            });
        };
        grid.addEventListener('scroll', () => _railFrame(update), { passive: true });
        window.addEventListener('resize', () => _railFrame(update), { passive: true });
        if (typeof ResizeObserver === 'function') { grid._railResize?.disconnect(); grid._railResize = new ResizeObserver(() => _railFrame(update)); grid._railResize.observe(grid); }
        _railFrame(update);
    }
    if (!loadNext || offset + count >= total) return;
    const sentinel = document.createElement('div');
    sentinel.className = 'ch-rail-skeleton';
    // A status, so its name is allowed (axe aria-prohibited-attr on a bare div, the browser check 11-15) and is read out.
    sentinel.setAttribute('role', 'status');
    sentinel.setAttribute('aria-label', 'Loading more items');
    grid.append(sentinel);
    function manual(label) {
        sentinel.classList.remove('is-loading');
        sentinel.classList.add('ch-rail-manual');
        sentinel.removeAttribute('role');
        sentinel.removeAttribute('aria-label');
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'ovk-btn'; button.textContent = label;
        button.addEventListener('click', load, { once: true });
        sentinel.replaceChildren(button);
    }
    async function load() {
        if (!sentinel.isConnected || sentinel.classList.contains('is-loading')) return;
        grid._railObserver?.disconnect();
        sentinel.classList.add('is-loading');
        try { await loadNext(); }
        catch { if (sentinel.isConnected) manual('Try loading more again'); }
    }
    if (typeof window.IntersectionObserver !== 'function') { manual('Load more'); return; }
    // Two more pages come by themselves, then the person asks (12-27, the owner: "since this is infinite scroll without a
    // view more button … it makes it hard to scroll down past to the next section as more shit loads").
    if ((grid._railAuto || 0) >= CHANNEL_AUTO_PAGES) { manual('Show more'); return; }
    const observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) { grid._railAuto = (grid._railAuto || 0) + 1; load(); }
    // 12-13 (the owner: "doom scrollable w/ lazy load"): in a phone's tab the rail is a vertical feed, so the viewport is
    // the root and the next page comes 600 px before the end; in a sideways rail the grid clips it until it is near.
    }, { root: null, rootMargin: '160px' });
    grid._railObserver = observer;
    observer.observe(sentinel);
}
// A section's count beside its heading (ask 355: "View all (96)" was a button of its own).
function _secCount(id, total) {
    const n = document.getElementById(id);
    if (!n) return;
    const v = Number(total) || 0;
    n.textContent = v > 999 ? `${Math.floor(v / 100) / 10}k` : String(v);
    n.hidden = v <= 0;
}

// Recordings in progress (ask 355, "auto update how long they've been live … updating thumbnail … preview"): one clock
// for every such card on the page, ticking each second while one is on screen, and the stream's picture fetched again
// every 30 s (10 s while a pointer rests on it), only while visible and the tab is in front. Nothing runs without them.
let _chRecTimer = 0, _chRecIO = null;
const _chRecSeen = new Set();
function _chRecSince(raw) {
    const s = String(raw || '');
    const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
    return Number.isFinite(t) ? t : 0;
}
function _chRecTick() {
    // The clock stops when no recording card is left on the page; a card off screen or a tab behind costs nothing.
    if (!document.querySelector('.ch-rec-card')) { clearInterval(_chRecTimer); _chRecTimer = 0; _chRecSeen.clear(); return; }
    const cards = [..._chRecSeen].filter((c) => c.isConnected);
    if (!cards.length || document.hidden) return;
    const now = Date.now();
    for (const card of cards) {
        const time = card.querySelector('.ch-rec-time[data-since] .ch-rec-t');
        const since = time ? _chRecSince(time.closest('.ch-rec-time').dataset.since) : 0;
        if (since) time.textContent = formatDuration(Math.max(0, Math.floor((now - since) / 1000)));
        const every = card.matches(':hover') ? 10000 : 30000;
        if (now - (card._ovPicAt || now) >= every && !card._ovPicBusy) _chRecPicture(card);
        if (!card._ovPicAt) card._ovPicAt = now;
    }
}
async function _chRecPicture(card) {
    const id = card.dataset.streamId;
    if (!id) return;
    card._ovPicBusy = true;
    try {
        const s = await api(`/streams/${encodeURIComponent(id)}`);
        const url = s && s.thumbnail_url;
        const img = card.querySelector('.stream-card-thumb > img');
        if (url && img && img.getAttribute('src') !== url) {
            // The next picture loads off screen, then takes the old one's place without a blank frame.
            const next = new Image();
            next.onload = () => { img.src = url; img.style.display = ''; const ph = img.nextElementSibling; if (ph && ph.tagName === 'I') ph.style.display = 'none'; };
            next.src = url;
        }
        if (s && !s.is_live) _chRecSeen.delete(card);
    } catch { /* the next tick tries again */ }
    card._ovPicAt = Date.now();
    card._ovPicBusy = false;
}
function _chRecWatch(root) {
    const cards = root ? [...root.querySelectorAll('.ch-rec-card')] : [];
    if (!cards.length) return;
    if (typeof IntersectionObserver === 'function') {
        if (!_chRecIO) _chRecIO = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) _chRecSeen.add(e.target); else _chRecSeen.delete(e.target); }));
        cards.forEach((c) => _chRecIO.observe(c));
    } else cards.forEach((c) => _chRecSeen.add(c));
    if (!_chRecTimer) _chRecTimer = setInterval(_chRecTick, 1000);
    if (window.ov && ov.scope) ov.scope().onDispose(() => { clearInterval(_chRecTimer); _chRecTimer = 0; _chRecSeen.clear(); if (_chRecIO) { _chRecIO.disconnect(); _chRecIO = null; } });
}

// Channel VOD filter/sort state
let currentChannelVodFilter = null;   // numeric managed stream id or null = all
let currentChannelVodOrder = 'newest'; // newest|oldest|views|peak_viewers
let currentChannelManagedStreams = [];

function _chCardNoteHTML(item) {
    const note = String(item.ai_overview_short || item.ai_overview || '').trim();
    if (!note) return '';
    const el = document.createElement('div'); el.className = 'ch-card-note'; el.textContent = note; return el.outerHTML;
}

async function renderChannelVodsSection(username, liveStreams, vods, meta = {}) {
    const vodsGrid = document.getElementById('ch-vods-grid');
    if (!vodsGrid) return;
    const oldCards = meta.offset > 0 ? [...vodsGrid.children].filter((el) => !el.classList.contains('ch-rail-skeleton')) : [];

    // Render the VOD filter bar if we have managed streams
    const filterBar = document.getElementById('ch-vods-filter-bar');
    if (filterBar && currentChannelManagedStreams.length > 0) {
        const msOptions = currentChannelManagedStreams.map(ms =>
            `<option value="${ms.id}" ${currentChannelVodFilter === ms.id ? 'selected' : ''}>${esc(ms.title || ms.slug || ('Stream #' + ms.id))}</option>`
        ).join('');
        const orderOptions = [
            ['newest', 'Newest first'],
            ['oldest', 'Oldest first'],
            ['views', 'Most views'],
            ['peak_viewers', 'Peak viewers'],
        ].map(([val, label]) =>
            `<option value="${val}" ${currentChannelVodOrder === val ? 'selected' : ''}>${label}</option>`
        ).join('');
        // Ask 355 (2026-11-11, "use icons, buttons"): two icon buttons in the head row, each with the native picker laid
        // over it, so a phone opens its own list and a computer its own menu; the filter shows a dot while it filters.
        const msName = (currentChannelManagedStreams.find((ms) => ms.id === currentChannelVodFilter) || {}).title;
        const orderName = { newest: 'Newest first', oldest: 'Oldest first', views: 'Most views', peak_viewers: 'Peak viewers' }[currentChannelVodOrder] || 'Newest first';
        filterBar.innerHTML = `
            <label class="ch-ib ch-ib-pick${currentChannelVodFilter !== null ? ' is-on' : ''}" title="${esc(currentChannelVodFilter !== null ? `Stream: ${msName || 'one stream'}` : 'All streams')}">
                <i class="fa-solid fa-filter" aria-hidden="true"></i><span class="ch-ib-t">${esc(currentChannelVodFilter !== null ? (msName || 'One stream') : 'All streams')}</span><i class="fa-solid fa-chevron-down ch-ib-caret" aria-hidden="true"></i>
                <select class="ch-vods-filter-select" data-ov-native aria-label="Which stream" onchange="setChannelVodFilter(this.value ? parseInt(this.value) : null)">
                    <option value="" ${currentChannelVodFilter === null ? 'selected' : ''}>All streams</option>
                    ${msOptions}
                </select>
            </label>
            <label class="ch-ib ch-ib-pick" data-order="${esc(currentChannelVodOrder)}" title="${esc(orderName)}">
                <i class="fa-solid ${{ oldest: 'fa-arrow-down-short-wide', views: 'fa-eye', peak_viewers: 'fa-users' }[currentChannelVodOrder] || 'fa-arrow-down-wide-short'}" aria-hidden="true"></i><span class="ch-ib-t">${esc(orderName)}</span><i class="fa-solid fa-chevron-down ch-ib-caret" aria-hidden="true"></i>
                <select class="ch-vods-filter-select" data-ov-native aria-label="Order" onchange="setChannelVodOrder(this.value)">
                    ${orderOptions}
                </select>
            </label>
        `;
        const menu = _chNode('details', 'ch-filter-menu');
        const summary = _chIconButton('summary', 'fa-sliders', 'Sort'); summary.title = 'Sort and filter';
        const controls = _chNode('div', 'ch-tool-menu'); controls.append(...filterBar.children);
        menu.append(summary, controls); filterBar.replaceChildren(menu);
        filterBar.style.display = '';
    } else if (filterBar) {
        filterBar.style.display = 'none';
    }

    // The same channel on OpenVibe.Video (its recordings and clips with AI chapters, captions and playlists), once it
    // has any; Video's channel pages take the usernames Live's links do.
    const videoLink = document.getElementById('ch-vods-video-link');
    if (videoLink) {
        const ok = /^[A-Za-z0-9_]{1,32}$/.test(String(username || '')) && Array.isArray(vods) && vods.length > 0;
        videoLink.style.display = ok ? '' : 'none';
        if (ok) videoLink.href = `https://openvibe.video/@${username}`;
    }

    const pageSize = meta.limit || CHANNEL_VODS_PAGE_SIZE;
    const offset = meta.offset || 0;
    const total = meta.total || vods.length;
    const page = Math.floor(offset / pageSize) + 1;
    let liveVodHtml = '';

    if (offset === 0 && liveStreams.length > 0) {
        for (const ls of liveStreams) {
            try {
                const liveVod = await api(`/vods/stream/${ls.id}/live`);
                if (liveVod && liveVod.vod) {
                    const v = liveVod.vod;
                    // Ask 355: a recording in progress shows the stream's own picture (the recording has none until it
                    // ends), refreshed while it is on screen; its clock runs from the stream's start (_chRecWatch).
                    const pic = ls.thumbnail_url || v.thumbnail_url;
                    liveVodHtml += `
                        <a class="stream-card ch-rec-card is-live" data-stream-id="${esc(String(ls.id))}"${ovViewAttr('vod', v.id)}${typeof previewAttrs === 'function' ? previewAttrs(ls) : ''} href="${videoHref('vod', v.id)}" onclick="return handleLinkClick(event, '${videoHref('vod', v.id)}')">
                            <div class="stream-card-thumb" data-ov-preview-box>
                                ${thumbImg(pic, 'fa-video', v.title, ls.thumbnail_url ? null : `/api/thumbnails/generate/vod/${v.id}`)}
                                ${audioChip(v)}
                                <span class="ch-rec-pill"><span class="ch-rec-dot" aria-hidden="true"></span>Recording</span>
                                <span class="stream-card-viewers ch-rec-time"${ls.started_at ? ` data-since="${esc(ls.started_at)}"` : ''}><i class="fa-solid fa-clock" aria-hidden="true"></i> <span class="ch-rec-t">${formatDuration(v.duration_seconds || 0)}</span></span>
                                <span class="ch-rec-watch" aria-hidden="true"><i class="fa-solid fa-play"></i></span>
                            </div>
                            <div class="stream-card-info">
                                <div class="stream-card-title">${esc(v.title || 'Live Recording')}</div>
                                <div class="stream-card-streamer muted">Recording now · ${esc(ls.title || 'Live Stream')} · ${ovNumber(cardViews(v) || 0)} views${typeof ownWatchedHTML === 'function' ? ownWatchedHTML('vod', v, { channelOwner: username }) : ''}</div>
                            </div>
                        </a>`;
                }
            } catch {}
        }
    }

    if (liveVodHtml || vods.length) {
        const canManage = _channelCanManage(username);
        _selSetContext(canManage, () => _reloadChannelContent(username));
        vodsGrid.innerHTML = liveVodHtml + vods.map(v => _selWrap('vod', v.id, `
            <a class="stream-card"${typeof previewAttrs === 'function' ? previewAttrs(v) : ''}${ovViewAttr('vod', v.id)} href="${videoHref('vod', v.id)}" onclick="return handleLinkClick(event, '${videoHref('vod', v.id)}')">
                <div class="stream-card-thumb" data-ov-preview-box>
                    ${thumbImg(v.thumbnail_url, 'fa-video', v.title, `/api/thumbnails/generate/vod/${v.id}`)}
                    ${_visBadge(v.visibility, v.is_public, canManage)}
                    ${audioChip(v)}
                    ${v.stream_protocol ? protocolBadge(v.stream_protocol) : ''}
                    ${ovViewsBadge(cardViews(v))}<span class="stream-card-duration">${formatDuration(v.duration_seconds || v.duration)}</span>
                </div>
                <div class="stream-card-info">
                    <div class="stream-card-title">${esc(v.title || 'VOD')}</div>
                    <div class="stream-card-streamer muted">${formatDateTime(v.created_at)}${typeof ownWatchedHTML === 'function' ? ownWatchedHTML('vod', v, { channelOwner: username }) : ''}</div>
                    ${_chCardNoteHTML(v)}
                </div>
            </a>
        `, _activeChannelIsOwnerRank || !!v.owner_is_owner)).join('');
        if (typeof hydrateOwnWatched === 'function') hydrateOwnWatched(vodsGrid);
    } else {
        vodsGrid.innerHTML = '<p class="muted">No VODs yet</p>';
    }

    _channelRail(vodsGrid, offset, vods.length, total, () => setChannelVodsPage(page + 1), oldCards);
    _chRecWatch(vodsGrid);
    const all = document.getElementById('ch-vods-all');
    if (all) all.href = `/@${encodeURIComponent(username)}?section=videos`;
    _secCount('ch-vods-n', total);
    document.getElementById('ch-vods-pagination').style.display = 'none';
    _selSyncAllBtns();
}

// Can the current user manage a channel's content (its owner, or any admin)?
// OpenVibe staff badge for a user (admin/owner -> Staff · Admin, mod -> Staff · Mod).
// The streamer's picture in a channel header (the live info bar and the offline header), or the first letter of the
// name when there is none or it fails to load. `path` makes it a link (the live bar); the offline header has none.
function _fillChannelAvatar(el, ch, path) {
    if (!el) return;
    const letter = ((ch.username || '?')[0] || '?').toUpperCase();
    el.textContent = letter;
    if (ch.avatar_url) {
        const img = document.createElement('img');
        img.alt = '';
        // At the drawn size: the original upload can be 3072 px and 3 MB (app.js ovImgW); the original once, then the letter.
        const full = ch.avatar_url;
        img.onerror = () => { if (img.src !== full && !img.dataset.retried) { img.dataset.retried = '1'; img.src = full; return; } el.textContent = letter; };
        img.src = typeof ovImgW === 'function' ? ovImgW(full, 160) : full;
        el.replaceChildren(img);
    }
    if (path) { el.style.cursor = 'pointer'; el.onclick = () => navigate(path); }
}

function _staffBadge(role, isOwner) {
    if (role === 'admin' || isOwner) return '<span class="staff-badge staff-badge-admin" data-tip="Staff - Admin" role="img" aria-label="Staff - Admin"><i class="fa-solid fa-shield-halved" aria-hidden="true"></i></span>';
    if (role === 'global_mod') return '<span class="staff-badge staff-badge-mod" data-tip="Staff - Mod" role="img" aria-label="Staff - Mod"><i class="fa-solid fa-shield" aria-hidden="true"></i></span>';
    return '';
}

function _channelCanManage(username) {
    return !!((currentUser && currentUser.username === username) || _isContentAdmin());
}
// A small visibility badge for a VOD/clip card (shown only to managers).
function _visBadge(visibility, isPublic, canManage) {
    if (!canManage) return '';
    const vis = visibility || (isPublic ? 'public' : 'private');
    if (vis === 'public') return '';
    const label = vis === 'unlisted' ? 'UNLISTED' : 'PRIVATE';
    return `<span class="stream-card-nsfw" style="background:var(--text-muted)">${label}</span>`;
}
// Reload all manageable channel content after a bulk action.
function _reloadChannelContent(username) {
    try { refreshChannelVodsPage(username); } catch { /* */ }
    try { loadChannelPastes(username); } catch { /* */ }
}

function renderChannelClipsSection(username, clips, meta = {}) {
    const clipsGrid = document.getElementById('ch-clips-grid');
    if (!clipsGrid) return;
    const oldCards = meta.offset > 0 ? [...clipsGrid.children].filter((el) => !el.classList.contains('ch-rail-skeleton')) : [];

    const pageSize = meta.limit || CHANNEL_CLIPS_PAGE_SIZE;
    const offset = meta.offset || 0;
    const total = meta.total || clips.length;
    const page = Math.floor(offset / pageSize) + 1;

    if (clips.length) {
        const canManage = _channelCanManage(username);
        _selSetContext(canManage, () => _reloadChannelContent(username));
        clipsGrid.innerHTML = clips.map(cl => _selWrap('clip', cl.id, `
            <a class="stream-card"${typeof previewAttrs === 'function' ? previewAttrs(cl) : ''}${ovViewAttr('clip', cl.id)} href="${videoHref('clip', cl.id)}" onclick="return handleLinkClick(event, '${videoHref('clip', cl.id)}')">
                <div class="stream-card-thumb" data-ov-preview-box>
                    ${thumbImg(cl.thumbnail_url, 'fa-scissors', cl.title, `/api/thumbnails/generate/clip/${cl.id}`)}
                    ${_visBadge(cl.visibility, cl.is_public, canManage)}
                    ${cl.stream_protocol ? protocolBadge(cl.stream_protocol) : ''}
                    ${ovViewsBadge(cardViews(cl))}<span class="stream-card-duration">${formatDuration(cl.duration_seconds)}</span>
                </div>
                <div class="stream-card-info">
                    <div class="stream-card-title">${esc(cl.title || 'Clip')}</div>
                    <div class="stream-card-streamer muted">${formatDateTime(cl.created_at)}${typeof ownWatchedHTML === 'function' ? ownWatchedHTML('clip', cl, {}) : ''}</div>
                    ${_chCardNoteHTML(cl)}
                </div>
            </a>
        `, _activeChannelIsOwnerRank || !!(cl.owner_is_owner || cl.streamer_is_owner))).join('');
        if (typeof hydrateOwnWatched === 'function') hydrateOwnWatched(clipsGrid);
    } else {
        clipsGrid.innerHTML = '<p class="muted">No clips yet</p>';
    }

    _channelRail(clipsGrid, offset, clips.length, total, () => setChannelClipsPage(page + 1), oldCards);
    document.getElementById('ch-clips-pagination').style.display = 'none';
    _selSyncAllBtns();
}

// ── "Clips Taken" tab: filterable clips this streamer created ──
let _clipsTaken = { username: null, sort: 'newest', of: null, includeSelf: false, page: 1, facets: [], total: 0 };
const CLIPS_TAKEN_PAGE_SIZE = 12;
let _clipsTakenRead = 0;

async function loadClipsTaken(username = currentChannelUsername, { reset = false, fromRail = false } = {}) {
    if (!username) return;
    if (reset || _clipsTaken.username !== username) {
        _clipsTaken = { username, sort: 'newest', of: null, includeSelf: false, page: 1, facets: [], total: 0 };
    }
    const st = _clipsTaken, visit = _channelVisit;
    const grid = document.getElementById('ch-clips-grid');
    const offset = (st.page - 1) * CLIPS_TAKEN_PAGE_SIZE;
    const params = new URLSearchParams({ sort: st.sort, limit: String(CLIPS_TAKEN_PAGE_SIZE), offset: String(offset) });
    if (st.of) params.set('of', String(st.of));
    if (st.includeSelf) params.set('includeSelf', '1');
    if (grid && st.page === 1) grid.innerHTML = '<div class="ch-rail-skeleton"></div>';
    const read = ++_clipsTakenRead;
    let data;
    try { data = await api(`/streams/channel/${encodeURIComponent(username)}/clips-taken?${params.toString()}`); }
    catch (err) {
        if (read !== _clipsTakenRead || visit !== _channelVisit || currentChannelUsername !== username) return;
        if (fromRail) throw err; // Keep page one; the rail owns its Retry button.
        if (offset) return; // A background refresh must not clear existing cards.
        if (grid) grid.innerHTML = '<p class="muted">Failed to load clips</p>';
        return;
    }
    if (visit !== _channelVisit || read !== _clipsTakenRead || _clipsTaken.username !== username || currentChannelUsername !== username) return; // navigated away mid-fetch
    st.facets = data.facets || [];
    st.total = data.total || 0;
    _renderClipsTakenBar();
    _renderClipsTakenGrid(username, data);
}

function _renderClipsTakenBar() {
    const bar = document.getElementById('clips-taken-filters');
    if (!bar) return;
    const st = _clipsTaken;
    if (!st.facets.length) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
    bar.style.display = '';
    const sortSel = `<select class="ct-sort" onchange="setClipsTakenSort(this.value)">
            <option value="newest" ${st.sort === 'newest' ? 'selected' : ''}>Newest</option>
            <option value="oldest" ${st.sort === 'oldest' ? 'selected' : ''}>Oldest</option>
            <option value="views" ${st.sort === 'views' ? 'selected' : ''}>Most viewed</option>
        </select>`;
    const allActive = !st.of;
    let badges = `<button class="ct-badge ${allActive ? 'active' : ''}" onclick="setClipsTakenFilter(null,false)">All others</button>`;
    for (const f of st.facets) {
        const active = st.of === f.streamer_id;
        const label = f.is_self ? 'Yourself' : esc(f.display_name || f.username || 'Unknown');
        badges += `<button class="ct-badge ${active ? 'active' : ''} ${f.is_self ? 'ct-self' : ''}" onclick="setClipsTakenFilter(${f.streamer_id}, ${f.is_self ? 'true' : 'false'})">${label} <span class="ct-count">${f.count}</span></button>`;
    }
    bar.innerHTML = `<div class="ct-sort-wrap"><i class="fa-solid fa-arrow-down-wide-short"></i> ${sortSel}</div><div class="ct-badges">${badges}</div>`;
}

function _renderClipsTakenGrid(username, data) {
    const grid = document.getElementById('ch-clips-grid');
    if (!grid) return;
    const clips = data.clips || [];
    const oldCards = data.offset > 0 ? [...grid.children].filter((el) => !el.classList.contains('ch-rail-skeleton')) : [];
    const canManage = _channelCanManage(username);
    // A reload replaces the accumulated rail from page one, without dropping the chosen sort or filter.
    _selSetContext(canManage, () => { _clipsTaken.page = 1; return loadClipsTaken(username); });
    if (!clips.length) {
        grid.innerHTML = '<p class="muted">No clips found for this filter.</p>';
        document.getElementById('ch-clips-pagination').style.display = 'none';
        return;
    }
    grid.innerHTML = clips.map(cl => _selWrap('clip', cl.id, `
            <a class="stream-card"${typeof previewAttrs === 'function' ? previewAttrs(cl) : ''}${ovViewAttr('clip', cl.id)} href="${videoHref('clip', cl.id)}" onclick="return handleLinkClick(event, '${videoHref('clip', cl.id)}')">
                <div class="stream-card-thumb" data-ov-preview-box>
                    ${thumbImg(cl.thumbnail_url, 'fa-scissors', cl.title, `/api/thumbnails/generate/clip/${cl.id}`)}
                    ${_visBadge(cl.visibility, cl.is_public, canManage)}
                    ${ovViewsBadge(cardViews(cl))}
                    <span class="stream-card-duration">${formatDuration(cl.duration_seconds)}</span>
                </div>
                <div class="stream-card-info">
                    <div class="stream-card-title">${esc(cl.title || 'Clip')}</div>
                    <div class="stream-card-streamer muted">${cl.source_streamer_username ? 'of ' + esc(cl.source_streamer_display_name || cl.source_streamer_username) + ' · ' : ''}${formatDateTime(cl.created_at)}${typeof ownWatchedHTML === 'function' ? ownWatchedHTML('clip', cl, {}) : ''}</div>
                    ${_chCardNoteHTML(cl)}
                </div>
            </a>
        `, _activeChannelIsOwnerRank || !!(cl.owner_is_owner || cl.streamer_is_owner))).join('');
    if (typeof hydrateOwnWatched === 'function') hydrateOwnWatched(grid);
    const page = Math.floor((data.offset || 0) / CLIPS_TAKEN_PAGE_SIZE) + 1;
    _channelRail(grid, data.offset || 0, clips.length, data.total || 0, () => setClipsTakenPage(page + 1), oldCards);
    const all = document.getElementById('ch-clips-taken-all');
    if (all) all.href = `/@${encodeURIComponent(username)}?section=clips-taken`;
    _secCount('ch-clips-taken-n', data.total || 0);
    document.getElementById('ch-clips-pagination').style.display = 'none';
    _selSyncAllBtns();
}

function setClipsTakenSort(sort) { _clipsTaken.sort = sort; _clipsTaken.page = 1; loadClipsTaken(_clipsTaken.username); }
function setClipsTakenFilter(of, isSelf) {
    _clipsTaken.of = of || null;
    _clipsTaken.includeSelf = !!isSelf;
    _clipsTaken.page = 1;
    loadClipsTaken(_clipsTaken.username);
}
function setClipsTakenPage(page) { _clipsTaken.page = page; return loadClipsTaken(_clipsTaken.username, { fromRail: true }); }

function renderChannelClipsOfSection(username, clips, meta = {}) {
    const grid = document.getElementById('ch-clips-of-grid');
    const header = document.getElementById('ch-clips-of-header');
    if (!grid) return;
    const oldCards = meta.offset > 0 ? [...grid.children].filter((el) => !el.classList.contains('ch-rail-skeleton')) : [];

    const pageSize = meta.limit || CHANNEL_CLIPS_PAGE_SIZE;
    const offset = meta.offset || 0;
    const total = meta.total || clips.length;
    const page = Math.floor(offset / pageSize) + 1;

    if (!offset) _clipsOfList = { username, page: 1, pending: false };
    if (total === 0) { grid.innerHTML = '<p class="muted">No one has clipped these streams yet</p>'; return; }

    if (clips.length) {
        grid.innerHTML = clips.map(cl => `
            <a class="stream-card"${typeof previewAttrs === 'function' ? previewAttrs(cl) : ''}${ovViewAttr('clip', cl.id)} href="${videoHref('clip', cl.id)}" onclick="return handleLinkClick(event, '${videoHref('clip', cl.id)}')">
                <div class="stream-card-thumb" data-ov-preview-box>
                    ${thumbImg(cl.thumbnail_url, 'fa-scissors', cl.title, `/api/thumbnails/generate/clip/${cl.id}`)}
                    ${cl.stream_protocol ? protocolBadge(cl.stream_protocol) : ''}
                    ${ovViewsBadge(cardViews(cl))}<span class="stream-card-duration">${formatDuration(cl.duration_seconds)}</span>
                </div>
                <div class="stream-card-info">
                    <div class="stream-card-title">${esc(cl.title || 'Clip')}</div>
                    <div class="stream-card-streamer muted">by ${esc(cl.clip_creator_display_name || cl.clip_creator_username || 'Unknown')} &middot; ${formatDateTime(cl.created_at)}</div>
                    ${_chCardNoteHTML(cl)}
                </div>
            </a>
        `).join('');
    } else {
        grid.innerHTML = '<p class="muted">No clips yet</p>';
    }

    _channelRail(grid, offset, clips.length, total, () => setChannelClipsOfPage(page + 1), oldCards);
    const all = document.getElementById('ch-clips-of-all');
    if (all) all.href = `/@${encodeURIComponent(username)}?section=clips`;
    document.getElementById('ch-clips-of-pagination').style.display = 'none';
}

// ── AI Moments on the Clips tab: auto-clips of this channel's streams, after people's clips ──
// Built with DOM nodes (titles come from the AI). Each card says it is an AI clip from this
// streamer's stream; none is credited to a clipper (roadmap 33.4/33.6).
function renderChannelAiClipsSection(username, clips, meta = {}) {
    const section = document.getElementById('ch-ai-clips-section');
    const grid = document.getElementById('ch-ai-clips-grid');
    if (!section || !grid) return;
    const pageSize = meta.limit || CHANNEL_CLIPS_PAGE_SIZE;
    const offset = meta.offset || 0;
    const total = meta.total || clips.length;
    if (!offset) _aiClipList = { username, page: 1, pending: false };
    section.hidden = !(total > 0);
    const old = offset > 0 ? [...grid.children].filter(el => !el.classList.contains('ch-rail-skeleton')) : [];
    grid.textContent = '';
    if (!total) { renderVodsPagination('ch-ai-clips-pagination', 1, 0, pageSize, 'setChannelAiClipsPage', 'AI clips'); return; }
    for (const cl of clips) {
        const href = `${videoHref('clip', Number(cl.id))}`;
        const card = document.createElement('a');
        card.className = 'stream-card';
        if (typeof ovViewsOptedOut !== 'function' || !ovViewsOptedOut()) card.setAttribute('data-ov-view', `media:clip:${Number(cl.id)}`);
        card.href = href;
        card.addEventListener('click', (event) => handleLinkClick(event, href));
        const thumb = document.createElement('div');
        thumb.className = 'stream-card-thumb';
        thumb.innerHTML = thumbImg(cl.thumbnail_url, 'fa-scissors', cl.title, `/api/thumbnails/generate/clip/${Number(cl.id)}`);
        const badge = document.createElement('span');
        badge.className = 'ch-ai-badge';
        badge.textContent = 'AI clip';
        const dur = document.createElement('span');
        dur.className = 'stream-card-duration';
        dur.textContent = formatDuration(cl.duration_seconds);
        thumb.insertAdjacentHTML('beforeend', ovViewsBadge(cardViews(cl)));
        thumb.append(badge, dur);
        const info = document.createElement('div');
        info.className = 'stream-card-info';
        const title = document.createElement('div');
        title.className = 'stream-card-title';
        title.textContent = cl.title || 'AI clip';
        const by = document.createElement('div');
        by.className = 'stream-card-streamer muted';
        by.textContent = `from ${cl.source_streamer_display_name || cl.source_streamer_username || username}'s stream · ${formatDateTime(cl.created_at)}`;
        info.append(title, by);
        if (cl.ai_overview_short || cl.ai_overview) { const note = document.createElement('div'); note.className = 'ch-card-note'; note.textContent = cl.ai_overview_short || cl.ai_overview; info.append(note); }
        card.append(thumb, info);
        grid.append(card);
    }
    _channelRail(grid, offset, clips.length, total, () => setChannelAiClipsPage(Math.floor(offset / pageSize) + 2), old);
    const pager = document.getElementById('ch-ai-clips-pagination'); if (pager) pager.style.display = 'none';
}

async function setChannelAiClipsPage(page) {
    if (!currentChannelUsername) return;
    const safePage = Math.max(1, page | 0);
    const list = _aiClipList, username = currentChannelUsername;
    if (list.username !== username || list.pending || safePage !== list.page + 1) return;
    list.pending = true;
    const offset = (safePage - 1) * CHANNEL_CLIPS_PAGE_SIZE;
    try {
        const data = await api(`/streams/channel/${encodeURIComponent(username)}?aiClipsLimit=${CHANNEL_CLIPS_PAGE_SIZE}&aiClipsOffset=${offset}`);
        if (list !== _aiClipList || username !== currentChannelUsername) return;
        if (!Array.isArray(data?.aiClips)) throw Error('Missing AI clips page');
        renderChannelAiClipsSection(username, data.aiClips, { total: data.aiClipsTotal || 0, limit: CHANNEL_CLIPS_PAGE_SIZE, offset });
        list.page = safePage;
    } finally { list.pending = false; }
}

async function refreshChannelVodsPage(username = currentChannelUsername) {
    if (!username) return;

    const visit = _channelVisit;
    const page = channelVodsPageByUser[username] || 1;
    const limit = CHANNEL_VODS_PAGE_SIZE;
    const offset = (page - 1) * limit;
    const clipPage = channelClipsPageByUser[username] || 1;
    const clipOffset = (clipPage - 1) * CHANNEL_CLIPS_PAGE_SIZE;

    // Build filter/order query params — persist state across pagination
    let extraParams = `&vodOrderBy=${encodeURIComponent(currentChannelVodOrder || 'newest')}`;
    if (currentChannelVodFilter !== null && currentChannelVodFilter !== undefined) {
        extraParams += `&vodManagedStreamId=${encodeURIComponent(currentChannelVodFilter)}`;
    }

    const data = await api(`/streams/channel/${username}?vodLimit=${limit}&vodOffset=${offset}&clipLimit=${CHANNEL_CLIPS_PAGE_SIZE}&clipOffset=${clipOffset}${extraParams}`);
    if (visit !== _channelVisit || username !== currentChannelUsername || page !== (channelVodsPageByUser[username] || 1)) return;
    const liveStreams = (data.streams || []).filter(s => s && s.is_live);
    const totalPages = Math.max(1, Math.ceil((data.vodTotal || 0) / limit));

    if (page > totalPages) {
        channelVodsPageByUser[username] = totalPages;
        return refreshChannelVodsPage(username);
    }

    await renderChannelVodsSection(username, liveStreams, data.vods || [], {
        total: data.vodTotal || (data.vods || []).length,
        limit: data.vodLimit || limit,
        offset: data.vodOffset || offset,
    });

    // Load the channel's Pastes section + (re)start its periodic auto-refresh.
    loadChannelPastes(username);
    _startChannelPastesAutoRefresh(username);
}

/* ── Channel Pastes section (auto-refresh + sortable) ─────────── */
let _channelPastesTimer = null;
const channelPastesSortByUser = Object.create(null);

function _startChannelPastesAutoRefresh(username) {
    if (_channelPastesTimer) clearInterval(_channelPastesTimer);
    _channelPastesTimer = setInterval(() => {
        if (currentChannelUsername !== username) { clearInterval(_channelPastesTimer); _channelPastesTimer = null; return; }
        const rail = document.getElementById('ch-pastes-grid');
        if (rail && (rail.scrollLeft > 0 || rail.querySelectorAll('.ch-paste-card').length > 12)) return;
        loadChannelPastes(username);
    }, 60000);
}

async function loadChannelPastes(username = currentChannelUsername, { append = false } = {}) {
    if (!username) return;
    const grid = document.getElementById('ch-pastes-grid');
    const header = document.getElementById('ch-pastes-header');
    const pager = document.getElementById('ch-pastes-pagination');
    const sortHost = document.getElementById('ch-pastes-sort');
    if (!grid) return;
    const visit = _channelVisit;
    const sort = channelPastesSortByUser[username] || 'newest';
    if (sortHost) {
        const name = sort === 'oldest' ? 'Oldest first' : 'Newest first';
        sortHost.innerHTML = `<label class="ch-ib ch-ib-pick" data-order="${sort}" title="${name}"><i class="fa-solid ${sort === 'oldest' ? 'fa-arrow-down-short-wide' : 'fa-arrow-down-wide-short'}" aria-hidden="true"></i><span class="ch-ib-t">${name}</span><i class="fa-solid fa-chevron-down ch-ib-caret" aria-hidden="true"></i>`
            + `<select class="ch-vods-filter-select" data-ov-native aria-label="Order" onchange="setChannelPastesSort(this.value)"><option value="newest"${sort === 'oldest' ? '' : ' selected'}>Newest first</option><option value="oldest"${sort === 'oldest' ? ' selected' : ''}>Oldest first</option></select></label>`;
    }
    try {
        const oldCards = append ? [...grid.children].filter((el) => !el.classList.contains('ch-rail-skeleton')) : [];
        const offset = append ? oldCards.length : 0;
        const data = await api(`/pastes/by-user/${encodeURIComponent(username)}?limit=12&offset=${offset}&sort=${sort}`);
        if (visit !== _channelVisit || username !== currentChannelUsername || sort !== (channelPastesSortByUser[username] || 'newest')) return;
        const pastes = data.pastes || [];
        if (!pastes.length) {
            if (append) { grid.querySelector('.ch-rail-skeleton')?.remove(); return; }
            // Tab context: keep the panel readable with an empty state.
            grid.style.display = ''; grid.innerHTML = '<p class="muted">No pastes yet</p>';
            if (pager) { pager.style.display = 'none'; pager.innerHTML = ''; }
            return;
        }
        const canManage = !!data.canManage || _channelCanManage(username);
        _selSetContext(canManage, () => _reloadChannelContent(username));
        if (header) header.style.display = '';
        grid.style.display = '';
        grid.innerHTML = pastes.map(p => _selWrap('paste', p.slug, _channelPasteCardHTML(p, canManage), !!(p.owner_is_owner || data.owner_is_owner))).join('');
        _channelPasteTips(grid, pastes, append);
        const total = Number(data.total) || pastes.length;
        _channelRail(grid, offset, pastes.length, total, () => loadChannelPastes(username, { append: true }), oldCards);
        const all = document.getElementById('ch-pastes-all');
        if (all) all.href = `/@${encodeURIComponent(username)}?section=pastes`;
        _secCount('ch-pastes-n', total);
        if (pager) { pager.style.display = 'none'; pager.innerHTML = ''; }
        _selSyncAllBtns();
    } catch (err) { if (append) throw err; } // Let the rail retry its failed page, keeping the cards.
}

function setChannelPastesSort(sort) {
    const u = currentChannelUsername;
    if (!u) return;
    channelPastesSortByUser[u] = sort === 'oldest' ? 'oldest' : 'newest';
    loadChannelPastes(u);
}

// A paste's first lines open openvibe-shared's rich preview on hover and keyboard focus (ov-preview.js), drawn from what
// /pastes/by-user already sent (public/js/paste-preview.js): hovering asks the server nothing, and a paste not everyone
// may open (private, unlisted, locked, one-read, adult) gets no preview.
// The rail's pastes are kept on it (a redraw replaces them, a next page adds to them), so a draw that finishes loading
// after a newer one (another channel, another order) reads what the rail shows now, not what it showed then.
async function _channelPasteTips(grid, pastes, append) {
    const known = append && grid.__ovPastes ? grid.__ovPastes : new Map();
    for (const p of pastes) if (p && p.slug) known.set(p.slug, p);
    grid.__ovPastes = known;
    if (!window.ov || !pastes.some((p) => p && p.type !== 'screenshot')) return;
    try { await Promise.all([ov.loadScript('/js/paste-preview.js'), ov.loadScript('/shared/ov-preview.js')]); } catch { return; }
    if (!window.PastePreview || !grid.isConnected) return;
    for (const card of grid.querySelectorAll('a.ch-paste-card[data-paste]:not([data-ov-preview])')) {
        const p = grid.__ovPastes.get(card.getAttribute('data-paste'));
        const item = p && PastePreview.previewOf(p);
        if (item) card.setAttribute('data-ov-preview', JSON.stringify(item));
    }
    PastePreview.bind(grid, typeof ov.url === 'function' ? ov.url('/shared/ov-preview.css') : '/shared/ov-preview.css');
}

function _channelPasteCardHTML(p, canManage) {
    const isShot = p.type === 'screenshot';
    const vis = (canManage && p.visibility && p.visibility !== 'public')
        ? `<span class="ch-paste-vis">${esc(p.visibility)}</span>` : '';
    const thumb = (isShot && p.screenshot_url)
        ? `<div class="ch-paste-thumb"><img src="${esc(p.screenshot_url)}" alt="" loading="lazy"></div>`
        : `<div class="ch-paste-thumb ch-paste-thumb-icon"><i class="fa-solid ${isShot ? 'fa-image' : 'fa-code'}"></i></div>`;
    const ref = pasteViewAttr(p);
    const count = typeof p.views === 'number' ? p.views : typeof p.views === 'string' && /^\d+$/.test(p.views) ? Number(p.views) : null;
    const known = Number.isSafeInteger(count) && count >= 0;
    // The count place belongs to the card's existing Community ref. Keep a known number as the fallback before Shared
    // draws it; an unknown number is empty, not zero. An unlinked card gets no count place for Shared to fill.
    const countAttr = ref ? ` data-ov-view-count${known ? ` data-ov-views="${count}"` : ''}` : '';
    const viewCount = (ref || known) ? `<span${countAttr}>${known ? `<i class="fa-solid fa-eye" aria-hidden="true"></i> ${count}` : ''}</span>` : '';
    return `<a class="ch-paste-card" href="${esc(pasteHref(p.slug))}" data-paste="${esc(p.slug)}"${ref}>
        ${thumb}
        <div class="ch-paste-info">
            <div class="ch-paste-title">${esc(p.title || 'Untitled')} ${vis}</div>
            <div class="ch-paste-meta muted"><span>${timeAgo(p.created_at)}</span>${viewCount}</div>
            ${(typeof _cardAiHTML === 'function') ? _cardAiHTML(p.ai_summary) : ((p.ai_summary && p.ai_summary.trim()) ? `<div class="card-ai-overview"><i class="fa-solid fa-sparkles"></i> ${esc(p.ai_summary)}</div>` : '')}
        </div>
    </a>`;
}

function setChannelVodFilter(managedStreamId) {
    // Accept null (all streams) or a numeric managed stream id
    currentChannelVodFilter = managedStreamId === null || managedStreamId === '' ? null : (parseInt(managedStreamId, 10) || null);
    channelVodsPageByUser[currentChannelUsername] = 1; // reset to page 1 when filter changes
    refreshChannelVodsPage();
}

function setChannelVodOrder(order) {
    const ALLOWED = ['newest', 'oldest', 'views', 'peak_viewers'];
    currentChannelVodOrder = ALLOWED.includes(order) ? order : 'newest';
    channelVodsPageByUser[currentChannelUsername] = 1; // reset to page 1 when order changes
    refreshChannelVodsPage();
}

async function setChannelVodsPage(page) {
    if (!currentChannelUsername) return;
    const safePage = Math.max(1, page | 0);
    if (safePage === (channelVodsPageByUser[currentChannelUsername] || 1)) return;

    const username = currentChannelUsername, prior = channelVodsPageByUser[username] || 1, visit = _channelVisit;
    channelVodsPageByUser[username] = safePage;
    try { await refreshChannelVodsPage(username); }
    catch (err) {
        if (visit === _channelVisit && channelVodsPageByUser[username] === safePage) channelVodsPageByUser[username] = prior;
        throw err;
    }
}

async function setChannelClipsPage(page) {
    if (!currentChannelUsername) return;
    const safePage = Math.max(1, page | 0);
    if (safePage === (channelClipsPageByUser[currentChannelUsername] || 1)) return;

    const username = currentChannelUsername, prior = channelClipsPageByUser[username] || 1, visit = _channelVisit;
    channelClipsPageByUser[username] = safePage;

    const vodPage = channelVodsPageByUser[currentChannelUsername] || 1;
    const vodOffset = (vodPage - 1) * CHANNEL_VODS_PAGE_SIZE;
    const clipOffset = (safePage - 1) * CHANNEL_CLIPS_PAGE_SIZE;
    let data;
    try { data = await api(`/streams/channel/${username}?vodLimit=${CHANNEL_VODS_PAGE_SIZE}&vodOffset=${vodOffset}&clipLimit=${CHANNEL_CLIPS_PAGE_SIZE}&clipOffset=${clipOffset}`); }
    catch (err) {
        if (visit === _channelVisit && channelClipsPageByUser[username] === safePage) channelClipsPageByUser[username] = prior;
        throw err;
    }
    if (visit !== _channelVisit || username !== currentChannelUsername || channelClipsPageByUser[username] !== safePage) return;
    renderChannelClipsSection(username, data.clips || [], {
        total: data.clipTotal || (data.clips || []).length,
        limit: data.clipLimit || CHANNEL_CLIPS_PAGE_SIZE,
        offset: data.clipOffset || clipOffset,
    });

}

async function setChannelClipsOfPage(page) {
    if (!currentChannelUsername) return;
    const safePage = Math.max(1, page | 0);
    const list = _clipsOfList, username = currentChannelUsername;
    if (username !== list.username || list.pending || safePage !== list.page + 1) return;
    list.pending = true;
    const offset = (safePage - 1) * CHANNEL_CLIPS_PAGE_SIZE;
    try {
        const data = await api(`/streams/channel/${encodeURIComponent(username)}?clipsOfLimit=${CHANNEL_CLIPS_PAGE_SIZE}&clipsOfOffset=${offset}`);
        if (list !== _clipsOfList || username !== currentChannelUsername) return;
        if (!Array.isArray(data?.clipsOfStreams)) throw Error('Missing clips page');
        renderChannelClipsOfSection(username, data.clipsOfStreams, {total: data.clipsOfTotal || 0, limit: CHANNEL_CLIPS_PAGE_SIZE, offset});
        list.page = safePage;
    } finally { list.pending = false; }
}

/** Hide or show the channel page's chat column on desktop (the stream or offline page then takes the full width). Remembered per browser. */
function toggleChannelChat(hide) {
    const page = document.getElementById('page-channel');
    if (!page) return;
    const next = typeof hide === 'boolean' ? hide : !page.classList.contains('chat-collapsed');
    const was = page.classList.contains('chat-collapsed');
    page.classList.toggle('chat-collapsed', next);
    if (was && !next) { page.classList.add('chat-revealing'); setTimeout(() => page.classList.remove('chat-revealing'), 400); }
    const re = document.getElementById('ch-chat-reopen');
    if (re) {
        re.hidden = !next;
        re._ovSince = -1e9; re._ovUnread = 0;   // folded by hand: every message from now on is new (chat.js counts them)
        if (typeof setUnreadBadge === 'function') setUnreadBadge(document.getElementById('ch-reopen-badge'), 0);
    }
    try { localStorage.setItem('ov_ch_chat_hidden', next ? '1' : '0'); } catch { /* private mode */ }
    if (was !== next) window.dispatchEvent(new Event('resize'));   // the player and the diagrams re-measure
}
function _restoreChannelChat() {
    let hidden = false;
    try { hidden = localStorage.getItem('ov_ch_chat_hidden') === '1'; } catch { /* */ }
    toggleChannelChat(hidden);
    const re = document.getElementById('ch-chat-reopen');
    if (re) re._ovSince = 0;   // folded since the page opened: the history coming in is not new
}

/** Fade the tab row's right edge while more tabs are hidden past it. */
function _watchTabsClip() {
    const t = document.getElementById('ch-tabs');
    if (!t || t._ovClipWatch) return;
    t._ovClipWatch = true;
    const upd = () => t.classList.toggle('is-clipped', t.scrollWidth - t.clientWidth - t.scrollLeft > 4);
    t.addEventListener('scroll', upd, { passive: true });
    if ('ResizeObserver' in window) new ResizeObserver(upd).observe(t); else window.addEventListener('resize', upd);
    upd();
    // Stuck to the top (channel.css lifts it with a shadow then): its box sits at its own sticky offset. One check a
    // frame while the page scrolls; the listener leaves with the bar when the channel is swapped out.
    let raf = 0;
    const stuck = () => {
        raf = 0;
        if (!t.isConnected) { window.removeEventListener('scroll', onScroll); return; }
        const top = parseFloat(getComputedStyle(t).top) || 0;
        t.classList.toggle('is-stuck', window.scrollY > 0 && t.getBoundingClientRect().top <= top + 1);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(stuck); };
    window.addEventListener('scroll', onScroll, { passive: true });
    stuck();
}

// A direct visit paints the channel's markup before its data. Until the data (ch-data) channel.css keeps the offline
// header and screen invisible but laid out (a channel's social links add rows nothing can reserve); until the first render, and offline until the "Most watched" block and the discover
// board that land above the tabs (ch-ready), it keeps the tabs out of the layout and the page at full height, so the
// data arriving pushes nothing on screen down. Never longer than 2.5 s after the data.
let _channelReadyTimer = null;
function _channelReady(ready = true) {
    const page = document.getElementById('page-channel');
    if (page) { page.classList.toggle('ch-ready', ready); if (!ready) page.classList.remove('ch-data'); }
    clearTimeout(_channelReadyTimer);
}

/* The channel's next scheduled stream, from OpenVibe.Today (/api/today/channel/:username): "Next stream · Fri, Oct 30,
   8:00 PM · Robot build, part 2 · Remind me". DOM nodes only; hidden when nothing is scheduled or Today is unreachable. */
async function _loadNextStream(username) {
    const box = document.getElementById('ch-next-offline');
    if (!box) return;
    box.hidden = true;
    box.replaceChildren();
    let events = [];
    try {
        const r = await fetch(`/api/today/channel/${encodeURIComponent(username)}`);
        if (r.ok) events = (await r.json()).events || [];
    } catch { /* nothing to show */ }
    if (username !== currentChannelUsername) return;
    const next = events.find((e) => e.status === 'scheduled' || e.status === 'live');
    if (!next) return;
    const when = new Date(next.starts_at);
    let label = '';
    try { label = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(when); } catch { label = when.toLocaleString(); }
    const icon = document.createElement('i');
    icon.className = 'fa-regular fa-calendar';
    icon.setAttribute('aria-hidden', 'true');
    const kicker = document.createElement('span');
    kicker.className = 'ch-next-k';
    kicker.textContent = next.status === 'live' ? 'On now' : 'Next stream';
    const time = document.createElement('time');
    time.dateTime = next.starts_at;
    time.textContent = label;
    const title = document.createElement('span');
    title.className = 'ch-next-t';
    title.textContent = next.title;
    const remind = document.createElement('a');
    remind.className = 'ch-next-a';
    remind.href = next.url;
    remind.target = '_blank';
    remind.rel = 'noopener';
    remind.textContent = 'Remind me';
    box.append(icon, kicker, time, title, remind);
    if (events.length > 1) {
        const more = document.createElement('a');
        more.className = 'ch-next-more';
        more.href = `https://openvibe.today/@${encodeURIComponent(username)}`;
        more.target = '_blank';
        more.rel = 'noopener';
        more.textContent = `+${events.length - 1} more`;
        box.append(more);
    }
    box.hidden = false;
    const aboutNext = document.getElementById('ch-about-next');
    if (aboutNext) { aboutNext.replaceChildren(...Array.from(box.childNodes, n => n.cloneNode(true))); aboutNext.hidden = false; }
}

// The channel's first answers, asked for by the page's own head before any script ran (server/seo/pages.js
// CHANNEL_EARLY, 2026-11-19): taken once, for the same path and while fresh; a miss, a stale one or a failed one
// (null) asks as before.
function _takeEarly(path) {
    const box = window.__ovEarly;
    const e = box && box[path];
    if (!e) return null;
    delete box[path];
    return Date.now() - e.at < 20000 ? e.p : null;
}

// The verified landing and the head's early fetch address the same person.
// Don't consume another owner's response if a handle changes during hydration.
function _profileSubject(username) {
    const pins = new URLSearchParams(location.search).getAll('ov_subject');
    const meta = document.querySelector('meta[name="ov-channel-subject"]');
    const verified = meta?.dataset.channel?.toLowerCase() === username.toLowerCase() ? meta.content : null;
    const sid = pins[0] ?? verified;
    if (sid == null) return null;
    if (pins.length > 1 || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(sid) || (verified && sid !== verified)) {
        throw Object.assign(new Error('Channel not found'), { status: 404 });
    }
    return sid;
}

function _channelRecordKey(username) {
    const sid = _profileSubject(username);
    return sid ? 'by-subject/' + encodeURIComponent(sid) : username;
}

/** The slot this page's address names (/@name/slot): a read that says it also finds an unlisted stream. */
function _slotAsk(lead) {
    const m = /^\/@[^/]+\/([^/?#]+)/.exec(location.pathname);
    return m ? `${lead}slot=${m[1]}` : '';
}

function _channelSlotAddress(username, slot) {
    const sid = _profileSubject(username);
    return channelPath(username, slot) + (sid ? '?ov_subject=' + encodeURIComponent(sid) : '');
}

// Public chat archive (OpenVibe.Chat /logs, plan-public-chat-1218 piece 5): the
// channel's day page for today — the archive's day key is the UTC date, and day
// pages carry previous/next links, so today is the right landing even on a
// quiet day. Linked from both chat headers (live and offline); the fragment's
// placeholder href (the /logs index) stands until a channel loads.
// Both links are hidden in the fragment while Chat keeps those pages off (they answer 404); show them the day it opens them.
function chatHistoryUrlFor(username, when = new Date()) {
    const day = when.toISOString().slice(0, 10);
    return `https://openvibe.chat/logs/@${encodeURIComponent(String(username || ''))}/${day}`;
}
function _applyChatHistoryLinks(username) {
    const href = chatHistoryUrlFor(username);
    for (const id of ['ch-chat-history-live', 'ch-chat-history-offline']) {
        const el = document.getElementById(id);
        if (el) el.href = href;
    }
}

// The channel's answer did not come (a restart, a dropped connection, a busy minute): the visitor stays at this address and the page
// asks again by itself, at once when the connection is back. It used to say "Channel not found" and go to the home page (2027-01-02).
// A page that is already drawn stays as it is and says nothing.
const CHANNEL_AGAIN_MS = [1200, 2500, 5000, 9000, 15000, 20000];
let _channelAgain = null;
function _channelAgainStop() {
    if (!_channelAgain) return;
    clearTimeout(_channelAgain.timer); window.removeEventListener('online', _channelAgain.now);
    _channelAgain = null;
}
function _channelAgainSoon(args, tries, fresh) {
    _channelAgainStop();
    const [username] = args;
    const now = () => {
        _channelAgainStop();
        if (currentChannelUsername !== username || currentPage !== 'channel') return;      // they went on
        if (fresh) currentChannelUsername = null;       // the first drawing of this channel is still to come
        loadChannelPage(...args, tries + 1);
    };
    // A little apart for everyone, so a server that is back is not asked by all at the same moment.
    _channelAgain = { now, timer: setTimeout(now, CHANNEL_AGAIN_MS[Math.min(tries, CHANNEL_AGAIN_MS.length - 1)] * (0.8 + Math.random() * 0.5)) };
    window.addEventListener('online', now);
    if (fresh) _channelAway(tries, now);
}
function _channelAway(tries, now) {
    const page = document.getElementById('page-channel'); if (!page) return;
    let box = document.getElementById('ch-away');
    if (!box) { box = document.createElement('div'); box.id = 'ch-away'; box.className = 'ch-away'; box.setAttribute('role', 'status'); page.prepend(box); }
    const words = navigator.onLine === false ? 'You are offline. This channel opens by itself when you are back.'
        : tries < 2 ? 'One moment, this channel is on its way.' : 'This channel is taking longer than usual. It opens by itself as soon as it can.';
    if (box.dataset.words === words) return;
    box.dataset.words = words;
    const p = document.createElement('p'); p.textContent = words;
    box.replaceChildren(p);
    if (tries < 2) return;
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn btn-outline'; b.textContent = 'Try now'; b.addEventListener('click', () => { if (_channelAgain) _channelAgain.now(); });
    box.append(b);
}

async function loadChannelPage(username, managedStreamRef = null, legacySessionId = null, tries = 0) {
    _channelAgainStop();
    let fresh = false, arrived = false;
    if (typeof activatePrintedPasteCounts === 'function') activatePrintedPasteCounts(document.getElementById('ch-pastes-grid'));
    _restoreChannelChat();
    _watchTabsClip();
    let offlineBlocks = null;
    try {
        const isNewChannel = fresh = currentChannelUsername !== username;
        currentChannelUsername = username;
        _applyChatHistoryLinks(username);
        currentChannelDisplayName = null;
        if (isNewChannel) {
            ++_channelVisit;
            _clipsOfList = { username, page: 1, pending: false };
            _aiClipList = { username, page: 1, pending: false };
            _channelReady(false);
            channelVodsPageByUser[username] = 1;
            channelClipsPageByUser[username] = 1;
            // Reset VOD filter/sort state for fresh channel navigation
            currentChannelVodFilter = null;
            currentChannelVodOrder = 'newest';
        }
        const channelVodPage = channelVodsPageByUser[username] || 1;
        const channelClipPage = channelClipsPageByUser[username] || 1;
        const channelVodOffset = (channelVodPage - 1) * CHANNEL_VODS_PAGE_SIZE;
        const channelClipOffset = (channelClipPage - 1) * CHANNEL_CLIPS_PAGE_SIZE;

        // If managedStreamRef is given on fresh navigation, pass it as a filter for the initial VOD load
        let initialVodExtra = '';
        if (isNewChannel && managedStreamRef) {
            if (/^\d+$/.test(String(managedStreamRef))) {
                initialVodExtra = `&vodManagedStreamId=${encodeURIComponent(managedStreamRef)}`;
            } else {
                initialVodExtra = `&vodManagedStreamSlug=${encodeURIComponent(managedStreamRef)}`;
            }
        }

        // The offline screen's "most watched" (its picture is the page's largest paint) is asked for with the channel,
        // not after it: _fillOfflineExplore takes this answer when it is for the same channel and recent.
        if (isNewChannel) {
            const popularPath = `/streams/channel/${encodeURIComponent(username)}/popular`;
            const early = _takeEarly(popularPath);
            _popularAhead = { username: String(username).toLowerCase(), at: Date.now(), p: early ? early.then((d) => d || api(popularPath).catch(() => null)) : api(popularPath).catch(() => null) };
        }
        // The channel's data address. Never name it channelPath: that is app.js's channelPath(), which this function calls
        // further down (the live branch's name link and its URL fixes); a local of that name made every live channel
        // stop at "d is not a function" before its player started (11-19 to 11-20).
        const channelKey = _channelRecordKey(username);
        // The slot this visit is for, also when it is not a fresh visit (/@name to /@name/slot inside the site, and the
        // polls' and the player's reloads, which pass no slot): an unlisted stream is there only for a read that names
        // its slot. A fresh visit names it already (initialVodExtra), and its address stays the one the page's head asked.
        const slotAsk = initialVodExtra ? '' : (managedStreamRef ? `&slot=${encodeURIComponent(managedStreamRef)}` : _slotAsk('&'));
        const channelApi = `/streams/channel/${channelKey}?vodLimit=${CHANNEL_VODS_PAGE_SIZE}&vodOffset=${channelVodOffset}&clipLimit=${CHANNEL_CLIPS_PAGE_SIZE}&clipOffset=${channelClipOffset}${initialVodExtra}${slotAsk}`;
        const earlyChannel = isNewChannel ? _takeEarly(channelApi) : null;
        const data = (earlyChannel && await earlyChannel) || await api(channelApi);
        if (currentChannelUsername !== username || channelKey !== _channelRecordKey(username)) return;
        arrived = true;
        document.getElementById('ch-away')?.remove();
        const subject = _profileSubject(username);
        if (subject && (data.channel?.subject_id !== subject || data.channel.username?.toLowerCase() !== username.toLowerCase())) {
            throw Object.assign(new Error('Channel not found'), { status: 404 });
        }
        const ch = data.channel;
        // The wallet pill shows this channel's points once they are known (Shared 4.212.0, `purse.streamer`): the
        // channel-points ledger keys a streamer by the owner's numeric user id, ch.user_id, and only now is it here.
        if (ch && currentChannelUsername === username && window.LiveNav) window.LiveNav.setStreamer(ch.user_id);
        if (currentChannelUsername === username) currentChannelDisplayName = ch && (ch.display_name || ch.username);
        // One channel page view counts as one open (Task 14, 12-16); the ref uses the canonical channel name (lower
        // case), so /@Alice and /@alice are one channel item; OpenVibeViews arrives with the shared navbar.
        const channelViewId = String((ch && ch.username) || username).toLowerCase();
        if (isNewChannel && typeof whenOpenVibeViews === 'function') {
            whenOpenVibeViews(function (ov) {
                if (currentChannelUsername !== username) return;
                if (typeof ovViewsOptedOut === 'function' && ovViewsOptedOut()) return;
                try { ov.open({ service: 'live', kind: 'channel', id: channelViewId }); } catch (e) { /* counting is optional */ }
            });
        }
        { const page = document.getElementById('page-channel'); if (page) page.classList.add('ch-data'); if (page && !page.classList.contains('ch-ready')) _channelReadyTimer = setTimeout(_channelReady, 2500); }
        // The tab says whose channel this is, as the server-rendered <title> did (a live stream
        // replaces it with the stream's title in activateChannelStream).
        if (ch && ch.username) setPageTitle(`${ch.display_name || ch.username} (@${ch.username})`);
        if (ch && ch.username) document.querySelectorAll('#page-channel .ch-chat-title').forEach(el => { el.textContent = (ch.display_name || ch.username) + ' chat'; });
        if (typeof applyChatLimits === 'function') applyChatLimits(ch && ch.chat_limits);
        if (typeof setChatLimitsContext === 'function') {
            const _canManageChat = !!(currentUser && ch && (ch.user_id === currentUser.id || currentUser.role === 'admin' || ch.viewer_can_edit_about));
            setChatLimitsContext(ch && ch.id, _canManageChat);
        }
        const streams = data.streams || (data.stream ? [data.stream] : []);
        const vods = data.vods || [];
        const clips = data.clips || [];
        const clipsOfStreams = data.clipsOfStreams || [];
        // About's "Latest videos" / "Popular clips" rows reuse what this load already fetched.
        _aboutRecent = { username, vods: _groupAboutVods(vods).slice(0, 8), clips: clipsOfStreams.slice().sort((a, b) => (cardViews(b) || 0) - (cardViews(a) || 0)).slice(0, 8) };
        _renderAboutRecent();
        const managedStreams = data.managed_streams || [];
        const liveStreams = streams.filter(s => s && s.is_live);
        const restreamLinks = data.restream_links || null;
        const externalViewers = data.external_viewers || null;
        // The player's buttons: the shared player's when the channel answer says so (LIVE_SHARED_PLAYER, stream-player.js)
        window.OV_LIVE_SHARED_PLAYER = data.shared_player === true;

        // Populate managed streams for the VOD filter bar and resolve managedStreamRef → filter ID
        currentChannelManagedStreams = managedStreams;
        if (isNewChannel && managedStreamRef && managedStreams.length > 0) {
            const ref = String(managedStreamRef);
            const resolved = managedStreams.find(ms => String(ms.slug) === ref || String(ms.id) === ref);
            if (resolved) currentChannelVodFilter = resolved.id;
        }

        // Legacy backward compat: resolve ?stream=sessionId to managed stream
        let preferredStreamId = null;
        if (legacySessionId && !managedStreamRef) {
            preferredStreamId = legacySessionId;
        }

        // Stable chat-room key for this channel (used by all initChat calls below).
        _activeChannelUserId = ch.user_id || null;

        // Donation goal widget at the top of chat (works live + offline).
        initGoalWidget(ch.user_id);

        // Reset the channel tabs + render the About tab (About is default/first when set).
        // Weather is rendered on demand inside weather panels (see _fillWeatherPanels).
        _renderChannelAbout(ch, data);
        _applyChannelLanguage(data.language, ch, liveStreams.length > 0);
        _resetChannelTabs(ch);
        _applyChannelTabMeta(data);
        _applyBotEmbed(_botEmbedForLoad(data, liveStreams, managedStreamRef, preferredStreamId, username), username);
        _offerBotBind(username);
        _applyChannelHashTab(liveStreams.length > 0); // deep-link: #ai-timeline / #about / #videos … opens that tab (live: marks it)
        // The Agents tab is revealed only when the channel has agent streams this viewer may see (S2).
        _agentsPaging = { username: null, grid: null };
        try { loadChannelAgents(username); } catch {}
        try { loadMoreChannelAgents = window.loadMoreChannelAgents; } catch {}
        // Reveal the Media Request tab if the streamer has it enabled (non-blocking).
        _initMediaRequestTab(username);

        // Follow button helper
        const setupFollowBtn = (btn) => {
            if (!btn) return;
            if (currentUser && currentUser.username === username) {
                btn.style.display = 'none';
            } else {
                btn.style.display = '';
                btn.classList.toggle('following', ch.is_following);
                btn.innerHTML = ch.is_following
                    ? '<i class="fa-solid fa-check" aria-hidden="true"></i><span>Following</span>'
                    : '<i class="fa-solid fa-heart" aria-hidden="true"></i><span>Follow</span>';
                btn.title = ch.is_following ? 'Unfollow' : 'Follow';
                btn.onclick = () => toggleChannelFollow(username, ch.subject_id);
                btn.onpointerdown = event => {
                    if (event.pointerType === 'touch' && btn.classList.contains('following')) {
                        clearTimeout(btn._unfollowTimer);
                        btn._unfollowTimer = setTimeout(() => btn.classList.add('show-unfollow'), 550);
                    }
                };
                btn.onpointerup = btn.onpointercancel = btn.onpointerleave = () => {
                    clearTimeout(btn._unfollowTimer);
                    setTimeout(() => btn.classList.remove('show-unfollow'), 700);
                };
            }
        };

        _setupChannelMore(ch);
        _setWatchAlert(document.getElementById('ch-watch-chip-live'), ch.username);
        _setWatchAlert(document.getElementById('ch-watch-chip-offline'), ch.username);
        _setChannelPresence(data, liveStreams);

        if (liveStreams.length > 0) {
            // ── LIVE STATE ──
            if (window.ChannelRerun) ChannelRerun.stop(); // a real stream always wins over the rerun
            _offlineView = null; // and an offline status answer still on its way starts no rerun behind it
            document.getElementById('ch-live-area').style.display = '';
            document.getElementById('ch-offline-area').style.display = 'none';
            _setChannelLive(true);
            _placeShareButton('live');
            _setChannelOwnerActions(ch.username);
            updateShareButton(null);
            _channelFooter(true);
            _placeBelowFold();

            // Populate streamer info bar (below video). Avatar image (letter fallback)
            // + display name both link to the channel.
            const _chPath = channelPath(ch.username);
            _fillChannelAvatar(document.getElementById('ch-avatar'), ch, _chPath);
            const _chName = document.getElementById('ch-display-name');
            if (_chName) {
                // Name only — the h2 clips with ellipsis, so the staff badge lives in
                // its own sibling span (below) to stay visible and keep its tooltip.
                _chName.innerHTML = `<a href="${esc(_chPath)}" onclick="event.preventDefault();navigate('${esc(_chPath)}')" style="color:inherit;text-decoration:none"><span${_ovNameAttr(ch)}>${esc(ch.display_name || ch.username)}</span></a>`;
            }
            const _chStaff = document.getElementById('ch-staff-badge');
            if (_chStaff) _chStaff.innerHTML = _staffBadge(ch.role, ch.is_owner);
            _activeChannelIsOwnerRank = !!ch.is_owner;
            const _chUser = document.getElementById('ch-username');
            if (_chUser) _chUser.textContent = '@' + ch.username;
            if (window.ChannelSocials) ChannelSocials.pills(document.getElementById('ch-socials-live'), ch.social_links || []);
            { const _ls0 = liveStreams[0], _liveCat = _ls0 && _ls0.category;
              const _chCat = _channelCategory(ch);
              _setCategoryBadge(document.getElementById('ch-category-badge'), _liveCat || _chCat.value || 'Live',
                  _liveCat ? _isInferredCategory(_ls0) : !!_chCat.value && _chCat.inferred); }
            document.getElementById('ch-follower-count').textContent = `${ch.follower_count || 0} followers`;
            _loadGameBadge(ch.username);
            setupFollowBtn(document.getElementById('ch-btn-follow'));

            // Pick the preferred stream:
            // 0. URL /@username/:managedStreamRef (managed stream deep link)
            // 1. URL ?stream=ID (legacy deep link / shared link)
            // 2. Last viewed stream in this session (sessionStorage)
            // 3. Highest viewer count stream (default)
            let targetStream;
            if (managedStreamRef && !preferredStreamId) {
                const ref = String(managedStreamRef);
                targetStream = liveStreams.find(s =>
                    String(s.managed_stream_slug) === ref || String(s.managed_stream_id) === ref
                );
            }
            if (!targetStream && preferredStreamId) {
                targetStream = liveStreams.find(s => s.id === preferredStreamId);
            }
            if (!targetStream) {
                const lastId = getLastStream(username);
                if (lastId) targetStream = liveStreams.find(s => s.id === lastId);
            }
            if (!targetStream) {
                targetStream = liveStreams.reduce((best, s) =>
                    (s.viewer_count || 0) > (best.viewer_count || 0) ? s : best
                , liveStreams[0]);
                // Clean up stale ?stream= param — the requested stream isn't live
                if (preferredStreamId && targetStream) {
                    const msRef = targetStream.managed_stream_slug || targetStream.managed_stream_id || null;
                    history.replaceState(null, '', _channelSlotAddress(username, msRef));
                }
            }

            // Remember selection and update URL
            rememberLastStream(username, targetStream.id);
            if (!preferredStreamId && liveStreams.length > 1) {
                const msRef = targetStream.managed_stream_slug || targetStream.managed_stream_id || null;
                history.replaceState(null, '', _channelSlotAddress(username, msRef));
            }

            loadLiveStreamTabs(username, targetStream.id, liveStreams);

            // Activate the selected stream
            activateChannelStream(targetStream);

            // Show cumulative viewers across all streams
            updateCumulativeViewers(liveStreams, restreamLinks, externalViewers);
        } else {
            // ── OFFLINE STATE ──
            // The stream that just ended leaves nothing running, as navigating away already does: its player kept
            // asking for that stream's live recording every 20 s (open tabs did so for 12 h after an end, 2026-10-17).
            if (currentStreamId) {
                if (typeof destroyPlayer === 'function') { try { destroyPlayer(); } catch { /* ignore */ } }
                currentStreamId = null;
                currentStreamData = null;
            }
            document.getElementById('ch-live-area').style.display = 'none';
            document.getElementById('ch-offline-area').style.display = '';
            _channelFooter(false);
            _setChannelLive(false);
            _placeShareButton('offline');
            _setChannelOwnerActions(ch.username);
            updateShareButton(null);
            _wireCamButton();
            _updateCamButton(null);
            _placeBelowFold();

            // Populate offline header
            _fillChannelAvatar(document.getElementById('ch-avatar-offline'), ch);
            document.getElementById('ch-display-name-offline').innerHTML = `<span${_ovNameAttr(ch)}>${esc(ch.display_name || ch.username)}</span> ${_staffBadge(ch.role, ch.is_owner)}`;
            _activeChannelIsOwnerRank = !!ch.is_owner;
            document.getElementById('ch-username-offline').textContent = '@' + ch.username;
            document.getElementById('ch-description-offline').textContent = ch.description || '';
            if (window.ChannelSocials) ChannelSocials.pills(document.getElementById('ch-socials-offline'), ch.social_links || []);
            _loadNextStream(ch.username);
            document.getElementById('ch-follower-count-offline').textContent = `${ch.follower_count || 0} followers`;
            _setWatchAlert(document.getElementById('ch-watch-offline'), ch.username);
            _loadGameBadge(ch.username);
            { const _chCat = _channelCategory(ch); _setCategoryBadge(document.getElementById('ch-category-badge-offline'), _chCat.value || 'Offline', !!_chCat.value && _chCat.inferred); }
            setupFollowBtn(document.getElementById('ch-btn-follow-offline'));

            // Customizable offline screen (image / video / custom HTML)
            offlineBlocks = _renderOfflineScreen(ch, data);

            // Offline: join the streamer's PERSISTENT chat room (not global) so
            // viewers can keep chatting + see history while the streamer is offline.
            withChatUi(() => initChat(null, ch.user_id));

            // Hide stream tabs on offline channels
            const tabsC = document.getElementById('live-stream-tabs');
            if (tabsC) tabsC.style.display = 'none';

            // Poll for when streamer comes online
            startOfflineStatusPoll(username);
        }

        await renderChannelVodsSection(username, liveStreams, vods, {
            total: data.vodTotal || vods.length,
            limit: data.vodLimit || CHANNEL_VODS_PAGE_SIZE,
            offset: data.vodOffset || channelVodOffset,
        });

        // Clips section (clips BY this user)
        if (!_chTabLoaded.clipsTaken) renderChannelClipsSection(username, clips, {
            total: data.clipTotal || clips.length,
            limit: data.clipLimit || CHANNEL_CLIPS_PAGE_SIZE,
            offset: data.clipOffset || channelClipOffset,
        });

        // Clips OF this user's streams (by other users)
        renderChannelClipsOfSection(username, clipsOfStreams, {
            total: data.clipsOfTotal || clipsOfStreams.length,
            limit: data.clipsOfLimit || CHANNEL_CLIPS_PAGE_SIZE,
            offset: data.clipsOfOffset || 0,
        });
        // …then what the AI cut from them, labelled as such
        renderChannelAiClipsSection(username, data.aiClips || [], {
            total: data.aiClipsTotal || (data.aiClips || []).length,
            limit: data.aiClipsLimit || CHANNEL_CLIPS_PAGE_SIZE,
            offset: data.aiClipsOffset || 0,
        });

        // Analytics is loaded lazily when its tab is first opened (see switchChannelTab).
        Promise.resolve(offlineBlocks).catch(() => {}).then(() => _channelReady());

    } catch (e) {
        if (currentChannelUsername !== username) return;      // an older channel's late failure is not this page's
        if (!(e && e.status === 404) && !arrived) { console.warn('Channel load:', e && (e.status || e.name || e.message)); _channelAgainSoon([username, managedStreamRef, legacySessionId], tries, fresh); return; }
        document.getElementById('ch-away')?.remove();
        _channelReady();
        if (e && e.status === 404) {
            // Nobody has this name: say so at this address (the server answered it 404 too), not a toast and the home page.
            currentChannelUsername = null;
            showNotFound({ title: `No channel called @${username}`, message: 'Nobody streams under this name. The link may be mistyped, or the account was renamed or removed.' });
            return;
        }
        // The channel is here and one part of it could not be drawn: the rest stays (ov-rum reports the line below).
        console.error('Channel load error:', e);
    }
}

// ── Channel Analytics ────────────────────────────────────────
let _chAnalyticsChart = null;
let currentChannelDisplayName = null;

// The open channel's display spelling, for that channel only. Handles compare without case: the address may say
// /@Goosely while the channel's handle (what callers pass) is goosely. Any other channel gets null.
function channelDisplayNameFor(username) {
    if (!username || !currentChannelDisplayName || !currentChannelUsername) return null;
    return String(currentChannelUsername).toLowerCase() === String(username).toLowerCase() ? currentChannelDisplayName : null;
}

// Each load takes a number; an answer that arrives after a newer load began (another channel opened, another period
// picked) paints nothing, so a slow answer for one channel never lands on the next channel's page.
let _chAnalyticsSeq = 0;
const _chAnalyticsCurrent = (seq, username) => seq === _chAnalyticsSeq && !!currentChannelUsername
    && String(currentChannelUsername).toLowerCase() === String(username).toLowerCase();

async function loadChannelAnalytics(username, days = 30) {
    const seq = ++_chAnalyticsSeq;
    try {
        const res = await fetch(`/api/analytics/channel/${encodeURIComponent(username)}?days=${days}`);
        if (!res.ok || !_chAnalyticsCurrent(seq, username)) return; // silently skip if no data
        const data = await res.json();
        if (!_chAnalyticsCurrent(seq, username)) return;
        const displayName = channelDisplayNameFor(username);

        const header = document.getElementById('ch-analytics-header');
        const section = document.getElementById('ch-analytics-section');
        if (!header || !section) return;

        const { summary, streams, all_time } = data;
        const hours = document.getElementById('ch-person-hours');
        if (hours && username === currentChannelUsername && all_time && all_time.total_duration_seconds != null) hours.textContent = `${ovNumber(Math.round(Number(all_time.total_duration_seconds) / 3600))} hours streamed`;
        if (!summary || (!summary.total_streams && !all_time?.total_streams)) return;

        header.style.display = '';
        section.style.display = '';

        // Period toggle buttons
        const periodBtns = document.getElementById('ch-analytics-period-btns');
        if (periodBtns && !periodBtns._wired) {
            periodBtns._wired = true;
            periodBtns.addEventListener('click', e => {
                const btn = e.target.closest('[data-days]');
                if (!btn) return;
                periodBtns.querySelectorAll('.btn').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                // Wired once for the page: the period applies to the channel open now, not the first one opened.
                if (currentChannelUsername) loadChannelAnalytics(currentChannelUsername, parseInt(btn.dataset.days));
            });
        }

        // Stat cards
        const cards = document.getElementById('ch-analytics-cards');
        const s = summary;
        const statItems = [
            { value: s.total_streams || 0, label: 'Streams' },
            { value: formatDurationShort(s.total_duration_seconds || 0), label: 'Stream Time' },
            { value: s.peak_viewers || 0, label: 'Peak Viewers' },
            { value: s.avg_viewers_per_stream != null ? s.avg_viewers_per_stream : '—', label: 'Avg Viewers' },
            { value: s.total_messages || 0, label: 'Chat Messages' },
            { value: s.total_unique_chatters || 0, label: 'Unique Chatters' },
        ];
        // The channel's numbers on OpenVibe.Report (12-13, the owner: "interconnect w OV.Report"): everything open about it,
        // every show written up, the latest show's recap.
        let more = document.getElementById('ch-analytics-more');
        if (!more && cards && cards.parentNode) { more = document.createElement('p'); more.id = 'ch-analytics-more'; more.className = 'ch-analytics-more'; cards.parentNode.insertBefore(more, cards.nextSibling); }
        if (more) {
            const u = encodeURIComponent(username);
            const last = Array.isArray(streams) && streams.length ? streams[0] : null;
            more.innerHTML = `<a href="https://openvibe.report/u/${u}"><i class="fa-solid fa-chart-column" aria-hidden="true"></i> All of @${esc(displayName || username)} on OpenVibe.Report</a>`
                + `<a href="https://openvibe.report/rundown/s/${u}"><i class="fa-solid fa-newspaper" aria-hidden="true"></i> Every show written up</a>`
                + (last && last.id ? `<a href="https://openvibe.report/after-show/${encodeURIComponent(last.id)}"><i class="fa-solid fa-clapperboard" aria-hidden="true"></i> The latest show's recap</a>` : '');
        }
        cards.innerHTML = statItems.map(i => `
            <div class="analytics-stat-card">
                <div class="stat-value">${typeof i.value === 'number' ? i.value.toLocaleString() : i.value}</div>
                <div class="stat-label">${i.label}</div>
            </div>
        `).join('');

        // Recent streams table
        const tableWrap = document.getElementById('ch-streams-table-wrap');
        const tbody = document.getElementById('ch-streams-tbody');
        if (streams && streams.length) {
            tableWrap.style.display = '';
            tbody.innerHTML = streams.slice(0, 20).map(st => `
                <tr>
                    <td>${formatDate(st.started_at)}</td>
                    <td>${esc(st.title || 'Untitled')}</td>
                    <td>${formatDuration(st.duration_seconds || 0)}</td>
                    <td>${st.peak_viewers ?? '—'}</td>
                    <td>${st.avg_viewers != null ? (Math.round(st.avg_viewers * 10) / 10) : '—'}</td>
                    <td>${st.total_messages ?? '—'}</td>
                </tr>
            `).join('');
        } else {
            tableWrap.style.display = 'none';
        }

        // Viewer chart for most recent stream with snapshots
        const chartWrap = document.getElementById('ch-viewer-chart-wrap');
        if (streams && streams.length) {
            // Load chart data for the most recent stream
            try {
                const sRes = await fetch(`/api/analytics/stream/${streams[0].id}`);
                if (sRes.ok && _chAnalyticsCurrent(seq, username)) {
                    const sData = await sRes.json();
                    if (!_chAnalyticsCurrent(seq, username)) return;
                    if (sData.viewer_chart && sData.viewer_chart.length > 1) {
                        await renderViewerChart(sData, streams[0]);
                        chartWrap.style.display = '';
                    } else {
                        chartWrap.style.display = 'none';
                    }
                }
            } catch { chartWrap.style.display = 'none'; }
        } else {
            chartWrap.style.display = 'none';
        }

    } catch (err) {
        console.error('[Analytics] Load error:', err);
    }
}

async function renderViewerChart(data, stream) {
    // Lazy-load Chart.js if not already loaded
    if (typeof Chart === 'undefined') {
        await new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = 'https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js';
            s.onload = resolve;
            s.onerror = reject;
            document.head.appendChild(s);
        });
    }

    const canvas = document.getElementById('ch-viewer-chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    // Destroy previous chart
    if (_chAnalyticsChart) { _chAnalyticsChart.destroy(); _chAnalyticsChart = null; }

    const title = document.getElementById('ch-chart-title');
    if (title) title.textContent = `Viewers — ${esc(stream.title || 'Latest Stream')}`;

    const points = data.viewer_chart;
    const labels = points.map(p => {
        const d = new Date(p.t);
        return ovDateText(d, [], { hour: '2-digit', minute: '2-digit' });
    });

    _chAnalyticsChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels,
            datasets: [{
                label: 'Viewers',
                data: points.map(p => p.v),
                borderColor: 'rgba(99, 102, 241, 1)',
                backgroundColor: 'rgba(99, 102, 241, 0.1)',
                fill: true,
                tension: 0.3,
                pointRadius: 0,
                borderWidth: 2,
            }],
        },
        options: {
            responsive: true,
            maintainAspectRatio: true,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        title: items => points[items[0].dataIndex]
                            ? new Date(points[items[0].dataIndex].t).toLocaleTimeString()
                            : '',
                    },
                },
            },
            scales: {
                x: {
                    ticks: { color: '#888', maxTicksLimit: 10, font: { size: 11 } },
                    grid: { color: 'rgba(255,255,255,0.05)' },
                },
                y: {
                    beginAtZero: true,
                    ticks: { color: '#888', precision: 0, font: { size: 11 } },
                    grid: { color: 'rgba(255,255,255,0.05)' },
                },
            },
        },
    });
}

function formatDurationShort(seconds) {
    if (!seconds) return '0m';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
}

function formatDate(dateStr) {
    if (!dateStr) return '—';
    const d = new Date(dateStr);
    return ovDateText(d, undefined, { month: 'short', day: 'numeric' });
}

/**
 * Format uptime from a started_at timestamp to a short human string (e.g. "2h 14m").
 */
/* formatUptime lived here a second time, and because it was declared later it was the one that
   actually ran. It was the worse of the two: it appended 'Z' unconditionally, so any timestamp
   that already carried a T or an offset became Invalid Date and rendered as an empty string, and
   it dropped seconds entirely — a stream ten seconds old showed "0m". The version near the top of
   this file handles both shapes and keeps seconds; it is now the only one. */

/**
 * Show/hide the stream switch loading overlay on the video container.
 */
function showStreamSwitchOverlay(show) {
    const el = document.getElementById('stream-switch-overlay');
    if (!el) return;
    if (show) {
        el.classList.add('visible');
    } else {
        el.classList.remove('visible');
    }
}

/**
 * Remember the last viewed stream for a channel (sessionStorage).
 */
function rememberLastStream(username, streamId) {
    try { sessionStorage.setItem(`last-stream:${username}`, String(streamId)); } catch {}
}
function getLastStream(username) {
    try { const v = sessionStorage.getItem(`last-stream:${username}`); return v ? parseInt(v) : null; } catch { return null; }
}

/**
 * Auto-scroll the active tab into view within the tab bar.
 */
let _lastScrolledTab = '';
function scrollActiveTabIntoView() {
    const active = document.querySelector('.live-tab.active');
    if (active) active.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
}

/**
 * The channel's Share button (the one share sheet every OpenVibe site opens, openvibe-shared 4.114.0).
 *
 * Where it sits: in the stream's own action row (the info bar under the player) while the channel is live, and in
 * the header's actions when the channel is not, so the channel page always has one Share button and never two.
 *
 * What it shares: the channel's own address, its name and its description. While a recording plays (the DVR), the
 * recording's own page on OpenVibe.Video is what is shared, so the sheet can offer "Start at …" on the player.
 */
function _placeShareButton(where) {
    const b = document.getElementById('ch-btn-share');
    if (!b) return;
    const live = where !== 'offline';
    const host = live ? document.getElementById('ch-share-slot') : document.querySelector('#ch-offline-area .ch-actions');
    if (!host) return;
    if (b.parentElement !== host) {
        if (live) host.appendChild(b);
        else host.insertBefore(b, document.getElementById('ch-btn-follow-offline').nextSibling);
    }
    // The Ask your agent chip (openvibe-shared 4.135.0) sits beside Share, in the same row, live or offline.
    const ask = document.getElementById('ch-ask-slot');
    if (ask && ask.parentElement !== host) host.insertBefore(ask, b.nextSibling);
    ask?.querySelector('.ovk-ask')?.setAttribute('aria-label', 'Ask your agent');
    const more = document.getElementById('ch-more');
    const moreHost = live ? document.querySelector('#ch-info-bar .ch-info-bar-right') : host;
    if (more && more.parentElement !== moreHost) moreHost.appendChild(more);
    b.className = 'ovk-btn ovk-btn--quiet ch-action';
    b.title = live ? 'Share this stream' : 'Share this channel';
}
function _setChannelOwnerActions(username) {
    const own = !!(currentUser && currentUser.username === username);
    const live = document.getElementById('ch-live-area').style.display !== 'none';
    const row = document.querySelector(live ? '#ch-info-bar .ch-info-bar-right' : '#ch-offline-area .ch-actions');
    for (const id of ['ch-owner-edit', 'ch-owner-live']) document.getElementById(id)?.remove();
    document.getElementById('ch-btn-follow').hidden = own;
    document.getElementById('ch-btn-follow-offline').hidden = own;
    const ask = document.getElementById('ch-ask-slot');
    const more = document.getElementById('ch-more');
    if (ask) ask.hidden = own;
    if (more) more.hidden = own;
    // The owner's row wraps on a narrow phone (channel.css .ch-actions--owner; UI note #184).
    for (const r of document.querySelectorAll('#ch-info-bar .ch-info-bar-right, #ch-offline-area .ch-actions')) r.classList.toggle('ch-actions--owner', own && r === row);
    if (!own || !row) return;
    for (const [id, label, icon, path, primary] of [
        ['ch-owner-edit', 'Edit channel', 'fa-pen', '/dashboard', false],
        ['ch-owner-live', 'Go live', 'fa-video', '/broadcast', true],
    ]) {
        const button = document.createElement('button');
        button.id = id;
        button.type = 'button';
        button.className = `ovk-btn ch-action${primary ? ' ch-action--primary' : ''}`;
        button.innerHTML = `<i class="fa-solid ${icon}" aria-hidden="true"></i><span>${label}</span>`;
        button.addEventListener('click', () => navigate(path));
        row.append(button);
    }
}

/** The channel's own address, with no section: what Share, history and announced links carry (ask 285). */
function _channelAddress() {
    const sid = new URLSearchParams(location.search).get('ov_subject');
    return `${location.origin}${location.pathname}` + (/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(sid) ? '?ov_subject=' + sid : '');
}

/** What the channel's Share button shares: the address, the name, a line about it, and the picture. */
function updateShareButton(stream) {
    const b = document.getElementById('ch-btn-share');
    if (!b) return;
    const dvr = (typeof dvrState !== 'undefined' && dvrState) ? dvrState : null;
    const recording = dvr && dvr.active && dvr.vodId ? videoHref('vod', dvr.vodId) : '';
    b.dataset.url = recording || _channelAddress();
    const s = stream || currentStreamData || null;
    const name = (s && (s.display_name || s.username)) || '';
    const title = (s && s.title) || name || document.title;
    b.dataset.title = title;
    const text = (s && s.description ? String(s.description) : '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (text) b.dataset.text = text; else b.removeAttribute('data-text');
    const face = document.querySelector('#ch-avatar img, #ch-avatar-offline img');
    if (face && face.src) b.dataset.image = face.src; else b.removeAttribute('data-image');
    if (recording) b.dataset.timeFrom = '#video-element'; else b.removeAttribute('data-time-from');
}

// The DVR found the stream's recording: what the Share button shares is now the recording's own page.
document.addEventListener('ov-live:dvr-ready', () => updateShareButton(currentStreamData));

/**
 * Load tabs for the current channel's live streams.
 * Shows tabs when the channel has multiple concurrent streams.
 * Each tab shows: number badge, live dot, title, viewers, uptime.
 * Supports keyboard navigation (arrow keys) between tabs.
 */
function loadLiveStreamTabs(currentUsername, activeStreamId, channelStreams = []) {
    const tabsContainer = document.getElementById('live-stream-tabs');
    const tabsScroll = document.getElementById('live-tabs-scroll');
    const pageEl = document.getElementById('page-channel');
    if (!tabsContainer || !tabsScroll) return;

    // Only show tabs if the channel has more than one concurrent live stream
    const filtered = channelStreams.filter(s =>
        !s.username || s.username.toLowerCase() === currentUsername.toLowerCase()
    );
    if (filtered.length <= 1) {
        tabsContainer.style.display = 'none';
        if (pageEl) pageEl.classList.remove('has-live-tabs');
        return;
    }

    tabsContainer.style.display = '';
    if (pageEl) pageEl.classList.add('has-live-tabs');

    // Per-slot count includes external (Twitch/Kick/YouTube) viewers when the server
    // provides it; the summary sums those so tabs + total agree.
    const tabViewers = (s) => (s.total_viewer_count != null ? s.total_viewer_count : (s.viewer_count || 0) + (Number(s.ai_viewer_count) || 0));
    const tabAi = (s) => Math.max(0, Number(s.ai_viewer_count) || 0);
    const totalViewers = filtered.reduce((sum, s) => sum + tabViewers(s), 0);

    tabsScroll.innerHTML = filtered.map((s, idx) => {
        const isActive = s.id === activeStreamId;
        const title = s.title || `Stream ${idx + 1}`;
        const viewers = tabViewers(s);
        const ai = tabAi(s);
        // Chat's live count is OpenVibe's people only (chat.js updateTabViewerCount): the rest of the number (restreams,
        // counted AI viewers) rides on the tab so a chat update does not drop it.
        const rest = Math.max(0, Number(viewers) - (Number(s.viewer_counts?.native ?? s.viewer_count) || 0));
        const uptime = formatUptime(s.started_at);
        const uptimeTag = uptime ? `<span class="live-tab-uptime"><i class="fa-solid fa-clock"></i> ${uptime}</span>` : '';
        const sep = idx > 0 ? '<span class="live-tab-separator" aria-hidden="true"></span>' : '';
        return `${sep}<button class="live-tab ${isActive ? 'active' : ''}"
                    onclick="switchToLiveStream('${esc(currentUsername)}', ${s.id}, this)"
                    data-stream-id="${s.id}" data-username="${esc(currentUsername)}" data-rest="${rest}"
                    role="tab" aria-selected="${isActive}" tabindex="${isActive ? '0' : '-1'}"
                    title="${esc(title)} — ${viewers} viewer${viewers !== 1 ? 's' : ''}${ai > 0 ? ` · ${ai} AI` : ''}${uptime ? ' — Live for ' + uptime : ''}">
            <span class="live-tab-dot"></span>
            <span class="live-tab-title">${esc(title)}</span>
            <span class="live-tab-viewers"><i class="fa-solid fa-user-group"></i> <span class="live-tab-n">${viewers}</span>${ai > 0 ? ` <small class="live-tab-ai">· ${ai} AI</small>` : ''}</span>
            ${uptimeTag}
        </button>`;
    }).join('') +
    `<span class="live-tabs-summary" title="${totalViewers} viewers across ${filtered.length} streams">
        <i class="fa-solid fa-tower-broadcast"></i> <strong>${filtered.length}</strong> streams &middot;
        <i class="fa-solid fa-user-group"></i> <strong>${totalViewers}</strong> total
    </span>`;

    // Auto-scroll the active tab into view, but only when it actually changed. This render runs
    // on the 15-second channel poll (every 2 seconds during a go-live burst), and smooth-scrolling
    // the strip on every tick moved it under the reader's finger for no reason.
    const activeNow = document.querySelector('.live-tab.active')?.dataset.username || '';
    if (activeNow !== _lastScrolledTab) { _lastScrolledTab = activeNow; requestAnimationFrame(scrollActiveTabIntoView); }

    // Setup keyboard navigation (arrow keys between tabs)
    setupTabKeyboardNav(tabsScroll, currentUsername);
}

/**
 * Keyboard navigation for stream tabs — left/right arrows move between tabs.
 */
function setupTabKeyboardNav(container, username) {
    // Remove old listener if any
    if (container._tabKeyHandler) container.removeEventListener('keydown', container._tabKeyHandler);
    container._tabKeyHandler = (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        const tabs = Array.from(container.querySelectorAll('.live-tab'));
        if (!tabs.length) return;
        const currentIdx = tabs.findIndex(t => t === document.activeElement);
        if (currentIdx === -1) return;
        e.preventDefault();
        const nextIdx = e.key === 'ArrowRight'
            ? (currentIdx + 1) % tabs.length
            : (currentIdx - 1 + tabs.length) % tabs.length;
        tabs[currentIdx].setAttribute('tabindex', '-1');
        tabs[nextIdx].setAttribute('tabindex', '0');
        tabs[nextIdx].focus();
    };
    container.addEventListener('keydown', container._tabKeyHandler);
}

/**
 * Update cumulative viewer display below the video player.
 * Shows total viewers across all streams + external platforms, and share button.
 */
// ── Weather Widget ───────────────────────────────────────────
const WMO_WEATHER = {
    0: { label: 'Clear', icon: 'fa-sun', iconNight: 'fa-moon' },
    1: { label: 'Mostly Clear', icon: 'fa-sun', iconNight: 'fa-moon' },
    2: { label: 'Partly Cloudy', icon: 'fa-cloud-sun', iconNight: 'fa-cloud-moon' },
    3: { label: 'Overcast', icon: 'fa-cloud' },
    45: { label: 'Fog', icon: 'fa-smog' },
    48: { label: 'Rime Fog', icon: 'fa-smog' },
    51: { label: 'Light Drizzle', icon: 'fa-cloud-rain' },
    53: { label: 'Drizzle', icon: 'fa-cloud-rain' },
    55: { label: 'Heavy Drizzle', icon: 'fa-cloud-showers-heavy' },
    56: { label: 'Freezing Drizzle', icon: 'fa-icicles' },
    57: { label: 'Heavy Freezing Drizzle', icon: 'fa-icicles' },
    61: { label: 'Light Rain', icon: 'fa-cloud-rain' },
    63: { label: 'Rain', icon: 'fa-cloud-showers-heavy' },
    65: { label: 'Heavy Rain', icon: 'fa-cloud-showers-heavy' },
    66: { label: 'Freezing Rain', icon: 'fa-icicles' },
    67: { label: 'Heavy Freezing Rain', icon: 'fa-icicles' },
    71: { label: 'Light Snow', icon: 'fa-snowflake' },
    73: { label: 'Snow', icon: 'fa-snowflake' },
    75: { label: 'Heavy Snow', icon: 'fa-snowflake' },
    77: { label: 'Snow Grains', icon: 'fa-snowflake' },
    80: { label: 'Light Showers', icon: 'fa-cloud-rain' },
    81: { label: 'Showers', icon: 'fa-cloud-showers-heavy' },
    82: { label: 'Heavy Showers', icon: 'fa-cloud-showers-heavy' },
    85: { label: 'Light Snow Showers', icon: 'fa-snowflake' },
    86: { label: 'Heavy Snow Showers', icon: 'fa-snowflake' },
    95: { label: 'Thunderstorm', icon: 'fa-cloud-bolt' },
    96: { label: 'Thunderstorm w/ Hail', icon: 'fa-cloud-bolt' },
    99: { label: 'Thunderstorm w/ Heavy Hail', icon: 'fa-cloud-bolt' },
};

function getWeatherInfo(code, isDay = true) {
    const w = WMO_WEATHER[code] || { label: 'Unknown', icon: 'fa-cloud' };
    const icon = (!isDay && w.iconNight) ? w.iconNight : w.icon;
    return { label: w.label, icon };
}

function formatHour(isoTime, utcOffsetSec) {
    // Open-Meteo times are naive (no TZ) in the streamer's local timezone.
    // Append the streamer's UTC offset so JS parses them correctly,
    // then getHours() returns the viewer's local hour automatically.
    let d;
    if (utcOffsetSec != null) {
        const sign = utcOffsetSec >= 0 ? '+' : '-';
        const abs = Math.abs(utcOffsetSec);
        const hh = String(Math.floor(abs / 3600)).padStart(2, '0');
        const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, '0');
        d = new Date(isoTime + sign + hh + ':' + mm);
    } else {
        d = new Date(isoTime);
    }
    const h = d.getHours();
    if (h === 0) return '12am';
    if (h === 12) return '12pm';
    return h > 12 ? `${h - 12}pm` : `${h}am`;
}

function isCurrentHour(isoTime, utcOffsetSec) {
    let d;
    if (utcOffsetSec != null) {
        const sign = utcOffsetSec >= 0 ? '+' : '-';
        const abs = Math.abs(utcOffsetSec);
        const hh = String(Math.floor(abs / 3600)).padStart(2, '0');
        const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, '0');
        d = new Date(isoTime + sign + hh + ':' + mm);
    } else {
        d = new Date(isoTime);
    }
    const now = new Date();
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth()
        && d.getDate() === now.getDate() && d.getHours() === now.getHours();
}

function windDir(deg) {
    const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    return dirs[Math.round(deg / 45) % 8];
}

let _channelWeatherData = null;

function getWeatherUnitPreference() {
    return localStorage.getItem('weather_unit') === 'c' ? 'c' : 'f';
}

function setWeatherUnitPreference(unit) {
    localStorage.setItem('weather_unit', unit === 'c' ? 'c' : 'f');
}

function weatherTemp(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '--';
    if (getWeatherUnitPreference() === 'c') {
        return `${Math.round((num - 32) * 5 / 9)}°C`;
    }
    return `${Math.round(num)}°F`;
}

function toggleWeatherUnit() {
    setWeatherUnitPreference(getWeatherUnitPreference() === 'f' ? 'c' : 'f');
    const widgets = [document.getElementById('ch-weather-widget'), document.getElementById('ch-weather-widget-offline')];
    if (!_channelWeatherData) return;
    const html = renderWeatherWidget(_channelWeatherData);
    widgets.forEach(w => {
        if (w) { w.innerHTML = html; w.style.display = ''; }
    });
}


function renderWeatherWidget(data) {
    const c = data.current;
    const w = getWeatherInfo(c.weather_code, c.is_day);
    const loc = data.location || {};
    const locStr = loc.name ? [loc.name, loc.region].filter(Boolean).join(', ') : '';
    const unit = getWeatherUnitPreference();

    let html = `<div class="weather-current">`;
    html += `<div class="weather-main">`;
    html += `<i class="fa-solid ${w.icon} weather-icon"></i>`;
    html += `<span class="weather-temp">${weatherTemp(c.temperature)}</span>`;
    html += `</div>`;
    html += `<div class="weather-details">`;
    html += `<div class="weather-topline"><span class="weather-condition">${w.label}</span><button type="button" class="weather-unit-toggle" onclick="toggleWeatherUnit()">°${unit === 'c' ? 'C' : 'F'}</button></div>`;
    if (locStr) html += `<span class="weather-location">${locStr}</span>`;
    html += `<span class="weather-meta">Feels ${weatherTemp(c.feels_like)} · ${c.humidity}% humidity · Wind ${Math.round(c.wind_speed)} mph ${windDir(c.wind_direction)}</span>`;
    html += `</div></div>`;

    const hasHourly = data.hourly && data.hourly.length > 0;
    const hasDaily = data.daily && data.daily.length > 0;

    // Tabs for hourly / 7-day
    if (hasHourly || hasDaily) {
        html += `<div class="weather-tabs">`;
        if (hasHourly) html += `<button type="button" class="weather-tab active" onclick="switchWeatherTab(this,'hourly')">Hourly</button>`;
        if (hasDaily) html += `<button type="button" class="weather-tab${hasHourly ? '' : ' active'}" onclick="switchWeatherTab(this,'daily')">7-Day</button>`;
        html += `</div>`;
    }

    // Hourly forecast
    if (hasHourly) {
        const utcOff = data.utc_offset_seconds;
        html += `<div class="weather-hourly weather-tab-panel" data-panel="hourly">`;
        html += `<div class="weather-hourly-scroll" tabindex="0" role="group" aria-label="Hourly forecast">`;
        for (const h of data.hourly) {
            const hw = getWeatherInfo(h.weather_code, true);
            const isCurrent = isCurrentHour(h.time, utcOff);
            const timeLabel = isCurrent ? 'Now' : formatHour(h.time, utcOff);
            html += `<div class="weather-hour${isCurrent ? ' wh-now' : ''}" title="${hw.label}, ${weatherTemp(h.temperature)}, ${h.precipitation_probability}% precip, Wind ${Math.round(h.wind_speed)} mph">`;
            html += `<span class="wh-time">${timeLabel}</span>`;
            html += `<i class="fa-solid ${hw.icon} wh-icon"></i>`;
            html += `<span class="wh-temp">${weatherTemp(h.temperature).replace(/°[CF]$/, '°')}</span>`;
            if (h.precipitation_probability > 0) {
                html += `<span class="wh-precip"><i class="fa-solid fa-droplet"></i> ${h.precipitation_probability}%</span>`;
            }
            if (data.detail === 'detailed' && h.uv_index !== undefined) {
                html += `<span class="wh-extra">${Math.round(h.wind_speed)} mph`;
                if (h.wind_gusts > h.wind_speed + 5) html += ` (${Math.round(h.wind_gusts)})`;
                html += `</span>`;
            }
            html += `</div>`;
        }
        html += `</div></div>`;
    }

    // 7-day daily forecast
    if (hasDaily) {
        const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        html += `<div class="weather-daily weather-tab-panel" data-panel="daily"${hasHourly ? ' style="display:none"' : ''}>`;
        for (const d of data.daily) {
            const dw = getWeatherInfo(d.weather_code, true);
            const date = new Date(d.date + 'T12:00:00');
            const isToday = new Date().toDateString() === date.toDateString();
            const dayLabel = isToday ? 'Today' : dayNames[date.getDay()];
            html += `<div class="weather-day" title="${dw.label}, High ${weatherTemp(d.temp_max)}, Low ${weatherTemp(d.temp_min)}">`;
            html += `<span class="wd-day">${dayLabel}</span>`;
            html += `<i class="fa-solid ${dw.icon} wd-icon"></i>`;
            html += `<span class="wd-temps"><span class="wd-hi">${weatherTemp(d.temp_max).replace(/°[CF]$/, '°')}</span><span class="wd-lo">${weatherTemp(d.temp_min).replace(/°[CF]$/, '°')}</span></span>`;
            if (d.precipitation_probability > 0) {
                html += `<span class="wd-precip"><i class="fa-solid fa-droplet"></i> ${d.precipitation_probability}%</span>`;
            }
            html += `</div>`;
        }
        html += `</div>`;
    }

    return html;
}

function switchWeatherTab(btn, panel) {
    const widget = btn.closest('.weather-widget, [id^="ch-weather-widget"]') || btn.parentElement.parentElement;
    widget.querySelectorAll('.weather-tab').forEach(t => t.classList.remove('active'));
    btn.classList.add('active');
    widget.querySelectorAll('.weather-tab-panel').forEach(p => {
        p.style.display = p.dataset.panel === panel ? '' : 'none';
    });
}

function updateCumulativeViewers(liveStreams, restreamLinks = null, externalViewers = null) {
    // Cache stream-id → slot title so the floating chat widget can label each message
    // with which stream slot it came from.
    window._fcwStreamLabels = window._fcwStreamLabels || {};
    for (const s of (liveStreams || [])) {
        if (s && s.id) window._fcwStreamLabels[s.id] = s.title || `Stream #${s.id}`;
    }

    const el = document.getElementById('ch-cumulative-viewers');
    if (!el) return;

    const hasRestream = restreamLinks?.length > 0;
    const hasExternal = externalViewers && externalViewers.total > 0;
    const hasMultiStream = liveStreams.length > 1;
    // Whether live tabs are already showing multi-stream summary
    const tabsVisible = document.getElementById('live-stream-tabs')?.style.display !== 'none';

    if (liveStreams.length < 1 && !hasRestream && !hasExternal) {
        el.style.display = 'none';
        return;
    }

    const hsNative = liveStreams.reduce((sum, s) => sum + (Number(s.viewer_count) || 0), 0);
    const hsAi = liveStreams.reduce((sum, s) => sum + (Number(s.ai_viewer_count) || 0), 0);
    const hsAiCounted = liveStreams.reduce((sum, s) => sum + (s.ai_counted === false ? 0 : (Number(s.ai_viewer_count) || 0)), 0);
    const hsTotal = liveStreams.reduce((sum, s) => sum + (s.total_viewer_count != null ? Number(s.total_viewer_count) : (Number(s.viewer_count) || 0) + (s.ai_counted === false ? 0 : (Number(s.ai_viewer_count) || 0))), 0);
    const externalTotal = externalViewers?.total || 0;   // channel-wide (cumulative line only)
    const combinedTotal = Math.max(hsTotal, hsNative + externalTotal + hsAiCounted);
    const streamCount = liveStreams.length;

    // The stream slot actually being watched — its counts/links drive the main badge.
    const watched = liveStreams.find(s => String(s.id) === String(typeof currentStreamId !== 'undefined' ? currentStreamId : ''))
        || liveStreams[0] || null;
    const watchedMsId = watched?.managed_stream_id ?? null;
    // Main viewer badge = this slot's viewers on OpenVibe and on every platform it is restreamed to.
    if (watched) _setWatchedViewerPlaces(watched);

    let html = '';

    // Show combined viewer total — but skip when live tabs already show per-stream counts
    if ((streamCount > 1 || hasExternal) && !tabsVisible) {
        const totalLabel = hasExternal ? 'total' : '';
        html += `<span class="ch-viewer-total"><i class="fa-solid fa-layer-group"></i> <strong>${combinedTotal}</strong> viewer${combinedTotal !== 1 ? 's' : ''} ${totalLabel}${hsAi > 0 ? ` · ${hsAi} AI` : ''}${streamCount > 1 ? ` across <strong>${streamCount}</strong> streams` : ''}</span>`;
    }

    // OpenVibe.Live-native viewer badge — styled like the platform restream badges, in brand
    // green, so it reads as "this is the count HERE" alongside the Twitch/etc badges.
    if (liveStreams.length > 0) {
        const ovTotal = hsNative + hsAiCounted;
        const aiNote = hsAi <= 0 ? '' : hsAiCounted === hsAi ? ` · includes ${hsAi} AI viewer${hsAi === 1 ? '' : 's'}` : ` · ${hsAi} AI viewer${hsAi === 1 ? '' : 's'} not counted`;
        html += `<span class="ch-restream-badge" style="color:var(--accent)" title="Watching live on OpenVibe.Live${aiNote}${streamCount > 1 ? ` (across ${streamCount} streams)` : ''}"><span class="ov-mark" data-size="14" data-static="1"></span> OV <i class="fa-solid fa-user-group" style="font-size:0.75em"></i> ${ovTotal}${hsAi > 0 ? ` <small class="ch-ai-count">· ${hsAi} AI</small>` : ''}</span>`;
    }

    // Restream platform link badges (Twitch/Kick/YouTube) — only for the WATCHED slot,
    // so links point at the platform channel for the stream you're actually watching.
    const watchedLinks = hasRestream
        ? restreamLinks.filter(l => (l.managed_stream_id ?? null) === watchedMsId)
        : [];
    if (watchedLinks.length > 0) {
        const platformIcons = { twitch: 'fa-brands fa-twitch', kick: 'fa-brands fa-kickstarter-k', youtube: 'fa-brands fa-youtube', custom: 'fa-solid fa-globe' };
        const platformColors = { twitch: '#9146ff', kick: '#53fc18', youtube: '#ff0000', custom: '#888' };
        for (const link of watchedLinks) {
            const icon = platformIcons[link.platform] || platformIcons.custom;
            const color = platformColors[link.platform] || platformColors.custom;
            const liveDot = link.is_live ? '<span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:#e91916;margin-right:4px;animation:pulse-live 1.5s infinite"></span>' : '';
            const name = esc(link.name || link.platform);
            // Show viewer count: real count when available, 0 when live but no data, hidden when offline
            const vc = link.viewer_count != null ? link.viewer_count : (link.is_live ? 0 : null);
            const viewerStr = vc != null ? ` · <i class="fa-solid fa-user-group" style="font-size:0.75em"></i> ${vc}` : '';
            // YouTube: link straight to the live stream (channel/@handle + /live).
            let href = link.channel_url || '';
            if (link.platform === 'youtube' && href && !/\/live\/?$/.test(href) && !/[?&]v=/.test(href)) {
                href = href.replace(/\/+$/, '') + '/live';
            }
            html += `<a href="${esc(href)}" target="_blank" rel="noopener" class="ch-restream-badge" style="color:${color}" title="${link.is_live ? 'Live on' : 'Also on'} ${name}${vc != null ? ' (' + vc + ' viewers)' : ''}">${liveDot}<i class="${icon}"></i> ${name}${viewerStr}</a>`;
        }
    }

    if (html) {
        el.innerHTML = html;
        el.style.display = '';
    } else {
        el.style.display = 'none';
    }
}

/**
 * Switch to a different live stream within the same channel.
 * Shows loading overlay, destroys current player, fetches fresh data, initializes new stream.
 */
function switchToLiveStream(username, streamId, btn) {
    // If switching to a different channel, navigate there with stream preference
    if (username !== currentChannelUsername) {
        // When navigating to a different channel, we don't know the managed stream ref from here
        // so just navigate to the channel; the channel page will pick the right stream
        navigate(channelPath(username));
        return;
    }

    // Don't re-switch to the already active stream
    if (streamId === currentStreamId) return;

    // Guard against overlapping fast switches: only the latest one may apply its
    // result, so a slow fetch from an earlier click can't clobber the new player.
    const myToken = ++_streamSwitchToken;

    // Update tab UI immediately — highlight the target tab
    const tabsScroll = document.getElementById('live-tabs-scroll');
    if (tabsScroll) {
        tabsScroll.querySelectorAll('.live-tab').forEach(t => {
            const isTarget = parseInt(t.dataset.streamId) === streamId;
            t.classList.toggle('active', isTarget);
            t.setAttribute('aria-selected', String(isTarget));
            t.setAttribute('tabindex', isTarget ? '0' : '-1');
        });
    }
    if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });

    // Show loading overlay
    showStreamSwitchOverlay(true);

    // Destroy current player before fetching the new stream
    if (typeof destroyPlayer === 'function') destroyPlayer();

    // Fetch the full stream data (with endpoint info) from the /channel API
    api(`/streams/channel/${_channelRecordKey(username)}${_slotAsk('?')}`).then(data => {
        // A newer switch superseded this one — drop the stale result.
        if (myToken !== _streamSwitchToken) return;
        const streams = data.streams || [];
        const target = streams.find(s => s.id === streamId && s.is_live);
        if (target) {
            activateChannelStream(target);
            // Push a history entry so Back returns to the previous slot.
            const msRef = target.managed_stream_slug || target.managed_stream_id || null;
            history.pushState({ streamHop: true, streamId }, '', _channelSlotAddress(username, msRef));
            // Remember for return visits
            rememberLastStream(username, streamId);
            // Update cumulative viewers with fresh data
            const liveStreams = streams.filter(s => s && s.is_live);
            updateCumulativeViewers(liveStreams, data.restream_links || null, data.external_viewers || null);
            // Refresh tabs with latest viewer counts
            loadLiveStreamTabs(username, streamId, liveStreams);
        } else {
            toast('Stream is no longer live', 'error');
        }
    }).catch(() => { if (myToken === _streamSwitchToken) toast('Failed to load stream', 'error'); })
      .finally(() => { if (myToken === _streamSwitchToken) showStreamSwitchOverlay(false); });
}

// ── Cam button: a signed-in viewer takes a still of the live stream ─────────
// The result is an overlay over the picture (not a block below it), so a phone viewer can
// keep watching while the still is open (controls-keep-video-in-view).
let _camBusy = false;

function _camSlotFor(stream) {
    if (!stream) return null;
    return stream.managed_stream_slug || (stream.managed_stream_id != null ? String(stream.managed_stream_id) : null);
}

function _updateCamButton(stream) {
    const btn = document.getElementById('btn-cam');
    if (!btn) return;
    const signedIn = !!(typeof currentUser !== 'undefined' && currentUser);
    const slot = _camSlotFor(stream);
    btn.style.display = (signedIn && stream && stream.is_live && slot) ? '' : 'none';
}

window.addEventListener('openvibe-auth-changed', () => {
    const stream = (typeof currentStreamData !== 'undefined' && currentStreamData) || null;
    _updateCamButton(stream && stream.is_live ? stream : null);
});

function _camShowPanel(html) {
    const panel = document.getElementById('cam-still-panel');
    if (!panel) return;
    document.getElementById('cam-still-body').innerHTML = html;
    const stats = document.getElementById('stream-stats-panel');
    if (stats) stats.style.display = 'none';
    panel.style.display = '';
}

function _camStillImageAndLink(data) {
    const still = data && data.still;
    const share = data && data.share;
    const img = still && (still.pics_direct || still.pics_url);
    const url = (share && share.url) || (still && still.pics_url);
    return { img, url, share };
}

async function takeCamStill() {
    if (_camBusy) return;
    const stream = (typeof currentStreamData !== 'undefined' && currentStreamData) || null;
    if (!currentUser) return showModal('login');
    if (!stream || !stream.is_live) return toast('The stream is offline', 'error');
    const slot = _camSlotFor(stream);
    if (!slot) return toast('This stream has no cam slot', 'error');

    _camBusy = true;
    const btn = document.getElementById('btn-cam');
    if (btn) btn.disabled = true;
    _camShowPanel('<p class="muted">Taking a still…</p>');
    try {
        const data = await api('/cam/stills', { method: 'POST', body: { slot, stream_id: stream.id } });
        const { img, url, share } = _camStillImageAndLink(data);
        if (!img && !url) {
            _camShowPanel('<p class="muted">No still came back.</p>');
            return;
        }
        const imgHtml = img ? `<img src="${esc(img)}" alt="Your still from the stream" loading="lazy">` : '';
        const linkHtml = url ? `<a class="cam-still-link" href="${esc(url)}" target="_blank" rel="noopener">Open still</a>` : '';
        const postHtml = (share && share.text) ? '<button class="btn btn-small btn-outline" id="btn-cam-post">Post to chat</button>' : '';
        _camShowPanel(`${imgHtml}<div class="cam-still-actions">${linkHtml}${postHtml}</div>`);
        const postBtn = document.getElementById('btn-cam-post');
        if (postBtn && share && share.text) {
            postBtn.addEventListener('click', async () => {
                postBtn.disabled = true;
                try {
                    const res = await api('/cam/post-share', { method: 'POST', body: { stream_id: stream.id, text: share.text } });
                    // Chat can refuse the line or be away: only a line Chat took is "Posted".
                    if (!res || res.posted !== true) throw { message: 'Could not post to chat' };
                    postBtn.textContent = 'Posted to chat';
                } catch (err) {
                    toast((err && err.message) || 'Could not post to chat', 'error');
                    postBtn.disabled = false;
                }
            });
        }
    } catch (err) {
        const msg = (err && err.message) || 'Could not take a still';
        _camShowPanel(`<p class="muted">${esc(msg)}</p>`);
        toast(msg, 'error');
    } finally {
        _camBusy = false;
        if (btn) btn.disabled = false;
    }
}

function _wireCamButton() {
    const btn = document.getElementById('btn-cam');
    if (btn && !btn.dataset.wired) {
        btn.dataset.wired = '1';
        btn.addEventListener('click', takeCamStill);
    }
    const close = document.getElementById('btn-cam-close');
    if (close && !close.dataset.wired) {
        close.dataset.wired = '1';
        close.addEventListener('click', () => { document.getElementById('cam-still-panel').style.display = 'none'; });
    }
}

// The robot the page starts with (12-12, per-stream robots): the stream it is about to play shows its slot's robot, or
// none, or the channel's; offline, the channel's. The same order as the live branch's choice of stream.
function _botEmbedForLoad(data, liveStreams, managedStreamRef, preferredStreamId, username) {
    if (!liveStreams || !liveStreams.length) return data.bot_embed;
    let t = null;
    if (managedStreamRef && !preferredStreamId) {
        const ref = String(managedStreamRef);
        t = liveStreams.find((s) => String(s.managed_stream_slug) === ref || String(s.managed_stream_id) === ref) || null;
    }
    if (!t && preferredStreamId) t = liveStreams.find((s) => s.id === preferredStreamId) || null;
    if (!t) { const last = getLastStream(username); if (last) t = liveStreams.find((s) => s.id === last) || null; }
    if (!t) t = liveStreams.reduce((best, s) => ((s.viewer_count || 0) > (best.viewer_count || 0) ? s : best), liveStreams[0]);
    return t && t.bot_embed !== undefined ? t.bot_embed : data.bot_embed;
}

function activateChannelStream(stream) {
    // A channel's streams can show different robots (12-12): switching to one with another robot (or none) moves the panel.
    if (stream && stream.bot_embed !== undefined && stream.username && _applyBotEmbed.robotNow !== undefined) {
        const next = (stream.bot_embed && stream.bot_embed.robot_id) || null;
        if (next !== _applyBotEmbed.robotNow) _applyBotEmbed(stream.bot_embed, stream.username);
    }
    // 18+ (labelled or the older Mature switch): the player carries the label (ovMarkLabels, opened) and Shared's
    // ov-gate covers it, asks once and keeps the answer on the account and the device (12-12); no prompt of our own.

    // Avoid no-op reactivation of same stream (prevents double-init bugs)
    const isSameStream = currentStreamId === stream.id;
    currentStreamId = stream.id;
    currentStreamData = stream;
    document.getElementById('ch-stream-title').textContent = stream.title || 'Untitled Stream';
    setPageTitle(`${stream.title || 'Live'} — ${stream.display_name || stream.username || ''}`.trim());
    updateShareButton(stream);
    // Category pill reflects THIS live slot's category (set in /broadcast), not the
    // channel's stale default.
    if (stream.category) _setCategoryBadge(document.getElementById('ch-category-badge'), stream.category, _isInferredCategory(stream));
    // Stream-type badge only (Screen Share / Audio Only / Camera). The WEBRTC/RTMP
    // protocol tag was removed from the header — that info now lives in the player's
    // stats overlay, which is more useful than the raw transport for viewers.
    const chProtoEl = document.getElementById('ch-protocol-badge');
    if (chProtoEl) chProtoEl.innerHTML = streamTypeBadge(stream.browser_mode, stream.streaming_method);

    // Mic-only audio overlay for viewers
    _updateMicOnlyOverlay(stream.browser_mode, stream.streaming_method);

    // Description on live channel page
    const chDescEl = document.getElementById('ch-stream-description');
    if (chDescEl) {
        const desc = stream.description || '';
        chDescEl.textContent = desc;
        chDescEl.style.display = desc ? '' : 'none';
    }
    // Live AI overview of this stream (rolling summary of its memories). Refreshed
    // from the 15s status poll — see startStreamStatusPoll.
    _renderChStreamAi(stream.ai_overview, stream.ai_overview_short);
    // Always destroy before init to prevent stale player state
    if (typeof destroyPlayer === 'function') {
        try { destroyPlayer(); } catch (e) { console.warn('[Player] destroy failed', e); }
    }
    if (typeof initPlayer === 'function') {
        try {
            initPlayer(stream);
        } catch (e) {
            console.error('[Player] init failed', e);
        }
    }
    withChatUi(() => initChat(stream.id, stream.user_id || _activeChannelUserId));
    if (typeof startCoinHeartbeat === 'function') startCoinHeartbeat(stream.id);
    if (typeof updateChannelPointsNav === 'function') updateChannelPointsNav(stream.user_id);
    startUptime(stream.started_at);

    // Start polling for stream status changes
    startStreamStatusPoll(stream);

    // The cam button appears only on a live slot for a signed-in viewer.
    _wireCamButton();
    _updateCamButton(stream);
}
const STREAM_POLL_INTERVAL = 15000; // 15 seconds
// After the player reports the stream ended (or we otherwise know the channel just
// flipped state), poll far more aggressively for a short window. A streamer who
// bounces offline→online in a couple of seconds would otherwise leave viewers
// parked on the "Stream has ended" card for up to 2 × STREAM_POLL_INTERVAL: one
// interval for the live poll to notice the stream died, another for the offline
// poll to notice it came back.
const STREAM_POLL_FAST_INTERVAL = 2000;

// Bumped by every stop: a check whose answer comes after its poll was stopped (the viewer went Home, or the page was
// drawn again) changes nothing.
let _streamPollGen = 0;

function stopStreamStatusPoll() {
    _streamPollGen++;
    if (_streamPollTimer) { clearInterval(_streamPollTimer); _streamPollTimer = null; }
    _streamPollFast = false;
}

/**
 * Currently-desired poll cadence — fast while inside the burst window. The fast
 * cadence carries per-client jitter so that when a popular channel drops, its
 * waiting viewers don't all hit the endpoint on the same 2s beat.
 */
function _streamPollInterval() {
    if (Date.now() >= _streamPollFastUntil) return STREAM_POLL_INTERVAL;
    return STREAM_POLL_FAST_INTERVAL + Math.floor(Math.random() * 1500);
}

// Render/update the live stream's AI overview under the stream info. Only re-renders
// when the text actually changes, so it never clobbers a viewer's expanded state.
function _renderChStreamAi(overview, short) {
    const el = document.getElementById('ch-stream-ai');
    if (!el) return;
    const longTxt = (overview || '').trim();
    const shortTxt = (short || '').trim() || longTxt;
    const key = shortTxt + '|' + longTxt;
    if (el.dataset.ai === key) return;
    el.dataset.ai = key;
    const html = _cardAiHTML(shortTxt, longTxt);
    el.innerHTML = html;
    el.style.display = html ? '' : 'none';
}

// ── Channel below-fold tabs ──────────────────────────────────
let _channelTab = 'videos';
// ── Agents tab (Agent Streams S2): this channel's AI agent streams, live and past ─────────────
// The API answers only what this viewer may see (public ones for everyone, everything for the owner). The tab stays
// hidden when there is nothing to show, so a channel without agents looks exactly as it did.
let _agentsPaging = { username: null, grid: null };

async function loadChannelAgents(username, { force = false } = {}) {
    if (!username) return;
    if (!force && _agentsPaging.username === username && _agentsPaging.grid) return;
    const grid = document.getElementById('ch-agents-grid');
    const more = document.getElementById('ch-agents-more');
    if (!grid) return;
    let data = null;
    try { data = await api(`/streams/agent?channel=${encodeURIComponent(username)}`); } catch { data = null; }
    if (username !== currentChannelUsername) return;   // the page moved on while this was in flight
    const cards = (data && Array.isArray(data.agents)) ? data.agents : [];
    const planned = (data && Array.isArray(data.schedules)) ? data.schedules : [];
    const schedulesEl = document.getElementById('ch-agents-schedules');
    const schedulesTitle = document.getElementById('ch-agents-schedules-title');
    const plannedCount = (window.AgentCards && schedulesEl) ? window.AgentCards.fillSchedules(schedulesEl, planned) : 0;
    if (schedulesTitle) schedulesTitle.hidden = !plannedCount;
    const tab = document.getElementById('ch-tab-btn-agents');
    const badge = document.getElementById('ch-tab-badge-agents');
    if (tab) tab.style.display = (cards.length || plannedCount) ? '' : 'none';
    if (badge) {
        const live = cards.filter((entry) => entry.state === 'live').length;
        badge.hidden = !live;
        badge.textContent = live ? String(live) : '';
    }
    grid.replaceChildren();
    _agentsPaging = { username, grid: null };
    if (!cards.length) {
        const empty = document.createElement('p');
        empty.className = 'agent-empty';
        empty.textContent = plannedCount ? 'No AI agent stream is live right now; the next one is above.' : 'No AI agent streams on this channel yet.';
        grid.appendChild(empty);
        if (more) more.hidden = true;
        return;
    }
    if (!window.AgentCards) return;
    _agentsPaging.grid = window.AgentCards.fill(grid, cards, { perPage: 12, moreButton: more });
}

function loadMoreChannelAgents(button) {
    if (!_agentsPaging.grid) return;
    if (button) button.disabled = true;
    try { _agentsPaging.grid.more(); } finally { if (button) button.disabled = false; }
}

// The channel's sections are all on the page (owner 10-31: content is never hidden behind a tab). The row above them is a
// jump bar: a press scrolls to the section (and opens a fold); the section loads its data the first time it comes near
// the screen, or when it is jumped to. Inline handlers keep this name (features.json stubs).
let _channelClipMode = 'of';
function setChannelClipMode(value, load = true) {
    _channelClipMode = value === 'taken' ? 'taken' : 'of';
    const of = document.getElementById('ch-clips-from'), taken = document.getElementById('ch-panel-clips-taken');
    if (of) of.hidden = _channelClipMode === 'taken';
    if (taken) taken.hidden = _channelClipMode !== 'taken';
    const select = document.getElementById('ch-clip-kind');
    if (select) select.value = _channelClipMode;
    const all = document.getElementById('ch-clips-of-all');
    if (all) all.hidden = _channelClipMode === 'taken';
    if (load && _channelClipMode === 'taken') _ensureChannelSection('clips-taken');
}

function switchChannelTab(tab, btn, jump) {
    if (tab === 'clips-taken') { setChannelClipMode('taken'); tab = 'clips'; }
    _channelTab = tab;
    _markChannelJump(tab, !!jump);
    _ensureChannelSection(tab);
    if (_chIsTabbed()) { _chShowPanel(tab, !!jump); return; }
    if (!jump) return;
    const panel = document.getElementById('ch-panel-' + tab);
    if (!panel || panel.hidden) return;
    const fold = panel.querySelector('details.ch-fold');
    if (fold && !fold.open) fold.open = true;
    const reduce = _channelReduceMotion();
    _chJumpUntil = Date.now() + (reduce ? 180 : 1400);
    panel.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    setTimeout(_queueChannelSectionSpy, reduce ? 200 : 1450);
}
/*
 * One section at a time on a phone or a tablet (ask 367, 2026-11-11, the owner: "consolidate these into tabs,
 * self-contained tabs, so the page isn't so freaking huge … at least on mobile"). The page's HTML still carries every
 * section (crawlers, readers without scripts, the server's own render); a person at 900 px or narrower sees the one
 * whose tab they chose, the others wait (and load the first time they are opened). A wide screen keeps the sections
 * one after another with the jump bar.
 */
// Every width since 12-27 (the owner, at 1920 px: "this interface kinda sucks with the sections vs tabs at top … it feels
// way too all over the place and distracting with how huge it is"): the row was tabs on a phone and a jump bar over one
// 6,000 px page on a computer. It is tabs everywhere now.
function _chIsTabbed() { return true; }
function _chFirstTab() {
    const b = Array.from(document.querySelectorAll('#ch-tabs .ch-tab[data-tab]')).find((x) => x.style.display !== 'none');
    return b ? b.dataset.tab : 'videos';
}
function _chShowPanel(tab, fromTap) {
    let panel = document.getElementById('ch-panel-' + tab);
    if (!panel || panel.hidden) { tab = _chFirstTab(); panel = document.getElementById('ch-panel-' + tab); }
    if (!panel) return;
    const was = document.querySelector('#page-channel .ch-tab-panel.is-current');
    document.querySelectorAll('#page-channel .ch-tab-panel').forEach((p) => p.classList.toggle('is-current', p === panel));
    if (was !== panel) {
        panel.classList.remove('is-entering'); void panel.offsetWidth; panel.classList.add('is-entering');
        setTimeout(() => panel.classList.remove('is-entering'), 260);
    }
    _channelTab = tab;
    _markChannelJump(tab, !!fromTap);
    const fold = panel.querySelector('details.ch-fold');
    if (fold && !fold.open) fold.open = true;
    _ensureChannelSection(tab);
    // A tab chosen while the page is scrolled into a long section starts the new one at its top, under the bar.
    if (fromTap) {
        const bar = document.getElementById('ch-tabs');
        const under = bar ? bar.getBoundingClientRect().bottom : 0;
        const top = panel.getBoundingClientRect().top;
        if (top < under - 2) window.scrollTo({ top: window.scrollY + top - under - 8, behavior: 'auto' });
    }
}
function _chApplyTabbed() {
    const page = document.getElementById('page-channel');
    if (!page) return;
    const on = _chIsTabbed();
    const was = page.classList.contains('ch-tabbed');
    page.classList.toggle('ch-tabbed', on);
    if (was !== on && typeof _renderAboutRecent === 'function') _renderAboutRecent();
    if (on) _chShowPanel(_channelTab || _chFirstTab(), false);
    else document.querySelectorAll('#page-channel .ch-tab-panel.is-current').forEach((p) => p.classList.remove('is-current'));
}
function _channelReduceMotion() {
    return document.documentElement.dataset.ovMotion === 'off';
}
let _chJumpUntil = 0;
function _markChannelJump(tab, fromTap = false) {
    const active = document.querySelector(`#ch-tabs .ch-tab[data-tab="${tab}"]`);
    if (!active || active.style.display === 'none' || active.closest('[hidden]')) return;
    document.querySelectorAll('#ch-tabs .ch-tab').forEach(b => {
        const on = b.dataset.tab === tab;
        b.classList.toggle('active', on);
        if (on) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
    });
    const strip = document.getElementById('ch-tabs');
    if (strip) {
        const inset = 14;
        const left = active.offsetLeft - strip.offsetLeft;
        const right = left + active.offsetWidth;
        const target = left < strip.scrollLeft + inset ? left - inset : right > strip.scrollLeft + strip.clientWidth - inset ? right - strip.clientWidth + inset + 24 : strip.scrollLeft;
        if (Math.abs(target - strip.scrollLeft) > 2) strip.scrollTo({ left: target, behavior: _channelReduceMotion() ? 'auto' : 'smooth' });
    }
    _updateChannelTabArrows();
    // The address follows a section the person chose (a jump link) or one it already named while they scroll past
    // the sections; a clean address stays clean. What is written here is remembered, so the channel's next load does
    // not take it as a link to that section and scroll there (11-10: the page jumped to About by itself).
    if (fromTap) _chHashMark = '';
    const want = _channelSectionHash(tab, fromTap);
    if (location.hash !== want) { _chHashWritten = want; history.replaceState(history.state, '', `${location.pathname}${location.search}${want}`); }
}
function _updateChannelTabArrows() {
    const strip = document.getElementById('ch-tabs');
    const wrap = strip && strip.parentElement;
    if (!wrap || !wrap.classList.contains('ch-tabs-wrap')) return;
    wrap.classList.toggle('has-overflow', strip.scrollWidth > strip.clientWidth + 2);
    wrap.querySelectorAll('.ch-tabs-arrow').forEach((arrow) => {
        arrow.disabled = arrow.dataset.dir === 'prev' ? strip.scrollLeft < 2 : strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 2;
    });
}
function _initChannelTabArrows() {
    const strip = document.getElementById('ch-tabs');
    if (!strip || strip.parentElement.classList.contains('ch-tabs-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'ch-tabs-wrap';
    strip.parentNode.insertBefore(wrap, strip);
    wrap.append(strip);
    for (const [dir, icon] of [['prev', 'fa-chevron-left'], ['next', 'fa-chevron-right']]) {
        const arrow = document.createElement('button');
        arrow.type = 'button';
        arrow.className = 'ch-tabs-arrow';
        arrow.dataset.dir = dir;
        arrow.setAttribute('aria-label', `${dir === 'prev' ? 'Previous' : 'Next'} sections`);
        arrow.innerHTML = `<i class="fa-solid ${icon}" aria-hidden="true"></i>`;
        arrow.addEventListener('click', () => strip.scrollBy({ left: (dir === 'prev' ? -1 : 1) * strip.clientWidth * .7, behavior: _channelReduceMotion() ? 'auto' : 'smooth' }));
        wrap.append(arrow);
    }
    strip.addEventListener('keydown', event => {
        const buttons = [...strip.querySelectorAll('.ch-tab')].filter(b => b.style.display !== 'none' && !b.hidden);
        const index = buttons.indexOf(document.activeElement);
        if (index < 0 || !['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
    });
    strip.addEventListener('scroll', _updateChannelTabArrows, { passive: true });
    window.addEventListener('resize', _updateChannelTabArrows, { passive: true });
    _updateChannelTabArrows();
}
// A section's data: once, the first time it is near the screen or jumped to. The two folds (AI timeline, Analytics)
// load when opened, not on the way past; the media queue reloads when it comes back into view (it changes constantly).
let _chMediaAt = 0;
function _ensureChannelSection(tab, passing) {
    if (passing && (tab === 'analytics' || tab === 'ai-timeline')) return;
    if (tab === 'media') { if (Date.now() - _chMediaAt < 15000) return; _chMediaAt = Date.now(); }
    // Lazy-load the fetched-separately tabs the first time they're opened.
    if (tab === 'analytics' && currentChannelUsername && !_chTabLoaded.analytics) {
        _chTabLoaded.analytics = true;
        try { loadChannelAnalytics(currentChannelUsername, _chAnalyticsDays || 7); } catch {}
    }
    if (tab === 'pastes' && currentChannelUsername && !_chTabLoaded.pastes) {
        _chTabLoaded.pastes = true;
        try { loadChannelPastes(currentChannelUsername); _startChannelPastesAutoRefresh(currentChannelUsername); } catch {}
    }
    if (tab === 'clips-taken' && currentChannelUsername && !_chTabLoaded.clipsTaken) {
        _chTabLoaded.clipsTaken = true;
        try { loadClipsTaken(currentChannelUsername, { reset: true }); } catch {}
    }
    if (tab === 'agents' && currentChannelUsername && !_chTabLoaded.agents) {
        _chTabLoaded.agents = true;
        try { loadChannelAgents(currentChannelUsername); } catch {}
    }
    if (tab === 'ai-timeline' && currentChannelUsername && !_chTabLoaded.aiTimeline) {
        _chTabLoaded.aiTimeline = true;
        try { loadChannelAiTimeline(currentChannelUsername); } catch {}
    }
    // Media queue changes constantly — reload every time the tab opens.
    if (tab === 'media' && currentChannelUsername) {
        try { loadChannelMedia(currentChannelUsername); } catch {}
    }
}
// A section whose jump link is hidden (no About, no agents, Media requests off) is hidden with it: it has nothing in it.
function _syncChannelSections() {
    document.querySelectorAll('#ch-tabs .ch-tab[data-tab]').forEach(b => {
        const panel = document.getElementById('ch-panel-' + b.dataset.tab);
        if (panel) panel.hidden = b.style.display === 'none';
    });
    _updateChannelTabArrows();
    // Tabbed: the section shown went away (no About after all): the first one there is.
    if (_chIsTabbed()) {
        const cur = document.querySelector('#page-channel .ch-tab-panel.is-current');
        if (!cur || cur.hidden) _chShowPanel(_chFirstTab(), false);
    }
}
let _chSecObs = null, _chSpyObs = null, _chTabsObs = null;
let _chSpyFrame = 0;
let _chHashMark = '';   // a section a live link named: its jump link stays marked while the page is still at the top
function _channelSectionInView() {
    _chSpyFrame = 0;
    if (_chIsTabbed()) return;   // one section at a time: the tab says which, not the scroll
    if (Date.now() < _chJumpUntil) return;
    if (_chHashMark) {
        if (window.scrollY <= 120) return;
        _chHashMark = '';
    }
    const panels = Array.from(document.querySelectorAll('#page-channel .ch-tab-panel'))
        .filter(p => !p.hidden).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    if (!panels.length) return;
    const bar = document.getElementById('ch-tabs');
    const margin = parseFloat(getComputedStyle(panels[0]).scrollMarginTop) || 0;
    const line = bar ? Math.max(bar.getBoundingClientRect().bottom + 24, margin + 8) : 100;
    const bottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
    let chosen = panels[0];
    if (bottom) chosen = panels[panels.length - 1];
    else for (const panel of panels) {
        if (panel.getBoundingClientRect().top <= line) chosen = panel;
        else break;
    }
    _markChannelJump(chosen.id.replace('ch-panel-', ''));
}
function _queueChannelSectionSpy() {
    if (!_chSpyFrame) _chSpyFrame = requestAnimationFrame(_channelSectionInView);
}
function _watchChannelSections() {
    _chApplyTabbed();
    _syncChannelSections();
    const tabs = document.getElementById('ch-tabs');
    _initChannelTabArrows();
    if (!_chTabsObs && tabs && window.MutationObserver) {
        _chTabsObs = new MutationObserver(_syncChannelSections);
        _chTabsObs.observe(tabs, { subtree: true, attributes: true, attributeFilter: ['style'] });
    }
    const panels = document.querySelectorAll('#page-channel .ch-tab-panel');
    if (!('IntersectionObserver' in window)) { panels.forEach(p => _ensureChannelSection(p.id.replace('ch-panel-', ''), true)); return; }
    if (!_chSecObs) _chSecObs = new IntersectionObserver((es) => es.forEach(e => { if (e.isIntersecting) _ensureChannelSection(e.target.id.replace('ch-panel-', ''), true); }), { rootMargin: '600px 0px' });
    if (!_chSpyObs) _chSpyObs = new IntersectionObserver(_queueChannelSectionSpy, { rootMargin: '-100px 0px -65% 0px' });
    panels.forEach(p => { _chSecObs.observe(p); _chSpyObs.observe(p); });
    if (!tabs._chSpyBound) {
        tabs._chSpyBound = true;
        window.addEventListener('scroll', _queueChannelSectionSpy, { passive: true });
        window.addEventListener('resize', _queueChannelSectionSpy, { passive: true });
    }
    _queueChannelSectionSpy();
    document.querySelectorAll('#page-channel details.ch-fold').forEach(f => {
        if (f._ovBound) return;
        f._ovBound = true;
        f.addEventListener('toggle', () => { if (f.open) _ensureChannelSection(f.dataset.chFold); });
    });
}

// The owner's public game progress (roadmap WS-M task 2): GET /api/streams/channel/:username/game answers
// { game, url, level, achievements?, playtime_hours? } or 204. Shown as a small badge next to the followers.
async function _loadGameBadge(username) {
    const els = [document.getElementById('ch-game-badge'), document.getElementById('ch-game-badge-offline')].filter(Boolean);
    els.forEach((el) => { el.hidden = true; el.textContent = ''; });
    let g = null;
    try { g = await api(`/streams/channel/${encodeURIComponent(username)}/game`); } catch { return; }
    if (!g || typeof g.level !== 'number' || username !== currentChannelUsername) return;
    const bits = [`Lv ${g.level}`];
    if (g.achievements) bits.push(`${g.achievements} achievement${g.achievements === 1 ? '' : 's'}`);
    if (g.playtime_hours) bits.push(`${g.playtime_hours} h`);
    for (const el of els) {
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-gamepad';
        icon.setAttribute('aria-hidden', 'true');
        el.append(icon, ` ${g.game} · ${bits.join(' · ')}`);
        el.title = `${g.game} on OpenVibe.Games`;
        el.href = g.url || 'https://openvibe.games/';
        el.hidden = false;
    }
}

// A URL hash like #ai-timeline / #about / #videos auto-opens that channel tab on load: offline it
// scrolls the tab content into view; live, the stream stays first and the tab is only marked (ask 285).
const CHANNEL_TAB_HASHES = ['about', 'videos', 'agents', 'clips', 'clips-taken', 'pastes', 'media', 'analytics', 'ai-timeline'];
let _chHashWritten = '';   // the last section this page wrote into the address itself (not a link somebody followed)

/**
 * The section to put in the address: one the person chose (a jump link), or the section the address already names
 * while they scroll past the sections. Scrolling never adds a section to a clean channel address — a copied or
 * shared link would then land on that section instead of the stream (ask 285).
 */
function _channelSectionHash(tab, fromTap = false) {
    const named = CHANNEL_TAB_HASHES.includes((location.hash || '').replace(/^#/, '').toLowerCase());
    if (fromTap) return `#${tab}`;
    if (!named) return '';
    if (window.scrollY > 120) return `#${tab}`;
    // At the top, keep a section somebody linked to (the load still has to open it); clear only one this page wrote.
    return _chHashWritten ? '' : location.hash;
}

function _applyChannelHashTab(live = false) {
    const h = (location.hash || '').replace(/^#/, '').toLowerCase();
    if (!h || !CHANNEL_TAB_HASHES.includes(h)) return;
    if (_chHashWritten === `#${h}`) return;
    const btn = document.querySelector(`#ch-tabs .ch-tab[data-tab="${h === 'clips-taken' ? 'clips' : h}"]`);
    if (!btn || btn.style.display === 'none') return; // tab hidden / not present for this channel
    const path = location.pathname;
    const open = () => {
        if (location.pathname !== path) return; // the person moved on while the sections were settling
        if (live) {
            // A link to a live channel shows the stream first (ask 285): the section's jump link is marked and its
            // content loads, but the page does not scroll under the player. The address loses the section too, so a
            // copy or a share of this visit stays the channel.
            if (location.hash) {
                _chHashWritten = '';
                history.replaceState(history.state, '', _channelAddress());
            }
            _chHashMark = h;
            switchChannelTab(h, btn, false);
            return;
        }
        switchChannelTab(h, btn, true);
    };
    // Jump to the section once it has had a beat to render its content. Offline, the sections are held out of the
    // layout until the channel is ready (_channelReady), and scrollIntoView on a display:none panel does nothing:
    // wait for ch-ready so /@name#about really opens About (ask 285).
    if (live) return setTimeout(open, 200);
    setTimeout(() => {
        const page = document.getElementById('page-channel');
        if (!page || page.classList.contains('ch-ready')) return open();
        let tries = 0;
        const wait = setInterval(() => {
            if (page.classList.contains('ch-ready') || ++tries >= 30) { clearInterval(wait); open(); }
        }, 100);
    }, 200);
}
let _chTabLoaded = {};
let _chAnalyticsDays = 7;
// Does this channel have written About content (bio or panels)?
function _channelHasBio(ch) {
    if (!ch) return false;
    const bio = (ch.bio || ch.description || '').trim();
    let panels = [];
    try { panels = typeof ch.panels === 'string' ? JSON.parse(ch.panels || '[]') : (ch.panels || []); } catch { panels = []; }
    return !!bio || (Array.isArray(panels) && panels.length > 0);
}
// Effective visibility of the About-tab AI overview. 'auto' (default) shows it ONLY when the
// streamer hasn't written a bio/About yet; 'show' always; 'hide' never.
function _effAiOverviewShow(ch) {
    if (!ch || !ch.ai_overview) return false;
    const pref = ch.ai_overview_pref || (ch.hide_ai_overview ? 'hide' : 'auto');
    if (pref === 'show') return true;
    if (pref === 'hide') return false;
    return !_channelHasBio(ch); // auto
}

// Wide screens: the tabs (About, Videos, …) live inside the visible main column, which scrolls next to a full-height
// chat, so nothing leaves an empty band beside the chat or a gutter around a capped container. Narrow screens keep
// them after the whole layout (chat before tabs, as the stacked layout reads).
const _BELOW_FOLD_WIDE = window.matchMedia('(min-width: 1181px)');
let _belowFoldHome = null;
function _placeBelowFold() {
    const fold = document.querySelector('#page-channel .channel-below-fold');
    if (!fold) return;
    if (!_belowFoldHome) { _belowFoldHome = document.createComment('channel-below-fold'); fold.parentNode.insertBefore(_belowFoldHome, fold); }
    const live = document.getElementById('ch-live-area');
    const area = live && live.style.display !== 'none' ? live : document.getElementById('ch-offline-area');
    const main = area && area.querySelector('.stream-main');
    if (_BELOW_FOLD_WIDE.matches && main) {
        if (fold.parentNode !== main) main.appendChild(fold);
        fold.classList.add('is-in-main');
    } else if (fold.previousSibling !== _belowFoldHome) {
        _belowFoldHome.parentNode.insertBefore(fold, _belowFoldHome.nextSibling);
        fold.classList.remove('is-in-main');
    } else fold.classList.remove('is-in-main');
}
if (_BELOW_FOLD_WIDE.addEventListener) _BELOW_FOLD_WIDE.addEventListener('change', _placeBelowFold);

// About tab visibility + default open tab depend on whether the streamer has any
// About content (bio/panels) or weather enabled.
function _resetChannelTabs(ch) {
    _chTabLoaded = {};
    setChannelClipMode('of', false);
    let hasAbout = false;
    if (ch) {
        const bio = (ch.bio || ch.description || '').trim();
        let panels = [];
        try { panels = typeof ch.panels === 'string' ? JSON.parse(ch.panels || '[]') : (ch.panels || []); } catch { panels = []; }
        hasAbout = !!bio || (Array.isArray(panels) && panels.length > 0) || (Array.isArray(ch.social_links) && ch.social_links.length > 0);
    }
    // The AI overview at the top of About also counts as About content, so the tab shows
    // even when the streamer hasn't written a bio (per the auto/show/hide preference).
    const hasAiOverview = _effAiOverviewShow(ch);
    // Anyone who can edit (the streamer, or a mod the streamer allowed) always sees
    // the About tab — even when empty + hidden for everyone else — so they can set it up.
    const canEdit = !!(ch && (ch.viewer_can_edit_about || (currentUser && String(currentUser.username || '').toLowerCase() === String(ch.username || '').toLowerCase())));
    const showAbout = !!ch;
    const aboutBtn = document.getElementById('ch-tab-btn-about');
    if (aboutBtn) aboutBtn.style.display = showAbout ? '' : 'none';
    // Pencil edit button on the About tab — only for people who can edit.
    const aboutEditBtn = document.getElementById('ch-tab-about-edit');
    if (aboutEditBtn) aboutEditBtn.style.display = canEdit ? '' : 'none';
    // Default to About when it has real content (bio/panels or a shown AI overview).
    const defTab = showAbout ? 'about' : 'videos';
    switchChannelTab(defTab, document.querySelector(`#ch-tabs .ch-tab[data-tab="${defTab}"]`));
    _watchChannelSections();
    // Media tab starts hidden; revealed by _initMediaRequestTab when applicable.
    // (Controls are no longer a tab — they render in a section under the player.)
    const medBtn = document.getElementById('ch-tab-btn-media');
    if (medBtn) medBtn.style.display = 'none';
}

// ── AI Timeline tab ───────────────────────────────────────────────
// The streamer's whole AI-observed history: overall AI overview + every session's AI
// overview + captured "moments" that deep-link into the VOD at the exact timestamp.
function _aiTimeFmt(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function _aiTimelineMomentHTML(mom, vodId) {
    const off = mom.offset_seconds || 0;
    const stamp = _aiTimeFmt(off);
    const desc = esc(mom.description || '');
    let tags = [];
    try { tags = typeof mom.tags === 'string' ? JSON.parse(mom.tags) : (mom.tags || []); } catch { tags = []; }
    const tagHTML = (Array.isArray(tags) ? tags : []).slice(0, 4)
        .map(t => `<span class="ai-tl-tag">${esc(String(t))}</span>`).join('');
    // Older moments point at the rotating live thumbnail, which is gone (the server answers
    // those with a placeholder pixel, so onerror never fires and a white box appears).
    // Newer moments carry their own persisted frame under /data/ai-moments/.
    const thumbUrl = (mom.thumbnail_url && !/\/api\/thumbnails\/stream-/.test(mom.thumbnail_url)) ? mom.thumbnail_url : '';
    const thumb = thumbUrl
        ? `<img class="ai-tl-moment-thumb" src="${esc(thumbUrl)}" alt="" loading="lazy" onerror="this.remove()">`
        : '';
    const jump = vodId
        ? `<a class="ai-tl-stamp" href="${videoHref('vod', vodId, off)}" onclick="return handleLinkClick(event, '${videoHref('vod', vodId, off)}')" title="Watch this moment"><i class="fa-solid fa-play"></i> ${stamp}</a>`
        : `<span class="ai-tl-stamp ai-tl-stamp--novod" title="No VOD available for this moment"><i class="fa-solid fa-clock"></i> ${stamp}</span>`;
    return `<div class="ai-tl-moment">${thumb}<div class="ai-tl-moment-body">${jump}<div class="ai-tl-moment-desc">${desc}</div>${tagHTML ? `<div class="ai-tl-tags">${tagHTML}</div>` : ''}</div></div>`;
}

let _aiTl = null; // AI Timeline pagination state (per channel load)

// A collapsible AI-overview body — long ones clamp with a fade + "Show more" toggle.
// Shared by the AI Timeline tab and the About tab.
function _collapsibleOverview(text) {
    const t = String(text || '').trim();
    if (!t) return '';
    if (t.length <= 320) return `<div class="ai-ov-text">${esc(t)}</div>`;
    return `<div class="ai-ov-collapse"><div class="ai-ov-text ai-ov-clamped">${esc(t)}</div><button type="button" class="ai-ov-toggle" onclick="_toggleOverview(this)">Show more <i class="fa-solid fa-chevron-down"></i></button></div>`;
}
function _toggleOverview(btn) {
    const box = btn.previousElementSibling;
    if (!box) return;
    const open = box.classList.toggle('ai-ov-expanded');
    box.classList.toggle('ai-ov-clamped', !open);
    btn.innerHTML = open ? 'Show less <i class="fa-solid fa-chevron-up"></i>' : 'Show more <i class="fa-solid fa-chevron-down"></i>';
}
window._toggleOverview = _toggleOverview;

// Short AI-generated session title (streamers reuse the same literal title). Generated in the
// background server-side and stored on the session; fall back to the real stream title.
function _aiSessionTitle(s) {
    const t = (s.ai_title || '').trim();
    return t || null;
}

/* The titles a stream had, on its card in the channel's timeline (12-11, the owner on Auto title: the titles over time
   are kept and shown on the timeline). GET /api/streams/channel/:username/titles gives the newest 200 changes; each
   stream's are listed oldest first with the time into the stream, linking into its replay there. A stream that kept
   one title shows nothing more. AI marks the titles Auto title chose. */
function _aiTlTitlesBySession(rows) {
    const out = {};
    (Array.isArray(rows) ? rows : []).forEach((r) => {
        if (!r || r.stream_id == null || !r.title) return;
        (out[r.stream_id] ||= []).push(r);
    });
    Object.values(out).forEach((list) => list.sort((a, b) => String(a.at || '').localeCompare(String(b.at || ''))));
    return out;
}
function _aiTlTitlesHTML(s, when) {
    const list = (_aiTl && _aiTl.titlesBySid && _aiTl.titlesBySid[s.id]) || [];
    if (list.length < 2) return '';
    const started = when ? Date.parse(String(when).includes('T') ? when : `${String(when).replace(' ', 'T')}Z`) : NaN;
    const row = (t) => {
        const at = Date.parse(t.at || '');
        const into = Number.isFinite(started) && Number.isFinite(at) ? Math.max(0, Math.floor((at - started) / 1000)) : null;
        const href = s.vod_id && into != null ? videoHref('vod', s.vod_id, into) : '';
        const ai = t.source === 'auto' || t.source === 'start';
        const inner = `${into != null ? `<span class="ai-tl-ts">${esc(_aiTimeFmt(into))}</span>` : ''}<span class="ai-tl-cm-text">${esc(t.title)}</span>${ai ? '<span class="ai-tl-title-ai" title="Chosen by Auto title">AI</span>' : ''}`;
        return `<li>${href ? `<a class="ai-tl-cm" href="${esc(href)}" title="Watch from here">${inner}</a>` : `<span class="ai-tl-cm">${inner}</span>`}</li>`;
    };
    return `<div class="ai-tl-titles"><div class="ai-tl-titles-h">${list.length} titles</div><ol class="ai-tl-cms">${list.map(row).join('')}</ol></div>`;
}
function _aiTimelineSessionHTML(s) {
    const when = s.started_at || s.created_at;
    const dateStr = when ? new Date((String(when).includes('T') ? when : when.replace(' ', 'T') + 'Z')).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '';
    const ov = (s.ai_overview || s.ai_overview_short || '').trim();
    const memCount = s.memory_count != null ? s.memory_count : (Array.isArray(s.memories) ? s.memories.length : 0);
    const _vodHref = s.vod_id ? `${videoHref('vod', s.vod_id)}` : null;
    const _asLink = (label) => _vodHref ? `<a href="${_vodHref}" onclick="return handleLinkClick(event, '${_vodHref}')">${label}</a>` : label;
    const aiTitle = _aiSessionTitle(s);
    const mainTitle = aiTitle ? _asLink(esc(aiTitle)) : _asLink(esc(s.title || 'Untitled stream'));
    const meta = [];
    // Stream-title → VOD link leads the meta row (only when the heading is an AI title, so it's
    // not a duplicate of the heading). Rendered inline for every item incl. lazy-loaded ones.
    if (aiTitle && _vodHref) meta.push(`<a class="ai-tl-session-vodlink" href="${_vodHref}" onclick="return handleLinkClick(event, '${_vodHref}')"><i class="fa-solid fa-film"></i> ${esc(s.title || 'stream')}</a>`);
    if (dateStr) meta.push(`<i class="fa-solid fa-calendar-day"></i> ${dateStr}`);
    if (s.duration_seconds) meta.push(`<i class="fa-solid fa-hourglass-half"></i> ${_aiTimeFmt(s.duration_seconds)}`);
    if (s.peak_viewers) meta.push(`<i class="fa-solid fa-user-group"></i> ${s.peak_viewers} peak`);
    // Stash moments for lazy DOM build on expand — keeps thousands of moments OUT of the DOM.
    if (_aiTl && Array.isArray(s.memories)) { _aiTl.moments[s.id] = s.memories; _aiTl.vodBySid[s.id] = s.vod_id || null; }
    const momentsBtn = memCount
        ? `<button type="button" class="ai-tl-moments-toggle" onclick="_aiTlToggleMoments(this)"><i class="fa-solid fa-chevron-right"></i> <span>${memCount} moment${memCount === 1 ? '' : 's'}</span></button>`
        : '';
    // Transcript button (word count) — loads the audio transcription on demand.
    const transcriptBtn = (s.has_transcript && s.word_count)
        ? `<button type="button" class="ai-tl-moments-toggle ai-tl-transcript-toggle" data-sid="${s.id}" data-vod="${s.vod_id || ''}" onclick="_aiTlToggleTranscript(this)"><i class="fa-solid fa-closed-captioning"></i> <span>${_fmtCount(s.word_count)} words</span></button>`
        : '';
    return `<div class="ai-tl-session" data-sid="${s.id}">
        <div class="ai-tl-session-head">
            <div class="ai-tl-node"></div>
            <div class="ai-tl-session-title">${mainTitle}</div>
            <div class="ai-tl-session-meta">${meta.join('<span class="ai-tl-dot">·</span>')}</div>
        </div>
        ${ov ? `<div class="ai-tl-session-overview">${_collapsibleOverview(ov)}</div>` : ''}
        ${_aiTlTitlesHTML(s, when)}
        <div class="ai-tl-session-actions">${momentsBtn}${transcriptBtn}</div>
        <div class="ai-tl-moments" hidden></div>
        <div class="ai-tl-transcript" hidden></div>
    </div>`;
}
// Map the audio model's many labels onto a few readable families with an icon. Returns
// null for labels that are speech-like or pure noise — those are not "sounds" worth a chip.
const _AI_SOUND_FAMILIES = [
    { key: 'rain',      icon: 'fa-cloud-rain',      label: 'Rain',        re: /rain|drizzle|water|drip|splash|stream|river/i },
    { key: 'thunder',   icon: 'fa-bolt',            label: 'Thunder',     re: /thunder/i },
    { key: 'wind',      icon: 'fa-wind',            label: 'Wind',        re: /wind|breeze|rustl/i },
    { key: 'music',     icon: 'fa-music',           label: 'Music',       re: /music|song|guitar|piano|drum|synth|beat|melody|singing|choir|hip hop|rock|jazz|techno|electronic/i },
    { key: 'laugh',     icon: 'fa-face-laugh',      label: 'Laughter',    re: /laugh|giggle|chuckle|snicker/i },
    { key: 'explosion', icon: 'fa-burst',           label: 'Explosion',   re: /explos|gunshot|gunfire|blast|boom|artillery|fireworks/i },
    { key: 'vehicle',   icon: 'fa-car',             label: 'Vehicle',     re: /vehicle|car\b|engine|motor|truck|bus|traffic|boat|train|aircraft|helicopter|siren/i },
    { key: 'animal',    icon: 'fa-paw',             label: 'Animal',      re: /dog|cat|bird|animal|bark|meow|chirp|insect|cricket|goose|duck|cow|horse/i },
    { key: 'keys',      icon: 'fa-keyboard',        label: 'Clicks & keys', re: /typing|keyboard|click|mouse|keys|jangl|tick|tap/i },
    { key: 'alarm',     icon: 'fa-bell',            label: 'Alarm / ding', re: /alarm|beep|ding|bell|ring|notification|chime/i },
    { key: 'crowd',     icon: 'fa-people-group',    label: 'Crowd',       re: /crowd|applause|cheer|chatter|hubbub/i },
    { key: 'kitchen',   icon: 'fa-utensils',        label: 'Kitchen',     re: /siz{1,2}l|fry|boil|cutlery|dish|kitchen|microwave|blender|chop/i },
    { key: 'tools',     icon: 'fa-screwdriver-wrench', label: 'Tools',    re: /drill|hammer|saw|tool|grind|sand|screw|crackl|rattle|clank|clink|chink|metal/i },
    { key: 'breath',    icon: 'fa-lungs',           label: 'Breath / sigh', re: /sigh|breath|gasp|yawn|cough|sneeze|snif/i },
    { key: 'door',      icon: 'fa-door-open',       label: 'Doors & steps', re: /door|footstep|walk|knock|creak/i },
    { key: 'game',      icon: 'fa-gamepad',         label: 'Game audio',  re: /video game|game|sound effect|whoosh|swoosh|zap|arcade/i },
];
function _aiSoundFamily(label) {
    const l = String(label || '').trim();
    if (!l || /^(speech|conversation|narration|monologue|male speech|female speech|child speech|silence|noise|white noise|static|hum|inside|outside|room)/i.test(l)) return null;
    for (const f of _AI_SOUND_FAMILIES) if (f.re.test(l)) return { key: f.key, icon: f.icon, label: f.label };
    return { key: 'other', icon: 'fa-volume-high', label: l.length > 28 ? l.slice(0, 26) + '…' : l };
}

// Expand/collapse a session's moments, building the moment DOM only on first expand.
function _aiTlToggleMoments(btn) {
    const session = btn.closest('.ai-tl-session');
    const box = session?.querySelector('.ai-tl-moments');
    if (!session || !box) return;
    if (!box.hidden) { box.hidden = true; btn.classList.remove('open'); return; }
    if (!box.dataset.built) {
        const sid = session.dataset.sid;
        const mems = (_aiTl && _aiTl.moments[sid]) || [];
        box.innerHTML = mems.map(m => _aiTimelineMomentHTML(m, _aiTl && _aiTl.vodBySid[sid])).join('') || '<p class="muted" style="padding:6px">No moment details.</p>';
        box.dataset.built = '1';
    }
    box.hidden = false; btn.classList.add('open');
}

// Expand/collapse a session's audio transcript, fetched on demand. Each segment deep-links
// to the VOD at that moment's timestamp.
async function _aiTlToggleTranscript(btn) {
    const session = btn.closest('.ai-tl-session');
    const box = session?.querySelector('.ai-tl-transcript');
    if (!session || !box) return;
    if (!box.hidden) { box.hidden = true; btn.classList.remove('open'); return; }
    box.hidden = false; btn.classList.add('open');
    if (!box.dataset.built) {
        box.dataset.built = '1';
        box.innerHTML = '<div class="loading" style="padding:8px"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Loading transcript…</div>';
        try {
            const data = await api(`/chat-ai/transcript/${session.dataset.sid}`);
            const segs = data.segments || [];
            const vod = data.vodId;
            // Speech and detected sounds are different things: speech reads as lines, sounds
            // as a quiet strip of chips between them (grouped, deduplicated, family-merged —
            // "Rain / Raindrop / Rain on surface / Water" is one "Rain" chip, not four rows).
            const rows = [
                ...segs.map(sg => ({ t: sg.start || 0, kind: 'speech', text: String(sg.text || '').replace(/^\s*(?:>>|--?|•)\s*/, '').trim() })).filter(r => r.text),
                ...(data.events || []).map(e => ({ t: e.start_sec || 0, kind: 'sound', label: String(e.label || ''), conf: Number(e.confidence) || 0 })),
            ].sort((a, b) => a.t - b.t);
            if (!rows.length) { box.innerHTML = '<p class="muted" style="padding:6px">No transcript available.</p>'; return; }
            const blocks = [];
            for (const r of rows) {
                if (r.kind === 'speech') { blocks.push(r); continue; }
                const fam = _aiSoundFamily(r.label);
                if (!fam) continue;                          // speech-like / noise labels are not "sounds"
                if (r.conf && r.conf < 0.3) continue;        // too unsure to show
                const last = blocks[blocks.length - 1];
                if (last && last.kind === 'sounds') {
                    const hit = last.items.find(i => i.key === fam.key);
                    if (hit) { hit.n++; hit.conf = Math.max(hit.conf, r.conf); } else last.items.push({ ...fam, n: 1, conf: r.conf, t: r.t });
                    last.tEnd = r.t;
                } else blocks.push({ kind: 'sounds', t: r.t, tEnd: r.t, items: [{ ...fam, n: 1, conf: r.conf, t: r.t }] });
            }
            const nSpeech = blocks.filter(b => b.kind === 'speech').length, nSound = blocks.filter(b => b.kind === 'sounds').length;
            const cov = data.coverageSec ? `${_aiTimeFmt(data.coverageSec)} of speech transcribed` : '';
            // A stream recorded in parts links each moment into the part that recorded it, at that part's own time.
            const parts = Array.isArray(data.parts) ? data.parts.filter(p => p && p.vod_id && Number.isFinite(p.at)) : [];
            const where = (t) => {
                let p = null;
                for (const x of parts) if (x.at <= t + 0.5) p = x;
                return p ? { vod: p.vod_id, at: Math.max(0, t - p.at) } : vod ? { vod, at: t } : null;
            };
            const jumpFor = (t, cls = 'ai-tl-ts') => {
                const w = where(t);
                if (!w) return `<span class="${cls}">${_aiTimeFmt(t)}</span>`;
                const href = videoHref('vod', w.vod, Math.floor(w.at));
                return `<a class="${cls}" href="${href}" onclick="return handleLinkClick(event, '${href}')" title="Watch from here">${_aiTimeFmt(t)}</a>`;
            };
            const toolbar = `<div class="ai-tl-tr-bar">
                <div class="ai-tl-tr-filter" role="tablist">
                    <button type="button" class="active" data-f="all">All</button>
                    <button type="button" data-f="speech"><i class="fa-solid fa-comment"></i> Speech <span>${nSpeech}</span></button>
                    <button type="button" data-f="sounds"><i class="fa-solid fa-wave-square"></i> Sounds <span>${nSound}</span></button>
                </div>
                <span class="ai-tl-tr-hint">${cov ? cov + ' · ' : ''}sounds are detected by the audio model — hover a chip for its confidence</span>
            </div>`;
            box.innerHTML = toolbar + blocks.map(b => {
                if (b.kind === 'speech') return `<div class="ai-tl-tr-line ai-tl-tr-speech">${jumpFor(b.t)}<span class="ai-tl-tr-text">${esc(b.text)}</span></div>`;
                const span = b.tEnd > b.t + 2 ? `${_aiTimeFmt(b.t)}–${_aiTimeFmt(b.tEnd)}` : _aiTimeFmt(b.t);
                const chips = b.items.sort((x, y) => y.n - x.n).map(i => `<span class="ai-tl-sound ai-tl-sound--${i.key}" title="${esc(i.label)} · confidence ${(i.conf * 100).toFixed(0)}%"><i class="fa-solid ${i.icon}"></i>${esc(i.label)}${i.n > 1 ? `<b>×${i.n}</b>` : ''}</span>`).join('');
                return `<div class="ai-tl-tr-line ai-tl-tr-sounds">${jumpFor(b.t, 'ai-tl-ts ai-tl-ts--sound')}<div class="ai-tl-sound-strip" title="${esc(span)}">${chips}</div></div>`;
            }).join('');
            box.querySelectorAll('.ai-tl-tr-filter button').forEach(btn => btn.addEventListener('click', () => {
                box.querySelectorAll('.ai-tl-tr-filter button').forEach(b => b.classList.toggle('active', b === btn));
                box.dataset.filter = btn.dataset.f;
            }));
        } catch { box.innerHTML = '<p class="muted" style="padding:6px">Couldn\'t load transcript.</p>'; box.dataset.built = ''; }
    }
}

function _aiTlMonthKey(when) {
    if (!when) return null;
    const d = new Date(String(when).includes('T') ? when : when.replace(' ', 'T') + 'Z');
    if (isNaN(d)) return null;
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
// Month-jump bar built from the lightweight index (all sessions, newest first).
function _aiTlBuildMonthBar() {
    if (!_aiTl || !_aiTl.index) return '';
    const order = [], firstSid = {};
    for (const s of _aiTl.index) {
        const k = _aiTlMonthKey(s.when);
        if (!k) continue;
        if (firstSid[k] == null) { firstSid[k] = s.id; order.push(k); }
    }
    if (order.length <= 1) return '';
    const chips = order.map(k => {
        const [y, m] = k.split('-');
        const label = new Date(y, +m - 1, 1).toLocaleDateString([], { month: 'short', year: 'numeric' });
        return `<button type="button" class="ai-tl-month" data-sid="${firstSid[k]}" onclick="_aiTlJumpTo(this.dataset.sid)">${esc(label)}</button>`;
    }).join('');
    return `<div class="ai-tl-months"><span class="ai-tl-months-label"><i class="fa-solid fa-calendar-days"></i> Jump to</span>${chips}</div>`;
}

// Jump to a session: load pages until it's in the DOM, then scroll + flash it.
// Switch between the "As a streamer" / "As a chatter" panes.
function _aiTlSwitchSide(side, btn) {
    document.querySelectorAll('#ch-ai-timeline .ai-tl-subtab').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('#ch-ai-timeline .ai-tl-pane').forEach(p => p.classList.toggle('ai-tl-pane--hidden', p.dataset.side !== side));
}

async function _aiTlJumpTo(sid) {
    // Make sure the streamer pane (which holds the sessions + month bar) is the active one.
    const btn = document.querySelector('#ch-ai-timeline .ai-tl-subtab[data-side="streamer"]');
    if (btn && !btn.classList.contains('active')) _aiTlSwitchSide('streamer', btn);

    let guard = 0;
    while (!document.querySelector(`.ai-tl-session[data-sid="${sid}"]`) && _aiTl && _aiTl.hasMore && guard++ < 60) {
        await _aiTlLoadMore();
    }
    const scrollToTarget = () => {
        const el = document.querySelector(`.ai-tl-session[data-sid="${sid}"]`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return el;
    };
    // Wait for images/content above to settle before measuring (a plain single scroll lands
    // "halfway" because lazy content shifts positions after the scroll). Re-scroll a couple
    // of times to correct for reflow, and pause the infinite-scroll loader during the jump.
    _aiTl.jumping = true;
    const el = scrollToTarget();
    if (el) {
        el.classList.add('ai-tl-flash');
        setTimeout(() => el.classList.remove('ai-tl-flash'), 1600);
        // Wait for any images currently in the timeline to finish, then re-align.
        const imgs = Array.from(document.querySelectorAll('#ai-tl-track img')).filter(i => !i.complete);
        await Promise.race([
            Promise.all(imgs.map(i => new Promise(r => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))),
            new Promise(r => setTimeout(r, 700)),
        ]);
        scrollToTarget();
        setTimeout(scrollToTarget, 250);
    }
    _aiTl.jumping = false;
}

async function _aiTlLoadMore() {
    if (!_aiTl || _aiTl.loading || !_aiTl.hasMore) return;
    _aiTl.loading = true;
    const track = document.getElementById('ai-tl-track');
    try {
        const data = await api(`/chat-ai/timeline/${encodeURIComponent(_aiTl.username)}?offset=${_aiTl.offset}&limit=${_aiTl.limit}`);
        const sessions = data.sessions || [];
        if (track && sessions.length) track.insertAdjacentHTML('beforeend', sessions.map(_aiTimelineSessionHTML).join(''));
        _aiTl.offset += sessions.length;
        _aiTl.hasMore = !!data.hasMore && sessions.length > 0;
        if (!_aiTl.hasMore) document.getElementById('ai-tl-sentinel')?.remove();
    } catch { _aiTl.hasMore = false; }
    finally { _aiTl.loading = false; }
}

async function loadChannelAiTimeline(username) {
    const wrap = document.getElementById('ch-ai-timeline');
    if (!wrap) return;
    try { _aiTl?.io?.disconnect(); } catch { /* */ }
    wrap.innerHTML = '<div class="loading">Loading AI timeline…</div>';
    _aiTl = { username, offset: 0, limit: 12, hasMore: false, loading: false, moments: {}, vodBySid: {}, index: null, io: null, titlesBySid: {} };
    try {
        const [data, titles] = await Promise.all([
            api(`/chat-ai/timeline/${encodeURIComponent(username)}?offset=0&limit=12`),
            api(`/streams/channel/${encodeURIComponent(username)}/titles?limit=200`).catch(() => null),
        ]);
        _aiTl.titlesBySid = _aiTlTitlesBySession(titles && titles.titles);
        const sessions = data.sessions || [];
        const dn = esc(data.display_name || username);
        const streamerOv = data.overview && (data.overview.overview || data.overview.overview_short);
        const chat = data.chatInsight;
        const chatOverall = chat && (chat.overview_alltime || chat.overview_24h);
        const chatMoments = (chat && Array.isArray(chat.timeline)) ? chat.timeline.slice().reverse() : [];
        const compactDays = (data.chatMemory && Array.isArray(data.chatMemory.entries)) ? data.chatMemory.entries : [];
        const groupedMoments = Object.values(chatMoments.reduce((days, m) => {
            const day = String(m.ts || '').slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return days;
            (days[day] ||= { period_start: day, summary: '', highlights: [], message_count: 0 }).highlights.push({ detail: m.detail || m.label, at: m.ts });
            return days;
        }, {})).sort((a, b) => b.period_start.localeCompare(a.period_start));
        const chatDays = compactDays.length ? compactDays : groupedMoments;
        const hasStreamer = !!(sessions.length || streamerOv);
        const hasChatter = !!(chatOverall || chatDays.length);
        const combined = data.combinedOverview;
        if (!combined && !hasStreamer && !hasChatter) {
            wrap.innerHTML = `<div class="ai-tl-empty"><i class="fa-solid fa-brain"></i><p>No AI timeline yet.</p><p class="muted">As ${dn} streams and chats, the AI builds an overview here — with links straight to the VOD moments.</p></div>`;
            return;
        }
        _aiTl.index = data.index || [];
        _aiTl.offset = sessions.length;
        _aiTl.hasMore = !!data.hasMore;

        // Combined "whole person" overview at the very top — ONLY when they have BOTH a streamer
        // and a chatter overview. With only one, this would just duplicate the single "As a
        // streamer"/"As a chatter" card below it, so we omit it.
        const hasBothOverviews = !!(streamerOv && chatOverall);
        const topText = hasBothOverviews ? (combined || `${streamerOv}\n\n${chatOverall}`) : '';
        const header = topText
            ? `<div class="ai-tl-overview-card"><div class="ai-tl-overview-label"><i class="fa-solid fa-sparkles"></i> Overall AI overview <span class="ai-tl-ov-sub">as a streamer &amp; chatter</span></div>${_collapsibleOverview(topText)}</div>`
            : '';

        // ── As a streamer (inner content, no label — the sub-tab / side-label supplies it) ──
        let streamerInner = '';
        if (hasStreamer) {
            // The streamer's own AI overview leads this pane (mirrors the chatter pane).
            const streamerOvCard = streamerOv
                ? `<div class="ai-tl-overview-card"><div class="ai-tl-overview-label"><i class="fa-solid fa-tower-broadcast"></i> As a streamer</div>${_collapsibleOverview(streamerOv)}</div>`
                : '';
            const summary = `<div class="ai-tl-summary">${data.sessionCount || sessions.length} session${(data.sessionCount || sessions.length) === 1 ? '' : 's'} · ${data.momentCount || 0} AI moment${(data.momentCount || 0) === 1 ? '' : 's'} tracked</div>`;
            streamerInner = streamerOvCard + summary + _aiTlBuildMonthBar()
                + `<div class="ai-tl-track" id="ai-tl-track">${sessions.map(_aiTimelineSessionHTML).join('')}</div>`
                + `<div id="ai-tl-sentinel" class="ai-tl-sentinel">${_aiTl.hasMore ? '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Loading more…' : ''}</div>`;
        }

        // ── As a chatter (inner content) ──
        let chatterInner = '';
        if (hasChatter) {
            const dayLabel = (d) => { const t = Date.parse(String(d || '').slice(0, 10) + 'T12:00:00Z'); return Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: new Date(t).getUTCFullYear() === new Date().getUTCFullYear() ? undefined : 'numeric', timeZone: 'UTC' }) : String(d || ''); };
            const parseTime = value => value ? Date.parse(String(value).replace(' ', 'T').replace(/Z?$/, 'Z')) : NaN;
            const momentRow = (h) => {
                const session = [...sessions, ...(data.index || [])].find(s => Number(s.id) === Number(h.stream_id));
                const started = parseTime(session && (session.started_at || session.created_at || session.when));
                const at = parseTime(h.at);
                const offset = Number.isFinite(started) && Number.isFinite(at) ? Math.max(0, Math.floor((at - started) / 1000)) : 0;
                const href = session?.vod_id ? videoHref('vod', session.vod_id, offset) : '';
                const clock = Number.isFinite(at) ? new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
                const inner = `${clock ? `<span class="ai-tl-ts">${esc(clock)}</span>` : ''}<span class="ai-tl-cm-text">${esc(h.detail || '')}</span>${href ? '<i class="fa-solid fa-play ai-tl-cm-go" aria-hidden="true"></i>' : ''}`;
                return `<li>${href ? `<a class="ai-tl-cm" href="${esc(href)}" title="Watch this moment">${inner}</a>` : `<span class="ai-tl-cm">${inner}</span>`}</li>`;
            };
            const momentsHTML = chatDays.length ? `<div class="ai-tl-track">${chatDays.map(t => {
                const hs = t.highlights || [];
                return `
                <div class="ai-tl-session">
                    <div class="ai-tl-session-head"><div class="ai-tl-node"></div>
                        <div class="ai-tl-session-title">${esc(dayLabel(t.period_start))}</div>
                        <div class="ai-tl-session-meta">${t.message_count ? `${_fmtCount(t.message_count)} messages` : ''}${t.message_count && hs.length ? ' · ' : ''}${hs.length ? `${hs.length} moment${hs.length === 1 ? '' : 's'}` : ''}</div></div>
                    ${t.summary ? `<div class="ai-tl-session-overview">${_collapsibleOverview(t.summary)}</div>` : ''}
                    ${hs.length ? `<ol class="ai-tl-cms">${hs.slice(0, 5).map(momentRow).join('')}</ol>` : ''}
                    ${hs.length > 5 ? `<details class="ai-tl-cms-more"><summary>${hs.length - 5} more moment${hs.length - 5 === 1 ? '' : 's'}</summary><ol class="ai-tl-cms">${hs.slice(5).map(momentRow).join('')}</ol></details>` : ''}
                </div>`;
            }).join('')}</div>` : '';
            chatterInner = (chatOverall ? `<div class="ai-tl-overview-card"><div class="ai-tl-overview-label"><i class="fa-solid fa-comments"></i> As a chatter</div>${_collapsibleOverview(chatOverall)}${chat.message_count ? `<p class="ai-tl-summary" style="margin:8px 0 0">~${chat.message_count} messages analyzed</p>` : ''}</div>` : '')
                + momentsHTML;
        }

        // Both sides → sub-tabs (so you don't scroll past the whole streamer timeline to reach
        // chat). One side → a plain labelled section.
        const bothSides = hasStreamer && hasChatter;
        let sidesHTML;
        if (bothSides) {
            sidesHTML = `<div class="ai-tl-subtabs">
                    <button class="ai-tl-subtab active" data-side="streamer" onclick="_aiTlSwitchSide('streamer', this)"><i class="fa-solid fa-tower-broadcast"></i> As a streamer</button>
                    <button class="ai-tl-subtab" data-side="chatter" onclick="_aiTlSwitchSide('chatter', this)"><i class="fa-solid fa-comments"></i> As a chatter</button>
                </div>
                <div class="ai-tl-pane" data-side="streamer">${streamerInner}</div>
                <div class="ai-tl-pane ai-tl-pane--hidden" data-side="chatter">${chatterInner}</div>`;
        } else if (hasStreamer) {
            sidesHTML = streamerOv ? streamerInner : `<div class="ai-tl-side-label"><i class="fa-solid fa-tower-broadcast"></i> As a streamer</div>${streamerInner}`;
        } else {
            sidesHTML = chatOverall ? chatterInner : `<div class="ai-tl-side-label"><i class="fa-solid fa-comments"></i> As a chatter</div>${chatterInner}`;
        }

        wrap.innerHTML = header + sidesHTML;
        const sentinel = document.getElementById('ai-tl-sentinel');
        if (sentinel && _aiTl.hasMore && 'IntersectionObserver' in window) {
            _aiTl.io = new IntersectionObserver(ents => { if (!_aiTl.jumping && ents.some(e => e.isIntersecting)) _aiTlLoadMore(); }, { rootMargin: '700px' });
            _aiTl.io.observe(sentinel);
        } else if (sentinel && !_aiTl.hasMore) {
            sentinel.remove();
        }
    } catch (err) {
        wrap.innerHTML = `<div class="ai-tl-empty"><i class="fa-solid fa-triangle-exclamation"></i><p>Couldn't load the AI timeline.</p><button class="btn btn-small btn-outline" onclick="loadChannelAiTimeline('${esc(username)}')">Retry</button></div>`;
    }
}

/** The page is showing a live stream. On a phone held upright this is the watch screen (channel.css "Watching on a
 *  phone"): the app bar steps aside, the chat is docked, and the channel line opens on a tap. */
function _setChannelLive(live) {
    const page = document.getElementById('page-channel');
    if (!page) return;
    page.classList.toggle('ch-is-live', !!live);
    const bar = document.getElementById('ch-info-bar');
    if (!bar) return;
    bar.classList.remove('ch-info-open');
    const left = bar.querySelector('.ch-info-bar-left');
    if (!left || left._ovInfoTap) return;
    left._ovInfoTap = true;
    // A tap on the channel line shows or hides the rest of it (the AI line, the description, the totals). Only where
    // the line is folded: on a wide screen it is always open, so the tap does nothing there.
    left.addEventListener('click', (e) => {
        if (e.target.closest('a, button, input, select, textarea')) return;
        if (!page.classList.contains('ch-is-live') || !matchMedia('(max-width: 768px) and (orientation: portrait)').matches) return;
        const open = bar.classList.toggle('ch-info-open');
        left.setAttribute('aria-expanded', String(open));
    });
}

// The footer while the stream plays is the quiet one-line footer; an offline channel gets the whole footer, where someone
// looks for where to go next (owner, 2026-10-27). The shared footer's claim (openvibe-shared 4.15): it holds while the
// stream is live and is released when the stream ends or the page is left (public/js/footer-live.js keeps channels full).
let _footerRelease = null;
function _channelFooter(live) {
    const F = window.OpenVibeFooter;
    if (!F || typeof F.claim !== 'function') return;
    if (live && !_footerRelease) {
        _footerRelease = F.claim('compact', 'channel-live');
        if (window.ov) ov.scope().onDispose(() => _channelFooter(false));
    } else if (!live && _footerRelease) {
        _footerRelease();
        _footerRelease = null;
    }
}

// The channel's OpenVibe.Bot robot panel (roadmap T15 R9). `bot_embed` is only in the channel JSON with
// LIVE_BOT_EMBED on, and public/js/bot-embed.js (feature "botEmbed") only loads for a bound channel, so with
// the flag off this does nothing. The frame goes when the route ends, closing its socket to Bot.
// The panel's Drive asks this page for a ticket: a viewer signed in here drives with no popup or second sign-in
// (POST /api/streams/channel/:username/bot/ticket; Bot decides who may). When the robot's owner has not turned the
// panel on, viewers do not see an empty box; the owner keeps the frame, which links to the switch on openvibe.bot.
// Where the controls go is the viewer's choice (on the video / under the video / hidden), kept in localStorage
// per channel and robot and beating the streamer's default from bot_embed.controls_mode.
let _botEmbedStop = null;
let _botSetupStop = null;   // the controller setup's frame, under the video beside the controls on it (Controllers)
function _applyBotEmbed(botEmbed, username) {
    const box = document.getElementById('ch-bot-container');
    if (!box) return;
    const section = document.getElementById('ch-bot-section');
    const slot = document.getElementById('ch-bot-overlay-slot');
    const switchWrap = document.getElementById('ch-bot-mode-inline');
    const menu = document.getElementById('ch-bot-mode-menu');
    const menuBtn = document.getElementById('ch-bot-mode-btn');
    const cardBar = document.getElementById('ch-bot-card-bar');
    const cardSwitch = document.getElementById('ch-bot-card-switch');
    const tabs = document.getElementById('ch-bot-tabs');
    const openLink = document.getElementById('ch-bot-open');
    const presenceRow = document.getElementById('ch-bot-offline-row');
    const presenceName = document.getElementById('ch-bot-offline-name');
    const presenceText = document.getElementById('ch-bot-offline-status');
    const lastOnline = document.getElementById('ch-bot-last-online');
    const presenceButton = document.getElementById('ch-bot-offline-show');
    const pageEl = document.getElementById('page-channel');
    // A phone held upright: the full panel shares the chat's place behind two tabs, and the default is a row.
    const phoneMq = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 768px) and (orientation: portrait)') : null;
    const player = document.getElementById('video-container');
    const robotId = botEmbed && botEmbed.robot_id ? botEmbed.robot_id : null;
    _applyBotEmbed.robotNow = robotId;
    const visitKey = robotId && botEmbed.url ? `${username}|${robotId}|${botEmbed.url}` : null;
    if (_applyBotEmbed.presenceVisit && _applyBotEmbed.presenceVisit.key !== visitKey) {
        _applyBotEmbed.presenceVisit.stop(); _applyBotEmbed.presenceVisit = null;
    }
    const visitOf = () => _applyBotEmbed.presenceVisit && _applyBotEmbed.presenceVisit.key === visitKey ? _applyBotEmbed.presenceVisit : null;
    // A visit Bot refused keeps its place (so a redraw does not start watching again) but shows nothing it saw before.
    const presenceState = () => { const visit = visitOf(); return visit && !visit.refused ? visit.availability.state() : null; };
    // Only the confirmed status and observed last-online time belong in the row. Missing or refused status is not offline.
    function presenceUI() {
        if (!presenceRow) return;
        const state = presenceState(), folded = !!(state && state.collapsed);
        const known = !!(robotId && state && (state.online === false || folded));
        // Folded, an offline robot takes no room at all (the owner, 12-28, a phone: "waste of space"): it is one line in the
        // channel's menu, and its panel is back by itself when it is online. Opened from there, the row says so and closes it.
        const away = known && folded && state.online === false;
        const visible = known && !away;   // closed by hand while it is online: the row stays, to open it again
        presenceRow.hidden = !visible;
        const menuItem = document.getElementById('ch-menu-robot');
        if (menuItem) {
            menuItem.hidden = !away;
            const called = botEmbed && (botEmbed.robot_name || botEmbed.name);
            const words = menuItem.querySelector('span');
            if (words) words.textContent = `${typeof called === 'string' && called.trim() ? called.trim().slice(0, 40) : 'Robot'} (offline)`;
        }
        if (pageEl && pageEl.classList) pageEl.classList.toggle('ch-bot-presence-row', visible);
        if (section && section.classList) {
            section.classList.toggle('ch-bot-offline-folded', folded);
            section.classList.toggle('ch-bot-away', away);
            section.setAttribute('aria-labelledby', folded ? 'ch-bot-offline-name' : 'ch-bot-heading');
        }
        if (away && presenceButton) { presenceButton.setAttribute('aria-expanded', 'false'); presenceButton.textContent = 'Show'; }
        if (!visible) return;
        const name = botEmbed && (botEmbed.robot_name || botEmbed.name);
        if (presenceName) presenceName.textContent = typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : 'Robot';
        if (presenceText) presenceText.textContent = state.online === true ? 'online' : state.online === false ? 'offline' : 'Status unavailable';
        if (lastOnline) {
            const known = state.online === false && state.lastOnlineAt != null;
            lastOnline.hidden = !known;
            if (known) {
                const at = new Date(state.lastOnlineAt);
                lastOnline.dateTime = at.toISOString();
                lastOnline.textContent = `Last seen ${at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
            }
        }
        if (presenceButton) {
            const expanded = !folded && _applyBotEmbed.mode !== 'hidden';
            presenceButton.setAttribute('aria-expanded', String(expanded));
            presenceButton.textContent = expanded ? 'Hide' : 'Show';
        }
    }
    _applyBotEmbed.presenceUI = presenceUI;
    function animateOpening(from) {
        if (!section || !section.animate || !(from > 0) || document.documentElement.dataset.ovMotion === 'off' ||
            window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const to = section.getBoundingClientRect().height;
        if (to <= from + 1) return;
        if (section._botOpening) section._botOpening.cancel();
        section._botOpening = section.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 240, easing: 'ease-out' });
    }
    function ensurePresence() {
        if (!visitKey || !presenceRow || typeof BotEmbed.createAvailability !== 'function' || typeof BotEmbed.watchStatus !== 'function') return;
        if (visitOf()) return;
        const availability = BotEmbed.createAvailability({ onChange(before, after) {
            if (visitOf() !== visit || visit.refused) return;
            if (before.collapsed !== after.collapsed || before.forcePanel !== after.forcePanel) {
                const from = section && section.getBoundingClientRect ? section.getBoundingClientRect().height : 0;
                if (after.forcePanel) _applyBotEmbed.tab = 'robot';
                _applyBotEmbed.render();
                if (before.collapsed && !after.collapsed) animateOpening(from);
            } else if (_applyBotEmbed.presenceUI) _applyBotEmbed.presenceUI();
        } });
        const visit = { key: visitKey, availability, watchStop: null, refused: false,
            stop() { availability.stop(); if (this.watchStop) this.watchStop(); } };
        _applyBotEmbed.presenceVisit = visit;
        visit.watchStop = BotEmbed.watchStatus(botEmbed, { win: window, onStatus: (online) => availability.update(online),
            onUnavailable: (reason) => availability.unavailable(reason) });
    }
    if (presenceButton && presenceButton.dataset.bound !== '1') {
        presenceButton.dataset.bound = '1';
        presenceButton.addEventListener('click', () => {
            const visit = _applyBotEmbed.presenceVisit;
            if (visit && !visit.refused) visit.availability.toggle(presenceButton.getAttribute('aria-expanded') !== 'true');
        });
    }
    const robotItem = document.getElementById('ch-menu-robot');
    if (robotItem && robotItem.dataset.bound !== '1') {
        robotItem.dataset.bound = '1';
        robotItem.addEventListener('click', () => {
            const visit = _applyBotEmbed.presenceVisit;
            document.getElementById('ch-more')?.removeAttribute('open');
            if (visit && !visit.refused) visit.availability.toggle(true);
            document.getElementById('ch-bot-section')?.scrollIntoView({ block: 'nearest' });
            if (presenceButton) presenceButton.focus({ preventScroll: true });   // the way back: Hide
        });
    }
    // Another robot (or none): its stage says again whether it has a game.
    if (slot && slot.classList && _applyBotEmbed.stageGame !== robotId) slot.classList.remove('is-stage-game');
    { const v = document.getElementById('video-container'); if (v && v.classList) v.classList.remove('is-stage-idle'); }   // a new frame starts awake

    function stopFrame() {
        if (_botEmbedStop) { _botEmbedStop(); _botEmbedStop = null; }
        if (_botSetupStop) { _botSetupStop(); _botSetupStop = null; }
    }
    // Controllers (12-12, Maticus: "when i click on Controllers, the game disappears and no robot control"): the setup
    // opens under the video in its own frame while the controls stay on the video, so the game and the driving go on.
    // Both frames are Bot's and share the controller setup (its own storage), so a change applies at once.
    function mountSetup(container) {
        const frame = BotEmbed.mount(container, botEmbed, { mode: 'controllers', toggleSection: true });
        if (frame && typeof BotEmbed.listen === 'function') {
            _botSetupStop = BotEmbed.listen({
                frame, botEmbed,
                requestTicket: async () => ({ message: 'Drive with the controls on the video.' }),
                onOpenPanel: () => _applyBotEmbed.choose('panel'),
            });
        }
        return frame;
    }
    function clear(container) {
        if (!container) return;
        try { container.replaceChildren(); } catch { /* a fake in the tests */ }
    }
    // The player's bar keeps its own room: the overlay layer ends above it, never over the controls or the pills.
    function setBar() {
        if (!player || !player.querySelector) return;
        const bar = player.querySelector('.video-overlay');
        if (!bar || !bar.getBoundingClientRect) return;
        const h = Math.round(bar.getBoundingClientRect().height);
        if (h > 0) player.style.setProperty('--ch-bot-bar-h', `${h}px`);
    }
    _applyBotEmbed.setBar = setBar;
    function mountIn(container, mode, toggleSection) {
        stopFrame();
        const before = container && container.firstChild;
        // The full panel without its activity feed: that has its own tab now (12-05).
        const frame = BotEmbed.mount(container, botEmbed, { mode: mode === 'panel' ? 'panel-tabbed' : mode, toggleSection });
        if (frame && frame !== before) keysFresh();
        if (frame && typeof BotEmbed.listen === 'function') {
            _botEmbedStop = BotEmbed.listen({
                frame, botEmbed,
                requestTicket: async () => {
                    if (!currentUser) return { message: 'Sign in on OpenVibe.Live to drive the robot.' };
                    try {
                        return await api(`/streams/channel/${encodeURIComponent(username)}/bot/ticket`, { method: 'POST', body: { robot_id: robotId } });
                    } catch (e) { return { message: (e && e.message) || 'You cannot drive this robot from here.' }; }
                },
                onRefused: () => {
                    if (currentUser && currentUser.username === username) return;
                    const visit = visitOf(); if (visit) { visit.refused = true; visit.stop(); }
                    presenceUI();
                    stopFrame();
                    clear(slot); clear(box);
                    if (slot) slot.hidden = true;
                    if (section) section.hidden = true;
                    pageClasses(null);
                },
                onOpenPanel: () => _applyBotEmbed.choose('panel'),
                // The stream's own shape, for the stage's taps over it (OpenVibe.Bot public/stage-view.js).
                video: () => document.querySelector('#video-container video'),
                // A JSMPEG stream's live picture is this canvas: the stage hears its drawn rect as it does a video's.
                canvas: () => document.getElementById('video-canvas'),
                // A game reaches the video's foot, under the player's bar: the stage keeps its sheets and chips above the bar.
                safeBottom: () => {
                    if (!slot || !slot.classList || !slot.classList.contains('is-stage-game') || !player || !player.querySelector) return 0;
                    const bar = player.querySelector('.video-overlay');
                    return bar && bar.getBoundingClientRect ? bar.getBoundingClientRect().height : 0;
                },
                // The stage's chips fade while its player sits still (OpenVibe.Bot stage-view.js, 12-12): so does the player's bar.
                onIdle: (on) => {
                    const v = document.getElementById('video-container');
                    if (v && v.classList) v.classList.toggle('is-stage-idle', !!on && _applyBotEmbed.mode === 'overlay');
                },
                onKeys: (room) => { if (_applyBotEmbed.robotNow === robotId) setKeys(room); },
                onStage: (d) => {
                    // A game is drawn to the video's bottom edge: the layer reaches it, under the player's bar.
                    if (slot && d && d.game && slot.classList) slot.classList.add('is-stage-game');
                    if (!d || !d.game || _applyBotEmbed.stageGame === robotId) return;
                    _applyBotEmbed.stageGame = robotId;
                    if (_applyBotEmbed.mode === 'panel' && !BotEmbed.readChoice(window, username, robotId)) _applyBotEmbed.render();
                },
                onFocusPlayer: () => {
                    const v = document.getElementById('video-container');
                    if (v && v.focus) { try { v.focus({ preventScroll: true }); } catch { v.focus(); } }
                },
            });
        }
        return frame;
    }
    const MODE_NAME = { overlay: 'on the video', panel: 'under the video', controllers: 'controller setup', window: 'popped out', hidden: 'hidden' };
    // The panel in the shared window (ov-window.js beside the navbar's scripts): moved by its head, sized by its corner,
    // its place and size kept per robot. Closing it puts the panel back under the video.
    function closeWindow() {
        const w = _applyBotEmbed.win;
        if (!w) return;
        _applyBotEmbed.win = null;
        _applyBotEmbed.closingWin = true;
        try { w.close(); } catch { /* already gone */ }
        _applyBotEmbed.closingWin = false;
    }
    function withWindow(fn) {
        if (window.OVWindow) return fn();
        let sc = document.getElementById('ov-window-script');
        if (!sc) { sc = document.createElement('script'); sc.id = 'ov-window-script'; sc.async = true; sc.src = (window.ov && ov.url) ? ov.url('/shared/ov-window.js') : '/shared/ov-window.js'; document.head.appendChild(sc); }
        sc.addEventListener('load', () => { if (window.OVWindow) fn(); }, { once: true });
    }
    function openWindow() {
        withWindow(() => {
            if (_applyBotEmbed.mode !== 'window' || _applyBotEmbed.win) return;
            const wrap = document.createElement('div');
            wrap.className = 'ch-bot-win';
            const w = window.OVWindow.open({
                // It grows out of the switch's Window button (on a page load too, where nothing was pressed).
                from: (cardBar && cardBar.querySelector && cardBar.querySelector('[data-bot-mode="window"]')) || undefined,
                id: `ov-bot-${robotId}`, kind: 'panel', title: 'Robot', label: 'Robot controls', width: 440, body: wrap,
                resizable: true, minWidth: 300, minHeight: 240,
                onClose: () => { if (!_applyBotEmbed.closingWin && _applyBotEmbed.mode === 'window') { _applyBotEmbed.win = null; _applyBotEmbed.choose('panel'); } },
            });
            if (w.body) w.body.style.padding = '0';
            if (w.el && !w.el.style.height) w.el.style.height = '540px';
            _applyBotEmbed.win = w;
            _applyBotEmbed.frame = mountIn(wrap, 'panel', false);
        });
    }
    // The page knows the place (phone layout in channel.css) and, for the full panel on a phone, which tab is open.
    // The Robot tab is open while the full panel is the place and the person has not gone back to Chat; any other place
    // keeps the sheet on Chat, and the Robot tab offers the panel.
    function pageClasses(mode) {
        if (!pageEl || !pageEl.classList) return;
        // The Controllers tab sits where the panel does (under the video; a phone's Robot tab).
        const underVideo = mode === 'panel' || mode === 'controllers';
        const activityPane = !!mode && _applyBotEmbed.tab === 'activity';
        const robotPane = underVideo && _applyBotEmbed.tab !== 'chat' && !activityPane;
        pageEl.classList.toggle('ch-bot-activity', activityPane);
        if (activityPane) mountActivity();
        pageEl.classList.toggle('ch-has-bot', !!mode);
        pageEl.classList.toggle('ch-bot-panel', underVideo);
        pageEl.classList.toggle('ch-bot-compact', mode === 'compact');
        // The controls over the picture: the sound's tap layer lets presses through to them (channel.css).
        pageEl.classList.toggle('ch-bot-overlay', mode === 'overlay' || mode === 'controllers');   // Controllers keeps them on the video
        pageEl.classList.toggle('ch-bot-chat', underVideo && !robotPane);
        keysPlace();
        if (tabs && tabs.querySelectorAll) {
            for (const b of tabs.querySelectorAll('[data-bot-tab]')) {
                const open = b.dataset.botTab === 'activity' ? activityPane : b.dataset.botTab === 'robot' ? robotPane : !robotPane && !activityPane;
                b.setAttribute('aria-selected', String(open));
                const word = b.querySelector('span');
                if (word && !b.getAttribute('aria-label')) b.setAttribute('aria-label', word.textContent.trim());   // named when only the icon shows
            }
            moveInk();
        }
    }
    // A stage game's keys (12-31): on a phone held upright they get a strip of their own under the picture, with the
    // frame over it (channel.css .ch-bot-keys), as high as the frame says (bot-embed.js keysRoom), and only while the
    // controls are on the video. What it said is kept per robot, so the next visit holds the strip before the frame
    // loads; a kept strip a new frame does not confirm within 15 s goes (keysFresh). A robot without such a game changes nothing.
    function keysPlace() {
        if (!pageEl || !pageEl.classList) return;
        const room = robotId && _applyBotEmbed.keysFor === robotId ? _applyBotEmbed.keys : 0;
        const on = room > 0 && pageEl.classList.contains('ch-bot-overlay');
        pageEl.classList.toggle('ch-bot-keys', on);
        if (!pageEl.style || typeof pageEl.style.setProperty !== 'function') return;
        if (on) pageEl.style.setProperty('--ch-bot-keys-h', `${room}px`); else pageEl.style.removeProperty('--ch-bot-keys-h');
    }
    // A new frame (a robot's first, or the same robot's again after Hidden, a move to the panel or a new stage) says
    // its keys anew: until it does, the strip held is only kept, and goes if that frame does not confirm it within 15 s.
    // The same frame kept by a redraw (BotEmbed.mount keeps one with the same address) has said it already.
    function keysFresh() {
        if (!robotId || _applyBotEmbed.keysFor !== robotId) return;
        _applyBotEmbed.keysSaid = false;
        clearTimeout(_applyBotEmbed.keysWait);
        _applyBotEmbed.keysWait = _applyBotEmbed.keys ? setTimeout(() => setKeys(0), 15000) : null;
    }
    function setKeys(room) {
        if (!robotId || _applyBotEmbed.keysFor !== robotId) return;
        clearTimeout(_applyBotEmbed.keysWait);
        // The frame says it again on every load of its stage: the same answer, once this visit has kept it, writes
        // nothing (localStorage is synchronous). The first answer of each new frame is written even when it is the kept
        // one, so a game that still takes keys is not forgotten after two weeks.
        if (room === _applyBotEmbed.keys && _applyBotEmbed.keysSaid) return;
        _applyBotEmbed.keysSaid = true;
        if (BotEmbed.writeKeys) BotEmbed.writeKeys(window, robotId, room);
        if (room === _applyBotEmbed.keys) return;
        _applyBotEmbed.keys = room;
        keysPlace();
    }
    // The keys give way to the keyboard: while chat's box (or any field) has the focus, the strip folds (channel.css).
    if (pageEl && typeof pageEl.addEventListener === 'function' && pageEl.dataset && pageEl.dataset.botTyping !== '1') {
        pageEl.dataset.botTyping = '1';
        const FIELD = 'textarea, [contenteditable="true"], [contenteditable=""], input:not([type="range"], [type="checkbox"], [type="radio"], [type="button"], [type="submit"])';
        pageEl.addEventListener('focusin', (e) => pageEl.classList.toggle('ch-bot-typing', !!(e.target && e.target.matches && e.target.matches(FIELD))));
        pageEl.addEventListener('focusout', () => pageEl.classList.remove('ch-bot-typing'));
    }
    // The open tab's pill slides to it (12-05). One implementation on every site (plan 5.2): Shared's OVTabs.ink
    // (ov-tabs.js) draws and moves it, watching aria-selected and the bar's size itself; this attaches it once. Without
    // ov-tabs.js (an older Shared) the page's own pill below still slides.
    function moveInk() {
        if (!tabs || !tabs.querySelector) return;
        if (window.OVTabs && typeof window.OVTabs.ink === 'function') {
            if (!tabs._ovtb) tabs._ovtb = window.OVTabs.ink(tabs, { selector: '[data-bot-tab]', kind: 'pill', key: 'live-channel-tabs' });
            else if (typeof tabs._ovtb.update === 'function') tabs._ovtb.update();
            return;
        }
        let ink = tabs.querySelector('.ch-bot-tabs-ink');
        if (!ink) { ink = document.createElement('span'); ink.className = 'ch-bot-tabs-ink'; ink.setAttribute('aria-hidden', 'true'); tabs.prepend(ink); }
        const place = () => {
            const on = tabs.querySelector('[data-bot-tab][aria-selected="true"]');
            if (!on || !on.offsetWidth) { ink.style.width = '0px'; return; }
            ink.style.width = `${on.offsetWidth}px`;
            ink.style.height = `${on.offsetHeight}px`;
            ink.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
        };
        place();
        setTimeout(place, 300);   // the labels' width change finishes at about 280 ms
        if (!tabs._inkRo && typeof ResizeObserver === 'function') { tabs._inkRo = new ResizeObserver(place); tabs._inkRo.observe(tabs); }
    }
    // The robot's live activity as its own tab (12-05, the owner: "move" the Live activity out of the Robot panel): a
    // small frame of Bot's ?mode=activity in the sheet, under its tabs, mounted the first time the tab opens.
    function mountActivity() {
        const sheet = tabs && tabs.closest ? tabs.closest('.chat-sidebar') : null;
        if (!sheet || !botEmbed) return;
        let box = sheet.querySelector(':scope > .ch-bot-activity');
        if (!box) {
            box = document.createElement('div');
            box.className = 'ch-bot-activity';
            const head = sheet.querySelector(':scope > .chat-header');
            if (head && head.after) head.after(box); else sheet.append(box);
        }
        if (!box.firstChild) BotEmbed.mount(box, botEmbed, { mode: 'activity', toggleSection: false });
    }
    function setTab(tab) {
        _applyBotEmbed.tab = tab === 'chat' ? 'chat' : tab === 'activity' ? 'activity' : 'robot';
        pageClasses(_applyBotEmbed.mode);
        // A folded chat comes back with its tab.
        if (pageEl && pageEl.classList && pageEl.classList.contains('chat-collapsed') && typeof toggleChannelChat === 'function') toggleChannelChat(false);
    }
    _applyBotEmbed.setTab = setTab;
    function closeMenu() {
        if (!menu) return;
        menu.hidden = true;
        if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
    }
    function sync(mode) {
        if (menuBtn) {
            const label = `Robot controls: ${MODE_NAME[mode] || mode}`;
            menuBtn.dataset.mode = mode;
            menuBtn.setAttribute('aria-label', label);
            menuBtn.title = label;
            menuBtn.setAttribute('aria-expanded', menu && !menu.hidden ? 'true' : 'false');
        }
        const mark = (root) => {
            if (!root || !root.querySelectorAll) return;
            for (const b of root.querySelectorAll('[data-bot-mode]')) {
                const on = b.dataset.botMode === mode;
                b.setAttribute(b.getAttribute('role') === 'menuitemradio' ? 'aria-checked' : 'aria-pressed', String(on));
            }
        };
        mark(menu); mark(cardBar || cardSwitch);
        if (mode === 'overlay' || mode === 'panel') _applyBotEmbed.lastShown = mode;
    }
    function render() {
        if (typeof BotEmbed === 'undefined') return;
        if (_applyBotEmbed.keysFor !== robotId) {
            _applyBotEmbed.keysFor = robotId;
            _applyBotEmbed.keysSaid = false;
            clearTimeout(_applyBotEmbed.keysWait);
            _applyBotEmbed.keysWait = null;
            _applyBotEmbed.keys = robotId && BotEmbed.readKeys ? BotEmbed.readKeys(window, robotId) : 0;
        }
        const stored = BotEmbed.readChoice(window, username, robotId);
        let mode = BotEmbed.effectiveMode(botEmbed, stored, { phone: !!(phoneMq && phoneMq.matches) });
        // A robot whose stage has a game (Shrimp Quest, 12-03) is played over the video: that is where it starts for a
        // viewer who has not chosen where the controls go. Their own choice still wins, and is never written for them.
        if (!stored && mode === 'panel' && _applyBotEmbed.stageGame === robotId) mode = 'overlay';
        const state = presenceState(), folded = !!(state && state.collapsed);
        if (state && state.forcePanel) mode = 'panel';
        if (folded) mode = 'hidden';
        _applyBotEmbed.mode = mode;
        _applyBotEmbed.frame = null;
        _applyBotEmbed.botEmbed = botEmbed;
        if (switchWrap) switchWrap.hidden = !robotId;
        if (cardBar) cardBar.hidden = !robotId || folded;
        if (openLink && botEmbed && typeof botEmbed.url === 'string') openLink.href = botEmbed.url.replace(/\/embed$/, '');
        if (mode !== 'window') closeWindow();
        if (mode === 'window') {
            stopFrame();
            if (slot) { clear(slot); slot.hidden = true; }
            clear(box); box.hidden = true;
            if (section) section.hidden = false;
            openWindow();
        } else if (mode === 'overlay') {
            if (slot) {
                slot.hidden = false;
                _applyBotEmbed.frame = mountIn(slot, 'overlay', false);
            }
            clear(box);
            box.hidden = true;
            if (section) section.hidden = false;
        } else if (mode === 'controllers' && slot) {
            // The controls stay on the video (the game, the driving); the setup goes under it.
            slot.hidden = false;
            _applyBotEmbed.frame = mountIn(slot, 'overlay', false);
            box.hidden = false;
            if (section) section.hidden = false;
            mountSetup(box);
        } else if (mode === 'panel' || mode === 'compact' || mode === 'controllers') {
            if (slot) { clear(slot); slot.hidden = true; }
            box.hidden = false;
            if (section) section.hidden = false;
            _applyBotEmbed.frame = mountIn(box, mode, true);
        } else {
            // Hidden: no frame, and the head row stays so the controls can come back from where they went.
            stopFrame();
            clear(box); clear(slot);
            box.hidden = true;
            if (slot) slot.hidden = true;
            if (section) section.hidden = !robotId;
        }
        pageClasses(folded ? null : mode);
        sync(mode);
        presenceUI();
    }
    function choose(mode, persist = true) {
        if (typeof BotEmbed === 'undefined' || !BotEmbed.validView(mode)) return;
        const visit = visitOf(); if (persist && visit) visit.availability.select(mode);
        if (persist && robotId && BotEmbed.writeChoice) BotEmbed.writeChoice(window, username, robotId, mode);
        if (mode === 'panel') setTab('robot');   // asked for the panel: show it, on a phone too
        closeMenu();
        render();
    }
    _applyBotEmbed.render = render;
    _applyBotEmbed.choose = choose;

    // The two switches (the player's small one and the card's) and the overlay's way back to the full panel. One
    // listener each for the page, whichever robot was bound last is the one they drive.
    if (menu && menuBtn && menuBtn.dataset.botBound !== '1') {
        menuBtn.dataset.botBound = '1';
        menuBtn.addEventListener('click', () => {
            const open = menu.hidden;
            menu.hidden = !open;
            menuBtn.setAttribute('aria-expanded', String(open));
        });
        menu.addEventListener('click', (e) => {
            const b = e.target && e.target.closest ? e.target.closest('[data-bot-mode]') : null;
            if (b) _applyBotEmbed.choose(b.dataset.botMode);
        });
        if (document.addEventListener) {
            document.addEventListener('click', (e) => {
                if (menu.hidden) return;
                if (menu.contains && menu.contains(e.target)) return;
                if (menuBtn.contains && menuBtn.contains(e.target)) return;
                closeMenu();
            });
        }
    }
    // The head row: the two places (On video, Panel) and the icons (pop out, hide). An icon pressed again puts the
    // controls back where they were (12-01: "the hide should be an icon that lets you hide the area").
    const headRow = cardBar || cardSwitch;
    if (headRow && headRow.dataset.botBound !== '1') {
        headRow.dataset.botBound = '1';
        headRow.addEventListener('click', (e) => {
            const b = e.target && e.target.closest ? e.target.closest('[data-bot-mode]') : null;
            if (!b) return;
            const want = b.dataset.botMode;
            if ((want === 'hidden' || want === 'window') && _applyBotEmbed.mode === want) _applyBotEmbed.choose(_applyBotEmbed.lastShown || 'panel');
            else _applyBotEmbed.choose(want);
        });
    }
    if (tabs && tabs.dataset && tabs.dataset.botBound !== '1') {
        tabs.dataset.botBound = '1';
        tabs.addEventListener('click', (e) => {
            const b = e.target && e.target.closest ? e.target.closest('[data-bot-tab]') : null;
            if (!b) return;
            // Robot asks for the full panel when the controls are somewhere else (on the video, a row, hidden).
            if (b.dataset.botTab === 'robot' && _applyBotEmbed.mode !== 'panel') _applyBotEmbed.choose('panel');
            else _applyBotEmbed.setTab(b.dataset.botTab);
        });
    }
    // Turning the phone (or a window crossing the phone width) changes the default; a viewer's own choice stays.
    if (phoneMq && typeof phoneMq.addEventListener === 'function' && !_applyBotEmbed.mqBound) {
        _applyBotEmbed.mqBound = true;
        phoneMq.addEventListener('change', () => {
            const be = _applyBotEmbed.botEmbed;
            if (!be || typeof BotEmbed === 'undefined' || !_applyBotEmbed.render) return;
            if (BotEmbed.readChoice(window, _applyBotEmbed.username, be.robot_id)) return;
            _applyBotEmbed.render();
        });
    }
    _applyBotEmbed.username = username;
    // The pointer on the page (outside the clipped controls) wakes the overlay's idle fade.
    if (player && player.dataset.botActivity !== '1') {
        player.dataset.botActivity = '1';
        player.addEventListener('pointermove', () => {
            if (_applyBotEmbed.mode !== 'overlay' || !_applyBotEmbed.frame || typeof BotEmbed === 'undefined') return;
            const now = Date.now();
            if (now - (_applyBotEmbed.activityAt || 0) < 250) return;
            _applyBotEmbed.activityAt = now;
            BotEmbed.notifyActivity(_applyBotEmbed.frame, _applyBotEmbed.botEmbed);
        }, { passive: true });
    }
    setBar();
    if (player && typeof ResizeObserver === 'function' && !_applyBotEmbed.barObserver) {
        const bar = player.querySelector && player.querySelector('.video-overlay');
        if (bar) {
            _applyBotEmbed.barObserver = new ResizeObserver(() => _applyBotEmbed.setBar());
            _applyBotEmbed.barObserver.observe(bar);
        }
    }

    const show = () => {
        if (typeof BotEmbed === 'undefined') return;
        ensurePresence();
        render();
        if (window.ov) ov.scope().onDispose(() => {
            const visit = visitOf(); if (visit) { visit.stop(); _applyBotEmbed.presenceVisit = null; }
            if (presenceRow) presenceRow.hidden = true;
            if (pageEl && pageEl.classList) pageEl.classList.remove('ch-bot-presence-row');
            if (section && section._botOpening) { section._botOpening.cancel(); section._botOpening = null; }
            stopFrame();
            closeWindow();
            clear(slot);
            pageClasses(null);
            if (typeof BotEmbed !== 'undefined') BotEmbed.mount(box, null);
            else clear(box);
            if (_applyBotEmbed.barObserver) { _applyBotEmbed.barObserver.disconnect(); _applyBotEmbed.barObserver = null; }
        });
    };
    if (typeof BotEmbed !== 'undefined') return show();
    if (!(botEmbed && botEmbed.url) || !window.ov) return;
    const gen = ov.gen();
    ov.load('botEmbed').then(() => { if (ov.isCurrent(gen)) show(); }, (e) => console.warn('[BotEmbed] load failed', e));
}

// A robot approved on openvibe.bot/link sends its owner here with ?bind_robot=rob_… ("Use it in my OpenVibe.Live chat",
// OpenVibe.Bot server/claims.js). On their own channel they confirm, and its chat commands drive that robot
// (public/js/bot-bind.js, feature "botBind", loaded only then).
function _offerBotBind(username) {
    if (!/[?&]bind_robot=/.test(location.search) || !window.ov) return;
    if (!(currentUser && username && currentUser.username === username)) return;
    const gen = ov.gen();
    ov.load('botBind').then(() => {
        if (!ov.isCurrent(gen) || typeof BotBind === 'undefined') return;
        const robotId = BotBind.robotFrom(location.search);
        if (robotId) BotBind.offer({ username, robotId, api, toast, onBound: (be) => _applyBotEmbed(be, username) });
    }, (e) => console.warn('[BotBind] load failed', e));
}

// Apply per-channel tab metadata from the channel response: count badges on the
// Videos/Clips/Clips-Taken/Pastes tabs, and hide the Videos/Clips tabs entirely when the
// streamer keeps them private across all slots with nothing public to show.
function _applyChannelTabMeta(data) {
    if (!data) return;
    const setBadge = (id, n) => {
        const el = document.getElementById(id);
        if (!el) return;
        const num = Number(n) || 0;
        if (num > 0) {
            el.textContent = num >= 1000 ? (num / 1000).toFixed(num >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k' : String(num);
            el.hidden = false;
        } else {
            el.textContent = '';
            el.hidden = true;
        }
    };
    setBadge('ch-tab-badge-videos', data.vodTotal);
    setBadge('ch-tab-badge-clips', (Number(data.clipsOfTotal) || 0) + (Number(data.aiClipsTotal) || 0) + (Number(data.clipsTakenTotal) || 0));
    setBadge('ch-tab-badge-clips-taken', data.clipsTakenTotal);
    _secCount('ch-clips-of-n', (Number(data.clipsOfTotal) || 0) + (Number(data.aiClipsTotal) || 0) + (Number(data.clipsTakenTotal) || 0));
    setBadge('ch-tab-badge-pastes', data.pasteTotal);
    setBadge('ch-tab-badge-ai-timeline', data.aiEventTotal);
    { const n = document.getElementById('ch-fold-n-ai-timeline'), b = document.getElementById('ch-tab-badge-ai-timeline'); if (n && b) n.textContent = b.hidden ? '' : `${b.textContent} moments`; }

    // Never hide tabs for the channel owner — they manage their own content.
    const isOwner = !!(currentUser && currentChannelUsername && currentUser.username === currentChannelUsername);
    const hideTab = (tab, hidden) => {
        const doHide = !!hidden && !isOwner;
        const btn = document.querySelector(`#ch-tabs .ch-tab[data-tab="${tab}"]`);
        const panel = document.getElementById('ch-panel-' + tab);
        if (btn) btn.style.display = doHide ? 'none' : '';
        if (panel && doHide) panel.classList.remove('active');
    };
    const zero = n => n != null && Number(n) === 0;
    hideTab('videos', data.videos_tab_hidden || (zero(data.vodTotal) && !(data.streams || []).length));
    const hasTaken = Number(data.clipsTakenTotal) > 0;
    hideTab('clips', !hasTaken && (data.clips_tab_hidden || (zero(data.clipsOfTotal) && zero(data.aiClipsTotal) && zero(data.clipsTakenTotal))));
    hideTab('pastes', zero(data.pasteTotal));
    hideTab('ai-timeline', zero(data.aiEventTotal));
    const taken = document.getElementById('ch-clip-taken-option');
    if (taken) { taken.hidden = !isOwner && zero(data.clipsTakenTotal); taken.textContent = hasTaken ? `Clips taken (${Number(data.clipsTakenTotal).toLocaleString()})` : 'Clips taken'; }
    if (!isOwner && hasTaken && zero(data.clipsOfTotal) && zero(data.aiClipsTotal)) setChannelClipMode('taken');
    _syncChannelSections();

    // If the tab that _resetChannelTabs made active just got hidden, fall back to the first
    // still-visible tab so the panel area isn't left blank.
    const activeBtn = document.querySelector('#ch-tabs .ch-tab.active');
    if (!activeBtn || activeBtn.style.display === 'none') {
        const firstVisible = Array.from(document.querySelectorAll('#ch-tabs .ch-tab'))
            .find(b => b.style.display !== 'none');
        if (firstVisible) switchChannelTab(firstVisible.dataset.tab, firstVisible);
    }
}

// Render the About tab: bio + streamer-defined info panels. (Weather is injected
// separately at the top of the panel by loadChannelWeather.)
/* ── About tab: inline live panel editor (Twitch/Kick-style under-stream area) ── */
let _aboutPanels = [];        // working array of panels
let _aboutBio = '';
let _aboutSocials = [];      // the channel's social links as viewers see them (server/social/links.js)
let _aboutCh = null;
let _aboutData = null;
let _aboutIsOwner = false;    // is the viewer the streamer?
let _aboutCanEdit = false;    // can the viewer edit (streamer, or an allowed mod)?
let _aboutEditMode = false;
let _aboutDirty = false;      // has anything changed since entering edit mode?
let _aboutSaved = null;       // bio, panels and AI overview choice as visitors see them, kept while the editor is open
let _aboutSession = 0;        // bumps whenever the editor opens or closes: late answers from an older session change nothing
let _aboutRevision = 0;       // bumps on every change: a save's answer only closes the editor for the revision it sent
const _aboutPanelUploads = new WeakMap(); // panel → its latest picture request; an older one that lands later is dropped
let _aboutModsCanEdit = false;// owner setting: may channel mods edit About?
let _aboutChannelId = null;   // owner's channel id (for saving the mods setting)
const ABOUT_WIDTHS = ['sm', 'md', 'lg', 'full'];

function _normalizeAboutPanel(p) {
    p = p || {};
    return {
        type: p.type === 'weather' ? 'weather' : 'info',
        title: p.title || '',
        body: p.body || p.text || p.description || '',
        image: p.image || p.image_url || '',
        link: p.link || p.url || '',
        width: ABOUT_WIDTHS.includes(p.width) ? p.width : 'md',
    };
}

function _renderChannelAbout(ch, data = null) {
    const host = document.getElementById('ch-about-content');
    if (!host || !ch) return;
    _aboutIsOwner = !!(currentUser && ch.username && currentUser.username &&
        currentUser.username.toLowerCase() === String(ch.username).toLowerCase());
    // The server decides who can edit (owner always; mods only when the streamer opted in).
    _aboutCanEdit = !!ch.viewer_can_edit_about || _aboutIsOwner;
    _aboutBio = (ch.bio || ch.description || '').trim();
    let panels = [];
    try { panels = typeof ch.panels === 'string' ? JSON.parse(ch.panels || '[]') : (ch.panels || []); } catch { panels = []; }
    _aboutPanels = (Array.isArray(panels) ? panels : []).map(_normalizeAboutPanel);
    _aboutAiOverview = ch.ai_overview || '';
    _aboutAiPref = ch.ai_overview_pref || (ch.hide_ai_overview ? 'hide' : 'auto');
    _aboutSocials = Array.isArray(ch.social_links) ? ch.social_links : [];
    _aboutCh = ch;
    _aboutData = data;
    if (window.ChannelSocials) ChannelSocials.reset();
    _aboutEditMode = false;
    _aboutDirty = false;
    _aboutSaved = null;
    _aboutSession++;
    _renderAboutView();
}
let _aboutAiOverview = '';
let _aboutAiPref = 'auto';
// Effective show for the About view, given the current pref + whether a bio/panels exist.
function _aboutAiEffectiveShow() {
    if (!_aboutAiOverview) return false;
    if (_aboutAiPref === 'show') return true;
    if (_aboutAiPref === 'hide') return false;
    return !(_aboutBio || (_aboutPanels && _aboutPanels.length)); // auto → only when no bio/panels
}
// The AI overview in the About tab (view mode): a quiet note under the streamer's own words, not a card.
function _aboutAiOverviewHTML() {
    if (!_aboutAiEffectiveShow()) return '';
    return `<section class="ch-about-sec about-ai-overview" aria-label="AI summary">
        <h3 class="ch-about-h ch-sub-h"><i class="fa-solid fa-sparkles ch-sec-ic" aria-hidden="true"></i>AI summary <span class="ch-about-h-note">from past streams</span></h3>
        ${_collapsibleOverview(_aboutAiOverview)}
    </section>`;
}

// "Latest videos" and "Popular clips" rows at the end of About: something to watch on every channel, and no screen of
// empty space under a one-line bio. Filled from the channel load (_aboutRecent), re-rendered with About.
let _aboutRecent = { username: null, vods: [], clips: [] };
// One stream recorded as several parts ("Not Supreme (Part 5)") is one item here, its parts inside it
// (12-20, the owner: "don't separate VODs visually"): parts share the stream id (the recorder rolls by
// stream, server/streaming/recorder.js); older rows without one group by their base title.
function _vodPartInfo(it) {
    const title = String(it && it.title || '');
    const m = /\s*\(Part (\d+)\)\s*$/i.exec(title);
    return { base: m ? title.slice(0, m.index).trim() : title, part: m ? Number(m[1]) : 1 };
}
function _groupAboutVods(vods) {
    // Verified identity only (review FIX Live#1625): a joined recording groups by its recording id
    // (server-attached recording_parts carry every part row), raw parts by the stream the recorder
    // rolled them under. A display title is never identity — unidentified rows stay separate
    // singles. Inside a group, chronology decides order and cover: restarted part numbering must
    // not resurrect an older part first or onto the cover.
    const groups = []; const byKey = new Map();
    const groupFor = (key) => {
        let g = byKey.get(key);
        if (!g) { g = { key, base: '', parts: [], partCount: 1, summaryDuration: null, firstVodId: null, partial: false }; byKey.set(key, g); groups.push(g); }
        return g;
    };
    const seqOf = (it) => (it.recording && it.recording.seq != null) ? Number(it.recording.seq) : _vodPartInfo(it).part;
    for (const it of vods || []) {
        if (!it) continue;
        const rec = it.recording || null;
        const rid = rec && rec.recording_id != null ? rec.recording_id : (rec && rec.id != null ? rec.id : null);
        const g = groupFor(rid != null ? `r:${rid}` : it.stream_id != null ? `s:${it.stream_id}` : `u:${it.id}`);
        if (rec && Number(rec.parts) > 1) {
            g.partCount = Number(rec.parts);
            if (Number(rec.duration_ms) > 0) g.summaryDuration = Math.round(Number(rec.duration_ms) / 1000);
        }
        if (rec && rec.first_vod_id != null && Number.isFinite(Number(rec.first_vod_id))) g.firstVodId = Number(rec.first_vod_id);
        if (it.recording_parts_partial || (rec && rec.partial)) g.partial = true;
        const rows = Array.isArray(it.recording_parts) && it.recording_parts.length ? it.recording_parts : [it];
        for (const row of rows) {
            if (row && !g.parts.some((pp) => String(pp.it.id) === String(row.id))) g.parts.push({ it: row, part: seqOf(row) });
        }
    }
    for (const g of groups) {
        g.parts.sort((a, b) => String(a.it.created_at || '').localeCompare(String(b.it.created_at || '')) || a.part - b.part || String(a.it.id).localeCompare(String(b.it.id)));
        g.latest = g.parts[g.parts.length - 1].it;
        g.first = (g.firstVodId != null ? g.parts.find((pp) => Number(pp.it.id) === g.firstVodId) : null)?.it || g.parts[0].it;
        if (g.partCount > g.parts.length) g.partial = true;
        g.base = _vodPartInfo(g.first).base;
        g.totalDuration = g.summaryDuration != null ? g.summaryDuration
            : g.parts.reduce((n, pp) => n + (Number(pp.it.part_duration_seconds != null ? pp.it.part_duration_seconds : pp.it.duration_seconds) || 0), 0);
        g.views = g.parts.reduce((n, pp) => n + (Number(cardViews(pp.it)) || 0), 0);
    }
    groups.sort((a, b) => String(b.latest.created_at || '').localeCompare(String(a.latest.created_at || '')));
    return groups;
}
function _aboutGroupCard(g) {
    const it = g.latest;
    const cover = g.first || g.latest;
    const href = videoHref('vod', cover.id);
    const gen = `/api/thumbnails/generate/vod/${cover.id}`;
    const parts = g.parts.map((p) => {
        const phref = videoHref('vod', p.it.id);
        const pd = p.it.part_duration_seconds != null ? p.it.part_duration_seconds : p.it.duration_seconds;
        return `<a class="ch-about-part" href="${phref}" onclick="return handleLinkClick(event, '${phref}')">
            <span class="ch-about-part-n">Part ${p.part}</span><span>${timeAgo(p.it.created_at)}</span>${pd ? `<span class="ch-about-part-d">${formatDuration(pd)}</span>` : ''}
        </a>`;
    }).join('');
    return `<div class="ch-about-card ch-about-group">
        <a class="ch-about-card-thumbwrap" href="${href}" onclick="return handleLinkClick(event, '${href}')"${ovViewAttr('vod', cover.id)}>
            <span class="ch-about-card-thumb">${thumbImg(cover.thumbnail_url, 'fa-video', cover.title, gen)}${g.totalDuration ? `<span class="ch-about-card-dur">${formatDuration(g.totalDuration)}</span>` : ''}</span>
        </a>
        <span class="ch-about-card-title">${esc(g.base || 'Stream')}</span>
        <span class="ch-about-card-meta">${g.partCount > g.parts.length ? g.partCount : g.parts.length} parts${g.partial && g.parts.length < g.partCount ? ` (${g.parts.length} of ${g.partCount} shown)` : ''} · ${ovNumber(g.views)} view${g.views === 1 ? '' : 's'}${typeof ownWatchedHTML === 'function' ? ownWatchedHTML('vod', it, { channelOwner: (typeof currentChannelUsername === 'string' ? currentChannelUsername : '') }) : ''} · ${timeAgo(it.created_at)}</span>
        <div class="ch-about-parts">${parts}</div>
    </div>`;
}
function _aboutRowCard(kind, it) {
    const isVod = kind === 'vod';
    const href = isVod ? `${videoHref('vod', it.id)}` : `${videoHref('clip', it.id)}`;
    const gen = isVod ? `/api/thumbnails/generate/vod/${it.id}` : `/api/thumbnails/generate/clip/${it.id}`;
    const views = Number(cardViews(it) || 0);
    return `<a class="ch-about-card"${ovViewAttr(kind, it.id)} href="${href}" onclick="return handleLinkClick(event, '${href}')">
        <span class="ch-about-card-thumb">${thumbImg(it.thumbnail_url, isVod ? 'fa-video' : 'fa-scissors', it.title, gen)}${it.duration_seconds ? `<span class="ch-about-card-dur">${formatDuration(it.duration_seconds)}</span>` : ''}</span>
        <span class="ch-about-card-title">${esc(it.title || (isVod ? 'Stream' : 'Clip'))}</span>
        <span class="ch-about-card-meta">${ovNumber(views)} view${views === 1 ? '' : 's'}${typeof ownWatchedHTML === 'function' ? ownWatchedHTML(kind, it, { channelOwner: (typeof currentChannelUsername === 'string' ? currentChannelUsername : '') }) : ''} · ${timeAgo(it.created_at)}</span>
    </a>`;
}
function _renderAboutRecent() {
    const host = document.getElementById('ch-about-recent');
    if (!host) return;
    // On a wide screen the Videos and Clips sections follow About on the page, so these preview rows would show the
    // same cards twice. In a phone's tabs About stands alone (ask 367), and the rows are back, so About is never a
    // one-line bio over empty space.
    if (document.getElementById('ch-panel-videos') && !_chIsTabbed()) { host.innerHTML = ''; return; }
    const r = _aboutRecent;
    if (!r || r.username !== currentChannelUsername) { host.innerHTML = ''; return; }
    const row = (title, icon, tab, kind, items) => items.length ? `<section class="ch-about-sec">
        <h3 class="ch-about-h ch-sub-h"><i class="fa-solid ${icon} ch-sec-ic" aria-hidden="true"></i>${title}<button type="button" class="ch-about-more" onclick="switchChannelTab('${tab}', document.querySelector('.ch-tab[data-tab=${tab}]'), true)">See all <i class="fa-solid fa-arrow-right"></i></button></h3>
        <div class="ch-about-row">${(kind === 'vod' ? items.map((g) => ((g.parts.length === 1 && !(g.partCount > 1)) ? _aboutRowCard('vod', g.parts[0].it) : _aboutGroupCard(g))) : items.map((it) => _aboutRowCard(kind, it))).join('')}</div>
    </section>` : '';
    host.innerHTML = row('Latest videos', 'fa-video', 'videos', 'vod', r.vods) + row('Popular clips', 'fa-scissors', 'clips', 'clip', r.clips);
    if (typeof hydrateOwnWatched === 'function') hydrateOwnWatched(host);
}

function _chNode(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = String(text);
    return el;
}
/** A .ch-ib button: its glyph, and the words the wide layout shows beside it (a square on a phone, the words its name). */
function _chIconButton(tag, icon, text) {
    const el = _chNode(tag, 'ch-ib');
    const glyph = _chNode('i', `fa-solid ${icon}`);
    glyph.setAttribute('aria-hidden', 'true');
    el.append(glyph, _chNode('span', 'ch-ib-t', text));
    el.title = text;
    return el;
}
function _chLinkText(el, text) {
    for (const part of String(text || '').split(/(https?:\/\/[^\s<]+)/g)) {
        if (/^https?:\/\//.test(part)) {
            // Strip sentence punctuation and unmatched closing delimiters, not URL content.
            let end = 0, parens = 0, brackets = 0;
            for (let i = 0; i < part.length; i++) {
                const ch = part[i];
                if (ch === '(') parens++;
                if (ch === '[') brackets++;
                if (ch === ')') { if (!parens) continue; parens--; }
                if (ch === ']') { if (!brackets) continue; brackets--; }
                if (!'.,;:!?'.includes(ch)) end = i + 1;
            }
            const href = part.slice(0, end);
            const a = _chNode('a', '', href); a.href = href; a.target = '_blank'; a.rel = 'noopener'; el.append(a);
            if (href.length < part.length) el.append(document.createTextNode(part.slice(href.length)));
        } else el.append(document.createTextNode(part));
    }
}
function _renderAboutView() {
    const host = document.getElementById('ch-about-content');
    if (!host || !_aboutCh) return;
    host.replaceChildren();
    const ch = _aboutCh, data = _aboutData || {};
    const layout = _chNode('div', 'ch-person-layout');
    const main = _chNode('div', 'ch-person-main');
    const profile = _chNode('aside', 'ch-person-card');
    profile.setAttribute('aria-label', 'About this person');
    const avatar = _chNode('div', 'ch-person-face');
    _fillChannelAvatar(avatar, ch);
    const name = _chNode('h3', 'ch-person-name', ch.display_name || ch.username);
    if (ch.subject_id) name.dataset.ovSubject = ch.subject_id; else if (ch.username) name.dataset.ovUser = ch.username;
    const identity = _chNode('div', 'ch-person-identity');
    identity.append(name, _chNode('span','ch-person-handle', '@' + ch.username));
    const badge = _staffBadge(ch.role, ch.is_owner);
    if (badge) { const mark = _chNode('span','ch-person-badge'); mark.innerHTML = badge; identity.append(mark); }
    const top = _chNode('div','ch-person-top'); top.append(avatar,identity); profile.append(top);
    const figures = _chNode('div','ch-person-figures');
    if (ch.follower_count != null) { const followers = _chNode('span','', `${ovNumber(ch.follower_count)} followers`); followers.id = 'ch-person-followers'; figures.append(followers); }
    const since = _chNode('span',''); since.id = 'ch-person-since';
    if (/^\d{4}/.test(String(ch.created_at || ''))) since.textContent = `Channel since ${String(ch.created_at).slice(0,4)}`;
    figures.append(since);
    const hours = _chNode('span',''); hours.id = 'ch-person-hours';
    if (Number.isFinite(Number(ch.total_duration_seconds)) && ch.total_duration_seconds != null) hours.textContent = `${ovNumber(Math.round(Number(ch.total_duration_seconds) / 3600))} hours streamed`;
    figures.append(hours); profile.append(figures);
    if (!_aboutIsOwner) {
        const follow = _chNode('button','ovk-btn ch-action ch-action--follow', ch.is_following ? 'Following' : 'Follow');
        follow.id = 'ch-btn-follow-about'; follow.type = 'button'; follow.classList.toggle('following', !!ch.is_following);
        follow.addEventListener('click', () => toggleChannelFollow(ch.username, ch.subject_id)); profile.append(follow);
    }
    if (_aboutCanEdit) {
        const edit = _chIconButton('button', 'fa-pen', 'Edit About'); edit.type='button'; edit.id = 'ch-tab-about-edit';
        edit.addEventListener('click', editAboutFromTab); profile.append(edit);
    }
    if (_aboutBio) {
        const bio = _chNode('div','ch-about-bio'); _chLinkText(bio, _aboutBio); main.append(bio);
        const translation = _chNode('div','ch-about-bio-en'); translation.id='ch-about-bio-en'; main.append(translation);
    } else {
        const lead = _chNode('p','ch-person-empty', _aboutCanEdit ? 'Tell visitors about yourself. Add a bio, links or panels.' : `Get to know ${ch.display_name || ch.username}.`);
        main.append(lead);
    }
    const facts = _chNode('div','ch-person-facts'); facts.id = 'ch-about-facts';
    const live = (data.streams || []).find(s => s && s.is_live);
    const last = data.last_session;
    if (live) facts.append(_chNode('div','ch-person-fact', `On air${live.started_at ? ' since ' + formatDateTime(live.started_at) : ''}${live.title ? ' · ' + live.title : ''}`));
    else if (last && last.ended_at) facts.append(_chNode('div','ch-person-fact', `Last live ${timeAgo(last.ended_at)}${last.duration_seconds ? ' · ' + formatDuration(last.duration_seconds) : ''}${last.title ? ' · ' + last.title : ''}`));
    const category = _channelCategory(ch).value;
    if (category) facts.append(_chNode('div','ch-person-fact', `Usually streams ${category}`));
    const next = _chNode('div','ch-person-next'); next.id='ch-about-next'; next.hidden=true;
    facts.append(next); main.append(facts);
    const aiHtml = _aboutAiOverviewHTML();
    if (aiHtml) { const ai = _chNode('div'); ai.innerHTML = aiHtml; main.append(...ai.children); }
    if (_aboutPanels.length) {
        const panels = _chNode('div','ch-about-panels');
        panels.innerHTML = _aboutPanels.map((p,i) => _aboutPanelViewHTML(p,i)).join(''); main.append(panels);
    }
    layout.append(main, profile);
    host.append(layout);
    const socials = _chNode('section','ch-socials ch-elsewhere'); socials.id = 'ch-about-socials'; socials.hidden = true;
    const collection = _chNode('section','ch-collection'); collection.id = 'ch-about-collection'; collection.hidden = true;
    host.append(socials, collection);
    const recent = _chNode('div'); recent.id='ch-about-recent'; host.append(recent);
    _renderAboutRecent();
    if (window.ChannelSocials) ChannelSocials.compact(socials, collection, _aboutSocials, currentChannelUsername, since);
    _fillWeatherPanels();
    void _fillBioTranslation();
}

// Non-English bio → an auto-translated English copy right under it (cached server-side).
const _NON_LATIN_RE = /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u0590-\u05ff\u0370-\u03ff\u0900-\u097f]/;
async function _fillBioTranslation() {
    const host = document.getElementById('ch-about-bio-en');
    if (!host || !_aboutBio || !_NON_LATIN_RE.test(_aboutBio)) return;
    const uname = currentChannelUsername;
    let d = null;
    try { d = await api(`/streams/channel/${encodeURIComponent(uname)}/bio-en`); } catch { d = null; }
    if (!d || !d.text || uname !== currentChannelUsername) return;
    const still = document.getElementById('ch-about-bio-en');
    if (!still) return;
    still.innerHTML = `<div class="ch-about-bio-translated"><div class="ch-about-bio-translated-label"><i class="fa-solid fa-language"></i> English · auto-translated from ${esc(d.from_name || d.from || '')}</div>${_linkify(esc(d.text))}</div>`;
}

/* ── Channel language: info-bar chip + live captions panel ───────────────────────────
   `language` comes from /api/streams/channel/:username ({ code, name, flag, translate }).
   Non-English channels get a chip ("🇯🇵 Japanese stream · chat auto-translated") and,
   while live, a captions panel under the player fed by /api/chat-ai/live-captions. */
// _captionsRun names the panel's current run: a reply that comes back after the viewer left for another channel (or
// the captions stopped, or the same channel started again) belongs to a run that is over and touches nothing.
let _chLang = null, _captionsTimer = null, _captionsAfter = 0, _captionsRun = 0;
function _applyChannelLanguage(language, ch, isLive) {
    _chLang = language || null;
    // One chip in the live info bar, one in the offline header — whichever is showing.
    const targets = [
        ['ch-lang-chip', document.querySelector('#ch-info-bar .ch-meta')],
        ['ch-lang-chip-offline', document.querySelector('#ch-offline-header .ch-meta')],
    ];
    const off = !_chLang || !_chLang.code || _chLang.code === 'en';
    for (const [id, host] of targets) {
        let chip = document.getElementById(id);
        if (off) { if (chip) chip.remove(); continue; }
        if (!chip && host) { chip = document.createElement('span'); chip.id = id; chip.className = 'ch-lang-chip'; host.appendChild(chip); }
        if (!chip) continue;
        chip.innerHTML = `${esc(_chLang.flag || '🌐')} ${esc(_chLang.name || _chLang.code)} stream${_chLang.translate ? ' · <i class="fa-solid fa-language"></i> chat auto-translated' : ''}`;
        chip.title = `${_chLang.name}-speaking streamer. Chat is translated both ways automatically — type in your own language.`;
    }
    if (off) { _stopCaptions(); const p = document.getElementById('ch-captions'); if (p) p.style.display = 'none'; return; }
    _startCaptions(ch.username, ch.display_name || ch.username, isLive);
}
function _startCaptions(username, displayName, isLive) {
    _stopCaptions();
    const panel = document.getElementById('ch-captions');
    if (!panel) return;
    if (!isLive) { panel.style.display = 'none'; return; }
    _captionsAfter = 0;
    panel.classList.remove('collapsed');
    panel.innerHTML = `<div class="ch-captions-head">
            <span class="ch-captions-title"><span class="ch-captions-dot"></span> <i class="fa-solid fa-closed-captioning"></i> Live translation</span>
            <span class="ch-captions-sub">${esc(_chLang.flag || '')} ${esc(_chLang.name || '')} to 🇺🇸 English · what ${esc(displayName)} is saying</span>
            <button class="ch-captions-toggle" type="button" onclick="toggleCaptionsPanel()" title="Collapse / expand"><i class="fa-solid fa-chevron-up"></i></button>
        </div>
        <div class="ch-captions-lines" id="ch-captions-lines"><div class="ch-captions-wait">Listening… lines land a few seconds behind live.</div></div>`;
    panel.style.display = 'none'; // revealed once the server says captions are available
    const run = _captionsRun;
    let asking = false;
    const tick = async () => {
        if (run !== _captionsRun) return;
        const onPage = document.getElementById('page-channel')?.classList.contains('active');
        if (!onPage || currentChannelUsername !== username) { _stopCaptions(); return; }
        if (asking) return;     // one question at a time: a slow reply and the next tick would both add its lines
        asking = true;
        let d = null;
        try { d = await api(`/chat-ai/live-captions/${encodeURIComponent(username)}?after=${_captionsAfter}`); } catch { d = undefined; } finally { asking = false; }
        // Checked again after the wait: the viewer may be on another channel by now, whose panel this is.
        if (run !== _captionsRun || currentChannelUsername !== username || !document.getElementById('page-channel')?.classList.contains('active')) return;
        if (d === undefined) return;
        if (!d || !d.available || !d.live) { panel.style.display = 'none'; return; }
        panel.style.display = '';
        const lines = d.lines || [];
        if (!lines.length) return;
        const box = document.getElementById('ch-captions-lines');
        if (!box) return;
        box.querySelector('.ch-captions-wait')?.remove();
        // Is the reader following the live edge right now? Decide before we touch the DOM.
        const wasPinned = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
        for (const l of lines) {
            _captionsAfter = Math.max(_captionsAfter, Number(l.id) || 0);
            const row = document.createElement('div');
            row.className = 'ch-caption';
            row.innerHTML = l.text_en
                ? `<div class="ch-caption-en">${esc(l.text_en)}</div><div class="ch-caption-src">${esc(l.text)}</div>`
                : `<div class="ch-caption-en">${esc(l.text)}</div>`;
            box.appendChild(row);
        }
        // Measure BEFORE trimming and before deciding to follow: scrollHeight already includes
        // whatever we just appended, and trimming from the top moves the content up under the
        // reader. Someone who scrolled back to re-read a caption should stay where they put
        // themselves instead of being yanked to the bottom every six seconds.
        const follow = wasPinned;
        while (box.children.length > 14) {
            const gone = box.firstChild.getBoundingClientRect().height;
            box.removeChild(box.firstChild);
            if (!follow) box.scrollTop = Math.max(0, box.scrollTop - gone);
        }
        if (follow) box.scrollTop = box.scrollHeight;
    };
    void tick();
    _captionsTimer = setInterval(tick, 6000);
}
function _stopCaptions() { _captionsRun++; if (_captionsTimer) { clearInterval(_captionsTimer); _captionsTimer = null; } }
function toggleCaptionsPanel() { document.getElementById('ch-captions')?.classList.toggle('collapsed'); }

// An image-only panel link needs a name for screen readers: the panel's title, else where it goes.
function _panelLinkName(p) {
    if (p.title) return p.title;
    try { return `Open ${new URL(p.link).hostname.replace(/^www\./i, '')}`; } catch { return 'Open link'; }
}

function _aboutPanelViewHTML(p, i) {
    const w = ABOUT_WIDTHS.includes(p.width) ? p.width : 'md';
    if (p.type === 'weather') {
        return `<div class="ch-about-panel ch-panel-w-${w} ch-panel-weather" data-weather-panel="${i}">
            ${p.title ? `<div class="ch-about-panel-title">${esc(p.title)}</div>` : ''}
            <div class="ch-weather-panel-body"><div class="muted" style="padding:16px"><i class="fa-solid fa-cloud-sun fa-spin-pulse"></i> Loading weather…</div></div>
        </div>`;
    }
    const img = p.image
        ? (p.link ? `<a href="${esc(p.link)}" target="_blank" rel="noopener" aria-label="${esc(_panelLinkName(p))}"><img src="${esc(p.image)}" alt="" loading="lazy"></a>`
                  : `<img src="${esc(p.image)}" alt="" loading="lazy">`)
        : '';
    const title = p.title ? `<div class="ch-about-panel-title">${esc(p.title)}</div>` : '';
    const body = p.body ? `<div class="ch-about-panel-text">${_linkify(esc(p.body))}</div>` : '';
    const linkBtn = (p.link && !p.image) ? `<a class="ch-about-panel-link" href="${esc(p.link)}" target="_blank" rel="noopener"><i class="fa-solid fa-arrow-up-right-from-square"></i> Open</a>` : '';
    const content = p.title || p.body || p.link ? `<div class="ch-about-panel-content">${title}${body}${linkBtn}</div>` : '';
    return `<div class="ch-about-panel ch-panel-w-${w}">${img}${content}</div>`;
}

// Fetch weather for the CURRENTLY-WATCHED slot and fill any weather panels.
async function _fillWeatherPanels() {
    const nodes = document.querySelectorAll('#ch-about-content [data-weather-panel]');
    if (!nodes.length || !currentChannelUsername) return;
    try {
        const q = currentStreamId ? `?stream=${currentStreamId}` : '';
        const data = await api(`/streams/channel/${encodeURIComponent(currentChannelUsername)}/weather${q}`);
        const html = (data && data.enabled && data.current)
            ? renderWeatherWidget(data)
            : `<div class="muted" style="padding:16px"><i class="fa-solid fa-cloud-slash"></i> Weather isn't set for this stream.</div>`;
        nodes.forEach(n => { const b = n.querySelector('.ch-weather-panel-body'); if (b) b.innerHTML = html; });
    } catch {
        nodes.forEach(n => { const b = n.querySelector('.ch-weather-panel-body'); if (b) b.innerHTML = ''; });
    }
}
async function initGoalWidget(userId) {
    stopGoalWidget();
    if (!userId) return;
    _goalWidget.userId = userId;
    try { const data = await api(`/funds/goals/${userId}`); _goalWidget.goals = data.goals || []; }
    catch { _goalWidget.goals = []; }
    renderGoalWidget();
    // Refresh periodically so a reached goal's celebration auto-clears after the
    // server's 1-hour window. Only polls while the channel page is visible.
    _goalWidget.timer = setInterval(async () => {
        const page = document.getElementById('page-channel');
        if (!page || !page.classList.contains('active') || !_goalWidget.userId) return;
        try { const d = await api(`/funds/goals/${_goalWidget.userId}`); _goalWidget.goals = d.goals || []; renderGoalWidget(); } catch { /* */ }
    }, 120000);
}
function stopGoalWidget() {
    if (_goalWidget.timer) { clearInterval(_goalWidget.timer); _goalWidget.timer = null; }
    _goalWidget.goals = []; _goalWidget.userId = null;
    document.querySelectorAll('#ch-goal-widget, #ch-goal-widget-offline').forEach(el => { el.style.display = 'none'; el.innerHTML = ''; });
} // scroll time per goal during the once-per-30-min pass
let _goalCycleTimer = null;

// ── Media Request tab ────────────────────────────────────────
let _mediaState = null;
let _mediaCanManage = false;
let _mediaPricing = null;
let _mediaQuote = null;        // the price the viewer has been shown and not yet confirmed
// Reveal the Media Request tab if the streamer has it enabled.
async function _initMediaRequestTab(username) {
    const btn = document.getElementById('ch-tab-btn-media');
    try {
        const data = await api(`/media/channel/${encodeURIComponent(username)}`);
        _mediaState = data.state || null;
        const enabled = !!(_mediaState && _mediaState.settings && _mediaState.settings.enabled);
        if (btn) btn.style.display = enabled ? '' : 'none';
    } catch { if (btn) btn.style.display = 'none'; }
}
// How a price reads to a viewer, e.g. "5 Vibes/min" or "free".
function _mediaPriceLabel(p) {
    if (!p || p.currency === 'free') return 'Free requests.';
    if (p.cost_mode === 'per_minute') return `${p.cost_per_minute} ${p.currency_label} per minute of video.`;
    return `${p.request_cost} ${p.currency_label} per request.`;
}
function _mediaCurrencyIcon(currency) {
    if (currency === 'vibes') return 'fa-solid fa-bolt';
    if (currency === 'points') return 'fa-solid fa-star';
    if (currency === 'free') return 'fa-solid fa-gift';
    return 'fa-solid fa-coins';
}
async function loadChannelMedia(username = currentChannelUsername) {
    const host = document.getElementById('ch-media-content');
    if (!host || !username) return;
    try {
        const data = await api(`/media/channel/${encodeURIComponent(username)}`);
        _mediaState = data.state || {};
        _mediaCanManage = !!data.can_manage;
        _mediaPricing = data.pricing || null;
        const s = _mediaState.settings || {};
        if (!s.enabled) { host.innerHTML = '<div class="ch-about-empty">Media requests are off for this channel.</div>'; return; }
        const maxMin = Math.floor((Number(s.max_duration_seconds) || 0) / 60);
        const np = _mediaState.now_playing;
        const queue = _mediaState.queue || [];
        const loggedIn = !!currentUser;
        const sources = [s.allow_youtube && 'YouTube', s.allow_vimeo && 'Vimeo', s.allow_direct_media && 'direct media', s.allow_live && 'live'].filter(Boolean).join(', ');
        const p = _mediaPricing;
        host.innerHTML = `
          <div class="ch-media">
            <form class="ch-media-req" onsubmit="return submitMediaRequest(event)">
              <label class="ch-media-field"><i class="fa-solid fa-link" aria-hidden="true"></i><input id="ch-media-input" type="url" inputmode="url" autocomplete="off" aria-label="A link to request" placeholder="Paste a ${esc(sources || 'media')} link" ${loggedIn ? '' : 'disabled'} oninput="_clearMediaQuote()"></label>
              <button class="btn btn-primary ch-media-go" ${loggedIn ? '' : 'disabled'}><i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i><span>Check price</span></button>
            </form>
            <div class="ch-media-hint">${loggedIn ? '' : '<span class="ch-media-chip is-lock"><i class="fa-solid fa-lock" aria-hidden="true"></i> Sign in to request</span>'}<span class="ch-media-chip"><i class="${_mediaCurrencyIcon(p && p.currency)}" aria-hidden="true"></i> ${esc(_mediaPriceLabel(p).replace(/\.$/, ''))}</span>${maxMin ? `<span class="ch-media-chip"><i class="fa-solid fa-clock" aria-hidden="true"></i> Up to ${maxMin} min</span>` : ''}</div>
            <div id="ch-media-quote"></div>
            <div id="ch-media-status" class="ch-media-status"></div>
            ${_mediaCanManage ? `<div class="ch-media-mod-bar"><span class="ch-media-mod-say"><i class="fa-solid fa-shield-halved" aria-hidden="true"></i> You run this queue</span><span class="ch-media-mod-acts"><button class="ch-ib" type="button" title="Play the next request" aria-label="Play the next request" onclick="_mediaAdvance('played')"><i class="fa-solid fa-forward-step" aria-hidden="true"></i><span class="ch-ib-t">Next</span></button><button class="ch-ib" type="button" title="Skip this one and refund it" aria-label="Skip this one and refund it" onclick="_mediaAdvance('skipped')"><i class="fa-solid fa-ban" aria-hidden="true"></i><span class="ch-ib-t">Skip &amp; refund</span></button></span></div>` : ''}
            ${np ? `<div class="ch-media-now"><div class="ch-media-section-label"><i class="fa-solid fa-play"></i> Now Playing</div>${_mediaItemHTML(np)}</div>` : ''}
            <div class="ch-media-section-label"><i class="fa-solid fa-list-ol" aria-hidden="true"></i> Up next <span class="ch-sec-n">${queue.length}</span></div>
            <div class="ch-media-queue">${queue.length ? queue.map((q, i) => _mediaItemHTML(q, i + 1)).join('') : '<div class="ch-media-empty"><i class="fa-solid fa-music" aria-hidden="true"></i><span>Nothing queued yet. Paste a link above to be first.</span></div>'}</div>
          </div>`;
    } catch { host.innerHTML = '<div class="ch-about-empty">Failed to load the media queue.</div>'; }
}
// Thumbnails come from third-party CDNs and 404 often enough (maxresdefault does not
// exist for every video) that an unhandled failure leaves a broken-image glyph. The
// placeholder always sits underneath, and a failed image simply removes itself to reveal
// it — no HTML-in-an-attribute quoting to get wrong.
function _mediaThumbHTML(url) {
    const ph = '<div class="ch-media-thumb-ph"><i class="fa-solid fa-music"></i></div>';
    if (!url) return ph;
    return `${ph}<img src="${esc(url)}" alt="" loading="lazy" onerror="this.remove()">`;
}
function _mediaItemHTML(m, pos) {
    const dur = m.duration_seconds ? formatDuration(m.duration_seconds) : '';
    const thumb = _mediaThumbHTML(m.thumbnail_url);
    const cost = Number(m.cost || 0) > 0
        ? `<span class="ch-media-cost"><i class="${_mediaCurrencyIcon(m.currency)}"></i> ${m.cost}</span>` : '';
    // Mods get the same controls as the streamer; the server re-checks permission on each.
    const controls = _mediaCanManage && pos ? `
        <div class="ch-media-actions">
            <button class="btn btn-xs btn-outline" title="Play now" onclick="_mediaQueueAction(${m.id}, 'play')"><i class="fa-solid fa-play"></i></button>
            <button class="btn btn-xs btn-outline" title="Move up" onclick="_mediaQueueAction(${m.id}, 'up')"><i class="fa-solid fa-arrow-up"></i></button>
            <button class="btn btn-xs btn-outline" title="Move down" onclick="_mediaQueueAction(${m.id}, 'down')"><i class="fa-solid fa-arrow-down"></i></button>
            <button class="btn btn-xs btn-outline danger" title="Remove &amp; refund" onclick="_mediaQueueAction(${m.id}, 'remove')"><i class="fa-solid fa-trash"></i></button>
        </div>` : '';
    // A request that cannot play should say so where it sits, not look like a normal item.
    const problem = (m.download_status === 'failed' || m.status === 'failed')
        ? `<div class="ch-media-problem"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(_mediaShortError(m.last_error))}</div>` : '';
    return `<div class="ch-media-item">${pos ? `<span class="ch-media-pos">${pos}</span>` : ''}<div class="ch-media-thumb">${thumb}</div><div class="ch-media-meta"><div class="ch-media-title">${esc(m.title || m.input || 'Media')}</div><div class="ch-media-sub muted">${dur ? dur + ' · ' : ''}requested by ${esc(m.display_name || m.username || 'someone')} ${cost}</div>${problem}</div>${controls}</div>`;
}
// yt-dlp errors are paragraphs; the queue only has room for the part that matters.
function _mediaShortError(err) {
    const m = String(err || '').toLowerCase();
    if (m.includes('yt-dlp is not available')) return 'The server cannot play media right now.';
    if (m.includes('bot')) return 'YouTube blocked this on the server (sign-in check).';
    if (m.includes('private')) return 'This video is private.';
    if (m.includes('members-only')) return 'This video is members-only.';
    if (m.includes('age')) return 'This video is age-restricted.';
    if (m.includes('unavailable') || m.includes('not available')) return 'This video is unavailable.';
    return 'This media could not be prepared.';
}

// ── Queue management (streamer + channel mods) ───────────────
// "Remove & refund" and "Skip & refund" give the viewer back what they paid before the request
// leaves the queue (the server's plain remove and skip do not refund). A refund that did not
// happen (the wallet did not answer, money writes are frozen) stops there: the request stays put
// and the button can be pressed again, instead of the request going with nothing given back.
let _mediaBusy = false;   // one queue action at a time from this page
async function _mediaRefundFirst(id) {
    const r = await api(`/media/queue/${id}/refund`, { method: 'POST', body: { channelUsername: currentChannelUsername } });
    const req = (r && r.request) || {};
    const paid = Number(req.cost) > 0 && req.currency !== 'free';
    if (paid && !Number(req.refunded)) throw { message: 'The refund did not go through, so the request stays. Try again in a moment.' };
    return req;
}
async function _mediaQueueAction(id, action) {
    if (_mediaBusy) return;
    _mediaBusy = true;
    const body = { channelUsername: currentChannelUsername };
    const status = document.getElementById('ch-media-status');
    try {
        if (action === 'play')        await api(`/media/queue/${id}/play`, { method: 'POST', body });
        else if (action === 'remove') {
            const req = await _mediaRefundFirst(id);
            // Still in the queue (or started meanwhile): take it out. One that already ended keeps its status.
            if (req.status === 'pending' || req.status === 'playing') await api(`/media/queue/${id}`, { method: 'DELETE', body });
        }
        else                          await api(`/media/queue/${id}/move`, { method: 'POST', body: { ...body, direction: action } });
        loadChannelMedia(currentChannelUsername);
    } catch (err) { if (status) { status.className = 'ch-media-status err'; status.textContent = err.message || 'Action failed'; } }
    finally { _mediaBusy = false; }
}
async function _mediaAdvance(status_) {
    if (_mediaBusy) return;
    _mediaBusy = true;
    const body = { channelUsername: currentChannelUsername };
    const status = document.getElementById('ch-media-status');
    try {
        if (status_ === 'skipped') {
            const np = _mediaState && _mediaState.now_playing;
            if (np && np.id) {
                const req = await _mediaRefundFirst(np.id);
                // Skip the one that was refunded, by its id: if it ended meanwhile, whatever plays now is left alone.
                if (req.status === 'playing') {
                    await api(`/media/queue/${np.id}/skip`, { method: 'POST', body });
                    await api('/media/start', { method: 'POST', body });
                }
            }
        } else {
            await api('/media/advance', { method: 'POST', body: { ...body, status: status_ } });
        }
        loadChannelMedia(currentChannelUsername);
    } catch (err) { if (status) { status.className = 'ch-media-status err'; status.textContent = err.message || 'Failed to advance'; } }
    finally { _mediaBusy = false; }
}

// ── Quote → confirm → charge ─────────────────────────────────
// The viewer is shown the real title, real length and exact price for THIS link before
// anything is taken, then confirms. What they agreed to is what gets charged.
function _clearMediaQuote() {
    _mediaQuote = null;
    const q = document.getElementById('ch-media-quote');
    if (q) q.innerHTML = '';
}
async function submitMediaRequest(e) {
    if (e) e.preventDefault();
    const input = document.getElementById('ch-media-input');
    const status = document.getElementById('ch-media-status');
    const quoteEl = document.getElementById('ch-media-quote');
    const val = input && input.value.trim();
    if (!val) return false;
    if (status) { status.className = 'ch-media-status'; status.textContent = ''; }
    if (quoteEl) quoteEl.innerHTML = '<div class="ch-media-quote loading muted"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Checking that link…</div>';
    try {
        const q = await api('/media/quote', { method: 'POST', body: { username: currentChannelUsername, input: val } });
        _mediaQuote = { ...q, input: val };
        _renderMediaQuote(_mediaQuote);
    } catch (err) {
        _mediaQuote = null;
        if (quoteEl) quoteEl.innerHTML = '';
        if (status) { status.className = 'ch-media-status err'; status.textContent = err.message || 'Could not read that link'; }
    }
    return false;
}
function _renderMediaQuote(q) {
    const el = document.getElementById('ch-media-quote');
    if (!el) return;
    const dur = q.duration_seconds ? formatDuration(q.duration_seconds) : 'unknown length';
    const thumb = _mediaThumbHTML(q.thumbnail_url);

    let priceLine, action;
    if (!q.allowed) {
        priceLine = `<div class="ch-media-quote-price err">${esc(q.reason || 'This request is not allowed.')}</div>`;
        action = '';
    } else if (q.cost <= 0) {
        priceLine = '<div class="ch-media-quote-price ok"><i class="fa-solid fa-gift"></i> Free</div>';
        action = `<button class="btn btn-primary" onclick="confirmMediaRequest()"><i class="fa-solid fa-plus"></i> Add to queue</button>`;
    } else {
        const per = q.cost_mode === 'per_minute'
            ? ` <span class="muted">(${q.cost_per_minute}/min × ${Math.ceil((q.duration_seconds || 0) / 60)} min)</span>` : '';
        const bal = q.balance == null ? ''
            : ` <span class="muted">· you have ${q.balance}</span>`;
        priceLine = `<div class="ch-media-quote-price"><i class="${_mediaCurrencyIcon(q.currency)}"></i> ${q.cost} ${esc(q.currency_label)}${per}${bal}</div>`;
        action = q.affordable === false
            ? `<div class="ch-media-status err">Not enough ${esc(q.currency_label)}.</div>`
            : `<button class="btn btn-primary" onclick="confirmMediaRequest()"><i class="fa-solid fa-check"></i> Confirm &amp; pay ${q.cost}</button>`;
    }

    el.innerHTML = `
      <div class="ch-media-quote">
        <div class="ch-media-thumb">${thumb}</div>
        <div class="ch-media-quote-meta">
          <div class="ch-media-title">${esc(q.title || 'Media')}</div>
          <div class="ch-media-sub muted">${esc(dur)}${q.provider ? ' · ' + esc(q.provider) : ''}</div>
          ${priceLine}
        </div>
        <div class="ch-media-quote-actions">
          ${action}
          <button class="btn btn-sm btn-outline" onclick="_clearMediaQuote()">Cancel</button>
        </div>
      </div>`;
}
async function confirmMediaRequest() {
    const q = _mediaQuote;
    const status = document.getElementById('ch-media-status');
    if (!q) return;
    if (status) { status.className = 'ch-media-status'; status.textContent = 'Adding…'; }
    try {
        await api('/media/request', { method: 'POST', body: { username: currentChannelUsername, streamId: currentStreamId || undefined, input: q.input } });
        const input = document.getElementById('ch-media-input');
        if (input) input.value = '';
        _clearMediaQuote();
        if (status) { status.className = 'ch-media-status ok'; status.textContent = '✓ Added to the queue!'; setTimeout(() => { status.textContent = ''; }, 2500); }
        loadChannelMedia(currentChannelUsername);
    } catch (err) { if (status) { status.className = 'ch-media-status err'; status.textContent = err.message || 'Request failed'; } }
}

// ── Edit mode ────────────────────────────────────────────────
// Entered from the pencil button on the About tab: switch to About and open the editor.
function editAboutFromTab() {
    if (!_aboutCanEdit) return;
    const btn = document.getElementById('ch-tab-btn-about');
    switchChannelTab('about', btn, true);
    if (!_aboutEditMode) toggleAboutEdit();
}
function toggleAboutEdit() {
    if (!_aboutCanEdit) return;
    // Closing the editor with the pencil is Cancel: it puts back the About the editor opened with.
    if (_aboutEditMode) { cancelAboutEdit(); return; }
    // Each panel is copied: the inputs change panels in place.
    _aboutSaved = { bio: _aboutBio, panels: _aboutPanels.map(p => ({ ...p })), aiPref: _aboutAiPref };
    _aboutEditMode = true;
    // Changes count from the moment the editor opens; a redraw while editing keeps them (and the Save button).
    _aboutDirty = false;
    _aboutSession++;
    _renderAboutEdit();
}
function _renderAboutEdit() {
    const host = document.getElementById('ch-about-content');
    if (!host) return;
    const modsToggle = _aboutIsOwner ? `
            <label class="ch-about-mods-toggle" title="Let your channel moderators edit your About section & panels">
                <input type="checkbox" id="ch-about-mods-edit" ${_aboutModsCanEdit ? 'checked' : ''} onchange="_setAboutModsCanEdit(this.checked)">
                <span>Mods can edit</span>
            </label>` : '';
    host.innerHTML = `
        <div class="ch-about-toolbar">
            <div class="ch-about-toolbar-left">
                <button class="btn btn-sm btn-outline" onclick="addAboutPanel('info')"><i class="fa-solid fa-plus"></i> Add panel</button>
                <button class="btn btn-sm btn-outline" onclick="addAboutPanel('weather')"><i class="fa-solid fa-cloud-sun"></i> Add weather panel</button>
                <span class="muted ch-about-drag-hint"><i class="fa-solid fa-arrows-up-down-left-right"></i> Drag to reorder</span>
            </div>
            <div class="ch-about-toolbar-right">
                ${modsToggle}
                <button class="btn btn-sm btn-primary ch-about-save-btn" id="ch-about-save-btn" onclick="saveAboutInline()"><i class="fa-solid fa-floppy-disk"></i> Save</button>
                <button class="btn btn-sm btn-outline" onclick="cancelAboutEdit()"><i class="fa-solid fa-xmark"></i> Cancel</button>
            </div>
        </div>
        ${_aboutAiOverview ? `
        <div class="ch-about-ai-toggle">
            <label class="ch-about-mods-toggle" title="Show the AI-generated overview at the top of your About tab">
                <input type="checkbox" id="ch-about-ai-overview-toggle" ${_aboutAiEffectiveShow() ? 'checked' : ''} onchange="_aboutAiPref=this.checked?'show':'hide';_markAboutDirty()">
                <span><i class="fa-solid fa-sparkles"></i> Show AI overview</span>
            </label>
            <span class="muted ch-about-ai-hint">An AI-written summary of your streams. Shown automatically until you add a bio; turn it on here to keep showing it, or off to hide it.</span>
        </div>` : ''}
        <div class="ch-about-edit-bio">
            <label class="ch-edit-label">Bio</label>
            <textarea id="ch-about-bio-edit" rows="3" placeholder="Tell viewers about yourself…" oninput="_aboutBio=this.value;_markAboutDirty()">${esc(_aboutBio)}</textarea>
        </div>
        <div class="ch-about-edit-socials" id="ch-about-socials-edit"></div>
        <div class="ch-about-panels ch-about-panels-edit" id="ch-about-panels-edit">
            ${_aboutPanels.map((p, i) => _aboutPanelEditHTML(p, i)).join('')}
        </div>`;
    if (window.ChannelSocials && _aboutCh) ChannelSocials.editor(document.getElementById('ch-about-socials-edit'), _aboutCh, _markAboutDirty);
    _wireAboutDrag();
    _updateAboutSaveBtn();
    if (_aboutIsOwner && _aboutChannelId === null) _loadAboutModsSetting();
}
function _markAboutDirty() { _aboutDirty = true; _aboutRevision++; _updateAboutSaveBtn(); }
function _updateAboutSaveBtn() {
    const btn = document.getElementById('ch-about-save-btn');
    if (btn) btn.classList.toggle('is-visible', !!_aboutDirty);
}
// Apply a panel's width live (no full re-render, so inputs keep focus/value).
function _setAboutPanelWidth(i, w, sel) {
    _aboutPanels[i].width = w;
    const panel = sel && sel.closest ? sel.closest('.ch-about-panel') : null;
    if (panel) {
        panel.classList.remove('ch-panel-w-sm', 'ch-panel-w-md', 'ch-panel-w-lg', 'ch-panel-w-full');
        panel.classList.add('ch-panel-w-' + w);
    }
    _markAboutDirty();
}
async function _loadAboutModsSetting() {
    if (!currentUser) return;
    try {
        const data = await api('/chat/channels/moderation/mine');
        const mine = (data.channels || []).find(c => c.user_id === currentUser.id) || (data.channels || [])[0];
        if (mine) {
            _aboutChannelId = mine.id;
            _aboutModsCanEdit = !!(mine.moderation_settings && mine.moderation_settings.mods_can_edit_about);
            const cb = document.getElementById('ch-about-mods-edit');
            if (cb) cb.checked = _aboutModsCanEdit;
        }
    } catch { /* silent */ }
}
async function _setAboutModsCanEdit(v) {
    _aboutModsCanEdit = !!v;
    if (!_aboutChannelId) { await _loadAboutModsSetting(); }
    if (!_aboutChannelId) return;
    try {
        await api(`/chat/channels/${_aboutChannelId}/moderation`, { method: 'PUT', body: { mods_can_edit_about: v ? 1 : 0 } });
        toast(v ? 'Mods can now edit your About' : 'Mods can no longer edit your About', 'success');
    } catch (e) { toast(e.message || 'Save failed', 'error'); }
}
function _aboutPanelEditHTML(p, i) {
    const widthSel = ABOUT_WIDTHS.map(w => `<option value="${w}" ${p.width === w ? 'selected' : ''}>${{ sm: 'Small', md: 'Medium', lg: 'Large', full: 'Full' }[w]}</option>`).join('');
    const head = `<div class="ch-panel-edit-head">
            <span class="ch-panel-drag" title="Drag to reorder"><i class="fa-solid fa-grip-vertical"></i></span>
            <span class="ch-panel-type">${p.type === 'weather' ? '<i class="fa-solid fa-cloud-sun"></i> Weather' : '<i class="fa-solid fa-window-maximize"></i> Panel'}</span>
            <select onchange="_setAboutPanelWidth(${i}, this.value, this)" title="Width">${widthSel}</select>
            <button class="ch-panel-del" onclick="removeAboutPanel(${i})" title="Delete"><i class="fa-solid fa-trash"></i></button>
        </div>`;
    if (p.type === 'weather') {
        return `<div class="ch-about-panel ch-panel-w-${p.width} ch-panel-edit" draggable="true" data-idx="${i}">
            ${head}
            <input type="text" placeholder="Panel title (optional)" value="${esc(p.title)}" oninput="_aboutPanels[${i}].title=this.value;_markAboutDirty()">
            <p class="muted" style="font-size:0.8rem;margin:6px 0 0"><i class="fa-solid fa-location-dot"></i> Shows the weather for the slot the viewer is watching (set each slot's zip in the slot's broadcast settings).</p>
        </div>`;
    }
    return `<div class="ch-about-panel ch-panel-w-${p.width} ch-panel-edit" draggable="true" data-idx="${i}">
        ${head}
        <input type="text" placeholder="Title" value="${esc(p.title)}" oninput="_aboutPanels[${i}].title=this.value;_markAboutDirty()">
        <div class="ch-panel-img-row">
            <img class="ch-panel-img-preview" src="${p.image ? esc(p.image) : ''}" style="${p.image ? '' : 'display:none'}">
            <input type="file" accept="image/*" onchange="uploadAboutPanelImage(${i}, this)">
            ${p.image ? `<button class="btn btn-xs btn-outline" onclick="_removeAboutPanelImage(${i})">Remove image</button>` : ''}
        </div>
        <textarea rows="2" placeholder="Text (URLs become links)" oninput="_aboutPanels[${i}].body=this.value;_markAboutDirty()">${esc(p.body)}</textarea>
        <input type="text" placeholder="Link URL (optional)" value="${esc(p.link)}" oninput="_aboutPanels[${i}].link=this.value;_markAboutDirty()">
    </div>`;
}
function addAboutPanel(type) {
    _aboutPanels.push(_normalizeAboutPanel({ type, width: type === 'weather' ? 'md' : 'md' }));
    _renderAboutEdit();
    _markAboutDirty();
}
function removeAboutPanel(i) { _aboutPanels.splice(i, 1); _renderAboutEdit(); _markAboutDirty(); }
// Leaving the editor without saving puts back the About it opened with (or the one a save since stored): the page
// shows what visitors see, and opening the editor again starts from it. An editor holding just that About keeps its
// panels as they are (the same objects), so the session alone decides which late pictures are dropped.
function cancelAboutEdit() {
    const kept = _aboutSaved;
    if (kept && JSON.stringify([_aboutBio, _aboutPanels, _aboutAiPref]) !== JSON.stringify([kept.bio, kept.panels, kept.aiPref])) {
        _aboutBio = kept.bio;
        _aboutPanels = kept.panels.map(p => ({ ...p }));
        _aboutAiPref = kept.aiPref;
    }
    _aboutSaved = null;
    _aboutEditMode = false; _aboutDirty = false; _aboutSession++;
    if (window.ChannelSocials) ChannelSocials.reset();
    _renderAboutView();
}
// Remove image is the panel's newest picture choice: a picture still going up for it is dropped when it lands.
function _removeAboutPanelImage(i) {
    const panel = _aboutPanels[i];
    if (!panel) return;
    _aboutPanelUploads.set(panel, {});
    panel.image = '';
    _markAboutDirty();
    _renderAboutEdit();
}
async function uploadAboutPanelImage(i, input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const panel = _aboutPanels[i];
    const session = _aboutSession;
    const request = {};
    if (panel) _aboutPanelUploads.set(panel, request);
    // Only the open editor this picture was chosen in, for its panel's newest request, may take it:
    // Cancel/close (also when reopened with the same panels), a removed panel, or a later pick for the panel drop it.
    const current = () => _aboutEditMode && session === _aboutSession && !!panel && _aboutPanels.includes(panel) && _aboutPanelUploads.get(panel) === request;
    try {
        const fd = new FormData(); fd.append('file', file);
        const token = localStorage.getItem('token');
        const res = await fetch(`${API}/api/streams/panel-image`, { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Upload failed');
        if (!current()) return;
        panel.image = data.url;
        _markAboutDirty();
        _renderAboutEdit();
    } catch (e) { if (current()) toast(e.message || 'Image upload failed', 'error'); }
    input.value = '';
}
// Saves go one at a time, in the order Save was pressed: each waits for the one before it to be answered, so the
// server takes them in that order and their answers come back in that order too. An older answer can then never
// put an older bio or older social links over a newer one that was already acknowledged.
let _aboutSaveChain = Promise.resolve();
let _aboutSaveSeq = 0;        // bumps on every Save press; an answer whose save is not the newest leaves the editor to it
// The socials editor changes its link objects in place as the owner types: a save that waits its turn keeps a copy,
// so it sends the links as they were when its Save was pressed.
function _aboutSnapshot(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function saveAboutInline() {
    // The answer acknowledges what was sent, nothing newer: take what is sent now, when Save is pressed.
    const job = {
        seq: ++_aboutSaveSeq,
        session: _aboutSession,
        revision: _aboutRevision,
        ch: _aboutCh,
        me: currentUser,
        meId: currentUser ? currentUser.id : null,
        wasOwner: _aboutIsOwner,
        // Targets the channel by username, so an allowed mod writes to the STREAMER's
        // channel (not their own). Server enforces the edit permission.
        username: currentChannelUsername,
        bio: _aboutBio,
        panels: JSON.stringify(_aboutPanels),
        pref: _aboutAiPref,
        socials: window.ChannelSocials ? _aboutSnapshot(ChannelSocials.payload()) : undefined,
    };
    const run = _aboutSaveChain.then(() => _sendAboutSave(job));
    _aboutSaveChain = run.catch(() => {});
    return run;
}
async function _sendAboutSave(job) {
    const { session, revision, ch, me, wasOwner, bio, socials } = job;
    // A save that waited its turn goes only as the account that pressed it.
    if ((currentUser ? currentUser.id : null) !== job.meId) {
        toast('About not saved: you are signed in as someone else now', 'error');
        return;
    }
    try {
        const saved = await api(`/streams/channel/${encodeURIComponent(job.username)}/about`, {
            method: 'PUT', body: { bio, panels: job.panels, ai_overview_pref: job.pref, hide_ai_overview: job.pref === 'hide' ? 1 : 0, ...(socials ? { social_links: socials } : {}) },
        });
        if (wasOwner && me && currentUser === me) me.bio = bio;
        const sameEditor = _aboutEditMode && session === _aboutSession && _aboutCh === ch;
        // Changed after Save was pressed: those changes are not in this answer, so the editor stays open with Save.
        const newer = sameEditor && revision !== _aboutRevision;
        // This channel's About is now what was sent. An editor that is open keeps its own edits, and Cancel there puts
        // back the stored About. With no editor open (Cancel was pressed while the save was on its way) the view
        // shows it. Another channel's page, or a reloaded About, is left alone.
        if (_aboutCh === ch) {
            const stored = { bio, panels: JSON.parse(job.panels).map(_normalizeAboutPanel), aiPref: job.pref };
            if (_aboutEditMode) _aboutSaved = stored;
            else { _aboutBio = stored.bio; _aboutPanels = stored.panels; _aboutAiPref = stored.aiPref; _aboutSaved = null; _renderAboutView(); }
        }
        if (saved && Array.isArray(saved.social_links) && _aboutCh === ch) {
            _aboutSocials = saved.social_links;
            if (_aboutCh) { _aboutCh.social_links = saved.social_links; if (saved.social_links_editor) _aboutCh.social_links_editor = saved.social_links_editor; }
            if (window.ChannelSocials) {
                // Only an editor this answer closes (or none open) starts the socials over; open edits stay.
                if (!_aboutEditMode || (sameEditor && !newer)) ChannelSocials.reset();
                ChannelSocials.pills(document.getElementById('ch-socials-offline'), _aboutSocials);
            }
        }
        if (newer) {
            _updateAboutSaveBtn();
            // A later Save is already waiting its turn and carries those changes: it speaks for them.
            if (job.seq === _aboutSaveSeq) toast('About saved; your newer changes are not saved yet', 'info');
            return;
        }
        if (sameEditor) {
            _aboutEditMode = false;
            _aboutDirty = false;
            _aboutSaved = null;
            _aboutSession++;
            _renderAboutView();
        }
        toast('About saved', 'success');
    } catch (e) { toast(e.message || 'Save failed', 'error'); }
}
// Native drag-and-drop reordering of edit panels.
let _aboutDragIdx = null;
function _wireAboutDrag() {
    const wrap = document.getElementById('ch-about-panels-edit');
    if (!wrap) return;
    wrap.querySelectorAll('.ch-panel-edit').forEach(el => {
        el.addEventListener('dragstart', e => { _aboutDragIdx = parseInt(el.dataset.idx, 10); el.classList.add('dragging'); });
        el.addEventListener('dragend', () => el.classList.remove('dragging'));
        el.addEventListener('dragover', e => e.preventDefault());
        el.addEventListener('drop', e => {
            e.preventDefault();
            const to = parseInt(el.dataset.idx, 10);
            if (_aboutDragIdx == null || to === _aboutDragIdx) return;
            const [moved] = _aboutPanels.splice(_aboutDragIdx, 1);
            _aboutPanels.splice(to, 0, moved);
            _aboutDragIdx = null;
            _renderAboutEdit();
            _markAboutDirty();
        });
    });
}

/**
 * "Get an alert" in the channel's More menu: OpenVibe.Watch's form, filled in for this
 * channel going live (the live.stream.started event, nothing polled). It reaches people where Live's own follow cannot:
 * an email, a webhook, or one of their agents woken up. Not on one's own channel.
 */
function _setWatchAlert(a, username) {
    if (!a) return;
    const own = !!(typeof currentUser !== 'undefined' && currentUser && currentUser.username === username);
    if (own || !username) { a.hidden = true; return; }
    const name = channelDisplayNameFor(username) || username;
    const q = new URLSearchParams({ template: 'event', event: 'live.stream.started', event_filter: username, name: `@${name} goes live` });
    a.href = `https://openvibe.watch/watches/new?${q}`;
    a.title = `An alert when @${name} goes live: by email, a webhook or your agent (OpenVibe.Watch)`;
    a.setAttribute('aria-label', `Get an alert when @${name} goes live`);
    a.hidden = false;
}

// Render a streamer's customizable offline screen into #ch-offline-screen.
// image/video → served asset; html → sandboxed iframe (no same-origin, so the
// streamer's markup can't touch viewers' session). Falls back to a tasteful default.
// Resolves once the offline blocks that land above the tabs ("Most watched", the discover board) are in.
/** When the channel was last on air (ask 57): the newest end among its slots, or its newest recording; and that recording. */
function _lastLive(data) {
    const t = (x) => { if (!x) return 0; const s = String(x); const n = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z'); return Number.isFinite(n) ? n : 0; };
    const vod = data && Array.isArray(data.vods) && data.vods.length ? data.vods[0] : null;
    const cands = ((data && Array.isArray(data.managed_streams)) ? data.managed_streams : []).map((m) => m && m.last_live_at);
    if (vod) cands.push(vod.ended_at || vod.created_at || vod.started_at);
    const best = cands.filter(Boolean).map((x) => [x, t(x)]).filter((p) => p[1]).sort((a, b) => b[1] - a[1])[0];
    return { at: best ? best[0] : null, ms: best ? best[1] : 0, vod };
}


// Always on: what the offline screen was drawn from, so the status check can draw it again with or without the rerun.
let _offlineView = null;

/**
 * Always on: the offline page's status check (startOfflineStatusPoll) says whether a rerun plays now. One that began
 * after the page opened starts here, one that is over is dropped for the ordinary offline screen, and one that goes on
 * keeps the day of the recording that plays now. No reload, and a feed that failed a moment ago is not tried again yet.
 */
// One channel, whatever the spelling: the route keeps the address as typed (/@Rewinder), the channel answer says the
// name as it is (rewinder), and the server finds the channel by either (lower(username)).
const _sameChannelName = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();

function _followRerun(username, answer) {
    const view = _offlineView;
    if (!window.ChannelRerun || !view || !view.ch || !_sameChannelName(view.ch.username, username) || !_sameChannelName(currentChannelUsername, username)) return;
    if (typeof currentPage === 'string' && currentPage !== 'channel') return; // the channel page is not shown: no picture behind another
    // The player, its retry minute and its end are kept under the channel's own name (ChannelRerun.show takes ch.username).
    const name = view.ch.username;
    const rerun = answer && answer.rerun && answer.rerun.rerun === true ? answer.rerun : null;
    if (ChannelRerun.playing(name)) {
        // The same rerun goes on: its lines follow it in place. Another one (a newer session, or one on another slot) is
        // another feed: the picture starts again, so the lines always say what plays. None: the ordinary offline screen.
        if (rerun && ChannelRerun.update(name, rerun)) return;
        _renderOfflineScreen(view.ch, { ...view.data, rerun });
    } else if (rerun && ChannelRerun.mayPlay(name)) {
        _renderOfflineScreen(view.ch, { ...view.data, rerun });
    }
}

// The rerun's feed ended (it is over, or the streamer went live): the ordinary offline screen, and the status check
// asked again in a moment (it opens a live stream, or a rerun that still plays once its minute has passed).
function _rerunGone(ch, data) {
    if (!_sameChannelName(currentChannelUsername, ch && ch.username)) return;
    _renderOfflineScreen(ch, { ...data, rerun: null });
    if (typeof _accelerateStreamStatusPoll === 'function') _accelerateStreamStatusPoll();
}

function _renderOfflineScreen(ch, data) {
    const host = document.getElementById('ch-offline-screen');
    if (!host) return;
    _offlineView = { ch, data: data || {} };
    _stopOfflineCycler(); // clear any prior offline cycler before re-rendering
    // Always on: the channel plays its rerun here (channel-rerun.js) while the answer carries it.
    if (window.ChannelRerun && data && data.rerun && ChannelRerun.show(host, ch, data.rerun, () => _rerunGone(ch, data))) return;
    if (window.ChannelRerun) ChannelRerun.stop();
    const type = ch && ch.offline_screen_type;
    const url = ch && ch.offline_screen_url;
    if (type === 'image' && url) {
        // Show the streamer's offline image AND float the "most watched" cycler over it, with a
        // close button so a viewer can dismiss it and see just the background image. (HTML
        // offline screens are left untouched — they own their whole canvas.)
        // Its sized copies (server/web/offline-sizes.js: 480, 828 and 1280 px), as the page's preload offers them.
        const sized = /^\/data\/offline\/off-[A-Za-z0-9_-]{1,100}\.webp$/.test(url)
            ? ` srcset="${[480, 828, 1280].map((w) => `${esc(url.replace(/\.webp$/, `.w${w}.webp`))} ${w}w`).join(', ')}" sizes="(max-width: 900px) 100vw, calc(100vw - 360px)"` : '';
        // The picture the server drew with the page (seo/pages.js, .ch-offline-early) is kept, not drawn again: a new
        // <img> of the same address can blank for a frame while it decodes.
        const early = host.querySelector(':scope > img.ch-offline-early');
        const keep = early && early.getAttribute('src') === url ? early : null;
        host.innerHTML = `<img class="ch-offline-media" src="${esc(url)}"${sized} alt="Offline" fetchpriority="high">
            <div class="ch-offline-overlay" id="ch-offline-overlay">
                <button class="ch-offline-overlay-close" onclick="_dismissOfflineOverlay()" title="Hide — show just the background image"><i class="fa-solid fa-xmark"></i></button>
                <div class="ch-offline-explore ch-offline-explore--over" id="ch-offline-explore"></div>
            </div>
            <button class="ch-offline-reopen" id="ch-offline-reopen" onclick="_reopenOfflineOverlay()" title="Show most-watched content"><i class="fa-solid fa-fire"></i> Top content</button>`;
        if (keep) { keep.classList.remove('ch-offline-early'); host.firstElementChild.replaceWith(keep); }
        return _fillOfflineExplore(ch && ch.username);
    } else if (type === 'video' && url) {
        host.innerHTML = `<video class="ch-offline-media" src="${esc(url)}" autoplay muted loop playsinline></video>`;
    } else if (type === 'html' && (ch.offline_html || ch.offline_css)) {
        // The server sanitizes offline_html/offline_css to basic markup with no script, frames,
        // forms or event handlers (server/streaming/offline-html-sanitize.js), on both save and
        // every read — so this iframe needs no script/form/popup privileges at all. `allow-popups`
        // is the one grant kept, so a plain `<a target="_blank">` still opens; it carries no
        // sandbox-escape (no allow-popups-to-escape-sandbox), no allow-scripts, no allow-forms,
        // and (as before) no allow-same-origin.
        const doc = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;color:#eee;font-family:system-ui,sans-serif;overflow:auto}a{color:#e0a44a}${ch.offline_css || ''}</style></head><body>${ch.offline_html || ''}</body></html>`;
        const iframe = document.createElement('iframe');
        iframe.className = 'ch-offline-html';
        iframe.setAttribute('sandbox', 'allow-popups');
        iframe.setAttribute('referrerpolicy', 'no-referrer');
        iframe.srcdoc = doc;
        host.innerHTML = '';
        host.appendChild(iframe);
    } else {
        const av = _avatarInner(ch && ch.avatar_url, ch && (ch.display_name || ch.username));
        const name = esc((ch && (ch.display_name || ch.username)) || 'Streamer');
        // Offline, said with when (ask 57: "show when they were last live in a nice elegant way"), and the last stream
        // one tap away when there is a recording of it.
        const last = _lastLive(data);
        // Said once (plan §T.3, "Last live shown gracefully or not at all"): the header says when and how long whenever
        // the last session ended, so the card says it only when the header cannot.
        const session = data && data.last_session;
        const headerSaysIt = Boolean(session && session.ended_at);
        const when = last.at && !headerSaysIt ? ` · last live <time datetime="${esc(new Date(last.ms).toISOString())}" title="${esc(new Date(last.ms).toLocaleString())}">${esc(timeAgo(last.at))}</time>` : '';
        const v = last.vod;
        const secs = v && Number(v.duration_seconds || v.duration || 0);
        // "The last stream" only when this recording is that session's; otherwise it is the latest recording (11-29: the
        // card called an October recording "the last stream" while the last stream, unrecorded, was four days ago).
        const isLast = Boolean(v && v.id && (!session || String(session.vod_id || '') === String(v.id)));
        const label = isLast ? 'the last stream' : 'latest recording';
        const lastStream = v && v.id ? `<a class="ch-last-stream" href="${videoHref('vod', v.id)}"><span class="ch-last-play" aria-hidden="true"><i class="fa-solid fa-play"></i></span><span class="ch-last-text"><b>${esc(v.title || (isLast ? 'The last stream' : 'A recording'))}</b><small>${secs ? `${esc(formatDuration(secs))} · ` : ''}${label}</small></span></a>` : '';
        // With a recording to watch, the card leads with it: a big picture of the last stream, not the avatar and name the
        // header right above already shows (2026-12-06, the owner: the offline page "needs a bit of a redesign and
        // layout/organization overhaul"; on a phone the avatar, name and "Offline" pill took 230 px saying it twice).
        if (v && v.id) {
            const href = videoHref('vod', v.id);
            const views = Number((typeof cardViews === 'function' ? cardViews(v) : (v && v.counts && v.counts.views != null ? v.counts.views : v && v.view_count)) || 0);
            const meta = [secs ? formatDuration(secs) : '', views ? `${typeof _fmtCount === 'function' ? _fmtCount(views) : views} ${views === 1 ? 'view' : 'views'}` : '',
                (v.ended_at || v.created_at) ? timeAgo(v.ended_at || v.created_at) : ''].filter(Boolean).map((x) => esc(String(x))).join(' · ');
            host.innerHTML = `<div class="ch-offline-default ch-offline-default--hero">
            <p class="ch-offline-state"><span class="ch-offline-dot" aria-hidden="true"></span>Offline${when}</p>
            <a class="ch-last-hero"${typeof ovViewAttr === 'function' ? ovViewAttr('vod', v.id) : ''} href="${href}" onclick="return handleLinkClick(event, '${href}')">
                <span class="ch-last-hero-thumb">${thumbImg(v.thumbnail_url, 'fa-video', v.title, `/api/thumbnails/generate/vod/${v.id}`).replace('loading="lazy"', 'fetchpriority="high"')}
                    <span class="ch-last-hero-play" aria-hidden="true"><i data-ov-icon="play" class="ovg-solid"></i></span>
                    ${secs ? `<span class="ch-last-hero-dur">${esc(formatDuration(secs))}</span>` : ''}</span>
                <span class="ch-last-hero-info">
                    <span class="ch-last-hero-label">${isLast ? 'the last stream' : 'latest recording'}</span>
                    <b class="ch-last-hero-title">${esc(v.title || (isLast ? 'The last stream' : 'A recording'))}</b>
                    ${meta ? `<small class="ch-last-hero-meta">${meta}${typeof ownWatchedHTML === 'function' ? ownWatchedHTML('vod', v, { channelOwner: (typeof currentChannelUsername === 'string' ? currentChannelUsername : '') }) : ''}</small>` : ''}
                </span>
            </a>
            <div class="ch-offline-explore" id="ch-offline-explore"></div>
        </div>`;
            if (typeof hydrateOwnWatched === 'function') hydrateOwnWatched(host);
            return _fillOfflineExplore(ch && ch.username);
        }
        host.innerHTML = `<div class="ch-offline-default">
            <div class="ch-offline-default-avatar">${av}</div>
            <div class="ch-offline-default-name">${name}</div>
            <p class="ch-offline-state"><span class="ch-offline-dot" aria-hidden="true"></span>Offline${when}</p>
            ${lastStream}
            <div class="ch-offline-explore" id="ch-offline-explore"></div>
        </div>`;
        return _fillOfflineExplore(ch && ch.username);
    }
}

// Compact "top content" cycler for the offline screen: the #1 VOD + #1 clip for the
// streamer, cycling through time windows (all-time / this month / this week) by views.
let _offlineRanges = [];
let _offlineIdx = 0;
let _offlineCyclerTimer = null;
let _offlineKinds = [];
const _OFFLINE_RANGE_META = [
    { key: 'all', label: 'All time' },
    { key: 'month', label: 'This month' },
    { key: 'week', label: 'This week' },
];

function _stopOfflineCycler() {
    if (_offlineCyclerTimer) { clearInterval(_offlineCyclerTimer); _offlineCyclerTimer = null; }
}

// Over-image offline overlay: dismiss to reveal just the background image; reopen to bring
// the "most watched" cycler back.
function _dismissOfflineOverlay() {
    const ov = document.getElementById('ch-offline-overlay');
    const re = document.getElementById('ch-offline-reopen');
    if (ov) ov.style.display = 'none';
    if (re) re.classList.add('show');
    _stopOfflineCycler();
}
function _reopenOfflineOverlay() {
    const ov = document.getElementById('ch-offline-overlay');
    const re = document.getElementById('ch-offline-reopen');
    if (ov) ov.style.display = '';
    if (re) re.classList.remove('show');
    _startOfflineCycler();
}

let _popularAhead = null;
async function _fillOfflineExplore(username) {
    if (!username) return;
    _stopOfflineCycler();
    let data;
    const ahead = _popularAhead;
    _popularAhead = null;
    if (ahead && ahead.username === String(username).toLowerCase() && Date.now() - ahead.at < 30000) data = await ahead.p;
    if (!data) {
        try { data = await api(`/streams/channel/${encodeURIComponent(username)}/popular`); }
        catch { return; }
    }
    const host = document.getElementById('ch-offline-explore');
    if (!host) return; // navigated away / offline screen re-rendered
    const ranges = data.ranges || {};

    // Build the range list (all → month → week), keep only windows that actually have
    // content, and drop a window that is identical to the one before it (so a streamer with
    // only recent content doesn't see "All time" and "This week" show the exact same pair).
    const built = [];
    let lastSig = '';
    for (const meta of _OFFLINE_RANGE_META) {
        const r = ranges[meta.key];
        if (!r || (!r.vod && !r.clip)) continue;
        const sig = `${r.vod ? 'v' + r.vod.id : ''}|${r.clip ? 'c' + r.clip.id : ''}`;
        if (sig === lastSig) continue;
        lastSig = sig;
        built.push({ ...meta, vod: r.vod || null, clip: r.clip || null });
    }
    // Fall back to the legacy single top vod/clip if the ranges came back empty.
    if (!built.length && (data.vod || data.clip)) {
        built.push({ key: 'all', label: 'Top content', vod: data.vod || null, clip: data.clip || null });
    }
    // The discover board (live now, hot clips, fresh reports, star of the day, streamers like
    // this one) fills the rest of the offline screen — with or without this channel's own content.
    // Over a custom offline image, #ch-offline-screen is clipped to the image's own aspect ratio
    // (overflow:hidden), so the board has to anchor after that whole box, not after the explore
    // host nested inside its overlay, or it renders clipped away and invisible.
    // 12-15 (the owner: "move into its own independent section outside the container make it a bit more compact"): always
    // after the whole offline card, its own section between the card and the tabs, never inside the card's foot.
    const mountDiscover = () => {
        const anchor = document.getElementById('ch-offline-screen') || host;
        if (!anchor) return;
        let d = document.getElementById('ch-discover');
        if (!d) { d = document.createElement('div'); d.id = 'ch-discover'; }
        anchor.insertAdjacentElement('afterend', d);
        if (typeof renderOfflineDiscover === 'function') return renderOfflineDiscover(username, d);
    };
    if (!built.length) {
        host.innerHTML = '';
        // Nothing to show → don't leave an empty overlay (just an X) floating over the image.
        const ov = document.getElementById('ch-offline-overlay');
        const re = document.getElementById('ch-offline-reopen');
        if (ov) ov.style.display = 'none';
        if (re) re.classList.remove('show');
        return mountDiscover();
    }
    const discovered = mountDiscover();

    _offlineRanges = built;
    _offlineIdx = 0;
    const chips = built.length > 1
        ? `<div class="off-cyc-ranges">${built.map((r, i) =>
            `<button class="off-cyc-chip${i === 0 ? ' active' : ''}" data-i="${i}" onclick="_offlineCyclerGo(${i}, true)">${esc(r.label)}</button>`).join('')}</div>`
        : `<span class="off-cyc-single-label">${esc(built[0].label)}</span>`;
    // The kinds any window has (a recording, a clip): every window shows the same cards in the same places, so changing
    // the window never changes the block's height (2026-12-06, the owner: the offline page "auto scrolls you to it and
    // jumps the page around" — the block turned every 6.5 s between one card and two, 326 and 583 px on a phone).
    _offlineKinds = ['vod', 'clip'].filter((k) => built.some((r) => r[k]));

    host.innerHTML = `
        <div class="off-cyc" id="off-cyc">
            <div class="off-cyc-head">
                <span class="off-cyc-title"><i data-ov-icon="fire" aria-hidden="true"></i> Most watched</span>
                ${chips}
            </div>
            <div class="off-cyc-body off-cyc-body--n${_offlineKinds.length}" id="off-cyc-body"></div>
        </div>`;
    _offlineCyclerRender();
    _startOfflineCycler();
    return discovered;
}

// The windows change only when the person picks one (2026-12-06: the 6.5 s turn moved the page under the reader; a
// phone has no hover to pause it). Kept as a name the overlay's reopen still calls.
function _startOfflineCycler() {
    _stopOfflineCycler();
}
function _offlineCyclerStep(dir, userAction) {
    if (!_offlineRanges.length) return;
    _offlineCyclerGo((_offlineIdx + dir + _offlineRanges.length) % _offlineRanges.length, userAction);
}
function _offlineCyclerGo(i, userAction) {
    if (!_offlineRanges.length) return;
    _offlineIdx = ((i % _offlineRanges.length) + _offlineRanges.length) % _offlineRanges.length;
    document.querySelectorAll('.off-cyc-chip').forEach(c => c.classList.toggle('active', +c.dataset.i === _offlineIdx));
    _offlineCyclerRender();
    // A manual pick restarts the dwell timer so it doesn't jump again immediately.
}
function _offlineCyclerRender() {
    const body = document.getElementById('off-cyc-body');
    if (!body) { _stopOfflineCycler(); return; } // navigated away — stop firing
    const r = _offlineRanges[_offlineIdx];
    // the same slots in every window: a window without a clip shows the clip of the nearest window that has one
    const cards = _offlineKinds.map((k) => {
        const item = r[k] || (_offlineRanges.find((x) => x[k]) || {})[k];
        return item ? _offlineTopCard(k, item) : '';
    });
    body.classList.remove('off-cyc-fade');
    body.innerHTML = cards.join('');
    if (typeof hydrateOwnWatched === 'function') hydrateOwnWatched(body);
    // The fade starts again two frames on, once a frame was drawn without it: reading offsetWidth here made the browser
    // lay the page out at once, on every turn and in the middle of a channel's first load (2026-11-19 profile: 80 ms at
    // 4x CPU).
    requestAnimationFrame(() => requestAnimationFrame(() => { if (body.isConnected) body.classList.add('off-cyc-fade'); }));
}
function _offlineTopCard(kind, item) {
    const isVod = kind === 'vod';
    const href = isVod ? `${videoHref('vod', item.id)}` : `${videoHref('clip', item.id)}`;
    const icon = isVod ? 'fa-video' : 'fa-scissors';
    const label = isVod ? 'VOD' : 'Clip';
    const thumbGen = isVod ? `/api/thumbnails/generate/vod/${item.id}` : `/api/thumbnails/generate/clip/${item.id}`;
    return `<a class="off-top-card"${ovViewAttr(kind, item.id)} href="${href}" onclick="return handleLinkClick(event, '${href}')">
        <div class="off-top-thumb">
            ${thumbImg(item.thumbnail_url, icon, item.title, thumbGen).replace('loading="lazy"', 'fetchpriority="high"')}
            <span class="off-top-rank">#1 ${label}</span>
            ${item.duration_seconds ? `<span class="off-top-dur">${formatDuration(item.duration_seconds)}</span>` : ''}
        </div>
        <div class="off-top-info">
            <div class="off-top-title">${esc(item.title || label)}</div>
            <div class="off-top-meta">
                <span><i data-ov-icon="eye" aria-hidden="true"></i> ${_fmtCount ? _fmtCount(cardViews(item) || 0) : (cardViews(item) || 0)}</span>
                <span class="off-top-dot">·</span>
                <span>${timeAgo(item.created_at)}</span>${typeof ownWatchedHTML === 'function' ? ownWatchedHTML(kind, item, { channelOwner: (typeof currentChannelUsername === 'string' ? currentChannelUsername : ''), line: true }) : ''}
            </div>
        </div>
    </a>`;
}

function startStreamStatusPoll(stream) {
    stopStreamStatusPoll();
    if (!currentChannelUsername) return;
    const username = currentChannelUsername;
    // We're on a healthy live player, so the viewer isn't stranded any more — close
    // any open burst window. Keeping it open would have every viewer of a busy
    // channel hitting the poll endpoint every 2s for no benefit; the WS
    // 'stream-ended' push already tells us the moment this stream dies.
    _streamPollFastUntil = 0;

    const tick = async () => {
        // Stop polling if user navigated away from the channel page
        if (currentChannelUsername !== username) { stopStreamStatusPoll(); return; }
        // Drop back to the lazy cadence once the burst window has expired.
        if (_streamPollFast && Date.now() >= _streamPollFastUntil) arm();
        const gen = _streamPollGen;
        try {
            // pollOnly=1 skips the heavy VOD/clip listing queries — the poll only needs
            // live status + viewer counts + restream info.
            const data = await api(`/streams/channel/${_channelRecordKey(username)}?pollOnly=1${_slotAsk('&')}`);
            if (gen !== _streamPollGen || currentChannelUsername !== username) return; // this poll was stopped meanwhile
            const streams = data.streams || (data.stream ? [data.stream] : []);
            const liveStreams = streams.filter(s => s && s.is_live);

            if (liveStreams.length === 0 && currentStreamId) {
                // Stream went offline — show offline state
                stopStreamStatusPoll();
                loadChannelPage(username);
                return;
            }

            if (liveStreams.length > 0 && !currentStreamId) {
                // Stream came online — switch to live state
                stopStreamStatusPoll();
                loadChannelPage(username);
                return;
            }

            // Check if current stream is still live
            const current = liveStreams.find(s => s.id === currentStreamId);
            if (current) _renderChStreamAi(current.ai_overview, current.ai_overview_short);
            // Captions switched on or off while it plays (an OBS stream's, encoder-captions.js): the player's captions socket follows.
            if (current && typeof syncLiveCaptions === 'function') syncLiveCaptions(current);
            if (current && data.raids && data.raids[current.id] && typeof raidWatch === 'function') raidWatch(current.id);   // LIVE_RAID: loads its bar
            const restreamLinks = data.restream_links || null;
            const extViewers = data.external_viewers || null;
            if (!current && liveStreams.length > 0) {
                // Current stream ended, but others are live — auto-switch to best
                const best = liveStreams.reduce((b, s) =>
                    (s.viewer_count || 0) > (b.viewer_count || 0) ? s : b
                , liveStreams[0]);
                const bestTitle = best.title || 'another stream';
                loadLiveStreamTabs(username, best.id, liveStreams);
                activateChannelStream(best);
                updateCumulativeViewers(liveStreams, restreamLinks, extViewers);
                rememberLastStream(username, best.id);
                const bestMsRef = best.managed_stream_slug || best.managed_stream_id || null;
                history.replaceState(null, '', _channelSlotAddress(username, bestMsRef));
                toast(`Stream ended — switched to "${bestTitle}"`, 'info');
                return;
            }

            // Update tabs with fresh viewer counts and uptime
            if (liveStreams.length > 1) {
                loadLiveStreamTabs(username, currentStreamId, liveStreams);
            } else {
                // Single stream — ensure tabs are hidden
                const tabsC = document.getElementById('live-stream-tabs');
                if (tabsC) tabsC.style.display = 'none';
                const pageEl = document.getElementById('page-channel');
                if (pageEl) pageEl.classList.remove('has-live-tabs');
            }

            // Update cumulative viewers
            updateCumulativeViewers(liveStreams, restreamLinks, extViewers);
        } catch { /* silent — network error, retry next interval */ }
    };

    const arm = () => {
        if (_streamPollTimer) clearInterval(_streamPollTimer);
        _streamPollFast = Date.now() < _streamPollFastUntil;
        _streamPollTimer = setInterval(tick, _streamPollInterval());
    };
    _streamPollRearm = arm;
    arm();
}

function startOfflineStatusPoll(username) {
    stopStreamStatusPoll();
    // Checks can overlap (a slow answer and the next beat): only the newest answer in counts, a late older one is dropped.
    let asked = 0;
    let answered = 0;

    const tick = async () => {
        if (currentChannelUsername !== username) { stopStreamStatusPoll(); return; }
        // Drop back to the lazy cadence once the burst window has expired.
        if (_streamPollFast && Date.now() >= _streamPollFastUntil) arm();
        const gen = _streamPollGen;
        const seq = ++asked;
        try {
            // Lightweight live-only endpoint — offline viewers only need to detect go-live,
            // not refetch VODs/clips/counts every 15s (the heavy channel endpoint).
            const data = await api(_profileSubject(username) ? `/streams/channel/${_channelRecordKey(username)}?pollOnly=1${_slotAsk('&')}` : `/streams/channel/${username}/live${_slotAsk('?')}`);
            // Stopped meanwhile (the viewer left, or the page was drawn again), or a newer answer is already in: nothing.
            if (gen !== _streamPollGen || currentChannelUsername !== username || seq <= answered) return;
            answered = seq;
            const liveStreams = (data.streams || []).filter(s => s && s.is_live);
            if (liveStreams.length > 0) {
                stopStreamStatusPoll();
                loadChannelPage(username);
                toast(`${username} is now live!`, 'success');
                return;
            }
            _followRerun(username, data);
        } catch { /* silent */ }
    };

    const arm = () => {
        if (_streamPollTimer) clearInterval(_streamPollTimer);
        _streamPollFast = Date.now() < _streamPollFastUntil;
        _streamPollTimer = setInterval(tick, _streamPollInterval());
    };
    _streamPollRearm = arm;
    arm();
    // A viewer landing on the offline card right after the stream dropped is the
    // most likely person to be waiting on a quick restart — check once immediately
    // rather than burning the first full interval.
    if (Date.now() < _streamPollFastUntil) tick();
}

async function toggleChannelFollow(username, subject_id) {
    if (!currentUser) return showModal('login');
    try {
        const data = await api(`/streams/channel/${username}/follow`, { method: 'POST', body: { subject_id } });
        if (String(currentChannelUsername || '').toLowerCase() !== username.toLowerCase()) return;
        if (_aboutCh && String(_aboutCh.username).toLowerCase() === username.toLowerCase()) { _aboutCh.is_following = !!data.following; _aboutCh.follower_count = data.count; }
        // Update both live and offline follow buttons
        ['ch-btn-follow', 'ch-btn-follow-offline', 'ch-btn-follow-about'].forEach(id => {
            const btn = document.getElementById(id);
            if (!btn) return;
            btn.classList.toggle('following', data.following);
            btn.innerHTML = data.following
                ? '<i class="fa-solid fa-check" aria-hidden="true"></i><span>Following</span>'
                : '<i class="fa-solid fa-heart" aria-hidden="true"></i><span>Follow</span>';
            btn.title = data.following ? 'Unfollow' : 'Follow';
            if (!data.following) btn.classList.remove('show-unfollow');
        });
        ['ch-follower-count', 'ch-follower-count-offline', 'ch-person-followers'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.textContent = `${data.count || 0} followers`;
        });
        toast(data.following ? 'Followed!' : 'Unfollowed', 'info');
        if (data.following) offerLiveAlerts(username);
    } catch (e) { toast(e.message, 'error'); }
}

/**
 * Right after a follow, offer go-live alerts on this device. Network pushes every STREAM_LIVE notification to the
 * devices that turned push on, but on 2026-10-23 only 2 of 426 people had: the switch sat inside the bell's panel.
 * Offered only where push works and is neither on nor blocked, and not for 30 days after "Not now". The browser's
 * permission prompt opens from the button (a user gesture), never by itself.
 */
const LIVE_ALERTS_DECLINED_KEY = 'ov_live_alerts_declined_at';

// A person's name element wears their items (12-16): data-ov-subject when known, else data-ov-user with the username.
function _ovNameAttr(person, username) {
    if (person && typeof person.subject === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(person.subject)) return ` data-ov-subject="${esc(person.subject)}"`;
    const u = username != null ? username : (person && person.username);
    if (typeof u === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(u)) return ` data-ov-user="${esc(u)}"`;
    return '';
}

async function offerLiveAlerts(name) {
    let n = window.OpenVibeNotifications;
    // Not on every page any more (index.html): load it the moment it is wanted, if the bar has not yet.
    if (!n && window.ov && typeof ov.loadScript === 'function') { try { await ov.loadScript('/shared/notification-ui.js'); } catch { /* */ } n = window.OpenVibeNotifications; }
    const box = document.getElementById('toast-container');
    if (!box || !n || typeof n.pushStatus !== 'function' || typeof n.enablePush !== 'function') return;
    if (document.getElementById('live-alerts-offer')) return;
    let st;
    try { st = await n.pushStatus(); } catch { return; }
    if (!st || !st.supported || st.subscribed || st.permission === 'denied') return;
    try {
        if (Date.now() - (Number(localStorage.getItem(LIVE_ALERTS_DECLINED_KEY)) || 0) < 30 * 24 * 3600 * 1000) return;
    } catch { /* no storage: offer it */ }

    const card = document.createElement('div');
    card.id = 'live-alerts-offer';
    card.className = 'toast info toast-offer';
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', 'Go-live alerts');
    const text = document.createElement('p');
    text.className = 'toast-offer-text';
    text.textContent = `Turn on alerts on this device? You'll get one when ${name} goes live, even with this tab closed.`;
    const actions = document.createElement('div');
    actions.className = 'toast-offer-actions';
    const later = document.createElement('button');
    later.type = 'button';
    later.className = 'btn btn-small';
    later.textContent = 'Not now';
    const on = document.createElement('button');
    on.type = 'button';
    on.className = 'btn btn-primary btn-small';
    on.textContent = 'Turn on alerts';
    actions.append(later, on);
    card.append(text, actions);
    later.addEventListener('click', () => {
        try { localStorage.setItem(LIVE_ALERTS_DECLINED_KEY, String(Date.now())); } catch { /* */ }
        card.remove();
    });
    on.addEventListener('click', async () => {
        on.disabled = true;
        later.disabled = true;
        try {
            await n.enablePush();
            text.textContent = `Alerts are on for this device. You'll hear when ${name} or anyone else you follow goes live.`;
            actions.remove();
            setTimeout(() => card.remove(), 6000);
        } catch (err) {
            text.textContent = (err && err.message) || 'Alerts could not be turned on in this browser.';
            on.remove();
            later.disabled = false;
            later.textContent = 'Close';
        }
    });
    box.appendChild(card);
}

/**
 * The ⋯ menu is the network's layer (openvibe-shared 4.235.0 OVSurfaces): anchored to its button in the top layer,
 * placed inside the visible screen, above the button when there is no room below, again on a scroll or a resize; one
 * open at a time, a press elsewhere or Escape closes it (ask 371: on a phone the live layout clipped it).
 */
function _wireChannelMoreLayer(menu) {
    if (menu.dataset.layer) return;
    menu.dataset.layer = '1';
    const pop = menu.querySelector('.ch-more-menu');
    const summary = menu.querySelector('summary');
    let surface = null;
    menu.addEventListener('toggle', () => {
        // Stream stats while something plays (the gauge in the player bar steps aside on a phone).
        const stats = document.getElementById('ch-menu-stats');
        if (stats && menu.open) stats.hidden = !(typeof currentStreamId !== 'undefined' && currentStreamId) || typeof toggleStreamStats !== 'function';
        if (!window.OVSurfaces || !pop || !summary) return;
        if (!surface) surface = window.OVSurfaces.popover({ el: menu, trigger: summary, pop, place: 'bottom-end', close: () => { menu.open = false; } });
        if (menu.open) surface.open(); else surface.close();
    });
}

function _setupChannelMore(ch) {
    const menu = document.getElementById('ch-more');
    if (!menu) return;
    _wireChannelMoreLayer(menu);
    menu.open = false;
    const username = ch.username;
    _setWatchAlert(document.getElementById('ch-watch-offline'), username);
    const report = document.getElementById('ch-report');
    report.href = `mailto:Contact@OpenVibe.Network?subject=${encodeURIComponent(`Report @${username} on OpenVibe.Live`)}&body=${encodeURIComponent(`${location.origin}${channelPath(username)}\n\nReason: `)}`;
    const staff = !!currentUser?.capabilities?.manage_site_bans && currentUser.username !== username;
    const group = document.getElementById('ch-more-mod');
    const ban = document.getElementById('ch-menu-ban');
    group.hidden = !staff;
    ban.hidden = !staff;
    if (currentUser && !staff) {
        api('/chat/channels/moderation/mine').then(data => {
            if (menu.dataset.channel !== username) return;
            group.hidden = !(data.channels || []).some(c => String(c.user_id) === String(ch.user_id) || c.username === username);
        }).catch(() => {});
    }
    menu.dataset.channel = username;
    menu.querySelector('.ch-more-menu').onclick = async (event) => {
        const action = event.target.closest('[data-ch-action]')?.dataset.chAction;
        if (!action) return;
        menu.open = false;
        if (action === 'stats') {
            if (typeof toggleStreamStats === 'function') toggleStreamStats(true);
        } else if (action === 'copy') {
            const path = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(ch.subject_id) ? '/u/' + ch.subject_id : channelPath(username);
            await copyWords(location.origin + path, 'Channel link copied');
        } else if (action === 'ban' && staff) {
            banChannelUser(ch.user_id, username);
        } else if (action === 'timeout' && !group.hidden) {
            const input = document.querySelector('#page-channel.active .chat-input-area textarea, #page-channel.active .chat-input-area input');
            if (input) { input.value = `/timeout ${username} 600`; input.focus(); toast('Review the timeout command, then send it in chat', 'info'); }
            else toast('Open chat to send a timeout command', 'info');
        } else if (action === 'log' && !group.hidden) {
            _showChannelModLog(ch.id);
        }
    };
    if (!menu.dataset.outsideBound) {
        document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
        menu.dataset.outsideBound = '1';
    }
}

async function _showChannelModLog(channelId) {
    const dialog = document.createElement('dialog');
    dialog.className = 'ch-action-dialog';
    dialog.innerHTML = '<h3>Mod log</h3><div class="ch-action-dialog-body">Loading…</div><button class="ovk-btn ovk-btn--quiet" type="button">Close</button>';
    dialog.querySelector('button').onclick = () => dialog.close();
    dialog.addEventListener('close', () => dialog.remove());
    document.body.appendChild(dialog);
    dialog.showModal();
    try {
        const data = await api(`/chat/channels/${channelId}/moderation/logs?limit=12`);
        if (!dialog.isConnected) return;
        dialog.querySelector('.ch-action-dialog-body').innerHTML = (data.actions || []).length
            ? data.actions.map(a => `<p><strong>${esc(a.action_type || 'Action')}</strong> <time>${esc(a.created_at || '')}</time></p>`).join('')
            : '<p>No channel moderation actions yet.</p>';
    } catch (e) { if (dialog.isConnected) dialog.querySelector('.ch-action-dialog-body').textContent = e.message || 'Could not load the mod log.'; }
}

function banChannelUser(userId, username) {
    if (!userId || !username || !currentUser?.capabilities?.manage_site_bans) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'ch-action-dialog';
    dialog.innerHTML = `<h3>Ban @${esc(username)} from the site?</h3><p>This blocks the account across OpenVibe.Live.</p><form><label>Reason<input name="reason" maxlength="200" required></label><div class="ch-action-dialog-buttons"><button class="ovk-btn ovk-btn--quiet" type="button">Cancel</button><button class="ovk-btn ch-action--danger" type="submit">Ban from site</button></div></form>`;
    dialog.querySelector('[type=button]').onclick = () => dialog.close();
    dialog.addEventListener('close', () => dialog.remove());
    dialog.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        const submit = dialog.querySelector('[type=submit]');
        submit.disabled = true;
        try {
            await api('/mod/global-ban', { method: 'POST', body: { user_id: userId, reason: dialog.querySelector('[name=reason]').value } });
            toast(`${username} banned from site`, 'success');
            dialog.close();
        } catch (e) { submit.disabled = false; toast(e.message || 'Ban failed', 'error'); }
    };
    document.body.appendChild(dialog);
    dialog.showModal();
}

/* ── Stream Viewer (legacy /stream/:id) ──────────────────────── */
async function openStream(streamId) {
    if (!streamId) return navigate('/');
    currentStreamId = streamId;

    try {
        const data = await api(`/streams/${streamId}`);
        const s = data.stream || data;
        currentStreamData = s;

        // If stream has a username, redirect to channel
        if (s.username) {
            return navigate(channelPath(s.username), true);
        }

        document.getElementById('stream-title').textContent = s.title || 'Untitled';
        const streamerName = s.display_name || s.username;
        document.getElementById('stream-streamer').textContent = streamerName || 'Unknown';
        document.getElementById('streamer-avatar').textContent = (streamerName || '?')[0].toUpperCase();
        document.getElementById('stream-description').textContent = s.description || '';
        document.getElementById('follower-count').textContent = `${s.follower_count || 0} followers`;

        if (typeof initPlayer === 'function') initPlayer(s);
        withChatUi(() => initChat(streamId, s.user_id || _activeChannelUserId));
        if (typeof startCoinHeartbeat === 'function') startCoinHeartbeat(streamId);
        if (typeof updateChannelPointsNav === 'function') updateChannelPointsNav(s.user_id);
        loadStreamGoals(streamId);
        startUptime(s.started_at);
    } catch (e) {
        if (e && e.status === 404) return showNotFound({ title: 'This stream is not here', message: 'It ended long ago or the link is mistyped. Live channels are at /@name.' });
        showNotFound({ title: 'Could not open this stream', message: 'It did not load just now. Try again in a moment.' });
    }
}

async function loadStreamGoals(streamId) {
    try {
        const data = await api(`/streams/${streamId}`);
        const s = data.stream || data;
        const goalsResp = await api(`/funds/goals/${s.user_id}`).catch(() => ({ goals: [] }));
        const goals = goalsResp.goals || [];
        const active = goals.find(g => g.is_active);
        if (active) {
            document.getElementById('goal-bar-wrap').style.display = '';
            document.getElementById('goal-label').textContent = active.title;
            const pct = Math.min(100, (active.current_amount / active.target_amount) * 100);
            document.getElementById('goal-fill').style.width = pct + '%';
            document.getElementById('goal-current').textContent = active.current_amount;
            document.getElementById('goal-target').textContent = active.target_amount;
        }
    } catch { /* silent */ }
}
/**
 * The player's "live for" clock (H:MM:SS). 12-28 (the owner: a page at rest does nothing): it replaced its text node
 * every second, which woke every observer of the page and restyled what depends on :has(). It writes into its own text
 * node, only when the words change, each second while someone sees the bar (ovPlayerBarSeen, stream-player.js) and each
 * minute while nobody does; a pointer, a touch or a key on the player (ov-player-bar-wake) brings it to the second at once.
 */
function startUptime(startedAt) {
    clearTimeout(uptimeInterval);
    if (typeof window !== 'undefined' && startUptime._wake) window.removeEventListener('ov-player-bar-wake', startUptime._wake);
    if (!startedAt) return;
    // An ISO time ("…T00:45:59Z") is read as it is; a SQL one ("… 00:45:59") is UTC. Appending Z to an ISO time made
    // "…ZZ" and the player said NaN:NaN:NaN (12-01, the owner's robot stream).
    const raw = String(startedAt);
    const start = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
    if (!Number.isFinite(start)) return;
    let minute = -1;
    const update = (woken) => {
        clearTimeout(uptimeInterval);
        const d = Math.max(0, Date.now() - start);
        const el = document.getElementById('vc-uptime');
        const seen = woken === true || typeof ovPlayerBarSeen !== 'function' || ovPlayerBarSeen(el);
        if (el && (seen || Math.floor(d / 60000) !== minute)) {
            minute = Math.floor(d / 60000);
            const sec = Math.floor(d / 1000);
            const words = `${Math.floor(sec / 3600)}:${String(Math.floor(sec % 3600 / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
            const text = el.firstChild;
            if (text && text.nodeType === 3 && !text.nextSibling) { if (text.nodeValue !== words) text.nodeValue = words; }
            else if (el.textContent !== words) el.textContent = words;
        }
        uptimeInterval = setTimeout(update, seen ? 1000 - d % 1000 + 5 : 60000 - d % 60000 + 5);
    };
    startUptime._wake = () => update(true);
    if (typeof window !== 'undefined') window.addEventListener('ov-player-bar-wake', startUptime._wake);
    update(true);
}

/* A phone turned on its side on a channel page: the player fills the screen (channel.css, "A phone on its side"), so
   bring it into view, the way a video app does when you turn the phone. Turning back leaves the page where it is. */
(function _landscapePlayerInView() {
    const sideways = window.matchMedia('(orientation: landscape) and (max-height: 540px) and (hover: none)');
    const onChange = () => {
        if (!sideways.matches) return;
        const page = document.getElementById('page-channel');
        if (page && page.classList.contains('active')) window.scrollTo({ top: 0, behavior: 'instant' });
    };
    if (sideways.addEventListener) sideways.addEventListener('change', onChange);
    else if (sideways.addListener) sideways.addListener(onChange);
})();
