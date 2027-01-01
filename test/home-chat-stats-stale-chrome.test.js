'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-chat-stats-stale-chrome: skipped (no Chrome)');
    process.exit(0);
}

const asset = file => pathToFileURL(path.join(__dirname, '../public', file)).href;

function responseFixture() {
    window.esc = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    window._fmtCount = value => String(value ?? 0);
    window.api = async url => {
        if (url !== '/home/hero?chat=fresh') throw new Error('Unexpected fixture request: ' + url);
        return { stats: { weeklyActive: 0, prevWeeklyActive: 2, chatMessages: null, chatCountOutages: ['chatMessages'] } };
    };
}

async function measure() {
    await loadHeroData();
    const strip = document.querySelector('.hero-stat-strip');
    const button = document.querySelector('#hero-stat-more');
    const note = strip.querySelector('.hero-stat-stale-note');
    const chip = note?.closest('[data-stat]');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const pen = canvas.getContext('2d', { willReadFrequently: true });
    const fill = color => { pen.fillStyle = color; pen.fillRect(0, 0, 1, 1); };
    const light = () => [...pen.getImageData(0, 0, 1, 1).data].slice(0, 3).reduce((total, component, i) => {
        const value = component / 255;
        return total + [0.2126, 0.7152, 0.0722][i] * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    }, 0);
    const contrast = element => {
        const layers = [];
        for (let el = element; el; el = el.parentElement) layers.unshift(getComputedStyle(el).backgroundColor);
        fill(getComputedStyle(document.documentElement).getPropertyValue('--bg-primary'));
        layers.forEach(fill);
        const background = light();
        fill(getComputedStyle(element).color);
        const foreground = light();
        return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
    };
    const shown = note?.getBoundingClientRect();
    return {
        key: chip?.dataset.stat, count: chip?.querySelector('.hero-stat-num').textContent,
        text: note?.textContent, visible: !!shown?.width && !!shown?.height,
        fits: !!shown && shown.right <= chip.getBoundingClientRect().right && document.documentElement.scrollWidth <= innerWidth,
        contrast: note ? contrast(note) : 0, controlsHeight: button.getBoundingClientRect().height,
        chatted: strip.querySelector('[data-stat="weeklyActive"] .hero-stat-num').textContent,
    };
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-home-chat-stale-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp });
        const context = await browser.newContext();
        for (const theme of ['paper', 'vibe']) {
            const palette = BUILTIN_THEMES.find(t => t.id === theme).variables;
            const colors = Object.entries(palette).map(([key, color]) => `${key}:${color}`).join(';');
            const html = path.join(tmp, theme + '.html');
            fs.writeFileSync(html, `<!doctype html><html data-theme="${theme}" data-ov-motion="off">
                <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
                <style>:root{${colors}}</style><link rel="stylesheet" href="${asset('css/style.css')}">
                <link rel="stylesheet" href="${asset('css/features/home.css')}">
                <section class="active" id="page-home"><div class="hero"><div id="hero-stats" class="hero-stats">
                    <div class="hero-stat" data-stat="chatMessages"><span class="hero-stat-num" data-n="123456789">123M</span></div>
                </div></div></section>
                <script>(${responseFixture.toString()})();</script><script src="${asset('js/home-hero-copy.js')}"></script><script src="${asset('js/app-home.js')}"></script>`);
            for (const width of [390, 1280]) {
                const page = await h.openPage(browser, context, { width, height: 900, block: ['https://*', 'http://*'] });
                try {
                    await page.goto(pathToFileURL(html).href, { maxMs: 15000 });
                    const result = await page.evaluate(`(${measure.toString()})()`);
                    const label = `${theme}, ${width}px: ${JSON.stringify(result)}`;
                    assert.deepEqual([result.key, result.count, result.text, result.chatted], ['chatMessages', '123M', 'Stale', '0'], label);
                    assert.ok(result.visible && result.fits && result.contrast >= 4.5 && result.controlsHeight >= 44, label);
                } finally {
                    await page.close();
                }
            }
        }
        await context.dispose();
        console.log('home-chat-stats-stale-chrome: measured the Stale badge in Paper and Vibe at 390 and 1280 px');
    } finally {
        await browser?.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
