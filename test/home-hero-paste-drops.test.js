'use strict';
process.env.NODE_ENV = 'test';
// Only invented display metadata. No media, real accounts, Community requests or provider work.
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const media = require('../server/media-client');
    const pastes = require('../server/pastes-client');
    const nativeFetch = globalThis.fetch;
    let permittedOrigin = null;
    globalThis.fetch = (input, opts) => {
        const url = new URL(typeof input === 'string' ? input : input.url || String(input));
        if (url.origin !== permittedOrigin) throw Error('External request blocked by fixture');
        return nativeFetch(input, opts);
    };
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });
    pastes.listPastes = async () => ({ pastes: [] });
    media.getVod = async () => { throw Error('Unexpected VOD detail'); };
    const owner = Number((await db.run("INSERT INTO users (username, display_name, stream_key) VALUES ('fixturehero', 'Fixture Hero', ?) RETURNING id", ['z'.repeat(32)])).lastInsertRowid);
    const stream = Number((await db.run('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [owner])).lastInsertRowid);
    for (const id of [31,32]) await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 10, ?)", [stream,id]);
    media.rundownSourceAuthority = async () => ({ exists: true, visibility: 'public' });
    const rows = new Map([['fixture-one', {slug:'fixture-one', visibility:'public'}]]);
    let reads=0;
    pastes.getPaste = async (slug) => { reads++; return rows.get(slug) || null; };
    const freshUntil = Date.now()+3600000;
    const a={vodId:31, title:'One frame', thumbnail:'https://example.invalid/one.jpg', userId:owner, offset:5, freshUntil, pasteSlug:'fixture-one'};
    const b={vodId:32, title:'Independent frame', thumbnail:'https://example.invalid/independent.jpg', userId:owner, offset:5, freshUntil};
    const set=async (moments)=>db.setState('home_hero_moments',JSON.stringify({moments}));
    await set([a,b]);
    const home=require('../server/home/routes');
    const pages=require('../server/seo/pages');
    const app=express();
    app.use('/api/home',home);
    const server=http.createServer(app);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    permittedOrigin=`http://127.0.0.1:${server.address().port}`;
    const base=permittedOrigin+'/api/home';
    const get=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r.json();};
    const titles=items=>items.map(m=>m.title).sort();
    const momentCards=hero=>hero.media.filter(it=>it.kind==='moment');
    try {
        const both=['Independent frame','One frame'];
        let hero=await get('/hero');
        assert.deepEqual(titles(hero.moments),both);
        assert.deepEqual(titles(momentCards(hero)),both);
        assert.deepEqual(titles((await get('/pulse')).moments),both);
        assert.equal(await pages._homeHeroImage(),a.thumbnail);
        // The public display's metadata source now withholds this card; no worker refresh is run.
        for (const row of [{slug:'fixture-one',visibility:'unlisted'},{slug:'fixture-one',visibility:'public',audience:'people'},null]) {
            if (row) rows.set('fixture-one',row); else rows.delete('fixture-one');
            assert.deepEqual(titles((await get('/hero')).moments),['Independent frame'],'withheld fixture is not shown');
            rows.set('fixture-one',{slug:'fixture-one',visibility:'public'});
            assert.deepEqual(titles((await get('/hero')).moments),both,'available fixture returns');
        }
        rows.delete('fixture-one');
        hero=await get('/hero');
        assert.deepEqual(titles(hero.moments),['Independent frame'],'warm hero drops the unavailable card');
        assert.deepEqual(titles(momentCards(hero)),['Independent frame'],'warm collage drops that card');
        assert.deepEqual(titles((await get('/pulse')).moments),['Independent frame'],'warm pulse drops that card');
        assert.equal(await pages._homeHeroImage(),b.thumbnail);
        assert.ok(reads>0,'the display checks the existing metadata reader');
        // Exact same VOD and offset, replacement picture: the cached collage must not keep the old thumbnail.
        const replacement={...a,thumbnail:'https://example.invalid/replacement.jpg',pasteSlug:'fixture-two', title:'New frame'};
        rows.set('fixture-two',{slug:'fixture-two',visibility:'public'});
        await set([replacement,b]);
        hero=await get('/hero');
        assert.deepEqual(titles(hero.moments),['Independent frame','New frame']);
        assert.ok(!momentCards(hero).some(m=>m.thumbnail===a.thumbnail),'no old thumbnail in warm collage');
        assert.equal(await pages._homeHeroImage(),replacement.thumbnail);
        // Legacy guarded URL without a separate paste slug still names that same metadata record.
        await set([{...replacement,pasteSlug:undefined,thumbnail:'https://openvibe.community/p/fixture-two/screenshot'},b]);
        assert.deepEqual(titles(await home.heroMoments()),['Independent frame','New frame']);
        rows.delete('fixture-two');
        assert.deepEqual(titles(await home.heroMoments()),['Independent frame']);
        rows.set('fixture-two',{slug:'fixture-two',visibility:'public'});
        assert.deepEqual(titles(await home.heroMoments()),['Independent frame','New frame']);
        // Both simultaneous public-label readers get the same picture; neither consumes the other's answer.
        let arrivals=0, release;
        const held=new Promise(resolve=>{release=resolve;});
        pastes.getPaste=async slug=>{ arrivals++; if(arrivals===2) release(); await held; return rows.get(slug); };
        const [firstReader,secondReader]=await Promise.all([home.heroMoments(),home.heroFrames()]);
        assert.equal(arrivals,2);
        assert.deepEqual(titles(firstReader),['Independent frame','New frame']);
        assert.deepEqual(titles(secondReader),['Independent frame','New frame']);
        // A late catalogue reply cannot bring a withdrawn display card back.
        let started, finish;
        const firstStarted = new Promise(resolve=>{started=resolve;});
        const slow = new Promise(resolve=>{finish=resolve;});
        let first = true;
        pastes.getPaste=async slug=>{
            if (first) { first=false; const snapshot=rows.get(slug); started(); await slow; return snapshot; }
            return null;
        };
        const older=home.heroMoments();
        await firstStarted;
        assert.deepEqual(titles(await home.heroFrames()),['Independent frame']);
        finish();
        assert.deepEqual(titles(await older),['Independent frame']);
        // Inconsistent display references are not rendered, even when their separate dummy labels are present.
        pastes.getPaste=async slug=>rows.get(slug);
        await set([{...replacement,pasteSlug:'fixture-one',thumbnail:'https://openvibe.community/p/fixture-two/screenshot'},b]);
        rows.set('fixture-one',{slug:'fixture-one',visibility:'public'});
        assert.deepEqual(titles(await home.heroMoments()),['Independent frame']);
        await set([replacement,b]);
        // Independent frame gets no paste lookup, even while the other metadata reader is unavailable.
        pastes.getPaste=async()=>{throw Error('fixture unavailable');};
        assert.deepEqual(titles(await home.heroMoments()),['Independent frame']);
        console.log('home-hero-paste-drops: ok');
    } finally { server.close(); globalThis.fetch=nativeFetch; }
    process.exit(0);
})().catch(err=>{console.error(err);process.exit(1);});
