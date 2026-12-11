'use strict';

const { frontPageOk } = require('./front-page-text');

/** Rows arrive best first. Skip unsafe or unlabelled takes before keeping three distinct topics. */
function selectTopics(rows) {
    const seen = new Set();
    return (rows || []).map((r) => {
        let quote = null;
        try { quote = JSON.parse(r.quotes_json || '[]')[0] || null; } catch { /* use the headline */ }
        return { id: r.id, stream_id: r.stream_id, text: quote?.text || r.title, headline: r.title || null, quote: quote?.text || null,
            topic: r.topic, kind: r.kind, said_at: r.said_at, username: r.username, display_name: r.display_name, avatar_url: r.avatar_url };
    }).filter((r) => {
        if (!frontPageOk(r.text) || !frontPageOk(r.topic) || seen.has(r.topic)) return false;
        seen.add(r.topic);
        return true;
    }).slice(0, 3);
}

const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const age = (value) => {
    const ms = Date.now() - Date.parse(value);
    if (!Number.isFinite(ms)) return 'recently';
    if (ms < 3600000) return `${Math.max(1, Math.floor(ms / 60000))} min ago`;
    if (ms < 86400000) return `${Math.floor(ms / 3600000)} h ago`;
    return `${Math.floor(ms / 86400000)} d ago`;
};
const until = (value) => {
    const ms = Date.parse(value) - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return 'soon';
    if (ms < 3600000) return `in ${Math.max(1, Math.ceil(ms / 60000))} min`;
    if (ms < 86400000) return `in ${Math.ceil(ms / 3600000)} h`;
    return `in ${Math.ceil(ms / 86400000)} d`;
};
// A picture from another platform (a Google or GitHub account's avatar) comes through Live's image proxy, as the
// channel previews' do (server/social/preview.js): the viewer's browser never asks the platform, and the page's
// img-src keeps its list (Codex's smoke of 12-09: lh3.googleusercontent.com and avatars.githubusercontent.com were
// refused on the home, so those people showed no picture). OpenVibe's own image hosts stay direct.
const FIRST_PARTY_IMAGES = new Set(['openvibe.network', 'openvibe.media', 'openvibe.community']);
const avatarSrc = (u) => {
    let url;
    try { url = new URL(String(u || '')); } catch { return null; }
    if (url.protocol !== 'https:') return null;
    return FIRST_PARTY_IMAGES.has(url.hostname) ? url.href : `/api/img-proxy?url=${encodeURIComponent(url.href)}`;
};
const avatar = (user) => {
    const src = avatarSrc(user.avatar_url);
    return src
        ? `<img class="digest-avatar" src="${esc(src)}" alt="" loading="lazy">`
        : `<span class="digest-avatar digest-avatar--initial">${esc((user.display_name || user.username || '?').slice(0, 1).toUpperCase())}</span>`;
};
const name = (user) => esc(user.display_name || user.username);
const delta = (value) => value > 0 ? `+${value}` : value < 0 ? `\u2212${-value}` : '\u00b10';
// One cell of the strip (owner, 2026-11-11: "look at all that wasted space for those metrics"): the number with its
// change beside it, what it counts under it, four cells on one row at every width.
const tile = (icon, label, value, change, extra = '') => {
    const c = change == null ? '' : ` <small class="digest-delta${change > 0 ? ' is-up' : change < 0 ? ' is-down' : ''}" title="Today compared with yesterday">${delta(change)}</small>`;
    return `<div class="digest-tile"><span class="digest-tile-value">${Number(value || 0).toLocaleString()}${c}</span><span class="digest-tile-label"><i class="fa-solid ${icon}" aria-hidden="true"></i> ${label}</span>${extra}</div>`;
};
const validProfile = (username) => /^[a-z0-9_-]{1,64}$/i.test(String(username || ''));
const profile = (u) => validProfile(u.username) ? `/@${encodeURIComponent(u.username)}` : '/';
/**
 * Words that end where a thought ends (12-11, the owner: "avoid those dots at the end"): the whole text when it fits,
 * else up to the last sentence end, else the last comma or dash, else the last space, inside the limit; never "…".
 */
const whole = (s, max = 220) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    if (t.length <= max) return esc(t);
    const part = t.slice(0, max + 1);
    let cut = Math.max(part.lastIndexOf('. '), part.lastIndexOf('! '), part.lastIndexOf('? '));
    if (cut < max * 0.45) cut = Math.max(cut, part.lastIndexOf(', '), part.lastIndexOf('; '), part.lastIndexOf(' - '), part.lastIndexOf(' – '));
    if (cut < max * 0.45) cut = part.lastIndexOf(' ');
    return esc(t.slice(0, cut > 0 ? cut + 1 : max).replace(/[,;:\s–-]+$/, '').trim());
};

/* Across OpenVibe (12-11, the owner: "there's not enough shit in there. It's like just one thing … not interactive enough,
   engaging enough … avoid …"): what the other sites did since the visit, from Network's feed, newest first and one per
   site before any site's second, with the site, how many it had, the time and a picture where OpenVibe hosts one
   (Live's img-src); the frame's lists (Wiki, Community, News, Games) fill in what the feed lacks. Six at most. Live and
   Report are left out: the digest and the stats say those. */
