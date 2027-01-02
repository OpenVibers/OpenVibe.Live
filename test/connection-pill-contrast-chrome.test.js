'use strict';
// The real connection-pill display function and Live's CSS on an offline synthetic page.
// Only ordinary visual status inputs; no connection, session, media or live service.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const h=require('openvibe-shared/browser-harness');
const {BUILTIN_THEMES,DEFAULT_VARS}=require('openvibe-shared/builtin-themes');
const root=path.join(__dirname,'..');
const css=fs.readFileSync(path.join(root,'public/css/style.css'),'utf8');
const app=fs.readFileSync(path.join(root,'public/js/app.js'),'utf8');
const a=app.indexOf('const _ovConn ='),b=app.indexOf('function whenRouteReady(',a);assert.ok(a>=0&&b>a);
const pill=app.slice(a,b);
const themes=BUILTIN_THEMES.map(t=>({slug:t.slug,mode:t.mode,vars:{...DEFAULT_VARS,...t.variables}}));
const linear=c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4;
const Y=rgb=>{const [r,g,b]=rgb.map(linear);return .2126*r+.7152*g+.0722*b;};
const rgb=s=>{const m=s.match(/^rgba?\(([^)]+)\)$/);assert.ok(m,s);const [r,g,b,a=1]=m[1].split(/,\s*/).map(Number);return {rgb:[r,g,b].map(n=>n/255),a};};
const ratio=(fg,bg,page)=>{const f=rgb(fg),b=rgb(bg),p=rgb(page);const solid=b.rgb.map((c,i)=>c*b.a+p.rgb[i]*(1-b.a));return (Math.max(Y(f.rgb),Y(solid))+.05)/(Math.min(Y(f.rgb),Y(solid))+.05);};
(async()=>{
    if(!h.findChrome()){if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('Chrome required');console.log('connection-pill-contrast: skipped (no Chrome)');return;}
    const browser=await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    let cells=0,minLight=Infinity,minDark=Infinity;
    try{for(const width of [390,1280])for(const motion of ['full','off']){
        const html=`<!doctype html><html data-ov-motion="${motion}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline'"><style>${css}\nbody{margin:0;background:var(--bg-primary)}</style><script>${pill}</script><body><p>Offline visual fixture</p></body></html>`;
        const ctx=await browser.newContext(),page=await h.openPage(browser,ctx,{width,height:900,block:['http://*','https://*']});
        try{
            await page.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
            await page.evaluate(`ovConnectionPill('offline','fixture')`);
            await h.eventually(async()=>assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('.ov-conn-pill')).opacity`),'1'));
            const results=await page.evaluate(`(()=>{const themes=${JSON.stringify(themes)},pill=document.querySelector('.ov-conn-pill'),txt=pill.querySelector('.ov-conn-text');return themes.map(t=>{document.documentElement.style.cssText='';for(const [k,v] of Object.entries(t.vars))document.documentElement.style.setProperty(k,v);document.documentElement.dataset.themeMode=t.mode;const s=getComputedStyle(pill),r=pill.getBoundingClientRect();return {slug:t.slug,mode:t.mode,fg:getComputedStyle(txt).color,bg:s.backgroundColor,page:getComputedStyle(document.body).backgroundColor,text:txt.textContent,role:pill.getAttribute('role'),live:pill.getAttribute('aria-live'),left:r.left,right:r.right,overflow:document.documentElement.scrollWidth>innerWidth,pointer:s.pointerEvents};})})()`);
            for(const r of results){const n=ratio(r.fg,r.bg,r.page);assert.ok(n>=4.5,`${width} ${motion} ${r.slug}: offline text ${n.toFixed(2)}:1`);if(r.mode==='light')minLight=Math.min(minLight,n);else minDark=Math.min(minDark,n);assert.deepEqual([r.text,r.role,r.live,r.pointer],["You're offline",'status','polite','none']);assert.ok(r.left>=0&&r.right<=width&&!r.overflow);cells++;}
            await page.evaluate(`ovConnectionPill('updating','fixture')`);assert.equal(await page.evaluate(`document.querySelector('.ov-conn-text').textContent`),'OpenVibe is updating — back in a moment');
            await page.evaluate(`ovConnectionPill('connected','fixture')`);assert.equal(await page.evaluate(`document.querySelector('.ov-conn-text').textContent`),'Reconnected');
        }finally{await page.close();await ctx.dispose();}
    }}finally{await browser.close();}
    assert.equal(cells,themes.length*4);console.log(`connection-pill-contrast: ${cells} theme/viewport/motion cells; light min ${minLight.toFixed(3)}, dark min ${minDark.toFixed(3)}:1`);
})().catch(e=>{console.error(e);process.exitCode=1;});
