'use strict';
/**
 * A folded go-live card follows a rename end to end (02:58): the second announcement
 * (same streamer subject, new name/handle) refreshes the card's name and Watch href,
 * and the Watch click handler reads the anchor's CURRENT href -- in real Chrome it
 * opens /@newname, never the first announcement's /@oldname. A delayed pre-rename row
 * landing after the fold is ignored (03:10): it must not rewrite card or href back.
 *   node test/chat-event-click-chrome.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('chat-event-click-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const start = src.indexOf('const _CHAT_EV_LIVE_RE');
const end = src.indexOf('function _deployCss()');
assert.ok(start > 0 && end > start, 'the event-card code is in chat.js');
const parseSlice = src.slice(src.indexOf('function _parseMsgTime('), src.indexOf('function _parseMsgTime(') + 400);
// The card's de-dupe reads the real delivery helpers (_chatActiveScope, _chatRowAlreadyRendered,
// _chatAlreadyShown, _chatMarkRow): run chat.js's own copies, not stand-ins.
const cut = (from, to) => {
    const a = src.indexOf(from), b = src.indexOf(to, a + 1);
    assert.ok(a > 0 && b > a, `${from} is in chat.js`);
    return src.slice(a, b);
};
// With the helpers it calls for a list's last row (a list can also hold Shared ov-scroll's parts).
const rows = src.slice(src.indexOf('/* ── Chat rows beside the Shared scroll parts ── */'), src.indexOf('/* ── end of chat rows beside the Shared scroll parts ── */'));
const roomKey = cut('function _chatRoomKey(', '\n}\n') + '\n}\n';
const delivery = cut('let _chatStaging = null;', 'let _fcwHistoryBuffer');
const slice = 'let chatStreamId = null, chatChannelUserId = null;\n' + parseSlice.slice(0, parseSlice.indexOf('\n}\n') + 3)
    + rows + roomKey + delivery + src.slice(src.indexOf('function _chatActions('),src.indexOf('function _applyChatEdited(')) + src.slice(start, end);
