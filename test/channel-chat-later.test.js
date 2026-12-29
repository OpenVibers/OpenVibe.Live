'use strict';
/**
 * A channel page draws before chat runs (12-15, the owner: "make the response times quicker"). On a phone (4G-like, CPU
 * 4x slower, live-phone-harness/loadtime.js) the channel's largest paint waited for every deferred script to run, the
 * chat stack first: 673 KB (chat-shared, ov-composer, composer, chat) compiled and run before app-channel, 43rd of 46.
 * Now /@ and /stream/ name chatUI as `soon`: its scripts are prefetched by their hashes (no run), its stylesheets are the
 * channel's (styled from the first paint), and the channel's first initChat (a stub) runs them. Local, 3 runs each:
 * largest paint 4.66 s -> 3.87 s, DOM ready 4.52 s -> 3.73 s; chat starts at 2.1 s, every chat script from the cache.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const reg = JSON.parse(fs.readFileSync(path.join(root, 'public/features.json'), 'utf8'));
// The route a page gets, as the loader picks it: the first that matches its address.
const routeOf = (p) => reg.routes.find((r) => new RegExp(r.path).test(p));

for (const p of ['/@alex', '/@alex?tab=chat', '/@alex/robot', '/stream/12']) {
    const r = routeOf(p);
    assert.ok(r, `the ${p} route`);
    assert.ok(!r.features.includes('chatUI'), `${p} does not run chat before the channel`);
    assert.deepStrictEqual(r.soon, ['chatUI'], `${p} fetches chat soon`);
}
// The pages with all of a channel's videos, clips or pastes carry no chat at all.
assert.ok(!routeOf('/@alex?section=videos').features.concat(routeOf('/@alex?section=videos').soon || []).includes('chatUI'), 'a list page neither runs nor fetches chat');

const chatUI = reg.features.chatUI;
for (const s of ['initChat', 'setChatLimitsContext', 'applyChatLimits', 'sendChat', 'toggleMobileChat']) assert.ok(chatUI.stubs.includes(s), `${s} loads chat on first use`);
// The shared box's look styles only the box chat's scripts mount, and they wait for it (Ask 23): it is prefetched below,
// not linked, so it never holds up the channel's first paint. Every other chat stylesheet comes with the channel.
const BOX_ONLY = ['/shared/ov-composer.css'];
for (const c of chatUI.css.filter((x) => !BOX_ONLY.includes(x))) assert.ok(reg.features.channel.css.includes(c), `the channel carries chat's stylesheet ${c} from the first paint`);
for (const c of BOX_ONLY) assert.ok(chatUI.css.includes(c) && !reg.features.channel.css.includes(c), `${c} is chat's, not the channel's first paint`);
assert.ok(reg.features.channel.css.indexOf(chatUI.css[0]) < reg.features.channel.css.indexOf('/css/features/channel.css'), "chat's stylesheets keep their place before the channel's");

// The first response: no chat script runs; each is prefetched by its hash; the manifest gives the runtime the same hashes.
const assets = require('../server/web/assets');
assets.setSharedDir(require('openvibe-shared/files').dir);   // as server/index.js does: Shared files get their hashes
const { js, css } = assets.routeAssets('/@alex');
for (const j of chatUI.js) assert.ok(!js.includes(j), `${j} is not among the scripts the channel runs first`);
assert.deepStrictEqual(assets.soonScripts('/@alex', js), chatUI.js, 'the soon list is chat, in order');
assert.deepStrictEqual(assets.soonScripts('/broadcast', assets.routeAssets('/broadcast').js), [], 'a route without soon prefetches nothing');
const html = assets.renderRoute(fs.readFileSync(path.join(root, 'public/index.html'), 'utf8'), '/@alex');
for (const j of chatUI.js) {
    const v = assets.versioned(j);
    assert.ok(html.includes(`<link rel="prefetch" as="script" href="${v}" data-ov-soon>`), `${j} prefetched by its hash`);
    assert.ok(!html.includes(`<script src="${v}" defer`), `${j} not run by the first response`);
}
assert.deepStrictEqual(assets.soonStyles('/@alex', css), BOX_ONLY, "the stylesheets chat needs and the channel does not link");
for (const c of BOX_ONLY) {
    const v = assets.versioned(c);
    assert.ok(html.includes(`<link rel="prefetch" as="style" href="${v}" data-ov-soon>`), `${c} prefetched by its hash`);
    assert.ok(!html.includes(`<link rel="stylesheet" href="${v}"`), `${c} does not block the channel's first paint`);
}
assert.deepStrictEqual(assets.soonStyles('/broadcast', assets.routeAssets('/broadcast').css), [], 'a route without soon prefetches no stylesheet');
const m = assets.manifest();
for (const j of [...chatUI.js, ...BOX_ONLY].filter((x) => x.startsWith('/shared/'))) {
    assert.ok(m[j] && assets.versioned(j) === `${j}?v=${m[j]}`, `the runtime loads ${j} by the hash it was prefetched with (it was fetched bare, twice)`);
}

console.log('channel-chat-later: the channel draws first, chat prefetched by hash and run by its first initChat');
