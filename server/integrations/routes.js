const express = require('express');

const crypto = require('crypto');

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
        if (!sendStaleSettings(res, err)) res.status(500).json({ error: 'Failed to load RobotStreamer settings' });
    }
});

router.post('/integration/validate', requireAuth, async (req, res) => {
    let read;
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;
        const userId = req.user.id;
        read = robotStreamerService.beginViewerRead(userId, slotId);
        await withSlotRequest(userId, slotId, 'validate', async (op) => {
            const existing = await op.run(() => db.getRobotStreamerIntegrationBySlot(userId, slotId));
            const token = typeof req.body.token === 'string' && req.body.token.trim()
                ? req.body.token.trim()
                : existing?.token;
            const robotInput = robotStreamerService.submittedRobotId(req.body) || existing?.robot_id;
            const robotId = robotStreamerService.normalizeRobotInput(robotInput);
            // Bind the observation to the broadcast and saved robot before the network request (main's #1669).
            const stream = existing?.enabled && token === existing.token && String(robotId) === String(existing.robot_id)
                ? (await liveStreamsForConfig(userId, slotId))[0]
                : null;
            if (stream) read.setStream(stream.id);
            const sampledAt = Date.now();
            const validated = await robotStreamerService.validateConfiguration({ token, robotInput, existing }, { beforeUpstream: authGate(userId) });
            rememberRobots(userId, validated.fields, validated.availableRobots, validated.robotListAvailable);
            await op.run(async () => {
                const current = await db.getRobotStreamerIntegrationBySlot(userId, slotId);
                op.check();
                expectSameBinding(existing, current);
                // Cache the RS viewer count only for the slot's saved robot, measured inside the same broadcast.
                const stillLive = stream && read.current() && (await liveStreamsForConfig(userId, slotId))[0]?.id === stream.id;
                const sameConfig = current?.enabled && current.token === token && String(current.robot_id) === String(robotId)
                    && String(validated.fields.robot_id) === String(robotId);
                const active = validated.availableRobots.find(r => String(r.robot_id) === String(robotId));
                if (stillLive && read.current() && sameConfig && Number.isSafeInteger(active?.viewers)) {
                    robotStreamerService.setRsViewerCount(userId, active.viewers, slotId, {
                        streamId: stream.id, sampledAt, count: validated.measuredViewers, token, robotId,
                    });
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
        if (!sendStaleSettings(res, err) && !sendRsRetry(res, err)) res.status(err.status === 429 ? 429 : 400).json({ error: err.message || 'Failed to validate RobotStreamer settings' });
    } finally { read?.close(); }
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
        // Only a real attempt (both fields present, so loginWithCredentials will call out) counts,
        // and one refused here supersedes no sign-in still running for the slot.
        const signsIn = !!String(req.body?.user_name || '').trim() && !!String(req.body?.password || '');
        if (signsIn && !rsAuthAllowed(userId)) return res.status(429).json({ error: AUTH_LIMIT_MESSAGE });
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
            // The single robot's check belongs to this sign-in, which already counted once against the bucket.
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
                rememberRobots(userId, row, login.robots, login.robot_list_available);
                const saved = { row, changed, bindingChanged };
                // Main's #1669: a saved sign-in (a new token) drops the old reading; one that changed nothing keeps it.
                if (changed || bindingChanged) robotStreamerService.clearRsViewerCount(userId, slotId);
                if (bindingChanged) await syncActiveStreams(userId, slotId, saved);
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

// ── One login, many slots (plan-restream-accounts A2 part 3) ─────────────
// The sheet lists the RobotStreamer accounts this person already signed in with on another of their
// slots, and one tap copies that sign-in to this slot here on the server: the token never reaches the
// page and nothing is asked of RobotStreamer (the robot list then loads as usual, from the cache).
const rsAccountKey = (row) => (row?.owner_id ? `id:${row.owner_id}`
    : row?.owner_name ? `name:${String(row.owner_name).toLowerCase()}` : '');

router.get('/accounts', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;
        const rows = await db.listRobotStreamerSignInsByUserId(req.user.id);
        const own = rsAccountKey(rows.find(r => r.managed_stream_id === slotId));
        const seen = new Set(own ? [own] : []);
        const accounts = [];
        for (const row of rows) {
            const account = rsAccountKey(row);
            if (!account || seen.has(account) || row.managed_stream_id === slotId) continue;
            seen.add(account);
            accounts.push({
                account, owner_name: row.owner_name || '',
                from_managed_stream_id: row.managed_stream_id, from_slot_title: row.slot_title || '',
            });
        }
        res.set('Cache-Control', 'private, no-store').json({ accounts: accounts.slice(0, 20) });
    } catch {
        res.set('Cache-Control', 'private, no-store').status(500).json({ error: 'Could not load your RobotStreamer accounts' });
    }
});

router.post('/integration/reuse', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;
        const userId = req.user.id;
        const fromId = Number(req.body?.from_managed_stream_id);
        const account = typeof req.body?.account === 'string' ? req.body.account : '';
        if (!Number.isSafeInteger(fromId) || fromId <= 0 || fromId === slotId || !account) {
            return res.status(400).json({ error: 'Choose an account from another of your slots' });
        }
        const ownSlot = async (id) => (await db.getManagedStreamById(id))?.user_id === userId;
        if (!await ownSlot(fromId)) return res.status(403).json({ error: 'Not your stream slot' });
        await withSlotRequest(userId, slotId, 'write', async (op) => {
            const result = await op.run(async () => {
                // Read both again right before the write: either slot may have gone, or the other
                // slot may have signed in to another account since the sheet listed it.
                if (!await ownSlot(slotId) || !await ownSlot(fromId)) {
                    throw Object.assign(new Error('Not your stream slot'), { status: 403 });
                }
                const source = await db.getRobotStreamerIntegrationBySlot(userId, fromId);
                if (!source?.token) throw Object.assign(new Error('That slot is no longer signed in to RobotStreamer'), { status: 404 });
                if (rsAccountKey(source) !== account) {
                    throw Object.assign(new Error('That slot now uses another RobotStreamer account. Reload and try again.'), { status: 409 });
                }
                const current = await db.getRobotStreamerIntegrationBySlot(userId, slotId);
                op.check();
                const sameAccount = robotStreamerService.isSameAccount(current, { user_id: source.owner_id, user_name: source.owner_name });
                const updates = { token: source.token, owner_id: source.owner_id, owner_name: source.owner_name };
                if (!sameAccount) {
                    Object.assign(updates, {
                        robot_id: '', stream_name: '', chat_url: '', control_url: '', rtc_sfu_url: '', last_validated_at: null,
                    });
                }
                const changed = !current || Object.entries(updates).some(([field, value]) => String(current[field] ?? '') !== String(value ?? ''));
                const row = changed ? await db.upsertRobotStreamerIntegration(userId, updates, slotId) : current;
                const bindingChanged = String(current?.robot_id || '') !== String(row?.robot_id || '')
                    || (!sameAccount && !!current?.robot_id);
                const saved = { row, changed, bindingChanged };
                if (changed) robotStreamerService.clearRsViewerCount(userId, slotId);
                if (bindingChanged) await syncActiveStreams(userId, slotId, saved);
                return saved;
            });
            op.check();
            res.set('Cache-Control', 'private, no-store').json({
                success: true, changed: result.changed, binding_changed: result.bindingChanged,
                user_name: result.row.owner_name || '',
                integration: robotStreamerService.sanitizeIntegration(result.row),
            });
        });
    } catch (err) {
        if (sendStaleSettings(res, err)) return;
        res.status([403, 404, 409].includes(err.status) ? err.status : 500)
            .json({ error: err.status ? err.message : 'Could not use that RobotStreamer account' });
    }
});

router.put('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;
        const userId = req.user.id;
        await withSlotRequest(userId, slotId, 'write', async (op) => {
            // A save counts against the sign-in bucket only when upsertIntegration really asks
            // RobotStreamer (the gate runs right before that call). Metadata saves, including the forms'
            // resent unchanged robot ID, never count and never wait for the roster (robot_list_available
            // stays null: the pages keep the list they show).
            const result = await robotStreamerService.upsertIntegration(userId, req.body || {}, slotId, {
                ...op, beforeUpstream: authGate(userId), sync: result => syncActiveStreams(userId, slotId, result),
            });
            if (result.validated) {
                rememberRobots(userId, result.row, result.integration?.available_robots, result.integration?.robot_list_available);
            }
            op.check();
            res.json({ integration: result.integration, changed: result.changed, binding_changed: result.bindingChanged });
        });
    } catch (err) {
        if (!sendStaleSettings(res, err) && !sendRsRetry(res, err)) res.status(err.status === 429 ? 429 : 400).json({ error: err.message || 'Failed to save RobotStreamer settings' });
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
        const userId = req.user.id;
        await withSlotRequest(userId, slotId, 'write', async (op) => {
            await op.run(async () => {
                await db.deleteRobotStreamerIntegrationForSlot(userId, slotId);
                for (const stream of await liveStreamsForConfig(userId, slotId)) {
                    robotStreamerService.stopForStream(stream.id);
                }
                robotStreamerService.clearRsViewerCount(userId, slotId);
            });
            op.check();
            res.json({ ok: true });
        });
    } catch (err) {
        if (!sendStaleSettings(res, err)) res.status(500).json({ error: 'Failed to remove RobotStreamer settings' });
    }
});

module.exports = router;
