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

/** A revision the client says it is acting on (optional); '' when absent. */
function clientRevision(value) {
    return typeof value === 'string' ? value.trim() : '';
}

/** A changed slot is a 409 the client retries after reloading; other errors keep their route's answer. */
function sendSlotChanged(res, err) {
    if (err?.code !== 'RS_SLOT_CHANGED') return false;
    res.status(409).json({ error: err.message, code: 'RS_SLOT_CHANGED' });
    return true;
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
        // Bound to the slot revision (Network#1572 (2)): the robots are only
        // served with the row they were fetched for. If the slot changed while
        // they loaded (removed, reused, relinked, edited), answer for the
        // CURRENT row — no row means no robots — and never mix the two.
        for (let attempt = 0; attempt < 3 && row; attempt++) {
            availableRobots = [];
            if (row.token && row.robot_id) {
                try {
                    availableRobots = await robotStreamerService.cachedRobots(row.token, row.robot_id);
                } catch {
                    // Non-fatal — dropdown just stays empty, user can re-validate
                }
            }
            const again = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
            if (robotStreamerService.slotRevision(again) === robotStreamerService.slotRevision(row)) break;
            row = again;
            availableRobots = [];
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
                accounts.push({ owner_name: r.owner_name || '', managed_stream_id: r.managed_stream_id, robot_count: cached ? cached.length : null, has_token: true, revision: robotStreamerService.slotRevision(r) });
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
        const asked = clientRevision(req.body?.revision);
        if (asked && asked !== robotStreamerService.slotRevision(existing)) throw robotStreamerService.slotChangedError();
        const token = typeof req.body.token === 'string' && req.body.token.trim()
            ? req.body.token.trim()
            : existing?.token;
        const robotInput = req.body.robot_input || req.body.robot_id || existing?.robot_id;
        const validated = await robotStreamerService.validateConfiguration({ token, robotInput });

        // Bound to the slot revision read above (Network#1572 (2)): if the slot
        // changed while validating, its settings in this answer and the count
        // below would describe a binding that is gone — refuse instead.
        const current = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        if (robotStreamerService.slotRevision(current) !== robotStreamerService.slotRevision(existing)) {
            throw robotStreamerService.slotChangedError();
        }

        // Cache RS viewer count for this user's active robot
        const robotId = robotStreamerService.normalizeRobotInput(robotInput);
        const activeRobot = validated.availableRobots.find(r => String(r.robot_id) === String(robotId));
        if (activeRobot) {
            robotStreamerService.setRsViewerCount(req.user.id, activeRobot.viewers, slotId);
        }

        res.json({
            integration: robotStreamerService.sanitizeIntegration({
                ...(current || {}),
                managed_stream_id: slotId,
                enabled: current?.enabled || 0,
                mirror_chat: current?.mirror_chat ?? 1,
                token,
                ...validated.fields,
            }, { available_robots: validated.availableRobots, revision: robotStreamerService.slotRevision(current) }),
        });
    } catch (err) {
        if (sendSlotChanged(res, err)) return;
        res.status(400).json({ error: err.message || 'Failed to validate RobotStreamer settings' });
    }
});

