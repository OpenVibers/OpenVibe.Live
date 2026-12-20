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

check('malformed events never throw', () => {
    const gate = new MomentGate();
    for (const ev of [null, undefined, [], 42, 'text', {}, { source: 'speech', text: 42 }, { source: 'vision' }, { source: 'chat', text: null }]) {
        assert.doesNotThrow(() => gate.push(1, ev));
        assert.strictEqual(gate.push(1, ev), null);
    }
});

if (failures) process.exit(1);
console.log('ai-viewers-moments: all passed');
