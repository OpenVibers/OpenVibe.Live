'use strict';
// AI viewers V2 moments (plan-ai-viewers-1219 §1): events from speech, audio, vision changes, real chat, highlights,
// milestones and manual nudges are classified and scored; only a moment at/above the threshold comes out of the
// gate; a quiet stream and repeated vision descriptions produce none; malformed input never throws.
//   node test/ai-viewers-moments.test.js
const assert = require('assert');
const { MOMENT_KINDS, THRESHOLD, speechKind, classifyEvent, MomentGate, createMomentGate } = require('../server/ai/viewers/moments');

let failures = 0;
const check = (name, fn) => { try { fn(); console.log('  ✓', name); } catch (e) { failures++; console.log('  ✗', name, '\n    ', e.message); } };

check('the qualified source/kind pairs are the director gate list and the threshold is 45', () => {
    assert.deepStrictEqual(Object.keys(MOMENT_KINDS), ['speech', 'audio', 'vision', 'chat', 'highlight', 'milestone', 'manual']);
    assert.deepStrictEqual(MOMENT_KINDS.speech, ['question', 'joke', 'exclamation', 'story']);
    assert.deepStrictEqual(MOMENT_KINDS.vision, ['scene_change', 'ocr']);
    assert.deepStrictEqual(MOMENT_KINDS.chat, ['question', 'mention', 'raid', 'follow']);
    assert.strictEqual(THRESHOLD, 45);
});

check('speech cues: question, joke, exclamation, story and named topic; ordinary talk is null', () => {
    assert.strictEqual(speechKind('what just happened?'), 'question');
    assert.strictEqual(speechKind('why is the boss here'), 'question');
    assert.strictEqual(speechKind('that was a great pun lol'), 'joke');
    assert.strictEqual(speechKind('NO WAY!!'), 'exclamation');
    assert.strictEqual(speechKind('yesterday I lost the whole run'), 'story');
    assert.strictEqual(speechKind('the lighting is nice', { tags: ['purple lighting'] }), 'story', 'a named topic is worth a look');
    assert.strictEqual(speechKind('hello everyone'), null);
    assert.strictEqual(speechKind(''), null);
});

