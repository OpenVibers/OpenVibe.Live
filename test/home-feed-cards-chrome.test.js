'use strict';
// Actual Live section, loader and pinned Shared cards; all transport and images are synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { localChromeArgs } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('home-feed-cards-chrome: required Chrome missing');
    console.log('home-feed-cards-chrome: skipped (no Chrome)'); process.exit(0);
}
const root = path.join(__dirname, '../public');
const read = f => fs.readFileSync(path.join(root,f));
const registry = JSON.parse(read('features.json'));
const feed = '/shared/ov-home.js';
const rev = createHash('sha256').update(fs.readFileSync(shared.path('ov-home.js'))).digest('hex').slice(0,12);
const section = String(read('fragments/home.html')).match(/<section class="home-feed-glimpse" id="home-feed-glimpse"[\s\S]*?<\/section>/)[0];
const noon = Date.UTC(2026,11,26,12);
function item(site,id,age,title,text,extra={}) {
    return {id:'f:'+site+':post:'+id,site,site_name:'OpenVibe.'+site,kind:'post',title,text,
        url:'https://openvibe.'+site+'/p/'+id,at:new Date(noon-age*60000).toISOString(),...extra};
}
const deals = item('deals','four',1,'Four fresh deals', '', {kind:'deal',group:{count:4,views:72,items:
    ['A warm winter coat with a removable liner and an extra long description for a cold winter morning','Lamp','Everyday running shoes','A sturdy travel mug'].map((title,i)=>({
        id:'deal'+i,title,url:'https://openvibe.deals/d/'+i,price:{amount:24+i,currency:'USD'},was:50,views:18,store:'Fixture shop'
    }))}});
const short = item('chat','short',2,'A thoughtful little note','A good day to make something with the people you love.');
const numbers = Array.from({length:5},(_,i)=>item('report','number'+i,3+i,'Metric '+(i+1)+': '+(123+i)+' people today','people today',
    {kind:'report',counts:{people:123+i},trend:{direction:'up',pct:10+i}}));
const long = item('wiki','long',9,'A long title about making useful, beautiful and thoughtful things across the entire OpenVibe network',
    'The point of a home page is to give the reader a clear sense of what is happening across the network. A thoughtful card can make room for the words instead of pushing them away. We can use the full space without stretching the heading or leaving the actions stranded in the middle. A longer story should be allowed several lines, with a gentle fade if it runs beyond the room available. A quiet edge makes the text feel like a quote and the reader can open the whole story.');
const firstInvite = item('chat','invite-a',1,'Invite code: ABC123','An invite code for the same app');
const secondInvite = item('chat','invite-b',2,'Invite code: XYZ456','An invite code for the same app');
const thirdInvite = item('chat','invite-c',3,'Invite code: JKL789','An invite code for the same app');
const photo = item('media','photo',4,'A picture worth a look','', {media:{thumb:'https://openvibe.media/fixture-feed.png',width:640,height:360}});
const other = item('games','other',5,'Something different','A little news from Games');
const joined = item('report','joined',2,'1 person joined today','698 people on OpenVibe so far',{kind:'member'});
const live = (n,age) => item('live','s'+n,age,'Evening stream','',{id:'f:live:stream:'+n,kind:'live',actor:{name:'Fixture'},media:{thumb:'https://openvibe.media/fixture-feed.png',width:640,height:360,length:900}});
const fixtures = {
    tiles: {'':{items:[deals,joined,live(12,3),live(11,3.5),photo],next_cursor:'next'},next:{items:[short,other],next_cursor:null}},
    layout: {'':{items:[deals,short,...numbers,long],next_cursor:null}},
    duplicate: {'':{items:[short,firstInvite,secondInvite,thirdInvite],next_cursor:'next'},next:{items:[photo,other],next_cursor:null}},
    media: {'':{items:[photo,short],next_cursor:null}}
};
const fixtureScript = [
    'var currentUser = null;',
    'const fixtures = '+JSON.stringify(fixtures)+';',
    'const scenario = location.pathname.slice(1) || "layout"; const pages = fixtures[scenario];',
    'window.__feedRequests = []; const plain = window.fetch.bind(window);',
    'window.fetch = (input,init) => { const u = new URL(input,location.href); if(u.origin===location.origin)return plain(input,init);',
    ' if(u.hostname !== "openvibe.network" || !u.pathname.startsWith("/api/frame/"))return Promise.reject(new Error("No external fixture transport"));',
    ' if(u.pathname==="/api/frame/feed/examples")return Promise.resolve(Response.json({examples:[]}));',
    ' if(u.pathname==="/api/frame/feed/sites")return Promise.resolve(Response.json({sites:{deals:{line:"1,535 new deals today"},chat:{line:"5 new posts today"},wiki:{line:"3 new pages today"}}}));',
    ' if(u.pathname!=="/api/frame/feed")return Promise.reject(new Error("Unexpected fixture transport"));',
    ' const key=u.searchParams.get("cursor")||""; window.__feedRequests.push(key); return Promise.resolve(Response.json(pages[key])); };',
    // Four-card geometry at every width, including the one-column phone.
    'window.mountCards = async () => { await ov.load("homeFeedGlimpse"); const entry=_homeFeedMount(OpenVibeHome.feed,4,""); if(!await entry.ready)throw new Error("No cards"); const list=document.getElementById("home-feed-glimpse-list");list.replaceChildren(entry.el);list.classList.add("is-ready");return true; };'
].join('\n');
const markup = '<!doctype html><html data-theme-mode="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/shared/navbar.css"><link rel="stylesheet" href="/css/features/home.css"><meta name="ov-css-anchor">'+
    '<script type="application/json" id="ov-assets">'+JSON.stringify({v:{[feed]:rev},features:registry.features,routes:[]})+'</script>'+
    '<script src="/shared/web-runtime.js"></script><script src="/js/ov-loader.js"></script><script src="/shared/navbar.js"></script><script src="/shared/ov-mark.js"></script><script src="/js/app-home.js"></script>'+
    '</head><body><main id="page-home" class="page active"><div class="container">'+section+'</div></main><button id="openvibe-login-btn" hidden>Sign in</button><script src="/fixture.js"></script></body></html>';
