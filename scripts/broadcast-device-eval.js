#!/usr/bin/env node
'use strict';
/**
 * Device-switching evaluation (R1220-0931-1, "One broadcast, however many restarts", Open):
 * prove seamless device switching across a broadcast's restart parts, and evaluate the timing.
 *
 * Device state is persisted per stream row (`broadcast_device_state`, key `s:<streamId>`, written
 * by POST /:id/broadcast-device and device events). A resumed part is a new row linked by
 * broadcast_id, so evidence of a switch lives across consecutive parts' rows: part N recorded on
 * one device class, part N+1 on another. This read-only report walks the explicit broadcast_id
 * chains over a window and answers, from real rows:
 *   - which multi-part shows changed final device class between consecutive in-window parts
 *     (a handoff happened between those parts; the rows store only the LAST observation per
 *     part, so neither a mid-part switch nor the handoff instant is provable from them),
 *   - the last-observation lag after a part starts (updated_at − started_at): an upper bound on
 *     when the class became known (the studio re-reports, so updated_at keeps moving) — the
 *     maintenance-timing number to watch, honestly labelled,
 *   - anomalies: orphan parts, cycles, device rows keyed to parts outside the fetched set,
 *     invalid device values, and device rows last observed before their part started.
 * Exit 0 only when the window is clean. Multi-node failover is NOT evaluated here: device state
 * is one row per part in the shared database, so a node loss shows up as a part gap (the merge
 * dry run's territory), not as device evidence — that proof needs a two-node staging run.
 *
 *   node scripts/broadcast-device-eval.js [--days 30] [--json]
 *
 * The pure core (analyzeDeviceRows) is exported for tests.
 */
const MAX_HOPS = 64; // mirrors BROADCAST_MAX_HOPS in server/db/database.js
const DEVICES = new Set(['desktop', 'phone', 'tablet']); // mirrors broadcast-events.js DEVICES

// Both timestamp shapes normalize to UTC instants (naive PostgreSQL text is UTC wall time,
// never the reader's local zone) — mirrors broadcast-merge-dryrun.js.
const msOf = (v) => {
    if (v == null) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
    let s = String(v).trim();
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(' ', 'T') + 'Z';
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
};
const keyOf = (id) => `s:${id}`;

/**
 * streams: [{ id, broadcast_id, started_at, created_at, in_window? }] (times ms or ISO), closed
 * under broadcast_id; in_window marks the window's own parts (ancestors fetched for closure are
 * false and excluded from stats and switch pairs). devices: [{ broadcast_key, device, updated_at }]
 * (the row is the LAST observation of that part's device class).
 * Returns { shows: [{rootId, parts:[{id, device, lastSeenLagMs, inWindow}], switches:[{fromId,toId,fromDevice,toDevice,lastSeenLagMs}], devicesSeen}],
 *           timing: {samples, medianMs, maxMs}, totals: {shows, multiPart, switches, partsWithDevice, parts, ancestors},
 *           anomalies, notes, ok }.
 */
