'use strict';
// The home slogans, the daily secret and the Star of OpenVibe are OpenVibe.AI templates (roadmap WS-O task 2): against
// a stub Network (token endpoint) and a stub AI, each job sends its data (never a prompt) to live.hero.slogans,
// live.home.star and keeps its own rules on the answer
// token, only a real candidate); no answer keeps the old fallback.
//   node test/ai-templates-jobs.test.js
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');

process.env.NODE_ENV = 'test';
process.env.OV_OAUTH_CLIENT_ID = 'live';
process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const runs = [];
const answers = {};
const network = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const f = new URLSearchParams(raw); const now = Math.floor(Date.now() / 1000);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access_token: serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub: 'svc:live', actor_type: 'service', aud: [f.get('audience')], cap: ['ai.run.create'], iat: now, exp: now + 300, jti: `tok_${crypto.randomBytes(6).toString('hex')}` }, keys.privateKey), token_type: 'Bearer', expires_in: 300 }));
    });
});
const ai = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const body = raw ? JSON.parse(raw) : null;
        runs.push(body);
        res.setHeader('Content-Type', 'application/json');
        const out = answers[body.workflow];
        if (!out) { res.statusCode = 502; return res.end(JSON.stringify({ code: 'provider.unavailable' })); }
        res.statusCode = 201;
        res.end(JSON.stringify({ run: { id: 'run_01JAB2C3D4E5F6G7H8J9K0MNPA', status: 'succeeded', synthetic: false, workflow: { key: body.workflow }, output: out, usage: { tokens_in: 1, tokens_out: 1, cost_usd: 0 }, provenance: { model: 'm' } } }));
    });
});
const last = (wf) => runs.filter((r) => r.workflow === wf).pop();

(async () => {
    await new Promise((r) => network.listen(0, '127.0.0.1', r));
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${network.address().port}`;
    process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;
    const db = require('../server/db/database');
    await db.initDb();
    await db.setSetting('ai_enabled', 'true');
    try {
        // The star: only a real, eligible candidate.
        const star = require('../server/home/star-job');
        // The overview the channel page shows (hidden-streams.js overviewShown; test/hero-overview-hidden-stream.test.js checks it).
        require('../server/media-proxy/hidden-streams').overviewShown = async (uid) => (Number(uid) === 1 ? { overview_short: 'codes   rust' } : null);
        const cands = [{ id: 1, username: 'ann', display_name: 'Ann', sessions: 3, hours: 5, peak_viewers: 2, avg_peak: 1, chat_lines: 10, new_followers: 1, takes: 0, followers: 4, last_live_at: '2026-09-27', language: 'en', category: 'desktop' },
            { id: 2, username: 'bob', display_name: 'Bob', sessions: 1, hours: 1 }];
        answers['live.home.star'] = { username: 'ANN', headline: 'Rust all night', reason: 'You showed up five hours this week.' };
        const pick = await star._aiPick(cands, new Set(['bob']), 'bob');
        const sent = last('live.home.star').input;
        assert.deepStrictEqual([sent.recent_stars, sent.previous_star, sent.candidates.map((c) => c.username), sent.candidates[0].about], [['bob'], 'bob', ['ann'], 'codes rust']);
        assert.deepStrictEqual([pick.cand.username, pick.headline], ['ann', 'Rust all night']);
        answers['live.home.star'] = { username: 'bob', headline: 'x', reason: 'y' };
        assert.strictEqual(await star._aiPick(cands, new Set(['bob']), 'bob'), null, 'a recent star is refused');

        // The slogans: data in, Live's rules on the lists.
        const legacy = { audiences: Array.from({ length: 8 }, (_, i) => `crouton fans ${i}`).concat(['free snacks', 'live streaming for coders']), quips: Array.from({ length: 8 }, (_, i) => `quip number ${i}`) };
        const rundown = require('../server/rundown/read');
        const { trending, sloganTakeTitles } = rundown;
        rundown.trending = async () => [{ title: 'Unproven topic label', summary: 'topic summary not passed' }];
        // The native-DB rundown-slogan-titles suite tests exact public provenance. Here assert
        // only the sourced take titles reach the existing versioned template input.
        rundown.sloganTakeTitles = async () => ['Robot racing challenges', 'Electronics repair'];
        const job = require('../server/ai/slogan-job');
        // Existing generation and state work against an AI which has no activities field yet.
        answers['live.hero.slogans'] = legacy;
        await job.tick();
        const getPool = async () => JSON.parse(await db.getState('home_hero_slogans'));
        assert.ok(!Object.hasOwn(await getPool(), 'activities'), 'do not invent activities for a legacy answer');

        // Clean authorized inputs, prefer new evidence to yesterday's batch, and deduplicate.
        await db.setState('home_hero_slogans', JSON.stringify({ ...legacy, activities: ['LIVE CODING', 'Night rides', 'TikTok reactions', 'free streaming'] }));
        answers['live.hero.slogans'] = { ...legacy, activities: ['live coding', '  robot  racing ', 'LATE-NIGHT CHATting', 'YouTube videos', 'naked kids', 'Every word here is long', { name: 'No' }] };
        try { await job.tick(); } finally { Object.assign(rundown, { trending, sloganTakeTitles }); }
        const sl = last('live.hero.slogans');
        assert.deepStrictEqual(Object.keys(sl.input).sort(), ['count', 'global', 'streamers', 'usernames', 'users', 'vods']);
        assert.strictEqual(sl.input.count, 20);
        assert.ok(!JSON.stringify(sl.input).includes('TASK'), 'no prompt is sent');
        const pool = JSON.parse(await db.getState('home_hero_slogans'));
        assert.ok(pool.audiences.includes('crouton fans 0') && !pool.audiences.some((a) => /free/.test(a)), 'the no-free rule still applies');
        assert.ok(pool.audiences.includes('coders'), '"live streaming for" is stripped');
        assert.match(sl.input.global, /Public Rundown takes: Robot racing challenges · Electronics repair/);
        assert.doesNotMatch(sl.input.global, /topic summary not passed|Unproven topic label/);
        assert.ok(sl.input.global.length <= 1800, 'prompt context stays bounded');
        assert.deepStrictEqual(pool.activities, ['Live coding', 'Robot racing', 'Late-night chatting', 'Night rides']);

        answers['live.hero.slogans'] = legacy;
        await job.tick();
        assert.deepStrictEqual((await getPool()).activities, pool.activities, 'a later legacy answer preserves the last known good activities');
        // The chat-AI job and its live.chat.global / live.chat.profile data shaping moved to
        // OpenVibe.Chat with the six chat tables (roadmap T3).
    } finally {
        network.close(); ai.close();
    }
    console.log('AI template jobs: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
