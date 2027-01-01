'use strict';
// A missing client copy helper must not stop the first-painted stats or their refresh.
// This is the real strip builder and home enhancement on an isolated, invented public-count fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { board } = require('../public/js/home-hero-copy');
const features = require('../public/features.json').features;
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('home-hero-copy-unavailable-chrome: skipped (no Chrome)'); process.exit(0);
}

const first = { liveNow: 0, viewersNow: 0, weeklyActive: 4, prevWeeklyActive: 3, chatMessages: 12, users: 10,
    recent: {}, concurrency: {}, quiet: { live: 0, chatted: 4 } };
const full = { ...first, liveNow: 2, viewersNow: 5, chatMessages: 14, users: 11, quiet: null };
const poll = { ...full, liveNow: 3, viewersNow: 7, chatMessages: 15, users: 12 };
const root = path.join(__dirname, '..');
let helperAvailable = false, helperRequests = 0;
const assets = {
    '/home.css': 'public/css/features/home.css',
    '/style.css': 'public/css/style.css',
    '/shared/web-runtime.js': 'node_modules/openvibe-shared/web-runtime.js',
    '/js/app-home.js': 'public/js/app-home.js',
    '/js/home-hero-copy.js': 'public/js/home-hero-copy.js',
};
const page = (q) => {
    const theme = BUILTIN_THEMES.find(t => t.id === q.get('theme'));
    const vars = Object.entries(theme.variables).map(([k, v]) => k + ':' + v).join(';');
    return `<!doctype html><html data-ov-motion="off" style="${vars}"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/home.css"></head><body>
<section id="page-home" class="active"><div class="hero"><div id="hero-stats" class="hero-stats" aria-label="Site stats">${board.strip(first)}</div></div>
<div id="hero-slogan-timer" data-next-at="${q.get('timer') ? Date.now() + 60000 : ''}"></div></section>
<script src="/shared/web-runtime.js"></script><script src="/js/home-hero-copy.js"></script><script src="/js/app-home.js"></script><script>
window.ov = OVWebRuntime.create({features:${JSON.stringify({ homeHeroCopy: features.homeHeroCopy })}});
window.esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
window._fmtCount = n => String(n ?? 0); window.currentUser = null;
window.calls = []; window.opened = []; window.errors = [];
window.addEventListener('error', e => { if (e.message) errors.push(e.message); });
window.openStatsNerds = chip => opened.push(chip.dataset.metric);
const realSet = setTimeout.bind(window), realClear = clearTimeout.bind(window);
let tick = null, handle = null;
window.setTimeout = (fn, ms, ...args) => { if(fn.name==='tick'&&ms>=10000&&ms<=70000){tick=fn;handle=realSet(()=>{},2147483647);return handle;}return realSet(fn,ms,...args); };
window.clearTimeout = id => { if(id===handle){tick=null;handle=null;}return realClear(id); };
window.pollOnce = async () => { const f=tick; if(!f)return false;tick=null;await f();return true; };
window.api = async url => { calls.push(url); if(url==='/home/hero?chat=fresh')return {stats:${JSON.stringify(full)},slogans:null}; if(url==='/home/stats-live?chat=fresh'){if(window.failPoll)throw Error('fixture outage');return ${JSON.stringify(poll)};} throw Error('fixture only'); };
window.initial = document.querySelector('#hero-stats .hero-stat-strip');
window.facts = () => ({done:window.done, missing:!window.OVHomeHeroCopy, same:initial===document.querySelector('#hero-stats .hero-stat-strip'), count:document.querySelector('[data-stat="liveNow"] .hero-stat-num')?.textContent, charts:[...document.querySelectorAll('#hero-stats [data-metric]')].length, watchLabel:document.querySelector('[data-stat="viewersNow"]')?.getAttribute('aria-label'), calls:calls.slice(), errors:errors.slice(), poll:!!tick, quiet:document.querySelector('.hsd-now')?.hasAttribute('data-quiet')});
addEventListener('load', () => { loadHeroData().then(()=>{window.done=true;},e=>{errors.push(String(e));window.done=false;}); }, {once:true});
</script></body></html>`;
};
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://fixture');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; font-src 'self' data:");
    if (u.pathname === '/js/home-hero-copy.js') { helperRequests++; if (!helperAvailable) { res.writeHead(503); return res.end(); } }
    if (assets[u.pathname]) { res.setHeader('Content-Type', u.pathname.endsWith('.css') ? 'text/css' : 'text/javascript'); return res.end(fs.readFileSync(path.join(root, assets[u.pathname]))); }
    if (u.pathname !== '/') { res.writeHead(404); return res.end(); }
    res.setHeader('Content-Type', 'text/html'); res.end(page(u.searchParams));
});
(async () => {
    await new Promise(ok => server.listen(0,'127.0.0.1',ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'ov-hero-copy-'));
    const browser = await h.launch({ tmpDir:tmp,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        for (const width of [1280,390]) for (const theme of ['vibe','paper']) {
            helperAvailable = false; helperRequests = 0;
            const ctx = await browser.newContext();
            const p = await h.openPage(browser,ctx,{width,height:900});
            await p.goto(`http://127.0.0.1:${server.address().port}/?theme=${theme}&timer=${width===390?1:''}`,{maxMs:8000});
            await h.eventually(async()=>assert.ok((await p.evaluate('facts()')).done !== undefined));
            const missing = await p.evaluate('facts()');
            assert.equal(missing.done,true,`${width}/${theme}: missing helper does not stop home: ${JSON.stringify(missing)}`);
            assert.ok(missing.missing && missing.same && missing.poll && missing.charts===0,'the server strip stands, no pretend chart');
            await h.eventually(async()=>assert.equal(await p.evaluate('!!_heroSloganView.heroCopyLoading'),false));
            assert.ok(!missing.watchLabel || !missing.watchLabel.includes('show over time'),'no promise of a chart before controls exist');
            assert.equal(missing.count,'2','initial public count updates safely');
            assert.equal(missing.quiet,false,'confirmed live count does not keep the old quiet panel');
            assert.ok(await p.evaluate('pollOnce()'),'the live poll was armed');
            const after = await p.evaluate('facts()');
            assert.equal(after.count,'3','the absent helper does not lose a good live count');
            assert.ok(after.same && after.poll && after.errors.length===0,'same strip, next poll, no script errors');
            await p.evaluate('window.failPoll=true');
            assert.ok(await p.evaluate('pollOnce()'),'a rejected reply still schedules a retry');
            const failed = await p.evaluate('facts()');
            assert.ok(failed.same && failed.poll && failed.count==='3' && failed.errors.length===0,'failed poll keeps the last count');
            await p.evaluate('window.failPoll=false');
            // A later visit with the helper available is not necessary: the bounded retry can recover here.
            await h.eventually(async()=>assert.equal(await p.evaluate('!!_heroSloganView.heroCopyLoading'),false));
            helperAvailable = true;
            assert.ok(await p.evaluate('pollOnce()'));
            await h.eventually(async()=>assert.equal(await p.evaluate('!!window.OVHomeHeroCopy'),true),{timeout:5000});
            assert.ok(await p.evaluate('pollOnce()'));
            const restored = await p.evaluate('facts()');
            assert.ok(!restored.same && restored.charts>0 && restored.poll,'the full interactive board returns when the helper is back');
            assert.equal(restored.count,'3');
            await p.evaluate("window.afterRestore=document.querySelector('#hero-stats .hero-stat-strip')");
            assert.ok(await p.evaluate('pollOnce()'));
            assert.equal(await p.evaluate("window.afterRestore===document.querySelector('#hero-stats .hero-stat-strip')"),true,'subsequent polls update in place');
            const target = await p.evaluate(`(() => { const c=document.querySelector('[data-metric="liveNow"]');c.focus(); const r=c.getBoundingClientRect();return {width:r.width,height:r.height,tab:c.tabIndex,x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
            assert.ok(target.width>=44 && target.height>=44 && target.tab===0);
            assert.equal(await p.evaluate("document.querySelector('.hero-tip.is-visible .hero-tip-title')?.textContent"),'Live','keyboard focus opens the restored tooltip');
            await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
            await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
            assert.deepEqual(await p.evaluate('opened'),['liveNow']);
            if(width===390){await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:target.x,y:target.y}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
            else {await p.send('Input.dispatchMouseEvent',{type:'mousePressed',x:target.x,y:target.y,button:'left',clickCount:1});await p.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:target.x,y:target.y,button:'left',clickCount:1});}
            assert.deepEqual(await p.evaluate('opened'),['liveNow','liveNow'],'one intent per press');
            assert.ok(await p.evaluate('document.documentElement.scrollWidth<=innerWidth'),'no sideways scrolling');
            assert.ok(helperRequests<=4,'bounded helper attempts');
            await p.close(); await ctx.dispose();
            // Opposite: a healthy first helper load uses the original board, with no recovery request.
            helperRequests=0;
            const healthyCtx=await browser.newContext(), healthy=await h.openPage(browser,healthyCtx,{width,height:900});
            await healthy.goto('http://127.0.0.1:'+server.address().port+'/?theme='+theme,{maxMs:8000});
            await h.eventually(async()=>assert.equal((await healthy.evaluate('facts()')).done,true));
            const normal=await healthy.evaluate('facts()');
            assert.ok(!normal.missing && !normal.same && normal.charts>0 && normal.count==='2' && normal.errors.length===0);
            assert.equal(helperRequests,1,'healthy path fetches one helper only');
            await healthy.close(); await healthyCtx.dispose();
            console.log(`home-hero-copy-unavailable-chrome: ${width} ${theme} fallback, poll, recovery and controls`);
        }
        // A helper that never comes back must not churn the network on each good poll.
        helperAvailable=false; helperRequests=0;
        const ctx=await browser.newContext(), permanent=await h.openPage(browser,ctx,{width:390,height:900});
        await permanent.goto('http://127.0.0.1:'+server.address().port+'/?theme=vibe',{maxMs:8000});
        await h.eventually(async()=>assert.equal((await permanent.evaluate('facts()')).done,true));
        for(let i=0;i<4;i++){
            await h.eventually(async()=>assert.equal(await permanent.evaluate('!!_heroSloganView.heroCopyLoading'),false));
            assert.ok(await permanent.evaluate('pollOnce()'));
        }
        await h.eventually(async()=>assert.equal(await permanent.evaluate('!!_heroSloganView.heroCopyLoading'),false));
        assert.equal(helperRequests,4,'the first tag and three retries, no further requests');
        const still=await permanent.evaluate('facts()');
        assert.ok(still.same && still.missing && still.poll && still.count==='3' && !still.charts,'permanent failure keeps useful numbers');
        await permanent.close(); await ctx.dispose();
    } finally { await browser.close(); server.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
})().catch(e=>{console.error(e);process.exit(1);});
