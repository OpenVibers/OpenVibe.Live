'use strict';
// The popout chat that reads easily (the owner, 2026-12-28: "the way the popout chat displays messages is confusing").
// The real popout page in Chrome against a fake Chat (history + socket):
//  - three connection changes (dropped, offline, back) give one line, at the end, never between messages, gone 4 s
//    after all is well; no "Connected to chat", no "Chatting as" among the messages: the box to write in names you;
//  - a switch to the stream's new number and the studio's "back after 44 s" are one divider, "Stream restarted, 44 s",
//    at most 24 px tall;
//  - "Also live" names only another live stream of the channel, never the one the popout is in;
//  - the lines of one person within 3 minutes stand together (picture and name once), a wrapped line stays right of
//    the name's start, there is more air between two people than within one, at 390 and 1080 px;
//  - a RobotStreamer line's badge says so ("from RobotStreamer");
//  - the next lines of one person in the global feed say no stream, voice or game badge again, a name with particles too;
//  - a history redraw keeps a divider only this page drew unless the history has one of its kind at about that time,
//    and a restart while the history is on its way is one line, not the live one put back beside the history's.
//   OV_SHOTS=<folder> also writes the pictures (dark and light).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('popout-chat-rows-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..', 'public');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };

const T0 = Date.UTC(2026, 11, 28, 16, 20);
const at = (sec) => new Date(T0 + sec * 1000).toISOString().replace('T', ' ').slice(0, 19);
const LONG = 'this is a long line that has to wrap at least once in the popout so you can see where it goes back to on the next line of text';
const person = { alex: { user_id: 51, username: 'alex', display_name: 'Alex' }, quinn: { user_id: 52, username: 'quinn', display_name: 'Quinn' } };
const line = (id, who, sec, message, extra = {}) => ({ type: 'chat', id, ...person[who], message, timestamp: at(sec), stream_id: 100, channel_user_id: 7, ...extra });
const first = () => [
    line(1, 'alex', 0, 'hello all'),
    line(2, 'alex', 30, LONG),
    line(3, 'alex', 90, 'third line'),
    line(4, 'quinn', 100, 'hi alex', { hatFX: { hatChar: '\u{1F9E2}' } }),
    line(5, 'quinn', 110, 'how is it going', { hatFX: { hatChar: '\u{1F9E2}' }, particleFX: { chars: ['*'], cssClass: 'px-stars' } }),
    line(6, 'alex', 400, 'back after a while'),            // more than 3 minutes after Alex's last: a new head
    { type: 'chat', id: 7, user_id: null, username: '[RS] robofan', display_name: 'robofan', source_platform: 'robotstreamer', role: 'external', message: 'from the robot site', timestamp: at(410), stream_id: 100, channel_user_id: 7 },
    // A reply starts a run of its own (it names who it answers); the next line stands with it, with its spoiler and its card.
    line(9, 'alex', 415, 'it is going well', { reply_to: { id: 5, username: 'quinn', display_name: 'Quinn', message: 'how is it going' } }),
    line(10, 'alex', 420, 'the end is ||a secret|| see https://openvibe.live/@alex', { embeds: [{ url: 'https://openvibe.live/@alex', title: 'Alex on OpenVibe.Live', kind: 'link', site: 'OpenVibe.Live' }] }),
];
const state = { down: false, live: [100], slots: [], lines: first(), events: [], gate: null, asks: 0 };

