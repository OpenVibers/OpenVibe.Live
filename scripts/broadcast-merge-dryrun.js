#!/usr/bin/env node
'use strict';
/**
 * The 30-day merge dry run (R1220-0803-3, "One broadcast, however many restarts"): before automatic
 * joins are enabled, prove that a month of real restart parts merges cleanly into one broadcast per
 * chain. Read-only. The window is every part created, started or ended since the UTC cutoff, every
 * part still open, and every part whose OpenRestream session is unresolved or moved since; it is
 * closed under stored broadcast_id links, the predecessors Live's proof infers, and the parts that
 * sit between two linked or proved parts of one slot (the proof fences on those). Per chain it
 * reports the parts, gaps and span, and flags anything that would mis-merge: an orphan part, a
 * cycle, a link across people or slots, a forward link, overlapping parts, a negative duration, a
 * chain deeper than the walker's cap, and every part whose stored broadcast disagrees with what
 * Live's own ancestry proof (previewBroadcastProof in server/db/database.js, the read-only twin of
 * resolveStreamBroadcastId) derives: an unlinked restart it would join, a stored join it cannot
 * prove, a join it proves but the store missed, or a part still waiting on an unresolved session.
 * Exit 0 only when evidence is complete and the window is clean. This report never enables joins.
 *
 *   node scripts/broadcast-merge-dryrun.js [--days 30] [--json]
 *
 * analyzeRows (pure) and collectRows (the database reads) are exported for tests.
 */
const MAX_HOPS = 64; // mirrors BROADCAST_MAX_HOPS in server/db/database.js

function usableProof(proof, id) {
    return proof != null && typeof proof === 'object' && proof.rootId != null
        && typeof proof.awaiting === 'boolean' && typeof proof.capped === 'boolean'
        && Array.isArray(proof.path) && proof.path.length > 0 && proof.path.length <= MAX_HOPS + 1
        && String(proof.path[0]) === String(id)
        && (proof.path.length === 1 ? proof.predecessorId == null : proof.predecessorId != null
            && String(proof.path[1]) === String(proof.predecessorId));
}

// Both timestamp shapes in the wild normalize to UTC instants: ISO with an offset is absolute,
// but a naive 'YYYY-MM-DD HH:MM:SS' is UTC wall time (PostgreSQL text form), NOT the reader's
// local zone — parsing it as local skewed gaps by the zone offset (479.5 min for a 4-minute
// span in Pacific) and hid real negative durations (review round on #1643).
const msOf = (v) => {
    if (v == null) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
    let s = String(v).trim();
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(' ', 'T') + 'Z';
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
};

/**
 * rows: [{ id, user_id, managed_stream_id, broadcast_id, started_at, ended_at, created_at }]
 * (times as ms or ISO strings), closed under broadcast_id (every parent present).
 * proofs (optional): Map or object, stream id -> previewBroadcastProof(id)
 * ({ predecessorId, rootId, path, awaiting, capped, timingBasis }). Missing proof is incomplete.
 * Mirrored joins can be proved while their occurrence-clock durations and gaps remain unavailable.
 * Returns { chains: [{rootId, parts:[ids], minutes, spanMinutes, gapsMinutes}],
 *           anomalies: [{type, streamId, detail}], notes: [{type, streamId, detail}], complete, ok }.
 */
