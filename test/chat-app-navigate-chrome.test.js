'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
if (!h.findChrome()) throw new Error('Chrome is required for chat-app-navigate-chrome');
(async () => {
    const tmp = crawl.tempEnv('chatnav'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatnav-'));
    let browser = null, srv = null;
    try {
        await crawl.seed(tmp, `(async()=>{const db=require('./server/db/database');await db.initDb();await db.run("INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (2, 'alex', 'Alex', 'alex@x', 'x', 'user')");await db.ensureChannel(2);return {};})()`);
        browser = await h.launch({ tmpDir: dir });
        srv = await crawl.boot(tmp);
        srv.app.get('/embed/app', (req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><html><body style="margin:0"><a id="live-link" href="https://openvibe.live/@alex/irl" style="display:block;width:160px;height:44px">Alex is live</a><script>
var supported=false; window.addEventListener('message',function(e){if(e.data&&e.data.type==='ov-chat-capabilities'&&e.data.navigate)supported=true;}); parent.postMessage({type:'ov-chat-hello',path:'/embed/app'}, ${JSON.stringify(srv.base)}); parent.postMessage({type:'ov-chat-hello',path:'/'}, ${JSON.stringify(srv.base)}); document.addEventListener('click', function (e) { var a = e.target && e.target.closest ? e.target.closest('a[href]') : null; if (!a) return; var u = new URL(a.href, location.href); if (u.origin !== 'https://openvibe.live' || !supported) return; e.preventDefault(); window.parent.postMessage({ type: 'ov-chat-navigate', href: u.href }, ${JSON.stringify(srv.base)}); }, true);
</script></body></html>`);
        });
        const stack = srv.app._router.stack; stack.unshift(stack.pop());
        const page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        // The default route asks Chat for the app; point it at this test server and serve an embed that sends the real
        // host navigation message after hello (the same contract Chat's embed uses).
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.OV_CHAT_APP_ORIGIN = ${JSON.stringify(srv.base)};` });
        await page.goto(srv.base + '/chat', { maxMs: 20000 });
        await page.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=()=>{ const f=document.querySelector('.chat-app-frame iframe'); if (f && f.contentWindow) return resolve(true); if (Date.now()-t0>8000) return reject(new Error('the default route never mounted the Chat frame')); setTimeout(wait,50); }; wait(); })`);
        await page.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=()=>{ const f=document.querySelector('.chat-app-frame iframe'); const a=f && f.contentDocument && f.contentDocument.getElementById('live-link'); if (a && f.contentWindow.supported && document.querySelector('.chat-app-frame.is-ready .ov-chat-embed.is-ready')) return resolve(true); if (Date.now()-t0>8000) return reject(new Error('the embedded Chat page never became ready with its Live link')); setTimeout(wait,50); }; wait(); })`);
        const point = JSON.parse(await page.evaluate(`(() => { const f=document.querySelector('.chat-app-frame iframe'); const a=f.contentDocument.getElementById('live-link'); const fr=f.getBoundingClientRect(), ar=a.getBoundingClientRect(); return JSON.stringify({ x: fr.left + ar.left + ar.width/2, y: fr.top + ar.top + ar.height/2 }); })()`));
        assert.ok(point, 'the real embedded page rendered its Live link');
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
        let reached = '';
        for (let i = 0; i < 120; i++) {
            try { reached = await page.evaluate('location.pathname'); } catch { /* the target is navigating */ }
            if (reached === '/@alex/irl') break;
            await new Promise((r) => setTimeout(r, 50));
        }
        assert.strictEqual(reached, '/@alex/irl', 'the host did not navigate from the embedded chat');
        await page.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=()=>{ if (document.querySelectorAll('.openvibe-navbar').length >= 1) return resolve(true); if (Date.now()-t0>8000) return reject(new Error('the top-level channel page never rendered its navbar')); setTimeout(wait,50); }; wait(); })`);
        const after = JSON.parse(await page.evaluate(`JSON.stringify({path:location.pathname,navbars:document.querySelectorAll('.openvibe-navbar').length})`));
        assert.strictEqual(after.path, '/@alex/irl');
        assert.strictEqual(after.navbars, 1, 'the top-level channel page has one navbar');
        await page.close();
        // Broadcasting in this tab: the live link must not end the broadcast, and the person is told why.
        const page2 = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await page2.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.OV_CHAT_APP_ORIGIN = ${JSON.stringify(srv.base)};` });
        await page2.goto(srv.base + '/chat', { maxMs: 20000 });
        await page2.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=()=>{ const f=document.querySelector('.chat-app-frame iframe'); const a=f && f.contentDocument && f.contentDocument.getElementById('live-link'); if (a && f.contentWindow.supported && document.querySelector('.chat-app-frame.is-ready .ov-chat-embed.is-ready')) return resolve(true); if (Date.now()-t0>8000) return reject(new Error('the embedded Chat page never became ready with its Live link')); setTimeout(wait,50); }; wait(); })`);
        await page2.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=()=>{ const f=document.querySelector('.chat-app-frame iframe'); const w=f && f.contentWindow; if (w && w.supported) return resolve(true); if (Date.now()-t0>8000) return reject(new Error('the embedded page never heard the navigation capability')); setTimeout(wait,50); }; wait(); })`);
        await page2.evaluate(`currentPage = 'broadcast'; true`);
        const point2 = JSON.parse(await page2.evaluate(`(() => { const f=document.querySelector('.chat-app-frame iframe'); const a=f.contentDocument.getElementById('live-link'); const fr=f.getBoundingClientRect(), ar=a.getBoundingClientRect(); return JSON.stringify({ x: fr.left + ar.left + ar.width/2, y: fr.top + ar.top + ar.height/2 }); })()`));
        await page2.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point2.x, y: point2.y, button: 'left', clickCount: 1 });
        await page2.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point2.x, y: point2.y, button: 'left', clickCount: 1 });
        await new Promise((r) => setTimeout(r, 400));
        const blocked = JSON.parse(await page2.evaluate(`JSON.stringify({ path: location.pathname, toast: (document.querySelector('#toast-container .toast') || {}).textContent || '' })`));
        assert.strictEqual(blocked.path, '/chat', 'a broadcast tab is not navigated away by the embedded link');
        assert.match(blocked.toast, /You're live in this tab/, 'the person is told why');
        await page2.close();
        console.log('chat-app-navigate-chrome: embedded navigation reaches the top-level channel page with one navbar, and waits during a broadcast');
    } finally { if (browser) await browser.close(); if (srv && srv.close) srv.close(); tmp.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
})().then(() => process.exit(0)).catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
