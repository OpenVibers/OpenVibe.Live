'use strict';
// Everybody plays in Chrome, drawn by public/js/everybody-plays.js from the real /api/polls routes (OpenRestream faked):
//  - the studio: "Ask everybody" appears in the live controls once the slot's switch is on; a question, two answers and
//    "1 minute" start the poll by keyboard; the running poll shows its bars and "End now".
//  - the channel page, under the player: the question, one button an answer with its live bar, the count and the time
//    left; a signed-in viewer votes by keyboard (pressed, "You voted for 2"); an anon votes too, as an opaque "anon:…"
//    voter, once OpenRestream counts anons (before that an anon reads "Sign in to vote here." and gets no buttons); the
//    result stays after the end.
//  - SPA navigation: the script runs once, the fragments come later. The channel page, then Go live (the studio's
//    fragment inserted): Ask everybody appears and opens; the studio, then a channel: its poll shows and takes a vote; a
//    studio fragment put in anew gets its button again.
// At 390 and 1280 px, light and dark: no sideways scroll, 44 px answers, a named region, buttons a screen reader names
// with their counts. OV_SHOTS=<dir> keeps the pictures. No request leaves this machine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('everybody-plays-chrome: skipped (no Chrome)'); process.exit(0); }
process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_POLLS = '1';
const say = console.log;
console.log = () => {};
console.warn = () => {};

const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const { BUILTIN_THEMES } = require(path.join(shared, 'builtin-themes.js'));
const { gotoReady } = require('./helpers/chrome-ready');
const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const who = async (req) => (req.headers['x-test-user'] ? db.getUserById(Number(req.headers['x-test-user'])) : null);
auth.requireAuth = async (req, res, next) => { req.user = await who(req); if (!req.user) return res.status(401).json({ error: 'Authentication required' }); next(); };
auth.optionalAuth = async (req, _res, next) => { req.user = await who(req); next(); };
const client = require('../server/openre/openre-client');
const polls = require('../server/polls/routes');

const root = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const POLL = 'pol_01J00000000000000000000002';

