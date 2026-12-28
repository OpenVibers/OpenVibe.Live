'use strict';
/**
 * OpenVibe.Live — DVR hover pictures from the stream's own thumbnails.
 *
 * Live already takes a still of every live stream for its thumbnail
 * (server/streaming/live-thumb-cadence.js → media-proxy/live-thumbs.js). This
 * module keeps a small copy of those stills for the length of the stream and
 * offers them as the frames index the DVR bar already paints
 * (public/js/stream-player.js _dvrFramesCell, ov-timeline `frames`).
 *
 *   - Only what the thumbnail already took: the hook in live-thumbs.js hands
 *     each fresh thumbnail file here. No second decoder, no extra frame grab —
 *     resizing a JPEG with sharp is image work, never video ingest.
 *   - 160 px wide tiles; a sprite sheet per 12 tiles (~6 min at the 30 s
 *     cadence) so a long stream is a handful of files. Recent, not yet
 *     sheeted tiles are served individually near the live edge.
 *   - `at_ms` counts from the start of the ACTIVE recording part
 *     (recorder's mediaStartedAt, the footage's own time 0). A restarted
 *     stream records a new part under a new VOD: noting it deletes the old
 *     part's files at once, and the index only ever names the active part —
 *     a picture of another part can never resolve.
 *   - Under server/paths.js' data folder (`dvr-frames/`), a hard per-part
 *     sheet cap and a total byte cap, swept some time after the stream ends.
 *     In-memory state is only a mutex and a byte tally for the total cap
 *     (recounted from disk when unknown, old or near the cap): everything
 *     rebuilds from disk, so a restart mid-stream loses nothing.
 *   - Off under LIVE_DRILL. No database table.
 */
const fs = require('fs');
const path = require('path');
const paths = require('../paths');
const drill = require('../drill');

const config = {
    tileW: 160,
    tileH: 90,
    sheetCols: 4,
    sheetRows: 3,          // 12 tiles per sheet ≈ 6 min at the 30 s cadence
    maxSheetsPerPart: 48,  // ≈ 5 h of stream; older sheets fall off the front
    maxDistanceMs: 30000,  // thumbnail cadence is ~30 s: nothing nearer exists
    retentionMs: 60 * 60 * 1000,   // part files die some time after the stream ends
    maxTotalBytes: 256 * 1024 * 1024,
    recentAdvertised: 8,   // un-sheeted tiles named individually near the live edge
    capRecountMs: 10 * 60 * 1000,  // a full count of the folder at least this often
};

// The total byte cap without a stat of every picture on each note: the last
// full count plus every byte written here since. Deletes are not taken off,
// so the tally only ever over-counts and a full count runs no later than the
// cap needs one. Null until the first count.
const capTally = { bytes: null, at: 0 };

const locks = new Map();   // streamId → tail promise (serializes notes per stream)

function dir() {
    return paths.data('dvr-frames');
}

