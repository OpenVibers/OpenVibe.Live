'use strict';
/**
 * The channel page's "Chat history" links (plan-public-chat-1218 piece 5):
 * both chat headers (live + offline) carry an anchor to the channel's public
 * archive day on openvibe.chat, and app-channel.js rewrites the placeholder
 * to the channel-day URL (UTC day key) when a channel loads. The URL builder
 * is pure, so it is extracted from the shipped source and exercised here.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const fragment = fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'public/js/app-channel.js'), 'utf8');

for (const id of ['ch-chat-history-live', 'ch-chat-history-offline']) {
    const tag = fragment.match(new RegExp(`<a[^>]*id="${id}"[^>]*>`));
    assert.ok(tag, `${id} anchor exists`);
    assert.match(tag[0], /href="https:\/\/openvibe\.chat\/logs"/, `${id} placeholder points at the archive index`);
    assert.match(tag[0], /target="_blank"/, `${id} opens in a new tab (the archive is another service)`);
    assert.match(tag[0], /rel="noopener noreferrer"/, `${id} severs the opener`);
    assert.match(tag[0], /aria-label="Chat history"/, `${id} is labelled for assistive tech`);
    // openvibe.chat/logs answers 404 until the owner opens it: no channel shows a button that leads nowhere. Its class sets
    // display, so the attribute alone would not hide it. Goes with the pages' opening.
    assert.match(tag[0], / hidden style="display:none;/, `${id} waits for the archive`);
}

// Extract the shipped builder verbatim between its markers and run it.
const start = js.indexOf('function chatHistoryUrlFor(');
const end = js.indexOf('function _applyChatHistoryLinks(');
assert.ok(start > 0 && end > start, 'builder present in app-channel.js');
const chatHistoryUrlFor = new Function(`${js.slice(start, end)}; return chatHistoryUrlFor;`)();

assert.equal(
    chatHistoryUrlFor('pentir', new Date('2026-12-19T23:30:00Z')),
    'https://openvibe.chat/logs/@pentir/2026-12-19',
);
assert.equal(
    chatHistoryUrlFor('pentir', new Date('2026-12-19T00:30:00Z')),
    'https://openvibe.chat/logs/@pentir/2026-12-19',
    'the day key is the UTC date, not the viewer-local one',
);
assert.equal(
    chatHistoryUrlFor('a/b c', new Date('2026-01-02T00:00:00Z')),
    'https://openvibe.chat/logs/@a%2Fb%20c/2026-01-02',
    'the channel name is one encoded path segment',
);
assert.equal(
    chatHistoryUrlFor('', new Date('2026-01-02T00:00:00Z')),
    'https://openvibe.chat/logs/@/2026-01-02',
    'an empty name degrades to the pattern, never throws',
);

// The load path applies it, and the applier targets exactly the two anchors.
assert.match(js, /currentChannelUsername = username;\s*\n\s*_applyChatHistoryLinks\(username\);/,
    'loading a channel rewrites both history links');
for (const id of ['ch-chat-history-live', 'ch-chat-history-offline']) {
    assert.ok(js.includes(`'${id}'`), `applier covers ${id}`);
}

console.log('chat-history-link: all checks passed');
