'use strict';
// Watched counts on the creator's own cards (Task 26, 12-16): `· N watched` on Live's own channel/dashboard cards
// from /api/v1/views/counts?real=1 through Live's media proxy with the person's own token — at most 12 refs a call,
// cached per person 60 s, and never for other people's cards. The helper lives in its own lazy file, loaded by the
// channel and dashboard features only (never the home page); its owner/visitor behaviour is exercised with a fake DOM/API.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const appJs = read('public/js/app.js');
const watchedJs = read('public/js/watched-cards.js');
const features = JSON.parse(read('public/features.json'));
const channel = read('public/js/app-channel.js');
const dash = read('public/js/dashboard.js');
const index = read('server/index.js');

// Static wiring: the helper is its own small lazy file, not part of core app.js.
assert.ok(!appJs.includes('OV_WATCHED_TTL_MS') && !appJs.includes('hydrateOwnWatched'), 'core app.js does not carry the watched helper');
assert.ok(watchedJs.includes('const OV_WATCHED_TTL_MS = 60000;'), 'watched counts cache 60 s');
assert.ok(watchedJs.includes('const OV_WATCHED_MAX_REFS = 12;'), 'at most 12 refs');
assert.ok(watchedJs.includes('/v1/views/counts?refs=${encodeURIComponent(JSON.stringify(refs))}&real=1'), 'person-token counts proxy path');
for (const [name, before] of [['channel', '/js/app-channel.js'], ['dashboard', '/js/dashboard.js']]) {
    const js = features.features[name].js;
    assert.ok(js.includes('/js/watched-cards.js'), `${name} loads watched-cards.js`);
    assert.ok(js.indexOf('/js/watched-cards.js') < js.indexOf(before), `watched-cards.js runs before ${before}`);
}
for (const [name, feat] of Object.entries(features.features)) {
    if (name === 'channel' || name === 'dashboard') continue;
    assert.ok(!(feat.js || []).includes('/js/watched-cards.js'), `${name} does not load watched-cards.js`);
}
assert.ok(index.includes("app.use('/api/v1/views', require('./media-proxy/view-counts').createViewCounts())"), 'the media proxy is mounted');
assert.ok(channel.includes("ownWatchedHTML('vod'"), 'channel VOD cards ask for watched');
assert.ok(channel.includes("ownWatchedHTML('clip'"), 'channel clip cards ask for watched');
assert.ok(channel.includes('hydrateOwnWatched('), 'channel cards hydrate watched');
assert.ok(dash.includes("ownWatchedHTML('vod', v, { own: true })"), 'dashboard VOD cards ask for watched');
assert.ok(dash.includes("ownWatchedHTML('clip', cl, { own: true })"), 'dashboard clip cards ask for watched');
assert.ok(dash.includes('hydrateOwnWatched('), 'dashboard cards hydrate watched');

// Run the client helper block with a fake owner/visitor.
const block = watchedJs + '\nmodule.exports = { isOwnMediaCard, ownWatchedHTML, hydrateOwnWatched, _ovWatchedCache };';
const apiCalls = [];
const sandbox = {
    currentUser: { id: 7, username: 'alice' },
    getStoredAuthToken: () => 'tok_alice',
    ovNumber: (n) => String(n),
    api: async (p) => {
        apiCalls.push(p);
        return { counts: { 'media:vod:1': { views: 12, real: { people: 2, watched: 4 } } } };
    },
    module: { exports: {} },
};
sandbox.exports = sandbox.module.exports;
vm.runInNewContext(block, sandbox);
const h = sandbox.module.exports;

(async () => {
    assert.ok(h.ownWatchedHTML('vod', { id: 1, user_id: 7 }), 'the owner\'s own card gets a watched placeholder');
    assert.strictEqual(h.ownWatchedHTML('vod', { id: 2, user_id: 8 }), '', 'another person\'s card gets none');
    assert.strictEqual(h.ownWatchedHTML('clip', { id: 2, username: 'bob' }), '', 'another clipper\'s clip gets none');
    assert.strictEqual(h.ownWatchedHTML('clip', { id: 3, username: 'alice' }), '<span class="ov-watched" data-ov-watched="clip:3"></span>');

    const node = { textContent: '', getAttribute: () => 'vod:1' };
    const scope = { querySelectorAll: () => [node] };
    await h.hydrateOwnWatched(scope);
    assert.strictEqual(apiCalls.length, 1);
    assert.ok(apiCalls[0].includes('/v1/views/counts?refs='));
    assert.ok(apiCalls[0].endsWith('&real=1'));
    assert.ok(apiCalls[0].includes(encodeURIComponent('[{"service":"media","kind":"vod","id":"1"}]')));
    assert.ok(node.textContent.includes('4 watched'), 'the owner sees "· 4 watched"');
    // Cached for 60 s: the same owner/ref does not ask the proxy again.
    await h.hydrateOwnWatched(scope);
    assert.strictEqual(apiCalls.length, 1, 'the watched count is cached');

    // A visitor (signed out) never asks for watched.
    sandbox.getStoredAuthToken = () => '';
    sandbox.currentUser = null;
    assert.strictEqual(h.ownWatchedHTML('vod', { id: 1, user_id: 7 }), '');
    console.log('watched cards: ok');
})().catch((err) => { console.error(err); process.exit(1); });
