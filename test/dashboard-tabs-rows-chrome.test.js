'use strict';
// The dashboard's tabs (nine since 2027-01-01's Where from: three even rows of three) on a narrow phone (12-13, Codex's note #718 at 360 px): they went 3 / 3 / 1, Points on a
// row of its own. Real Chrome, the real style.css and the dashboard's own tab markup, at 320, 360 and 390 px: three rows
// of three, every tab at least 44 px tall, no tab's words wider than the tab, no sideways scroll.
//   node test/dashboard-tabs-rows-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('dashboard-tabs-rows-chrome: skipped'); process.exit(0); }

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public', 'css', 'style.css'), 'utf8');
const frag = fs.readFileSync(path.join(root, 'public', 'fragments', 'dashboard.html'), 'utf8');
const tabs = (/<div class="ch-tabs dash-tabs"[\s\S]*?<\/div>/.exec(frag) || [''])[0];
assert.ok(tabs.includes('data-dtab="points"'), 'the dashboard tab row was found');
const page = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/s.css"></head>
<body style="margin:0"><main style="padding:0 16px">${tabs}</main></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/s.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(css); }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'dash-tabs-')) });
    try {
        for (const width of [320, 360, 390]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 700 });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
            const m = await p.evaluate(`(() => {
                const t = [...document.querySelectorAll('.dash-tabs > .ch-tab')];
                const rows = [...new Set(t.map((x) => Math.round(x.getBoundingClientRect().top)))];
                return { n: t.length, rows: rows.length, minH: Math.min(...t.map((x) => x.getBoundingClientRect().height)),
                    spill: t.filter((x) => x.scrollWidth > x.clientWidth + 1).map((x) => x.textContent.trim()), doc: document.documentElement.scrollWidth };
            })()`);
            assert.strictEqual(m.n, 9, `${width} px: nine tabs, Where from among them (2027-01-01)`);
            assert.strictEqual(m.rows, 3, `${width} px: three rows, none with one tab alone (${m.rows})`);
            assert.ok(m.minH >= 44, `${width} px: every tab 44 px tall (${m.minH})`);
            assert.deepStrictEqual(m.spill, [], `${width} px: no tab's words spill`);
            assert.strictEqual(m.doc, width, `${width} px: no sideways scroll`);
        }
        // 12-13 (note #859 at 320 px): "Moderation" split as Moderati / on and its taller tab set the first row out of
        // line. With a wide font (so it must wrap), it breaks only at its soft hyphens, and every tab in a row is as tall.
        assert.ok(frag.includes('Mode&shy;ra&shy;tion'), 'the fragment marks where Moderation may break');
        const wide = await h.openPage(browser, await browser.newContext(), { width: 320, height: 700 });
        await wide.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        await wide.evaluate(`(() => { const st = document.createElement('style'); st.textContent = '.dash-tabs > .ch-tab { font-family: "DejaVu Sans", Verdana, sans-serif !important; }'; document.head.append(st); return 1; })()`);
        const w = await wide.evaluate(`(() => {
            const t = [...document.querySelectorAll('.dash-tabs > .ch-tab')];
            const byRow = {};
            for (const x of t) { const r = x.getBoundingClientRect(); (byRow[Math.round(r.top)] = byRow[Math.round(r.top)] || []).push(Math.round(r.height)); }
            return { rows: Object.values(byRow), wrap: getComputedStyle(t.find((x) => x.dataset.dtab === 'moderation')).overflowWrap };
        })()`);
        assert.ok(w.rows.every((hs) => hs.every((x) => x === hs[0])), `every tab in a row is as tall: ${JSON.stringify(w.rows)}`);
        // Breaking anywhere split it as Moderati / on; break-word breaks only a word that has no other place (the soft hyphens).
        assert.notStrictEqual(w.wrap, 'anywhere', 'a tab name never breaks anywhere');
        console.log('dashboard-tabs-rows-chrome: three rows at 320, 360 and 390 px, every tab whole; Moderation breaks at its hyphen, rows aligned');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
