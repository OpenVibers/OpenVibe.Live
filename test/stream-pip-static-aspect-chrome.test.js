'use strict';
// Only the static box's ordinary display geometry, with invented dimensions, no media or services.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (!h.findChrome() || process.env.OV_SKIP_BROWSER === '1') {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('stream-pip-static-aspect: skipped (no Chrome)'); process.exit(0);
}
const root = path.join(__dirname, '../public'), src = fs.readFileSync(path.join(root, 'js/stream-pip.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'css/features/pip.css'), 'utf8');
const take = (from, to) => {
    const a = src.indexOf(from), b = src.indexOf(to, a + 1);
    assert.ok(a >= 0 && b > a, from); return src.slice(a, b);
};
const shape = take('    function watchShape(', '    const _test =');
const placement = src.includes('    function placeStatic(') ? take('    function placeStatic(', '    /** Draw the live PIPs') : 'function placeStatic(){}';
const fixture = `
const BASE=16/9, MIN_PX=150, MAX_H=.85;
let host={container:document.querySelector('main'),overlays:new Map()};
${shape}${placement}
window.row=(i,x,y,w)=>{let el=document.createElement('div'), video=document.createElement('div');
    el.className='ov-pip'; el.tabIndex=0; video.className='ov-pip-video';
    let vw=0,vh=0; Object.defineProperties(video,{videoWidth:{get:()=>vw},videoHeight:{get:()=>vh}});
    el.append(video); host.container.append(el);
    let o={el,container:host.container,aspect:BASE,geom:{x,y,w},pip:{source_msid:i}};
    host.overlays.set(i,o); watchShape(o,video); o.shape=(width,height,event='loadedmetadata')=>{vw=width;vh=height;video.dispatchEvent(new Event(event));};
    return o;
};
window.read=()=>[...host.overlays.values()].map(o=>{
    const r=o.el.getBoundingClientRect(),f=host.container.getBoundingClientRect(),v=o.el.firstChild.getBoundingClientRect();
    return {x:r.left-f.left,y:r.top-f.top,w:r.width,h:r.height,fw:f.width,fh:f.height,vw:v.width,vh:v.height,
        ratio:getComputedStyle(o.el).aspectRatio,portrait:o.el.classList.contains('is-portrait'),
        visible:r.width>0&&r.height>0&&o.el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))};
});
window.clear=()=>{host.container.replaceChildren();host.overlays.clear();};
window.draw=()=>placeStatic(host);
`;
const ratio=(box,a,why)=> {
    assert.ok(box.visible&&box.w>20&&box.h>20,why+' visible '+JSON.stringify(box));
    assert.ok(Math.abs(box.w/box.h-a)<.012,why+' box aspect '+JSON.stringify(box));
    assert.ok(Math.abs(box.vw/box.vh-a)<.055,why+' content aspect '+JSON.stringify(box));
    assert.ok(box.x>=0&&box.y>=0&&box.x+box.w<=box.fw+1&&box.y+box.h<=box.fh+1,why+' inside');
};
const separate=(rows,why)=>rows.forEach((b,i)=>rows.slice(0,i).forEach(a=>assert.ok(
    a.x+a.w<=b.x+.1||b.x+b.w<=a.x+.1||a.y+a.h<=b.y+.1||b.y+b.h<=a.y+.1,why+' no cover '+JSON.stringify(rows))));
(async()=>{
    const browser=await h.launch({tmpDir:fs.mkdtempSync(path.join(os.tmpdir(),'ov-pip-static-aspect-')),args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280]) for(const theme of ['paper','vibe']) {
            const p=await h.openPage(browser,await browser.newContext(),{width,height:900,block:['http://*','https://*']});
            try {
                const vars=Object.entries(BUILTIN_THEMES.find(t=>t.id===theme).variables).map(([k,v])=>k+':'+v).join(';');
                const html=`<!doctype html><html data-ov-motion="off" style="${vars}"><head><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline'"><style>*{box-sizing:border-box}body{margin:0}main{position:relative;width:100%;aspect-ratio:16/9}${css}</style></head><body><main></main><script>${fixture}</script></body></html>`;
                await p.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
                const label=width+' '+theme;
                const r=await p.evaluate(`(()=>{window.a=row(1,.72,.70,.25);draw();const initial=read()[0];a.shape(900,1600);const portrait=read()[0];a.shape(0,0,'resize');const unknown=read()[0];a.shape(900,1600,'resize');const repeated=read()[0];a.shape(1600,900,'resize');const land=read()[0];return {initial,portrait,unknown,repeated,land};})()`);
                ratio(r.portrait,9/16,label+' portrait'); // red on the old static placement; 16:9 instead of 9:16
                ratio(r.initial,16/9,label+' initial'); ratio(r.land,16/9,label+' rotate back');
                assert.equal(r.portrait.portrait,true); assert.equal(r.land.portrait,false);
                assert.deepEqual(r.unknown,r.portrait); assert.deepEqual(r.repeated,r.portrait);
                assert.ok(r.portrait.h<=r.portrait.fh*.85+1); assert.ok(r.portrait.h>r.initial.h*1.4,label+' not a tiny letterbox');
                const more=await p.evaluate(`(()=>{clear();a=row(1,.7,.7,.5);window.b=row(2,.7,.7,.5);window.c=row(3,.7,.7,.5);draw();a.shape(900,1600);b.shape(1600,900);c.shape(1000,1000);return read();})()`);
                ratio(more[0],9/16,label+' three portrait');ratio(more[1],16/9,label+' three landscape');ratio(more[2],1,label+' three square'); separate(more,label);
                await p.evaluate("host.container.style.width='320px'");
                await h.eventually(async()=>{const rows=await p.evaluate('read()');assert.equal(rows[0].fw,320);ratio(rows[0],9/16,label+' resized portrait');ratio(rows[1],16/9,label+' resized landscape');ratio(rows[2],1,label+' resized square');separate(rows,label);});
                for(const type of ['keyDown','keyUp'])await p.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.ok(await p.evaluate("document.activeElement.matches('.ov-pip')"),label+' focus');
                if(width===390){
                    await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                    await p.evaluate("window.tapped=0; document.addEventListener('touchstart',e=>{if(e.target.closest('.ov-pip'))tapped++})");
                    const point=await p.evaluate("(()=>{const r=document.querySelector('.ov-pip').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()");
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.equal(await p.evaluate('tapped'),1,label+' touch hit'));
                }
                console.log(label+': '+r.initial.w+'×'+r.initial.h+' → '+r.portrait.w+'×'+r.portrait.h+' portrait; three shapes, resize, keyboard/touch');
            } finally {await p.close();}
        }
    } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
