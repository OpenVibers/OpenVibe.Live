'use strict';
// The actual Global Chat window markup and styles on a narrow landscape viewport. No real chat or iframe is loaded.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const index = read('index.html'), from = index.indexOf('<div id="floating-chat-widget"'), last = 'onmousedown="fcwStartResize(event)"></div>';
const markup = index.slice(from,index.indexOf('</div>',index.indexOf(last,from)+last.length)+6)
    .replace('style="display:none"','').replace('class="floating-chat-widget"','class="floating-chat-widget is-chat-app is-chat-ready"')
    .replace('<div class="fcw-body">','<div class="fcw-body"><div class="fcw-app" aria-label="Neutral display fixture"></div>');
assert.ok(from>0 && markup.includes('fcwClose()') && markup.includes(last));
const css=read('css/style.css')+'\n'+read('css/features/chat-window.css');
const page=(theme,motion)=>{const t=BUILTIN_THEMES.find(x=>x.id===theme),vars=Object.entries(t.variables).map(([k,v])=>`${k}:${v}`).join(';');return `<!doctype html><html data-theme="${theme}" data-theme-mode="${t.mode}" data-ov-motion="${motion}" style="${vars};color-scheme:${t.mode}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';connect-src 'none';form-action 'none'"><style>${css}</style></head><body><div style="position:fixed;inset:0 0 auto 0;height:56px;z-index:10021;background:#123"></div>${markup}<script>window.closes=0;window.fcwClose=()=>{window.closes++};window.fcwStartDrag=()=>{};</script></body></html>`;};
const READ=`(()=>{const w=document.getElementById('floating-chat-widget'),r=e=>{const b=e.getBoundingClientRect();return{l:b.left,t:b.top,r:b.right,b:b.bottom,w:b.width,h:b.height}};const c=w.querySelector('[title="Close"]'),b=r(c),a=r(w.querySelector('.fcw-app')),hit=document.elementFromPoint((b.l+b.r)/2,(b.t+b.b)/2),top=document.elementFromPoint((a.l+a.r)/2,a.t+10),s=getComputedStyle(w);return{win:r(w),app:a,close:b,closeHit:c.contains(hit),appTop:w.contains(top),buttons:[...w.querySelectorAll('.fcw-header-btns button')].filter(e=>e.getClientRects().length).length,grip:getComputedStyle(w.querySelector('.fcw-resize-handle')).display,vw:document.documentElement.clientWidth,overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth,animation:s.animationName,border:s.borderLeftWidth,mode:document.documentElement.dataset.themeMode}})()`;
const closeKey=async p=>{await p.evaluate("document.querySelector('#floating-chat-widget [title=Close]').focus()");assert.equal(await p.evaluate('document.activeElement.title'),'Close');await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});};
const near=(got,want,label)=>assert.ok(Math.abs(got-want)<=1,`${label}: ${got} expected ${want}`);
(async()=>{
    if(!h.findChrome()||process.env.OV_SKIP_BROWSER==='1'){if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('Chrome required');console.log('chat-window-narrow-landscape: skipped');return;}
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--disable-component-update','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND']});
    try{
        for(const theme of ['paper','vibe']) for(const [w,ht,side] of [[568,320,true],[320,240,true],[260,240,true],[256,192,true],[599,320,true],[600,320,true],[601,320,true],[568,499,true],[568,500,true],[568,501,false],[390,844,false],[390,450,false],[1280,800,false],[1280,500,true]]){
            const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width:w,height:ht,block:['http://*/*','https://*/*']});
            try{
                const motion=w===1280&&ht===800?'full':'off';
                await p.goto('data:text/html;base64,'+Buffer.from(page(theme,motion)).toString('base64'),{maxMs:8000});
                await p.evaluate('Promise.allSettled(document.getAnimations().map(a=>a.finished))');
                const m=await p.evaluate(READ),label=`${theme} ${w}×${ht}`;
                assert.equal(m.mode,theme==='paper'?'light':'dark');
                assert.equal(m.animation,motion==='off'?'none':'fcw-open',label+' motion');
                assert.equal(m.overflow,false,label+' no sideways scroll');
                if(side){
                    near(m.win.t,0,label+' top');near(m.win.b,ht,label+' full height');near(m.win.r,m.vw,label+' right');
                    near(m.win.w,Math.min(440,Math.max(260,w*.54),w-47),label+' alongside width');
                    assert.ok(m.app.h>=ht-2&&m.appTop,label+' chat keeps full height over navbar');
                    assert.ok(m.closeHit&&m.close.w>=44&&m.close.h>=44&&m.close.l>=0&&m.close.r<=m.win.l+1,label+' reachable close');
                    assert.deepEqual([m.buttons,m.grip,m.border],[1,'none','1px'],label+' single edge close and one border');
                    if((w===568&&ht===320)||(w===260&&ht===240)){
                        if(theme==='paper'){await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:(m.close.l+m.close.r)/2,y:(m.close.t+m.close.b)/2}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
                        else await closeKey(p);
                        await h.eventually(async()=>assert.equal(await p.evaluate('window.closes'),1,label+' inert close action'));
                        await p.evaluate("document.getElementById('floating-chat-widget').style.setProperty('--fcw-vh','150px')");
                        near((await p.evaluate(READ)).win.b,150,label+' keyboard viewport');
                    }
                }else if(w<=600){near(m.win.l,0,label+' sheet left');near(m.win.r,m.vw,label+' sheet right');near(m.win.b,ht,label+' sheet bottom');assert.ok(m.win.h<ht&&m.buttons===2&&m.grip==='none',label+' unchanged upright/tall sheet');}
                else {near(m.win.w,400,label+' desktop width');near(m.win.h,620,label+' desktop height');assert.ok(m.buttons===2&&m.grip!=='none',label+' unchanged desktop');}
                console.log(`${label}: ${side?'side panel':'unchanged'} ${Math.round(m.win.w)}×${Math.round(m.win.h)}, close ${Math.round(m.close.w)}×${Math.round(m.close.h)}`);
            }finally{await p.close();await ctx.dispose();}
        }
    }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
