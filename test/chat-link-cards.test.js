'use strict';
// Link cards in Live's stream chat (plan §Y.1 A8; public/js/chat.js _chatDrawEmbeds / _applyChatEmbeds): OpenVibe.Chat
// sends `chat_embeds` { id, embeds } a moment after a line that carries an address, and a history row carries its
// `embeds`; Shared's OVLinkCard (openvibe-shared 4.320.0) draws them. What this proves, on the real chat.js code:
//   - every row with that id gets the cards, in one .chat-embeds box after the words, two at most;
//   - a second frame for the same line replaces the cards (one box, never two); an empty list takes them away;
//   - a reader pinned to the bottom stays at the bottom when the cards arrive; one who scrolled up is not moved;
//   - the chat cache keeps them, so a reload draws them at once;
//   - a frame with a bad id or no list changes nothing;
//   - the renderer Live ships (the pinned openvibe-shared's ov-linkcard.js, served at /shared/) honours what chat.js asks
//     of it: openvibe-shared 4.566.0 or later, and its real render() plays a video in place, opens its details from
//     Chat and sends ov-linkcard-size, which keeps a pinned reader at the end. (The mock above only proves the
//     options are passed on: on 4.565.0 the same chat.js drew the old link card.)
//   node test/chat-link-cards.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseHTML } = require('linkedom');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const start = src.indexOf('const _CHAT_EMBEDS_MAX');
const end = src.indexOf('function handleChatMessage(');
assert.ok(start > 0 && end > start, 'the link card code is in chat.js');
assert.ok(/case 'chat_embeds':\s*_applyChatEmbeds\(msg\);/.test(src), 'the frame switch hands chat_embeds over');
assert.ok(/msg\.embeds\.length\) _chatDrawEmbeds\(el, msg\.embeds\)/.test(src), 'a history row draws its own cards');

const { document } = parseHTML('<html><head></head><body><div id="msgs">'
    + '<div class="chat-msg" data-msg-id="7"><span class="chat-text">look https://a.example</span></div>'
    + '<div class="chat-msg" data-msg-id="7"><span class="chat-text">same line, second view</span></div>'
    + '<div class="chat-msg" data-msg-id="8"><span class="chat-text">other</span></div></div></body></html>');
const drawn = [];
const window = {
    OVLinkCard: {
        render(host, list, o) {
            drawn.push({ n: list.length, max: o.max, play: o.play, details: o.details });
            host.textContent = '';
            list.slice(0, o.max).forEach((e) => { const c = document.createElement('div'); c.className = 'ovlc'; c.textContent = e.title; host.appendChild(c); });
            return Math.min(list.length, o.max);
        },
    },
};
const container = document.getElementById('msgs');
let scrollHeight = 500;
Object.defineProperty(container, 'scrollHeight', { get: () => scrollHeight });
container.scrollTop = 0;
const state = { pinned: true, up: false };
const cached = [];
const CSS = { escape: (v) => String(v) };
const asked = [];
const run = new Function('window', 'document', 'CSS', 'getChatEl', '_chatCacheEmbeds', 'state', 'api',
    `let _chatPinned, _chatUserScrolledUp; const sync = () => { _chatPinned = state.pinned; _chatUserScrolledUp = state.up; };
     ${src.slice(start, end)}
     return { draw: (el, e) => { sync(); return _chatDrawEmbeds(el, e); }, apply: (evt) => { sync(); return _applyChatEmbeds(evt); } };`);
const api = run(window, document, CSS, () => ({ messages: container }), (id, e) => cached.push([id, e.length]), state, (p) => { asked.push(p); return Promise.resolve({ about: 'words' }); });
const tick = () => new Promise((r) => setImmediate(r));
const embeds = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://a.example/${i}`, title: `Card ${i}` }));
const boxes = (id) => [...document.querySelectorAll(`.chat-msg[data-msg-id="${id}"]`)]
    .map((el) => [...el.children].filter((c) => c.classList.contains('chat-embeds')).length);

