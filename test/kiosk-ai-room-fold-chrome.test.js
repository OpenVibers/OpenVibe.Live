'use strict';
// Real kiosk row renderer and disclosure, with only invented local messages.
// No account, upload, connection, actual chat, or production requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const source = fs.readFileSync(path.join(__dirname, '../public/kiosk.html'), 'utf8');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('kiosk-ai-room-fold-chrome: skipped (no Chrome)'); process.exit(0);
}
const render = source.slice(source.indexOf('  const messages=$("#messages")'), source.indexOf('  // ── Right-click user context menu'));
assert.ok(render.includes('function addMsg(m)'));
const typing = source.slice(source.indexOf('  // Global: start typing anywhere'), source.indexOf('  // Open automatically when the tab'));
assert.ok(typing.includes('document.addEventListener("keydown"'));
const style = source.match(/<style>([\s\S]*?)<\/style>/)[1];
const fixture = `<meta name="viewport" content="width=device-width,initial-scale=1"><style>${style}
.messages{width:100%;height:90vh}.msg{font-size:14px}html[data-theme=light]{--bg:#fff;--text:#17212b;--muted:#43546a}
</style><div id="messages" class="messages"></div><span id="chat-status"></span><span id="chat-users"></span><script>
const $=s=>document.querySelector(s), esc=s=>String(s).replace(/[&<>"']/g,'');
const OpenVibeChat={isGuestLine:()=>false,parseRelayUsername:()=>({}),relayPlatformBadge:()=>'',linkify:s=>s};
const OpenVibeSpoilers={withSpoilers:s=>esc(s)};window.ovChatAiMark={html:()=>''};
const now=Date.parse('2027-01-02T00:00:00Z');let time=now;Date.now=()=>time;
let timerId=0;const timers=new Map();
window.setTimeout=(fn,ms)=>{timers.set(++timerId,{fn,at:time+ms});return timerId;};window.clearTimeout=id=>timers.delete(id);
const input=document.createElement('input');function open(){window.omniTriggered=true;}window.omniTriggered=false;
${render}
${typing}
window.add=(id,owner,platform,age=0)=>addMsg({type:'chat',id,stream_channel:owner,source_platform:platform,username:'Fixture',message:'Line '+id,timestamp:new Date(now+age).toISOString()});
window.advance=t=>{time=now+t;for(const [id,task] of [...timers])if(timers.has(id)&&task.at<=time){timers.delete(id);task.fn();}};
window.visible=id=>document.querySelector('[data-id="'+id+'"]').checkVisibility();
window.fold=()=>document.querySelector('.kiosk-ai-fold');
</script>`;
const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'");res.end(fixture);});
(async()=>{
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try {
        for(const width of [390,1280])for(const theme of ['dark','light']) {
            const ctx=await browser.newContext(), p=await h.openPage(browser,ctx,{width,height:844,block:['https://*']});
            try {
                await p.goto('http://127.0.0.1:'+server.address().port+'/');
                await p.evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)};add(1,'Ada','ai');add(2,'ada','ai');add(3,'Bo','ai');add(4,'Bo','twitch');add(5,'','ai');add(6,'Cal','twitch');`);
                assert.deepEqual(await p.evaluate('[visible(1),visible(2),visible(3),visible(4),visible(5),visible(6)]'),[false,false,true,true,true,true],'only the observed AI-only room folds');
                assert.match(await p.evaluate('fold().textContent'),/1 room with AI viewers/);
                const hit=await p.evaluate('(()=>{const s=fold().querySelector("summary"),r=s.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,h:r.height,w:r.width,hit:s.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}})()');
                assert.ok(hit.h>=44&&hit.w>=44&&hit.hit,'reachable 44px disclosure');
                if(width===390){await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:hit.x,y:hit.y}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
                else{await p.evaluate('fold().querySelector("summary").focus()');await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32,text:' '});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});}
                assert.deepEqual(await p.evaluate('[fold().open,visible(1),visible(2),omniTriggered]'),[true,true,true,false]);
                await p.evaluate('fold().open=false;advance(1);add(7,"Ada","",1)');
                assert.deepEqual(await p.evaluate('[visible(1),visible(2),visible(7),!!fold()]'),[true,true,true,false],'person immediately opens room');
                await p.evaluate('advance(600000)');
                assert.deepEqual(await p.evaluate('[visible(1),visible(3),visible(4)]'),[true,false,true],'Ada remains recent; Bo expires exactly at the bound');
                await p.evaluate('advance(600001)');
                assert.deepEqual(await p.evaluate('[visible(1),visible(3),visible(4),visible(7)]'),[false,false,true,true],'quiet expiry folds AI rows only; people remain visible');
                assert.match(await p.evaluate('fold().textContent'),/2 rooms with AI viewers/);
                await p.evaluate('add(8,"Ada","twitch",-3600000)');
                assert.equal(await p.evaluate('visible(1)'),false,'old replay does not replace recent clock');
                assert.equal(await p.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
                assert.deepEqual(p.state.errors,[]);
            } finally {await p.close();await ctx.dispose();}
        }
        console.log('kiosk-ai-room-fold-chrome: 4 widths/themes; source label, owner, human, expiry edges, touch and keyboard');
    }finally{await browser.close();await new Promise(ok=>server.close(ok));}
})().catch(e=>{console.error(e);server.close();process.exitCode=1});