check('classifyEvent scores each source and rejects bots, empty audio, low confidence and unknown sources', () => {
    const q = classifyEvent({ source: 'speech', text: 'what is going on?' });
    assert.deepStrictEqual([q.source, q.kind, q.score >= 46 && q.score <= 100], ['speech', 'question', true]);
    const audio = classifyEvent({ source: 'audio', label: 'laughter', confidence: 0.9 });
    assert.strictEqual(audio.kind, 'sound');
    assert.ok(audio.score >= 60, String(audio.score));
    assert.strictEqual(classifyEvent({ source: 'audio', label: 'laughter', confidence: 0.1 }), null, 'low confidence ignored');
    assert.strictEqual(classifyEvent({ source: 'audio', label: 'music', confidence: 0 }), null);
    assert.strictEqual(classifyEvent({ source: 'vision', text: 'same frame', visualChange: false }), null);
    const scene = classifyEvent({ source: 'vision', text: 'a new scene', visualChange: true });
    assert.deepStrictEqual([scene.kind, scene.score >= 50], ['scene_change', true]);
    const ocr = classifyEvent({ source: 'vision', text: 'screen', ocr: ['YOU DIED'], visualChange: true });
    assert.deepStrictEqual([ocr.kind, ocr.score >= 52], ['ocr', true]);
    const chat = classifyEvent({ source: 'chat', text: 'why is that happening?' });
    assert.deepStrictEqual([chat.kind, chat.score >= 47], ['question', true]);
    assert.strictEqual(classifyEvent({ source: 'chat', text: 'why?', isBot: true }), null, 'a bot chat never wakes the gate');
    assert.strictEqual(classifyEvent({ source: 'chat', text: 'why?', source_platform: 'ai' }), null);
    assert.strictEqual(classifyEvent({ source: 'chat', text: 'nice' }), null, 'ordinary chat is not a moment');
    assert.deepStrictEqual(classifyEvent({ source: 'chat', kind: 'raid', text: 'x' }).kind, 'raid');
    assert.strictEqual(classifyEvent({ source: 'chat', kind: 'follow', text: 'x' }).score, 50);
    assert.strictEqual(classifyEvent({ source: 'highlight', confidence: 0.8 }).kind, 'salient');
    assert.strictEqual(classifyEvent({ source: 'highlight', salience: 0 })
        .score >= 45, false, 'a zero-salience highlight stays under the threshold');
    const salienceLow = classifyEvent({ source: 'highlight', kind: 'salient', salience: 0.01 });
    const salienceHigher = classifyEvent({ source: 'highlight', kind: 'salient', salience: 0.02 });
    assert.deepStrictEqual([salienceLow.score, salienceHigher.score], [40, 41], '0–1 salience is one monotonic scale');
    assert.strictEqual(classifyEvent({ source: 'highlight', kind: 'salient', salience: 1 }).score, 70);
    assert.strictEqual(classifyEvent({ source: 'highlight' }), null, 'missing highlight evidence is skipped, not defaulted');
    assert.strictEqual(classifyEvent({ source: 'highlight', salience: NaN }), null);
    assert.strictEqual(classifyEvent({ source: 'highlight', salience: 1.01 }), null);
    assert.strictEqual(classifyEvent({ source: 'highlight', salience: 101 }), null);
    assert.strictEqual(classifyEvent({ source: 'highlight', confidence: 1.5 }), null);
    // The real highlight adapter's 0–1 salience feeds the gate and wakes it for a public-rated clip.
    const highlightSource = require('../server/ai/viewers/highlights').createHighlightMomentSource({ now: () => 5000 });
    const highlightEvent = highlightSource.fromRated({ id: 7 }, { verdict: 'public', score: 0.8 }, { at: 1000 });
    const highlightMoment = createMomentGate({ now: () => 5000 }).push(7, highlightEvent);
    assert.ok(highlightMoment && highlightMoment.source === 'highlight' && highlightMoment.kind === 'salient',
        'the highlight adapter output wakes the gate at the default threshold');
    assert.strictEqual(highlightMoment.salience, highlightMoment.score / 100);
    assert.strictEqual(classifyEvent({ source: 'milestone', text: 'went live' }).kind, 'milestone');
    assert.strictEqual(classifyEvent({ source: 'manual', kind: 'nudge', text: 'preview' }).kind, 'nudge');
    assert.strictEqual(classifyEvent({ source: 'nope', text: 'x' }), null);
    assert.strictEqual(classifyEvent(null), null);
    assert.strictEqual(classifyEvent([]), null);
});

check('the gate emits scored moments with salience = score / 100, ids and timestamps', () => {
    let clock = 1000;
    const gate = createMomentGate({ now: () => clock });
    const m = gate.push(7, { source: 'audio', label: 'dog bark', confidence: 1, id: 'evt-9' }, { at: 123456 });
    assert.ok(m && m.score >= 60 && m.score <= 100, JSON.stringify(m));
    assert.strictEqual(m.salience, m.score / 100);
    assert.strictEqual(m.streamId, '7');
    assert.strictEqual(m.id, 'evt-9');
    assert.strictEqual(m.at, 123456);
    assert.strictEqual(m.label, 'dog bark');
    const generated = gate.push(7, { source: 'manual', kind: 'nudge', text: 'check this', at: 777 });
    assert.ok(generated && generated.id.startsWith('mom_') && generated.at === 777);
    assert.strictEqual(generated.source, 'manual');
    assert.strictEqual(generated.kind, 'nudge');
    assert.strictEqual(gate.push(7, { source: 'speech', text: 'hello all' }), null, 'a quiet line emits nothing');
    clock++;
});

