'use strict';
// Content labels (L1, 2026-10-31; Contracts 0.257.0 common.content-labels@1): a creator labels a stream slot, each
// live session copies them, the channel page and the watch screen return them, the home list skips 18+, and the AI's
// AI infers a live session's labels (2026-11-13): what it notices applies at once; the creator may remove one.
//   node test/content-labels.test.js
const assert = require('assert');
const http = require('http');
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    // Requests carry their user in x-test-user (the auth middleware is replaced before the routes load).
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
    require('../server/integrations/robotstreamer-service').startForStream = async () => {};
    require('../server/integrations/chat-relay-service').startForStream = async () => {};
    require('../server/streaming/live-events').announceGoLive = () => {};

    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1, 'labels', 'Labels', 'l@x', 'x', 'streamer')`).run();
    const channel = await db.ensureChannel(1);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api/streams`;
    const call = (method, path, body) => fetch(base + path, {
        method, headers: { 'content-type': 'application/json', 'x-test-user': '1' }, body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const makeSlot = (title, labels) => db.createManagedStream({
        user_id: 1, channel_id: channel.id, title, protocol: 'webrtc',
        stream_key: `${title}`.repeat(32).slice(0, 32), content_labels: { labels, suggested: [] },
    }).then((r) => Number(r.lastInsertRowid || r.id));
    const labelsOf = (body) => require('../server/labels').labelsOf(body);

    const { suggestFrom } = require('../server/labels');
    let pass = 0;
    const ok = () => { pass++; };

    try {
        // The AI's suggestion: nudity and 18+ from the scene, language from the transcript; spoilers are never guessed.
        assert.deepStrictEqual(suggestFrom({ description: 'The streamer appears naked in the room', transcript: 'that was fucking wild' }), ['nudity', 'language', '18+']);
        assert.deepStrictEqual(suggestFrom({ description: 'Blood covers the floor after a graphic fight' }), ['graphic']);
        assert.deepStrictEqual(suggestFrom({ description: 'A strobing light fills the stage' }), ['flashing']);
        assert.deepStrictEqual(suggestFrom({ description: 'A player wins a round in Fortnite', transcript: 'nice shot' }), []);
        ok('the suggester reads the scene and the transcript, never a spoiler');

        // Nudity comes from the picture alone (the owner, 12-28). The first four are the real cases: a misheard "dude" in a GTA
        // stream, a spoken word, a show's logo, a game's character.
        const say = (description, transcript) => suggestFrom({ description, transcript }).filter((l) => l !== 'language').join(' ');
        for (const [description, transcript, want] of [
            ['GTA V roleplay scene.', "Oh, what's up dude? What up nude? Oh, hold on.", ''],
            ['The streamer talks to the camera at a desk.', 'he was naked, like, porn, whatever', ''],
            ['an aquarium setup with rocks, moss, and a jar inside the tank, plus a Naked Science blue overlay', '', ''],
            ['The streamer, playing as a sheriff, is standing face-to-face with a naked NPC in a snowy game environment.', '', 'nudity'],
            ['GTA V roleplay scene. — heard: "What up nude?"', '', ''],
            ['A man plays guitar. There is no nudity or sexual content in the frame.', '', ''],
            ['Two people sit on a couch, not naked, laughing.', '', ''],
            ['The streamer paints a wall in nude tones.', '', ''],
            ['A museum hall with a marble statue that is nude.', '', 'nudity'],
            ['A shirtless man lifts weights, bare chest to the camera.', '', ''],
            ['A nude woman stands in front of the camera.', '', 'nudity 18+'],
            ['The streamer sits naked beside a screen with a video game character.', '', 'nudity 18+'],
            ['No nudity in the first window. The second window shows a naked man.', '', 'nudity 18+'],
            ['The browser shows pornographic content.', '', 'nudity 18+'],
        ]) assert.strictEqual(say(description, transcript), want, `${description} / ${transcript}`);
        ok('nudity and 18+ come from the picture: never from speech, a name, a denial; a game body asks nobody for an age');

        // paint-swatch-colour-name (review of 4daba192): "Nude" as a colour's name on a swatch, a paint or a make-up is no body;
        // a body next to the swatch, in body paint, or a colour word that goes on to a person still is.
        for (const [description, want] of [
            ['A paint swatch labelled Nude Beige.', ''],
            ['A paint swatch reads “Nude”.', ''],
            ['A nail polish called Nude sits by the keyboard.', ''],
            ['Lipstick in nude pink on the desk.', ''],
            ['Nude tones', ''],
            ['Sticky notes and a labelled mug on the desk.', ''],
            ['A paint swatch labelled Nude Beige next to a nude man.', 'nudity 18+'],
            ['A woman in body paint nude on stage.', 'nudity 18+'],
            ['A nude brown woman stands in front of the camera.', 'nudity 18+'],
        ]) assert.strictEqual(say(description, ''), want, description);
        ok('paint-swatch-colour-name');

        // Two slots: one plain, one labelled 18+. Their live sessions carry the labels.
        const plain = await makeSlot('plain', ['language']);
        const adult = await makeSlot('adult', ['18+']);
        const plainLive = await call('POST', '', { managed_stream_id: plain, title: 'A quiet stream' });
        const adultLive = await call('POST', '', { managed_stream_id: adult, title: 'An adult stream' });
        assert.strictEqual(plainLive.status, 201, JSON.stringify(plainLive.body));
        assert.strictEqual(adultLive.status, 201, JSON.stringify(adultLive.body));
        assert.deepStrictEqual(labelsOf(plainLive.body.stream).labels, ['language'], 'a live session copies the slot labels');
        assert.deepStrictEqual(labelsOf(adultLive.body.stream).labels, ['18+']);

        // The home list (GET /api/streams, what the home live rail polls) lists 18+ too, with its label: the page blurs it
        // and Shared's ov-gate asks once (12-12, the owner: "they fully show just blurred thumbnails"; it was left out).
        const home = await call('GET', '');
        const homeIds = home.body.streams.map((s) => Number(s.id));
        assert.ok(homeIds.includes(Number(plainLive.body.stream.id)), 'the plain stream is on the home list');
        assert.ok(homeIds.includes(Number(adultLive.body.stream.id)), 'an 18+ stream is on the home list');
        assert.deepStrictEqual(labelsOf(home.body.streams.find((s) => Number(s.id) === Number(adultLive.body.stream.id))).labels, ['18+'], 'labelled, so the page gates it');
        const onChannel = await call('GET', '/channel/labels/live');
        const shown = onChannel.body.streams.find((s) => Number(s.id) === Number(adultLive.body.stream.id));
        assert.ok(shown, 'the channel page still shows it');
        assert.deepStrictEqual(labelsOf(shown).labels, ['18+'], 'with its chip');
        ok('the home page skips 18+; the channel page shows it with its label');

        // The AI infers labels on the plain stream: applied to the live session at once (2026-11-13).
        const streamId = Number(plainLive.body.stream.id);
        const inferred = await db.inferStreamContentLabels(streamId, ['nudity', '18+']);
        assert.deepStrictEqual(inferred.labels, ['language', 'nudity', '18+']);
        let live = await call('GET', `/${streamId}`);
        assert.deepStrictEqual(labelsOf(live.body.stream), { labels: ['language', 'nudity', '18+'], suggested: [] }, 'what the AI noticed applies');
        ok('the AI infers labels and they apply to the live session');

        // The creator confirms: the labels apply, the confirmed ones leave the suggestions.
        let r = await call('PUT', `/${streamId}`, { labels: ['language', 'nudity', '18+'] });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(labelsOf(r.body.stream), { labels: ['language', 'nudity', '18+'], suggested: [] }, 'confirming applies and clears the suggestion');
        r = await call('GET', '');
        assert.ok(labelsOf(r.body.streams.find((s) => Number(s.id) === streamId) || {}).labels.includes('18+'), 'a newly labelled 18+ stream stays listed, with the label that gates it');
        assert.strictEqual((await call('PUT', `/${streamId}`, { labels: ['gore'] })).status, 400, 'an unknown label is refused');
        ok('the creator confirms; an unknown label is refused');

        // The setup/dashboard writes the slot: the live session follows.
        await db.inferStreamContentLabels(streamId, ['flashing']);
        r = await call('PUT', `/managed/${plain}`, { labels: ['language', 'spoilers'] });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(labelsOf(r.body.managed_stream), { labels: ['language', 'spoilers'], suggested: [] }, 'the slot stores the creator labels');
        live = await call('GET', `/${streamId}`);
        assert.deepStrictEqual(labelsOf(live.body.stream), { labels: ['language', 'spoilers'], suggested: [] }, 'the live session takes the creator\'s labels');
        assert.strictEqual((await call('PUT', `/managed/${plain}`, { labels: ['gore'] })).status, 400, 'the setup refuses an unknown label');
        ok('the setup writes the slot and the live session follows');

        // Mature (is_nsfw) and the 18+ label are one setting (12-12, the owner: "why is my stream even marked 18+ … i dont
        // have my stream set to mature"; the slot had the 18+ label while Mature said off).
        r = await call('PUT', `/managed/${plain}`, { labels: ['language', '18+'] });
        assert.strictEqual(Number(r.body.managed_stream.is_nsfw), 1, 'the 18+ label turns Mature on');
        r = await call('PUT', `/managed/${plain}`, { is_nsfw: 0 });
        assert.deepStrictEqual([Number(r.body.managed_stream.is_nsfw), labelsOf(r.body.managed_stream).labels], [0, ['language']], 'Mature off takes the label off');
        r = await call('PUT', `/managed/${plain}`, { is_nsfw: 1 });
        assert.ok(labelsOf(r.body.managed_stream).labels.includes('18+'), 'Mature on puts the label on');
        await db.run('UPDATE managed_streams SET is_nsfw = 0, content_labels = ? WHERE id = ?', [JSON.stringify({ labels: ['18+'], suggested: [] }), plain]);
        await db.run('UPDATE streams SET content_labels = ? WHERE id = ?', [JSON.stringify({ labels: ['18+'], suggested: [] }), streamId]);
        r = await call('PUT', `/managed/${plain}`, { is_nsfw: 0, labels: [] });
        assert.deepStrictEqual([Number(r.body.managed_stream.is_nsfw), labelsOf(r.body.managed_stream).labels], [0, []], 'the owner\'s case: one switch off clears both');
        live = await call('GET', `/${streamId}`);
        assert.deepStrictEqual(labelsOf(live.body.stream).labels, [], 'and the stream that is live now');
        ok('Mature and 18+ are one setting');
        await call('PUT', `/managed/${plain}`, { labels: ['language', 'spoilers'] });   // back as the next check expects

        // A signed-out viewer sees the same labels: nothing is hidden from anyone by the label itself.
        const anon = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/channel/labels/live`).then((x) => x.json());
        assert.deepStrictEqual(labelsOf(anon.streams.find((s) => Number(s.id) === streamId)).labels, ['language', 'spoilers'], 'a signed-out visitor gets the chip data');
        ok('a signed-out visitor sees the labels');
    } finally {
        await new Promise((r) => server.close(r));
    }
    console.log(`content labels: ${pass} checks — home lists 18+ with its label (gated), suggestions stay suggestions`);
})().catch((err) => { console.error(err); process.exit(1); });
