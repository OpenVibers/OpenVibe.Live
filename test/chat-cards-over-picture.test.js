'use strict';
/**
 * Chat cards over the picture (12-16, the owner live on a phone, "Mobile layout is really broken"): on the studio and on
 * a phone watching a portrait stream, each chat line is a fit-content bubble. A card (a saved broadcast with its picture,
 * a Rundown story, someone going live) measures its own width (container-type: inline-size), so a fit-content line gave
 * it none: 30 px wide, its words 0 px, the time one letter a line. Measured on the local phone harness after the fix: at
 * 412 px portrait a card is 287 px with a 135 px text column, at 880 px landscape 301 px with 149 px.
 *   node test/chat-cards-over-picture.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const studio = read('public/css/features/broadcast.css');
assert.match(studio, /body\.bc-studio-on #bc-chat-messages \.chat-msg \{\s*width: fit-content;/, 'studio lines are fit-content bubbles');
assert.match(studio, /body\.bc-studio-on #bc-chat-messages \.chat-msg\.chat-ev \{ width: min\(100%, 340px\);/, 'a card in the studio takes the line\'s width');
assert.match(studio, /body\.bc-studio-on #bc-chat-messages \.chat-msg\.chat-ev\.chat-ev--pic \{ padding: 6px; border-radius: 14px; \}/, 'a picture card keeps its shape');

const channel = read('public/css/features/channel.css');
const P = '#page-channel.ch-is-live .stream-layout:is(.has-vertical-video, .video-container.is-vertical) > .chat-sidebar';
assert.ok(channel.includes(`${P} .chat-msg {\n        width: fit-content;`), 'a phone viewer\'s lines over a portrait picture are fit-content bubbles');
assert.ok(channel.includes(`${P} .chat-msg.chat-ev { width: min(100%, 340px);`), 'a card there takes the line\'s width too');

const chat = read('public/js/chat.js');
assert.match(chat, /\.chat-ev\{[^}]*container-type:inline-size/, 'the card still sizes itself by container queries (why it needs a width)');
console.log('chat-cards-over-picture: cards take the line\'s width over the picture, studio and phone viewer');