check('vision is change-driven: a repeated description is ignored, a new description or OCR wakes, per stream', () => {
    const gate = new MomentGate({ now: () => 5000 });
    const first = gate.push(1, { source: 'vision', text: 'purple lighting room', tags: ['purple lighting'] });
    assert.ok(first && first.kind === 'scene_change');
    assert.strictEqual(gate.push(1, { source: 'vision', text: 'purple lighting room', tags: ['purple lighting'] }), null, 'same description does not repeat');
    assert.ok(gate.push(2, { source: 'vision', text: 'purple lighting room' }), 'another stream saw its own first frame');
    assert.ok(gate.push(1, { source: 'vision', text: 'a boss health bar appears', visualChange: true }), 'a changed scene wakes');
    assert.ok(gate.push(1, { source: 'vision', text: 'same frame', visualChange: false }) === null, 'explicit no-change is ignored');
    const ocr = gate.push(1, { source: 'vision', text: 'score 3-2', ocr: ['SCORE 3-2'], visualChange: true });
    assert.ok(ocr && ocr.kind === 'ocr' && ocr.ocr === 'SCORE 3-2');
    assert.ok(gate.push(1, { source: 'vision', text: 'same frame now', visualChange: true }), 'a forced visual change is allowed');
    // Below-threshold vision still records the seen frame, so it is not re-scored later as a change.
    const high = new MomentGate({ threshold: 99 });
    assert.strictEqual(high.push(1, { source: 'vision', text: 'quiet room' }), null);
    high.threshold = 45;
    assert.strictEqual(high.push(1, { source: 'vision', text: 'quiet room' }), null, 'the already-seen frame stays quiet');
});

check('threshold and stream isolation: a quiet stream yields nothing and a high threshold filters all', () => {
    const gate = new MomentGate({ now: () => 100 });
    const quiet = [
        { source: 'speech', text: 'we are sitting here quietly' },
        { source: 'audio', label: 'music', confidence: 0.05 },
        { source: 'chat', text: 'nice' },
        { source: 'vision', text: 'quiet room' },
    ];
    const seen = [];
    for (let i = 0; i < 6; i++) for (const ev of quiet) { const m = gate.push('quiet-stream', ev); if (m) seen.push(m); }
    assert.deepStrictEqual(seen.map((m) => m.kind), ['scene_change'], 'only the first vision frame is a change; nothing else wakes');
    const blocked = new MomentGate({ threshold: 99 });
    assert.strictEqual(blocked.push(1, { source: 'speech', text: 'why?' }), null);
    assert.strictEqual(blocked.push(1, { source: 'chat', kind: 'raid', text: 'raid' }), null);
    const open = new MomentGate({ threshold: 40 });
    assert.ok(open.push(1, { source: 'highlight', salience: 0 }), 'a lower threshold admits the zero-salience highlight');
    gate.forget('quiet-stream');
    gate.clear();
});

check('vision capture order: newer baseline is not rewound by delayed older frames or below-threshold observations', () => {
    const gate = new MomentGate({ now: () => 5000 });
    assert.ok(gate.push(1, { source: 'vision', text: 'newer scene', at: 2000 }));
    assert.strictEqual(gate.push(1, { source: 'vision', text: 'older scene', at: 1000 }), null, 'delayed older frame is ignored');
    assert.strictEqual(gate.push(1, { source: 'vision', text: 'newer scene', at: 2000 }), null, 'unchanged newer frame stays quiet');
    const ordered = new MomentGate({ threshold: 99, now: () => 9999 });
    assert.strictEqual(ordered.push(1, { source: 'vision', text: 'newer quiet frame', at: 2000 }), null);
    ordered.threshold = 45;
    assert.strictEqual(ordered.push(1, { source: 'vision', text: 'older delayed frame', at: 1000 }), null, 'below-threshold baseline respects capture order');
    assert.strictEqual(ordered.push(1, { source: 'vision', text: 'newer quiet frame', at: 2000 }), null, 'below-threshold newer baseline was not rewound');
    // An unchanged frame at a newer capture time advances the baseline, so a delayed frame behind it is ignored.
    const deduped = new MomentGate({ now: () => 5000 });
    assert.ok(deduped.push(1, { source: 'vision', text: 'desk', at: 100 }));
    assert.strictEqual(deduped.push(1, { source: 'vision', text: 'desk', at: 300 }), null, 'unchanged newer frame is deduplicated');
    assert.strictEqual(deduped.push(1, { source: 'vision', text: 'hall', at: 200 }), null, 'delayed frame older than the deduplicated capture is ignored');
    assert.strictEqual(deduped.push(1, { source: 'vision', text: 'desk', at: 400 }), null, 'the unchanged desk baseline still stays quiet');
});

