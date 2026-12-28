const { logRelay } = require('../chat/relay-log');
const https = require('https');
const crypto = require('crypto');
const WebSocket = require('ws');

const db = require('../db/database');
const { viewerCount, isCurrent, latestMeasurement } = require('../streaming/viewer-measurement');
const chatReads = require('../chat/chat-reads');
const viewerCredentialKey = crypto.randomBytes(32);
const viewerCredential = (token) => typeof token === 'string' && token
    ? crypto.createHmac('sha256', viewerCredentialKey).update(token).digest('hex') : null;
const viewerSlot = (userId, slotId) => `${userId}:${slotId || 0}`;
const sameRobot = (row, token, robotId) => !!row && row.token === token && String(row.robot_id) === String(robotId);
const delivery = require('../chat/chat-delivery');
const { authenticateWs, wsTokenAllows } = require('../auth/auth');

const RS_OUTBOUND_WINDOW_MS = 60 * 1000;
const RS_OUTBOUND_MAX = 30;
const RS_CAPACITY_CODE = 'robotstreamer.capacity';
const rsOutboundHits = [];
function rsCapacityError(now) {
    const err = new Error('RobotStreamer is busy — too many outbound calls. Try again shortly.');
    err.code = RS_CAPACITY_CODE;
    err.retryAfter = Math.max(1, Math.ceil((rsOutboundHits[0] + RS_OUTBOUND_WINDOW_MS - now) / 1000));
    return err;
}
function knownViewerCount(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
    const count = Number(value);
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
}
function rsOutboundAllowed(now = Date.now()) {
    while (rsOutboundHits.length && now - rsOutboundHits[0] >= RS_OUTBOUND_WINDOW_MS) rsOutboundHits.shift();
    if (rsOutboundHits.length >= RS_OUTBOUND_MAX) return false;
    rsOutboundHits.push(now);
    return true;
}

const API_HOST = 'api.robotstreamer.com';
const API_PORT = 443;
const RS_ORIGIN = 'https://robotstreamer.com';

/** What follows a mirrored RobotStreamer line once it has an id: AI viewers hear it, PowerChat's overlay shows it. */
async function rsFollowUps(stream, username, rawUsername, message, avatar, id, which = 'all') {
    if (which !== 'powerchat') {
        try {
            require('./ai-chatbot-service').onRealChatMessage(stream.id, {
                username, message, userId: null, anonId: null,
                platform: 'rs', relayUsername: username, isStreamer: false, isMod: false, msgId: id,
            });
        } catch { /* non-critical */ }
    }
    if (which === 'ai') return;
    // ...and into the streamer's PowerChat overlay (relayed chat was never forwarded).
    try {
        const pc = require('./powerchat-platform');
        if (stream.user_id && await pc.slotRelayEnabled(stream.id)) {
            await pc.forwardChat(stream.user_id, {
                chatterName: username,
                externalChatterId: `rs:${username}`,
                message,
                messageId: pc.chatMessageId(id),
                avatarUrl: avatar || undefined,
                // Placeholder letter from the REAL name — "[RS] name"
                // would otherwise render "[" for every RS chatter.
                avatarFallback: [...String(rawUsername || '')][0] || undefined,
            });
        }
    } catch { /* non-critical */ }
}

