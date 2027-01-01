'use strict';
/**
 * The after-show report's write-up names only clips Media lists as public now (audit 12-24, the part #2045 left):
 *   - a template report whose "moment" line named a clip made private since is served with the line made again from
 *     the clips still shown, and with chat's busiest minutes when Media does not answer; public again, it comes back;
 *   - an AI report: the gone clip's title is out of the headline and summary, and its "moment" line is the template's,
 *     on the report page, the recording page, the Moments feed and the chat announcement;
 *   - the model is sent only the clip titles Media lists right before the call (none when Media is silent);
 *   - an AI tag that named the gone clip is left out, and a one-letter title is looked for too (review of 6108536d);
 *   - the readers of the stored headline do the same: the crawler head and its Markdown twin, the report page's "more
 *     nights like this", the channel's list and the home's Discover list (a silent Media there: no title, not kept);
 *   - the Moments card is made from the report as stored after its waits: the AI's words removed meanwhile, no card;
 *   - so is every other reader (the report page, its "more", the channel list, Discover, the crawler head, the recording
 *     page): the AI's words removed while Media's clip list was asked are not served (review of 16c8ca15), nor those of
 *     a "more" row removed while the report page makes its last check of the stored versions (review of ed7db062), and
 *     the channel list waits on Media's clip lists only within its budget;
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
            return { headline: 'Big Win stole the show', summary: 'The "Big Win" clip went everywhere, then Epic fail.', moment: 'Clip of the night: Big Win', tags: ['Big Win', 'chill'], grade: 'A' };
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
        assert.deepStrictEqual(w.tags, ['chill'], 'a tag that named it is left out (printed as #big win)');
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

        // The crawler head of /recap/:id (and its Markdown twin, the same builder): title, description, snapshot.
        const seo = require('../server/seo/pages');
        seo._clearCache();
        const head = await seo._pageMeta(`/recap/${sidA}`);
        assert.ok(head && !head.unavailable, 'the crawler head is built');
        assert.ok(head.title.startsWith('a clip stole the show'), head.title);
        assert.ok(!JSON.stringify(head).includes('Big Win'), 'the crawler head does not name it');
        const twinPage = await require('../server/agent-pages').createAgentPages().renderPublicPage(`/recap/${sidA}`);
        assert.ok(twinPage && !JSON.stringify(twinPage).includes('Big Win'), 'the Markdown twin does not name it');

        // The other reports listed beside one: "more nights like this" on the template report's page.
        const other = await get(sidT);
        assert.strictEqual(other.status, 200);
        const moreA = (other.json.more || []).find((y) => Number(y.stream_id) === sidA);
        assert.ok(moreA, 'the AI report is listed beside the other one');
        assert.strictEqual(moreA.headline, 'a clip stole the show');
        assert.ok(!JSON.stringify(other.json).includes('Big Win'), '"more" does not name it');

        // The channel's list of reports.
        const listRes = await fetch(`http://127.0.0.1:${server.address().port}/api/recap/channel/cliphost${run}`);
        const list = await listRes.json();
        const listedA = (list.recaps || []).find((y) => Number(y.stream_id) === sidA);
        assert.ok(listedA, JSON.stringify(list));
        assert.strictEqual(listedA.headline, 'a clip stole the show');
        assert.ok(!JSON.stringify(list).includes('Big Win'), 'the channel list does not name it');

        // The home's Discover list (listRecentRecaps): checked now; Media silent or failing, no title and not kept.
        const recentOf = async (opts) => (await recap.listRecentRecaps(60, null, opts)).find((y) => Number(y.stream_id) === sidA);
        let lateCalls = 0;
        const onLate = () => { lateCalls++; };
        assert.strictEqual((await recentOf({ budgetMs: 2000, onLate })).headline, 'a clip stole the show');
        assert.strictEqual(lateCalls, 0, 'Media answered: the list may be kept');
        clipsOf.set(sidA, 'down');
        assert.strictEqual((await recentOf({ budgetMs: 2000, onLate })).headline, 'a clip stole the show', 'Media failing: no clip is vouched for');
        assert.strictEqual(lateCalls, 1, 'Media failing: the list is not kept');
        const hang = media.listClips;
        media.listClips = async ({ stream_id }) => (Number(stream_id) === sidA ? new Promise(() => {}) : hang({ stream_id }));
        assert.strictEqual((await recentOf({ budgetMs: 200, onLate })).headline, 'a clip stole the show', 'Media silent: no title, within the budget');
        assert.strictEqual(lateCalls, 2, 'Media silent: the list is not kept');
        media.listClips = hang;
        clipsOf.set(sidA, [win, fail]);
        assert.strictEqual((await recentOf({})).headline, 'Big Win stole the show', 'public again: named again');
        clipsOf.set(sidA, [fail]);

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

        // ── remove-during-feed-clips: the AI's words removed while the Moments card waits on Media's clip list ──
        const feedItems = require('../server/content/feed')._items;
        const sidR = await addStream('Removal night', 95, 60);
        const winR = clip(811, sidR, 'Big Win', 50), failR = clip(812, sidR, 'Epic fail', 20);
        clipsOf.set(sidR, [winR, failR]);
        assert.strictEqual((await recap.buildRecap(sidR, { ai: true })).ai, true);
        await visibility.noteVodVisibility(sidR, 'public');
        const rowR = async () => db.get('SELECT stream_id, user_id, json, created_at FROM stream_recaps WHERE stream_id = ?', [sidR]);
        // Unchanged, both clips public: one AI card, the clip named.
        let cardR = await feedItems.recapItem(await rowR());
        assert.ok(cardR && cardR.ai === true, 'unchanged: the AI card is shown');
        assert.strictEqual(cardR.title, 'Big Win stole the show');
        // Only the clip removed: the card is there, scrubbed.
        clipsOf.set(sidR, [failR]);
        cardR = await feedItems.recapItem(await rowR());
        assert.ok(cardR, 'a gone clip alone leaves the card');
        assert.strictEqual(cardR.title, 'a clip stole the show');
        assert.ok(!cardR.excerpt.includes('Big Win'));
        // Both clips public, Media's clip list held while the card is made; the streamer removes the AI's words meanwhile.
        clipsOf.set(sidR, [winR, failR]);
        const listed = media.listClips;
        let letGo; const gate = new Promise((ok) => { letGo = ok; });
        let asked; const clipsAsked = new Promise((ok) => { asked = ok; });
        media.listClips = async (q) => {
            if (Number(q.stream_id) === sidR && asked) { const tell = asked; asked = null; tell(); await gate; }
            return listed(q);
        };
        try {
            const pending = feedItems.recapItem(await rowR());
            await clipsAsked;
            assert.strictEqual(await recap.dropAiWriteup(sidR, host), 'removed', 'the streamer presses the button meanwhile');
            letGo();
            assert.strictEqual(await pending, null, 'no AI card from the removed words');
        } finally { media.listClips = listed; letGo(); }

        // ── remove-during-waits (review of 16c8ca15): every other reader of the stored report, held at its clip-list ask ──
        // The AI report is made again, the reader is started and held at Media's clip list for sidR, the streamer removes the
        // AI's words meanwhile, then Media answers: nothing served is made from the removed words.
        const AI_WORDS = 'Big Win stole the show';
        const channelUrl = `http://127.0.0.1:${server.address().port}/api/recap/channel/cliphost${run}`;
        const duringAsk = async (start) => {
            clipsOf.set(sidR, [winR, failR]);
            assert.strictEqual((await recap.buildRecap(sidR, { ai: true })).ai, true, 'the AI report is made again');
            const listedNow = media.listClips;
            let release; const held = new Promise((ok) => { release = ok; });
            let asked; const askedP = new Promise((ok) => { asked = ok; });
            media.listClips = async (q) => {
                if (Number(q.stream_id) === sidR && asked) { const tell = asked; asked = null; tell(); await held; }
                return listedNow(q);
            };
            try {
                const pending = start();
                await askedP;
                assert.strictEqual(await recap.dropAiWriteup(sidR, host), 'removed', 'the streamer presses the button meanwhile');
                release();
                return await pending;
            } finally { media.listClips = listedNow; release(); }
        };
        const itemR = (rows) => (rows || []).find((y) => Number(y.stream_id) === sidR);
        // The report page itself: made again from the stored version after the removal.
        const pageR = await duringAsk(() => get(sidR));
        assert.strictEqual(pageR.status, 200, JSON.stringify(pageR.json));
        assert.strictEqual(pageR.json.recap.ai, false, 'the report page serves the report as stored after the wait');
        assert.ok(!JSON.stringify(pageR.json.recap).includes(AI_WORDS), 'the report page does not serve the removed AI headline');
        // The channel's list.
        const chanR = await duringAsk(async () => { const res = await fetch(channelUrl); return { cache: res.headers.get('cache-control'), json: await res.json() }; });
        const chanItem = itemR(chanR.json.recaps);
        assert.ok(!chanItem || !chanItem.headline.includes(AI_WORDS), 'the channel list does not serve the removed AI headline');
        if (!chanItem) assert.ok(!/public/.test(chanR.cache), 'a list left short is not kept publicly');
        // "More nights like this" beside another report.
        const moreR = await duringAsk(async () => { const res = await fetch(`http://127.0.0.1:${server.address().port}/api/recap/${sidT}`); return { cache: res.headers.get('cache-control'), json: await res.json() }; });
        const moreItem = itemR(moreR.json.more);
        assert.ok(!moreItem || !moreItem.headline.includes(AI_WORDS), '"more" does not serve the removed AI headline');
        if (!moreItem) assert.ok(!/public/.test(moreR.cache), 'a "more" left short is not kept publicly');

        // ── remove-during-final-version-read (review of ed7db062): the report page of sidT held at its last check of the
        // stored versions, after "more" was made with sidR in it. The hold is at the entry of that check (settledNow, or
        // unchangedSince where there is no batch check): a change made then must still be seen by it.
        const finalRead = async (during) => {
            clipsOf.set(sidR, [winR, failR]);
            assert.strictEqual((await recap.buildRecap(sidR, { ai: true })).ai, true, 'the AI report is made again');
            const saved = {};
            let release; const held = new Promise((ok) => { release = ok; });
            let reached; const reachedP = new Promise((ok) => { reached = ok; });
            let entries = 0;
            for (const name of ['settledNow', 'unchangedSince']) {
                if (typeof recap[name] !== 'function') continue;
                saved[name] = recap[name];
                recap[name] = async (stored, ...rest) => {
                    if (stored && Number(stored.id) === sidT) {
                        entries++;
                        if (reached) { const tell = reached; reached = null; tell(); await held; }
                    }
                    return saved[name](stored, ...rest);
                };
            }
            try {
                const pending = fetch(`http://127.0.0.1:${server.address().port}/api/recap/${sidT}`)
                    .then(async (res) => ({ status: res.status, cache: res.headers.get('cache-control') || '', json: await res.json() }));
                await reachedP;
                await during();
                release();
                return { ...(await pending), entries };
            } finally { Object.assign(recap, saved); release(); }
        };
        // No change while held: sidR stays in "more" with its AI headline.
        const keepF = await finalRead(async () => {});
        assert.strictEqual(keepF.status, 200, JSON.stringify(keepF.json));
        assert.ok(itemR(keepF.json.more), 'unchanged: the report is in "more"');
        assert.strictEqual(itemR(keepF.json.more).headline, AI_WORDS, 'unchanged: "more" keeps the AI headline');
        // The AI's words of sidR removed while held: "more" leaves it out (or shows its stats headline), and a "more" left
        // short is not kept publicly.
        const dropF = await finalRead(async () => { assert.strictEqual(await recap.dropAiWriteup(sidR, host), 'removed'); });
        assert.strictEqual(dropF.status, 200, JSON.stringify(dropF.json));
        const dropItem = itemR(dropF.json.more);
        assert.ok(!dropItem || !dropItem.headline.includes(AI_WORDS), '"more" does not serve the headline removed during the last check');
        if (!dropItem) assert.ok(!/public/.test(dropF.cache), 'a "more" left short at the last check is not kept publicly');
        // sidT itself rewritten while held: the report is made again from its new version.
        const rowT = await db.get('SELECT json FROM stream_recaps WHERE stream_id = ?', [sidT]);
        const changedF = await finalRead(async () => {
            const j = JSON.parse(rowT.json);
            j.write.headline = 'Quiet night, written again';
            await db.run('UPDATE stream_recaps SET json = ? WHERE stream_id = ?', [JSON.stringify(j), sidT]);
        });
        try {
            assert.strictEqual(changedF.status, 200, JSON.stringify(changedF.json));
            assert.strictEqual(changedF.json.recap.write.headline, 'Quiet night, written again', 'a report changed at the last check is made again from its new version');
            assert.ok(changedF.entries >= 2, 'the last check ran again for the new version');
        } finally { await db.run('UPDATE stream_recaps SET json = ? WHERE stream_id = ?', [rowT.json, sidT]); }
        // The home's Discover list.
        let discoverCut = 0;
        const discoverR = itemR(await duringAsk(() => recap.listRecentRecaps(60, null, { budgetMs: 2000, onLate: () => { discoverCut++; } })));
        assert.ok(!discoverR || !discoverR.headline.includes(AI_WORDS), 'Discover does not serve the removed AI headline');
        if (!discoverR) assert.ok(discoverCut > 0, 'a Discover list left short is not kept');
        // The crawler head (and so its Markdown twin).
        seo._clearCache();
        const headR = await duringAsk(() => seo._pageMeta(`/recap/${sidR}`));
        assert.ok(headR, 'the crawler head is built');
        assert.ok(!JSON.stringify(headR).includes(AI_WORDS), 'the crawler head does not serve the removed AI headline');
        // The recording page's report line.
        const ctxR = await duringAsk(() => require('../server/media-proxy/vods').contextRecap({ user: null }, { stream: { id: sidR }, streamer: { id: host } }));
        assert.ok(!ctxR.recap || !JSON.stringify(ctxR.recap).includes(AI_WORDS), 'the recording page does not serve the removed AI headline');

        // The channel's list waits on Media's clip lists only within its budget: one not answered is shown without the
        // clip titles and the list is not kept publicly (it waited up to CLIP_CHECK_MS a part before).
        clipsOf.set(sidR, [winR, failR]);
        assert.strictEqual((await recap.buildRecap(sidR, { ai: true })).ai, true);
        const answering = media.listClips;
        let unhang; const hung = new Promise((ok) => { unhang = ok; });
        media.listClips = async (q) => { if (Number(q.stream_id) === sidR) await hung; return answering(q); };
        let guard;
        try {
            const tooLong = new Promise((ok) => { guard = setTimeout(ok, 4000, 'too long'); });
            const res = await Promise.race([fetch(channelUrl), tooLong]);
            assert.notStrictEqual(res, 'too long', 'the channel list answers within its budget while Media is silent');
            const body = await res.json();
            assert.ok(!/public/.test(res.headers.get('cache-control')), 'a list whose headlines Media did not answer for is not kept publicly');
            const silentItem = itemR(body.recaps);
            assert.ok(silentItem, 'the report is listed');
            assert.strictEqual(silentItem.headline, 'a clip stole the show', 'Media silent: no clip title');
        } finally { clearTimeout(guard); media.listClips = answering; unhang(); }

        // ── Left as they are ────────────────────────────────────────────────────
        const old = { stream: { id: 1 }, ai: true, write: { headline: 'Big Win night', summary: 's', moment: 'm', grade: 'B' } };
        assert.deepStrictEqual(recap.withoutGoneClips(old, []).write, old.write, 'a report from before clips were kept');
        const twin = { stream: { id: 1 }, ai: true, clips: [{ id: 1, title: 'Big Win' }, { id: 2, title: 'big win' }], write: { headline: 'Big Win night', summary: 's', moment: 'Big Win', grade: 'B' } };
        assert.deepStrictEqual(recap.withoutGoneClips(twin, [twin.clips[1]]).write, twin.write, 'a title a shown clip shares stays');
        // A template line is made again whatever the title: one too short to look for is not kept by chance.
        const short = { stream: { id: 1 }, ai: false, chat: { busiest_n: 0 }, clips: [{ id: 1, title: 'W' }], write: { headline: 'h', summary: 's', moment: 'Clip: W', grade: 'C' } };
        assert.strictEqual(recap.withoutGoneClips(short, []).write.moment, '', 'a template moment of a gone clip is made again');
        // An AI write-up: a one-letter title is looked for too, in the moment, the headline, the summary and the tags.
        const shortAi = { stream: { id: 1 }, ai: true, chat: { busiest_n: 0 }, clips: [{ id: 1, title: 'W' }], write: { headline: 'W won it', summary: 'Then "W" again.', moment: 'Clip: W', tags: ['W', 'chill'], grade: 'C' } };
        const shortOut = recap.withoutGoneClips(shortAi, []).write;
        assert.strictEqual(shortOut.moment, '', 'an AI moment naming a one-letter clip is the template\'s');
        assert.strictEqual(shortOut.headline, 'a clip won it');
        assert.strictEqual(shortOut.summary, 'Then a clip again.');
        assert.deepStrictEqual(shortOut.tags, ['chill']);
        // A title is looked for as written: "A.B" is not a pattern that also finds "AxB"; one with no letter or digit says nothing.
        const dotted = { stream: { id: 1 }, ai: true, clips: [{ id: 1, title: 'A.B' }, { id: 2, title: '!!' }], write: { headline: 'A.B and AxB !!', summary: 's', moment: 'm', grade: 'B' } };
        assert.strictEqual(recap.withoutGoneClips(dotted, []).write.headline, 'a clip and AxB !!');
    } finally {
        server.close();
    }

    quiet('recap clip titles: the write-up names only clips Media lists as public now');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
