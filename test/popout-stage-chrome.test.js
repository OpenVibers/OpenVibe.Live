'use strict';
// The stream beside the popout chat (public/js/popout-stage.js, 12-27). The real popout page in Chrome over a fake
// channel that is live: on a wide window the panel shows the stream's still, its words and its clips, a press plays it
// there, the header's button puts it away and brings it back, the settings panel opens at the top of the chat column
// (not under the message box), and a narrow window or the global chat shows no button at all (a button that does
// nothing was left on screen: its display beat the [hidden] attribute).
//   OV_SHOTS=<folder> also writes the pictures.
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
let clipsAnswer = null;   // what the clips' address says instead
const STREAM = { id: 42, title: 'Building <b>the</b> thing', thumbnail_url: '/api/thumbnails/42.gif', started_at: new Date(Date.now() - 65 * 60000).toISOString(), viewer_count: 5, username: 'Maticus', managed_stream_id: 3, managed_stream_slug: 'den' };
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const json = (res, body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const asked = [];
let clipsDown = true;   // the first ask for the clips fails: they are asked for again with the next live check
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    asked.push(p + url.search);
    if (p === '/api/streams/channel/Maticus/live') return json(res, { channel: { user_id: 7, username: 'Maticus' }, streams: [STREAM] });
    if (p === '/api/streams/channel/Maticus' && clipsDown) { clipsDown = false; res.writeHead(502); return res.end(); }
    if (p === '/api/streams/channel/Maticus' && clipsAnswer) return json(res, { channel: { user_id: 7, username: 'Maticus' }, ...clipsAnswer });
    if (p === '/api/streams/channel/Maticus') return json(res, { channel: { user_id: 7, username: 'Maticus' }, clipsOfStreams: [{ id: 9, title: 'A clip <i>of</i> it', duration_seconds: 65, thumbnail_url: '' }] });
    if (p === '/api/thumbnails/42.gif') { res.writeHead(200, { 'content-type': 'image/gif' }); return res.end(GIF); }
    if (p === '/@Maticus/popout') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>player</title>'); }
    const file = p.startsWith('/popout/') ? path.join(root, 'popout-chat.html') : p.startsWith('/shared/') ? path.join(shared, p.slice(8)) : path.join(root, p);
    if (p.startsWith('/api/') || !/^(\/popout\/|\/shared\/|\/js\/|\/css\/|\/data\/)/.test(p) || file.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
});
const FACTS = `(() => {
    const box = (s) => { const n = document.querySelector(s); if (!n || !n.offsetWidth) return null; const r = n.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    const b = document.getElementById('pc-btn-stage');
    return JSON.stringify({ button: box('#pc-btn-stage'), pressed: b.getAttribute('aria-pressed'), hiddenAttr: b.hidden, stage: box('#pc-stage'), col: box('.pc-chat-col'), msgs: box('#pc-msgs'),
        input: box('.pc-input-area'), panel: box('.chat-settings-panel'), title: document.querySelector('.ps-title')?.textContent, facts: document.querySelector('.ps-facts')?.textContent,
        still: document.querySelector('.ps-still')?.getAttribute('src'), stillShown: !!box('.ps-still'), play: box('.ps-play'), frame: document.querySelector('.ps-frame')?.getAttribute('src') || null,
        clips: [...document.querySelectorAll('.ps-clip')].map((a) => ({ title: a.querySelector('.ps-clip-title').textContent, len: a.querySelector('.ps-clip-len')?.textContent, href: a.getAttribute('href') })),
        open: document.querySelector('.ps-open')?.getAttribute('href'), wide: document.documentElement.scrollWidth });
})()`;
const frames = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-popout-stage-'));
    const browser = await h.launch({ tmpDir: tmp });
    const base = `http://127.0.0.1:${server.address().port}`;
    const open = async (where, width, height) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        await p.goto(`${base}${where}`, { maxMs: 15000 });
        await h.eventually(async () => assert.ok(await p.evaluate(`!!window.OvPopoutStage && typeof toggleChatSettings === 'function'`)), { timeout: 15000, every: 50 });
        const facts = async () => { await p.evaluate(frames); return JSON.parse(await p.evaluate(FACTS)); };
        const press = async (s) => { await p.evaluate(`document.querySelector(${JSON.stringify(s)}).click()`); return facts(); };
        const shot = async (name) => { if (!process.env.OV_SHOTS) return; const r = await p.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(r.data, 'base64')); };
        return { p, facts, press, shot };
    };
    try {
        // A wide channel popout while the channel is live: the live check hands the stream to OvPopoutStage.update.
        const w = await open('/popout/Maticus', 1400, 800);
        await h.eventually(async () => assert.strictEqual(clipsDown, false, 'the clips were asked for'), { timeout: 15000, every: 50 });
        await h.eventually(async () => { await w.p.evaluate('OvPopoutStage.update({})'); assert.strictEqual((await w.facts()).clips.length, 1, 'asked again after a failure'); }, { timeout: 5000, every: 200 });
        await h.eventually(async () => assert.strictEqual((await w.facts()).clips.length, 1, 'the clips arrived'), { timeout: 15000, every: 50 });
        let f = await w.facts();
        assert.ok(f.button, 'the button is there when the stream fits beside the chat');
        assert.strictEqual(f.pressed, 'true');
        assert.ok(f.stage, 'the stream shows by itself on a wide window');
        assert.strictEqual(f.title, STREAM.title, 'the title is text, never markup');
        assert.match(f.facts, /^@Maticus · live for 1:0\d:\d\d · 5 watching$/);
        assert.strictEqual(f.still, STREAM.thumbnail_url);
        await h.eventually(async () => assert.ok((await w.facts()).stillShown, 'the still is drawn'), { timeout: 5000, every: 50 });
        assert.deepStrictEqual(f.clips, [{ title: 'A clip <i>of</i> it', len: '1:05', href: 'https://openvibe.video/c/9' }], 'a clip opens on OpenVibe.Video');
        assert.strictEqual(f.open, '/@Maticus/den');
        assert.ok(asked.includes('/api/streams/channel/Maticus?clipsOfLimit=4&clipsOfOffset=0'), 'the clips are asked for once the panel shows');
        // Where things are: messages and the box under them on the left, the stream on the right of both.
        assert.ok(f.stage.x >= f.msgs.x + f.msgs.w - 1 && f.stage.x + f.stage.w <= f.col.x + f.col.w + 1, 'the stream is right of the messages');
        assert.ok(f.input.y >= f.msgs.y + f.msgs.h - 1 && f.input.x === f.msgs.x, 'the message box is under the messages');
        assert.ok(f.stage.y === f.col.y && f.stage.h === f.col.h, 'the stream is as tall as the column');
        assert.strictEqual(f.wide, 1400, 'nothing sideways');
        await w.shot('wide-live');

        // Another account at this browser: the clips go at once and are asked for again.
        const before = asked.filter((x) => x.includes('clipsOfLimit')).length;
        assert.strictEqual(await w.p.evaluate(`window.dispatchEvent(new CustomEvent('openvibe-auth-changed')); document.querySelectorAll('.ps-clip').length`), 0, 'nothing of the person before stays');
        await h.eventually(async () => assert.strictEqual((await w.facts()).clips.length, 1, 'the list of who is here now'), { timeout: 5000, every: 50 });
        assert.ok(asked.filter((x) => x.includes('clipsOfLimit')).length > before, 'asked again');
        assert.strictEqual(await w.p.evaluate(`window.dispatchEvent(new StorageEvent('storage', { key: 'ov_live_session_epoch', newValue: 'x' })); document.querySelectorAll('.ps-clip').length`), 0, 'signed out in another window: gone here too');
        await h.eventually(async () => assert.strictEqual((await w.facts()).clips.length, 1, 'and asked for again'), { timeout: 5000, every: 50 });
        // An 18+ clip's picture is covered, whatever the stream is; an ordinary one's is clear. An answer without the recordings service is asked again.
        const clipBlur = () => w.p.evaluate(`[...document.querySelectorAll('.ps-clip-pic > *')].map((n) => getComputedStyle(n).filter)`);
        assert.ok((await clipBlur()).every((f) => f === 'none'));
        clipsAnswer = { clipsOfStreams: [], clipsOfFailed: true };
        await w.p.evaluate(`window.dispatchEvent(new CustomEvent('openvibe-auth-changed'))`);
        await h.eventually(async () => assert.strictEqual((await w.facts()).clips.length, 0), { timeout: 5000, every: 50 });
        clipsAnswer = { clipsOfStreams: [{ id: 9, title: 'A clip', duration_seconds: 65, thumbnail_url: '', content_labels: { labels: ['18+'] }, is_nsfw: 1 }] };
        await h.eventually(async () => { await w.p.evaluate(`OvPopoutStage.update({})`); assert.strictEqual((await w.facts()).clips.length, 1, 'asked again'); }, { timeout: 5000, every: 100 });
        assert.ok((await clipBlur()).every((f) => /blur\(24px\)/.test(f)), 'an 18+ clip is covered');
        // With pictures: an ordinary clip under an 18+ stream is clear, and whoever cut an 18+ one sees it.
        const PIC = 'https://openvibe.media/pic.png';
        clipsAnswer = { clipsOfStreams: [{ id: 9, title: 'Ordinary', thumbnail_url: PIC }, { id: 10, title: 'Mine', thumbnail_url: PIC, is_nsfw: 1, clip_creator_username: 'Ann' }, { id: 11, title: 'Theirs', thumbnail_url: PIC, is_nsfw: 1, clip_creator_username: 'Bob' }] };
        await w.p.evaluate(`currentUser = { id: 3, username: 'ann' }; OvPopoutStage.update({ stream: ${JSON.stringify({ ...STREAM, is_nsfw: 1 })} }); window.dispatchEvent(new CustomEvent('openvibe-auth-changed'))`);
        const pics = () => w.p.evaluate(`JSON.stringify([...document.querySelectorAll('.ps-clip')].map((n) => { const pic = n.querySelector('.ps-clip-pic'); if (!pic.querySelector('img')) pic.prepend(document.createElement('img')); return getComputedStyle(pic.querySelector('img')).filter; }))`);
        await h.eventually(async () => assert.strictEqual((await w.facts()).clips.length, 3), { timeout: 5000, every: 50 });
        const [plain, own, other] = JSON.parse(await pics());
        assert.ok(plain === 'none' && own === 'none' && /blur\(24px\)/.test(other), JSON.stringify([plain, own, other]));
        // Another tab renewed the sign-in and the clips came before the server had said who is here: once it has, their own is clear again.
        const late = await w.p.evaluate(`(async () => { const f = window.fetch; let say; window.fetch = (u, o) => String(u) === '/api/auth/me' ? new Promise((ok) => { say = () => ok(new Response(JSON.stringify({ user: { id: 3 } }), { status: 200 })); }) : f(u, o);
            window.dispatchEvent(new StorageEvent('storage', { key: 'token', newValue: 'n' }));
            for (let i = 0; i < 100 && document.querySelectorAll('.ps-clip').length < 3; i++) await new Promise((ok) => setTimeout(ok, 50));
            const mine = () => document.querySelectorAll('.ps-clip')[1].hasAttribute('data-ov-labels'), before = mine();
            say(); await new Promise((ok) => setTimeout(ok, 80)); window.fetch = f; return JSON.stringify([before, mine()]); })()`);
        assert.deepStrictEqual(JSON.parse(late), [true, false], 'covered while nobody knows, clear once it is known');
        await w.p.evaluate(`currentUser = null; OvPopoutStage.update({ stream: ${JSON.stringify(STREAM)} })`);
        clipsAnswer = null;
        await w.p.evaluate(`window.dispatchEvent(new CustomEvent('openvibe-auth-changed'))`);
        // An 18+ stream's still is blurred until this browser confirmed; an ordinary one is clear.
        const blur = () => w.p.evaluate(`getComputedStyle(document.querySelector('.ps-still')).filter`);
        assert.strictEqual(await blur(), 'none');
        await w.p.evaluate(`OvPopoutStage.update({ stream: ${JSON.stringify({ ...STREAM, is_nsfw: 1 })} })`);
        assert.match(await blur(), /blur\(24px\)/, 'an 18+ still is not shown before it was confirmed');
        assert.strictEqual(await w.p.evaluate(`getComputedStyle(document.querySelector('.ps-play')).filter`), 'none', 'the button over it stays clear');
        await w.p.evaluate(`OvPopoutStage.update({ mature: true, stream: ${JSON.stringify(STREAM)} })`);
        assert.match(await blur(), /blur\(24px\)/, 'a channel marked mature while the stream runs');
        await w.p.evaluate(`OvPopoutStage.update({ mature: false })`);
        // The streamer sees their own 18+ still; the next person at this browser does not.
        await w.p.evaluate(`currentUser = { id: 7, username: 'Maticus' }; window.dispatchEvent(new CustomEvent('openvibe-auth-changed')); OvPopoutStage.update({ stream: ${JSON.stringify({ ...STREAM, is_nsfw: 1 })} })`);
        assert.strictEqual(await blur(), 'none', 'the streamer\'s own');
        await w.p.evaluate(`window.dispatchEvent(new StorageEvent('storage', { key: 'ov_live_session_epoch', newValue: 'y' }))`);
        assert.match(await blur(), /blur\(24px\)/, 'signed out in another window: covered here too');
        // Another tab only renewed the sign-in: the server names the same person, and their own still is clear again. Somebody else: covered.
        const renewed = (id) => w.p.evaluate(`(async () => { const f = window.fetch; window.fetch = (u, o) => String(u) === '/api/auth/me' ? Promise.resolve(new Response(JSON.stringify({ user: { id: ${id} } }), { status: 200 })) : f(u, o);
            window.dispatchEvent(new StorageEvent('storage', { key: 'token', newValue: 'z' })); await new Promise((ok) => setTimeout(ok, 60)); window.fetch = f; return getComputedStyle(document.querySelector('.ps-still')).filter; })()`);
        assert.strictEqual(await renewed(7), 'none', 'the same person');
        assert.match(await renewed(8), /blur\(24px\)/, 'another person');
        await w.p.evaluate(`window.dispatchEvent(new CustomEvent('openvibe-auth-changed'))`);
        assert.strictEqual(await blur(), 'none', 'known again');
        await w.p.evaluate(`currentUser = null; window.dispatchEvent(new CustomEvent('openvibe-auth-changed'))`);
        assert.match(await blur(), /blur\(24px\)/, 'signed out: covered again at once');
        await w.p.evaluate(`OvPopoutStage.update({ stream: ${JSON.stringify(STREAM)} })`);
        // A press plays it there; the stream ending takes the player away.
        f = await w.press('.ps-play');
        assert.strictEqual(f.frame, '/@Maticus/den/popout', 'the picture-only player of this stream, not of the first one that is live');
        assert.strictEqual(f.play, null, 'no play button over a playing stream');
        await w.p.evaluate(`OvPopoutStage.update({ stream: null })`);
        f = await w.facts();
        assert.strictEqual(f.frame, null, 'the player went with the stream');
        assert.strictEqual(f.facts, 'Not live right now');
        assert.strictEqual(f.title, 'Maticus');
        assert.ok(f.stage && f.button, 'the panel stays for the clips');
        await w.p.evaluate(`OvPopoutStage.update({ stream: ${JSON.stringify(STREAM)} })`);

        // The settings panel opens at the top of the chat column, above the messages, not under the message box.
        f = await w.press('#pc-btn-settings');
        assert.ok(f.panel, 'the settings panel is open');
        assert.strictEqual(f.panel.y, f.col.y, 'at the top of the column');
        assert.strictEqual(f.panel.x, f.msgs.x, 'over the messages\' column');
        assert.ok(f.panel.y + f.panel.h <= f.msgs.y + 1, `the messages start under it: ${f.panel.y + f.panel.h} / ${f.msgs.y}`);
        assert.ok(f.input.y + f.input.h <= f.col.y + f.col.h + 1, 'the message box stays in the window');
        assert.ok(f.stage.y === f.col.y && f.stage.h === f.col.h, 'the stream keeps the whole height');
        await w.shot('wide-settings');
        f = await w.press('#pc-btn-settings');
        assert.strictEqual(f.panel, null);

        // The header's button puts it away and brings it back, and this browser remembers.
        f = await w.press('#pc-btn-stage');
        assert.strictEqual(f.stage, null, 'put away');
        assert.ok(f.button, 'the button stays to bring it back');
        assert.strictEqual(f.pressed, 'false');
        assert.strictEqual(f.msgs.w, f.col.w, 'the chat has the whole column');
        assert.strictEqual(await w.p.evaluate(`localStorage.getItem('openvibe_popout_stage')`), 'off');
        f = await w.press('#pc-btn-stage');
        assert.ok(f.stage && f.pressed === 'true');
        assert.strictEqual(await w.p.evaluate(`localStorage.getItem('openvibe_popout_stage')`), 'on');

        // Less room than 1,000 px: no stream and no button (ResizeObserver lays it out again).
        await w.p.evaluate(`document.querySelector('.pc-chat-col').style.maxWidth = '900px'`);
        f = await w.facts();
        assert.strictEqual(f.stage, null, 'no stream in a narrow column');
        assert.ok(f.hiddenAttr, 'the button is put away');
        assert.strictEqual(f.button, null, 'and not on screen');
        await w.p.evaluate(`document.querySelector('.pc-chat-col').style.maxWidth = ''`);
        f = await w.facts();
        assert.ok(f.stage && f.button, 'back with the room');

        // The default channel popout (400 × 600, chat.js) and the global chat: no button that does nothing.
        const narrow = await open('/popout/Maticus', 400, 600);
        await h.eventually(async () => assert.strictEqual((await narrow.facts()).title, STREAM.title, 'the live check reached the panel'), { timeout: 15000, every: 50 });
        f = await narrow.facts();
        assert.ok(f.hiddenAttr);
        assert.strictEqual(f.button, null, 'no stream button in the default popout');
        assert.strictEqual(f.stage, null);
        await narrow.shot('narrow');
        const global = await open('/popout/global', 1400, 800);
        f = await global.facts();
        assert.ok(f.hiddenAttr);
        assert.strictEqual(f.button, null, 'no stream button in the global chat');
        assert.strictEqual(f.stage, null);
        console.log('popout-stage-chrome: shows the stream, plays it, puts it away, keeps settings on top, and hides its button where it cannot show');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
