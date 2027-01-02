'use strict';
/**
 * The RTMP door (OpenRestream docs/rtmp-door.md; LIVE_RTMP_DOOR, off by default). OBS connects to OpenRestream's RTMP
 * ingest, which holds its connection in a process an update of Live never restarts, asks Live whether the key is
 * Live's, and pushes the stream as it is to Live's RTMP server on a loopback port. When Live restarts only that push
 * drops; OpenRestream pushes again 500 ms later and Live takes it as the same stream going on.
 *
 *   ask({ key, address })   POST /internal/openre/rtmp-key: the checks a publish gets (the key, a banned person, a
 *                           banned address, the slot, the account) → { status: 200 | 403 | 404, body }. A yes gives a
 *                           one-time name for the key: rtmp://127.0.0.1:<door port>/live/<name>.
 *   load()                  at start: the names still good (they survive a restart; kept as a SHA-256 only)
 *   take(name, from)        the RTMP server, at a publish on the door port: → { streamKey, address, … } or null.
 *                           Only from 127.0.0.1. Synchronous: the publish path is rewritten before it is registered.
 *   carry(entry, streamId)  the name carried this stream: good until 15 minutes after it (called again each heartbeat)
 *
 * The name stands in for the key in the push's path only: it is never logged, put in an event, a page or an answer
 * other than OpenRestream's. A renewed key ends every name given for the old one.
 */
const crypto = require('node:crypto');
const net = require('node:net');
const db = require('../db/database');

const HOLD_S = 120;                       // OpenRestream keeps OBS connected this long while Live does not take the push
const AFTER_MS = 15 * 60 * 1000;          // a name is good while its stream lasts and 15 minutes after
const KEY_RE = /^[a-zA-Z0-9_-]{8,128}$/;  // the shape rtmp-server.js takes for a key

const enabled = () => /^(1|true|on|yes)$/i.test(String(process.env.LIVE_RTMP_DOOR || '').trim());
const port = () => parseInt(process.env.LIVE_RTMP_DOOR_PORT || '1937', 10);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const plainAddress = (a) => { const s = String(a || '').trim(); return s.startsWith('::ffff:') && net.isIP(s.slice(7)) === 4 ? s.slice(7) : s; };
const fromLoopback = (a) => plainAddress(a) === '127.0.0.1';

let names = new Map();   // name_hash → { nameHash, streamKey, keyHash, userId, slotId, address, streamId, expiresMs }

/** The person and slot a key stands for, as rtmp-server.js finds them. */
async function owner(key) {
    const user = await db.getUserByStreamKey(key);
    const slot = user ? null : await db.getManagedStreamByStreamKey(key);
    const person = user || (slot ? await db.getUserById(slot.user_id) : null);
    return person ? { person, slot, user } : null;
}

async function ask({ key, address } = {}) {
    const from = plainAddress(address);
    if (typeof key !== 'string' || !net.isIP(from)) return { status: 400, body: { error: 'a key and the address it came from' } };
    if (!KEY_RE.test(key)) return { status: 404, body: { error: 'not a Live key' } };
    const found = await owner(key);
    if (!found) return { status: 404, body: { error: 'not a Live key' } };
    const { person, slot, user } = found;
    if (person.is_banned || person.deleted_at) return { status: 403, body: { error: 'refused' } };
    if (await db.isIpBanned(from, null)) return { status: 403, body: { error: 'refused' } };
    if (await require('../openre/authority').refusesLiveIngest({ managedStream: slot, user: slot ? null : user, protocol: 'rtmp' })) {
        return { status: 403, body: { error: 'refused' } };
    }
    const now = Date.now();
    await db.run('DELETE FROM rtmp_door_names WHERE expires_ms < ?', [now]);
    for (const [h, e] of names) if (e.expiresMs < now) names.delete(h);
    const name = crypto.randomBytes(24).toString('base64url');
    const entry = { nameHash: sha(name), streamKey: key, keyHash: sha(key), userId: Number(person.id), slotId: slot ? Number(slot.id) : null,
        address: from, streamId: null, expiresMs: now + AFTER_MS };
    await db.run('INSERT INTO rtmp_door_names (name_hash, key_hash, user_id, managed_stream_id, address, expires_ms) VALUES (?, ?, ?, ?, ?, ?)',
        [entry.nameHash, entry.keyHash, entry.userId, entry.slotId, entry.address, entry.expiresMs]);
    names.set(entry.nameHash, entry);
    const userRef = `live:user:${person.id}`;
    const slotRef = slot ? `live:managed_stream:${slot.id}` : null;
    return { status: 200, body: { stream_ref: slotRef || userRef, slot_ref: slotRef, user_ref: userRef,
        live_url: `rtmp://127.0.0.1:${port()}/live/${name}`, hold_s: HOLD_S } };
}

/** The names still good, with the key each stands for today (a renewed key: the name is gone). */
async function load() {
    const rows = await db.all(`SELECT d.*, COALESCE(m.stream_key, u.stream_key) AS stream_key FROM rtmp_door_names d
        JOIN users u ON u.id = d.user_id LEFT JOIN managed_streams m ON m.id = d.managed_stream_id
        WHERE d.expires_ms >= ?`, [Date.now()]);
    const next = new Map();
    for (const r of rows) {
        if (!r.stream_key || sha(r.stream_key) !== r.key_hash) continue;
        next.set(r.name_hash, { nameHash: r.name_hash, streamKey: r.stream_key, keyHash: r.key_hash, userId: Number(r.user_id),
            slotId: r.managed_stream_id == null ? null : Number(r.managed_stream_id), address: r.address,
            streamId: r.stream_id == null ? null : Number(r.stream_id), expiresMs: Number(r.expires_ms) });
    }
    for (const [h, e] of names) if (!next.has(h)) next.set(h, e);   // given while this read ran
    names = next;
    return names.size;
}

function take(name, from) {
    if (!fromLoopback(from) || typeof name !== 'string' || !KEY_RE.test(name)) return null;
    const entry = names.get(sha(name));
    return entry && entry.expiresMs >= Date.now() ? entry : null;
}

async function carry(entry, streamId) {
    entry.streamId = Number(streamId);
    entry.expiresMs = Date.now() + AFTER_MS;
    await db.run('UPDATE rtmp_door_names SET stream_id = ?, expires_ms = ? WHERE name_hash = ?', [entry.streamId, entry.expiresMs, entry.nameHash]);
}

module.exports = { enabled, port, ask, load, take, carry, fromLoopback, HOLD_S, AFTER_MS };
