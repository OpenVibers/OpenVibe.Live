'use strict';

// A two-origin fixture for Live’s route viewport. Use the pinned Shared iframe mount and Live's real
// shell CSS/fragment; the loopback Chat endpoint speaks only the public embed contract.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const chrome = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { localChromeArgs, gotoReady } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !chrome.findChrome()) { console.log('Live chat viewport: skipped (no Chrome)'); process.exit(0); }

const read = file => fs.readFileSync(path.join(__dirname, '../public', file), 'utf8');
const files = new Set(['/css/style.css', '/css/features/chatpage.css', '/js/app-chatpage.js', '/js/ov-loader.js']);
const listen = server => new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', () => done('http://127.0.0.1:' + server.address().port)));
const stop = server => new Promise(done => { server.close(done); server.closeAllConnections(); });
const send = (res, type, html) => { res.setHeader('Content-Type', type); res.end(html); };
let base, chatOrigin;
const chat = http.createServer((req, res) => {
    const url = new URL(req.url, chatOrigin);
    if (url.pathname !== '/embed/app') { res.writeHead(404); return res.end(); }
    send(res, 'text/html', '<!doctype html><meta charset="utf-8"><style>body{margin:0}form{position:fixed;bottom:8px}</style>' +
        '<form><label>Chat <input></label></form><script>const host=' + JSON.stringify(base) + ';' +
        // Shared 4.508 waits for the current frame's bootstrap before its room hello.
        'parent.postMessage({type:"ov-chat-hello",path:"/embed/app"},host);' +
        'parent.postMessage({type:"ov-chat-hello",path:"/vibe"},host);' +
        'const size=()=>parent.postMessage({type:"fixture-composer",bottom:document.querySelector("form").getBoundingClientRect().bottom},host);' +
        'addEventListener("resize",size);size();</script>');
});
const host = http.createServer((req, res) => {
    const p = new URL(req.url, base).pathname;
    if (p === '/chat') return send(res, 'text/html', '<!doctype html><html class="ov-has-appbar"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/chatpage.css">' +
        '<link rel="stylesheet" href="/shared/appbar.css"><meta name="ov-css-anchor"></head><body>' +
        '<header style="position:fixed;inset:0 0 auto;height:var(--navbar-h)"><button id="fixture-outside">Live navbar</button></header>' +
        '<section id="page-chat" class="page active">' + read('fragments/chat.html') + '</section>' +
        '<section id="page-home" class="page" style="min-height:110vh"></section>' +
        '<footer id="ov-footer" class="ovf">Live site footer</footer><nav class="ovnav-appbar">Site tabs</nav>' +
        '<script src="/shared/web-runtime.js"></script><script src="/js/ov-loader.js"></script><script src="/fixture.js"></script>' +
        '<script src="/shared/ov-chat-embed.js"></script><script src="/js/app-chatpage.js"></script><script>loadChatPage()</script></body></html>');
    if (p === '/fixture.js') return send(res, 'text/javascript', 'window.OV_CHAT_APP_ORIGIN=' + JSON.stringify(chatOrigin) + ';' + [
        'const fixtureViewport = new EventTarget();',
        'Object.assign(fixtureViewport, {height:innerHeight, offsetTop:0, scale:1});',
        'Object.defineProperty(window, "visualViewport", {value:fixtureViewport});',
        'function fixtureKeyboard(height) { fixtureViewport.height = height; fixtureViewport.dispatchEvent(new Event("resize")); }',
        'window.withChatUi=fn=>fn(); window.initChat=()=>{}; window.api=async()=>({});',
        'window.addEventListener("message",e=>{if(e.origin===window.OV_CHAT_APP_ORIGIN && e.source===document.querySelector(".chat-app-frame iframe")?.contentWindow && e.data?.type==="fixture-composer") window.fixtureComposerBottom=e.data.bottom;});',
        'function leaveChat() { ov.nextRoute(); document.getElementById("page-chat").classList.remove("active"); document.getElementById("page-home").classList.add("active"); }',
    ].join('\n'));
    const file = p.startsWith('/shared/') && p.split('/').length === 3 ? path.basename(p) : '';
    if (files.has(p) || (file && shared.isBrowserFile(file))) {
        return send(res, p.endsWith('.css') ? 'text/css' : 'text/javascript', file ? fs.readFileSync(shared.path(file)) : read(p.slice(1)));
    }
    res.writeHead(404); res.end();
});
async function rects(page) {
    return page.evaluate('(' + (() => {
        const frame = document.querySelector('.chat-app-frame iframe').getBoundingClientRect();
        const bar = document.querySelector('.ovnav-appbar');
        return { frameTop: frame.top, frameBottom: frame.bottom,
            composerBottom: frame.top + (window.fixtureComposerBottom || 0),
            barTop: getComputedStyle(bar).display === 'none' ? innerHeight : bar.getBoundingClientRect().top,
            kb: document.getElementById('page-chat').hasAttribute('data-chat-keyboard'), footer: getComputedStyle(document.getElementById('ov-footer')).display,
            barVisibility: getComputedStyle(bar).visibility, viewport: innerHeight, docHeight: document.scrollingElement.scrollHeight };
    }).toString() + ')()');
}
const nearBottom = (viewBottom, composerBottom) => Math.round(viewBottom - composerBottom) >= 0 && viewBottom - composerBottom <= 16;
(async () => {
    base = await listen(host); chatOrigin = await listen(chat);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-chat-viewport-'));
    let browser;
    try {
        browser = await chrome.launch({ tmpDir: tmp, args: [...localChromeArgs, '--disable-dev-shm-usage'] });
        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const page = await chrome.openPage(browser, context, { width, height: 844 });
            try {
                await gotoReady(page, base + '/chat');
                await chrome.eventually(async () => assert.ok(await page.evaluate('!!document.querySelector(".chat-app-frame.is-ready .ov-chat-embed.is-ready") && window.fixtureComposerBottom > 0')));
                const before = await rects(page);
                assert.ok(before.frameTop >= 56 && before.frameTop <= 135, 'Live voice strip stays above the iframe');
                assert.ok(Math.abs(before.frameBottom - before.barTop) <= 2, 'frame fills to the site tabs or desktop bottom');
                assert.ok(nearBottom(before.barTop, before.composerBottom), 'composer within 16 px of the bottom dock');
                assert.equal(before.footer, 'none');
                assert.equal(before.docHeight, before.viewport, 'Live document does not scroll');
                if (width === 390) {
                    await page.evaluate('document.querySelector("iframe").focus(); fixtureKeyboard(567);');
                    await chrome.eventually(async () => {
                        const typing = await rects(page);
                        assert.ok(typing.kb && Math.abs(typing.frameBottom - 567) <= 2, 'the iframe fits above the keyboard');
                        assert.ok(nearBottom(567, typing.composerBottom), 'composer stays above the keyboard');
                        assert.equal(typing.barVisibility, 'hidden');
                    });
                    await page.evaluate('fixtureKeyboard(844)');
                    await chrome.eventually(async () => assert.deepEqual(await rects(page), before, 'closing keyboard restores tabs and frame'));
                    await page.evaluate('fixtureKeyboard(567); document.getElementById("fixture-outside").focus();');
                    await chrome.eventually(async () => assert.deepEqual(await rects(page), before, 'focus outside the iframe releases keyboard sizing'));
                    await page.evaluate('fixtureKeyboard(844)');
                }
                await page.evaluate('leaveChat()');
                assert.notEqual(await page.evaluate('getComputedStyle(document.getElementById("ov-footer")).display'), 'none');
                assert.ok(await page.evaluate('document.scrollingElement.scrollHeight > innerHeight'), 'ordinary Live pages still scroll');
                console.log('Live Chat viewport: ' + width + 'px');
            } finally { await page.close(); await context.dispose(); }
        }
    } finally { try { await browser?.close(); } finally { fs.rmSync(tmp, { recursive: true, force: true }); } }
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => Promise.all([stop(host), stop(chat)]));
