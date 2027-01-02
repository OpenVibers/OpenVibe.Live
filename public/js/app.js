/* ═══════════════════════════════════════════════════════════════

   OpenVibe.Live — Core Application (SPA Router, Auth, API)
   URL-based routing with history.pushState
   ═══════════════════════════════════════════════════════════════ */

/* ov-errors:start — the page's script errors from its first moment, for js/ov-rum.js (which loads when the page is
   idle and so missed every error before it). A code error the page caught and logged counts too: 11-19/20, every
   live channel stopped at loadChannelPage's caught "TypeError: d is not a function" for 19 hours and no beacon said
   so. Kept in window.__ovErrs (six at most); ov-rum.js sends the first three. */
(function () {
    if (window.__ovErrs) return;
    const q = window.__ovErrs = [];
    const add = (msg) => {
        const text = String(msg == null ? '' : msg).replace(/\s+/g, ' ').trim().slice(0, 140);
        if (text && q.length < 6 && !/^ResizeObserver loop/.test(text) && !q.includes(text)) q.push(text);
    };
    addEventListener('error', (e) => add(e.message || 'error'));
    addEventListener('unhandledrejection', (e) => add('unhandled rejection: ' + ((e.reason && e.reason.message) || e.reason)));
    const log = console.error;
    console.error = function () {
        try {
            const text = Array.prototype.map.call(arguments, (a) => (a && typeof a === 'object' && a.message ? `${a.name || 'Error'}: ${a.message}` : String(a))).join(' ');
            if (/\b(TypeError|ReferenceError|RangeError|SyntaxError)\b/.test(text)) add(text);
        } catch (e) { /* never in the way of the log */ }
        return log.apply(this, arguments);
    };
})();
/* ov-errors:end */

// ── One currency (D13) ──────────────────────────────────────
// Billing counts Vibes in units. At par (from 2026-12-11) its scale is 2 and 100 units read 1.00 Vibes, the dollar they
// are worth; before, whole units. The scale is asked once a page (/api/payments/vibes-scale, cached five minutes);
// until it answers, whole units. text() for reading, units() for what a person typed, input() for a field's value.
// A scale learn()t from a balance (Billing's own answer, asked after the boot question) is the current one: the boot
// answer, arriving after it, changes nothing (12-22 review of #1674: the balance's 2, then a late boot 0, made a typed 5
// worth 5 units instead of 500), in either order. known: some answer said the scale. A question that failed is no answer:
// the whole-units guess stays a guess (a count shown as a price waits for a known scale), and the next ready() asks again.
// Nor is the server's own guess (known: false, Billing not heard from since Live started) an answer; one from the
// release before, without the field, counts as it did.
window.ovVibes = (function () {
    let scale = 0;
    let learned = false;
    let known = false;
    let asked = null;
    const ask = () => asked || (asked = fetch('/api/payments/vibes-scale').then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (d && (d.scale === 0 || d.scale === 2) && d.known !== false) { if (!learned) scale = d.scale; known = true; } return scale; }).catch(() => scale)
        .then((s) => { if (!known) asked = null; return s; }));
    return {
        ready: ask,
        get scale() { return scale; },
        get known() { return known; },
        get step() { return scale === 2 ? '0.01' : '1'; },
        learn(v) { if (v === 0 || v === 2) { scale = v; learned = true; known = true; } },
        text(units) {
            const n = Math.round(Number(units) || 0);
            if (scale !== 2) return n.toLocaleString();
            const a = Math.abs(n);
            return `${n < 0 ? '-' : ''}${Math.floor(a / 100).toLocaleString()}.${String(a % 100).padStart(2, '0')}`;
        },
        input(units) { const n = Math.round(Number(units) || 0); return scale === 2 ? (n / 100).toFixed(2) : String(n); },
        units(typed) {
            const v = parseFloat(String(typed == null ? '' : typed).replace(/,/g, ''));
            if (!Number.isFinite(v) || v <= 0) return null;
            return scale === 2 ? Math.round(v * 100) : Math.round(v);
        },
    };
}());
window.ovVibes.ready();

const API = '';   // same-origin
let currentUser = null;
// The page the server already shows (server/web/assets.js marks the route's own section active), so the first
// showPage() of a direct visit is not a "change" and does not hide and fade in a page that is already painted.
let currentPage = ((document.querySelector('section.page.active') || {}).id || 'page-home').replace(/^page-/, '');
let currentStreamId = null;

/**
 * An OpenVibe address as people read it (12-11, the owner: "make it capitalized, like 'OpenVibe.' not 'openvibe.' … for
 * instance 'OpenVibe.Live'"): OpenVibe.Live/@alex/irl. No scheme, no www; the path keeps its case. Display only: a link's
 * href stays the real address (a host is the same in any case, so a copied OpenVibe.Live/@alex opens too).
 */
function brandedAddress(url) {
    const s = String(url == null ? '' : url).trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    return s.replace(/^openvibe\.([a-z]+)(?=[/?#:]|$)/i, (_, tld) => `OpenVibe.${tld.charAt(0).toUpperCase()}${tld.slice(1).toLowerCase()}`);
}
window.brandedAddress = brandedAddress;
let currentStreamData = null; // increments each stream switch; guards against fast-switch races
let openvibeAppMetaData = null;
let openvibeAppMetaPromise = null;

function getDefaultOpenVibeNetworkUrls() {
    const host = window.location.hostname;
    const isLocalHost = ['localhost', '127.0.0.1'].includes(host);
    const isTopenvibeAlias = ['topenvibe.tools', 'topenvibe.live', 'topenvibe.quest'].includes(host);
    return {
        tools: isLocalHost ? 'http://localhost:3100' : (isTopenvibeAlias ? 'https://topenvibe.tools' : 'https://openvibe.network'),
    };
}

function getOpenVibeNetworkUrl(service) {
    const urls = window.OpenVibeNetworkUrls || getDefaultOpenVibeNetworkUrls();
    return (urls && urls[service]) ? urls[service] : getDefaultOpenVibeNetworkUrls()[service];
}

function getOpenVibeToolsUrl() {
    return getOpenVibeNetworkUrl('tools');
}

/* ── Capability helpers ────────────────────────────────────── */
function mergeUserWithCapabilities(user, capabilities) {
    if (!user) return null;
    return { ...user, capabilities: capabilities || user.capabilities || {} };
}

function getUserCapabilities(user = currentUser) {
    return user?.capabilities || {};
}

function hasCapability(capability, user = currentUser) {
    return !!getUserCapabilities(user)?.[capability];
}

function isStaffUser(user = currentUser) {
    return hasCapability('can_access_staff_console', user);
}

// Reserved paths (not usernames)
const RESERVED = new Set(['content', 'moments', 'search', 'vods', 'clips', 'vod', 'clip', 'dashboard', 'settings', 'broadcast', 'admin', 'themes', 'game', 'canvas', 'chat', 'api', 'ws', 'media', 'pastes', 'p', 'updates', 'dmca', 'tos', 'terms', 'arena', 'rundown', 'recap']);
const CHANNEL_USERNAME_RE = /^[a-zA-Z0-9_]{3,24}$/;

function normalizeChannelUsername(username) {
    return String(username || '').trim().replace(/^@+/, '');
}

function channelPath(username, managedStreamIdOrSlug = null) {
    const clean = normalizeChannelUsername(username);
    if (!clean) return '/';
    const base = `/@${encodeURIComponent(clean)}`;
    if (managedStreamIdOrSlug === null || managedStreamIdOrSlug === undefined || managedStreamIdOrSlug === '') return base;
    return `${base}/${encodeURIComponent(String(managedStreamIdOrSlug))}`;
}

/** A Media image (openvibe.media/o/med_…) at a width from Media's ladder (64, 96, 160, 320, 480, 640); any other URL
    as it is. Avatars are kept as uploaded (one is 3072 px and 3 MB) and drawn at 24-80 px: the home page fetched 5.4 MB
    of them on a phone (2026-11-01). Put the original in data-full and start onerror with OV_IMG_RETRY, which loads it
    once if the sized copy fails (Media answers 404 for an object it cannot resize). */
function ovImgW(url, w) {
    const s = String(url || '');
    if (/^\/api\/rundown\/e\/[1-9]\d{0,11}\/picture$/.test(s)) return `${s}?w=${w}`;
    return /^https:\/\/openvibe\.media\/o\/med_[0-9A-Za-z]+$/.test(s) ? `${s}?w=${w}` : s;
}
const OV_IMG_RETRY = 'if(this.dataset.full&&this.src!==this.dataset.full){this.src=this.dataset.full;return}';

/** The colour a Media thumbnail's name carries (Media #290: <kind>-<id>-<time>-<rrggbb>.jpg), as '#rrggbb', or ''.
    A card paints it behind the picture, so a slow image arrives over its own colour, not a grey hole (plan L52). */
function ovThumbColour(url) {
    // After the time (10+ digits), so a stream's stable stream-<app>-<id>.jpg never reads its id as a colour.
    const m = /-\d{10,}-([0-9a-f]{6})\.(?:jpe?g|webp|avif|png)(?:[?#].*)?$/i.exec(String(url || ''));
    return m ? `#${m[1].toLowerCase()}` : '';
}

/** Inner img-or-letter for an element that is itself the avatar circle. */
function _avatarInner(url, name) {
    const letter = ((String(name || '?'))[0] || '?').toUpperCase();
    return url
        ? `<img src="${esc(ovImgW(url, 160))}" data-full="${esc(url)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block" onerror="${OV_IMG_RETRY}var p=this.parentNode;this.remove();if(p)p.textContent='${letter}'">`
        : letter;
}

/** Render a card avatar as the user's uploaded image (letter fallback on error/none). */
function _avatarSpan(url, name, color, extraCls) {
    const letter = ((String(name || '?'))[0] || '?').toUpperCase();
    const cls = extraCls ? ` ${extraCls}` : '';
    const bg = color ? ` style="background:${esc(color)}"` : '';
    return url
        ? `<span class="stream-card-avatar${cls}"${bg}><img src="${esc(ovImgW(url, 96))}" data-full="${esc(url)}" alt="" onerror="${OV_IMG_RETRY}var p=this.parentNode;this.remove();if(p)p.textContent='${letter}'"></span>`
        : `<span class="stream-card-avatar${cls}"${bg}>${letter}</span>`;
}

// AI-overview snippet for a card. Shows the cached SHORT summary; when a longer
// full overview exists, "Read overview" expands to it in place. `full` is optional.
function _cardAiHTML(text, full) {
    const short = (text || '').trim();
    const long = (full || '').trim();
    const display = short || long;
    if (!display) return '';
    const hasMore = long && long !== display && long.length > display.length;
    // Show the expander when there's a longer version, or the summary is long
    // enough that it's likely clamped. `_refineAiToggle` measures after layout and
    // removes the chevron if the text actually fits and there's nothing more — so
    // the button only stays when there's genuinely something to expand.
    // The chevron is a sibling of the clamped text (not inside it) so the 2-line
    // -webkit-line-clamp overflow can't clip it away; it sits at the bottom-right.
    const showToggle = hasMore || display.length > 100;
    if (typeof _watchAiToggles === 'function') _watchAiToggles();
    return `<div class="card-ai-overview${showToggle ? '' : ' card-ai-static'}" role="button" tabindex="0" onclick="toggleCardAi(event,this)" onkeydown="if(event.key==='Enter'||event.key===' ')toggleCardAi(event,this)"${hasMore ? ` data-full="${esc(long)}"` : ''}>
        <div class="card-ai-clamp"><i class="fa-solid fa-sparkles"></i> <span class="card-ai-text">${esc(display)}</span></div>
        ${showToggle ? '<i class="card-ai-toggle fa-solid fa-chevron-down" aria-label="Toggle overview"></i>' : ''}
    </div>`;
}

// Toggle in-card AI-overview expansion — swaps the short summary for the full text.
function toggleCardAi(e, el) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const box = (el.closest && el.closest('.card-ai-overview')) || el;
    const expanded = box.classList.toggle('expanded');
    const textEl = box.querySelector('.card-ai-text');
    const full = box.dataset.full;
    if (textEl && full) {
        if (expanded) { box.dataset.short = textEl.textContent; textEl.textContent = full; }
        else if (box.dataset.short != null) { textEl.textContent = box.dataset.short; }
    }
}

// After layout, drop the expand chevron on overviews that have nothing to expand:
// no longer full version AND the summary isn't actually truncated by the clamp.
// Every overview is read first, then written (12-29: each read the clamp right after the one before had dropped its
// chevron, a layout forced per card); in the Frame's beat (OpenVibeFrame.measure, navbar.js) when the page has it.
function _refineAiToggle(box) {
    if (!box || box.dataset.aiRefined || box.classList.contains('expanded')) return;
    const clamp = box.querySelector('.card-ai-clamp');
    if (!clamp || clamp.clientHeight === 0) return; // not laid out yet — try again later
    const plain = !box.dataset.full && clamp.scrollHeight <= clamp.clientHeight + 1;
    return () => {
        box.dataset.aiRefined = '1';
        if (!plain) return;
        box.querySelector('.card-ai-toggle')?.remove();
        box.classList.add('card-ai-static');
        box.removeAttribute('role');
        box.removeAttribute('tabindex');
    };
}
function _scanAiToggles() {
    const read = () => { const writes = [...document.querySelectorAll('.card-ai-overview:not([data-ai-refined])')].map(_refineAiToggle); return () => writes.forEach((w) => w && w()); };
    const F = typeof OpenVibeFrame === 'object' && OpenVibeFrame;
    if (F && F.measure) F.measure('ov-ai-toggles', read); else read()();
}
// Overviews are injected across many render paths — observe the DOM and refine each new one on the next frame (once
// it's laid out and measurable). An overview comes only from _cardAiHTML, so the page is watched only for a few seconds
// after one was made (12-28: it looked at every change of the page, the player's clock and bar included, all the time).
let _aiObserver = null, _aiWatchUntil = 0, _aiWatchTimer = 0;
let _aiWaitBody = false;
function _watchAiToggles() {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    if (!document.body) {
        // made before the body exists (12-28 review on 3b5678cc): the watch starts once it does, and what was put in
        // meanwhile is refined then
        if (!_aiWaitBody) {
            _aiWaitBody = true;
            document.addEventListener('DOMContentLoaded', () => { _aiWaitBody = false; _watchAiToggles(); requestAnimationFrame(_scanAiToggles); }, { once: true });
        }
        return;
    }
    if (!_aiObserver) {
        let pending = false;
        _aiObserver = new MutationObserver((muts) => {
            for (const m of muts) {
                for (const n of m.addedNodes) {
                    if (n.nodeType === 1 && (n.matches?.('.card-ai-overview') || n.querySelector?.('.card-ai-overview'))) {
                        if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; _scanAiToggles(); }); }
                        return;
                    }
                }
            }
        });
    }
    if (!_aiWatchUntil) _aiObserver.observe(document.body, { childList: true, subtree: true });
    _aiWatchUntil = Date.now() + 5000;
    if (_aiWatchTimer) return;
    const stop = () => {
        const left = _aiWatchUntil - Date.now();
        if (left > 0) { _aiWatchTimer = setTimeout(stop, left); return; }
        _aiWatchTimer = 0; _aiWatchUntil = 0;
        if (_aiObserver.takeRecords().length) requestAnimationFrame(_scanAiToggles);
        _aiObserver.disconnect();
    };
    _aiWatchTimer = setTimeout(stop, 5000);
}

// How long a stream slot has been live, from its started_at (SQLite UTC datetime).
function formatUptime(startedAt) {
    if (!startedAt) return '';
    const raw = String(startedAt);
    const isUTC = raw.includes('Z') || raw.includes('+') || raw.includes('T');
    const start = new Date(isUTC ? raw : raw.replace(' ', 'T') + 'Z').getTime();
    if (!Number.isFinite(start)) return '';
    let sec = Math.max(0, Math.floor((Date.now() - start) / 1000));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${sec}s`;
}

/* ── API helpers ──────────────────────────────────────────────── */
function parseJwtExp(token) {
    if (!token) return null;
    try {
        const payload = JSON.parse(atob(token.split('.')[1]));
        if (!payload || typeof payload.exp !== 'number') return null;
        return payload.exp;
    } catch {
        return null;
    }
}

function getStoredAuthToken() {
    const candidates = [
        localStorage.getItem('token'),
        localStorage.getItem('ov_token'),
        (document.cookie.match(/(?:^|; )ov_token=([^;]+)/) || [])[1],
    ].filter(Boolean);

    if (!candidates.length) return null;

    const now = Math.floor(Date.now() / 1000);
    const valid = candidates.map(token => ({
        token,
        exp: parseJwtExp(token),
    })).filter(item => item.token && (item.exp === null || item.exp > now));

    const chosen = valid.length
        ? valid.sort((a, b) => (b.exp || 0) - (a.exp || 0))[0].token
        : candidates[0];

    if (chosen && chosen !== localStorage.getItem('token')) {
        try {
            localStorage.setItem('token', chosen);
            localStorage.setItem('ov_token', chosen);
        } catch {
            // ignore quota issues
        }
    }

    return chosen;
}

function authHeaders() {
    const tok = getStoredAuthToken();
    return tok ? { Authorization: `Bearer ${tok}` } : {};
}

async function api(path, opts = {}) {
    // Caller headers add to the defaults (spreading opts after them used to replace the lot, auth included).
    const { headers, body, _retried, ...init } = opts;
    // A read gives up after 20 seconds unless the caller set its own signal: during a deploy round a request held at a
    // restarting service kept "Loading..." boxes up for minutes (11-03). The caller's error path takes it from there.
    const method = String(init.method || 'GET').toUpperCase();
    if (!init.signal && (method === 'GET' || method === 'HEAD') && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(20000);
    const res = await fetch(`${API}/api${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...authHeaders(), ...headers },
        body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });

    // Auto-refresh on 401 (expired JWT) — try once
    if (res.status === 401 && !opts._retried) {
        const refreshed = await tryRefreshToken();
        if (refreshed) {
            return api(path, { ...opts, _retried: true });
        }
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw { status: res.status, message: data.error || 'Request failed', data };
    // Opt-in: a caller that must read a capability response header gets the headers and status with the data.
    if (opts.withMeta) return { data, headers: res.headers, status: res.status };
    return data;
}

/** The access token's expiry (ms since 1970) from its payload, or 0 when it cannot be read. */
function _tokenExpiry(token) {
    try {
        const part = String(token || '').split('.')[1];
        if (!part) return 0;
        const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
        return Number(json.exp) > 0 ? Number(json.exp) * 1000 : 0;
    } catch { return 0; }
}

/**
 * Keep the navbar's token live (2026-11-17, the owner: "The history tab no longer loads"): the menu reads the navbar's
 * token for History, the feed and notifications, and Live used to refresh only its own copy, only after a call failed.
 * Now every refresh is handed to the navbar, a refresh is planned a minute before the token expires, and a tab that
 * comes back to the front (a phone's background tab sleeps its timers) refreshes at once when the token is stale.
 */
let _tokenTimer = null;
function _tokenToNavbar() {
    try { if (window.LiveNav && typeof currentUser !== 'undefined' && currentUser) window.LiveNav.sync(currentUser); } catch { /* the bar is optional */ }
    _planTokenRefresh();
}
function _planTokenRefresh() {
    clearTimeout(_tokenTimer);
    let token = null;
    try { token = localStorage.getItem('token'); } catch { /* storage blocked */ }
    const exp = _tokenExpiry(token);
    if (!exp || typeof currentUser === 'undefined' || !currentUser) return;
    const wait = Math.max(5000, exp - Date.now() - 60000);
    _tokenTimer = setTimeout(() => { tryRefreshToken(); }, Math.min(wait, 2147483000));
}
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || typeof currentUser === 'undefined' || !currentUser) return;
    let token = null;
    try { token = localStorage.getItem('token'); } catch { /* storage blocked */ }
    const exp = _tokenExpiry(token);
    if (exp && exp - Date.now() < 90000) tryRefreshToken();
    else _planTokenRefresh();
});

/** Attempt to refresh the access token using the httpOnly refresh cookie */
let _refreshPromise = null;
async function tryRefreshToken() {
    // Coalesce concurrent refresh attempts
    if (_refreshPromise) return _refreshPromise;
    _refreshPromise = (async () => {
        try {
            const res = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' });
            if (!res.ok) return false;
            const data = await res.json();
            if (data.access_token) {
                // Sync both localStorage keys so shared libs (account-switcher) stay in sync
                localStorage.setItem('token', data.access_token);
                localStorage.setItem('ov_token', data.access_token);
                // Update account-switcher token for the active account
                _syncAccountSwitcherToken(data.access_token);
                // The navbar and its menu hold the token too (History, the feed, notifications): hand them the new one,
                // and plan the next refresh before this one expires.
                _tokenToNavbar();
                return true;
            }
            return false;
        } catch {
            return false;
        } finally {
            _refreshPromise = null;
        }
    })();
    return _refreshPromise;
}

/** Keep the shared account-switcher's stored token in sync */
function _syncAccountSwitcherToken(newToken) {
    try {
        const raw = localStorage.getItem('openvibe_accounts');
        if (!raw) return;
        const accounts = JSON.parse(raw);
        const activeId = localStorage.getItem('openvibe_active_account');
        for (const acct of accounts) {
            if (String(acct.id) === activeId) {
                acct.token = newToken;
                break;
            }
        }
        localStorage.setItem('openvibe_accounts', JSON.stringify(accounts));
    } catch { /* non-critical */ }
}

/** Check if stored token is expiring soon or already expired */
function _isTokenExpiringSoon() {
    const token = localStorage.getItem('token');
    if (!token) return false;
    try {
        const payload = JSON.parse(atob(token.split('.')[1]));
        const expiresIn = (payload.exp * 1000) - Date.now();
        return expiresIn < 2 * 60 * 60 * 1000; // < 2 hours remaining (or already expired)
    } catch { return true; } // malformed = treat as expiring
}

/** Proactively refresh token before it expires */
function startTokenRefreshTimer() {
    // Periodic check every 15 min
    setInterval(async () => {
        if (_isTokenExpiringSoon()) await tryRefreshToken();
    }, 15 * 60 * 1000);

    // Also check immediately when tab becomes visible (handles background throttling)
    document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState === 'visible' && _isTokenExpiringSoon()) {
            await tryRefreshToken();
        }
    });
}

/* ── Protocol Badge ───────────────────────────────────────────── */
function protocolBadge(protocol) {
    if (!protocol) return '';
    const labels = { jsmpeg: 'JSMPEG', webrtc: 'WebRTC', rtmp: 'RTMP' };
    return `<span class="protocol-badge protocol-${protocol}">${labels[protocol] || protocol.toUpperCase()}</span>`;
}

function streamTypeBadge(browserMode, streamingMethod) {
    if (!browserMode || (streamingMethod && streamingMethod !== 'browser')) return '';
    const types = {
        screen: { icon: 'fa-display', label: 'Screen Share' },
        mic_only: { icon: 'fa-microphone', label: 'Audio Only' },
        camera_only: { icon: 'fa-video', label: 'Camera' },
        camera: { icon: 'fa-video', label: 'Camera & Mic' },
    };
    const t = types[browserMode];
    if (!t || browserMode === 'camera') return '';
    // On a thumbnail the badge is a small icon (features/style.css), so it never covers the picture; the label stays for
    // screen readers and as the tooltip, and shows in full beside a channel's title.
    return `<span class="stream-type-badge stream-type-${browserMode}" title="${t.label}"><i class="fa-solid ${t.icon}" aria-hidden="true"></i> <span class="stb-label">${t.label}</span></span>`;
}

