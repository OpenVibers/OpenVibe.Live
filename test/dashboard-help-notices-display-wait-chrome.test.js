'use strict';
// Neutral local notice presentation only. No actual call, capture, account, request or user records.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
if (!h.findChrome() || process.env.OV_SKIP_BROWSER === '1') {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('dashboard-help-notices-display-wait: skipped'); process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname,'../public',f),'utf8');
const script = read('js/dashboard-help-notices.js');
const call = read('js/call.js');
const signalAt = call.indexOf('function _callDisplayChanged()');
const signal = signalAt < 0 ? '' : call.slice(signalAt,call.indexOf('\n}\n',signalAt)+2);
// Seed only invented display rows inside the actual module, without running boot, sockets or any notice operations.
const seed = `
window.seed = () => { S.rooms = new Map([[1,{own:true}]]); S.notices = new Map([['fixture',{id:'fixture',room:{channel_user_id:1},line:'Sample notice words',at:'2026-01-01T00:00:00Z'}]]); render(); };
window.seed();
window.setFixtureShares = (tracks) => { S.shares.clear(); tracks.forEach(t=>S.shares.add(t)); seed(); };
`;
const at = script.lastIndexOf('})();');assert.ok(at>0);
const inert = (script.slice(0,at)+seed+script.slice(at)).replace(/<\/script/gi,'<\\/script');
const fixture = `
const fakePath={pathname:'/dashboard',origin:'https://example.invalid'};
window.locationForFixture=fakePath;
const emit=detail=>document.dispatchEvent(new CustomEvent('ov:display-capture',{detail}));
class DummyTrack extends EventTarget {constructor(){super();this.readyState='live';} end(){this.readyState='ended';this.dispatchEvent(new Event('ended'));}}
const a={},b={},c={},d={}; const t1=new DummyTrack(),t2=new DummyTrack();
const broadcastState={streams:new Map()};
const callState={screenTrack:null};
window.state=()=>{const box=document.querySelector(fakePath.pathname==='/dashboard'?'#dash-help-notices':'#bc-help-notices');return {row:!!box?.querySelector('.dash-help-notice'),words:box?.textContent.includes('Sample notice words')||false,wait:box?.textContent.includes('Help notices wait')||false,overflow:document.documentElement.scrollWidth>innerWidth}};
window.run=()=>{const before=state(); emit({asking:true,ask:a}); const pending=state(); emit({asking:true,ask:b}); emit({asking:false,ask:a}); const onePending=state(); emit({asking:false,ask:b}); const cancelled=state();
 emit({asking:true,ask:c}); emit({asking:false,ask:c,stream:{getVideoTracks:()=>[t1]}}); const held=state(); emit({asking:true,ask:d}); emit({asking:false,ask:d,stream:{getVideoTracks:()=>[t2]}}); t1.end(); const oneLive=state(); t2.end(); const ended=state();
 const stoppedTrack=new DummyTrack(); emit({asking:true,ask:a}); emit({asking:false,ask:a,stream:{getVideoTracks:()=>[stoppedTrack]}}); emit({asking:true,ask:b}); stoppedTrack.readyState='ended'; if(typeof _callDisplayChanged==='function')_callDisplayChanged(); else emit({}); const stoppedOtherPending=state(); emit({asking:false,ask:b}); const stopped=state();
 return {before,pending,onePending,cancelled,held,oneLive,ended,stoppedOtherPending,stopped};};
// Plain, synthetic display metadata: no MediaStream, real track, capture, device or account.
window.runSettings=()=>{
    const ordinary={readyState:'live',getSettings:()=>({})};
    const unreadable={readyState:'live',getSettings:()=>{throw Error('fixture unavailable');}};
    const screen={readyState:'live',getSettings:()=>({displaySurface:'monitor'})};
    const ended={readyState:'ended',getSettings:()=>({displaySurface:'monitor'})};
    const show=(tracks)=>{broadcastState.streams.set('fixture',{localStream:{getVideoTracks:()=>tracks}});seed();return state();};
    const failureFirst=show([unreadable,screen]);
    const failureLast=show([screen,unreadable]);
    const ordinaryOnly=show([ordinary]);
    const endedOnly=show([ended,ordinary]);
    broadcastState.streams.clear();seed();
    return {failureFirst,failureLast,ordinaryOnly,endedOnly};
};
// A failed read of one metadata source is not a decision about any other source.
window.runStreamSettings=()=>{
    const unavailable={getVideoTracks:()=>{throw Error('fixture unavailable');}};
    const live={readyState:'live',getSettings:()=>({displaySurface:'monitor'})};
    const ended={readyState:'ended',getSettings:()=>({displaySurface:'monitor'})};
    const ordinary={readyState:'live',getSettings:()=>({})};
    const track=(t)=>({getVideoTracks:()=>[t]});
    const show=(...slots)=>{broadcastState.streams.clear();slots.forEach((slot,i)=>broadcastState.streams.set(i,slot));seed();return state();};
    const nextSlot=show({_screenStream:unavailable},{localStream:track(live)});
    const sameSlotLocal=show({_screenStream:unavailable,localStream:track(live)});
    const sameSlotScreen=show({_screenStream:track(ordinary),localStream:unavailable});
    const noDisplay=show({_screenStream:unavailable,localStream:track(ordinary)},{localStream:track(ended)});
    const afterEnd=show({_screenStream:unavailable,localStream:track(ended)});
    show();
    return {nextSlot,sameSlotLocal,sameSlotScreen,noDisplay,afterEnd};
};
// Independently unreadable metadata cannot negate other known display metadata.
window.runUnreadableSources=()=>{
    const unreadable={get readyState(){throw Error('fixture unavailable');}};
    const known={readyState:'live',getSettings:()=>({displaySurface:'monitor'})};
    const ended={readyState:'ended',getSettings:()=>({displaySurface:'monitor'})};
    const malformed={getVideoTracks:()=>({})};
    const track=(t)=>({getVideoTracks:()=>[t]});
    const show=(shares,call,...slots)=>{broadcastState.streams.clear();slots.forEach((slot,i)=>broadcastState.streams.set(i,slot));callState.screenTrack=call;setFixtureShares(shares);return state();};
    const shared=show([unreadable,known],null);
    const call=show([],unreadable,{localStream:track(known)});
    const malformedSibling=show([],null,{_screenStream:malformed,localStream:track(known)});
    const malformedNext=show([],null,{localStream:malformed},{localStream:track(known)});
    const endedControl=show([ended],ended,{localStream:track(ended)});
    const ordinaryControl=show([],null,{localStream:track({readyState:'live',getSettings:()=>({})})});
    show([],null);
    return {shared,call,malformedSibling,malformedNext,endedControl,ordinaryControl};
};
`;
(async()=>{
    const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'ov-notice-wait-'));
    const browser=await h.launch({tmpDir,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try{
        for(const width of [390,1280])for(const theme of ['light','dark'])for(const place of ['dashboard','studio']){
            const p=await h.openPage(browser,await browser.newContext(),{width,height:800,block:['http://*','https://*']});
            try{
                const vars=theme==='light'?'--bg:#fff;--text-primary:#19233a;--bg-card:#fff;--border:#d4dfec':'--bg:#0b0f19;--text-primary:#e6edf7;--bg-card:#111827;--border:#334155';
                const html=`<!doctype html><html data-ov-motion="off" style="${vars};color-scheme:${theme}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline'"><style>${read('css/features/help-notices.css')}body{margin:0;padding:8px;background:var(--bg);font:16px system-ui}.container,#bc-chat-sidebar{max-width:640px}</style></head><body><section id="page-dashboard"><div class="container"></div></section><section id="bc-chat-sidebar"></section><script>${signal}\n${fixture}if(${JSON.stringify(place)}==='studio')fakePath.pathname='/broadcast';(function(location){${inert}})(fakePath);</script></body></html>`;
                await p.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
                const out=await p.evaluate('run()'), label=`${width} ${theme} ${place}`;
                const visible={row:true,words:true,wait:false,overflow:false}, waiting={row:false,words:false,wait:true,overflow:false};
                for(const k of ['before','cancelled','ended','stopped'])assert.deepEqual(out[k],visible,label+' '+k);
                for(const k of ['pending','onePending','held','oneLive','stoppedOtherPending'])assert.deepEqual(out[k],waiting,label+' '+k);
                const settings=await p.evaluate('runSettings()');
                for(const k of ['failureFirst','failureLast'])assert.deepEqual(settings[k],waiting,label+' unreadable metadata keeps checking: '+k);
                for(const k of ['ordinaryOnly','endedOnly'])assert.deepEqual(settings[k],visible,label+' neutral metadata control: '+k);
                const independent=await p.evaluate('runUnreadableSources()');
                for(const k of ['shared','call','malformedSibling','malformedNext'])assert.deepEqual(independent[k],waiting,label+' independent known metadata: '+k);
                for(const k of ['endedControl','ordinaryControl'])assert.deepEqual(independent[k],visible,label+' ordinary/end control: '+k);
                const streams=await p.evaluate('runStreamSettings()');
                for(const k of ['nextSlot','sameSlotLocal','sameSlotScreen'])assert.deepEqual(streams[k],waiting,label+' independent metadata source: '+k);
                for(const k of ['noDisplay','afterEnd'])assert.deepEqual(streams[k],visible,label+' non-display or ended metadata: '+k);
                console.log(label+': pending/overlap/cancel/end/stop and per-item metadata controls');
            }finally{await p.close();}
        }
        assert.ok(signal,'local display-stop notification exists');
        const beforePicker = call.indexOf('asking(true);');
        assert.ok(beforePicker > 0 && beforePicker < call.indexOf('await navigator.mediaDevices.getDisplayMedia',beforePicker));
        assert.match(call,/function _endScreenTrack\(\)[\s\S]*?track.stop\(\);\s*_callDisplayChanged\(\);/);
    }finally{await browser.close();fs.rmSync(tmpDir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
