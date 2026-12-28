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
    maxDistanceMs: 30000,  // the reach before a part has two stills (pending, or one still)
    spacingMs: 40000,      // the stills' spacing until a part has two (seen ~40 s on openvibe.live, 12-28)
    minSpacingMs: 5000,
    maxSpacingMs: 120000,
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
    return { dir: pdir, vodId: validVod(vodId), partStartMs: Number(meta.partStartMs), sheets, recent };
}

function sheetSize() {
    return Math.max(2, config.sheetCols * config.sheetRows);
}

/** One sprite sheet (JPEG) of tiles on disk, left to right, top to bottom. */
async function composeSheet(sharp, pdir, batch) {
    const cols = config.sheetCols;
    const composed = await Promise.all(batch.map((t, i) => sharp(path.join(pdir, t.file))
        .resize(config.tileW, config.tileH, { fit: 'cover' }).toBuffer()
        .then((b) => ({ input: b, left: (i % cols) * config.tileW, top: Math.floor(i / cols) * config.tileH }))));
    return sharp({
        create: { width: cols * config.tileW, height: Math.ceil(batch.length / cols) * config.tileH, channels: 3, background: '#000' },
    }).composite(composed).jpeg({ quality: 72 }).toBuffer();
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
            try { sheet = await composeSheet(sharp, pdir, batch); } catch { break; }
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
 * A finished part's pictures as bytes, for the hand-over to Media
 * (stills-to-media.js): every sheet with its layout, and the tiles not yet
 * pressed pressed into a last, shorter sheet in memory (nothing is written).
 * Runs after the stream's pending note, so a new part's first note, which
 * deletes this part's files, comes after it. Resolves to
 * { partStartMs, sheets: [{ bytes, cols, rows, tile_w, tile_h, tiles }] } or
 * null (no pictures, drill mode, a sheet unreadable or the tail not pressed).
 */
function partSheets(streamId, vodId) {
    const sid = validId(streamId);
    if (sid == null || drill.enabled || !validVod(vodId)) return Promise.resolve(null);
    return chained(sid, async () => {
        const state = readPart(sid, vodId);
        if (!state) return null;
        const cols = config.sheetCols;
        // rows from the highest tile index on the sheet (a tile left out keeps its place).
        const entry = (bytes, tiles) => ({
            bytes, cols, rows: Math.floor(Math.max(...tiles.map((t) => t.index)) / cols) + 1,
            tile_w: config.tileW, tile_h: config.tileH, tiles: tiles.map((t) => ({ index: t.index, at_ms: t.at_ms })),
        });
        const sheets = [];
        for (const sh of state.sheets) {
            // A sheet that cannot be read, or a tail that cannot be pressed, is not "none": a part with a
            // hole is not handed over at all (Media then makes pictures of the whole recording itself).
            let bytes;
            try { bytes = fs.readFileSync(path.join(state.dir, sh.file)); } catch { return null; }
            const tiles = sh.tiles.filter((t) => t.index >= 0 && t.index < sheetSize());
            if (!bytes.length || !tiles.length) return null;
            sheets.push(entry(bytes, tiles));
        }
        const rest = state.recent.slice(0, sheetSize());
        if (rest.length) {
            let bytes;
            try { bytes = await composeSheet(require('sharp'), state.dir, rest); } catch { return null; }
            if (!bytes || !bytes.length) return null;
            sheets.push(entry(bytes, rest.map((t, i) => ({ index: i, at_ms: t.atMs }))));
        }
        return sheets.length ? { partStartMs: state.partStartMs, sheets } : null;
    });
}

/**
 * A picture's URL as the index names it: root-relative to the picture route
 * (streaming/routes.js GET /:id/dvr-frames/:vod/:file). The VOD is in it:
 * every part names its first sheet sheet-0.jpg, and a picture URL is cached,
 * so without the part in the URL a returning viewer could be shown the
 * previous part's still under the new part's name.
 */
function frameUrl(streamId, vodId, file) {
    return `/api/streams/${streamId}/dvr-frames/${vodId}/${file}`;
}

/** The frames index of one recording part (what live-info names as frames_url). */
function indexUrl(streamId, vodId) {
    return `/api/streams/${streamId}/dvr-frames/${vodId}`;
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
        url: frameUrl(sid, state.vodId, sh.file),
        from_ms: sh.from_ms,
        to_ms: sh.to_ms,
        cols, rows,
        tile_w: config.tileW, tile_h: config.tileH,
        tiles: sh.tiles,
    }));
    const recent = state.recent.slice(-config.recentAdvertised).map((t) => ({ at_ms: t.atMs, url: frameUrl(sid, state.vodId, t.file) }));
    const status = (sheets.length || recent.length) ? 'ready' : 'pending';
    // The reach follows the stills' real spacing (reachMs), so every moment between two stills has a picture (a fixed
    // 30 s left a hole around the middle of a wider gap). spacing_ms lets the bar's live end take the
    // newest still up to one and a half spacings back (stream-player.js _dvrFramesCell).
    const ats = state.sheets.flatMap((sh) => sh.tiles.map((t) => t.at_ms)).concat(state.recent.map((t) => t.atMs));
    const spacing = stillSpacingMs(ats);
    return {
        frames: {
            status,
            max_distance_ms: reachMs(spacing),
            spacing_ms: spacing,
            sheets: status === 'ready' ? sheets : [],
            recent: status === 'ready' ? recent : [],
        },
        ranges: status === 'ready' ? [{ from_ms: 0, to_ms: to }] : [],
        gaps: [],
    };
}

