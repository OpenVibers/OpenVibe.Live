/**
 * watched-cards.js — the creator's own cards on the channel page and the dashboard show "· N watched" beside the
 * public views (Task 26, 12-16). Loaded by the channel and dashboard features only, so the home page never pays for it
 * (Live #1421). Reads Live's media proxy /api/v1/views/counts?real=1 with the person's own token, at most 12 refs a call,
 * cached per person 60 s; a placeholder is drawn only for the signed-in person's own cards.
 */
// Watched counts on the creator's own cards (Task 26, 12-16): read through Live's media proxy
// (/api/v1/views/counts?real=1) with the person's own token, at most 12 refs a call and cached per person 60 s.
// A card only gets the placeholder when the signed-in person is its creator, so other people's cards never ask.
const OV_WATCHED_TTL_MS = 60000;
const OV_WATCHED_MAX_REFS = 12;
const OV_WATCHED_CACHE_MAX = 500;
const _ovWatchedCache = new Map();

function _ovWatchedKey(kind, id) {
    if (kind !== 'vod' && kind !== 'clip') return '';
    const n = String(id == null ? '' : id);
    return /^\d{1,15}$/.test(n) ? `${kind}:${n}` : '';
}
function _ovWatchedToken() {
    if (typeof getStoredAuthToken !== 'function') return '';
    const tok = getStoredAuthToken();
    return tok ? String(tok) : '';
}
function isOwnMediaCard(item, kind, opts = {}) {
    if (!currentUser || !_ovWatchedToken()) return false;
    if (opts.own) return true;
    const myId = currentUser.id != null && Number.isFinite(Number(currentUser.id)) ? Number(currentUser.id) : null;
    const myName = currentUser.username ? String(currentUser.username) : '';
    if (item) {
        if (myId != null && item.user_id != null && Number(item.user_id) === myId) return true;
        if (myName && item.username && String(item.username) === myName) return true;
    }
    return kind === 'vod' && !!(opts.channelOwner && myName && String(opts.channelOwner) === myName);
}
function ownWatchedHTML(kind, item, opts = {}) {
    const key = _ovWatchedKey(kind, item && item.id);
    if (!key || !isOwnMediaCard(item, kind, opts)) return '';
    return `<span class="ov-watched" data-ov-watched="${key}"${opts.line ? ' data-ov-line' : ''}></span>`;
}
function _ovWatchedFill(node, watched) {
    if (!node) return;
    node.textContent = watched == null ? '' : `${node.hasAttribute && node.hasAttribute('data-ov-line') ? '' : ' · '}${ovNumber(Math.max(0, Number(watched) || 0))} watched`;
}
async function hydrateOwnWatched(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    const nodes = Array.from(root.querySelectorAll('[data-ov-watched]'));
    if (!nodes.length) return;
    const token = _ovWatchedToken();
    if (!token) return;
    const nowMs = Date.now();
    const byKey = new Map();
    for (const node of nodes) {
        const key = node.getAttribute('data-ov-watched');
        if (!key) continue;
        if (!byKey.has(key)) {
            if (byKey.size >= OV_WATCHED_MAX_REFS) continue;
            byKey.set(key, []);
        }
        byKey.get(key).push(node);
    }
    const missing = [];
    for (const [key, list] of byKey) {
        const hit = _ovWatchedCache.get(`${token}|${key}`);
        if (hit && nowMs - hit.at < OV_WATCHED_TTL_MS) {
            for (const node of list) _ovWatchedFill(node, hit.watched);
        } else missing.push(key);
    }
    if (!missing.length) return;
    const refs = missing.map((key) => {
        const i = key.indexOf(':');
        return { service: 'media', kind: key.slice(0, i), id: key.slice(i + 1) };
    });
    try {
        const out = await api(`/v1/views/counts?refs=${encodeURIComponent(JSON.stringify(refs))}&real=1`);
        const counts = out && out.counts && typeof out.counts === 'object' ? out.counts : {};
        for (const key of missing) {
            const i = key.indexOf(':');
            const entry = counts[`media:${key.slice(0, i)}:${key.slice(i + 1)}`];
            const real = entry && entry.real && typeof entry.real === 'object' ? entry.real : null;
            const watched = real && real.watched != null && Number.isFinite(Number(real.watched)) ? Math.max(0, Number(real.watched)) : null;
            if (watched != null) {
                _ovWatchedCache.set(`${token}|${key}`, { at: nowMs, watched });
                if (_ovWatchedCache.size > OV_WATCHED_CACHE_MAX) _ovWatchedCache.delete(_ovWatchedCache.keys().next().value);
            }
            for (const node of byKey.get(key) || []) _ovWatchedFill(node, watched);
        }
    } catch { /* watched is extra; a card without it stays as it was */ }
}
