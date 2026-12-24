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
 *   - anomalies: orphan parts, cycles, malformed device keys, device rows keyed to parts that do
 *     not exist (a row for an existing part outside the window is only a note), invalid device
 *     values, device rows with a missing or unparseable time (never used as an observation, so
 *     they cannot invent a switch), device rows last observed before their part's row was created
 *     (a report after creation but before a reserved row's first media counts as known at start), parts
 *     whose start times cannot be ordered, and parts that start before their linked ancestor
 *     (lineage order is kept: the resolved root is always the show's first part).
 * The window is an interval overlap: a part is in it when it is still running or ended at or after
 * the cutoff; linked ancestors are fetched for closure only.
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

// Exactly the two stored UTC shapes are timestamps: naive PostgreSQL text ('YYYY-MM-DD HH:MM[:SS[.f]]',
// ov_now(), UTC wall time, never the reader's local zone) and ISO with an explicit zone ('…T…Z' or
// '…+HH:MM', ov_now_iso()). Anything else — blank text, '12/20/2026', 'March 3' — is NOT a time
// (Date.parse would read those in the local zone or invent a year), so it is reported as bad, not
// guessed (review round 4 on #1645).
const TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const msOf = (v) => {
    if (v == null) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
    const m = TIME_RE.exec(String(v).trim());
    if (!m) return null;
    const [, y, mo, d, h, mi, sec = '00', frac = '', zone] = m;
    if (+h > 23 || +mi > 59 || +sec > 59) return null;
    let offsetMs = 0; // no zone: naive text is UTC wall time
    if (zone && zone.toUpperCase() !== 'Z') {
        const digits = zone.slice(1).replace(':', '');
        const oh = Number(digits.slice(0, 2)), om = Number(digits.slice(2) || 0);
        if (oh > 23 || om > 59) return null;
        offsetMs = (zone[0] === '-' ? -1 : 1) * (oh * 60 + om) * 60000;
    }
    const base = Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec);
    const day = new Date(base);
    if (day.getUTCFullYear() !== +y || day.getUTCMonth() !== +mo - 1 || day.getUTCDate() !== +d) return null; // '2026-02-30' is not a day
    return base + Math.round(Number(`0${frac}`) * 1000) - offsetMs;
};
// TIME_RE for PostgreSQL (ARE), used by the CLI's fetch so SQL and JS agree on what is a time.
const PG_TIME_RE = '^\\s*[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]+)?)?\\s*([Zz]|[+-][0-9]{2}(:?[0-9]{2})?)?\\s*$';
// A time column: absent (null), or present and parseable, or present and bad (blank text included).
const timeOf = (v) => (v == null ? { state: 'none', ms: null } : (msOf(v) == null ? { state: 'bad', ms: null } : { state: 'ok', ms: msOf(v) }));
const keyOf = (id) => `s:${id}`;

// Window membership is decided in JS over normalized instants (review rounds on #1645: text
// comparison of naive 'YYYY-MM-DD HH:MM:SS' columns against an ISO 'T…Z' cutoff omits the boundary
// day, because ' ' < 'T'). A part is the interval [start, end]; it is in the window when that
// interval reaches the cutoff: ended at or after it, or still running (no ended_at). A part that
// ended before the cutoff is out, whatever its start — and is only ever fetched as a linked
// ancestor of an in-window part, never as a part of the window (round 4: the old any-column rule
// dropped long-running parts that started before the cutoff, and the old day fetch pulled in
// unrelated parts that ended earlier on the cutoff day). An end that is present but not a
// timestamp cannot be placed, so it stays in as (malformed) evidence.
const inWindowOf = (row, sinceMs) => {
    const end = timeOf(row.ended_at);
    if (end.state !== 'ok') return true; // running (none) or unplaceable (bad): never silently dropped
    return end.ms >= sinceMs;
};
const deviceInWindow = (d, sinceMs) => {
    const ms = msOf(d.updated_at);
    return ms == null || ms >= sinceMs; // missing or unparseable rows stay as (malformed) evidence, never silently dropped
};
// The coarse SQL predicate's day text (YYYY-MM-DD in UTC) for a cutoff instant.
const sinceDayOf = (sinceMs) => new Date(sinceMs).toISOString().slice(0, 10);

/**
 * streams: [{ id, broadcast_id, started_at, created_at, ended_at, in_window? }] (times ms or text),
 * closed under broadcast_id; in_window marks the window's own parts (ancestors fetched for closure
 * are false and excluded from stats and switch pairs). devices: [{ broadcast_key, device,
 * updated_at }] (the row is the LAST observation of that part's device class). knownPartIds: ids
 * of device rows' parts that exist in streams but are outside the evaluated set (the CLI looks
 * them up), so a row for a known out-of-window part is a note, and only a row whose part does not
 * exist at all is a missing-part anomaly.
 * Each part's observation is 'ok' (a valid row with a valid time), 'none' (no row: the studio
 * never reported — silence, not an anomaly) or 'invalid' (a row exists but its key, device or time
 * is bad: flagged, and never used as a device class, so it cannot invent a switch).
 * Parts of a show are ordered by lineage first (an ancestor always precedes its descendants, the
 * resolved root is always first and is the show's rootId) and by start time among parts the links
 * do not order. When start times cannot order two such parts (missing, bad or equal), the show is
 * flagged ambiguous-part-order and reports no switches; a descendant that starts before its
 * ancestor keeps lineage order and is flagged part-starts-before-ancestor.
 * Returns { shows: [{rootId, parts:[{id, device, observation, lastSeenLagMs, inWindow}], switches:[{fromId,toId,fromDevice,toDevice,lastSeenLagMs}], devicesSeen, orderAmbiguous}],
 *           timing: {samples, medianMs, maxMs}, totals: {shows, multiPart, switches, partsWithDevice, parts, ancestors},
 *           anomalies, notes, ok }.
 */
function analyzeDeviceRows(input) {
    const streams = (input && input.streams) || [];
    const devices = (input && input.devices) || [];
    const knownPartIds = new Set(((input && input.knownPartIds) || []).map(String));
    const anomalies = [];
    const notes = [];
    const byId = new Map();
    const partAnomalies = new Map(); // id -> anomalies, reported only when the part belongs to an evaluated show
    for (const r of streams) {
        const id = r.id;
        if (id == null || byId.has(String(id))) continue;
        // A present-but-unparseable timestamp is corrupted evidence, not a silent non-event:
        // flag it instead of letting the row sort/filter as if the time were absent.
        const own = [];
        for (const col of ['started_at', 'created_at', 'ended_at']) {
            if (timeOf(r[col]).state === 'bad') own.push({ type: 'bad-part-timestamp', streamId: id, detail: `${col} ${JSON.stringify(r[col])} is not a parseable timestamp` });
        }
        partAnomalies.set(String(id), own);
        byId.set(String(id), {
            id,
            parent: r.broadcast_id != null && String(r.broadcast_id) !== String(id) ? r.broadcast_id : null,
            start: msOf(r.started_at) ?? msOf(r.created_at),
            created: msOf(r.created_at),
            inWindow: r.in_window != null ? !!r.in_window : true,
        });
    }
    // Device rows: a bad key, value or time is an observation that exists but cannot be used —
    // distinct from no observation at all.
    const devByKey = new Map();
    for (const d of devices) {
        const key = d.broadcast_key != null ? String(d.broadcast_key) : '';
        const m = /^s:([1-9]\d*)$/.exec(key);
        if (!m) { anomalies.push({ type: 'bad-device-key', streamId: key || null, detail: `device row key ${JSON.stringify(d.broadcast_key == null ? null : d.broadcast_key)} is not s:<streamId>` }); continue; }
        const pid = m[1];
        if (!byId.has(pid)) {
            if (knownPartIds.has(pid)) notes.push({ type: 'device-row-out-of-window-part', streamId: pid, detail: `device row keys part ${pid}, which exists but is outside the evaluated window` });
            else anomalies.push({ type: 'device-row-unknown-part', streamId: pid, detail: `device row keys part ${pid}, which does not exist in streams (missing part or lost evidence)` });
            continue;
        }
        const problems = [];
        if (!DEVICES.has(d.device)) problems.push({ type: 'bad-device-value', streamId: pid, detail: `device ${JSON.stringify(d.device)} is not desktop/phone/tablet` });
        const t = timeOf(d.updated_at);
        if (t.state === 'none') problems.push({ type: 'device-time-missing', streamId: pid, detail: 'device row has no updated_at: the observation cannot be placed in time' });
        else if (t.state === 'bad') problems.push({ type: 'bad-device-time', streamId: pid, detail: `device updated_at ${JSON.stringify(d.updated_at)} is not a parseable timestamp` });
        devByKey.set(keyOf(pid), problems.length ? { invalid: problems } : { device: d.device, at: t.ms });
    }
    // Root each part by walking explicit links (bounded); cycles and orphans are anomalies.
    const rootOf = new Map();
    const depthOf = new Map();
    const ancestorsOf = new Map();
    for (const p of byId.values()) {
        let cur = p;
        const seen = new Set([String(cur.id)]);
        const chain = [];
        let hops = 0;
        let broken = null;
        while (cur.parent != null) {
            const parent = byId.get(String(cur.parent));
            if (!parent) { broken = { type: 'orphan-part', streamId: p.id, detail: `broadcast_id ${cur.parent} not in the closed set` }; break; }
            if (seen.has(String(parent.id))) { broken = { type: 'cycle', streamId: p.id, detail: `broadcast_id chain cycles at ${parent.id}` }; break; }
            if (++hops > MAX_HOPS) { broken = { type: 'chain-too-deep', streamId: p.id, detail: `chain exceeds ${MAX_HOPS} hops` }; break; }
            seen.add(String(parent.id));
            chain.push(String(parent.id));
            cur = parent;
        }
        if (broken) {
            // Only a part of the window is evidence; an out-of-window part breaks its in-window
            // descendants' walks too, and they are flagged themselves.
            if (p.inWindow) anomalies.push(broken);
            continue;
        }
        rootOf.set(String(p.id), String(cur.id));
        depthOf.set(String(p.id), chain.length);
        ancestorsOf.set(String(p.id), new Set(chain));
    }
    const byRoot = new Map();
    for (const [pid, root] of rootOf) {
        if (!byRoot.has(root)) byRoot.set(root, []);
        byRoot.get(root).push(byId.get(pid));
    }
    const shows = [];
    const lagSamples = [];
    let switchesTotal = 0;
    let partsWithDevice = 0;
    let inWindowParts = 0;
    let ancestorParts = 0;
    for (const [root, members] of byRoot) {
        // A show with no part in the window is not evaluated (an unrelated part that ended before
        // the cutoff is not evidence of anything in this window).
        if (!members.some((p) => p.inWindow)) continue;
        for (const p of members) anomalies.push(...(partAnomalies.get(String(p.id)) || []));
        // Lineage order: place a part only after all its ancestors (the root first); among parts
        // ready together, the earliest provable start goes first. Times that cannot decide between
        // ready parts make the order ambiguous.
        const placed = new Set();
        const parts = [];
        let orderAmbiguous = false;
        while (parts.length < members.length) {
            const ready = members.filter((p) => !placed.has(String(p.id)) && [...ancestorsOf.get(String(p.id))].every((a) => placed.has(a)));
            ready.sort((a, b) => ((a.start == null) - (b.start == null)) || ((a.start ?? 0) - (b.start ?? 0)) || (Number(a.id) - Number(b.id)));
            const next = ready[0];
            if (ready.length > 1 && (next.start == null || ready[1].start == null || ready[1].start === next.start)) orderAmbiguous = true;
            placed.add(String(next.id));
            parts.push(next);
        }
        if (orderAmbiguous) anomalies.push({ type: 'ambiguous-part-order', streamId: root, detail: `show ${root}: start times cannot order parts the broadcast_id links leave unordered (missing, bad or equal starts); no switch is reported for it` });
        for (const p of parts) {
            for (const a of ancestorsOf.get(String(p.id))) {
                const anc = byId.get(a);
                if (p.start != null && anc.start != null && p.start < anc.start) {
                    anomalies.push({ type: 'part-starts-before-ancestor', streamId: p.id, detail: `part starts ${anc.start - p.start}ms before its linked ancestor ${anc.id}; lineage order kept` });
                }
            }
        }
        const shaped = parts.map((p) => {
            const row = devByKey.get(keyOf(p.id));
            let lastSeenLagMs = null;
            if (p.inWindow) inWindowParts++;
            else ancestorParts++;
            let observation = 'none';
            if (row && row.invalid) {
                observation = 'invalid';
                anomalies.push(...row.invalid);
            } else if (row) {
                observation = 'ok';
                if (p.inWindow) partsWithDevice++;
                if (p.start != null) {
                    // A reserved row's started_at moves to its first media (database.js confirmOpenrePublication,
                    // native), after the studio saved its device on connect. A report between the row's creation
                    // and its start was known at start (lag 0); only one older than the row itself is impossible.
                    const floor = p.created != null && p.created < p.start ? p.created : p.start;
                    if (row.at < floor) anomalies.push({ type: 'device-before-part-start', streamId: p.id, detail: `device last observed ${floor - row.at}ms before the part's row was created` });
                    else {
                        lastSeenLagMs = Math.max(0, row.at - p.start);
                        if (p.inWindow) lagSamples.push(lastSeenLagMs);
                    }
                }
            }
            return { id: p.id, device: observation === 'ok' ? row.device : null, observation, lastSeenLagMs, inWindow: p.inWindow };
        });
        // Switches compare consecutive parts only when both are in-window: an out-of-window
        // ancestor never forms a pair with the first in-window part (nothing proves they were
        // consecutive observations of one show inside this window). An ambiguous order reports none.
        const switches = [];
        for (let i = 1; i < shaped.length && !orderAmbiguous; i++) {
            const from = shaped[i - 1];
            const to = shaped[i];
            if (!from.inWindow || !to.inWindow) continue;
            if (from.device && to.device && from.device !== to.device) {
                switches.push({ fromId: from.id, toId: to.id, fromDevice: from.device, toDevice: to.device, lastSeenLagMs: to.lastSeenLagMs });
            }
        }
        switchesTotal += switches.length;
        shows.push({
            rootId: byId.get(root).id,
            parts: shaped,
            switches,
            devicesSeen: [...new Set(shaped.map((p) => p.device).filter(Boolean))],
            orderAmbiguous,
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
    notes.sort((a, b) => String(a.type).localeCompare(String(b.type)) || String(a.streamId).localeCompare(String(b.streamId)));
    return {
        shows,
        timing,
        totals: { shows: shows.length, multiPart: shows.filter((s) => s.parts.filter((p) => p.inWindow).length > 1).length, switches: switchesTotal, partsWithDevice, parts: inWindowParts, ancestors: ancestorParts },
        anomalies,
        notes,
        ok: anomalies.length === 0,
    };
}

/**
 * The CLI's read of the window (read-only; exported so tests run it against a migrated database).
 * SQL only narrows coarsely and can never omit a candidate; JS decides membership over normalized
 * instants (inWindowOf / deviceInWindow):
 *   - parts: every part not ended before the cutoff day (any end text from that UTC day on), every
 *     running part (no ended_at, however old its start) and every part whose end is not a
 *     timestamp. Only in-window parts seed the evaluation; parts that ended before the cutoff are
 *     dropped unless a linked in-window part reaches them through broadcast_id (then they are
 *     ancestors, fetched for closure, never window parts).
 *   - device rows: every row of a fetched part, plus rows of other keys updated from the cutoff day
 *     on or whose updated_at is missing, blank or not a timestamp (those cannot be placed, so they
 *     are surfaced, never hidden by the time filter). For those rows' part ids the streams table
 *     says which parts exist (known, outside the window: a note) and which do not (missing: an
 *     anomaly).
 */
async function collectEvidence(conn, sinceMs) {
    const cols = 'id, broadcast_id, started_at, ended_at, created_at';
    // One day of slack: an end written with a negative offset ('…T23:00:00-05:00') carries a text
    // day up to one day earlier than its UTC instant.
    const day = sinceDayOf(sinceMs - 86400000);
    const dayOf = (col) => `substr(replace(${col}, 'T', ' '), 1, 10) >= ?`;
    // The same shapes msOf accepts (passed as a parameter: '?' is the placeholder), plus ov_ts for
    // calendar checks: a time JS would call bad is always fetched, never filtered out by its text.
    const unplaceable = (col) => `${col} IS NULL OR ${col} !~ ? OR ov_ts(${col}) IS NULL`;
    const candidates = await conn.prepare(`SELECT ${cols} FROM streams WHERE ${unplaceable('ended_at')} OR ${dayOf('ended_at')} ORDER BY id`).all(PG_TIME_RE, day);
    let rows = candidates.filter((r) => inWindowOf(r, sinceMs)).map((r) => ({ ...r, in_window: true }));
    const seen = new Set(rows.map((r) => String(r.id)));
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        const want = [...new Set(rows.map((r) => r.broadcast_id).filter((id) => id != null && !seen.has(String(id))).map(String))];
        if (!want.length) break;
        const parents = await conn.prepare(`SELECT ${cols} FROM streams WHERE id IN (${want.map(() => '?').join(',')})`).all(...want);
        if (!parents.length) break;
        for (const p of parents) seen.add(String(p.id));
        // A linked part reached only through broadcast_id is an ancestor, even if its own end is
        // inside the window (it was not a seed only because it was already seen as one).
        rows = rows.concat(parents.map((p) => ({ ...p, in_window: false })));
    }
    const keys = rows.map((r) => keyOf(r.id));
    const byKey = new Map();
    if (keys.length) {
        for (const d of await conn.prepare(`SELECT broadcast_key, device, updated_at FROM broadcast_device_state WHERE broadcast_key IN (${keys.map(() => '?').join(',')})`).all(...keys)) byKey.set(String(d.broadcast_key), d);
    }
    for (const d of await conn.prepare(`SELECT broadcast_key, device, updated_at FROM broadcast_device_state WHERE ${unplaceable('updated_at')} OR ${dayOf('updated_at')}`).all(PG_TIME_RE, day)) {
        if (!byKey.has(String(d.broadcast_key)) && deviceInWindow(d, sinceMs)) byKey.set(String(d.broadcast_key), d);
    }
    const devices = [...byKey.values()];
    const unmatched = [...new Set(devices.map((d) => /^s:([1-9]\d*)$/.exec(String(d.broadcast_key ?? '')))
        .filter((m) => m && !seen.has(m[1])).map((m) => m[1]))];
    const knownPartIds = [];
    for (let i = 0; i < unmatched.length; i += 500) {
        const chunk = unmatched.slice(i, i + 500);
        for (const r of await conn.prepare(`SELECT id FROM streams WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) knownPartIds.push(String(r.id));
    }
    return { streams: rows, devices, knownPartIds };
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
    const sinceMs = Date.now() - days * 86400000;
    const since = new Date(sinceMs).toISOString();
    const evidence = await collectEvidence(conn, sinceMs);
    const devices = evidence.devices;
    const rows = evidence.streams;
    const report = analyzeDeviceRows(evidence);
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
    module.exports = { analyzeDeviceRows, collectEvidence, inWindowOf, deviceInWindow, sinceDayOf, msOf, MAX_HOPS };
}
