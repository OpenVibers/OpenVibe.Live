'use strict';
// No real stream, camera, ffmpeg, Vision service or AI provider is used here.
const assert = require('node:assert/strict');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
process.env.EVENTS_PUBLISH = 'off';
const O = require('../server/ai/viewers/onscreen');

const frame = 'data:image/jpeg;base64,AAAA';
const row = (id = 71, extra = {}) => ({ id, user_id: 81, is_live: 1, ended_at: null, managed_kind: 'normal',
    ai_viewers_enabled: 1, vision_policy: 'periodic', consent_version: '1', ...extra });
const agent = (extra = {}) => ({ managed_stream_id: 91, managed_kind: 'agent', agent_visibility: 'public',
    agent_state: 'live', curtain_up: 0, ...extra });
const raw = (text = 'Synthetic cue', extra = {}) => ({ id: null, retained: false, engine: 'local', cost_usd: 0,
    text, confidence: 81, answer: { engine: 'local', confidence: 81, words: ['synthetic'] }, ...extra });
const blank = () => raw('', { blank: true, empty: true, confidence: 0, answer: { engine: 'local', confidence: 0, words: [] } });
const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
};
const quiet = (t, id = 71) => t.sample({ id, user_id: 81 });

function reader(readFrame = async () => raw(), supportsNonRetaining = async () => true) {
    return { async open(gate) {
        if (!await supportsNonRetaining(gate)) return null;
        return {
            signal: gate.signal,
            close() {},
            async sendFrame(image, { stillEligible }) {
                if (!await stillEligible(gate.signal)) return null;
                return readFrame(image, gate);
            },
        };
    } };
}

function parseMatrix() {
    assert.deepEqual(O.normalizeLines('YOU DIED\n---\nScore\t12\nyou died\nA\n<<>>'), ['YOU DIED', 'Score 12']);
    const bounded = O.normalizeLines(Array.from({ length: 20 }, (_, i) => 'Option ' + i + 'x'.repeat(31)).join('\n'));
    assert.ok(bounded.length <= 8 && bounded.join(' ').length <= 240);
    assert.deepEqual(O.parseOcrResponse(raw('One\nTwo')).lines, ['One', 'Two']);
    assert.equal(O.parseOcrResponse(raw('One', { confidence: null, answer: {} })).confidence, null);
    assert.equal(O.parseOcrResponse(raw('One', { confidence: '81' })).confidence, 81);
    assert.equal(O.parseOcrResponse(raw('One', { confidence: 10, answer: { confidence: 10 } })).skipped, true);
    assert.equal(O.parseOcrResponse(raw('###')).skipped, true);
    assert.equal(O.parseOcrResponse(blank()).blank, true);
    for (const body of [null, undefined, 1, [], 'text', {}, raw(1), raw('One', { id: 'stored' }),
        raw('One', { retained: true }), raw('One', { retained: 'false' }), raw('One', { retained: undefined }),
        raw('One', { engine: 'fallback' }), raw('One', { cost_usd: 0.01 }), raw('One', { ok: 1 }),
        raw('One', { blank: true }), raw('One', { empty: true }), raw('One', { blank: 'yes' }),
        raw('One', { answer: 'bad' }), raw('One', { answer: { words: 'bad' } }), raw('One', { confidence: false }),
        raw('One', { confidence: [] }), raw('One', { confidence: NaN }), raw('One', { confidence: -1 }),
        raw('One', { confidence: 101 }), raw('One', { confidence: ' ' }), raw('One', { confidence: '0x51' }),
        raw('One', { answer: { confidence: 82 } }), raw('One', { answer: { confidence: true } }),
        raw(''), raw(' '), { ...blank(), blank: false }, { ...blank(), empty: false }, { ...blank(), text: 'Not blank' },
        { ...blank(), confidence: 1 }, { ...blank(), answer: { confidence: 0, words: ['Not blank'] } }]) {
        assert.equal(O.parseOcrResponse(body), null, JSON.stringify(body));
    }
}