(async () => {
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (811, 'host', 'Host', 'x', 'streamer'), (812, 'fan', 'Fan', 'x', 'user')").run();
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (811, 'network', '811', 'usr_01J000000000000000000000HS'), (812, 'network', '812', 'usr_01J000000000000000000000FN')").run();
    await db.ensureChannel(811);
    const chan = await db.getChannelByUserId(811);
    const slotId = Number((await db.createManagedStream({ user_id: 811, channel_id: chan.id, title: 'Studio', slug: 'studio', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'k811' })).lastInsertRowid);
    await db.run('UPDATE managed_streams SET everybody_plays = true WHERE id = ?', [slotId]);
    const sid = Number((await db.run("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live) VALUES (811, ?, 'on air', 'webrtc', 1) RETURNING id", [slotId])).lastInsertRowid);

    let there = null;
    const votes = new Map();   // voter → choice, as OpenRestream counts them (each person once)
    let anonsCounted = false;   // an OpenRestream with anon votes says how many of the total are anons
    const view = () => { const options = there.options.map((o) => ({ ...o, votes: [...votes.values()].filter((c) => c === o.n).length + (o.chat || 0) }));
        return { ...there, options, total: options.reduce((a, o) => a + o.votes, 0), ...(anonsCounted ? { anons: [...votes.keys()].filter((v) => v.startsWith('anon:')).length } : {}) }; };
    client.streamForSlot = async () => ({ id: 'std_host' });
    client.request = async (method, p, opts = {}) => {
        if (p === '/api/v1/streams/std_host/polls/current') return { poll: there && view() };
        if (method === 'POST' && p === '/api/v1/streams/std_host/polls') {
            there = { id: POLL, question: opts.body.question, state: 'open', options: opts.body.options.map((label, i) => ({ n: i + 1, label, chat: i === 0 ? 3 : 1 })),
                ends_at: new Date(Date.now() + opts.body.seconds * 1000).toISOString(), ended_at: null };
            return { poll: view() };
        }
        if (p === `/api/v1/polls/${POLL}/votes`) { votes.set(opts.body.voter, opts.body.choice); return { counted: true, poll: view() }; }
        if (p === `/api/v1/polls/${POLL}/end`) { Object.assign(there, { state: 'ended', ended_at: new Date().toISOString() }); return { poll: view() }; }
        throw Object.assign(new Error('not found'), { status: 404 });
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { polls._reset(); next(); });   // every read fresh: the test does not wait out the shared 1.5 s
    app.use('/api/polls', polls.router);

    const STUDIO = '<div class="bc-controls" id="bc-live-section"><div class="bc-ctrl-buttons"><button class="bc-ctrl-btn" type="button">Clip</button></div></div>';
    const CHANNEL = '<div class="video-container" style="aspect-ratio:16/9;background:#000"></div><section class="ov-poll ch-poll" id="ch-poll" hidden></section>';
    const page = (kind, user) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/poll.css"></head><body><main style="padding:12px">
${kind === 'studio' ? STUDIO : CHANNEL}
</main><script>
var currentStreamId = ${sid};
var currentUser = ${user ? `{ id: ${user} }` : 'null'};
window.logins = 0;
function doLogin() { window.logins++; }
function getActiveStreamState() { return { streamData: { id: ${sid}, managed_stream_id: ${slotId} } }; }
async function api(url, opts = {}) {
    const r = await fetch('/api' + url, { method: opts.method || 'GET', headers: { 'content-type': 'application/json'${user ? `, 'x-test-user': '${user}'` : ''} },
        body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: r.status, message: data.error || 'Request failed', data };
    return data;
}
</script><script src="/everybody-plays.js"></script></body></html>`;

    const files = { '/style.css': 'css/style.css', '/poll.css': 'css/features/everybody-plays.css', '/everybody-plays.js': 'js/everybody-plays.js' };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://localhost');
        if (files[url.pathname] || url.pathname === '/kit.css') {
            res.writeHead(200, { 'content-type': url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css' });
            return res.end(url.pathname === '/kit.css' ? fs.readFileSync(path.join(shared, 'kit.css')) : read(files[url.pathname]));
        }
        if (url.pathname.startsWith('/api/')) return app(req, res);
        const theme = BUILTIN_THEMES.find((t) => t.id === url.searchParams.get('ov-try'));
        if (!['/studio', '/@host'].includes(url.pathname) || !theme) { res.writeHead(404); return res.end(); }
        const vars = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
        res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end(page(url.pathname === '/studio' ? 'studio' : 'channel', Number(url.searchParams.get('user')) || 0)
            .replace('<html>', `<html data-theme="${theme.id}" data-theme-mode="${theme.mode}">`).replace('</head>', `<style>:root{${vars}}</style></head>`));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    const shots = process.env.OV_SHOTS || null;

    async function visit(url, width, theme, look) {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width, height: 1100 });
        try {
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            if (width < 500) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
            await gotoReady(p, `${origin}${url}&ov-try=${theme}`, { timeout: 45000 });
            const pic = async (name) => {
                const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
                if (shots) fs.writeFileSync(path.join(shots, `${name}-${width}-${theme}.png`), Buffer.from(data, 'base64'));
                return { words: await p.evaluate('document.body.innerText'), sideways: await p.evaluate('document.documentElement.scrollWidth > innerWidth') };
            };
            return await look(p, pic);
        } finally { await p.close(); await ctx.dispose(); }
    }
    const until = (p, js, what) => h.eventually(async () => assert.ok(await p.evaluate(js), what), { timeout: 15000 })
        .catch(async (err) => { throw new Error(`${err.message}; errors: ${JSON.stringify(p.state.errors)}; page: ${await p.evaluate('document.body.innerText')}`); });
    const key = async (p, k, code, vk, text) => {
        await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(text ? { text, unmodifiedText: text } : {}) });
        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    };
    const type = async (p, words) => { for (const ch of words) await p.send('Input.dispatchKeyEvent', { type: 'char', text: ch }); };
    const tall = (p, sel) => p.evaluate(`[...document.querySelectorAll(${JSON.stringify(sel)})].filter((n) => n.getClientRects().length)
        .map((n) => { const r = n.getBoundingClientRect(); return [Math.round(r.height), r.left >= 0 && r.right <= innerWidth + 0.5]; })`);
    /** What a screen reader is told: role and name of every node in Chrome's accessibility tree. */
    const spoken = async (p) => (await p.send('Accessibility.getFullAXTree', {})).nodes.filter((n) => !n.ignored)
        .map((n) => [n.role && n.role.value, n.name && n.name.value, (n.properties || []).find((x) => x.name === 'pressed')?.value?.value]);

    try {
        for (const [width, theme] of [[390, 'paper'], [1280, 'vibe'], [390, 'vibe'], [1280, 'paper']]) {
            there = null; votes.clear();
            // ── The studio: Ask everybody, by keyboard ───────────────────────────────────────────
            await visit('/studio?user=811', width, theme, async (p, pic) => {
                await until(p, '!document.getElementById("bc-btn-poll").hidden', 'Ask everybody is offered once the slot is on');
                await p.evaluate('document.getElementById("bc-btn-poll").focus()');
                await key(p, 'Enter', 'Enter', 13, '\r');
                await until(p, 'document.activeElement && document.activeElement.name === "question"', 'the form opens at the question');
                assert.equal(await p.evaluate('document.getElementById("bc-btn-poll").getAttribute("aria-expanded")'), 'true');
                await type(p, 'Which map next?');
                await key(p, 'Tab', 'Tab', 9); await type(p, 'Left');
                await key(p, 'Tab', 'Tab', 9); await type(p, 'Right');
                const form = await pic('studio-form');
                assert.equal(form.sideways, false, `${width} px, ${theme}: no sideways scroll`);
                for (const w of ['Question', 'Answer 1', 'Answer 2', 'Add an answer', 'How long', '1 minute', '2 minutes', '5 minutes', 'Ask', 'Cancel']) assert.ok(form.words.includes(w), w);
                assert.equal(await p.evaluate('document.querySelector(".ov-poll-obs input").value'), `${origin}/obs/poll/host/studio`, 'the OBS overlay\'s address');
                assert.match(form.words, /add this link in OBS as a browser source, 1920 × 1080\.\s*Copy/);
                for (const [hgt, inside] of await tall(p, '.ov-poll-form input[type=text], .ov-poll-time label, .ov-poll-form .btn')) assert.ok(hgt >= 44 && inside, `${width} px: a ${hgt} px target`);
                await key(p, 'Enter', 'Enter', 13, '\r');
                await until(p, '!!document.querySelector(".ov-poll-end")', 'the running poll shows, with End now');
                const running = await pic('studio-running');
                assert.match(running.words, /Which map next\?/);
                assert.match(running.words, /On Twitch or Kick, type 1 or 2 in chat\./);
                assert.match(running.words, /1\. Left\s*3 votes, 75%/);
                assert.equal(there.question, 'Which map next?');
                assert.equal(Date.parse(there.ends_at) - Date.now() <= 60000, true, '1 minute, the first choice');
            });
            // ── The channel page: a signed-in viewer votes by keyboard ───────────────────────────
            await visit('/@host?user=812', width, theme, async (p, pic) => {
                await until(p, '!document.getElementById("ch-poll").hidden', 'the poll shows under the player');
                const shown = await pic('channel-open');
                assert.equal(shown.sideways, false, `${width} px, ${theme}: no sideways scroll`);
                assert.match(shown.words, /Which map next\?\s*Choose one\. On Twitch or Kick, type 1 or 2 in chat\./);
                assert.match(shown.words, /4 votes · [01]:\d\d left/);
                assert.doesNotMatch(shown.words, /guest|usr_|twitch:/i, 'no names, no ids');
                for (const [hgt, inside] of await tall(p, '.ov-poll-opt')) assert.ok(hgt >= 44 && inside, `${width} px: a ${hgt} px answer`);
                const region = await p.evaluate('document.getElementById("ch-poll").getAttribute("aria-labelledby")');
                assert.equal(await p.evaluate(`document.getElementById(${JSON.stringify(region)}).textContent`), 'Which map next?', 'the region is named by its question');
                await p.evaluate('document.querySelector(".ov-poll-opt[data-n=\\"2\\"]").focus()');
                await key(p, 'Enter', 'Enter', 13, '\r');
                await until(p, 'document.querySelector(".ov-poll-opt[data-n=\\"2\\"]").getAttribute("aria-pressed") === "true"', 'the vote is marked');
                const voted = await pic('channel-voted');
                assert.match(voted.words, /You voted for 2\. You can change it until the end\./);
                assert.match(voted.words, /2\. Right\s*2 votes, 40%/);
                assert.equal(await p.evaluate('document.activeElement.dataset.n'), '2', 'focus stays on the answer through the redraws');
                const tree = await spoken(p);
                assert.ok(tree.some(([role, name, pressed]) => role === 'button' && /2\. Right\s*2 votes, 40%/.test(name) && pressed === 'true'), `the reader hears the answer, its count and pressed: ${JSON.stringify(tree.filter(([r]) => r === 'button'))}`);
                assert.equal(await p.evaluate('document.querySelector("#ch-poll .ov-poll-say[role=status]").textContent'), 'You voted for 2. You can change it until the end.', 'said in a status');
                assert.ok(tree.some(([role, name]) => role === 'heading' && name === 'Which map next?'), 'the question is a heading');
            });
            // ── An OpenRestream without anon votes: an anon reads how to vote, no buttons ───────
            await visit('/@host?user=0', width, theme, async (p, pic) => {
                await until(p, '!document.getElementById("ch-poll").hidden', 'anons see the poll');
                const before = await pic('channel-anon-not-yet');
                assert.match(before.words, /Which map next\?\s*Sign in to vote here\. On Twitch or Kick, type 1 or 2 in chat\./);
                assert.equal(await p.evaluate('document.querySelectorAll("#ch-poll button.ov-poll-opt").length'), 0, 'no button that cannot count');
                assert.match(before.words, /1\. Left\s*3 votes, 60%/, 'the counts still show');
                assert.equal(before.sideways, false, `${width} px, ${theme}: no sideways scroll`);
            });
            // ── An anon votes with the buttons, by keyboard; no sign-in asked ───────────────────
            anonsCounted = true;
            await visit('/@host?user=0', width, theme, async (p, pic) => {
                await until(p, '!document.getElementById("ch-poll").hidden', 'anons see the poll');
                await p.evaluate('document.querySelector(".ov-poll-opt[data-n=\\"1\\"]").focus()');
                await key(p, 'Enter', 'Enter', 13, '\r');
                await until(p, 'document.querySelector(".ov-poll-opt[data-n=\\"1\\"]").getAttribute("aria-pressed") === "true"', 'the anon\'s vote is marked');
                const anon = await pic('channel-anon');
                assert.match(anon.words, /You voted for 1\. You can change it until the end\./);
                assert.match(anon.words, /1\. Left\s*4 votes, 67%/);
                assert.doesNotMatch(anon.words, /guest|Sign in/i);
                assert.equal(await p.evaluate('window.logins'), 0, 'nobody is asked to sign in');
                const anons = [...votes.keys()].filter((v) => /^anon:[A-Za-z0-9_-]{43}$/.test(v));
                assert.equal(anons.length, 1, `the anon counts once, as an opaque voter: ${[...votes.keys()]}`);
                for (const [hgt, inside] of await tall(p, '.ov-poll-opt')) assert.ok(hgt >= 44 && inside, `${width} px: a ${hgt} px answer`);
                assert.equal(anon.sideways, false, `${width} px, ${theme}: no sideways scroll`);
                // The streamer ends it: the result stays, with no buttons.
                Object.assign(there, { state: 'ended', ended_at: new Date().toISOString() });
                await until(p, 'document.body.innerText.includes("Left wins with 4 of 6 votes.")', 'the result');
                assert.equal(await p.evaluate('document.querySelectorAll("#ch-poll button.ov-poll-opt").length'), 0, 'no answers to press after the end');
                await pic('channel-result');
            });
            anonsCounted = false;
        }

        // ── SPA navigation: the script ran on one page, the other's fragment comes later ────────────
        there = null; votes.clear();
        const insert = (p, where, html) => p.evaluate(`history.pushState({}, '', ${JSON.stringify(where)}); document.querySelector('main').insertAdjacentHTML('beforeend', ${JSON.stringify(html)})`);
        await visit('/@host?user=811', 1280, 'vibe', async (p) => {
            await until(p, 'document.readyState === "complete" && !document.getElementById("bc-btn-poll")', 'the channel page alone: no studio yet');
            await insert(p, '/broadcast', STUDIO);   // Go live: navigate('/broadcast') inserts the studio's fragment
            await until(p, '!!document.getElementById("bc-btn-poll") && !document.getElementById("bc-btn-poll").hidden', 'Ask everybody, after channel → studio');
            await p.evaluate('document.getElementById("bc-btn-poll").click()');
            await until(p, 'document.activeElement && document.activeElement.name === "question"', 'its form opens');
            assert.equal(await p.evaluate('document.querySelectorAll("#bc-btn-poll").length'), 1, 'one button');
            // The fragment put in anew (the studio drawn again): the new one gets its button.
            await p.evaluate('document.getElementById("bc-live-section").remove()');
            await insert(p, '/broadcast', STUDIO);
            await until(p, '!!document.getElementById("bc-btn-poll") && !document.getElementById("bc-btn-poll").hidden', 'Ask everybody again in a new fragment');
            assert.equal(await p.evaluate('document.querySelectorAll("#bc-btn-poll, #bc-poll-panel").length'), 2, 'one button and one panel');
        });
        there = { id: POLL, question: 'Which map next?', state: 'open', options: [{ n: 1, label: 'Left', chat: 3 }, { n: 2, label: 'Right', chat: 1 }],
            ends_at: new Date(Date.now() + 60000).toISOString(), ended_at: null };
        await visit('/studio?user=811', 1280, 'vibe', async (p) => {
            await until(p, '!document.getElementById("bc-btn-poll").hidden', 'the studio first');
            await p.evaluate('history.pushState({}, "", "/")');
            await insert(p, '/@host', CHANNEL);   // then a channel: its fragment under the player
            await until(p, '!document.getElementById("ch-poll").hidden', 'the poll shows, after studio → channel');
            await p.evaluate('document.querySelector("#ch-poll .ov-poll-opt[data-n=\\"2\\"]").click()');
            await until(p, 'document.querySelector("#ch-poll .ov-poll-opt[data-n=\\"2\\"]").getAttribute("aria-pressed") === "true"', 'and takes a vote');
            assert.ok(votes.has('usr_01J000000000000000000000HS'), 'counted as the signed-in streamer');
        });
        say('everybody-plays-chrome: ok');
    } finally {
        await browser.close();
        server.close();
    }
    process.exit(0);
})().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1); });
