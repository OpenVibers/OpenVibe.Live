'use strict';
// OpenVibe.Live — views wiring (Task 14, 12-16): live player, channel opens, card impressions and the public/real
// count shapes. Static checks in the style of Live's other tests, plus the shaping maths.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const { publicCounts, splitCounts, takeViews, viewTotal } = require('../server/media-proxy/views-shape');

// ── The view-count shape: public counts never carry real; only an owner gets views_real ──
const raw = { views: 12, peak_concurrent: 3, real: { people: 9, watched: 8, engaged: 4, completed: 2 }, extra: 1 };
assert.deepStrictEqual(publicCounts(raw), { views: 12, peak_concurrent: 3 }, 'public counts keep only views and peak');
assert.deepStrictEqual(splitCounts(raw, { owner: false }), { counts: { views: 12, peak_concurrent: 3 }, views_real: null });
assert.deepStrictEqual(splitCounts(raw, { owner: true }), { counts: { views: 12, peak_concurrent: 3 }, views_real: { people: 9, watched: 8, engaged: 4, completed: 2 } });
const pub = takeViews({ id: 1, counts: raw, views_real: { people: 99 } }, { owner: false });
assert.deepStrictEqual(pub.counts, { views: 12, peak_concurrent: 3 });
assert.ok(!('views_real' in pub), 'a public row never carries views_real');
assert.ok(!('real' in pub.counts), 'a public row never carries counts.real');
const own = takeViews({ id: 2, counts: raw }, { owner: true });
assert.deepStrictEqual(own.views_real, { people: 9, watched: 8, engaged: 4, completed: 2 });
assert.deepStrictEqual(own.counts, { views: 12, peak_concurrent: 3 });
// ── Named crawlers (12-16): Media's counts.real.bots ride through views_real for the owner only ──
const rawBots = { views: 30, real: { watched: 5, bot_views: 6, bots: [{ agent: 'GPTBot', views: 4 }, { agent: 'Googlebot', views: 2 }] } };
assert.deepStrictEqual(splitCounts(rawBots, { owner: true }).views_real.bots, [{ agent: 'GPTBot', views: 4 }, { agent: 'Googlebot', views: 2 }], 'the owner sheet names each crawler and how often');
const pubBots = splitCounts(rawBots, { owner: false });
assert.strictEqual(pubBots.views_real, null, 'a stranger gets no views_real');
assert.ok(!('bots' in pubBots.counts) && !('real' in pubBots.counts), 'public counts name no crawler');
assert.strictEqual(viewTotal({ counts: { views: 42 }, view_count: 7 }), 42, 'counts.views is preferred');
assert.strictEqual(viewTotal({ view_count: 7 }), 7, 'view_count stays the fallback');
assert.strictEqual(viewTotal({}), 0);

// ── No explicit script tag: the pinned openvibe-shared (4.455.0) does not serve ov-views.js; the shared navbar
// (4.457.0) loads it by itself for a page with a [data-ov-view] element. ──
assert.ok(!read('server/web/assets.js').includes('ov-views.js'), 'assets.js names no ov-views.js');
assert.ok(!read('public/index.html').includes('/shared/ov-views.js'), 'index.html does not ask for a file the old pin lacks');

// ── Live player: guarded OpenVibeViews.player on #video-element, detached on destroyPlayer ──
const sp = read('public/js/stream-player.js');
assert.ok(sp.includes('window.OpenVibeViews') && sp.includes('api.player(facade, { service: \'live\', kind: \'stream\', id: streamId, live: true })'), 'the live player calls OpenVibeViews.player');
assert.ok(sp.includes("video.setAttribute('data-ov-view', `live:stream:${streamId}`)"), 'the player element carries the data-ov-view ref so the navbar loads ov-views.js');
assert.ok(sp.includes('_ovViewsRetry = setTimeout(attach, 150)'), 'the hook waits for the OpenVibeViews script to arrive');
assert.ok(sp.includes("destroyPlayer();\n    _ovViewsLivePlayer(stream);"), 'initPlayer attaches the view player');
assert.ok(sp.includes('_ovViewsStop();'), 'destroyPlayer stops it');
assert.ok(sp.includes('removeEventListener(type, fn, opts)'), 'the old stream\'s listeners are removed from the shared <video>');

