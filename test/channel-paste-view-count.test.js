'use strict';
// The profile's existing Community card identity and its public count place.
// Pure rendered HTML from actual app.js and app-channel.js helpers, no tracker or service calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const read = f => fs.readFileSync(path.join(__dirname, '../public/js', f), 'utf8');
const cut = (src, name) => { const at=src.search(new RegExp(`^function ${name}\\(`,'m')); assert.ok(at>=0,name); const line=src.slice(at,src.indexOf('\n',at)); return line.endsWith('}')?line:src.slice(at,src.indexOf('\n}',at)+2); };
const app=read('app.js'), channel=read('app-channel.js');
const ctx=vm.createContext({navigator:{}, esc:s=>String(s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;'), pasteHref:s=>'/p/'+s,timeAgo:()=> '1m ago',_cardAiHTML:()=>''});
vm.runInContext([cut(app,'ovViewAttr'),cut(app,'pasteViewAttr'),cut(channel,'_channelPasteCardHTML')].join('\n'),ctx);
const card = (p) => parseHTML(ctx._channelPasteCardHTML({slug:'fixture',title:'Ordinary card',created_at:1,visibility:'public',...p},false)).document.querySelector('a');
function known(p, n) {
    const el=card(p), count=el.querySelector('[data-ov-view-count]');
    assert.equal(el.getAttribute('data-ov-view'),'community:paste:'+ (p.slug||'fixture'));
    assert.ok(count,'the linked card has exactly one count place');
    assert.equal(el.querySelectorAll('[data-ov-view-count]').length,1);
    assert.equal(count.getAttribute('data-ov-view-count'),'','the count place inherits its own card');
    assert.equal(count.getAttribute('data-ov-views'),String(n));
    assert.equal(count.textContent.trim(),String(n),'fallback is the supplied count before the tracker');
}
known({views:0},0);
known({views:42},42);
known({type:'screenshot',slug:'picture-fixture',views:'123'},123);
known({views:Number.MAX_SAFE_INTEGER},Number.MAX_SAFE_INTEGER);
for(const views of [undefined,null,'',NaN,-1,1.5,Infinity,Number.MAX_SAFE_INTEGER+1,false]) {
    const el=card({views}), count=el.querySelector('[data-ov-view-count]');
    assert.ok(count,'a public unknown number has a count place');
    assert.equal(count.hasAttribute('data-ov-views'),false,'no invented count');
    assert.equal(count.textContent.trim(),'','unknown has no fallback zero');
}
for(const flags of [{globalPrivacyControl:true},{doNotTrack:'1'}]) {
    ctx.navigator=flags; const el=card({views:7});
    assert.ok(!el.hasAttribute('data-ov-view')&&!el.querySelector('[data-ov-view-count]'),'existing unlinked markup has no count request');
    assert.match(el.querySelector('.ch-paste-meta').textContent,/7/,'the known ordinary number is still visible');
}
ctx.navigator={};
console.log('channel-paste-view-count: exact card reference and one count place; zero, known, absent and invalid fallback');
