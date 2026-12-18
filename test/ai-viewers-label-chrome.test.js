'use strict';
// Task CO (the owner): the live count includes the channel's running AI chat viewers and says so openly.
// Real Chrome at 1280 and 390 px with Live's style.css and channel.css, driving the watch page's real
// _setChannelPresence / _setWatchedViewerPlaces / _paintViewerCount functions and the home card's real _livePill:
//   - the channel line reads "47 watching · 12 AI";
//   - the player badge shows the total and a visible "· 12 AI", with "includes 12 AI viewers" in its title;
//   - a home stream card's live pill shows the total and "· 12 AI" (and its accessible words);
//   - with no AI viewers running the AI label is absent/hidden and the count is people only.
// Fixture only (no server): the downloaded HTML is not a recorded page; the functions and CSS are the real files.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('ai-viewers-label-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const fnSrc = (src, name) => {
    const m = new RegExp(`(?:^|\\n)((?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\})`).exec(src);
    assert.ok(m, `${name}() is in the source`);
    return m[1];
};
const channel = read('public/js/app-channel.js');
const home = read('public/js/app-home.js');
const channelStart = channel.indexOf('const _viewerCount = {');
const channelEnd = channel.indexOf('function _updateMicOnlyOverlay', channelStart);
assert.ok(channelStart >= 0 && channelEnd > channelStart, 'viewer count block is in app-channel.js');
const homeBlock = ['_liveWatching', '_liveAi', '_livePill'].map((n) => fnSrc(home, n)).join('\n');
const script = `function ovNumber(n){return Number(n || 0).toLocaleString();}
${channel.slice(channelStart, channelEnd)}
${fnSrc(channel, '_setChannelPresence')}
${homeBlock}
window.__co = { setPresence: _setChannelPresence, setPlaces: _setWatchedViewerPlaces, paint: _paintViewerCount, livePill: _livePill };
`;
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/channel.css">
<style>
:root{--bg-primary:#0a0f1c;--bg-secondary:#131c2e;--bg-card:#131c2e;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--border:#26344d;--accent:#3b82f6}
body{margin:0;padding:16px;background:var(--bg-primary);color:var(--text-primary);font-family:Inter,system-ui,sans-serif}
#page-channel{display:block}
.ch-info-bar{display:block;padding:8px}
.video-controls{display:flex;align-items:center;max-width:100%}
#card{width:260px;margin-top:16px}
</style></head><body>
<section id="page-channel" class="page active">
  <div class="ch-info-bar"><div class="ch-info-bar-left"><div class="ch-info-bar-text"><p class="ch-presence" id="ch-presence-live"></p></div></div></div>
  <div class="video-controls"><button type="button" class="viewer-badge" id="viewer-count-badge" aria-haspopup="dialog" aria-expanded="false" title="Watching now: tap to see where">
    <i class="fa-solid fa-eye" aria-hidden="true"></i> <span id="vc-viewers">0</span> <span class="viewer-ai" id="vc-ai" hidden></span>
  </button></div>
  <p class="ch-presence" id="ch-presence-offline"></p>
</section>
<div class="stream-card is-live" id="card"></div>
<script>${script}</script></body></html>`;
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(read('public/css/style.css')); }
    if (p === '/channel.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(read('public/css/features/channel.css')); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-label-')) });
    try {
        for (const width of [1280, 390]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: width === 390 ? 844 : 800 });
            await p.goto(base, { maxMs: 5000 });
            const withAi = await p.evaluate(`(() => {
                window.ovNumber = ovNumber;
                const stream = { id: 42, username: 'alex', display_name: 'Alex', viewer_count: 30, external_viewer_count: 5, ai_viewer_count: 12, total_viewer_count: 47,
                    viewer_places: { total: 47, places: [{ key: 'openvibe', name: 'OpenVibe', count: 30, url: null }, { key: 'ai', name: 'AI viewers', count: 12, url: null }, { key: 'twitch', name: 'Twitch', count: 5, url: null }] } };
                window.__co.setPlaces(stream);
                window.__co.setPresence({ last_session: null }, [stream]);
                document.getElementById('card').innerHTML = window.__co.livePill(stream);
                const rect = (id) => { const e = document.getElementById(id); const r = e.getBoundingClientRect(); return { w: r.width, h: r.height, left: r.left, right: r.right, hidden: e.hidden, display: getComputedStyle(e).display, visibility: getComputedStyle(e).visibility }; };
                const badge = document.getElementById('viewer-count-badge');
                const ai = document.getElementById('vc-ai');
                const pill = document.querySelector('.stream-card-live');
                return {
                    presence: document.getElementById('ch-presence-live').textContent,
                    presenceRect: rect('ch-presence-live'),
                    total: document.getElementById('vc-viewers').textContent,
                    aiText: ai.textContent, aiRect: rect('vc-ai'), aiHidden: ai.hidden,
                    badgeTitle: badge.title, badgeAria: badge.getAttribute('aria-label'),
                    badgeRect: rect('viewer-count-badge'),
                    pillText: pill ? pill.textContent : '', pillAria: pill ? pill.getAttribute('aria-label') : '', pillTitle: pill ? pill.title : '',
                    pillRect: pill ? { w: pill.getBoundingClientRect().width, h: pill.getBoundingClientRect().height } : null,
                    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                };
            })()`);
            assert.strictEqual(withAi.presence, '● Live now · 47 watching · 12 AI', `${width}: channel line reads the total with · 12 AI`);
            assert.ok(withAi.presenceRect.w > 0 && withAi.presenceRect.h > 0, `${width}: channel line visible`);
            assert.strictEqual(withAi.total, '47', `${width}: badge shows the total`);
            assert.strictEqual(withAi.aiText, '· 12 AI', `${width}: badge shows · 12 AI`);
            assert.strictEqual(withAi.aiHidden, false, `${width}: AI label is not hidden`);
            assert.ok(withAi.aiRect.w > 0 && withAi.aiRect.h > 0 && withAi.aiRect.display !== 'none' && withAi.aiRect.visibility === 'visible', `${width}: AI label visible in the badge`);
            assert.ok(withAi.badgeTitle.includes('includes 12 AI viewers'), `${width}: badge title says includes 12 AI viewers (${withAi.badgeTitle})`);
            assert.ok(/47 watching now · 12 AI/.test(withAi.badgeAria), `${width}: badge accessible label has the total and AI`);
            assert.ok(withAi.pillText.includes('47') && withAi.pillText.includes('· 12 AI'), `${width}: home card live pill shows the total and AI (${withAi.pillText})`);
            assert.strictEqual(withAi.pillAria, 'Live, 47 watching · 12 AI', `${width}: home card accessible words`);
            assert.ok(withAi.pillRect && withAi.pillRect.w > 0 && withAi.pillRect.h > 0, `${width}: home card live pill visible`);
            assert.strictEqual(withAi.overflow, false, `${width}: no horizontal overflow`);

            const noAi = await p.evaluate(`(() => {
                const stream = { id: 43, username: 'alex', viewer_count: 30, external_viewer_count: 5, ai_viewer_count: 0, total_viewer_count: 35,
                    viewer_places: { total: 35, places: [{ key: 'openvibe', name: 'OpenVibe', count: 30, url: null }, { key: 'twitch', name: 'Twitch', count: 5, url: null }] } };
                window.__co.setPlaces(stream);
                window.__co.setPresence({ last_session: null }, [stream]);
                document.getElementById('card').innerHTML = window.__co.livePill(stream);
                const ai = document.getElementById('vc-ai');
                return { presence: document.getElementById('ch-presence-live').textContent, aiHidden: ai.hidden, aiText: ai.textContent,
                    pillText: document.querySelector('.stream-card-live').textContent };
            })()`);
            assert.strictEqual(noAi.presence, '● Live now · 35 watching', `${width}: no AI label when none are running`);
            assert.strictEqual(noAi.aiHidden, true, `${width}: badge AI label hides with no AI`);
            assert.strictEqual(noAi.aiText, '', `${width}: no stale AI text`);
            assert.ok(noAi.pillText.includes('35') && !noAi.pillText.includes('AI'), `${width}: card has no AI suffix without AI`);
            await p.close();
        }
        console.log('ai-viewers-label-chrome: channel line, player badge and home card show the total with · 12 AI at 1280 and 390');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