check('vision fingerprints normalize message fallbacks and track OCR separately from caption changes', () => {
    const messages = new MomentGate({ now: () => 5000 });
    assert.ok(messages.push(1, { source: 'vision', message: 'a cat on the desk' }));
    assert.ok(messages.push(1, { source: 'vision', message: 'a dog on the desk' }), 'distinct message-only descriptions wake');
    const ocr = new MomentGate({ now: () => 5000 });
    assert.ok(ocr.push(1, { source: 'vision', kind: 'ocr', text: 'caption one', ocr: ['SCORE 1-0'] }));
    assert.strictEqual(ocr.push(1, { source: 'vision', kind: 'ocr', text: 'caption two', ocr: ['SCORE 1-0'] }), null, 'same OCR with only a caption change does not repeat');
    assert.ok(ocr.push(1, { source: 'vision', kind: 'ocr', text: 'caption two', ocr: ['SCORE 1-1'] }), 'new OCR text wakes');
    const interleaved = new MomentGate({ now: () => 5000 });
    assert.ok(interleaved.push(1, { source: 'vision', text: 'desk caption' }), 'the first scene caption wakes');
    assert.ok(interleaved.push(1, { source: 'vision', kind: 'ocr', text: 'score board', ocr: ['SCORE 2-1'] }), 'a new OCR observation wakes');
    assert.strictEqual(interleaved.push(1, { source: 'vision', text: 'desk caption' }), null,
        'the repeated desk caption stays quiet after an interleaved OCR change');
    assert.strictEqual(interleaved.push(1, { source: 'vision', kind: 'ocr', text: 'score board caption changed', ocr: ['SCORE 2-1'] }), null,
        'the repeated OCR stays quiet after the interleaved scene caption');
});

check('vision OCR and tags are bounded before processing and the fingerprint is bounded; nonfinite maxStreams still evicts', () => {
    const huge = Array.from({ length: 2000 }, (_, i) => `entry ${i} ${'x'.repeat(1000)}`);
    const cls = classifyEvent({ source: 'vision', kind: 'ocr', ocr: huge });
    assert.ok(cls && cls.detail.ocr.length <= 480, 'classification OCR is bounded');
    const gate = new MomentGate({ now: () => 5000 });
    const first = gate.push(1, { source: 'vision', kind: 'ocr', ocr: [...huge.slice(0, 8), 'ignored ninth'] });
    assert.ok(first && first.ocr.length <= 240, 'emitted OCR is bounded');
    assert.strictEqual(gate.push(1, { source: 'vision', kind: 'ocr', ocr: [...huge.slice(0, 8), 'different ninth'] }), null, 'entries beyond the bound do not alter the fingerprint');
    const tagged = gate.push(2, { source: 'vision', text: 'big tag list', tags: Array.from({ length: 2000 }, (_, i) => `tag ${i} ${'y'.repeat(500)}`) });
    assert.ok(tagged && tagged.tags.length <= 8 && tagged.tags.every((t) => t.length <= 60), 'emitted tags are bounded');
    for (const maxStreams of [Infinity, -Infinity, NaN, 1e9, 0]) {
        const bounded = new MomentGate({ maxStreams });
        assert.ok(Number.isFinite(bounded.maxStreams) && bounded.maxStreams >= 1 && bounded.maxStreams <= 500, `maxStreams ${String(maxStreams)} clamps to a finite ceiling`);
        for (let i = 0; i < 600; i++) bounded.push(i, { source: 'vision', text: 'quiet room' });
        assert.strictEqual(bounded.streams.size, bounded.maxStreams, `vision stream map stays bounded for ${String(maxStreams)}`);
    }
});