/** How far a still reaches: a little more than half the spacing, and never less than the fixed reach (one wider gap among close stills keeps its pictures). */
function reachMs(spacing) { return Math.max(config.maxDistanceMs, Math.ceil(spacing * 0.6)); }

/**
 * How far apart the part's stills really are: most of the last dozen gaps
 * (their 75th percentile, so a little jitter in the thumbnail's ~30-45 s
 * cadence is covered), within 5 s..2 min. The default until there are two.
 */
function stillSpacingMs(atList) {
    const ats = [...new Set(atList.filter(Number.isFinite))].sort((a, b) => a - b);
    const gaps = [];
    for (let i = 1; i < ats.length; i++) gaps.push(ats[i] - ats[i - 1]);
    if (!gaps.length) return config.spacingMs;
    const last = gaps.slice(-12).sort((a, b) => a - b);
    const p75 = last[Math.min(last.length - 1, Math.floor(last.length * 0.75))];
    return Math.max(config.minSpacingMs, Math.min(config.maxSpacingMs, p75));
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

// The VOD's effective audience, strictest first. Media's row can carry both the
// sharing system's `audience` (share.v1) and the legacy `visibility` word, and
// either may be the narrower one: a recording shared with named people can still
// say visibility 'public' (test/channel-shared-only-recordings.test.js). The
// stricter of the two decides; a word nobody knows, or a row that says neither,
// counts as private (never widened to Everyone).
const AUDIENCE_WORD = { public: 'public', link: 'link', unlisted: 'link', people: 'people', private: 'private' };
const AUDIENCE_RANK = { public: 0, link: 1, people: 2, private: 3 };

function vodAudience(row) {
    if (!row || typeof row !== 'object') return 'private';
    const words = [];
    const word = (v) => AUDIENCE_WORD[String(v).trim().toLowerCase()] || 'private';
    if (row.audience != null && row.audience !== '') words.push(word(row.audience));
    if (row.visibility != null && row.visibility !== '') words.push(word(row.visibility));
    if (!words.length) {
        if (row.is_public == null) return 'private';
        words.push(row.is_public === true || row.is_public === 1 || row.is_public === '1' ? 'public' : 'private');
    }
    return words.reduce((a, b) => (AUDIENCE_RANK[b] > AUDIENCE_RANK[a] ? b : a));
}

// Public pictures may sit in a shared cache this long (a recording made private
// stops being served within it); the index, which grows every ~30 s, shorter.
const CACHE = {
    picture: 'public, max-age=60',
    index: 'public, max-age=10',
    closed: 'private, no-store',
};

/**
 * Who may read a stream's DVR pictures (the picture route follows the same
 * rule as the thumbnail reads): the stream gate first (unlisted/private and
 * agent slots stay closed to who may not see them), then the active
 * recording's own VOD row, as Media says it is now. Agent slots open only to
 * their streamer or staff (the agent player has no DVR bar; nobody else is
 * owed hover pictures).
 *
 *   - Media's row is the only proof: Media down, a 404, or a row that names no
 *     audience denies the read (503 / 404). The slot's default visibility is
 *     never put in its place — a private recording on a public slot would show
 *     its stills to strangers.
 *   - The effective audience (vodAudience): public and link-only recordings
 *     open to whoever passed the gate; named people and private ones to their
 *     owners and staff only (the member list is not checked here, so a named
 *     person gets the time alone).
 *   - Cache: public (shared) only for a public recording on a listed, non-agent
 *     slot. Unlisted slots, agent slots, link-only and owner reads never cache.
 *   - Changed while it waited: the stream gate and the active recording are
 *     read again after Media answered; a slot hidden, or a new part started,
 *     in the meantime denies the read.
 *
 * Resolves to { stream, rec, vod, audience, cache (pictures), indexCache } or { denied }.
 */
async function checkAccess(req, streamId, deps = {}) {
    if (drill.enabled) return { denied: 404 };
    const sid = validId(streamId);
    if (sid == null) return { denied: 404 };
    const db = deps.db || require('../db/database');
    const gate = require('./stream-gate');
    const recorder = deps.recorder || require('./recorder');
    const readGate = async () => {
        let stream;
        try { stream = await db.get(gate.STREAM_GATE_SQL, [sid]); } catch { return { denied: 503 }; }
        if (!stream || gate.unlistedStreamClosed(req, stream)) return { denied: 404 };
        let rec = null;
        try { rec = recorder.getActiveRecording(sid); } catch { return { denied: 503 }; }
        if (!rec || rec.clipsOnly || !validVod(rec.vodId)) return { denied: 404 };
        if (stream.managed_stream_kind === 'agent') {
            const mine = !!(req.user && (Number(req.user.id) === Number(stream.user_id)
                || require('../auth/permissions').isStaff(req.user)));
            if (!mine) return { denied: 404 };
        }
        return { stream, rec };
    };
    const first = await readGate();
    if (first.denied) return first;
    const { rec } = first;
    const media = deps.media || require('../media-client');
    const access = deps.access || require('../media-proxy/access');
    let vod = deps.vod !== undefined ? deps.vod : null;
    if (deps.vod === undefined) {
        try { vod = await media.getVod(rec.vodId); } catch (e) {
            return { denied: e && e.name === 'MediaApiError' && e.status === 404 ? 404 : 503 };
        }
    }
    // No row, or another recording's row: nothing proves who may see these pictures.
    if (!vod || typeof vod !== 'object' || String(vod.id) !== String(rec.vodId)) return { denied: 404 };
    const audience = vodAudience(vod);
    let seen = false;
    try {
        seen = audience === 'public' || audience === 'link' ? await access.canView(req.user, vod)
            : await access.canSeePrivate(req.user, vod);
    } catch { seen = false; }
    if (!seen) return { denied: 404 };
    const now = await readGate();
    if (now.denied) return now;
    if (String(now.rec.vodId) !== String(rec.vodId)) return { denied: 404 };
    const stream = now.stream;
    const listed = !stream.unlisted && !stream.agent_hidden && !stream.kept_unlisted && stream.managed_stream_kind !== 'agent';
    const shared = audience === 'public' && listed;
    return {
        stream, rec, vod, audience,
        cache: shared ? CACHE.picture : CACHE.closed,
        indexCache: shared ? CACHE.index : CACHE.closed,
    };
}

/** Test seam: forget the in-flight per-stream chains and the byte tally. */
function reset() { locks.clear(); capTally.bytes = null; capTally.at = 0; }

module.exports = {
    stillSpacingMs,
    reachMs,
    config,
    dir,
    noteThumbnail,
    indexFor,
    partSheets,
    framePath,
    enforceTotalCap,
    sweep,
    checkAccess,
    vodAudience,
    indexUrl,
    CACHE,
    reset,
};
