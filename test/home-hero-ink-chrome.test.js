'use strict';
// Measure the Go live label against both ends of its gradient in every built-in theme.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-hero-ink-chrome: skipped (no Chrome)'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/features/home.css'), 'utf8');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

const page = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/home.css">
<section id="page-home"><div class="hero-cta"><div class="hero-primary"><button class="hb-stream" id="go"><span class="hb-label">Go live</span></button></div></div></section>
<script>
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const g = cv.getContext('2d', { willReadFrequently: true });
  const rgb = (c) => { g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = c; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const Y = ([r, gg, b]) => 0.2126 * lin(r) + 0.7152 * lin(gg) + 0.0722 * lin(b);
  window.measure = (tokens) => {
    for (const [name, value] of Object.entries(tokens)) document.documentElement.style.setProperty(name, value);
    const bg = getComputedStyle(document.getElementById('go')).backgroundImage;
    const ink = Y(rgb(getComputedStyle(document.getElementById('go')).color));
    const second = bg.slice(bg.lastIndexOf('linear-gradient('));
    const stops = [];
    let depth = 0, start = -1;
    for (let i = second.indexOf('(') + 1; i < second.length; i++) {
      const ch = second[i];
      if (/[a-z]/i.test(ch) && depth === 0 && start < 0 && /^(oklch|rgb|color|lab|oklab|hsl)\\(/i.test(second.slice(i))) start = i;
      if (ch === '(') depth++;
      if (ch === ')') { depth--; if (depth === 0 && start >= 0) { stops.push(second.slice(start, i + 1)); start = -1; } }
    }
    return { raw: stops, ratios: stops.map((s) => (Y(rgb(s)) + 0.05) / (ink + 0.05)) };
  };
</script>`;
const server = http.createServer((req, res) => {
    if (req.url === '/home.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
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
        for (const { name, variables } of BUILTIN_THEMES) {
            const tokens = { '--live-red': variables['--live-red'], '--warning': variables['--warning'] };
            const m = await p.evaluate(`window.measure(${JSON.stringify(tokens)})`);
            assert.equal(m.ratios.length, 2, name + ': two gradient stops');
            assert.ok(m.ratios.every(ratio => ratio >= 4.5), name + ': Go live contrast ' + m.ratios);
        }
        console.log('home-hero-ink-chrome: Go live meets 4.5:1 in ' + BUILTIN_THEMES.length + ' themes');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
