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
        const page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        // The default route asks Chat for the app; point it at this test server and serve an embed that sends the real
        // host navigation message after hello (the same contract Chat's embed uses).
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.OV_CHAT_APP_ORIGIN = ${JSON.stringify(srv.base)};` });
        await page.goto(srv.base + '/chat', { maxMs: 20000 });
        await page.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=()=>{ const f=document.querySelector('.chat-app-frame iframe'); if (f && f.contentWindow) return resolve(true); if (Date.now()-t0>8000) return reject(new Error('the default route never mounted the Chat frame')); setTimeout(wait,50); }; wait(); })`);
        await page.evaluate(`(() => { const f=document.querySelector('.chat-app-frame iframe'); _chatAppOnMessage({ origin: CHAT_APP_ORIGIN, source: f.contentWindow, data: { type: 'ov-chat-navigate', href: 'https://openvibe.live/@alex/irl' } }); })()`);
        await page.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=()=>{ if (location.pathname === '/@alex/irl') return resolve(true); if (Date.now()-t0>8000) return reject(new Error('the host did not navigate from the embedded chat')); setTimeout(wait,50); }; wait(); })`);
        await page.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=()=>{ if (document.querySelectorAll('.openvibe-navbar').length >= 1) return resolve(true); if (Date.now()-t0>8000) return reject(new Error('the top-level channel page never rendered its navbar')); setTimeout(wait,50); }; wait(); })`);
        const after = JSON.parse(await page.evaluate(`JSON.stringify({path:location.pathname,navbars:document.querySelectorAll('.openvibe-navbar').length})`));
        assert.strictEqual(after.path, '/@alex/irl');
        assert.strictEqual(after.navbars, 1, 'the top-level channel page has one navbar');
        await page.close();
        console.log('chat-app-navigate-chrome: embedded navigation reaches the top-level channel page with one navbar');
    } finally { if (browser) await browser.close(); if (srv && srv.close) srv.close(); tmp.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
})().then(() => process.exit(0)).catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