const app = fs.readFileSync(path.join(__dirname, '..', 'public/js/app.js'), 'utf8');
const sizeHelper = app.slice(app.indexOf('function ovImgW('), app.indexOf('const OV_IMG_RETRY'));
const themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<div id="chat"></div>
<script>
window._spoilFree = s => s;
window.chatSettings = { showTimestamps: true, timestampFormat: '12h' };
window._loadingHistory = false;
window.MAIN_CHAT_MAX_MESSAGES = 500;
window.scrollChat = () => {};
window._chatTrim = () => {};
window._chatUserScrolledUp = false;
window._onNewChatMessageWhileScrolledUp = () => {};
window.queueFullscreenChatEntry = () => {};
window.handleLinkClick = (e, p) => { window.__clicked = p; };
window.getChatEl = () => ({ messages: document.getElementById('chat') });
window.esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
window.ovDateText = (d) => new Date(d).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
</script>
<script>${sizeHelper}
${slice}</script>
</body></html>`;
let waiting;
const server = http.createServer((req, res) => {
    if (req.url === '/api/rundown/e/41/picture?w=96') { waiting = () => { res.writeHead(200, {'content-type':'image/svg+xml'}); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="50"><rect width="96" height="50" fill="blue"/></svg>'); }; return; }
    if (req.url.startsWith('/api/rundown/')) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
});
(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await harness.launch({ args: require('./helpers/chrome-ready').localChromeArgs, tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ev-click-')) });
    try {
        const page = await harness.openPage(browser, await browser.newContext(), { width: 390, height: 700 });
        await page.goto(base + '/');
        const out = await page.evaluate(`(() => {
            const SUBJ = 'usr_0123456789ABCDEFGHJKMNPQRS';
            const msg = (name, username, at) => ({
                id: Math.floor(at / 1000), message_type: 'system', username: 'OpenVibe.Live',
                message: '\\u{1F534} ' + name + ' is live. Share the stream: https://openvibe.live/@' + username,
                metadata: JSON.stringify({ kind: 'live_link', url: location.origin + '/@' + username, name, username, streamer_subject: SUBJ }),
                timestamp: new Date(at).toISOString(),
            });
            const t0 = Date.parse('2026-12-17T10:00:00Z');
            renderChatEventCard(_chatEventOf(msg('Old Name', 'oldname', t0)), { isGlobal: true });
            renderChatEventCard(_chatEventOf(msg('New Name', 'newname', t0 + 60000)), { isGlobal: true });
            // A delayed copy of the pre-rename announcement (its own row, older time) lands now.
            renderChatEventCard(_chatEventOf(msg('Old Name', 'oldname', t0 + 1000)), { isGlobal: true });
            // And one stamped the SAME instant as the rename fold (its own row id): ambiguous
            // order must keep the known identity, never revert name or Watch link (03:18).
            renderChatEventCard(_chatEventOf({ ...msg('Old Name', 'oldname', t0 + 60000), id: 999001 }), { isGlobal: true });
            // A legitimate rename stamped the same instant but with a HIGHER message id wins
            // the tie (03:27): stable (time, id) order, not suppression.
            renderChatEventCard(_chatEventOf({ ...msg('Newest Name', 'newestname', t0 + 60000), id: Math.floor((t0 + 60000) / 1000) + 5 }), { isGlobal: true });
            const cta = document.querySelector('.chat-ev-cta');
            const shown = document.querySelector('.chat-ev-line b')?.textContent;
            const hrefBefore = cta.getAttribute('href');
            cta.click();
            return { shown, hrefBefore, clicked: window.__clicked || null, cards: document.querySelectorAll('.chat-ev').length };
        })()`);
        assert.strictEqual(out.cards, 1, 'the rename announcement folds into the one card');
        assert.strictEqual(out.shown, 'Newest Name', 'a same-instant row with a higher message id is a legitimate newer rename and wins the tie');
        assert.match(out.hrefBefore, /@newestname$/, 'the Watch link follows the tie-winning rename');
        assert.strictEqual(out.clicked, '/@newestname', 'the click opens the CURRENT handle, not the first announcement\'s');
        for (const width of [340, 390, 1280]) for (const id of ['vibe','paper','abyss']) {
            const theme = themes.find(t => t.id === id);
            assert.ok(theme, id);
            await page.send('Emulation.setDeviceMetricsOverride', {width, height:700, deviceScaleFactor:1, mobile:width < 700});
            await page.goto(base + '/');
            const result = await page.evaluate(`(() => {
                const theme = ${JSON.stringify(theme)}, root = document.documentElement;
                root.dataset.theme = theme.id; root.dataset.themeMode = theme.mode;
                for (const [k,v] of Object.entries(theme.variables)) root.style.setProperty(k,v);
                root.style.background = 'var(--bg-primary)'; root.dataset.ovMotion = 'off'; window._loadingHistory = true;
                for (const [n,other] of [[41,false],[42,false],[43,true]]) {
                    const url = location.origin + '/rundown/e/'+n;
                    const address = (other ? 'https://elsewhere.invalid' : location.origin)+'/api/rundown/e/'+n+'/picture';
                    renderChatEventCard(_chatEventOf({ id:n, message_type:'system', timestamp:new Date().toISOString(),
                      message:'📰 Fixture: “Topic” at '+url, metadata:{rundown_episode:n,url,picture_url:address} }), {isGlobal:true});
                }
                // Main folds adjacent Rundown rows. Open the real disclosure before measuring or waiting for lazy images.
                const fold = document.querySelector('details.chat-event-fold[data-fold-kind="rundown"]');
                const wasCollapsed = !!fold && !fold.open;
                if (fold) fold.querySelector('summary').click();
                const img=document.querySelector('.chat-ev--rundown img');
                if (!img) return null;
                window.bounds=()=>['.chat-ev','.chat-ev-body','.chat-ev-acts'].map(sel=>{
                    const b=document.querySelector(sel).getBoundingClientRect();return [b.x,b.y,b.width,b.height];
                });
                return {folded: wasCollapsed && fold.open, size:[img.width,img.height],alt:img.alt,lazy:img.loading,fit:getComputedStyle(img).objectFit,
                    geometry:bounds(), foreign:!!document.querySelector('[data-ev-id="43"] img')};
            })()`);
            assert.ok(result, 'Rundown card reserves an image before its bytes arrive');
            assert.equal(result.folded,true,'adjacent Rundown rows stay in a disclosure that can be opened');
            assert.deepEqual(result.size,[72,38]); assert.equal(result.alt,'Topic'); assert.equal(result.lazy,'lazy');
            assert.equal(result.fit,'contain'); assert.equal(result.foreign,false);
            await harness.eventually(() => assert.ok(waiting, 'lazy request used 96px helper'));
            waiting(); waiting=null;
            await harness.eventually(async () => {
                assert.equal(await page.evaluate("document.querySelector('[data-ev-id=\"41\"] img')?.naturalWidth"),96);
                assert.equal(await page.evaluate("!!document.querySelector('[data-ev-id=\"42\"] .fa-newspaper:not([hidden])') && !document.querySelector('[data-ev-id=\"42\"] img')"),true);
            });
            assert.deepEqual(await page.evaluate('bounds()'),result.geometry, 'card, text and action do not shift');
            assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'),true);
            console.log('chat picture:',width,id,'pass, no shift');
        }
        console.log('chat-event-click-chrome: folded rename refreshes the Watch click to the new handle');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
