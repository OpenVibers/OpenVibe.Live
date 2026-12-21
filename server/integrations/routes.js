const express = require('express');

const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const robotStreamerService = require('./robotstreamer-service');

const router = express.Router();

function sendRsRetry(res, err, extra = {}) {
    const busy = err?.code === robotStreamerService.RS_CAPACITY_CODE;
    if (!busy && err?.code !== 'robotstreamer.roster_unavailable') return false;
    const delay = busy ? err.retryAfter : 15;
    res.set({ 'Retry-After': String(delay), 'Cache-Control': 'private, no-store' })
        .status(busy ? 429 : 503)
        .json({ error: err.message, code: err.code, retry_after_seconds: delay, ...extra });
    return true;
}

/**
 * Resolve + authorize an optional managed_stream_id (stream slot) parameter.
 * Returns: null (no slot requested), a positive integer slot id, or false
 * (invalid/unauthorized — response already sent).
 */
async function resolveSlotId(req, res) {
    const raw = req.query.managed_stream_id ?? req.body?.managed_stream_id;
    if (raw === undefined || raw === null || raw === '') return null;
    const id = parseInt(raw, 10);
    if (!Number.isFinite(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid managed_stream_id' });
        return false;
    }
    const ms = await db.getManagedStreamById(id);
    if (!ms || ms.user_id !== req.user.id) {
        res.status(403).json({ error: 'Not your stream slot' });
        return false;
    }
    return id;
}

/**
 * RobotStreamer is configured per stream slot only: the writes (validate, login, save, remove)
 * need a slot. Returns the slot id, or false with a 400 already sent.
 */
async function requireSlotId(req, res) {
    const slotId = await resolveSlotId(req, res);
    if (slotId === false) return false;
    if (!slotId) {
        res.status(400).json({ error: 'Choose a stream slot: RobotStreamer is set up per stream slot (managed_stream_id is required)' });
        return false;
    }
    return slotId;
}

/** Live streams on the slot whose RS config this is (a slot's row applies to that slot only). */
async function liveStreamsForConfig(userId, slotId) {
    const liveStreams = await db.getLiveStreamsByUserId(userId) || [];
    return liveStreams.filter(s => s.managed_stream_id === slotId);
}

async function syncActiveStreams(userId, slotId, result) {
    if (result.changed === false) return;
    const affected = await liveStreamsForConfig(userId, slotId);
    const saved = await db.getRobotStreamerIntegrationBySlot(userId, slotId);
    if (!saved || saved.id !== result.row?.id || saved.token !== result.row.token || saved.robot_id !== result.row.robot_id
        || saved.enabled !== result.row.enabled || saved.mirror_chat !== result.row.mirror_chat) return;
    for (const stream of affected) {
        if (!result.row?.enabled || result.bindingChanged) robotStreamerService.stopForStream(stream.id);
        else if (result.row.mirror_chat === 0) robotStreamerService.stopChatBridge(stream.id);
        if (result.row?.enabled) {
            robotStreamerService.startForStream(stream).catch((err) => {
                console.warn(`[RS] Failed to start RS integration for stream ${stream.id}:`, err.message);
            });
        }
    }
}

// GET without a slot answers what does not depend on one (the server passthrough capability),
// with exists:false — never the legacy account-level row, which applies to no stream.
router.get('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await resolveSlotId(req, res);
        if (slotId === false) return;

        const row = slotId ? await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId) : null;
        let availableRobots = [];

        // If a saved token + robot exists, re-fetch available robots so the dropdown populates on reload
        if (row?.token && row?.robot_id) {
            try {
                availableRobots = await robotStreamerService.availableRobots(row.token, row.robot_id);
            } catch (err) {
                const extra = { integration: robotStreamerService.sanitizeIntegration(row, { available_robots: null }), exists: true };
                if (sendRsRetry(res, err, extra)) return;
                // The saved binding is still valid; this request didn't establish an empty roster.
                return sendRsRetry(res, { code: 'robotstreamer.roster_unavailable', message: 'RobotStreamer robot list is unavailable. Try again shortly.' }, extra);
            }
        }

        res.json({
            integration: robotStreamerService.sanitizeIntegration(row, { available_robots: availableRobots }),
            exists: !!row,
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load RobotStreamer settings' });
    }
});

router.post('/integration/validate', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        const existing = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        const token = typeof req.body.token === 'string' && req.body.token.trim()
            ? req.body.token.trim()
            : existing?.token;
        const robotInput = req.body.robot_input || req.body.robot_id || existing?.robot_id;
        const validated = await robotStreamerService.validateConfiguration({ token, robotInput });

        // Cache RS viewer count for this user's active robot
        const robotId = robotStreamerService.normalizeRobotInput(robotInput);
        const activeRobot = validated.availableRobots.find(r => String(r.robot_id) === String(robotId));
        // A draft Validate must not assign a different robot's viewers to the live, saved robot.
        if (existing?.token === token && String(existing.robot_id) === robotId) {
            robotStreamerService.setRsViewerCount(req.user.id, activeRobot?.viewers ?? null, slotId);
        }

        res.json({
            integration: robotStreamerService.sanitizeIntegration({
                ...(existing || {}),
                managed_stream_id: slotId,
                enabled: existing?.enabled || 0,
                mirror_chat: existing?.mirror_chat ?? 1,
                token,
                ...validated.fields,
            }, { available_robots: validated.availableRobots }),
        });
    } catch (err) {
        if (!sendRsRetry(res, err)) res.status(400).json({ error: err.message || 'Failed to validate RobotStreamer settings' });
    }
});

