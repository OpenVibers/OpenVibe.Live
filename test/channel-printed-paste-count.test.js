'use strict';
// Real SSR card strings and browser activation helper, synthetic public metadata only.
// No collector, no views script, no service/account reads, and no requests.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {parseHTML}=require('linkedom');
const src=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
const seo=src('server/seo/pages.js'),app=src('public/js/app.js');
function cut(s,n,optional=false){const a=s.indexOf('function '+n+'(');if(a<0&&optional)return '';assert.ok(a>=0,n);return s.slice(a,s.indexOf('\n}',a)+2);}
const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
const ctx=vm.createContext({esc,clean:String,abs:String,pasteHref:s=>'/p/'+s,videoUrl:(k,id)=>'/v/'+id,isoDate:()=>'',_day:()=>'',_ago:()=>'',_exactDay:()=>'',_fmtDur:()=>'',glyphs:{svg:()=>''},_pastePublic:()=>true,require:()=>({previewOf:()=>null}),navigator:{}});
vm.runInContext([cut(seo,'_printedPasteCount',true),cut(seo,'_channelRailHtml'),cut(seo,'_sectionCard'),cut(app,'ovViewsOptedOut'),cut(app,'activatePrintedPasteCounts',true)].join('\n'),ctx);
const base={slug:'fixture-paste',visibility:'public',title:'Example',created_at:1};
const render=(row,mode)=>parseHTML(mode==='rail'?ctx._channelRailHtml([row],'paste'):ctx._sectionCard(row,'pastes',{url:'/p/'+row.slug,name:row.title,at:null})).document;
for(const mode of ['rail','section']){
    for(const views of [0,42,'123',undefined,null,'',-1,1.5,Number.MAX_SAFE_INTEGER+1]){
        const doc=render({...base,views},mode),card=doc.querySelector('a'),slot=card.querySelector('[data-ov-paste-ref]');
        assert.ok(slot,mode+' has one inert count slot');assert.equal(card.querySelectorAll('[data-ov-paste-ref]').length,1);
        assert.equal(slot.getAttribute('data-ov-paste-ref'),'community:paste:fixture-paste');
        assert.equal(card.hasAttribute('data-ov-view'),false,'SSR does not create a second impression');
        assert.equal(slot.hasAttribute('data-ov-view-count'),false,'cached SSR is inert before browser choice');
        const known=[0,42,'123'].includes(views);assert.equal(slot.hasAttribute('data-ov-views'),known);
        assert.equal(slot.textContent.trim(),known?`${views} view${Number(views)===1?'':'s'}`:'');
        ctx.navigator={};ctx.activatePrintedPasteCounts(doc);
        assert.equal(slot.getAttribute('data-ov-view-count'),'community:paste:fixture-paste');
        assert.equal(card.hasAttribute('data-ov-view'),false,'standalone count only');
        for(const flag of [{globalPrivacyControl:true},{doNotTrack:'1'}]){
            const fresh=render({...base,views:7},mode);ctx.navigator=flag;ctx.activatePrintedPasteCounts(fresh);
            assert.equal(fresh.querySelector('[data-ov-view-count]'),null,'opted-out cached markup stays inert');
            assert.equal(fresh.querySelector('[data-ov-paste-ref]').textContent.trim(),'7 views');
        }
    }
    for(const row of [{...base,slug:'bad slug',views:7},{...base,visibility:undefined,views:7}]){
        const doc=render(row,mode);assert.equal(doc.querySelector('[data-ov-paste-ref]'),null,'no ref guessed for an invalid identifier or unavailable public label');assert.match(doc.querySelector('a').textContent,/7 views/);
    }
}
assert.ok(!/data-ov-paste-ref|data-ov-view-count/.test(ctx._channelRailHtml([{id:10,title:'Video'}],'vod')),'unrelated video rail unchanged');
assert.ok(!/data-ov-paste-ref|data-ov-view-count/.test(ctx._sectionCard({id:10},'videos',{url:'/v/10',name:'Video'})),'unrelated section unchanged');
console.log('channel-printed-paste-count: both SSR surfaces, stable count-only ref, known/unknown and opt-out controls passed');
assert.match(src('public/js/app-channel.js'),/activatePrintedPasteCounts\(document\.getElementById\('ch-pastes-grid'\)\)/,'printed channel rail mount');
assert.match(src('public/js/channel-list.js'),/activatePrintedPasteCounts\(page\)/,'printed channel section mount');
module.exports={render,base,activationSource:[cut(app,'ovViewsOptedOut'),cut(app,'activatePrintedPasteCounts')].join('\n')};
