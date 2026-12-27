'use strict';
// translateLines' per-line fallback (Live#1596 review): when the model's multi-line answer has the wrong number of
// lines, the callers that are not on a caption deadline still get each line, one call per line, at most 8.
//   - the recorder (server/ai/timeline-job.js) saves the English text of non-English speech once and never redoes it;
//   - chat auto-translate (translateMany, POST /api/i18n/translate-batch) must not lose the group, nor cool it down.
// The live-captions path opts out (perLineFallback: false); test/live-captions-translate.test.js covers that side.
const assert = require('assert');

const stubbed = new Map();
function installStub(rel, exports) {
    const id = require.resolve(rel);
    if (!stubbed.has(id)) stubbed.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports };
}

(async () => {
    const db = require('../server/db/database');
    const i18n = require('../server/i18n/translate');
    const aiService = require('../server/ai/ai-service');
    const saved = {
        get: db.get, run: db.run, getSetting: db.getSetting, getLiveStreams: db.getLiveStreams,
        getTimelineVodId: db.getTimelineVodId, addTimelineEvents: db.addTimelineEvents,
        channelLanguage: i18n.channelLanguage, structured: aiService.structured,
    };
    db.get = async () => undefined;
    db.run = async () => ({ changes: 1 });
    db.getSetting = async () => 'true';
    db.getTimelineVodId = async () => null;
    const stream = { id: 77, user_id: 9, is_live: 1, is_nsfw: 0 };
    db.getLiveStreams = async () => [stream];
    const written = [];
    db.addTimelineEvents = async (rows) => { written.push(...rows); return rows.length; };
    i18n.channelLanguage = async () => 'ja';

    // A model that drifts on every multi-line batch and answers single lines.
    const aiCalls = [];
    aiService.structured = async (wf, input) => {
        aiCalls.push({ wf, input });
        const text = String(input.text || '');
        if (text.includes('\n')) return { text: 'one drifted line' };
        return { text: `${input.to}:${text}` };
    };

    const speech = Array.from({ length: 10 }, (_, i) => `今日は配信を見てくれてありがとう その${i}`);
    let segments = [{ name: 'seg1.wav', path: 'seg1.wav', offsetSec: 30, endedAtMs: 0 }];
    installStub('../server/ai/ai-analysis', { async transcriptionEnabled() { return true; } });
    installStub('../server/ai/stream-audio', {
        isCapturing() { return true; },
        async startContinuousCapture() {},
        spooledStreamIds() { return []; },
        stopContinuousCapture() {},
        pendingSegments() { const s = segments; segments = []; return s; },
        discardSegment() {},
        purgeSpool() {},
        async stopAllCaptures() {},
    });
    installStub('../server/streaming/auto-title-sources', { enabled() { return false; }, sounds() {} });
    installStub('../server/ai/transcribe', {
        multilingualModel() { return true; },
        async transcribeWavDetailed() {
            return { ok: true, segments: speech.map((text, i) => ({ text, start: 30 + i, end: 30.5 + i })) };
        },
    });
    installStub('../server/ai/audio-events', { available() { return false; } });
    installStub('../server/streaming/recorder', { getActiveRecording() { return null; } });
    installStub('../server/streaming/audio-health', { drainPendingSettles() {}, noteSegment() {}, streamEnded() {} });
    installStub('../server/ai/vibe-voice', { onSpeech() { return Promise.resolve(); } });
    delete require.cache[require.resolve('../server/ai/timeline-job')];

    try {
        // Recorder ingest: a drifted batch still saves English for the first 8 lines, one call each.
        const job = require('../server/ai/timeline-job');
        await job.tick();
        await job.drained();    // tick starts each stream's drain and returns; drained() waits for them
        const rows = written.filter((r) => r.kind === 'speech');
        assert.strictEqual(rows.length, 10, 'every speech line is written');
        assert.ok(rows.every((r) => r.lang === 'ja'));
        assert.deepStrictEqual(rows.slice(0, 8).map((r) => r.text_en), speech.slice(0, 8).map((t) => `en:${t}`),
            'a drifted batch falls back to one call per line and saves the English text');
        assert.deepStrictEqual(rows.slice(8).map((r) => r.text_en), [undefined, undefined], 'the fallback is capped at 8 lines');
        assert.strictEqual(aiCalls.length, 1 + 8, `one batch call and at most 8 per-line calls (${aiCalls.length})`);
        assert.ok(aiCalls.slice(1).every((c) => c.input.from === 'ja' && c.input.to === 'en'));

        // Chat auto-translate (translateMany, default options as in server/i18n/routes.js): the group is not lost.
        aiCalls.length = 0;
        const chat = ['Bonjour tout le monde, comment allez-vous ce soir', 'Merci beaucoup pour le stream de ce soir'];
        const r1 = await i18n.translateMany(chat, { to: 'de', context: 'chat' });
        assert.deepStrictEqual(r1.map((x) => x && x.text), chat.map((t) => `de:${t}`), 'a drifted chat group still translates per line');
        assert.strictEqual(aiCalls.length, 3);
        // …and a later group for the same language is not paused, since the first one produced lines.
        aiCalls.length = 0;
        const r2 = await i18n.translateMany(['Ce soir on joue ensemble avec les amis'], { to: 'de', context: 'chat' });
        assert.strictEqual(r2[0] && r2[0].text, 'de:Ce soir on joue ensemble avec les amis');
        assert.strictEqual(aiCalls.length, 1, 'no cooldown after a group that produced lines');

        // The captions path opts out: a drifted batch makes one call and leaves the lines untranslated.
        aiCalls.length = 0;
        const cap = await i18n.translateLines(['Hola amigos, ¿cómo están todos?', 'Muy bien, gracias por venir hoy'], { from: 'es', to: 'it', perLineFallback: false });
        assert.deepStrictEqual(cap, [null, null]);
        assert.strictEqual(aiCalls.length, 1);

        console.log('translate line fallback: recorder ingest and chat batches survive a drifted answer (capped at 8), captions opt out');
    } finally {
        Object.assign(db, {
            get: saved.get, run: saved.run, getSetting: saved.getSetting, getLiveStreams: saved.getLiveStreams,
            getTimelineVodId: saved.getTimelineVodId, addTimelineEvents: saved.addTimelineEvents,
        });
        i18n.channelLanguage = saved.channelLanguage;
        aiService.structured = saved.structured;
        for (const [id, prev] of stubbed) { if (prev) require.cache[id] = prev; else delete require.cache[id]; }
    }
})().catch((err) => { console.error(err); process.exit(1); });
