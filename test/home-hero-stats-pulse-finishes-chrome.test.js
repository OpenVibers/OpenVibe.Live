'use strict';
// The shared hero board's live dot keeps its colour, but its decorative ring must finish.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { board } = require('../public/js/home-hero-copy');
const { extract } = require('../server/web/critical-css');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1' || process.env.OV_REQUIRE_CHROME === '1') throw Error('Chrome required');
    console.log('home-hero-stats-pulse-finishes-chrome: skipped (no Chrome)'); process.exit(0);
}

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const stats = { liveNow: 2, viewersNow: 12, weeklyActive: 1000, users: 100, anons: 200 };
const css = read('public/css/features/home.css');
const core = extract(css, JSON.parse(read('public/css/critical-home.json')).selectors, 'features/home.css');
const style = css => '<style>' + css + '</style>';
const script = src => '<script>' + src.replace(/<\/script/gi, '<\\/script') + '</script>';
const pageHTML = (theme, home) => {
    const colors = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k, v]) => k + ':' + v).join(';');
    return '<!doctype html><html data-theme="' + theme + '" data-ov-motion="full"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; img-src data:; connect-src \'none\'">' +
        style(read('public/css/style.css')) + style(home) + style(':root{' + colors + '}') +
        '</head><body><section class="active" id="page-home"><div class="hero fx-live" data-fx-viewport><div class="hero-stats" id="hero-stats">' +
        board.strip(stats) + '</div></div></section>' + script(read('public/js/home-hero-copy.js')) + '</body></html>';
};
const inspect = `(() => {
    const dot = document.querySelector('.hsd-pulse'), pane = dot.closest('.hsd-now'), r = dot.getBoundingClientRect();
    const ring = document.getAnimations().find(a => a.animationName === 'hsdPulse');
    return { count: getComputedStyle(dot, '::after').animationIterationCount,
        opacity: getComputedStyle(dot, '::after').opacity, name: getComputedStyle(dot, '::after').animationName,
        color: getComputedStyle(dot).backgroundColor, size: [r.width,r.height], running: ring?.playState === 'running',
        quiet: pane.hasAttribute('data-quiet'), hidden: dot.getAttribute('aria-hidden'), tab: dot.tabIndex, wide: document.documentElement.scrollWidth };
})()`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-hero-pulse-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp });
        for (const theme of ['paper', 'vibe']) for (const width of [390, 1280]) {
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width, height: 900, block: ['http://*', 'https://*'] });
            const label = theme + '/' + width;
            try {
                await p.goto('data:text/html;base64,' + Buffer.from(pageHTML(theme, core)).toString('base64'));
                const initial = await p.evaluate(inspect);
                assert.equal(initial.name, 'hsdPulse', label + ': first paint has the ring');
                assert.equal(initial.count, '2', label + ': a finite two rounds, not an infinite pulse');
                assert.equal(initial.running, true, label + ': the ring starts');
                await p.evaluate(`window.firstRing=document.getAnimations().find(a=>a.animationName==='hsdPulse'); document.head.insertAdjacentHTML('beforeend', ${JSON.stringify(style(css))})`);
                // A later full stylesheet and ordinary live-stat refresh must not restart the effect.
                const refreshed = await p.evaluate(`OVHomeHeroCopy.now.apply(document.querySelector('.hsd-now'), {live:2}); ${inspect}`);
                assert.equal(refreshed.count, '2', label + ': full sheet also finite');
                assert.equal(await p.evaluate("firstRing===document.getAnimations().find(a=>a.animationName==='hsdPulse')"), true, label + ': same ring across stylesheet and stats refresh');
                assert.deepEqual([refreshed.hidden, refreshed.tab], ['true', -1], label + ': decorative, not a control');
                // One full real-time run; the remaining cells seek the real CSS animation to its last millisecond.
                if (theme === 'paper' && width === 390) await pause(4500);
                else await p.evaluate("const a = document.getAnimations().find(a=>a.animationName==='hsdPulse');a.currentTime=4399");
                await h.eventually(async () => {
                    const end = await p.evaluate(inspect);
                    assert.equal(end.running, false, label + ': no live ring at rest');
                    assert.equal(end.opacity, '0', label + ': ring invisible when finished');
                    assert.equal(end.color, initial.color, label + ': live dot retains colour');
                    assert.deepEqual(end.size, [8, 8], label + ': dot stays eight pixels');
                    assert.ok(end.wide <= width, label + ': no sideways scroll');
                });
                await p.evaluate("OVHomeHeroCopy.now.apply(document.querySelector('.hsd-now'), {live:2})");
                await pause(100);
                assert.equal((await p.evaluate(inspect)).running, false, label + ': unchanged live facts do not restart');
                await p.evaluate("OVHomeHeroCopy.now.apply(document.querySelector('.hsd-now'), {live:0})");
                const quiet = await p.evaluate(inspect);
                assert.equal(quiet.name, 'none', label + ': quiet is still');
                assert.equal(quiet.quiet, true);
                await p.evaluate("OVHomeHeroCopy.now.apply(document.querySelector('.hsd-now'), {live:2})");
                const again = await p.evaluate(inspect);
                assert.equal(again.running, true, label + ': a new live state may pulse');
                assert.equal(again.count, '2');
                await p.evaluate("document.documentElement.dataset.ovMotion='off'");
                const off = await p.evaluate(inspect);
                assert.equal(off.name, 'none', label + ': motion off cancels the ring');
                assert.equal(off.opacity, '0');
                assert.equal(off.color, initial.color);
                console.log(label + ': live ring finishes; refreshed live holds; quiet/off still; new live finite');
            } finally { await p.close(); await ctx.dispose(); }
        }
    } finally { await browser?.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
