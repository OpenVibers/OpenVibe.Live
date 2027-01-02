'use strict';

// Captions on each place, in the Restream tab (OpenRestream OPENRE_CAPTIONS): for a person whose places are on
// OpenRestream, /api/restream/destinations answers each place's switch and language only while OpenRestream answers
// them (captions on there), sends the switch, the language and YouTube's caption address in its fields, never answers
// the address, and passes on OpenRestream's refusal of a place that takes none in its words. Off there, or a person on
// Live's own restreaming: nothing changes and nothing is sent. OpenRestream is test/helpers/openre-destinations-fake.js.

const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_RESTREAM_BY = 'person';
const quiet = console.log;
const logged = [];
console.log = (...a) => logged.push(a.join(' '));
console.warn = console.log;
console.error = console.log;

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => { req.user = await db.getUserById(901); next(); };
const fake = require('./helpers/openre-destinations-fake');

const ADDRESS = 'https://upload.youtube.com/closedcaption?cid=abcd-efgh-ijkl-mnop';

let server;
(async () => {
    await db.initDb();
    const off = fake.install();
    const { slotId, ids } = await fake.person();
    await off.move(slotId);
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = 901");

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const api = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/restream${path}`, {
            method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        return { status: r.status, text, body: JSON.parse(text) };
    };
    const list = () => api('GET', `/destinations?managed_stream_id=${slotId}`);
    const byId = (answer, id) => answer.body.destinations.find((d) => d.id === id);

    // ── Captions off at OpenRestream: no switch, nothing sent ─────────────────────────
    const before = await list();
    assert.strictEqual(before.status, 200);
    assert.ok(before.body.destinations.every((d) => !('captions' in d) && !('has_captions_url' in d)), 'off there: no place has a switch');
    assert.strictEqual('captions' in before.body, false, 'and no languages');
    const plain = await api('PUT', `/destinations/${ids.twitch}`, { name: 'Twitch', captions: true, captions_lang: 'en' });
    assert.strictEqual(plain.status, 200);
    assert.deepStrictEqual(off.calls.filter((c) => c.update).pop().body, { name: 'Twitch' }, 'off there: the switch is not sent');
    quiet('  ✓ captions off at OpenRestream: no switch, nothing sent');

    // ── Captions on at OpenRestream: every place says off, with the languages ─────────
    const ore = fake.install({ captions: true });
    await ore.move(slotId);
    const on = await list();
    assert.strictEqual(on.status, 200);
    assert.strictEqual(on.body.destinations.length, 6);
    for (const d of on.body.destinations) assert.deepStrictEqual([d.captions, d.captions_lang, d.has_captions_url], [false, null, false], `${d.name}: off until its person turns it on`);
    assert.strictEqual(on.body.captions.lang, 'en', 'the channel\'s language comes first');
    assert.ok(on.body.captions.langs.some((l) => l.code === 'es' && l.name === 'Spanish'), 'the languages, with their names');
    const twitch = byId(on, ids.twitch);
    const there = (name) => [...ore.dests.values()].find((d) => d.name === name);   // the place as OpenRestream keeps it

    // ── The switch on Twitch: turned on in the channel's language ─────────────────────
    const tw = await api('PUT', `/destinations/${twitch.id}`, { captions: true });
    assert.strictEqual(tw.status, 200);
    assert.deepStrictEqual(ore.calls.filter((c) => c.update).pop().body, { captions: true, captions_lang: 'en' }, 'OpenRestream gets the switch and the language, as a boolean');
    assert.deepStrictEqual([tw.body.destination.captions, tw.body.destination.captions_lang], [true, 'en']);
    const es = await api('PUT', `/destinations/${twitch.id}`, { captions: true, captions_lang: 'es' });
    assert.deepStrictEqual([es.status, es.body.destination.captions_lang], [200, 'es'], 'another language');
    const kept = await api('PUT', `/destinations/${twitch.id}`, { captions: true });
    assert.deepStrictEqual(ore.calls.filter((c) => c.update).pop().body, { captions: true }, 'its own language is kept, not the channel\'s');
    assert.strictEqual(kept.body.destination.captions_lang, 'es');
    const badLang = await api('PUT', `/destinations/${twitch.id}`, { captions: true, captions_lang: 'not a language' });
    assert.deepStrictEqual([badLang.status, badLang.body.error], [400, 'Choose the language you speak on stream.']);
    // A language with a script and a region, as OpenRestream takes it: renaming the place resubmits it unchanged.
    const hant = await api('PUT', `/destinations/${twitch.id}`, { captions: true, captions_lang: 'zh-Hant-TW' });
    assert.deepStrictEqual([hant.status, hant.body.destination?.captions_lang], [200, 'zh-Hant-TW'], 'a script and a region');
    const desk = await api('PUT', `/destinations/${twitch.id}`, { name: 'Desk', captions: true, captions_lang: 'zh-Hant-TW' });
    assert.deepStrictEqual([desk.status, desk.body.destination?.name, desk.body.destination?.captions_lang], [200, 'Desk', 'zh-Hant-TW'],
        'renamed: the saved language goes back as it was and is taken');
    const br = await api('PUT', `/destinations/${twitch.id}`, { name: 'Twitch', captions: true, captions_lang: 'pt-br' });
    assert.deepStrictEqual(ore.calls.filter((c) => c.update).pop().body.captions_lang, 'pt-BR', 'sent in its usual form');
    assert.deepStrictEqual([br.status, br.body.destination.captions_lang, there('Twitch').captions_lang], [200, 'pt-BR', 'pt-BR'], 'pt-BR saved on both sides');
    const offAgain = await api('PUT', `/destinations/${twitch.id}`, { captions: false });
    assert.deepStrictEqual([offAgain.status, offAgain.body.destination.captions], [200, false], 'and off again');
    quiet('  ✓ a place\'s switch and language go to OpenRestream');

    // ── YouTube's caption address: sent once, never answered ──────────────────────────
    const yt = await api('PUT', `/destinations/${ids.youtube}`, { captions: true, captions_lang: 'en', captions_url: ` ${ADDRESS} ` });
    assert.strictEqual(yt.status, 200);
    assert.deepStrictEqual(ore.calls.filter((c) => c.update).pop().body, { captions: true, captions_lang: 'en', captions_url: ADDRESS });
    assert.deepStrictEqual([yt.body.destination.has_captions_url, 'captions_url' in yt.body.destination], [true, false], 'kept there, never shown');
    const again = await list();
    assert.strictEqual(byId(again, ids.youtube).has_captions_url, true);
    assert.ok(!again.text.includes('closedcaption') && !yt.text.includes('closedcaption'), 'the address is in no answer');
    const wrong = await api('PUT', `/destinations/${ids.youtube}`, { captions_url: 'https://example.test/captions' });
    assert.deepStrictEqual([wrong.status, wrong.body.error], [400, 'captions_url is the captions ingestion URL YouTube Studio shows for "POST captions to URL" (https://upload.youtube.com/…)'],
        'OpenRestream checks the address, in its words');
    const keep = await api('PUT', `/destinations/${ids.youtube}`, { captions: true, captions_url: '' });
    assert.deepStrictEqual([keep.status, keep.body.destination.has_captions_url], [200, true], 'left blank: the saved address stays');
    const removed = await api('PUT', `/destinations/${ids.youtube}`, { captions_url: null });
    assert.deepStrictEqual([removed.status, removed.body.destination.has_captions_url, removed.body.destination.captions], [200, false, true], 'removed: the words go in the video');
    assert.ok(!logged.some((l) => l.includes('closedcaption')), 'the address is never logged');
    quiet('  ✓ YouTube\'s caption address is sent, kept sealed there and never shown or logged');

    // ── A place that takes none: OpenRestream's reason ────────────────────────────────
    const kick = await api('PUT', `/destinations/${ids.kick}`, { captions: true, captions_lang: 'en' });
    assert.deepStrictEqual([kick.status, kick.body.error], [400, 'Kick makes its own captions for selected channels and says there is nothing a streamer can send or set up, so OpenRestream sends none there.']);
    assert.strictEqual(byId(await list(), ids.kick).captions, false, 'refused: still off');
    quiet('  ✓ a place that takes no captions is refused with OpenRestream\'s reason');

    // ── A new place: off, or on in the channel's language ─────────────────────────────
    const quietNew = await api('POST', '/destinations', { platform: 'twitch', name: 'Second Twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_1_second', managed_stream_id: slotId, captions: false });
    assert.strictEqual(quietNew.status, 200);
    assert.deepStrictEqual([ore.calls.filter((c) => c.add).pop().body.captions, 'captions_lang' in ore.calls.filter((c) => c.add).pop().body], [false, false],
        'off: only the switch, off; no language is chosen for it');
    assert.deepStrictEqual([quietNew.body.destination.captions, quietNew.body.destination.captions_lang], [false, null]);
    await api('DELETE', `/destinations/${quietNew.body.destination.id}`);
    // Added off, with a language and YouTube's address chosen: both are kept, the switch stays off (docs/restreaming.md).
    const offNew = await api('POST', '/destinations', { platform: 'youtube', name: 'Third YouTube', server_url: 'rtmp://a.rtmp.youtube.com/live2', stream_key: 'yt-third-key', managed_stream_id: slotId,
        captions: false, captions_lang: 'es', captions_url: ADDRESS });
    assert.strictEqual(offNew.status, 200);
    const offSent = ore.calls.filter((c) => c.add).pop().body;
    assert.deepStrictEqual([offSent.captions, offSent.captions_lang, offSent.captions_url], [false, 'es', ADDRESS], 'off at create: the language and the address go to OpenRestream');
    assert.deepStrictEqual([offNew.body.destination.captions, offNew.body.destination.captions_lang, offNew.body.destination.has_captions_url], [false, 'es', true], 'kept there, still off');
    const offEdit = await api('PUT', `/destinations/${offNew.body.destination.id}`, { captions: false, captions_lang: 'es' });
    assert.deepStrictEqual([offEdit.status, offEdit.body.destination.captions, offEdit.body.destination.captions_lang, offEdit.body.destination.has_captions_url], [200, false, 'es', true],
        'the same off edit keeps both');
    assert.ok(!offNew.text.includes('closedcaption') && !offEdit.text.includes('closedcaption'), 'the address is in no answer');
    await api('DELETE', `/destinations/${offNew.body.destination.id}`);
    const loudNew = await api('POST', '/destinations', { platform: 'youtube', name: 'Second YouTube', server_url: 'rtmp://a.rtmp.youtube.com/live2', stream_key: 'yt-second-key', managed_stream_id: slotId, captions: true });
    assert.strictEqual(loudNew.status, 200);
    const sent = ore.calls.filter((c) => c.add).pop().body;
    assert.deepStrictEqual([sent.captions, sent.captions_lang], [true, 'en']);
    assert.deepStrictEqual([loudNew.body.destination.captions, loudNew.body.destination.captions_lang], [true, 'en']);
    quiet('  ✓ a new place starts off, or on in the channel\'s language');

    // ── A person on Live's own restreaming: nothing changes ───────────────────────────
    await db.run("UPDATE users SET restream_by = 'live' WHERE id = 901");
    const calls = ore.calls.length;
    const liveSide = await list();
    assert.ok(liveSide.body.destinations.every((d) => !('captions' in d)) && !('captions' in liveSide.body), 'Live\'s rows: no switch');
    const livePut = await api('PUT', `/destinations/${ids.twitch}`, { captions: true, captions_lang: 'en' });
    assert.strictEqual(livePut.status, 200);
    assert.strictEqual(ore.calls.length, calls, 'OpenRestream is not asked');
    quiet('  ✓ on Live\'s own restreaming: no switch');

    server.close();
    quiet('openre-restream-captions: ok');
    process.exit(0);
})().catch((err) => { quiet(err); if (server) server.close(); process.exit(1); });
