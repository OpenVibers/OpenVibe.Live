'use strict';
// Simple markdown in chat (12-02, the owner: "make it so simple markdown is parsed … it should bold it … same with other
// markdown like italic"): public/js/emotes.js chatMarkdown turns **bold**, *italic*, _italic_, ~~struck~~ and `code`
// into tags on the text between tags only, and parseEmotes applies it to every chat line. Run in a sandbox.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'emotes.js'), 'utf8');
const ctx = { window: { addEventListener() {} }, console, setTimeout, clearTimeout };
ctx.document = { addEventListener() {}, querySelectorAll: () => [], getElementById: () => null };
ctx.localStorage = { getItem() { return null; }, setItem() {} };
ctx.fetch = async () => ({ ok: false });
vm.createContext(ctx);
try { vm.runInContext(src, ctx); } catch { /* the file's browser-only tail; its functions are defined above it */ }
const md = ctx.chatMarkdown;
assert.strictEqual(typeof md, 'function');

// Little_Buddy's lines from 12-02.
assert.strictEqual(md('*I&#39;m* the one who gets roasted first'), '<em>I&#39;m</em> the one who gets roasted first');
assert.strictEqual(md('*(And hey, no mode without a proper *Bauhaus* playlist.)*'), '<em>(And hey, no mode without a proper <em>Bauhaus</em> playlist.)</em>', 'nested');
assert.strictEqual(md('**bold** __b__ _it_ ~~gone~~ `x`'), '<strong>bold</strong> <strong>b</strong> <em>it</em> <s>gone</s> <code class="chat-md-code">x</code>');
assert.strictEqual(md('snake_case and 5*3 = 15, a * b'), 'snake_case and 5*3 = 15, a * b', 'a lone mark inside words stays');
const link = '<a class="chat-link" href="https://x.com/a_b_c">https://x.com/a_b_c</a>';
assert.strictEqual(md(`${link} and _hi_`), `${link} and <em>hi</em>`, 'never inside a link or its attributes');
assert.strictEqual(md('<img alt="*x*" src="/e.png"> *ok*'), '<img alt="*x*" src="/e.png"> <em>ok</em>', 'never inside a tag');
assert.match(src, /return chatMarkdown\(sp \? sp\.withSpoilers\(text, _parseEmotesPart\) : _parseEmotesPart\(String\(text \?\? ''\)\)\);/, 'every chat line through parseEmotes');
console.log('chat markdown: all checks passed');