// The pinned openvibe-shared, as Live serves it at /shared/ov-linkcard.js (server/web/shared-files.js reads node_modules).
const NEEDS = '4.566.0';
const atLeast = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return true; };
async function shippedRenderer() {
    const pkg = require('../package.json'), lock = require('../package-lock.json');
    const want = pkg.dependencies['openvibe-shared'];
    const pin = /\/v(\d+\.\d+\.\d+)\.tar\.gz$/.exec(want);
    assert.ok(pin, `openvibe-shared is pinned to a release: ${want}`);
    assert.ok(atLeast(pin[1], NEEDS), `chat.js asks the link card to play and open videos: openvibe-shared ${NEEDS} or later, pinned ${pin[1]}`);
    const locked = lock.packages['node_modules/openvibe-shared'];
    assert.strictEqual(locked.resolved, want, 'the lockfile installs the pinned release');
    assert.strictEqual(locked.version, pin[1], 'the lockfile names the pinned version');
    const dir = path.dirname(require.resolve('openvibe-shared/package.json'));
    assert.strictEqual(require(path.join(dir, 'package.json')).version, pin[1], 'the installed openvibe-shared is the pinned one');

    const real = parseHTML('<html><head></head><body><div id="list"><div class="chat-msg" data-msg-id="11"><span class="chat-text">watch</span></div></div></body></html>');
    const observed = [];
    let seen = null;
    class FakeResizeObserver { constructor(cb) { seen = cb; } observe(n) { observed.push(n); } unobserve() {} }
    const win = {};
    new Function('window', 'document', 'ResizeObserver', 'CustomEvent', fs.readFileSync(path.join(dir, 'ov-linkcard.js'), 'utf8'))(win, real.document, FakeResizeObserver, real.CustomEvent);
    assert.strictEqual(typeof (win.OVLinkCard && win.OVLinkCard.render), 'function', 'the shipped ov-linkcard.js sets OVLinkCard');

    const list = real.document.getElementById('list');
    let height = 800;
    Object.defineProperty(list, 'scrollHeight', { get: () => height });
    list.getBoundingClientRect = () => ({ top: 100 });
    const st = { pinned: true, up: false }, wanted = [];
    const chat = new Function('window', 'document', 'CSS', 'getChatEl', '_chatCacheEmbeds', 'state', 'api',
        `let _chatPinned, _chatUserScrolledUp; const sync = () => { _chatPinned = state.pinned; _chatUserScrolledUp = state.up; };
         ${src.slice(start, end)}
         return { apply: (evt) => { sync(); return _applyChatEmbeds(evt); } };`)(win, real.document, CSS, () => ({ messages: list }), () => {}, st,
        (p) => { wanted.push(p); return Promise.resolve({ about: 'What the video is about', comments: [{ by: 'Ann', text: 'Great one', likes: 3 }] }); });
    const href = 'https://www.youtube.com/watch?v=GTt0jfKBz00';
    chat.apply({ type: 'chat_embeds', id: 11, embeds: [{ url: href, title: 'A video', kind: 'video', image: 'https://openvibe.media/o/pic', details: true, stats: { views: 1200 } }] });
    await tick();
    const card = list.querySelector('.chat-embeds .ovlc');
    assert.ok(card, 'the shipped renderer draws the video card');

    // In place: the picture is a Play button, and pressing it puts the no-cookie player in the card.
    const pic = card.querySelector('.ovlc-pic');
    assert.strictEqual(pic.tagName, 'BUTTON', 'the picture plays (play: true is honoured), not only a link to YouTube');
    pic.dispatchEvent(new real.Event('click', { bubbles: true, cancelable: true }));
    const frame = card.querySelector('iframe');
    assert.ok(frame && frame.getAttribute('src').startsWith('https://www.youtube-nocookie.com/embed/GTt0jfKBz00?'), 'the video plays in the card');

    // More asks Chat for the description and comments of that address and shows them.
    const more = card.querySelector('.ovlc-more');
    assert.ok(more, 'a card with details gets More (details is honoured)');
    more.dispatchEvent(new real.Event('click', { bubbles: true, cancelable: true }));
    await tick(); await tick();
    assert.deepStrictEqual(wanted, [`/chat/link-details?url=${encodeURIComponent(href)}`]);
    assert.ok(/What the video is about/.test(card.querySelector('.ovlc-about').textContent) && /Great one/.test(card.textContent), 'the description and comments are in the card');

    // The card grew: the renderer says so, and a reader at the end is kept there.
    assert.ok(observed.includes(card) && typeof seen === 'function', 'the shipped renderer watches the card\'s height');
    let h = 120;
    card.getBoundingClientRect = () => ({ top: 300, height: h });
    seen([{ target: card }]);
    h = 360; height = 1100; list.scrollTop = 0;
    seen([{ target: card }]);
    assert.strictEqual(list.scrollTop, 1100, 'ov-linkcard-size reached chat, which kept the reader at the end');
}

