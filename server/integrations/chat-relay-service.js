/**
 * OpenVibe.Live — External Chat Relay Service
 *
 * Relays chat from Twitch (IRC), Kick (Pusher WebSocket), and YouTube (scrape/API)
 * into OpenVibe.Live stream chat. Uses anonymous read-only connections — no auth tokens
 * needed for Twitch or Kick. YouTube requires either an API key or scraping.
 *
 * Architecture:
 *   - Each active restream destination with `chat_relay=1` and a `channel_url` gets a bridge
 *   - Bridges are keyed by `${streamId}:${destId}` to avoid duplicates
 *   - Messages are transformed to OpenVibe.Live chat format with `role: 'external'`
 *   - Bridges auto-reconnect with exponential backoff on disconnect
 *   - All bridges are cleaned up when the stream ends
 */
const { logRelay } = require('../chat/relay-log');
const roomOwner = require('./room-owner');
const WebSocket = require('ws');
const https = require('https');
const http = require('http');

const db = require('../db/database');
const chatReads = require('../chat/chat-reads');
const destinationsOf = (userId) => require('../openre/destinations').forUser(userId);

// Kick's chat runs on Pusher with an app key Kick changes now and then (32cbd69e… stopped working in October 2026 with
// "App key … not in this cluster"). Kick's own web client asks web.kick.com which realtime provider and credentials to
// use; the relay asks the same, for Pusher only, and keeps the answer for six hours. The last key seen working is the
// fallback when that request fails.
const KICK_PUSHER_FALLBACK = { key: '34bf7a0ff419a2a775b9', cluster: 'us2' };
const KICK_PUSHER_TTL_MS = 6 * 3600 * 1000;
const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 60000;

// Chatters this process has already welcomed (`<channel user id>:ext:<prefixed username>`), so a
// second line arriving before Chat's first-chat answer reflects the first is not welcomed twice.
const welcomedRelayUsers = new Set();
const WELCOMED_MAX = 5000;
// A relay viewer's !word on the channel's robot stage (12-10, Maticus's write-up: chat commands as inputs "in Kick/Twitch
// chat through the relay"). OpenVibe.Bot plays it as a guest player named by platform and name, where the game lets
// guests play. At most one a second per name; a stream's robot (its slot's, else the channel's) is looked up at most once
// a minute, and forgotten when its slot's robot or its channel's is saved (forgetStageRobots), so the next word plays
// the robot the stream shows now.
const RELAY_WORD_MS = 1000;
const relayWordAt = new Map();
const STREAM_ROBOT_MS = 60 * 1000;
const streamRobot = new Map();
let streamRobotGen = 0;

// Platform-specific colors for chat display
const PLATFORM_COLORS = {
    twitch: '#9146ff',
    kick: '#53fc18',
    youtube: '#ff0000',
};

const PLATFORM_LABELS = {
    twitch: 'Twitch',
    kick: 'Kick',
    youtube: 'YT',
};

function safeJsonParse(str, fallback = null) {
    try { return JSON.parse(str); } catch { return fallback; }
}

/**
 * Extract platform and channel name from a URL.
 * @param {string} url - Channel URL (e.g. https://twitch.tv/username)
 * @returns {{ platform: string, channelName: string } | null}
 */
function parseChannelUrl(url) {
    if (!url) return null;
    try {
        const u = new URL(url);
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        // Exact host or a subdomain of it. includes() accepted youtube.com.attacker.example, and the
        // channel URL is then fetched server-side.
        const on = (domain) => host === domain || host.endsWith('.' + domain);
        const pathParts = u.pathname.split('/').filter(Boolean);

        if (on('twitch.tv') && pathParts[0]) {
            return { platform: 'twitch', channelName: pathParts[0].toLowerCase() };
        }
        if (on('kick.com') && pathParts[0]) {
            const result = { platform: 'kick', channelName: pathParts[0].toLowerCase() };
            // Support ?chatroom=ID for bypassing Kick's Cloudflare-blocked API
            const chatroomParam = u.searchParams.get('chatroom');
            if (chatroomParam && /^\d+$/.test(chatroomParam)) {
                result.chatroomId = parseInt(chatroomParam, 10);
            }
            // Support ?kickChannelId=ID for Pusher viewer-count subscription
            const kickChParam = u.searchParams.get('kickChannelId');
            if (kickChParam && /^\d+$/.test(kickChParam)) {
                result.kickChannelId = parseInt(kickChParam, 10);
            }
            return result;
        }
        if (on('youtube.com')) {
            // Handle youtube.com/live/VIDEO_ID, youtube.com/watch?v=VIDEO_ID, youtube.com/@channel
            if (pathParts[0] === 'live' && pathParts[1]) {
                return { platform: 'youtube', channelName: pathParts[1] };
            }
            if (pathParts[0] === 'watch') {
                const v = u.searchParams.get('v');
                if (v) return { platform: 'youtube', channelName: v };
            }
            if (pathParts[0]?.startsWith('@')) {
                return { platform: 'youtube', channelName: pathParts[0] };
            }
            if (pathParts[0] === 'channel' && pathParts[1]) {
                return { platform: 'youtube', channelName: pathParts[1] };
            }
        }
        if (on('youtu.be') && pathParts[0]) {
            return { platform: 'youtube', channelName: pathParts[0] };
        }
    } catch {}
    return null;
}

class ChatRelayService {
    constructor() {
        /** @type {Map<string, object>} key = `${streamId}:${destId}` → bridge object */
        this.bridges = new Map();
    }

    /**
     * Start chat relay for eligible restream destinations matching this stream's slot.
     * Called when a stream goes live or restream starts.
     */
    async startForStream(stream) {
        if (!stream?.id || !stream?.user_id) return;

        // Load destinations scoped to this stream's managed_stream_id (slot),
        // falling back to all user destinations if stream has no slot. The person's own store: Live's rows, or
        // OpenRestream and the relay switches the Restream tab saved for a person on it (server/openre/destinations.js).
        const store = await destinationsOf(stream.user_id);
        let destinations;
        if (stream.managed_stream_id) {
            destinations = await store.ofSlot(stream.managed_stream_id) || [];
        } else {
            // Legacy: un-slotted destinations only
            const all = await store.ofUser(stream.user_id) || [];
            destinations = all.filter(d => !d.managed_stream_id);
        }
        for (const dest of destinations) {
            if (!dest.enabled || !dest.chat_relay || !dest.channel_url) continue;
            this.startBridge(stream.id, dest, stream.started_at);
        }
    }

