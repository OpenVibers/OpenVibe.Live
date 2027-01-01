'use strict';
// Watching a live channel, there is always a chat to read and a way back to it. A viewer of @alex on a phone (2026-12-22)
// had the video, a round "Hide" and nothing else: no chat, no box, no tabs, no scrolling. One tap on the sheet's Robot tab
// while the picture was sideways is kept for the channel; the next upright picture hid the chat for a robot panel that has no
// place there, and the tabs too. It had been "fixed" on 12-14 for another cause (a mask over the video) by tests that read
// the stylesheet's text. This one looks: the channel page's own markup, app-channel.js's own function that sets the page's
// state, and the real styles in Chrome, through every place the robot's controls can be × every tab × the picture upright
// or sideways × the phone upright, on its side, and a desktop × the chat open or hidden.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('watch-sheet-never-empty-chrome: skipped (no Chrome)');
    process.exit(0);
}
const pageClasses = (/\n {4}function pageClasses\(mode\) \{\n[\s\S]*?\n {4}\}\n/.exec(read('public/js/app-channel.js')) || [])[0];
assert.ok(pageClasses, "app-channel.js's pageClasses(mode) sets the page's state");
const fragment = read('public/fragments/channel.html').replace(/<script[\s\S]*?<\/script>/g, '');

