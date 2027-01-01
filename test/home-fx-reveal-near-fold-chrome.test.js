'use strict';
// A section just inside the true viewport must be revealed by the safety sweep,
// even when outside the reveal animation's smaller observer. No home service or media.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('home-fx-reveal-near-fold-chrome: skipped (no Chrome)');
    process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const html = (theme, motion) => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="${motion}" style="${vars};--ov-dur-4:0ms">
<head><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'">
<style>${read('css/home-fx.css')}
html,body{margin:0;color:var(--text-primary);background:var(--bg-primary)}
#page-home{height:4100px;position:relative}
.home-part{position:absolute;left:0;width:45%;height:300px;content-visibility:auto;contain-intrinsic-size:300px}
.section-header{height:48px;margin:0;display:block}
#past-part{top:1100px}#near-part{top:2200px}#below-part{top:2500px}
#free{position:absolute;top:2200px;left:50%;width:45%}
#same-part-below{margin-top:156px}
</style></head><body><section id="page-home" class="active">
<div class="home-part" id="past-part"><div class="section-header" id="past">Passed section</div></div>
<div class="home-part" id="near-part"><div class="section-header" id="near">Near section</div><div class="section-header" id="same-part-below">Below, same section</div></div>
<div class="section-header" id="free">Near without section wrapper</div>
<div class="home-part" id="below-part"><div class="section-header" id="below">Below section</div></div>
</section><script>${read('js/home-fx.js')}</script></body></html>`;
};
const wait = ms => new Promise(ok => setTimeout(ok, ms));
const state = `(() => Object.fromEntries(['past','near','free','same-part-below','below'].map(id => {
    const e=document.getElementById(id), r=e.getBoundingClientRect();
    return [id,{shown:e.classList.contains('is-in'),opacity:getComputedStyle(e).opacity,top:r.top,bottom:r.bottom}];
})))()`;
(async () => {
    const browser = await h.launch({ args: ['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
        for (const width of [390,1280]) for (const theme of ['paper','vibe']) for (const motion of ['full','reduced','off']) {
            const context=await browser.newContext(), p=await h.openPage(browser,context,{width,height:844,block:['http://*','https://*']});
            const label=width+' '+theme+' '+motion;
            try {
                if(width===390) await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                await p.goto('data:text/html;base64,'+Buffer.from(html(theme,motion)).toString('base64'));
                await wait(100);
                const initial=await p.evaluate(state);
                if(motion==='off'){
                    assert.ok(Object.values(initial).every(e=>e.opacity==='1'),label+' motion off is never hidden');
                    continue;
                }
                assert.ok(Object.values(initial).every(e=>!e.shown),label+' off-screen elements wait');
                // Adjacent boundary: while the painted top is outside by ~1px, neither target reveals.
                await p.evaluate("scrollTo(0,2200+18-(innerHeight+1))");
                await wait(500);
                const outside=await p.evaluate(state);
                assert.ok(outside.near.top>=844 && !outside.near.shown && !outside.free.shown,label+' just outside waits');
                // Move two pixels down: the painted target is within the real viewport, not the animation root.
                await p.evaluate("scrollTo(0,2200+18-(innerHeight-1))");
                await wait(500); // scroll-settle sweep at 140ms; sufficient for delayed display
                const visible=await p.evaluate(state);
                assert.ok(visible.near.top<844 && visible.near.bottom>0,label+' target is within true viewport');
                assert.ok(visible.near.shown && visible.near.opacity==='1',label+' grouped near-fold content revealed: '+JSON.stringify(visible.near));
                assert.ok(visible.free.shown && visible.free.opacity==='1',label+' ungrouped near-fold content revealed');
                assert.ok(visible.past.shown && visible.past.bottom<=0,label+' passed section revealed');
                assert.ok(!visible['same-part-below'].shown && !visible.below.shown,label+' below-fold sibling and section wait');
                assert.ok(await p.evaluate('document.documentElement.scrollWidth<=innerWidth'),label+' no sideways scroll');
                // A genuine browser touch scroll on mobile, PageDown on desktop, reaches the next section.
                if(width===390){
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:180,y:700}]});
                    for(const y of [650,550,450,350,250]) { await p.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:180,y}]}); await wait(45); }
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'PageDown',code:'PageDown',windowsVirtualKeyCode:34});
                    await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'PageDown',code:'PageDown',windowsVirtualKeyCode:34});
                }
                await wait(700);
                const next=await p.evaluate(state);
                assert.ok(next.below.shown && next.near.shown,label+' reveal on later scroll, no hide on leaving');
                console.log(label+' visible near/far: '+JSON.stringify(visible));
            } finally {await p.close();await context.dispose();}
        }
    } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