// Log in with RobotStreamer username + password to auto-fetch the token + robots,
// as an easier alternative to pasting the token manually. The password is never stored.
router.post('/integration/login', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        const login = await robotStreamerService.loginWithCredentials(req.body?.user_name, req.body?.password);

        const existing = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        const existingOwner = String(existing?.owner_id || '');
        const sameAccount = existing && ((login.user_id && existingOwner && login.user_id === existingOwner)
            || (existing.token === login.token && (!existingOwner || !login.user_id)));
        const retained = sameAccount && login.robots.find(robot => robot.robot_id === String(existing.robot_id));
        const selection = retained || (login.robots.length === 1 ? login.robots[0] : null);
        let result, robots = login.robots;
        if (selection) {
            // Validate before committing a token rotation. An unavailable provider keeps the
            // old binding intact. Settings lists identity, but the page read verifies live counts.
            result = await robotStreamerService.upsertIntegration(req.user.id,
                { token: login.token, robot_input: selection.robot_id }, slotId);
            const verified = new Map((result.integration.available_robots || []).map(robot => [robot.robot_id, robot]));
            robots = robots.map(robot => verified.get(robot.robot_id) || robot);
        } else {
            // Empty/unselected is not the previous account's selection, even if the token did not rotate.
            const changed = !existing || existing.token !== login.token || !!existing.robot_id || !!existing.enabled;
            const row = changed ? await db.upsertRobotStreamerIntegration(req.user.id, {
                token: login.token, owner_id: login.user_id || '', owner_name: login.user_name || '',
                enabled: 0, robot_id: null, stream_name: null, chat_url: null, control_url: null,
                rtc_sfu_url: null, last_validated_at: null,
            }, slotId) : existing;
            if (changed) robotStreamerService.setRsViewerCount(req.user.id, null, slotId);
            result = { row, changed, bindingChanged: changed };
        }
        await syncActiveStreams(req.user.id, slotId, result);
        res.json({
            success: true, changed: result.changed, binding_changed: result.bindingChanged,
            user_name: login.user_name,
            robot_count: robots.length,
            available_robots: robots,
            integration: robotStreamerService.sanitizeIntegration(result.row, { available_robots: robots }),
        });
    } catch (err) {
        if (!sendRsRetry(res, err)) res.status(400).json({ error: err.message || 'RobotStreamer login failed' });
    }
});

router.put('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        const result = await robotStreamerService.upsertIntegration(req.user.id, req.body || {}, slotId);
        await syncActiveStreams(req.user.id, slotId, result);

        res.json({ integration: result.integration, changed: result.changed, binding_changed: result.bindingChanged });
    } catch (err) {
        if (!sendRsRetry(res, err)) res.status(400).json({ error: err.message || 'Failed to save RobotStreamer settings' });
    }
});

// ── Server-side RobotStreamer restream control ───────────────
// The video passthrough runs on the server, so the dashboard's Start/Stop must reach it: before
// these routes existed the button only touched the browser's own (unused) publisher, and the
// only way to stop the robot was to disable the whole integration.
async function ownLiveStream(req, res) {
    const id = parseInt(req.body?.stream_id, 10);
    const stream = Number.isFinite(id) ? await db.getStreamById(id) : null;
    if (!stream || stream.user_id !== req.user.id) { res.status(404).json({ error: 'Stream not found' }); return null; }
    return stream;
}

router.post('/restream/start', requireAuth, async (req, res) => {
    try {
        const stream = await ownLiveStream(req, res);
        if (!stream) return;
        if (!stream.is_live) return res.status(409).json({ error: 'Stream is not live' });
        const integration = await robotStreamerService.getIntegrationForStream(stream);
        if (!integration?.enabled || !integration.token || !integration.robot_id) {
            return res.status(400).json({ error: 'RobotStreamer is not configured (or disabled) for this stream' });
        }
        if (!['webrtc', 'whip'].includes(stream.protocol) && !require('../streaming/webrtc-sfu').hasProducers(`stream-${stream.id}`)) {
            return res.status(400).json({ error: `RobotStreamer passthrough needs a browser or OBS/WHIP source; this stream is ${stream.protocol}` });
        }
        const bridge = await robotStreamerService.startForStream(stream);
        if (integration.mirror_chat !== 0 && !bridge) {
            return sendRsRetry(res, {
                code: 'robotstreamer.roster_unavailable',
                message: 'RobotStreamer chat could not start. Try again shortly.',
            });
        }
        const status = require('./rs-passthrough-relay').status(stream.id);
        if (!status?.active || String(status.robot_id) !== String(integration.robot_id)) {
            return sendRsRetry(res, {
                code: 'robotstreamer.roster_unavailable',
                message: 'RobotStreamer video relay could not start. Try again shortly.',
            });
        }
        res.json({ ok: true, status });
    } catch (err) {
        if (!sendRsRetry(res, err)) res.status(500).json({ error: err.message || 'Failed to start RobotStreamer restream' });
    }
});

router.post('/restream/stop', requireAuth, async (req, res) => {
    try {
        const stream = await ownLiveStream(req, res);
        if (!stream) return;
        robotStreamerService.cancelStartForStream(stream.id);
        require('./rs-passthrough-relay').stop(stream.id);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to stop RobotStreamer restream' });
    }
});

// Remove a slot's RS config (the slot then has no RobotStreamer)
router.delete('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        await db.deleteRobotStreamerIntegrationForSlot(req.user.id, slotId);
        for (const stream of await liveStreamsForConfig(req.user.id, slotId)) {
            robotStreamerService.stopForStream(stream.id);
        }
        robotStreamerService.setRsViewerCount(req.user.id, null, slotId);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to remove RobotStreamer settings' });
    }
});

module.exports = router;
