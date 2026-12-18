'use strict';
// S3 on the REAL /chat route at 390 px: a live chip is seeded into the real chat DOM and the
// actual handler must navigate to the real channel page, with exactly one page shell/navbar.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
if (!h.findChrome()) throw new Error('Chrome is required for chat-live-chip-real-route-chrome');
(async () => {
    const tmp = crawl.tempEnv('s3real'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3real-'));
    let browser = null, srv = null;
    try {
        await crawl.seed(tmp, `(async()=>{const db=require('./server/db/database');await db.run("INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1, 'rover', 'rover', 'rover@x', 'x', 'streamer'), (2, 'alex', 'Alex', 'alex@x', 'x', 'user')");await db.ensureChannel(1);await db.ensureChannel(2);return {};})()`);
        browser = await h.launch({ tmpDir: dir });
        srv = await crawl.boot(tmp);
        const page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        // Seed a real chat message over the app's chat WebSocket: the app renders the live chip
        // itself; the test never builds chip markup or calls hopToStreamSlot directly.
        const seed = `(() => { const Native = window.WebSocket; function W(url) { if (!/\\/ws\\/chat/.test(String(url))) return new Native(url); const self = this; self.url = url; self.readyState = 0; setTimeout(() => { self.readyState = 1; if (self.onopen) self.onopen({}); setTimeout(() => { if (self.onmessage) self.onmessage({ data: JSON.stringify({ type: 'chat', id: 9001, user_id: 2, username: 'alex', display_name: 'Alex', message: 'hello from the channel', stream_channel: 'alex', stream_username: 'alex', source_stream_title: 'Alex · ai mission control', source_slug: 'irl', source_is_live: true }) }); }, 400); }, 20); } W.prototype.send = function () {}; W.prototype.close = function () { this.readyState = 3; if (this.onclose) this.onclose({}); }; window.WebSocket = W; })();`;
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: seed });
        await page.goto(srv.base + '/chat', { maxMs: 20000 });
        await page.evaluate('new Promise(r=>setTimeout(r,1200))');
        const ready = JSON.parse(await page.evaluate(`JSON.stringify({path:location.pathname,navbars:document.querySelectorAll('.openvibe-navbar').length,handler:typeof hopToStreamSlot})`));
        assert.strictEqual(ready.path, '/chat');
        assert.strictEqual(ready.navbars, 1, 'the real /chat page has one navbar');
        assert.strictEqual(ready.handler, 'function', 'the real chat handler is loaded');
        await page.evaluate('initChat(null)');
        await page.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=() => { const chip=document.querySelector('.chat-stream-badge-live'); if (chip) return resolve(true); if (Date.now()-t0>8000) return reject(new Error('the app never rendered a live chip')); setTimeout(wait,50); }; wait(); })`);
        const chip = JSON.parse(await page.evaluate(`(() => { const c=document.querySelector('.chat-stream-badge-live'); return JSON.stringify({text:c.textContent,channel:c.dataset.channel,ref:c.dataset.ref}); })()`));
        assert.strictEqual(chip.channel, 'alex');
        assert.strictEqual(chip.ref, 'irl');
        assert.match(chip.text, /Alex/);
        await page.evaluate("document.querySelector('.chat-stream-badge-live').click()");
        await page.evaluate('new Promise(r=>setTimeout(r,1200))');
        const after = JSON.parse(await page.evaluate(`JSON.stringify({path:location.pathname,navbars:document.querySelectorAll('.openvibe-navbar').length,main:document.querySelectorAll('main').length})`));
        assert.strictEqual(after.path, '/@alex/irl', 'the chip goes to the channel page');
        assert.strictEqual(after.navbars, 1, 'the channel page has one navbar, not a nested shell');
        assert.ok(after.main >= 1, 'the channel page rendered');
        console.log('chat-live-chip-real-route-chrome: real /chat chip navigates to /@alex/irl with one navbar');
    } finally { if (browser) await browser.close(); if (srv && srv.close) srv.close(); tmp.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
})().then(() => process.exit(0)).catch(e => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
