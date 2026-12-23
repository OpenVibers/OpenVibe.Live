const express = require('express');

const crypto = require('crypto');

const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const robotStreamerService = require('./robotstreamer-service');

const router = express.Router();

// Robot lists are cached per person+token+robot for 5 minutes (plan-restream-accounts A2): opening the
// sheet or reloading a slot must not pound robotstreamer.com. The key carries only a token hash, never
// the token. Identical cold reads share one upstream call; only successful responses are cached (a
// valid empty list is a success; an error payload or a rejection is not). A list written by Validate,
// Save or Login is authoritative: it supersedes any read still in flight for the same key, so a slow
// GET that finishes later never puts its older answer back, and one that fails answers that newer list.
// A list that could not be read is answered as `robots_unavailable: true` (with an empty list for older
// pages), never as a confirmed empty list.
const ROBOTS_CACHE_MS = 5 * 60 * 1000;
const ROBOTS_CACHE_MAX = 500;
const robotsCache = new Map(); // `${userId}:${sha256(token).slice(0,16)}:${robotId}` -> { at, robots }
const robotsInflight = new Map(); // same key -> { promise, superseded }
const robotsKey = (userId, token, robotId) => `${userId}:${crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16)}:${robotId}`;
function storeRobots(key, robots) {
    robotsCache.delete(key); // re-insert so the newest write is the last to be evicted
    robotsCache.set(key, { at: Date.now(), robots });
    while (robotsCache.size > ROBOTS_CACHE_MAX) robotsCache.delete(robotsCache.keys().next().value);
}
function rememberRobots(userId, token, robotId, robots) {
    if (!token || !robotId || !Array.isArray(robots)) return;
    const key = robotsKey(userId, token, robotId);
    const flight = robotsInflight.get(key);
    if (flight) { flight.superseded = true; robotsInflight.delete(key); }
    storeRobots(key, robots);
}
async function cachedRobots(userId, token, robotId) {
    const key = robotsKey(userId, token, robotId);
    const hit = robotsCache.get(key);
    if (hit && Date.now() - hit.at < ROBOTS_CACHE_MS) return hit.robots;
    if (hit) robotsCache.delete(key);
    const joined = robotsInflight.get(key);
    if (joined) return joined.promise;
    const flight = { superseded: false, promise: null };
    flight.promise = (async () => {
        try {
            let robots;
            try {
                const pageData = await robotStreamerService.robotPageLoad(token, robotId);
                if (!pageData || typeof pageData !== 'object' || pageData.error) throw new Error('RobotStreamer read failed');
                robots = robotStreamerService.extractAvailableRobots(pageData);
            } catch (err) {
                // A list confirmed while this read was in flight is newer than anything this read
                // could have said: answer it rather than an unavailable (empty) list.
                const confirmed = flight.superseded ? robotsCache.get(key) : null;
                if (confirmed) return confirmed.robots;
                throw err;
            }
            if (flight.superseded) return robotsCache.get(key)?.robots || robots;
            storeRobots(key, robots);
            return robots;
        } finally {
            if (robotsInflight.get(key) === flight) robotsInflight.delete(key);
        }
    })();
    robotsInflight.set(key, flight);
    return flight.promise;
}

// Sign-in attempts (login, validate, and saves that really re-check a token or robot) share one
// bucket per person: 10 a minute (A2). The bucket is consulted only after the slot is authorized
// and only when an upstream sign-in or validation call is about to be made.
const AUTH_WINDOW_MS = 60 * 1000;
const AUTH_MAX = 10;
const AUTH_LIMIT_MESSAGE = 'Too many RobotStreamer sign-in attempts — wait a minute';
const authHits = new Map(); // userId -> number[] (ms)
function rsAuthAllowed(userId, now = Date.now()) {
    const hits = (authHits.get(userId) || []).filter((t) => now - t < AUTH_WINDOW_MS);
    if (hits.length >= AUTH_MAX) { authHits.set(userId, hits); return false; }
    hits.push(now);
    authHits.set(userId, hits);
    return true;
}
/** A beforeUpstream hook for validateConfiguration: throws a 429 error when the bucket is full. */
const authGate = (userId) => () => {
    if (!rsAuthAllowed(userId)) throw Object.assign(new Error(AUTH_LIMIT_MESSAGE), { status: 429 });
};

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

