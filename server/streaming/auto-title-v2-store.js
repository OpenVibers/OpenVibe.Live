'use strict';

const { randomUUID } = require('node:crypto');
const HOUR_MS = 3600000;
const ATTEMPT_LIMIT = 30;
const PRUNE_MARGIN_MS = 300000;
const STALE = Symbol('auto title state changed');
const clip = (v, n) => typeof v === 'string' ? v.trim().replace(/\s+/gu,' ').slice(0,n) : '';
function toMs(value) {
    if (value instanceof Date) return value.getTime();
    if (typeof value !== 'string') return NaN;
    return Date.parse(/^\d{4}-\d{2}-\d{2} /.test(value) ? value.replace(' ','T') + 'Z' : value);
}
const iso = (value) => Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
const same = (a,b) => String(a) === String(b);

function createStore({ db, minMs, freshMs, allowedOwnerIds = null }) {
    // Only trusted positive integer pilot IDs can be interpolated. An explicitly
    // empty or invalid list admits nobody; omitted is for unrestricted callers.
    const ownerIds = Array.isArray(allowedOwnerIds)
        ? [...new Set(allowedOwnerIds.filter((id) => Number.isSafeInteger(id) && id > 0))] : [];
    const ownerFilter = allowedOwnerIds === null ? '' :
        ownerIds.length ? ` AND s.user_id IN (${ownerIds.join(',')})` : ' AND FALSE';
    // If thirty attempts exist, the 30th newest determines the next available
    // millisecond. Equality is available: only attempts strictly newer than
    // now − one hour count. The index bounds this lookup to thirty rows.
    const hourFloor = (stream) => `COALESCE((SELECT attempt_ms + ${HOUR_MS}
        FROM stream_auto_title_attempt WHERE stream_id = ${stream}
        ORDER BY attempt_ms DESC,id DESC LIMIT 1 OFFSET ${ATTEMPT_LIMIT - 1}),0)`;
    const get = (sql,...params) => db.prepare(sql).get(...params);
    const all = (sql,...params) => db.prepare(sql).all(...params);
    const run = (sql,...params) => db.prepare(sql).run(...params);
    const config = (msId,userId,lock = false) => get(`SELECT * FROM stream_auto_title WHERE managed_stream_id = ? AND user_id = ? ${lock ? 'FOR UPDATE' : ''}`,msId,userId);
    const slot = (msId,userId,lock = false) => get(`SELECT id,user_id,title,COALESCE(unlisted,false) AS unlisted FROM managed_streams WHERE id = ? AND user_id = ? ${lock ? 'FOR UPDATE' : ''}`,msId,userId);
    const live = (msId,userId,lock = false) => get(`SELECT id,user_id,managed_stream_id,title,started_at FROM streams
        WHERE managed_stream_id = ? AND user_id = ? AND is_live = 1 ORDER BY id DESC LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,msId,userId);
    const configBase = (row) => ({
        enabled: !!row?.v2_enabled, mode: row?.v2_mode || 'auto', seed_title: row?.v2_seed_title || '',
        keyword: row?.v2_keyword || '', instructions: row?.instructions || '',
    });
    async function note(s) {
        const inserted = await run(`INSERT INTO stream_auto_title_signal (stream_id, kind, source_id, observed_ms, category, confidence, fingerprint, label)
            SELECT s.id, ?, ?, ?, ?, ?, ?, ? FROM streams s
            JOIN stream_auto_title a ON a.managed_stream_id = s.managed_stream_id AND a.user_id = s.user_id
            JOIN managed_streams m ON m.id = s.managed_stream_id AND m.user_id = s.user_id AND NOT COALESCE(m.unlisted,false)
            WHERE s.id = ? AND s.is_live = 1${ownerFilter} AND a.v2_enabled AND a.v2_mode = 'auto' AND ? > GREATEST(a.v2_manual_ms,a.v2_last_run_ms)
              AND s.id = (SELECT max(other.id) FROM streams other WHERE other.managed_stream_id = s.managed_stream_id AND other.is_live = 1)
            ON CONFLICT (stream_id, kind, source_id) DO NOTHING`,s.kind,s.sourceId,s.atMs,s.category,s.confidence,s.fingerprint,s.label,s.streamId,s.atMs);
        return inserted.changes === 1;
    }
    const READY = `FROM stream_auto_title a JOIN streams s ON s.managed_stream_id = a.managed_stream_id AND s.user_id = a.user_id
            JOIN stream_auto_title_signal x ON x.stream_id = s.id
            WHERE s.is_live = 1${ownerFilter} AND a.v2_enabled AND a.v2_mode = 'auto' AND NOT x.consumed
                AND NOT EXISTS (SELECT 1 FROM managed_streams unl WHERE unl.id = s.managed_stream_id AND unl.unlisted)
                AND x.observed_ms >= ? AND x.observed_ms > GREATEST(a.v2_manual_ms,a.v2_last_run_ms)
                AND s.id = (SELECT max(other.id) FROM streams other WHERE other.managed_stream_id = s.managed_stream_id AND other.is_live = 1)
                AND (x.confidence = 'confirmed' OR EXISTS (
                    SELECT 1 FROM stream_auto_title_signal y WHERE y.stream_id = x.stream_id AND NOT y.consumed
                      AND y.category = x.category AND y.fingerprint = x.fingerprint AND y.kind <> x.kind
                      AND y.observed_ms >= ? AND y.observed_ms > GREATEST(a.v2_manual_ms,a.v2_last_run_ms)
                ))`;
    async function due(now) {
        const rows = await all(`SELECT s.id ${READY}
            AND a.v2_last_run_ms <= ? AND a.v2_manual_ms <= ? AND ${hourFloor('s.id')} <= ?
            GROUP BY s.id ORDER BY min(x.observed_ms), s.id LIMIT 12`,now-freshMs,now-freshMs,now-minMs,now-minMs,now);
        return rows.map((r) => Number(r.id));
    }
    async function nextDue(now) {
        const row = await get(`SELECT min(due_ms) AS due_ms FROM (
            SELECT GREATEST(GREATEST(a.v2_last_run_ms,a.v2_manual_ms) + ?,${hourFloor('s.id')}) AS due_ms,
                x.observed_ms ${READY}
            ) candidates WHERE due_ms <= observed_ms + ?`,
            minMs,now-freshMs,now-freshMs,freshMs);
        return row?.due_ms == null ? null : Number(row.due_ms);
    }
    async function claim(streamId,now,selectNovel) {
        return await db.tx(async () => {
            const row = await get(`SELECT user_id, managed_stream_id FROM streams s WHERE id = ? AND is_live = 1${ownerFilter}`,streamId);
            if (!row?.managed_stream_id) return null;
            const a = await config(row.managed_stream_id,row.user_id,true);
            if (!a?.v2_enabled || a.v2_mode !== 'auto' || now-Number(a.v2_last_run_ms) < minMs || now-Number(a.v2_manual_ms) < minMs) return null;
            const current = await live(row.managed_stream_id,row.user_id);
            const m = await slot(row.managed_stream_id,row.user_id);
            // An unlisted slot (migration 0078): no AI writes its title.
            if (!current || !m || m.unlisted || !same(current.id,streamId)) return null;
            // Serialize with the same config row as the cadence, settings and
            // admission updates. Check before even loading or consuming evidence.
            const budget = await get(`SELECT ${hourFloor('?')} AS due_ms`,streamId);
            if (Number(budget.due_ms) > now) return null;
            const floor = Math.max(Number(a.v2_manual_ms),Number(a.v2_last_run_ms));
            const signals = await all(`SELECT x.id, x.kind, x.source_id, x.observed_ms, x.category, x.confidence, x.fingerprint, x.label, TRUE AS qualified
                FROM stream_auto_title_signal x WHERE x.stream_id = ? AND NOT x.consumed AND x.observed_ms >= ? AND x.observed_ms > ?
                AND (x.confidence = 'confirmed' OR EXISTS (
                    SELECT 1 FROM stream_auto_title_signal y WHERE y.stream_id = x.stream_id AND NOT y.consumed
                      AND y.category = x.category AND y.fingerprint = x.fingerprint AND y.kind <> x.kind
                      AND y.observed_ms >= ? AND y.observed_ms > ?
                ))
                ORDER BY x.observed_ms DESC, x.id DESC LIMIT 48`,streamId,now-freshMs,floor,now-freshMs,floor);
            const seen = same(a.v2_seen_stream_id,streamId) ? a.v2_seen : {};
            const evidence = selectNovel(signals,seen);
            if (!signals.length) return null;
            // Consume only what was read; a signal committed while this query ran must remain pending.
            await run(`UPDATE stream_auto_title_signal SET consumed = true WHERE stream_id = ? AND id IN (${signals.map(() => '?').join(',')})`,streamId,...signals.map((e)=>e.id));
            if (!evidence.length) return null;
            const key = 'live-title-' + randomUUID();
            await run('INSERT INTO stream_auto_title_attempt (stream_id,attempt_ms) VALUES (?,?)',streamId,now);
            await run(`UPDATE stream_auto_title SET v2_last_run_ms = ?, v2_run_key = ?
                WHERE managed_stream_id = ? AND user_id = ?`,now,key,row.managed_stream_id,row.user_id);
            const style = await all(`SELECT title FROM stream_title_history WHERE user_id = ? AND managed_stream_id = ?
                AND source = 'streamer' ORDER BY id DESC LIMIT 8`,row.user_id,row.managed_stream_id);
            return { key, userId: Number(row.user_id), msId: Number(row.managed_stream_id), streamId, version: a.v2_version,
                slotTitle: m.title, streamTitle: current.title, seed: a.v2_seed_title, keyword: a.v2_keyword,
                instructions: a.instructions, style: style.map((x) => x.title), evidence };
        });
    }
    async function finish(claim,result,now) {
        // A successful publication or explicit model abstention records decision state. Failed and
        // ambiguous calls never advance it; their exact observed snapshot was nonetheless spent.
        if (!Array.isArray(result.accepted) || !result.accepted.length) return false;
        try {
            return await db.tx(async () => {
                const m = await slot(claim.msId,claim.userId,true);
                const a = await config(claim.msId,claim.userId,true);
                const s = await live(claim.msId,claim.userId,true);
                if (!m || m.unlisted || !s || !a?.v2_enabled || a.v2_mode !== 'auto' || a.v2_run_key !== claim.key || !same(a.v2_version,claim.version) ||
                    !same(s.id,claim.streamId) || m.title !== claim.slotTitle || s.title !== claim.streamTitle) return false;
                const nextSeen = same(a.v2_seen_stream_id,claim.streamId) ? { ...a.v2_seen } : {};
                for (const item of result.accepted) nextSeen[item.category] = { fingerprint: item.fingerprint, decision: result.title ? 'accepted' : 'held' };
                const settle = () => run(`UPDATE stream_auto_title SET v2_run_key = NULL,v2_seen_stream_id = ?,v2_seen = ?::jsonb
                    WHERE managed_stream_id = ? AND user_id = ?`,claim.streamId,JSON.stringify(nextSeen),claim.msId,claim.userId);
                if (!result.title) { await settle(); return true; }
                const start = toMs(s.started_at);
                // No fabricated timeline timestamp if the Live row cannot anchor its stream time.
                if (!Number.isFinite(start) || now < start) return false;
                await run('UPDATE managed_streams SET title = ?, updated_at = ov_now() WHERE id = ? AND user_id = ?',result.title,claim.msId,claim.userId);
                const changed = await run('UPDATE streams SET title = ? WHERE id = ? AND is_live = 1 AND user_id = ?',result.title,claim.streamId,claim.userId);
                if (changed.changes !== 1) throw STALE;
                await run(`INSERT INTO stream_title_history (user_id, managed_stream_id, stream_id, title, source, reason, chapter_proposal_source)
                    VALUES (?,?,?,?, 'auto', ?,?)`,claim.userId,claim.msId,claim.streamId,result.title,result.reason,result.chapter || null);
                await run(`INSERT INTO stream_timeline_events (stream_id,user_id,kind,start_sec,text,label)
                    VALUES (?,?, 'title', ?,?,?)`,claim.streamId,claim.userId,(now-start)/1000,result.title,result.reason);
                await settle();
                return true;
            });
        } catch (err) { if (err === STALE) return false; throw err; }
    }
    async function settingsOf(msId,userId,now) {
        if (!await slot(msId,userId)) return null;
        const a = await config(msId,userId);
        const s = await live(msId,userId);
        const base = configBase(a);
        let signal, pending;
        if (s && base.enabled) {
            signal = await get('SELECT kind,observed_ms FROM stream_auto_title_signal WHERE stream_id = ? ORDER BY observed_ms DESC,id DESC LIMIT 1',s.id);
            if (base.mode === 'auto') pending = await get(`SELECT 1 AS exists FROM stream_auto_title_signal WHERE stream_id = ?
                AND NOT consumed AND observed_ms >= ? AND observed_ms > ? LIMIT 1`,s.id,now-freshMs,Math.max(Number(a.v2_manual_ms),Number(a.v2_last_run_ms)));
        }
        const history = await all(`SELECT title,source,created_at,reason FROM stream_title_history WHERE managed_stream_id = ?
            AND user_id = ? ORDER BY id DESC LIMIT 20`,msId,userId);
        const budget = pending ? await get(`SELECT ${hourFloor('?')} AS due_ms`,s.id) : null;
        return { ...base, next_check_at: pending ? iso(Math.max(now,Number(a.v2_last_run_ms)+minMs,Number(a.v2_manual_ms)+minMs,Number(budget.due_ms))) : null,
            last_signal: signal ? { kind: signal.kind, at: iso(Number(signal.observed_ms)) } : null,
            history: history.map((h) => ({ title:h.title,source:h.source,at:iso(toMs(h.created_at)),reason:h.reason || null })) };
    }
    async function saveSettings(msId,userId,patch,now) {
        const written = await db.tx(async () => {
            if (!await slot(msId,userId,true)) return false;
            const raw = await config(msId,userId,true);
            const before = configBase(raw);
            const x = { ...before };
            if (typeof patch.enabled === 'boolean') x.enabled = patch.enabled;
            if (patch.mode === 'auto' || patch.mode === 'lock') x.mode = patch.mode;
            for (const [f,n] of [['seed_title',80],['keyword',68],['instructions',600]]) {
                if (typeof patch[f] === 'string') x[f] = clip(patch[f],n);
            }
            if (!raw?.enabled && JSON.stringify(before) === JSON.stringify(x)) return true;
            // Explicit v2 settings take control of this slot; a flag rollback must not resurrect the legacy writer.
            await run(`INSERT INTO stream_auto_title (managed_stream_id,user_id,enabled,v2_enabled,instructions,v2_mode,v2_seed_title,v2_keyword,v2_version)
                VALUES (?,?,false,?,?,?,?,?,1) ON CONFLICT (managed_stream_id) DO UPDATE SET enabled=false,v2_enabled=excluded.v2_enabled,
                instructions=excluded.instructions,v2_mode=excluded.v2_mode,v2_seed_title=excluded.v2_seed_title,v2_keyword=excluded.v2_keyword,
                v2_version=stream_auto_title.v2_version+1,updated_at=ov_now()
                WHERE stream_auto_title.user_id=excluded.user_id`,msId,userId,x.enabled,x.instructions,x.mode,x.seed_title,x.keyword);
            return true;
        });
        return written ? await settingsOf(msId,userId,now) : null;
    }
    async function markManualEdit(msId,userId,now) {
        if (!msId) return false;
        const r = await run(`UPDATE stream_auto_title SET v2_version = v2_version + 1,v2_manual_ms = GREATEST(v2_manual_ms,?)
            WHERE managed_stream_id = ? AND user_id = ?`,now,msId,userId);
        return r.changes === 1;
    }
    async function prune(before) {
        // before is already now minus the evidence TTL. Keep an extra five
        // minutes beyond the rolling hour, and delete in bounded indexed batches.
        await run('DELETE FROM stream_auto_title_attempt WHERE id IN (SELECT id FROM stream_auto_title_attempt WHERE attempt_ms < ? ORDER BY attempt_ms,id LIMIT 500)',
            before - HOUR_MS - PRUNE_MARGIN_MS);
        await run('DELETE FROM stream_auto_title_signal WHERE id IN (SELECT id FROM stream_auto_title_signal WHERE observed_ms < ? ORDER BY observed_ms,id LIMIT 500)',before);
    }
    return { note,due,nextDue,claim,finish,settingsOf,saveSettings,markManualEdit,prune };
}
module.exports = { createStore };
