'use strict';
// A line from Twitch, Kick, YouTube … in the stream room's chat, drawn by openvibe-shared's ov-relay-lines as OpenVibe.Chat
// draws it: what was paid stands out (the exact amount, a gifted sub, a membership's months), and a linked person shows as
// themselves (Chat's `line-person` frame and a history row's `line_person`); a rename reaches their older rows, an unlink
// gives the platform's name back. A staff member sees a line held because its linked writer is banned here. Real Chromium
// runs Live's chat.js on the channel page at 390 and 1280 px, with fake frames from a fake Chat.
//   node test/chat-relay-lines-chrome.test.js
// Until openvibe-shared ships ov-relay-lines (OpenVibe.Shared #1564), point OV_RELAY_LINES_DIR at that branch's files.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-relay-lines-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '../public');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const reg = JSON.parse(read('features.json'));
const feature = reg.features;
// Every surface that shares chat.js loads the shared piece: the pages' chat (and /broadcast's studio) through chatUI, the pop-out itself.
assert.ok(feature.chatUI.deps.includes('relayLines'), 'the chat UI loads ov-relay-lines');
assert.deepStrictEqual([feature.relayLines.js, feature.relayLines.css], [['/shared/ov-relay-lines.js'], ['/shared/ov-relay-lines.css']]);
const popout = read('popout-chat.html');
assert.ok(popout.includes('src="/shared/ov-relay-lines.js"') && popout.includes('href="/shared/ov-relay-lines.css"'), 'the pop-out loads ov-relay-lines');
assert.ok(popout.indexOf('src="/shared/ov-relay-lines.js"') < popout.indexOf('src="/js/chat.js"'), 'before chat.js');

function sharedFile(name) {
    const dir = process.env.OV_RELAY_LINES_DIR;
    if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
    let file = null;
    try { file = require('openvibe-shared/files').path(name); } catch { file = null; }
    return file && fs.existsSync(file) ? file : path.join(__dirname, '../node_modules/openvibe-shared', name);
}
assert.ok(fs.existsSync(sharedFile('ov-relay-lines.js')), 'openvibe-shared has ov-relay-lines.js (OpenVibe.Shared #1564: pin its release)');

const asset = (src) => src.endsWith('.css') ? `<link rel="stylesheet" href="${src}">` : `<script src="${src}"></script>`;
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const KAY = 'usr_0123456789ABCDEFGHJKMNPQRS', KIM = 'usr_0123456789ABCDEFGHJKMNPQRT';
const ACCOUNT = '0123456789abcdef0123';
const relay = (id, platform, name, message, extra) => ({ type: 'chat', id, stream_id: 9, channel_user_id: 7, username: `[${platform[0].toUpperCase()}${platform.slice(1)}] ${name}`,
    message, message_type: 'chat', source_platform: platform, role: 'external', timestamp: iso(NOW), ...extra });

const app = [
    "var currentUser = { id: 44, username: 'staffer', display_name: 'Staffer', role: 'admin' }, currentStreamData = null, dvrState = null;",
    "var ovDateText = (d, _x, opts) => d.toLocaleTimeString('en-US', opts);",
    "var ovImgW = (u) => u, OV_IMG_RETRY = '';",
    "var esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]);",
    "var api = async (p, opts) => { const r = await fetch('/api' + p, opts); if (!r.ok) throw new Error(p); return r.json(); };",
    "localStorage.setItem('openvibe_chat_settings', JSON.stringify({ showBadges:false }));",
].join('\n');
const page = (theme) => `<!doctype html><html lang="en" data-theme-mode="${theme}"><head><meta charset="utf-8">` +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<link rel="stylesheet" href="/css/style.css">' + [...feature.chatAiMark.css, ...feature.chatAiMark.js, ...feature.relayLines.css, ...feature.relayLines.js].map(asset).join('') +
    asset('/css/features/channel.css') + '<script src="/fixture-app.js"></script></head><body>' +
    '<section id="page-channel" class="page active ch-is-live">' + read('fragments/channel.html') + '</section>' +
    ['/css/chat-shared.css', '/js/chat-shared.js', '/js/chat-core.js', '/js/chat.js'].map(asset).join('') +
    "<script>chatSettings.showBadges = false; document.getElementById('ch-live-area').style.display = 'block';" +
    " document.getElementById('ch-offline-area').style.display = 'none'; initChat(9, 7);</script></body></html>";

