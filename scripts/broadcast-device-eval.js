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
 *   - which multi-part shows switched device class between parts (seamless switching, proven
 *     from data rather than studio behaviour alone),
 *   - how long after a part starts its device usually becomes known (updated_at − started_at):
 *     before that moment a fresh studio cannot yet compare against the previous part — the
 *     maintenance-timing number to watch,
 *   - anomalies: orphan parts, cycles, device rows keyed to no part in the window set, invalid
 *     device values, and device rows timestamped before their part started.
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

const msOf = (v) => {
    if (v == null) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
};
const keyOf = (id) => `s:${id}`;

/**
 * streams: [{ id, broadcast_id, started_at, created_at }] (times ms or ISO), closed under
 * broadcast_id. devices: [{ broadcast_key, device, updated_at }].
 * Returns { shows: [{rootId, parts:[{id, device, detectMs}], switches:[{fromId,toId,fromDevice,toDevice,detectMs}], devicesSeen}],
 *           timing: {samples, medianMs, maxMs}, totals: {shows, multiPart, switches, partsWithDevice, parts},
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
            start: msOf(r.started_at != null ? r.started_at : r.created_at),
        });
    }
    const devByKey = new Map();
    for (const d of devices) {
        const key = d.broadcast_key != null ? String(d.broadcast_key) : '';
        const m = /^s:(\d+)$/.exec(key);
        if (!m) { anomalies.push({ type: 'bad-device-key', streamId: key || null, detail: `device row key ${JSON.stringify(key)} is not s:<streamId>` }); continue; }
        if (!DEVICES.has(d.device)) { anomalies.push({ type: 'bad-device-value', streamId: m[1], detail: `device ${JSON.stringify(d.device)} is not desktop/phone/tablet` }); continue; }
        if (!byId.has(m[1])) { notes.push({ type: 'device-row-outside-window', streamId: m[1], detail: 'device row for a part outside the closed stream set' }); continue; }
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
    const detectSamples = [];
    let switchesTotal = 0;
    let partsWithDevice = 0;
    for (const [root, parts] of byRoot) {
        parts.sort((a, b) => ((a.start || 0) - (b.start || 0)) || (Number(a.id) - Number(b.id)));
        const shaped = parts.map((p) => {
            const row = devByKey.get(keyOf(p.id));
            let detectMs = null;
            if (row) {
                partsWithDevice++;
                if (row.at != null && p.start != null) {
                    detectMs = row.at - p.start;
                    if (detectMs < 0) anomalies.push({ type: 'device-before-part-start', streamId: p.id, detail: `device recorded ${-detectMs}ms before the part started` });
                    else detectSamples.push(detectMs);
                }
            }
            return { id: p.id, device: row ? row.device : null, detectMs };
        });
        const switches = [];
        for (let i = 1; i < shaped.length; i++) {
            const from = shaped[i - 1];
            const to = shaped[i];
            if (from.device && to.device && from.device !== to.device) {
                switches.push({ fromId: from.id, toId: to.id, fromDevice: from.device, toDevice: to.device, detectMs: to.detectMs });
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
    detectSamples.sort((a, b) => a - b);
    const timing = {
        samples: detectSamples.length,
        medianMs: detectSamples.length ? detectSamples[Math.floor(detectSamples.length / 2)] : null,
        maxMs: detectSamples.length ? detectSamples[detectSamples.length - 1] : null,
    };
    anomalies.sort((a, b) => String(a.type).localeCompare(String(b.type)) || String(a.streamId).localeCompare(String(b.streamId)));
    return {
        shows,
        timing,
        totals: { shows: shows.length, multiPart: shows.filter((s) => s.parts.length > 1).length, switches: switchesTotal, partsWithDevice, parts: byId.size },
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
    await db.initDb();
    const conn = db.getDb();
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const cols = 'id, broadcast_id, started_at, created_at';
    let rows = await conn.prepare(`SELECT ${cols} FROM streams WHERE created_at >= ? ORDER BY id`).all(since);
    const seen = new Set(rows.map((r) => String(r.id)));
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        const want = [...new Set(rows.map((r) => r.broadcast_id).filter((id) => id != null && !seen.has(String(id))))];
        if (!want.length) break;
        const parents = await conn.prepare(`SELECT ${cols} FROM streams WHERE id IN (${want.map(() => '?').join(',')})`).all(...want);
        if (!parents.length) break;
        for (const p of parents) seen.add(String(p.id));
        rows = rows.concat(parents);
    }
    const keys = rows.map((r) => keyOf(r.id));
    const devices = keys.length
        ? await conn.prepare(`SELECT broadcast_key, device, updated_at FROM broadcast_device_state WHERE broadcast_key IN (${keys.map(() => '?').join(',')})`).all(...keys)
        : [];
    const report = analyzeDeviceRows({ streams: rows, devices });
    report.window = { days, since, streams: rows.length, deviceRows: devices.length };
    if (asJson) console.log(JSON.stringify(report, null, 1));
    else {
        const t = report.totals;
        console.log(`device-switch evaluation: ${t.parts} parts, ${t.shows} shows (${t.multiPart} multi-part), ${t.switches} cross-part device switches, ${t.partsWithDevice} parts with a recorded device`);
        console.log(`device known-after-start timing: ${report.timing.samples} samples, median ${report.timing.medianMs}ms, max ${report.timing.maxMs}ms`);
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
