'use strict';
// Crawler views (Task 11, 12-16): a crawler fetching a recording or clip page on Live sends one Media bot event
// (ref media:vod|clip:<id>, how 'bot', agent, seconds 0) with Live's service token; one per agent/item/hour; a
// person's browser sends none; a Media outage is silent and never slows the 301.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const GOOGLE = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/156.0.0.0 Safari/537.36';
const BING = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36';
const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

(async () => {
    let failures = 0;
    const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n    ${err.stack}`); } };

    // ── media-client.recordBotView: the one POST, the service token, the hour window, silent failure ──
    const media = require('../server/media-client');
    const tick = () => new Promise((r) => setImmediate(r));

    await check('recordBotView POSTs one bot event with the service token, once per agent, item and hour', async () => {
        media._reset();
        const calls = [];
        let clock = 1_700_000_000_000;
        const fetchImpl = async (url, init = {}) => {
            calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
            return { ok: true, status: 200 };
        };
        const opts = { fetchImpl, authorization: 'svc_test_token', now: () => clock };
        assert.strictEqual(await media.recordBotView('vod', '12', 'Googlebot', opts), true);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].url, `${media.MEDIA_URL}/api/v1/views`);
        assert.strictEqual(calls[0].method, 'POST');
        assert.strictEqual(calls[0].headers.Authorization, 'Bearer svc_test_token', "Live's service token");
        assert.strictEqual(calls[0].headers['Content-Type'], 'application/json');
        assert.deepStrictEqual(calls[0].body, {
            events: [{ ref: { service: 'media', kind: 'vod', id: '12' }, how: 'bot', agent: 'Googlebot', seconds: 0 }],
        });
        assert.strictEqual(await media.recordBotView('vod', '12', 'Googlebot', opts), false, 'same agent and item inside the hour');
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(await media.recordBotView('vod', '12', 'Bingbot', opts), true, 'another agent');
        assert.strictEqual(await media.recordBotView('clip', '12', 'Googlebot', opts), true, 'another kind');
        assert.strictEqual(await media.recordBotView('vod', '77', 'Googlebot', opts), true, 'another item');
        clock += media.BOT_VIEW_GAP_MS + 1;
        assert.strictEqual(await media.recordBotView('vod', '12', 'Googlebot', opts), true, 'an hour later sends again');
        assert.strictEqual(calls.length, 5);
        assert.strictEqual(await media.recordBotView('live', '12', 'Googlebot', opts), false, 'only vod and clip');
        assert.strictEqual(await media.recordBotView('vod', 'abc', 'Googlebot', opts), false, 'only numeric ids');
        assert.strictEqual(calls.length, 5);
    });

    await check('a Media outage changes nothing: recordBotView never throws and answers false', async () => {
        media._reset();
        const refused = await media.recordBotView('vod', '31', 'Googlebot', {
            fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); }, authorization: 'svc_test_token',
        });
        assert.strictEqual(refused, false);
        const down = await media.recordBotView('clip', '32', 'Googlebot', {
            fetchImpl: async () => ({ ok: false, status: 503 }), authorization: 'svc_test_token',
        });
        assert.strictEqual(down, false);
    });

    // ── bot-views: crawler detection and the fire-and-forget hook ──
    const botViews = require('../server/web/bot-views');

    await check('every named crawler and link previewer gets a short agent; a browser gets none', async () => {
        const cases = [
            [GOOGLE, 'Googlebot'], [BING, 'bingbot'], ['GPTBot/1.0', 'GPTBot'], ['ClaudeBot/1.0', 'ClaudeBot'],
            ['Discordbot/2.0', 'Discordbot'], ['Twitterbot/1.0', 'Twitterbot'], ['facebookexternalhit/1.1', 'facebookexternalhit'],
            ['Slackbot-LinkExpanding 1.0', 'Slackbot'], ['TelegramBot (like TwitterBot)', 'TelegramBot'], ['SomeNewBot/1.0', 'SomeNewBot'],
        ];
        for (const [ua, agent] of cases) assert.strictEqual(botViews.crawlerAgent(ua), agent, ua);
        assert.strictEqual(botViews.crawlerAgent(BROWSER), null, 'a person\'s browser is never a bot');
        assert.strictEqual(botViews.crawlerAgent(''), null);
    });

    await check('noteBotView fires once per agent and item an hour and never throws on a failed send', async () => {
        botViews._reset();
        const sent = [];
        let clock = 1_700_000_000_000;
        const req = (ua) => ({ method: 'GET', headers: { 'user-agent': ua } });
        const send = async (...args) => { sent.push(args); };
        assert.strictEqual(botViews.noteBotView(req(GOOGLE), 'vod', '12', { send, now: () => clock }), true);
        await tick();
        assert.deepStrictEqual(sent, [['vod', '12', 'Googlebot']]);
        assert.strictEqual(botViews.noteBotView(req(GOOGLE), 'vod', '12', { send, now: () => clock }), false, 'second fetch in the hour is skipped');
        await tick();
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(botViews.noteBotView(req(BROWSER), 'vod', '12', { send, now: () => clock }), false, 'a browser sends nothing');
        assert.strictEqual(botViews.noteBotView(req(GOOGLE), 'vod', '13', { send, now: () => clock }), true, 'another item');
        await tick();
        assert.strictEqual(sent.length, 2);
        // The sender rejecting is swallowed (fire and forget).
        assert.strictEqual(botViews.noteBotView(req(GOOGLE), 'clip', '99', { send: async () => { throw new Error('Media down'); }, now: () => clock }), true);
        await tick();
    });

    // ── the video handover (/vod/:id, /clip/:id) calls it for crawlers, not for browsers ──
    await check('a crawler gets the same 301 and queues one bot view; a browser queues none', async () => {
        const mediaPath = require.resolve('../server/media-client');
        const savedMedia = require.cache[mediaPath];
        const calls = [];
        require.cache[mediaPath] = {
            id: mediaPath, filename: mediaPath, loaded: true,
            exports: { BOT_VIEW_GAP_MS: 60 * 60 * 1000, recordBotView: async (...args) => { calls.push(args); return true; } },
        };
        const botPath = require.resolve('../server/web/bot-views');
        const savedBot = require.cache[botPath];
        delete require.cache[botPath];
        try {
            const app = express();
            require('../server/web/video-handover').register(app);
            app.use((req, res) => res.status(404).send('live 404'));
            const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
            try {
                const port = server.address().port;
                const get = (p, ua) => new Promise((resolve, reject) => {
                    const r = http.get({ host: '127.0.0.1', port, path: p, headers: { 'user-agent': ua } }, (res) => { res.resume(); resolve({ status: res.statusCode, location: res.headers.location || null }); });
                    r.on('error', reject);
                });
                let r = await get('/vod/12', GOOGLE);
                assert.deepStrictEqual(r, { status: 301, location: 'https://openvibe.video/v/12' });
                await tick();
                assert.deepStrictEqual(calls, [['vod', '12', 'Googlebot']]);
                r = await get('/vod/12', BROWSER);
                assert.strictEqual(r.status, 301);
                await tick();
                assert.strictEqual(calls.length, 1, 'a browser adds nothing');
                r = await get('/clip/7?t=95', BING);
                assert.deepStrictEqual(r, { status: 301, location: 'https://openvibe.video/c/7?t=95' });
                await tick();
                assert.deepStrictEqual(calls[1], ['clip', '7', 'bingbot']);
                assert.strictEqual((await get('/vod/abc', GOOGLE)).status, 404);
                await tick();
                assert.strictEqual(calls.length, 2, 'not an id: nothing');
            } finally { server.close(); }
        } finally {
            if (savedMedia) require.cache[mediaPath] = savedMedia; else delete require.cache[mediaPath];
            if (savedBot) require.cache[botPath] = savedBot; else delete require.cache[botPath];
        }
        // The SEO renderer also hands VOD/clip paths to the same hook (for a path that reaches it).
        const seo = fs.readFileSync(path.join(__dirname, '..', 'server', 'seo', 'pages.js'), 'utf8');
        assert.match(seo, /botItem[\s\S]{0,200}noteBotView\(req,/);
    });

    if (failures) { console.error(`${failures} bot-view check(s) failed`); process.exit(1); }
    console.log('bot views: ok');
})().catch((err) => { console.error(err); process.exit(1); });
