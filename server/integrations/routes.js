const express = require('express');

const crypto = require('crypto');

const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const robotStreamerService = require('./robotstreamer-service');

const router = express.Router();

// Robot lists are cached per person+token+account name+robot for 5 minutes (plan-restream-accounts A2):
// opening the sheet or reloading a slot must not pound robotstreamer.com. The key carries only a hash
// of the token, never the token. Identical cold reads share one upstream call. Only a list RobotStreamer
// confirmed is cached (`robot_list_available: true`; a confirmed empty list counts): a list that could
// not be read is answered as `robot_list_available: false`, never as an empty list, and is not kept.
// What Validate, Save or Login read is authoritative: it supersedes any read still in flight for the
// same key, so a slow GET that finishes later never puts its older answer back, and one that fails
// answers that newer list (a sign-in that found the list unreadable drops the cached one).
const ROBOTS_CACHE_MS = 5 * 60 * 1000;
const ROBOTS_CACHE_MAX = 500;
const ROBOTS_READ_MS = 12000;
const robotsCache = new Map(); // `${userId}:${sha256(token, owner).slice(0,16)}:${robotId}` -> { at, listing }
const robotsInflight = new Map(); // same key -> { promise, superseded }
const robotsKey = (userId, token, ownerName, robotId) => {
    const hash = crypto.createHash('sha256').update(`${token}\n${String(ownerName || '').toLowerCase()}`).digest('hex').slice(0, 16);
    return `${userId}:${hash}:${robotId || ''}`;
};
function storeRobots(key, listing) {
    robotsCache.delete(key); // re-insert so the newest write is the last to be evicted
    robotsCache.set(key, { at: Date.now(), listing });
    while (robotsCache.size > ROBOTS_CACHE_MAX) robotsCache.delete(robotsCache.keys().next().value);
}
/**
 * Note what Validate, Save or Login just read for a token + account + robot. A confirmed list
 * replaces the cached one; a sign-in that could not read the list (`listAvailable === false`) is the
 * newest word too, so the older cached list is dropped rather than answered as current.
 */
