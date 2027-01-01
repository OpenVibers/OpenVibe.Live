'use strict';
// The profile Community cards before the optional count painter arrives: actual markup and styles, no tracker loaded.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const h=require('openvibe-shared/browser-harness');
if(!h.findChrome()||process.env.OV_SKIP_BROWSER==='1'){
    if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('Chrome required');
    console.log('channel-paste-view-count-chrome: skipped (no Chrome)');process.exit(0);
}
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
const cut=(src,name)=>{const a=src.search(new RegExp(`^function ${name}\\(`,'m'));assert.ok(a>=0,name);const one=src.slice(a,src.indexOf('\n',a));return one.endsWith('}')?one:src.slice(a,src.indexOf('\n}',a)+2);};
const app=read('public/js/app.js'), channel=read('public/js/app-channel.js');
const ctx=vm.createContext({navigator:{},esc:s=>String(s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;'),pasteHref:s=>'/p/'+s,timeAgo:()=> '1m ago',_cardAiHTML:()=>''});
vm.runInContext([cut(app,'ovViewAttr'),cut(app,'pasteViewAttr'),cut(channel,'_channelPasteCardHTML')].join('\n'),ctx);
const rows=[{slug:'zero-fixture',views:0,title:'Zero views'},{slug:'known-fixture',views:12345,title:'Known views'},{slug:'picture-fixture',type:'screenshot',views:1,title:'Picture views'},{slug:'unknown-fixture',title:'Unknown views'}];
const markup=rows.map(r=>ctx._channelPasteCardHTML({...r,created_at:1,visibility:'public'},false)).join('');
const css=read('public/css/features/channel.css');
const local=css.slice(css.indexOf('#ch-pastes-grid {'),css.indexOf('.mic-only-visual {'));
const meta=/\.ch-paste-meta\s*\{[^}]*\}/.exec(read('public/css/style.css'))[0];
(async()=>{
    const browser=await h.launch({tmpDir:fs.mkdtempSync(path.join(os.tmpdir(),'ov-profile-count-')),args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280])for(const mode of ['dark','light']){
            const p=await h.openPage(browser,await browser.newContext(),{width,height:844});
            try{
                const palette=mode==='dark'?'--bg-card:#111a2c;--bg-tertiary:#162034;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3;--border:#1f2d47;--accent:#3b82f6':'--bg-card:#fff;--bg-tertiary:#edf1f6;--text-primary:#0f172a;--text-secondary:#334155;--text-muted:#5b6b82;--border:#d5dde8;--accent:#2563eb';
                const html=`<!doctype html><html data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><style>:root{${palette};--ov-move:0}body{margin:0;padding:12px;background:var(--bg-tertiary);font:16px system-ui}.muted{color:var(--text-secondary)}${local}${meta}</style></head><body><main id="ch-pastes-grid">${markup}</main><script>window.actions=[];document.addEventListener('click',e=>{const a=e.target.closest('a');if(a){e.preventDefault();window.actions.push(a.dataset.paste);}});</script></body></html>`;
                await p.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
                const where=width+' '+mode;
                const out=await p.evaluate(`(()=>({wide:document.documentElement.scrollWidth>innerWidth,cards:[...document.querySelectorAll('.ch-paste-card')].map(a=>{const c=a.querySelector('[data-ov-view-count]'),r=a.getBoundingClientRect(),n=c?.getBoundingClientRect();return{ref:a.getAttribute('data-ov-view'),count:c?.textContent.trim(),value:c?.getAttribute('data-ov-views'),one:a.querySelectorAll('[data-ov-view-count]').length,rect:r.toJSON(),inside:n&&n.left>=r.left&&n.right<=r.right&&n.top>=r.top&&n.bottom<=r.bottom};})}))()`);
                assert.equal(out.cards.length,4);assert.equal(out.wide,false,where+' no sideways scroll');
                assert.deepStrictEqual(out.cards.map(c=>[c.ref,c.count,c.value,c.one]),rows.map((r,i)=>['community:paste:'+r.slug,i===3?'':String(r.views),i===3?null:String(r.views),1]),where+' one inherited count place per card');
                for(const c of out.cards)assert.ok(c.inside&&c.rect.width>=44&&c.rect.height>=44,where+' count fits and link meets 44px');
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.equal(await p.evaluate('document.activeElement.dataset.paste'),'zero-fixture',where+' keyboard focus remains on the card');
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                await h.eventually(async()=>assert.deepStrictEqual(await p.evaluate('window.actions'),['zero-fixture'],where+' Enter gives one local link intent'));
                if(width===390){const r=out.cards[1].rect,x=r.x+r.width/2,y=r.y+r.height/2;await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await h.eventually(async()=>assert.deepStrictEqual(await p.evaluate('window.actions'),['zero-fixture','known-fixture'],where+' touch gives one local link intent'));}
                console.log(where+': 4 cards, count stays inside, smallest '+Math.min(...out.cards.map(c=>c.rect.width))+' × '+Math.min(...out.cards.map(c=>c.rect.height))+', no overflow, keyboard/touch local intent');
            }finally{await p.close();}
        }
    }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