async function mixedBackendsStayClosed() {
    let pings = 0;
    let posts = 0;
    let bytes = 0;
    let capable = false;
    const server = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/api/v1/ping') {
            pings++;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ ok: true, service: 'vision', capabilities: { non_retaining_ocr: capable } }));
        }
        if (req.method === 'POST' && req.url === '/api/v1/ocr') {
            posts++;
            req.on('data', (b) => { bytes += b.length; });
            return req.on('end', () => res.end(JSON.stringify({ ...raw(), id: 'synthetic-retained', retained: true })));
        }
        res.statusCode = 404; res.end();
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const visionUrl = 'http://127.0.0.1:' + server.address().port;
    try {
        for (const modern of [false, true, false]) {
            capable = modern;
            const probe = await fetch(visionUrl + '/api/v1/ping').then((res) => res.json());
            assert.equal(probe.capabilities.non_retaining_ocr, modern, 'loopback has both legacy and mixed receiver behavior');
            let captures = 0;
            const transport = O.createOnscreenOcr({ visionUrl, authHeaders: async () => ({ Authorization: 'Bearer fixture-live' }) });
            assert.equal(transport.enabled(), false);
            assert.equal(await transport.open(), null);
            const tracker = O.createOnscreenTracker({ visionUrl, resolveStream: async () => row(),
                captureFrame: async () => { captures++; return frame; } });
            assert.equal(await quiet(tracker), null);
            assert.equal(captures, 0);
        }
        assert.deepEqual([pings, posts, bytes], [3, 0, 0], 'only fixture setup probes; Live never sends bytes');
    } finally { await new Promise((done) => server.close(done)); }
}

async function eligibilityMatrix() {
    const cases = [
        ['scheduled periodic, ordinary', {}, {}, true],
        ['address-only without a real address', { vision_policy: 'when_addressed' }, {}, false],
        ['a stale input addressed flag is not evidence', { vision_policy: 'when_addressed' }, { streamFlag: true }, false],
        ['address-only explicit address', { vision_policy: 'when_addressed' }, { addressed: true }, true],
        ['legacy address-only with explicit address', { vision_policy: undefined, vision_enabled: 1 }, { addressed: true }, true],
        ['legacy address-only without explicit address', { vision_policy: undefined, vision_enabled: 1 }, {}, false],
        ['string is not an address signal', { vision_policy: 'when_addressed' }, { addressed: 'true' }, false],
        ['no owner consent', { vision_policy: undefined }, { addressed: true }, false],
        ['explicit off overrides legacy', { vision_enabled: 1, vision_policy: 'off' }, { addressed: true }, false],
        ['thumbnail', { vision_policy: 'thumbnail' }, { addressed: true }, false],
        ['invalid policy', { vision_policy: 'everywhere' }, {}, false],
        ['owner opted out', { ai_viewers_enabled: 0 }, {}, false], ['global kill', { global_enabled: 'false' }, {}, false],
        ['paused', { paused: true }, {}, false], ['offline', { is_live: 0 }, {}, false],
        ['ended', { ended_at: 'last night' }, {}, false], ['private', { is_private: true }, {}, false],
        ['unknown provenance', { managed_kind: 'mystery' }, {}, false],
        ['agent public, curtain lowered', agent(), {}, true],
        ['agent only generic public flag', agent({ agent_visibility: undefined, is_public: true }), {}, false],
        ['agent private', agent({ agent_visibility: 'private' }), {}, false],
        ['agent unlisted', agent({ agent_visibility: 'unlisted' }), {}, false],
        ['agent curtain up', agent({ curtain_up: 1 }), {}, false],
        ['agent curtain unknown', agent({ curtain_up: null }), {}, false],
        ['agent idle', agent({ agent_state: 'idle' }), {}, false],
        ['agent slot disabled', agent({ slots: { 91: false } }), {}, false],
        ['different slot disabled', agent({ slots: { 92: false } }), {}, true],
        ['different owner', { user_id: 82 }, {}, false], ['wrong stream id', { id: 72 }, {}, false],
    ];
    for (const [name, extra, request, allow] of cases) {
        const stages = [];
        const t = O.createOnscreenTracker({
            resolveStream: async (identity) => { assert.deepEqual(identity, { id: '71' }); return row(71, extra); },
            ocr: reader(async () => { stages.push('read'); return raw(); }, async () => { stages.push('capability'); return true; }),
            captureFrame: async (source) => { assert.equal(source.managed_kind, extra.managed_kind || 'normal'); stages.push('capture'); return frame; },
        });
        const out = await t.sample({ id: 71, user_id: 81, addressed: request.streamFlag, vision_policy: 'periodic',
            is_public: true, ai_viewers_enabled: true }, request);
        assert.equal(!!out, allow, name);
        assert.deepEqual(stages, allow ? ['capability', 'capture', 'read'] : [], name);
    }
    for (const resolveStream of [async () => null, async () => { throw Error('authority unavailable'); }]) {
        const t = O.createOnscreenTracker({ resolveStream, ocr: reader(), captureFrame: async () => assert.fail('stale input') });
        assert.equal(await quiet(t), null);
    }
}

