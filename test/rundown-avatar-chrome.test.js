'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const sharp = require('sharp');
const avatarFiles = require('../server/media/avatar-files');
const imageProxy = require('../server/media/external-image-proxy');
const egress = require('../server/net/egress');
const browser = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const shared = require('openvibe-shared/files');
const { localChromeArgs } = require('./helpers/chrome-ready');

const source = 'https://static-cdn.jtvnw.net/';
const fileAvatar = '/f/79f4d7da9e6a-avatar-upload';
const mediaOrigin = 'https://openvibe.media';
const mediaFileAvatar = mediaOrigin + fileAvatar;
const mediaObjectAvatar = mediaOrigin + '/o/med_test';
const diskAvatar = '/data/avatars/avatar-42-1734200000000.png';
const avatarImage = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="teal"/></svg>';
const lena = { username: 'lena', display_name: 'Lena', avatar_url: fileAvatar };
const max = { username: 'max', display_name: 'Max', avatar_url: diskAvatar };
const pageHtml = `<!doctype html><html lang="en"><head><title>The Rundown</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><script src="/theme-loader.js"></script>
<link rel="stylesheet" href="/rundown.css"></head><body><main id="rundown-root"><h1>The Rundown</h1>
<a href="/rundown/topics">Every topic</a><div id="cards"></div><div id="profile"></div></main>
<script src="/rundown.js"></script><script>
const alice = {username: 'alice', display_name: 'Alice', avatar_url: ${JSON.stringify(source + 'avatar-ok.png')}};
const bob = {username: 'bob', display_name: 'Bob', avatar_url: ${JSON.stringify(source + 'avatar-missing.png')}};
const hazel = {username: 'hazel', display_name: 'Hazel', avatar_url: ${JSON.stringify(mediaObjectAvatar)}};
const lena = ${JSON.stringify(lena)};
const max = ${JSON.stringify(max)};
const topic = {kind: 'tech', title: 'Live production', slug: 'live-production', people: [alice, bob, lena, max], streamers: 4, takes: 4};
document.querySelector('#cards').innerHTML = _rdOnAir([{user: alice}, {user: bob}, {user: lena}])
    + _rdTrending([topic]) + _rdTopicCard(topic) + _rdAv(bob, 56) + _rdFace(alice, 48) + _rdAv(max, 56)
    + _rdEpisodeCard({stream_id: 4, user: lena, title: 'An episode', aired_at: '2026-12-20T20:00:00Z'})
    + '<div id="first-party">' + _rdFace(hazel) + '</div>'
    + '<template id="unapproved">' + ['', '/f/', '/about', '//example.invalid/avatar.png'].map((avatar_url) =>
        _rdFace({username: 'zara', avatar_url})).join('') + '</template>';
const api = (url) => fetch('/api' + url).then((response) => response.json());
_rdStreamer(document.querySelector('#profile'), 'lena');
</script></body></html>`;

const assets = {
    '/theme-loader.js': [shared.path('theme-loader.js'), 'text/javascript'],
    '/rundown.js': [path.join(__dirname, '../public/js/rundown.js'), 'text/javascript'],
    '/rundown.css': [path.join(__dirname, '../public/css/features/rundown.css'), 'text/css'],
};
function serveFixture(req, res) {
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
    if (url.pathname === '/api/rundown/s/lena') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ user: lena, episodes: [], topics: [], lines: [], crossovers: [] }));
    }
    res.statusCode = 404;
    res.end();
}

async function fixture() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rundown-avatars-'));
    try {
        const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'teal' } }).png().toBuffer();
        fs.writeFileSync(path.join(directory, path.basename(diskAvatar)), image);
        const app = express();
        app.use('/data/avatars', avatarFiles(directory));
        app.use('/api/img-proxy', imageProxy);
        app.use(serveFixture);

        const fetchBuffer = egress.fetchBuffer;
        // Use the production proxy up to its outbound image fetch. Everything stays on loopback.
        egress.fetchBuffer = async (url) => {
            assert.ok([source + 'avatar-ok.png', source + 'avatar-missing.png'].includes(url));
            return url === source + 'avatar-ok.png'
                ? { status: 200, headers: { 'content-type': 'image/png' }, body: image }
                : { status: 404 };
        };
        try {
            const server = await new Promise((resolve, reject) => {
                const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
                listening.once('error', reject);
            });
            return {
                base: 'http://127.0.0.1:' + server.address().port,
                close: async () => {
                    egress.fetchBuffer = fetchBuffer;
                    await new Promise((resolve) => server.close(resolve));
                    fs.rmSync(directory, { recursive: true, force: true });
                },
            };
        } catch (error) {
            egress.fetchBuffer = fetchBuffer;
            throw error;
        }
    } catch (error) {
        fs.rmSync(directory, { recursive: true, force: true });
        throw error;
    }
}

