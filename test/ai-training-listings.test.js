'use strict';
// Public listing metadata only: invented author labels and already-selected rows. No live data or reader calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = process.env.LISTING_SOURCE_ROOT || path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, 'server', name), 'utf8');
function moduleOf(name, deps) {
    const module = { exports: {} };
    vm.runInNewContext(read(name), { module, require: n => { assert.ok(Object.hasOwn(deps,n), n); return deps[n]; }, console, setTimeout, clearTimeout });
    return module.exports;
}
const A='usr_'+'A'.repeat(26), B='usr_'+'B'.repeat(26);
let enabled=true, answers=new Map([[A,true],[B,false]]), looked=0;
const aiTraining = { enabled: () => enabled, trainNow: s => answers.get(s) === true };
const layer = { NO_TRAIN_SIGNAL:'search=yes, ai-input=yes, ai-train=no', noTraining: res => res.set('X-Robots-Tag','noai, noimageai') };
const training = moduleOf('auth/ai-training-lists.js', { './ai-training': aiTraining, './identity-sync': { async subjectsOf(ids) { looked++; return new Map(ids.map(id=>[Number(id),Number(id)===1?A:B])); } }, 'openvibe-shared/agent-layer':layer });
const sample = [{kind:'vod',creator_subject_id:A},{kind:'clip',creator_subject_id:A,channel_subject_id:B},{kind:'paste',channel:{subject_id:A}}];
const router={get(route,fn){this[route]=fn;}};
const out={ items:sample, partial:false, sort:'new' };
const feed={ page:async()=>out };
moduleOf('content/routes.js', { express:{Router:()=>router},'./feed':feed,'../auth/ai-training-lists':training });
const response=()=>({ headers:{},set(k,v){this.headers[k]=v;return this;},json(v){this.body=v;return this;} });
const request=async()=>{const res=response();await router['/feed']({query:{}},res);return res;};
(async()=>{
    assert.deepEqual(Array.from(training.feedSubjects([{kind:'paste',_trainSubject:B,channel:null},{kind:'clip',ai:true,channel_subject_id:A,creator_subject_id:null}])),[B,A],'paste author without a local channel and AI clip source');
    const first=await request();
    assert.equal(first.headers['Content-Signal'],layer.NO_TRAIN_SIGNAL,'mixed-author public JSON says no');
    assert.deepEqual(first.body.items,sample,'ordinary response unchanged');
    assert.equal(first.headers['Cache-Control'],'private, no-store');
    assert.deepEqual(JSON.parse(JSON.stringify({...out,[training.TRAIN_SUBJECTS]:[A,B]})),out,'internal authors are not serialized');
    answers.set(B,true);
    const yes=await request();assert.ok(!yes.headers['Content-Signal'],'same kept listing, now all yes');
    answers.set(B,false);
    assert.equal((await request()).headers['Content-Signal'],layer.NO_TRAIN_SIGNAL,'same kept listing, author now no');
    for(const [kind,rows] of [['vod',[{user_id:1},{user_id:2}]],['clip',[{user_id:1,channel_user_id:2}]],['paste',[{subject_id:A},{owner_subject:B}]]]){
        const res=response();await training.signalMedia(res,[[kind,rows]]);assert.equal(res.headers['Content-Signal'],layer.NO_TRAIN_SIGNAL,kind+' mixed listed authors');
        answers.set(B,true);const ok=response();await training.signalMedia(ok,[[kind,rows]]);assert.ok(!ok.headers['Content-Signal'],kind+' all yes');answers.set(B,false);
    }
    const unknown=response();await training.signalMedia(unknown,[['paste',[{}]]]);assert.equal(unknown.headers['Content-Signal'],layer.NO_TRAIN_SIGNAL,'unknown is not a yes');
    // Actual Markdown handoff: use the real renderer entry with only its returned list metadata and a harmless HTML view.
    const source=read('seo/pages.js');const decide=source.split('\n').find(l=>l.startsWith('const _train = '));
    const train=vm.runInNewContext(decide+'\n_train',{aiTraining,trainLists:training});
    const meta={title:'Sample list',trainSubjects:[A,B]};
    let options;
    const pages={SEO_ROUTE_RE:/.*/, _pageParam:()=>1, _pageMeta:async(p,o)=>{options=o;return meta;},_train:train,render:()=>'<main>Sample list</main>'};
    const agent=moduleOf('agent-pages.js',{'./seo/pages':pages,'./auth/ai-training':aiTraining,'./web/robots-header':{}}).createAgentPages(()=>({}));
    const twin=await agent.renderPublicPage('/@sample',{query:new URLSearchParams('section=clips')});
    assert.equal(twin.train,false);assert.deepEqual(Array.from(twin.authors),[A,B]);assert.equal(options.query.section,'clips');
    answers.set(B,true);assert.equal((await agent.renderPublicPage('/clips')).train,true,'all yes Markdown');
    enabled=false;const before=looked;const off=response();await training.signalMedia(off,[['clip',[{user_id:1,channel_user_id:2}]]]);assert.deepEqual(off.headers,{});assert.equal(looked,before,'switch off performs no author lookup');
    assert.equal((await request()).headers['Content-Signal'],undefined);assert.equal((await agent.renderPublicPage('/clips')).train,undefined);
    console.log('ai-training-listings: public JSON, mixed/all-yes, kept answer change, media/paste marker and Markdown handoff passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
