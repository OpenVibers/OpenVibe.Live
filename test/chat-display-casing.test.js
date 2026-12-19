'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const pick = (name) => {
    const start = src.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name);
    return src.slice(start, src.indexOf('\n}', start) + 2);
};
const browser = {};
new Function('window', fs.readFileSync(require('openvibe-shared/files').path('chat-ai-mark-client.js'), 'utf8'))(browser);
const make = new Function('window', 'getBadgeHTML', 'relayColorFor', 'getRoleColor', 'ensureReadableColor',
    'esc', 'relayBadgeHTML', 'chatNameAttrs', 'chatSettings', 'RELAY_BADGE',
    ['chatRawUsername', 'chatPersonLabel', 'isRelayPlatform', 'parseRelayUsername', 'buildFullscreenChatEntry'].map(pick).join('\n')
    + '\nreturn { chatRawUsername, chatPersonLabel, buildFullscreenChatEntry };');
const blank = () => '';
const { chatRawUsername, chatPersonLabel, buildFullscreenChatEntry } = make(browser, blank, blank, blank, blank,
    (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;'), (p) => p ? '[' + p + ']' : '', blank, { showBadges: false }, { twitch: {}, yt: {}, robotstreamer: {} });
const native = { username: 'mix_case', display_name: 'Mix_Case', message: 'hey' };
assert.match(buildFullscreenChatEntry(native).html, />Mix_Case<\/span>/);
assert.match(buildFullscreenChatEntry({ ...native, source_platform: 'ai' }).html, /class="chat-ai-badge"/);
assert.doesNotMatch(buildFullscreenChatEntry({ ...native, username: '[AI] Human', is_ai: 'false' }).html, /chat-ai-badge/);
assert.equal(chatRawUsername(native), 'mix_case', 'menu keeps the canonical/raw field');
assert.match(buildFullscreenChatEntry({ username: 'legacy' }).html, />legacy<\/span>/);
assert.match(buildFullscreenChatEntry({ anonId: '12' }).html, />anon12<\/span>/);
for (const role of ['external', null]) {
    const relay = { username: '[Twitch] OtherPerson', displayName: 'NotTheRelayName', role };
    assert.match(buildFullscreenChatEntry(relay).html, /\[twitch\]OtherPerson<\/span>/);
    assert.equal(chatRawUsername(relay), '[Twitch] OtherPerson');
}
assert.equal(chatPersonLabel({ username: '[YT] Channel', display_name: 'Different casing' }), '[YT] Channel');
assert.equal(chatPersonLabel({ username: 'ExternalName', source_platform: 'robotstreamer', displayName: 'Unrelated name' }), 'ExternalName');
assert.match(buildFullscreenChatEntry({ username: 'old', display_name: '<legacy>' }).html, /&lt;legacy>/);
console.log('chat display casing: native text, raw menu identity, legacy/guest fallback and provider prefixes');

const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
const streamCardStart = home.indexOf('function streamCardHTML(');
assert.notEqual(streamCardStart, -1);
const streamCardSrc = home.slice(streamCardStart, home.indexOf('\n}', streamCardStart) + 2);
const deps = {
    channelPath: (name) => '/@' + name, _streamTopics: () => [], esc: String,
    ovLabelsAttr: blank, _thumbTint: blank, thumbImg: blank, _stageLive: blank, _livePill: blank,
    streamTypeBadge: blank, ovLabelChips: blank, _avatarSpan: blank, _ovNameAttr: blank,
    _cardAiHTML: blank, _catChipHtml: blank, _catInferred: blank,
};
const streamCardHTML = new Function(...Object.keys(deps), streamCardSrc + '\nreturn streamCardHTML;')(...Object.values(deps));
const card = streamCardHTML({ username: 'mix_case', display_name: 'Mix_Case', title: 'Stream', id: 1, is_nsfw: true }, true);
assert.match(card, /href="\/@mix_case"/);
const { document } = require('linkedom').parseHTML(card);
const streamer = document.querySelector('.stream-card-streamer');
assert.equal(streamer.textContent.trim(), 'Mix_Case', 'the visible card name keeps its case and has no stray @');
assert.equal(streamer.querySelector('span').getAttribute('title'), '@mix_case', 'the canonical handle stays in the tooltip');
