'use strict';
// Names wear what they have equipped (12-16, the owner: "users are still missing their hats/equips/name effects … on
// user's names everywhere"): shared 4.457.0's navbar dresses every element with data-ov-subject="usr_…" (or
// data-ov-user="<username>"). Live marks its names — chat lines, who's here, the channel header, the Star card, home
// cards and the content feed — and draws no old per-message hat/badge/effect beside a marked name.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const chat = read('public/js/chat.js');
const home = read('public/js/app-home.js');
const channel = read('public/js/app-channel.js');
const feed = read('public/js/content-feed.js');

assert.ok(chat.includes('function chatNameAttrs(msg, username)'), 'chat names get data-ov-subject / data-ov-user');
assert.ok(chat.includes("if (typeof subj === 'string' && OV_NAME_SUBJECT.test(subj)) return ` data-ov-subject=\"${esc(subj)}\"`"));
assert.ok(chat.includes("if (typeof u === 'string' && OV_NAME_USER.test(u)) return ` data-ov-user=\"${esc(u)}\"`"));
assert.ok(chat.includes('const nameMarked = !!nameAttrs;'));
assert.ok(chat.includes('if (!nameMarked && msg.badgeFX'), 'no old badge beside a marked chat name');
assert.ok(chat.includes('if (!nameMarked && msg.hatFX && msg.hatFX.hatChar)'), 'no old hat beside a marked chat name');
assert.ok(chat.includes('const nameFXClass = !nameMarked && msg.nameFX?.cssClass'), 'no old name effect beside a marked name');
assert.ok(chat.includes('const hasParticles = !nameMarked && msg.particleFX?.chars'), 'no old particles beside a marked name');
assert.ok(chat.includes("data-anon=\"${isAnon ? '1' : ''}\"${nameAttrs} oncontextmenu="), 'the chat-user span carries the attribute');
assert.ok(chat.includes('class="fullscreen-chat-user"${nameAttrs}'), 'fullscreen chat names carry it too');
assert.ok(chat.includes('<span class="chat-users-name"${chatNameAttrs(u, u.username)}>'), 'the who\'s-here list carries it');
assert.ok(chat.includes('subject: m.subject || undefined,') && chat.includes('subject: m.subject || null,'), 'history rows keep the subject');
assert.ok(channel.includes('_ovNameAttr(ch)'), 'the channel header name carries it');
assert.ok(read('server/streaming/routes.js').includes('subjectOf(channel.user_id)'), 'the channel API answers with the owner\'s subject');
assert.ok(home.includes('const nameAttr = _ovNameAttr(s);') && home.includes('<span${nameAttr}>${name}</span>'), 'the Star card name carries it');
assert.ok(read('server/home/routes.js').includes('attachSubjects([data.star])'), 'the Star API answers with their subject');
assert.ok(home.includes('<span${_ovNameAttr(ch)}>'), 'trending cards mark the creator');
assert.ok(home.includes('<span${_ovNameAttr(v)}>') && home.includes('<span${_ovNameAttr(c)}>'), 'recent VODs and clips mark the creator');
// 12-18 (the owner: "the @ is dumb here"): no bare @ before the decorated name (its badge landed between them).
assert.ok(home.includes('<span${_ovNameAttr(s)}${s.username ?') && !home.includes('@<span${_ovNameAttr(s)}>'), 'stream cards mark the name, no stray @');
assert.ok(feed.includes('function nameAttrs(person, username)') && feed.includes('nameAttrs(it.channel)') && feed.includes('nameAttrs(it.by)'), 'the content feed marks creators and clippers');
console.log('names wear items: chat, who\'s here, channel header, Star card, home cards and the content feed');