// GET without a slot answers what does not depend on one (the server passthrough capability),
// with exists:false — never the legacy account-level row, which applies to no stream.
router.get('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await resolveSlotId(req, res);
        if (slotId === false) return;

        const row = slotId ? await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId) : null;
        let availableRobots = [];
        let robotsUnavailable = false;

        // If a saved token + robot exists, re-fetch available robots so the dropdown populates on reload
        // (cached 5 minutes per person+token: a reload inside the window makes no outbound call).
        if (row?.token && row?.robot_id) {
            try {
                availableRobots = await cachedRobots(req.user.id, row.token, row.robot_id);
            } catch {
                // Non-fatal, but not an empty list: say the list is unknown so a page keeps the list
                // it already has (or shows it as unavailable) instead of emptying its dropdown.
                robotsUnavailable = true;
            }
        }

        const integration = robotStreamerService.sanitizeIntegration(row, { available_robots: availableRobots });
        if (robotsUnavailable) integration.robots_unavailable = true;
        res.json({ integration, exists: !!row });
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
        const validated = await robotStreamerService.validateConfiguration({ token, robotInput }, { beforeUpstream: authGate(req.user.id) });
        rememberRobots(req.user.id, validated.fields.token, validated.fields.robot_id, validated.availableRobots);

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
        res.status(err.status === 429 ? 429 : 400).json({ error: err.message || 'Failed to validate RobotStreamer settings' });
    }
});

// Log in with RobotStreamer username + password to auto-fetch the token + robots,
// as an easier alternative to pasting the token manually. The password is never stored.
router.post('/integration/login', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;
        // Only a real attempt (both fields present, so loginWithCredentials will call out) counts.
        const attempt = !!String(req.body?.user_name || '').trim() && !!String(req.body?.password || '');
        if (attempt && !rsAuthAllowed(req.user.id)) return res.status(429).json({ error: AUTH_LIMIT_MESSAGE });

        const login = await robotStreamerService.loginWithCredentials(req.body?.user_name, req.body?.password);

        // Persist the fetched token (write-only) so the user never has to paste it. A token other
        // than the stored one was never checked with the slot's robot: clear last_validated_at so
        // the next enabling save asks RobotStreamer about the new pair (the forms resend the
        // unchanged robot, which alone would not count as a change).
        const before = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        await db.upsertRobotStreamerIntegration(req.user.id, {
            token: login.token,
            owner_id: login.user_id || undefined,
            owner_name: login.user_name || undefined,
            last_validated_at: String(before?.token || '') === String(login.token) ? undefined : null,
        }, slotId);

        // If the account has exactly one robot, fully configure + validate it now so
        // the user only has to hit Save (or nothing, if they enable it). The token was just
        // stored, so the robot may look unchanged: revalidate explicitly (this login already
        // counted once against the sign-in bucket) and cache the fresh list.
        let integration = null;
        if (login.robots.length === 1) {
            try {
                const result = await robotStreamerService.upsertIntegration(
                    req.user.id, { robot_input: login.robots[0].robot_id }, slotId, { revalidate: true });
                rememberRobots(req.user.id, result.row?.token, result.row?.robot_id, result.integration?.available_robots);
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

router.put('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;
        // A save counts against the sign-in bucket only when upsertIntegration really asks
        // RobotStreamer (the gate runs right before that call). Metadata saves, including the forms'
        // resent unchanged robot ID, never count and keep the slot's robot list.
        const result = await robotStreamerService.upsertIntegration(req.user.id, req.body || {}, slotId, { beforeUpstream: authGate(req.user.id) });
        if (result.validated) {
            rememberRobots(req.user.id, result.row?.token, result.row?.robot_id, result.integration?.available_robots);
        } else if (result.row?.token && result.row?.robot_id) {
            try {
                result.integration.available_robots = await cachedRobots(req.user.id, result.row.token, result.row.robot_id);
            } catch {
                // Non-fatal, as on GET: the list is unknown, not empty
                result.integration.robots_unavailable = true;
            }
        }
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
        res.status(err.status === 429 ? 429 : 400).json({ error: err.message || 'Failed to save RobotStreamer settings' });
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
        await db.deleteRobotStreamerIntegrationForSlot(req.user.id, slotId);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to remove RobotStreamer settings' });
    }
});

module.exports = router;
