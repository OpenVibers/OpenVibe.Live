'use strict';
// A batch the model answers with "nothing to translate" (live.translate's `unchanged`) is an answer, not a failure
// (Live#1596 recheck). translateMany pauses a target language for 5 s after a batch that produced nothing, for
// every viewer; counting `unchanged` as a failure meant one line the detector misplaced (a name, "jajaja", an
// English line in a Spanish-looking spelling) stopped chat auto-translate and live captions in that language for
// the next 5 s, and the lines asked for in that window were never translated (the chat client does not ask again,
// and the captions feed re-reads late lines from the cache only).
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    const i18n = require('../server/i18n/translate');
    const aiService = require('../server/ai/ai-service');
    const llm = require('../server/ai/llm');
    const saved = { get: db.get, run: db.run, getSetting: db.getSetting, structured: aiService.structured, isEnabled: llm.isEnabled };
    db.get = async () => undefined;
    db.run = async () => ({ changes: 1 });
    db.getSetting = async () => 'true';
    llm.isEnabled = async () => true;

    const calls = [];
    aiService.structured = async (wf, input) => {
        calls.push(input);
        const text = String(input.text || '');
        if (/jajaja/i.test(text)) return { unchanged: true };
        return { text: `${input.to}:${text}` };
    };

    try {
        for (const context of ['chat', 'speech']) {
            calls.length = 0;
            const to = context === 'chat' ? 'de' : 'it';
            // Batch 1: the model says the line needs no translation.
            const r1 = await i18n.translateMany(['jajaja que buena jugada amigos'], { to, context, froms: ['es'] });
            assert.strictEqual(calls.length, 1, `${context}: the first batch asks the model`);
            assert.ok(!r1[0] || !r1[0].text, `${context}: an unchanged line gets no invented text`);
            // Batch 2, right after: a real line in the same language must still be translated.
            const line = 'Hola amigos, gracias por venir al directo de hoy';
            const r2 = await i18n.translateMany([line], { to, context, froms: ['es'] });
            assert.strictEqual(calls.length, 2, `${context}: an unchanged answer does not pause the next batch`);
            assert.strictEqual(r2[0] && r2[0].text, `${to}:${line}`, `${context}: the next line is translated`);
            // The unchanged line is now answered from the cache, without a model call.
            const r3 = await i18n.translateMany(['jajaja que buena jugada amigos'], { to, context, froms: ['es'] });
            assert.strictEqual(calls.length, 2, `${context}: the unchanged verdict is cached`);
            assert.ok(r3[0] && r3[0].same === true, `${context}: a cached unchanged line reads as same`);
        }

        // A model that is down still pauses that language (the cooldown keeps its purpose).
        calls.length = 0;
        aiService.structured = async (wf, input) => { calls.push(input); throw new Error('down'); };
        await i18n.translateMany(['Bonjour à tous, merci pour le live de ce soir'], { to: 'pl', context: 'chat', froms: ['fr'] });
        await i18n.translateMany(['Une autre phrase en français pour le chat'], { to: 'pl', context: 'chat', froms: ['fr'] });
        assert.strictEqual(calls.length, 1, 'a failed batch still pauses that language for a few seconds');

        console.log('translate unchanged: a "nothing to translate" answer does not pause chat or captions translation');
    } finally {
        Object.assign(db, { get: saved.get, run: saved.run, getSetting: saved.getSetting });
        aiService.structured = saved.structured;
        llm.isEnabled = saved.isEnabled;
    }
})().catch((err) => { console.error(err); process.exit(1); });