const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://test').pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; frame-src 'none'");
    if (p === '/@fixtures') {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        return res.end(page(new URL(req.url, 'http://test').searchParams.get('theme') || 'dark'));
    }
    if (/\.(?:js|css)$/.test(p)) {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        if (p === '/fixture-app.js') return res.end(app);
        const file = p.startsWith('/shared/') ? sharedFile(path.basename(p)) : path.join(root, p.slice(1));
        return res.end(p !== '/js/app.js' && fs.existsSync(file) ? fs.readFileSync(file) : '');
    }
    // A Super Chat from the history, and a linked writer's row that already knows its person.
    if (p === '/api/chat/9/history') {
        return json(res, { channel: 'fixtures', messages: [
            { ...relay(490, 'youtube', 'yuki', 'history super chat', { timestamp: iso(NOW - 60e3) }), type: undefined,
                metadata: { paid: { kind: 'super_chat', amount_minor: 2500, currency: 'USD', tier: 4 } } },
            { ...relay(491, 'twitch', 'kim_tv', 'history linked line', { timestamp: iso(NOW - 50e3) }), type: undefined,
                line_person: { person: { subject: KIM, username: 'kim', display_name: 'Kim K', avatar_url: null }, as: { platform: 'twitch', name: 'kim_tv' } } },
        ] });
    }
    if (p === '/api/chat/global/history') return json(res, { messages: [] });
    return json(res, {});
});
let room = null;   // the stream room's socket: the test sends its frames one step at a time
const socket = new WebSocketServer({ server, path: '/ws/chat' });
socket.on('connection', (ws) => ws.on('message', (raw) => {
    const join = JSON.parse(String(raw));
    if (join.type === 'join' && Number(join.streamId) === 9) room = ws;
}));
const send = (frame) => room.send(JSON.stringify(frame));

