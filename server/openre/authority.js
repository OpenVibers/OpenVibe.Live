'use strict';
/**
 * The per-slot ingest switch: managed_streams.ingest_authority = 'live' (default) | 'openre'.
 *
 * 'openre' means OpenRestream ingests this slot: Live's RTMP server, WHIP handler, browser
 * broadcaster socket and JSMPEG relay refuse the slot's key (so a stream can never be ingested
 * twice), the Go Live UI shows OpenRestream's ingest URLs and rotates OpenRestream's key, and the slot's
 * sessions reach `streams` through the mirror (mirror.js). RTMP, WebRTC (WHIP) and JSMPEG move
 * (OPENRE_PROTOCOLS): OpenRestream serves WHIP on ingest.openre.stream and runs the JSMPEG worker.
 *
 * Switch off = zero behaviour change: every helper here returns what Live did before unless the
 * slot says 'openre' AND OpenRestream is configured (openre-client enabled()).
 */
const crypto = require('crypto');
const db = require('../db/database');
const client = require('./openre-client');

const OPENRE_PROTOCOLS = new Set(['rtmp', 'webrtc', 'jsmpeg']);
// What OpenRestream can be asked to record for a stream (its definition's recording_mode; the same three as Live's).
const RECORDING_MODES = ['vod', 'clips', 'none'];

/** The OpenRestream definition protocol a slot publishes with (OpenRestream's own migrate-live mapping). */
function openreProtocolOf(slot) {
    const p = String((slot && slot.protocol) || '').toLowerCase();
    if (p === 'webrtc' || p === 'whip') return 'webrtc';
    if (p === 'jsmpeg') return 'jsmpeg';
    return 'rtmp';
}

function authorityOf(slot) {
    if (!slot || slot.ingest_authority !== 'openre') return 'live';
    return client.enabled() ? 'openre' : 'live';
}

async function slotById(id) {
    return id ? await db.getManagedStreamById(id) : null;
}

/** authorityOf(slotById(id)) === 'openre', without reading the slot when OpenRestream is not configured. */
async function slotIsOpenre(id) {
    if (!id || !client.enabled()) return false;
    return authorityOf(await slotById(id)) === 'openre';
}

/**
 * Live's publish handlers (RTMP, WHIP, browser broadcaster, JSMPEG) ask this before accepting a key.
 * A slot key is refused when its slot is on OpenRestream; a personal key (users.stream_key, no slot) is
 * refused when any of the user's slots is, because Live would attach it to the user's live rows and
 * push the user's destinations twice. `failClosed`: a lookup that throws refuses (the JSMPEG relay) instead of admitting.
 */
async function refusesLiveIngest({ managedStream, user = null, protocol = 'rtmp', failClosed = false }) {
    try {
        if (!OPENRE_PROTOCOLS.has(protocol)) return false;
        if (!managedStream) {
            if (!user || !client.enabled()) return false;
            return Boolean(await db.get("SELECT 1 FROM managed_streams WHERE user_id = ? AND ingest_authority = 'openre' LIMIT 1", [user.id]));
        }
        // Unsetting OPENRE_URL is an emergency rollback to Live for every switched slot at once:
        // the slot then behaves as a Live slot again, with the Live key rotated at the switch
        // (only visible to the owner through Regenerate on the Go Live page).
        return authorityOf(managedStream) === 'openre';
    } catch {
        return failClosed;
    }
}

/** A slot as the owner's API returns it. Unchanged (same object) for Live-ingested slots. */
function serializeSlot(slot) {
    if (authorityOf(slot) !== 'openre') return slot;
    return { ...slot, stream_key: null, ingest_authority: 'openre', stream_key_managed_by: 'openre', openre_manage_url: client.manageUrl(slot.openre_stream_id) };
}

/** OpenRestream's ingest URLs from a stream or rotation answer (`ingest.rtmp.url`, `ingest.webrtc.whip_url`,
 *  `ingest.jsmpeg.url`; each only for the protocols the definition allows). The key goes after each:
 *  rtmp://…/live + key, <whip_url>/<key>, <jsmpeg_url>/<key>/<width>/<height>/. */
function ingestUrls(ingest) {
    const i = ingest || {};
    return {
        rtmp_url: i.rtmp ? i.rtmp.url : null,
        whip_url: i.webrtc ? i.webrtc.whip_url || null : null,
        jsmpeg_url: i.jsmpeg ? i.jsmpeg.url || null : null,
    };
}

/**
 * What the Go Live UI shows for an OpenRestream slot: OpenRestream's ingest URLs and the hint of its current key
 * (one key for every protocol; the key itself is only ever shown once, by a rotation).
 */