function analyzeDeviceRows(input) {
    const streams = (input && input.streams) || [];
    const devices = (input && input.devices) || [];
    const anomalies = [];
    const notes = [];
    const byId = new Map();
    for (const r of streams) {
        const id = r.id;
        if (id == null || byId.has(String(id))) continue;
        byId.set(String(id), {
            id,
            parent: r.broadcast_id != null && String(r.broadcast_id) !== String(id) ? r.broadcast_id : null,
            start: msOf(r.started_at) ?? msOf(r.created_at),
            inWindow: r.in_window != null ? !!r.in_window : true,
        });
    }
    const devByKey = new Map();
    for (const d of devices) {
        const key = d.broadcast_key != null ? String(d.broadcast_key) : '';
        const m = /^s:(\d+)$/.exec(key);
        if (!m) { anomalies.push({ type: 'bad-device-key', streamId: key || null, detail: `device row key ${JSON.stringify(key)} is not s:<streamId>` }); continue; }
        if (!DEVICES.has(d.device)) { anomalies.push({ type: 'bad-device-value', streamId: m[1], detail: `device ${JSON.stringify(d.device)} is not desktop/phone/tablet` }); continue; }
        if (!byId.has(m[1])) { anomalies.push({ type: 'device-row-unknown-part', streamId: m[1], detail: `device row keys part ${m[1]}, which is not in the fetched stream set (missing part or lost evidence)` }); continue; }
        devByKey.set(key, { device: d.device, at: msOf(d.updated_at) });
    }
    // Root each part by walking explicit links (bounded); cycles and orphans are anomalies.
    const rootOf = new Map();
    for (const p of byId.values()) {
        let cur = p;
        const seen = new Set([String(cur.id)]);
        let hops = 0;
        while (cur.parent != null) {
            const parent = byId.get(String(cur.parent));
            if (!parent) { anomalies.push({ type: 'orphan-part', streamId: p.id, detail: `broadcast_id ${cur.parent} not in the closed set` }); cur = null; break; }
            if (seen.has(String(parent.id))) { anomalies.push({ type: 'cycle', streamId: p.id, detail: `broadcast_id chain cycles at ${parent.id}` }); cur = null; break; }
            if (++hops > MAX_HOPS) { anomalies.push({ type: 'chain-too-deep', streamId: p.id, detail: `chain exceeds ${MAX_HOPS} hops` }); cur = null; break; }
            seen.add(String(parent.id));
            cur = parent;
        }
        if (cur) rootOf.set(String(p.id), cur.id);
    }
    const byRoot = new Map();
    for (const [pid, root] of rootOf) {
        if (!byRoot.has(String(root))) byRoot.set(String(root), []);
        byRoot.get(String(root)).push(byId.get(pid));
    }
    const shows = [];
    const lagSamples = [];
    let switchesTotal = 0;
    let partsWithDevice = 0;
    let inWindowParts = 0;
    for (const [root, parts] of byRoot) {
        parts.sort((a, b) => ((a.start || 0) - (b.start || 0)) || (Number(a.id) - Number(b.id)));
        const shaped = parts.map((p) => {
            const row = devByKey.get(keyOf(p.id));
            let lastSeenLagMs = null;
            if (p.inWindow) inWindowParts++;
            if (row) {
                if (p.inWindow) partsWithDevice++;
                if (row.at != null && p.start != null) {
                    lastSeenLagMs = row.at - p.start;
                    if (lastSeenLagMs < 0) anomalies.push({ type: 'device-before-part-start', streamId: p.id, detail: `device last observed ${-lastSeenLagMs}ms before the part started` });
                    else if (p.inWindow) lagSamples.push(lastSeenLagMs);
                }
            }
            return { id: p.id, device: row ? row.device : null, lastSeenLagMs, inWindow: p.inWindow };
        });
        // Switches compare consecutive parts only when both are in-window: an out-of-window
        // ancestor never forms a pair with the first in-window part (nothing proves they were
        // consecutive observations of one show inside this window).
        const switches = [];
        for (let i = 1; i < shaped.length; i++) {
            const from = shaped[i - 1];
            const to = shaped[i];
            if (!from.inWindow || !to.inWindow) continue;
            if (from.device && to.device && from.device !== to.device) {
                switches.push({ fromId: from.id, toId: to.id, fromDevice: from.device, toDevice: to.device, lastSeenLagMs: to.lastSeenLagMs });
            }
        }
        switchesTotal += switches.length;
        shows.push({
            rootId: parts[0].id,
            parts: shaped,
            switches,
            devicesSeen: [...new Set(shaped.map((p) => p.device).filter(Boolean))],
        });
    }
    shows.sort((a, b) => Number(a.rootId) - Number(b.rootId));
    lagSamples.sort((a, b) => a - b);
    const n = lagSamples.length;
    const medianMs = !n ? null : n % 2 ? lagSamples[(n - 1) / 2] : Math.round(((lagSamples[n / 2 - 1] + lagSamples[n / 2]) / 2) * 10) / 10;
    const timing = {
        samples: n,
        medianMs,
        maxMs: n ? lagSamples[n - 1] : null,
    };
    anomalies.sort((a, b) => String(a.type).localeCompare(String(b.type)) || String(a.streamId).localeCompare(String(b.streamId)));
    return {
        shows,
        timing,
        totals: { shows: shows.length, multiPart: shows.filter((s) => s.parts.filter((p) => p.inWindow).length > 1).length, switches: switchesTotal, partsWithDevice, parts: inWindowParts, ancestors: byId.size - inWindowParts },
        anomalies,
        notes,
        ok: anomalies.length === 0,
    };
}

