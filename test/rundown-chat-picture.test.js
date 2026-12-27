'use strict';
// One saved chat row; only local PGlite and synthetic Media results. Do not follow the redirect.
const assert = require('node:assert/strict');
const express = require('express');
const db = require('../server/db/database');
const media = require('../server/media-client');
const app = express();
app.use('/api/rundown', require('../server/rundown/routes'));
(async () => {
    await db.initDb();
    await db.createUser({ username: 'fixturechatpic', display_name: 'Fixture', stream_key: 'fixturechatpic'.padEnd(32, '0') });
    const user = await db.get("SELECT id FROM users WHERE username='fixturechatpic'");
    await db.ensureChannel(user.id);
    const id = (await db.createStream({ user_id: user.id, title: 'Fixture', category: 'irl', protocol: 'rtmp' })).lastInsertRowid;
    await db.run("INSERT INTO rundown_episodes(stream_id,user_id,title,aired_at) VALUES (?,?,'Fixture',ov_now())", [id,user.id]);
    const sv = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const address = `http://127.0.0.1:${sv.address().port}/api/rundown/e/${id}/picture?w=96`;
        async function check(code, location = null) {
            const r = await fetch(address, { redirect: 'manual' });
            assert.equal(r.status, code); assert.equal(r.headers.get('location'), location);
            assert.equal(r.headers.get('cache-control'), 'no-store'); await r.arrayBuffer();
        }
        const stored = 'https://openvibe.media/f/fixture.jpg', sized = 'https://openvibe.media/o/med_Fixture?w=96';
        await check(404); // pending when the announcement was sent
        await db.run("INSERT INTO rundown_pictures(stream_id,user_id,status,media_url) VALUES (?,?,'done',?)", [id,user.id,stored]);
        let during = async () => {}, fileAudience = 'public';
        media.getObjectV2 = async (ref) => {
            assert.ok(['med_Fixture', `legacy:${media.MEDIA_APP_ID}:file:fixture.jpg`].includes(ref)); await during();
            return { id: 'med_Fixture', app_id: media.MEDIA_APP_ID, visibility: fileAudience, legacy_ref: ref };
        };
        await check(302, sized); // SAME address on reopening, art now ready
        await db.run("UPDATE rundown_pictures SET media_url='https://openvibe.media/o/med_Fixture' WHERE stream_id=?", [id]);
        await check(302, sized); fileAudience = 'private'; await check(404); fileAudience = 'public';
        await db.run("UPDATE rundown_pictures SET status='refused' WHERE stream_id=?", [id]); await check(404);
        await db.run("UPDATE rundown_pictures SET status='done',media_url='https://elsewhere.invalid/o/med_Fixture' WHERE stream_id=?", [id]); await check(404);
        await db.run('UPDATE rundown_pictures SET media_url=? WHERE stream_id=?', [stored,id]);
        during = () => db.run('UPDATE channels SET force_nsfw=1 WHERE user_id=?', [user.id]); await check(404);
        during = async () => {}; await db.run('UPDATE channels SET force_nsfw=0 WHERE user_id=?', [user.id]);
        await db.run('UPDATE rundown_episodes SET vod_id=83 WHERE stream_id=?', [id]);
        let answer = 'public';
        media.getVod = async () => { if (!answer) throw Error('fixture offline'); return {id:83,visibility:answer}; };
        await check(302, sized); answer = null; await check(404); answer = 'link'; await check(404);
        await db.run("UPDATE rundown_episodes SET status='hidden' WHERE stream_id=?", [id]); await check(404);
        console.log('chat picture: pending, ready, refused, foreign, withdrawal during read, recording public/unknown/link, hidden passed');
    } finally { sv.closeAllConnections(); sv.close(); }
})().catch(err => { console.error(err); process.exitCode=1; });
