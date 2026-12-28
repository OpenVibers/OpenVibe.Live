'use strict';
// Every page Live sends says which site it belongs to and that the site is part of OpenVibe, and names a feed; a docs
// page carries its own structured data (the owner, 12-27: "pages say what they belong to"). Read as a crawler with
// openvibe-shared/crawler-readability.
//   node test/pages-say-what-they-belong-to.test.js
const assert = require('assert');
const audit = require('openvibe-shared/crawler-readability');
const { _headBlock } = require('../server/seo/pages');
const { _renderPage } = require('../server/docs/routes');

const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

// A page that says nothing itself gets the site and the organization, and a feed.
const head = _headBlock({ title: 'A page', description: 'A page on OpenVibe.Live.', canonicalPath: '/docs', jsonLd: [] });
assert.match(head, /"@type":"Organization"/, 'the organization');
assert.match(head, /"@type":"WebSite"/, 'the site');
assert.match(head, /"@id":"https:\/\/openvibe\.network\/#org"/, 'the site belongs to OpenVibe');
assert.match(head, /rel="alternate" type="application\/rss\+xml"/, 'a feed is named');
// A channel names its own feed.
const channel = _headBlock({ title: 'Ada', description: 'Ada on OpenVibe.Live.', canonicalPath: '/@ada', channelUsername: 'ada', jsonLd: [] });
assert.match(channel, /https:\/\/openvibe\.live\/@ada\/feed\.xml/, "the channel's own feed");
// A page that says so itself is not given a second WebSite.
const own = _headBlock({ title: 'Home', description: 'Home.', canonicalPath: '/', jsonLd: [{ '@context': 'https://schema.org', '@type': 'WebSite', '@id': 'https://openvibe.live/#site', name: 'OpenVibe.Live', url: 'https://openvibe.live/', publisher: { '@id': 'https://openvibe.network/#org' } }] });
assert.strictEqual((own.match(/"@type":"WebSite"/g) || []).length, 1, 'never twice');
// A page kept out of the index names no feed.
const hidden = _headBlock({ title: 'Search', description: 'Search.', canonicalPath: '/search', robots: 'noindex,follow', jsonLd: [] });
assert.ok(!/rss\+xml/.test(hidden), 'no feed link on a noindex page');

// A docs page, read as a crawler: it says what it is, which site it is on and where it sits.
const html = _renderPage({ name: 'deploy', title: 'Deploying OpenVibe.Live', headings: [{ id: 'requirements', text: 'Requirements' }],
    html: '<h1>Deploying OpenVibe.Live</h1><p>How to run OpenVibe.Live on your own server, with the requirements it needs.</p><h2 id="requirements">Requirements</h2><p>Node 22 and PostgreSQL.</p>' });
const problems = audit.page(html, { url: 'https://openvibe.live/docs/deploy', type: 'doc' }).problems.map((p) => p.code);
for (const code of ['no-structured-data', 'no-website', 'no-organization', 'no-breadcrumbs', 'website-not-in-org', 'schema-not-on-page', 'no-feed-link']) {
    assert.ok(!problems.includes(code), 'the docs page is not missing ' + code + ' (found: ' + problems.join(', ') + ')');
}
console.log('pages say what they belong to: site, organization, feed and breadcrumbs on every page');
