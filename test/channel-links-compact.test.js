'use strict';
// A channel's Links, compact (12-15, the owner's shot of /@alex's About: "make more compact and responsive better grid …
// if user has multiple channels … make sections expandable", "reduce wasted/empty space", the Twitch card's slogan "why
// even have this", and the OpenVibe card: "use inventory style grid and item icons and tooltips … '31 items' and 'on
// openvibe' could be compact cards that go next to their username … just show their avatar there instead of below").
// Seen on production's data with these files at 1440 and 390 (live-phone-harness/homeshot.js LINKS=1).
//   node test/channel-links-compact.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseHTML } = require('linkedom');
const vm = require('vm');

const root = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(root, 'public/js/channel-socials.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/features/channel.css'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server/social/preview.js'), 'utf8');

// The panel tools say their whole label at desktop widths (12-20 channel review): the widest
// ("View all clips taken", 21ch) must fit the .ch-ib-t cap or it ellipsizes mid-word ("...clips tak…").
const ibCap = Number((css.match(/\.ch-ib \.ch-ib-t, #page-channel \.ch-ib \.sel-all-label \{[^}]*max-width: (\d+)ch/) || [])[1]);
assert.ok(ibCap >= 21, `the view-all label cap (${ibCap}ch) fits "View all clips taken"`);
// Cards as tall as what they have; more to a row; past four the rest wait behind "Show all".
assert.match(css, /\.ch-socials-grid \{ grid-template-columns: repeat\(auto-fill, minmax\(min\(100%, 230px\), 1fr\)\); gap: 10px; align-items: start; \}/);
assert.match(css, /\.ch-socials-grid\.is-folded > \.ch-social-card:nth-child\(n\+5\) \{ display: none; \}/);
// A live card keeps its own colour; the LIVE pill says it (12-15, the owner: "why red edges for all").
assert.ok(!/\.ch-social-card\.is-live \{[^}]*#e0245e/.test(css) && /\.ch-social-card\.is-live \{ border-color: color-mix\(in srgb, var\(--sc\) 55%/.test(css), 'no red border on live cards');
// Twitch's own name and slogan are not the channel's.
assert.ok(/world's leading video platform/.test(server) && /title: generic \? login : og\.title, subtitle: generic \? null/.test(server), 'no Twitch slogan');

// The page script, run against a DOM: five links, the OpenVibe card filled from a preview.
const { window, document } = parseHTML('<!doctype html><html><body><div id="host"></div></body></html>');
const previews = {
    0: { kind: 'youtube', title: 'YouTube', subtitle: null, items: [] },
    4: { kind: 'openvibe', title: 'Alex', image: 'https://openvibe.network/avatar/alex?s=160', chips: ['31 items', 'since 2026'],
        tiles: [{ name: 'Royal Crown', rarity: 'epic', kind: 'Hat', image: 'https://openvibe.media/o/med_1', url: 'https://openvibe.my/inventory/itd_1' }],
        more: { count: 30, url: 'https://openvibe.my/inventory/u/usr_1' }, items: [] },
};
const ctx = {
    window, document, console, setTimeout, requestAnimationFrame: (f) => f(), getComputedStyle: () => ({ flexWrap: 'wrap', paddingRight: '0' }),
    fetch: async (url) => { const i = Number(String(url).split('/').pop()); return { ok: true, json: async () => previews[i] || { items: [] } }; },
};
delete ctx.window.IntersectionObserver;   // no observer: every card loads at once
vm.createContext(ctx);
vm.runInContext(js, ctx);
const api = window.ChannelSocials;
assert.ok(api && typeof api.cards === 'function', 'the page script names its cards()');
const links = [
    { kind: 'youtube', name: 'YouTube', handle: 'openvibenet', url: 'https://youtube.com/@openvibenet', icon: 'fa-brands fa-youtube', color: '#f00' },
    { kind: 'twitch', name: 'Twitch', handle: 'openvibelive', url: 'https://twitch.tv/openvibelive', icon: 'fa-brands fa-twitch', color: '#9146ff' },
    { kind: 'kick', name: 'Kick', handle: 'openviber', url: 'https://kick.com/openviber', icon: 'fa-solid fa-k', color: '#53fc18' },
    { kind: 'x', name: 'X', handle: 'openvibe', url: 'https://x.com/openvibe', icon: 'fa-brands fa-x-twitter', color: '#fff' },
    { kind: 'openvibe', name: 'OpenVibe', handle: 'alex', url: 'https://openvibe.network/@alex', icon: 'fa-solid fa-id-card', color: '#3b82f6', auto: true },
];
(async () => {
    const host = document.getElementById('host');
    api.cards(host, links, 'alex');
    await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
    const grid = host.querySelector('.ch-socials-grid');
    assert.ok(grid.classList.contains('is-folded'), 'five links: folded');
    const all = host.querySelector('.ch-socials-all');
    assert.ok(all && /Show all 5/.test(all.textContent) && all.getAttribute('aria-expanded') === 'false');
    all.dispatchEvent(new window.Event('click'));
    assert.ok(!grid.classList.contains('is-folded') && all.getAttribute('aria-expanded') === 'true' && /Show fewer/.test(all.textContent), 'opens in place');
    // A preview that only says the card's own name again adds nothing under it.
    assert.strictEqual(host.querySelector('[data-i="0"] .ch-social-body').innerHTML, '', 'no line that repeats the header');
    // The OpenVibe card: their face in the icon's place, the counts by their name, the items as framed tiles with tooltips.
    const ov = host.querySelector('[data-i="4"]');
    assert.ok(ov.querySelector('.ch-social-ico.has-face img[src="https://openvibe.network/avatar/alex?s=160"]'), 'their avatar in the header');
    assert.deepStrictEqual([...ov.querySelectorAll('.ch-social-chips > span')].map((c) => c.textContent), ['31 items', 'since 2026']);
    const tile = ov.querySelector('.ch-social-tile[data-rarity="epic"]');
    assert.ok(tile && tile.getAttribute('title') === 'Royal Crown · Epic hat' && tile.getAttribute('aria-label') === 'Royal Crown · Epic hat', 'name, rarity and kind on hover and to a screen reader');
    assert.strictEqual(tile.querySelector('img').getAttribute('src'), 'https://openvibe.media/o/med_1?w=96&fmt=webp', 'the item\'s own art, at tile size');
    const more = ov.querySelector('.ch-social-tile.is-more');
    assert.ok(more && more.textContent === '+30' && more.getAttribute('href') === 'https://openvibe.my/inventory/u/usr_1', 'the rest of the inventory one tile away');
    assert.ok(!/Wearing /.test(ov.innerHTML), 'no sentences');
    console.log('channel links: compact cards, folded past four, the OpenVibe card as face + chips + item tiles');
})().catch((e) => { console.error(e); process.exit(1); });
