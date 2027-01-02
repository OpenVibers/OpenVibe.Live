'use strict';
/**
 * A stage game's keys under the picture, in Chrome (the owner, 12-31). The real live area of public/fragments/channel.html,
 * Live's CSS, public/js/bot-embed.js and app-channel.js's _applyBotEmbed, on 127.0.0.1; the robot's frame is a fake
 * panel on another origin (localhost) that draws a direction pad and A/B at its foot and says ov-bot-keys, as
 * OpenVibe.Bot's stage would. No robot, account, stream or network.
 *
 * At 390×844 upright, 844×390 on its side and 1280×900, dark and light:
 *   - a game without keys: no strip, nothing moves while the frame loads (no layout shift), no sideways scroll, and an
 *     ov-bot-keys from another origin or another frame changes nothing;
 *   - a game with keys, upright: a 190 px strip right under the picture, above chat; the picture keeps its place and
 *     size, all of it in view and none of it under a key; a held key with a moving thumb scrolls nothing; chat's box
 *     takes the focus and the strip folds; the next visit holds the strip from the start (no shift), and a kept strip
 *     the frame does not confirm goes; the frame saying it again writes nothing more to storage; the controls hidden and
 *     shown again (a new frame of the same robot, no reload) are checked anew: confirmed, it stays; silent, it goes;
 *   - the same, in full screen (the player fills the screen; the strip is outside it): the frame keeps to the picture
 *     and every key stays on the screen, over the picture, as before the strip; out of full screen the strip is back;
 *   - on its side and on a computer the same game changes nothing.
 * OV_STAGE_KEYS_SHOTS=<dir> saves the pictures (live-*.png).
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { gotoReady } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('bot-stage-keys-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const fragment = read('public/fragments/channel.html');
const live = fragment.slice(fragment.indexOf('<div class="ch-live-area"'), fragment.indexOf('<!-- The channel\'s sheet on a phone'));
assert.ok(live.includes('id="video-container"') && live.includes('class="ch-bot-keys-room"') && live.includes('id="chat-sidebar"'), 'the live area, its strip and chat');
const apply = read('public/js/app-channel.js').match(/\nfunction _applyBotEmbed\(botEmbed, username\) \{[\s\S]*?\n\}\n/)[0];
const ROBOT = 'rob_fixture123';
const THEMES = { dark: 'vibe', light: 'paper' };

// The page keeps its scrollbar from the first paint: the channel page goes on below the live area
// (.channel-below-fold), which this fixture leaves out. Without it the page was short in a frame painted while
// /bot-embed.js loaded, then the scrollbar came with the live area and moved body::after 6 px: a layout shift of the
// fixture's own, not the robot's frame (CI 01-01, 1280×900, 0.00095).
const page = (port, q) => {
    const scheme = q.get('theme') === 'light' ? 'light' : 'dark';
    const theme = BUILTIN_THEMES.find((t) => t.id === THEMES[scheme]);
    const vars = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
    const bot = `http://localhost:${port}`;
    return `<!doctype html><html data-ov-motion="off" data-theme-mode="${scheme}" style="${vars}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/chat-shared.css"><link rel="stylesheet" href="/channel.css"><link rel="stylesheet" href="/kit.css">
<style>:root{--navbar-h:0px} html{overflow-y:scroll} body{margin:0;background:var(--bg-primary);color:var(--text-primary)}</style>
<script>window.shifts=0;new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.shifts+=e.value;}).observe({type:'layout-shift',buffered:true});</script>
</head><body><section id="page-channel" class="page active ch-is-live">${live}</section>
<script>
requestAnimationFrame(()=>requestAnimationFrame(()=>{new Image().src='/painted?'+Math.random();}));
var _botEmbedStop=null,_botSetupStop=null,currentUser=null;
window.ov={scope:()=>({onDispose(){}}),gen:()=>1,isCurrent:()=>true,load:()=>Promise.resolve()};
window.api=async()=>{throw Error('no services in this fixture')}; window.toggleChannelChat=()=>{};
window.WebSocket=class{constructor(){}send(){}close(){}};
const realSet=setTimeout.bind(window),realClear=clearTimeout.bind(window); let keysTimer=null,keysHandle=null;
window.setTimeout=(fn,ms,...a)=>{if(ms===15000){keysTimer=fn;return keysHandle=realSet(()=>{},2147483647);}return realSet(fn,ms,...a);};
window.clearTimeout=(t)=>{if(t!=null&&t===keysHandle){keysTimer=null;keysHandle=null;}return realClear(t);};
window.advanceKeys=()=>{const f=keysTimer;keysTimer=null;if(f)f();return !!f;};
window.held=[];window.spoofs=0;window.keyWrites=0;window.againDone=0;
{const set=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(k==='ov:live:bot-keys:${ROBOT}')keyWrites++;return set.call(this,k,v);};}
addEventListener('message',e=>{const d=e.data||{};if(d.type==='fixture-pad'&&e.origin==='${bot}')window.pad=d;if(d.type==='fixture-held'&&e.origin==='${bot}')held.push(d.key);if(d.type==='fixture-spoof-done')spoofs++;if(d.type==='fixture-again-done'&&e.origin==='${bot}')againDone++;});
window.sayAgain=()=>document.querySelector('#ch-bot-overlay-slot iframe').contentWindow.postMessage({type:'fixture-keys-again'},'${bot}');
window.facts=()=>{const R=(s)=>{const el=document.querySelector(s);if(!el)return null;const r=el.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width,height:r.height};};
 const pg=document.getElementById('page-channel'),fr=document.querySelector('#ch-bot-overlay-slot iframe'),vc=document.getElementById('video-container'),cs=getComputedStyle(vc);
 return {video:R('#video-container'),canvas:R('#video-canvas'),frame:fr?R('#ch-bot-overlay-slot iframe'):null,room:R('.ch-bot-keys-room'),chat:R('#chat-sidebar'),input:R('#chat-input'),
  keys:pg.classList.contains('ch-bot-keys'),typing:pg.classList.contains('ch-bot-typing'),overflow:cs.overflow,clip:cs.clipPath,mode:_applyBotEmbed.mode,
  scrollW:document.documentElement.scrollWidth,innerW:innerWidth,innerH:innerHeight,scrollY:scrollY,layoutScroll:document.querySelector('.stream-layout').scrollTop,
  shifts:window.shifts,pad:window.pad||null,writes:window.keyWrites,full:document.fullscreenElement===vc,held:window.held.slice(),kept:localStorage.getItem('ov:live:bot-keys:${ROBOT}')};};
</script><script src="/bot-embed.js"></script><script>${apply}
document.getElementById('ch-live-area').style.display='';
for(const el of document.querySelectorAll('#video-container .video-placeholder,#stream-switch-overlay'))el.style.display='none';
// The stream's picture: a 16:9 canvas, as a JSMPEG stream draws it.
const c=document.getElementById('video-canvas');c.width=1280;c.height=720;c.style.display='block';c.classList.add('is-revealed');
{const g=c.getContext('2d'),gr=g.createLinearGradient(0,0,1280,720);gr.addColorStop(0,'#1b4d6e');gr.addColorStop(1,'#2a7a54');g.fillStyle=gr;g.fillRect(0,0,1280,720);
 g.fillStyle='#f4d35e';for(let i=0;i<9;i++){g.beginPath();g.arc(140+i*125,520-(i%3)*90,34,0,7);g.fill();}g.fillStyle='#fff';g.font='700 64px system-ui';g.fillText('The stream',60,110);
 g.strokeStyle='#ff5c8a';g.lineWidth=14;g.strokeRect(7,7,1266,706);}
_applyBotEmbed({robot_id:'${ROBOT}',robot_name:'Fixture Rover',controls_mode:'overlay',url:'${bot}/panel/${ROBOT}/embed?keys=${q.get('keys') === '1' ? 1 : 0}'},'fixture');
window.before=facts();
</script></body></html>`;
};

// The robot's frame, as Bot's stage draws it once the page gives it room under the picture: the game on the picture's
// rect (ov-bot-video), the pad at the frame's foot, the page's theme tokens (ov-bot-theme), the keys as its hit area.
const panel = (pageOrigin, silent = false) => `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font:700 14px system-ui}[hidden]{display:none!important}
.game{position:absolute;box-sizing:border-box;border:2px dashed var(--accent,#fc0);pointer-events:none}
.pad{position:absolute;left:8px;right:8px;bottom:8px;display:flex;justify-content:space-between;align-items:flex-end}
.dirs{display:grid;gap:4px;grid-template:". up ." 48px "left . right" 48px ". down ." 48px / 48px 48px 48px}
.k{display:grid;place-items:center;width:48px;height:48px;padding:0;border-radius:12px;border:1px solid var(--border);background:var(--bg-card);color:var(--text-primary);font:inherit;touch-action:none;user-select:none}
.k svg{width:22px;height:22px;fill:currentColor}.k.is-down{background:var(--accent);color:var(--bg-primary)}
.acts{display:flex;flex-direction:column-reverse;gap:8px;align-items:flex-end}.act{width:auto;min-width:64px;height:52px;border-radius:999px;padding:0 14px}
</style><div class="game" id="game" hidden></div><div class="pad" id="pad" hidden><div class="dirs">${['up', 'left', 'right', 'down'].map((k) => `<button class="k" data-k="${k}" aria-label="${k[0].toUpperCase() + k.slice(1)}" style="grid-area:${k}"><svg viewBox="0 0 24 24" style="transform:rotate(${{ up: 0, right: 90, down: 180, left: 270 }[k]}deg)"><path d="M12 5l7 12H5z"/></svg></button>`).join('')}</div><div class="acts"><button class="k act" data-k="a">A Harvest</button><button class="k act" data-k="b">B Water</button></div></div>
<script>
const keys=!${silent}&&new URLSearchParams(location.search).get('keys')==='1',P=${JSON.stringify(pageOrigin)},robot=${JSON.stringify(ROBOT)};
const say=(m)=>parent.postMessage(Object.assign({robot_id:robot},m),P);
const box=(el)=>{const r=el.getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height,k:el.dataset.k};};
let rect=null;
function report(){const ks=keys?[...document.querySelectorAll('.k')].map(box):[];say({type:'ov-bot-size',mode:'overlay',hit:ks});parent.postMessage({type:'fixture-pad',keys:ks,rect,h:innerHeight},P);}
addEventListener('message',(e)=>{if(e.source!==parent||e.origin!==P)return;const d=e.data||{};
 if(d.type==='ov-bot-theme')for(const [k,v] of Object.entries(d.tokens||{}))document.documentElement.style.setProperty(k,v);
 if(d.type==='fixture-keys-again'&&keys){for(let i=0;i<5;i++)say({type:'ov-bot-keys',keys:true});parent.postMessage({type:'fixture-again-done'},P);}
 if(d.type==='ov-bot-video'&&d.rect){rect=d.rect;Object.assign(game.style,{left:rect.x+'px',top:rect.y+'px',width:rect.w+'px',height:rect.h+'px'});game.hidden=false;report();}});
pad.addEventListener('pointerdown',(e)=>{const b=e.target.closest('.k');if(!b)return;b.classList.add('is-down');parent.postMessage({type:'fixture-held',key:b.dataset.k},P);});
addEventListener('pointerup',()=>{for(const b of document.querySelectorAll('.is-down'))b.classList.remove('is-down');});
say({type:'ov-bot-stage',game:true});
if(keys){pad.hidden=false;say({type:'ov-bot-keys',keys:true});}
addEventListener('resize',report);report();
</script>`;
// Someone else saying the robot's game has keys: the page's own origin, and Bot's origin from a frame that is not the robot's.
const spoof = `<!doctype html><script>parent.postMessage({type:'ov-bot-keys',robot_id:${JSON.stringify(ROBOT)},keys:true,height:300},'*');parent.postMessage({type:'fixture-spoof-done'},'*');</script>`;

// The robot's game changed on Bot's side (the same robot, the same frame address): its next frame takes no keys.
const fixture = { silent: false };
// /bot-embed.js waits until the page has painted twice, so a frame is always painted before the scripts run, as on a
// slow machine: what the first paint shows must already be the page.
const held = [];
let paints = 0;
const release = () => { while (held.length && paints > 0) { paints--; held.shift()(); } };
const server = http.createServer((req, res) => {
    const port = server.address().port;
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-src http://localhost:* http://127.0.0.1:*; connect-src 'none'; img-src 'self' data:");
    const assets = { '/style.css': 'public/css/style.css', '/chat-shared.css': 'public/css/chat-shared.css', '/channel.css': 'public/css/features/channel.css', '/kit.css': 'node_modules/openvibe-shared/kit.css', '/bot-embed.js': 'public/js/bot-embed.js' };
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/painted') { paints++; release(); res.statusCode = 204; return res.end(); }
    if (u.pathname === '/bot-embed.js') { held.push(() => { res.setHeader('Content-Type', 'application/javascript'); res.end(read(assets[u.pathname])); }); return release(); }
    if (assets[u.pathname]) { res.setHeader('Content-Type', u.pathname.endsWith('.js') ? 'application/javascript' : 'text/css'); return res.end(read(assets[u.pathname])); }
    res.setHeader('Content-Type', 'text/html');
    if (u.pathname === `/panel/${ROBOT}/embed`) return res.end(panel(`http://127.0.0.1:${port}`, fixture.silent));
    if (u.pathname === '/spoof') return res.end(spoof);
    return res.end(page(port, u.searchParams));
});

const SIZES = [[390, 844, 'upright'], [844, 390, 'on its side'], [1280, 900, 'computer']];
const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 1, `${what}: ${a} vs ${b}`);
const OUT = process.env.OV_STAGE_KEYS_SHOTS;
const shot = async (p, name) => {
    if (!OUT) return;
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, `live-${name}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
};
const touch = (p, type, x, y) => p.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const port = server.address().port;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-keys-'));
    const browser = await h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
    const url = (theme, keys) => `http://127.0.0.1:${port}/?theme=${theme}&keys=${keys}`;
    const framed = async (p, keys) => h.eventually(async () => {
        const f = await p.evaluate('facts()');
        assert.ok(f.pad && f.pad.rect && f.frame && Math.abs(f.pad.h - f.frame.height) <= 1, 'the frame drew the game on the picture');
        if (keys) assert.ok(f.pad.keys.length === 6, 'and its keys');
        return f;
    }, { timeout: 15000, every: 25 });
    try {
        for (const [width, height, how] of SIZES) for (const theme of ['dark', 'light']) {
            const name = `${width}x${height}-${theme}`;
            // A game without keys: nothing at all.
            let ctx = await browser.newContext();
            let p = await h.openPage(browser, ctx, { width, height });
            await gotoReady(p, url(theme, 0), { mounted: '#video-container' });
            const none = await framed(p, false);
            const before = await p.evaluate('before');
            assert.ok(!none.keys && none.room.height === 0, `${name} no keys: no strip ${JSON.stringify(none.room)}`);
            near(none.frame.bottom, none.video.bottom, `${name} no keys: the frame ends with the picture`);
            for (const k of ['video', 'chat']) { near(none[k].top, before[k].top, `${name} no keys: ${k} did not move`); near(none[k].height, before[k].height, `${name} no keys: ${k} kept its size`); }
            assert.equal(none.shifts, 0, `${name} no keys: no layout shift`);
            assert.ok(none.scrollW <= none.innerW, `${name} no sideways scroll`);
            await p.evaluate(`(() => { for (const o of ['http://127.0.0.1:${port}', 'http://localhost:${port}']) { const f = document.createElement('iframe'); f.src = o + '/spoof'; f.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0'; document.body.append(f); }
                window.postMessage({ type: 'ov-bot-keys', robot_id: '${ROBOT}', keys: true }, '*'); })()`);
            await h.eventually(async () => assert.equal(await p.evaluate('spoofs'), 2), { timeout: 10000, every: 25 });
            await p.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
            const spoofed = await p.evaluate('facts()');
            assert.ok(!spoofed.keys && spoofed.room.height === 0 && spoofed.kept === null, `${name}: ov-bot-keys from another origin or frame is ignored`);
            if (how === 'upright') await shot(p, `${name}-no-keys`);
            await p.close(); await ctx.dispose();

            // A game with keys.
            ctx = await browser.newContext();
            p = await h.openPage(browser, ctx, { width, height });
            await gotoReady(p, url(theme, 1), { mounted: '#video-container' });
            let f = await framed(p, true);
            assert.ok(f.scrollW <= f.innerW, `${name} keys: no sideways scroll`);
            near(f.video.top, none.video.top, `${name} keys: the picture keeps its place`);
            near(f.video.height, none.video.height, `${name} keys: and its size`);
            if (how !== 'upright') {
                assert.equal(f.room.height, 0, `${name} keys: no strip ${how}`);
                near(f.frame.bottom, f.video.bottom, `${name} keys: the frame ends with the picture, as before`);
                near(f.chat.top, none.chat.top, `${name} keys: chat did not move`);
                await shot(p, `${name}-keys`);
                console.log(`bot-stage-keys-chrome ${name} (${how}): nothing changes`);
                await p.close(); await ctx.dispose();
                continue;
            }
            await h.eventually(async () => { f = await p.evaluate('facts()'); assert.ok(f.keys && f.room.height === 190, `${name}: the strip ${JSON.stringify(f.room)}`); }, { timeout: 5000, every: 25 });
            f = await framed(p, true);
            near(f.room.top, f.video.bottom, `${name}: the strip is right under the picture`);
            assert.ok(f.chat.top >= f.room.bottom - 1, `${name}: chat comes after the strip`);
            near(f.frame.top, f.video.top, `${name}: the frame starts with the picture`);
            near(f.frame.bottom, f.room.bottom, `${name}: and reaches over the strip`);
            // Said again when the picture settles (transitionend) and every 2 s.
            await h.eventually(async () => { const g = await p.evaluate('facts()'); near(g.pad.rect.y + g.pad.rect.h, g.video.height, `${name}: the stage hears the picture's rect, not the frame's ${JSON.stringify(g.pad.rect)}`); }, { timeout: 6000, every: 50 });
            assert.ok(f.video.top >= 0 && f.video.bottom <= f.innerH, `${name}: the whole picture is in view`);
            for (const k of f.pad.keys) {
                const top = f.frame.top + k.y, bottom = top + k.h;
                assert.ok(top >= f.video.bottom - 0.5 && bottom <= f.room.bottom + 0.5, `${name}: key ${k.k} sits under the picture (${top}–${bottom})`);
                assert.ok(k.w >= 44 && k.h >= 44, `${name}: key ${k.k} is 44 px or more`);
            }
            assert.ok(f.kept && JSON.parse(f.kept).h === 190, 'kept for the next visit');
            await shot(p, `${name}-keys`);

            // A thumb on a key, sliding: the key holds, nothing scrolls, the picture stays.
            const right = f.pad.keys.find((k) => k.k === 'right');
            const x = f.frame.left + right.x + right.w / 2, y = f.frame.top + right.y + right.h / 2;
            // Chrome sends a touch into the frame once it knows where the frame lies, a moment after the page does (on a busy
            // machine the first one went to the page, 12-31): the thumb lands again until the key has it, then it slides.
            await h.eventually(async () => {
                await touch(p, 'touchStart', x, y); await new Promise((r) => setTimeout(r, 150));
                if ((await p.evaluate('facts()')).held.includes('right')) return;
                await touch(p, 'touchEnd'); assert.fail('the key took the thumb');
            }, { timeout: 15000, every: 50 });
            for (let i = 1; i <= 4; i++) await touch(p, 'touchMove', x, y - i * 40);
            const holding = await p.evaluate('facts()');
            await shot(p, `${name}-held`);
            await touch(p, 'touchEnd');
            assert.ok(holding.scrollY === 0 && holding.layoutScroll === f.layoutScroll, `${name}: nothing scrolls under a held key`);
            near(holding.video.top, f.video.top, `${name}: the picture stays in view under a held key`);
            // A thumb that lands on the strip between the keys scrolls nothing either.
            const mid = [f.innerW / 2, f.room.top + 30];
            await touch(p, 'touchStart', ...mid); for (let i = 1; i <= 4; i++) await touch(p, 'touchMove', mid[0], mid[1] - i * 40); await touch(p, 'touchEnd');
            const slid = await p.evaluate('facts()');
            assert.ok(slid.scrollY === 0 && slid.layoutScroll === f.layoutScroll, `${name}: the strip scrolls nothing`);
            near(slid.video.top, f.video.top, `${name}: the picture did not move`);

            // Chat's box: it takes the focus, the strip folds and the frame is cut at the picture.
            await p.evaluate("document.getElementById('chat-input').focus()");
            const typing = await p.evaluate('facts()');
            assert.ok(typing.typing && typing.room.height === 0 && typing.overflow === 'hidden' && typing.clip === 'none', `${name}: the keys give way to chat's box ${JSON.stringify({ room: typing.room, overflow: typing.overflow, clip: typing.clip })}`);
            assert.ok(typing.input && typing.input.bottom <= typing.innerH && typing.input.height > 0 && typing.chat.top <= f.chat.top, `${name}: chat's box is open and in view`);
            await shot(p, `${name}-typing`);
            await p.evaluate("document.getElementById('chat-input').blur()");
            assert.equal((await p.evaluate('facts()')).room.height, 190, `${name}: the strip comes back`);

            // The frame says the same again: nothing more is written to storage (it is synchronous).
            assert.equal((await p.evaluate('facts()')).writes, 1, `${name}: the first answer is kept once`);
            await p.evaluate('sayAgain()');
            await h.eventually(async () => assert.equal(await p.evaluate('againDone'), 1), { timeout: 5000, every: 25 });
            await p.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
            assert.equal((await p.evaluate('facts()')).writes, 1, `${name}: the same answer again writes nothing`);

            // Full screen (the player's button: the video container itself): the strip is outside it, so the frame keeps
            // to the picture and the keys stay over the picture, on the screen, in reach.
            const fs1 = await p.send('Runtime.evaluate', { expression: "document.getElementById('video-container').requestFullscreen().then(() => true, (e) => String(e))", awaitPromise: true, userGesture: true, returnByValue: true });
            assert.equal(fs1.result.value, true, `${name}: full screen opens`);
            const full = await h.eventually(async () => {
                const g = await p.evaluate('facts()');
                assert.ok(g.full && Math.abs(g.video.height - g.innerH) <= 1, `${name} full screen: the player fills the screen ${JSON.stringify(g.video)}`);
                assert.ok(g.pad && Math.abs(g.pad.h - g.frame.height) <= 1 && g.pad.keys.length === 6, `${name} full screen: the frame drew its keys again`);
                return g;
            }, { timeout: 5000, every: 25 });
            assert.ok(full.frame.bottom <= full.innerH + 0.5, `${name} full screen: the frame ends on the screen (${full.frame.bottom} of ${full.innerH})`);
            near(full.frame.bottom, full.video.bottom, `${name} full screen: the frame ends with the picture`);
            assert.equal(full.overflow, 'hidden', `${name} full screen: the player keeps its box`);
            for (const k of full.pad.keys) {
                const top = full.frame.top + k.y, bottom = top + k.h;
                assert.ok(top >= 0 && bottom <= full.innerH + 0.5, `${name} full screen: key ${k.k} is on the screen (${top}–${bottom} of ${full.innerH})`);
            }
            await shot(p, `${name}-fullscreen`);
            await p.evaluate('document.exitFullscreen()');
            await h.eventually(async () => {
                const g = await p.evaluate('facts()');
                assert.ok(!g.full && g.room.height === 190, `${name}: out of full screen the strip is back`);
                near(g.frame.bottom, g.room.bottom, `${name}: and the frame reaches over it again`);
            }, { timeout: 5000, every: 25 });

            // The next visit holds the strip before the frame has said anything: nothing moves while it loads.
            await gotoReady(p, url(theme, 1), { mounted: '#video-container' });
            const early = await p.evaluate('before');
            assert.ok(early.keys && early.room.height === 190, `${name} again: the strip is there from the start ${JSON.stringify(early.room)}`);
            const again = await framed(p, true);
            for (const k of ['video', 'room', 'chat']) near(again[k].top, early[k].top, `${name} again: ${k} did not move`);
            assert.equal(again.shifts, 0, `${name} again: no layout shift`);
            assert.equal(again.writes, 1, `${name} again: the frame's first answer renews the kept one, once`);
            // The robot's game no longer takes keys and the frame says nothing: the kept strip goes, and is forgotten.
            await gotoReady(p, url(theme, 0), { mounted: '#video-container' });
            assert.equal((await p.evaluate('before')).room.height, 190, 'kept at first');
            await framed(p, false);
            assert.equal(await p.evaluate('advanceKeys()'), true, 'a 15 s wait for the frame to confirm');
            const gone = await p.evaluate('facts()');
            assert.ok(!gone.keys && gone.room.height === 0 && gone.kept === null, `${name}: unconfirmed, the strip goes ${JSON.stringify(gone.room)}`);
            near(gone.frame.bottom, gone.video.bottom, `${name}: the frame ends with the picture again`);

            // same-robot-remount: the controls hidden and shown again bring a new frame of the same robot, without a
            // reload. A frame that says its keys again renews the kept answer once and the strip stays; one whose game
            // has no keys any more (silent) has 15 s like a fresh visit, then the strip goes and is forgotten.
            const mode = (m) => p.evaluate(`document.querySelector('#ch-bot-card-bar [data-bot-mode="${m}"]').click()`);
            await gotoReady(p, url(theme, 1), { mounted: '#video-container' });
            await framed(p, true);
            await h.eventually(async () => { const g = await p.evaluate('facts()'); assert.ok(g.keys && g.room.height === 190 && g.writes === 1, `${name} remount: confirmed first ${JSON.stringify(g.room)}`); }, { timeout: 5000, every: 25 });
            assert.equal(await p.evaluate('advanceKeys()'), false, `${name} remount: a confirmed strip waits on nothing`);
            await mode('hidden');
            assert.equal((await p.evaluate('facts()')).room.height, 0, `${name} remount: hidden, no strip`);
            await mode('overlay');
            const back = await framed(p, true);
            assert.equal(back.mode, 'overlay', `${name} remount: on the video again`);
            await h.eventually(async () => assert.equal(await p.evaluate('facts().writes'), 2, `${name} remount: the new frame's first answer renews the kept one`), { timeout: 5000, every: 25 });
            assert.equal(await p.evaluate('advanceKeys()'), false, `${name} remount: the new frame confirmed, nothing waits`);
            assert.equal((await p.evaluate('facts()')).room.height, 190, `${name} remount: confirmed again, the strip stays`);
            await mode('hidden');
            fixture.silent = true;
            try {
                await mode('overlay');
                const silent = await framed(p, false);
                assert.ok(silent.keys && silent.room.height === 190 && silent.kept, `${name} remount silent: kept at first ${JSON.stringify(silent.room)}`);
                assert.equal(await p.evaluate('advanceKeys()'), true, `${name} remount silent: a 15 s wait for the new frame to confirm`);
                const bare = await p.evaluate('facts()');
                assert.ok(!bare.keys && bare.room.height === 0 && bare.kept === null, `${name} remount silent: unconfirmed, the strip goes ${JSON.stringify(bare.room)}`);
                near(bare.chat.top, none.chat.top, `${name} remount silent: chat is back in its place`);
                near(bare.frame.bottom, bare.video.bottom, `${name} remount silent: the frame ends with the picture`);
            } finally { fixture.silent = false; }
            console.log(`bot-stage-keys-chrome ${name} (${how}): picture ${f.video.height}px, strip ${f.room.height}px under it, chat at ${f.chat.top}px; held key, chat box, next visit, stale strip and same-robot remount pass`);
            await p.close(); await ctx.dispose();
        }
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
