'use strict';
// The actual recent-streamer renderer reads every clamped summary before showing any More button.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('recently-online-overviews-batch-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0);
}
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const app = read('public/js/app-home.js');
const render = app.slice(app.indexOf('function _sgThumbSrc('), app.indexOf('function _ovNameAttr('));
const css = ['public/css/style.css', 'public/css/features/home.css'].map(read).join('\n');
// Use the pinned Frame's actual scheduler, not a scheduler that merely promises to batch reads.
const navbar = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared')), 'navbar.js'), 'utf8');
const scheduler = navbar.slice(navbar.indexOf("    if (typeof OVFrame.measure !== 'function')"), navbar.indexOf('    // A render\'s document/window listeners'));
assert.ok(scheduler.includes('writes.push(w)') && scheduler.includes('jobs.set(key, read)'));
const long = 'A long look back at a garden, with a description of the plants, the weather, and the work to do next week. '.repeat(12);
const server = http.createServer((req,res) => {
    const url = new URL(req.url,'http://fixture.invalid');
    const theme = BUILTIN_THEMES.find(t => t.slug === url.searchParams.get('theme'));
    if (!theme) { res.writeHead(404); return res.end(); }
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'");
    res.end(`<!doctype html><html data-ov-motion="off" style="${Object.entries(theme.variables).map(([k,v])=>k+':'+v).join(';')}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><body><div id="page-home"><div id="home-catchup"><div class="stream-grid" id="stream-grid-recent"></div></div></div><script>
    const timeAgo = () => 'yesterday', homeDecorateNames = () => {};
    const OVFrame = {}, root = window;
    ${url.searchParams.get('frame') === 'yes' ? scheduler + 'window.OpenVibeFrame=OVFrame;' : ''}
    ${render}
    const events = [];
    for (const property of ['scrollHeight','clientHeight']) {
        const d = Object.getOwnPropertyDescriptor(Element.prototype, property);
        Object.defineProperty(Element.prototype, property, {...d,get(){const value=d.get.call(this);if(this.classList.contains('recent-streamer-summary')) events.push(['read',this.closest('article').querySelector('.streamer-group-name').textContent,property]);return value;}});
    }
    const hidden = Object.getOwnPropertyDescriptor(HTMLElement.prototype,'hidden');
    Object.defineProperty(HTMLElement.prototype,'hidden',{...hidden,set(value){if(this.isConnected&&this.classList.contains('recent-streamer-more'))events.push(['write',this.closest('article').querySelector('.streamer-group-name').textContent,value]);hidden.set.call(this,value);}});
    const fixture = (prefix, count) => Array.from({length:count},(_,i)=>({username:prefix+i, ai_overview_short:i%3===0?${JSON.stringify(long)}:i%3===1?'Short note':''}));
    const flush = () => new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    window.run = async mode => {
        const id='stream-grid-recent'; events.length=0;
        if(mode==='replace') {renderRecentlyOnline(id,fixture('old',6));renderRecentlyOnline(id,fixture('new',6));}
        else {renderRecentlyOnline(id,fixture('a',6));if(mode==='append') renderRecentlyOnline(id,fixture('b',6),true);}
        await flush();
        const observed=events.slice();
        const cards=[...document.querySelectorAll('.recent-streamer-card')].map(c=>{
            const p=c.querySelector('.recent-streamer-summary'), b=c.querySelector('.recent-streamer-more'), a=c.querySelector('.recent-streamer-about');
            return {name:c.querySelector('.streamer-group-name').textContent,cut:p.scrollHeight>p.clientHeight+2,shown:!!b&&!b.hidden,marked:a.classList.contains('is-cut')};
        });
        return {observed,cards};
    };
    </script></body></html>`);
});
(async()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ov-recent-batch-')); let browser;
    try {
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
        browser=await h.launch({tmpDir:dir});
        for(const width of [390,1280]) for(const theme of ['vibe','daylight']) for(const frame of ['no','yes']) {
            const tab=await h.openPage(browser,await browser.newContext(),{width,height:900});
            await tab.goto(`http://127.0.0.1:${server.address().port}/?theme=${theme}&frame=${frame}`);
            for (const mode of ['initial','append','replace']) {
                const {observed,cards}=await tab.evaluate(`run('${mode}')`);
                const reads=observed.filter(e=>e[0]==='read'), writes=observed.filter(e=>e[0]==='write');
                assert.equal(reads.length,mode==='append'?16:8, 'only connected, nonempty summaries are measured');
                assert.equal(writes.length,mode==='append'?8:4,'one connected button update per nonempty summary');
                const phases=observed.map(e=>e[0][0]).join('');
                if(mode==='append'&&frame==='no') assert.match(phases,/^r{8}w{4}r{8}w{4}$|^r{16}w{8}$/,'fallback batches each render');
                else assert.match(phases,mode==='append'?/^r{16}w{8}$/:/^r{8}w{4}$/,'all measurements precede all writes: '+phases);
                assert.ok(cards.every((c,i)=>c.cut===(i%3===0)&&c.shown===c.cut&&c.marked===c.cut),JSON.stringify(cards));
            }
            const button = "document.querySelector('.recent-streamer-more')";
            await tab.evaluate(`${button}.focus()`);
            assert.ok(await tab.evaluate(`document.activeElement===${button}`),'More receives keyboard focus');
            for (const type of ['rawKeyDown','keyUp']) await tab.send('Input.dispatchKeyEvent',{type,key:' ',code:'Space',windowsVirtualKeyCode:32});
            // Asked until the press has arrived (a busy machine took longer than any fixed wait), and again after the next one.
            const says=async(want)=>{let got;for(let t=Date.now();Date.now()-t<8000;await new Promise(r=>setTimeout(r,25))){got=await tab.evaluate(`[${button}.textContent,${button}.getAttribute('aria-expanded')]`);if(String(got)===String(want))return;}assert.deepEqual(got,want);};
            await says(['Less','true']);
            await new Promise(resolve=>setTimeout(resolve,100));
            // The open summary pushes Less down: on a 390 px phone with the runner's fonts it ended below the screen, where a
            // tap lands on nothing. A person scrolls to it first, and so does this (at once: the page scrolls smoothly).
            const {h:high,w:wide,...point}=await tab.evaluate(`(()=>{${button}.scrollIntoView({block:'center',behavior:'instant'});const r=${button}.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2,h:innerHeight,w:innerWidth};})()`);
            assert.ok(point.y>0&&point.y<high&&point.x>0&&point.x<wide,'Less is on the screen before it is pressed: '+JSON.stringify(point));
            if(width===390){await tab.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});await tab.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});await tab.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
            else {await tab.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});await tab.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});}
            await says(['More','false']);
            assert.ok(await tab.evaluate('document.documentElement.scrollWidth<=innerWidth'),'no page overflow');
            console.log(`${width} ${theme} Frame=${frame}: read/write order + three render modes and controls passed`);
            await tab.close();
        }
    } finally {await browser?.close();server.close();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exitCode=1;});
