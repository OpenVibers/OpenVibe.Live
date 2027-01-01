'use strict';
/**
 * AI text that says a scene shows sex acts or porn never becomes a public moment or auto-clip, and an AI-made clip whose
 * overview turns out explicit goes private (server/ai/explicit.js). 2026-10-23: clip 483, cut by the AI from a stream
 * that showed sexual acts, went public on openvibe.media and Live's home with a description of them. Nudity is not
 * explicit (owner, 2026-10-31: "dick is art… titties is art").
 *
 *   node test/ai-explicit.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// Media, stubbed before explicit.js loads it.
const calls = [];
const clips = new Map();
const stub = {
    getClip: async (id) => { calls.push(['get', id]); return clips.get(id) || null; },
    updateClip: async (id, fields) => { calls.push(['update', id, fields]); return { id, ...fields }; },
};
const mediaPath = require.resolve('../server/media-client');
require.cache[mediaPath] = { id: mediaPath, filename: mediaPath, loaded: true, exports: stub };
// Vision's report record, stubbed before explicit.js loads its client.
const reports = [];
const reviewPath = require.resolve('../server/ai/review-client');
require.cache[reviewPath] = { id: reviewPath, filename: reviewPath, loaded: true, exports: {
    reportMinorSexual: async (x) => { reports.push(x); return { review: { id: 'vir_x', report: { id: 'vor_x', status: 'open' } } }; },
    enabled: () => true,
} };
const { isExplicit, classifyText, guardAutoClip, CATEGORIES, PLAIN } = require('../server/ai/explicit');

let pass = 0;
const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

(async () => {
    // Sex acts and porn: what the AI wrote about clip 483's stream, and the like.
    for (const t of [
        'The video shows the streamer engaging in explicit adult content, with close-up footage of sexual acts on a couch',
        'Pornographic footage plays on the second monitor', 'masturbating on camera', 'Two people having sex on a bed',
    ]) assert.ok(isExplicit(t), `explicit: ${t}`);
    // Nudity and bodies are art, not explicit.
    for (const t of [
        'A naked man lying on their back on a bed', 'The scene contains nudity', 'A topless painter works on a canvas',
        'The streamer shows their genitals as part of a body-art piece', 'A nude figure drawing session',
    ]) assert.ok(!isExplicit(t), `not explicit: ${t}`);
    for (const t of [
        'A player in Fortnite is sprinting along a pink-purple sunset map', 'The streamer smokes a cigarette and smiles at the camera',
        'They read the news from Essex and talk about the weather', 'A boss fight in a dark purple-lit arena', '', null, undefined,
        'A sextant and a map on the desk', 'The chat spams PogChamp during the clutch',
    ]) assert.ok(!isExplicit(t), `not explicit: ${t}`);
    assert.ok(isExplicit('a fine title', null, 'the frame shows sexual activity'), 'any of several texts');
    // The hard line nudity being art never moves: a child and a bare body in one text is treated as explicit.
    for (const t of [
        'A naked child runs across the frame', 'Two kids appear nude in the background', 'a teen undressing on camera',
        'The toddler is topless in the bath',
    ]) assert.ok(isExplicit(t), `a child and nudity: ${t}`);
    for (const t of [
        'Kids in swimsuits splash in the pool', 'A girl plays guitar on the porch', 'The boys argue about the boss fight',
        'A naked man lying on their back on a bed',
    ]) assert.ok(!isExplicit(t), `not explicit: ${t}`);
    ok('the detector: sex acts and porn, and a child with nudity; not nudity alone and not ordinary streams');

    // The three categories, in plain words, are the only labels.
    assert.deepStrictEqual(CATEGORIES, ['fine', 'sex_acts', 'minor_sexual']);
    assert.deepStrictEqual(classifyText('a nude figure drawing'), { category: 'fine', reason: 'the text describes nudity, which is allowed' });
    assert.strictEqual(classifyText('pornographic footage').category, 'sex_acts');
    assert.strictEqual(classifyText('a naked child').category, 'minor_sexual');
    assert.match(PLAIN.minor_sexual, /always blocked and reported/);
    assert.match(PLAIN.sex_acts, /never public/);

    // An AI clip with an explicit overview goes private and loses its AI-written description.
    clips.set(1, { id: 1, auto_generated: true, visibility: 'public' });
    assert.strictEqual(await guardAutoClip({ id: 1, auto_generated: true, visibility: 'public' }, 'close-up footage of sexual acts'), true);
    assert.deepStrictEqual(calls.pop(), ['update', 1, { visibility: 'private', description: '' }]);
    // A person's own clip keeps its sex-act choice; the hard line is blocked whoever made it.
    calls.length = 0;
    assert.strictEqual(await guardAutoClip({ id: 2, auto_generated: false, visibility: 'public' }, 'close-up footage of sexual acts'), false);
    assert.strictEqual(calls.length, 0, 'no Media call for a person\'s sex-act clip');
    // An ordinary overview: nothing, not even a lookup.
    assert.strictEqual(await guardAutoClip({ id: 3 }, 'A clutch round in Fortnite'), false);
    assert.strictEqual(calls.length, 0, 'no Media call for an ordinary overview');
    // An event's clip object may not say who made it: Media is asked (only for an explicit overview).
    clips.set(4, { id: 4, auto_generated: true, visibility: 'unlisted' });
    assert.strictEqual(await guardAutoClip({ id: 4 }, 'the streamer is having sex on camera'), true);
    assert.deepStrictEqual(calls.map((c) => c[0]), ['get', 'update']);
    // Already private: left alone.
    calls.length = 0;
    clips.set(5, { id: 5, auto_generated: true, visibility: 'private' });
    assert.strictEqual(await guardAutoClip({ id: 5 }, 'explicit adult content'), false);
    assert.deepStrictEqual(calls.map((c) => c[0]), ['get']);
    // Category 3: even a person's clip is blocked, and Vision gets the operator report record. The person's own
    // description is not sent, so Media keeps it (a wrong flag, as on 'chicken breast recipes the kids will like', must
    // not lose what they typed).
    reports.length = 0;
    clips.set(6, { id: 6, auto_generated: false, visibility: 'public', description: 'chicken breast recipes the kids will like' });
    assert.strictEqual(await guardAutoClip({ id: 6 }, 'a naked child runs across the frame'), true);
    assert.deepStrictEqual(calls.pop(), ['update', 6, { visibility: 'private' }], 'a person\'s description is kept');
    assert.strictEqual(reports.length, 1);
    assert.strictEqual(reports[0].text, 'a naked child runs across the frame');
    // Already private: still reported, nothing rewritten.
    calls.length = 0;
    clips.set(7, { id: 7, auto_generated: true, visibility: 'private' });
    assert.strictEqual(await guardAutoClip({ id: 7, auto_generated: true, visibility: 'private' }, 'two kids appear nude in the background'), false);
    assert.strictEqual(reports.length, 2);
    assert.deepStrictEqual(calls, [], 'already private is not updated again');
    ok('an AI-made clip with an explicit overview goes private; a category-3 clip is blocked and reported');

    // The writers use it.
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    const moments = read('server/ai/ai-moments-job.js');
    assert.ok(moments.includes("const explicit = require('./explicit');"));
    assert.ok(/explicit\.isExplicit\(j\.desc, j\.title, near && near\.description, result\.desc, result\.title\)\) \{[^\n]*return null; \}/.test(moments), 'the AI pick is dropped');
    // The signal pick (no AI): a frame whose note says sex acts is never a moment; an ordinary one still is.
    const db = require('../server/db/database');
    const aiAnalysis = require('../server/ai/ai-analysis');
    const lookups = require('../server/media-proxy/lookups');
    const registry = require('../server/ai/moment-registry');
    const history = require('../server/streaming/stream-history');
    const job = require('../server/ai/ai-moments-job');
    const saved = { isEnabled: aiAnalysis.isEnabled, segs: db.getStreamTranscriptSegments, timeline: db.getTimeline, get: db.get, mems: db.getStreamMemories, part: history.partForVod, used: registry.usedOffsets, clips: lookups.clipStartTimes };
    let notes = [];
    aiAnalysis.isEnabled = async () => false;
    db.getStreamTranscriptSegments = async () => [];
    db.getTimeline = async () => [];
    db.get = async () => null;
    db.getStreamMemories = async () => notes;
    history.partForVod = async () => null;
    registry.usedOffsets = async () => [];
    lookups.clipStartTimes = async () => [105];
    const vod = { vod_id: 9, stream_id: 9, title: 'Fixture stream', duration: 3600 };
    const log = console.log; console.log = () => {};
    try {
        notes = [{ offset_seconds: 100, description: 'Two people having sex on a bed' }];
        assert.strictEqual(await job.findBestMoment(vod, { flavor: 'paste' }), null, 'the signal pick is dropped');
        notes = [{ offset_seconds: 100, description: 'A red mug sits on the desk beside the keyboard' }];
        const plain = await job.findBestMoment(vod, { flavor: 'paste' });
        assert.ok(plain && plain.offset === 105 && /red mug/.test(plain.desc), 'an ordinary frame is still a moment');
    } finally {
        console.log = log;
        aiAnalysis.isEnabled = saved.isEnabled; db.getStreamTranscriptSegments = saved.segs; db.getTimeline = saved.timeline; db.get = saved.get;
        db.getStreamMemories = saved.mems; history.partForVod = saved.part; registry.usedOffsets = saved.used; lookups.clipStartTimes = saved.clips;
    }
    assert.ok(moments.includes("if (vis && explicit.isExplicit(vis.description, (vis.tags || []).join(' '))) sexual = true;") && /if \(sexual\) \{[\s\S]{0,400}continue;/.test(moments), 'a frame the vision pass calls sexual is neither posted nor clipped');
    const auto = read('server/ai/auto-clip-job.js');
    assert.ok(auto.includes("if (require('./explicit').isExplicit(verdict.desc, verdict.title))"), 'the live auto-clip skips it');
    assert.ok(auto.includes("if (require('./explicit').isExplicit(desc, title)) {"), 'a finished recording\'s auto-clip skips it');
    assert.ok(read('server/ai/ai-analysis.js').includes("await require('./explicit').guardAutoClip(clip, overview);"), 'the clip overview pass guards');
    assert.ok(read('server/ai/ai-media-analyze.js').includes("await require('./explicit').guardAutoClip(item, overview);"), 'the OpenVibe.AI overview pass guards');
    ok('the moments job, both auto-clip paths and both clip overview passes use it');

    console.log(`ai explicit: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
