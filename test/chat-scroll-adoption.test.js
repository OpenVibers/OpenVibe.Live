'use strict';
/**
 * The chat-like message lists wear Shared ov-scroll (plan-chat-overhaul §4: "Put data-ov-scroll on each
 * site's strips and lists after the 4.454.0 pins"): index.html loads the Shared navbar, which loads
 * ov-scroll.js as soon as a [data-ov-scroll] element is in the page, and floats the bar plus the
 * "Jump to the end" button for these lists.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');

assert.match(read('fragments/chat.html'),
    /<div class="global-chat-messages" id="global-chat-messages" data-ov-scroll="overlay end"><\/div>/,
    'Global chat messages scroll with the Shared overlay and jump to the end');
assert.match(read('fragments/broadcast.html'),
    /<div class="chat-messages" id="bc-chat-messages" data-ov-scroll="overlay end"><\/div>/,
    'broadcast studio chat scrolls with the Shared overlay and jump to the end');
assert.match(read('index.html'), /<script src="\/shared\/navbar\.js" defer><\/script>/,
    'the Shared navbar loads ov-scroll.js when a [data-ov-scroll] element is present');

console.log('chat scroll adoption: Global and broadcast chat lists wear data-ov-scroll="overlay end"');
