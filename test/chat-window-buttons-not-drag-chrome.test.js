'use strict';
// The actual widget markup and local drag/close functions, with no embedded chat, account or network.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('chat-window-buttons-not-drag-chrome: skipped (no Chrome)'); process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const index = read('index.html'), from = index.indexOf('<div id="floating-chat-widget"'), last = 'onmousedown="fcwStartResize(event)"></div>';
const markup = index.slice(from, index.indexOf('</div>', index.indexOf(last, from) + last.length) + 6)
    .replace('style="display:none"', '').replace('class="floating-chat-widget"', 'class="floating-chat-widget is-chat-app is-chat-ready"');
const chat = read('js/chat.js'), drag = chat.slice(chat.indexOf('function fcwStartDrag(e)'), chat.indexOf('/** Resize support for the floating widget */'));
const close = chat.slice(chat.indexOf('function fcwMinimize()'), chat.indexOf('function fcwSendChat()'));
assert.ok(markup.includes('fcwStartDrag(event)') && markup.includes('fcwClose()') && drag.includes('function _fcwStopDrag()'));
const script = source => '<script>' + source.replace(/<\/script/gi, '<\\/script') + '</script>';
function html(theme) {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v])=>k+':'+v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars};color-scheme:${theme==='paper'?'light':'dark'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';connect-src 'none';form-action 'none'">
<style>${read('css/style.css')}\n${read('css/features/chat-window.css')}</style></head><body>${markup}
${script('let _fcwOpen=true,_fcwDragging=false,_fcwDragOffset={x:0,y:0};' + drag + close)}
</body></html>`;
}
const state = p => p.evaluate(`(()=>{const w=document.getElementById('floating-chat-widget');return {moving:w.classList.contains('is-moving'),dragging:_fcwDragging,left:w.style.left,top:w.style.top,right:w.style.right,bottom:w.style.bottom,closed:w.style.display==='none'};})()`);
const center = (p, selector) => p.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
const mouse = (p,type,point,buttons=0) => p.send('Input.dispatchMouseEvent',{type,...point,button:type==='mouseMoved'?'none':'left',buttons,clickCount:type==='mouseMoved'?0:1});
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for (const theme of ['paper','vibe']) for (const [width,height] of [[878,390],[390,844],[1280,800]]) {
            const ctx=await browser.newContext(), p=await h.openPage(browser,ctx,{width,height,block:['http://*','https://*']});
            const label=`${width}×${height} ${theme}`;
            try {
                await p.goto('data:text/html;base64,'+Buffer.from(html(theme)).toString('base64'));
                const point=await center(p,'[title="Close"]'), before=await state(p);
                await mouse(p,'mousePressed',point,1);
                assert.deepEqual(await state(p),before,label+' Close press must not start a window drag');
                const outside={x:Math.max(0,point.x-65),y:point.y+55};
                await mouse(p,'mouseMoved',outside,1);
                await mouse(p,'mouseReleased',outside);
                assert.deepEqual(await state(p),before,label+' release elsewhere neither moves nor clicks the window');
                // The normal, non-button header on desktop still moves; ordinary button activation still closes.
                if(width===1280) {
                    const min=await center(p,'[title="Minimize"]');
                    await mouse(p,'mousePressed',min,1);
                    assert.deepEqual(await state(p),before,label+' Minimize is also a button, not a grip');
                    await mouse(p,'mouseMoved',{x:min.x-65,y:min.y+55},1);
                    await mouse(p,'mouseReleased',{x:min.x-65,y:min.y+55});
                    assert.deepEqual(await state(p),before,label+' no drag from Minimize');
                    const grip=await center(p,'.fcw-header');
                    await mouse(p,'mousePressed',grip,1);
                    assert.equal((await state(p)).moving,true,label+' real header still drags');
                    await mouse(p,'mouseMoved',{x:grip.x-35,y:grip.y-20},1);
                    assert.notEqual((await state(p)).left,before.left,label+' header moved');
                    await mouse(p,'mouseReleased',{x:grip.x-35,y:grip.y-20});
                    assert.equal((await state(p)).moving,false,label+' header release cleans up');
                }
                await p.evaluate('document.querySelector("[title=Close]").focus()');
                assert.equal(await p.evaluate('document.activeElement.title'),'Close',label+' keyboard focus stays on button');
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32});
                await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
                assert.equal((await state(p)).closed,true,label+' keyboard Close');
                await p.evaluate('document.getElementById("floating-chat-widget").style.display="";');
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                const tap=await center(p,'[title="Close"]');
                await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[tap]});
                await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                await h.eventually(async()=>assert.equal((await state(p)).closed,true,label+' touch Close'));
                console.log(label+': button press/off-button release, keyboard/touch Close pass');
            }finally{await p.close();await ctx.dispose();}
        }
    }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