/* ── Toast ────────────────────────────────────────────────────── */
function toast(msg, type = 'info') {
    const c = document.getElementById('toast-container');
    if (!c) return;
    const icons = {
        success: 'fa-check-circle',
        error: 'fa-circle-exclamation',
        warning: 'fa-triangle-exclamation',
        info: 'fa-info-circle',
    };
    while (c.children.length >= 3) c.firstChild?.remove();
    const text = msg == null ? '' : String(msg);
    const isPassiveEarnToast = /\+\d+\s+OpenVibe\s+(Coins|OpenCoins)\s+earned/i.test(text);
    const durations = { success: 2400, info: 2400, warning: 3000, error: 3400 };
    const el = document.createElement('div');
    el.className = `toast ${type}${isPassiveEarnToast ? ' toast-passive' : ''}`;
    el.setAttribute('role', 'status');
    el.title = 'Left-click to dismiss · right-click to copy';
    const icon = document.createElement('i');
    icon.className = `fa-solid ${icons[type] || icons.info}`;
    el.appendChild(icon);
    // Text in its own span so it can be selected/copied cleanly.
    const span = document.createElement('span');
    span.className = 'toast-text';
    span.textContent = ` ${text}`;
    el.appendChild(span);
    c.appendChild(el);
    if (typeof _ovRaiseToasts === 'function') _ovRaiseToasts();

    let removed = false;
    const dismiss = () => {
        if (removed) return; removed = true;
        el.style.opacity = '0';
        el.style.transform = 'translate3d(0, -8px, 0) scale(0.98)';
        setTimeout(() => el.remove(), 220);
    };
    const baseTimeout = isPassiveEarnToast ? 1600 : (durations[type] || 2600);
    let timer = setTimeout(dismiss, baseTimeout);
    // Hovering pauses auto-dismiss so you can read / select / copy long error text.
    el.addEventListener('mouseenter', () => clearTimeout(timer));
    el.addEventListener('mouseleave', () => { clearTimeout(timer); timer = setTimeout(dismiss, 1200); });
    // Left-click dismisses — unless you're mid-selection inside the toast.
    el.addEventListener('click', () => {
        const sel = (window.getSelection && window.getSelection().toString()) || '';
        if (!sel) dismiss();
    });
    // Right-click copies the toast text to the clipboard (and keeps it up a moment).
    el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const flash = () => { el.classList.add('toast-copied'); clearTimeout(timer); timer = setTimeout(dismiss, 1400); };
        const fallback = () => {
            try {
                const ta = document.createElement('textarea');
                ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
                document.body.appendChild(ta); ta.select();
                document.execCommand('copy'); ta.remove();
            } catch { /* */ }
            flash();
        };
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).then(flash, fallback);
            } else fallback();
        } catch { fallback(); }
    });
}

/**
 * Copy words on every browser (12-11: copy buttons called navigator.clipboard bare, and did nothing where it is missing
 * or refused: an app's built-in browser, an older WebView, an embed without the permission). openvibe-shared's window.OVCompat
 * when the navbar has loaded it, else the Clipboard API, else the copy command. With `said`, a toast says what happened.
 * → Promise<boolean>
 */
function copyWords(text, said) {
    const s = text == null ? '' : String(text);
    const legacy = () => {
        try {
            const ta = document.createElement('textarea');
            ta.value = s; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
            document.body.appendChild(ta); ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            return !!ok;
        } catch { return false; }
    };
    let p;
    if (window.OVCompat && typeof window.OVCompat.copy === 'function') p = window.OVCompat.copy(s);
    else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext !== false) {
        p = navigator.clipboard.writeText(s).then(() => true, () => legacy());
    } else p = Promise.resolve(legacy());
    return p.then((ok) => {
        if (said && typeof toast === 'function') toast(ok ? said : 'Copy did not work in this browser: select it and copy it by hand', ok ? 'success' : 'error');
        return ok;
    });
}
// Expose app-level toast under a stable name so chat.js (loaded after this file)
// can delegate to it without triggering infinite recursion.
window._appToast = toast;

/* ── OpenVibeApp Popover ─────────────────────────────────────────── */
function toggleOpenVibeAppPopover() {
    const popover = document.getElementById('openvibeapp-popover');
    const link = document.querySelector('.promo-bar-link');
    if (!popover) return;
    const isOpen = popover.classList.toggle('open');
    if (link) link.classList.toggle('open', isOpen);
    if (isOpen) void loadOpenVibeAppMeta();
}
// Close popover when clicking outside
document.addEventListener('click', (e) => {
    const popover = document.getElementById('openvibeapp-popover');
    if (!popover || !popover.classList.contains('open')) return;
    if (e.target.closest('.openvibeapp-popover') || e.target.closest('.promo-bar-link')) return;
    popover.classList.remove('open');
    const link = document.querySelector('.promo-bar-link');
    if (link) link.classList.remove('open');
});

function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
}

function renderOpenVibeAppMeta(data) {
    if (!data) return;

    const version = data.displayVersion || data.packageVersion || 'Unknown';
    const latestRelease = data.latestRelease;
    const latestCommit = data.latestCommit || {};
    const repo = data.repo || {};

    setText('openvibeapp-version', version);
    setText('openvibeapp-meta-version', version);
    setText(
        'openvibeapp-meta-version-sub',
        latestRelease?.publishedAt
            ? `Released ${timeAgo(latestRelease.publishedAt)} · ${formatDateTime(latestRelease.publishedAt)}`
            : data.packageVersion
                ? `Package version on ${repo.defaultBranch || 'main'}`
                : 'No tagged release yet'
    );

    setText('openvibeapp-meta-commit', latestCommit.shortSha || 'Unknown');
    setText(
        'openvibeapp-meta-commit-sub',
        latestCommit.committedAt
            ? `Committed ${timeAgo(latestCommit.committedAt)} · ${formatDateTime(latestCommit.committedAt)}`
            : 'Latest commit time unavailable'
    );

    setText('openvibeapp-meta-pushed', repo.pushedAt ? timeAgo(repo.pushedAt) : 'Unknown');
    setText(
        'openvibeapp-meta-pushed-sub',
        repo.pushedAt ? formatDateTime(repo.pushedAt) : 'Repository push time unavailable'
    );

    setText('openvibeapp-meta-stars', Number(repo.stars || 0).toLocaleString());
    setText('openvibeapp-meta-stars-sub', `${Number(repo.forks || 0).toLocaleString()} forks · ${Number(repo.openIssues || 0).toLocaleString()} open issues`);
    setText('openvibeapp-commit-message', latestCommit.message || 'Latest commit message unavailable');

    const commitLink = document.getElementById('openvibeapp-commit-link');
    if (commitLink) commitLink.href = latestCommit.htmlUrl || repo.htmlUrl || 'https://github.com/OpenVibe.Live/OpenVibeApp';

    const ctaSub = document.getElementById('openvibeapp-cta-sub');
    if (ctaSub) {
        ctaSub.innerHTML = `<i class="fa-solid fa-code-branch"></i> Latest push ${esc(repo.pushedAt ? timeAgo(repo.pushedAt) : 'unknown')} &nbsp;·&nbsp; <i class="fa-solid fa-code-commit"></i> ${esc(latestCommit.shortSha || 'n/a')} &nbsp;·&nbsp; <i class="fa-solid fa-desktop"></i> <i class="fa-brands fa-linux"></i> <i class="fa-brands fa-apple"></i> Windows, Linux & macOS`;
    }
}

function renderOpenVibeAppMetaError(message = 'Unable to load OpenVibeApp GitHub data right now') {
    setText('openvibeapp-version', 'GitHub offline');
    setText('openvibeapp-meta-version', 'Unavailable');
    setText('openvibeapp-meta-version-sub', message);
    setText('openvibeapp-meta-commit', 'Unavailable');
    setText('openvibeapp-meta-commit-sub', 'Could not fetch latest commit');
    setText('openvibeapp-meta-pushed', 'Unavailable');
    setText('openvibeapp-meta-pushed-sub', 'Could not fetch repository activity');
    setText('openvibeapp-meta-stars', '—');
    setText('openvibeapp-meta-stars-sub', 'GitHub metadata unavailable');
    setText('openvibeapp-commit-message', message);
}

async function loadOpenVibeAppMeta(force = false) {
    if (!force && openvibeAppMetaData) {
        renderOpenVibeAppMeta(openvibeAppMetaData);
        return openvibeAppMetaData;
    }
    if (!force && openvibeAppMetaPromise) return openvibeAppMetaPromise;

    openvibeAppMetaPromise = api('/meta/openvibeapp')
        .then((data) => {
            openvibeAppMetaData = data;
            renderOpenVibeAppMeta(data);
            return data;
        })
        .catch((error) => {
            renderOpenVibeAppMetaError(error?.message || 'Failed to load latest OpenVibeApp GitHub info');
            throw error;
        })
        .finally(() => {
            openvibeAppMetaPromise = null;
        });

    return openvibeAppMetaPromise;
}

/* ── Modal ────────────────────────────────────────────────────── */
/**
 * An open dialog lives in the browser's top layer (the Popover API), above every z-index, iframe and overlay a page,
 * an embed or a browser extension can add, so nothing can sit over its buttons (12-20, the owner on the channel page's
 * Sign Up dialog: "I can click only at a certain edge of the button. Fix for any and all buttons"). The element keeps
 * its own look (style.css neutralises the browser's popover defaults); a browser without popovers keeps the z-index layer.
 */
function ovTopLayer(el, open) {
    if (!el || typeof el.showPopover !== 'function') return;
    if (!el.hasAttribute('popover')) el.setAttribute('popover', 'manual');
    try {
        const isOpen = el.matches(':popover-open');
        if (open && !isOpen) el.showPopover();
        else if (!open && isOpen) el.hidePopover();
    } catch { /* not in the document yet */ }
    _ovRaiseToasts();
}

/**
 * Each open and each close of the dialog is a new instance. A reply that waited on the network takes a token when it
 * asks and checks it before it touches the dialog or opens anything from it (12-21 review of #1674: a late balance reply
 * opened the Wallet after Donate had closed or been replaced, and overwrote a reopened Donate's newer balance).
 */
let _ovDialogSeq = 0;
/** The dialog open now, as a token (null when none is open). */
function ovDialogToken() {
    const o = document.getElementById('modal-overlay'), c = document.getElementById('modal-content');
    if (!o || !o.classList.contains('show')) return null;
    return { seq: _ovDialogSeq, first: c ? c.firstElementChild : null };
}
/** Is the dialog that gave this token still the one open (not closed, reopened or replaced)? */
function ovDialogIsCurrent(t) {
    const o = document.getElementById('modal-overlay'), c = document.getElementById('modal-content');
    if (!t || !o || !c || !o.classList.contains('show') || t.seq !== _ovDialogSeq) return false;
    return t.first ? t.first.parentNode === c : !c.firstElementChild;
}

/** Is a dialog in the top layer now? */
function _ovTopOpen() {
    try { return !!document.querySelector('#modal-overlay:popover-open, [data-ov-top]:popover-open:not(#toast-container)'); } catch { return false; }
}

/** Toasts (a payment's error, a saved note) stay above an open dialog: their box joins the top layer after it. */
function _ovRaiseToasts() {
    const t = document.getElementById('toast-container');
    if (!t || typeof t.showPopover !== 'function') return;
    try {
        if (!_ovTopOpen()) { if (t.matches(':popover-open')) t.hidePopover(); t.classList.remove('ov-toast-through'); return; }
        if (!t.hasAttribute('popover')) { t.setAttribute('popover', 'manual'); t.setAttribute('data-ov-top', ''); }
        if (t.matches(':popover-open')) t.hidePopover();
        t.style.top = ''; t.style.bottom = '';
        t.showPopover();   // shown again = on top of what opened since
        // Over a layer opened from the dialog (the Buy Vibes wallet) a toast never covers that layer's controls (12-20
        // review: the zero-balance toast sat over the wallet's Close): it moves into the free space above or below the
        // layer, lets clicks through, and when there is no room it waits under the layer, as before this change.
        const layers = [...document.querySelectorAll('[data-ov-top]:popover-open:not(#toast-container)')];
        t.classList.toggle('ov-toast-through', layers.length > 0);
        // 12-22: over the dialog's own card they move too, or stay in sight and let taps through.
        const o = layers[layers.length - 1] || document.querySelector('#modal-overlay:popover-open .modal');
        if (o && t.children.length) {
            const r = o.getBoundingClientRect(), b = t.getBoundingClientRect();
            if (layers.length || (b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top)) {
                if (r.top >= b.height + 16) t.style.top = '8px';
                else if (innerHeight - r.bottom >= b.height + 16) { t.style.top = 'auto'; t.style.bottom = '8px'; }
                else if (layers.length) t.hidePopover();
                else t.classList.add('ov-toast-through');
            }
        }
    } catch { /* no top layer */ }
}

// 12-20 review of #1674: every way a dialog opens takes it into the top layer (Subscribe, Redeem, API Token and Chat tools
// add .show to #modal-overlay themselves). 12-21 review: above it go only the dialog's own surfaces, the ones its code
// opens through ovOverDialog (the Donate dialog's Wallet); a layer that appears by itself while a dialog is up (an embed's,
// an extension's, a banner, a robot's window) stays below it, so nothing can rise over Sign Up's button and take its
// clicks. The reward icon picker puts itself in the top layer and needs nothing here. 12-21 review on cfd201fb: a surface
// is the one its opener's own call made (never one of the same shape that another caller had pending), and it lives and
// dies with the dialog instance that asked for it: one that arrives after that dialog closed, was replaced or reopened, or
// that is still up when that happens, is closed (dismiss) and never keeps or takes focus from the dialog open now.
(function ovTopLayerWatch() {
    if (typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
    const kids = new Map();   // body children a claim added → { back: where focus returns in the dialog, token: its dialog, claim }
    let claims = [];          // ovOverDialog calls whose surface has not arrived yet (kept after their dialog ends, to close it)
    const dialog = () => document.getElementById('modal-overlay');
    const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const isLayer = (n) => {
        if (!n || n.nodeType !== 1 || n.parentNode !== document.body || n.id === 'toast-container' || n.id === 'modal-overlay') return false;
        if (/^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(n.tagName) || typeof n.showPopover !== 'function') return false;
        const cs = getComputedStyle(n);
        return cs.position === 'fixed' && parseInt(cs.zIndex, 10) >= 1000 && cs.display !== 'none' && cs.visibility !== 'hidden';
    };
    // A claimed surface is lifted once it is a fixed layer: when added, when its class or style changes, when a
    // stylesheet loads (the first Wallet arrives before its CSS), and on short timers.
    const consider = (n) => {
        if (!kids.has(n) || !n.isConnected || !_ovTopOpen() || (n.hasAttribute('popover') && !n.hasAttribute('data-ov-top'))) return;
        // only over the dialog instance that opened it: never over a Donate reopened since, or the Sign Up that replaced it
        if (!n.matches(':popover-open') && !ovDialogIsCurrent(kids.get(n).token)) return;
        if (!isLayer(n)) return;
        if (!n.hasAttribute('popover')) { n.setAttribute('popover', 'manual'); n.setAttribute('data-ov-top', ''); }
        try { if (!n.matches(':popover-open')) { n.showPopover(); _ovRaiseToasts(); } } catch { /* */ }
        // lifted (a cold Wallet only once its stylesheet is in), it takes the keyboard from whatever took it meanwhile:
        // another Wallet mounted after it, under the dialog (12-21 review on f2cd69d8)
        const a = document.activeElement;
        if (upNow() === n && !n.contains(a) && (behind(a) || inside(a))) intoSurface(n);
        // the layer may still be sliding in: place the toasts again once it has settled
        setTimeout(_ovRaiseToasts, 250); setTimeout(_ovRaiseToasts, 800);
    };
    const recheck = () => kids.forEach((_, n) => consider(n));
    // Focus that lands behind the open dialog (on the page under its scrim) while one of its surfaces is up or closing
    // goes back into the dialog: the Wallet's Close and Escape give it to the button that opened the Wallet, and at zero
    // balance that was the page's Donate button, behind the dialog (12-21 review).
    const inside = (el) => { const d = dialog(); return !!(d && el && d.contains(el)); };
    const topLayered = (el) => { try { return !!el.closest(':popover-open, dialog[open]'); } catch { return false; } };
    const behind = (el) => !el || el === document.body || el === document.documentElement
        || (!inside(el) && !el.closest('#toast-container') && ![...kids.keys()].some((k) => k.isConnected && k.contains(el)) && !topLayered(el));
    const firstIn = () => {
        const d = dialog(); if (!d) return null;
        const card = d.querySelector('.modal') || d;
        const f = card.querySelector(FOCUSABLE);
        if (f) return f;
        if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1');
        return card;
    };
    const backInto = (back) => {
        const to = back && back.isConnected && inside(back) ? back : firstIn();
        if (to && document.activeElement !== to) { try { to.focus({ preventScroll: true }); } catch { /* */ } }
    };
    const lastBack = () => { let b = null; kids.forEach((v) => { if (v.back && ovDialogIsCurrent(v.token)) b = v.back; }); return b; };
    // 12-21 review on f2cd69d8: the dialog's surface that is up now (the newest one of the dialog open now that is in the
    // top layer, not closing). Another Wallet can still be on the page under the dialog (the #vibes link's, mounted before
    // or after Donate's): while Donate's is up, the keyboard is Donate's Wallet's, whichever of the two arrived last.
    const upNow = () => {
        let up = null;
        kids.forEach((v, n) => {
            if (!n.isConnected || n.classList.contains('ovw-scrim') || n.classList.contains('is-out') || !ovDialogIsCurrent(v.token)) return;
            try { if (n.matches(':popover-open, dialog[open]')) up = n; } catch { /* */ }
        });
        return up;
    };
    const intoSurface = (up) => {
        const v = kids.get(up);
        const to = v && v.last && v.last.isConnected && up.contains(v.last) ? v.last : (up.querySelector(FOCUSABLE) || up);
        if (to && document.activeElement !== to) { try { to.focus({ preventScroll: true }); } catch { /* */ } }
    };
    // The dialog a claim was made for is gone (closed, replaced, reopened): its surfaces leave the top layer at once and
    // its opener closes them; focus left in one of them (or behind the dialog) goes into the dialog open now.
    const dismiss = (stale, nodes) => {
        nodes.forEach((n) => { try { if (n.matches(':popover-open')) n.hidePopover(); } catch { /* */ } });
        stale.forEach((c) => { try { if (typeof c.dismiss === 'function') c.dismiss(); } catch { /* */ } });
        _ovRaiseToasts();
        const a = document.activeElement;
        if (_ovTopOpen() && (behind(a) || nodes.some((n) => n.contains(a)))) backInto(null);
    };
    /**
     * Open a surface for the open dialog (the Donate dialog's Wallet): what open() adds to the page and isSurface(node)
     * says is that surface (the window and its scrim that this very call made: 12-21 reviews, neither a layer that turned
     * up while a cold Wallet loaded nor a Wallet another caller had pending) joins the top layer above the dialog, and
     * focus comes back to `from` (an element in the dialog; else what has focus in it, else its first control) when that
     * surface closes. Focus moves there first, so the surface's own return lands in the dialog too. The claim belongs to
     * this dialog instance: a surface that arrives after it closed, was reopened or replaced, or is still up when that
     * happens, is taken out of the top layer and closed with dismiss(). With no dialog in the top layer, or no isSurface,
     * it just calls open().
     */
    function ovOverDialog(open, from, isSurface, dismissSurface) {
        if (!_ovTopOpen() || typeof isSurface !== 'function') return open();
        const a = document.activeElement;
        const back = from && inside(from) ? from : (a && a !== document.body && inside(a) ? a : firstIn());
        if (back && document.activeElement !== back) { try { back.focus({ preventScroll: true }); } catch { /* */ } }
        const claim = { back, open: true, isSurface, dismiss: dismissSurface, token: ovDialogToken() };
        const end = () => { claim.open = false; claims = claims.filter((c) => c !== claim); };
        claims.push(claim);
        // it ends when the call settles (a Wallet that never comes: sign-in gone, offline) or its surface arrives; no timer,
        // so a slow Wallet still opens above its Donate (isSurface only ever says yes to this call's own window)
        let r;
        try { r = open(); } catch (e) { end(); throw e; }
        Promise.resolve(r).then(end, end);
        return r;
    }
    window.ovOverDialog = ovOverDialog;
    const start = () => {
        const modal = dialog();
        if (modal) new MutationObserver(() => {
            const open = modal.classList.contains('show');
            if (!open) _ovDialogSeq++;   // its surfaces are closed by the sweep below, its pending claims when they arrive
            ovTopLayer(modal, open);
        }).observe(modal, { attributes: true, attributeFilter: ['class'] });
        const watch = new MutationObserver((records) => {
            const got = new Set(), stale = new Set(), staleNodes = [];
            for (const r of records) {
                if (r.type === 'childList') {
                    // a surface over the dialog closed: toasts take clicks again, and focus is in the dialog, not behind it
                    const gone = [...r.removedNodes].filter((n) => kids.has(n));
                    if (gone.length) {
                        const back = kids.get(gone[gone.length - 1]).back;
                        gone.forEach((n) => kids.delete(n));
                        _ovRaiseToasts();
                        if (_ovTopOpen() && behind(document.activeElement)) backInto(back);
                    }
                    claims = claims.filter((c) => c.open);
                    if (!claims.length) continue;
                    for (const n of r.addedNodes) {
                        if (n.nodeType !== 1 || n.parentNode !== document.body || n.id === 'toast-container') continue;
                        // the newest claim whose opener says this node is its surface; anything else stays where it is
                        let claim = null;
                        for (let i = claims.length - 1; i >= 0 && !claim; i--) {
                            try { if (claims[i].isSurface(n)) claim = claims[i]; } catch { /* */ }
                        }
                        if (!claim) continue;
                        got.add(claim);
                        // its dialog is gone: never lifted over (or focused away from) the one open now, and closed
                        if (!_ovTopOpen() || !ovDialogIsCurrent(claim.token)) { stale.add(claim); staleNodes.push(n); continue; }
                        // where focus is in it now (the window puts it on its first control as it mounts): where it returns
                        const a = document.activeElement;
                        kids.set(n, { back: claim.back, token: claim.token, claim, last: a && n.contains(a) ? a : null });
                        consider(n);
                        for (const ms of [60, 250, 800, 2000, 5000]) setTimeout(() => consider(n), ms);
                    }
                } else if (kids.has(r.target)) consider(r.target);
            }
            // a surface is a child of the body: only its own class, style and hidden are watched, not every change on the
            // page (12-28: the player's clock and bar woke this once a second)
            kids.forEach((_, n) => { if (!n._ovTopWatched) { n._ovTopWatched = true; watch.observe(n, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] }); } });
            // one opener, one surface: the claim ends with the batch that brought it (the shared window adds its scrim and
            // its card together), so a second window of the same kind that turns up later is not taken for it
            got.forEach((c) => { c.open = false; });
            if (got.size) claims = claims.filter((c) => c.open);
            // a surface still up whose dialog closed, was replaced or was reopened goes with it (each claim closed once)
            kids.forEach((v, n) => { if (!ovDialogIsCurrent(v.token)) { kids.delete(n); stale.add(v.claim); staleNodes.push(n); } });
            if (stale.size) dismiss(stale, staleNodes);
        });
        watch.observe(document.body, { childList: true });
        // and the dialog itself: its class (closeModal, an opener that drops .show) and its content (showModal's next
        // dialog) end the instance its surfaces belong to, so the sweep above runs then too (12-28 review on 3b5678cc:
        // a Wallet still up when a Donate in flight succeeded and closed the dialog stayed in the top layer)
        if (modal) {
            watch.observe(modal, { attributes: true, attributeFilter: ['class'] });
            const content = document.getElementById('modal-content');
            if (content) watch.observe(content, { childList: true });
        }
        document.addEventListener('focusin', (e) => {
            if (!kids.size || !_ovTopOpen()) return;
            const up = upNow();
            if (up) {
                if (up.contains(e.target)) { kids.get(up).last = e.target; return; }
                // focus that lands under the surface that is up (a Wallet mounted after it, the dialog, the page) goes back
                // into that surface, where it was
                if (behind(e.target) || inside(e.target)) intoSurface(up);
                return;
            }
            if (behind(e.target)) backInto(lastBack());
        }, true);
        // Escape closes the surface that is up, not the window the shared window's stack has last (12-21 review on
        // f2cd69d8: with another Wallet mounted after Donate's, Escape closed that hidden one and left Donate's up).
        // Before every other listener (window, capture), as the surface's own Close does it.
        window.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || e.defaultPrevented || !kids.size || !_ovTopOpen()) return;
            const up = upNow();
            const v = up && kids.get(up);
            if (!v || !v.claim || typeof v.claim.dismiss !== 'function') return;
            // a modal <dialog> (ov-wallet.js's own, where the window cannot load) is not the window stack's: the browser
            // gives Escape to the topmost modal dialog, the one that is visible and holds the keyboard. Taking it here
            // closed Donate's Wallet while another opened after it was the one on top (12-22 review on 8327841d)
            if (up.tagName === 'DIALOG') return;
            e.preventDefault(); e.stopPropagation();
            try { v.claim.dismiss(); } catch { /* */ }
        }, true);
        // a stylesheet that arrives later (the wallet's own CSS) can turn a claimed surface into a layer
        document.addEventListener('load', (e) => { if (e.target && e.target.tagName === 'LINK' && kids.size) recheck(); }, true);
    };
    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
