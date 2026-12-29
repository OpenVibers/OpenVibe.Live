'use strict';

// A two-origin loopback browser runs the Live /chat fragment, route assets and the actual Shared iframe mount.
// The synthetic Chat endpoint speaks only the ordinary embed contract. No accounts, providers or production data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const chrome = require('openvibe-shared/browser-harness');
const assets = require('../server/web/assets');
const publicDir = path.join(__dirname, '..', 'public');
const sharedDir = path.dirname(require.resolve('openvibe-shared/frame'));
assets.setSharedDir(sharedDir);
const paths = ['/shared/ov-chat-embed.js', '/js/app-chatpage.js'];
const route = assets.routeAssets('/chat');
assert.ok(route.js.indexOf(paths[0]) >= 0 && route.js.indexOf(paths[0]) < route.js.indexOf(paths[1]), 'the production route orders Shared before the host');
assert.ok(!assets.routeAssets('/').js.includes(paths[0]), 'the home route does not load the chat iframe client');
const staticFiles = new Map([
    [paths[0], path.join(sharedDir, 'ov-chat-embed.js')], [paths[1], path.join(publicDir, paths[1])],
    ['/shared/ov-chat-embed.css', path.join(sharedDir, 'ov-chat-embed.css')],
    ['/css/features/chatpage.css', path.join(publicDir, 'css/features/chatpage.css')],
]);
const send = (res, type, body) => { res.writeHead(200, { 'Content-Type': type }); res.end(body); };
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)));
const stop = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const section = assets.fragment('chat');

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1') { console.log('chat-shared-embed-chrome: browser explicitly skipped'); return; }
    assert.ok(chrome.findChrome(), 'Chrome is required');
    let liveUrl, chatUrl, browser;
    const chat = http.createServer((req, res) => {
        if (new URL(req.url, chatUrl).pathname !== '/embed/app') { res.writeHead(404); return res.end(); }
        send(res, 'text/html', '<!doctype html><html><body style="margin:0">' +
            '<a id="fixture-link" href="https://openvibe.live/@fixture/room?stream=42#about" style="display:block;width:140px;height:40px">Watch fixture</a><script>' +
            'const host=' + JSON.stringify(liveUrl) + '; const send=data=>parent.postMessage(data,host); let ready=false; ' +
            'window.addEventListener("message",e=>{if(e.origin!==host||e.source!==parent)return;const m=e.data||{};' +
            'if(m.type==="ov-chat-theme")send({type:"fixture-theme",scheme:m.scheme,blend:m.blend,shell:m.shell});' +
            'if(m.type==="ov-chat-token")send({type:"fixture-token",matched:m.token==="fixture-browser-test"});' +
            'if(m.type==="ov-chat-capabilities")ready=m.navigate===true;});' +
            'document.querySelector("a").onclick=e=>{if(!ready)return; e.preventDefault();send({type:"ov-chat-navigate",href:e.currentTarget.href});};' +
            // Shared 4.508 waits for bootstrap then room hello from the current frame.
            'send({type:"ov-chat-hello",path:"/embed/app"});' +
            'send({type:"ov-chat-hello",path:"/"});</script></body></html>');
    });
    const live = http.createServer((req, res) => {
        const url = new URL(req.url, liveUrl);
        const file = staticFiles.get(url.pathname);
        if (file) return send(res, file.endsWith('.css') ? 'text/css' : 'application/javascript', fs.readFileSync(file));
        if (url.pathname === '/@fixture/room') return send(res, 'text/html', '<!doctype html><h1>Fixture channel</h1>');
        if (url.pathname !== '/chat') { res.writeHead(404); return res.end(); }
        const theme = url.searchParams.get('theme') === 'light' ? 'light' : 'dark';
        send(res, 'text/html', '<!doctype html><html data-theme-mode="' + theme + '" data-ov-motion="off"><head>' +
            '<meta name="viewport" content="width=device-width,initial-scale=1"><style>' +
            'html{color-scheme:' + theme + ';--navbar-h:56px;--ovb-dock:68px;--border:#777;--text-muted:#888;--radius:8px}*{box-sizing:border-box}' +
            'body{margin:0}header{height:56px}#fixture-dock{position:fixed;bottom:0;height:68px;width:100%;background:#777}' +
            '</style><link rel="stylesheet" href="' + assets.versioned('/css/features/chatpage.css') + '"></head>' +
            '<body><header>Fixture navbar</header><main id="page-chat">' + section + '</main><aside id="fixture-dock">Mini-player and tabs</aside>' +
            '<script>window.OV_CHAT_APP_ORIGIN=' + JSON.stringify(chatUrl) + '; window.fixture = { blocked: true, classic: 0 };' +
            'window.getStoredAuthToken=()=>"fixture-browser-test";window.withChatUi=fn=>fn();window.initChat=()=>fixture.classic++;window.api=async()=>({});' +
            'window._chatHopWouldEndBroadcast=()=>fixture.blocked;window.toast=text=>fixture.toast=text;' +
            'window.addEventListener("message", e=>{const frame=document.querySelector(".ov-chat-embed iframe");' +
            'if(e.origin!==window.OV_CHAT_APP_ORIGIN||e.source!==frame?.contentWindow)return;' +
            'if(e.data?.type==="fixture-theme")fixture.theme=e.data;if(e.data?.type==="fixture-token")fixture.token=e.data.matched;});</script>' +
            paths.map(file => '<script src="' + assets.versioned(file) + '"></script>').join('') +
            '<script>loadChatPage();</script></body></html>');
    });
    try {
        liveUrl = await listen(live); chatUrl = await listen(chat);
        browser = await chrome.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
            const page = await chrome.openPage(browser, await browser.newContext(), { width, height: 844 });
            const wait = source => page.evaluate('new Promise((resolve,reject)=>{const t=Date.now(); const next=()=>{' +
                'if((' + source + '))return resolve(true);if(Date.now()-t>4500)return reject(new Error("fixture state not ready"));setTimeout(next,30);};next();})');
            await page.goto(liveUrl + '/chat?theme=' + theme);
            await wait('fixture.token && fixture.theme && document.querySelector(".ov-chat-embed.is-ready iframe")');
            const state = await page.evaluate('(() => {' +
                'const bounds = s => document.querySelector(s).getBoundingClientRect(); const frame=bounds(".ov-chat-embed iframe");' +
                'return {token:fixture.token,theme:fixture.theme, classic:fixture.classic, voiceBottom:bounds(".vc-sidebar").bottom,' +
                'top:frame.top,bottom:frame.bottom,width:frame.width,left:frame.left, right:frame.right,' +
                'dockTop:bounds("#fixture-dock").top, oldHidden:getComputedStyle(document.querySelector(".global-chat-main")).display==="none"};})()');
            assert.equal(state.token, true);
            assert.deepEqual(state.theme, { type: 'fixture-theme', scheme: theme, blend: true, shell: 'app' });
            assert.equal(state.classic, 0);
            assert.ok(state.oldHidden && state.top >= state.voiceBottom && state.bottom <= state.dockTop + 1, 'voice is above, embed is above mini-player dock');
            assert.ok(state.width > width * 0.80 && state.right <= width + 1, 'the embed fits the viewport');
            await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: state.left + 45, y: state.top + 15, button: 'left', clickCount: 1 });
            await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: state.left + 45, y: state.top + 15, button: 'left', clickCount: 1 });
            await wait('fixture.toast');
            assert.match(await page.evaluate('fixture.toast'), /stop your broadcast/);
            assert.equal(await page.evaluate('location.pathname'), '/chat');
            await page.evaluate('fixture.blocked=false');
            await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: state.left + 45, y: state.top + 15, button: 'left', clickCount: 1 });
            await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: state.left + 45, y: state.top + 15, button: 'left', clickCount: 1 });
            for (let i = 0; i < 60; i++) {
                try { if (await page.evaluate('location.pathname') === '/@fixture/room') break; } catch { /* navigation is in flight */ }
                await new Promise(resolve => setTimeout(resolve, 35));
            }
            assert.equal(await page.evaluate('location.pathname+location.search+location.hash'), '/@fixture/room?stream=42#about');
            await page.close();
            console.log('chat-shared-embed-chrome: ' + width + 'px ' + theme + ', token/theme, voice and dock fit, deep link and live-tab guard');
        }
    } finally {
        if (browser) await browser.close();
        await Promise.all([stop(live), stop(chat)]);
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
