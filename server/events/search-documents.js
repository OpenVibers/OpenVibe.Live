'use strict';
/**
 * Live's channels in OpenVibe.Search (roadmap WS-O task 10; Contracts 0.44.0 live.index_document.*):
 * one document per streamer (a user with at least one stream), published through Live's transactional
 * outbox (./stream-events.js) as live.index_document.upserted, and a tombstone (.deleted) once a channel
 * is banned, its account deleted, or gone. Search takes them through its '*.index_document.*' subscription.
 *
 *   scan()     every 5 minutes: channels whose stream started or ended, who gained a follower or whose
 *              account changed since the previous scan
 *   refresh()  daily: every channel (follower counts and the last stream move)
 *
 * A document is sent only when what Search should hold changed (search_doc_pushes keeps a hash and the
 * revision, which grows by one with every document or tombstone). NSFW channels are indexed `noindex`
 * (Search can only make that stricter). Off while the outbox is off (EVENTS_URL unset).
 */
const crypto = require('crypto');
const db = require('../db/database');
const streamEvents = require('./stream-events');

const PUBLIC_BASE = (process.env.LIVE_PUBLIC_ORIGIN || 'https://openvibe.live').replace(/\/+$/, '');
const DAY_MS = 86400000;
const stats = { sent: 0, tombstones: 0, unchanged: 0, lastError: null };


const iso = (v) => {
    if (!v) return null;
    const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** The document for one account's channel, `{ deleted: true }` when it must leave Search, or null (never a channel). */
async function documentFor(userId) {
    const d = db.getDb();
    const u = await d.prepare('SELECT id, username, display_name, bio, is_banned, deleted_at FROM users WHERE id = ?').get(userId);
    // A deleted account (server/auth/account-data.js keeps the row with deleted_at, its streams gone) leaves Search:
    // asked before the stream count, which is zero by then.
    if (!u || u.deleted_at) return { deleted: true };
    const streams = await d.prepare('SELECT COUNT(*) AS n, MIN(started_at) AS first FROM streams WHERE user_id = ?').get(userId);
    if (!streams.n) return null;
    if (u.is_banned) return { deleted: true };
    const ch = await d.prepare('SELECT description, category, chat_language FROM channels WHERE user_id = ?').get(userId) || {};
    // An unlisted stream (migration 0078) is neither "live" nor a title in Search.
    const listed = db.listedSql('s');
    const last = await d.prepare(`SELECT title, category, is_live, is_nsfw FROM streams s WHERE user_id = ? AND ${listed} ORDER BY id DESC LIMIT 1`).get(userId) || {};
    const titles = (await d.prepare(`SELECT title FROM streams s WHERE user_id = ? AND ${listed} AND title IS NOT NULL AND title != '' GROUP BY title ORDER BY MAX(id) DESC LIMIT 10`).all(userId)).map((r) => r.title);
    const followers = (await d.prepare('SELECT COUNT(*) AS n FROM follows WHERE streamer_id = ?').get(userId)).n;
    const name = u.display_name || u.username;
    const about = String(ch.description || u.bio || '').trim();
    const lang = /^[a-z]{2,3}$/.test(String(ch.chat_language || '')) ? ch.chat_language : null;
    const doc = {
        owner: 'live', type: 'channel', id: String(u.id), deleted: false, visibility: 'public',
        canonical_url: `${PUBLIC_BASE}/@${encodeURIComponent(u.username)}`,
        title: `${name} (@${u.username})`.slice(0, 500),
        summary: (about || `${name} streams on OpenVibe.Live.`).slice(0, 4000),
        body: [about, ...titles].filter(Boolean).join('\n').slice(0, 8000),
        facets: { category: String(last.category || ch.category || 'irl').slice(0, 200), live: !!last.is_live, followers },
        authorship: 'human', publication_state: 'published', published_at: iso(streams.first),
        indexability: last.is_nsfw ? { decision: 'noindex', reasons: ['sensitive'] } : { decision: 'index' },
    };
    if (lang) doc.language = lang;
    return doc;
}

const hashOf = (doc) => crypto.createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 32);