async function main() {
    const args = process.argv.slice(2);
    const daysAt = args.indexOf('--days');
    const days = daysAt >= 0 ? Math.max(1, Number(args[daysAt + 1]) || 30) : 30;
    const asJson = args.includes('--json');
    const db = require('../server/db/database');
    // Script mode (review round on #1645, mirroring #1643): serving pool only — no migrations
    // under the owner role, no boot recovery writes, no local PGlite creation, silent log so
    // --json emits clean JSON only.
    if (!process.env.DATABASE_URL) {
        console.error('broadcast-device-eval: DATABASE_URL is required (script mode never creates a local database)');
        process.exit(2);
    }
    const silent = { log() {}, warn() {}, error() {}, info() {}, debug() {} };
    await db.initDb({ script: true, log: silent });
    const conn = db.getDb();
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const cols = 'id, broadcast_id, started_at, ended_at, created_at';
    // Boundary-day parts overlapping the cutoff are in scope even when created before it.
    let rows = (await conn.prepare(`SELECT ${cols} FROM streams WHERE created_at >= ? OR started_at >= ? OR ended_at >= ? ORDER BY id`).all(since, since, since))
        .map((r) => ({ ...r, in_window: true }));
    const seen = new Set(rows.map((r) => String(r.id)));
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        const want = [...new Set(rows.map((r) => r.broadcast_id).filter((id) => id != null && !seen.has(String(id))))];
        if (!want.length) break;
        const parents = await conn.prepare(`SELECT ${cols} FROM streams WHERE id IN (${want.map(() => '?').join(',')})`).all(...want);
        if (!parents.length) break;
        for (const p of parents) seen.add(String(p.id));
        rows = rows.concat(parents.map((p) => ({ ...p, in_window: false })));
    }
    const keys = rows.map((r) => keyOf(r.id));
    const byKey = new Map();
    if (keys.length) {
        for (const d of await conn.prepare(`SELECT broadcast_key, device, updated_at FROM broadcast_device_state WHERE broadcast_key IN (${keys.map(() => '?').join(',')})`).all(...keys)) byKey.set(String(d.broadcast_key), d);
    }
    // Rows updated inside the window for parts the stream fetch did not return (missing or
    // deleted parts) are evidence too — filtering to generated keys would hide them.
    for (const d of await conn.prepare('SELECT broadcast_key, device, updated_at FROM broadcast_device_state WHERE updated_at >= ?').all(since)) {
        if (!byKey.has(String(d.broadcast_key))) byKey.set(String(d.broadcast_key), d);
    }
    const devices = [...byKey.values()];
    const report = analyzeDeviceRows({ streams: rows, devices });
    report.window = { days, since, streams: rows.length, deviceRows: devices.length };
    if (asJson) console.log(JSON.stringify(report, null, 1));
    else {
        const t = report.totals;
        console.log(`device-switch evaluation: ${t.parts} parts (${t.ancestors} ancestors fetched for closure), ${t.shows} shows (${t.multiPart} multi-part), ${t.switches} cross-part final-class changes, ${t.partsWithDevice} parts with a recorded device`);
        console.log(`last-observation lag after part start (upper bound on known-after-start): ${report.timing.samples} samples, median ${report.timing.medianMs}ms, max ${report.timing.maxMs}ms`);
        for (const s of report.shows) {
            if (s.parts.length > 1 || s.switches.length) console.log(`  show ${s.rootId}: parts ${s.parts.map((p) => `${p.id}(${p.device || '?'})`).join(' -> ')}${s.switches.length ? ` switches ${s.switches.map((w) => `${w.fromDevice}->${w.toDevice}`).join(', ')}` : ''}`);
        }
        for (const a of report.anomalies) console.log(`  ANOMALY ${a.type} stream ${a.streamId}: ${a.detail}`);
        for (const n of report.notes) console.log(`  note ${n.type} stream ${n.streamId}: ${n.detail}`);
        console.log(report.ok ? 'device evaluation clean' : 'device evaluation NOT clean: see anomalies');
    }
    await db.close().catch(() => {});
    process.exit(report.ok ? 0 : 1);
}

if (require.main === module) {
    main().catch((e) => { console.error(e); process.exit(2); });
} else {
    module.exports = { analyzeDeviceRows, MAX_HOPS };
}
