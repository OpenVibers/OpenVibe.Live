'use strict';
// Channel-chat announcements use Chat’s display state, including on the channel itself and while a stream status is unknown.
// The copy Chat really returns for a channel carries no live_card (Chat attaches it to Global rows only), so the quiet line on
// that channel asks Live about its stream: the real-channel-history case below is that row, as Live posts it, with nothing added.
// Data-only page: no chat server, real stream reads, media, accounts or external requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const http = require('node:http');
if (!h.findChrome() || process.env.OV_SKIP_BROWSER === '1') {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('chat-channel-live-card-state: skipped (no Chrome)'); process.exit(0);
}
const src = fs.readFileSync(path.join(__dirname, '../public/js/chat.js'), 'utf8');
const cut = (a, b) => { const x = src.indexOf(a), y = src.indexOf(b, x + a.length); assert.ok(x >= 0 && y > x, a); return src.slice(x, y); };
const code = cut('const _CHAT_EV_LIVE_RE', 'function _chatEvAsk(wait)') + cut('async function _chatEvRead(ids)', '/* A saved broadcast as a picture card') + cut('function renderChatEventCard(', '/* ── Broadcast timeline cards');
const setup = `
const chatSettings = { showTimestamps:true, timestampFormat:'24h' }, _chatStaging = null, _loadingHistory=true;
let currentUser=null; window.signIn=(u)=>{currentUser=u;};
function getChatEl(){ return {messages:document.querySelector('main')}; }
function _chatActiveScope(){return 'channel:fixture';} function _chatAlreadyShown(){return false;}
function _chatId(x){return x;} function _chatRowAlreadyRendered(){return false;}
function _chatReplyAlias(){} function _chatRowReply(){} function _chatEventReplyFor(){return null;}
function _chatAppendEvent(c,e){c.appendChild(e);} function scrollChat(){} const _chatUserScrolledUp=false;
function _parseMsgTime(s){return new Date(s);} function ovDateText(d){return d.toISOString().slice(11,16);}
function _chatEvAsk(){window.asks++;} window.asks=0;
let reply; async function fetch(){if(reply===null)throw Error('fixture refused');return {ok:true,json:async()=>({streams:reply})};}
function handleLinkClick(e){e.preventDefault();}
window.clicks=0; document.addEventListener('click',e=>{e.preventDefault();if(e.target.closest('.chat-ev-cta'))window.clicks++;});
`;
const fixture = `
window.makeRow=(id, state, name, at, meta={})=>({id,is_global:0,stream_id:id+50,message_type:'system',message:'🔴 '+name+' is live. Share the stream: https://openvibe.live/@fixture',metadata:{kind:'live_link',url:'https://openvibe.live/@fixture',...meta},live_card:state,timestamp:new Date(at).toISOString()});
window.show=(row)=>{renderChatEventCard(_chatEventOf(row),{isGlobal:false});return document.querySelector('main').lastElementChild;};
window.result=(el)=>({what:el.querySelector('.chat-ev-what').textContent,watch:!!el.querySelector('.chat-ev-cta:not([hidden])'),over:el.classList.contains('chat-ev--over'),sid:el.dataset.evStream||null,wide:el.scrollWidth>el.clientWidth+1,picture:!!el.querySelector('.chat-ev-thumb')});
window.readState=async(value,sid=54,id=4)=>{reply=value;await _chatEvRead([sid]);return result(document.querySelector('[data-ev-id="'+id+'"]'));};
// A channel's go-live line as Live posts it (server/streaming/live-events.js postLiveLink) and Chat's channel history returns it: no live_card.
window.channelRow=(id,sid,at)=>({id,is_global:0,stream_id:sid,user_id:null,username:'OpenVibe.Live',message_type:'system',message:'🔴 fixture is live. Share the stream: https://openvibe.live/@fixture',
    metadata:JSON.stringify({kind:'live_link',url:'https://openvibe.live/@fixture',name:'fixture',username:'fixture',streamer_subject:null,thumb:'https://openvibe.live/api/thumbnails/first-'+sid+'.jpg'}),timestamp:new Date(at).toISOString()});`;