    /**
     * Start a single chat relay bridge for a destination.
     */
    startBridge(streamId, dest, streamStartedAt) {
        const key = `${streamId}:${dest.id}`;
        if (this.bridges.has(key)) return; // already running

        // A restream destination can only be fed by ONE live session at a time.
        // If a previous (now-stale) session still holds a bridge for this same
        // destination — e.g. the ingest flapped to a new stream session ID before
        // the 5–6 min stale-stream cleanup tore the old one down — kill it now.
        // Otherwise both bridges stay connected to the same external channel and
        // every relayed message is duplicated (once per stale overlapping bridge).
        for (const [existingKey, b] of this.bridges) {
            if (b.destId === dest.id && b.streamId !== streamId) {
                console.log(`[ChatRelay] Replacing stale bridge ${existingKey} with ${key} (same destination, prevents duplicate relay)`);
                this._teardown(b);
                this.bridges.delete(existingKey);
            }
        }

        const parsed = parseChannelUrl(dest.channel_url);
        if (!parsed) {
            console.warn(`[ChatRelay] Cannot parse channel URL for dest ${dest.id}: ${dest.channel_url}`);
            return;
        }

        const bridge = {
            key,
            streamId,
            destId: dest.id,
            streamStartedAt,
            platform: parsed.platform,
            channelName: parsed.channelName,
            chatroomId: parsed.chatroomId || null, // Kick chatroom ID from URL query
            kickChannelId: parsed.kickChannelId || null, // Kick channel ID for viewer-count Pusher subscription
            channelUrl: dest.channel_url,
            destName: dest.name || PLATFORM_LABELS[parsed.platform] || parsed.platform,
            stopped: false,
            ws: null,
            pollTimer: null,
            reconnectDelay: RECONNECT_BASE_MS,
            reconnectTimer: null,
            disconnect: null,
            viewerCount: null, // Populated by Kick Pusher viewer-count events
            platformLive: null, // Whether the platform reports the stream as live
        };

        this.bridges.set(key, bridge);

        switch (parsed.platform) {
            case 'twitch':
                this._connectTwitch(bridge);
                break;
            case 'kick':
                // Fire-and-forget by design (the stream is already live; the relay must not block
                // go-live), but a rejection is logged rather than left as an unhandled rejection.
                this._connectKick(bridge).catch((err) => console.warn(`[ChatRelay] Kick bridge failed for stream ${bridge.streamId}:`, err && err.message));
                break;
            case 'youtube':
                this._connectYouTube(bridge).catch((err) => console.warn(`[ChatRelay] YouTube bridge failed for stream ${bridge.streamId}:`, err && err.message));
                break;
            default:
                console.warn(`[ChatRelay] Unsupported platform: ${parsed.platform}`);
                this.bridges.delete(key);
        }
    }

    /**
     * Stop all chat relay bridges for a stream.
     */
    stopForStream(streamId) {
        for (const [key, bridge] of this.bridges) {
            if (bridge.streamId === streamId) {
                this._teardown(bridge);
                this.bridges.delete(key);
            }
        }
    }

    /**
     * Stop a specific bridge by stream + destination ID.
     */
    stopBridge(streamId, destId) {
        const key = `${streamId}:${destId}`;
        const bridge = this.bridges.get(key);
        if (bridge) {
            this._teardown(bridge);
            this.bridges.delete(key);
        }
    }

    stopForDestination(destId) {
        for (const bridge of this.bridges.values()) {
            if (bridge.destId === destId) this.stopBridge(bridge.streamId, destId);
        }
    }

    /**
     * Stop all bridges for a user's streams.
     */
    async stopForUser(userId) {
        const streams = await db.getLiveStreamsByUserId(userId) || [];
        for (const stream of streams) {
            this.stopForStream(stream.id);
        }
    }

    /**
     * Check if a relay bridge is active for a given stream + destination.
     */
    hasBridge(streamId, destId) {
        return this.bridges.has(`${streamId}:${destId}`);
    }

    /**
     * Sync relay bridges for a user after destination settings change.
     * Stops bridges for destinations that no longer have relay enabled,
     * starts bridges for newly enabled ones on matching live streams.
     */
    async syncForUser(userId) {
        const liveStreams = await db.getLiveStreamsByUserId(userId) || [];
        if (!liveStreams.length) return;

        let allDests;
        try {
            allDests = await (await destinationsOf(userId)).ofUser(userId) || [];
        } catch (err) {
            // Not read (OpenRestream did not answer): the bridges stay as they are rather than all stopping. A relay
            // switched off was stopped by its route already (restream-routes.js stopForDestination).
            console.warn(`[ChatRelay] Destinations of user ${userId} not read: ${err.message}`);
            return;
        }

        for (const stream of liveStreams) {
            // Filter destinations to those matching this stream's slot
            const destinations = allDests.filter(d =>
                d.managed_stream_id ? d.managed_stream_id === stream.managed_stream_id
                    : !stream.managed_stream_id
            );

            // Stop bridges for disabled/removed relay destinations
            for (const [key, bridge] of this.bridges) {
                if (bridge.streamId !== stream.id) continue;
                const dest = destinations.find(d => d.id === bridge.destId);
                if (!dest || !dest.enabled || !dest.chat_relay || !dest.channel_url || dest.channel_url !== bridge.channelUrl) {
                    console.log(`[ChatRelay] Stopping bridge ${key} — relay disabled or destination changed`);
                    this._teardown(bridge);
                    this.bridges.delete(key);
                }
            }

            // Start bridges for newly enabled destinations
            for (const dest of destinations) {
                if (!dest.enabled || !dest.chat_relay || !dest.channel_url) continue;
                if (!this.hasBridge(stream.id, dest.id)) {
                    console.log(`[ChatRelay] Starting new bridge for dest ${dest.id} (${dest.platform}) on stream ${stream.id}`);
                    this.startBridge(stream.id, dest, stream.started_at);
                }
            }
        }
    }

    /**
     * Get active relay info for a stream (for the channel API).
     */
    getRelayInfo(streamId) {
        const relays = [];
        for (const [, bridge] of this.bridges) {
            if (bridge.streamId === streamId) {
                relays.push({
                    destId: bridge.destId,
                    platform: bridge.platform,
                    channelName: bridge.channelName,
                    channelUrl: bridge.channelUrl,
                    destName: bridge.destName,
                });
            }
        }
        return relays;
    }

    /**
     * Get viewer count for a specific destination via Kick Pusher (or other future sources).
     * @param {number} destId — restream destination ID
     * @returns {number|null}
     */
    getViewerCount(destId, streamId = null, channelUrl = null) {
        for (const [, bridge] of this.bridges) {
            if (!bridge.stopped && bridge.destId === destId && bridge.viewerCount != null
                && (streamId == null || bridge.streamId === streamId)
                && (channelUrl == null || bridge.channelUrl === channelUrl)) {
                return bridge.viewerCount;
            }
        }
        return null;
    }
    /**
     * Get platform live status for a specific destination via Kick Pusher events.
     * Returns true/false if known, null if unknown.
     */
    getPlatformLive(destId, streamId = null, channelUrl = null) {
        for (const bridge of this.bridges.values()) {
            if (!bridge.stopped && bridge.destId === destId && bridge.platformLive != null
                && (streamId == null || bridge.streamId === streamId)
                && (channelUrl == null || bridge.channelUrl === channelUrl)) {
                return bridge.platformLive;
            }
        }
        return null;
    }

    /**
     * Get aggregated platform viewer counts for a specific stream.
     * Returns { total, breakdown: [{ platform, channelName, destId, viewerCount, platformLive }] }
     */
    getStreamViewerCounts(streamId) {
        const breakdown = [];
        let total = 0;
        for (const bridge of this.bridges.values()) {
            if (bridge.streamId === streamId && bridge.viewerCount != null) {
                breakdown.push({
                    platform: bridge.platform,
                    channelName: bridge.channelName,
                    destId: bridge.destId,
                    viewerCount: bridge.viewerCount,
                    platformLive: bridge.platformLive,
                });
                total += bridge.viewerCount;
            }
        }
        return { total, breakdown };
    }

