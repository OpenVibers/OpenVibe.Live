'use strict';
// Change list 10 (the owner): "Local AI" in the AI viewers' settings says what still leaves the streamer's computer,
// and the switch "Nothing leaves this computer" (off by default) skips every AI viewer job their computer cannot do.
//   - the panel's words come from local-only.js STEPS, the same table every gate reads;
//   - with the switch on, a model run goes out only on their own credential while their source is their computer
//     (the site's AI, their cloud key, a stale worker snapshot, a switch turned on mid-wait: all skipped);
//   - the site's speech to text and pictures stay out of the context, no frame is asked for, Chat does not speak the
//     line and PowerChat does not get it; a config that cannot be read refuses every step;
//   - a new outbound call in the AI viewers that is not one of the gated steps fails this test.
//   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-local-only.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (9811, 'localai', 'Local AI', ?) ON CONFLICT (id) DO NOTHING`).run('l'.repeat(32));
    await raw.prepare("DELETE FROM linked_accounts WHERE user_id = 9811").run();
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES (9811, 'network', '98110', 'localai', 'usr_01JLOCALA1000000000000000')").run();
    const U = 9811;
    const SUBJECT = { credentialSubject: 'usr_01JLOCALA1000000000000000' };
    const NODE = { provider: 'node', machine: 'any' };
    // The senses are on unless a case says otherwise (a row without them falls back to the legacy columns, which are off).
    const setCfg = async (fields, settings) => db.upsertChannelAiConfig(U, { ...fields, settings_json: JSON.stringify({ hear_enabled: true, vision_policy: 'when_addressed', ...settings }) });

    const localOnly = require('../server/ai/viewers/local-only');
    const settingsMod = require('../server/ai/viewers/settings');
    const budget = require('../server/ai/viewers/budget');
    const director = require('../server/ai/viewers/director');
    const context = require('../server/ai/context');
    const poster = require('../server/ai/viewers/poster');
    const aiService = require('../server/ai/ai-service');
    const llm = require('../server/ai/llm');
    const ai = require('../server/ai/ai-analysis');

    // Stub upstreams: OpenVibe.AI, the site's budget, Chat, PowerChat, the frame job, the transcript and frame stores.
    const runs = [];
    let duringRun = null;
    aiService.enabled = () => true;
    aiService.meter = async () => {};
    aiService.usable = (r) => (r && r.output) || null;
    aiService.run = async (workflow, input, opts) => {
        if (duringRun) await duringRun();
        if (opts.guard && !await opts.guard()) return null;
        runs.push({ workflow, credential: opts.credentialSubject, input });
        return { output: { lines: [], text: 'ok' }, usage: {}, provenance: {} };
    };
    // Viewer runs go through runOutcome (ai-run.js viewerAttempt, the refusal wait): the same stub, with its answer.
    aiService.runOutcome = async (workflow, input, opts) => {
        const r = await aiService.run(workflow, input, opts);
        return { run: r, cancelled: !r, problem: null };
    };
    llm.isEnabled = async () => true;
    llm.withinBudget = async () => true;
    ai.sharedKeyReady = async () => true;
    db.getTimeline = async () => [{ kind: 'speech', text: 'my secret plans for tomorrow', start_sec: 1, end_sec: 3 }];
    db.getLatestStreamMemory = async () => ({ id: 77, description: 'a desk with a passport on it', tags: '[]', offset_seconds: 1 });
    const captures = [];
    const memJob = require('../server/ai/stream-memory-job');
    const realCapture = memJob.captureMemoryNow;
    require('../server/ai/stream-memory-job').captureMemoryNow = async (stream, o) => { captures.push(o.reason); return true; };
    const chatReads = require('../server/chat/chat-reads');
    chatReads.channelMessagesPeek = () => [{ id: 5, username: 'pal', message: 'hi there' }];
    const delivered = [];
    const forwarded = [];
    const delivery = require('../server/chat/chat-delivery');
    delivery.message = (m) => { delivered.push(m); return 501; };
    delivery.after = (v, fn) => fn(v);
    const pc = require('../server/integrations/powerchat-platform');
    const realForward = pc.forwardChat;
    pc.channelRelayEnabled = async () => true;
    pc.forwardChat = async (uid, m) => { forwarded.push(m.message); };
    db.touchChannelAiBot = async () => {};

    const stream = { id: 98110, user_id: U, started_at: new Date(Date.now() - 5000).toISOString(), title: 'test' };
    const allOn = { hear_enabled: true, hear_window_sec: 90, vision_policy: 'when_addressed', tts_enabled: true, powerchat_forward: true, max_open_threads: 3, lines_per_tick: 3 };
    const plan = (provider, carries) => director.plan({ stableText: 's', volatileText: 'v', provider, ownerUserId: U, carries });
    const tail = () => context.volatileTail({ userId: U, stream, settings: allOn, sinceChatId: 0 });
    const bot = { id: 1, username: 'botty', persona_json: '{}' };
    const post = async () => { delivered.length = 0; forwarded.length = 0; await poster.post({ streamId: stream.id, userId: U, settings: allOn }, bot, 'hello'); await new Promise((r) => setImmediate(r)); };

    // ── Off by default; rows from before this change have no local_only and keep working as before.
    assert.strictEqual(settingsMod.SCHEMA.local_only.def, false, 'the switch is off by default');
    await setCfg({ enabled: 1, use_shared_key: 1 }, {});
    assert.strictEqual((await settingsMod.getSettings(U)).local_only, false);
    assert.strictEqual((await budget.budgetStatus(U)).active, true);
    runs.length = 0; await plan(null);
    assert.strictEqual(runs.length, 1, 'switch off: the site AI runs as before');
    let t = await tail();
    assert.ok(t.text.includes('my secret plans') && t.text.includes('passport'), 'switch off: the context hears and sees');
    assert.strictEqual(await context.wantFreshFrame(stream, { maxAgeSec: 0 }), true);
    await post();
    assert.ok(delivered[0].tts, 'switch off: Chat speaks the line'); assert.deepStrictEqual(forwarded, ['hello']);
    // The session's AI title, overview and inferred category are the site's rollup of its frames and speech
    // (stream-memory-job seeds the overview with the latest frame description): the stable prefix carries them too.
    const seenStream = { ...stream, ai_title: 'The passport reveal', ai_overview: 'a desk with a passport on it', ai_category: 'Travel' };
    const prefix = async () => (await context.stablePrefix({ userId: U, stream: seenStream, bots: [], settings: allOn })).text;
    let pre = await prefix();
    assert.ok(pre.includes('a desk with a passport on it') && pre.includes('The passport reveal') && pre.includes('judged from the stream itself'), 'switch off: the session overview is in the prefix as before');

    // ── The words come from the routing table: every step in use is named; turned-off senses are not.
    const d0 = localOnly.describe({ use_shared_key: 0, settings_json: JSON.stringify({ byo: NODE }) }, allOn);
    assert.strictEqual(d0.on, false);
    assert.strictEqual(d0.still_sent.length, localOnly.STEPS.length);
    for (const s of localOnly.STEPS) assert.ok(d0.sentence.includes(s.sends), `the sentence names ${s.key}`);
    for (const w of ['speech to text', 'pictures', 'the voice', 'the chat context']) assert.ok(d0.sentence.includes(w), w);
    const dQuiet = localOnly.describe({ use_shared_key: 0, settings_json: JSON.stringify({ byo: NODE }) }, { ...allOn, hear_enabled: false, vision_policy: 'off' });
    assert.ok(!dQuiet.sentence.includes('speech to text') && !dQuiet.sentence.includes('pictures'), 'senses that are off are not named');

    // ── Switch on, their computer: only the model run on their own credential goes out.
    await setCfg({ enabled: 1, use_shared_key: 0, byo_in_ai: 1 }, { byo: NODE, local_only: true });
    const cfgOn = await db.getChannelAiConfig(U);
    const d1 = localOnly.describe(cfgOn, allOn);
    assert.deepStrictEqual(d1.still_sent, [localOnly.STEPS[0].sends], 'only the chat context still travels, to their computer');
    assert.deepStrictEqual(d1.resting, ['Hearing the stream', 'Looking at the screen', 'Reading lines aloud', 'Lines on your PowerChat overlay']);
    assert.ok(/Resting so nothing leaves: Hearing the stream, .* and Lines on your PowerChat overlay\./.test(d1.resting_sentence), d1.resting_sentence);
    assert.strictEqual((await budget.budgetStatus(U)).active, true, 'their computer may think');
    t = await tail();
    assert.deepStrictEqual(t.carries, [], 'a tail built with the switch on carries no sense');
    runs.length = 0; await plan(SUBJECT, t.carries);
    assert.deepStrictEqual(runs.map((r) => r.credential), [SUBJECT.credentialSubject], 'the run goes to their own computer');
    runs.length = 0; await plan(null, t.carries);
    assert.strictEqual(runs.length, 0, 'a stale snapshot asking for the site AI is skipped');
    runs.length = 0; await plan(SUBJECT);
    assert.strictEqual(runs.length, 0, 'a caller that does not say what its prompt carries counts as carrying the senses');
    assert.ok(!t.text.includes('my secret plans') && !t.text.includes('passport'), 'no speech to text or picture in the context');
    assert.ok(!t.text.includes('Heard on stream'), 'no empty hearing line either');
    assert.strictEqual(t.delta.memoryId, null); assert.ok(!t.delta.latestSound);
    pre = await prefix();
    assert.ok(!pre.includes('passport') && !pre.includes('Travel'), `no frame or speech rollup in the stable prefix either: ${pre}`);
    assert.ok(pre.includes('Stream title: "test"'), 'the streamer\'s own title stays');
    captures.length = 0;
    assert.strictEqual(await context.wantFreshFrame(stream, { maxAgeSec: 0 }), false);
    assert.deepStrictEqual(captures, [], 'no frame goes to the site vision');
    await post();
    assert.strictEqual(delivered.length, 1, 'the line is still posted in chat');
    assert.strictEqual(delivered[0].tts, undefined, 'Chat does not speak it'); assert.deepStrictEqual(forwarded, [], 'PowerChat does not get it');

    // ── Switch on, any other source: everything rests, the site AI and their cloud key alike.
    await setCfg({ use_shared_key: 1, byo_in_ai: 0 }, { local_only: true });
    let st = await budget.budgetStatus(U);
    assert.strictEqual(st.active, false); assert.strictEqual(st.reason, 'local_only');
    runs.length = 0; await plan(null);
    assert.strictEqual(runs.length, 0, 'the site AI is skipped');
    assert.ok(/not your computer/.test(localOnly.describe(await db.getChannelAiConfig(U), allOn).resting_sentence));
    await setCfg({ use_shared_key: 0, byo_in_ai: 1 }, { byo: { provider: 'openai' }, local_only: true });
    assert.strictEqual((await budget.budgetStatus(U)).reason, 'local_only');
    runs.length = 0; await plan(SUBJECT, []);
    assert.strictEqual(runs.length, 0, 'their cloud key is skipped too');

    // ── Changed while it waited: turned on after the checks, before the request leaves.
    await setCfg({ use_shared_key: 1, byo_in_ai: 0 }, {});
    duringRun = async () => { await setCfg({}, { local_only: true }); };
    runs.length = 0; const late = await plan(null);
    duringRun = null;
    assert.strictEqual(runs.length, 0, 'the request is not sent'); assert.strictEqual(late, null);
    // A late PowerChat callback after the switch went on sends nothing.
    await setCfg({}, {});
    forwarded.length = 0;
    let arrive = null;
    delivery.after = (v, fn) => { arrive = () => fn(v); };
    await poster.post({ streamId: stream.id, userId: U, settings: allOn }, bot, 'later');
    await setCfg({}, { local_only: true });
    await arrive();
    assert.deepStrictEqual(forwarded, [], 'checked again when the chat id arrives');
    delivery.after = (v, fn) => fn(v);

    // ── Changed while it waited, on their own computer: speech and frame text taken into the prompt while the switch
    // was off never leave once it is on, whichever path built the prompt (tick, fast reply, preview).
    const engine = require('../server/ai/viewers/engine');
    const roster = require('../server/ai/viewers/roster');
    const live = { ...stream, is_live: 1 };
    db.getStreamById = async () => live;
    db.getLiveStreamsByUserId = async () => [live];
    // The engine's ticks need the stream's current publication proof (no row for this fixture stream).
    db.getCurrentPublishedBroadcast = async (id) => ({ ...live, id: Number(id) });
    roster.ensureRoster = async () => [bot];
    chatReads.channelMaxIdPeek = async () => 0;
    chatReads.channelMaxId = async () => 0;
    poster.log = async () => {};
    engine._isCurrent = () => true;
    engine._stillOwned = async () => true;
    engine._killActive = async () => false;
    engine._aiGuard = () => async () => true;
    engine._maybeVision = async () => {};
    engine._scheduleTick = () => {};
    engine._acceptPlan = async () => 0;
    engine.activeBots = (w) => w.bots;
    const worker = () => ({ streamId: stream.id, userId: U, stream: live, cfg: { use_shared_key: 0 }, settings: { ...allOn, react_to_scene_changes: false, react_to_sounds: false, director_interval_sec: 30, idle_interval_sec: 60, mention_fast_path_sec: 0, max_words: 18 },
        bots: [bot], intents: [{ kind: 'streamer', text: 'answer me', soft: false }], scheduler: { botShare: () => 0, pending: () => 0, enqueue() {} }, stats: { ticks: 0, cost: 0, skips: 0 },
        lastChatId: 0, lastVolatileHash: null, lastTickAt: 0, lastRealInputAt: Date.now(), recentLines: [], botLines: new Map(), nextTickAt: null });
    engine._providerFor = async () => SUBJECT;
    const paths = {
        tick: () => engine._tick(worker()),
        'fast reply': () => engine._fastPath(worker(), { line: 'hey chat', bots: [], replyTo: 'localai', msgId: 1 }),
        preview: () => engine.preview(U),
    };
    const SEE = { byo: NODE, vision_policy: 'when_addressed', hear_enabled: true };
    for (const [name, run] of Object.entries(paths)) {
        await setCfg({ enabled: 1, use_shared_key: 0, byo_in_ai: 1 }, SEE);
        runs.length = 0; await run();
        assert.strictEqual(runs.length, 1, `${name}: switch off, their computer answers`);
        // The fast reply's situation holds the frame text; the director's scoped context (tick and Preview, Live #1568)
        // never sends frame text, only the speech it heard.
        const senseText = name === 'fast reply' ? 'passport' : 'my secret plans';
        assert.ok(JSON.stringify(runs[0].input).includes(senseText), `${name}: the prompt holds the sense text`);
        duringRun = async () => { await setCfg({}, { ...SEE, local_only: true }); };
        await setCfg({}, SEE);
        runs.length = 0; await run();
        duringRun = null;
        assert.strictEqual(runs.length, 0, `${name}: turned on after the frame text entered the prompt, the prompt does not leave`);
        // Turned on between building the prompt and the run's first check: refused before the request too.
        await setCfg({}, SEE);
        const realPlan = director.plan; const realReply = director.quickReply;
        director.plan = async (a) => { await setCfg({}, { ...SEE, local_only: true }); return realPlan(a); };
        director.quickReply = async (a) => { await setCfg({}, { ...SEE, local_only: true }); return realReply(a); };
        runs.length = 0;
        try { await run(); } finally { director.plan = realPlan; director.quickReply = realReply; }
        assert.strictEqual(runs.length, 0, `${name}: turned on before the run, the already-built prompt does not leave`);
        // With the switch on from the start the prompt has no sense text, and their computer still answers.
        runs.length = 0; await run();
        assert.strictEqual(runs.length, 1, `${name}: switch on, their computer still answers`);
        assert.ok(!/passport|secret plans/.test(JSON.stringify(runs[0].input)), `${name}: and the prompt has no sense text`);
    }

    // ── Changed while it waited, switch off: vision Never or hearing off chosen after the prompt took in that sense's
    // text keeps it from OpenVibe.AI, on the site's AI and on their own computer alike (every path).
    for (const [sense, offNow] of [['see', { vision_policy: 'off' }], ['hear', { hear_enabled: false }]]) {
        for (const provider of [null, SUBJECT]) {
            engine._providerFor = async () => provider;
            for (const [name, run] of Object.entries(paths)) {
                await setCfg({ enabled: 1, use_shared_key: provider ? 0 : 1, byo_in_ai: provider ? 1 : 0 }, SEE);
                runs.length = 0; await run();
                assert.strictEqual(runs.length, 1, `${name}/${sense}: unchanged, the run goes out`);
                const realPlan = director.plan; const realReply = director.quickReply;
                const flip = async () => setCfg({}, { ...SEE, ...offNow });
                director.plan = async (a) => { assert.ok(a.carries.includes(sense), `${name}: the prompt carries ${sense}`); await flip(); return realPlan(a); };
                director.quickReply = async (a) => { assert.ok(a.carries.includes(sense), `${name}: the prompt carries ${sense}`); await flip(); return realReply(a); };
                await setCfg({}, SEE);
                runs.length = 0;
                try { await run(); } finally { director.plan = realPlan; director.quickReply = realReply; }
                assert.strictEqual(runs.length, 0, `${name}: ${sense} turned off after the prompt was built (${provider ? 'their computer' : 'the site AI'}), it does not leave`);
                // And while the request waited for its slot.
                await setCfg({}, SEE);
                duringRun = flip;
                runs.length = 0;
                try { await run(); } finally { duringRun = null; }
                assert.strictEqual(runs.length, 0, `${name}: ${sense} turned off while the run waited, it does not leave`);
            }
        }
    }
    engine._providerFor = async () => SUBJECT;
    // A prompt that carries no sense still runs with both turned off; settings that cannot be read refuse one that does.
    await setCfg({ enabled: 1, use_shared_key: 1, byo_in_ai: 0 }, { vision_policy: 'off', hear_enabled: false });
    runs.length = 0; await plan(null, []);
    assert.strictEqual(runs.length, 1, 'no sense carried: the run goes out');
    {
        const realGetSettings = settingsMod.getSettings;
        await setCfg({}, {});
        settingsMod.getSettings = async () => { throw new Error('settings down'); };
        runs.length = 0;
        try { await plan(null, ['see']); } finally { settingsMod.getSettings = realGetSettings; }
        assert.strictEqual(runs.length, 0, 'settings that cannot be read are not "in use"');
    }

    // ── Changed while it waited: the frame an AI viewer asked for, through the real capture pipeline. The switch turned
    // on (or Never chosen) while the frame is grabbed or while the site's vision answers stops every later send.
    {
        memJob.captureMemoryNow = realCapture;
        const vision = require('../server/ai/stream-vision');
        const audio = require('../server/ai/stream-audio');
        const realFrame = vision.captureFrame; const realAudio = audio.captureAudioChunk;
        const realAnalyze = ai.analyzeStreamFrame; const realSummary = ai.summarizeStreamMemories;
        const realMemOn = ai.streamMemoryEnabled; const realTx = ai.transcriptionEnabled;
        const realTimeline = require('../server/ai/timeline-job').timelineEnabled;
        const realAdd = db.addStreamMemory; const realMems = db.getStreamMemories; const realLabels = db.inferStreamContentLabels; const realOverview = db.updateStreamAiOverview;
        const seenCalls = []; const heardCalls = []; const stored = []; const rolled = []; const pasted = [];
        let onGrab = null; let onLook = null; let onConvert = null; let onDedupe = null; let onPasteToken = null; let onPasteAnswer = null;
        const pastePosts = []; let pasteStatus = 200;
        // The real frame analysis and OpenVibe.AI client: only the conversion, the service token and fetch are stubbed,
        // so a frame counts as sent when its run POST leaves (seenCalls), after the conversion awaited.
        const principal = require('../server/net/network-principal');
        const registry = require('../server/ai/moment-registry');
        const pastes = require('../server/pastes-client');
        const realJpeg = llm.toVisionJpeg; const realHeaders = principal.serviceHeaders; const realFetch = global.fetch;
        const realLastOf = registry.lastOfKind; const realUsed = registry.usedReason; const realRecord = registry.record;
        const realCreatePaste = pastes.createPaste; const realDerive = db.isAiDerivationEnabled;
        // The capture reads its stream part (and the slot's unlisted switch) from the database before and after the
        // look (#1655); the stream this block grabs is not a row, so its part is given here: live, listed, consenting.
        const realScene = db.getCurrentSceneStream;
        db.getCurrentSceneStream = async (id) => ({ id, user_id: U, is_live: 1, ended_at: null, started_at: stream.started_at,
            managed_stream_id: null, broadcast_id: id, ai_derivation_enabled: 1, ai_derivation_generation: 1, unlisted: false });
        // Media says the stream's recording is public now: its live frames may go (server/ai/frame-visibility.js).
        const mediaClient = require('../server/media-client'); const realListVods = mediaClient.listVods;
        mediaClient.listVods = async () => ({ vods: [{ id: 1, visibility: 'public' }] });
        ai.streamMemoryEnabled = async () => true;
        ai.transcriptionEnabled = async () => true;
        require('../server/ai/timeline-job').timelineEnabled = async () => false;
        vision.captureFrame = async () => { if (onGrab) await onGrab(); return Buffer.alloc(4096, 7); };
        llm.toVisionJpeg = async () => { if (onConvert) await onConvert(); return 'data:image/jpeg;base64,AAAA'; };
        principal.serviceHeaders = async (aud) => { if (aud === 'openvibe.community' && onPasteToken) await onPasteToken(); return { Authorization: 'Bearer test' }; };
        global.fetch = async (url, o) => {
            // Community's paste API (the real pastes-client): the screenshot counts as published when its POST leaves.
            if (/\/api\/pastes/.test(String(url))) {
                pastePosts.push(o && o.body);
                const status = pasteStatus; pasteStatus = 200;
                if (onPasteAnswer) await onPasteAnswer();
                return { ok: status < 300, status, headers: { get: () => null }, json: async () => (status < 300 ? { id: 1 } : { error: 'token' }) };
            }
            const body = o && o.body ? JSON.parse(o.body) : {};
            const output = body.workflow === 'live.stream.describe_frame' ? { description: 'a passport on the desk', tags: [], worthy: true, title: 'The passport' } : { overview: 'x' };
            if (body.workflow === 'live.stream.describe_frame') { seenCalls.push(body.input.image); if (onLook) await onLook(); }
            if (body.workflow === 'live.stream.summarize') rolled.push('sent');
            return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: 'run_1', status: 'succeeded', output } }) };
        };
        audio.captureAudioChunk = async () => { heardCalls.push(1); return null; };
        ai.summarizeStreamMemories = async () => { rolled.push(1); return null; };
        db.addStreamMemory = async (m) => { stored.push(m); return { changes: 1, lastInsertRowid: 1 }; };
        db.getStreamMemories = async () => [{ id: 1 }, { id: 2 }];
        db.inferStreamContentLabels = async () => {};
        db.updateStreamAiOverview = async () => {};
        db.isAiDerivationEnabled = async () => true;
        registry.lastOfKind = async () => null;
        registry.usedReason = async () => { if (onDedupe) await onDedupe(); return null; };
        registry.record = async () => {};
        pastes.createPaste = async (p) => { pasted.push(p); return { id: 1 }; };
        const grab = async () => { seenCalls.length = 0; heardCalls.length = 0; stored.length = 0; rolled.length = 0; pasted.length = 0; return context.wantFreshFrame({ ...stream, id: stream.id + 1 }, { maxAgeSec: 0 }); };
        try {
            await setCfg({ enabled: 1, use_shared_key: 1, byo_in_ai: 0 }, {});
            assert.strictEqual(await grab(), true);
            assert.strictEqual(seenCalls.length, 1, 'unchanged: the frame goes to the site vision');
            assert.strictEqual(heardCalls.length, 1, 'unchanged: the speech is folded in');
            assert.strictEqual(stored.length, 1, 'unchanged: the memory is stored'); assert.strictEqual(rolled.length, 1, 'and rolled up');
            // Live publishes no automatic Paste (pastes-client refuses origin 'ai'): a screenshot-worthy frame stays a memory.
            assert.strictEqual(pasted.length, 0, 'no live paste, even for a screenshot-worthy frame');
            for (const [label, change] of [['the switch on', { local_only: true }], ['vision Never', { vision_policy: 'off' }]]) {
                await setCfg({}, {});
                onGrab = async () => setCfg({}, change);
                await grab(); onGrab = null;
                assert.strictEqual(seenCalls.length, 0, `${label} while the frame is grabbed: the site vision never gets it`);
                assert.strictEqual(heardCalls.length + stored.length + rolled.length + pasted.length, 0, `${label}: nothing else is sent or stored`);
                // Changed while the frame is converted for the vision run: the run's request is not sent.
                await setCfg({}, {});
                onConvert = async () => setCfg({}, change);
                await grab(); onConvert = null;
                assert.strictEqual(seenCalls.length, 0, `${label} while the frame is converted: OpenVibe.AI never gets it`);
                assert.strictEqual(heardCalls.length + stored.length + rolled.length + pasted.length, 0, `${label} during the conversion: nothing else is sent or stored`);
                await setCfg({}, {});
                onLook = async () => setCfg({}, change);
                await grab(); onLook = null;
                assert.strictEqual(seenCalls.length, 1, 'the frame had left before the change');
                assert.strictEqual(heardCalls.length + stored.length + rolled.length + pasted.length, 0, `${label} while the vision answers: no hearing, store, rollup or paste after it`);
                // Changed while the live paste is deduplicated: the screenshot is not published.
                await setCfg({}, {});
                onDedupe = async () => setCfg({}, change);
                await grab(); onDedupe = null;
                assert.strictEqual(stored.length, 1, 'the memory was stored before the change');
                assert.strictEqual(pasted.length, 0, `${label} during the paste's dedupe: the screenshot is not posted`);
            }
            // Community's own client: nothing of the capture reaches it (no automatic Paste). A screenshot sent with a
            // sense check (request()'s guard) waits for its service token after the caller's last check, and resends once
            // on a 401. Changed in either wait, the screenshot does not leave (again).
            pastes.createPaste = realCreatePaste;
            try {
                await setCfg({}, {});
                pastePosts.length = 0; await grab();
                assert.strictEqual(pastePosts.length, 0, 'the real client posts no live paste');
                assert.strictEqual(await pastes.createPaste({ title: 't', content: 'c', stream_id: stream.id }, { origin: 'ai' }), null);
                assert.strictEqual(pastePosts.length, 0, 'an automatic Paste is refused before any Community traffic');
                const shot = () => pastes.createPaste({ user_id: U, title: 't', content: 'c', visibility: 'public',
                    screenshot: { buffer: Buffer.alloc(4096, 7), filename: 's.jpg', contentType: 'image/jpeg' } }, { guard: () => localOnly.senseNow(U, 'see') });
                pastePosts.length = 0; await shot();
                assert.strictEqual(pastePosts.length, 1, 'unchanged: the real client posts a checked screenshot');
                for (const [label, change] of [['the switch on', { local_only: true }], ['vision Never', { vision_policy: 'off' }]]) {
                    await setCfg({}, {});
                    pastePosts.length = 0; onPasteToken = async () => { onPasteToken = null; await setCfg({}, change); };
                    await shot(); onPasteToken = null;
                    assert.strictEqual(pastePosts.length, 0, `${label} while Community's token is fetched: the screenshot is not posted`);
                    await setCfg({}, {});
                    pastePosts.length = 0; pasteStatus = 401; onPasteAnswer = async () => { onPasteAnswer = null; await setCfg({}, change); };
                    await shot(); onPasteAnswer = null; pasteStatus = 200;
                    assert.strictEqual(pastePosts.length, 1, `${label} as Community answers 401: the screenshot is not sent again`);
                }
            } finally { pastes.createPaste = async (p) => { pasted.push(p); return { id: 1 }; }; onPasteToken = null; onPasteAnswer = null; pasteStatus = 200; }
            // The rollup's own run: withdrawn after its timeline reads, it is not sent.
            rolled.length = 0;
            assert.strictEqual(await realSummary([{ description: 'a' }, { description: 'b' }], stream.id + 1, null, { guard: async () => false }), null);
            assert.deepStrictEqual(rolled, [], 'a withdrawn rollup does not reach OpenVibe.AI');
            assert.ok(await realSummary([{ description: 'a' }, { description: 'b' }], stream.id + 1, null, { guard: async () => true }));
            assert.deepStrictEqual(rolled, ['sent'], 'a standing one does');
            // Hearing turned off while the frame is looked at: the frame is kept, no speech is taken for it.
            await setCfg({}, {});
            onLook = async () => setCfg({}, { hear_enabled: false });
            await grab(); onLook = null;
            assert.strictEqual(heardCalls.length, 0, 'hearing off: no speech capture for the frame');
            assert.strictEqual(stored.length, 1); assert.ok(!/heard:/.test(stored[0].description));
            // A config that cannot be read mid-capture refuses.
            await setCfg({}, {});
            const realGet = db.getChannelAiConfig;
            onGrab = async () => { db.getChannelAiConfig = async () => { throw new Error('db down'); }; };
            try { await grab(); } finally { db.getChannelAiConfig = realGet; onGrab = null; }
            assert.strictEqual(seenCalls.length, 0, 'a failed read mid-capture sends no frame');
        } finally {
            memJob.captureMemoryNow = async (st, o) => { captures.push(o.reason); return true; };
            vision.captureFrame = realFrame; audio.captureAudioChunk = realAudio; ai.analyzeStreamFrame = realAnalyze; ai.summarizeStreamMemories = realSummary;
            ai.streamMemoryEnabled = realMemOn; ai.transcriptionEnabled = realTx; require('../server/ai/timeline-job').timelineEnabled = realTimeline;
            db.addStreamMemory = realAdd; db.getStreamMemories = realMems; db.inferStreamContentLabels = realLabels; db.updateStreamAiOverview = realOverview;
            llm.toVisionJpeg = realJpeg; principal.serviceHeaders = realHeaders; global.fetch = realFetch;
            registry.lastOfKind = realLastOf; registry.usedReason = realUsed; registry.record = realRecord;
            pastes.createPaste = realCreatePaste; db.isAiDerivationEnabled = realDerive; db.getCurrentSceneStream = realScene;
            mediaClient.listVods = realListVods;
        }
    }

    // ── Changed while the settings resolved: "Never", hearing off or the switch saved during the admin defaults' read
    // (the last await of the run's own check) refuses the frame-bearing prompt; the same for a frame's own check.
    {
        const realSetting = db.getSetting;
        let onAdmin = null;
        db.getSetting = async (k) => { if (k === 'ai_viewers_default_settings_json' && onAdmin) { const f = onAdmin; onAdmin = null; await f(); } return realSetting(k); };
        try {
            for (const [label, change] of [['vision Never', { vision_policy: 'off' }], ['the switch on', { local_only: true }]]) {
                await setCfg({ enabled: 1, use_shared_key: 1, byo_in_ai: 0 }, {});
                runs.length = 0; await plan(null, ['see']);
                assert.strictEqual(runs.length, 1, 'unchanged: the prompt with frame text goes to the site AI');
                // Armed for the last check, the one right before the request leaves (OpenVibe.AI's client asks it then).
                await setCfg({}, {});
                duringRun = async () => { duringRun = null; onAdmin = async () => setCfg({}, change); };
                runs.length = 0;
                try { await plan(null, ['see']); } finally { duringRun = null; }
                assert.strictEqual(runs.length, 0, `${label} saved while the admin defaults were read: the frame-bearing prompt does not leave`);
                // And for the first check, before the budget and token awaits.
                await setCfg({}, {});
                onAdmin = async () => setCfg({}, change);
                runs.length = 0; await plan(null, ['see']);
                assert.strictEqual(runs.length, 0, `${label} saved during the first check: refused`);
                await setCfg({}, {});
                onAdmin = async () => setCfg({}, change);
                assert.strictEqual(await localOnly.senseNow(U, 'see'), false, `${label} saved while a frame's check resolved its settings: refused`);
                await setCfg({}, {});
                assert.strictEqual(await localOnly.senseNow(U, 'see'), true, 'and unchanged it is allowed');
            }
        } finally { db.getSetting = realSetting; }
    }

    // ── Chat's retries: the voice is asked again before each attempt leaves, so a line Chat could not take before the
    // switch went on is spoken by none of its retries. Only fetch and the service token are stubbed.
    {
        // A fresh Chat client pointed at a stub address (the preload leaves Chat unset), the shared modules kept as they are.
        const clientPath = require.resolve('../server/chat/chat-client'); const deliveryPath = require.resolve('../server/chat/chat-delivery');
        const keptClient = require.cache[clientPath]; const keptDelivery = require.cache[deliveryPath];
        const keptUrl = process.env.OV_CHAT_INTERNAL_URL;
        delete require.cache[clientPath]; delete require.cache[deliveryPath];
        process.env.OV_CHAT_INTERNAL_URL = 'http://chat.test';
        const realDelivery = require('../server/chat/chat-delivery');
        const chatClient = require('../server/chat/chat-client');
        process.env.OV_CHAT_INTERNAL_URL = keptUrl;
        require.cache[clientPath] = keptClient; require.cache[deliveryPath] = keptDelivery;
        const principal = require('../server/net/network-principal');
        const realHeaders = principal.serviceHeaders; const realConfigured = principal.configured; const realFetch = global.fetch;
        const realMessage = delivery.message;
        const bodies = [];
        let answer = null;
        principal.serviceHeaders = async () => ({ Authorization: 'Bearer test' });
        principal.configured = () => true;
        chatClient._setRetryMs([0, 0, 0]);
        global.fetch = async (url, o) => {
            if (/\/internal\/chat\/messages$/.test(url)) bodies.push(JSON.parse(o.body));
            const status = answer ? await answer() : 200;
            return { status, json: async () => ({ id: 9 }) };
        };
        delivery.message = (m, opts) => realDelivery.message(m, opts);
        // Chat's backoff timer is unref'd: this handle keeps the process alive while a retry waits (it never fires work).
        const keepAlive = setInterval(() => {}, 60000);
        try {
            await setCfg({ enabled: 1, use_shared_key: 1, byo_in_ai: 0 }, {});
            bodies.length = 0; let done = null; delivery.after = (v, fn) => { done = v; };
            await poster.post({ streamId: stream.id, userId: U, settings: allOn }, bot, 'spoken'); await done;
            assert.strictEqual(bodies.length, 1); assert.ok(bodies[0].tts, 'unchanged: Chat speaks the line');
            // Chat is down for the first attempt; the switch goes on before the retry.
            bodies.length = 0;
            answer = async () => { answer = null; await setCfg({}, { local_only: true }); return 503; };
            await poster.post({ streamId: stream.id, userId: U, settings: allOn }, bot, 'retried'); await done;
            assert.strictEqual(bodies.length, 2, 'the line is retried');
            assert.ok(bodies[0].tts, 'the first attempt left before the switch');
            assert.strictEqual(bodies[1].tts, undefined, 'the retry after the switch went on carries no voice');
            assert.strictEqual(bodies[1].message, 'retried', 'the line itself still reaches chat');
        } finally {
            answer = null; clearInterval(keepAlive);
            delivery.message = realMessage; delivery.after = (v, fn) => fn(v);
            principal.serviceHeaders = realHeaders; principal.configured = realConfigured; global.fetch = realFetch;
            chatClient._setRetryMs(null);
        }
    }

    // ── Changed while it waited: the PowerChat forward, through the real relay and API client with only fetch stubbed.
    // The switch turned on during the relay lookup, the connection lookup or before a retry keeps the line off PowerChat.
    {
        const oauth = require('../server/integrations/powerchat-oauth');
        const realConfig = oauth.getConfig; const realConn = db.getPowerchatConnection; const realFetch = global.fetch;
        const posts = [];
        let onConn = null; let onPost = null;
        oauth.getConfig = async () => ({ ...(await realConfig()), enabled: true });
        db.getPowerchatConnection = async () => { if (onConn) await onConn(); return { access_token: 'tok', refresh_token: 'ref', token_expires_at: Date.now() + 3600000, scope: 'chat:write', powerchat_username: 'localai' }; };
        global.fetch = async (url, o) => {
            if (o && o.method === 'POST' && /\/chat$/.test(url)) posts.push(JSON.parse(o.body).message);
            const status = onPost ? await onPost() : 202;
            return { ok: status < 300, status, json: async () => ({ accepted: true }), headers: { get: () => '0' } };
        };
        pc.forwardChat = realForward;
        const send = async () => { posts.length = 0; await poster.post({ streamId: stream.id, userId: U, settings: allOn }, bot, 'overlay line'); await new Promise((r) => setImmediate(r)); };
        try {
            await setCfg({ enabled: 1, use_shared_key: 1, byo_in_ai: 0 }, {});
            pc.channelRelayEnabled = async () => true;
            await send();
            assert.deepStrictEqual(posts, ['overlay line'], 'unchanged: PowerChat gets the line');
            pc.channelRelayEnabled = async () => { await setCfg({}, { local_only: true }); return true; };
            await send();
            assert.deepStrictEqual(posts, [], 'switched on during the relay lookup: the line is not forwarded');
            pc.channelRelayEnabled = async () => true;
            await setCfg({}, {});
            let n = 0;
            onConn = async () => { if (++n === 2) await setCfg({}, { local_only: true }); };
            await send(); onConn = null;
            assert.deepStrictEqual(posts, [], 'switched on during the connection lookup: the line is not forwarded');
            // Rate limited, then a retry: switched on while it waited, the retry is not sent.
            await setCfg({}, {});
            onPost = async () => { onPost = null; await setCfg({}, { local_only: true }); return 429; };
            await send();
            assert.deepStrictEqual(posts, ['overlay line'], 'the first attempt left before the switch, the retry did not');
            // A refusal is not a relay failure.
            posts.length = 0;
            assert.strictEqual(await realForward(U, { chatterName: 'botty', message: 'x', guard: async () => false }), 'refused');
            assert.deepStrictEqual(posts, []);
        } finally {
            onPost = null; onConn = null;
            pc.forwardChat = async (uid, m) => { forwarded.push(m.message); };
            pc.channelRelayEnabled = async () => true;
            oauth.getConfig = realConfig; db.getPowerchatConnection = realConn; global.fetch = realFetch;
        }
    }

    // ── A sense set to off is not named, and none of its text reaches a prompt (switch off, every path).
    const NEVER = { ...allOn, vision_policy: 'off' };
    const DEAF = { ...allOn, hear_enabled: false };
    for (const [label, cfgSettings] of [['vision Never', { vision_policy: 'off', hear_enabled: true }], ['hearing off', { hear_enabled: false, vision_policy: 'when_addressed' }]]) {
        await setCfg({ enabled: 1, use_shared_key: 1, byo_in_ai: 0 }, cfgSettings);
        const sOff = label === 'vision Never' ? NEVER : DEAF;
        const words = localOnly.describe(await db.getChannelAiConfig(U), sOff).sentence;
        const vt = await context.volatileTail({ userId: U, stream, settings: sOff, sinceChatId: 0 });
        const sp = (await context.stablePrefix({ userId: U, stream: seenStream, bots: [], settings: sOff })).text;
        const fs2 = await context.seenBlock(stream, sOff);
        if (label === 'vision Never') {
            assert.ok(!words.includes('pictures'), 'Never: the words leave pictures out');
            assert.ok(!vt.text.includes('passport') && !vt.carries.includes('see'), `Never: no frame text in the tail: ${vt.text}`);
            assert.strictEqual(fs2.text, '', 'Never: the fast reply\'s screen line is empty');
            assert.ok(vt.text.includes('my secret plans'), 'hearing still works');
        } else {
            assert.ok(!words.includes('speech to text'), 'hearing off: the words leave speech to text out');
            assert.ok(!vt.text.includes('my secret plans') && !vt.carries.includes('hear'), 'hearing off: no speech in the tail');
        }
        assert.ok(!sp.includes('a desk with a passport') && !sp.includes('The passport reveal') && !sp.includes('judged from the stream itself'), `${label}: no frame or speech rollup in the stable prefix: ${sp}`);
        assert.ok(sp.includes('Stream title: "test"'), `${label}: the streamer's own title stays`);
        // Through the engine: preview, tick and the fast reply send no frame text with vision Never.
        if (label === 'vision Never') {
            const wN = () => { const w = worker(); w.settings = { ...w.settings, vision_policy: 'off' }; return w; };
            engine._providerFor = async () => null;
            for (const [name, run] of Object.entries({ tick: () => engine._tick(wN()), 'fast reply': () => engine._fastPath(wN(), { line: 'hey chat', bots: [], replyTo: 'localai', msgId: 1 }), preview: () => engine.preview(U) })) {
                runs.length = 0; await run();
                assert.strictEqual(runs.length, 1, `${name} ran`);
                assert.ok(!JSON.stringify(runs[0].input).includes('passport'), `${name}: Never sends no frame text: ${JSON.stringify(runs[0].input).slice(0, 300)}`);
            }
            engine._providerFor = async () => SUBJECT;
        }
    }

    // ── The panel: a setting saved in the dashboard (PowerChat here) refreshes what still leaves, without a reload.
    {
        const vm = require('vm');
        const el = (id) => ({ id, textContent: '', hidden: true, checked: false, disabled: false, style: {}, value: '', classList: { toggle() {}, add() {}, remove() {}, contains: () => false } });
        const els = new Map(['aiv-local', 'aiv-local-sends', 'aiv-local-only', 'aiv-local-rests', 'aiv-save-state', 'aiv-status-pill'].map((id) => [id, el(id)]));
        const timers = [];
        const puts = [];
        await setCfg({ enabled: 1, use_shared_key: 0, byo_in_ai: 1 }, { byo: NODE, powerchat_forward: false });
        const before = localOnly.describe(await db.getChannelAiConfig(U), await settingsMod.getSettings(U));
        await setCfg({}, { byo: NODE, powerchat_forward: true });
        const after = localOnly.describe(await db.getChannelAiConfig(U), await settingsMod.getSettings(U));
        assert.ok(!before.sentence.includes('PowerChat') && after.sentence.includes('PowerChat'));
        const win = {};
        const sandbox = {
            window: win, console, JSON, Math, Date, Object, Array, String, Number, Promise, Set, Map,
            document: { getElementById: (id) => els.get(id) || null, querySelectorAll: () => [], querySelector: () => null, addEventListener: () => {} },
            addEventListener: () => {},
            setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
            api: async (url, o) => { puts.push(o && o.body); return { settings: { powerchat_forward: true }, local_ai: after, status: {}, budget: {} }; },
            toast: () => {}, confirm: () => true,
        };
        sandbox.window = sandbox; vm.createContext(sandbox);
        vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/ai-viewers.js'), 'utf8'), sandbox);
        els.get('aiv-local-sends').textContent = before.sentence;
        sandbox.aivSet('powerchat_forward', true);
        await timers.shift()();
        assert.strictEqual(JSON.stringify(puts[0]), JSON.stringify({ settings: { powerchat_forward: true } }), 'the setting is saved');
        assert.strictEqual(els.get('aiv-local-sends').textContent, after.sentence, 'the words now name PowerChat');

        // The switch itself, when the answer to a save gets lost: it shows what the server holds, and when nobody can say, that.
        const box = els.get('aiv-local-only'), hold = { on: false }; let reads = 0;
        sandbox.api = async (url, o) => {
            if (o && o.method === 'PUT') { hold.on = o.body.settings.local_only; throw new Error('Failed to fetch'); }   // saved, the answer lost
            reads++; if (reads > 1) throw new Error('Failed to fetch');
            return { settings: {}, local_ai: { ...after, on: hold.on, sentence: `held ${hold.on}` } };
        };
        box.checked = false;
        await sandbox.aivSetLocalOnly(box);
        assert.deepStrictEqual([box.checked, els.get('aiv-local-sends').textContent, box.disabled], [false, 'held false', false], 'turned off and saved, the answer lost: shown off, never back on');
        box.checked = true;
        await sandbox.aivSetLocalOnly(box);
        assert.strictEqual(box.indeterminate, true, 'nobody can say: neither on nor off');
        assert.match(els.get('aiv-local-sends').textContent, /Not known right now/);
    }

    // ── An error is not "off": a config that cannot be read refuses every step.
    await setCfg({ use_shared_key: 1 }, {});
    const realGet = db.getChannelAiConfig;
    // Nobody has to have saved anything: no config row is "never switched on", and a caller that does not say what its
    // prompt carries runs as before the switch existed; with the switch on it counts as carrying speech and frames.
    {
        const gate = require('../server/ai/viewers/local-only'), on = JSON.stringify({ local_only: true, byo: { provider: 'node' } });
        db.getChannelAiConfig = async () => undefined;
        assert.strictEqual(await gate.allowsRunNow(7, true), true, 'no config saved: the switch is off');
        assert.strictEqual(await gate.allowsRunNow(7, false), true);
        db.getChannelAiConfig = async () => ({ user_id: 7, use_shared_key: 0, settings_json: on });
        assert.strictEqual(await gate.allowsRunNow(7, true), false, 'switch on, the caller does not say: refused');
        assert.strictEqual(await gate.allowsRunNow(7, true, []), true, 'switch on, their own computer, nothing sensed in it');
        assert.strictEqual(await gate.allowsRunNow(7, false, []), false, "switch on: never the site's AI");
        db.getChannelAiConfig = realGet;
    }
    db.getChannelAiConfig = async () => { throw new Error('db down'); };
    try {
        for (const s of localOnly.STEPS) assert.strictEqual(await localOnly.allowsNow(U, s.key), false, s.key);
        runs.length = 0; await plan(null);
        assert.strictEqual(runs.length, 0);
    } finally { db.getChannelAiConfig = realGet; }
    assert.strictEqual(localOnly.switchOn({ settings_json: '{broken' }), true, 'an unreadable row counts as on');

    // ── A new remote step cannot be forgotten: every outbound call in the AI viewers is a gated step (or not wired).
    const root = path.join(__dirname, '..');
    const OUTBOUND = /aiService\.run(Outcome)?\(|viewerRun\(|captureMemoryNow\(|\btts:|forwardChat\(|\bfetch\(|llm\.(complete|testProvider)\(|new WebSocket\(|captureFrame\b|createServiceTokenClient|getTimeline\(|getLatestStreamMemory\(|require\('\.\.\/\.\.\/integrations\/|require\('\.\.\/(ai-service|llm|stream-vision|transcribe|timeline-job)'\)/g;
    const KNOWN = {
        'server/ai/viewers/ai-run.js': 'think (allowsRunNow, the fence before the request)',
        'server/ai/viewers/director.js': 'think (viewerRun)',
        'server/ai/viewers/fold.js': 'think (viewerRun)',
        'server/ai/viewers/roster.js': 'think (viewerRun, budgetStatus)',
        'server/ai/viewers/poster.js': 'voice, powerchat',
        'server/ai/context/index.js': 'hear, see',
        'server/ai/viewers/engine.js': 'timeline-job: only whether the site transcript is on, for the status line',
        'server/ai/viewers/routes.js': 'the person\'s own "Test connection" button: one word, no stream data',
        'server/ai/viewers/onscreen.js': 'not wired',
        'server/ai/viewers/ocr-ephemeral.js': 'not wired',
    };
    const files = fs.readdirSync(path.join(root, 'server/ai/viewers')).filter((f) => f.endsWith('.js')).map((f) => `server/ai/viewers/${f}`).concat('server/ai/context/index.js');
    for (const f of files) {
        const src = fs.readFileSync(path.join(root, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
        if (!src.match(OUTBOUND)) continue;
        assert.ok(KNOWN[f], `${f} calls out: add its step to local-only.js STEPS, gate it, and list it here`);
        if (/think|voice|hear/.test(KNOWN[f]) && f !== 'server/ai/viewers/director.js' && f !== 'server/ai/viewers/fold.js' && f !== 'server/ai/viewers/roster.js') {
            assert.ok(/local-only'\)|localOnly|budget\.budgetStatus/.test(src), `${f} reads the switch`);
        }
    }
    // The contracts check (CI's openvibe-contracts-check) reads guard('<id>') / requireCapability('<id>') as a service
    // capability: a sense key passed to a local function named guard failed it ("capability see is not defined").
    {
        const contracts = require('openvibe-contracts');
        const CAP_RE = /\b(?:requireCapability|guard)\(\s*['"]([a-z][a-z0-9_.]+)['"]|capabilities\.check\([^,]+,\s*['"]([a-z][a-z0-9_.]+)['"]|\bcapability:\s*['"]([a-z][a-z0-9_.]+)['"]/g;
        const touched = files.concat(['server/ai/stream-memory-job.js', 'server/ai/ai-analysis.js', 'server/chat/chat-client.js', 'server/chat/chat-delivery.js',
            'server/integrations/powerchat-oauth.js', 'server/integrations/powerchat-platform.js', 'server/pastes-client.js']);
        for (const f of touched) {
            const text = fs.readFileSync(path.join(root, f), 'utf8');
            for (const m of text.matchAll(CAP_RE)) {
                const id = m[1] || m[2] || m[3];
                assert.ok(contracts.capabilities.get(id), `${f}: ${m[0]} reads as capability ${id}, which openvibe-contracts does not define`);
            }
        }
    }
    // The unwired senses stay unwired: wiring one in must register a step first.
    const serverFiles = [];
    const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) serverFiles.push(p); } };
    walk(path.join(root, 'server'));
    for (const p of serverFiles) {
        const rel = path.relative(root, p);
        if (rel === 'server/ai/viewers/onscreen.js' || rel === 'server/ai/viewers/ocr-ephemeral.js') continue;
        assert.ok(!/require\([^)]*viewers\/(onscreen|ocr-ephemeral)'\)|require\('\.\/(onscreen|ocr-ephemeral)'\)/.test(fs.readFileSync(p, 'utf8')), `${rel} wires an AI viewer sense that local-only.js does not gate`);
    }

    // ── The panel: the switch beside the computer choice, the server's words, the own-config save.
    const html = fs.readFileSync(path.join(root, 'public/fragments/dashboard.html'), 'utf8');
    assert.ok(/id="aiv-local"[\s\S]*Nothing leaves this computer[\s\S]*<input[^>]*role="switch"[^>]*id="aiv-local-only"/.test(html));
    const js = fs.readFileSync(path.join(root, 'public/js/ai-viewers.js'), 'utf8');
    assert.ok(js.includes("la.sentence") && js.includes('la.resting_sentence') && /local_only: on/.test(js));
    const routesSrc = fs.readFileSync(path.join(root, 'server/ai/viewers/routes.js'), 'utf8');
    assert.strictEqual((routesSrc.match(/local_ai: localOnly\.describe\(cfg, settings\)/g) || []).length, 2, 'GET and PUT /config send the words');

    console.log('ai-viewers-local-only: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
