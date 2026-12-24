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
    const setCfg = async (fields, settings) => db.upsertChannelAiConfig(U, { ...fields, settings_json: JSON.stringify(settings) });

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
    llm.isEnabled = async () => true;
    llm.withinBudget = async () => true;
    ai.sharedKeyReady = async () => true;
    db.getTimeline = async () => [{ kind: 'speech', text: 'my secret plans for tomorrow', start_sec: 1, end_sec: 3 }];
    db.getLatestStreamMemory = async () => ({ id: 77, description: 'a desk with a passport on it', tags: '[]', offset_seconds: 1 });
    const captures = [];
    require('../server/ai/stream-memory-job').captureMemoryNow = async (stream, o) => { captures.push(o.reason); return true; };
    const chatReads = require('../server/chat/chat-reads');
    chatReads.channelMessagesPeek = () => [{ id: 5, username: 'pal', message: 'hi there' }];
    const delivered = [];
    const forwarded = [];
    const delivery = require('../server/chat/chat-delivery');
    delivery.message = (m) => { delivered.push(m); return 501; };
    delivery.after = (v, fn) => fn(v);
    const pc = require('../server/integrations/powerchat-platform');
    pc.channelRelayEnabled = async () => true;
    pc.forwardChat = async (uid, m) => { forwarded.push(m.message); };
    db.touchChannelAiBot = async () => {};

    const stream = { id: 98110, user_id: U, started_at: new Date(Date.now() - 5000).toISOString(), title: 'test' };
    const allOn = { hear_enabled: true, hear_window_sec: 90, vision_policy: 'when_addressed', tts_enabled: true, powerchat_forward: true, max_open_threads: 3, lines_per_tick: 3 };
    const plan = (provider) => director.plan({ stableText: 's', volatileText: 'v', provider, ownerUserId: U });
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
    runs.length = 0; await plan(SUBJECT);
    assert.deepStrictEqual(runs.map((r) => r.credential), [SUBJECT.credentialSubject], 'the run goes to their own computer');
    runs.length = 0; await plan(null);
    assert.strictEqual(runs.length, 0, 'a stale snapshot asking for the site AI is skipped');
    t = await tail();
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
    runs.length = 0; await plan(SUBJECT);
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
    delivery.after = (v, fn) => { setTimeout(() => fn(v), 20); };
    await poster.post({ streamId: stream.id, userId: U, settings: allOn }, bot, 'later');
    await setCfg({}, { local_only: true });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepStrictEqual(forwarded, [], 'checked again when the chat id arrives');
    delivery.after = (v, fn) => fn(v);

    // ── An error is not "off": a config that cannot be read refuses every step.
    await setCfg({ use_shared_key: 1 }, {});
    const realGet = db.getChannelAiConfig;
    db.getChannelAiConfig = async () => { throw new Error('db down'); };
    try {
        for (const s of localOnly.STEPS) assert.strictEqual(await localOnly.allowsNow(U, s.key), false, s.key);
        runs.length = 0; await plan(null);
        assert.strictEqual(runs.length, 0);
    } finally { db.getChannelAiConfig = realGet; }
    assert.strictEqual(localOnly.switchOn({ settings_json: '{broken' }), true, 'an unreadable row counts as on');

    // ── A new remote step cannot be forgotten: every outbound call in the AI viewers is a gated step (or not wired).
    const root = path.join(__dirname, '..');
    const OUTBOUND = /aiService\.run\(|viewerRun\(|captureMemoryNow\(|\btts:|forwardChat\(|\bfetch\(|llm\.(complete|testProvider)\(|new WebSocket\(|captureFrame\b|createServiceTokenClient|getTimeline\(|getLatestStreamMemory\(|require\('\.\.\/\.\.\/integrations\/|require\('\.\.\/(ai-service|llm|stream-vision|transcribe|timeline-job)'\)/g;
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
