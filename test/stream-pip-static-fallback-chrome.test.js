'use strict';
// Render the actual PiP box without the float helper, keeping the video element
// inert (no src or playback). Only presentation and the ordinary focus target
// are exercised: no stream, account, storage or service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root,'public/js/stream-pip.js'),'utf8');
const css = fs.readFileSync(path.join(root,'public/css/features/pip.css'),'utf8');
const entry = '    window.streamPip = {';
assert.equal(source.split(entry).length, 2);
// Expose the existing private builder only inside this offline fixture. The
// normal attach path also opens playback; this test never calls it.
const exposed = source.replace(entry, '    window.fixtureBuild = build;\n' + entry);
const script = text => '<script>' + text.replace(/<\/script/gi,'<\\/script') + '</script>';
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('stream-pip-static-fallback-chrome: skipped (no Chrome)'); process.exit(0);
}
function page(theme,width,height,engine) {
    const vars=Object.entries(BUILTIN_THEMES.find(t=>t.id===theme).variables).map(([k,v])=>k+':'+v).join(';');
    return '<!doctype html><html data-ov-motion="off" style="'+vars+'"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; connect-src \'none\'; media-src \'none\'; form-action \'none\'">'
        + '<style>*,*::before,*::after{box-sizing:border-box}body{margin:0}#frame{position:relative;width:'+width+'px;height:'+height+'px;background:#234}#main-picture{height:100%;width:100%;background:#468}'+css+'</style></head>'
        + '<body><div id="frame"><div id="main-picture"></div></div>'
        + script('window.fetch=()=>{throw Error("Unexpected request")}; window.escapeHtml=s=>String(s);')
        + (engine ? script('window.OVFloat={attach(el,opts){Object.assign(el.style,{left:"20px",top:"15px",width:"200px",height:"100px"});opts.frame.append(el);return {geom:()=>({muted:true}),setAspect(){}};}};') : '')
        + script(exposed)
        + script('window.fixture={slot:1,hostId:1,pip:{source_msid:2,title:"Fixture picture",defaults:{w:.25},muted:true}};fixtureBuild(fixture,document.getElementById("frame"));')
        + '</body></html>';
}
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    let cells=0;
    try {
        for(const width of [390,1280]) for(const theme of ['paper','vibe']) for(const mode of ['fallback','engine','small']) {
            const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width,height:900,block:['http://*','https://*']});
            try {
                const frameW=mode==='small'?120:width, frameH=mode==='small'?80:Math.round(width*9/16);
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:width===390,maxTouchPoints:1});
                await p.goto('data:text/html;base64,'+Buffer.from(page(theme,frameW,frameH,mode==='engine')).toString('base64'));
                await h.eventually(async()=>assert.ok(await p.evaluate('!!document.querySelector(".ov-pip")')));
                const info=await p.evaluate(`(()=>{const box=document.querySelector('.ov-pip'), f=document.getElementById('frame').getBoundingClientRect(), b=box.getBoundingClientRect(),v=box.querySelector('video'),r=v.getBoundingClientRect();
                    return {w:b.width,h:b.height,x:b.left-f.left,y:b.top-f.top,inside:b.left>=f.left-.5&&b.top>=f.top-.5&&b.right<=f.right+.5&&b.bottom<=f.bottom+.5,video:r.width>0&&r.height>0,src:v.getAttribute('src'),tab:box.tabIndex,coarse:matchMedia('(pointer: coarse)').matches,motion:getComputedStyle(box).transitionDuration,overflow:document.documentElement.scrollWidth>innerWidth}})()`);
                const label=width+' '+theme+' '+mode;
                const expected=mode==='engine'?200:Math.min(frameW,Math.max(150,frameW*.25));
                assert.ok(Math.abs(info.w-expected)<=1,label+' visible width '+JSON.stringify(info));
                assert.ok(info.h>30&&info.video&&info.inside&&!info.overflow,label+' whole box visible and contained '+JSON.stringify(info));
                assert.equal(info.src,null,label+' no actual video source');
                assert.equal(info.tab,0,label+' focus target');
                assert.equal(info.coarse,width===390,label+' real touch/desktop media query');
                assert.equal(info.motion,'0s',label+' motion off');
                for(const type of ['keyDown','keyUp']) await p.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.ok(await p.evaluate('document.activeElement===document.querySelector(".ov-pip")'),label+' keyboard focus');
                if(mode==='engine') assert.deepEqual([info.x,info.y,info.h],[20,15,100],label+' engine placement unchanged');
                else assert.ok(Math.abs(info.x+info.w-frameW)<=1&&Math.abs(info.y+info.h-frameH)<=1,label+' static bottom-right placement');
                cells++;
            } finally {await p.close();await ctx.dispose();}
        }
    } finally {await browser.close();}
    assert.equal(cells,12);
    console.log('stream-pip-static-fallback-chrome: '+cells+' inert boxes visible, contained, theme and focus controls passed');
})().catch(e=>{console.error(e);process.exitCode=1});
