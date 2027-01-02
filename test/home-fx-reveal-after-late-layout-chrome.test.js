'use strict';
// A layout shift or viewport resize after the five reveal sweeps must not leave a visible heading blank.
// The page is entirely local: the real effect and its CSS, native observers, and a clock that advances the sweeps.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('home-fx-reveal-after-late-layout-chrome: skipped (no Chrome)');
    process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const clock = `<script>(() => {
    let now = 0, seq = 0;
    const timers = new Map();
    window.setTimeout = (f, ms, ...args) => { timers.set(++seq, { at: now + (Number(ms) || 0), f, args }); return seq; };
    window.clearTimeout = id => timers.delete(id);
    window.tick = ms => {
        const end = now + ms;
        for (;;) {
            let id = 0, t = null;
            for (const [k, v] of timers) if (v.at <= end && (!t || v.at < t.at)) { id = k; t = v; }
            if (!t) break;
            timers.delete(id); now = t.at; t.f(...t.args);
        }
        now = end;
        return timers.size;
    };
    window.scrolls = 0;
    addEventListener('scroll', () => { window.scrolls++; });
})();</script>`;
const html = (theme, motion) => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k, v]) => k + ':' + v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="${motion}" style="${vars};--ov-dur-4:0ms"><head>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'">
<style>${read('css/home-fx.css')}
body{margin:0;color:var(--text-primary);background:var(--bg-primary)}
#page-home{height:2300px;position:relative}
.home-part{position:absolute;width:45%;height:300px;left:0;content-visibility:auto;contain-intrinsic-size:300px}
.section-header{height:48px;margin:0;display:block}
.free{position:absolute;left:50%;width:45%}
#resize-part,#resize-free{top:940px}
#shift-part,#shift-free{top:1350px}
#below{top:1800px}
</style>${clock}</head><body><section id="page-home" class="active">
<div id="resize-part" class="home-part"><div id="resize" class="section-header">Resize</div></div>
<div id="resize-free" class="section-header free">Resize without section wrapper</div>
<div id="shift-part" class="home-part"><div id="shift" class="section-header">Shift</div></div>
<div id="shift-free" class="section-header free">Shift without section wrapper</div>
<div id="below" class="section-header free">Still below</div>
</section><script>${read('js/home-fx.js')}</script></body></html>`;
};
const wait = ms => new Promise(ok => setTimeout(ok, ms));
const state = `(() => Object.fromEntries(['resize','resize-free','shift','shift-free','below'].map(id => {
    const e = document.getElementById(id), r = e.getBoundingClientRect();
    return [id, { shown:e.classList.contains('is-in'), opacity:getComputedStyle(e).opacity, top:r.top, bottom:r.bottom }];
})))()`;
(async () => {
    const browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    let checked = 0;
    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) for (const motion of ['full', 'reduced', 'off']) {
            const context = await browser.newContext(), p = await h.openPage(browser, context, { width, height: 844, block: ['http://*', 'https://*'] });
            const label = width + ' ' + theme + ' ' + motion;
            try {
                if (width === 390) await p.send('Emulation.setTouchEmulationEnabled', { enabled:true, maxTouchPoints:1 });
                await p.goto('data:text/html;base64,' + Buffer.from(html(theme, motion)).toString('base64'));
                await wait(100);
                for (const ms of [1200, 2000, 2000, 2000, 2000]) {
                    await p.evaluate('tick(' + ms + ')');
                    await wait(65);
                }
                assert.strictEqual(await p.evaluate('tick(1)'), 0, label + ' all five sweeps have ended');
                const before = await p.evaluate(state);
                if (motion === 'off') assert.ok(Object.values(before).every(e => e.opacity === '1'), label + ' motion off is never hidden');
                else assert.ok(Object.values(before).every(e => !e.shown && e.opacity === '0'), label + ' all targets start below the viewport');

                // Height grows without a scroll; the first pair enters only the old bottom margin.
                await p.send('Emulation.setDeviceMetricsOverride', { width, height:970, deviceScaleFactor:1, mobile:width < 700 });
                await wait(500);
                const resized = await p.evaluate(state);
                for (const id of ['resize', 'resize-free']) {
                    assert.ok(resized[id].top < 970 && resized[id].bottom > 0, label + ' resize target is in the viewport');
                    assert.ok(resized[id].opacity === '1' && (motion === 'off' || resized[id].shown), label + ' late resize reveals ' + id + ': ' + JSON.stringify(resized[id]));
                }
                // An unrelated change to the layout, no DOM insertion, shifts the next pair just inside the fold.
                await p.evaluate("document.getElementById('shift-part').style.top='946px'; document.getElementById('shift-free').style.top='946px'");
                await wait(500);
                const shifted = await p.evaluate(state);
                for (const id of ['shift', 'shift-free']) {
                    assert.ok(shifted[id].top < 970 && shifted[id].bottom > 0, label + ' shifted target is in the viewport');
                    assert.ok(shifted[id].opacity === '1' && (motion === 'off' || shifted[id].shown), label + ' late layout shift reveals ' + id + ': ' + JSON.stringify(shifted[id]));
                }
                assert.ok(shifted.below.top >= 970 && (motion === 'off' || !shifted.below.shown), label + ' genuinely below still waits');
                assert.strictEqual(await p.evaluate('scrolls'), 0, label + ' neither change needed a scroll');
                assert.strictEqual(await p.evaluate('document.documentElement.scrollWidth<=innerWidth'), true, label + ' no sideways scroll');
                checked++;
                console.log(label + ' resize and shift visible; below remains outside');
            } finally { await p.close(); await context.dispose(); }
        }
    } finally { await browser.close(); }
    console.log('home-fx-reveal-after-late-layout-chrome: ' + checked + ' views passed');
})().catch(err => { console.error(err); process.exit(1); });
