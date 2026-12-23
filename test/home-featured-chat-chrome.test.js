'use strict';
// The featured Live Now card's live chat preview, in real Chrome at 1280 and 390 px (Task Y, Task BS, #1494 review):
//   - the REAL homepage "/" boots (Live's own shell/scripts/styles), the featured feature loads for a live fixture
//     stream, and its last lines of fixture chat appear (6 on desktop, 3 on a phone), each with the name in its
//     chat colour, badges and the message below; every rendered name is uncut (no "…") and the newest long username
//     stays fully inside the visible chat list even when its message wraps;
//   - a message typed as markup (<img src=x onerror=alert(1)>) is text, never an element or script;
//   - a stream with no chat yet shows "No messages yet." instead of an empty box, and what is happening is
//     said once (the Right now line), never again over the chat (12-18);
//   - polling every 5 s brings a new message in, sliding in (is-new), only while the card is visible;
//   - a real server-side rename on the same stream refreshes both labelled names, current links and
//     the accessible chat action without replacing the preview, chat list or focused link;
//   - no username is cut with "…", each name sits on its own line above its message with a chat dot, the oldest
//     messages fade at the top of the chat text only (never the video), and nothing overflows sideways.
// Fixture: the restored-drill boot of the real server (crawl.boot) with a seeded live stream; featuredChat.recent is
// stubbed to serve the fixture chat lines; the emote route is absent in the drill, so emotes stay plain text here.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-featured-chat-chrome: skipped (no Chrome)'); process.exit(0); }
const crawl = require('./security-crawl');
const { captureTimer, gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

let calls = 0;
// Controlled by the test so the empty state and the arriving lines are observed deterministically, never raced
// against the 5 s poll.
let chatPhase = 0;
const M = (id, name, color, badges, text) => ({ id, name, color, badges, text, timestamp: '2026-12-17T10:00:00.000Z' });
const SUBJECT = 'usr_01MA0000000000000000000001';
const OLD_PATH = '/@featcarol/robot';
const NEW_PATH = '/@robotcarol/robot';
const LONG_NAME = 'anon2172100000000000000000000000';
const NEWEST_NAME = 'anon2172199999999999999999999999';
const FIRST = [
    M(101, 'Alice', '#8b5cf6', ['streamer'], 'First line in the preview'),
    M(102, 'Mallory', '#ff0000', [], '<img src=x onerror=alert(1)>'),
    M(103, 'Bob', '#22c55e', ['moderator'], 'Kappa nice emote'),
    M(104, 'Cara', '#38bdf8', ['subscriber'], 'Fourth message'),
    M(105, 'Dan', '#f59e0b', ['twitch'], 'Fifth message'),
    M(106, LONG_NAME, '#ec4899', [], 'Sixth message from a long username'),
    M(107, NEWEST_NAME, '#14b8a6', ['ai'], 'A long newest message that wraps across several lines inside the preview without pushing the full newest username out of the visible chat list'),
];

const SEED = `(async () => {
    const db = require('./server/db/database');
    await db.initDb();
    await db.createUser({ username: 'featcarol', email: 'featcarol@example.test', password_hash: 'x', display_name: 'Feat Carol', stream_key: 'featcarol'.padEnd(32, '0') });
    const user = await db.get('SELECT id FROM users WHERE username = ?', ['featcarol']);
    await db.ensureChannel(user.id);
    const channel = await db.getChannelByUserId(user.id);
    const slot = await db.createManagedStream({ user_id: user.id, channel_id: channel.id, slug: 'robot', title: 'Robot', stream_key: 'robotfixture'.padEnd(32, '0') });
    await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)", [user.id, '9182', ${JSON.stringify(SUBJECT)}]);
    const created = await db.createStream({ user_id: user.id, managed_stream_id: Number(slot.lastInsertRowid), title: 'Building things live', category: 'irl', protocol: 'webrtc' });
    const streamId = Number(created.lastInsertRowid);
    await db.run('UPDATE streams SET ai_overview_short = ? WHERE id = ?', ['Building a small robot and answering questions from chat.', streamId]);
    return { userId: Number(user.id), streamId };
})()`;

(async () => {
    const tmp = crawl.tempEnv('featured-chat-real');
    const browserTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-featured-chat-real-'));
    let browser = null;
    try {
        const seeded = await crawl.seed(tmp, SEED, { NODE_ENV: 'test' });
        assert.ok(seeded && seeded.streamId, 'seeded a live stream fixture');
        // Chrome must connect to its DevTools socket before LIVE_DRILL's outbound guards are installed.
        browser = await h.launch({ tmpDir: browserTmp, args: localChromeArgs });
        const srv = await crawl.boot(tmp);
        const featured = await srv.request('GET', '/api/home/featured', { timeoutMs: 15000 });
        assert.strictEqual(featured.status, 200, featured.text.slice(0, 300));
        const featuredJson = JSON.parse(featured.text);
        assert.strictEqual(Number(featuredJson.stream && featuredJson.stream.id), seeded.streamId, 'the real featured API picks the seeded live stream');
        assert.strictEqual(featuredJson.stream.creator_subject_id, SUBJECT, 'the route supplies the linked creator subject');
        assert.strictEqual(featuredJson.stream.managed_stream_slug, 'robot');
        const db = require('../server/db/database');
        const rename = (username, displayName) => db.run('UPDATE users SET username = ?, display_name = ? WHERE id = ?', [username, displayName, seeded.userId]);
        // Fixture chat on the real endpoint: phase 0 empty, then the last six, then one fresh line. Advance
        // only a real scheduled 5 s callback after observing each phase, not a synthetic visibility fetch.
        const featuredChat = require('../server/home/featured-chat');
        featuredChat.recent = async () => {
            calls += 1;
            if (chatPhase === 0) return { available: true, messages: [] };
            return { available: true, messages: chatPhase === 1 ? FIRST.slice(0, 6) : FIRST.slice(1) };
        };

        for (const width of [1280, 390]) {
            calls = 0;
            chatPhase = 0;
            await rename('featcarol', 'Feat Carol');
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: width <= 860 ? 1100 : 900 });
            // Drive the existing 30 s pin poll deterministically without replacing its handler or API.
            await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
                const interval = window.setInterval.bind(window);
                window.setInterval = (fn, ms, ...args) => {
                    if (ms === 30000 && String(fn).includes('void load()')) window.refreshFeaturedFixture = fn;
                    return interval(fn, ms, ...args);
                };
            })()` });
            await captureTimer(p, { kind: 'timeout', contains: 'if (chatActive()) pollChat()', period: 5000, manual: true });
            const advanceChat = async (phase) => {
                chatPhase = phase;
                await h.eventually(async () => {
                    assert.ok(await p.evaluate('window.advanceFixtureTimer()'), `${width}: production chat scheduled the 5 s poll for phase ${phase}`);
                }, { timeout: 5000, every: 25 });
            };
            await gotoReady(p, srv.base + '/', { timeout: 20000 });

            // The real home page is on screen: its own hero/navbar and Live Now header exist, then the featured card.
            await h.eventually(async () => {
                const shell = await p.evaluate(`(() => ({ home: !!document.querySelector('#page-home'), hero: !!document.querySelector('.hero'), liveHeader: /Live Now/.test((document.querySelector('#stream-grid-live') && document.querySelector('#stream-grid-live').closest('section') ? document.querySelector('#stream-grid-live').closest('section').textContent : document.body.textContent) || '') }))()`);
                assert.ok(shell.home && shell.hero, `real home page shell rendered (${JSON.stringify(shell)})`);
                assert.strictEqual(await p.evaluate("!!document.querySelector('#home-featured .hf')"), true, 'the real featured feature booted into #home-featured');
            }, { timeout: 20000 });
            // The live chat polls only while the card is on screen (IntersectionObserver); scroll the real home to it.
            await p.evaluate("document.getElementById('home-featured').scrollIntoView({ block: 'center' })");

            // 1. No chat yet: a truthful empty state and a link, not a promise that guests can send.
            await h.eventually(async () => {
                assert.ok(calls > 0, 'visible featured chat fetched from the real endpoint');
                const text = await p.evaluate("(document.querySelector('.hf-chat-empty') || {}).textContent || ''");
                assert.ok(/No messages yet/.test(text), `${width}: empty state (${JSON.stringify(text)})`);
            }, { timeout: 6000 });
            // 12-18 (the owner: "duped text"): what is happening is said once, in the Right now line, never again over the chat.
            const lead = JSON.parse(await p.evaluate(`JSON.stringify({ n: document.querySelectorAll('#home-featured .hf-now').length, text: (document.querySelector('#home-featured .hf-now-v') || {}).textContent || '', old: document.querySelectorAll('.hf-livechat-now').length, say: (document.querySelector('.hf-say-text') || {}).textContent || '', anyone: /Anyone can chat|No account needed/.test(document.getElementById('home-featured').textContent) })`));
            assert.deepStrictEqual(lead, { n: 1, text: 'Building a small robot and answering questions from chat.', old: 0, say: 'Open chat with Feat Carol', anyone: false }, `${width}: one Right now line, a neutral chat link, no second Now line`);

            // 2. The next poll brings the last lines from the stubbed source.
            await advanceChat(1);
            await h.eventually(async () => {
                const n = await p.evaluate("document.querySelectorAll('.hf-chat-line').length");
                assert.strictEqual(n, 6, `${width}: six lines fetched (got ${n})`);
            }, { timeout: 10000 });
            const state = await p.evaluate(`(() => {
                const lines = [...document.querySelectorAll('.hf-chat-line')];
                const visible = lines.filter((li) => getComputedStyle(li).display !== 'none');
                const names = lines.map((li) => li.querySelector('.hf-chat-name').textContent);
                const badges = lines.map((li) => [...li.querySelectorAll('.hf-chat-badge')].map((b) => b.getAttribute('aria-label')));
                const mal = lines[1];
                const list = document.querySelector('.hf-livechat-list');
                const videoMask = getComputedStyle(document.querySelector('.hf-media'));
                return {
                    visible: visible.length,
                    visibleNames: visible.map((li) => li.querySelector('.hf-chat-name').textContent),
                    names, badges,
                    malText: mal.querySelector('.hf-chat-text').textContent,
                    malImages: mal.querySelectorAll('img').length,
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
                    newestInside: (() => { const r = list.getBoundingClientRect(), n = lines[lines.length - 1].getBoundingClientRect(); return n.bottom <= r.bottom + 1 && n.top >= r.top - 1; })(),
                    listMax: parseFloat(getComputedStyle(list).maxHeight) || 0,
                };
            })()`);
            assert.deepStrictEqual(state.names, ['Alice', 'Mallory', 'Bob', 'Cara', 'Dan', LONG_NAME]);
            assert.deepStrictEqual(state.badges.slice(0, 3), [['Streamer'], [], ['Moderator']], `${width}: badges`);
            assert.ok(state.badges[3].includes('Subscriber') && state.badges[4].includes('Twitch'), `${width}: subscriber and relay badges`);
            assert.strictEqual(state.malText, '<img src=x onerror=alert(1)>', `${width}: markup is text`);
            assert.strictEqual(state.malImages, 0, `${width}: no element was injected`);
            assert.strictEqual(state.junk, 0);
            assert.strictEqual(state.href, OLD_PATH, `${width}: the preview opens the channel`);
            // 12-20 (the owner: "more, add fade out chats above"): all six kept lines are drawn (not the newest three), in a
            // bounded box with the newest at the bottom; the older ones fade upward out of it.
            assert.strictEqual(state.visible, 6, `${width}: every kept line is drawn`);
            assert.deepStrictEqual(state.visibleNames.slice(-3), ['Cara', 'Dan', LONG_NAME], `${width}: newest last`);
            assert.ok(state.newestInside, `${width}: the newest line sits fully inside the box, at the bottom`);
            assert.ok(state.listMax > 0 && state.listMax <= 240, `${width}: the box is bounded (${state.listMax})`);
            // Owner task BS: no username is ever cut with "…"; each name sits on its own line above its message; a
            // chat-dot leads each line; the oldest messages fade at the top of the chat text only; no sideways overflow.
            assert.ok(state.nameLayout.every((l) => !l.text.includes('…')), `${width}: no … in any rendered username`);
            assert.ok(state.nameLayout.every((l) => l.ellipsis !== 'ellipsis' && !l.clipped), `${width}: names are not clipped by CSS`);
            assert.ok(state.nameLayout.every((l) => l.above && l.dot), `${width}: name above message with a chat dot`);
            assert.match(state.fade, /linear-gradient/, `${width}: older chat lines fade at the top`);
            assert.strictEqual(state.videoMask, 'none', `${width}: the fade stays off the video`);
            assert.ok(!state.overflow && !state.listOverflow, `${width}: no horizontal overflow`);
            // Exercise an immediate live theme swap on the same DOM nodes. Paint synthetic swatches into a
            // one-pixel canvas so ratios use the browser's actual sRGB conversion, not CSS serialization.
            const ink = await p.evaluate(`(() => {
                const sample = document.createElement('canvas');
                sample.width = sample.height = 1;
                const canvas = sample.getContext('2d', { willReadFrequently: true });
                const light = (...colors) => {
                    canvas.clearRect(0, 0, 1, 1);
                    for (const value of colors) {
                        canvas.fillStyle = value;
                        canvas.fillRect(0, 0, 1, 1);
                    }
                    const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data, (n) => n / 255)
                        .map((n) => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
                    return .2126 * r + .7152 * g + .0722 * b;
                };
                const style = (el, name) => getComputedStyle(el)[name];
                const ratio = (a, b) => (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
                const card = document.querySelector('#home-featured .hf');
                const chat = card.querySelector('.hf-livechat');
                const cases = [
                    ['#fff', '#f1f5f9', '#172033', '#374151'],
                    ['#0d1320', '#172033', '#f1f5f9', '#cbd5e1'],
                ];
                return cases.map(([body, bg, primary, secondary]) => {
                    for (const [name, color] of Object.entries({ '--bg-primary': body, '--bg-card': bg, '--text-primary': primary, '--text-secondary': secondary })) card.style.setProperty(name, color);
                    window.dispatchEvent(new Event('ov:theme'));
                    const cardBg = [body, style(card, 'backgroundColor')];
                    const chatBg = [...cardBg, style(chat, 'backgroundColor')];
                    const surface = light(...chatBg);
                    const label = light(...cardBg, style(card.querySelector('.hf-now-head'), 'color'));
                    const lines = [...chat.querySelectorAll('.hf-chat-line')].map((row) => {
                        const name = row.querySelector('.hf-chat-name');
                        const dot = row.querySelector('.hf-chat-dot');
                        const dotBg = [...chatBg, style(dot, 'backgroundColor')];
                        return [ratio(light(...chatBg, style(name, 'color')), surface), ratio(light(...dotBg, style(dot, 'color')), light(...dotBg))];
                    });
                    return { background: chatBg.at(-1), ratios: [ratio(label, light(...cardBg)), ...lines.flat()] };
                });
            })()`);
            assert.ok(ink.every(({ ratios }) => ratios.every((ratio) => ratio >= 4.49)), `${width}: heading, names and initials contrast on both painted themes: ${JSON.stringify(ink)}`);


            // 3. A new message with the long newest username arrives on a later poll, keeps the list at the last 6,
            // slides in (is-new), and the full newest username stays inside the visible chat list despite wrapped text.
            await advanceChat(2);
            await h.eventually(async () => {
                const last = await p.evaluate("(() => { const l = [...document.querySelectorAll('.hf-chat-line')]; const n = l[l.length - 1]; return n ? { id: n.dataset.msgId, text: n.querySelector('.hf-chat-name').textContent, fresh: n.classList.contains('is-new'), count: l.length } : null; })()");
                assert.ok(last && last.id === '107' && last.text === NEWEST_NAME, `${width}: the new line arrived (${JSON.stringify(last)})`);
                assert.ok(last.fresh, `${width}: the new line slides in (is-new)`);
            }, { timeout: 10000 });
            // Let the slide-in (0.26 s) settle before measuring the newest line's box: wait for its finite animation
            // to finish by wall clock rather than assuming a fixed timeout beat a busy CI frame.
            await p.evaluate(`(async () => {
                for (let i = 0; i < 120; i++) {
                    const running = [...document.querySelectorAll('.hf-chat-line')].flatMap((li) => li.getAnimations ? li.getAnimations() : []).filter((a) => a.playState === 'running');
                    if (!running.length) break;
                    await Promise.all(running.map((a) => a.finished.catch(() => {})));
                }
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            })()`);
            const after = await p.evaluate(`(() => {
                const lines = [...document.querySelectorAll('.hf-chat-line')];
                const visible = lines.filter((li) => getComputedStyle(li).display !== 'none');
                const list = document.querySelector('.hf-livechat-list');
                const lr = list.getBoundingClientRect();
                const newest = lines[lines.length - 1];
                const name = newest.querySelector('.hf-chat-name');
                const text = newest.querySelector('.hf-chat-text');
                const nr = name.getBoundingClientRect(), tr = text.getBoundingClientRect();
                return {
                    ids: lines.map((li) => li.dataset.msgId),
                    visible: visible.map((li) => li.querySelector('.hf-chat-name').textContent),
                    listRect: { left: lr.left, right: lr.right, top: lr.top, bottom: lr.bottom },
                    newestName: { text: name.textContent, left: nr.left, right: nr.right, top: nr.top, bottom: nr.bottom, clipped: name.scrollWidth > name.clientWidth + 1, ellipsis: getComputedStyle(name).textOverflow },
                    newestText: { left: tr.left, right: tr.right, top: tr.top, bottom: tr.bottom, height: tr.height },
                    list: { clientHeight: list.clientHeight, scrollHeight: list.scrollHeight, clientWidth: list.clientWidth, scrollWidth: list.scrollWidth },
                };
            })()`);
            assert.deepStrictEqual(after.ids, ['102', '103', '104', '105', '106', '107'], `${width}: the oldest line rolled off, the new one is last`);
            // 12-20: all six kept lines are drawn; the newest is last and inside the box (checked just below)
            assert.strictEqual(after.visible.length, 6, `${width}: visible count after the new line`);
            assert.strictEqual(after.visible[after.visible.length - 1], NEWEST_NAME, `${width}: the newest line is last`);
            assert.strictEqual(after.newestName.text, NEWEST_NAME, `${width}: full newest username rendered`);
            assert.ok(!after.newestName.text.includes('…') && after.newestName.ellipsis !== 'ellipsis' && !after.newestName.clipped, `${width}: newest username is not truncated or clipped`);
            assert.ok(after.newestText.height > 20, `${width}: newest message wraps`);
            const lr = after.listRect, nr = after.newestName, tr = after.newestText;
            assert.ok(nr.left >= lr.left - 1 && nr.right <= lr.right + 1 && nr.top >= lr.top - 1 && nr.bottom <= lr.bottom + 1, `${width}: full newest username stays inside the visible chat list (${JSON.stringify({ lr, nr })})`);
            assert.ok(tr.left >= lr.left - 1 && tr.right <= lr.right + 1 && tr.top >= lr.top - 1 && tr.bottom <= lr.bottom + 1, `${width}: newest wrapped message stays inside the visible chat list`);
            assert.ok(await p.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1"), `${width}: no horizontal overflow after the new line`);
            const identity = () => p.evaluate(`(() => {
                const names = [...document.querySelectorAll('.hf-who .hf-name')];
                const links = [...document.querySelectorAll('.hf-media-link, .hf-head .hf-who, .hf-livechat, .hf-watch')];
                return {
                    names: names.map(n => [n.firstElementChild.textContent, n.title, n.dataset.ovSubject, n.dataset.ovUser || null]),
                    hrefs: links.map(n => n.getAttribute('href')),
                    mediaLabel: links[0].getAttribute('aria-label'),
                    chatLabel: document.querySelector('.hf-say-text').textContent,
                };
            })()`);
            const chatAccessibleName = async () => {
                const { root } = await p.send('DOM.getDocument');
                const { nodeId } = await p.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.hf-livechat' });
                const { nodes } = await p.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
                return nodes.find(node => node.role?.value === 'link')?.name?.value;
            };
            const assertIdentity = async (name, handle, href) => {
                const actual = await identity();
                assert.deepStrictEqual(actual.names, [[name, '@' + handle, SUBJECT, null], [name, '@' + handle, SUBJECT, null]], `${width}: both visible names use the linked subject and canonical tooltip`);
                assert.deepStrictEqual(actual.hrefs, Array(4).fill(href), `${width}: all four links keep the current slot path`);
                assert.strictEqual(actual.mediaLabel, `Watch Building things live with ${name}`);
                assert.strictEqual(actual.chatLabel, `Open chat with ${name}`);
                assert.strictEqual(await chatAccessibleName(), actual.chatLabel, `${width}: Chrome exposes the same label as the visible chat action`);
            };
            await assertIdentity('Feat Carol', 'featcarol', OLD_PATH);
            await p.evaluate(`(() => {
                const nodes = ['.hf', '.hf-frame', '.hf-livechat-list', '.hf-livechat', '.hf-head .hf-name']
                    .map(sel => document.querySelector(sel));
                window.featuredIdentityNodes = nodes;
                nodes[3].focus();
            })()`);
            await rename('robotcarol', 'Robot Carol');
            const pinned = await srv.request('GET', `/api/home/featured?current=${seeded.streamId}`);
            assert.strictEqual(pinned.status, 200, pinned.text);
            const pinnedStream = JSON.parse(pinned.text).stream;
            assert.deepStrictEqual([Number(pinnedStream.id), pinnedStream.username, pinnedStream.display_name, pinnedStream.creator_subject_id],
                [seeded.streamId, 'robotcarol', 'Robot Carol', SUBJECT], 'a real pinned route reads the same stream with the new identity');
            await p.evaluate('window.refreshFeaturedFixture()');
            await h.eventually(() => assertIdentity('Robot Carol', 'robotcarol', NEW_PATH), { timeout: 8000 });
            const retained = await p.evaluate(`(() => {
                const selectors = ['.hf', '.hf-frame', '.hf-livechat-list', '.hf-livechat', '.hf-head .hf-name'];
                const nodes = window.featuredIdentityNodes;
                return nodes.every((node, i) => node && node === document.querySelector(selectors[i])) && document.activeElement === nodes[3];
            })()`);
            assert.ok(retained, `${width}: identical mounted preview, name decoration, chat and focused link after rename`);
            // The restored drill has no external network: CORS/CSP/player console noise from Network/Events/Media is
            // expected; there must be no uncaught exception in the page's own scripts.
            assert.deepStrictEqual(p.state.errors.filter((e) => e.source === 'exception'), [], `${width}: no uncaught page exceptions`);
            // 12-22 (the owner, on a phone: "tapping them on mobile doesn't have a tooltip, so you can't really figure out what
            // they even mean"): the count says what it counts, and a tap opens where people watch without opening the stream.
            const count = await p.evaluate(`(() => {
                const b = document.querySelector('.hf-viewers'), r = b.getBoundingClientRect();
                b.scrollIntoView({ block: 'center' });
                const at = b.getBoundingClientRect(), hit = document.elementFromPoint(at.left + at.width / 2, at.bottom + 7);
                return { text: b.textContent.trim(), icon: b.querySelector('[data-ov-icon]').dataset.ovIcon, eyes: document.querySelectorAll('.hf-top [data-ov-icon="eye"], .hf-top .fa-eye').length, reach: hit === b, height: r.height };
            })()`);
            assert.match(count.text, /^\d+ watching$/, `${width}: the number says what it counts`);
            assert.deepStrictEqual([count.icon, count.eyes, count.reach], ['members', 0, true], `${width}: people, no second eye, and a finger just below the pill still hits it (${JSON.stringify(count)})`);
            await p.evaluate("document.querySelector('.hf-viewers').click()");
            await h.eventually(async () => {
                const panel = await p.evaluate(`(() => { const o = document.querySelector('.ovp'); if (!o) return null; const r = o.getBoundingClientRect(); return { text: o.textContent, inside: r.left >= 0 && r.right <= innerWidth + 1, open: document.querySelector('.hf-viewers').getAttribute('aria-expanded') }; })()`);
                assert.ok(panel && /Watching now/.test(panel.text) && /On OpenVibe/.test(panel.text) && !/null/.test(panel.text) && panel.inside && panel.open === 'true', `${width}: the tap explains the count (${JSON.stringify(panel)})`);
            }, { timeout: 8000 });
            assert.strictEqual(await p.evaluate('location.pathname'), '/', `${width}: the tap did not open the stream`);
            await p.evaluate("document.querySelector('.hf-viewers').click()");
            assert.strictEqual(await p.evaluate("document.querySelectorAll('.ovp').length"), 0, `${width}: a second tap closes it`);
            await p.evaluate('document.querySelector(".hf-livechat").click()');
            await h.eventually(async () => assert.strictEqual(await p.evaluate('location.pathname'), NEW_PATH), { timeout: 8000 });
            console.log(`home-featured-chat-chrome: ${width}px real pinned rename, same nodes/focus, Chrome accessible label, and new channel navigation`);
            await p.close();
            await context.dispose();
        }
        console.log('home-featured-chat-chrome: real homepage / at 1280/390, fixture chat, uncut names, fade, no overflow, newest long username inside the list');
    } finally {
        if (browser) await browser.close().catch(() => {});
        try { fs.rmSync(browserTmp, { recursive: true, force: true }); } catch { /* */ }
        tmp.cleanup();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
