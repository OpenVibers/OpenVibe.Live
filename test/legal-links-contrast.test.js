'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const browser = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { document } = require('../server/web/assets');
const { localChromeArgs } = require('./helpers/chrome-ready');
const { measureLegalTargets, assertLegalTargets } = require('./helpers/live-polish-probes');

const legalPaths = ['/tos', '/privacy', '/dmca'];
const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    if (legalPaths.includes(pathname)) {
        res.setHeader('Content-Type', 'text/html');
        return res.end(document(pathname.slice(1) + '.html').html);
    }
    const file = path.basename(pathname);
    if (!(pathname === '/css/legal-theme.css' || (pathname.startsWith('/shared/') && shared.isBrowserFile(file)))) {
        res.statusCode = 404;
        return res.end();
    }
    const asset = pathname.startsWith('/shared/') ? shared.path(file) : path.join(__dirname, '../public', pathname);
    res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript');
    res.end(fs.readFileSync(asset));
});

function rgb(color) {
    if (color.startsWith('color(srgb')) return color.slice(10).match(/[\d.]+/g).slice(0, 3).map(Number);
    if (color.startsWith('#')) return color.slice(1).match(/../g).map((byte) => parseInt(byte, 16) / 255);
    return color.match(/[\d.]+/g).slice(0, 3).map((channel) => Number(channel) / 255);
}

function luminance(color) {
    return rgb(color).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
}

function contrast(foreground, background) {
    const [dark, light] = [luminance(foreground), luminance(background)].sort((a, b) => a - b);
    return (light + 0.05) / (dark + 0.05);
}

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
        console.log('legal-links-contrast: skipped (no Chrome)');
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
                for (const { id, mode, variables } of BUILTIN_THEMES.filter(({ id }) => ['paper', 'vibe'].includes(id))) {
                    for (const route of legalPaths) {
                        const label = route + ' at ' + width + 'px in ' + id;
                        await page.goto(base + route + '?ov-try=' + id);
                        const measured = await page.evaluate(`(() => {
                            const body = getComputedStyle(document.body).backgroundColor;
                            const isOpaque = (color) => /^rgb\\(/.test(color) || (color.startsWith('color(srgb') && !color.includes('/'));
                            const background = (element) => {
                                for (let parent = element; parent; parent = parent.parentElement) {
                                    const paint = getComputedStyle(parent).backgroundColor;
                                    if (isOpaque(paint)) return paint;
                                }
                                return body;
                            };
                            const samples = [...document.querySelectorAll('.updated, .contact-card a, .section a, .page-footer a')];
                            return { body, mode: document.documentElement.dataset.themeMode,
                                overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                                links: samples.map((node) => [node.textContent.trim(), getComputedStyle(node).color, background(node)]) };
                        })()`);
                        assert.equal(measured.mode, mode, label + ' follows the page theme');
                        assert.deepEqual(rgb(measured.body), rgb(variables['--bg-primary']), label + ' uses the theme canvas');
                        assert.equal(measured.overflow, 0, label + ' fits the viewport');
                        assertLegalTargets(label, route, await page.evaluate(`(${measureLegalTargets})()`));
                        if (route === '/dmca' && width === 390 && id === 'paper') {
                            const hidden = await page.evaluate(`(() => {
                                const measure = ${measureLegalTargets};
                                const hide = (selector, pick) => {
                                    const element = document.querySelector(selector);
                                    const style = element.getAttribute('style');
                                    element.style.setProperty('opacity', '0', 'important');
                                    try { return pick(measure()).visible; }
                                    finally {
                                        if (style === null) element.removeAttribute('style');
                                        else element.setAttribute('style', style);
                                    }
                                };
                                return [hide('.topbar-brand', (m) => m.brand),
                                    hide('.page-footer a', (m) => m.links[0]),
                                    hide('.page-footer', (m) => m.links[0])];
                            })()`);
                            assert.deepEqual(hidden, [false, false, false], label + ' detects transparent brand, link and ancestor');
                        }
                        assert.ok(measured.links.length > 1);
                        for (const [name, color, bg] of measured.links) {
                            assert.ok(contrast(color, bg) >= 4.5, label + ' gives ' + name + ' readable contrast');
                        }
                    }
                }
            } finally {
                await page.close();
                await context.dispose();
            }
        }
        const context = await chrome.newContext();
        const page = await browser.openPage(chrome, context, { width: 390, height: 900, js: false });
        try {
            await page.goto(base + '/tos');
            const fallback = await page.evaluate(`[
                getComputedStyle(document.querySelector('.updated')).color,
                getComputedStyle(document.body).backgroundColor,
                document.querySelector('.topbar a').getAttribute('href')
            ]`);
            assert.ok(contrast(fallback[0], fallback[1]) >= 4.5);
            assert.equal(fallback[2], 'https://openvibe.live');
            assertLegalTargets('/tos at 390px without JavaScript', '/tos',
                await page.evaluate(`(${measureLegalTargets})()`));
        } finally {
            await page.close();
            await context.dispose();
        }
        console.log('legal-links-contrast: legal pages use Paper and Vibe with readable links and dates and visible 44px targets');
    } finally {
        if (chrome) await chrome.close();
        server.close();
    }
})().catch((error) => { console.error(error); process.exitCode = 1; });
