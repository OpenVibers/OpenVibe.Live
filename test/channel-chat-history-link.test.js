'use strict';
// Plan-public-chat piece 5: the channel page's "Chat history" link points at the
// person's public archive page on OpenVibe.Chat (live and offline headers), shows
// for a valid username (owner included), and stays hidden for an unusable one.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const channel = read('public/js/app-channel.js');
const fragment = read('public/fragments/channel.html');

const m = /(?:^|\n)(function _setChatHistoryLink\([^)]*\) \{[\s\S]*?\n\})/.exec(channel);
assert.ok(m, '_setChatHistoryLink() is in app-channel.js');
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(`${m[1]}\nthis._setChatHistoryLink = _setChatHistoryLink;`, sandbox);

const fakeA = () => ({ hidden: true, href: '', title: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } });

let a = fakeA();
sandbox._setChatHistoryLink(a, 'zedalpha');
assert.strictEqual(a.hidden, false, 'a valid username shows the link');
assert.strictEqual(a.href, 'https://openvibe.chat/logs/u/zedalpha');
assert.strictEqual(a.attrs['aria-label'], 'Chat history for @zedalpha on OpenVibe.Chat');

a = fakeA();
sandbox._setChatHistoryLink(a, 'bad name!');
assert.strictEqual(a.hidden, true, 'an unusable username keeps the link hidden');

a = fakeA();
sandbox._setChatHistoryLink(a, '');
assert.strictEqual(a.hidden, true, 'no username keeps the link hidden');

sandbox._setChatHistoryLink(null, 'zedalpha'); // must not throw

for (const id of ['ch-chat-history-live', 'ch-chat-history-offline']) {
    assert.ok(fragment.includes(`id="${id}"`), `channel fragment carries #${id}`);
}
assert.ok(channel.includes("_setChatHistoryLink(document.getElementById('ch-chat-history-live'), ch.username)"), 'live header wires the link');
assert.ok(channel.includes("_setChatHistoryLink(document.getElementById('ch-chat-history-offline'), ch.username)"), 'offline header wires the link');

console.log('channel-chat-history-link: 8 checks passed');
