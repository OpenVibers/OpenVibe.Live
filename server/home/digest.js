'use strict';

const glyphs = require('openvibe-shared/glyphs');
const { frontPageOk } = require('./front-page-text');

/** The line a take card actually shows: its headline when it has one, else the streamer's own words. */
const takeHeadline = (t) => String(t.headline && t.headline.trim() ? t.headline : (t.quote || t.text || '')).trim();

/** Rows arrive best first. Skip unsafe or unlabelled takes and keep distinct topics per streamer; each person's row shows three cards and a +N chip. */
function selectTopics(rows) {
    const seen = new Set();
    return (rows || []).map((r) => {
        let quote = null;
        try { quote = JSON.parse(r.quotes_json || '[]')[0] || null; } catch { /* use the headline */ }
        return { id: r.id, stream_id: r.stream_id, text: quote?.text || r.title, headline: r.title || null, quote: quote?.text || null,
            topic: r.topic, kind: r.kind, said_at: r.said_at, username: r.username, display_name: r.display_name, avatar_url: r.avatar_url };
    }).filter((r) => {
        const key = `${String(r.username || '').toLowerCase()}\u0000${r.topic}`;
        if (!frontPageOk(r.text) || !frontPageOk(takeHeadline(r)) || !frontPageOk(r.topic) || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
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
// Shown at 28 px: Media sends its own objects at a size (2 KB, not the 80 KB original; 12-22). What it cannot resize it answers
// 404, and then the picture itself is asked, once.
const atSize = (src) => (/^https:\/\/openvibe\.media\/o\/med_[0-9A-Za-z]+$/.test(src)
    ? `src="${esc(src)}?w=64" data-full="${esc(src)}" onerror="if(this.dataset.full){this.src=this.dataset.full;delete this.dataset.full}"`
    : `src="${esc(src)}"`);
const avatar = (user) => {
    const src = avatarSrc(user.avatar_url);
    return src
        ? `<img class="digest-avatar" ${atSize(src)} alt="" loading="lazy">`
        : `<span class="digest-avatar digest-avatar--initial">${esc((user.display_name || user.username || '?').slice(0, 1).toUpperCase())}</span>`;
};
const name = (user) => esc(user.display_name || user.username);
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

/** One small take card under its person: the topic chip, the take's headline (two lines on CSS), and when. */
function takeCard(t) {
    const link = `/rundown/e/${Number(t.stream_id)}#rd-take-${Number(t.id)}`;
    const headline = takeHeadline(t);
    return `<a class="digest-topic-row digest-take-card" href="${link}">`
        + `<span class="digest-topic-chip digest-topic-chip--${esc(t.kind || 'other')}">${whole(t.topic, 60)}</span>`
        + `<strong>${whole(headline, 140)}</strong>`
        + `<small>${esc(age(t.said_at))}</small>`
        + '</a>';
}

/**
 * Who was on, each with what they talked about (12-15, the owner: "seems like we could refine and combine these
 * sections": "What they talked about" and "Who streamed" side by side, the same faces in both). One block a person:
 * live first, then who streamed, three at most; their Rundown takes under them; someone who only spoke gets a block of
 * their own after. One row a person: someone live on two slots is one row that says so, not the same face twice.
 */
function whoWasOn(d) {
    const live = [];
    for (const u of d.liveNow || []) {
        const had = live.find((x) => x.username === u.username);
        if (had) {
            had.streams += 1;
            had.viewer_count = Number(had.viewer_count || 0) + Number(u.viewer_count || 0);
            had.ai_viewer_count = Number(had.ai_viewer_count || 0) + Number(u.ai_viewer_count || 0);
            had.total_viewer_count = had.total_viewer_count != null && u.total_viewer_count != null
                ? Number(had.total_viewer_count) + Number(u.total_viewer_count) : null;
            had.viewer_count_complete = had.viewer_count_complete !== false && u.viewer_count_complete !== false;
        } else live.push({ ...u, live: true, streams: 1, viewer_count_complete: u.viewer_count_complete !== false });
    }
    const takesOf = new Map();
    for (const t of d.topics || []) {
        if (!takesOf.has(t.username)) takesOf.set(t.username, []);
        takesOf.get(t.username).push(t);
    }
    const people = [...live, ...(d.streamed || [])].slice(0, 3);
    const named = new Set(people.map((u) => u.username));
    // Someone who spoke on the Rundown but is not among the three: their own block, said as such.
    for (const [username, takes] of takesOf) {
        if (named.has(username)) continue;
        const t = takes[0];
        people.push({ username, display_name: t.display_name, avatar_url: t.avatar_url, spoke: true });
        named.add(username);
    }
    return people.map((u) => {
        const go = u.watch_url || (u.live ? profile(u) : null);
        const mins = Math.max(1, Math.round(Number(u.hours || 0) * 60));
        const details = u.spoke
            ? 'On the Rundown'
            : u.live
                ? `Live now${u.streams > 1 ? ` on ${u.streams} streams` : ''} · ${Number(u.total_viewer_count != null ? u.total_viewer_count : u.viewer_count || 0)} watching${Number(u.ai_viewer_count) > 0 ? ` · ${Number(u.ai_viewer_count)} AI` : ''}${u.total_viewer_count != null && u.viewer_count_complete !== false ? ' (all platforms)' : ''}`
                : `Streamed ${Number(u.sessions) === 1 ? 'once' : `${Number(u.sessions)} times`} · ${mins >= 90 ? `${Math.round(mins / 6) / 10} h` : `${mins} min`} · peak ${Number(u.peak_viewers || 0)}`;
        // The two ways in are icons with their names on them, so the person's name and line keep the row's width.
        const who = name(u);
        const raw = String((u.live ? u.title : u.last_title) || '').trim();
        // A default title ("Alex's stream") says nothing the name does not.
        const title = /^(.+)'s (live )?stream$/i.test(raw) ? '' : raw;
        const allTakes = takesOf.get(u.username) || [];
        const cards = allTakes.slice(0, 3).map(takeCard).join('');
        const over = Math.max(0, allTakes.length - 3);
        // 12-20 (the owner: "improve this side with more … whatever makes sense"): someone who streamed without Rundown
        // takes gets their replay as a card in the same row, so their column is not empty.
        const replay = !allTakes.length && go && !u.spoke
            ? `<a class="digest-topic-row digest-take-card digest-replay" href="${esc(go)}"><span class="digest-topic-chip digest-topic-chip--replay">${u.live ? 'Watch now' : 'Replay'}</span>`
                + `<strong>${title ? whole(title, 140) : `${esc(u.display_name || u.username)}'s stream`}</strong><small>${esc(details)}</small></a>`
            : '';
        const takes = allTakes.length
            ? `<div class="digest-takes"><div class="digest-take-cards">${cards}</div>${over ? `<a class="digest-take-more" href="/rundown">+${over} more<span class="sr-only"> takes</span></a>` : ''}</div>`
            : (replay ? `<div class="digest-takes"><div class="digest-take-cards">${replay}</div></div>` : '');
        const row = `<div class="digest-person${u.live ? ' is-live' : ''}">${avatar(u)}<span class="digest-person-main"><a href="${profile(u)}">${who}</a><small>${esc(details)}</small>${title ? `<span class="digest-person-title">${whole(title, 90)}</span>` : ''}</span><span class="digest-person-actions">${go ? `<a class="is-go" href="${esc(go)}" title="Watch" aria-label="Watch ${who}">${glyphs.svg('play', { size: 24 })}</a>` : ''}<a href="/rundown/${encodeURIComponent(u.username)}" title="Rundown" aria-label="${who}'s Rundown">${glyphs.svg('news', { size: 24 })}</a></span></div>`;
        return `<div class="digest-who">${row}${takes}</div>`;
    }).join('');
}

function render(d) {
    const active = d.stats.streams || d.stats.takes || d.stats.new_follows || d.stats.chat_lines || d.stats.new_members || d.liveNow.length || d.streamed.length || d.topics.length;
    const since = age(d.since);
    // A first visit has no "since you were here": the window is the last two days, said in those words.
    const head = d.first ? 'The last two days' : `Since you were here <span>· ${esc(since)}</span>`;
    const nothing = d.first ? 'Nothing new in the last two days' : `Nothing new since ${esc(since)}`;
    if (!active) {
        const next = d.nextStream;
        return `<div class="digest-head"><h2 class="digest-title">${head}</h2></div><p class="digest-empty">${nothing}${next ? `. Next up: <a href="${profile(next)}">${whole(next.title, 70)} with ${name(next)}</a> ${esc(until(next.starts_at))}` : '.'}</p>`;
    }
    const st = d.stats;
    const shown = d.newPeople.slice(0, 5);
    const more = Math.max(0, Number(st.new_members || 0) - shown.length);
    // A phone's tile has room for three faces (12-11): the fourth and fifth hide there, and the count beside them says the
    // rest for that width (is-narrow) or for the wide one (is-wide); one of the two shows.
    const moreNarrow = Math.max(0, Number(st.new_members || 0) - Math.min(shown.length, 3));
    const chip = (n, cls) => `<span class="digest-new-more ${cls}" title="${n} more joined">+${n > 99 ? '99' : n}</span>`;
    const faces = shown.map((p) => `<a href="${profile(p)}" aria-label="${name(p)} joined OpenVibe" title="${name(p)}">${avatar(p)}</a>`).join('')
        + (shown.length && more ? chip(more, 'is-wide') : '')
        + (shown.length > 3 && moreNarrow ? chip(moreNarrow, 'is-narrow') : '');
    // One sentence of what happened (12-12, the owner: "confusing as heck": four tiles of numbers with changes against
    // yesterday, mostly 0 and −23). Only what is more than none, in words; the new faces after it.
    const plural = (n, one, many) => `${Number(n).toLocaleString()} ${Number(n) === 1 ? one : many}`;
    // Each count is a way in (12-15, the owner: "make these into links"): the streams to who was on (just below, else
    // the replays), the takes to the Rundown, the follows to the channel followed most, the newcomers to the newest.
    const people = whoWasOn(d);
    const bits = [];
    if (st.streams) bits.push([plural(st.streams, 'stream', 'streams'), people ? '#digest-on' : '/content?type=vods', people ? 'Who was on' : 'The replays']);
    if (st.takes) bits.push([plural(st.takes, 'Rundown take', 'Rundown takes'), '/rundown', 'What streamers talked about, on the Rundown']);
    const top = d.mostFollowed && validProfile(d.mostFollowed.username) ? d.mostFollowed : null;
    if (st.new_follows) bits.push([plural(st.new_follows, 'new follow', 'new follows'), top ? profile(top) : null, top ? `Followed most: ${top.display_name || top.username}` : '']);
    const newest = shown[0] && validProfile(shown[0].username) ? shown[0] : null;
    if (st.new_members) bits.push([plural(st.new_members, 'person joined', 'people joined'), newest ? profile(newest) : null, newest ? `Newest: ${newest.display_name || newest.username}` : '']);
    const bit = ([text, href, title]) => href
        ? `<a class="digest-bit" href="${esc(href)}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</a>`
        : `<span>${esc(text)}</span>`;
    const tiles = bits.length || faces ? `<p class="digest-summary">${bits.map(bit).join('')}${faces ? `<span class="digest-new-faces">${faces}</span>` : ''}</p>` : '';
    const total = Number(st.streams || 0) + Number(st.takes || 0) + Number(st.new_follows || 0) + Number(st.new_members || 0);
    const badge = total ? `<span class="digest-total" title="${total.toLocaleString()} new things since then">${total > 999 ? '999+' : total.toLocaleString()}</span>` : '';
    return `<div class="digest-head"><h2 class="digest-title">${head}${badge}</h2></div>${tiles}${people ? `<section class="digest-section digest-on" id="digest-on"><h3>Who was on</h3><div class="digest-on-list">${people}</div></section>` : ''}`;
}

module.exports = { render, selectTopics, until };
