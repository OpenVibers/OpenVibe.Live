'use strict';
/* Real Live mini-player and pinned Shared embed in Chromium. A loopback Chat origin speaks the
 * production embed protocol; the picture is a canvas stream, with no real account or provider. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_MINI_CHAT_BROWSER === '1') throw new Error('mini-player-chat-embed-chrome needs Chrome');
    console.log('mini-player-chat-embed-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '..');
const liveScript = fs.readFileSync(path.join(root, 'public/js/ov-mini-player.js'), 'utf8')
    .replace('const CHAT_TIMEOUT_MS = 12000;', 'const CHAT_TIMEOUT_MS = 1000;');
const sharedScriptPath = require.resolve('openvibe-shared/ov-chat-embed');
const sharedScript = fs.readFileSync(sharedScriptPath);
const sharedCss = fs.readFileSync(path.join(path.dirname(sharedScriptPath), 'ov-chat-embed.css'));
let hostOrigin, chatOrigin, roomMode, helperMode, helperLoads, received;

function reply(res, status, type, body, headers) {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
    res.end(body);
}

const chat = http.createServer((req, res) => {
    const u = new URL(req.url, chatOrigin);
    const target = u.searchParams.get('path');
    const origin = JSON.stringify(hostOrigin);
    received.push(u.pathname);
    if (u.pathname === '/embed/app') {
        // Chat speaks as the actual iframe and reports whether the requested cookie stuck.
        return reply(res, 200, 'text/html', `<!doctype html><script>
window.addEventListener('message', (e) => {
    if (e.source !== parent || e.origin !== ${origin} || e.data?.type !== 'ov-chat-token') return;
    parent.postMessage({ type:'fixture-bootstrap-token', token:e.data.token }, ${origin});
    const accepted = ${roomMode !== 'refused'} && !!e.data.token;
    parent.postMessage({ type:'ov-chat-ready', signed_in:accepted }, ${origin});
    const room = new URL(${JSON.stringify(target)}, location.origin);
    room.searchParams.set('oc_from', ${origin});
    if (accepted) room.searchParams.set('fixture_signed','1');
    location.replace(room.href);
});
parent.postMessage({ type:'ov-chat-hello', path:'/embed/app' }, ${origin});
</script>`);
    }
    if (u.pathname !== '/channel/bob' || roomMode === 'missing' || u.searchParams.get('oc_from') !== hostOrigin) {
        return reply(res, 404, 'text/plain', 'Room not found');
    }
    const policy = roomMode === 'blocked' ? "'none'" : hostOrigin;
    const signed = u.searchParams.get('fixture_signed') === '1';
    return reply(res, 200, 'text/html', `<!doctype html><body>${signed ? '<textarea aria-label="Chat message"></textarea>' : '<button id="signin" type="button">Sign in</button>'}
<script>
const origin = ${origin};
const button = document.getElementById('signin');
button?.addEventListener('click', () => parent.postMessage({ type:'ov-chat-signin' }, origin));
window.addEventListener('message', (e) => {
    if (e.source !== parent || e.origin !== origin) return;
    if (e.data?.type === 'fixture-click-signin') button?.click();
    if (e.data?.type === 'ov-chat-theme') parent.postMessage({ type:'fixture-theme', scheme:e.data.scheme, shell:e.data.shell },origin);
    if (e.data?.type === 'ov-chat-token') parent.postMessage({ type:'fixture-room-token', token:e.data.token },origin);
});
parent.postMessage({ type:'ov-chat-hello', path:location.pathname }, origin);
parent.postMessage({ type:'fixture-room', signed:${signed} }, origin);
</script>`, { 'content-security-policy': 'frame-ancestors ' + policy });
});

const host = http.createServer((req, res) => {
    const u = new URL(req.url, hostOrigin);
    if (u.pathname === '/ov-mini-player.js') return reply(res, 200, 'application/javascript', liveScript);
    if (u.pathname === '/shared/ov-chat-embed.css') return reply(res, 200, 'text/css', sharedCss);
    if (u.pathname === '/shared/ov-chat-embed.js') {
        helperLoads.push([u.searchParams.get('v'), u.searchParams.get('mp_retry')]);
        if (helperMode === 'fail') return reply(res, 503, 'text/plain', 'Helper unavailable');
        if (helperMode === 'empty') return reply(res, 200, 'application/javascript', '/* exported nothing */');
        if (helperMode === 'hang') return; // The host's holder deadline must release this request without a load/error.
        return reply(res, 200, 'application/javascript', sharedScript);
    }
    if (u.pathname !== '/@bob') return reply(res, 404, 'text/plain', 'Unknown fixture path');
    const theme = BUILTIN_THEMES.find(({ id }) => id === u.searchParams.get('theme'));
    if (!theme) return reply(res, 400, 'text/plain', 'Unknown theme');
    const token = u.searchParams.get('signed') === '1' ? 'fixture-session-inert' : null;
    const vars = Object.entries(theme.variables).map(([key, value]) => key + ':' + value).join(';');
    return reply(res, 200, 'text/html', `<!doctype html><html data-theme="${theme.id}" data-theme-mode="${theme.mode}" data-ov-motion="off">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{${vars};color-scheme:${theme.mode}}body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:sans-serif}
#video-container{width:min(640px,100%);aspect-ratio:16/9;background:#111}.ovnav-appbar{position:fixed;bottom:0;height:56px;inset-inline:0}
@media(min-width:760px){.ovnav-appbar{display:none}}</style>
<div id="video-container"><video id="video-element" muted playsinline></video></div><span id="ch-display-name">bob</span>
<div class="ovnav-appbar"></div><a id="openvibe-login-btn" href="/signin">Sign in</a>
<script>
window.__echo = []; window.__loginClicks = 0;
document.getElementById('openvibe-login-btn').addEventListener('click', (e) => { e.preventDefault(); window.__loginClicks++; });
window.OpenVibeChatBase = ${JSON.stringify(chatOrigin)};
window.ov = { url: (p) => p + '?v=fixture-revision' };
window.fixtureToken = ${JSON.stringify(token)};
function getStoredAuthToken(){ return window.fixtureToken; }
window.addEventListener('message', (e) => {
    if(e.origin === window.OpenVibeChatBase && e.data?.type?.startsWith('fixture-')) window.__echo.push(e.data);
});
</script>
<script src="/ov-mini-player.js"></script>
<script>
(async () => {
    const canvas = document.createElement('canvas'); canvas.width = 64; canvas.height = 36;
    const ctx = canvas.getContext('2d'); ctx.fillRect(0,0,64,36);
    const video = window.keptVideo = document.getElementById('video-element');
    video.srcObject = window.keptStream = canvas.captureStream(10);
    window.keptTicker = setInterval(() => { ctx.fillStyle = ctx.fillStyle === '#000000' ? '#000078' : '#000000'; ctx.fillRect(0,0,64,36); },100);
    try { await video.play(); window.kept = window.OVMiniPlayer.keepAlive('/watch'); }
    catch (e) { window.playError = String(e); }
})();
</script>`);
});