const ACROSS_ICONS = {
    blog: 'fa-pen-nib', deals: 'fa-tag', design: 'fa-palette', quest: 'fa-flag-checkered', work: 'fa-briefcase', network: 'fa-user-plus',
    news: 'fa-newspaper', community: 'fa-comments', wiki: 'fa-book-open', games: 'fa-gamepad', video: 'fa-film', markets: 'fa-chart-line',
    trade: 'fa-chart-line', meme: 'fa-face-grin-squint', space: 'fa-rocket', codes: 'fa-code', music: 'fa-music', cam: 'fa-camera',
};
const FRAME_SITES = { 'new-pages': ['wiki', 'Wiki'], 'hot-threads': ['community', 'Community'], 'top-stories': ['news', 'News'], 'new-worlds': ['games', 'Games'] };
const THUMB_OK = /^https:\/\/(openvibe\.media|openvibe\.network|openvibe\.community)\//;
function pickAcross({ feed = [], frame = [], sinceMs = 0, now = Date.now(), max = 6 } = {}) {
    const fresh = [];
    const add = (siteId, site, title, href, at, thumb) => {
        if (!title || !Number.isFinite(at) || at <= sinceMs || at > now + 60000) return;
        let url;
        try { url = new URL(href); } catch { return; }
        if (url.protocol !== 'https:' || !/^([a-z0-9-]+\.)?openvibe\.[a-z]+$/.test(url.hostname)) return;
        fresh.push({ siteId, site, icon: ACROSS_ICONS[siteId] || 'fa-globe', title: String(title).slice(0, 200), url: url.href,
            at: new Date(at).toISOString(), thumb: typeof thumb === 'string' && THUMB_OK.test(thumb) ? thumb : null });
    };
    for (const it of Array.isArray(feed) ? feed : []) {
        if (!it || !it.site || it.site === 'live' || it.site === 'report') continue;
        add(String(it.site), String(it.site_name || it.site), it.title, it.url, Date.parse(it.at), it.media && it.media.thumb);
    }
    for (const card of Array.isArray(frame) ? frame : []) {
        const [siteId, site] = FRAME_SITES[card && card.id] || [];
        if (!siteId) continue;
        for (const item of (card.items || []).slice(0, 4)) {
            // Frame's refresh time is not an item's creation time: only an item that says its age counts.
            const m = String(item.meta || '').match(/(?:^|· |\s)(\d+)\s*([mhd])\s*ago\b/i);
            if (!m) continue;
            add(siteId, site, item.title, item.url, now - Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()]);
        }
    }
    const seen = new Set();
    const unique = fresh.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).filter((x) => (seen.has(x.url) ? false : seen.add(x.url)));
    const count = new Map();
    unique.forEach((x) => count.set(x.siteId, (count.get(x.siteId) || 0) + 1));
    const picks = [];
    const per = new Map();
    for (const round of [1, 2]) {
        for (const x of unique) {
            if (picks.length >= max) break;
            if (picks.includes(x) || (per.get(x.siteId) || 0) >= round) continue;
            per.set(x.siteId, (per.get(x.siteId) || 0) + 1);
            picks.push(x);
        }
    }
    picks.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const named = new Set();
    // The site's count on its first card only ("Design · 10 new").
    return picks.map((x) => ({ ...x, n: named.has(x.siteId) ? 0 : (named.add(x.siteId), count.get(x.siteId) || 0) }));
}
const acrossCard = (x) => `<a class="dac${x.thumb ? ' has-thumb' : ''}" href="${esc(x.url)}">`
    + (x.thumb ? `<img src="${esc(x.thumb)}" alt="" loading="lazy" decoding="async">` : `<span class="dac-glyph" aria-hidden="true"><i class="fa-solid ${esc(x.icon)}"></i></span>`)
    + `<span class="dac-site"><i class="fa-solid ${esc(x.icon)}" aria-hidden="true"></i>${esc(x.site)}${x.n > 1 ? `<b>${x.n} new</b>` : ''}</span>`
    + `<span class="dac-title">${whole(x.title, 96)}</span><small>${esc(age(x.at))}</small></a>`;

