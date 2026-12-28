'use strict';
// The popout chat on a wide window shows the stream beside it (12-27, the owner: "improve styling on full width and make
// it more rich embedded and responsive sizing and good usage of space"). The real popout page in Chrome, with a live and
// then an ended stream: it shows from 1,000 px, a press plays and nothing plays before it, the button puts it away and
// that is remembered, a narrow window has neither the panel nor its button, and the settings open over the messages.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('popout-stage-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..', 'public');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const STREAM = { id: 41, title: 'Trade <b>loop</b>', started_at: new Date(Date.now() - 65000).toISOString(), viewer_count: 3, thumbnail_url: '/api/thumbnails/stream-41-1.jpg' };
const asked = [];
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = decodeURIComponent(u.pathname);
    const json = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (p === '/@Maticus/popout') { asked.push(p); res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<p id="player">player</p>'); }
    if (p.endsWith('/live')) return json({ channel: { user_id: 7, username: 'Maticus' }, streams: [STREAM] });
    if (p === '/api/streams/channel/Maticus') return json({ clipsOfStreams: [{ id: 5, title: 'A <i>clip</i>', duration_seconds: 65 }, { id: 6, title: 'Another' }], clipsOfTotal: 2 });
    if (p.startsWith('/api/thumbnails/')) { res.writeHead(200, { 'content-type': 'image/gif' }); return res.end(PIXEL); }
    const file = p.startsWith('/popout/') ? path.join(root, 'popout-chat.html') : p.startsWith('/shared/') ? path.join(shared, p.slice(8)) : path.join(root, p);
    if (p.startsWith('/api/') || !/^(\/popout\/|\/shared\/|\/js\/|\/css\/|\/data\/)/.test(p) || file.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
});
const FACTS = `(() => {
    const seen = (s) => { const n = document.querySelector(s); return !!(n && n.getClientRects().length); };
    const box = (s) => { const n = document.querySelector(s); if (!n || !n.getClientRects().length) return null; const r = n.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), b: Math.round(r.bottom) }; };
    return JSON.stringify({ stage: box('#pc-stage'), chat: box('#pc-msgs'), input: box('.pc-input-area'), button: seen('#pc-btn-stage'), pressed: document.getElementById('pc-btn-stage').getAttribute('aria-pressed'), play: seen('.ps-play'),
        frames: document.querySelectorAll('#pc-stage iframe').length, title: document.querySelector('.ps-title').textContent, bold: document.querySelectorAll('.ps-title b, .ps-clip-title i').length,
        facts: document.querySelector('.ps-facts').textContent, clips: [...document.querySelectorAll('.ps-clip-title')].map((n) => n.textContent), still: seen('.ps-still'), over: document.documentElement.scrollWidth - innerWidth });
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-popout-stage-'));
    const browser = await h.launch({ tmpDir: tmp });
    const base = `http://127.0.0.1:${server.address().port}`;
    const facts = async (p) => JSON.parse(await p.evaluate(FACTS));
    const until = (p, test, say) => h.eventually(async () => { const f = await facts(p); assert.ok(test(f), `${say}: ${JSON.stringify(f)}`); return f; }, { timeout: 15000, every: 60 });
    try {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 1400, height: 800 });
        await p.goto(`${base}/popout/Maticus`, { maxMs: 15000 });
        const f = await until(p, (x) => x.stage && x.clips.length === 2 && x.still, 'the stream stands beside the chat');
        assert.ok(f.chat.x + f.chat.w <= f.stage.x + 1 && f.input.x + f.input.w <= f.stage.x + 1, `messages and box on its left: ${JSON.stringify(f)}`);
        assert.ok(f.chat.w >= 500 && f.stage.w >= 380 && f.over <= 0, 'both have room');
        assert.deepStrictEqual([f.title, f.bold, f.clips], ['Trade <b>loop</b>', 0, ['A <i>clip</i>', 'Another']], 'titles are text');
        assert.match(f.facts, /^@Maticus · live for 1:\d\d · 3 watching$/);
        assert.deepStrictEqual([f.play, f.frames, asked.length], [true, 0, 0], 'nothing plays by itself');

        await p.evaluate("document.querySelector('.ps-play').click()");
        await until(p, (x) => x.frames === 1 && !x.play, 'a press plays it there');
        await h.eventually(async () => assert.deepStrictEqual(asked, ['/@Maticus/popout']), { timeout: 5000, every: 50 });

        // The settings open over the messages, not in a row of their own under the box.
        await p.evaluate("document.getElementById('pc-btn-settings').click()");
        await h.eventually(async () => {
            const s = JSON.parse(await p.evaluate("(() => { const n = document.querySelector('.pc-chat-col .chat-settings-panel'); if (!n || !n.getClientRects().length) return 'null'; const r = n.getBoundingClientRect(), i = document.querySelector('.pc-input-area').getBoundingClientRect(); return JSON.stringify({ top: r.top, input: i.top, right: r.right, stage: document.getElementById('pc-stage').getBoundingClientRect().left }); })()"));
            assert.ok(s && s.top < s.input && s.right <= s.stage + 1, `the settings are above the box, beside the stream: ${JSON.stringify(s)}`);
        }, { timeout: 5000, every: 60 });
        await p.evaluate("document.getElementById('pc-btn-settings').click()");

        // The stream ends: its player goes with it, the channel's clips stay.
        await p.evaluate("OvPopoutStage.update({ stream: null })");
        const ended = await until(p, (x) => x.frames === 0 && !x.play, 'the player goes when the stream ends');
        assert.deepStrictEqual([ended.title, ended.facts, ended.clips.length], ['Maticus', 'Not live right now', 2]);

        // Put away, and still away after a reload; the button brings it back.
        await p.evaluate("document.getElementById('pc-btn-stage').click()");
        await until(p, (x) => !x.stage && x.button && x.pressed === 'false', 'the button puts it away');
        await p.goto(`${base}/popout/Maticus`, { maxMs: 15000 });
        await until(p, (x) => !x.stage && x.button, 'remembered');
        await p.evaluate("document.getElementById('pc-btn-stage').click()");
        await until(p, (x) => x.stage && x.pressed === 'true', 'and back');

        // No room, or no channel: the chat alone, with no button that would do nothing.
        const small = await h.openPage(browser, context, { width: 400, height: 600 });
        await small.goto(`${base}/popout/Maticus`, { maxMs: 15000 });
        await h.eventually(async () => assert.strictEqual(await small.evaluate("document.getElementById('pc-title').textContent.includes('Trade')"), true), { timeout: 15000, every: 60 });
        const s = await facts(small);
        assert.deepStrictEqual([s.stage, s.button, s.over <= 0], [null, false, true], 'a narrow popout is the chat alone');
        const all = await h.openPage(browser, context, { width: 1400, height: 800 });
        await all.goto(`${base}/popout/global`, { maxMs: 15000 });
        await h.eventually(async () => assert.strictEqual(await all.evaluate("typeof OvPopoutStage"), 'object'), { timeout: 15000, every: 60 });
        const g = await facts(all);
        assert.deepStrictEqual([g.stage, g.button], [null, false], 'Global has no stream beside it');
        console.log('popout stage: beside the chat when there is room, plays on a press, put away and remembered, never a dead button');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
