'use strict';
// Exercise the production picker, home renderer and mounted frame handler without recording or AI services.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const sharp = require('sharp');

const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'home-moment-frame-'));
process.env.AI_MOMENTS_PATH = spool;
const db = require('../server/db/database');
const media = require('../server/media-client');
const job = require('../server/ai/ai-moments-job');
const ai = require('../server/ai/ai-analysis');
const thumb = require('../server/media-proxy/live-thumbs');
const policy = require('../server/ai/clip-policy');
const registry = require('../server/ai/moment-registry');
const history = require('../server/streaming/stream-history');
const lookups = require('../server/media-proxy/lookups');
const seo = require('../server/seo/pages');
const home = require('../server/home/routes');
const state = new Map();
let server;
const realFetch = global.fetch;
const unexpected = [];
global.fetch = (url, args) => {
    if (new URL(String(url)).hostname !== '127.0.0.1') { unexpected.push(String(url)); throw Error('fixture disallows external requests'); }
    return realFetch(url, args);
};

async function main() {
    const bytes = await sharp({create:{width:160,height:90,channels:3,background:'#ad7060'}}).jpeg().toBuffer();
    const stream = {id:1, started_at:'2026-12-20 10:00:00'};
    const vod = {id:17, stream_id:1, user_id:5, username:'fixture', title:'Catch the flying ball',
        duration_seconds:200, playback_url:'/v/clip.mp4', visibility:'public', status:'ready'};
    let present = true, allowed = true, extract = true, retireDuringExtraction = false, writes = 0;
    media.listVods = async () => ({vods:[vod]});
    media.getVod = async () => present ? {...vod} : null;
    media.publicUrl = uri => 'http://127.0.0.1:9' + uri;
    media.vodPlaybackUrl = () => 'http://127.0.0.1:9/v/fallback.mp4';
    db.getState = async k => state.get(k);
    db.setState = async (k, v) => { state.set(k,v); };
    db.isAiDerivationEnabled = db.isAiDerivationEnabledStrict = async id => allowed && id === vod.user_id;
    db.get = async sql => sql.includes('COUNT') ? {c:1} : stream;
    db.getVodAiState = async () => ({ai_overview_short:'A performer catches a flying ball just in time.'});
    db.getStreamMemories = async () => [{offset_seconds:42, description:'Catching the flying ball with both hands'}];
    db.getStreamTranscriptSegments = db.getTimeline = async () => [];
    db.getLiveStreams = async () => [];
    let builds = 0;
    db.getHomeStats = async () => ({fixtureBuild:++builds});
    db.getHomePulse = async () => ({fixturePulse:true});
    db.getViewerTrend = async () => [];
    db.getConcurrencyBaseline = async () => null;
    require('../server/monetization/wallet-client').networkCoinStats = async () => null;
    require('../server/monetization/billing-stats').counts = async () => null;
    require('../server/streaming/viewer-totals').liveBreakdown = async () => ({total:0, ai:0});
    require('../server/chat/chat-reads').homeCounts = async () => ({});
    require('../server/chat/chat-reads').windowStats = async () => null;
    require('../server/chat/chat-reads').firstChats = async () => null;
    require('../server/home/daily-quest').readDailyQuest = async () => null;
    require('../server/auth/identity-sync').attachSubjects = async () => {};
    media.request = media.viewLiveNow = media.viewNetworkPeople = async () => null;
    require('../server/streaming/viewer-totals').liveTotal = async () => 0;
    require('../server/pastes-client').listPastes = async () => ({pastes:[]});
    lookups.withArchiveStats = async stats => stats;
    media.listClips = async () => ({clips:[]});
    lookups.clipStartTimes = async () => [];
    history.partForVod = async () => null;
    policy.siteActivity = async () => ({});
    policy.latestStreamForUser = async () => stream;
    policy.classifySource = () => ({ok:true});
    registry.usedReason = registry.isUsed = async () => false;
    registry.usedOffsets = async () => [];
    registry.record = async () => {};
    ai.isEnabled = async () => false;
    require('../server/ai/slogan-job').tick = async () => {};
    thumb.extractFrameToFile = async (_url, second, file) => {
        assert.equal(second,42, 'the selected moment, not a generic poster');
        writes++;
        if (!extract) return false;
        fs.writeFileSync(file, bytes);
        if (retireDuringExtraction) present = false;
        return true;
    };

    const app = express();
    // The old application mounted an open static directory at this exact prefix.
    let serving;
    const modulePath = '../server/ai/moment-frames';
    try { serving = require(modulePath).createRoutes({db, media}); }
    catch (err) { if (err.code !== 'MODULE_NOT_FOUND' || !err.message.includes(modulePath)) throw err; serving = express.static(spool); }
    app.use('/data/ai-moments', serving);
    app.use('/api/home', home);
    app.get('/', seo.middleware);
    server = await new Promise(resolve => { const s = app.listen(0,'127.0.0.1', () => resolve(s)); });
    const request = (url, opts) => fetch('http://127.0.0.1:' + server.address().port + url, opts);
    const run = () => job.tick({force:true, fresh:true, target:1, clip:false});

    await run();
    const [first] = await home.heroMoments();
    assert.ok(first, 'the real picker publishes a vetted moment');
    assert.match(first.thumbnail, /^\/data\/ai-moments\/hero\/17-.*\.jpg$/, 'real home reader uses the selected frame, not the generic VOD poster');
    assert.match(first.href, /[?&]t=42(?:&|$)/);
    assert.equal(JSON.parse(state.get('home_hero_moments')).moments[0].pasteSlug,null);
    const image = await request(first.thumbnail);
    assert.equal(image.status,200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()),bytes);
    assert.equal(image.headers.get('content-type'),'image/jpeg');
    assert.equal((await request(first.thumbnail,{method:'HEAD'})).status,200);
    const html = await (await request('/')).text();
    const api0 = await (await request('/api/home/hero')).json();
    const pulse0 = await (await request('/api/home/pulse')).json();
    assert.equal(api0.moments[0]?.thumbnail, first.thumbnail);
    assert.equal(pulse0.moments[0]?.thumbnail, first.thumbnail);
    const initialBuilds = builds;
    assert.ok(html.includes(first.thumbnail), 'SEO/Home includes the exact frame at first paint');

    const previous = state.get('home_hero_moments');
    const legacy = JSON.parse(previous);
    legacy.moments[0].thumbnail = 'https://media.example.test/fixture-thumbnail.jpg';
    state.set('home_hero_moments', JSON.stringify(legacy));
    assert.ok((await (await request('/')).text()).includes(legacy.moments[0].thumbnail),'existing HTTPS first paint still renders');
    state.set('home_hero_moments',previous);

    // Ordinary retired/failed and same-offset replacement cases.
    allowed = false;
    await run();
    assert.equal(writes,1,'revoked derivation never extracts a replacement');
    assert.equal((await request(first.thumbnail)).status,404);
    allowed = true;
    present = false;
    assert.equal((await request(first.thumbnail)).status,404);
    present = true;
    extract = false;
    await run();
    assert.equal((await home.heroMoments())[0].thumbnail,first.thumbnail,'no generic replacement after failed extraction');
    extract = true;
    retireDuringExtraction = true;
    await run();
    assert.equal((await home.heroMoments())[0].thumbnail,first.thumbnail,'retired read cannot replace the previous frame');
    retireDuringExtraction = false;
    present = true;
    await run();
    const [replacement] = await home.heroMoments();
    assert.notEqual(replacement.thumbnail,first.thumbnail);
    assert.equal((await request(first.thumbnail)).status,404,'old pointer has retired');
    assert.deepEqual(Buffer.from(await (await request(replacement.thumbnail)).arrayBuffer()),bytes);
    const warm = await (await request('/')).text();
    assert.ok(warm.includes(replacement.thumbnail) && !warm.includes(first.thumbnail));
    const api1 = await (await request('/api/home/hero')).json();
    const pulse1 = await request('/api/home/pulse');
    assert.equal(api1.moments[0]?.thumbnail, replacement.thumbnail);
    assert.ok(!api1.media.some(item => item.thumbnail === first.thumbnail));
    assert.equal(pulse1.headers.get('cache-control'), 'no-store');
    assert.equal((await pulse1.json()).moments[0]?.thumbnail, replacement.thumbnail);
    assert.equal(builds, initialBuilds, 'the warm Home pages keep the cached non-moment shell');
    assert.deepEqual(unexpected, [], 'no external request, even if a renderer catches it');
    console.log('✓ Home serves only the exact current selected JPEG; missing/withdrawn and repeat picks preserve the accepted frame and no Paste');
}
main().catch(e=>{console.error(e); process.exitCode=1;}).finally(()=>{ global.fetch=realFetch; server?.close(); fs.rmSync(spool,{recursive:true,force:true}); });
