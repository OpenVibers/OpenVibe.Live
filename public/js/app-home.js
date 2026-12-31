/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Live — Home page: hero, live rails, digest, community pulse, Star of OpenVibe, changelog preview.

   Split out of app.js, which every page used to download and parse. This file loads with its
   route (public/features.json); it runs after app.js and relies on app.js globals.
   ═══════════════════════════════════════════════════════════════ */

/** How many of the AI viewers the Watching number counts: '' with none, else "includes N AI viewers", "includes X of N
 *  AI viewers" or "N AI viewers not counted". No included count (a server before it) counts them all, as it did then.
 *  The home's Watching title and the stats panel (stats-nerds.js) both say it with these words. */
function _homeAiCountWords(aiNow, aiIncludedNow) {
    const raw = Math.max(0, Number(aiNow) || 0);
    if (!raw) return '';
    const included = aiIncludedNow == null || aiIncludedNow === '' || !Number.isFinite(Number(aiIncludedNow)) ? raw : Math.max(0, Number(aiIncludedNow));
    if (included >= raw) return `includes ${raw} AI viewers`;
    if (included > 0) return `includes ${included} of ${raw} AI viewers`;
    return `${raw} AI viewers not counted`;
}
/** Title for the Watching reading: the raw AI share stays visible, but only the counted part is said to be included. */
function _homeWatchTitle(aiNow, aiIncludedNow) {
    const words = _homeAiCountWords(aiNow, aiIncludedNow);
    return `Viewers watching right now${words ? ` · ${words}` : ''}`;
}
/**
 * Stale-while-revalidate for public GET payloads.
 *
 * A returning visitor already has last visit's answer sitting in localStorage, and for a feed of
 * clips or a stat board that answer is almost always still right. Rendering it immediately and
 * then reconciling with the live response makes the page look finished on arrival instead of
 * assembling itself over several seconds — which is the whole point of the skeletons, done one
 * better: real content instead of grey bars.
 *
 * The render callback runs at most twice, and the second time only if the response actually
 * differs from what was already drawn, so a warm cache costs one paint rather than two.
 *
 * Only ever used for responses that are identical for every visitor. Anything per-user — the
 * digest, balances, unread counts, auth state — is deliberately not routed through here, and the
 * key includes the signed-in user id so a shared device can never show one account another's
 * cached page.
 */
const _SWR_PREFIX = 'ovswr:';
// Bump when a cached response's shape changes; older records are ignored instead of mis-rendered.
const _SWR_SCHEMA = 2;
/** A category the AI inferred (the server's category_inferred, or a stream row whose effective category is its ai_category) says so (roadmap 33.4). */
function _catInferred(s) { return s && s.category_inferred != null ? !!s.category_inferred : !!(s && s.ai_category && s.ai_category === s.category); }

function _swrKey(path) {
    let uid = 0;
    try { uid = (typeof currentUser !== 'undefined' && currentUser && currentUser.id) || 0; } catch { /* */ }
    return `${_SWR_PREFIX}${uid}:${path}`;
}
/** localStorage is small and shared; keep this to the most recent entries. */
function _swrTrim(max = 40) {
    try {
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(_SWR_PREFIX)) keys.push(k);
        }
        if (keys.length <= max) return;
        const aged = keys.map(k => { let at = 0; try { at = JSON.parse(localStorage.getItem(k)).at || 0; } catch { /* */ } return { k, at }; })
            .sort((a, b) => a.at - b.at);
        for (const { k } of aged.slice(0, keys.length - max)) localStorage.removeItem(k);
    } catch { /* */ }
}
async function apiSWR(path, onData, { ttl = 120000, onFresh, isCurrent, cachePath = path } = {}) {
    const key = _swrKey(cachePath);
    let cached = null;
    try { const raw = localStorage.getItem(key); if (raw) cached = JSON.parse(raw); } catch { /* storage unavailable or corrupt */ }
    if (cached && (cached.v !== _SWR_SCHEMA || typeof cached.at !== 'number' || !cached.d)) cached = null;
    const fresh = cached && (Date.now() - (cached.at || 0)) < ttl;
    // The third argument is when the kept answer was received, for data that says how long it may be shown (AI moments).
    if (fresh) { try { onData(cached.d, true, cached.at); } catch (e) { console.warn('[swr] cached render failed', path, e); } }
    try {
        const live = await api(path);
        if (isCurrent && !isCurrent()) return;
        const same = cached && JSON.stringify(cached.d) === JSON.stringify(live);
        try { localStorage.setItem(key, JSON.stringify({ v: _SWR_SCHEMA, at: Date.now(), d: live })); _swrTrim(); } catch { /* quota or private mode */ }
        if (!fresh || !same) onData(live, false);
        onFresh?.(live);
        return live;
    } catch (err) {
        // Offline or the server is having a moment: whatever we already drew stands.
        if (fresh) return cached.d;
        throw err;
    }
}

/**
 * Open the chat user menu.
 *
 * The chat UI is a lazy feature (public/features.json → chatUI) and this page has no chat of its
 * own, so the menu is not here yet: fetch the chat UI and open the same menu. If it cannot be
 * loaded, fall back to the channel — the name is a link to it.
 */
function ovUserMenu(event) {
    if (typeof showChatContextMenu === 'function') return showChatContextMenu(event);
    const el = event.currentTarget;
    const core = el && el.dataset && el.dataset.coreUsername;
    if (!core) return;
    event.preventDefault();
    if (window.ov && typeof window.ov.load === 'function') {
        window.ov.load('chatUI').then(() => {
            if (typeof showChatContextMenu === 'function') showChatContextMenu(event);
        }).catch(() => { navigate(`/@${core}`); });
        return;
    }
    navigate(`/@${core}`);
}

function ovPutCards(container, html, append) {
    if (!container) return;
    if (!append) { container.innerHTML = html; return; }
    const first = container.children.length;
    container.insertAdjacentHTML('beforeend', html);
    const added = Array.prototype.slice.call(container.children, first);

    // home-fx runs its own scroll-reveal over every .stream-card on the home page and parks each
    // one at opacity 0 until it is scrolled to. That is right for cards the reader is scrolling
    // toward and wrong for cards they just asked for by name. Worse, the two animations fight:
    // when .ov-enter is cleaned up below, a card that had not been revealed yet would drop back
    // to opacity 0 and disappear. Marking these as already revealed makes attachReveal() skip
    // them — it early-returns on .hfx-reveal — and leaves them opaque underneath, so .ov-enter is
    // the only thing animating.
    added.forEach(el => el.classList.add('hfx-reveal', 'is-in'));

    let reduce = false;
    try { reduce = (document.documentElement.getAttribute('data-ov-motion') === 'off'); } catch { /* */ }
    if (reduce) return;
    added.forEach((el, i) => {
        el.classList.add('ov-enter');
        el.style.setProperty('--ov-enter-i', String(Math.min(i, 11)));
    });
    setTimeout(() => added.forEach(el => {
        el.classList.remove('ov-enter');
        el.style.removeProperty('--ov-enter-i');
    }), 1400);
}

/* ── Home Page ────────────────────────────────────────────────── */
// A picture asked for at its shown size that did not come: the whole one, once (Media answers 404 for what it cannot resize).
function _wholeOnce(img, url) {
    if (img.dataset.whole || ovImgW(url, 96) === url) return false;
    img.dataset.whole = '1'; img.src = url; return true;
}
let _heroCopyPaused = false;

// The audience and its activity in a headline line: the page's own, or a measuring copy of it.
function _heroFillLine(line, phrase) {
    const act = line.querySelector('.hero-activity');
    line.querySelector('.hero-rotate').textContent = phrase;
    act.textContent = OVHomeHeroCopy.activity(_heroSloganView?.activities, phrase);
    act.toggleAttribute('data-compact', OVHomeHeroCopy.compactActivity(act.textContent));
}

function _setHeroAudience(copy, phrase) {
    if (!copy.audience.node || !copy.generated || !copy.authored) return;
    // Both versions occupy the same slot from the first paint.
    _heroFillLine(copy.generated, phrase);
    // The words between are drawn anew with every phrase: the line re-centres as a new line, and nothing already on
    // screen moves (Chrome counted the old " for " as a layout shift).
    for (const node of [...copy.generated.childNodes]) if (node.nodeType === Node.TEXT_NODE) node.replaceWith(node.data);
    copy.authored.classList.toggle('is-standby', !!phrase);
    if (phrase) copy.authored.setAttribute('aria-hidden', 'true');
    else copy.authored.removeAttribute('aria-hidden');
    copy.generated.hidden = !phrase;
    if (!_fitHeroHeadline(copy)) _measureHeroCopy(copy);
}

// The line shown takes the size measured for its phrase (null: the authored line); false when that is not measured yet.
function _fitHeroHeadline(copy) {
    const head = !copy.generated.hidden, line = head ? copy.generated : copy.authored, size = copy.fits?.get(head ? copy.audience.node.textContent : null);
    if (size == null) return false;
    line.style.fontSize = size;
    return true;
}

// Shrink each line until it sits in two lines at the current column width and theme font (a long or localized line stops
// at a readable size and wraps on: it's never cut), and keep room for the tallest line of the whole batch, so that a
// rotation never moves what is below; an ordinary batch needs no more than the two lines the styles keep free.
// 12-29: the fit set a size and read the height back, 2 px at a time, and the room showed every phrase in turn and read
// the box: some 90 layouts forced while a phone loaded the home (170 ms at 4x). Now every phrase, at every size the fit
// can try (2 px apart, from the line's own size down to 1.05rem: 16 cover 2.5rem at a 22 px root), goes at once into a
// hidden copy of the line's place (.hero-ruler); the Frame's beat reads them all with one layout, then writes the sizes
// and the room, and the copies go before the frame is drawn. A rotation then only writes the size found for its phrase.
// `all`: a new width, font or text size, when the room of a batch already shown is measured again.
function _measureHeroCopy(copy, all) {
    copy.all ||= all;
    if (copy.queued) return;
    copy.queued = 1;
    queueMicrotask(() => {   // one set of copies for all a task asks
        const place = copy.authored.parentElement, { audience, quip } = copy, lines = new Map(), now = copy.all;
        copy.all = copy.queued = 0;
        copy.rulers?.forEach((r) => r.remove());
        if (!place.isConnected) return;
        const ruler = (box, cls) => box.appendChild(Object.assign(document.createElement('div'), { className: cls + ' hero-ruler', inert: true }));
        const dup = (tape, src) => {
            const line = tape.appendChild(src.cloneNode(true));
            for (const n of [line, ...line.querySelectorAll('[id]')]) n.removeAttribute('id');
            line.removeAttribute('hidden'); line.removeAttribute('style'); line.classList.remove('is-standby');
            return line;
        };
        const heads = ruler(place, 'hero-tagline'), quips = ruler(quip.node?.parentElement || place, '');
        for (const phrase of new Set([copy.generated.hidden ? null : audience.node.textContent, ...audience.values])) {
            lines.set(phrase, Array.from({ length: 16 }, (_, k) => {
                const line = dup(heads, phrase == null ? copy.authored : copy.generated);
                if (phrase != null) _heroFillLine(line, phrase);
                line.style.fontSize = `max(1.05rem, 1em - ${2 * k}px)`;
                return line;
            }));
        }
        // A page someone comes back to shows its last batch: its room stays until an answer brings another, or none.
        const rooms = [[audience, place], [quip, quip.node]].filter(([t, box]) => box && (t.kept !== t.values || now && t.values.length));
        if (quip.node) for (const value of quip.values) dup(quips, quip.node).textContent = value;
        const rulers = copy.rulers = [heads, quips];
        _heroBeat('ov-hero-copy', () => {
            if (copy.rulers !== rulers || !place.clientWidth) return () => rulers.forEach((r) => r.remove());
            const floor = parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.05 + .01, fits = new Map(), heights = new Map();
            const free = heads.getBoundingClientRect().height, height = (el) => el.getBoundingClientRect().height;   // the two lines kept free
            for (const [phrase, sizes] of lines) {
                let k = 0, size, style;
                // a third line, at that size
                while ((size = parseFloat((style = getComputedStyle(sizes[k])).fontSize)) > floor && sizes[k].offsetHeight > 2.5 * parseFloat(style.lineHeight) && k < 15) k++;
                fits.set(phrase, k ? size + 'px' : '');
                heights.set(phrase, Math.max(free, height(sizes[k])));
            }
            const said = [...quips.children].map(height);
            return () => {
                rulers.forEach((r) => r.remove());
                copy.rulers = null;
                copy.fits = fits;
                _fitHeroHeadline(copy);
                for (const [track, box] of rooms) {
                    const all = track === quip ? said : track.values.map((v) => heights.get(v));
                    track.kept = track.values;
                    box.style.removeProperty('min-height');
                    if (all.length && Math.max(...all) > Math.min(...all) + 1) box.style.minHeight = Math.max(...all) + 'px';
                }
            };
        });
    });
}

// The headline and the line under it turn word by word (12-26, the owner: "make this way more animated/effects in a smooth
// seamless way"): the old words lift and dissolve, the new ones rise into focus, and a glint runs over them. Both are drawn
// by copies laid over the line; the line itself holds its words, its place and its name for a screen reader all the while.
// The words change at once; the copies are laid over the line in the Frame's beat, from the box it reads there (12-29:
// read here, it laid out a page that had just changed). The line keeps its box while its words change (its room is kept
// for the tallest), so the old words' copy (taken before the change) and the new ones' sit in the same box.
function _heroGhost(line, at) {
    const ghost = line.cloneNode(true), words = [];
    ghost.removeAttribute('id'); ghost.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    ghost.classList.add('hero-ghost'); ghost.setAttribute('aria-hidden', 'true'); ghost.inert = true;
    Object.assign(ghost.style, { left: `${at.left}px`, top: `${at.top}px`, width: `${at.width}px`, height: `${at.height}px` });
    const walk = document.createTreeWalker(ghost, NodeFilter.SHOW_TEXT), texts = [];
    while (walk.nextNode()) texts.push(walk.currentNode);
    for (const text of texts) {
        text.replaceWith(...text.data.split(/(\s+)/).filter(Boolean).map((part) => {
            if (!part.trim()) return document.createTextNode(part);
            const word = document.createElement('span');
            word.className = 'hero-w'; word.textContent = part; words.push(word);
            return word;
        }));
    }
    return { ghost, words };
}
function _heroTurn(line, old, at, { rise, blur, step, wait = 230 }) {
    const was = _heroGhost(old, at), now = _heroGhost(line, at), moves = [], place = line.parentElement;
    place.append(was.ghost, now.ghost);
    was.words.forEach((w, i) => moves.push(w.animate([{ opacity: 1, transform: 'none', filter: 'blur(0)' }, { opacity: 0, transform: `translateY(-${rise}em)`, filter: `blur(${blur}px)` }],
        { duration: 280, delay: i * step * .3, easing: 'cubic-bezier(.4,0,.8,.5)', fill: 'both' })));
    now.words.forEach((w, i) => {
        moves.push(w.animate([{ opacity: 0, transform: `translateY(${rise}em) scale(.97)`, filter: `blur(${blur}px)` }, { opacity: 1, transform: 'none', filter: 'blur(0)' }],
            { duration: 640, delay: wait + i * step, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'both' }));
        moves.push(w.animate([{ backgroundPosition: '100% 0' }, { backgroundPosition: '0% 0' }], { duration: 820, delay: 560 + i * step * 1.3, easing: 'ease-in-out', fill: 'both' }));
    });
    const all = 560 + now.words.length * step * 1.3 + 820, hold = line.animate([{ opacity: 0 }, { opacity: 0 }], { duration: all });
    let over = false;
    const end = () => {
        if (over) return;
        over = true;
        hold.cancel(); moves.forEach((m) => m.cancel()); was.ghost.remove(); now.ghost.remove();
    };
    hold.onfinish = end;
    return { cancel: end };
}

function _stopHeroCopyTimers(copy) {
    for (const track of copy.tracks) {
        clearInterval(track.timer);
        track.timer = null;
        track.animation?.cancel();
        track.animation = null;
    }
}

// One line of the hero says its next words, with the turn where it can be seen.
function _turnHeroLine(track, timer, line, calm, head) {
    // There's no blank frame preceding a word change. Calm rotates half as often and changes in place; Off and
    // Pause remove both clocks. A headline nobody has in view just changes.
    const old = !calm && line?.animate && !line.hidden && line.cloneNode(true);
    track.show(track.values[track.index]);
    if (old) _heroBeat(head ? 'ov-hero-turn' : track.beat || 'ov-hero-turn-quip', () => {
        const box = line.getBoundingClientRect();
        const at = box.height && box.bottom >= 0 && box.top <= innerHeight && !line.hidden
            && { left: line.offsetLeft, top: line.offsetTop, width: line.offsetWidth, height: line.offsetHeight };
        return at && (() => { if (track.timer === timer) track.animation = _heroTurn(line, old, at, track.turn || (head ? { rise: .5, blur: 9, step: 46 } : { rise: .4, blur: 6, step: 26 })); });
    });
}

const _heroTalks = copy => [copy.audience, copy.quip].some(t => t.node && t.values.length > 1);

function _syncHeroCopy(view) {
    const copy = view.copy;
    _stopHeroCopyTimers(copy);
    const motion = document.documentElement.dataset.ovMotion;
    // The device's own setting decides only for Auto: someone who chose Full gets Full.
    const calm = motion === 'reduced' || (motion !== 'full' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const stopped = _heroCopyPaused || motion === 'off';
    for (const track of copy.tracks) {
        if (!track.node) continue;
        // Show the first confirmed AI text even in Off. While stopped, don't replace visible
        // text on subsequent polls: keep the newest list queued until the person resumes.
        if (track.next && (!stopped || !track.values.length)) {
            track.values = track.next;
            track.next = null;
            track.index = Math.max(0, track.values.indexOf(track.node.textContent));
            track.show(track.values[track.index]);
        }
        if (track === copy.way && !_heroTalks(copy)) {   // no lines that turn, so no Pause either: Go live names the browser,
            const k = track.held ? Math.max(0, track.values.indexOf(track.held.dataset.way)) : 0;   // or the way held
            if (track.index !== k) track.show(track.values[track.index = k]);
            continue;
        }
        if (stopped || track.values.length < 2) continue;
        const timer = track.timer = setInterval(function rotateHeroCopy() {
            if (track.timer !== timer || track.held || !_heroSlogansCurrent(view)) return;
            const turn = (index) => {
                track.index = index;
                track.animation?.cancel();
                track.animation = null;
                const head = track === copy.audience;
                _turnHeroLine(track, timer, head ? copy.generated : track.node, calm, head);
            };
            if (track === copy.way && track.index && _heroResting()) return turn(0);   // Go live rests at the browser
            if (document.hidden || _heroResting()) return;
            turn((track.index + 1) % track.values.length);
        }, track.interval * (calm ? 2 : 1));
    }
    if (copy.authored && copy.tracks.some(t => t.node && t.kept !== t.values)) _measureHeroCopy(copy);
    if (copy.button) {
        copy.button.hidden = motion === 'off' || !_heroTalks(copy);
        copy.button.setAttribute('aria-pressed', String(_heroCopyPaused));
        copy.button.firstElementChild.dataset.ovIcon = _heroCopyPaused ? 'play' : 'pause';
    }
}

function _mountHeroCopy(view) {
    const find = id => view.page.querySelector('#' + id);
    const none = [];
    const track = (id, interval) => ({ node: find(id), interval, values: none, kept: none, index: 0 });
    const audience = track('hero-rotate', 5200);
    const quip = track('hero-quip', 6800);
    // The third track (the owner, 12-31: "make this text change … since there is many dif ways to stream"): the words behind
    // Go live are the ways under it, one after the other; the way they name is marked there, and a way a hand or the
    // keyboard is on is named at once and stays.
    const way = track('hero-way', 2400), ways = [...view.page.querySelectorAll('.hero-methods a[data-way]')];
    way.values = way.kept = ways.map(a => a.dataset.way);
    way.beat = 'ov-hero-turn-way';
    way.turn = { rise: .7, blur: 3, step: 40, wait: 90 };   // small words: Go live never stands alone for long
    way.show = words => { way.node.textContent = words; ways.forEach(a => a.classList.toggle('is-way', a.dataset.way === words)); };
    const copy = view.copy = {
        audience, quip, way, tracks: [audience, quip, way], button: find('hero-copy-pause'),
        authored: find('hero-tagline-static'), generated: find('hero-tagline-generated'),
    };
    const fit = () => { if (copy.authored) _measureHeroCopy(copy, 1); };
    if (copy.authored) {
        let width = 0;
        copy.resize = new ResizeObserver(([box]) => {   // a new height is its own doing: only a new width is news
            if (box.contentRect.width === width) return;
            const first = !width;
            width = box.contentRect.width;
            if (!first || !copy.fits) fit();   // its first width is the one measured at the start, unless that found none
        });
        fit();
        copy.resize.observe(copy.authored.parentElement);
        // Asking for document.fonts.ready brings the page's styles up to date: it is asked in the beat (12-29: 130 ms at 4x).
        _heroBeat('ov-hero-fonts', () => { document.fonts.ready.then(() => { if (_heroSlogansCurrent(view)) fit(); }); });
    }
    audience.show = phrase => _setHeroAudience(copy, phrase);
    quip.show = phrase => { quip.node.textContent = phrase; };
    copy.sync = () => _syncHeroCopy(view);
    copy.toggle = () => { _heroCopyPaused = !_heroCopyPaused; copy.sync(); };
    copy.button?.addEventListener('click', copy.toggle);
    if (way.node && ways.length) { way.index = Math.max(0, way.values.indexOf(way.node.textContent)); way.show(way.values[way.index]); }
    // A hand and the keyboard hold apart: the hand's way is named while it is there, and when it leaves the way the
    // keyboard is still on comes back; only when neither holds does the change go on.
    const hold = () => {
        const a = way.held = way.hand || way.key || null;
        const k = a ? ways.indexOf(a) : _heroTalks(copy) ? way.index : 0;   // let go with no lines that turn: the browser again
        if (k !== way.index) { way.index = k; way.animation?.cancel(); way.animation = null; way.show(way.values[k]); }
    };
    for (const a of way.node ? ways : []) {
        a.addEventListener('pointerenter', () => { way.hand = a; hold(); });
        a.addEventListener('focus', () => { way.key = a; hold(); });
        a.addEventListener('pointerleave', () => { if (way.hand === a) way.hand = null; hold(); });
        a.addEventListener('blur', () => { if (way.key === a) way.key = null; hold(); });
    }
    copy.display = () => { copy.sync(); fit(); };   // a new text size or theme font needs its own room
    window.addEventListener('ov:display', copy.display);
}


// ── Hero stats bar (animated count-up) ──────────────────────────
/**
 * Run a DOM change and animate the container from its old height to its new one.
 *
 * Expanding or collapsing a panel by toggling `hidden` makes everything below it jump by however
 * tall the panel is. Measuring before and after, pinning the old height and transitioning to the
 * new one turns that into a movement the eye can follow. The height is pinned only for the length
 * of the animation, so the panel can still grow freely afterwards.
 *
 * `entering` is the block being revealed; it fades up while the height changes, so the swap reads
 * as one movement rather than a resize plus a pop.
 */
function animateHeightChange(wrap, mutate, opts = {}) {
    const { duration = 420, entering = null } = opts;
    const reduced = window.matchMedia && (document.documentElement.getAttribute('data-ov-motion') === 'off');
    if (!wrap || reduced) { try { mutate(); } catch { /* */ } return; }
    const h0 = wrap.offsetHeight;
    try { mutate(); } catch { /* */ }
    const h1 = wrap.offsetHeight;
    if (h0 === h1) return;
    clearTimeout(wrap._ovHeightTimer);
    wrap.classList.add('is-swapping');
    wrap.style.height = `${h0}px`;
    if (entering) { entering.classList.remove('is-entering'); void entering.offsetWidth; entering.classList.add('is-entering'); }
    requestAnimationFrame(() => { wrap.style.height = `${h1}px`; });
    wrap._ovHeightTimer = setTimeout(() => {
        wrap.style.height = '';
        wrap.classList.remove('is-swapping');
        if (entering) entering.classList.remove('is-entering');
    }, duration + 40);
}

/* The pair under a tile (12-11, the owner on the home stats: "1.1k what? Like how much time? … these percentages look
   weird … fill up the bottom space half and half … make it all consistent"). Every tile ends in the same two equal
   halves across its width, flat: on the left what happened (the 7 days' gain, "7 days", or the 24-hour average), on
   the right how it compares (an arrow and a percentage, "new", "quiet"). The legend under the strip says it in words
   once; the tooltip spells out both numbers. */
function _heroHalf(cls, html) { return { cls, html }; }
function _heroPairHTML(tip, left, right) {
    const half = (h) => `<span class="hsp ${h.cls}">${h.html}</span>`;
    return `<span class="hero-stat-delta hero-stat-pair" title="${esc(tip)}">${half(left)}${right ? half(right) : ''}</span>`;
}
/** The comparison half: an arrow and a percentage against the seven days before; null when there is no week before. */
function _heroTrendHalf(w, pw) {
    w = Number(w); pw = Number(pw);
    if (!Number.isFinite(w) || !Number.isFinite(pw)) return null;
    if (pw === 0) return w > 0 ? _heroHalf('is-new', 'new') : null;
    const pct = Math.round(((w - pw) / pw) * 100);
    if (pct === 0) return _heroHalf('is-flat', '<i></i>0%');
    return _heroHalf(pct > 0 ? 'is-up' : 'is-down', `<i></i>${Math.abs(pct)}%`);
}

function _baselineDeltaHTML(now, avg, peak, window = '24h', shownNow = now) {
    const n = Number(now) || 0;
    const shown = Number.isFinite(Number(shownNow)) ? Number(shownNow) : n;
    const a = Number(avg);
    const fmtAvg = (v) => (v < 10 ? String(Math.round(v * 10) / 10) : _fmtCount(Math.round(v)));
    const shownWords = `${_fmtCount(shown)} right now${shown !== n ? ` (${_fmtCount(n)} with all AI viewers)` : ''}`;
    if (!Number.isFinite(a) || a <= 0) {
        const tip = n > 0 ? `${shownWords} — nothing recorded in the last ${window}` : `Nothing in the last ${window}`;
        return _heroPairHTML(tip, _heroHalf('is-flat', '24 h'), _heroHalf(n > 0 ? 'is-up' : 'is-flat', n > 0 ? 'first' : 'quiet'));
    }
    const bits = [shownWords, `${fmtAvg(a)} on average over the last ${window}`];
    if (Number.isFinite(Number(peak))) bits.push(`peak ${_fmtCount(Math.round(peak))}`);
    const left = _heroHalf('is-flat', `avg ${fmtAvg(a)}`);
    // Nobody right now is not a crash: "-100%" in red read as broken on a quiet hour.
    if (n === 0) return _heroPairHTML(bits.join(' · '), left, _heroHalf('is-flat', 'quiet'));
    const pct = Math.round(((n - a) / a) * 100);
    return _heroPairHTML(bits.join(' · '), left, _heroHalf(pct > 0 ? 'is-up' : pct < 0 ? 'is-down' : 'is-flat', `<i></i>${Math.abs(pct)}%`));
}

/**
 * The pill of a number that already is a seven-day window (people who chatted this week): only how it compares with
 * the week before. "+66 7d" under a chip reading 66 said the same number twice.
 */
function _heroWindowDeltaHTML(w, pw) {
    if (w == null || pw == null) return '';
    w = Number(w); pw = Number(pw);
    if (!Number.isFinite(w) || !Number.isFinite(pw)) return '';
    const trend = _heroTrendHalf(w, pw);
    if (!trend) return '';
    return _heroPairHTML(`${_fmtCount(w)} in the last 7 days, against ${_fmtCount(pw)} the seven days before`, _heroHalf('is-flat', '7 days'), trend);
}
/** A running total's pair: what the last 7 days added, and how that compares with the 7 days before. */
function _heroRecentDeltaHTML(rec, u = '') {
    if (!rec) return '';
    const w = rec.w == null ? NaN : Number(rec.w);
    const pw = rec.pw == null ? NaN : Number(rec.pw);
    if (!Number.isFinite(w)) return '';
    if (w === 0 && !Number.isFinite(pw)) return '';
    const prev = Number.isFinite(pw) ? `, against ${_fmtCount(pw)}${u} the seven days before` : '';
    const amount = w === 0 ? '0' : `${w > 0 ? '+' : '-'}${_fmtCount(Math.abs(w))}${u}`;
    return _heroPairHTML(`${_fmtCount(Math.abs(w))}${u} in the last 7 days${prev}`,
        _heroHalf(w === 0 ? 'is-flat' : w > 0 ? 'is-up' : 'is-down', `<b>${amount}</b>`), _heroTrendHalf(w, pw));
}

function _heroStatFmt(n) {
    n = Math.max(0, Math.round(n || 0));
    if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1).replace(/\.0$/, '') + 'M';
    if (n >= 100000) return Math.round(n / 1000) + 'k';
    return n.toLocaleString();
}
function _heroCountUp(el, target) {
    const dur = 1100, start = performance.now();
    const step = (now) => {
        if (Number(el.dataset.n) !== target) return;
        const t = Math.min(1, (now - start) / dur);
        el.textContent = _heroStatFmt(target * (1 - Math.pow(1 - t, 3)));
        if (t < 1) requestAnimationFrame(step); else el.textContent = _heroStatFmt(target);
    };
    requestAnimationFrame(step);
}
/* "Right now": the live numbers, and with nobody live what there is instead (home-hero-copy.js `now`, which the server's
   first paint draws with too). Without that script, or an answer from before it, the live numbers alone as before. */
