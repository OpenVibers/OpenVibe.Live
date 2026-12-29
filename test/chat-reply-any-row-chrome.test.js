'use strict';
// All rows use the same reply controls. The owner, 12-20 ("doesn't always use my set display name … throughout") and the review of #1661: a reply names the
// person the way their chat row does. Real Chromium, Live's own chat page and renderers with local history: for a person
// with a display name, one without and a relayed person, Reply from the row's quick button and Reply from the name's menu
// both say the row's name in the reply bar (or the shared box), never the bare handle.
//   node test/chat-reply-names-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');
const sharedFiles = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-reply-names-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '../public');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const feature = JSON.parse(read('features.json')).features;
const asset = (src) => src.endsWith('.css') ? '<link rel="stylesheet" href="' + src + '">' : '<script src="' + src + '"></script>';
const deps = [...feature.chatAiMark.css, ...feature.chatAiMark.js].map(asset).join('');
const coreFiles = ['/js/chat-spoilers.js', '/js/chat-shared.js', '/js/chat-core.js', '/js/chat.js', '/js/deploy-news.js'];
const page = '<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/css/style.css">' + deps
    + '<script src="/fixture-app.js"></script></head><body><section id="page-chat" class="page active">' + read('fragments/chat.html')
    + '</section><div id="fcw-messages"></div><div class="fcw-input-area"><textarea id="fcw-chat-input" maxlength="500"></textarea></div>' + ['/css/chat-shared.css', ...coreFiles, '/js/app-chatpage.js'].map(asset).join('')
    + '<script>chatSettings.showBadges = false; chatSettings.chatTermChips = false; loadChatPage();</script></body></html>';
const app = [
    "var currentUser = { id: 99, username: 'viewer', display_name: 'Viewer' }, currentStreamData = null, dvrState = null;",
    "var ovDateText = (d, _x, opts) => d.toLocaleTimeString('en-US', opts);",
    "var esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]);",
    "var api = async (p, opts) => { const r = await fetch('/api' + p, opts); if (!r.ok) throw new Error(p); return r.json(); };",
    "var toast = () => {};",
].join('\n');
const spoiler = '||' + 'hidden words '.repeat(12) + '|| end';
const history = [
    { id: 41, username: 'alexdn', display_name: 'Alex D', user_id: 7, message: 'set name ' + spoiler },
    { id: 42, username: 'plainbob', user_id: 8, message: 'no name set' },
    { id: 43, username: '[Twitch] OtherPerson', display_name: 'Not theirs', role: 'external', source_platform: 'twitch', message: 'relayed ' + spoiler },
].map((m) => ({ ...m, stream_id: null, message_type: 'chat', timestamp: '2026-12-20T10:00:00Z' }));
const paths = new Set([...coreFiles, ...feature.chatAiMark.css, ...feature.chatAiMark.js, '/css/style.css', '/css/chat-shared.css', '/js/app-chatpage.js', '/js/chat-spoilers.js']);
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://test').pathname;
    res.setHeader('Cache-Control', 'no-store');
    if (p === '/chat') { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(page); }
    if (p === '/shared/chat-ai-mark.css' || p === '/shared/chat-ai-mark-client.js') {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        return res.end(fs.readFileSync(sharedFiles.path(path.basename(p))));
    }
    if (p === '/fixture-app.js' || paths.has(p) || /\.(?:js|css)$/.test(p)) {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        return res.end(p === '/fixture-app.js' ? app : paths.has(p) ? read(p.slice(1)) : '');
    }
    if (p === '/api/updates/held') return json(res, {held: []});
    if (p === '/api/chat/global/history') return json(res, { messages: history });
    return json(res, {});
});
const socket = new WebSocketServer({ server, path: '/ws/chat' });
socket.on('connection', () => {});

async function waitFor(p, expr) {
    await p.evaluate(`new Promise((resolve) => {
        const check = () => { if (${expr}) { observer.disconnect(); resolve(true); } };
        const observer = new MutationObserver(check);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        check();
    })`, 5000);
}



// Retry only a touch whose actual CDP delivery landed outside the measured row.
// The result of every correctly delivered gesture must pass on the first attempt.

