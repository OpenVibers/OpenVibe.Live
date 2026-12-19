'use strict';
// Voice translation (media brain item 162): POST /api/i18n/speak translates a line like
// /translate and speaks it with the site's TTS voices in one request. Error states never invent
// a clip, validation refuses before translation or TTS runs, same-language skips translation,
// and the per-IP budget is shared with /translate.
const assert = require('assert');
const http = require('http');
const express = require('express');

const i18n = require('../server/i18n/translate');
const tts = require('../server/chat/tts-engine');

const calls = { available: 0, translate: [], synthesize: [] };
const state = { available: true, detected: 'en', translated: (t) => 'ES:' + t, clip: 'default' };
i18n.available = async () => { calls.available++; return state.available; };
i18n.detectLang = () => state.detected;
i18n.translate = async (text, opts) => { calls.translate.push({ text, opts }); return state.translated(text, opts); };
const realSynthesize = tts.synthesize;
tts.synthesize = async (text, voiceId) => {
    calls.synthesize.push({ text, voiceId });
    if (state.clip !== undefined && state.clip !== 'default') return state.clip;
    return { audio: Buffer.from('AUDIO:' + text).toString('base64'), mimeType: 'audio/mpeg', engine: 'test-engine', voiceName: 'Test', voiceId: voiceId || 'default-voice' };
};

const router = require('../server/i18n/routes');

(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/i18n', router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (body) => {
        const r = await fetch(base + '/api/i18n/speak', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
    };
    try {
        const knownVoice = Object.keys(tts.VOICE_CATALOG)[0];
        assert.ok(knownVoice, 'the catalogue has voices');

        // Translate, then speak the translation.
        let r = await post({ text: 'hello', to: 'es' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(calls.translate[0], { text: 'hello', opts: { from: 'en', to: 'es', context: 'chat' } });
        assert.deepStrictEqual(calls.synthesize[0], { text: 'ES:hello', voiceId: undefined });
        assert.strictEqual(r.body.text, 'ES:hello');
        assert.strictEqual(r.body.from, 'en');
        assert.strictEqual(r.body.to, 'es');
        assert.strictEqual(r.body.same, false);
        assert.strictEqual(r.body.voice, 'default-voice');
        assert.strictEqual(r.body.engine, 'test-engine');
        assert.strictEqual(r.body.mime, 'audio/mpeg');
        assert.strictEqual(Buffer.from(r.body.audio, 'base64').toString(), 'AUDIO:ES:hello');
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');

        // A named voice reaches the TTS engine.
        r = await post({ text: 'hi', to: 'fr', voice: knownVoice });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(calls.synthesize.at(-1).voiceId, knownVoice);
        assert.strictEqual(r.body.voice, knownVoice);

        // Same language: no translation call, still spoken.
        const nT = calls.translate.length;
        state.detected = 'es';
        r = await post({ text: 'hola', to: 'es' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.same, true);
        assert.strictEqual(r.body.text, 'hola');
        assert.strictEqual(calls.translate.length, nT, 'same language skipped the model');
        assert.strictEqual(calls.synthesize.at(-1).text, 'hola');
        state.detected = 'en';

        // Bad input is refused before translation or TTS runs.
        const nT2 = calls.translate.length, nS2 = calls.synthesize.length;
        for (const [body, status] of [
            [{ text: '', to: 'es' }, 400],
            [{ text: 'hi', to: 'auto' }, 400],
            [{ text: 'hi', to: 'klingon' }, 400],
            [{ text: 'hi', to: 'es', voice: 'no-such-voice' }, 400],
            [{ text: 'hi', to: 'es', voice: '' }, 400],
        ]) {
            r = await post(body);
            assert.strictEqual(r.status, status, JSON.stringify(body));
        }
        assert.strictEqual(calls.translate.length, nT2);
        assert.strictEqual(calls.synthesize.length, nS2);

        // Long text is capped at 600 characters before the model or the voice sees it.
        r = await post({ text: 'a'.repeat(700), to: 'de' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(calls.translate.at(-1).text.length, 600);

        // Translation off / nothing translated / speech off are 503s with no invented clip.
        state.available = false;
        r = await post({ text: 'hi', to: 'es' });
        assert.strictEqual(r.status, 503);
        state.available = true;
        state.translated = () => null;
        const nS3 = calls.synthesize.length;
        r = await post({ text: 'hi', to: 'es' });
        assert.strictEqual(r.status, 503);
        assert.strictEqual(calls.synthesize.length, nS3, 'no TTS call when the translation failed');
        state.translated = (t) => 'ES:' + t;
        state.clip = null;
        r = await post({ text: 'hi', to: 'es' });
        assert.strictEqual(r.status, 503);
        assert.deepStrictEqual(r.body, { error: 'Speech is off right now' });
        state.clip = 'default';

        // Per-IP budget shared with /translate (anonymous weight 2): later calls get 429.
        let limited = false;
        for (let i = 0; i < 20 && !limited; i++) {
            const x = await post({ text: 'hi', to: 'es' });
            if (x.status === 429) limited = true;
            else assert.strictEqual(x.status, 200, x.status + ' ' + JSON.stringify(x.body));
        }
        assert.ok(limited, 'an anonymous client is rate limited');

        console.log('i18n-speak: translate-then-speak, named voice, same-language skip, pre-run validation, 600-char cap, 503s without translation/speech, shared rate limit');
    } finally {
        tts.synthesize = realSynthesize;
        await new Promise((r) => server.close(r));
    }
})().catch((e) => { console.error(e); process.exit(1); });
