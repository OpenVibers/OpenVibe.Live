'use strict';
const HOME_FEED_DIVERSITY_MS = 1800; // only for avoidable consecutive duplicates

// Keep Shared's real cards and their actions. Only the home glimpse chooses
// its reading order; names, links, timestamps and the full feed remain Shared's.
function _homeFeedSite(post) {
    return post.querySelector('[data-ovfd-site]')?.getAttribute('data-ovfd-site') ||
        post.querySelector('.ovfd-face.is-site .ov-appicon')?.getAttribute('data-icon') ||
        post.querySelector('.ovfd-head .ov-mark')?.getAttribute('data-variant') || '';
}
function _homeFeedWords(post) {
    const card = post.querySelector(':scope > .ovfd-card');
    if (!card || card.querySelector('.ovfd-media,.ovfd-reel,.ovfd-group,.ovfd-stat,.ovfd-pulse-grid') || card.classList.contains('is-coupon')) return '';
    const site = _homeFeedSite(post);
    const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const title = norm((card.querySelector(':scope > .ovfd-title') || card.querySelector('.ovfd-who > b'))?.textContent);
    const text = norm(card.querySelector(':scope > .ovfd-text')?.textContent);
    if (!site || (!title && !text)) return '';
    // Different invite codes are separate posts, but say the same thing here.
    const words = /\b(?:invite|invitation) codes?\b/.test(title + ' ' + text) ? 'invite-code' : title + '|' + text;
    return site + '|' + words;
}
function _homeFeedOrder(el, glimpse) {
    const list = el.querySelector('.ovfd-list');
    if (!list) return { list, cards: [], needsMore: false };
    // One line ("1 person joined today") cannot fill a tile the height of its row: it stands only where nothing richer is.
    const line = (x) => x.post.classList.contains('is-line');
    const read = [...list.querySelectorAll(':scope > .ovfd-post')].map(post => ({ post, words: _homeFeedWords(post) }));
    const remaining = [...read.filter(x => !line(x)), ...read.filter(line)];
    const sourceCount = remaining.length, cards = [];
    let previous = '', collided = read.filter(x => !line(x)).length < glimpse && read.some(line);
    while (remaining.length && cards.length < glimpse) {
        let i = 0;
        if (previous && remaining[0].words === previous) {
            i = remaining.findIndex(x => x.words !== previous && line(x) === line(remaining[0]));   // a line is no way out of two alike
            if (i < 0) { collided = true; i = 0; }
        }
        const next = remaining.splice(i, 1)[0];
        cards.push(next.post);
        previous = next.words;
    }
    return { list, cards, needsMore: collided && sourceCount >= glimpse };
}
function _homeFeedPlace(el, glimpse) {
    const { list, cards } = _homeFeedOrder(el, glimpse);
    if (!list) return;
    for (const post of cards) {
        const site = _homeFeedSite(post);
        if (site && window.OpenVibeIcons?.hue) {
            post.style.setProperty('--home-fg-site', `hsl(${OpenVibeIcons.hue(site)} 70% 50%)`);
        }
        const deals = post.querySelector('.ovfd-group.is-deals:not(.is-coupons)');
        if (deals) deals.style.setProperty('--home-fg-deal-rows', deals.querySelectorAll(':scope > .ovfd-group-i').length);
    }
    // Drop only the look-ahead cards, never recreate cards or their handlers.
    for (const post of list.children) if (!cards.includes(post)) post.querySelectorAll('video').forEach(video => video.pause());
    list.replaceChildren(...cards);
}

// Only a timed-out partial needs trimming. Keep the real card nodes so a resize
// within the six-card layout can reveal another whole row without another read.
function _homeFeedTrimPartial(entry, columns) {
    if (!entry.partialCards) return;
    const list = entry.el.querySelector('.ovfd-list');
    if (!list) return;
    const count = Math.floor(entry.partialCards.length / columns) * columns;
    while (list.children.length > count) {
        const last = list.lastElementChild;
        last.querySelectorAll('video').forEach(video => video.pause());
        last.remove();
    }
    for (let i = list.children.length; i < count; i++) list.append(entry.partialCards[i]);
}

