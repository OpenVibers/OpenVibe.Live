'use strict';
// Historical pictureless public announcements use their returned display state without guessing a stream id.
// Data-only page: no chat server, stream reads, media, accounts or external requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
if (!h.findChrome() || process.env.OV_SKIP_BROWSER === '1') {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('chat-history-live-card-state: skipped (no Chrome)'); process.exit(0);
}
const src = fs.readFileSync(path.join(__dirname, '../public/js/chat.js'), 'utf8');
const cut = (a, b) => { const x = src.indexOf(a), y = src.indexOf(b, x + a.length); assert.ok(x >= 0 && y > x, a); return src.slice(x, y); };
const code = cut('const _CHAT_EV_LIVE_RE', 'function _chatEvAsk(wait)') + cut('function renderChatEventCard(', '/* ── Broadcast timeline cards');
const setup = `
const chatSettings = { showTimestamps:true, timestampFormat:'24h' }, _chatStaging = null, _loadingHistory=true;
const currentUser=null;
function getChatEl(){ return {messages:document.querySelector('main')}; }
function _chatActiveScope(){return 'global';} function _chatAlreadyShown(){return false;}
function _chatId(x){return x;} function _chatRowAlreadyRendered(){return false;}
function _chatReplyAlias(){} function _chatRowReply(){} function _chatEventReplyFor(){return null;}
function _chatAppendEvent(c,e){c.appendChild(e);} function scrollChat(){} const _chatUserScrolledUp=false;
function _parseMsgTime(s){return new Date(s);} function ovDateText(d){return d.toISOString().slice(11,16);}
function _chatEvAsk(){throw Error('fixture must not make a stream read');}
function handleLinkClick(e){e.preventDefault();}
window.clicks=0; document.addEventListener('click',e=>{e.preventDefault();if(e.target.closest('.chat-ev-cta'))window.clicks++;});
`;
const fixture = `
window.makeRow=(id, state, name, at, meta={})=>({id,is_global:1,message_type:'system',message:'🔴 '+name+' is live. Share the stream: https://openvibe.live/@fixture',metadata:{kind:'live_link',url:'https://openvibe.live/@fixture',...meta},live_card:state,timestamp:new Date(at).toISOString()});
window.show=(row)=>{renderChatEventCard(_chatEventOf(row),{isGlobal:true});return document.querySelector('main').lastElementChild;};
window.result=(el)=>({what:el.querySelector('.chat-ev-what').textContent,watch:!el.querySelector('.chat-ev-cta').hidden,over:el.classList.contains('chat-ev--over'),sid:el.dataset.evStream||null,wide:el.scrollWidth>el.clientWidth+1,picture:!!el.querySelector('.chat-ev-thumb')});
window.seed=()=>{_chatEvStates.set(51,{live:true,settled:true});};`;
(async()=>{
    const browser=await h.launch({tmpDir:fs.mkdtempSync(path.join(os.tmpdir(),'ov-card-state-')),args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280]) for(const theme of ['dark','light']) {
            const p=await h.openPage(browser,await browser.newContext(),{width,height:844});
            try {
                const palette=theme==='dark'?'--bg:#0b1220;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3;--border:#1f2d47;--bg-card:#111a2c;--accent:#3b82f6;--live:#ef4444':'--bg:#f6f8fb;--text-primary:#0f172a;--text-secondary:#334155;--text-muted:#5b6b82;--border:#d5dde8;--bg-card:#fff;--accent:#2563eb;--live:#dc2626';
                const html=`<!doctype html><html data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><style>:root{${palette}}body{margin:0;padding:12px;background:var(--bg);font:16px system-ui}main{max-width:640px;display:flex;flex-direction:column}</style></head><body><main></main><script>${setup}${code}${fixture}</script></body></html>`;
                await p.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
                const out=await p.evaluate(`(()=>{
                    const at=Date.parse('2026-12-15T12:00:00Z');
                    const ended=result(show(makeRow(1,{live:false,checked_at:at},'Old card',at)));
                    const live=result(show(makeRow(2,{live:true,checked_at:at},'Live card',at)));
                    const absent=result(show(makeRow(3,undefined,'Unknown card',at)));
                    const malformed=result(show(makeRow(4,{live:'false'},'Malformed',at)));
                    const older=show(makeRow(5,{live:false},'Folded old',at,{username:'fixture'}));
                    show(makeRow(6,{live:true},'Folded new',at+60000,{username:'fixture'}));
                    const folded=result(older);
                    show(makeRow(7,{live:false},'Stale',at-60000,{username:'fixture'}));
                    const stale=result(older);
                    show(makeRow(9,{live:false},'Folded ended',at+120000,{username:'fixture'}));
                    const foldedEnded=result(older);
                    seed(); const identified=result(show({...makeRow(8,{live:false},'With id',at),is_global:0,stream_id:51}));
                    const row=document.querySelector('[data-ev-id="2"]');
                    return {ended,live,absent,malformed,folded,stale,foldedEnded,identified,noOverflow:document.documentElement.scrollWidth<=innerWidth,watch:row.querySelector('.chat-ev-cta').getBoundingClientRect().toJSON()};
                })()`);
                const where=width+' '+theme;
                assert.deepStrictEqual(out.ended,{what:'stream ended',watch:false,over:true,sid:null,wide:false,picture:false},where+' old pictureless card uses the known display state');
                for(const key of ['live','absent','malformed','folded','stale']) assert.deepStrictEqual([out[key].what,out[key].watch,out[key].over,out[key].sid,out[key].wide],['is live',true,false,null,false],where+' '+key);
                assert.deepStrictEqual([out.foldedEnded.what,out.foldedEnded.watch,out.foldedEnded.over,out.foldedEnded.sid],['stream ended',false,true,null],where+' newer ended state replaces older live state');
                assert.deepStrictEqual([out.identified.what,out.identified.watch,out.identified.sid],['is live',true,'51'],where+' existing identified card retains its current state');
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
                console.log(where+': pictureless historical display state, opposite/absent/malformed, newer fold and older row, identity, keyboard/touch, no overflow');
            } finally { await p.close(); }
        }
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exit(1);});
