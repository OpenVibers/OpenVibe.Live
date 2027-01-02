'use strict';
// The poll overlay for OBS (public/obs/poll.html at /obs/poll/<username>[/<slot>]) in Chrome at 1920 x 1080 and 1280 x 720,
// drawn from the real /api/polls routes (OpenRestream faked):
//  - nothing at all while no poll runs, on a transparent ground;
//  - the running poll enters with a short motion (a fade only on Calm, none on Off), its bars large and in proportion,
//    "Type 1 or 2 in chat", the count and the time left, inside the frame;
//  - after the end the result for 15 s, then nothing;
//  - it never asks faster than every 2 s, and not again once the server says polls are off.
// OV_SHOTS=<dir> keeps the pictures. No request leaves this machine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('poll-overlay-chrome: skipped (no Chrome)'); process.exit(0); }
process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_POLLS = '1';
const say = console.log;
console.log = () => {};
console.warn = () => {};

const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const { gotoReady } = require('./helpers/chrome-ready');
const db = require('../server/db/database');
const client = require('../server/openre/openre-client');
require('../server/chat/chat-delivery').messageOutcome = async () => ({ ok: true, status: 200, id: 1, terminal: false });   // the chat lines: everybody-plays-anons.test.js
const polls = require('../server/polls/routes');

const POLL = 'pol_01J00000000000000000000005';