function _heroNowSection(row, spark, quiet) {
    if (window.OVHomeHeroCopy && OVHomeHeroCopy.now) return OVHomeHeroCopy.now.section(row, spark, quiet || null);
    return `<section class="hsd-now" aria-label="Right now"><h3><span class="hsd-pulse" aria-hidden="true"></span>Right now</h3><div class="hsd-now-row">${row}</div>${spark}</section>`;
}
function renderHeroStats(stats) {
    try { _renderHeroStats(stats); }
    catch (err) {
        // Keep the server-rendered stats if the enhancement fails.
        console.error('[hero] stat board failed to render', err);
    }
}
function _renderHeroStats(stats) {
    const wrap = document.getElementById('hero-stats');
    if (!wrap || !stats) return;
    // One stat BOARD: every themed group is a full-width row (kicker on the left, chips
    // on a shared column grid), so rows line up edge to edge instead of floating as
    // differently-sized islands. Chips keep short uniform labels (full meaning in the
    // title tooltip) so a long label never dwarfs its number.
    const R = stats.recent || {};
    // Declared here, above every use: both the full board and the headline strip read it, and the
    // board is built first. A const declared between them is a temporal dead zone, which is how
    // this function came to render an empty board twice today.
    const CC = stats.concurrency || {};
    // Whether OpenVibe is taking money at all (the server's answer, from Billing). No answer counts as closed.
    const moneyOpen = stats.paymentsOpen === true;
    const groups = [];

    // ── Right now ────────────────────────────────────────────────
    // Every number appears once on the board. Visitors and "anons" were the same table (each new address is given an
    // anon name) shown twice, so they are one chip; the weekly figures say only how they compare with the week before.
    const now = [
        { key: 'liveNow', metric: 'liveNow', deltaHTML: _baselineDeltaHTML(stats.liveNow, CC.liveAvg24h, CC.livePeak24h), cls: stats.liveNow > 0 ? 'hero-stat--live' : '', icon: stats.liveNow > 0 ? 'fa-circle' : 'fa-circle-dot', num: stats.liveNow, label: 'Live', title: stats.liveNow > 0 ? 'Streams live right now' : 'Nobody is live right now — check Recently Online below' },
        { key: 'viewersNow', metric: 'viewersNow', deltaHTML: _baselineDeltaHTML(stats.viewersAnalyticsNow ?? stats.viewersNow, CC.viewersAvg24h, CC.viewersPeak24h, '24h', stats.viewersNow), cls: stats.viewersNow > 0 ? 'hero-stat--live' : '', icon: 'fa-eye', num: stats.viewersNow, label: 'Watching', ai: Number(stats.aiViewersNow) || 0, aiIncluded: stats.aiViewersIncludedNow, title: _homeWatchTitle(stats.aiViewersNow, stats.aiViewersIncludedNow) },
        { key: 'weeklyActive', icon: 'fa-fire', num: stats.weeklyActive, label: 'Chatted', title: 'People who chatted in the last 7 days', desc: 'Distinct chatters in the last 7 days: signed-in people, anons and chatters relayed from Twitch, Kick and YouTube, each counted once.', metric: 'active', deltaHTML: _heroWindowDeltaHTML(stats.weeklyActive, stats.prevWeeklyActive) },
        ...(stats.streamedWeek != null ? [{ key: 'streamedWeek', icon: 'fa-tower-broadcast', num: stats.streamedWeek, label: 'Went live', title: 'People who went live in the last 7 days', deltaHTML: _heroWindowDeltaHTML(stats.streamedWeek, stats.prevStreamedWeek) }] : []),
    ];
    // Viewers over the last 24 hours (5-minute samples): trends read better than a snapshot. It opens the
    // Watching chart on its last 24 hours.
    const trend = Array.isArray(stats.viewerTrend) ? stats.viewerTrend : [];
    if (trend.length >= 2 && trend.some(t => (t.viewers || 0) > 0)) {
        const max = Math.max(...trend.map(t => t.viewers || 0), 1);
        const aiPeak = Math.max(0, ...trend.map(t => Number(t.ai_viewers) || 0));
        const aiNow = Math.max(0, Number(trend[trend.length - 1].ai_viewers) || 0);
        const aiNote = aiPeak > 0 ? ` · includes up to ${aiPeak} AI viewers` : '';
        const W = 220, H = 34;
        const xy = trend.map((t, i) => [(i / (trend.length - 1) * W).toFixed(1), (H - 2 - ((t.viewers || 0) / max) * (H - 6)).toFixed(1)]);
        const line = xy.map(p => p.join(',')).join(' ');
        const area = `M0,${H} L${xy.map(p => p.join(',')).join(' L')} L${W},${H} Z`;
        const tip = { label: 'Viewers, last 24 hours', title: `Viewers watching over the last 24 hours, sampled every 5 minutes · peak ${max}${aiNote}`, metric: 'viewersNow' };
        now.push({
            spark: true,
            html: `<div class="hero-stat hero-stat--spark hero-stat--clickable" data-metric="viewersNow" data-days="1" data-tip="${esc(JSON.stringify(tip))}" role="button" tabindex="0" aria-label="Viewers over the last 24 hours, peak ${max}${aiPeak > 0 ? `, includes up to ${aiPeak} AI viewers` : ''} — show over time">
                <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
                    <path d="${area}" class="hero-spark-area"/>
                    <polyline points="${line}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
                </svg><span class="hero-stat-label">Viewers · 24h · peak ${max}${aiNow > 0 ? ` · ${aiNow} AI now` : ''}</span></div>`,
        });
    }
    groups.push({ kicker: 'Right now', icon: 'fa-bolt', rows: now });

    // ── Community ────────────────────────────────────────────────
    groups.push({
        kicker: 'Community', icon: 'fa-people-group', rows: [
            { key: 'anons', icon: 'fa-user-plus', num: stats.anons, label: 'Visitors', metric: 'visitors', title: 'Addresses that have visited Live', desc: 'Each new address that visits Live is given an anonymous name (anon1234), so this counts visits from new addresses: no account, no tracking. A phone that changes networks counts again, so it is more than the number of people.', recent: R.anons },
            { key: 'users', icon: 'fa-users', num: stats.users, label: 'Accounts', metric: 'users', title: 'People with an account on OpenVibe.Live', recent: R.users },
            { key: 'streamers', recent: R.streamers, icon: 'fa-satellite-dish', num: stats.streamers, label: 'Streamers', metric: 'streamers', title: 'People who have gone live here', desc: `People who have gone live here. "+" is new streamers: people whose first stream was in that window.${stats.streamedWeek != null ? ` ${_fmtCount(stats.streamedWeek)} went live in the last 7 days.` : ''}` },
            { icon: 'fa-heart', num: stats.follows, label: 'Follows', metric: 'follows', title: 'Channel follows', recent: R.follows },
            { key: 'chatMessages', icon: 'fa-comments', num: stats.chatMessages, label: 'Messages', metric: 'messages', title: 'Chat messages sent', recent: R.messages },
            { key: 'hoursWatched', recent: R.hoursWatched, unit: 'h', icon: 'fa-couch', num: stats.hoursWatched, label: 'Hours watched', metric: 'hoursWatched', title: 'Hours people have spent watching streams here' },
        ],
    });

    // ── Economy ──────────────────────────────────────────────────
    // While Billing says payments are closed the board carries no money figure: a number that stands at zero, or a
    // card that asks somebody to tip, would be false while nobody can pay. OpenCoins and channel points stay under
    // a plain name; the four money numbers come back the day Billing says payments open.
    // With payments open the money four count from the Vibes relaunch: while all four are zero they are one chip
    // ("none yet since 17 Oct"), not four bare zeros that read as a dead site. Nothing is hidden.
    const money = [
        { icon: 'fa-hand-holding-dollar', num: stats.vibesTipped, label: 'Vibes tipped', metric: 'vibes', title: 'Vibes tipped to streamers (100 Vibes = $1), on Live, PowerChat and OpenVibe.Tips', recent: R.vibes },
        { recent: R.supporters, icon: 'fa-hand-holding-heart', num: stats.supporters, label: 'Supporters', metric: 'supporters', title: 'People who have tipped a streamer' },
        { icon: 'fa-cart-shopping', num: stats.vibesBought, label: 'Vibes bought', metric: 'vibesBought', title: 'Vibes bought with real money (PowerChat, card, PayPal, crypto)', recent: R.vibesBought },
        { icon: 'fa-star', num: stats.activeSubs, label: 'Subs', metric: 'subs', title: 'Active channel subscriptions', recent: R.subs },
    ];
    const moneyFresh = money.every(r => r.num === 0);
    const since = stats.economySince && !isNaN(Date.parse(stats.economySince))
        ? new Date(stats.economySince + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '';
    const freshTip = { label: 'Tips and subs', title: `No tips, supporters, Vibes bought or subscriptions yet${since ? ` since the Vibes relaunch on ${since}` : ''}. Tip a streamer from their channel: the first one brings these four numbers back.`, desc: '', recent: null, metric: null };
    const fresh = {
        html: `<div class="hero-stat hero-stat--fresh" data-tip="${esc(JSON.stringify(freshTip))}"><i class="fa-solid fa-hand-holding-heart"></i><div class="hero-stat-meta"><span class="hero-stat-word">None yet</span><span class="hero-stat-label">Tips and subs${since ? ` · since ${esc(since)}` : ''}</span></div></div>`,
    };
    groups.push({
        kicker: moneyOpen ? 'Economy' : 'Coins and points', icon: 'fa-coins', rows: [
            ...(moneyOpen ? (moneyFresh ? [fresh] : money) : []),
            // OpenCoins are network-wide; channel points below are per channel. Shown only when the wallet service
            // answered: zeroed chips would read as "nobody has any". (Coins held was coins earned less 50 spent: gone.)
            ...(stats.coinsEarned != null ? [
                { recent: R.coinsEarned, icon: 'fa-circle-dollar-to-slot', num: stats.coinsEarned, label: 'Coins earned', title: 'OpenCoins earned across the whole network — the site-wide currency you get for watching, chatting and using the tools', desc: `OpenCoins earned across the whole network: the site-wide currency you get for watching, chatting and using the tools.${stats.coinsCirculating != null ? ` ${_fmtCount(stats.coinsCirculating)} are in wallets right now.` : ''}` },
                { recent: R.coinsSpent, icon: 'fa-basket-shopping', num: stats.coinsSpent, label: 'Coins spent', title: 'OpenCoins spent on emotes, themes, cosmetics and sounds' },
                { recent: R.coinHolders, icon: 'fa-wallet', num: stats.coinHolders, label: 'Wallets', title: 'People holding OpenCoins' },
            ] : []),
            { icon: 'fa-coins', num: stats.pointsEarned, label: 'Points earned', metric: 'points', title: 'Channel points earned by viewers (watching, chatting, following) — per channel, unlike OpenCoins', recent: R.points },
            { icon: 'fa-gift', num: stats.pointsSpent, label: 'Points spent', metric: 'pointsSpent', title: `Channel points spent on rewards · ${_fmtCount(stats.redemptions || 0)} rewards redeemed`, recent: R.pointsSpent, sub: stats.redemptions ? `${_fmtCount(stats.redemptions)} rewards` : '' },
            ...(moneyOpen ? [{ recent: R.goals, icon: 'fa-bullseye', num: stats.goalsActive, label: 'Goals', title: `Donation goals running now · ${stats.goalsReached || 0} reached so far`, sub: stats.goalsReached ? `${_fmtCount(stats.goalsReached)} reached` : '' }] : [
                { icon: 'fa-gift', num: stats.redemptions, label: 'Point rewards redeemed', title: 'Rewards people reached with channel points' },
            ]),
        ],
    });

    // ── Archive ──────────────────────────────────────────────────
    groups.push({
        kicker: 'Archive', icon: 'fa-box-archive', rows: [
            { key: 'liveSessions', icon: 'fa-tower-broadcast', num: stats.liveSessions, label: 'Streams', metric: 'sessions', title: 'Streams started here, all time', recent: R.sessions },
            { icon: 'fa-film', num: stats.vods, label: 'VODs', metric: 'vods', title: 'Recorded videos', recent: R.vods },
            { icon: 'fa-scissors', num: stats.clips, label: 'Clips', metric: 'clips', title: 'Clips created', recent: R.clips },
            { icon: 'fa-clock', num: stats.streamHours, label: 'Hours archived', metric: 'hours', title: 'Hours of video kept in the archive', recent: R.hours, unit: 'h' },
            { icon: 'fa-brain', num: stats.aiMemories, label: 'AI moments', metric: 'aiMoments', title: 'Moments the AI remembers across every stream', recent: R.aiMoments },
            // The emotes series is gone (OpenVibe.Chat owns the table; Live stopped reading it in T3
            // N+2), so the chip and its chart are skipped — `stats.emotes` is null, the same "no series"
            // signal the OpenCoins chips use. No other markup changes.
            ...(stats.emotes != null ? [
                { recent: R.emotes, icon: 'fa-face-grin-squint', num: stats.emotes, label: 'Emotes', metric: 'emotes', title: 'Custom channel emotes uploaded' },
            ] : []),
            { icon: 'fa-paste', num: stats.pastes, label: 'Pastes', metric: 'pastes', title: `${stats.pasteText || 0} text · ${stats.pasteImages || 0} image pastes`, sub: (stats.pasteText != null && stats.pasteImages != null) ? `${_fmtCount(stats.pasteText)} txt · ${_fmtCount(stats.pasteImages)} img` : '' },
        ],
    });

    // Rolling-window deltas: the small sub-line is "+N in 7d" (was the cryptic "+N wk"); the
    // custom tooltip (data-tip, see _heroTooltip) spells out 24h / 7d / 30d and what the
    // number means. Every chip with a series behind it is clickable → over-time chart.
    const recSub = (rec, u = '') => (rec && rec.w > 0) ? `+${_fmtCount(rec.w)}${u} in 7d` : '';
    /**
     * The seven-day picture on a chip: how much it moved, and whether that beat the week before.
     *
     * One number on its own says nothing — "+2 this week" could be a record or a collapse. So the
     * pill carries both: the gain over the last seven days, and next to it the change against the
     * seven days before that, as a percentage. The triangle is drawn in CSS rather than set as an
     * icon glyph, so it stays crisp and tiny at this size.
     *
     * `rec` is { w, pw }: this window and the one before it. Either may be absent, and the pill
     * degrades to whichever half it has rather than disappearing.
     */
    /**
     * The two instantaneous readings — streams live and people watching — against what's normal.
     *
     * A seven-day total makes no sense for a reading, but "busier than usual" does, and the
     * five-minute sampler has a week of history to compare against. Averages ignore samples where
     * nothing was happening, so an empty night doesn't make every afternoon look like a record.
     */
    const recDelta = _heroRecentDeltaHTML;
    const chip = (r) => {
        if (r.html) return r.html; // pre-rendered chips (the sparkline)
        const sub = r.sub || recSub(r.recent, r.unit || '');
        const tip = {
            label: r.label, title: r.title || '', desc: r.desc || '',
            recent: r.recent ? { d: r.recent.d, w: r.recent.w, m: r.recent.m, unit: r.unit || '' } : null,
            metric: r.metric || null,
        };
        const unknown = (r.key === 'chatMessages' || r.key === 'weeklyActive') && !Number.isFinite(r.num);
        const clickable = !!r.metric;
        const aiNow = Number(r.ai) || 0;
        // The counted part rides beside the raw share, so the stats panel can say how many are counted; none from the server: all.
        const aiIncluded = r.aiIncluded == null || !Number.isFinite(Number(r.aiIncluded)) ? aiNow : Math.max(0, Number(r.aiIncluded));
        const aiSpan = r.metric === 'viewersNow' ? ` <span class="hero-stat-ai" data-ai="${aiNow}" data-ai-included="${aiIncluded}"${aiNow > 0 ? '' : ' hidden'}>· ${aiNow} AI</span>` : '';
        const aria = r.metric === 'viewersNow' ? `${r.label}${aiNow > 0 ? ` · ${aiNow} AI` : ''} — show over time` : `${r.label} — show over time`;
        return `<div class="hero-stat ${r.cls || ''} ${clickable ? 'hero-stat--clickable' : ''}" ${r.key ? `data-stat="${r.key}"` : ''} data-tip="${esc(JSON.stringify(tip))}" ${clickable ? `data-metric="${r.metric}" role="button" tabindex="0" aria-label="${esc(aria)}"` : ''}><i class="fa-solid ${r.icon}"></i><div class="hero-stat-meta"><span class="hero-stat-num" ${unknown ? 'aria-label="Unavailable"' : `data-n="${r.num || 0}"`}>${unknown ? '—' : _heroStatFmt(r.num || 0)}</span><span class="hero-stat-label">${r.label}${aiSpan}${clickable ? ' <i class="fa-solid fa-chart-line hero-stat-chart-hint"></i>' : ''}</span>${sub && !r.recent ? `<span class="hero-stat-sub">${sub}</span>` : ''}</div>${unknown ? '' : r.deltaHTML || recDelta(r.recent, r.unit || '')}</div>`;
    };
    // The full board is four groups and two dozen chips. Shown by default it pushed every live
    // stream on the site below the fold, and because it only arrives once the stats request lands
    // it was also the single biggest source of layout shift on the page — the content underneath
    // jumped down by the height of the whole board, several seconds in.
    //
    // So: a fixed-height headline strip by default, the full board one tap away. The strip's
    // height is reserved in CSS, so filling it in moves nothing.
    // Seven live numbers, three to a row. These are the ones that move — every other number on
    // the board is an all-time total that changes once an hour at best, so it lives under the
    // toggle. Each is keyed so the poller below can roll it to a new value without a re-render.
    const HEADLINE = [
        { key: 'liveNow', metric: 'liveNow', icon: stats.liveNow > 0 ? 'fa-circle' : 'fa-circle-dot', cls: stats.liveNow > 0 ? 'hero-stat--live' : '', num: stats.liveNow, label: 'Live', title: 'Streams live right now', deltaHTML: _baselineDeltaHTML(stats.liveNow, CC.liveAvg24h, CC.livePeak24h) },
        { key: 'viewersNow', metric: 'viewersNow', icon: 'fa-user-group', cls: stats.viewersNow > 0 ? 'hero-stat--live' : '', num: stats.viewersNow, label: 'Watching', ai: Number(stats.aiViewersNow) || 0, aiIncluded: stats.aiViewersIncludedNow, title: _homeWatchTitle(stats.aiViewersNow, stats.aiViewersIncludedNow), deltaHTML: _baselineDeltaHTML(stats.viewersAnalyticsNow ?? stats.viewersNow, CC.viewersAvg24h, CC.viewersPeak24h, '24h', stats.viewersNow) },
        { key: 'weeklyActive', metric: 'active', icon: 'fa-fire', num: stats.weeklyActive, label: 'Chatted', title: 'People who chatted in the last 7 days', deltaHTML: _heroWindowDeltaHTML(stats.weeklyActive, stats.prevWeeklyActive) },
        { key: 'anons', metric: 'visitors', icon: 'fa-user-plus', num: stats.anons, label: 'Visitors', title: 'Addresses that have visited Live (each is given an anon name)', recent: R.anons },
        { key: 'chatMessages', metric: 'messages', icon: 'fa-comments', num: stats.chatMessages, label: 'Messages', title: 'Chat messages sent, all time', recent: R.messages },
        { key: 'streamers', metric: 'streamers', icon: 'fa-satellite-dish', num: stats.streamers, label: 'Streamers', title: 'People who have gone live here ("+" is new streamers)', recent: R.streamers },
        { key: 'liveSessions', metric: 'sessions', icon: 'fa-tower-broadcast', num: stats.liveSessions, label: 'Streams', title: 'Streams started here, all time', recent: R.sessions },
        { key: 'users', metric: 'users', icon: 'fa-user-group', num: stats.users, label: 'Accounts', title: 'People with an account on OpenVibe.Live', recent: R.users },
        { key: 'hoursWatched', metric: 'hoursWatched', icon: 'fa-couch', num: stats.hoursWatched, label: 'Watch hrs', title: 'Hours people have spent watching streams here', recent: R.hoursWatched, unit: 'h' },
    ];
    // 12-20 (the owner: "now super ugly and too long and not showing all the cool stats it used to show … improve, add
    // more stats, organize and think about layout better and improve both desktop and mobile"): one compact dashboard.
    // "Right now" (live, watching, chatted this week and the 24-hour viewers line) sits beside a dense grid of twelve
    // totals, each with its week, instead of nine tall tiles in three labelled rows; the full board stays one tap away.
    const byKey = (k) => HEADLINE.find((x) => x.key === k);
    const byLabel = (label) => groups.flatMap((g) => g.rows).find((r) => r && r.label === label);
    const spark = now.find((r) => r.spark);
    const GRID = [byKey('anons'), byKey('users'), byKey('streamers'), byLabel('Follows'), byKey('chatMessages'), byKey('hoursWatched'),
        byKey('liveSessions'), byLabel('VODs'), byLabel('Clips'), byLabel('AI moments'), byLabel('Hours archived'),
        // The economy cell: tips once there are any; before that the coins the wallet reported, else channel points when
        // that number exists; never a zero for a number nobody answered (12-20 review).
        (moneyOpen && Number(stats.vibesTipped) > 0 && byLabel('Vibes tipped'))
            || (stats.coinsEarned != null && byLabel('Coins earned'))
            || (stats.pointsEarned != null && byLabel('Points earned'))
            || null].filter(Boolean);
    // Always starts collapsed. Persisting "expanded" meant every reload rendered and counted up
    // two dozen extra chips before the page had finished loading, for a view the reader asked for
    // once, days ago. The toggle still holds for as long as they're on the page.
    const open = false;
    wrap.innerHTML = `
        <div class="hero-stat-strip hsd">${_heroNowSection(['liveNow', 'viewersNow', 'weeklyActive'].map(byKey).filter(Boolean).map(chip).join(''), spark ? spark.html : '', stats.quiet)}<section class="hsd-grid" aria-label="People and all time">${GRID.map(chip).join('')}</section></div>
        <div class="hero-stat-legend hero-stat-key" role="list" aria-label="What the small numbers mean">
            <span class="hsk" role="listitem" title="New in the last 7 days"><span class="hsp is-up"><b>+#</b></span><span class="hsk-t">new this week</span></span>
            <span class="hsk" role="listitem" title="Against the week before (a live number: against its 24-hour average)"><span class="hsp is-up"><i></i>%</span><span class="hsk-t">vs the week before</span></span>
            <span class="hsk" role="listitem" title="The average over the last 24 hours"><span class="hsp is-flat">avg #</span><span class="hsk-t">a day</span></span>
            <span class="hsk" role="listitem" title="Nobody right now"><span class="hsp is-flat">quiet</span><span class="hsk-t">none right now</span></span>
        </div>
        <button type="button" class="hero-stat-more" id="hero-stat-more" aria-expanded="${open}" aria-controls="hero-stat-full">
            <span class="hero-stat-more-icon" aria-hidden="true"><i class="fa-solid fa-chart-simple"></i></span><span class="hero-stat-more-text"></span><i class="fa-solid fa-chevron-down hero-stat-more-chev" aria-hidden="true"></i>
        </button>
        <div class="hero-stat-full" id="hero-stat-full" hidden></div>`;
    // The full board is built the first time it is opened, not with the page: closed, it was 504 elements of the
    // hero's 2,067 (12-29, 390 px), laid out and restyled on every frame that touched the hero, for a view one tap away.
    _heroStatFullHTML = `
            ${groups.filter(g => g.rows.length).map(g => `
            <div class="hero-stat-group">
                <span class="hero-stat-kicker"><i class="fa-solid ${g.icon}"></i>${g.kicker}</span>
                <div class="hero-stat-row">${g.rows.map(chip).join('')}</div>
            </div>`).join('')}
            <a class="hero-stat-all-sites" href="https://openvibe.network/stats"><i class="fa-solid fa-chart-column" aria-hidden="true"></i><span>Stats for every OpenVibe site</span><i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>`;

    const btn = wrap.querySelector('#hero-stat-more');
    const full = wrap.querySelector('#hero-stat-full');
    const strip = wrap.querySelector('.hero-stat-strip');
    const total = groups.reduce((n, g) => n + g.rows.filter(r => !r.spark).length, 0);
    const label = () => { btn.querySelector('.hero-stat-more-text').textContent = full.hidden ? `Show all ${total} stats` : 'Show fewer stats'; };
    const sync = () => { strip.hidden = !full.hidden; btn.classList.toggle('is-open', !full.hidden); label(); };
    sync();

    /**
     * Swap between the strip and the full board as one movement.
     *
     * Toggling `hidden` on both made them vanish and appear in the same frame, with everything
     * below snapping up or down by several hundred pixels. Instead: measure the height before and
     * after, pin the container to the old height, then let it transition to the new one while the
     * incoming block fades up. The container is only height-constrained during the animation, so
     * nothing is clipped once it settles and the board can still grow if a number gets longer.
     */
    let swapping = 0;
    const reduced = window.matchMedia && (document.documentElement.getAttribute('data-ov-motion') === 'off');
    const swap = () => {
        const toOpen = full.hidden;
        if (reduced) {
            full.hidden = !toOpen; sync();
            btn.setAttribute('aria-expanded', String(toOpen));
            return;
        }
        const h0 = wrap.offsetHeight;
        full.hidden = !toOpen;
        sync();
        btn.setAttribute('aria-expanded', String(toOpen));
        const h1 = wrap.offsetHeight;

        clearTimeout(swapping);
        wrap.classList.add('is-swapping');
        wrap.style.height = `${h0}px`;
        const entering = toOpen ? full : strip;
        entering.classList.remove('is-entering');
        void entering.offsetWidth;
        entering.classList.add('is-entering');
        requestAnimationFrame(() => { wrap.style.height = `${h1}px`; });
        swapping = setTimeout(() => {
            wrap.style.height = '';
            wrap.classList.remove('is-swapping');
            entering.classList.remove('is-entering');
        }, 460);
    };

    btn.addEventListener('click', () => {
        // The board's chips start showing "0" and count up, and a chip reading "70,172" is taller
        // than one reading "0" once its label wraps — so the height measured at click time was
        // several hundred pixels short of where the board actually settles, and the animation
        // finished with a jump. Write the final text first, measure, animate, then count up from
        // zero over the top of it.
        if (full.hidden) _buildHeroStatFull(full);
        const pending = full.hidden ? [...full.querySelectorAll('.hero-stat-num[data-n]:not([data-counted])')] : [];
        pending.forEach(el => { el.textContent = _heroStatFmt(parseInt(el.dataset.n, 10) || 0); });
        swap();
        pending.forEach(el => { el.setAttribute('data-counted', '1'); _heroCountUp(el, parseInt(el.dataset.n, 10) || 0); });
    });
    wrap.querySelectorAll('.hero-stat-strip .hero-stat-num[data-n]').forEach(el => {
        el.setAttribute('data-counted', '1');
        if (window.OVNum) OVNum.mount(el, parseInt(el.dataset.n, 10) || 0);
    });
    _startHeroStatsLive();
    _heroBindInteractions(wrap);
}
let _heroStatFullHTML = '';
/**
 * The full board, built into its (closed) box on the first open. It shows what the strip shows: the numbers, pills and
 * stale marks the live poll has written since the board was drawn are written into it as well.
 */
function _buildHeroStatFull(full) {
    if (!full || full.dataset.built) return;
    full.dataset.built = '1';
    full.innerHTML = _heroStatFullHTML;
    const view = _heroSloganView;
    if (view && view.liveStats) _applyHeroStatsLive(full, view, view.liveStats, true);
    if (view) _markHeroChatStatsStale(full, view.chatCountOutages || []);
    _heroBindInteractions(full);
}

/**
 * Keep the hero numbers current without re-rendering anything.
 *
 * A number that changes by being replaced is a number nobody notices, and re-rendering the board
 * on a timer would throw away the expand state, the tooltips and any text the reader had
 * selected. So this touches only the digits: it asks for the seven live values, finds each chip
 * by its data-stat key and rolls it to the new value. Nothing is destroyed, nothing reflows, and
 * the element the reader is hovering stays exactly where it was.
 *
 * It only runs while the home page is the visible route and the tab is in the foreground, and it
 * backs off when a request fails so a server having a bad minute does not get hammered.
 */
let _heroStatsTimer = null, _heroStatsBackoff = 0;
const HERO_CHAT_COUNT_KEYS = ['weeklyActive', 'chatMessages', 'prevWeeklyActive'];
function _acceptHeroStatsResult(view, request) {
    if (!_heroSlogansCurrent(view) || request <= view.statsApplied) return false;
    view.statsApplied = request;
    return true;
}

function _heroStatsObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value);
}

function _rememberHeroChatStats(view, stats, latest) {
    const outages = HERO_CHAT_COUNT_KEYS.filter(key => {
        const value = stats[key];
        return !Object.hasOwn(stats, key) || (value !== null && !Number.isFinite(value))
            || (Array.isArray(stats.chatCountOutages) && stats.chatCountOutages.includes(key));
    });
    for (const key of HERO_CHAT_COUNT_KEYS) {
        if (!outages.includes(key) && (latest || !Object.hasOwn(view.chatCounts, key))) {
            view.chatCounts[key] = stats[key];
        }
    }
    if (!outages.includes('chatMessages') && Object.hasOwn(stats.recent || {}, 'messages')
        && (latest || view.recentMessages === undefined)) {
        view.recentMessages = stats.recent.messages;
    }
    if (latest) view.chatCountOutages = outages;
}

