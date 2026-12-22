'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const read = name => fs.readFileSync(path.join(__dirname, '../public/js', name), 'utf8');
const app = read('app.js');
const player = read('stream-player.js');
function section(source, start, end) {
    const first = source.indexOf(start), last = source.indexOf(end, first);
    assert.ok(first >= 0 && last > first, start);
    return source.slice(first, last);
}
const tick = () => new Promise(resolve => setImmediate(resolve));

async function editor(user = 7) {
    const { document, CustomEvent, Event } = parseHTML(`<html><body>
        <a href="https://openvibe.video/c/42"></a><article data-clip-id="42"><video></video></article>
        <div data-sel-type="clip" data-sel-id="42"></div><a href="https://openvibe.video/c/420"></a>
    </body></html>`);
    const media = Object.getPrototypeOf(document.createElement('video'));
    media.play = async () => {};
    media.pause = () => {};
    document.cookie = '';
    const store = new Map([['ov-clip-delete-v2', 'left over']]);
    if (user) store.set('token', String(user));
    const calls = [], notices = [];
    const server = { creatorMayDelete: true, exists: true };
    // A regular viewer clipped someone else's stream. The channel can revoke creator deletion
    // between the detail read and the write. A public clip gives a visible refusal.
    const fetch = async (url, options = {}) => {
        const method = options.method || 'GET';
        const actor = options.headers?.Authorization;
        const allowed = actor === 'Bearer 7' && server.creatorMayDelete;
        const answer = (status, data) => ({ status, ok: status < 300, json: async () => data });
        if (url === '/api/clips/42' && method === 'GET') {
            return answer(200, { clip: { id: 42, can_delete: allowed, vod_id: 1, file_path: 'cut', duration_seconds: 30 } });
        }
        if (url === '/api/clips/42/job?job=trim') {
            await new Promise(resolve => { server.finishTrim = resolve; });
            return answer(200, { job: { status: 'succeeded' }, clip: { id: 42 } });
        }
        assert.ok((url === '/api/clips/42' && method === 'DELETE') || (url === '/api/clips/42/trim' && method === 'POST'), method + ' ' + url);
        calls.push({ method, body: options.body && JSON.parse(options.body) });
        await new Promise(resolve => { server.reply = resolve; });
        if (server.offline) throw new TypeError('Failed to fetch');
        if (!actor || server.expired) return answer(401, { error: 'Authentication required' });
        if (!server.exists) return answer(404, { error: 'Clip not found' });
        if (!allowed) return answer(403, { error: 'Not authorized to delete this clip' });
        if (method === 'DELETE') server.exists = false;
        return answer(200, {});
    };
    const win = new EventTarget();
    win._sel = { clip: new Set() };
    const context = vm.createContext({
        document, window: win, CustomEvent, fetch, AbortSignal, setTimeout,
        localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) },
        toast: message => notices.push(message),
        tryRefreshToken: async () => { throw new Error('Delete must not refresh and retry'); },
    });
    const run = code => vm.runInContext(code, context);
    run(`const API = ''; let currentUser = ${JSON.stringify(user ? { id: user } : null)};`);
    run(section(app, 'function parseJwtExp(', "/** The access token's expiry"));
    run(section(app, 'function videoHref(', "/** A paste's page"));
    run(read('ov-clip-jobs.js'));
    run(section(player, 'const _clipCutHandlers =', '/** Whether this browser lets'));
    await run('openClipTrimEditor(42)');
    const item = name => document.querySelector('#clip-trim-' + name);
    const adjust = (name, value) => { item(name).value = value; item(name).dispatchEvent(new Event('input')); };
    return { item, adjust, calls, notices, document, server, run, store };
}