function validId(v) {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function validVod(v) {
    const s = String(v == null ? '' : v);
    return /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : null;
}

function partDir(streamId, vodId) {
    const sid = validId(streamId), vod = validVod(vodId);
    if (sid == null || !vod) return null;
    return path.join(dir(), String(sid), vod);
}

const SHEET_RE = /^sheet-(\d+)\.jpg$/;
const TILE_RE = /^t-(\d+)\.jpg$/;
const FILE_RE = /^(?:sheet-\d+|t-\d+)\.jpg$/;

/** The active recording for a stream: its VOD and the footage's time 0. */
function activePart(streamId, opts = {}) {
    if (opts.vodId != null || opts.partStartMs != null) {
        const vod = validVod(opts.vodId);
        const start = Number(opts.partStartMs);
        if (!vod || !Number.isFinite(start) || start <= 0) return null;
        return { vodId: vod, partStartMs: start };
    }
    let rec = null;
    try { rec = require('./recorder').getActiveRecording(Number(streamId)); } catch { return null; }
    if (!rec || rec.clipsOnly) return null;
    const vod = validVod(rec.vodId);
    const start = Number(rec.mediaStartedAt || rec.startedAt);
    if (!vod || !Number.isFinite(start) || start <= 0) return null;
    return { vodId: vod, partStartMs: start };
}

/** Run fn after the stream's pending note (per-stream mutex, never rejects). */
function chained(streamId, fn) {
    const tail = (locks.get(streamId) || Promise.resolve()).then(fn, fn);
    locks.set(streamId, tail.catch(() => {}));
    return tail;
}

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** The part on disk: sheets (with tiles) and un-sheeted tiles, oldest first. */
function readPart(streamId, vodId) {
    const pdir = partDir(streamId, vodId);
    if (!pdir) return null;
    let names;
    try { names = fs.readdirSync(pdir); } catch { return null; }
    const meta = readJson(path.join(pdir, 'part.json'));
    if (!meta || validVod(meta.vodId) !== validVod(vodId) || !Number.isFinite(Number(meta.partStartMs))) return null;
    const sheets = [];
    for (const n of names) {
        const m = SHEET_RE.exec(n);
        if (!m) continue;
        const sidecar = readJson(path.join(pdir, `sheet-${m[1]}.json`));
        if (!sidecar || !Array.isArray(sidecar.tiles)) continue;
        const tiles = sidecar.tiles
            .filter((t) => Number.isSafeInteger(Number(t.at_ms)) && Number.isSafeInteger(Number(t.index)))
            .map((t) => ({ index: Number(t.index), at_ms: Number(t.at_ms) }))
            .sort((a, b) => a.at_ms - b.at_ms);
        if (!tiles.length) continue;
        sheets.push({
            n: Number(m[1]), file: n,
            from_ms: tiles[0].at_ms, to_ms: tiles[tiles.length - 1].at_ms + 1,
            tiles,
        });
    }
    sheets.sort((a, b) => a.n - b.n);
    const recent = names
        .map((n) => TILE_RE.exec(n))
        .filter(Boolean)
        .map((m) => ({ atMs: Number(m[1]), file: `t-${m[1]}.jpg` }))
        .sort((a, b) => a.atMs - b.atMs);
    return { dir: pdir, partStartMs: Number(meta.partStartMs), sheets, recent };
}

function sheetSize() {
    return Math.max(2, config.sheetCols * config.sheetRows);
}

/**
 * File one fresh thumbnail still as a 160 px tile of the stream's active
 * recording part. Resolves to { atMs } or null (nothing recorded, drill mode,
 * or the file unusable). Never throws, never breaks the thumbnail path.
 */
async function noteThumbnail(streamId, srcPath, opts = {}) {
    const sid = validId(streamId);
    if (sid == null || drill.enabled) return null;
    if (!srcPath || !fs.existsSync(srcPath)) return null;
    const part = activePart(sid, opts);
    if (!part) return null;
    const now = opts.now || Date.now();
    const atMs = Math.floor(now - part.partStartMs);
    if (!(atMs >= 0) || atMs > 12 * 3600 * 1000) return null;
    return chained(sid, async () => {
        let sharp;
        try { sharp = require('sharp'); } catch { return null; }
        const pdir = partDir(sid, part.vodId);
        try { fs.mkdirSync(pdir, { recursive: true }); } catch { return null; }
        // A restarted stream records a new part under a new VOD: the old
        // part's pictures must never resolve again, so they go at once.
        try {
            for (const sib of fs.readdirSync(path.join(dir(), String(sid)))) {
                if (sib !== part.vodId) fs.rmSync(path.join(dir(), String(sid), sib), { recursive: true, force: true });
            }
        } catch { /* first part, or already clean */ }
        try {
            fs.writeFileSync(path.join(pdir, 'part.json'), JSON.stringify({ vodId: part.vodId, partStartMs: part.partStartMs }));
        } catch { return null; }
        const tile = `t-${atMs}.jpg`;
        const tilePath = path.join(pdir, tile);
        if (!fs.existsSync(tilePath)) {
            let buf = null;
            try {
                buf = await sharp(srcPath).resize(config.tileW, config.tileH, { fit: 'cover' }).jpeg({ quality: 70 }).toBuffer();
            } catch { return null; }
            if (!buf || !buf.length) return null;
            const tmp = path.join(pdir, `.${tile}.tmp`);
            try { fs.writeFileSync(tmp, buf); fs.renameSync(tmp, tilePath); } catch { try { fs.unlinkSync(tmp); } catch { /* */ } return null; }
            noteWritten(buf.length);
        }
        const state = readPart(sid, part.vodId);
        if (!state) return { atMs };
        // Enough un-sheeted tiles: press them into one sprite sheet.
        const size = sheetSize();
        while (state.recent.length >= size) {
            const batch = state.recent.slice(0, size);
            const n = state.sheets.length ? state.sheets[state.sheets.length - 1].n + 1 : 0;
            let sheet = null;
            try {
                const tiles = await Promise.all(batch.map((t) => sharp(path.join(pdir, t.file)).toBuffer()));
                const cols = config.sheetCols;
                const composed = await Promise.all(tiles.map((input, i) => sharp(input)
                    .resize(config.tileW, config.tileH, { fit: 'cover' }).toBuffer()
                    .then((b) => ({ input: b, left: (i % cols) * config.tileW, top: Math.floor(i / cols) * config.tileH }))));
                sheet = await sharp({
                    create: { width: cols * config.tileW, height: Math.ceil(tiles.length / cols) * config.tileH, channels: 3, background: '#000' },
                }).composite(composed).jpeg({ quality: 72 }).toBuffer();
            } catch { break; }
            if (!sheet || !sheet.length) break;
            const name = `sheet-${n}.jpg`;
            const tmp = path.join(pdir, `.${name}.tmp`);
            try {
                fs.writeFileSync(tmp, sheet);
                fs.renameSync(tmp, path.join(pdir, name));
                fs.writeFileSync(path.join(pdir, `sheet-${n}.json`),
                    JSON.stringify({ n, tiles: batch.map((t, i) => ({ index: i, at_ms: t.atMs })) }));
            } catch { try { fs.unlinkSync(tmp); } catch { /* */ } break; }
            noteWritten(sheet.length);
            for (const t of batch) { try { fs.unlinkSync(path.join(pdir, t.file)); } catch { /* */ } }
            state.recent.splice(0, batch.length);
            state.sheets.push({ n, file: name, from_ms: batch[0].atMs, to_ms: batch[batch.length - 1].atMs + 1, tiles: batch.map((t, i) => ({ index: i, at_ms: t.atMs })) });
        }
        // Hard per-part cap: a very long stream keeps its latest sheets.
        while (state.sheets.length > config.maxSheetsPerPart) {
            const oldest = state.sheets.shift();
            try { fs.unlinkSync(path.join(pdir, oldest.file)); } catch { /* */ }
            try { fs.unlinkSync(path.join(pdir, oldest.file.replace(/\.jpg$/, '.json'))); } catch { /* */ }
        }
        capAfterWrite();
        return { atMs };
    });
}

/**
 * A picture's URL as the index names it: root-relative to the picture route
 * (streaming/routes.js GET /:id/dvr-frames/:file). A bare file name would
 * resolve against the index URL (/api/streams/<id>/dvr-frames) to
 * /api/streams/<id>/<file>, which no route answers.
 */
function frameUrl(streamId, file) {
    return `/api/streams/${streamId}/dvr-frames/${file}`;
}

/**
 * The frames index the DVR bar paints, in the shape ov-timeline resolves
 * (frames-json-format-1217): ready sheets + recent tiles, or pending while
 * the stream has no stills yet. Ranges span the active part only; gaps stay
 * empty (an earlier part's bar positions map below 0, never to a frame).
 */
function indexFor(streamId, vodId, opts = {}) {
    const sid = validId(streamId);
    if (sid == null || drill.enabled) return null;
    const state = readPart(sid, vodId);
    if (!state) return null;
    const now = opts.now || Date.now();
    const to = Math.max(0, Math.floor(now - state.partStartMs));
    const cols = config.sheetCols, rows = config.sheetRows;
    const sheets = state.sheets.map((sh) => ({
        url: frameUrl(sid, sh.file),
        from_ms: sh.from_ms,
        to_ms: sh.to_ms,
        cols, rows,
        tile_w: config.tileW, tile_h: config.tileH,
        tiles: sh.tiles,
    }));
    const recent = state.recent.slice(-config.recentAdvertised).map((t) => ({ at_ms: t.atMs, url: frameUrl(sid, t.file) }));
    const status = (sheets.length || recent.length) ? 'ready' : 'pending';
    return {
        frames: {
            status,
            max_distance_ms: config.maxDistanceMs,
            sheets: status === 'ready' ? sheets : [],
            recent: status === 'ready' ? recent : [],
        },
        ranges: status === 'ready' ? [{ from_ms: 0, to_ms: to }] : [],
        gaps: [],
    };
}

/** The absolute path of a picture file of the active part, or null. */
function framePath(streamId, vodId, file) {
    const state = readPart(streamId, vodId);
    if (!state || typeof file !== 'string' || !FILE_RE.test(file)) return null;
    const abs = path.join(state.dir, file);
    try { return fs.existsSync(abs) && fs.statSync(abs).isFile() ? abs : null; } catch { return null; }
}

/**
 * Every image file under the frames folder, oldest first. `unsure` is set when
 * a folder could not be read (other than gone): that count is not a total.
 */
function allImages() {
    const root = dir();
    const out = [];
    const missed = (e) => { if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) out.unsure = true; };
    let streams;
    try { streams = fs.readdirSync(root); } catch (e) { missed(e); return out; }
    for (const sid of streams) {
        let parts;
        try { parts = fs.readdirSync(path.join(root, sid)); } catch (e) { missed(e); continue; }
        for (const vod of parts) {
            let names;
            try { names = fs.readdirSync(path.join(root, sid, vod)); } catch (e) { missed(e); continue; }
            for (const n of names) {
                if (!FILE_RE.test(n)) continue;
                const abs = path.join(root, sid, vod, n);
                try {
                    const st = fs.statSync(abs);
                    if (st.isFile()) out.push({ abs, mtime: st.mtimeMs, size: st.size });
                } catch { /* gone */ }
            }
        }
    }
    out.sort((a, b) => a.mtime - b.mtime);
    return out;
}

