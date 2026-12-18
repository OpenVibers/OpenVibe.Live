'use strict';
// Task AA — broadcast timeline cards in stream chat, rendered in real Chrome at 1280 and 390 px:
// device switch with orientation, source switch grouped within a minute, reconnect after a drop,
// back on desktop, text not markup, and the persisted "Show stream events" hide rule.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-stream-events-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const chatJs = fs.readFileSync(path.join(root, 'public/js/chat.js'), 'utf8');
const coreJs = fs.readFileSync(path.join(root, 'public/js/chat-core.js'), 'utf8');
const slice = chatJs.slice(chatJs.indexOf('/* ── Broadcast timeline cards'), chatJs.indexOf('/* ── Deploy notices'));

// Settings exist, default on, and the panel offers the persisted setting.
assert.ok(/showStreamEvents: true/.test(coreJs), 'Show stream events defaults on');
assert.ok(/data-setting="showStreamEvents"/.test(chatJs) && /Show stream events/.test(chatJs), 'the chat settings panel has Show stream events');
assert.ok(/chat-hide-stream-events/.test(chatJs), 'the setting hides the cards');

const html = `<!doctype html><html lang="en" data-theme="vibe"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:dark;--bg-primary:#0a0f1c;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--accent:#3b82f6;--ov-ease-out:cubic-bezier(.2,.8,.2,1)}
*{box-sizing:border-box}body{margin:0;padding:12px;background:var(--bg-primary);color:var(--text-primary);font:14px/1.4 Inter,system-ui,sans-serif}
#chat-messages{display:flex;flex-direction:column;max-width:360px}
</style></head><body><div id="chat-messages" role="log"></div>
<script>
window.alert = () => { window.__xss = (window.__xss || 0) + 1; };
window.__xss = 0;
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window.chatSettings = { showTimestamps: false, timestampFormat: '12h', autoScroll: true, showStreamEvents: true };
window._loadingHistory = false;
window._chatUserScrolledUp = false;
window._parseMsgTime = (v) => new Date(v);
window.ovDateText = (d) => d.toISOString().slice(11, 16);
window.scrollChat = () => {};
window.scrollChatToBottom = () => {};
window._onNewChatMessageWhileScrolledUp = () => {};
window.__fsEntries = [];
window.queueFullscreenChatEntry = (e) => window.__fsEntries.push(e);
window._chatTrim = () => {};
window.MAIN_CHAT_MAX_MESSAGES = 500;
window.getChatEl = () => ({ messages: document.getElementById('chat-messages') });
</script>
<script src="/stream-events-slice.js"></script>
</body></html>`;

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/stream-events-slice.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(slice); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-stream-ev-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [1280, 390]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 800 });
            await p.goto(base, { maxMs: 6000 });
            const out = await p.evaluate(`(() => {
                renderStreamEventCard({ id: 1, kind: 'device', name: 'Alex', device: 'phone', from_device: 'desktop', orientation: 'portrait', timestamp: '2026-12-17T10:00:00.000Z' });
                renderStreamEventCard({ id: 2, kind: 'source', from_source: 'camera', to_source: 'screen', timestamp: '2026-12-17T10:00:20.000Z' });
                renderStreamEventCard({ id: 3, kind: 'reconnect', gap_s: 25, timestamp: '2026-12-17T10:02:00.000Z' });
                renderStreamEventCard({ id: 4, kind: 'device', device: 'desktop', from_device: 'phone', timestamp: '2026-12-17T10:04:00.000Z' });
                renderStreamEventCard({ id: 5, kind: 'orientation', orientation: 'landscape', timestamp: '2026-12-17T10:05:05.000Z' });
                renderStreamEventCard({ id: 6, kind: 'device', name: '<img src=x onerror=alert(1)>', device: 'phone', from_device: 'desktop', orientation: 'portrait', timestamp: '2026-12-17T10:07:10.000Z' });
                // duplicate id ignored
                renderStreamEventCard({ id: 3, kind: 'reconnect', gap_s: 25, timestamp: '2026-12-17T10:02:00.000Z' });
                const cards = [...document.querySelectorAll('.chat-stream-ev')];
                const rows = [...document.querySelectorAll('.chat-stream-ev-row')];
                return {
                    cardCount: cards.length,
                    rows: rows.map((r) => r.querySelector('.chat-stream-ev-text').textContent),
                    groupedFirst: cards[0].querySelectorAll('.chat-stream-ev-row').length,
                    imgTags: document.querySelectorAll('.chat-stream-ev img').length,
                    xss: window.__xss || 0,
                    overflow: document.documentElement.scrollWidth - window.innerWidth,
                };
            })()`);
            assert.strictEqual(out.cardCount, 5, `${width}: device+source grouped in one card, then reconnect, desktop, orientation, xss device = 5 cards (got ${JSON.stringify(out.rows)})`);
            assert.strictEqual(out.groupedFirst, 2, `${width}: two events within a minute share one card`);
            assert.deepStrictEqual(out.rows, [
                'Alex switched to phone · portrait',
                'Camera → screen share',
                'Back after 25 s',
                'Back on desktop',
                'Now landscape',
                '<img src=x onerror=alert(1)> switched to phone · portrait',
            ]);
            assert.strictEqual(out.imgTags, 0, `${width}: user-ish name never becomes markup`);
            assert.strictEqual(out.xss, 0, `${width}: no script ran`);
            assert.ok(out.overflow <= 1, `${width}: no horizontal overflow (${out.overflow})`);
            // Hide setting hides existing cards; turning it back on shows them; fullscreen gets no stream-event entries while off.
            const hidden = await p.evaluate(`(() => {
                document.documentElement.classList.add('chat-hide-stream-events');
                const hiddenDisplay = getComputedStyle(document.querySelector('.chat-stream-ev')).display;
                document.documentElement.classList.remove('chat-hide-stream-events');
                const shown = getComputedStyle(document.querySelector('.chat-stream-ev')).display;
                const before = window.__fsEntries.length;
                window.chatSettings.showStreamEvents = false;
                renderStreamEventCard({ id: 7, kind: 'device', device: 'phone', timestamp: '2026-12-17T10:09:00.000Z' });
                const whileHidden = window.__fsEntries.length;
                window.chatSettings.showStreamEvents = true;
                renderStreamEventCard({ id: 8, kind: 'device', device: 'desktop', timestamp: '2026-12-17T10:10:00.000Z' });
                return { hiddenDisplay, shown, before, whileHidden, after: window.__fsEntries.length };
            })()`);
            assert.strictEqual(hidden.hiddenDisplay, 'none', `${width}: Show stream events off hides the cards`);
            assert.notStrictEqual(hidden.shown, 'none', `${width}: on shows them`);
            assert.strictEqual(hidden.whileHidden, hidden.before, `${width}: Show stream events off also keeps stream events out of fullscreen chat`);
            assert.strictEqual(hidden.after, hidden.before + 1, `${width}: turning it on lets fullscreen receive stream events again`);
            await p.close(); await context.dispose();
        }
        console.log('chat-stream-events-chrome: device/orientation/source/reconnect cards, one-minute grouping, text-only names, Show stream events at 1280/390');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
