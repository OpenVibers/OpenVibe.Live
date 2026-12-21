'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const browser = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { localChromeArgs } = require('./helpers/chrome-ready');

const source = 'https://static-cdn.jtvnw.net/';
const pageHtml = `<!doctype html><html lang="en"><head><title>The Rundown</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><script src="/theme-loader.js"></script>
<link rel="stylesheet" href="/rundown.css"></head><body><main id="rundown-root"><h1>The Rundown</h1>
<a href="/rundown/topics">Every topic</a><div id="cards"></div></main>
<script src="/rundown.js"></script><script>
const alice = {username: 'alice', display_name: 'Alice', avatar_url: ${JSON.stringify(source + 'avatar-ok.png')}};
const bob = {username: 'bob', display_name: 'Bob', avatar_url: ${JSON.stringify(source + 'avatar-missing.png')}};
const hazel = {username: 'hazel', display_name: 'Hazel', avatar_url: 'https://openvibe.media/o/med_test'};
const topic = {kind: 'tech', title: 'Live production', slug: 'live-production', people: [alice, bob], streamers: 2, takes: 2};
document.querySelector('#cards').innerHTML = _rdOnAir([{user: alice}, {user: bob}])
    + _rdTrending([topic]) + _rdTopicCard(topic) + _rdAv(bob, 56) + _rdFace(alice, 48)
    + '<template id="first-party">' + _rdFace(hazel) + '</template>';
</script></body></html>`;

const assets = {
    '/theme-loader.js': [shared.path('theme-loader.js'), 'text/javascript'],
    '/rundown.js': [path.join(__dirname, '../public/js/rundown.js'), 'text/javascript'],
    '/rundown.css': [path.join(__dirname, '../public/css/features/rundown.css'), 'text/css'],
};
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https://openvibe.media");
    if (assets[url.pathname]) {
        const [file, type] = assets[url.pathname];
        res.setHeader('Content-Type', type);
        return res.end(fs.readFileSync(file));
    }
    if (url.pathname === '/rundown') {
        res.setHeader('Content-Type', 'text/html');
        return res.end(pageHtml);
    }
    if (url.pathname === '/api/img-proxy' && url.searchParams.get('url') === source + 'avatar-ok.png') {
        res.setHeader('Content-Type', 'image/svg+xml');
        return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="teal"/></svg>');
    }
    res.statusCode = 404;
    res.end();
});

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
        console.log('rundown-avatar-chrome: skipped (no Chrome)');
        return;
    }
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    let chrome;
    try {
        chrome = await browser.launch({ args: localChromeArgs });
        for (const width of [390, 1280]) {
            const context = await chrome.newContext();
            const page = await browser.openPage(chrome, context, { width, height: 900 });
            try {
                for (const [theme, mode] of [['paper', 'light'], ['vibe', 'dark']]) {
                    const label = width + 'px ' + theme;
                    await page.goto(base + '/rundown?ov-try=' + theme);
                    const urls = await page.evaluate("Array.from(document.images, (image) => image.getAttribute('src'))");
                    assert.equal(urls.length >= 4, true, label + ' renders each picture');
                    assert.ok(urls.every((url) => url.startsWith('/api/img-proxy?')), label + ' keeps legacy pictures on the allowed origin');
                    await browser.eventually(async () => {
                        const got = await page.evaluate(`({
                            mode: document.documentElement.dataset.themeMode,
                            pictures: [...document.images].map((image) => image.naturalWidth),
                            initials: [...document.querySelectorAll('.rd-onair-i[aria-hidden], .rd-stack i > span, a.rd-av > span')].map((el) => el.textContent),
                            firstParty: document.querySelector('#first-party').content.querySelector('img').getAttribute('src'),
                            fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
                        })`);
                        assert.equal(got.mode, mode, label + ' uses the selected theme');
                        assert.deepEqual(got.pictures, [32, 32, 32, 32], label + ' loads four avatars');
                        assert.deepEqual(got.initials, ['B', 'B', 'B', 'B'], label + ' shows initials for failed avatars');
                        assert.equal(got.firstParty, 'https://openvibe.media/o/med_test', label + ' keeps Media avatars direct');
                        assert.ok(got.fits, label + ' keeps the page within its viewport');
                    });
                    const keepsReplacement = await page.evaluate(`(() => {
                        const oldPicture = document.querySelector('img.rd-onair-i');
                        const newPicture = oldPicture.cloneNode();
                        oldPicture.replaceWith(newPicture);
                        oldPicture.dispatchEvent(new Event('error'));
                        return document.querySelector('img.rd-onair-i') === newPicture;
                    })()`);
                    assert.ok(keepsReplacement, label + ' ignores a late error after the picture was replaced');
                }
            } finally {
                await page.close();
                await context.dispose();
            }
        }

        const context = await chrome.newContext();
        const page = await browser.openPage(chrome, context, { width: 390, height: 900, js: false });
        try {
            await page.goto(base + '/rundown');
            assert.equal(await page.evaluate("document.querySelector('main a').getAttribute('href')"), '/rundown/topics');
        } finally {
            await page.close();
            await context.dispose();
        }
        console.log('rundown-avatar-chrome: the proxy loads legacy avatars and failed images leave readable initials');
    } finally {
        if (chrome) await chrome.close();
        server.close();
    }
})().catch((error) => { console.error(error); process.exitCode = 1; });