/** Hard total cap: oldest pictures fall off first. A full count (stats every picture). */
function enforceTotalCap() {
    const files = allImages();
    let total = files.reduce((s, f) => s + f.size, 0);
    for (const f of files) {
        if (total <= config.maxTotalBytes) break;
        try { fs.unlinkSync(f.abs); total -= f.size; } catch { /* */ }
    }
    // A folder that could not be read is not "nothing there": no tally, so the
    // next note counts again.
    capTally.bytes = files.unsure ? null : total;
    capTally.at = Date.now();
}

function noteWritten(bytes) {
    if (capTally.bytes != null) capTally.bytes += Number(bytes) || 0;
}

/** After a note: a full count only when the tally may be over the cap, or it is old or unknown. */
function capAfterWrite() {
    const age = Date.now() - capTally.at;   // a clock set back counts as old, never as fresh for longer
    if (capTally.bytes == null || capTally.bytes > config.maxTotalBytes
        || !(age >= 0 && age < config.capRecountMs)) enforceTotalCap();
}

function newestMtime(pdir) {
    let newest = 0;
    let names;
    try { names = fs.readdirSync(pdir); } catch { return 0; }
    for (const n of names) {
        try { newest = Math.max(newest, fs.statSync(path.join(pdir, n)).mtimeMs); } catch { /* */ }
    }
    return newest;
}

