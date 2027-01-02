'use strict';
// Exact browser response-adoption statements in an inert deferred-promise fixture.
// No real configuration, account, service, provider, write, or network is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = 'public/js/ai-viewers.js';
const source = process.env.OV_AIV_DISPLAY_BASE ? require('node:child_process').execFileSync('git', ['show', process.env.OV_AIV_DISPLAY_BASE + ':' + file], {cwd:path.join(__dirname,'..'),encoding:'utf8'}) : fs.readFileSync(path.join(__dirname,'..',file),'utf8');
function segment(start,end,at=0) {
    const a=source.indexOf(start,at), b=source.indexOf(end,a+start.length);
    assert.ok(a>=0&&b>a, 'production display statement exists: '+start);
    return source.slice(a,b);
}
const take=segment('    function takeAnswer(', '    // Config writes');
const load=segment('        try {','            const c = _cfg',source.indexOf('window.loadAiViewers =')).replace('        try {','');
const mute=segment("toast(d.message || 'ok', 'success');",'loadAivRoster();',source.indexOf('window.aivMuteBot =')).replace("toast(d.message || 'ok', 'success');",'');
const fake=value=>({settings:{label:value},config:{caption:value}});
function fixture() {
    const reads=[], paints=[], rosters=[];
    const ctx=vm.createContext({api(){let release;const result=new Promise(r=>{release=r;});reads.push(release);return result;},paints,rosters});
    vm.runInContext(`let _cfg=null,_askSeq=0,_cfgAt=0,_localAt=0;${take}\nasync function load(){${load}\npaints.push(_cfg.settings.label);}\nasync function refresh(){${mute}\nrosters.push(_cfg.settings.label);}\nfunction confirmed(next){if(takeAnswer(++_askSeq,next))paints.push(_cfg.settings.label);}\nfunction current(){return _cfg.settings.label;}`,ctx);
    return {reads,paints,rosters,load:ctx.load,refresh:ctx.refresh,confirmed:ctx.confirmed,current:ctx.current};
}
(async()=>{
    const a=fixture();const held=a.load();a.confirmed(fake('saved'));a.reads[0](fake('old'));await held;
    assert.equal(a.current(),'saved','a slow load cannot replace a newer accepted display');
    assert.deepEqual(a.paints,['saved'],'a disregarded load cannot repaint');
    const fresh=a.load();a.reads[1](fake('fresh'));await fresh;
    assert.deepEqual(a.paints,['saved','fresh'],'a newer load paints normally');
    const x=a.load(),y=a.load();a.reads[3](fake('latest'));await y;a.reads[2](fake('older'));await x;
    assert.equal(a.current(),'latest');assert.deepEqual(a.paints,['saved','fresh','latest'],'reverse-order loads keep the last accepted paint');
    const b=fixture();b.confirmed(fake('initial'));const wait=b.refresh();b.confirmed(fake('saved'));b.reads[0](fake('old'));await wait;
    assert.equal(b.current(),'saved','a slow refresh cannot replace a newer accepted display');
    assert.deepEqual(b.rosters,['saved'],'refresh uses current accepted metadata');
    const later=b.refresh();b.reads[1](fake('fresh'));await later;
    assert.deepEqual(b.rosters,['saved','fresh'],'new refresh still paints');
    console.log('ai-viewers stale config display: both response paths, both orders, and fresh controls passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
