'use strict';
// The trim dialog's real range markup and input handlers on a neutral, local page.
// A numeric intent replaces media time; no media source, playback, account or save/delete path runs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('clip-trim-range-chrome: skipped'); process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const source = read('js/clip-editor.js');
const at = source.indexOf('    const fmt = (s) => {', source.indexOf('function _buildClipTrimModal('));
const end = source.indexOf('    // Loop playback', at);
assert.ok(at > 0 && end > at, 'the real display-only trim range block is present');
const block = source.slice(at, end).replace('src="/api/clips/${Number(clipId)}/file" muted playsinline autoplay', 'muted playsinline');
assert.ok(!/\b(?:src=|autoplay|fetch\(|\.play\()/i.test(block), 'the fixture cannot load or play media');
const page = (theme, duration, title) => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k+':'+v).join(';');
    return `<!doctype html><html data-ov-motion="off" style="${vars};color-scheme:${theme==='paper'?'light':'dark'}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src 'none'; connect-src 'none'; form-action 'none'"><style>${read('css/style.css')}</style></head><body><script>
        Object.defineProperty(HTMLMediaElement.prototype,'currentTime',{get(){return this.intent||0},set(v){this.intent=v}});
        (function(dur,defaultTitle){${block}})(${duration},${JSON.stringify(title)});
    </script></body></html>`;
};
const state = `(() => {
    const get = id => document.getElementById('clip-trim-'+id), a=get('start'), b=get('end'), range=get('region');
    const rect=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}};
    return {start:+a.value,end:+b.value, labels:['start','len','end'].map(x=>get(x+'-lbl').textContent),
        names:[a,b].map(e=>Array.from(e.labels||[],l=>l.textContent.trim()).join(' ')),
        sizes:[a,b].map(rect), left:parseFloat(range.style.left), right:parseFloat(range.style.right),
        focus:document.activeElement?.id, overflow:document.documentElement.scrollWidth-innerWidth,
        intent:get('video').currentTime, noMedia:!get('video').currentSrc&&!get('video').getAttribute('src')};
})()`;
const press = async (p,key,code=key) => {
    const n = {Tab:9,ArrowRight:39,ArrowLeft:37,Home:36,End:35}[key];
    for (const type of ['rawKeyDown','keyUp']) await p.send('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:n,nativeVirtualKeyCode:n});
};
const fmt = s => `${Math.floor(s/60)}:${(s%60).toFixed(1).padStart(4,'0')}`;
const close = (a,b) => Math.abs(a-b)<1e-4;
function verify(v,dur,where) {
    assert.deepEqual(v.names,['Start','End'],where+': both ranges have their displayed accessible label');
    assert.ok(v.sizes.every(r=>r.w>=44&&r.h>=44),where+': 44px range targets '+JSON.stringify(v.sizes));
    assert.ok(v.noMedia&&v.overflow<=0,where+': no source or horizontal overflow');
    assert.ok(v.end-v.start>=1-1e-4,where+': at least a second');
    assert.deepEqual(v.labels,[fmt(v.start),fmt(v.end-v.start),fmt(v.end)],where+': labels match numeric ranges');
    assert.ok(close(v.left,v.start/dur*100)&&close(v.right,(1-v.end/dur)*100),where+': painted interval matches ranges');
}
async function touch(p, index, from, to) {
    const r=(await p.evaluate(state)).sizes[index], y=r.y+r.h/2;
    const x=f=>r.x+Math.min(r.w-2,Math.max(2,r.w*f));
    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:x(from),y}]});
    await p.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x(to),y}]});
    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    return p.evaluate(state);
}
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280]) for(const theme of ['paper','vibe']) for(const [kind,dur] of [['live',30],['finished',45]]) {
            const context=await browser.newContext(), p=await h.openPage(browser,context,{width,height:900,block:['http://*','https://*']});
            const where=`${width} ${theme} ${kind}`;
            try {
                const html='data:text/html;base64,'+Buffer.from(page(theme,dur,kind+' fixture')).toString('base64');
                await p.goto(html);
                let v=await p.evaluate(state); verify(v,dur,where+' initial');
                await press(p,'Tab'); v=await p.evaluate(state); assert.equal(v.focus,'clip-trim-start',where+' Tab reaches start');
                await press(p,'ArrowRight'); v=await p.evaluate(state); assert.equal(v.start,.1,where+' start keyboard step'); verify(v,dur,where+' start key');
                await press(p,'Tab'); v=await p.evaluate(state); assert.equal(v.focus,'clip-trim-end',where+' Tab reaches end');
                await press(p,'ArrowLeft'); v=await p.evaluate(state); assert.equal(v.end,dur-.1,where+' end keyboard step'); verify(v,dur,where+' end key');
                await press(p,'Home'); v=await p.evaluate(state); assert.equal(v.end,1.1,where+' keyboard clamp'); verify(v,dur,where+' key clamp');
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                await p.goto(html);
                v=await touch(p,0,.02,.4); assert.ok(v.start>0&&v.start<dur-1,where+' touch start moved'); verify(v,dur,where+' touch start');
                v=await touch(p,1,.98,.7); assert.ok(v.end<dur&&v.end>v.start,where+' touch end moved'); verify(v,dur,where+' touch end');
                console.log(where+': keyboard and touch trim range display');
            } finally { await p.close(); await context.dispose(); }
        }
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
