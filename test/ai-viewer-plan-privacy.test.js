'use strict';
// All source data here is invented. Stub the model and use a disposable local DB to
// prove what the actual planner envelope excludes and when the Rundown read refuses.
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const now = Date.parse('2026-12-18T15:00:00Z');
const stream = { id: 11, started_at: new Date(now - 600000).toISOString(), title: 'not sent' };
const bots = [
    { id: 100, username: 'byte', persona_json: JSON.stringify({ character: { blurb: 'little compiler', }, style: { rules: 'dry' } }), brain_json: '{"memory":"PRIVATE_OLD_MEMORY"}' },
    { id: 200, username: 'glow', persona_json: '{"character":{"blurb":"likes colours"},"identity":"owner-written: paints"}' },
    // A clone's identity is a real chatter's all-time overview (roster.js createCloneBot): never a planner input.
    { id: 300, username: 'twin', source: 'clone', cloned_from_kind: 'user', cloned_from_ref: '42',
        persona_json: JSON.stringify({ character: { blurb: 'a clone' }, identity: 'PRIVATE_CLONE_ALLTIME_OVERVIEW' }),
        brain_json: JSON.stringify({ identity: 'PRIVATE_CLONE_ALLTIME_OVERVIEW' }) },
];
const levels = { hear_enabled: true, react_to_sounds: true, vision_policy: 'thumbnail', max_open_threads: 3, max_words: 8 };
const row = (id, who, message, extras = {}) => ({
    id, stream_id: 11, message_type: 'chat', user_id: who, username: 'human_' + who,
    timestamp: new Date(now - 9000).toISOString(), message, ...extras,
});
const rows = [
    row(1, 1, 'HUMAN_PRIVATE?', { stream_id: 12 }),
    row(2, 8, 'HUMAN_PRIVATE?'), row(3, 9, 'two PRIVATEWORDS'),
    row(4, 10, 'three little words 😺'),
    row(5, 8, 'SPOOFED_BOT_PRIVATE', { username: 'byte' }),
    row(6, 8, 'DONATION_PRIVATE', { message_type: 'donation' }),
    row(7, null, 'OLD_BOT_PRIVATE', { username: 'byte', source_platform: 'ai', stream_id: 12 }),
    row(8, null, 'not this roster', { username: 'other_bot', source_platform: 'ai' }),
    row(9, null, 'spoofed bot id private', { username: 'byte', source_platform: 'ai', metadata: { bot_id: 999 } }),
    row(10, null, 'syntax confetti @someperson', { username: 'byte', source_platform: 'ai', metadata: { bot_id: 100 } }),
    row(11, 7, 'OWNER_RAW_TRIGGER?'),
];
const calls = [];
let providerOutput;
let db;
let timelineReads = 0;
let rundownReads = 0;
let timelineTo = 600;   // the stream offset the timeline is read up to
let aiConfig = {};   // the channel's AI viewer config row ("Nothing leaves this computer" is its settings_json.local_only)
function standIn(path, exports) { require.cache[require.resolve(path)] = { id: path, loaded: true, exports }; }
standIn('../server/db/database', {
    getTimeline: async (_stream, q) => {
        timelineReads++;
        assert.equal(q.to, timelineTo);
        assert.ok(q.from >= 540);
        return [
            { kind: 'speech', start_sec: 539, end_sec: 541, text: 'STALE_TRANSCRIPT' },
            { kind: 'speech', start_sec: 570, end_sec: 573, text: 'it compiles [noise]' },
            { kind: 'sound', start_sec: 589, end_sec: 591, label: 'Applause', confidence: 0.91 },
            { kind: 'sound', start_sec: 594, end_sec: 595, label: 'PRIVATE_UNKNOWN_LABEL', confidence: 1 },
            { kind: 'speech', start_sec: 599, end_sec: 601, text: 'FUTURE_TRANSCRIPT' },
        ];
    },
    getLatestStreamMemory: async () => ({ id: 3, description: 'PRIVATE_SCREEN_TEXT' }),
    getChannelAiConfig: async () => { if (aiConfig instanceof Error) throw aiConfig; return aiConfig; },
    // server/db/database.js listedSql (main #1884, unlisted streams), the same rule.
    listedSql: (alias) => `(NOT ${alias}.kept_unlisted AND NOT EXISTS (SELECT 1 FROM managed_streams unl WHERE unl.id = ${alias}.managed_stream_id AND unl.unlisted))`,
    getOpenAiViewerThreads: async () => [{ stream_id: 11, awaiting: 'PRIVATE_AWAITING_NAME', last_line: 'PRIVATE_THREAD_TEXT' }],
    all: async (sql, params) => {
        rundownReads++;
        let n = 0;
        return (await db.query(sql.replace(/\?/g, () => '$' + ++n), params)).rows;
    },
});
standIn('../server/chat/chat-reads', { channelMessagesPeek: () => rows });
standIn('../server/chat/insight-client', { peekGlobal: () => assert.fail('planner must not read human chat summaries') });
standIn('../server/ai/viewers/ai-run', { viewerRun: async (workflow, input, opts) => {
    calls.push({ workflow, input, opts });
    return { output: providerOutput, usage: { input: 0, output: 0, cached: 0 }, cost: 0, model: 'fixture' };
} });
// Media, stubbed at its client: what each recording is now (a fresh read), by id. undefined = no answer.
let vodState = { 500: 'public' };
const mediaReads = [];
let onMediaRead = null;   // runs inside a Media read, before it answers (a revocation while Media is asked)
const media = require('../server/media-client');
media.getVod = async (id, opts = {}) => {
    mediaReads.push({ id: String(id), fresh: opts.headers && opts.headers['x-ov-fresh-read'] === '1' });
    if (onMediaRead) await onMediaRead();
    const v = vodState[id];
    if (v instanceof Error) throw v;
    return v ? { id: Number(id), visibility: v } : null;
};
const context = require('../server/ai/context');
const director = require('../server/ai/viewers/director');