(async () => {
    api.apply({ type: 'chat_embeds', id: 7, embeds: embeds(4) });
    await tick();
    assert.deepStrictEqual(boxes(7), [1, 1], 'every row of line 7 has one card box');
    assert.deepStrictEqual(boxes(8), [0], 'another line is untouched');
    assert.ok(drawn.length === 2 && drawn.every((d) => d.n === 2 && d.max === 2), `two cards at most: ${JSON.stringify(drawn)}`);
    assert.strictEqual(container.scrollTop, 500, 'a reader at the bottom stays at the bottom');
    assert.deepStrictEqual(cached.map((c) => c[0]), [7], 'the cache keeps them (_chatCacheEmbeds trims to two)');
    assert.ok(/row\.embeds = embeds\.slice\(0, _CHAT_EMBEDS_MAX\)/.test(src), 'and the cache keeps two at most');

    // A video's card plays in place, and opening it asks Chat for the description and comments of that address.
    assert.strictEqual(drawn[0].play, true);
    assert.deepStrictEqual(await drawn[0].details('https://www.youtube.com/watch?v=GTt0jfKBz00'), { about: 'words' });
    assert.deepStrictEqual(asked, ['/chat/link-details?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DGTt0jfKBz00']);
    // A card that grew: the reader at the end stays at the end, but the top of the card stays in view.
    const card = document.querySelector('.chat-msg[data-msg-id="7"] .ovlc');
    container.getBoundingClientRect = () => ({ top: 100 });
    const grew = (top, change) => { card.getBoundingClientRect = () => ({ top }); const e = new document.defaultView.Event('ov-linkcard-size', { bubbles: true }); e.detail = { height: 400, change }; card.dispatchEvent(e); return container.scrollTop; };
    scrollHeight = 900;
    assert.strictEqual(grew(300, 200), 900, 'room for all of it: at the end');
    assert.strictEqual(grew(40, 600), 900 - 60 - 8, 'taller than the view: its top is in view');
    assert.strictEqual(grew(40, -600), 900, 'closed again: at the end');
    scrollHeight = 500; container.scrollTop = 500;

    state.pinned = false; state.up = true; container.scrollTop = 120; scrollHeight = 640;
    api.apply({ type: 'chat_embeds', id: 7, embeds: embeds(1) });
    await tick();
    assert.deepStrictEqual(boxes(7), [1, 1], 'drawn again: still one box per row');
    assert.strictEqual(document.querySelector('.chat-msg[data-msg-id="7"] .chat-embeds').children.length, 1, 'the new list replaced the old');
    assert.strictEqual(container.scrollTop, 120, 'a reader who scrolled up is not moved');

    api.apply({ type: 'chat_embeds', id: 7, embeds: [] });
    await tick();
    assert.deepStrictEqual(boxes(7), [0, 0], 'an empty list takes the cards away');

    const before = drawn.length;
    api.apply({ type: 'chat_embeds', id: 'x', embeds: embeds(1) });
    api.apply({ type: 'chat_embeds', id: 8 });
    await tick();
    assert.strictEqual(drawn.length, before, 'a bad id or no list draws nothing');

    // A history row: built before it is in the list, it draws its cards all the same.
    const row = document.createElement('div'); row.className = 'chat-msg'; row.dataset.msgId = '9';
    api.draw(row, embeds(3));
    await tick();
    assert.strictEqual(row.querySelector('.chat-embeds').children.length, 2);
    await shippedRenderer();
    console.log('chat-link-cards: chat_embeds draws two cards per row, redraws in place, keeps a pinned reader at the bottom, caches them; the pinned openvibe-shared plays and opens a video card');
})().catch((e) => { console.error(e); process.exit(1); });
