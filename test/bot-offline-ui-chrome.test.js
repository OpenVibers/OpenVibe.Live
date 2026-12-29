'use strict';
// Actual fragment + display script and CSS, fake status feed and a locally drawn fake panel. No real robots.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { afterPaint, gotoReady } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('bot-offline-ui-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const panel = read('public/fragments/channel.html').match(/<section id="ch-bot-section"[\s\S]*?<\/section>/)[0];
// Offline and folded the robot takes no room (12-28): one line in the channel's menu opens it.
const item = read('public/fragments/channel.html').match(/<button class="ch-more-item" type="button" id="ch-menu-robot"[\s\S]*?<\/button>/)[0];
const apply = read('public/js/app-channel.js').match(/\nfunction _applyBotEmbed\(botEmbed, username\) \{[\s\S]*?\n\}\n/)[0];
const base = (port, theme) => `<!doctype html><html data-ov-look="${theme}" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/channel.css"><style>
:root { --bg-primary: ${theme === 'light' ? '#f6f7fa' : '#10131d'}; --bg-card: ${theme === 'light' ? '#fff' : '#181d2b'}; --bg-secondary: var(--bg-card); --text-primary: ${theme === 'light' ? '#182033' : '#edf0f6'}; --text-secondary: ${theme === 'light' ? '#4d566b' : '#b2bdd1'}; --border: ${theme === 'light' ? '#cbd2df' : '#394253'}; --accent:#0282bd; --navbar-h:0px; color-scheme:${theme}; } body{background:var(--bg-primary);color:var(--text-primary);margin:0} .fixture-shell{max-width:1100px;margin:12px auto;padding:0 8px}.fixture-video{aspect-ratio:16/9;display:grid;place-items:center;background:linear-gradient(145deg,#203753,#101522);color:white;border-radius:12px;font-weight:700}.fixture-info{padding:12px;background:var(--bg-card)} .fixture-info h2{margin:0 0 6px;font-size:1.1rem}
</style></head><body><main class="fixture-shell"><section id="page-channel" class="page active ch-is-live"><div class="stream-layout"><div class="stream-main"><div id="video-container" class="video-container fixture-video"><span>Stream preview</span><div class="video-overlay"></div><div id="ch-bot-overlay-slot" class="ch-bot-overlay-slot" hidden></div></div>${panel}<details id="ch-more" open>${item}</details><div id="ch-info-bar" class="ch-info-bar fixture-info"><h2>Building a little rover</h2><p>A synthetic channel description.</p></div></div><aside class="chat-sidebar"><header class="chat-header">Stream chat</header></aside></div></section></main>
<script>
window.disposers=[]; window.ov={scope:()=>({onDispose:fn=>disposers.push(fn)})}; var _botEmbedStop=null,_botSetupStop=null,currentUser=null;
window.api=async()=>{throw Error('Fixture cannot access a service')};
let observer=null, timer=null; const realSet=setTimeout.bind(window), realClear=clearTimeout.bind(window);
window.setTimeout=(fn,ms,...args)=>{if(ms>=599990&&ms<=600000){const id=realSet(()=>{},2147483647);timer={id,fn,args};return id;}return realSet(fn,ms,...args);};
window.clearTimeout=id=>{if(timer&&timer.id===id)timer=null;realClear(id);};
window.advanceGrace=()=>{if(!timer)return false;const p=timer;timer=null;realClear(p.id);p.fn(...p.args);return true;};
window.WebSocket=class{constructor(){observer=this;this.sent=[];realSet(()=>this.onopen&&this.onopen(),0);}send(v){this.sent.push(v);}close(){if(this.onclose)this.onclose({code:1000});}};
window.fixtureStatus=online=>observer&&observer.onmessage({data:JSON.stringify({type:'robot_state',state:{robot_id:'rob_fixture123',online}})});
</script><script src="/bot-embed.js"></script><script>${apply}
const embed={robot_id:'rob_fixture123', robot_name:'Fixture Rover', controls_mode:'panel',url:'http://localhost:${port}/panel/rob_fixture123/embed'};
BotEmbed.writeChoice(window,'fixture',embed.robot_id,'panel');_applyBotEmbed(embed,'fixture');
</script></body></html>`;
const fakePanel = '<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:18px;background:#222a3b;color:white;font:16px system-ui}h2{font-size:18px}p{line-height:1.4} .tile{padding:12px;background:#2f394b;border-radius:10px}</style><h2>Fake robot panel</h2><p class="tile">Synthetic viewer display only. No device actions.</p><p>Robot information and panel appear here.</p><script>addEventListener(\'message\',e=>{if(e.source===parent&&e.data===\'refuse\')parent.postMessage({type:\'ov-bot-embed-refused\',robot_id:\'rob_fixture123\'},\'*\');});</script>';
const server = http.createServer((req,res)=>{
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-src http://localhost:*; connect-src 'none'; img-src 'self' data:");
    const assets={'/style.css':['text/css','public/css/style.css'],'/channel.css':['text/css','public/css/features/channel.css'],'/bot-embed.js':['application/javascript','public/js/bot-embed.js']};
    if(assets[req.url]){const [type,file]=assets[req.url];res.setHeader('Content-Type',type);return res.end(read(file));}
    res.setHeader('Content-Type','text/html');
    if(req.url.startsWith('/panel/'))return res.end(fakePanel);
    return res.end(base(server.address().port,req.url.includes('light')?'light':'dark'));
});
const facts = p=>p.evaluate(`(()=>{const row=document.getElementById('ch-bot-offline-row'),b=document.getElementById('ch-bot-offline-show'),video=document.getElementById('video-container'),box=document.getElementById('ch-bot-container'),section=document.getElementById('ch-bot-section');const menu=document.getElementById('ch-menu-robot');return { menu:!menu.hidden&&menu.textContent.trim(), room:section.getBoundingClientRect().height, row:!row.hidden&&row.getClientRects().length>0, rowHeight:row.getBoundingClientRect().height, buttonHeight:b.getBoundingClientRect().height, label:b.textContent, expanded:b.getAttribute('aria-expanded'), focused:document.activeElement===b, text:row.textContent, frame:!!box.querySelector('iframe'), videoTop:video.getBoundingClientRect().top, scrollWidth:document.documentElement.scrollWidth, sectionHeight:section.getBoundingClientRect().height, mode:_applyBotEmbed.mode, infoTop:document.getElementById('ch-info-bar').getBoundingClientRect().top};})()`);
const shot = async(p,name)=>{if(!process.env.OV_BOT_OFFLINE_SHOTS)return;fs.mkdirSync(process.env.OV_BOT_OFFLINE_SHOTS,{recursive:true});fs.writeFileSync(path.join(process.env.OV_BOT_OFFLINE_SHOTS,`${name}.png`),Buffer.from((await p.send('Page.captureScreenshot',{format:'png'})).data,'base64'));};
const keyEnter = async (p,id='ch-bot-offline-show')=>{await p.evaluate(`document.getElementById('ch-more').open=true;document.getElementById('${id}').focus()`);await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',windowsVirtualKeyCode:13});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});await afterPaint(p,['#ch-bot-section']);};
(async()=>{
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ov-bot-quiet-'));
    const browser=await h.launch({tmpDir:tmp,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost']});
    try{
        for(const width of [390,1280])for(const theme of ['dark','light']){
            const context=await browser.newContext(),p=await h.openPage(browser,context,{width,height:width===390?844:900});const url=`http://127.0.0.1:${server.address().port}/?${theme}`;
            await gotoReady(p,url,{mounted:'#video-container'});const init=await facts(p);
            await p.evaluate('fixtureStatus(false)');await afterPaint(p,['#ch-bot-section']);let f=await facts(p);
            assert.ok(!f.row&&f.room===0&&!f.frame,`${width}/${theme} an offline robot takes no room: ${JSON.stringify(f)}`);
            assert.equal(f.menu,'Fixture Rover (offline)','and is one line in the menu');
            assert.ok(Math.abs(f.videoTop-init.videoTop)<=1&&f.scrollWidth<=width);
            if(theme==='dark')await shot(p,`offline-${width}`);
            await keyEnter(p,'ch-menu-robot');f=await facts(p);assert.equal(f.expanded,'true',JSON.stringify(f));assert.equal(f.label,'Hide');assert.ok(f.row&&f.rowHeight<=50&&f.buttonHeight>=44&&f.text.includes('Fixture Rover')&&f.text.includes('offline')&&!f.menu);assert.ok(f.frame&&f.focused,'the menu opens the panel with its row, and the focus is on Hide');
            await p.evaluate('fixtureStatus(true);fixtureStatus(false)');assert.equal(await p.evaluate('advanceGrace()'),false,'manual open wins');f=await facts(p);assert.ok(f.frame&&f.expanded==='true');
            await keyEnter(p);f=await facts(p);assert.equal(f.expanded,'false');assert.ok(!f.frame&&!f.row&&f.menu,'Hide: no room again');
            await p.evaluate('fixtureStatus(true)');f=await facts(p);assert.ok(f.row&&!f.frame&&!f.menu,'manual close wins online: the row stays, to open it again');
            // A new visit without an explicit open/close choice reacts to status automatically.
            await gotoReady(p,url,{mounted:'#video-container'});if(theme==='light')await p.evaluate(`document.documentElement.dataset.ovMotion='off'`);
            await p.evaluate('fixtureStatus(false)');const folded=await facts(p);await p.evaluate('fixtureStatus(true)');await afterPaint(p,['#ch-bot-section']);const online=await facts(p);
            assert.ok(!online.row&&online.frame&&online.mode==='panel',`${width}/${theme} auto-open as before: ${JSON.stringify(online)}`);
            assert.ok(Math.abs(online.videoTop-folded.videoTop)<=1&&online.scrollWidth<=width,'video does not jump');
            if(theme==='dark')await shot(p,`online-${width}`);
            await p.evaluate('fixtureStatus(false)');const grace=await facts(p);assert.ok(grace.frame&&grace.expanded==='true'&&grace.text.includes('Last seen'));
            assert.equal(await p.evaluate('advanceGrace()'),true);await afterPaint(p,['#ch-bot-section']);const after=await facts(p);
            assert.ok(!after.row&&after.menu&&!after.frame&&after.expanded==='false'&&Math.abs(after.videoTop-folded.videoTop)<=1);
            console.log(`bot-offline-ui-chrome ${width}/${theme}: offline row ${folded.rowHeight}px, video top ${folded.videoTop}→${online.videoTop}→${after.videoTop}, keyboard + grace passed`);
            await context.dispose();
        }
        {
            // Bot's frame refuses this channel for a viewer while the row says offline and when it was last seen. That
            // status is no longer this page's to show: a redraw (a turn of the phone, a new choice) must not bring it back.
            const context=await browser.newContext(),p=await h.openPage(browser,context,{width:1280,height:900});
            await gotoReady(p,`http://127.0.0.1:${server.address().port}/?dark`,{mounted:'#video-container'});
            await p.evaluate('fixtureStatus(true);fixtureStatus(false)');await afterPaint(p,['#ch-bot-section']);
            let f=await facts(p);assert.ok(f.row&&f.frame&&f.text.includes('Last seen'),`offline in its grace before the refusal: ${JSON.stringify(f)}`);
            await p.evaluate('window.lateStatus=observer.onmessage');   // the status socket's handler, for a message that arrives after
            await h.eventually(async()=>assert.equal(await p.evaluate(`(()=>{const s=document.getElementById('ch-bot-section'),fr=document.querySelector('#ch-bot-container iframe');if(!s.hidden&&fr)fr.contentWindow.postMessage('refuse','*');return s.hidden;})()`),true,'the frame refused'),{timeout:10000,every:25});
            f=await facts(p);assert.ok(!f.row,`refused: no row: ${JSON.stringify(f)}`);
            for(let i=0;i<2;i++){
                await p.evaluate('_applyBotEmbed.render()');await afterPaint(p,['#ch-bot-section']);f=await facts(p);
                assert.ok(!f.row,`redraw ${i+1} after the refusal shows no stale row: ${JSON.stringify(f)}`);
                assert.equal(await p.evaluate(`document.getElementById('page-channel').classList.contains('ch-bot-presence-row')||document.getElementById('ch-bot-section').classList.contains('ch-bot-offline-folded')`),false);
            }
            await p.evaluate(`lateStatus({data:JSON.stringify({type:'robot_state',state:{robot_id:'rob_fixture123',online:false}})})`);assert.equal(await p.evaluate('advanceGrace()'),false,'a late status after the refusal starts no fold');
            await p.evaluate('_applyBotEmbed.render()');f=await facts(p);assert.ok(!f.row,`a late status after the refusal shows nothing: ${JSON.stringify(f)}`);
            console.log('bot-offline-ui-chrome refused: the row stays gone after redraws and a late status');
            await context.dispose();
        }
    }finally{await browser.close();server.close();fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exit(1)});
