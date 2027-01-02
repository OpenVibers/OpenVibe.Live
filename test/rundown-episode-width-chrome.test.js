'use strict';
// The actual episode has one set of actions, takes and other episodes, using the right column only on wide screens.
// The actual page renderer, lazy feature scripts and styles, on a loopback fixture with no agent/runtime/network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('required Chrome missing');
    console.log('rundown-episode-width-chrome: skipped (no Chrome)');
    process.exit(0);
}
const pub = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const app = pub('js/app.js');
const helpers = ['esc', 'videoHref'].map(name => {
    const fn = app.match(new RegExp('^function ' + name + '\\([\\s\\S]*?\\n\\}', 'm'));
    assert.ok(fn, 'app.js has ' + name + '()');
    return fn[0];
}).join('\n');
const feature = JSON.parse(pub('features.json')).features.rundown;
const topic = (slug, title) => ({slug, title, kind:'science'});
const topics = [topic('gardens','Gardens'), topic('weather','Weather')];
const user = {username:'sample',display_name:'Sample'};
const take = (id,score,sec,t) => ({id,score,sec,topic:t,user,title:'Take '+id,what:'An invented ordinary topic.',reactions:{},quotes:[],mentions:[],vod_id:51,said_at:'2026-12-30 12:00:00'});
const fixture = {mine:false,stream:{id:41,title:'Sample stream',started_at:'2026-12-30 12:00:00',is_live:false,user},
    episode:{stream_id:41,title:'Sample episode',audience:'public',counted:false,vod_id:51,picture_url:'https://fixture.invalid/episode.svg',chapters:[{sec:60,segment_id:2,title:'Chapter'}],topics,logline:'A day in the garden.',recap:Array(18).fill('A long recap about an ordinary garden topic. The summary stays easy to read and the sidebar remains separate.').join('\n\n'),reactions:{},minutes:30},
    segments:[take(1,1,0,topics[0]),{...take(2,8,60,topics[1]),quotes:[{text:'A different minute.',sec:92}]},take(3,7,120,topics[0]),take(4,6,180,topics[1]),take(5,2,240,topics[0])],
    more:[{stream_id:42,title:'Another episode',audience:'public',chapters:[],topics:[],reactions:{},minutes:30,aired_at:'2026-12-28 12:00:00'}]};
