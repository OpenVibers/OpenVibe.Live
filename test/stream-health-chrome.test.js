'use strict';
// Task AC — stream health summary card after a stream, rendered in real Chrome at 1280 and 390 px:
// plain-words lines ("Dropped 3 times, all on mobile data · longest gap 25 s", "Switched phone → desktop at 21:14"),
// one clear tip, hidden when there is nothing to say, no horizontal overflow.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('stream-health-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(root, 'public/js/stream-health-events.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/features/broadcast.css'), 'utf8');
const fragment = fs.readFileSync(path.join(root, 'public/fragments/broadcast.html'), 'utf8');
const broadcast = fs.readFileSync(path.join(root, 'public/js/broadcast.js'), 'utf8');
assert.ok(fragment.includes('id="bc-stream-health"'), 'the studio stream manager has the stream-health area');
assert.ok(/health-summary/.test(broadcast) && /\/health-event/.test(broadcast), 'the studio loads the summary and posts its own session facts');

const html = `<!doctype html><html lang="en" data-theme="vibe"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/broadcast.css">
<style>
:root{color-scheme:dark;--bg-primary:#0a0f1c;--bg-secondary:#101828;--bg-tertiary:#172238;--bg-card:#131c2e;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--accent:#3b82f6;--border:#23314b;--accent-light:#60a5fa;--success:#22c55e;--warning:#f59e0b;--danger:#ef4444}
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg-primary);color:var(--text-primary);font:14px/1.4 Inter,system-ui,sans-serif}
.wrap{max-width:900px;margin:0 auto}
@media (max-width:520px){.wrap{max-width:none}}
</style></head><body><div class="wrap"><div class="bc-health-section" id="bc-stream-health" hidden></div></div>
<script src="/stream-health-events.js"></script></body></html>`;

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/broadcast.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    if (u.pathname === '/stream-health-events.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(js); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stream-health-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [1280, 390]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 800 });
            await p.goto(base, { maxMs: 6000 });
            const out = await p.evaluate(`(() => {
                const el = document.getElementById('bc-stream-health');
                const ok = OVStreamHealthEvents.renderSummary(el, {
                    has_data: true,
                    lines: ['Dropped 3 times, all on mobile data · longest gap 25 s', 'Switched phone → desktop at 21:14', 'Camera → screen share at 21:15'],
                    tip: 'Wi-Fi would have avoided 3 drops',
                });
                const card = el.querySelector('.bc-health-card');
                const lines = [...el.querySelectorAll('.bc-health-line')].map((n) => n.textContent);
                const tip = (el.querySelector('.bc-health-tip-t') || {}).textContent || '';
                const r = card.getBoundingClientRect();
                const icon = !!el.querySelector('[data-ov-icon]');
                const hiddenAfter = OVStreamHealthEvents.renderSummary(el, { has_data: false, lines: [] });
                return { ok, hidden: el.hidden, lines, tip, cardW: Math.round(r.width), cardH: Math.round(r.height), hiddenAfter, overflow: document.documentElement.scrollWidth - window.innerWidth,
                    icon };
            })()`);
            assert.strictEqual(out.ok, true);
            assert.strictEqual(out.hidden, true, `${width}: hidden when there is nothing to say`);
            assert.strictEqual(out.hiddenAfter, false);
            assert.deepStrictEqual(out.lines, ['Dropped 3 times, all on mobile data · longest gap 25 s', 'Switched phone → desktop at 21:14', 'Camera → screen share at 21:15']);
            assert.strictEqual(out.tip, 'Wi-Fi would have avoided 3 drops');
            assert.ok(out.cardW > 200 && out.cardH > 60, `${width}: the card is laid out (${out.cardW}x${out.cardH})`);
            assert.ok(out.icon, `${width}: the tip uses a data-ov-icon glyph`);
            assert.ok(out.overflow <= 1, `${width}: no horizontal overflow (${out.overflow})`);

            // The full rendered card is visible at this width (not hidden) before the empty call.
            const visible = await p.evaluate(`(() => {
                const el = document.getElementById('bc-stream-health');
                OVStreamHealthEvents.renderSummary(el, { has_data: true, lines: ['Dropped 3 times, all on mobile data · longest gap 25 s', 'Switched phone → desktop at 21:14'], tip: 'Wi-Fi would have avoided 3 drops' });
                const s = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return { display: s.display, visible: s.visibility !== 'hidden' && r.width > 0 && r.height > 0, right: Math.round(r.right), vw: window.innerWidth };
            })()`);
            assert.strictEqual(visible.display, 'block');
            assert.strictEqual(visible.visible, true, `${width}: summary card visible after a stream`);
            assert.ok(visible.right <= visible.vw + 1, `${width}: card stays inside the viewport`);
            await p.close(); await context.dispose();
        }
        console.log('stream-health-chrome: plain-words summary card, tip and hide state at 1280/390');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
