'use strict';
/**
 * The home hero's slogans (server/ai/slogan-job.js) and the Star of OpenVibe (server/home/star-job.js) send each
 * streamer's stored AI overview to OpenVibe.AI, and what comes back is shown to everybody. They read it as the channel
 * page does (media-proxy/hidden-streams.js overviewShown), on the real test database with Media answered here:
 *   - an overview written while a stream that is private now was public is not sent; an open streamer's is
 *   - a recording made private while the slogan job read its other inputs counts: the overview goes with it
 *   - Media not answering sends no overview (never "nothing is hidden")
 *   - the streamer's own "hide my AI overview" switch is kept
 *   node --import ./test/helpers/pg-preload.mjs test/hero-overview-hidden-stream.test.js
 */
const assert = require('assert');

(async () => {
    console.log = () => {};
    console.warn = () => {};
    const say = (...a) => process.stdout.write(a.join(' ') + '\n');
    const db = require('../server/db/database');
    await db.initDb();

    const ago = (min) => new Date(Date.now() - min * 60000).toISOString().replace('T', ' ').slice(0, 19);
    const mk = async (username, overview) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const uid = Number((await db.get('SELECT id FROM users WHERE username = ?', [username])).id);
        await db.ensureChannel(uid);
        const sid = Number((await db.run(`INSERT INTO streams (user_id, title, is_live, started_at, ended_at, duration_seconds, peak_viewers)
            VALUES (?, 'Night', 0, ?, ?, 3600, 3) RETURNING id`, [uid, ago(600), ago(300)])).lastInsertRowid);
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 600, ?)", [sid, 9000 + sid]);
        // Written from public pastes, leaving nothing out: it was written while every stream was public.
        await db.run(`INSERT INTO streamer_overviews (user_id, overview, overview_short, model, sources, generated_at)
            VALUES (?, ?, ?, 'fixture', ?, ov_now())`, [uid, overview, overview, JSON.stringify({ public_pastes: true, without: [] })]);
        return { uid, sid, vod: 9000 + sid };
    };
    const open = await mk('heroopen', 'OPEN overview of fishing streams');
    const closed = await mk('heroclosed', 'SECRET overview of a stream now private');

    // OpenVibe.Media, as the recordings are now.
    const media = require('../server/media-client');
    const audience = new Map([[open.vod, 'public'], [closed.vod, 'public']]);
    const owners = new Map([[open.uid, open], [closed.uid, closed]]);
    let down = false, onPublicList = null;
    media.listVods = async (q = {}) => {
        if (!q.include_private) { if (onPublicList) { const f = onPublicList; onPublicList = null; await f(); } return { vods: [] }; }
        if (down) throw new Error('media down');
        const who = owners.get(Number(q.user_id));
        if (!who || q.offset) return { vods: [] };
        const v = audience.get(who.vod);
        return { vods: [{ id: who.vod, user_id: who.uid, stream_id: who.sid, visibility: v, is_public: v === 'public', status: 'ready' }] };
    };

    const insights = require('../server/chat/insight-client');
    insights.getGlobal = async () => null;
    insights.getUser = async () => null;
    const chatReads = require('../server/chat/chat-reads');
    chatReads.topChatters = async () => [];
    chatReads.streamStats = async () => ({ messages: 0, chatters: 0, sounds: 0 });
    require('../server/rundown/read').sloganTakeTitles = async () => [];
    const ai = require('../server/ai/ai-analysis');
    ai.isEnabled = async () => true;
    ai.withinBudget = async () => true;
    const llm = require('../server/ai/llm');
    llm.isEnabled = () => true;
    llm.withinBudget = () => true;
    const sent = [];
    require('../server/ai/ai-service').structured = async (name, input) => {
        sent.push({ name, text: JSON.stringify(input) });
        if (name === 'live.home.star') return { username: 'heroopen', headline: 'Fishing all night', reason: 'Steady streams.' };
        return { audiences: ['Radio listeners', 'Map makers', 'Star spotters', 'Quiet minds', 'Camp cooks', 'Boat builders'] };
    };
    const hidden = require('../server/media-proxy/hidden-streams');
    const slogans = require('../server/ai/slogan-job');
    const star = require('../server/home/star-job');
    const last = (name) => [...sent].reverse().find((s) => s.name === name).text;
    const fresh = async () => { hidden._reset(); await db.run("UPDATE streamer_overviews SET generated_at = ov_now()"); };

    // Both public: both overviews are sent (the check lets a public one through).
    await fresh();
    await slogans.tick();
    assert.match(last('live.hero.slogans'), /OPEN overview/);
    assert.match(last('live.hero.slogans'), /SECRET overview/, 'while the stream is public its overview is sent');

    // The recording went private after the overview was written.
    audience.set(closed.vod, 'private');
    await fresh();
    await slogans.tick();
    assert.match(last('live.hero.slogans'), /OPEN overview/, 'an open streamer\'s overview is still sent');
    assert.doesNotMatch(last('live.hero.slogans'), /SECRET/, 'slogans: an overview that may tell of a private stream is not sent');

    await fresh();
    await star.rotate({ force: true });
    assert.match(last('live.home.star'), /OPEN overview/);
    assert.doesNotMatch(last('live.home.star'), /SECRET/, 'star: an overview that may tell of a private stream is not sent');

    // Made private while the slogan job read its other inputs (the public recordings list): still not sent.
    audience.set(closed.vod, 'public');
    await fresh();
    onPublicList = async () => { audience.set(closed.vod, 'private'); hidden._reset(); };
    await slogans.tick();
    assert.doesNotMatch(last('live.hero.slogans'), /SECRET/, 'a stream made private while the job waited counts');

    // Made private while the public Rundown take titles were checked, the read that comes after the overviews: Live hears
    // of it (rundown/visibility.js noteVodChange → forgetRecording), and the overview is not sent.
    audience.set(closed.vod, 'public');
    await fresh();
    const rundownRead = require('../server/rundown/read');
    const noTitles = rundownRead.sloganTakeTitles;
    rundownRead.sloganTakeTitles = async () => { audience.set(closed.vod, 'private'); await hidden.forgetRecording(closed.vod, closed.sid); return []; };
    try { await slogans.tick(); } finally { rundownRead.sloganTakeTitles = noTitles; }
    assert.match(last('live.hero.slogans'), /OPEN overview/, 'the open streamer\'s overview still goes');
    assert.doesNotMatch(last('live.hero.slogans'), /SECRET/, 'a stream made private while the take titles were read counts');

    // Media not answering: no overview at all, not every one.
    audience.set(closed.vod, 'public');
    down = true;
    await fresh();
    await slogans.tick();
    assert.doesNotMatch(last('live.hero.slogans'), /OPEN overview|SECRET/, 'slogans: Media silent sends no overview');
    await fresh();
    await star.rotate({ force: true });
    assert.doesNotMatch(last('live.home.star'), /OPEN overview|SECRET/, 'star: Media silent sends no overview');
    down = false;

    // The streamer hid their AI overview.
    await db.run("UPDATE channels SET ai_overview_pref = 'hide' WHERE user_id = ?", [open.uid]);
    await fresh();
    await slogans.tick();
    assert.doesNotMatch(last('live.hero.slogans'), /OPEN overview/, 'slogans: a hidden overview is not sent');
    assert.match(last('live.hero.slogans'), /SECRET overview/);
    await fresh();
    await star.rotate({ force: true });
    assert.doesNotMatch(last('live.home.star'), /OPEN overview/, 'star: a hidden overview is not sent');

    say('hero overview hidden stream: private, changed-while-waiting, Media silent and hidden overviews are never sent');
    process.exit(0);
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
