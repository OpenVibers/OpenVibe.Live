const express = require('express');

const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const robotStreamerService = require('./robotstreamer-service');

const router = express.Router();

/**
 * Strict slot id: a positive safe integer, as a number or a decimal string.
 * Fractions and trailing junk ('3.9', '3abc') are rejected, never truncated
 * into somebody else's slot (Network#1572 (1)).
 */
function parseSlotId(raw) {
    if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
    if (typeof raw !== 'string') return null;
    const t = raw.trim();
    if (!/^\d+$/.test(t)) return null;
    const n = Number(t);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Resolve + authorize an optional managed_stream_id (stream slot) parameter.
 * Returns: null (no slot requested), a positive integer slot id, or false
 * (invalid/unauthorized — response already sent).
 */
async function resolveSlotId(req, res) {
    const raw = req.query.managed_stream_id ?? req.body?.managed_stream_id;
    if (raw === undefined || raw === null || raw === '') return null;
    const id = parseSlotId(raw);
    if (!id) {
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

// GET without a slot answers what does not depend on one (the server passthrough capability),
// with exists:false — never the legacy account-level row, which applies to no stream.
router.get('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await resolveSlotId(req, res);
        if (slotId === false) return;

        let row = slotId ? await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId) : null;
        let availableRobots = [];

        // If a saved token + robot exists, re-fetch available robots so the dropdown populates on reload.
        // Bound to the current slot (Network#1572 (2)): if reuse/relink/remove
        // rebound the slot while targets loaded, answer for the CURRENT row.
        if (row?.token && row?.robot_id) {
            try {
                availableRobots = await robotStreamerService.cachedRobots(row.token, row.robot_id);
                const again = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
                if (again && ((again.token || '') !== row.token || String(again.robot_id || '') !== String(row.robot_id))) {
                    row = again;
                    availableRobots = (again.token && again.robot_id)
                        ? await robotStreamerService.cachedRobots(again.token, again.robot_id)
                        : [];
                }
            } catch {
                // Non-fatal — dropdown just stays empty, user can re-validate
            }
        }

        // Accounts this person already used on any slot, deduped by token, so a new
        // slot can reuse one instead of re-logging in. Labels and robot counts only —
        // never a token. Counts come from the 5-minute page-load cache.
        let accounts = [];
        try {
            // Only reusable sources: a token saved on a slot. Legacy account-level
            // rows (null slot) cannot be a reuse source and must not hide a slotted
            // row behind them. Counts come only from the cache — never fetch here.
            const byToken = new Map();
            for (const r of await db.listRobotStreamerIntegrationsByUserId(req.user.id)) {
                if (r.managed_stream_id && !byToken.has(r.token)) byToken.set(r.token, r);
            }
            for (const r of byToken.values()) {
                const cached = r.robot_id ? robotStreamerService.cachedRobotsIfFresh(r.token, r.robot_id) : null;
                accounts.push({ owner_name: r.owner_name || '', managed_stream_id: r.managed_stream_id, robot_count: cached ? cached.length : null, has_token: true });
            }
        } catch { /* the account list is a convenience; the slot config above still answers */ }

        res.json({
            integration: robotStreamerService.sanitizeIntegration(row, { available_robots: availableRobots }),
            exists: !!row,
            accounts,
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
        if (activeRobot) {
            robotStreamerService.setRsViewerCount(req.user.id, activeRobot.viewers, slotId);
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
        res.status(400).json({ error: err.message || 'Failed to validate RobotStreamer settings' });
    }
});

// Log in with RobotStreamer username + password to auto-fetch the token + robots,
// as an easier alternative to pasting the token manually. The password is never stored.
router.post('/integration/login', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        const login = await robotStreamerService.loginWithCredentials(req.body?.user_name, req.body?.password);

        // Relinking to a (possibly different) account supersedes the former
        // account's cached target list for this slot.
        const prior = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        if (prior?.token && prior.token !== login.token) robotStreamerService.invalidateRobotsCache(prior.token);

        // Persist the fetched token (write-only) so the user never has to paste it.
        await db.upsertRobotStreamerIntegration(req.user.id, {
            token: login.token,
            owner_id: login.user_id || undefined,
            owner_name: login.user_name || undefined,
        }, slotId);

        // If the account has exactly one robot, fully configure + validate it now so
        // the user only has to hit Save (or nothing, if they enable it).
        let integration = null;
        if (login.robots.length === 1) {
            try {
                const result = await robotStreamerService.upsertIntegration(
                    req.user.id, { robot_input: login.robots[0].robot_id }, slotId);
                integration = result.integration;
            } catch (err) {
                console.warn('[RS] Auto-select single robot failed:', err.message);
            }
        }
        if (!integration) {
            const row = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
            integration = robotStreamerService.sanitizeIntegration(row, { available_robots: login.robots });
        }

        res.json({
            success: true,
            user_name: login.user_name,
            robot_count: login.robots.length,
            available_robots: login.robots,
            integration,
        });
    } catch (err) {
        res.status(400).json({ error: err.message || 'RobotStreamer login failed' });
    }
});

// Reuse a RobotStreamer account already saved on one of this person's slots:
// copies the token server-side to the target slot (managed_stream_id), so the
// client never sees it and no re-login is needed. Both slots must be theirs.
router.post('/integration/reuse', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        const fromId = parseSlotId(req.body?.from_managed_stream_id);
        if (!fromId) {
            return res.status(400).json({ error: 'from_managed_stream_id is required' });
        }
        if (fromId === slotId) {
            return res.status(400).json({ error: 'Choose a different slot to reuse from' });
        }
        const fromSlot = await db.getManagedStreamById(fromId);
        if (!fromSlot || fromSlot.user_id !== req.user.id) {
            return res.status(403).json({ error: 'Not your stream slot' });
        }
        const source = await db.getRobotStreamerIntegrationBySlot(req.user.id, fromId);
        if (!source?.token) {
            return res.status(404).json({ error: 'No RobotStreamer account saved on that slot' });
        }
        const targetRow = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        const wasEnabled = !!targetRow?.enabled;
        // Failure-safe cutover (Network#1572 (3)): resolve the target slot's
        // live streams BEFORE any write — a lookup failure aborts with the
        // account untouched instead of stranding the old stream on the old
        // robot after a 500.
        const streamsToStop = wasEnabled ? await liveStreamsForConfig(req.user.id, slotId) : [];
        // The reused token replaces the slot's binding: deactivate it and clear
        // the old robot/endpoints/validation until the replacement validates,
        // so an enabled slot never streams under the old account's robot. The
        // source is re-read and locked inside the transaction, so a source
        // superseded mid-request is never copied; absent owner metadata is
        // cleared ('', not undefined) rather than retaining the old account's.
        await db.tx(async () => {
            const fromSlotNow = await db.getManagedStreamById(fromId);
            if (!fromSlotNow || fromSlotNow.user_id !== req.user.id) {
                throw Object.assign(new Error('Not your stream slot'), { status: 403 });
            }
            const src = await db.getDb().prepare('SELECT token, owner_id, owner_name FROM robotstreamer_integrations WHERE user_id = ? AND managed_stream_id = ? FOR UPDATE')
                .get(req.user.id, fromId);
            if (!src?.token) {
                throw Object.assign(new Error('No RobotStreamer account saved on that slot'), { status: 404 });
            }
            await db.upsertRobotStreamerIntegration(req.user.id, {
                token: src.token,
                owner_id: src.owner_id || '',
                owner_name: src.owner_name || '',
                enabled: 0,
                robot_id: '',
                chat_url: '',
                control_url: '',
                rtc_sfu_url: '',
                stream_name: '',
                last_validated_at: null,
            }, slotId);
        });
        if (targetRow?.token) robotStreamerService.invalidateRobotsCache(targetRow.token);
        for (const stream of streamsToStop) {
            robotStreamerService.stopForStream(stream.id);
        }
        const row = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        res.json({ success: true, integration: robotStreamerService.sanitizeIntegration(row) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.warn('[RS] Reuse failed:', err.message);
        res.status(500).json({ error: 'Failed to reuse RobotStreamer account' });
    }
});

router.put('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        const result = await robotStreamerService.upsertIntegration(req.user.id, req.body || {}, slotId);
        const affected = await liveStreamsForConfig(req.user.id, slotId);

        if (!result.row?.enabled) {
            for (const stream of affected) {
                robotStreamerService.stopForStream(stream.id);
            }
        } else {
            for (const stream of affected) {
                if (result.row?.mirror_chat === 0) {
                    robotStreamerService.stopChatBridge(stream.id);
                }
                // startForStream handles both the native video publish and
                // (when mirror_chat is on) the chat bridge.
                robotStreamerService.startForStream(stream).catch((err) => {
                    console.warn(`[RS] Failed to start RS integration for stream ${stream.id}:`, err.message);
                });
            }
        }

        res.json({ integration: result.integration });
    } catch (err) {
        res.status(400).json({ error: err.message || 'Failed to save RobotStreamer settings' });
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
        await robotStreamerService.startForStream(stream);
        const relay = require('./rs-passthrough-relay');
        res.json({ ok: true, status: relay.status(stream.id) });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to start RobotStreamer restream' });
    }
});

router.post('/restream/stop', requireAuth, async (req, res) => {
    try {
        const stream = await ownLiveStream(req, res);
        if (!stream) return;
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

        for (const stream of await liveStreamsForConfig(req.user.id, slotId)) {
            robotStreamerService.stopForStream(stream.id);
        }
        const removed = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        await db.deleteRobotStreamerIntegrationForSlot(req.user.id, slotId);
        if (removed?.token) robotStreamerService.invalidateRobotsCache(removed.token);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to remove RobotStreamer settings' });
    }
});

module.exports = router;
