'use strict';
// The old-engine path is decorative only: run the actual home effects in a tiny
// offline document, without ResizeObserver or OffscreenCanvas. Check the drawn
// canvas, not just the insertion of a canvas tag. The modern observer path and
// Motion Off remain controls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const root = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(root, 'public/js/home-fx.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/home-fx.css'), 'utf8');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('home-sparks-without-resizeobserver: Chrome required');
    console.log('home-sparks-without-resizeobserver: skipped (no Chrome)');
    process.exit(0);
}

function fixture(theme, motion, legacy, lite = false) {
    const tokens = BUILTIN_THEMES.find(t => t.id === theme).variables;
    const vars = Object.entries(tokens).map(([k, v]) => k + ':' + v).join(';');
    return '<!doctype html><html data-theme-mode="' + (theme === 'paper' ? 'light' : 'dark') + '" data-ov-motion="' + motion + '" style="' + vars + '"><head>' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">' +
        '<style>body{margin:0;background:var(--bg-primary);color:var(--text-primary)} .hero{box-sizing:border-box;width:100%;height:280px} #page-home{max-width:100%}' + css + '</style></head>' +
        '<body><section id="page-home" class="active"><div class="container"><div class="hero"><div class="hero-content"><h1>Sample home</h1><button id="control" style="min-width:44px;min-height:44px">Example</button></div></div></div></section>' +
        '<script>window.OffscreenCanvas=undefined;' + (legacy ? 'window.ResizeObserver=undefined;' : '') +
        'Object.defineProperty(navigator,"deviceMemory",{value:' + (lite ? 2 : 8) + '});' +
        'window.sparksFrames=0;const clear=CanvasRenderingContext2D.prototype.clearRect;CanvasRenderingContext2D.prototype.clearRect=function(...args){if(this.canvas.classList.contains("hfx-sparks"))window.sparksFrames++;return clear.apply(this,args)};' +
        'document.getElementById("control").addEventListener("click",()=>{window.pressed=true});</script><script>' + js +
        '</script></body></html>';
}
const read = `(() => {
    const hero = document.querySelector('.hero'), r = hero.getBoundingClientRect();
    const canvases = hero.querySelectorAll('canvas.hfx-sparks'), c = canvases[0];
    return { n: canvases.length, actual: c ? [c.width,c.height] : null, expected: [Math.ceil(Math.round(r.width)/2),Math.ceil(Math.round(r.height)/2)],
        frames: sparksFrames, pixels: !!c && c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i) => i%4===3 && v>0),
        scrollWidth: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth,
        pointer: c && getComputedStyle(c).pointerEvents, hidden: c && c.getAttribute('aria-hidden') };
})()`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = async (page, pred) => {
    let m;
    for (let i = 0; i < 50; i++) {
        m = await page.evaluate(read);
        if (pred(m)) return m;
        await sleep(50);
    }
    return m;
};

(async () => {
    const browser = await h.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            for (const [name, legacy, motion, lite] of [
                ['legacy', true, 'full', false], ['modern observer', false, 'full', false],
                ['legacy calm', true, 'reduced', false], ['off', true, 'off', false],
                ['lite', true, 'full', true],
            ]) {
                const context = await browser.newContext();
                const page = await h.openPage(browser, context, { width, height: 844 });
                if (width === 390) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                const label = width + '/' + theme + '/' + name;
                try {
                    await page.goto('data:text/html;base64,' + Buffer.from(fixture(theme,motion,legacy,lite)).toString('base64'));
                    if (motion === 'off' || lite) {
                        await sleep(100);
                        assert.equal((await page.evaluate(read)).n, 0, label + ': no decorative canvas');
                    } else {
                        const first = await wait(page, m => m.n === 1 && m.frames > 1 && m.pixels);
                        assert.equal(first.n, 1, label + ': one canvas even without the observer');
                        assert.deepEqual(first.actual, first.expected, label + ': canvas half the size of the hero');
                        assert.ok(first.frames > 1 && first.pixels, label + ': real drawn sparks');
                        assert.equal(first.pointer, 'none', label + ': decoration does not catch input');
                        assert.equal(first.hidden, 'true');
                        assert.ok(first.scrollWidth <= first.viewport, label + ': no sideways scroll');
                        await page.evaluate(`document.querySelector('.hero').style.height = '324px'; window.dispatchEvent(new Event('resize'))`);
                        const resized = await wait(page, m => m.actual && m.actual[1] === 324 && m.pixels);
                        assert.deepEqual(resized.actual, [width / 2, 162], label + ': resize follows hero');
                        assert.ok(resized.pixels, label + ': draws after resize');
                        // Removing the active page must remove its decorative canvas and stop drawing.
                        await page.evaluate("document.getElementById('page-home').classList.remove('active')");
                        const stopped = await wait(page, m => m.n === 0);
                        assert.equal(stopped.n, 0, label + ': route exit removes canvas');
                        await sleep(100);
                        const frames = await page.evaluate('sparksFrames');
                        await sleep(100);
                        assert.equal(await page.evaluate('sparksFrames'), frames, label + ': no frames after exit');
                        await page.evaluate("document.getElementById('page-home').classList.add('active')");
                        const returned = await wait(page, m => m.n === 1 && m.frames > frames && m.pixels);
                        assert.equal(returned.n, 1, label + ': route return has one canvas');
                        assert.deepEqual(returned.actual, [width / 2, 162], label + ': route return uses current size');
                        assert.ok(returned.pixels, label + ': drawing resumes');
                    }
                    // The synthetic button remains reachable; the canvas is never an input target.
                    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                    assert.equal(await page.evaluate('document.activeElement.id'), 'control', label + ': keyboard reaches button');
                    if (width === 390) {
                        const point = await page.evaluate("(() => { const r=document.getElementById('control').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()");
                        await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
                        await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                        await sleep(100);
                        assert.equal(await page.evaluate('window.pressed === true'), true, label + ': touch reaches button');
                    }
                    console.log(label + ': pass');
                } finally { await page.close(); await context.dispose(); }
            }
        }
    } finally { await browser.close(); }
    console.log('home-sparks-without-resizeobserver: all 20 contexts passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
