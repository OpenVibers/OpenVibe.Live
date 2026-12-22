'use strict';
// The home digest's avatars (server/home/digest.js): a picture from another platform comes through Live's image proxy,
// OpenVibe's own image hosts stay direct, anything not https is an initial (Codex's smoke of 12-09: the page's img-src
// refused lh3.googleusercontent.com and avatars.githubusercontent.com, so those people showed no picture).
//   node test/home-digest-avatars.test.js
const assert = require('assert');
const { render } = require('../server/home/digest');

const person = (username, avatar_url) => ({ username, display_name: username, avatar_url });
const html = render({
    since: new Date(Date.now() - 3600000).toISOString(),
    stats: { new_members: 4 }, changes: {},
    liveNow: [], streamed: [], topics: [], across: [],
    newPeople: [
        person('gina', 'https://lh3.googleusercontent.com/a/abc=s96-c'),
        person('gus', 'https://avatars.githubusercontent.com/u/123?v=4'),
        person('nia', 'https://openvibe.network/avatars/nia.svg'),
        person('old', 'http://example.com/old.png'),
        person('med', 'https://openvibe.media/o/med_01ABC'),
    ],
});
assert.ok(html.includes(`src="/api/img-proxy?url=${encodeURIComponent('https://lh3.googleusercontent.com/a/abc=s96-c')}"`), 'a Google avatar through the proxy');
assert.ok(html.includes(`src="/api/img-proxy?url=${encodeURIComponent('https://avatars.githubusercontent.com/u/123?v=4')}"`.replace(/&/g, '&amp;')) || html.includes('/api/img-proxy?url=https%3A%2F%2Favatars.githubusercontent.com'), 'a GitHub avatar through the proxy');
assert.ok(html.includes('src="https://openvibe.network/avatars/nia.svg"'), 'OpenVibe\'s own avatar direct');
assert.ok(!/src="https:\/\/(lh3\.googleusercontent|avatars\.githubusercontent)/.test(html), 'no other platform asked by the viewer\'s browser');
assert.ok(html.includes('src="https://openvibe.media/o/med_01ABC?w=64" data-full="https://openvibe.media/o/med_01ABC" onerror='), 'a Media picture at the size it is shown, the whole one when that does not come');
assert.ok(!html.includes('http://example.com'), 'a plain-http picture is never used');
assert.ok(html.includes('digest-avatar--initial">O<'), 'it falls back to the initial');
console.log('home-digest-avatars: another platform through the proxy, OpenVibe direct, http never');
