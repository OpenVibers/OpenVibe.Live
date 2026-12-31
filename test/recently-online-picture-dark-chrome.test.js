'use strict';
// Actual card renderer, invented metadata and single-color local fixtures only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('recently-online-picture-dark-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const render = app.slice(app.indexOf('function _sgThumbSrc('), app.indexOf('function _ovNameAttr(')).trim();
const durationSrc=fs.readFileSync(path.join(root,'public/js/app.js'),'utf8');
const duration=durationSrc.slice(durationSrc.indexOf('function formatDuration('),durationSrc.indexOf('function timeAgo(')).trim();
const css = ['public/css/style.css','public/css/features/home.css'].map(p=>fs.readFileSync(path.join(root,p),'utf8')).join('\n');
const fixtures = [
    {username:'fixture-a',recent_facts:{streams:[
        {title:'Dark replay',vod_id:41,recorded:true,recorded_seconds:3661,length_seconds:43200,thumbnail_url:'/fixture/dark.svg',picture_dark:true},
        {title:'Bright replay',vod_id:42,recorded:true,recorded_seconds:30,thumbnail_url:'/fixture/bright.svg',picture_dark:false},
    ]}},
    {username:'fixture-b',recent_facts:{streams:[
        {title:'Unknown picture',vod_id:43,recorded:true,recorded_seconds:30},
        {title:'Live capture',is_live:true,thumbnail_url:'/fixture/live.svg',picture_dark:true},
    ]}},
    {username:'fixture-c',managed_streams:[
        {title:'Dark slot',slug:'dark',vod_thumbnail:'/fixture/dark-slot.svg',picture_dark:true},
        {title:'Live slot',slug:'live',is_live:true,live_thumbnail:'/fixture/live-slot.svg',vod_thumbnail:'/fixture/dark-slot.svg',picture_dark:true},
    ]},
    {username:'fixture-d',recent_facts:{streams:[{title:'Dark without thumbnail',vod_id:44,recorded:true,picture_dark:true}]}},
];
const requested=[];
const svg='<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#85a6c0"/></svg>';
const server=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://fixture.invalid');
    if(url.pathname!=='/'){requested.push(url.pathname);res.setHeader('Content-Type','image/svg+xml');res.end(svg);return;}
    const theme=BUILTIN_THEMES.find(t=>t.slug===url.searchParams.get('theme')) || BUILTIN_THEMES.find(t=>t.slug==='vibe');
    const vars=Object.entries(theme.variables).map(([k,v])=>k+':'+v).join(';');
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(`<!doctype html><html data-ov-motion="off" style="${vars}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}
@media(max-width:400px){#home-catchup #stream-grid-recent{grid-auto-columns:232px;}}</style><body><div id="page-home"><div id="home-catchup"><div class="stream-grid" id="stream-grid-recent"></div></div></div><script>
    ${duration}
    const timeAgo = () => 'yesterday', homeDecorateNames = () => {};
    const videoHref = (kind,id) => '/' + kind + '/' + id;
    ${render}
    renderRecentlyOnline('stream-grid-recent',${JSON.stringify(fixtures)});
    window.linksOpened=[]; document.addEventListener('click',e=>{const a=e.target.closest('a');if(a){e.preventDefault();window.linksOpened.push(a.getAttribute('href'));}});
    </script></body></html>`);
});
(async()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ov-recent-dark-'));
    let browser;
    try {
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
        browser=await h.launch({tmpDir:dir});
        for(const width of [390,1280]) for(const theme of ['vibe','daylight']){
            const tab=await h.openPage(browser,await browser.newContext(),{width,height:900});
            await tab.goto(`http://127.0.0.1:${server.address().port}/?theme=${theme}`);
            const rows=await tab.evaluate(`[...document.querySelectorAll('.recent-stream-row')].map(r=>{
                const t=r.querySelector('.recent-stream-thumb'), note=t.querySelector('.recent-stream-no-picture'), badge=t.querySelector('.recent-stream-tag');
                const a=note?.getBoundingClientRect(), b=badge.getBoundingClientRect(), box=t.getBoundingClientRect(), rr=r.getBoundingClientRect();
                return {title:r.querySelector('.recent-stream-title').textContent,href:r.getAttribute('href'),src:t.querySelector('img')?.getAttribute('src')||null,note:note?.textContent||null,badge:badge.textContent, fits:!a||(a.top>=box.top&&a.bottom<=b.top&&b.bottom<=box.bottom+1&&a.width<=box.width&&a.height>0),width:box.width,noteBottom:a?.bottom??null,badgeTop:b.top,badgeHeight:b.height,target:Math.min(rr.width,rr.height)};
            })`);
            assert.deepEqual(rows.map(({title,href,src,note,badge})=>({title,href,src,note,badge})),[
                {title:'Dark replay',href:'/vod/41',src:null,note:'No picture',badge:'Replay · 1:01:01 of 12:00:00'},
                {title:'Bright replay',href:'/vod/42',src:'/fixture/bright.svg',note:null,badge:'Replay · 0:30'},
                {title:'Unknown picture',href:'/vod/43',src:'/api/thumbnails/generate/vod/43',note:null,badge:'Replay · 0:30'},
                {title:'Live capture',href:'/@fixture-b',src:'/fixture/live.svg',note:null,badge:'Live'},
                {title:'Dark slot',href:'/@fixture-c/dark',src:null,note:'No picture',badge:'Channel'},
                {title:'Live slot',href:'/@fixture-c/live',src:'/fixture/live-slot.svg',note:null,badge:'Channel'},
                {title:'Dark without thumbnail',href:'/vod/44',src:null,note:'No picture',badge:'Replay'},
            ],`${width} ${theme}`);
            assert.ok(rows.every(r=>r.fits&&r.target>=44),JSON.stringify(rows));
            assert.ok(await tab.evaluate('document.documentElement.scrollWidth<=innerWidth'),'no page overflow');
            await tab.evaluate("document.querySelector('.streamer-group-name').focus()");
            for(const type of ['rawKeyDown','keyUp'])await tab.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
            assert.equal(await tab.evaluate("document.activeElement.getAttribute('href')"),'/vod/41');
            for(const type of ['rawKeyDown','keyUp'])await tab.send('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
            assert.deepEqual(await tab.evaluate('window.linksOpened'),['/vod/41'],'dark replay remains keyboard actionable');
            const point=await tab.evaluate(`(()=>{const r=document.querySelector('.recent-stream-row').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
            if (width===390) {
                await tab.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                await tab.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                await tab.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
            } else {
                await tab.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
                await tab.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
            }
            await new Promise(resolve=>setTimeout(resolve,350));
            assert.deepEqual(await tab.evaluate('window.linksOpened'),['/vod/41','/vod/41'],'dark replay remains touch/mouse actionable');
            console.log(`${width} ${theme}: seven card states; dark replay thumb=${rows[0].width.toFixed(1)}px note gap=${(rows[0].badgeTop-rows[0].noteBottom).toFixed(1)}px, wrapped badge height=${rows[0].badgeHeight.toFixed(1)}px; controls passed`);
            await tab.close();
        }
        assert.ok(!requested.includes('/fixture/dark.svg')&&!requested.includes('/fixture/dark-slot.svg')&&!requested.includes('/api/thumbnails/generate/vod/41')&&!requested.includes('/api/thumbnails/generate/vod/44'),'never request dark fixtures or regenerate them');
        console.log('recently-online-picture-dark-chrome: all four cells passed');
    } finally { await browser?.close(); server.close(); fs.rmSync(dir,{recursive:true,force:true}); }
})().catch(err=>{console.error(err);process.exitCode=1;});
