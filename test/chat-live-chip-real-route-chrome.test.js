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
        const seeded = await crawl.seed(tmp, `(async()=>{const db=require('./server/db/database');await db.initDb();await db.run("INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1, 'rover', 'rover', 'rover@x', 'x', 'streamer'), (2, 'alex', 'Alex', 'alex@x', 'x', 'user')");await db.ensureChannel(1);const ch=await db.ensureChannel(2);const slot=await db.createManagedStream({user_id:2,channel_id:ch.id,slug:'irl',title:'Alex · ai mission control',protocol:'webrtc',stream_key:'alex-slot'});const slotId=Number(slot.lastInsertRowid);const stream=await db.createStream({user_id:2,channel_id:ch.id,managed_stream_id:slotId,title:'Alex · ai mission control',protocol:'webrtc'});return {slotId,streamId:Number(stream.lastInsertRowid)};})()`);
        browser = await h.launch({ tmpDir: dir });
        srv = await crawl.boot(tmp);
        const page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        // Seed a real chat message over the app's chat WebSocket: the app renders the live chip
        // itself; the test never builds chip markup or calls hopToStreamSlot directly.
        const seed = `(() => { const Native = window.WebSocket; function W(url) { if (!/\\/ws\\/chat/.test(String(url))) return new Native(url); const self = this; self.url = url; self.readyState = 0; setTimeout(() => { self.readyState = 1; if (self.onopen) self.onopen({}); setTimeout(() => { if (self.onmessage) self.onmessage({ data: JSON.stringify({ type: 'chat', id: 9001, user_id: 2, username: 'alex', display_name: 'Alex', message: 'hello from the channel', stream_channel: 'alex', stream_username: 'alex', source_stream_title: 'Alex · ai mission control', source_channel: 'alex', source_slug: 'irl', source_managed_id: ${seeded.slotId}, source_is_live: true }) }); }, 400); }, 20); } W.prototype.send = function () {}; W.prototype.close = function () { this.readyState = 3; if (this.onclose) this.onclose({}); }; window.WebSocket = W; })();`;
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: seed });
        await page.goto(srv.base + '/chat?classic=1', { maxMs: 20000 });
        // Condition, not a fixed 1.2 s sleep (MU-T1): the classic route and its handler are loaded.
        await page.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=() => { const classic=!!document.querySelector('#page-chat .global-chat-main:not([hidden])'); if (classic && typeof hopToStreamSlot==='function') return resolve(true); if (Date.now()-t0>5000) return reject(new Error('the classic /chat route never became ready')); setTimeout(wait,50); }; wait(); })`, 15000);
        const ready = JSON.parse(await page.evaluate(`JSON.stringify({path:location.pathname,classic:!!document.querySelector('#page-chat .global-chat-main:not([hidden])'),frame:document.querySelectorAll('.chat-app-frame').length,navbars:document.querySelectorAll('.openvibe-navbar').length,handler:typeof hopToStreamSlot})`));
        assert.strictEqual(ready.path, '/chat');
        assert.strictEqual(ready.classic, true, 'the explicit classic route uses Live\'s own chat');
        assert.strictEqual(ready.frame, 0, 'classic does not mount the embedded Chat app');
        assert.strictEqual(ready.navbars, 1, 'the real /chat page has one navbar');
        assert.strictEqual(ready.handler, 'function', 'the real chat handler is loaded');
        await page.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const wait=() => { const chip=document.querySelector('.chat-stream-badge-live'); if (chip) return resolve(true); if (Date.now()-t0>5000) return reject(new Error('the app never rendered a live chip')); setTimeout(wait,50); }; wait(); })`, 15000);
        const chip = JSON.parse(await page.evaluate(`(() => { const c=document.querySelector('.chat-stream-badge-live'); return JSON.stringify({tag:c.tagName, href:c.getAttribute('href'), text:c.textContent,channel:c.dataset.channel,ref:c.dataset.ref}); })()`));
        assert.strictEqual(chip.tag, 'A', 'the live chip is a real anchor');
        assert.strictEqual(chip.href, '/@alex/irl');
        assert.strictEqual(chip.channel, 'alex');
        assert.strictEqual(chip.ref, 'irl');
        assert.match(chip.text, /Alex/);
        // Modified clicks are left to the anchor, not the script: the inline handler must not prevent default.
        const modified = JSON.parse(await page.evaluate(`(() => {
            const c = document.querySelector('.chat-stream-badge-live');
            const out = {};
            for (const [kind, init] of [['meta', { metaKey: true }], ['ctrl', { ctrlKey: true }]]) {
                const stop = (e) => { out[kind] = e.defaultPrevented; e.preventDefault(); document.removeEventListener('click', stop); };
                document.addEventListener('click', stop);
                c.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));
            }
            return JSON.stringify({ out, path: location.pathname });
        })()`));
        assert.strictEqual(modified.out.meta, false, 'meta-click is not prevented');
        assert.strictEqual(modified.out.ctrl, false, 'ctrl-click is not prevented');
        assert.strictEqual(modified.path, '/chat', 'modified click does not navigate this tab');
        // Real Tab reaches the chip and Enter navigates to the channel.
        await page.evaluate('document.body.focus()');
        let reached = false;
        for (let i = 0; i < 80 && !reached; i++) {
            await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            reached = await page.evaluate("document.activeElement && document.activeElement.classList.contains('chat-stream-badge-live')");
        }
        assert.ok(reached, 'Tab reaches the live chip');
        await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        // Enter may replace the entire document. Poll from Node: a promise in the old
        // document is destroyed by the very navigation this test expects.
        const deadline = Date.now() + 8000;
        let after = null;
        while (Date.now() < deadline) {
            try {
                after = JSON.parse(await page.evaluate(`JSON.stringify({path:location.pathname,navbars:document.querySelectorAll('.openvibe-navbar').length,channelActive:!!document.querySelector('#page-channel.active'),channelName:(document.querySelector('#ch-display-name')||{}).textContent||''})`, deadline - Date.now()));
                if (after.path === '/@alex/irl' && after.navbars >= 1 && after.channelActive && /Alex/.test(after.channelName)) break;
            } catch (err) {
                if (!/^Runtime\.evaluate: (?:Inspected target navigated or closed|Execution context was destroyed\.?|Cannot find context with specified id)$/.test(err.message)) throw err;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.ok(after, 'the channel page never showed its one navbar');
        assert.strictEqual(after.path, '/@alex/irl', 'the chip goes to the channel page');
        assert.strictEqual(after.navbars, 1, 'the channel page has one navbar, not a nested shell');
        assert.strictEqual(after.channelActive, true, 'the real channel page is active');
        assert.match(after.channelName, /Alex/, 'the channel page rendered its real name');
        console.log('chat-live-chip-real-route-chrome: real /chat chip navigates to /@alex/irl with one navbar');
    } finally { if (browser) await browser.close(); if (srv && srv.close) srv.close(); tmp.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
})().then(() => process.exit(0)).catch(e => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