(async()=>{
    const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'ov-channel-card-state-'));
    let html='';
    const server=http.createServer((req,res)=>{if(req.url!=='/@fixture'){res.statusCode=404;res.end();return;}res.setHeader('Content-Type','text/html');res.end(html);});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    let browser;
    try {
        browser=await h.launch({tmpDir,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for(const width of [390,1280]) for(const theme of ['dark','light']) {
            const p=await h.openPage(browser,await browser.newContext(),{width,height:844});
            try {
                const palette=theme==='dark'?'--bg:#0b1220;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3;--border:#1f2d47;--bg-card:#111a2c;--accent:#3b82f6;--live:#ef4444':'--bg:#f6f8fb;--text-primary:#0f172a;--text-secondary:#334155;--text-muted:#5b6b82;--border:#d5dde8;--bg-card:#fff;--accent:#2563eb;--live:#dc2626';
                html=`<!doctype html><html data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><style>:root{${palette}}body{margin:0;padding:12px;background:var(--bg);font:16px system-ui}main{max-width:640px;display:flex;flex-direction:column}</style></head><body><main></main><script>${setup}${code}${fixture}</script></body></html>`;
                await p.goto('http://127.0.0.1:'+server.address().port+'/@fixture');
                const out=await p.evaluate(`(()=>{
                    const at=Date.parse('2026-12-15T12:00:00Z');
                    const here=result(show(makeRow(1,{live:false,checked_at:at},'fixture',at)));
                    const hereLive=result(show(makeRow(2,{live:true,checked_at:at},'fixture',at+3600000)));
                    const hereUnknown=result(show(makeRow(3,undefined,'fixture',at+7200000)));
                    const ended=result(show(makeRow(4,{live:false,checked_at:at},'Other card',at)));
                    const live=result(show(makeRow(5,{live:true,checked_at:at},'Live card',at)));
                    const malformed=result(show(makeRow(6,{live:'false'},'Malformed',at)));
                    const folded=show(makeRow(7,{live:true},'fixture',at+10800000,{username:'fold'}));
                    show(makeRow(8,{live:false},'fixture',at+10860000,{username:'fold'}));
                    const foldedEnded=result(folded);
                    show(makeRow(9,{live:true},'fixture',at+10740000,{username:'fold'}));
                    const stale=result(folded);
                    show(makeRow(10,{live:true},'fixture',at+10920000,{username:'fold'}));
                    const foldedLive=result(folded);
                    const globalEnded=result(show({...makeRow(12,{live:false,checked_at:at},'Global old',at),is_global:1,stream_id:null}));
                    const row=document.querySelector('[data-ev-id="5"]');
                    return {here,hereLive,hereUnknown,ended,live,malformed,foldedEnded,stale,foldedLive,globalEnded,noOverflow:document.documentElement.scrollWidth<=innerWidth,watch:row.querySelector('.chat-ev-cta').getBoundingClientRect().toJSON()};
                })()`);
                const where=width+' '+theme;
                const view=(x)=>[x.what,x.watch,x.over,x.sid];
                assert.deepStrictEqual(view(out.here),['stream ended',false,true,'51'],where+' ended copy on its own channel');
                assert.deepStrictEqual(view(out.hereLive),['went live',false,false,'52'],where+' hereLive');
                assert.deepStrictEqual(view(out.hereUnknown),['went live',false,false,'53'],where+' hereUnknown');
                assert.deepStrictEqual(view(out.foldedLive),['went live',false,false,'60'],where+' foldedLive');
                assert.deepStrictEqual(view(out.ended),['stream ended',false,true,'54'],where+' ended copy while exact stream state is unknown');
                assert.deepStrictEqual(view(out.live),['is live',true,false,'55'],where+' live copy');
                assert.deepStrictEqual(view(out.malformed),['is live',true,false,'56'],where+' malformed state');
                for(const key of ['foldedEnded','stale']) assert.deepStrictEqual(view(out[key]),['stream ended',false,true,'58'],where+' '+key);
                assert.deepStrictEqual(view(out.globalEnded),['stream ended',false,true,null],where+' global control');
                assert.ok(out.noOverflow,where+' no overflow');
                // Actual focus and input on an ordinary visible button, navigation prevented by the inert page.
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.equal(await p.evaluate('document.activeElement.className'),'chat-ev-cta',where+' first visible Watch is keyboard reachable');
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                assert.equal(await p.evaluate('window.clicks'),1,where+' Enter');
                if(width===390){ const x=out.watch.x+out.watch.width/2,y=out.watch.y+out.watch.height/2;
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.equal(await p.evaluate('window.clicks'),2,where+' touch'));
                }
                assert.deepStrictEqual(view(await p.evaluate('readState(null)')),['stream ended',false,true,'54'],where+' failed exact-stream read keeps the known display');
                assert.deepStrictEqual(view(await p.evaluate('readState({})')),['stream ended',false,true,'54'],where+' unknown exact-stream read keeps the known display');
                assert.deepStrictEqual(view(await p.evaluate('readState({54:{live:true}})')),['is live',true,false,'54'],where+' exact-stream state wins when known');
                // real-channel-history: reopen /@fixture after its listed stream ended. Chat's row has no state; Live's answer ends it.
                const real=await p.evaluate(`result(show(channelRow(20,70,Date.parse('2026-12-15T18:00:00Z'))))`);
                assert.deepStrictEqual(view(real),['went live',false,false,'70'],where+' real channel row: it asks about its stream');
                assert.ok(await p.evaluate('window.asks')>0,where+' real channel row: the stream is asked about');
                assert.deepStrictEqual(view(await p.evaluate('readState({70:{live:false,vod_id:null,settled:false}},70,20)')),['stream ended',false,true,'70'],where+' real channel row: ended stream');
                assert.deepStrictEqual(view(await p.evaluate('readState(null,70,20)')),['stream ended',false,true,'70'],where+' real channel row: a failed read keeps ended');
                assert.deepStrictEqual(view(await p.evaluate('readState({70:{live:true}},70,20)')),['went live',false,false,'70'],where+' real channel row: live → went live');
                // The streamer in her own studio reads it about herself.
                const mine=await p.evaluate(`(async()=>{const s=document.createElement('section');s.id='page-broadcast';s.className='active';document.body.appendChild(s);signIn({username:'fixture'});
                    const before=result(show(channelRow(21,71,Date.parse('2026-12-15T20:00:00Z'))));const after=await readState({71:{live:false}},71,21);s.remove();signIn(null);return [before.what,after.what,after.over];})()`);
                assert.deepStrictEqual(mine,['You went live','Your stream ended',true],where+' own studio');
                console.log(where+': real channel history ended/live/failed, own studio, channel and global ended states, live/unknown/malformed, folds and stale row, keyboard/touch, no overflow');
            } finally { await p.close(); }
        }
    } finally { try { await browser?.close(); } finally { server.close(); fs.rmSync(tmpDir,{recursive:true,force:true}); } }
})().catch(e=>{console.error(e);process.exit(1);});
