'use strict';
// Actual channel markup, CSS and local chat state changes. The video is inert;
// the popout is represented by its real class writer, not a window or connection.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('live-chat-popout-width-chrome: skipped (no Chrome)'); process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const fragment = read('fragments/channel.html'), chat = read('js/chat.js');
const extract = name => {
    const at = chat.indexOf('function ' + name + '('), end = chat.indexOf('\n}\n', at);
    assert.ok(at >= 0 && end > at, name); return chat.slice(at, end + 2);
};
const script = [
    'let _mobileChatOpen = false, _mobileChatUnread = 0; function scrollChat() {}',
    extract('_setChatPoppedOut'), extract('toggleMobileChat'), extract('setUnreadBadge'),
    'const t=document.getElementById("t").content, page=document.getElementById("page-channel");',
    'page.append(t.querySelector("#ch-live-area"),t.querySelector("#mobile-chat-toggle"));',
    'document.getElementById("ch-live-area").style.display="";',
    'document.getElementById("chat-messages").textContent="Sample chat line";',
    'window.popoutStreamChat=()=>_setChatPoppedOut(document.getElementById("chat-sidebar"),true);',
    'window.returnChat=()=>_setChatPoppedOut(document.getElementById("chat-sidebar"),false);'
].join('\n');
function fixture(theme) {
    const vars = Object.entries(BUILTIN_THEMES.find(t=>t.id===theme).variables).map(([k,v])=>k+':'+v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars};--ov-dur-2:0ms;--ov-dur-3:0ms;color-scheme:${theme==='paper'?'light':'dark'}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';media-src 'none';connect-src 'none';form-action 'none'"><style>${read('css/style.css')}\n${read('css/features/channel.css')}</style></head><body class="on-channel on-channel-live" style="margin:0"><template id="t">${fragment}</template><section id="page-channel" class="page active ch-is-live ch-ready ch-data"></section><script>${script}</script></body></html>`;
}
const readState = `(()=>{const q=s=>document.querySelector(s), r=s=>{const e=q(s);if(!e?.getClientRects().length)return null;const b=e.getBoundingClientRect();return{x:b.left,r:b.right,w:b.width,h:b.height}};return {vw:document.documentElement.clientWidth,player:r('#video-container'),chat:r('#chat-sidebar'),layout:r('#ch-live-area .stream-layout'),open:document.body.classList.contains('mobile-chat-visible'),popped:q('#chat-sidebar').classList.contains('chat-popped-out'),layoutPopped:q('#ch-live-area .stream-layout').classList.contains('has-chat-popped-out'),source:q('#video-element').getAttribute('src'),overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,side:matchMedia('(orientation: landscape) and (max-height: 540px) and (hover: none) and (max-width: 1180px)').matches}})()`;
const near=(a,b)=>Math.abs(a-b)<=1.1;
async function get(p) { await p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');return p.evaluate(readState); }
async function press(p, selector, touch) {
    const point=await p.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.focus({preventScroll:true});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return{x,y,hit:e.contains(document.elementFromPoint(x,y)),focus:e===document.activeElement}})()`);
    assert.ok(point.hit&&point.focus,selector+' reachable '+JSON.stringify(point));
    if(touch){await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:point.x,y:point.y}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
    else for(const type of ['keyDown','keyUp']) await p.send('Input.dispatchKeyEvent',{type,key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32});
}
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const theme of ['paper','vibe'])for(const [width,height,touch,side] of [[878,321,true,true],[390,320,true,true],[1180,540,true,true],[1180,541,true,false],[390,844,true,false],[1280,800,false,false]]){
            const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width,height,block:['http://*','https://*']});
            const label=width+'x'+height+' '+theme;
            try{
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:1});
                if(touch)await p.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:true});
                await p.goto('data:text/html;base64,'+Buffer.from(fixture(theme)).toString('base64'));
                const before=await get(p);assert.equal(before.side,side,label+' exact media predicate');
                assert.equal(before.source,null,label+' no media source');
                if(side)await press(p,'#mobile-chat-toggle',touch);
                else if(width<=1180)await p.evaluate('toggleMobileChat()'); // upright layout owns its own chat placement
                const open=await get(p);assert.ok(open.chat,label+' chat open');
                if(side)assert.ok(open.open&&near(open.player.r,open.chat.x)&&open.player.w<before.player.w,label+' open beside picture');
                if(side||width>1180)await press(p,'#chat-sidebar button[onclick="popoutStreamChat()"]',touch);
                else await p.evaluate('popoutStreamChat()'); // inherited popout state after rotating to upright
                const popped=await get(p);
                assert.ok(popped.popped&&popped.layoutPopped&&!popped.chat,label+' production popout state');
                if(width<=1180)assert.ok(popped.open,label+' mobile toggle remains open');
                assert.ok(near(popped.player.w,width<=1180?before.player.w:popped.layout.w),label+' full picture after popout: '+JSON.stringify({before,open,popped}));
                assert.ok(popped.overflow<=1,label+' no sideways scroll');
                if(side){
                    await p.evaluate("document.getElementById('video-container').classList.add('is-vertical')");
                    assert.ok(near((await get(p)).player.w,before.player.w),label+' vertical video uses full width too');
                    await p.evaluate("document.getElementById('video-container').classList.remove('is-vertical')");
                }
                await p.evaluate('returnChat()');
                const restored=await get(p);
                assert.ok(!restored.popped&&!restored.layoutPopped&&restored.chat&&near(restored.player.w,open.player.w),label+' close restores open chat width');
                if(side)assert.ok(near(restored.player.r,restored.chat.x),label+' restored chat beside picture');
                console.log(label+': '+open.player.w+' open → '+popped.player.w+' popped → '+restored.player.w+' restored');
            }finally{await p.close();await ctx.dispose();}
        }
    }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