const json = (res, body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    if (p.startsWith('/api/streams/channel/')) return json(res, { channel: { user_id: 7, username: 'alex' }, streams: state.live.map((id) => ({ id, title: 'Eye Tokey 40', user_id: 7 })) });
    const history = /^\/api\/chat\/(\d+)\/history$/.exec(p);
    if (history) {
        if (state.down) return req.socket.destroy();
        state.asks++;
        // state.gate holds the answer back (a history on its way); what it says is read when it goes.
        const answer = () => {
            const after = url.searchParams.get('after_id');
            const messages = after != null ? state.lines.filter((m) => m.id > Number(after)) : state.lines;
            json(res, { messages, complete: true, events: state.events, liveSlots: state.slots, channel: 'alex', activeStreamId: Number(history[1]), activeManagedId: 9 });
        };
        return state.gate ? state.gate.then(answer) : answer();
    }
    const file = p.startsWith('/popout/') ? path.join(root, 'popout-chat.html') : p.startsWith('/shared/') ? path.join(shared, p.slice(8)) : path.join(root, p);
    if (p.startsWith('/api/') || !/^(\/popout\/|\/shared\/|\/js\/|\/css\/|\/data\/)/.test(p) || file.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
});
const wss = new WebSocketServer({ noServer: true });
wss.on('connection', (ws) => ws.on('message', (raw) => {
    let m = null; try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.type === 'join') ws.send(JSON.stringify({ type: 'auth', authenticated: false, username: 'Guest-4F2A', display_name: 'Guest-4F2A' }));
}));
server.on('upgrade', (req, socket, head) => {
    if (state.down || !req.url.startsWith('/ws/chat')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});
const send = (m) => { if (m.type === 'chat') state.lines.push(m); if (m.type === 'stream-event') state.events.push(m); for (const ws of wss.clients) ws.send(JSON.stringify(m)); };

// What still shows before the name on the next lines of a run: every row part before the name (or the wrap a name
// with particles stands in) but the clock, and what stands in that wrap beside the name.
const BEFORE_NAME = `((list) => [...list.querySelectorAll(':scope > .is-cont')].flatMap((n) => {
    const name = [...n.children].findIndex((c) => c.matches('.chat-user, .chat-particle-wrap'));
    const wrap = n.querySelector(':scope > .chat-particle-wrap');
    return [...n.children].slice(0, Math.max(0, name)).filter((c) => !c.matches('.chat-time-inline')).concat(wrap ? [...wrap.children].filter((c) => !c.matches('.chat-user')) : [])
        .filter((c) => getComputedStyle(c).display !== 'none').map((c) => c.className);
}))`;
const FACTS = `(() => {
    const box = document.getElementById('pc-msgs');
    const rows = [...box.children].filter((n) => !n.matches('.ovs-rail, .ovs-end'));
    const shown = (n) => !!n && getComputedStyle(n).display !== 'none' && n.getBoundingClientRect().width > 2;
    const msg = (id) => box.querySelector('.chat-msg[data-msg-id="' + id + '"]');
    const status = [...box.querySelectorAll('.chat-conn-status')];
    return JSON.stringify({
        ids: [...box.querySelectorAll('.chat-msg[data-msg-id]')].map((n) => Number(n.dataset.msgId)),
        cont: [...box.querySelectorAll('.chat-msg[data-msg-id]')].filter((n) => n.classList.contains('is-cont')).map((n) => Number(n.dataset.msgId)),
        before: ${BEFORE_NAME}(box),
        status: status.map((n) => n.textContent), statusLast: !status[0] || rows.at(-1) === status[0],
        notes: [...box.querySelectorAll('.chat-conn-note')].length + [...box.querySelectorAll('.chat-msg.system')].filter((n) => /Connected to chat|Chatting as|connection error/i.test(n.textContent)).length,
        dividers: [...box.querySelectorAll('.chat-divider')].map((n) => ({ text: n.textContent, h: n.getBoundingClientRect().height })),
        system: [...box.querySelectorAll('.chat-msg.system:not(.chat-divider):not(.chat-conn-status):not(.chat-stale-note)')].map((n) => n.textContent.trim()).filter(Boolean),
        // The connection line and the dated line of a late read: one of them shows at a time.
        statusShown: [...box.querySelectorAll('.chat-conn-status, .chat-stale-note')].filter(shown).map((n) => n.textContent),
        hops: [...document.querySelectorAll('#chat-stream-hops .chat-stream-hop')].map((n) => n.textContent),
        placeholder: document.getElementById('pc-input').placeholder,
        relay: (msg(7) && msg(7).querySelector('.chat-relay-badge') || {}).ariaLabel || null,
        avatarShown: [1, 2, 3, 4, 5, 6].map((id) => shown(msg(id) && msg(id).querySelector('.chat-avatar-wrap'))),
        nameShown: [1, 2, 3, 4, 5, 6, 9, 10].map((id) => { const u = msg(id) && msg(id).querySelector('.chat-user'); return !!u && getComputedStyle(u).opacity !== '0' && u.getBoundingClientRect().width > 2; }),
        reply: !!(msg(9) && msg(9).querySelector('.chat-reply-header')), spoiler: !!(msg(10) && msg(10).querySelector('.chat-spoiler')), card: !!(msg(10) && msg(10).querySelector('.chat-embeds')),
        wide: document.documentElement.scrollWidth > innerWidth,
        pill: !!document.querySelector('.ov-conn-pill.is-shown'),
    });
})()`;
// Two lines of one person in the global feed, with a stream, a voice and a game badge and a name with particles,
// drawn by the real builder into a list of its own beside the popout's.
const GLOBAL_ROWS = `(() => {
    const list = document.createElement('div');
    list.className = 'pc-messages chat-rows';
    document.getElementById('pc-msgs').after(list);
    const at = new Date().toISOString();
    for (const id of [801, 802]) list.appendChild(buildChatMessageEl({ type: 'chat', id, user_id: 52, username: 'quinn', display_name: 'Quinn', message: 'from the feed ' + id, timestamp: at,
        stream_channel: 'alex', voiceChannelId: 'vc-1', is_game_chat: true, hatFX: { hatChar: '\u{1F9E2}' }, particleFX: { chars: ['*'], cssClass: 'px-stars' } }, { isGlobal: true }));
    _chatRowsPass(list);
    const head = list.querySelector('[data-msg-id="801"]');
    const out = { cont: [...list.querySelectorAll('.is-cont')].map((n) => Number(n.dataset.msgId)), before: ${BEFORE_NAME}(list),
        head: ['.chat-stream-badge', '.chat-voice-badge', '.chat-game-badge'].filter((s) => { const b = head.querySelector(s); return !!b && getComputedStyle(b).display !== 'none'; }) };
    list.remove();
    return JSON.stringify(out);
})()`;
// Where the text of a wrapped line starts, against the name's start and the picture's end; the gaps between rows.
const GEOMETRY = `(() => {
    const box = document.getElementById('pc-msgs');
    const msg = (id) => box.querySelector('.chat-msg[data-msg-id="' + id + '"]');
    const r = document.createRange(); r.selectNodeContents(msg(2).querySelector('.chat-text'));
    const lines = [...r.getClientRects()].filter((x) => x.width > 1);
    const tops = [...new Set(lines.map((x) => Math.round(x.top)))];
    const wrapLeft = Math.min(...lines.filter((x) => Math.round(x.top) !== tops[0]).map((x) => x.left));
    const gap = (a, b) => msg(b).getBoundingClientRect().top - msg(a).getBoundingClientRect().bottom;
    return JSON.stringify({ lines: tops.length, wrapLeft, nameLeft: msg(1).querySelector('.chat-user').getBoundingClientRect().left,
        avatarRight: msg(1).querySelector('.chat-avatar-wrap').getBoundingClientRect().right,
        within: Math.max(gap(1, 2), gap(2, 3), gap(4, 5)), between: Math.min(gap(3, 4), gap(5, 6)) });
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-popout-rows-'));
    const browser = await h.launch({ tmpDir: tmp });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        for (const width of [1080, 720, 390]) {
            state.down = false; state.live = [100]; state.lines = first(); state.events = [];
            // The very stream the popout is in, as an older answer names it (the same slot, its old number), and no other.
            state.slots = [{ managed_stream_id: 9, slug: 'eye', title: 'Eye Tokey 40', live_session_id: 99 }];
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 760 });
            const facts = async () => JSON.parse(await p.evaluate(FACTS));
            const shot = async (name) => { if (!process.env.OV_SHOTS) return; await new Promise((ok) => setTimeout(ok, 300)); const r = await p.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}-${width}.png`), Buffer.from(r.data, 'base64')); };
            await p.goto(`${base}/js/app.js`, { maxMs: 15000 });
            await p.evaluate(`localStorage.setItem('openvibe_chat_settings', JSON.stringify({ showTimestamps: true }))`);
            await p.goto(`${base}/popout/alex/100`, { maxMs: 15000 });
            await h.eventually(async () => assert.deepStrictEqual((await facts()).ids, [1, 2, 3, 4, 5, 6, 7, 9, 10]), { timeout: 15000, every: 100 });
            await h.eventually(async () => assert.ok(wss.clients.size > 0, 'the socket is in'), { timeout: 10000, every: 100 });

            // One person's lines stand together; the next person, or the same one minutes later, starts a new head.
            let f;
            await h.eventually(async () => { f = await facts(); assert.deepStrictEqual(f.cont, [2, 3, 5, 10]); }, { timeout: 3000, every: 50 });
            assert.deepStrictEqual(f.before, [], 'a hat, a badge or a tag before the name is shown once, on the first line');
            const feed = JSON.parse(await p.evaluate(GLOBAL_ROWS));
            assert.deepStrictEqual(feed.cont, [802], 'the second line of the feed stands with the first');
            assert.deepStrictEqual(feed.head, ['.chat-stream-badge', '.chat-voice-badge', '.chat-game-badge'], 'the first line says stream, voice and game');
            assert.deepStrictEqual(feed.before, [], 'the next line says no stream, voice or game badge again, also beside a name with particles');
            assert.deepStrictEqual(f.avatarShown, [true, false, false, true, false, true], 'the picture once per run');
            assert.deepStrictEqual(f.nameShown, [true, false, false, true, false, true, true, false], 'the name once per run, and on a reply');
            await h.eventually(async () => { const x = await facts(); assert.ok(x.reply && x.spoiler && x.card, `a reply, a spoiler and a card still show (${JSON.stringify(x)})`); }, { timeout: 5000, every: 100 });
            // The person's menu opens from a grouped line too: where its picture would be.
            await p.evaluate(`(() => { const r = document.querySelector('#pc-msgs .chat-msg[data-msg-id="3"]').getBoundingClientRect(); const el = document.elementFromPoint(r.left + 10, r.top + r.height / 2); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 5 })); })()`);
            assert.strictEqual(await p.evaluate(`!!document.querySelector('.chat-context-menu')`), true, 'the menu opens from a grouped line');
            await p.evaluate(`(typeof dismissContextMenu === 'function') && dismissContextMenu()`);
            const g = JSON.parse(await p.evaluate(GEOMETRY));
            assert.ok(g.lines >= 2, `the long line wraps (${JSON.stringify(g)})`);
            assert.ok(g.wrapLeft >= g.nameLeft - 1 && g.wrapLeft > g.avatarRight, `a wrapped line stays right of the name's start, never under the picture (${JSON.stringify(g)})`);
            assert.ok(g.between >= g.within + 4, `more air between people than within one (${JSON.stringify(g)})`);
            assert.strictEqual(f.relay, 'from RobotStreamer', 'the relay badge names its site');
            assert.deepStrictEqual(f.hops, [], '"Also live" does not name the stream the popout is in');
            await h.eventually(async () => assert.strictEqual((await facts()).placeholder, 'Message as Guest-4F2A (not signed in)', 'the box to write in names who you are'), { timeout: 5000, every: 50 });
            f = await facts();
            assert.strictEqual(f.notes, 0, `no "Connected to chat" or "Chatting as" among the messages (${JSON.stringify(f.system)})`);
            assert.strictEqual(f.wide, false, 'no sideways scroll');
            await shot('popout-rows');

            // Three connection changes: the socket drops, the browser says offline, Chat comes back. One line all along.
            state.down = true;
            for (const ws of wss.clients) ws.terminate();
            await h.eventually(async () => assert.strictEqual((await facts()).status.length, 1), { timeout: 5000, every: 50 });
            // Read in the same turn as the event: a reconnect attempt failing a moment later says "Reconnecting" on that line again.
            const offline = JSON.parse(await p.evaluate(`(window.dispatchEvent(new Event('offline')), JSON.stringify([...document.querySelectorAll('#pc-msgs .chat-conn-status')].map((n) => n.textContent)))`));
            assert.deepStrictEqual(offline, ['You are offline. Chat comes back with your connection.'], 'the same line changes its words');
            // The stream comes back under a new number, and the studio says it was away 44 s: one divider.
            state.live = [101];
            await p.evaluate('watchLiveState()');
            await new Promise((ok) => setTimeout(ok, 1900));
            state.down = false;
            await p.evaluate(`window.dispatchEvent(new Event('online'))`);
            await h.eventually(async () => assert.ok(wss.clients.size > 0, 'the socket is back'), { timeout: 15000, every: 100 });
            send({ type: 'stream-event', id: 'ev-44', kind: 'reconnect', gap_s: 44, timestamp: new Date().toISOString() });
            send(line(8, 'quinn', 600, 'you are back', { stream_id: 101, timestamp: new Date().toISOString().replace('T', ' ').slice(0, 19) }));
            await h.eventually(async () => {
                f = await facts();
                assert.deepStrictEqual(f.ids, [1, 2, 3, 4, 5, 6, 7, 9, 10, 8], 'each line once');
                assert.deepStrictEqual(f.dividers.map((d) => d.text), ['Stream restarted, 44 s'], 'the switch and the drop are one divider');
            }, { timeout: 8000, every: 100 });
            assert.ok(f.dividers[0].h <= 24, `the divider is at most 24 px (${f.dividers[0].h})`);
            assert.ok(f.status.length <= 1 && f.statusLast, `never a second connection line, never between messages (${JSON.stringify(f)})`);
            assert.strictEqual(f.notes, 0, 'no connection notes after the reconnect');
            assert.ok(f.statusShown.length <= 1, `one status line shows (${JSON.stringify(f.statusShown)})`);
            assert.deepStrictEqual(f.system, [], `no other line about the connection or the switch (${JSON.stringify(f.system)})`);
            assert.strictEqual(f.pill, false, 'no second sign of the connection over the buttons');
            if (f.status.length) await shot('popout-back');
            await h.eventually(async () => { const x = await facts(); assert.deepStrictEqual([x.status, x.statusShown], [[], []], 'the line goes once all is well'); }, { timeout: 20000, every: 200 });

            // Another live stream of the channel is named; the one the popout is in is not.
            state.live = [101, 102];
            state.slots = [{ managed_stream_id: 9, slug: 'eye', title: 'Eye Tokey 40', live_session_id: 100 }, { managed_stream_id: 12, slug: 'desk', title: 'Desk cam', live_session_id: 102 }];
            await p.evaluate('hydrateActiveChatHistory(chatStreamId)');
            await p.evaluate('watchLiveState()');
            await h.eventually(async () => assert.deepStrictEqual((await facts()).hops, ['Desk cam']), { timeout: 5000, every: 100 });
            assert.deepStrictEqual((await facts()).dividers.map((d) => d.text), ['Stream restarted, 44 s'], 'the divider stays through a redraw of the history');
            // A divider only this page knows (the stream ended: not in Chat's history) stays too, at its time.
            await p.evaluate("addChatDivider('ended')");
            await p.evaluate('hydrateActiveChatHistory(chatStreamId)');
            await h.eventually(async () => assert.deepStrictEqual((await facts()).dividers.map((d) => d.text), ['Stream restarted, 44 s', 'Stream ended']), { timeout: 5000, every: 100 });
            // Two restarts a moment apart are two; the first one said again (a replay) changes neither.
            send({ type: 'stream-event', id: 'ev-5', kind: 'reconnect', gap_s: 5, timestamp: new Date().toISOString() });
            const both = ['Stream restarted, 44 s', 'Stream ended', 'Stream restarted, 5 s'];
            await h.eventually(async () => assert.deepStrictEqual((await facts()).dividers.map((d) => d.text), both), { timeout: 5000, every: 100 });
            send({ ...state.events.find((e) => e.id === 'ev-44') });
            state.events.pop();
            send({ type: 'chat', id: 990, user_id: 51, username: 'alex', display_name: 'Alex', message: 'after the replay', timestamp: new Date().toISOString(), stream_id: state.live });
            await h.eventually(async () => assert.ok(await p.evaluate("document.body.innerText.includes('after the replay')")), { timeout: 5000, every: 100 });
            assert.deepStrictEqual((await facts()).dividers.map((d) => d.text), both, 'two restarts stay two');
            // A divider only this page drew stays through a redraw when the history's one of its kind is an hour older.
            state.events.unshift({ type: 'stream-event', id: 'ev-old', kind: 'reconnect', gap_s: 9, timestamp: new Date(Date.now() - 3600 * 1000).toISOString() });
            await p.evaluate("addChatDivider('restarted', { at: Date.now() - 10 * 60 * 1000 })");
            await p.evaluate('hydrateActiveChatHistory(chatStreamId)');
            const four = [...both, 'Stream restarted', 'Stream restarted, 9 s'].sort();
            await h.eventually(async () => assert.deepStrictEqual((await facts()).dividers.map((d) => d.text).sort(), four, "an hour-old restart in the history does not take the page's own"), { timeout: 5000, every: 100 });
            // A restart while the history is on its way: one line, not the live one put back beside the history's.
            let release = null;
            state.gate = new Promise((ok) => { release = ok; });
            const asked = state.asks;
            await p.evaluate('(window.__hydrate = hydrateActiveChatHistory(chatStreamId), 0)');
            await h.eventually(async () => assert.ok(state.asks > asked, 'the history is asked for'), { timeout: 5000, every: 20 });
            send({ type: 'stream-event', id: 'ev-77', kind: 'reconnect', gap_s: 77, timestamp: new Date().toISOString() });
            await h.eventually(async () => assert.ok((await facts()).dividers.some((d) => d.text === 'Stream restarted, 77 s'), 'the live restart shows at once'), { timeout: 5000, every: 50 });
            state.gate = null;
            release();
            await p.evaluate('window.__hydrate.then(() => 0)');
            assert.deepStrictEqual((await facts()).dividers.map((d) => d.text).sort(), [...four, 'Stream restarted, 77 s'].sort(), 'the restart is one line after the history comes');
            await shot('popout-after');
            // The same rows in light: theme tokens only.
            if (process.env.OV_SHOTS) {
                await p.evaluate(`(() => { const s = document.documentElement.style; s.setProperty('--bg-primary', '#f7f8fb'); s.setProperty('--bg-secondary', '#ffffff'); s.setProperty('--bg-tertiary', '#eef1f6'); s.setProperty('--text-primary', '#111827'); s.setProperty('--text-secondary', '#374151'); s.setProperty('--text-muted', '#5b6472'); s.setProperty('--border', '#d5dae3'); document.documentElement.setAttribute('data-theme-mode', 'light'); })()`);
                await shot('popout-light');
            }
            await context.dispose();
        }
        console.log('popout-chat-rows-chrome: one connection line, one divider, grouped rows, Also live and the relay badge at 1080/720/390');
    } finally {
        await browser.close();
        wss.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