function _setHeroStatDelta(wrap, key, html) {
    wrap.querySelectorAll(`[data-stat="${key}"]`).forEach(chip => {
        const pill = chip.querySelector('.hero-stat-delta:not(.hero-stat-stale-note)');
        if (!html) pill?.remove();
        else if (!pill) chip.insertAdjacentHTML('beforeend', html);
        else if (pill.outerHTML !== html) pill.outerHTML = html;
    });
}

function _markHeroChatStatsStale(wrap, outages) {
    const suffix = ' — last confirmed count';
    wrap?.querySelectorAll('[data-stat="weeklyActive"], [data-stat="chatMessages"]').forEach(chip => {
        const number = chip.querySelector('.hero-stat-num');
        const mark = outages.includes(chip.getAttribute('data-stat')) && !!number && number.textContent !== '—';
        if (mark === chip.hasAttribute('data-stat-stale')) return;
        chip.toggleAttribute('data-stat-stale', mark);
        const label = chip.getAttribute('aria-label');
        if (mark) {
            chip.querySelector('.hero-stat-delta:not(.hero-stat-stale-note)')?.remove();
            chip.insertAdjacentHTML('beforeend', '<span class="hero-stat-delta is-flat hero-stat-stale-note" title="Last confirmed count">Stale</span>');
            if (label) chip.setAttribute('aria-label', label + suffix);
        } else {
            chip.querySelector('.hero-stat-stale-note')?.remove();
            if (label?.endsWith(suffix)) chip.setAttribute('aria-label', label.slice(0, -suffix.length));
        }
    });
}
/**
 * One live answer written into the board, in place. `late`: `wrap` is the full board, built after answers came: it is
 * given the last answer, and the chat counts last confirmed even while they are stale (the strip kept them too).
 */
function _applyHeroStatsLive(wrap, view, d, late = false) {
    const counts = { ...d, ...view.chatCounts };
    const outages = view.chatCountOutages;

    // Deltas move too — refresh them in place rather than rebuilding the chip.
    const DELTA_FOR = {
        users: counts.recent?.users, anons: counts.recent?.anons,
        streamers: counts.recent?.streamers,
        liveSessions: counts.recent?.sessions,
        hoursWatched: counts.recent?.hoursWatched,
    };
    // Keep the same chip and focus in both views. One unknown window hides the comparison
    // without hiding a verified count; a later complete pair can restore the pill.
    const comparison = outages.includes('weeklyActive') || outages.includes('prevWeeklyActive')
        ? '' : _heroWindowDeltaHTML(counts.weeklyActive, counts.prevWeeklyActive);
    _setHeroStatDelta(wrap, 'weeklyActive', comparison);
    const messageDelta = outages.includes('chatMessages') || !Number.isFinite(counts.chatMessages)
        ? '' : _heroRecentDeltaHTML(view.recentMessages);
    _setHeroStatDelta(wrap, 'chatMessages', messageDelta);
    // The two instantaneous readings are re-rendered whole: their pill is a percentage
    // against a moving baseline, not a running total, so patching one number isn't enough.
    const cc = d.concurrency || {};
    const reBase = [['liveNow', d.liveNow, cc.liveAvg24h, cc.livePeak24h], ['viewersNow', d.viewersAnalyticsNow ?? d.viewersNow, cc.viewersAvg24h, cc.viewersPeak24h, d.viewersNow]];
    for (const [key, now, avg, peak, shown] of reBase) {
        wrap.querySelectorAll(`[data-stat="${key}"] .hero-stat-delta`).forEach(el => {
            const html = _baselineDeltaHTML(now, avg, peak, '24h', shown);
            // Replacing the node every ten seconds whether or not it changed was a steady
            // stream of mutations for every observer watching the board.
            if (html && el.outerHTML !== html) el.outerHTML = html;
        });
    }
    for (const [key, rec] of Object.entries(DELTA_FOR)) {
        if (outages.includes(key)) continue;
        const html = _heroRecentDeltaHTML(rec, key === 'hoursWatched' ? 'h' : '');
        if (!html) continue;
        wrap.querySelectorAll(`[data-stat="${key}"] .hero-stat-delta:not(.hero-stat-stale-note)`).forEach(el => { if (el.outerHTML !== html) el.outerHTML = html; });
    }
    for (const [key, value] of Object.entries(counts)) {
        if (key === 'recent' || key === 'chatCountOutages') continue;
        if (outages.includes(key) && !(late && Object.hasOwn(view.chatCounts, key))) continue;
        wrap.querySelectorAll(`[data-stat="${key}"] .hero-stat-num`).forEach(el => {
            if ((key === 'chatMessages' || key === 'weeklyActive') && !Number.isFinite(value)) {
                delete el.dataset.n;
                delete el.dataset.shape;
                el.classList.remove('ovnum', 'is-up', 'is-down');
                el.setAttribute('aria-label', 'Unavailable');
                if (el.textContent !== '—') el.textContent = '—';
                el.closest('.hero-stat')?.querySelector('.hero-stat-delta:not(.hero-stat-stale-note)')?.remove();
                return;
            }
            el.removeAttribute('aria-label');
            if (Number(el.dataset.n) === Number(value)) return;
            if (window.OVNum) OVNum.set(el, value); else el.textContent = _heroStatFmt(value);
            el.dataset.n = String(value);
        });
    }
    _markHeroChatStatsStale(wrap, outages);
    // Somebody went live, or the last one ended: the panel turns in place, the same height either way. Every answer
    // is applied: the first with facts builds the quiet layer under a board drawn without it, and one without them
    // (null, the read unavailable) shows the live numbers rather than keeping an older "Nobody is live".
    if (!late && window.OVHomeHeroCopy && OVHomeHeroCopy.now) OVHomeHeroCopy.now.apply(wrap.querySelector('.hsd-now'), d.quiet || null);
    // The "Live" chip glows when anyone is on air. The Watching chip's visible AI split and its tooltip/aria
    // disclosure follow the same poll, not just the first render.
    const aiNow = Number(d.aiViewersNow) || 0;
    const aiIncludedNow = d.aiViewersIncludedNow == null ? aiNow : Number(d.aiViewersIncludedNow) || 0;
    wrap.querySelectorAll('[data-stat="liveNow"], [data-stat="viewersNow"]').forEach(chip => {
        const n = Number(chip.querySelector('.hero-stat-num')?.dataset.n || 0);
        chip.classList.toggle('hero-stat--live', n > 0);
        if (chip.dataset.stat !== 'viewersNow') return;
        const ai = chip.querySelector('.hero-stat-ai');
        if (ai) { ai.textContent = aiNow > 0 ? `· ${aiNow} AI` : ''; ai.dataset.ai = String(aiNow); ai.dataset.aiIncluded = String(aiIncludedNow); ai.hidden = !(aiNow > 0); }
        let tip = null; try { tip = JSON.parse(chip.dataset.tip || 'null'); } catch { tip = null; }
        if (tip) {
            tip.title = _homeWatchTitle(aiNow, aiIncludedNow);
            chip.dataset.tip = JSON.stringify(tip);
        }
        chip.setAttribute('aria-label', `Watching${aiNow > 0 ? ` · ${aiNow} AI` : ''} — show over time`);
    });
    // An open stats panel says the same current numbers as the board (stats-nerds.js, loaded on the first chart click).
    if (typeof window !== 'undefined' && typeof window.refreshStatsNerds === 'function') window.refreshStatsNerds();
}
function _startHeroStatsLive() {
    if (_heroStatsTimer) return;
    const BASE = 10000;
    const tick = async () => {
        const wrap = document.getElementById('hero-stats');
        const home = document.getElementById('page-home');
        // Nothing to update, or nobody looking at it: skip the request entirely.
        if (!wrap || !home || !home.classList.contains('active') || document.hidden) return schedule(BASE);
        const view = _heroSloganView;
        if (!view) return schedule(BASE);
        const request = ++view.statsRequest;
        const timer = _heroStatsTimer;
        const next = (ms) => { if (_heroStatsTimer === timer) schedule(ms); };
        try {
            const d = await api('/home/stats-live?chat=fresh');
            if (!_heroStatsObject(d)) throw new Error('Missing live stats');
            if (!_acceptHeroStatsResult(view, request)) return next(BASE);
            _heroStatsBackoff = 0;
            view.liveStats = d;
            _rememberHeroChatStats(view, d, true);
            _applyHeroStatsLive(wrap, view, d);
            next(BASE);
        } catch {
            if (!_acceptHeroStatsResult(view, request)) return next(BASE);
            view.chatCountOutages = HERO_CHAT_COUNT_KEYS;
            _markHeroChatStatsStale(wrap, view.chatCountOutages);
            _heroStatsBackoff = Math.min(6, _heroStatsBackoff + 1);
            next(BASE * (1 + _heroStatsBackoff));
        }
    };
    const schedule = (ms) => { clearTimeout(_heroStatsTimer); _heroStatsTimer = setTimeout(tick, ms); };
    schedule(BASE);
    // Coming back to the tab should show current numbers straight away, not in ten seconds.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(400); });
}

// ── Hero stat tooltips + click-through charts ───────────────────
let _heroTipEl = null;
function _heroTipShow(chip) {
    let tip; try { tip = JSON.parse(chip.dataset.tip || 'null'); } catch { tip = null; }
    if (!tip) return;
    if (!_heroTipEl) { _heroTipEl = document.createElement('div'); _heroTipEl.className = 'hero-tip'; document.body.appendChild(_heroTipEl); }
    const u = tip.recent?.unit || '';
    _heroTipEl.innerHTML = `<div class="hero-tip-title">${esc(tip.label)}</div>
        <div class="hero-tip-desc">${esc(tip.desc || tip.title)}</div>
        ${tip.recent ? `<div class="hero-tip-recent">
            <div><b>+${_fmtCount(tip.recent.d)}${u}</b><span>24 h</span></div>
            <div><b>+${_fmtCount(tip.recent.w)}${u}</b><span>7 days</span></div>
            <div><b>+${_fmtCount(tip.recent.m)}${u}</b><span>30 days</span></div>
        </div>` : ''}
        ${tip.metric ? '<div class="hero-tip-cta"><i class="fa-solid fa-chart-line"></i> Tap for the last 30 / 90 days</div>' : ''}`;
    const r = chip.getBoundingClientRect();
    _heroTipEl.style.left = '0px'; _heroTipEl.style.top = '0px';
    _heroTipEl.classList.add('is-visible');
    const w = _heroTipEl.offsetWidth, h = _heroTipEl.offsetHeight;
    let left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
    let top = r.top - h - 10;
    if (top < 8) top = r.bottom + 10;
    _heroTipEl.style.left = `${left}px`; _heroTipEl.style.top = `${top}px`;
}
function _heroTipHide() { if (_heroTipEl) _heroTipEl.classList.remove('is-visible'); }
function _heroBindInteractions(wrap) {
    const fine = window.matchMedia && window.matchMedia('(hover: hover)').matches;
    wrap.querySelectorAll('.hero-stat[data-tip]').forEach(chip => {
        if (fine) {
            chip.addEventListener('mouseenter', () => _heroTipShow(chip));
            chip.addEventListener('mouseleave', _heroTipHide);
        }
        // Keyboard focus gets the tip; a tap on a touch screen focuses too, but the tap already
        // opens the stats view, so the tip only got in the way there.
        chip.addEventListener('focus', () => { if (fine || chip.matches(':focus-visible')) _heroTipShow(chip); });
        chip.addEventListener('blur', _heroTipHide);
        chip.addEventListener('touchstart', _heroTipHide, { passive: true });
        if (chip.dataset.metric) {
            const open = () => { _heroTipHide(); if (typeof openStatsNerds === 'function') openStatsNerds(chip); };
            chip.addEventListener('click', open);
            // Start fetching the stats view on intent, so the dialog opens without a wait.
            chip.addEventListener('pointerenter', () => { try { window.ov?.prefetch?.('statsNerds'); } catch { /* */ } }, { once: true });
            chip.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
        }
    });
    window.addEventListener('scroll', _heroTipHide, { passive: true });
}
// ── Hero floating thumbnail collage ─────────────────────────────
// The Frame's beat (OpenVibeFrame.measure, navbar.js; openvibe-shared docs/bottom.md): `read` only reads and returns what
// to write, and every part's reads run before any part's writes, once a frame. A page without the Frame reads and writes at once.
function _heroBeat(key, read) {
    const F = self.OpenVibeFrame;
    if (F?.measure) return F.measure(key, read);
    const write = read();
    if (write) write();
}

// While nobody is there the hero rests (home-rest.js attachHeroRest): no headline turns, no card swaps, no new background
// frame. The turn or fade under way finishes; the next one waits for someone to come back.
const _heroResting = () => !!document.querySelector('#page-home .hero[data-fx-rest]');
const _HERO_BADGE = { live: 'LIVE', vod: 'VOD', clip: 'CLIP', paste: 'PASTE', moment: 'AI MOMENT' };
let _heroCollageTimer = null;
function _heroFloatContent(item) {
    const badge = `<span class="hero-float-badge">${_HERO_BADGE[item.kind] || ''}</span>`;
    if (item.thumbnail) {
        return `<img src="${esc(ovImgW(item.thumbnail, 320))}" data-full="${esc(item.thumbnail)}" alt="" loading="lazy" onerror="${OV_IMG_RETRY}this.remove()">`
            + `<span class="hero-float-body">${badge}<span class="hero-float-title">${esc(item.title || '')}</span></span>`;
    }
    const snippet = item.text ? esc(item.text) : '';
    return `<span class="hero-float-text">${badge}<span class="hero-float-title">${esc(item.title || 'Paste')}</span><span>${snippet}</span></span>`;
}
// The visual content lives in a PERSISTENT .hero-float-inner so swaps only change its contents
// (letting the inner shrink out / grow in) without recreating the element or fighting the drift.
function _heroFloatFill(el, item) {
    let inner = el.querySelector('.hero-float-inner');
    if (!inner) { inner = document.createElement('div'); inner.className = 'hero-float-inner'; el.appendChild(inner); }
    inner.innerHTML = _heroFloatContent(item);
    el.setAttribute('href', item.href || '#');
    el.onclick = (e) => handleLinkClick(e, item.href || '/');
    el.classList.remove('hero-float--live', 'hero-float--vod', 'hero-float--clip', 'hero-float--paste');
    el.classList.add('hero-float', 'hero-float--' + (item.kind || 'vod'));
}
// Cards stay out of the copy: the middle of the hero, and beside the headline (its top quarter) the whole text column.
function _heroCollagePositions(n, width) {
    const card = 18200 / width, column = Math.min(40, 38000 / width);   // the widest card and half the column, in %
    const pos = [];
    let guard = 0;
    while (pos.length < n && guard++ < 500) {
        const left = Math.random() * 90 + 2;
        const top = Math.random() * 80 + 2;
        if (left > 25 && left < 75 && top > 20 && top < 78) continue;
        if (top < 26 && left + card > 50 - column && left < 50 + column) continue;
        if (pos.some(p => Math.hypot(p.left - left, (p.top - top) * 0.65) < 13)) continue;
        pos.push({ left, top });
    }
    while (pos.length < n) pos.push({ left: Math.random() * 88 + 3, top: 80 + Math.random() * 6 });
    return pos;
}
// One AI moment frame at a time as the full-bleed hero background, cross-fading (Ken Burns)
// through the day's ~5 frames. Prefers the AI "moment" frames; falls back to any thumbnail.
let _heroBgTimer = null;
let _heroBgActive = 0;
let _heroBgVersion = 0;
let _heroBgFromApi = null;
function renderHeroBackground(media, moments) {
    const wrap = document.getElementById('hero-bg');
    if (!wrap) return;
    const layers = wrap.querySelectorAll('.hero-bg-layer');
    if (layers.length < 2) return;
    const version = ++_heroBgVersion;
    _heroBgFromApi = wrap;
    let frames = (moments || []).filter(m => m && m.thumbnail).map(m => m.thumbnail);
    if (!frames.length) frames = (media || []).filter(m => m && m.kind === 'moment' && m.thumbnail).map(m => m.thumbnail);
    if (!frames.length) frames = (media || []).filter(m => m && m.thumbnail && m.kind !== 'paste').map(m => m.thumbnail);
    frames = [...new Set(frames)];
    if (_heroBgTimer) { clearInterval(_heroBgTimer); _heroBgTimer = null; }
    if (!frames.length) {
        wrap.style.display = 'none';
        for (const layer of layers) { layer.style.backgroundImage = ''; layer.classList.remove('active'); }
        return;
    }
    wrap.style.display = '';
    _heroBgActive = 0;
    // Unless the server painted this frame (seo/pages.js): set it and restart the Ken Burns drift.
    // A frame already showing drifts anew: it goes for one frame drawn without it, never by a layout forced here (12-29).
    if (!(layers[0].style.backgroundImage || '').includes(frames[0])) {
        layers[0].style.backgroundImage = `linear-gradient(var(--hero-veil, rgba(0,0,0,0.5)), var(--hero-veil, rgba(0,0,0,0.5))), url("${frames[0]}")`;
        if (layers[0].classList.contains('active')) {
            layers[0].classList.remove('active');
            requestAnimationFrame(() => requestAnimationFrame(() => { if (version === _heroBgVersion && !_heroBgActive) layers[0].classList.add('active'); }));
        } else layers[0].classList.add('active');
    } else layers[0].classList.add('active');
    layers[1].classList.remove('active');
    layers[1].style.backgroundImage = '';
    if (frames.length < 2 || (window.matchMedia && (document.documentElement.getAttribute('data-ov-motion') === 'off') && frames.length < 2)) return;
    let idx = 0;
    _heroBgTimer = setInterval(() => {
        if (document.hidden || _heroResting()) return;
        idx = (idx + 1) % frames.length;
        const next = (_heroBgActive + 1) % 2;
        const el = layers[next];
        const pre = new Image();
        pre.onload = () => {
            if (version !== _heroBgVersion) return;
            // The veil is part of the frame's own background rather than a filter or an overlay element: either of those
            // becomes a second full-hero layer on top of an animating one. Its colour is the theme's (--hero-veil, style.css).
            el.style.backgroundImage = `linear-gradient(var(--hero-veil, rgba(0,0,0,0.5)), var(--hero-veil, rgba(0,0,0,0.5))), url("${frames[idx]}")`;
            el.classList.add('active');   // it has rested since it last showed: its drift starts anew
            layers[_heroBgActive].classList.remove('active');
            _heroBgActive = next;
        };
        pre.src = frames[idx];
    }, 9000);
}

function renderHeroCollage(media) {
    const wrap = document.getElementById('hero-collage');
    if (!wrap || !Array.isArray(media)) return;
    if (_heroCollageTimer) { clearInterval(_heroCollageTimer); _heroCollageTimer = null; }
    // The window's width is read in the Frame's beat (12-29: read here, after the page had changed, it laid the page out).
    _heroBeat('ov-hero-collage', () => { const w = innerWidth || 1200; return () => _heroCollageDraw(wrap, media, w); });
}
function _heroCollageDraw(wrap, media, w) {
    wrap.innerHTML = '';
    if (!media.length) return;   // nothing left to show (the last moment retired): no card stays from before
    const reduce = window.matchMedia && (document.documentElement.getAttribute('data-ov-motion') === 'off');
    const count = Math.min(media.length, w < 640 ? 5 : w < 1024 ? 8 : 12);
    const positions = _heroCollagePositions(count, w);
    const cards = [];
    for (let i = 0; i < count; i++) {
        const el = document.createElement('a');
        el.tabIndex = -1;   // decorative (the collage is aria-hidden): the same items are reachable in the page
        // Depth: z in [-260, 120]. Far cards (negative z) are smaller, dimmer, softly blurred;
        // near cards are bigger, brighter, crisp — with mouse-parallax on the whole scene this
        // reads as real 3D depth.
        const z = Math.round(-260 + Math.random() * 380);
        const depth = (z + 260) / 380;                 // 0 = far, 1 = near
        const op = (0.32 + depth * 0.44).toFixed(2);
        const size = Math.round(84 + depth * 98);
        const rot = (Math.random() * 6 - 3).toFixed(1);
        el.style.cssText = `left:${positions[i].left}%;top:${positions[i].top}%;`
            + `--w:${size}px;--op:${op};--rot:${rot}deg;`
            + `--dur:${(11 + Math.random() * 9).toFixed(1)}s;--delay:${(Math.random() * -8).toFixed(1)}s;--in-delay:${(i * 0.05).toFixed(2)}s;`;
        _heroFloatFill(el, media[i % media.length]);
        wrap.appendChild(el);
        cards.push(el);
    }
    _heroParallaxInit();
    if (reduce || media.length <= count) return;
    let ptr = count;
    _heroCollageTimer = setInterval(() => {
        // A swap decodes an image and repaints a card. Nobody sees it while the hero is scrolled
        // away or the tab is in the background, so it waits.
        if (document.hidden) return;
        const heroEl = document.querySelector('#page-home .hero');
        if (heroEl && ((heroEl.hasAttribute('data-fx-viewport') && !heroEl.classList.contains('fx-live')) || heroEl.hasAttribute('data-fx-rest'))) return;
        if (!document.getElementById('page-home')?.classList.contains('active')) return;
        const card = cards[Math.floor(Math.random() * cards.length)];
        const item = media[ptr % media.length]; ptr++;
        card.classList.add('swapping');
        setTimeout(() => { _heroFloatFill(card, item); card.classList.remove('swapping'); }, 560);
    }, 8000);
}

// Mouse-parallax: gently tilt the whole 3D collage toward the cursor (desktop only).
let _heroParallaxBound = false;
function _heroParallaxInit() {
    if (_heroParallaxBound) return;
    const hero = document.querySelector('#page-home .hero');
    const collage = document.getElementById('hero-collage');
    if (!hero || !collage) return;
    if (window.matchMedia && ((document.documentElement.getAttribute('data-ov-motion') === 'off') || window.matchMedia('(pointer: coarse)').matches)) return;
    _heroParallaxBound = true;
    // Parallax is a plain 2D shift of the whole collage, written straight to its transform. It used
    // to write --tilt-x/--tilt-y custom properties; custom properties inherit, so every pointer move
    // invalidated style for the collage and every card inside it, and the rotateX/rotateY they fed
    // kept the scene in 3D. The rect is read once per frame rather than once per pointer event.
    let raf = 0, nx = 0, ny = 0, lastE = null;
    const apply = () => {
        raf = 0;
        if (lastE) {
            const r = hero.getBoundingClientRect();
            nx = ((lastE.clientX - r.left) / r.width) * 2 - 1;
            ny = ((lastE.clientY - r.top) / r.height) * 2 - 1;
        }
        collage.style.transform = `translate3d(${(-nx * 14).toFixed(1)}px, ${(-ny * 9).toFixed(1)}px, 0)`;
    };
    hero.addEventListener('pointermove', (e) => { lastE = e; if (!raf) raf = requestAnimationFrame(apply); }, { passive: true });
    hero.addEventListener('pointerleave', () => { lastE = null; nx = 0; ny = 0; if (!raf) raf = requestAnimationFrame(apply); });
}

// ── Hero data: stats + collage + AI slogans (falls back gracefully) ──
let _heroSloganView = null;
function _heroSlogansCurrent(view) {
    return _heroSloganView === view && view.page.classList.contains('active')
        && document.getElementById('page-home') === view.page;
}
function _stopHeroSlogans(view) {
    if (_heroSloganView !== view) return;
    _heroSloganView = null;
    clearInterval(view.clock);
    clearTimeout(view.retry);
    clearTimeout(view.overdue);
    const copy = view.copy;
    _stopHeroCopyTimers(copy);
    copy.rulers?.forEach((r) => r.remove());
    copy.rulers = null;
    copy.resize?.disconnect();
    window.removeEventListener('ov:display', copy.display);
    copy.button?.removeEventListener('click', copy.toggle);
    if (copy.button) copy.button.hidden = true;
}
function _applyHeroSlogans(view, input) {
    if (!_heroSlogansCurrent(view)) return false;
    const observed = input?.observed_at;
    if (Number.isSafeInteger(observed) && observed < view.observedAt) return false;
    const copy = view.copy;
    const say = view.page.querySelector('#hero-say');
    if (input?.state === 'disabled') {
        if (Number.isSafeInteger(observed)) {
            view.observedAt = observed;
            if (copy.authored) copy.authored.dataset.heroObservedAt = String(observed);
        }
        if (view.withdrawn) return false;
        view.withdrawn = true;
        if (copy.authored) copy.authored.dataset.heroWithdrawn = 'true';
        view.confirmed = false;
        view.activities = [];
        _stopHeroCopyTimers(copy);
        for (const track of [copy.audience, copy.quip]) {   // the ways to go live are the page's own words
            track.next = null;
            track.values = [];
        }
        copy.audience.show('');
        if (copy.quip.node) copy.quip.show(copy.quip.node.dataset.authoredCopy);
        say?.classList.remove('is-ai');
        _syncHeroCopy(view);
        startSloganCountdown(view, null);
        return true;
    }

    const batch = OVHomeHeroCopy.parse(input);
    if (!batch || batch.updated_at < view.updatedAt || (batch.updated_at === view.updatedAt && view.confirmed)
        || (view.withdrawn && (!Number.isSafeInteger(observed) || observed <= view.observedAt))) return false;
    view.withdrawn = false;
    view.confirmed = true;
    if (Number.isSafeInteger(observed)) view.observedAt = observed;
    view.updatedAt = batch.updated_at;
    if (copy.authored) {
        delete copy.authored.dataset.heroWithdrawn;
        copy.authored.dataset.heroRevision = String(view.updatedAt);
        copy.authored.dataset.heroObservedAt = String(view.observedAt);
    }
    view.activities = batch.activities;
    for (const [track, values, fallback] of [
        [copy.audience, batch.audiences, ''],
        [copy.quip, batch.quips, copy.quip.node?.dataset.authoredCopy],
    ]) {
        if (!track.node) continue;
        if (values.length) track.next = values;
        else {
            track.next = null;
            track.values = [];
            track.show(fallback);
        }
    }
    _syncHeroCopy(view);
    startSloganCountdown(view, batch.next_at);
    say?.classList.toggle('is-ai', batch.quips.length > 0);
    return true;
}

async function loadHeroData() {
    if (_heroSloganView) _stopHeroSlogans(_heroSloganView);
    const page = document.getElementById('page-home'), timer = document.getElementById('hero-slogan-timer');
    if (!page) return;
    // Preserve a new document's verified first paint, not an old SPA visit's frame.
    if (_heroBgFromApi && document.getElementById('hero-bg') === _heroBgFromApi) {
        renderHeroBackground([], []);
        _heroBackgroundKey = '';
    }
    // Nor its AI frames in the collage, until (and unless) this visit's answer checks them again.
    _withholdHeroCollageMoments();
    const view = _heroSloganView = {
        page, timer, updatedAt: 0, statsRequest: 0, statsApplied: 0, liveStats: null,
        chatCounts: {}, chatCountOutages: [], recentMessages: undefined,
        loading: true, clock: null, retry: null, overdue: null,
    };
    _mountHeroCopy(view);
    view.updatedAt = Number(view.copy.authored?.dataset.heroRevision) || 0;
    view.observedAt = Number(view.copy.authored?.dataset.heroObservedAt) || 0;
    view.withdrawn = view.copy.authored?.dataset.heroWithdrawn === 'true';
    window.ov?.scope?.()?.onDispose?.(() => _stopHeroSlogans(view));
    startSloganCountdown(view, Number(timer?.dataset.nextAt) || null);
    // Ordinary cached tiles can paint at once; saved AI frames wait for a fresh answer. Stats from an earlier visit must
    // not override this page's confirmed counts or turn unavailable into a number.
    const request = ++view.statsRequest;
    const ask = ++_heroAsked;   // this request's place among the hero's (_renderHeroData)
    let receivedStats = false;
    try {
        await apiSWR('/home/hero?chat=fresh', (data, cached, at) => {
            if (cached && _heroSlogansCurrent(view)) _renderHeroData({ media: data?.media }, at, undefined, true);
        }, {
            ttl: 15 * 60 * 1000,
            isCurrent: () => _heroSlogansCurrent(view),
            // The cached collage is compatible with earlier responses.
            cachePath: '/home/hero',
            // Even a byte-identical fresh response confirms the current counts.
            onFresh: (data) => {
                if (!_heroSlogansCurrent(view)) return;
                receivedStats = _heroStatsObject(data?.stats);
                let stats = null;
                if (receivedStats) {
                    const full = data.stats;
                    const latest = _acceptHeroStatsResult(view, request);
                    if (latest) view.liveStats = null;
                    _rememberHeroChatStats(view, full, latest);

                    // The full response builds the board. A delayed build may fill a field that
                    // never had a confirmation, even when newer polls reported it as stale.
                    const live = view.liveStats;
                    stats = { ...full, ...live, recent: { ...full.recent, ...live?.recent } };
                    const wrap = page.querySelector('#hero-stats');
                    for (const key of HERO_CHAT_COUNT_KEYS) {
                        if (Object.hasOwn(view.chatCounts, key)) {
                            stats[key] = view.chatCounts[key];
                        } else {
                            const number = Number(wrap?.querySelector(`[data-stat="${key}"] .hero-stat-num`)?.dataset.n);
                            stats[key] = Number.isFinite(number) ? number : null;
                        }
                    }
                    const outages = view.chatCountOutages;
                    if (outages.includes('weeklyActive') || outages.includes('prevWeeklyActive')) stats.prevWeeklyActive = null;
                    stats.recent.messages = outages.includes('chatMessages') ? null : view.recentMessages;
                }
                _renderHeroData({ ...data, stats }, undefined, ask);
                if (stats) _markHeroChatStatsStale(page.querySelector('#hero-stats'), view.chatCountOutages);
                _applyHeroSlogans(view, data?.slogans);
            },
        });
    } catch { /* authored copy or a previously accepted batch stands */ }
    finally {
        view.loading = false;
        // A cached collage can make apiSWR resolve even when the fresh request failed.
        if (!receivedStats && _acceptHeroStatsResult(view, request)) {
            view.chatCountOutages = HERO_CHAT_COUNT_KEYS;
            _markHeroChatStatsStale(page.querySelector('#hero-stats'), view.chatCountOutages);
        }
        // Recover the SSR counts through the live stats endpoint, even when the
        // initial hero request failed and no cached stats were rendered.
        if (_heroSlogansCurrent(view) && page.querySelector('#hero-stats .hero-stat-num')) _startHeroStatsLive();
    }
}
// The collage can be drawn from last visit's data, then again when the fresh one lands (apiSWR). The collage places its cards
// at random, so the same pictures drawn twice jumped to new places, and a tablet spent ~30 ms on it each time (11-28,
// a profile of the home): it is drawn again only when its pictures change.
let _heroMediaKey = '';
// Each request whose answer may draw the hero's pictures is numbered when it is sent (_heroAsked); an answer that lands
// after a later one was drawn (_heroDrawn) does not draw them again: it could put back a moment the later one left out.
let _heroAsked = 0, _heroDrawn = 0;
// The two timers of the hero's moments and of the pulse's picks: [retire at the deadline, ask again a minute before].
const _heroDue = [], _pulseDue = [];
/**
 * The AI moments that may still be painted. Each says how long it may be shown (expires_in, ms after the answer that
 * was received at `at`; server/home/routes.js heroMoments): one past it, or without it (a copy kept from before), is
 * never painted, from last visit's copy or on a page left open.
 */
