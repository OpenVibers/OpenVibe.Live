'use strict';
// The server's actual rendered home headline, before and after the later home script fits it.
// Only synthetic words and local CSS/JS are rendered; there are no media, network service or account requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const assets = require('../server/web/assets');
const critical = require('../server/web/critical-css');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('home-headline-first-fit: skipped (no Chrome)'); process.exit(0);
}
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const home = read('public/js/app-home.js');
const from = home.indexOf('function _heroFillLine('), to = home.indexOf('// The headline and the line under it turn', from);
assert.ok(from >= 0 && to > from);
const parts = `let _heroSloganView=null; function _heroBeat(key,read){requestAnimationFrame(()=>{const write=read();if(write)write();});}\n${home.slice(from,to)}
window.lateFit=()=>{const find=id=>document.getElementById(id);const values=[];const copy={authored:find('hero-tagline-static'),generated:find('hero-tagline-generated'),audience:{node:find('hero-rotate'),values,kept:values},quip:{node:find('hero-quip'),values,kept:values}};_measureHeroCopy(copy,1);};`;
const rendered = assets.renderRoute(read('public/index.html'), '/');
const begin = rendered.indexOf('<div class="hero-content">'), end = rendered.indexOf('<div class="hero-cta"', begin);
assert.ok(begin >= 0 && end > begin, 'actual server-inlined hero');
const heroTop = rendered.slice(begin, end);
// The fit the server registers in the home's head, above every stylesheet, as production has it.
const fitAt = rendered.indexOf('<script data-ov-first-fit>'), headEnd = rendered.indexOf('</head>');
assert.ok(fitAt >= 0 && fitAt < headEnd && fitAt < rendered.indexOf('<link rel="stylesheet"'), 'the fit is in the head, above every stylesheet');
const fit = rendered.slice(fitAt, rendered.indexOf('</script>', fitAt) + '</script>'.length);
const themes = theme => Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v])=>k+':'+v).join(';');
const page = (theme, fixture) => {
    const content=fixture==='authored'?heroTop:heroTop.replace('id="hero-tagline-static"','id="hero-tagline-static" class="is-standby" aria-hidden="true"')
        .replace('id="hero-tagline-generated" hidden','id="hero-tagline-generated"').replace('id="hero-rotate"></span>', `id="hero-rotate">${fixture === 'short' ? 'study walk explorers' : 'weekend astronomy clubs with handheld telescopes'}</span>`);
    return `<!doctype html><html lang="en" data-ov-motion="off" style="${themes(theme)};color-scheme:${theme==='paper'?'light':'dark'}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; media-src 'none'; connect-src 'none'; form-action 'none'">${fit}<link rel="stylesheet" href="/css/style.core.css"><link rel="stylesheet" href="/css/features/home.core.css"><style>body{margin:0;font:16px 'DejaVu Sans',sans-serif}</style></head><body><section id="page-home" class="page active"><div class="container"><div class="hero">${content}<div id="below-marker" style="height:44px"></div></div></div></div></section><script src="/parts.js"></script></body></html>`;
};
const server=http.createServer((req,res)=>{
    const u=new URL(req.url,'http://127.0.0.1');
    if(u.pathname==='/parts.js'){res.writeHead(200,{'content-type':'application/javascript'});return res.end(parts);}
    if(['/css/style.core.css','/css/features/home.core.css'].includes(u.pathname)){res.writeHead(200,{'content-type':'text/css'});return res.end(critical.subset(u.pathname).css);}
    if(['/css/style.css','/css/features/home.css'].includes(u.pathname)){res.writeHead(200,{'content-type':'text/css'});return res.end(read('public'+u.pathname));}
    res.writeHead(200,{'content-type':'text/html'});res.end(page(u.searchParams.get('theme')||'vibe',u.searchParams.get('fixture')||'authored'));
});
const state = `(() => {const box=document.querySelector('.hero-tagline'),line=document.getElementById('hero-tagline-generated').hidden?document.getElementById('hero-tagline-static'):document.getElementById('hero-tagline-generated');return {size:parseFloat(getComputedStyle(line).fontSize),height:box.getBoundingClientRect().height,below:document.getElementById('below-marker').getBoundingClientRect().top,words:line.textContent,overflow:document.documentElement.scrollWidth-innerWidth};})()`;
(async()=>{
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try {
        for(const width of [390,1280])for(const theme of ['paper','vibe'])for(const fixture of ['authored','generated','short']){
            const context=await browser.newContext(),p=await h.openPage(browser,context,{width,height:844,block:['https://*']});
            const where=`${width} ${theme} ${fixture}`;
            try {
                await p.goto(`http://127.0.0.1:${server.address().port}/?theme=${theme}&fixture=${fixture}`);
                await h.eventually(async()=>assert.ok(await p.evaluate("performance.getEntriesByName('first-contentful-paint').length"),where+' first paint happened'));
                await p.evaluate('new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)))');
                const first=await p.evaluate(state);
                await p.evaluate('lateFit();new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(ok))))');
                const sameCss=await p.evaluate(state);
                assert.ok(Math.abs(first.size-sameCss.size)<.05&&Math.abs(first.height-sameCss.height)<1&&Math.abs(first.below-sameCss.below)<1,where+' the same CSS and words keep the exact fit');
                await p.evaluate(`Promise.all(['/css/style.css','/css/features/home.css'].map(href=>new Promise((ok,fail)=>{const l=document.createElement('link');l.rel='stylesheet';l.href=href;l.onload=ok;l.onerror=fail;document.head.appendChild(l);})))`);
                await p.evaluate('lateFit();new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(ok))))');
                const late=await p.evaluate(state);
                console.log(where,JSON.stringify({first,sameCss,late}));
                assert.equal(first.words,late.words,where+' same text');
                assert.ok(first.overflow<=0&&late.overflow<=0,where+' no sideways scroll');
                assert.ok(Math.abs(first.height-late.height)<1&&Math.abs(first.below-late.below)<1,where+' headline and everything below stay put');
            }finally{await p.close();await context.dispose();}
        }
    }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