// Log in with RobotStreamer username + password to auto-fetch the token + robots,
// as an easier alternative to pasting the token manually. The password is never stored.
router.post('/integration/login', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        // The slot as it was before signing in: the relink is bound to it.
        const prior = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        const asked = clientRevision(req.body?.revision);
        if (asked && asked !== robotStreamerService.slotRevision(prior)) throw robotStreamerService.slotChangedError();

        const login = await robotStreamerService.loginWithCredentials(req.body?.user_name, req.body?.password);

        // Relinking to a DIFFERENT account replaces the slot's binding: the old
        // account's robot, endpoints and validation are cleared and the slot is
        // disabled until a robot of the new account is chosen and saved, so an
        // enabled slot never streams the old robot under new credentials
        // (Network#1572 (1)). The same account signing in again keeps its robot.
        const sameAccount = !!prior?.token && (prior.token === login.token
            || (!!prior.owner_id && !!login.user_id && String(prior.owner_id) === String(login.user_id)));
        const cutover = !!prior && !sameAccount && !!(prior.robot_id || prior.enabled);
        // Failure-safe: the slot's live streams are known BEFORE any write.
        const streamsToStop = cutover ? await liveStreamsForConfig(req.user.id, slotId) : [];
        const fields = {
            token: login.token,
            owner_id: login.user_id || '',
            owner_name: login.user_name || '',
        };
        if (cutover) {
            Object.assign(fields, {
                enabled: 0, robot_id: '', chat_url: '', control_url: '', rtc_sfu_url: '', stream_name: '', last_validated_at: null,
            });
        }
        // Persist the fetched token (write-only) so the user never has to paste it,
        // bound to the slot as read: a reuse/save/remove that landed meanwhile wins (409).
        const written = await robotStreamerService.writeBoundToSlot(req.user.id, slotId, prior, fields);
        if (prior?.token && prior.token !== login.token) robotStreamerService.invalidateRobotsCache(prior.token);
        for (const stream of streamsToStop) {
            robotStreamerService.stopForStream(stream.id);
        }

        // If the account has exactly one robot, fully configure + validate it now so
        // the user only has to hit Save (or nothing, if they enable it).
        let integration = null;
        if (login.robots.length === 1) {
            try {
                // Bound to the row just written: nothing that landed since is overwritten.
                const result = await robotStreamerService.upsertIntegration(
                    req.user.id, { robot_input: login.robots[0].robot_id, revision: robotStreamerService.slotRevision(written) }, slotId);
                integration = result.integration;
            } catch (err) {
                console.warn('[RS] Auto-select single robot failed:', err.message);
            }
        }
        if (!integration) {
            // The row this sign-in wrote (no further read that could fail after the write).
            integration = robotStreamerService.sanitizeIntegration(written, { available_robots: login.robots });
        }

        res.json({
            success: true,
            user_name: login.user_name,
            robot_count: login.robots.length,
            available_robots: login.robots,
            integration,
        });
    } catch (err) {
        if (sendSlotChanged(res, err)) return;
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
        // Bound to the revisions chosen (Network#1572 (1)): the source account
        // the person picked (from_revision, as listed by GET) and the target
        // slot they were looking at (revision). Either moved on: 409.
        const fromAsked = clientRevision(req.body?.from_revision);
        const targetAsked = clientRevision(req.body?.revision);
        if ((fromAsked && fromAsked !== robotStreamerService.slotRevision(source))
            || (targetAsked && targetAsked !== robotStreamerService.slotRevision(targetRow))) {
            throw robotStreamerService.slotChangedError();
        }
        // Failure-safe cutover (Network#1572 (3)): resolve the target slot's
        // live streams BEFORE any write — a lookup failure aborts with the
        // account untouched instead of stranding the old stream on the old
        // robot after a 500. Only the target slot's streams are touched.
        const streamsToStop = await liveStreamsForConfig(req.user.id, slotId);
        // The reused token replaces the slot's binding: deactivate it and clear
        // the old robot/endpoints/validation until the replacement validates,
        // so an enabled slot never streams under the old account's robot. Both
        // rows are locked inside the transaction and must still be exactly the
        // revisions read above: a source replaced mid-request is never copied,
        // and a target saved meanwhile is not silently overwritten. Absent owner
        // metadata is cleared ('', not undefined) rather than retaining the old account's.
        await db.tx(async () => {
            const fromSlotNow = await db.getManagedStreamById(fromId);
            if (!fromSlotNow || fromSlotNow.user_id !== req.user.id) {
                throw Object.assign(new Error('Not your stream slot'), { status: 403 });
            }
            const src = await robotStreamerService.lockSlot(req.user.id, fromId);
            if (!src?.token) {
                throw Object.assign(new Error('No RobotStreamer account saved on that slot'), { status: 404 });
            }
            if (robotStreamerService.slotRevision(src) !== robotStreamerService.slotRevision(source)) {
                throw robotStreamerService.slotChangedError();
            }
            const target = await robotStreamerService.lockSlot(req.user.id, slotId);
            if (robotStreamerService.slotRevision(target) !== robotStreamerService.slotRevision(targetRow)) {
                throw robotStreamerService.slotChangedError();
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
        if (err.status) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
        console.warn('[RS] Reuse failed:', err.message);
        res.status(500).json({ error: 'Failed to reuse RobotStreamer account' });
    }
});

router.put('/integration', requireAuth, async (req, res) => {
    try {
        const slotId = await requireSlotId(req, res);
        if (slotId === false) return;

        // Failure-safe cutover (Network#1572 (3)): the slot's live streams are
        // resolved BEFORE the save writes, so a lookup failure answers an
        // error with nothing changed — never a failure after the binding moved.
        const affected = await liveStreamsForConfig(req.user.id, slotId);
        const result = await robotStreamerService.upsertIntegration(req.user.id, req.body || {}, slotId);
        const before = result.previous;
        const after = result.row;
        const rebound = !before || before.token !== after?.token || String(before.robot_id || '') !== String(after?.robot_id || '');

        // Cut over the affected slot's streams only, all to the saved binding:
        // disabled stops video and chat; a new token or robot stops what still
        // runs on the old one before starting the new; mirror off stops chat.
        for (const stream of affected) {
            if (!after?.enabled || rebound) robotStreamerService.stopForStream(stream.id);
            else if (after.mirror_chat === 0) robotStreamerService.stopChatBridge(stream.id);
            if (!after?.enabled) continue;
            // startForStream handles both the native video publish and
            // (when mirror_chat is on) the chat bridge, from one binding.
            robotStreamerService.startForStream(stream, { rebind: true }).catch((err) => {
                console.warn(`[RS] Failed to start RS integration for stream ${stream.id}:`, err.message);
            });
        }

        res.json({ integration: result.integration });
    } catch (err) {
        if (sendSlotChanged(res, err)) return;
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

        // Streams first (a lookup failure removes nothing), then the row, then
        // stop: a start that checked the slot before the delete is stopped too.
        const affected = await liveStreamsForConfig(req.user.id, slotId);
        const removed = await db.getRobotStreamerIntegrationBySlot(req.user.id, slotId);
        await db.deleteRobotStreamerIntegrationForSlot(req.user.id, slotId);
        if (removed?.token) robotStreamerService.invalidateRobotsCache(removed.token);
        for (const stream of affected) {
            robotStreamerService.stopForStream(stream.id);
        }
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to remove RobotStreamer settings' });
    }
});

module.exports = router;