async function pendingMatrix() {
    const changes = [
        ['off', { vision_policy: 'off' }], ['thumbnail', { vision_policy: 'thumbnail' }],
        ['address-only', { vision_policy: 'when_addressed' }], ['slot disabled', { slots: { 91: false } }],
        ['curtain raised', { curtain_up: 1 }], ['visibility private', { agent_visibility: 'private' }],
        ['unlisted', { agent_visibility: 'unlisted' }], ['owner revoked', { ai_viewers_enabled: 0 }],
        ['ended', { is_live: 0 }], ['permission changed and restored', { consent_version: '2' }],
        ['curtain changed and restored', { privacy_generation: '2' }], ['source key changed', { publication_key: 'different-synthetic-key' }],
        ['physical publication changed', { media_seen_at: 'new-media' }],
        ['protocol changed', { protocol: 'webrtc' }], ['unreadable settings', null],
        ['forget', null], ['clear', null],
    ];
    for (const stage of ['capability', 'capture', 'read']) {
        for (const [name, delta] of changes) {
            let current = row(71, agent());
            const entered = deferred(); const resume = deferred();
            const counts = { capability: 0, capture: 0, read: 0 };
            let seenSignal;
            const activity = async (name, { signal }, val) => {
                counts[name]++;
                if (name === stage) { seenSignal = signal; entered.resolve(); await resume.promise; }
                return val;
            };
            const t = O.createOnscreenTracker({ resolveStream: async () => current && { ...current },
                ocr: reader((image, gate) => activity('read', gate, raw()), (gate) => activity('capability', gate, true)),
                captureFrame: (_source, gate) => activity('capture', gate, frame) });
            const work = quiet(t);
            await entered.promise;
            assert.equal(await quiet(t), null, 'only one attempt per stream');
            if (name === 'forget') t.forget(71);
            else if (name === 'clear') t.clear();
            else current = delta && { ...current, ...delta };
            if (name === 'forget' || name === 'clear') assert.ok(seenSignal.aborted);
            resume.resolve();
            assert.equal(await work, null, stage + ': ' + name);
            assert.deepEqual(counts, { capability: 1, capture: stage === 'capability' ? 0 : 1, read: stage === 'read' ? 1 : 0 });
            assert.equal(t.snapshot(71), null, stage + ': ' + name + ' cannot keep text');
        }
    }
    for (const failureStage of ['capability', 'capture', 'read']) {
        let current = row();
        let fail = false;
        const run = async (stage, val) => {
            if (fail && failureStage === stage) {
                current = { ...current, vision_policy: 'off' };
                throw Error('synthetic unavailable ' + stage);
            }
            return val;
        };
        const t = O.createOnscreenTracker({ resolveStream: async () => current,
            ocr: reader(() => run('read', raw()), () => run('capability', true)),
            captureFrame: () => run('capture', frame) });
        assert.ok(await quiet(t));
        assert.ok(t.snapshot(71));
        fail = true;
        assert.equal(await quiet(t), null);
        assert.equal(t.snapshot(71), null, 'revoked consent still clears old text after failed ' + failureStage);
    }
    const slot = deferred();
    let call = 0;
    const t = O.createOnscreenTracker({ resolveStream: async () => row(), ocr: reader(async () => raw(String(++call) + ' score')),
        captureFrame: async (_r, { signal }) => { if (!signal.aborted && !call) await slot.promise; return frame; } });
    // An abandoned attempt must not suppress a later request for the same stream, even when it is still unwinding.
    const oldWork = quiet(t); await new Promise((done) => setImmediate(done)); t.forget(71);
    const newWork = quiet(t); slot.resolve();
    assert.equal(await oldWork, null); assert.deepEqual((await newWork).ocr, ['1 score']);
}