async function checkLayout() {
    const browser = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) return;
    const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
    const { localChromeArgs } = require('./helpers/chrome-ready');
    const shared = require('openvibe-shared/files');
    const css = [path.join(__dirname, '../public/css/style.css'), shared.path('ov-glyphs.css')]
        .map(file => fs.readFileSync(file, 'utf8')).join('\n');
    const glyphs = fs.readFileSync(shared.path('ov-glyphs.js'), 'utf8');
    const chrome = await browser.launch({ args: localChromeArgs });
    try {
        for (const width of [360, 1280]) {
            const context = await chrome.newContext();
            const page = await browser.openPage(chrome, context, { width });
            await page.goto('data:text/html,<meta name="viewport" content="width=device-width,initial-scale=1"><body>');
            await page.evaluate(`document.head.appendChild(document.createElement('style')).textContent = ${JSON.stringify(css)}; 0`);
            await page.evaluate(glyphs);
            await page.evaluate("let currentUser = {id: 7}; const api = () => new Promise(() => {});");
            await page.evaluate(section(player, 'function promptClipTitle(', '/** Whether this browser lets'));
            for (const id of ['paper', 'vibe']) {
                const theme = BUILTIN_THEMES.find(theme => theme.id === id);
                await page.evaluate(`document.body.className = 'theme-${theme.mode}';
                    for (const [key, value] of Object.entries(${JSON.stringify(theme.variables)})) document.documentElement.style.setProperty(key, value);
                    _buildClipTrimModal(42, 30, '', 7);`);
                for (const busy of [false, true]) {
                    const layout = await page.evaluate(`(() => {
                        const del = document.getElementById('clip-trim-delete');
                        if (${busy}) del.click();
                        return { glyph: !!del.querySelector('svg'), buttons: [...del.parentNode.children].map(b => b.getBoundingClientRect().toJSON()) };
                    })()`);
                    const [left, skip, save] = layout.buttons;
                    assert.ok(layout.glyph && left.height >= 44 && left.width >= 44 && left.left >= 0
                        && left.right < skip.left && skip.right < save.left && save.right <= width && left.top === save.top,
                    `${id} at ${width}px, ${busy ? 'deleting' : 'ready'}: ${JSON.stringify(layout)}`);
                }
                await page.evaluate("document.getElementById('clip-trim-skip').click()");
            }
            await context.dispose();
        }
    } finally { await chrome.close(); }
    console.log('clip-trim-delete: layout checked in Paper and Vibe at 360 and 1280');
}

(async () => {
    const w = await editor();
    const del = w.item('delete'), save = w.item('save');
    assert.ok(del, 'the signed-in clip creator with permission sees Delete');
    assert.equal(del.type, 'button');
    assert.ok(del.querySelector('[data-ov-icon="trash"]'));
    assert.ok(!w.store.has('ov-clip-delete-v2'));
    w.run("window.OVClipJobs.follow(42, 'trim', _clipTrimHandlers, 'trim')");
    del.click();
    assert.deepEqual(w.calls.map(c => c.method), ['DELETE'], 'the first press sends immediately');
    assert.ok(del.disabled && save.disabled && /Deleting/.test(del.textContent));
    del.onclick();
    save.onclick();
    w.item('title').onkeydown({ key: 'Enter', repeat: true });
    w.item('skip').click();
    await w.run('openClipTrimEditor("42")');
    assert.equal(w.item('overlay'), null, 'closing does not allow another edit during the write');
    assert.equal(w.calls.length, 1);
    assert.deepEqual(w.notices, []);
    w.server.reply();
    await tick();
    w.server.finishTrim();
    await tick();
    assert.deepEqual(w.notices, ['Clip deleted'], 'late trim stays silent');
    assert.equal(w.document.body.children.length, 1, 'matching link, row and player are gone');
    assert.ok(w.document.querySelector('a[href$="/420"]'));

    for (const [change, message] of [
        [{ creatorMayDelete: false }, /Not authorized/],
        [{ expired: true }, /Authentication required/],
        [{ offline: true }, /No answer/],
    ]) {
        const w = await editor();
        w.item('title').value = 'Keep my title';
        w.adjust('start', '2.5');
        w.adjust('end', '18');
        Object.assign(w.server, change);
        w.item('delete').click();
        w.server.reply();
        await tick();
        assert.equal(w.calls.length, 1);
        assert.equal(w.item('delete').disabled, false);
        assert.equal(w.item('save').disabled, false);
        assert.equal(w.item('delete').textContent.trim(), 'Delete');
        assert.match(w.item('overlay').querySelector('[role="status"]').textContent, message);
        assert.deepEqual(w.notices, []);
        assert.ok(w.document.querySelector('[data-clip-id="42"]'));
        Object.assign(w.server, { expired: false, offline: false, creatorMayDelete: true });
        w.item('save').click();
        w.item('delete').onclick();
        assert.deepEqual(w.calls.slice(1), [{ method: 'POST', body: { title: 'Keep my title', start: 2.5, end: 18 } }]);
        w.server.reply();
        await tick();
    }

    const success = await editor();
    success.item('delete').click();
    success.server.reply();
    await tick();
    assert.equal(success.item('overlay'), null);
    assert.deepEqual(success.notices, ['Clip deleted']);

    const missing = await editor();
    missing.server.exists = false;
    missing.item('delete').click();
    missing.server.reply();
    await tick();
    assert.equal(missing.item('overlay'), null);
    assert.deepEqual(missing.notices, ['That clip is no longer there']);

    for (const viewer of [null, 8]) {
        const w = await editor(viewer);
        assert.ok(w.item('save'));
        assert.equal(w.item('delete'), null);
        assert.deepEqual(w.calls, []);
    }
    await checkLayout();
    console.log('clip-trim-delete: immediate authorized deletion, exclusive writes, honest outcomes and silent late trims');
})().catch(err => { console.error(err); process.exitCode = 1; });