function _liveMoments(list, at) {
    return (list || []).filter((m) => m?.expires_in > 0 && at + m.expires_in > Date.now());
}
/**
 * At the first deadline of the moments in `list` (what has no expires_in is not a moment), `retire` draws them again
 * (that one is left out); a minute before it, the home still open, `renew` asks the server again, so a moment it still
 * shows stays without a redraw. `t` holds the two timers, replaced each time.
 */
function _momentsDue(t, list, at, retire, renew) {
    t.map(clearTimeout);
    const left = Math.min(...list.map((m) => m?.expires_in || Infinity)) + at - Date.now();
    if (left < Infinity) {
        t[0] = setTimeout(retire, left + 1);
        t[1] = setTimeout(() => document.querySelector('#page-home.active') && renew(), left - 60_000);
    }
}
/** The collage's key: the same pictures are the same collage, whatever their remaining time says. */
function _heroKey(media, moments) {
    try { return JSON.stringify([media, moments], (k, v) => (k === 'expires_in' ? undefined : v)); } catch { return String(Date.now()); }
}
// The background's own key: a kept copy draws the collage but leaves the background (the server's checked first frame).
// _heroShown: the collage's pictures as drawn.
let _heroBackgroundKey = '', _heroShown = [];
/**
 * A new visit takes the AI frames out of the collage drawn on an earlier one, until (and unless) its answer has them,
 * and the earlier answer's deadline timers go with them (a retire would draw its other moments again).
 */
function _withholdHeroCollageMoments() {
    if (_heroShown.some((m) => m?.kind === 'moment') || _heroDue.length) _renderHeroData({ media: _heroShown }, undefined, undefined, true);
}
/**
 * The hero's pictures from an answer received at `at`. `cached`: last visit's copy, which draws no AI moment at all (a
 * selected frame can be retired before its deadline, Live#1659) and leaves the background as it is; the fresh answer
 * draws them, each only until its expires_in (_liveMoments).
 */
function _renderHeroData(data, at = Date.now(), ask, cached = false) {
    if (data && data.stats) renderHeroStats(data.stats);
    if (data && Array.isArray(data.media)) {
        if (ask < _heroDrawn) return;
        if (ask) _heroDrawn = ask;
        const moments = cached ? [] : _liveMoments(data.moments, at);
        const media = data.media.filter((m) => m?.kind !== 'moment' || (!cached && _liveMoments([m], at)[0]));
        const key = _heroKey(media, moments);
        const drawn = document.querySelector('#hero-collage > *');   // a rebuilt page has an empty collage: draw it
        const redraw = key !== _heroMediaKey || !drawn;
        if (!cached && (redraw || key !== _heroBackgroundKey)) { _heroBackgroundKey = key; renderHeroBackground(media, moments); }
        if (redraw) { _heroMediaKey = key; _heroShown = media; renderHeroCollage(media); }
        // A moment leaves the page at its deadline, and the hero is asked again a minute before it (_heroRenewMoments).
        _momentsDue(_heroDue, [...moments, ...media], at,
            () => _renderHeroData({ ...data, stats: null }, at), () => _heroRenewMoments());
    }
}
/** A minute before a hero moment's deadline, the home still open: the hero's pictures asked again (_momentsDue). */
function _heroRenewMoments(ask = ++_heroAsked) {   // numbered when it is sent
    api('/home/hero').then((d) => _renderHeroData({ ...d, stats: null }, undefined, ask)).catch(() => {});
}

// Playful countdown and one bounded recovery loop for the current home view.
// Hide stale timer copy and reclaim the space until there is a new countdown.
function _showSloganTimer(el, visible) {
    if (!el) return;
    if (visible) {
        if (el.hasAttribute('aria-hidden')) el.removeAttribute('aria-hidden');
    } else {
        if (el.getAttribute('aria-hidden') !== 'true') el.setAttribute('aria-hidden', 'true');
        if (el.firstChild) el.textContent = '';
    }
}
function startSloganCountdown(view, nextAt) {
    const el = view.timer;
    if (!el) return;
    clearInterval(view.clock); view.clock = null;
    clearTimeout(view.retry); view.retry = null;
    clearTimeout(view.overdue); view.overdue = null;
    const ensureRefreshPoll = (delay = 60_000) => {
        if (view.retry !== null || !_heroSlogansCurrent(view)) return;
        view.retry = setTimeout(async function pollHeroSlogans() {
            view.retry = null;
            if (!_heroSlogansCurrent(view)) return;
            if (document.hidden || view.loading) return ensureRefreshPoll(delay);
            const previous = view.updatedAt;
            try {
                const data = await api('/home/hero');
                if (_applyHeroSlogans(view, data?.slogans)) return;
            } catch { /* keep the current copy */ }
            if (view.updatedAt === previous) ensureRefreshPoll(Math.min(delay * 2, 300_000));
        }, delay);
    };
    if (nextAt) el.dataset.nextAt = String(nextAt);
    else delete el.dataset.nextAt;
    if (!nextAt) { _showSloganTimer(el, false); ensureRefreshPoll(); return; }
    const tick = () => {
        if (!_heroSlogansCurrent(view)) { _stopHeroSlogans(view); return; }
        const now = Date.now();
        const ms = nextAt - now;
        if (ms <= 0) {
            if (view.clock !== null) { clearInterval(view.clock); view.clock = null; }
            ensureRefreshPoll();
            if (now - nextAt > OVHomeHeroCopy.overdueHideMs) {
                _showSloganTimer(el, false);
                if (view.overdue !== null) { clearTimeout(view.overdue); view.overdue = null; }
                return;
            }
            _showSloganTimer(el, true);
            el.textContent = 'brewing fresh slogans…';
            if (view.overdue === null) {
                view.overdue = setTimeout(tick, Math.max(1000, nextAt + OVHomeHeroCopy.overdueHideMs - now + 50));
            }
            return;
        }
        _showSloganTimer(el, true);
        const clock = OVHomeHeroCopy.clock(ms);
        // Keep one clock text node for the whole countdown.
        let b = el.querySelector('b[data-clock]');
        if (!b) { el.innerHTML = `new memes in <b data-clock></b>`; b = el.querySelector('b[data-clock]'); }
        if (b.firstChild && b.firstChild.nodeType === 3) { if (b.firstChild.data !== clock) b.firstChild.data = clock; }
        else b.textContent = clock;
    };
    tick();
    if (nextAt > Date.now()) view.clock = setInterval(tick, 1000);
    ensureRefreshPoll();
}

// The "Streaming the way it should be" About block is collapsed by default — but expanded for
// a first-time visitor (within 30 min of their first visit) so they're more likely to read it.
function _homeAboutDefaultExpanded() {
    try {
        // Phones always start collapsed (2026-10-29): opened, the section is 2.7 screens of reading between the
        // go-live button and the network, and "See what makes it different" sits right under that button.
        if (window.matchMedia('(max-width: 759px)').matches) return false;
        // Once they've scrolled past it (i.e. actually seen it), always collapse by default.
        if (localStorage.getItem('openvibe_about_seen') === '1') return false;
        const KEY = 'openvibe_first_visit';
        let first = parseInt(localStorage.getItem(KEY) || '0', 10);
        if (!first) { first = Date.now(); localStorage.setItem(KEY, String(first)); }
        return (Date.now() - first) < 30 * 60 * 1000;
    } catch { return false; }
}
let _homeAboutSeenObserver = null;
let _homeAboutInited = false;   // only auto-expand on the FIRST home view of the session
function _initHomeAbout() {
    const banner = document.getElementById('home-cta-banner');
    if (!banner) return;
    // Re-navigating back to Home should NOT re-expand it — only the first view of the session
    // uses the first-visit rule; after that it defaults collapsed.
    const expanded = _homeAboutInited ? false : _homeAboutDefaultExpanded();
    _homeAboutInited = true;
    banner.classList.toggle('about-collapsed', !expanded);
    const toggle = banner.querySelector('.home-about-toggle');
    if (toggle) toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    // Mark it "seen" once the user scrolls all the way past the section, so the next visit
    // defaults to collapsed (they've already had their chance to read it).
    try {
        if (_homeAboutSeenObserver) { _homeAboutSeenObserver.disconnect(); _homeAboutSeenObserver = null; }
        if (localStorage.getItem('openvibe_about_seen') !== '1' && 'IntersectionObserver' in window) {
            _homeAboutSeenObserver = new IntersectionObserver((entries) => {
                for (const e of entries) {
                    // Fully scrolled above the viewport → they've passed it.
                    if (!e.isIntersecting && e.boundingClientRect.bottom < 0) {
                        try { localStorage.setItem('openvibe_about_seen', '1'); } catch { /* */ }
                        if (_homeAboutSeenObserver) { _homeAboutSeenObserver.disconnect(); _homeAboutSeenObserver = null; }
                        break;
                    }
                }
            }, { threshold: 0 });
            _homeAboutSeenObserver.observe(banner);
        }
    } catch { /* observer optional */ }
}
/**
 * Stagger the About cards in as the section opens.
 *
 * Each animated child gets an index so they arrive in reading order; the class comes off on a
 * timer so a card whose animation never ran is not left holding its from-state.
 */
function _aboutPlayOpening(banner) {
    let reduce = false;
    try { reduce = (document.documentElement.getAttribute('data-ov-motion') === 'off'); } catch { /* */ }
    if (reduce) return;
    const items = banner.querySelectorAll('.home-about-body .cta-section-label, .home-about-body .cta-method, .home-about-body .home-cta-feature, .home-about-body .home-cta-buttons, .home-about-body .cta-money-lede');
    items.forEach((el, i) => el.style.setProperty('--about-i', String(Math.min(i, 16))));
    banner.classList.remove('about-opening'); void banner.offsetWidth;
    banner.classList.add('about-opening');
    clearTimeout(banner._aboutTimer);
    banner._aboutTimer = setTimeout(() => banner.classList.remove('about-opening'), 1400);
}
function toggleHomeAbout() {
    const banner = document.getElementById('home-cta-banner');
    if (!banner) return;
    const collapsed = banner.classList.toggle('about-collapsed');
    const toggle = banner.querySelector('.home-about-toggle');
    if (toggle) toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if (!collapsed) _aboutPlayOpening(banner);
}
function openHomeAbout() {
    const banner = document.getElementById('home-cta-banner');
    if (!banner) return;
    const wasCollapsed = banner.classList.contains('about-collapsed');
    banner.classList.remove('about-collapsed');
    if (wasCollapsed) _aboutPlayOpening(banner);
    const toggle = banner.querySelector('.home-about-toggle');
    if (toggle) toggle.setAttribute('aria-expanded', 'true');
    banner.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Quest is read by Live's server with the person's Network token. No Quest cookie crosses sites.
async function loadDailyQuest() {
    const card = document.getElementById('home-daily-quest');
    if (!card) return;
    let zone = 'UTC';
    try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || zone; } catch { /* UTC */ }
    let data;
    try { data = await api('/home/daily-quest?time_zone=' + encodeURIComponent(zone)); }
    catch { card.hidden = true; return; }
    await _homeOpened(card);
    const quest = data && data.quest;
    if (!quest || !Array.isArray(quest.steps) || quest.steps.length !== 3) { card.hidden = true; return; }
    const mine = !!data.signed_in;
    const progress = Math.max(0, Math.min(3, Number(quest.progress) || 0));
    const streak = Math.max(0, Number(quest.streak) || 0);
    card.dataset.progress = mine ? String(progress) : '0';   // the three-part bar under the title
    // The head: what today's quest is and how far you are. The title is the quest's own, in full.
    document.getElementById('home-daily-kicker').textContent = !mine ? "TODAY'S QUEST"
        : quest.completed ? "TODAY'S QUEST · DONE" : `TODAY'S QUEST · ${progress} OF 3`;
    document.getElementById('home-daily-title').textContent = String(quest.title || '');
    const chip = document.getElementById('home-daily-chip');
    chip.replaceChildren();
    chip.hidden = !(mine && streak > 0);
    if (!chip.hidden) {
        const fire = document.createElement('i');
        fire.className = 'fa-solid fa-fire';
        fire.setAttribute('aria-hidden', 'true');
        chip.append(fire, ` ${streak}`);
        chip.title = `${streak}-day streak`;
        chip.setAttribute('aria-label', chip.title);
    }
    document.getElementById('home-daily-story').textContent = String(quest.story || '');
    // Each step is a row that takes you where it is done; the next one for you is marked.
    const siteName = (host) => {
        const part = String(host || '').split('.')[1] || '';
        return part ? 'OpenVibe.' + part.charAt(0).toUpperCase() + part.slice(1) : '';
    };
    const next = mine && !quest.completed ? quest.steps.find(step => !step.done) : null;
    const list = document.getElementById('home-daily-steps');
    list.replaceChildren();
    for (const step of quest.steps) {
        const row = document.createElement('li');
        const link = document.createElement('a');
        link.href = /^https:\/\//.test(step.href || '') ? step.href : 'https://openvibe.quest/';
        const icon = document.createElement('span');
        icon.className = 'ov-icon home-daily-site-icon';
        icon.dataset.icon = String(step.site || '').split('.')[1] || 'quest';
        icon.dataset.size = '32';
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = 'home-daily-step';
        const sentence = document.createElement('span');
        sentence.textContent = String(step.sentence || '');
        const where = document.createElement('small');
        where.textContent = step === next ? 'Next · ' + siteName(step.site) : siteName(step.site);
        text.append(sentence, where);
        link.append(icon, text);
        if (mine && step.done) {
            row.classList.add('is-done');
            const done = document.createElement('span');
            done.className = 'home-daily-check';
            done.textContent = '✓';
            done.setAttribute('aria-label', 'Done');
            link.append(done);
        } else {
            const go = document.createElement('i');
            go.className = 'fa-solid fa-chevron-right home-daily-go';
            go.setAttribute('aria-hidden', 'true');
            link.append(go);
        }
        if (step === next) row.classList.add('is-next');
        row.append(link);
        list.append(row);
    }
    // The door to Quest: what else is there, in one line.
    const more = data.more || {};
    const own = more.mine || null;
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const bits = [];
    if (own) {   // the streak is the chip in the head already
        if (own.badges) bits.push(plural(own.badges, 'badge', 'badges'));
        if (own.in_progress) bits.push(plural(own.in_progress, 'quest', 'quests') + ' going');
        const left = (Number(more.quests) || 0) - (Number(own.completed) || 0) - (Number(own.in_progress) || 0);
        if (left > 0) bits.push(`${left} more to try`);
    }
    if (!bits.length && more.quests) bits.push(`${more.quests} quests${more.sites ? ` on ${more.sites} sites` : ''}, each with a badge`);
    if (!bits.length) bits.push('Every quest, your badges and your streak');
    document.getElementById('home-daily-more-line').textContent = bits.join(' · ');
    const toggle = document.getElementById('home-daily-toggle');
    if (!toggle.dataset.wired) {
        toggle.dataset.wired = '1';
        toggle.addEventListener('click', () => {
            const body = document.getElementById('home-daily-body');
            body.hidden = !body.hidden;
            toggle.setAttribute('aria-expanded', String(!body.hidden));
            card.classList.toggle('open', !body.hidden);
        });
    }
    card.hidden = false;
}

/**
 * Demote the two explainer sections once someone has read them enough times.
 *
 * "One stream. Everywhere." and the about panel are the pitch: they exist to tell a first-time
 * visitor what this place is. By the twentieth visit they are furniture between the reader and
 * the streams, and the reader has long since stopped looking at them — but they still shouldn't
 * disappear, because someone may want to send the link to a friend or read the money section.
 *
 * So after 18 home page views they move to the bottom of the page instead, ahead of the
 * changelog and the legal row. Same content, out of the way. The count lives per-browser, and a
 * cleared cache simply means someone sees the pitch again, which is harmless.
 */
const HOME_INTRO_VIEWS_BEFORE_DEMOTING = 18;
const _INTRO_SEEN_KEY = 'ov_home_intro_seen';

/**
 * How many visits the reader has actually *seen* both introductions on.
 *
 * This used to count home page loads, which is not the same thing: someone who opens the home page
 * and goes straight to a stream never scrolled to either section, yet it still counted against
 * them. A sighting now needs both sections to have been on screen during the visit. The old
 * load count seeds the new one once, so people who were already past the threshold stay there.
 */
function _homeIntroSeenCount() {
    try {
        let raw = localStorage.getItem(_INTRO_SEEN_KEY);
        if (raw === null) {
            const legacy = parseInt(localStorage.getItem('ov_home_views') || '0', 10) || 0;
            raw = String(Math.min(legacy, HOME_INTRO_VIEWS_BEFORE_DEMOTING));
            localStorage.setItem(_INTRO_SEEN_KEY, raw);
        }
        return parseInt(raw, 10) || 0;
    } catch { return 0; }
}
let _introSightingArmed = false;
let _introCounted = false;
const _introSeen = new Set();
/**
 * One sighting of the introductions: the reader has seen both of them during this visit.
 *
 * The tour and the About banner are the two parts of the "New here?" block, one after the other on every screen
 * (2026-11-07: no tab row); each is seen when it scrolls past.
 */
function _introSeenNow(id) {
    if (_introCounted) return;
    _introSeen.add(id);
    if (_introSeen.size < 2) return;
    _introCounted = true;
    try { localStorage.setItem(_INTRO_SEEN_KEY, String(Math.min(_homeIntroSeenCount() + 1, 9999))); } catch { /* */ }
}
function _watchIntroSighting() {
    if (_introSightingArmed || !('IntersectionObserver' in window)) return;
    const tour = document.getElementById('home-tour-mount');
    const about = document.getElementById('home-cta-banner');
    if (!tour || !about) return;
    _introSightingArmed = true;
    const io = new IntersectionObserver((entries) => {
        for (const en of entries) if (en.isIntersecting) _introSeenNow(en.target.id);
    }, { threshold: 0.25 });
    io.observe(tour); io.observe(about);
}

/**
 * Once both introductions have been seen enough times, they go to the very end of the page.
 *
 * They are one block now — the tour, the About banner and the network hub behind one row of tabs — and
 * they move as that block, in order, after the changelog. The old version appended to the *first* .container on
 * the home page — but the changelog lives in a later one, so "moved to the bottom" actually landed them in the
 * middle of the page, above Recently Online.
 */
/**
 * The restream tour (public/js/home-tour.js, feature homeTour) sits below the fold: its code loads when the mount
 * nears the viewport. The mount is a panel of the "New here?" block now, so it can be hidden while another tab is
 * open — force=true loads it at once, which is what opening its tab does.
 */
let _homeTourArmed = false;
let _homeTourLoading = false;
function _loadHomeTour() {
    if (_homeTourLoading || !window.ov) return;
    _homeTourLoading = true;
    window.ov.load('homeTour').catch(() => { _homeTourLoading = false; _homeTourArmed = false; });
}
function _lazyHomeTour(force) {
    const el = document.getElementById('home-tour-mount');
    if (!el || !window.ov) return;
    if (force) { _loadHomeTour(); return; }
    if (_homeTourArmed) return;
    _homeTourArmed = true;
    if (!('IntersectionObserver' in window)) return _loadHomeTour();
    const io = new IntersectionObserver((ents) => { if (ents.some((e) => e.isIntersecting)) { io.disconnect(); _loadHomeTour(); } }, { rootMargin: '800px 0px' });
    io.observe(el);
}

function demoteHomeIntroSections() {
    _lazyHomeTour();
    _watchIntroSighting();
    if (_homeIntroSeenCount() < HOME_INTRO_VIEWS_BEFORE_DEMOTING) return;
    const block = document.getElementById('home-intro');
    if (!block || block.dataset.ovDemoted) return;
    const containers = document.querySelectorAll('#page-home > .container, #page-home .container');
    const changelog = document.getElementById('home-changelog-wrapper');
    const last = (changelog && changelog.closest('.container')) || containers[containers.length - 1];
    if (!last) return;
    block.dataset.ovDemoted = '1';
    block.classList.add('home-intro-demoted');
    // The intro stays inside the OpenVibe part (it holds New here? and the network): to the end of that part.
    const part = block.closest('.home-part');
    try { (part || last).appendChild(block); } catch { /* */ }
}

/* ── The OpenVibe network (2026-11-07 redesign) ──────────────────────────────────────────────────────────────
 * The section's tiles are in the page already (scripts/build-network-section.js, from OpenVibe.Network's frame), so
 * crawlers and a reader without scripts get every site. Here it comes alive:
 *   - the first time it nears the screen its tiles rise in, in order, and the count of sites counts up;
 *   - the ring icons are drawn by openvibe-shared's ov-icons (loaded then, not with the page);
 *   - the jump links glide to their group; the "OV mark" button opens the network's site switcher;
 *   - "Create your free account" is only for a reader who is not signed in;
 *   - the frame the navbar already holds is read again, and a site that opened since the page was built is added to
 *     its group (DOM nodes, https OpenVibe addresses only), so the section is never behind for long. */
const _OVNET_HOST = /(^|\.)(openvibe\.[a-z]+|open\.shoes|openre\.stream)$/i;
const _OVNET_NEVER = /(^|\.)(openvibe\.(fund|ai|recipes|page)|openvalve\.games|therecipelist\.com)$/i;
// app.js's currentUser is a script-level binding, not a window property: window.currentUser was always undefined, so the
// button showed to people who were signed in (the owner, 11-09). The event's user wins when there is one.
function _ovnetSignedIn(root, user) {
    const cta = root.querySelector('[data-ovnet-signin]');
    const me = user !== undefined ? user : (typeof currentUser !== 'undefined' ? currentUser : null); // eslint-disable-line no-undef
    if (cta) cta.hidden = !!me;
}
/** The menu button in the bar, whichever one this page shows. */
function _ovnetMenuButton() {
    const visible = (el) => el && el.getBoundingClientRect().width > 0;
    return [document.getElementById('openvibe-burger'), document.getElementById('openvibe-search-btn'), document.getElementById('openvibe-switch-btn')].find(visible) || null;
}

/**
 * The line about the menu draws the bar's own button (2026-11-14, the owner: "sync" — the line drew its own copy, which
 * fell behind the bar's): its picture is the real button's, copied when the bar is there.
 */
function _ovnetSyncOrb(root) {
    const real = _ovnetMenuButton();
    const svg = real && real.querySelector('svg');
    const orb = root.querySelector('[data-ovnet-switcher] .ovnet-orb');
    if (!svg || !orb) return false;
    const copy = svg.cloneNode(true);
    copy.removeAttribute('id');
    copy.setAttribute('aria-hidden', 'true');
    orb.replaceChildren(copy);
    return true;
}

/**
 * Pressing the line: its picture flies up to the real button, the button lights, then the menu opens (so the next time
 * the person knows where it is). The bar comes back first if it stepped away on the way down. Motion Off: it just opens.
 */
