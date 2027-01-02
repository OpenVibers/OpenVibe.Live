'use strict';
/**
 * OpenRestream client (roadmap Wave 7). Live asks OpenRestream for stream definitions, ingest URLs,
 * key rotation, sessions and playback descriptors; it never touches an OpenRestream worker.
 *
 * Auth: Live's Network service principal (OV_OAUTH_CLIENT_ID / OV_OAUTH_CLIENT_SECRET),
 * client-credentials tokens for audience openvibe.openre. Grants Live needs on openre:
 *   openre.stream.read, openre.stream.write, openre.key.rotate, openre.session.read
 *   and, with LIVE_CAPTIONS_OUT=1 (server/openre/captions-out.js), openre.session.captions
 * Calls made for a streamer carry X-OV-Subject: <their usr_ subject>.
 *
 * Env:
 *   OPENRE_URL            OpenRestream API, host-local (http://127.0.0.1:4500). Unset = integration off:
 *                         every slot behaves exactly as before, whatever its ingest_authority.
 *   OPENRE_PUBLIC_URL     for links to the standalone UI (default https://openre.stream)
 *   OPENRE_EVENTS_SECRET  the signing secret of Live's OpenVibe.Events subscription to openre.*
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { createClient, OpenVibeError } = require('openvibe-sdk/core');
const { createOpenReClient } = require('openvibe-sdk/openre');

// The calls themselves are openvibe-sdk/openre (SDK 0.16.0), shared with every product that uses OpenRestream; this
// module keeps Live's configuration (env), its on/off switch and the names the rest of Live calls.
const TIMEOUT_MS = 5000;
let sdk = null;

function settings() {
    return {
        url: String(process.env.OPENRE_URL || '').replace(/\/+$/, ''),
        publicUrl: String(process.env.OPENRE_PUBLIC_URL || 'https://openre.stream').replace(/\/+$/, ''),
        networkInternalUrl: String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, ''),
        clientId: process.env.OV_OAUTH_CLIENT_ID || 'live',
        clientSecret: process.env.OV_OAUTH_CLIENT_SECRET || '',
    };
}

/** True when Live is configured to talk to OpenRestream at all. */
function enabled() {
    const s = settings();
    return Boolean(s.url && s.clientSecret);
}

class OpenReError extends Error {
    constructor(message, status, body) { super(message); this.status = status || 0; this.body = body || null; this.code = body && body.code; }
}

/** The SDK client for the current settings (rebuilt when they change: tests and rollbacks flip OPENRE_URL). */
function openre() {
    if (!enabled()) throw new OpenReError('OpenRe.Stream integration is not configured (OPENRE_URL, OV_OAUTH_CLIENT_SECRET)', 0);
    const s = settings();
    const key = `${s.url}|${s.publicUrl}|${s.clientId}@${s.networkInternalUrl}`;
    if (!sdk || sdk.key !== key) {
        const tokens = createServiceTokenClient({ tokenUrl: `${s.networkInternalUrl}/oauth/token`, clientId: s.clientId, clientSecret: s.clientSecret, audience: 'openvibe.openre' });
        const client = createClient({ tokenProvider: tokens, baseUrls: { openre: s.url }, timeoutMs: TIMEOUT_MS, retries: 1 });
        sdk = { key, api: createOpenReClient(client, { publicUrl: s.publicUrl }), client };
    }
    return sdk.api;
}

/** SDK errors keep Live's OpenReError shape (status, body, code) for the routes that answer with them. */
async function wrap(what, fn) {
    try { return await fn(); } catch (err) {
        if (err instanceof OpenReError) throw err;
        if (err instanceof OpenVibeError || (err && err.name === 'OpenVibeError')) {
            const body = err.problem || (err.code ? { code: err.code, detail: err.detail || err.message } : null);
            throw new OpenReError(err.status ? (err.detail || err.message) : `OpenRe.Stream unreachable (${what}): ${err.message}`, err.status || 0, body);
        }
        throw new OpenReError(`OpenRe.Stream unreachable (${what}): ${err.message}`, 0);
    }
}

/** A raw call, for anything the SDK client does not name yet. `deadlineMs` bounds the whole call (the token, each try
 *  and the wait between them), for a read a page waits on. */
async function request(method, path, { body, subject, timeoutMs = TIMEOUT_MS, deadlineMs } = {}) {
    openre();
    return await wrap(`${method} ${path}`, () => sdk.client.json({ service: 'openre', audience: 'openvibe.openre', method, path, json: body, timeoutMs,
        ...(deadlineMs ? { deadlineMs } : {}), headers: subject ? { 'X-OV-Subject': subject } : {} }));
}

/** The OpenRestream stream definition serving a Live slot, or null. */
const streamForSlot = async (managedStreamId) => await wrap('stream lookup', () => openre().streams.byExternalRef(`live:managed_stream:${managedStreamId}`));

/** Create the definition for a slot, owned by the streamer's canonical subject. The key it
 *  returns is dropped unseen: the streamer gets a usable key by rotating. */
async function createStreamForSlot(slot, { subject, protocols, recordingMode, recordingVisibility }) {
    const r = await wrap('stream create', () => openre().streams.create({
        title: slot.title || 'Stream',
        ...(protocols ? { protocols } : {}),
        recording_mode: recordingMode,
        recording_visibility: recordingVisibility,
        mirror_to_live: true,
        external_refs: [
            { service: 'live', type: 'managed_stream', id: String(slot.id), label: slot.slug || slot.title || null },
            { service: 'live', type: 'user', id: String(slot.user_id), label: slot.username || null },
        ],
    }, { subject }));
    return r.stream;
}

