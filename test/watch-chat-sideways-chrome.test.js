'use strict';
/**
 * Watching a stream on a phone held sideways with its chat open, in a real Chrome (12-29, after the owner's "This interface
 * is terrible on mobile."): the chat lay over the right half of the picture, and its own rows (head, goals, two rows of
 * buttons) left the messages 53 of 321 px. The channel page's own markup (fragments/channel.html) and styles.
 */
const assert = require('assert'), fs = require('fs'), http = require('http'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('watch-chat-sideways-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..', 'public'), read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// Three goals, as app.js renders them (cgw-multi: the strip cycles).
const goal = (n) => `<div class="cgw-goal has-img"><div class="cgw-media"></div><div class="cgw-overlay"></div><div class="cgw-body"><div class="cgw-top"><span class="cgw-title">Goal ${n}</span><span class="cgw-amt">100 / 8,000</span><span class="cgw-pct">1%</span></div></div><div class="cgw-bar"><div class="cgw-fill" style="width:1%"></div></div></div>`;
const PAGE = `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body class="on-channel on-channel-live mobile-chat-visible">
<template id="t">${read('fragments/channel.html')}</template>
<section id="page-channel" class="page active ch-is-live"><div class="stream-layout"><div class="stream-main"></div></div></section>
<script>
const t = document.getElementById('t').content, layout = document.querySelector('.stream-layout'), chat = t.querySelector('#chat-sidebar');
layout.firstElementChild.append(t.querySelector('#video-container')); layout.append(chat);
chat.classList.add('mobile-chat-open');
const g = chat.querySelector('#ch-goal-widget'); g.style.display = ''; g.classList.add('cgw-multi');
g.innerHTML = '<div class="cgw-viewport"><div class="cgw-track cgw-track-cycle">${goal(1)}${goal(2)}${goal(3)}</div></div><button class="cgw-more"></button>';
chat.querySelector('#chat-messages').innerHTML = Array.from({ length: 40 }, (_, i) => '<div class="chat-msg">line ' + i + '</div>').join('');
</script></body></html>`;
const READ = `(() => { const r = (s) => { const e = document.querySelector(s); if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
    const x = r('.mobile-chat-close'), top = x && document.elementFromPoint((x.l + x.r) / 2, (x.t + x.b) / 2);
    return { vw: innerWidth, vh: innerHeight, picture: r('#video-container'), chat: r('#chat-sidebar'), goal: r('#ch-goal-widget'), messages: r('#chat-messages'), input: r('#chat-sidebar .chat-input-area'), tools: r('#chat-sidebar .chat-tools-row'), close: x, closeHit: !!(top && top.closest('.mobile-chat-close')) }; })()`;

(async () => {
    const server = http.createServer((q, s) => {
        const f = path.join(root, path.normalize(q.url.split('?')[0]));
        if (q.url === '/') { s.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return s.end(PAGE); }
        if (!f.startsWith(root) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { s.writeHead(404); return s.end(); }
        s.writeHead(200, { 'content-type': f.endsWith('.css') ? 'text/css' : 'application/octet-stream' });
        return s.end(fs.readFileSync(f));
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-watch-side-'));
    const browser = await h.launch({ tmpDir });
    try {
        const page = await h.openPage(browser, await browser.newContext(), { width: 412, height: 760 });
        const at = async (width, height, before = '') => {
            await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
            await page.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
            await page.evaluate(`(async () => { ${before}; await Promise.allSettled(document.getAnimations().filter((a) => a.effect.getComputedTiming().iterations !== Infinity).map((a) => a.finished)); })()`);
            return page.evaluate(READ);
        };
        for (const [w, hgt] of [[878, 321], [740, 300], [844, 390]]) {
            const v = await at(w, hgt), key = `${w}x${hgt} ${JSON.stringify(v)}`;
            assert.deepStrictEqual([v.chat.t, v.chat.b, v.chat.r, v.picture.l, v.picture.t, v.picture.b], [0, v.vh, v.vw, 0, 0, v.vh], `both have the whole height: ${key}`);
            assert.ok(Math.abs(v.picture.r - v.chat.l) <= 1, `the picture ends where the chat begins: ${key}`);
            assert.ok(v.messages.h >= v.vh * 0.5, `the messages have half of the height or more: ${key}`);
            assert.ok(v.goal && v.goal.h <= 32 && v.goal.b <= v.messages.t + 1, `one slim goal over them: ${key}`);
            assert.ok(v.input && v.input.b <= v.vh && !v.tools, `the box to write in under them, nothing else: ${key}`);
            assert.ok(v.closeHit && v.close.w >= 44 && v.close.h >= 40, `the close button takes a thumb: ${key}`);
        }
        const shut = await at(878, 321, `document.body.classList.remove('mobile-chat-visible'); document.getElementById('chat-sidebar').classList.remove('mobile-chat-open')`);
        assert.strictEqual(shut.picture.w, shut.vw, 'the chat shut: the picture has the screen');
        const wide = await at(878, 321, `document.getElementById('page-channel').style.setProperty('--chat-ow', '300px')`);
        assert.deepStrictEqual([wide.chat.w, wide.picture.w], [300, 578], 'a width dragged for the chat moves the picture\'s edge with it');
        const up = await at(412, 760);
        assert.ok(up.tools && up.goal.h > 32 && up.picture.w === up.vw, `upright nothing changes: ${JSON.stringify(up)}`);
        await page.close();
    } finally {
        await browser.close(); server.close(); fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    console.log('watch chat sideways: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