function render(d) {
    const active = d.stats.streams || d.stats.takes || d.stats.new_follows || d.stats.chat_lines || d.stats.new_members || d.liveNow.length || d.streamed.length || d.topics.length || d.across.length;
    const since = age(d.since);
    // A first visit has no "since you were here": the window is the last two days, said in those words.
    const head = d.first ? 'The last two days' : `Since you were here <span>· ${esc(since)}</span>`;
    const nothing = d.first ? 'Nothing new in the last two days' : `Nothing new since ${esc(since)}`;
    if (!active) {
        const next = d.nextStream;
        return `<div class="digest-head"><h2 class="digest-title">${head}</h2></div><p class="digest-empty">${nothing}${next ? `. Next up: <a href="${profile(next)}">${whole(next.title, 70)} with ${name(next)}</a> ${esc(until(next.starts_at))}` : '.'}</p>`;
    }
    const st = d.stats;
    const third = ['fa-heart', 'New follows', st.new_follows, d.changes.new_follows];
    const shown = d.newPeople.slice(0, 5);
    const more = Math.max(0, Number(st.new_members || 0) - shown.length);
    // A phone's tile has room for three faces (12-11): the fourth and fifth hide there, and the count beside them says the
    // rest for that width (is-narrow) or for the wide one (is-wide); one of the two shows.
    const moreNarrow = Math.max(0, Number(st.new_members || 0) - Math.min(shown.length, 3));
    const chip = (n, cls) => `<span class="digest-new-more ${cls}" title="${n} more joined">+${n > 99 ? '99' : n}</span>`;
    const faces = shown.map((p) => `<a href="${profile(p)}" aria-label="${name(p)} joined OpenVibe" title="${name(p)}">${avatar(p)}</a>`).join('')
        + (shown.length && more ? chip(more, 'is-wide') : '')
        + (shown.length > 3 && moreNarrow ? chip(moreNarrow, 'is-narrow') : '');
    const tiles = [tile('fa-tower-broadcast', 'Streams', st.streams, d.changes.streams), tile('fa-newspaper', 'Rundown takes', st.takes, d.changes.takes), tile(...third), tile('fa-user-plus', 'New here', st.new_members, d.changes.new_members, faces ? `<span class="digest-new-faces">${faces}</span>` : '')].join('');
    const topics = d.topics.map((t) => {
        const link = `/rundown/e/${Number(t.stream_id)}#rd-take-${Number(t.id)}`;
        const headline = t.headline && t.quote && t.headline.trim() !== t.quote.trim() ? t.headline : null;
        const said = t.quote || t.text;
        return `<a class="digest-topic-row" href="${link}">${avatar(t)}<span class="digest-topic-body">`
            + `<span class="digest-topic-top"><span class="digest-topic-chip digest-topic-chip--${esc(t.kind || 'other')}">${whole(t.topic, 60)}</span><small>${name(t)} · ${esc(age(t.said_at))}</small></span>`
            + (headline ? `<strong>${whole(headline, 140)}</strong>` : '')
            + `<q>${whole(said, headline ? 200 : 240)}</q>`
            + '</span></a>';
    }).join('');
    // One row a person: someone live on two slots is one row that says so, not the same face twice (2026-11-11).
    const live = [];
    for (const u of d.liveNow) {
        const had = live.find((x) => x.username === u.username);
        if (had) { had.streams += 1; had.viewer_count = Number(had.viewer_count || 0) + Number(u.viewer_count || 0); } else live.push({ ...u, live: true, streams: 1 });
    }
    const people = [...live, ...d.streamed].slice(0, 3).map((u) => {
        const go = u.watch_url || (u.live ? profile(u) : null);
        const mins = Math.max(1, Math.round(Number(u.hours || 0) * 60));
        const details = u.live
            ? `Live now${u.streams > 1 ? ` on ${u.streams} streams` : ''} · ${Number(u.viewer_count || 0)} watching`
            : `Streamed ${Number(u.sessions) === 1 ? 'once' : `${Number(u.sessions)} times`} · ${mins >= 90 ? `${Math.round(mins / 6) / 10} h` : `${mins} min`} · peak ${Number(u.peak_viewers || 0)}`;
        // The two ways in are icons with their names on them, so the person's name and line keep the row's width.
        const who = name(u);
        const raw = String((u.live ? u.title : u.last_title) || '').trim();
        // A default title ("Alex's stream") says nothing the name does not.
        const title = /^(.+)'s (live )?stream$/i.test(raw) ? '' : raw;
        return `<div class="digest-person${u.live ? ' is-live' : ''}">${avatar(u)}<span class="digest-person-main"><a href="${profile(u)}">${who}</a><small>${esc(details)}</small>${title ? `<span class="digest-person-title">${whole(title, 90)}</span>` : ''}</span><span class="digest-person-actions">${go ? `<a class="is-go" href="${esc(go)}" title="Watch" aria-label="Watch ${who}"><i class="fa-solid fa-play" aria-hidden="true"></i></a>` : ''}<a href="/rundown/${encodeURIComponent(u.username)}" title="Rundown" aria-label="${who}'s Rundown"><i class="fa-solid fa-newspaper" aria-hidden="true"></i></a></span></div>`;
    }).join('');
    const across = d.across.length ? `<section class="digest-section digest-across"><h3>Across OpenVibe</h3><div class="dac-row">${d.across.map(acrossCard).join('')}`
        + '<button type="button" class="dac dac-more" data-ov-menu="feed"><span class="dac-glyph" aria-hidden="true"><i class="fa-solid fa-layer-group"></i></span><span class="dac-title">Everything new, in the Feed</span></button></div></section>' : '';
    return `<div class="digest-head"><h2 class="digest-title">${head}</h2></div><div class="digest-tiles">${tiles}</div>${topics ? `<section class="digest-section"><h3>What they talked about</h3>${topics}</section>` : ''}${people ? `<section class="digest-section"><h3>Who streamed</h3>${people}</section>` : ''}${across}`;
}

module.exports = { render, selectTopics, pickAcross };