const rotateKey = async (streamId, { subject, graceSeconds = 0 } = {}) => await wrap('key rotate', () => openre().streams.rotateKey(streamId, { subject, graceSeconds }));
const updateStream = async (streamId, patch, { subject } = {}) => await wrap('stream update', () => openre().streams.update(streamId, patch, { subject }));
const getStream = async (streamId, { subject } = {}) => await wrap('stream read', () => openre().streams.get(streamId, { subject }));
const getSession = async (sessionId) => await wrap('session read', () => openre().sessions.get(sessionId));
/** Per-destination live viewer counts for a slot (12-16, the owner: viewers by destination): OpenRestream's
 *  service-only read over the slot's active destinations. No subject is sent, so the call is Live-as-service,
 *  which that read requires. Throws like the other calls; callers that only decorate a count catch it. */
// Internal sentinel: an authoritative absence of a linked definition is not an empty
// payload or missing session from an otherwise configured OpenRestream stream.
const NO_DESTINATION_DEFINITION = Symbol('no OpenRestream definition');
const destinationViewers = async (managedStreamId) => {
    const def = await streamForSlot(managedStreamId);
    if (!def) return NO_DESTINATION_DEFINITION;
    if (typeof def.id !== 'string' || !def.id) return null;
    const result = await request('GET', `/streams/${encodeURIComponent(def.id)}/destination-viewers`);
    return result?.stream_id === def.id ? result : null;
};
/** Playback descriptor for a session (the SDK caches it 10 s: the FLV proxy asks on every viewer connect). */
const playback = async (sessionId) => await wrap('playback', () => openre().sessions.playback(sessionId));

/** Live's one feed (OpenRestream POST /api/v1/live-feeds): → { status, feed }. 201 is a new session, 200 one it
 *  already had for this stream. Errors as the other calls (409 openre.feed_no_destination: no destination is on). */
async function announceFeed(body, { subject }) {
    openre();
    const r = await wrap('live feed', () => sdk.client.request({ service: 'openre', audience: 'openvibe.openre', method: 'POST', path: '/api/v1/live-feeds',
        json: body, timeoutMs: 15000, headers: { 'X-OV-Subject': subject } }));
    return { status: r.status, feed: r.data && r.data.feed };
}
/**
 * The session OpenRestream's RTMP door feeds a Live slot's places from (OpenRestream docs/rtmp-door.md, "The stream's
 * own places": media_info.source 'door'), or null: no stream there for the slot, or no door session open. Grant
 * openre.session.read; `subject` is the person. Errors as the other calls.
 */
async function doorSession(managedStreamId, { subject } = {}) {
    const def = await streamForSlot(managedStreamId);
    if (!def || typeof def.id !== 'string' || !def.id) return null;
    const r = await wrap('sessions', () => openre().sessions.list({ streamId: def.id, limit: 10, subject }));
    const open = ((r && r.sessions) || []).find((s) => s && s.media_info && s.media_info.source === 'door' && !s.rerun
        && s.stream_id === def.id && !['ended', 'failed'].includes(s.state));
    return open ? String(open.id) : null;
}
/** A stream's caption lines [{ at, text, lang }] for its session there (PUT /api/v1/sessions/:id/captions, grant
 *  openre.session.captions): → { kept, already, left_out }. `subject` is the streamer. No retry: a line is sent once. */
async function putCaptions(sessionId, lines, { subject, deadlineMs = 3000 } = {}) {
    openre();
    return await wrap('captions', () => sdk.client.json({ service: 'openre', audience: 'openvibe.openre', method: 'PUT',
        path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/captions`, json: { lines }, timeoutMs: deadlineMs, deadlineMs, retries: 0,
        headers: subject ? { 'X-OV-Subject': subject } : {} }));
}
const endSession = async (sessionId, { subject, reason } = {}) => await wrap('session end', () => openre().sessions.end(sessionId, { subject, reason }));

/** A person's destinations and their outputs there (the Restream tab on OpenRestream, server/openre/destinations.js).
 *  Grants: openre.output.read / .write; `subject` is the person (X-OV-Subject). Errors as the other calls. */
const outputs = {
    list: async (streamId, { subject }) => await wrap('destinations', () => openre().streams.destinations(streamId, { subject })),
    add: async (streamId, body, { subject }) => await wrap('destination create', () => openre().streams.addDestination(streamId, body, { subject })),
    update: async (id, patch, { subject }) => await wrap('destination update', () => openre().destinations.update(id, patch, { subject })),
    remove: async (id, { subject }) => await wrap('destination delete', () => openre().destinations.delete(id, { subject })),
    start: async (id, { subject }) => await wrap('destination start', () => openre().destinations.start(id, { subject })),
    stop: async (id, { subject }) => await wrap('destination stop', () => openre().destinations.stop(id, { subject })),
    ofSession: async (sessionId, { subject }) => await wrap('outputs', () => openre().sessions.outputs(sessionId, { subject })),
};

function manageUrl(streamId) {
    return `${settings().publicUrl}/streams/${encodeURIComponent(streamId || '')}`;
}

function _reset() { sdk = null; }

module.exports = { enabled, settings, request, streamForSlot, createStreamForSlot, updateStream, rotateKey, getStream, getSession, playback, destinationViewers, NO_DESTINATION_DEFINITION, announceFeed, doorSession, putCaptions, endSession, outputs, manageUrl, OpenReError, _reset };
