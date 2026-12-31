'use strict';
// The help notice in the browser studio stays out of every share of this page, through the real code that shares it.
// Real Chrome, a fake Chat (/api/chat/… and /ws/chat) and the real broadcast-state.js, broadcast.js, call.js and
// dashboard-help-notices.js; the screen picker is answered by Chrome's fake picker (a whole screen, which shows this page too).
//   1. Going live in screen mode: broadcast.js's captureMediaInto opens the screen into the stream that is not made
//      yet (goLive's `pending`, not in broadcastState.streams until Live answered POST /streams). The card stays out
//      from the picker until the share ends, and comes back after it.
//   2. A call's screen share (the call dock on every page, call.js toggleCallScreen) shows this page to the call:
//      the card stays out while it lives, and comes back after it.
//   3. Chat's list of rooms (/chat/channels/moderation/mine) answers 503 when the studio opens: it is asked again,
//      and the notice shows without a new chat join. An ask without `ask` (the shape of the release before) still
//      takes the card out and brings it back.
//   4. Signed out while a failed read waits to be asked again (the page's clock moved on, CDP virtual time): nothing
//      is asked and nothing shows.
//   node test/studio-help-notices-share-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h, WebSocketServer;
try { h = require('openvibe-shared/browser-harness'); ({ WebSocketServer } = require('ws')); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('studio-help-notices-share-chrome: skipped'); process.exit(0); }

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, 'public', f), 'utf8');
const files = { '/broadcast-state.js': 'js/broadcast-state.js', '/broadcast.js': 'js/broadcast.js', '/call.js': 'js/call.js',
    '/dashboard-help-notices.js': 'js/dashboard-help-notices.js', '/help.css': 'css/features/help-notices.css' };
const TITLE = 'Studio share fixture';
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${TITLE}</title><link rel="stylesheet" href="/help.css"></head><body>
<section id="page-broadcast" class="page active">
<div class="chat-sidebar" id="bc-chat-sidebar"><div class="chat-header">STREAM CHAT</div>
  <div class="chat-messages" id="bc-chat-messages"></div><textarea id="bc-chat-input"></textarea></div></section>
