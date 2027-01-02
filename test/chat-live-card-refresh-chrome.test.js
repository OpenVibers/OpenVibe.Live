'use strict';
// A display-only Global card receives its own current public status, even without a stream id.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
if (!h.findChrome() || process.env.OV_SKIP_BROWSER === '1') {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('chat-live-card-refresh: skipped'); process.exit(0);
}
const src = fs.readFileSync(path.join(__dirname,'../public/js/chat.js'),'utf8');
const cut = (a,b) => { const x=src.indexOf(a),y=src.indexOf(b,x+a.length);assert.ok(x>=0&&y>x,a);return src.slice(x,y); };
const code = cut('const _CHAT_EV_LIVE_RE','function _chatEvAsk(wait)') + cut('function renderChatEventCard(', '/* ── Broadcast timeline cards')
    + cut('function _openGlobalFeed()', 'function _handleGlobalFeedMessage(msg)');
const setup = `
const chatSettings={showTimestamps:true,timestampFormat:'24h'},_chatStaging=null,_loadingHistory=true,currentUser=null;
let chatWs={}, chatStreamId=null,chatChannelUserId=null,_chatHydrateGen=1;
function getChatEl(){return {messages:document.querySelector('main')};}
function _chatActiveScope(){return 'global';} function _chatAlreadyShown(){return false;}
function _chatId(x){return x==null||x===''?null:String(x);} function _chatRowAlreadyRendered(){return false;}
function _chatGlobalPost(m){return m.is_global===true||m.is_global===1;}
function _chatMarkRow(el,m,scope){el.dataset.msgId=String(m.id);el.dataset.chatScope=scope;el.dataset.chatGlobalPost=_chatGlobalPost(m)?'1':'0';}
function _chatReplyAlias(){} function _chatRowReply(){} function _chatEventReplyFor(){return null;}
function _chatAppendEvent(c,e){c.appendChild(e);} function scrollChat(){} const _chatUserScrolledUp=false;
function _parseMsgTime(s){return new Date(s);} function ovDateText(d){return d.toISOString().slice(11,16);}
function _chatEvAsk(){throw Error('fixture must not request stream state');}
function handleLinkClick(e){e.preventDefault();}
window.clicks=0;document.addEventListener('click',e=>{e.preventDefault();if(e.target.closest('.chat-ev-cta'))window.clicks++;});
let calls=0,delta=null, beforeReply=null, lastApi=null;
function api(){calls++;return lastApi=(async()=>{if(beforeReply)await beforeReply();return delta;})();}
// The cross-feed beside a channel: a fake socket, the real open path, and the feed's live-card dispatch.
const localStorage={getItem(){return null;}};
const sockets=[];const WebSocket=class{constructor(u){this.url=u;this.sent=[];sockets.push(this);}send(x){this.sent.push(x);}close(){}};
let _globalFeedWs=null,_globalFeedReconnectTimer=null,_globalFeedReconnectDelay=3000;const _GLOBAL_FEED_RECONNECT_MAX=20000;
function _handleGlobalFeedMessage(msg){if(msg.type==='live-card')_chatEvLiveNews(msg.message);}
`;
const fixture = `
const at=Date.parse('2026-12-15T12:00:00Z');
const row=(id,live,checked,extra={})=>({id,is_global:true,message_type:'system',message:'🔴 Fixture is live. Share the stream: https://openvibe.live/@fixture',metadata:{kind:'live_link',url:'https://openvibe.live/@fixture'},timestamp:new Date(at+id*1000).toISOString(),live_card:live===null?null:{live,checked_at:checked},...extra});
const show=m=>{renderChatEventCard(_chatEventOf(m),{isGlobal:true,delivery:{msg:m,scope:'global'}});return document.querySelector('main').lastElementChild;};
const state=el=>({text:el.querySelector('.chat-ev-what').textContent,watch:!el.querySelector('.chat-ev-cta').hidden,sid:el.dataset.evStream||null,over:el.classList.contains('chat-ev--over')});
const news=m=>typeof _chatEvLiveNews==='function'&&_chatEvLiveNews(m);
window.run=async()=>{
    const a=show(row(1,true,100)),b=show(row(2,true,100));
    news(row(1,false,200));const ended=state(a),other=state(b);
    news(row(1,true,150));const stale=state(a);
    news(row(1,'false',300));news(row(1,true,Infinity));const malformed=state(a);
    news(row(1,true,300));const reopened=state(a);
    news(row(9,false,500));const future=state(show(row(9,true,400)));
    const unknown=show(row(11,true,Infinity));news(row(11,false,600));const finite=state(unknown);
    const c=show(row(3,true,100,{metadata:{kind:'live_link',url:'https://openvibe.live/@fixture',username:'folded'}}));
    show(row(4,true,110,{metadata:{kind:'live_link',url:'https://openvibe.live/@fixture',username:'folded'}}));
    news(row(3,false,600));const folded=state(c);
    news(row(4,false,600));const foldedEnded=state(c);
    news(row(2,false,200,{is_global:false}));const otherScope=state(b);
    delta={live_cards:[row(2,false,300)]};
    if(typeof _chatEvRefreshGlobalCards==='function')await _chatEvRefreshGlobalCards(chatWs);
    const caught=state(b),refreshCalls=calls;
    delta={live_cards:[row(2,true,400)]};beforeReply=()=>{chatWs={};};
    if(typeof _chatEvRefreshGlobalCards==='function')await _chatEvRefreshGlobalCards(chatWs);
    const expired=state(b);beforeReply=null;
    const visible=show(row(5,true,100));
    // crossfeed-reconnect: the Global feed shown beside a live channel drops and comes back. Its cards
    // missed the ended update while it was away; the reconnect reads it, as standalone Global does.
    chatStreamId=7;const crossCalls=calls;
    const settle=async()=>{if(lastApi)await lastApi;await null;await null;};
    const reconnect=async(id,reply,wait)=>{
        const card=show(row(id,true,100));delta={live_cards:[reply]};beforeReply=wait||null;lastApi=null;
        _openGlobalFeed();const feed=sockets[sockets.length-1];feed.onopen();await settle();beforeReply=null;
        return {card:state(card),feed};
    };
    const cross=await reconnect(20,row(20,false,300));
    const crossEnded=cross.card,crossAsked=calls-crossCalls;
    // A newer live frame that arrives on the feed during the wait outranks the older ended reply.
    const newer=await reconnect(21,row(21,false,300),()=>{_globalFeedWs.onmessage({data:JSON.stringify({type:'live-card',message:row(21,true,500)})});});
    // A reply that lands after the feed was replaced, or after the channel was left, is dropped.
    const replaced=await reconnect(22,row(22,false,300),()=>{_openGlobalFeed();});
    const left=await reconnect(23,row(23,false,300),()=>{chatStreamId=null;});
    chatStreamId=null;
    return {crossEnded,crossAsked,crossNewer:newer.card,crossReplaced:replaced.card,crossLeft:left.card,ended,other,stale,malformed,reopened,future,finite,folded,foldedEnded,otherScope,caught,refreshCalls,expired,visible:state(visible),overflow:document.documentElement.scrollWidth>innerWidth};
};`;
(async()=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ov-card-refresh-'));const browser=await h.launch({tmpDir:tmp,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try{
        for(const width of [390,1280])for(const theme of ['dark','light']){
            const p=await h.openPage(browser,await browser.newContext(),{width,height:844});
            try{
                const palette=theme==='dark'?'--bg:#0b1220;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3;--border:#1f2d47;--bg-card:#111a2c;--accent:#3b82f6;--live:#ef4444':'--bg:#f6f8fb;--text-primary:#0f172a;--text-secondary:#334155;--text-muted:#5b6b82;--border:#d5dde8;--bg-card:#fff;--accent:#2563eb;--live:#dc2626';
                const html=`<!doctype html><html data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline'"><style>:root{${palette}}body{margin:0;padding:12px;background:var(--bg);font:16px system-ui}main{max-width:640px;display:flex;flex-direction:column}</style></head><body><main></main><script>${setup}${code}${fixture}</script></body></html>`;
                await p.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
                const out=await p.evaluate('run()'), where=width+' '+theme;
                const ended={text:'stream ended',watch:false,sid:null,over:true},live={text:'is live',watch:true,sid:null,over:false};
                for(const k of ['ended','stale','malformed','future','finite','foldedEnded','caught','expired','crossEnded'])assert.deepEqual(out[k],ended,where+' '+k);
                for(const k of ['other','reopened','folded','otherScope','visible','crossNewer','crossReplaced','crossLeft'])assert.deepEqual(out[k],live,where+' '+k);
                assert.equal(out.refreshCalls,1,where+' one display refresh');assert.equal(out.crossAsked,1,where+' cross-feed reconnect asks once');assert.equal(out.overflow,false);
                const button="document.querySelector('[data-ev-id=\"5\"] .chat-ev-cta')";
                await p.evaluate(`${button}.focus()`);
                assert.equal(await p.evaluate(`document.activeElement===${button}`),true);
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\\r'});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                await h.eventually(async()=>assert.equal(await p.evaluate('window.clicks'),1));
                if(width===390){const point=await p.evaluate(`(()=>{const b=${button};b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await h.eventually(async()=>assert.equal(await p.evaluate('window.clicks'),2));}
                console.log(where+': public card updates, stale order, scope/identity, reconnect and input controls');
            }finally{await p.close();}
        }
        assert.match(src,/case 'live-card':\s*_chatEvLiveNews\(msg.message\)/);
        assert.match(src,/function _handleGlobalFeedMessage\(msg\) \{[\s\S]*?if \(msg.type === 'live-card'\) \{ _chatEvLiveNews\(msg.message\)/);
        assert.match(src,/_chatEvLiveNewsList\(d.live_cards\)/);
        assert.match(src,/if \(!refreshHistory && !streamId && !chatChannelUserId\) \{\s*Promise.resolve\(widgetRefresh\).then\(cardsRead => \{ if \(!cardsRead\) _chatEvRefreshGlobalCards\(ws\);/);
    }finally{await browser.close();fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
