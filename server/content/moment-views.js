'use strict';
// The feed and hero may be kept; their picture being on screen is not proof that it can be counted.
// Only a current public answer earns a ref. The browser never chooses that ref or supplies a stream id.
const crypto = require('node:crypto');
const db = require('../db/database');
const media = require('../media-client');
const { isPublic } = require('../media-proxy/lookups');
const { videoUrl } = require('../web/video-url');
const id = n => Number.isSafeInteger(Number(n)) && Number(n) > 0 ? Number(n) : null;
const publicRow = r => isPublic(r) && !r.is_nsfw && !r.nsfw && !r.adults_only && !r.hidden && !r.is_hidden && !r.deleted_at && !r.locked;
const fresh = { timeoutMs: 1800, headers: { 'x-ov-fresh-read': '1' } };
// The hero's stamps are epoch milliseconds (clip-policy); the card only shows an ISO time, so send one or none.
const iso = v => {
    const d = !v ? null : v instanceof Date ? v : typeof v === 'number' || /^\d{1,15}$/.test(v) ? new Date(Number(v)) : typeof v === 'string' ? new Date(v) : null;
    return d && Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
};

async function source(key, hero) {
    if (key.startsWith('hero:')) {
        const m = (await hero()).find(m => key === 'hero:' + videoUrl('vod', m.vodId, m.offset || 0));
        // During display grace there is no freshly confirmed owner.
        if (!m || !m.owner || !id(m.streamId) || m.is_nsfw || m.nsfw || !(m.freshUntil > Date.now())) return;
        return { sid: id(m.streamId), vod: m.vodId, until: m.freshUntil, date: m.endedAt || m.capturedAt,
            name: 'frame:' + m.vodId + ':' + Math.floor(m.offset || 0) };
    }
    if (/^clip:[1-9]\d{0,14}$/.test(key)) {
        const c = await media.getClip(Number(key.slice(5)), fresh);
        if (!publicRow(c) || 'clip:' + c.id !== key || ![1,true].includes(c.auto_generated) || (c.status && c.status !== 'ready') || !id(c.vod_id)) return;
        return { sid: id(c.stream_id), vod: c.vod_id, name: key };
    }
    if (/^paste:[\w-]{1,80}$/.test(key)) {
        const p = await require('../pastes-client').getPaste(key.slice(6), { timeoutMs: 1800 });
        if (!publicRow(p) || 'paste:' + p.slug !== key || p.origin !== 'ai' || p.burn_after_read) return;
        const meta = typeof p.metadata === 'string' ? JSON.parse(p.metadata) : p.metadata || {};
        const link = /^\/vod\/(\d+)/.exec(meta.vod_link || '');
        if (link && meta.vod_id && id(meta.vod_id) !== id(link[1])) return;
        return { sid: id(p.stream_id ?? meta.stream_id), vod: meta.vod_id ?? link?.[1], name: key };
    }
    if (/^recap:[1-9]\d{0,14}$/.test(key)) {
        const sid = Number(key.slice(6));
        const r = await db.get('SELECT json FROM stream_recaps WHERE stream_id = ? AND ai = 1', [sid]);
        if (!r || !await require('../recap/recap').shownToEveryone(sid, { exact: true })) return;
        const j = JSON.parse(r.json);
        if (j.write && j.stream && !j.stream.is_nsfw) return { sid, name: key, recap: r.json, vod: j.vod?.id };
    }
}
async function check(keys) {
    let picks;
    const hero = () => picks ||= require('../home/routes').heroShownMoments();
    let latestPicks;
    const currentHero = () => latestPicks ||= require('../home/routes').heroShownMoments();
    const owners = new Map();
    const results = await Promise.all([...new Set(keys)].slice(0, 12).map(async key => {
        try {
            if (typeof key !== 'string' || key.length > 300) return;
            const item = await source(key, hero);
            if (!item) return;
            if (item.vod != null) {
                if (!id(item.vod)) return;
                const v = await media.getVod(id(item.vod), fresh);
                if (!publicRow(v) || id(v.id) !== id(item.vod) || !id(v.stream_id) || (item.sid && item.sid !== id(v.stream_id))) return;
                item.sid = id(v.stream_id);
            }
            if (!item.sid) return;
            const row = await db.get('SELECT user_id FROM streams WHERE id = ?', [item.sid]);
            if (!row) return;
            if (!owners.has(row.user_id)) owners.set(row.user_id, require('../media-proxy/hidden-streams').forUser(row.user_id, { fresh: true }));
            const visibility = await owners.get(row.user_id);
            if (!visibility.complete || visibility.hidden.has(item.sid)) return;
            // A kept row is not a grant: if the source narrowed during the stream lookup,
            // only the new answer can authorize this item. One hero batch per read phase.
            if (item.recap == null) {
                const latest = await source(key, currentHero);
                if (!latest || item.name !== latest.name || (latest.sid && latest.sid !== item.sid)
                    || id(latest.vod) !== id(item.vod)) return;
            }
            return { key, ...item };
        } catch { return; }
    }));
    const items = results.filter(Boolean);
    if (!items.length) return [];
    const policy = require('../rundown/read');
    const allowed = await policy.countedFor(items.map(i => i.sid));
    const eligible = items.filter(i => allowed.has(i.sid));
    if (!eligible.length) return [];
    const names = [...new Set(eligible.map(i => i.name))];
    const read = () => db.all('SELECT source_key, ref_key FROM moment_view_refs WHERE source_key = ANY(?)', [names]);
    let rows = await read();
    const missing = names.filter(n => !rows.some(r => r.source_key === n));
    if (missing.length) {
        await db.run('INSERT INTO moment_view_refs (source_key, ref_key) VALUES ' + missing.map(() => '(?, ?)').join(', ') + ' ON CONFLICT DO NOTHING',
            missing.flatMap(n => [n, crypto.randomBytes(18).toString('base64url')]));
        rows = await read();
    }
    const refs = new Map(rows.map(r => [r.source_key, r.ref_key]));
    for (const i of eligible) if (i.recap && (await db.get('SELECT json FROM stream_recaps WHERE stream_id = ? AND ai = 1', [i.sid]))?.json !== i.recap) refs.delete(i.name);
    const current = await policy.countedFor(eligible.map(i => i.sid));
    return eligible.filter(i => current.has(i.sid) && (!i.until || Date.now() < i.until) && refs.has(i.name))
        .map(i => ({ key: i.key, view_ref: 'live:moment:' + refs.get(i.name), counted: true, created_at: iso(i.date) }));
}

module.exports = { check };
