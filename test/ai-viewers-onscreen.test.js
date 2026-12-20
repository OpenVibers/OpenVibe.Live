'use strict';
// AI viewers V4 on-screen text (OCR) moments (plan-ai-viewers-1219): read a live frame with OpenVibe.Vision's
// local OCR (only after ping proves non-retaining support), keep readable lines bounded, require an opted-in,
// verified-public stream whose owner permits fresh capture (vision_policy), revalidate during pending requests,
// discard forgotten/clear samples and policy/public changes, reject malformed 2xx replies as failures, accept
// sustained missing-line removals while keeping transient ones quiet, and emit one vision/ocr moment per new
// on-screen text change; unchanged, partial, blank, low-confidence, overlapping and failed reads produce nothing
// and never throw.
const assert = require('assert');
const O = require('../server/ai/viewers/onscreen');

const live = (id, extra = {}) => ({ id, is_live: true, ai_viewers_enabled: true, is_public: true, vision_policy: 'when_addressed', ...extra });
const ordinary = (id, extra = {}) => ({ id, is_live: true, ai_viewers_enabled: true, managed_kind: 'normal', vision_policy: 'when_addressed', ...extra });
const okResult = (lines, extra = {}) => ({ lines, skipped: false, blank: false, ...extra });
const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
const frame = 'data:image/jpeg;base64,AAAA';
const pingOk = () => ({ ok: true, status: 200, json: async () => ({ ok: true, service: 'vision', capabilities: { non_retaining_ocr: true } }) });
const withPing = (ocrImpl, pingImpl = null) => async (url, opts) => {
    if (String(url).endsWith('/api/v1/ping')) return pingImpl ? pingImpl(url, opts) : pingOk();
    return ocrImpl(url, opts);
};
const okOcrJson = (body = { text: 'OK' }) => ({ ok: true, status: 201, json: async () => body });