function _homeFeedMount(feed, glimpse, viewerKey, tryMore = true) {
    const el = document.createElement('div');
    const entry = { el, viewerKey, until: Infinity, ready: null };
    entry.ready = new Promise((resolve) => {
        let observer, timer, ended = false;
        const finish = (ready) => {
            if (ended) return;
            ended = true;
            observer?.disconnect(); clearTimeout(timer);
            entry.until = Date.now() + (ready ? HOME_FEED_RECENT_MS : 0);
            resolve(ready);
        };
        const openButton = () => {
            const button = document.createElement('button');
            button.className = 'ovfd-glimpse-more'; button.type = 'button'; button.textContent = 'Open the feed';
            button.addEventListener('click', openHomeFeed);
            return button;
        };
        const check = () => {
            if (el.querySelector('.ovfd-glimpse-more')) { finish(true); return; }
            // Shared leaves its partial page in place when a later page fails. Keep the actual
            // Shared cards (not copies) and their actions, plus Live's usual way into the full feed.
            const tail = el.querySelector('.ovfd-more > .ovh-note');
            if (!tail) return;
            const cards = el.querySelector('.ovfd-list')?.children.length;
            if (!cards) { finish(false); return; }
            tail.replaceWith(openButton());
            finish(true);
        };
        // The pinned Shared feed owns its transport and may finish late. Its one instance only
        // writes to this private mount. After the deadline that element can never rejoin the page,
        // except for the cards a first page already drew: those stay, with the way into the full feed.
        const timeUp = () => {
            const list = el.querySelector('.ovfd-list'), tail = el.querySelector('.ovfd-more');
            const cards = list ? [...list.querySelectorAll(':scope > .ovfd-post')] : [];
            // A look-ahead mount that runs out leaves the original glimpse in place.
            if (!tryMore || ended || !cards.length || !tail) { finish(false); return; }
            observer?.disconnect();
            // Shared still holds its own list and end and will write a late page into them.
            // Swap both for empty copies so that page lands on nodes that are off the page.
            const kept = list.cloneNode(false), end = tail.cloneNode(false);
            kept.append(...cards); end.append(openButton());
            entry.partialCards = cards;
            list.replaceWith(kept); tail.replaceWith(end);
            // Shared counts its list to know when to stop: one empty stand-in per card it lent us,
            // so a late page asks for no more pages than it would have.
            list.append(...cards.map(() => document.createElement('span')));
            finish(true);
        };
        timer = setTimeout(timeUp, tryMore ? HOME_FEED_TIMEOUT_MS : HOME_FEED_DIVERSITY_MS);
        try {
            if (typeof MutationObserver === 'function') { observer = new MutationObserver(check); observer.observe(el, { childList: true, subtree: true }); }
            const nav = window.OpenVibeNavbar;
            feed(el, {
                glimpse, moreLabel: 'Open the feed', onMore: openHomeFeed, feedMissing: () => finish(false),
                // The homepage already displays the public counts; the menu owns its preview-view beacons.
                views: false,
                get user() { return viewerKey && _homeFeedViewerKey() === viewerKey ? currentUser : null; },
                get token() { return viewerKey && _homeFeedViewerKey() === viewerKey ? nav?.token?.() : null; },
                sibling: (file) => nav?.sibling?.(file) || ov.url('/shared/' + file),
                mountIcons: (box) => window.OpenVibeIcons?.mount?.(box),
            });
            check();
        } catch { finish(false); }
    }).then(async (ready) => {
        if (!ready) return false;
        // In the ordinary case the original glimpse issues exactly the usual requests.
        // Only a repeated last run with no different card available asks Shared for a
        // bounded look-ahead; keep the original if that second private mount fails.
        if (tryMore && glimpse < 12 && _homeFeedViewerKey() === viewerKey && _homeFeedOrder(el, glimpse).needsMore) {
            const more = _homeFeedMount(feed, Math.min(12, glimpse + 4), viewerKey, false);
            if (await more.ready && more.el.querySelector('.ovfd-list').children.length >= glimpse) entry.el = more.el;
        }
        _homeFeedPlace(entry.el, glimpse);
        if (entry.partialCards) entry.partialCards = [...entry.el.querySelector('.ovfd-list').children];
        return true;
    });
    return entry;
}
