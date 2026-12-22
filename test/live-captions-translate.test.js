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
        getTimelineSpeechSince: db.getTimelineSpeechSince, getTimelineSpeechUpTo: db.getTimelineSpeechUpTo, channelLanguage: i18n.channelLanguage,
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
    let recentRows = [];
    const recentCalls = [];
    db.getTimelineSpeechUpTo = async (id, upTo, limit) => { reads.speech++; recentCalls.push({ id, upTo, limit }); return recentRows; };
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
        assert.deepStrictEqual(translateCalls[0].opts, { to: 'fr', context: 'speech', froms: ['es', 'en'], perLineFallback: false });
        assert.deepStrictEqual(r.body.revised, [], 'after=0 has nothing to revise');
        assert.strictEqual(recentCalls.length, 0, 'after=0 re-reads nothing');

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
        assert.deepStrictEqual(translateCalls[0].opts, { to: 'ja', context: 'speech', froms: ['es', 'en'], perLineFallback: false });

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

        // A down model cools down per language: a new line joining the batch does not call it again (Live#1596
        // follow-up: the cooldown used to be keyed by the batch's lines, so every new line meant a fresh call).
        speechRows = [{ id: 200, start_sec: 3, text: 'Buenas noches amigos del canal', text_en: null, lang: 'es', created_at: '2026-12-19 10:00:00' }];
        aiCalls.length = 0;
        aiImpl = async () => { throw new Error('model down'); };
        r = await get('?to=de');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.lines[0].text_to, null);
        assert.strictEqual(aiCalls.length, 1);
        r = await get('?to=de');
        assert.strictEqual(r.body.lines[0].text_to, null);
        assert.strictEqual(aiCalls.length, 1, 'a failed batch is not retried immediately');
        speechRows = [...speechRows, { id: 202, start_sec: 6, text: 'Ahora vamos a jugar otra partida', text_en: null, lang: 'es', created_at: '2026-12-19 10:00:06' }];
        r = await get('?to=de');
        assert.deepStrictEqual(r.body.lines.map((l) => l.text_to), [null, null]);
        assert.strictEqual(aiCalls.length, 1, 'a new line joining the batch does not call a down model again');

        // A normal model answer slower than the old 1 s deadline lands on the line's first poll (the client polls
        // ?after=<last id>, so this is the only time the line is sent in `lines`).
        speechRows = [{ id: 250, start_sec: 7, text: 'Gracias a todos por estar aquí esta noche', text_en: null, lang: 'es', created_at: '2026-12-19 10:00:07' }];
        aiCalls.length = 0;
        aiImpl = async (_wf, input) => {
            await new Promise((resolve) => { const t = setTimeout(resolve, 1200); if (t.unref) t.unref(); });
            return { text: `${input.to}:${input.text}` };
        };
        r = await get('?to=it');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.lines[0].text_to, 'it:Gracias a todos por estar aquí esta noche', 'a 1.2 s model answer is not cut off');
        assert.strictEqual(aiCalls.length, 1);

        // Past the deadline, the line answers null; the model call goes on, and the next poll (?after=) resends the
        // late translation in `revised` from the cache, with no new model call.
        const line = { id: 300, start_sec: 9, text: 'Hola a todos los amigos presentes', text_en: null, lang: 'es', created_at: '2026-12-19 10:00:09' };
        speechRows = [line];
        aiCalls.length = 0;
        let release = null;
        const answered = new Promise((resolve) => { release = resolve; });
        aiImpl = async (_wf, input) => { await answered; return { text: `${input.to}:${input.text}` }; };
        process.env.LIVE_CAPTION_DEADLINE_MS = '100';
        const started = Date.now();
        try {
            r = await get('?to=pt');
        } finally {
            delete process.env.LIVE_CAPTION_DEADLINE_MS;
        }
        const elapsed = Date.now() - started;
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.lines[0].text_to, null, 'a slow model leaves targets null at the deadline');
        assert.ok(elapsed < 1500, `caption response obeys its deadline (${elapsed} ms)`);
        release();
        // Join the same in-flight job (same lines, target and options) to wait for it to fill the cache.
        await i18n.translateMany([line.text], { to: 'pt', context: 'speech', froms: ['es'], perLineFallback: false });
        assert.strictEqual(aiCalls.length, 1);
        speechRows = [];
        recentRows = [line, { id: 299, start_sec: 8, text: 'Olá pessoal', text_en: null, lang: 'pt', created_at: '2026-12-19 10:00:08' }];
        recentCalls.length = 0;
        r = await get('?to=pt&after=300');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.lines, []);
        assert.deepStrictEqual(recentCalls, [{ id: 701, upTo: 300, limit: 10 }]);
        assert.deepStrictEqual(r.body.revised, [{ id: 300, text_to: 'pt:Hola a todos los amigos presentes' }],
            'the late translation is resent; a same-language line needed no model and is not');
        assert.strictEqual(aiCalls.length, 1, 'resending reads the cache only');
        // Lines still uncached are not resent, and re-reading them starts no model call.
        recentRows = [{ id: 301, start_sec: 10, text: 'Nadie ha traducido esta frase todavía', text_en: null, lang: 'es', created_at: '2026-12-19 10:00:10' }];
        r = await get('?to=pt&after=301');
        assert.deepStrictEqual(r.body.revised, []);
        assert.strictEqual(aiCalls.length, 1);
        // Without ?to= nothing is re-read and the response keeps its old shape.
        recentCalls.length = 0;
        r = await get('?after=300');
        assert.strictEqual('revised' in r.body, false);
        assert.strictEqual(recentCalls.length, 0);

        console.log('live captions translate: target languages, stored English reuse, refusals, null fallback, coalescing, per-language cooldown, deadlines and late resends');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        Object.assign(db, {
            get: saved.get, run: saved.run, getSetting: saved.getSetting, getLiveStreamsByUserId: saved.getLiveStreamsByUserId,
            getTimelineSpeechSince: saved.getTimelineSpeechSince, getTimelineSpeechUpTo: saved.getTimelineSpeechUpTo,
        });
        i18n.channelLanguage = saved.channelLanguage;
        i18n.translateMany = saved.translateMany;
        transcribe.available = saved.available;
        transcribe.multilingualModel = saved.multilingualModel;
        aiService.structured = saved.structured;
    }
})().catch((err) => { console.error(err); process.exit(1); });
