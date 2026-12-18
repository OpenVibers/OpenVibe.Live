/* Live's optional rotating hero copy. The home paints static prose without this feature;
   neither the eager script nor a cached full hero payload can bypass this revision reader. */
function _cleanAudiences(arr) {
    if (!Array.isArray(arr)) return arr;
    return arr
        .map(s => String(s == null ? '' : s)
            .replace(/^\s*(live\s*-?\s*)?streaming\s+for\s+/i, '')  // strip a baked-in "live streaming for"
            .replace(/^\s*for\s+/i, '')
            .replace(/[\s,.\-–—:]*(for\s+)?(live\s*-?\s*)?stream(ing|ers|s)?\s*$/i, '') // …or a trailing "live streaming"
            .replace(/^["'‘’“”\-\s]+|["'‘’“”\s]+$/g, '')
            .replace(/[.!,;:]+$/, ''))
        .filter(s => s && s.length <= 60 && !/\b(live\s*-?\s*)?stream(ing|s)?\b|\blivestream/i.test(s));
}
let _heroKnownSlogans = null;
let _sloganRefreshInFlight = false;
const _HERO_COPY_PREFIX = 'ov:hero-copy:1:';
function _heroCopyRevision(slogans) {
    if (!Number.isSafeInteger(slogans?.copy_revision) || slogans.copy_revision < 1) return null;
    if (slogans.copy_state === 'reset' && slogans.ai === false && slogans.next_at === null) return slogans.copy_revision;
    if (slogans.copy_state === 'ready' && slogans.ai === true && Number.isSafeInteger(slogans.next_at) && slogans.next_at > 0) return slogans.copy_revision;
    return null;
}
function _heroStoredKeys() {
    return Object.keys(localStorage).flatMap((key) => {
        if (!key.startsWith(_HERO_COPY_PREFIX)) return [];
        const revision = Number(key.slice(_HERO_COPY_PREFIX.length));
        return Number.isSafeInteger(revision) && revision > 0 && key === _HERO_COPY_PREFIX + revision ? [{ key, revision }] : [];
    }).sort((a, b) => b.revision - a.revision);
}
function _heroReadKnownSlogans() {
    try {
        // A key that disappears during enumeration was pruned by another writer with newer copy.
        // Take a fresh snapshot before considering any lower entries.
        for (let attempt = 0; attempt < 2; attempt++) {
            let pruned = false;
            for (const { key, revision } of _heroStoredKeys()) {
                if (revision <= (_heroKnownSlogans?.copy_revision || 0)) break;
                const raw = localStorage.getItem(key);
                if (raw === null) { pruned = true; break; }
                let saved;
                try { saved = JSON.parse(raw); } catch { continue; }
                if (_heroCopyRevision(saved) !== revision) continue;
                _heroKnownSlogans = saved;
                return saved;
            }
            if (!pruned) break;
        }
    } catch { /* blocked storage still has the current tab's last usable copy */ }
    return _heroKnownSlogans;
}
function _heroSlogansAdvance(slogans) {
    const revision = _heroCopyRevision(slogans);
    return revision !== null && revision > (_heroReadKnownSlogans()?.copy_revision || 0);
}
function _heroRememberSlogans(slogans) {
    if (!_heroSlogansAdvance(slogans)) return;
    _heroKnownSlogans = slogans;
    try {
        // Each revision has a separate public, same-origin key. A delayed writer cannot replace
        // a newer reset, even if two tabs read and write at exactly the same time.
        const revision = slogans.copy_revision;
        localStorage.setItem(_HERO_COPY_PREFIX + revision, JSON.stringify(slogans));
        // Prune only after a newer state is durable. A reset also drops withdrawn versioned text.
        for (const { key, revision: old } of _heroStoredKeys()) {
            if (old < (slogans.copy_state === 'reset' ? revision : revision - 2)) localStorage.removeItem(key);
        }
    } catch { /* quota or denied storage; the in-memory revision still fences this tab */ }
}
function _drawSloganCopy(view, incoming) {
    _heroRememberSlogans(incoming);
    const known = _heroReadKnownSlogans();
    const sl = known || ((incoming?.copy_state === 'unavailable' || !incoming) ? view.displayedSlogans : incoming);
    if (view.slogans && sl === view.displayedSlogans) return;
    view.displayedSlogans = sl;
    startHeroRotation(_cleanAudiences(sl?.audiences));
    startHeroQuips(sl?.quips);
    startSloganCountdown(view, sl?.next_at);
}
function _heroAdoptStoredSlogans(view) {
    if (!view || !_heroViewCurrent(view)) return false;
    const known = _heroReadKnownSlogans();
    if (!known || known.copy_revision <= (_heroCopyRevision(view.displayedSlogans) || 0)) return false;
    _drawSloganCopy(view, known);
    return true;
}
window.addEventListener?.('storage', (event) => {
    if (event.key?.startsWith(_HERO_COPY_PREFIX) && event.newValue !== null) _heroAdoptStoredSlogans(_heroView);
});
function _stopSloganTimers(view) {
    if (view.slogans) {
        clearInterval(view.slogans.clock);
        clearTimeout(view.slogans.refresh);
        view.slogans = null;
    }
}
function mountHomeSlogans(view) {
    _heroAdoptStoredSlogans(view);
    let cachedRender = null;
    return {
        apply(slogans, fromCache) {
            if (!_heroViewCurrent(view)) return;
            _heroAdoptStoredSlogans(view);
            const overtaken = cachedRender && view.slogans !== cachedRender && !_heroSlogansAdvance(slogans);
            _drawSloganCopy(view, !fromCache && !overtaken ? slogans : null);
            if (fromCache) cachedRender = view.slogans;
        },
        stop() { _stopSloganTimers(view); },
    };
}

// A static or late batch has no visible countdown. While the home view is current, look for
// recovery at most once a minute, backing off to five. Never make a recovery request in a hidden tab.
function startSloganCountdown(view, nextAt) {
    _stopSloganTimers(view);
    const el = view.timer;
    const render = view.slogans = { clock: null, refresh: null };
    const current = () => _heroViewCurrent(view) && view.slogans === render;
    const scheduleRefresh = (delay = 60_000) => {
        if (!current() || render.refresh !== null) return;
        render.refresh = setTimeout(async () => {
            render.refresh = null;
            if (!current()) return;
            if (document.hidden || _sloganRefreshInFlight) return scheduleRefresh(delay);
            _sloganRefreshInFlight = true;
            try {
                const data = await api('/home/hero');
                if (!current()) return;
                const sl = data?.slogans;
                const adopted = _heroAdoptStoredSlogans(view);
                const legacyAdvance = !adopted && !_heroKnownSlogans && _heroCopyRevision(sl) === null
                    && sl?.ai === true && Number.isSafeInteger(sl.next_at) && sl.next_at > (nextAt || 0);
                if (_heroSlogansAdvance(sl) || legacyAdvance) {
                    _drawSloganCopy(view, sl);
                    return;
                }
                if (adopted) return;
            } catch { /* keep the last visible copy and retry at the slower cadence */ }
            finally { _sloganRefreshInFlight = false; }
            scheduleRefresh(Math.min(delay * 2, 300_000));
        }, delay);
    };
    const pad = (n) => String(n).padStart(2, '0');
    const tick = () => {
        if (!current()) { clearInterval(render.clock); return; }
        const ms = Number.isSafeInteger(nextAt) ? nextAt - Date.now() : 0;
        if (ms <= 0) {
            clearInterval(render.clock);
            render.clock = null;
            scheduleRefresh();
            el.hidden = true;
            el.textContent = '';
            return;
        }
        el.hidden = false;
        const s = Math.floor(ms / 1000) % 60, m = Math.floor(ms / 60000) % 60, h = Math.floor(ms / 3600000);
        const clock = `${pad(h)}:${pad(m)}:${pad(s)}`;
        // Rebuild the line once, then only touch the clock's text.
        let b = el.querySelector('b[data-clock]');
        if (!b) { el.innerHTML = `<i class="fa-solid fa-fire"></i> next fresh batch of memes in <b data-clock></b>`; b = el.querySelector('b[data-clock]'); }
        if (b.firstChild && b.firstChild.nodeType === 3) { if (b.firstChild.data !== clock) b.firstChild.data = clock; }
        else b.textContent = clock;
    };
    if (Number.isSafeInteger(nextAt) && nextAt > Date.now()) render.clock = setInterval(tick, 1000);
    tick();
}
