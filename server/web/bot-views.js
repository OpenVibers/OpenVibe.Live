'use strict';
/**
 * Crawler views (Task 11, 12-16): when a crawler fetches a recording or clip page — /vod/<id>, /clip/<id> (and the old
 * /vods/<id>, /clips/<id> shapes) — Live's server posts one bot event to OpenVibe.Media's POST /api/v1/views with Live's
 * own service token (audience openvibe.media):
 *
 *   { ref: { service: 'media', kind: 'vod'|'clip', id }, how: 'bot', agent: '<short name>', seconds: 0 }
 *
 * That covers Googlebot, Bingbot, GPTBot, ClaudeBot, the link previewers (Discord, Twitter/X, facebookexternalhit,
 * Slack, Telegram) and anything that says bot (openvibe-shared/seo isCrawler). Media adds a bot event to the public
 * views only (never people/watched). It is fire and forget: never awaited by the response, never throws, and only one
 * request per agent, item and hour (media-client keeps the hour window in memory; Media dedupes too). A person's
 * browser never sends anything.
 */
const seo = require('openvibe-shared/seo');
const media = require('../media-client');

const BOT_VIEW_GAP_MS = media.BOT_VIEW_GAP_MS || 60 * 60 * 1000;
const seen = new Map(); // agent|kind|id → ms

/** The crawler's short name from a user agent (Googlebot, GPTBot, …), or null for a person's browser. */
function crawlerAgent(ua) {
    const s = String(ua || '');
    if (!s || !seo.isCrawler(s)) return null;
    const m = /([A-Za-z][A-Za-z0-9._-]{1,30}(?:bot|crawler|spider|preview|externalhit|slurp|archiver))/i.exec(s);
    if (m) return m[1].slice(0, 40);
    if (/facebookexternalhit/i.test(s)) return 'facebookexternalhit';
    const named = /(whatsapp|telegram|discord|slack|twitter)/i.exec(s);
    if (named) return named[1].slice(0, 40);
    return 'bot';
}

/**
 * A page request for one recording or clip: if it is a crawler and this agent has not fetched this item in the last
 * hour, send the bot view in the background. Never throws. → true when a bot view was queued.
 */
function noteBotView(req, kind, id, { now = Date.now, send = media.recordBotView } = {}) {
    try {
        if (!req || (req.method && req.method !== 'GET' && req.method !== 'HEAD')) return false;
        if (kind !== 'vod' && kind !== 'clip') return false;
        const itemId = String(id == null ? '' : id);
        if (!/^\d{1,15}$/.test(itemId)) return false;
        const agent = crawlerAgent(req.headers && req.headers['user-agent']);
        if (!agent) return false;
        const at = typeof now === 'function' ? now() : Date.now();
        const key = `${agent}|${kind}|${itemId}`;
        const seenAt = seen.get(key);
        if (seenAt != null && at - seenAt < BOT_VIEW_GAP_MS) return false;
        seen.set(key, at);
        if (seen.size > 5000) for (const [k, t] of seen) if (at - t >= BOT_VIEW_GAP_MS) seen.delete(k);
        Promise.resolve().then(() => send(kind, itemId, agent)).catch(() => {});
        return true;
    } catch { return false; }
}

function _reset() { seen.clear(); }

module.exports = { crawlerAgent, noteBotView, _reset, BOT_VIEW_GAP_MS };
