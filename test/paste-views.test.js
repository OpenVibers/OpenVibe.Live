'use strict';
// The owner, 12-25 (phone picture of the home page: a clip says 87 views, the pastes under it say nothing): "add the views
// feature to everything else, like pastes and posts". A paste card on the home page wears the eye and its number like a clip,
// and every public paste card (home, channel, /pastes) names the paste OpenVibe.Community counts, so seeing it counts there.
//
//   node test/paste-views.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
const app = read('app.js');
const cut = (src, name) => { const at = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm')); assert.ok(at >= 0, `${name} is there`); const end = src.indexOf('\n}', at); const one = src.slice(at, src.indexOf('\n', at)); return one.trim().endsWith('}') ? one : src.slice(at, end + 2); };
const list = { innerHTML: '' }, header = { style: {} };
const ctx = vm.createContext({
    navigator: {}, window: {}, esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), escapeHtml: (s) => String(s), ovNumber: (n) => String(n), ovImgW: (u) => u, OV_IMG_RETRY: '',
    timeAgo: () => '1m ago', _ovNameAttr: () => '', _cardAiHTML: () => '', homeRailRange: () => ({ offset: 0, limit: 4, append: false, rail: {} }), homeRailLoaded() {}, renderHomePagination() {}, _homeLater: (_el, _key, fn) => fn,
    document: { getElementById: (id) => (id === 'home-pastes-list' ? list : id === 'home-pastes-header' ? header : null) }, ovPutCards: (el, html) => { el.innerHTML = html; },
    apiSWR: async (url, render) => render({ pastes: ctx.pastes }), pasteHref: (s) => `/p/${s}`,
});
vm.runInContext([cut(app, 'ovViewsBadge'), cut(app, 'ovViewAttr'), cut(app, 'pasteViewAttr'), cut(read('app-home.js'), 'loadHomePastes'), cut(read('app-channel.js'), '_channelPasteCardHTML')].join('\n'), ctx);

(async () => {
    ctx.pastes = [
        { type: 'paste', slug: 'warm-mule-55', title: 'Text', content: 'a </div> in the text', language: 'text', views: 1500, created_at: 1 },
        { type: 'screenshot', slug: 'fine-ledge-10', title: 'Picture', screenshot_url: 'https://openvibe.media/x.png', views: 1, created_at: 1 },
        { type: 'paste', slug: 'no-count-1', title: 'Not counted yet', content: 'x', created_at: 1 },
    ];
    await ctx.loadHomePastes({});
    const cards = list.innerHTML.split('<a class="home-paste-card"').slice(1);
    assert.strictEqual(cards.length, 3);
    assert.match(cards[0], /data-ov-view="community:paste:warm-mule-55"/);
    assert.match(cards[0], /title="1500 views"><i class="fa-solid fa-eye"><\/i><b>1\.5K<\/b><\/span><\/div>\s*<div class="home-paste-body">/, 'the badge is the last thing on the picture, as on a clip');
    assert.match(cards[1], /<img [^>]*x\.png[\s\S]*title="1 view">/, 'on a picture too');
    assert.ok(!/stream-card-viewers/.test(cards[2]), 'a number nobody has is left out, never a 0');
    for (const c of cards) assert.strictEqual((c.match(/<div/g) || []).length, (c.match(/<\/div>/g) || []).length, 'the card is whole');
    assert.match(ctx._channelPasteCardHTML({ slug: 'warm-mule-55', visibility: 'public', title: 'x' }), /data-ov-view="community:paste:warm-mule-55"/);
    assert.ok(!/data-ov-view/.test(ctx._channelPasteCardHTML({ slug: 'mine-1', visibility: 'private', title: 'x' }, true)), 'a private paste is not counted');
    ctx.navigator.globalPrivacyControl = true;
    assert.strictEqual(ctx.pasteViewAttr({ slug: 'warm-mule-55' }), '', 'a browser that asked not to be counted is not');
    assert.match(read('pastes.js'), /pasteViewAttr\(p\)/);
    console.log('paste-views: the home, a channel and /pastes show and count a paste as they do a clip');
})().catch((e) => { console.error(e); process.exit(1); });
