'use strict';
/**
 * The sharing system, for agent streams (openvibe-sdk/share, service `live`, kind `agent-stream`).
 *
 * The rules of who may open a private agent stream are not Live's own: they are the sharing system's, the same ones
 * the Share sheet offers everywhere on the network (Everyone / Anyone with the link / Specific people / Only me). A
 * stream registers itself when it is created, follows its visibility switch, and asks `canView` on every view.
 *
 * The SDK module is optional at runtime: Live must boot and serve its other pages on a release whose pinned
 * openvibe-sdk predates `share`. Without it, only the owner can open a private stream — fail closed — and the Share
 * sheet's access part is not offered. Nothing else changes.
 *
 * The tables (share_*) are created by Live's migration 0027 from the SDK's own expand-only schema; this module never
 * creates one at runtime. Network is asked only to turn user names into subjects (the sheet's lookup) and to resolve
 * people for display.
 */
const db = require('../db/database');

const SERVICE = 'live';
const KIND = 'agent-stream';
const AUDIENCE = { private: 'private', unlisted: 'link', public: 'public' };

let store;
let loaded = false;
let networkOverride = null;

/** Tests and a restore drill: answer Network's name lookups locally. */
function _setNetwork(client) {
    networkOverride = client || null;
    store = undefined;
    loaded = false;
}

/** Network's internal JSON client, with Live's service token for each call. */
function networkClient() {
    if (networkOverride) return networkOverride;
    return require('../net/network-json').client();
}

/** Events go through Live's own outbox, inside the sharing transaction (the SDK outbox refuses otherwise). */
const events = {
    async publish(envelope) {
        const outbox = require('../events/stream-events');
        outbox.init();
        if (await outbox.enqueue(envelope)) outbox.kick();
    },
};

/**
 * The sheet's audience changed, inside its transaction (the SDK's onAudienceChange hook, called with the audience row
 * locked): an agent stream's visibility follows a narrower one down in the same commit (service.followShareAudience).
 * A failure here fails the sheet's write, so the sheet and the stream never disagree after a 200. This store's router
 * also serves the Rundown's episodes (server/index.js), which are not followed here.
 */
async function onAudienceChange(ref, audience) {
    if (!ref || ref.service !== SERVICE || ref.kind !== KIND) return;
    await require('./service').followShareAudience(ref.id, audience);
}

/**
 * A Share sheet save that names an audience also brings the stream down to it when the two disagree already. The SDK
 * calls onAudienceChange only when the audience moves, so saving the same audience again never reached the stream: a
 * sheet left at "Anyone with the link" on a public stream (an older release's follow-up that failed after the answer,
 * or a sheet narrowed before the stream followed it at all) stayed public on every resave.
 *
 * The repair runs before the save, in a transaction of its own (repairStored), never around the save: the SDK asks
 * Network for the sheet's people before it opens its transaction and refuses a name lookup inside one, so wrapping
 * the save made every save that named a person by name fail, and held the share's row lock for as long as Network
 * took to answer. A repair that fails refuses the save, so nothing moves; a save refused after the repair leaves the
 * stream at what the sheet already said. followShareAudience only ever narrows. Only the router's saves are wrapped;
 * setAudience (the owner's own switch, which moves the stream first) calls the store's update directly.
 */
function reconcileSaves(shares) {
    const update = shares.update;
    shares.update = async (viewer, input, body, options) => {
        if (input && input.service === SERVICE && input.kind === KIND && body && typeof body === 'object' && body.audience !== undefined) {
            await repairStored(viewer, input, body.audience);
        }
        return await update(viewer, input, body, options);
    };
}

/**
 * The stored audience is the one this save names, and the caller may save it (the SDK's own rule: the share's owner, or
 * staff choosing Only me): the stream comes down to it, on the share's locked row and then the stream's (the hook's
 * order). Anything else is left to the save: a changed audience is followed inside it (onAudienceChange), a refused
 * caller is refused by it.
 */
async function repairStored(viewer, ref, audience) {
    const who = viewer && viewer.subject;
    if (!who || typeof who !== 'object' || typeof ref.id !== 'string') return;
    await db.tx(async () => {
        const s = await db.get('SELECT audience, owner_subject FROM shares WHERE service = ? AND kind = ? AND resource_id = ? FOR UPDATE',
            [SERVICE, KIND, ref.id]);
        if (!s || s.audience !== audience) return;
        let owner = s.owner_subject;
        if (typeof owner === 'string') { try { owner = JSON.parse(owner); } catch { owner = null; } }
        const isOwner = !!owner && owner.type === who.type && owner.id === who.id;
        if (!isOwner && !(viewer.staff === true && audience === 'private')) return;
        await onAudienceChange(ref, audience);
    });
}