/** Send one channel's document or tombstone when it changed. → 'sent' | 'tombstone' | 'unchanged' | 'skipped' */
async function publish(userId, { now = Date.now() } = {}) {
    if (!streamEvents.status().enabled) return 'skipped';
    const doc = await documentFor(userId);
    const d = db.getDb();
    const prev = await d.prepare('SELECT hash, revision, deleted FROM search_doc_pushes WHERE user_id = ?').get(userId);
    if (!doc) return 'skipped';
    if (doc.deleted && (!prev || prev.deleted)) { stats.unchanged++; return 'unchanged'; }   // never sent, or already gone
    const hash = doc.deleted ? 'deleted' : hashOf(doc);
    if (prev && prev.hash === hash) { stats.unchanged++; return 'unchanged'; }
    const revision = (prev ? prev.revision : 0) + 1;
    const id = String(userId);
    await d.tx(async () => {
        await streamEvents.enqueue(doc.deleted
            ? { event_type: 'live.index_document.deleted', actor: { type: 'service', id: 'live' }, subject: { type: 'channel', id, revision }, visibility: 'internal', priority: 'low', payload: { type: 'channel', id, revision } }
            : { event_type: 'live.index_document.upserted', actor: { type: 'service', id: 'live' }, subject: { type: 'channel', id, revision }, visibility: 'internal', priority: 'low',
                payload: { ...doc, revision, updated_at: new Date(now).toISOString() } });
        await d.prepare(`INSERT INTO search_doc_pushes (user_id, hash, revision, deleted, pushed_at) VALUES (?, ?, ?, ?, ov_now())
                   ON CONFLICT(user_id) DO UPDATE SET hash = excluded.hash, revision = excluded.revision, deleted = excluded.deleted, pushed_at = excluded.pushed_at`)
            .run(userId, hash, revision, doc.deleted ? 1 : 0);
    });
    streamEvents.kick();
    if (doc.deleted) { stats.tombstones++; return 'tombstone'; }
    stats.sent++;
    return 'sent';
}

let lastScan = null;
const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
async function scan({ now = Date.now() } = {}) {
    if (!streamEvents.status().enabled) return 0;
    const from = lastScan || sqlTime(now - 10 * 60 * 1000);
    const to = sqlTime(now);
    const ids = (await db.getDb().prepare(`SELECT user_id AS id FROM streams WHERE (started_at >= @from AND started_at < @to) OR (ended_at >= @from AND ended_at < @to)
        UNION SELECT streamer_id FROM follows WHERE created_at >= @from AND created_at < @to
        UNION SELECT id FROM users WHERE updated_at >= @from AND updated_at < @to
        UNION SELECT user_id FROM channels WHERE updated_at >= @from AND updated_at < @to`).all({ from, to })).map((r) => r.id);
    for (const id of ids) { try { await publish(id, { now }); } catch (err) { stats.lastError = err.message; } }
    lastScan = to;
    return ids.length;
}

async function refresh({ now = Date.now() } = {}) {
    if (!streamEvents.status().enabled) return 0;
    const ids = (await db.getDb().prepare('SELECT DISTINCT user_id AS id FROM streams UNION SELECT user_id FROM search_doc_pushes').all()).map((r) => r.id);
    for (const id of ids) { try { await publish(id, { now }); } catch (err) { stats.lastError = err.message; } }
    return ids.length;
}

function init() {
    if (!streamEvents.status().enabled || process.env.LIVE_SEARCH_DOCUMENTS === 'off') return false;
    const jobs = require('../utils/jobs');
    jobs.every('search-documents-scan', 5 * 60 * 1000, () => scan(), { initialDelayMs: 2 * 60 * 1000, jitterMs: 15 * 1000 });
    jobs.every('search-documents-refresh', DAY_MS, () => refresh(), { initialDelayMs: 4 * 60 * 1000, jitterMs: 60 * 1000 });
    // Live's guides (./search-guides.js): once soon after boot, then daily; a guide changes only with a release.
    jobs.every('search-guides', DAY_MS, () => require('./search-guides').publishAll(), { initialDelayMs: 5 * 60 * 1000, jitterMs: 60 * 1000 });
    return true;
}

function status() { return { ...stats }; }

module.exports = { init, documentFor, publish, scan, refresh, status };
