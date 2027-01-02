'use strict';
/**
 * The RTMP door (OpenRestream docs/rtmp-door.md; LIVE_RTMP_DOOR, off by default). OBS connects to OpenRestream's RTMP
 * ingest, which holds its connection in a process an update of Live never restarts, asks Live whether the key is
 * Live's, and pushes the stream as it is to Live's RTMP server on a loopback port. When Live restarts only that push
 * drops; OpenRestream pushes again 500 ms later and Live takes it as the same stream going on.
 *
 *   ask({ key, address })   POST /internal/openre/rtmp-key: the checks a publish gets (the key, a banned person, a
 *                           banned address, the slot, the account) → { status: 200 | 403 | 404, body }. A yes gives a
 *                           one-time name for the key: rtmp://127.0.0.1:<door port>/live/<name>, and the video Live
 *                           takes (obs-refused.js TAKES): OpenRestream refuses any other in words (the refused route).
 *   load()                  at start: the names still good (they survive a restart; kept as a SHA-256 only)
 *   take(name, from)        the RTMP server, at a publish on the door port: → { streamKey, address, … } or null.
 *                           Only from 127.0.0.1. Synchronous: the publish path is rewritten before it is registered.
 *   carry(entry, streamId)  the name carried this stream: good until 15 minutes after it (called again each heartbeat)
 *
 * Live ends a stream at the door too (the contract's section 3): OpenRestream holds OBS, so closing the loopback push
 * alone ends nothing, OpenRestream would push again 500 ms later. Each of these asks OpenRestream to close OBS's side
 * (POST <LIVE_RTMP_DOOR_OPENRE_URL>/internal/rtmp-door/<stream_ref>/end, Live's service token with openre.session.end),
 * only for a stream a name was given for, at most 2 s, and never throws: the caller does not wait for it.
 *   endStream(stream, why)       End now, a force end by staff, dead air: the door streams that carried this stream row
 *   endForUser(userId, why)      a ban, a deleted account: every door stream of the person; their names are gone too
 *   endForAddress(ip, why)       an address banned: every door stream OBS sends from there
 *   renewed({ slotId | userId }) a renewed key: the old key's door streams end and every name given for it is gone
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
const END_WAIT_MS = 2000;                 // the longest Live waits for OpenRestream to close OBS's side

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
        live_url: `rtmp://127.0.0.1:${port()}/live/${name}`, hold_s: HOLD_S, video: [...require('./obs-refused').TAKES] } };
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

/** The door's name for a stream: the slot's, or the person's own key's. The same as ask()'s stream_ref. */
const refOf = (e) => (e.slotId != null ? `live:managed_stream:${e.slotId}` : `live:user:${e.userId}`);

let tokens = null;
let tokensAt = '';
function serviceTokens(network, secret) {
    const at = `${network}|${secret}`;
    if (tokens && tokensAt === at) return tokens;
    const { createServiceTokenClient } = require('openvibe-sdk/auth');
    tokens = createServiceTokenClient({ tokenUrl: `${network}/oauth/token`, clientId: process.env.OV_OAUTH_CLIENT_ID || 'live', clientSecret: secret,
        audience: 'openvibe.openre', scope: 'openre.session.end', timeoutMs: END_WAIT_MS });
    tokensAt = at;
    return tokens;
}

const ending = new Map();   // stream_ref → the end on its way (two callers, one request)

/** Ask OpenRestream to close OBS's side of one door stream. → 'ended' | 'none' (not in the door) | 'failed' | 'off'. */
function endRef(ref, why = 'end') {
    if (ending.has(ref)) return ending.get(ref);
    const secret = process.env.OV_OAUTH_CLIENT_SECRET || '';
    if (!enabled() || require('../drill').enabled || !secret) return Promise.resolve('off');
    const base = String(process.env.LIVE_RTMP_DOOR_OPENRE_URL || 'http://127.0.0.1:4500').replace(/\/+$/, '');
    const network = String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    const work = (async () => {
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(new Error(`no answer in ${END_WAIT_MS / 1000} s`)), END_WAIT_MS);
        try {
            const late = new Promise((resolve, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true }));
            const headers = await Promise.race([serviceTokens(network, secret).authHeaders(), late]);
            const res = await fetch(`${base}/internal/rtmp-door/${encodeURIComponent(ref)}/end`, { method: 'POST', headers, signal: abort.signal });
            if (res.status === 200 || res.status === 404) return res.status === 200 ? 'ended' : 'none';
            throw new Error(`answered ${res.status}`);
        } catch (err) {
            console.warn(`[RTMP door] ${why}: OpenRestream did not close ${ref}: ${err.message}`);
            return 'failed';
        } finally { clearTimeout(timer); }
    })().finally(() => ending.delete(ref));
    ending.set(ref, work);
    return work;
}

/** End the door streams of the names `match` picks (forget: the names go too). → [outcome per stream_ref] */
async function endMatching(match, why, { forget = false } = {}) {
    const picked = [...names.values()].filter(match);
    if (!picked.length) return [];
    if (forget) {
        for (const e of picked) names.delete(e.nameHash);
        await Promise.all(picked.map((e) => db.run('DELETE FROM rtmp_door_names WHERE name_hash = ?', [e.nameHash])))
            .catch((err) => console.warn(`[RTMP door] ${why}: names not removed: ${err.message}`));
    }
    return await Promise.all([...new Set(picked.map(refOf))].map((ref) => endRef(ref, why)));
}

const endStream = (stream, why = 'end') => endMatching((e) => stream && e.streamId === Number(stream.id), why);
const endForUser = (userId, why = 'ban') => endMatching((e) => e.userId === Number(userId), why, { forget: true });
const endForAddress = (ip, why = 'address ban') => endMatching((e) => e.address === plainAddress(ip), why);
const renewed = ({ slotId = null, userId = null } = {}) => endMatching((e) => (slotId != null
    ? e.slotId === Number(slotId) : e.slotId == null && e.userId === Number(userId)), 'key renewed', { forget: true });

/**
 * The callers' form, soon((door) => door.endForUser(id)): never awaited, never throws. It starts once the caller's
 * transaction commits (a rollback ends nothing) and outside it, so its own queries never join a finished transaction.
 */
function soon(start) {
    const go = () => { Promise.resolve(module.exports).then(start).catch((err) => console.warn(`[RTMP door] ${err.message}`)); };
    let d = null;
    try { d = db.getDb(); } catch { /* no database yet */ }
    if (d && typeof d.afterCommit === 'function' && typeof d.detached === 'function') d.afterCommit(() => { d.detached(go); });
    else go();
}

module.exports = { enabled, port, owner, ask, load, take, carry, fromLoopback, refOf, endRef, endStream, endForUser, endForAddress, renewed, soon,
    HOLD_S, AFTER_MS, END_WAIT_MS };