    // ── Internal: teardown ────────────────────────────────────

    _teardown(bridge) {
        bridge.stopped = true;
        clearTimeout(bridge.reconnectTimer);
        clearTimeout(bridge.pollTimer);
        clearTimeout(bridge._ytResolveTimer);
        if (bridge.ws) {
            try { bridge.ws.close(1000); } catch {}
            bridge.ws = null;
        }
        if (typeof bridge.disconnect === 'function') {
            bridge.disconnect();
        }
    }

    _scheduleReconnect(bridge, connectFn) {
        if (bridge.stopped) return;
        clearTimeout(bridge.reconnectTimer);
        const delay = bridge.reconnectDelay;
        bridge.reconnectDelay = Math.min(bridge.reconnectDelay * 1.5, RECONNECT_MAX_MS);
        bridge.reconnectTimer = setTimeout(() => {
            if (!bridge.stopped) connectFn(bridge);
        }, delay);
    }

    /**
     * Immediately push a bridge's viewer count into the restream manager cache.
     * This avoids the 60s polling delay for Kick Pusher real-time events.
     */
    _pushViewerCountToCache(bridge, measuredCount, measuredLive, broadcast, count = bridge.viewerCount, live = bridge.platformLive) {
        if (bridge.stopped) return false;
        try {
            const restreamManager = require('../streaming/restream-manager');
            return restreamManager.setViewerCount(
                bridge.destId,
                count,
                live,
                {
                    streamId: bridge.streamId,
                    destination: bridge.channelUrl,
                    sampledAt: Date.now(),
                    count: measuredCount,
                    platformLive: measuredLive,
                    providerRequired: true,
                    broadcastStartedAt: bridge.streamStartedAt,
                    providerId: broadcast?.id || broadcast?.start_time || broadcast?.started_at,
                    providerIdFromStart: !broadcast?.id,
                    providerStart: broadcast?.start_time || broadcast?.started_at,
                },
            );
        } catch { return false; /* no cache ownership confirmation */ }
    }

    _noteKickViewerEvent(bridge, count, live, broadcast) {
        const display = count ?? bridge.viewerCount;
        if (!this._pushViewerCountToCache(bridge, count, live, broadcast, display, live)) return;
        bridge.viewerCount = display;
        bridge.platformLive = live;
    }

    async _broadcastMessage(bridge, username, message, extras = {}) {
        const label = PLATFORM_LABELS[bridge.platform] || bridge.platform;
        const color = PLATFORM_COLORS[bridge.platform] || '#888';
        const prefixedUsername = `[${label}] ${username}`;

        // Check if this relay user is hidden/banned. Chat's queue answers (a cached peek — this
        // path must not wait on an HTTP call): the fresh list, else the last good one. A cold cache
        // fails open, so a Chat outage never drops relayed lines; Live keeps no local copy.
        // 12-19 (the owner): hidden or banned keeps the line out of the room, never out of the public log.
        let hidden = false;
        try {
            const stream = await db.getStreamById(bridge.streamId);
            const channel = stream?.channel_id ? await db.getChannelById(stream.channel_id) : (stream ? await db.getChannelByUserId(stream.user_id) : null);
            hidden = !!(channel && chatReads.isRelayUserHidden(channel.id, bridge.platform, username));
        } catch { /* non-critical — allow message through on error */ }
        // A log code typed by the room's owner, as the platform says it (extras.owner: { badge, login }; room-owner.js).
        const ownsChannel = roomOwner.relayOwnsRoom(bridge.platform, bridge.channelName, extras.owner, String(message || ''));
        logRelay({ platform: bridge.platform, channel: bridge.channelName || null, channelName: bridge.channelName || null,
            username, message, avatarUrl: extras.avatar || extras.avatar_url || null, streamId: bridge.streamId, hidden, ownsChannel, platformMessageId: extras.platformMessageId });
        if (hidden) return; // Silently drop messages from hidden relay users

        // Chat persists, broadcasts, records the first chat and reads it aloud in one call.
        // Not awaited: the relay socket hands lines in sequence, and the welcome check ahead of
        // the send must not stall it. The catch keeps a surprise rejection off the process.
        const delivery = require('../chat/chat-delivery');
        return this._deliverToChat(delivery, bridge, username, prefixedUsername, color, { ...extras, ownsChannel }, String(message || '')).catch(() => { /* logged in chat-reads / chat-client */ });
    }

    /**
     * A robot choice was saved: forget the cached robot of the streams it changes, so their next relayed !word plays
     * the robot they show now (or none). { managedStreamId } — that slot's own choice: its streams only, never their
     * siblings. { userId } — the channel's robot: that channel's streams that follow it, not the ones with their own
     * choice.
     */
    forgetStageRobots({ managedStreamId = null, userId = null } = {}) {
        streamRobotGen++;
        for (const [streamId, hit] of streamRobot) {
            if (managedStreamId != null && hit.msId != null && Number(hit.msId) === Number(managedStreamId)) streamRobot.delete(streamId);
            else if (userId != null && hit.followsChannel && Number(hit.userId) === Number(userId)) streamRobot.delete(streamId);
        }
    }

    /** What follows a relayed line once it has an id: AI viewers hear it, PowerChat's overlay shows it. */
    /** A relayed `!word` on the stream's robot stage, as a guest player (see RELAY_WORD_MS). Null when it is not one. */
    async _relayStageWord(bridge, username, message) {
        const m = /^!([a-z0-9][a-z0-9_.-]{0,39})(?=\s|$)/i.exec(String(message || '').trim());
        if (!m || !bridge || !bridge.streamId || !username) return null;
        const now = Date.now();
        const key = `${bridge.streamId}:${bridge.platform}:${String(username).toLowerCase()}`;
        if (now - (relayWordAt.get(key) || 0) < RELAY_WORD_MS) return null;
        relayWordAt.set(key, now);
        if (relayWordAt.size > 5000) relayWordAt.delete(relayWordAt.keys().next().value);
        let hit = streamRobot.get(bridge.streamId);
        if (!hit || now - hit.at > STREAM_ROBOT_MS) {
            const gen = streamRobotGen;
            const stream = await db.getStreamById(bridge.streamId);
            const channel = stream && stream.user_id ? await db.getChannelByUserId(stream.user_id) : null;
            // The robot this stream's slot shows (12-12, robots per stream): its own, none, or the channel's. A word from
            // a stream whose slot shows no robot, or another one, never plays the channel's robot's stage.
            const slot = channel && stream.managed_stream_id ? await db.get('SELECT bot_attach FROM managed_streams WHERE id = ?', [stream.managed_stream_id]) : null;
            const embed = require('../bot/embed');
            hit = { robotId: channel ? embed.robotFor(channel, slot) : null, at: now, userId: stream ? stream.user_id : null,
                msId: stream ? stream.managed_stream_id || null : null, followsChannel: embed.slotRobot(slot) === undefined };
            // A save that landed while this lookup ran may have made it stale: it serves this word and is not kept.
            if (gen === streamRobotGen) {
                streamRobot.set(bridge.streamId, hit);
                if (streamRobot.size > 2000) streamRobot.delete(streamRobot.keys().next().value);
            }
        }
        if (!hit.robotId) return null;
        return require('../bot/bot-client').stageRelay(hit.robotId, { platform: bridge.platform, name: String(username).slice(0, 40) }, m[1].toLowerCase());
    }