const delay = (ms) => new Promise((ok) => setTimeout(ok, ms));
const frameSelector = '.ov-mp-chat iframe';
const chatButton = '[data-mp="chat"]';
const fallbackSelector = '.ov-mp-chat-fallback a';
const closeSelector = '.ov-mp-chat-h button';

async function wait(p, expression, reason) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        if (await p.evaluate(expression).catch(() => false)) return;
        await delay(25);
    }
    const state = await p.evaluate(`({ echo: __echo, chat: document.querySelector('.ov-mp-chat')?.innerHTML, kept, error: window.playError })`).catch(() => null);
    assert.fail(`${reason}: ${JSON.stringify(state)}`);
}
const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const click = (p, selector) => p.evaluate(q(selector) + '.click()');
const echo = (type, more = 'true') => `__echo.some(e => e.type === ${JSON.stringify(type)} && (${more}))`;
const setAuth = (p, signed) => p.evaluate(`(() => {
    window.fixtureToken = ${signed ? "'fixture-session-inert'" : 'null'};
    window.dispatchEvent(new CustomEvent('openvibe-auth-changed', { detail: { user: ${signed ? "{ id:'fixture-user' }" : 'null'} } }));
})()`);

async function keepVideo(p, label) {
    const state = await p.evaluate(`(() => {
        const v = document.querySelector('#ov-mini-player #video-element');
        return { kept, same:v === window.keptVideo, sameStream:v?.srcObject === window.keptStream,
            playing:!!v && !v.paused && !v.ended, currentTime:v?.currentTime || 0 };
    })()`);
    assert.ok(state.kept && state.same && state.sameStream && state.playing, `${label}: ${JSON.stringify(state)}`);
    return state.currentTime;
}