const MONEY_MODALS = new Set(['donate', 'cashout', 'add-reward']);
function showModal(id) {
    // Vibes, tips and channel rewards live in features.json → money, which most pages never load: fetch it first.
    if (MONEY_MODALS.has(id) && typeof openvibeBucksDonateModal !== 'function' && window.ov && ov.load) {
        ov.load('money').then(() => showModal(id)).catch(() => { if (typeof toast === 'function') toast('That could not load. Check your connection and try again.', 'error'); });
        return;
    }
    const overlay = document.getElementById('modal-overlay');
    const content = document.getElementById('modal-content');
    const templates = {
        login: `
            <h3><i class="fa-solid fa-right-to-bracket"></i> Sign In</h3>
            <p style="color:var(--text-muted);margin-bottom:16px">Sign in with your OpenVibe account to continue.</p>
            <a href="/api/auth/sso/login" class="btn btn-lg" style="width:100%;display:flex;align-items:center;justify-content:center;gap:8px;background:linear-gradient(135deg,var(--accent),#6d28d9);color:#fff;text-decoration:none;border:none;cursor:pointer">
                <i class="fa-solid fa-network-wired"></i> Sign in with OpenVibe
            </a>
            <p style="text-align:center;margin-top:12px;font-size:12px;color:var(--text-muted)">Don't have an account? One will be created when you sign in.</p>`,
        register: `
            <h3><i class="fa-solid fa-user-plus"></i> Sign Up</h3>
            <p style="color:var(--text-muted);margin-bottom:16px">Create your account on the OpenVibe.</p>
            <a href="/api/auth/sso/login" class="btn btn-lg" style="width:100%;display:flex;align-items:center;justify-content:center;gap:8px;background:linear-gradient(135deg,var(--accent),#6d28d9);color:#fff;text-decoration:none;border:none;cursor:pointer">
                <i class="fa-solid fa-network-wired"></i> Sign in with OpenVibe
            </a>
            <p style="text-align:center;margin-top:12px;font-size:12px;color:var(--text-muted)">Registration is handled on openvibe.network</p>`,
        donate: () => openvibeBucksDonateModal(),
        cashout: () => openvibeBucksCashoutModal(),
        'stream-key': streamKeyModal(),
        'add-goal': addGoalModal(),
        'add-reward': () => addRewardModal(),
        'create-managed-stream': createManagedStreamModal,
    };
    content.innerHTML = typeof templates[id] === 'function' ? templates[id]() : (templates[id] || `<p>Unknown modal: ${id}</p>`);
    _ovDialogSeq++;   // a new dialog instance: replies the one before asked for are not this one's
    // An icon field (the reward editor's) becomes openvibe-shared's icon picker where the page loaded it.
    if (window.OVIconPicker) window.OVIconPicker.enhance(content);
    overlay.classList.add('show');
    ovTopLayer(overlay, true);
    if (id === 'donate' && typeof _loadDonateGoals === 'function') _loadDonateGoals();
    // Balance-first donate flow + the streamer's direct-PowerChat option.
    if (id === 'donate' && typeof _initDonateModal === 'function') _initDonateModal();
    if (id === 'cashout' && typeof _initCashoutModal === 'function') _initCashoutModal();
}

// Defined here once. dashboard.js used to carry a second, fuller copy that silently replaced this one
// because it loaded later — so the site's modals were closing through the dashboard's version.
function closeModal() {
    const overlay = document.getElementById('modal-overlay');
    _ovDialogSeq++;
    if (overlay) { overlay.classList.remove('show'); ovTopLayer(overlay, false); }
    // The clone-preset modal toggles style.display rather than the .show class.
    const cloneModal = document.getElementById('clone-preset-config-modal');
    if (cloneModal) cloneModal.style.display = 'none';
}

// Escapes quotes as well as < > &. The previous version used the textContent/innerHTML trick,
// which leaves " and ' untouched — safe in text, but these helpers are also interpolated into
// attribute values, where an unescaped quote ends the attribute and starts a new one.
function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}


/* ── Auth ──────────────────────────────────────────────────────── */
// Local login/register removed — all auth goes through OpenVibe SSO
function doLogin() { window.location.href = '/api/auth/sso/login'; }
function doRegister() { window.location.href = '/api/auth/sso/login'; }

// Session hint: 'account' after a successful sign-in (silent SSO may re-sign you in when the
// site token lapses), 'guest' after an explicit logout / "browse as an anon" (never re-sign in).
function _setSsoHint(v) { try { localStorage.setItem('ov_sso_hint', v); } catch { /* */ } }
// Peer tabs only need to know that a cookie change committed, not who signed in.
function _signalLiveSessionChange() {
    try { localStorage.setItem('ov_live_session_epoch', crypto.randomUUID()); } catch { /* storage unavailable */ }
}
function _ssoHint() {
    // The cookie is set by the server on sign-in/sign-out (and by the network's sign-in-everywhere
    // chain, which never runs this page's JS); localStorage is the page-side copy.
    const m = document.cookie.match(/(?:^|;\s*)ov_sso_hint=([^;]*)/);
    if (m && m[1]) return m[1];
    try { return localStorage.getItem('ov_sso_hint') || ''; } catch { return ''; }
}

// ── Cross-site history (openvibe.network) ────────────────────
// What the signed-in account watches/opens here shows up in its network-wide History and the
// "Recently used" rows of the shared navbar on every other site. Recorded after the route
// rendered and its title settled; never for guests, and only for the pages worth remembering.
const _HISTORY_PAGES = { channel: 'stream', 'paste-viewer': 'paste', pastes: null, rundown: 'page' };
let _historyTimer = null;
function _recordHistory(pageId) {
    const type = _HISTORY_PAGES[pageId];
    if (!type) return;
    clearTimeout(_historyTimer);
    _historyTimer = setTimeout(() => {
        const tok = (document.cookie.match(/(?:^|;\s*)ov_token=([^;]*)/) || [])[1] || localStorage.getItem('ov_token');
        if (!tok || !currentUser) return;
        // A channel is remembered as the channel, not as the section its scroll bar last named (ask 285).
        const url = type === 'stream' ? `${location.origin}${location.pathname}` : location.href;
        const entry = { type, title: document.title.replace(/\s*[-–|]\s*OpenVibe\.Live\s*$/i, ''), url };
        const send = () => { try { window.OpenVibeHistory.record(entry, { token: decodeURIComponent(tok) }); } catch { /* */ } };
        if (window.OpenVibeHistory) return send();
        if (document.getElementById('ov-history-loader')) return;
        const sc = document.createElement('script'); sc.id = 'ov-history-loader'; sc.async = true; sc.src = (window.ov && ov.url) ? ov.url('/shared/history.js') : '/shared/history.js'; sc.onload = send;
        document.head.appendChild(sc);
    }, 1800);
}
/** This page was opened from another OpenVibe site (its referrer is first-party, and not Live itself). */
function _fromOpenVibe() {
    try { const r = new URL(document.referrer); return r.protocol === 'https:' && r.hostname !== location.hostname && /(^|\.)(openvibe\.[a-z]+|open\.shoes|openre\.stream)$/.test(r.hostname); } catch { return false; }
}
/** Try to sign back in through openvibe.network without a chooser — once per tab session. */
function _trySilentSso(force) {
    if (currentUser || _ssoHint() === 'guest' || /bot|crawl|spider|headless/i.test(navigator.userAgent)) return false;
    // A reason to think there is a session: the quiet check said yes (force), Live signed them in before, or they came
    // from another OpenVibe site. Otherwise no redirect (a newcomer from a search engine).
    if (!force && _ssoHint() !== 'account' && !_fromOpenVibe()) return false;
    if (/[?&]sso=none\b/.test(location.search)) return false;
    try { if (sessionStorage.getItem('ov_silent_sso')) return false; sessionStorage.setItem('ov_silent_sso', '1'); } catch { return false; }
    if (location.pathname.startsWith('/banned') || location.pathname.startsWith('/api/')) return false;
    // Come back to this exact page once the network has answered.
    location.replace('/api/auth/sso/login?silent=1&next=' + encodeURIComponent(location.pathname + location.search + location.hash));
    return true;
}
let _ssoClientPromise = null;
function _loadSsoClient() {
    if (window.OpenVibeSSO) return Promise.resolve(window.OpenVibeSSO);
    if (_ssoClientPromise) return _ssoClientPromise;
    _ssoClientPromise = new Promise((resolve) => {
        const sc = document.createElement('script'); sc.async = true; sc.src = (window.ov && ov.url) ? ov.url('/shared/sso-client.js') : '/shared/sso-client.js';
        sc.onload = () => resolve(window.OpenVibeSSO || null); sc.onerror = () => resolve(null);
        document.head.appendChild(sc);
    });
    return _ssoClientPromise;
}
/** Signed in here: links to the other OpenVibe sites carry the session along (shared sso-client.js). */
function _enableHandoff() {
    _loadSsoClient().then((sso) => { try { sso && sso.handoffLinks({ signedIn: !!currentUser }); } catch { /* */ } });
}
// Network's session must be read in a top-level navigation: an iframe cannot see it when
// third-party cookies are blocked. The existing SDK OAuth route uses prompt=none.
/**
 * Signed in to the network but not here. The top-level round trip (/api/auth/sso/login?silent=1 → Network prompt=none)
 * sees Network's session even where third-party cookies are blocked (phones), but costs a redirect, so it runs when there
 * is a reason to think the person has one: Live signed them in before ('account'), or they came from another OpenVibe
 * site (the referrer). A newcomer from anywhere else keeps the quiet iframe check and FedCM: no redirect on a first visit.
 */
function _checkNetworkSession() {
    if (_ssoHint() === 'account' || _fromOpenVibe()) return _trySilentSso();
    return _quietNetworkCheck();
}
/** A guest with no hint and no OpenVibe referrer: ask openvibe.network from a hidden iframe (a yes signs in; FedCM asks the browser otherwise). */
function _quietNetworkCheck() {
    if (_ssoHint() === 'guest' || /bot|crawl|spider|headless/i.test(navigator.userAgent)) return;
    try {
        const last = +sessionStorage.getItem('ov_sso_check_at') || 0;
        if (Date.now() - last < 10 * 60 * 1000) return;
        sessionStorage.setItem('ov_sso_check_at', String(Date.now()));
    } catch { return; }
    const base = (window.OV_NETWORK_URL || 'https://openvibe.network').replace(/\/$/, '');
    let frame = null, timer = null;
    const done = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); try { frame?.remove(); } catch { /* */ } };
    const onMsg = (e) => {
        if (e.origin !== base || !e.data || e.data.type !== 'ov-sso') return;
        done();
        if (currentUser) return;
        if (e.data.signedIn) { _trySilentSso(true); return; }
        // Not visible from an iframe (guest, or the browser keeps third-party cookies away):
        // let the browser itself ask the network — FedCM is a no-op for guests.
        _loadSsoClient().then(async (sso) => {
            if (!sso || !sso.fedcmAvailable() || currentUser) return;
            const r = await sso.fedcm({ apiBase: base, fedcmLogin: '/api/auth/fedcm', mediation: 'optional' });
            if (r && r.ok) {
                try { sessionStorage.removeItem('ov_silent_sso'); } catch { /* */ }
                _setSsoHint('account');
                _signalLiveSessionChange();
                location.reload();
            }
        });
    };
    window.addEventListener('message', onMsg);
    frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true'); frame.tabIndex = -1;
    frame.style.cssText = 'position:absolute;width:0;height:0;border:0;opacity:0;pointer-events:none';
    frame.src = `${base}/sso/check?origin=${encodeURIComponent(location.origin)}`;
    (document.body || document.documentElement).appendChild(frame);
    timer = setTimeout(done, 4000);
}
/** Switch account: OpenVibe.Network's chooser (every account this browser holds), back here as the one chosen. Nothing
 *  is signed out first, so closing the chooser keeps this session. */
function switchAccount() {
    _setSsoHint('account');
    location.href = '/api/auth/sso/login?prompt=select_account&next=' + encodeURIComponent(location.pathname + location.search);
}
/** "Browse as an anon": signed out here only — openvibe.network still remembers you, so "Sign in" is one tap. */
function browseAsGuest() { logout(); try { toast('Browsing as an anon — Sign in brings you straight back.', 'info'); } catch { /* */ } }
function logout() {
    _setSsoHint('guest');
    try { window.OpenVibeSSO && window.OpenVibeSSO.preventSilent(); } catch { /* */ }
    // The small player's video in this tab (Shared's mini.js, plan 216) goes too: the navbar's own sign-out forgets it,
    // but on Live the navbar hands sign-out to this function instead.
    try { if (window.OpenVibeMini) window.OpenVibeMini.close(); } catch { /* */ }
    try { sessionStorage.removeItem('ov-mini'); } catch { /* */ }
    // Clear server-side cookies via API
    fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
        .then(res => { if (res.ok) _signalLiveSessionChange(); }).catch(() => {});
    // Clear the legacy cookie before storage removals notify other Live tabs.
    document.cookie = 'token=;Max-Age=0;path=/';
    document.cookie = 'ov_token=;Max-Age=0;path=/';
    localStorage.removeItem('token');
    localStorage.removeItem('ov_token');
    // Chat's copies of the rooms (chat.js 'ovchat:v1:<who>:<room>'), a moderator's held lines among them, go too:
    // the next person at this browser could read them in devtools. Read again from Chat after sign-in.
    try {
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith('ovchat:v1:')) keys.push(k); }
        keys.forEach((k) => localStorage.removeItem(k));
    } catch { /* storage refused: nothing kept to clear */ }
    currentUser = null;
    onAuthChange();
    if (typeof destroyCall === 'function') destroyCall();
    // Clear notification bell
    if (window.OpenVibeNotifications) OpenVibeNotifications.setToken(null);
    const bellMount = document.getElementById('openvibe-bell-mount');
    if (bellMount) bellMount.innerHTML = '';
    if (['dashboard', 'admin', 'broadcast', 'settings'].includes(currentPage)) navigate('/');
    toast('Logged out', 'info');
}

async function loadUser() {
    let tok = localStorage.getItem('token');
    if (!tok) {
        // No token in localStorage — try refreshing from the httpOnly cookie. A browser last seen as
        // a guest doesn't hold the page for that round trip (it answers 401 for nearly everyone):
        // the page routes now, and if a session does turn up the normal auth-change path signs in.
        if (_ssoHint() !== 'account') {
            tryRefreshToken().then(async (ok) => {
                if (!ok || !localStorage.getItem('token')) { _checkNetworkSession(); return; }
                await loadUser();
                if (currentUser) onAuthChange();
            }).catch(() => { _checkNetworkSession(); });
            return;
        }
        const refreshed = await tryRefreshToken();
        if (!refreshed) { _trySilentSso(); return; }
        tok = localStorage.getItem('token');
    }
    // If token is already expired, proactively refresh before making the API call
    // (avoids a wasted 401 round-trip)
    if (tok && _isTokenExpiringSoon()) {
        await tryRefreshToken();
    }
    try {
        const data = await api('/auth/me');
        currentUser = mergeUserWithCapabilities(data.user || data, data.capabilities);
        _setSsoHint('account');
    } catch (err) {
        // Banned account: the server refuses with 403 — show the ban screen instead of the site.
        if (err && err.status === 403 && /banned/i.test(String(err.message || ''))) {
            if (!location.pathname.startsWith('/banned')) location.replace('/banned');
            return;
        }
        // If still 401 after auto-refresh attempt in api(), give up here — but let the network
        // sign us back in silently if it still has a session for this browser.
        localStorage.removeItem('token');
        localStorage.removeItem('ov_token');
        _trySilentSso();
    }
}
// Back from a silent sign-in that found no network session: stay a guest, tidy the URL.
try { if (new URLSearchParams(location.search).get('sso') === 'none') { _setSsoHint('guest'); history.replaceState(null, '', location.pathname); } } catch { /* */ }

function onAuthChange() {
    if (currentUser) _enableHandoff(); else if (window.OpenVibeSSO) { try { window.OpenVibeSSO.handoffLinks({ signedIn: false }); } catch { /* */ } }
    // The navbar is the network's shared component; tell it who is here (js/ov-navbar-live.js).
    if (window.LiveNav) window.LiveNav.sync(currentUser || null);
    _planTokenRefresh();   // the navbar's token stays live from here on
    // The navbar's wallet chips (Shared 4.170+). Sign-in must never stop here, whatever navbar a page has.
    if (currentUser && window.OpenVibeNavbar && typeof window.OpenVibeNavbar.refreshWallet === 'function') window.OpenVibeNavbar.refreshWallet();
    if (window.LiveStaffCloneNotice) {
        window.LiveStaffCloneNotice.sync(currentUser?.id);
    } else if (currentUser && window.ov?.loadScript) {
        Promise.resolve(window.ov.loadScript('/js/staff-clone-notice.js'))
            .then(() => window.LiveStaffCloneNotice?.sync(currentUser?.id)).catch(() => {});
    }
    // Older notification links point at a Live DM route. Keep the reader here in the Dock.
    if (currentUser && new URLSearchParams(location.search).has('dm')) {
        const params = new URLSearchParams(location.search);
        params.delete('dm');
        history.replaceState(history.state, '', location.pathname + (params.size ? `?${params}` : '') + location.hash);
        window.OpenVibeNavbar?.openDock('chats');
    }

    try {
        window.dispatchEvent(new CustomEvent('openvibe-auth-changed', {
            detail: {
                user: currentUser || null,
                token: localStorage.getItem('token') || null,
            },
        }));
    } catch {}
}


// The viewer's per-streamer CHANNEL POINTS (shown in the in-chat button + rewards
// panel), for the streamer they're currently watching. Not the navbar (that's the
// global OpenCoins wallet).
let _navPointsStreamerId = null;
async function updateChannelPointsNav(streamerId) {
    _navPointsStreamerId = (streamerId && (!currentUser || String(streamerId) !== String(currentUser.id))) ? streamerId : null;
    // A guest has no points to show, and the API answers 401 (a console error on every channel, VOD and clip page).
    if (!_navPointsStreamerId || !currentUser) return;
    try {
        const d = await api(`/coins/channel-balance?streamerId=${_navPointsStreamerId}`);
        const bal = (d.balance || 0).toLocaleString();
        document.querySelectorAll('.rewards-coin-balance').forEach(x => { x.textContent = bal; });
    } catch { /* silent */ }
}
function openChannelRewards() {
    if (typeof toggleRewardsPanel === 'function') toggleRewardsPanel();
    else if (window.ov && ov.load) ov.load('money').then(() => { if (typeof toggleRewardsPanel === 'function') toggleRewardsPanel(); }).catch(() => {});
}

function isModifiedLinkClick(event) {
    return !!(event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey));
}

/**
 * Insert cards into a rail, and let appended ones arrive rather than appear.
 *
 * "Load more" used to splice eight cards into the DOM in one frame: the list jumped and there was
 * no visual link between pressing the button and the new rows. Only the new children are
 * staggered — re-animating what was already on screen would read as a full page repaint. The
 * class is stripped afterwards so it cannot affect a later re-render, and that cleanup runs on a
 * timer rather than on animationend, so an element whose animation never started (off-screen,
 * display:none) is still returned to normal.
 */
/**
 * Clear transient overlays that a route change has orphaned.
 *
 * Guides, spotlights and confirm sheets are all "this page, right now" UI. Each one is supposed to
 * clean up after itself, and each one has at least one exit that skips its own teardown — closing
 * a guide from a link inside it, navigating away from a spotlight, a confirm sheet whose caller
 * threw. The ones that matter are position:fixed with pointer-events:auto: they keep absorbing
 * taps over whatever they cover, which reads to the reader as "this button is dead". This is the
 * backstop, not the fix — the modules still clean up their own.
 */
function ovClearStrandedOverlays() {
    try { if (window.OVGuide && typeof OVGuide.closeSpotlight === 'function') OVGuide.closeSpotlight(); } catch { /* */ }
    try { if (window.OVGuide && OVGuide.state && OVGuide.state.open) OVGuide.close(false); } catch { /* */ }
    for (const sel of ['.ovg-spot', '.bc-ws-confirm-overlay', '.bg-guide']) {
        document.querySelectorAll(sel).forEach(el => { try { el.remove(); } catch { /* */ } });
    }
    // The scroll lock outliving its modal is the other way a page goes dead.
    try { if (!document.querySelector('.ovg-root.is-open')) document.body.classList.remove('ovg-lock'); } catch { /* */ }
}

