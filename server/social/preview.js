'use strict';
/**
 * Rich previews for a channel's social links: live status, latest posts or videos, and page metadata, fetched on
 * the server through the egress guard (server/net/egress.js: public addresses only, redirects re-checked, size and
 * time caps) and cached ten minutes (errors one minute), so a busy channel page costs each upstream one request per
 * link per ten minutes.
 *
 *   preview(link) → { kind, title, subtitle, image, live: { live, title, viewers, thumbnail }?, items: [{ text, url, at, image }] }
 *
 * Sources, all public and keyless: Bluesky (public.api.bsky.app), Mastodon (the instance's public API), GitHub
 * (api.github.com), YouTube (the channel's RSS feed), Twitch (the preview image redirects to a placeholder when the
 * channel is offline), Kick (its public channel API, best effort), the streamer's OpenVibe profile (the Network's
 * /api/v1/profiles, on loopback), and OpenGraph for everything else. X has no
 * usable free API: its card links out, and the channel page offers X's own timeline embed on click (isolated
 * frame, /embed/x-timeline).
 */
const egress = require('../net/egress');

const TTL = 10 * 60 * 1000;
const ERROR_TTL = 60 * 1000;
const MAX_ENTRIES = 2000;
const UA = 'OpenVibe.Live/1.0 (+https://openvibe.live; channel link previews)';
const cache = new Map();   // url → { at, ttl, value }

