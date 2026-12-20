'use strict';
// Multilingual live captions API (media brain item 162): GET /api/chat-ai/live-captions/:username?to=<lang>
// localizes each line for the viewer's chosen language via the cached i18n batch, reuses same-language lines
// and stored English, refuses unsupported targets, and never invents text when translation is unavailable.
const assert = require('assert');
const http = require('http');
const express = require('express');

(async () => {
    const db = require('../server/db/database');
    const i18n = require('../server/i18n/translate');
    const transcribe = require('../server/ai/transcribe');
    const saved = {
        get: db.get, getSetting: db.getSetting, getLiveStreamsByUserId: db.getLiveStreamsByUserId,
        getTimelineSpeechSince: db.getTimelineSpeechSince, channelLanguage: i18n.channelLanguage,
        translateMany: i18n.translateMany, available: transcribe.available, multilingualModel: transcribe.multilingualModel,
    };
    const rows = [
        { id: 11, start_sec: 2, text: 'Hola amigos', text_en: 'Hello friends', lang: 'es', created_at: '2026-12-19 10:00:00' },
        { id: 12, start_sec: 5, text: 'Hello world', text_en: null, lang: 'en', created_at: '2026-12-19 10:00:05' },
    ];
    const reads = { user: 0, speech: 0 };
    const speechCalls = [];
    db.get = async () => { reads.user++; return { id: 5, username: 'alice' }; };
    db.getSetting = async () => 'true';
    db.getLiveStreamsByUserId = async () => [{ id: 701 }];
    db.getTimelineSpeechSince = async (id, after, limit) => { reads.speech++; speechCalls.push({ id, after, limit }); return rows; };
    i18n.channelLanguage = async () => 'es';
    const translateCalls = [];
    let translateImpl = async (texts, opts) => {
        translateCalls.push({ texts: [...texts], opts });
        return texts.map((t) => ({ from: 'auto', text: `${opts.to}:${t}` }));
    };
    i18n.translateMany = (texts, opts) => translateImpl(texts, opts);
    transcribe.available = () => true;
    transcribe.multilingualModel = () => true;

    const router = require('../server/ai/chat-ai-routes');
    const app = express();
    app.use('/api/chat-ai', router);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const get = async (query = '') => {
        const r = await fetch(`${base}/api/chat-ai/live-captions/alice${query}`);
        return { status: r.status, headers: r.headers, body: await r.json() };
    };
    try {
        // Existing default response keeps text/text_en and adds the selectable language list.
        let r = await get();
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        assert.strictEqual(r.body.available, true);
        assert.strictEqual(r.body.live, true);
        assert.strictEqual(r.body.stream_id, 701);
        assert.deepStrictEqual(r.body.language, { code: 'es', name: 'Spanish', flag: '🇪🇸' });
        assert.strictEqual(r.body.target, undefined);
        assert.ok(Array.isArray(r.body.languages));
        const codes = r.body.languages.map((l) => l.code);
        for (const code of ['en', 'es', 'ja', 'fr']) assert.ok(codes.includes(code), `language list has ${code}`);
        assert.deepStrictEqual(r.body.lines[0], { id: 11, t: 2, text: 'Hola amigos', text_en: 'Hello friends', lang: 'es', at: '2026-12-19 10:00:00' });
        assert.strictEqual('text_to' in r.body.lines[0], false);
        assert.strictEqual(translateCalls.length, 0);
        assert.deepStrictEqual(speechCalls[0], { id: 701, after: 0, limit: 40 });

        // A viewer-chosen target translates each line through the cached batch with the speech context.
        r = await get('?to=fr');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.target, { code: 'fr', name: 'French', flag: '🇫🇷' });
        assert.deepStrictEqual(r.body.lines.map((l) => l.text_to), ['fr:Hola amigos', 'fr:Hello world']);
        assert.strictEqual(r.body.lines[0].text, 'Hola amigos');
        assert.strictEqual(r.body.lines[0].text_en, 'Hello friends');
        assert.strictEqual(translateCalls.length, 1);
        assert.deepStrictEqual(translateCalls[0].texts, ['Hola amigos', 'Hello world']);
        assert.deepStrictEqual(translateCalls[0].opts, { to: 'fr', context: 'speech' });

        // English reuses stored text_en and source English without any model call.
        translateCalls.length = 0;
        r = await get('?to=en');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.lines.map((l) => l.text_to), ['Hello friends', 'Hello world']);
        assert.strictEqual(translateCalls.length, 0);

        // Target equal to a line's own language reuses that line; only the other line is sent.
        translateCalls.length = 0;
        r = await get('?to=es');
        assert.deepStrictEqual(r.body.lines.map((l) => l.text_to), ['Hola amigos', 'es:Hello world']);
        assert.strictEqual(translateCalls.length, 1);
        assert.deepStrictEqual(translateCalls[0].texts, ['Hello world']);

        // Language codes normalize to lower-case (supported lang tags only).
        translateCalls.length = 0;
        r = await get('?to=JA');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.target.code, 'ja');
        assert.deepStrictEqual(translateCalls[0].opts, { to: 'ja', context: 'speech' });

        // Unavailable or failing translation returns null targets instead of invented words, and still 200.
        translateImpl = async () => rows.map(() => null);
        r = await get('?to=fr');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.lines.map((l) => l.text_to), [null, null]);
        translateImpl = async () => { throw new Error('model down'); };
        r = await get('?to=fr');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.lines.map((l) => l.text_to), [null, null]);

        // Unsupported/ambiguous targets are refused before any channel or speech read.
        for (const q of ['?to=xx', '?to=auto', '?to=', '?to=fr&to=en', '?to=french']) {
            const before = reads.user + reads.speech;
            r = await get(q);
            assert.strictEqual(r.status, 400, `${q} refused`);
            assert.deepStrictEqual(r.body, { error: 'Unsupported caption language' });
            assert.strictEqual(reads.user + reads.speech, before, `${q} makes no DB read`);
        }

        console.log('live captions translate: target languages, stored English reuse, refusals, null fallback');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        Object.assign(db, {
            get: saved.get, getSetting: saved.getSetting, getLiveStreamsByUserId: saved.getLiveStreamsByUserId,
            getTimelineSpeechSince: saved.getTimelineSpeechSince,
        });
        i18n.channelLanguage = saved.channelLanguage;
        i18n.translateMany = saved.translateMany;
        transcribe.available = saved.available;
        transcribe.multilingualModel = saved.multilingualModel;
    }
})().catch((err) => { console.error(err); process.exit(1); });