(async () => {
    db = new PGlite();
    try {
        await db.exec(`
            CREATE TABLE streams (id int, user_id int, is_live int, is_nsfw int, managed_stream_id int, kept_unlisted boolean NOT NULL DEFAULT false);
            CREATE TABLE channels (user_id int, force_nsfw int, default_vod_visibility text);
            CREATE TABLE managed_streams (id int, default_vod_visibility text, unlisted boolean NOT NULL DEFAULT false);
            CREATE TABLE rundown_segments (id int, stream_id int, user_id int, topic_id int, take text, score int, status text, end_sec int, vod_id int, quotes_json text);
            CREATE TABLE rundown_topics (id int, title text, status text);
            CREATE TABLE rundown_episodes (stream_id int, user_id int, status text, vod_id int);
            CREATE TABLE rundown_visibility (stream_id int, vod_audience text);
            CREATE TABLE shares (service text, kind text, resource_id text, audience text, owner_subject jsonb);
            CREATE TABLE linked_accounts (user_id int, service text, subject_id text);
            CREATE TABLE arena_opt_outs (user_id int);
            CREATE TABLE stream_timeline_events (stream_id int, kind text, start_sec double precision, vod_id int);
            CREATE TABLE stream_history (stream_id int, kind text, vod_id int);
            ALTER TABLE rundown_segments ADD COLUMN start_sec int;
            INSERT INTO streams VALUES (11,7,1,0),(12,7,1,0);
            INSERT INTO rundown_topics VALUES (2,'Compiler success','live'),(3,'WRONG_STREAM_TOPIC','live');
            INSERT INTO rundown_segments VALUES (1,11,7,2,'The small change worked',4,'live',598,NULL,'PRIVATE_RUNDOWN_QUOTES'),
                (2,12,7,3,'WRONG_STREAM_TAKE',5,'live',599,NULL,'unused');
            UPDATE rundown_segments SET start_sec = 590;
            -- The speech lines a take was written from (the desk's span: start - 1 to end + 1), with each line's recording.
            INSERT INTO stream_timeline_events VALUES (11,'speech',592,NULL),(12,'speech',592,NULL);
            -- The real desk registers shares as takes arrive; it does not create an episode until the stream ends.
            INSERT INTO shares VALUES ('live','rundown-episode','11','public','{"type":"user","id":"owner-test"}'),('live','rundown-episode','12','public','{"type":"user","id":"owner-test"}');
            INSERT INTO linked_accounts VALUES (7,'network','owner-test');
        `);
        const args = { userId: 7, stream, settings: levels, bots, sinceChatId: 0, now, intents: [{ kind: 'viewer', text: 'PRIVATE_INTENT_TEXT' }] };
        const stablePrefix = await context.viewerPlanPrefix({ bots, settings: levels });
        const stable = stablePrefix.text;
        assert.deepEqual(stablePrefix.carries, [], 'the planner prefix carries no sense (no session rollup in it)');
        assert.ok(stable.includes('little compiler') && stable.includes('likes colours') && !stable.includes('PRIVATE_OLD_MEMORY'));
        assert.ok(stable.includes('owner-written: paints'), "an ambient bot's own identity text stays");
        assert.ok(stable.includes('"bot":"twin"') && !stable.includes('PRIVATE_CLONE'), "a clone plans with no copied identity");
        assert.ok(!stable.includes('PRIVATE_CLONE'), 'not even through the persona');
        const tail = await context.viewerPlanTail(args);
        const envelope = tail.data;
        assert.deepEqual(JSON.parse(tail.text), envelope, "owner dry-run preview uses only the safe typed payload");
        assert.deepEqual(envelope.transcript_last_minute, [{ age_sec: 30, text: 'it compiles' }]);
        // Three people chatted in the last minute, but real chat's style needs the owner's consent and Chat's scoped
        // read at dispatch (engine.js _prepareDirectorText, main #1667): nothing of the general chat peek is aggregated.
        assert.equal('human_chat_style' in envelope, false, 'no chat style from the general chat peek');
        assert.deepEqual(envelope.bot_prior_lines, [{ bot: 'byte', lines: ['syntax confetti'] }]);
        assert.deepEqual(envelope.rundown, [{ topic: 'Compiler success', take: 'The small change worked', salience: 0.8 }]);
        assert.equal(envelope.recent_sound, 'applause');
        assert.equal((await context.viewerPlanTail({ ...args, settings: { ...levels, react_to_sounds: false } })).data.recent_sound, null);
        assert.equal(tail.delta.memoryId, 3, 'the engine still has a local scene-change signal');
        assert.deepEqual(tail.threads, [{ awaiting: true }], 'thread activity only, never its data');
        assert.doesNotMatch(JSON.stringify(envelope), /PRIVATE|HUMAN|human_\d|someperson|WRONG_STREAM|STALE_TRANSCRIPT|FUTURE_TRANSCRIPT/);
        assert.deepEqual(tail.carries, ['hear', 'see'], 'speech, a sound and the frame memory went into this tail: it says so');
        assert.deepEqual(tail.senses, { hear: true, see: true });
        // The recording job stamps the VOD id on takes while the stream is still live (timeline-job.js, desk.js).
        const takes = async () => (await context.viewerPlanTail(args)).data.rundown.map((r) => r.take);
        const kept = ['The small change worked'];
        await db.exec("UPDATE rundown_segments SET vod_id = 500 WHERE id = 1");
        assert.deepEqual(await takes(), [], 'a take linked to a recording whose audience Live has not recorded is left out');
        // The recording was created private; the owner then switched the defaults to public. The defaults are not
        // the recording's audience, so they never let the take through.
        await db.exec("INSERT INTO channels VALUES (7,0,'public'); INSERT INTO managed_streams VALUES (40,'public'); UPDATE streams SET managed_stream_id=40 WHERE id=11");
        assert.deepEqual(await takes(), [], 'a public slot/channel default after creation does not make a linked take public');
        await db.exec("INSERT INTO rundown_episodes VALUES (11,7,'live',500)");
        assert.deepEqual(await takes(), [], 'nor with its live episode linked to the recording');
        await db.exec("INSERT INTO rundown_visibility VALUES (11,'private')");
        assert.deepEqual(await takes(), [], 'the recorder seeded it private at creation: still out');
        await db.exec("UPDATE rundown_visibility SET vod_audience='public'");
        assert.deepEqual(await takes(), kept, 'the recording is recorded as public');
        // A live offset is almost never a whole second, and end_sec is an integer column: the bounds are whole seconds.
        timelineTo = 600.25;
        assert.deepEqual((await context.viewerPlanTail({ ...args, now: now + 250 })).data.rundown.map((r) => r.take), kept,
            'a fractional stream offset still reads the takes');
        timelineTo = 600;
        // A reconnect (Live #1568 review): the stream's one mirror row keeps the audience of its FIRST part
        // (rundown/visibility.js seedVodVisibility), so a second part created private is not in it. Every recording of
        // the stream is asked of Media, fresh. A take cannot say which lines it was written from (the desk hands the AI
        // the whole stretch, review 4), so one part that is not public keeps every take of the stream out, as the
        // Rundown's own episode is the strictest of its parts.
        await db.exec("INSERT INTO rundown_segments VALUES (4,11,7,2,'Second part take',3,'live',597,501,'unused',580); INSERT INTO stream_timeline_events VALUES (11,'speech',581,501)");
        vodState = { 500: 'public', 501: 'private' };
        mediaReads.length = 0;
        assert.deepEqual(await takes(), [], "a private reconnect part keeps the stream's takes out");
        assert.deepEqual(await takes(), [], 'on the next pass too');
        assert.deepEqual([...new Set(mediaReads.map((r) => r.id))].sort(), ['500', '501'], 'each recording is asked about');
        assert.ok(mediaReads.every((r) => r.fresh), 'fresh, never a cached answer');
        vodState = { 500: 'public', 501: 'public' };
        assert.deepEqual(await takes(), ['The small change worked', 'Second part take'], 'both parts public: both takes');
        vodState = { 500: 'public' };
        assert.deepEqual(await takes(), [], 'a part Media does not answer for is not public');
        vodState = { 500: new Error('media down'), 501: 'public' };
        assert.deepEqual(await takes(), [], 'nor one whose read failed');
        vodState = { 500: 'link', 501: 'public' };
        assert.deepEqual(await takes(), [], 'the first part made link-only a moment ago, its event still on its way');
        await db.exec("UPDATE rundown_segments SET vod_id = NULL WHERE id = 4");
        vodState = { 500: 'private' };
        assert.deepEqual(await takes(), [], "a take with no part of its own follows its episode's recording");
        await db.exec("DELETE FROM rundown_segments WHERE id = 4; DELETE FROM stream_timeline_events WHERE vod_id = 501");
        vodState = { 500: 'public' };
        assert.deepEqual(await takes(), kept);
        // A take over a reconnect (Live #1568 review 3): its lines run from the public first part into a private second
        // one, and the desk keeps only the first part's id on the take (rundown/desk.js keepSegments). Every part its
        // lines are in is asked of Media.
        await db.exec("INSERT INTO stream_timeline_events VALUES (11,'speech',596,502)");
        vodState = { 500: 'public', 502: 'private' };
        assert.deepEqual(await takes(), [], 'a take whose speech runs into a private part stays out');
        assert.ok(mediaReads.slice(-2).some((r) => r.id === '502'), 'the second part is asked about');
        vodState = { 500: 'public' };
        assert.deepEqual(await takes(), [], 'nor when Media does not answer for the second part');
        vodState = { 500: 'public', 502: 'public' };
        assert.deepEqual(await takes(), kept, 'both parts public: the take');
        await db.exec("DELETE FROM stream_timeline_events WHERE vod_id = 502");
        vodState = { 500: 'public' };
        assert.deepEqual(await takes(), kept);
        // The desk discarded the take's only line in its span (Live #1568 review 4): a public "Victory!" at 592 (a game
        // line, or one read out from chat), so it wrote the take from the whole stretch, private reconnect speech at
        // 560 included, and stored the stretch's first recording, the public one. The line in the span says nothing
        // of what the take was written from: the private part beside it keeps the take out.
        await db.exec("UPDATE stream_timeline_events SET vod_id = 500 WHERE stream_id = 11 AND start_sec = 592; INSERT INTO stream_timeline_events VALUES (11,'speech',560,502)");
        vodState = { 500: 'public', 502: 'private' };
        assert.deepEqual(await takes(), [], "a private part outside the take's span, in the stretch it was written from, keeps it out");
        vodState = { 500: 'public' };
        assert.deepEqual(await takes(), [], 'nor when Media does not answer for that part');
        vodState = { 500: 'public', 502: 'public' };
        assert.deepEqual(await takes(), kept, 'every part public: the take');
        await db.exec("DELETE FROM stream_timeline_events WHERE vod_id = 502; UPDATE stream_timeline_events SET vod_id = NULL WHERE stream_id = 11");
        // A part the recorder logged whose lines were stamped with the first part's id (timeline-job.js reuses the id
        // already on the stream while the new recording's is not known): the part is asked about all the same.
        await db.exec("INSERT INTO stream_history VALUES (11,'part',503),(12,'part',509),(11,'reconnect',508)");
        vodState = { 500: 'public', 503: 'private' };
        assert.deepEqual(await takes(), [], 'a private part the recorder logged keeps the takes out');
        assert.ok(!mediaReads.some((r) => r.id === '509' || r.id === '508'), "another stream's part and a non-part row are not asked about");
        vodState = { 500: 'public', 503: 'public' };
        assert.deepEqual(await takes(), kept);
        // A part recorded while Media answered was not asked about: no take.
        onMediaRead = async () => { onMediaRead = null; await db.exec("INSERT INTO stream_history VALUES (11,'part',505)"); };
        assert.deepEqual(await takes(), [], 'a part recorded during the Media read withdraws the takes');
        vodState = { 500: 'public', 503: 'public', 505: 'public' };
        assert.deepEqual(await takes(), kept, 'asked about on the next pass, public: the take');
        // More parts than can all be asked: no answer, no take.
        await db.exec("INSERT INTO stream_history SELECT 11, 'part', 600 + g FROM generate_series(1, 48) g");
        for (let i = 1; i <= 48; i++) vodState[600 + i] = 'public';
        assert.deepEqual(await takes(), [], 'over fifty parts: none is sent');
        await db.exec("DELETE FROM stream_history WHERE vod_id > 600");
        assert.deepEqual(await takes(), kept);
        await db.exec("DELETE FROM stream_history");
        vodState = { 500: 'public' };
        // The desk rounds each line's time to a tenth before it takes the span (rundown/desk.js nextStretch), so a line
        // at 588.96 (read as 589.0) and one at 599.04 (599.0) are in the span of a take from 590 to 598: both are checked.
        for (const [sec, vod] of [[588.96, 503], [599.04, 504]]) {
            await db.query("INSERT INTO stream_timeline_events VALUES (11,'speech',$1,$2)", [sec, vod]);
            vodState = { 500: 'public', [vod]: 'private' };
            assert.deepEqual(await takes(), [], `a private line at ${sec}, inside the desk's rounded span, keeps the take out`);
            vodState = { 500: 'public', [vod]: 'public' };
            assert.deepEqual(await takes(), kept, `the line at ${sec} public: the take`);
            await db.query('DELETE FROM stream_timeline_events WHERE vod_id = $1', [vod]);
        }
        vodState = { 500: 'public' };
        for (const audience of ['private', 'link', 'people', null]) {
            await db.query('UPDATE rundown_visibility SET vod_audience = $1', [audience]);
            assert.deepEqual(await takes(), [], `a recording heard as ${audience} hides it`);
        }
        await db.exec("DELETE FROM rundown_visibility");
        assert.deepEqual(await takes(), [], 'with the audience row gone and every default public, a linked take stays out');
        await db.exec("UPDATE channels SET default_vod_visibility='private'; DELETE FROM rundown_episodes; UPDATE rundown_segments SET vod_id = NULL");
        assert.deepEqual(await takes(), kept, 'an unrecorded take does not depend on the recording default');
        // Unlisted (main #1884): no AI listens to an unlisted stream, and the Rundown leaves it out; nor does the planner.
        await db.exec("UPDATE managed_streams SET unlisted = true");
        assert.deepEqual(await takes(), [], "an unlisted slot's takes stay out");
        await db.exec("UPDATE managed_streams SET unlisted = false; UPDATE streams SET kept_unlisted = true WHERE id = 11");
        assert.deepEqual(await takes(), [], 'a session kept unlisted stays out');
        await db.exec("UPDATE streams SET kept_unlisted = false");
        assert.deepEqual(await takes(), kept);
        // "Nothing leaves this computer" (main #1882): the site's speech to text and vision rest, so no transcript,
        // sound, speech-derived Rundown take or frame memory enters, and nothing of them is read.
        {
            aiConfig = { use_shared_key: 0, settings_json: JSON.stringify({ local_only: true, byo: { provider: 'node' } }) };
            const reads = [timelineReads, rundownReads];
            const rest = await context.viewerPlanTail(args);
            assert.deepEqual(rest.data.transcript_last_minute, [], 'the switch on: no transcript');
            assert.deepEqual(rest.data.rundown, [], 'no Rundown take');
            assert.equal(rest.data.recent_sound, null, 'no sound');
            assert.equal(rest.delta.memoryId, null, 'no frame memory, not even its id');
            assert.deepEqual(rest.carries, [], 'and the tail carries no sense');
            assert.deepEqual(rest.senses, { hear: false, see: false });
            assert.deepEqual([timelineReads, rundownReads], reads, 'nothing of them is read');
            aiConfig = new Error('config down');   // a config that cannot be read counts as the switch on
            assert.deepEqual((await context.viewerPlanTail(args)).data.transcript_last_minute, [], 'an unreadable config rests the senses too');
            aiConfig = {};
            assert.deepEqual(await takes(), kept, 'the switch off again: the take is back');
        }
        await db.exec("DELETE FROM channels; DELETE FROM managed_streams; UPDATE streams SET managed_stream_id=NULL");
        await db.exec("UPDATE shares SET audience='only_me' WHERE resource_id='11'");
        assert.deepEqual((await context.viewerPlanTail(args)).data.rundown, []);
        await db.exec("UPDATE shares SET audience='public'; INSERT INTO rundown_episodes VALUES (11,7,'hidden',NULL)");
        assert.deepEqual((await context.viewerPlanTail(args)).data.rundown, []);
        await db.exec("DELETE FROM rundown_episodes; INSERT INTO channels VALUES (7,1)");
        assert.deepEqual((await context.viewerPlanTail(args)).data.rundown, []);
        await db.exec("UPDATE channels SET force_nsfw=0; INSERT INTO arena_opt_outs VALUES (7)");
        assert.deepEqual((await context.viewerPlanTail(args)).data.rundown, []);
        const before = [timelineReads, rundownReads];
        const off = (await context.viewerPlanTail({ ...args, settings: { ...levels, hear_enabled: false, vision_policy: 'off' } })).data;
        assert.deepEqual(off.transcript_last_minute, []);
        assert.deepEqual(off.rundown, []);
        assert.deepEqual([timelineReads, rundownReads], before, 'hearing opt-out also skips speech-derived Rundown data reads');
        const evidence = require('../server/ai/context/viewer-plan').chatEvidence({ rows, bots, streamId: 11, started: now - 600000, now });
        assert.deepEqual(Object.keys(evidence), ['bot_prior_lines'], "only the roster's own lines come out of the chat peek");

        const planInput = { stableText: stable, contextData: { ...envelope, unknown: 'PRIVATE_EXTRA_FIELD' }, volatileText: 'PRIVATE_V2_FALLBACK_OCR',
            moment: { source: 'highlight', kind: 'salient', score: 86, username: 'PRIVATE_USER', text: 'PRIVATE_OCR_TEXT', id: 'PRIVATE_ID' },
            bannedTopics: ['a repeated joke'],
        };
        const line = { bot: 'byte', target: 'ambient', text: 'the compiler lives', topic: 'compile', delay_ms: 100 };
        providerOutput = { skip: false, lines: [line] };
        assert.equal((await director.plan(planInput)).plan.lines.length, 1);
        const call = calls[0];
        assert.equal(call.workflow, 'live.viewers.plan');
        assert.match(call.input.volatile, /"moment":\{"source":"highlight","kind":"salient","salience":0\.86\}/);
        assert.match(call.input.volatile, /"highlight_salience":0\.86/);
        assert.equal(call.opts.carries, null, 'a caller that does not say what it carries passes null (the fence counts both)');
        await director.plan({ ...planInput, carries: ['hear'] });
        assert.deepEqual(calls[calls.length - 1].opts.carries, ['hear'], "the plan's carries reach the run's fence");
        const { plannerEvidence } = require('../server/ai/context/viewer-plan');
        assert.deepEqual(plannerEvidence({ source: 'manual', kind: 'nudge', score: 96, text: 'PRIVATE_COMMAND' }).moment,
            { source: 'manual', kind: 'nudge', salience: 0.96 });
        assert.equal(plannerEvidence({ source: 'manual', kind: 'question', score: 96 }).moment, null);
        assert.equal(plannerEvidence({ source: 'speech', kind: 'question', score: 1 }).moment.salience, 0.01);
        assert.equal(plannerEvidence({ source: 'speech', kind: 'question', score: 101 }).moment.salience, null);
        assert.deepEqual(plannerEvidence({ source: 'highlight', kind: 'salient', salience: 0.734, streamId: 11, at: 5 }),
            { moment: { source: 'highlight', kind: 'salient', salience: 0.73 }, banned_topics: [], highlight_salience: 0.73 },
            "the highlight source's 0–1 salience is carried as is");
        assert.doesNotMatch(call.input.volatile, /PRIVATE|HUMAN|human_\d|someperson/);
        providerOutput = { skip: false, lines: [
            { ...line, target: 'viewer', reply_to: 'human_8' },
            { ...line, text: 'on the screen there is text' },
            { ...line, topic: 'a repeated joke' },
        ] };
        assert.equal((await director.plan({ ...planInput, maxLines: 8 })).plan.skip, true);
        providerOutput = { skip: false, lines: [] };
        assert.deepEqual((await director.plan(planInput)).plan.lines, []);
        providerOutput = { skip: false, lines: Array(8).fill(line) };
        assert.equal((await director.plan({ ...planInput, maxLines: 12 })).plan.lines.length, 8);
        providerOutput = { skip: false, lines: Array(9).fill(line) };
        assert.equal((await director.plan({ ...planInput, maxLines: 8 })).plan.skip, true);
        providerOutput = { skip: true, lines: [line], threads_close: ['70'] };
        assert.deepEqual((await director.plan(planInput)).plan, { skip: true, notes: '', lines: [], threads_close: [] });
        // The dispatch-time style (main #1667) is added to the director's own JSON, and a withdrawn dispatch sends nothing.
        providerOutput = { skip: false, lines: [line] };
        const seen = [];
        await director.plan({ ...planInput, prepareVolatile: async (text, fence) => { seen.push([text, fence]); return text + '\n\nChannel style (from real chat):\nLength: 3 words'; } });
        const prepared = calls[calls.length - 1].opts.prepareInput;
        assert.equal(typeof prepared, 'function', 'the style hook reaches the run');
        const fence = async () => true;
        const sent = await prepared(fence);
        assert.equal(sent.volatile, calls[calls.length - 1].input.volatile + '\n\nChannel style (from real chat):\nLength: 3 words');
        assert.deepEqual(seen, [[calls[calls.length - 1].input.volatile, fence]], "the hook gets the director's JSON and the run's fence");
        assert.doesNotMatch(seen[0][0], /PRIVATE|HUMAN|human_\d|someperson/);
        await director.plan({ ...planInput, prepareVolatile: async () => null });
        assert.equal(await calls[calls.length - 1].opts.prepareInput(fence), null, 'a withdrawn style read sends nothing');
        const count = calls.length;
        assert.equal((await director.plan({ ...planInput, maxLines: 0 })).plan.skip, true);
        assert.equal(calls.length, count, 'zero budget does not call an AI transport');
        // Revoked after selection (Live #1568 review): the takes are read again on every dispatch (the 401 retry calls
        // prepareInput again, ai-service.js) and once more as the last check before the POST.
        {
            await db.exec("DELETE FROM arena_opt_outs; UPDATE rundown_segments SET vod_id = 500 WHERE id = 1; INSERT INTO rundown_visibility VALUES (11,'public')");
            vodState = { 500: 'public' };
            const picked = await context.viewerPlanTail(args);
            assert.deepEqual(picked.data.rundown.map((r) => r.take), kept);
            let during = async () => {};
            providerOutput = { skip: true, lines: [] };
            await director.plan({ stableText: stable, contextData: picked.data, refreshContext: picked.recheck,
                prepareVolatile: async (text, last) => { await during(); return await last() ? text : null; } });
            const dispatch = calls[calls.length - 1].opts.prepareInput;
            const yes = async () => true;
            assert.match((await dispatch(yes)).volatile, /The small change worked/, 'the take goes while it is public');
            await db.exec("UPDATE shares SET audience='only_me' WHERE resource_id='11'");
            const retried = await dispatch(yes);
            assert.ok(retried, 'the plan still goes');
            assert.doesNotMatch(retried.volatile, /The small change worked/, 'without the take whose share was revoked');
            assert.deepEqual(JSON.parse(retried.volatile).rundown, []);
            await db.exec("UPDATE shares SET audience='public' WHERE resource_id='11'");
            assert.match((await dispatch(yes)).volatile, /The small change worked/);
            vodState = { 500: 'private' };
            assert.doesNotMatch((await dispatch(yes)).volatile, /The small change worked/, 'nor once Media says its recording is private');
            vodState = { 500: 'public' };
            during = async () => { await db.exec("UPDATE shares SET audience='only_me' WHERE resource_id='11'"); };
            assert.equal(await dispatch(yes), null, 'a share revoked while the rest of the dispatch was prepared withdraws the run');
            during = async () => {};
            await db.exec("UPDATE shares SET audience='public' WHERE resource_id='11'");
            // Revoked while Media answered the very last read before the POST (Live #1568 review 3): the share is read
            // again after Media, so the run is withdrawn rather than sent with the stale take.
            const revokeInMedia = () => { onMediaRead = async () => { onMediaRead = null; await db.exec("UPDATE shares SET audience='only_me' WHERE resource_id='11'"); }; };
            during = async () => { revokeInMedia(); };
            assert.equal(await dispatch(yes), null, 'a share revoked during the final Media read withdraws the run');
            during = async () => {};
            await db.exec("UPDATE shares SET audience='public' WHERE resource_id='11'");
            revokeInMedia();
            assert.deepEqual((await picked.recheck(picked.data)).rundown, [], 'the re-check itself drops a take revoked while Media answered');
            assert.equal(onMediaRead, null);
            await db.exec("UPDATE shares SET audience='public' WHERE resource_id='11'");
            revokeInMedia();
            assert.deepEqual((await context.viewerPlanTail(args)).data.rundown, [], 'and so does the selection');
            await db.exec("UPDATE shares SET audience='public' WHERE resource_id='11'; INSERT INTO arena_opt_outs VALUES (7)");
            assert.deepEqual(JSON.parse((await dispatch(yes)).volatile).rundown, [], 'an opt-out since selection takes it out too');
            await db.exec("DELETE FROM arena_opt_outs");
            const db0 = db; db = { query: async () => { throw new Error('db down'); } };
            try { assert.deepEqual(JSON.parse((await dispatch(yes)).volatile).rundown, [], 'a failed re-read keeps no take'); } finally { db = db0; }
        }
        console.log('ai viewer planner: privacy projection, current scoped public Rundown (recorded takes included), independent opt-outs, and real 0–8 cap');
    } finally { await db.close(); }
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
