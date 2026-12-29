'use strict';
// A clip's chat line (server/media-proxy/clip-notify.js _sendOne) is not said for an unlisted slot or a clip that is not
// public for everyone, asked when the sweeper sends it, not only when the line was scheduled. What this proves:
//   - an unlisted slot's clip: no line, and it is not asked about again;
//   - a failed read of the slot: no line now, and it stays due (asked again on the next sweep);
//   - a clip shared with named people only, or unlisted, whatever its old fields say: no line;
//   - made unlisted during the title wait and the reads before the line: no line;
//   - Chat answers 503, and before its retry the slot is made unlisted, the clip private, or Media fails: the retry
//     sends nothing (the real chat-delivery and chat-client, only fetch and the service token stubbed);
//   - a listed, public clip still goes out, through a retry too.
//   node test/clip-notify-unlisted.test.js
const assert = require('assert');

process.env.NODE_ENV = 'test';
process.env.OV_CHAT_INTERNAL_URL = 'http://chat.test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const db = require('../server/db/database');
const media = require('../server/media-client');
const chatClient = require('../server/chat/chat-client');
const principal = require('../server/net/network-principal');
const notify = require('../server/media-proxy/clip-notify');

const unlistedIds = new Set();
const unlistedFails = new Set();
const marked = [];
db.getStreamById = async (id) => ({ id: Number(id), user_id: 500 + Number(id), title: `Stream ${id}`, is_live: 1, managed_stream_id: null });
db.isStreamUnlisted = async (id) => { if (unlistedFails.has(Number(id))) throw new Error('db down'); return unlistedIds.has(Number(id)); };
db.markClipNotifiedState = async (id) => { marked.push(Number(id)); };
db.getUserById = async (id) => ({ id, username: 'alice', display_name: 'Alice' });
db.getClipAiState = async () => null;

const clips = new Map();
const mediaFails = new Set();
const put = (id, streamId, extra = {}) => clips.set(id, {
    id, stream_id: streamId, user_id: 7, title: 'Triple kill', status: 'ready', visibility: 'public', is_public: true,
    created_at: new Date().toISOString(), duration_seconds: 20, ...extra,
});
let onRead = null;   // (id) → runs on each Media read (a change made while the sweeper waits)
media.getClip = async (id) => {
    id = Number(id);
    if (onRead) await onRead(id);
    if (mediaFails.has(id)) throw new Error('media down');
    return clips.has(id) ? { ...clips.get(id) } : null;
};

const bodies = [];
let answer = null;   // (body) → Chat's status for this attempt
principal.serviceHeaders = async () => ({ Authorization: 'Bearer test' });
principal.configured = () => true;
chatClient._setRetryMs([0, 0, 0]);
globalThis.fetch = async (url, o) => {
    const body = JSON.parse(o.body);
    bodies.push(body);
    const status = answer ? await answer(body) : 200;
    return { status, json: async () => ({ id: bodies.length }) };
};
const keepAlive = setInterval(() => {}, 60000);   // Chat's backoff timer is unref'd
const reset = () => { bodies.length = 0; marked.length = 0; answer = null; onRead = null; };

(async () => {
    // A listed, public clip goes out (the checks are not a blanket no).
    reset(); put(100, 10);
    await notify._sendOne(100);
    assert.strictEqual(bodies.length, 1, 'a public clip of a listed slot is said');
    assert.strictEqual(bodies[0].message_type, 'clip');
    assert.deepStrictEqual(marked, [100]);

    // An unlisted slot's clip.
    reset(); put(101, 11); unlistedIds.add(11);
    await notify._sendOne(101);
    assert.strictEqual(bodies.length, 0, "an unlisted slot's clip: no line");
    assert.deepStrictEqual(marked, [101], 'and it is not asked about again');

    // The slot's read fails: nothing now, still due.
    reset(); put(102, 12); unlistedFails.add(12);
    await notify._sendOne(102);
    assert.strictEqual(bodies.length, 0, 'a failed read of the slot: no line');
    assert.deepStrictEqual(marked, [], 'it stays due, asked again on the next sweep');

    // Shared with named people only, whatever visibility and is_public say; and an unlisted clip.
    reset(); put(103, 13, { audience: 'people' });
    await notify._sendOne(103);
    put(104, 13, { visibility: 'unlisted', is_public: false });
    await notify._sendOne(104);
    assert.strictEqual(bodies.length, 0, 'a clip not public for everyone: no line');
    assert.deepStrictEqual(marked, [103, 104]);

    // Made unlisted while the sweeper read the clip's maker (after the first checks): asked again before the line.
    reset(); put(105, 15);
    const realUser = db.getUserById;
    db.getUserById = async (id) => { unlistedIds.add(15); return realUser(id); };
    await notify._sendOne(105);
    db.getUserById = realUser;
    assert.strictEqual(bodies.length, 0, 'made unlisted before the line went: no line');

    // Chat answers 503; before the retry the slot is made unlisted.
    reset(); put(106, 16);
    answer = async () => { answer = null; unlistedIds.add(16); return 503; };
    await notify._sendOne(106);
    assert.strictEqual(bodies.length, 1, "made unlisted before Chat's retry: the retry sends nothing");

    // Chat answers 503; before the retry the clip is shared with named people only.
    reset(); put(107, 17);
    answer = async () => { answer = null; clips.set(107, { ...clips.get(107), audience: 'people' }); return 503; };
    await notify._sendOne(107);
    assert.strictEqual(bodies.length, 1, "shared with named people before Chat's retry: the retry sends nothing");

    // Chat answers 503; before the retry Media fails: a clip that cannot be read is not public now.
    reset(); put(108, 18);
    answer = async () => { answer = null; mediaFails.add(108); return 503; };
    await notify._sendOne(108);
    assert.strictEqual(bodies.length, 1, "Media fails before Chat's retry: the retry sends nothing");

    // Chat answers 503; before the retry the slot's read fails.
    reset(); put(109, 19);
    answer = async () => { answer = null; unlistedFails.add(19); return 503; };
    await notify._sendOne(109);
    assert.strictEqual(bodies.length, 1, "the slot's read fails before Chat's retry: the retry sends nothing");

    // Nothing changes: Chat's 503 is retried with the same key and the line goes.
    reset(); put(110, 20);
    answer = async () => { answer = null; return 503; };
    await notify._sendOne(110);
    assert.strictEqual(bodies.length, 2, 'the line is retried');
    assert.strictEqual(bodies[0].key, bodies[1].key, 'with its key');

    clearInterval(keepAlive);
    quiet('clip notify, unlisted and not public: all checks passed');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
