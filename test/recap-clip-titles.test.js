'use strict';
/**
 * The after-show report's write-up names only clips Media lists as public now (audit 12-24, the part #2045 left):
 *   - a template report whose "moment" line named a clip made private since is served with the line made again from
 *     the clips still shown, and with chat's busiest minutes when Media does not answer; public again, it comes back;
 *   - an AI report: the gone clip's title is out of the headline and summary, and its "moment" line is the template's,
 *     on the report page, the recording page, the Moments feed and the chat announcement;
 *   - the model is sent only the clip titles Media lists right before the call (none when Media is silent);
 *   - a report stored before clips were kept, and a gone clip whose title a shown one shares, are left as they are.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/recap-clip-titles.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const ts = (minsAgo) => new Date(Date.now() - minsAgo * 60000).toISOString().replace('T', ' ').slice(0, 19);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const chatReads = require('../server/chat/chat-reads');
    const media = require('../server/media-client');
    const visibility = require('../server/rundown/visibility');
    const recap = require('../server/recap/recap');
    const llm = require('../server/ai/llm');
    const ai = require('../server/ai/ai-service');

    const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
    await db.createUser({ username: `cliphost${run}`, email: null, password_hash: 'x', display_name: 'Clip Host', stream_key: `cliphost${run}`.padEnd(32, '0') });
    const host = Number((await db.get('SELECT id FROM users WHERE username = ?', [`cliphost${run}`])).id);
    const addStream = async (title, startedMins, endedMins) => Number((await db.run(
        `INSERT INTO streams (user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, end_reason, deliberate_end)
         VALUES (?, ?, 'irl', 'webrtc', 0, ?, ?, ?, 'streamer', 1) RETURNING id`,
        [host, title, ts(startedMins), ts(endedMins), (startedMins - endedMins) * 60])).lastInsertRowid);

    chatReads.streamStats = async () => ({ messages: 80, chatters: 6, sounds: 0 });
    chatReads.topChatters = async () => [];
    // Chat's busiest five minutes: 14 lines, the template's moment when no clip is shown.
    const snapshots = async (sid) => {
        for (const [m, c] of [[200, 3], [190, 14], [185, 2]]) await db.run('INSERT INTO viewer_snapshots (stream_id, viewer_count, chat_messages_5m, recorded_at) VALUES (?, ?, ?, ?)', [sid, 4, c, ts(m)]);
    };

    // Media: per stream, the clips it lists now; 'down' throws.
    const clipsOf = new Map();
    let clipReads = 0;
    let atRecheck = null;            // from this read on (the check right before the model), Media answers this
    media.listVods = async ({ stream_id }) => ({ vods: [{ id: Number(stream_id) + 9000, user_id: host, stream_id, visibility: 'public', status: 'ready', duration_seconds: 3600 }] });
    media.listClips = async ({ stream_id }) => {
        clipReads++;
        const now = atRecheck && clipReads > 1 ? atRecheck : clipsOf.get(Number(stream_id));
        if (now === 'down') throw new Error('Media is not answering');
        return { clips: now || [] };
    };
    const clip = (id, sid, title, views, extra = {}) => ({ id, stream_id: sid, title, visibility: 'public', view_count: views, ...extra });

    // ── A template report ──────────────────────────────────────────────────────
    const sidT = await addStream('Quiet night', 240, 180);
    await snapshots(sidT);
    const big = clip(701, sidT, 'Secret Plans', 40), small = clip(702, sidT, 'Cat on keys', 9);
    clipsOf.set(sidT, [big, small]);
    const t = await recap.buildRecap(sidT, { ai: false });
    assert.strictEqual(t.ai, false);
    assert.strictEqual(t.write.moment, 'Clip: Secret Plans', 'built: the most watched clip');

    await visibility.noteVodVisibility(sidT, 'public');
    const app = express();
    app.use('/api/recap', require('../server/recap/routes'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const get = async (sid) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/recap/${sid}`);
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    try {
        let shown = await get(sidT);
        assert.strictEqual(shown.status, 200, JSON.stringify(shown.json));
        assert.strictEqual(shown.json.recap.write.moment, 'Clip: Secret Plans');

        // Made private since: the line is made from the clip still shown, and the title is nowhere in the answer.
        clipsOf.set(sidT, [{ ...big, visibility: 'private' }, small]);
        shown = await get(sidT);
        assert.strictEqual(shown.status, 200);
        assert.strictEqual(shown.json.recap.write.moment, 'Clip: Cat on keys', 'the moment comes from the clips still shown');
        assert.ok(!JSON.stringify(shown.json).includes('Secret Plans'), 'the gone clip is not named anywhere');

        // Media does not answer: no clip is vouched for, so the line is chat's.
        clipsOf.set(sidT, 'down');
        shown = await get(sidT);
        assert.strictEqual(shown.status, 200);
        assert.strictEqual(shown.json.recap.write.moment, 'Chat hit 14 lines in five minutes.', 'an error is not read as "still public"');
        assert.ok(!JSON.stringify(shown.json).includes('Secret Plans'));

        // Public again: the stored report was not changed, so it shows again.
        clipsOf.set(sidT, [big, small]);
        assert.strictEqual((await get(sidT)).json.recap.write.moment, 'Clip: Secret Plans');
        const storedT = JSON.parse((await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [sidT])).json);
        assert.strictEqual(storedT.write.moment, 'Clip: Secret Plans', 'the stored row is left as it was');

        // ── An AI report ────────────────────────────────────────────────────────
        llm.isEnabled = async () => true;
        llm.withinBudget = async () => true;
        const sidA = await addStream('Build night', 170, 100);
        const win = clip(801, sidA, 'Big Win', 50), fail = clip(802, sidA, 'Epic fail', 20);
        clipsOf.set(sidA, [win, fail]);
        const sentFacts = [];
        ai.structured = async (_wf, { facts }) => {
            sentFacts.push(facts);
            return { headline: 'Big Win stole the show', summary: 'The "Big Win" clip went everywhere, then Epic fail.', moment: 'Clip of the night: Big Win', tags: ['chill'], grade: 'A' };
        };
        const a = await recap.buildRecap(sidA, { ai: true });
        assert.strictEqual(a.ai, true);
        assert.deepStrictEqual(sentFacts[0].clips, ['Big Win', 'Epic fail'], 'the model gets the public clips');
        await visibility.noteVodVisibility(sidA, 'public');

        clipsOf.set(sidA, [fail]);   // Big Win deleted since
        shown = await get(sidA);
        assert.strictEqual(shown.status, 200, JSON.stringify(shown.json));
        const w = shown.json.recap.write;
        assert.strictEqual(w.headline, 'a clip stole the show');
        assert.strictEqual(w.summary, 'The a clip clip went everywhere, then Epic fail.', 'the clip still shown keeps its name');
        assert.strictEqual(w.moment, 'Clip: Epic fail', 'a moment that named it is the template\'s, from the clips shown');
        assert.ok(!JSON.stringify(shown.json).includes('Big Win'), 'the report page does not name it');

        // The twin paths: the recording page, the Moments feed and the chat announcement.
        require('../server/media-proxy/hidden-streams').forUser = async () => ({ hidden: new Set(), complete: true, audiences: new Map() });
        const ctx = await require('../server/media-proxy/vods').contextRecap({ user: null }, { stream: { id: sidA }, streamer: { id: host } });
        assert.ok(ctx.recap, 'the recording page shows the report');
        assert.strictEqual(ctx.recap.headline, 'a clip stole the show');
        assert.strictEqual(ctx.recap.moment, 'Clip: Epic fail', 'the recording page\'s moment line');
        require('../server/media-proxy/recording-shown').streamShown = async () => true;
        const card = await require('../server/content/feed')._items.recapItem({ stream_id: sidA, user_id: host, json: (await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [sidA])).json, created_at: ts(90) });
        assert.ok(card, 'the feed shows the report');
        assert.ok(!card.title.includes('Big Win') && !card.excerpt.includes('Big Win'), 'the feed does not name it');
        const sent = [];
        require('../server/chat/chat-delivery').event = async (_to, frame) => { sent.push(frame.message); return { ok: true }; };
        await recap.announce(JSON.parse((await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [sidA])).json));
        assert.strictEqual(sent.length, 1, 'the report is announced');
        assert.ok(sent[0].includes('a clip stole the show') && !sent[0].includes('Big Win'), 'the announcement does not name it');

        // ── Right before the model: only what Media lists then ───────────────────
        clipsOf.set(sidA, [win, fail]);
        clipReads = 0;
        atRecheck = [fail];        // gathered with both; Big Win made private before the call
        await recap.buildRecap(sidA, { ai: true });
        assert.deepStrictEqual(sentFacts[sentFacts.length - 1].clips, ['Epic fail'], 'a clip gone since the gather is not sent to the model');
        clipReads = 0;
        atRecheck = 'down';
        await recap.buildRecap(sidA, { ai: true });
        assert.deepStrictEqual(sentFacts[sentFacts.length - 1].clips, [], 'Media silent: no titles are sent');
        atRecheck = null;

        // ── Left as they are ────────────────────────────────────────────────────
        const old = { stream: { id: 1 }, ai: true, write: { headline: 'Big Win night', summary: 's', moment: 'm', grade: 'B' } };
        assert.deepStrictEqual(recap.withoutGoneClips(old, []).write, old.write, 'a report from before clips were kept');
        const twin = { stream: { id: 1 }, ai: true, clips: [{ id: 1, title: 'Big Win' }, { id: 2, title: 'big win' }], write: { headline: 'Big Win night', summary: 's', moment: 'Big Win', grade: 'B' } };
        assert.deepStrictEqual(recap.withoutGoneClips(twin, [twin.clips[1]]).write, twin.write, 'a title a shown clip shares stays');
        // A template line is made again whatever the title: one too short to look for is not kept by chance.
        const short = { stream: { id: 1 }, ai: false, chat: { busiest_n: 0 }, clips: [{ id: 1, title: 'W' }], write: { headline: 'h', summary: 's', moment: 'Clip: W', grade: 'C' } };
        assert.strictEqual(recap.withoutGoneClips(short, []).write.moment, '', 'a template moment of a gone clip is made again');
    } finally {
        server.close();
    }

    quiet('recap clip titles: the write-up names only clips Media lists as public now');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
