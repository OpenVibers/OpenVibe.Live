'use strict';
/**
 * Channel social links (server/social/): validation of saved links, the merge with connected restream platforms,
 * and the preview adapters (Bluesky posts, Twitch live status, OpenGraph fallback, bare link on failure), with the
 * egress fetch stubbed. Also: previews never take a URL from the request (only a channel's own links).
 */
const assert = require('assert');
const egress = require('../server/net/egress');
const { cleanSocialLinks, cleanLink, channelSocialLinks } = require('../server/social/links');

let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`  ✓ ${name}`); }

(async () => {
    await check('links: handles and URLs become canonical https links; wrong hosts, http-only tricks and junk are refused', async () => {
        assert.deepStrictEqual(cleanLink({ kind: 'x', handle: '@OpenVibe' }), { kind: 'x', url: 'https://x.com/OpenVibe', handle: 'OpenVibe', label: '', preview: true });
        assert.strictEqual(cleanLink({ kind: 'twitch', url: 'https://www.twitch.tv/goosely/' }).handle, 'goosely');
        assert.strictEqual(cleanLink({ kind: 'custom', url: 'https://twitter.com/someone' }).kind, 'x', 'a pasted URL finds its platform');
        assert.strictEqual(cleanLink({ kind: 'bluesky', handle: 'alice.bsky.social' }).url, 'https://bsky.app/profile/alice.bsky.social');
        assert.strictEqual(cleanLink({ kind: 'twitch', url: 'https://evil.example/twitch' }), null, 'a platform link must point at the platform');
        assert.strictEqual(cleanLink({ kind: 'custom', url: 'javascript:alert(1)' }), null);
        assert.strictEqual(cleanLink({ kind: 'custom', url: 'https://user:pw@example.com/' }), null);
        assert.strictEqual(cleanLink({ kind: 'website', url: 'example.com/shop' }).url, 'https://example.com/shop');
        assert.strictEqual(cleanLink({ kind: 'custom', url: 'http://example.com' }).url, 'https://example.com', 'upgraded to https');
        const stored = JSON.parse(cleanSocialLinks({ links: [{ kind: 'x', handle: 'a' }, { kind: 'x', url: 'https://x.com/a' }, { kind: 'custom', url: 'nope' }], hidden_auto: ['twitch', 'root'] }));
        assert.strictEqual(stored.links.length, 1, 'duplicates and invalid links dropped');
        assert.deepStrictEqual(stored.hidden_auto, ['twitch']);
        assert.strictEqual(cleanSocialLinks('not a list'), null);
    });

    await check('merge: saved links first, then connected Twitch/YouTube/Kick not already listed and not hidden; editors see what is missing', async () => {
        const db = {
            all(sql) {
                if (/platform_connections/.test(sql)) return [{ platform: 'twitch', platform_username: 'goosely', channel_url: 'https://www.twitch.tv/goosely' }, { platform: 'kick', platform_username: 'goosely', channel_url: null }];
                if (/restream_destinations/.test(sql)) return [{ platform: 'twitch' }, { platform: 'youtube' }];
                return [];
            },
        };
        const channel = { user_id: 1, social_links: cleanSocialLinks({ links: [{ kind: 'x', handle: 'goosely' }], hidden_auto: ['kick'] }) };
        const viewer = await channelSocialLinks(channel, db);
        assert.deepStrictEqual(viewer.links.map((l) => [l.kind, !!l.auto]), [['x', false], ['twitch', true]]);
        assert.ok(viewer.links[0].icon && viewer.links[0].color);
        assert.strictEqual(viewer.connected, undefined, 'viewers get no editor data');
        const owner = await channelSocialLinks(channel, db, { owner: true });
        assert.deepStrictEqual(owner.restreams_without_link, ['youtube']);
        assert.deepStrictEqual(owner.connected.map((c) => [c.kind, c.hidden]), [['twitch', false], ['kick', true]]);
    });

    await check('the OpenVibe profile: every channel shows openvibe.network/@username after its other links, unless listed or hidden', async () => {
        const db = { all: () => [] };
        const shown = await channelSocialLinks({ user_id: 1, username: 'Goosely', social_links: cleanSocialLinks({ links: [{ kind: 'x', handle: 'goosely' }] }) }, db, { owner: true });
        assert.deepStrictEqual(shown.links.map((l) => [l.kind, l.url, !!l.auto]), [['x', 'https://x.com/goosely', false], ['openvibe', 'https://openvibe.network/@Goosely', true]]);
        assert.deepStrictEqual(shown.connected.map((c) => [c.kind, c.hidden]), [['openvibe', false]], 'the editor can hide it');
        const hidden = await channelSocialLinks({ user_id: 1, username: 'Goosely', social_links: cleanSocialLinks({ links: [], hidden_auto: ['openvibe'] }) }, db);
        assert.deepStrictEqual(hidden.links, []);
        const listed = await channelSocialLinks({ user_id: 1, username: 'Goosely', social_links: cleanSocialLinks({ links: [{ kind: 'custom', url: 'https://openvibe.network/@Goosely' }] }) }, db);
        assert.deepStrictEqual(listed.links.map((l) => [l.kind, !!l.auto]), [['openvibe', false]], 'listed by hand: once');
        assert.strictEqual(cleanLink({ kind: 'openvibe', url: 'https://evil.example/@x' }), null);
    });

    await check('the OpenVibe profile preview: the Network\'s profile API, the picture, item count and what they wear; a private one says so', async () => {
        const { preview: pv } = require('../server/social/preview');
        const realFetch = global.fetch;
        const seen = [];
        global.fetch = async (url) => {
            seen.push(String(url));
            const name = decodeURIComponent(String(url).split('/').pop());
            if (name === 'Goosely') return { ok: true, json: async () => ({ profile: { username: 'Goosely', display_name: 'Goosely', avatar_url: 'https://openvibe.network/avatar/Goosely?s=160', private: false, member_since: '2025-03-14', items: { count: 12, more: false }, showcase: [{ name: 'Void Crown', rarity: 'legendary', kind_name: 'Hat', art: { emoji: '🕳️' }, url: 'https://inventory.openvibe.network/items/itd_1' }] } }) };
            if (name === 'quiet') return { ok: true, json: async () => ({ profile: { username: 'quiet', display_name: 'Quiet', avatar_url: 'https://openvibe.network/avatar/quiet?s=160', private: true } }) };
            return { ok: false, status: 404, json: async () => ({}) };
        };
        try {
            const p = await pv(cleanLink({ kind: 'openvibe', handle: 'Goosely' }));
            assert.ok(seen[0].endsWith('/api/v1/profiles/Goosely') && seen[0].startsWith('http://127.0.0.1:4000'), 'loopback Network, fixed path');
            assert.deepStrictEqual([p.title, p.subtitle, p.image], ['Goosely', '12 items · on OpenVibe since 2025', 'https://openvibe.network/avatar/Goosely?s=160']);
            // What they wear as tiles, not sentences (12-15, the owner: "use inventory style grid and item icons and
            // tooltips"): name, rarity and kind for the frame and the tooltip; the counts as chips; the rest one tile away.
            assert.deepStrictEqual(p.items, [], 'no "Wearing …" sentences');
            assert.deepStrictEqual(p.tiles, [{ name: 'Void Crown', rarity: 'legendary', kind: 'Hat', image: null, url: 'https://inventory.openvibe.network/items/itd_1' }]);
            assert.deepStrictEqual(p.chips, ['12 items', 'since 2025']);
            assert.deepStrictEqual(p.more, { count: 11, url: null }, 'eleven more, and no inventory address in this profile');
            const q = await pv(cleanLink({ kind: 'openvibe', handle: 'quiet' }));
            assert.deepStrictEqual([q.title, q.subtitle, q.items], ['Quiet', 'Profile on OpenVibe', []]);
        } finally { global.fetch = realFetch; }
    });

    const { preview, _cache } = require('../server/social/preview');
    const real = { fetchText: egress.fetchText, fetchBuffer: egress.fetchBuffer };
    const calls = [];
    egress.fetchText = async (url) => {
        calls.push(url);
        if (url.includes('getProfile')) return { status: 200, url, headers: {}, text: JSON.stringify({ handle: 'alice.bsky.social', displayName: 'Alice', followersCount: 1200, postsCount: 30, avatar: 'https://cdn.bsky.app/a.jpg' }) };
        if (url.includes('getAuthorFeed')) return { status: 200, url, headers: {}, text: JSON.stringify({ feed: [{ post: { uri: 'at://did/app.bsky.feed.post/3k1', indexedAt: '2026-09-28T10:00:00Z', record: { text: 'Going live at 8 &lt;3' } } }] }) };
        if (url.includes('twitch.tv')) return { status: 200, url, headers: {}, text: '<meta property="og:title" content="goosely - Twitch"><meta property="og:image" content="https://static.twitch.tv/x.png">' };
        if (url.includes('shop.example')) return { status: 200, url, headers: {}, text: '<title>My shop</title><meta name="description" content="Stickers &amp; shirts">' };
        return { status: 503, url, headers: {}, text: '' };
    };
    egress.fetchBuffer = async (url) => ({ status: 200, url: url.includes('goosely') ? url : 'https://static-cdn.jtvnw.net/ttv-static/404_preview-440x248.jpg', headers: {}, body: Buffer.alloc(0) });
    try {
        await check('previews: Bluesky profile and latest posts; Twitch live from the preview image; OpenGraph for a custom link', async () => {
            const b = await preview(cleanLink({ kind: 'bluesky', handle: 'alice.bsky.social' }));
            assert.strictEqual(b.title, 'Alice');
            assert.match(b.subtitle, /1,200 followers/);
            assert.deepStrictEqual(b.items.map((i) => [i.text, i.url]), [['Going live at 8 <3', 'https://bsky.app/profile/alice.bsky.social/post/3k1']]);
            const t = await preview(cleanLink({ kind: 'twitch', handle: 'goosely' }));
            assert.strictEqual(t.live.live, true);
            const off = await preview(cleanLink({ kind: 'twitch', handle: 'sleepy' }));
            assert.strictEqual(off.live.live, false, 'the placeholder image means offline');
            const c = await preview(cleanLink({ kind: 'custom', url: 'https://shop.example/' }));
            assert.deepStrictEqual([c.title, c.subtitle], ['My shop', 'Stickers & shirts']);
        });
        await check('previews: an unavailable platform falls back to its page, else a bare link; answers are cached', async () => {
            const n = calls.length;
            const g = await preview(cleanLink({ kind: 'github', handle: 'nobody' }));
            assert.strictEqual(g.error, 'unavailable');
            await preview(cleanLink({ kind: 'bluesky', handle: 'alice.bsky.social' }));
            assert.ok(calls.slice(n).every((u) => !u.includes('bsky')), 'the Bluesky preview came from the cache');
            assert.ok(_cache.size >= 4);
        });
    } finally { Object.assign(egress, real); }

    await check('the preview route addresses a channel\'s own link by position, never a URL from the request', async () => {
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'social', 'routes.js'), 'utf8');
        assert.ok(/\/preview\/:username\/:index/.test(src));
        assert.ok(!/req\.query\.url/.test(src));
    });
    await check('the page gets every preview picture through /api/img-proxy, never the platform\'s own CDN', async () => {
        const { forPage } = require('../server/social/preview');
        const avatar = 'https://static-cdn.jtvnw.net/user-default-pictures-uv/x-profile_image-300x300.png';
        const p = forPage({ title: 'goosely', image: avatar, live: { live: true, thumbnail: 'https://static-cdn.jtvnw.net/previews-ttv/live_user_goosely-440x248.jpg?t=1' }, items: [{ text: 'hi', image: 'https://cdn.bsky.app/img/a.jpg' }, { text: 'no picture' }] });
        assert.strictEqual(p.image, `/api/img-proxy?url=${encodeURIComponent(avatar)}`);
        assert.ok(p.live.thumbnail.startsWith('/api/img-proxy?url=https%3A%2F%2Fstatic-cdn.jtvnw.net'));
        assert.deepStrictEqual(p.items.map((i) => i.image && i.image.slice(0, 15)), ['/api/img-proxy?', null]);
        assert.strictEqual(forPage({ title: 'x', image: 'http://plain.example/a.png' }).image, null, 'never a plain-http picture');
        // OpenVibe's own avatar (a generated SVG, which the proxy refuses with 415) stays direct: its host is in img-src.
        assert.strictEqual(forPage({ title: 'iZoR_One', image: 'https://openvibe.network/avatar/iZoR_One?s=160' }).image, 'https://openvibe.network/avatar/iZoR_One?s=160');
        assert.strictEqual(forPage({ title: 'x', image: 'https://openvibe.network.evil.example/a.png' }).image.slice(0, 15), '/api/img-proxy?', 'only the exact hosts');
        assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'social', 'routes.js'), 'utf8'), /forPage\(p\)/);
    });
    await check('kick live with no Kick thumbnail: fallback binds to verified Kick output for that stream, under the full sensitive gate, own short URL', async () => {
        const { kickFallbackThumbnail, forPage: fp } = require('../server/social/preview');
        // Rule 3 at the adapter: Kick says live with a null thumbnail (a restream it has not snapshotted) - the card is still live.
        const realFetchText = egress.fetchText;
        egress.fetchText = async (url) => String(url).includes('kick.com/api/v2/channels/alex')
            ? { status: 200, url, headers: {}, text: JSON.stringify({ user: { username: 'alex', profile_pic: 'https://kick.example/a.jpg' }, followers_count: 10, livestream: { is_live: true, session_title: 'Hi there', viewer_count: 5, thumbnail: null } }) }
            : { status: 503, url, headers: {}, text: '' };
        try {
            const k = await preview(cleanLink({ kind: 'kick', handle: 'alex' }));
            assert.deepStrictEqual([k.live.live, k.live.title, k.live.viewers, k.live.thumbnail], [true, 'Hi there', 5, null], 'live without a picture until the fallback fills it');
        } finally { egress.fetchText = realFetchText; }
        const out = (o = {}) => ({ streamId: 7, userId: 9, url: 'https://kick.com/alex', ...o });
        const stream = (o = {}) => ({ id: 7, user_id: 9, managed_stream_id: null, is_live: 1, is_nsfw: 0, managed_nsfw: 0, content_labels: null, managed_labels: null, owner_banned: 0, channel_force_nsfw: 0, agent_visibility: null, agent_curtain_up: 0, thumbnail_url: '/api/thumbnails/stream-7-123.jpg', ...o });
        const url = 'https://kick.com/alex';
        const fb = (streams, outputs, u = url) => kickFallbackThumbnail({ url: u, streams, outputs });
        // Rule 1: verified output naming THIS stream to THIS channel - nothing weaker counts.
        assert.strictEqual(fb([stream()], [out()]), '/api/thumbnails/stream-7-123.jpg', 'verified local session output for this stream+channel');
        assert.strictEqual(fb([stream()], [out({ url: 'https://kick.com/alex/' })]), '/api/thumbnails/stream-7-123.jpg', 'trailing slash is the same channel');
        assert.strictEqual(fb([stream()], []), null, 'unstarted, failed or stopped: no live session, no cover');
        assert.strictEqual(fb([stream()], [out({ url: 'https://kick.com/other' })]), null, 'output to another Kick channel (edited destination binds by its snapshot, not the row)');
        assert.strictEqual(fb([stream()], [out({ streamId: 8 })]), null, 'output verified for a different stream of the same owner (different slot live at once)');
        assert.strictEqual(fb([stream()], [out({ userId: 3 })]), null, 'output belonging to someone else');
        assert.strictEqual(fb([stream({ is_live: 0 })], [out()]), null, 'offline stream');
        assert.strictEqual(fb([stream(), stream({ id: 8, thumbnail_url: '/api/thumbnails/stream-8-9.jpg' })], [out({ streamId: 8 })]), '/api/thumbnails/stream-8-9.jpg', 'the stream the output actually carries wins, whichever row comes first');
        // Rule 2: the full live-card gate.
        assert.strictEqual(fb([stream({ owner_banned: 1 })], [out()]), null, 'banned owner');
        assert.strictEqual(fb([stream({ channel_force_nsfw: 1 })], [out()]), null, 'channel force-nsfw');
        assert.strictEqual(fb([stream({ is_nsfw: 1 })], [out()]), null, 'nsfw stream');
        assert.strictEqual(fb([stream({ managed_nsfw: 1 })], [out()]), null, 'nsfw slot');
        assert.strictEqual(fb([stream({ content_labels: '{"labels":["18+"]}' })], [out()]), null, 'chosen 18+');
        assert.strictEqual(fb([stream({ managed_labels: { labels: ['nudity'] } })], [out()]), null, 'chosen nudity on the slot');
        assert.strictEqual(fb([stream({ content_labels: '{"labels":[],"suggested":["18+","nudity"]}' })], [out()]), '/api/thumbnails/stream-7-123.jpg', 'merely suggested labels never gate');
        assert.strictEqual(fb([stream({ agent_visibility: 'private' })], [out()]), null, 'private agent stream');
        assert.strictEqual(fb([stream({ agent_visibility: 'unlisted' })], [out()]), null, 'unlisted agent stream');
        assert.strictEqual(fb([stream({ agent_visibility: 'public', agent_curtain_up: 1 })], [out()]), null, 'curtained agent stream');
        assert.strictEqual(fb([stream({ agent_visibility: 'public' })], [out()]), '/api/thumbnails/stream-7-123.jpg', 'a public agent stream may show its cover');
        // Rule 3: missing or malformed picture -> no picture at all.
        assert.strictEqual(fb([stream({ thumbnail_url: null })], [out()]), null);
        assert.strictEqual(fb([stream({ thumbnail_url: 'https://evil.example/x.jpg' })], [out()]), null, 'never an arbitrary URL');
        assert.strictEqual(fb([stream({ thumbnail_url: '/api/thumbnails/stream-8-123.jpg' })], [out()]), null, 'not this stream capture');
        assert.strictEqual(fb([], [out()]), null);
        assert.strictEqual(fb([stream()], [out()], ''), null);
        // Rule 4 + (3): forPage must not see our own path; the route applies verified outputs after it, short private cache; the client drops a dead cover image.
        assert.strictEqual(fp({ live: { live: true, thumbnail: '/api/thumbnails/stream-7-123.jpg' } }).live.thumbnail, null, 'forPage must not see our own thumbnail');
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'social', 'routes.js'), 'utf8');
        assert.ok(src.indexOf('const page = forPage(p)') < src.indexOf('kickFallbackThumbnail({ url'), 'fallback applied after forPage in the preview route');
        assert.ok(/sess\.status !== 'live'/.test(src), 'local proof is a live-acked session only');
        assert.ok(/kickUrlKey\(row\.channel_url\) !== kickUrlKey\(sess\.destination\.channel_url\)/.test(src), 'local proof needs snapshot and current row to agree (edited/re-keyed mid-session yields no cover)');
        assert.ok(/if \(!thumb\) \{\s*const extra = await openreOutputs\(streams, destRows\)/.test(src), 'a verified local cover is never delayed by OpenRestream viewer lookups');
        assert.ok(/destinationsForSlot/.test(src), 'OpenRestream-only output is proof too');
        assert.ok(/_atMs\(d\.at\)/.test(src), 'OpenRestream activity needs a sample strictly inside the broadcast');
        assert.ok(/const fresh = await db\.all\(streamSql/.test(src), 'output and visibility are rechecked after the awaited reads');
        const mgr = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'streaming', 'restream-manager.js'), 'utf8');
        assert.ok(/session\.destination = dest;/.test(mgr), 'restart refreshes the session snapshot to the output actually rebuilt');
        assert.ok(/fallbackApplied \? 'private, max-age=30'/.test(src), 'fallback answers skip the five-minute public cache');
        const draw = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'channel-socials.js'), 'utf8');
        assert.ok(/ch-social-livethumb img/.test(draw) && /addEventListener\('error'/.test(draw), 'a cover that fails to load is dropped, not left broken');
        assert.ok(/classList\.remove\('ch-social-livethumb'\)/.test(draw), 'the failed tile collapses instead of sitting empty (title and counts stay)');
    });
    console.log(`social-links: ${passed} checks passed`);
})().catch((err) => { console.error(err); process.exit(1); });
