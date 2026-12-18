'use strict';

const express = require('express');
const { guard } = require('../net/service-guard');
const db = require('../db/database');
const { AUDIENCES } = require('./visibility');

const CAPABILITY = 'live.episodes.status.read';
const MEDIAHUB = 'svc:media-hub';
const MAX_AUTHORITY_MS = 3500;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const authorized = guard(CAPABILITY, {
    checkClaims: (claims) => claims.sub === MEDIAHUB && claims.actor_type === 'service'
        && claims.on_behalf_of == null && Array.isArray(claims.cap)
        && claims.cap.length === 1 && claims.cap[0] === CAPABILITY
        && Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === 'openvibe.live'
        && (claims.ns == null || (Array.isArray(claims.ns) && claims.ns.length === 0)),
});

function positiveId(value) {
    const text = String(value ?? '');
    if (!/^[1-9][0-9]{0,15}$/.test(text)) return null;
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : null;
}

// Rundown's vodIdFor uses the episode/segments; a genuine empty has neither.
// Live's finalized recording-part history binds the exact VOD before and after the remote check.
const localStatusSql = `SELECT
    COALESCE((SELECT sh.audience FROM shares sh
        WHERE sh.service = 'live' AND sh.kind = 'rundown-episode' AND sh.resource_id = CAST(s.id AS TEXT)), 'public') AS audience,
    EXISTS (SELECT 1 FROM rundown_episodes e WHERE e.stream_id = s.id) AS has_episode,
    EXISTS (SELECT 1 FROM rundown_segments t WHERE t.stream_id = s.id) AS has_segment
    FROM streams s WHERE s.id = ? AND s.is_live = 0
    AND EXISTS (SELECT 1 FROM stream_history h WHERE h.kind = 'part' AND h.vod_id = ? AND h.stream_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM stream_history h WHERE h.kind = 'part' AND h.vod_id = ?
        AND (h.stream_id <> s.id OR h.end_sec IS NULL))`;


function createStatusRouter({ readCurrentSourcePublic, readLocalStatus = (streamId, vodId) => db.get(localStatusSql, [streamId, vodId, vodId]) } = {}) {
    const router = express.Router();
    router.get('/episodes/:streamId/status', (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (!LOOPBACK.has(req.socket.remoteAddress)) return res.status(404).json({ reason: 'not_allowed' });
        return next();
    }, authorized, async (req, res) => {
        const denied = () => res.status(404).json({ reason: 'not_allowed' });
        const unavailable = () => res.status(503).json({ reason: 'unavailable' });
        const streamId = positiveId(req.params.streamId);
        const vodId = typeof req.query.vod_id === 'string' ? positiveId(req.query.vod_id) : null;
        if (!streamId || !vodId) return denied();
        const candidate = (p) => p && p.audience === 'public' && p.has_episode === false && p.has_segment === false;
        try {
            if (!candidate(await readLocalStatus(streamId, vodId))) return denied();
            if (typeof readCurrentSourcePublic !== 'function') return unavailable();
            // This adapter MUST read the canonical share (not a visibility
            // mirror), bind the exact ref, and reject non-current/unproven answers.
            const proof = await readCurrentSourcePublic(streamId, vodId, { signal: AbortSignal.timeout(MAX_AUTHORITY_MS) });
            if (!proof || typeof proof !== 'object' || Array.isArray(proof) || Object.keys(proof).length !== 2) return unavailable();
            if (proof.exists === false && proof.visibility === null) return denied();
            if (proof.exists !== true || !AUDIENCES.includes(proof.visibility)) return unavailable();
            if (proof.visibility !== 'public') return denied();

            // Recheck one fresh DB snapshot after Media. A concurrent change to
            // local sharing, VOD binding or chapter rows withholds the result.
            if (!candidate(await readLocalStatus(streamId, vodId))) return denied();
            return res.json({ reason: 'no_episode' });
        } catch {
            return unavailable();
        }
    });
    return router;
}

module.exports = { createStatusRouter };