function _ovnetOpenMenu(line) {
    const menu = _ovnetMenuButton();
    if (!menu) return;
    const bar = document.querySelector('.openvibe-navbar.ovnav-hide');
    if (bar) bar.classList.remove('ovnav-hide');
    const motion = document.documentElement.dataset.ovMotion;
    const still = motion === 'off' || (motion !== 'full' && window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
    const press = () => {
        menu.classList.add('ovnet-point');
        setTimeout(() => { menu.classList.remove('ovnet-point'); }, 900);
        menu.click();
    };
    const from = line.querySelector('.ovnet-orb');
    if (still || !from || typeof from.animate !== 'function') { press(); return; }
    const a = from.getBoundingClientRect();
    const ghost = from.cloneNode(true);
    ghost.classList.add('ovnet-ghost');
    Object.assign(ghost.style, { left: `${a.left}px`, top: `${a.top}px`, width: `${a.width}px`, height: `${a.height}px` });
    document.body.appendChild(ghost);
    // Measured after the bar is back (its slide takes .32 s).
    setTimeout(() => {
        const b = menu.getBoundingClientRect();
        const dx = b.left + b.width / 2 - (a.left + a.width / 2);
        const dy = b.top + b.height / 2 - (a.top + a.height / 2);
        const k = Math.max(0.5, Math.min(1, b.width / a.width));
        const fly = ghost.animate([
            { transform: 'translate(0, 0) scale(1)', opacity: 1 },
            { transform: `translate(${dx * 0.55}px, ${dy * 0.55 - 40}px) scale(${(1 + k) / 2})`, opacity: 1, offset: 0.6 },
            { transform: `translate(${dx}px, ${dy}px) scale(${k})`, opacity: 0 },
        ], { duration: 560, easing: 'cubic-bezier(.3, .7, .2, 1)' });
        fly.onfinish = () => { ghost.remove(); press(); };
        fly.oncancel = () => { ghost.remove(); };
    }, bar ? 340 : 0);
}

function _ovnetCount(root) {
    const el = root.querySelector('.ovnet-count');
    const n = Number(root.querySelector('.ovnet-groups')?.dataset.sites || el?.dataset.count || 0);
    if (!el || !n) return;
    el.dataset.count = String(n);
    if (document.documentElement.getAttribute('data-ov-motion') === 'off') { el.textContent = String(n); return; }
    const clock = window.performance || Date;
    const t0 = clock.now(), dur = 900;
    const step = (t) => {
        const k = Math.min(1, (t - t0) / dur);
        el.textContent = String(Math.round(n * (1 - Math.pow(1 - k, 3))));
        if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
}
function _ovnetIcons() {
    if (window.OpenVibeIcons) { try { window.OpenVibeIcons.mount(document.getElementById('home-network')); } catch { /* */ } return; }
    if (document.querySelector('script[data-ovnet-icons]')) return;
    const sc = document.createElement('script');
    sc.src = (window.ov && ov.url) ? ov.url('/shared/ov-icons.js') : '/shared/ov-icons.js'; sc.defer = true; sc.dataset.ovnetIcons = '1';
    sc.onload = () => { try { window.OpenVibeIcons && window.OpenVibeIcons.mount(document.getElementById('home-network')); } catch { /* */ } };
    document.head.appendChild(sc);
}
/** A site the frame lists that the page does not have yet: added to its group, built from DOM nodes. */
function _ovnetAddMissing(root, frame) {
    const nav = frame && Array.isArray(frame.nav) ? frame.nav : [];
    const have = new Set([...root.querySelectorAll('.ovnet-site[data-site]')].map((a) => a.dataset.site));
    let added = 0;
    for (const s of nav) {
        if (!s || typeof s.url !== 'string' || typeof s.name !== 'string' || !s.id) continue;
        const id = String(s.id).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
        if (!id || have.has(id)) continue;
        let u; try { u = new URL(s.url); } catch { continue; }
        if (u.protocol !== 'https:' || !_OVNET_HOST.test(u.hostname) || _OVNET_NEVER.test(u.hostname)) continue;
        const gid = String(s.group || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
        const group = (gid && root.querySelector(`.ovnet-group[data-group="${gid}"] .ovnet-sites`)) || root.querySelector('.ovnet-group:last-of-type .ovnet-sites');
        if (!group) continue;
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.className = 'ovnet-site'; a.href = u.href; a.dataset.site = id; a.style.setProperty('--i', String(have.size + added));
        const ic = document.createElement('span');
        ic.className = 'ov-icon'; ic.dataset.icon = String(s.icon || id).replace(/[^a-z0-9-]/gi, '').slice(0, 32); ic.dataset.size = '40'; ic.setAttribute('aria-hidden', 'true');
        const txt = document.createElement('span'); txt.className = 'ovnet-txt';
        const b = document.createElement('b'); b.textContent = String(s.name).slice(0, 40);
        const small = document.createElement('small'); small.textContent = u.hostname;
        txt.append(b, small);
        if (s.tagline) { const line = document.createElement('span'); line.textContent = String(s.tagline).slice(0, 90); txt.append(line); }
        a.append(ic, txt); li.append(a); group.append(li);
        added++;
    }
    if (!added) return;
    for (const g of root.querySelectorAll('.ovnet-group')) {
        const n = g.querySelectorAll('.ovnet-site').length;
        const badge = g.querySelector('.ovnet-n'); if (badge) badge.textContent = String(n);
        const jump = [...root.querySelectorAll('.ovnet-jump a')].find((x) => x.getAttribute('href') === `#${g.id}`); const jb = jump && jump.querySelector('b'); if (jb) jb.textContent = String(n);
    }
    const total = root.querySelectorAll('.ovnet-site').length;
    const groups = root.querySelector('.ovnet-groups'); if (groups) groups.dataset.sites = String(total);
    const count = root.querySelector('.ovnet-count'); if (count) { count.dataset.count = String(total); count.textContent = String(total); }
    if (window.OpenVibeIcons) { try { window.OpenVibeIcons.mount(root); } catch { /* */ } }
}
function initHomeNetwork() {
    const root = document.getElementById('home-network');
    if (!root || root._ovnet) return;
    root._ovnet = true;
    _ovnetSignedIn(root);
    window.addEventListener('openvibe-auth-changed', (e) => _ovnetSignedIn(root, e && e.detail ? e.detail.user : undefined));
    // Glide to a group; the address keeps the group, so the link can be shared.
    root.addEventListener('click', (e) => {
        const jump = e.target.closest('.ovnet-jump a[href^="#"]');
        if (jump) {
            const to = document.getElementById(jump.getAttribute('href').slice(1));
            if (to) { e.preventDefault(); to.scrollIntoView({ behavior: 'smooth', block: 'start' }); try { history.replaceState(history.state, '', jump.getAttribute('href')); } catch { /* */ } }
            return;
        }
        const sw = e.target.closest('[data-ovnet-switcher]');
        if (sw) _ovnetOpenMenu(sw);
    });
    // The first time it nears the screen: tiles rise in, the count counts up, the ring icons load.
    const wake = () => {
        if (root._ovnetAwake) return;
        root._ovnetAwake = true;
        root.classList.add('is-in');
        if (!_ovnetSyncOrb(root)) setTimeout(() => _ovnetSyncOrb(root), 1500);
        _ovnetCount(root);
        _ovnetIcons();
    };
    if ('IntersectionObserver' in window && !(window.matchMedia && (document.documentElement.getAttribute('data-ov-motion') === 'off'))) {
        root.classList.add('is-armed');
        const io = new IntersectionObserver((entries) => {
            if (entries.some((en) => en.isIntersecting)) { io.disconnect(); requestAnimationFrame(wake); }
        }, { rootMargin: '0px 0px -10% 0px', threshold: 0.05 });
        io.observe(root);
        // Never left invisible: if the observer has not fired in a few seconds of the section being on screen, show it.
        // Read on a frame (2026-11-19): read from the timer, it forced a layout while the page was still being drawn.
        // The section that skips its rendering off screen is read by its own box (reading inside it rendered all of it, 11-20).
        setTimeout(() => requestAnimationFrame(() => { try { if (!root._ovnetAwake && (root.closest('.home-part, .home-section-lazy') || root).getBoundingClientRect().top < window.innerHeight) wake(); } catch { wake(); } }), 4000);
    } else wake();
    // Sites that opened since the page was built.
    try {
        const F = window.OpenVibeFrame;
        if (F && typeof F.get === 'function') {
            const now = F.get((d) => _ovnetAddMissing(root, d));
            if (now) _ovnetAddMissing(root, now);
        }
    } catch { /* the built list stands */ }
}

// The row's links to this site (Build & Mod → /documentation) change page inside it, like every other link on Live; the
// other apps' links leave as links. One listener on the place, so the server's row, a fetched one and the shared row's
// copies of its first and last apps are all covered. A drag of the row is not a click: ov-app-row.js stops that click
// before it gets here (and says so with preventDefault).
function _heroAppsLinks(place) {
    if (place._ovSameSite) return;
    place._ovSameSite = true;
    place.addEventListener('click', (e) => {
        if (e.defaultPrevented) return;
        const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a || !place.contains(a) || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
        const href = a.getAttribute('href');
        if (!/^\/(?![/\\])/.test(href)) return;   // another site, or one written as //host or /\host
        handleLinkClick(e, href);
    });
}

// The apps row: in the page when the server drew "/"; fetched once for someone who came from another page of the site.
async function _heroAppsRow() {
    const place = document.getElementById('hero-apps');
    if (place) _heroAppsLinks(place);
    if (!place || place.dataset.filled != null) return;
    place.dataset.filled = '';
    try {
        const r = await fetch('/fragments/home-app-row.html');
        if (!r.ok) throw new Error(String(r.status));
        place.innerHTML = await r.text();   // our own server's markup, the same the page itself is sent with
        window.OVAppRow?.mount(place.firstElementChild);
    } catch { delete place.dataset.filled; }
}

/** The home's blocks below the first screen open when they come near (public/js/home-fold.js): what fills one waits for
 *  it, its data kept as data (the latest call per key). Without home-fold.js every block is open. */
function _homeLater(el, key, fn) { return typeof OVHomeFold !== 'undefined' ? OVHomeFold.later(el, key, fn) : fn; }
function _homeOpened(el) { return typeof OVHomeFold !== 'undefined' ? OVHomeFold.opened(el) : Promise.resolve(); }

async function loadHome() {
    _heroAppsRow();
    _homeLater('home-network', 'network', initHomeNetwork)();    // the OpenVibe network: every site, alive (no tabs: everything shows)
    demoteHomeIntroSections();
    void loadHomeChangelog();
    _initHomeAbout();
    updateNavHeroTransparency();  // transparent nav over the hero at the top
    void loadHeroData();      // stats bar, floating-thumbnail collage, AI slogans
    void loadDailyQuest();     // shared daily quest from OpenVibe.Quest

    // Claim the space every feed is about to fill. Without this the page arrives as a short
    // column that grows in jumps as each request lands, which reads as slow and shoves content
    // around under the reader's thumb. Placeholders are cleared by whoever renders real content,
    // with a backstop below so nothing shimmers forever after a failed request.
    if (window.OVSkeleton) {
        // The server sized the live grid when it rendered the page (data-live-now: that many placeholders, or the
        // "No one is streaming" panel already showing); one fetched as a fragment still gets them here.
        const liveGrid = document.getElementById('stream-grid-live');
        if (!liveGrid || !liveGrid.hasAttribute('data-live-now')) OVSkeleton.cards('stream-grid-live');
        OVSkeleton.block('home-digest', { rows: 3 });
        OVSkeleton.block('home-star-section', { rows: 4, height: 140 });
        setTimeout(() => OVSkeleton.clearAll(), 9000);
    }

    // Reset homepage rails on fresh load
    homeRailReset();

    // Deliberately NOT awaited. Every other section used to sit behind this one request, so a
    // slow /streams held up the clips, VODs, pastes, digest and star rails even though none of
    // them depend on it. They all start together now and each fills in as it arrives.
    void (async () => { try {
        // Paint last visit's grid immediately, then reconcile with what is live now. The cached
        // copy is at most 20 seconds old; anything older falls through to a normal load and the
        // placeholders cover the gap.
        await apiSWR('/streams', (liveData) => {
            // Newest first, never by crowd (market research, Live outcome: a channel that just went live is seen,
            // instead of the biggest staying on top). The server's own order stays for its other readers.
            const streams = (liveData.streams || []).slice().sort((a, b) => (Date.parse(b.started_at) || 0) - (Date.parse(a.started_at) || 0));
            document.getElementById('live-count').textContent = streams.length;
            // The cards, the topics and the featured player (its video) wait for the grid to open; the two hidden
            // blocks above it open with it.
            _homeLater('stream-grid-live', 'live', () => {
                const noLiveEl = document.getElementById('no-live-streams');
                if (noLiveEl) noLiveEl.style.display = streams.length ? 'none' : '';
                renderStreamGrid('stream-grid-live', streams, true);
                _homeTopicsSync(streams);
                _homeFeaturedSync(streams.length > 0);
                if (window.homeFeatured && homeFeatured.markGrid) homeFeatured.markGrid();
            })();
        }, { ttl: 20000 });
    } catch (e) {
        console.error('Failed to load live streams', e);
        // Never leave placeholders shimmering over a failed request.
        if (window.OVSkeleton) OVSkeleton.clear('stream-grid-live');
        const noLiveEl = document.getElementById('no-live-streams');
        if (noLiveEl) noLiveEl.style.display = '';
    } })();

    loadHomeRecentOnline();
    loadHomeFeedGlimpse();    // the start of the network's feed, under Live Now (drawn when it comes near)
    void loadHomePulse();     // happening-now rail + weekly leaders + AI moments + latest update
    void loadHomeDigest();    // "while you were away" / "lately on OpenVibe" — everyone
    void loadHomeStar();      // "Star of OpenVibe" spotlight (star_streamer setting)

    // The week's most watched, then recent VODs
    void loadHomeTrending();
    loadHomeRecentVods();
    // Load recent clips
    loadHomeClips();
    // Load recent pastes
    loadHomePastes();

    startHomeRefresh(); // live grid + sections auto-update in real time
}

/* ── A glimpse of the same Feed as the menu (plan §V.1) ── */
const _homeFeedGlimpses = new WeakMap();
const HOME_FEED_TIMEOUT_MS = 8000;
const HOME_FEED_RECENT_MS = 60000;

function openHomeFeed() {
    if (window.OpenVibeNavbar && typeof OpenVibeNavbar.openSearch === 'function') { OpenVibeNavbar.openSearch('', 'feed'); return; }
    location.href = 'https://openvibe.network/feed';
}

function _homeFeedViewerKey() {
    const p = typeof currentUser !== 'undefined' ? currentUser : null;
    return p && !p.is_anon ? String(p.subject_id || p.id || '') : '';
}

function loadHomeFeedGlimpse() {
    const section = document.getElementById('home-feed-glimpse');
    const list = document.getElementById('home-feed-glimpse-list');
    if (!section || !list || !window.ov) return;
    const scope = ov.scope();
    let state = _homeFeedGlimpses.get(list);
    if (!state) {
        state = { scope: null, sizes: new Map(), skeleton: list.firstElementChild?.cloneNode(true) };
        _homeFeedGlimpses.set(list, state);
    }
    if (state.scope === scope) return;
    state.scope = scope;
    let near = false, serial = 0, ownComments = null;
    // As many cards as fill whole rows of home.css's grid: 1 column (3), 2 or 3 columns (6), 4 columns from 1500 px (8).
    const wide = window.matchMedia('(min-width: 700px)'), widest = window.matchMedia('(min-width: 1500px)');
    const live = () => !scope.disposed && list.isConnected && _homeIsActive();
    const wait = () => {
        section.hidden = false; list.classList.remove('is-ready');
        list.replaceChildren(...(state.skeleton ? [state.skeleton.cloneNode(true)] : []));
    };
    const mount = async () => {
        if (!near || !live()) return;
        const id = ++serial, glimpse = widest.matches ? 8 : wide.matches ? 6 : 3, viewerKey = _homeFeedViewerKey();
        let entry = state.sizes.get(glimpse);
        if (!(entry && entry.viewerKey === viewerKey && Date.now() < entry.until)) entry = null;
        if (!entry || list.firstElementChild !== entry.el) wait();
        let scriptDeadline;
        try {
            // The menu may already have loaded this exact Shared module; don't ask for it again.
            if (!window.OpenVibeHome?.glimpse || typeof _homeFeedPlace !== 'function') {
                await Promise.race([
                    ov.load('homeFeedGlimpse'),
                    new Promise((_, reject) => { scriptDeadline = scope.timeout(() => reject(new Error('Shared feed did not load')), HOME_FEED_TIMEOUT_MS); }),
                ]);
            }
            if (!live() || id !== serial) return;
            const feed = window.OpenVibeHome?.feed;
            if (typeof feed !== 'function' || !window.OpenVibeHome.glimpse) throw new Error('Shared feed unavailable');
            if (!entry) { entry = _homeFeedMount(feed, glimpse, viewerKey); state.sizes.set(glimpse, entry); }
            const ready = await entry.ready;
            if (!live() || id !== serial) return;
            if (!ready) { section.hidden = true; list.replaceChildren(); return; }
            list.classList.add('is-ready');
            if (list.firstElementChild !== entry.el) list.replaceChildren(entry.el);
        } catch { if (live() && id === serial) { section.hidden = true; list.replaceChildren(); } }
        finally { clearTimeout(scriptDeadline); }
    };
    function closeComments() {
        ownComments?.querySelector('button[aria-label="Close"]')?.click();
        ownComments = null;
    }
    scope.listen(list, 'click', (event) => {
        // Only close the body-level Shared comment sheet owned by this route's feed.
        if (event.defaultPrevented && event.target.closest?.('.ovfd-reply')) {
            ownComments = document.querySelector('.ovfd-sheet-wrap:not(.is-leaving)');
        }
    });
    scope.onDispose(() => {
        closeComments();
        // A hidden SPA page must not keep a preview video playing or accept an older route's paint.
        list.querySelectorAll('video').forEach((video) => video.pause());
        list.replaceChildren();
    });
    scope.listen(wide, 'change', mount);
    scope.listen(widest, 'change', mount);
    scope.listen(window, 'openvibe-auth-changed', () => { closeComments(); void mount(); });
    const start = () => { if (!near && live()) { near = true; void mount(); } };
    if (typeof IntersectionObserver !== 'function') { wait(); start(); return; }
    const io = scope.observe(new IntersectionObserver((es) => {
        if (es.some((e) => e.isIntersecting)) { io.disconnect(); start(); }
    }, { rootMargin: '800px 0px' }));
    _homeOpened(section).then(() => { if (!scope.disposed) { wait(); io.observe(section); } });
}

/* ── Community pulse: happening-now rail, weekly leaders, AI moments, latest ship ── */
let _homePulseRequest = 0;
async function loadHomePulse() {
    // 12-21/22 reviews: only the latest request draws. Until it answers, or if it fails, the picks keep their nodes but show
    // no picture or name; a kept copy draws no pick. It is drawn with the time it was received (its activity's timers).
    const request = ++_homePulseRequest;
    const latest = () => request === _homePulseRequest;
    const row = document.getElementById('home-moments-row');
    homeMomentsWithhold(row);
    const draw = _homeLater('home-pulse-section', 'pulse', (p, at) => { if (latest()) _renderHomePulse(p, at); });
    try {
        await apiSWR('/home/pulse', (pulse, cached, at) => {
            if (cached && latest() && row?.dataset.picks === undefined) draw({ ...pulse, moments: [] }, at);
        }, { ttl: 10 * 60 * 1000, isCurrent: latest, onFresh: (pulse) => draw(pulse) });
    } catch { /* the picks stay withheld */ }
}
function _renderHomePulse(p, at = Date.now()) {
    /** A person's initial gets their own colour (their profile colour, else one drawn from the name), never a flat accent,
     *  and the ink that reads on it: white or near-black, whichever keeps 4.5:1 on both ends of the face's gradient (the
     *  colour, and the colour 22 % darker); a colour where neither does is darkened until white does (12-20 review: white
     *  on a white profile colour was 1:1, on a drawn amber 1.8:1). */
    function _faceTint(face, p) {
        const hex = String((p && p.profile_color) || '');
        let rgb;
        if (/^#[0-9a-f]{6}$/i.test(hex)) rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
        else {
            const name = String((p && (p.username || p.display_name || p.name)) || '');
            let h = 0;
            for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
            const sat = 0.62, li = 0.5, amp = sat * Math.min(li, 1 - li), k = (n) => (n + h / 30) % 12;
            rgb = [0, 8, 4].map((n) => Math.round(255 * (li - amp * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))));
        }
        const lum = (c) => c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
            .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
        const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const INK = 0.0056;   // #111
        let white = 0, dark = 0;
        for (let step = 0; step < 16; step++) {
            const ends = [lum(rgb), lum(rgb.map((v) => v * 0.78))];
            white = Math.min(...ends.map((L) => ratio(1, L)));
            dark = Math.min(...ends.map((L) => ratio(L, INK)));
            if (white >= 4.6 || dark >= 4.6) break;
            rgb = rgb.map((v) => Math.round(v * 0.9));
        }
        face.style.setProperty('--face-tint', `rgb(${rgb.join(' ')})`);
        face.classList.toggle('is-light', dark > white);
    }
    if (!p) return;

    // The hero one-liner ("shipped 5m ago: …") is the network's shared view (openvibe-shared
    // shipped.js, data-ov-shipped="latest" on #hero-latest), mounted by loadShipped().

    const grid = document.getElementById('pulse-grid');
    const section = document.getElementById('home-pulse-section');
    if (!grid || !section) return;
    const cards = [];
    // opts.big: the large text when it is not the number itself ("1 h 4 m"); opts.icon: a network-wide card's glyph, in
    // place of a person's picture (no letter: the owner, 12-15, "i kinda hate this letter").
    const add = (kicker, person, value, context, href, opts = {}) => {
        const number = Number(value);
        if (!Number.isFinite(number) || number <= 0) return;
        const card = document.createElement('a');
        card.className = 'pulse-card pulse-fact-card';
        card.href = href;
        const k = document.createElement('span');
        k.className = 'pulse-kicker';
        k.textContent = kicker;
        const identity = document.createElement('span');
        identity.className = 'pulse-fact-identity';
        const face = document.createElement('span');
        face.className = 'pulse-fact-face';
        // The name as the person set it ("Alex", not "@alex"), and the face is their picture, whole: the initial only when
        // there is no picture or it does not load (12-15, the owner: "still doesnt use my set display name", "i kinda hate
        // this letter … it adds to top instead of being full size avatar").
        const name = String(person.display_name || person.username || person.name || 'OpenVibe');
        const initial = name.charAt(0).toUpperCase();
        if (opts.icon) {
            const g = document.createElement('i');
            g.setAttribute('data-ov-icon', opts.icon);
            g.setAttribute('aria-hidden', 'true');
            face.append(g);
            face.classList.add('is-glyph');
        } else if (person.avatar_url) {
            const img = document.createElement('img');
            const avatar = String(person.avatar_url);
            // Legacy Twitch pictures use the same image proxy as the home digest.
            img.src = avatar.startsWith('https://static-cdn.jtvnw.net/')
                ? `/api/img-proxy?url=${encodeURIComponent(avatar)}`
                : ovImgW(avatar, 96);   // shown at 34 px: the whole 512 px picture was 80 KB, this is 4 (12-22)
            img.alt = '';
            img.loading = 'lazy';
            // 12-20 (the owner: "broken default avatar"): a picture that fails to load left the face marked has-pic, so the
            // initial stood dark on the dark picture background; it falls back to the coloured initial like no picture at all
            // 12-22: the face keeps its colour until the picture is really there, shows the initial after a second, and asks
            // once more after six; clocks run from the request (home-pulse-face-fallback-chrome.test.js says why).
            const standIn = () => { if (!face.classList.contains('has-pic') && !face.querySelector('b')) { const b = document.createElement('b'); b.textContent = initial; face.prepend(b); } };
            let late = 0, stuck = 0, started = false, seen = null, loaded = false;
            const settle = () => { clearTimeout(late); clearTimeout(stuck); if (seen) seen.disconnect(); };
            const shown = () => { loaded = true; settle(); const b = face.querySelector('b'); if (b) b.remove(); face.classList.add('has-pic'); };
            const asked = () => {
                if (started) return;
                started = true;
                late = setTimeout(standIn, 1000);
                stuck = setTimeout(() => { if (img.isConnected && !loaded && !(img.complete && img.naturalWidth)) { const again = img.src; img.src = again + (again.includes('?') ? '&' : '?') + 'again=1'; } }, 6000);
            };
            _faceTint(face, person);
            img.onload = shown;
            img.onerror = () => {
                settle();
                if (_wholeOnce(img, avatar)) { started = false; asked(); return; }
                img.remove(); face.classList.remove('has-pic'); standIn();
            };
            face.append(img);
            if (img.complete && img.naturalWidth) shown();
            else if (typeof IntersectionObserver === 'function') {
                seen = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { seen.disconnect(); asked(); } });
                seen.observe(img);
            } else asked();
        } else { face.textContent = initial; _faceTint(face, person); }
        const label = document.createElement('span');
        label.textContent = name;
        if (person.username && person.display_name && person.display_name.toLowerCase() !== person.username.toLowerCase()) label.title = '@' + person.username;
        if (person.subject) label.dataset.ovSubject = person.subject;
        identity.append(face, label);
        const big = document.createElement('strong');
        big.className = 'pulse-fact-number';
        big.textContent = opts.big || new Intl.NumberFormat().format(number);
        const sub = document.createElement('span');
        sub.className = 'pulse-fact-context';
        sub.textContent = context;
        card.append(k, identity, big, sub);
        cards.push(card);
    };
    // A total is the count only when every place reported (viewer-totals.js complete); anything else, the totals read
    // failing included, is a floor.
    if (p.liveNow) add('LIVE NOW', p.liveNow, p.liveNow.total_viewer_count != null ? p.liveNow.total_viewer_count : p.liveNow.viewer_count, [p.liveNow.viewer_count_complete !== true ? 'at least this many watching' : Number(p.liveNow.total_viewer_count != null ? p.liveNow.total_viewer_count : p.liveNow.viewer_count) === 1 ? 'viewer watching' : 'viewers watching', Number(p.liveNow.ai_viewer_count) > 0 ? `${Number(p.liveNow.ai_viewer_count)} AI` : ''].filter(Boolean).join(' · '), '/@' + encodeURIComponent(p.liveNow.username));
    // 12-15 (the owner: "more … recently live … channels, active people … community stats"): the stream that ended last,
    // the last day's streams and chat, the week's new channels and the day's follows.
    const plural = (n, one, many) => `${new Intl.NumberFormat().format(n)} ${n === 1 ? one : many}`;
    const wrapped = p.justWrapped;
    if (wrapped && wrapped.username) {
        const sec = Math.round(Number(wrapped.seconds) || 0);
        const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
        const peak = Number(wrapped.peak_viewers) || 0;
        const ago = typeof timeAgo === 'function' ? timeAgo(wrapped.ended_at) : '';
        add('JUST WRAPPED', wrapped, sec, [ago ? `ended ${ago}` : 'live', peak > 1 ? `peak ${plural(peak, 'viewer', 'viewers')}` : ''].filter(Boolean).join(' · '),
            '/@' + encodeURIComponent(wrapped.username), { big: h ? `${h} h ${m} m` : `${Math.max(1, m)} min` });
    }
    const day = p.streamsDay;
    if (day && Number(day.streams) > 0) {
        add('STREAMS TODAY', { name: 'OpenVibe.Live' }, Number(day.streams), `${Number(day.hours) || 0} hours live on ${plural(Number(day.channels) || 0, 'channel', 'channels')}`, '/vods', { icon: 'live' });
    }
    if (p.chatDay) add('CHAT TODAY', { name: 'Stream chat' }, p.chatDay.messages, `messages from ${plural(Number(p.chatDay.chatters) || 0, 'person', 'people')}`, '/chat', { icon: 'chat' });
    if (p.topStreamer) add('TOP STREAMER THIS WEEK', p.topStreamer, p.topStreamer.hours, 'hours streamed · peak ' + Number(p.topStreamer.peak_viewers || 0) + ' viewers', '/@' + encodeURIComponent(p.topStreamer.username));
    // The last hour's card is the hour's actual count, never a rate rounded to a whole minute (40 messages is not "1 a
    // minute"); a stored pulse from before `messages` has no count to show for its hour, so it has no card.
    const chatty = p.busiestChat;
    if (chatty && chatty.window === 'last hour') {
        const n = Number(chatty.messages);
        if (Number.isSafeInteger(n) && n > 0) add('BUSIEST CHAT', chatty, n, `${n === 1 ? 'message' : 'messages'} in the last hour`, '/@' + encodeURIComponent(chatty.username));
    } else if (chatty && Number(chatty.messages_per_minute) > 0) {
        add('BUSIEST CHAT', chatty, chatty.messages_per_minute, 'messages a minute · ' + chatty.window, '/@' + encodeURIComponent(chatty.username));
    }
    if (p.topFan) add('TOP FANS THIS WEEK', p.topFan, p.topFan.points, 'channel points earned', '/@' + encodeURIComponent(p.topFan.username));
    const fresh = p.newChannels;
    if (fresh && fresh.newest && fresh.newest.username) {
        add('NEW THIS WEEK', fresh.newest, Number(fresh.count), `${Number(fresh.count) === 1 ? 'channel' : 'channels'} went live for the first time`, '/@' + encodeURIComponent(fresh.newest.username));
    }
    // The most-followed channel that went live for the first time this week (plan views Happening Now).
    const newStar = p.mostFollowedNewChannel;
    if (newStar && newStar.username && Number(newStar.follows) > 0) {
        add('MOST-FOLLOWED NEW CHANNEL', newStar, Number(newStar.follows), `${plural(Number(newStar.follows), 'follower', 'followers')} · went live for the first time this week`, '/@' + encodeURIComponent(newStar.username));
    }
    const follows = p.followsDay;
    if (follows && Number(follows.follows) > 0) {
        const to = p.newestFollow && p.newestFollow.streamer_username ? '/@' + encodeURIComponent(p.newestFollow.streamer_username) : '/';
        add('NEW FOLLOWS TODAY', { name: 'Follows' }, Number(follows.follows), `across ${plural(Number(follows.channels) || 0, 'channel', 'channels')}`, to, { icon: 'heart' });
    }
    // 12-16 (the owner: "maybe add new user stats … and more cool metrics to this"): the week's people and watching,
    // each beside the week before where there is one.
    // A week is compared with the one before only when both are known: before null (the server could not tell) shows
    // no comparison, and a known zero before says so instead of a made-up percentage. A pulse without priorsVerified
    // (a stored or cached one from before it) may carry an unknown as 0, so none of its weeks is compared.
    const versus = (now, before) => {
        if (p.priorsVerified !== true || before == null || before === '' || !Number.isFinite(Number(before))) return '';
        const a = Number(now) || 0, b = Number(before);
        if (!b) return a > 0 ? 'none last week' : '';
        const pct = Math.round(((a - b) / b) * 100);
        return pct === 0 ? 'same as last week' : `${pct > 0 ? 'up' : 'down'} ${Math.abs(pct)}% on last week`;
    };
    const joined = p.newPeople;
    if (joined && Number(joined.count) > 0) {
        const who = joined.newest && joined.newest.username ? joined.newest : null;
        add('NEW PEOPLE THIS WEEK', who || { name: 'OpenVibe.Live' }, Number(joined.count),
            [`${Number(joined.count) === 1 ? 'person' : 'people'} joined`, who ? `newest: ${who.display_name || who.username}` : '', versus(joined.count, joined.before)].filter(Boolean).join(' · '),
            who ? '/@' + encodeURIComponent(who.username) : '/', who ? {} : { icon: 'user' });
    }
    const watchedWeek = p.watchedWeek;
    if (watchedWeek && Number(watchedWeek.hours) > 0) {
        add('WATCHED THIS WEEK', { name: 'Viewers' }, Number(watchedWeek.hours),
            // Hours the sampler did not fully cover are a floor (watchedWeek.complete), as LIVE NOW's partial total is.
            [watchedWeek.complete === true ? 'hours of live watched' : 'at least this many hours of live watched', versus(watchedWeek.hours, watchedWeek.before)].filter(Boolean).join(' · '), '/vods',
            { icon: 'eye', big: new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(Number(watchedWeek.hours)) });
    }
    const peakHour = p.busiestHour;
    if (peakHour && Number.isFinite(Number(peakHour.hour_utc)) && Number(peakHour.viewers) > 0) {
        // The hour in the reader's own time: the server counts it in UTC.
        const at = new Date();
        at.setUTCHours(Number(peakHour.hour_utc), 0, 0, 0);
        const local = at.toLocaleTimeString([], { hour: 'numeric' });
        add('BUSIEST HOUR', { name: 'This week' }, Number(peakHour.viewers),
            `when the most people watch · about ${plural(Math.round(Number(peakHour.viewers)), 'viewer', 'viewers')}`, 'https://openvibe.network/stats#h-live', { icon: 'clock', big: local });
    }
    const longest = p.longestStream;
    if (longest && longest.username && Number(longest.seconds) > 0) {
        const sec = Math.round(Number(longest.seconds));
        const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
        const title = String(longest.title || '').trim();
        add('LONGEST STREAM THIS WEEK', longest, sec, title ? `“${title.length > 48 ? title.slice(0, 47).trimEnd() + '…' : title}”` : 'one stream, start to finish',
            '/@' + encodeURIComponent(longest.username), { big: h ? `${h} h ${m} m` : `${Math.max(1, m)} min` });
    }
    const days = p.mostDaysLive;
    if (days && days.username && Number(days.days) >= 2) {
        add('MOST DAYS LIVE', days, Number(days.days), 'days live in the last seven', '/@' + encodeURIComponent(days.username), { big: `${Number(days.days)} of 7` });
    }
    const rising = p.risingChannel;
    if (rising && rising.username && Number(rising.follows) > 0) {
        add('RISING THIS WEEK', rising, Number(rising.follows), `new ${Number(rising.follows) === 1 ? 'follower' : 'followers'} this week`, '/@' + encodeURIComponent(rising.username));
    }
    // 12-16 (the owner: "more cool metrics to this"): first-time chatters, Chat's own count, beside the week before.
    const firsts = p.firstChattersWeek;
    if (firsts && Number(firsts.count) > 0) {
        add('FIRST-TIME CHATTERS THIS WEEK', { name: 'Chat' }, Number(firsts.count),
            [`${Number(firsts.count) === 1 ? 'person' : 'people'} chatted for the first time`, versus(firsts.count, firsts.before)].filter(Boolean).join(' · '), '/chat', { icon: 'chat' });
    }
    // 12-16 (the owner: "more cool metrics to this"): clips made (OpenVibe.Media's own count, never a frozen table)
    // and streams that beat their channel's previous best, each beside the week before.
    const clips = p.clipsWeek;
    if (clips && Number(clips.count) > 0) {
        add('CLIPS MADE THIS WEEK', { name: 'Clips' }, Number(clips.count),
            ['clips made', versus(clips.count, clips.before)].filter(Boolean).join(' · '), '/clips', { icon: 'scissors' });
    }
    const peaks = p.newPeaks;
    if (peaks && Number(peaks.count) > 0) {
        const best = peaks.best && peaks.best.username ? peaks.best : null;
        add('NEW PEAKS THIS WEEK', best || { name: 'Streams' }, Number(peaks.count),
            [`${Number(peaks.count) === 1 ? 'stream' : 'streams'} beat their channel's best`,
                best ? `biggest yet: ${plural(Number(best.peak) || 0, 'viewer', 'viewers')}` : '',
                versus(peaks.count, peaks.before)].filter(Boolean).join(' · '),
            best ? '/@' + encodeURIComponent(best.username) : '/', best ? {} : { icon: 'live' });
    }
    // 12-16 (the owner: people watching now across all sites): Media's live total over the last 90 seconds of
    // heartbeats, naming the busiest channel when it is one of ours already on the pulse.
    const watching = p.watchingNow;
    if (watching && Number(watching.count) > 0) {
        const busy = watching.busiest && watching.busiest.username ? watching.busiest : null;
        add('WATCHING NOW', busy || { name: 'Live' }, Number(watching.count),
            ['people watching live right now', busy ? `busiest: ${busy.display_name || busy.username}` : ''].filter(Boolean).join(' · '),
            busy ? '/@' + encodeURIComponent(busy.username) : '/', busy ? {} : { icon: 'live' });
    }
    // 12-16 (the owner: returning viewers network-wide): people whose earliest first watch predates the window
    // and who came back inside it — Media keeps actors thirty days, so the card says within 30 days.
    const returning = p.returningViewers;
    if (returning && Number(returning.count) > 0) {
        add('RETURNING VIEWERS THIS WEEK', { name: 'Viewers' }, Number(returning.count),
            ['people came back within 30 days',
                Number(returning.fresh) > 0 ? `${plural(Number(returning.fresh), 'person was', 'people were')} new` : '',
                versus(returning.count, returning.before)].filter(Boolean).join(' · '), '/', { icon: 'history' });
    }
    if (p.openCoinsToday > 0) add('OPENCOINS TODAY', { name: 'OpenCoins' }, p.openCoinsToday, 'earned across the network', 'https://openvibe.network/', { icon: 'coin' });
    if (p.dailyFinished > 0) add("TODAY'S QUEST", { name: 'OpenVibe.Quest' }, p.dailyFinished, 'people finished today', 'https://openvibe.quest/', { icon: 'target' });
    section.style.display = cards.length ? '' : 'none';
    grid.replaceChildren(...cards);
    if (typeof homeDecorateNames === 'function') homeDecorateNames(grid);
    if (window.OVRail && cards.length > 1) OVRail.attach(grid, { label: 'Happening now' });

    // AI Moments showcase row.
    const momentsRow = document.getElementById('home-moments-row');
    const momentsSection = document.getElementById('home-moments-section');
    if (momentsRow && momentsSection) {
        // Only the picks that may still be shown (_liveMoments); the row is drawn again at the first one's deadline,
        // after asking the pulse again a minute before it (loadHomePulse: only its latest answer draws, and names).
        const ms = _liveMoments(p.moments, at).filter(m => m.thumbnail);
        const drawnBy = _homePulseRequest;
        // A newer request still waiting at the deadline: the picks left stay withheld (no picture, no name) until it
        // answers (homeMomentsWithhold).
        _momentsDue(_pulseDue, ms, at, () => _renderHomePulse(_pulseAtDeadline(p, drawnBy), at), loadHomePulse);
        homeMomentsPicks(momentsRow, ms);
        if (p._withheld) homeMomentsWithhold(momentsRow);
        momentsSection.style.display = momentsRow.querySelector('.moment-card:not(.home-rail-tail):not([hidden])') || ms.length ? '' : 'none';
        // Hidden scrollbar, snap, arrows, position bar (public/js/ov-rail.js). Idempotent.
        if (window.OVRail) OVRail.attach(momentsRow, { label: 'AI Moments' });
    }
}

/**
 * AI Moments keeps going (12-15, the owner on the desktop home: "doesnt fill up or allow for load more"; it stopped at
 * the AI's four picks with half the row empty). After the picks come the Moments feed's own pages (/api/content/moments:
 * the AI's moments from streams, its recaps and clips, newest first), a page at a time as the reader nears the end of
 * the row, the way Catch up's rails do (homeRailTail): a placeholder card at the end, watched against the row itself.
 * When the feed has no more, one card to /moments. A moment already among the picks is not shown twice (the same
 * recording and second, or the same title).
 */
const HOME_MOMENTS_PAGE = 12;
const _homeMoments = { next: null, done: false, loading: false, seen: new Set(), io: null, row: null };
function _homeMomentKeys(href, title) {
    const keys = [];
    const at = /\/(?:v|vod)\/(\d+)(?:\?t=(\d+))?/.exec(String(href || ''));
    if (at) keys.push(`at:${at[1]}@${at[2] || 0}`);
    else if (href) keys.push(`href:${href}`);
    const t = String(title || '').trim().toLowerCase();
    if (t) keys.push(`title:${t}`);
    return keys;
}
/** One moment card (DOM, no markup strings): picture, title and who, a small label for a recap or a clip. */
function homeMomentCard({ title, image, href, who, label }) {
    const a = document.createElement('a');
    a.className = 'moment-card';
    a.href = href;
    a.addEventListener('click', (e) => handleLinkClick(e, href));
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = image;
    img.addEventListener('error', () => a.classList.add('is-nopic'), { once: true });
    a.appendChild(img);
    if (label) {
        const k = document.createElement('span');
        k.className = 'moment-kind';
        k.textContent = label;
        a.appendChild(k);
    }
    const o = document.createElement('div');
    o.className = 'moment-overlay';
    const t = document.createElement('div');
    t.className = 'moment-title';
    t.textContent = title || 'AI Moment';
    o.appendChild(t);
    a.appendChild(o);
    homeMomentWho(a, who);
    return a;
}
/** A card's credit line: set, renamed, or gone when nobody is known any more. */
function homeMomentWho(card, who) {
    const o = card.querySelector('.moment-overlay');
    if (!o) return;
    let u = o.querySelector('.moment-user');
    if (!who) { if (u) u.remove(); return; }
    if (!u) {
        u = document.createElement('div');
        u.className = 'moment-user';
        o.appendChild(u);
    }
    if (u.textContent !== who) u.textContent = who;
}
/**
 * The AI's picks at the head of the row. The pulse is drawn twice (kept copy, then fresh) and again on every warm visit:
 * the same picks keep the row, the feed cards it has loaded since and the focus, but each pick's credit follows the
 * fresh answer (12-21 review: a rename, an owner newly known, or an owner no longer known, kept the old line). The same
 * pick has the same picture too.
 */
function homeMomentsPicks(row, ms) {
    const picks = JSON.stringify(ms.map((m) => [m.href, m.thumbnail]));
    if (row.dataset.picks !== picks || !row.childElementCount) {
        row.dataset.picks = picks;
        row.replaceChildren(...ms.map((m) => homeMomentCard({ title: m.title, image: m.thumbnail, href: m.href, who: m.display_name || m.username })));
        homeMomentsStart(row, ms);
        return;
    }
    const cards = _homeMomentPickCards(row);
    ms.forEach((m, i) => {
        const card = cards[i];
        if (card && card.getAttribute('href') === m.href) {
            card.hidden = false;
            homeMomentWho(card, m.display_name || m.username || '');
        }
    });
}
function _homeMomentPickCards(row) {
    let picks;
    try { picks = JSON.parse(row.dataset.picks || '[]'); } catch { picks = []; }
    const cards = [...row.children].filter((c) => c.classList.contains('moment-card') && !c.classList.contains('home-rail-tail'));
    return Array.isArray(picks) ? picks.map(([href], i) => (cards[i]?.getAttribute('href') === href ? cards[i] : null)) : [];
}
/**
 * The pulse to draw again at a pick's deadline (_momentsDue): the same answer while it is still the latest request's;
 * else, a newer request still out, its picks without a name and withheld (_renderHomePulse: no picture either).
 */
function _pulseAtDeadline(p, drawnBy) {
    if (drawnBy === _homePulseRequest) return p;
    return { ...p, moments: (p.moments || []).map((m) => ({ ...m, username: null, display_name: null })), _withheld: true };
}
/** The AI picks keep their nodes (and focus) but show no picture or name until a fresh answer has them again. */
function homeMomentsWithhold(row) {
    if (!row || !row.dataset.picks) return;
    for (const card of _homeMomentPickCards(row)) if (card) { homeMomentWho(card, ''); card.hidden = true; }
}
/** A feed item as a moment card's fields, or null (no picture, or already shown). */
function _homeMomentFromFeed(i) {
    if (!i) return null;
    let image = i.image_url || i.thumbnail_url || '';
    if (!/^https:\/\//.test(image)) return null;
    // Media's thumbnails come at the card's size (its ?w= resizer); other pictures as they are.
    if (/^https:\/\/openvibe\.media\/t\//.test(image) && !image.includes('?')) image += '?w=480&fmt=webp';
    const href = i.moment_href || i.href;
    if (!href) return null;
    const keys = _homeMomentKeys(href, i.title);
    if (keys.some((k) => _homeMoments.seen.has(k))) return null;
    keys.forEach((k) => _homeMoments.seen.add(k));
    const label = i.kind === 'recap' ? 'Recap' : i.kind === 'clip' || i.kind === 'aiclip' ? 'Clip' : '';
    return { title: i.title, image, href, who: i.channel && (i.channel.display_name || i.channel.username), label };
}
function homeMomentsStart(row, picks) {
    if (_homeMoments.io) { _homeMoments.io.disconnect(); _homeMoments.io = null; }
    Object.assign(_homeMoments, { next: null, done: false, loading: false, seen: new Set(), row });
    for (const m of picks) _homeMomentKeys(m.href, m.title).forEach((k) => _homeMoments.seen.add(k));
    homeMomentsTail(row);
}
/** The end of the row: a placeholder that loads the next page as it nears, or, when the feed is done, the way to all of them. */
function homeMomentsTail(row) {
    for (const old of row.querySelectorAll(':scope > .home-rail-tail')) old.remove();
    if (_homeMoments.io) { _homeMoments.io.disconnect(); _homeMoments.io = null; }
    if (_homeMoments.done) {
        if (!row.querySelector('.moment-card')) return;
        const end = document.createElement('a');
        end.className = 'moment-card home-rail-tail moment-end';
        end.href = '/moments';
        end.addEventListener('click', (e) => handleLinkClick(e, '/moments'));
        end.innerHTML = '<span class="home-rail-end-icon" aria-hidden="true"><i class="fa-solid fa-arrow-right"></i></span><span>Every moment</span>';
        row.appendChild(end);
        return;
    }
    const skel = document.createElement('div');
    skel.className = 'moment-card home-rail-tail moment-skel';
    skel.setAttribute('aria-hidden', 'true');
    row.appendChild(skel);
    if (typeof IntersectionObserver !== 'function') return;
    _homeMoments.io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) homeMomentsMore(row); },
        { root: row, rootMargin: '0px 80% 0px 0px', threshold: 0 });
    _homeMoments.io.observe(skel);
}
async function homeMomentsMore(row) {
    if (_homeMoments.loading || _homeMoments.done || _homeMoments.row !== row) return;
    _homeMoments.loading = true;
    row.querySelector(':scope > .moment-skel')?.classList.add('is-loading');   // homeMomentsTail draws a new one when this is done
    let added = 0;
    try {
        // Up to three pages for one placeholder: a page whose every moment is already shown adds nothing to see.
        for (let tries = 0; tries < 3 && !added && !_homeMoments.done; tries++) {
            const q = `/api/content/moments?limit=${HOME_MOMENTS_PAGE}${_homeMoments.next ? `&cursor=${encodeURIComponent(_homeMoments.next)}` : ''}`;
            const r = await fetch(q, { credentials: 'same-origin' });
            if (!r.ok) throw new Error(String(r.status));
            const d = await r.json();
            if (_homeMoments.row !== row) return;
            const cards = (d.items || []).map(_homeMomentFromFeed).filter(Boolean).map(homeMomentCard);
            const tail = row.querySelector(':scope > .home-rail-tail');
            for (const c of cards) row.insertBefore(c, tail);
            added += cards.length;
            _homeMoments.next = d.next || null;
            if (!_homeMoments.next) _homeMoments.done = true;
        }
    } catch {
        _homeMoments.done = true;   // the feed did not answer: the end card still leads to /moments
    } finally {
        _homeMoments.loading = false;
    }
    if (_homeMoments.row !== row) return;
    homeMomentsTail(row);
    const section = document.getElementById('home-moments-section');
    if (section && row.querySelector('.moment-card:not(.home-rail-tail)')) section.style.display = '';
    if (row._ovRail) row._ovRail.refresh();
}