// ── Channel page: one open per channel view, cards carry data-ov-view for VODs and clips ──
const ch = read('public/js/app-channel.js');
assert.ok(ch.includes("whenOpenVibeViews(function (ov)") && ch.includes("ov.open({ service: 'live', kind: 'channel', id: username })"), 'channel page opens one live channel view when OpenVibeViews has loaded');
assert.ok(ch.includes("ovViewAttr('vod', v.id)") && ch.includes("ovViewAttr('clip', cl.id)"), 'channel VOD and clip cards mark data-ov-view');
assert.ok(ch.includes("card.setAttribute('data-ov-view'"), 'AI clips cards mark data-ov-view');
assert.ok(ch.includes('ovViewsBadge(cardViews(cl))') && ch.includes('cardViews(item)') && ch.includes('cardViews(v)'), 'channel badges prefer counts.views');

// ── Home cards and the content feed ──
const home = read('public/js/app-home.js');
assert.ok(home.includes('ovViewAttr(it.kind, it.id)') && home.includes("ovViewAttr('vod', v.id)") && home.includes("ovViewAttr('clip', c.id)"), 'home VOD and clip cards mark data-ov-view');
assert.ok(home.includes('ovViewsBadge(cardViews(v))') && home.includes('ovViewsBadge(cardViews(c))'), 'home cards prefer counts.views');
const feed = read('public/js/content-feed.js');
assert.ok(feed.includes("'data-ov-view': `media:vod:${it.id}`") && feed.includes("'data-ov-view': `media:clip:${it.id}`"), 'content feed cards mark data-ov-view');
const app = read('public/js/app.js');
assert.ok(app.includes('function cardViews(it)') && app.includes('function ovViewAttr(kind, id)') && app.includes('function whenOpenVibeViews(fn, tries)'));

// ── Server list proxies: public counts only, owner views_real after the ownership check ──
const vods = read('server/media-proxy/vods.js');
assert.ok(vods.includes('delete q.real') && vods.includes('.map((v) => takeViews(v))'), 'the public VOD list strips real and shapes public counts');
assert.ok(vods.includes('real: 1') && vods.includes('takeViews(v, { owner: true })') && vods.includes('Number(req.user.id) === Number(vod.user_id)'), 'own VODs ask real=1 after the owner check');
const clips = read('server/media-proxy/clips.js');
assert.ok(clips.includes('delete q.real') && clips.includes('takeViews(c) &&') === false && clips.includes('.map((c) => takeViews(c))'), 'the public clip lists shape public counts and strip real');
assert.ok(clips.includes('real: 1') && clips.includes('takeViews(c, { owner: true })'), 'own clips ask real=1');
const streaming = read('server/streaming/routes.js');
assert.ok(streaming.includes('const ownerReal = isOwner ? { real: 1 } : {};') && streaming.includes('takeViews(row, { owner: !!isOwner })'), 'the channel answer shapes owner and public counts');
assert.ok(streaming.includes('...(isOwner ? { real: 1 } : {})') && streaming.includes('takeViews(c, { owner: !!isOwner })'), 'clips-taken does too');
assert.ok(read('server/content/feed.js').includes('views: viewTotal('), 'the content feed prefers counts.views');
const mc = read('server/media-client.js');
assert.ok(mc.includes('!${real ? \'&real=1\' : \'\'}`') === false);
assert.ok(mc.includes("${real ? '&real=1' : ''}") && mc.includes('...(real ? await _authHeader() : {})'), 'viewCounts asks real=1 with the service token only when told to');

console.log('Live views wiring: ok');