function safeJsonParse(value, fallback = null) {
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function normalizeBoolean(value, fallback = false) {
    if (value === undefined) return fallback;
    return value === true || value === 1 || value === '1' || value === 'true';
}

// Minimum interval between RS Publish connections for the same stream (prevents rapid reconnect loops)
const RS_PUBLISH_MIN_INTERVAL_MS = 5000;
// Upstream WebSocket keepalive interval — prevents NAT/firewall idle timeout on the SFU connection
const RS_UPSTREAM_PING_INTERVAL_MS = 25000;
// Skip refreshIntegration() if last validation was within this window (avoids 870KB API call on every reconnect)
const RS_REFRESH_CACHE_MS = 5 * 60 * 1000;

function acceptedRobotPage(page) {
    return page != null && typeof page === 'object'
        && (!Object.hasOwn(page, 'status') || page.status === true || page.status === 'ok');
}

function rosterReadable(page) {
    return acceptedRobotPage(page) && Array.isArray(page.robots)
        && page.robots.every(owner => Array.isArray(owner?.robots)
            && owner.robots.every(robot => /^[1-9]\d{0,11}$/.test(String(robot?.robot_id ?? ''))));
}

function sameSavedBinding(a, b) {
    return a && b && a.id === b.id && a.token === b.token && a.robot_id === b.robot_id
        && a.enabled === b.enabled && a.mirror_chat === b.mirror_chat;
}

class RobotStreamerService {
    constructor() {
        this.chatBridges = new Map();
        /** streamId -> in-flight startForStream promise (see startForStream). */
        this._startingStreams = new Map();
        /** @type {Map<number, { ws: WebSocket, upstream: WebSocket|null, connectedAt: number }>} streamId → active publish session */
        this._activePublish = new Map();
        /** @type {Map<string, { count: number, fetchedAt: number }>} `userId:slotId` → cached RS viewer count */
        this._rsViewerCounts = new Map();
        this._rsViewerReads = new Map();
        this._nextRsViewerBridge = null;
        this._lastRsViewerBridge = null;
        this.publishProxy = new WebSocket.Server({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });
        this.publishProxy.on('connection', (ws, req, ctx) => this._handlePublishConnection(ws, req, ctx));
        // A restore drill (LIVE_DRILL) polls nothing: it has no bridges and makes no outbound calls.
        if (!require('../drill').enabled) this._startRsViewerPolling();
    }

    /** Extract a robot's live viewer count from a robot_page_load response. */
    _extractRobotViewers(pageData, robotId) {
        if (!rosterReadable(pageData)) return null;
        for (const owner of Array.isArray(pageData?.robots) ? pageData.robots : []) {
            for (const r of Array.isArray(owner?.robots) ? owner.robots : []) {
                if (r && String(r.robot_id) === String(robotId)) return knownViewerCount(r.viewers);
            }
        }
        return null;
    }

    /**
     * Poll RobotStreamer's live viewer count for every active chat-mirror bridge and cache
     * it per-slot. robot_page_load is the only endpoint that returns the count (RS's own
     * client polls it on a 30–60s cadence), so we mirror that here.
     */
    _startRsViewerPolling() {
        if (this._rsViewerPollTimer) return;
        // Single-flight: bridges are polled one after another with a 15s timeout each, so three slow
        // ones outlasted the 45s period and runs stacked up.
        this._rsViewerPollTimer = require('../utils/jobs').every('rs-viewer-counts', 45000,
            () => this._pollRsViewers(), { jitterMs: 5000 });
    }

    async _pollRsViewers() {
        const bridges = [...this.chatBridges.entries()].filter(([, b]) => !b.stopped && b.token && b.robotId);
        if (!bridges.length) { this._nextRsViewerBridge = this._lastRsViewerBridge = null; return; }
        const next = bridges.findIndex(([id]) => id === this._nextRsViewerBridge);
        const last = bridges.findIndex(([id]) => id === this._lastRsViewerBridge);
        const start = next >= 0 ? next : (last + 1) % bridges.length;
        for (let n = 0; n < bridges.length; n++) {
            const i = (start + n) % bridges.length;
            const [streamId, bridge] = bridges[i];
            this._nextRsViewerBridge = bridges[(i + 1) % bridges.length][0];
            if (bridge.stopped || this.chatBridges.get(streamId) !== bridge) continue;
            // Main's #1669: a reading counts only for the bridge's saved robot, checked before and after the call.
            const slot = bridge.managedStreamId || null;
            const read = this.beginViewerRead(bridge.userId, slot, streamId);
            const ownsReading = () => read.current() && this.chatBridges.get(streamId) === bridge && !bridge.stopped;
            const config = () => this.getIntegrationForStream({ id: streamId, user_id: bridge.userId, managed_stream_id: slot });
            let attempted = false;
            try {
                const before = await config();
                if (!ownsReading() || !before?.enabled || !sameRobot(before, bridge.token, bridge.robotId)) continue;
                const sampledAt = Date.now();
                attempted = true;
                const pageData = await this.robotPageLoad(bridge.token, bridge.robotId);
                this._lastRsViewerBridge = streamId;
                // A refused or unreadable page is not a reading: the last fresh sample stays.
                if (!rosterReadable(pageData)) continue;
                const after = await config();
                if (!ownsReading() || !after?.enabled || !sameRobot(after, bridge.token, bridge.robotId)) continue;
                const viewers = this._extractRobotViewers(pageData, bridge.robotId);
                this.setRsViewerCount(bridge.userId, viewers, slot,
                    { streamId, sampledAt, count: viewers, token: bridge.token, robotId: bridge.robotId });
            } catch (err) {
                // Resume at the first bridge that didn't get an outbound attempt, even across several full ticks.
                if (err.code === RS_CAPACITY_CODE) { this._nextRsViewerBridge = streamId; return; }
                if (attempted) this._lastRsViewerBridge = streamId;
                // A failed attempt uses capacity but does not erase a still-fresh verified sample.
            } finally { read.close(); }
        }
    }

    /**
     * Sync a OpenVibe.Live stream title to the RobotStreamer robot's name. Best-effort and
     * non-blocking: fetches the account's current settings, changes only the target robot's
     * robot_name, and echoes everything else back to /v2/set_user_settings (RS's save takes
     * the whole account payload + robots-as-objects; omitting a robot would delete it).
     */
    async syncRobotName(integration, newTitle) {
        try {
            const token = integration?.token;
            const robotId = integration?.robot_id;
            // owner_name may be blank if the integration was set up by pasting a token —
            // fall back to the user_name embedded in the JWT.
            const userName = integration?.owner_name || this.decodeToken(token)?.user_name;
            const title = String(newTitle || '').trim();
            if (!token || !robotId || !userName || !title) return false;

            const settings = await this._rsApiPost('/v1/get_user_settings', { user_name: userName, token });
            if (!settings || (settings.status && settings.status !== 'ok' && settings.status !== true)) return false;

            const robots = (settings.robots || [])
                .map(r => (typeof r === 'string' ? safeJsonParse(r, null) : r))
                .filter(Boolean);
            if (!robots.some(r => String(r.robot_id) === String(robotId))) return false;   // robot not on this account

            const sendRobots = robots.map(r => ({
                robot_id: r.robot_id,
                robot_name: String(r.robot_id) === String(robotId) ? title : r.robot_name,
                robot_desc: r.robot_desc || '',
                tts_price: r.tts_price != null ? r.tts_price : '0',
                pip_camera_id: r.pip_camera_id || '',
                control_filter: r.control_filter || 'all',
                control_enabled: r.control_enabled != null ? r.control_enabled : 'true',
                panels: (typeof r.panels === 'string' ? safeJsonParse(r.panels, r.panels) : r.panels) || [],
                robot_delete: false,
            }));

            // Build the EXACT body /v2/set_user_settings expects. get_user_settings uses
            // DIFFERENT field names for some values (chat_filter_type → filter_type_chat,
            // chat_filter_enabled → filter_enable), so spreading it verbatim breaks the save.
            const body = {
                user_name: userName,
                token,
                email: settings.email || '',
                avatar: settings.avatar || '',
                over18: !!settings.over18,
                nsfw_broadcaster: !!settings.nsfw_broadcaster,
                stream_key: settings.stream_key || '',
                filter_type_chat: settings.chat_filter_type || 'all',
                filter_enable: !!settings.chat_filter_enabled,
                chat_ip_throttling: !!settings.chat_ip_throttling,
                record_streams: settings.record_streams !== false,
                clip_streams: settings.clip_streams !== false,
                chat_filter_words: Array.isArray(settings.chat_filter_words) ? settings.chat_filter_words : [''],
                chat_limit: String(settings.chat_limit || '500'),
                subscription_icon: settings.subscription_icon || '',
                viewer_tags_enabled: settings.viewer_tags_enabled !== false,
                robots: sendRobots,
            };

            const res = await this._rsApiPost('/v2/set_user_settings', body);
            // RS returns status:true on save even when a non-blocking field warning (e.g. an
            // empty stream_key) is present in the error array. A title error would name field
            // "robot_name". Treat status:true as success unless the error array flags robots.
            const errs = Array.isArray(res?.error) ? res.error : [];
            const robotErr = errs.some(e => /robot|name/i.test(e?.field || '') || /robot|name/i.test(e?.error || ''));
            const ok = !!res && (res.status === true || res.status === 'ok') && !robotErr;
            if (!ok) console.warn('[RS] Title sync not confirmed:', JSON.stringify(res?.error || res?.status_readable || res || ''));
            return ok;
        } catch (err) {
            console.warn('[RS] Title sync failed:', err.message);
            return false;
        }
    }

    // A saved change invalidates reads already awaiting a provider, even if the same robot
    // is saved again before an earlier read returns.
    beginViewerRead(userId, slotId, streamId = null) {
        const key = viewerSlot(userId, slotId);
        let pending = this._rsViewerReads.get(key);
        if (!pending) this._rsViewerReads.set(key, pending = new Set());
        const read = { streamId };
        pending.add(read);
        return {
            setStream: (id) => { read.streamId = id; },
            current: () => this._rsViewerReads.get(key) === pending && pending.has(read),
            close: () => {
                pending.delete(read);
                if (!pending.size && this._rsViewerReads.get(key) === pending) this._rsViewerReads.delete(key);
            },
        };
    }

    /**
     * Cache a RobotStreamer viewer count for a user's stream slot.
     * Called from the validate endpoint when the broadcaster polls. Keyed per slot so
     * a channel's two RS robots (one per slot) don't share a single count.
     */
    setRsViewerCount(userId, count, managedStreamId = null, sample) {
        const key = `${userId}:${managedStreamId || 0}`;
        const cached = this._rsViewerCounts.get(key);
        // Older completions must not change the displayed number independently of its evidence.
        if (sample && latestMeasurement(cached?.measurement, sample) !== sample) return;
        if (!sample && cached?.measurement && Date.now() - cached.measurement.sampledAt <= 120000) return;
        const measurement = sample && {
            streamId: sample.streamId, sampledAt: sample.sampledAt, count: sample.count,
            robotId: sample.robotId, credential: viewerCredential(sample.token),
        };
        // No number from RobotStreamer (the robot not on its page) is unknown, never 0; the reading still
        // orders later completions. A checked zero stays 0.
        const known = count == null ? null : Number(count) || 0;
        this._rsViewerCounts.set(key, { count: known, fetchedAt: Date.now(), measurement });
    }

    async readRsViewerCount(stream) {
        const key = viewerSlot(stream.user_id, stream.managed_stream_id);
        const cached = this._rsViewerCounts.get(key);
        const count = this.getRsViewerCount(stream.user_id, stream.managed_stream_id);
        if (!cached?.measurement) return { count, complete: false };
        const current = await this.getIntegrationForStream(stream);
        const entry = this._rsViewerCounts.get(key);
        const measurement = entry?.measurement;
        const matches = !!current?.enabled && !!measurement?.credential && measurement.robotId != null
            && viewerCredential(current.token) === measurement.credential
            && String(current.robot_id) === String(measurement.robotId);
        if (!matches || Date.now() - entry.fetchedAt > 120000) return { count: null, complete: false };
        // A newer reading may have arrived during the config read. Return its number and proof together.
        return { count: entry.count, complete: entry.count != null && isCurrent(measurement, stream, 120000) && viewerCount(measurement.count) === entry.count };
    }

    async hasRsViewerMeasurement(stream) {
        return (await this.readRsViewerCount(stream)).complete;
    }

    clearRsViewerCount(userId, managedStreamId) {
        const key = viewerSlot(userId, managedStreamId);
        this._rsViewerCounts.delete(key);
        this._rsViewerReads.delete(key);
    }

    clearStreamViewerCount(streamId) {
        for (const [key, entry] of this._rsViewerCounts) {
            if (Number(entry.measurement?.streamId) === Number(streamId)) this._rsViewerCounts.delete(key);
        }
        for (const [key, pending] of this._rsViewerReads) {
            for (const read of pending) if (Number(read.streamId) === Number(streamId)) pending.delete(read);
            if (!pending.size) this._rsViewerReads.delete(key);
        }
    }

    /** A checked zero is a count; a slot with no current reading is unknown. */
    getRsViewerCount(userId, managedStreamId = null) {
        if (!this.hasRsViewerCount(userId, managedStreamId)) return null;
        return this._rsViewerCounts.get(`${userId}:${managedStreamId || 0}`).count;
    }

    /**
     * Whether RobotStreamer answered this slot's count in the last 120 s. Without one, getRsViewerCount is null:
     * unknown, not nobody watching there (W3-USAGE-02 review: viewer-totals called such a total complete).
     */
    hasRsViewerCount(userId, managedStreamId = null) {
        const cached = this._rsViewerCounts.get(`${userId}:${managedStreamId || 0}`);
        if (!cached) return false;
        if (Date.now() - cached.fetchedAt > 120000) {
            this._rsViewerCounts.delete(viewerSlot(userId, managedStreamId));
            return false;
        }
        return true;
    }

    sanitizeIntegration(row, extras = {}) {
        if (!row) {
            return {
                enabled: false,
                mirror_chat: true,
                has_token: false,
                robot_id: '',
                owner_id: '',
                chat_url: '',
                control_url: '',
                rtc_sfu_url: '',
                stream_name: '',
                owner_name: '',
                last_validated_at: null,
                managed_stream_id: null,
                available_robots: [],
                // Whether the server relays the video (a property of this server, not of a row):
                // the broadcast page needs it even before a slot has a RobotStreamer row.
                passthrough: this._passthroughEnabledFor(null),
            };
        }

        return {
            enabled: !!row.enabled,
            mirror_chat: row.mirror_chat !== 0,
            has_token: !!row.token,
            managed_stream_id: row.managed_stream_id || null,
            robot_id: row.robot_id || '',
            owner_id: row.owner_id || '',
            chat_url: row.chat_url || '',
            control_url: row.control_url || '',
            rtc_sfu_url: row.rtc_sfu_url || '',
            stream_name: row.stream_name || '',
            owner_name: row.owner_name || '',
            last_validated_at: row.last_validated_at || null,
            available_robots: extras.available_robots || [],
            robot_list_available: extras.robot_list_available ?? null,
            passthrough: this._passthroughEnabledFor(row),
        };
    }

    /**
     * Is the RAW passthrough relay active for this integration's robot?
     * Passthrough is now the ONLY restream method and is on by default whenever the relay
     * is available; RS_PASSTHROUGH=0 is an emergency kill-switch only.
     */
    _passthroughEnabledFor(integration) {
        try {
            const cfg = require('../config').robotstreamer || {};
            if (cfg.passthrough === false) return false;   // explicit kill-switch
            return require('./rs-passthrough-relay').available();
        } catch { return false; }
    }

    /**
     * The integration for a stream: its slot's row, or null (no slot, or no row on the slot).
     * There is no account-level fallback; see db.getRobotStreamerIntegrationForStream.
     */
    async getIntegrationForStream(stream) {
        if (!stream?.user_id) return null;
        return await db.getRobotStreamerIntegrationForStream(stream.user_id, stream.managed_stream_id || null);
    }

    normalizeRobotInput(input) {
        if (typeof input !== 'string' && !Number.isSafeInteger(input)) return '';
        const raw = String(input).trim();
        if (/^\d{1,12}$/.test(raw) && Number(raw) > 0) return raw;
        let pathname = raw.split(/[?#]/, 1)[0];
        if (/^https?:\/\//i.test(raw)) {
            try {
                const url = new URL(raw);
                if (url.username || url.password) return '';
                pathname = url.pathname;
            } catch { return ''; }
        }
        // Only the complete /robot/<id> segment is an ID. The URL itself is
        // never fetched; validateConfiguration still verifies ownership with RS.
        const route = /^\/?robot\/(\d{1,12})\/?$/i.exec(pathname);
        return route && Number(route[1]) > 0 ? route[1] : '';
    }

    submittedRobotId(payload) {
        let target = '';
        for (const input of [payload.robot_input, payload.robot_id]) {
            if (input == null || (typeof input === 'string' && !input.trim())) continue;
            const id = this.normalizeRobotInput(input);
            if (!id || (target && id !== target)) throw new Error('Enter a valid RobotStreamer robot ID or stream URL.');
            target = id;
        }
        return target;
    }

    decodeToken(token) {
        const parts = String(token || '').split('.');
        if (parts.length < 2) return null;
        try {
            const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
            const padded = normalized + '='.repeat((4 - (normalized.length % 4 || 4)) % 4);
            return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
        } catch {
            return null;
        }
    }

    parseEndpoints(pageData) {
        const endpoints = {};
        if (pageData?.chat_service) {
            endpoints.chat_url = `wss://${pageData.chat_service.host}:${pageData.chat_service.port}/`;
        } else if (pageData?.chat_ssl) {
            endpoints.chat_url = `wss://${pageData.chat_ssl.host}:${pageData.chat_ssl.port}/`;
        }
        if (pageData?.control_service) {
            endpoints.control_url = `wss://${pageData.control_service.host}:${pageData.control_service.port}/echo`;
        }
        if (pageData?.rtc_sfu) {
            endpoints.rtc_sfu_url = `wss://${pageData.rtc_sfu.host}:${pageData.rtc_sfu.port}/`;
        }
        return endpoints;
    }

    async robotPageLoad(token, robotId, { signal, userAgent } = {}) {
        // Global outbound cap (plan-restream-accounts §4): robot_page_load calls across every
        // person share one bucket, so a busy hour cannot pound robotstreamer.com.
        const now = Date.now();
        if (!rsOutboundAllowed(now)) throw rsCapacityError(now);
        const body = JSON.stringify({
            token,
            robot_id: robotId,
            referrer: `${RS_ORIGIN}/robot/${robotId}`,
        });

        return new Promise((resolve, reject) => {
            const req = https.request({
                hostname: API_HOST,
                port: API_PORT,
                path: '/v1/robot_page_load',
                method: 'POST',
                signal,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'Origin': RS_ORIGIN,
                    'Referer': `${RS_ORIGIN}/`,
                    ...(userAgent ? { 'User-Agent': userAgent } : {}),
                },
                timeout: 15000,
            }, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    if (res.statusCode && res.statusCode >= 400) {
                        return reject(new Error(`RobotStreamer API returned ${res.statusCode}`));
                    }
                    try {
                        resolve(JSON.parse(data));
                    } catch (err) {
                        reject(new Error(`RobotStreamer API parse error: ${err.message}`));
                    }
                });
            });

            req.on('error', reject);
            req.on('timeout', () => {
                req.destroy(new Error('RobotStreamer API timed out'));
            });
            req.write(body);
            req.end();
        });
    }

    /**
     * Minimal JSON POST to the RobotStreamer API. RobotStreamer's auth model passes
     * the token inside the JSON body (no Authorization header), so this is reused by
     * login/get_user_settings the same way robotPageLoad works.
     */
    async _rsApiPost(apiPath, payload, { signal } = {}) {
        const body = JSON.stringify(payload);
        return new Promise((resolve, reject) => {
            const req = https.request({
                hostname: API_HOST,
                port: API_PORT,
                path: apiPath,
                method: 'POST',
                signal,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'Origin': RS_ORIGIN,
                    'Referer': `${RS_ORIGIN}/`,
                },
                timeout: 15000,
            }, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    if (res.statusCode && res.statusCode >= 400) {
                        return reject(new Error(`RobotStreamer API returned ${res.statusCode}`));
                    }
                    try { resolve(JSON.parse(data)); }
                    catch (err) { reject(new Error(`RobotStreamer API parse error: ${err.message}`)); }
                });
            });
            req.on('error', reject);
            req.on('timeout', () => req.destroy(new Error('RobotStreamer API timed out')));
            req.write(body);
            req.end();
        });
    }

    /**
     * Log in to RobotStreamer with username + password and return the account token
     * plus the user's robots. The password is used ONLY for this request and is never
     * stored. (Each robot's OBS RTMP key is `<robot_id>?key=<stream_key>`.)
     */
    async loginWithCredentials(userName, password) {
        const name = String(userName || '').trim();
        const pass = String(password || '');
        if (!name || !pass) throw new Error('RobotStreamer username and password are required');

        const login = await this._rsApiPost('/v1/login', { user_name: name, password: pass });
        if (!login || login.status !== 'ok' || !login.token) {
            throw new Error('RobotStreamer login failed — check your username and password (RobotStreamer requires a verified email).');
        }
        const token = String(login.token);
        const resolvedName = login.user_name || name;

        const account = { user_name: resolvedName, user_id: String(login.user_id ?? '') };
        return { token, ...account, ...await this.getAccountRobots(token, account) };
    }

    async getAccountRobots(token, { user_name, robotId, pageData, signal } = {}) {
        let settings;
        try {
            // The visible robot owner is only the username hint for the authenticated settings
            // request. It does not show that a pasted token belongs to that account.
            if (!user_name && robotId) pageData ??= await this.robotPageLoad(token, robotId, { signal });
            const userName = String(user_name || pageData?.title_data?.owner_name || '').trim();
            if (userName) {
                settings = await this._rsApiPost('/v1/get_user_settings', { user_name: userName, token }, { signal });
            }
        } catch (err) {
            console.warn('[RobotStreamer] get_user_settings failed:', err.message);
        }
        const rawRobots = settings && (settings.status == null || settings.status === 'ok' || settings.status === true)
            && (!settings.error || (Array.isArray(settings.error) && !settings.error.length))
            && Array.isArray(settings.robots) ? settings.robots : null;
        const robots = new Map();
        let targetRobot;
        for (let i = 0; i < (rawRobots?.length || 0); i++) {
            // The picker is capped; manual entry can still select any verified account robot.
            if (i >= 100 && (!robotId || targetRobot)) break;
            const raw = rawRobots[i];
            const robot = typeof raw === 'string' ? safeJsonParse(raw, null) : raw;
            const id = String(robot?.robot_id ?? '').trim();
            if (!/^\d+$/.test(id) || (i >= 100 && id !== robotId)) continue;
            const candidate = { robot_id: id, robot_name: robot.robot_name || `Robot ${id}`,
                video_type: robot.video_type || '', status: 'unknown', viewers: null };
            if (id === robotId) targetRobot = candidate;
            if (i < 100) robots.set(id, candidate);
        }
        if (robots.size || targetRobot) {
            try {
                const firstRobotId = robots.keys().next().value || targetRobot?.robot_id;
                const page = pageData ?? await this.robotPageLoad(token, firstRobotId, { signal });
                for (const owner of Array.isArray(page?.robots) ? page.robots.slice(0, 1000) : []) {
                    for (const listed of Array.isArray(owner?.robots) ? owner.robots.slice(0, 100) : []) {
                        const id = String(listed?.robot_id ?? '');
                        const robot = robots.get(id) || (id === robotId ? targetRobot : null);
                        if (!robot) continue;
                        const status = String(listed.status || '').toLowerCase();
                        if (status !== 'online' && status !== 'offline') continue;
                        robot.status = status;
                        if (Number.isSafeInteger(listed.viewers) && listed.viewers >= 0) robot.viewers = listed.viewers;
                    }
                }
            } catch (err) {
                console.warn('[RobotStreamer] robot availability lookup failed:', err.message);
            }
        }
        return {
            robot_list_available: !!rawRobots && (rawRobots.length === 0 || robots.size > 0 || !!targetRobot),
            robots: [...robots.values()],
            targetRobot,
        };
    }

    isSameAccount(row, account) {
        if (row?.owner_id && account.user_id) return String(row.owner_id) === String(account.user_id);
        return !!row?.owner_name && !!account.user_name &&
            row.owner_name.toLowerCase() === account.user_name.toLowerCase();
    }

    /**
     * Check a token + robot against robotstreamer.com. `opts.beforeUpstream()` runs only when the
     * outbound calls are about to happen (after the input checks), so a caller can bound real sign-in
     * attempts there; it throws to refuse. A refusal payload from RobotStreamer (`{ error }`, or no
     * object at all) is a failed validation, never an empty success.
     */
    async validateConfiguration({ token, robotInput, existing, login }, opts = {}) {
        const resolvedToken = String(token || '').trim();
        const robotId = this.normalizeRobotInput(robotInput);
        if (!resolvedToken) throw new Error('RobotStreamer token is required');
        if (!robotId) throw new Error('RobotStreamer robot ID or stream URL is required');

        if (typeof opts.beforeUpstream === 'function') opts.beforeUpstream();
        const pageData = await this.robotPageLoad(resolvedToken, robotId);
        if (!pageData || typeof pageData !== 'object' || pageData.error) {
            throw new Error('RobotStreamer refused this token and robot — check them and try again');
        }
        const titleData = pageData?.title_data || {};
        const savedToken = existing?.token === resolvedToken;
        // A signed-in account comes from the provider's verified login. For a pasted
        // cookie (opaque or JWT), only its authenticated settings can prove membership.
        const userName = login?.user_name || titleData.owner_name || (savedToken ? existing.owner_name : '');
        const listing = login || await this.getAccountRobots(resolvedToken, { user_name: userName, robotId, pageData });
        const listed = listing.targetRobot || listing.robots.find(robot => robot.robot_id === robotId);
        const fitsLogin = !login || (!titleData.owner_id && !titleData.owner_name) || this.isSameAccount(titleData, login);
        const goodPage = pageData && (pageData.status == null || pageData.status === 'ok' || pageData.status === true);
        if (!goodPage || !fitsLogin || !listing.robot_list_available || !listed) {
            throw new Error(listing.robot_list_available
                ? 'Choose a robot that belongs to this RobotStreamer account'
                : 'RobotStreamer could not verify the account’s robot list. Try again.');
        }

        const endpoints = this.parseEndpoints(pageData);
        return {
            fields: {
                token: resolvedToken,
                robot_id: robotId,
                owner_id: String(login?.user_id || titleData.owner_id || '').trim(),
                stream_name: titleData.robot_name || listed?.robot_name || '',
                owner_name: userName || '',
                chat_url: endpoints.chat_url || '',
                control_url: endpoints.control_url || '',
                rtc_sfu_url: endpoints.rtc_sfu_url || '',
                last_validated_at: new Date().toISOString(),
            },
            availableRobots: listing.robots.includes(listed) ? listing.robots : [...listing.robots.slice(0, 99), listed],
            robotListAvailable: listing.robot_list_available,
            // The selected robot's count as this page read reported it, kept with the reading as its proof.
            measuredViewers: this._extractRobotViewers(pageData, robotId),
        };
    }

    /**
     * Save a slot's settings. RobotStreamer is asked again only when something it must check
     * changed: a submitted token, a different robot, or enabling a slot that is not configured yet.
     * Both settings forms resend the slot's current robot ID with every save, so an unchanged
     * robot is a metadata save (enabled / mirror_chat), not a validation. (A sign-in to another
     * account clears the slot's robot, so its next enabling save is a check.)
     * `opts.beforeUpstream` is passed to validateConfiguration. `validated` says whether the
     * check ran: `integration.available_robots` is only meaningful when it did.
     * `opts.run` wraps the slot reads and the write (the route's per-slot queue), `opts.check`
     * runs right before the write (it throws to refuse), and `opts.sync(result)` runs after it.
     */
    async upsertIntegration(userId, payload = {}, managedStreamId = null, { run = work => work(), check = () => {}, sync = () => {}, beforeUpstream } = {}) {
        const slotId = managedStreamId || null;
        if (!slotId) throw new Error('Choose a stream slot: RobotStreamer is set up per stream slot');
        const providedRobot = this.submittedRobotId(payload);
        const existing = await run(() => db.getRobotStreamerIntegrationBySlot(userId, slotId));
        const updates = {
            enabled: normalizeBoolean(payload.enabled, existing ? !!existing.enabled : false) ? 1 : 0,
            mirror_chat: normalizeBoolean(payload.mirror_chat, existing ? existing.mirror_chat !== 0 : true) ? 1 : 0,
        };

        const providedToken = typeof payload.token === 'string' ? payload.token.trim() : '';
        // Broadcaster and older clients echo the saved target when changing only preferences.
        // Do not make those writes wait for the roster; a submitted token or new target still must validate.
        const needsValidation = !!providedToken
            || (!!providedRobot && providedRobot !== String(existing?.robot_id || ''))
            || (!existing && updates.enabled)
            || (!!updates.enabled && (!existing?.token || !existing?.robot_id));
        const bindingChanged = Boolean((providedToken && providedToken !== existing?.token)
            || (providedRobot && providedRobot !== String(existing?.robot_id || '')));
        const changed = !existing || needsValidation
            || updates.enabled !== Number(!!existing.enabled) || updates.mirror_chat !== Number(existing.mirror_chat !== 0);

        let availableRobots = [];
        let robotListAvailable = null;
        if (needsValidation) {
            const validated = await this.validateConfiguration({
                token: providedToken || existing?.token,
                robotInput: providedRobot || existing?.robot_id,
                existing,
            }, { beforeUpstream });
            Object.assign(updates, validated.fields);
            availableRobots = validated.availableRobots;
            robotListAvailable = validated.robotListAvailable;
        }

        return run(async () => {
            const current = await db.getRobotStreamerIntegrationBySlot(userId, slotId);
            check();
            if ((existing || current) && !sameSavedBinding(existing, current)) {
                throw Object.assign(new Error('RobotStreamer settings changed. Reload this slot and try again.'), { code: 'robotstreamer.settings_changed' });
            }
            const row = changed ? await db.upsertRobotStreamerIntegration(userId, updates, slotId) : current;
            if (bindingChanged || !row?.enabled || !!current?.enabled !== !!row.enabled || current?.token !== row.token
                || String(current?.robot_id) !== String(row.robot_id)) {
                this.clearRsViewerCount(userId, slotId);
            }
            const integration = this.sanitizeIntegration(row, { available_robots: availableRobots, robot_list_available: robotListAvailable });
            const result = { row, changed, bindingChanged, validated: needsValidation, integration };
            await sync(result);
            return result;
        });
    }

    async refreshIntegration(userId, managedStreamId = null, snapshot = null) {
        if (!managedStreamId) return null;  // no account-level fallback
        const existing = snapshot || await db.getRobotStreamerIntegrationBySlot(userId, managedStreamId);
        if (!existing?.token || !existing?.robot_id) return existing;
        const validated = await this.validateConfiguration({ token: existing.token, robotInput: existing.robot_id, existing });
        return await db.refreshRobotStreamerIntegrationIfCurrent(existing, validated.fields);
    }

    /**
     * Idempotent per stream, including while a previous call is still in flight.
     *
     * Four different lifecycle hooks call this — stream creation, the WHIP ingest going
     * live, the boot-time restore sweep, and the integrations route — and several of them
     * fire within milliseconds of each other for the same stream. startForStream is async
     * and awaits refreshIntegration() between checking chatBridges and populating it, so
     * every concurrent caller used to sail past the "already have a bridge" guard, open
     * its own websocket to RobotStreamer, and then have chatBridges.set() overwrite the
     * previous entry. Only the last bridge was tracked; the earlier ones stayed connected
     * and kept mirroring, so viewers saw each RS chat message repeated once per racing
     * caller. Sharing one in-flight promise makes the guard actually hold.
     */
    async startForStream(stream, opts = {}) {
        if (!stream?.id || !stream?.user_id) return;
        const inflight = this._startingStreams.get(stream.id);
        if (inflight) return inflight;
        const p = this._startForStream(stream, { ...opts, current: () => this._startingStreams.get(stream.id) === p }).finally(() => {
            if (this._startingStreams.get(stream.id) === p) this._startingStreams.delete(stream.id);
        });
        this._startingStreams.set(stream.id, p);
        return p;
    }

    async _startForStream(stream, { current = () => true } = {}) {
        if (!stream?.id || !stream?.user_id) return;

        let integration = await this.getIntegrationForStream(stream);
        if (!current() || !integration?.enabled || !integration.token || !integration.robot_id) {
            return null;
        }

        // Main's #1669: only a bridge of this very token and robot is kept; another one is replaced below.
        const bridgeFits = (row) => !!existingBridge && existingBridge.token === row.token && existingBridge.robotId === String(row.robot_id);
        let existingBridge = this.chatBridges.get(stream.id);
        if (!bridgeFits(integration)) existingBridge = null;
        const videoSource = stream.protocol !== 'rtmp' && stream.protocol !== 'jsmpeg';
        const relay = videoSource && this._passthroughEnabledFor(integration) ? require('./rs-passthrough-relay') : null;
        const needsVideoAddress = relay && !relay.status(stream.id)?.active && !integration.rtc_sfu_url;
        let startChat = integration.mirror_chat !== 0 && !existingBridge;
        if ((startChat && !integration.chat_url) || needsVideoAddress) {
            try {
                const refreshed = await this.refreshIntegration(stream.user_id, integration.managed_stream_id || null, integration);
                if (!current() || !refreshed?.enabled || !refreshed.token || !refreshed.robot_id) return null;
                integration = refreshed;
                startChat = !existingBridge && integration.mirror_chat !== 0 && Boolean(integration.chat_url);
            } catch (err) {
                // Shared start callers must see the same refusal. Don't start video and then report chat ready.
                if (err.code === RS_CAPACITY_CODE) throw err;
                console.warn(`[RS] Failed refreshing integration for stream ${stream.id}:`, err.message);
                if (!integration.chat_url) startChat = false;
            }
        }

        const saved = await this.getIntegrationForStream(stream);
        if (!current() || !sameSavedBinding(integration, saved)) return null;
        integration = saved;
        if (!bridgeFits(integration)) existingBridge = null;
        startChat = !existingBridge && integration.mirror_chat !== 0 && Boolean(integration.chat_url);

        // RAW passthrough relay (zero re-encode) is the ONLY restream path now: the server
        // forwards the source's already-encoded RTP straight to RobotStreamer, replacing both
        // the browser's second encode and the old ffmpeg transcode publisher.
        if (!videoSource) {
            // No SFU producers to forward: the relay would sit waiting for a video producer,
            // time out and restart in a loop. Chat mirroring below still applies.
            console.log(`[RS] Video passthrough skipped for stream ${stream.id}: ${stream.protocol} ingest has no SFU producer (browser/WHIP sources only)`);
        } else if (relay) {
            if (integration.rtc_sfu_url || relay.status(stream.id)?.active) {
                try {
                    if (await relay.start(stream, integration)) {
                        console.log(`[RS] Raw passthrough relay started for stream ${stream.id} (robot ${integration.robot_id})`);
                    }
                } catch (err) {
                    console.warn(`[RS] Passthrough relay start failed for stream ${stream.id}:`, err.message);
                }
            }
        } else {
            console.warn(`[RS] Passthrough relay unavailable — RobotStreamer video restream disabled for stream ${stream.id} (chat mirror still active). Install werift or unset RS_PASSTHROUGH=0.`);
        }

        if (!current() || integration.mirror_chat === 0) return null;
        if (existingBridge) return existingBridge;
        // Main's #1669: a bridge left from another robot or token is replaced, never reused.
        if (this.chatBridges.has(stream.id)) this.stopChatBridge(stream.id);
        if (!startChat) return null;

        if (!integration?.enabled || integration.mirror_chat === 0 || !integration.token || !integration.robot_id || !integration.chat_url) return null;
        const bridge = {
            streamId: stream.id,
            userId: stream.user_id,
            managedStreamId: integration.managed_stream_id || stream.managed_stream_id || null,
            token: integration.token,
            robotId: String(integration.robot_id),
            ownerId: String(integration.owner_id || ''),
            chatUrl: integration.chat_url,
            stopped: false,
            ws: null,
            reconnectDelay: 3000,
            reconnectTimer: null,
        };

        const connect = () => {
            if (bridge.stopped) return;

            bridge.ws = new WebSocket(bridge.chatUrl, {
                headers: { Origin: RS_ORIGIN },
            });

            bridge.ws.on('open', async () => {
                bridge.reconnectDelay = 3000;
                bridge.ws.send(JSON.stringify({
                    type: 'connect',
                    message: 'joined',
                    token: bridge.token,
                    robot_id: bridge.robotId,
                    owner_id: bridge.ownerId,
                }));
                await delivery.event({ kind: 'stream', id: stream.id }, {
                    type: 'system',
                    message: 'RobotStreamer chat mirror connected',
                    timestamp: new Date().toISOString(),
                });
            });

            bridge.ws.on('message', async (raw) => {
                const data = safeJsonParse(raw.toString());
                if (!data) return;

                if (data.type === 'history' || data.type === 'privileges') return;

                if (data.username === '[RS BOT]') {
                    await delivery.event({ kind: 'stream', id: stream.id }, {
                        type: 'system',
                        message: `[RS BOT] ${data.message}`,
                        timestamp: new Date().toISOString(),
                    });
                    return;
                }

                if (data.message === undefined) return;
                if (data.robot_id && String(data.robot_id) !== bridge.robotId) return;

                const msgText = String(data.message || '');

                // Drop RS protocol/meta messages (e.g. {"user_name":"Goosely"})
                if (/^\s*\{.*\}\s*$/.test(msgText)) return;

                const rawUsername = String(data.username || 'anon');
                const username = `[RS] ${rawUsername}`;

                // Check if this relay user is hidden/banned: Chat's queue (a cached peek — fresh
                // list, else the last good one; a cold cache fails open). Live keeps no local copy.
                // 12-19 (the owner): hidden or banned keeps the line out of the room, never out of the public log.
                let hidden = false;
                try {
                    const channel = stream.channel_id
                        ? await db.getChannelById(stream.channel_id)
                        : await db.getChannelByUserId(stream.user_id);
                    hidden = !!(channel && chatReads.isRelayUserHidden(channel.id, 'rs', rawUsername));
                } catch { /* non-critical — allow message through on error */ }
                logRelay({ platform: 'rs', channel: data.robot_id ? String(data.robot_id) : bridge.robotId, channelName: data.stream_name || null,
                    username: rawUsername, message: msgText, avatarUrl: data.avatar || null, streamId: stream.id, hidden });
                if (hidden) return; // Silently drop messages from hidden/banned relay users

                // Record this relay user (first message = join date) so RobotStreamer
                // chatters get the same chat logs + AI insight as other relay users.
                await delivery.moderate('relay-record', { platform: 'rs', username: rawUsername });

                // Let RobotStreamer viewers trigger channel !sound commands too. If the
                // message is a registered !sound, play it (attributed to the RS user) and
                // don't also mirror the raw "!cmd" text — same as native chatters.
                const trimmed = msgText.trim();
                if (trimmed.startsWith('!')) {
                    const parts = trimmed.split(/\s+/);
                    const scmd = parts[0].slice(1).toLowerCase();
                    // Chat owns channel_sounds; ask its by-command read and WAIT for it. The cached peek returned null
                    // whenever the cache was cold, which for relayed chatters (who send a !sound now and then) was
                    // nearly always: 12-16, a RobotStreamer viewer's "!<sound>" showed as text while the same
                    // command from an OpenVibe account played. Live's own frozen table is never a fallback — null means
                    // no sound (or Chat unreachable).
                    if (scmd && await chatReads.soundByCommand(stream.user_id, scmd)) {
                        // Chat plays the sound (it owns channel_sounds); Live sends the trigger.
                        await delivery.event({ kind: 'stream', id: stream.id }, {
                            type: 'channel-sound', streamId: stream.id, command: scmd, args: parts.slice(1).map((a) => a.slice(0, 120)).slice(0, 20),
                            relay: { username, role: 'external', profile_color: '#7dd3fc', avatar_url: data.avatar || null, sourcePlatform: 'rs' },
                        });
                        return;
                    }
                }

                // Chat persists, broadcasts, mirrors and reads it aloud in one call.
                delivery.after(delivery.message({
                    stream_id: stream.id, username, message: msgText, message_type: 'chat', is_global: false,
                    source_platform: 'rs', mirror: true,
                    frame: { role: 'external', profile_color: '#7dd3fc', avatar_url: data.avatar || undefined },
                    tts: { identity_key: `rs:${username}` },
                }), async (id) => await rsFollowUps(stream, username, rawUsername, msgText, data.avatar, id));
            });

            bridge.ws.on('close', async () => {
                if (bridge.stopped) return;
                await delivery.event({ kind: 'stream', id: stream.id }, {
                    type: 'system',
                    message: 'RobotStreamer chat mirror disconnected — retrying',
                    timestamp: new Date().toISOString(),
                });
                clearTimeout(bridge.reconnectTimer);
                bridge.reconnectTimer = setTimeout(connect, bridge.reconnectDelay);
                bridge.reconnectDelay = Math.min(bridge.reconnectDelay * 1.5, 30000);
            });

            bridge.ws.on('error', (err) => {
                console.warn(`[RS] Chat bridge error for stream ${stream.id}:`, err.message);
            });
        };

        bridge.disconnect = () => {
            bridge.stopped = true;
            clearTimeout(bridge.reconnectTimer);
            if (bridge.ws) {
                try { bridge.ws.close(1000); } catch {}
                bridge.ws = null;
            }
        };

        // Last-resort guard: if anything still managed to build a second bridge for this
        // stream, close THIS one rather than overwriting the tracked entry and leaking a
        // websocket that keeps mirroring into the same chat.
        const raced = this.chatBridges.get(stream.id);
        if (raced) {
            console.warn(`[RS] Chat bridge for stream ${stream.id} already exists — discarding the duplicate`);
            try { bridge.disconnect(); } catch { /* never connected */ }
            return raced;
        }

        this.chatBridges.set(stream.id, bridge);
        connect();
        return bridge;
    }

    cancelStartForStream(streamId) {
        this._startingStreams.delete(streamId);
    }

    stopChatBridge(streamId) {
        this.cancelStartForStream(streamId);
        const bridge = this.chatBridges.get(streamId);
        if (bridge) {
            bridge.disconnect();
            this.chatBridges.delete(streamId);
            this.setRsViewerCount(bridge.userId, null, bridge.managedStreamId || null);
        }
    }

    stopForStream(streamId) {
        this.clearStreamViewerCount(streamId);
        this.stopChatBridge(streamId);
        try { require('./rs-passthrough-relay').stop(streamId); } catch { /* ignore */ }
    }

    stopForUserLiveStreams(userId) {
        for (const [streamId, bridge] of this.chatBridges) {
            if (bridge.userId === userId) {
                this.stopChatBridge(streamId);
            }
        }
    }

    async handleUpgrade(req, socket, head) {
        if (!req.url.startsWith('/ws/robotstreamer-publish')) return false;

        const params = new URL(req.url, 'http://localhost').searchParams;
        const authToken = params.get('token');
        const streamId = parseInt(params.get('streamId') || '', 10);
        const user = await authenticateWs(authToken);
        const stream = Number.isFinite(streamId) ? await db.getStreamById(streamId) : null;

        // Publishing is a stream write: an API token needs its `stream` scope (auth.wsTokenAllows).
        if (!user || !wsTokenAllows(user, 'stream') || !stream || stream.user_id !== user.id) {
            socket.destroy();
            return true;
        }

        const integration = await this.getIntegrationForStream(stream);
        if (!integration?.enabled || !integration?.token || !integration?.robot_id) {
            socket.destroy();
            return true;
        }

        // When the server-side raw passthrough relay owns this robot, the browser must NOT
        // also publish (double producer). The client already skips it (see canUse gate), but
        // reject here too so a stale client can't collide with the relay. Ensure the relay runs.
        if (this._passthroughEnabledFor(integration)) {
            this.startForStream(stream).catch((err) => console.warn('[RS] Could not start passthrough:', err.message));
            console.log(`[RS] Rejecting browser publish for stream ${stream.id} — server passthrough owns robot ${integration.robot_id}`);
            socket.destroy();
            return true;
        }

        this.publishProxy.handleUpgrade(req, socket, head, (ws) => {
            this.publishProxy.emit('connection', ws, req, { user, stream, integration });
        });

        return true;
    }


    async _handlePublishConnection(ws, req, ctx) {
        let integration = ctx.integration;
        const streamId = ctx.stream.id;

        // ── Single-connection-per-stream guard ──────────────────────
        // Close any existing publish session for this stream before starting a new one.
        // This prevents multiple overlapping upstream connections to the RS SFU.
        const existing = this._activePublish.get(streamId);
        if (existing) {
            const age = Date.now() - existing.connectedAt;
            console.log(`[RS Publish] Replacing existing session for stream ${streamId} (age: ${age}ms)`);

            // Rate-limit: if the previous connection was created very recently,
            // delay the new one to prevent rapid reconnect loops.
            if (age < RS_PUBLISH_MIN_INTERVAL_MS) {
                const wait = RS_PUBLISH_MIN_INTERVAL_MS - age;
                console.log(`[RS Publish] Rate-limiting new connection — waiting ${wait}ms`);
                await new Promise(r => setTimeout(r, wait));
                // Client may have disconnected during the wait
                if (ws.readyState !== WebSocket.OPEN) {
                    console.log('[RS Publish] Client disconnected during rate-limit wait');
                    return;
                }
            }

            try { existing.upstream?.close(1000); } catch {}
            try { existing.ws?.close(1000); } catch {}
            this._activePublish.delete(streamId);
            this.clearStreamViewerCount(streamId);
        }

        // Track this connection
        const publishEntry = { ws, upstream: null, connectedAt: Date.now() };
        this._activePublish.set(streamId, publishEntry);

        // ── Buffer client messages IMMEDIATELY ──────────────────────
        // Client sends RPC requests as soon as its WS opens, but we need
        // to do async work (refreshIntegration + upstream WS connect)
        // before we can relay. Buffer everything now, flush later.
        const earlyMessages = [];
        let hasUpstream = false;
        let upstream = null;
        let upstreamReady = false;
        const outboundQueue = [];
        let upstreamPingInterval = null;

        const processAndRelay = (raw) => {
            const msg = safeJsonParse(raw);
            let outgoing = raw;

            if (msg?.request && typeof msg.method === 'string') {
                if (msg.method === 'createWebRtcTransport') {
                    msg.data = {
                        producing: true,
                        consuming: false,
                        streamkey: integration.token,
                    };
                    outgoing = JSON.stringify(msg);
                } else if (msg.method === 'join') {
                    msg.data = {
                        ...(msg.data || {}),
                        token: integration.token,
                    };
                    outgoing = JSON.stringify(msg);
                }
                console.log(`[RS Publish] Client to SFU: ${msg.method} (id=${msg.id}) | upstream ready: ${upstreamReady} | queued: ${outboundQueue.length}`);
            }

            if (!upstreamReady) outboundQueue.push(outgoing);
            else if (upstream) upstream.send(outgoing);
        };

        ws.on('message', (payload) => {
            const raw = payload.toString();
            if (!hasUpstream) {
                earlyMessages.push(raw);
                console.log('[RS Publish] Buffered early message (upstream not created yet), count:', earlyMessages.length);
            } else {
                processAndRelay(raw);
            }
        });

        ws.on('close', () => {
            if (upstreamPingInterval) { clearInterval(upstreamPingInterval); upstreamPingInterval = null; }
            if (upstream) { try { upstream.close(1000); } catch {} }
            // Clean up tracking — only if we're still the active session for this stream
            if (this._activePublish.get(streamId) === publishEntry) {
                this._activePublish.delete(streamId);
                if (!this.chatBridges.has(streamId)) this.clearStreamViewerCount(streamId);
            }
        });

        ws.on('error', () => {
            if (upstream) { try { upstream.close(1011); } catch {} }
        });

        // ── Refresh integration (registers session with RS API) ─────
        // Skip if the integration was recently validated to avoid an expensive
        // 870KB+ API call on every client reconnect (which can also invalidate
        // the previous session). Only force-refresh if data is stale.
        const lastValidated = integration.last_validated_at ? new Date(integration.last_validated_at).getTime() : 0;
        const needsRefresh = !lastValidated || (Date.now() - lastValidated) > RS_REFRESH_CACHE_MS;

        if (needsRefresh) {
            console.log('[RS Publish] Refreshing integration for user', ctx.user.id, '(last validated:', integration.last_validated_at || 'never', ', slot:', integration.managed_stream_id || 'default', ')');
            try {
                integration = await this.refreshIntegration(ctx.user.id, integration.managed_stream_id || null, integration);
                if (!integration?.enabled) { ws.close(1008, 'RobotStreamer settings changed'); return; }
                console.log('[RS Publish] Refreshed integration:', {
                    robot_id: integration.robot_id,
                    rtc_sfu_url: integration.rtc_sfu_url,
                    owner_id: integration.owner_id,
                    hasToken: !!integration.token,
                    tokenLen: integration.token?.length,
                });
            } catch (err) {
                console.warn('[RS Publish] Refresh failed:', err.message);
                if (!integration?.rtc_sfu_url) {
                    ws.close(1011, `refresh failed: ${err.message}`);
                    return;
                }
            }
        } else {
            console.log('[RS Publish] Using cached integration for user', ctx.user.id, '(validated', Math.round((Date.now() - lastValidated) / 1000), 's ago)');
        }

        if (!integration?.rtc_sfu_url) {
            console.warn('[RS Publish] No SFU URL available after refresh');
            ws.close(1011, 'no SFU URL available');
            return;
        }

        if (ws.readyState !== WebSocket.OPEN) {
            console.warn('[RS Publish] Client disconnected during refresh');
            return;
        }

        let upstreamUrl;
        try {
            const rtcUrl = new URL(integration.rtc_sfu_url);
            const peerId = `p:${crypto.randomBytes(3).toString('hex')}`;
            rtcUrl.searchParams.set('roomId', String(integration.robot_id));
            rtcUrl.searchParams.set('peerId', peerId);
            upstreamUrl = rtcUrl.toString();
        } catch {
            ws.close(1011, 'invalid rtc url');
            return;
        }

        console.log('[RS Publish] Connecting upstream:', upstreamUrl);
        console.log('[RS Publish] Early messages buffered:', earlyMessages.length);

        const upstreamConnectStart = Date.now();
        upstream = new WebSocket(upstreamUrl, ['protoo'], {
            headers: {
                Origin: RS_ORIGIN,
                'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            },
            maxPayload: 512 * 1024,
            rejectUnauthorized: false,
            handshakeTimeout: 15000,
        });
        publishEntry.upstream = upstream;

        // Now that upstream exists, drain buffered messages through processAndRelay
        hasUpstream = true;
        console.log('[RS Publish] Draining', earlyMessages.length, 'early messages into outbound queue');
        while (earlyMessages.length) {
            processAndRelay(earlyMessages.shift());
        }

        // ── Upstream event handlers ─────────────────────────────────
        upstream.on('open', () => {
            console.log('[RS Publish] Upstream connected in', Date.now() - upstreamConnectStart, 'ms | subprotocol:', upstream.protocol || '(none)');
            upstreamReady = true;
            console.log('[RS Publish] Flushing', outboundQueue.length, 'queued messages to SFU');
            while (outboundQueue.length) {
                upstream.send(outboundQueue.shift());
            }

            // Start WebSocket ping keepalive to prevent NAT/firewall idle timeout.
            // Without this, connections die after 60-300s of no data flow.
            upstreamPingInterval = setInterval(() => {
                if (upstream.readyState === WebSocket.OPEN) {
                    try { upstream.ping(); } catch {}
                } else {
                    clearInterval(upstreamPingInterval);
                    upstreamPingInterval = null;
                }
            }, RS_UPSTREAM_PING_INTERVAL_MS);
        });

        upstream.on('message', (payload) => {
            const raw = payload.toString();
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(raw);
            }
            const parsed = safeJsonParse(raw);
            if (parsed?.response) {
                const status = parsed.ok === false ? 'ERROR' : 'OK';
                console.log(`[RS Publish] SFU to client: response id=${parsed.id} ${status}`, parsed.ok === false ? JSON.stringify({ error: parsed.error, reason: parsed.reason }) : '');
            } else if (parsed?.request) {
                console.log(`[RS Publish] SFU to client: request method=${parsed.method}`);
            } else if (parsed?.notification) {
                console.log(`[RS Publish] SFU to client: notification method=${parsed.method}`);
            }
        });

        upstream.on('close', (code, reason) => {
            const reasonStr = reason?.toString() || 'upstream closed';
            const sessionAge = Date.now() - publishEntry.connectedAt;
            console.warn(`[RS Publish] Upstream closed: code=${code} reason=${reasonStr} (session age: ${sessionAge}ms)`);
            if (upstreamPingInterval) { clearInterval(upstreamPingInterval); upstreamPingInterval = null; }
            if (ws.readyState === WebSocket.OPEN) {
                ws.close(code || 1006, reasonStr);
            }
        });

        upstream.on('error', (err) => {
            console.error('[RS Publish] Upstream error:', err.message);
            if (ws.readyState === WebSocket.OPEN) {
                ws.close(1011, `upstream error: ${err.message}`);
            }
        });

        upstream.on('unexpected-response', (req, res) => {
            let body = '';
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                console.error(`[RS Publish] Upstream rejected: HTTP ${res.statusCode} ${res.statusMessage} | body: ${body.slice(0, 500)}`);
                console.error('[RS Publish] Response headers:', JSON.stringify(res.headers));
                if (ws.readyState === WebSocket.OPEN) {
                    ws.close(1011, `upstream rejected: HTTP ${res.statusCode}`);
                }
            });
        });
    }
}

module.exports = new RobotStreamerService();
module.exports._rsOutbound = { hits: rsOutboundHits, allowed: rsOutboundAllowed, MAX: RS_OUTBOUND_MAX };
module.exports.RS_CAPACITY_CODE = RS_CAPACITY_CODE;
