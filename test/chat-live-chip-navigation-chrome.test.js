'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),http=require('http');
const h=require('openvibe-shared/browser-harness');
if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){console.log('chat-live-chip-navigation-chrome: skipped (no Chrome)');process.exit(0)}
const root=path.join(__dirname,'..');
const src=fs.readFileSync(path.join(root,'public/js/chat.js'),'utf8');
const start=src.indexOf('function _chatHopWouldEndBroadcast()');
const end=src.indexOf('// Render a "Also live:" hop bar',start);
const hop=src.slice(start,end);
const chatPage=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><nav class="openvibe-navbar">OV Live</nav><main><span class="chat-stream-badge" data-channel="alex" data-ref="irl" onclick="hopToStreamSlot(this)">Alex · ai mission control</span></main><script>var currentPage='chat';function channelPath(u,r){return '/@'+u+'/'+(r||'')}function navigate(u){const n=document.createElement('nav');n.className='openvibe-navbar';document.body.appendChild(n);history.pushState({},'',u)};window.toast=function(){};${hop};window.hopToStreamSlot=hopToStreamSlot;</script></body></html>`;
const channelPage='<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><nav class="openvibe-navbar">OV Live</nav><main>@alex/irl</main></body></html>';
const server=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end(req.url.startsWith('/@alex/irl')?channelPage:chatPage)});
(async()=>{await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ov-live-chip-'));const b=await h.launch({tmpDir:tmp});try{const p=await h.openPage(b,await b.newContext(),{width:390,height:844});await p.goto(`http://127.0.0.1:${server.address().port}/chat`,{maxMs:5000});await p.evaluate('document.querySelector(".chat-stream-badge").click()');await p.evaluate('new Promise(r=>setTimeout(r,300))');const out=JSON.parse(await p.evaluate(`JSON.stringify({url:location.pathname,navs:document.querySelectorAll('.openvibe-navbar').length})`));assert.strictEqual(out.url,'/@alex/irl');assert.strictEqual(out.navs,1,JSON.stringify(out));console.log('chat-live-chip-navigation-chrome: the live chip navigates to the channel with one navbar at 390 px');}finally{await b.close();server.close();fs.rmSync(tmp,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exit(1)});