async function fallback(p, label) {
    await wait(p, '!!' + q(fallbackSelector), label + ': fallback is visible after unavailability');
    assert.equal(await p.evaluate(q(fallbackSelector) + '.href'), chatOrigin + '/channel/bob');
    assert.ok(await p.evaluate(`${q(fallbackSelector)}.getBoundingClientRect().width > 0`));
    assert.equal(await p.evaluate(`document.querySelectorAll(${JSON.stringify(frameSelector)}).length`), 0);
    await keepVideo(p, label);
}

async function ready(p, label, { signed, theme }) {
    await wait(p, `!!document.querySelector('.ov-mp-chat.is-open .ov-chat-embed.is-ready iframe') && ${echo('fixture-room', 'e.signed === ' + signed)}`, label + ': operational channel');
    await wait(p, echo('fixture-theme', `e.scheme === ${JSON.stringify(theme.mode)} && e.shell === 'channel'`), label + ': theme passed to Chat');
    const state = await p.evaluate(`(() => {
        const frames = [...document.querySelectorAll('.ov-mp-chat iframe')];
        const box = frames[0].getBoundingClientRect();
        const close = ${q(closeSelector)};
        const button = close.getBoundingClientRect();
        const appbar = document.querySelector('.ovnav-appbar').getBoundingClientRect();
        return { urls:frames.map(f=>f.src), inView:box.width > 0 && box.height > 100 && box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= (appbar.height ? appbar.top : innerHeight),
            reachable:close.contains(document.elementFromPoint(button.x + button.width/2,button.y + button.height/2)) };
    })()`);
    assert.equal(state.urls.length, 1, label + ': exactly one Chat frame');
    const u = new URL(state.urls[0]);
    assert.equal(u.origin, chatOrigin, label + ': only Chat can be framed');
    // Every room, a guest's too, opens through Chat's bootstrap: Shared counts a room only after its frame's own
    // bootstrap hello, so a frame pointed straight at the room never shows.
    assert.equal(u.pathname, '/embed/app');
    assert.equal(u.searchParams.get('path'), '/channel/bob');
    assert.ok(state.inView && state.reachable, `${label}: ${JSON.stringify(state)}`);
    assert.equal(await p.evaluate(q(chatButton) + '.getAttribute("aria-pressed")'), 'true');
    await keepVideo(p, label);
}

async function close(p, label) {
    const before = await keepVideo(p, label);
    await click(p, closeSelector);
    await wait(p, '!document.querySelector(".ov-mp-chat")', label + ': chat closed, all frames and waits gone');
    assert.equal(await p.evaluate(q(chatButton) + '.getAttribute("aria-pressed")'), 'false');
    assert.ok(await keepVideo(p, label) >= before, label + ': playback must not restart');
}

