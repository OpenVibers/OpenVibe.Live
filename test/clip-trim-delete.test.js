'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const browser = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { localChromeArgs, gotoReady } = require('./helpers/chrome-ready');

const root = path.join(__dirname, '../public');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
function section(file, start, end) {
    const source = read(file), a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return source.slice(a, b);
}
const scripts = {
    '/shell.js': section('js/app.js', 'function parseJwtExp(', "/** The access token's expiry") +
        section('js/app.js', 'function videoHref(', "/** A paste's page"),
    '/player.js': section('js/stream-player.js', 'const _clipCutHandlers =', '/** Whether this browser lets'),
    '/glyphs.js': fs.readFileSync(shared.path('ov-glyphs.js'), 'utf8'),
};
const bootstrap = `
    const API = '', notices = [], loaded = {};
    let currentUser = { id: 7 };
    if (!localStorage.getItem('token')) localStorage.setItem('token', '7');
    const toast = msg => notices.push(msg);
    const tryRefreshToken = () => { throw Error('unexpected retry'); };
    const switchTo = id => {
        currentUser = { id }; localStorage.setItem('token', String(id));
        dispatchEvent(new Event('openvibe-auth-changed'));
    };
    window._sel = { clip: new Set() };
    const loadScript = src => loaded[src] ||= new Promise((resolve, reject) => {
        const tag = document.createElement('script');
        tag.onload = resolve; tag.onerror = reject; tag.src = src; document.head.appendChild(tag);
    });
    // The shell's route generations (teardownRoute starts a new one on every move).
    let generation = 1;
    window.ov = { loadScript, load: name => { if (name !== 'clipJobs') throw Error(name); return loadScript('/js/ov-clip-jobs.js'); },
        gen: () => generation, isCurrent: g => g === generation };
    const leave = () => { history.pushState(null, '', '/elsewhere'); generation++; document.querySelector('#elsewhere').focus(); };
    // The fixture advances deadlines explicitly. Keep native browser/network scheduling.
    let now = 1800000000000;
    Date.now = () => now;
    const timers = new Map();
    window.setTimeout = (fn, ms) => { const id = Symbol(); timers.set(id, { fn, due: Date.now() + ms }); return id; };
    window.clearTimeout = id => timers.delete(id);
    function advance(ms) {
        now += ms;
        for (const [id, t] of timers) if (t.due <= Date.now()) { timers.delete(id); t.fn(); }
    }
    const item = name => document.querySelector('#clip-trim-' + name);
    const undo = () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Undo');
    const openEditor = () => { document.querySelector('#opener').focus(); return openClipTrimEditor(42); };
    // Whether Undo is focused, on top at its centre, and clear of the open editor's dialog.
    const reach = () => {
        const button = undo(), box = button.closest('.clip-undo').getBoundingClientRect(), r = button.getBoundingClientRect();
        const dialog = document.querySelector('#clip-trim-overlay > div').getBoundingClientRect();
        return { focused: document.activeElement === button,
            top: button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
            clear: box.bottom <= dialog.top || box.top >= dialog.bottom || box.right <= dialog.left || box.left >= dialog.right };
    };
`;
const waitFor = (page, expr) => browser.eventually(async () => assert.ok(await page.evaluate(expr), expr));
const waitCount = (count, writes) => browser.eventually(() => assert.equal(writes.length, count));
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

