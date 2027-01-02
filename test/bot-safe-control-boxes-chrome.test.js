'use strict';
// The actual visual sender with Live's existing control styles, on a local synthetic document.
// No iframe messages, playback, accounts, robot API, or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root,file),'utf8');
const code = read('public/js/bot-embed.js');
const styles = ['public/css/style.css','public/css/features/channel.css','public/css/features/pip.css'].map(read).join('\n');
if (process.env.OV_SKIP_BROWSER === '1') { console.log('bot-safe-control-boxes-chrome: explicitly skipped'); process.exit(0); }
assert.ok(h.findChrome(), 'Chrome is required for the visual geometry check');
(async () => {
    const browser = await h.launch({ args: ['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
        for (const width of [390,1280]) for (const id of ['paper','vibe']) {
            const ctx = await browser.newContext();
            const page = await h.openPage(browser,ctx,{width,height:800,block:['http://*','https://*']});
            try {
                const theme=BUILTIN_THEMES.find(t=>t.id===id);
                const vars=Object.entries(theme.variables).map(([k,v])=>k+':'+v).join(';');
                const html=`<!doctype html><html data-ov-motion="off" style="${vars}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>${styles}</style><style>body{margin:0} #fixture{position:relative;width:100%;height:340px} #video-container{position:relative;width:100%;height:300px;isolation:isolate;overflow:hidden} #mock-frame{position:absolute;inset:5px 8px 18px;pointer-events:none} .unmute-pill,.ov-pip-tab{animation:none!important}.ov-pip{left:auto;right:8px;top:26px;width:${width===390?90:190}px;height:80px;transform:none;opacity:1}</style></head><body><div id="fixture"><div id="video-container"><div id="mock-frame"></div><div class="unmute-overlay"><span class="unmute-pill">Tap for sound</span></div><div class="ov-pip"><button class="ov-pip-tab">Return</button></div><button class="ov-player-pip" hidden>Picture in picture</button></div></div></body></html>`;
                await page.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
                await page.evaluate(code);
                await page.evaluate(`(() => { const player = document.querySelector('#video-container'), frame=document.querySelector('#mock-frame'); window.sent=[]; window.safe = BotEmbed.safeAreaSender({frame,player,win:window,bottom:()=>64,send:m=>sent.push(m)}); safe.send(); })()`);
                async function check(selectors) {
                    const result=await page.evaluate(`(() => {const f=document.querySelector('#mock-frame').getBoundingClientRect();return {sent:sent.at(-1),rects:${JSON.stringify(selectors)}.map(s=>{const r=document.querySelector(s).getBoundingClientRect();return [Math.max(r.left,f.left)-f.left,Math.max(r.top,f.top)-f.top,Math.min(r.right,f.right)-f.left,Math.min(r.bottom,f.bottom)-f.top]})}})()`);
                    assert.equal(result.sent.bottom,64);
                    assert.equal(result.sent.boxes.length, selectors.length,`${width} ${id} visible boxes`);
                    result.rects.forEach((r,i)=>{const b=result.sent.boxes[i];assert.ok(b.x <= r[0] && r[0] < b.x+1 && b.y <= r[1] && r[1] < b.y+1 && b.x+b.w >= r[2] && b.x+b.w < r[2]+1 && b.y+b.h >= r[3] && b.y+b.h < r[3]+1, `covers actual clipped rect ${r} with ${JSON.stringify(b)}`);});
                }
                await check(['.unmute-pill','.ov-pip']);
                await page.evaluate("document.querySelector('.ov-pip').style.right='30px'; safe.send();");
                await check(['.unmute-pill','.ov-pip']);
                await page.evaluate("document.querySelector('.unmute-overlay').remove(); document.querySelector('.ov-pip').classList.add('is-tucked','is-tucked-right'); safe.send();");
                await check(['.ov-pip-tab']);
                await page.evaluate("document.querySelector('.ov-pip').classList.add('is-popped'); safe.send();");
                await check([]);
                const count=await page.evaluate("sent.length"); await page.evaluate("safe.send();"); assert.equal(await page.evaluate("sent.length"),count);
                console.log(width,id,'original/moved/tucked/absent controls pass');
            } finally { await page.close(); await ctx.dispose(); }
        }
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
