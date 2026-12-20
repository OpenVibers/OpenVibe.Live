'use strict';
// 12-19 (the owner: the AI viewers must be much better than ailala, a chat bot that answered newcomers' "wtf is this
// platform" and "what's your kick"): the director's stable context carries the facts a host may share: what the site is,
// the streamer's page here, and their channels elsewhere (enabled restream destinations' public addresses only; never a
// stream key or an ingest address). The defaults also look at the stream regularly and keep bot-to-bot talk rare.
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (961, 'hostfacts', 'Host Facts', ?)`)
        .run('hostfacts'.padEnd(32, 'k'));
    await db.ensureChannel(961);
    await db.createRestreamDestination(961, { platform: 'kick', name: 'kick main', server_url: 'rtmps://ingest.example.invalid/app',
        stream_key: 'sk_live_SECRET_KICK_KEY', enabled: 1, channel_url: 'https://kick.com/hostfacts' });
    await db.createRestreamDestination(961, { platform: 'twitch', name: 'off', server_url: 'rtmps://live.twitch.tv/app',
        stream_key: 'live_SECRET_TWITCH', enabled: 0, channel_url: 'https://twitch.tv/hostfacts_old' });
    await db.createRestreamDestination(961, { platform: 'custom', name: 'odd', server_url: 'rtmp://x.invalid/live',
        stream_key: 'SECRET_CUSTOM', enabled: 1, channel_url: 'javascript:alert(1)' });

    const { stablePrefix } = require('../server/ai/context');
    const { text } = await stablePrefix({ userId: 961, stream: null, bots: [], settings: {} });
    assert.match(text, /Facts the host may share when asked \(never invent any other link, name or fact\):/);
    assert.match(text, /About this site: OpenVibe\.Live, a free and open live-streaming site/);
    assert.match(text, /The streamer's page here: https:\/\/openvibe\.live\/@hostfacts/);
    assert.match(text, /channels elsewhere \(this stream is restreamed there\): https:\/\/kick\.com\/hostfacts$/m, 'the enabled destination\'s channel');
    assert.ok(!text.includes('hostfacts_old'), 'a disabled destination is not offered');
    assert.ok(!/javascript:/i.test(text), 'only https channel addresses');
    assert.ok(!/SECRET|rtmps?:\/\//.test(text), 'never a stream key or an ingest address');

    const { SCHEMA } = require('../server/ai/viewers/settings');
    assert.strictEqual(SCHEMA.vision_policy.def, 'periodic', 'the viewers look at the stream regularly by default');
    assert.ok(SCHEMA.vision_periodic_sec.def <= 90 && SCHEMA.vision_periodic_sec.min <= 45, 'a fresh look every 90 s, down to 45 s');
    assert.ok(SCHEMA.bot_to_bot_ratio.def <= 0.1, 'bot-to-bot talk is rare by default');
    console.log('ai-viewers-host-facts: the host\'s facts (site, page, enabled public channels, no keys) and the seeing defaults');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
