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
const panel = section(broadcast, 'const MARK_BUSY_16', '/* ── RobotStreamer Restream');
// The status poll in the panel also orders RobotStreamer relay replies: the real counters and
// state line come from broadcast.js too.
const rsServerState = section(broadcast, 'let _rsServerActionVersion', '/** Ask the server to (re)start passthrough');
// Each slot's RobotStreamer writes and reads are fenced by rsSlotIntent, at the top of broadcast.js.
const rsSlotIntents = section(broadcast, 'const _rsSlotIntegrationCache', 'async function fetchSlotRsIntegration');
const workspace = read('js/broadcast-workspace.js');
const editor = section(workspace, 'const _wsRestreamPlatforms', '// ── Per-platform OAuth')
    + section(workspace, 'function _wsRenderRestreamConnect', '/** Open the OAuth popup')
    + section(workspace, 'function _wsShowSlotRsRosterStatus(', 'function _wsCopyOverlayUrl()');
// The studio's windows and their questions, and app.js's way into the browser's top layer.
const windows = section(read('js/app.js'), 'function ovTopLayer(', '/**\n * Each open and each close')
    + section(workspace, 'function _wsShowOverlay(', '/**\n * Keep a quality change made while live');
const original = { id: 22, managed_stream_id: 2, platform: 'custom', name: 'Go Live destination', enabled: 1,
    server_url: 'rtmps://ingest.example.test/live', stream_key: '****1234', has_key: true };
const different = { ...original, id: 11, managed_stream_id: 1, name: 'Studio destination' };
const durable = { ...original, id: 23, name: 'Paused Go Live destination', cooldown_ms: 30000,
    last_error: 'old raw diagnostic fixture', issue: issues.forStatus(issues.issue('paused', 'custom'), { status: 'cooldown' }) };
const studioPaused = { ...durable, id: 12, managed_stream_id: 1, name: 'Paused Studio destination' };
const needsRelink = { ...original, id: 24, name: 'Go Live account destination', platform: 'twitch' };
const relinkIssue = issues.issue('token_revoked', 'twitch');
const connection = issues.forStatus(issues.issue('ingest_unreachable', 'custom'), { status: 'error', restartScheduled: true });
const robots = [
    { robot_id: 31, robot_name: 'Workshop', status: 'offline' },
    { robot_id: 32, robot_name: 'Garden', status: 'online' },
    { robot_id: 33, robot_name: 'Desk', status: 'unknown' },
];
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
const robots = ${JSON.stringify(robots)};
let rejectRobotSave = true;
let rejectRobotLogin = true;
let savedRobot = null;
let rosterFixture, waitingRoster, putFixture, waitingPut;
const persisted = { has_token: true, owner_id: '10', owner_name: 'persisted', robot_id: '90', stream_name: 'Saved robot',
    enabled: true, mirror_chat: true, robot_list_available: null, available_robots: [] };
