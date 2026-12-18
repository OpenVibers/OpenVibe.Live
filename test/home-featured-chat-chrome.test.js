'use strict';
// The featured Live Now card's live chat preview, in real Chrome at 1280 and 390 px (Task Y):
//   - the last lines of the featured stream's chat appear (6 on desktop, 3 on a phone), each with the
//     name in its chat colour and its badges; emotes are DOM <img> elements;
//   - a message typed as markup (<img src=x onerror=alert(1)>) is text, never an element or script;
//   - a stream with no chat yet shows "Say hi first" instead of an empty box;
//   - polling every 5 s brings a new message in, sliding in (is-new), only while the card is visible;
//   - no username is cut with "…" (long names wrap), each name sits on its own line above its message with a
//     chat dot, the oldest messages fade at the top of the chat text only, and nothing overflows sideways (Task BS).
// Stubbed source: this test serves /api/home/featured, /api/home/featured/chat and /api/emotes/all/7.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-featured-chat-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

let calls = 0;
const M = (id, name, color, badges, text) => ({ id, name, color, badges, text, timestamp: '2026-12-17T10:00:00.000Z' });
const LONG_NAME = 'anon2172100000000000000000000000';
const FIRST = [
    M(101, 'Alice', '#8b5cf6', ['streamer'], 'First line in the preview'),
    M(102, 'Mallory', '#ff0000', [], '<img src=x onerror=alert(1)>'),
    M(103, 'Bob', '#22c55e', ['moderator'], 'Kappa nice emote'),
    M(104, 'Cara', '#38bdf8', ['subscriber'], 'Fourth message'),
    M(105, 'Dan', '#f59e0b', ['twitch'], 'Fifth message'),
    M(106, LONG_NAME, '#ec4899', [], 'Sixth message from a long username'),
    M(107, 'Frank', '#14b8a6', ['ai'], 'A fresh line just arrived'),
];
const html = `<!doctype html><html lang="en" data-theme="vibe"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:dark;--bg-primary:#0a0f1c;--bg-secondary:#101828;--bg-tertiary:#172238;--bg-card:#131c2e;--bg-hover:#1c2a44;--bg-input:#0d1424;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--accent:#3b82f6;--accent-light:#60a5fa;--accent-dark:#1d4ed8;--border:#23314b;--border-light:#2c3d5c;--live-red-fill:#ef4444;--success:#22c55e;--warning:#f59e0b;--danger:#ef4444;--info:#38bdf8;--ov-dur-2:.2s;--ov-dur-3:.32s;--ov-dur-4:.52s;--ov-ease-out:cubic-bezier(.2,.8,.2,1);--ov-ease-in-out:cubic-bezier(.65,0,.35,1);--ov-ease-spring:cubic-bezier(.34,1.56,.64,1)}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg-primary);color:var(--text-primary);font:15px/1.5 Inter,system-ui,sans-serif}
.wrap{max-width:1180px;margin:0 auto}
</style><link rel="stylesheet" href="/css/featured.css"></head><body><div class="wrap"><div class="home-featured" id="home-featured" hidden></div></div>
<script>
window.__xss = 0;
window.alert = () => { window.__xss++; };
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window.handleLinkClick = () => false;
window.channelPath = (u) => '/@' + u;
window.formatUptime = () => '2h 5m';
window.timeAgo = () => '10m ago';
window._avatarSpan = () => '<span class="stream-card-avatar">A</span>';
window._catChipHtml = (c) => c ? '<span class="hf-tag">' + c + '</span>' : '';
window.ovLabelsAttr = () => '';
window.ovLabelChips = () => '';
window.api = async (p) => (await fetch('/api' + p)).json();
</script><script src="/js/home-featured.js"></script><script>window.homeFeatured.boot(true);</script></body></html>`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (type, body) => { res.writeHead(200, { 'content-type': type }); res.end(body); };
    if (u.pathname === '/css/featured.css') return send('text/css', fs.readFileSync(path.join(root, 'public/css/features/featured.css')));
    if (u.pathname === '/js/home-featured.js') return send('application/javascript', fs.readFileSync(path.join(root, 'public/js/home-featured.js')));
    if (u.pathname === '/thumb.jpg' || u.pathname === '/emote.png') return send('image/png', PNG);
    if (u.pathname === '/api/home/featured') return send('application/json', JSON.stringify({
        stream: { id: 7, username: 'alex', display_name: 'Alex', title: 'Building things live', category: 'irl', viewer_count: 42, total_viewer_count: 42,
            started_at: new Date(Date.now() - 7500000).toISOString(), thumbnail_url: '/thumb.jpg', ai_overview_short: 'Building a small robot and answering questions from chat.' },
        moment: { description: 'The desk is busy.', captured_at: new Date(Date.now() - 600000).toISOString() },
        topic: null, now: { kind: 'overview', text: 'Building a small robot and answering questions from chat.' }, count: 1, index: 0, next_in_ms: 120000,
    }));
    if (u.pathname === '/api/home/featured/chat') {
        calls += 1;
        // Call 1: the stream has no chat yet; call 2: its last lines; call 3+: one new line arrived.
        const messages = calls <= 1 ? [] : calls === 2 ? FIRST.slice(0, 6) : FIRST.slice(1);
        return send('application/json', JSON.stringify({ stream_id: 7, live: true, available: true, messages }));
    }
    if (u.pathname === '/api/emotes/all/7') return send('application/json', JSON.stringify({ defaults: [{ code: 'Kappa', url: '/emote.png', animated: false }] }));
    if (u.pathname === '/__reset') { calls = 0; return send('application/json', '{"ok":true}'); }
    return send('text/html', html);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-featured-chat-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [1280, 390]) {
            await fetch(`${base}/__reset`);
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 900 });
            await p.goto(`${base}/`, { maxMs: 6000 });

            // 1. No chat yet: "Say hi first", never an empty box.
            await h.eventually(async () => {
                const text = await p.evaluate("(document.querySelector('.hf-chat-empty') || {}).textContent || ''");
                assert.ok(/Say hi first/.test(text), `${width}: empty state (${JSON.stringify(text)})`);
            }, { timeout: 4000 });
            assert.strictEqual(await p.evaluate("!!document.querySelector('.hf-livechat-now-v') && document.querySelector('.hf-livechat-now-v').textContent"), 'Building a small robot and answering questions from chat.', `${width}: Now line over the chat`);

            // 2. The next 5 s poll brings the last lines from the stubbed source.
            await h.eventually(async () => {
                const n = await p.evaluate("document.querySelectorAll('.hf-chat-line').length");
                assert.strictEqual(n, 6, `${width}: six lines fetched (got ${n})`);
            }, { timeout: 8000 });
            const state = await p.evaluate(`(() => {
                const lines = [...document.querySelectorAll('.hf-chat-line')];
                const visible = lines.filter((li) => getComputedStyle(li).display !== 'none');
                const names = lines.map((li) => li.querySelector('.hf-chat-name').textContent);
                const colors = lines.slice(0, 3).map((li) => li.querySelector('.hf-chat-name').style.color);
                const badges = lines.map((li) => [...li.querySelectorAll('.hf-chat-badge')].map((b) => b.getAttribute('aria-label')));
                const mal = lines[1];
                const emote = lines[2].querySelector('img.hf-emote');
                const list = document.querySelector('.hf-livechat-list');
                const videoMask = getComputedStyle(document.querySelector('.hf-media'));
                return {
                    visible: visible.length,
                    visibleNames: visible.map((li) => li.querySelector('.hf-chat-name').textContent),
                    names, colors, badges,
                    malText: mal.querySelector('.hf-chat-text').textContent,
                    malImages: mal.querySelectorAll('img').length,
                    emote: emote ? { alt: emote.alt, src: emote.getAttribute('src') } : null,
                    xss: window.__xss,
                    junk: document.querySelectorAll('.hf-livechat img[src="x"]').length,
                    href: document.querySelector('.hf-livechat').getAttribute('href'),
                    oldLineDisplay: getComputedStyle(lines[0]).display,
                    nameLayout: lines.map((li) => {
                        const n = li.querySelector('.hf-chat-name');
                        const t = li.querySelector('.hf-chat-text');
                        const cs = getComputedStyle(n);
                        const nr = n.getBoundingClientRect(), tr = t.getBoundingClientRect();
                        return { text: n.textContent, ellipsis: cs.textOverflow, clipped: n.scrollWidth > n.clientWidth + 1, above: nr.bottom <= tr.top + 1, dot: !!li.querySelector('.hf-chat-dot') };
                    }),
                    fade: getComputedStyle(list).maskImage || getComputedStyle(list).webkitMaskImage || '',
                    videoMask: videoMask.maskImage || videoMask.webkitMaskImage || 'none',
                    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                    listOverflow: list.scrollWidth > list.clientWidth + 1,
                };
            })()`);
            assert.deepStrictEqual(state.names, ['Alice', 'Mallory', 'Bob', 'Cara', 'Dan', LONG_NAME]);
            assert.deepStrictEqual(state.colors, ['rgb(139, 92, 246)', 'rgb(255, 0, 0)', 'rgb(34, 197, 94)'], `${width}: names wear their chat colours`);
            assert.deepStrictEqual(state.badges.slice(0, 3), [['Streamer'], [], ['Moderator']], `${width}: badges`);
            assert.ok(state.badges[3].includes('Subscriber') && state.badges[4].includes('Twitch'), `${width}: subscriber and relay badges`);
            assert.strictEqual(state.malText, '<img src=x onerror=alert(1)>', `${width}: markup is text`);
            assert.strictEqual(state.malImages, 0, `${width}: no element was injected`);
            assert.strictEqual(state.junk, 0);
            assert.strictEqual(state.xss, 0, `${width}: no script ran`);
            assert.deepStrictEqual(state.emote, { alt: 'Kappa', src: '/emote.png' }, `${width}: emote is an <img> built with DOM calls`);
            assert.strictEqual(state.href, '/@alex', `${width}: the preview opens Watch & chat`);
            assert.strictEqual(state.visible, width <= 860 ? 3 : 6, `${width}: 6 lines desktop / 3 on a phone`);
            if (width <= 860) assert.deepStrictEqual(state.visibleNames, ['Cara', 'Dan', LONG_NAME], 'a phone shows the newest three');
            // Owner task BS: no username is ever cut with "…"; each name sits on its own line above its message; a
            // chat-dot leads each line; the oldest messages fade at the top of the chat text only; no sideways overflow.
            assert.ok(state.nameLayout.every((l) => !l.text.includes('…')), `${width}: no … in any rendered username`);
            assert.ok(state.nameLayout.every((l) => l.ellipsis !== 'ellipsis' && !l.clipped), `${width}: names are not clipped by CSS`);
            assert.ok(state.nameLayout.every((l) => l.above && l.dot), `${width}: name above message with a chat dot`);
            assert.match(state.fade, /linear-gradient/, `${width}: older chat lines fade at the top`);
            assert.strictEqual(state.videoMask, 'none', `${width}: the fade stays off the video`);
            assert.ok(!state.overflow && !state.listOverflow, `${width}: no horizontal overflow`);

            // 3. A new message arrives on a later poll, keeps the list at the last 6, and slides in (is-new).
            await h.eventually(async () => {
                const last = await p.evaluate("(() => { const l = [...document.querySelectorAll('.hf-chat-line')]; const n = l[l.length - 1]; return n ? { id: n.dataset.msgId, text: n.querySelector('.hf-chat-name').textContent, fresh: n.classList.contains('is-new'), count: l.length } : null; })()");
                assert.ok(last && last.id === '107' && last.text === 'Frank', `${width}: the new line arrived (${JSON.stringify(last)})`);
                assert.ok(last.fresh, `${width}: the new line slides in (is-new)`);
            }, { timeout: 8000 });
            const after = await p.evaluate(`(() => {
                const lines = [...document.querySelectorAll('.hf-chat-line')];
                const visible = lines.filter((li) => getComputedStyle(li).display !== 'none');
                return { ids: lines.map((li) => li.dataset.msgId), visible: visible.map((li) => li.querySelector('.hf-chat-name').textContent) };
            })()`);
            assert.deepStrictEqual(after.ids, ['102', '103', '104', '105', '106', '107'], `${width}: the oldest line rolled off, the new one is last`);
            assert.strictEqual(after.visible.length, width <= 860 ? 3 : 6, `${width}: visible count after the new line`);
            if (width <= 860) assert.strictEqual(after.visible[2], 'Frank', 'the phone sees the newest line');
            assert.deepStrictEqual(p.state.errors.filter((e) => !/Failed to load resource/.test(e.text || '')), [], `${width}: no page errors`);
            await p.close();
            await context.dispose();
        }
        console.log('home-featured-chat-chrome: empty state, colours/badges, emote DOM img, markup as text, 6/3 lines and a new slide-in at 1280/390');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
