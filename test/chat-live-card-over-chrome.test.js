'use strict';
/**
 * Chat's "went live" lines in real Chrome (12-23, the owner at 1280 px on a channel's chat: names cut to "i…", "T…"
 * by the time, a small picture and a red Watch, and Watch still on streams over for hours).
 *   - the name comes first: at least 12 letters of a long name (all of a short one) at 240, 300 and 400 px columns
 *     and a 390 px phone, with no sideways scroll, and Watch still there on a live one;
 *   - a line of a stream that is over loses Watch and says "stream ended", with Replay to its recording when there
 *     is one; the same for a line loaded from history; a live one keeps Watch;
 *   - a failed read leaves Watch; an answer that lands after the card moved on to a newer stream changes nothing;
 *     many cards of the same stream are one read;
 *   - a read that never answers (Live slow) does not keep Watch hidden: past the time limit it counts as failed,
 *     Watch shows, and the stream is asked again.
 *   node test/chat-live-card-over-chrome.test.js        (OV_SHOTS=<dir> also saves the widths as pictures)
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('chat-live-card-over-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const start = src.indexOf('const _CHAT_EV_LIVE_RE');
const end = src.indexOf('function _deployCss()');
assert.ok(start > 0 && end > start, 'the event-card code is in chat.js');
const parseSlice = src.slice(src.indexOf('function _parseMsgTime('), src.indexOf('function _parseMsgTime(') + 400);
// The real code, with only its read time limit made short so the test need not wait it out.
const READ_LIMIT = /const _CHAT_EV_READ_MS = \d+;/;
// The card's de-dupe reads the real delivery helpers (_chatActiveScope, _chatRowAlreadyRendered,
// _chatAlreadyShown, _chatMarkRow): run chat.js's own copies, not stand-ins.
const cut = (from, to) => {
    const a = src.indexOf(from), b = src.indexOf(to, a + 1);
    assert.ok(a > 0 && b > a, `${from} is in chat.js`);
    return src.slice(a, b);
};
const roomKey = cut('function _chatRoomKey(', '\n}\n') + '\n}\n';
const delivery = cut('let _chatStaging = null;', 'let _fcwHistoryBuffer');
const slice = ('let chatStreamId = null, chatChannelUserId = null;\n' + parseSlice.slice(0, parseSlice.indexOf('\n}\n') + 3)
    + roomKey + delivery + src.slice(src.indexOf('/* ── Chat rows beside the Shared scroll parts'),src.indexOf('/* ── end of chat rows beside the Shared scroll parts')) + src.slice(src.indexOf('function _chatActions('),src.indexOf('function _applyChatEdited(')) + src.slice(start, end)).replace(READ_LIMIT, 'const _CHAT_EV_READ_MS = 700;');
// The real videoHref from app.js: a recording's link goes to OpenVibe.Video, never a hand-made /vod/ path on Live.
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const hrefAt = appSrc.indexOf('function videoHref(');
assert.ok(hrefAt > 0, 'videoHref is in app.js');
const videoHrefSrc = appSrc.slice(hrefAt, appSrc.indexOf('\n}\n', hrefAt) + 3);
const theme = (process.env.OV_THEME || 'dark') === 'light'
    ? ':root{--bg:#f6f8fb;--text-primary:#0f172a;--text-secondary:#334155;--text-muted:#5b6b82;--border:#d5dde8;--bg-card:#fff;--accent:#2563eb;--live:#dc2626}'
    : ':root{--bg:#0b1220;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3;--border:#1f2d47;--bg-card:#111a2c;--accent:#3b82f6;--live:#ef4444}';
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="ov-video-base" content="https://openvibe.video">
<style>${theme}
body{margin:0;background:var(--bg);font-family:system-ui,sans-serif}
.col{box-sizing:border-box;display:flex;flex-direction:column;gap:2px;padding:8px 12px;overflow-y:auto;scrollbar-gutter:stable}
.chat-msg{font-size:.85rem;line-height:1.4;padding:2px 0;position:relative}</style></head><body>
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
window.handleLinkClick = (e, p) => { e.preventDefault(); window.__clicked = p; };
window.__col = null;
window.getChatEl = () => ({ messages: window.__col });
window.esc = (s) => String(s);
window.ovDateText = (d) => new Date(d).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
window.col = (w) => { const c = document.createElement('div'); c.className = 'col'; c.style.width = w; document.body.appendChild(c); window.__col = c; return c; };
let n = 0;
window.card = (username, sid, { name = username, at = Date.parse('2026-12-23T10:50:00Z'), global = true } = {}) => {
    n++;
    renderChatEventCard(_chatEventOf({ id: 1000 + n, message_type: 'system', username: 'OpenVibe.Live', is_global: global,
        message: '\\u{1F534} ' + name + ' is live. Share the stream: ' + location.origin + '/@' + username,
        metadata: { kind: 'live_link', url: location.origin + '/@' + username, name, username,
            thumb: location.origin + '/api/thumbnails/first-' + sid + '.jpg' },
        timestamp: new Date(at).toISOString() }), { isGlobal: true });
    const row = [...window.__col.querySelectorAll('.chat-ev')].at(-1);
    const group = row.closest('details.chat-event-fold'); if (group) group.open = true;
    return row;
};
window.view = (el) => {
    const cta = el.querySelector('.chat-ev-cta'), rp = el.querySelector('.chat-ev-replay');
    const shown = (x) => !!x && x.getClientRects().length > 0 && getComputedStyle(x).opacity !== '0';
    return { over: el.classList.contains('chat-ev--over'), watch: shown(cta), replay: shown(rp) ? rp.getAttribute('href') : null,
        what: el.querySelector('.chat-ev-what').textContent, stream: el.dataset.evStream || null };
};
window.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
</script>
<script>${videoHrefSrc}${slice}</script>
</body></html>`;

// Live's answers: 101 over with recording 55, 103 over with none, 107 over with recording 77, 102 and 106 live,
// 104 a failed read, 105 over but answered late, 108 live but never answered (held open).
const asked = [];
const held = [];
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/streams/states') {
        const ids = u.searchParams.get('ids').split(',').map(Number);
        asked.push(ids);
        if (ids.includes(108)) { held.push(res); return; }
        if (ids.includes(104)) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"down"}'); return; }
        const table = { 101: { live: false, vod_id: 55, settled: true }, 103: { live: false, vod_id: null, settled: true }, 107: { live: false, vod_id: 77, settled: true },
            102: { live: true }, 106: { live: true }, 105: { live: false, vod_id: 9, settled: true } };
        const streams = Object.fromEntries(ids.filter((id) => table[id]).map((id) => [id, table[id]]));
        setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ streams })); }, ids.includes(105) ? 900 : 20);
        return;
    }
    if (u.pathname.startsWith('/api/thumbnails/')) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
});

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await harness.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ev-over-')) });
    const shots = process.env.OV_SHOTS || '';
    try {
        // ── The name comes first, at every column width and on a phone ──
        const LONG = 'ThatGuyMarcusTheGreat21', SHORT = 'Al';
        for (const [viewport, width] of [[1280, '240px'], [1280, '300px'], [1280, '400px'], [390, '100%']]) {
            const page = await harness.openPage(browser, await browser.newContext(), { width: viewport, height: 900 });
            await page.goto(base + '/');
            const out = await page.evaluate(`(async () => {
                const c = col(${JSON.stringify(width)});
                const cards = [card('${LONG}', 102), card('${SHORT}', 102, { name: '${SHORT}' }), card('${LONG}x', 101, { name: '${LONG}' }), card('al2', 103, { name: '${SHORT}' })];
                await sleep(400);
                const probe = document.createElement('b'); probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap';
                return { col: [c.scrollWidth, c.clientWidth], cards: cards.map((el) => {
                    const b = el.querySelector('.chat-ev-line b');
                    b.parentNode.appendChild(probe); probe.textContent = b.textContent.slice(0, 12);
                    const need = probe.getBoundingClientRect().width; probe.remove();
                    const acts = el.querySelector('.chat-ev-acts').getBoundingClientRect(), body = el.querySelector('.chat-ev-body').getBoundingClientRect();
                    return { name: b.textContent, has: b.getBoundingClientRect().width, need, cut: b.scrollWidth > b.clientWidth,
                        overlap: acts.width > 0 && body.right > acts.left + 0.5, wide: el.scrollWidth > el.clientWidth + 1, ...view(el) };
                }) };
            })()`);
            const label = `${width} column at ${viewport} px`;
            assert.ok(out.col[0] <= out.col[1], `${label}: no sideways scroll`);
            for (const c of out.cards) {
                assert.ok(c.has + 0.5 >= c.need, `${label}: "${c.name}" shows at least 12 letters (${c.has.toFixed(0)} of ${c.need.toFixed(0)} px)`);
                if (c.name.length <= 12) assert.equal(c.cut, false, `${label}: a short name is whole`);
                assert.equal(c.overlap, false, `${label}: the words never run under the button`);
                assert.equal(c.wide, false, `${label}: the card fits`);
            }
            const [liveLong, liveShort, overLong, overShort] = out.cards;
            for (const c of [liveLong, liveShort]) assert.deepEqual([c.over, c.watch, c.what], [false, true, 'is live'], `${label}: a live one keeps Watch`);
            assert.deepEqual([overLong.over, overLong.watch, overLong.replay, overLong.what], [true, false, 'https://openvibe.video/v/55', 'stream ended'], `${label}: over, with its recording`);
            assert.deepEqual([overShort.over, overShort.watch, overShort.replay, overShort.what], [true, false, null, 'stream ended'], `${label}: over, no recording`);
            if (shots) {
                fs.mkdirSync(shots, { recursive: true });
                const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: viewport === 390 ? 390 : 420, height: 230, scale: 1 } });
                fs.writeFileSync(path.join(shots, `went-live-${viewport}-${width.replace('%', 'pct')}-${process.env.OV_THEME || 'dark'}.png`), Buffer.from(data, 'base64'));
            }
            await page.close();
        }

        // ── History, a failed read, a late answer, one read for many cards ──
        asked.length = 0;
        const page = await harness.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await page.goto(base + '/');
        const out = await page.evaluate(`(async () => {
            col('300px');
            window._loadingHistory = true;
            const hist = [card('hist1', 107), card('hist2', 101), card('hist3', 102), card('hist4', 107)];
            window._loadingHistory = false;
            const fresh = card('fresh', 101);
            await sleep(400);
            const afterHistory = { hist: hist.map(view), fresh: view(fresh) };
            const failed = card('broken', 104);
            await sleep(400);
            const afterFail = view(failed);
            // The stream ended while its answer was slow; meanwhile the same person went live again (a newer stream).
            const t = Date.parse('2026-12-23T12:00:00Z');
            const late = card('late', 105, { at: t });
            await sleep(400);
            card('late', 106, { at: t + 60000 });
            await sleep(1200);
            const replay = afterHistory.fresh.replay && fresh.querySelector('.chat-ev-replay');
            // A plain link off Live: nothing on the way stops it or routes it in the page (the listener on document
            // runs last; it only notes what happened and keeps the test page from leaving).
            let plain = null;
            document.addEventListener('click', (e) => { plain = !e.defaultPrevented; e.preventDefault(); }, { once: true });
            replay.click();
            return { afterHistory, afterFail, late: view(late), cards: document.querySelectorAll('.chat-ev').length, clicked: window.__clicked, plain };
        })()`);
        assert.deepEqual(out.afterHistory.hist.map((v) => [v.over, v.watch, v.replay]),
            [[true, false, 'https://openvibe.video/v/77'], [true, false, 'https://openvibe.video/v/55'], [false, true, null], [true, false, 'https://openvibe.video/v/77']], 'lines loaded from history have the same state');
        assert.deepEqual([out.afterHistory.fresh.over, out.afterHistory.fresh.replay], [true, 'https://openvibe.video/v/55']);
        assert.deepEqual([out.clicked, out.plain], [undefined, true], 'Replay is a plain link to OpenVibe.Video, not routed in the page');
        assert.deepEqual(asked[0].slice().sort(), [101, 102, 107], 'five cards of three streams: one read, each stream once');
        assert.deepEqual([out.afterFail.over, out.afterFail.watch, out.afterFail.what], [false, true, 'is live'], 'a failed read leaves Watch, never "over"');
        assert.equal(out.cards, 7, 'the second go-live folds into its card');
        assert.deepEqual([out.late.stream, out.late.over, out.late.watch], ['106', false, true], 'the late "over" of the first stream does not hide Watch of the newer one');
        assert.ok(asked.some((ids) => ids.includes(105)) && asked.some((ids) => ids.includes(106)));
        await page.close();

        // ── A read that never answers: Watch shows once the time limit passes, and the stream is asked again ──
        asked.length = 0;
        const slow = await harness.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await slow.goto(base + '/');
        const hung = await slow.evaluate(`(async () => {
            col('300px');
            const el = card('stalled', 108);
            await sleep(400);
            const during = view(el);
            await sleep(1000);
            const after = view(el);
            window._chatEvAskNow();
            await sleep(300);
            return { during, after };
        })()`);
        assert.equal(hung.during.watch, false, 'while the read is out, Watch waits (no flash of Watch then "over")');
        assert.deepEqual([hung.after.over, hung.after.watch, hung.after.what], [false, true, 'is live'], 'a read past its time limit leaves Watch, as a failed one does');
        assert.equal(asked.filter((ids) => ids.includes(108)).length, 2, 'the stream is asked again after the read that timed out');
        await slow.close();
        console.log('chat-live-card-over-chrome: names first at 240/300/400 px and a phone; over loses Watch, history too; failed, late and stalled reads change nothing');
    } finally {
        await browser.close().catch(() => {});
        for (const res of held) res.destroy();
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
