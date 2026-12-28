'use strict';
// Live's TTS voice catalog holds exactly the voice ids Chat's does (server/chat/tts-engine.js VOICE_CATALOG, the
// catalog server/rundown/voice.js looks an equipped voice up in): a person who equipped a voice in chat hears that
// voice when a Rundown line is read out, instead of the auto voice an id the catalog lacks falls back to.
// CHAT_VOICE_IDS is Chat's, read from OpenVibers/OpenVibe.Chat server/chat/tts-engine.js at main 746c3e2a (2026-12-28).
// To refresh it: list the keys of `const VOICE_CATALOG = { … }` there and paste them below; a voice Chat gained goes
// into Live's catalog as the same entry, and a voice Live gained goes into Chat's.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.TTS_CACHE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-voice-ids-'));

const CHAT_VOICE_IDS = [
    // espeak-ng
    'gary', 'brenda', 'chadbot', 'karen',
    'squeakmaster', 'bigchungus', 'tweaker', 'grandpa',
    'crackhead', 'ghostgirl', 'robotoverlord', 'sassybitch',
    'demon', 'helium', 'britbong', 'yeehaw',
    'neckbeard', 'crybaby', 'scotsman', 'alien',
    'gigachad', 'uwu', 'nyc', 'french',
    'german', 'russian', 'japanese', 'slowmo',
    'glitch', 'void', 'ascended', 'omega',
    'chatterbox', 'warlord', 'degenking', 'fisherman',
    'vs_mine_dwarf_lord', 'coinlord',
    // Google Cloud TTS
    'gc_smooth_operator', 'gc_silicon_sally', 'gc_brit_butler', 'gc_lady_london',
    'gc_down_under', 'gc_sheila', 'gc_mumbai_mike', 'gc_news_anchor',
    'gc_podcast_girl', 'gc_wave_daddy', 'gc_wave_queen', 'gc_wave_brit',
    'gc_wave_aussie', 'gc_neural_chad', 'gc_neural_diva', 'gc_neural_brit_f',
    'gc_neural_aussie_f', 'gc_studio_m', 'gc_studio_f', 'gc_journey_sage',
    'gc_journey_oracle', 'voice_vegas', 'voice_twofat', 'gc_journey_whisper',
    // Amazon Polly
    'pl_joanna_std', 'pl_matthew_std', 'pl_amy_std', 'pl_brian_std',
    'pl_olivia_std', 'pl_ivy_std', 'pl_joey_std', 'pl_kendra_std',
    'pl_joanna_neural', 'pl_matthew_neural', 'pl_ruth_neural', 'pl_stephen_neural',
    'pl_amy_neural', 'pl_arthur_neural', 'pl_danielle_neural', 'pl_gregory_neural',
    'pl_kevin_neural', 'pl_danielle_long', 'pl_gregory_long', 'pl_ruth_long',
    'pl_matthew_gen', 'pl_ruth_gen',
    // browser voices
    'voice_default', 'voice_deep', 'voice_chipmunk', 'voice_robot',
    'voice_whisper', 'voice_demon',
];

// The three voices Chat had and Live did not, as Chat defines them; every other id was already in both catalogs.
const CHAT_ENTRIES = {
    vs_mine_dwarf_lord: { engine: 'espeak-ng', params: { voice: 'en+m7', pitch: 5, speed: 120 } },
    voice_vegas: { engine: 'google-cloud', cloudVoice: { name: 'en-US-Neural2-J', pitch: -4, speakingRate: 0.9 } },
    voice_twofat: { engine: 'google-cloud', cloudVoice: { name: 'en-US-Neural2-D', pitch: -8, speakingRate: 1 } },
};