function rememberRobots(userId, { token, owner_name: ownerName, robot_id: robotId } = {}, robots, listAvailable) {
    if (!token || typeof listAvailable !== 'boolean') return;
    const confirmed = listAvailable && Array.isArray(robots);
    const key = robotsKey(userId, token, ownerName, robotId);
    const flight = robotsInflight.get(key);
    if (flight) { flight.superseded = true; robotsInflight.delete(key); }
    if (confirmed) storeRobots(key, { robots, robot_list_available: true });
    else robotsCache.delete(key);
}
/** The slot row's robot list ({ robots, robot_list_available }), from the cache or one shared read. */
async function cachedRobots(userId, row) {
    const key = robotsKey(userId, row.token, row.owner_name, row.robot_id);
    const hit = robotsCache.get(key);
    if (hit && Date.now() - hit.at < ROBOTS_CACHE_MS) return hit.listing;
    if (hit) robotsCache.delete(key);
    const joined = robotsInflight.get(key);
    if (joined) return joined.promise;
    const flight = { superseded: false, promise: null };
    flight.promise = (async () => {
        try {
            let listing = null;
            try {
                // Its optional provider work has one deadline, not up to two sequential 15 second waits.
                listing = await robotStreamerService.getAccountRobots(row.token, {
                    user_name: row.owner_name, robotId: row.robot_id, signal: AbortSignal.timeout(ROBOTS_READ_MS),
                });
            } catch {
                listing = null;
            }
            // An answer noted while this read was in flight is newer than anything this read could say:
            // its confirmed list, or (a sign-in that could not read it) unknown. Either way this read keeps nothing.
            if (flight.superseded) {
                const confirmed = robotsCache.get(key);
                if (confirmed) return confirmed.listing;
                throw new Error('RobotStreamer robot list unavailable');
            }
            if (listing?.robot_list_available !== true) throw new Error('RobotStreamer robot list unavailable');
            const kept = { robots: listing.robots, robot_list_available: true };
            storeRobots(key, kept);
            return kept;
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
/** Tests only: forget every sign-in bucket and cached list (a new scenario starts cold). */
router._resetRobotStreamerLimits = () => { authHits.clear(); robotsCache.clear(); robotsInflight.clear(); };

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

        let row = slotId ? await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId) : null;
        let extras;
        if (row?.token && req.query.settings_only !== '1') {
            // Keep the previous combined response for older clients. The list comes from the
            // 5-minute cache (a reload inside the window makes no outbound call); one that could
            // not be read is robot_list_available: false, never a confirmed empty list.
            const robots = await cachedRobots(req.user.id, row).catch(() => null);
            const current = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
            if (current?.token === row.token && current.robot_id === row.robot_id && current.owner_name === row.owner_name) {
                extras = { available_robots: robots?.robots || [], robot_list_available: robots?.robot_list_available ?? false };
            }
            row = current;
        }

        res.set('Cache-Control', 'no-store').json({
            integration: robotStreamerService.sanitizeIntegration(row, extras),
            exists: !!row,
            // "Your page there" in the slot's settings (server/profiles-elsewhere, LIVE_PAGES_ELSEWHERE, off by default).
            page_there: process.env.LIVE_PAGES_ELSEWHERE === '1' && !!row?.token,
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load RobotStreamer settings' });
    }
});

router.post('/integration/validate', requireAuth, async (req, res) => {
    let read;
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        read = robotStreamerService.beginViewerRead(req.user.id, slotId);
        const existing = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        const token = typeof req.body.token === 'string' && req.body.token.trim()
            ? req.body.token.trim()
            : existing?.token;
        const robotInput = robotStreamerService.submittedRobotId(req.body) || existing?.robot_id;
        const robotId = robotStreamerService.normalizeRobotInput(robotInput);
        // Bind the observation to the broadcast and saved robot before the network request.
        const stream = existing?.enabled && token === existing.token && String(robotId) === String(existing.robot_id)
            ? (await liveStreamsForConfig(req.user.id, slotId))[0]
            : null;
        if (stream) read.setStream(stream.id);
        const sampledAt = Date.now();
        const validated = await robotStreamerService.validateConfiguration({ token, robotInput, existing }, { beforeUpstream: authGate(req.user.id) });
        rememberRobots(req.user.id, validated.fields, validated.availableRobots, validated.robotListAvailable);

        const stillLive = stream && read.current() && (await liveStreamsForConfig(req.user.id, slotId))[0]?.id === stream.id;
        const current = stillLive && await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        const sameConfig = current?.enabled && current.token === token && String(current.robot_id) === String(robotId);
        const activeRobot = validated.availableRobots.find(r => String(r.robot_id) === String(robotId));
        if (read.current() && sameConfig && Number.isSafeInteger(activeRobot?.viewers)) {
            robotStreamerService.setRsViewerCount(req.user.id, activeRobot.viewers, slotId, {
                streamId: stream.id, sampledAt, count: validated.measuredViewers, token, robotId,
            });
        }

        res.json({
            integration: robotStreamerService.sanitizeIntegration({
                ...(existing || {}),
                managed_stream_id: slotId,
                enabled: existing?.enabled || 0,
                mirror_chat: existing?.mirror_chat ?? 1,
                token,
                ...validated.fields,
            }, { available_robots: validated.availableRobots, robot_list_available: validated.robotListAvailable }),
        });
    } catch (err) {
        res.status(err.status === 429 ? 429 : 400).json({ error: err.message || 'Failed to validate RobotStreamer settings' });
    } finally { read?.close(); }
});

// Log in with RobotStreamer username + password to auto-fetch the token + robots,
// as an easier alternative to pasting the token manually. The password is never stored.
const pendingLogins = new Map();

router.post('/integration/login', requireAuth, async (req, res) => {
    let key;
    const attempt = {};
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false || res.destroyed) return;
        // Only a real attempt (both fields present, so loginWithCredentials will call out) counts,
        // and one refused here supersedes no sign-in still running for the slot.
        const signsIn = !!String(req.body?.user_name || '').trim() && !!String(req.body?.password || '');
        if (signsIn && !rsAuthAllowed(req.user.id)) return res.status(429).json({ error: AUTH_LIMIT_MESSAGE });
        key = `${req.user.id}:${slotId}`;
        pendingLogins.set(key, attempt);
        const isCurrent = () => !res.destroyed && pendingLogins.get(key) === attempt;

        const login = await robotStreamerService.loginWithCredentials(req.body?.user_name, req.body?.password);
        const existing = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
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
        // The single robot's check belongs to this sign-in, which already counted once against the bucket.
        if ((!sameAccount || !existing?.robot_id) && login.robots.length === 1) {
            try {
                const validated = await robotStreamerService.validateConfiguration({
                    token: login.token, robotInput: login.robots[0].robot_id, login,
                });
                Object.assign(updates, validated.fields);
            } catch (err) {
                console.warn('[RS] Auto-select single robot failed:', err.message);
            }
        }
        if (!isCurrent()) {
            if (!res.destroyed) res.status(409).json({ error: 'A newer RobotStreamer sign-in replaced this one' });
            return;
        }
        const saved = await db.upsertRobotStreamerIntegration(req.user.id, updates, slotId);
        robotStreamerService.clearRsViewerCount(req.user.id, slotId);
        rememberRobots(req.user.id, saved, login.robots, login.robot_list_available);
        if (!sameAccount && existing?.robot_id) {
            for (const stream of await liveStreamsForConfig(req.user.id, slotId)) {
                robotStreamerService.stopForStream(stream.id);
            }
        }
        if (isCurrent()) {
            res.json({
                success: true,
                user_name: login.user_name,
                robot_count: login.robots.length,
                robot_list_available: login.robot_list_available,
                available_robots: login.robots,
                integration: robotStreamerService.sanitizeIntegration(saved, {
                    available_robots: login.robots, robot_list_available: login.robot_list_available,
                }),
            });
        } else if (!res.destroyed) {
            res.status(409).json({ error: 'A newer RobotStreamer sign-in replaced this one' });
        }
    } catch (err) {
        res.status(400).json({ error: err.message || 'RobotStreamer login failed' });
    } finally {
        if (pendingLogins.get(key) === attempt) pendingLogins.delete(key);
    }
});

router.put('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;
        // A save counts against the sign-in bucket only when upsertIntegration really asks
        // RobotStreamer (the gate runs right before that call). Metadata saves, including the forms'
        // resent unchanged robot ID, never count and never wait for the roster (robot_list_available
        // stays null: the pages keep the list they show).
        const result = await robotStreamerService.upsertIntegration(req.user.id, req.body || {}, slotId, { beforeUpstream: authGate(req.user.id) });
        if (result.validated) {
            rememberRobots(req.user.id, result.row, result.integration?.available_robots, result.integration?.robot_list_available);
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
        robotStreamerService.clearStreamViewerCount(stream.id);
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
        robotStreamerService.clearRsViewerCount(req.user.id, slotId);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to remove RobotStreamer settings' });
    }
});

module.exports = router;
