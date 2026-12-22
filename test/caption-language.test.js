/* caption-language (plan 67, AI-MEDIA-01): the server caption engine decodes in the channel's speech
 * language, the one the rolling transcript uses, instead of always English. Asserts: two streams in two
 * languages each reach the runner in their own language and their cues say it (`lang`); the language is
 * looked up once per session, not per window; no owner, a failed lookup or a junk answer decode in English;
 * the default wiring asks transcribe.speechLanguage and hands the language to transcribeWavDetailed; and
 * the broadcaster socket passes its authenticated user as the owner. */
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
        transcribeWavDetailed: async (file, opts) => { decoded.push(opts); return { ok: true, segments: [{ start: 0, end: 1, text: 'hola' }] }; },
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
            transcribeDetailed: async (file, t) => { langs.push(t && t.language); return { ok: true, segments: [{ start: 0, end: 1, text: 'words' }] }; },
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

    // The broadcaster socket names its authenticated user as the owner (never a payload claim).
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'broadcast-server.js'), 'utf8');
    assert.ok(/captionSessions\.feed\([^\n]*owner: client\.user && client\.user\.id/.test(src), 'caption-segment feeds the broadcaster as owner');
    assert.ok(!/owner: msg\./.test(src), 'the owner never comes from the message');

    fs.rmSync(dir, { recursive: true, force: true });
    console.log('caption-language: per-channel decode language, one lookup per session, lang on cues, English fallbacks, owner from the socket');
})().catch((e) => { console.error(e); process.exit(1); });
