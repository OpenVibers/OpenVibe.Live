'use strict';
// A phone watching live with a robot: the sheet's head row (the owner, 12-09: the row circled, "improve"). Every
// control is its icon with its word under it, 48 px tall: Chat, Robot, Activity, People, Settings, Hide (before, only
// the open tab had its word and the rest were 40 px icons). Measured at 360 px on openvibe.live/@alex with these rules:
// six controls 52-58 x 48, the page 360 wide. And the goals' chevron has its own strip under them, never on a goal's
// words.
//   node test/channel-tab-row-phone.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(root, 'fragments', 'channel.html'), 'utf8');
assert.match(html, /title="Users">\s*<i class="fa-solid fa-users"><\/i><span class="ch-act-l">People<\/span>/, 'People has its word');
assert.match(html, /title="Chat Settings">\s*<i class="fa-solid fa-gear"><\/i><span class="ch-act-l">Settings<\/span>/, 'Settings has its word');
assert.match(html, /class="chat-settings-btn ch-chat-collapse"[^>]*>(?:(?!<\/button>)[^])*<span class="ch-act-l">Hide<\/span><\/button>/, 'Hide has its word');

const css = fs.readFileSync(path.join(root, 'css', 'features', 'channel.css'), 'utf8');
assert.match(css, /\.ch-act-l \{ display: none; \}/, 'the words are hidden by default (a computer, other layouts)');
const phone = css.slice(css.indexOf('.ch-act-l { display: none; }'));
assert.match(phone, /@media \(max-width: 768px\) and \(orientation: portrait\) \{/, 'a phone, upright');
assert.match(phone, /#page-channel\.ch-is-live \.chat-sidebar \.chat-header :is\(\.ch-bot-tabs button, \.chat-settings-btn\) \{[^}]*flex-direction: column;[^}]*min-height: 48px;/, 'icon over word, 48 px');
assert.match(phone, /\.ch-bot-tabs button:not\(\[aria-selected="true"\]\) > span \{ max-width: none; opacity: 1; \}/, 'every tab keeps its word');
assert.match(phone, /\.chat-settings-btn > i:not\(\.ch-ic-side\)/, 'the hidden sideways chevron stays hidden');

const style = fs.readFileSync(path.join(root, 'css', 'style.css'), 'utf8');
assert.match(style, /:is\(\.ch-goal-widget, #page-channel \.chat-sidebar \.ch-goal-widget\)\.cgw-multi:not\(\.cgw-expanded\) \{ padding-bottom: 20px; \}/, 'the goals\' chevron has its own strip');
assert.match(style, /\.cgw-multi:not\(\.cgw-expanded\) \.cgw-viewport \{ -webkit-mask-image: linear-gradient/, 'the peek fades by a mask');
console.log('channel-tab-row-phone: every control with its word, 48 px; the goals\' chevron in its own strip: passed');
