'use strict';
// The About editor on the channel page (public/js/app-channel.js), run against a small stand-in DOM: once something
// is changed the Save button stays, also after the editor redraws for a panel picture that was uploaded or removed,
// so the bio, the panels and the picture can be saved. Opening the editor, a save that worked and Cancel start clean.
// A picture belongs to the editor session and the panel request it was chosen in: one that lands after Cancel and a
// reopen of the same panels, or after a newer pick for the panel, is dropped. A save's answer only closes the editor
// for the revision it sent; a change made while it was on its way stays open and unsaved.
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
const pendingUploads = [];   // when uploadAnswer is null, each upload waits here for its own answer
let saveAnswer = null;       // a promise to hold the next save, or null to answer at once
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
    fetch: () => {
        if (uploadAnswer) return uploadAnswer;
        return new Promise((resolve) => pendingUploads.push(resolve));
    },
    api: async (url, opts) => { saves.push({ url, opts }); if (saveAnswer) { const a = saveAnswer; saveAnswer = null; await a; } return {}; },
    currentUser: null,
    currentChannelUsername: 'ann',
};
vm.createContext(ctx);
vm.runInContext(`${src.slice(start, end)}
_wireAboutDrag = function () {};
_renderAboutView = function () {};
this.open = (panels) => { _aboutCanEdit = true; _aboutEditMode = false; _aboutPanels = panels.map(_normalizeAboutPanel); toggleAboutEdit(); };
this.reopen = () => toggleAboutEdit();
this.editing = () => _aboutEditMode;
this.bio = () => _aboutBio;
this.setBio = (v) => { _aboutBio = v; _markAboutDirty(); };
this.panels = () => _aboutPanels;
this.run = (code) => eval(code);
this.upload = uploadAboutPanelImage;
this.save = saveAboutInline;
this.cancel = cancelAboutEdit;
`, ctx);

const answer = (url) => { uploadAnswer = Promise.resolve({ ok: true, json: async () => ({ url }) }); };
const picked = () => ({ files: [{ name: 'p.png' }], value: 'p.png' });
const landed = (url) => ({ ok: true, json: async () => ({ url }) });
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

    // cancel-reopen: the same retained panel (no fresh copy on reopen). A picture chosen before Cancel lands after
    // the editor is open again: it belongs to the cancelled session, so the panel stays empty and there is nothing to save.
    uploadAnswer = null;
    ctx.open([{ title: 'Schedule', body: 'Mondays', image: '' }]);
    const kept = ctx.panels()[0];
    const cancelled = ctx.upload(0, picked());
    ctx.cancel();
    ctx.reopen();
    assert.strictEqual(ctx.editing(), true);
    assert.strictEqual(ctx.panels()[0], kept, 'the reopened editor has the very same panel');
    pendingUploads.shift()(landed('https://cdn.test/cancelled.png'));
    await cancelled;
    assert.strictEqual(kept.image, '', 'a picture from the cancelled session is not put into the reopened editor');
    assert.strictEqual(saveVisible, false, 'the reopened editor has nothing to save');

    // reversed-images: A is picked, then B for the same panel; B's answer comes first, A's later. B is the choice.
    const first = ctx.upload(0, picked());
    const second = ctx.upload(0, picked());
    const [answerA, answerB] = pendingUploads.splice(0, 2);
    answerB(landed('https://cdn.test/B.png'));
    await second;
    answerA(landed('https://cdn.test/A.png'));
    await first;
    assert.strictEqual(kept.image, 'https://cdn.test/B.png', 'the newest pick for the panel wins, whatever order the answers come in');
    assert.strictEqual(saveVisible, true);

    // Remove image after a pick that is still going up: the removal is the newest choice.
    const going = ctx.upload(0, picked());
    ctx.run(removeImageClick());
    pendingUploads.shift()(landed('https://cdn.test/after-remove.png'));
    await going;
    assert.strictEqual(kept.image, '', 'a picture that lands after Remove image is not put back');

    // late-save: Save sends A; B is typed while the answer is on its way. The answer acknowledges A only: the editor
    // stays open, B is still there and Save still shows, and the next save sends B.
    ctx.setBio('A');
    let ack;
    saveAnswer = new Promise((r) => { ack = r; });
    const sent = saves.length;
    const saving = ctx.save();
    assert.strictEqual(saves[sent].opts.body.bio, 'A');
    ctx.setBio('B');
    ack();
    await saving;
    assert.strictEqual(ctx.editing(), true, 'a change made during the save keeps the editor open');
    assert.strictEqual(ctx.bio(), 'B');
    assert.strictEqual(saveVisible, true, 'B is not saved yet, so Save still shows');
    assert.ok(toasts.some((t) => /newer changes are not saved/.test(t.msg)), 'the answer says the newer changes are not saved');
    await ctx.save();
    assert.strictEqual(saves[saves.length - 1].opts.body.bio, 'B');
    assert.strictEqual(ctx.editing(), false, 'the save of the newest revision closes the editor');
    assert.deepStrictEqual(toasts.filter((t) => t.kind === 'error'), []);

    process.stdout.write('channel-about-save-stays: all passed\n');
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
