'use strict';
/**
 * The owner, 12-14, of the studio's chat box on a phone: "you can make it so the user can use emote menu even when not
 * focused … just dont show keyboard or force focus on text area so then the user can easily do emote menu -> spam some shit
 * a few times -> send button with ease". Picking an emote focused the box every time (up came the keyboard), it never told
 * the composer (whose Send starts disabled), and sending focused the box again.
 * Seen in headless Chrome on a touch phone (live-phone-harness/emoteflow.js): emote button, three emotes, Send: no focus
 * event on the box at all, Send woke after the first emote, and "PogU LUL catJAM" went out on the chat socket.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const emotes = read('public/js/emotes.js');
const fn = (src, name) => {
    const at = src.search(new RegExp(`\\nfunction ${name}\\(`));
    assert.ok(at >= 0, `${name} is there`);
    let i = src.indexOf('{', at), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(at, i + 1);
};

function box(value, focusedBox) {
    const input = { id: 'bc-chat-input', value, selectionStart: 0, focused: 0, events: [], sel: null,
        focus() { this.focused++; ctx.document.activeElement = this; }, setSelectionRange(a) { this.sel = a; }, dispatchEvent(e) { this.events.push(e.type); } };
    const ctx = {
        Event: class { constructor(t) { this.type = t; } },
        document: { activeElement: focusedBox ? input : null, getElementById: (id) => (id === 'bc-chat-input' ? input : null) },
        _getPickerEls: () => ({ picker: { dataset: { targetInput: 'bc-chat-input' } } }),
        _emotePickerTarget: 'bc-chat-input',
    };
    vm.createContext(ctx);
    vm.runInContext(`let _emoteKeepFocus = ${focusedBox ? 'true' : 'false'};\n${fn(emotes, 'insertEmote')}\nthis.insertEmote = insertEmote;`, ctx);
    return { input, ctx };
}

// Not typing, on a touch screen: three emotes, no focus, each at the end, the composer told each time.
let t = box('', false);
t.ctx.insertEmote('PogU'); t.ctx.insertEmote('LUL'); t.ctx.insertEmote('catJAM');
assert.strictEqual(t.input.value, 'PogU LUL catJAM', 'the emotes go in, one space apart');
assert.strictEqual(t.input.focused, 0, 'the box never takes focus: no keyboard');
assert.deepStrictEqual(t.input.events, ['input', 'input', 'input'], "the composer hears each one (its Send starts disabled)");

// Typing (the box has focus): the emote goes at the cursor and the box keeps focus.
t = box('hi there', true);
t.input.selectionStart = 2;
t.ctx.insertEmote('Kappa');
assert.strictEqual(t.input.value, 'hi Kappa there');
assert.ok(t.input.focused >= 1 && t.input.sel === 'hi Kappa'.length, 'typing keeps its focus, the cursor after the emote');

// The menu decides once, when it opens: a mouse, or a box already focused, keeps focus; a finger on a resting box does not.
const toggle = fn(emotes, 'toggleEmotePicker');
assert.ok(/_emoteKeepFocus = !_emoteTouch\(\) \|\| document\.activeElement === document\.getElementById\(inputId \|\| 'chat-input'\);/.test(toggle), 'decided when the menu opens');
assert.ok(/picker\.addEventListener\('pointerdown', \(e\) => \{ if \(e\.pointerType !== 'mouse' && !e\.target\.closest\('input, textarea, select'\)\) e\.preventDefault\(\); \}\);/.test(toggle), "a finger in the menu leaves focus where it is (its search field excepted)");

// Sending does not raise a phone's keyboard either.
const chat = read('public/js/chat.js');
const send = fn(chat, 'sendChat');
assert.ok(/if \(!touch \|\| document\.activeElement === input\) input\.focus\(\);/.test(send), 'Send focuses the box only with a mouse or when it had focus');
assert.ok(!/\n\s*input\.focus\(\);\n\s*clearChatReply\(\);/.test(send), 'no unconditional focus after sending');

console.log('emote-no-keyboard: emotes go in without focus or keyboard, the composer hears them, Send raises no keyboard');