/* ── "While you were away" digest (logged-in returning users) ── */
async function loadHomeDigest() {
    const box = document.getElementById('home-digest');
    if (!box) return;
    const KEY = 'openvibe_last_visit';
    let since = null;
    try { since = localStorage.getItem(KEY); } catch { /* */ }
    try { localStorage.setItem(KEY, new Date().toISOString()); } catch { /* */ }
    let d;
    try { d = await api(`/home/digest${since ? `?since=${encodeURIComponent(since)}` : ''}`); }
    catch { box.innerHTML = ''; box.style.display = 'none'; return; }
    await _homeOpened(box);
    if (!d || typeof d.html !== 'string') { box.style.display = 'none'; return; }
    box.innerHTML = d.html;
    box.style.display = '';
}

async function loadHomeRecentOnline(opts) {
    const { offset, limit, append, rail } = homeRailRange('recent', opts, 'stream-grid-recent', 'loadHomeRecentOnline');
    try {
        const recentData = await api(`/streams/recently-online?limit=${limit}&offset=${offset}`);
        await _homeOpened(rail.grid);
        renderRecentlyOnline('stream-grid-recent', recentData.streamers || [], append);
        if (window.OVDensity) {
            // Recently-online cards are wider than a thumbnail — avatar, name and last-seen line
            // all sit on one row — so they need more room before two columns stop being cramped.
            // 188px puts a small phone on one card per row and a large one on two.
            OVDensity.attach(document.getElementById('stream-grid-recent'),
                { key: 'recent', minCard: 188, header: document.getElementById('stream-grid-recent')?.previousElementSibling });
        }
        homeRailLoaded(rail, offset, (recentData.streamers || []).length, recentData.total);
        renderHomePagination('stream-grid-recent-pagination', rail);
    } catch { rail.filling = false; }
}

// openvibe.media thumbnails come sized (Media's /t/:id?w=&fmt=): a 320 px WebP is about a third of the JPEG.
function _sgThumbSrc(url) {
    if (!url) return null;
    return /^https:\/\/openvibe\.media\/t\/[^?#\s]+$/.test(url) ? `${url}?w=320&fmt=webp` : url;
}

function renderRecentlyOnline(containerId, streamers, append) {
    const container = document.getElementById(containerId);
    if (!container) return;
    if (!append) container.replaceChildren();
    if (!streamers.length) return;
    const el = (tag, cls, value) => {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (value != null) node.textContent = String(value);
        return node;
    };
    for (const s of streamers) {
        const facts = s.recent_facts || {};
        const channelHref = '/@' + encodeURIComponent(s.username || '');
        const card = el('article', 'streamer-group-card recent-streamer-card');
        const head = el('header', 'streamer-group-identity recent-streamer-head');
        const shown = s.display_name || s.username || '?';
        const face = el('span', 'recent-streamer-face' + (s.live ? ' is-live' : ''), shown.charAt(0).toUpperCase());
        face.setAttribute('role', 'button'); face.tabIndex = 0; face.title = shown + ': open menu';
        face.dataset.username = shown; face.dataset.coreUsername = s.username || ''; face.dataset.userId = String(s.user_id ?? s.id ?? '');
        face.addEventListener('click', (e) => ovUserMenu(e));
        face.addEventListener('contextmenu', (e) => ovUserMenu(e));
        face.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ovUserMenu(e); } });
        if (s.avatar_url) {
            const img = el('img'); img.src = ovImgW(s.avatar_url, 160); img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
            img.onerror = () => { if (!_wholeOnce(img, s.avatar_url)) img.remove(); }; face.append(img);
        }
        const who = el('span', 'recent-streamer-who');
        // Their name as they set it, wearing what they have equipped (12-15); the @handle on hover when it differs.
        const name = el('a', 'streamer-group-name', shown);
        name.href = channelHref;
        if (s.username && shown.toLowerCase() !== s.username.toLowerCase()) name.title = '@' + s.username;
        if (s.subject) name.dataset.ovSubject = s.subject;
        const when = el('span', 'streamer-group-last-online' + (s.live ? ' is-live' : ''), s.live ? 'Live now' : timeAgo(s.last_online_at));
        if (!s.live) when.title = 'Last live ' + timeAgo(s.last_online_at);
        const meta = el('span', 'recent-streamer-meta');
        meta.append(when);
        if (facts.usual_time) meta.append(el('span', 'recent-streamer-usual', facts.usual_time));
        const line = el('span', 'recent-streamer-line');
        line.append(name);
        who.append(line, meta);
        head.append(face, who);
        card.append(head);
        const stats = el('div', 'recent-streamer-stats');
        const stat = (icon, value, unit, label) => {
            if (!value) return;
            const n = el('span', 'recent-streamer-stat');
            n.title = label;
            const i = el('i', 'fa-solid ' + icon); i.setAttribute('aria-hidden', 'true');
            n.append(i, el('b', null, value), el('small', null, unit));
            stats.append(n);
        };
        stat('fa-tower-broadcast', facts.streams_this_week || '', Number(facts.streams_this_week) === 1 ? 'stream' : 'streams', 'Streams this week');
        const hrs = Number(facts.hours_this_week) || 0;
        stat('fa-clock', hrs ? (hrs >= 10 ? Math.round(hrs) : hrs) + ' h' : '', 'live', `Hours live this week: ${hrs}`);
        stat('fa-fire', facts.days_in_a_row >= 3 ? facts.days_in_a_row + ' d' : '', 'in a row', 'Days in a row');
        const week = stats.childElementCount > 0;
        if (!week && facts.last_stream_seconds) stat('fa-clock', formatDuration(facts.last_stream_seconds), 'last stream', 'Length of the last stream');
        if (week) card.append(el('p', 'recent-streamer-cap', 'This week'));
        if (stats.childElementCount) card.append(stats);
        const overview = String(s.ai_overview_short || s.ai_overview || '').trim();
        const about = el('div', 'recent-streamer-about');
        const summary = el('p', 'recent-streamer-summary', overview);
        about.append(summary);
        if (overview) {
            const more = el('button', 'recent-streamer-more', 'More');
            more.type = 'button'; more.setAttribute('aria-expanded', 'false'); more.hidden = true;
            more.addEventListener('click', () => {
                const open = about.classList.toggle('is-open');
                summary.classList.toggle('expanded', open);
                more.textContent = open ? 'Less' : 'More';
                more.setAttribute('aria-expanded', String(open));
            });
            about.append(more);
            // "More" only where the three lines cut something off; the text fades out there (.is-cut) and More is under it.
            requestAnimationFrame(() => { const cut = summary.scrollHeight > summary.clientHeight + 2; more.hidden = !cut; about.classList.toggle('is-cut', cut); });
        }
        card.append(about);
        const history = el('div', 'recent-streamer-history');
        for (const h of (facts.streams || []).slice(0, 2)) {
            const didntStart = !h.is_live && h.didnt_start === true;
            const replay = !h.is_live && h.vod_id && !didntStart;
            // Distinguish verified partial replays, absent recordings and unknown Media state.
            const unrecorded = !h.is_live && h.recorded === false && !didntStart;
            const len = Number(h.length_seconds) || 0, rec = Number(h.recorded_seconds) || 0;
            const partial = replay && rec > 0 && len - rec > 30 && rec < len * 0.9;
            const row = el(didntStart ? 'div' : 'a', 'recent-stream-row' + (h.is_live ? ' is-live' : '') + (unrecorded || didntStart ? ' is-unrecorded' : ''));
            if (!didntStart) row.href = replay ? videoHref('vod', h.vod_id) : channelHref;
            const removed = unrecorded && (h.replay_removed === 'streamer' || h.replay_removed === 'moderator') ? h.replay_removed : null;
            if (didntStart) row.title = 'This stream never started: no picture or sound reached OpenVibe';
            else if (removed) row.title = removed === 'streamer' ? 'The streamer deleted this replay' : 'This replay was removed';
            else if (unrecorded) row.title = 'This stream was not recorded';
            else if (partial) row.title = `Only ${formatDuration(rec)} of this ${formatDuration(len)} stream was recorded`;
            const thumb = el('span', 'recent-stream-thumb');
            const dark = replay && h.picture_dark === true;
            const made = replay && !dark ? `/api/thumbnails/generate/vod/${encodeURIComponent(h.vod_id)}` : null;
            const src = dark ? null : _sgThumbSrc(h.thumbnail_url) || made;
            const blank = () => { thumb.querySelectorAll('img, i').forEach((n) => n.remove()); thumb.classList.add('is-blank'); const i = el('i', 'fa-solid ' + (h.is_live ? 'fa-tower-broadcast' : didntStart ? 'fa-video-slash' : unrecorded ? 'fa-camera-slash' : 'fa-play')); i.setAttribute('aria-hidden', 'true'); thumb.prepend(i); };
            let darkBody = null;
            if (dark) {
                thumb.classList.add('is-blank', 'is-dark');
                darkBody = el('span', 'recent-stream-dark-body');
                darkBody.append(el('span', 'recent-stream-no-picture', 'No picture'));
                thumb.append(darkBody);
            } else if (src) {
                const img = el('img');
                img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
                img.onerror = () => { if (made && img.dataset.made !== '1') { img.dataset.made = '1'; img.src = made; } else blank(); };
                if (src === made) img.dataset.made = '1';
                img.src = src;
                thumb.append(img);
            } else blank();
            const span = (n) => (n ? ' · ' + formatDuration(n) : '');
            const tag = h.is_live ? 'Live' + span(len)
                : didntStart ? "Didn't start"
                : removed ? (removed === 'streamer' ? 'Deleted by streamer' : 'Replay removed') + span(len)
                : unrecorded ? 'Not recorded' + span(len)
                    : replay ? 'Replay' + (partial ? ` · ${formatDuration(rec)} of ${formatDuration(len)}` : span(rec))
                        : 'Stream' + span(len);
            (darkBody || thumb).append(el('span', 'recent-stream-tag', tag));
            row.append(thumb, el('span', 'recent-stream-title', h.title || 'Stream'));
            history.append(row);
        }
        // Fall back to slots or the channel itself when there are no recent rows.
        if (!history.childElementCount) {
            for (const ms of (s.managed_streams || []).filter((m) => m && m.title).slice(0, 2)) {
                const row = el('a', 'recent-stream-row is-slot');
                row.href = channelHref + (ms.slug ? '/' + encodeURIComponent(ms.slug) : '');
                row.title = 'Open this channel';
                const thumb = el('span', 'recent-stream-thumb is-blank');
                const liveThumb = ms.is_live && ms.live_thumbnail;
                const dark = !liveThumb && ms.picture_dark === true;
                const src = dark ? null : _sgThumbSrc(liveThumb || ms.vod_thumbnail);
                let darkBody = null;
                if (dark) { thumb.classList.add('is-dark'); darkBody = el('span', 'recent-stream-dark-body'); darkBody.append(el('span', 'recent-stream-no-picture', 'No picture')); thumb.append(darkBody); }
                else if (src) { const img = el('img'); img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.src = src; img.onerror = () => img.remove(); thumb.classList.remove('is-blank'); thumb.append(img); }
                else { const i = el('i', 'fa-solid fa-tower-broadcast'); i.setAttribute('aria-hidden', 'true'); thumb.append(i); }
                (darkBody || thumb).append(el('span', 'recent-stream-tag', ms.last_live_at ? 'Live ' + timeAgo(ms.last_live_at) : 'Channel'));
                row.append(thumb, el('span', 'recent-stream-title', ms.title));
                history.append(row);
            }
            if (!history.childElementCount) {
                const go = el('a', 'recent-streamer-go', 'Open channel');
                go.href = channelHref;
                history.append(go);
            }
        }
        card.append(history);
        container.append(card);
    }
    homeDecorateNames(container);
}

// A person's name element wears their items (12-16): data-ov-subject when the object carries the subject,
// else data-ov-user with the username (shared 4.457.0's navbar dresses both).
function _ovNameAttr(person, username) {
    if (person && typeof person.subject === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(person.subject)) return ` data-ov-subject="${esc(person.subject)}"`;
    const u = username != null ? username : (person && person.username);
    if (typeof u === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(u)) return ` data-ov-user="${esc(u)}"`;
    return '';
}
function homeDecorateNames(node) {
    if (!node || !node.querySelector || !node.querySelector('[data-ov-subject]')) return;
    const run = () => { try { if (window.OpenVibeItems) window.OpenVibeItems.decorate(node); } catch { /* names stay as they are */ } };
    if (window.OpenVibeItems) { run(); return; }
    if (window.ov && typeof window.ov.load === 'function') window.ov.load('items').then(run, () => {});
}

// Trending (plan §H.15): the week's most watched VODs, clips and image pastes, in the rails' own card. One read of the
// content feed's top of the week (GET /api/content/feed, kept a minute on the server), kept five minutes here; a text
// paste has no picture, so the row keeps to things with one. Hidden when the week has nothing watched.
async function loadHomeTrending() {
    try {
        const render = (data) => {
            const header = document.getElementById('home-trending-header');
            const grid = document.getElementById('home-trending-grid');
            if (!header || !grid) return;
            const items = (data && Array.isArray(data.items) ? data.items : [])
                .filter((it) => Number(it.views) > 0 && (it.kind === 'vod' || it.kind === 'clip' || (it.kind === 'paste' && it.image_url && !it.nsfw)))
                .slice(0, 8);
            if (!items.length) { header.style.display = 'none'; grid.innerHTML = ''; return; }
            header.style.display = '';
            grid.innerHTML = items.map((it) => {
                const ch = it.channel || {};
                const isPaste = it.kind === 'paste';
                const href = isPaste ? pasteHref(it.id) : videoHref(it.kind, it.id);
                const kindWord = it.kind === 'vod' ? 'VOD' : it.kind === 'clip' ? 'Clip' : 'Paste';
                const thumb = isPaste
                    ? `<img src="${esc(ovImgW(it.image_url, 480))}" alt="${esc(it.title || 'Image paste')}" loading="lazy" decoding="async">`
                    : thumbImg(it.thumbnail_url, it.kind === 'clip' ? 'fa-scissors' : 'fa-video', it.title, `/api/thumbnails/generate/${it.kind}/${it.id}`);
                return `
                    <a class="stream-card"${ovViewAttr(it.kind, it.id)} href="${esc(href)}" onclick="return handleLinkClick(event, '${esc(href)}')">
                        <div class="stream-card-thumb">
                            ${thumb}
                            ${it.duration_seconds ? `<span class="stream-card-duration">${formatDuration(it.duration_seconds)}</span>` : ''}
                            ${ovViewsBadge(it.views)}
                        </div>
                        <div class="stream-card-info">
                            <div class="stream-card-title">${esc(it.title || kindWord)}</div>
                            <div class="stream-card-streamer">
                                ${_avatarSpan(ch.avatar_url, ch.username, ch.profile_color)}
                                <span${_ovNameAttr(ch)}>${esc(ch.display_name || ch.username || 'Anonymous')}</span>
                                <span class="muted" style="margin-left:auto;font-size:0.75rem">${kindWord} · ${timeAgo(it.created_at)}</span>
                            </div>
                        </div>
                    </a>`;
            }).join('');
            if (typeof homeDecorateNames === 'function') homeDecorateNames(grid);
            if (window.OVDensity) OVDensity.attach(grid, { key: 'trending', header });
            homeRailArrows(grid);   // a rail with no pager: its arrows here
        };
        await apiSWR('/content/feed?type=all&sort=top&window=week&limit=24', _homeLater('home-catchup', 'trending', render), { ttl: 300000 });
    } catch { /* the row stays hidden */ }
}