<script>
let currentUser = { id: 7, username: 'user7', role: 'streamer' };
localStorage.setItem('token', 'tok-7');
window.toast = () => {};
async function api(p, opts = {}) {
    const r = await fetch('/api' + p, { method: opts.method || 'GET' });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: r.status, data };
    return data;
}
</script>
<script src="/broadcast-state.js"></script><script src="/broadcast.js"></script><script src="/call.js"></script>
<script src="/dashboard-help-notices.js"></script>
<script>
// The studio's chat socket, the way chat.js hands its frames on (handleChatMessage's first line).
const ws = new WebSocket('ws://' + location.host + '/ws/chat');
ws.onopen = () => ws.send(JSON.stringify({ type: 'join', token: localStorage.getItem('token') }));
ws.onmessage = (e) => { const msg = JSON.parse(e.data); if (msg.type === 'help_notice' || msg.type === 'auth') document.dispatchEvent(new CustomEvent('ov:chat-frame', { detail: msg })); };
</script></body></html>`;

const notice = { id: 'hn_7_a', at: '2026-12-30T10:00:00Z', who: { name: 'Sam', anon: false }, line: 'I do not feel safe tonight', before: [],
    room: { channel_id: 70, channel_user_id: 7, stream_id: 1, name: 'user7' }, link: 'http://chat.test/dashboard/moderation?line=501', more: 0, done_by: null };
let failMine = 0, mineAsked = 0, joins = 0;
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/api/chat/channels/moderation/mine') {
        mineAsked++;
        if (failMine > 0) { failMine--; return json(503, { error: 'unavailable' }); }
        return json(200, { channels: [{ id: 70, user_id: 7, moderation_settings: { channel_id: 70, help_notice_enabled: 1 } }] });
    }
    if (u.pathname === '/api/chat/channels/70/moderation/help-notices') return json(200, { notices: [notice] });
    if (u.pathname.startsWith('/api/')) return json(404, {});
    const f = files[u.pathname];
    if (f) { res.writeHead(200, { 'Content-Type': f.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(read(f)); }
    if (u.pathname === '/broadcast') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/ws/chat')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (w) => {
        w.on('message', (d) => { try { const m = JSON.parse(d); if (m.type === 'join') { joins++; w.send(JSON.stringify({ type: 'auth', authenticated: !!m.token, username: 'user7' })); } } catch { /* */ } });
    });
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-share-'));
    const browser = await h.launch({ tmpDir: tmp, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    const errors = [];
    const open = async () => {
        const context = await browser.newContext();
        await browser.send('Browser.grantPermissions', { origin: base, permissions: ['videoCapture', 'audioCapture'], browserContextId: context.id });
        const p = await h.openPage(browser, context, { width: 1280, height: 800 });
        await p.send('Runtime.enable');
        p.on('Runtime.exceptionThrown', (e) => errors.push(e.exceptionDetails && (e.exceptionDetails.exception?.description || e.exceptionDetails.text)));
        await p.goto(`${base}/broadcast`, { maxMs: 8000 });
        return p;
    };
    const until = (p, expr, what, timeout = 6000) => h.eventually(async () => assert.ok(await p.evaluate(expr), what), { timeout });
    const cards = `document.querySelectorAll('#bc-help-notices:not([hidden]) .dash-help-notice').length`;
    // Watched every animation frame from the moment a share is asked for: was the card ever on the page meanwhile?
    // (Its listener comes after the notices' own, so it looks once they took the ask.)
    const WATCH = `(() => { window.__seen = 0; window.__watch = false; const tick = () => { if (!window.__watch) return;
        if (document.querySelector('#bc-help-notices:not([hidden]) .dash-help-notice')) window.__seen++; requestAnimationFrame(tick); };
        document.addEventListener('ov:display-capture', (e) => { if (e.detail && e.detail.asking && !window.__watch) { window.__watch = true; tick(); } });
        return 1; })()`;
    const gesture = async (p, expression) => {
        const r = await p.send('Runtime.evaluate', { userGesture: true, awaitPromise: true, returnByValue: true, expression });
        assert.ok(!r.exceptionDetails, `runs: ${JSON.stringify(r.exceptionDetails && (r.exceptionDetails.exception?.description || r.exceptionDetails.text))}`);
        return r.result.value;
    };
    // Two animation frames: what the page shows has been drawn (no timed wait).
    const frames = (p) => p.evaluate(`new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(1))))`);
    const live = async (p, what) => {
        // The card is drawn again (the notice comes again on the chat socket, as a follow-up does): still out.
        await p.evaluate(`document.dispatchEvent(new CustomEvent('ov:chat-frame', { detail: { type: 'help_notice', notice: ${JSON.stringify(notice)} } })); 1`);
        await frames(p);
        assert.strictEqual(await p.evaluate(cards), 0, `${what}: the card is out while the share lives`);
        assert.strictEqual(await p.evaluate('window.__seen'), 0, `${what}: the card was never on the page while the share lived`);
        assert.match(await p.evaluate(`document.getElementById('bc-help-notices').textContent`), /wait while you share a screen or a tab/, `${what}: one line says why`);
    };
    try {
        // 1. Going live in screen mode: the real captureMediaInto into goLive's pending stream (not in broadcastState.streams).
        let p = await open();
        await until(p, `${cards} === 1`, 'the open notice shows in the studio');
        await p.evaluate(WATCH);
        const surface = await gesture(p, `(async () => {
            broadcastState.settings.screenShare = true;
            broadcastState.settings.screenSystemAudio = 'exclude';
            window.__pending = createStreamState(null);
            await captureMediaInto(window.__pending, { skipMic: true, deferOverlay: true });
            return window.__pending._screenStream.getVideoTracks()[0].getSettings().displaySurface;
        })()`);
        assert.ok(surface, `a screen is shared (${surface})`);
        assert.strictEqual(await p.evaluate('broadcastState.streams.size'), 0, 'the stream is not made yet, as in goLive');
        await live(p, 'going live in screen mode');
        await p.evaluate(`window.__watch = false; window.__pending._screenStream.getTracks().forEach((t) => t.stop()); 1`);
        await until(p, `${cards} === 1`, 'the share ended: the card is back', 4000);
        await p.close();

        // 2. A call's screen share from the call dock, on the studio page.
        p = await open();
        await until(p, `${cards} === 1`, 'the open notice shows in the studio (call)');
        await p.evaluate(WATCH);
        await gesture(p, `(async () => {
            callState.joined = true; callState.callMode = 'mic+cam'; callState.localStream = new MediaStream();
            await toggleCallScreen();
            if (!callState.screenTrack) throw new Error('the call shares nothing');
            return callState.screenTrack.getSettings().displaySurface;
        })()`);
        await live(p, 'a call share');
        await p.evaluate(`window.__watch = false; callState.screenTrack.stop(); callState.screenTrack.dispatchEvent(new Event('ended')); 1`);
        await until(p, `${cards} === 1`, 'the call share ended: the card is back', 4000);
        await p.close();

        // 3. Chat's list of rooms fails when the studio opens: asked again, the notice shows, on the same chat join.
        failMine = 2; mineAsked = 0;
        const joined = joins;
        p = await open();
        await until(p, `${cards} === 1`, 'a failed read of the rooms is asked again, and the notice shows', 12000);
        assert.ok(mineAsked >= 3, `the rooms were asked again (${mineAsked})`);
        assert.strictEqual(joins - joined, 1, 'no new chat join was needed');
        await p.evaluate(`document.dispatchEvent(new CustomEvent('ov:display-capture', { detail: { asking: true } })); 1`);
        assert.strictEqual(await p.evaluate(cards), 0, 'an ask without its key: the card is out');
        await p.evaluate(`document.dispatchEvent(new CustomEvent('ov:display-capture', { detail: { asking: false } })); 1`);
        assert.strictEqual(await p.evaluate(cards), 1, 'its answer: the card is back');
        await p.close();

        // 4. Signed out while the failed read waits: the retry asks nothing and shows nothing.
        failMine = 100; mineAsked = 0;   // every read fails (the page asks once at load and once on the chat's join)
        p = await open();
        await h.eventually(async () => assert.ok(mineAsked >= 1, 'the first read failed'), { timeout: 6000 });
        await p.evaluate(`currentUser = null; window.dispatchEvent(new CustomEvent('openvibe-auth-changed', { detail: { user: null } })); 1`);
        const asked = mineAsked;
        // The page's clock moves on 10 s, past the first retries (2 s, then 4 s, each at most 1.25 times that).
        const moved = new Promise((ok) => p.on('Emulation.virtualTimeBudgetExpired', ok));
        await p.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 10000 });
        await moved;
        assert.strictEqual(mineAsked, asked, 'signed out: not asked again');
        assert.strictEqual(await p.evaluate(cards), 0, 'signed out: nothing shows');
        await p.close();
        failMine = 0;

        assert.deepStrictEqual(errors.filter(Boolean), [], 'no page errors');
        console.log('studio-help-notices-share-chrome: the notice stays out of a screen opened at Go live and of a call\'s screen share, and a failed read of the rooms is asked again (not once signed out)');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