let polls = 0;
const retryAt = Date.now() + 45000;
document.addEventListener('ov-restream-issue-action', (e) => actions.push(e.detail));
const getActiveStreamState = () => ({ streamData: { managed_stream_id: currentSlot } });
function canUseRobotStreamerRestream() { return false; }
function _ovRaiseToasts() {}
function updateRsRestreamSlotUI() {}
function getRsRestreamSlotStreamId() { return null; }
function setRobotStreamerStatus() {}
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
    if (url === '/robotstreamer/integration?managed_stream_id=1&settings_only=1') return { exists: true, integration: { ...persisted } };
    if (url === '/robotstreamer/integration?managed_stream_id=1') {
        const reply = rosterFixture;
        if (reply?.hold) await new Promise(resolve => { waitingRoster = resolve; });
        if (!reply || reply.down) throw new Error('optional roster unavailable');
        return { exists: true, integration: { ...persisted, robot_list_available: true, available_robots: reply.robots } };
    }
    if (url === '/robotstreamer/integration/login') {
        if (rejectRobotLogin) { rejectRobotLogin = false; throw new Error('RobotStreamer sign-in failed'); }
        return { user_name: 'my-robots', available_robots: robots, robot_list_available: true,
            integration: { has_token: true, robot_id: savedRobot, available_robots: robots, robot_list_available: true } };
    }
    if (url === '/robotstreamer/integration' && opts?.method === 'PUT') {
        const plan = putFixture;
        putFixture = null;
        if (plan?.hold) await new Promise(resolve => { waitingPut = resolve; });
        if (rejectRobotSave || plan?.refuse) { rejectRobotSave = false; throw new Error('RobotStreamer is temporarily busy'); }
        return { integration: { has_token: true, robot_id: opts.body.robot_input || savedRobot, enabled: 1, available_robots: robots } };
    }
    if (url === '/restream/destinations/22' && opts?.method === 'PUT') return { destination: { ...dest, ...opts.body } };
    if (url === '/restream/destinations/11' && opts?.method === 'PUT') return { destination: { ...studio, ...opts.body, id: 11 } };
    if (url === '/restream/destinations/23/start' && opts?.method === 'POST') return { ok: true };
    if (url === '/restream/destinations/12/start' && opts?.method === 'POST') throw new Error();
    throw new Error('Unexpected fixture request');
}
</script><script src="/issue.js"></script><script>
${rsSlotIntents}
${rsServerState}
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
            assert.match(labels, /Mirror RobotStreamer chat/);
            assert.match(labels, /Custom encoding/);
            assert.doesNotMatch(labels, /Mirror RS chat|Custom Encoding Overrides/);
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
            await p.evaluate("document.querySelector('[data-restream-platform=robotstreamer]').click()");
            assert.ok(await p.evaluate("!document.querySelector('#ws-rs-robotstreamer-fields').textContent.includes('Validate')"));
            assert.ok(await p.evaluate("document.getElementById('ws-rs-rs-token').closest('details').open === false"));
            const selected = "document.querySelector('[name=ws-rs-rs-robot]:checked')?.value";
            const submitLogin = () => p.evaluate(`(() => {
                document.getElementById('ws-rs-rs-sign-in').open = true;
                document.getElementById('ws-rs-rs-username').value = 'my-robots';
                document.getElementById('ws-rs-rs-password').value = 'test-password';
                const login = document.getElementById('ws-rs-rs-login');
                login.focus(); login.click();
            })()`);
            const active = () => p.evaluate('document.activeElement.id');
            const escape = () => p.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            // Escape with a change in the window asks first; these cases are about the window, so the answer is Discard.
            const drop = async () => { await escape(); await p.evaluate("document.getElementById('bc-ws-confirm-discard')?.click()"); await h.eventually(async () => assert.equal(await p.evaluate("!!document.getElementById('ws-rs-save')"), false)); };
            const openRobot = () => p.evaluate(`_wsShowRestreamForm(); document.querySelector('[data-restream-platform=robotstreamer]').click()`);
            const status = () => p.evaluate("document.getElementById('ws-rs-rs-status').textContent");
            const rosterStatus = () => p.evaluate("document.getElementById('ws-rs-rs-roster-status').textContent");

            await submitLogin();
            await h.eventually(async () => assert.equal(await status(), 'RobotStreamer sign-in failed'));
            assert.equal(await active(), 'ws-rs-rs-login', 'failed sign-in returns focus to its retry button');
            await escape();
            assert.equal(await p.evaluate("!!document.getElementById('ws-rs-save')"), false, 'Escape still dismisses after login failure');
            await openRobot();
            await submitLogin();
            await h.eventually(async () => assert.equal(await p.evaluate(selected), '32', 'first online robot is selected'));
            assert.deepEqual(await p.evaluate("Array.from(document.querySelectorAll('.bc-restream-robot-card small'), node => node.textContent)"),
                ['Offline', 'Online', 'Status unknown']);
            assert.equal(await p.evaluate("document.getElementById('ws-rs-rs-password').value"), '');
            await escape();

            await p.evaluate("savedRobot = '99'");
            await openRobot();
            await submitLogin();
            await h.eventually(async () => assert.equal(await p.evaluate(selected), '99', 'partial list keeps the saved robot selected'));
            await p.evaluate(`window.noticesAtSave = notices.length;
                const save = document.getElementById('ws-rs-save'); save.focus(); save.click();`);
            await h.eventually(async () => assert.equal(await status(), 'RobotStreamer is temporarily busy'));
            assert.equal(await active(), 'ws-rs-save', 'failed Save returns focus to its retry button');
            assert.equal(await p.evaluate('notices.length - noticesAtSave'), 0, 'the inline save error has no duplicate toast');
            await escape();
            assert.equal(await p.evaluate("!!document.getElementById('ws-rs-save')"), false, 'Escape still dismisses after Save failure');
            await openRobot();
            await submitLogin();
            await h.eventually(async () => assert.equal(await p.evaluate(selected), '99'));
            await escape();
            const robotEdit = '#bc-ws-restream-list [data-restreamid="rs"] button[title="Edit"]';
            await p.evaluate(`_wsRenderRestreamList(); ${q(robotEdit)}.focus(); ${q(robotEdit)}.click();
                document.querySelector('[name=ws-rs-rs-robot][value="33"]').click();
                const token = document.getElementById('ws-rs-rs-token');
                token.value = 'pasted-fixture';
                token.dispatchEvent(new Event('input', { bubbles: true }));
                document.getElementById('ws-rs-save').click();`);
            await h.eventually(async () => assert.ok(await p.evaluate("!document.getElementById('ws-rs-save')")));
            assert.ok(await p.evaluate(q(robotEdit) + ' === document.activeElement'), 'RobotStreamer restores focus to the replacement card opener');
            const robotSaves = await p.evaluate("calls.filter(x => x.url === '/robotstreamer/integration')");
            assert.deepEqual(robotSaves.map(x => [x.body.managed_stream_id, x.body.robot_input, x.body.token || '']), [[1, undefined, ''], [1, '33', 'pasted-fixture']]);
            assert.equal(await p.evaluate("calls.some(x => x.url.includes('/validate'))"), false);
            // Return the saved card immediately, then enrich the same sheet without
            // losing the saved selection, keyboard focus, or in-progress preferences.
            await p.evaluate("rosterFixture = { hold: true, robots: robots.slice(0, 2) }; void _wsLoadRestreamDests(1)");
            await h.eventually(async () => assert.ok(await p.evaluate("document.querySelector('[data-restreamid=rs]')?.textContent.includes('Saved robot')")));
            assert.ok(await p.evaluate("calls.some(x => x.url.endsWith('&settings_only=1'))"), 'Studio requests settings without waiting for the roster');
            await p.evaluate(q(robotEdit) + '.click()');
            await h.eventually(async () => assert.ok(await p.evaluate("typeof waitingRoster === 'function'")));
            assert.equal(await p.evaluate(selected), '90', 'saved target is editable before the optional read replies');
            assert.equal(await rosterStatus(), 'Saved for Saved robot on this slot.');
            assert.equal(await p.evaluate("document.getElementById('ws-rs-save').disabled"), false);
            await p.evaluate(`document.getElementById('ws-rs-rs-mirror-chat').click();
                document.querySelector('[name=ws-rs-rs-robot]:checked').focus(); waitingRoster();`);
            const rosterIds = () => p.evaluate("Array.from(document.querySelectorAll('[name=ws-rs-rs-robot]'), r => r.value)");
            await h.eventually(async () => assert.deepEqual(await rosterIds(), ['90', '31', '32']));
            assert.equal(await p.evaluate(selected), '90');
            assert.equal(await p.evaluate("document.activeElement.value"), '90', 'late roster preserves the selected card focus');
            assert.equal(await p.evaluate("document.getElementById('ws-rs-rs-mirror-chat').checked"), false, 'late roster leaves a changed preference alone');
            await drop();

            for (const fixture of [{ robots: [] }, { down: true }]) {
                await p.evaluate(`rosterFixture = ${JSON.stringify(fixture)}; _wsLoadRestreamDests(1)`);
                await p.evaluate(q(robotEdit) + '.click()');
                await h.eventually(async () => assert.equal(await p.evaluate('_wsSlotRsIntegration.robot_list_available'), !fixture.down));
                assert.equal(await p.evaluate(selected), '90', 'empty and unavailable rosters retain the saved target');
                assert.deepEqual(await rosterIds(), ['90']);
                assert.ok((await rosterStatus()).startsWith('Saved for Saved robot on this slot.'));
                if (fixture.down) assert.match(await rosterStatus(), /could not load the robot list/);
                assert.equal(await status(), '', 'the roster never writes into the action status line');
                await escape();
            }

            // A delayed roster (listed, empty or failed) may resolve while Save is in flight or after
            // it was accepted or refused. It updates only the roster line: "Saving…" stays until the
            // PUT settles, and a refused Save keeps its error.
            const rosterLines = {
                listed: 'Saved for Saved robot on this slot.',
                empty: 'Saved for Saved robot on this slot.',
                down: 'Saved for Saved robot on this slot. RobotStreamer could not load the robot list. Try signing in again.',
            };
            const rosterFixtures = { listed: { hold: true, robots: robots.slice(0, 2) }, empty: { hold: true, robots: [] }, down: { hold: true, down: true } };
            for (const [kind, fixture] of Object.entries(rosterFixtures)) {
                for (const refuse of [false, true]) {
                    for (const rosterFirst of [true, false]) {
                        const label = `${kind} roster ${rosterFirst ? 'before' : 'after'} Save ${refuse ? 'refusal' : 'success'}`;
                        await p.evaluate(`waitingRoster = null; waitingPut = null; rosterFixture = ${JSON.stringify(fixture)};
                            putFixture = { hold: true, refuse: ${refuse} }; _wsLoadRestreamDests(1)`);
                        await h.eventually(async () => assert.ok(await p.evaluate("_wsSlotRsIntegration?.robot_list_available === null && _wsSlotRsIntegration.robot_id === '90'")));
                        await p.evaluate(q(robotEdit) + '.click()');
                        await h.eventually(async () => assert.ok(await p.evaluate("typeof waitingRoster === 'function'")), label);
                        await p.evaluate("window.puts = calls.filter(x => x.method === 'PUT').length; document.getElementById('ws-rs-save').click()");
                        await h.eventually(async () => assert.ok(await p.evaluate("typeof waitingPut === 'function'")), label);
                        assert.equal(await status(), 'Saving…', label);
                        const releaseRoster = async (open) => {
                            await p.evaluate('window.savedSlot = _wsSlotRsIntegration; waitingRoster()');
                            if (!open) {
                                // The fixture's reply and applyRoster are microtasks, done before the next evaluate.
                                assert.deepEqual(await p.evaluate(`[_wsSlotRsIntegration === savedSlot, _wsSlotRsIntegration.robot_id,
                                    _wsSlotRsIntegration.robot_list_available ?? null, _wsSlotRsIntegration.available_robots.length]`),
                                [true, '99', null, robots.length], label + ': a late roster leaves the saved slot alone');
                                return;
                            }
                            await h.eventually(async () => assert.equal(await p.evaluate('_wsSlotRsIntegration.robot_list_available'), !fixture.down), label);
                            await h.eventually(async () => assert.equal(await rosterStatus(), rosterLines[kind]), label);
                        };
                        if (rosterFirst) {
                            await releaseRoster(true);
                            assert.equal(await status(), 'Saving…', label + ': the roster leaves "Saving…" until the PUT settles');
                            assert.ok(await p.evaluate("document.getElementById('ws-rs-save').disabled"), label + ': Save stays busy');
                        }
                        await p.evaluate('waitingPut()');
                        if (refuse) {
                            await h.eventually(async () => assert.equal(await status(), 'RobotStreamer is temporarily busy'), label);
                            if (!rosterFirst) await releaseRoster(true);
                            assert.equal(await status(), 'RobotStreamer is temporarily busy', label + ': a refused Save keeps its error');
                            assert.equal(await rosterStatus(), rosterLines[kind], label);
                            assert.equal(await p.evaluate("document.getElementById('ws-rs-save').disabled"), false, label);
                            await drop();
                        } else {
                            await h.eventually(async () => assert.ok(await p.evaluate("!document.getElementById('ws-rs-save')")), label);
                            if (!rosterFirst) await releaseRoster(false);
                            assert.equal(await p.evaluate("document.getElementById('ws-rs-rs-status')"), null, label);
                        }
                        assert.equal(await p.evaluate("calls.filter(x => x.method === 'PUT').length - puts"), 1, label);
                    }
                }
            }
            // The owner, 12-27, on a phone: "I don't see a save button on this interface … it doesn't change when I close the interface, and
            // there's no also close button". The site's bar lay over the title and the app bar over Save.
            await p.evaluate(`['top', 'bottom'].forEach((side) => { const bar = document.createElement('div'); bar.className = 'fake-bar';
                bar.style.cssText = 'position:fixed;left:0;right:0;height:64px;z-index:2147483000;background:#000;' + side + ':0'; document.body.append(bar); });
                window.robotRow = '#bc-ws-restream-list [data-restreamid="rs"] button[title="Edit"]'; document.querySelector(robotRow).click();`);
            const onTop = (id) => p.evaluate(`(() => { const el = document.getElementById('${id}'), r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })()`);
            const beside = () => p.evaluate("document.querySelector('.bc-restream-overlay').click()");
            const question = () => p.evaluate("!!document.getElementById('bc-ws-confirm-discard')");
            const windowOpen = () => p.evaluate("!!document.getElementById('ws-rs-save')");
            assert.deepEqual([await onTop('ws-rs-save'), await onTop('ws-rs-close'), await onTop('ws-rs-title')], [true, true, true], 'the title, Close and Save lie above both bars');
            assert.ok(await p.evaluate("(() => { const r = document.getElementById('ws-rs-close').getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })()"), 'Close is a full tap target');
            await beside();
            assert.deepEqual([await windowOpen(), await question()], [false, false], 'nothing changed: it just closes');
            const autoOff = () => p.evaluate("document.querySelector(robotRow).click(); document.getElementById('ws-rs-rs-enabled').checked || document.getElementById('ws-rs-rs-enabled').click(); document.getElementById('ws-rs-rs-enabled').click(); window.robotPuts = calls.filter(x => x.method === 'PUT').length;");
            const puts = () => p.evaluate("calls.filter(x => x.method === 'PUT').slice(robotPuts).map(x => x.body.enabled)");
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
            await p.evaluate("document.querySelector(robotRow).click(); document.querySelector('[data-restream-platform=twitch]').click(); document.getElementById('ws-rs-close').click()");
            assert.equal(await question(), true, 'another platform on a saved destination is a change');
            await p.evaluate("document.getElementById('bc-ws-confirm-discard').click()");
            await h.eventually(async () => assert.equal(await windowOpen(), false));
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
            assert.deepEqual(await puts(), [false], 'Save from the question turns auto-restream off');
            assert.equal(await p.evaluate('notices.at(-1)[0]'), 'Saved: auto-restream to RobotStreamer is off for this slot');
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
