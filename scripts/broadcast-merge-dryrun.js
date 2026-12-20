#!/usr/bin/env node
'use strict';
/**
 * The 30-day merge dry run (R1220-0803-3, "One broadcast, however many restarts"): before automatic
 * joins are enabled, prove that a month of real restart parts merges cleanly into one broadcast per
 * chain. Read-only: it walks the explicit broadcast_id links over the window (plus their parents,
 * so chains are closed), and reports per chain the parts, gaps and span, flagging anything that
 * would mis-merge — an orphan part, a cycle, a link across people or slots, overlapping parts, a
 * negative duration, or a chain deeper than the walker's cap. Exit 0 only when the window is clean.
 *
 *   node scripts/broadcast-merge-dryrun.js [--days 30] [--json]
 *
 * The pure core (analyzeRows) is exported for tests; the explicit-link walk here complements the
 * runtime proof walker in server/db/database.js (which also resolves unlinked predecessors).
 */
const MAX_HOPS = 64; // mirrors BROADCAST_MAX_HOPS in server/db/database.js

const msOf = (v) => {
    if (v == null) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
};

/**
 * rows: [{ id, user_id, managed_stream_id, broadcast_id, started_at, ended_at, created_at }]
 * (times as ms or ISO strings), closed under broadcast_id (every parent present).
 * Returns { chains: [{rootId, parts:[ids], minutes, spanMinutes, gapsMinutes}],
 *           anomalies: [{type, streamId, detail}], notes: [{type, streamId, detail}], ok }.
 */
function analyzeRows(rows) {
    const anomalies = [];
    const notes = [];
    const byId = new Map();
    const norm = (rows || []).map((r) => {
        const o = {
            id: r.id,
            userId: r.user_id != null ? String(r.user_id) : null,
            slot: r.managed_stream_id != null ? String(r.managed_stream_id) : null,
            parent: r.broadcast_id != null && String(r.broadcast_id) !== String(r.id) ? r.broadcast_id : null,
            start: msOf(r.started_at) ?? msOf(r.created_at),
            end: msOf(r.ended_at),
        };
        byId.set(String(o.id), o);
        return o;
    });
    const children = new Map();
    for (const o of norm) {
        if (o.end != null && o.start != null && o.end < o.start) {
            anomalies.push({ type: 'negative-duration', streamId: o.id, detail: `ended ${new Date(o.end).toISOString()} before it started ${new Date(o.start).toISOString()}` });
        }
        if (o.parent == null) continue;
        const p = byId.get(String(o.parent));
        if (!p) {
            anomalies.push({ type: 'orphan', streamId: o.id, detail: `broadcast_id ${o.parent} is not in the window set` });
            continue;
        }
        if (p.userId !== o.userId || p.slot !== o.slot) {
            anomalies.push({ type: 'cross-link', streamId: o.id, detail: `part of user ${o.userId ?? '?'} slot ${o.slot ?? '?'} links to user ${p.userId ?? '?'} slot ${p.slot ?? '?'} (${o.parent})` });
        }
        const list = children.get(String(o.parent)) || [];
        list.push(o);
        children.set(String(o.parent), list);
    }
    for (const [pid, kids] of children) {
        if (kids.length > 1) notes.push({ type: 'fan-out', streamId: pid, detail: `${kids.length} parts link directly to ${pid}` });
    }

    const chains = [];
    const state = new Map(); // id -> 'visiting' | 'done'
    const walkFrom = (root) => {
        const parts = [];
        const visit = (node, depth) => {
            const key = String(node.id);
            if (state.get(key) === 'visiting') {
                anomalies.push({ type: 'cycle', streamId: node.id, detail: `chain revisits stream ${node.id} at depth ${depth}` });
                return;
            }
            if (state.get(key) === 'done') return;
            if (depth > MAX_HOPS) {
                anomalies.push({ type: 'depth-capped', streamId: node.id, detail: `chain deeper than the ${MAX_HOPS}-hop walker cap` });
                return;
            }
            state.set(key, 'visiting');
            parts.push(node);
            for (const kid of (children.get(key) || []).slice().sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || String(a.id).localeCompare(String(b.id)))) visit(kid, depth + 1);
            state.set(key, 'done');
        };
        visit(root, 0);
        return parts;
    };

    const roots = norm.filter((o) => o.parent == null || !byId.has(String(o.parent)));
    for (const root of roots) {
        if (state.get(String(root.id)) === 'done') continue;
        const parts = walkFrom(root);
        if (!parts.length) continue;
        const sorted = parts.slice().sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
        let minutes = 0;
        const gapsMinutes = [];
        for (let i = 0; i < sorted.length; i++) {
            const p = sorted[i];
            if (p.start != null && p.end != null && p.end >= p.start) minutes += (p.end - p.start) / 60000;
            if (i > 0) {
                const prev = sorted[i - 1];
                if (prev.end != null && p.start != null) {
                    const gap = (p.start - prev.end) / 60000;
                    gapsMinutes.push(Math.round(gap * 10) / 10);
                    if (gap < 0) anomalies.push({ type: 'overlap', streamId: p.id, detail: `part ${p.id} starts ${-gap} min before part ${prev.id} ends` });
                } else if (prev.end == null && p.start != null) {
                    notes.push({ type: 'open-part', streamId: prev.id, detail: `part ${prev.id} has no ended_at but part ${p.id} follows it` });
                }
            }
        }
        chains.push({
            rootId: root.id,
            parts: parts.map((p) => p.id),
            minutes: Math.round(minutes * 10) / 10,
            spanMinutes: parts[0].start != null && sorted[sorted.length - 1].end != null
                ? Math.round(((sorted[sorted.length - 1].end - sorted[0].start) / 60000) * 10) / 10 : null,
            gapsMinutes,
        });
    }
    // Anything still unvisited sits on a cycle with no root in the set.
    for (const o of norm) {
        if (state.get(String(o.id)) !== 'done') {
            anomalies.push({ type: 'cycle', streamId: o.id, detail: `stream ${o.id} is in a closed loop with no root` });
            state.set(String(o.id), 'done');
        }
    }
    anomalies.sort((a, b) => String(a.type).localeCompare(String(b.type)) || String(a.streamId).localeCompare(String(b.streamId)));
    return { chains, anomalies, notes, ok: anomalies.length === 0 };
}