/**
 * Delete part folders of streams that are no longer live and idle past
 * retention, then enforce the total cap. liveIds overrides the DB read (tests).
 */
async function sweep(opts = {}) {
    if (drill.enabled) return { removed: 0 };
    const now = opts.now || Date.now();
    let live = opts.liveIds;
    if (!live) {
        try {
            const db = require('../db/database');
            live = new Set((await db.all('SELECT id FROM streams WHERE is_live = 1')).map((r) => Number(r.id)));
        } catch { return { removed: 0 }; }
    }
    let removed = 0;
    let streams;
    try { streams = fs.readdirSync(dir()); } catch { return { removed }; }
    for (const sid of streams) {
        if (live.has(Number(sid))) continue;
        const sdir = path.join(dir(), sid);
        let parts;
        try { parts = fs.readdirSync(sdir); } catch { continue; }
        for (const vod of parts) {
            const pdir = path.join(sdir, vod);
            if (newestMtime(pdir) > now - config.retentionMs) continue;
            try { fs.rmSync(pdir, { recursive: true, force: true }); removed++; } catch { /* */ }
        }
        try { if (!fs.readdirSync(sdir).length) fs.rmdirSync(sdir); } catch { /* */ }
    }
    enforceTotalCap();
    return { removed };
}

/**
 * Who may read a stream's DVR pictures (the picture route follows the same
 * rule as the thumbnail reads): the stream gate first (unlisted/private and
 * agent slots stay closed to who may not see them), then the active
 * recording's own VOD row. Agent slots open only to their streamer or staff
 * (the agent player has no DVR bar; nobody else is owed hover pictures).
 * Resolves to { stream, rec, vod, cache } or { denied }.
 */