function analyzeRows(rows, proofs = null) {
    const knownIds = new Set((rows || []).map((r) => String(r.id)));
    const proofOf = (id) => {
        const proof = proofs instanceof Map ? proofs.get(String(id)) ?? proofs.get(Number(id))
            : proofs != null && Object.hasOwn(proofs, id) ? proofs[id] : null;
        return usableProof(proof, id) && knownIds.has(String(proof.rootId))
            && proof.path.every((part) => knownIds.has(String(part)))
            && (proof.predecessorId == null || knownIds.has(String(proof.predecessorId))) ? proof : null;
    };
    const anomalies = [];
    const notes = [];
    const byId = new Map();
    const norm = (rows || []).map((r) => {
        const proof = proofOf(r.id);
        const nativeTiming = proof?.timingBasis === 'stream-row';
        const useRowTimes = !proof || nativeTiming;
        const o = {
            id: r.id,
            userId: r.user_id != null ? String(r.user_id) : null,
            slot: r.managed_stream_id != null ? String(r.managed_stream_id) : null,
            stored: r.broadcast_id != null ? r.broadcast_id : null,
            parent: r.broadcast_id != null && String(r.broadcast_id) !== String(r.id) ? r.broadcast_id : null,
            start: useRowTimes ? (msOf(r.started_at) ?? msOf(r.created_at)) : null,
            end: useRowTimes ? msOf(r.ended_at) : null,
            proof, nativeTiming,
            endReason: r.end_reason != null ? String(r.end_reason) : null,
            deliberateEnd: r.deliberate_end != null ? Number(r.deliberate_end) : null,
        };
        byId.set(String(o.id), o);
        return o;
    });
    const missing = norm.filter((o) => !o.proof);
    if (missing.length) notes.push({ type: 'missing-proof', streamId: missing[0].id, count: missing.length,
        detail: `${missing.length} part(s) lack complete ancestry evidence; this report cannot certify their joins` });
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
        // Links descend: a part may only link to an earlier stream (the proof walker strictly
        // descends IDs). A forward link would mis-root the chain and certify nonsense as clean.
        if (Number(p.id) > Number(o.id) || (p.start != null && o.start != null && p.start > o.start)) {
            anomalies.push({ type: 'forward-link', streamId: o.id, detail: `part ${o.id} links forward to later stream ${o.parent}` });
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
        let omittedParts = 0;
        const visit = (node, depth) => {
            const key = String(node.id);
            if (state.get(key) === 'visiting') {
                anomalies.push({ type: 'cycle', streamId: node.id, detail: `chain revisits stream ${node.id} at depth ${depth}` });
                return;
            }
            if (state.get(key) === 'done') return;
            if (depth > MAX_HOPS) {
                anomalies.push({ type: 'depth-capped', streamId: node.id, detail: `chain deeper than the ${MAX_HOPS}-hop walker cap` });
                // Mark the whole tail done: it is capped, not cyclic — the leftover sweep below
                // must never relabel an over-cap acyclic tail a closed loop.
                const remaining = [node];
                while (remaining.length) {
                    const n = remaining.pop();
                    const id = String(n.id);
                    if (state.get(id) === 'done') continue;
                    state.set(id, 'done');
                    omittedParts++;
                    for (const kid of children.get(id) || []) {
                        if (state.get(String(kid.id)) !== 'done') remaining.push(kid);
                    }
                }
                return;
            }
            state.set(key, 'visiting');
            parts.push(node);
            for (const kid of (children.get(key) || []).slice().sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || String(a.id).localeCompare(String(b.id)))) visit(kid, depth + 1);
            state.set(key, 'done');
        };
        visit(root, 0);
        return { parts, omittedParts };
    };

    const roots = norm.filter((o) => o.parent == null || !byId.has(String(o.parent)));
    for (const root of roots) {
        if (state.get(String(root.id)) === 'done') continue;
        const { parts, omittedParts } = walkFrom(root);
        if (!parts.length) continue;
        const timingAvailable = omittedParts === 0 && parts.every((p) => p.nativeTiming && p.start != null);
        if (!timingAvailable) notes.push({ type: 'timing-unavailable', streamId: root.id,
            detail: 'complete occurrence-clock timing was not established; no recorded minutes, span, or gaps are reported' });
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
                    // Live's proof decides overlap on its own clocks (an OpenRestream session's
                    // occurrence times, not the local rows' receipt times): an edge it proved is not one.
                    const proved = p.proof?.predecessorId != null && String(p.proof.predecessorId) === String(prev.id);
                    if (gap < 0 && !proved) anomalies.push({ type: 'overlap', streamId: p.id, detail: p.nativeTiming && prev.nativeTiming
                        ? `part ${p.id} starts ${-gap} min before part ${prev.id} ends`
                        : `row clocks put part ${p.id} before part ${prev.id} ends; occurrence timing is unverified` });
                } else if (prev.nativeTiming && prev.end == null && p.start != null) {
                    notes.push({ type: 'open-part', streamId: prev.id, detail: `part ${prev.id} has no ended_at but part ${p.id} follows it` });
                }
            }
        }
        chains.push({
            rootId: root.id,
            parts: parts.map((p) => p.id),
            timing: timingAvailable ? (parts.some((p) => p.end == null) ? 'ended-parts-only' : 'available') : 'unavailable',
            minutes: timingAvailable ? Math.round(minutes * 10) / 10 : null,
            spanMinutes: timingAvailable && sorted[sorted.length - 1].end != null
                ? Math.round(((sorted[sorted.length - 1].end - sorted[0].start) / 60000) * 10) / 10 : null,
            gapsMinutes: timingAvailable ? gapsMinutes : null,
            omittedParts,
        });
    }
    // Live's own ancestry proof, per part: what resolveStreamBroadcastId would issue (or has issued)
    // against what is stored. Its clocks, end markers, intervening fences and pending sessions are
    // the runtime's, not an approximation of them.
    for (const o of norm) {
        const proof = o.proof;
        if (!proof) continue;
        const root = proof.rootId != null ? String(proof.rootId) : null;
        const via = proof.predecessorId != null ? ` (proved predecessor ${proof.predecessorId})` : '';
        if (proof.awaiting) {
            anomalies.push({ type: 'awaiting-proof', streamId: o.id, detail: `part ${o.id} waits on part ${proof.path[proof.path.length - 1]}, whose OpenRestream session is unresolved: the proof cannot settle its broadcast yet` });
        } else if (proof.capped) {
            if (!anomalies.some((a) => a.type === 'depth-capped' && String(a.streamId) === String(o.id))) {
                anomalies.push({ type: 'depth-capped', streamId: o.id, detail: `the proof walk from part ${o.id} reaches the ${MAX_HOPS}-hop cap without a root` });
            }
        } else if (o.stored == null) {
            if (root !== String(o.id)) anomalies.push({ type: 'unlinked-restart', streamId: o.id, detail: `unlinked part ${o.id} is proved to continue broadcast ${root}${via}: automatic joins would merge it` });
        } else if (String(o.stored) !== root) {
            if (root === String(o.id)) anomalies.push({ type: 'unproved-join', streamId: o.id, detail: `part ${o.id} stores broadcast ${o.stored}, but Live's proof finds no predecessor for it` });
            else if (String(o.stored) === String(o.id)) anomalies.push({ type: 'missed-join', streamId: o.id, detail: `part ${o.id} stores itself as a new broadcast, but Live's proof continues broadcast ${root}${via}` });
            else anomalies.push({ type: 'proof-mismatch', streamId: o.id, detail: `part ${o.id} stores broadcast ${o.stored}, Live's proof derives ${root}${via}` });
        }
    }
    // Anything still unvisited hangs off a closed loop (no root in the set). Only the loop's own
    // members are the cycle; a part that merely links into it is acyclic and is noted, not marked.
    const onCycle = new Set();
    const settled = new Set();
    const leftovers = norm.filter((o) => state.get(String(o.id)) !== 'done');
    for (const start of leftovers) {
        const trail = [];
        const at = new Map();
        let cur = start;
        while (cur && !settled.has(String(cur.id)) && !at.has(String(cur.id)) && state.get(String(cur.id)) !== 'done') {
            at.set(String(cur.id), trail.length);
            trail.push(cur);
            cur = cur.parent == null ? null : byId.get(String(cur.parent));
        }
        if (cur && at.has(String(cur.id))) {
            const loop = trail.slice(at.get(String(cur.id)));
            const members = loop.slice(0, MAX_HOPS).map((m) => m.id).join(' -> ') + (loop.length > MAX_HOPS ? ` (and ${loop.length - MAX_HOPS} more)` : '');
            for (const m of loop) {
                onCycle.add(String(m.id));
                anomalies.push({ type: 'cycle', streamId: m.id, detail: `stream ${m.id} is in a closed loop with no root (${members})` });
            }
        }
        for (const t of trail) settled.add(String(t.id));
    }
    for (const o of leftovers) {
        if (!onCycle.has(String(o.id))) notes.push({ type: 'cycle-descendant', streamId: o.id, detail: `part ${o.id} links into a closed loop; it is not in the loop itself` });
        state.set(String(o.id), 'done');
    }
    anomalies.sort((a, b) => String(a.type).localeCompare(String(b.type)) || String(a.streamId).localeCompare(String(b.streamId)));
    const complete = missing.length === 0 && chains.every((c) => c.timing !== 'unavailable')
        && !anomalies.some((a) => a.type === 'orphan' || a.type === 'awaiting-proof' || a.type === 'depth-capped');
    return { chains, anomalies, notes, complete, ok: complete && anomalies.length === 0 };
}