(async () => {
    // Bounded readable lines: no symbols-only lines, 1-char noise, duplicates, huge lines, or more than 8 lines/240 chars.
    const noisy = ['YOU DIED', '---', 'Score\t\t12', 'you died', 'A', '<<<>>>', 'Continue?', ...Array.from({ length: 10 }, (_, i) => `Option ${i}`)].join('\n');
    const lines = O.normalizeLines(noisy);
    assert.deepStrictEqual(lines.slice(0, 3), ['YOU DIED', 'Score 12', 'Continue?']);
    assert.ok(lines.length <= O.OCR_MAX_LINES);
    assert.ok(lines.join(' ').length <= O.OCR_MAX_CHARS);
    assert.deepStrictEqual(O.normalizeLines(`${'x'.repeat(30)}\n${'y'.repeat(30)}`, { maxChars: 40 }), ['x'.repeat(30)]);
    assert.deepStrictEqual(O.normalizeLines('a'.repeat(121)), [], 'a huge garbage blob is skipped');
    assert.deepStrictEqual(O.normalizeLines(''), []);

    // Vision response: confidence missing is accepted, low-confidence text is marked skipped, empty/explicit
    // blank reads are marked blank (not skipped) so the tracker can clear state. Malformed replies are failures
    // (null), never confirmed blank.
    const parsed = O.parseOcrResponse({ text: 'GAME OVER', answer: { confidence: 77, engine: 'local' } });
    assert.deepStrictEqual([parsed.lines, parsed.confidence, parsed.skipped, parsed.blank], [['GAME OVER'], 77, false, false]);
    const stringConf = O.parseOcrResponse({ text: 'GAME OVER', confidence: '77' });
    assert.deepStrictEqual([stringConf.lines, stringConf.confidence, stringConf.blank], [['GAME OVER'], 77, false], 'finite numeric string confidence is accepted');
    const low = O.parseOcrResponse({ text: 'GAME OVER', answer: { confidence: 9 } });
    assert.deepStrictEqual([low.lines, low.skipped, low.blank], [[], true, false]);
    const empty = O.parseOcrResponse({ text: '', answer: { confidence: 0 } });
    assert.deepStrictEqual([empty.lines, empty.skipped, empty.blank], [[], false, true]);
    const whitespace = O.parseOcrResponse({ text: ' \n\t ' });
    assert.deepStrictEqual([whitespace.lines, whitespace.skipped, whitespace.blank], [[], false, true]);
    assert.strictEqual(O.parseOcrResponse({ text: '', blank: true }).blank, true);
    assert.strictEqual(O.parseOcrResponse({ text: '', empty: true }).blank, true);
    assert.strictEqual(O.parseOcrResponse({ ok: true, text: 'YES' }).blank, false);
    assert.strictEqual(O.parseOcrResponse(null), null);
    const malformedBodies = [
        ['undefined', undefined], ['null', null], ['array', []], ['string array', ['text']], ['string', 'text'], ['empty string', ''], ['number', 42], ['boolean', true],
        ['empty object', {}], ['text number', { text: 42 }], ['text null', { text: null }], ['text boolean', { text: true }],
        ['text array', { text: ['X'] }], ['text object', { text: { x: 'Y' } }],
        ['blank without text', { blank: true }], ['blank with number text', { blank: true, text: 42 }],
        ['empty without text', { empty: true }], ['empty with null text', { empty: true, text: null }],
        ['ok false', { ok: false, text: 'X' }], ['ok string', { ok: 'true', text: 'X' }], ['ok number', { ok: 1, text: 'X' }], ['ok null', { ok: null, text: 'X' }],
        ['blank string flag', { text: 'X', blank: 'yes' }], ['blank number flag', { text: 'X', blank: 1 }], ['blank null flag', { text: 'X', blank: null }],
        ['empty string flag', { text: 'X', empty: 'yes' }], ['empty number flag', { text: 'X', empty: 0 }],
        ['confidence true', { text: 'X', confidence: true }], ['confidence false', { text: 'X', confidence: false }],
        ['confidence array', { text: 'X', confidence: [] }], ['confidence object', { text: 'X', confidence: {} }],
        ['confidence text', { text: 'X', confidence: 'abc' }], ['confidence Infinity string', { text: 'X', confidence: 'Infinity' }],
        ['confidence Infinity', { text: 'X', confidence: Infinity }], ['confidence NaN', { text: 'X', confidence: NaN }],
        ['answer confidence true', { text: 'X', answer: { confidence: true } }], ['answer confidence array', { text: 'X', answer: { confidence: [] } }],
        ['answer confidence object', { text: 'X', answer: { confidence: {} } }], ['answer confidence text', { text: 'X', answer: { confidence: 'abc' } }],
        ['answer confidence Infinity', { text: 'X', answer: { confidence: Infinity } }], ['answer non-object', { text: 'X', answer: 'bad' }],
    ];
    for (const [name, body] of malformedBodies) {
        assert.strictEqual(O.parseOcrResponse(body), null, `malformed response (${name}) is a failure, not blank`);
    }

    // Local OCR request: fixed Vision /api/v1/ping handshake then /api/v1/ocr path, data-URL frame only,
    // retain:false (non-retaining), no fallback, no auth/cookie, valid lang only, and no caller-chosen URL.
    let seen = null;
    const fetchCalls = [];
    let nowMs = 1000;
    const ocr = O.createOnscreenOcr({
        visionUrl: 'http://127.0.0.1:5130/',
        now: () => nowMs,
        fetchImpl: async (url, opts) => {
            fetchCalls.push({ url, opts });
            if (String(url).endsWith('/api/v1/ping')) return pingOk();
            seen = { url, opts };
            return { ok: true, status: 201, json: async () => ({ text: 'YOU DIED\nScore 12', answer: { confidence: 88, engine: 'local' }, model: 'tesseract' }) };
        },
    });
    assert.strictEqual(ocr.enabled(), true);
    const out = await ocr.readFrame(frame);
    assert.strictEqual(fetchCalls.length, 2, 'ping handshake then OCR');
    const [pingCall, ocrCall] = fetchCalls;
    assert.strictEqual(pingCall.url, 'http://127.0.0.1:5130/api/v1/ping');
    assert.strictEqual(pingCall.opts.method, 'GET');
    assert.deepStrictEqual(Object.keys(pingCall.opts.headers), ['Accept']);
    assert.strictEqual(pingCall.opts.headers.Accept, 'application/json');
    assert.strictEqual(pingCall.opts.headers.Authorization, undefined);
    assert.strictEqual(pingCall.opts.headers.Cookie, undefined);
    assert.strictEqual(pingCall.opts.body, undefined);
    assert.ok(pingCall.opts.signal && typeof pingCall.opts.signal.aborted === 'boolean');
    assert.strictEqual(seen.url, 'http://127.0.0.1:5130/api/v1/ocr');
    assert.strictEqual(ocrCall.url, seen.url);
    assert.strictEqual(ocrCall.opts.method, 'POST');
    const sentBody = JSON.parse(ocrCall.opts.body);
    assert.deepStrictEqual(sentBody, { image: frame, retain: false });
    assert.strictEqual(Object.prototype.hasOwnProperty.call(sentBody, 'fallback'), false, 'no AI fallback flag is sent');
    assert.strictEqual(sentBody.retain, false, 'the OCR read is non-retaining');
    assert.deepStrictEqual(Object.keys(ocrCall.opts.headers).sort(), ['Accept', 'Content-Type']);
    assert.strictEqual(ocrCall.opts.headers.Authorization, undefined);
    assert.strictEqual(ocrCall.opts.headers.Cookie, undefined);
    assert.ok(ocrCall.opts.signal && typeof ocrCall.opts.signal.aborted === 'boolean');
    assert.deepStrictEqual(out.lines, ['YOU DIED', 'Score 12']);
    assert.strictEqual(out.confidence, 88);
    assert.strictEqual(out.blank, false);

    // Frames that are not image data URLs are refused locally (never fetched): no arbitrary URL can reach Vision.
    for (const bad of ['https://example.com/x.jpg', 'file:///etc/passwd', 'data:text/html;base64,AAAA', '', null]) {
        assert.strictEqual(await ocr.readFrame(bad), null);
    }
    assert.strictEqual(fetchCalls.length, 2, 'bad frames caused no request');
    assert.strictEqual(await ocr.readFrame(`data:image/jpeg;base64,${'A'.repeat(O.OCR_MAX_IMAGE_DATA + 1)}`), null, 'oversized frame is refused');
    assert.strictEqual(fetchCalls.length, 2, 'oversized frames caused no request');

    // A valid lang is sent with retain:false; an invalid lang is omitted and retain:false stays.
    await ocr.readFrame('data:image/png;base64,BBBB', { lang: 'eng+deu' });
    assert.deepStrictEqual(JSON.parse(seen.opts.body), { image: 'data:image/png;base64,BBBB', retain: false, lang: 'eng+deu' });
    await ocr.readFrame('data:image/png;base64,CCCC', { lang: 'not valid!' });
    assert.deepStrictEqual(JSON.parse(seen.opts.body), { image: 'data:image/png;base64,CCCC', retain: false });
    assert.strictEqual(fetchCalls.length, 4);
    assert.strictEqual(fetchCalls.filter((c) => c.url.endsWith('/api/v1/ping')).length, 1, 'verified capability is cached within TTL');

    // Capability cache: multiple frames within TTL probe once; after expiry the ping is re-run before OCR.
    const cacheCalls = [];
    let cacheClock = 10000;
    const cachedOcr = O.createOnscreenOcr({
        visionUrl: 'http://127.0.0.1:5130',
        now: () => cacheClock,
        pingTtlMs: 1000,
        fetchImpl: async (url) => {
            cacheCalls.push(url);
            if (String(url).endsWith('/api/v1/ping')) return pingOk();
            return okOcrJson({ text: 'A' });
        },
    });
    await cachedOcr.readFrame(frame);
    cacheClock = 10999;
    await cachedOcr.readFrame(frame);
    assert.strictEqual(cacheCalls.filter((u) => u.endsWith('/api/v1/ping')).length, 1, 'no second ping within bounded TTL');
    assert.strictEqual(cacheCalls.filter((u) => u.endsWith('/api/v1/ocr')).length, 2);
    cacheClock = 11000;
    await cachedOcr.readFrame(frame);
    assert.strictEqual(cacheCalls.filter((u) => u.endsWith('/api/v1/ping')).length, 2, 'expired capability is re-probed');
    assert.strictEqual(cacheCalls.filter((u) => u.endsWith('/api/v1/ocr')).length, 3);

    // Old Vision / failed ping / malformed capability replies: unsupported answers null, fetches ONLY the ping,
    // sends no retain:false OCR request and no frame, and failures are not cached.
    const capabilityFailures = [
        ['old Vision missing capability', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, service: 'vision' }) })],
        ['missing capabilities', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, service: 'vision', capabilities: {} }) })],
        ['capability false', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capabilities: { non_retaining_ocr: false } }) })],
        ['capability string true', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capabilities: { non_retaining_ocr: 'true' } }) })],
        ['capability number 1', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capabilities: { non_retaining_ocr: 1 } }) })],
        ['capability number 0', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capabilities: { non_retaining_ocr: 0 } }) })],
        ['capability null', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capabilities: { non_retaining_ocr: null } }) })],
        ['capabilities null', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capabilities: null }) })],
        ['capabilities array', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capabilities: [] }) })],
        ['ok false', async () => ({ ok: true, status: 200, json: async () => ({ ok: false, capabilities: { non_retaining_ocr: true } }) })],
        ['ok string true', async () => ({ ok: true, status: 200, json: async () => ({ ok: 'true', capabilities: { non_retaining_ocr: true } }) })],
        ['body array', async () => ({ ok: true, status: 200, json: async () => [] })],
        ['body string', async () => ({ ok: true, status: 200, json: async () => 'ok' })],
        ['body number', async () => ({ ok: true, status: 200, json: async () => 1 })],
        ['body null', async () => ({ ok: true, status: 200, json: async () => null })],
        ['json throws', async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } })],
        ['missing json function', async () => ({ ok: true, status: 200 })],
        ['http 404', async () => ({ ok: false, status: 404, json: async () => ({ ok: false, error: 'not_found' }) })],
        ['http 500', async () => ({ ok: false, status: 500, json: async () => ({ ok: false }) })],
        ['http 503', async () => ({ ok: false, status: 503, json: async () => ({ ok: false }) })],
        ['network error', async () => { throw new Error('down'); }],
        ['timeout error', async () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; }],
    ];
    for (const [name, pingResponse] of capabilityFailures) {
        const calls = [];
        const reader = O.createOnscreenOcr({
            visionUrl: 'http://127.0.0.1:5130',
            now: () => 1,
            fetchImpl: async (url, opts) => {
                calls.push({ url, opts });
                if (String(url).endsWith('/api/v1/ping')) return await pingResponse();
                return okOcrJson({ text: 'MUST NOT BE REACHED' });
            },
            log: { warn() {} },
        });
        const result = await reader.readFrame(frame);
        assert.strictEqual(result, null, `${name}: unsupported capability is null failure`);
        assert.strictEqual(calls.length, 1, `${name}: only the ping request is made`);
        assert.ok(calls[0].url.endsWith('/api/v1/ping'), `${name}: ping URL`);
        assert.strictEqual(calls[0].opts.method, 'GET');
        assert.ok(!String(calls[0].opts.body || '').includes('retain'), `${name}: no retain:false OCR request`);
        assert.ok(!calls.some((c) => c.url.endsWith('/api/v1/ocr')), `${name}: zero OCR POSTs`);
    }
    let pingAttempt = 1;
    const retryCalls = [];
    const retryReader = O.createOnscreenOcr({
        visionUrl: 'http://127.0.0.1:5130',
        now: () => 1,
        fetchImpl: async (url) => {
            retryCalls.push(url);
            if (String(url).endsWith('/api/v1/ping')) {
                if (pingAttempt === 1) return { ok: true, status: 200, json: async () => ({ ok: true, service: 'vision' }) };
                return pingOk();
            }
            return okOcrJson({ text: 'OK' });
        },
    });
    assert.strictEqual(await retryReader.readFrame(frame), null);
    pingAttempt = 2;
    const retried = await retryReader.readFrame(frame);
    assert.deepStrictEqual(retried.lines, ['OK'], 'a failed capability probe is not cached as a success');
    assert.deepStrictEqual(retryCalls.map((u) => u.split('/').pop()), ['ping', 'ping', 'ocr']);

    // Blank/failure matrix at the reader: a 201 blank/empty or legacy 502 exact blank detail is confirmed blank;
    // real OCR failures, missing engines, network errors and bad/malformed JSON answer null and never throw.
    const failOcr = (impl) => O.createOnscreenOcr({ visionUrl: 'http://127.0.0.1:5130', fetchImpl: withPing(impl), now: () => 1, log: { warn() {} } });
    const okBlank = await failOcr(async () => ({ ok: true, status: 201, json: async () => ({ text: '', blank: true, empty: true, answer: { engine: 'local', model: 'tesseract', confidence: 0, words: [] }, model: 'tesseract' }) })).readFrame(frame);
    assert.deepStrictEqual([okBlank.blank, okBlank.lines, okBlank.skipped], [true, [], false]);
    const okEmpty = await failOcr(async () => ({ ok: true, status: 201, json: async () => ({ text: '  \n ', answer: { confidence: 0 } }) })).readFrame(frame);
    assert.deepStrictEqual([okEmpty.blank, okEmpty.lines, okEmpty.skipped], [true, [], false]);
    const legacyBlank = await failOcr(async () => ({ ok: false, status: 502, json: async () => ({ code: 'vision.ocr_failed', detail: 'no local OCR text was found' }) })).readFrame(frame);
    assert.deepStrictEqual([legacyBlank.blank, legacyBlank.lines, legacyBlank.skipped], [true, [], false]);
    const legacyBlankCase = await failOcr(async () => ({ ok: false, status: 502, json: async () => ({ code: 'vision.ocr_failed', detail: 'No local OCR text was found.' }) })).readFrame(frame);
    assert.strictEqual(legacyBlankCase.blank, true);
    assert.strictEqual(await failOcr(async () => ({ ok: false, status: 502, json: async () => ({ code: 'vision.ocr_failed', detail: 'the local OCR engine could not read that image' }) })).readFrame(frame), null);
    assert.strictEqual(await failOcr(async () => ({ ok: false, status: 502, json: async () => ({ code: 'vision.ocr_timeout', detail: 'the local OCR engine ran past its time limit' }) })).readFrame(frame), null);
    assert.strictEqual(await failOcr(async () => ({ ok: false, status: 503, json: async () => ({ code: 'vision.ocr_unavailable', detail: 'the local OCR engine (tesseract) is not installed on this host' }) })).readFrame(frame), null);
    assert.strictEqual(await failOcr(async () => { throw new Error('down'); }).readFrame(frame), null);
    assert.strictEqual(await failOcr(async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } })).readFrame(frame), null);
    assert.strictEqual(await failOcr(async () => ({ ok: true, status: 200 })).readFrame(frame), null, '2xx with no json function is a failure');
    assert.strictEqual(await failOcr(async () => ({ ok: false, status: 502, json: async () => { throw new Error('bad error json'); } })).readFrame(frame), null);
    const skippedFrame = await failOcr(async () => ({ ok: true, status: 201, json: async () => ({ text: 'X', answer: { confidence: 5 } }) })).readFrame(frame);
    assert.deepStrictEqual([skippedFrame.skipped, skippedFrame.blank], [true, false]);
    const badBase = O.createOnscreenOcr({ visionUrl: 'ftp://127.0.0.1/x', fetchImpl: async () => { throw new Error('must not fetch'); } });
    assert.strictEqual(badBase.enabled(), false);
    assert.strictEqual(await badBase.readFrame(frame), null);
    assert.strictEqual(await badBase.supportsNonRetaining(), false);

    // Malformed 2xx replies at the reader: every one is a null failure, never a confirmed blank.
    const malformed2xx = [
        ['200 null', 200, null], ['201 array', 201, []], ['200 string', 200, 'ok'], ['200 empty string', 200, ''], ['200 number', 200, 42], ['200 boolean', 200, true],
        ['200 empty object', 200, {}], ['200 text number', 200, { text: 42 }], ['200 text null', 200, { text: null }],
        ['201 blank non-boolean', 201, { text: '', blank: 'yes' }], ['200 empty non-boolean', 200, { text: '', empty: 1 }],
        ['200 ok false', 200, { ok: false, text: 'X' }], ['200 ok string', 200, { ok: 'true', text: 'X' }],
        ['200 confidence boolean', 200, { text: 'X', confidence: true }], ['200 confidence array', 200, { text: 'X', confidence: [] }],
        ['200 confidence Infinity', 200, { text: 'X', confidence: Infinity }], ['200 confidence NaN', 200, { text: 'X', confidence: NaN }],
        ['200 confidence bad string', 200, { text: 'X', confidence: 'high' }],
    ];
    for (const [name, status, body] of malformed2xx) {
        const result = await failOcr(async () => ({ ok: true, status, json: async () => body })).readFrame(frame);
        assert.strictEqual(result, null, `malformed 2xx (${name}) is a failure, not blank`);
    }
    for (const status of [200, 201]) {
        assert.strictEqual(await failOcr(async () => ({ ok: true, status, json: async () => { throw new Error('bad json'); } })).readFrame(frame), null, `${status} bad JSON`);
        assert.strictEqual(await failOcr(async () => ({ ok: true, status, json: async () => undefined })).readFrame(frame), null, `${status} undefined JSON`);
    }

    // Stream eligibility: only a live, opted-in stream with verified public visibility and fresh-capture policy
    // may be captured/read. Every refusal makes zero capture and zero OCR calls.
    assert.strictEqual(typeof O.isEligibleStream, 'function');
    const ineligible = [
        ['null', null],
        ['non-object', 'stream'],
        ['array', []],
        ['missing id', { is_live: true, ai_viewers_enabled: true, visibility: 'public', vision_policy: 'when_addressed' }],
        ['missing opt-in', { id: 1, is_live: true, is_public: true, vision_policy: 'when_addressed' }],
        ['not live', live(1, { is_live: false })],
        ['ended', live(1, { ended_at: '2026-12-20T00:00:00Z' })],
        ['not opted in', live(1, { ai_viewers_enabled: false, ai_viewers_opted_in: false, channel_ai_enabled: false })],
        ['vision_policy off', live(1, { vision_policy: 'off' })],
        ['vision_policy thumbnail', live(1, { vision_policy: 'thumbnail' })],
        ['vision_policy unknown', live(1, { vision_policy: 'unknown' })],
        ['vision_policy empty', live(1, { vision_policy: '' })],
        ['vision_policy null', live(1, { vision_policy: null })],
        ['vision_policy number', live(1, { vision_policy: 1 })],
        ['vision_policy missing', live(1, { vision_policy: undefined })],
        ['legacy vision_enabled false', live(1, { vision_policy: undefined, vision_enabled: false })],
        ['legacy vision_enabled 0', live(1, { vision_policy: undefined, vision_enabled: 0 })],
        ['legacy vision_enabled weird', live(1, { vision_policy: undefined, vision_enabled: 'yes' })],
        ['is_private true', live(1, { is_private: true })],
        ['is_private 1', live(1, { is_private: 1 })],
        ['is_private "1"', live(1, { is_private: '1' })],
        ['is_private "true"', live(1, { is_private: 'true' })],
        ['is_private weird string', live(1, { is_private: 'yes' })],
        ['is_private empty', live(1, { is_private: '' })],
        ['is_private null', live(1, { is_private: null })],
        ['is_public false', live(1, { is_public: false })],
        ['is_public 0', live(1, { is_public: 0 })],
        ['is_public "0"', live(1, { is_public: '0' })],
        ['is_public "false"', live(1, { is_public: 'false' })],
        ['is_public 1 weird', live(1, { is_public: 1 })],
        ['is_public "true" weird', live(1, { is_public: 'true' })],
        ['is_public null', live(1, { is_public: null })],
        ['visibility private', live(1, { visibility: 'private' })],
        ['visibility unlisted', live(1, { visibility: 'unlisted' })],
        ['visibility unknown', live(1, { visibility: 'unknown' })],
        ['visibility empty', live(1, { visibility: '' })],
        ['visibility uppercase PUBLIC', live(1, { visibility: 'PUBLIC' })],
        ['visibility null', live(1, { visibility: null })],
        ['visibility number', live(1, { visibility: 1 })],
        ['privacy private', live(1, { privacy: 'private' })],
        ['privacy unlisted', live(1, { privacy: 'unlisted' })],
        ['privacy unknown', live(1, { privacy: 'unknown' })],
        ['privacy empty', live(1, { privacy: '' })],
        ['ordinary visibility private', ordinary(1, { visibility: 'private' })],
        ['ordinary is_private true', ordinary(1, { is_private: true })],
        ['ordinary is_public false', ordinary(1, { is_public: false })],
        ['agent visibility private', { id: 1, is_live: true, ai_viewers_enabled: true, managed_kind: 'agent', agent_visibility: 'private', vision_policy: 'when_addressed' }],
        ['agent visibility unlisted', { id: 1, is_live: true, ai_viewers_enabled: true, managed_kind: 'agent', agent_visibility: 'unlisted', vision_policy: 'when_addressed' }],
        ['agent visibility unknown', { id: 1, is_live: true, ai_viewers_enabled: true, managed_kind: 'agent', agent_visibility: 'unknown', vision_policy: 'when_addressed' }],
        ['agent missing visibility', { id: 1, is_live: true, ai_viewers_enabled: true, managed_kind: 'agent', vision_policy: 'when_addressed' }],
        ['managed_kind unknown with public flag', live(1, { managed_kind: 'unknown' })],
        ['managed_kind empty', live(1, { managed_kind: '' })],
        ['managed_kind null', live(1, { managed_kind: null })],
        ['missing visibility proof', { id: 1, is_live: true, ai_viewers_enabled: true, vision_policy: 'when_addressed' }],
        ['missing visibility and policy', { id: 1, is_live: true, ai_viewers_enabled: true }],
        ['contradiction visibility public privacy private', live(1, { visibility: 'public', privacy: 'private' })],
        ['contradiction visibility public is_private true', live(1, { visibility: 'public', is_private: true })],
        ['contradiction visibility public is_public false', live(1, { visibility: 'public', is_public: false })],
        ['contradiction agent public visibility private', { id: 1, is_live: true, ai_viewers_enabled: true, managed_kind: 'agent', agent_visibility: 'public', visibility: 'private', vision_policy: 'when_addressed' }],
    ];
    let guardCaptures = 0;
    let guardReads = 0;
    const guarded = O.createOnscreenTracker({
        ocr: { readFrame: async () => { guardReads += 1; return okResult(['A']); } },
        captureFrame: async () => { guardCaptures += 1; return frame; },
        log: { warn() {} },
    });
    for (const [name, candidate] of ineligible) {
        assert.strictEqual(O.isEligibleStream(candidate), false, `${name} is refused`);
        assert.strictEqual(await guarded.sample(candidate), null, `${name} sample is quiet`);
    }
    assert.strictEqual(guardCaptures, 0, 'ineligible streams cause zero captures');
    assert.strictEqual(guardReads, 0, 'ineligible streams cause zero OCR calls');
    assert.strictEqual(guarded.size(), 0);
    const eligibleCases = [
        ['default public + when_addressed', live(1)],
        ['periodic policy', live(2, { vision_policy: 'periodic' })],
        ['visibility public', { id: 3, is_live: true, ai_viewers_enabled: true, visibility: 'public', vision_policy: 'when_addressed' }],
        ['privacy public', { id: 4, is_live: true, ai_viewers_enabled: true, privacy: 'public', vision_policy: 'when_addressed' }],
        ['is_public true is_private false', live(5, { is_private: false })],
        ['ordinary managed_kind normal without visibility', ordinary(6)],
        ['agent managed_kind agent agent_visibility public', { id: 7, is_live: true, ai_viewers_enabled: true, managed_kind: 'agent', agent_visibility: 'public', vision_policy: 'periodic' }],
        ['agent managed_kind agent visibility public', { id: 8, is_live: true, ai_viewers_enabled: true, managed_kind: 'agent', visibility: 'public', vision_policy: 'when_addressed' }],
        ['is_live 1', live(9, { is_live: 1 })],
        ['ai_viewers_enabled 1', live(10, { ai_viewers_enabled: 1 })],
        ['ai_viewers_enabled "1"', live(11, { ai_viewers_enabled: '1' })],
        ['ai_viewers_opted_in true', live(12, { ai_viewers_enabled: undefined, ai_viewers_opted_in: true })],
        ['channel_ai_enabled true', live(13, { ai_viewers_enabled: undefined, channel_ai_enabled: true })],
        ['legacy vision_enabled true', { id: 14, is_live: true, ai_viewers_enabled: true, is_public: true, vision_enabled: true }],
        ['legacy vision_enabled 1', { id: 15, is_live: true, ai_viewers_enabled: true, is_public: true, vision_enabled: 1 }],
        ['legacy vision_enabled "1"', { id: 16, is_live: true, ai_viewers_enabled: true, is_public: true, vision_enabled: '1' }],
        ['legacy vision_enabled "true"', { id: 17, is_live: true, ai_viewers_enabled: true, is_public: true, vision_enabled: 'true' }],
        ['visibility public only', { id: 18, is_live: true, ai_viewers_enabled: true, visibility: 'public', vision_policy: 'when_addressed' }],
        ['privacy public only', { id: 19, is_live: true, ai_viewers_enabled: true, privacy: 'public', vision_policy: 'when_addressed' }],
    ];
    for (const [name, candidate] of eligibleCases) assert.strictEqual(O.isEligibleStream(candidate), true, `${name} is eligible`);
    let eligibleCaptures = 0;
    let eligibleReads = 0;
    const allowed = O.createOnscreenTracker({
        ocr: { readFrame: async () => { eligibleReads += 1; return okResult(['GO']); } },
        captureFrame: async () => { eligibleCaptures += 1; return frame; },
        now: () => 1,
    });
    assert.deepStrictEqual((await allowed.sample(live(2))).ocr, ['GO'], 'an eligible public stream is captured and read');
    assert.deepStrictEqual([eligibleCaptures, eligibleReads], [1, 1]);
    const ordinaryTracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => okResult(['ORD']) },
        captureFrame: async () => frame,
        now: () => 1,
    });
    assert.deepStrictEqual((await ordinaryTracker.sample(ordinary(3))).ocr, ['ORD'], 'ordinary public stream managed_kind normal runs');

    // Policy off/thumbnail/missing/unknown reject before capture/OCR even when policy comes from the owner
    // settings loader; allowed settings policy and legacy vision_enabled true work.
    for (const policy of ['off', 'thumbnail', 'unknown', '', null, 1]) {
        let policyCaptures = 0;
        let policyReads = 0;
        const policyTracker = O.createOnscreenTracker({
            ocr: { readFrame: async () => { policyReads += 1; return okResult(['NO']); } },
            captureFrame: async () => { policyCaptures += 1; return frame; },
            getSettings: async () => ({ vision_policy: policy }),
            log: { warn() {} },
        });
        const rawStream = { id: 30, is_live: true, ai_viewers_enabled: true, is_public: true, user_id: 7 };
        assert.strictEqual(await policyTracker.sample(rawStream), null, `loaded vision_policy ${String(policy)} is refused`);
        assert.deepStrictEqual([policyCaptures, policyReads], [0, 0], `policy ${String(policy)} rejects before capture/OCR`);
    }
    for (const settings of [null, 'bad', [], {}, { vision_enabled: false }, { vision_enabled: 'yes' }]) {
        let settingsCaps = 0;
        let settingsReads = 0;
        const settingsTracker = O.createOnscreenTracker({
            ocr: { readFrame: async () => { settingsReads += 1; return okResult(['NO']); } },
            captureFrame: async () => { settingsCaps += 1; return frame; },
            getSettings: async () => settings,
            log: { warn() {} },
        });
        assert.strictEqual(await settingsTracker.sample({ id: 31, is_live: true, ai_viewers_enabled: true, is_public: true, user_id: 7 }), null);
        assert.deepStrictEqual([settingsCaps, settingsReads], [0, 0], 'missing/unknown settings policy fails closed before capture/OCR');
    }
    for (const [settings, name] of [[{ vision_policy: 'when_addressed' }, 'when_addressed'], [{ vision_policy: 'periodic' }, 'periodic'], [{ vision_enabled: true }, 'legacy settings vision_enabled true']]) {
        let settingsCaps = 0;
        let settingsReads = 0;
        const settingsTracker = O.createOnscreenTracker({
            ocr: { readFrame: async () => { settingsReads += 1; return okResult(['OK']); } },
            captureFrame: async () => { settingsCaps += 1; return frame; },
            getSettings: async () => settings,
            now: () => 1,
        });
        const ev = await settingsTracker.sample({ id: 32, is_live: true, ai_viewers_enabled: true, is_public: true, user_id: 7 });
        assert.deepStrictEqual(ev && ev.ocr, ['OK'], `${name} owner setting allows fresh capture`);
        assert.deepStrictEqual([settingsCaps, settingsReads], [1, 1]);
    }
    let loaderErrorCaptures = 0;
    let loaderErrorReads = 0;
    const loaderError = O.createOnscreenTracker({
        ocr: { readFrame: async () => { loaderErrorReads += 1; return okResult(['NO']); } },
        captureFrame: async () => { loaderErrorCaptures += 1; return frame; },
        getSettings: async () => { throw new Error('settings down'); },
        log: { warn() {} },
    });
    assert.strictEqual(await loaderError.sample({ id: 33, is_live: true, ai_viewers_enabled: true, is_public: true, user_id: 7 }), null);
    assert.deepStrictEqual([loaderErrorCaptures, loaderErrorReads], [0, 0], 'settings error fails closed before capture/OCR');

    // Production snapshot without visibility/policy is resolved through injectable hooks (default DB/settings
    // paths exist for production); unknown provenance fails closed until the resolver proves it.
    const resolvePhases = [];
    const settingsPhases = [];
    let resolvedCaptures = 0;
    let resolvedReads = 0;
    const resolvedTracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => { resolvedReads += 1; return okResult(['GO']); } },
        captureFrame: async () => { resolvedCaptures += 1; return frame; },
        now: () => 1,
        resolveStream: async (s, ctx) => { resolvePhases.push(ctx.phase); return { managed_kind: 'normal' }; },
        getSettings: async (s, ctx) => { settingsPhases.push(ctx.phase); return { vision_policy: 'periodic' }; },
    });
    const rawStream = { id: 40, is_live: true, ai_viewers_enabled: true, user_id: 7 };
    const resolvedEvent = await resolvedTracker.sample(rawStream);
    assert.deepStrictEqual(resolvedEvent.ocr, ['GO'], 'resolver proves ordinary public stream and settings prove periodic policy');
    assert.deepStrictEqual([resolvedCaptures, resolvedReads], [1, 1]);
    assert.deepStrictEqual(resolvePhases, ['initial', 'post-capture', 'post-ocr']);
    assert.deepStrictEqual(settingsPhases, ['initial', 'post-capture', 'post-ocr']);
    for (const [name, resolver] of [
        ['resolver null', async () => null],
        ['resolver array', async () => []],
        ['resolver string', async () => 'public'],
        ['resolver throws', async () => { throw new Error('db down'); }],
        ['resolver still missing visibility', async () => ({ managed_kind: 'agent' })],
        ['resolver agent unlisted', async () => ({ managed_kind: 'agent', agent_visibility: 'unlisted' })],
        ['resolver unknown visibility', async () => ({ visibility: 'unknown' })],
    ]) {
        let rCaps = 0;
        let rReads = 0;
        const rt = O.createOnscreenTracker({
            ocr: { readFrame: async () => { rReads += 1; return okResult(['NO']); } },
            captureFrame: async () => { rCaps += 1; return frame; },
            resolveStream: resolver,
            getSettings: async () => ({ vision_policy: 'when_addressed' }),
            log: { warn() {} },
        });
        assert.strictEqual(await rt.sample(rawStream), null, `${name} fails closed`);
        assert.deepStrictEqual([rCaps, rReads], [0, 0], `${name} makes zero capture/OCR calls`);
    }
    let unresolvedCaps = 0;
    let unresolvedReads = 0;
    const unresolved = O.createOnscreenTracker({
        ocr: { readFrame: async () => { unresolvedReads += 1; return okResult(['NO']); } },
        captureFrame: async () => { unresolvedCaps += 1; return frame; },
        log: { warn() {} },
    });
    assert.strictEqual(await unresolved.sample(rawStream), null, 'missing unverifiable visibility with no resolver fails closed');
    assert.deepStrictEqual([unresolvedCaps, unresolvedReads], [0, 0], 'unresolved provenance makes zero capture/OCR calls');

    // Policy/public/opt-out changes during a pending capture or OCR are discarded: no event, no state update,
    // no stale result replayed when re-enabled (which starts with a fresh baseline).
    const pendingChanges = [
        ['vision off', { vision_policy: 'off' }],
        ['vision thumbnail', { vision_policy: 'thumbnail' }],
        ['vision policy unknown', { vision_policy: 'unknown' }],
        ['opt-out', { ai_viewers_enabled: false }],
        ['private stream', { visibility: 'private' }],
        ['unlisted stream', { visibility: 'unlisted' }],
        ['unknown visibility', { visibility: 'unknown' }],
        ['unknown provenance', { managed_kind: 'mystery' }],
    ];
    for (const phase of ['capture', 'ocr']) {
        for (const [name, change] of pendingChanges) {
            let currentChange = {};
            let capturesCount = 0;
            let readsCount = 0;
            const capStarted = deferred();
            const capGate = deferred();
            const readStarted = deferred();
            const readGate = deferred();
            let nextResult = okResult(['FRESH']);
            const changing = O.createOnscreenTracker({
                ocr: { readFrame: async () => {
                    readsCount += 1;
                    if (phase === 'ocr' && readsCount === 1) { readStarted.resolve(); return readGate.promise; }
                    return nextResult;
                } },
                captureFrame: async () => {
                    capturesCount += 1;
                    if (phase === 'capture' && capturesCount === 1) { capStarted.resolve(); return capGate.promise; }
                    return frame;
                },
                now: () => 55,
                resolveStream: async () => ({ ...currentChange }),
                log: { warn() {} },
            });
            const pending = changing.sample(live(90));
            if (phase === 'capture') {
                await capStarted.promise;
                currentChange = change;
                capGate.resolve(frame);
                assert.strictEqual(await pending, null, `${name} during capture discarded`);
                assert.strictEqual(readsCount, 0, `${name} during capture skips OCR after loss`);
            } else {
                await readStarted.promise;
                currentChange = change;
                readGate.resolve(okResult(['STALE']));
                assert.strictEqual(await pending, null, `${name} during OCR discarded`);
                assert.strictEqual(readsCount, 1, `${name} during OCR read once then discarded`);
            }
            assert.strictEqual(changing.snapshot(90), null, `${name} during ${phase}: no state`);
            assert.strictEqual(changing.size(), 0, `${name} during ${phase}: no stream entry`);
            assert.strictEqual(capturesCount, 1, `${name} during ${phase}: no extra capture`);
            currentChange = {};
            nextResult = okResult(['FRESH']);
            const reenabled = await changing.sample(live(90));
            assert.ok(reenabled && reenabled.text === 'FRESH' && reenabled.ocr[0] === 'FRESH', `${name} during ${phase}: re-enabled starts fresh baseline`);
            assert.deepStrictEqual(changing.snapshot(90).lines, ['FRESH']);
            assert.strictEqual(await changing.sample(live(90)), null, `${name} during ${phase}: unchanged fresh text stays quiet`);
        }
    }

    // The owner's policy settings loader is re-read during a pending request: off/thumbnail while capture or OCR
    // is pending discards the stale result and skips OCR during capture.
    for (const phase of ['capture', 'ocr']) {
        for (const deniedPolicy of ['off', 'thumbnail']) {
            let policy = 'when_addressed';
            let pCaps = 0;
            let pReads = 0;
            const capStarted = deferred();
            const capGate = deferred();
            const readStarted = deferred();
            const readGate = deferred();
            let firstRead = true;
            const policyChanging = O.createOnscreenTracker({
                ocr: { readFrame: async () => {
                    pReads += 1;
                    if (phase === 'ocr' && firstRead) { firstRead = false; readStarted.resolve(); return readGate.promise; }
                    return okResult(['FRESH']);
                } },
                captureFrame: async () => {
                    pCaps += 1;
                    if (phase === 'capture' && pCaps === 1) { capStarted.resolve(); return capGate.promise; }
                    return frame;
                },
                now: () => 77,
                getSettings: async () => ({ vision_policy: policy }),
                log: { warn() {} },
            });
            const stream = { id: 95, is_live: true, ai_viewers_enabled: true, is_public: true, user_id: 7 };
            const pending = policyChanging.sample(stream);
            if (phase === 'capture') {
                await capStarted.promise;
                policy = deniedPolicy;
                capGate.resolve(frame);
                assert.strictEqual(await pending, null);
                assert.strictEqual(pReads, 0, `settings ${deniedPolicy} during capture skips OCR`);
            } else {
                await readStarted.promise;
                policy = deniedPolicy;
                readGate.resolve(okResult(['STALE']));
                assert.strictEqual(await pending, null);
                assert.strictEqual(pReads, 1);
            }
            assert.strictEqual(policyChanging.snapshot(95), null);
            assert.strictEqual(policyChanging.size(), 0);
            assert.strictEqual(pCaps, 1);
            policy = 'periodic';
            const after = await policyChanging.sample(stream);
            assert.deepStrictEqual(after && after.ocr, ['FRESH'], `settings ${deniedPolicy} during ${phase}: re-enabled fresh baseline`);
            assert.deepStrictEqual(policyChanging.snapshot(95).lines, ['FRESH']);
        }
    }

    // Revalidate/isEligibleNow hook: false or throwing during capture/OCR discards without state/event; allowed
    // snapshots with existing prior state keep it and never replay the stale pending result.
    for (const hookName of ['revalidate', 'isEligibleNow']) {
        for (const mode of ['false', 'throw']) {
            let calls = 0;
            let hReads = 0;
            let hCaps = 0;
            const capStarted = deferred();
            const capGate = deferred();
            const hook = hookName === 'revalidate'
                ? async (s, ctx) => {
                    calls += 1;
                    if (ctx.phase === 'post-capture') { if (mode === 'throw') throw new Error('settings down'); return false; }
                    return true;
                }
                : async (s, ctx) => {
                    calls += 1;
                    if (ctx.phase === 'post-capture') { if (mode === 'throw') throw new Error('settings down'); return false; }
                    return true;
                };
            const ht = O.createOnscreenTracker({
                ocr: { readFrame: async () => { hReads += 1; return okResult(['STALE']); } },
                captureFrame: async () => { hCaps += 1; if (hCaps === 1) { capStarted.resolve(); return capGate.promise; } return frame; },
                [hookName]: hook,
                log: { warn() {} },
            });
            const p = ht.sample(live(96));
            await capStarted.promise;
            capGate.resolve(frame);
            assert.strictEqual(await p, null, `${hookName} ${mode} after capture discards`);
            assert.strictEqual(hReads, 0, `${hookName} ${mode} skips OCR`);
            assert.strictEqual(ht.snapshot(96), null);
            assert.strictEqual(ht.size(), 0);
            assert.ok(calls >= 2, `${hookName} called at initial and post-capture gates`);
        }
    }
    // Prime a prior state ['OLD'] then a pending stale result discarded by revalidation keeps ['OLD'].
    let gatedSeq = 0;
    const seqTracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => (++gatedSeq === 1 ? okResult(['OLD']) : okResult(['STALE2'])) },
        captureFrame: async () => frame,
        now: () => 88,
        revalidate: async (s, ctx) => (ctx.phase === 'post-ocr' && gatedSeq >= 2) ? false : true,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await seqTracker.sample(live(98))).ocr, ['OLD']);
    assert.strictEqual(await seqTracker.sample(live(98)), null, 'pending stale discarded');
    assert.deepStrictEqual(seqTracker.snapshot(98).lines, ['OLD'], 'prior state kept after discarded pending');
    gatedSeq = 2;
    // New sample after re-enable with two lines emits only the genuinely new line, not the stale pending text.
    let finalSeq = 0;
    const finalTracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => {
            finalSeq += 1;
            if (finalSeq === 1) return okResult(['OLD']);
            if (finalSeq === 2) return okResult(['STALE']);
            return okResult(['OLD', 'NEW']);
        } },
        captureFrame: async () => frame,
        now: () => 89,
        revalidate: async (s, ctx) => !(ctx.phase === 'post-ocr' && finalSeq === 2),
        log: { warn() {} },
    });
    assert.deepStrictEqual((await finalTracker.sample(live(99))).ocr, ['OLD']);
    assert.strictEqual(await finalTracker.sample(live(99)), null, 'off during OCR discards stale pending');
    const finalEvent = await finalTracker.sample(live(99));
    assert.deepStrictEqual([finalEvent.text, finalEvent.ocr], ['NEW', ['NEW']], 're-enabled emits only fresh new text, not stale result');
    assert.deepStrictEqual(finalTracker.snapshot(99).lines, ['OLD', 'NEW']);

    // Tracker: only new on-screen text becomes a moment; unchanged, disappeared, low-confidence, failing and
    // overlapping reads do nothing.
    let next = { lines: [], skipped: false, blank: true };
    let captures = 0;
    let tracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => next },
        captureFrame: async () => { captures += 1; return frame; },
        now: () => 1234,
        log: { warn() {} },
    });
    assert.strictEqual(await tracker.sample(live(7)), null, 'empty screen is quiet');
    next = okResult(['YOU DIED', 'Press A']);
    const first = await tracker.sample(live(7));
    assert.deepStrictEqual(first, { source: 'vision', kind: 'ocr', streamId: 7, at: 1234, text: 'YOU DIED Press A', ocr: ['YOU DIED', 'Press A'], visualChange: true });
    assert.deepStrictEqual(tracker.snapshot(7), { lines: ['YOU DIED', 'Press A'], at: 1234 });
    assert.strictEqual(await tracker.sample(live(7)), null, 'the same text does not repeat');
    assert.strictEqual(captures, 3);
    next = okResult(['YOU DIED', 'Press A', 'Continue']);
    const added = await tracker.sample(live(7));
    assert.deepStrictEqual([added.text, added.ocr], ['Continue', ['Continue']], 'only the new line is the moment');
    next = okResult(['YOU DIED', 'Press A']);
    assert.strictEqual(await tracker.sample(live(7)), null, 'text disappearing is not a moment');
    assert.deepStrictEqual(tracker.snapshot(7).lines, ['YOU DIED', 'Press A', 'Continue'], 'a partial subset read keeps the full previous lines');
    next = okResult(['YOU DIED', 'Press A']);
    assert.strictEqual(await tracker.sample(live(7)), null, 'returning to the same text is still the same screen');
    next = { lines: [], skipped: false, blank: true };
    assert.strictEqual(await tracker.sample(live(7)), null, 'confirmed blank is quiet');
    assert.strictEqual(tracker.snapshot(7), null, 'confirmed blank clears the stream lines');
    next = okResult(['YOU DIED']);
    assert.deepStrictEqual((await tracker.sample(live(7))).ocr, ['YOU DIED'], 'text coming back after a confirmed blank screen is new');
    next = { lines: [], skipped: true, blank: false };
    assert.strictEqual(await tracker.sample(live(7)), null, 'low confidence is ignored');
    assert.deepStrictEqual(tracker.snapshot(7).lines, ['YOU DIED'], 'low confidence keeps the last good text');
    next = okResult(['YOU DIED']);
    assert.strictEqual(await tracker.sample(live(7)), null, 'low confidence leaves the same text quiet');
    next = null;
    assert.strictEqual(await tracker.sample(live(7)), null, 'OCR failure is quiet');
    assert.deepStrictEqual(tracker.snapshot(7).lines, ['YOU DIED'], 'OCR failure keeps the last good text');
    next = okResult(['YOU DIED']);
    assert.strictEqual(await tracker.sample(live(7)), null, 'a failure does not make the same text new');
    const failing = O.createOnscreenTracker({
        ocr: { readFrame: async () => { throw new Error('vision down'); } },
        captureFrame: async () => frame,
        log: { warn() {} },
    });
    assert.strictEqual(await failing.sample(live(7)), null, 'OCR throw is quiet');
    assert.strictEqual(await O.createOnscreenTracker({ ocr: { readFrame: async () => okResult(['X']) }, captureFrame: async () => null }).sample(live(7)), null, 'no frame is quiet');
    assert.strictEqual(await O.createOnscreenTracker({ ocr: { readFrame: async () => okResult(['X']) }, captureFrame: async () => { throw new Error('no sfu'); } }).sample(live(7)), null, 'capture failure is quiet');

    // Blank/partial/failure matrix for the tracker: [A] -> confirmed blank -> [A] emits again; [A,B] -> [A] -> [A,B]
    // stays quiet while keeping the full lines; adding C after a partial read emits only C; a previously seen line
    // returning after a non-subset partial drop is not a duplicate; malformed 2xx failures keep state; confirmed
    // blank and forget/clear clear recent memory.
    let current = okResult(['A']);
    const blankMatrix = O.createOnscreenTracker({
        ocr: { readFrame: async () => current },
        captureFrame: async () => frame,
        now: () => 100,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await blankMatrix.sample(live(21))).ocr, ['A']);
    current = { lines: [], skipped: false, blank: true };
    assert.strictEqual(await blankMatrix.sample(live(21)), null, '201/legacy confirmed blank is quiet');
    assert.strictEqual(blankMatrix.snapshot(21), null, 'confirmed blank clears current lines');
    current = okResult(['A']);
    assert.deepStrictEqual((await blankMatrix.sample(live(21))).ocr, ['A'], '[A] -> blank -> [A] emits again');
    current = null;
    assert.strictEqual(await blankMatrix.sample(live(21)), null, 'failure keeps state');
    assert.deepStrictEqual(blankMatrix.snapshot(21).lines, ['A']);
    current = { lines: [], skipped: true, blank: false };
    assert.strictEqual(await blankMatrix.sample(live(21)), null, 'skipped low-confidence keeps state');
    assert.deepStrictEqual(blankMatrix.snapshot(21).lines, ['A']);
    current = okResult(['A']);
    assert.strictEqual(await blankMatrix.sample(live(21)), null, 'repeated [A] after failures stays quiet');

    // Malformed 2xx replies at the tracker keep prior state and never reset it like a blank.
    let malformedResult = okOcrJson({ text: 'GO' });
    const malformedTracker = O.createOnscreenTracker({
        visionUrl: 'http://127.0.0.1:5130',
        fetchImpl: withPing(async () => malformedResult),
        captureFrame: async () => frame,
        now: () => 100,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await malformedTracker.sample(live(22))).ocr, ['GO']);
    for (const body of [null, [], 'ok', 42, {}, { text: 42 }, { text: null }, { blank: 'yes' }, { empty: 1 }, { ok: false, text: 'GO' }, { text: 'GO', confidence: true }]) {
        malformedResult = { ok: true, status: 200, json: async () => body };
        assert.strictEqual(await malformedTracker.sample(live(22)), null, `malformed 2xx ${JSON.stringify(body)} is quiet failure`);
        assert.deepStrictEqual(malformedTracker.snapshot(22).lines, ['GO'], 'malformed 2xx keeps prior state');
    }
    malformedResult = { ok: true, status: 200, json: async () => ({ text: '', blank: true }) };
    assert.strictEqual(await malformedTracker.sample(live(22)), null, 'confirmed blank still clears after malformed 2xx');
    assert.strictEqual(malformedTracker.snapshot(22), null);
    malformedResult = okOcrJson({ text: 'GO' });
    assert.deepStrictEqual((await malformedTracker.sample(live(22))).ocr, ['GO'], 'confirmed blank lets text return');

    current = okResult(['A', 'B']);
    const partial = O.createOnscreenTracker({
        ocr: { readFrame: async () => current },
        captureFrame: async () => frame,
        now: () => 5000,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await partial.sample(live(31))).ocr, ['A', 'B']);
    current = okResult(['A']);
    assert.strictEqual(await partial.sample(live(31)), null, 'partial subset is quiet');
    assert.deepStrictEqual(partial.snapshot(31).lines, ['A', 'B'], 'partial read keeps the full previous lines');
    current = okResult(['A', 'B']);
    assert.strictEqual(await partial.sample(live(31)), null, 'returning the full screen after a partial read stays quiet');
    current = okResult(['A']);
    assert.strictEqual(await partial.sample(live(31)), null, 'repeated partial read is quiet');
    current = okResult(['A', 'B', 'C']);
    const afterPartial = await partial.sample(live(31));
    assert.deepStrictEqual([afterPartial.text, afterPartial.ocr], ['C', ['C']], 'adding C after a partial read emits only C');
    assert.deepStrictEqual(partial.snapshot(31).lines, ['A', 'B', 'C']);

    // Sustained missing-line removal vs transient missing line vs genuine return. Default 2 consecutive reads:
    // [A,B] -> [A] -> [A,B] stays quiet; repeated [A] accepts the removal (updates snapshot [A], no removal event);
    // later [A,B] is a genuine return emitting B once; reverse [A] -> [A,B] emits B once.
    let missing = okResult(['A', 'B']);
    const sustained = O.createOnscreenTracker({
        ocr: { readFrame: async () => missing },
        captureFrame: async () => frame,
        now: () => 200,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await sustained.sample(live(35))).ocr, ['A', 'B']);
    missing = okResult(['A']);
    assert.strictEqual(await sustained.sample(live(35)), null, 'transient missing line is quiet');
    assert.deepStrictEqual(sustained.snapshot(35).lines, ['A', 'B'], 'transient missing line keeps full snapshot');
    missing = okResult(['A', 'B']);
    assert.strictEqual(await sustained.sample(live(35)), null, 'return before sustained threshold is quiet');
    assert.deepStrictEqual(sustained.snapshot(35).lines, ['A', 'B']);
    missing = okResult(['A']);
    assert.strictEqual(await sustained.sample(live(35)), null, 'first sustained miss read is quiet');
    assert.deepStrictEqual(sustained.snapshot(35).lines, ['A', 'B']);
    missing = okResult(['A']);
    assert.strictEqual(await sustained.sample(live(35)), null, 'accepted sustained removal emits no false removal event');
    assert.deepStrictEqual(sustained.snapshot(35).lines, ['A'], 'sustained removal updates snapshot to remaining lines');
    missing = okResult(['A', 'B']);
    const genuineReturn = await sustained.sample(live(35));
    assert.deepStrictEqual([genuineReturn.text, genuineReturn.ocr], ['B', ['B']], 'genuine return after sustained removal emits once');
    assert.deepStrictEqual(sustained.snapshot(35).lines, ['A', 'B']);
    assert.strictEqual(await sustained.sample(live(35)), null, 'unchanged after genuine return is quiet');

    let reverse = okResult(['A']);
    const reversed = O.createOnscreenTracker({
        ocr: { readFrame: async () => reverse },
        captureFrame: async () => frame,
        now: () => 201,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await reversed.sample(live(36))).ocr, ['A']);
    reverse = okResult(['A', 'B']);
    assert.deepStrictEqual((await reversed.sample(live(36))).ocr, ['B'], '[A] -> [A,B] emits B once');
    assert.strictEqual(await reversed.sample(live(36)), null, 'unchanged [A,B] stays quiet');

    // Partial missing line plus a new line: C emits once while B is tracked as transiently missing; sustained
    // [A,C] accepts B's removal; returning B then emits once. Returning B before removal stays quiet.
    let mixed = okResult(['A', 'B']);
    const mixedTracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => mixed },
        captureFrame: async () => frame,
        now: () => 202,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await mixedTracker.sample(live(37))).ocr, ['A', 'B']);
    mixed = okResult(['A', 'C']);
    const mixedC = await mixedTracker.sample(live(37));
    assert.deepStrictEqual([mixedC.text, mixedC.ocr], ['C', ['C']], 'C after partial missing B emits once');
    assert.deepStrictEqual(mixedTracker.snapshot(37).lines, ['A', 'B', 'C'], 'B is tracked as missing alongside new C');
    mixed = okResult(['A', 'C']);
    assert.strictEqual(await mixedTracker.sample(live(37)), null, 'repeated [A,C] accepts B removal quietly');
    assert.deepStrictEqual(mixedTracker.snapshot(37).lines, ['A', 'C']);
    mixed = okResult(['A', 'B']);
    assert.deepStrictEqual((await mixedTracker.sample(live(37))).ocr, ['B'], 'B returns after sustained removal as a new moment');
    mixed = okResult(['A', 'B']);
    assert.strictEqual(await mixedTracker.sample(live(37)), null, 'B return does not repeat');

    let mixedBack = okResult(['A', 'B']);
    const mixedBackTracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => mixedBack },
        captureFrame: async () => frame,
        now: () => 203,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await mixedBackTracker.sample(live(38))).ocr, ['A', 'B']);
    mixedBack = okResult(['A', 'C']);
    assert.deepStrictEqual((await mixedBackTracker.sample(live(38))).ocr, ['C'], 'C emits amid partial B drop');
    mixedBack = okResult(['A', 'B']);
    assert.strictEqual(await mixedBackTracker.sample(live(38)), null, 'B returns before sustained removal and stays quiet');
    mixedBack = okResult(['A', 'B']);
    assert.strictEqual(await mixedBackTracker.sample(live(38)), null, 'repeated [A,B] accepts C removal quietly');
    assert.deepStrictEqual(mixedBackTracker.snapshot(38).lines, ['A', 'B']);
    mixedBack = okResult(['A', 'C']);
    assert.deepStrictEqual((await mixedBackTracker.sample(live(38))).ocr, ['C'], 'C genuine return after sustained removal emits once');

    // Multiple missing lines.
    let multi = okResult(['A', 'B', 'C']);
    const multiTracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => multi },
        captureFrame: async () => frame,
        now: () => 204,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await multiTracker.sample(live(39))).ocr, ['A', 'B', 'C']);
    multi = okResult(['A']);
    assert.strictEqual(await multiTracker.sample(live(39)), null, 'transient multiple missing lines quiet');
    assert.deepStrictEqual(multiTracker.snapshot(39).lines, ['A', 'B', 'C']);
    multi = okResult(['A']);
    assert.strictEqual(await multiTracker.sample(live(39)), null, 'sustained multiple missing removal quiet');
    assert.deepStrictEqual(multiTracker.snapshot(39).lines, ['A']);
    multi = okResult(['A', 'B', 'C']);
    const multiReturn = await multiTracker.sample(live(39));
    assert.deepStrictEqual([multiReturn.text, multiReturn.ocr], ['B C', ['B', 'C']], 'multiple removed lines return as one new moment');
    assert.strictEqual(await multiTracker.sample(live(39)), null, 'multiple return does not repeat');

    // Sustained misses is configurable: 3 keeps two misses transient, 1 accepts removal after a single miss.
    for (const [threshold, expectedAfterFirst, expectedAfterSecond, expectedAfterThird] of [
        [3, ['A', 'B'], ['A', 'B'], ['A']],
        [1, ['A'], ['A'], ['A']],
    ]) {
        let linesNow = okResult(['A', 'B']);
        const thresholdTracker = O.createOnscreenTracker({
            ocr: { readFrame: async () => linesNow },
            captureFrame: async () => frame,
            now: () => 205,
            sustainedMisses: threshold,
            log: { warn() {} },
        });
        await thresholdTracker.sample(live(40));
        linesNow = okResult(['A']);
        assert.strictEqual(await thresholdTracker.sample(live(40)), null, `sustainedMisses ${threshold}: miss 1 quiet`);
        assert.deepStrictEqual(thresholdTracker.snapshot(40).lines, expectedAfterFirst);
        linesNow = okResult(['A']);
        assert.strictEqual(await thresholdTracker.sample(live(40)), null, `sustainedMisses ${threshold}: miss 2 quiet`);
        assert.deepStrictEqual(thresholdTracker.snapshot(40).lines, expectedAfterSecond);
        linesNow = okResult(['A']);
        assert.strictEqual(await thresholdTracker.sample(live(40)), null, `sustainedMisses ${threshold}: miss 3 quiet`);
        assert.deepStrictEqual(thresholdTracker.snapshot(40).lines, expectedAfterThird);
        linesNow = okResult(['A', 'B']);
        const ret = await thresholdTracker.sample(live(40));
        assert.deepStrictEqual(ret && ret.ocr, ['B'], `sustainedMisses ${threshold}: B returns after accepted removal`);
    }

    let seenLine = okResult(['A', 'B']);
    const recent = O.createOnscreenTracker({
        ocr: { readFrame: async () => seenLine },
        captureFrame: async () => frame,
        now: () => 100,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await recent.sample(live(32))).ocr, ['A', 'B']);
    seenLine = okResult(['A', 'C']);
    assert.deepStrictEqual((await recent.sample(live(32))).ocr, ['C'], 'C is new');
    seenLine = okResult(['A', 'B']);
    assert.strictEqual(await recent.sample(live(32)), null, 'returning previously seen B after a partial drop is not a duplicate');
    seenLine = { lines: [], skipped: false, blank: true };
    assert.strictEqual(await recent.sample(live(32)), null, 'confirmed blank clears state and recent memory');
    assert.strictEqual(recent.snapshot(32), null);
    seenLine = okResult(['B']);
    assert.deepStrictEqual((await recent.sample(live(32))).ocr, ['B'], 'confirmed blank cleared recent seen memory');

    let forgottenLine = okResult(['A', 'B']);
    const forgotten = O.createOnscreenTracker({
        ocr: { readFrame: async () => forgottenLine },
        captureFrame: async () => frame,
        now: () => 100,
        log: { warn() {} },
    });
    await forgotten.sample(live(33));
    forgottenLine = okResult(['A', 'C']);
    await forgotten.sample(live(33));
    forgottenLine = okResult(['B']);
    assert.strictEqual(await forgotten.sample(live(33)), null);
    forgotten.forget(33);
    assert.deepStrictEqual((await forgotten.sample(live(33))).ocr, ['B'], 'forget clears state and recent seen memory');

    let clearedLine = okResult(['A', 'B']);
    const clearedTracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => clearedLine },
        captureFrame: async () => frame,
        now: () => 100,
        log: { warn() {} },
    });
    await clearedTracker.sample(live(34));
    clearedLine = okResult(['A', 'C']);
    await clearedTracker.sample(live(34));
    clearedLine = okResult(['B']);
    assert.strictEqual(await clearedTracker.sample(live(34)), null);
    clearedTracker.clear();
    assert.deepStrictEqual((await clearedTracker.sample(live(34))).ocr, ['B'], 'clear clears state and recent seen memory');

    // Non-retaining Vision handshake before capture: old Vision (missing/unsupported capability) gets only the
    // ping request, zero capture calls, zero OCR POSTs, and no frame is uploaded; supported Vision captures once,
    // pings once within TTL, sends OCR, and re-probes after TTL expiry before capture/OCR.
    for (const [name, pingReply] of [
        ['old Vision ping missing capability', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, service: 'vision' }) })],
        ['capability false', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capabilities: { non_retaining_ocr: false } }) })],
        ['capability string true', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, capabilities: { non_retaining_ocr: 'true' } }) })],
        ['ping network error', async () => { throw new Error('offline'); }],
    ]) {
        let oldCaps = 0;
        const oldCalls = [];
        const oldTracker = O.createOnscreenTracker({
            visionUrl: 'http://127.0.0.1:5130',
            fetchImpl: async (url, opts) => { oldCalls.push({ url, opts }); return await pingReply(); },
            captureFrame: async () => { oldCaps += 1; return frame; },
            now: () => 1,
            log: { warn() {} },
        });
        assert.strictEqual(await oldTracker.sample(live(60)), null, `${name}: tracker sample is quiet`);
        assert.strictEqual(oldCaps, 0, `${name}: old Vision never gets a captured frame`);
        assert.deepStrictEqual(oldCalls.map((c) => c.url), ['http://127.0.0.1:5130/api/v1/ping'], `${name}: only ping request`);
        assert.ok(!String(oldCalls[0].opts.body || '').includes('retain'), `${name}: no retain:false OCR request`);
        assert.ok(!oldCalls.some((c) => c.url.endsWith('/api/v1/ocr')), `${name}: zero OCR POSTs`);
    }
    const supportCalls = [];
    let supportClock = 5000;
    let supportCaptures = 0;
    const supportReader = O.createOnscreenOcr({
        visionUrl: 'http://127.0.0.1:5130',
        now: () => supportClock,
        pingTtlMs: 1000,
        fetchImpl: async (url) => {
            supportCalls.push(url);
            if (String(url).endsWith('/api/v1/ping')) return pingOk();
            return okOcrJson({ text: 'GO' });
        },
    });
    const supportTracker = O.createOnscreenTracker({
        ocr: supportReader,
        captureFrame: async () => { supportCaptures += 1; return frame; },
        now: () => supportClock,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await supportTracker.sample(live(61))).ocr, ['GO']);
    assert.strictEqual(supportCaptures, 1);
    assert.deepStrictEqual(supportCalls.map((u) => u.split('/').pop()), ['ping', 'ocr'], 'handshake then OCR');
    assert.strictEqual(await supportTracker.sample(live(61)), null, 'unchanged second sample');
    assert.strictEqual(supportCaptures, 2);
    assert.deepStrictEqual(supportCalls.map((u) => u.split('/').pop()), ['ping', 'ocr', 'ocr'], 'cached capability avoids ping each frame');
    supportClock = 6001;
    assert.strictEqual(await supportTracker.sample(live(61)), null, 'unchanged after TTL');
    assert.strictEqual(supportCaptures, 3);
    assert.deepStrictEqual(supportCalls.map((u) => u.split('/').pop()), ['ping', 'ocr', 'ocr', 'ping', 'ocr'], 'expired capability re-probes before next capture/OCR');

    // One sample in flight per stream: a second call answers null and the capture runs once.
    let resolveRead = null;
    let captureCount = 0;
    const pending = O.createOnscreenTracker({
        ocr: { readFrame: () => new Promise((resolve) => { resolveRead = resolve; }) },
        captureFrame: async () => { captureCount += 1; return frame; },
        now: () => 9,
    });
    const p1 = pending.sample(live(4));
    const p2 = pending.sample(live(4));
    assert.strictEqual(await p2, null);
    await tick();
    resolveRead(okResult(['GO']));
    assert.strictEqual((await p1).text, 'GO');
    assert.strictEqual(captureCount, 1, 'overlapping samples share no second capture');

    // Pending discard: forget during capture skips OCR and leaves no state/event.
    const capGate = deferred();
    let forgottenReads = 0;
    const forgetCapture = O.createOnscreenTracker({
        ocr: { readFrame: async () => { forgottenReads += 1; return okResult(['A']); } },
        captureFrame: () => capGate.promise,
        now: () => 10,
    });
    const fp = forgetCapture.sample(live(41));
    forgetCapture.forget(41);
    capGate.resolve(frame);
    assert.strictEqual(await fp, null, 'forget during capture drops the pending sample');
    assert.strictEqual(forgottenReads, 0, 'forget during capture skips OCR');
    assert.strictEqual(forgetCapture.snapshot(41), null);
    assert.strictEqual(forgetCapture.size(), 0);

    // Pending discard: forget during OCR drops the result, creates no state and emits no event.
    let startRead = null;
    const readStarted = new Promise((resolve) => { startRead = resolve; });
    const readGate = deferred();
    const forgetRead = O.createOnscreenTracker({
        ocr: { readFrame: () => { startRead(); return readGate.promise; } },
        captureFrame: async () => frame,
        now: () => 11,
    });
    const rp = forgetRead.sample(live(42));
    await readStarted;
    forgetRead.forget(42);
    assert.strictEqual(forgetRead.size(), 0);
    readGate.resolve(okResult(['A']));
    assert.strictEqual(await rp, null, 'forget during OCR drops the result');
    assert.strictEqual(forgetRead.snapshot(42), null);
    assert.strictEqual(forgetRead.size(), 0);

    // Pending discard: clear during pending samples for two streams drops both and clears prior state.
    let clearMode = 'initial';
    const clearGates = { 51: deferred(), 52: deferred() };
    const clearStarts = { 51: deferred(), 52: deferred() };
    const clearTracker = O.createOnscreenTracker({
        ocr: { readFrame: (image) => {
            if (clearMode === 'initial') return Promise.resolve(okResult(['OLD']));
            const id = String(image).split('-')[1];
            clearStarts[id].resolve();
            return clearGates[id].promise;
        } },
        captureFrame: async (s) => (clearMode === 'initial' ? 'frame-old' : `frame-${s.id}`),
        now: () => 12,
        log: { warn() {} },
    });
    assert.deepStrictEqual((await clearTracker.sample(live(51))).ocr, ['OLD']);
    assert.deepStrictEqual((await clearTracker.sample(live(52))).ocr, ['OLD']);
    clearMode = 'pending';
    const cp1 = clearTracker.sample(live(51));
    const cp2 = clearTracker.sample(live(52));
    await Promise.all([clearStarts[51].promise, clearStarts[52].promise]);
    clearTracker.clear();
    assert.strictEqual(clearTracker.size(), 0);
    assert.strictEqual(clearTracker.snapshot(51), null);
    assert.strictEqual(clearTracker.snapshot(52), null);
    clearGates[51].resolve(okResult(['NEW51']));
    clearGates[52].resolve(okResult(['NEW52']));
    assert.strictEqual(await cp1, null, 'clear drops pending sample for stream 1');
    assert.strictEqual(await cp2, null, 'clear drops pending sample for stream 2');
    assert.strictEqual(clearTracker.size(), 0, 'dropped samples do not recreate state');
    assert.strictEqual(clearTracker.snapshot(51), null);
    assert.strictEqual(clearTracker.snapshot(52), null);

    // A new sample after forget runs independently while the old one is pending; the old result resolves null
    // and cannot overwrite the new state.
    const oldGate = deferred();
    const oldStarted = deferred();
    let afterForgetCalls = 0;
    const afterForget = O.createOnscreenTracker({
        ocr: { readFrame: () => {
            afterForgetCalls += 1;
            if (afterForgetCalls === 1) { oldStarted.resolve(); return oldGate.promise; }
            return Promise.resolve(okResult(['NEW']));
        } },
        captureFrame: async () => frame,
        now: () => 13,
    });
    const oldP = afterForget.sample(live(43));
    await oldStarted.promise;
    afterForget.forget(43);
    const newEvent = await afterForget.sample(live(43));
    assert.ok(newEvent && newEvent.text === 'NEW', 'a new sample after forget runs while the old one is pending');
    assert.deepStrictEqual(afterForget.snapshot(43).lines, ['NEW']);
    oldGate.resolve(okResult(['OLD']));
    assert.strictEqual(await oldP, null, 'the old pending sample resolves null after forget');
    assert.deepStrictEqual(afterForget.snapshot(43).lines, ['NEW'], 'the old result cannot overwrite the new state');
    assert.strictEqual(afterForget.size(), 1);

    // An old pending sample resolving while a new sample is still in flight must not delete the new in-flight token.
    const oldGate2 = deferred();
    const newGate2 = deferred();
    let tokenCalls = 0;
    const tokenStarted = deferred();
    const tokenTracker = O.createOnscreenTracker({
        ocr: { readFrame: () => {
            tokenCalls += 1;
            if (tokenCalls === 1) { tokenStarted.resolve(); return oldGate2.promise; }
            return newGate2.promise;
        } },
        captureFrame: async () => frame,
        now: () => 14,
    });
    const oldP2 = tokenTracker.sample(live(44));
    await tokenStarted.promise;
    tokenTracker.forget(44);
    const newP2 = tokenTracker.sample(live(44));
    await tick();
    oldGate2.resolve(okResult(['OLD']));
    assert.strictEqual(await oldP2, null);
    assert.strictEqual(tokenTracker.snapshot(44), null);
    assert.strictEqual(await tokenTracker.sample(live(44)), null, 'the new pending sample is still fenced after the old finally runs');
    newGate2.resolve(okResult(['NEW']));
    const newEvent2 = await newP2;
    assert.strictEqual(newEvent2.text, 'NEW');
    assert.deepStrictEqual(tokenTracker.snapshot(44).lines, ['NEW']);

    // Bounded streams: the oldest stream is forgotten; forget() and clear() release state.
    let shared = okResult(['GO']);
    tracker = O.createOnscreenTracker({ ocr: { readFrame: async () => shared }, captureFrame: async () => frame, maxStreams: 2 });
    await tracker.sample(live(1));
    await tracker.sample(live(2));
    await tracker.sample(live(3));
    assert.strictEqual(tracker.size(), 2);
    assert.strictEqual(tracker.snapshot(1), null);
    assert.deepStrictEqual(tracker.snapshot(3).lines, ['GO']);
    tracker.forget(3);
    assert.strictEqual(tracker.snapshot(3), null);
    tracker.clear();
    assert.strictEqual(tracker.size(), 0);
    assert.strictEqual(await tracker.sample(null), null, 'a null stream is quiet');

    console.log('ai-viewers-onscreen: OCR frames become bounded vision/ocr moments only when new on-screen text changes');
})().catch((e) => { console.error(e); process.exit(1); });
