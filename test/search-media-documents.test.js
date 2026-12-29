'use strict';
// Live's VOD and clip pages in OpenVibe.Search (WS-O task 10, Contracts 0.45.0): a public, ready VOD goes
// through the outbox as live.index_document.upserted type vod (valid against the contract, canonical on
// Live, with Live's AI overview and transcript), again only when it changed; a recording VOD is never
// sent; a VOD made private gets one tombstone; an AI clip and a clip of an NSFW stream are noindex; a 404
// is a deletion; the daily refresh removes what Media stopped listing, but never after a partial listing;
// a change through /api/vods is re-checked right after it succeeds.
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');

process.env.LIVE_SEARCH_TOUCH_DELAY_MS = '10';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const published = [];
const stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
        if (req.url === '/api/v1/events' && req.method === 'POST') {
            const parsed = JSON.parse(body);
            const list = parsed.events || [parsed];
            const { validate } = require('openvibe-contracts');
            const bad = list.find((e) => !validate('events.event-envelope@1', e).valid);
            if (bad) { res.statusCode = 422; return res.end(JSON.stringify({ code: 'events.invalid_envelope' })); }
            const results = list.map((e) => { published.push(e); return { event_id: e.event_id, seq: published.length, duplicate: false }; });
            return res.end(JSON.stringify(parsed.events ? { results } : results[0]));
        }
        res.statusCode = 404; res.end('{}');
    });
});

// Media as Live's service sees it: listings hold public items only; get returns any of Live's.
const items = { vod: new Map(), clip: new Map() };
let listFails = false;
const notFound = () => Object.assign(new Error('not found'), { status: 404 });
const media = {
    async listVods({ limit, offset }) { if (listFails) throw new Error('Media unreachable'); const all = [...items.vod.values()].filter((v) => v.visibility === 'public' && !v.is_recording); return { vods: all.slice(offset, offset + limit), hasMore: offset + limit < all.length }; },
    async listClips({ limit, offset = 0, vod_id, auto_generated, include_private }) {
        if (listFails) throw new Error('Media unreachable');
        const all = [...items.clip.values()].filter((c) => (include_private || c.visibility === 'public') && (vod_id == null || c.vod_id === Number(vod_id)) && (auto_generated == null || !!c.auto_generated === !!Number(auto_generated)));
        return { clips: all.slice(offset, offset + limit), hasMore: offset + limit < all.length };
    },
    async getVod(id) { const v = items.vod.get(Number(id)); if (!v) throw notFound(); return v; },
    async getClip(id) { const c = items.clip.get(Number(id)); if (!c) throw notFound(); return c; },
};
const vod = (id, extra = {}) => ({ id, app_id: 'live', user_id: 1, stream_id: 1, title: 'Building a forum', description: '', status: 'ready', visibility: 'public', is_public: true, is_recording: false, clips_only: false, duration_seconds: 5400, created_at: '2026-09-24 19:00:00', readiness: { playable: true }, ...extra });

