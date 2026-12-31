'use strict';
// The real printed home, actual first-paint CSS and the pinned Shared app row on a slow CPU.
// No service, DB, user, media or outbound traffic: the fixture serves only these public assets.
require('./helpers/no-db-guard');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { dir: shared } = require('openvibe-shared/files');
const { fill } = require('../server/web/home-app-row');
const critical = require('../server/web/critical-css');
const root = path.join(__dirname, '..');
const css = Object.fromEntries(['/css/style.core.css', '/css/features/home.core.css'].map(u => [u, critical.subset(u).css]));
for (const file of ['style.css', 'features/home.css']) css['/css/' + file] = fs.readFileSync(path.join(root, 'public/css', file), 'utf8');
for (const file of ['ov-app-row.css', 'ov-icons.css']) css['/shared/' + file] = fs.readFileSync(path.join(shared, file), 'utf8');
// The whole printed home, not only its hero: the real page runs past the first screen, so its scrollbar is there before and
// after the full CSS. A hero alone was 938 px tall at 1280 px on the first-paint CSS (its stats box is still empty) and
// 722 px on the full CSS, so a scrollbar came and went, the page grew 6 px wider and the row moved with it.
const home = fill(fs.readFileSync(path.join(root, 'public/fragments/home.html'), 'utf8'));
const observer = `window.rowShifts=[]; new PerformanceObserver(list => {
    for (const e of list.getEntries()) {
        if (e.hadRecentInput) continue;
        if (e.sources.some(({ node }) => (node?.nodeType === 3 ? node.parentElement : node)?.closest?.('.hero-apps'))) {
            rowShifts.push({ value:e.value, sources:e.sources.map(s=>s.node?.className || s.node?.parentElement?.className || '') });
        }
    }
}).observe({ type:'layout-shift', buffered:true });`;
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://fixture.invalid');
    if (Object.hasOwn(css, u.pathname)) { res.setHeader('content-type', 'text/css'); return res.end(css[u.pathname]); }
    if (u.pathname === '/shared/ov-app-row.js') { res.setHeader('content-type','application/javascript'); return res.end(fs.readFileSync(path.join(shared,'ov-app-row.js'))); }
    if (u.pathname !== '/') { res.statusCode=404; return res.end(); }
    const theme = BUILTIN_THEMES.find(t => t.id === u.searchParams.get('theme'));
    const vars = Object.entries(theme.variables).map(([k,v])=>k+':'+v).join(';');
    res.setHeader('content-type','text/html');
    res.end(`<!doctype html><html data-theme-mode="${theme.id === 'paper' ? 'light' : 'dark'}" data-ov-motion="off" style="${vars}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/css/style.core.css"><link rel="stylesheet" href="/css/features/home.core.css"><script>${observer}</script></head><body><section id="page-home" class="page active">${home}</section></body></html>`);
});

const frames = 'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(()=>r(true),250)))))';
const measure = `(() => {
    const row=document.querySelector('.ov-app-row'), view=row.querySelector('.ov-row-view'), app=row.querySelector('.ov-row-app:not([aria-hidden])');
    const tile=app.querySelector('.ov-row-tile').getBoundingClientRect(), box=row.getBoundingClientRect(), vb=view.getBoundingClientRect(), link=document.querySelector('.hero-golive-note a'), b=link.getBoundingClientRect();
    const hit = y=>{const e=document.elementFromPoint(b.x+b.width/2,y);return e===link||link.contains(e)};
    let top=b.top+b.height/2,bottom=top; while(hit(top-.5))top-=.5; while(hit(bottom+.5))bottom+=.5;
    return { x:tile.x+tile.width/2, center:vb.x+vb.width/2, y:box.y, h:box.height, visible: box.top<innerHeight&&box.bottom>0,
        links:row.querySelectorAll('.ov-row-app:not([aria-hidden])').length, overflow:document.documentElement.scrollWidth>innerWidth+1, hit:bottom-top, linkHeight:b.height, linkY:b.y, hitTop:top, hitBottom:bottom, pseudoInsets:[getComputedStyle(link,'::before').top,getComputedStyle(link,'::before').bottom], lineHeight:getComputedStyle(link).lineHeight, score:rowShifts.reduce((a,x)=>a+x.value,0), shifts:rowShifts };
})()`;
(async()=>{
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
        if (process.env.OV_REQUIRE_CHROME === '1') throw Error('home-app-row-stands-still: Chrome required');
        return console.log('home-app-row-stands-still: skipped (no Chrome)');
    }
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'ov-home-app-row-'));
    let browser;
    try {
        browser=await h.launch({tmpDir,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for(const width of [390,1280]) for(const theme of ['paper','vibe']) {
            const page=await h.openPage(browser,await browser.newContext(),{width,height:900});
            try {
                await page.send('Emulation.setCPUThrottlingRate',{rate:4});
                await page.goto(`http://127.0.0.1:${server.address().port}/?theme=${theme}`,{maxMs:8000});
                await page.evaluate(frames);
                const before=await page.evaluate(measure);
                assert.ok(before.visible,'the row is in the first screen');
                assert.equal(before.overflow,false);
                await page.evaluate(`Promise.all(${JSON.stringify(['/css/style.css','/css/features/home.css','/shared/ov-app-row.css','/shared/ov-icons.css'])}.map(url=>new Promise((r,j)=>{const l=document.createElement('link');l.rel='stylesheet';l.href=url;l.onload=r;l.onerror=j;document.head.append(l)})))`);
                await page.evaluate(frames);
                const full=await page.evaluate(measure);
                await page.evaluate(`new Promise((r,j)=>{const s=document.createElement('script');s.src='/shared/ov-app-row.js';s.onload=r;s.onerror=j;document.head.append(s)})`);
                await h.eventually(async()=>assert.ok(await page.evaluate("document.querySelector('.ov-app-row').hasAttribute('data-mounted')")));
                await page.evaluate(frames);
                const after=await page.evaluate(measure);
                console.log(width,theme,JSON.stringify({before,full,after}));
                assert.equal(after.overflow,false);
                assert.equal(full.overflow,false);
                assert.ok(after.score < .01,`${width} ${theme}: app row's first paint shifts ${after.score}, expected <0.01`);
                assert.ok([before, full, after].every(m => Math.abs(m.x - m.center) <= 1), 'the first tile stays at the row centre');
                assert.ok(Math.abs(before.h - after.h) <= 1, 'the row keeps its height');
                assert.ok(before.links >= 12 && after.links === before.links, 'all printed app links remain after mount');
                if(width===390) assert.ok(before.hit>=44 && full.hit>=44 && after.hit>=44,`How it works hit ${before.hit}/${after.hit}px, expected >=44px`);
                // Tab reaches a real app link, not the decorative copies added for the moving track.
                let reached = false;
                for(let i=0;i<25&&!reached;i++) {
                    for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                    reached=await page.evaluate("!!document.activeElement.matches('.ov-row-app:not([aria-hidden])')");
                }
                assert.ok(reached,'keyboard reaches an original app link');
            } finally { await page.close(); }
        }
    } finally {
        if(browser)await browser.close();
        server.close();
        fs.rmSync(tmpDir,{recursive:true,force:true});
    }
})().catch(e=>{console.error(e);process.exitCode=1});
