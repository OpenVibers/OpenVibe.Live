'use strict';
// Real offline channel styles and local toggle, with the pinned Shared app bar style.
// The app bar is inert; no application boot, account, chat or external request.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('offline-chat-tall-landscape-appbar-chrome: skipped (no Chrome)');
    process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
function extract(src, name) {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    return src.slice(start, src.indexOf('\n}\n', start) + 2);
}
const fragment = read('fragments/channel.html'), channel = read('js/app-channel.js'), chat = read('js/chat.js');
const sampleImage = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#467"/></svg>');
const renderCode = [
    "const esc = String; let _mobileChatOpen = false, _mobileChatUnread = 0;",
    "function _stopOfflineCycler(){}; function _avatarInner(){return 'S';}; function scrollChat(){};",
    "function _fillOfflineExplore(){document.getElementById('ch-offline-explore').innerHTML='<div class=\"off-cyc\"><div class=\"off-cyc-head\"><span class=\"off-cyc-title\">Most watched</span></div><div class=\"off-cyc-body\"><div>Sample recording</div><div>Sample clip</div></div></div>';}",
    extract(channel, '_lastLive'), extract(channel, '_renderOfflineScreen'), extract(channel, 'toggleChannelChat'),
    extract(chat, '_setChatPoppedOut'), extract(chat, 'toggleMobileChat'), extract(chat, 'setUnreadBadge'),
    "const t = document.getElementById('t').content, p = document.getElementById('page-channel');",
    "p.append(t.querySelector('#ch-live-area'), t.querySelector('#ch-chat-reopen'), t.querySelector('#mobile-chat-toggle'), t.querySelector('#ch-offline-area'));",
    "document.getElementById('ch-live-area').replaceChildren();",
    "document.getElementById('offline-chat-messages').textContent = 'Sample message';",
    "const picture = " + JSON.stringify(sampleImage) + ";",
    "function draw(type) { _renderOfflineScreen({ display_name: 'Sample channel', offline_screen_type: type, offline_screen_url: type === 'image' ? picture : null }, {}); }",
    "draw('image');"
].join('\n');
function page(theme) {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    return `<!doctype html><html class="ov-has-appbar" data-theme="${theme}" data-ov-motion="off" style="${vars};--ov-dur-2:0ms;--ov-dur-3:0ms;color-scheme:${theme === 'paper' ? 'light' : 'dark'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'">
<style>${read('css/style.css')}\n${read('css/features/channel.css')}
${fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')),'appbar.css'),'utf8')}</style></head>
<body class="on-channel" style="margin:0"><div id="navbar-mount" style="height:56px;position:fixed;inset:0 0 auto"></div>
<template id="t">${fragment}</template><section id="page-channel" class="page active ch-ready ch-data"></section>
<nav class="ovnav-appbar"><button class="ovnav-ab" type="button">Home</button><button class="ovnav-ab" type="button">Chat</button></nav>
<script>${renderCode}</script></body></html>`;
}

const facts = `(() => {
    const rect=s=>{const e=document.querySelector(s); if(!e||!e.getClientRects().length)return null;const r=e.getBoundingClientRect(); return {t:r.top,b:r.bottom,l:r.left,r:r.right,w:r.width,h:r.height};};
    const side=rect('#offline-global-chat'),tools=rect('#offline-global-chat .chat-tools-row'),bar=rect('.ovnav-appbar');
    const visible=bar && getComputedStyle(document.querySelector('.ovnav-appbar')).visibility!=='hidden';
    return {side,bar:visible?bar:null,tools,top:parseFloat(getComputedStyle(document.querySelector('#offline-global-chat')).top),
        open: document.body.classList.contains('mobile-chat-visible'),width:document.documentElement.clientWidth,height:innerHeight, overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth};
})()`;
const near=(a,b)=>Math.abs(a-b)<=1.1;
async function press(p, selector, touch, sideways = false) {
    const point = await p.evaluate(`(() => {const e=document.querySelector(${JSON.stringify(selector)}); e.focus({preventScroll:true}); const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,w:r.width,h:r.height,hit:e.contains(document.elementFromPoint(x,y)),active:e===document.activeElement};})()`);
    assert.ok(point.hit && point.active, selector + ' is reachable ' + JSON.stringify(point));
    if (touch) {
        if (sideways || selector === '#mobile-chat-toggle') assert.ok(point.w >= 44 && point.h >= 40, selector + ': existing touch target');
        await p.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{x:point.x,y:point.y}]});
        await p.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
    } else {
        await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32});
        await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
    }
}

async function settled(p){await p.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");return p.evaluate(facts);}
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try{
        for(const theme of ['paper','vibe'])for(const [w,height,touch,tall] of [
            [740,600,true,true],[740,600,false,true],[740,541,true,true],[760,541,true,true],[761,541,true,true],
            [1180,700,true,true],[740,540,true,false],[740,539,true,false],[390,844,true,false],[1280,800,false,false]]){
            const label=w+'×'+height+' '+theme;
            const context=await browser.newContext(),p=await h.openPage(browser,context,{width:w,height,block:['http://*','https://*']});
            try{
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:1});
                if(touch)await p.send('Emulation.setDeviceMetricsOverride',{width:w,height,deviceScaleFactor:1,mobile:true});
                await p.goto('data:text/html;base64,'+Buffer.from(page(theme)).toString('base64'));
                const before=await settled(p);
                if(w<=1180)await press(p,'#mobile-chat-toggle',touch);
                const open=await settled(p);
                assert.ok(open.side && (w>1180||open.open),label+' sidebar visible');
                if(tall){
                    const bottom=open.bar?open.bar.t:open.height;
                    assert.ok(near(open.side.b,bottom),label+' sidebar ends above app bar: got '+open.side.b+' expected '+bottom);
                    assert.ok(open.tools && open.tools.b<=bottom+1,label+' tools stay above the bar');
                    assert.ok(near(open.side.r,open.width),label+' docked on right');
                    if(open.bar){
                        await p.evaluate("document.documentElement.classList.add('ov-typing')");
                        const typing=await settled(p);
                        assert.ok(near(typing.side.b,typing.height),label+' hidden bar releases its previous clearance');
                        await p.evaluate("document.documentElement.classList.remove('ov-typing')");
                        assert.ok(near((await settled(p)).side.b,bottom),label+' returning bar restores clearance');
                    }
                }else if(w<=1180 && height<=540){
                    assert.ok(near(open.side.t,0)&&near(open.side.b,open.height),label+' short touch full-height layout unchanged');
                }else if(w===390){
                    assert.ok(open.bar&&near(open.side.b,open.bar.t),label+' portrait sheet ends above bar');
                }else{
                    assert.ok(near(open.side.b,open.height),label+' desktop sticky chat fills height');
                }
                assert.ok(open.overflow<=1,label+' no sideways scroll');
                if(w<=1180){
                    await press(p,'#offline-global-chat .mobile-chat-close',touch);
                    const closed=await settled(p);
                    assert.ok(!closed.open && (w>height ? closed.side.l>=closed.width-1 : closed.side.t>=closed.height-1),label+' sidebar hides again');
                }
                console.log(label+': sidebar '+open.side.t+'–'+open.side.b+', app bar '+(open.bar?open.bar.t:'none'));
            }finally{await p.close();await context.dispose();}
        }
    }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
