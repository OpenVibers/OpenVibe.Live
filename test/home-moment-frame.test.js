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
    // Main's #1734: a hero moment carries when its stream ended, and is shown only within the freshness policy's 48 hours.
    const sqlTime = ms => new Date(ms).toISOString().replace('T',' ').slice(0,19);
    const stream = {id:1, started_at:sqlTime(Date.now() - 3 * 3600_000), ended_at:sqlTime(Date.now() - 3600_000), is_live:0};
    const vod = {id:17, stream_id:1, user_id:5, username:'fixture', title:'Catch the flying ball',
        duration_seconds:200, playback_url:'/v/clip.mp4', visibility:'public', status:'ready'};
    let present = true, allowed = true, extract = true, retireDuringExtraction = false, writes = 0;
    let secondVod = null, sharedWithPeople = false;
    media.listVods = async () => ({vods:[vod]});
    // sharedWithPeople: Media still answers visibility 'public' for a recording share.v1 gives to named people only
    // (main's #1944): its frame is off the hero like a withdrawn one.
    media.getVod = async id => Number(id) === vod.id ? (present ? {...vod, ...(sharedWithPeople ? {audience:'people'} : {})} : null) : secondVod;
    media.publicUrl = uri => 'http://127.0.0.1:9' + uri;
    media.vodPlaybackUrl = () => 'http://127.0.0.1:9/v/fallback.mp4';
    db.getState = async k => state.get(k);
    db.setState = async (k, v) => { state.set(k,v); };
    db.isAiDerivationEnabled = db.isAiDerivationEnabledStrict = async id => (allowed && id === vod.user_id) || (secondVod !== null && id === secondVod.user_id);
    // The readers' own opt-out read (home/routes.js heroMomentPicks) follows the same switch.
    db.getChannelsByUserIds = async ids => Object.fromEntries(await Promise.all(ids.map(async id => [id, {ai_derivation_enabled: await db.isAiDerivationEnabledStrict(Number(id)) ? 1 : 0}])));
    // Main's #1790: a hero moment shows only while Media confirms its recording public now (publicMomentOwner: Live's
    // stream_history binding, then Media's rundownSourceAuthority). The proof follows the same VOD state as getVod.
    db.get = async (sql, params = []) => sql.includes('stream_history h')
        ? (Number(params[0]) === vod.id || Number(params[0]) === secondVod?.id ? {stream_id:stream.id, user_id:Number(params[0]) === vod.id ? vod.user_id : secondVod.user_id} : null)
        : sql.includes('COUNT') ? {c:1} : stream;
    media.rundownSourceAuthority = async (_streamId, vodId) => {
        const v = await media.getVod(vodId);
        if (!v) return {exists:false, visibility:null};
        return {exists:true, visibility: v.audience === 'people' ? 'people' : (v.visibility || 'private')};
    };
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
    // Fresh footage, with its stream's end as the verdict says it (main's #1734 stamps it on the moment).
    policy.classifySource = ({stream: st} = {}) => {
        const e = st && st.ended_at != null ? (typeof st.ended_at === 'number' ? st.ended_at : Date.parse(String(st.ended_at).replace(' ','T') + 'Z')) : null;
        return {ok:true, archival:false, endedAt:e, capturedAt:null, ageHours:1};
    };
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

    // The home page waits 1.5 s for its first hero frame and is sent without one after that. Here every read behind the
    // frame runs in this process, and on a busy machine they took longer (12-31): the page was sent without the frame
    // and each first-paint check below was a check of the clock. They wait for the frame itself instead; a frame that is
    // not there answers at once, so the checks that one is left out still ask the page.
    seo._homeFrameWait.ms = 60000;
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
    assert.equal(JSON.parse(state.get('home_hero_moments')).moments[0].thumbnail, first.thumbnail, 'retired read cannot replace the committed pointer');
    assert.deepEqual(await home.heroMoments(), [], 'the kept pointer is not displayed while its VOD is withdrawn');
    retireDuringExtraction = false;
    present = true;
    assert.equal((await home.heroMoments())[0]?.thumbnail, first.thumbnail, 'the committed frame returns when its VOD is public');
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
    // Every selection surface follows the actual JPEG independently of a warm non-moment cache.
    const check = async (label, expected, missing) => {
        const page = await request('/');
        const hero = await request('/api/home/hero');
        const pulse = await request('/api/home/pulse');
        assert.deepEqual([page.status, hero.status, pulse.status], [200, 200, 200], label);
        const body = await page.text();
        const cards = await hero.json();
        const activity = await pulse.json();
        for (const url of missing) {
            assert.ok(!body.includes(url), label + ': no preload or first-paint layer for the unavailable image');
            assert.ok(!cards.moments.some(m => m.thumbnail === url), label + ': no hero image');
            assert.ok(!cards.media.some(m => m.thumbnail === url), label + ': no collage card');
            assert.ok(!activity.moments.some(m => m.thumbnail === url), label + ': no pulse card');
            assert.equal((await request(url)).status, 404, label + ': the matching origin image is unavailable');
        }
        if (expected) {
            assert.ok(body.includes(expected), label + ': remaining frame paints first');
            assert.equal(cards.moments[0]?.thumbnail, expected, label + ': remaining hero image');
            assert.ok(cards.media.some(m => m.thumbnail === expected), label + ': remaining collage card');
            assert.equal(activity.moments[0]?.thumbnail, expected, label + ': remaining pulse card');
            assert.deepEqual(Buffer.from(await (await request(expected)).arrayBuffer()), bytes);
        } else {
            assert.doesNotMatch(body, /rel="preload" as="image"/, label + ': default background requires no preload');
            assert.deepEqual(cards.moments, [], label);
            assert.ok(cards.media.every(m => m.kind !== 'moment'), label);
            assert.deepEqual(activity.moments, [], label);
        }
        assert.ok(cards.media.some(m => m.kind === 'vod'), label + ': ordinary collage media is unchanged');
    };
    const goodBatch = state.get('home_hero_moments');
    const photoFile = path.join(spool, replacement.thumbnail.slice('/data/ai-moments/'.length));
    const clock = Date.now;
    let timeShift = 0;
    const cold = () => { timeShift += 11 * 60_000; seo._clearCache(); };
    Date.now = () => clock() + timeShift;
    try {
        await check('warm available', replacement.thumbnail, []);
        for (const [label, unavailable, restore] of [
            ['owner opts out', () => { allowed = false; }, () => { allowed = true; }],
            ['VOD withdrawn', () => { present = false; }, () => { present = true; }],
            ['VOD shared with named people only', () => { sharedWithPeople = true; }, () => { sharedWithPeople = false; }],
            ['JPEG file goes missing', () => fs.unlinkSync(photoFile), () => fs.writeFileSync(photoFile, bytes)],
        ]) {
            // The job confirms the stored set between runs (every five minutes): main's #1734 lease (at most 15 minutes
            // past the last confirmation) is renewed while the frame is available, before this case's clock jumps.
            await job.tick({clip:false});
            unavailable();
            try {
                const previousBuilds = builds;
                await check('warm: ' + label, null, [replacement.thumbnail]);
                assert.equal(builds, previousBuilds, label + ': warm stats are still cached');
                cold();
                await check('cold: ' + label, null, [replacement.thumbnail]);
                assert.ok(builds > previousBuilds, label + ': cold renderer rebuilt stats');
            } finally { restore(); }
            await check('warm restored: ' + label, replacement.thumbnail, []);
        }
        secondVod = {...vod, id:18, user_id:6};
        const second = require('../server/ai/moment-frames').storeHeroFrame(secondVod.id, photoFile);
        const batch = JSON.parse(goodBatch);
        // Both confirmed now (freshUntil, main's #1734), each with its own channel, as the job stores them.
        batch.moments[0].freshUntil = Date.now() + 15 * 60_000;
        batch.moments.push({...batch.moments[0], vodId:secondVod.id, userId:secondVod.user_id, thumbnail:second});
        state.set('home_hero_moments', JSON.stringify(batch));
        allowed = false;
        await check('warm: a healthy sibling survives instead of the retired first frame', second, [replacement.thumbnail]);
        cold();
        await check('cold: a healthy sibling survives instead of the retired first frame', second, [replacement.thumbnail]);
    } finally {
        Date.now = clock;
    }
    // Made private while its frame went to the vision run (main's #1894, ai/frame-visibility.js): that run carries a
    // guard asking Media now, right before the request leaves, and the VOD is not promoted.
    {
        secondVod = null;
        allowed = true;
        const before = state.get('home_hero_moments');
        ai.isEnabled = ai.bulkWithinBudget = async () => true;
        require('../server/ai/ai-service').structured = async () => null;
        let guarded = null, privateNow = false;
        const listed = media.getVod;
        media.getVod = async id => { const v = await listed(id); return v && privateNow ? {...v, visibility:'private', is_public:false} : v; };
        ai.analyzeImagePaste = async (_file, _title, _kind, opts = {}) => { guarded = opts.guard; privateNow = true; return null; };
        await run();
        assert.equal(typeof guarded, 'function', 'the vision run of a moment frame carries a guard');
        assert.equal(await guarded(), false, 'its guard says no once Media says the VOD is private');
        const shown = s => JSON.parse(s || '{}').moments?.map(m => m.thumbnail) || [];
        assert.deepEqual(shown(state.get('home_hero_moments')).filter(t => !shown(before).includes(t)), [], 'a VOD made private while its frame was looked at is not promoted');
        privateNow = false;
        assert.equal(await guarded(), true, 'and yes while it is public');
    }
    assert.deepEqual(unexpected, [], 'no external request, even if a renderer catches it');
    console.log('✓ Home serves only the exact current selected JPEG; missing/withdrawn and repeat picks preserve the accepted frame and no Paste');
}
main().catch(e=>{console.error(e); process.exitCode=1;}).finally(()=>{ global.fetch=realFetch; server?.close(); fs.rmSync(spool,{recursive:true,force:true}); });
