const express = require('express');

const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const robotStreamerService = require('./robotstreamer-service');

const router = express.Router();

const slotRequests = new Map();
const STALE_SETTINGS = 'robotstreamer.settings_changed';

function staleSettings() {
    return Object.assign(new Error('RobotStreamer settings changed. Reload this slot and try again.'), { code: STALE_SETTINGS });
}

// Slow provider work does not block a newer intent. Only the final read/write and its
// synchronous effects share a per-slot queue. Idle slots don't retain request state.
async function withSlotRequest(userId, slotId, kind, fn) {
    const key = `${userId}:${slotId}`;
    const entry = slotRequests.get(key) || { version: 0, sample: 0, pending: 0, tail: Promise.resolve() };
    slotRequests.set(key, entry);
    entry.pending++;
    if (kind === 'write') entry.version++;
    if (kind === 'validate') entry.sample++;
    const { version, sample } = entry;
    const check = () => {
        if (version !== entry.version || (kind === 'validate' && sample !== entry.sample)) throw staleSettings();
    };
    const run = async (work) => {
        const previous = entry.tail;
        let release;
        entry.tail = new Promise(resolve => { release = resolve; });
        try { await previous; check(); return await work(); }
        finally { release(); }
    };
    try { return await fn({ run, check }); }
    finally { if (--entry.pending === 0) slotRequests.delete(key); }
}

function sendStaleSettings(res, err) {
    if (err?.code !== STALE_SETTINGS) return false;
    res.set('Cache-Control', 'private, no-store').status(409).json({ error: err.message, code: err.code });
    return true;
}

function expectSameBinding(before, after) {
    if (!before && !after) return;
    if (!before || !after || before.id !== after.id || before.token !== after.token || before.robot_id !== after.robot_id) throw staleSettings();
}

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
        if (!slotId) return res.set('Cache-Control', 'no-store').json({ integration: robotStreamerService.sanitizeIntegration(null), exists: false });

        let row = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        let extras;
        if (row?.token && req.query.settings_only !== '1') {
            // Keep the previous combined response for older clients. Its optional provider
            // work has one deadline, not up to two sequential 15 second waits.
            const robots = await robotStreamerService.getAccountRobots(row.token, {
                user_name: row.owner_name, robotId: row.robot_id, signal: AbortSignal.timeout(12000),
            }).catch(() => null);
            const current = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
            if (current?.token === row.token && current.robot_id === row.robot_id && current.owner_name === row.owner_name) {
                extras = { available_robots: robots?.robots || [], robot_list_available: robots?.robot_list_available ?? false };
            }
            row = current;
        }

        res.set('Cache-Control', 'no-store').json({
            integration: robotStreamerService.sanitizeIntegration(row, extras),
            exists: !!row,
        });
    } catch (err) {
        if (!sendStaleSettings(res, err)) res.status(500).json({ error: 'Failed to load RobotStreamer settings' });
    }
});

router.post('/integration/validate', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;
        const userId = req.user.id;
        await withSlotRequest(userId, slotId, 'validate', async (op) => {
            const existing = await op.run(() => db.getRobotStreamerIntegrationBySlot(userId, slotId));
            const token = typeof req.body.token === 'string' && req.body.token.trim()
                ? req.body.token.trim()
                : existing?.token;
            const robotInput = robotStreamerService.submittedRobotId(req.body) || existing?.robot_id;
            const validated = await robotStreamerService.validateConfiguration({ token, robotInput, existing });
            await op.run(async () => {
                const current = await db.getRobotStreamerIntegrationBySlot(userId, slotId);
                op.check();
                expectSameBinding(existing, current);
                // Cache the RS viewer count only for the slot's saved robot.
                const robotId = validated.fields.robot_id;
                const active = validated.availableRobots.find(r => String(r.robot_id) === String(robotId));
                if (current && current.token === token && String(current.robot_id) === robotId && Number.isSafeInteger(active?.viewers)) {
                    robotStreamerService.setRsViewerCount(userId, active.viewers, slotId);
                }
                res.json({
                    integration: robotStreamerService.sanitizeIntegration({
                        ...(current || {}),
                        managed_stream_id: slotId,
                        enabled: current?.enabled || 0,
                        mirror_chat: current?.mirror_chat ?? 1,
                        token,
                        ...validated.fields,
                    }, { available_robots: validated.availableRobots, robot_list_available: validated.robotListAvailable }),
                });
            });
        });
    } catch (err) {
        if (!sendStaleSettings(res, err) && !sendRsRetry(res, err)) res.status(400).json({ error: err.message || 'Failed to validate RobotStreamer settings' });
    }
});

// Log in with RobotStreamer username + password to auto-fetch the token + robots,
// as an easier alternative to pasting the token manually. The password only goes to the
// provider's Login request; it is never stored.
const pendingLogins = new Map();

