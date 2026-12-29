'use strict';
// Every page that loads public/js/chat.js loads public/js/chat-shared.js before it: chat.js builds its user menus,
// links and TTS text with OpenVibeChat. The popout chat page did not (2026-10-17): every name clicked there stayed on
// "Loading..." with "OpenVibeChat is not defined".
//
// The main page loads the chat UI as a lazy feature (public/features.json → chatUI) since 2026-11-07, so the
// order is checked there too: the feature's own scripts run in the order they are listed.
//
//   node test/chat-pages-scripts.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const pub = path.join(__dirname, '..', 'public');
const pages = fs.readdirSync(pub).filter((f) => f.endsWith('.html')).map((f) => [f, fs.readFileSync(path.join(pub, f), 'utf8')])
    .filter(([, html]) => /<script[^>]+src="\/js\/chat\.js[?"]/.test(html));
assert.ok(pages.some(([f]) => f === 'popout-chat.html'), 'the popout loads chat.js');
assert.ok(!pages.some(([f]) => f === 'index.html'), 'the main page does not load chat.js itself (it is a lazy feature)');
for (const [file, html] of pages) {
    const shared = html.search(/<script[^>]+src="\/js\/chat-shared\.js[?"]/);
    const chat = html.search(/<script[^>]+src="\/js\/chat\.js[?"]/);
    assert.ok(shared >= 0 && shared < chat, `${file} loads chat-shared.js before chat.js`);
}
console.log(`chat pages scripts: ${pages.length} pages load chat-shared.js before chat.js`);

// The feature that carries the chat on the main page keeps the same order.
const reg = JSON.parse(fs.readFileSync(path.join(pub, 'features.json'), 'utf8'));
const chatUi = reg.features.chatUI;
assert.ok(chatUi, 'features.json needs a chatUI feature');
const shared = chatUi.js.indexOf('/js/chat-shared.js');
const chat = chatUi.js.indexOf('/js/chat.js');
assert.ok(shared >= 0 && chat >= 0 && shared < chat, 'the chatUI feature loads chat-shared.js before chat.js');
console.log('chat pages scripts: the chatUI feature loads chat-shared.js before chat.js');

// A page that takes a feature's script takes its styles too (12-26: the pop-out drew "We're not taking your money yet" as a
// bare list, because only the main page's loader brought money.css).
const drawn = Object.entries(reg.features).filter(([, f]) => (f.js || []).includes('/js/vibes.js') && (f.css || []).length);
assert.ok(drawn.length, 'a feature carries vibes.js with its styles');
const [file, popout] = pages.find(([f]) => f === 'popout-chat.html');
assert.ok(popout.includes('src="/js/vibes.js"'), 'the pop-out opens Subscribe and Send Vibes');
drawn.flatMap(([, f]) => f.css).filter((css) => /money/.test(css)).forEach((css) => assert.ok(popout.includes(`href="${css}"`), `${file} loads ${css}`));
console.log('chat pages scripts: the pop-out has the styles of the dialogs it opens');

// Every local script a chat page names is a file Live serves: the pop-out still named /js/cosmetics-ui.js after the
// file went with the move of cosmetics to OpenVibe.Inventory (test/shared-wallet.test.js), a 404 on every open.
for (const [page, html] of pages) {
    for (const [, src] of html.matchAll(/<script[^>]+src="(\/js\/[^"?#]+)/g)) {
        assert.ok(fs.existsSync(path.join(pub, src)), `${page} loads ${src}, which is not in public/`);
    }
}
console.log('chat pages scripts: every /js/ script a chat page loads is there');