async function lineMatrix() {
    const text = (...lines) => raw(lines.join('\n'));
    let answer;
    const t = O.createOnscreenTracker({ captureFrame: async () => frame, ocr: reader(async () => answer),
        resolveStream: async ({ id }) => row(id), maxStreams: 2 });
    const next = async (reply, emitted) => {
        answer = reply;
        const got = await quiet(t);
        assert.deepEqual(got?.ocr ?? null, emitted);
    };
    await next(text('Alpha', 'Beta'), ['Alpha', 'Beta']);
    await next(text('Alpha'), null);
    await next(text('Alpha', 'Beta'), null); // transient missing line
    await next(blank(), null);
    await next(text('Alpha', 'Beta'), null); // a single whole blank is also a transient miss
    for (const faulty of [{ ...blank(), text: 'Other cue' }, raw(''), { ...blank(), retained: true }, undefined,
        raw('###'), raw('Low confidence', { confidence: 12, answer: { confidence: 12 } })]) {
        await next(faulty, null);
        assert.deepEqual(t.snapshot(71).lines, ['Alpha', 'Beta'], 'non-evidence must not erase or advance a miss');
        await next(text('Alpha', 'Beta'), null);
    }
    await next(text('Alpha', 'Gamma'), ['Gamma']);
    await next(text('Alpha', 'Gamma'), null);
    assert.deepEqual(t.snapshot(71).lines, ['Alpha', 'Gamma']);
    await next(text('Alpha', 'Gamma', 'Beta'), ['Beta']); await next(text('Alpha', 'Gamma', 'Beta'), null);
    await next(blank(), null); await next(blank(), null);
    assert.equal(t.snapshot(71), null);
    await next(text('Alpha', 'Gamma', 'Beta'), ['Alpha', 'Gamma', 'Beta']); await next(text('Alpha', 'Gamma', 'Beta'), null);
    await quiet(t, 72); await quiet(t, 73); assert.equal(t.size(), 2); assert.equal(t.snapshot(71), null);
    t.clear(); assert.equal(t.size(), 0);
    for (const image of ['not image', '', null, 'data:image/jpeg;base64,' + 'A'.repeat(8 * 1024 * 1024)]) {
        const invalid = O.createOnscreenTracker({ resolveStream: async () => row(),
            captureFrame: async () => image, ocr: reader(async () => assert.fail('bad frame submitted')) });
        assert.equal(await quiet(invalid), null);
    }
}

