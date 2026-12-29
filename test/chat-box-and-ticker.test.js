'use strict';
// The owner's phone, 2026-11-13 (ask 371): the chat box holds what goes into a message (Live's emote picker in its
// row; a GIF and adding an emote or sound in its + sheet) and the row under it only the channel's own actions, so
// nothing is there twice; a reply is said inside the box; the global chat's AI line is a ticker that steps aside when
// it is old; a section's glyph is drawn inside its tile, not to its edges; AI wears the sparkles.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const composer = read('public/js/composer.js');
assert.ok(/C\.tool\('emote', \{ label: 'Emotes and emoji'/.test(composer) && /tools: \['emote'\]/.test(composer), 'the box\'s row has Live\'s emote picker');
assert.ok(/C\.tool\('gif', \{ label: 'GIF', path: GIF, extra: true/.test(composer) && /C\.tool\('emote-add', \{ label: 'Add an emote or sound', path: ADD, extra: true/.test(composer),
    'its + sheet has a GIF and adding an emote or sound');
for (const f of ['public/fragments/channel.html', 'public/fragments/chat.html', 'public/fragments/broadcast.html', 'public/popout-chat.html']) {
    const html = read(f);
    assert.ok(!/onclick="toggleEmotePicker\(|onclick="toggleGifPicker\(|title="Add channel emote/.test(html), `${f}: no emote, GIF or add button under the box (they are in it)`);
}
assert.ok(/t\.closest\('\.ovc-t-emote'\)/.test(read('public/js/emotes.js')), 'a press on the box\'s emote button is left to it');
assert.ok(/t\.closest\('\.ovc-t-gif'\) \|\| t\.closest\('\.ovc-tray-i'\)/.test(read('public/js/gif-picker.js')), 'and on the sheet\'s GIF');

const chat = read('public/js/chat.js');
// Exercise the shared box itself: source spelling alone cannot show which label a person sees.
const {document} = require('linkedom').parseHTML('<div class="chat-input-area"><form class="ovc-v2"></form></div><div class="fcw-input-area"><form class="ovc-v2"></form></div>');
const forms = [...document.querySelectorAll('form')], seen = [];
forms.forEach((f,i) => {f.__ovc = {reply(v){seen.push([i,v.name,v.text]);f.classList.add('is-replying');},clearBar(){f.classList.remove('is-replying');}};});
const pick = name => {const i=chat.indexOf('function '+name+'('); assert.notEqual(i,-1); return chat.slice(i,chat.indexOf('\n}',i)+2);};
const harness=require('node:vm').createContext({document,_spoilFree:String,getChatEl:()=>({}),chatPersonLabel:d=>d.display_name});
require('node:vm').runInContext('let _chatEditing=false,_chatReplyTo=null;'+['setChatReply','clearChatReply'].map(pick).join('\n'),harness);
harness.setChatReply({id:7,display_name:'Shown Name',username:'handle',message:'reply text'});
assert.deepEqual(seen,[[0,'Shown Name','reply text']]);
harness.setChatReply({ref:{kind:'event',id:'chat:8',title:'Topic'}},{closest:()=>true});
assert.deepEqual(seen[1],[1,'↪ Topic','']);
assert.equal(forms[0].classList.contains('is-replying'),false);
harness.clearChatReply();assert.equal(forms[1].classList.contains('is-replying'),false);
assert.ok(/f\.__ovc\.clearBar\(\)/.test(chat), 'and cleared there');

const page = read('public/js/app-chatpage.js');
assert.ok(/_gaiAgeMs\(insight\.updated_at\) > 12 \* 3600e3/.test(page), 'a read older than 12 hours steps aside');
assert.ok(/function _gaiTicker\(el, text\)/.test(page) && /el\.matches\(':hover'\) \|\| el\.closest\('\.global-ai-strip\.open'\)/.test(page), 'a ticker that waits under a pointer and while open');
const css = read('public/css/features/chatpage.css');
assert.ok(css.includes('@keyframes gaiRoll') && css.includes('@keyframes gaiPan') && css.includes('html[data-ov-motion="off"] .global-ai-strip .gai-t { animation: none !important; }'), 'it rolls and pans, and not with motion off');

assert.ok(read('public/css/features/channel.css').includes('#page-channel .ch-sec-ic > svg { width: 62%; height: 62%; }'), 'a section\'s glyph inside its tile');
const wand = ['public/js/app-channel.js', 'public/js/chat.js', 'public/fragments/chat.html', 'public/fragments/channel.html'].filter((f) => read(f).includes('fa-wand-magic-sparkles'));
assert.deepStrictEqual(wand, [], 'AI wears the sparkles, not a wand');
console.log('chat-box-and-ticker: one emote button, the extras in the +, a reply in the box, a ticker that steps aside, glyphs in their tiles');
