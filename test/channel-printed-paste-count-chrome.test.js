'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const h=require('openvibe-shared/browser-harness');
const {BUILTIN_THEMES}=require('openvibe-shared/builtin-themes');
const {render,base,activationSource}=require('./channel-printed-paste-count.test.js');
const css=['public/css/style.css','public/css/features/channel.css'].map(f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8')).join('\n');
const cards=mode=>[42,undefined].map(views=>render({...base,views},mode).querySelector('a').outerHTML).join('');
(async()=>{
    if(!h.findChrome()){if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('Chrome required');console.log('channel-printed-paste-count-chrome: skipped (no Chrome)');return;}
    const browser=await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});let cells=0;
    try{for(const width of [390,1280])for(const slug of ['paper','vibe']){
        const theme=BUILTIN_THEMES.find(t=>t.slug===slug),vars=Object.entries(theme.variables).map(([k,v])=>k+':'+v).join(';');
        const html=`<!doctype html><html data-theme-mode="${theme.mode}" data-ov-motion="off" style="${vars}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline'"><style>${css}body{margin:0}main{padding:8px}</style><main><div id="ch-pastes-grid" class="ch-vods-grid">${cards('rail')}</div><div class="ch-list-grid">${cards('section')}</div></main><script>${activationSource}</script></html>`;
        const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width,height:900,block:['http://*','https://*']});
        try{
            await p.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
            const state=()=>p.evaluate(`(()=>({slots:[...document.querySelectorAll('[data-ov-paste-ref]')].map(e=>[e.getAttribute('data-ov-view-count'),e.textContent.trim()]),impressions:document.querySelectorAll('[data-ov-view]').length,overflow:document.documentElement.scrollWidth>innerWidth}))()`);
            assert.deepEqual(await state(),{slots:[[null,'42 views'],[null,''],[null,'42 views'],[null,'']],impressions:0,overflow:false});
            await p.evaluate(`Object.defineProperty(navigator,'globalPrivacyControl',{value:true,configurable:true});activatePrintedPasteCounts(document)`);
            assert.deepEqual((await state()).slots,[[null,'42 views'],[null,''],[null,'42 views'],[null,'']]);
            await p.evaluate(`Object.defineProperty(navigator,'globalPrivacyControl',{value:false,configurable:true});Object.defineProperty(navigator,'doNotTrack',{value:'1',configurable:true});activatePrintedPasteCounts(document)`);
            assert.deepEqual((await state()).slots,[[null,'42 views'],[null,''],[null,'42 views'],[null,'']]);
            await p.evaluate(`Object.defineProperty(navigator,'doNotTrack',{value:'0',configurable:true});activatePrintedPasteCounts(document)`);
            const final=await state(),ref='community:paste:fixture-paste';assert.deepEqual(final,{slots:[[ref,'42 views'],[ref,''],[ref,'42 views'],[ref,'']],impressions:0,overflow:false});
            cells++;
        }finally{await p.close();await ctx.dispose();}
    }}finally{await browser.close();}assert.equal(cells,4);console.log('channel-printed-paste-count-chrome: four offline viewport/theme fixtures, count-only and opt-out display passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
