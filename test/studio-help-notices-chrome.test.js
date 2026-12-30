'use strict';
// Somebody in the chat may need help, in the browser studio (a phone going live has the studio open, not the dashboard).
// Real Chrome with a fake camera (--use-fake-device-for-media-stream) and a fake Chat (/api/chat/… and /ws/chat; its
// socket sends every frame to every socket, so what shows is Live's own doing). The real broadcast-studio.js mounts on
// the fake camera's stream with the real stylesheets; the real dashboard-help-notices.js shows the notices; the chat
// socket is fed by chat.js's real handleChatMessage hook.
//   1. At 390x844, 844x390 and 360x640 (touch): the card at the top of the studio's chat, read when the chat socket
//      joins; no second socket. It covers none of the studio's controls (End, the rail, the tabs), stays on the screen,
//      has 44 px targets and no sideways scroll, and is never in the picture's box.
//   2. A frame on the chat socket comes in live; an anon says "anon" (never "guest"); a room the streamer only
//      moderates stays off the studio; Done closes it through Chat, which says "Done by NAME" for a moment.
//   3. A screen share asked for (broadcast.js's ov:display-capture) takes the card out at once; a real tab capture of
//      this tab keeps it out, its frame is kept as a picture, and one line says why; when it ends the card is back.
//   4. 390 and 1280 px, dark and light: the words stand out, targets 44 px, no sideways scroll.
// OV_SHOTS=<dir> keeps pictures (each size and theme, and what the tab capture shows).
//   node test/studio-help-notices-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h, WebSocketServer, BUILTIN_THEMES;
try { h = require('openvibe-shared/browser-harness'); ({ WebSocketServer } = require('ws')); ({ BUILTIN_THEMES } = require('openvibe-shared/builtin-themes')); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('studio-help-notices-chrome: skipped'); process.exit(0); }

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, 'public', f), 'utf8');
const reg = JSON.parse(read('features.json')).features;
assert.ok(reg.broadcast.js.includes('/js/dashboard-help-notices.js'), 'the go-live page loads the notices');
assert.ok(reg.broadcast.css.includes('/css/features/help-notices.css') && reg.dashboard.css.includes('/css/features/help-notices.css'), 'both pages load the card\'s styles');
// The chat socket's frames reach the notices through chat.js's handleChatMessage: its first lines, before the switch.
const chatJs = read('js/chat.js');
const hookAt = chatJs.indexOf('function handleChatMessage(msg) {');
const hook = chatJs.slice(hookAt, chatJs.indexOf('    switch (msg.type) {', hookAt)) + '}';
assert.ok(hookAt >= 0 && /ov:chat-frame/.test(hook), 'chat.js hands the chat socket\'s help frames on');
// broadcast.js says a share is asked for before the browser's picker opens.
const bc = read('js/broadcast.js');
assert.ok(bc.indexOf('asking(true);') > 0 && bc.indexOf('asking(true);') < bc.indexOf('await navigator.mediaDevices.getDisplayMedia(displayConstraints)'), 'the share is said before it is asked for');
const files = { '/style.css': 'css/style.css', '/broadcast.css': 'css/features/broadcast.css', '/bc.css': 'css/broadcast.css', '/help.css': 'css/features/help-notices.css',
    '/broadcast-studio.js': 'js/broadcast-studio.js', '/dashboard-help-notices.js': 'js/dashboard-help-notices.js' };