const html = `<!doctype html><html class="ov-has-appbar on-channel-live"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/public/css/style.css"><link rel="stylesheet" href="/public/css/features/channel.css"></head>
<body class="on-channel on-channel-live on-channel-live-chat"><section id="page-channel" class="page active ch-is-live ch-data ch-ready">${fragment}</section>
<script>
const pageEl = document.getElementById('page-channel'), tabs = document.getElementById('ch-bot-tabs'), _applyBotEmbed = { tab: null };
const side = document.querySelector('#ch-live-area .chat-sidebar'), layout = document.querySelector('#ch-live-area .stream-layout'), box = document.getElementById('video-container');
document.getElementById('ch-live-area').style.display = ''; document.getElementById('ch-offline-area').style.display = 'none';
document.getElementById('ch-bot-section').hidden = false;
document.getElementById('ch-bot-container').hidden = false;
side.querySelector('.chat-messages').innerHTML = Array.from({ length: 30 }, (_, i) => '<div class="chat-msg"><span class="chat-badge chat-badge-admin" data-tip="Admin"><i></i></span> viewer ' + i + ': hello</div>').join('');
const goals = document.getElementById('ch-goal-widget'); goals.style.display = ''; goals.className = 'ch-goal-widget cgw-multi';
goals.innerHTML = '<div class="cgw-viewport"><div class="cgw-track cgw-track-cycle"><div class="cgw-goal" style="height:28px">Goal one</div><div class="cgw-goal" style="height:28px">Goal two</div></div></div><button class="cgw-more"></button>';
function mountActivity() { if (side.querySelector(':scope > .ch-bot-activity')) return; const b = document.createElement('div'); b.className = 'ch-bot-activity'; b.innerHTML = '<iframe></iframe>'; side.querySelector('.chat-header').after(b); }
function moveInk() {}
function keysPlace() {}   // the stage keys' strip, its neighbour there (bot-stage-keys-chrome checks it): it hides no pane
${pageClasses}
const seen = (e, min) => { if (!e) return false; const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width >= 40 && r.height >= min && r.bottom <= innerHeight + 1 && r.top >= 0 && r.left >= -1 && r.right <= innerWidth + 1 && s.visibility !== 'hidden' && Number(s.opacity) > .5; };
window.look = (mode, tab, upright, hidden, sheet) => {
    _applyBotEmbed.tab = tab; pageClasses(mode);
    layout.classList.toggle('has-vertical-video', upright); box.classList.toggle('is-vertical', upright); box.classList.toggle('is-tall', upright);
    box.style.setProperty('--video-ar', upright ? '0.5625' : '1.7778');
    pageEl.classList.toggle('chat-collapsed', hidden); document.body.classList.toggle('on-channel-live-chat', !hidden);
    document.getElementById('ch-chat-reopen').hidden = !hidden;
    side.classList.toggle('mobile-chat-open', sheet); document.body.classList.toggle('mobile-chat-visible', sheet);
    document.getAnimations().forEach((a) => { try { a.finish(); } catch { a.cancel(); } });
    const over = upright && innerWidth < innerHeight ? [side, ...side.querySelectorAll('*')].flatMap((e) => [null, '::before', '::after'].map((p) => [e, getComputedStyle(e, p), p])).filter(([, s, p]) => (!p || s.content !== 'none') && ((s.backdropFilter && s.backdropFilter !== 'none') || (s.maskImage && s.maskImage !== 'none'))).map(([e, , p]) => (e.className || e.tagName) + (p || '')) : [];
    return { chat: seen(side.querySelector('.chat-messages'), 60), box: seen(side.querySelector('.chat-input-area'), 40), tabs: [...tabs.querySelectorAll('button')].every((b) => seen(b, 30) && b.contains(document.elementFromPoint(b.getBoundingClientRect().left + 20, b.getBoundingClientRect().top + 15))),
        robot: seen(document.getElementById('ch-bot-section'), 60), activity: seen(side.querySelector(':scope > .ch-bot-activity'), 60),
        reopen: seen(document.getElementById('ch-chat-reopen'), 40), scrolls: document.documentElement.scrollHeight > innerHeight + 40 && getComputedStyle(document.body).overflowY !== 'hidden', over: [...new Set(over)] };
};
</script></body></html>`;
const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const file = url.startsWith('/public/') ? path.join(root, path.normalize(url)) : null;
    if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': url.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(file)); }
    if (url !== '/') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(html);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-watch-sheet-'));
    const browser = await h.launch({ tmpDir: tmp });
    const wrong = []; let looked = 0;
    try {
        const context = await browser.newContext();
        const screens = [['a phone upright', 390, 780], ['a small phone upright', 360, 640], ['a phone on its side', 844, 390], ['a desktop', 1280, 800]];
        for (const [screen, width, height] of screens) {
            const p = await h.openPage(browser, context, { width, height });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
            const phone = width < height, onSide = screen === 'a phone on its side';
            for (const mode of [null, 'panel', 'controllers', 'compact', 'overlay', 'window', 'hidden']) for (const tab of [null, 'chat', 'robot', 'activity']) for (const upright of [true, false]) for (const hidden of phone ? [false, true] : [false]) {
                const s = JSON.parse(await p.evaluate(`JSON.stringify(look(${JSON.stringify(mode)}, ${JSON.stringify(tab)}, ${upright}, ${hidden}, ${onSide}))`));
                looked += 1;
                const say = (what) => wrong.push(`${screen}, the picture ${upright ? 'upright' : 'sideways'}, robot controls ${mode}, tab ${tab}, chat ${hidden ? 'hidden' : 'open'}: ${what} ${JSON.stringify(s)}`);
                if (hidden) { if (!s.reopen) say('no button to bring the chat back'); if (!s.scrolls) say('the page does not scroll to About, Videos and Clips'); continue; }
                const chat = s.chat && s.box, pane = (s.robot || s.activity) && s.tabs;
                if (!chat && !pane) say('neither the chat nor a tab\'s pane with its tabs');
                if (upright && phone && !chat) say('an upright picture always has its chat');
                if (s.over.length) say('a blur or a mask over the playing picture');
            }
            await p.close();
        }
        assert.deepStrictEqual(wrong.slice(0, 6), [], `${wrong.length} of ${looked} states leave a viewer stuck`);
        console.log(`watch-sheet-never-empty-chrome: in all ${looked} states a viewer has the chat, or a tab's pane with the tabs to go back, or (hidden) the button that brings it back and a page that scrolls; no blur or mask over an upright picture`);
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