async function actualCaptureGate() {
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    const db = require('../server/db/database');
    const userById = db.getUserById;
    const sfu = require.resolve('../server/streaming/webrtc-sfu');
    const alloc = require.resolve('../server/streaming/rtp-ports');
    const sv = require.resolve('../server/ai/stream-vision');
    const rtmp = require.resolve('../server/streaming/rtmp-server');
    const oldCache = [sfu, alloc, sv, rtmp].map((r) => require.cache[r]);
    const fs = require('node:fs');
    let spawns = 0, consumers = 0, closed = 0, ownerKeyLookups = 0;
    let capture = null, publicationCurrent = true, pending = null;
    const scratch = [];
    try {
        db.getUserById = async () => { ownerKeyLookups++; return { stream_key: 'synthetic-owner-default' }; };
        cp.spawn = (_cmd, args) => {
            spawns++;
            const inert = new EventEmitter();
            inert.kill = () => inert.emit('close', null);
            if (capture) {
                const out = args.at(-1);
                scratch.push(out);
                const source = args[args.indexOf('-i') + 1];
                if (source.endsWith('.sdp')) scratch.push(source);
                fs.writeFileSync(out, Buffer.alloc(640, 2)); // generated inert JPEG-sized bytes; no process
                if (capture === 'slow') pending?.();
                else queueMicrotask(() => inert.emit('close', 0));
            } else queueMicrotask(() => inert.emit('close', 1));
            return inert;
        };
        require.cache[rtmp] = { exports: { capturePublication: () => ({ id: 456, current: () => publicationCurrent }) } };
        require.cache[sfu] = { exports: { waitForProducer: async () => ({ id: 'fixture-only' }),
            producerLiveness: async () => [{ id: 'fixture-only', state: 'sending' }],
            producerEvidenceCurrent: () => publicationCurrent, closeProducerProbes: () => {},
            setPlainConsumerPaused: async () => {},
            createPlainConsumer: async () => { consumers++; return { transportId: 'synthetic', payloadType: 96, clockRate: 90000 }; },
            closePlainConsumer: () => { closed++; } } };
        require.cache[alloc] = { exports: { allocateRtpPair: async () => ({ rtpPort: 28000, rtcpPort: 28001 }) } };
        delete require.cache[sv];
        const { captureFrame } = require('../server/ai/stream-vision');
        const input = { id: 991, user_id: 81, managed_stream_key: 'inert-fixture-only' };
        assert.equal(await captureFrame({ ...input, protocol: 'rtmp' }, { beforeCapture: async () => false }), null);
        assert.equal(await captureFrame({ ...input, protocol: 'webrtc' }, { beforeCapture: async () => false }), null);
        assert.deepEqual([spawns, consumers, closed], [0, 0, 0]);
        let checks = 0;
        assert.equal(await captureFrame({ ...input, protocol: 'webrtc' }, { beforeCapture: async () => ++checks === 1 }), null);
        assert.deepEqual([spawns, consumers, closed], [0, 1, 1], 'revoke after setup closes the consumer and never captures');
        await captureFrame({ ...input, managed_stream_id: 77, managed_stream_key: null, protocol: 'rtmp' },
            { beforeCapture: async () => assert.fail('must never resolve a different stream key from owner') });
        assert.deepEqual([ownerKeyLookups, spawns], [0, 0], 'a managed slot cannot use the owner default RTMP key');
        await captureFrame({ ...input, protocol: 'rtmp' }); // established caller without an OCR gate
        assert.equal(spawns, 1, 'unchanged capture path for existing callers; the subprocess is still inert in this test');
        for (const protocol of ['rtmp', 'webrtc']) {
            for (const strict of [false, true]) {
                capture = 'success';
                const bound = { bindPublication: proof => proof(), beforeCapture: async () => true };
                const selected = { ...input, protocol, publication_key: 'synthetic-publication' };
                const beforeClose = closed;
                assert.match(await captureFrame(selected, strict ? bound : undefined), /^data:image\/jpeg;base64,/,
                    `${protocol}/${strict}: successful capture returns bytes`);
                assert.ok(scratch.every(file => !fs.existsSync(file)), 'success removes temporary JPEG and SDP');
                assert.equal(closed, beforeClose + (protocol === 'webrtc' ? 1 : 0));

                const beforeSpawn = spawns;
                const denied = { ...(strict ? bound : {}), beforeCapture: async () => false };
                assert.equal(await captureFrame(selected, denied), null);
                assert.equal(spawns, beforeSpawn, 'declined capture never starts its process');

                capture = 'slow';
                const stop = new AbortController();
                const began = new Promise(resolve => { pending = resolve; });
                const waiting = captureFrame(selected, { ...(strict ? bound : {}), signal: stop.signal });
                await began;
                stop.abort();
                assert.equal(await waiting, null, 'slow capture returns on cancellation');
                assert.ok(scratch.every(file => !fs.existsSync(file)), 'aborted capture removes temporary JPEG and SDP');
            }
        }
    } finally {
        cp.spawn = spawn;
        db.getUserById = userById;
        for (const [i, k] of [sfu, alloc, sv, rtmp].entries()) {
            if (oldCache[i]) require.cache[k] = oldCache[i]; else delete require.cache[k];
        }
    }
}

