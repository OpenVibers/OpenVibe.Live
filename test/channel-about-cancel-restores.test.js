'use strict';
/**
 * About editor: Cancel, and closing the editor with the pencil, put back the bio, panels and AI overview choice it
 * opened with. The view then shows what visitors see, and a later Save sends that, not the cancelled edits. Runs the
 * real editor functions from public/js/app-channel.js with the view and editor drawing stubbed.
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
// The About state as the file declares it (every top-level `let _about…` and the widths list).
const state = src.split('\n').filter((l) => /^(let _about\w+ =|const ABOUT_WIDTHS =)/.test(l)).join('\n');

const views = [];
const puts = [];
let putGate = null;
let fetchGate = null;
const ctx = {
    Math, Number, String, JSON, Array, Promise, Error,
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
        'uploadAboutPanelImage', 'saveAboutInline'].map(extract).join('\n'),
    // Drawing is not under test: the view records what it would show.
    'function _renderAboutView() { globalThis.__view({ bio: _aboutBio, panels: JSON.parse(JSON.stringify(_aboutPanels)), aiPref: _aboutAiPref, edit: _aboutEditMode }); }',
    'function _renderAboutEdit() {}',
    'function _markAboutDirty() { _aboutDirty = true; }',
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

    console.log('channel-about-cancel-restores: Cancel and the pencil put back the About the editor opened with');
})().catch((e) => { console.error(e); process.exit(1); });
