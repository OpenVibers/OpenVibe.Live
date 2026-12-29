'use strict';
/**
 * About editor: Cancel, and closing the editor with the pencil, put back the bio, panels and AI overview choice it
 * opened with. The view then shows what visitors see, and a later Save sends that, not the cancelled edits. A save
 * answered while the editor is open leaves the open edits alone, and Cancel there puts back the About that save stored.
 * Runs the real editor functions from public/js/app-channel.js with the view and editor drawing stubbed.
 *
 *   node test/channel-about-cancel-restores.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
function extract(name) {
    const m = new RegExp('(?:async )?function ' + name + '\\(').exec(src);
    assert.ok(m, name + '() must exist');
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error('unbalanced ' + name);
}
// The About state as the file declares it (every top-level `let _about…`, the widths list and the upload map).
const state = src.split('\n').filter((l) => /^(let _about\w+ =|const (ABOUT_WIDTHS|_aboutPanelUploads) =)/.test(l)).join('\n');

const views = [];
const puts = [];
let putGate = null;
let fetchGate = null;
const ctx = {
    Math, Number, String, JSON, Array, Promise, Error, WeakMap,
    console: { log() {}, warn() {}, error() {} },
    document: { getElementById: (id) => (id === 'ch-about-content' ? { innerHTML: '' } : null) },
    currentUser: { id: 7, username: 'ana' },
    currentChannelUsername: 'ana',
    API: '',
    localStorage: { getItem: () => null },
    FormData: class { append() {} },
    toast: () => {},
    api: async (url, opts) => { puts.push(opts.body); if (putGate) await putGate; return {}; },
    fetch: async () => { await fetchGate; return { ok: true, json: async () => ({ url: '/img/late.png' }) }; },
};
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext([
    state,
    ['_normalizeAboutPanel', '_renderChannelAbout', 'toggleAboutEdit', 'cancelAboutEdit', 'removeAboutPanel',
        'uploadAboutPanelImage', '_aboutSnapshot', 'saveAboutInline', '_sendAboutSave', '_markAboutDirty'].map(extract).join('\n'),
    // Drawing is not under test: the view records what it would show.
    'function _renderAboutView() { globalThis.__view({ bio: _aboutBio, panels: JSON.parse(JSON.stringify(_aboutPanels)), aiPref: _aboutAiPref, edit: _aboutEditMode }); }',
    'function _renderAboutEdit() {}',
    'function _updateAboutSaveBtn() {}',
].join('\n'), ctx);
ctx.__view = (v) => views.push(JSON.parse(JSON.stringify(v))); // into this realm, for deepStrictEqual
const run = (code) => vm.runInContext(code, ctx);
const now = () => JSON.parse(run('JSON.stringify({ bio: _aboutBio, panels: _aboutPanels, aiPref: _aboutAiPref, edit: _aboutEditMode })'));

const ORIGINAL = { bio: 'Old bio', panels: [{ title: 'Keep me', body: 'Rules', image: '', link: '', type: 'info', width: 'md' }], aiPref: 'auto' };
run(`_renderChannelAbout({ username: 'ana', viewer_can_edit_about: true, bio: 'Old bio', ai_overview: 'An AI note',
    ai_overview_pref: 'auto', panels: JSON.stringify([{ title: 'Keep me', body: 'Rules' }]) })`);
assert.deepStrictEqual(now(), { ...ORIGINAL, edit: false }, 'the About loads');

(async () => {
    // 1. Cancel: bio changed, a panel deleted, the AI overview switched off.
    run('toggleAboutEdit()');
    assert.strictEqual(now().edit, true, 'the editor opens');
    run("_aboutBio = 'Unsaved bio'; removeAboutPanel(0); _aboutAiPref = 'hide';");
    run('cancelAboutEdit()');
    assert.deepStrictEqual(views[views.length - 1], { ...ORIGINAL, edit: false }, 'after Cancel the view shows the About as it was');

    // 2. Closing with the pencil does the same.
    run('toggleAboutEdit()');
    run("_aboutBio = 'Pencil bio'; _aboutPanels[0].title = 'Changed in place';");
    run('toggleAboutEdit()');
    assert.deepStrictEqual(views[views.length - 1], { ...ORIGINAL, edit: false }, 'after the pencil closes the editor the view shows the About as it was');

    // 3. Opened again, the editor holds the kept About, and Save sends it.
    run('toggleAboutEdit()');
    assert.deepStrictEqual(now(), { ...ORIGINAL, edit: true }, 'the editor opens on the kept About');
    await run('saveAboutInline()');
    const body = JSON.parse(JSON.stringify(puts[puts.length - 1]));
    assert.strictEqual(body.bio, 'Old bio');
    assert.deepStrictEqual(JSON.parse(body.panels).map((p) => p.title), ['Keep me'], 'Save keeps the panel');
    assert.strictEqual(body.ai_overview_pref, 'auto');

    // 4. Cancel pressed while a save is on its way: the view ends on what was stored.
    let release;
    putGate = new Promise((r) => { release = r; });
    run('toggleAboutEdit()');
    run("_aboutBio = 'Stored bio';");
    const saving = run('saveAboutInline()');
    run('cancelAboutEdit()');
    release();
    await saving;
    putGate = null;
    assert.strictEqual(views[views.length - 1].bio, 'Stored bio', 'the view shows the bio the server stored');

    // 5. A panel picture that finishes uploading after Cancel is not put in.
    let done;
    fetchGate = new Promise((r) => { done = r; });
    run('toggleAboutEdit()');
    const uploading = vm.runInContext('uploadAboutPanelImage(0, { files: [{}], value: "x" })', ctx);
    run('cancelAboutEdit()');
    done();
    await uploading;
    assert.strictEqual(now().panels[0].image, '', 'a late upload after Cancel changes nothing');

    // 6. A save whose answer comes after the page moved to another channel leaves that channel's About alone: the
    // other channel does not show this one's bio, and its own editor would not open on it.
    putGate = new Promise((r) => { release = r; });
    run('toggleAboutEdit()');
    run("_aboutBio = 'Ana late bio';");
    const accountBio = ctx.currentUser.bio;
    const late = run('saveAboutInline()');
    run(`currentChannelUsername = 'bo'; _renderChannelAbout({ username: 'bo', viewer_can_edit_about: true, bio: 'Bo bio',
        ai_overview_pref: 'hide', panels: JSON.stringify([{ title: 'Bo panel' }]) })`);
    release();
    await late;
    putGate = null;
    assert.strictEqual(puts[puts.length - 1].bio, 'Ana late bio', 'the save was sent');
    assert.deepStrictEqual({ bio: now().bio, titles: now().panels.map((p) => p.title), aiPref: now().aiPref },
        { bio: 'Bo bio', titles: ['Bo panel'], aiPref: 'hide' }, "the other channel's About is untouched by the late save");
    assert.strictEqual(views[views.length - 1].bio, 'Bo bio', "the view still shows the other channel's bio");
    assert.notStrictEqual(accountBio, 'Ana late bio');
    assert.strictEqual(ctx.currentUser.bio, 'Ana late bio', "the account's bio follows its own channel's save, as main does");

    // 7. Cancel, then the editor opened again and edited while a save is on its way: the open edits stay (an older
    // session's answer changes nothing in the editor), and Cancel there puts back what the save stored.
    run(`currentChannelUsername = 'ana'; _renderChannelAbout({ username: 'ana', viewer_can_edit_about: true, bio: 'Old bio',
        ai_overview_pref: 'auto', panels: JSON.stringify([{ title: 'Keep me', body: 'Rules' }]) })`);
    putGate = new Promise((r) => { release = r; });
    run('toggleAboutEdit()');
    run("_aboutBio = 'Sent bio'; _markAboutDirty();");
    const sent7 = run('saveAboutInline()');
    run('cancelAboutEdit()');
    run('toggleAboutEdit()');
    run("_aboutBio = 'Typing again'; _markAboutDirty();");
    release();
    await sent7;
    putGate = null;
    assert.deepStrictEqual({ bio: now().bio, edit: now().edit }, { bio: 'Typing again', edit: true }, 'the reopened editor keeps its edits');
    run('cancelAboutEdit()');
    assert.strictEqual(views[views.length - 1].bio, 'Sent bio', 'Cancel there shows the bio the server stored');

    // 8. Changed while the save was on its way, in the same editor: the editor stays open with its change, and Cancel
    // puts back what that save stored, not the About the editor opened with.
    putGate = new Promise((r) => { release = r; });
    run('toggleAboutEdit()');
    run("_aboutBio = 'Saved first'; _markAboutDirty();");
    const sent8 = run('saveAboutInline()');
    run("_aboutBio = 'Then changed'; _markAboutDirty();");
    release();
    await sent8;
    putGate = null;
    assert.deepStrictEqual({ bio: now().bio, edit: now().edit }, { bio: 'Then changed', edit: true }, 'the newer change stays open');
    run('cancelAboutEdit()');
    assert.strictEqual(views[views.length - 1].bio, 'Saved first', 'Cancel shows the bio that save stored');

    console.log('channel-about-cancel-restores: Cancel and the pencil put back the About the editor opened with');
})().catch((e) => { console.error(e); process.exit(1); });