async function loadHomeRecentVods(opts) {
    const { offset, limit, append, rail } = homeRailRange('vods', opts, 'home-recent-vods-grid', 'loadHomeRecentVods');
    try {
        const render = (data) => {
            const vods = data.vods || [];
            const header = document.getElementById('home-recent-vods-header');
            const grid = document.getElementById('home-recent-vods-grid');
            if (!header || !grid) return;
            if (!vods.length && !append) { header.style.display = 'none'; grid.innerHTML = ''; return; }
            header.style.display = '';
            const _put = (html) => ovPutCards(grid, html, append);
            _put(vods.map(v => {
                const href = `${videoHref('vod', v.id)}`;
                return `
                    <a class="stream-card"${ovViewAttr('vod', v.id)} href="${href}" onclick="return handleLinkClick(event, '${href}')">
                        <div class="stream-card-thumb">
                            ${thumbImg(v.thumbnail_url, 'fa-video', v.title, `/api/thumbnails/generate/vod/${v.id}`)}
                            ${audioChip(v)}
                            ${v.duration_seconds ? `<span class="stream-card-duration">${formatDuration(v.duration_seconds)}</span>` : ''}
                            ${ovViewsBadge(cardViews(v))}
                        </div>
                        <div class="stream-card-info">
                            <div class="stream-card-title">${esc(v.title || 'VOD')}</div>
                            <div class="stream-card-streamer">
                                ${_avatarSpan(v.avatar_url, v.username, v.profile_color)}
                                <span${_ovNameAttr(v)}>${esc(v.display_name || v.username)}</span>
                                <span class="muted" style="margin-left:auto;font-size:0.75rem">${timeAgo(v.created_at)}</span>
                            </div>
                            ${_cardAiHTML(v.ai_overview_short, v.ai_overview)}
                        </div>
                    </a>
                `;
            }).join(''));
            if (typeof homeDecorateNames === 'function') homeDecorateNames(grid);
            if (window.OVDensity) OVDensity.attach(grid, { key: 'vods', header: header });
            homeRailLoaded(rail, offset, vods.length, data.total);
            renderHomePagination('home-recent-vods-pagination', rail);
        };
        await apiSWR(`/streams/recent-vods?limit=${limit}&offset=${offset}`, _homeLater('home-catchup', 'vods', render), { ttl: 180000 });
    } catch { rail.filling = false; }
}

async function loadHomeClips(opts) {
    const { offset, limit, append, rail } = homeRailRange('clips', opts, 'home-clips-grid', 'loadHomeClips');
    try {
        const render = (data) => {
            const clips = data.clips || [];
            const header = document.getElementById('home-clips-header');
            const grid = document.getElementById('home-clips-grid');
            if (!clips.length && !append) { if (header) header.style.display = 'none'; return; }
            if (header) header.style.display = '';
            const _put = (html) => ovPutCards(grid, html, append);
            _put(clips.map(c => `
                <a class="stream-card"${ovViewAttr('clip', c.id)} href="${videoHref('clip', c.id)}" onclick="return handleLinkClick(event, '${videoHref('clip', c.id)}')">
                    <div class="stream-card-thumb">
                        ${thumbImg(c.thumbnail_url, 'fa-scissors', c.title, `/api/thumbnails/generate/clip/${c.id}`)}
                        ${audioChip(c)}
                        ${ovViewsBadge(cardViews(c))}
                        ${c.duration_seconds ? `<span class="stream-card-duration">${formatDuration(c.duration_seconds)}</span>` : ''}
                    </div>
                    <div class="stream-card-info">
                        <div class="stream-card-title">${esc(c.title || 'Untitled Clip')}</div>
                        <div class="stream-card-streamer">
                            ${_avatarSpan(c.avatar_url, c.username, c.profile_color)}
                            <span${_ovNameAttr(c)}>${esc(c.display_name || c.username || 'Anonymous')}</span>
                            <span class="muted" style="margin-left:auto;font-size:0.75rem">${timeAgo(c.created_at)}</span>
                        </div>
                        ${_cardAiHTML(c.ai_overview_short, c.ai_overview)}
                    </div>
                </a>
            `).join(''));
            if (typeof homeDecorateNames === 'function') homeDecorateNames(grid);
            if (window.OVDensity) OVDensity.attach(grid, { key: 'clips', header: header });
            homeRailLoaded(rail, offset, clips.length, data.total);
            renderHomePagination('home-clips-pagination', rail);
        };
        // People's clips; the AI's auto-clips have their own place (/moments, the AI Moments rail). spread=recording: at
        // most two clips of one recording in the first eight, the same order on every page (server/media-proxy/clip-spread.js).
        await apiSWR(`/clips?limit=${limit}&offset=${offset}&auto_generated=0&spread=recording`, _homeLater('home-catchup', 'clips', render), { ttl: 180000 });
    } catch { rail.filling = false; }
}

async function loadHomePastes(opts) {
    const { offset, limit, append, rail } = homeRailRange('pastes', opts, 'home-pastes-list', 'loadHomePastes');
    try {
        const render = (data) => {
            const pastes = data.pastes || [];
            const header = document.getElementById('home-pastes-header');
            const list = document.getElementById('home-pastes-list');
            if (!pastes.length && !append) { if (header) header.style.display = 'none'; return; }
            if (header) header.style.display = '';
            const _put = (html) => ovPutCards(list, html, append);
            _put(pastes.map(p => {
                const icon = p.type === 'screenshot' ? 'fa-image' : (p.language && p.language !== 'plaintext' ? 'fa-code' : 'fa-file-lines');
                const preview = p.type === 'paste' ? esc((p.content || '').slice(0, 220)).replace(/\n{3,}/g, '\n\n') : '';
                const media = p.type === 'screenshot' && p.screenshot_url
                    ? `<div class="home-paste-media"><img src="${esc(ovImgW(p.screenshot_url, 480))}" data-full="${esc(p.screenshot_url)}" alt="${esc(p.title || 'Screenshot paste')}" loading="lazy" onerror="${OV_IMG_RETRY}"><span class="home-paste-type">Image</span></div>`
                    : `<div class="home-paste-media"><div class="home-paste-snippet">${preview || esc(p.title || 'Untitled paste')}</div><div class="home-paste-icon"><i class="fa-solid ${icon}"></i></div><span class="home-paste-type">${p.language && p.language !== 'plaintext' ? esc(p.language) : 'Text'}</span></div>`;
                return `
                <a class="home-paste-card" href="${esc(pasteHref(p.slug))}"${pasteViewAttr(p)}>
                    ${media.replace(/<\/div>$/, `${ovViewsBadge(p.views)}</div>`)}
                    <div class="home-paste-body">
                    <div class="home-paste-info">
                        <div class="home-paste-title">${esc(p.title || 'Untitled')}</div>
                        <div class="home-paste-meta">
                            ${p.username || p.display_name ? `<span${_ovNameAttr(p)}>${esc(p.display_name || p.username)}</span>` : 'Anonymous'}
                            ${p.language && p.language !== 'plaintext' ? ` · <span class="home-paste-lang">${esc(p.language)}</span>` : ''}
                            · ${timeAgo(p.created_at)}
                        </div>
                        ${_cardAiHTML(p.ai_summary)}
                        ${p.more_like_it && p.ai_summary ? `<div class="home-paste-preview">and ${Number(p.more_like_it)} more like it</div>` : ''}
                    </div>
                    </div>
                </a>`;
            }).join(''));
            if (typeof homeDecorateNames === 'function') homeDecorateNames(list);
            if (window.OVDensity) OVDensity.attach(list, { key: 'pastes', header: document.getElementById('home-pastes-header') });
            homeRailLoaded(rail, offset, data.raw_count || pastes.length, data.total);
            renderHomePagination('home-pastes-pagination', rail);
        };
        await apiSWR(`/pastes?limit=${limit}&offset=${offset}&origin=user&dedupe=consecutive`, _homeLater('home-catchup', 'pastes', render), { ttl: 180000 });
    } catch { rail.filling = false; }
}

// Markup for a single stream card (live or recent). Extracted so the home page
// can reconcile the live grid in place for real-time updates.
/**
 * The colour a card's picture sits on until it arrives (plan L52: "a fake thumbnail… so it is not jarring"): the
 * streamer's own profile colour, or one drawn from their name, so a grid fills in colour rather than grey boxes.
 */
function _thumbTint(s) {
    if (s && /^#[0-9a-f]{6}$/i.test(String(s.profile_color || ''))) return s.profile_color;
    const name = String((s && s.username) || '');
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
    return `hsl(${h} 45% 34%)`;
}

/* ── Topics: what the live streams are about, as filters over the Live Now grid ─────────────
   A stream's topics are its category, the tags its streamer set and the tags the AI read from the
   stream (streams.ai_tags), minus words that say nothing to a viewer here: every stream is live,
   streamed and on a camera or a screen. Live market outcome 2: a viewer picks a topic, the grid
   keeps the streams that have it; nothing else on the page changes. */
const _TOPIC_STOP = new Set(['live', 'live stream', 'livestream', 'stream', 'streaming', 'streamer', 'chat', 'livechat',
    'live chat', 'overlay', 'ui', 'setup', 'lobby', 'facecam', 'multicam', 'multiframe', 'webcam', 'camera', 'screen',
    'desktop', 'browser', 'obs', 'gameplay', 'commentary', 'surveillance', 'stream overlay', 'pc']);
function _streamTopics(s) {
    const out = [];
    const add = (t) => {
        const v = String(t || '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
        if (v && v.length <= 32 && !_TOPIC_STOP.has(v) && !out.includes(v)) out.push(v);
    };
    add(s && s.category);
    for (const field of [s && s.tags, s && s.ai_tags]) {
        let list = field;
        if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = null; } }
        if (Array.isArray(list)) list.forEach(add);
    }
    return out;
}

// The chip a viewer picked comes back the next time it is live (market outcome 2: a default set), in this browser
// only; _homeTopic is what is applied now, which is All while the picked topic is off air.
const _TOPIC_KEY = 'ov_home_topic';
let _homeTopicPref = (() => { try { return (typeof localStorage !== 'undefined' && localStorage.getItem(_TOPIC_KEY)) || ''; } catch { return ''; } })();
let _homeTopic = '';
// Following (market outcome 3): the live channels the signed-in viewer follows, from GET /api/streams/following
// (private, never cached by the edge), read at most once a minute. A chip of its own, first after All.
const _FOLLOWING = '@following';
let _homeFollowing = { at: 0, ids: new Set(), busy: false };
let _homeLastStreams = [];
function _homeFollowingRefresh() {
    const me = typeof currentUser !== 'undefined' && currentUser;
    if (!me || typeof api !== 'function') { if (!me) _homeFollowing = { at: 0, ids: new Set(), busy: false }; return; }
    if (_homeFollowing.busy || Date.now() - _homeFollowing.at < 60000) return;
    _homeFollowing.busy = true;
    api('/streams/following').then((d) => {
        _homeFollowing = { at: Date.now(), ids: new Set(((d && d.user_ids) || []).map(Number)), busy: false };
        _homeTopicsSync(_homeLastStreams);
    }).catch(() => { _homeFollowing = { ..._homeFollowing, at: Date.now(), busy: false }; });
}
/** The chip row over the live grid: shown when at least two streams are live and they have two topics or more, or
 *  some of them are channels the viewer follows. */
function _homeTopicsSync(streams) {
    const row = document.getElementById('home-topics');
    if (!row) return;
    _homeLastStreams = streams;
    _homeFollowingRefresh();
    const counts = new Map();
    for (const s of streams) for (const t of _streamTopics(s)) counts.set(t, (counts.get(t) || 0) + 1);
    const followingN = streams.filter((s) => _homeFollowing.ids.has(Number(s.user_id))).length;
    const show = streams.length >= 2 && (counts.size >= 2 || followingN > 0);
    row.hidden = !show;
    if (!show) { _homeTopic = ''; _homeTopicsApply(); return; }
    const available = new Set(counts.keys());
    if (followingN) available.add(_FOLLOWING);
    _homeTopic = available.has(_homeTopicPref) ? _homeTopicPref : '';
    // Most streams first, then A to Z; the row scrolls sideways, so every topic stays reachable.
    const list = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const key = `${streams.length}|${followingN}|${list.map(([t, n]) => `${t}:${n}`).join(',')}`;
    if (row.dataset.key !== key) {
        row.dataset.key = key;
        const chip = (topic, label, n) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'home-topic';
            b.dataset.topic = topic;
            b.append(label);
            const c = document.createElement('span');
            c.className = 'home-topic-n';
            c.textContent = String(n);
            b.append(' ', c);
            return b;
        };
        const nodes = [chip('', 'All', streams.length)];
        if (followingN) nodes.push(chip(_FOLLOWING, 'Following', followingN));
        for (const [t, n] of list) nodes.push(chip(t, _capTag(t), n));
        row.replaceChildren(...nodes);
        if (!row._ovBound) {
            row._ovBound = true;
            row.addEventListener('click', (e) => {
                const b = e.target.closest('.home-topic');
                if (!b) return;
                const next = b.dataset.topic === _homeTopic ? '' : b.dataset.topic;
                _homeTopicPref = next;
                _homeTopic = next;
                try { if (next) localStorage.setItem(_TOPIC_KEY, next); else localStorage.removeItem(_TOPIC_KEY); } catch { /* private mode */ }
                _homeTopicsApply();
            });
        }
    }
    _homeTopicsApply();
}
function _homeTopicsApply() {
    const row = document.getElementById('home-topics');
    if (row) row.querySelectorAll('.home-topic').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.topic === _homeTopic)));
    const grid = document.getElementById('stream-grid-live');
    if (!grid) return;
    grid.querySelectorAll('.stream-card[data-stream-id]').forEach((card) => {
        const keep = !_homeTopic || (_homeTopic === _FOLLOWING
            ? _homeFollowing.ids.has(Number(card.dataset.user))
            : (card.dataset.topics || '').split('|').includes(_homeTopic));
        card.hidden = !keep;
    });
}

/**
 * A live card's corner (plan §H.13, the owner: "the viewer count in the card's corner with a small glyph, not the words
 * Live now"): the beating live dot and how many are watching; the words are for a screen reader.
 */
function _liveWatching(s) { return Math.max(0, Number(s.total_viewer_count || s.viewer_count || 0) || 0); }
function _liveAi(s) { return Math.max(0, Number(s.ai_viewer_count) || 0); }
function _livePill(s) {
    const n = _liveWatching(s);
    const ai = _liveAi(s);
    const words = `Live, ${n} watching${ai > 0 ? ` · ${ai} AI` : ''}`;
    return `<span class="stream-card-live" role="img" aria-label="${words}" title="${words}"><i class="fa-solid fa-user-group" aria-hidden="true"></i><b class="stream-card-vcount">${ovNumber(n)}</b>${ai > 0 ? `<span class="stream-card-ai">· ${ovNumber(ai)} AI</span>` : ''}</span>`;
}

/**
 * A live channel's stage game over its card's picture (Maticus, 12-04): OpenVibe.Bot's tape player in its live mode
 * (stage_live, from /api/streams), see-through, never a tap target. Only Bot's own /stage/tape/<robot>?live=1.
 */
