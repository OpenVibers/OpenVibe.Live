'use strict';
// A row marked `held` is red, with its reason and two buttons for who moderates the room.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const chat = read('public/js/chat.js');

const from = (name) => { const a = chat.indexOf(`function ${name}(`); assert.ok(a > 0, name); return chat.slice(a, chat.indexOf('\n}\n', a) + 3); };
class El {
    constructor(tag) { this.tag = tag; this.kids = []; this.dataset = {}; this.on = {}; this.className = ''; const set = new Set(); this.classList = { toggle: (c, v) => (v ? set.add(c) : set.delete(c)), contains: (c) => set.has(c) }; }
    appendChild(x) { this.kids.push(x); x.up = this; return x; }
    remove() { this.gone = true; if (this.up) this.up.kids = this.up.kids.filter((k) => k !== this); }
    addEventListener(n, fn) { this.on[n] = fn; }
    querySelector() { return this.kids.find((k) => k.className === 'chat-held-bar') || null; }
    querySelectorAll() { return this.kids.filter((k) => k.tag === 'button'); }
}
// Both ways a line is drawn carry its marks: the room's own, and one from another stream (12-27: the popout chat).
for (const draws of ['buildChatMessageEl', '_buildCrossfeedEl']) assert.match(from(draws), /if \(msg\.held && msg\.held\.why\) _chatMarkHeld\(el, msg\.held\.why\);/, draws);
const calls = [];
let refuse = false;
const make = new Function('document', 'api', 'toast', `${chat.slice(chat.indexOf('const _HELD_WHY'), chat.indexOf('function _chatMarkHeld('))}${from('_chatMarkHeld')} return _chatMarkHeld;`);
const mark = make({ createElement: (t) => new El(t) }, async (p, o) => { calls.push([p, o.method, o.body.do]); if (refuse) throw new Error('Only who moderates this room can do that'); return {}; }, (t) => calls.push(['toast', t]));

(async () => {
    const row = new El('div'); row.dataset.msgId = '77';
    mark(row, 'word');
    assert.ok(row.classList.contains('chat-msg-held'));
    assert.match(row.kids[0].kids[0].textContent, /^Hidden from viewers: racist or hateful words$/);
    mark(row, 'sender');
    assert.strictEqual(row.kids.length, 1, 'marked again: one bar');
    mark(row, 'word');
    const buttons = () => row.kids[0].querySelectorAll('button');
    const press = (label) => buttons().find((b) => b.textContent === label).on.click({ stopPropagation() {} });
    assert.deepStrictEqual(buttons().map((b) => b.textContent), ['Show', 'Delete']);
    refuse = true; await press('Show');
    assert.ok(row.classList.contains('chat-msg-held') && buttons().every((b) => !b.disabled), 'refused: still held, can be pressed again');
    refuse = false; await press('Show');
    assert.ok(!row.classList.contains('chat-msg-held') && !row.kids.length, 'let through: an ordinary row');
    mark(row, 'word'); await press('Delete');
    assert.ok(row.gone);
    assert.deepStrictEqual(calls.filter((c) => c[1] === 'POST').map((c) => [c[0], c[2]]), [['/chat/held/77', 'show'], ['/chat/held/77', 'show'], ['/chat/held/77', 'delete']]);

    assert.match(from('buildChatMessageEl'), /if \(msg\.held && msg\.held\.why\) _chatMarkHeld\(el, msg\.held\.why\);\s+return el;/, 'every surface draws it');
    assert.match(chat, /case 'chat_held': \{/, 'and hears of a change');
    assert.match(from('_friendlyHides'), /\|\| msg\.held\)/, 'the Friendly filter never folds a held row away');
    console.log('chat held rows: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
