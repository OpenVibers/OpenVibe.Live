'use strict';
// Byte-identical cross-repository fixture agreed with OpenVibe.Chat, checked against
// Live's actual request construction and returned-quote renderer in an inert DOM.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const fixture = require('./fixtures/reply-ref-wire.json');
const src = fs.readFileSync(path.join(__dirname,'../public/js/chat.js'),'utf8');
const code = src.slice(src.indexOf('function _chatReplyUrl('),src.indexOf('function _chatReplyAlias('));
const { document } = parseHTML('<html><body></body></html>');
let clicked = null;
const ctx = vm.createContext({document,URL,_spoilFree:String,scrollToReplyTarget:el=>{clicked=el.dataset.replyEvent;}});
vm.runInContext(code,ctx);
const reply = ctx._chatEventReply('chat','11',fixture.event.title,fixture.event.url);
const newServer = { message: fixture.answer }, oldServer = { message: fixture.answer }, legacy = { message: fixture.answer };
ctx._chatAttachReply(newServer,reply,fixture.capable.reply_ref_supported === true);
ctx._chatAttachReply(oldServer,reply,fixture.old.reply_ref_supported === true);
ctx._chatAttachReply(legacy,{id:fixture.legacy.reply_to_id},true);
const plain = o => JSON.parse(JSON.stringify(o));
assert.deepEqual(plain(newServer),{message:fixture.answer,reply_ref:fixture.event});
assert.deepEqual(plain(oldServer),{message:fixture.plain,reply_ref:fixture.event});
assert.deepEqual(plain(legacy),{message:fixture.answer,...fixture.legacy});
for (const [answer,limit,deny,expected] of [
    ['x'.repeat(500),500,()=>false,'x'.repeat(500)],
    [fixture.answer,fixture.plain.length,()=>false,fixture.plain],
    [fixture.answer,fixture.plain.length-1,()=>false,fixture.answer],
    [fixture.answer,500,s=>s.includes(fixture.event.title),fixture.answer],
]) { const out={message:answer};ctx._chatAttachReply(out,reply,false,limit,deny);assert.equal(out.message,expected);assert.deepEqual(plain(out.reply_ref),fixture.event); }
const quote=ctx._chatNewQuote(fixture.reply_to);
assert.equal(quote.dataset.replyEvent,fixture.event.id);
assert.equal(quote.dataset.replyUrl,fixture.event.url);
assert.equal(quote.querySelector('.chat-reply-snippet').textContent,fixture.event.title);
quote.click();assert.equal(clicked,fixture.event.id);
assert.equal(ctx._chatReplyUrl('https://example.invalid/path'),null);
assert.equal(ctx._chatReplyTitle('x'.repeat(141)).length,140);
console.log('Shared reply-ref wire fixture: new, legacy, plain fallback, returned quote and safe URL');
