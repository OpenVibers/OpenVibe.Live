'use strict';
// A keyboard changes visual viewport height without necessarily changing layout viewport height.
// The real widget styles and the local fit listener, with inert elements and no embedded page or chat.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('chat-window-fallback-visual-viewport-chrome: skipped (no Chrome)'); process.exit(0);
}
const read = f => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const index = read('index.html'), from = index.indexOf('<div id="floating-chat-widget"'), last = 'onmousedown="fcwStartResize(event)"></div>';
const markup = index.slice(from, index.indexOf('</div>', index.indexOf(last, from) + last.length) + 6).replace('style="display:none"', '');
assert.ok(from > 0 && markup.includes('fcw-chat-input') && markup.includes(last));
// chat.js's own drag handler (the header's onmousedown), as it ships: a low window with no keyboard must still follow the mouse.
const chat = read('js/chat.js'), dragFrom = chat.indexOf('function fcwStartDrag(e)'), dragTo = chat.indexOf('/** Resize support for the floating widget */');
assert.ok(dragFrom > 0 && dragTo > dragFrom && /let _fcwDragging = false;\nlet _fcwDragOffset = \{ x: 0, y: 0 \};/.test(chat));
const drag = 'let _fcwDragging = false;\nlet _fcwDragOffset = { x: 0, y: 0 };\n' + chat.slice(dragFrom, dragTo);
const script = s => '<script>' + s.replace(/<\/script/gi, '<\\/script') + '</script>';
const page = theme => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars}"><head>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'">
<style>${read('css/style.css')}\n${read('css/features/chat-window.css')}</style></head><body>${markup}
${script(`const viewport = new EventTarget(); viewport.height = innerHeight; viewport.scale = 1;
Object.defineProperty(window, 'visualViewport', {value:viewport});
function leaveHeight(height, scale=1) { viewport.height=height; viewport.scale=scale; viewport.dispatchEvent(new Event('resize')); }`)}
${script(drag)}
${script(read('js/chat-window.js'))}</body></html>`;
};
const measure = `(()=>{const w=document.getElementById('floating-chat-widget'),r=e=>{const b=e.getBoundingClientRect();return {t:Math.round(b.top),b:Math.round(b.bottom),l:Math.round(b.left),r:Math.round(b.right),h:Math.round(b.height),w:Math.round(b.width)};};
return {win:r(w),input:r(w.querySelector('.fcw-input-area')),field:r(w.querySelector('textarea')),send:r(w.querySelector('.chat-send-btn')),css:w.style.getPropertyValue('--fcw-vh'),wide:document.documentElement.scrollWidth-document.documentElement.clientWidth,viewport:innerHeight};})()`;
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const theme of ['paper','vibe']) for(const [width,height,sideways] of [[568,320,true],[740,320,true],[601,500,true],[1280,500,true],[390,844,false],[1280,800,false]]) {
            const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width,height,block:['http://*','https://*']});
            const label=`${width}x${height} ${theme}`;
            try {
                await p.goto('data:text/html;base64,'+Buffer.from(page(theme)).toString('base64'));
                const before=await p.evaluate(measure);
                assert.equal(before.css,height+'px',label+' fallback has current viewport height without an embed');
                if (width < 800) {
                    await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                    const field=before.field;
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:(field.l+field.r)/2,y:(field.t+field.b)/2}]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else await p.evaluate('document.getElementById("fcw-chat-input").focus()');
                await p.evaluate('leaveHeight(150)');
                assert.equal(await p.evaluate('document.activeElement.id'),'fcw-chat-input',label+' input accepts focus');
                const shrunk=await p.evaluate(measure);
                assert.equal(shrunk.css,'150px');
                assert.equal(shrunk.viewport,height,'layout viewport did not change');
                if(sideways) {
                    assert.deepEqual([shrunk.win.t,shrunk.win.b],[0,150],label+' panel ends above the simulated keyboard');
                    assert.ok(shrunk.input.b<=150&&shrunk.field.b<=150&&shrunk.send.b<=150,label+' composer and send remain visible');
                } else assert.deepEqual(shrunk.win,before.win,label+' regular upright or desktop window unchanged');
                assert.equal(shrunk.wide,0,label+' no page overflow');
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.ok(await p.evaluate('document.activeElement.matches(".chat-send-btn")'),label+' keyboard reaches Send without activating it');
                await p.evaluate('leaveHeight(90, 2)');
                assert.equal((await p.evaluate(measure)).css,'150px',label+' no resize on zoom');
                await p.evaluate(`leaveHeight(${height})`);
                const restored=await p.evaluate(measure);
                assert.equal(restored.css,height+'px');
                assert.deepEqual(restored.win,before.win,label+' panel restores when the keyboard goes away');
                console.log(label+': '+shrunk.win.h+'px, composer bottom '+shrunk.send.b);
            } finally { await p.close(); await ctx.dispose(); }
        }
        // drag-without-keyboard: a desktop window 501 px high is not a low screen (beside-the-page starts at 500, #2236); with no
        // keyboard the header drags the window as anywhere else, and a keyboard's height does not pin it either.
        for (const height of [501]) {
            const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width:1280,height,block:['http://*','https://*']});
            const label=`1280x${height} drag`;
            try {
                await p.goto('data:text/html;base64,'+Buffer.from(page('vibe')).toString('base64'));
                const before=await p.evaluate(measure);
                const bar=await p.evaluate(`(()=>{const b=document.querySelector('#floating-chat-widget .fcw-header > span').getBoundingClientRect();return {x:Math.round(b.left+8),y:Math.round(b.top+b.height/2)};})()`);
                const mouse=(type,x,y)=>p.send('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
                await mouse('mousePressed',bar.x,bar.y);
                await mouse('mouseMoved',bar.x-50,bar.y);
                await mouse('mouseMoved',bar.x-100,bar.y);
                await mouse('mouseReleased',bar.x-100,bar.y);
                const moved=await p.evaluate(measure);
                assert.deepEqual([moved.win.l,moved.win.t],[before.win.l-100,before.win.t],label+': the window follows the mouse');
                await p.evaluate('leaveHeight(150)');
                assert.deepEqual((await p.evaluate(measure)).win,moved.win,label+': stays where it was dragged');
                await p.evaluate(`leaveHeight(${height})`);
                assert.deepEqual((await p.evaluate(measure)).win,moved.win,label+': and after');
                console.log(label+': moved '+(before.win.l-moved.win.l)+'px');
            } finally { await p.close(); await ctx.dispose(); }
        }
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exit(1);});
