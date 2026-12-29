'use strict';
// Every page Live sends says which site it belongs to and that the site is part of OpenVibe, and names a feed; a docs
// page carries its own structured data (the owner, 12-27: "pages say what they belong to"). Read as a crawler reads
// it: the page's JSON-LD, joined by its ids. Every page names the one same site (12-28 review: the docs page's
// WebPage pointed at "https://openvibe.live#site" beside its WebSite "https://openvibe.live/#site", and the home's
// WebSite had the id without the slash).
//   node test/pages-say-what-they-belong-to.test.js
const assert = require('assert');

const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const db = require('../server/db/database');
const media = require('../server/media-client');
const pastes = require('../server/pastes-client');
const lookups = require('../server/media-proxy/lookups');
const totals = require('../server/streaming/viewer-totals');
const pages = require('../server/seo/pages');
const { _headBlock } = pages;
const { _renderPage } = require('../server/docs/routes');

const SITE = 'https://openvibe.live/#site';
const ORG = 'https://openvibe.network/#org';

/** Every JSON-LD node on a page, each graph opened. */
function nodes(html) {
    const out = [];
    for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
        const data = JSON.parse(m[1]);
        for (const item of [].concat(data)) out.push(...(item['@graph'] || [item]));
    }
    return out;
}
const ofType = (list, type) => list.filter((n) => [].concat(n['@type']).includes(type));

/** What a crawler checks: an Organization, one WebSite published by it, every page part of that WebSite. */
function belongs(html, label) {
    const list = nodes(html);
    assert.ok(ofType(list, 'Organization').some((n) => n['@id'] === ORG), `${label}: the organization`);
    const sites = ofType(list, 'WebSite');
    assert.strictEqual(sites.length, 1, `${label}: one WebSite`);
    assert.strictEqual(sites[0]['@id'], SITE, `${label}: the site's id`);
    assert.strictEqual(sites[0].publisher && sites[0].publisher['@id'], ORG, `${label}: the site belongs to OpenVibe`);
    // Every page node says it is part of the site, not only those that already carry a link (12-28 review: the
    // channel's ProfilePage had none and the check above it never looked).
    for (const page of list.filter((n) => n.isPartOf || [].concat(n['@type']).some((t) => /Page$/.test(t)))) {
        assert.strictEqual(page.isPartOf && page.isPartOf['@id'], sites[0]['@id'], `${label}: ${page['@type']} ${page.url} is part of the WebSite on the page`);
    }
    return list;
}

