'use strict';
// AI viewers V4 on-screen text (OCR) moments (plan-ai-viewers-1219): read a live frame with OpenVibe.Vision's
// local OCR (non-retaining), keep readable lines bounded, require an opted-in public stream, discard pending
// samples after forget/clear, and emit one vision/ocr moment per new on-screen text change; unchanged, partial,
// blank, low-confidence, overlapping and failed reads produce nothing and never throw.
const assert = require('assert');
const O = require('../server/ai/viewers/onscreen');

const live = (id, extra = {}) => ({ id, is_live: true, ai_viewers_enabled: true, is_public: true, ...extra });
const okResult = (lines, extra = {}) => ({ lines, skipped: false, blank: false, ...extra });
const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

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
    // blank reads are marked blank (not skipped) so the tracker can clear state.
    const parsed = O.parseOcrResponse({ text: 'GAME OVER', answer: { confidence: 77, engine: 'local' } });
    assert.deepStrictEqual([parsed.lines, parsed.confidence, parsed.skipped, parsed.blank], [['GAME OVER'], 77, false, false]);
    const low = O.parseOcrResponse({ text: 'GAME OVER', answer: { confidence: 9 } });
    assert.deepStrictEqual([low.lines, low.skipped, low.blank], [[], true, false]);
    const empty = O.parseOcrResponse({ text: '', answer: { confidence: 0 } });
    assert.deepStrictEqual([empty.lines, empty.skipped, empty.blank], [[], false, true]);
    const whitespace = O.parseOcrResponse({ text: ' \n\t ' });
    assert.deepStrictEqual([whitespace.lines, whitespace.skipped, whitespace.blank], [[], false, true]);
    assert.strictEqual(O.parseOcrResponse({ text: '', blank: true }).blank, true);
    assert.strictEqual(O.parseOcrResponse({ text: '', empty: true }).blank, true);
    assert.strictEqual(O.parseOcrResponse(null), null);

    // Local OCR request: fixed Vision /api/v1/ocr path, data-URL frame only, retain:false (non-retaining), no
    // fallback, no auth/cookie, valid lang only, and no caller-chosen URL.
    let seen = null;
    let calls = 0;
    const ocr = O.createOnscreenOcr({
        visionUrl: 'http://127.0.0.1:5130/',
        fetchImpl: async (url, opts) => {
            calls += 1;
            seen = { url, opts };
            return { ok: true, status: 201, json: async () => ({ text: 'YOU DIED\nScore 12', answer: { confidence: 88, engine: 'local' }, model: 'tesseract' }) };
        },
    });
    assert.strictEqual(ocr.enabled(), true);
    const out = await ocr.readFrame('data:image/jpeg;base64,AAAA');
    assert.strictEqual(seen.url, 'http://127.0.0.1:5130/api/v1/ocr');
    assert.strictEqual(seen.opts.method, 'POST');
    const sentBody = JSON.parse(seen.opts.body);
    assert.deepStrictEqual(sentBody, { image: 'data:image/jpeg;base64,AAAA', retain: false });
    assert.strictEqual(Object.prototype.hasOwnProperty.call(sentBody, 'fallback'), false, 'no AI fallback flag is sent');
    assert.strictEqual(sentBody.retain, false, 'the OCR read is non-retaining');
    assert.deepStrictEqual(Object.keys(seen.opts.headers).sort(), ['Accept', 'Content-Type']);
    assert.strictEqual(seen.opts.headers.Authorization, undefined);
    assert.strictEqual(seen.opts.headers.Cookie, undefined);
    assert.ok(seen.opts.signal && typeof seen.opts.signal.aborted === 'boolean');
    assert.deepStrictEqual(out.lines, ['YOU DIED', 'Score 12']);
    assert.strictEqual(out.confidence, 88);
    assert.strictEqual(out.blank, false);

    // Frames that are not image data URLs are refused locally (never fetched): no arbitrary URL can reach Vision.
    for (const bad of ['https://example.com/x.jpg', 'file:///etc/passwd', 'data:text/html;base64,AAAA', '', null]) {
        assert.strictEqual(await ocr.readFrame(bad), null);
    }
    assert.strictEqual(calls, 1, 'bad frames caused no request');
    assert.strictEqual(await ocr.readFrame(`data:image/jpeg;base64,${'A'.repeat(O.OCR_MAX_IMAGE_DATA + 1)}`), null, 'oversized frame is refused');
    assert.strictEqual(calls, 1, 'oversized frames caused no request');

    // A valid lang is sent with retain:false; an invalid lang is omitted and retain:false stays.
    await ocr.readFrame('data:image/png;base64,BBBB', { lang: 'eng+deu' });
    assert.deepStrictEqual(JSON.parse(seen.opts.body), { image: 'data:image/png;base64,BBBB', retain: false, lang: 'eng+deu' });
    await ocr.readFrame('data:image/png;base64,CCCC', { lang: 'not valid!' });
    assert.deepStrictEqual(JSON.parse(seen.opts.body), { image: 'data:image/png;base64,CCCC', retain: false });
    assert.strictEqual(calls, 3);

    // Blank/failure matrix at the reader: a 201 blank/empty or legacy 502 exact blank detail is confirmed blank;
    // real OCR failures, missing engines, network errors and bad JSON answer null and never throw.
    const failOcr = (impl) => O.createOnscreenOcr({ visionUrl: 'http://127.0.0.1:5130', fetchImpl: impl, log: { warn() {} } });
    const frame = 'data:image/jpeg;base64,AAAA';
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
    assert.strictEqual(await failOcr(async () => ({ ok: true, json: async () => { throw new Error('bad json'); } })).readFrame(frame), null);
    assert.strictEqual(await failOcr(async () => ({ ok: false, status: 502, json: async () => { throw new Error('bad error json'); } })).readFrame(frame), null);
    const skippedFrame = await failOcr(async () => ({ ok: true, status: 201, json: async () => ({ text: 'X', answer: { confidence: 5 } }) })).readFrame(frame);
    assert.deepStrictEqual([skippedFrame.skipped, skippedFrame.blank], [true, false]);
    const badBase = O.createOnscreenOcr({ visionUrl: 'ftp://127.0.0.1/x', fetchImpl: async () => { throw new Error('must not fetch'); } });
    assert.strictEqual(badBase.enabled(), false);
    assert.strictEqual(await badBase.readFrame(frame), null);

    // Stream eligibility: only a live, opted-in, public stream may be captured/read. Every refusal makes zero
    // capture and zero OCR calls; absent visibility defaults public and eligible variants pass.
    assert.strictEqual(typeof O.isEligibleStream, 'function');
    const ineligible = [
        ['null', null],
        ['non-object', 'stream'],
        ['missing id', { is_live: true, ai_viewers_enabled: true }],
        ['not live', live(1, { is_live: false })],
        ['ended', live(1, { ended_at: '2026-12-20T00:00:00Z' })],
        ['not opted in', live(1, { ai_viewers_enabled: false })],
        ['missing opt-in', { id: 1, is_live: true, is_public: true }],
        ['is_private true', live(1, { is_private: true })],
        ['is_private 1', live(1, { is_private: 1 })],
        ['is_public false', live(1, { is_public: false })],
        ['is_public 0', live(1, { is_public: 0 })],
        ['visibility private', live(1, { visibility: 'private' })],
        ['visibility unlisted', live(1, { visibility: 'unlisted' })],
        ['privacy private', live(1, { privacy: 'private' })],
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
        ['default public absent visibility', live(1)],
        ['absent visibility object', { id: 2, is_live: true, ai_viewers_enabled: true }],
        ['is_live 1', live(3, { is_live: 1 })],
        ['ai_viewers_enabled 1', live(4, { ai_viewers_enabled: 1 })],
        ['ai_viewers_enabled "1"', live(5, { ai_viewers_enabled: '1' })],
        ['ai_viewers_opted_in true', { id: 6, is_live: true, ai_viewers_opted_in: true }],
        ['channel_ai_enabled true', { id: 7, is_live: true, channel_ai_enabled: true }],
        ['visibility public', live(8, { visibility: 'public' })],
        ['privacy public', live(9, { privacy: 'public' })],
        ['is_public true', live(10, { is_public: true, is_private: false })],
    ];
    for (const [name, candidate] of eligibleCases) assert.strictEqual(O.isEligibleStream(candidate), true, `${name} is eligible`);
    let eligibleCaptures = 0;
    let eligibleReads = 0;
    const allowed = O.createOnscreenTracker({
        ocr: { readFrame: async () => { eligibleReads += 1; return okResult(['GO']); } },
        captureFrame: async () => { eligibleCaptures += 1; return frame; },
        now: () => 1,
    });
    assert.deepStrictEqual((await allowed.sample({ id: 2, is_live: true, ai_viewers_enabled: true })).ocr, ['GO'], 'an eligible stream with absent visibility is captured and read');
    assert.deepStrictEqual([eligibleCaptures, eligibleReads], [1, 1]);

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
    // returning after a non-subset partial drop is not a duplicate; confirmed blank and forget/clear clear recent memory.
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
