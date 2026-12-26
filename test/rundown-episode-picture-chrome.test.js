'use strict';
/**
 * The Rundown's episode pictures, drawn: the episode index (both the episodes view and the plain feed), the episode
 * page and the streamer's episode list each show the episode's own finished picture, at 390 and 1280 px, in a dark
 * and a light theme.
 *
 *   remade      a remake that finished shows the new picture, not the old one
 *   remaking    a remake still running keeps the last finished picture shown (it was none until it was done)
 *   not yet     an episode with no finished picture shows none: never the stream thumbnail or the streamer's face
 *   refused     words re-judged as unpicturable show none, even with an older file stored
 *   broken      a picture that fails to load leaves no broken image
 *   nsfw        an NSFW stream's episode shows none, as its thumbnail is withheld
 *
 * The answers come from the real read path (read.js, browse.js) on a temp DB after pictures.remake(); Chrome loads
 * them from a loopback fixture with the Media pictures stubbed. Skipped when no Chrome is installed.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.NODE_ENV = 'test';
console.warn = () => {};
const express = require('express');
const browser = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const shared = require('openvibe-shared/files');
const { localChromeArgs } = require('./helpers/chrome-ready');
const db = require('../server/db/database');
const pictures = require('../server/rundown/pictures');
const read = require('../server/rundown/read');
const browse = require('../server/rundown/browse');

// Tests share one database per run: a name of this run's own, and only its own episodes are read back.
const NAME = 'rdpic' + Date.now().toString(36);
const MEDIA = 'https://openvibe.media';
const FACE = MEDIA + '/o/goose-face';
const THUMB = MEDIA + '/o/stream-thumb';
const pic = (name) => `${MEDIA}/f/rundown-${name}.jpg`;
const svg = (w, h, fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${fill}"/></svg>`;

async function seed() {
    await db.createUser({ username: NAME, display_name: 'Goosely', stream_key: NAME.padEnd(32, '0') });
    const goose = Number((await db.get('SELECT id FROM users WHERE username = ?', [NAME])).id);
    await db.ensureChannel(goose);
    await db.run('UPDATE users SET avatar_url = ? WHERE id = ?', [FACE, goose]);
    const ids = {};
    let hour = 0;
    for (const word of ['remade', 'remaking', 'pending', 'refused', 'broken', 'nsfw']) {
        hour += 1;
        const id = Number((await db.createStream({ user_id: goose, title: `The ${word} stream`, category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
        await db.run(`UPDATE streams SET is_live = 0, started_at = datetime('now', '-${hour + 2} hours'), ended_at = datetime('now', '-${hour + 1} hours'),
            duration_seconds = 3600, thumbnail_url = ? WHERE id = ?`, [THUMB, id]);
        await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, chapters_json, vod_id, minutes, aired_at)
            VALUES (?, ?, ?, ?, ?, '[]', NULL, 60, datetime('now', '-${hour} hours'))`, [id, goose, `The ${word} episode`, `A night about ${word} fridges.`, `He opened with ${word} fridges.`]);
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, mentions, said_at)
            VALUES (?, ?, NULL, 0, 20, ?, ?, ?, 4, '[]', '{}', datetime('now', '-${hour} hours'))`, [id, goose, `The ${word} bit`, `He read about ${word} fridges.`, `He thinks ${word} fridges are fine.`]);
        ids[word] = id;
    }
    const done = (id, url) => db.run(`INSERT INTO rundown_pictures (stream_id, user_id, status, media_url, done_at) VALUES (?, ?, 'done', ?, ov_now())
        ON CONFLICT (stream_id) DO UPDATE SET status = 'done', media_url = excluded.media_url, done_at = ov_now()`, [id, goose, url]);

    // A remake that finished: the job stores the new file over the old one.
    await done(ids.remade, pic('remade-old'));
    assert.equal((await pictures.remake(ids.remade)).status, 'pending');
    await done(ids.remade, pic('remade-new'));
    // A remake still running: the row is pending again, the old file is still the last finished picture.
    await done(ids.remaking, pic('remaking-old'));
    assert.equal((await pictures.remake(ids.remaking)).status, 'pending');
    // Written up again after a reset: a fresh pending row, nothing finished yet.
    await pictures.ensure({ id: ids.pending, user_id: goose }, { id: goose }, { title: 'The pending episode', logline: 'Fridges.', recap: 'Fridges.' }, []);
    // A remake whose words were re-judged as unpicturable.
    await done(ids.refused, pic('refused-old'));
    await db.run("UPDATE rundown_pictures SET status = 'refused' WHERE stream_id = ?", [ids.refused]);
    await done(ids.broken, pic('broken'));
    await done(ids.nsfw, pic('nsfw'));
    await db.run('UPDATE streams SET is_nsfw = 1 WHERE id = ?', [ids.nsfw]);
    return ids;
}

function pageHtml(view, arg) {
    return `<!doctype html><html lang="en"><head><title>The Rundown</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><script src="/theme-loader.js"></script>
<link rel="stylesheet" href="/rundown.css"></head><body><main id="rundown-root"></main>
<script src="/rundown.js"></script><script>
function handleLinkClick() { return false; }
function videoHref(kind, id) { return '/' + kind + '/' + id; }
const api = (url) => fetch('/api' + url).then((response) => response.json());
const root = document.querySelector('#rundown-root');
(async () => {
    const view = ${JSON.stringify(view)};
    if (view === 'index') {
        const d = await api('/rundown/browse');
        root.innerHTML = '<div id="index-episodes">' + _rdResultsHtml(d, { show: 'episodes' }) + '</div><div id="index-feed">' + _rdResultsHtml(d, {}) + '</div>';
    } else if (view === 'episode') await _rdEpisode(root, ${JSON.stringify(String(arg))});
    else await _rdStreamer(root, ${JSON.stringify(NAME)});
    document.body.dataset.drawn = '1';
})();
</script></body></html>`;
}

async function fixture(data) {
    const assets = {
        '/theme-loader.js': [shared.path('theme-loader.js'), 'text/javascript'],
        '/rundown.js': [path.join(__dirname, '../public/js/rundown.js'), 'text/javascript'],
        '/rundown.css': [path.join(__dirname, '../public/css/features/rundown.css'), 'text/css'],
    };
    const app = express();
    app.use((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https://openvibe.media");
        if (assets[url.pathname]) {
            res.setHeader('Content-Type', assets[url.pathname][1]);
            return res.end(fs.readFileSync(assets[url.pathname][0]));
        }
        const json = (body) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
        if (url.pathname === '/api/rundown/browse') return json(data.browse);
        if (url.pathname === '/api/rundown/s/' + NAME) return json(data.streamer);
        const ep = url.pathname.match(/^\/api\/rundown\/e\/(\d+)$/);
        if (ep && data.episodes[ep[1]]) return json(data.episodes[ep[1]]);
        const page = url.pathname.match(/^\/page\/(index|streamer|episode)(?:\/(\d+))?$/);
        if (page) { res.setHeader('Content-Type', 'text/html'); return res.end(pageHtml(page[1], page[2])); }
        res.statusCode = 404;
        res.end();
    });
    const server = await new Promise((resolve, reject) => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        listening.once('error', reject);
    });
    return { base: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

// Every Media image is answered here: the pictures at 1200×630, the face and thumbnail at 32, the broken one 404.
async function stubMedia(page) {
    page.on('Fetch.requestPaused', ({ requestId, request }) => {
        const broken = request.url === pic('broken');
        const body = request.url.includes('/f/rundown-') ? svg(1200, 630, 'teal') : svg(32, 32, 'orange');
        page.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: broken ? 404 : 200,
            responseHeaders: [{ name: 'Content-Type', value: broken ? 'text/plain' : 'image/svg+xml' }],
            body: Buffer.from(broken ? 'gone' : body).toString('base64'),
        }).catch(() => {});
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: MEDIA + '/*', resourceType: 'Image' }] });
}

const DRAWN = `(() => {
    // The pictures are lazy: ask for all of them, wherever they sit on the page.
    for (const image of document.querySelectorAll('.rd-ep-pic img')) image.loading = 'eager';
    const pictures = [...document.querySelectorAll('.rd-ep-pic img')].map((image) => {
        const card = image.closest('.rd-card, .rd-page');
        return {
            id: image.dataset.rdPicture, src: image.getAttribute('src'), loaded: image.complete ? image.naturalWidth : 0,
            within: image.getBoundingClientRect().width <= card.getBoundingClientRect().width + 0.5,
            big: !!image.closest('.rd-ep-pic-big'),
            view: image.closest('#index-episodes') ? 'episodes' : image.closest('#index-feed') ? 'feed' : 'page',
        };
    });
    return {
        drawn: document.body.dataset.drawn === '1',
        pictures,
        figures: document.querySelectorAll('.rd-ep-pic').length,
        episodes: document.querySelectorAll('.rd-episode').length,
        faces: [...document.querySelectorAll('.rd-av img')].map((image) => image.getAttribute('src')),
        fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    };
})()`;

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
        console.log('rundown-episode-picture-chrome: skipped (no Chrome)');
        process.exit(0);
    }
    await db.initDb();
    const ids = await seed();
    const own = { [ids.remade]: pic('remade-new'), [ids.remaking]: pic('remaking-old') };
    const shown = Object.keys(own).sort();

    // The read path: each episode carries its own finished picture, or none.
    const data = { browse: await browse.browse({ streamer: NAME }), streamer: await read.streamer(NAME), episodes: {} };
    for (const id of Object.values(ids)) data.episodes[id] = await read.episode(id);
    const expected = { ...own, [ids.broken]: pic('broken') };
    for (const id of Object.values(ids)) {
        const want = expected[id] || null;
        assert.equal(data.episodes[id].episode.picture_url, want, `episode ${id}'s page carries its own picture`);
        assert.equal(data.browse.episodes.find((e) => e.stream_id === id).picture_url, want, `episode ${id} in the index carries its own picture`);
        assert.equal(data.streamer.episodes.find((e) => e.stream_id === id).picture_url, want, `episode ${id} on the streamer page carries its own picture`);
    }

    const { base, close } = await fixture(data);
    let chrome;
    try {
        chrome = await browser.launch({ args: localChromeArgs });
        const themes = BUILTIN_THEMES.filter(({ id }) => id === 'paper' || id === 'vibe');
        assert.deepEqual(themes.map(({ id }) => id).sort(), ['paper', 'vibe'], 'a light and a dark theme are available');
        assert.notEqual(themes[0].mode, themes[1].mode, 'one light and one dark');
        for (const width of [390, 1280]) {
            const context = await chrome.newContext();
            const page = await browser.openPage(chrome, context, { width, height: 900 });
            try {
                await stubMedia(page);
                for (const { id: theme, mode } of themes) {
                    const views = [['index', '/page/index'], ['streamer', '/page/streamer'], ...Object.entries(ids).map(([word, id]) => [word, '/page/episode/' + id])];
                    for (const [name, route] of views) {
                        const label = `${width}px ${theme} ${name}`;
                        await page.goto(base + route + '?ov-try=' + theme);
                        assert.equal(await page.evaluate('document.documentElement.dataset.themeMode'), mode, label + ' uses the theme');
                        await browser.eventually(async () => {
                            const got = await page.evaluate(DRAWN);
                            assert.ok(got.drawn, label + ' is drawn');
                            for (const p of got.pictures) {
                                assert.equal(p.src, own[p.id], label + ` shows episode ${p.id}'s own finished picture`);
                                assert.equal(p.loaded, 1200, label + ` loads episode ${p.id}'s picture`);
                                assert.ok(p.within, label + ' keeps the picture inside its card');
                            }
                            assert.equal(got.figures, got.pictures.length, label + ' leaves no empty or broken picture');
                            assert.ok(got.pictures.every((p) => p.src !== THUMB && p.src !== FACE), label + ' never uses the thumbnail or the face as the picture');
                            assert.ok(got.fits, label + ' has no sideways scroll');
                            if (name === 'index') {
                                for (const view of ['episodes', 'feed']) {
                                    assert.deepEqual(got.pictures.filter((p) => p.view === view).map((p) => p.id).sort(), shown, label + ` ${view} shows the two finished pictures only`);
                                }
                            } else if (name === 'streamer') {
                                assert.deepEqual(got.pictures.map((p) => p.id).sort(), shown, label + ' shows the two finished pictures only');
                                assert.ok(got.faces.includes(FACE), label + ' still shows the streamer\'s face as a face');
                            } else {
                                const id = String(ids[name]);
                                const top = got.pictures.filter((p) => p.big);
                                assert.deepEqual(top.map((p) => p.id), own[id] ? [id] : [], label + ' shows its own picture at the top, or none');
                                assert.ok(got.faces.includes(FACE), label + ' still shows the streamer\'s face as a face');
                            }
                        });
                    }
                }
            } finally {
                await page.close();
                await context.dispose();
            }
        }
        console.log('rundown-episode-picture-chrome: index, episode and streamer pages show each episode\'s own finished picture after a remake, and none otherwise');
    } finally {
        if (chrome) await chrome.close();
        await close();
    }
    process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