    async _relayFollowUps(bridge, username, prefixedUsername, message, extras, id, which = 'all') {
        if (which !== 'powerchat') {
            // AI viewers see relayed chat too (they used to only see native chat).
            try {
                require('./ai-chatbot-service').onRealChatMessage(bridge.streamId, {
                    username: prefixedUsername, message, userId: null, anonId: null,
                    platform: bridge.platform, relayUsername: username, isStreamer: false, isMod: false, msgId: id,
                });
            } catch { /* non-critical */ }
        }
        if (which === 'ai') return;
        // Merge relayed chat into the streamer's PowerChat unified overlay too. Only
        // native OpenVibe messages were forwarded before, so a streamer whose audience
        // mostly chats on Twitch/Kick saw an empty overlay.
        try {
            const pc = require('./powerchat-platform');
            const stream = await db.getStreamById(bridge.streamId);
            if (stream?.user_id && await pc.destRelayEnabled(bridge.destId, stream.user_id) && await pc.slotRelayEnabled(bridge.streamId)) {
                await pc.forwardChat(stream.user_id, {
                    chatterName: prefixedUsername,
                    externalChatterId: `${bridge.platform}:${username}`,
                    message: message,
                    messageId: pc.chatMessageId(id),
                    avatarUrl: extras.avatar_url || undefined,
                    // Placeholder letter from the REAL name — "[Twitch] name" would
                    // otherwise render "[" for every relayed chatter.
                    avatarFallback: [...String(username || '')][0] || undefined,
                });
            }
        } catch { /* non-critical */ }
    }

    /**
     * Chat ingress: Chat persists, broadcasts, reads aloud and records the first chat in one call.
     * The welcome decision asks Chat's first-chat read BEFORE the message send — Chat records the
     * first chat on that call, so a decision after it would never see `first` — and never Live's
     * own pre-retirement copy. A second line within Chat's short "first" cache window is deduped
     * in-process; the cached answer is dropped after the send so the next check sees Chat's record.
     */
    /** A relayed "!sound [args]" that the channel has: Chat plays it as the relayed person. true when it was one. */
    async _relaySoundCommand(delivery, bridge, prefixedUsername, color, extras, message) {
        const trimmed = String(message || '').trim();
        if (!trimmed.startsWith('!')) return false;
        const parts = trimmed.split(/\s+/);
        const scmd = parts[0].slice(1).toLowerCase();
        if (!scmd) return false;
        let stream = null;
        try { stream = await db.getStreamById(bridge.streamId); } catch { return false; }
        if (!stream?.user_id || !await chatReads.soundByCommand(stream.user_id, scmd)) return false;
        await delivery.event({ kind: 'stream', id: bridge.streamId }, {
            type: 'channel-sound', streamId: bridge.streamId, command: scmd, args: parts.slice(1).map((a) => a.slice(0, 120)).slice(0, 20),
            relay: { username: prefixedUsername, role: 'external', profile_color: color, avatar_url: extras.avatar_url || null, sourcePlatform: bridge.platform },
        });
        return true;
    }

    async _deliverToChat(delivery, bridge, username, prefixedUsername, color, extras, message) {
        // A channel's !sound commands (and the ones with a picture) work for Twitch, Kick and YouTube chatters too, as
        // they do for OpenVibe accounts (12-16, the owner: "users on other platforms … can't use emotes or sound
        // commands"). A registered !sound is played by Chat, attributed to the relayed name, and its
        // raw "!cmd" text is not mirrored as well — the same as a native chatter.
        if (await this._relaySoundCommand(delivery, bridge, prefixedUsername, color, extras, message)) return;
        let first = false;
        let welcomeKey = null;
        try {
            const stream = await db.getStreamById(bridge.streamId);
            const chatterKey = `ext:${prefixedUsername}`;
            if (stream?.user_id) {
                welcomeKey = `${stream.user_id}:${chatterKey}`;
                first = await chatReads.firstChat(stream.user_id, chatterKey);
                if (first && welcomedRelayUsers.has(welcomeKey)) first = false;
            }
        } catch { /* non-critical — no welcome rather than a wrong one */ }
        await delivery.moderate('relay-record', { platform: bridge.platform, username });
        delivery.after(delivery.message({
            stream_id: bridge.streamId, username: prefixedUsername, message, message_type: 'chat', is_global: false,
            source_platform: bridge.platform, mirror: true, owns_channel: extras.ownsChannel === true ? true : undefined,
            frame: { role: 'external', profile_color: color, avatar_url: extras.avatar_url || undefined },
            tts: { identity_key: `${bridge.platform}:${prefixedUsername}` },
        }), (id) => this._relayFollowUps(bridge, username, prefixedUsername, message, extras, id));
        this._relayStageWord(bridge, username, message).catch(() => { /* the game misses one move */ });
        if (first) {
            if (welcomedRelayUsers.size >= WELCOMED_MAX) welcomedRelayUsers.clear();
            welcomedRelayUsers.add(welcomeKey);
            chatReads.invalidate(`fc:${welcomeKey}`);   // Chat's cached `first` answer is about to be stale
            await delivery.event({ kind: 'stream', id: bridge.streamId }, {
                type: 'system',
                message: `Welcome ${username} from ${PLATFORM_LABELS[bridge.platform] || bridge.platform}! 👋`,
                timestamp: new Date().toISOString(),
            });
        }
    }

    // ── Twitch IRC ────────────────────────────────────────────