async function waitFor(p, expr, what) {
    for (let i = 0; i < 100; i++) {
        if (await p.evaluate(expr)) return;
        await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out: ${what || expr}; page errors: ${JSON.stringify(p.state.errors)}`);
}
const row = (id) => `document.querySelector('#chat-messages .chat-msg[data-msg-id="${id}"]')`;
const rowRead = (id) => `(() => { const el = ${row(id)}; if (!el) return null; const chip = el.querySelector('.chat-text .ovln-chip'), note = el.querySelector('.chat-text .ovln-note');
    const link = el.querySelector('a.ovln-person'), name = el.querySelector('.chat-user');
    return { paid: el.classList.contains('ovln-paid'), step: [1, 2, 3].find((n) => el.classList.contains('ovln-paid--' + n)) || 0, chip: chip && chip.textContent, kind: chip && chip.title,
        note: note && note.textContent, edge: getComputedStyle(el).boxShadow, chipBg: chip && getComputedStyle(chip).backgroundColor,
        words: el.querySelector('.chat-text').textContent, person: link && link.querySelector('.ovln-name').textContent, href: link && link.getAttribute('href'),
        writesAs: link && link.dataset.writesAs, name: name && name.textContent.trim(), nameIsLink: !!(name && name.tagName === 'A'), username: name && name.dataset.username,
        colour: name && name.style.color, pic: (el.querySelector('img.chat-avatar') || {}).src || null, marks: el.querySelectorAll('.chat-relay-badge').length,
        held: (el.querySelector('.chat-held-bar span') || {}).textContent || null }; })()`;

let browser;
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-relay-lines-'));
    try {
        browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
        for (const [width, height, theme] of [[390, 880, 'dark'], [1280, 900, 'light']]) {
            room = null;
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height });
            await p.goto(`http://127.0.0.1:${server.address().port}/@fixtures?theme=${theme}`, { maxMs: 5000 });
            const at = `${width} px ${theme}`;
            await waitFor(p, `!!${row(491)}`, `${at}: the history`);
            for (let i = 0; i < 100 && !room; i++) await new Promise((r) => setTimeout(r, 40));
            assert.ok(room, `${at}: the room joined`);

            // History: a Super Chat's exact amount at the top step, and a row drawn as the person it already knows.
            let r = await p.evaluate(rowRead(490));
            assert.deepStrictEqual([r.paid, r.step, r.chip, r.kind, r.words], [true, 3, '$25.00', 'Super Chat', '$25.00history super chat'], `${at}: a history Super Chat`);
            assert.ok(/rgb\(255, 0, 0\)/.test(r.edge), `${at}: its edge in YouTube's colour (${r.edge})`);
            r = await p.evaluate(rowRead(491));
            assert.deepStrictEqual([r.person, r.href, r.writesAs, r.nameIsLink, r.username], ['Kim K', 'https://openvibe.network/@kim', 'Writes on Twitch as kim_tv', true, '[Twitch] kim_tv'], `${at}: a history row as its person`);

            // Live: bits, a gifted sub with a membership's months, a linked person.
            send(relay(501, 'twitch', 'bitsy', 'cheer500 go go', { metadata: { paid: { kind: 'bits', bits: 500 } } }));
            send(relay(502, 'twitch', 'giver', 'for the chat', { metadata: JSON.stringify({ gift: { count: 10, tier: 1 }, member_months: 14 }) }));
            send(relay(503, 'kick', 'kay', 'first from kick', { avatar_url: 'https://kick.example/k.png' }));
            send(relay(505, 'twitch', 'plain', 'just words', { metadata: { paid: { kind: 'tip', amount_minor: -5, currency: 'USD' } } }));
            await waitFor(p, `!!${row(505)}`, `${at}: the live lines`);
            r = await p.evaluate(rowRead(501));
            assert.deepStrictEqual([r.paid, r.step, r.chip, r.kind], [true, 1, '500 bits', 'Bits'], `${at}: bits`);
            const accent = await p.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()");
            assert.ok(accent && r.chipBg && !/rgba\(0, 0, 0, 0\)/.test(r.chipBg), `${at}: the chip is drawn in the theme's accent (${r.chipBg})`);
            r = await p.evaluate(rowRead(502));
            assert.deepStrictEqual([r.paid, r.chip, r.note], [false, null, 'gifted 10 subs · member for 14 months'], `${at}: a gifted sub is a quiet note`);
            r = await p.evaluate(rowRead(505));
            assert.deepStrictEqual([r.paid, r.chip, r.note], [false, null, null], `${at}: a shape the contract does not know stays a plain line`);

            const before = await p.evaluate(`${row(503)}.getBoundingClientRect().height`);
            send({ type: 'line-person', ids: [503], account: ACCOUNT, person: { subject: KAY, username: 'Kay', display_name: 'Kay K', avatar_url: 'https://openvibe.media/o/k.webp' }, as: { platform: 'kick', name: 'kay' } });
            await waitFor(p, `!!${row(503)}.querySelector('a.ovln-person')`, `${at}: the person arrives`);
            r = await p.evaluate(rowRead(503));
            assert.deepStrictEqual([r.person, r.href, r.writesAs, r.marks, r.username, r.pic], ['Kay K', 'https://openvibe.network/@kay', 'Writes on Kick as kay', 1, '[Kick] kay', 'https://openvibe.media/o/k.webp'], `${at}: a linked person`);
            assert.ok(r.colour, `${at}: the name keeps its colour`);
            assert.strictEqual(await p.evaluate(`${row(503)}.getBoundingClientRect().height`), before, `${at}: the line keeps its height`);
            // The name's menu is still the line's (its moderation and logs), with the person on it.
            const menu = await p.evaluate(`(() => { const a = ${row(503)}.querySelector('a.ovln-person'); const b = a.getBoundingClientRect();
                const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, clientX: b.left + 4, clientY: b.top + 4 }); a.dispatchEvent(ev);
                const m = document.querySelector('.chat-context-menu'); const out = m && { followed: !ev.defaultPrevented, name: m.querySelector('.ctx-name').textContent, meta: m.querySelector('.ctx-meta').textContent,
                    profile: (m.querySelector('a.ctx-btn') || {}).href, relay: !!m.querySelector('[onclick*="openRelayUserChatInsight"]') }; dismissContextMenu(); return out; })()`);
            assert.deepStrictEqual(menu, { followed: false, name: 'Kay K', meta: 'Writes on Kick as kay', profile: 'https://openvibe.network/@kay', relay: true }, `${at}: the linked name's menu`);
            if (width === 390) {
                await waitFor(p, `![...document.querySelectorAll('#chat-messages .chat-msg')].some((el) => el.getAnimations().length)`, `${at}: the rows have come in`);   // a row coming in stacks on its own
                const reach = await p.evaluate(`(() => { const a = ${row(503)}.querySelector('a.ovln-person'); const b = a.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2;
                    return [y - 20, y + 20].every((yy) => { const e = document.elementFromPoint(x, yy); return !!(e && e.closest('a.ovln-person') === a); }); })()`);
                assert.ok(reach, `${at}: a thumb finds the name 20 px above and below its middle`);
            }

            // A rename reaches their older row; an edit keeps a paid line's chip.
            send(relay(504, 'kick', 'kay', 'second from kick'));
            send({ type: 'line-person', ids: [504], account: ACCOUNT, person: { subject: KAY, username: 'Kay', display_name: 'Kay K', avatar_url: 'https://openvibe.media/o/k.webp' }, as: { platform: 'kick', name: 'kay' } });
            await waitFor(p, `!!${row(504)} && !!${row(504)}.querySelector('a.ovln-person')`, `${at}: the second line as the person`);
            send({ type: 'line-person', ids: [504], account: ACCOUNT, every: true, person: { subject: KAY, username: 'Kay', display_name: 'Kay Renamed', avatar_url: null }, as: { platform: 'kick', name: 'kay' } });
            await waitFor(p, `${row(503)}.querySelector('.ovln-name') && ${row(503)}.querySelector('.ovln-name').textContent === 'Kay Renamed'`, `${at}: the rename reaches the older row`);
            assert.strictEqual(await p.evaluate(`${row(504)}.querySelector('.ovln-name').textContent`), 'Kay Renamed');
            send({ type: 'chat_edited', id: 501, message: { message: 'cheer500 edited words', edited_at: iso(Date.now()) } });
            await waitFor(p, `${row(501)}.querySelector('.chat-text').textContent.includes('edited words')`, `${at}: the edit`);
            r = await p.evaluate(rowRead(501));
            assert.deepStrictEqual([r.paid, r.chip, r.words], [true, '500 bits', '500 bitscheer500 edited words'], `${at}: an edited paid line keeps its chip`);

            // The person unlinks: every line of theirs has the platform's name (and picture) back, and its own menu.
            send({ type: 'line-person', ids: [504], account: ACCOUNT, every: true, person: null, as: null });
            await waitFor(p, `!${row(503)}.querySelector('a.ovln-person') && !${row(504)}.querySelector('a.ovln-person')`, `${at}: the unlink`);
            r = await p.evaluate(rowRead(503));
            assert.deepStrictEqual([r.name, r.nameIsLink, r.username, r.pic, r.marks], ['kay', false, '[Kick] kay', 'https://kick.example/k.png', 1], `${at}: the platform's name is back`);
            assert.ok(await p.evaluate(`${row(503)}.querySelector('.chat-user').getAttribute('onclick') === 'showChatContextMenu(event)'`), `${at}: with its own menu`);

            // Held because its linked writer is banned here: quietly, for staff, as the other reasons.
            send({ ...relay(506, 'twitch', 'kim_tv', 'held line'), held: { why: 'banned' } });
            await waitFor(p, `!!${row(506)}`, `${at}: the held line`);
            r = await p.evaluate(rowRead(506));
            assert.strictEqual(r.held, 'Hidden from viewers: banned or timed out here', `${at}: the held reason`);
            assert.strictEqual(await p.evaluate("document.querySelectorAll('#chat-messages .chat-held-bar').length"), 1, `${at}: only the held line carries it`);

            const wide = await p.evaluate(`(() => { const list = document.getElementById('chat-messages'), lb = list.getBoundingClientRect();
                return { page: document.documentElement.scrollWidth > innerWidth, rows: [...list.querySelectorAll('.chat-msg')].filter((el) => el.getBoundingClientRect().right > lb.right + 1).length }; })()`);
            assert.deepStrictEqual(wide, { page: false, rows: 0 }, `${at}: no sideways scroll`);
            // Pictures on other hosts are outside this local page (its CSP refuses them), as are Network's terms.
            const errors = p.state.errors.filter((e) => !/openvibe\.network\/api\/v1\/terms|openvibe\.media|kick\.example|Refused to load the image/.test(`${e.text} ${e.url || ''}`));
            assert.deepStrictEqual(errors, [], `${at}: no page errors`);
            await p.close();
        }
        console.log('chat-relay-lines-chrome: at 390 dark and 1280 light, paid relay lines (history Super Chat, bits, edited) stand out, a gifted sub is a note, a linked person shows as themselves (history and frame), a rename reaches older rows, an unlink gives the platform name back, a banned writer\'s held line says so to staff');
    } finally {
        try { await browser?.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const ws of socket.clients) ws.terminate();
    socket.close();
    server.close();
});
