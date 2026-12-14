'use strict';
// The home's Go live button is white words on the accent, darkened (12-13, UI note #942: Abyss's silver accent left them at
// 3.6:1, and eleven more built-in themes with a light accent were under 4.5:1, Matrix 2.2:1). Each colour of the button's
// gradient keeps its hue but no more than OKLCH lightness 0.525 / 0.44, so white reads at 4.5:1 or better in every theme;
// a theme already that dark (the default Vibe blue, every light theme) gets the very same colours as before.
// In real Chrome: home-fx.css as served, the button's two gradient colours as Chrome resolves them, read back through a
// canvas, measured against white.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-hero-ink-chrome: skipped (no Chrome)'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/home-fx.css'), 'utf8');
// Built-in themes' accents (openvibe-shared builtin-themes.js): the light ones that failed, and dark ones that must not move.
const LIGHT = { abyss: '#a3a9b1', matrix: '#00ff41', monokai: '#a6e22e', 'gruvbox-dark': '#fabd2f', forest: '#4ade80', arctic: '#22d3ee', hacker: '#ffb000', nord: '#88c0d0', 'ocean-deep': '#00bcd4', dracula: '#bd93f9', 'sakura-night': '#f472b6', slate: '#a78bfa' };
const DARK = { vibe: '#3b82f6', midnight: '#6366f1', cloud: '#2867ed', rose: '#de1c47' };

const page = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/home-fx.css">
<section id="page-home"><div class="hero-cta"><div class="hero-primary"><button class="hb hb-stream" id="go"><span class="hb-label">Go live</span></button></div></div></section>
<script>
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const g = cv.getContext('2d', { willReadFrequently: true });
  const rgb = (c) => { g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = c; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const Y = ([r, gg, b]) => 0.2126 * lin(r) + 0.7152 * lin(gg) + 0.0722 * lin(b);
  window.measure = (accent) => {
    document.documentElement.style.setProperty('--accent', accent);
    const bg = getComputedStyle(document.getElementById('go')).backgroundImage;
    // The second gradient's two colours: everything inside linear-gradient(160deg, A 0%, B 100%).
    const second = bg.slice(bg.lastIndexOf('linear-gradient('));
    const stops = [];
    let depth = 0, start = -1;
    for (let i = second.indexOf('(') + 1; i < second.length; i++) {
      const ch = second[i];
      if (/[a-z]/i.test(ch) && depth === 0 && start < 0 && /^(oklch|rgb|color|lab|oklab|hsl)\\(/i.test(second.slice(i))) start = i;
      if (ch === '(') depth++;
      if (ch === ')') { depth--; if (depth === 0 && start >= 0) { stops.push(second.slice(start, i + 1)); start = -1; } }
    }
    return { raw: stops, ratios: stops.map((s) => +(1.05 / (Y(rgb(s)) + 0.05)).toFixed(2)) };
  };
</script>`;
const server = http.createServer((req, res) => {
    if (req.url === '/home-fx.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-hero-ink-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width: 1280, height: 600 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        await h.eventually(async () => assert.ok(await p.evaluate("typeof window.measure === 'function'")));
        const low = [];
        for (const [name, accent] of Object.entries(LIGHT)) {
            const m = await p.evaluate(`window.measure(${JSON.stringify(accent)})`);
            assert.strictEqual(m.ratios.length, 2, `${name}: two colours in the button (${JSON.stringify(m.raw)})`);
            if (m.ratios[0] < 4.5) low.push(`${name} ${m.ratios[0]}:1 (${m.raw[0]})`);
        }
        assert.deepStrictEqual(low, [], `white words under 4.5:1 on the Go live button:\n${low.join('\n')}`);
        // A theme that was already dark enough keeps its look: the same colours as the plain color-mix.
        for (const [name, accent] of Object.entries(DARK)) {
            const m = await p.evaluate(`window.measure(${JSON.stringify(accent)})`);
            const plain = await p.evaluate(`[rgb('color-mix(in srgb, ${accent} 80%, #000)'), rgb('color-mix(in srgb, ${accent} 58%, #000)')]`);
            const got = await p.evaluate(`${JSON.stringify(m.raw)}.map(rgb)`);
            got.forEach((c, i) => c.forEach((v, j) => assert.ok(Math.abs(v - plain[i][j]) <= 2, `${name}: colour ${i} unchanged (${got[i]} vs ${plain[i]})`)));
        }
        console.log(`home-hero-ink-chrome: white reads at 4.5:1 or better on Go live in ${Object.keys(LIGHT).length} light-accent themes; ${Object.keys(DARK).join(', ')} look the same`);
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
