/**
 * The phone studio on its side (12-12, Maticus, GrassBot 2:54: "when going live in landscape mode, would be nice for the
 * streamer to have full screen video with chat/USERS visable").
 *
 * Sideways the picture stays full screen and the chat is a see-through column down the right, under the top bar, with
 * two tabs at its head: Chat, and Viewers (the chat's own list of who is here, asked again every 10 s while shown, its
 * count from that list). The controls move to the left edge. Upright nothing changes: the tabs are not shown.
 *
 *   node test/studio-landscape-side.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-studio.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'broadcast.css'), 'utf8');

// The tabs come with the studio and go with it.
const mount = js.slice(js.indexOf('    function mount() {'), js.indexOf('    function unmount() {'));
assert.match(mount, /\n\s+sideTabs\(\);\n/, 'mounted with the studio');
assert.match(js, /function unmount\(\) \{[\s\S]*?stopCaptions\(\);\s*\n\s*sideTabsGone\(\);/, 'and taken away with it, captions stopped first');
assert.match(js, /side\.prepend\(el\('div', \{ class: 'bcs-side-tabs', id: 'bcs-side-tabs', role: 'tablist'/);
assert.match(js, /tab\('chat', 'fa-comment', 'Chat'\), tab\('viewers', 'fa-users', 'Viewers'\)/);

// Viewers: the chat's own list, asked now and every 10 s while shown, stopped when not.
assert.match(js, /chatWs\.send\(JSON\.stringify\(\{ type: 'get-users' \}\)\)/);
assert.match(js, /if \(st\.side === 'viewers'\) \{ askUsers\(\); st\.usersTimer = setInterval\(askUsers, 10000\); \}/);
assert.match(js, /if \(panel\) panel\.classList\.toggle\('open', st\.side === 'viewers'\);/, 'chat.js draws only into an open panel');
assert.match(js, /c = String\(\(_chatUsersData\.logged \|\| \[\]\)\.length \+ \(Number\(_chatUsersData\.anonCount\) \|\| 0\)\)/, 'the tab counts the list it shows');

// The layout: upright no tabs; sideways the column on the right, the rail on the left.
assert.match(css, /\n\.bcs-side-tabs \{ display: none; \}\n@media \(orientation: landscape\) and \(max-height: 520px\) \{/);
const side = css.slice(css.indexOf('\n.bcs-side-tabs { display: none; }'));
const block = side.slice(0, side.indexOf('\n}\n') + 3);
assert.match(block, /body\.bc-studio-on #bc-chat-sidebar \{\n\s+top: calc\(52px \+ env\(safe-area-inset-top, 0px\)\); bottom: 0; left: auto; right: 0;\n\s+width: min\(36vw, 320px\);/);
assert.match(block, /\.bcs-side-tabs \{ display: flex;/);
assert.match(block, /\.bcs-side-tab \{\n\s+display: inline-flex; align-items: center; gap: 6px; min-height: 40px;/);
assert.match(block, /body\.bc-studio-on\.bcs-side-viewers #bc-chat-messages \{ display: none; \}/);
assert.match(block, /\.bcs-rail \{ left: max\(8px, env\(safe-area-inset-left, 0px\)\); right: auto; direction: ltr; \}/);
// It comes after the older sideways rules, so it wins over their right: 128px / 188px.
assert.ok(css.indexOf('body.bc-studio-on #bc-chat-sidebar { right: 188px; }') < css.indexOf('\n.bcs-side-tabs { display: none; }'));

console.log('studio on its side: chat as a column, Chat and Viewers tabs, the rail on the left');
