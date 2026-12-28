'use strict';
// The owner, 12-20 (phone screenshot of the home page's AI Moments: one card "alex", the next "Alex"): "doesn't always use
// my set display name … throughout". Every place that names a person uses the name they set, falling back to the
// username only when they set none:
//   - the home AI Moments picks (stored with a username only) carry display_name, like the feed's cards after them
//   - db.getDisplayNames() answers many usernames in one read, case-insensitively
//   - The Rundown's day card: the AI's input, the plain fallback card's sentences and its highlights
//   - stream chat's "Replying to …" bar (from a message's menu as from the message itself)
//   node --import ./test/helpers/pg-preload.mjs test/display-names-everywhere.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const user = (id, name, display) => raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
        .run(id, name, display, name.padEnd(32, 'k'));
    await user(7701, 'alexdn', 'Alex D');
    await user(7702, 'plainbob', null);

    // one read, any casing; a person without a display name keeps the username; an unknown name is absent
    const names = await db.getDisplayNames(['ALEXDN', 'plainbob', 'nobody-here', '', null]);
    assert.equal(names.get('alexdn'), 'Alex D');
    assert.equal(names.get('plainbob'), 'plainbob');
    assert.equal(names.has('nobody-here'), false);

    // the home AI Moments picks: named by their owner's account id, never by a stored handle
    await user(7703, 'renamedcarl', 'Carl Now');      // stored as 'oldcarl', renamed since
    await user(7704, 'oldcarl', 'Someone Else');      // the old handle now belongs to another person
    const home = require('../server/home/routes');
    const media = require('../server/media-client');
    let visibility = 'private';
    const ownerIds = [7701, 7702, 7703, 7701, null];
    let details = 0;
    media.getVod = async () => { details++; throw new Error('unexpected VOD detail read'); };
    const streams = new Map();
    for (const [index, owner] of ownerIds.entries()) {
        if (!owner) continue;
        const stream = (await db.run("INSERT INTO streams (user_id) VALUES (?) RETURNING id", [owner])).lastInsertRowid;
        streams.set(index + 11, Number(stream));
        await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 10, ?)", [stream, index + 11]);
    }
    media.rundownSourceAuthority = async (stream, vod) =>
        streams.get(vod) === stream ? { exists: true, visibility } : null;
    // Stamped by the moments job (freshUntil: until when it may be shown). A pick without its owner's id is not shown at
    // all (its channel's AI opt-out cannot be read), whatever its stored handle says.
    const freshUntil = Date.now() + 3600_000;
    await db.setState('home_hero_moments', JSON.stringify({ moments: [
        { vodId: 11, title: 'Kitchen Fog Apocalypse', thumbnail: 'https://img.example/a.jpg', username: 'ALEXDN', userId: 7701, offset: 40, freshUntil },
        { vodId: 12, title: 'Laptop Tumble', thumbnail: 'https://img.example/b.jpg', username: 'plainbob', userId: 7702, offset: 5, freshUntil },
        { vodId: 13, title: 'Old Handle', thumbnail: 'https://img.example/c.jpg', username: 'oldcarl', userId: 7703, offset: 9, freshUntil },
        { vodId: 14, title: 'Before ids', thumbnail: 'https://img.example/d.jpg', username: 'alexdn', offset: 1, freshUntil },
        { vodId: 15, title: 'No owner', thumbnail: 'https://img.example/e.jpg', username: 'oldcarl', offset: 2, freshUntil },
    ] }));
    const credits = async () => (await home.heroMoments()).map((m) => m.display_name);
    assert.deepEqual(await credits(), [], 'a private recording\'s moments are not shown, so they name nobody; picks without an owner id are not shown');
    assert.equal(details, 0, 'public credits never call the VOD detail handler');
    visibility = 'public';
    const moments = await home.heroMoments();
    assert.deepEqual(moments.map((m) => [m.username, m.display_name]), [
        ['alexdn', 'Alex D'],               // case of the stored handle does not matter
        ['plainbob', 'plainbob'],           // no name set: the username
        ['renamedcarl', 'Carl Now'],        // renamed: the credit follows the person, not the old handle's new holder
    ], 'every AI Moment names its owner as they set it (one without an owner id or a known recording is not shown)');

    const authority = media.rundownSourceAuthority;
    for (const proof of [{ exists: true, visibility: 'link' }, { exists: true, visibility: 'people' }, { visibility: 'public' }]) {
        media.rundownSourceAuthority = async () => proof;
        assert.deepEqual(await credits(), [], 'only a confirmed public recording is shown and names its owner');
    }
    media.rundownSourceAuthority = authority;
    assert.equal((await credits()).length, 3);
    media.rundownSourceAuthority = async () => null;
    const outage = await home.heroMoments();
    assert.equal(outage.length, 3, 'an outage keeps recently confirmed moments');
    assert.ok(outage.every((m) => m.display_name === null && m.credit_status === 'unavailable'));
    media.rundownSourceAuthority = async () => ({ exists: false, visibility: null });
    assert.deepEqual(await home.heroMoments(), [], 'a recording Media says is gone is not shown');
    media.rundownSourceAuthority = authority;
    assert.deepEqual(await credits(), moments.map((m) => m.display_name));
    await db.run('UPDATE streams SET user_id = 7704 WHERE id = ?', [streams.get(11)]);
    assert.equal((await credits())[0], null, 'a stored owner must match the recording');
    const lookup = db.getPeopleByIds;
    db.getPeopleByIds = async () => { throw new Error('database unavailable'); };
    try {
        assert.ok((await home.heroMoments()).slice(0, 4).every((m) => m.display_name === null && m.credit_status === 'unavailable'));
    } finally { db.getPeopleByIds = lookup; }

    await db.run("UPDATE stream_history SET end_sec = NULL WHERE vod_id = 12");
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 10, 13)", [streams.get(14)]);
    assert.deepEqual((await credits()).slice(1, 3), [null, null], 'unfinished or conflicting recording bindings cannot grant a name');

    // The Rundown's day card
    const today = require('../server/rundown/today');
    const takes = [
        { id: 1, stream_id: 5, what: 'fixed the bike', take: 'it rides', time: '2026-12-20 10:00:00', channel: { username: 'alexdn', display_name: 'Alex D' }, topic: { title: 'Bikes' } },
        { id: 2, stream_id: 6, what: 'cooked', take: 'too much fog', time: '2026-12-20 11:00:00', channel: { username: 'plainbob', display_name: 'plainbob' }, topic: null },
    ];
    const input = today.cardInput('2026-12-20', takes);
    assert.deepEqual(input.takes.map((t) => t.streamer), ['Alex D', 'plainbob'], 'the AI is told the names people set');
    const card = today.fallbackCard('2026-12-20', takes, takes.length, Date.now(), 2);
    // A stored card: each highlight is credited to its take's owner by account id, as they are named now; the prose is
    // the approved words as stored (12-21 review: rewriting it touched ordinary words and quotes and left short and old
    // names stale), and nothing asks the AI.
    await user(7705, 'cy', 'Cy Short');               // a two-letter handle
    await user(7706, 'bikeguy', 'Bike Guy');          // the take's owner, renamed since: was "oldbike"
    await user(7707, 'oldbike', 'Not The Owner');     // the old handle, now someone else's
    const stream = async (uid) => (await db.run("INSERT INTO streams (user_id, title, category, protocol, is_live, started_at) VALUES (?, 'x', 'irl', 'webrtc', 0, '2026-12-19 09:00:00') RETURNING id", [uid])).lastInsertRowid;
    const take = async (sid, uid) => (await db.run(`INSERT INTO rundown_segments (stream_id, user_id, start_sec, end_sec, title, what, take, said_at)
        VALUES (?, ?, 0, 10, 't', 'w', 'k', '2026-12-19 10:00:00') RETURNING id`, [sid, uid])).lastInsertRowid;
    const t1 = await take(await stream(7701), 7701);
    const t2 = await take(await stream(7706), 7706);
    const t3 = await take(await stream(7705), 7705);
    const prose = 'alexdn fixed the bike while oldbike said "plainbob is my cat"; cy laughed.';
    const stale = { status: 'ready', version: today.CARD_VERSION, date: '2026-12-19', written_by: 'ai', headline: 'Bikes and fog', summary: prose,
        take_ids: [t1, t2, t3],
        highlights: [
            { take_id: t1, line: 'it rides', stream_id: 5, username: 'alexdn', topic: 'Bikes', url: '/rundown/e/5#rd-take-1' },
            { take_id: t2, line: 'old handle', stream_id: 6, username: 'oldbike', display_name: 'Old Bike', topic: null, url: '/x' },
            { take_id: t3, line: 'short', stream_id: 7, username: 'cy', display_name: 'cy', topic: null, url: '/y' },
        ] };
    await db.setSetting(today.KEY('2026-12-19'), JSON.stringify(stale));
    const back = await today.get('2026-12-19');
    assert.deepEqual(back.highlights.map((h) => [h.username, h.display_name]), [
        ['alexdn', 'Alex D'],              // named at read time
        ['bikeguy', 'Bike Guy'],           // the take's owner, renamed: never the old handle's new holder
        ['cy', 'Cy Short'],                // a short handle is named too
    ], 'each highlight credits its take\'s owner');
    // A take that is gone withholds the card (12-21 second review): never a credit by handle, never words from a deleted take.
    await db.setSetting(today.KEY('2026-12-19'), JSON.stringify({ ...stale, take_ids: [t1, t2, t3, 999999] }));
    assert.equal(await today.get('2026-12-19'), null, 'a deleted take withholds the card');
    await db.setSetting(today.KEY('2026-12-19'), JSON.stringify(stale));
    assert.equal(back.summary, prose, 'the approved prose is kept word for word');
    assert.match(today.ssrHtml(back), /Alex D · Bikes/, 'the server-rendered highlight names the person');
    assert.match(today.ssrHtml(back), /Bike Guy/);
    assert.doesNotMatch(today.ssrHtml(back), /Not The Owner/, 'a reused handle never takes the credit');
    assert.ok(card && /Alex D/.test(card.summary) && !/\balexdn\b/.test(card.summary), 'the plain card says "Alex D": ' + (card && card.summary));
    assert.ok(card.highlights.every((h) => h.display_name), 'each highlight carries the name');
    assert.equal(card.highlights.find((h) => h.username === 'alexdn').display_name, 'Alex D');

    // stream chat's reply bar
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
    const pick = (name) => { const start = src.indexOf('function ' + name + '('); assert.notEqual(start, -1, name); return src.slice(start, src.indexOf('\n}', start) + 2); };
    const { document } = parseHTML('<div class="chat-input-area"><div class="chat-input-row"></div></div>');
    const make = new Function('document', 'esc', 'RELAY_BADGE', '_spoilFree', 'getChatEl', 'clearChatEdit',
        'let _chatEditing = false, _chatReplyTo = null;\n'
        + ['chatRawUsername', 'chatPersonLabel', 'isRelayPlatform', 'parseRelayUsername', '_chatActionBtn', 'clearChatReply', 'setChatReply'].map(pick).join('\n')
        + '\nreturn { setChatReply };');
    const { setChatReply } = make(document, (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;'), { twitch: {}, yt: {}, robotstreamer: {} },
        (s) => s, () => ({}), () => {});
    const bar = () => document.querySelector('.chat-reply-bar strong').textContent;
    setChatReply({ id: 1, username: 'alexdn', display_name: 'Alex D', message: 'hi' });
    assert.equal(bar(), 'Alex D', 'replying to a message: its author\'s name');
    setChatReply({ id: 2, username: 'plainbob', message: 'yo' });
    assert.equal(bar(), 'plainbob', 'no name set: the username');
    setChatReply({ id: 3, username: '[Twitch] OtherPerson', display_name: 'Not theirs', message: 'x' });
    assert.equal(bar(), '[Twitch] OtherPerson', 'a relayed person keeps their platform name');
    // the message menu's Reply carries the name the message showed
    assert.match(pick('ctxReply'), /display_name: menu\.dataset\.replyName/);

    console.log('display names everywhere: AI Moments, the lookup, The Rundown\'s card and chat\'s reply bar use the name people set');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
