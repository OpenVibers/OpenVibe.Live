'use strict';
/**
 * White text on Live's red badges (12-10, UI note #442: white on --live-red #ef4444 was 3.76:1, and themes set their own
 * red, as light as #f38ba8). --live-red-fill is the theme's red with its lightness held at or under 0.55 (OKLCH):
 * computed in real Chrome for every red the themes use, white on it must be 4.5:1 or more, and the fill must stay the
 * theme's hue family (red, not brown or grey). Without relative colours the fallback is #dc2626 (4.83:1).
 * Also: every rule in Live's CSS that puts white text on a live red uses the fill.
 *
 *   node test/live-red-fill-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const style = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
const token = style.match(/@supports \(color: oklch\(from red l c h\)\) \{\s*:root \{ --live-red-fill: ([^;]+); \}/);
assert.ok(token, 'the per-theme fill is declared where relative colours work');
assert.match(style, /--live-red-fill: #dc2626;/, 'and #dc2626 elsewhere');

// Every rule with white text on a live red fills with the token (a red literal or --live-red behind #fff fails).
const files = [];
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.css') && !e.name.endsWith('.core.css')) files.push(p); } };
walk(path.join(root, 'public/css'));
const bad = [];
for (const f of files) {
    const css = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const body = m[2];
        if (!/(^|[^-\w])color\s*:\s*(#fff\b|#ffffff\b|white\b)/i.test(body)) continue;
        const bg = body.match(/background(?:-color)?\s*:\s*([^;]+)/);
        if (!bg) continue;
        if (/^\s*(var\(--live-red\)|var\(--live-red,[^)]*\)|var\(--live,[^)]*\)|#ef4444|#ff4444)\s*$/i.test(bg[1])) bad.push(`${path.relative(root, f)}: ${m[1].trim().slice(0, 60)} → ${bg[1].trim()}`);
    }
}
assert.deepStrictEqual(bad, [], 'white text on a live red without the fill');

const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('live-red-fill: every white-on-red rule uses the fill; browser part skipped (no Chrome)');
    process.exit(0);
}
const os = require('os');
const http = require('http');
// The themes' reds (Shared theme-loader.js), the default, and a lighter one.
const reds = ['#ef4444', '#e74c3c', '#d20f39', '#f38ba8', '#ff0000', '#ff5555', '#f87171'];
const html = `<!doctype html><meta charset="utf-8"><style>:root { --live-red: #ef4444; --live-red-fill: #dc2626; }
@supports (color: oklch(from red l c h)) { :root { --live-red-fill: ${token[1]}; } }
#b { background: var(--live-red-fill); color: #fff; }</style><div id="b">LIVE</div>`;
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(html); });

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-red-fill-'));
    const browser = await h.launch({ tmpDir: tmp });
    let out;
    try {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 400, height: 300 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
        out = await p.evaluate(`(() => {
            const list = ${JSON.stringify(reds)};
            const c = document.createElement('canvas').getContext('2d');
            const rgb = (css) => { c.fillStyle = '#000'; c.fillStyle = css; c.fillRect(0, 0, 1, 1); return Array.from(c.getImageData(0, 0, 1, 1).data).slice(0, 3); };
            const lum = ([r, g, bl]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(bl); };
            return list.map((red) => {
                document.documentElement.style.setProperty('--live-red', red);
                const fill = getComputedStyle(document.getElementById('b')).backgroundColor;
                const px = rgb(fill);
                return { red, fill, px, contrast: Math.round((1.05 / (lum(px) + 0.05)) * 100) / 100 };
            });
        })()`);
    } finally {
        await browser.close();
        server.close();
    }
    for (const r of out) {
        assert.ok(r.contrast >= 4.5, `white on the fill for ${r.red} is ${r.contrast}:1 (${r.fill})`);
        assert.ok(r.px[0] > r.px[1] + 40 && r.px[0] > r.px[2] + 20, `the fill for ${r.red} is still a red (${r.px})`);
    }
    console.log('live-red-fill: white on every theme\'s live red fill is 4.5:1 or more:', out.map((r) => `${r.red} → ${r.contrast}`).join(', '));
})().catch((e) => { console.error(e); process.exit(1); });
