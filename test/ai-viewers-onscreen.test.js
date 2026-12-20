'use strict';
// AI viewers V4 on-screen text (OCR) moments (plan-ai-viewers-1219): read a live frame with OpenVibe.Vision's
// local OCR, keep readable lines bounded, and emit one vision/ocr moment per new on-screen text change; unchanged,
// empty, low-confidence, overlapping and failed reads produce nothing and never throw.
const assert = require('assert');
const O = require('../server/ai/viewers/onscreen');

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

    // Vision response: confidence missing is accepted, low-confidence text is marked skipped (ignore the sample).
    const parsed = O.parseOcrResponse({ text: 'GAME OVER', answer: { confidence: 77, engine: 'local' } });
    assert.deepStrictEqual([parsed.lines, parsed.confidence, parsed.skipped], [['GAME OVER'], 77, false]);
    const low = O.parseOcrResponse({ text: 'GAME OVER', answer: { confidence: 9 } });
    assert.deepStrictEqual([low.lines, low.skipped], [[], true]);
    const empty = O.parseOcrResponse({ text: '', answer: { confidence: 0 } });
    assert.deepStrictEqual([empty.lines, empty.skipped], [[], false]);
    assert.strictEqual(O.parseOcrResponse(null), null);

    // Local OCR request: fixed Vision /api/v1/ocr path, data-URL frame only, no auth/cookie, no AI fallback flag.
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
    assert.deepStrictEqual(JSON.parse(seen.opts.body), { image: 'data:image/jpeg;base64,AAAA' });
    assert.strictEqual(seen.opts.headers.Authorization, undefined);
    assert.strictEqual(seen.opts.headers.Cookie, undefined);
    assert.ok(seen.opts.signal && typeof seen.opts.signal.aborted === 'boolean');
    assert.deepStrictEqual(out.lines, ['YOU DIED', 'Score 12']);
    assert.strictEqual(out.confidence, 88);

    // Frames that are not image data URLs are refused locally (never fetched): no arbitrary URL can reach Vision.
    for (const bad of ['https://example.com/x.jpg', 'file:///etc/passwd', 'data:text/html;base64,AAAA', '', null]) {
        assert.strictEqual(await ocr.readFrame(bad), null);
    }
    assert.strictEqual(calls, 1, 'bad frames caused no request');

    // Failure paths: HTTP error, thrown transport, invalid JSON, and a non-http Vision URL all answer null, never throw.
    const failOcr = (impl) => O.createOnscreenOcr({ visionUrl: 'http://127.0.0.1:5130', fetchImpl: impl, log: { warn() {} } });
    assert.strictEqual(await failOcr(async () => ({ ok: false, status: 503 })).readFrame('data:image/jpeg;base64,AAAA'), null);
    assert.strictEqual(await failOcr(async () => { throw new Error('down'); }).readFrame('data:image/jpeg;base64,AAAA'), null);
    assert.strictEqual(await failOcr(async () => ({ ok: true, json: async () => { throw new Error('bad json'); } })).readFrame('data:image/jpeg;base64,AAAA'), null);
    assert.strictEqual(await failOcr(async () => ({ ok: true, json: async () => ({ text: 'X', answer: { confidence: 5 } }) })).readFrame('data:image/jpeg;base64,AAAA').then((r) => r.skipped), true);
    const badBase = O.createOnscreenOcr({ visionUrl: 'ftp://127.0.0.1/x', fetchImpl: async () => { throw new Error('must not fetch'); } });
    assert.strictEqual(badBase.enabled(), false);
    assert.strictEqual(await badBase.readFrame('data:image/jpeg;base64,AAAA'), null);

    // Tracker: only new on-screen text becomes a moment; unchanged, disappeared, low-confidence, failing and overlapping reads do nothing.
    let next = { lines: [], skipped: false };
    let captures = 0;
    let tracker = O.createOnscreenTracker({
        ocr: { readFrame: async () => next },
        captureFrame: async () => { captures += 1; return 'data:image/jpeg;base64,AAAA'; },
        now: () => 1234,
        log: { warn() {} },
    });
    assert.strictEqual(await tracker.sample({ id: 7 }), null, 'empty screen is quiet');
    next = { lines: ['YOU DIED', 'Press A'], skipped: false };
    const first = await tracker.sample({ id: 7 });
    assert.deepStrictEqual(first, { source: 'vision', kind: 'ocr', streamId: 7, at: 1234, text: 'YOU DIED Press A', ocr: ['YOU DIED', 'Press A'], visualChange: true });
    assert.deepStrictEqual(tracker.snapshot(7), { lines: ['YOU DIED', 'Press A'], at: 1234 });
    assert.strictEqual(await tracker.sample({ id: 7 }), null, 'the same text does not repeat');
    assert.strictEqual(captures, 3);
    next = { lines: ['YOU DIED', 'Press A', 'Continue'], skipped: false };
    const added = await tracker.sample({ id: 7 });
    assert.deepStrictEqual([added.text, added.ocr], ['Continue', ['Continue']], 'only the new line is the moment');
    next = { lines: ['YOU DIED', 'Press A'], skipped: false };
    assert.strictEqual(await tracker.sample({ id: 7 }), null, 'text disappearing is not a moment');
    next = { lines: ['YOU DIED', 'Press A'], skipped: false };
    assert.strictEqual(await tracker.sample({ id: 7 }), null, 'returning to the same text is still the same screen');
    next = { lines: [], skipped: false };
    assert.strictEqual(await tracker.sample({ id: 7 }), null);
    next = { lines: ['YOU DIED'], skipped: false };
    assert.deepStrictEqual((await tracker.sample({ id: 7 })).ocr, ['YOU DIED'], 'text coming back after a blank screen is new');
    next = { lines: [], skipped: true };
    assert.strictEqual(await tracker.sample({ id: 7 }), null, 'low confidence is ignored');
    assert.deepStrictEqual(tracker.snapshot(7).lines, ['YOU DIED'], 'low confidence keeps the last good text');
    const failing = O.createOnscreenTracker({
        ocr: { readFrame: async () => { throw new Error('vision down'); } },
        captureFrame: async () => 'data:image/jpeg;base64,AAAA',
        log: { warn() {} },
    });
    assert.strictEqual(await failing.sample({ id: 7 }), null, 'OCR failure is quiet');
    next = { lines: ['YOU DIED'], skipped: false };
    assert.strictEqual(await tracker.sample({ id: 7 }), null, 'a failure does not make the same text new');
    assert.strictEqual(await O.createOnscreenTracker({ ocr: { readFrame: async () => next }, captureFrame: async () => null }).sample({ id: 7 }), null, 'no frame is quiet');
    assert.strictEqual(await O.createOnscreenTracker({ ocr: { readFrame: async () => next }, captureFrame: async () => { throw new Error('no sfu'); } }).sample({ id: 7 }), null, 'capture failure is quiet');

    // One sample in flight per stream: a second call answers null and the capture runs once.
    let resolveRead = null;
    let captureCount = 0;
    const pending = O.createOnscreenTracker({
        ocr: { readFrame: () => new Promise((resolve) => { resolveRead = resolve; }) },
        captureFrame: async () => { captureCount += 1; return 'data:image/jpeg;base64,AAAA'; },
        now: () => 9,
    });
    const p1 = pending.sample({ id: 4 });
    const p2 = pending.sample({ id: 4 });
    assert.strictEqual(await p2, null);
    await new Promise((resolve) => setImmediate(resolve));
    resolveRead({ lines: ['GO'], skipped: false });
    assert.strictEqual((await p1).text, 'GO');
    assert.strictEqual(captureCount, 1, 'overlapping samples share no second capture');

    // Bounded streams: the oldest stream is forgotten; forget() and clear() release state.
    let shared = { lines: ['GO'], skipped: false };
    tracker = O.createOnscreenTracker({ ocr: { readFrame: async () => shared }, captureFrame: async () => 'data:image/jpeg;base64,AAAA', maxStreams: 2 });
    await tracker.sample({ id: 1 });
    await tracker.sample({ id: 2 });
    await tracker.sample({ id: 3 });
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
