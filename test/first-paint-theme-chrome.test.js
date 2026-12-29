'use strict';
// Local ordinary presentation only. The old release has neither of these assets.
const assert = require('node:assert/strict');
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const paint = require('../server/web/theme-paint');
const h = require('openvibe-shared/browser-harness');
if (!paint.urls() || process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('first-paint-theme-chrome: skipped (requires Shared 4.575+ and Chromium)');
    process.exit(0);
}
const season = require('openvibe-shared/theme-season');
const { BUILTIN_THEMES, DEFAULT_VARS } = require('openvibe-shared/builtin-themes');
const seasonVars = { ...DEFAULT_VARS, ...BUILTIN_THEMES.find(t => t.id === season.themeOn()).variables };
const first = fs.readFileSync(require.resolve('openvibe-shared/theme-first'));
const style = fs.readFileSync(path.resolve(__dirname, '../public/css/style.css'));
const index = fs.readFileSync(path.resolve(__dirname, '../public/index.html'), 'utf8');
const legacyAt = index.indexOf('// A browser from before look-boot');
const legacyEnd = index.indexOf('})();', legacyAt) + 5;
assert.ok(legacyAt > 0 && legacyEnd > legacyAt);
const legacy = index.slice(legacyAt, legacyEnd);
const shell = paint.apply('<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><script src="/shared/theme-loader.js"></script><script>'+legacy+'</script></head><body><p>Theme fixture</p><script>requestAnimationFrame(()=>{const s=getComputedStyle(document.documentElement);window.firstPaint=[s.getPropertyValue("--accent").trim(),getComputedStyle(document.body).backgroundColor];window.laterColourWrites=0;new MutationObserver(records=>{window.laterColourWrites+=records.length}).observe(document.documentElement,{attributes:true,attributeFilter:["style"]});});</script></body></html>');
const server = http.createServer((req,res) => {
    switch (new URL(req.url, 'http://127.0.0.1').pathname) {
        case '/': res.writeHead(200, {'content-type':'text/html'});return res.end(shell);
        case '/shared/theme-season.css': res.writeHead(200, {'content-type':'text/css'});return res.end(season.css());
        case '/shared/theme-first.js': res.writeHead(200, {'content-type':'application/javascript'});return res.end(first);
        case '/style.css': res.writeHead(200, {'content-type':'text/css'});return res.end(style);
        // Hold back the real loader; no account/network work takes place in this fixture.
        case '/shared/theme-loader.js': return setTimeout(() => {res.writeHead(204);res.end();}, 1000);
        default: res.writeHead(404);return res.end();
    }
});
(async()=>{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'live-theme-paint-'));
    let browser;
    try {
        browser=await h.launch({tmpDir,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for (const width of [390,1280]) for (const setting of ['fresh','default','chosen']) {
            const context=await browser.newContext();
            const p=await h.openPage(browser,context,{width,height:844});
            await p.send('Emulation.setCPUThrottlingRate',{rate:4});
            const chosen=setting==='chosen';
            if (setting!=='fresh') {
                const vals=Array(32).fill('');vals[0]=chosen?'#112233':'#000055';vals[6]='#eeeeee';vals[9]=chosen?'#eab308':'#3b82f6';
                const saved=JSON.stringify({k:vals,a:{'data-theme-mode':'dark'},f:chosen?1:0});
                const old=JSON.stringify({variables:{'--accent':'#3b82f6','--bg-primary':'#000055'}});
                await p.send('Page.addScriptToEvaluateOnNewDocument',{source:'localStorage.setItem("ov_paint",'+JSON.stringify(saved)+');localStorage.setItem("ov_theme",'+JSON.stringify(old)+');'});
            }
            await p.goto('http://127.0.0.1:'+server.address().port+'/',{maxMs:10000});
            const got=await p.evaluate('window.firstPaint');
            const expectedAccent=chosen?'#eab308':seasonVars['--accent'];
            const expectedBg=chosen?'#112233':seasonVars['--bg-primary'];
            const rgb=await p.evaluate('(v=>{const e=document.createElement("i");e.style.color=v;document.body.append(e);const x=getComputedStyle(e).color;e.remove();return x;})('+JSON.stringify(expectedBg)+')');
            assert.deepEqual(got,[expectedAccent,rgb],`first paint ${width} ${setting}`);
            assert.equal(await p.evaluate('window.laterColourWrites'),0,'no later colour write while the loader is withheld');
            await context.dispose();
        }
        console.log('first-paint-theme-chrome: 390/1280 fresh, saved-default and chosen-theme first frames, 4x, loader withheld');
    } finally {if(browser)await browser.close();await new Promise(r=>server.close(r));fs.rmSync(tmpDir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
