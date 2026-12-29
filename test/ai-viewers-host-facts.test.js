'use strict';
// 12-19 (the owner: the AI viewers must be much better than ailala, a chat bot that answered newcomers' "wtf is this
// platform" and "what's your kick"), through the real callers (the director pass, the streamer reply, Preview, and the
// viewers' look at the screen), on the real test database:
//   - the host's facts: the site, the streamer's page, and only the verified, whole channel links of THIS stream: an
//     enabled destination of the stream's slot, linked by the platform's sign-in, at the address the platform gave;
//     never a hand-typed or edited address, another slot's channel, a key, an ingest address, or a cut-short link
//   - the seeing default resolves 'periodic' for channels that never chose (the legacy vision_enabled column is NULL on
//     a row that never set it, since migration 0085); a saved policy and a legacy opt-in are kept
//   - a periodic look never blocks or breaks the director pass; an addressed look's 12 s wait starts with the capture
//     and logs success only when a frame was analyzed
//   - a look is the viewers' spend: metered to the streamer as ai_viewers (their daily cap counts it), on their own key
//     when they use one, none without a usable payer, and no periodic look once the budget is down to replies
const assert = require('assert');

const turn = () => new Promise((r) => setImmediate(r));
async function until(cond, what) {
    for (let i = 0; i < 5000; i++) { if (cond()) return; await turn(); }
    throw new Error(`never happened: ${what}`);
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    // Media says the stream's recording is public now: its live frames may go (main's #1894, server/ai/frame-visibility.js).
    require('../server/media-client').listVods = async () => ({ vods: [{ id: 1, visibility: 'public' }] });
    const raw = db.getDb();
    for (const [id, name] of [[961, 'hostfacts'], [962, 'legacyeye'], [963, 'savedoff'], [964, 'savedthumb']]) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)`)
            .run(id, name, name, name.padEnd(32, 'k'));
        await db.ensureChannel(id);
    }
    const U = 961;
    const slot = async (key) => (await db.run('INSERT INTO managed_streams (user_id, stream_key, title) VALUES (?, ?, ?) RETURNING id', [U, key.padEnd(32, 's'), key])).lastInsertRowid;
    const slotA = await slot('slota'), slotB = await slot('slotb');
    const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const streamRow = async (ms, live) => (await db.run('INSERT INTO streams (user_id, managed_stream_id, is_live, title, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
        [U, ms, live ? 1 : 0, live ? 'cooking pork bowls' : 'an older stream', nowIso, live ? null : nowIso])).lastInsertRowid;
    const A = await streamRow(slotA, true);
    // B is live too, on its own slot: the viewers look only at a stream that is live and published now, and its media
    // arrived for both (the current publication every pass and every look rechecks).
    const B = await streamRow(slotB, true);
    await db.noteStreamMedia(A);
    await db.noteStreamMedia(B);

    // Linked accounts: what each platform's own sign-in returned.
    const longHandle = '@' + 'h'.repeat(110);         // a 131-character address: the old block cut it at 120
    const kick = await db.upsertPlatformConnection(U, 'kick', { platform_username: 'hostfacts', channel_url: 'https://kick.com/hostfacts', access_token: 'tok_SECRET_KICK' });
    const yt = await db.upsertPlatformConnection(U, 'youtube', { platform_username: 'Host Facts', channel_url: `https://youtube.com/${longHandle}`, access_token: 'tok_SECRET_YT' });
    const tw = await db.upsertPlatformConnection(U, 'twitch', { platform_username: 'hostfacts_tw', channel_url: 'https://twitch.tv/hostfacts_tw', access_token: 'tok_SECRET_TW' });
    const dest = (f) => db.createRestreamDestination(U, { server_url: 'rtmps://ingest.example.invalid/app', stream_key: `sk_live_SECRET_${f.platform}`, enabled: 1, ...f });
    await dest({ managed_stream_id: slotA, platform: 'kick', connection_id: kick.id, channel_url: 'https://kick.com/hostfacts' });
    await dest({ managed_stream_id: slotA, platform: 'youtube', connection_id: yt.id, channel_url: `https://youtube.com/${longHandle}` });
    await dest({ managed_stream_id: slotA, platform: 'twitch', channel_url: 'https://twitch.tv/impostor' });                      // typed by hand
    await dest({ managed_stream_id: slotA, platform: 'kick', connection_id: kick.id, channel_url: 'https://kick.com/edited_later' }); // edited after the link
    await dest({ managed_stream_id: slotA, platform: 'custom', channel_url: 'https://example.com/me' });
    await dest({ managed_stream_id: slotA, platform: 'custom', channel_url: 'javascript:alert(1)' });
    await dest({ managed_stream_id: slotB, platform: 'twitch', connection_id: tw.id, channel_url: 'https://twitch.tv/hostfacts_tw' }); // another slot
    await dest({ managed_stream_id: slotB, platform: 'twitch', connection_id: tw.id, channel_url: 'https://twitch.tv/hostfacts_tw', enabled: 0 });

    // Channel configs: a row that never chose (vision_enabled NULL), a legacy opt-in, saved policies.
    await db.upsertChannelAiConfig(U, { enabled: 1, use_shared_key: 1, daily_budget_cents: 20 });
    await db.upsertChannelAiConfig(962, { enabled: 1, vision_enabled: 1 });
    await db.upsertChannelAiConfig(963, { enabled: 1, vision_enabled: 1, settings_json: { vision_policy: 'off' } });
    await db.upsertChannelAiConfig(964, { enabled: 1, settings_json: { vision_policy: 'thumbnail' } });

    // ── Seeing default (point 3) ────────────────────────────────
    const settingsMod = require('../server/ai/viewers/settings');
    const s = await settingsMod.getSettings(U);
    assert.strictEqual(s.vision_policy, 'periodic', 'a channel that never chose looks periodically');
    assert.strictEqual((await settingsMod.getSettings(962)).vision_policy, 'when_addressed', 'a legacy opt-in keeps its meaning');
    assert.strictEqual((await settingsMod.getSettings(963)).vision_policy, 'off', 'a saved off stays off');
    assert.strictEqual((await settingsMod.getSettings(964)).vision_policy, 'thumbnail', 'a saved policy is kept');
    assert.ok(s.vision_periodic_sec <= 90 && settingsMod.SCHEMA.vision_periodic_sec.min <= 45, 'a fresh look every 90 s, down to 45 s');
    assert.ok(settingsMod.SCHEMA.bot_to_bot_ratio.def <= 0.1, 'bot-to-bot talk is rare by default');

    // ── Collaborators that leave the process (Chat, OpenVibe.AI, the frame grab) ──
    const chatReads = require('../server/chat/chat-reads');
    Object.assign(chatReads, { channelMessagesPeek: () => [], channelMaxIdPeek: () => 0, channelMaxId: async () => 0, firstChatPeek: () => false });
    const insight = require('../server/chat/insight-client');
    Object.assign(insight, { peekGlobal: () => null, peekUser: () => null, peekAnon: () => null, peekRelay: () => null });
    const logs = [];
    Object.assign(require('../server/ai/viewers/poster'), { log: async (w, e) => { logs.push(e); } });
    const seenStable = {};
    Object.assign(require('../server/ai/viewers/director'), {
        plan: async (o) => { seenStable.plan = o.stableText; return null; },
        quickReply: async (o) => { seenStable.reply = o.stableText; return null; },
    });
    const budget = require('../server/ai/viewers/budget');
    let mode = 'normal';
    budget.status = async () => ({ active: true, mode, useShared: true, reason: null });
    require('../server/ai/byo-credentials').subjectOf = async () => 'usr_BYOSUBJECT';
    const ai = require('../server/ai/ai-analysis');
    let memoryOn = true;
    ai.streamMemoryEnabled = async () => memoryOn;
    ai.transcriptionEnabled = async () => false;
    Object.assign(require('../server/ai/llm'), { isEnabled: async () => true, withinBudget: async () => true });
    const aiService = require('../server/ai/ai-service');
    const runs = [];
    aiService.enabled = () => true;
    aiService.imageInput = async () => ({ data_url: 'data:image/jpeg;base64,AAAA' });
    aiService.structured = async (workflow, input, opts) => {
        runs.push({ workflow, opts });
        if (workflow !== 'live.stream.describe_frame') return null;
        // As the real structured(): meter the run, then tell its payer what it is known to have cost (a look's held
        // ceiling in ai_usage is settled to that cost).
        const r = { status: 'succeeded', usage: { cost_usd: 0.0042, tokens_in: 900, tokens_out: 60 }, provenance: { model: 'vision-test' } };
        const recorded = await aiService.meter(r, opts.meter);
        if (typeof opts.onSettled === 'function') opts.onSettled(r, recorded ? { known: true, cost: 0.0042 } : { known: false });
        return { description: 'a cutting board with garlic and pork', tags: ['cooking'] };
    };
    const vision = require('../server/ai/stream-vision');
    let frame = async () => 'data:image/jpeg;base64,AAAA';
    vision.captureFrame = (...a) => frame(...a);

    // Every capture the viewers start, so the test can wait for it to finish (no timers).
    const memoryJob = require('../server/ai/stream-memory-job');
    const realCapture = memoryJob.captureMemoryNow;
    const captures = [];
    memoryJob.captureMemoryNow = (...a) => { const p = realCapture(...a); captures.push(p); return p; };
    const capturesDone = async () => { while (captures.length) await captures.shift(); };

    const engine = require('../server/ai/viewers/engine');
    Object.assign(engine, { _killActive: async () => false, _isCurrent: () => true, _stillOwned: async () => true, _aiGuard: () => async () => true, _scheduleTick() {} });
    const roster = require('../server/ai/viewers/roster');
    const bots = await roster.ensureRoster(U, 2);
    const cfg = await db.getChannelAiConfig(U);
    const worker = async (streamId, extra = {}) => ({
        streamId, userId: U, stream: await db.getStreamById(streamId), cfg, settings: s, bots, intents: [], lastChatId: 0,
        scheduler: { botShare: () => 0, pending: () => 0, enqueue() {}, linesLastMinute: () => 0 }, stats: { ticks: 0, cost: 0, skips: 0, lines: 0 },
        recentLines: [], botLines: new Map(), lastPeriodicVisionAt: 0, lastRealInputAt: Date.now(), lastTickAt: 0, lastSkipLogAt: 0, mode: 'normal', ...extra,
    });
    const hasFactsOfA = (text, where) => {
        assert.match(text, /Facts the host may share when asked \(never invent any other link, name or fact\):/, where);
        assert.match(text, /About this site: OpenVibe\.Live, a free and open live-streaming site/, where);
        assert.match(text, /The streamer's page here: https:\/\/openvibe\.live\/@hostfacts$/m, where);
        const line = (text.match(/^The streamer's own channels on other sites, linked to this stream: (.*)$/m) || [])[1];
        assert.strictEqual(line, `https://kick.com/hostfacts · https://youtube.com/${longHandle}`, `${where}: this stream's verified channels, whole`);
        for (const bad of ['impostor', 'edited_later', 'example.com', 'javascript:', 'hostfacts_tw', 'SECRET', 'rtmp', 'tok_']) assert.ok(!text.includes(bad), `${where}: never ${bad}`);
    };

    // ── The director pass: the facts, and a periodic look that neither blocks nor breaks it ──
    let w = await worker(A);
    await engine._tick(w);
    assert.ok(seenStable.plan, 'the director pass ran (a periodic look used to throw before it)');
    hasFactsOfA(seenStable.plan, 'director');
    // The look runs beside the pass (its memory read and fences included), so it may start after the pass is over.
    await until(() => captures.length === 1, 'the periodic look was started');
    await capturesDone();
    await until(() => logs.some((e) => e.event === 'vision'), 'the periodic look logged');
    assert.deepStrictEqual(logs.filter((e) => e.event === 'vision').map((e) => e.reason), ['periodic frame analyzed']);
    const look = runs.find((r) => r.workflow === 'live.stream.describe_frame');
    // held: its ceiling was written to ai_usage before it was sent, and its known cost replaces it (no second row).
    assert.deepStrictEqual(look.opts.meter, { kind: 'stream_memory', role: 'vision', ownerUserId: U, source: 'ai_viewers', provider: 'openvibe-ai', paidFailures: true, held: true }, 'the look is metered to the streamer as AI viewers (a paid failure too)');
    assert.ok(/^live\.look\./.test(look.opts.idempotencyKey || '') && Number(look.opts.maxCostUsd) > 0, 'sent with its idempotency key and ceiling');
    assert.ok(!look.opts.credentialSubject, 'on the site\'s AI');
    assert.ok(Math.abs(await db.getAiCostTodayForUser(U, 'ai_viewers') - 0.0042) < 1e-9, 'the streamer\'s AI-viewer spend today counts the look (their daily cap applies)');
    assert.ok(w.lastPeriodicVisionAt > 0);

    // ── The streamer reply (the frame is fresh now: no second look) ──
    runs.length = 0;
    await engine._fastPath(await worker(A, { lastPeriodicVisionAt: Date.now() }), { line: 'chat what is this platform', bots: [], replyTo: 'hostfacts', msgId: 1 });
    assert.ok(seenStable.reply, 'the reply ran');
    hasFactsOfA(seenStable.reply, 'reply');
    assert.strictEqual(runs.length, 0, 'a fresh frame is not looked at again');

    // ── Preview ──
    seenStable.plan = null;
    const preview = await engine.preview(U);
    assert.ok(!preview.error, preview.error);
    hasFactsOfA(seenStable.plan, 'Preview');

    // Another stream of the same streamer offers its own slot's verified channel only; no stream, no channels.
    const { stablePrefix } = require('../server/ai/context');
    const textB = (await stablePrefix({ userId: U, stream: await db.getStreamById(B), bots: [], settings: {} })).text;
    assert.match(textB, /^The streamer's own channels on other sites, linked to this stream: https:\/\/twitch\.tv\/hostfacts_tw$/m);
    const none = (await stablePrefix({ userId: U, stream: null, bots: [], settings: {} })).text;
    assert.ok(!/channels on other sites/.test(none) && /The streamer's page here/.test(none), 'no stream: the site and page only');

    // ── Addressed looks (stream B has no frame yet) ──
    // A look goes only to a stream part that is live now (#1655: stream-memory-job reads the current part before the
    // grab), so B goes live on its own slot for the looks below.
    await db.run('UPDATE streams SET is_live = 1, ended_at = NULL WHERE id = ?', [B]);
    // Nothing analyzed (the memory pipeline is off): no success logged.
    logs.length = 0; runs.length = 0;
    memoryOn = false;
    await engine._maybeVision(await worker(B), true, { mode: 'normal' });
    memoryOn = true;
    assert.deepStrictEqual(logs.filter((e) => e.event === 'vision'), [], 'no frame analyzed, no success logged');

    // The 12 s wait starts when the capture starts, not after it ends.
    const realSetTimeout = global.setTimeout, realClearTimeout = global.clearTimeout;
    const waits = [];
    global.setTimeout = (fn, ms, ...rest) => (ms === 12000 ? (waits.push(fn), { fake: true }) : realSetTimeout(fn, ms, ...rest));
    global.clearTimeout = (h) => (h && h.fake ? undefined : realClearTimeout(h));
    let releaseFrame;
    let grabbing = false;
    frame = () => { grabbing = true; return new Promise((r) => { releaseFrame = r; }); };
    let settled = false;
    const addressed = engine._maybeVision(await worker(B), true, { mode: 'normal' }).then(() => { settled = true; });
    try {
        await until(() => grabbing, 'the frame grab started');
        assert.strictEqual(waits.length, 1, 'the 12 s wait is running while the frame is being grabbed');
        waits[0]();
        await until(() => settled, 'the addressed look gave up after its wait');
        assert.deepStrictEqual(logs.filter((e) => e.event === 'vision'), [], 'a look that timed out logs no success');
    } finally {
        global.setTimeout = realSetTimeout; global.clearTimeout = realClearTimeout;
        releaseFrame(null);
        await addressed;
        await capturesDone();
    }
    frame = async () => 'data:image/jpeg;base64,AAAA';

    // ── Who pays: the streamer's own key; no payer; the budget down to replies ──
    runs.length = 0; logs.length = 0;
    // The look's admission reads the channel's stored payer (ai-viewers-look-admission.test.js), so the row says so too.
    await db.upsertChannelAiConfig(U, { use_shared_key: 0, byo_in_ai: 1 });
    const byoCfg = { ...cfg, use_shared_key: 0, byo_in_ai: 1 };
    await engine._maybeVision(await worker(B, { cfg: byoCfg }), false, { mode: 'normal' });
    await capturesDone();
    await until(() => logs.some((e) => e.event === 'vision'), 'the periodic look on the streamer\'s key logged');
    const own = runs.find((r) => r.workflow === 'live.stream.describe_frame');
    assert.strictEqual(own.opts.credentialSubject, 'usr_BYOSUBJECT', 'the look runs on the streamer\'s own key');
    assert.strictEqual(own.opts.meter.provider, 'byo');
    assert.strictEqual(own.opts.meter.source, 'ai_viewers');

    await db.run('DELETE FROM stream_memories WHERE stream_id = ?', [B]);
    runs.length = 0;
    await engine._maybeVision(await worker(B, { cfg: { ...cfg, use_shared_key: 0, byo_in_ai: 0 } }), true, { mode: 'normal' });
    assert.strictEqual(runs.length, 0, 'a key that is not in OpenVibe.AI: no look, never the site\'s AI instead');
    await db.upsertChannelAiConfig(U, { use_shared_key: 1, byo_in_ai: 0 });
    mode = 'replies_only';
    await engine._maybeVision(await worker(B), false, { mode });
    assert.strictEqual(runs.length, 0, 'no periodic look once the budget is down to replies');
    mode = 'normal';

    console.log('ai-viewers-host-facts: verified whole links of this stream for director, reply and Preview; periodic default kept saved choices; looks never break the pass, wait from the start, log only success, and bill the viewers');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