async function checkAccess(req, streamId, deps = {}) {
    if (drill.enabled) return { denied: 404 };
    const sid = validId(streamId);
    if (sid == null) return { denied: 404 };
    const db = deps.db || require('../db/database');
    const gate = require('./stream-gate');
    let stream;
    try { stream = await db.get(gate.STREAM_GATE_SQL, [sid]); } catch { return { denied: 503 }; }
    if (!stream || gate.unlistedStreamClosed(req, stream)) return { denied: 404 };
    const recorder = deps.recorder || require('./recorder');
    let rec = null;
    try { rec = recorder.getActiveRecording(sid); } catch { return { denied: 503 }; }
    if (!rec || rec.clipsOnly || !validVod(rec.vodId)) return { denied: 404 };
    if (stream.managed_stream_kind === 'agent') {
        const mine = !!(req.user && (Number(req.user.id) === Number(stream.user_id)
            || require('../auth/permissions').isStaff(req.user)));
        if (!mine) return { denied: 404 };
    }
    const media = deps.media || require('../media-client');
    const access = deps.access || require('../media-proxy/access');
    let vod = deps.vod !== undefined ? deps.vod : null;
    if (deps.vod === undefined) {
        try { vod = await media.getVod(rec.vodId); } catch { vod = null; }
    }
    let probe = vod;
    if (!probe) {
        let visibility = 'private';
        try { visibility = await db.resolveStreamVodVisibility(stream); } catch { /* stay private */ }
        probe = { user_id: stream.user_id, stream_id: sid, visibility };
    }
    let seen = false;
    try { seen = await access.canView(req.user, probe); } catch { seen = false; }
    if (!seen) return { denied: 404 };
    const visibility = probe.visibility || (probe.is_public ? 'public' : 'private');
    const cache = visibility === 'public' && stream.managed_stream_kind !== 'agent'
        ? 'public, max-age=10' : 'private, no-store';
    return { stream, rec, vod, cache };
}

/** Test seam: forget the in-flight per-stream chains and the byte tally. */
function reset() { locks.clear(); capTally.bytes = null; capTally.at = 0; }

module.exports = {
    config,
    dir,
    noteThumbnail,
    indexFor,
    framePath,
    enforceTotalCap,
    sweep,
    checkAccess,
    reset,
};
