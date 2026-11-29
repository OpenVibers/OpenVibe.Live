'use strict';
// Sized copies of a channel's offline picture (2026-11-29): an offline channel page's largest paint was a 1632x1216,
// 308 KB upload a phone fetched whole beside the page's scripts (RUM LCP p75 8.9 s; lab 8.6 s on slow 4G). Copies 480, 828
// and 1280 px wide are made at upload, or the first time one is asked for, and served from disk after; never wider than
// the picture; only /data/offline/off-*.webp names; the page's <img> and its preload offer the same srcset and sizes.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sized = require('../server/web/offline-sizes');
let sharp = null;
try { sharp = require('sharp'); } catch { /* without sharp: the copies redirect to the picture */ }

(async () => {
    assert.strictEqual(sized.srcset('/data/offline/off-80-abc.webp'), '/data/offline/off-80-abc.w480.webp 480w, /data/offline/off-80-abc.w828.webp 828w, /data/offline/off-80-abc.w1280.webp 1280w');
    for (const bad of ['/data/offline/off-80-abc.webm', '/data/offline/../x.webp', 'https://x.test/off-1.webp', '/data/offline/x.webp']) assert.strictEqual(sized.srcset(bad), '', bad);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-offline-'));
    const mw = sized.middleware({ dir, sharp });
    const call = (p) => new Promise((resolve) => {
        const res = { redirect: (code, to) => resolve({ redirect: [code, to] }) };
        mw({ method: 'GET', path: p }, res, () => resolve({ next: true }));
    });
    if (sharp) {
        await sharp({ create: { width: 1000, height: 700, channels: 3, background: { r: 40, g: 80, b: 160 } } }).webp().toFile(path.join(dir, 'off-80-abc.webp'));
        assert.deepStrictEqual(await call('/off-80-abc.w480.webp'), { next: true }, 'made, then the files answer');
        assert.strictEqual((await sharp(path.join(dir, 'off-80-abc.w480.webp')).metadata()).width, 480);
        const at = fs.statSync(path.join(dir, 'off-80-abc.w480.webp')).mtimeMs;
        await call('/off-80-abc.w480.webp');
        assert.strictEqual(fs.statSync(path.join(dir, 'off-80-abc.w480.webp')).mtimeMs, at, 'made once');
        await call('/off-80-abc.w1280.webp');
        assert.strictEqual((await sharp(path.join(dir, 'off-80-abc.w1280.webp')).metadata()).width, 1000, 'never wider than the picture');
        // At upload: all three beside it.
        await sharp({ create: { width: 1600, height: 900, channels: 3, background: { r: 0, g: 0, b: 0 } } }).webp().toFile(path.join(dir, 'off-81-new.webp'));
        assert.strictEqual(await sized.makeCopies(sharp, path.join(dir, 'off-81-new.webp')), 3);
        assert.ok(sized.copiesOf(path.join(dir, 'off-81-new.webp')).every((f) => fs.existsSync(f)));
    }
    assert.deepStrictEqual(await call('/off-80-abc.w999.webp'), { next: true }, 'an unknown width is not made (the files answer 404)');
    assert.deepStrictEqual(await call('/off-99-gone.w480.webp'), { redirect: [302, '/data/offline/off-99-gone.webp'] }, 'no picture: to the picture\'s own address');
    fs.rmSync(dir, { recursive: true, force: true });

    // The page and its preload offer the same copies.
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
    assert.ok(app.includes('[480, 828, 1280].map((w) => `${esc(url.replace(/\\.webp$/, `.w${w}.webp`))} ${w}w`)') && app.includes('sizes="(max-width: 900px) 100vw, calc(100vw - 360px)"'), 'the <img> srcset');
    assert.strictEqual(sized.SIZES, '(max-width: 900px) 100vw, calc(100vw - 360px)', 'the same sizes as the <img>');
    const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'seo', 'pages.js'), 'utf8');
    assert.ok(pages.includes('imagesrcset="${esc(sized.srcset(meta.heroImage))}" imagesizes="${esc(sized.SIZES)}"'), 'the preload matches');
    console.log(`offline-sizes: copies 480/828/1280 made once and never wider${sharp ? '' : ' (sharp missing: checked the redirects only)'}; the page and its preload offer them`);
})().catch((e) => { console.error(e); process.exit(1); });
