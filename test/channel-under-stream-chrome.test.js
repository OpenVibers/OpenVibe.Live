'use strict';
// Render the real under-stream fragment and styles with synthetic already-fetched channel answers.
// No production pages, accounts, video, microphone, or provider calls. The fixture stubs only
// app-wide helpers, profile previews and the pre-existing channel data requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const h = require('openvibe-shared/browser-harness');
const { localChromeArgs, afterPaint } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1') { console.log('channel-under-stream-chrome: explicitly skipped'); process.exit(0); }
assert.ok(h.findChrome(), 'Chrome required for the under-stream fixture (or explicitly set OV_SKIP_BROWSER=1)');
const root = path.join(__dirname,'..');
const before = process.env.OV_UNDER_BEFORE;
const captureOnly = process.env.OV_UNDER_CAPTURE_ONLY === '1';
const shots = process.env.OV_UNDER_SHOTS;
const read = file => before ? execFileSync('git',['show',before + ':' + file],{cwd:root,encoding:'utf8',maxBuffer:8*1024*1024}) : fs.readFileSync(path.join(root,file),'utf8');
const fullFragment=read('public/fragments/channel.html');
const start=fullFragment.indexOf('<div class="channel-below-fold">');
const end=fullFragment.indexOf('</section>',fullFragment.indexOf('id="ch-panel-about"',start))+'</section>'.length;
const fragment=fullFragment.slice(start,end)+'</div></div>';
const shared=path.dirname(require.resolve('openvibe-shared/package.json'));
const app=read('public/js/app.js');
// Reuse the exact pure helpers for view counts, badges and owner-only visibility. No unrelated application startup.
const extract=(name,next)=>app.slice(app.indexOf('function '+name+'('),app.indexOf('\nfunction '+next+'(',app.indexOf('function '+name+'(')));
const helpers=[extract('_cardAiHTML','toggleCardAi'),extract('ovViewsBadge','cardViews'),extract('cardViews','ovViewsOptedOut'),extract('_isContentAdmin','_selSetContext'),extract('_selSetContext','_currentUserIsOwner'),extract('_currentUserIsOwner','_selCount'),extract('_selSyncAllBtns','_selRenderBar')].join('\n');
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fixture=(kind,live,owner,theme,narrow)=>{
 const rich=kind==='rich', ordinary=kind==='ordinary', total=rich?8:ordinary?2:0;
 const date='2026-12-18T21:00:00Z';
 const media=(n,prefix)=>Array.from({length:n},(_,i)=>({id:i+1+(prefix==='AI'?100:0),title:prefix+' '+(i+1)+(i===2?' — a long title that wraps on a narrow screen':''),thumbnail_url:'/image.svg?i='+i,duration_seconds:95+i*12,created_at:date,counts:{views:i===0?0:24+i*12},is_public:true,visibility:'public',clip_creator_display_name:'A viewer',ai_overview_short:i%2?'A quiet highlight from the session.':''}));
 const vods=media(total,'Recording'), clips=media(rich?12:total,'Clip'), ai=media(rich?4:0,'AI');
 const taken=media(rich?3:ordinary?1:0,'Taken');
 const social=[
   {kind:'kick',name:'Kick',handle:'fixture',url:'https://example.invalid/kick',icon:'fa-solid fa-k',color:'#53fc18'},
   {kind:'twitch',name:'Twitch',handle:'fixture',url:'https://example.invalid/twitch',icon:'fa-solid fa-tv',color:'#9146ff'},
   {kind:'kick',name:'Kick',handle:'fixture',url:'https://example.invalid/kick',icon:'fa-solid fa-k',color:'#53fc18'},
   {kind:'openvibe',name:'OpenVibe',handle:'fixture',url:'https://example.invalid/profile',icon:'fa-solid fa-user',color:'#3b82f6'}
 ];
 const channel={username:'fixture',display_name:rich?'River & Friends':ordinary?'Little Studio':'New Channel',bio:rich?'We build useful things, talk about art, and try different games. Come say hello!':ordinary?'Sometimes I stream games.':'',panels:rich?[{type:'info',title:'The studio',body:'A place to make and share things.',width:'full'},{type:'info',title:'Small one',body:'First.',width:'sm'},{type:'info',title:'Small two',body:'Second.',width:'sm'}]:[],social_links:rich?social:ordinary?[social[0]]:[],follower_count:rich?243:ordinary?8:0,created_at:'2026-01-01',viewer_can_edit_about:owner,avatar_url:total?'/face.svg':null,category:rich?'Creative':ordinary?'Games':null,total_duration_seconds:rich?126000:undefined};
 const streams=live?[{id:999,is_live:true,title:'Making a table',started_at:date}]:[];
 const extraClips=rich?media(3,'Next clip').map((x,i)=>({...x,id:1000+i})):[];
 const data={channel,streams,vods,vodTotal:vods.length,clipsOfTotal:clips.length+extraClips.length,aiClipsTotal:ai.length,clipsTakenTotal:taken.length,pasteTotal:total?2:0,aiEventTotal:0,last_session:total?{title:'A little project',ended_at:date,duration_seconds:5100}:null};
 const pastes=Array.from({length:total?2:0},(_,i)=>({slug:'fixture-'+i,title:'A note '+i,created_at:date,type:'text',content:'A fictional paste',views:5,visibility:'public'}));
 return {rich,ordinary,owner,theme,narrow,live,channel,data,vods,clips,extraClips,ai,taken,pastes};
};
function page(f) {
 const vars=f.theme==='light'?'--bg-primary:#f8fafc;--bg-secondary:#e7edf5;--bg-card:#fff;--bg-hover:#dce7f3;--border:#a4b4c7;--text-primary:#132033;--text-secondary:#384b64;--text-muted:#4b6077;--accent:#145cba;color-scheme:light':f.theme==='black'?'--bg-primary:#000;--bg-secondary:#101010;--bg-card:#141414;--border:#444;--text-primary:#f4f4f4;--text-secondary:#d1d1d1;--text-muted:#aaa;--accent:#b4a3ff;color-scheme:dark':f.theme==='custom'?'--bg-primary:#16231f;--bg-secondary:#23352a;--bg-card:#253c33;--border:#647b65;--text-primary:#eff8e9;--text-secondary:#c0dbc2;--text-muted:#abc0ab;--accent:#96dc8e;color-scheme:dark':'color-scheme:dark';
 return `<!doctype html><html data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/ov-glyphs-fa.css"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/channel.css">
 <style>:root{${vars}}body{margin:0;font:16px system-ui;background:var(--bg-primary);color:var(--text-primary)}#page-channel.active{display:block!important;min-height:0!important}.fixture-frame{display:grid;grid-template-columns:minmax(0,1fr) ${f.narrow?'330px':'0px'};gap:0;width:100%;min-width:0}.fixture-content{min-width:0}.fixture-player{height:90px;background:var(--bg-secondary);padding:16px;margin:0 0 8px}.fixture-chat{border-left:1px solid var(--border);padding:12px;overflow:hidden;color:var(--text-secondary)}.fixture-chat:empty{display:none}@media(max-width:900px){.fixture-frame{grid-template-columns:minmax(0,1fr)}.fixture-chat{display:none}}.fixture-content>.channel-below-fold>.container{max-width:none;width:auto;margin:0;padding:0 18px}.fixture-content>.channel-below-fold{display:block!important}.fixture-frame .container{min-width:0}.fixture-player b{font-size:1.1rem}</style></head>
 <body><div id="page-channel" class="page active ch-ready chat-collapsed ${f.live?'ch-is-live':''}"><div class="fixture-frame"><div class="fixture-content"><div class="fixture-player"><b>${esc(f.channel.display_name)}</b> · ${f.live?'On air':'Offline'}<p>Fictional channel, no playing media</p></div>${fragment}</div><aside class="fixture-chat">${f.narrow?'Chat column (fixture)':''}</aside></div></div>
 <script>const F=${JSON.stringify(f)};var currentUser=F.owner?{username:'fixture'}:null,currentChannelUsername='fixture';let currentStreamId=null;
 window._sel={vod:new Set(),clip:new Set(),paste:new Set()};window._selCtx={enabled:false};function _selRenderBar(){}
 const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const ovNumber=n=>Number(n).toLocaleString('en-US'), formatDuration=n=>Math.floor(Number(n||0)/60)+':'+String(Math.round(Number(n||0)%60)).padStart(2,'0'), formatDateTime=s=>String(s||'').slice(0,10), timeAgo=s=>'recently';
 const videoHref=(k,id)=>'/fictional/'+k+'/'+id, handleLinkClick=()=>false, ovViewAttr=()=>'', audioChip=()=>'', protocolBadge=()=>'', thumbImg=(u,g,alt)=>'<img src="'+esc(u||'/image.svg')+'" alt="'+esc(alt||'')+'" loading="lazy">', _linkify=x=>x;
 function renderVodsPagination(){} function navigate(){} function showModal(){} function toast(){} function pasteHref(s){return '/fictional/paste/'+s;} function pasteViewAttr(){return '';}
 const network=[]; const realFetch=window.fetch.bind(window); window.fetch=async u=>{const url=new URL(u,location.href);if(url.origin!==location.origin) throw Error('fixture refuses outside request'); if(url.pathname.startsWith('/api/social/preview/')){network.push(url.pathname);return {ok:true,json:async()=>{const i=Number(url.pathname.split('/').pop());return i===3?{chips:['58 items','since 2026'],tiles:Array.from({length:24},(_,j)=>({name:'Item '+j,rarity:['common','rare','epic','legendary'][j%4],kind:'Badge',emoji:['✧','◇','♜','✦'][j%4]})),more:{count:34,url:'https://example.invalid/collection'}}:i===0?{subtitle:'0 followers',items:[]}:{subtitle:'321 followers',items:[]}}}};return realFetch(u)};
 const api=async url=>{network.push(url);if(window.fixtureApi)return window.fixtureApi(url);if(url.includes('clipsOfOffset=12'))return {clipsOfStreams:F.extraClips,clipsOfTotal:F.data.clipsOfTotal,clipsOfOffset:12,clipsOfLimit:12};if(url.includes('clips-taken?'))return {clips:F.taken,total:F.taken.length,facets:[],offset:0};if(url.includes('/pastes/'))return {pastes:F.pastes,total:F.pastes.length,canManage:F.owner};if(url.includes('/vods/stream/')) return F.live?{vod:{id:9999,title:'Current recording',duration_seconds:3600,thumbnail_url:'/image.svg'}}:null;return {}};
 </script><script src="/helpers.js"></script><script src="/ov-glyphs.js"></script><script src="/socials.js"></script><script src="/app-channel.js"></script><script>
 (async()=>{_aboutRecent={username:'fixture',vods:_groupAboutVods(F.vods),clips:F.clips}; _renderChannelAbout(F.channel,F.data);
 _resetChannelTabs(F.channel);_applyChannelTabMeta(F.data);
 _chTabLoaded={analytics:true,pastes:true,agents:true,aiTimeline:true};
 await renderChannelVodsSection('fixture',F.data.streams,F.vods,{total:F.vods.length,limit:12});
 renderChannelClipsOfSection('fixture',F.clips,{total:F.data.clipsOfTotal,limit:12});
 renderChannelAiClipsSection('fixture',F.ai,{total:F.ai.length,limit:12});
 if(typeof setChannelClipMode!=='function')renderChannelClipsSection('fixture',F.taken,{total:F.taken.length,limit:12});
 if(F.pastes.length) await loadChannelPastes('fixture');
 window.fixtureReady=true;
 })().catch(e=>{window.fixtureError=e.stack||String(e);console.error(e);});
 </script></body></html>`;
}
const files={'/style.css':read('public/css/style.css'),'/channel.css':read('public/css/features/channel.css'),'/app-channel.js':read('public/js/app-channel.js'),'/socials.js':read('public/js/channel-socials.js'),'/helpers.js':helpers};
const server=http.createServer((req,res)=>{
 const url=new URL(req.url,'http://localhost');
 if(/^\/(?:kit\.css|ov-glyphs(?:-fa)?\.(?:css|js)|ov-glyphs(?:-thin|-light|-bold|-solid)?\.woff2)$/.test(url.pathname)){const f=path.join(shared,url.pathname.slice(1));res.writeHead(200,{'content-type':f.endsWith('.woff2')?'font/woff2':f.endsWith('.css')?'text/css':'application/javascript'});return res.end(fs.readFileSync(f));}
 if(url.pathname==='/face.svg'){res.writeHead(200,{'content-type':'image/svg+xml'});return res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#6d93a4"/><circle cx="50" cy="37" r="22" fill="#f5e0c2"/><ellipse cx="50" cy="100" rx="44" ry="37" fill="#243f5f"/></svg>');}
 if(url.pathname==='/image.svg'){res.writeHead(200,{'content-type':'image/svg+xml'});return res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><defs><linearGradient id="g"><stop stop-color="#446b84"/><stop offset="1" stop-color="#927daf"/></linearGradient></defs><path fill="url(#g)" d="M0 0h320v180H0z"/><path fill="#e6edf7" d="m139 65 47 25-47 25z"/></svg>');}
 if(Object.hasOwn(files,url.pathname)){res.writeHead(200,{'content-type':url.pathname.endsWith('.css')?'text/css':'application/javascript'});return res.end(files[url.pathname]);}
 res.writeHead(200,{'content-type':'text/html'});res.end(page(fixture(url.searchParams.get('kind')||'rich',url.searchParams.has('live'),url.searchParams.has('owner'),url.searchParams.get('theme')||'dark',url.searchParams.has('narrow'))));
});
const wait=async(p,expr)=>h.eventually(async()=>assert.ok(await p.evaluate(expr),await p.evaluate('window.fixtureError||"not ready"')),{timeout:6500});
async function shot(p,name){if(!shots)return;fs.mkdirSync(shots,{recursive:true});const image=await p.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});fs.writeFileSync(path.join(shots,name+'.png'),Buffer.from(image.data,'base64'));}
// Run in a mounted fixture, using the real renderers, sentinels, buttons, and requests.
async function railRecoveryByKind() {
 const settle=()=>new Promise(ok=>setTimeout(ok,0));
 const rows=Array.from({length:15},(_,i)=>({...F.clips[0],id:800+i,slug:'row-'+i,title:'Row '+i}));
 const grids={videos:'ch-vods-grid',clips:'ch-clips-grid',clipsOf:'ch-clips-of-grid',taken:'ch-clips-grid',pastes:'ch-pastes-grid'};
 const facts={};
 window.IntersectionObserver=undefined;
 for(const [kind,id] of Object.entries(grids)) {
  const grid=document.getElementById(id), cards=()=>[...grid.querySelectorAll('.stream-card,.ch-paste-card')];
  const offsets=[]; let fail=true;
  window.fixtureApi=async raw=>{
   const url=new URL(raw,location.href), q=url.searchParams;
   if(kind==='videos' && url.pathname.includes('/pastes/'))return {pastes:[],total:0};
   const key={videos:'vodOffset',clips:'clipOffset',clipsOf:'clipsOfOffset',taken:'offset',pastes:'offset'}[kind];
   if(!q.has(key))throw Error('unexpected rail request: '+raw);
   const offset=Number(q.get(key)); offsets.push(offset);
   if(offset===12 && fail)throw Error('temporary fixture failure');
   const items=rows.slice(offset,offset+12);
   return {videos:{vods:items,vodTotal:15,vodOffset:offset},clips:{clips:items,clipTotal:15,clipOffset:offset},
    clipsOf:{clipsOfStreams:items,clipsOfTotal:15},taken:{clips:items,total:15,offset},pastes:{pastes:items,total:15}}[kind];
  };
  const meta={total:15,limit:12,offset:0};
  if(kind==='videos')await renderChannelVodsSection('fixture',[],rows.slice(0,12),meta);
  if(kind==='clips')renderChannelClipsSection('fixture',rows.slice(0,12),meta);
  if(kind==='clipsOf')renderChannelClipsOfSection('fixture',rows.slice(0,12),meta);
  if(kind==='taken')await loadClipsTaken('fixture',{reset:true});
  if(kind==='pastes')await loadChannelPastes('fixture');
  const original=cards();
  grid.querySelector('.ch-rail-manual button')?.click();await settle();
  const retry=grid.querySelector('.ch-rail-manual button'), retained=cards();
  fail=false;retry?.click();await settle();
  const recovered=cards();
  facts[kind]={initial:original.length,retained:retained.length,
   same:original.every((card,i)=>card===retained[i]),retry:retry?.textContent==='Try loading more again',
   offsets:offsets.filter(n=>n===12),titles:recovered.map(c=>c.querySelector('.stream-card-title,.ch-paste-title')?.textContent.trim())};
 }
 clearInterval(_channelPastesTimer);
 return facts;
}
async function clipsOfRevisit() {
 window.IntersectionObserver=undefined;
 const grid=document.getElementById('ch-clips-of-grid');
 const first=(who)=>{currentChannelUsername=who;renderChannelClipsOfSection(who,F.clips,{total:15,limit:12,offset:0});};
 const ids=()=>[...grid.querySelectorAll('.stream-card')].map(e=>e.getAttribute('href'));
 let calls=0,late;
 const answer=(id)=>({clipsOfTotal:15,clipsOfStreams:F.extraClips.map((r,i)=>({...r,id:id+i}))});
 window.fixtureApi=async()=>{calls++;return answer(1000);};
 first('fixture');await setChannelClipsOfPage(2);const original=ids().length;
 first('other');first('fixture');await setChannelClipsOfPage(2);const revisit=ids().length;
 first('other');first('fixture');
 window.fixtureApi=()=>{calls++;return new Promise(ok=>{late=ok;});};
 const pending=setChannelClipsOfPage(2);
 first('other');first('fixture');
 window.fixtureApi=async()=>{calls++;return answer(2000);};
 await setChannelClipsOfPage(2);const fresh=ids();late?.(answer(3000));await pending;
 return {calls,original,revisit,fresh:fresh.slice(12),final:ids().slice(12)};
}
function balancedBioDestination() {
 const host=document.createElement('div');
 const raw='See (https://example.invalid/Foo_(one_(two))). Also https://example.invalid/page). Third https://example.invalid/a)b_(c).';
 _chLinkText(host,raw);
 return {urls:[...host.querySelectorAll('a')].map(a=>a.href), unchanged:host.textContent===raw};
}
// The Manage menu gates the selection checkboxes in each section (a class the menu's toggle writes, no :has()).
async function manageMenuGatesChecks(owner) {
 await loadClipsTaken('fixture',{reset:true});setChannelClipMode('taken',false);clearInterval(_channelPastesTimer);
 const facts={};
 for(const id of ['ch-panel-videos','ch-panel-clips-taken','ch-panel-pastes']){
  // One section shows at a time: its tab first.
  if(id==='ch-panel-clips-taken'){switchChannelTab('clips');setChannelClipMode('taken',false);}else switchChannelTab(id.replace('ch-panel-',''));
  const s=document.getElementById(id), menu=s.querySelector('.ch-owner-tools');
  const shown=()=>[...s.querySelectorAll('.sel-card-check')].filter(e=>e.getClientRects().length).length;
  const toggled=()=>new Promise(ok=>menu.addEventListener('toggle',ok,{once:true}));
  const boxes=s.querySelectorAll('.sel-card-check').length, closed=shown();
  let t=toggled();if(owner)menu.querySelector('summary').click();else menu.open=true;await t;const open=shown();
  t=toggled();if(owner)menu.querySelector('summary').click();else menu.open=false;await t;const shut=shown();
  facts[id]={boxes:boxes>0,menu:getComputedStyle(menu).display!=='none',closed,open:open===boxes,shut};
 }
 return facts;
}
(async()=>{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ov-under-stream-')); const browser=await h.launch({tmpDir:tmp,args:localChromeArgs});
 try {
  const base='http://127.0.0.1:'+server.address().port;
  const modes=shots?['rich','ordinary','empty']:['rich','empty'];
  for(const width of [390,768,1280,1900]) for(const kind of modes) for(const live of shots?[false,true]:[false]){
   const p=await h.openPage(browser,await browser.newContext(),{width,height:950});
   const label=[width,kind,live?'live':'off'].join('-');
   try{
    await p.goto(base+'/?kind='+kind+(live?'&live':'')+(width>=1280?'&narrow':''),{maxMs:6000});
    await wait(p,'window.fixtureReady===true');
    await afterPaint(p);
    if(kind!=='empty') await wait(p,'document.querySelector("#ch-about-socials") && !document.querySelector("#ch-about-socials").hidden');
    await shot(p,label+'-about');
    const facts=await p.evaluate(`(()=>{const q=s=>document.querySelector(s),r=e=>e?.getBoundingClientRect(),c=q('.ch-person-card'),m=q('.ch-person-main'),g=q('#ch-clips-of-grid');return {person:!!c,columns:c&&m?[r(c).top,r(m).top,r(c).width,r(m).width]:null,overflow:document.documentElement.scrollWidth-innerWidth,links:document.querySelectorAll('.ch-elsewhere-link').length,tiles:document.querySelectorAll('.ch-collection-strip .ch-social-tile').length,owners:[...document.querySelectorAll('.ch-owner-tools,.sel-all-btn,.sel-card-check')].filter(e=>!!e.getClientRects().length).length,grid:g?getComputedStyle(g).gridAutoFlow:null,tabTaken:!!q('#ch-tabs [data-tab=clips-taken]'),tabs:[...document.querySelectorAll('#ch-tabs .ch-tab')].filter(b=>b.getClientRects().length).map(b=>b.dataset.tab),buttons:[...document.querySelectorAll('.ch-tab,.ch-elsewhere-link,.ch-person-card button,.ch-collection-all')].filter(b=>b.getClientRects().length).map(b=>r(b).height)};})()`);
    console.log(label,JSON.stringify(facts));
    if(!captureOnly&&!before){
      // Words stay inside their button (Sort and filter ran out of a 44 px square), and the name, the badge and the handle do not touch.
      const spill=await p.evaluate(`[...document.querySelectorAll('.ch-ib')].filter(e=>e.offsetWidth&&(e.scrollHeight>e.clientHeight+1||e.scrollWidth>e.clientWidth+1)).map(e=>e.textContent.trim())`);
      assert.deepEqual(spill,[],label+' words inside their buttons');
      const near=await p.evaluate(`(()=>{const r=[...document.querySelectorAll('.ch-person-identity > *')].filter(e=>e.offsetWidth).map(e=>e.getBoundingClientRect());return r.some((a,i)=>r.some((b,j)=>j>i&&a.right>b.left-3&&b.right>a.left-3&&a.bottom>b.top+2&&b.bottom>a.top+2))})()`);
      assert.equal(near,false,label+' name and handle apart');
      if(kind==='rich'){
        // Two small panels share a row while the column is wide, and stand one under the other, full width, at 640 px and less.
        const panels=async()=>p.evaluate(`(()=>{const g=document.querySelector('.ch-about-panels'),w=g.getBoundingClientRect().width,r=[...g.querySelectorAll('.ch-panel-w-sm')].map(e=>e.getBoundingClientRect());return{n:r.length,share:r.map(x=>Math.round(x.width/w*100)),row:Math.abs(r[0].top-r[1].top)<2,over:g.scrollWidth-g.clientWidth,room:document.querySelector('.channel-below-fold > .container').getBoundingClientRect().width}})()`);
        const check=(m,at)=>{assert.equal(m.n,2,at);assert.ok(m.over<=1,at+' panels inside their column');assert.equal(m.row,m.room>640,at+' '+JSON.stringify(m));assert.ok(m.share.every(n=>m.room>640?n>=45&&n<=50:n>=99),at+' '+JSON.stringify(m));};
        check(await panels(),label);
        if(width===768){
          await p.evaluate("document.querySelector('.channel-below-fold > .container').style.width='600px'");await afterPaint(p);
          const m=await panels();assert.ok(m.room<=640,label+' narrowed');check(m,label+' at 600');
          await p.evaluate("document.querySelector('.channel-below-fold > .container').style.width=''");await afterPaint(p);
        }
      }
    }
    if(!captureOnly){assert.ok(facts.person,label+' person card');assert.ok(facts.overflow<=1,label+' page no horizontal overflow');assert.equal(facts.owners,0,label+' no visitor management');assert.equal(facts.tabTaken,false);assert.ok(facts.buttons.every(n=>n>=43.99));if(kind==='rich'){assert.equal(facts.links,2);assert.equal(facts.tiles,12);assert.ok(await p.evaluate(`(()=>{const strip=document.querySelector('.ch-collection-strip'),link=document.querySelector('.ch-collection-all'),r=strip.getBoundingClientRect(),a=link.getBoundingClientRect();return link.textContent==='58 items' && link.scrollWidth<=link.clientWidth+1 && a.left-r.right<16 && [...strip.children].every(t=>t.title&&t.getAttribute('aria-label')) && !document.querySelector('.ch-elsewhere-count:not([hidden])')?.textContent.includes('0 followers');})()`),'adjacent whole-shelf link, real count, named items, no 0 metric');}if(width===390)assert.ok(facts.columns[0]<facts.columns[1],'person first on phone');else if(width>=1280)assert.ok(Math.abs(facts.columns[0]-facts.columns[1])<2&&facts.columns[2]>=facts.columns[3]*.42,'two useful columns');if(kind==='empty')assert.ok(facts.tabs.includes('videos')===live&&!facts.tabs.includes('clips')&&!facts.tabs.includes('pastes'),'empty visitor omits empty tabs');}
    if(kind==='rich'){
      await p.evaluate("switchChannelTab('clips',document.querySelector('[data-tab=clips]'),true)");await afterPaint(p);await shot(p,label+'-clips');
      const grid=await p.evaluate(`(()=>{const g=document.querySelector('#ch-clips-of-grid'), b=g.getBoundingClientRect(), cards=[...g.querySelectorAll('.stream-card')].map(e=>e.getBoundingClientRect());return {flow:getComputedStyle(g).gridAutoFlow,width:b.width,scroll:g.scrollWidth,client:g.clientWidth,rows:new Set(cards.map(x=>Math.round(x.top))).size,sizes:cards.map(x=>x.width),fit:cards.every(x=>x.left>=b.left-1&&x.right<=b.right+1),views:!!g.querySelector('.stream-card-viewers'),duration:!!g.querySelector('.stream-card-duration')};})()`);
      if(!captureOnly){assert.ok(grid.views&&grid.duration,label+' common metric corners');assert.ok(await p.evaluate(`(()=>{const select=document.querySelector('#ch-clip-kind'),b=select.getBoundingClientRect(),r=select.parentElement.getBoundingClientRect();return b.width>=120 && b.height>=44 && b.left>=r.left && b.right<=r.right+1;})()`),'clip filter label fits its control');assert.ok(grid.flow==='row'&&grid.fit&&grid.rows>=2,label+' the cards run down the page '+JSON.stringify(grid));if(width>=768)assert.ok(grid.sizes.every(n=>n>=300),label+' big pictures '+JSON.stringify(grid));else assert.ok(grid.sizes.every(n=>Math.abs(n-grid.width)<=1),'a phone shows one card a row, its whole width '+JSON.stringify(grid));
       await p.evaluate("setChannelClipMode('taken')");await wait(p,"document.querySelectorAll('#ch-clips-grid .stream-card').length===3");assert.equal(await p.evaluate("document.querySelector('#ch-clips-from').hidden"),true);assert.equal(await p.evaluate("document.querySelector('#ch-panel-clips-taken').hidden"),false); await p.evaluate("setChannelClipMode('of')"); if(width===1280){await p.evaluate("document.querySelector('#ch-clips-of-grid .ch-rail-skeleton')?.scrollIntoView({block:'center'})");await wait(p,"document.querySelectorAll('#ch-clips-of-grid .stream-card').length===15");assert.equal(await p.evaluate("network.filter(u=>u.includes('clipsOfOffset=12')).length"),1,'one paging request, 15 cards');}
       await p.evaluate("document.querySelector('#ch-tabs [data-tab=clips]').focus()");await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight'});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowRight',code:'ArrowRight'});assert.ok(await p.evaluate("document.activeElement.matches('#ch-tabs .ch-tab') && document.activeElement.dataset.tab!=='clips'"),'keyboard retains focus within tabs');}
    }
   } finally { await p.close(); }
  }
  if(!captureOnly){
   const p=await h.openPage(browser,await browser.newContext(),{width:1280,height:950});
   try {
    await p.goto(base+'/?kind=rich',{maxMs:6000});await wait(p,'window.fixtureReady===true');
    const facts=await p.evaluate(`(async()=>{
     const real=window.IntersectionObserver, grid=document.querySelector('#ch-ai-clips-grid'), button=()=>grid.querySelector('.ch-rail-manual button'), size=()=>grid.querySelectorAll('.stream-card').length;
     window.IntersectionObserver=undefined;
     const rows=Array.from({length:25},(_,i)=>({...F.ai[0],id:400+i,title:'Moment '+i}));
     const initial=()=>renderChannelAiClipsSection('fixture',rows.slice(0,12),{total:25,limit:12});
     const response=(offset)=>({aiClips:rows.slice(offset,offset+12),aiClipsTotal:25});
     const settle=()=>new Promise(r=>setTimeout(r,0)); let calls=0,fail=true;
     window.fixtureApi=async url=>{calls++;if(fail)throw Error('fixture unavailable');return response(Number(new URL(url,location.href).searchParams.get('aiClipsOffset')));};
     initial();const first=size(),manual=button()?.textContent;button()?.click();await settle();const retry=button()?.textContent, retained=size();
     fail=false;button()?.click();await settle();const second=size();button()?.click();await settle();const third=size(),ended=!button();
     let finish;initial();window.fixtureApi=()=>new Promise(ok=>{finish=ok;});const pending=setChannelAiClipsPage(2);
     currentChannelUsername='other';renderChannelAiClipsSection('other',[],{total:0});
     currentChannelUsername='fixture';initial();finish(response(12));await pending;const revisited=size();
     window.fixtureApi=async()=>response(12);button()?.click();await settle();const after=size();
     const bio=document.createElement('div');_chLinkText(bio,'See https://example.invalid/page.');const cleaned=[bio.querySelector('a')?.href,bio.textContent];
     currentChannelUsername='FiXtUrE';currentUser={username:'viewer'};window.fixtureApi=async()=>({following:false,count:7});
     await toggleChannelFollow('fixture','fixture-subject');const follower=document.querySelector('#ch-person-followers')?.textContent;
     window.IntersectionObserver=real;delete window.fixtureApi;
     return {first,manual,retry,retained,second,third,ended,calls,revisited,after,cleaned,follower};
    })()`);
    assert.deepEqual(facts,{first:12,manual:'Load more',retry:'Try loading more again',retained:12,second:24,third:25,ended:true,calls:3,revisited:12,after:24,cleaned:['https://example.invalid/page','See https://example.invalid/page.'],follower:'7 followers'});
   }finally{await p.close();}
  }
  if(!captureOnly){
   const p=await h.openPage(browser,await browser.newContext(),{width:1280,height:950});
   try{
    await p.goto(base+'/?kind=rich',{maxMs:6000});await wait(p,'window.fixtureReady===true');
    const recovery=await p.evaluate('('+railRecoveryByKind.toString()+')()');
    const visit=await p.evaluate('('+clipsOfRevisit.toString()+')()');
    const links=await p.evaluate('('+balancedBioDestination.toString()+')()');
    const expectedTitles=Array.from({length:15},(_,i)=>'Row '+i);
    for(const [kind,result] of Object.entries(recovery))assert.deepEqual(result,{initial:12,retained:12,same:true,retry:true,offsets:[12,12],titles:expectedTitles},'rail-recovery-by-kind: '+kind);
    const tail=[2000,2001,2002].map(n=>'/fictional/clip/'+n);
    assert.deepEqual(visit,{calls:4,original:15,revisit:15,fresh:tail,final:tail},'clips-of-revisit');
    assert.deepEqual(links,{urls:['https://example.invalid/Foo_(one_(two))','https://example.invalid/page','https://example.invalid/a)b_(c)'],unchanged:true},'balanced-bio-destination');
   }finally{await p.close();}
  }
  if(!captureOnly)for(const theme of ['light','black','custom']){
   const p=await h.openPage(browser,await browser.newContext(),{width:1280,height:950});try{await p.goto(base+'/?kind=rich&owner&theme='+theme,{maxMs:6000});await wait(p,'window.fixtureReady===true');await afterPaint(p);await shot(p,'1280-owner-'+theme);assert.ok(await p.evaluate("!!document.querySelector('#ch-tab-about-edit') && !document.querySelector('#ch-btn-follow-about') && [...document.querySelectorAll('.ch-owner-tools')].some(b=>getComputedStyle(b).display!=='none')"),'owner edit/manage, never follow self');}finally{await p.close();}
  }
  if(!captureOnly)for(const owner of [true,false]){
   const p=await h.openPage(browser,await browser.newContext(),{width:1280,height:950});
   try{
    await p.goto(base+'/?kind=rich'+(owner?'&owner':''),{maxMs:6000});await wait(p,'window.fixtureReady===true');await afterPaint(p);
    const facts=await p.evaluate('('+manageMenuGatesChecks.toString()+')('+owner+')');
    const want={boxes:owner,menu:owner,closed:0,open:true,shut:0};
    assert.deepEqual(facts,{'ch-panel-videos':want,'ch-panel-clips-taken':want,'ch-panel-pastes':want},'manage-menu-gates-checks: '+(owner?'owner':'visitor'));
   }finally{await p.close();}
  }
  if(!captureOnly)for(const zoom of [.8,1.25]){
   const p=await h.openPage(browser,await browser.newContext(),{width:1716,height:1000});try{await p.goto(base+'/?kind=rich&narrow',{maxMs:6000});await wait(p,'window.fixtureReady===true');await p.evaluate(`document.documentElement.style.zoom='${zoom}'; switchChannelTab('clips',document.querySelector('[data-tab=clips]'),true)`);await afterPaint(p);await shot(p,'1716-chat-zoom-'+zoom);const info=await p.evaluate(`(()=>{const g=document.querySelector('#ch-clips-of-grid'),r=g.getBoundingClientRect(),cards=[...g.querySelectorAll('.stream-card')].map(e=>e.getBoundingClientRect());return {flow:getComputedStyle(g).gridAutoFlow,fit:cards.every(x=>x.left>=r.left-1&&x.right<=r.right+1),w:cards.map(x=>x.width/${zoom}),overflow:document.documentElement.scrollWidth-innerWidth};})()`);assert.ok(info.flow==='row'&&info.fit&&info.w.every(n=>n>=300),'chat width at '+zoom+' '+JSON.stringify(info));}finally{await p.close();}
  }
  console.log('channel-under-stream-chrome: actual channel body, local fixture, adaptive layouts and controls');
 }finally{await browser.close();server.close();fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