// Google's speech API, stood in for: every request body tts-engine sends is kept, and each gets a short clip back.
const https = require('https');
const { EventEmitter } = require('events');
const googleBodies = [];
https.request = (url, opts, onRes) => {
    const req = new EventEmitter();
    req.end = (body) => {
        assert.ok(/^https:\/\/texttospeech\.googleapis\.com\//.test(String(url)), 'only the stood-in Google is called: ' + url);
        googleBodies.push(JSON.parse(body));
        const res = new EventEmitter();
        onRes(res);
        res.emit('data', JSON.stringify({ audioContent: Buffer.from('MP3').toString('base64') }));
        res.emit('end');
    };
    return req;
};

const db = require('../server/db/database');
const tts = require('../server/chat/tts-engine');

// server/rundown/voice.js asks the cosmetics profile which voice a person equipped; that profile comes from
// Inventory, so stand in for it here — nothing leaves this machine.
let equipped = null;
const cosmeticsPath = require.resolve(path.join(__dirname, '..', 'server', 'monetization', 'cosmetics'));
require.cache[cosmeticsPath] = { id: cosmeticsPath, filename: cosmeticsPath, loaded: true, exports: { getCosmeticProfile: async () => ({ voiceFX: { itemId: equipped } }) } };
const voice = require('../server/rundown/voice');

(async () => {
    await db.initDb();
    await db.setSetting('tts_google_api_key', 'test-key-not-real');
    const catalog = tts.VOICE_CATALOG;
    const missing = CHAT_VOICE_IDS.filter((id) => !catalog[id]);
    assert.deepStrictEqual(missing, [], `Chat voices Live's catalog lacks: ${missing.join(', ')} — copy each entry from Chat's VOICE_CATALOG`);
    const extra = Object.keys(catalog).filter((id) => !CHAT_VOICE_IDS.includes(id));
    assert.deepStrictEqual(extra, [], `Live voices Chat's catalog lacks: ${extra.join(', ')} — add them to Chat's VOICE_CATALOG`);
    console.log(`✅ tts catalog: the same ${CHAT_VOICE_IDS.length} voice ids as Chat`);

    for (const [id, want] of Object.entries(CHAT_ENTRIES)) {
        const entry = catalog[id];
        assert.strictEqual(entry.engine, want.engine, `${id} speaks with the engine Chat gives it`);
        if (want.params) assert.deepStrictEqual(entry.params, want.params, `${id} has Chat's espeak params`);
        if (want.cloudVoice) {
            const { name, pitch, speakingRate } = entry.cloudVoice;
            assert.deepStrictEqual({ name, pitch, speakingRate }, want.cloudVoice, `${id} has Chat's Google voice, pitch and rate`);
        }
    }
    console.log('✅ tts catalog: the three voices Chat had are Chat\'s entries');

    // What Google is asked for: each Google voice with its own pitch and rate (Chat's synthesizeGoogleCloud sends
    // them too), so BassBoss is not the plain Neural2-D gc_neural_chad speaks with.
    for (const id of ['voice_twofat', 'voice_vegas', 'gc_neural_chad']) {
        googleBodies.length = 0;
        const out = await tts.synthesize('a line from the rundown', id, 'someone', 240);
        assert.ok(out && out.engine === 'google-cloud' && !out.fallback, `${id} is spoken by Google: ${JSON.stringify(out)}`);
        assert.strictEqual(googleBodies.length, 1);
        const cv = catalog[id].cloudVoice;
        const { pitch, speakingRate } = googleBodies[0].audioConfig;
        assert.strictEqual(googleBodies[0].voice.name, cv.name);
        assert.deepStrictEqual({ pitch, speakingRate }, { pitch: cv.pitch != null ? cv.pitch : 0, speakingRate: cv.speakingRate != null ? cv.speakingRate : 1 }, `${id} reaches Google with its own pitch and rate`);
    }
    console.log('✅ tts google: each voice reaches Google with its own pitch and rate');

    // Every Chat voice a person equips is spoken as itself in the Rundown.
    for (const id of CHAT_VOICE_IDS) {
        equipped = id;
        const v = await voice.voiceFor({ id: 1, username: 'someone' });
        assert.strictEqual(v.kind, 'equipped', `${id} is spoken as itself`);
        assert.strictEqual(v.voiceId, id);
    }
    console.log(`✅ rundown voice: all ${CHAT_VOICE_IDS.length} equipped Chat voices are spoken as themselves`);

    // A clip is kept per (voice, text) for weeks: the key follows what the voice is made of, so a voice whose sound
    // changes (here BassBoss's pitch) never serves a clip made the old way; two voices on one Google voice differ.
    equipped = 'voice_twofat';
    const before = (await voice.voiceFor({ id: 1, username: 'someone' })).sig;
    equipped = 'gc_neural_chad';
    const chad = (await voice.voiceFor({ id: 1, username: 'someone' })).sig;
    assert.notStrictEqual(before.replace(/^equipped:[^:]+/, ''), chad.replace(/^equipped:[^:]+/, ''), 'BassBoss and NeuralChad are two sounds');
    const savedPitch = catalog.voice_twofat.cloudVoice.pitch;
    catalog.voice_twofat.cloudVoice.pitch = 0;
    equipped = 'voice_twofat';
    const after = (await voice.voiceFor({ id: 1, username: 'someone' })).sig;
    catalog.voice_twofat.cloudVoice.pitch = savedPitch;
    assert.notStrictEqual(after, before, 'a voice whose pitch changed is a new cache key');
    assert.notStrictEqual(voice.cacheKey(after, 'a line'), voice.cacheKey(before, 'a line'));
    console.log('✅ rundown voice: the clip cache follows what the voice is made of');
    console.log('\n✅ All TTS voice id tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
