'use strict';
// About saves wait their turn (public/js/app-channel.js saveAboutInline): a save sends the social links as they were
// when its Save was pressed. The real socials editor (public/js/channel-socials.js) changes its link objects in place
// as the owner types, so a save that only kept a reference would send links typed after its Save, ones nobody saved.
// Here: A is on its way, the owner edits a link to B and presses Save, then types C before A is answered. B's request
// carries B's link, not C.
//   node test/channel-about-save-socials-snapshot.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const channelSrc = fs.readFileSync(path.join(__dirname, '../public/js/app-channel.js'), 'utf8');
const start = channelSrc.indexOf('let _aboutPanels = [];');
const end = channelSrc.indexOf('// Native drag-and-drop reordering');
assert.ok(start > 0 && end > start, 'the About editor code is where this test looks for it');
const socialsSrc = fs.readFileSync(path.join(__dirname, '../public/js/channel-socials.js'), 'utf8');

const socialsHost = { innerHTML: '' };
const sent = [];     // each PUT's body, serialized when it leaves (as api() in app.js does)
const held = [];
const ctx = {
    window: {},
    document: {
        getElementById: (id) => {
            if (id === 'ch-about-socials-edit') return socialsHost;
            if (id === 'ch-about-content') return { innerHTML: '' };
            if (id === 'ch-about-save-btn') return { classList: { toggle() {} } };
            return null;
        },
    },
    esc: (s) => String(s),
    toast: () => {},
    localStorage: { getItem: () => 'tok' },
    fetch: async () => ({ json: async () => ({ platforms: [] }) }),
    api: (url, opts) => {
        if (!opts || opts.method !== 'PUT') return Promise.resolve({});
        sent.push(JSON.parse(JSON.stringify(opts.body)));
        return new Promise((resolve) => held.push(() => resolve({})));
    },
    currentUser: { id: 7, username: 'ann', bio: '' },
    currentChannelUsername: 'ann',
    URL,
};
vm.createContext(ctx);
vm.runInContext(socialsSrc, ctx);
ctx.ChannelSocials = ctx.window.ChannelSocials;
vm.runInContext(`${channelSrc.slice(start, end)}
_wireAboutDrag = function () {};
_renderAboutView = function () {};
this.open = () => {
    _aboutCanEdit = true; _aboutIsOwner = true; _aboutEditMode = false;
    _aboutCh = { username: 'ann', social_links: [{ kind: 'x', url: 'https://x.test/A', label: '' }], social_links_editor: {} };
    toggleAboutEdit();
};
this.save = saveAboutInline;
this.cancel = cancelAboutEdit;
this.setBio = (v) => { _aboutBio = v; _markAboutDirty(); };
`, ctx);

const turn = () => new Promise((r) => setImmediate(r));
// The owner types into the first link's URL field of the real editor.
const typeUrl = (value) => socialsHost.oninput({
    target: { dataset: { f: 'url' }, type: 'text', value, closest: (sel) => (sel === '.ch-social-row' ? { dataset: { i: '0' }, querySelector: () => ({}) } : null) },
});

(async () => {
    ctx.open();
    await turn();
    assert.strictEqual(typeof socialsHost.oninput, 'function', 'the real socials editor is drawn');

    ctx.setBio('A');
    const saveA = ctx.save();
    await turn();
    assert.strictEqual(sent.length, 1, 'A is on its way');

    typeUrl('https://x.test/B');
    ctx.setBio('B');
    const saveB = ctx.save();
    typeUrl('https://x.test/C');   // typed after Save B, never saved

    held.shift()();
    await saveA;
    await turn();
    assert.strictEqual(sent.length, 2, 'B goes once A is answered');
    assert.strictEqual(sent[1].bio, 'B');
    assert.strictEqual(sent[1].social_links.links[0].url, 'https://x.test/B',
        'the waiting save sends the link as it was when its Save was pressed, not what was typed since');
    held.shift()();
    await saveB;

    process.stdout.write('channel-about-save-socials-snapshot: all passed\n');
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
