'use strict';
// The real window markup, styles and fallback callback, with only a local inert embed stand-in.
// No actual embedded page, chat history, send, account, media or external connection is loaded.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('chat-window-fallback-sideways-chrome: skipped (no Chrome)'); process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const index = read('index.html'), from = index.indexOf('<div id="floating-chat-widget"'), last = 'onmousedown="fcwStartResize(event)"></div>';
const markup = index.slice(from, index.indexOf('</div>', index.indexOf(last, from) + last.length) + 6).replace('style="display:none"', '');
assert.ok(from > 0 && markup.includes(last) && markup.includes('fcwClose()'));
const chat = read('js/chat.js');
const closeCode = chat.slice(chat.indexOf('function fcwMinimize()'), chat.indexOf('function fcwSendChat()'));
assert.ok(closeCode.includes('function fcwClose()') && closeCode.includes("widget.style.display = 'none'"));
const script = source => '<script>' + source.replace(/<\/script/gi, '<\\/script') + '</script>';
const page = theme => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars};color-scheme:${theme==='paper'?'light':'dark'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'">
<style>${read('css/style.css')}\n${read('css/features/chat-window.css')}</style></head><body><div id="bar" style="position:fixed;inset:0 0 auto 0;height:56px;z-index:10021;background:var(--bg-card)"></div>${markup}
${script(`let _fcwOpen=true;function fcwStartDrag(){};${closeCode}
window.OpenVibeChatEmbed={mount(host,opts){window.fixtureEmbed=opts;host.textContent='Sample embedded panel';return {destroy(){}};}};
const rows=document.getElementById('fcw-messages');for(let i=0;i<30;i++){const row=document.createElement('div');row.className='chat-msg';row.textContent='Sample row '+(i+1);rows.append(row);}`)}
${script(read('js/chat-window.js'))}${script('OVLiveChatWindow.mount();fixtureEmbed.onReady();')}
</body></html>`;
};
const READ = `(()=>{const w=document.getElementById('floating-chat-widget'),r=e=>{const b=e.getBoundingClientRect();return {l:Math.round(b.left),t:Math.round(b.top),r:Math.round(b.right),b:Math.round(b.bottom),w:Math.round(b.width),h:Math.round(b.height)};};
const head=w.querySelector('.fcw-header'),body=w.querySelector('.fcw-body'),list=w.querySelector('.fcw-messages'),input=w.querySelector('.fcw-input-area'),title=head.querySelector('span'),close=head.querySelector('[title="Close"]'),min=head.querySelector('[title="Minimize"]'),send=input.querySelector('button'),field=input.querySelector('textarea');
const hit=e=>{const b=e.getBoundingClientRect();return e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));};
const box=r(w);return {win:box,body:r(body),list:r(list),input:r(input),field:r(field),title:r(title),close:r(close),min:r(min),send:r(send),closeOnTop:hit(close),minOnTop:hit(min),sendOnTop:hit(send),bodyOnTop:w.contains(document.elementFromPoint(box.l+box.w/2,box.t+10)),rows:list.children.length,scroll:list.scrollHeight>list.clientHeight,grip:getComputedStyle(w.querySelector('.fcw-resize-handle')).display,wide:document.documentElement.scrollWidth-document.documentElement.clientWidth,vw:document.documentElement.clientWidth,vh:innerHeight,app:w.classList.contains('is-chat-app'),host:!!w.querySelector('.fcw-app')};})()`;
async function closeLocally(p,touch){
    const r=await p.evaluate(`(()=>{const e=document.querySelector('[title="Close"]');e.focus();return e.getBoundingClientRect().toJSON();})()`);
    assert.equal(await p.evaluate('document.activeElement.title'),'Close');
    if(touch){await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:r.x+r.width/2,y:r.y+r.height/2}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
    else {await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});}
    await h.eventually(async()=>assert.equal(await p.evaluate('document.getElementById("floating-chat-widget").style.display'),'none'));
}
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try{
        for(const theme of ['paper','vibe'])for(const [w,height,sideways,touch] of [[878,390,true,true],[568,320,true,true],[1280,400,true,false],[601,500,true,true],[390,844,false,true],[1280,800,false,false],[878,501,false,false]]){
            const context=await browser.newContext(),p=await h.openPage(browser,context,{width:w,height,block:['http://*','https://*']});
            const where=`${w}×${height} ${theme}`;
            try{
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:1});
                await p.goto('data:text/html;base64,'+Buffer.from(page(theme)).toString('base64'));
                const embedded=await p.evaluate(READ);
                assert.ok(embedded.app && embedded.host,where+' opened embedded stand-in');
                if(sideways && w>=601)assert.deepEqual([embedded.win.t,embedded.win.b,embedded.win.r],[0,embedded.vh,embedded.vw],where+' existing embedded result');
                // A previously measured frame height can be stale after its removal; fallback takes the current viewport.
                await p.evaluate(`document.getElementById('floating-chat-widget').style.setProperty('--fcw-vh','150px');fixtureEmbed.onFallback('dummy frame unavailable');`);
                const v=await p.evaluate(READ);
                assert.ok(!v.app&&!v.host,where+' genuine fallback class/host transition');
                assert.equal(v.rows,30,where+' own pre-existing list retained');
                if(sideways){
                    assert.deepEqual([v.win.t,v.win.b,v.win.r],[0,v.vh,v.vw],where+' fallback beside page, full current height: '+JSON.stringify(v.win));
                    assert.ok(v.win.l>=w*0.4&&v.bodyOnTop,where+' page remains beside it and navbar does not cover the title');
                    assert.ok(v.title.w>0&&v.title.h>0,where+' fallback keeps its own title');
                    assert.ok(v.list.h>=44&&v.scroll,where+' the list has a visible scrollable area');
                    assert.ok(v.input.b<=height&&v.field.t>=v.input.t&&v.field.b<=height,where+' composer inside viewport');
                    for(const k of ['close','min','send'])assert.ok(v[k].w>=44&&v[k].h>=44&&v[k+'OnTop'],where+' '+k+' target fits and is not covered');
                    assert.equal(v.grip,'none',where+' no inert resize handle');
                    assert.equal(v.wide,0,where+' no page overflow');
                    assert.ok(await p.evaluate(`(()=>{const list=document.getElementById('fcw-messages');list.scrollTop=list.scrollHeight;return list.scrollTop>0;})()`),where+' list scrolls inside window');
                    await p.evaluate('document.getElementById("fcw-chat-input").focus()');assert.equal(await p.evaluate('document.activeElement.id'),'fcw-chat-input',where+' composer focus');
                    await closeLocally(p,touch);
                }else{
                    assert.deepEqual([v.win.w,v.win.h,v.win.r,v.win.b],[Math.min(360,v.vw-40),Math.min(440,v.vh-120),v.vw-20,v.vh-80],where+' unrelated upright or tall window remains unchanged');
                    assert.notEqual(v.grip,'none',where+' regular resize handle stays');
                }
                console.log(where+': fallback '+v.win.w+'×'+v.win.h+', '+(sideways?'title, messages and controls fit; close local':'regular window unchanged'));
            }finally{await p.close();await context.dispose();}
        }
    }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
