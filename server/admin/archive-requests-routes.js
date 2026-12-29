'use strict';
/**
 * Public archive removal review (plan-public-chat-1218, piece 6): the staff console reads the open/removed/declined
 * requests from OpenVibe.Chat and decides each one. Approval hides the message from every archive surface only
 * (archive_removed_at); native chat history and the separate moderator delete stay untouched.
 *
 *   GET  /api/mod/archive-removal-requests?status=open|removed|declined&limit=50
 *   POST /api/mod/archive-removal-requests/:id  { decision: 'remove' | 'decline', note? }
 *
 * Global moderators and admins only. Chat owns the queue (chat.moderation.queue.read / chat.moderation.write); Live
 * forwards through its service principal (server/chat/chat-client.js), and openvibe.network/admin reads this through
 * the existing /api/admin/streamer-mod -> /api/mod proxy.
 */
const express = require('express');
const { requireAuth } = require('../auth/auth');
const permissions = require('../auth/permissions');
const chatClient = require('../chat/chat-client');

const STATUSES = ['open', 'removed', 'declined'];
const DECISIONS = ['remove', 'decline'];
const MAX_NOTE = 500;

/** Validate the list query (status and limit); { ok: true, status, limit } or { ok: false, error }. */
function parseListQuery(query = {}) {
    const rawStatus = query.status == null || query.status === '' ? 'open' : String(query.status);
    if (!STATUSES.includes(rawStatus)) return { ok: false, error: 'status must be open, removed or declined' };
    let limit = 50;
    if (query.limit != null && query.limit !== '') {
        if (Array.isArray(query.limit) || !/^\d{1,3}$/.test(String(query.limit))) return { ok: false, error: 'limit must be 1 to 100' };
        limit = Number(query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { ok: false, error: 'limit must be 1 to 100' };
    }
    let cursor = null;
    if (query.cursor != null && query.cursor !== '') {
        if (Array.isArray(query.cursor) || !/^\d{1,16}$/.test(String(query.cursor)) || !Number.isSafeInteger(Number(query.cursor)) || Number(query.cursor) < 1) {
            return { ok: false, error: 'cursor must be a request id' };
        }
        cursor = String(query.cursor);
    }
    return { ok: true, status: rawStatus, limit, cursor };
}

/** Validate a decision: { ok: true, id, decision, note } (note null when omitted) or { ok: false, error }. */
function parseDecision(rawId, body = {}) {
    if (!/^\d{1,16}$/.test(String(rawId == null ? '' : rawId))) return { ok: false, error: 'A request id is required' };
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id < 1) return { ok: false, error: 'A request id is required' };
    const decision = String((body && body.decision) || '');
    if (!DECISIONS.includes(decision)) return { ok: false, error: "decision must be 'remove' or 'decline'" };
    let note = null;
    if (body && body.note != null && body.note !== '') {
        if (typeof body.note !== 'string') return { ok: false, error: 'note must be text' };
        if (body.note.length > MAX_NOTE) return { ok: false, error: `note is at most ${MAX_NOTE} characters` };
        note = body.note;
    }
    return { ok: true, id, decision, note };
}

function createArchiveRequestsRouter() {
    const router = express.Router();
    router.use(requireAuth);

    router.get('/archive-removal-requests', permissions.requireGlobalMod, async (req, res) => {
        const q = parseListQuery(req.query || {});
        if (!q.ok) return res.status(400).json({ error: q.error });
        const out = await chatClient.readArchiveRemovalRequests({ status: q.status, limit: q.limit, cursor: q.cursor });
        if (!out || !Array.isArray(out.requests)) return res.status(503).json({ error: 'Chat unavailable' });
        res.set('Cache-Control', 'private, no-store').json({ status: q.status, requests: out.requests, ...(typeof out.next_cursor === 'string' && out.next_cursor ? { next_cursor: out.next_cursor } : {}), ...(out.next_cursor === null ? { next_cursor: null } : {}) });
    });

    router.post('/archive-removal-requests/:id', permissions.requireGlobalMod, async (req, res) => {
        const b = parseDecision(req.params.id, req.body || {});
        if (!b.ok) return res.status(400).json({ error: b.error });
        const fields = { action: 'archive-removal-decide', id: b.id, decision: b.decision, decided_by: req.user.id };
        if (b.note) fields.note = b.note;
        const out = await chatClient.moderationOutcome(fields);
        if (!out || !out.ok) {
            const status = out && Number.isInteger(out.status) && out.status >= 400 && out.status < 500 ? out.status : 502;
            const error = out && out.data && typeof out.data.error === 'string' && out.data.error
                ? out.data.error
                : status === 502 ? 'Chat did not answer' : 'Could not decide the removal request';
            return res.status(status).json({ error });
        }
        const data = out.data || {};
        res.set('Cache-Control', 'private, no-store').json({
            request: data.request || null,
            ...(data.removed ? { removed: data.removed } : {}),
        });
    });

    return router;
}

module.exports = { createArchiveRequestsRouter, parseListQuery, parseDecision, STATUSES, DECISIONS, MAX_NOTE };
