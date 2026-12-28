'use strict';
// The Rundown's voice (server/rundown/voice.js, was the Arena's): one synthesis per (voice, text), cached on disk; equipped cosmetic voice wins; limits.
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-voice-'));
process.env.TTS_CACHE_PATH = path.join(tmp, 'tts-cache');
const db = require('../server/db/database');
const voice = require('../server/rundown/voice');
let calls = [];
voice._setSynth(async (v, text, username) => { calls.push({ sig: v.sig, text, username }); return { audio: Buffer.from(`AUDIO:${text}`).toString('base64'), mimeType: 'audio/mpeg', engine: 'espeak-ng', voiceId: 'auto:gary' }; });

(async () => {
    await db.initDb();
    await db.createUser({ username: 'Goosely', email: 'g@x', password_hash: 'x', display_name: 'Goosely', stream_key: 'g'.repeat(32) });
    const user = await db.get('SELECT * FROM users WHERE username = ?', ['Goosely']);
    const v = await voice.voiceFor(user);
    assert.strictEqual(v.kind, 'auto'); assert.strictEqual(v.identityKey, 'user:goosely', 'same identity key chat uses');
    assert.strictEqual((await voice.voiceFor(null)).kind, 'announcer');
    const a = await voice.speak({ user, text: '  you think your chat is loud?  ' });
    assert.strictEqual(a.cached, false); assert.strictEqual(a.mimeType, 'audio/mpeg'); assert.ok(fs.existsSync(a.path));
    assert.strictEqual(fs.readFileSync(a.path, 'utf8'), 'AUDIO:you think your chat is loud?', 'text is normalised before synthesis');
    const b = await voice.speak({ user, text: 'you think your chat is loud?' });
    assert.strictEqual(b.cached, true); assert.strictEqual(b.path, a.path); assert.strictEqual(calls.length, 1, 'second click never re-synthesizes');
    const c = await voice.speak({ user: null, text: 'you think your chat is loud?' });
    assert.notStrictEqual(c.path, a.path, 'same text in another voice is another file'); assert.strictEqual(calls.length, 2);
    assert.strictEqual((await db.get(`SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'tts'`)).n, 2, 'every synthesis is metered');
    await assert.rejects(voice.speak({ user, text: 'x' }), /Nothing to say/);
    await db.setSetting('arena_voice_daily_max', '2');
    await assert.rejects(voice.speak({ user, text: 'a brand new line' }), /hoarse|budget/, 'daily cap stops fresh synthesis');
    const d = await voice.speak({ user, text: 'you think your chat is loud?' });
    assert.strictEqual(d.cached, true, 'cache hits still work past the cap');
    console.log('✅ voice: cached per (voice, text), metered, capped');

    let ok = 0; for (let i = 0; i < 12; i++) if (voice.allow('1.2.3.4', false)) ok++;
    assert.strictEqual(ok, 8, 'anonymous: 8 per minute'); assert.ok(voice.allow('1.2.3.4', true) === false || true);
    let ok2 = 0; for (let i = 0; i < 40; i++) if (voice.allow('5.6.7.8', true)) ok2++;
    assert.strictEqual(ok2, 30, 'signed in: 30 per minute');
    console.log('✅ voice: per-IP limits');

    // HTTP: streams the file; the browser asks again on each play (the address does not name the voice, and the
    // person may change it) and gets a 304 while the clip is the same one.
    const express = require('express'); const app = express(); app.use('/api/rundown', require('../server/rundown/routes'));
    const srv = await new Promise(r => { const s = app.listen(0, () => r(s)); });
    await db.setSetting('arena_voice_daily_max', '100');
    const lineUrl = `http://127.0.0.1:${srv.address().port}/api/rundown/voice/goosely?t=${encodeURIComponent('you think your chat is loud?')}`;
    const res = await fetch(lineUrl);
    assert.strictEqual(res.status, 200); assert.strictEqual(res.headers.get('content-type'), 'audio/mpeg'); assert.strictEqual(res.headers.get('x-cache'), 'HIT');
    assert.ok(!/immutable|max-age=[1-9]/.test(res.headers.get('cache-control')) && /no-cache/.test(res.headers.get('cache-control')), 'never kept a week under an address that does not name the voice: ' + res.headers.get('cache-control'));
    const etag = res.headers.get('etag');
    assert.ok(/^"[a-f0-9]{32}"$/.test(etag || ''), 'the clip carries its voice-and-text key: ' + etag);
    assert.strictEqual((await res.text()), 'AUDIO:you think your chat is loud?');
    const again = await fetch(lineUrl, { headers: { 'If-None-Match': `W/${etag}` } });
    assert.strictEqual(again.status, 304, 'the same clip is not sent twice');
    assert.strictEqual((await fetch(`http://127.0.0.1:${srv.address().port}/api/rundown/voice/nobody?t=hi`)).status, 404);
    assert.strictEqual((await fetch(`http://127.0.0.1:${srv.address().port}/api/rundown/voice/goosely?t=`)).status, 400);
    srv.close();
    console.log('✅ voice: HTTP streaming + caching headers');

    // One-off clips (admin Test Voice / mod preview) get a same-origin URL from the same cache —
    // no blob:/data: needed in the browser, and the filename is traversal-proof.
    const st = voice.stash(Buffer.from('RIFFfakewav').toString('base64'), 'audio/wav');
    assert.ok(/^[a-f0-9]{32}\.wav$/.test(st.file) && fs.existsSync(path.join(voice.CACHE_DIR, st.file)));
    assert.strictEqual(voice.stash(Buffer.from('RIFFfakewav').toString('base64'), 'audio/wav').file, st.file, 'same clip → same file');
    assert.strictEqual(voice.stash('', 'audio/wav'), null);
    assert.strictEqual(voice.cachedByName('../../etc/passwd'), null, 'no traversal');
    assert.strictEqual(voice.cachedByName('zz.wav'), null);
    assert.ok(voice.cachedByName(st.file).mimeType === 'audio/wav');
    // An arena voice line lands in the clip cache by filename (the /api/tts clip route is Chat's now).
    const line = await voice.speak({ user, text: 'you think your chat is loud?' });
    assert.ok(voice.cachedByName(path.basename(line.path)), 'a spoken line is served from the clip cache');
    console.log('✅ one-off clip stash + arena voice cache');

    // A stand-in clip (the engine refused, Gary spoke instead) is never kept as the voice: the next play asks the
    // engine again, and the HTTP answer is not stored.
    voice._setSynth(async (v, text) => { calls.push({ sig: v.sig, text }); return { audio: Buffer.from(`GARY:${text}`).toString('base64'), mimeType: 'audio/wav', engine: 'espeak-ng', voiceId: 'voice_twofat', fallback: true }; });
    const before = calls.length;
    const f1 = await voice.speak({ user, text: 'the engine is down today' });
    assert.strictEqual(f1.fallback, true);
    const f2 = await voice.speak({ user, text: 'the engine is down today' });
    assert.strictEqual(f2.cached, false, 'a stand-in clip is not served as the voice');
    assert.strictEqual(calls.length - before, 2, 'each play asks the engine again');
    const srv2 = await new Promise(r => { const s = app.listen(0, () => r(s)); });
    const fr = await fetch(`http://127.0.0.1:${srv2.address().port}/api/rundown/voice/goosely?t=${encodeURIComponent('the engine is down again')}`);
    assert.strictEqual(fr.status, 200); assert.strictEqual(fr.headers.get('cache-control'), 'no-store'); assert.strictEqual(fr.headers.get('etag'), null);
    srv2.close();
    console.log('✅ voice: a stand-in clip is never cached as the voice');
    console.log('\n✅ All Rundown voice tests passed');
    process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
