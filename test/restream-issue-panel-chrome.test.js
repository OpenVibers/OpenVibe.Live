'use strict';
// Real Go Live panel, five-second poll, and existing Studio edit form in Chromium. All API
// responses come from synthetic fixtures; no external connection or OAuth action is allowed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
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
const workspace = read('js/broadcast-workspace.js');
const rosterError = section(read('js/app.js'), 'function savedRsSettingsOnRosterError', '/** The access token');
const editor = section(workspace, 'const _wsRestreamPlatforms', '// ── Per-platform OAuth')
    + section(workspace, 'function _wsRenderRestreamConnect', '/** Open the OAuth popup')
    + section(workspace, 'function _wsRestreamPlatformChanged()', 'function _wsCopyOverlayUrl()');
const original = { id: 22, managed_stream_id: 2, platform: 'custom', name: 'Go Live destination', enabled: 1,
    server_url: 'rtmps://ingest.example.test/live', stream_key: '****1234', has_key: true };
const different = { ...original, id: 11, managed_stream_id: 1, name: 'Studio destination' };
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
const broadcastState = { activeStreamId: 901 };
let currentSlot = 2;
const calls = [], notices = [], actions = [];
let polls = 0;
const retryAt = Date.now() + 45000;
document.addEventListener('ov-restream-issue-action', (e) => actions.push(e.detail));
const getActiveStreamState = () => ({ streamData: { managed_stream_id: currentSlot } });
function canUseRobotStreamerRestream() { return false; }
function updateRsRestreamSlotUI() {}
function getRsRestreamSlotStreamId() { return null; }
function setRobotStreamerStatus() {}
function _glSyncRestreams() {}
function toast(text, tone) { notices.push([text, tone]); }
function _wsConnectPlatform() { calls.push({ url: 'unexpected-oauth-popup' }); }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function api(url, opts) {
    calls.push({ url, method: opts?.method || 'GET', body: opts?.body });
    if (url === '/restream/destinations?managed_stream_id=2') return { destinations: [dest, paused, needsRelink] };
    if (url === '/restream/destinations?managed_stream_id=1') return { destinations: [studio, studioPaused] };
    if (url === '/robotstreamer/integration?managed_stream_id=1') return { exists: false, integration: null };
    if (url === '/restream/status') {
        polls++;
        // Stream 902 is live on slot 1 with a run for destination 22: the slot-2 panel must not borrow its Live or Stop.
        return { boot: 1, sample: polls, slots: { 901: 2, 902: 1 }, serverTime: Date.now(), statuses: { 901: [
            { destId: 22, status: 'error', issue: connection, nextRestartAt: retryAt - (polls - 1) * 5000, attempt: 3 },
            { destId: 24, status: 'failed', issue: relinkIssue, attempt: 4 }
        ], 902: [{ destId: 22, status: 'live', attempt: 9 }] } };
    }
    if (url === '/restream/destinations/22' && opts?.method === 'PUT') return { destination: { ...dest, ...opts.body } };
    if (url === '/restream/destinations/23/start' && opts?.method === 'POST') return { ok: true };
    if (url === '/restream/destinations/12/start' && opts?.method === 'POST') throw new Error();
    throw new Error('Unexpected fixture request');
}
</script><script src="/issue.js"></script><script>
${rosterError}
${rsServerState}
${panel}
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
    if (req.url !== '/') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }); res.end(testHtml);
});
const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
sink.on('connect', (_req, socket) => socket.destroy());
const listen = (s) => new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
(async () => {
    await Promise.all([listen(server), listen(sink)]);
    const browser = await h.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    try {
        for (const width of [390, 1280]) {
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width, height: 900 });
            await captureTimer(p, { kind: 'interval', name: 'pollRestreamStatus', period: 5000 });
            await gotoReady(p, 'http://127.0.0.1:' + server.address().port + '/');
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
            await p.evaluate('currentSlot = 2; ' + q(edit) + '.click()');
            assert.deepEqual(await p.evaluate(`[actions.at(-1).handled, document.getElementById('ws-rs-name').value,
                document.getElementById('ws-rs-stream-key').value, !!document.getElementById('ws-rs-connect')]`), [true, 'Go Live destination', '', false]);
            await p.evaluate("document.getElementById('ws-rs-name').value = 'Edited Go Live destination';document.getElementById('ws-rs-save').click()");
            await h.eventually(async () => assert.ok(await p.evaluate("!document.getElementById('ws-rs-name')")));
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