/**
 * The view count on a thumbnail.
 *
 * Was a bare eye glyph and a raw integer on a flat black box. Now a frosted pill with tabular
 * figures and a compact count, so 12400 reads as 12.4K instead of widening the badge past the
 * corner of the card.
 */
function ovViewsBadge(n) {
    // Unknown (no count yet, or Media unavailable) draws no badge: never a zero dressed as a real count.
    if (n == null || n === '' || !Number.isFinite(Number(n))) return '';
    const v = Math.max(0, Number(n));
    // Thresholds are set just below the round number, not at it: 999,999 rounds to 1000 in the
    // K branch and would render "1000K".
    const label = v >= 999500 ? (v / 1000000).toFixed(v >= 9999500 ? 0 : 1).replace(/\.0$/, '') + 'M'
        : v >= 999.5 ? (v / 1000).toFixed(v >= 9999.5 ? 0 : 1).replace(/\.0$/, '') + 'K'
        : String(v);
    return `<span class="stream-card-viewers" title="${ovNumber(v)} view${v === 1 ? '' : 's'}"><i class="fa-solid fa-eye"></i><b>${label}</b></span>`;
}

// Views (Task 14, 12-16): a card's public number prefers Media's new counts.views, keeping view_count as the
// fallback; never reads counts.real. ovViewAttr() gives a VOD/clip card its data-ov-view ref for impressions.
function cardViews(it) {
    const c = it && it.counts;
    if (c && c.views != null && Number.isFinite(Number(c.views))) return Math.max(0, Number(c.views));
    return it && it.view_count != null && Number.isFinite(Number(it.view_count)) ? Math.max(0, Number(it.view_count)) : null;
}
/** Whether this browser asked sites not to track it (Global Privacy Control or Do Not Track). */
function ovViewsOptedOut() {
    try {
        const nav = typeof navigator !== 'undefined' ? navigator : null;
        return !!nav && (nav.globalPrivacyControl === true || nav.doNotTrack === '1');
    } catch { return false; }
}
function ovViewAttr(kind, id) {
    // GPC/DNT: leave the card unlinked from the view store so no impression or preview session is sent.
    try {
        const nav = typeof navigator !== 'undefined' ? navigator : null;
        if (nav && (nav.globalPrivacyControl === true || nav.doNotTrack === '1')) return '';
    } catch { /* */ }
    const n = String(id == null ? '' : id);
    // A paste is OpenVibe.Community's, named by its slug (its server/views/refs.js), so both sites add to one number.
    if (kind === 'paste') return /^[\w-]{1,120}$/.test(n) ? ` data-ov-view="community:paste:${n}"` : '';
    if (!/^\d{1,15}$/.test(n)) return '';
    if (kind === 'clip' || kind === 'vod') return ` data-ov-view="media:${kind}:${n}"`;
    if (kind === 'stream') return ` data-ov-view="live:stream:${n}"`;
    return '';
}
/** A paste card's ref: only a public paste is counted (a private one is its owner's alone). */
function pasteViewAttr(p) { return p && (!p.visibility || p.visibility === 'public') ? ovViewAttr('paste', p.slug) : ''; }
/** A place for the number of an AI moment whose own opaque ref the server explicitly supplied.
 * This is display only: do not turn a displayed count into permission to record an impression. */
function ovMomentCountPlace(item) {
    if (!item || item.counted !== true || item.nsfw === true) return null;
    const ref = typeof item.view_ref === 'string' ? item.view_ref : '';
    if (!/^live:moment:[A-Za-z0-9_-]{24}$/.test(ref)) return null;
    const span = document.createElement('span');
    span.setAttribute('data-ov-view-count', ref);
    return span;
}
// Like Rundown, don't arm a kept card until it comes into sight. Only Shared measures
// the impression. A stale response, an opted-out browser or a withdrawn pick counts nothing.
const ovWatchMoment = (() => {
    const cards = new Map();
    const seen = new WeakSet();
    let io, timer;
    function clear(card, c) {
        clearTimeout(c.timer);
        c.pending = false;
        if (c.live && Date.now() - c.live >= 1000) seen.add(card);
        c.since = c.live = 0;
        c.arm = null;
        card.removeAttribute('data-ov-view');
        c.draw(null);
    }
    function forget(card) {
        const c = cards.get(card);
        if (!c) return;
        cards.delete(card);
        io.unobserve(card);
        clear(card, c);
    }
    async function ask() {
        timer = null;
        const batch = [...cards].filter(([, c]) => c.pending === true);
        const token = {};
        for (const [, c] of batch) c.pending = token;
        for (let i = 0; i < batch.length; i += 12) {
            const group = batch.slice(i, i + 12).filter(([, c]) => c.pending === token);
            if (!group.length) continue;
            let items = [];
            try {
                const result = await api('/content/moments/views/check', { method: 'POST',
                    body: { keys: group.map(([, c]) => c.key) }, signal: AbortSignal.timeout(5000) });
                if (Array.isArray(result.items)) items = result.items;
            } catch { /* no current answer */ }
            for (const [card, c] of group) {
                if (cards.get(card) !== c || c.pending !== token) continue;
                c.pending = false;
                if (!card.isConnected || document.hidden || card.hidden || ovViewsOptedOut()) continue;
                const item = items.find(x => x && x.key === c.key);
                if (!ovMomentCountPlace(item)) continue;
                c.draw(item);
                if (!seen.has(card)) {
                    const arm = c.arm = {};
                    c.since = Date.now();
                    card.setAttribute('data-ov-view', item.view_ref);
                    // Shared counts once after one second in sight. Don't leave a marker on a parked page, but on a cold
                    // visit the navbar only fetches ov-views.js once this marker is there: its second starts then, so ours does too.
                    // whenOpenVibeViews stops looking after 12 s (80 x 150 ms): a Shared that never came leaves no marker either.
                    c.timer = setTimeout(() => {
                        if (cards.get(card) === c && c.arm === arm && !c.live) { c.arm = null; card.removeAttribute('data-ov-view'); }
                    }, 12050);
                    whenOpenVibeViews(() => {
                        if (cards.get(card) !== c || c.arm !== arm) return;
                        clearTimeout(c.timer);
                        c.live = Date.now();
                        c.timer = setTimeout(() => {
                            seen.add(card);
                            card.removeAttribute('data-ov-view');
                        }, 1500);
                    });
                }
            }
        }
    }
    function init() {
        io = new IntersectionObserver(entries => {
            for (const { target, intersectionRatio, isIntersecting } of entries) {
                const c = cards.get(target);
                if (!c) continue;
                if (!isIntersecting || intersectionRatio < .5 || document.hidden) clear(target, c);
                else if (!c.since && !c.pending) {
                    c.pending = true;
                    if (!timer) timer = setTimeout(ask, 0);
                }
            }
        }, { threshold: .5 });
        document.addEventListener('visibilitychange', () => {
            for (const [el, c] of cards) {
                if (document.hidden) clear(el, c);
                else { io.unobserve(el); io.observe(el); }
            }
        });
        new MutationObserver(records => {
            if (records.some(r => r.removedNodes.length)) for (const el of cards.keys()) if (!el.isConnected) forget(el);
        }).observe(document.body, { childList: true, subtree: true });
    }
    return (card, key, draw) => {
        if (typeof IntersectionObserver !== 'function' || typeof MutationObserver !== 'function') return;
        if (!key || ovViewsOptedOut()) return forget(card);
        if (cards.get(card)?.key === key) return;
        if (cards.has(card)) { forget(card); seen.delete(card); }
        if (!io) init();
        cards.set(card, { key, draw, since: 0, live: 0, arm: null, pending: false });
        io.observe(card);
    };
})();

// OpenVibeViews arrives with openvibe-shared 4.457.0: the shared navbar loads ov-views.js by itself for a page
// with a [data-ov-view] element. Code that needs it waits for the script (and does nothing before the pin has it).
function whenOpenVibeViews(fn, tries) {
    if (typeof fn !== 'function') return;
    if (window.OpenVibeViews) { try { fn(window.OpenVibeViews); } catch (e) { /* counting is optional */ } return; }
    const left = tries == null ? 80 : tries;
    if (left <= 0) return;
    setTimeout(function () { whenOpenVibeViews(fn, left - 1); }, 150);
}

function handleLinkClick(event, urlPath, replace = false) {
    if (isModifiedLinkClick(event)) return true;
    if (isOffSite(urlPath)) return true;   // the link's own href leaves Live
    event?.preventDefault?.();
    navigate(urlPath, replace);
    return false;
}

// Shared rows can appear on any page, before or after its feature loads. Let their
// own drag handler cancel a click first; normal same-site links use Live's router.
function appRowLinkClick(e) {
    if (e.defaultPrevented) return;
    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || !a.closest('.ov-app-row') || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
    const href = a.getAttribute('href');
    if (!/^\/(?![/\\])/.test(href)) return;
    handleLinkClick(e, href);
}
document.addEventListener('click', appRowLinkClick);

// Go Live nav button — always visible. Logged in → the broadcast workspace;
// logged out → prompt to sign up ("begin your streaming journey").
function goLiveNav(event) {
    if (isModifiedLinkClick(event)) return true;
    event?.preventDefault?.();
    if (currentUser) navigate('/broadcast');
    else if (typeof showModal === 'function') showModal('register');
    return false;
}
// Dashboard (Go Live sub-menu). Logged out → sign-up prompt.
function dashNav(event) {
    if (isModifiedLinkClick(event)) return true;
    event?.preventDefault?.();
    if (currentUser) navigate('/dashboard');
    else if (typeof showModal === 'function') showModal('register');
    return false;
}

/* ── SPA Router (URL-based) ───────────────────────────────────── */
/**
 * Everything that must stop when we leave a route, by a link (navigate()) or by Back and Forward
 * (popstate → routeFromURL()), which used to leave the chat socket, coin heartbeat and polls running.
 */
function teardownRoute(nextPath) {
    // A new route generation: anything the previous route registered through ov.scope() is
    // released, and loaders still awaiting data for it see they are stale.
    if (window.ov) ov.nextRoute();
    ovClearStrandedOverlays();
    if (typeof destroyPlayer === 'function') {
        // A live picture follows the viewer into the mini player instead of dying with the page
        // (the owner's rule, 2026-10-31). Every other case tears the player down as before.
        const kept = typeof window.OVMiniPlayer !== 'undefined' && window.OVMiniPlayer.keepAlive(nextPath);
        if (!kept) destroyPlayer();
    }
    if (typeof destroyChat === 'function') destroyChat();
    if (typeof stopCoinHeartbeat === 'function') stopCoinHeartbeat();
    if (typeof updateChannelPointsNav === 'function') updateChannelPointsNav(null);
    if (typeof stopHomeRefresh === 'function') stopHomeRefresh();
    if (typeof stopStreamStatusPoll === 'function') stopStreamStatusPoll();
    clearInterval(uptimeInterval);
    if (typeof startUptime === 'function') startUptime(null);   // and the clock stops listening for the player's wake

    if (window._liveVodPollTimer) {
        clearInterval(window._liveVodPollTimer);
        window._liveVodPollTimer = null;
        window._liveVodIsLive = false;
    }
    if (window._globalAiPollTimer) {
        clearInterval(window._globalAiPollTimer);
        window._globalAiPollTimer = null;
    }

    // Loops other modules own. Each is optional — a module that isn't loaded simply isn't stopped.
    const stop = (fn) => { try { if (typeof window[fn] === 'function') window[fn](); } catch { /* */ } };
    try { currentStreamId = null; } catch { /* */ }
    // Channel strays that kept fetching or cycling off-route.
    stop('stopGoalWidget');
    stop('_stopOfflineCycler');
    stop('_stopCaptions');
    if (typeof _channelPastesTimer !== 'undefined' && _channelPastesTimer) { clearInterval(_channelPastesTimer); _channelPastesTimer = null; }
    if (typeof _goalCycleTimer !== 'undefined' && _goalCycleTimer) { clearInterval(_goalCycleTimer); _goalCycleTimer = null; }
    stop('stopAiViewerActivity');
    stop('stopPlayerStatsPoll');
    stop('stopAgentStreamPage');
    stop('stopRundownPage');   // a hidden Rundown page is not open: its episode's view clock stops (rundown.js)
    // The broadcast desk's polls only matter while you are on it. Leaving them running elsewhere
    // costs roughly a request a second for the rest of the session.
    const goingToBroadcast = typeof nextPath === 'string' && nextPath.startsWith('/broadcast');
    if (!goingToBroadcast) {
        stop('stopRtmpStatusPoll');
        stop('stopRtmpPreview');
        stop('stopRestreamStatusPolling');
        stop('_stopMediaPipPoll');
    }
}

/**
 * A tab open across a deploy runs old code on new API data (10-20: an old router put a VOD's openvibe.video link under
 * Live's address, "Page not found"). Back in view or on a route change, at most every 5 min, it asks for the current
 * client release (server/web/assets.js); when it differs, the next link is a full load, once per release, never mid
 * broadcast or call.
 */
const _ovRelease = { loaded: null, stale: null, checkedAt: Date.now() };
try { _ovRelease.loaded = JSON.parse(document.getElementById('ov-assets').textContent).release || null; } catch { /* */ }
function ovCheckRelease() {
    if (!_ovRelease.loaded || _ovRelease.stale || document.visibilityState === 'hidden' || Date.now() - _ovRelease.checkedAt < 3e5) return;
    _ovRelease.checkedAt = Date.now();
    fetch('/api/client-release', { cache: 'no-store' }).then((r) => r.json()).then(({ release }) => {
        let tried = null;
        try { tried = sessionStorage.getItem('ov-release-load'); } catch { /* */ }
        if (release && release !== _ovRelease.loaded && release !== tried) _ovRelease.stale = release;
    }).catch(() => {});
}
document.addEventListener('visibilitychange', ovCheckRelease);
window.addEventListener('pageshow', (e) => { if (e.persisted) ovCheckRelease(); });
function _ovHoldsMedia() {
    try { if ([...broadcastState.streams.values()].some((s) => s.localStream || s.signalingWs || s.vodUploading)) return true; } catch { /* */ }
    try { if (window.OVMiniPlayer && window.OVMiniPlayer.isMini()) return true; } catch { /* */ }
    try { return !!(callState.joined || callState.connecting); } catch { return false; }
}

/** A URL that leaves Live (an OpenVibe.Video watch page, another OpenVibe site): the browser goes there, not the SPA. */
const isOffSite = (url) => /^https?:\/\//i.test(String(url || '')) && !String(url).startsWith(`${location.origin}/`);

/**
 * The studio shows its address as /@name/studio, not /broadcast (the owner, 2026-10-28: streamers copied the address
 * bar to share their stream, and /broadcast opened nobody's). Copied and shared, it opens the channel for everyone
 * else; for its owner, a reload or a phone bringing the tab back opens the studio again. A slot's own path
 * (/broadcast/<slot>) stays as it is.
 */
function showStudioAddress() {
    if (location.pathname !== '/broadcast' || !currentUser || !currentUser.username) return;
    try { history.replaceState(history.state, '', `/@${encodeURIComponent(currentUser.username)}/studio${location.search}${location.hash}`); } catch { /* the address stays /broadcast */ }
}

