'use strict';
/**
 * The Star of OpenVibe counts listed streams only (server/home/star-job.js), as the home pulse does: a streamer whose
 * recent streams are all unlisted (an unlisted slot, a private agent stream, a session kept unlisted) is no candidate,
 * their hours and viewers are not added to anyone's, and a star picked before that rule is replaced at the next check.
 */
const assert = require('assert');
const db = require('../server/db/database');

(async () => {
await db.initDb();
// Chat as it answers: a channel's window counts every stream's chat, a stream's total counts that stream's own.
const chatReads = require('../server/chat/chat-reads');
const chatBy = new Map();   // stream id -> { user, messages }
chatReads.windowStats = async (o = {}) => ({ messages: [...chatBy.values()].filter((c) => o.channelUserId && c.user === Number(o.channelUserId)).reduce((n, c) => n + c.messages, 0), chatters: 0 });
chatReads.streamStats = async (id) => ({ messages: (chatBy.get(Number(id)) || { messages: 0 }).messages, chatters: 0, sounds: 0 });
require('../server/ai/llm').isEnabled = () => false;

const ago = (min) => new Date(Date.now() - min * 60000).toISOString().replace('T', ' ').slice(0, 19);
const mk = async (username) => {
    await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
    return (await db.get('SELECT id FROM users WHERE username = ?', [username])).id;
};
const slot = async (uid, slug, set) => {
    const channel = await db.ensureChannel(uid);
    const id = Number((await db.createManagedStream({ user_id: uid, channel_id: channel.id, slug, title: slug, protocol: 'rtmp' })).lastInsertRowid);
    if (set) await db.run(`UPDATE managed_streams SET ${set} WHERE id = ?`, [id]);
    return id;
};
const stream = async (uid, msid, { hours = 1, peak = 1, kept = false } = {}) => db.run(
    'INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at, ended_at, duration_seconds, peak_viewers, kept_unlisted) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)',
    [uid, msid, 'Night', ago(600), ago(300), hours * 3600, peak, kept]);

const quiet = await mk('starquiet'), hidden = await mk('starhidden'), agent = await mk('staragent'), kept = await mk('starkept');
await stream(quiet, await slot(quiet, 'quiet-main'), { hours: 1, peak: 2 });
await stream(hidden, await slot(hidden, 'hidden-unl', 'unlisted = true'), { hours: 12, peak: 40 });
await stream(agent, await slot(agent, 'agent-desk', "kind = 'agent'"), { hours: 9, peak: 30 });
await stream(kept, null, { hours: 8, peak: 20, kept: true });
// A listed streamer with an unlisted slot too: only the listed stream counts toward their numbers.
await stream(quiet, await slot(quiet, 'quiet-unl', 'unlisted = true'), { hours: 20, peak: 90 });

// listed-chat-only: 5 lines in the listed stream, 4000 in the unlisted slot's stream.
for (const r of await db.all('SELECT s.id, ms.slug FROM streams s LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id WHERE s.user_id = ?', [quiet])) {
    chatBy.set(Number(r.id), { user: Number(quiet), messages: r.slug === 'quiet-unl' ? 4000 : 5 });
}

const job = require('../server/home/star-job');
const names = (await job.candidates()).map((c) => c.username);
assert.ok(names.includes('starquiet'), 'a streamer with a listed stream is a candidate');
for (const n of ['starhidden', 'staragent', 'starkept']) assert.ok(!names.includes(n), `${n}: unlisted streams make no candidate`);
const q = (await job.candidates()).find((c) => c.username === 'starquiet');
assert.deepStrictEqual([Number(q.sessions), Number(q.hours), Number(q.peak_viewers)], [1, 1, 2], 'an unlisted stream adds no hours, streams or viewers');
assert.strictEqual(Number(q.chat_lines), 5, 'the chat of an unlisted stream adds no chat lines to the score or to what the AI is told');

// A star picked from unlisted streams before this rule: the next check replaces it, numbers and all.
const old = { username: 'starhidden', headline: 'starhidden is today\'s star', reason: '12h live across 1 stream in the last two weeks, peaking at 40 viewers.',
    picked_at: Date.now() - 3600000, next_at: Date.now() + 20 * 3600000, by: 'score', history: ['starhidden'] };
await db.setState(job.STATE_KEY, JSON.stringify(old));
await db.setSetting('star_streamer', 'starhidden');
const read = db.get;
db.get = async () => { throw new Error('database busy'); };
let out;
try { out = await job.rotate(); } finally { db.get = read; }
assert.strictEqual(out.current, 'starhidden', 'a failed read keeps the star until the next check');
out = await job.rotate();
assert.strictEqual(out.picked, 'starquiet', 'the next check picks from listed streams');
const pick = await job.loadPick();
assert.strictEqual(pick.username, 'starquiet');
assert.ok(!/40 viewers|12h/.test(pick.reason), 'the new reason line counts listed streams only');
assert.strictEqual(await db.getSetting('star_streamer'), 'starquiet');
// A listed star keeps their day.
assert.strictEqual((await job.rotate()).current, 'starquiet');

// mixed-old-pick-reason-refreshed: the same, still eligible star was picked before the rule from listed and
// unlisted streams together (21h across 2 streams, 90 viewers; listed alone: 1h, 1 stream, 2 viewers). The home
// shows no line from that pick, and the next check keeps the star and rewrites the line from listed streams only.
const mixed = { username: 'starquiet', headline: 'starquiet hits 90 viewers', reason: '21h live across 2 streams in the last two weeks, peaking at 90 viewers.',
    picked_at: Date.now() - 3600000, next_at: Date.now() + 20 * 3600000, by: 'score', history: ['starquiet'] };
await db.setState(job.STATE_KEY, JSON.stringify(mixed));
assert.deepStrictEqual(job.shownLine(await job.loadPick()), { headline: null, reason: null }, 'a pick from before the rule shows no line');
out = await job.rotate();
assert.strictEqual(out.current, 'starquiet', 'the star keeps their day');
let fresh = await job.loadPick();
assert.strictEqual(fresh.username, 'starquiet');
assert.strictEqual(fresh.next_at, mixed.next_at);
assert.strictEqual(fresh.reason, '1h live across 1 stream in the last two weeks, peaking at 2 viewers.', 'the line counts listed streams only');
assert.ok(!/90|21h|2 streams/.test(`${fresh.headline} ${fresh.reason}`), 'nothing of the unlisted stream stays');
assert.deepStrictEqual(job.shownLine(fresh), { headline: fresh.headline, reason: fresh.reason });
assert.strictEqual((await job.rotate()).current, 'starquiet');
assert.strictEqual((await job.loadPick()).reason, fresh.reason, 'a line backed by listed streams stays as it is');
// A pick made under the rule whose counted stream later became unlisted: its numbers are no longer all listed.
await db.setState(job.STATE_KEY, JSON.stringify({ ...mixed, evidence: { sessions: 2, hours: 21, peak_viewers: 90 } }));
out = await job.rotate();
fresh = await job.loadPick();
assert.ok(out.refreshed && !/90|21h/.test(fresh.reason), 'a line whose streams are no longer all listed is rewritten');

// known-reduced-then-refresh-error: the check confirms the listed numbers fell below the pick's, then the read that
// would rewrite the line fails: the obsolete line is withheld all the same, and the next check rewrites it.
await db.setState(job.STATE_KEY, JSON.stringify({ ...mixed, evidence: { sessions: 2, hours: 21, peak_viewers: 90 } }));
let reads = 0;
db.get = async (...a) => { if (++reads === 2) throw new Error('database busy'); return read.apply(db, a); };
try { out = await job.rotate(); } finally { db.get = read; }
assert.strictEqual(out.refreshed, undefined, 'the rewrite did not happen');
fresh = await job.loadPick();
assert.strictEqual(fresh.username, 'starquiet', 'the star keeps their day');
assert.strictEqual(fresh.next_at, mixed.next_at);
assert.deepStrictEqual([fresh.headline, fresh.reason], [null, null], 'the obsolete line is withheld');
assert.deepStrictEqual(job.shownLine(fresh), { headline: null, reason: null });
out = await job.rotate();
assert.ok(out.refreshed, 'the next check rewrites the line');
assert.strictEqual((await job.loadPick()).reason, '1h live across 1 stream in the last two weeks, peaking at 2 viewers.');

// Nobody listed left to pick: the old star's reason line goes.
await db.run('UPDATE streams SET kept_unlisted = true WHERE user_id = ?', [quiet]);
await db.setState(job.STATE_KEY, JSON.stringify(old));
assert.ok((await job.rotate()).none);
const left = await job.loadPick();
assert.deepStrictEqual([left.headline, left.reason], [null, null], 'no numbers of unlisted streams stay on the home page');
console.log('✅ the Star of OpenVibe counts listed streams only');
process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
