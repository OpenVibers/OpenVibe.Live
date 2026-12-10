'use strict';
/**
 * Global chat's AI lines go through the friendly filter (12-10, Maticus: "global chat filters out the naughty words
 * but… the AI summary at the top of global… not so much"). friendlyText (run as written) masks what the filter folds
 * out of chat (the first letter kept, the rest dots) while the filter is on for this viewer, and changes nothing when
 * it is off; app-chatpage.js runs the strip, the panel, the notes and the timeline through it.
 *
 *   node test/friendly-ai-summary.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const chat = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-chatpage.js'), 'utf8');
const start = chat.indexOf('function friendlyText(text) {');
const end = chat.indexOf('window.ovFriendlyText = friendlyText;');
assert.ok(start > 0 && end > start, 'found friendlyText');

const ctx = { window: {}, String, Math, RegExp };
vm.createContext(ctx);
vm.runInContext(`let on = true; const _friendlyOn = () => on; let _friendlyRules = [{ key: 'x', res: [/\\bbadword\\b/i, /\\bnasty+\\b/i] }];
${chat.slice(start, end)}
this.ft = friendlyText; this.set = (v) => { on = v; }; this.noRules = () => { _friendlyRules = null; };`, ctx);

assert.strictEqual(ctx.ft('A BADWORD and a nastyyy line, badword again'), 'A B•••••• and a n•••••• line, b•••••• again', 'masked, every time, first letter kept');
assert.strictEqual(ctx.ft('nothing to fold'), 'nothing to fold');
assert.strictEqual(ctx.ft(null), '', 'nothing in, nothing out');
ctx.set(false);
assert.strictEqual(ctx.ft('a badword line'), 'a badword line', 'off for this viewer: unchanged');
ctx.set(true); ctx.noRules();
assert.strictEqual(ctx.ft('a badword line'), 'a badword line', 'rules not loaded yet: unchanged');

assert.match(chat, /window\.ovFriendlyReady = \(\) => _friendlyEnsureRules\(\);/, 'the page can wait for the rules');
assert.match(page, /if \(stripText\) _gaiTicker\(stripText, ft\(insight\.overview\)\);/, 'the strip');
assert.match(page, /if \(ov\) ov\.textContent = ft\(insight\.overview\);/, 'the panel');
assert.match(page, /if \(mem\) mem\.textContent = ft\(insight\.memory \|\| ''\);/, 'the notes');
assert.match(page, /esc\(_gaiFt\(e\.label \|\| ''\)\)/, 'the timeline');
console.log('friendly-ai-summary: global chat\'s AI lines are filtered like the chat they summarise: passed');