async function mouseRow(p,sel) {
    const expr=`document.querySelector(${JSON.stringify(sel)})`;
    for(let attempt=0;attempt<4;attempt++) {
        await p.evaluate(`(() => {const row=${expr};const fold=row.closest('details.chat-event-fold');if(fold)fold.open=true;row.scrollIntoView({block:'center',behavior:'instant'});})()`);
        await p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        let pt;
        await h.eventually(async()=>{
            const r=await p.evaluate(`(() => {const row=${expr};row.focus({preventScroll:true});const q=row.getBoundingClientRect();return{x:q.left+Math.min(30,q.width/2),y:q.top+q.height/2};})()`);
            await p.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:r.x,y:r.y});
            pt=await p.evaluate(`(() => {const b=${expr}.querySelector(':scope > .chat-msg-actions .chat-reply-btn'),q=b.getBoundingClientRect(),t=document.elementFromPoint(q.x+q.width/2,q.y+q.height/2);return {x:q.x+q.width/2,y:q.y+q.height/2,hit:b.contains(t),actual:t?.className,active:document.activeElement?.className,rect:q.toJSON()};})()`);
            assert.ok(pt.hit,sel+' button hit target '+JSON.stringify(pt));
        });
        await p.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:pt.x,y:pt.y});
        // Native focus can scroll a nested pane between press and release. Observe the
        // complete click, not merely mousedown; never retry a click delivered to the button.
        await p.evaluate(`(() => {const b=${expr}.querySelector(':scope > .chat-msg-actions .chat-reply-btn');
            b.focus({preventScroll:true}); const q=b.getBoundingClientRect();
            window.__replyMouseProbe={down:false,up:false,click:false,x:q.x+q.width/2,y:q.y+q.height/2};
            const clean=new AbortController();window.__replyMouseStop=()=>clean.abort();
            for(const [event,key] of [['mousedown','down'],['mouseup','up'],['click','click']]){
                document.addEventListener(event,e=>{window.__replyMouseProbe[key]=b.contains(e.target);
                    if(!b.contains(e.target)){e.preventDefault();e.stopImmediatePropagation();}}, {capture:true,signal:clean.signal});
            }
        })()`);
        const dest=await p.evaluate('window.__replyMouseProbe');
        await p.send('Input.dispatchMouseEvent',{type:'mousePressed',x:dest.x,y:dest.y,button:'left',clickCount:1});
        await p.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:dest.x,y:dest.y,button:'left',clickCount:1});
        const delivered=await p.evaluate('window.__replyMouseStop();window.__replyMouseProbe');
        if(delivered.down && delivered.up){assert.equal(delivered.click,true,sel+' complete press produced a button click');return attempt;}

    }
    assert.fail(sel+' actual mouse press never reached the measured button');
}
async function touchRow(p, sel, hold = false) {
    const expr = `document.querySelector(${JSON.stringify(sel)})`;
    await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
    // A swipe, a long press and a cancelled touch press nothing: any click while touching is held and fails the test.
    await p.evaluate(`(() => {window.__replyTouchClicks=[];const stop=new AbortController();window.__replyTouchClickStop=()=>stop.abort();
        document.addEventListener('click',e=>{window.__replyTouchClicks.push(String(e.target.className||e.target.tagName));e.preventDefault();e.stopImmediatePropagation();},{capture:true,signal:stop.signal});})()`);
    for(let attempt=0;attempt<4;attempt++) {
        await p.evaluate(`(() => {document.activeElement.blur(); ${expr}.scrollIntoView({block:'center',behavior:'instant'});})()`);
        await p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        const point=await p.evaluate(`(() => {const row=${expr},r=row.getBoundingClientRect();for(const dx of [20,35,60,90,110]){const x=r.left+dx,y=r.top+r.height/2,t=document.elementFromPoint(x,y);if(t&&row.contains(t)&&!t.closest('button,input,textarea,summary,.chat-user,.chat-name'))return{x,y};}return null;})()`);
        // A slow machine can still be laying the list out here: measure again, and only the last try decides.
        if(!point&&attempt<3) { await new Promise(r=>setTimeout(r,250)); continue; }
        assert.ok(point,sel+' reachable touch row');
        await p.evaluate(`(() => {window.__replyTouchStarted=null;const expected=${expr};document.addEventListener('touchstart',e=>{window.__replyTouchStarted=expected.contains(e.target);},{capture:true,once:true});})()`);
        await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
        await h.eventually(async()=>assert.notEqual(await p.evaluate('window.__replyTouchStarted'),null,sel+' browser delivered touchstart'));
        // A touch that began on another row is cancelled, not lifted: lifting it is a tap, and that tap would press
        // whatever is there (the deploy card's header folds it to one line, a card's link leaves the page).
        if(!await p.evaluate('window.__replyTouchStarted')) { await p.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]}); continue; }
        if(hold) await new Promise(r=>setTimeout(r,550));
        else {
            await p.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:point.x+25,y:point.y}]});
            await p.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:point.x+64,y:point.y}]});
        }
        await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        await p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        assert.deepStrictEqual(await p.evaluate('window.__replyTouchClickStop();window.__replyTouchClicks'),[],sel+' touch pressed nothing');
        return attempt;
    }
    assert.fail(sel+' actual touch never reached the measured row');
}
// A hold opens the reply, and the reply bar can move the list under the finger (CI, 12-28: the lift's click pressed a
// recording's title, a fold's summary, the deploy card). Here the list is moved on purpose: the click after that hold
// presses nothing wherever it lands, and the next plain tap on the same spot still presses.
async function holdThenMoved(p) {
    const sel='[data-stream-ev-id="62"]', expr=`document.querySelector(${JSON.stringify(sel)})`;
    await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
    await p.evaluate(`(() => {clearChatReply();document.activeElement.blur();${expr}.scrollIntoView({block:'center',behavior:'instant'});})()`);
    await p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    const point=await p.evaluate(`(() => {const row=${expr},r=row.getBoundingClientRect();for(const dx of [20,35,60,90,110]){const x=r.left+dx,y=r.top+r.height/2,t=document.elementFromPoint(x,y);if(t&&row.contains(t)&&!t.closest('button,input,textarea,summary,.chat-user,.chat-name'))return{x,y};}return null;})()`);
    assert.ok(point,sel+' reachable for a hold');
    await p.evaluate(`(() => {window.__heldClicks=[];const stop=new AbortController();window.__heldStop=()=>stop.abort();
        document.addEventListener('click',e=>{window.__heldClicks.push(String(e.target.className||e.target.tagName));e.preventDefault();e.stopImmediatePropagation();},{capture:true,signal:stop.signal});})()`);
    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
    await h.eventually(async()=>assert.equal(await p.evaluate('_chatReplyTo?.ref?.id'),'stream:62','hold opens reply'));
    // A message arriving above it moves the row down, as the reply bar or a new line does.
    const under=await p.evaluate(`(() => {const row=${expr},box=getChatEl().messages;let top=row;while(top.parentElement&&top.parentElement!==box)top=top.parentElement;
        const before=row.getBoundingClientRect().top,m=buildChatMessageEl({id:95,username:'Fixture',message:'arrived while holding',message_type:'chat',timestamp:'2026-12-20T10:00:00Z'},{isGlobal:true});
        m.style.minHeight=(row.getBoundingClientRect().height+60)+'px'; box.insertBefore(m,top); const t=document.elementFromPoint(${point.x},${point.y});
        return {moved:row.getBoundingClientRect().top!==before,outside:!!t&&!row.contains(t),t:String(t?.className||t?.tagName)};})()`);
    assert.ok(under.moved && under.outside,'another row is under the finger '+JSON.stringify(under));
    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    assert.deepStrictEqual(await p.evaluate('window.__heldClicks'),[],'the lift after a hold pressed nothing (under the finger: '+under.t+')');
    assert.equal(await p.evaluate('_chatReplyTo?.ref?.id'),'stream:62','the hold keeps its reply');
    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await h.eventually(async()=>assert.equal((await p.evaluate('window.__heldClicks')).length,1,'a plain tap after it still presses'));
    await p.evaluate(`window.__heldStop();clearChatReply();document.querySelector('[data-msg-id="95"]').remove()`);
    await p.send('Emulation.setTouchEmulationEnabled',{enabled:false});
}
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-chat-any-reply-')),
        args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
    try {
        for (const width of [340,390,1280]) for (const theme of ['light','dark','black']) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await p.goto(`${base}/chat`, { maxMs: 8000 });
            await waitFor(p, 'document.querySelectorAll(".chat-msg[data-msg-id]").length >= 3');
            const vars = BUILTIN_THEMES.find(t => t.id === (theme === 'light' ? 'paper' : 'vibe')).variables;
            const bg = theme === 'black' ? '#000000' : vars['--bg-primary'];
            await p.evaluate(`(() => {
                document.documentElement.dataset.themeMode = ${JSON.stringify(theme === 'light' ? 'light' : 'dark')};
                for (const [key,value] of Object.entries(${JSON.stringify(vars)})) document.documentElement.style.setProperty(key,value);
                document.documentElement.style.setProperty('--bg-primary',${JSON.stringify(bg)});
                document.documentElement.dataset.ovMotion = 'off';
                chatSettings.autoScroll = false; chatSettings.showTimestamps = true;
                const box = getChatEl().messages;
                const at = '2026-12-20T10:00:00Z';
                box.appendChild(_buildCrossfeedEl({ id: 51, username: '[Kick] Relayed', role: 'external', source_platform: 'kick', message: 'relayed words', message_type: 'chat', timestamp: at }));
                renderStreamEventCard({id: 61, kind:'reconnect', gap_s:5, timestamp:at});
                renderStreamEventCard({id: 62, kind:'reconnect', gap_s:7, timestamp:at});
                renderChatEventCard({kind:'vod', id:71,name:'Fixture',title:'One recording',url:'https://openvibe.live/vod/71',at,key:'vod:71'}, {isGlobal:true});
                renderChatEventCard({kind:'vod', id:72,name:'Fixture',title:'Two recordings',url:'https://openvibe.live/vod/72',at,key:'vod:72'}, {isGlobal:true});
                renderChatEventCard({kind:'live',id:74,name:'Started',url:'https://openvibe.live/@started',at,key:'live:74'}, {isGlobal:true});
                renderChatEventCard({kind:'live',id:75,name:'Ended',url:'https://openvibe.live/@ended',at,key:'live:75'}, {isGlobal:true});
                _chatEvApply(box.querySelector('[data-msg-id="75"]'), {live:false});
                renderChatEventCard({kind:'rundown',id:73,name:'Fixture',title:'<fixture> title',url:'https://openvibe.live/rundown/e/73',at,key:'rundown:73'}, {isGlobal:true});
                renderDeployCard({id:81, commits:['One public change','Two public changes','Three public changes','Four public changes'].map(subject=>({subject})),first_at:at,updated_at:at});
                addSystemMessage('Fixture followed', false, {id:91,message_type:'system',timestamp:at});
                addSystemMessage('Fixture badge', false, {id:92,message_type:'system',timestamp:at});
                addSystemMessage('Fixture requested media', false, {id:93,message_type:'system',timestamp:at});
                box.appendChild(buildChatMessageEl({id:94,username:'Fixture',message:'New clip',message_type:'clip',timestamp:at},{isGlobal:true}));
            })()`);
            const kinds = [['[data-stream-ev-id="61"]','stream:61'],['[data-stream-ev-id="62"]','stream:62'],
                ['[data-msg-id="41"]',null,41],['[data-msg-id="51"]',null,51],
                ['[data-msg-id="71"]','chat:71'],['[data-msg-id="72"]','chat:72'],['[data-msg-id="73"]','chat:73'],
                ['[data-msg-id="74"]','chat:74'],['[data-msg-id="75"]','chat:75'],
                ['[data-deploy-id="81"]','chat:81'],['[data-msg-id="91"]','chat:91'],['[data-msg-id="92"]','chat:92'],
                ['[data-msg-id="93"]','chat:93'],['[data-msg-id="94"]','chat:94']];
            let deliveryRetries=0;
            for (const [sel, ref, id] of kinds) {
                const result = await p.evaluate(`(() => { const r=document.querySelector(${JSON.stringify(sel)}); if(!r)return {missing:'row'};
                    const fold=r.closest('details'); if(fold)fold.open=true;
                    const b=r.querySelector(':scope > .chat-msg-actions .chat-reply-btn'); if(!b)return {missing:'button'};
                    r.scrollIntoView({block:'center'}); const before=r.getBoundingClientRect().height;
                    r.focus(); const size=b.getBoundingClientRect(), bw=b.offsetWidth, bh=b.offsetHeight;
                    const after=r.getBoundingClientRect().height,layout=r.offsetHeight;
                    b.click(); const msg={message:'A fixture answer'}; _chatAttachReply(msg,_chatReplyTo,true);
                    return {id:msg.reply_to_id,ref:msg.reply_ref?.id,title:msg.reply_ref?.title,before,after,layout,out:Math.max(0,...[...r.querySelectorAll('.chat-ev-body *,.chat-ev-icon,.chat-ev-pic')].map(e=>e.getBoundingClientRect()).filter(q=>q.width).map(q=>q.bottom-r.getBoundingClientRect().bottom)),bw,bh,w:size.width,h:size.height,bar:document.querySelector('.chat-reply-bar:not(.chat-edit-bar),.ovc-reply')?.textContent}; })()`);
                assert.ok(!result.missing, `${width} ${theme} ${sel}: ${result.missing}`);
                if(ref) {assert.equal(result.ref, ref, sel); assert.ok(result.title.length <= 140 && result.title.length > 0,sel);}
                else assert.equal(result.id,id,sel);
                assert.ok(result.bar && result.bar.trim().length > 8,sel+' reply bar: '+result.bar); assert.equal(result.before,result.after,sel+' no row jump');
                assert.ok(result.bw>=44 && result.bh>=44 && result.w>=44-0.001 && result.h>=44-0.001,sel+' touch target '+JSON.stringify(result));
                if(sel.includes('71')||sel.includes('72')) { assert.ok(result.layout>=64,sel+' picture layout height '+result.layout); assert.ok(result.out<=1,sel+' holds what is in it '+result.out); }
                if(sel.includes('73')||sel.includes('74')||sel.includes('75')) { assert.ok(result.layout>=44,sel+' one-line layout height '+result.layout); assert.ok(result.out<=1,sel+' holds what is in it '+result.out); }
                await p.evaluate('clearChatReply()');
                const focusRow = `document.querySelector(${JSON.stringify(sel)})`;
                const selected = `(() => {const m={message:'fixture'};_chatAttachReply(m,_chatReplyTo,true);return m.reply_ref?.id ?? m.reply_to_id})()`;
                await p.evaluate(focusRow+'.focus()');
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                assert.equal(await p.evaluate(selected),ref || id,sel+' actual keyboard');
                await p.evaluate('clearChatReply()');
                deliveryRetries += await mouseRow(p,sel);
                await h.eventually(async()=>assert.equal(await p.evaluate(selected),ref || id,sel+' actual pointer'));
                await p.evaluate('clearChatReply()');
                deliveryRetries += await touchRow(p,sel);
                await h.eventually(async()=>assert.equal(await p.evaluate(selected),ref || id,sel+' actual touch swipe'));
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:false});
                await p.evaluate('clearChatReply()');
            }
            assert.equal(await p.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim()"),bg,'actual theme paint');
            deliveryRetries += await touchRow(p,'[data-stream-ev-id="62"]',true);
            await h.eventually(async()=>assert.equal(await p.evaluate('_chatReplyTo?.ref?.id'),'stream:62','actual long press opens reply'));
            await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
            await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
            assert.equal(await p.evaluate('_chatReplyTo'),null,'Escape clears reply');
            await p.send('Emulation.setTouchEmulationEnabled',{enabled:false});
            await holdThenMoved(p);
            const extra = await p.evaluate(`(() => {
                const ref={ref:{kind:'event',id:'stream:62'},title:'<fixture> text'};
                const msg=buildChatMessageEl({id:99,username:'Fixture',message:'answer',reply_to:ref,message_type:'chat',timestamp:'2026-12-20T10:00:00Z'},{isGlobal:true});
                getChatEl().messages.append(msg);
                const q=msg.querySelector('.chat-reply-header'); q.click();
                const target=document.querySelector('[data-stream-ev-id="62"]');
                const fold=document.querySelector('[data-msg-id="72"]').closest('details.chat-event-fold');fold.open=false;
                const q2=_chatNewQuote({ref:{kind:'event',id:'chat:72'},title:'Two recordings'});msg.append(q2);q2.click();
                const foldReached=fold.open && document.querySelector('[data-msg-id="72"]').classList.contains('chat-msg-reply-flash');
                const oldOpen=window.open, opened=[];window.open=(u)=>opened.push(u);
                try { for(const url of ['https://openvibe.live/updates','https://example.invalid/path']) { const q3=_chatNewQuote({ref:{kind:'event',id:'chat:9999'},title:'Absent',url});msg.append(q3);q3.click(); } } finally{window.open=oldOpen;}
                const fallback={message:'answer'};_chatAttachReply(fallback,{ref:{kind:'event',id:'chat:81',title:'3 updates shipped'}},false);
                return {foldReached,opened,quote:q.textContent,tag:q.querySelector('fixture')!==null,flash:target.classList.contains('chat-msg-reply-flash'),
                    fallback,overflow:document.documentElement.scrollWidth>innerWidth,update:document.querySelector('[data-deploy-id="81"] ul li')!==null};
            })()`);
            assert.match(extra.quote,/<fixture> text/); assert.equal(extra.tag,false);
            assert.equal(extra.flash,true); assert.equal(extra.foldReached,true, 'folded event is revealed and highlighted');
            assert.deepStrictEqual(extra.opened,['https://openvibe.live/updates'],'only an official address opens for an absent row'); assert.match(extra.fallback.message,/^3 updates shipped/); assert.equal(extra.fallback.reply_ref.id,'chat:81');
            assert.equal(extra.update,true); assert.equal(extra.overflow,false);
            const sent=await p.evaluate(`(() => {
                const old=chatWs, captured=[]; const input=getChatEl().input;
                try {
                    for(const [isNew,selector] of [[true,'[data-msg-id="41"]'],[true,'[data-deploy-id="81"]'],[false,'[data-deploy-id="81"]']]){
                        chatWs={readyState:WebSocket.OPEN,_replyRefSupported:isNew,send:s=>captured.push(JSON.parse(s))};
                        const row=document.querySelector(selector);setChatReply({..._chatReplyTarget(row)},row);input.value='Fixture answer';sendChat(input);
                    }
                } finally {chatWs=old;}
                return captured;
            })()`);
            assert.equal(sent.length,3,'one send per action, no fallback retry');
            assert.equal(sent[0].reply_to_id,41);assert.equal(sent[0].reply_ref,undefined);
            assert.equal(sent[1].reply_ref.id,'chat:81');assert.equal(sent[1].message,'Fixture answer');
            assert.equal(sent[2].reply_ref.id,'chat:81');assert.match(sent[2].message,/updates shipped — Fixture answer$/);
            // Use the two real send functions and an inert socket.
            const cross=await p.evaluate(`(() => {
                const old=chatWs, out=[], remains=[], pane=getChatEl().input, floating=document.getElementById('fcw-chat-input');
                const row=document.querySelector('[data-deploy-id="81"]'), mirror=document.createElement('div');
                document.getElementById('fcw-messages').append(mirror);
                try {
                    chatWs={readyState:WebSocket.OPEN,_replyRefSupported:false,send:s=>out.push(JSON.parse(s))};
                    setChatReply({id:41,username:'Viewer'},row);floating.value='global';fcwSendChat(); remains.push(_chatReplyTo?.id);
                    pane.value='room';sendChat(pane);
                    setChatReply({id:42,username:'Viewer'},mirror);pane.value='room again';sendChat(pane); remains.push(_chatReplyTo?.id);
                    floating.value='global again';fcwSendChat();
                    const target={ref:{kind:'event',id:'chat:81',title:'fixture title'}};
                    setChatReply(target,row);pane.value='allowed answer';sendChat(pane);
                    // A room that says its nudge is on, as Chat did until 12-29: every word still goes to Chat, nothing pops up.
                    const word=['k','y','k','e'].join('');
                    handleChatMessage({type:'auth',username:'viewer',role:'user',slur_filter_enabled:true,slur_filter_terms:['fixtureword'],slur_filter_regexes:[]});
                    handleChatMessage({type:'slur-blocked',message:'old popup'});
                    clearChatReply();pane.value='fixtureword '+word;sendChat(pane);
                    return {out,remains,sent:out.at(-1).message==='fixtureword '+word,left:pane.value,popup:!!document.querySelector('[id*="slur"],[class*="slur-nudge"]')};
                } finally {chatWs=old;clearChatReply();mirror.remove();}
            })()`);
            assert.deepEqual(cross.remains,[41,42],'sending from the other surface preserves the selected reply');
            assert.deepEqual(cross.out.slice(0,5).map(m=>m.reply_to_id??null),[null,41,null,42,null],'only the owning surface attaches the reference');
            assert.equal(cross.out[4].message,'fixture title — allowed answer');assert.equal(cross.out[4].reply_ref.id,'chat:81');
            assert.deepEqual([cross.sent,cross.left,cross.popup],[true,'',false],'no word stays behind in the box, no popup');
            assert.deepStrictEqual(p.state.errors || [], [], 'no page errors');
            await p.close();
            console.log(`reply-any-row ${width}px ${theme}: all ${kinds.length} choices, quote, fallback, no jump (input delivery resamples ${deliveryRetries})`);
        }
    } finally { await browser.close(); server.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;server.close();});
