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
 *
 * The sheet's one command (pairing()): a pairing code OpenVibe.Network makes for this person right then (POST
 * /api/v1/machines/pairings, which only the person's own session may call: Live forwards the Network session requireAuth
 * verified for this request, as server/me/arrange.js does) with Link's --restream, which pairs, installs and turns on
 * "Send my streams from this machine" in one go. The code is in the command only: never logged, never kept here. With
 * no session to ask with, or no answer, it is today's command with the two words (`-s -- --restream`).
 *
 * If the machine goes away, OpenVibe's server takes over (OpenRestream's own_fallback, on by default there): the switch
 * and how many places our server took (GET /api/v1/own-machines `places`) are drawn only when OpenRestream sends them.
 * Each such place is named by the number the tab knows it by (`took_over_places`: its openre_destination_refs id).
 *
 * Paired but not sending yet (`paired`): the person's Link machines on OpenVibe.Network (GET /api/v1/machines, asked with
 * the same verified session as the pairing, only for the sheet or while My machine is chosen) that are on and not among
 * OpenRestream's machines. That match needs OpenRestream to say which Link each machine is (`link_id`, the Link's
 * Network id lnk_…, which Network calls principal_id): while any machine of theirs there does not, nothing is drawn.
 */
const db = require('../db/database');
const client = require('./openre-client');
const { subjectOf } = require('../auth/identity-sync');
const { authorityOf } = require('./authority');
const { restreamBy } = require('./restream-by');

const WHERE = Object.freeze(['server', 'own']);
// OpenVibe.Link's installer and its page that picks the visitor's system (OpenVibe.Link README).
const GET_LINK = Object.freeze({ command: 'curl -fsSL https://openvibe.link/install | sh', download: 'https://openvibe.link/#install' });

// A Link installer line from Network: the one command, with what Network added after `sh -s --` (its URL, pairing,
// code) as plain words: nothing a shell would read as another command.
const INSTALLER = /^curl -fsSL https:\/\/openvibe\.link\/install \| sh(?: -s --(?: [\w./:=%+@-]+)*)?$/;
const RESTREAM_FLAG = '--restream';
const FALLBACK_COMMAND = `${GET_LINK.command} -s -- ${RESTREAM_FLAG}`;
const PAIR_TIMEOUT_MS = 8000;
const PAIRED_TIMEOUT_MS = 4000;
const LINK_ID = /^lnk_[0-9A-HJKMNP-TV-Z]{26}$/;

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

/**
 * The person's machines that can carry something now (a name they know, how many places each carries, and how many its
 * upload test says it can, when it sends that) and, when OpenRestream says where each place runs now, those places.
 */
async function ownOf(subject) {
    const r = await client.request('GET', '/api/v1/own-machines', { subject });
    const machines = (Array.isArray(r && r.machines) ? r.machines : []).filter((m) => m && m.state === 'ready' && typeof m.id === 'string')
        .map((m) => {
            const out = { id: m.id, name: String(m.name || '').slice(0, 80) || 'Your machine', carries: Number.isFinite(Number(m.carries)) ? Number(m.carries) : 0 };
            if (Number.isInteger(m.fits) && m.fits >= 0) out.fits = m.fits;
            return out;
        });
    // The Links OpenRestream has a machine of (any it lists: starting, ready or draining), or null while one does not say.
    const all = (Array.isArray(r && r.machines) ? r.machines : []).filter(Boolean);
    const links = all.every((m) => typeof m.link_id === 'string' && LINK_ID.test(m.link_id)) ? new Set(all.map((m) => m.link_id)) : null;
    return { machines, links, places: Array.isArray(r && r.places) ? r.places : null };
}

/** This stream's places OpenVibe's server took over, as the tab's place numbers (only places the tab has a row for). */
async function tookOver(ctx, places) {
    const ids = new Set(places.filter((p) => p && p.stream_id === ctx.stream.id && p.taken_over === true && p.runs_on === 'server'
        && typeof p.destination_id === 'string').map((p) => p.destination_id));
    if (!ids.size) return [];
    const refs = await db.all('SELECT id, openre_id FROM openre_destination_refs WHERE user_id = ? AND managed_stream_id = ?', [ctx.slot.user_id, ctx.slot.id]);
    return refs.filter((r) => ids.has(r.openre_id)).map((r) => Number(r.id)).sort((a, b) => a - b);
}

/**
 * The person's Link machines Network lists as on that OpenRestream has none of: [{ name }], or null when that cannot be
 * known (no session to ask with, OpenRestream does not say which Link, Network did not answer). Logs the status only.
 */
async function pairedOf(token, links, { fetchImpl = (...a) => globalThis.fetch(...a), networkUrl = require('../config').openvibeToolsInternalUrl } = {}) {
    if (!token || !links) return null;
    let r;
    try {
        r = await fetchImpl(`${String(networkUrl || '').replace(/\/+$/, '')}/api/v1/machines`, {
            signal: AbortSignal.timeout(PAIRED_TIMEOUT_MS), headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        });
    } catch {
        console.warn('[Restream] paired machines not read: OpenVibe.Network did not answer');
        return null;
    }
    const out = r.ok ? await r.json().catch(() => null) : null;
    if (!out || !Array.isArray(out.machines)) {
        console.warn(`[Restream] paired machines not read: OpenVibe.Network answered ${r.status}`);
        return null;
    }
    return out.machines.filter((m) => m && m.online === true && typeof m.principal_id === 'string' && LINK_ID.test(m.principal_id) && !links.has(m.principal_id))
        .slice(0, 10).map((m) => ({ name: String(m.name || '').slice(0, 80) || 'Your machine' }));
}