(async () => {
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (831, 'caster', 'Caster', 'x', 'streamer')").run();
    await db.ensureChannel(831);
    const chan = await db.getChannelByUserId(831);
    const slotId = Number((await db.createManagedStream({ user_id: 831, channel_id: chan.id, title: 'Cast', slug: 'cast', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'k831' })).lastInsertRowid);
    await db.run('UPDATE managed_streams SET everybody_plays = true WHERE id = ?', [slotId]);
    await db.run("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live) VALUES (831, ?, 'cast', 'webrtc', 1)", [slotId]);

    let there = null;
    client.streamForSlot = async () => ({ id: 'std_caster' });
    client.request = async (method, p) => {
        if (method === 'GET' && p === '/api/v1/streams/std_caster/polls/current') return { poll: there };
        throw Object.assign(new Error('not found'), { status: 404 });
    };
    const running = () => ({ id: POLL, question: 'Which map next?', state: 'open', total: 41, ends_at: new Date(Date.now() + 90000).toISOString(), ended_at: null,
        options: [{ n: 1, label: 'Dust', votes: 26 }, { n: 2, label: 'Inferno', votes: 15 }] });

    const express = require('express');
    const app = express();
    app.use(express.json());
    const reads = [];
    app.use('/api/polls/channel', (req, _res, next) => { reads.push(Date.now()); polls._reset(); next(); });
    app.use('/api/polls', polls.router);
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname.startsWith('/api/')) return app(req, res);
        if (url.pathname === '/shared/theme-loader.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(shared, 'theme-loader.js'))); }
        if (/^\/obs\/poll\/caster(\/cast)?$/.test(url.pathname)) {
            res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' });
            return res.end(fs.readFileSync(path.join(__dirname, '..', 'public', 'obs', 'poll.html')));
        }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    const shots = process.env.OV_SHOTS || null;

    async function visit(url, [width, height], look) {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width, height });
        try {
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
            // The page's clock, movable: the 15 s of the result are not waited out.
            await p.send('Page.addScriptToEvaluateOnNewDocument', { source: '(() => { const real = Date.now.bind(Date); window.__shift = 0; Date.now = () => real() + window.__shift; })();' });
            reads.length = 0;
            await gotoReady(p, `${origin}${url}`, { timeout: 45000 });
            const pic = async (name) => {
                if (!shots) return;
                const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(shots, `poll-overlay-${name}-${width}.png`), Buffer.from(data, 'base64'));
            };
            return await look(p, pic);
        } finally { await p.close(); await ctx.dispose(); }
    }
    const until = (p, js, what, timeout = 15000) => h.eventually(async () => assert.ok(await p.evaluate(js), what), { timeout })
        .catch(async (err) => { throw new Error(`${err.message}; errors: ${JSON.stringify(p.state.errors)}; page: ${await p.evaluate('document.body.innerText')}`); });
    const spaced = (what) => { for (let i = 1; i < reads.length; i++) assert.ok(reads[i] - reads[i - 1] >= 1900, `${what}: a read ${reads[i] - reads[i - 1]} ms after the last`); };

    try {
        for (const size of [[1920, 1080], [1280, 720]]) {
            const [width, height] = size;
            there = null;
            await visit('/obs/poll/caster/cast', size, async (p, pic) => {
                // ── No poll: nothing drawn, a transparent ground ──────────────────────────────────
                await until(p, 'true', 'loaded');
                await h.eventually(async () => assert.ok(reads.length >= 1, 'asked once'), { timeout: 10000 });
                assert.equal(await p.evaluate('document.getElementById("pl-stage").childElementCount'), 0, 'nothing without a poll');
                assert.deepEqual(await p.evaluate('[getComputedStyle(document.documentElement).backgroundColor, getComputedStyle(document.body).backgroundColor]'),
                    ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'], 'a transparent ground');
                // ── A poll starts: it enters, large and in proportion ─────────────────────────────
                there = running();
                await until(p, '!!document.querySelector(".pl")', 'the running poll enters');
                assert.equal(await p.evaluate('getComputedStyle(document.querySelector(".pl")).animationName'), 'plIn', 'a short entrance');
                await until(p, 'document.querySelector(".pl").getAnimations().every((a) => a.playState === "finished")', 'the entrance ends');
                await p.evaluate('new Promise((r) => setTimeout(r, 500))');   // the bars' own width transition
                await pic('running');
                const box = await p.evaluate(`(() => { const c = document.querySelector('.pl').getBoundingClientRect();
                    const rows = [...document.querySelectorAll('.pl-opt')].map((o) => [o.getBoundingClientRect().height, o.querySelector('.pl-bar').getBoundingClientRect().width / o.getBoundingClientRect().width]);
                    return { left: c.left, right: c.right, top: c.top, bottom: c.bottom, q: parseFloat(getComputedStyle(document.querySelector('.pl-q')).fontSize),
                        opt: parseFloat(getComputedStyle(document.querySelector('.pl-opt')).fontSize), rows, words: document.body.innerText }; })()`);
                assert.ok(box.left >= 0 && box.top >= 0 && box.right <= width && box.bottom <= height, `${width}: inside the frame ${JSON.stringify(box)}`);
                assert.ok(box.q >= width * 0.019 && box.opt >= width * 0.015, `${width}: large words (${box.q} px, ${box.opt} px)`);
                assert.ok(box.opt >= 20, `${width}: answers readable on a stream (${box.opt} px)`);
                assert.ok(Math.abs(box.rows[0][1] - 0.63) < 0.02 && Math.abs(box.rows[1][1] - 0.37) < 0.02, `bars in proportion ${JSON.stringify(box.rows)}`);
                assert.ok(box.rows.every(([hgt]) => hgt >= width * 0.03), 'tall bars');
                assert.match(box.words, /Which map next\?\s*1\. Dust\s*63%\s*2\. Inferno\s*37%\s*Type 1 or 2 in chat · 41 votes · 1:\d\d left/);
                assert.doesNotMatch(box.words, /guest|usr_|anon:/i);
                // ── The end: the result for 15 s, then nothing ────────────────────────────────────
                there = { ...there, state: 'ended', ended_at: new Date().toISOString() };
                await until(p, 'document.body.innerText.includes("Dust wins with 26 of 41 votes.")', 'the result');
                await pic('result');
                await p.evaluate('window.__shift = 10000');
                await p.evaluate('new Promise((r) => setTimeout(r, 1500))');
                assert.ok(await p.evaluate('!!document.querySelector(".pl")'), 'still there after 10 s');
                await p.evaluate('window.__shift = 16000');
                await until(p, 'document.getElementById("pl-stage").childElementCount === 0', 'gone after 15 s', 5000);
                spaced(`${width}`);
            });
        }
        // ── Calm fades only; Off does not move ──────────────────────────────────────────────────
        there = running();
        await visit('/obs/poll/caster?motion=calm', [1280, 720], async (p) => {
            await until(p, '!!document.querySelector(".pl")', 'calm: the poll shows');
            assert.equal(await p.evaluate('getComputedStyle(document.querySelector(".pl")).animationName'), 'plFadeIn', 'calm: a fade, no travel');
        });
        await visit('/obs/poll/caster?motion=off', [1280, 720], async (p) => {
            await until(p, '!!document.querySelector(".pl")', 'off: the poll shows');
            assert.deepEqual(await p.evaluate('[getComputedStyle(document.querySelector(".pl")).animationName, document.querySelector(".pl").getAnimations().length]'), ['none', 0], 'off: nothing moves');
            there = null;
            await until(p, 'document.getElementById("pl-stage").childElementCount === 0', 'off: it leaves at once');
            spaced('off');
        });
        // ── Polls off on the server: one read, then none ────────────────────────────────────────
        delete process.env.LIVE_POLLS;
        await visit('/obs/poll/caster', [1280, 720], async (p) => {
            await h.eventually(async () => assert.ok(reads.length >= 1), { timeout: 10000 });
            await p.evaluate('new Promise((r) => setTimeout(r, 5500))');
            assert.equal(reads.length, 1, 'nothing asked again while LIVE_POLLS is off');
            assert.equal(await p.evaluate('document.getElementById("pl-stage").childElementCount'), 0);
        });
        say('poll-overlay-chrome: ok');
    } finally {
        await browser.close();
        server.close();
    }
    process.exit(0);
})().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1); });
