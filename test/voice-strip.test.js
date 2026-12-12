'use strict';
// The voice strip above Chat's app on /chat (12-12, the owner: "ugly style and layout … wasted space"): a channel is a
// chip a keyboard can press, its kind a glyph with its words kept for screen readers, its count shown only when someone
// is in it; the strip is one 44 px row with no box of its own.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/voice-channels.js'), 'utf8');
const start = src.indexOf('function vcChannelItem(');
const end = src.indexOf('\nfunction vcSelectChannel(');
assert.ok(start > 0 && end > start, 'vcChannelItem is where the test expects it');

class El {
    constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.style = {}; this.className = ''; this.cls = new Set(); this.classList = { add: (c) => this.cls.add(c) }; this._text = ''; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    append(...n) { this.children.push(...n); }
    appendChild(n) { this.children.push(n); return n; }
    set textContent(v) { this._text = String(v); }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set innerHTML(v) { this._html = v; }
    find(cls) { if (String(this.className).split(' ').includes(cls)) return this; for (const c of this.children) { const f = c.find && c.find(cls); if (f) return f; } return null; }
}
const ctx = { document: { createElement: (t) => new El(t) }, picked: [] };
vm.createContext(ctx);
vm.runInContext(`${src.slice(start, end)}\nfunction vcSelectChannel(id) { picked.push(id); }\nthis.item = vcChannelItem;`, ctx);

const empty = ctx.item({ id: 'pub', name: 'Public', mode: 'cam_optional', permanent: true, participantCount: 0, participants: [] }, null);
assert.strictEqual(empty.getAttribute('role'), 'button', 'a channel is a button');
assert.strictEqual(empty.tabIndex, 0, 'a keyboard reaches it');
assert.match(empty.getAttribute('aria-label'), /^Join Public, voice\+cam, 0 in it$/);
const mode = empty.find('vc-channel-mode');
assert.ok(mode && mode.find('vc-mode-text') && mode.find('vc-mode-text').textContent === 'Voice+Cam', 'the kind keeps its words for screen readers');
assert.ok(mode.children.some((c) => /fa-video/.test(c.className)), 'and shows as a glyph');
assert.ok(mode.title, 'and says itself in a tooltip');
assert.ok(empty.find('vc-channel-count').cls.has('is-empty'), 'an empty channel marks its count so the strip can hide it');
let pressed = false;
empty.onkeydown({ key: 'Enter', preventDefault: () => { pressed = true; } });
assert.ok(pressed && ctx.picked[0] === 'pub', 'Enter joins it');

const busy = ctx.item({ id: 'h', name: 'Hangout', mode: 'mic', participantCount: 2, participants: [{ peerId: 1, displayName: 'Ana' }, { peerId: 2, displayName: 'Bo' }] }, 'h');
assert.ok(!busy.find('vc-channel-count').cls.has('is-empty'));
assert.match(busy.getAttribute('aria-label'), /^In Hangout, voice, 2 in it$/);
assert.ok(busy.find('vc-channel-mode').children.some((c) => /fa-microphone/.test(c.className)));

const css = fs.readFileSync(path.join(__dirname, '../public/css/features/chatpage.css'), 'utf8');
assert.match(css, /\.vc-sidebar:not\(:has\(> \.vc-connected-panel\.is-open\)\) \{\s*gap: 8px; min-height: 44px; padding: 0; background: none; border: 0;/, 'the strip has no box of its own');
assert.match(css, /\.vc-channel-count\.is-empty \{ display: none; \}/, 'no "0" on an empty channel');
assert.match(css, /\.vc-mode-text \{ position: absolute; width: 1px;/, 'the kind\'s words are for screen readers in the strip');
console.log('voice strip: all checks passed');