function _stageLive(s) {
    const u = typeof s.stage_live === 'string' ? s.stage_live : '';
    if (!/^https:\/\/[^/?#]+\/stage\/tape\/rob_[A-Za-z0-9_-]{4,60}\?live=1$/.test(u)) return '';
    return `<iframe class="stream-card-stage" src="${esc(u)}" title="" aria-hidden="true" tabindex="-1" loading="lazy" referrerpolicy="no-referrer"></iframe>`;
}

function streamCardHTML(s, isLive) {
    let navUrl;
    if (isLive && s.id) {
        const msRef = s.managed_stream_slug || s.managed_stream_id || null;
        navUrl = channelPath(s.username, msRef);
    } else if (!isLive && s.vod_id && s.vod_is_public) {
        navUrl = `${videoHref('vod', s.vod_id)}`;
    } else {
        navUrl = channelPath(s.username);
    }
    const thumb = (!isLive && s.vod_thumbnail_url) ? s.vod_thumbnail_url : s.thumbnail_url;
    const duration = !isLive && s.vod_duration ? `<span class="stream-card-duration">${formatDuration(s.vod_duration)}</span>` : '';
    const endedAgo = !isLive && s.ended_at ? `<span class="stream-card-ago">${timeAgo(s.ended_at)}</span>` : '';
    const topics = isLive ? _streamTopics(s) : [];
    const cat = String(s.category || '').replace(/[-_]+/g, ' ').trim().toLowerCase();
    const shown = topics.filter((t) => t !== cat).slice(0, 2);
    // 286 ("when they're live … sets the background based on … their thumbnail"): a live card wears its own frame as a
    // soft backdrop (style.css .stream-card.is-live), a LIVE pill, and the live ring on the face.
    const liveBg = isLive && !s.is_nsfw ? _liveBg(thumb) : '';
    return `
        <a class="stream-card${isLive ? ' is-live' : ''}"${liveBg ? ` style="--live-bg:${esc(liveBg)}"` : ''}${ovLabelsAttr(s)}${typeof ovViewAttr === 'function' ? ovViewAttr('stream', s.id) : ''}${isLive ? ` data-topics="${esc(topics.join('|'))}" data-user="${esc(String(s.user_id || ''))}"` : ''} data-stream-id="${esc(String(s.id || ''))}"${typeof previewAttrs === 'function' ? previewAttrs(s.is_nsfw ? null : (isLive ? s : { preview_url: s.vod_preview_url, preview_webm_url: s.vod_preview_webm_url })) : ''} href="${esc(navUrl)}" onclick="return handleLinkClick(event, '${esc(navUrl)}')">
            <div class="stream-card-thumb" data-ov-preview-box style="--thumb-tint:${esc(_thumbTint(s))}" data-ov-labels-media>
                ${thumbImg(thumb, 'fa-circle-nodes', s.title, !isLive && s.vod_id ? `/api/thumbnails/generate/vod/${s.vod_id}` : null)}
                ${isLive && !s.is_nsfw ? _stageLive(s) : ''}
                ${isLive ? _livePill(s) : ''}
                ${typeof ovViewsBadge === 'function' && typeof cardViews === 'function' ? ovViewsBadge(cardViews(s)) : ''}
                ${streamTypeBadge(s.browser_mode, s.streaming_method)}
                ${duration}
            </div>
            <div class="stream-card-info">
                <div class="stream-card-title">${esc(s.title || 'Untitled Stream')}</div>
                ${ovLabelChips(s)}
                <div class="stream-card-streamer">
                    ${_avatarSpan(s.avatar_url, s.username, s.profile_color)}
                    ${s.username || s.display_name ? `<span${_ovNameAttr(s)}${s.username ? ` title="@${esc(s.username)}"` : ''}>${esc(s.display_name || s.username)}</span>` : 'Anonymous'}
                    ${endedAgo}
                </div>
                ${(isLive && s.description) ? `<div class="stream-card-desc" title="Click to expand" onclick="event.preventDefault();event.stopPropagation();this.classList.toggle('expanded')">${esc(s.description)}</div>` : ''}
                ${_cardAiHTML(s.ai_overview_short, s.ai_overview)}
                <div class="stream-card-meta">
                    ${_catChipHtml(s.category, _catInferred(s), 'stream-card-tag')}
                    ${shown.length ? `<span class="stream-card-topics">${shown.map((t) => esc(_capTag(t))).join(' · ')}</span>` : ''}
                    <span class="stream-card-metaright">
                        ${isLive && s.started_at ? `<span class="stream-card-uptime" data-since="${esc(s.started_at)}"><i class="fa-solid fa-clock"></i> ${formatUptime(s.started_at)}</span>` : ''}
                    </span>
                </div>
            </div>
        </a>`;
}

/**
 * The featured stream box lives in its own lazily loaded feature; it is only fetched the first time
 * someone is live, and it stays out of the page entirely if the reader switched it off.
 */
let _homeFeaturedLoading = null;
function _homeFeaturedSync(hasLive) {
    const off = (() => { try { return localStorage.getItem('ov_home_featured_off') === '1'; } catch { return false; } })();
    const t = document.getElementById('home-featured-toggle');
    if (t) { t.hidden = !(off && hasLive); if (!t._ovBound) { t._ovBound = true; t.addEventListener('click', () => { if (window.homeFeatured) homeFeatured.setOff(false); else { try { localStorage.removeItem('ov_home_featured_off'); } catch { /* */ } _homeFeaturedSync(true); } }); } }
    if (!hasLive || off) { if (window.homeFeatured) homeFeatured.boot(hasLive); return; }
    if (window.homeFeatured) { homeFeatured.boot(true); return; }
    if (!_homeFeaturedLoading && window.ov && ov.load) {
        _homeFeaturedLoading = ov.load('featured').then(() => { if (_homeIsActive() && window.homeFeatured) homeFeatured.boot(true); }).catch(() => { _homeFeaturedLoading = null; });
    }
}

/**
 * The home lists nothing labelled 18+ (L1, the owner's one clean page); the stats count every live stream. 12-12 (the
 * owner: "LIVE 1" over "No one is streaming right now", "BROKEN"): when the only streams live are 18+, the empty Live Now
 * says so instead of saying nobody is streaming. A count only: the home still names none of them.
 */

function renderStreamGrid(containerId, streams, isLive) {
    const c = document.getElementById(containerId);
    if (!c) return;
    // Placeholders have done their job the moment real data lands. Remove them by class rather
    // than clearing the container, because the live grid keeps its empty-state child in there.
    c.querySelectorAll('.ovsk').forEach(n => { try { n.remove(); } catch { /* */ } });
    if (!streams.length) {
        if (!isLive) c.innerHTML = '<div class="empty-state"><p class="muted">No recent streams</p></div>';
        return;
    }
    // Keep the live grid's empty-state node across a re-render. Replacing innerHTML used to
    // delete it outright, so once anyone went live the "nobody is streaming" message could never
    // come back when they all stopped — the grid just sat there blank.
    const empty = c.querySelector('.empty-state');
    c.innerHTML = streams.map(s => streamCardHTML(s, isLive)).join('');
    if (empty) { empty.style.display = 'none'; c.appendChild(empty); }
    if (isLive) _liveCentreWatch(c);
}

/** A live card's backdrop: its own frame, only from our own addresses (a CSS url() never carries a stranger's). */
function _liveBg(u) {
    const v = String(u || '');
    if (!/^(\/[^/]|https:\/\/([a-z0-9-]+\.)*openvibe\.(live|media|video)\/)/i.test(v) || /["'()\\\s]/.test(v)) return '';
    return `url("${v}")`;
}

/**
 * On a phone (no hover) the live card in the middle of the screen comes alive the way a hovered one does on a computer:
 * its frame drifts closer and its backdrop glows (style.css .stream-card.is-live.is-centred).
 */
let _liveCentreIO = null;
function _liveCentreWatch(root) {
    if (!root || typeof IntersectionObserver === 'undefined' || !window.matchMedia || !window.matchMedia('(hover: none)').matches) return;
    if (!_liveCentreIO) _liveCentreIO = new IntersectionObserver((entries) => entries.forEach((e) => e.target.classList.toggle('is-centred', e.isIntersecting)), { rootMargin: '-38% 0px -38% 0px' });
    root.querySelectorAll('.stream-card.is-live').forEach((el) => _liveCentreIO.observe(el));
}

/* ── Real-time home updates ─────────────────────────────────── */
let _homeLiveTimer = null;
let _homeSectionsTimer = null;

function _homeIsActive() {
    const p = document.getElementById('page-home');
    return p && p.classList.contains('active');
}

// Cross-fade a card's thumbnail to a new frame (live thumbnails change per capture).
function _crossfadeThumb(imgEl, newSrc) {
    if (!imgEl || !newSrc || imgEl.getAttribute('src') === newSrc) return;
    const pre = new Image();
    pre.onload = () => {
        imgEl.style.transition = 'opacity 0.4s';
        imgEl.style.opacity = '0';
        setTimeout(() => { imgEl.src = newSrc; imgEl.style.opacity = '1'; }, 400);
    };
    pre.src = newSrc;
}

function _updateLiveCard(card, s) {
    // The AI re-reads a stream as it goes, so its topics can change between refreshes.
    card.dataset.topics = _streamTopics(s).join('|');
    // Public views refresh with the card; an unknown count never turns a badge into a zero.
    const views = typeof cardViews === 'function' ? cardViews(s) : null;
    if (views != null) {
        const badgeHtml = typeof ovViewsBadge === 'function' ? ovViewsBadge(views) : '';
        if (badgeHtml) {
            const badge = card.querySelector('.stream-card-thumb > .stream-card-viewers');
            if (badge) { if (badge.outerHTML !== badgeHtml) badge.outerHTML = badgeHtml; }
            else {
                const thumb = card.querySelector('.stream-card-thumb');
                if (thumb) thumb.insertAdjacentHTML('beforeend', badgeHtml);
            }
        }
    }
    const pill = card.querySelector('.stream-card-live');
    if (pill) {
        const n = _liveWatching(s);
        const ai = _liveAi(s);
        const words = `Live, ${n} watching${ai > 0 ? ` · ${ai} AI` : ''}`;
        pill.setAttribute('aria-label', words);
        pill.title = words;
        const vc = pill.querySelector('.stream-card-vcount');
        if (vc) vc.textContent = ovNumber(n);
        let aiEl = pill.querySelector('.stream-card-ai');
        if (ai > 0) {
            if (!aiEl) { aiEl = document.createElement('span'); aiEl.className = 'stream-card-ai'; pill.appendChild(aiEl); }
            const aiText = `· ${ovNumber(ai)} AI`;
            if (aiEl.textContent !== aiText) aiEl.textContent = aiText;
        } else if (aiEl) aiEl.remove();
    }
    const up = card.querySelector('.stream-card-uptime');
    if (up && s.started_at) { up.innerHTML = `<i class="fa-solid fa-clock"></i> ${formatUptime(s.started_at)}`; up.dataset.since = s.started_at; }
    const t = card.querySelector('.stream-card-title');
    if (t && t.textContent !== (s.title || 'Untitled Stream')) t.textContent = s.title || 'Untitled Stream';
    // AI overview: the card renders WITHOUT an overview block when the stream first
    // goes live (none exists yet). Inject it the moment one becomes available, then
    // keep its text current — otherwise it never appears without a full reload.
    if (s.ai_overview) {
        const aiBox = card.querySelector('.card-ai-overview');
        if (aiBox) {
            const shortTxt = (s.ai_overview_short || s.ai_overview || '').trim();
            const longTxt = (s.ai_overview || '').trim();
            // Don't clobber the text while the viewer has it expanded.
            if (!aiBox.classList.contains('expanded')) {
                const ai = aiBox.querySelector('.card-ai-text');
                if (ai && shortTxt && ai.textContent !== shortTxt) ai.textContent = shortTxt;
            }
            if (longTxt && longTxt !== shortTxt) aiBox.dataset.full = longTxt; else delete aiBox.dataset.full;
        } else {
            const info = card.querySelector('.stream-card-info');
            if (info) {
                const tmp = document.createElement('div');
                tmp.innerHTML = _cardAiHTML(s.ai_overview_short, s.ai_overview);
                const el = tmp.firstElementChild;
                if (el) {
                    const meta = info.querySelector('.stream-card-meta');
                    meta ? info.insertBefore(el, meta) : info.appendChild(el);
                }
            }
        }
    }
    const desc = card.querySelector('.stream-card-desc');
    if (desc && s.description != null && desc.textContent !== s.description) desc.textContent = s.description;
    // Thumbnail: live cards render a placeholder icon (no <img>) until the first frame
    // is captured. Crossfade if an <img> exists, else swap the placeholder for one.
    if (s.thumbnail_url) {
        const bg = _liveBg(s.thumbnail_url);
        if (bg && !s.is_nsfw) card.style.setProperty('--live-bg', bg);
        const thumbBox = card.querySelector('.stream-card-thumb');
        const img = thumbBox && thumbBox.querySelector('img');
        if (img) {
            _crossfadeThumb(img, s.thumbnail_url);
        } else if (thumbBox) {
            const placeholder = thumbBox.querySelector(':scope > i');
            const newImg = document.createElement('img');
            newImg.alt = s.title || '';
            newImg.loading = 'lazy';
            newImg.style.opacity = '0';
            newImg.style.transition = 'opacity 0.4s';
            newImg.onerror = function () { handleThumbnailError(this); };
            newImg.onload = function () { this.style.opacity = '1'; };
            newImg.src = s.thumbnail_url;
            thumbBox.insertBefore(newImg, thumbBox.firstChild);
            if (placeholder) placeholder.style.display = 'none';
        }
    }
}

// Live-counting uptime tooltip: hover an uptime chip to see H:MM:SS ticking.
let _uptimeTipEl = null, _uptimeTipTimer = null, _uptimeTipSince = 0;
function _fmtHMS(ms) {
    let sec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(sec / 3600); sec -= h * 3600;
    const m = Math.floor(sec / 60); sec -= m * 60;
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}
function _initUptimeTooltip() {
    if (window.__uptimeTipInit) return; window.__uptimeTipInit = true;
    document.addEventListener('mouseover', (e) => {
        const el = e.target.closest && e.target.closest('.stream-card-uptime[data-since]');
        if (!el) return;
        const raw = el.dataset.since;
        const isUTC = raw.includes('Z') || raw.includes('+') || raw.includes('T');
        _uptimeTipSince = new Date(isUTC ? raw : raw.replace(' ', 'T') + 'Z').getTime();
        if (!_uptimeTipEl) {
            _uptimeTipEl = document.createElement('div');
            _uptimeTipEl.className = 'uptime-tooltip';
            document.body.appendChild(_uptimeTipEl);
        }
        const tick = () => {
            _uptimeTipEl.textContent = 'Live for ' + _fmtHMS(Date.now() - _uptimeTipSince);
        };
        tick();
        const r = el.getBoundingClientRect();
        _uptimeTipEl.style.left = Math.round(r.left) + 'px';
        _uptimeTipEl.style.top = Math.round(r.top - 30) + 'px';
        _uptimeTipEl.style.display = 'block';
        clearInterval(_uptimeTipTimer);
        _uptimeTipTimer = setInterval(tick, 1000);
    });
    document.addEventListener('mouseout', (e) => {
        const el = e.target.closest && e.target.closest('.stream-card-uptime[data-since]');
        if (!el) return;
        clearInterval(_uptimeTipTimer);
        if (_uptimeTipEl) _uptimeTipEl.style.display = 'none';
    });
}

// Reconcile the live grid in place: update existing cards, animate in new streams,
// animate out ended ones — no full re-render, no flashing.
async function refreshHomeLive() {
    if (!_homeIsActive()) return;
    // A background tab has nobody to show a refreshed grid to. refreshHomeSections() already
    // skips in that case; this one polled /api/streams forever regardless.
    if (document.hidden) return;
    let streams, agents;
    let d;
    try { d = await api('/streams'); streams = d.streams || []; agents = d.agents || []; } catch { return; }
    renderHomeAgents(agents);
    const grid = document.getElementById('stream-grid-live');
    if (!grid) return;
    const countEl = document.getElementById('live-count');
    if (countEl) countEl.textContent = streams.length;
    // While the grid is folded the newest list waits for it (after the first load's, which draws the cards).
    _homeLater(grid, 'refresh', _homeLiveApply)(grid, streams);
}
function _homeLiveApply(grid, streams) {
    const noLiveEl = document.getElementById('no-live-streams');
    if (noLiveEl) noLiveEl.style.display = streams.length ? 'none' : '';

    const existing = new Map();
    grid.querySelectorAll('.stream-card[data-stream-id]').forEach(el => existing.set(el.dataset.streamId, el));
    const seen = new Set();
    streams.forEach((s, idx) => {
        const id = String(s.id);
        seen.add(id);
        const card = existing.get(id);
        if (card) {
            _updateLiveCard(card, s);
        } else {
            const tmp = document.createElement('div');
            tmp.innerHTML = streamCardHTML(s, true).trim();
            const el = tmp.firstElementChild;
            if (el) {
                el.classList.add('stream-card-appear');
                grid.insertBefore(el, grid.children[idx] || null);
                _liveCentreWatch(el.parentNode);
            }
        }
    });
    existing.forEach((el, id) => {
        if (!seen.has(id)) {
            el.classList.add('stream-card-leave');
            setTimeout(() => { try { el.remove(); } catch {} }, 420);
        }
    });
    _homeTopicsSync(streams);
}

/** The Agents live row: public AI agent streams in their own row after people's streams (S2). */
function renderHomeAgents(agents) {
    const section = document.getElementById('home-agents');
    const grid = document.getElementById('home-agents-grid');
    if (!section || !grid) return;
    const list = Array.isArray(agents) ? agents : [];
    if (!list.length) { section.hidden = true; grid.replaceChildren(); return; }
    grid.replaceChildren();
    for (const a of list.slice(0, 12)) {
        const card = document.createElement('a');
        card.className = 'agent-card';
        card.href = a.page_url || '#';
        const media = document.createElement('div');
        media.className = 'agent-card-media';
        if (a.last_frame_url) {
            const img = document.createElement('img');
            img.src = a.last_frame_url; img.alt = ''; img.loading = 'lazy';
            media.appendChild(img);
        }
        const label = document.createElement('span');
        label.className = 'agent-label'; label.textContent = 'AI agent';
        media.appendChild(label);
        if (a.state === 'live') {
            const live = document.createElement('span');
            live.className = 'agent-card-live'; live.textContent = a.viewers ? `live · ${a.viewers}` : 'live';
            media.appendChild(live);
        }
        card.appendChild(media);
        const body = document.createElement('div');
        body.className = 'agent-card-body';
        const title = document.createElement('h3');
        title.className = 'agent-card-title'; title.textContent = a.title || 'An AI agent';
        const meta = document.createElement('p');
        meta.className = 'agent-card-meta';
        meta.textContent = [a.state === 'live' ? `${a.viewers || 0} watching` : `worked ${Math.round((a.worked_seconds || 0) / 60)} min`, (a.task && a.task.title) || ''].filter(Boolean).join(' · ');
        body.append(title, meta); card.appendChild(body); grid.appendChild(card);
    }
    section.hidden = false;
}

// Refresh the paginated home sections (only at page 1, only when visible — so we
// never disrupt someone paging through or reading below the fold).
function refreshHomeSections() {
    if (!_homeIsActive() || document.visibilityState !== 'visible') return;
    // Only rails the reader has not expanded: a refresh must never fold a browsed rail back up.
    const untouched = (k) => { const r = _homeRails[k]; return !r || r.shown <= Math.max(_narrow ? 2 : 4, _homeRailCols(r.grid) * 2); };
    if (untouched('recent') && typeof loadHomeRecentOnline === 'function') loadHomeRecentOnline();
    if (untouched('vods') && typeof loadHomeRecentVods === 'function') loadHomeRecentVods();
    if (untouched('clips') && typeof loadHomeClips === 'function') loadHomeClips();
    if (untouched('pastes') && typeof loadHomePastes === 'function') loadHomePastes();
}

// The live grid follows OpenVibe.Events realtime (public/js/ov-live-realtime.js): a stream that
// starts or ends refreshes it at once. The 12 s poll stays as the fallback, and while realtime is
// connected it only runs once a minute as a safety net.
let _homeRtOff = null, _homeRtDebounce = null, _homeLastLiveRefresh = 0;
function _homeRealtimeRefresh() {
    clearTimeout(_homeRtDebounce);
    _homeRtDebounce = setTimeout(() => { _homeLastLiveRefresh = Date.now(); refreshHomeLive(); }, 400);
}
function _homeLiveTick() {
    if (window.OVLiveRealtime && OVLiveRealtime.connected && Date.now() - _homeLastLiveRefresh < 60000) return;
    _homeLastLiveRefresh = Date.now();
    refreshHomeLive();
}
function startHomeRefresh() {
    stopHomeRefresh();
    _initUptimeTooltip();
    _homeLiveTimer = setInterval(_homeLiveTick, 12000);
    _homeSectionsTimer = setInterval(refreshHomeSections, 60000);
    if (window.OVLiveRealtime) _homeRtOff = OVLiveRealtime.on((kind) => { if (kind !== 'error') _homeRealtimeRefresh(); });
}
function stopHomeRefresh() {
    if (_homeLiveTimer) { clearInterval(_homeLiveTimer); _homeLiveTimer = null; }
    if (_homeSectionsTimer) { clearInterval(_homeSectionsTimer); _homeSectionsTimer = null; }
    if (_homeRtOff) { _homeRtOff(); _homeRtOff = null; }
    clearTimeout(_homeRtDebounce);
} // populated on channel load, used for filter bar
// Homepage pagination state
// The home page used to open with 46 cards across four list sections, which made it enormous and
// meant every visitor downloaded four full pages of thumbnails to scroll past them. One row's
// worth each is plenty for a front page; the pagination underneath still reaches the rest, and
// the dedicated /vods, /clips and /pastes pages are where you go to actually browse.
//
// Wide screens fit more per row, so the counts follow the viewport rather than being fixed — six
// cards is one tidy row at 1400px and two rows on a laptop, but four is the right number on a
// phone where each card is full width.
// matchMedia, not innerWidth: reading innerWidth while the page is still being styled forces a
// synchronous style and layout pass of the whole document.
const _narrow = typeof window !== 'undefined' && window.matchMedia('(max-width: 759px)').matches;
/**
 * Home rails are sized by the row, not by a page number.
 *
 * A rail's grid decides how many cards fit per row (ov-density.js); the rail then always shows
 * whole rows: the first load is two rows, "Load more" adds whole rows, and if the row count
 * changes (a rotated phone, a narrower window, the per-row control) the last row is filled in
 * with one small request. A rail of six cards in four-wide rows no longer ends with two cards
 * and a hole.
 */
const _homeRails = {}; // key → { shown, total, grid, loader, filling }
function homeRailReset() { for (const k of Object.keys(_homeRails)) delete _homeRails[k]; }
function _homeRailCols(grid) {
    try { return Math.max(1, (window.OVDensity && grid) ? OVDensity.columns(grid) : 1); } catch { return 1; }
}
/** offset/limit for a fresh load (two rows) or for `more` cards, plus the rail record to update after. */
function homeRailRange(key, opts, gridId, loaderName) {
    const rail = _homeRails[key] || (_homeRails[key] = { shown: 0, total: 0, filling: false });
    rail.grid = document.getElementById(gridId);
    rail.loader = loaderName;
    if (opts && opts.more) return { offset: rail.shown, limit: opts.more, append: true, rail };
    rail.shown = 0;
    // A folded rail is not measured: two rows of a phone's or a wide screen's usual count, and its density control fills
    // the last row once it is open.
    const cols = typeof OVHomeFold !== 'undefined' && !OVHomeFold.isOpen(rail.grid) ? (_narrow ? 2 : 4) : _homeRailCols(rail.grid);
    return { offset: 0, limit: Math.max(4, cols * 2), append: false, rail };
}
/** Record what a load brought in, then fill the last row if it is short. */
function homeRailLoaded(rail, offset, count, total) {
    rail.shown = offset + count;
    rail.total = Number(total) || 0;
    rail.filling = false;
    homeRailBind(rail);
    homeRailAutofill(rail);
}
/** The density control's measurement (ovd:columns) fills the rail's last row and redraws its pager. */
function homeRailBind(rail) {
    if (!rail || !rail.grid || rail.grid._ovRailBound) return;
    rail.grid._ovRailBound = true;
    rail.grid.addEventListener('ovd:columns', () => { homeRailAutofill(rail); if (rail.pager) renderHomePagination(rail.pager, rail); });
}
/** The rail's columns without forcing a layout: 0 while its density control has not measured yet (it sends ovd:columns). */
function homeRailKnownCols(rail) {
    const known = window.OVDensity && typeof OVDensity.known === 'function' ? OVDensity.known(rail.grid) : 0;
    if (known) return known;
    return rail.grid && rail.grid.dataset && rail.grid.dataset.ovdBound ? 0 : _homeRailCols(rail.grid);
}
function homeRailAutofill(rail) {
    if (!rail || rail.filling || !rail.loader || !rail.grid) return;
    // A grid with the density control waits for its first measurement (its ovd:columns event calls this again) rather
    // than forcing a layout of the page right after the cards went in (OVDensity.known).
    const cols = homeRailKnownCols(rail);
    if (!cols) return;
    const left = Math.max(0, rail.total - rail.shown);
    const short = rail.shown % cols;
    if (!left || !short) return;
    const need = Math.min(left, cols - short);
    rail.filling = true;
    const fn = window[rail.loader];
    if (typeof fn === 'function') fn({ more: need, auto: true }); else rail.filling = false;
}

/**
 * True when the grid is a row that scrolls sideways: features/home.css makes every Catch up grid one, at every width
 * since 12-15 (it was phones only; the owner on the desktop home: "a lot of sections missing navigation arrows").
 * Asked of where the grid is, never of its computed overflow: that read recalculated the page's style right after the
 * cards went in (11-20: 240 ms at 4x CPU in a profile of the home's load).
 */
function homeRailSideways(grid) {
    try { return !!grid && !!grid.closest('#home-catchup'); } catch { return false; }
}
/** The section header above a rail (the rail's arrows wrap the grid in an .ov-rail box). */
function homeRailHeader(grid) {
    const box = grid && grid.parentElement && grid.parentElement.classList.contains('ov-rail') ? grid.parentElement : grid;
    return box ? box.previousElementSibling : null;
}
/**
 * The shared rail's arrows, edge fades and position bar (public/js/ov-rail.js) on a Catch up row, where there is a
 * mouse: a touch screen swipes, and keeps the row as it was (no mask over its cards, no bar under them).
 */
const HOME_RAIL_ARROWS_MQ = '(hover: hover) and (pointer: fine)';
function homeRailArrows(grid) {
    if (!grid || !window.OVRail || !homeRailSideways(grid)) return;
    try { if (!window.matchMedia(HOME_RAIL_ARROWS_MQ).matches) return; } catch { return; }
    const h2 = homeRailHeader(grid) && homeRailHeader(grid).querySelector('h2');
    const kicker = h2 && h2.querySelector('.section-kicker');
    const label = h2 ? h2.textContent.replace(kicker ? kicker.textContent : '', '').trim() : '';
    OVRail.attach(grid, { label });
}
/** Cards a sideways rail asks for at a time: a few swipes' worth. */
const HOME_RAIL_BATCH = 6;
/**
 * The end of a sideways rail. While cards are left: two placeholder cards, and when the reader swipes to within about
 * a card of them the next batch loads in their place (an IntersectionObserver on the rail itself, no scroll handler).
 * When none are left: one "View all" card to the section's own page. left < 0 removes the tail (a grid that wraps
 * keeps its button).
 */
function homeRailTail(rail, left) {
    const grid = rail && rail.grid;
    if (!grid) return;
    for (const old of grid.querySelectorAll(':scope > .home-rail-tail')) old.remove();
    if (rail.tailObserver) { rail.tailObserver.disconnect(); rail.tailObserver = null; }
    if (left < 0) return;
    if (left === 0) {
        const header = homeRailHeader(grid);
        const all = header && header.querySelector('a.section-action[href]');
        if (!all || !rail.shown) return;
        const href = all.getAttribute('href');
        const end = document.createElement('a');
        end.className = 'home-rail-tail home-rail-end';
        end.href = href;
        end.addEventListener('click', (e) => handleLinkClick(e, href));
        end.innerHTML = '<span class="home-rail-end-icon" aria-hidden="true"><i class="fa-solid fa-arrow-right"></i></span><span>View all</span>';
        grid.appendChild(end);
        return;
    }
    const skel = [];
    for (let i = 0; i < Math.min(2, left); i++) {
        const s = document.createElement('div');
        s.className = 'home-rail-tail home-rail-skel';
        s.setAttribute('aria-hidden', 'true');
        s.innerHTML = '<div class="home-rail-skel-thumb"></div><div class="home-rail-skel-line"></div><div class="home-rail-skel-line is-short"></div>';
        grid.appendChild(s);
        skel.push(s);
    }
    if (typeof IntersectionObserver !== 'function') return;
    const more = () => {
        if (rail.loading || !rail.loader) return;
        const fn = window[rail.loader];
        if (typeof fn !== 'function') return;
        rail.loading = true;
        skel.forEach((s) => s.classList.add('is-loading'));
        Promise.resolve(fn({ more: Math.min(left, HOME_RAIL_BATCH) })).catch(() => {}).finally(() => { rail.loading = false; skel.forEach((s) => s.classList.remove('is-loading')); });
    };
    // rootMargin on the right: the batch starts loading about a card before the placeholders come into view.
    rail.tailObserver = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) more(); },
        { root: grid, rootMargin: '0px 80% 0px 0px', threshold: 0 });
    rail.tailObserver.observe(skel[0]);
}

// Thin wrapper for homepage section pagination — same visual style as renderVodsPagination.
/**
 * Home rails get a "Load more" button, not a pager.
 *
 * Prev/Next with a page counter belongs on a browse page where someone is hunting for a specific
 * thing. On a front page rail nobody wants to operate a paginator — they want a bit more of what
 * they're looking at, or they want the dedicated page. So: one button that appends the next
 * batch, showing how many are left, and it disappears when there are none.
 */
function renderHomePagination(containerId, rail) {
    const el = document.getElementById(containerId);
    if (!el || !rail) return;
    const left = Math.max(0, rail.total - rail.shown);
    // A rail that scrolls sideways (Catch up on a phone) loads its next cards by itself as the reader swipes toward its
    // end: a button under the row added cards off screen, at the far end, two at a time (the owner, 2026-11-01).
    if (homeRailSideways(rail.grid)) { el.innerHTML = ''; el.style.display = 'none'; homeRailTail(rail, left); homeRailArrows(rail.grid); return; }
    homeRailTail(rail, -1);
    // These containers ship with an inline display:none — the old pager unhid them itself, and
    // this one has to as well or the button renders into a hidden box and nobody ever sees it.
    if (left <= 0) { el.innerHTML = ''; el.style.display = 'none'; return; }
    el.style.display = 'block';
    // Whole rows: whatever completes the current row, then two more rows (one on a phone, where a
    // row is a screen). "8 more" into a four-wide grid was two rows; into a three-wide grid it was
    // two rows and a stray pair.
    // The count comes from the density control's measurement; until it has measured, four, and its ovd:columns redraws
    // this (reading the grid's columns here forced a layout of the page right after the cards went in, 11-20).
    rail.pager = containerId;
    homeRailBind(rail);
    const cols = homeRailKnownCols(rail) || 4;
    const short = rail.shown % cols;
    const next = Math.min(left, (short ? cols - short : 0) + cols * (_narrow ? 1 : 2));
    el.innerHTML = `<button type="button" class="home-load-more" onclick="${rail.loader}({ more: ${next} })">
        <i class="fa-solid fa-arrow-down"></i>
        <span>Load ${next} more</span>
        <small>${left.toLocaleString()} left</small>
    </button>`;
}

/** Home "Recent Changes": Live's deployed changes grouped by day, drawn by the shared view. */
const HOME_BUMP_TITLE = /^(?:openvibe-[a-z][a-z0-9-]* v\d+\.\d+\.\d+[0-9A-Za-z.+-]* \(was [^()]+\)|CI: pin the OpenVibe\.Shared security workflow at [0-9a-f]{7,40})(?: \(#\d+\))?$/;
async function loadHomeChangelog() {
    const container = document.getElementById('home-changelog');
    if (!container) return;
    const shipped = await loadShipped();
    if (!shipped) { await _homeOpened(container); container.innerHTML = '<p style="opacity:0.5;text-align:center;padding:16px 0;">Recent changes are not available right now.</p>'; return; }
    shipped.scan(document);   // the hero one-liner
    try {
        const res = await fetch(`${shipped.API}?service=live&limit=40`, { headers: { Accept: 'application/json' }, credentials: 'omit' });
        if (!res.ok) throw new Error(`changelog ${res.status}`);   // a failed read is "not available", never "no changes"
        const data = await res.json();
        await _homeOpened(container);
        // Library bumps ("openvibe-sdk v0.243.0 (was v0.242.0)") are not news (the owner, 12-24): an entry the feed marks
        // internal, or whose whole title is a pin bot's (server/chat/deploy-notice.js BUMP_TITLE, the chat line's rule),
        // is left out. A title that goes on past the bump is a real change; /updates keeps every commit.
        const bump = (e) => Boolean(e && (e.kind === 'internal' || HOME_BUMP_TITLE.test(String(e.subject || '').trim())));
        const entries = (data && Array.isArray(data.entries) ? data.entries : []).filter((e) => !bump(e)).slice(0, 15);
        container.textContent = '';
        if (!entries.length) { container.innerHTML = '<p style="opacity:0.5;text-align:center;padding:16px 0;">No recent changes.</p>'; return; }
        container.classList.add('ov-shipped-log');
        shipped.appendDays(container, entries, false);
    } catch {
        await _homeOpened(container);
        container.innerHTML = '<p style="opacity:0.5;text-align:center;padding:16px 0;">Recent changes are not available right now.</p>';
    }
}

/* Toggle collapsible changelog on homepage */
function toggleHomeChangelog() {
    const wrapper = document.getElementById('home-changelog-wrapper');
    const btn = document.getElementById('home-changelog-toggle');
    if (!wrapper || !btn) return;
    const expanded = wrapper.classList.toggle('expanded');
    wrapper.classList.toggle('collapsed', !expanded);
    btn.setAttribute('aria-expanded', String(expanded));
    const label = btn.querySelector('span');
    if (label) label.textContent = expanded ? 'Show fewer changes' : 'Show all recent changes';
    else btn.textContent = expanded ? 'Show Less' : 'Show All';
}


/* ── Star of OpenVibe — home spotlight for the featured streamer ─────────────────────
   GET /api/home/star → { star: { username, display_name, avatar_url, bio, bio_en, language,
   live, ai_overview, follower_count, last_live_at } } (null when no star is configured). */
function _starCountdown(ts) {
    const ms = Number(ts) - Date.now();
    if (!(ms > 0)) return 'soon';
    const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
    return h >= 1 ? `in ${h}h${m ? ` ${m}m` : ''}` : `in ${Math.max(1, m)}m`;
}
async function loadHomeStar() {
    if (!document.getElementById('home-star-section')) return;
    const draw = _homeLater('home-star-section', 'star', _renderHomeStar);
    try { await apiSWR('/home/star', (data) => draw(data), { ttl: 30 * 60 * 1000 }); }
    catch { draw(null); }
}
function _renderHomeStar(data) {
    const sec = document.getElementById('home-star-section');
    if (!sec) return;
    const s = data && data.star;
    if (!s) { sec.style.display = 'none'; sec.innerHTML = ''; return; }
    const lang = s.language || { code: 'en', name: 'English', flag: '' };
    const foreign = lang.code && lang.code !== 'en';
    const name = esc(s.display_name || s.username);
    const nameAttr = _ovNameAttr(s);
    const path = channelPath(s.username);
    const initial = esc(String(s.display_name || s.username || '?').charAt(0).toUpperCase());
    const avatar = s.avatar_url
        // Failing twice, the picture gives way to the initial (12-10: never the broken-image mark).
        ? `<img src="${esc(ovImgW(s.avatar_url, 160))}" data-full="${esc(s.avatar_url)}" alt="${name}" loading="lazy" onerror="${OV_IMG_RETRY}this.onerror=null;this.replaceWith(document.createTextNode('${/^[\p{L}\p{N}]$/u.test(String(s.display_name || s.username || '?').charAt(0)) ? String(s.display_name || s.username).charAt(0).toUpperCase() : '?'}'))">`
        : initial;
    const bioSrc = (s.bio || '').trim();
    const bioEn = (s.bio_en || '').trim();
    let bioHtml = '';
    if (foreign && bioEn) {
        bioHtml = `<div class="star-bio-label"><i class="fa-solid fa-language"></i> English · auto-translated</div><p class="star-bio">${_linkify(esc(bioEn))}</p>
                   <div class="star-bio-label">${esc(lang.flag)} ${esc(lang.name)} · original</div><p class="star-bio-src">${_linkify(esc(bioSrc))}</p>`;
    } else if (bioSrc) {
        bioHtml = `<p class="star-bio">${_linkify(esc(bioSrc))}</p>`;
    }
    const overview = s.ai_overview ? `<p class="star-overview"><i class="fa-solid fa-sparkles"></i> ${esc(String(s.ai_overview).slice(0, 260))}${String(s.ai_overview).length > 260 ? '…' : ''}</p>` : '';
    const pick = s.pick || null;
    // Who picked them and when the next star lands are two separate facts, each kept on one line:
    // as one uppercase run the countdown broke in half ("NEXT STAR / IN 3H") on a phone.
    // When they were last live rides the panel's meta line (12-15, the owner: "make overall better use of space"); with no
    // reason to show it keeps its own line under the bio.
    const lastLive = !s.live && s.last_live_at ? `<span class="star-why-last"><i class="fa-regular fa-clock"></i> Last live ${esc(timeAgo(s.last_live_at))}</span>` : '';
    const why = pick && (pick.headline || pick.reason)
        ? `<div class="star-why">${pick.headline ? `<div class="star-why-head">${esc(pick.headline)}</div>` : ''}${pick.reason ? `<div class="star-why-body">${esc(pick.reason)}</div>` : ''}<div class="star-why-meta"><span><i class="fa-solid fa-sparkles"></i> ${pick.by === 'ai' ? 'Picked by OpenVibe\'s AI' : 'Picked on the numbers'}</span>${pick.next_at ? `<span class="star-why-next"><i class="fa-solid fa-hourglass-half"></i> Next star ${esc(_starCountdown(pick.next_at))}</span>` : ''}${lastLive}</div></div>`
        : '';
    const chips = [
        foreign ? `<span class="star-chip pink">${esc(lang.flag)} Streams in ${esc(lang.name)}</span>` : '',
        foreign ? `<span class="star-chip"><i class="fa-solid fa-language"></i> Chat auto-translated both ways</span>` : '',
        _catChipHtml(s.category, _catInferred(s), 'star-chip'),
        (s.follower_count > 0) ? `<span class="star-chip gold"><i class="fa-solid fa-heart"></i> ${esc(String(s.follower_count))} follower${s.follower_count === 1 ? '' : 's'}</span>` : '',
    ].filter(Boolean).join('');
    const isLive = !!s.live;
    const offline = !isLive && s.last_live_at && !why ? `<div class="star-offline"><i class="fa-regular fa-clock"></i><span>Last live ${esc(timeAgo(s.last_live_at))} — follow to get pinged next time.</span></div>` : '';
    const liveCard = isLive ? `<div class="star-live-card">${streamCardHTML(s.live, true)}</div>` : '';
    sec.innerHTML = `
        <div class="section-header">
            <h2><i class="fa-solid fa-star star-head-icon"></i> Star of OpenVibe</h2>
            <span class="muted" style="font-size:0.8rem">${s.rotates ? 'a new star every day — picked by the site\'s AI from who actually showed up' : 'the streamer we\'re rolling out the red carpet for'}</span>
        </div>
        <div class="star-card-border">
            <div class="star-card${isLive ? ' is-live' : ''}">
                ${isLive ? '<span class="star-live-pill">LIVE</span>' : ''}
                <div class="star-petals" aria-hidden="true"><span>🌸</span><span>🌸</span><span>✨</span><span>🌸</span><span>✨</span><span>🌸</span></div>
                <div class="star-avatar-wrap">
                    <div class="star-avatar-glow" aria-hidden="true"></div>
                    <div class="star-avatar-ring" aria-hidden="true"></div>
                    <a class="star-avatar" href="${esc(path)}" onclick="return handleLinkClick(event, '${esc(path)}')" style="${s.profile_color ? `background:${esc(s.profile_color)}` : ''}">${avatar}</a>
                    <span class="star-badge"><i class="fa-solid fa-star" aria-hidden="true"></i> Star</span>
                </div>
                <div class="star-body">
                    <div class="star-kicker"><i class="fa-solid fa-star"></i> ${s.rotates ? 'Star of the day' : 'Featured streamer'}</div>
                    <h3 class="star-name"><a href="${esc(path)}" onclick="return handleLinkClick(event, '${esc(path)}')"><span${nameAttr}>${name}</span>${s.username && s.display_name && s.display_name.trim().toLowerCase() !== String(s.username).toLowerCase() ? ` <span class="star-handle">@${esc(s.username)}</span>` : ''}</a>${foreign && lang.code === 'ja' ? '<span class="star-jp">OpenVibeの看板配信者 — ようこそ！</span>' : ''}</h3>
                    <div class="star-chips">${chips}</div>
                </div>
                <div class="star-more" id="star-more" hidden>
                    ${why}
                    ${bioHtml}
                    ${overview}
                    ${offline}
                </div>
                <div class="star-actions">
                    <a class="star-act star-btn-watch" href="${esc(path)}" onclick="return handleLinkClick(event, '${esc(path)}')"><i class="fa-solid ${isLive ? 'fa-play' : 'fa-user'}" aria-hidden="true"></i><span>${isLive ? 'Watch now' : 'Visit channel'}</span></a>
                    <a class="star-act" href="${esc(path)}#about" onclick="return handleLinkClick(event, '${esc(path)}#about')"><i class="fa-solid fa-comments" aria-hidden="true"></i><span>Say hi${foreign ? '<span class="star-act-extra"> — any language works</span>' : ''}</span></a>
                    <button type="button" class="star-act star-expand" id="star-expand" aria-expanded="false" aria-controls="star-more" title="More about ${name}">
                        <i class="fa-solid fa-chevron-down" aria-hidden="true"></i><span class="star-expand-label">More about ${name}</span>
                    </button>
                </div>
            </div>
        </div>`;
    // The live stream card is the tallest piece of the section — it goes inside the disclosure.
    const more = sec.querySelector('#star-more');
    if (more && liveCard) more.insertAdjacentHTML('beforeend', liveCard);

    const card = sec.querySelector('.star-card');
    const btn = sec.querySelector('#star-expand');
    if (card && btn && more) {
        card.classList.add('is-compact');
        // On a phone the toggle is an icon button; the label stays in the DOM (visually hidden)
        // so it is still the button's accessible name, and the title is the tooltip.
        const label = () => {
            const text = more.hidden ? `More about ${s.display_name || s.username}` : 'Show less';
            btn.querySelector('.star-expand-label').textContent = text;
            btn.title = text;
            btn.classList.toggle('is-open', !more.hidden);
            btn.setAttribute('aria-expanded', String(!more.hidden));
        };
        label();
        btn.addEventListener('click', () => {
            animateHeightChange(card, () => {
                more.hidden = !more.hidden;
                card.classList.toggle('is-compact', more.hidden);
                label();
            }, { entering: more.hidden ? null : more });
        });
    }
    sec.style.display = '';
    if (typeof homeDecorateNames === 'function') homeDecorateNames(sec);
}
