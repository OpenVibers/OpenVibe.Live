'use strict';
// The real dashboard cards and switch UI, with a local in-memory preference double.
// No real account, recording, model, database or service calls.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('dashboard-stream-switches-chrome: skipped (no Chrome)'); process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const shared = f => fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/browser-harness')), f), 'utf8');
const frag = read('fragments/dashboard.html');
const cards = frag.slice(frag.indexOf('<div class="dash-card dash-card-wide" id="dash-card-recordings">'), frag.indexOf('<!-- Offline Screen (migrated from /settings) -->'));
const dash = read('js/dashboard.js'), code = dash.slice(dash.indexOf('let _dashStreamSwitchRead ='), dash.indexOf('/* ── AI Moments from my streams'));
assert.ok(cards.includes('id="dash-ai-about"') && code.includes('function loadDashboardStreamSwitches'));
const script = source => '<script>' + source.replace(/<\/script/gi, '<\\/script') + '</script>';
const setup = `
let currentUser={id:1}, savedAbout=false, savedVod=true, refused=false, writes=0, hold=null, release=null;
const holdWrites=()=>{hold=new Promise(r=>{release=()=>{hold=null;r();};});};
const api=async (name, opts)=>{
    if(!opts) return name==='/streams/channel' ? {channel:{ai_overview_pref:savedAbout?'show':'hide'}} : {managed_streams:[
        {id:1,title:'Morning',ingest_authority:'live',slot_vod_recording_enabled:savedVod?1:0},
        {id:2,title:'Evening',ingest_authority:'live',slot_vod_recording_enabled:0},
        {id:3,title:'Other',ingest_authority:'openre',slot_vod_recording_enabled:1}
    ]};
    writes++; if(hold) await hold; if(refused) throw Error('Not saved');
    if(name==='/streams/channel') savedAbout=opts.body.ai_overview_pref==='show';
    else if(name.endsWith('/1')) savedVod=opts.body.slot_vod_recording_enabled===1;
};
`;
const html = theme => {
    const vars=Object.entries(BUILTIN_THEMES.find(t=>t.id===theme).variables).map(([k,v])=>k+':'+v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars};color-scheme:${theme==='paper'?'light':'dark'}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';connect-src 'none';form-action 'none'"><style>${read('css/style.css')}${read('css/features/dashboard.css')}${shared('kit.css')}body{margin:0}main{padding:12px;max-width:960px;margin:auto}</style></head><body><main class="dash-grid">${cards}</main>${script(setup+code+';loadDashboardStreamSwitches();')}</body></html>`;
};
const view = p => p.evaluate(`(()=>{const a=document.getElementById('dash-ai-about'),items=[...document.querySelectorAll('#dash-vod-recording-slots input')];return {checked:[a.checked,...items.map(x=>x.checked)],names:items.map(x=>x.closest('label').querySelector('b').textContent),enabled:[a,...items].every(x=>!x.disabled),targets:[a,...items].map(x=>x.closest('label').getBoundingClientRect().height),wide:document.documentElement.scrollWidth-innerWidth,writes,savedAbout,savedVod};})()`);
async function activate(p, selector, touch) {
    const r=await p.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'center',behavior:'instant'});e.focus();return e.getBoundingClientRect().toJSON();})()`);
    if(touch){await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:r.x+r.width/2,y:r.y+r.height/2}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
    else{
        assert.ok(await p.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`));
        await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32});
        await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
    }
}
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try{
        for(const width of [390,1280])for(const theme of ['paper','vibe']){
            const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width,height:844,block:['http://*','https://*']});
            const label=width+' '+theme, touch=width===390;
            try{
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:1});
                await p.goto('data:text/html;base64,'+Buffer.from(html(theme)).toString('base64'));
                await h.eventually(async()=>assert.deepEqual((await view(p)).checked,[false,true,false],label+' saved switches'));
                const v=await view(p);
                assert.deepEqual(v.names,['Morning','Evening'],label+' distinct local slot rows');
                assert.ok(v.enabled&&v.targets.every(x=>x>=44)&&v.wide<=0,label+' usable targets/no sideways scroll '+JSON.stringify(v));
                await activate(p,'#dash-ai-about',touch);
                await h.eventually(async()=>assert.equal((await view(p)).savedAbout,true,label+' AI switch'));
                await activate(p,'#dash-vod-recording-slots input',touch);
                await h.eventually(async()=>assert.equal((await view(p)).savedVod,false,label+' slot switch'));
                await p.evaluate('refused=true');
                await activate(p,'#dash-ai-about',touch);
                await h.eventually(async()=>assert.deepEqual((await view(p)).checked,[true,false,false],label+' failed save restores selected value'));
                await p.evaluate('refused=false;loadDashboardStreamSwitches()');
                await h.eventually(async()=>assert.deepEqual((await view(p)).checked,[true,false,false],label+' reload reflects saved values'));
                assert.equal((await view(p)).writes,3,label+' only explicit interactions');
                // return-during-save: reopen Home while a slot save is still in flight.
                const held=`(()=>{const i=document.querySelector('#dash-vod-recording-slots input');return {saving:document.getElementById('dash-vod-recording-status').textContent.startsWith('Saving'),enabled:!!i&&!i.disabled};})()`;
                for(const [refuse,want,say] of [[false,true,'commit'],[true,true,'refusal']]){
                    await p.evaluate('holdWrites();refused='+refuse);
                    const before=(await view(p)).writes;
                    await activate(p,'#dash-vod-recording-slots input',touch);
                    await h.eventually(async()=>assert.equal((await view(p)).writes,before+1,label+' '+say+' save started'));
                    await p.evaluate('void loadDashboardStreamSwitches()');
                    await h.eventually(async()=>assert.deepEqual(await p.evaluate(held),{saving:true,enabled:false},label+' '+say+': no switch enabled before the save settles'));
                    await p.evaluate('release()');
                    await h.eventually(async()=>{const v=await view(p);assert.deepEqual([v.checked[1],v.enabled,v.savedVod],[want,true,want],label+' '+say+' reread after settlement');});
                    assert.equal(await p.evaluate(`document.getElementById('dash-vod-recording-status').textContent.startsWith('Could not save')`),refuse,label+' '+say+' says whether it saved');
                    await p.evaluate('refused=false');
                }
                assert.equal((await view(p)).writes,5,label+' one write per held interaction');
                console.log(label+': switches, touch/keyboard, refusal/reload and targets pass');
            }finally{await p.close();await ctx.dispose();}
        }
    }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});