async function runCase(browser, width, theme, mode) {
    roomMode = ['refused', 'missing', 'blocked'].includes(mode) ? mode : 'signed';
    helperMode = ['fail', 'empty', 'hang'].includes(mode) ? mode : 'ok';
    helperLoads = [];
    received = [];
    const p = await h.openPage(browser, await browser.newContext(), { width, height: 844, block: ['https://*','ws://*','wss://*'] });
    const label = `${width} ${theme.name} ${mode}`;
    try {
        await p.goto(`${hostOrigin}/@bob?theme=${theme.id}&signed=${mode === 'guest' ? 0 : 1}`);
        await wait(p, 'window.kept === true', label + ': moved the running video off the channel');
        await click(p, chatButton);
        if (mode === 'signed' || mode === 'guest') {
            const signed = mode === 'signed';
            await ready(p, label, { signed, theme });
            assert.ok(await p.evaluate(echo('fixture-bootstrap-token', `e.token === ${signed ? "'fixture-session-inert'" : 'null'}`)));
        } else if (mode === 'refused') {
            await ready(p, label, { signed:false, theme });
            assert.ok(await p.evaluate(echo('fixture-bootstrap-token', "e.token === 'fixture-session-inert'")));
            assert.ok(await p.evaluate(echo('fixture-bootstrap-token', 'e.token === null')), label + ': guest bootstrap sent no session');
            await wait(p, echo('fixture-room-token', 'e.token === null'), label + ': guest frame sent no session');
            await p.evaluate(`${q(frameSelector)}.contentWindow.postMessage({type:'fixture-click-signin'}, window.OpenVibeChatBase)`);
            await wait(p, '__loginClicks === 1', label + ': Chat Sign in invokes Live’s sign-in button');
            roomMode = 'signed';
            await setAuth(p, true);
            await ready(p, label + ' signed again', { signed:true, theme });
            await p.evaluate('__echo.length = 0');
            await setAuth(p, false);
            await ready(p, label + ' signed out', { signed:false, theme });
            assert.ok(await p.evaluate(echo('fixture-bootstrap-token', 'e.token === null')), label + ': signed-out bootstrap sent no session');
            assert.ok(!(await p.evaluate(echo('fixture-bootstrap-token', 'e.token !== null'))), label + ': sign-out sends no old session');
        } else if (mode === 'missing' || mode === 'blocked') {
            await fallback(p, label);
            assert.ok(received.includes('/channel/bob'), label + ': actual room was requested');
        } else {
            await fallback(p, label);
            assert.deepEqual(helperLoads, [['fixture-revision',null]], label + ': one helper attempt');
            helperMode = 'ok';
            await close(p, label);
            await click(p, chatButton);
            await ready(p, label + ' retry', { signed:true, theme });
            assert.deepEqual(helperLoads, [['fixture-revision',null],['fixture-revision','1']], label + ': retry fetches versioned helper again');
        }
        assert.ok(!received.some(x => x.startsWith('/popout/')), label + ': never frame Live’s popout page');
        await close(p, label);
    } finally { await p.close(); }
}

(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-chat-'));
    let browser;
    try {
        await new Promise((ok) => host.listen(0,'127.0.0.1',ok));
        await new Promise((ok) => chat.listen(0,'127.0.0.1',ok));
        hostOrigin = `http://127.0.0.1:${host.address().port}`;
        chatOrigin = `http://127.0.0.1:${chat.address().port}`;
        browser = await h.launch({tmpDir});
        let count = 0;
        for (const width of [390, 1280]) for (const id of ['paper','vibe']) {
            const theme = BUILTIN_THEMES.find((entry) => entry.id === id);
            for (const mode of ['signed','guest','refused','missing','blocked','fail','empty','hang']) {
                await runCase(browser, width, theme, mode);
                count++;
            }
        }
        console.log(`mini-player-chat-embed-chrome: ${count} cells passed at 390/1280 in Paper/Vibe: signed and guest channel, sign-in recovery, missing and blocked room, failed/empty/hanging helper retry, same picture, close`);
    } finally {
        if (browser) await browser.close();
        host.closeAllConnections(); chat.closeAllConnections();
        host.close(); chat.close();
        fs.rmSync(tmpDir,{recursive:true,force:true});
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
