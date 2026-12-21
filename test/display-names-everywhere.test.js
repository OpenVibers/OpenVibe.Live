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

    // the home AI Moments picks
    await db.setState('home_hero_moments', JSON.stringify({ moments: [
        { vodId: 11, title: 'Kitchen Fog Apocalypse', thumbnail: 'https://img.example/a.jpg', username: 'alexdn', offset: 40 },
        { vodId: 12, title: 'Laptop Tumble', thumbnail: 'https://img.example/b.jpg', username: 'plainbob', offset: 5 },
    ] }));
    const moments = await require('../server/home/routes').heroMoments();
    assert.deepEqual(moments.map((m) => [m.username, m.display_name]), [['alexdn', 'Alex D'], ['plainbob', 'plainbob']],
        'every AI Moment carries the name the person set');

    // The Rundown's day card
    const today = require('../server/rundown/today');
    const takes = [
        { id: 1, stream_id: 5, what: 'fixed the bike', take: 'it rides', time: '2026-12-20 10:00:00', channel: { username: 'alexdn', display_name: 'Alex D' }, topic: { title: 'Bikes' } },
        { id: 2, stream_id: 6, what: 'cooked', take: 'too much fog', time: '2026-12-20 11:00:00', channel: { username: 'plainbob', display_name: 'plainbob' }, topic: null },
    ];
    const input = today.cardInput('2026-12-20', takes);
    assert.deepEqual(input.takes.map((t) => t.streamer), ['Alex D', 'plainbob'], 'the AI is told the names people set');
    const card = today.fallbackCard('2026-12-20', takes, takes.length, Date.now(), 2);
    assert.ok(card && /Alex D/.test(card.summary) && !/\balexdn\b/.test(card.summary), 'the plain card says "Alex D": ' + (card && card.summary));
    assert.ok(card.highlights.every((h) => h.display_name), 'each highlight carries the name');
    assert.equal(card.highlights.find((h) => h.username === 'alexdn').display_name, 'Alex D');

    // stream chat's reply bar
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
    const pick = (name) => { const start = src.indexOf('function ' + name + '('); assert.notEqual(start, -1, name); return src.slice(start, src.indexOf('\n}', start) + 2); };
    const { document } = parseHTML('<div class="chat-input-area"><div class="chat-input-row"></div></div>');
    const make = new Function('document', 'esc', 'RELAY_BADGE', '_spoilFree', 'getChatEl', 'clearChatEdit',
        'let _chatEditing = false, _chatReplyTo = null;\n'
        + ['chatRawUsername', 'chatPersonLabel', 'isRelayPlatform', 'parseRelayUsername', 'setChatReply'].map(pick).join('\n')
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