const empty = {...fixture,stream:{...fixture.stream,id:43},episode:{...fixture.episode,stream_id:43,title:'Short episode',vod_id:null,chapters:[],topics:[],recap:fixture.episode.recap,picture_url:null},segments:[],more:[]};
function html(theme) {
    const t = BUILTIN_THEMES.find(x => x.id === theme);
    const style = Object.entries(t.variables).map(([k,v])=>k+':'+v).join(';');
    return `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${t.mode}" data-ov-motion="off"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Episode</title><link rel="icon" href="data:,">
<link rel="stylesheet" href="/css/style.css">${feature.css.map(c=>`<link rel="stylesheet" href="${c}">`).join('')}
<style>:root{${style}}</style><script>${helpers}
const currentUser = null; function handleLinkClick(){return false;} const fixtures = ${JSON.stringify({41:fixture,43:empty})};
window.reads=[]; window.api=async p=>{reads.push(p);const m=/^\\/rundown\\/e\\/(\\d+)$/.exec(p);if(m&&fixtures[m[1]])return fixtures[m[1]];throw Error('unexpected fixture read');};
window.shifts=[];new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput) shifts.push(e.value);}).observe({type:'layout-shift',buffered:true});
</script></head><body><section id="page-rundown" class="page active">${pub('fragments/rundown.html')}</section>
${feature.js.map(j=>`<script src="${j}"></script>`).join('')}
<script>loadRundownPage(['rundown','e','41']).then(()=>document.body.dataset.drawn='1');</script></body></html>`;
}
const files = new Set(['/css/style.css',...feature.css,...feature.js]);
const server=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://fixture');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://fixture.invalid; font-src 'self' data:; connect-src 'none'");
    if(files.has(url.pathname)){const f=url.pathname;res.setHeader('Content-Type',f.endsWith('.css')?'text/css':'text/javascript');if(f.startsWith('/shared/')) {const n=path.basename(f);if(!shared.isBrowserFile(n)){res.statusCode=404;return res.end();}return res.end(fs.readFileSync(shared.path(n)));}return res.end(pub(f.slice(1)));}
    if(url.pathname==='/rundown/e/41'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(html(url.searchParams.get('theme')==='cloud'?'cloud':'vibe'));}
    res.statusCode=404;res.end();
});
function snap(){
    const root=document.querySelector('#rundown-root'), page=root.querySelector('.rd-page'), side=page.querySelector('.rd-ep-side'), actions=page.querySelector('.rd-actions'), recap=page.querySelector('.rd-recap');
    const rect=e=>{if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom};};
    const takes=[...page.querySelectorAll('.rd-take')], more=page.querySelector('.rd-episode');
    const watch=page.querySelector('.rd-actions .rd-watch'), ask=page.querySelector('.rd-actions .ovk-ask');
    const picture=page.querySelector('.rd-ep-pic-big img'), bar=root.querySelector('.rd-bar');
    const hit=e=>{if(!e)return false;const r=e.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('a,button')===e;};
    const quoteStamp=page.querySelector('#rd-take-2 .rd-quote .rd-watch .rd-stamp');
    const inSide=e=>!!(side&&e&&side.contains(e));
    return {title:page.querySelector('h1').textContent,side:rect(side), actions:rect(actions),recap:rect(recap),
        actionsSide:inSide(actions),moreSide:inSide(more),sideTakes:takes.filter(inSide).map(e=>e.id),takes:takes.map(e=>e.id),
        topicCount:side?.querySelectorAll('.rd-ep-topics .rd-chip').length||0,minutes:side?.querySelectorAll('.rd-ep-minute:not([hidden])').length||0,
        more:page.querySelectorAll('.rd-episode').length, watch:rect(watch),ask:rect(ask),picture:rect(picture),pictureLoaded:picture?.naturalWidth||0,bar:rect(bar),watchHit:hit(watch),askHit:hit(ask),quoteStamp:quoteStamp?.getClientRects().length?quoteStamp.textContent:null,watchCount:page.querySelectorAll('.rd-actions .rd-watch').length,askCount:page.querySelectorAll('.rd-actions .ovk-ask').length,
        overflow:document.documentElement.scrollWidth>innerWidth+1,reads:[...reads],cls:shifts.reduce((a,b)=>a+b,0),sticky:side&&getComputedStyle(side).position};
}
// topic-focus: each width hides one copy of a topic link; focus on it goes to the copy still shown, and back again.
async function topicFocus(p,label){
    const at=()=>p.evaluate("(()=>{const a=document.activeElement,side=a.closest('.rd-ep-side');return {href:a.getAttribute('href'),take:a.closest('.rd-take')?.id||null,side:!!side,topics:!!a.closest('.rd-ep-topics'),rects:a.getClientRects().length};})()");
    const resize=async(width,height,wide)=>{await p.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});await h.eventually(async()=>{assert.equal(await p.evaluate('innerWidth+\'x\'+innerHeight'),width+'x'+height);assert.equal((await p.evaluate('('+snap.toString()+')()')).actionsSide,wide);});};
    for(const id of ['rd-take-1','rd-take-3']){
        const chip=`document.querySelector('#${id} .rd-card-top a.rd-chip')`;
        await p.evaluate(chip+'.focus()');assert.deepEqual(await at(),{href:'/rundown/t/gardens',take:id,side:false,topics:false,rects:1},label+' '+id+' focused');
        await resize(1079,901,false);assert.ok(await p.evaluate(chip+'===document.activeElement'),label+' '+id+': 1079 unchanged keeps the same link');
        await resize(1080,900,true);assert.deepEqual(await at(),{href:'/rundown/t/gardens',take:null,side:true,topics:true,rects:1},label+' '+id+': wide hands focus to the shown Gardens link');
        await resize(1079,900,false);assert.ok(await p.evaluate(chip+'===document.activeElement'),label+' '+id+': crossing back returns to the take');assert.equal((await at()).rects,1);
    }
}
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'ov-rd-width-'));const browser=await h.launch({tmpDir,args:localChromeArgs});
 let wrong=0,n=0;
 try{
  for(const width of [390,1079,1080,1081,1280,1920]) for(const theme of ['vibe','cloud']){
   const p=await h.openPage(browser,await browser.newContext(),{width,height:900});const label=`${width} ${theme}`;
   try{
    if(width===390)await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
    p.on('Fetch.requestPaused',({requestId})=>p.send('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'image/svg+xml'}],body:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><rect width="1200" height="630" fill="teal"/></svg>').toString('base64')}).catch(()=>{}));
    await p.send('Fetch.enable',{patterns:[{urlPattern:'https://fixture.invalid/episode.svg',resourceType:'Image'}]});
    await p.goto(base+'/rundown/e/41?theme='+theme,{maxMs:8000});await h.eventually(async()=>assert.equal(await p.evaluate('document.body.dataset.drawn'),'1'));
    await p.evaluate("document.querySelector('.rd-ep-pic-big img').loading='eager'");await h.eventually(async()=>assert.equal(await p.evaluate("document.querySelector('.rd-ep-pic-big img').naturalWidth"),1200));
    await p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    const s=await p.evaluate('('+snap.toString()+')()'); console.log(label,JSON.stringify(s));
    assert.equal(s.takes.length,5);assert.equal(new Set(s.takes).size,5);assert.equal(s.more,1);assert.equal(s.watchCount,1);assert.equal(s.askCount,1);assert.equal(s.overflow,false);assert.equal(s.pictureLoaded,1200);assert.equal(s.quoteStamp,'1:32');assert.ok(s.picture.w<=820&&s.watch.h>=44&&s.ask.h>=44);assert.ok(s.cls<.02,label+' first paint');assert.deepEqual(s.reads,['/rundown/e/41']);
    if(width>=1080){assert.ok(s.actionsSide&&s.moreSide,label+' uses right column');assert.deepEqual(s.sideTakes,['rd-take-2','rd-take-3','rd-take-4']);assert.equal(s.topicCount,2);assert.equal(s.minutes,3);assert.ok(s.side.x>=s.recap.right-1&&s.side.right<=width&&s.side.y<s.recap.y);assert.ok(s.recap.w<=820);assert.ok(s.watch.h>=44&&s.ask.h>=44&&s.watchHit&&s.askHit);assert.ok(s.side.x>s.picture.right&&s.side.y<s.picture.bottom);assert.equal(s.sticky,s.side.h<=900-(s.bar.h+56+16)-16?'sticky':'static');}
    else{assert.equal(s.actionsSide,false);assert.equal(s.moreSide,false);assert.deepEqual(s.takes,['rd-take-1','rd-take-2','rd-take-3','rd-take-4','rd-take-5']);}
    await p.evaluate("document.querySelector('.rd-actions a.rd-watch').focus()");for(const type of ['keyDown','keyUp'])await p.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});assert.ok(await p.evaluate("document.activeElement.matches('.rd-actions .ovk-ask')"));
    // Never activate a watch or agent control. The alternate route shares the same renderer, with no previous cards.
    await p.evaluate("stopRundownPage();loadRundownPage(['rundown','e','43'])");let q=await p.evaluate('('+snap.toString()+')()');assert.equal(q.title,'Short episode');assert.deepEqual(q.takes,[]);assert.equal(q.more,0);assert.equal(q.askCount,1);assert.equal(q.watchCount,0);if(width>=1080){await h.eventually(async()=>assert.equal((await p.evaluate('('+snap.toString()+')()')).sticky,'sticky'));await p.evaluate('window.scrollTo(0,500)');await p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');const stuck=await p.evaluate('('+snap.toString()+')()');assert.ok(stuck.side.y>=stuck.bar.bottom+15&&stuck.side.y<stuck.bar.bottom+18,'sticky side stays below the actual bar');await p.evaluate('window.scrollTo(0,0)');}
    await p.evaluate("stopRundownPage();loadRundownPage(['rundown','e','41'])");q=await p.evaluate('('+snap.toString()+')()');assert.equal(q.takes.length,5);assert.equal(q.askCount,1);assert.equal(q.overflow,false);assert.deepEqual(q.reads,['/rundown/e/41','/rundown/e/43','/rundown/e/41']);
    if(width===1079)await topicFocus(p,label);
    if(width===1080){await p.send('Emulation.setDeviceMetricsOverride',{width:1079,height:900,deviceScaleFactor:1,mobile:false});await h.eventually(async()=>assert.equal((await p.evaluate('('+snap.toString()+')()')).actionsSide,false));await p.send('Emulation.setDeviceMetricsOverride',{width:1081,height:900,deviceScaleFactor:1,mobile:false});await h.eventually(async()=>assert.equal((await p.evaluate('('+snap.toString()+')()')).actionsSide,true));}
    n++;
   }catch(e){wrong++;console.error('FAIL',label,e.message);}finally{await p.close();}
  }
  console.log(`${n}/12 cells passed (${wrong} failed)`);if(wrong)process.exitCode=1;
 }finally{await browser.close().catch(()=>{});server.close();fs.rmSync(tmpDir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exit(1);});