    _connectTwitch(bridge) {
        if (bridge.stopped) return;

        const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
        bridge.ws = ws;

        ws.on('open', () => {
            bridge.reconnectDelay = RECONNECT_BASE_MS;
            // Anonymous read-only connection
            ws.send('NICK justinfan' + Math.floor(Math.random() * 99999 + 1));
            ws.send('CAP REQ :twitch.tv/tags');
            ws.send(`JOIN #${bridge.channelName}`);
            console.log(`[ChatRelay] Twitch: Connected to #${bridge.channelName} for stream ${bridge.streamId}`);
        });

        ws.on('message', (raw) => {
            const data = raw.toString();
            const lines = data.split('\r\n').filter(Boolean);

            for (const line of lines) {
                // Respond to PING to stay connected
                if (line.startsWith('PING')) {
                    ws.send('PONG :tmi.twitch.tv');
                    continue;
                }

                // Parse PRIVMSG (with optional tags prefix)
                const match = line.match(
                    /^(?:@(\S+)\s)?:(\w+)!\w+@\w+\.tmi\.twitch\.tv\s+PRIVMSG\s+#(\w+)\s+:(.+)$/
                );
                if (match) {
                    const [, tagsStr, username, , message] = match;

                    // Parse display-name from tags if available
                    let displayName = username;
                    let broadcaster = false;
                    let platformMessageId;
                    if (tagsStr) {
                        const dnMatch = tagsStr.match(/display-name=([^;]*)/);
                        if (dnMatch && dnMatch[1]) displayName = dnMatch[1];
                        platformMessageId = /(?:^|;)id=([^;]+)/.exec(tagsStr)?.[1];
                        const badges = /(?:^|;)badges=([^;]*)/.exec(tagsStr);
                        broadcaster = !!badges && badges[1].split(',').some((b) => b.startsWith('broadcaster/'));
                    }

                    // The login (IRC prefix) and Twitch's broadcaster badge say who owns the room; the display name never does.
                    this._broadcastMessage(bridge, displayName, message, { owner: { badge: broadcaster, login: username }, platformMessageId }).catch(e => console.warn('[ChatRelay] Twitch message:', e.message));
                }
            }
        });

        ws.on('close', () => {
            if (bridge.stopped) return;
            console.log(`[ChatRelay] Twitch: Disconnected from #${bridge.channelName} — reconnecting`);
            this._scheduleReconnect(bridge, (b) => this._connectTwitch(b));
        });

        ws.on('error', (err) => {
            console.warn(`[ChatRelay] Twitch error for #${bridge.channelName}:`, err.message);
        });

        bridge.disconnect = () => {
            bridge.stopped = true;
            clearTimeout(bridge.reconnectTimer);
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                try { ws.close(1000); } catch {}
            }
            bridge.ws = null;
        };
    }

    // ── Kick (Pusher Protocol) ────────────────────────────────

    async _connectKick(bridge) {
        if (bridge.stopped) return;

        if (bridge.streamStartedAt == null) {
            try { bridge.streamStartedAt = (await db.getStreamById(bridge.streamId))?.started_at; } catch { /* relay chat still works */ }
            if (bridge.stopped) return;
        }

        // Step 1: Resolve chatroom ID (and channel ID for viewer-count) — use pre-parsed from URL, or try API
        let chatroomId = bridge.chatroomId;
        if (!chatroomId) {
            try {
                const info = await this._getKickChannelInfo(bridge.channelName);
                chatroomId = info.chatroomId;
                bridge.chatroomId = chatroomId; // cache for reconnects
                // Auto-resolve kickChannelId if not provided in URL
                if (!bridge.kickChannelId && info.kickChannelId) {
                    bridge.kickChannelId = info.kickChannelId;
                    console.log(`[ChatRelay] Kick: Auto-resolved channel ID ${info.kickChannelId} for ${bridge.channelName}`);
                }
            } catch (err) {
                // Kick API is Cloudflare-blocked from servers — slug subscriptions won't receive messages.
                // The broadcast UI auto-detects the chatroom ID from the user's browser and appends ?chatroom=ID.
                // If that didn't happen, log a clear error so the user knows to fix it.
                console.error(`[ChatRelay] Kick: Cannot resolve chatroom ID for ${bridge.channelName} (${err.message}). ` +
                    `Chat relay will NOT work. Edit the Kick destination and re-save to auto-detect the chatroom ID, ` +
                    `or manually add ?chatroom=ID to the Channel URL.`);
                return; // Don't connect — slug subscriptions silently fail
            }
        }

        if (bridge.stopped) return;

        // Step 2: Connect to Pusher with the key and cluster Kick names today
        const pusher = await this._kickPusherConfig(bridge);
        if (bridge.stopped) return;
        const wsUrl = `wss://ws-${pusher.cluster}.pusher.com/app/${pusher.key}?protocol=7&client=js&version=8.4.0-rc2&flash=false`;
        const ws = new WebSocket(wsUrl);
        bridge.ws = ws;

        let pingInterval = null;

        ws.on('open', () => {
            bridge.reconnectDelay = RECONNECT_BASE_MS;
        });

        ws.on('message', (raw) => {
            const msg = safeJsonParse(raw.toString());
            if (!msg) return;

            switch (msg.event) {
                case 'pusher:connection_established': {
                    // Subscribe to the chatroom for chat messages
                    ws.send(JSON.stringify({
                        event: 'pusher:subscribe',
                        data: { channel: `chatrooms.${chatroomId}.v2` },
                    }));
                    // Subscribe to the channel for viewer count events (if we have the channel ID)
                    if (bridge.kickChannelId) {
                        ws.send(JSON.stringify({
                            event: 'pusher:subscribe',
                            data: { channel: `channel.${bridge.kickChannelId}` },
                        }));
                    }
                    console.log(`[ChatRelay] Kick: Connected to ${bridge.channelName} (room ${chatroomId}${bridge.kickChannelId ? ', ch ' + bridge.kickChannelId : ''}) for stream ${bridge.streamId}`);

                    // Keep-alive pings
                    const connData = safeJsonParse(msg.data);
                    const timeout = connData?.activity_timeout || 120;
                    pingInterval = setInterval(() => {
                        if (ws.readyState === WebSocket.OPEN) {
                            ws.send(JSON.stringify({ event: 'pusher:ping', data: {} }));
                        }
                    }, (timeout - 10) * 1000);
                    break;
                }

                case 'pusher_internal:subscription_succeeded': {
                    const subChannel = msg.channel || '';
                    console.log(`[ChatRelay] Kick: Subscription confirmed for ${subChannel}`);
                    break;
                }

                case 'pusher:error': {
                    const errData = safeJsonParse(msg.data) || msg.data;
                    // 4001: the app key is not in this cluster — Kick moved it; ask again before the reconnect.
                    if (errData && errData.code === 4001) this._kickPusher = null;
                    console.warn(`[ChatRelay] Kick: Pusher error for ${bridge.channelName}: ${errData && errData.code ? `${errData.code} ${errData.message || ''}` : JSON.stringify(errData)}`);
                    break;
                }

                case 'App\\Events\\ChatMessageEvent': {
                    const payload = safeJsonParse(msg.data);
                    if (!payload?.sender?.username || !payload?.content) break;

                    const badges = Array.isArray(payload.sender.identity?.badges) ? payload.sender.identity.badges : [];
                    const owner = { badge: badges.some((b) => b && b.type === 'broadcaster'), login: typeof payload.sender.slug === 'string' ? payload.sender.slug : null };
                    this._broadcastMessage(bridge, payload.sender.username, payload.content, { owner, platformMessageId: payload.id }).catch(e => console.warn('[ChatRelay] Kick message:', e.message));
                    break;
                }

                // Kick Pusher viewer count events on channel.{id}
                case 'App\\Events\\LivestreamUpdated':
                case 'App\\Events\\StreamerIsLive': {
                    const payload = safeJsonParse(msg.data);
                    const count = payload?.viewer_count ?? payload?.livestream?.viewer_count ?? null;
                    this._noteKickViewerEvent(bridge, count, true, payload?.livestream || payload);
                    break;
                }

                case 'App\\Events\\StopStreamBroadcast': {
                    const payload = safeJsonParse(msg.data);
                    this._noteKickViewerEvent(bridge, 0, false, payload?.livestream || payload);
                    break;
                }

                default: {
                    // Log unknown channel.* events for discovery (only from the channel subscription)
                    if (msg.channel && msg.channel.startsWith('channel.') && msg.event && !msg.event.startsWith('pusher')) {
                        const payload = safeJsonParse(msg.data);
                        const count = payload?.viewer_count ?? payload?.viewers ?? payload?.livestream?.viewer_count;
                        if (count != null && bridge.platformLive === true) {
                            this._noteKickViewerEvent(bridge, count, true, payload?.livestream || payload);
                        }
                        console.log(`[ChatRelay] Kick channel event: ${msg.event} (viewers: ${count ?? 'N/A'}) for ${bridge.channelName}`);
                    }
                    break;
                }
            }
        });

        ws.on('close', () => {
            clearInterval(pingInterval);
            // Clear stale viewer count on disconnect so polling doesn't serve outdated data
            bridge.viewerCount = null;
            if (bridge.stopped) return;
            console.log(`[ChatRelay] Kick: Disconnected from ${bridge.channelName} — reconnecting`);
            this._scheduleReconnect(bridge, (b) => this._connectKick(b));
        });

        ws.on('error', (err) => {
            console.warn(`[ChatRelay] Kick error for ${bridge.channelName}:`, err.message);
        });

        bridge.disconnect = () => {
            bridge.stopped = true;
            clearInterval(pingInterval);
            clearTimeout(bridge.reconnectTimer);
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                try { ws.close(1000); } catch {}
            }
            bridge.ws = null;
        };
    }

    /**
     * Fetch the chatroom ID (and channel ID) for a Kick channel.
     * @param {string} channelName - Kick channel slug
     * @returns {Promise<{chatroomId: number, kickChannelId: number|null}>}
     */
    /**
     * Kick's current Pusher credentials ({ key, cluster }), as web.kick.com hands them to its own web client when the
     * client accepts only Pusher; cached six hours, the fallback when the request fails or answers something else.
     */
    async _kickPusherConfig(bridge) {
        const now = Date.now();
        if (this._kickPusher && now - this._kickPusher.at < KICK_PUSHER_TTL_MS) return this._kickPusher;
        const channelId = bridge && bridge.kickChannelId;
        const url = channelId ? `https://web.kick.com/api/v1/realtime/channels/${encodeURIComponent(channelId)}/chat/connection` : 'https://web.kick.com/api/v1/realtime/connection';
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json', Accept: 'application/json', 'x-app-platform': 'web',
                    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
                },
                body: JSON.stringify({ client: { id: require('crypto').randomUUID(), type: 'web' }, capabilities: { accepted_providers: [{ provider: 'pusher' }] } }),
                signal: AbortSignal.timeout(10000),
            });
            const body = await res.json().catch(() => null);
            const conn = res.ok && body && body.data && Array.isArray(body.data.connections) ? body.data.connections.find((c) => c && c.provider === 'pusher') : null;
            const c = conn && conn.credentials;
            if (c && /^[a-f0-9]{16,40}$/.test(String(c.app_key)) && /^[a-z0-9-]{2,20}$/.test(String(c.cluster))) {
                if (!this._kickPusher || this._kickPusher.key !== c.app_key) console.log(`[ChatRelay] Kick: Pusher key ${String(c.app_key).slice(0, 6)}… on ${c.cluster}`);
                this._kickPusher = { key: c.app_key, cluster: c.cluster, at: now };
                return this._kickPusher;
            }
            console.warn(`[ChatRelay] Kick: realtime connection answered ${res.status} without Pusher credentials; using the last known key`);
        } catch (err) {
            console.warn(`[ChatRelay] Kick: could not ask for Pusher credentials (${err.message}); using the last known key`);
        }
        return { ...(this._kickPusher || KICK_PUSHER_FALLBACK), at: now };
    }

    async _getKickChannelInfo(channelName) {
        const slug = String(channelName || '').toLowerCase();
        try {
            const info = await new Promise((resolve, reject) => {
                const req = https.get(`https://kick.com/api/v2/channels/${channelName}`, {
                    headers: {
                        'Accept': 'application/json',
                        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    },
                    timeout: 10000,
                }, (res) => {
                    let data = '';
                    res.on('data', (chunk) => { data += chunk; });
                    res.on('end', () => {
                        if (res.statusCode >= 400) {
                            return reject(new Error(`Kick API returned ${res.statusCode}`));
                        }
                        const parsed = safeJsonParse(data);
                        if (!parsed?.chatroom?.id) {
                            return reject(new Error('No chatroom ID found in Kick API response'));
                        }
                        resolve({
                            chatroomId: parsed.chatroom.id,
                            kickChannelId: (typeof parsed.id === 'number') ? parsed.id : null,
                        });
                    });
                });
                req.on('error', reject);
                req.on('timeout', () => req.destroy(new Error('Kick API request timed out')));
            });
            // Persist so future go-lives reuse it even when Kick's API is blocked.
            try { await db.setKickChannelCache(slug, info.chatroomId, info.kickChannelId); } catch { /* */ }
            return info;
        } catch (err) {
            // Cloudflare-blocked / transient failure — reuse a previously-resolved id
            // (the chatroom id is stable per channel, so a cached hit is authoritative).
            try {
                const cached = await db.getKickChannelCache(slug);
                if (cached?.chatroom_id) {
                    console.log(`[ChatRelay] Kick: Using cached chatroom id ${cached.chatroom_id} for ${slug} (live API failed: ${err.message})`);
                    return { chatroomId: cached.chatroom_id, kickChannelId: cached.kick_channel_id || null };
                }
            } catch { /* */ }
            throw err;
        }
    }

    // ── YouTube Live Chat (Scraping approach — no API key needed) ──

    /**
     * Official YouTube liveChat API path (used when the streamer linked YouTube via
     * OAuth — reliable, unlike page scraping which YouTube blocks). Returns true if
     * it took ownership of the bridge (connection exists), false to fall back.
     */
    async _connectYouTubeApi(bridge) {
        if (bridge.stopped) return false;
        let userId = null;
        try { const s = await db.getStreamById(bridge.streamId); userId = s && s.user_id; } catch { /* */ }
        if (!userId) return false;
        const conn = await db.getPlatformConnection(userId, 'youtube');
        if (!conn || !conn.access_token) return false;

        const platformOAuth = require('./platform-oauth');
        const token = await platformOAuth.getValidAccessToken(conn);
        if (!token) return false;
        const H = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
        // These reads share the SAME per-project YouTube quota as broadcast creation, so meter
        // them into the global governor and back off (slower re-resolve + poll) as it fills up.
        const noteUnit = (n) => { try { platformOAuth.ytQuotaNote && platformOAuth.ytQuotaNote(n); } catch { /* */ } };
        const quotaPressure = () => { try { return (platformOAuth.ytQuotaPressure && platformOAuth.ytQuotaPressure()) || 0; } catch { return 0; } };

        // Resolve the CURRENT live broadcast's liveChatId. A reconnect (or a flaky stream)
        // makes YouTube spin up a FRESH broadcast + chat each time, so pick the most
        // recently-started active broadcast ("newest wins") rather than the first one — that
        // avoids locking onto a stale broadcast that still lists as 'active' while viewers
        // (and the actual restream) are on a newer one.
        const findLiveChatId = async () => {
            let best = null; // { liveChatId, started }
            for (const status of ['active', 'upcoming']) {
                try {
                    noteUnit(1);
                    const r = await fetch(`https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=${status}&broadcastType=all&maxResults=20`, { headers: H });
                    if (r.ok) {
                        const j = await r.json();
                        for (const b of (j.items || [])) {
                            const lc = b.snippet && b.snippet.liveChatId;
                            if (!lc) continue;
                            const s = b.snippet;
                            const started = Date.parse(s.actualStartTime || s.scheduledStartTime || s.publishedAt || '') || 0;
                            if (!best || started > best.started) best = { liveChatId: lc, started };
                        }
                    }
                } catch { /* try next status */ }
                if (best && status === 'active') break; // an active broadcast beats an upcoming one
            }
            return best && best.liveChatId;
        };

        let liveChatId = await findLiveChatId();
        if (!liveChatId) {
            // Linked but no live chat yet — retry, but BACK OFF. Each attempt spends 2
            // liveBroadcasts.list calls; a flat 15s retry runs forever (≈480 units/hr)
            // when a broadcast never gets a live chat — e.g. while the YouTube Data API
            // quota is exhausted — which silently keeps the quota drained. Back off
            // 15s→30s→1m→2m→5m (cap) so a stuck channel can't burn the daily quota.
            bridge._ytDiscoveryAttempts = (bridge._ytDiscoveryAttempts || 0) + 1;
            const delay = Math.min(15000 * Math.pow(2, bridge._ytDiscoveryAttempts - 1), 300000);
            if (!bridge.stopped) bridge.reconnectTimer = setTimeout(() => this._connectYouTubeApi(bridge).catch(() => {}), delay);
            return true;
        }
        bridge._ytDiscoveryAttempts = 0; // found a live chat — reset backoff

        console.log(`[ChatRelay] YouTube: using official liveChat API for stream ${bridge.streamId} (chat ${liveChatId})`);
        bridge._ytPageToken = undefined;
        bridge._ytFirstPoll = true; // skip the initial backlog; only relay new messages

        // Periodically re-resolve the live chat. If the stream reconnected and YouTube rotated
        // to a new broadcast/chat, follow it — otherwise the relay silently polls a dead chat
        // (only a hard 403/404 would trigger a re-resolve, and a stale broadcast can keep
        // returning empty 200s forever). Cheap: one list call at a slow cadence.
        clearTimeout(bridge._ytResolveTimer);
        const scheduleResolve = () => {
            if (bridge.stopped) return;
            // Slow the re-resolve as quota fills (it's just rotation-following, not latency
            // critical): 90s normally, 5m when quota's getting tight, and skip the list entirely
            // near the ceiling.
            const pr = quotaPressure();
            const delay = pr >= 0.85 ? 600000 : pr >= 0.6 ? 300000 : 90000;
            bridge._ytResolveTimer = setTimeout(async () => {
                if (bridge.stopped) return;
                if (quotaPressure() < 0.85) {
                    try {
                        const current = await findLiveChatId();
                        if (current && current !== liveChatId) {
                            console.log(`[ChatRelay] YouTube: live chat rotated for stream ${bridge.streamId} to ${current}`);
                            liveChatId = current;
                            bridge._ytPageToken = undefined;
                            bridge._ytFirstPoll = true; // don't dump the new chat's backlog
                        }
                    } catch { /* keep the current chat */ }
                }
                scheduleResolve();
            }, delay);
        };
        scheduleResolve();

        const poll = async () => {
            if (bridge.stopped) return;
            try {
                const url = new URL('https://www.googleapis.com/youtube/v3/liveChat/messages');
                url.searchParams.set('liveChatId', liveChatId);
                url.searchParams.set('part', 'snippet,authorDetails');
                url.searchParams.set('maxResults', '200');
                if (bridge._ytPageToken) url.searchParams.set('pageToken', bridge._ytPageToken);
                noteUnit(1);
                const r = await fetch(url, { headers: H });
                if (!r.ok) {
                    if (r.status === 403 || r.status === 404) {
                        // Chat ended / access lost — try to re-resolve after a delay.
                        if (!bridge.stopped) bridge.reconnectTimer = setTimeout(() => this._connectYouTubeApi(bridge).catch(() => {}), 20000);
                        return;
                    }
                    if (!bridge.stopped) bridge.pollTimer = setTimeout(() => poll().catch(e => console.warn('[ChatRelay] YouTube poll:', e.message)), 5000);
                    return;
                }
                const j = await r.json();
                bridge._ytPageToken = j.nextPageToken;
                if (!bridge._ytFirstPoll) {
                    for (const it of (j.items || [])) {
                        const name = it.authorDetails && it.authorDetails.displayName;
                        const sn = it.snippet || {};
                        const text = sn.displayMessage || (sn.textMessageDetails && sn.textMessageDetails.messageText);
                        if (name && text) await this._broadcastMessage(bridge, name, text, { owner: { badge: it.authorDetails.isChatOwner === true }, platformMessageId: it.id });
                    }
                }
                bridge._ytFirstPoll = false;
                // Poll cadence follows YouTube's hint, but we RAISE the floor as quota fills so a
                // long-running chat poll can't drain the shared project quota. Slightly laggier
                // relayed chat under pressure beats the relay 403ing for everyone.
                const pr = quotaPressure();
                const floor = pr >= 0.85 ? 20000 : pr >= 0.6 ? 12000 : 2500;
                const cap = pr >= 0.6 ? 30000 : 15000;
                const interval = Math.max(floor, Math.min(cap, j.pollingIntervalMillis || 5000));
                if (!bridge.stopped) bridge.pollTimer = setTimeout(() => poll().catch(e => console.warn('[ChatRelay] YouTube poll:', e.message)), interval);
            } catch (e) {
                if (!bridge.stopped) bridge.pollTimer = setTimeout(() => poll().catch(e => console.warn('[ChatRelay] YouTube poll:', e.message)), 6000);
            }
        };
        poll().catch(e => console.warn('[ChatRelay] YouTube poll:', e.message));
        return true;
    }

    async _connectYouTube(bridge) {
        if (bridge.stopped) return;
        // Prefer the official liveChat API when YouTube is linked (scraping is unreliable).
        try {
            if (await this._connectYouTubeApi(bridge)) return;
        } catch (e) {
            console.warn('[ChatRelay] YouTube API path error, falling back to scrape:', e.message);
        }

        // Track consecutive YouTube failures — give up after 5 to avoid log spam
        if (!bridge._ytFailures) bridge._ytFailures = 0;
        const MAX_YT_FAILURES = 5;

        if (bridge._ytFailures >= MAX_YT_FAILURES) {
            // Only log once when giving up
            if (bridge._ytFailures === MAX_YT_FAILURES) {
                console.warn(`[ChatRelay] YouTube: Giving up on chat relay for stream ${bridge.streamId} after ${MAX_YT_FAILURES} consecutive failures (scraping may be blocked by YouTube)`);
                bridge._ytFailures++; // increment past max so this log only fires once
            }
            return; // Stop retrying
        }

        // YouTube chat relay uses internal API scraping (no API key required).
        // The channel_url can be a video URL or a channel URL.
        // For live streams, we need the video ID to fetch the live chat.
        try {
            const videoId = await this._resolveYouTubeVideoId(bridge.channelName, bridge.channelUrl);
            if (!videoId) {
                bridge._ytFailures++;
                console.warn(`[ChatRelay] YouTube: Could not resolve video ID for ${bridge.channelName} (attempt ${bridge._ytFailures}/${MAX_YT_FAILURES})`);
                this._scheduleReconnect(bridge, (b) => this._connectYouTube(b));
                return;
            }

            if (bridge.stopped) return;

            const chatPageUrl = `https://www.youtube.com/live_chat?v=${videoId}&pbj=1`;
            const html = await this._httpGet(chatPageUrl, {
                'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Accept-Language': 'en-US,en;q=0.9',
            });

            if (bridge.stopped) return;

            // Extract ytInitialData
            const match = html.match(/ytInitialData\s*=\s*({.+?});\s*<\/script>/s);
            if (!match) {
                bridge._ytFailures++;
                console.warn(`[ChatRelay] YouTube: Could not extract ytInitialData for video ${videoId} (attempt ${bridge._ytFailures}/${MAX_YT_FAILURES})`);
                this._scheduleReconnect(bridge, (b) => this._connectYouTube(b));
                return;
            }

            const ytData = safeJsonParse(match[1]);
            const chatContents = ytData?.contents?.liveChatRenderer;
            if (!chatContents) {
                bridge._ytFailures++;
                console.warn(`[ChatRelay] YouTube: No liveChatRenderer found — stream may not be live (attempt ${bridge._ytFailures}/${MAX_YT_FAILURES})`);
                this._scheduleReconnect(bridge, (b) => this._connectYouTube(b));
                return;
            }

            // Get initial continuation token
            const cont = chatContents.continuations?.[0];
            const continuationToken = cont?.invalidationContinuationData?.continuation
                || cont?.timedContinuationData?.continuation;

            if (!continuationToken) {
                bridge._ytFailures++;
                console.warn(`[ChatRelay] YouTube: No continuation token found (attempt ${bridge._ytFailures}/${MAX_YT_FAILURES})`);
                this._scheduleReconnect(bridge, (b) => this._connectYouTube(b));
                return;
            }

            console.log(`[ChatRelay] YouTube: Connected to video ${videoId} for stream ${bridge.streamId}`);
            bridge.reconnectDelay = RECONNECT_BASE_MS;
            bridge._ytFailures = 0; // Reset on successful connection

            // Start polling
            this._pollYouTubeChat(bridge, continuationToken).catch(e => console.warn('[ChatRelay] YouTube chat:', e.message));

        } catch (err) {
            bridge._ytFailures = (bridge._ytFailures || 0) + 1;
            console.warn(`[ChatRelay] YouTube: Setup failed for ${bridge.channelName} (attempt ${bridge._ytFailures}):`, err.message);
            this._scheduleReconnect(bridge, (b) => this._connectYouTube(b));
        }
    }

    async _pollYouTubeChat(bridge, continuationToken) {
        if (bridge.stopped || !continuationToken) return;

        try {
            const res = await this._httpPost('https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?prettyPrint=false', {
                context: {
                    client: { clientName: 'WEB', clientVersion: '2.20250101.00.00' },
                },
                continuation: continuationToken,
            });

            const data = safeJsonParse(res);
            if (!data || bridge.stopped) return;

            const chatActions = data.continuationContents?.liveChatContinuation?.actions || [];
            for (const action of chatActions) {
                const renderer = action.addChatItemAction?.item?.liveChatTextMessageRenderer;
                if (!renderer) continue;

                const username = renderer.authorName?.simpleText || 'YouTube User';
                const messageParts = renderer.message?.runs?.map(r => r.text || '').join('') || '';
                if (messageParts) {
                    const owner = Array.isArray(renderer.authorBadges) && renderer.authorBadges.some((b) => b?.liveChatAuthorBadgeRenderer?.icon?.iconType === 'OWNER');
                    await this._broadcastMessage(bridge, username, messageParts, { owner: { badge: owner }, platformMessageId: renderer.id });
                }
            }

            // Get next continuation
            const nextCont = data.continuationContents?.liveChatContinuation?.continuations?.[0];
            const nextToken = nextCont?.invalidationContinuationData?.continuation
                || nextCont?.timedContinuationData?.continuation;
            const timeoutMs = nextCont?.timedContinuationData?.timeoutMs || 6000;

            if (nextToken && !bridge.stopped) {
                bridge.pollTimer = setTimeout(() => this._pollYouTubeChat(bridge, nextToken).catch(e => console.warn('[ChatRelay] YouTube chat:', e.message)), timeoutMs);
            } else if (!bridge.stopped) {
                console.warn(`[ChatRelay] YouTube: Lost continuation token — reconnecting`);
                this._scheduleReconnect(bridge, (b) => this._connectYouTube(b));
            }
        } catch (err) {
            if (bridge.stopped) return;
            console.warn(`[ChatRelay] YouTube: Poll error:`, err.message);
            this._scheduleReconnect(bridge, (b) => this._connectYouTube(b));
        }
    }

    /**
     * Resolve a YouTube video ID from various URL formats.
     * If the input looks like a video ID already, use it directly.
     * If it's a channel handle (@name), try to find their live stream.
     */
    async _resolveYouTubeVideoId(channelName, channelUrl) {
        // If channelName is already a video ID (11 chars alphanumeric + dash/underscore)
        if (/^[a-zA-Z0-9_-]{11}$/.test(channelName)) {
            return channelName;
        }

        // Try fetching the channel page to find a live stream
        try {
            const url = channelUrl.includes('/watch') || channelUrl.includes('/live')
                ? channelUrl
                : channelUrl.replace(/\/?$/, '/live');
            const html = await this._httpGet(url, {
                'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Accept-Language': 'en-US,en;q=0.9',
            });
            // Look for canonical video URL in the page
            const videoMatch = html.match(/\"videoId\":\"([a-zA-Z0-9_-]{11})\"/);
            if (videoMatch) return videoMatch[1];
            // Also try og:url meta tag
            const ogMatch = html.match(/content="https:\/\/www\.youtube\.com\/watch\?v=([a-zA-Z0-9_-]{11})"/);
            if (ogMatch) return ogMatch[1];
        } catch {}

        return null;
    }

    // ── HTTP Helpers ──────────────────────────────────────────

    _httpGet(url, headers = {}) {
        // Through the egress guard: redirects are followed hop by hop with the public-address rule,
        // and the body is capped (a YouTube live page is ~1MB; an unbounded read was a memory lever).
        return require('../net/egress').fetchText(url, { headers, timeoutMs: 15000, maxBytes: 4 * 1024 * 1024 })
            .then((r) => r.text);
    }

    _httpPost(url, body) {
        return new Promise((resolve, reject) => {
            const jsonBody = JSON.stringify(body);
            const mod = url.startsWith('https') ? https : http;
            const urlObj = new URL(url);
            const req = mod.request({
                hostname: urlObj.hostname,
                port: urlObj.port,
                path: urlObj.pathname + urlObj.search,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(jsonBody),
                    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                },
                timeout: 15000,
            }, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => resolve(data));
            });
            req.on('error', reject);
            req.on('timeout', () => req.destroy(new Error('HTTP request timed out')));
            req.write(jsonBody);
            req.end();
        });
    }
}

module.exports = new ChatRelayService();