async function main() {
    if (process.env.OV_SKIP_BROWSER === '1') return;
    const chrome = await browser.launch({ args: localChromeArgs });
    let state;
    const server = http.createServer(async (req, res) => {
        const url = req.url;
        const send = (status, mime, body) => { res.writeHead(status, { 'Content-Type': mime }); res.end(body); };
        const json = (status, data) => send(status, 'application/json', JSON.stringify(data));
        if (url === '/channel' || url === '/clips') {
            return send(200, 'text/html', `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
                <link rel="stylesheet" href="/style.css"><main id="app"><button id="opener">Clip</button><button id="elsewhere">Elsewhere</button>
                <article data-clip-id="42">This clip</article><article data-clip-id="420">Other clip</article></main>
                <div id="toast-container" class="toast-container"></div><script>${bootstrap}</script><script src="/shell.js"></script>
                <script src="/glyphs.js"></script>${url === '/channel' ? '<script src="/player.js"></script>' : ''}`);
        }
        if (url === '/style.css') return send(200, 'text/css', read('css/style.css') + fs.readFileSync(shared.path('ov-glyphs.css'), 'utf8'));
        if (scripts[url]) return send(200, 'text/javascript', scripts[url]);
        if (url === '/js/clip-editor.js' && state.module) { state.loading++; await state.module.promise; }
        if (url === '/js/clip-editor.js' && state.moduleStatus) return send(state.moduleStatus, 'text/plain', '');
        if (['/js/clip-editor.js', '/js/ov-clip-jobs.js'].includes(url)) return send(200, 'text/javascript', read(url));
        const actor = Number(req.headers.authorization?.slice(7));
        if (url === '/api/auth/me') {
            if (state.me) { state.meCalls++; await state.me.promise; }
            return json(200, { user: { id: actor } });
        }
        if (/^\/api\/clips\/(42|420)$/.test(url) && req.method === 'GET' && state.load) {
            state.loading++;
            await state.load.promise;
        }
        const loaded = /^\/api\/clips\/(42|420)$/.exec(url);
        if (loaded && req.method === 'GET') return json(200, { clip: { id: Number(loaded[1]), can_delete: actor === 7 && state.canDelete,
            file_path: state.preview ? 'file' : null, vod_id: 1, duration_seconds: 30 } });
        if (url.startsWith('/api/clips/42/edits/')) {
            const row = state.receipts.get(url.split('/').pop());
            return row && row.actor === actor ? json(200, { status: row.status }) : json(404, {});
        }
        if (url.startsWith('/api/clips/42/job?')) {
            await state.job.promise;
            return json(200, { job: { status: 'succeeded' }, clip: { id: 42 } });
        }
        if (url.startsWith('/api/clips/42') && req.method !== 'GET') {
            const data = [];
            for await (const chunk of req) data.push(chunk);
            const op = req.headers['x-clip-operation'];
            const current = state;
            if (current.receipts.has(op) && op) return json(409, { code: 'clip_edit_submitted' });
            current.writes.push({ actor, method: req.method, body: data.length ? JSON.parse(Buffer.concat(data)) : null });
            current.receipts.set(op, { actor, status: null });
            if (current.pause) await current.pause.promise;
            current.receipts.set(op, { actor, status: current.status });
            if (current.loseResponse) {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 32 });
                res.write('{', () => res.destroy());
                return;
            }
            const result = req.method === 'POST' ? (state.jobId ? { id: 42, job_id: state.jobId } : { id: 42, unchanged: true })
                : { message: req.method === 'PUT' ? 'Clip title updated' : 'Clip deleted' };
            return json(current.status, current.status === 200 ? result : { error: 'Clip edit refused' });
        }
        return send(404, 'text/plain', '');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const failures = [];
    async function check(name, fn) {
        const context = await chrome.newContext();
        state = { canDelete: true, writes: [], receipts: new Map(), status: 200, preview: true, job: defer(), loading: 0, meCalls: 0 };
        const tab = async (route = '/channel', width = 390) => {
            const page = await browser.openPage(chrome, context, { width });
            await gotoReady(page, base + route);
            return page;
        };
        try { await fn(tab); console.log('PASS', name); }
        catch (err) { failures.push(name + ': ' + err.message); }
        finally {
            state.pause?.resolve();
            state.me?.resolve();
            state.load?.resolve();
            state.module?.resolve();
            state.job.resolve();
            await context.dispose();
        }
    }
    try {
        await check('Undo precedes dispatch and restores focus, including a storage failure', async tab => {
            const p = await tab();
            await p.evaluate('openEditor()');
            await p.evaluate("item('delete').click()");
            await waitFor(p, 'undo() && document.activeElement === undo()');
            assert.equal(state.writes.length, 0);
            assert.ok(await p.evaluate('undo().getBoundingClientRect().height >= 44'));
            await p.evaluate("openEditor()");
            assert.equal(await p.evaluate("!!item('save')"), false);
            await p.evaluate("undo().click()");
            await waitFor(p, "notices.includes('Clip kept') && document.activeElement.id === 'opener'");
            await p.evaluate('advance(6000); openEditor()');
            await p.evaluate("Storage.prototype.setItem = () => { throw Error('quota'); }; item('delete').click()");
            await waitFor(p, "notices.some(n => /store/.test(n)) && document.activeElement === item('delete')");
            assert.equal(state.writes.length, 0);
        });
        await check('A failed journal transition at expiry leaves Undo focused and usable', async tab => {
            const p = await tab();
            await p.evaluate('openEditor()');
            await p.evaluate("item('delete').click()");
            await waitFor(p, '!!undo()');
            await p.evaluate("Storage.prototype.setItem = () => { throw Error('quota'); }; advance(5001)");
            await waitFor(p, "notices.some(n => /store/.test(n)) && document.activeElement === undo()");
            await p.evaluate("document.getElementById('opener').style.display = 'none'; undo().click()");
            await waitFor(p, "document.activeElement.id === 'app' && !undo()");
            assert.equal(state.writes.length, 0);
        });
        await check('A slow editor load never mounts over another tab’s Undo, which stays usable', async tab => {
            const p = await tab();
            const other = await tab();
            await other.evaluate('openEditor()');
            state.load = defer();
            await p.evaluate('window.opening = openEditor(); 0');
            await browser.eventually(() => assert.equal(state.loading, 1));
            await other.evaluate("item('delete').click()");
            await waitFor(p, '!!undo()');
            state.load.resolve();
            await p.evaluate('opening');
            // Nothing covers Undo and nothing took the focus into an editor.
            assert.deepEqual(await p.evaluate(`[!!document.querySelector('#clip-trim-overlay'), document.activeElement.id,
                (() => { const r = undo().getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === undo(); })()]`),
            [false, 'opener', true]);
            await p.evaluate("undo().click()");
            await waitFor(p, "notices.includes('Clip kept') && !undo()");
            await waitFor(other, '!undo()');
            await p.evaluate('openEditor()');
            assert.equal(await p.evaluate("!!item('save')"), true, 'the editor reopens after Undo');
            await Promise.all([p.evaluate('advance(6000)'), other.evaluate('advance(6000)')]);
            assert.equal(state.writes.length, 0);
        });
        await check('A refreshed token for the same account can Undo; another account cannot', async tab => {
            const p = await tab();
            await p.evaluate('openEditor()');
            await p.evaluate("item('delete').click()");
            await waitFor(p, '!!undo()');
            // The Undo handler holds the clip's lock until it has decided: a later request waits for it.
            const press = token => p.evaluate(`localStorage.setItem('token', '${token}'); undo().click();
                navigator.locks.request('ov.clip-edit.42', () => 0)`);
            await press('8');
            assert.deepEqual(await p.evaluate(`[notices.includes('Clip kept'), !!undo(),
                JSON.parse(localStorage.getItem('ov.clip-edit.7.42')).state]`), [false, true, 'waiting']);
            await press('07');
            await waitFor(p, "notices.includes('Clip kept') && !undo() && !localStorage.getItem('ov.clip-edit.7.42')");
            await p.evaluate('advance(6000)');
            assert.equal(state.writes.length, 0);
        });
        await check('A token refresh during Save still confirms it and follows the trim, once', async tab => {
            const p = await tab();
            state.jobId = 'trimjob';
            state.pause = defer();
            await p.evaluate('openEditor()');
            await p.evaluate("item('save').click()");
            await waitCount(1, state.writes);
            // The same account's token is refreshed while Live answers.
            await p.evaluate("localStorage.setItem('token', '07')");
            state.pause.resolve();
            await waitFor(p, "notices.some(n => n.startsWith('Saving your trimmed clip'))");
            assert.deepEqual(await p.evaluate('OVClipJobs.pending().map(j => j.jobId)'), ['trimjob']);
            state.job.resolve();
            await waitFor(p, "notices.includes('Clip trimmed & saved!')");
            await p.evaluate("document.dispatchEvent(new Event('visibilitychange')); dispatchEvent(new Event('openvibe-auth-changed'))");
            await p.evaluate("navigator.locks.request('ov.clip-edit.42', () => 0)");
            assert.equal(await p.evaluate("notices.filter(n => n.startsWith('Saving your trimmed clip')).length"), 1);
            assert.equal(state.writes.length, 1);
        });
        for (const change of ['refresh', 'switch']) {
            await check('A token ' + change + ' during Delete: cards go for the initiating account only, once', async tab => {
                const p = await tab();
                await p.evaluate('openEditor()');
                await p.evaluate("item('delete').click()");
                await waitFor(p, '!!undo()');
                state.pause = defer();
                await p.evaluate('advance(5001)');
                await waitCount(1, state.writes);
                // The same account's token is refreshed, or another account signs in, while Live answers.
                await p.evaluate(change === 'refresh' ? "localStorage.setItem('token', '07')" : 'switchTo(8)');
                state.pause.resolve();
                if (change === 'switch') {
                    await waitFor(p, "JSON.parse(localStorage.getItem('ov.clip-edit.7.42')).state === 'deleted'");
                    await p.evaluate("navigator.locks.request('ov.clip-edit.42', () => 0)");
                    assert.deepEqual(await p.evaluate("[notices.includes('Clip deleted'), !!document.querySelector('[data-clip-id=\"42\"]')]"),
                        [false, true], 'another account sees nothing');
                    await p.evaluate('switchTo(7)');
                }
                await waitFor(p, "notices.includes('Clip deleted') && !document.querySelector('[data-clip-id=\"42\"]')");
                assert.ok(await p.evaluate("!!document.querySelector('[data-clip-id=\"420\"]')"));
                await p.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
                await p.evaluate("navigator.locks.request('ov.clip-edit.42', () => 0)");
                assert.equal(await p.evaluate("notices.filter(n => n === 'Clip deleted').length"), 1);
                assert.equal(state.writes.length, 1);
            });
        }
        for (const kind of ['save', 'delete']) {
            await check('A same-account token refresh keeps the editor and its draft, and ' + kind + ' sends once', async tab => {
                const p = await tab();
                await p.evaluate('openEditor()');
                await p.evaluate("item('title').value = 'My draft'; item('start').value = 2.5; item('start').dispatchEvent(new Event('input'))");
                // The refresh replaces the token and announces it, as the shell's sign-in sync does.
                await p.evaluate("localStorage.setItem('token', '07'); dispatchEvent(new Event('openvibe-auth-changed'))");
                assert.deepEqual(await p.evaluate("[item('title')?.value, Number(item('start')?.value)]"), ['My draft', 2.5]);
                await p.evaluate(`item('${kind}').click()`);
                if (kind === 'delete') {
                    await waitFor(p, 'undo() && document.activeElement === undo()');
                    assert.equal(state.writes.length, 0);
                    await p.evaluate('advance(5001)');
                }
                await waitFor(p, kind === 'delete' ? "notices.includes('Clip deleted') && !document.querySelector('[data-clip-id=\"42\"]')"
                    : "notices.includes('Clip saved!')");
                assert.deepEqual(state.writes, [kind === 'delete' ? { actor: 7, method: 'DELETE', body: null }
                    : { actor: 7, method: 'POST', body: { start: 2.5, end: 30, title: 'My draft' } }]);
            });
        }
        await check('A token refresh during the Delete expiry check keeps Undo and sends one delete', async tab => {
            const p = await tab();
            await p.evaluate('openEditor()');
            await p.evaluate("item('delete').click()");
            await waitFor(p, '!!undo()');
            // The token is refreshed before expiry, so the expiry check asks who it is; a second
            // refresh lands while that answer is on its way.
            await p.evaluate("localStorage.setItem('token', '07')");
            state.me = defer();
            await p.evaluate('advance(5001)');
            await browser.eventually(() => assert.equal(state.meCalls, 1));
            await p.evaluate("localStorage.setItem('token', '007')");
            state.me.resolve();
            await waitCount(1, state.writes);
            await waitFor(p, "notices.includes('Clip deleted') && !undo() && !document.querySelector('[data-clip-id=\"42\"]')");
            await p.evaluate("document.dispatchEvent(new Event('visibilitychange')); advance(1500)");
            await p.evaluate("navigator.locks.request('ov.clip-edit.42', () => 0)");
            assert.equal(await p.evaluate("notices.filter(n => n === 'Clip deleted').length"), 1);
            assert.deepEqual(state.writes, [{ actor: 7, method: 'DELETE', body: null }]);
        });
        await check('A lazy load that fails after leaving says nothing on the new page', async tab => {
            const p = await tab();
            // The editor's code fails to load after the visitor left: no toast on the new page.
            state.module = defer();
            state.moduleStatus = 500;
            await p.evaluate('window.opening = openEditor(); 0');
            await browser.eventually(() => assert.equal(state.loading, 1));
            await p.evaluate('leave()');
            state.module.resolve();
            await p.evaluate('opening');
            assert.deepEqual(await p.evaluate('[notices, document.activeElement.id]'), [[], 'elsewhere']);
            // Still on the channel, the same failure is reported.
            state.module = null;
            await gotoReady(p, base + '/channel');
            await p.evaluate('openEditor()');
            assert.deepEqual(await p.evaluate('notices'), ['Could not open the clip editor']);
        });
        await check('Clip details that arrive after leaving or Back keep that page’s fullscreen, focus and Undo', async tab => {
            const p = await tab();
            // A deletion is queued; then the page goes fullscreen.
            await p.evaluate('openEditor()');
            await p.evaluate("item('delete').click()");
            await waitFor(p, 'undo() && document.activeElement === undo()');
            await p.evaluate(`window.exits = 0;
                Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => document.body });
                document.exitFullscreen = () => { exits++; return Promise.resolve(); }`);
            // Another clip's details arrive after a route move, then after Back closed the pending editor.
            for (const away of ["history.pushState(null, '', '/elsewhere'); generation++; undo().focus()",
                "dispatchEvent(new PopStateEvent('popstate')); document.querySelector('#elsewhere').focus()"]) {
                state.load = defer();
                state.loading = 0;
                await p.evaluate('window.opening = openClipTrimEditor(420); 0');
                await browser.eventually(() => assert.equal(state.loading, 1));
                const focus = await p.evaluate(away + '; document.activeElement.id || document.activeElement.textContent');
                state.load.resolve();
                await p.evaluate('opening');
                assert.deepEqual(await p.evaluate(`[exits, !!document.querySelector('#clip-trim-overlay, #clip-title-overlay'),
                    document.activeElement.id || document.activeElement.textContent, !!undo()]`), [0, false, focus, true], away);
            }
            state.load = null;
            // Where the editor does open, it leaves the fullscreen first.
            await p.evaluate('openClipTrimEditor(420)');
            assert.deepEqual(await p.evaluate("[exits, !!item('save')]"), [1, true]);
            await p.evaluate("item('skip').click(); undo().click()");
            await waitFor(p, "notices.includes('Clip kept') && !undo()");
            await p.evaluate('advance(6000)');
            assert.equal(state.writes.length, 0);
            assert.deepEqual(await p.evaluate("notices.filter(n => /open/.test(n))"), []);
        });
        await check('Leaving the channel while the editor loads opens nothing there and keeps a queued Undo', async tab => {
            const p = await tab();
            // The editor's code is still loading when the visitor leaves.
            state.module = defer();
            await p.evaluate('window.opening = openEditor(); 0');
            await browser.eventually(() => assert.equal(state.loading, 1));
            await p.evaluate('leave()');
            state.module.resolve();
            await p.evaluate('opening');
            assert.deepEqual(await p.evaluate("[!!document.querySelector('#clip-trim-overlay, #clip-title-overlay'), document.activeElement.id]"),
                [false, 'elsewhere']);
            // Back on a channel, a deletion is queued; another clip's details are still loading when the visitor leaves.
            await gotoReady(p, base + '/channel');
            await p.evaluate('openEditor()');
            await p.evaluate("item('delete').click()");
            await waitFor(p, 'undo() && document.activeElement === undo()');
            state.load = defer();
            state.loading = 0;
            await p.evaluate('window.opening = openClipTrimEditor(420); 0');
            await browser.eventually(() => assert.equal(state.loading, 1));
            await p.evaluate("history.pushState(null, '', '/elsewhere'); generation++; undo().focus()");
            state.load.resolve();
            await p.evaluate('opening');
            assert.deepEqual(await p.evaluate("[!!document.querySelector('#clip-trim-overlay, #clip-title-overlay'), document.activeElement === undo()]"),
                [false, true]);
            await p.evaluate('undo().click()');
            await waitFor(p, "notices.includes('Clip kept') && !undo()");
            await p.evaluate('advance(6000)');
            assert.equal(state.writes.length, 0);
        });
        await check('Playerless reload, two tabs and Back deliver one durable deletion', async tab => {
            const p = await tab();
            const other = await tab();
            await p.evaluate('openEditor()');
            await other.evaluate('openEditor()');
            await p.evaluate("item('delete').click()");
            await waitFor(p, '!!undo()');
            // The other tab's editor gives way to the queued deletion's Undo instead of covering it.
            await waitFor(other, "!item('save') && !!undo()");
            await gotoReady(p, base + '/clips');
            await waitFor(p, "typeof openClipTrimEditor === 'undefined' && !!undo()");
            await p.evaluate('location.reload()');
            await waitFor(p, "performance.getEntriesByType('navigation')[0].type === 'reload' && !!undo()");
            state.pause = defer();
            await Promise.all([p.evaluate('advance(5001)'), other.evaluate('advance(5001)')]);
            await waitCount(1, state.writes);
            await waitFor(p, "document.activeElement.id === 'app'");
            await p.evaluate('history.back()');
            await waitFor(p, "location.pathname === '/channel'");
            state.pause.resolve();
            await waitFor(p, "advance(1500); !document.querySelector('[data-clip-id=\"42\"]')");
            await waitFor(other, "advance(1500); !document.querySelector('[data-clip-id=\"42\"]')");
            assert.deepEqual(state.writes.map(x => x.method), ['DELETE']);
            assert.ok(await p.evaluate("!!document.querySelector('[data-clip-id=\"420\"]')"));
        });
        await check('Save, Enter and title-only fallback exclude competing deletes', async tab => {
            const p = await tab();
            await p.evaluate('openEditor()');
            state.preview = false;
            const other = await tab();
            await other.evaluate('openEditor()');
            state.pause = defer();
            await other.evaluate("document.querySelector('#live-clip-title-input').value = 'My clip'; document.querySelector('#live-clip-title-save').click(); document.querySelector('#live-clip-title-save').click()");
            await waitCount(1, state.writes);
            await p.evaluate("item('delete').click()");
            await other.evaluate("document.querySelector('#live-clip-title-skip').click()");
            await gotoReady(other, base + '/clips');
            state.pause.resolve();
            await waitFor(other, "advance(1500); notices.includes('Clip saved!') || Object.values(localStorage).some(v => v.includes('\"saved\"'))");
            await p.evaluate("advance(5001)");
            assert.deepEqual(state.writes, [{ actor: 7, method: 'PUT', body: { title: 'My clip' } }]);
            assert.equal(await p.evaluate('!!undo()'), false);
        });
        await check('Switched credentials cannot dispatch Save or Delete', async tab => {
            const p = await tab();
            await p.evaluate('openEditor()');
            await p.evaluate("localStorage.setItem('token', '8'); item('save').click(); item('delete')?.click(); advance(5001); switchTo(8)");
            await waitFor(p, "!item('delete')");
            assert.equal(state.writes.length, 0);
        });
        await check('A waiting Delete never borrows another account’s token at expiry', async tab => {
            const p = await tab();
            await p.evaluate('openEditor()');
            await p.evaluate("item('delete').click()");
            await waitFor(p, '!!undo()');
            await p.evaluate("localStorage.setItem('token', '8'); advance(5001)");
            await waitFor(p, '!undo()');
            assert.equal(state.writes.length, 0);
        });
        await check('A refused delete keeps the draft and rechecks the current permission', async tab => {
            const p = await tab();
            await p.evaluate('openEditor()');
            await p.evaluate("item('title').value = 'My draft'; item('start').value = 2.5; item('start').dispatchEvent(new Event('input')); item('delete').click()");
            await waitFor(p, '!!undo()');
            state.canDelete = false;
            state.status = 403;
            await p.evaluate('advance(5001)');
            await waitFor(p, "item('title')?.value === 'My draft' && !item('delete')");
            state.status = 200;
            state.pause = defer();
            await p.evaluate("item('title').onkeydown({key:'Enter'}); item('title').onkeydown({key:'Enter', repeat:true}); item('save').click()");
            await waitCount(2, state.writes);
            assert.deepEqual(state.writes[1], { actor: 7, method: 'POST', body: { start: 2.5, end: 30, title: 'My draft' } });
            state.pause.resolve();
            await waitFor(p, "notices.includes('Clip saved!')");
            assert.equal(state.writes.length, 2);
        });
        await check('A lost HTTP response is recovered from the receipt without replay', async tab => {
            const p = await tab();
            state.loseResponse = true;
            await p.evaluate('openEditor()');
            await p.evaluate("item('delete').click()");
            await waitFor(p, '!!undo()');
            await p.evaluate('advance(5001)');
            await waitFor(p, "notices.includes('No answer yet. Checking the clip edit.')");
            assert.ok(await p.evaluate("!!document.querySelector('[data-clip-id=\"42\"]')"));
            await gotoReady(p, base + '/clips');
            await waitFor(p, "notices.includes('Clip deleted')");
            assert.equal(state.writes.length, 1);
        });
        await check('A late response is private to the initiating account', async tab => {
            const p = await tab();
            state.pause = defer();
            await p.evaluate('openEditor()');
            await p.evaluate("item('save').click()");
            await waitCount(1, state.writes);
            await p.evaluate('switchTo(8)');
            state.pause.resolve();
            await waitFor(p, "Object.values(localStorage).some(v => v.includes('\"saved\"'))");
            assert.deepEqual(await p.evaluate('notices'), []);
            await p.evaluate('switchTo(7)');
            await waitFor(p, "notices.includes('Clip saved!')");
        });
        for (const status of [404, 200]) {
            await check('Only confirmed deletion removes cards and stops the cut job, HTTP ' + status, async tab => {
                state.status = status;
                const p = await tab();
                await p.evaluate("openEditor()");
                await p.evaluate("ov.load('clipJobs').then(() => OVClipJobs.follow(42, 'testjob', { onReady: () => toast('cut ready') }))");
                await p.evaluate("item('delete').click()");
                // A previous editor version sent immediately. Exercise its actual
                // response handling as well when this regression runs against it.
                await waitFor(p, "!!undo() || notices.length > 0");
                await p.evaluate('advance(5001)');
                await waitCount(1, state.writes);
                await waitFor(p, "notices.length > 0");
                assert.equal(await p.evaluate("!!document.querySelector('[data-clip-id=\"42\"]')"), status !== 200);
                assert.equal(await p.evaluate('OVClipJobs.pending().length'), status === 200 ? 0 : 1);
                state.job.resolve();
                if (status === 404) await waitFor(p, "notices.includes('cut ready')");
                assert.equal(await p.evaluate("notices.includes('Clip deleted')"), status === 200);
            });
        }
        for (const width of [360, 390, 1280]) {
            await check('Paper and Vibe action row and Undo at ' + width + 'px', async tab => {
                const p = await tab('/channel', width);
                for (const id of ['paper', 'vibe']) {
                    const theme = BUILTIN_THEMES.find(t => t.id === id);
                    await p.evaluate(`document.body.className = 'theme-${theme.mode}';
                        for (const [k,v] of Object.entries(${JSON.stringify(theme.variables)})) document.documentElement.style.setProperty(k,v);
                        openEditor()`);
                    await waitFor(p, "item('delete')?.querySelector('svg')");
                    for (const busy of [false, true]) {
                        const boxes = await p.evaluate(`(() => {
                            const del = item('delete');
                            if (${busy}) del.click();
                            return [...del.parentNode.children].map(b => b.getBoundingClientRect().toJSON());
                        })()`);
                        const [del, skip, save] = boxes;
                        assert.ok(del.height >= 44 && del.width >= 44 && del.left >= 0 && del.right <= skip.left &&
                            skip.right <= save.left && save.right <= width && del.top === save.top, id + ' ' + JSON.stringify(boxes));
                    }
                    await waitFor(p, 'undo() && document.activeElement === undo()');
                    assert.ok(await p.evaluate('undo().getBoundingClientRect().right <= innerWidth'));
                    await p.evaluate('undo().click()');
                    await waitFor(p, '!undo()');
                }
            });
        }
        for (const width of [360, 390, 1280]) {
            await check('Opening another clip, here or in another tab, keeps Undo on top and focused at ' + width + 'px', async tab => {
                const p = await tab('/channel', width);
                const other = await tab('/channel', width);
                for (const id of ['paper', 'vibe']) {
                    const theme = BUILTIN_THEMES.find(t => t.id === id);
                    for (const page of [p, other]) {
                        await page.evaluate(`notices.length = 0; document.body.className = 'theme-${theme.mode}';
                            for (const [k,v] of Object.entries(${JSON.stringify(theme.variables)})) document.documentElement.style.setProperty(k,v)`);
                    }
                    // Here: another clip's editor opens (a cut became ready) while Undo has the focus.
                    await p.evaluate('openEditor()');
                    await p.evaluate("item('delete').click()");
                    await waitFor(p, 'undo() && document.activeElement === undo()');
                    await p.evaluate('openClipTrimEditor(420)');
                    await waitFor(p, "!!item('save')");
                    assert.deepEqual(await p.evaluate('reach()'), { focused: true, top: true, clear: true }, id + ' here');
                    await p.evaluate('undo().click()');
                    await waitFor(p, "notices.includes('Clip kept') && !undo() && document.activeElement === item('title')");
                    await p.evaluate("item('skip').click()");
                    // Another tab queues the deletion while this tab edits another clip: its Undo shows above
                    // that editor, clear of it, and the editor keeps the focus it had.
                    await other.evaluate('openClipTrimEditor(420)');
                    await waitFor(other, "!!item('save') && document.activeElement === item('title')");
                    await p.evaluate('openEditor()');
                    await p.evaluate("item('delete').click()");
                    await waitFor(other, '!!undo()');
                    assert.deepEqual(await other.evaluate('reach()'), { focused: false, top: true, clear: true }, id + ' other tab');
                    assert.equal(await other.evaluate("document.activeElement === item('title')"), true);
                    await other.evaluate('undo().click()');
                    await waitFor(other, "notices.includes('Clip kept') && !undo()");
                    await waitFor(p, '!undo()');
                    await other.evaluate("item('skip').click()");
                }
                assert.equal(state.writes.length, 0);
            });
        }
    } finally {
        await chrome.close();
        server.closeAllConnections();
        server.close();
    }
    assert.deepEqual(failures, []);
}
main().catch(err => { console.error(err); process.exitCode = 1; });
