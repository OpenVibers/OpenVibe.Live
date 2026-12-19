'use strict';
// Privacy-gated stream moderation digest (media brain item 164, Live slice): the hard-floor
// speech windows and sound labels of one stream's AI timeline, never the words; staff-only route.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const rights = require('openvibe-sdk/data-rights');
const { digest } = require('../server/admin/stream-moderation');

(async () => {
    const SECRET = ['talking about having sex on camera', 'a naked child waves', 'ordinary words here', 'another normal line'];
    const stream = { id: 7, title: 'Test stream', started_at: '2026-12-19T10:00:00Z', ended_at: '2026-12-19T11:00:00Z', user_id: 91, username: 'streamer', stream_key: 'secret-key' };
    const speech = [
        { kind: 'speech', start_sec: 10, end_sec: 14.5, text: SECRET[0] },
        { kind: 'speech', start_sec: 20, end_sec: 22, text: SECRET[1] },
        { kind: 'speech', start_sec: 30, end_sec: 31, text: SECRET[2] },
        { kind: 'speech', text: SECRET[0] },                      // no time: skipped, never invented
        { kind: 'speech', start_sec: 'oops', end_sec: 50, text: SECRET[1] },
        { kind: 'speech', start_sec: 60, end_sec: 61, text: '' },
    ];
    const sounds = [
        { start_sec: 5, end_sec: 9, label: 'Laughter', confidence: 0.91234 },
        { start_sec: 100, end_sec: 104, label: 'Gunshot, gunfire', confidence: 'x' },
        { start_sec: null, end_sec: 3, label: 'Music' },          // no time skipped
        { start_sec: 120, end_sec: 121, label: '   ' },           // empty label skipped
    ];
    const out = digest({ stream, speech, sounds });
    assert.deepStrictEqual(out.signals.speech, [
        { kind: 'speech', start_sec: 10, end_sec: 14.5, category: 'sex_acts' },
        { kind: 'speech', start_sec: 20, end_sec: 22, category: 'minor_sexual' },
    ]);
    assert.strictEqual(out.counts.speech_segments, 5);
    assert.strictEqual(out.counts.flagged_speech, 2);
    assert.strictEqual(out.counts.speech_skipped_no_time, 2);
    assert.deepStrictEqual(out.counts.by_category, { sex_acts: 1, minor_sexual: 1 });
    assert.deepStrictEqual(out.signals.sounds, [
        { start_sec: 5, end_sec: 9, label: 'Laughter', confidence: 0.912 },
        { start_sec: 100, end_sec: 104, label: 'Gunshot, gunfire' },
    ]);
    assert.strictEqual(out.counts.sounds_skipped_no_time, 2);
    assert.deepStrictEqual(out.stream, { id: 7, title: 'Test stream', started_at: '2026-12-19T10:00:00Z', ended_at: '2026-12-19T11:00:00Z' });
    const json = JSON.stringify(out);
    for (const s of SECRET) assert.ok(!json.includes(s), `transcript words withheld: ${s}`);
    assert.ok(!json.includes('streamer') && !json.includes('secret-key'), 'no username or stream credentials in the digest');
    assert.match(out.withheld, /never included/);

    // Bounded: at most 2000 speech rows and 1000 sound rows; no fabricated categories or times.
    const hugeSpeech = Array.from({ length: 2500 }, (_, i) => ({ start_sec: i, end_sec: i + 1, text: 'having sex' }));
    const hugeSounds = Array.from({ length: 1200 }, () => ({ start_sec: 0, end_sec: 1, label: 'Music' }));
    const huge = digest({ speech: hugeSpeech, sounds: hugeSounds });
    assert.strictEqual(huge.counts.speech_segments, 2000);
    assert.strictEqual(huge.counts.flagged_speech, 2000);
    assert.strictEqual(huge.signals.sounds.length, 1000);
    const clean = digest({ speech: [{ start_sec: 1, text: 'a naked statue' }], sounds: [] });
    assert.deepStrictEqual(clean.signals.speech, []);
    assert.strictEqual(clean.stream, null);

    // The route is mounted under /api/mod (requireAuth applies to the router) and guarded global-mod only.
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'admin', 'mod-routes.js'), 'utf8');
    assert.match(src, /router\.get\('\/stream-moderation\/:streamId',\s*permissions\.requireGlobalMod/);
    assert.match(src, /router\.use\(requireAuth\)/);
    assert.match(src, /require\('\.\/stream-moderation'\)/);

    // openvibe-sdk/data-rights: the module names no outside host without a terms entry.
    assert.deepStrictEqual(rights.scan({ root: path.join(__dirname, '..'), dirs: ['server/admin/stream-moderation.js'], ignore: [/openvibe\./] }), []);
    console.log('stream-moderation: VIS-6 windows + sound labels only, words/username/credentials withheld, skipped no-time bounds, global-mod route, data-rights scan clean');
})().catch((e) => { console.error(e); process.exit(1); });
