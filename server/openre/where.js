'use strict';
/**
 * Where a slot's restreams run (the owner, 2027-01-01: "configure their own restreaming system using openvibe.link … so it
 * runs on their own PC or server … which means unlimited restream site slots"). OpenRestream keeps the choice on the
 * slot's stream definition (`where`: 'server' or 'own') and hands an 'own' stream's outputs only to the person's own
 * OpenVibe.Link machines (GET /api/v1/own-machines). Live shows the one choice in the Restream tab and never stores it.
 *
 * Off until LIVE_OWN_MACHINES is on and OpenRestream is configured; a slot with no OpenRestream definition of this person
 * answers { available: false } and its tab looks exactly as before. Live refuses 'own' with no machine of theirs ready
 * (the outputs would only wait) and any change while the slot is live (OpenRestream does not move a running output yet).
 * The choice applies only where OpenRestream sends the slot's restreams: a slot ingested there (ingest_authority
 * 'openre') or a person on OpenRestream's one feed (restream-by.js). While Live's own FFmpeg restreams them
 * (LIVE_RESTREAM_BY=live, the default) the tab looks as before: 'own' there would change nothing.
 */
const db = require('../db/database');
const client = require('./openre-client');
const { subjectOf } = require('../auth/identity-sync');
const { authorityOf } = require('./authority');
const { restreamBy } = require('./restream-by');

const WHERE = Object.freeze(['server', 'own']);
// OpenVibe.Link's installer and its page that picks the visitor's system (OpenVibe.Link README).
const GET_LINK = Object.freeze({ command: 'curl -fsSL https://openvibe.link/install | sh', download: 'https://openvibe.link/#install' });

const switchedOn = () => /^(1|true|on|yes)$/i.test(String(process.env.LIVE_OWN_MACHINES || '').trim()) && client.enabled();

class WhereError extends Error {
    constructor(status, message, code) { super(message); this.status = status; this.code = code || null; }
}

/** The slot of this Live user, its owner's subject and OpenRestream definition; null when the choice does not apply. */
async function contextOf(userId, managedStreamId) {
    const slot = await db.getManagedStreamById(managedStreamId);
    if (!slot || slot.user_id !== userId) throw new WhereError(403, 'Not your stream slot');
    if (!switchedOn()) return null;
    if (authorityOf(slot) !== 'openre' && await restreamBy(userId) !== 'openre') return null;
    const subject = await subjectOf(userId);
    if (!subject) return null;
    const stream = slot.openre_stream_id ? await client.getStream(slot.openre_stream_id, { subject }) : await client.streamForSlot(slot.id);
    if (!stream || !stream.id || stream.owner?.type !== 'user' || stream.owner.id !== subject) return null;
    return { slot, subject, stream };
}

/** The person's machines that can carry something now: a name they know and how many places each carries. */
async function machinesOf(subject) {
    const r = await client.request('GET', '/api/v1/own-machines', { subject });
    return (Array.isArray(r && r.machines) ? r.machines : []).filter((m) => m && m.state === 'ready' && typeof m.id === 'string')
        .map((m) => ({ id: m.id, name: String(m.name || '').slice(0, 80) || 'Your machine', carries: Number.isFinite(Number(m.carries)) ? Number(m.carries) : 0 }));
}

function answer(stream, machines) {
    return { available: true, where: stream.where === 'own' ? 'own' : 'server', machines, get_link: GET_LINK };
}

/** GET: { available: false } or { available, where, machines, get_link }. OpenRestream with own machines off = not available. */
async function read(userId, managedStreamId) {
    const ctx = await contextOf(userId, managedStreamId);
    if (!ctx) return { available: false };
    try {
        return answer(ctx.stream, await machinesOf(ctx.subject));
    } catch (err) {
        if (err.status === 404 && err.code === 'openre.own_machines_off') return { available: false };
        throw err;
    }
}

/** PUT: move the slot's restreams to 'server' or 'own'. Answers like read(). */
async function set(userId, managedStreamId, where) {
    if (!WHERE.includes(where)) throw new WhereError(400, 'Choose OpenVibe\'s server or My machine');
    const ctx = await contextOf(userId, managedStreamId);
    if (!ctx) throw new WhereError(409, 'This slot cannot run its restreams on your own machine yet');
    const refuseLive = async () => {
        const live = await db.get('SELECT 1 AS live FROM streams WHERE user_id = ? AND managed_stream_id = ? AND is_live = 1 LIMIT 1', [userId, ctx.slot.id]);
        if (live) throw new WhereError(409, 'Change this when this slot is not live', 'live');
    };
    await refuseLive();
    const machines = await machinesOf(ctx.subject);
    if (where === 'own' && !machines.length) throw new WhereError(409, 'Your machine is not there yet. Start OpenVibe.Link on it first.', 'no_machine');
    try {
        // The slot can go live while OpenRestream is asked for the machines: the last live check and the write run under
        // the locks every go-live takes, in its order (the slot, then the person's broadcast lifecycle: db.createStream,
        // the OpenRestream mirror). A go-live that starts meanwhile waits for the write (at most the client's timeout); one
        // that came first is seen here and nothing is written.
        const updated = await db.getDb().tx(async () => {
            await db.lockManagedStreamPublication(ctx.slot.id);
            return await db.withBroadcastLifecycle(userId, async () => {
                await refuseLive();
                return await client.updateStream(ctx.stream.id, { where }, { subject: ctx.subject });
            });
        });
        return answer(updated || { where }, machines);
    } catch (err) {
        if (err instanceof WhereError) throw err;
        if (err.code === 'openre.too_many_destinations') throw new WhereError(409, 'OpenVibe\'s server takes at most 10 places. Turn some off, then try again.', err.code);
        if (err.code === 'openre.own_machines_off') throw new WhereError(409, 'Your own machine cannot run restreams yet', err.code);
        throw err;
    }
}

module.exports = { read, set, switchedOn, WhereError, GET_LINK };