async function getJson(url, { timeoutMs = 6000 } = {}) {
    const r = await egress.fetchText(url, { timeoutMs, maxBytes: 768 * 1024, headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (r.status < 200 || r.status >= 300) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
    return JSON.parse(r.text);
}
async function getText(url, { timeoutMs = 6000, accept = 'text/html,application/xhtml+xml' } = {}) {
    const r = await egress.fetchText(url, { timeoutMs, maxBytes: 768 * 1024, headers: { 'User-Agent': UA, Accept: accept } });
    if (r.status < 200 || r.status >= 300) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
    return r;
}

const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
const clip = (s, n = 280) => { const t = decode(String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const RARITY = { common: 'Common', uncommon: 'Uncommon', rare: 'Rare', epic: 'Epic', legendary: 'Legendary' };
const httpsOnly = (u) => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : null);

/**
 * A preview as the channel page shows it: every picture (avatar, live thumbnail, post image) from another platform goes
 * through Live's image proxy (/api/img-proxy), so a viewer's browser never asks the platform itself. That keeps viewers private, and the page's
 * img-src needs no list of every platform's CDN (a Twitch avatar on static-cdn.jtvnw.net was blocked).
 */
// OpenVibe's own image hosts are in the page's img-src and serve generated avatars as SVG, which the image proxy refuses
// (415): their pictures stay direct.
const FIRST_PARTY_IMAGES = new Set(['openvibe.network', 'openvibe.media', 'openvibe.community']);
function forPage(p) {
    if (!p || typeof p !== 'object') return p;
    const firstParty = (u) => { try { return FIRST_PARTY_IMAGES.has(new URL(u).hostname); } catch { return false; } };
    const via = (u) => (!httpsOnly(u) ? null : firstParty(u) ? u : `/api/img-proxy?url=${encodeURIComponent(u)}`);
    const out = { ...p, image: via(p.image) };
    if (p.live) out.live = { ...p.live, thumbnail: via(p.live.thumbnail) };
    if (Array.isArray(p.items)) out.items = p.items.map((it) => ({ ...it, image: via(it.image) }));
    if (Array.isArray(p.tiles)) out.tiles = p.tiles.map((t) => ({ ...t, image: via(t.image) }));
    return out;
}

/** OpenGraph / meta tags of a page. */
async function openGraph(url) {
    const r = await getText(url);
    const head = r.text.slice(0, 200000);
    const meta = (prop) => {
        const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, 'i');
        const tag = re.exec(head);
        const c = tag && /content=["']([^"']*)["']/i.exec(tag[0]);
        return c ? decode(c[1]) : null;
    };
    const title = meta('og:title') || meta('twitter:title') || clip((/<title[^>]*>([^<]*)<\/title>/i.exec(head) || [])[1], 120);
    let image = meta('og:image') || meta('twitter:image');
    try { if (image) image = new URL(image, r.url).href; } catch { image = null; }
    return { title: title || null, subtitle: clip(meta('og:description') || meta('description') || meta('twitter:description'), 200) || null, image: httpsOnly(image) };
}

const ADAPTERS = {
    async bluesky(l) {
        const actor = encodeURIComponent(l.handle);
        const [p, feed] = await Promise.all([
            getJson(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${actor}`),
            getJson(`https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${actor}&limit=6&filter=posts_no_replies`),
        ]);
        const items = (feed.feed || []).filter((f) => !f.reason).slice(0, 3).map((f) => {
            const rkey = String(f.post.uri || '').split('/').pop();
            const img = f.post.embed && f.post.embed.images && f.post.embed.images[0];
            return { text: clip(f.post.record && f.post.record.text), url: `https://bsky.app/profile/${l.handle}/post/${rkey}`, at: f.post.indexedAt || null, image: httpsOnly(img && img.thumb) };
        });
        return { title: p.displayName || p.handle, subtitle: `${Number(p.followersCount || 0).toLocaleString('en-US')} followers · ${Number(p.postsCount || 0).toLocaleString('en-US')} posts`, image: httpsOnly(p.avatar), items };
    },
    async mastodon(l) {
        const u = new URL(l.url);
        const acct = String(l.handle || '').replace(/^@/, '').split('@')[0];
        const a = await getJson(`https://${u.hostname}/api/v1/accounts/lookup?acct=${encodeURIComponent(acct)}`);
        const statuses = await getJson(`https://${u.hostname}/api/v1/accounts/${encodeURIComponent(a.id)}/statuses?limit=3&exclude_replies=true&exclude_reblogs=true`);
        return {
            title: a.display_name || a.username, subtitle: `${Number(a.followers_count || 0).toLocaleString('en-US')} followers`, image: httpsOnly(a.avatar),
            items: (statuses || []).slice(0, 3).map((s) => ({ text: clip(s.content), url: httpsOnly(s.url), at: s.created_at || null, image: httpsOnly(s.media_attachments && s.media_attachments[0] && s.media_attachments[0].preview_url) })),
        };
    },
    async github(l) {
        const [u, repos] = await Promise.all([
            getJson(`https://api.github.com/users/${encodeURIComponent(l.handle)}`),
            getJson(`https://api.github.com/users/${encodeURIComponent(l.handle)}/repos?sort=pushed&per_page=3`),
        ]);
        return {
            title: u.name || u.login, subtitle: `${Number(u.public_repos || 0)} repositories · ${Number(u.followers || 0).toLocaleString('en-US')} followers`, image: httpsOnly(u.avatar_url),
            items: (repos || []).slice(0, 3).map((r) => ({ text: `${r.name}${r.description ? ` — ${clip(r.description, 140)}` : ''}${r.stargazers_count ? ` · ★ ${r.stargazers_count}` : ''}`, url: httpsOnly(r.html_url), at: r.pushed_at || null })),
        };
    },
    async youtube(l) {
        let channelId = (/\/channel\/(UC[A-Za-z0-9_-]{22})/.exec(l.url) || [])[1];
        let og = null;
        if (!channelId) {
            const r = await getText(l.url);
            channelId = (/"channelId":"(UC[A-Za-z0-9_-]{22})"/.exec(r.text) || /channel\/(UC[A-Za-z0-9_-]{22})/.exec(r.text) || [])[1];
            og = null;
        }
        if (!channelId) throw new Error('no channel id');
        const feed = await getText(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, { accept: 'application/atom+xml,application/xml' });
        const entries = feed.text.split('<entry>').slice(1, 4);
        const title = clip((/<title>([^<]*)<\/title>/.exec(feed.text) || [])[1], 80);
        const items = entries.map((e) => {
            const vid = (/<yt:videoId>([^<]+)<\/yt:videoId>/.exec(e) || [])[1];
            return { text: clip((/<title>([^<]*)<\/title>/.exec(e) || [])[1], 140), url: vid ? `https://www.youtube.com/watch?v=${vid}` : null, at: (/<published>([^<]+)<\/published>/.exec(e) || [])[1] || null, image: vid ? `https://i.ytimg.com/vi/${vid}/mqdefault.jpg` : null };
        });
        return { title: title || (og && og.title), subtitle: 'Latest videos', image: null, items };
    },
    async twitch(l) {
        const login = String(l.handle || '').toLowerCase();
        const thumb = `https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-440x248.jpg`;
        // Offline channels' preview image redirects to a placeholder: follow it and look where it lands.
        const r = await egress.fetchBuffer(thumb, { timeoutMs: 5000, maxBytes: 256 * 1024, headers: { 'User-Agent': UA } });
        const live = r.status === 200 && !/404_preview/i.test(r.url);
        let og = {};
        try { og = await openGraph(l.url); } catch { og = {}; }
        // Twitch answers a channel page it does not render for us with its own name, logo and slogan ("Twitch is the
        // world's leading video platform…"): that says nothing about the channel (12-15, the owner: "why even have this").
        const generic = !og.title || /^twitch$/i.test(String(og.title).trim()) || /world's leading video platform/i.test(String(og.subtitle || ''));
        return { title: generic ? login : og.title, subtitle: generic ? null : (og.subtitle || null), image: generic ? null : (og.image || null), live: { live, thumbnail: live ? `${thumb}?t=${Math.floor(Date.now() / 60000)}` : null }, items: [] };
    },
    async kick(l) {
        const c = await getJson(`https://kick.com/api/v2/channels/${encodeURIComponent(String(l.handle || '').toLowerCase())}`);
        const ls = c.livestream;
        return {
            title: (c.user && c.user.username) || l.handle, subtitle: c.followers_count != null ? `${Number(c.followers_count).toLocaleString('en-US')} followers` : null,
            image: httpsOnly(c.user && c.user.profile_pic),
            live: { live: !!(ls && ls.is_live), title: ls ? clip(ls.session_title, 140) : null, viewers: ls ? Number(ls.viewer_count || 0) : null, thumbnail: httpsOnly(ls && ls.thumbnail && ls.thumbnail.url) },
            items: [],
        };
    },
    async openvibe(l) {
        // The streamer's OpenVibe profile, from the Network's public profile API (ours, on loopback; the handle is a
        // checked username): their picture, how many items they own and what they wear.
        const base = String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
        const r = await fetch(`${base}/api/v1/profiles/${encodeURIComponent(l.handle)}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(4000) });
        if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
        const p = (await r.json()).profile || {};
        const title = clip(p.display_name || `@${l.handle}`, 80);
        if (p.private) return { title, subtitle: 'Profile on OpenVibe', image: httpsOnly(p.avatar_url), items: [] };
        const n = p.items && !p.items.unavailable ? Number(p.items.count) || 0 : null;
        const since = /^\d{4}/.test(String(p.member_since || '')) ? `on OpenVibe since ${String(p.member_since).slice(0, 4)}` : null;
        const items = n === null ? null : `${n.toLocaleString('en-US')}${p.items.more ? '+' : ''} item${n === 1 ? '' : 's'}`;
        // What they wear as an inventory grid (12-15, the owner: "use inventory style grid and item icons and tooltips …
        // '31 items' and 'on openvibe' could be compact cards that go next to their username … just show their avatar
        // there"): each item's own art from Media, its rarity for the frame, its name and kind for the tooltip; the
        // counts as chips; the rest of the inventory one tile away.
        const showcase = Array.isArray(p.showcase) ? p.showcase : [];
        // What they wear first, then the rest of what they own (12-20, the owner: "show more, decor
        // included"): Network's collection carries owned items the showcase does not (unequipped decor);
        // dedupe by instance, falling back to definition for older profile responses without instance_id.
        // Dedupe by instance when IDs exist (review #1624 (1)): distinct owned copies of one design
        // (same definition, different instance) all show, and repeated rows of one instance collapse
        // to the first. Rows without instance_id (older profile responses) dedupe by definition.
        const takenInst = new Set(); const takenDef = new Set();
        const take = (s) => {
            if (s.instance_id) { if (takenInst.has(s.instance_id)) return false; takenInst.add(s.instance_id); return true; }
            if (s.definition_id) { if (takenDef.has(s.definition_id)) return false; takenDef.add(s.definition_id); return true; }
            return true;
        };
        const worn = showcase.filter(take);
        const extra = (Array.isArray(p.collection) ? p.collection : []).filter(take);
        const art = (s) => (s.art && /^med_[A-Za-z0-9]+$/.test(String(s.art.media_id || '')) ? `https://openvibe.media/o/${s.art.media_id}` : null);
        // Emoji art is cut on grapheme boundaries, never inside a ZWJ/skin-tone/flag sequence: a whole
        // admitted glyph such as 👩🏽‍❤️‍💋‍👩🏾 survives even though it is more than 8 code points. Keep up
        // to 8 graphemes and 64 code points, always keeping each grapheme whole.
        const emojiArt = (s) => {
            const raw = s && s.art && s.art.emoji;
            if (raw == null) return null;
            const text = String(raw);
            if (!text) return null;
            let graphemes = null;
            try {
                if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
                    graphemes = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment);
                }
            } catch { graphemes = null; }
            if (!graphemes) graphemes = [...text];
            const out = [];
            let points = 0;
            for (const g of graphemes) {
                const n = [...g].length;
                if (out.length >= 8 || points + n > 64) break;
                out.push(g);
                points += n;
            }
            return out.length ? out.join('') : null;
        };
        const tileOf = (s) => ({
            name: clip(String(s.name || 'Item'), 60),
            rarity: RARITY[s.rarity] ? s.rarity : 'common',
            kind: clip(String(s.kind_name || ''), 40),
            image: art(s),
            emoji: emojiArt(s),
            url: httpsOnly(s.url),
        });
        const tiles = [...worn.map(tileOf), ...extra.map(tileOf)].slice(0, 24);
        const rest = n === null ? 0 : Math.max(0, n - tiles.length);
        return {
            title,
            subtitle: [items, since].filter(Boolean).join(' · ') || 'Profile on OpenVibe',
            image: httpsOnly(p.avatar_url),
            chips: [items, since ? `since ${String(p.member_since).slice(0, 4)}` : null].filter(Boolean),
            tiles,
            more: rest > 0 ? { count: rest, plus: !!(p.items && p.items.more), url: httpsOnly(p.inventory_url) || null } : null,
            items: [],
        };
    },
    async x(l) {
        // No free API: the card links out; the page offers X's own embed on click.
        return { title: `@${l.handle}`, subtitle: 'Posts on X', image: null, items: [], embed: l.handle ? `/embed/x-timeline?h=${encodeURIComponent(l.handle)}` : null };
    },
};

/** A preview for one cleaned link (server/social/links.js cleanLink). Never throws: failures give { error }. */
async function preview(l) {
    const key = l.url;
    // OpenVibe profile previews are never cached (review #1624 (2)): Network's route is no-store
    // because visibility can flip at any moment — a newly private profile's inventory must stop
    // showing at once, not after ten cached minutes.
    const cacheable = l.kind !== 'openvibe';
    const hit = cacheable ? cache.get(key) : null;
    if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
    let value;
    try {
        const fn = ADAPTERS[l.kind] || (async (x) => await openGraph(x.url));
        const needsHandle = ['bluesky', 'github', 'twitch', 'kick', 'mastodon', 'x', 'openvibe'].includes(l.kind);
        value = needsHandle && !l.handle ? await openGraph(l.url) : await fn(l);
        value = { kind: l.kind, url: l.url, items: [], ...value };
        if (cacheable) remember(key, value, TTL);
    } catch (err) {
        // Platform APIs refuse sometimes: fall back to the page's own metadata, else a bare link.
        try { value = { kind: l.kind, url: l.url, items: [], ...(await openGraph(l.url)) }; if (cacheable) remember(key, value, TTL); } catch {
            value = { kind: l.kind, url: l.url, items: [], error: err instanceof egress.EgressDenied ? 'not allowed' : 'unavailable' };
            if (cacheable) remember(key, value, ERROR_TTL);
        }
    }
    return value;
}

function remember(key, value, ttl) {
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
    cache.set(key, { at: Date.now(), ttl, value });
}


/**
 * The Kick card's picture when Kick itself has none (M3-1220-A): Kick answers a restream it has not snapshotted with
 * `livestream.thumbnail: null`, so a card can say LIVE with only the bio. The fallback is the live frame of the
 * OpenVibe stream PROVEN to be outputting to this very Kick channel right now, never just any live stream of theirs.
 *
 * `rows` is one read (routes.js KICK_COVER_SQL): each live stream of the owner joined to each enabled Kick destination
 * of that stream's own slot (a destination of another slot, or of no slot when the stream has one, never joins).
 * `sessions` is the restream manager's map, read after that read with no await in between (review round 3, 12-21),
 * so a stop, an edit or a reassignment that landed while the database answered is seen. A row proves output only when
 *   1. the manager's CURRENT session for exactly that stream and destination (`<stream id>:<destination id>`) is
 *      live-acked, and its snapshot - the output actually running - is that destination as the row stands now:
 *      same owner, same channel, same server and key (an edited, re-keyed or reassigned destination proves nothing
 *      until its session restarts on the new row), and the channel is this card's channel;
 *   2. the stream passes the gate the live cards use: owner not banned, channel not force-nsfw, stream and slot not
 *      nsfw, no chosen 18+/nudity label (suggestions never gate), an agent stream only when public and uncurtained,
 *      and anyone may see its pictures: not unlisted, not an agent slot's without a public agent row;
 *   3. its picture is its own local live capture. The URL carries `?live=1`, which the thumbnail route answers only
 *      with the stream's current live frame while it is live: never a recording's or the owner's picture
 *      (media-proxy/thumbnails.js), so an ended stream's cover goes away instead of turning into an archive.
 * OpenRestream's per-destination viewer rows name a platform, never the channel or destination they feed (its
 * GET /streams/:id/destination-viewers answers {platform, viewers, at}), so they prove nothing here and are not read.
 * Anything missing or malformed gives null, and the card still renders live without a picture.
 */
function kickUrlKey(u) {
    try {
        const x = new URL(String(u || ''));
        return `${x.protocol.toLowerCase()}//${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, '')}`;
    } catch { return ''; }
}
function sensitiveChosen(raw) {
    try {
        const { labelsOf } = require('../labels');
        const chosen = labelsOf({ content_labels: raw }).labels;
        return chosen.includes('18+') || chosen.includes('nudity');
    } catch { return false; }
}
const same = (a, b) => a != null && b != null && String(a) === String(b);
const keyDigest = (k) => (k ? require('crypto').createHash('sha256').update(String(k), 'utf8').digest('hex') : null);
function kickFallbackThumbnail({ url, rows, sessions } = {}) {
    const want = kickUrlKey(url);
    if (!want || !sessions || typeof sessions.get !== 'function') return null;
    for (const r of rows || []) {
        if (!r || !Number(r.is_live) || r.dest_id == null) continue;
        // Rule 1: the current, live-acked session of this stream to this destination, running this row as it is now.
        if (!Number(r.dest_enabled) || String(r.dest_platform || '').toLowerCase() !== 'kick' || !same(r.dest_user_id, r.user_id)) continue;
        if (kickUrlKey(r.dest_channel_url) !== want) continue;
        const sess = sessions.get(`${Number(r.id)}:${Number(r.dest_id)}`);
        if (!sess || sess.status !== 'live' || !same(sess.streamId, r.id) || !same(sess.destId, r.dest_id)) continue;
        const snap = sess.destination;
        if (!snap || String(snap.platform || '').toLowerCase() !== 'kick' || !same(snap.id, r.dest_id) || !same(snap.user_id, r.user_id)) continue;
        if (kickUrlKey(snap.channel_url) !== want || !same(snap.server_url, r.dest_server_url) || !same(keyDigest(snap.stream_key), r.dest_key_sha256)) continue;
        // Rule 2: bans, channel force-nsfw, nsfw stream/slot, chosen 18+/nudity, agent visibility.
        if (Number(r.owner_banned) || Number(r.channel_force_nsfw)) continue;
        if (Number(r.is_nsfw) || Number(r.managed_nsfw)) continue;
        if (r.agent_visibility != null && (r.agent_visibility !== 'public' || Number(r.agent_curtain_up))) continue;
        // Who may see its pictures (media-proxy/thumbnails.js pictureAccess): this card is public, so an unlisted stream
        // (its slot's switch, or kept when the slot went) and an agent slot's stream without a public agent row (no row
        // reads as private) show no cover, not even to their streamer, and their number never reaches the page.
        if (r.unlisted == null || Number(r.unlisted)) continue;
        if (r.slot_kind === 'agent' && r.agent_visibility !== 'public') continue;
        if (sensitiveChosen(r.content_labels) || sensitiveChosen(r.managed_labels)) continue;
        // Rule 3: its own local live capture only.
        const thumb = String(r.thumbnail_url || '');
        const tm = /^\/api\/thumbnails\/stream-(\d+)-\d+\.jpg$/.exec(thumb);
        if (!tm || Number(tm[1]) !== Number(r.id)) continue;
        return `${thumb}?live=1`;
    }
    return null;
}

module.exports = { preview, openGraph, ADAPTERS, _cache: cache, forPage, kickFallbackThumbnail, kickUrlKey };
