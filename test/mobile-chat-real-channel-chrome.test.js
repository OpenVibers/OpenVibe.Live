'use strict';
// S2/S4 on the REAL Live channel page at 390 px: a channel bound to a robot opens the mobile
// sheet on Chat, the footer is hidden while it is open, and the sheet closes back to the page.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
if (!h.findChrome()) throw new Error('Chrome is required for mobile-chat-real-channel-chrome');
(async () => {
    const tmp = crawl.tempEnv('s2real'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's2real-'));
    let browser = null, srv = null;
    try {
        await crawl.seed(tmp, `(async()=>{const db=require('./server/db/database');await db.run("INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1, 'rover', 'rover', 'rover@x', 'x', 'streamer')");await db.ensureChannel(1);await db.run("UPDATE channels SET bot_robot_id='rob_sim123', bot_controls_mode='panel' WHERE user_id=1");return {};})()`);
        browser = await h.launch({ tmpDir: dir });
        srv = await crawl.boot(tmp, { LIVE_BOT_EMBED: '1' });
        const page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await page.goto(srv.base + '/@rover', { maxMs: 20000 });
        await page.evaluate('new Promise(r=>setTimeout(r,1200))');
        const before = JSON.parse(await page.evaluate(`JSON.stringify({tabs:document.querySelectorAll('[data-bot-tab]').length,fab:!!document.getElementById('mobile-chat-toggle'),open:document.getElementById('offline-global-chat')?.classList.contains('mobile-chat-open'),footer:getComputedStyle(document.getElementById('ov-footer')).display})`));
        assert.strictEqual(before.tabs, 3, 'the real channel has the robot tabs');
        assert.strictEqual(before.open, false, 'the sheet starts closed');
        assert.notStrictEqual(before.footer, 'none', 'the footer starts visible');
        // Put the robot panel on Robot, then tap the round chat button.
        await page.evaluate("document.querySelector('[data-bot-tab=robot]').click(); document.getElementById('mobile-chat-toggle').click()");
        await page.evaluate('new Promise(r=>setTimeout(r,500))');
        const open = JSON.parse(await page.evaluate(`JSON.stringify({chat:document.querySelector('[data-bot-tab=chat]')?.getAttribute('aria-selected'),open:document.getElementById('offline-global-chat')?.classList.contains('mobile-chat-open'),footer:getComputedStyle(document.getElementById('ov-footer')).display,list:document.querySelector('#offline-chat-messages')?.getBoundingClientRect().bottom,composer:document.querySelector('#offline-global-chat .chat-input-row')?.getBoundingClientRect().bottom,bar:(()=>{const b=document.querySelector('.ovnav-appbar'),r=b&&b.getBoundingClientRect();return {display:getComputedStyle(b).display,visibility:getComputedStyle(b).visibility,top:r&&r.top,height:r&&r.height}})()})`));
        assert.strictEqual(open.chat, 'true', 'the sheet selects Chat');
        assert.strictEqual(open.open, true, 'the real mobile sheet is open');
        assert.strictEqual(open.footer, 'none', 'the footer is hidden while the sheet is open');
        assert.ok(open.list > 0 && open.composer > 0, 'the chat list and composer are laid out');
        assert.ok(open.bar && open.bar.display !== 'none' && open.bar.visibility !== 'hidden' && open.bar.height > 0, `the real app bar is visible (${JSON.stringify(open.bar)})`);
        assert.ok(open.composer <= open.bar.top + 1, `the composer sits above the app bar (${open.composer} <= ${open.bar.top})`);
        await page.evaluate("document.querySelector('#offline-global-chat .mobile-chat-close').click()");
        await page.evaluate('new Promise(r=>setTimeout(r,300))');
        const closed = JSON.parse(await page.evaluate(`JSON.stringify({open:document.getElementById('offline-global-chat')?.classList.contains('mobile-chat-open'),footer:getComputedStyle(document.getElementById('ov-footer')).display})`));
        assert.strictEqual(closed.open, false, 'the sheet closes');
        assert.notStrictEqual(closed.footer, 'none', 'the footer comes back on close');
        console.log('mobile-chat-real-channel-chrome: real /@rover robot channel, Chat tab, footer and composer at 390 px');
    } finally { if (browser) await browser.close(); if (srv && srv.close) srv.close(); tmp.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
})().then(() => process.exit(0)).catch(e => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
