/**
 * Unified Context Service — everything the site already knows, assembled for an LLM.
 *
 * Nothing here runs a new analysis. It reads the stores other jobs keep warm:
 *   stream_timeline_events (live transcript + sounds)   stream_memories (frames)
 *   streams.ai_overview / ai_title                       streamer_overviews
 *   app_state ai_whole_overview_<uid> (combined blurb)
 *   chat (channel + relayed + bot lines, via Chat)        follows / subscriptions / first-chat state
 *   channels (bio, panels) / managed_streams / streams    channel_ai_bots (personas, memories)
 *   ai_viewer_threads (open conversations)
 *
 * Two halves:
 *   STABLE prefix — byte-identical between calls until one of its inputs changes, so the
 *                   provider's prompt cache hits (Anthropic cache_control / OpenAI prefix).
 *                   Never put a timestamp, count or anything live in here.
 *   VOLATILE tail — deltas: only chat newer than `since`, the last N seconds of speech,
 *                   the latest frame description with its age, who is in the delta.
 *
 * The only side effect is optional: `wantFreshFrame` may ask stream-memory-job to capture
 * a frame NOW through its normal pipeline (result lands in stream_memories for everyone).
 */
'use strict';
const crypto = require('crypto');
const db = require('../../db/database');
const chatReads = require('../../chat/chat-reads');
const insightClient = require('../../chat/insight-client');
const soundCaptions = require('../sound-captions');
const viewerPlan = require('./viewer-plan');
const localOnly = require('../viewers/local-only');

function clip(str, n) { return (str == null ? '' : String(str)).replace(/\s+/g, ' ').trim().slice(0, n); }
function clipWords(str, n) { const t = clip(str, n * 8); return t.length > n ? t.slice(0, n).replace(/\s+\S*$/, '') + '…' : t; }
function mmss(sec) { sec = Math.max(0, Math.round(Number(sec) || 0)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; }
function ago(ms) { if (ms == null || !Number.isFinite(ms)) return 'unknown'; const s = Math.round(ms / 1000); if (s < 60) return `${s}s ago`; if (s < 3600) return `${Math.round(s / 60)}m ago`; return `${Math.round(s / 3600)}h ago`; }
/**
 * Parse stored/API timestamps consistently in UTC: SQL ('YYYY-MM-DD HH:MM:SS'), ISO (naive ISO is UTC),
 * or numeric epoch (seconds or milliseconds). Returns epoch ms or null for anything unparseable.
 */
function parseTs(v) {
    if (v == null || v === '') return null;
    if (v instanceof Date) return isNaN(v.getTime()) ? null : v.getTime();
    if (typeof v === 'number') {
        if (!Number.isFinite(v)) return null;
        return Math.abs(v) < 1e11 ? Math.round(v * 1000) : v;
    }
    const raw = String(v).trim();
    if (!raw) return null;
    if (/^\d+(\.\d+)?$/.test(raw)) {
        const n = Number(raw);
        if (!Number.isFinite(n)) return null;
        return Math.abs(n) < 1e11 ? Math.round(n * 1000) : n;
    }
    let t = raw;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(t)) t = t.replace(' ', 'T');
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) t += 'Z';
    else if (/^\d{4}-\d{2}-\d{2}$/.test(t)) t += 'T00:00:00Z';
    const d = new Date(t);
    return isNaN(d.getTime()) ? null : d.getTime();
}
function hash(s) { return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16); }

// Whisper emits markers on silence/noise; never show them to the model.
function scrubSpeech(text) {
    return String(text || '')
        .replace(/[<>]{2,}/g, ' ')
        .replace(/[\[(][^\])]*[\])]/g, ' ')
        .replace(/\b(thanks? for watching|subscribe to my channel)\b[.!]?/gi, ' ')
        .replace(/\s+/g, ' ').trim();
}
function hasWords(t) { return /[a-z0-9]{2,}/i.test(t || ''); }

