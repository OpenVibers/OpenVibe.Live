'use strict';
// The About editor on the channel page (public/js/app-channel.js), run against a small stand-in DOM: once something
// is changed the Save button stays, also after the editor redraws for a panel picture that was uploaded or removed,
// so the bio, the panels and the picture can be saved. Opening the editor, a save that worked and Cancel start clean.
//   node test/channel-about-save-stays.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/app-channel.js'), 'utf8');
const start = src.indexOf('let _aboutPanels = [];');
const end = src.indexOf('// Native drag-and-drop reordering');
assert.ok(start > 0 && end > start, 'the About editor code is where this test looks for it');

let saveVisible = false;
let html = '';
const saveBtn = { classList: { toggle: (name, on) => { if (name === 'is-visible') saveVisible = !!on; } } };
let uploadAnswer = null;
const saves = [];
const toasts = [];
const ctx = {
    window: {},
    document: {
        getElementById: (id) => {
            if (id === 'ch-about-content') return { set innerHTML(v) { html = v; } };
            if (id === 'ch-about-save-btn') return saveBtn;
            return null;
        },
    },
    esc: (s) => String(s),
    toast: (msg, kind) => toasts.push({ msg, kind }),
    localStorage: { getItem: () => 'tok' },
    FormData: class { append() {} },
    API: '',
    fetch: () => uploadAnswer,
    api: async (url, opts) => { saves.push({ url, opts }); return {}; },
    currentUser: null,
    currentChannelUsername: 'ann',
};
vm.createContext(ctx);
vm.runInContext(`${src.slice(start, end)}
_wireAboutDrag = function () {};
_renderAboutView = function () {};
this.open = (panels) => { _aboutCanEdit = true; _aboutEditMode = false; _aboutPanels = panels.map(_normalizeAboutPanel); toggleAboutEdit(); };
this.setBio = (v) => { _aboutBio = v; _markAboutDirty(); };
this.panels = () => _aboutPanels;
this.run = (code) => eval(code);
this.upload = uploadAboutPanelImage;
this.save = saveAboutInline;
this.cancel = cancelAboutEdit;
`, ctx);

const answer = (url) => { uploadAnswer = Promise.resolve({ ok: true, json: async () => ({ url }) }); };
const removeImageClick = () => {
    const m = html.match(/onclick="([^"]*)">Remove image</);
    assert.ok(m, 'the editor shows Remove image');
    return m[1];
};

(async () => {
    // Opening the editor: nothing to save yet.
    ctx.open([{ title: 'Schedule', body: 'Mondays', image: '' }]);
    assert.strictEqual(saveVisible, false, 'a freshly opened editor has nothing to save');

    // The bio is edited, then a picture is uploaded to the panel: the editor redraws and Save is still there.
    ctx.setBio('New bio');
    assert.strictEqual(saveVisible, true);
    answer('https://cdn.test/panel.png');
    await ctx.upload(0, { files: [{ name: 'p.png' }], value: 'p.png' });
    assert.strictEqual(ctx.panels()[0].image, 'https://cdn.test/panel.png');
    assert.strictEqual(saveVisible, true, 'Save stays after the upload redraws the editor');

    // An upload alone is a change too.
    ctx.open([{ title: 'Schedule', body: 'Mondays', image: '' }]);
    assert.strictEqual(saveVisible, false);
    answer('https://cdn.test/only.png');
    await ctx.upload(0, { files: [{ name: 'p.png' }], value: 'p.png' });
    assert.strictEqual(saveVisible, true, 'an uploaded picture can be saved');

    // Remove image: the button's own click.
    ctx.open([{ title: 'Schedule', body: 'Mondays', image: 'https://cdn.test/old.png' }]);
    assert.strictEqual(saveVisible, false);
    ctx.run(removeImageClick());
    assert.strictEqual(ctx.panels()[0].image, '');
    assert.strictEqual(saveVisible, true, 'Save stays after Remove image redraws the editor');

    // A save that worked ends the changes: the next editor opens clean.
    await ctx.save();
    assert.strictEqual(saves.length, 1);
    assert.match(saves[0].url, /\/streams\/channel\/ann\/about$/);
    assert.deepStrictEqual(JSON.parse(saves[0].opts.body.panels).map((p) => p.image), ['']);
    ctx.open([{ title: 'Schedule', body: 'Mondays', image: '' }]);
    assert.strictEqual(saveVisible, false, 'after a save the editor opens with nothing to save');

    // Cancel ends them too; an upload that lands after Cancel changes nothing.
    ctx.setBio('Not kept');
    let land;
    uploadAnswer = new Promise((r) => { land = r; });
    const late = ctx.upload(0, { files: [{ name: 'p.png' }], value: 'p.png' });
    ctx.cancel();
    land({ ok: true, json: async () => ({ url: 'https://cdn.test/late.png' }) });
    await late;
    assert.strictEqual(ctx.panels()[0].image, '', 'a picture that comes back after Cancel is not put in');
    ctx.open([{ title: 'Schedule', body: 'Mondays', image: '' }]);
    assert.strictEqual(saveVisible, false, 'after Cancel the editor opens with nothing to save');
    assert.deepStrictEqual(toasts.filter((t) => t.kind === 'error'), []);

    process.stdout.write('channel-about-save-stays: all passed\n');
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
