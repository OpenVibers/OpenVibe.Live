'use strict';
// Local synthetic count display: actual rendered cards, CSS and Shared's number presentation. No view submissions or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('moment-count-display-chrome: skipped (no Chrome)');
    process.exit(0);
}
const read = f=>fs.readFileSync(path.join(__dirname,'..','public',f),'utf8');
const shared = f=>fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/browser-harness')),f),'utf8');
function fn(src,name) {
    const start=src.indexOf('function '+name+'(');
    if(start<0) return '';
    let depth=0;
    for(let i=src.indexOf('{',src.indexOf(')',start));i<src.length;i++) {
        if(src[i]==='{') depth++;
        else if(src[i]==='}'&&--depth===0) return src.slice(start,i+1);
    }
    throw new Error('unbalanced '+name);
}
const home=read('js/app-home.js'), app=read('js/app.js'), feed=read('js/content-feed.js');
const setup = [
    fn(app,'ovMomentCountPlace'), fn(home,'homeMomentCard'),fn(home,'homeMomentWho'),fn(home,'homeMomentCount'),fn(feed,'meta'),fn(feed,'el'),
].join('\n');
const html = theme => {
    const vars=Object.entries(BUILTIN_THEMES.find(t=>t.id===theme).variables).map(([k,v])=>k+':'+v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars}"><head><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'">
<style>${read('css/style.css')}${read('css/features/home.css')}${read('css/features/content.css')}${shared('ov-views.css').replace(/@import[^;]+;/g,'')}
body{margin:0;color:var(--text-primary);background:var(--bg-primary)}#fixture{max-width:960px;margin:auto;padding:12px}.moment-card{background:#252630}#fixture .cf-card{margin:12px 0}</style></head>
<body><main id="fixture"><div id="row" class="moments-row"></div><article id="feed" class="cf-card"><a id="feed-title" href="#fixture" class="cf-title">Paint study</a></article></main>
<script>
let requests=0; window.fetch=()=>{ requests++; return Promise.reject(new Error('No requests in this fixture')); };
const S={feed:'moments'}, compact=String, ago=()=> 'a minute ago', timeAgo=ago;
let presses=0; function handleLinkClick(e){e.preventDefault();presses++;return false;}
${setup}
const item={counted:true,view_ref:'live:moment:abcdefghijklmnopqrstuvwx',title:'Paint study with a longer title',href:'#fixture',created_at:'2027-01-01T10:00:00Z',kind:'paste',views:123};
document.getElementById('row').append(homeMomentCard(item));
document.getElementById('feed').append(meta(item));
document.querySelectorAll('[data-ov-view-count]').forEach(e=>e.setAttribute('data-ov-views','42'));
</script><script>${shared('ov-views.js')}</script></body></html>`;
};
const wait=ms=>new Promise(ok=>setTimeout(ok,ms));
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280]) for(const theme of ['paper','vibe']){
            const context=await browser.newContext(),p=await h.openPage(browser,context,{width,height:844,block:['http://*','https://*']});
            const label=width+' '+theme;
            try{
                if(width===390) await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                await p.goto('data:text/html;base64,'+Buffer.from(html(theme)).toString('base64'));
                await wait(250);
                const m=await p.evaluate(`(() => {
                    const card=document.querySelector('.moment-card'),r=card.getBoundingClientRect(), slots=[...document.querySelectorAll('[data-ov-view-count]')];
                    const boxes=slots.map(e=>{const a=e.getBoundingClientRect(),b=e.closest('.moment-card,.cf-card').getBoundingClientRect();return{label:e.getAttribute('aria-label'),inside:a.width>0&&a.height>0&&a.left>=b.left&&a.right<=b.right&&a.top>=b.top&&a.bottom<=b.bottom,previous:e.previousElementSibling?.tagName};});
                    return{boxes,card:{x:r.left,y:r.top,w:r.width,h:r.height},scroll:document.documentElement.scrollWidth,viewport:innerWidth,requests,track:document.querySelectorAll('[data-ov-view]').length};
                })()`);
                assert.equal(m.boxes.length,2,label+' two actual count places');
                assert.ok(m.boxes.every(e=>e.label==='42 views'&&e.inside&&e.previous==='TIME'),label+' number fits beside time '+JSON.stringify(m.boxes));
                assert.ok(m.card.w>=44&&m.card.h>=44&&m.scroll<=m.viewport,label+' card hit area and no page overflow');
                assert.equal(m.requests,0,label+' no network request even for the local displayed counts');
                assert.equal(m.track,0,label+' no tracking marker');
                if(width===390){
                    const x=m.card.x+m.card.w/2,y=m.card.y+m.card.h/2;
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                }else{
                    await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                    await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                    assert.ok(await p.evaluate("document.activeElement.matches('.moment-card')"),label+' keyboard reaches the card');
                    await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                    await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                }
                await wait(100);
                assert.equal(await p.evaluate('presses'),1,label+' keyboard or touch activates the existing card');
                console.log(label+' number and time fit; existing card activates; no requests');
            }finally{await p.close();await context.dispose();}
        }
    }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
