'use strict';
// No float helper: exercise the public list and the real player CSS, with no network or media.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const c = require('./helpers/chrome');
const { afterPaint } = require('./helpers/chrome-ready');
c.needChrome('stream-pip-static-sources');
const read = (file) => fs.readFileSync(path.join(__dirname, '../public', file), 'utf8');

async function check(p, label, count) {
    await afterPaint(p, ['.ov-pip']);
    const boxes = await p.evaluate(`[...document.querySelectorAll('.ov-pip')].map(el => {
        const r = el.getBoundingClientRect(), f = el.parentNode.getBoundingClientRect();
        const v = el.querySelector('video').getBoundingClientRect();
        return { x: r.left - f.left, y: r.top - f.top, w: r.width, h: r.height, fw: f.width, fh: f.height,
            visible: v.width > 0 && v.height > 0 && el.contains(document.elementFromPoint(r.left + r.width/2, r.top + r.height/2)) };
    })`);
    assert.equal(boxes.length, count, label);
    for (const [i, b] of boxes.entries()) {
        const why = label + ' ' + JSON.stringify(boxes);
        assert.ok(b.visible && b.w >= 44 && b.h >= 44, why);
        assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= b.fw + 1 && b.y + b.h <= b.fh + 1, why);
        for (const a of boxes.slice(0, i)) {
            assert.ok(a.x + a.w <= b.x + .1 || b.x + b.w <= a.x + .1 || a.y + a.h <= b.y + .1 || b.y + b.h <= a.y + .1, why);
        }
    }
    return boxes;
}

(async () => {
    const browser = await c.start();
    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const ctx = await browser.newContext();
            try {
                const p = await h.openPage(browser, ctx, { width, height: 900, block: ['https://*', 'http://*'] });
                const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
                const page = `<!doctype html><html data-ov-motion="off" style="${vars}"><meta name="viewport" content="width=device-width">
                    <style>*{box-sizing:border-box}body{margin:0}#video-container{position:relative;aspect-ratio:16/9}${read('css/features/pip.css')}</style>
                    <div id="video-container"></div><script>
                    window.fetch = async () => ({ ok: true, json: async () => ({ pips: window.sources }) });
                    window.flvjs = { isSupported: () => true, Events: {}, createPlayer: () => ({ attachMediaElement(){}, on(){}, load(){}, destroy(){} }) };
                    window.show = (...points) => {
                        window.sources = points.map(([x,y,w], i) => ({ source_msid: i+1, stream_id: i+10, live: true, protocol: 'rtmp', defaults: { x,y,w } }));
                        return streamPip.attach({ id: 100, pip_overlays: sources });
                    };
                    ${read('js/stream-pip.js')}</script></html>`;
                await p.send('Emulation.setTouchEmulationEnabled', { enabled: width === 390, maxTouchPoints: 1 });
                await p.goto('data:text/html;base64,' + Buffer.from(page).toString('base64'));
                const label = width + ' ' + theme;
                await p.evaluate('show([0,0,.25],[.7,.7,.25])');
                const [a,b] = await check(p, label + ' distinct', 2);
                assert.deepEqual([a.x,a.y], [0,0]);
                assert.ok(Math.abs(b.x - Math.min(b.fw*.7, b.fw-b.w)) < 1 && Math.abs(b.y - Math.min(b.fh*.7, b.fh-b.h)) < 1, label);
                for (const type of ['keyDown', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                assert.ok(await p.evaluate("document.activeElement.matches('.ov-pip')"), label + ' keyboard focus');
                // A live edit puts both on the same spot; the existing boxes must reflow too.
                await p.evaluate(`sources[0].defaults = sources[1].defaults;
                    dispatchEvent(new CustomEvent('openvibe:pips-changed', { detail: { managed_id: 100 } }))`);
                await c.until(p, 'streamPip.layout()[0].geom.x === .7');
                await check(p, label + ' same spot', 2);
                await p.evaluate('show([.25,.25,.5],[.25,.25,.5])');
                await check(p, label + ' centred', 2);
                await p.evaluate('show([1,1,.6],[1,1,.6],[1,1,.6])');
                await check(p, label + ' same edge', 3);
                await p.evaluate("document.getElementById('video-container').style.width='320px'");
                await check(p, label + ' resized', 3);
                if (width === 390) {
                    await p.evaluate("window.tapped = []; document.addEventListener('touchstart', e => tapped.push(e.target.closest('.ov-pip')?.dataset.pipSource))");
                    for (const id of [1, 2, 3]) {
                        const point = await c.middle(p, `[data-pip-source="${id}"]`);
                        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
                        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    }
                    assert.deepEqual(await p.evaluate('tapped'), ['1', '2', '3']);
                }
                assert.deepEqual(c.thrown(p), []);
                console.log(label + ': distinct defaults, collision, three at edge and resize passed');
            } finally { await ctx.dispose(); }
        }
    } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
