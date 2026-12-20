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
    const aiService = require('../server/ai/ai-service');
    const saved = {
        get: db.get, run: db.run, getSetting: db.getSetting, getLiveStreamsByUserId: db.getLiveStreamsByUserId,
        getTimelineSpeechSince: db.getTimelineSpeechSince, channelLanguage: i18n.channelLanguage,
        translateMany: i18n.translateMany, available: transcribe.available, multilingualModel: transcribe.multilingualModel,
        structured: aiService.structured,
    };
    const rows = [
        { id: 11, start_sec: 2, text: 'Hola amigos', text_en: 'Hello friends', lang: 'es', created_at: '2026-12-19 10:00:00' },
        { id: 12, start_sec: 5, text: 'Hello world', text_en: null, lang: 'en', created_at: '2026-12-19 10:00:05' },
    ];
    const reads = { user: 0, speech: 0 };
    const speechCalls = [];
    db.get = async () => { reads.user++; return { id: 5, username: 'alice' }; };
    db.run = async () => ({ changes: 1 });
    db.getSetting = async () => 'true';
    db.getLiveStreamsByUserId = async () => [{ id: 701 }];
    let speechRows = rows;
    db.getTimelineSpeechSince = async (id, after, limit) => { reads.speech++; speechCalls.push({ id, after, limit }); return speechRows; };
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
        assert.deepStrictEqual(translateCalls[0].opts, { to: 'fr', context: 'speech', froms: ['es', 'en'] });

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
        assert.deepStrictEqual(translateCalls[0].opts, { to: 'ja', context: 'speech', froms: ['es', 'en'] });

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

        // An implicit HEAD is a header probe: it never starts model translation.
        translateCalls.length = 0;
        const head = await fetch(`${base}/api/chat-ai/live-captions/alice?to=fr`, { method: 'HEAD' });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(translateCalls.length, 0, 'HEAD starts no translation');

        // Exercise the real batch helper: known short source languages reach translation, overlapping polls
        // coalesce, warm reads hit the cache, drifted batches stay bounded, failed batches cool down, and a slow
        // model cannot hold the caption response past its deadline.
        i18n.translateMany = saved.translateMany;
        const aiCalls = [];
        let aiImpl = async (_wf, input) => {
            const lines = String(input.text || '').split('\n');
            return { text: lines.map((line) => `${input.to}:${line}`).join('\n') };
        };
        aiService.structured = async (wf, input) => { aiCalls.push({ wf, input }); return await aiImpl(wf, input); };

        speechRows = [{ id: 31, start_sec: 1, text: 'de nada', text_en: null, lang: 'es', created_at: '2026-12-19 10:00:00' }];
        aiCalls.length = 0;
        r = await get('?to=fr');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.lines[0].text_to, 'fr:de nada', 'short Spanish line with a stored lang translates');
        assert.strictEqual(aiCalls.length, 1);
        assert.strictEqual(aiCalls[0].input.from, 'es', 'the stored source language is used');
        r = await get('?to=fr');
        assert.strictEqual(r.body.lines[0].text_to, 'fr:de nada');
        assert.strictEqual(aiCalls.length, 1, 'warm cache adds no model call');

        speechRows = [{ id: 32, start_sec: 2, text: 'Hola, ¿cómo estás? Muy bien gracias amigo', text_en: null, lang: 'es', created_at: '2026-12-19 10:00:00' }];
        aiCalls.length = 0;
        aiImpl = async (_wf, input) => {
            await new Promise((resolve) => { const t = setTimeout(resolve, 80); if (t.unref) t.unref(); });
            return { text: String(input.text || '').split('\n').map((line) => `${input.to}:${line}`).join('\n') };
        };
        const [p1, p2] = await Promise.all([get('?to=fr'), get('?to=fr')]);
        assert.strictEqual(p1.status, 200); assert.strictEqual(p2.status, 200);
        assert.strictEqual(p1.body.lines[0].text_to, 'fr:Hola, ¿cómo estás? Muy bien gracias amigo');
        assert.strictEqual(p2.body.lines[0].text_to, p1.body.lines[0].text_to);
        assert.strictEqual(aiCalls.length, 1, 'overlapping polls share one model batch');

        const longLines = Array.from({ length: 18 }, (_, i) => ({
            id: 100 + i, start_sec: i, text: `Hola amigos ${String(i).padStart(2, '0')} ${'x'.repeat(144)}`.padEnd(160, 'x'),
            text_en: null, lang: 'es', created_at: '2026-12-19 10:00:00',
        }));
        assert.ok(longLines.every((l) => l.text.length === 160));
        speechRows = longLines;
        aiCalls.length = 0;
        aiImpl = async () => ({ text: 'one drifted line' });
        r = await get('?to=fr');
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.lines.every((l) => l.text_to === null), 'a drifted batch leaves lines untranslated');
        assert.ok(aiCalls.length <= 3, `drifted 18-line batch stays at one call per group (${aiCalls.length})`);

        speechRows = [{ id: 200, start_sec: 3, text: 'Buenas noches amigos del canal', text_en: null, lang: 'es', created_at: '2026-12-19 10:00:00' }];
        aiCalls.length = 0;
        aiImpl = async () => { throw new Error('model down'); };
        r = await get('?to=fr');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.lines[0].text_to, null);
        assert.strictEqual(aiCalls.length, 1);
        r = await get('?to=fr');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.lines[0].text_to, null);
        assert.strictEqual(aiCalls.length, 1, 'a failed batch is not retried immediately');

        speechRows = [{ id: 201, start_sec: 4, text: 'Hola a todos los amigos presentes', text_en: null, lang: 'es', created_at: '2026-12-19 10:00:00' }];
        aiCalls.length = 0;
        aiImpl = async () => {
            await new Promise((resolve) => { const t = setTimeout(resolve, 3000); if (t.unref) t.unref(); });
            return { text: 'too late' };
        };
        const started = Date.now();
        r = await get('?to=fr');
        const elapsed = Date.now() - started;
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.lines[0].text_to, null, 'a slow model leaves targets null at the deadline');
        assert.ok(elapsed < 1800, `caption response obeys its deadline (${elapsed} ms)`);
        // Let the timed-out background promise settle before the process exits.
        await new Promise((resolve) => setTimeout(resolve, 10));

        console.log('live captions translate: target languages, stored English reuse, refusals, null fallback, coalescing and deadlines');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        Object.assign(db, {
            get: saved.get, run: saved.run, getSetting: saved.getSetting, getLiveStreamsByUserId: saved.getLiveStreamsByUserId,
            getTimelineSpeechSince: saved.getTimelineSpeechSince,
        });
        i18n.channelLanguage = saved.channelLanguage;
        i18n.translateMany = saved.translateMany;
        transcribe.available = saved.available;
        transcribe.multilingualModel = saved.multilingualModel;
        aiService.structured = saved.structured;
    }
})().catch((err) => { console.error(err); process.exit(1); });