/** A full address on Live itself (the shared navbar's "My channel" is https://openvibe.live/@name) as its path. */
function sameSitePath(url) {
    if (!/^https?:\/\//i.test(String(url || ''))) return url;
    try { const u = new URL(url); return u.origin === location.origin ? `${u.pathname}${u.search}${u.hash}` : url; } catch { return url; }
}

// The navbar's OpenVibe mark draws its ring round while one of Live's own page moves loads, at the pace this browser
// learned for them, and closes it when the route has rendered (ov-mark.js, OVMark.navStart/navEnd). A route that
// renders without whenRouteReady closes it after the move's own turn of the event loop; none waits past 8 s.
let _ovNavSeq = 0, _ovNavOn = 0, _ovNavWaiting = false;
function _ovNavStart() {
    const me = _ovNavOn = ++_ovNavSeq;
    _ovNavWaiting = false;
    try { window.OVMark && window.OVMark.navStart('app'); } catch { /* */ }
    setTimeout(() => { if (_ovNavOn === me && !_ovNavWaiting) _ovNavEnd(); }, 0);
    setTimeout(() => { if (_ovNavOn === me) _ovNavEnd(); }, 8000);
}
function _ovNavEnd() { if (!_ovNavOn) return; _ovNavOn = 0; _ovNavWaiting = false; try { window.OVMark && window.OVMark.navEnd('app'); } catch { /* */ } }

// A floating card carried here from another OpenVibe site (Shared overlay.js) that frames Live's own channel embed is
// not reopened on a channel page: the page plays the channel itself, and one stream never plays twice.
window.OVOverlayHere = (card) => {
    try { return new URL(card.src).origin === location.origin && /^\/embed\//.test(new URL(card.src).pathname) && /^\/(?:@|stream)/.test(location.pathname); } catch { return false; }
};

function navigate(urlPath, replace = false) {
    if (isOffSite(urlPath)) { if (replace) location.replace(urlPath); else location.href = urlPath; return; }
    urlPath = sameSitePath(urlPath);
    if (_ovRelease.stale && !_ovHoldsMedia()) {
        const to = urlPath.startsWith('/') ? urlPath : `/${urlPath}`;
        try { sessionStorage.setItem('ov-release-load', _ovRelease.stale); } catch { /* */ }
        if (replace) location.replace(to); else location.assign(to);
        return;
    }
    teardownRoute(urlPath);
    _ovNavStart();

    // Normalize path
    if (!urlPath.startsWith('/')) urlPath = '/' + urlPath;

    // Push to browser history
    if (replace) {
        history.replaceState(null, '', urlPath);
    } else {
        history.pushState(null, '', urlPath);
    }

    routeFromURL();
    ovCheckRelease();
}

const DEFAULT_PAGE_TITLE = 'OpenVibe.Live — Open-Source Live Streaming, Community Run';
/** Set the browser tab title to the content being viewed (stream/VOD/clip/paste). */
function setPageTitle(name) {
    document.title = name ? `${String(name).slice(0, 90)} · OpenVibe.Live` : DEFAULT_PAGE_TITLE;
}
window.setPageTitle = setPageTitle;

/**
 * Run a route's renderer once the route's features (public/features.json) are loaded — and only if
 * the visitor is still on that route. Without the generation check, a slow first load of the
 * broadcast bundle could finish after the visitor had moved on and start the desk's polls and
 * preview on whatever page they were now reading.
 */
/**
 * One site-wide indicator for live connections that are recovering.
 *
 * A restart drops every WebSocket (socket activation only protects new HTTP connections), and until
 * now each module either said nothing or wrote its own lines. Modules report their state here; the
 * pill shows the worst current state, waits a moment before appearing so a quick reconnect never
 * flashes, and confirms recovery briefly.
 */
const _ovConn = { sources: new Map(), el: null, showTimer: 0, hideTimer: 0 };
function ovConnectionPill(state, source = 'app') {
    const rank = { offline: 3, updating: 2, reconnecting: 1, connected: 0 };
    if (state === 'connected') _ovConn.sources.delete(source); else _ovConn.sources.set(source, state);
    let worst = null;
    for (const st of _ovConn.sources.values()) if (!worst || rank[st] > rank[worst]) worst = st;
    if (!_ovConn.el) {
        _ovConn.el = document.createElement('div');
        _ovConn.el.className = 'ov-conn-pill';
        _ovConn.el.setAttribute('role', 'status');
        _ovConn.el.setAttribute('aria-live', 'polite');
        _ovConn.el.innerHTML = '<span class="ov-conn-dot" aria-hidden="true"></span><span class="ov-conn-text"></span>';
        document.body.appendChild(_ovConn.el);
    }
    const el = _ovConn.el, text = el.querySelector('.ov-conn-text');
    clearTimeout(_ovConn.showTimer); clearTimeout(_ovConn.hideTimer);
    if (worst) {
        const label = worst === 'offline' ? "You're offline" : worst === 'updating' ? 'OpenVibe is updating — back in a moment' : 'Reconnecting…';
        const show = () => { el.dataset.state = worst; text.textContent = label; el.classList.add('is-shown'); el.dataset.wasShown = '1'; };
        if (el.classList.contains('is-shown') || worst !== 'reconnecting') show();
        else _ovConn.showTimer = setTimeout(show, 1500);
    } else if (el.dataset.wasShown === '1') {
        el.dataset.state = 'connected'; text.textContent = 'Reconnected'; el.classList.add('is-shown');
        el.dataset.wasShown = '';
        _ovConn.hideTimer = setTimeout(() => el.classList.remove('is-shown'), 2200);
    } else {
        el.classList.remove('is-shown');
    }
}
window.ovConnectionPill = ovConnectionPill;

function whenRouteReady(pageId, render) {
    const gen = window.ov ? ov.gen() : 0;
    const path = location.pathname;
    const run = () => {
        if (window.ov && !ov.isCurrent(gen)) return;
        try { render(); _recordHistory(pageId); }
        catch (err) {
            console.error(`[route] ${path} failed to render:`, err);
            // A function the route's own script defines is missing (12-11, UI note #478: "loadHome is not defined"):
            // that script did not arrive (a dropped connection, a deploy in between), and the runtime counts a tag the
            // server sent as loaded even when it failed, so rendering again can never work. Try again reloads the
            // page, which fetches the script fresh.
            const missing = !!err && err.name === 'ReferenceError';
            if (window.ov) ov.showRouteError(`page-${pageId}`, err, missing ? () => location.reload() : () => whenRouteReady(pageId, render));
        }
        _ovNavEnd();
    };
    if (!window.ov) return run();
    if (_ovNavOn) _ovNavWaiting = true;
    ov.route(path).then(run, (err) => {
        if (!ov.isCurrent(gen)) return;
        _ovNavEnd();
        ov.showRouteError(`page-${pageId}`, err, () => whenRouteReady(pageId, render));
    });
}

/**
 * The Share button, exactly as the shared kit builds it (openvibe-shared 4.114.0 kit.share): the same quiet button
 * with the same share icon on every OpenVibe site. Live draws its pages in the browser, so this is the kit's markup.
 *
 *   url:      the page's own public address — the link that is shared
 *   title:    what the thing is called
 *   text:     a line sent with it (the thing's own summary)
 *   image:    a picture of it (a thumbnail), for the places that take one
 *   timeFrom: the player whose moment can be shared (a selector), so the sheet can offer "Start at …"
 */
function shareButtonHtml({ url = '', title = '', text = '', image = '', timeFrom = '' } = {}) {
    const attrs = ['data-ov-share-sheet'];
    if (title) attrs.push(`data-title="${esc(title)}"`);
    if (url) attrs.push(`data-url="${esc(url)}"`);
    if (text) attrs.push(`data-text="${esc(text)}"`);
    if (image) attrs.push(`data-image="${esc(image)}"`);
    if (timeFrom) attrs.push(`data-time-from="${esc(timeFrom)}"`);
    return `<button type="button" class="ovk-btn ovk-btn--quiet" ${attrs.join(' ')}><svg class="ovk-i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 20V9M7 14l5-5 5 5M5 4h14"/></svg><span>Share</span></button>`;
}

/**
 * A recording's or clip's page on openvibe.video (the shell's ov-video-base meta names the origin): videoHref('vod', 12),
 * videoHref('clip', 7), videoHref('vod', 12, 95) for a moment. Plain links: they leave Live, so no SPA navigation.
 */
function videoHref(kind, id, t = null) {
    const meta = document.querySelector('meta[name="ov-video-base"]');
    const base = (meta && meta.content) || 'https://openvibe.video';
    const at = t != null && Number(t) > 0 ? `?t=${Math.floor(Number(t))}` : '';
    return `${base}/${kind === 'clip' ? 'c' : 'v'}/${encodeURIComponent(String(id))}${at}`;
}

/** A paste's page on openvibe.community (the shell's ov-pastes-base meta names it). */
function pasteHref(slug) {
    const meta = document.querySelector('meta[name="ov-pastes-base"]');
    return `${meta ? meta.content : ''}/p/${encodeURIComponent(slug)}`;
}

/** Pastes live on openvibe.community. A signed-in user goes through its silent sign-in so they arrive
 *  signed in; guests go straight to the page. */
function _pasteHandOver(target) {
    const base = document.querySelector('meta[name="ov-pastes-base"]').content;
    const signedIn = /(?:^|;\s*)ov_sso_hint=account(?:;|$)/.test(document.cookie) || !!(typeof currentUser !== 'undefined' && currentUser);
    location.replace(signedIn ? `${base}/auth/login?silent=1&next=${encodeURIComponent(target)}` : base + target);
}

// The address the server answered for the document in this tab (routeFromURL: an unknown address is asked of it once).
let OV_DOC_PATH = window.location.pathname;
let OV_DOC_URL = window.location.pathname + window.location.search;
function routeFromURL() {
    // Remove the server-rendered SEO prerender block once the SPA takes over (it's crawlable
    // content for no-JS scrapers; JS clients render the real interactive page instead).
    try { document.getElementById('seo-prerender')?.remove(); } catch { /* */ }
    ovTvSync(); // ?tv=1 / ?tv=0 on an in-app move or Back turns TV mode on or off (plan 178)
    setPageTitle(null); // reset to default; per-route loaders set it once content loads
    const path = window.location.pathname;
    const segments = path.split('/').filter(Boolean);

    // Full teardown, not just the player. navigate() has already run this for in-app links; on a
    // Back/Forward press this is the only place it happens, and running it twice is harmless
    // because every stopper is idempotent.
    teardownRoute(path);

    // Hide all pages
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.nav-link').forEach(l => l.classList.remove('active'));

    window.scrollTo(0, 0);

    // Route matching
    if (segments.length === 0) {
        // Home: /
        showPage('home');
        whenRouteReady('home', () => loadHome());
    } else if ((segments[0] === 'vods' || segments[0] === 'clips') && /^\d{1,15}$/.test(segments[1] || '')) {
        // An item under the feed (/vods/6707: an old link's shape) is its page on OpenVibe.Video: the server sends it on.
        location.replace(`/${segments[0] === 'vods' ? 'vod' : 'clip'}/${segments[1]}${location.search}`);
        return;
    } else if (segments[0] === 'content' || segments[0] === 'vods' || segments[0] === 'clips') {
        // What people made (public/js/content-feed.js). /vods and /clips are it with a filter.
        showPage('content');
        const preset = segments[0] === 'content' ? null : segments[0];
        whenRouteReady('content', () => loadContentPage({ type: preset }));
    } else if (segments[0] === 'moments') {
        // What the AI made: auto-clips, AI moments, AI recaps.
        showPage('moments');
        whenRouteReady('moments', () => loadMomentsPage());
    } else if (segments[0] === 'search') {
        // Channels, VODs and clips through OpenVibe.Search (public/js/app-search.js).
        showPage('search');
        whenRouteReady('search', () => loadSearchPage());
    } else if (segments.length === 2 && segments[0] === 'u' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(segments[1])) {
        // A person's fixed address (notifications, copied channel links). A full load is sent on by the server
        // (server/auth/usernames.js); inside the app it is looked up here, so a tap costs no page load and no playing stream.
        openChannelBySubject(segments[1]);
    } else if ((segments[0] === 'vod' || segments[0] === 'clip') && segments[1]) {
        // Recordings and clips are watched on openvibe.video (the server 301s these paths too).
        const _t = parseFloat(new URLSearchParams(window.location.search).get('t'));
        location.replace(videoHref(segments[0], segments[1], Number.isFinite(_t) && _t > 0 ? _t : null));
        return;
    } else if (segments.length === 2 && segments[0] === 'to' && /^[A-Za-z0-9_]{3,24}$/.test(segments[1])) {
        // /to/<name>: a channel's link for sites that refuse an @ (server/web/page-status.js sends a full load on).
        navigate(`/@${segments[1]}`, true);
        return;
    } else if (segments[0] === 'dashboard') {
        showPage('dashboard');
        whenRouteReady('dashboard', () => { if (typeof loadDashboard === 'function') loadDashboard(); });
    } else if (segments[0] === 'settings') {
        // /settings was merged into the dashboard — redirect there.
        navigate('/dashboard', true);
        return;
    } else if (segments[0] === 'broadcast') {
        // Show the shell first so the route feels instant, then fill it once its bundle is in.
        showPage('broadcast');
        whenRouteReady('broadcast', () => { if (typeof loadBroadcastPage === 'function') loadBroadcastPage(); showStudioAddress(); });
    } else if (segments[0] === 'admin') {
        window.location.href = `${getOpenVibeToolsUrl()}/admin`;
        return;
    } else if (segments[0] === 'themes') {
        // Theme management moved to the central openvibe.network account app.
        window.location.href = 'https://openvibe.network/themes';
        return;
    } else if (segments[0] === 'chat') {
        showPage('chat');
        whenRouteReady('chat', () => loadChatPage());
    } else if (segments[0] === 'pastes') {
        // The Content feed's Pastes filter; ?edit=<slug> (from a paste's Edit button) opens the editor over it.
        showPage('content');
        const editSlug = new URLSearchParams(window.location.search).get('edit');
        whenRouteReady('content', () => loadContentPage({ type: 'pastes' }));
        if (editSlug) {
            Promise.all([api(`/pastes/${editSlug}`), ov.load('pastes')]).then(([data]) => {
                if (data.paste && typeof openNewPasteModal === 'function') openNewPasteModal({
                    title: data.paste.title,
                    content: data.paste.content,
                    language: data.paste.language,
                    visibility: data.paste.visibility,
                    slug: editSlug,
                });
            }).catch(() => {});
        }
    } else if (segments[0] === 'recap' && segments[1]) {
        // After-show report: /recap/:streamId
        showPage('recap');
        whenRouteReady('recap', () => { if (typeof loadRecapPage === 'function') loadRecapPage(segments[1]); });
    } else if (segments[0] === 'arena') {
        location.replace(location.pathname);   // the server sends it on to The Rundown
    } else if (segments[0] === 'rundown') {
        showPage('rundown');
        whenRouteReady('rundown', () => { if (typeof loadRundownPage === 'function') loadRundownPage(segments); });
    } else if (segments[0] === 'updates') {
        showPage('updates');
        whenRouteReady('updates', () => loadUpdatesPage());
    } else if (segments[0] === 'glossary') {
        showPage('glossary');
        whenRouteReady('glossary', () => { if (typeof loadGlossaryPage === 'function') loadGlossaryPage(); });
    } else if (segments[0] === 'dmca') {
        window.location.replace('/dmca');
        return;
    } else if (segments[0] === 'tos' || segments[0] === 'terms') {
        window.location.replace('/terms');
        return;
    } else if (segments[0] === 'privacy') {
        window.location.replace('/privacy');
        return;
    } else if (segments[0] === 'p' && segments[1] && document.querySelector('meta[name="ov-pastes-base"]')) {
        // Pastes live on openvibe.community now — hand the browser over (same slug, same URL shape).
        _pasteHandOver(`/p/${encodeURIComponent(segments[1])}${location.search}`);
        return;
    } else if (segments[0] === 'p' && segments[1]) {
        showPage('paste-viewer');
        whenRouteReady('paste-viewer', () => { if (typeof loadPasteViewer === 'function') loadPasteViewer(segments[1]); });
    } else if (segments[0] === 'documentation') {
        showPage('documentation');
        whenRouteReady('documentation', () => initDocsTabScroller());
    } else if (segments[0] === 'stream' && segments[1]) {
        // Legacy stream URL: /stream/:id
        showPage('stream');
        whenRouteReady('stream', () => openStream(segments[1]));
    } else if (segments.length === 2 && segments[0].startsWith('@') && segments[1] === 'studio') {
        // The studio's own address (showStudioAddress): its owner's studio, and the channel for anyone it was shared with.
        const username = normalizeChannelUsername(segments[0]);
        const mine = !!(currentUser && String(currentUser.username || '').toLowerCase() === username.toLowerCase());
        navigate(mine ? `/broadcast${location.search}` : `/@${username}`, true);
        return;
    } else if (segments.length === 3 && segments[0].startsWith('@') && segments[1] === 'agents' && segments[2]) {
        // An agent's own stream (Agent Streams S1): /@person/agents/<ags_id> (public/js/agent-stream.js).
        const username = normalizeChannelUsername(segments[0]);
        if (CHANNEL_USERNAME_RE.test(username)) {
            showPage('agent-stream');
            whenRouteReady('agent-stream', () => { if (typeof loadAgentStreamPage === 'function') loadAgentStreamPage(username, segments[2]); });
        } else {
            showNotFound();
        }
    } else if (segments.length >= 1 && segments[0].startsWith('@')) {
        // Channel page: /@username or /@username/:managedStreamIdOrSlug
        // Backward compat: /@username?stream=sessionId
        const username = normalizeChannelUsername(segments[0]);
        const here = `${path}${location.search}`;
        const list = segments.length === 1 && /^(?:videos|clips|clips-taken|pastes)$/.test(new URLSearchParams(location.search).get('section') || '')
            ? document.querySelector('#page-channel-list > [data-for]') || false : null;
        if (list && (list.getAttribute('data-for') === here || here === OV_DOC_URL)) {
            // A channel's videos, clips or pastes: the page the server drew for this address (server/seo/pages.js), its
            // features those of the address the server accepted (data-for: /@name?section=…), not of the one typed
            // (/@name/?section=… is the same page and matches the channel page's route).
            showPage('channel-list', list.getAttribute('data-for'));
            setPageTitle(list.querySelector('h1')?.textContent);
        } else if (list !== null && here !== OV_DOC_URL) {
            // Reached in the app (a link, Back to another one): a page load draws it.
            OV_DOC_URL = here; location.replace(`${here}${location.hash}`); return;
        } else if (CHANNEL_USERNAME_RE.test(username)) {
            showPage('channel');
            const managedStreamRef = segments[1] || null;
            const legacyStreamParam = new URLSearchParams(window.location.search).get('stream');
            whenRouteReady('channel', () => loadChannelPage(username, managedStreamRef, legacyStreamParam ? parseInt(legacyStreamParam, 10) : null));
        } else {
            showNotFound();
        }
    } else {
        // No such page here. Reached by an in-app move (a link, Back), the server has not seen this address: ask it
        // once, as a page load. It knows the pages that moved and the guessed ones (server/web/moved-pages.js: /feed,
        // /how-it-works, /videos …) and 301s there; anything else comes back as its 404 with this same shell, and this
        // tab then shows the page below; so does a tab that is broadcasting, in a call or playing the small player, which a
        // page load would cut off. The server's list of routes is server/web/page-status.js: keep the two in step.
        if (path !== OV_DOC_PATH && !_ovHoldsMedia()) { OV_DOC_PATH = path; location.replace(`${path}${location.search}${location.hash}`); return; }
        showNotFound();
    }
}

/** The page for an address no route knows (or a channel nobody has): say so, and offer the way back in. */
/** /u/usr_… opened inside the app: the channel under its current name, in the same history entry. */
async function openChannelBySubject(subject) {
    const at = location.pathname;
    let name = '', gone = false;
    try { name = (await api(`/streams/channel/by-subject/${subject}`))?.channel?.username || ''; } catch (e) { gone = !!e && e.status === 404; }
    if (location.pathname !== at) return;   // they went somewhere else while it was looked up
    if (normalizeChannelUsername(name)) return navigate(channelPath(name) + location.search + location.hash, true);
    showNotFound(gone || name ? { title: 'This channel is not here' } : { title: 'Could not open this channel', message: 'The channel did not load. Check your connection and try again.' });
}

function showNotFound({ title = 'Page not found', message = 'Nothing lives at this address. The link may be mistyped, or what it pointed to was removed or made private.' } = {}) {
    const el = document.getElementById('page-not-found');
    if (el) {
        const box = document.createElement('div');
        box.className = 'content-container';
        box.style.cssText = 'text-align:center;padding:12vh 16px;overflow-wrap:anywhere';   // a long @name wraps on a 320px phone
        const h1 = document.createElement('h1');
        h1.textContent = title;
        const p = document.createElement('p');
        p.className = 'page-subtitle';
        p.textContent = message;
        const links = document.createElement('p');
        links.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:20px';
        for (const [href, label, cls] of [['/', 'Home', 'btn btn-primary'], ['/content', 'Content', 'btn btn-outline'], ['/moments', 'AI Moments', 'btn btn-outline'], ['/chat', 'Chat', 'btn btn-outline']]) {
            const a = document.createElement('a');
            a.href = href; a.className = cls; a.textContent = label;
            a.addEventListener('click', (e) => handleLinkClick(e, href));
            links.appendChild(a);
        }
        box.append(h1, p, links);
        el.replaceChildren(box);
        // A bare /name is never a channel (no redirect, ever), but a typed one is offered the channel that exists.
        const bare = title === 'Page not found' && /^\/([A-Za-z0-9_]{3,24})\/?$/.exec(location.pathname);
        if (bare) {
            api(`/auth/user/${encodeURIComponent(bare[1])}`).then((d) => {
                const u = d && d.user;
                if (!u || !u.username || !box.isConnected) return;
                const href = `/@${u.username}`;
                const a = document.createElement('a');
                a.href = href; a.className = 'btn btn-primary'; a.textContent = `@${u.display_name || u.username}'s channel`;
                a.addEventListener('click', (e) => handleLinkClick(e, href));
                links.querySelectorAll('.btn-primary').forEach((b) => b.classList.replace('btn-primary', 'btn-outline'));
                links.prepend(a);
                p.textContent = `Channels live at OpenVibe.Live/@name. Looking for @${u.display_name || u.username}?`;
            }).catch(() => {});
        }
    }
    // A page that found out late (a channel nobody has) is still showing: only this one stays.
    document.querySelectorAll('.page.active').forEach((pg) => { if (pg !== el) pg.classList.remove('active'); });
    showPage('not-found');
    setPageTitle(title);
    if (el) upgradeNotFound(el, { title, message, bare: title === 'Page not found' ? ((/^\/([A-Za-z0-9_]{3,24})\/?$/.exec(location.pathname) || [])[1] || null) : null });
}

/**
 * The page that is not here, in OpenVibe's one design (12-13, the owner, of a "not found" page on a phone: "the button
 * styles are lame, need icons, and the overall layout and design for these kinda pages needs overhaul"): openvibe-shared's
 * kit.gone, loaded only when a page is missing (features.json notFound). The plain page above stays until it arrives and
 * if it cannot. Its ways on carry icons; a search of Live; the channel a bare /name meant and the channels live now as
 * things to open; a report link.
 */
function upgradeNotFound(el, { title, message, bare }) {
    if (!window.ov || typeof window.ov.load !== 'function') return;
    const path = location.pathname;
    const extra = [];
    const draw = () => {
        const K = window.OpenVibeKit;
        if (!K || typeof K.gone !== 'function' || !el.isConnected || location.pathname !== path) return;
        const box = document.createElement('div');
        box.className = 'content-container ov-not-found';
        box.innerHTML = K.gone({
            status: 404, title, text: message, icon: 'link-off',
            actions: [{ href: '/', label: 'Live now', icon: 'live' }, { href: '/content', label: 'Videos and clips', icon: 'video' }, { href: '/chat', label: 'Chat', icon: 'chat' }],
            search: { action: '/search', name: 'q', placeholder: 'Search streams, videos and people', label: 'Search OpenVibe.Live' },
            more: extra.length ? { title: 'Worth a look', items: extra.slice(0, 4) } : null,
            report: { href: `https://openvibe.help/tickets/new?${new URLSearchParams({ site: 'openvibe.live', page: location.href.slice(0, 500) })}` },
        });
        box.addEventListener('click', (e) => {
            const a = e.target && e.target.closest ? e.target.closest('a[href^="/"]') : null;
            if (a && box.contains(a)) handleLinkClick(e, a.getAttribute('href'));
        });
        el.replaceChildren(box);
    };
    const kit = window.ov.load('notFound');
    Promise.resolve(kit).then(draw).catch(() => {});
    const asks = [];
    if (bare) {
        asks.push(api(`/auth/user/${encodeURIComponent(bare)}`).then((d) => {
            const u = d && d.user;
            if (u && u.username) extra.unshift({ href: `/@${u.username}`, title: `@${u.display_name || u.username}'s channel`, meta: 'Channel', icon: 'user' });
        }).catch(() => {}));
    }
    asks.push(api('/streams').then((d) => {
        for (const st of ((d && d.streams) || []).slice(0, 3)) {
            const name = st && (st.username || (st.channel && st.channel.username));
            if (name) extra.push({ href: `/@${name}`, title: String(st.title || `@${name}`), meta: 'Live now', icon: 'live' });
        }
    }).catch(() => {}));
    Promise.all(asks).then(() => { if (extra.length) Promise.resolve(kit).then(draw).catch(() => {}); });
}

/* ═══════════════════════════════════════════════════════════════════════════
   Route-change motion: the brand mark, and the page itself.
   ═══════════════════════════════════════════════════════════════════════════ */

const _PAGE_LABELS = { broadcast: 'Go Live', recap: 'recap' };
function _pageLabel(page) { return _PAGE_LABELS[page] || String(page).replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()); }

/** `route`: the address whose features the page loads, when it is not this one's path (a section page's canonical address). */
function showPage(page, route = null) {
    const changed = currentPage !== page;
    currentPage = page;
    const el = document.getElementById(`page-${page}`);
    if (el) el.classList.add('active');
    // The mark and the page transition are both "you moved" signals, so they fire on a real
    // change only — re-rendering the page you are already on should not restart either.
    // A page move: the page stays hidden until its route's styles and code are in (never unstyled), with a progress
    // bar, a "Loading …" line if it takes a moment, and a fade-in (openvibe-shared web-runtime enter()).
    if (changed) { if (window.ov && ov.enter && el) ov.enter(el, ov.route(route || location.pathname), { label: el.dataset.title || _pageLabel(page) }); }
    // One event for modules that react to the visible page (voice mini bar, floating chat…), instead
    // of each attaching MutationObservers to every section's class attribute.
    try { document.dispatchEvent(new CustomEvent('ov:page', { detail: { page, changed } })); } catch { /* */ }

    // Nothing hides the footer or blocks scrolling any more; a page that once did has to undo it.
    const navbar = document.querySelector('.navbar');
    const footer = document.querySelector('.footer');
    if (navbar) navbar.style.display = '';
    if (footer) footer.style.display = '';
    document.body.style.overflow = '';

    // Highlight nav link
    const pageToNav = { home: 'home', content: 'content', moments: 'moments', search: 'search', broadcast: 'broadcast', dashboard: 'dashboard', admin: 'admin', chat: 'chat', 'paste-viewer': 'content', rundown: 'rundown' };
    const navPage = pageToNav[page];
    if (navPage) {
        const link = document.querySelector(`.nav-link[data-page="${navPage}"]`);
        if (link) link.classList.add('active');
    }
    if (window.LiveNav) window.LiveNav.setActive(navPage || null);
    // The wallet pill's channel-points context belongs to a channel page (Shared 4.212.0): no channel, no streamer.
    if (window.LiveNav && page !== 'channel') window.LiveNav.setStreamer(null);
    updateNavHeroTransparency();
}

// The home hero runs under the bar: body.ov-nav-overlay tells the shared navbar (openvibe-shared 2.15.0) to sit over it.
// The navbar keeps its own at-the-top state (.ovnav-top) on every render and scroll, so the bar is transparent over the
// hero at the very top and fades into its frosted look as you scroll — also right after a fresh load or a sign-in, when
// the bar renders after the route.
function updateNavHeroTransparency() {
    const homeActive = document.getElementById('page-home')?.classList.contains('active');
    document.body.classList.toggle('ov-nav-overlay', !!homeActive);
}

/* ── Channel Page (/:username) ────────────────────────────────── */
let currentChannelUsername = null; // is the current channel's user owner-rank?
let _activeChannelUserId = null;

// Small Newest/Oldest segmented control (shared markup). `setter` is a global fn name
// taking 'newest'|'oldest'.
function sortToggleHTML(sort, setter) {
    const cur = sort === 'oldest' ? 'oldest' : 'newest';
    return `<div class="sort-toggle" role="group" aria-label="Sort order">
        <span class="sort-toggle-label"><i class="fa-solid fa-arrow-down-short-wide"></i> Sort</span>
        <button type="button" class="sort-btn ${cur === 'newest' ? 'active' : ''}" onclick="${setter}('newest')">Newest</button>
        <button type="button" class="sort-btn ${cur === 'oldest' ? 'active' : ''}" onclick="${setter}('oldest')">Oldest</button>
    </div>`;
}

function renderVodsPagination(containerId, page, total, pageSize, setterName, itemLabel = 'videos', sortOpts = null) {
    const el = document.getElementById(containerId);
    if (!el) return;

    const totalItems = Math.max(0, Number(total) || 0);
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));

    // With a sort toggle we always render (so sorting stays available on a single page).
    if (totalPages <= 1 && !sortOpts) {
        el.style.display = 'none';
        el.innerHTML = '';
        return;
    }

    const start = totalItems ? ((page - 1) * pageSize) + 1 : 0;
    const end = Math.min(page * pageSize, totalItems);

    const sortHtml = sortOpts ? sortToggleHTML(sortOpts.sort, sortOpts.setter) : '';
    const pageHtml = totalPages > 1 ? `
        <button class="btn btn-small btn-outline" ${page <= 1 ? 'disabled' : ''} onclick="${setterName}(${page - 1})">
            <i class="fa-solid fa-chevron-left"></i> Prev
        </button>
        <span class="pastes-page-info">Showing ${start}-${end} of ${totalItems} ${itemLabel} • Page ${page}/${totalPages}</span>
        <button class="btn btn-small btn-outline" ${page >= totalPages ? 'disabled' : ''} onclick="${setterName}(${page + 1})">
            Next <i class="fa-solid fa-chevron-right"></i>
        </button>` : (sortOpts && totalItems ? `<span class="pastes-page-info">${totalItems} ${itemLabel}</span>` : '');

    el.style.display = '';
    el.innerHTML = sortHtml + pageHtml;
}

// Prettify a category/tag for display: capitalize words, upper-case known acronyms.
// e.g. "desktop" -> "Desktop", "irl" -> "IRL", "just chatting" -> "Just Chatting".
const _TAG_ACRONYMS = { irl: 'IRL', asmr: 'ASMR', diy: 'DIY', pvp: 'PvP', tts: 'TTS', nsfw: 'NSFW', vr: 'VR', ai: 'AI', fps: 'FPS', mmo: 'MMO', rpg: 'RPG' };
function _capTag(s) {
    if (!s) return s;
    return String(s).trim().split(/\s+/).map(w => {
        const lw = w.toLowerCase();
        if (_TAG_ACRONYMS[lw]) return _TAG_ACRONYMS[lw];
        return w.charAt(0).toUpperCase() + w.slice(1);
    }).join(' ');
}