function answer(stream, { machines, places }, { took = null, paired = null } = {}) {
    const out = { available: true, where: stream.where === 'own' ? 'own' : 'server', machines, get_link: GET_LINK };
    if (typeof stream.own_fallback === 'boolean') out.own_fallback = stream.own_fallback;
    if (places) out.taken_over = places.filter((p) => p && p.stream_id === stream.id && p.taken_over === true && p.runs_on === 'server').length;
    if (took) out.took_over_places = took;
    if (paired && paired.length) out.paired = paired;
    return out;
}

/**
 * GET: { available: false } or { available, where, machines, get_link, … }. OpenRestream with own machines off = not
 * available. token: the verified Network session of this request; sheet: the sheet asks (the paired list is read then,
 * or while My machine is chosen).
 */
async function read(userId, managedStreamId, { token = null, sheet = false, ...net } = {}) {
    const ctx = await contextOf(userId, managedStreamId);
    if (!ctx) return { available: false };
    try {
        const own = await ownOf(ctx.subject);
        const [took, paired] = await Promise.all([own.places ? tookOver(ctx, own.places) : null,
            sheet || ctx.stream.where === 'own' ? pairedOf(token, own.links, net) : null]);
        return answer(ctx.stream, own, { took, paired });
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
    const own = await ownOf(ctx.subject);
    if (where === 'own' && !own.machines.length) throw new WhereError(409, 'Your machine is not there yet. Start OpenVibe.Link on it first.', 'no_machine');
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
        return answer(updated || { where }, own);
    } catch (err) {
        if (err instanceof WhereError) throw err;
        if (err.code === 'openre.too_many_destinations') throw new WhereError(409, 'OpenVibe\'s server takes at most 10 places. Turn some off, then try again.', err.code);
        if (err.code === 'openre.own_machines_off') throw new WhereError(409, 'Your own machine cannot run restreams yet', err.code);
        throw err;
    }
}

/**
 * PUT fallback: "If it goes away, OpenVibe's server takes over" on or off (OpenRestream's own_fallback). It can change
 * while live: OpenRestream reads it when a place has waited for the machine. Refused while OpenRestream has no such field.
 */
async function setFallback(userId, managedStreamId, on) {
    if (typeof on !== 'boolean') throw new WhereError(400, 'Say on or off');
    const ctx = await contextOf(userId, managedStreamId);
    if (!ctx || typeof ctx.stream.own_fallback !== 'boolean') throw new WhereError(409, 'OpenVibe\'s server cannot take over from your machine yet');
    const updated = await client.updateStream(ctx.stream.id, { own_fallback: on }, { subject: ctx.subject });
    const own = await ownOf(ctx.subject);
    return answer(updated || { ...ctx.stream, own_fallback: on }, own, { took: own.places ? await tookOver(ctx, own.places) : null });
}

/**
 * Network's installer line for restreaming, or null for anything that is not one: only what pairs the machine (--network,
 * --pairing, --code) and --restream. Whatever else Network adds for other uses stays out: its line turns on the job
 * worker (--worker), which nobody asked for here.
 */
const PAIRS = ['--network', '--pairing', '--code'];
function withRestream(installer) {
    const line = String(installer || '').trim();
    if (!INSTALLER.test(line)) return null;
    const given = (line.split(' sh -s -- ')[1] || '').split(' ');
    const words = PAIRS.flatMap((f) => { const i = given.indexOf(f); return i >= 0 && given[i + 1] && !given[i + 1].startsWith('--') ? [f, given[i + 1]] : []; });
    return [`${GET_LINK.command} -s --`, ...words, RESTREAM_FLAG].join(' ');
}

/**
 * POST pairing: { command, expires_at, fresh }. fresh: a code made for this person now, valid until expires_at. Not
 * fresh: today's command with --restream (no Network session on this request, or Network made no code).
 */
async function pairing(userId, managedStreamId, token, { fetchImpl = (...a) => globalThis.fetch(...a),
    networkUrl = require('../config').openvibeToolsInternalUrl } = {}) {
    const ctx = await contextOf(userId, managedStreamId);
    if (!ctx) throw new WhereError(409, 'This slot cannot run its restreams on your own machine yet');
    const fallback = { command: FALLBACK_COMMAND, expires_at: null, fresh: false };
    if (!token) return fallback;
    let r;
    try {
        r = await fetchImpl(`${String(networkUrl || '').replace(/\/+$/, '')}/api/v1/machines/pairings`, {
            method: 'POST', body: '{}', signal: AbortSignal.timeout(PAIR_TIMEOUT_MS),
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
        });
    } catch {
        console.warn('[Restream] no pairing code: OpenVibe.Network did not answer');
        return fallback;
    }
    const out = await r.json().catch(() => null);
    const p = r.ok && out && out.pairing;
    const command = p ? withRestream(p.installer) : null;
    const until = p ? Date.parse(p.expires_at) : NaN;
    if (!command || !Number.isFinite(until)) {
        // The status only: the answer holds the code.
        console.warn(`[Restream] no pairing code: OpenVibe.Network answered ${r.status}`);
        return fallback;
    }
    return { command, expires_at: new Date(until).toISOString(), fresh: true };
}

module.exports = { read, set, setFallback, pairing, switchedOn, WhereError, GET_LINK, FALLBACK_COMMAND };
