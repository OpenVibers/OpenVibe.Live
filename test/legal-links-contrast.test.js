'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { KEYS: LOOK_KEYS } = require('openvibe-shared/look-boot');
const browser = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { document } = require('../server/web/assets');
const { localChromeArgs } = require('./helpers/chrome-ready');
const { measureLegalTargets, assertLegalTargets } = require('./helpers/live-polish-probes');

const legalPaths = ['/tos', '/privacy', '/dmca'];
let holdLoader = false;   // the moment before the deferred theme-loader.js has arrived
const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    if (pathname === '/theme-fixture') {
        res.setHeader('Content-Type', 'text/html');
        return res.end('<!doctype html><script src="/shared/theme-loader.js" defer></script>');
    }
    if (legalPaths.includes(pathname)) {
        res.setHeader('Content-Type', 'text/html');
        return res.end(document(pathname.slice(1) + '.html').html);
    }
    const file = path.basename(pathname);
    if (holdLoader && file === 'theme-loader.js') {
        res.statusCode = 404;
        return res.end();
    }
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

async function checkSavedThemes(chrome, base, width, themes) {
    const context = await chrome.newContext();
    const page = await browser.openPage(chrome, context, { width });
    try {
        for (const id of ['paper', 'vibe']) {
            const { mode, variables } = themes.find((theme) => theme.id === id);
            await page.goto(base + '/theme-fixture');
            if (id === 'paper') {
                // In December the rotating Frost palette can override a saved Vibe preference.
                await page.evaluate("OpenVibeThemeLoader.display.set({ seasonal: 'off' }, { local: true })");
            } else {
                assert.equal(await page.evaluate('OpenVibeThemeLoader.getCurrent()'), 'paper',
                    width + 'px switches from saved Paper back to Vibe');
            }
            await page.evaluate(`OpenVibeThemeLoader.save(${JSON.stringify(id)}, null, { sync: false })`);
            for (const route of legalPaths) {
                await page.goto(base + route);
                const [savedId, shownMode, canvas] = await page.evaluate(`[
                    OpenVibeThemeLoader.getCurrent(),
                    document.documentElement.dataset.themeMode,
                    getComputedStyle(document.body).backgroundColor,
                ]`);
                const label = route + ' at ' + width + 'px with saved ' + id;
                assert.equal(savedId, id, label + ' keeps the saved preference');
                assert.equal(shownMode, mode, label + ' applies the saved theme');
                assert.deepEqual(rgb(canvas), rgb(variables['--bg-primary']), label + ' uses the saved canvas');
                assertLegalTargets(label, route, await page.evaluate(`(${measureLegalTargets})()`));
            }
        }
    } finally {
        await page.close();
        await context.dispose();
    }
}

// The look this browser last painted shows from the first paint, as on every Live page, not the dark fallback until
// theme-loader.js arrives (recheck of #1679: the three pages had no look-boot, so a Paper person saw them flash dark).
async function checkFirstPaint(chrome, base, width, paper) {
    const paint = { k: LOOK_KEYS.map((key) => paper.variables[key] || ''), a: { 'data-theme': 'paper', 'data-theme-mode': 'light' }, ts: '', u: 0, at: Date.now() };
    const context = await chrome.newContext();
    const page = await browser.openPage(chrome, context, { width });
    try {
        await page.goto(base + '/tos');
        await page.evaluate(`localStorage.setItem('ov_paint', ${JSON.stringify(JSON.stringify(paint))})`);
        holdLoader = true;
        for (const route of legalPaths) {
            await page.goto(base + route);
            const [mode, canvas] = await page.evaluate('[document.documentElement.dataset.themeMode, getComputedStyle(document.body).backgroundColor]');
            const label = route + ' at ' + width + 'px before the theme loader';
            assert.equal(mode, 'light', label + ' shows the kept light look');
            assert.deepEqual(rgb(canvas), rgb(paper.variables['--bg-primary']), label + ' starts on the Paper canvas');
        }
    } finally {
        holdLoader = false;
        await page.close();
        await context.dispose();
    }
}

async function checkWithoutScripts(chrome, base, width) {
    const context = await chrome.newContext();
    const page = await browser.openPage(chrome, context, { width, js: false });
    const headings = ['Terms of Service', 'Privacy Policy', 'DMCA & Copyright Policy'];
    // Terms and privacy questions go to the network's contact address, copyright notices to the DMCA agent (#1873).
    const contacts = ['mailto:Contact@OpenVibe.Network', 'mailto:Contact@OpenVibe.Network', 'mailto:dmca@openvibe.live'];
    try {
        for (const [index, route] of legalPaths.entries()) {
            await page.goto(base + route);
            const fallback = await page.evaluate(`(() => ({
                heading: document.querySelector('main h1').textContent.trim(),
                foreground: getComputedStyle(document.querySelector('.updated')).color,
                background: getComputedStyle(document.body).backgroundColor,
                home: document.querySelector('.topbar a').getAttribute('href'),
                contact: document.querySelector('main a[href^="mailto:"]').getAttribute('href'),
                fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
            }))()`);
            const label = route + ' at ' + width + 'px without JavaScript';
            assert.equal(fallback.heading, headings[index], label + ' still shows the legal document');
            assert.ok(fallback.fits, label + ' fits the viewport');
            assert.ok(contrast(fallback.foreground, fallback.background) >= 4.5, label + ' keeps the date readable');
            assert.equal(fallback.home, 'https://openvibe.live');
            assert.equal(fallback.contact, contacts[index], label + ' names its contact address');
            assertLegalTargets(label, route, await page.evaluate(`(${measureLegalTargets})()`));
        }
    } finally {
        await page.close();
        await context.dispose();
    }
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
        const themes = BUILTIN_THEMES.filter(({ id }) => ['paper', 'vibe'].includes(id));
        for (const width of [390, 1280]) {
            await checkSavedThemes(chrome, base, width, themes);
            await checkWithoutScripts(chrome, base, width);
            await checkFirstPaint(chrome, base, width, themes.find(({ id }) => id === 'paper'));
            const context = await chrome.newContext();
            const page = await browser.openPage(chrome, context, { width, height: 900 });
            try {
                for (const { id, mode, variables } of themes) {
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
        console.log('legal-links-contrast: visible 44px targets, Paper and Vibe preview and saved themes from the first paint, and all three pages without JavaScript');
    } finally {
        if (chrome) await chrome.close();
        server.close();
    }
})().catch((error) => { console.error(error); process.exitCode = 1; });
