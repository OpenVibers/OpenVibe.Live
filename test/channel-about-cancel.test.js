'use strict';
// A cancelled About draft must not become the displayed public text. The real editor's local state
// and its Save receipts, over invented text/panels and a stand-in renderer; no service or upload runs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../public/js/app-channel.js'), 'utf8');
const start = source.indexOf('let _aboutPanels = [];');
const end = source.indexOf('// Native drag-and-drop reordering');
assert.ok(start > 0 && end > start);
let waiting, refuse = false, view;
const ctx = {
    window: {}, currentUser: null, currentChannelUsername: 'fixture',
    document: { getElementById: () => ({ classList: { toggle() {} } }) },
    toast() {},
    api: async () => { if (refuse) throw new Error('fixture refusal'); if (waiting) await waiting; return {}; },
    drawn: state => { view = JSON.parse(state); },
};
vm.createContext(ctx);
vm.runInContext(`${source.slice(start, end)}
_renderAboutEdit = function () {};
_renderAboutView = function () { drawn(JSON.stringify({ bio: _aboutBio, panels: _aboutPanels, pref: _aboutAiPref })); };
this.channel = (bio, panels, pref = 'auto') => _renderChannelAbout({ username: 'fixture', viewer_can_edit_about: true, bio, panels, ai_overview_pref: pref });
this.open = toggleAboutEdit;
this.cancel = cancelAboutEdit;
this.save = saveAboutInline;
this.editing = () => _aboutEditMode;
this.panels = () => _aboutPanels;
this.edit = (bio, title, pref) => { _aboutBio = bio; _aboutPanels[0].title = title; _aboutAiPref = pref; _markAboutDirty(); };
this.remove = removeAboutPanel;
this.add = addAboutPanel;
this.reverse = () => { _aboutPanels.reverse(); _markAboutDirty(); };
`, ctx);
const turn = () => new Promise(resolve => setImmediate(resolve));
const show = (bio, titles, pref) => {
    assert.equal(view.bio, bio, 'the displayed bio is the last acknowledged text');
    assert.deepEqual(view.panels.map(p => p.title), titles, 'the displayed panels are the acknowledged order and text');
    assert.equal(view.pref, pref, 'the displayed overview preference was not changed by Cancel');
};
(async () => {
    ctx.channel('Original', [{ title: 'First', body: 'Original text' }, { title: 'Second' }]);
    const originalPanel = ctx.panels()[0];
    ctx.open();
    ctx.edit('Draft', 'Edited', 'hide');
    ctx.reverse();
    ctx.remove(0);
    ctx.add('info');
    ctx.cancel();
    assert.equal(ctx.editing(), false);
    show('Original', ['First', 'Second'], 'auto');
    assert.equal(ctx.panels()[0], originalPanel, 'restoring the snapshot keeps the original panel identity');
    assert.equal(view.panels[0].body, 'Original text');
    ctx.open();
    ctx.edit('Toggle draft', 'Toggle panel', 'hide');
    ctx.open(); // closing the editor through its toggle follows the same Cancel path
    show('Original', ['First', 'Second'], 'auto');
    ctx.cancel(); // repeating Cancel is harmless
    show('Original', ['First', 'Second'], 'auto');

    // A successful Save becomes the next Cancel baseline.
    ctx.open();
    ctx.edit('Saved', 'Saved panel', 'show');
    await ctx.save();
    show('Saved', ['Saved panel', 'Second'], 'show');
    ctx.open();
    ctx.edit('Unsent', 'Unsent panel', 'hide');
    ctx.cancel();
    show('Saved', ['Saved panel', 'Second'], 'show');

    // If Save A is acknowledged while a newer edit B stays open, Cancel discards only B.
    ctx.open();
    ctx.edit('A', 'Panel A', 'auto');
    let accept;
    waiting = new Promise(resolve => { accept = resolve; });
    const saved = ctx.save();
    await turn();
    ctx.edit('B', 'Panel B', 'hide');
    accept();
    await saved;
    waiting = null;
    assert.equal(ctx.editing(), true);
    ctx.cancel();
    show('A', ['Panel A', 'Second'], 'auto');

    // A refusal must not become the next Cancel baseline.
    ctx.open();
    ctx.edit('Refused', 'Refused panel', 'hide');
    refuse = true;
    await ctx.save();
    refuse = false;
    assert.equal(ctx.editing(), true);
    ctx.cancel();
    show('A', ['Panel A', 'Second'], 'auto');

    // A new channel render replaces the old editor and its snapshot.
    ctx.open();
    ctx.edit('Old channel draft', 'Old panel', 'hide');
    ctx.channel('Other', [{ title: 'Other panel' }], 'show');
    ctx.cancel();
    show('Other', ['Other panel'], 'show');
    console.log('channel-about-cancel: restored draft, saved baseline, newer edits, refusal and channel replacement');
})().catch(err => { console.error(err); process.exitCode = 1; });