const CLOSE_ROUNDS = MAX_HOPS * 2;
/**
 * Every part that bears on the window, read-only, with Live's proof for each: the window itself
 * (UTC cutoff, still-open parts and unresolved sessions included), closed under stored parents,
 * the proof's inferred predecessors and roots, and the parts between two linked or proved parts of
 * one person and slot. `db` is server/db/database.js (opened). since: ISO instant.
 */
async function collectRows(db, since) {
    const byId = new Map();
    const proofs = new Map();
    const add = (list) => {
        let added = 0;
        for (const r of list || []) if (!byId.has(String(r.id))) { byId.set(String(r.id), r); added++; }
        return added;
    };
    add(await db.broadcastMergeWindowRows(since));
    const spans = new Map(); // "user|slot" -> [lo, hi] already read between
    let closed = false;
    for (let round = 0; round < CLOSE_ROUNDS; round++) {
        for (const r of byId.values()) {
            if (!proofs.has(String(r.id))) proofs.set(String(r.id), await db.previewBroadcastProof(r.id));
        }
        const want = new Set();
        const edges = [];
        for (const r of byId.values()) {
            if (r.broadcast_id != null && String(r.broadcast_id) !== String(r.id)) {
                want.add(String(r.broadcast_id));
                edges.push([r.broadcast_id, r]);
            }
            const proof = proofs.get(String(r.id));
            if (!usableProof(proof, r.id)) continue;
            for (const id of proof.path) want.add(String(id));
            if (proof.rootId != null) want.add(String(proof.rootId));
            if (proof.predecessorId != null) edges.push([proof.predecessorId, r]);
        }
        let added = add(await db.broadcastMergeRowsByIds([...want].filter((id) => !byId.has(id))));
        for (const [fromId, to] of edges) {
            const from = byId.get(String(fromId));
            if (!from || String(from.user_id) !== String(to.user_id) || String(from.managed_stream_id) !== String(to.managed_stream_id)) continue;
            const key = `${to.user_id}|${to.managed_stream_id}`;
            const lo = Math.min(Number(from.id), Number(to.id)), hi = Math.max(Number(from.id), Number(to.id));
            const span = spans.get(key);
            if (span && span[0] <= lo && span[1] >= hi) continue;
            const next = span ? [Math.min(span[0], lo), Math.max(span[1], hi)] : [lo, hi];
            spans.set(key, next);
            added += add(await db.broadcastMergeRowsBetween(to.user_id, to.managed_stream_id, next[0], next[1]));
        }
        if (!added && [...byId.keys()].every((id) => proofs.has(id))) { closed = true; break; }
    }
    const rows = [...byId.values()].sort((x, y) => Number(x.id) - Number(y.id));
    return { rows, proofs, closed };
}