async function ingestFor(slot, subject) {
    const stream = slot.openre_stream_id ? await client.getStream(slot.openre_stream_id, { subject }) : await client.streamForSlot(slot.id);
    const ingest = (stream && stream.ingest) || {};
    const keyHint = ['rtmp', 'webrtc', 'jsmpeg'].map(p => ingest[p] && ingest[p].key_hint).find(Boolean);
    return {
        ingest_authority: 'openre',
        stream_key_managed_by: 'openre',
        openre_stream_id: stream ? stream.id : null,
        ...ingestUrls(ingest),
        stream_key_hint: keyHint
            ? `Shown once: press Regenerate for a new key (current key ends in …${keyHint})`
            : 'Press Regenerate to get your OpenRe.Stream stream key',
        openre_manage_url: client.manageUrl(stream ? stream.id : slot.openre_stream_id),
        // What OpenRestream will really record for this stream: its own setting, which is what decides (not Live's
        // slot switches). The Go Live page shows this, so nobody is told a stream is recorded when it is not.
        recording_mode: stream && RECORDING_MODES.includes(stream.recording_mode) ? stream.recording_mode : null,
        recording_visibility: (stream && stream.recording_visibility) || null,
        ...recordingCapability(stream),
    };
}

/** Regenerate on an OpenRestream slot: OpenRestream rotates, the new key is returned once. */
async function rotateFor(slot, subject) {
    const streamId = slot.openre_stream_id || (await client.streamForSlot(slot.id) || {}).id;
    if (!streamId) throw new client.OpenReError('this slot has no OpenRe.Stream stream yet', 409);
    const r = await client.rotateKey(streamId, { subject });
    return { stream_key: r.key.key, stream_key_managed_by: 'openre', ...ingestUrls(r.ingest) };
}

/** Actual ingest capability, separate from what the definition saves as its default. */
function recordingCapability(stream) {
    return {
        recording_protocol: stream?.session?.protocol || null,
        recording_supported: Array.isArray(stream?.protocols) && stream.protocols.length > 0
            ? stream.protocols.some(p => p === 'webrtc' || p === 'rtmp')
            : null,
    };
}

/** Only the canonical slot owner may change this exact OpenRestream definition. */
async function setRecordingMode(slot, mode, { subject } = {}) {
    if (!subject) throw new client.OpenReError('this slot has no confirmed OpenVibe owner', 409);
    if (!RECORDING_MODES.includes(mode)) throw new client.OpenReError(`the recording mode must be one of ${RECORDING_MODES.join(', ')}`, 400);
    // A service lookup may locate a legacy definition but never authorizes its read or write.
    const id = slot.openre_stream_id || (await client.streamForSlot(slot.id))?.id;
    const stream = id ? await client.getStream(id, { subject }) : null;
    if (!stream || stream.id !== id || stream.owner?.type !== 'user' || stream.owner.id !== subject
        || !stream.external_refs?.some(ref => ref.service === 'live' && ref.type === 'managed_stream' && String(ref.id) === String(slot.id))) {
        throw new client.OpenReError('this slot has no matching OpenRe.Stream definition', 409);
    }
    if (mode !== 'none' && recordingCapability(stream).recording_supported === false) {
        throw new client.OpenReError('OpenRe.Stream can record RTMP or WebRTC, but not JSMPEG', 409);
    }
    const updated = await client.updateStream(id, { recording_mode: mode }, { subject });
    return {
        openre_stream_id: id,
        recording_mode: RECORDING_MODES.includes(updated?.recording_mode) ? updated.recording_mode : null,
        recording_visibility: updated?.recording_visibility || null,
        openre_manage_url: client.manageUrl(id),
        ...recordingCapability(updated),
    };
}

async function recordingModeFor(slot) {
    try {
        return await db.resolveStreamRecordingMode({ user_id: slot.user_id, managed_stream_id: slot.id });
    } catch { return 'vod'; }
}

/**
 * The OpenRestream definition of a slot, made (owned by the subject, with the slot's recording settings) when it has
 * none, and allowing the slot's protocol. The admin switch and the Restream tab on OpenRestream (destinations.js).
 */