(async () => {
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${stub.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = base;
    const { validate } = require('openvibe-contracts');
    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (1, 'alex', 'Alex', 'x'), (2, 'viewer', 'Viewer', 'x')").run();
    const s1 = (await db.createStream({ user_id: 1, title: 'Building a forum', category: 'tech', protocol: 'webrtc', is_nsfw: 0 })).lastInsertRowid;
    const s2 = (await db.createStream({ user_id: 1, title: 'Late night', category: 'irl', protocol: 'webrtc', is_nsfw: 1 })).lastInsertRowid;
    const streamEvents = require('../server/events/stream-events');
    const outbox = streamEvents.init({ eventsUrl: base, clientSecret: 's3cret', intervalMs: 50 });
    const docs = require('../server/events/search-media-documents');
    docs._setMedia(media);
    const index = () => published.filter((e) => /^live\.index_document\./.test(e.event_type));
    const valid = (ev) => { const v = validate(ev.event_type + '@1', ev.payload); assert.ok(v.valid, `${ev.event_type}: ${JSON.stringify(v.errors)}`); };

    // A public, ready VOD with Live's AI overview and transcript.
    items.vod.set(912, vod(912, { stream_id: s1, thumbnail_url: '/t/vod-912-1.jpg', view_count: 1234 }));
    await db.setVodAiOverview(912, 'Alex builds the rating menu of the forum and fixes it on phones.');
    await d.prepare('UPDATE vod_ai_state SET ai_transcript_json = ? WHERE vod_id = 912').run(JSON.stringify([{ text: 'okay so today' }, { text: 'we are building the forum' }]));
    items.vod.set(913, vod(913, { is_recording: true, status: 'recording' }));
    assert.strictEqual(await docs.scan(), 1);
    assert.strictEqual(await docs.touch('vod', 913), 'unchanged', 'a recording is never sent');
    await outbox.flush();
    let ev = index()[0];
    assert.strictEqual(ev.event_type, 'live.index_document.upserted'); valid(ev);
    assert.deepStrictEqual(ev.subject, { type: 'vod', id: '912', revision: 1 });
    assert.strictEqual(ev.payload.canonical_url, 'https://openvibe.video/v/912');
    assert.ok(ev.payload.summary.startsWith('Alex builds the rating menu'));
    assert.ok(ev.payload.body.includes('we are building the forum'), 'the transcript is searchable');
    // 12-15: its picture at card size (Search's results pass facets.image on) and who it is by, by name.
    assert.deepStrictEqual(ev.payload.facets, { duration_seconds: 5400, channel: 'alex', category: 'tech', image: 'https://openvibe.media/t/vod-912-1.jpg?w=320&fmt=webp', author: 'Alex', views: 1200 }, 'views to two figures (1,234 -> 1,200)');
    assert.strictEqual(ev.payload.indexability.decision, 'index');
    assert.strictEqual(await docs.publish('vod', 912, items.vod.get(912)), 'unchanged', 'nothing changed: nothing sent');

    // An AI clip, and a person's clip of an NSFW stream.
    items.clip.set(3107, { id: 3107, app_id: 'live', vod_id: 912, stream_id: s1, channel_user_id: 1, user_id: null, title: 'Chat erupts', status: 'ready', visibility: 'public', is_public: true, auto_generated: true, duration_seconds: 30, created_at: '2026-09-24 21:00:00' });
    items.clip.set(3108, { id: 3108, app_id: 'live', vod_id: null, stream_id: s2, channel_user_id: 1, user_id: 2, title: '', status: 'ready', visibility: 'public', is_public: true, auto_generated: false, duration_seconds: 12, created_at: '2026-09-25 01:00:00' });
    assert.strictEqual(await docs.touch('clip', 3107), 'sent');
    assert.strictEqual(await docs.touch('clip', 3108), 'sent');
    await outbox.flush();
    const [ai, nsfw] = index().slice(1, 3);
    valid(ai); valid(nsfw);
    assert.strictEqual(ai.payload.authorship, 'ai_generated');
    assert.deepStrictEqual(ai.payload.indexability, { decision: 'noindex', reasons: ['ai_unreviewed'] });
    assert.strictEqual(ai.payload.facets.vod_id, '912'); assert.strictEqual(ai.payload.facets.ai_clip, true);
    assert.strictEqual(nsfw.payload.title, 'Clip'); assert.strictEqual(nsfw.payload.authorship, 'human');
    assert.deepStrictEqual(nsfw.payload.indexability, { decision: 'noindex', reasons: ['sensitive'] });

    // Made private: one tombstone.
    items.vod.set(912, vod(912, { stream_id: s1, visibility: 'private', is_public: false }));
    assert.strictEqual(await docs.touch('vod', 912), 'tombstone');
    assert.strictEqual(await docs.touch('vod', 912), 'unchanged', 'a tombstone is sent once');
    await outbox.flush();
    ev = index()[3];
    assert.strictEqual(ev.event_type, 'live.index_document.deleted'); valid(ev);
    assert.deepStrictEqual(ev.payload, { type: 'vod', id: '912', revision: 2 });
    assert.strictEqual((await d.prepare("SELECT deleted FROM search_media_pushes WHERE kind = 'clip' AND media_id = 3107").get()).deleted, 1, 'its AI clip goes with it');
    items.clip.delete(3107);

    // Deleted on Media: a 404 is a deletion. A failed read changes nothing.
    const realGet = media.getClip;
    media.getClip = async () => { throw Object.assign(new Error('Media timed out'), { status: 0 }); };
    assert.strictEqual(await docs.touch('clip', 3108), 'skipped', 'Media unreachable: nothing removed');
    media.getClip = realGet;
    items.clip.delete(3108);
    assert.strictEqual(await docs.touch('clip', 3108), 'tombstone');

    // The daily refresh: a partial listing removes nothing; a complete one removes what Media stopped listing.
    items.clip.set(3112, { id: 3112, app_id: 'live', vod_id: null, stream_id: s1, channel_user_id: 1, user_id: 2, title: 'Listed', status: 'ready', visibility: 'public', is_public: true, auto_generated: false, duration_seconds: 20, created_at: '2026-09-25 03:00:00' });
    assert.strictEqual(await docs.touch('clip', 3112), 'sent');
    items.clip.get(3112).visibility = 'unlisted';
    listFails = true;
    await docs.refresh();
    assert.strictEqual((await d.prepare("SELECT deleted FROM search_media_pushes WHERE kind = 'clip' AND media_id = 3112").get()).deleted, 0);
    listFails = false;
    await docs.refresh();
    assert.strictEqual((await d.prepare("SELECT deleted FROM search_media_pushes WHERE kind = 'clip' AND media_id = 3112").get()).deleted, 1, 'unlisted: removed');

    // A successful change through /api/vods is re-checked; a failed one is not.
    items.vod.set(912, vod(912, { stream_id: s1 }));
    const call = (method, p, status, body) => {
        const res = new EventEmitter(); res.statusCode = status;
        docs.afterChange('vod')({ method, path: p, body }, res, () => {});
        res.emit('finish');
    };
    call('PUT', '/912', 403);
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual((await d.prepare("SELECT deleted FROM search_media_pushes WHERE kind = 'vod' AND media_id = 912").get()).deleted, 1, 'a refused change is not followed');
    call('POST', '/bulk', 200, { ids: [912], action: 'public' });
    await new Promise((r) => setTimeout(r, 60));
    const row = await d.prepare("SELECT deleted, revision FROM search_media_pushes WHERE kind = 'vod' AND media_id = 912").get();
    assert.deepStrictEqual(row, { deleted: 0, revision: 3 }, 'made public again: sent at the next revision');

    // 12-24: shared with named people only. Media keeps visibility 'public' and lists it; the audience decides.
    assert.deepStrictEqual(await docs.documentFor('vod', vod(920, { stream_id: s1, audience: 'people' })), { deleted: true }, 'named people only: no document');
    assert.strictEqual((await docs.documentFor('vod', vod(920, { stream_id: s1, audience: 'public' }))).deleted, false, 'audience public: still a document');
    // "Public again" (revision 3) must have arrived before counting: a busy machine published it later than the wait above,
    // and it was then counted as something sent about a recording shared with named people.
    await outbox.flush();
    assert.ok(index().some((e) => e.event_type === 'live.index_document.upserted' && e.payload.id === '912' && e.payload.revision === 3), 'public again: published before the audience changes');
    const before = index().length;
    const gone = (kind, id) => index().slice(before).filter((e) => e.event_type === 'live.index_document.deleted' && e.subject.type === kind && e.subject.id === String(id));
    items.vod.set(912, vod(912, { stream_id: s1, audience: 'people' }));
    items.vod.set(921, vod(921, { stream_id: s1, audience: 'people', title: 'Never public' }));
    await docs.scan();
    await docs.touch('vod', 912);
    await docs.refresh();
    await outbox.flush();
    assert.strictEqual(gone('vod', 912).length, 1, 'already indexed: one tombstone, by the 5-minute scan');
    valid(gone('vod', 912)[0]);
    assert.deepStrictEqual(gone('vod', 912)[0].payload, { type: 'vod', id: '912', revision: 4 });
    assert.ok(!index().slice(before).some((e) => e.event_type === 'live.index_document.upserted'), 'nothing shared with named people is sent');
    assert.strictEqual(await d.prepare("SELECT 1 FROM search_media_pushes WHERE kind = 'vod' AND media_id = 921").get(), undefined, 'never indexed: nothing sent at all');
    // A clip, through the daily refresh and through touch().
    items.clip.set(3109, { id: 3109, app_id: 'live', vod_id: null, stream_id: s1, channel_user_id: 1, user_id: 2, title: 'The fix', status: 'ready', visibility: 'public', is_public: true, auto_generated: false, duration_seconds: 20, created_at: '2026-09-25 02:00:00' });
    items.clip.set(3110, { ...items.clip.get(3109), id: 3110 });
    assert.strictEqual(await docs.touch('clip', 3109), 'sent');
    assert.strictEqual(await docs.touch('clip', 3110), 'sent');
    items.clip.get(3109).audience = 'people';
    items.clip.get(3110).audience = 'private';
    await docs.refresh();
    assert.strictEqual(await docs.touch('clip', 3109), 'unchanged', 'the refresh sent it already');
    await outbox.flush();
    assert.strictEqual(gone('clip', 3109).length, 1, 'clip shared with named people: one tombstone');
    assert.strictEqual(gone('clip', 3110).length, 1, 'clip with a private audience: one tombstone');

    // 12-25: shared with named people on Media's own share sheet (openvibe.video, MediaHub). Media stores `people` as
    // visibility 'private', so its public listing drops the item and the 5-minute scan never sees it again; what Live
    // hears is media.object.visibility_changed, and that is where Search must follow, not a day later.
    const outcomes = require('../server/media-proxy/outcomes');
    const later = [];
    const realLater = docs.touchLater;
    docs.touchLater = (kind, ids) => { later.push([kind, ids]); };
    items.vod.set(930, vod(930, { stream_id: s1, title: 'Shared later' }));
    items.clip.set(3111, { ...items.clip.get(3109), id: 3111, audience: 'public' });
    assert.strictEqual(await docs.touch('vod', 930), 'sent');
    assert.strictEqual(await docs.touch('clip', 3111), 'sent');
    items.vod.set(930, vod(930, { stream_id: s1, title: 'Shared later', visibility: 'private', is_public: false, audience: 'people' }));
    items.clip.set(3111, { ...items.clip.get(3111), visibility: 'private', is_public: false, audience: 'people' });
    await docs.scan();
    assert.strictEqual((await d.prepare("SELECT deleted FROM search_media_pushes WHERE kind = 'vod' AND media_id = 930").get()).deleted, 0, 'the scan alone cannot see it');
    const shared = (eventId, objectId, ref) => outcomes.handle({ event: 'object.visibility_changed', eventId, subject: { type: 'object', id: String(objectId) },
        data: { object_id: objectId, app_id: 'live', kind: ref.split(':')[2], legacy_ref: ref, visibility: 'private', previous_visibility: 'public', audience: 'people', members: ['usr_a'] } });
    assert.strictEqual((await shared('evt_01HQZX9K3M5N7P8R9T0V1W2SE1', 55001, 'legacy:live:vod:930')).applied, true);
    assert.strictEqual((await shared('evt_01HQZX9K3M5N7P8R9T0V1W2SE2', 55002, 'legacy:live:clip:3111')).applied, true);
    assert.strictEqual((await shared('evt_01HQZX9K3M5N7P8R9T0V1W2SE1', 55001, 'legacy:live:vod:930')).duplicate, true, 'a redelivery is not applied again');
    assert.deepStrictEqual(later, [['vod', 930], ['clip', 3111]], 'Media\'s visibility change re-checks the VOD and the clip, once each (their Live ids, not the object id)');
    // Another object (a stream, a picture) changes nothing in Search.
    await outcomes.handle({ event: 'object.visibility_changed', eventId: 'evt_01HQZX9K3M5N7P8R9T0V1W2SE3', data: { object_id: 55003, app_id: 'live', kind: 'image', legacy_ref: 'legacy:live:image:7', visibility: 'private' } });
    assert.strictEqual(later.length, 2, 'not a VOD or a clip: no touch');
    docs.touchLater = realLater;
    for (const [kind, id] of later) await docs.touch(kind, id);
    await outbox.flush();
    assert.strictEqual(gone('vod', 930).length, 1, 'the VOD shared with named people: one tombstone');
    assert.strictEqual(gone('clip', 3111).length, 1, 'the clip shared with named people: one tombstone');

    // A listing read just before the change: the refresh's page still says public, the event's touch has already sent
    // the tombstone. The stale row must not bring the document back (Media's listing drops the item from then on, so
    // nothing would remove it again until the next daily refresh).
    items.vod.set(931, vod(931, { stream_id: s1, title: 'Listed, then shared' }));
    assert.strictEqual(await docs.touch('vod', 931), 'sent');
    const realList = media.listVods;
    media.listVods = async (q) => {
        const page = await realList.call(media, q);
        items.vod.set(931, vod(931, { stream_id: s1, title: 'Listed, then shared', visibility: 'private', is_public: false, audience: 'people' }));
        assert.strictEqual(await docs.touch('vod', 931), 'tombstone', 'the event\'s touch, while the page was on its way');
        return { ...page, vods: page.vods.map((v) => ({ ...v })) };
    };
    await docs.refresh();
    media.listVods = realList;
    await outbox.flush();
    assert.strictEqual((await d.prepare("SELECT deleted FROM search_media_pushes WHERE kind = 'vod' AND media_id = 931").get()).deleted, 1, 'a stale listing does not revive a tombstone');
    assert.ok(!index().slice(before).some((e) => e.event_type === 'live.index_document.upserted' && e.subject.id === '931' && e.subject.revision > 1), 'no document for it after the tombstone');
    // Made public again for real: the next listing brings it back, once.
    items.vod.set(931, vod(931, { stream_id: s1, title: 'Listed, then shared', audience: 'public' }));
    await docs.scan();
    assert.strictEqual((await d.prepare("SELECT deleted FROM search_media_pushes WHERE kind = 'vod' AND media_id = 931").get()).deleted, 0, 'public again: sent');
    // Media down while it checks: nothing is revived on an unanswered read.
    items.vod.set(931, vod(931, { stream_id: s1, visibility: 'private', is_public: false, audience: 'people' }));
    assert.strictEqual(await docs.touch('vod', 931), 'tombstone');
    const realGetVod = media.getVod;
    media.getVod = async () => { throw Object.assign(new Error('Media answered 503'), { status: 503 }); };
    assert.strictEqual(await docs.publish('vod', 931, vod(931, { stream_id: s1 }), { media }), 'skipped', 'a revival Media cannot confirm is not sent');
    media.getVod = realGetVod;
    assert.strictEqual((await d.prepare("SELECT deleted FROM search_media_pushes WHERE kind = 'vod' AND media_id = 931").get()).deleted, 1);

    // Two sends of one item at once (the event's touch beside the scan): each takes its own revision, and the last one
    // sent is what the table keeps.
    items.vod.set(932, vod(932, { stream_id: s1, title: 'Twice' }));
    assert.strictEqual(await docs.touch('vod', 932), 'sent');
    await Promise.all([docs.publish('vod', 932, vod(932, { stream_id: s1, title: 'Twice, A' })), docs.publish('vod', 932, vod(932, { stream_id: s1, title: 'Twice, B' }))]);
    await outbox.flush();
    const revs = index().filter((e) => e.subject.type === 'vod' && e.subject.id === '932').map((e) => e.subject.revision);
    assert.deepStrictEqual(revs, [...new Set(revs)], `one revision per send (${revs})`);
    assert.strictEqual((await d.prepare("SELECT revision FROM search_media_pushes WHERE kind = 'vod' AND media_id = 932").get()).revision, Math.max(...revs), 'the table keeps the last revision sent');

    // 12-25: an AI clip follows the recording it was cut from, as the channel page and /moments do. Media keeps the
    // auto-clip's own row public when its recording turns private, is shared or is deleted.
    const pushed = async (id) => d.prepare("SELECT deleted, revision FROM search_media_pushes WHERE kind = 'clip' AND media_id = ?").get(id);
    const src = (extra = {}) => items.vod.set(940, vod(940, { stream_id: s1, title: 'Source', ...extra }));
    const auto = (id, extra = {}) => items.clip.set(id, { id, app_id: 'live', vod_id: 940, stream_id: s1, channel_user_id: 1, user_id: null, title: `AI moment ${id}`, status: 'ready', visibility: 'public', is_public: true, auto_generated: true, duration_seconds: 30, created_at: '2026-09-26 21:00:00', ...extra });
    src(); auto(3120); auto(3121); auto(3122, { vod_id: null });
    assert.strictEqual(await docs.touch('vod', 940), 'sent');
    assert.strictEqual(await docs.touch('clip', 3120), 'sent');
    assert.strictEqual(await docs.touch('clip', 3121), 'sent');
    assert.strictEqual(await docs.touch('clip', 3122), 'unchanged', 'an AI clip with no recording: no document');
    // Made private: the recording's own re-check takes its AI clips out of Search with it.
    src({ visibility: 'private', is_public: false });
    assert.strictEqual(await docs.touch('vod', 940), 'tombstone');
    assert.deepStrictEqual([await pushed(3120), await pushed(3121)], [{ deleted: 1, revision: 2 }, { deleted: 1, revision: 2 }], 'private recording: its AI clips get a tombstone');
    await docs.scan(); await docs.refresh();
    assert.deepStrictEqual([await pushed(3120), await pushed(3121)], [{ deleted: 1, revision: 2 }, { deleted: 1, revision: 2 }], 'the listings still say public: nothing comes back');
    assert.deepStrictEqual(await docs.documentFor('clip', items.clip.get(3120), { media }), { deleted: true });
    // Public again: back, once.
    src();
    await docs.touch('vod', 940);
    assert.deepStrictEqual([await pushed(3120), await pushed(3121)], [{ deleted: 0, revision: 3 }, { deleted: 0, revision: 3 }], 'public again: sent again');
    // Shared with named people only, with no re-check of the recording: the 5-minute scan reads its AI clips' recording.
    src({ audience: 'people' });
    await docs.scan();
    assert.deepStrictEqual([await pushed(3120), await pushed(3121)], [{ deleted: 1, revision: 4 }, { deleted: 1, revision: 4 }], 'people-only recording: the scan removes its AI clips');
    // Media cannot answer for the recording: nothing revived, and (once sent) nothing removed.
    src();
    const realVod = media.getVod;
    media.getVod = async (id) => { if (Number(id) === 940) throw Object.assign(new Error('Media answered 503'), { status: 503 }); return realVod(id); };
    assert.strictEqual(await docs.publish('clip', 3120, items.clip.get(3120), { media }), 'skipped', 'an unchecked recording revives nothing');
    media.getVod = realVod;
    await docs.touch('vod', 940);
    assert.strictEqual((await pushed(3120)).deleted, 0);
    media.getVod = async (id) => { if (Number(id) === 940) throw Object.assign(new Error('Media timed out'), { status: 0 }); return realVod(id); };
    await docs.scan();
    assert.deepStrictEqual(await pushed(3120), { deleted: 0, revision: 5 }, 'an unchecked recording removes nothing either');
    media.getVod = realVod;
    // Deleted: a 404 for the recording takes its AI clips out. A clip listing that fails leaves them for the scan.
    items.vod.delete(940);
    listFails = true;
    assert.strictEqual(await docs.touch('vod', 940), 'tombstone');
    listFails = false;
    assert.strictEqual((await pushed(3120)).deleted, 0, 'no clip list: nothing guessed');
    // The recording's re-check and the scan at once: each takes its own revision, and both clips end out of Search.
    await Promise.all([docs.touch('vod', 940), docs.scan()]);
    assert.deepStrictEqual([await pushed(3120), await pushed(3121)], [{ deleted: 1, revision: 6 }, { deleted: 1, revision: 6 }], 'deleted recording: one tombstone each');
    await outbox.flush();
    const clipRevs = (id) => index().filter((e) => e.subject.type === 'clip' && e.subject.id === String(id)).map((e) => e.subject.revision);
    assert.deepStrictEqual(clipRevs(3120), [1, 2, 3, 4, 5, 6], 'one event per revision');
    for (const e of index().filter((x) => x.subject.type === 'clip' && ['3120', '3121'].includes(x.subject.id))) valid(e);

    outbox.stop && outbox.stop();
    stub.close();
    quiet('search media documents: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