// A category as a chip (12-12, the owner: "inferred … move that to a tooltip … IRL could be capitalized … add icons"):
// its icon and its name in its own case ("IRL", "Just Chatting"); one OpenVibe's AI inferred says so in the tooltip only.
const _CAT_ICON = {
    irl: 'fa-camera', 'in real life': 'fa-camera', 'just chatting': 'fa-comments', chatting: 'fa-comments', talk: 'fa-microphone', podcast: 'fa-microphone',
    gaming: 'fa-gamepad', games: 'fa-gamepad', game: 'fa-gamepad', music: 'fa-music', art: 'fa-palette', creative: 'fa-palette', drawing: 'fa-palette',
    coding: 'fa-code', programming: 'fa-code', development: 'fa-code', 'software and game development': 'fa-code', tech: 'fa-microchip', technology: 'fa-microchip',
    science: 'fa-flask', cooking: 'fa-utensils', food: 'fa-utensils', outdoors: 'fa-mountain-sun', hiking: 'fa-person-hiking', travel: 'fa-plane', nature: 'fa-leaf',
    asmr: 'fa-headphones', robot: 'fa-robot', robots: 'fa-robot', robotics: 'fa-robot', pets: 'fa-paw', animals: 'fa-paw', news: 'fa-newspaper', crypto: 'fa-coins',
    desktop: 'fa-desktop', mobile: 'fa-mobile-screen', browser: 'fa-globe', video: 'fa-video',
};
function _catIcon(cat) { return _CAT_ICON[String(cat || '').trim().toLowerCase()] || 'fa-hashtag'; }
function _catChipHtml(cat, inferred, cls) {
    if (!cat) return '';
    const title = inferred ? ' title="Category inferred by OpenVibe&#39;s AI from the stream"' : '';
    return `<span class="${cls} cat-chip"${title}><i class="fa-solid ${_catIcon(cat)}" aria-hidden="true"></i>${escapeHtml(_capTag(cat))}</span>`;
}

// Turn a UTC SQL timestamp ("YYYY-MM-DD HH:MM:SS") or ISO string into "x ago".
function _aiTimeAgo(ts) {
    if (!ts) return '';
    let s = String(ts);
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) s = s.replace(' ', 'T') + 'Z';
    try { return (typeof timeAgo === 'function') ? timeAgo(s) : new Date(s).toLocaleString(); }
    catch { return ''; }
}

// Per-user chat insight — "today vs all-time" read of a chatter. Opened from a
// username's context (chat, profile). Fetches on demand.
// Shared "today vs all-time" chat-insight modal. `opts`: { title, iconClass, subtitle,
// fetchUrl }. Used for both native users and bridged relay users.
async function _openChatInsightModal(opts) {
    document.getElementById('user-ai-modal-overlay')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'user-ai-modal-overlay';
    overlay.className = 'user-ai-modal-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
    overlay.innerHTML = `
        <div class="user-ai-modal">
            <div class="user-ai-modal-head">
                <h3><i class="fa-solid ${opts.iconClass || 'fa-user-tag'}"></i> ${esc(opts.title || 'User')}</h3>
                <span class="gai-badge"><i class="fa-solid fa-sparkles"></i> AI</span>
                <button class="uai-close" onclick="document.getElementById('user-ai-modal-overlay').remove()"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <div id="user-ai-modal-body"><div class="gai-empty">Loading insight…</div></div>
        </div>`;
    document.body.appendChild(overlay);

    let data = null;
    try { data = await api(opts.fetchUrl); } catch { /* */ }
    const body = document.getElementById('user-ai-modal-body');
    if (!body) return;
    const ins = data && data.insight;
    const st = data && data.streamer;
    const hasChat = !!(ins && (ins.overview_24h || ins.overview_alltime));
    const hasStreamer = !!(st && (st.overview || st.overview_short));
    if (!hasChat && !hasStreamer) {
        body.innerHTML = '<div class="gai-empty">No AI insight yet — this user hasn\'t chatted enough recently. The analysis builds up over time; check back soon.</div>';
        return;
    }

    let html = '';

    // Streamer section first — who they are as a streamer + recent on-stream context.
    // Styled to match the chat sections below. The timeline is truncated here and links out
    // to the streamer's full AI Timeline tab on their channel page.
    if (hasStreamer) {
        const uname = opts.username || opts.title || '';
        const MEM_PREVIEW = 3;
        const mems = (st.memories || []).slice(0, MEM_PREVIEW);
        const hasMore = (st.memories || []).length > MEM_PREVIEW || !!uname;
        const fullLink = uname
            ? `<a class="uai-tl-more" href="${channelPath(uname)}#ai-timeline" onclick="document.getElementById('user-ai-modal-overlay')?.remove(); return handleLinkClick(event, '${channelPath(uname)}#ai-timeline')"><i class="fa-solid fa-timeline"></i> View full AI timeline <i class="fa-solid fa-arrow-right" style="font-size:0.8em"></i></a>`
            : '';
        html += `<div class="uai-group-label"><i class="fa-solid fa-tower-broadcast"></i> As a streamer</div>`;
        html += `<p class="uai-sub uai-group-sub">Who they are as a streamer — from the AI analysis of their streams.</p>`;
        html += `
            ${_uaiCollapsible('Streamer overview', '<span class="uai-tag uai-tag-streamer">channel</span>', esc(st.overview || st.overview_short || ''), { icon: 'fa-sparkles' })}
            ${mems.length ? `<div class="uai-section">
                <h4><i class="fa-solid fa-timeline"></i> Recent stream moments</h4>
                <div class="gai-timeline">${mems.map(m => `
                    <div class="gai-tl-item">
                        <div class="gai-tl-when">${_aiTimeAgo(m.created_at)}</div>
                        <div class="gai-tl-detail">${esc(m.description || '')}</div>
                    </div>`).join('')}</div>
                ${hasMore ? fullLink : ''}
            </div>` : (fullLink ? `<div class="uai-section">${fullLink}</div>` : '')}`;
    }

    // Chat-behavior insight.
    if (hasChat) {
        const tl = (ins.timeline || []).slice().reverse();
        html += `<div class="uai-group-label"><i class="fa-solid fa-comments"></i> In chat</div>`;
        html += `<p class="uai-sub uai-group-sub">How they chat today vs. overall — from their public chat messages.</p>`;
        html += `
            ${_uaiCollapsible('Today', '<span class="uai-tag uai-tag-today">last 24h</span>', ins.has_24h ? esc(ins.overview_24h) : '<span class="gai-empty">' + esc(ins.overview_24h || 'Quiet in the last 24 hours.') + '</span>', { icon: 'fa-bolt' })}
            ${_uaiCollapsible('Overall', '<span class="uai-tag uai-tag-all">all-time</span>', esc(ins.overview_alltime || ''), { icon: 'fa-infinity' })}
            ${tl.length ? (() => {
                // Relay users have no channel page → expand the full timeline inline (lazy).
                // Everyone else links out to their channel's AI Timeline tab.
                const hasChannel = !!(opts.username || opts.title) && !opts.isRelay;
                const PREVIEW = opts.isRelay ? 5 : 3;
                const items = tl.map((t, i) => `
                    <div class="gai-tl-item${i >= PREVIEW ? ' uai-tl-item-hidden' : ''}">
                        <div class="gai-tl-when">${_aiTimeAgo(t.ts)}</div>
                        <div class="gai-tl-label">${esc(t.label || '')}</div>
                        ${t.detail ? `<div class="gai-tl-detail">${esc(t.detail)}</div>` : ''}
                    </div>`).join('');
                const footer = hasChannel
                    ? `<a class="uai-tl-more" href="${channelPath(opts.username || opts.title)}#ai-timeline" onclick="document.getElementById('user-ai-modal-overlay')?.remove(); return handleLinkClick(event, '${channelPath(opts.username || opts.title)}#ai-timeline')"><i class="fa-solid fa-timeline"></i> View full AI timeline <i class="fa-solid fa-arrow-right" style="font-size:0.8em"></i></a>`
                    : (tl.length > PREVIEW ? `<button type="button" class="uai-tl-more" onclick="_uaiRevealMore(this)"><i class="fa-solid fa-chevron-down"></i> Show ${tl.length - PREVIEW} more</button>` : '');
                return `<div class="uai-section">
                    <h4><i class="fa-solid fa-timeline"></i> Notable moments</h4>
                    <div class="gai-timeline">${items}</div>
                    ${footer}
                </div>`;
            })() : ''}
            <p class="uai-sub" style="margin:14px 0 0">${ins.updated_at ? 'Updated ' + _aiTimeAgo(ins.updated_at) : ''}${ins.message_count ? ' · ~' + ins.message_count + ' messages analyzed' : ''}</p>`;
    } else if (hasStreamer) {
        html += `<p class="uai-sub" style="margin:6px 0 0">No chat insight yet — this user hasn't chatted enough recently.</p>`;
    }

    body.innerHTML = html;
}

// Build a collapsible overview section (collapsed by default). The header toggles it open;
// a short preview of the text shows while collapsed so it's clear there's content to expand.
function _uaiCollapsible(title, tagHtml, bodyHtml, opts = {}) {
    const plain = String(bodyHtml || '').replace(/<[^>]*>/g, '').trim();
    const preview = plain.length > 90 ? plain.slice(0, 90).trimEnd() + '…' : plain;
    return `<div class="uai-section uai-collapsible">
        <h4 class="uai-collapse-toggle" onclick="_uaiToggleSection(this)" role="button" tabindex="0">
            <i class="fa-solid ${opts.icon || 'fa-sparkles'}"></i> ${title} ${tagHtml || ''}
            <i class="fa-solid fa-chevron-down uai-collapse-caret"></i>
        </h4>
        <div class="uai-collapse-preview">${esc(preview)}</div>
        <div class="uai-collapse-body"><div class="uai-body">${bodyHtml}</div></div>
    </div>`;
}
// Toggle a collapsible AI-insight section open/closed.
function _uaiToggleSection(h4) {
    const section = h4.closest('.uai-collapsible');
    if (section) section.classList.toggle('uai-open');
}
window._uaiToggleSection = _uaiToggleSection;

// Reveal the next batch of an inline (relay-user) timeline — lazy expansion in place.
function _uaiRevealMore(btn) {
    const section = btn.closest('.uai-section');
    const tl = section?.querySelector('.gai-timeline');
    if (!tl) return;
    let n = 0;
    for (const el of tl.querySelectorAll('.uai-tl-item-hidden')) { el.classList.remove('uai-tl-item-hidden'); if (++n >= 12) break; }
    const remaining = tl.querySelectorAll('.uai-tl-item-hidden').length;
    if (remaining > 0) btn.innerHTML = `<i class="fa-solid fa-chevron-down"></i> Show ${remaining} more`;
    else btn.remove();
}
window._uaiRevealMore = _uaiRevealMore;

async function openUserChatInsight(userId, username) {
    if (!userId) return;
    return _openChatInsightModal({ title: username || 'User', username: username || '', iconClass: 'fa-user-tag', fetchUrl: `/chat-ai/user/${userId}` });
}
window.openUserChatInsight = openUserChatInsight;

// Anonymous chatter insight — keyed by their stable anon_id ("anon<N>").
async function openAnonChatInsight(anonId) {
    if (!anonId) return;
    return _openChatInsightModal({
        title: anonId,
        iconClass: 'fa-user-secret',
        subtitle: 'Anon chatter — how they chat today vs. overall, from their public messages.',
        fetchUrl: `/chat/ai/anon/${encodeURIComponent(anonId)}`,
    });
}
window.openAnonChatInsight = openAnonChatInsight;

// Relay (external-platform) chatter insight.
async function openRelayUserChatInsight(platform, username, displayPlatform) {
    if (!platform || !username) return;
    const plat = (displayPlatform || platform);
    return _openChatInsightModal({
        title: `${username}`,
        iconClass: 'fa-link',
        isRelay: true, // no channel page → expand the timeline inline instead of linking out
        subtitle: `Bridged ${plat} chatter — how they chat today vs. overall, from their relayed messages.`,
        fetchUrl: `/chat/ai/relay/${encodeURIComponent(platform)}/${encodeURIComponent(username)}`,
    });
}
window.openRelayUserChatInsight = openRelayUserChatInsight;

/* ── Stream Status Polling — auto-detect online/offline ──────── */
let _streamPollTimer = null;  // 2 seconds
const STREAM_POLL_FAST_WINDOW = 90000;   // burst for 90s, then fall back
let _streamPollFastUntil = 0;
// Whether the currently-scheduled interval was armed at the fast cadence, so we
// only tear the timer down and rebuild it when the cadence actually needs to change.
let _streamPollFast = false;

/**
 * Open (or extend) the fast-poll burst window and re-arm the running poll at the
 * fast cadence right away, so the next check lands in ~2s instead of ~15s.
 */
function _accelerateStreamStatusPoll() {
    _streamPollFastUntil = Date.now() + STREAM_POLL_FAST_WINDOW;
    if (_streamPollTimer && !_streamPollFast && _streamPollRearm) {
        _streamPollRearm();
    }
}

