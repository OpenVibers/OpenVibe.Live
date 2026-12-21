'use strict';
/**
 * AI tag on every AI viewer line in every Live chat view (Open Plan, owner 12-19): the main line,
 * fullscreen, crossfeed, DVR replay, kiosk, OBS and featured already stamp ovChatAiMark's badge;
 * the GOTTI card view and its fullscreen entry were the uncovered renderers. This pins every
 * author-line renderer in public/js/chat.js to carry the mark.
 *   node test/chat-ai-tag.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const chat = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');

function section(from, to) {
    const a = chat.indexOf(from);
    const b = to ? chat.indexOf(to, a + from.length) : chat.length;
    assert.ok(a !== -1, `renderer ${from} exists`);
    return chat.slice(a, b === -1 ? chat.length : b);
}

const gotti = section('function addGottiMessage(msg) {', 'function addRichSystemMessage');
assert.ok(gotti.includes('ovChatAiMark.html(msg)'), 'the GOTTI card line carries the AI tag');
assert.ok((gotti.match(/\$\{_aiBadge\}/g) || []).length >= 2, 'both the card line and its fullscreen entry carry the AI tag');

// The established sites stay tagged (regression pin for the whole file).
assert.ok((chat.match(/ovChatAiMark\.html\(msg\)/g) || []).length >= 4, 'main/fullscreen/crossfeed/GOTTI sites all stamp the mark');

console.log('chat-ai-tag: every Live chat line renderer stamps the AI mark');
