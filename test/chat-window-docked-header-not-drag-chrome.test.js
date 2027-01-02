'use strict';
// A pinned window must not begin a drag that cannot move it; real header, styles and handlers only.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('chat-window-docked-header-not-drag-chrome: skipped (no Chrome)'); process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const index = read('index.html'), from = index.indexOf('<div id="floating-chat-widget"'), last = 'onmousedown="fcwStartResize(event)"></div>';
const markup = index.slice(from, index.indexOf('</div>', index.indexOf(last, from) + last.length) + 6)
    .replace('style="display:none"', '');
const chat = read('js/chat.js'), drag = chat.slice(chat.indexOf('function fcwStartDrag(e)'), chat.indexOf('/** Resize support for the floating widget */'));
const close = chat.slice(chat.indexOf('function fcwMinimize()'), chat.indexOf('function fcwSendChat()'));
assert.ok(markup.includes('fcwStartDrag(event)') && markup.includes('fcwClose()') && drag.includes('function _fcwStopDrag()'));
const script = source => '<script>' + source.replace(/<\/script/gi, '<\\/script') + '</script>';
function html(theme, embedded) {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v])=>k+':'+v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars};color-scheme:${theme==='paper'?'light':'dark'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';connect-src 'none';form-action 'none'">
<style>${read('css/style.css')}\n${read('css/features/chat-window.css')}</style></head><body>${embedded ? markup.replace('class="floating-chat-widget"', 'class="floating-chat-widget is-chat-app is-chat-ready"') : markup}
${script('let _fcwOpen=true,_fcwDragging=false,_fcwDragOffset={x:0,y:0};' + drag + close)}
</body></html>`;
}
const state = p => p.evaluate(`(()=>{const w=document.getElementById('floating-chat-widget');return {moving:w.classList.contains('is-moving'),dragging:_fcwDragging,left:w.style.left,top:w.style.top,right:w.style.right,bottom:w.style.bottom,closed:w.style.display==='none',cursor:getComputedStyle(w.querySelector('.fcw-header')).cursor};})()`);
const mouse = (p,type,point,buttons=0) => p.send('Input.dispatchMouseEvent',{type,...point,button:type==='mouseMoved'?'none':'left',buttons,clickCount:type==='mouseMoved'?0:1});
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for (const theme of ['paper','vibe']) for (const embedded of [false,true]) for (const [width,height,docked] of [[878,499,true],[878,500,true],[878,501,false],[390,844,embedded],[1280,800,false]]) {
            const ctx=await browser.newContext(), p=await h.openPage(browser,ctx,{width,height,block:['http://*','https://*']});
            const label=`${width}×${height} ${theme} ${embedded?'embedded':'native'}`;
            try {
                await p.goto('data:text/html;base64,'+Buffer.from(html(theme,embedded)).toString('base64'));
                const before=await state(p);
                // Find a non-button point within the real grip (including the embedded narrow close tab).
                const point=await p.evaluate(`(()=>{const e=document.querySelector('.fcw-header'),r=e.getBoundingClientRect();
                    for(let y=r.top+1;y<r.bottom;y+=2)for(let x=r.left+1;x<r.right;x+=2){const hit=document.elementFromPoint(x,y);if(e.contains(hit)&&!hit.closest('button'))return {x,y};}
                    return null;})()`);
                assert.ok(point,label+' has a non-button header point');
                await mouse(p,'mousePressed',point,1);
                const pressed=await state(p);
                if(docked) assert.deepEqual(pressed,before,label+' pinned header never begins drag');
                else assert.equal(pressed.moving,true,label+' ordinary header retains drag');
                const outside={x:Math.max(0,point.x-65),y:Math.max(0,point.y-10)};
                await mouse(p,'mouseMoved',outside,1);
                await mouse(p,'mouseReleased',outside);
                const after=await state(p);
                if(docked) assert.deepEqual(after,before,label+' no hidden position writes while pinned');
                else {assert.notEqual(after.left,before.left,label+' regular position changes');assert.equal(after.moving,false,label+' released');}
                if(docked) assert.equal(before.cursor,'default',label+' pinned cursor');
                if(height===501) {
                    const grip=await p.evaluate(`(()=>{const r=document.querySelector('.fcw-header').getBoundingClientRect();return {x:r.x+24,y:r.y+r.height/2};})()`);
                    await mouse(p,'mousePressed',grip,1);
                    assert.equal((await state(p)).dragging,true,label+' begin a real drag before docking');
                    await p.send('Emulation.setDeviceMetricsOverride',{width,height:500,deviceScaleFactor:1,mobile:false});
                    await mouse(p,'mouseMoved',{x:grip.x-25,y:grip.y},1);
                    const stopped=await state(p);
                    assert.deepEqual(stopped,{...after,cursor:'default'},label+' docking mid-drag cancels without a hidden position write');
                    await mouse(p,'mouseReleased',{x:grip.x-25,y:grip.y});
                    await p.send('Emulation.setDeviceMetricsOverride',{width,height:501,deviceScaleFactor:1,mobile:false});
                    assert.deepEqual(await state(p),after,label+' undocking retains the prior real position');
                }
                console.log(label+': '+(docked?'pinned without drag':'ordinary header moves'));
            }finally{await p.close();await ctx.dispose();}
        }
    }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
