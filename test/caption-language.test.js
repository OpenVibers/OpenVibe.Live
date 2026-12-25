/* caption-language (plan 67, AI-MEDIA-01): the server caption engine decodes in the channel's speech
 * language, the one the rolling transcript uses, instead of always English. Asserts: two streams in two
 * languages each reach the runner in their own language and their cues say it (`lang`); the language is
 * looked up once per session, not per window; no owner, a failed lookup or a junk answer decode in English;
 * the default wiring asks transcribe.speechLanguage and hands the language to transcribeWavDetailed; and
 * the broadcaster socket passes its authenticated user as the owner.
 * Review of 4bc69000: a cue's `lang` is what the runner says it decoded in (a Spanish ask decoded in English
 * says `en`; a runner that says nothing leaves it off), and a lookup still pending when captions go off or
 * the feed is replaced decodes nothing, while an ended stream's flushed last window still decodes.
 * Review of b9315873: a held lookup is bounded (English after the timeout, fired by hand here) and turning
 * captions off cancels it at once with no scratch WAV left on disk (none is written before the lookup is
 * back); an orderly end right after a full window (nothing partial to flush) still decodes that window,
 * and an end with a partial window decodes both. No clock: waits are event-loop turns.
 * Review of f495b58b: a lookup that answers after its bound costs only the windows it was late for (they
 * decode in English without each waiting again); its answer is the language of every later window. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const turn = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 20; i++) await turn(); };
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
        await settle();
        windowOf(sessions, 'a', 8, 11, (c) => es.push(c));   // a second window of the same session
        await settle();
        assert.deepEqual(asked.sort(), [11, 22], 'the language is asked once per session, for its owner');
        assert.ok(decoded.every((o) => o.live === true), 'the live lane still decodes captions');
        assert.deepEqual(decoded.map((o) => o.language).sort(), ['es', 'es', 'fr'], 'each window decodes in its channel language');
        // Both at once (#1612 on #1711): the window holds its own stream's turn on the live lane and keeps its language.
        assert.deepEqual(decoded.map((o) => `${o.streamKey}:${o.language}`).sort(), ['a:es', 'a:es', 'b:fr'], 'each window decodes on its stream\'s turn, in its channel language');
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
        await settle();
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
        await settle();
        assert.strictEqual(cues.length, 1, 'one cue');
        return cues[0];
    };
    assert.strictEqual((await said({ language: 'en' })).lang, 'en', 'asked for Spanish, decoded in English (no Spanish model): the cue says en');
    assert.strictEqual((await said({ language: 'es' })).lang, 'es', 'decoded in Spanish: es');
    assert.ok(!('lang' in await said({})), 'a runner that does not say: the language is unknown, not the one asked for');
    assert.ok(!('lang' in await said({ language: 'x"><b' })), 'a junk answer from the runner is unknown too');

    // Fences: the lookup is awaited before the decode, so whatever happened meanwhile is checked again.
    const scratch = (sub) => { try { return fs.readdirSync(sub).length; } catch { return 0; } };
    const fenced = () => {
        const lookups = [];
        const decodes = [];
        const timers = [];
        const sub = fs.mkdtempSync(path.join(dir, 'f-'));
        const sessions = createCaptionSessions({
            dir: sub, log: { warn() {} },
            languageFor: () => new Promise((resolve) => lookups.push(resolve)),
            after: (ms, fn) => { const t = { ms, fn, cancelled: false }; timers.push(t); return () => { t.cancelled = true; }; },
            transcribeDetailed: async (file, t) => { decodes.push([t.language, fs.existsSync(file)]); return { ok: true, language: t.language, segments: [{ start: 0, end: 1, text: 'late words' }] }; },
        });
        return { sessions, lookups, decodes, timers, sub };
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
        assert.deepEqual(decodes.map((d) => d[0]), ['fr'], 'only the current feed reaches the decoder');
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
        assert.deepEqual([decodes, cues.map((c) => c.lang)], [[['es', true]], ['es']], 'the flushed window decodes in the channel language and lands');
        assert.strictEqual(sessions.stats('flush'), null, 'then the ended session is forgotten');
    }

    {   // Held lookup, captions off: the wait is cancelled at once, nothing was ever written, nothing decodes.
        const { sessions, lookups, decodes, timers, sub } = fenced();
        const cues = [];
        windowOf(sessions, 'held', 1, 5, (c) => cues.push(c));
        await settle();
        assert.deepEqual([lookups.length, timers.length, timers[0].ms], [1, 1, 3000], 'the lookup is pending, bounded at 3 s');
        assert.strictEqual(scratch(sub), 0, 'no audio is on disk while the lookup is pending');
        sessions.end('held', { discard: true });
        await settle();
        assert.strictEqual(sessions.stats('held'), null, 'captions off forgets the session without waiting for the lookup');
        assert.deepEqual([scratch(sub), decodes.length, cues.length], [0, 0, 0], 'no scratch WAV, no decode, no cue');
        lookups[0]('es');
        timers[0].fn();
        await settle();
        assert.deepEqual([scratch(sub), decodes.length, cues.length], [0, 0, 0], 'a lookup that answers later changes nothing');
    }
    {   // Held lookup, bound: no answer within the timeout decodes in English (and the cue says what the runner did).
        const { sessions, lookups, decodes, timers } = fenced();
        const cues = [];
        windowOf(sessions, 'slow', 1, 5, (c) => cues.push(c));
        await settle();
        assert.deepEqual([lookups.length, decodes.length], [1, 0], 'waiting on the lookup');
        timers[0].fn();
        await settle();
        assert.deepEqual([decodes, cues.map((c) => c.lang)], [[['en', true]], ['en']], 'the timeout decodes in English');
        windowOf(sessions, 'slow', 8, 5, (c) => cues.push(c));   // the lookup is still out, past its bound
        await settle();
        assert.deepEqual([timers.length, decodes.map((d) => d[0])], [1, ['en', 'en']], 'a later window does not wait on the late lookup again: English at once');
        lookups[0]('es');
        await settle();
        windowOf(sessions, 'slow', 15, 5, (c) => cues.push(c));
        await settle();
        windowOf(sessions, 'slow', 22, 5, (c) => cues.push(c));
        await settle();
        // Review of f495b58b: the late answer used to be dropped, so a lookup that took 3.5 s left the whole stream in English.
        assert.deepEqual([lookups.length, decodes.map((d) => d[0])], [1, ['en', 'en', 'es', 'es']], 'the late answer is the language of every later window, never asked again');
        assert.deepEqual(cues.map((c) => c.lang), ['en', 'en', 'es', 'es'], 'and the cues say so');
    }
    {   // A lookup that answers in time disarms the bound.
        const { sessions, lookups, timers } = fenced();
        windowOf(sessions, 'quick', 1, 5, () => {});
        await settle();
        lookups[0]('es');
        await settle();
        assert.strictEqual(timers[0].cancelled, true, 'the timer is cleared');
    }
    {   // Full close: an orderly end right after a full window (nothing partial to flush) still decodes it.
        const { sessions, lookups, decodes, sub } = fenced();
        const cues = [];
        windowOf(sessions, 'full', 1, 5, (c) => cues.push(c));   // 7 x 320 ms = one full window, queued
        assert.strictEqual(sessions.stats('full').segments, 7);
        sessions.end('full');
        await settle();
        assert.ok(sessions.stats('full'), 'the ended session stays until its valid window drains');
        lookups[0]('es');
        await settle();
        assert.deepEqual([decodes, cues.map((c) => [c.text, c.lang])], [[['es', true]], [['late words', 'es']]], 'the full window decodes and its cue lands');
        assert.deepEqual([sessions.stats('full'), scratch(sub)], [null, 0], 'then the session is forgotten and its scratch WAV removed');
    }
    {   // Partial close: a full window plus a partial one, both valid, both decode in order.
        const { sessions, lookups, decodes, sub } = fenced();
        const cues = [];
        windowOf(sessions, 'part', 1, 5, (c) => cues.push(c));
        for (let i = 8; i <= 10; i++) sessions.feed('part', seg(i, 5), (c) => cues.push(c));
        sessions.end('part');
        await settle();
        lookups[0]('es');
        await settle();
        assert.deepEqual([decodes.map((d) => d[0]), cues.map((c) => c.t0_ms)], [['es', 'es'], [0, 7 * 320]], 'the full window and the flushed partial one both land');
        assert.deepEqual([sessions.stats('part'), scratch(sub)], [null, 0], 'then the session is forgotten');
    }
    {   // An ended session restarted while its lookup is held: the old windows are dead, the wait is cancelled at once.
        const { sessions, lookups, decodes, sub } = fenced();
        const oldCues = [];
        windowOf(sessions, 'again', 1, 5, (c) => oldCues.push(c));
        sessions.end('again');
        await settle();
        windowOf(sessions, 'again', 1, 5, () => {});   // a new session for the same stream
        await settle();
        assert.deepEqual([scratch(sub), decodes.length], [0, 0], 'the replaced window never reached the disk or the decoder');
        assert.strictEqual(lookups.length, 2, 'the new session asks for itself');
        lookups[0]('es');
        lookups[1]('es');
        await settle();
        assert.deepEqual([oldCues.length, decodes.length], [0, 1], 'only the new session decodes');
    }

    // The broadcaster socket names its authenticated user as the owner (never a payload claim).
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'broadcast-server.js'), 'utf8');
    assert.ok(/captionSessions\.feed\([^\n]*owner: client\.user && client\.user\.id/.test(src), 'caption-segment feeds the broadcaster as owner');
    assert.ok(!/owner: msg\./.test(src), 'the owner never comes from the message');

    fs.rmSync(dir, { recursive: true, force: true });
    console.log('caption-language: per-channel decode language, one bounded lookup per session, verified lang on cues, English fallbacks, held lookup cancelled by captions off with nothing on disk, full and partial close drain, owner from the socket');
})().catch((e) => { console.error(e); process.exit(1); });
