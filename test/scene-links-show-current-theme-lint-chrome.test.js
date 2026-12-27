'use strict';
// Mount the real card, scene builder and CSS; the public Design service is never contacted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { localChromeArgs } = require('./helpers/chrome-ready');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const script = read('public/js/dashboard.js').split('const DASH_SCENES')[1].split('function updateDashObsOverlayUrl')[0];
const card = read('public/fragments/dashboard.html').match(/<div class="dash-card" id="dash-card-scenes">[\s\S]*?<\/ul>\s*<\/div>/)[0];
const css = read('public/css/style.css') + read('public/css/features/dashboard.css');
const endpoint = 'https://openvibe.design/api/v1/overlays/lint';
const report = (theme, partial) => ({ kind: 'scene', theme, verdict: partial ? 'partial' : 'pass',
    contrast: [{ label: 'Heading', ratio: 12, status: 'pass' }, { label: 'Timer', ratio: 5.5, status: 'pass' },
        ...(partial ? [{ label: 'Photo', ratio: null, status: 'unassessed' }] : [])],
    motion: { findings: partial ? [{ severity: 'advice', say: 'Shorten the loop.' }] : [] } });
async function run() {
    const browser = await h.launch({ args: localChromeArgs });
    const fixture = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html>'); });
    try {
        await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
        const origin = 'http://127.0.0.1:' + fixture.address().port;
        for (const width of [390, 1280]) for (const skin of ['paper', 'vibe']) {
            const ctx = await browser.newContext();
            try {
                const p = await h.openPage(browser, ctx, { width, height: 844 });
                await p.goto(origin + '/');
                const evalJS = expression => p.evaluate(expression);
                const vars = BUILTIN_THEMES.find(t => t.id === skin).variables;
                const frame = (await p.send('Page.getFrameTree')).frameTree.frame.id;
                await p.send('Page.setDocumentContent', { frameId: frame, html: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>' + css + '</style>' + card });
                await evalJS('document.documentElement.dataset.themeMode=' + JSON.stringify(skin === 'paper' ? 'light' : 'dark') + ';for(const [k,v] of Object.entries(' + JSON.stringify(vars) + '))document.documentElement.style.setProperty(k,v)');
                await evalJS("const currentUser={username:'fixture'};const copies=[];function copyWords(url){copies.push(url)};window.OpenVibeThemeLoader={THEMES:{vibe:{},paper:{}}};const pending=[];window.fetch=(url,opts)=>new Promise((resolve,reject)=>pending.push({url:String(url),opts,resolve,reject}));const rows=()=>Array.from(document.querySelectorAll('#dash-scenes li'));const notes=()=>rows().map(r=>r.querySelector('[data-scene-lint]')?.textContent);const pick=t=>{document.querySelector('#dash-scene-theme').value=t;updateDashScenes()};const settle=(i,ok,data)=>{const res=new Response(JSON.stringify(data),{status:ok?200:503}); const body=res.json(); pending[i].resolve({ok:res.ok,json:()=>body}); return body.then(()=>new Promise(done=>setTimeout(done,0)))}; const DASH_SCENES" + script + ';updateDashScenes()');
                assert.deepEqual(await evalJS('pending.map(r=>r.url)'), [endpoint + '?kind=scene&theme=vibe'], 'one public lint request for all three scene links');
                assert.equal(await evalJS("pending[0].opts.credentials"), 'omit');
                await evalJS("pick('paper');pick('vibe');settle(2,true," + JSON.stringify(report('vibe', true)) + ')');
                const before = await evalJS('notes()');
                assert.equal(before.length, 3);
                for (const s of before) {
                    assert.match(s, /weakest contrast.*Timer.*5\.5:1/i);
                    assert.match(s, /Shorten the loop\./);
                    assert.match(s, /Read by eye.*Photo/);
                    assert.doesNotMatch(s, /Passes/);
                }
                await evalJS("pending[1].reject(new Error('offline'));settle(0,true," + JSON.stringify(report('vibe', false)) + ")");
                assert.deepEqual(await evalJS('notes()'), before, 'old success and rejection cannot replace the newest A in A-B-A');
                assert.ok(await evalJS('rows().every(r=>r.querySelector("a").getAttribute("aria-describedby")===r.querySelector("[data-scene-lint]").id)'));
                assert.ok(await evalJS('document.documentElement.scrollWidth<=innerWidth && rows().every(r=>r.getBoundingClientRect().right<=innerWidth && [...r.querySelectorAll("a,button")].every(b=>b.getBoundingClientRect().height>=44))'));
                assert.ok(await evalJS('rows()[0].querySelector("a").focus();document.activeElement===rows()[0].querySelector("a")'));
                const button = await evalJS('const b=rows()[0].querySelector("button"); b.focus(); const rect=b.getBoundingClientRect();({x:rect.x+rect.width/2,y:rect.y+rect.height/2})');
                if (width === 390) {
                    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [button] });
                    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                } else {
                    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
                    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                }
                await h.eventually(async () => assert.deepEqual(await evalJS('copies'), [origin + '/obs/scene/starting/fixture?in=5']));
                await evalJS("pick('paper');settle(3,false," + JSON.stringify(report('paper', false)) + ')');
                assert.deepEqual(await evalJS('notes()'), Array(3).fill('Check unavailable'), 'HTTP 503 never passes');
                await evalJS("pick('vibe');pending[4].reject(new Error('network'))");
                assert.deepEqual(await evalJS('notes()'), Array(3).fill('Check unavailable'));
                await evalJS("pick('paper');settle(5,true," + JSON.stringify(report('paper', false)) + ')');
                assert.ok((await evalJS('notes()')).every(s => s.includes('Passes')));
                await evalJS("pick('vibe');settle(6,true," + JSON.stringify(report('paper', false)) + ')');
                assert.deepEqual(await evalJS('notes()'), Array(3).fill('Check unavailable'), 'wrong report theme');
                const failing = report('paper', false);
                failing.verdict = 'fail'; failing.contrast[1] = { label: 'Timer', ratio: 2.1, status: 'fail' };
                await evalJS("pick('paper');settle(7,true," + JSON.stringify(failing) + ')');
                assert.ok((await evalJS('notes()')).every(s => /fails/i.test(s) && /2\.1:1/.test(s) && !/Passes/.test(s)));
                console.log(width + 'px ' + skin + ': current, stale, unassessed, pass, fail, unavailable and geometry OK');
            } finally { await ctx.dispose(); }
        }
        assert.ok(read('server/index.js').match(/connectSrc:\s*\[[^\]]+\]/)[0].includes('"' + endpoint + '"'), 'production policy allows the exact Design URL');
    } finally { fixture.close(); await browser.close(); }
}
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) console.log('scene-links-show-current-theme-lint: skipped (no Chrome)');
else run().catch(err => { console.error(err); process.exitCode = 1; });