async function stubMediaAvatars(page) {
    const urls = [mediaFileAvatar, mediaObjectAvatar];
    page.on('Fetch.requestPaused', ({ requestId }) => {
        page.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'image/svg+xml' }],
            body: Buffer.from(avatarImage).toString('base64'),
        }).catch(() => {});
    });
    await page.send('Fetch.enable', { patterns: urls.map((urlPattern) => ({ urlPattern, resourceType: 'Image' })) });
}

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
        console.log('rundown-avatar-chrome: skipped (no Chrome)');
        return;
    }
    const { base, close } = await fixture();
    let chrome;
    try {
        for (const route of [diskAvatar, '/api/img-proxy?url=' + encodeURIComponent(source + 'avatar-ok.png')]) {
            const response = await fetch(base + route);
            assert.equal(response.status, 200, route);
            assert.equal(response.headers.get('content-type'), 'image/png', route);
            assert.equal(response.headers.get('x-content-type-options'), 'nosniff', route);
            assert.equal(response.headers.get('content-disposition'), 'inline', route + ' displays the image inline');
            await response.arrayBuffer();
        }
        chrome = await browser.launch({ args: localChromeArgs });
        for (const width of [390, 1280]) {
            const context = await chrome.newContext();
            const page = await browser.openPage(chrome, context, { width, height: 900 });
            try {
                await stubMediaAvatars(page);
                const themes = BUILTIN_THEMES.filter(({ id }) => id === 'paper' || id === 'vibe');
                assert.deepEqual(themes.map(({ id }) => id).sort(), ['paper', 'vibe'], 'both review themes are available');
                for (const { id: theme, mode, variables } of themes) {
                    const label = width + 'px ' + theme;
                    await page.goto(base + '/rundown?ov-try=' + theme);
                    const paint = await page.evaluate(`(() => {
                        const root = document.documentElement;
                        const sample = document.createElement('div');
                        sample.style.backgroundColor = ${JSON.stringify(variables['--bg-primary'])};
                        document.body.append(sample);
                        const result = {
                            id: root.getAttribute('data-ov-trying'),
                            mode: root.dataset.themeMode,
                            canvas: getComputedStyle(root).backgroundColor,
                            expectedCanvas: getComputedStyle(sample).backgroundColor,
                        };
                        sample.remove();
                        return result;
                    })()`);
                    assert.equal(paint.id, theme, label + ' applies the requested built-in theme');
                    assert.equal(paint.mode, mode, label + ' uses the selected theme mode');
                    assert.equal(paint.canvas, paint.expectedCanvas, label + ' paints the theme canvas');
                    const urls = await page.evaluate("Array.from(document.images, (image) => image.getAttribute('src'))");
                    assert.equal(urls.length >= 4, true, label + ' renders each picture');
                    assert.ok(urls.every((url) => url.startsWith('/api/img-proxy?')
                        || [mediaFileAvatar, mediaObjectAvatar, diskAvatar].includes(url)),
                    label + ' resolves legacy file uploads to Media and keeps disk avatars on Live');
                    await browser.eventually(async () => {
                        const got = await page.evaluate(`(() => {
                            const file = ${JSON.stringify(mediaFileAvatar)};
                            const disk = ${JSON.stringify(diskAvatar)};
                            const loaded = (selector, src) => document.querySelector(selector + ' img[src="' + src + '"]')?.naturalWidth ?? 0;
                            return {
                                proxied: [...document.querySelectorAll('img[src^="/api/img-proxy?"]')].map((image) => image.naturalWidth),
                                uploadViews: ['.rd-onair', '.rd-episode', '.rd-streamer-head', '.rd-trend-box', '.rd-topic-card'].map((view) => loaded(view, file)),
                                diskUpload: loaded('.rd-trend-box', disk),
                                initials: [...document.querySelectorAll('.rd-onair-i[aria-hidden], .rd-stack i > span, a.rd-av > span')].map((el) => el.textContent),
                                firstParty: loaded('#first-party', ${JSON.stringify(mediaObjectAvatar)}),
                                unapproved: [...document.querySelector('#unapproved').content.querySelectorAll('.rd-av > span')].map((el) => el.textContent),
                                fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
                            };
                        })()`);
                        assert.deepEqual(got.uploadViews, [32, 32, 32, 32, 32], label + ' loads the saved upload on air, in cards and stacks, and on the profile');
                        assert.equal(got.diskUpload, 32, label + ' loads older Live avatars');
                        assert.deepEqual(got.proxied, [32, 32, 32, 32], label + ' loads all four Twitch avatars through the proxy');
                        assert.deepEqual(got.initials, ['B', 'B', 'B', 'B'], label + ' shows initials for failed avatars');
                        assert.equal(got.firstParty, 32, label + ' loads direct Media avatars');
                        assert.deepEqual(got.unapproved, ['Z', 'Z', 'Z', 'Z'], label + ' shows initials for missing and unapproved relative paths');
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
        console.log('rundown-avatar-chrome: saved uploads and proxied avatars load, and failed images leave readable initials');
    } finally {
        if (chrome) await chrome.close();
        await close();
    }
})().catch((error) => { console.error(error); process.exitCode = 1; });
