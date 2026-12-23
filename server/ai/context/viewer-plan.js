'use strict';

// A deliberately separate allow-list for the director. In particular, never
// build its prompt by redacting the old raw-chat/people/vision context string.
const MIN_CHATTERS = 3;
const STYLE_WINDOW_MS = 60_000;
const HISTORY_WINDOW_MS = 300_000;
// These are exactly the qualified source/kind pairs accepted by the Live moment gate.
const MOMENT_KINDS = new Map([
    ['speech', new Set(['question', 'joke', 'exclamation', 'story'])],
    ['audio', new Set(['sound'])],
    ['vision', new Set(['scene_change', 'ocr'])],
    ['chat', new Set(['question', 'mention', 'raid', 'follow'])],
    ['highlight', new Set(['salient'])],
    ['milestone', new Set(['milestone'])],
    ['manual', new Set(['nudge'])],
]);
const MODES = new Set(['normal', 'economy', 'replies_only', 'streamer_only']);
const BOT_HANDLE = /^[a-z0-9_.-]{1,80}$/i;
const clip = (v, n) => typeof v === 'string' ? v.replace(/\s+/gu, ' ').trim().slice(0, n) : '';
const fraction = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? Math.round(v * 100) / 100 : null;
const limitOf = (value) => Number.isFinite(value) ? Math.max(0, Math.min(8, Math.round(value))) : 3;
const id = (x) => x == null ? '' : String(x);

function timestamp(value) {
    if (value instanceof Date) return value.getTime();
    if (typeof value !== 'string') return NaN;
    return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value) ? value.replace(' ', 'T') + 'Z' : value);
}

function participant(row) {
    if (row.user_id) return 'user:' + id(row.user_id);
    if (row.anon_id) return 'anon:' + id(row.anon_id);
    const platform = clip(row.source_platform, 24).toLowerCase();
    const username = clip(row.username, 80).toLowerCase();
    return platform && username ? 'relay:' + platform + ':' + username : '';
}

function sameStream(row, streamId, started, now) {
    if (!row || !streamId || !Number.isFinite(started) || id(row.stream_id) !== id(streamId) || row.message_type !== 'chat') return false;
    const t = timestamp(row.timestamp || row.created_at);
    return Number.isFinite(t) && t >= started && t <= now && t >= now - HISTORY_WINDOW_MS;
}

function rosterEntry(bot) {
    const name = clip(bot && bot.username, 80);
    if (!BOT_HANDLE.test(name)) return null;
    let persona = {};
    try { persona = JSON.parse(bot.persona_json || '{}') || {}; } catch { /* an empty persona is usable */ }
    // A clone's identity is derived from a real chatter's cross-channel overview (roster.js createCloneBot):
    // it never goes into a planning pass. Only an ambient bot's own identity text may.
    const clone = bot.source === 'clone' || bot.cloned_from_ref != null || bot.cloned_from_kind != null;
    return {
        bot: name,
        persona: clip(persona.character?.blurb, 180) || 'casual viewer',
        style: clip(persona.style?.rules, 120) || 'short and casual',
        identity: clone ? undefined : clip(persona.identity, 200) || undefined,
    };
}

function prefix({ bots, settings = {} }) {
    const people = (Array.isArray(bots) ? bots : []).slice(0, 20).map(rosterEntry).filter(Boolean);
    return JSON.stringify({
        bots: people,
        channel: {
            personality: clip(settings.channel_personality, 500) || undefined,
            tone: clip(settings.tone, 160) || undefined,
            language: clip(settings.language, 24) || undefined,
            emotes: clip(settings.emote_usage, 24) || undefined,
            blocklist: clip(settings.blocklist, 500) || undefined,
            max_words: Number.isSafeInteger(settings.max_words) && settings.max_words > 0 ? Math.min(80, settings.max_words) : 18,
        },
    });
}