async function main() {
    const args = process.argv.slice(2);
    const daysAt = args.indexOf('--days');
    const days = daysAt >= 0 ? Math.max(1, Number(args[daysAt + 1]) || 30) : 30;
    const asJson = args.includes('--json');
    const db = require('../server/db/database');
    // Script mode (review round on #1643): the serving pool only — no migrations under the owner
    // role, no boot recovery re-queueing transcript work, no local PGlite creation, and a silent
    // logger so --json emits clean JSON on stdout and nothing else.
    if (!process.env.DATABASE_URL) {
        console.error('broadcast-merge-dryrun: DATABASE_URL is required (script mode never creates a local database)');
        process.exit(2);
    }
    const silent = { log() {}, warn() {}, error() {}, info() {}, debug() {} };
    await db.initDb({ script: true, log: silent });
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const { rows, proofs, closed } = await collectRows(db, since);
    const report = analyzeRows(rows, proofs);
    if (!closed) {
        report.anomalies.push({ type: 'window-unclosed', streamId: null, detail: `the window's ancestry did not close within ${CLOSE_ROUNDS} rounds: parts are missing from this report` });
        report.complete = false;
        report.ok = false;
    }
    report.window = { days, since, rows: rows.length };
    if (asJson) console.log(JSON.stringify(report, null, 1));
    else {
        console.log(`broadcast merge dry run: ${rows.length} streams in ${days} days, ${report.chains.length} chains`);
        for (const c of report.chains) {
            const size = `${c.parts.length} parts${c.omittedParts ? ` shown, ${c.omittedParts} outside the depth cap` : ''}`;
            const timing = c.timing === 'unavailable' ? 'recording timing unavailable'
                : `${c.minutes} min recorded${c.timing === 'ended-parts-only' ? ' in ended parts' : ''}, gaps ${JSON.stringify(c.gapsMinutes)}`;
            console.log(`  chain ${c.rootId}: ${size}, ${timing}`);
        }
        for (const a of report.anomalies) console.log(`  ANOMALY ${a.type} stream ${a.streamId}: ${a.detail}`);
        for (const n of report.notes) console.log(`  note ${n.type} stream ${n.streamId}: ${n.detail}`);
        console.log(report.ok ? 'dry run clean: this report does not enable automatic joins'
            : report.complete ? 'dry run NOT clean: keep automatic joins disabled'
                : 'dry run INCOMPLETE: keep automatic joins disabled');
    }
    await db.close().catch(() => {});
    process.exit(report.ok ? 0 : 1);
}

if (require.main === module) {
    main().catch((e) => { console.error(e); process.exit(2); });
} else {
    module.exports = { analyzeRows, collectRows, MAX_HOPS };
}