function sdk() {
    if (loaded) return store;
    loaded = true;
    let mod;
    try { mod = require('openvibe-sdk/share'); } catch { mod = null; }
    if (!mod || typeof mod.createShares !== 'function') return (store = null);
    try {
        store = mod.createShares({ db: db.getDb(), network: networkClient(), events, notify: async () => {}, onAudienceChange });
        reconcileSaves(store);
    } catch (err) {
        console.warn(`[AgentStream] sharing unavailable: ${err.message}`);
        store = null;
    }
    return store;
}

/** Whether the sharing system is installed in this release. */
function available() {
    try { return !!sdk(); } catch { return false; }
}

/** The store, or null when this release has no sharing. */
function store_() {
    try { return sdk(); } catch { return null; }
}

function audienceFor(visibility) { return AUDIENCE[visibility] || 'private'; }

/** Register a new stream. Its visibility is the initial audience; the owner is the row's subject. */
async function register(row) {
    const shares = store_();
    if (!shares || !row.owner_subject) return;
    try {
        await shares.register({ service: SERVICE, kind: KIND, id: row.public_id }, {
            owner_subject: { type: 'user', id: row.owner_subject },
            audience: audienceFor(row.visibility),
        });
    } catch (err) {
        // The visibility column is still the rule the routes read; a failed registration only means no guests yet.
        console.warn(`[AgentStream] share registration for ${row.public_id} failed: ${err.message}`);
    }
}

/** Follow the visibility switch, as the owner (the store's audience rule is its own). */
async function setAudience(row, visibility) {
    const shares = store_();
    if (!shares || !row.owner_subject) return;
    try {
        await shares.setAudience({ subject: { type: 'user', id: row.owner_subject }, staff: false },
            { service: SERVICE, kind: KIND, id: row.public_id }, audienceFor(visibility));
    } catch (err) {
        console.warn(`[AgentStream] share audience for ${row.public_id} not saved: ${err.message}`);
    }
}

/** Whether the sharing system lets this viewer open the stream. `viewer` is { subject, staff? }. */
async function canView(ref, viewer) {
    const shares = store_();
    if (!shares || !viewer || !viewer.subject) return false;
    try {
        return await shares.canView(viewer, ref);
    } catch {
        return false;
    }
}

/** The share router, mounted at /api/v1 (the Share sheet's access part). Null when the SDK has no sharing. */
function router(options) {
    const shares = store_();
    if (!shares) return null;
    return shares.router({ service: SERVICE, ...options });
}

/** The follow-ups of Share sheet writes still running (tests wait for them; nothing else reads this). */
const following = new Set();

/**
 * A Share sheet write about an agent stream (PUT, POST, DELETE … /api/v1/agent-stream/<id>/share): once it is answered
 * (the SDK commits before it answers), the view tickets of everyone it no longer lets in stop
 * (tickets.expireEndedShares). A narrower audience has already moved the stream's visibility down in the sheet's own
 * commit (onAudienceChange above), so nothing here decides it. It is followed when the router ends its answer, not when
 * the answer reaches the caller: a caller that left first ('finish' never comes) changed the share all the same.
 * Following an unchanged share changes nothing. Called by server/index.js before the share router.
 */
function watchShareWrite(req, res) {
    if (!req || !res || req.method === 'GET' || req.method === 'HEAD') return false;
    let path;
    try { path = new URL(req.url, 'http://share.local').pathname; } catch { return false; }
    const m = /^\/api\/v1\/([^/]+)\/([^/]+)\/share(?:\/|$)/.exec(path);
    if (!m) return false;
    let kind, id;
    try { kind = decodeURIComponent(m[1]); id = decodeURIComponent(m[2]); } catch { return false; }
    if (kind !== KIND) return false;
    let done = false;
    const follow = () => {
        if (done || res.statusCode >= 400) return;
        done = true;
        const job = (async () => {
            const row = await require('./service').getByPublicId(id);
            if (row) await require('./tickets').expireEndedShares(row);
        })().catch((err) => console.warn(`[AgentStream] tickets after a share change on ${id}: ${err.message}`));
        following.add(job);
        job.finally(() => following.delete(job));
    };
    const end = res.end;
    res.end = function endThenFollow(...args) {
        const answered = end.apply(this, args);
        follow();
        return answered;
    };
    return true;
}

/** Tests: wait until every Share sheet follow-up started so far is done. */
async function _followed() { await Promise.allSettled([...following]); }

/** Send the sharing system's queued deliveries (events and notices). Called by the housekeeping loop, never inline. */
async function flushDeliveries() {
    const shares = store_();
    if (!shares) return 0;
    return await shares.flush();
}

module.exports = { SERVICE, KIND, available, register, setAudience, canView, router, watchShareWrite, onAudienceChange, flushDeliveries, audienceFor, _followed, _setNetwork, _reset() { store = undefined; loaded = false; networkOverride = null; } };
