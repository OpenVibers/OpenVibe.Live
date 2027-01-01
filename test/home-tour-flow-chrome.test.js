'use strict';
// "One stream. Everywhere." redrawn again (12-16, the owner on the 12-15 version: "the connecting pieces of this and the
// animations and effects and honestly the overall design of this kinda sucks try again", the ways in "need labels",
// "the sizing and overall vibe of it just feels off"; then on a phone: "less square … less background … the lines
// connect directly to the branding of each platform … more fluid and connected"). In real Chrome, with the tour's own
// script and styles:
//   - 1280 px: a wire from every way in to the hub and from the hub to every site's mark, on an arc; no name on another
//     mark; no wire over the hub's words;
//   - the light is transform and opacity only, two packets in and one out along each wire;
//   - a pick lights its own wire and the light takes its colour; Off holds everything still;
//   - 390 px: a wire from every way in, one from under the hub's words to the top of each column of marks and on down
//     it; no box behind a site; nothing wider than the screen.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-tour-flow-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{color-scheme:dark;--bg-card:#151923;--bg-secondary:#121621;--bg-tertiary:#1b2030;--border:#343947;--text-primary:#f0f2f6;--text-secondary:#c3c8d4;--text-muted:#8b93a6;--accent:#2dd4bf}body{margin:0;padding:16px;background:#10141d;color:#f0f2f6;font:15px "DejaVu Sans", system-ui}</style>
<link rel="stylesheet" href="/home-tour.css">
<div id="home-tour-mount"></div>
<script src="/home-tour.js"></script>`;
const server = http.createServer((req, res) => {
    const files = { '/home-tour.js': ['public/js/home-tour.js', 'application/javascript'], '/home-tour.css': ['public/css/home-tour.css', 'text/css'] };
    const f = files[req.url];
    if (f) { res.writeHead(200, { 'content-type': f[1] }); return res.end(fs.readFileSync(path.join(root, f[0]))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
});
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-home-tour-')) });
    try {
        const context = await browser.newContext();
        // Wide: a wire per way in and per site.
        const p = await h.openPage(browser, context, { width: 1280, height: 1000 });
        const errors = [];
        p.on && p.on('pageerror', (e) => errors.push(String(e && e.message || e)));
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        await pause(900);
        const wide = await p.evaluate(`(() => {
            const flow = document.querySelector('.tour-flow'), box = flow.getBoundingClientRect();
            const marks = [...document.querySelectorAll('.tour-site-ico')].map((m) => m.getBoundingClientRect());
            const ends = [...document.querySelectorAll('.tour-wire--out')].map((w) => {
                const end = w.getPointAtLength(w.getTotalLength()), m = marks[Number(w.dataset.k)];
                return Math.round(Math.hypot(end.x + box.left - (m.left + m.width / 2), end.y + box.top - (m.top + m.height / 2)) - m.width / 2);
            });
            const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
            const names = [...document.querySelectorAll('.tour-site-name')].map((n) => n.getBoundingClientRect());
            const clash = names.some((n, i) => marks.some((m, j) => i !== j && hit(n, m)) || names.some((o, j) => i !== j && hit(n, o)));
            const words = [...document.querySelectorAll('.tour-core b, .tour-core small')].map((x) => x.getBoundingClientRect());
            const over = [...document.querySelectorAll('.tour-wire')].some((w) => { const L = w.getTotalLength(); return [...Array(40).keys()].some((i) => { const q = w.getPointAtLength(L * i / 39); const x = q.x + box.left, y = q.y + box.top; return words.some((r) => x > r.left && x < r.right && y > r.top && y < r.bottom); }); });
            const props = new Set();
            document.getAnimations().filter((a) => a.effect && a.effect.target && a.effect.target.closest && a.effect.target.closest('.tour-pkts, .tour-core, .tour-site'))
                .forEach((a) => a.effect.getKeyframes().forEach((k) => Object.keys(k).forEach((x) => { if (!['offset', 'computedOffset', 'easing', 'composite'].includes(x)) props.add(x); })));
            const xs = marks.map((m) => Math.round(m.left));
            return { labels: [...document.querySelectorAll('.tour-in-pick b')].map((b) => b.textContent), wiresIn: document.querySelectorAll('.tour-wire--in').length,
                wiresOut: document.querySelectorAll('.tour-wire--out').length, ends, clash, over, arc: xs[xs.length >> 1] > xs[0] + 40 && xs[xs.length >> 1] > xs[xs.length - 1] + 40,
                pktIn: document.querySelectorAll('.tour-pkt--in').length, pktOut: document.querySelectorAll('.tour-pkt--out').length,
                props: [...props].sort(), docW: document.documentElement.scrollWidth };
        })()`);
        assert.deepStrictEqual(wide.labels, ['Camera', 'Screen', 'OBS', 'Code', 'Robot', 'Encoder'], 'every way in says what it is');
        assert.strictEqual(wide.wiresIn, 6, 'a wire from every way in');
        assert.strictEqual(wide.wiresOut, 8, 'a wire to every site');
        assert.ok(wide.ends.every((d) => d >= 0 && d <= 6), `each wire ends at its site's mark: ${wide.ends}`);
        assert.ok(wide.arc, 'the marks sit on an arc round the hub (the middle furthest out)');
        assert.ok(!wide.clash, 'no name sits on another mark or name');
        assert.ok(!wide.over, 'no wire runs over the hub\'s words');
        assert.strictEqual(wide.pktIn, 2, 'two packets come in');
        assert.strictEqual(wide.pktOut, 8, 'one goes out along every wire at once');
        assert.deepStrictEqual(wide.props, ['opacity', 'transform'], `the light is the compositor's: ${wide.props}`);
        assert.strictEqual(wide.docW, 1280);

        // A pick lights its own wire, and the light is its colour.
        await p.evaluate(`document.querySelector('.tour-in-pick[data-i="4"]').click()`);
        await pause(150);
        const robot = await p.evaluate(`({ lit: [...document.querySelectorAll('.tour-wire--in.is-on')].map((w) => w.dataset.k), pressed: document.querySelector('.tour-in-pick[data-i="4"]').getAttribute('aria-pressed'), src: getComputedStyle(document.querySelector('.tour-flow')).getPropertyValue('--src').trim() })`);
        assert.deepStrictEqual(robot.lit, ['4'], 'the robot\'s wire is lit');
        assert.strictEqual(robot.pressed, 'true');
        assert.strictEqual(robot.src, '#fbbf24', 'the light is the robot\'s colour');

        // Off: nothing moves, the live way stays lit.
        await p.evaluate(`document.documentElement.setAttribute('data-ov-motion', 'off')`);
        await pause(200);
        const off = await p.evaluate(`({ pkts: document.querySelectorAll('.tour-pkt').length, running: document.getAnimations().filter((a) => a.playState === 'running' && a.effect && a.effect.target && a.effect.target.closest && a.effect.target.closest('.tour')).length, lit: document.querySelectorAll('.tour-wire--in.is-on').length })`);
        assert.deepStrictEqual(off, { pkts: 0, running: 0, lit: 1 }, `Off holds still: ${JSON.stringify(off)}`);
        assert.deepStrictEqual(errors, []);

        // A phone: one wire in, one to the top of each column, under the hub's words.
        const q = await h.openPage(browser, context, { width: 390, height: 1800 });
        await q.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        await pause(900);
        const phone = await q.evaluate(`(() => {
            const box = document.querySelector('.tour-flow').getBoundingClientRect(), core = document.querySelector('.tour-core').getBoundingClientRect();
            const outs = [...document.querySelectorAll('.tour-wire--out')];
            const fromHub = outs.filter((w) => w.dataset.depth === '0');
            const marks = [...document.querySelectorAll('.tour-site-ico')].map((m) => m.getBoundingClientRect());
            const names = [...document.querySelectorAll('.tour-site-name')];
            return { wiresIn: document.querySelectorAll('.tour-wire--in').length, fromHub: fromHub.length, down: outs.length - fromHub.length,
                startsUnder: fromHub.every((w) => w.getPointAtLength(0).y + box.top >= core.bottom),
                cols: new Set(marks.map((m) => Math.round(m.left + m.width / 2))).size,
                bare: [...document.querySelectorAll('.tour-site')].every((s) => getComputedStyle(s).backgroundColor === 'rgba(0, 0, 0, 0)' && getComputedStyle(s).borderTopWidth === '0px'),
                round: marks.every((m) => Math.abs(m.width - m.height) < 1) && getComputedStyle(document.querySelector('.tour-site-ico')).borderRadius === '50%',
                namesWhole: names.every((n) => n.scrollWidth <= n.clientWidth),
                docW: document.documentElement.scrollWidth };
        })()`);
        assert.deepStrictEqual(phone, { wiresIn: 6, fromHub: 3, down: 5, startsUnder: true, cols: 3, bare: true, round: true, namesWhole: true, docW: 390 }, JSON.stringify(phone));
        console.log('home-tour-flow-chrome: labelled ways in, an arc of round marks each wired from the hub, light on the compositor, still under Off, columns on a phone');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
