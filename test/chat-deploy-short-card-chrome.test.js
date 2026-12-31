'use strict';
// The short notice for an empty visitor-news list: real renderer and CSS, data-only browser.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
if (!h.findChrome() || process.env.OV_SKIP_BROWSER === '1') {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('chat-deploy-short-card-chrome: skipped (no Chrome)'); process.exit(0);
}
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const src = read('public/js/chat.js');
const pick = (re) => { const m = re.exec(src); assert.ok(m, String(re)); return m[0]; };
const code = [read('public/js/deploy-news.js'), pick(/function _deployCss\(\) \{[\s\S]*?\n\}/),
    pick(/function _chatActionBtn\(cls, icon, label\) \{[\s\S]*?\n\}/),
    pick(/function _deployVisible\(commits\) \{[\s\S]*?\n\}/), pick(/function renderDeployCard\(data, opts = \{\}\) \{[\s\S]*?\n\}/)].join('\n');
const setup = `
const _deployFiles={held:new Set()}; function _deployAskFiles(list){if(list.length)throw Error('fixture never reads commit information');}
function getChatEl(){return {messages:document.querySelector('main')};} function _parseMsgTime(v){return new Date(v);} function _deployTime(){return '12:00';}
function _broadcastingHere(){return false;} function _chatRowReply(){} function _chatEventReply(){return null;} function _chatReplyAlias(){}
function _deploySummary(){throw Error('a short card asks for no summary');} function scrollChat(){} const _chatUserScrolledUp=false;
window.clicks=0; document.addEventListener('click',e=>{if(e.target.closest('.chat-deploy-reload')){e.preventDefault();e.stopImmediatePropagation();window.clicks++;}},true);
const data={id:1,commits:[],fresh:['a'.repeat(40)],first_at:'2026-12-31T12:00:00Z',updated_at:'2026-12-31T12:00:00Z'};
`;
(async()=>{
    const browser=await h.launch({tmpDir:fs.mkdtempSync(path.join(os.tmpdir(),'ov-short-card-')),args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280]) for(const mode of ['dark','light']) {
            const p=await h.openPage(browser,await browser.newContext(),{width,height:844});
            try {
                const palette=mode==='dark'?'--bg:#0b1220;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3;--accent:#3b82f6;--on-accent:#fff':'--bg:#f6f8fb;--text-primary:#0f172a;--text-secondary:#334155;--text-muted:#5b6b82;--accent:#2563eb;--on-accent:#fff';
                const html=`<!doctype html><html data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><style>:root{${palette};--ov-move:0}body{margin:0;padding:12px;background:var(--bg);font:16px system-ui}main{max-width:640px;display:flex;flex-direction:column}</style></head><body><main></main><script>${setup}${code}\nrenderDeployCard(data,{live:true});</script></body></html>`;
                await p.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
                const where=width+' '+mode;
                const out=await p.evaluate(`(()=>{const main=document.querySelector('main'), card=main.firstElementChild; if(!card)return null;
                    const button=card.querySelector('.chat-deploy-reload'), b=button.getBoundingClientRect(), r=card.getBoundingClientRect();
                    const before=card.textContent; renderDeployCard(data,{live:true}); renderDeployCard({...data,id:2,fresh:[]},{live:true}); renderDeployCard({...data,id:3});
                    return {count:main.children.length,text:before,short:card.classList.contains('chat-deploy-short'),list:!!card.querySelector('ul'),toggle:!!card.querySelector('button.chat-deploy-h'),label:button.getAttribute('aria-label'),rect:b.toJSON(),inside:b.left>=r.left&&b.right<=r.right&&b.top>=r.top&&b.bottom<=r.bottom,wide:document.documentElement.scrollWidth>innerWidth};})()`);
                assert.ok(out,where+' empty live update is drawn');
                assert.equal(out.count,1,where+' duplicate/empty fresh/history controls');
                assert.match(out.text,/Updates shipped/); assert.ok(out.short&&!out.list&&!out.toggle); assert.equal(out.label,'Reload');
                assert.ok(out.rect.width>=44&&out.rect.height>=44&&out.inside&&!out.wide,where+' 44px within card and viewport: '+JSON.stringify(out.rect));
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.equal(await p.evaluate('document.activeElement.className'),'chat-deploy-reload',where+' Reload is first keyboard stop');
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32});
                await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
                await h.eventually(async()=>assert.equal(await p.evaluate('window.clicks'),1,where+' Space emits local intent'));
                if(width===390){const x=out.rect.x+out.rect.width/2,y=out.rect.y+out.rect.height/2;
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]}); await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.equal(await p.evaluate('window.clicks'),2,where+' touch emits local intent'));
                }
                console.log(where+': '+out.rect.width+' × '+out.rect.height+' Reload; one short card, no overflow, keyboard/touch local intent');
            } finally { await p.close(); }
        }
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exit(1);});
