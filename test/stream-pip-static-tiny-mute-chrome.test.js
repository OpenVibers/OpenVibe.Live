'use strict';
// A narrow player with several PIPs and no float engine still has a reachable Mute, with source-less media stand-ins.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const c = require('./helpers/chrome');
const { afterPaint } = require('./helpers/chrome-ready');
c.needChrome('stream-pip-static-tiny-mute');
const read = file => fs.readFileSync(path.join(__dirname, '../public', file), 'utf8');
const key = async (p, key, code, vk) => {
    for (const type of ['keyDown','keyUp']) await p.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk, ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}) });
};
const selector = id => `[data-pip-source="${id}"]`;
const inspect = (p, id) => c.run(p, id => {
    const el = document.querySelector('[data-pip-source="' + id + '"]');
    const r = el.getBoundingClientRect(), box = el.parentNode.getBoundingClientRect();
    const b = el.querySelector('[data-act="mute"]'), br = b.getBoundingClientRect();
    const hit = document.elementFromPoint(br.x + br.width/2, br.y + br.height/2);
    return { bounds: [r.x-box.x,r.y-box.y,r.width,r.height], frame: [box.width,box.height],
        button: [br.width,br.height], inside: br.width > 0 && br.x >= r.x && br.right <= r.right && br.y >= r.y && br.bottom <= r.bottom,
        hit: b === hit || b.contains(hit), point: { x:br.x+br.width/2,y:br.y+br.height/2 },
        visible: [...el.querySelectorAll('.ov-pip-actions button')].filter(x => x.getClientRects().length).map(x => x.dataset.act),
        muted: el.querySelector('video').muted, pressed: b.getAttribute('aria-pressed') };
}, id);
(async () => {
    const browser = await c.start();
    try {
        for (const width of [390,1280]) for (const theme of ['paper','vibe']) {
            const ctx = await browser.newContext();
            try {
                const p = await h.openPage(browser, ctx, { width, height:900, block:['https://*','http://*','ws://*','wss://*'] });
                const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k+':'+v).join(';');
                const html = `<!doctype html><html data-ov-motion="off" style="${vars}"><meta name="viewport" content="width=device-width">
                <style>*{box-sizing:border-box}body{margin:0}#video-container{position:relative;width:200px;aspect-ratio:9/20}${read('css/features/pip.css')}</style>
                <div id="video-container"></div><script>
                HTMLMediaElement.prototype.play = async () => {};
                window.flvjs={isSupported:()=>true,Events:{},createPlayer:()=>({attachMediaElement(){},on(){},load(){},destroy(){}})};
                window.sources=[1,2,3].map(i=>({source_msid:i,stream_id:i+10,title:'Fixture '+i,live:true,protocol:'rtmp',defaults:{x:1,y:1,w:.6}}));
                window.fetch=async()=>({ok:true,json:async()=>({pips:sources})});
                ${read('js/stream-pip.js')}</script></html>`;
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:width===390,maxTouchPoints:1});
                await p.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
                await p.evaluate('streamPip.attach({id:100,pip_overlays:sources})');
                await c.until(p,"document.querySelectorAll('.ov-pip').length === 3");
                await afterPaint(p,['.ov-pip','.ov-pip *']);
                const waiting = await inspect(p,1);
                await p.evaluate("document.querySelectorAll('.ov-pip').forEach(x=>x.dataset.state='live')");
                await afterPaint(p,['.ov-pip','.ov-pip *']);
                const small = await Promise.all([1,2,3].map(id=>inspect(p,id)));
                await p.evaluate("document.querySelector('[data-pip-source=\"1\"]').focus()");
                await key(p,'m','KeyM',77);
                const afterM = await inspect(p,1);
                const label=width+' '+theme;
                console.log(label, JSON.stringify({waiting,small,afterM}));
                for (const [i,b] of small.entries()) {
                    assert.ok(b.inside && b.hit && b.button[0]>=44 && b.button[1]>=44,label+' tiny Mute '+JSON.stringify(b));
                    assert.deepEqual(b.visible,['mute'],label+' only Mute');
                    assert.ok(b.bounds[0]>=0 && b.bounds[1]>=0 && b.bounds[0]+b.bounds[2]<=b.frame[0]+.1 && b.bounds[1]+b.bounds[3]<=b.frame[1]+.1,label+' within frame');
                    for (const q of small.slice(0,i)) {
                        const [x,y,w,ht]=b.bounds,[a,z,aw,ah]=q.bounds;
                        assert.ok(x+w<=a+.1 || a+aw<=x+.1 || y+ht<=z+.1 || z+ah<=y+.1,label+' no overlap');
                    }
                }
                assert.ok(waiting.hit && waiting.button[0]>=44 && waiting.button[1]>=44,label+' Mute also reachable while waiting');
                assert.deepEqual([small[0].muted,small[0].pressed,afterM.muted,afterM.pressed],[true,'false',false,'true'],label+' M key toggles local muted state');
                assert.equal(await p.evaluate('streamPip.layout()[0].geom.muted'),false,label+' local fallback mute choice is kept');
                if (width===390) {
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[afterM.point]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await p.evaluate(`document.querySelector('${selector(1)} [data-act="mute"]').focus()`);
                    await key(p,'Enter','Enter',13);
                }
                await c.until(p,`document.querySelector('${selector(1)} video').muted === true`);
                assert.equal((await inspect(p,1)).pressed,'false',label+' touch or Enter changes local mute and label');
                assert.equal((await inspect(p,2)).muted,true,label+' another PIP unchanged');
                assert.equal(await p.evaluate('streamPip.layout()[0].geom.muted'),true,label+' local choice toggled back');

                // An adjacent below/at/above 44px content-box edge and the 50×50 aspect-aware fallback shape:
                // the real box's CSS container is measured after only these fictional dimensions change.
                for (const [w,ht,fit] of [[45,46,false],[46,45,false],[46,46,true],[47,46,true],[50,50,true]]) {
                    await p.evaluate(`Object.assign(document.querySelector('${selector(1)}').style,{width:'${w}px',height:'${ht}px',left:'0px',top:'0px'})`);
                    await afterPaint(p,['.ov-pip','.ov-pip *']);
                    const b=await inspect(p,1);
                    if (fit) {
                        assert.ok(b.inside && b.hit && b.button[0]===44 && b.button[1]===44,label+' '+w+'×'+ht+' '+JSON.stringify(b));
                        if (width===1280) {
                            await c.moveTo(p,b.point.x,b.point.y);
                            await afterPaint(p,['.ov-pip','.ov-pip *']);
                            const hovered=await inspect(p,1);
                            assert.ok(hovered.inside && hovered.hit,label+' '+w+'×'+ht+' hovered mute stays inside');
                        }
                    }
                    else assert.deepEqual(b.visible,[],label+' '+w+'×'+ht+' no 44px target fits');
                }
                assert.deepEqual(c.thrown(p),[]);
            } finally { await ctx.dispose(); }
        }
    } finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