async function definitionFor(slot, subject) {
    const protocol = openreProtocolOf(slot);
    let stream = await client.streamForSlot(slot.id);
    if (!stream) {
        let visibility = 'public';
        try { visibility = await db.resolveStreamVodVisibility({ user_id: slot.user_id, managed_stream_id: slot.id }); } catch { /* public */ }
        stream = await client.createStreamForSlot(slot, { subject, protocols: [protocol], recordingMode: await recordingModeFor(slot), recordingVisibility: visibility });
    } else if (!(stream.protocols || ['rtmp']).includes(protocol)) {
        // An existing definition (OpenRestream's own default is RTMP only) would refuse the slot's encoder.
        stream = await client.updateStream(stream.id, { protocols: [...(stream.protocols || ['rtmp']), protocol] }, { subject });
    }
    return stream;
}

/**
 * The admin switch (PUT /api/admin/openre/managed/:id/ingest-authority).
 *   'openre': needs OpenRestream configured, the slot offline on Live, the owner's canonical subject;
 *             finds or creates the OpenRestream definition (allowing the slot's protocol on it), then
 *             (one transaction) flips the slot and
 *             rotates Live's own key for it, so no key that existed before works anywhere.
 *   'live':   flips back (rollback). Live's key was rotated at the switch: the broadcaster
 *             regenerates it on the Go Live page.
 */
async function setAuthority(slotId, authority, { force = false } = {}) {
    const slot = await slotById(slotId);
    if (!slot) return { status: 404, error: 'Managed stream not found' };
    if (!['live', 'openre'].includes(authority)) return { status: 400, error: "authority must be 'live' or 'openre'" };
    if (authority === 'live') {
        await db.run("UPDATE managed_streams SET ingest_authority = 'live', updated_at = ov_now() WHERE id = ?", [slot.id]);
        return { status: 200, body: { managed_stream_id: slot.id, ingest_authority: 'live', next: 'The broadcaster regenerates the stream key on the Go Live page (the Live key was rotated when the slot moved to OpenRe.Stream).' } };
    }
    if (!client.enabled()) return { status: 409, error: 'OpenRe.Stream is not configured on this Live (OPENRE_URL, OV_OAUTH_CLIENT_SECRET)' };
    if (slot.ingest_authority === 'openre') return { status: 200, body: { managed_stream_id: slot.id, ingest_authority: 'openre', openre_stream_id: slot.openre_stream_id, unchanged: true } };
    const live = await db.get('SELECT id FROM streams WHERE managed_stream_id = ? AND is_live = 1 LIMIT 1', [slot.id]);
    if (live) return { status: 409, error: `Slot ${slot.id} is live on Live (stream ${live.id}); switch it in a maintenance window, while it is offline` };
    const protocol = openreProtocolOf(slot);
    const method = String(slot.streaming_method || '').toLowerCase();
    // WHIP encoders take OpenRestream's WHIP URL and key; the Go Live page's in-browser broadcaster only
    // publishes to Live's own SFU, so a browser slot moved now could not go live from the page.
    if (!force && protocol === 'webrtc' && !['whip', 'obs'].includes(method)) {
        return { status: 409, error: `Slot ${slot.id} is a ${slot.protocol}${method ? `/${method}` : ''} slot; the Go Live page cannot publish to OpenRe.Stream yet, only WHIP encoders can (pass force to switch anyway)` };
    }
    const subject = await require('../auth/identity-sync').subjectOf(slot.user_id);
    if (!subject) return { status: 409, error: 'The owner has no canonical subject yet (they need to sign in to Live once)' };
    const stream = await definitionFor(slot, subject);
    const newLiveKey = crypto.randomBytes(20).toString('hex');
    const flipped = await db.getDb().tx(async () => {
        // Checked again here: a Live publish may have started while OpenRestream was being asked.
        if (await db.get('SELECT id FROM streams WHERE managed_stream_id = ? AND is_live = 1 LIMIT 1', [slot.id])) return false;
        await db.run("UPDATE managed_streams SET ingest_authority = 'openre', openre_stream_id = ?, stream_key = ?, updated_at = ov_now() WHERE id = ?", [stream.id, newLiveKey, slot.id]);
        return true;
    });
    if (!flipped) return { status: 409, error: `Slot ${slot.id} went live on Live meanwhile; switch it while it is offline` };
    return {
        status: 200,
        body: {
            managed_stream_id: slot.id,
            ingest_authority: 'openre',
            openre_stream_id: stream.id,
            ...ingestUrls(stream.ingest),
            live_key_rotated: true,
            next: 'The broadcaster presses Regenerate on the Go Live page (OpenRe.Stream issues the key) and pastes the new server and key into OBS.',
        },
    };
}

module.exports = { OPENRE_PROTOCOLS, RECORDING_MODES, authorityOf, slotById, slotIsOpenre, refusesLiveIngest, serializeSlot, ingestFor, rotateFor, setRecordingMode, setAuthority, definitionFor };
