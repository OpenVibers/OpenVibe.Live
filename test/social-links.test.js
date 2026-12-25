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
            if (name === 'Goosely') return { ok: true, json: async () => ({ profile: { username: 'Goosely', display_name: 'Goosely', avatar_url: 'https://openvibe.network/avatar/Goosely?s=160', private: false, member_since: '2025-03-14', items: { count: 12, more: false }, showcase: [{ instance_id: 'inv_1', definition_id: 'itd_1', name: 'Void Crown', rarity: 'legendary', kind_name: 'Hat', art: { emoji: '🕳️' }, url: 'https://inventory.openvibe.network/items/itd_1' }], collection: [{ instance_id: 'inv_1', definition_id: 'itd_1', name: 'Void Crown', rarity: 'legendary', kind_name: 'Hat', art: { emoji: '🕳️' }, url: 'https://inventory.openvibe.network/items/itd_1' }, { instance_id: 'inv_2', definition_id: 'itd_2', name: 'Sparkle Dust', rarity: 'common', kind_name: 'Particle', art: { emoji: '✨' }, url: 'https://inventory.openvibe.network/items/itd_2' }] } }) };
            if (name === 'quiet') return { ok: true, json: async () => ({ profile: { username: 'quiet', display_name: 'Quiet', avatar_url: 'https://openvibe.network/avatar/quiet?s=160', private: true } }) };
            if (name === 'copies') return { ok: true, json: async () => ({ profile: { username: 'copies', display_name: 'Copies', private: false, items: { count: 400, more: true }, showcase: [{ instance_id: 'inv_10', definition_id: 'itd_10', name: 'Cap', rarity: 'common', kind_name: 'Hat', art: { media_id: 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV' }, url: 'https://inventory.openvibe.network/items/itd_10' }], collection: [{ instance_id: 'inv_10', definition_id: 'itd_10', name: 'Cap', rarity: 'common', kind_name: 'Hat', art: { media_id: 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV' }, url: 'https://inventory.openvibe.network/items/itd_10' }, { instance_id: 'inv_11', definition_id: 'itd_10', name: 'Cap', rarity: 'common', kind_name: 'Hat', art: { media_id: 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV' }, url: 'https://inventory.openvibe.network/items/itd_10' }, { instance_id: 'inv_11', definition_id: 'itd_10', name: 'Cap', rarity: 'common', kind_name: 'Hat', art: { media_id: 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV' }, url: 'https://inventory.openvibe.network/items/itd_10' }, { instance_id: 'inv_12', definition_id: 'itd_12', name: 'Scarf', rarity: 'rare', kind_name: 'Neck', art: { emoji: '🧣' }, url: 'https://inventory.openvibe.network/items/itd_12' }] } }) };
            if (name === 'legacy') return { ok: true, json: async () => ({ profile: { username: 'legacy', display_name: 'Legacy', private: false, items: { count: 2, more: false }, showcase: [{ definition_id: 'itd_20', name: 'Old Hat', rarity: 'common', kind_name: 'Hat', art: { emoji: '🎩' }, url: 'https://inventory.openvibe.network/items/itd_20' }], collection: [{ definition_id: 'itd_20', name: 'Old Hat', rarity: 'common', kind_name: 'Hat', art: { emoji: '🎩' }, url: 'https://inventory.openvibe.network/items/itd_20' }, { definition_id: 'itd_21', name: 'Old Scarf', rarity: 'common', kind_name: 'Neck', art: { emoji: '🧣' }, url: 'https://inventory.openvibe.network/items/itd_21' }] } }) };
            if (name === 'composite') return { ok: true, json: async () => ({ profile: { username: 'composite', display_name: 'Composite', private: false, items: { count: 3, more: false }, showcase: [{ instance_id: 'inv_30', definition_id: 'itd_30', name: 'Family Heart', rarity: 'legendary', kind_name: 'Emote', art: { emoji: '👩🏽‍❤️‍💋‍👩🏾' }, url: 'https://inventory.openvibe.network/items/itd_30' }], collection: [{ instance_id: 'inv_31', definition_id: 'itd_31', name: 'Flag', rarity: 'rare', kind_name: 'Emote', art: { emoji: '🏳️‍🌈' }, url: 'https://inventory.openvibe.network/items/itd_31' }] } }) };
            return { ok: false, status: 404, json: async () => ({}) };
        };
        try {
            const p = await pv(cleanLink({ kind: 'openvibe', handle: 'Goosely' }));
            assert.ok(seen[0].endsWith('/api/v1/profiles/Goosely') && seen[0].startsWith('http://127.0.0.1:4000'), 'loopback Network, fixed path');
            assert.deepStrictEqual([p.title, p.subtitle, p.image], ['Goosely', '12 items · on OpenVibe since 2025', 'https://openvibe.network/avatar/Goosely?s=160']);
            // What they wear as tiles, not sentences (12-15, the owner: "use inventory style grid and item icons and
            // tooltips"): name, rarity and kind for the frame and the tooltip; the counts as chips; the rest one tile away.
            assert.deepStrictEqual(p.items, [], 'no "Wearing …" sentences');
            assert.deepStrictEqual(p.tiles, [{ name: 'Void Crown', rarity: 'legendary', kind: 'Hat', image: null, emoji: '🕳️', url: 'https://inventory.openvibe.network/items/itd_1' }, { name: 'Sparkle Dust', rarity: 'common', kind: 'Particle', image: null, emoji: '✨', url: 'https://inventory.openvibe.network/items/itd_2' }], 'worn first, then owned decor (12-20), deduped by instance, emoji art preserved');
            assert.deepStrictEqual(p.chips, ['12 items', 'since 2025']);
            assert.deepStrictEqual(p.more, { count: 10, plus: false, url: null }, 'ten more, and no inventory address in this profile');
            const q = await pv(cleanLink({ kind: 'openvibe', handle: 'quiet' }));
            assert.deepStrictEqual([q.title, q.subtitle, q.items], ['Quiet', 'Profile on OpenVibe', []]);
            // (review #1624 (1)) Distinct copies of one design survive; a repeated instance row
            // collapses; the capped remainder is a labelled lower bound, not an exact count.
            const copies = await pv(cleanLink({ kind: 'openvibe', handle: 'copies' }));
            assert.deepStrictEqual(copies.tiles.map((t) => [t.name, t.emoji]), [['Cap', null], ['Cap', null], ['Scarf', '🧣']], 'distinct copies show, repeated rows collapse, emoji-only art preserved');
            assert.deepStrictEqual(copies.more, { count: 397, plus: true, url: null }, 'a capped collection reports a lower bound');
            // Legacy rows without instance_id dedupe by definition.
            const legacy = await pv(cleanLink({ kind: 'openvibe', handle: 'legacy' }));
            assert.deepStrictEqual(legacy.tiles.map((t) => t.name), ['Old Hat', 'Old Scarf']);
            assert.strictEqual(legacy.more, null);
            // (review #1624 composite emoji) Whole grapheme clusters survive the tile cut, including ZWJ and
            // skin-tone sequences that are longer than 8 code points.
            const composite = await pv(cleanLink({ kind: 'openvibe', handle: 'composite' }));
            await check('composite-emoji-survives-render', async () => {
                assert.deepStrictEqual(composite.tiles.map((t) => t.emoji), ['👩🏽‍❤️‍💋‍👩🏾', '🏳️‍🌈']);
                assert.ok([...composite.tiles[0].emoji].length > 8, 'the composite glyph is longer than 8 code points and kept whole');
                const client = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'channel-socials.js'), 'utf8');
                assert.match(client, /<span class="ch-social-tile-emoji"[^>]*>\$\{escH\(t\.emoji\)\}<\/span>/, 'the client renders the whole escaped emoji value');
                assert.strictEqual(composite.tiles[0].emoji, '👩🏽‍❤️‍💋‍👩🏾');
            });
            // (review #1624 (2)) OpenVibe previews revalidate every time: no server cache.
            const fetched = seen.length;
            await pv(cleanLink({ kind: 'openvibe', handle: 'Goosely' }));
            assert.strictEqual(seen.length, fetched + 1, 'a profile going private stops showing at once');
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
    await check('kick live with no Kick thumbnail: the fallback needs the live session running this very destination, the full sensitive gate, a live-only own URL', async () => {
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
        const dest = { id: 3, user_id: 9, platform: 'kick', channel_url: 'https://kick.com/alex', server_url: 'rtmps://ingest.kick.example/app', stream_key: 'sk_test' };
        // One row of routes.js KICK_COVER_SQL: a live stream joined to an enabled Kick destination of its own slot.
        const row = (o = {}) => ({ id: 7, user_id: 9, managed_stream_id: 1, is_live: 1, is_nsfw: 0, managed_nsfw: 0, content_labels: null, managed_labels: null, owner_banned: 0, channel_force_nsfw: 0, unlisted: false, slot_kind: 'normal', agent_visibility: null, agent_curtain_up: 0, thumbnail_url: '/api/thumbnails/stream-7-123.jpg',
            dest_id: 3, dest_platform: 'kick', dest_enabled: 1, dest_user_id: 9, dest_channel_url: dest.channel_url, dest_server_url: dest.server_url, dest_key_sha256: require('crypto').createHash('sha256').update(dest.stream_key).digest('hex'), ...o });
        const sessions = (o = {}, snap = {}) => new Map([['7:3', { key: '7:3', streamId: 7, destId: 3, status: 'live', destination: { ...dest, ...snap }, ...o }]]);
        const url = 'https://kick.com/alex';
        const fb = (rows, s = sessions(), u = url) => kickFallbackThumbnail({ url: u, rows, sessions: s });
        const COVER = '/api/thumbnails/stream-7-123.jpg?live=1';
        // Rule 1: the current live session of this stream to this destination, running the row as it stands.
        assert.strictEqual(fb([row()]), COVER, 'live session of this stream to this destination: its own frame, live-only');
        assert.strictEqual(fb([row({ dest_channel_url: 'https://kick.com/alex/' })], sessions({}, { channel_url: 'https://kick.com/alex/' })), COVER, 'trailing slash is the same channel');
        assert.strictEqual(fb([row()], new Map()), null, 'unstarted, failed or stopped: no session, no cover');
        assert.strictEqual(fb([row()], sessions({ status: 'starting' })), null, 'not yet live-acked');
        assert.strictEqual(fb([row()], sessions({ streamId: 8 })), null, 'a session that is not this stream\'s');
        assert.strictEqual(fb([row()], sessions({}, { stream_key: 'sk_old' })), null, 're-keyed since the session started');
        assert.strictEqual(fb([row()], sessions({}, { server_url: 'rtmps://elsewhere.example/app' })), null, 'another server since the session started');
        assert.strictEqual(fb([row()], sessions({}, { channel_url: 'https://kick.com/other' })), null, 'the session runs another channel');
        assert.strictEqual(fb([row()], sessions({}, { user_id: 3 })), null, 'a session for someone else');
        assert.strictEqual(fb([row({ dest_channel_url: 'https://kick.com/other' })], sessions({}, { channel_url: 'https://kick.com/other' })), null, 'output to another Kick channel than the card\'s');
        assert.strictEqual(fb([row({ dest_enabled: 0 })]), null, 'disabled destination');
        assert.strictEqual(fb([row({ dest_id: null })]), null, 'no destination of its slot joined');
        assert.strictEqual(fb([row({ is_live: 0 })]), null, 'offline stream');
        assert.strictEqual(fb([row({ id: 8, thumbnail_url: '/api/thumbnails/stream-8-9.jpg' }), row()]), COVER, 'the stream the session actually carries wins, whichever row comes first');
        // Rule 2: the full live-card gate.
        assert.strictEqual(fb([row({ owner_banned: 1 })]), null, 'banned owner');
        assert.strictEqual(fb([row({ channel_force_nsfw: 1 })]), null, 'channel force-nsfw');
        assert.strictEqual(fb([row({ is_nsfw: 1 })]), null, 'nsfw stream');
        assert.strictEqual(fb([row({ managed_nsfw: 1 })]), null, 'nsfw slot');
        assert.strictEqual(fb([row({ content_labels: '{"labels":["18+"]}' })]), null, 'chosen 18+');
        assert.strictEqual(fb([row({ managed_labels: { labels: ['nudity'] } })]), null, 'chosen nudity on the slot');
        assert.strictEqual(fb([row({ content_labels: '{"labels":[],"suggested":["18+","nudity"]}' })]), COVER, 'merely suggested labels never gate');
        assert.strictEqual(fb([row({ agent_visibility: 'private' })]), null, 'private agent stream');
        assert.strictEqual(fb([row({ agent_visibility: 'unlisted' })]), null, 'unlisted agent stream');
        assert.strictEqual(fb([row({ agent_visibility: 'public', agent_curtain_up: 1 })]), null, 'curtained agent stream');
        assert.strictEqual(fb([row({ agent_visibility: 'public' })]), COVER, 'a public agent stream may show its cover');
        // Main's picture rule (#1931): a stream whose pictures only its streamer and staff may see gives a public card none.
        assert.strictEqual(fb([row({ unlisted: true })]), null, 'unlisted slot (or a session kept unlisted)');
        assert.strictEqual(fb([row({ unlisted: undefined })]), null, 'unknown listing: no cover');
        assert.strictEqual(fb([row({ slot_kind: 'agent' })]), null, 'agent slot with no agent row reads as private');
        assert.strictEqual(fb([row({ slot_kind: 'agent', agent_visibility: 'public' })]), COVER, 'agent slot, public row: cover');
        // Rule 3: missing or malformed picture -> no picture at all.
        assert.strictEqual(fb([row({ thumbnail_url: null })]), null);
        assert.strictEqual(fb([row({ thumbnail_url: 'https://evil.example/x.jpg' })]), null, 'never an arbitrary URL');
        assert.strictEqual(fb([row({ thumbnail_url: '/api/thumbnails/stream-8-123.jpg' })]), null, 'not this stream capture');
        assert.strictEqual(fb([]), null);
        assert.strictEqual(fb([row()], sessions(), ''), null);
        assert.strictEqual(fb([row()], null), null, 'no session map readable');
        // forPage must not see our own path (the route applies the cover after it; test/social-kick-cover.test.js runs the route).
        assert.strictEqual(fp({ live: { live: true, thumbnail: '/api/thumbnails/stream-7-123.jpg' } }).live.thumbnail, null, 'forPage must not see our own thumbnail');
    });
    console.log(`social-links: ${passed} checks passed`);
})().catch((err) => { console.error(err); process.exit(1); });