const rows = Array.from({ length: 8 }, (_, i) => `<div class="chat-msg">viewer_${i}: hello ${i}</div>`).join('');
const page = `<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8"><title>Studio help fixture</title><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/broadcast.css"><link rel="stylesheet" href="/bc.css"><link rel="stylesheet" href="/help.css">
<style>i.fa-solid{display:inline-block;width:1em}</style></head><body>
<span id="bc-uptime" hidden>0:42</span><span id="bc-viewer-count" hidden>12</span>
<section id="page-broadcast" class="page active"><div class="broadcast-layout"><div class="broadcast-main"><div id="bc-browser-broadcast" style="display:block">
  <div id="bc-video-container" class="bc-video-container"><video id="bc-video-preview" muted playsinline autoplay></video></div>
</div></div>
<div class="chat-sidebar" id="bc-chat-sidebar"><div class="chat-header"><span>STREAM CHAT</span></div><div class="chat-users-panel"></div>
  <div class="chat-messages" id="bc-chat-messages">${rows}</div>
  <div class="chat-input-area"><div class="chat-input-row"><textarea id="bc-chat-input" class="chat-textarea" rows="1"></textarea></div></div></div>
</div></section>
<script>
let currentUser = { id: 7, username: 'user7', role: 'streamer' };
localStorage.setItem('token', 'tok-7');
window.toast = () => {};
window.copyWords = async (t) => { window.__copied = t; return true; };
window.handleLinkClick = (e) => { e.preventDefault(); window.__left = true; };
async function api(p, opts = {}) {
    const r = await fetch('/api' + p, { method: opts.method || 'GET', headers: { 'X-As': '7' } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: r.status, data };
    return data;
}
var broadcastState, getActiveStreamState;
window.__ready = navigator.mediaDevices.getUserMedia({ video: true }).then((camera) => {
    const ss = { localStream: camera, streamData: { title: 'Test' } };
    broadcastState = { activeStreamId: 1, settings: {}, streams: new Map([[1, ss]]) };
    getActiveStreamState = () => ss;
    document.getElementById('bc-video-preview').srcObject = camera;
    window.__ss = ss;
    const s = document.createElement('script'); s.src = '/broadcast-studio.js'; document.body.append(s);
    return 1;
});
// The studio's chat socket, the way chat.js opens it: the token in the join, every frame to handleChatMessage.
${hook}
let chatWs = null;
function openChat() {
    const ws = new WebSocket('ws://' + location.host + '/ws/chat?stream=1');
    chatWs = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', streamId: 1, token: localStorage.getItem('token') }));
    ws.onmessage = (e) => { try { handleChatMessage(JSON.parse(e.data)); } catch { /* */ } };
}
</script>
<script src="/dashboard-help-notices.js"></script>
<script>window.__ready.then(openChat);</script></body></html>`;

// The fake Chat. 7 owns channel 70; 7 also moderates 100 (owner 10).
const HELP = { text: 'Help lines to pass on: findahelpline.com · US 988 · Australia 000 or 13 11 14 · 112', href: 'https://findahelpline.com' };
const notice = (id, owner, at, line, extra = {}) => ({ id, at, who: { name: 'Sam', anon: false }, line, before: ['first line before', 'second line before'],
    room: { channel_id: owner * 10, channel_user_id: owner, stream_id: 1, name: `user${owner}` }, link: 'http://chat.test/dashboard/moderation?line=501', help: HELP, more: 0, done_by: null, ...extra });
let notices;
const asked = [];
const sockets = new Set();
let upgrades = 0;   // every chat socket opened
const push = (n) => {
    const own = n.room.channel_user_id;
    notices[own] = [...(n.done_at ? [] : [n]), ...(notices[own] || []).filter((x) => x.id !== n.id)];
    for (const ws of sockets) ws.send(JSON.stringify({ type: 'help_notice', notice: n }));
};
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname.startsWith('/api/chat/')) {
        asked.push(req.method + ' ' + u.pathname);
        const settings = (ch) => ({ channel_id: ch, help_notice_enabled: 1 });
        if (u.pathname === '/api/chat/channels/moderation/mine') {
            return json(200, { channels: [{ id: 70, user_id: 7, moderation_settings: settings(70) }, { id: 100, user_id: 10, moderation_settings: settings(100) }] });
        }
        const m = /^\/api\/chat\/channels\/(\d+)\/moderation\/help-notices(?:\/([^/]+)\/done)?$/.exec(u.pathname);
        if (!m) return json(404, {});
        const owner = Number(m[1]) / 10;
        if (!m[2]) return json(200, { notices: notices[owner] || [] });
        const n = (notices[owner] || []).find((x) => x.id === decodeURIComponent(m[2]));
        if (!n) return json(404, {});
        const closed = { ...n, done_at: '2026-12-30T10:10:00Z', done_by: { name: 'user7' } };
        json(200, { notice: closed });
        return push(closed);
    }
    const f = files[u.pathname];
    if (f) { res.writeHead(200, { 'Content-Type': f.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(read(f)); }
    if (u.pathname === '/broadcast') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/ws/chat')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
        sockets.add(ws);
        upgrades++;
        ws.on('message', (d) => { try { const m = JSON.parse(d); if (m.type === 'join') ws.send(JSON.stringify({ type: 'auth', authenticated: !!m.token, username: 'user7' })); } catch { /* */ } });
        ws.on('close', () => sockets.delete(ws));
    });
});

