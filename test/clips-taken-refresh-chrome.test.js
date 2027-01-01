'use strict';
// Clips Taken's real renderer, loader, rail and post-update reload callback. Only synthetic card data;
// the fixture has no actual management action, account, API request, media, player or external page.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('clips-taken-refresh-chrome: skipped (no Chrome)'); process.exit(0);
}
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const between = (s, left, right) => {
    const a = s.indexOf(left), b = s.indexOf(right, a + left.length);
    assert.ok(a >= 0 && b > a, left); return s.slice(a, b);
};
const channel = read('public/js/app-channel.js'), app = read('public/js/app.js');
const code = [
    between(channel, 'const _railWaiting =', '// A section\'s count beside its heading'),
    between(channel, 'function _secCount(', '// Recordings in progress'),
    between(channel, 'let _clipsTaken =', 'function renderChannelClipsOfSection('),
    between(app, 'function _selSetContext(', 'function _currentUserIsOwner('),
    between(app, 'function _selWrap(', 'function _selCount('),
].join('\n');
const part = between(read('public/fragments/channel.html'), '<section class="ch-clip-mode" id="ch-panel-clips-taken"', '</section>') + '</section>';
const styles = [fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'kit.css'), 'utf8'), read('public/css/style.css'), read('public/css/features/channel.css')].join('\n');
const fixture = mode => `<!doctype html><html data-ov-motion="off" data-theme-mode="${mode}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:"><style>${styles}
:root{color-scheme:${mode};${mode === 'dark' ? '--bg-primary:#111827;--bg-card:#1f2937;--bg-tertiary:#293548;--text-primary:#f3f4f6;--text-secondary:#cbd5e1;--text-muted:#a9b2c3;--border:#4b5563;--accent:#60a5fa' : '--bg-primary:#fff;--bg-card:#f8fafc;--bg-tertiary:#e2e8f0;--text-primary:#111827;--text-secondary:#334155;--text-muted:#475569;--border:#94a3b8;--accent:#1d4ed8'}}
body{margin:0;background:var(--bg-primary);color:var(--text-primary);font:16px system-ui}#page-channel.active{display:block!important;min-height:0!important;padding:12px;box-sizing:border-box}#fixture-refresh{min-width:44px;min-height:44px}</style></head><body>
<div id="page-channel" class="page active"><button type="button" id="fixture-refresh">Refresh results</button><section class="ch-tab-panel is-current">${part.replace(' hidden>', '>')}</section></div>
<script>
let currentChannelUsername='fictional', _channelVisit=1;
const CHANNEL_AUTO_PAGES=2, _activeChannelIsOwnerRank=false;
window._sel={vod:new Set(),clip:new Set(),paste:new Set()};
function _selRenderBar(){} function _selSyncAllBtns(){} function _currentUserIsOwner(){return false;}
function _channelCanManage(){return true;} // only exposes the ordinary list callback in this fixture
function _channelReduceMotion(){return true;}
const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;'), videoHref=(k,id)=>'#clip-'+id;
const thumbImg=()=>'<span aria-hidden="true">Picture</span>', ovViewAttr=()=>'', _visBadge=()=>'', ovViewsBadge=()=>'', cardViews=()=>0, protocolBadge=()=>'', formatDuration=()=> '1:30', formatDateTime=()=> 'Today', _chCardNoteHTML=()=>'';
function handleLinkClick(){return false;}
// Exercise the rail's built-in manual fallback deterministically, without automatic scroll races.
window.IntersectionObserver=undefined;
const clips=Array.from({length:24},(_,i)=>({id:i+1,title:'Sample clip '+(i+1),duration_seconds:90}));
window.reads=[];window.hold=false;window.empty=false;
async function api(url){
    const p=new URLSearchParams(url.split('?')[1]);
    const offset=Number(p.get('offset')), limit=Number(p.get('limit'));
    reads.push({offset,limit,sort:p.get('sort'),of:p.get('of'),includeSelf:p.get('includeSelf')});
    const result={offset,total:empty?0:clips.length,clips:empty?[]:clips.slice(offset,offset+limit),facets:[{streamer_id:7,is_self:true,count:24}]};
    if (hold && offset===12) return new Promise(resolve=>{window.release=()=>resolve(result);});
    return result;
}
${code}
// Stand-in for the completion notification from some prior action; no action is performed here.
document.getElementById('fixture-refresh').onclick=()=>{window.reloading=window._selCtx.reload();};
window.ready=loadClipsTaken();
</script></body></html>`;
const ids = p => p.evaluate('[...document.querySelectorAll("#ch-clips-grid .sel-card-wrap")].map(a=>Number(a.dataset.selId))');
const range = n => Array.from({length:n},(_,i)=>i+1);
const request = (offset,sort='views',of='7',includeSelf='1') => ({offset,limit:12,sort,of,includeSelf});
const lastRead = p => p.evaluate('reads.at(-1)');
async function activate(p, selector, touch) {
    const b = await p.evaluate(`(()=>{const x=document.querySelector(${JSON.stringify(selector)});x.scrollIntoView({block:'center',inline:'center',behavior:'instant'});x.focus({preventScroll:true});return x.getBoundingClientRect().toJSON();})()`);
    assert.ok(b.width>=44 && b.height>=44,selector+' target meets 44px');
    assert.ok(await p.evaluate(`document.querySelector(${JSON.stringify(selector)}).contains(document.elementFromPoint(${b.x+b.width/2},${b.y+b.height/2}))`),selector+' visible hit target');
    if (touch) {
        await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:b.x+b.width/2,y:b.y+b.height/2}]});
        await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    } else {
        assert.equal(await p.evaluate(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`),true,selector+' receives keyboard focus');
        await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32,text:' '});
        await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
    }
}
(async()=>{
    const browser=await h.launch({tmpDir:fs.mkdtempSync(path.join(os.tmpdir(),'ov-clips-refresh-')),args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280])for(const mode of ['dark','light']){
            const p=await h.openPage(browser,await browser.newContext(),{width,height:844});
            const where=width+' '+mode;
            try {
                await p.goto('data:text/html;base64,'+Buffer.from(fixture(mode)).toString('base64'));
                await h.eventually(async()=>assert.deepEqual(await ids(p),range(12)));
                assert.deepEqual(await lastRead(p),request(0,'newest',null,null));
                await p.evaluate(`(()=>{const s=document.querySelector('.ct-sort');s.value='views';s.dispatchEvent(new Event('change'));})()`);
                await h.eventually(async()=>assert.deepEqual(await lastRead(p),request(0,'views',null,null)));
                await p.evaluate(`document.querySelector('.ct-self').click()`);
                await h.eventually(async()=>assert.deepEqual(await lastRead(p),request(0)));
                await activate(p,'#ch-clips-grid .ch-rail-manual button',width===390);
                await h.eventually(async()=>assert.deepEqual(await ids(p),range(24),where+' page two is appended once'));
                assert.deepEqual(await lastRead(p),request(12));
                await activate(p,'#fixture-refresh',width===390);
                await p.evaluate('window.reloading');
                assert.deepEqual({read:await lastRead(p),cards:await ids(p)},{read:request(0),cards:range(12)},where+' reload starts at the first page, preserves filters, and does not duplicate page two');
                assert.equal(await p.evaluate('document.querySelector(".ct-sort").value'), 'views');
                assert.equal(await p.evaluate('document.querySelector(".ct-self").classList.contains("active")'),true);
                await activate(p,'#ch-clips-grid .ch-rail-manual button',width===390);
                await h.eventually(async()=>assert.deepEqual(await ids(p),range(24),where+' next page still appends exactly once'));
                assert.deepEqual(await lastRead(p),request(12));
                await activate(p,'#fixture-refresh',width===390);await p.evaluate('window.reloading');
                // A held second-page answer must not append to the newly refreshed first page.
                await p.evaluate('window.hold=true');
                await activate(p,'#ch-clips-grid .ch-rail-manual button',width===390);
                await h.eventually(async()=>assert.equal(await p.evaluate('typeof release'), 'function'));
                await activate(p,'#fixture-refresh',width===390);await p.evaluate('window.reloading');
                await p.evaluate('release()');await p.evaluate('new Promise(r=>setTimeout(r,0))');
                assert.deepEqual(await ids(p),range(12),where+' stale page-two read stays discarded');
                assert.deepEqual(await lastRead(p),request(0));
                await p.evaluate('window.hold=false;window.empty=true');
                await activate(p,'#fixture-refresh',width===390);await p.evaluate('window.reloading');
                assert.deepEqual(await ids(p),[]);
                assert.match(await p.evaluate('document.getElementById("ch-clips-grid").textContent'),/No clips found/);
                assert.equal(await p.evaluate('document.documentElement.scrollWidth<=innerWidth'),true,where+' no sideways page overflow');
                console.log(where+': page 1→2→refresh 1→2, active filters kept, held second page discarded, empty handled');
            }finally{await p.close();}
        }
    }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
