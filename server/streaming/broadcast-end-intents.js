'use strict';

const { createHash } = require('node:crypto');
const objectPattern = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const ownerPattern = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const keyPattern = /^[A-Za-z0-9_-]{16,128}$/;
function utcInstant(value) {
    const parts = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:[0-5]\d)(?:\.(\d{1,3}))?Z$/.exec(value);
    if (!parts) return null;
    const canonical = parts[1] + '.' + (parts[2] || '').padEnd(3, '0') + 'Z';
    const date = new Date(canonical);
    return Number.isFinite(date.getTime()) && date.toISOString() === canonical ? canonical : null;
}
const revision = (n) => Number.isSafeInteger(n) && n > 0;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const scopeOk = ({ objectId, ownerSubject, requestKey }) =>
    matches(objectPattern, objectId) && matches(ownerPattern, ownerSubject) && matches(keyPattern, requestKey);
const params = ({ objectId, ownerSubject, requestKey }) => [objectId, ownerSubject, requestKey];
const remoteKey = (scope) => 'end-' + createHash('sha256').update(JSON.stringify(params(scope))).digest('hex');

// A repository only: no timer, no HTTP, no worker. Consumers must inject a verified owner/canonical
// membership lookup and an authenticated verifier of the actual Media command reply (not a GET).
function createBroadcastEndIntents({ enabled = false, db, verifyOwner, verifyMediaReceipt } = {}) {
    if (enabled !== true) {
        const disabled = async () => ({ status: 'disabled' });
        return { queue: disabled, acknowledge: disabled };
    }
    if (!db || typeof verifyOwner !== 'function' || typeof verifyMediaReceipt !== 'function') {
        throw new TypeError('broadcast End requires a database and trusted verifiers');
    }
    const find = db.prepare(`SELECT expected_revision, terminal_revision, terminal_ended_at FROM live_broadcast_end_intents
        WHERE object_id = ? AND owner_subject = ? AND request_key = ?`);
    const insert = db.prepare(`INSERT INTO live_broadcast_end_intents (object_id, owner_subject, request_key, expected_revision)
        VALUES (?, ?, ?, ?) ON CONFLICT (object_id, owner_subject, request_key) DO NOTHING`);
    const deliver = db.prepare(`UPDATE live_broadcast_end_intents SET delivered_at = CURRENT_TIMESTAMP, terminal_revision = ?, terminal_ended_at = ?
        WHERE object_id = ? AND owner_subject = ? AND request_key = ?
          AND expected_revision = ? AND terminal_revision IS NULL`);
    function shape(row, key) {
        return row.terminal_revision == null
            ? { status: 'pending', mediaKey: key, expectedRevision: Number(row.expected_revision) }
            : { status: 'delivered', mediaKey: key, expectedRevision: Number(row.expected_revision), terminalRevision: Number(row.terminal_revision), terminalEndedAt: row.terminal_ended_at };
    }

    async function queue({ objectId, actor, requestKey, expectedRevision } = {}) {
        if (!matches(objectPattern, objectId) || !matches(keyPattern, requestKey) || !revision(expectedRevision)) return { status: 'invalid' };
        // The verifier both authenticates the actor and proves creator ownership of the exact
        // Media object. No Live row, owner in the request, or transport reason may substitute.
        const auth = await verifyOwner({ objectId, actor });
        if (auth?.objectId !== objectId || !matches(ownerPattern, auth?.ownerSubject)) return { status: 'denied' };
        const scope = { objectId, ownerSubject: auth.ownerSubject, requestKey };
        return await db.tx(async () => {
            await insert.run(...params(scope), expectedRevision);
            const row = await find.get(...params(scope));
            if (Number(row.expected_revision) !== expectedRevision) return { status: 'conflict' };
            return shape(row, remoteKey(scope));
        });
    }

    async function acknowledge({ objectId, ownerSubject, requestKey, evidence } = {}) {
        const scope = { objectId, ownerSubject, requestKey };
        if (!scopeOk(scope)) return { status: 'invalid' };
        const row = await find.get(...params(scope));
        if (!row) return { status: 'missing' };
        const key = remoteKey(scope);
        const expectedRevision = Number(row.expected_revision);
        const receipt = await verifyMediaReceipt({ ...scope, mediaKey: key, expectedRevision, evidence });
        const endedAt = utcInstant(receipt?.broadcast?.lifecycle?.ended_at);
        if (!endedAt || receipt?.mediaKey !== key || receipt.ownerSubject !== ownerSubject || receipt.expectedRevision !== expectedRevision ||
            receipt.broadcast?.object_id !== objectId || !revision(receipt.broadcast?.revision) ||
            receipt.broadcast.revision <= expectedRevision || receipt.broadcast.lifecycle?.state !== 'ended' ||
            receipt.broadcast.lifecycle.reason !== 'creator_end') return { status: 'unverified' };
        const acceptedRevision = receipt.broadcast.revision;
        if (row.terminal_revision == null) await deliver.run(acceptedRevision, endedAt, ...params(scope), expectedRevision);
        // Compare the verified receipt on every call, including after a concurrent winner.
        // A different valid terminal decision cannot replace the original terminal evidence.
        const winner = await find.get(...params(scope));
        if (!winner || Number(winner.terminal_revision) !== acceptedRevision || winner.terminal_ended_at !== endedAt) {
            return { status: 'terminal_conflict' };
        }
        return shape(winner, key);
    }

    return { queue, acknowledge };
}

module.exports = { createBroadcastEndIntents };