async function databaseAuthority() {
    assert.ok(globalThis.__ovLiveTestDb, 'run with the required migrated Live test DB preload');
    const db = require('../server/db/database');
    await db.initDb();
    const uid = 862, sid = 863, mid = 864;
    await db.run("INSERT INTO users (id, username, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, 'synthetic_ocr_owner', 'synthetic-not-a-secret')", [uid]);
    await db.run("INSERT INTO channel_ai_config (user_id, enabled, vision_enabled, settings_json) VALUES (?, 1, 0, ?)", [uid, JSON.stringify({ vision_policy: 'periodic' })]);
    await db.run("INSERT INTO streams (id, user_id, is_live, protocol) OVERRIDING SYSTEM VALUE VALUES (?, ?, 1, 'rtmp')", [sid, uid]);
    const input = { id: sid, user_id: uid, is_live: true, is_public: true, vision_policy: 'periodic' };
    let captures = 0;
    let reads = 0;
    const t = O.createOnscreenTracker({ captureFrame: async (current) => { captures++; assert.equal(String(current.user_id), String(uid)); assert.equal(current.protocol, 'rtmp'); return frame; },
        ocr: reader(async () => { reads++; return raw('Actual database cue'); }) });
    assert.equal(await t.sample(input), null, 'a live Go Live row without observed native media is only a reservation');
    await db.run('UPDATE streams SET media_seen_at = ov_now() WHERE id = ?', [sid]);
    await db.run('INSERT INTO stream_openre_reservations (stream_id) VALUES (?)', [sid]);
    assert.equal(await t.sample(input), null, 'an unpublished OpenRestream reservation is not an OCR source even with an old media stamp');
    await db.run('UPDATE stream_openre_reservations SET published_at = ov_now() WHERE stream_id = ?', [sid]);
    assert.deepEqual((await t.sample(input)).ocr, ['Actual database cue']);
    await db.run("UPDATE channel_ai_config SET settings_json = ? WHERE user_id = ?", [JSON.stringify({ vision_policy: 'when_addressed' }), uid]);
    assert.equal(await t.sample(input), null, 're-read persisted address-only instead of trusting periodic input');
    assert.equal(captures, 1);
    assert.deepEqual((await t.sample(input, { addressed: true })).ocr, ['Actual database cue']);
    await db.run("INSERT INTO managed_streams (id, user_id, kind, public_id) OVERRIDING SYSTEM VALUE VALUES (?, ?, 'agent', 'ags_synthetic_ocr')", [mid, uid]);
    await db.run("INSERT INTO agent_streams (managed_stream_id, task, visibility, state, curtain_up) VALUES (?, '{}'::jsonb, 'public', 'live', 1)", [mid]);
    await db.run("UPDATE streams SET managed_stream_id = ? WHERE id = ?", [mid, sid]);
    assert.equal(await t.sample(input, { addressed: true }), null, 'real curtain row blocks');
    await db.run("UPDATE agent_streams SET curtain_up = 0 WHERE managed_stream_id = ?", [mid]);
    await db.run("UPDATE channel_ai_config SET settings_json = ? WHERE user_id = ?", [JSON.stringify({ vision_policy: 'periodic', slots: { [mid]: false } }), uid]);
    assert.equal(await t.sample(input), null, 'real per-slot opt-out blocks');
    assert.deepEqual([captures, reads], [2, 2]);
    await db.run("UPDATE channel_ai_config SET settings_json = ? WHERE user_id = ?", [JSON.stringify({ vision_policy: 'periodic' }), uid]);
    const agents = require('../server/agent-streams/service');
    const outboxSize = async () => String((await db.get('SELECT COUNT(*) AS n FROM event_outbox')).n);
    const generation = async () => Number((await db.get('SELECT ocr_privacy_generation AS g FROM agent_streams WHERE managed_stream_id = ?', [mid])).g);
    const outboxBefore = await outboxSize();
    const before = await generation();
    await db.run('UPDATE agent_streams SET last_frame_at = now(), updated_at = now(), curtain_up = curtain_up WHERE managed_stream_id = ?', [mid]);
    assert.equal(await generation(), before, 'ordinary frame updates and reasserting the same state do not revoke');
    for (const phase of ['readiness', 'capture', 'upload', 'ocr']) {
        for (const privacy of ['curtain', 'private', 'unlisted', 'ended']) {
            const entered = deferred(), resume = deferred();
            let captured = 0, uploaded = 0, blocked = true;
            const at = async (which) => {
                if (blocked && phase === which) { entered.resolve(); await resume.promise; }
            };
            const stale = O.createOnscreenTracker({
                captureFrame: async () => { captured++; await at('capture'); return frame; },
                ocr: { async open({ signal }) {
                    await at('readiness');
                    return { signal, close() {}, async sendFrame(_frame, { stillEligible }) {
                        await at('upload');
                        if (!await stillEligible(signal)) return null;
                        uploaded++;
                        await at('ocr');
                        return raw('Fresh cue');
                    } };
                } },
            });
            const old = stale.sample(input);
            await Promise.race([entered.promise, old.then(() => assert.fail('sample exited before the ' + phase + ' gate'))]);
            const oldGeneration = await generation();
            let agentRow = await agents.getByManagedStreamId(mid);
            if (privacy === 'curtain') {
                agentRow = await agents.setCurtain(agentRow, true, 'detector');
                await agents.setCurtain(agentRow, false);
            } else {
                // Exercise the same owned write used by setVisibility()/end(), without their optional sharing/report calls.
                const attr = privacy === 'ended' ? 'state' : 'visibility';
                const normal = privacy === 'ended' ? 'live' : 'public';
                agentRow = await agents.update(agentRow, { set: { [attr]: privacy }, event: { kind: attr === 'state' ? 'ended' : 'visibility' } });
                await agents.update(agentRow, { set: { [attr]: normal }, event: { kind: attr === 'state' ? 'started' : 'visibility' } });
            }
            assert.equal(await generation(), oldGeneration + 2);
            resume.resolve();
            const context = phase + '/' + privacy;
            assert.equal(await old, null, context + ': same-state return discards held pixels');
            assert.equal(stale.snapshot(sid), null, context + ': no retained state');
            assert.equal(captured, phase === 'readiness' ? 0 : 1, context + ': capture boundary');
            assert.equal(uploaded, phase === 'ocr' ? 1 : 0, context + ': upload boundary');
            blocked = false;
            assert.deepEqual((await stale.sample(input)).ocr, ['Fresh cue'], context + ': fresh public sample still works');
        }
    }
    assert.equal(await outboxSize(), outboxBefore, 'the real local privacy writes above produced no Events records');
    for (const nonpublic of ['private', 'unlisted']) {
        await db.run('UPDATE agent_streams SET visibility = ? WHERE managed_stream_id = ?', [nonpublic, mid]);
        const hidden = O.createOnscreenTracker({ captureFrame: async () => assert.fail('no nonpublic capture'),
            ocr: { open: async () => assert.fail('no nonpublic readiness') } });
        assert.equal(await hidden.sample(input), null, 'nonpublic before sample: ' + nonpublic);
    }
}

(async () => {
    parseMatrix();
    await mixedBackendsStayClosed();
    await eligibilityMatrix();
    await pendingMatrix();
    await lineMatrix();
    await actualCaptureGate();
    await databaseAuthority();
    console.log('ai-viewers-onscreen: local result, fresh consent and source fences, durable curtain, and zero unbound HTTP upload');
})().catch((e) => { console.error(e); process.exitCode = 1; });
