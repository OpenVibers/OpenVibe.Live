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
const script = s => '<script>' + s.replace(/<\/script/gi, '<\\/script') + '</script>';
const page = theme => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off" style="${vars}"><head>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'">
<style>${read('css/style.css')}\n${read('css/features/chat-window.css')}</style></head><body>${markup}
${script(`const viewport = new EventTarget(); viewport.height = innerHeight; viewport.scale = 1;
Object.defineProperty(window, 'visualViewport', {value:viewport});
function leaveHeight(height, scale=1) { viewport.height=height; viewport.scale=scale; viewport.dispatchEvent(new Event('resize')); }`)}
${script(read('js/chat-window.js'))}</body></html>`;
};
const measure = `(()=>{const w=document.getElementById('floating-chat-widget'),r=e=>{const b=e.getBoundingClientRect();return {t:Math.round(b.top),b:Math.round(b.bottom),l:Math.round(b.left),r:Math.round(b.right),h:Math.round(b.height),w:Math.round(b.width)};};
return {win:r(w),input:r(w.querySelector('.fcw-input-area')),field:r(w.querySelector('textarea')),send:r(w.querySelector('.chat-send-btn')),css:w.style.getPropertyValue('--fcw-vh'),wide:document.documentElement.scrollWidth-document.documentElement.clientWidth,viewport:innerHeight};})()`;
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const theme of ['paper','vibe']) for(const [width,height,sideways] of [[568,320,true],[740,320,true],[601,500,true],[390,844,false],[1280,800,false]]) {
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
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exit(1);});