function chatEvidence({ bots = [], rows = [], streamId, userId, started, now }) {
    const roster = new Map(bots.map((bot) => [clip(bot.username, 80).toLowerCase(), bot]));
    const prior = new Map();
    const humans = new Set();
    const words = [];
    let emotes = 0, questions = 0;
    for (const row of rows) {
        if (!sameStream(row, streamId, started, now)) continue;
        const text = clip(row.message, 240), name = clip(row.username, 80).toLowerCase();
        if (!text) continue;
        if (row.source_platform === 'ai') {
            const bot = roster.get(name);
            if (!bot || (row.metadata?.bot_id != null && id(row.metadata.bot_id) !== id(bot.id))) continue;
            const lines = prior.get(name) || [];
            const priorLine = clip(text.replace(/https?:\/\/\S+|@[a-z0-9_.-]+/gi, ''), 140);
            if (!priorLine) continue;
            lines.push(priorLine);
            if (lines.length > 3) lines.shift();
            prior.set(name, lines);
            continue;
        }
        // A spelling match is not bot provenance, and a non-chat row isn't a human sample.
        if (roster.has(name) || row.is_ai || (userId != null && id(row.user_id) === id(userId))
            || timestamp(row.timestamp || row.created_at) < now - STYLE_WINDOW_MS) continue;
        const who = participant(row);
        if (!who) continue;
        humans.add(who);
        words.push(text.split(/\s+/u).length);
        if (/\p{Extended_Pictographic}|:[a-z0-9_+-]{2,36}:/iu.test(text)) emotes++;
        if (/[?？]/u.test(text)) questions++;
    }
    let humanStyle = null;
    if (humans.size >= MIN_CHATTERS) {
        words.sort((a, b) => a - b);
        const middle = Math.floor(words.length / 2);
        const median = words.length % 2 ? words[middle] : (words[middle - 1] + words[middle]) / 2;
        humanStyle = { median_words: median, emote_rate: fraction(emotes / words.length), question_rate: fraction(questions / words.length) };
    }
    return {
        human_style: humanStyle,
        bot_prior_lines: [...prior].map(([name, lines]) => ({ bot: roster.get(name).username, lines })),
    };
}

function safeMoment(value) {
    if (!value || !MOMENT_KINDS.get(value.source)?.has(value.kind)) return null;
    // The local gate's score is always 0–100 points, not a percentage/fraction mix; a source that already
    // speaks in salience (the highlight source, 0–1) passes it as `salience` instead.
    // Only the independently opted-in timeline read can supply speech; no wake IDs, usernames, chat or OCR leave.
    const points = value.score;
    const salience = typeof value.salience === 'number' ? fraction(value.salience)
        : typeof points === 'number' && Number.isFinite(points) ? fraction(points / 100) : null;
    return { source: value.source, kind: value.kind, salience };
}

function plannerEvidence(moment, bannedTopics) {
    const topics = [...new Set((Array.isArray(bannedTopics) ? bannedTopics : []).slice(0, 18).map((x) => clip(x, 64)).filter(Boolean))];
    const signal = safeMoment(moment);
    return {
        moment: signal,
        banned_topics: topics,
        highlight_salience: signal?.source === 'highlight' ? signal.salience : null,
    };
}

function payload({ chat, transcript, rundown, recentSound, intents, mode, linesAllowed, botShare }) {
    // Ambient human text is not serialized, even when a hard intent woke this pass.
    const kinds = [...new Set((intents || []).map((i) => i?.kind).filter((k) => ['streamer', 'viewer', 'bot'].includes(k)))];
    return {
        transcript_last_minute: transcript,
        human_chat_style: chat.human_style,
        bot_prior_lines: chat.bot_prior_lines,
        rundown,
        recent_sound: clip(recentSound, 40) || null,
        local_wake_kinds: kinds,
        budget: { mode: MODES.has(mode) ? mode : 'normal', max_lines: limitOf(linesAllowed), bot_share: fraction(botShare) },
    };
}

// Deliberately exclude legacy context strings, raw prompts and any new keys a caller adds.
function directorData(data, evidence) {
    const { transcript_last_minute, human_chat_style, bot_prior_lines, rundown, recent_sound, local_wake_kinds, budget } = data || {};
    return { transcript_last_minute, human_chat_style, bot_prior_lines, rundown, recent_sound, local_wake_kinds, budget, ...evidence };
}

module.exports = { timestamp, prefix, chatEvidence, plannerEvidence, directorData, payload, limitOf };
