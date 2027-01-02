'use strict';
// Actual offline channel markup, styles, picture/deck renderers and local chat toggle,
// with invented content. No app boot, chat connection, requests or real channel.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('offline-chat-sideways-chrome: skipped (no Chrome)');
    process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
function extract(src, name) {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    return src.slice(start, src.indexOf('\n}\n', start) + 2);
}
const fragment = read('fragments/channel.html'), channel = read('js/app-channel.js'), chat = read('js/chat.js');
const deckSource = read('js/viewer-deck.js');
function deckFunction(name) {
    const start = deckSource.indexOf('    function ' + name + '(');
    assert.ok(start >= 0, name);
    const end = deckSource.indexOf('\n    }\n', start);
    assert.ok(end > start, name);
    return deckSource.slice(start, end + 6);
}
const sampleImage = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#467"/></svg>');
const renderCode = [
    "const esc = String; let _mobileChatOpen = false, _mobileChatUnread = 0;",
    "function _stopOfflineCycler(){}; function _avatarInner(){return 'S';}; function scrollChat(){};",
    "function _fillOfflineExplore(){document.getElementById('ch-offline-explore').innerHTML='<div class=\"off-cyc\"><div class=\"off-cyc-head\"><span class=\"off-cyc-title\">Most watched</span></div><div class=\"off-cyc-body\"><div>Sample recording</div><div>Sample clip</div></div></div>';}",
    extract(channel, '_lastLive'), extract(channel, '_renderOfflineScreen'), extract(channel, 'toggleChannelChat'),
    extract(chat, '_setChatPoppedOut'), extract(chat, 'toggleMobileChat'), extract(chat, 'setUnreadBadge'),
    // Only the passive deck renderer, with an offline fixture (all buttons disabled).
    "const state = { cooldowns: {}, inflight: {} }; function press(){throw new Error('offline sample buttons must not act');}",
    ...['node','points','mmss','stateText','itemView','push'].map(deckFunction),
    "const t = document.getElementById('t').content, p = document.getElementById('page-channel');",
    "p.append(t.querySelector('#ch-live-area'), t.querySelector('#ch-chat-reopen'), t.querySelector('#mobile-chat-toggle'), t.querySelector('#ch-offline-area'));",
    "document.getElementById('ch-live-area').replaceChildren();",
    "document.getElementById('offline-chat-messages').textContent = 'Sample message';",
    "const picture = " + JSON.stringify(sampleImage) + ";",
    "function draw(type) { _renderOfflineScreen({ display_name: 'Sample channel', offline_screen_type: type, offline_screen_url: type === 'image' ? picture : null }, {}); }",
    "function drawDeck(){push(document.getElementById('ch-deck-offline'),'Deck',{enabled:true,live:false,channel:{display_name:'Sample channel'},viewer:{signed_in:false},elements:['North','East','South','West'].map((name,id)=>({id,name}))});}",
    "draw('image');"
].join('\n');
function page(theme) {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars};--ov-dur-2:0ms;--ov-dur-3:0ms;color-scheme:${theme === 'paper' ? 'light' : 'dark'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'">
<style>${read('css/style.css')}\n${read('css/features/channel.css')}</style></head>
<body class="on-channel" style="margin:0"><div id="navbar-mount" style="height:56px;position:fixed;inset:0 0 auto"></div>
<template id="t">${fragment}</template><section id="page-channel" class="page active ch-ready ch-data"></section>
<script>${renderCode}</script></body></html>`;
}
const state = `(() => {
    const q = s => document.querySelector(s), r = s => { const e = q(s); if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return {l:b.left,r:b.right,t:b.top,b:b.bottom,w:b.width,h:b.height}; };
    return { vw: document.documentElement.clientWidth, vh: innerHeight, hovers: matchMedia('(hover: hover)').matches, side: matchMedia('(orientation: landscape) and (max-height: 540px) and (hover: none) and (max-width: 1180px)').matches,
        open: document.body.classList.contains('mobile-chat-visible'), collapsed: q('#page-channel').classList.contains('chat-collapsed'),
        main:r('#ch-offline-area .stream-main'), head:r('#ch-offline-header'), screen:r('#ch-offline-screen'), picture:r('#ch-offline-screen .ch-offline-media'),
        overlay: q('.ch-offline-overlay') ? getComputedStyle(q('.ch-offline-overlay')).position : null, defaultCard:r('.ch-offline-default'), chat:r('#offline-global-chat'),
        close:r('#offline-global-chat .mobile-chat-close'), fab:r('#mobile-chat-toggle'), active:document.activeElement.id,
        deck:r('#ch-deck-offline'), deckButtons:[...document.querySelectorAll('#ch-deck-offline .ch-deck-btn')].map(e=>({box:(()=>{const b=e.getBoundingClientRect();return {l:b.left,r:b.right,h:b.height};})(),disabled:e.disabled})),
        overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth }; })()`;
const near = (a,b) => Math.abs(a-b) <= 1.1;
function column(v, where) {
    assert.ok(near(v.main.l + 14,v.screen.l) && near(v.main.r - 14,v.screen.r), where + ': symmetric existing picture gutters');
    assert.ok(near(v.head.r,v.main.r), where + ': header and picture retain one column');
    assert.ok(v.overflow <= 1, where + ': no sideways document scroll');
    if(v.picture) {
        assert.ok(Math.abs(v.picture.w-v.screen.w)<=2.1, where + ': image fills screen');
        assert.equal(v.overlay, v.main.w <= 720 ? 'static' : 'absolute', where + ': existing container breakpoint follows actual column');
    } else assert.ok(v.defaultCard && v.defaultCard.r <= v.screen.r+1, where + ': default content fits picture column');
}
function beside(v, where) {
    assert.ok(v.side && v.open && v.chat && near(v.main.r,v.chat.l) && v.screen.r <= v.chat.l - 12,
        where + ': open chat is beside the entire offline column, not over the picture: ' + JSON.stringify(v));
    column(v, where);
}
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
async function settled(p) { await p.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))"); return p.evaluate(state); }
(async () => {
    const browser = await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        // The declared media-query boundary, common sideways phones, upright and desktop opposites.
        for (const theme of ['paper','vibe']) for (const [w,height,touch,side] of [
            [878,321,true,true],[740,300,true,true],[844,390,true,true],[1179,540,true,true],[1180,540,true,true],
            [1181,540,true,false],[878,539,true,true],[878,540,true,true],[878,541,true,false],[878,321,false,null],[390,844,true,false],[1280,800,false,false]]) {
            const where = w + '×' + height + ' ' + theme + (touch?' touch':' mouse/keyboard');
            const context = await browser.newContext(), p = await h.openPage(browser,context,{width:w,height,block:['http://*','https://*']});
            try {
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:1});
                if(touch) await p.send('Emulation.setDeviceMetricsOverride',{width:w,height,deviceScaleFactor:1,mobile:true});
                await p.goto('data:text/html;base64,'+Buffer.from(page(theme)).toString('base64'));
                const before = await settled(p);
                const besideChat = side === null ? !before.hovers : side; // some headless keyboards report hover:none
                assert.equal(before.side,besideChat,where+' exact media predicate');
                column(before,where+' initial');
                if(w<=1180){
                    assert.ok(near(before.main.w,before.vw),where+' closed overlay leaves full column');
                    await press(p,'#mobile-chat-toggle',touch);
                    let v=await settled(p);
                    assert.ok(v.open,where+' real local toggle opens');
                    if(besideChat){
                        beside(v,where+' image');
                        console.log(where+': default chat begins '+v.chat.l+', picture right '+v.screen.r+', main '+v.main.w+', close target '+v.close.w+'×'+v.close.h);
                        // The sidebar's stored width and the picture's edge move together.
                        await p.evaluate("document.getElementById('page-channel').style.setProperty('--chat-ow','300px')");
                        v=await settled(p); beside(v,where+' custom width');
                        assert.ok(near(v.chat.w,300),where+' custom sidebar width used');
                        await p.evaluate("draw('default')");
                        beside(await settled(p),where+' default offline card');
                        await p.evaluate("draw('image')");
                        beside(await settled(p),where+' picture restored');
                    }else{
                        assert.ok(near(v.main.w,before.main.w),where+' outside the sideways touch query no extra shrink');
                        column(v,where+' unchanged');
                    }
                    await press(p,'#offline-global-chat .mobile-chat-close',touch,besideChat);
                    const closed=await settled(p);
                    assert.ok(!closed.open && near(closed.main.w,before.main.w),where+' closing restores original width');
                    column(closed,where+' closed');
                    console.log(where+': '+before.main.w+' closed → '+v.main.w+' open, chat begins '+v.chat.l+', restored '+closed.main.w);
                }else{
                    assert.ok(before.chat && near(before.main.r,before.chat.l),where+' desktop already uses the column');
                    await press(p,'#offline-global-chat .ch-chat-collapse',false);
                    const closed=await settled(p);
                    assert.ok(closed.collapsed && !closed.chat && near(closed.main.w,closed.vw),where+' desktop closes without a residual overlay deduction');
                    await press(p,'#ch-chat-reopen',false);
                    const opened=await settled(p);
                    assert.ok(!opened.collapsed && near(opened.main.r,opened.chat.l) && near(opened.main.w,before.main.w),where+' desktop restores same column');
                    column(opened,where+' desktop reopened');
                    console.log(where+': desktop normal '+before.main.w+' → '+closed.main.w+' → '+opened.main.w);
                }
                // The offline deck is a sibling of stream-main, not inside it. Its disabled buttons must
                // remain wholly in the visible column, including when the stored chat width changes.
                await p.evaluate("document.getElementById('page-channel').style.removeProperty('--chat-ow');drawDeck()");
                const deckClosed = await settled(p);
                assert.equal(deckClosed.deckButtons.length,4,where+' actual offline renderer');
                assert.ok(deckClosed.deckButtons.every(b=>b.disabled&&b.box.h>=44),where+' all offline buttons stay disabled and at least 44px high');
                if(w<=1180){
                    assert.ok(near(deckClosed.deck.w,deckClosed.vw),where+' closed deck full width');
                    await press(p,'#mobile-chat-toggle',touch);
                    let d=await settled(p);
                    if(besideChat){
                        assert.ok(near(d.deck.r,d.chat.l)&&near(d.deck.w,d.main.w),where+' open deck must end where chat begins: '+JSON.stringify({deck:d.deck,main:d.main,chat:d.chat}));
                        assert.ok(d.deckButtons.every(b=>b.box.r<=d.chat.l+1&&b.box.l>=d.deck.l-1),where+' every offline button clear of chat');
                        await p.evaluate("document.getElementById('page-channel').style.setProperty('--chat-ow','300px')");
                        d=await settled(p);
                        assert.ok(near(d.deck.r,d.chat.l)&&near(d.deck.w,d.main.w)&&d.deckButtons.every(b=>b.box.r<=d.chat.l+1),where+' resized deck clear of chat');
                    }else assert.ok(near(d.deck.w,deckClosed.deck.w),where+' outside sideways query deck unchanged');
                    await press(p,'#offline-global-chat .mobile-chat-close',touch,besideChat);
                    const d2=await settled(p);
                    assert.ok(!d2.open&&near(d2.deck.w,deckClosed.deck.w),where+' closed deck restores width');
                    console.log(where+': deck '+deckClosed.deck.w+' → '+d.deck.w+' → '+d2.deck.w+', chat left '+d.chat.l);
                }else{
                    assert.ok(near(deckClosed.main.r,deckClosed.deck.l)&&near(deckClosed.deck.r,deckClosed.chat.l)&&near(deckClosed.deck.w,300),where+' desktop retains the separate 300px deck');
                }
            } finally {await p.close();await context.dispose();}
        }
    } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
