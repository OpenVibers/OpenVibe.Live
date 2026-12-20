'use strict';
// AI at work (plan-ai-activity-1217 step 3, Live producer): when the AI cuts a clip of a public
// stream, Live queues one ai.activity event (kind ai_clip) for Network's rollups. Deduplicated
// clips are somebody else's work and unlisted clips are not public activity: neither emits.
// The actor is always null (Live does not verify naming consent), and the payload carries no
// titles, descriptions or stream ids. A failing outbox never breaks clipping.
//   node --import ./test/helpers/pg-preload.mjs test/ai-activity-live.test.js
const assert = require('assert');
const { EVENT_TYPE, minuteFloor, envelopeFor, emitAiClipActivity } = require('../server/ai/ai-activity');

(async () => {
    assert.strictEqual(EVENT_TYPE, 'ai.activity');
    assert.strictEqual(minuteFloor('2026-12-19T21:04:37.891Z'), '2026-12-19T21:04:00Z', 'timestamps round down to the minute');

    const env = envelopeFor({ clipId: 1203, at: '2026-12-19T21:04:37Z' });
    assert.deepStrictEqual(env, {
        event_type: 'ai.activity',
        actor: { type: 'service', id: 'live' },
        subject: { type: 'clip', id: '1203' },
        visibility: 'public',
        priority: 'low',
        payload: { kind: 'ai_clip', site: 'live', at: '2026-12-19T21:04:00Z', counts: { actions: 1 }, actor: null },
    });
    assert.strictEqual(envelopeFor({ clipId: 'abc' }), null);
    assert.strictEqual(envelopeFor({}), null);

    const rig = (enqueueImpl) => {
        const sent = [];
        let kicks = 0;
        const events = {
            enqueue: enqueueImpl || (async (e) => { sent.push(e); return e; }),
            kick: () => { kicks++; },
        };
        return { sent, events, tx: async (fn) => fn(), kicks: () => kicks };
    };

    // A public, freshly cut AI clip emits exactly once, inside a transaction, then kicks.
    {
        const { sent, events, tx, kicks } = rig();
        const ok = await emitAiClipActivity({ clip: { id: 55 }, visibility: 'public', at: '2026-12-19T21:04:37Z' }, { events, tx });
        assert.strictEqual(ok, true);
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(sent[0].payload, { kind: 'ai_clip', site: 'live', at: '2026-12-19T21:04:00Z', counts: { actions: 1 }, actor: null });
        assert.strictEqual(kicks(), 1);
    }

    // Never public work, never an event: deduplicated, unlisted, private, missing, bad id.
    for (const [label, args] of [
        ['deduplicated clip', { clip: { id: 55, deduplicated: true }, visibility: 'public' }],
        ['unlisted clip', { clip: { id: 55 }, visibility: 'unlisted' }],
        ['private clip', { clip: { id: 55 }, visibility: 'private' }],
        ['no clip', { clip: null, visibility: 'public' }],
        ['non-numeric clip id', { clip: { id: 'x1' }, visibility: 'public' }],
    ]) {
        const { sent, events, tx } = rig();
        assert.strictEqual(await emitAiClipActivity(args, { events, tx }), false, label);
        assert.strictEqual(sent.length, 0, label);
    }

    // Publishing off (enqueue resolves null) reports false and does not kick.
    {
        const { events, tx, kicks } = rig(async () => null);
        assert.strictEqual(await emitAiClipActivity({ clip: { id: 9 }, visibility: 'public' }, { events, tx }), false);
        assert.strictEqual(kicks(), 0);
    }

    // An outbox failure is swallowed: clipping must never break on activity reporting.
    {
        const { events, tx } = rig(async () => { throw new Error('outbox down'); });
        assert.strictEqual(await emitAiClipActivity({ clip: { id: 9 }, visibility: 'public' }, { events, tx }), false);
    }

    console.log('ai-activity (Live producer): envelope shape, public-only gating, dedup/unlisted silence, failure-safe emit');
})().catch((err) => { console.error(err); process.exit(1); });