router.post('/integration/login', requireAuth, async (req, res) => {
    let key;
    const attempt = {};
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false || res.destroyed) return;
        const userId = req.user.id;
        key = `${userId}:${slotId}`;
        pendingLogins.set(key, attempt);
        const isCurrent = () => !res.destroyed && pendingLogins.get(key) === attempt;
        const replaced = () => {
            if (!res.destroyed) res.status(409).json({ error: 'A newer RobotStreamer sign-in replaced this one' });
        };

        await withSlotRequest(userId, slotId, 'write', async (op) => {
            const login = await robotStreamerService.loginWithCredentials(req.body?.user_name, req.body?.password);
            if (!isCurrent()) return replaced();
            const existing = await op.run(() => db.getRobotStreamerIntegrationBySlot(userId, slotId));
            const sameAccount = robotStreamerService.isSameAccount(existing, login);
            const updates = {
                token: login.token,
                owner_id: login.user_id,
                owner_name: login.user_name,
            };
            if (!sameAccount) {
                Object.assign(updates, {
                    robot_id: '', stream_name: '', chat_url: '', control_url: '', rtc_sfu_url: '', last_validated_at: null,
                });
            }
            if ((!sameAccount || !existing?.robot_id) && login.robots.length === 1) {
                try {
                    const validated = await robotStreamerService.validateConfiguration({
                        token: login.token, robotInput: login.robots[0].robot_id, login,
                    });
                    Object.assign(updates, validated.fields);
                } catch (err) {
                    // Busy is not a refusal of the robot: answer 429 and keep the saved binding as it is.
                    if (err.code === robotStreamerService.RS_CAPACITY_CODE) throw err;
                    console.warn('[RS] Auto-select single robot failed:', err.message);
                }
            }
            const result = await op.run(async () => {
                const current = await db.getRobotStreamerIntegrationBySlot(userId, slotId);
                op.check();
                expectSameBinding(existing, current);
                if (!isCurrent()) return null;
                // A sign-in that changes nothing does not rewrite the row.
                const changed = !current || Object.entries(updates).some(([field, value]) => String(current[field] ?? '') !== String(value ?? ''));
                const row = changed ? await db.upsertRobotStreamerIntegration(userId, updates, slotId) : current;
                // Another account's robot, or a different robot, is a new binding: its streams stop
                // (and restart on the new robot when it is enabled), and the old viewer count goes.
                const bindingChanged = String(current?.robot_id || '') !== String(row?.robot_id || '')
                    || (!sameAccount && !!current?.robot_id);
                const saved = { row, changed, bindingChanged };
                if (bindingChanged) {
                    robotStreamerService.setRsViewerCount(userId, null, slotId);
                    await syncActiveStreams(userId, slotId, saved);
                }
                return saved;
            });
            if (!result || !isCurrent()) return replaced();
            op.check();
            res.json({
                success: true,
                changed: result.changed,
                binding_changed: result.bindingChanged,
                user_name: login.user_name,
                robot_count: login.robots.length,
                robot_list_available: login.robot_list_available,
                available_robots: login.robots,
                integration: robotStreamerService.sanitizeIntegration(result.row, {
                    available_robots: login.robots, robot_list_available: login.robot_list_available,
                }),
            });
        });
    } catch (err) {
        if (!sendStaleSettings(res, err) && !sendRsRetry(res, err)) res.status(400).json({ error: err.message || 'RobotStreamer login failed' });
    } finally {
        if (pendingLogins.get(key) === attempt) pendingLogins.delete(key);
    }
});

router.put('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;
        const userId = req.user.id;
        await withSlotRequest(userId, slotId, 'write', async (op) => {
            const result = await robotStreamerService.upsertIntegration(userId, req.body || {}, slotId, {
                ...op, sync: result => syncActiveStreams(userId, slotId, result),
            });
            op.check();
            res.json({ integration: result.integration, changed: result.changed, binding_changed: result.bindingChanged });
        });
    } catch (err) {
        if (!sendStaleSettings(res, err) && !sendRsRetry(res, err)) res.status(400).json({ error: err.message || 'Failed to save RobotStreamer settings' });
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
        const current = await robotStreamerService.getIntegrationForStream(stream);
        if (!current?.enabled || integration.id !== current.id || integration.token !== current.token
            || integration.robot_id !== current.robot_id || integration.mirror_chat !== current.mirror_chat) {
            return sendRsRetry(res, {
                code: 'robotstreamer.roster_unavailable',
                message: 'RobotStreamer settings changed before this restream started. Try again shortly.',
            });
        }
        if (integration.mirror_chat !== 0 && !bridge) {
            return sendRsRetry(res, {
                code: 'robotstreamer.roster_unavailable',
                message: 'RobotStreamer chat could not start. Try again shortly.',
            });
        }
        const status = require('./rs-passthrough-relay').status(stream.id);
        if (!status?.active || !['starting', 'restarting', 'live'].includes(status.state) || String(status.robot_id) !== String(integration.robot_id)) {
            return sendRsRetry(res, {
                code: 'robotstreamer.roster_unavailable',
                message: 'RobotStreamer video relay could not start. Try again shortly.',
            });
        }
        res.json({ ok: true, status });
    } catch (err) {
        if (!sendStaleSettings(res, err) && !sendRsRetry(res, err)) res.status(500).json({ error: err.message || 'Failed to start RobotStreamer restream' });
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
        const userId = req.user.id;
        await withSlotRequest(userId, slotId, 'write', async (op) => {
            await op.run(async () => {
                await db.deleteRobotStreamerIntegrationForSlot(userId, slotId);
                for (const stream of await liveStreamsForConfig(userId, slotId)) {
                    robotStreamerService.stopForStream(stream.id);
                }
                robotStreamerService.setRsViewerCount(userId, null, slotId);
            });
            op.check();
            res.json({ ok: true });
        });
    } catch (err) {
        if (!sendStaleSettings(res, err)) res.status(500).json({ error: 'Failed to remove RobotStreamer settings' });
    }
});

module.exports = router;