const assets = new Set(['/css/style.css','/css/features/home.css','/js/ov-loader.js','/js/app-home.js','/js/home-feed-layout.js']);
const server = http.createServer((req,res)=>{
    const p=new URL(req.url,'http://fixture').pathname;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://openvibe.media data:; frame-src 'none'");
    if(p==='/'||p==='/duplicate'||p==='/media'||p==='/layout'||p==='/tiles'){res.setHeader('content-type','text/html');return res.end(markup);}
    if(p==='/fixture.js'){res.setHeader('content-type','text/javascript');return res.end(fixtureScript);}
    const s=p.startsWith('/shared/')&&p.split('/').length===3?path.basename(p):null;
    if(assets.has(p)||(s&&shared.isBrowserFile(s))){res.setHeader('content-type',p.endsWith('.css')?'text/css':p.endsWith('.js')?'text/javascript':'application/octet-stream');return res.end(s?fs.readFileSync(shared.path(s)):read(p.slice(1)));}
    res.statusCode=404;res.end();
});
const pixels='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
const evalFn=(page,fn)=>page.evaluate('('+fn.toString()+')()');
const wait=(page,expr)=>h.eventually(async()=>assert.ok(await page.evaluate(expr),expr),{timeout:15000,every:50});
function boxes(){
    const list=document.querySelector('#home-feed-glimpse-list .ovfd-list');
    const box=el=>{const r=el.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width,height:r.height};};
    const posts=[...list.querySelectorAll(':scope > .ovfd-post')].map(el=>{
        const card=el.querySelector(':scope > .ovfd-card'),head=card?.querySelector('.ovfd-head'),acts=el.querySelector('.ovfd-acts');
        const text=card?.querySelector(':scope > .ovfd-text'),heading=card?.querySelector('.ovfd-who>b')||card?.querySelector('.ovfd-title');
        let words=null;
        if(text){const r=text.getBoundingClientRect(),range=document.createRange();range.selectNodeContents(text);
            const lines=[...range.getClientRects()].filter(x=>x.bottom>r.top&&x.top<r.bottom);
            words={whole:text.scrollHeight<=text.clientHeight+1,gap:acts.getBoundingClientRect().top-(lines.at(-1)?Math.min(lines.at(-1).bottom,r.bottom):r.top),height:r.height,fade:getComputedStyle(text).maskImage};}
        const line=card?.querySelector('.ovfd-line');
        return {title:heading?.textContent,rect:box(el),head:head&&box(head),acts:box(acts),words,
            lines:heading&&getComputedStyle(heading).webkitLineClamp,counter:line&&box(line),
            targets:[...acts.querySelectorAll('button,a')].map(x=>box(x)),
            dealRows:[...el.querySelectorAll('.ovfd-group.is-deals .ovfd-group-i')].map(box),
            statRows:[...el.querySelectorAll('.ovfd-pulse-c')].map(c=>({row:box(c),n:box(c.querySelector('.ovfd-pulse-n')),label:box(c.querySelector('.ovfd-pulse-l')),trend:box(c.querySelector('.ovfd-trend'))})),
            image:card?.querySelector('.ovfd-media')&&box(card.querySelector('.ovfd-media'))};
    });
    return {posts,columns:getComputedStyle(list).gridTemplateColumns.split(' ').length,overflow:list.scrollWidth>list.clientWidth+1||document.documentElement.scrollWidth>innerWidth+1};
}
async function theme(page,id){const t=BUILTIN_THEMES.find(t=>t.id===id);await page.evaluate(`(() => {const e=document.documentElement;for(const [k,v] of Object.entries(${JSON.stringify(t.variables)}))e.style.setProperty(k,v);e.setAttribute('data-theme-mode',${JSON.stringify(id==='paper'?'light':'dark')});e.setAttribute('data-theme',${JSON.stringify(id==='paper'?'light':'dark')});e.setAttribute('data-ov-motion','off');})()`);}
function spread(values) {return Math.max(...values)-Math.min(...values);}
(async()=>{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ov-home-cards-'));let browser;
    try{
        browser=await h.launch({tmpDir:tmp,args:[...localChromeArgs,'--disable-dev-shm-usage']});
        for(const width of [390,768,1280,1634]){
            const page=await h.openPage(browser,await browser.newContext(),{width,height:900});
            if(width<=768)await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
            await page.goto(base+'/layout',{maxMs:8000});
            for(const id of ['paper','vibe']){
                await theme(page,id);
                if(id==='paper')await page.evaluate('mountCards()',20000);
                await wait(page,'document.querySelectorAll("#home-feed-glimpse-list .ovfd-list > article").length===4&&!!document.getElementById("ovh-styles")?.sheet&&!!document.querySelector(".ovfd-line")');
                await page.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
                const d=await evalFn(page,boxes),label=width+' '+id;
                const rows=[];for(const p of d.posts){let row=rows.find(r=>Math.abs(r[0].rect.top-p.rect.top)<=1);if(!row)rows.push(row=[]);row.push(p);}
                if(process.env.OV_FEED_LAYOUT_PROBE) console.log(label,JSON.stringify(d));
                assert.equal(d.posts.length,4,label+' four actual Shared cards');assert.equal(d.columns,width<700?1:width<1100?2:width<1500?3:4,label+' columns');assert.equal(d.overflow,false,label+' no horizontal scroll');
                for(const row of rows){assert.ok(spread(row.map(p=>p.head.top))<=1,label+' heads top '+JSON.stringify(row));assert.ok(spread(row.map(p=>p.acts.top))<=1,label+' dividers align');assert.ok(spread(row.map(p=>p.acts.bottom))<=1,label+' controls bottom');}
                for(const p of d.posts){assert.ok(p.head.top-p.rect.top<=18,label+' top anchored '+p.title);assert.ok(p.rect.bottom-p.acts.bottom<=2,label+' controls bottom anchored '+p.title);
                    if(p.words&&!p.words.whole)assert.ok(p.words.gap<=24&&p.words.fade!=='none',label+' clipped text reaches controls with fade '+JSON.stringify(p.words));
                    if(p.counter)assert.ok(Math.abs(p.counter.top-p.head.top-62)<=1,label+' stable site counter');
                    if(width<=768)assert.ok(p.targets.every(t=>t.width>=44&&t.height>=44),label+' touch action targets');
                    if(p.dealRows.length)assert.ok(spread(p.dealRows.map(x=>x.height))<=1,label+' deal row height');
                    if(p.statRows.length){assert.equal(p.statRows.length,5,label+' five stats');assert.ok(spread(p.statRows.map(x=>x.row.height))<=1,label+' stat row rhythm');for(const r of p.statRows)assert.ok(r.n.right<=r.label.left+1&&r.label.right<=r.trend.left+1,label+' number/name/change read across');}
                }
                assert.equal(d.posts[3].lines,'2',label+' long title two lines');
                if(process.env.OV_FEED_SHOTS&&[390,1634].includes(width)){const s=await page.send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(process.env.OV_FEED_SHOTS,'cards-'+width+'-'+id+'.png'),Buffer.from(s.data,'base64'));}
                console.log('home-feed-cards-chrome: '+label+' layout');
            }
            await page.close();
        }
        const page=await h.openPage(browser,await browser.newContext(),{width:1634,height:900});
        await page.on('Fetch.requestPaused',({requestId})=>page.send('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'image/png'}],body:pixels}).catch(()=>{}));
        await page.send('Fetch.enable',{patterns:[{urlPattern:'https://openvibe.media/fixture-feed.png',resourceType:'Image'}]});
        await page.goto(base+'/duplicate',{maxMs:8000});await theme(page,'vibe');await page.evaluate('mountCards()',20000);
        await wait(page,'document.querySelectorAll("#home-feed-glimpse-list .ovfd-list > article").length===4&&!!document.getElementById("ovh-styles")?.sheet');
        await page.goto(base+'/tiles',{maxMs:8000});await theme(page,'vibe');
        const order=await page.evaluate(`(async()=>{await ov.load("homeFeedGlimpse");const el=document.createElement('div'),list=document.createElement('div');list.className='ovfd-list';el.append(list);
            const add=(title,line)=>{const p=document.createElement('article');p.className='ovfd-post'+(line?' is-line':'');p.innerHTML='<div class="ovfd-card"><div class="ovfd-head"><i data-ovfd-site="chat"></i></div><p class="ovfd-title"></p></div>';p.querySelector('.ovfd-title').textContent=title;list.append(p);};
            ['same','same','same','same','other'].forEach(t=>add(t));add('one line',true);const r=_homeFeedOrder(el,4);return r.cards.map(c=>(c.classList.contains('is-line')?'line ':'')+c.textContent);})()`,20000);
        assert.deepEqual(order,['same','other','same','same'],'a one-line card is no way out of two alike');
        await page.goto(base+'/tiles',{maxMs:8000});await theme(page,'vibe');await page.evaluate('mountCards()',20000);
        await wait(page,'document.querySelectorAll("#home-feed-glimpse-list .ovfd-list > article").length===4&&!!document.getElementById("ovh-styles")?.sheet');
        const tiles=(await evalFn(page,boxes)).posts, titles=tiles.map(p=>p.title).join(' | ');
        assert.ok(!/joined today/.test(titles),'a one-line card takes no tile while a richer one is there: '+titles);
        const lives=tiles.find(p=>/went live/.test(p.title)), still=tiles.find(p=>/picture worth/.test(p.title));
        assert.ok(lives&&still,titles);
        assert.ok(lives.image.height>=lives.image.width*9/16-1,'several streams show a whole picture, not a strip: '+JSON.stringify(lives.image));
        for(const p of [lives,still])assert.ok(p.acts.top-p.image.bottom<=80,'the picture takes the room its taller neighbour makes: '+p.title+' '+(p.acts.top-p.image.bottom));
        await page.goto(base+'/duplicate',{maxMs:8000});await theme(page,'vibe');await page.evaluate('mountCards()',20000);
        await wait(page,'document.querySelectorAll("#home-feed-glimpse-list .ovfd-list > article").length===4&&!!document.getElementById("ovh-styles")?.sheet');
        const duplicate=await evalFn(page,boxes);assert.equal(duplicate.posts.length,4);
        assert.ok((await page.evaluate('window.__feedRequests')).includes('next'),'bounded look-ahead finds different cards');
        assert.ok(!duplicate.posts.some((p,i)=>i&&/Invite code/i.test(p.title)&&/Invite code/i.test(duplicate.posts[i-1].title)),'adjacent same-site invite copies use a different card');
        const pic=duplicate.posts.find(p=>p.image);assert.ok(pic&&pic.image.width>=pic.rect.width-32&&pic.image.height>=100,'large media within frame');
        const focused = 'document.querySelector(".ovfd-post:has(:focus-visible)")';
        await page.evaluate('document.documentElement.setAttribute("data-ov-motion","full");document.querySelector(".ovfd-post a[href]").focus()');
        await page.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
        await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
        await wait(page,`!!${focused}&&Math.abs(new DOMMatrix(getComputedStyle(${focused}).transform).m42+3)<.01`);
        await page.evaluate('document.documentElement.setAttribute("data-ov-motion","reduced")');
        await wait(page,`Math.abs(new DOMMatrix(getComputedStyle(${focused}).transform).m42+1)<.01`);
        await page.evaluate('document.documentElement.setAttribute("data-ov-motion","off")');
        await wait(page,`getComputedStyle(${focused}).transform==="none"&&getComputedStyle(${focused}).animationName==="none"`);
        await page.close();
        console.log('home-feed-cards-chrome: duplicate look-ahead, large picture, keyboard focus and motion preferences');
    }finally{try{await browser?.close();}finally{fs.rmSync(tmp,{recursive:true,force:true});}}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
