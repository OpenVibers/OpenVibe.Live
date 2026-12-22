/* caption-language (plan 67, AI-MEDIA-01): the server caption engine decodes in the channel's speech
 * language, the one the rolling transcript uses, instead of always English. Asserts: two streams in two
 * languages each reach the runner in their own language and their cues say it (`lang`); the language is
 * looked up once per session, not per window; no owner, a failed lookup or a junk answer decode in English;
 * the default wiring asks transcribe.speechLanguage and hands the language to transcribeWavDetailed; and
 * the broadcaster socket passes its authenticated user as the owner.
 * Review of 4bc69000: a cue's `lang` is what the runner says it decoded in (a Spanish ask decoded in English
 * says `en`; a runner that says nothing leaves it off), and a lookup still pending when captions go off or
 * the feed is replaced decodes nothing, while an ended stream's flushed last window still decodes. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tick = (ms) => new Promise((r) => setTimeout(r, ms || 30));
const seg = (seq, owner) => ({ seq, t0_ms: (seq - 1) * 320, pcm16: Buffer.alloc(10240, 7), owner });   // 320 ms each
const windowOf = (sessions, key, from, owner, onCue) => { for (let i = 0; i < 7; i++) sessions.feed(key, seg(from + i, owner), onCue); };

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-cap-lang-'));

    // The default wiring: speechLanguage(owner) decides, transcribeWavDetailed is told (stubbed, no engine runs).
    const txId = require.resolve('../server/ai/transcribe');
    const asked = [];
    const decoded = [];
    require.cache[txId] = { id: txId, filename: txId, loaded: true, exports: {
        speechLanguage: async (owner) => { asked.push(owner); return owner === 11 ? 'es' : 'fr'; },
        transcribeWavDetailed: async (file, opts) => { decoded.push(opts); return { ok: true, language: opts.language, segments: [{ start: 0, end: 1, text: 'hola' }] }; },
    } };
    const { createCaptionSessions } = require('../server/ai/caption-sessions');

    {
        const sessions = createCaptionSessions({ dir, log: { warn() {} } });
        const es = [];
        const fr = [];
        windowOf(sessions, 'a', 1, 11, (c) => es.push(c));
        windowOf(sessions, 'b', 1, 22, (c) => fr.push(c));
        await tick();
        windowOf(sessions, 'a', 8, 11, (c) => es.push(c));   // a second window of the same session
        await tick(60);
        assert.deepEqual(asked.sort(), [11, 22], 'the language is asked once per session, for its owner');
        assert.ok(decoded.every((o) => o.live === true), 'the live lane still decodes captions');
        assert.deepEqual(decoded.map((o) => o.language).sort(), ['es', 'es', 'fr'], 'each window decodes in its channel language');
        assert.deepEqual(es.map((c) => c.lang), ['es', 'es'], 'stream a: Spanish cues say so');
        assert.deepEqual(fr.map((c) => c.lang), ['fr'], 'stream b: French cues say so');
        assert.strictEqual(es[0].final, true, 'the cue shape is unchanged otherwise');
    }

    // Fallbacks: English as before, and no lookup without an owner.
    const run = async (owner, languageFor) => {
        const langs = [];
        const cues = [];
        const sessions = createCaptionSessions({
            dir, log: { warn() {} }, languageFor,
            transcribeDetailed: async (file, t) => { langs.push(t && t.language); return { ok: true, language: t && t.language, segments: [{ start: 0, end: 1, text: 'words' }] }; },
        });
        windowOf(sessions, 'k', 1, owner, (c) => cues.push(c));
        await tick();
        return { langs, cueLang: cues[0] && cues[0].lang };
    };
    let calls = 0;
    const counting = async () => { calls++; return 'de'; };
    assert.deepEqual(await run(undefined, counting), { langs: ['en'], cueLang: 'en' }, 'no owner: English');
    assert.deepEqual(await run('abc', counting), { langs: ['en'], cueLang: 'en' }, 'a malformed owner is ignored');
    assert.strictEqual(calls, 0, 'no owner, no lookup');
    assert.deepEqual(await run(5, counting), { langs: ['de'], cueLang: 'de' }, 'an owner gets its language');
    assert.deepEqual(await run(5, async () => { throw new Error('db down'); }), { langs: ['en'], cueLang: 'en' }, 'a failed lookup decodes in English');
    assert.deepEqual(await run(5, () => { throw new Error('sync throw'); }), { langs: ['en'], cueLang: 'en' }, 'a throwing lookup decodes in English');
    assert.deepEqual(await run(5, async () => 'not a language; rm'), { langs: ['en'], cueLang: 'en' }, 'a junk answer decodes in English');
    assert.deepEqual(await run(5, async () => 'PT-BR'), { langs: ['pt-br'], cueLang: 'pt-br' }, 'a region tag is kept, lower-cased');

    // The cue says the language the runner decoded in, not the one asked for.
    const said = async (answer) => {
        const cues = [];
        const sessions = createCaptionSessions({
            dir, log: { warn() {} }, languageFor: async () => 'es',
            transcribeDetailed: async () => ({ ok: true, ...answer, segments: [{ start: 0, end: 1, text: 'words' }] }),
        });
        windowOf(sessions, 'k', 1, 5, (c) => cues.push(c));
        await tick();
        assert.strictEqual(cues.length, 1, 'one cue');
        return cues[0];
    };
    assert.strictEqual((await said({ language: 'en' })).lang, 'en', 'asked for Spanish, decoded in English (no Spanish model): the cue says en');
    assert.strictEqual((await said({ language: 'es' })).lang, 'es', 'decoded in Spanish: es');
    assert.ok(!('lang' in await said({})), 'a runner that does not say: the language is unknown, not the one asked for');
    assert.ok(!('lang' in await said({ language: 'x"><b' })), 'a junk answer from the runner is unknown too');

    // Fences: the lookup is awaited before the decode, so whatever happened meanwhile is checked again.
    const turn = () => new Promise((r) => setImmediate(r));
    const settle = async () => { for (let i = 0; i < 20; i++) await turn(); };
    const fenced = () => {
        const lookups = [];
        const decodes = [];
        const sessions = createCaptionSessions({
            dir, log: { warn() {} },
            languageFor: () => new Promise((resolve) => lookups.push(resolve)),
            transcribeDetailed: async (file, t) => { decodes.push(t.language); return { ok: true, language: t.language, segments: [{ start: 0, end: 1, text: 'late words' }] }; },
        });
        return { sessions, lookups, decodes };
    };
    {   // Captions off (caption-segment-stop discards) while the lookup is pending: no decode, no cue.
        const { sessions, lookups, decodes } = fenced();
        const cues = [];
        windowOf(sessions, 'off', 1, 5, (c) => cues.push(c));
        await settle();
        assert.strictEqual(lookups.length, 1, 'the lookup is pending');
        sessions.end('off', { discard: true });
        lookups[0]('es');
        await settle();
        assert.deepEqual([decodes.length, cues.length], [0, 0], 'captions turned off during the lookup: nothing is decoded or shown');
        assert.strictEqual(sessions.stats('off'), null, 'and the discarded session is gone');
    }
    {   // A new broadcaster replaces the feed while the old lookup is pending: the old window never decodes.
        const { sessions, lookups, decodes } = fenced();
        const oldCues = [];
        const newCues = [];
        windowOf(sessions, 'swap', 1, 5, (c) => oldCues.push(c));
        await settle();
        sessions.end('swap', { discard: true });
        windowOf(sessions, 'swap', 1, 6, (c) => newCues.push(c));
        await settle();
        assert.strictEqual(lookups.length, 2, 'each session asks for its own language');
        lookups[0]('es');
        lookups[1]('fr');
        await settle();
        assert.deepEqual(decodes, ['fr'], 'only the current feed reaches the decoder');
        assert.deepEqual([oldCues.length, newCues.map((c) => c.lang)], [0, ['fr']], 'and only its cue lands');
    }
    {   // A plain end (the socket closed) is a valid flush: the last partial window still decodes and lands.
        const { sessions, lookups, decodes } = fenced();
        const cues = [];
        for (let i = 1; i <= 3; i++) sessions.feed('flush', seg(i, 5), (c) => cues.push(c));   // under one window
        sessions.end('flush');
        await settle();
        assert.strictEqual(lookups.length, 1, 'the flush asks for the language');
        lookups[0]('es');
        await settle();
        assert.deepEqual([decodes, cues.map((c) => c.lang)], [['es'], ['es']], 'the flushed window decodes in the channel language and lands');
        assert.strictEqual(sessions.stats('flush'), null, 'then the ended session is forgotten');
    }

    // The broadcaster socket names its authenticated user as the owner (never a payload claim).
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'broadcast-server.js'), 'utf8');
    assert.ok(/captionSessions\.feed\([^\n]*owner: client\.user && client\.user\.id/.test(src), 'caption-segment feeds the broadcaster as owner');
    assert.ok(!/owner: msg\./.test(src), 'the owner never comes from the message');

    fs.rmSync(dir, { recursive: true, force: true });
    console.log('caption-language: per-channel decode language, one lookup per session, lang on cues, English fallbacks, owner from the socket');
})().catch((e) => { console.error(e); process.exit(1); });
