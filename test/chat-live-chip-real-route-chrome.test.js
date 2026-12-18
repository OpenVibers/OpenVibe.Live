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
        await page.goto(srv.base + '/chat', { maxMs: 20000 });
        await page.evaluate('new Promise(r=>setTimeout(r,1200))');
        const ready = JSON.parse(await page.evaluate(`JSON.stringify({path:location.pathname,navbars:document.querySelectorAll('.openvibe-navbar').length,handler:typeof hopToStreamSlot})`));
        assert.strictEqual(ready.path, '/chat');
        assert.strictEqual(ready.navbars, 1, 'the real /chat page has one navbar');
        assert.strictEqual(ready.handler, 'function', 'the real chat handler is loaded');
        // Seed the live chip into the real chat DOM, then tap it.
        await page.evaluate(`(() => { const chip=document.createElement('button'); chip.id='seeded-live-chip'; chip.type='button'; chip.dataset.channel='alex'; chip.dataset.ref='irl'; chip.textContent='● Alex · ai mission control'; chip.addEventListener('click', () => hopToStreamSlot(chip)); document.body.appendChild(chip); })()`);
        await page.evaluate("document.getElementById('seeded-live-chip').click()");
        await page.evaluate('new Promise(r=>setTimeout(r,1200))');
        const after = JSON.parse(await page.evaluate(`JSON.stringify({path:location.pathname,navbars:document.querySelectorAll('.openvibe-navbar').length,main:document.querySelectorAll('main').length})`));
        assert.strictEqual(after.path, '/@alex/irl', 'the chip goes to the channel page');
        assert.strictEqual(after.navbars, 1, 'the channel page has one navbar, not a nested shell');
        assert.ok(after.main >= 1, 'the channel page rendered');
        console.log('chat-live-chip-real-route-chrome: real /chat chip navigates to /@alex/irl with one navbar');
    } finally { if (browser) await browser.close(); if (srv && srv.close) srv.close(); tmp.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
})().then(() => process.exit(0)).catch(e => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