const MEASURE = `(() => {
    const box = (e) => { const s = getComputedStyle(e), r = e.getBoundingClientRect();
        return s.display === 'none' || s.visibility === 'hidden' || !r.width ? null : { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
    const region = document.getElementById('bc-help-notices');
    const card = region && !region.hidden ? box(region) : null;
    const controls = {};
    for (const b of document.querySelectorAll('.bcs button, .bcs-side-tab')) { const x = box(b); if (x) controls[b.id || b.dataset.act || b.dataset.side || b.className] = x; }
    const targets = [...document.querySelectorAll('#bc-help-notices :is(a, button)')].map((x) => x.getBoundingClientRect());
    const c = document.querySelector('#bc-help-notices .dash-help-notice, #bc-help-notices .dash-help-done');
    return { vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth, card, controls, studio: document.body.classList.contains('bc-studio-on'),
        small: targets.filter((r) => r.width < 44 || r.height < 44).length, inPicture: !!document.querySelector('#bc-video-container #bc-help-notices, canvas #bc-help-notices'),
        inChat: !!document.querySelector('#bc-chat-sidebar > #bc-help-notices'), fg: c && getComputedStyle(c).color, bg: c && getComputedStyle(c).backgroundColor,
        text: region ? region.textContent.replace(/\\s+/g, ' ').trim() : '' };
})()`;
const overlap = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-help-'));
    const browser = await h.launch({ tmpDir: tmp, args: ['--use-fake-device-for-media-stream', '--auto-accept-this-tab-capture', '--auto-select-tab-capture-source-by-title=Studio help fixture', '--autoplay-policy=no-user-gesture-required'] });
    const shots = process.env.OV_SHOTS;
    const shoot = async (p, name) => {
        if (!shots) return;
        fs.mkdirSync(shots, { recursive: true });
        fs.writeFileSync(path.join(shots, name), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    };
    const open = async (width, height, touch) => {
        notices = { 7: [notice('hn_7_a', 7, '2026-12-30T10:00:00Z', 'I do not feel safe tonight')], 10: [notice('hn_10_a', 10, '2026-12-30T10:01:00Z', 'a line in a room 7 moderates')] };
        const context = await browser.newContext();
        // The camera is allowed for the page (no fake picker: a fake picker shares a whole screen, never this tab).
        await browser.send('Browser.grantPermissions', { origin: base, permissions: ['videoCapture'], browserContextId: context.id });
        const p = await h.openPage(browser, context, { width, height });
        if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
        await p.goto(`${base}/broadcast`, { maxMs: 8000 });
        return p;
    };
    const until = (p, expr, what, timeout = 6000) => h.eventually(async () => assert.ok(await p.evaluate(expr), what), { timeout });
    const shown = (p) => p.evaluate(`[...document.querySelectorAll('#bc-help-notices:not([hidden]) .dash-help-notice')].map((c) => c.dataset.noticeId)`);
    try {
        // 1. Each phone size: the card at the top of the studio's chat, clear of every control.
        for (const [w, hgt] of [[390, 844], [844, 390], [360, 640]]) {
            const at = `${w}x${hgt}`;
            const before = upgrades;
            const p = await open(w, hgt, true);
            await until(p, `!!document.getElementById('bcs-end') && document.body.classList.contains('bc-studio-on')`, `${at}: the studio is up on the fake camera`);
            await until(p, `document.querySelectorAll('#bc-help-notices .dash-help-notice').length === 1`, `${at}: the open notice shows`);
            assert.strictEqual(upgrades - before, 1, `${at}: one chat socket, the studio's own (the notices open none)`);
            assert.deepStrictEqual(await shown(p), ['hn_7_a'], `${at}: the streamer's own room only, not a room they moderate`);
            const m = await p.evaluate(MEASURE);
            assert.ok(m.studio && m.card && m.inChat && !m.inPicture, `${at}: in the chat, not in the picture: ${JSON.stringify(m.card)}`);
            assert.ok(m.text.includes('Sam may need help') && m.text.includes('I do not feel safe tonight') && m.text.includes('Done'), `${at}: the dashboard's card: ${m.text}`);
            assert.ok(Object.keys(m.controls).length >= 5 && m.controls['bcs-end'], `${at}: the controls are measured: ${Object.keys(m.controls)}`);
            for (const [name, c] of Object.entries(m.controls)) assert.ok(!overlap(m.card, c), `${at}: the card does not cover ${name}: ${JSON.stringify([m.card, c])}`);
            assert.ok(m.card.l >= 0 && m.card.t >= 0 && m.card.r <= m.vw && m.card.b <= m.vh, `${at}: on the screen ${JSON.stringify(m.card)}`);
            assert.ok(m.sw <= m.vw, `${at}: no sideways scroll`);
            assert.strictEqual(m.small, 0, `${at}: every target 44 px`);
            await shoot(p, `studio-help-${at}.png`);

            if (w === 390) {
                // 2. Live frames on the chat socket: a new one and an anon; another room's dropped; Done through Chat.
                push(notice('hn_7_b', 7, '2026-12-30T10:05:00Z', 'nobody would notice if I was gone', { who: { name: 'anon4821', anon: true } }));
                push(notice('hn_7_c', 7, '2026-12-30T10:06:00Z', 'help me please', { who: { name: 'Kim', anon: true } }));
                push(notice('hn_10_b', 10, '2026-12-30T10:07:00Z', 'another line in the moderated room'));
                await until(p, `document.querySelectorAll('#bc-help-notices .dash-help-notice').length === 3`, 'new notices come in on the chat socket');
                const text = (await p.evaluate(MEASURE)).text;
                assert.ok(text.includes('anon4821 may need help') && text.includes('Kim (anon) may need help'), `an anon says anon: ${text}`);
                assert.ok(!/guest/i.test(text), 'never "guest"');
                assert.deepStrictEqual((await shown(p)).sort(), ['hn_7_a', 'hn_7_b', 'hn_7_c'], 'a room 7 only moderates stays off the studio');
                await p.evaluate(`document.querySelector('#bc-help-notices .dash-help-notice[data-notice-id="hn_7_b"] .dash-help-actions button.btn-outline').click(); 1`);
                assert.strictEqual(await p.evaluate(`document.activeElement.id`), 'bc-chat-input', 'Answer in chat goes to the chat\'s box, the stream stays');
                assert.strictEqual(await p.evaluate(`document.querySelector('#bc-help-notices a').target`), '_blank', 'Open the line opens a new tab');
                await p.evaluate(`[...document.querySelectorAll('#bc-help-notices .dash-help-notice[data-notice-id="hn_7_b"] button')].find((b) => b.textContent.includes('Done')).click(); 1`);
                await until(p, `document.querySelector('#bc-help-notices .dash-help-done')?.textContent === 'Done by user7'`, 'Done by NAME for a moment');
                assert.ok(asked.includes('POST /api/chat/channels/70/moderation/help-notices/hn_7_b/done'), 'Done asks Chat');
                assert.ok(!(await shown(p)).includes('hn_7_b'), 'it is gone');
                assert.ok(!asked.some((a) => a.includes('/channels/100/moderation/help-notices/')), 'nothing is done in another room');
                await until(p, `!document.querySelector('#bc-help-notices .dash-help-done')`, 'the moment passes', 7000);

                // 3. A screen share: asked for, the card is out at once; a tab capture of this tab keeps it out.
                await p.evaluate(`document.dispatchEvent(new CustomEvent('ov:display-capture', { detail: { asking: true } })); 1`);
                assert.deepStrictEqual(await shown(p), [], 'asked for: the card is out before the picker opens');
                const r = await p.send('Runtime.evaluate', { userGesture: true, awaitPromise: true, returnByValue: true, expression: `(async () => {
                    const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include' });
                    window.__ss._screenStream = s;
                    document.dispatchEvent(new CustomEvent('ov:display-capture', { detail: { asking: false } }));
                    return s.getVideoTracks()[0].getSettings().displaySurface;
                })()` });
                assert.ok(!r.exceptionDetails, `the tab capture runs: ${JSON.stringify(r.exceptionDetails && r.exceptionDetails.exception)}`);
                assert.strictEqual(r.result.value, 'browser', 'this tab is captured');
                await new Promise((ok) => setTimeout(ok, 1300));
                assert.deepStrictEqual(await shown(p), [], 'while the tab capture runs the card stays out');
                const said = (await p.evaluate(MEASURE)).text;
                assert.strictEqual(said, 'Help notices wait while you share a screen or a tab: viewers would see them here.', 'one line says why');
                // What the tab capture shows: a frame of it, kept as a picture.
                const frame = await p.evaluate(`(async () => {
                    const v = document.createElement('video'); v.muted = true; v.srcObject = window.__ss._screenStream; await v.play();
                    await new Promise((ok) => setTimeout(ok, 600));
                    const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
                    return c.toDataURL('image/png').split(',')[1];
                })()`);
                assert.ok(frame && frame.length > 1000, 'the tab capture gave a frame');
                if (shots) fs.writeFileSync(path.join(shots, 'studio-help-tab-capture-frame.png'), Buffer.from(frame, 'base64'));
                await p.evaluate(`window.__ss._screenStream.getTracks().forEach((t) => t.stop()); 1`);
                await until(p, `document.querySelectorAll('#bc-help-notices .dash-help-notice').length === 2`, 'the share ended: the card is back', 4000);
            }
            await p.close();
        }

        // 4. 390 and 1280 px, dark and light (1280: the go-live page's chat beside the picture, no studio).
        for (const [w, hgt] of [[390, 844], [1280, 800]]) for (const theme of ['dark', 'light']) {
            const vars = BUILTIN_THEMES.find((t) => t.id === (theme === 'light' ? 'paper' : 'vibe')).variables;
            const p = await open(w, hgt, w < 700);
            await until(p, `document.querySelectorAll('#bc-help-notices .dash-help-notice').length === 1`, `${w} ${theme}: the notice shows`);
            await p.evaluate(`(() => { document.documentElement.dataset.themeMode = ${JSON.stringify(theme)};
                for (const [k, v] of Object.entries(${JSON.stringify(vars)})) document.documentElement.style.setProperty(k, v); return 1; })()`);
            await new Promise((ok) => setTimeout(ok, 400));
            const m = await p.evaluate(MEASURE);
            assert.strictEqual(m.studio, w < 700, `${w}: the studio only on the phone`);
            assert.ok(m.inChat && !m.inPicture, `${w} ${theme}: in the chat`);
            assert.ok(m.card && m.card.l >= 0 && m.card.t >= 0 && m.card.r <= m.vw && m.card.b <= m.vh, `${w} ${theme}: on the screen ${JSON.stringify(m.card)}`);
            assert.ok(m.sw <= m.vw, `${w} ${theme}: no sideways scroll`);
            assert.strictEqual(m.small, 0, `${w} ${theme}: every target 44 px`);
            assert.ok(m.fg && m.fg !== m.bg, `${w} ${theme}: the words stand out (${m.fg} on ${m.bg})`);
            await shoot(p, `studio-help-${w}-${theme}.png`);
            await p.close();
        }
        console.log('studio-help-notices-chrome: the notice heads the studio\'s chat from its own socket at 390x844, 844x390 and 360x640, clear of every control, says anon, closes with Done, and stays out of a tab capture');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