async function main() {
    const args = process.argv.slice(2);
    const daysAt = args.indexOf('--days');
    const days = daysAt >= 0 ? Math.max(1, Number(args[daysAt + 1]) || 30) : 30;
    const asJson = args.includes('--json');
    const db = require('../server/db/database');
    await db.initDb();
    const conn = db.getDb();
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const cols = 'id, user_id, managed_stream_id, broadcast_id, started_at, ended_at, created_at';
    let rows = await conn.prepare(`SELECT ${cols} FROM streams WHERE created_at >= ? ORDER BY id`).all(since);
    // Close the set under parents (bounded by the walker cap), so a chain root just
    // before the window still reads whole instead of orphaning its in-window parts.
    const seen = new Set(rows.map((r) => String(r.id)));
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        const want = [...new Set(rows.map((r) => r.broadcast_id).filter((id) => id != null && !seen.has(String(id))))];
        if (!want.length) break;
        const parents = await conn.prepare(`SELECT ${cols} FROM streams WHERE id IN (${want.map(() => '?').join(',')})`).all(...want);
        if (!parents.length) break;
        for (const p of parents) seen.add(String(p.id));
        rows = rows.concat(parents);
    }
    const report = analyzeRows(rows);
    report.window = { days, since, rows: rows.length };
    if (asJson) console.log(JSON.stringify(report, null, 1));
    else {
        console.log(`broadcast merge dry run: ${rows.length} streams in ${days} days, ${report.chains.length} chains`);
        for (const c of report.chains) console.log(`  chain ${c.rootId}: ${c.parts.length} parts, ${c.minutes} min recorded, gaps ${JSON.stringify(c.gapsMinutes)}`);
        for (const a of report.anomalies) console.log(`  ANOMALY ${a.type} stream ${a.streamId}: ${a.detail}`);
        for (const n of report.notes) console.log(`  note ${n.type} stream ${n.streamId}: ${n.detail}`);
        console.log(report.ok ? 'dry run clean: automatic joins may be enabled' : 'dry run NOT clean: do not enable automatic joins yet');
    }
    await db.close().catch(() => {});
    process.exit(report.ok ? 0 : 1);
}

if (require.main === module) {
    main().catch((e) => { console.error(e); process.exit(2); });
} else {
    module.exports = { analyzeRows, MAX_HOPS };
}
