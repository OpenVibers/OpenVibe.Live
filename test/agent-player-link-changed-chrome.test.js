'use strict';
// Neutral local markup uses the page/embed's actual state classes and player, without a media source or connection.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const css = read('public/css/features/agent-stream.css');
const player = read('public/js/agent-player.js');
const html = (embed, theme) => {
    const prefix = embed ? 'agent-embed-' : 'agent-';
    return `<!doctype html><html data-theme-mode="${theme}" data-ov-motion="off"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:16px sans-serif;--border:#777;--radius:10px}*{box-sizing:border-box} ${css}</style></head><body class="${embed ? 'agent-embed' : ''}"><main class="${embed ? 'agent-embed-frame' : 'agent-page'}"><div id="stage" class="${embed ? 'agent-embed-media' : 'agent-stage'}"><div id="placeholder" style="position:absolute;inset:0;background:#ececec"></div><div id="state" class="${prefix}state" hidden></div><div id="curtain" class="${prefix}curtain">Private screen</div><div class="agent-overlay">Neutral overlay</div></div></main><script>window.WebSocket=class{constructor(){window.fake=this;this.handlers={}} addEventListener(k,f){this.handlers[k]=f} close(){} send(){throw Error('No real sends')}};</script><script>${player}</script><script>window.localPlayer=AgentPlayer.create({streamId:1,video:document.getElementById('placeholder'),state:document.getElementById('state'),curtain:document.getElementById('curtain')});</script></body></html>`;
};
(async () => {
    const browser = await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for (const width of [390,1280]) for (const theme of ['light','dark']) for (const embed of [false,true]) {
            const context = await browser.newContext(), p = await h.openPage(browser, context, {width,height:844,block:['http://*','https://*']});
            const label = `${width} ${theme} ${embed?'embed':'page'}`;
            try {
                if (width === 390) await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                await p.goto('data:text/html;base64,' + Buffer.from(html(embed,theme)).toString('base64'));
                await p.evaluate('window.fake.handlers.close({code:4003})');
                const state = await p.evaluate(`(() => { const s=document.getElementById('state'), c=document.getElementById('curtain'), b=s.getBoundingClientRect(), r=document.getElementById('stage').getBoundingClientRect(); return {text:s.textContent,shown:!s.hidden,curtain:!c.hidden,top:document.elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2)?.id,background:getComputedStyle(s).backgroundColor,inside:b.left>=r.left&&b.right<=r.right&&b.top>=r.top&&b.bottom<=r.bottom,overflow:document.documentElement.scrollWidth>innerWidth}; })()`);
                assert.deepEqual(state, {text:"This stream's link changed",shown:true,curtain:true,top:'state',background:'rgb(7, 8, 10)',inside:true,overflow:false},label);
                await p.evaluate(`document.getElementById('curtain').hidden=true`);
                assert.equal(await p.evaluate(`(() => {const r=document.getElementById('stage').getBoundingClientRect();return document.elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2).id})()`),'state',label+' with curtain hidden');
                console.log(label+' terminal message visible, opaque and within stage');
            } finally { await p.close(); await context.dispose(); }
        }
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exit(1)});