check('AI viewer, bot and assistant chat never wakes the gate in any provenance shape the codebase writes', () => {
    const q = { source: 'chat', text: 'why is that happening?' };
    // Each shape server/ai/viewers/style.js, realism-windows.js and poster.js treat as a bot line.
    const shapes = [
        { is_bot: true }, { is_ai_viewer: true }, { isAiViewer: true }, { from_ai: true }, { isAI: true },
        { is_viewer_bot: 1 }, { isViewerBot: 'true' }, { bot: 1 }, { isBot: true }, { is_ai: true }, { fromAi: true },
        { frame: { is_ai: true } }, { frame: { isBot: true } },
        { metadata: { bot: 1 } }, { metadata: { is_bot: true } }, { metadata: { bot_id: 12 } }, { metadata: { source: 'ambient' } },
        { metadata: '{"bot":1,"bot_id":3,"source":"clone"}' }, { metadata: { source: 'vibe-voice' } },
        { source_platform: 'ai' }, { origin: 'ai' }, { is_assistant: true }, { is_bot: 'maybe' },
    ];
    for (const shape of shapes) {
        assert.strictEqual(classifyEvent({ ...q, ...shape }), null, `refused: ${JSON.stringify(shape)}`);
        assert.strictEqual(createMomentGate().push(1, { ...q, ...shape }), null, `gate refused: ${JSON.stringify(shape)}`);
    }
    // The line poster.js writes for an AI viewer, as Chat hands it back.
    const posted = { ...q, username: 'pixel_fan', message_type: 'chat', metadata: { bot: 1, bot_id: 4, source: 'ambient' },
        frame: { role: 'user', profile_color: '#fff', is_ai: true, filtered: false } };
    assert.strictEqual(createMomentGate().push(1, posted), null, 'a poster.js viewer line never wakes the director');
    // Real chat with honest false flags and a human relay platform still wakes.
    for (const real of [{}, { is_bot: false, is_ai: 0, frame: { is_ai: false } }, { source_platform: 'twitch', metadata: { badges: [] } }]) {
        const m = classifyEvent({ ...q, ...real });
        assert.ok(m && m.kind === 'question' && m.score >= 47, `real chat wakes: ${JSON.stringify(real)}`);
    }
});

check('a null options object and a throwing getter never throw', () => {
    assert.doesNotThrow(() => createMomentGate(null));
    const gate = createMomentGate(null);
    assert.strictEqual(gate.threshold, THRESHOLD);
    assert.ok(gate.push(1, { source: 'manual', kind: 'nudge' }), 'a gate made from null options works');
    assert.doesNotThrow(() => new MomentGate(null));
    const hostile = { source: 'chat', get text() { throw new Error('boom'); } };
    assert.doesNotThrow(() => classifyEvent(hostile));
    assert.strictEqual(classifyEvent(hostile), null);
    const hostileKind = { source: 'speech', text: 'why?', get kind() { throw new Error('boom'); } };
    assert.strictEqual(classifyEvent(hostileKind), null);
    assert.strictEqual(gate.push(1, hostile), null);
});

check('malformed events never throw', () => {
    const gate = new MomentGate();
    for (const ev of [null, undefined, [], 42, 'text', {}, { source: 'speech', text: 42 }, { source: 'vision' }, { source: 'chat', text: null }]) {
        assert.doesNotThrow(() => gate.push(1, ev));
        assert.strictEqual(gate.push(1, ev), null);
    }
    const nul = gate.push(1, { source: 'manual', kind: 'nudge', text: 'preview' }, null);
    assert.ok(nul && nul.kind === 'nudge', 'null options are treated like omitted options');
    const withAt = gate.push(2, { source: 'manual', kind: 'nudge', text: 'preview' }, { at: 123 });
    assert.strictEqual(withAt.at, 123, 'object options still carry at');
    assert.strictEqual(gate.push(1, { source: 'speech', text: 'hello all' }, null), null, 'a quiet event with null options stays null');
});

if (failures) process.exit(1);
console.log('ai-viewers-moments: all passed');