// ── Stable prefix blocks ──────────────────────────────────────
async function streamerBlock(userId) {
    const parts = [];
    // The overview as the channel page shows it (media-proxy/hidden-streams.js overviewShown): none while it may tell of a
    // stream that is hidden now, or when the streamer hid it. The combined blurb is written from that overview (only one
    // with both halves is stored, ai/chat-ai-routes.js), so it goes with it; a failed read sends neither.
    let ov = null;
    try { ov = await require('../../media-proxy/hidden-streams').overviewShown(userId); } catch { ov = null; }
    if (ov && (ov.overview_short || ov.overview)) parts.push(clip(ov.overview_short || ov.overview, 700));
    if (ov) {
        try {
            let w = await db.getState(`ai_whole_overview_${userId}`);
            if (typeof w === 'string' && /^\s*\{/.test(w)) { try { w = JSON.parse(w); } catch { /* keep string */ } }
            const t = w && typeof w === 'object' ? w.text : w;
            if (t && typeof t === 'string') parts.push(clip(t, 400));
        } catch { /* */ }
    }
    try {
        const ch = await db.getChannelByUserId(userId);
        if (ch) {
            if (ch.description) parts.push(`Channel bio: ${clip(ch.description, 240)}`);
            let panels = []; try { panels = JSON.parse(ch.panels || '[]'); } catch { /* */ }
            const titles = (panels || []).map(p => p && (p.title || p.name)).filter(Boolean).slice(0, 4);
            if (titles.length) parts.push(`Channel panels: ${titles.map(t => clip(t, 40)).join(' · ')}`);
        }
    } catch { /* */ }
    return parts.join('\n');
}
// 12-19 (the owner: the AI viewers must be much better than ailala, a chat bot that answered "wtf is this platform" and
// "what's your kick" for newcomers): the host answers such questions from facts only: what the site is, the streamer's
// page here, and their own channels elsewhere for THIS stream. A channel is offered only when it is verified and whole:
//   - a destination of this stream's slot (a legacy session: the unbound ones), enabled, on Twitch, Kick or YouTube;
//   - linked by the platform's own sign-in (connection_id → the streamer's platform_connections row), with the same
//     address the platform gave at sign-in: a hand-typed or later-edited address is the streamer's claim, not a fact;
//   - an https address on that platform's own host with a channel path, no credentials, port, query or fragment;
//     never cut short (a link too long is left out, not truncated). Never a stream key or an ingest address.
const CHANNEL_HOSTS = {
    twitch: { hosts: ['twitch.tv', 'www.twitch.tv'], path: /^\/[A-Za-z0-9_]{1,25}$/ },
    kick: { hosts: ['kick.com', 'www.kick.com'], path: /^\/[A-Za-z0-9_-]{1,40}$/ },
    youtube: { hosts: ['youtube.com', 'www.youtube.com'], path: /^\/(?:@[A-Za-z0-9._%-]{1,150}|channel\/UC[A-Za-z0-9_-]{22})$/ },
};
const MAX_LINK = 200;
/** The public channel address for a platform, whole, or null when it is not one. */
function publicChannelUrl(platform, raw) {
    const rule = CHANNEL_HOSTS[platform];
    const text = String(raw == null ? '' : raw);
    if (!rule || !text || text.length > MAX_LINK || /[\s?#]/.test(text)) return null;
    let u;
    try { u = new URL(text); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return null;
    const host = u.hostname.toLowerCase();
    const pathname = u.pathname.replace(/\/$/, '');
    if (!rule.hosts.includes(host) || !rule.path.test(pathname)) return null;
    return `https://${host}${pathname}`;
}
async function verifiedChannels(userId, stream) {
    if (!stream || stream.id == null || Number(stream.user_id) !== Number(userId)) return [];
    const dests = await db.getRestreamDestinationsForSlot(userId, stream.managed_stream_id || null) || [];
    const urls = [];
    for (const d of dests) {
        if (!d || !Number(d.enabled) || !CHANNEL_HOSTS[d.platform] || d.connection_id == null) continue;
        const conn = await db.getPlatformConnection(userId, d.platform);
        if (!conn || Number(conn.id) !== Number(d.connection_id) || Number(conn.user_id) !== Number(userId)) continue;
        if (String(d.channel_url || '') !== String(conn.channel_url || '')) continue;
        const url = publicChannelUrl(d.platform, conn.channel_url);
        if (url && !urls.includes(url)) urls.push(url);
    }
    return urls.slice(0, 6);
}
async function factsBlock(userId, stream) {
    const parts = ['About this site: OpenVibe.Live, a free and open live-streaming site where anyone can go live straight from the browser, nothing to install.'];
    try {
        const u = await db.getUserById(userId);
        if (u && u.username) parts.push(`The streamer's page here: https://openvibe.live/@${encodeURIComponent(u.username)}`);
    } catch { /* */ }
    try {
        const urls = await verifiedChannels(userId, stream);
        if (urls.length) parts.push(`The streamer's own channels on other sites, linked to this stream: ${urls.join(' · ')}`);
    } catch { /* */ }
    return `Facts the host may share when asked (never invent any other link, name or fact):\n${parts.join('\n')}`;
}
// senses false: "Nothing leaves this computer" rests hearing and seeing (viewers/local-only.js). The session's AI title,
// overview and inferred category are the site's rollup of its frame descriptions and speech (stream-memory-job seeds
// the overview with the latest frame description), so only the streamer's own title and pick stay.
function sessionBlock(stream, { senses = true } = {}) {
    if (!stream) return '';
    const parts = [];
    const title = (senses && stream.ai_title) || stream.title;
    const shown = require('../../streaming/category').shownCategory(stream);   // the streamer's pick first
    const cat = senses || !shown.inferred ? shown.category : null;
    const inferred = shown.inferred;
    if (title) parts.push(`Stream title: "${clip(title, 140)}"${cat ? ` (category: ${clip(cat, 40)}${inferred ? ', judged from the stream itself' : ', self-selected'})` : ''}`);
    if (senses && stream.ai_overview) parts.push(`What this session has been about so far: ${clip(stream.ai_overview, 500)}`);
    return parts.join('\n');
}
function rosterBlock(bots, settings, allowedMemories = null) {
    const muted = new Set(((settings.runtime || {}).muted || []).map(x => String(x).toLowerCase()));
    return bots.map(b => {
        let persona = {}, brain = {};
        try { persona = JSON.parse(b.persona_json || '{}'); } catch { /* */ }
        try { brain = JSON.parse(b.brain_json || '{}'); } catch { /* */ }
        const blurb = (persona.character && persona.character.blurb) || 'a regular viewer';
        const style = (persona.style && persona.style.rules) || 'casual, short';
        const identity = persona.identity || brain.identity || '';
        const memory = !allowedMemories || allowedMemories.has(b.id) ? (brain.memory || '') : '';
        const flags = [];
        if (muted.has(String(b.username).toLowerCase())) flags.push('MUTED — never speaks');
        if (persona.tts === false) flags.push('no tts');
        return `- ${b.username}: ${clip(blurb, 160)}. Style: ${clip(style, 100)}.${identity ? ` About them: ${clip(identity, 240)}.` : ''}${memory ? ` Remembers: ${clip(memory, 300)}` : ''}${flags.length ? ` [${flags.join(', ')}]` : ''}`;
    }).join('\n');
}

/**
 * The channel memory as saved now, read for every prompt (one row), not the worker's copy: the fold clears a withdrawn
 * one (and its sources) only in the database, and saves a newer one there, so the worker's copy would bring the old
 * one back. A channel without its own key inherits the admin's site-wide default (as getSettings resolves it); an
 * explicitly cleared one stays empty. An unreadable row sends no channel memory.
 * → { ok, memory, ids } (ids: the past-stream sources the memory was built from; the site default has none)
 */
async function savedChannel(userId) {
    const ps = require('../viewers/past-streams');
    try {
        const cfg = await db.getChannelAiConfig(userId);
        const raw = JSON.parse((cfg && cfg.settings_json) || '{}') || {};
        const saved = await require('../viewers/settings').savedChannelMemory(raw);
        const memory = saved.memory || '';
        return { ok: true, memory, ids: memory && saved.own ? ps.sourceIds(raw.past_stream_ids) : [] };
    } catch { return { ok: false, memory: '', ids: [] }; }
}

/**
 * Stored memories that cite past-stream sources (brain_json.past_stream_ids, settings_json.past_stream_ids) must
 * stop contributing as soon as a source is withdrawn (deleted write-up, hidden/out episode, private audience,
 * opt-out), and a source that cannot be settled keeps its memory out of the prompt too. A local check (no Media
 * call); the fold re-verifies fresh with Media, so a memory with more sources than it checks is never sent.
 * `channel` is savedChannel's answer.
 * → { allowedBots: Set(bot id) | null, channelAllowed, channelMemory, settled }
 */
async function trustedMemories(userId, bots, channel) {
    const ps = require('../viewers/past-streams');
    const botIds = new Map();
    const wanted = new Set();
    for (const b of bots || []) {
        let brain = {}; try { brain = JSON.parse(b.brain_json || '{}'); } catch { /* */ }
        const ids = ps.sourceIds(brain.past_stream_ids);
        botIds.set(b.id, ids);
        for (const id of ids) wanted.add(id);
    }
    const settled = Boolean(channel && channel.ok);
    const channelMemory = settled ? channel.memory : '';
    const channelIds = settled ? channel.ids : [];
    for (const id of channelIds) wanted.add(id);
    if (!wanted.size) return { allowedBots: null, channelAllowed: true, channelMemory, settled };
    let status;
    try { status = await ps.sourceStatus(userId, [...wanted], { localOnly: true }); } catch { status = null; }
    if (!status) status = { eligible: new Set(), withdrawn: new Set(), unknown: new Set(wanted) };
    const allowedBots = new Set();
    // A memory citing more sources than the fold can check with Media (saved before the cap) is not sent: only the
    // fold's Media check can see some withdrawals, and it does not ask about these. The next fold replaces it.
    const trusted = (ids) => !ps.tooManySources(ids) && ps.memoryStatus(ids, status) === 'eligible';
    for (const [id, ids] of botIds) if (trusted(ids)) allowedBots.add(id);
    const channelAllowed = !channelIds.length || trusted(channelIds);
    return { allowedBots, channelAllowed, channelMemory: channelAllowed ? channelMemory : '', settled: settled && !status.unknown.size };
}

/** How long the memory check above is reused with the cached prefix (a withdrawal reaches live prompts within it). */
const MEMORY_CHECK_MS = 60 * 1000;
/**
 * What the memory check depends on: the channel, its saved memory and that memory's sources (read fresh for every
 * prompt, so a cleared, replaced or newly inherited memory is a new key at once), and each bot's id and recorded sources.
 */
function memoryCheckKey(userId, bots, channel) {
    const parts = [String(userId), channel && channel.ok ? `${hash(channel.memory)}:${JSON.stringify(channel.ids)}` : 'unread'];
    for (const b of bots || []) {
        let brain = {}; try { brain = JSON.parse(b.brain_json || '{}'); } catch { /* */ }
        parts.push(`${b.id}:${JSON.stringify(brain.past_stream_ids == null ? null : brain.past_stream_ids)}`);
    }
    return parts.join('|');
}
/**
 * The memory check, cached with the stable prefix (`cacheHolder.stable.memories`): reused while its inputs are the
 * same, for at most MEMORY_CHECK_MS (and never longer than the prefix itself); cleared with the prefix. An unsettled
 * answer (a failed read) is not reused.
 */
async function memoriesFor(userId, bots, cacheHolder, maxAgeMs) {
    const channel = await savedChannel(userId);
    const key = memoryCheckKey(userId, bots, channel);
    const prev = cacheHolder && cacheHolder.stable && cacheHolder.stable.memories;
    if (prev && prev.key === key && Date.now() - prev.at < Math.min(maxAgeMs, MEMORY_CHECK_MS)) return prev;
    const value = await trustedMemories(userId, bots, channel);
    return { key, at: Date.now(), value, cacheable: value.settled };
}
function rulesBlock(settings) {
    const parts = [];
    if (settings.channel_personality) parts.push(`Channel personality (from the streamer): ${clip(settings.channel_personality, 1200)}`);
    if (settings.tone) parts.push(`Tone: ${clip(settings.tone, 200)}`);
    if (settings.language && settings.language !== 'auto') parts.push(`Language: ${settings.language}`);
    parts.push(`Emote/emoji usage: ${settings.emote_usage || 'some'}.`);
    if (settings.topics) parts.push(`Topics the viewers enjoy: ${clip(settings.topics, 300)}`);
    if (settings.blocklist) parts.push(`Never mention or engage with: ${clip(settings.blocklist, 500)}`);
    if (settings.channel_memory) parts.push(`Shared running bits in this chat: ${clip(settings.channel_memory, 600)}`);
    parts.push(`Lines are at most ${settings.max_words || 18} words.`);
    return parts.join('\n');
}
async function runningBitsBlock(userId) {
    try {
        const closed = await db.getRecentClosedAiViewerThreads(userId, 3);
        if (!closed.length) return '';
        return 'Running bits from earlier streams: ' + closed.map(t => clip(t.topic, 80)).join(' · ');
    } catch { return ''; }
}

/**
 * Build (or reuse) the stable prefix. Returns { text, hash, at }.
 * Cached on `cacheHolder.stable` until its inputs' hash changes or maxAgeMs elapses.
 */
async function stablePrefix({ userId, stream, bots, settings, cacheHolder = null, maxAgeMs = 10 * 60 * 1000 }) {
    const checked = await memoriesFor(userId, bots, cacheHolder, maxAgeMs);
    const memories = checked.value;
    const safeSettings = { ...settings, channel_memory: memories.channelAllowed ? (memories.channelMemory || '') : '' };
    // The session's AI title, overview and inferred category are a rollup of frame descriptions and speech: they enter
    // only while both senses are in use (a sense set to off/Never is not named as sent) and allowed now.
    const senses = !stream || (localOnly.inUse('hear', settings) && localOnly.inUse('see', settings)
        && await localOnly.allowsNow(stream.user_id, 'hear') && await localOnly.allowsNow(stream.user_id, 'see'));
    const session = sessionBlock(stream, { senses });
    const rollup = senses && !!stream && session !== sessionBlock(stream, { senses: false });
    const text = [
        await streamerBlock(userId),
        session,
        await factsBlock(userId, stream),
        `The AI viewers in this chat (${bots.length}):\n${rosterBlock(bots, settings, memories.allowedBots)}`,
        rulesBlock(safeSettings),
        await runningBitsBlock(userId),
    ].filter(Boolean).join('\n\n');
    const h = hash(text);
    const keep = checked.cacheable === false ? null : checked;
    if (cacheHolder && cacheHolder.stable && cacheHolder.stable.hash === h && Date.now() - cacheHolder.stable.at < maxAgeMs) {
        cacheHolder.stable.memories = keep;
        cacheHolder.stable.carries = rollup ? ['hear', 'see'] : [];
        return cacheHolder.stable;
    }
    const out = { text, hash: h, at: Date.now(), memories: keep, carries: rollup ? ['hear', 'see'] : [] };
    if (cacheHolder) cacheHolder.stable = out;
    return out;
}

// ── Volatile blocks ──────────────────────────────────────────
function streamOffsetSec(stream) {
    const started = parseTs(stream && stream.started_at);
    return started ? Math.max(0, Math.round((Date.now() - started) / 1000)) : 0;
}

// The site's speech to text and vision are not the streamer's computer: with "Nothing leaves this computer" on, their
// words and pictures stay out of the context (viewers/local-only.js), checked on the config read now.
async function heardBlock(stream, settings) {
    if (!settings.hear_enabled || !stream) return { text: '', ageMs: null, count: 0, sounds: [] };
    if (!await localOnly.allowsNow(stream.user_id, 'hear')) return { text: '', ageMs: null, count: 0, sounds: [], resting: true };
    const off = streamOffsetSec(stream);
    const from = Math.max(0, off - (settings.hear_window_sec || 90));
    let rows = [];
    try { rows = await db.getTimeline(stream.id, { from, to: off + 5, limit: 80 }) || []; } catch { rows = []; }
    const speech = []; const sounds = [];
    let lastEnd = null;
    for (const r of rows) {
        if (r.kind === 'speech') { const t = scrubSpeech(r.text); if (hasWords(t)) { speech.push(`[${mmss(r.start_sec)}] ${t}`); lastEnd = r.end_sec || r.start_sec; } }
        else if (r.kind === 'sound' && r.label) sounds.push({ label: r.label, start_sec: r.start_sec, confidence: r.confidence });
    }
    // Only tagged sounds above their bar, by tag (sound-captions.evidence); the detector's long tail is mostly wrong.
    const heardSounds = soundCaptions.evidence(sounds, { spanSec: settings.hear_window_sec || 90 }).map((e) => ({ label: e.label, at: e.start_sec, confidence: e.confidence }));
    let text = speech.join('\n');
    if (text.length > 900) text = text.slice(-900).replace(/^[^\[]*/, '');
    const uniqSounds = [...new Set(heardSounds.map(s => s.label))].slice(0, 6);
    const ageMs = lastEnd != null ? Math.max(0, (off - lastEnd) * 1000) : null;
    return { text, ageMs, count: speech.length, sounds: uniqSounds, latestSound: heardSounds.length ? heardSounds[heardSounds.length - 1] : null };
}

// settings: the channel's AI viewer settings; with vision_policy 'off' ("Never") no frame description enters, so the
// panel's words (local-only.describe) can leave pictures unnamed. Without settings (wantFreshFrame) only the switch applies.
async function seenBlock(stream, settings = null) {
    if (!stream) return { text: '', ageMs: null, memoryId: null, tags: [] };
    if (settings && !localOnly.inUse('see', settings)) return { text: '', ageMs: null, memoryId: null, tags: [], off: true };
    if (!await localOnly.allowsNow(stream.user_id, 'see')) return { text: '', ageMs: null, memoryId: null, tags: [], resting: true };
    let m = null;
    try { m = await db.getLatestStreamMemory(stream.id); } catch { m = null; }
    if (!m) return { text: '', ageMs: null, memoryId: null, tags: [] };
    const desc = String(m.description || '').replace(/\s+—\s+heard:.*$/s, '').trim();
    let tags = []; try { tags = JSON.parse(m.tags || '[]'); } catch { tags = []; }
    const off = streamOffsetSec(stream);
    const ageMs = Math.max(0, (off - (m.offset_seconds || 0)) * 1000);
    return { text: clip(desc, 300), ageMs, memoryId: m.id, tags: Array.isArray(tags) ? tags.slice(0, 6) : [] };
}

/** Current stream identity for scoping chat/thread rows: stream id plus its durable broadcast lineage. */
function currentStreamIds(stream) {
    const ids = new Set();
    if (!stream || typeof stream !== 'object') return ids;
    if (stream.id != null && stream.id !== '') ids.add(String(stream.id));
    if (stream.broadcast_id != null && stream.broadcast_id !== '') ids.add(String(stream.broadcast_id));
    return ids;
}
/** Broadcast/busy-session start (current part) in UTC ms; null when missing/unparseable. */
function currentStartMs(stream) {
    if (!stream || typeof stream !== 'object') return null;
    return parseTs(stream.started_at);
}

/**
 * Only rows belonging to this broadcast/stream and this session may reach the director prompt.
 * Chat's channel page is channel-wide (and cached), so a message from an earlier stream, an old
 * part/broadcast, another channel or before the current part started can otherwise be read as
 * current chat. Rows with no/unknown stream_id or timestamp fail closed. A row carrying a
 * channel_user_id must match the channel.
 */
function chatRowInStream(r, stream) {
    if (!r || typeof r !== 'object' || !stream || typeof stream !== 'object') return false;
    const channelUserId = stream.user_id != null ? stream.user_id : stream.userId;
    if (r.channel_user_id != null && channelUserId != null && String(r.channel_user_id) !== String(channelUserId)) return false;
    if (r.stream_id == null || r.stream_id === '') return false;
    const ids = currentStreamIds(stream);
    if (!ids.size || !ids.has(String(r.stream_id))) return false;
    const started = currentStartMs(stream);
    if (started == null) return false;
    const at = parseTs(r.timestamp != null ? r.timestamp : r.created_at);
    if (at == null) return false;
    return at >= started;
}

async function chatDelta(channelUserId, sinceId, { limit = 40, botNames = new Set(), stream = null, excludeIds = null } = {}) {
    let rows = [];
    // The last `limit` lines of the channel come from Chat (or Live's own table when Live runs
    // chat); a synchronous peek answers the cached page, else empty, and warms for the next tick.
    // Scope to the current broadcast/session BEFORE the sinceId/maxId cursor filters, so stale
    // cached rows can never appear in lines/people or advance the chat cursor.
    try {
        const page = await chatReads.channelMessagesPeek(channelUserId, limit, { stream }) || [];
        const currentRows = page.filter((r) => chatRowInStream(r, stream));
        rows = currentRows.filter((r) => Number(r.id) > (sinceId || 0));
    } catch { rows = []; }
    const lines = rows.filter(r => !excludeIds?.has(String(r.id))).map(r => {
        const isBot = r.source_platform === 'ai' || botNames.has(String(r.username || '').toLowerCase());
        const tag = isBot ? ' (AI viewer)' : (r.source_platform && r.source_platform !== 'ai' ? '' : '');
        return { id: r.id, username: r.username, message: clip(r.message, 160), isBot, userId: r.user_id, anonId: r.anon_id, platform: r.source_platform || null, replyTo: r.reply_to_id || null, tag };
    });
    const text = lines.map(l => `${l.username}${l.isBot ? ' (AI viewer)' : ''}: ${l.message}`).join('\n');
    const maxId = rows.reduce((max, r) => Math.max(max, Number(r.id) || 0), Number(sinceId) || 0);
    return { lines, text: text.length > 2500 ? text.slice(-2500) : text, maxId, excluded: rows.length - lines.length };
}

// The global chat-AI overview and each chatter's insight are OpenVibe.Chat's (roadmap T3): read through
// server/chat/insight-client.js, whose peeks answer what is cached and warm it for the next tick.
function moodBlock() {
    const g = insightClient.peekGlobal();
    return g && g.overview ? clip(g.overview, 250) : '';
}

async function personBlock(line, channelUserId, settings) {
    if (!settings.remember_viewers || line.isBot) return '';
    let ins = null;
    if (line.userId) ins = insightClient.peekUser(line.userId);
    else if (line.anonId) ins = insightClient.peekAnon(line.anonId);
    else if (line.platform) {
        const m = String(line.username || '').match(/^\[[^\]]+\]\s*(.+)$/);
        ins = insightClient.peekRelay(line.platform, m ? m[1] : line.username);
    }
    const flags = [];
    try {
        if (line.userId) {
            if (line.userId === channelUserId) flags.push('THE STREAMER');
            else {
                if (await db.isActiveSubscriber(line.userId, channelUserId)) flags.push('subscriber');
                else if (await db.isFollowing(line.userId, channelUserId)) flags.push('follower');
            }
        }
        // stream_first_chats is Chat's; a registered identity is `user:<user_id>` (never the
        // username), a relay one `ext:<prefixed username>`. The welcome flag reads Chat's first-chat
        // read through a sync peek; a cold cache or a Chat outage answers "not first".
        const identity = line.userId ? `user:${line.userId}` : (line.anonId ? `anon:${line.anonId}` : `ext:${line.username}`);
        if (line.userId !== channelUserId && settings.greet_first_timers && await chatReads.firstChatPeek(channelUserId, identity)) flags.push('first time chatting here');
    } catch { /* */ }
    const insight = ins ? clip([ins.overview_24h || ins.overview_alltime, ins.memory].filter(Boolean).join(' — '), 220) : '';
    if (!insight && !flags.length) return '';
    return `- ${line.username}${flags.length ? ` [${flags.join(', ')}]` : ''}${insight ? `: ${insight}` : ''}`;
}

/** Open threads carried into the prompt must belong to this channel, current broadcast/session and start. */
function threadRowInStream(t, stream, channelUserId = null) {
    if (!t || typeof t !== 'object' || !stream || typeof stream !== 'object') return false;
    const channel = channelUserId != null ? channelUserId : (stream.user_id != null ? stream.user_id : stream.userId);
    if (t.channel_user_id != null && channel != null && String(t.channel_user_id) !== String(channel)) return false;
    if (t.stream_id == null || t.stream_id === '') return false;
    const ids = currentStreamIds(stream);
    if (!ids.size || !ids.has(String(t.stream_id))) return false;
    const started = currentStartMs(stream);
    if (started == null) return false;
    const created = parseTs(t.created_at);
    const updated = parseTs(t.updated_at);
    if (created == null && updated == null) return false;
    if (created != null && created < started) return false;
    if (updated != null && updated < started) return false;
    return true;
}

async function threadsBlock(channelUserId, limit, stream = null) {
    let rows = [];
    const lim = limit || 5;
    try {
        if (stream) {
            const scope = {
                ...stream,
                streamId: stream.id,
                broadcastId: stream.broadcast_id,
                startedAt: stream.started_at,
            };
            // Ask for a little more than the final limit so old/pre-start rows cannot crowd
            // current threads out of the channel-wide page, then strictly scope the result.
            rows = await db.getOpenAiViewerThreads(channelUserId, Math.max(lim * 6, 50), scope) || [];
            rows = rows.filter((t) => threadRowInStream(t, stream, channelUserId));
        } else {
            rows = await db.getOpenAiViewerThreads(channelUserId, lim) || [];
        }
    } catch { rows = []; }
    rows = rows.slice(0, lim);
    return {
        rows,
        text: rows.map(t => {
            let who = []; try { who = JSON.parse(t.participants_json || '[]'); } catch { /* */ }
            return `- thread #${t.id} (${t.kind.replace('_', ' to ')}, ${who.join(' & ')}${t.topic ? `, about: ${clip(t.topic, 60)}` : ''}, ${t.turns} turns)${t.last_line ? ` last: ${t.last_line_by}: "${clip(t.last_line, 120)}"` : ''}${t.awaiting ? ` — waiting on ${t.awaiting}` : ''}`;
        }).join('\n'),
    };
}

function viewerCountOf(stream) {
    try { const cs = require('../../chat/chat-delivery'); if (cs && typeof cs.getStreamViewerCount === 'function') return cs.getStreamViewerCount(stream.id); } catch { /* */ }
    return stream && stream.viewer_count != null ? stream.viewer_count : null;
}

/**
 * Assemble the volatile tail.
 * @returns {{ text, hash, changed, chatMaxId, delta, sources }}
 */
async function volatileTail({ userId, stream, settings, sinceChatId = 0, botNames = new Set(), intents = [], mode = 'normal', linesAllowed = 3, botShare = null, budget = null, excludeChatIds = null }) {
    const heard = await heardBlock(stream, settings);
    const seen = await seenBlock(stream, settings);
    const chat = await chatDelta(userId, sinceChatId, { botNames, stream, excludeIds: excludeChatIds });
    const mood = moodBlock();
    const threads = await threadsBlock(userId, settings.max_open_threads || 3, stream);
    const budgetMode = budget && typeof budget === 'object' && typeof budget.mode === 'string' ? budget.mode : mode;
    const people = [];
    const seenNames = new Set();
    for (const l of chat.lines) {
        if (l.isBot || seenNames.has(l.username)) continue;
        seenNames.add(l.username);
        if (people.length >= 6) break;
        const p = await personBlock(l, userId, settings);
        if (p) people.push(p);
    }
    const vc = viewerCountOf(stream);
    const parts = [];
    parts.push(`Now: ${mmss(streamOffsetSec(stream))} into the stream${vc != null ? `, ${vc} viewers` : ''}${stream && stream.title ? `, title "${clip(stream.title, 100)}"` : ''}.`);
    if (heard.text) parts.push(`Heard on stream (last ${settings.hear_window_sec || 90}s, latest speech ${ago(heard.ageMs)}):\n${heard.text}`);
    else if (settings.hear_enabled && !heard.resting) parts.push('Heard on stream: (no speech in the last window)');
    if (heard.sounds.length) parts.push(`Sounds detected: ${heard.sounds.join(', ')}`);
    // The picture's slot stays addressable ('' when nothing is shown): bindScene puts the scene cue's live frame there.
    const seenAt = parts.push(seen.text ? seenLine(seen) : '') - 1;
    if (mood) parts.push(`Site-wide chat mood: ${mood}`);
    parts.push(chat.text ? `New chat since last look:\n${chat.text}` : 'New chat since last look: (nothing new)');
    if (people.length) parts.push(`About the people in that chat:\n${people.join('\n')}`);
    if (threads.text) parts.push(`Open conversations:\n${threads.text}`);
    if (intents.length) parts.push(`Must handle now:\n${intents.map(i => `- ${i.text}`).join('\n')}`);
    parts.push(`Plan budget: mode ${budgetMode}; up to ${linesAllowed} line(s) this pass${botShare != null ? `; bot-to-bot share so far ${Math.round(botShare * 100)}% (target ≤ ${Math.round((settings.bot_to_bot_ratio || 0) * 100)}%)` : ''}.`);
    const text = parts.filter(Boolean).join('\n\n');
    const changeKey = hash([heard.text, seen.memoryId, chat.maxId, intents.map(i => i.text).join('|')].join(''));
    return {
        // Removing a handled intent changes the prompt, not what the stream observed.
        text, hash: changeKey, chatMaxId: chat.maxId,
        observationHash: hash(JSON.stringify([heard.text, heard.sounds, heard.latestSound, seen.memoryId, chat.maxId, threads.text])),
        delta: { newChat: chat.lines.filter(l => !l.isBot).length, newChatAll: chat.lines.length, excludedChat: chat.excluded, speechLines: heard.count, memoryId: seen.memoryId, latestSound: heard.latestSound },
        sources: { heardAgeMs: heard.ageMs, seenAgeMs: seen.ageMs, seenMemoryId: seen.memoryId, chatLines: chat.lines.length, people: people.length, threads: threads.rows.length, mood: !!mood },
        chatLines: chat.lines, threads: threads.rows,
        // The senses whose text is in this tail: the run's "Nothing leaves this computer" fence refuses it once on.
        carries: carriedBy(heard, seen),
        parts, seenAt,
    };
}

/** The tail's "On screen" line for a picture ({ text, tags, ageMs }); '' when it has no words and no tags. */
function seenLine(seen) {
    const tags = seen && Array.isArray(seen.tags) ? seen.tags : [];
    if (!seen || (!seen.text && !tags.length)) return '';
    if (!seen.text) return `On screen (${ago(seen.ageMs)}): [${tags.join(', ')}]`;
    return `On screen (${ago(seen.ageMs)}): ${seen.text}${tags.length ? ` [${tags.join(', ')}]` : ''}`;
}

/**
 * The tail with its picture bound to a scene cue (scene-moments.js): the latest memory by offset may be a cached
 * thumbnail or a recording while the cue is the verified live frame that changed, so a reaction invited by the cue
 * is asked about that frame, never about whatever row happens to be newest. Returns { text, carries }; the cue's
 * words are vision, so 'see' is carried (the local-only fence refuses the run if it was switched on meanwhile).
 */
function bindScene(tail, cue, nowMs = Date.now()) {
    const at = Number(cue && cue.at);
    const line = seenLine({ text: clip(cue && cue.text, 300), tags: Array.isArray(cue && cue.tags) ? cue.tags.slice(0, 6) : [],
        ageMs: Number.isFinite(at) ? Math.max(0, nowMs - at) : null });
    const carries = [...new Set([...(tail.carries || ['hear', 'see']), 'see'])];
    if (Array.isArray(tail.parts) && Number.isInteger(tail.seenAt) && tail.seenAt >= 0 && tail.seenAt < tail.parts.length) {
        const parts = tail.parts.slice();
        parts[tail.seenAt] = line;
        return { text: parts.filter(Boolean).join('\n\n'), carries };
    }
    return { text: line ? `${tail.text}\n\n${line}` : tail.text, carries };
}

/**
 * Cache only the director's own roster/rules, never viewer notes or bot memory harvested from people.
 * With the stream it serves (userId, stream), the host's facts follow (factsBlock: the site, the streamer's page here
 * and only this stream's verified channels), as in the streamer reply's prefix: public facts, nothing heard or seen.
 */
async function viewerPlanPrefix({ userId = null, stream = null, bots, settings, cacheHolder = null }) {
    const plan = viewerPlan.prefix({ bots, settings });
    const text = userId != null ? `${plan}\n\n${await factsBlock(userId, stream)}` : plan;
    const key = hash(text);
    if (cacheHolder?.viewerPlanStable?.hash === key) return cacheHolder.viewerPlanStable;
    // carries: no session rollup, transcript or frame text is in it ("Nothing leaves this computer", local-only.js).
    const out = { text, hash: key, at: Date.now(), carries: [] };
    if (cacheHolder) cacheHolder.viewerPlanStable = out;
    return out;
}

// hearOk: hearing is in use and allowed now ("Nothing leaves this computer" rests the site's speech to text and its
// sounds, viewers/local-only.js); without it neither the transcript nor the Rundown's takes (written from it) enter.
async function viewerPlanAudio(stream, settings, off, hearOk = false) {
    const empty = { transcript: [], lastSpeech: null, latestSound: null };
    if (!hearOk || !stream?.id || settings.hear_enabled !== true || !Number.isFinite(off)) return empty;
    const windowSec = Math.min(60, Number.isFinite(settings.hear_window_sec) && settings.hear_window_sec > 0 ? settings.hear_window_sec : 60);
    const from = Math.max(0, off - windowSec);
    const rows = await db.getTimeline(stream.id, { from, to: off, limit: 80 }).catch(() => []);
    const transcript = [];
    const sounds = [];
    let lastSpeech = null;
    for (const row of rows || []) {
        const start = Number(row.start_sec);
        const end = Number(row.end_sec ?? row.start_sec);
        if (row.start_sec == null || !Number.isFinite(start) || !Number.isFinite(end) || start < from || end < start || end > off) continue;
        if (row.kind === 'speech') {
            const text = clip(scrubSpeech(row.text), 180);
            if (!hasWords(text)) continue;
            transcript.push({ age_sec: Math.floor(off - start), text });
            lastSpeech = Math.max(lastSpeech ?? 0, end);
        } else if (row.kind === 'sound' && row.label) sounds.push({ label: row.label, start_sec: start, confidence: row.confidence });
    }
    const latest = soundCaptions.evidence(sounds, { spanSec: windowSec }).at(-1);
    return { transcript: transcript.slice(-6), lastSpeech, latestSound: latest ? { label: latest.label, at: latest.start_sec, confidence: latest.confidence } : null };
}

// The takes' eligibility query: a window of the stream (selection) or the ids already chosen (the re-checks).
async function eligibleTakes(userId, stream, { from = null, to, ids = null }) {
    // Public changes immediately: use the current owner/share join, never the
    // guest fallback. The recording job stamps its VOD id on takes while the stream
    // is still live, so a linked take stays in only when Live has recorded that the
    // recording is public (rundown_visibility: seeded by the recorder at creation,
    // updated by every visibility change). The slot's or channel's current default
    // is not evidence: it may have changed since the recording was created, so a
    // linked take with no recorded audience is left out. No quotes, speakers or IDs leave.
    // end_sec is an integer column and the stream offset is not: whole seconds only (a fractional bound fails the
    // statement, which would read as "no takes"). A failed read answers null: no take.
    const chosen = Array.isArray(ids) ? ids.filter((id) => Number.isSafeInteger(id) && id > 0) : null;
    if (chosen && !chosen.length) return [];
    return db.all(`
        SELECT rs.id, rt.title AS topic, rs.take, rs.score, COALESCE(rs.vod_id, re.vod_id) AS linked_vod
        FROM rundown_segments rs
        JOIN streams st ON st.id = rs.stream_id AND st.user_id = rs.user_id
            AND st.is_live = 1 AND COALESCE(st.is_nsfw, 0) = 0 AND ${db.listedSql('st')}
        JOIN rundown_topics rt ON rt.id = rs.topic_id AND rt.status = 'live'
        LEFT JOIN channels ch ON ch.user_id = st.user_id
        LEFT JOIN rundown_episodes re ON re.stream_id = st.id
        JOIN shares sh ON sh.service = 'live' AND sh.kind = 'rundown-episode'
            AND sh.resource_id = CAST(st.id AS text) AND sh.audience = 'public'
            AND sh.owner_subject->>'type' = 'user'
        JOIN linked_accounts la ON la.user_id = st.user_id AND la.service = 'network'
            AND la.subject_id = sh.owner_subject->>'id'
        LEFT JOIN rundown_visibility rv ON rv.stream_id = st.id
        WHERE st.id = ? AND st.user_id = ? AND rs.status = 'live'
            AND COALESCE(ch.force_nsfw, 0) = 0
            AND (re.stream_id IS NULL OR (re.user_id = st.user_id AND re.status = 'live'))
            AND (CASE WHEN rv.stream_id IS NOT NULL THEN rv.vod_audience = 'public'
                WHEN rs.vod_id IS NULL AND re.vod_id IS NULL THEN TRUE
                ELSE FALSE END)
            AND NOT EXISTS (SELECT 1 FROM arena_opt_outs ao WHERE ao.user_id = st.user_id)
            AND ${chosen ? `rs.id IN (${chosen.map(() => '?').join(', ')}) AND rs.end_sec <= ?` : 'rs.end_sec BETWEEN ? AND ?'}
        ORDER BY rs.end_sec DESC, rs.id DESC LIMIT 3
    `, [stream.id, userId, ...(chosen ? [...chosen, Math.floor(to)] : [Math.ceil(from), Math.floor(to)])]).then((r) => r || [], () => null);
}

// Every recording a take may have been written from: every part of its stream. A take does not say which lines it was
// written from. The desk gives the AI a whole stretch of the stream's speech, then keeps on the take only the first
// recording of the lines in the take's span, or, when it discarded every line there (a game line, a repeated one, one
// read out from chat), the first recording of the whole stretch (rundown/desk.js keepSegments, Live #1568 review 4): a
// public "Victory!" in the span named the public part while the take was written from private reconnect speech beside
// it. Which lines went in cannot be read back, so every part the stream has is a source: each part the recorder logged
// (stream_history), each recording its speech lines are stamped with, and each its takes and its episode name, as the
// Rundown's own episode is the strictest of its parts (rundown/visibility.js). More parts than MAX_PARTS cannot all be
// asked: no answer, no take. null = the read failed: no take.
const MAX_PARTS = 50;
async function streamParts(stream) {
    const sid = Number(stream.id);
    const rows = await db.all(`
        SELECT vod_id FROM stream_history WHERE stream_id = ? AND kind = 'part' AND vod_id IS NOT NULL
        UNION SELECT vod_id FROM stream_timeline_events WHERE stream_id = ? AND kind = 'speech' AND vod_id IS NOT NULL
        UNION SELECT vod_id FROM rundown_segments WHERE stream_id = ? AND vod_id IS NOT NULL
        UNION SELECT vod_id FROM rundown_episodes WHERE stream_id = ? AND vod_id IS NOT NULL
        LIMIT ${MAX_PARTS + 1}
    `, [sid, sid, sid, sid]).catch(() => null);
    if (!Array.isArray(rows) || rows.length > MAX_PARTS) return null;
    return [...new Set(rows.map((row) => String(row.vod_id)))];
}

// The takes still eligible: the share, episode, audience and opt-out query, then every recording of the stream asked
// of Media, fresh, and then the query again: a share revoked (or an episode hidden, an opt-out) while Media answered
// is seen, never a stale read of before the wait.
async function rundownRows(userId, stream, { from = null, to, ids = null }) {
    const rows = await eligibleTakes(userId, stream, { from, to, ids });
    if (!rows || !rows.length) return [];
    const parts = await streamParts(stream);
    if (!parts) return [];
    // rundown_visibility is one row per stream, and it keeps the audience of the stream's FIRST recorded part
    // (rundown/visibility.js seedVodVisibility): a reconnect's part made private, or a recording changed a moment ago
    // with Media's event still on its way, is not in it. So every recording of the stream, and each take's own link,
    // is asked of Media, fresh, every time (ai/frame-visibility.js, the same rule frames follow); a recording Media
    // does not call public (private, link, people, or no answer) takes every take out.
    const linked = [...new Set([...parts, ...rows.filter((row) => row.linked_vod != null).map((row) => String(row.linked_vod))])];
    const states = new Map();
    if (linked.length) {
        const frames = require('../frame-visibility');
        await Promise.all(linked.map(async (vodId) => {
            let state = 'unknown';
            try { state = await frames.itemNow('vod', vodId); } catch { state = 'unknown'; }
            states.set(vodId, state);
        }));
    }
    if (!linked.every((v) => states.get(v) === 'public')) return [];
    // After Media: the parts read again (one recorded or stamped on a line while Media answered was not asked), then
    // the share and the rest; a take whose recording link changed meanwhile was not checked.
    const later = await streamParts(stream);
    if (!later || later.some((v) => !states.has(v))) return [];
    const again = await eligibleTakes(userId, stream, { to, ids: rows.map((row) => Number(row.id)) });
    if (!again) return [];
    const now = new Map(again.map((row) => [Number(row.id), row]));
    return rows.filter((row) => {
        const fresh = now.get(Number(row.id));
        return fresh && String(fresh.linked_vod ?? '') === String(row.linked_vod ?? '');
    });
}

const rundownGate = (userId, stream, settings, off, hearOk) =>
    hearOk && stream?.id && userId && settings.hear_enabled === true && Number.isFinite(off);

async function viewerPlanRundown(userId, stream, settings, off, hearOk = false) {
    if (!rundownGate(userId, stream, settings, off, hearOk)) return [];
    const rows = await rundownRows(userId, stream, { from: Math.max(0, off - 180), to: off });
    return rows.map((row) => ({
        id: Number(row.id),
        entry: {
            topic: clip(row.topic, 100), take: clip(row.take, 180),
            salience: Number(row.score) >= 1 && Number(row.score) <= 5 ? Number(row.score) / 5 : null,
        },
    })).filter((row) => row.entry.topic);
}

/** A director-only snapshot: human chat stays local (fresh-chat counts only); the roster's own lines may leave. */
// excludeChatIds: chat ids a fast reply owns (engine.js): not counted as new chat, so they never wake a director pass.
async function viewerPlanTail({ userId, stream, settings, bots = [], sinceChatId = 0, intents = [], mode = 'normal', linesAllowed = 3, botShare = null, excludeChatIds = null, now = Date.now() }) {
    const started = viewerPlan.timestamp(stream?.started_at);
    const off = Number.isFinite(started) && now >= started ? (now - started) / 1000 : NaN;
    const peek = chatReads.channelMessagesPeek(userId, 40);
    const rows = Array.isArray(peek) ? peek : [];
    const chat = viewerPlan.chatEvidence({ bots, rows, streamId: stream?.id, started, now });
    const openLimit = settings.max_open_threads ?? 3;
    // Each sense on the channel's config read now (main's gates, local-only.js): a sense that rests or is off adds
    // nothing, not even the frame memory's id that marks a scene change.
    const owner = stream?.user_id ?? userId;
    const hearOk = settings.hear_enabled === true && localOnly.inUse('hear', settings) && await localOnly.allowsNow(owner, 'hear');
    const seeOk = localOnly.inUse('see', settings) && await localOnly.allowsNow(owner, 'see');
    const [audio, picked, seen, open] = await Promise.all([
        viewerPlanAudio(stream, settings, off, hearOk),
        viewerPlanRundown(userId, stream, settings, off, hearOk),
        seeOk && stream?.id ? db.getLatestStreamMemory(stream.id).catch(() => null) : null,
        openLimit > 0 ? db.getOpenAiViewerThreads(userId, openLimit).catch(() => []) : [],
    ]);
    const current = rows.filter((row) => row && Number(row.id) > sinceChatId && stream?.id != null && String(row.stream_id) === String(stream.id));
    const owned = (row) => !!(excludeChatIds && typeof excludeChatIds.has === 'function' && excludeChatIds.has(String(row.id)));
    const fresh = current.filter((row) => !owned(row));
    const excludedChat = current.length - fresh.length;
    const chatMaxId = current.reduce((max, row) => Math.max(max, Number(row.id) || 0), sinceChatId);
    const threads = (open || []).filter((row) => stream?.id != null && String(row.stream_id) === String(stream.id) && row.awaiting).map(() => ({ awaiting: true }));
    const rundown = picked.map((row) => row.entry);
    const data = viewerPlan.payload({
        chat, transcript: audio.transcript, rundown,
        recentSound: settings.react_to_sounds ? audio.latestSound?.label : null, intents, mode, linesAllowed, botShare,
    });
    return {
        data, text: JSON.stringify(data), chatMaxId, threads,
        // Do not change solely because the on-screen age text moved by a second.
        hash: hash(JSON.stringify([audio.transcript.map((r) => r.text), audio.latestSound?.label, seen?.id, chatMaxId, rundown, intents.map((i) => i?.kind)])),
        delta: { newChat: fresh.filter((r) => r.source_platform !== 'ai').length, newChatAll: fresh.length,
            speechLines: audio.transcript.length, memoryId: seen?.id ?? null, latestSound: audio.latestSound, excludedChat },
        sources: { heardAgeMs: audio.lastSpeech == null ? null : Math.max(0, (off - audio.lastSpeech) * 1000),
            rundown: rundown.length, botHistories: chat.bot_prior_lines.length },
        // What the senses allowed when this was built (a highlight, rated on speech and frames, needs both), and what
        // of them is in it: the run's fence refuses it if the switch goes on or a sense goes off before it leaves.
        senses: { hear: hearOk, see: seeOk },
        // The takes again, right before each send (director.plan refreshContext, the 401 retry too): a take whose
        // share was revoked, whose episode was hidden, whose recording turned private (Media, fresh) or whose owner
        // opted out since this tail was built leaves the plan. It only ever narrows, and a failed read keeps none.
        recheck: async (current) => recheckRundown(current, picked, { userId, stream, settings, owner, hearOk, started }),
        carries: [
            ...(audio.transcript.length || audio.latestSound || rundown.length ? ['hear'] : []),
            ...(seen ? ['see'] : []),
        ],
    };
}

/** A tail's data with only the takes that are still eligible now (viewerPlanTail recheck). */
async function recheckRundown(current, picked, { userId, stream, settings, owner, hearOk, started }) {
    if (!current) return null;
    const had = Array.isArray(current.rundown) ? current.rundown : [];
    if (!had.length) return current;
    const off = Number.isFinite(started) && Date.now() >= started ? (Date.now() - started) / 1000 : NaN;
    let still = new Set();
    // The hearing switch read now as well: "Nothing leaves this computer" turned on rests the takes with the speech.
    const hear = hearOk && settings.hear_enabled === true && localOnly.inUse('hear', settings)
        && await localOnly.allowsNow(owner, 'hear').catch(() => false);
    if (rundownGate(userId, stream, settings, off, hear)) {
        const mine = picked.filter((row) => had.includes(row.entry));
        const rows = await rundownRows(userId, stream, { ids: mine.map((row) => row.id), to: off });
        still = new Set(rows.map((row) => Number(row.id)));
    }
    const kept = new Set(picked.filter((row) => still.has(row.id)).map((row) => row.entry));
    return { ...current, rundown: had.filter((entry) => kept.has(entry)) };
}

/** The senses a heardBlock / seenBlock pair put in a prompt (ai-run.js refuses them once the switch is on). */
function carriedBy(heard, seen) {
    const out = [];
    if (heard && (heard.text || (heard.sounds && heard.sounds.length) || heard.latestSound)) out.push('hear');
    if (seen && seen.text) out.push('see');
    return out;
}

// step: the capture's send being checked ('see' or 'hear', see stream-memory-job); a caller's own check may ignore it.
async function guardAllows(check, step) {
    if (check == null) return true;
    if (typeof check !== 'function') return false;
    try { return (await check(step)) === true; } catch { return false; }
}

/**
 * Ask the stream-memory pipeline for a fresh frame analysis if the latest one is older
 * than maxAgeSec. The result is stored in stream_memories for everyone (never a private
 * throwaway vision call). Returns true only when a new analysis was stored (12-19: it used to
 * say true for any started capture, so a disabled pipeline or a frame-less stream logged
 * "fresh frame analyzed"). `meter` names who pays for the vision run this call starts
 * (the AI viewers: their owner's budget or own key); a capture already in flight is shared.
 * A guard passed by the caller is rechecked around every await and forwarded to the shared
 * capture pipeline so revoked/private/budget-blocked work never captures or calls the vision model.
 */
async function wantFreshFrame(stream, { maxAgeSec = 180, allowFfmpeg = true, meter = null, guard = null, authorize = null, signal = null } = {}) {
    if (!stream || signal?.aborted) return false;
    const gated = guard != null || authorize != null;
    const check = typeof guard === 'function' ? guard : (typeof authorize === 'function' ? authorize : (guard != null ? guard : authorize));
    if (gated && !await guardAllows(check)) return false;
    const seen = await seenBlock(stream);
    if (gated && !await guardAllows(check)) return false;
    if (seen.resting || (seen.ageMs != null && seen.ageMs < maxAgeSec * 1000)) return false;
    try {
        const job = require('../stream-memory-job');
        if (typeof job.captureMemoryNow !== 'function') return false;
        // The switch and vision Never, read now and again right before each send of the capture (the switch turned on,
        // or Never chosen, while the frame is grabbed stops it before the site's vision sees it), together with the
        // caller's own check.
        // (Named senseStill, not guard: the contracts check reads guard('<id>') as a service capability.)
        const senseStill = async (key = 'see') => (!gated || await guardAllows(check, key)) && (await localOnly.senseNow(stream.user_id, key)) === true;
        if (!await senseStill('see')) return false;
        return (await job.captureMemoryNow(stream, { allowFfmpeg, reason: 'ai-viewers', meter, guard: senseStill, signal })) === true;
    } catch { return false; }
}

module.exports = { stablePrefix, streamerBlock, publicChannelUrl, volatileTail, bindScene, seenLine, viewerPlanPrefix, viewerPlanTail, wantFreshFrame, heardBlock, seenBlock, carriedBy, chatDelta, chatRowInStream, threadsBlock, threadRowInStream, scrubSpeech, clip, clipWords, ago, mmss, hash, streamOffsetSec, parseTs };