(async () => {
    // A page that says nothing itself gets the site and the organization, and a feed.
    const head = _headBlock({ title: 'A page', description: 'A page on OpenVibe.Live.', canonicalPath: '/docs', jsonLd: [] });
    belongs(head, 'a plain page');
    assert.match(head, /rel="alternate" type="application\/rss\+xml"/, 'a feed is named');
    // A channel names its own feed.
    const channel = _headBlock({ title: 'Ada', description: 'Ada on OpenVibe.Live.', canonicalPath: '/@ada', channelUsername: 'ada', jsonLd: [] });
    assert.match(channel, /https:\/\/openvibe\.live\/@ada\/feed\.xml/, "the channel's own feed");
    // A page kept out of the index names no feed.
    const hidden = _headBlock({ title: 'Search', description: 'Search.', canonicalPath: '/search', robots: 'noindex,follow', jsonLd: [] });
    assert.ok(!/rss\+xml/.test(hidden), 'no feed link on a noindex page');

    // The pages that say which site they are part of name the site every other page names.
    for (const path of ['/chat', '/documentation', '/updates']) {
        const meta = await pages._pageMeta(path);
        const list = belongs(_headBlock(meta), path);
        assert.ok(list.some((n) => n.isPartOf), `${path} says it is part of the site`);
    }
    const rundown = require('../server/rundown/read');
    rundown.topic = async (slug) => ({ topic: { slug, title: 'Fridges', summary: 'Streamers on fridges.', streamers: 2 } });
    const topic = await pages._pageMeta('/rundown/t/fridges');
    assert.ok(belongs(_headBlock(topic), 'a Rundown topic').some((n) => n.isPartOf), 'a Rundown topic says it is part of the site');
    // The Rundown's front page and a list page are CollectionPages of the same site.
    rundown.home = async () => ({ trending: [], streams: [] });
    require('../server/rundown/browse').browse = async () => ({ takes: [], episodes: [] });
    require('../server/rundown/today').get = async () => null;
    const front = await pages._pageMeta('/rundown');
    assert.ok(ofType(belongs(_headBlock(front), 'The Rundown'), 'CollectionPage').length, 'The Rundown is a CollectionPage');
    media.listVods = async () => ({ vods: [{ id: 7, title: 'Build night', is_public: 1, visibility: 'public', status: 'ready', created_at: '2026-12-20T10:00:00Z' }] });
    pages._clearCache();
    const vods = await pages._pageMeta('/vods');
    assert.ok(ofType(belongs(_headBlock(vods), '/vods'), 'CollectionPage').length, '/vods is a CollectionPage');

    // channel-profile-site-reference: an ordinary channel's ProfilePage, dated by what it made, is part of the site.
    db.getChannelByUsername = async (u) => (u.toLowerCase() === 'ada' ? { id: 5, user_id: 5, username: 'ada', display_name: 'Ada', bio: 'I stream fridges.' } : null);
    db.getUserById = async (id) => (id === 5 ? { id: 5, username: 'ada', display_name: 'Ada', is_banned: 0 } : null);
    db.getChannelLiveStreams = async () => [];
    require('../server/media-proxy/hidden-streams').overviewShown = async () => null;
    require('../server/social/network-follows').followerCount = async () => 0;
    require('../server/social/links').channelSocialLinks = async () => ({ links: [] });
    lookups.userPastes = async () => ({ pastes: [] });
    media.listVods = async () => ({ vods: [{ id: 9, user_id: 5, title: 'Fridge night', is_public: 1, visibility: 'public', status: 'ready', created_at: '2026-12-21T10:00:00Z' }], total: 1 });
    media.listClips = async () => ({ clips: [], total: 0 });
    pages._clearCache();
    const ada = await pages._pageMeta('/@ada');
    const [profile] = ofType(belongs(_headBlock(ada), 'a channel'), 'ProfilePage');
    assert.ok(profile, 'the channel says it is a profile page');
    assert.strictEqual(profile.dateModified, '2026-12-21T10:00:00.000Z', 'dated by what it made');
    assert.strictEqual(profile.isPartOf && profile.isPartOf['@id'], SITE, 'the channel is part of the site');

    // The home says it is the site itself: its WebSite is the one every page names, and no second one is added.
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });
    pastes.listPastes = async () => ({ pastes: [] });
    db.getHomeStats = async () => ({ streamers: 0, liveNow: 0, viewersNow: 0 });
    db.getLiveStreams = async () => [];
    db.getUserById = async () => null;
    lookups.withArchiveStats = async (stats) => Object.assign(stats, { vods: 0, clips: 0, pastes: 0 });
    totals.liveTotal = async () => 0;
    pages._clearCache();
    const home = await pages._pageMeta('/');
    const homeSites = ofType(home.jsonLd, 'WebSite');
    assert.strictEqual(homeSites.length, 1, 'the home says it is the site');
    assert.strictEqual(homeSites[0]['@id'], SITE, "the home's WebSite is the site every page names");
    assert.strictEqual(homeSites[0].url, `${pages.baseUrl()}/`, "the site's address is the home's canonical");
    belongs(_headBlock(home), 'the home');

    // A docs page, read as a crawler: it says what it is, which site it is on, where it sits, and names a feed.
    const html = _renderPage({ name: 'deploy', title: 'Deploying OpenVibe.Live', headings: [{ id: 'requirements', text: 'Requirements' }],
        html: '<h1>Deploying OpenVibe.Live</h1><p>How to run OpenVibe.Live on your own server, with the requirements it needs.</p><h2 id="requirements">Requirements</h2><p>Node 22 and PostgreSQL.</p>' });
    const docs = belongs(html, 'a docs page');
    const [page] = ofType(docs, 'WebPage');
    assert.ok(page, 'the docs page says it is a page');
    assert.strictEqual(page.url, 'https://openvibe.live/docs/deploy', 'the page is its canonical');
    assert.strictEqual(page.isPartOf && page.isPartOf['@id'], SITE, 'the docs page is part of the site');
    const [crumbs] = ofType(docs, 'BreadcrumbList');
    assert.deepStrictEqual(crumbs.itemListElement.map((c) => c.item || c.url), ['https://openvibe.live/', 'https://openvibe.live/docs', 'https://openvibe.live/docs/deploy'], 'where it sits');
    assert.match(html, /<link rel="alternate" type="application\/rss\+xml"[^>]*href="https:\/\/openvibe\.live\/feed\.xml"/, 'the docs page names the site feed');
    assert.match(html, /<link rel="canonical" href="https:\/\/openvibe\.live\/docs\/deploy">/, 'its canonical');

    console.log('pages say what they belong to: one site, the organization, a feed and breadcrumbs on every page');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
