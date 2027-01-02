'use strict';
// Real Go Live panel, five-second poll, and existing Studio edit form in Chromium. All API
// responses come from synthetic fixtures; no external connection or OAuth action is allowed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const { BUILTIN_THEMES } = require(path.join(shared, 'builtin-themes.js'));
const { captureTimer, gotoReady } = require('./helpers/chrome-ready');
const issues = require('../server/streaming/restream-issues');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('restream-issue-panel-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
function section(src, startMarker, endMarker) {
    const start = src.indexOf(startMarker), end = src.indexOf(endMarker, start + 1);
    assert.ok(start >= 0 && end > start, startMarker);
    return src.slice(start, end);
}
const broadcast = read('js/broadcast.js');
const panel = section(broadcast, 'const MARK_BUSY_16', '/* ── The media library (mediasoup-client)');
const workspace = read('js/broadcast-workspace.js');
const editor = section(workspace, 'const _wsRestreamPlatforms', '// ── Per-platform OAuth')
    + section(workspace, 'function _wsRenderRestreamConnect', '/** Open the OAuth popup')
    + section(workspace, 'function _wsRestreamPlatformChanged(', 'function _wsCopyOverlayUrl()');
// The studio's windows and their questions, and app.js's way into the browser's top layer.
const windows = section(read('js/app.js'), 'function ovTopLayer(', '/**\n * Each open and each close')
    + section(workspace, 'function _wsShowOverlay(', '/**\n * Keep a quality change made while live');
const original = { id: 22, managed_stream_id: 2, platform: 'custom', name: 'Go Live destination', enabled: 1,
    server_url: 'rtmps://ingest.example.test/live', stream_key: '****1234', has_key: true };
const different = { ...original, id: 11, managed_stream_id: 1, platform: 'twitch', name: 'Studio destination' };
const durable = { ...original, id: 23, name: 'Paused Go Live destination', cooldown_ms: 30000,
    last_error: 'old raw diagnostic fixture', issue: issues.forStatus(issues.issue('paused', 'custom'), { status: 'cooldown' }) };
const studioPaused = { ...durable, id: 12, managed_stream_id: 1, name: 'Paused Studio destination' };
const needsRelink = { ...original, id: 24, name: 'Go Live account destination', platform: 'twitch' };
const relinkIssue = issues.issue('token_revoked', 'twitch');
const connection = issues.forStatus(issues.issue('ingest_unreachable', 'custom'), { status: 'error', restartScheduled: true });
const testHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/broadcast.css"></head><body>
<div id="bc-restream-control"></div><div id="bc-ws-restream-list"></div>
<script>
const dest = ${JSON.stringify(original)}, studio = ${JSON.stringify(different)}, paused = ${JSON.stringify(durable)}, studioPaused = ${JSON.stringify(studioPaused)};
const connection = ${JSON.stringify(connection)}, needsRelink = ${JSON.stringify(needsRelink)}, relinkIssue = ${JSON.stringify(relinkIssue)};
const _wsState = { selectedId: 1 };
const broadcastState = { activeStreamId: 901, streams: new Map() };
let currentSlot = 2;
const calls = [], notices = [], actions = [];
let polls = 0;
const retryAt = Date.now() + 45000;
document.addEventListener('ov-restream-issue-action', (e) => actions.push(e.detail));
const getActiveStreamState = () => ({ streamData: { managed_stream_id: currentSlot } });
function _ovRaiseToasts() {}
function _glSyncRestreams() {}
function toast(text, tone) { notices.push([text, tone]); }
function _wsConnectPlatform() { calls.push({ url: 'unexpected-oauth-popup' }); }
async function _wsLoadOAuthStatus() { return {}; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function api(url, opts) {
    calls.push({ url, method: opts?.method || 'GET', body: opts?.body });
    if (url === '/restream/destinations?managed_stream_id=2') return { destinations: [dest, paused, needsRelink] };
    if (url === '/restream/destinations?managed_stream_id=1') return { destinations: [studio, studioPaused] };
    if (url === '/restream/status') {
        polls++;
        // Stream 902 is live on slot 1 with a run for destination 22: the slot-2 panel must not borrow its Live or Stop.
        return { boot: 1, sample: polls, slots: { 901: 2, 902: 1 }, serverTime: Date.now(), statuses: { 901: [
            { destId: 22, status: 'error', issue: connection, nextRestartAt: retryAt - (polls - 1) * 5000, attempt: 3 },
            { destId: 24, status: 'failed', issue: relinkIssue, attempt: 4 }
        ], 902: [{ destId: 22, status: 'live', attempt: 9 }] } };
    }
    if (url === '/restream/destinations/22' && opts?.method === 'PUT') return { destination: { ...dest, ...opts.body } };
    if (url === '/restream/destinations/11' && opts?.method === 'PUT') return { destination: { ...studio, ...opts.body, id: 11, platform: studio.platform } }; // PUT does not change the platform
    if (url === '/restream/destinations/23/start' && opts?.method === 'POST') return { ok: true };
    if (url === '/restream/destinations/12/start' && opts?.method === 'POST') throw new Error();
    throw new Error('Unexpected fixture request');
}
</script><script src="/issue.js"></script><script>
${panel}
${windows}
${editor}
_wsRestreamDests = [studio, studioPaused];
_wsRenderRestreamList();
loadRestreamDestinations().then(startRestreamStatusPolling);
</script></body></html>`;
const server = http.createServer((req, res) => {
    const paths = { '/style.css': 'css/style.css', '/broadcast.css': 'css/features/broadcast.css', '/issue.js': 'js/restream-issue.js' };
    if (paths[req.url]) {
        res.writeHead(200, { 'content-type': req.url.endsWith('css') ? 'text/css' : 'application/javascript' });
        return res.end(read(paths[req.url]));
    }
    const url = new URL(req.url, 'http://localhost');
    const theme = BUILTIN_THEMES.find(item => item.id === url.searchParams.get('ov-try'));
    if (url.pathname !== '/' || !theme) { res.writeHead(404); return res.end(); }
    const vars = Object.entries(theme.variables).map(([key, value]) => `${key}:${value}`).join(';');
    const html = testHtml.replace('<html>', `<html data-theme="${theme.id}" data-theme-mode="${theme.mode}">`)
        .replace('</head>', `<style>:root{${vars}}</style></head>`);
    res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end(html);
});
const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
sink.on('connect', (_req, socket) => socket.destroy());
const listen = (s) => new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
(async () => {
    await Promise.all([listen(server), listen(sink)]);
    const browser = await h.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    try {
        for (const [width, theme] of [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']]) {
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width, height: width === 390 ? 580 : 900 });
            await captureTimer(p, { kind: 'interval', name: 'pollRestreamStatus', period: 5000 });
            await gotoReady(p, 'http://127.0.0.1:' + server.address().port + '/?ov-try=' + theme);
            const edit = '#bc-restream-control [data-dest="22"] [data-ovri="edit"]';
            const retry = '#bc-restream-control [data-dest="23"] [data-ovri="retry"]';
            const relink = '#bc-restream-control [data-dest="24"] [data-ovri="relink"]';
            const q = (sel) => 'document.querySelector(' + JSON.stringify(sel) + ')';
            await h.eventually(async () => assert.ok(await p.evaluate('!!' + q(edit))), { timeout: 7000 });
            assert.equal(await p.evaluate(`document.querySelector('#bc-restream-control [data-dest="22"] .bc-restream-status-badge').textContent.trim()`),
                'Error', 'the slot 2 row shows its own attempt, not slot 1\'s Live');
            assert.ok(await p.evaluate(`!document.body.innerText.includes('old raw diagnostic fixture') &&
                !document.querySelector('#bc-ws-restream-list .ovri-auto') &&
                !document.querySelector('#bc-restream-control [data-dest="23"] .ovri-auto')`));
            await p.evaluate(`window.firstAction = ${q(edit)}; firstAction.focus()`);
            // Once the real five-second interval runs, the fixture's fresh retry time changes the
            // countdown HTML; the code must put focus back on the same action even after replacement.
            await p.evaluate('window.userFocusedAtPoll = polls');
            assert.ok(await p.evaluate('window.advanceFixtureTimer()'), 'the real 5 s restream poll was scheduled');
            await h.eventually(async () => {
                assert.ok(await p.evaluate('polls > userFocusedAtPoll'));
                assert.ok(await p.evaluate(q(edit) + ' !== firstAction'), 'the countdown update really replaced the action node');
                assert.ok(await p.evaluate(q(edit) + ' === document.activeElement'), 'the same logical action stays focused');
            }, { timeout: 7500 });

            await p.evaluate('currentSlot = 3; ' + q(edit) + '.click()');
            assert.deepEqual(await p.evaluate('[actions.at(-1).handled, !!document.getElementById("ws-rs-name"), notices.at(-1)[1]]'), [false, false, 'error']);
            await p.evaluate('currentSlot = 2; ' + q(edit) + '.focus(); ' + q(edit) + '.click()');
            assert.deepEqual(await p.evaluate(`[actions.at(-1).handled, document.getElementById('ws-rs-name').value,
                document.getElementById('ws-rs-stream-key').value, !!document.getElementById('ws-rs-connect')]`), [true, 'Go Live destination', '', false]);
            await p.evaluate("document.getElementById('ws-rs-name').value = 'Edited Go Live destination';document.getElementById('ws-rs-save').click()");
            await h.eventually(async () => assert.ok(await p.evaluate("!document.getElementById('ws-rs-name')")));
            assert.ok(await p.evaluate(q(edit) + ' === document.activeElement'), 'Go Live returns focus after refreshing its actions');
            const saved = await p.evaluate("calls.find(x => x.method === 'PUT')");
            assert.equal(saved.url, '/restream/destinations/22');
            assert.equal(saved.body.name, 'Edited Go Live destination');
            assert.ok(!Object.hasOwn(saved.body, 'managed_stream_id') && !Object.hasOwn(saved.body, 'stream_key'), 'edit does not move the slot or overwrite the saved key');
            await p.evaluate(q(retry) + '.click()');
            await h.eventually(async () => assert.deepEqual(await p.evaluate("calls.find(x => x.url.endsWith('/start'))"), {
                url: '/restream/destinations/23/start', method: 'POST', body: { streamId: 901 },
            }));
            await p.evaluate(q(relink) + '.click()');
            assert.deepEqual(await p.evaluate('[actions.at(-1).handled, notices.at(-1)[0]]'),
                [false, 'Open this stream slot in Studio to reconnect the account.']);
            const studioRetry = '#bc-ws-restream-list [data-restreamid="12"] [data-ovri="retry"]';
            await p.evaluate(q(studioRetry) + '.click()');
            await h.eventually(async () => assert.deepEqual(await p.evaluate('notices.at(-1)'),
                ['Could not start the restream. Try again or check the destination settings.', 'error']));
            assert.ok(await p.evaluate("!calls.some(x => x.url.includes('oauth'))"));
            const studioEdit = '#bc-ws-restream-list [data-restreamid="11"] button[title="Edit"]';
            for (const serverUrl of ['rtmp://relay.example/live', 'srt://relay.example:9000']) {
                await p.evaluate(`(() => {
                    ${q(studioEdit)}.focus(); ${q(studioEdit)}.click();
                    const url = document.getElementById('ws-rs-server-url');
                    url.value = '${serverUrl}';
                    url.dispatchEvent(new Event('input', { bubbles: true }));
                    document.getElementById('ws-rs-save').click();
                })()`);
                await h.eventually(async () => assert.ok(await p.evaluate(q(studioEdit) + ' === document.activeElement')));
            }
            await p.evaluate('_wsShowRestreamForm()');
            assert.ok(await p.evaluate("!!document.querySelector('.bc-restream-sheet-body')"),
                'the restream sheet has its own scrolling body and keeps the header and Save outside it');
            assert.deepEqual(await p.evaluate(`(() => {
                const dialog = document.querySelector('.bc-restream-sheet');
                const heading = document.getElementById(dialog.getAttribute('aria-labelledby'));
                return [document.activeElement === dialog, heading.textContent,
                    getComputedStyle(document.activeElement).outlineStyle];
            })()`), [true, 'Add Restream Destination', 'none'], 'initial focus announces the sheet without a hard outline');
            for (const type of ['rawKeyDown', 'keyUp']) {
                await p.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            }
            assert.ok(await p.evaluate(`document.activeElement.matches('.bc-restream-sheet button:focus-visible') &&
                getComputedStyle(document.activeElement).outlineStyle !== 'none'`), 'Tab enters the sheet and shows a focus ring');
            const labels = await p.evaluate("document.querySelector('.bc-restream-sheet-body').textContent");
            assert.match(labels, /Custom encoding/);
            assert.doesNotMatch(labels, /Custom Encoding Overrides/);
            const fit = () => p.evaluate(`(() => {
                const body = document.querySelector('.bc-restream-sheet-body');
                const save = document.getElementById('ws-rs-save').getBoundingClientRect();
                const header = document.querySelector('.bc-restream-sheet-header').getBoundingClientRect();
                return { overflowY: getComputedStyle(body).overflowY, right: save.right, bottom: save.bottom,
                    left: save.left, top: header.top, viewport: innerHeight, width: innerWidth };
            })()`);
            const before = await fit();
            assert.equal(before.overflowY, 'auto');
            assert.ok(before.top >= 0 && before.bottom <= before.viewport && before.left >= 0 && before.right <= before.width);
            if (width === 390) {
                await p.evaluate("document.querySelector('.bc-restream-sheet-body').scrollTop = 100");
                assert.ok(await p.evaluate("document.querySelector('.bc-restream-sheet-body').scrollTop > 0"));
                assert.deepEqual(await fit(), before, 'scrolling the phone sheet leaves the header and Save in place');
            }
            assert.ok(await p.evaluate("document.getElementById('ws-rs-save').disabled"), 'a destination needs its details before Save');
            // Add is different: a new destination may still choose another platform.
            await p.evaluate("document.querySelector('[data-restream-platform=youtube]').click()");
            assert.equal(await p.evaluate("document.getElementById('ws-rs-platform').value"), 'youtube', 'add can choose YouTube');
            const active = () => p.evaluate('document.activeElement.id');
            const escape = () => p.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            await escape();
            await h.eventually(async () => assert.equal(await p.evaluate("!!document.getElementById('ws-rs-save')"), false), 'Escape closes an untouched sheet');
            // The owner, 12-27, on a phone: "I don't see a save button on this interface … it doesn't change when I close the interface, and
            // there's no also close button". The site's bar lay over the title and the app bar over Save.
            await p.evaluate(`['top', 'bottom'].forEach((side) => { const bar = document.createElement('div'); bar.className = 'fake-bar';
                bar.style.cssText = 'position:fixed;left:0;right:0;height:64px;z-index:2147483000;background:#000;' + side + ':0'; document.body.append(bar); });
                window.destRow = '#bc-ws-restream-list [data-restreamid="11"] button[title="Edit"]'; document.querySelector(destRow).click();`);
            const onTop = (id) => p.evaluate(`(() => { const el = document.getElementById('${id}'), r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })()`);
            const beside = () => p.evaluate("document.querySelector('.bc-restream-overlay').click()");
            const question = () => p.evaluate("!!document.getElementById('bc-ws-confirm-discard')");
            const windowOpen = () => p.evaluate("!!document.getElementById('ws-rs-save')");
            assert.deepEqual([await onTop('ws-rs-save'), await onTop('ws-rs-close'), await onTop('ws-rs-title')], [true, true, true], 'the title, Close and Save lie above both bars');
            assert.ok(await p.evaluate("(() => { const r = document.getElementById('ws-rs-close').getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })()"), 'Close is a full tap target');
            await beside();
            assert.deepEqual([await windowOpen(), await question()], [false, false], 'nothing changed: it just closes');
            const autoOff = () => p.evaluate("document.querySelector(destRow).click(); document.getElementById('ws-rs-enabled').checked || document.getElementById('ws-rs-enabled').click(); document.getElementById('ws-rs-enabled').click(); window.destPuts = calls.filter(x => x.method === 'PUT').length;");
            const puts = () => p.evaluate("calls.filter(x => x.method === 'PUT').slice(destPuts).map(x => x.body.enabled)");
            await autoOff(); await beside();
            assert.deepEqual([await windowOpen(), await question()], [true, true], 'a change is not dropped without a word');
            assert.equal(await onTop('bc-ws-confirm-save'), true, 'the question lies above the window');
            assert.equal(await active(), 'bc-ws-confirm-save', 'the keyboard is in the question');
            await escape();
            assert.deepEqual([await windowOpen(), await question()], [true, false], 'Escape in the question goes back to the window');
            await beside();
            await p.evaluate("document.getElementById('bc-ws-confirm-discard').click()");
            await h.eventually(async () => assert.equal(await windowOpen(), false));
            assert.deepEqual(await puts(), [], 'Discard saves nothing');
            // edit-keeps-the-saved-platform: PUT ignores platform, so a Twitch place must not offer YouTube's settings.
            // A tile click, a keyboard focus attempt and a touch at its centre all leave the original platform selected.
            await p.evaluate("document.querySelector(destRow).click()");
            const youtube = q('[data-restream-platform=youtube]');
            await p.evaluate(`${youtube}.click()`);
            assert.equal(await p.evaluate("document.getElementById('ws-rs-platform').value"), 'twitch', 'edit keeps the saved Twitch platform');
            await p.evaluate(`${youtube}.focus()`);
            assert.equal(await p.evaluate(`${youtube} === document.activeElement`), false, 'the disabled tile is outside keyboard navigation');
            if (width === 390) {
                const pt = await p.evaluate(`(() => { const r = ${youtube}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
                await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt] });
                await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            }
            const platform = await p.evaluate(`({ value: document.getElementById('ws-rs-platform').value,
                pressed: [...document.querySelectorAll('[data-restream-platform][aria-pressed=true]')].map(e => e.dataset.restreamPlatform),
                locked: [...document.querySelectorAll('[data-restream-platform]')].every(e => e.disabled),
                hint: document.querySelector('.bc-restream-choices').textContent })`);
            assert.deepEqual([platform.value, platform.pressed, platform.locked], ['twitch', ['twitch'], true]);
            assert.match(platform.hint, /Add a new destination to use a different platform/);
            if (process.env.OV_SHOTS_DIR) {
                const shot = await p.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(process.env.OV_SHOTS_DIR, `restream-platform-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
            }
            await p.evaluate("window.platformPuts = calls.filter(x => x.method === 'PUT').length; document.getElementById('ws-rs-close').click()");
            assert.deepEqual([await windowOpen(), await question()], [false, false], 'a locked tile is not an unsaved change');
            // Actual edits can still save against the original platform, without overwriting its stream key.
            await p.evaluate("document.querySelector(destRow).click(); document.getElementById('ws-rs-name').value = 'Renamed place'; document.getElementById('ws-rs-save').click()");
            await h.eventually(async () => assert.equal(await windowOpen(), false));
            const updated = await p.evaluate("calls.filter(x => x.method === 'PUT').slice(platformPuts)");
            assert.equal(updated.length, 1);
            assert.deepEqual([updated[0].body.platform, updated[0].body.name, 'stream_key' in updated[0].body], ['twitch', 'Renamed place', false]);
            // Something it needs is empty: Save is not offered, for it would do nothing.
            await p.evaluate(`${q(studioEdit)}.click(); document.getElementById('ws-rs-name').value = '';
                document.getElementById('ws-rs-name').dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('ws-rs-close').click()`);
            assert.deepEqual(await p.evaluate("Array.from(document.querySelectorAll('[id^=bc-ws-confirm-]'), b => b.textContent.trim())"), ['Keep editing', 'Discard']);
            assert.equal(await active(), 'bc-ws-confirm-cancel');
            await p.evaluate("document.getElementById('bc-ws-confirm-cancel').click()");
            assert.equal(await windowOpen(), true, 'Keep editing goes back to the window');
            await p.evaluate("document.getElementById('ws-rs-close').click(); document.getElementById('bc-ws-confirm-discard').click()");
            await h.eventually(async () => assert.equal(await windowOpen(), false));
            await autoOff(); await p.evaluate("document.getElementById('ws-rs-close').click()");
            await h.eventually(async () => assert.equal(await question(), true));
            await p.evaluate("document.getElementById('bc-ws-confirm-save').click()");
            await h.eventually(async () => assert.equal(await windowOpen(), false));
            assert.deepEqual(await puts(), [false], 'Save from the question turns the destination off');
            assert.equal(await p.evaluate('notices.at(-1)[0]'), 'Destination updated');
            await p.evaluate("document.querySelectorAll('.fake-bar').forEach(x => x.remove())");
            assert.equal(await p.evaluate("document.documentElement.scrollWidth"), width);
            assert.deepEqual(p.state.errors.filter((e) => e.source === 'exception'), []);
            await p.close();
            await ctx.dispose();
        }
        console.log('restream-issue-panel-chrome: real 390/1280 poll, focus, exact destination editor and owner actions; no Live borrowed from another slot');
    } finally {
        await browser.close();
        server.close();
        sink.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
