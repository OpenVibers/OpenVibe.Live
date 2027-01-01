'use strict';
// Exercise the actual home glimpse loader and layout on inert cards. No feed transport,
// media, account, or service is involved; the deadline and late reply are local callbacks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('home-feed-partial-rows-chrome: skipped'); process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname,'../public',f),'utf8');
const home=read('js/app-home.js');
const loader=home.slice(home.indexOf('/* ── A glimpse of the same Feed'),home.indexOf('/* ── Community pulse'));
assert.ok(loader.includes('loadHomeFeedGlimpse')&&loader.includes('HOME_FEED_TIMEOUT_MS'));
const fixture = `
var currentUser=null;
window.opened=0; window.mounts=0; window.original=[];
const scope={disposed:false,listen:(el,ev,fn)=>el.addEventListener(ev,fn),onDispose(){},observe:io=>io,timeout:(fn,ms)=>setTimeout(fn,ms)};
window.ov={scope:()=>scope};
window.OpenVibeNavbar={openSearch:()=>{window.opened++}};
function _homeIsActive(){return true;} function _homeOpened(){return Promise.resolve();}
const nativeTimeout=window.setTimeout.bind(window);
window.setTimeout=(fn,ms,...args)=>{if(fn.name==='timeUp'&&ms===8000){window.deadline=fn;return 12345;}return nativeTimeout(fn,ms,...args);};
window.OpenVibeHome={glimpse:true,feed(el,opts){
    window.mounts++;
    const list=document.createElement('div'),tail=document.createElement('div');
    list.className='ovfd-list'; tail.className='ovfd-more'; el.className='ovfd';el.append(list,tail);
    const card=i=>{const a=document.createElement('article');a.className='ovfd-post';a.dataset.key=String(i);a.innerHTML='<div class="ovfd-card"><p>Card '+i+'</p></div>';return a;};
    const total=Math.min(window.partialCount,opts.glimpse-1);
    for(let i=0;i<total;i++){const a=card(i);list.append(a);window.original.push(a);}
    window.late=()=>{list.append(card(99));tail.append(document.createTextNode('Late'));};
}};
window.state=()=>{const box=document.querySelector('#home-feed-glimpse-list'),list=box.querySelector('.ovfd-list'),button=box.querySelector('.ovfd-glimpse-more');
    const children=list?[...list.children]:[];
    return {ready:box.classList.contains('is-ready'),keys:children.map(a=>a.dataset.key),identity:children.every(a=>original.includes(a)),columns:list?getComputedStyle(list).gridTemplateColumns.split(' ').length:0,
        button:!!button, height:button?.getBoundingClientRect().height||0, overflow:document.documentElement.scrollWidth>innerWidth,open:window.opened,mounts:window.mounts};};
`;
const page=(theme,n)=>{const vars=Object.entries(BUILTIN_THEMES.find(t=>t.id===theme).variables).map(([k,v])=>k+':'+v).join(';');return `<!doctype html><html data-ov-motion="off" style="${vars};color-scheme:${theme==='paper'?'light':'dark'}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'"><style>${read('css/style.css')}\n${fs.readFileSync(shared.path('ov-home.css'),'utf8')}\n${read('css/features/home.css')}</style></head><body><main id="page-home"><section class="home-feed-glimpse" id="home-feed-glimpse"><div class="home-feed-glimpse-list" id="home-feed-glimpse-list"><p>Loading</p></div></section></main><script>window.partialCount=${n};${fixture}\n${loader}\n${read('js/home-feed-layout.js')}\nloadHomeFeedGlimpse();</script></body></html>`;};
const cols=w=>w>=1500?4:w>=1100?3:w>=700?2:1;
const target=w=>w>=1500?8:w>=700?6:3;
const count=(w,n)=>Math.floor(Math.min(n,target(w)-1)/cols(w))*cols(w);
async function check(p,w,n,label) {
    await h.eventually(async()=>{const v=await p.evaluate('state()');assert.ok(v.ready);assert.equal(v.keys.length,count(w,n),label+': full rows only');assert.equal(v.columns,cols(w),label+': CSS columns');assert.deepEqual(v.keys,Array.from({length:count(w,n)},(_,i)=>String(i)));assert.ok(v.identity&&v.button&&v.height>=44&&!v.overflow,label+': original cards and reachable button');},{timeout:2500,every:30});
}
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const theme of ['paper','vibe'])for(const [w,n] of [[1280,4],[390,4],[699,5],[700,5],[1099,5],[1100,4],[1101,5],[1280,2],[1499,5],[1500,5],[1501,5]]) {
            const context=await browser.newContext(),p=await h.openPage(browser,context,{width:w,height:900,block:['http://*','https://*']});
            const label=`${theme} ${w}px ${n} available`;
            try {
                await p.goto('data:text/html;base64,'+Buffer.from(page(theme,n)).toString('base64'));
                await h.eventually(async()=>assert.equal(await p.evaluate('typeof deadline'),'function'));
                await p.evaluate('deadline()'); await check(p,w,n,label);
                const before=await p.evaluate('state()'); await p.evaluate('late()'); await check(p,w,n,label+' late');
                assert.deepEqual(await p.evaluate('state()'),before,label+' late result cannot repaint');
                if(w===1100&&n===4){
                    await p.send('Emulation.setDeviceMetricsOverride',{width:1099,height:900,deviceScaleFactor:1,mobile:false});await check(p,1099,n,label+' resize down');
                    assert.equal((await p.evaluate('state()')).mounts,1,'same-size viewport reuses the partial source');
                    await p.send('Emulation.setDeviceMetricsOverride',{width:1100,height:900,deviceScaleFactor:1,mobile:false});await check(p,1100,n,label+' resize up');
                    assert.equal((await p.evaluate('state()')).mounts,1,'same-size viewport reuses the partial source');
                }
                if(w===390||w===1280&&n===4){
                    const key='Tab';for(const type of ['rawKeyDown','keyUp'])await p.send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:9});
                    assert.equal(await p.evaluate('document.activeElement.className'),'ovfd-glimpse-more',label+' keyboard reaches button');
                    for(const type of ['keyDown','keyUp'])await p.send('Input.dispatchKeyEvent',{type,key:' ',code:'Space',windowsVirtualKeyCode:32});
                    await h.eventually(async()=>assert.equal((await p.evaluate('state()')).open,1,label+' keyboard opens neutral action'));
                    const r=await p.evaluate(`(()=>{const r=document.querySelector('.ovfd-glimpse-more').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
                    await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[r]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.equal((await p.evaluate('state()')).open,2,label+' touch opens neutral action'));
                }
                console.log(label+': row count, original nodes, late reply and action controls');
            }finally{await p.close();await context.dispose();}
        }
    }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
