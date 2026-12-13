'use strict';
/**
 * A card that opens /@name says whose it is (the owner, 2026-11-10; 12-13: the display name, never "@alex" for Alex): the offline
 * discover board's live cards, star card and "Streamers to check out" rows. Display names
 * alone would read as someone else's name while the address says @username.
 *
 *   node test/at-handle.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const source = fs.readFileSync(require('node:path').join(__dirname, '../public/js/context-cards.js'), 'utf8');
const { document } = parseHTML('<div id="ch-discover"></div>');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fixture = {
    channel: null,
    live: [{ username: 'alice', display_name: 'Alice Display', title: 'Night shoot', viewer_count: 7, thumbnail_url: null, avatar_url: null, profile_color: null }],
    clips: [],
    star: { username: 'starly', display_name: 'Star Display', headline: 'Still here', reason: 'Every day', live: false, avatar_url: null, profile_color: null },
    recaps: [],
    similar: [{ username: 'bob', display_name: 'Bob Display', followers: 3, live: false, last_live_at: null, avatar_url: null, profile_color: null }],
};
const context = {
    document,
    window: {},
    esc,
    timeAgo: () => '2h ago',
    ovImgW: null,
    videoHref: (kind, id) => `/${kind}/${id}`,
    handleLinkClick: () => true,
    api: async () => fixture,
    encodeURIComponent,
    Number, String, JSON, Promise,
};
context.window = context;
vm.createContext(context);
vm.runInContext(source, context);

(async () => {
const host = document.getElementById('ch-discover');
await context.window.renderOfflineDiscover('x', host);
const html = host.innerHTML;
// 12-13: the display name in bold with the @handle beside it when they differ ("Alice Display @alice"), so a card that
// opens /@alice never reads as someone else; a name that is the handle in other letters shows once, never lowercase.
for (const [shown, handle] of [['Alice Display', 'alice'], ['Star Display', 'starly'], ['Bob Display', 'bob']]) {
    assert.ok(html.includes(`${shown} <span class="dsc-h">@${handle}</span>`), `a card names ${shown} and its channel @${handle}`);
}
fixture.live[0].display_name = 'Alice';
await context.window.renderOfflineDiscover('x', host);
assert.ok(host.innerHTML.includes('<b>Alice</b>') && !host.innerHTML.includes('@alice</span>'), 'Alice, never "@alice", when they are the same name');
process.stdout.write('at-handle (discover board): all checks passed\n');
})().catch((err) => { console.error(err); process.exit(1); });