// Set by whichever poll (live/offline) is currently armed; lets
// _accelerateStreamStatusPoll() rebuild the interval at the new cadence.
let _streamPollRearm = null;
function _fmtCount(n) { n = Number(n) || 0; return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k' : String(n); }

// ── Donation goal widget (top of chat, live + offline) ───────
let _goalWidget = { userId: null, goals: [], timer: null };
function renderGoalWidget() {
    const goals = _goalWidget.goals || [];
    document.querySelectorAll('#ch-goal-widget, #ch-goal-widget-offline').forEach(el => _renderGoalWidgetInto(el, goals));
}
// One goal → plain. Multiple goals → a short, auto-scrolling (marquee) viewport that
// stays compact, with a faded bottom + animated caret to expand the full list.
function _renderGoalWidgetInto(el, goals) {
    if (!el) return;
    if (!goals.length) { el.style.display = 'none'; el.innerHTML = ''; el.classList.remove('cgw-multi', 'cgw-expanded'); return; }
    el.style.display = '';
    const items = goals.map(_goalWidgetItemHTML).join('');
    if (goals.length <= 1) {
        el.classList.remove('cgw-multi', 'cgw-expanded');
        el.innerHTML = `<div class="cgw-track cgw-track-static">${items}</div>`;
        return;
    }
    el.classList.add('cgw-multi');
    el.dataset.goalCount = goals.length;
    if (el.classList.contains('cgw-expanded')) {
        el.innerHTML = `
            <div class="cgw-viewport cgw-viewport-expanded"><div class="cgw-track cgw-track-static">${items}</div></div>
            <button class="cgw-more expanded" onclick="toggleGoalWidgetExpand(this)" title="Collapse goals" aria-label="Collapse goals"><i class="fa-solid fa-chevron-up"></i></button>`;
    } else {
        // Collapsed: RESTS on the streamer's first goal. The full list scrolls past just
        // once every ~30 min (constant motion is distracting), then settles back on the
        // first goal — so a streamer can put their most-important goal first. Append a
        // clone of the first goal so the single scroll pass loops back to it seamlessly.
        const firstItem = _goalWidgetItemHTML(goals[0]);
        el.innerHTML = `
            <div class="cgw-viewport"><div class="cgw-track cgw-track-cycle">${items}${firstItem}</div></div>
            <button class="cgw-more" onclick="toggleGoalWidgetExpand(this)" title="Show all goals" aria-label="Show all goals"><i class="fa-solid fa-chevron-down"></i></button>`;
        _ensureGoalCycleScheduler();
    }
}

// A gentle scroll-through of all goals 3× per half hour (every 10 min), then rest on
// the first goal — enough to surface every goal without constant distracting motion.
const GOAL_CYCLE_INTERVAL_MS = 10 * 60 * 1000;
const GOAL_CYCLE_ROW_MS = 2600;
function _ensureGoalCycleScheduler() {
    if (_goalCycleTimer) return;
    // A single 30-min ticker that re-queries the DOM each time — survives widget
    // re-renders (goal updates / periodic refresh) without resetting the schedule.
    _goalCycleTimer = setInterval(() => {
        document.querySelectorAll('.ch-goal-widget.cgw-multi:not(.cgw-expanded)').forEach(_playGoalCycle);
    }, GOAL_CYCLE_INTERVAL_MS);
}
function _playGoalCycle(el) {
    if (window.matchMedia && (document.documentElement.getAttribute('data-ov-motion') === 'off')) return;
    const track = el && el.querySelector('.cgw-track-cycle');
    if (!track || track.children.length < 2) return;
    const n = parseInt(el.dataset.goalCount || '0', 10);
    if (n < 2) return;
    const first = track.children[0];
    const stride = first.offsetHeight + 6; // row height + margin
    // Start from rest (first goal), scroll through all N to the appended first-clone.
    track.style.transition = 'none';
    track.style.transform = 'translateY(0)';
    void track.offsetHeight; // reflow so the next transition animates
    track.style.transition = `transform ${n * GOAL_CYCLE_ROW_MS}ms ease-in-out`;
    track.style.transform = `translateY(-${stride * n}px)`;
    const onEnd = () => {
        track.removeEventListener('transitionend', onEnd);
        track.style.transition = 'none';
        track.style.transform = 'translateY(0)'; // snap back to the real first goal
    };
    track.addEventListener('transitionend', onEnd);
}
function toggleGoalWidgetExpand(btn) {
    const el = btn && btn.closest('.ch-goal-widget');
    if (!el) return;
    el.classList.toggle('cgw-expanded');
    _renderGoalWidgetInto(el, _goalWidget.goals || []);
}
// A goal with no picture still looks finished (ask 289): art drawn from its title, two hues seeded by the words and a
// large glyph that fits what it is for. The same art in the chat strip, the popover, the dashboard and the reached card.
const _GOAL_GLYPHS = [[/power|level|energy|boost|charge/i, 'fa-bolt'], [/robot|\bbot\b|looi/i, 'fa-robot'], [/cam|camera|webcam|lens/i, 'fa-camera'],
    [/\bmic\b|micro|audio|sound|speaker/i, 'fa-microphone'], [/game|gaming|console|controller/i, 'fa-gamepad'], [/\bpc\b|computer|gpu|setup|desk/i, 'fa-desktop'],
    [/trip|travel|flight|road/i, 'fa-plane'], [/food|pizza|dinner|lunch|snack/i, 'fa-utensils'], [/music|song|guitar|beat/i, 'fa-music'], [/charity|donat|help|support/i, 'fa-heart']];
function goalArtHTML(g, cls) {
    const words = String((g && g.title) || 'Goal');
    let h = 2166136261;
    for (let i = 0; i < words.length; i++) { h ^= words.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    const h1 = h % 360, h2 = (h1 + 40 + ((h >>> 9) % 70)) % 360;
    const glyph = (_GOAL_GLYPHS.find(([re]) => re.test(words)) || [null, 'fa-bullseye'])[1];
    return `<div class="${cls} cgw-art" style="--ga1:hsl(${h1} 68% 42%);--ga2:hsl(${h2} 72% 20%)" aria-hidden="true"><i class="fa-solid ${glyph}"></i></div>`;
}
function _goalWidgetItemHTML(g) {
    const pct = g.target_amount ? Math.min(100, Math.round((g.current_amount / g.target_amount) * 100)) : 0;
    const reached = (!g.is_active && g.reached_at) || pct >= 100;
    // Image/video fills the whole card (cover); a goal without one gets its drawn art; a gradient keeps the text readable.
    const media = g.image_url
        ? (g.media_type === 'video'
            ? `<video class="cgw-media" src="${esc(g.image_url)}" muted loop autoplay playsinline></video>`
            : `<div class="cgw-media" style="background-image:url('${esc(g.image_url)}')"></div>`)
        : goalArtHTML(g, 'cgw-media');
    return `<div class="cgw-goal ${reached ? 'reached' : ''} has-img" data-goal-id="${g.id}" onclick="openGoalPopover(${g.id})" title="View goal">
            ${media}
            <div class="cgw-overlay"></div>
            <div class="cgw-body">
                <div class="cgw-top">
                    <span class="cgw-title">${reached ? '🎉 ' : ''}${esc(g.title)}</span>
                    <span class="cgw-amt">${window.ovVibes.text(g.current_amount)} / ${window.ovVibes.text(g.target_amount)} Vibes</span>
                    <span class="cgw-pct">${reached ? '✓' : pct + '%'}</span>
                </div>
            </div>
            <div class="cgw-bar"><div class="cgw-fill" style="width:${pct}%"></div></div>
        </div>`;
}

// Click a goal in the widget → popover with a bigger image + full progress detail.
let _goalPopEsc = null;
function openGoalPopover(id) {
    const g = (_goalWidget.goals || []).find(x => x.id === id);
    if (!g) return;
    closeGoalPopover();
    const pct = g.target_amount ? Math.min(100, Math.round((g.current_amount / g.target_amount) * 100)) : 0;
    const reached = (!g.is_active && g.reached_at) || pct >= 100;
    const media = g.image_url
        ? (g.media_type === 'video'
            ? `<video class="cgw-pop-media" src="${esc(g.image_url)}" autoplay muted loop playsinline></video>`
            : `<img class="cgw-pop-media" src="${esc(g.image_url)}" alt="">`)
        : goalArtHTML(g, 'cgw-pop-media');
    const ov = document.createElement('div');
    ov.className = 'cgw-pop-overlay';
    ov.id = 'cgw-pop-overlay';
    ov.onclick = (e) => { if (e.target === ov) closeGoalPopover(); };
    ov.innerHTML = `<div class="cgw-pop ${reached ? 'reached' : ''}">
            <button class="cgw-pop-close" onclick="closeGoalPopover()" aria-label="Close">&times;</button>
            ${media}
            <div class="cgw-pop-info">
                <div class="cgw-pop-title">${reached ? '🎉 ' : ''}${esc(g.title)}</div>
                <div class="cgw-bar cgw-pop-bar"><div class="cgw-fill" style="width:${pct}%"></div></div>
                <div class="cgw-pop-amt">${window.ovVibes.text(g.current_amount)} / ${window.ovVibes.text(g.target_amount)} Vibes · ${pct}%${reached ? ' · Goal reached!' : ''}</div>
                ${(!reached && typeof currentUser !== 'undefined' && currentUser) ? `<button class="btn btn-primary" onclick="_donateToGoal(${g.id})"><i class="fa-solid fa-gift"></i> Donate to this goal</button>` : ''}
            </div>
        </div>`;
    document.body.appendChild(ov);
    _goalPopEsc = (e) => { if (e.key === 'Escape') closeGoalPopover(); };
    document.addEventListener('keydown', _goalPopEsc);
}
function closeGoalPopover() {
    const ov = document.getElementById('cgw-pop-overlay');
    if (ov) ov.remove();
    if (_goalPopEsc) { document.removeEventListener('keydown', _goalPopEsc); _goalPopEsc = null; }
}
// Open the donate modal pre-targeted at this goal.
function _donateToGoal(id) {
    window._pendingDonateGoalId = id;
    closeGoalPopover();
    if (typeof showModal === 'function') showModal('donate');
}
// Live updates pushed over the chat websocket (goal-update / goal-reached).
function updateGoalInWidget(goal) {
    if (!goal) return;
    const i = _goalWidget.goals.findIndex(x => x.id === goal.id);
    if (i >= 0) _goalWidget.goals[i] = goal; else _goalWidget.goals.push(goal);
    renderGoalWidget();
}
function goalReachedInWidget(goal) {
    updateGoalInWidget(goal);
    // Briefly pulse the reached goal in the widget.
    setTimeout(() => {
        document.querySelectorAll(`.cgw-goal[data-goal-id="${goal && goal.id}"]`).forEach(el => {
            el.classList.add('cgw-pulse'); setTimeout(() => el.classList.remove('cgw-pulse'), 2000);
        });
    }, 60);
}

// Minimal, safe linkifier for already-HTML-escaped text.
function _linkify(escaped) {
    return String(escaped).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
}

// Start offline poll — detects when a channel comes online
// Fast-load: when a LIVE-NOW notification (SSE, via live-notify.js) names the channel
// the viewer is currently on and it's showing offline, reload immediately instead of
// waiting up to 15s for the offline poll. The poll stays as a fallback.
let _lastFastLiveLoad = 0;
window.addEventListener('openvibe:stream-live', (e) => {
    try {
        const d = e && e.detail;
        if (!d || !d.username || !currentChannelUsername) return;
        if (String(d.username).toLowerCase() !== String(currentChannelUsername).toLowerCase()) return;
        // ONLY act when the channel page is actually the active page — otherwise
        // (e.g. watching one of the streamer's VODs/clips) reloading the channel would
        // tear down the player the viewer is on. currentChannelUsername lingers after
        // navigating away, so the page check is essential.
        const page = document.getElementById('page-channel');
        if (!page || !page.classList.contains('active')) return;
        // Already showing the live area with a healthy player? nothing to do.
        // The player phase check matters: when a streamer bounces offline→online the
        // live area is still on screen (the poll hasn't swapped in the offline card
        // yet) but the player is parked on "Stream has ended". Bailing out here on
        // visibility alone is exactly what used to strand viewers on that card.
        const liveArea = document.getElementById('ch-live-area');
        const playerDead = typeof playerLoadState !== 'undefined'
            && (playerLoadState?.phase === 'ended' || playerLoadState?.severity === 'error');
        if (liveArea && liveArea.style.display !== 'none' && !playerDead) return;
        // Debounce against duplicate SSE + the poll firing together.
        const now = Date.now();
        if (now - _lastFastLiveLoad < 4000) return;
        _lastFastLiveLoad = now;
        stopStreamStatusPoll();
        loadChannelPage(currentChannelUsername, d.slug || d.managed_id || null);
        if (!d.repeat && typeof toast === 'function') toast(`${d.display_name || d.username} is now live!`, 'success');
    } catch { /* non-critical accelerator */ }
});

// The player tells us the moment the stream dies (server 'stream-ended', or a
// broadcaster that never came back). Without this the page only learns the stream
// dropped on the next 15s poll tick, and only learns it returned on the tick after
// that — so a 1-second offline blip could strand a viewer for ~30s. React now:
// swap to the offline card immediately and burst-poll for the comeback.
let _lastEndedReload = 0;
window.addEventListener('openvibe:stream-ended', (e) => {
    try {
        const page = document.getElementById('page-channel');
        if (!page || !page.classList.contains('active') || !currentChannelUsername) return;
        // Only react to the stream the viewer is actually watching. Player teardown
        // during navigation can surface an "ended" signal for a stream we already
        // moved off of; reloading the channel then would be a spurious jump.
        const endedId = e && e.detail && e.detail.streamId;
        if (endedId && currentStreamId && endedId !== currentStreamId) return;
        // One drop can surface as several "ended" signals (server push + a protocol
        // teardown); collapse them so we reload the channel once.
        const now = Date.now();
        if (now - _lastEndedReload < 4000) return;
        _lastEndedReload = now;
        _accelerateStreamStatusPoll();
        // Re-resolve channel state right away instead of waiting for a tick. If the
        // streamer is already back this lands on the live player; if not, it renders
        // the offline card, which then burst-polls via startOfflineStatusPoll().
        loadChannelPage(currentChannelUsername);
    } catch { /* non-critical accelerator */ }
});

let uptimeInterval = null;

async function toggleFollow() {
    if (!currentUser) return showModal('login');
    try {
        const data = await api(`/streams/${currentStreamId}/follow`, { method: 'POST' });
        const btn = document.getElementById('btn-follow');
        btn.classList.toggle('following', data.following);
        btn.innerHTML = data.following
            ? '<i class="fa-solid fa-check"></i> Following'
            : '<i class="fa-solid fa-heart"></i> Follow';
        btn.title = data.following ? 'Unfollow' : 'Follow';
        toast(data.following ? 'Followed!' : 'Unfollowed', 'info');
    } catch (e) { toast(e.message, 'error'); }
}

/* ── VODs Page ────────────────────────────────────────────────── */
/* ── Unified bulk-select for VODs / clips / pastes (admin + owner) ──
   Works on the global VODs/Clips pages (admins) and on a channel page (the
   channel owner on their own content, or any admin). Actions: public | unlisted
   | private | delete. Selection state is keyed by content type; the id is a VOD/
   clip numeric id or a paste slug (stored as strings). */
window._sel = window._sel || { vod: new Set(), clip: new Set(), paste: new Set() };
window._selCtx = window._selCtx || { enabled: false, reload: null };

function _isContentAdmin() {
    return !!(currentUser && (currentUser.role === 'admin' || currentUser.capabilities?.moderate_global));
}

// Enable/disable selection for the current view + set the reload callback.
function _selSetContext(enabled, reload) {
    window._selCtx = { enabled: !!enabled, reload: reload || null };
    if (!enabled) { _sel.vod.clear(); _sel.clip.clear(); _sel.paste.clear(); }
    _selRenderBar();
    _selSyncAllBtns();
}

/** Wrap a VOD/clip/paste card with a select-checkbox (no-op when disabled). */
function _currentUserIsOwner() {
    return !!(currentUser && (currentUser.capabilities?.is_owner || currentUser.is_owner));
}
function _selWrap(type, id, cardHtml, ownerIsOwner) {
    if (!window._selCtx.enabled) return cardHtml;
    // Owner-rank users' content is off-limits to non-owner admins/mods — no checkbox.
    if (ownerIsOwner && !_currentUserIsOwner()) return cardHtml;
    const sid = String(id);
    const esid = sid.replace(/'/g, "\\'");
    const checked = window._sel[type].has(sid) ? 'checked' : '';
    return `<div class="sel-card-wrap" data-sel-type="${type}" data-sel-id="${esc(sid)}">
        <label class="sel-card-check" onclick="event.stopPropagation()" title="Select">
            <input type="checkbox" ${checked} onchange="_selToggle('${type}','${esid}',this.checked)">
        </label>${cardHtml}</div>`;
}

function _selCount() { return window._sel.vod.size + window._sel.clip.size + window._sel.paste.size; }

function _selToggle(type, id, checked) {
    const set = window._sel[type]; if (!set) return;
    if (checked) set.add(String(id)); else set.delete(String(id));
    _selRenderBar(); _selSyncAllBtns();
}

// Modifier-click anywhere on a selectable card (so you don't have to aim at the tiny
// checkbox). Capture phase so it beats the card's link nav.
//   • Shift+click     → select the contiguous RANGE from the last-clicked anchor to here.
//   • Ctrl/Cmd+click  → TOGGLE just this one card (build up a selection of scattered items).
let _selLastIdx = null, _selLastContainer = null;
function _selSetCard(wrap, checked) {
    const cb = wrap.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = checked;
    const type = wrap.dataset.selType, id = wrap.dataset.selId;
    if (type && id) _selToggle(type, id, checked);
}
document.addEventListener('click', (e) => {
    if (!window._selCtx || !window._selCtx.enabled) return;
    const isRange = e.shiftKey;
    const isToggle = e.ctrlKey || e.metaKey;
    if (!isRange && !isToggle) return;
    const wrap = e.target.closest && e.target.closest('.sel-card-wrap');
    if (!wrap) return;
    e.preventDefault(); e.stopPropagation();
    const container = wrap.parentElement;
    const cards = Array.from(container.children).filter(c => c.classList && c.classList.contains('sel-card-wrap'));
    const idx = cards.indexOf(wrap);
    // Range needs an anchor in the same container; otherwise (and for Ctrl/Cmd) toggle one.
    if (isRange && !isToggle && _selLastIdx != null && _selLastContainer === container && idx >= 0) {
        for (let i = Math.min(_selLastIdx, idx); i <= Math.max(_selLastIdx, idx); i++) _selSetCard(cards[i], true);
    } else {
        const cb = wrap.querySelector('input[type="checkbox"]');
        _selSetCard(wrap, !(cb && cb.checked));
    }
    // Both gestures update the anchor, so a Ctrl+click can seed the next Shift+click range.
    _selLastIdx = idx; _selLastContainer = container;
}, true);

function _selClear() {
    window._sel.vod.clear(); window._sel.clip.clear(); window._sel.paste.clear();
    document.querySelectorAll('.sel-card-check input:checked').forEach(cb => { cb.checked = false; });
    _selRenderBar(); _selSyncAllBtns();
}

// Select-all / deselect-all toggle scoped to one section's grid container.
function _selAllToggle(containerId) {
    const c = document.getElementById(containerId);
    if (!c) return;
    const wraps = [...c.querySelectorAll('.sel-card-wrap[data-sel-type]')];
    if (!wraps.length) return;
    const allSel = wraps.every(w => window._sel[w.dataset.selType]?.has(w.dataset.selId));
    wraps.forEach(w => {
        const t = w.dataset.selType, id = w.dataset.selId;
        if (!window._sel[t]) return;
        if (allSel) window._sel[t].delete(id); else window._sel[t].add(id);
        const cb = w.querySelector('input'); if (cb) cb.checked = !allSel;
    });
    _selRenderBar(); _selSyncAllBtns();
}

// Keep each "Select all / Deselect all" button's label + visibility in sync.
function _selSyncAllBtns() {
    document.querySelectorAll('.sel-all-btn[data-sel-container]').forEach(btn => {
        const c = document.getElementById(btn.dataset.selContainer);
        const wraps = c ? [...c.querySelectorAll('.sel-card-wrap[data-sel-type]')] : [];
        const on = !!(window._selCtx.enabled && wraps.length);
        btn.style.display = on ? '' : 'none';
        // The channel's Manage menu shows only while it has a tool (a class, not :has(): channel-state-classes.test.js).
        btn.closest('.ch-owner-tools')?.classList.toggle('has-tools', on);
        const allSel = wraps.length && wraps.every(w => window._sel[w.dataset.selType]?.has(w.dataset.selId));
        const span = btn.querySelector('.sel-all-label');
        if (span) span.textContent = allSel ? 'Deselect all' : 'Select all';
        // Discoverability: surface both modifier gestures on hover.
        const mod = (navigator.platform || '').toLowerCase().includes('mac') ? 'Cmd' : 'Ctrl';
        btn.title = `Tip: Shift+click a card selects a range · ${mod}+click toggles one`;
    });
}

function _selRenderBar() {
    const n = _selCount();
    let bar = document.getElementById('sel-bulk-bar');
    if (!n) { if (bar) { bar.style.display = 'none'; bar.innerHTML = ''; } return; }
    if (!bar) { bar = document.createElement('div'); bar.id = 'sel-bulk-bar'; document.body.appendChild(bar); }
    bar.style.display = 'flex';
    bar.innerHTML = `<span><i class="fa-solid fa-check-double"></i> <strong>${n}</strong> selected</span>
        <button class="btn btn-small btn-outline" onclick="_selClear()">Clear</button>
        <button class="btn btn-small btn-outline" onclick="_selBulk('public')" title="Make public"><i class="fa-solid fa-globe"></i></button>
        <button class="btn btn-small btn-outline" onclick="_selBulk('unlisted')" title="Unlist (link-only)"><i class="fa-solid fa-link"></i></button>
        <button class="btn btn-small btn-outline" onclick="_selBulk('private')" title="Make private"><i class="fa-solid fa-lock"></i></button>
        <button class="btn btn-small btn-danger" onclick="_selBulk('delete')"><i class="fa-solid fa-trash"></i> Delete</button>`;
}

// Apply a bulk action across every selected type (vods/clips/pastes) in one go.
async function _selBulk(action) {
    const total = _selCount();
    if (!total) return;
    if (action === 'delete' && !confirm(`Delete ${total} item${total === 1 ? '' : 's'}? This removes them from storage and cannot be undone.`)) return;
    const jobs = [];
    if (window._sel.vod.size) jobs.push(api('/vods/bulk', { method: 'POST', body: { ids: [...window._sel.vod], action } }));
    if (window._sel.clip.size) jobs.push(api('/clips/bulk', { method: 'POST', body: { ids: [...window._sel.clip], action } }));
    if (window._sel.paste.size) jobs.push(api('/pastes/bulk', { method: 'POST', body: { slugs: [...window._sel.paste], action } }));
    try {
        const results = await Promise.all(jobs);
        const done = results.reduce((s, r) => s + (r && r.done || 0), 0);
        toast(`${action === 'delete' ? 'Deleted' : 'Updated'} ${done} item${done === 1 ? '' : 's'}`, 'success');
        window._sel.vod.clear(); window._sel.clip.clear(); window._sel.paste.clear();
        _selRenderBar(); _selSyncAllBtns();
        if (window._selCtx.reload) window._selCtx.reload();
    } catch (e) {
        toast(e.message || 'Bulk action failed', 'error');
    }
}

/* ── Profile (legacy, redirects to channel) ───────────────────── */
async function loadProfile(username) {
    username = username || (currentUser && currentUser.username);
    if (!username) return navigate('/');
    navigate(channelPath(username), true);
}

/* ── Utility ──────────────────────────────────────────────────── */
/**
 * Escape a string for interpolation into HTML.
 *
 * The previous implementation round-tripped through `div.textContent` → `innerHTML`, which does
 * NOT escape a double quote — and this function is used inside double-quoted attributes all over
 * this file (thumbnail `src`, `title`, `alt`). It only ever behaved safely because chat.js
 * happened to define a stricter `esc` that loaded later and overwrote it. That is not a safety
 * property, it is a coincidence of script order, and it would have disappeared the moment chat.js
 * stopped loading on every route.
 *
 * `?? ''` rather than `|| ''` so that esc(0) is "0" and not "".
 */
function esc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Escape a string for safe interpolation inside a JS string literal
 * within an HTML attribute (e.g. onclick="fn('${escJs(val)}')" ).
 * Escapes backslash, single/double quotes, backticks, and angle brackets.
 */
function escJs(str) {
    return String(str ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")  
        .replace(/"/g, '\\"')
        .replace(/`/g, '\\`')
        .replace(/</g, '\\x3c')
        .replace(/>/g, '\\x3e');
}

/**
 * Universal thumbnail HTML helper.
 * Returns an <img> tag if a thumbnail URL exists, or a fallback icon.
 * @param {string|null} thumbnailUrl - the thumbnail_url from the DB record
 * @param {string} fallbackIcon - Font Awesome icon class (e.g. 'fa-video')
 * @param {string} [alt] - alt text for the image
 * @returns {string} HTML string
 */
async function handleThumbnailError(img) {
    if (!img) return;
    img.onerror = null;
    const fallback = img.nextElementSibling;
    const regenerateUrl = img.dataset.regenerateUrl;
    if (regenerateUrl && !img.dataset.regenerateTried) {
        img.dataset.regenerateTried = '1';
        try {
            const res = await fetch(regenerateUrl, { method: 'POST', credentials: 'include' });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.thumbnail_url) {
                img.removeAttribute('srcset');   // the sized variants were of the thumbnail that failed
                img.src = `${data.thumbnail_url}${data.thumbnail_url.includes('?') ? '&' : '?'}t=${Date.now()}`;
                img.style.display = '';
                if (fallback) fallback.style.display = 'none';
                return;
            }
        } catch {}
    }
    img.style.display = 'none';
    if (fallback) fallback.style.display = '';
}

function thumbImg(thumbnailUrl, fallbackIcon, alt, regenerateUrl = null) {
    // The old brand glyph as a placeholder → the OV mark (static, muted).
    const iconHtml = (extra) => fallbackIcon === 'fa-circle-nodes'
        ? `<span class="ov-mark ov-mark--ph" data-size="44" data-tone="ink" data-static="1"${extra || ''}></span>`
        : `<i class="fa-solid ${fallbackIcon}"${extra || ''}></i>`;
    if (thumbnailUrl) {
        // openvibe.media thumbnails come in sizes (Media's /t/:id?w=&fmt=): a card loads a WebP near its width.
        const sized = /^https:\/\/openvibe\.media\/t\/[^?#\s]+$/.test(thumbnailUrl);
        const src = sized ? `${thumbnailUrl}?w=480&fmt=webp` : thumbnailUrl;
        const set = sized ? ` srcset="${esc([320, 480, 640].map((w) => `${thumbnailUrl}?w=${w}&fmt=webp ${w}w`).join(', '))}" sizes="(max-width: 600px) 100vw, 320px"` : '';
        const colour = ovThumbColour(thumbnailUrl);
        const bg = colour ? ` style="background-color:${colour}"` : '';
        return `<img src="${esc(src)}"${set}${bg} alt="${esc(alt || '')}" loading="lazy" data-regenerate-url="${esc(regenerateUrl || '')}" onerror="handleThumbnailError(this)">
                ${iconHtml(' style="display:none"')}`;
    }
    if (regenerateUrl) {
        // No thumbnail yet but we can try generating one — show icon and trigger generation
        return `<img src="" alt="${esc(alt || '')}" style="display:none" data-regenerate-url="${esc(regenerateUrl)}" data-regenerate-tried="" onerror="handleThumbnailError(this)">
                ${iconHtml()}`;
    }
    return `<i class="fa-solid ${fallbackIcon}"></i>`;
}

/** An audio-only recording or clip (Media#240/R4): its picture is Media's avatar card, and the card says so. */
function audioChip(item) {
    if (!item || !(item.audio_only === true || item.audio_only === 1)) return '';
    return '<span class="stream-card-audio" title="Audio only"><i class="fa-solid fa-microphone" aria-hidden="true"></i> Audio</span>';
}

function formatDuration(secs) {
    if (!secs) return '0:00';
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = Math.floor(secs % 60);
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function timeAgo(dateStr) {
    if (!dateStr) return '';
    let raw = dateStr;
    if (typeof raw === 'string' && !raw.includes('T')) raw = raw.replace(' ', 'T') + 'Z';
    const d = new Date(raw);
    if (isNaN(d)) return dateStr;
    const diff = Date.now() - d.getTime();
    const sec = Math.floor(diff / 1000);
    if (sec < 60) return 'just now';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const days = Math.floor(hr / 24);
    if (days < 30) return `${days}d ago`;
    const months = Math.floor(days / 30);
    if (months < 12) return `${months}mo ago`;
    return `${Math.floor(months / 12)}y ago`;
}

/**
 * Cached locale formatters (11-29). A number's toLocaleString() and a date's toLocale*String(…, options) build a new Intl
 * formatter on every call: on a phone at 4x CPU that was ~10 ms a card (16 About cards: 178 ms of a channel's load,
 * formatDateTime 114 ms more), and every chat line paid it for its timestamp. One formatter per locales and options,
 * kept. ovDateText(date, locales, options) is date.toLocaleString(locales, options) for options that name their fields
 * (as toLocaleTimeString/-DateString with fields do); ovNumber(n) is n.toLocaleString().
 */
const _ovFormatters = new Map();
function _ovFormatter(kind, locales, opts) {
    const key = `${kind}|${JSON.stringify(locales == null ? null : locales)}|${JSON.stringify(opts || null)}`;
    let f = _ovFormatters.get(key);
    if (!f) {
        const loc = locales == null ? undefined : locales;
        f = kind === 'n' ? new Intl.NumberFormat(loc, opts || undefined) : new Intl.DateTimeFormat(loc, opts || undefined);
        if (_ovFormatters.size < 200) _ovFormatters.set(key, f);
    }
    return f;
}
function ovDateText(date, locales, opts) {
    try { return _ovFormatter('d', locales, opts).format(date); } catch { return date.toLocaleString(locales, opts); }
}
function ovNumber(n, locales, opts) {
    const v = Number(n) || 0;
    try { return _ovFormatter('n', locales, opts).format(v); } catch { return v.toLocaleString(locales, opts); }
}

function formatDateTime(dateStr) {
    if (!dateStr) return '';
    let raw = dateStr;
    if (typeof raw === 'string' && !raw.includes('T')) raw = raw.replace(' ', 'T') + 'Z';
    const d = new Date(raw);
    if (isNaN(d)) return dateStr;
    return ovDateText(d, undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function switchVodTab(tab) {
    document.querySelectorAll('#vod-section .tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
}

/* ── Modal template stubs (filled by their modules) ──────────── */
function createManagedStreamModal() {
    const methods = [
        { id: 'browser', icon: 'globe', label: 'Browser', hint: 'Camera, mic, or screen from your browser' },
        { id: 'whip', icon: 'satellite-dish', label: 'WHIP', hint: 'OBS WHIP encoder / external WebRTC' },
        { id: 'rtmp', icon: 'server', label: 'RTMP', hint: 'OBS / Streamlabs / IRL Pro' },
        { id: 'cli', icon: 'terminal', label: 'CLI / FFmpeg', hint: 'FFmpeg, Pi, RTSP cameras' },
    ];
    const methodCards = methods.map(m => `
        <div class="bc-method-card-sm${m.id === 'browser' ? ' selected' : ''}" data-cmsmethod="${m.id}" onclick="_cmsSelectMethod('${m.id}')">
            <i class="fa-solid fa-${m.icon}"></i>
            <strong>${m.label}</strong>
            <span class="bc-card-sm-hint">${m.hint}</span>
        </div>`).join('');
    return `
        <h3><i class="fa-solid fa-plus"></i> Create Stream Slot</h3>
        <p class="muted" style="margin-bottom:16px">Each stream slot has its own stream key, settings, and history.</p>
        <div class="form-group">
            <label>Title</label>
            <input type="text" id="cms-title" class="form-input" placeholder="My Stream" maxlength="140">
        </div>
        <div class="form-group">
            <label>Category</label>
            <select id="cms-category" class="form-input">
                <option value="" selected>Auto — the AI decides from the stream</option>
                <option value="irl">IRL</option>
                <option value="outdoors">Outdoors</option>
                <option value="travel">Travel</option>
                <option value="building">Building/Craft</option>
                <option value="music">Music</option>
                <option value="gaming">Gaming</option>
                <option value="robot">Robot</option>
                <option value="desktop">Desktop</option>
                <option value="other">Other</option>
            </select>
        </div>
        <div class="form-group">
            <label>Streaming Method</label>
            <div class="bc-method-picker bc-method-picker-sm">${methodCards}</div>
            <input type="hidden" id="cms-method" value="browser">
            <input type="hidden" id="cms-protocol" value="webrtc">
        </div>
        <div class="form-group">
            <label>URL Slug <span class="muted">(optional)</span></label>
            <input type="text" id="cms-slug" class="form-input" placeholder="my-stream"
                maxlength="32" pattern="[a-z][a-z0-9_-]*"
                title="2-32 chars, start with a letter, alphanumeric/hyphens/underscores">
            <small class="muted">OpenVibe.Live/@${currentUser?.username || 'username'}/<strong>slug</strong></small>
        </div>
        <div style="display:flex;gap:8px;margin-top:16px">
            <button class="btn btn-primary" onclick="_cmsCreate()" id="cms-create-btn" style="flex:1">
                <i class="fa-solid fa-plus"></i> Create
            </button>
            <button class="btn btn-outline" onclick="closeModal()" style="flex:1">Cancel</button>
        </div>
        <p id="cms-error" style="display:none;color:var(--danger-text, var(--danger));margin-top:8px;font-size:0.85rem"></p>`;
}

function _cmsSelectMethod(method) {
    const methodToProtocol = { browser: 'webrtc', whip: 'webrtc', cli: 'jsmpeg', rtmp: 'rtmp' };
    const methodEl = document.getElementById('cms-method');
    const protoEl = document.getElementById('cms-protocol');
    if (methodEl) methodEl.value = method;
    if (protoEl) protoEl.value = methodToProtocol[method] || 'webrtc';
    document.querySelectorAll('[data-cmsmethod]').forEach(el =>
        el.classList.toggle('selected', el.dataset.cmsmethod === method)
    );
}

async function _cmsCreate() {
    const btn = document.getElementById('cms-create-btn');
    const errEl = document.getElementById('cms-error');
    const title = (document.getElementById('cms-title')?.value || '').trim() || 'Untitled Stream';
    const category = document.getElementById('cms-category')?.value || '';
    const protocol = document.getElementById('cms-protocol')?.value || 'webrtc';
    const streamingMethod = document.getElementById('cms-method')?.value || 'browser';
    const slug = (document.getElementById('cms-slug')?.value || '').trim().toLowerCase() || undefined;
    if (btn) btn.disabled = true;
    if (errEl) errEl.style.display = 'none';
    try {
        const data = await api('/streams/managed', {
            method: 'POST',
            body: { title, category, protocol, streaming_method: streamingMethod, slug },
        });
        closeModal();
        if (typeof onManagedStreamCreated === 'function' && data.managed_stream) {
            await onManagedStreamCreated(data.managed_stream.id);
        }
        if (typeof toast === 'function') toast('Stream slot created!', 'success');
    } catch (err) {
        if (errEl) {
            errEl.textContent = err?.message || 'Failed to create stream slot';
            errEl.style.display = '';
        }
    } finally {
        if (btn) btn.disabled = false;
    }
}

function streamKeyModal() {
    return `
        <h3><i class="fa-solid fa-key"></i> Stream Key</h3>
        <p class="muted" style="margin-bottom:12px">Keep this secret! Anyone with your key can stream on your channel.</p>
        <div class="key-display">
            <input type="password" id="modal-key-val" readonly class="form-input" value="Loading...">
            <button class="btn btn-small" onclick="toggleModalKeyVis()"><i class="fa-solid fa-eye"></i></button>
            <button class="btn btn-small" onclick="copyModalKey()"><i class="fa-solid fa-copy"></i></button>
        </div>
        <button class="btn btn-outline" onclick="doRegenerateKey()" style="margin-top:12px">
            <i class="fa-solid fa-rotate"></i> Regenerate
        </button>`;
}
// Working media state for the goal editor modal.
let _goalMediaUrl = '';
let _goalMediaType = '';
window._editingGoal = null;

function openAddGoal() { window._editingGoal = null; showModal('add-goal'); }
function editGoalModal(id) {
    const g = (window._dashGoals || []).find(x => x.id === id);
    window._editingGoal = g || null;
    showModal('add-goal');
}

function addGoalModal() {
    const g = window._editingGoal;
    _goalMediaUrl = g && g.image_url ? g.image_url : '';
    _goalMediaType = g && g.media_type ? g.media_type : '';
    return `
        <h3><i class="fa-solid fa-bullseye"></i> ${g ? 'Edit' : 'Add'} Donation Goal</h3>
        <div class="form-group">
            <label>Goal Title</label>
            <input type="text" id="modal-goal-title" class="form-input" placeholder="e.g. New tent!" value="${g ? esc(g.title) : ''}">
        </div>
        <div class="form-group">
            <label>Target (Vibes)</label>
            <input type="number" id="modal-goal-target" class="form-input" placeholder="${window.ovVibes.input(500)}" min="${window.ovVibes.step}" step="${window.ovVibes.step}" inputmode="decimal" value="${g ? window.ovVibes.input(g.target_amount) : ''}">
        </div>
        ${g ? `
        <div class="form-group">
            <label>Current amount (Vibes)</label>
            <input type="number" id="modal-goal-current" class="form-input" min="0" step="${window.ovVibes.step}" inputmode="decimal" value="${window.ovVibes.input(Number(g.current_amount) || 0)}">
            <div class="muted" style="font-size:0.78rem;margin-top:4px">Manual correction — e.g. someone sent money outside the site. Setting it to the target completes the goal (without the celebration).</div>
        </div>` : ''}
        <div class="form-group">
            <label>Image / Video (optional)</label>
            <div id="goal-media-preview">${_goalMediaPreviewHTML()}</div>
            <input type="file" id="modal-goal-media" accept="image/*,video/*" onchange="uploadGoalMedia(this)" style="margin-top:6px">
            <div class="muted" style="font-size:0.78rem;margin-top:4px">Shown in the goal widget + celebrated in chat when reached. Videos/GIFs auto-convert to an optimized WebM.</div>
        </div>
        <button class="btn btn-primary btn-lg" onclick="saveGoal()" style="width:100%;margin-top:8px" id="goal-save-btn">
            <i class="fa-solid fa-floppy-disk"></i> ${g ? 'Save Goal' : 'Create Goal'}
        </button>`;
}
function _goalMediaPreviewHTML() {
    if (!_goalMediaUrl) return '<div class="muted" style="font-size:0.8rem">No media</div>';
    const media = _goalMediaType === 'video'
        ? `<video src="${esc(_goalMediaUrl)}" muted loop autoplay playsinline style="max-width:160px;max-height:100px;border-radius:8px"></video>`
        : `<img src="${esc(_goalMediaUrl)}" alt="" style="max-width:160px;max-height:100px;border-radius:8px">`;
    return `<div style="display:flex;align-items:center;gap:10px">${media}<button class="btn btn-xs btn-outline" onclick="removeGoalMediaSel()">Remove</button></div>`;
}
function removeGoalMediaSel() {
    _goalMediaUrl = ''; _goalMediaType = '';
    const p = document.getElementById('goal-media-preview'); if (p) p.innerHTML = _goalMediaPreviewHTML();
}
async function uploadGoalMedia(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const preview = document.getElementById('goal-media-preview');
    if (preview) preview.innerHTML = '<div class="muted" style="font-size:0.8rem"><span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Uploading…</div>';
    try {
        const fd = new FormData(); fd.append('file', file);
        const token = localStorage.getItem('token');
        const res = await fetch(`${API}/api/streams/goal-media`, { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Upload failed');
        _goalMediaUrl = data.url; _goalMediaType = data.type;
        if (preview) preview.innerHTML = _goalMediaPreviewHTML();
    } catch (e) {
        toast(e.message || 'Media upload failed', 'error');
        if (preview) preview.innerHTML = _goalMediaPreviewHTML();
    }
    input.value = '';
}
async function saveGoal() {
    const title = (document.getElementById('modal-goal-title').value || '').trim();
    await window.ovVibes.ready();
    const target = window.ovVibes.units(document.getElementById('modal-goal-target').value);
    if (!title || !target) return toast('Fill in title and target', 'error');
    const body = { title, target_amount: target, image_url: _goalMediaUrl || null, media_type: _goalMediaType || null };
    // Edit mode only: send the manual progress correction when the streamer changed it.
    if (window._editingGoal) {
        const curEl = document.getElementById('modal-goal-current');
        if (curEl && curEl.value !== '') {
            const cur = curEl.value.trim() === '0' ? 0 : window.ovVibes.units(curEl.value);
            if (Number.isFinite(cur) && cur >= 0 && cur !== Number(window._editingGoal.current_amount)) {
                body.current_amount = cur;
            }
        }
    }
    const btn = document.getElementById('goal-save-btn'); if (btn) btn.disabled = true;
    try {
        if (window._editingGoal) await api(`/funds/goals/${window._editingGoal.id}`, { method: 'PUT', body });
        else await api('/funds/goals', { method: 'POST', body });
        closeModal();
        if (typeof loadDashGoals === 'function') loadDashGoals();
        toast('Goal saved!', 'success');
    } catch (e) { toast(e.message, 'error'); if (btn) btn.disabled = false; }
}

/* Stream key modal helpers */
async function loadStreamKeyModal() {
    try {
        const data = await api('/auth/stream-key');
        const el = document.getElementById('modal-key-val');
        if (el) el.value = data.streamKey || data.stream_key || '';
    } catch { /* silent */ }
}
function toggleModalKeyVis() {
    const el = document.getElementById('modal-key-val');
    el.type = el.type === 'password' ? 'text' : 'password';
}
function copyModalKey() {
    const v = document.getElementById('modal-key-val').value;
    copyWords(v, 'Copied!');
}
async function doRegenerateKey() {
    try {
        const data = await api('/auth/stream-key/regenerate', { method: 'POST' });
        document.getElementById('modal-key-val').value = data.streamKey || data.stream_key || '';
        toast('Key regenerated', 'success');
    } catch (e) { toast(e.message, 'error'); }
}

let _userLoaded = false;

/**
 * The network's shared "shipped" views (openvibe-shared shipped.js, served from this site's own
 * /shared/ pin): what OpenVibe.Live deployed, from the network changelog (openvibe.network
 * /api/v1/changelog). Loaded once, on demand, with the same marker the shared footer uses, so the
 * two never load it twice. Resolves the OpenVibeShipped global, or null when it cannot load.
 */
let _shippedLoading = null;
function loadShipped() {
    if (window.OpenVibeShipped) return Promise.resolve(window.OpenVibeShipped);
    if (_shippedLoading) return _shippedLoading;
    _shippedLoading = new Promise((resolve) => {
        const existing = document.querySelector('script[data-ov-shipped-src]');
        const done = () => resolve(window.OpenVibeShipped || null);
        if (existing) { existing.addEventListener('load', done); existing.addEventListener('error', done); setTimeout(done, 8000); return; }
        const sc = document.createElement('script');
        sc.src = (window.ov && ov.url) ? ov.url('/shared/shipped.js') : '/shared/shipped.js';
        sc.defer = true;
        sc.setAttribute('data-ov-shipped-src', '');
        sc.onload = done;
        sc.onerror = done;
        document.head.appendChild(sc);
    });
    return _shippedLoading;
}

/* ── Updates page: the network's shared update log (openvibe-shared shipped.js) ───────── */
async function loadUpdatesPage() {
    const container = document.getElementById('updates-list');
    if (!container) return;
    if (container.dataset.ovShippedMounted) return;   // already showing; "Load more" keeps its place
    container.innerHTML = '<div class="loading-spinner"><span class="ov-mark" data-state="busy" data-size="32" aria-hidden="true"></span></div>';
    const shipped = await loadShipped();
    if (!shipped) {
        container.innerHTML = '<p style="opacity:0.6;text-align:center;padding:32px 0;">The update log could not be loaded. <a href="https://openvibe.network/updates?site=live">See it on openvibe.network</a>.</p>';
        return;
    }
    container.dataset.ovShippedMounted = '1';
    await shipped.log(container, { service: 'live', limit: 50, syncUrl: false });
}

// openvibe.live/#vibes (the menu's Vibes link, Network's wallet "Open the packs"): once the sign-in is known, the shared
// Wallet opens and the hash goes, so a reload does not open it again; a guest signs in first and comes back to it.
// 12-08 walk: a signed-out visitor got the plain feed, and js/vibes.js only ran on pages that load the money feature
// (sometimes before the sign-in was known, when the bar's openWallet does nothing).
function openVibesLink() {
    if (location.hash !== '#vibes') return;
    const open = () => {
        try { history.replaceState(history.state, '', location.pathname + location.search); } catch { /* keep the hash */ }
        if (window.OpenVibeNavbar && typeof window.OpenVibeNavbar.openWallet === 'function') window.OpenVibeNavbar.openWallet();
        else location.assign('https://openvibe.network/wallet');
    };
    if (currentUser) { open(); return; }
    // A session can still arrive after this (a silent sign-in, a refreshed token: the 12-08 recheck, signed in, got the
    // feed and no Wallet). Wait for the sign-in to settle; a guest goes to sign-in only when none came.
    let settled = false;
    const onAuth = (e) => {
        if (settled || !(e && e.detail && e.detail.user)) return;
        settled = true;
        window.removeEventListener('openvibe-auth-changed', onAuth);
        setTimeout(open, 300);   // the bar has the person once onAuthChange has synced it
    };
    window.addEventListener('openvibe-auth-changed', onAuth);
    setTimeout(() => {
        if (settled) return;
        settled = true;
        window.removeEventListener('openvibe-auth-changed', onAuth);
        if (currentUser) open();
        else location.assign('/api/auth/sso/login?next=' + encodeURIComponent('/#vibes'));
    }, 4000);
}

document.addEventListener('DOMContentLoaded', async () => {
    await loadUser();
    _userLoaded = true;
    onAuthChange();
    openVibesLink();

    // Start proactive token refresh timer
    startTokenRefreshTimer();

    // The theme is openvibe.network's (the shared OpenVibeThemeLoader); Live keeps no theme of its own.

    // Route from current URL instead of always going home — but not in the popout
    // chat window, which drives its own chat UI and has no SPA pages to route to.
    // Covers /popout-chat.html AND the pretty /popout/<user>[/<id>] URLs.
    if (!location.pathname.startsWith('/popout')) {
        routeFromURL();
        // Back from paying somewhere (?purchase=…, ?sub=…): vibes.js says what came of it.
        if (/[?&](purchase|sub)=/.test(location.search) && window.ov) ov.load('money').then(() => showCheckoutOutcome()).catch(() => {});
    }
    // Real-user timings and errors, once idle (js/ov-rum.js, server/web/rum.js).
    if (window.ov) (window.requestIdleCallback || setTimeout)(() => ov.loadScript('/js/ov-rum.js'));
});

// Handle browser back/forward — wait for auth to be resolved first
// Skip to content: the showing page takes focus (UI notes #976, #1231: no #main, focus stayed on the link).
document.addEventListener('click', (e) => {
    const page = e.target.closest && e.target.closest('a.ovnav-skip') && (document.querySelector('.page.active') || document.getElementById('app'));
    if (!page) return;
    e.preventDefault();
    page.setAttribute('tabindex', '-1'); page.classList.add('is-skip-target');
    page.focus({ preventScroll: true }); page.scrollIntoView({ block: 'start' });
}, true);

// Closing the shared menu, a sheet or a picture takes its own step out of the history, at the same address: the page under it
// stays as it is. It was drawn anew each time (12-26: closing the menu rebuilt the home and its row of apps stood still).
const _addressNow = () => location.pathname + location.search + location.hash;
let _addressSeen = _addressNow();
for (const name of ['pushState', 'replaceState']) {
    const step = history[name];
    history[name] = function () { const out = step.apply(this, arguments); _addressSeen = _addressNow(); return out; };
}
window.addEventListener('popstate', () => {
    const was = _addressSeen;
    _addressSeen = _addressNow();
    if (was === _addressSeen) return;
    if (location.pathname.startsWith('/popout')) return; // popout window: no SPA routing
    if (_userLoaded) {
        routeFromURL();
    }
    // If auth hasn't loaded yet, DOMContentLoaded handler will call routeFromURL()
});



// TV mode (plan 178, off by default): ?tv=1 turns it on in this browser and ?tv=0 off, on the first load and on every
// in-app move too (routeFromURL calls this), so a ?tv=0 link or Back to one ends it without a reload. Only when it is
// on does the "tv" feature load (remote arrows move focus, larger text; js/tv-nav.js, css/tv.css), so phones and
// desktops are unchanged; turning it off removes .ov-tv, which every TV rule and the arrow handler require.
function ovTvSync() {
    const tv = new URLSearchParams(location.search).get('tv');
    let on = tv === '1';
    try {
        if (tv === '1') localStorage.setItem('ov_tv', '1'); else if (tv === '0') localStorage.removeItem('ov_tv');
        else on = localStorage.getItem('ov_tv') === '1';
    } catch { /* storage off: only this page's ?tv=1 turns it on */ }
    document.documentElement.classList.toggle('ov-tv', on);
    if (on && window.ov && ov.load) ov.load('tv').catch(() => { /* in ov.diagnostics() */ });
}
ovTvSync();

/* ── Content labels (L1): what a stream or recording carries, for Shared's ov-labels.js (each viewer's show, blur or
   hide) and as chips in words. The streamer's own content always shows to them, so it is never marked for them. ── */
// A device that confirmed 18+ before (Shared's ov-gate keeps it in ov_gates_v1) sees 18+ pictures clear from the first
// paint; every other device sees them blurred until ov-gate asks (style.css, 12-12).
try { const g = JSON.parse(localStorage.getItem('ov_gates_v1') || 'null'); if (g && g.adult) document.documentElement.classList.add('ov-adult-ok'); } catch { /* storage off: blurred until asked */ }
const OV_LABEL_NAMES = { nudity: 'Nudity', language: 'Strong language', graphic: 'Graphic', '18+': '18+', flashing: 'Flashing lights', spoilers: 'Spoilers' };
function ovLabelsOf(item) {
    let raw = item && item.content_labels;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
    const list = raw && Array.isArray(raw.labels) ? raw.labels.slice() : [];
    // The older Mature switch (is_nsfw) is 18+ too: one gate for both (12-12).
    if (item && (item.is_nsfw === true || Number(item.is_nsfw) === 1)) list.push('18+');
    return [...new Set(list)].filter((l) => Object.prototype.hasOwnProperty.call(OV_LABEL_NAMES, l));
}
/**
 * Who posted it, as Live decides it: '@name', lower-cased, or '' without one. Kept in Live's own data-ov-labels-by,
 * never in Shared's data-ov-labels-owner: Live's navbar runs auth: 'external', so ov-labels.js keeps the name it saw
 * when it loaded and an owner mark it can read would keep the last person's 18+ things ungated after a sign-out.
 */
function ovOwnerMark(user) {
    const name = user && typeof user.username === 'string' ? user.username.trim().toLowerCase() : '';
    return name ? `@${name}` : '';
}
function ovIsMine(item) {
    try { const me = ovOwnerMark(currentUser); return !!me && me === ovOwnerMark(item); } catch { return false; }
}
/**
 * ' data-ov-labels="…"' for a card or player (empty for none). The full list and the poster's exact @name ride along
 * (data-ov-labels-all, data-ov-labels-by), so a sign-in, sign-out or switch after the card was drawn re-decides
 * whose it is (ovSyncLabelOwners); the attribute Shared and the 18+ blur act on is left off for the viewer's own.
 */
function ovLabelsAttr(item) {
    const labels = ovLabelsOf(item);
    if (!labels.length) return '';
    const all = esc(labels.join(','));
    const owner = ovOwnerMark(item);
    return `${ovIsMine(item) ? '' : ` data-ov-labels="${all}"`} data-ov-labels-all="${all}"${owner ? ` data-ov-labels-by="${esc(owner)}"` : ''}`;
}
/** Unmarked (the viewer's own, or no labels now): the label and every cover Shared put on it (Show, the 18+ gate) come off. */
function ovUnmarkLabels(el) {
    el.removeAttribute('data-ov-labels');
    el.removeAttribute('data-ov-labels-state');
    el.removeAttribute('data-ov-gate-opened');
    if (el.hasAttribute('data-ov-gate')) {
        // ov-labels.js added 'adult' for the 18+ label; a gate the page set for another reason stays.
        el.setAttribute('data-ov-gate', String(el.getAttribute('data-ov-gate')).split(',').map((k) => k.trim()).filter((k) => k && k !== 'adult').join(','));
        if (window.OVGate && typeof window.OVGate.apply === 'function') window.OVGate.apply(el);
    }
    const media = el.querySelector('[data-ov-labels-media]') || el;
    media.classList.remove('ov-labels-cover', 'ov-gate-wait');
    const gate = media.querySelector(':scope > .ov-labels-gate');
    if (gate) gate.remove();
}
/** After the account changes: mark again what is no longer the viewer's own, release what now is. */
function ovSyncLabelOwners(scope) {
    const base = scope && scope.querySelectorAll ? scope : document;
    const me = ovOwnerMark(currentUser);
    for (const el of base.querySelectorAll('[data-ov-labels-all]')) {
        const mine = !!me && el.getAttribute('data-ov-labels-by') === me;
        if (mine) { if (el.hasAttribute('data-ov-labels')) ovUnmarkLabels(el); continue; }
        if (el.hasAttribute('data-ov-labels')) continue;
        el.setAttribute('data-ov-labels', el.getAttribute('data-ov-labels-all'));
        if (el.hasAttribute('data-ov-labels-opened')) el.setAttribute('data-ov-gate-opened', '');
    }
    if (window.OVLabels && typeof window.OVLabels.apply === 'function') window.OVLabels.apply(base);
}
/** The chips, in words; 18+ in the warning colour. */
function ovLabelChips(item) {
    const labels = ovLabelsOf(item);
    if (!labels.length) return '';
    return `<ul class="ovk-labels" aria-label="Content labels">${labels.map((l) => `<li class="ovk-label${l === '18+' ? ' ovk-label--adult' : ''}" data-label="${esc(l)}">${esc(OV_LABEL_NAMES[l])}</li>`).join('')}</ul>`;
}
/** Mark (or unmark) an element already on the page, such as the channel's player. */
function ovMarkLabels(el, item, { opened = false } = {}) {
    if (!el) return;
    const labels = ovLabelsOf(item);
    const owner = ovOwnerMark(item);
    if (labels.length) el.setAttribute('data-ov-labels-all', labels.join(',')); else el.removeAttribute('data-ov-labels-all');
    if (labels.length && owner) el.setAttribute('data-ov-labels-by', owner); else el.removeAttribute('data-ov-labels-by');
    // The thing's own page (the channel's player): hide covers it rather than emptying the page (openvibe-shared 4.94.0).
    el.toggleAttribute('data-ov-labels-opened', Boolean(opened && labels.length));
    if (labels.length && !ovIsMine(item)) el.setAttribute('data-ov-labels', labels.join(','));
    else if (el.hasAttribute('data-ov-labels')) ovUnmarkLabels(el);
    else el.removeAttribute('data-ov-labels-state');
    if (window.OVLabels && typeof window.OVLabels.apply === 'function') window.OVLabels.apply(el);
}
// A sign-in after the page was drawn (a silent one, a refreshed token), a sign-out or a switch: whose is it now.
window.addEventListener('openvibe-auth-changed', () => { try { ovSyncLabelOwners(); } catch { /* labels are a courtesy */ } });
