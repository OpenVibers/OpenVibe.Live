'use strict';
// The printed home board, hydrated board and rolling counter agree in a real browser, in both palettes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const h = require('openvibe-shared/browser-harness');
const { board } = require('../public/js/home-hero-copy');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1' || process.env.OV_REQUIRE_CHROME === '1') throw new Error('Chrome is required');
    console.log('home-number-format-shared-chrome: skipped (no Chrome)'); process.exit(0);
}
const asset = (file) => pathToFileURL(path.join(__dirname, '../public', file)).href;
const stats = { liveNow: 1, viewersNow: 12, weeklyActive: 1000, anons: 1234567, users: 100000, hoursWatched: 12.4,
    recent: { anons: { w: 1000000, pw: 500000 }, hoursWatched: { w: 12.4, pw: 10 } } };
const expected = ['1,000', '1.2M', '100k', '12', '+1M', '+12.4h'];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-home-format-'));
(async () => {
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp });
        const context = await browser.newContext();
        for (const theme of ['paper', 'vibe']) {
            const colors = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => `${k}:${v}`).join(';');
            const file = path.join(tmp, `${theme}.html`);
            fs.writeFileSync(file, `<!doctype html><html lang="de" data-theme="${theme}" data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{${colors}}</style><link rel="stylesheet" href="${asset('css/style.css')}"><link rel="stylesheet" href="${asset('css/features/home.css')}"></head><body><section id="page-home" class="active"><div class="hero"><div class="hero-stats" id="hero-stats">${board.strip(stats)}</div></div></section><script src="${asset('js/home-hero-copy.js')}"></script><script src="${asset('js/ov-odometer.js')}"></script></body></html>`);
            for (const width of [390, 1280]) {
                const page = await h.openPage(browser, context, { width, height: 900, block: ['http://*', 'https://*'] });
                try {
                    if (width === 390) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                    await page.goto(pathToFileURL(file).href, { maxMs: 15000 });
                    const result = await page.evaluate(`(() => {
                        const host = document.getElementById('hero-stats');
                        const cell = (key, selector = '.hero-stat-num') => host.querySelector('[data-stat="'+key+'"] '+selector);
                        const vals = () => ['weeklyActive','anons','users','hoursWatched'].map(k=>cell(k).textContent).concat([cell('anons','.hero-stat-delta b').textContent,cell('hoursWatched','.hero-stat-delta b').textContent]);
                        const before = vals();
                        host.innerHTML = OVHomeHeroCopy.board.strip(${JSON.stringify(stats)}, { live: true });
                        const hydrated = vals();
                        host.querySelectorAll('.hero-stat-num[data-n]').forEach(el=>OVNum.mount(el, Number(el.dataset.n)));
                        const mounted = vals();
                        const controls = [...host.querySelectorAll('[role="button"]')].map(el=>{ const r=el.getBoundingClientRect(); return Math.min(r.width,r.height); });
                        cell('hoursWatched').closest('[role="button"]').focus();
                        return { before, hydrated, mounted, width: document.documentElement.scrollWidth, controls, focused: document.activeElement.dataset.stat };
                    })()`);
                    assert.deepEqual(result.before, expected, `${theme}/${width} printed`);
                    assert.deepEqual(result.hydrated, expected, `${theme}/${width} hydrated`);
                    assert.deepEqual(result.mounted, expected, `${theme}/${width} mounted`);
                    assert.ok(result.width <= width, `${theme}/${width}: no sideways scroll`);
                    assert.ok(result.controls.length && result.controls.every(v => v >= 44), `${theme}/${width}: chart controls at least 44px`);
                    assert.equal(result.focused, 'hoursWatched', `${theme}/${width}: focus stays reachable`);
                    console.log(`${theme}/${width}: ${result.mounted.join(', ')}, width=${result.width}, min control=${Math.min(...result.controls)}, focused=${result.focused}`);
                } finally { await page.close(); }
            }
        }
        await context.dispose();
    } finally { await browser?.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
