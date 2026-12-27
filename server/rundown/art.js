'use strict';
/**
 * The Rundown's episode art from the stream's own moments (the owner, 12-12: "it should use a variety of frames that it
 * deems interesting combined together with the ai image generation tools we have in order to create custom art/
 * thumbnails"). pictures.js runs it; this file knows the moments, the frames and the picture.
 *
 *   momentTimes(streamId, episode)  up to 8 seconds worth a look: the episode's best takes (by score), the AI's moments,
 *                                   then where people clipped, two minutes apart at least; an even spread fills the rest.
 *   framesOf(episode, times)        Media's object.frames job on the episode's public recording (asked again with the
 *                                   same Idempotency-Key until it is done) → { state: 'ready', frames: [Buffer] } |
 *                                   { state: 'waiting' } | { state: 'none', why }. A private recording gives none:
 *                                   its frames never reach a public card.
 *   pick(frames, n)                 the n most interesting: not black, not blank, not a near-copy of one already kept
 *                                   (entropy and sharpness score; a difference hash keeps them apart).
 *   compose({ art, frames })        one 1200×630 JPEG. With AI art: the art fills it and up to three frames sit on it as
 *                                   tilted prints. With frames only: the best frame, blurred and dimmed, under up to
 *                                   three prints (one frame alone fills the card).
 */
const crypto = require('crypto');
const db = require('../db/database');

const W = 1200, H = 630;
const MAX_TIMES = 8;
const GAP_SEC = 120;                    // two frames closer than this are usually the same shot
const FRAME_W = 960;                    // each frame's width from Media: enough for a print, small to move
const PRINT_BORDER = 10;
const PAPER = { r: 246, g: 243, b: 236, alpha: 1 };

/** Seconds into the recording worth a frame, best first. */
async function momentTimes(streamId, episode) {
    const out = [];
    const take = (t) => {
        const s = Math.floor(Number(t));
        if (!Number.isFinite(s) || s < 0 || out.length >= MAX_TIMES) return;
        if (out.some((x) => Math.abs(x - s) < GAP_SEC)) return;
        out.push(s);
    };
    const segs = await db.all("SELECT start_sec, end_sec FROM rundown_segments WHERE stream_id = ? AND status = 'live' ORDER BY score DESC, start_sec ASC LIMIT 16", [Number(streamId)]);
    // A take starts as the subject comes up; the picture is a little way in, once it is on screen.
    for (const s of segs) take(Number(s.start_sec) + Math.min(20, Math.max(0, (Number(s.end_sec) - Number(s.start_sec)) / 2)));
    const moments = await db.all('SELECT at_sec FROM ai_moments WHERE (stream_id = ? OR vod_id = ?) AND at_sec IS NOT NULL ORDER BY id DESC LIMIT 16',
        [String(streamId), String(episode && episode.vod_id != null ? episode.vod_id : '-')]).catch(() => []);
    for (const m of moments) take(m.at_sec);
    try {
        const clips = await require('../media-proxy/lookups').clipStartTimes(Number(streamId), episode && episode.vod_id ? Number(episode.vod_id) : null);
        for (const c of clips) take(c + 3);
    } catch { /* Media down: the takes are enough */ }
    const len = Math.max(0, Number(episode && episode.minutes) || 0) * 60;
    if (len > 0) for (const f of [0.15, 0.4, 0.65, 0.85, 0.28, 0.52, 0.77]) take(len * f);
    return out;
}

/** The frames at those seconds from the episode's public recording, through Media's object.frames job. */
async function framesOf(episode, times) {
    const vodId = episode && episode.vod_id;
    if (!vodId || !times || !times.length) return { state: 'none', why: 'no recording or no moments' };
    const media = require('../media-client');
    const objectId = `legacy:${media.MEDIA_APP_ID}:vod:${vodId}`;
    try {
        const meta = await media.getObjectV2(objectId, { timeoutMs: 15000, fresh: true });
        const obj = (meta && (meta.object || meta)) || {};
        if (obj.visibility && obj.visibility !== 'public') return { state: 'none', why: 'the recording is not public' };
    } catch (e) {
        if (e && e.status === 404) return { state: 'none', why: 'Media has no such recording' };
        return { state: 'waiting', why: `Media: ${e.message}` };
    }
    const asked = [...times].sort((a, b) => a - b);
    const key = `rundown-frames:${episode.stream_id}:${crypto.createHash('sha256').update(asked.join(',')).digest('hex').slice(0, 16)}`;
    let job;
    try {
        const r = await media.createJob({ type: 'object.frames', object_id: objectId, params: { times: asked, width: FRAME_W } }, { idempotencyKey: key, timeoutMs: 20000 });
        job = r && r.job;
    } catch (e) {
        // An older Media (no object.frames yet) or a refused recording: no frames, the art goes on without them.
        if (e && (e.status === 400 || e.status === 404 || e.status === 422)) return { state: 'none', why: `Media refused the frames: ${e.message}` };
        return { state: 'waiting', why: `Media: ${e.message}` };
    }
    if (!job) return { state: 'waiting', why: 'Media gave no job' };
    if (job.status === 'failed' || job.status === 'cancelled') return { state: 'none', why: `the frames job ${job.status}: ${job.error || job.error_code || ''}`.trim() };
    if (job.status !== 'succeeded') return { state: 'waiting', why: `the frames job is ${job.status}` };
    const layout = job.result && job.result.frames;
    if (!layout || !job.result.object_id) return { state: 'none', why: 'the frames job left no sheet' };
    let sheet;
    try { sheet = await media.objectBytes(job.result.object_id, { timeoutMs: 30000 }); } catch (e) { return { state: 'waiting', why: `the sheet: ${e.message}` }; }
    return { state: 'ready', frames: await cut(sheet, layout), times: layout.times };
}

/** The sheet's tiles, in its order (tile i at column i % columns, row ⌊i / columns⌋). */
async function cut(sheet, layout) {
    const sharp = require('sharp');
    const out = [];
    for (let i = 0; i < Number(layout.count); i++) {
        const left = (i % layout.columns) * layout.tile_width;
        const top = Math.floor(i / layout.columns) * layout.tile_height;
        try { out.push(await sharp(sheet).extract({ left, top, width: layout.tile_width, height: layout.tile_height }).jpeg({ quality: 90 }).toBuffer()); } catch { /* a short sheet */ }
    }
    return out;
}

/** 64 bits of a frame's shape: two near-copies differ in a few. */
async function dhash(buf) {
    const sharp = require('sharp');
    const px = await sharp(buf).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
    let h = 0n;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) h = (h << 1n) | (px[y * 9 + x] > px[y * 9 + x + 1] ? 1n : 0n);
    return h;
}
const bits = (n) => { let c = 0; while (n) { c += Number(n & 1n); n >>= 1n; } return c; };

/** The n most interesting frames, in the order they were asked for (best moments first). */
async function pick(frames, n = 3) {
    const sharp = require('sharp');
    const scored = [];
    for (let i = 0; i < (frames || []).length; i++) {
        try {
            const st = await sharp(frames[i]).stats();
            const light = st.channels.slice(0, 3).reduce((s, c) => s + c.mean, 0) / 3;
            // A black screen, a white flash, a flat title card: nothing to see.
            if (light < 22 || light > 242 || st.entropy < 3.2) continue;
            scored.push({ i, buf: frames[i], score: st.entropy + Math.min(4, st.sharpness || 0) * 0.5 - i * 0.05, hash: await dhash(frames[i]) });
        } catch { /* not a picture */ }
    }
    scored.sort((a, b) => b.score - a.score);
    const kept = [];
    for (const s of scored) {
        if (kept.length >= n) break;
        if (kept.some((k) => bits(k.hash ^ s.hash) < 12)) continue;
        kept.push(s);
    }
    return kept.sort((a, b) => a.i - b.i).map((k) => k.buf);
}

/** A frame as a print: a paper border, tilted, with its shadow. → { png, w, h } centred on its own middle. */
async function print(buf, width, angle) {
    const sharp = require('sharp');
    const height = Math.round(width * 9 / 16);
    const photo = await sharp(buf).resize(width, height, { fit: 'cover', position: 'attention' })
        .extend({ top: PRINT_BORDER, bottom: PRINT_BORDER, left: PRINT_BORDER, right: PRINT_BORDER, background: PAPER }).png().toBuffer();
    const pw = width + 2 * PRINT_BORDER, ph = height + 2 * PRINT_BORDER, pad = 28;
    const shadowSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pw + 2 * pad}" height="${ph + 2 * pad}"><rect x="${pad + 4}" y="${pad + 9}" width="${pw}" height="${ph}" rx="3" fill="#000" fill-opacity="0.55"/></svg>`;
    const layered = await sharp(Buffer.from(shadowSvg)).blur(10)
        .composite([{ input: photo, left: pad, top: pad }]).png().toBuffer();
    const turned = await sharp(layered).rotate(angle, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    const m = await sharp(turned).metadata();
    return { png: turned, w: m.width, h: m.height };
}

// Where the prints go, as centres and widths: with art they keep to the right third; alone they share the card.
const WITH_ART = [{ x: 1000, y: 128, w: 300, a: -5 }, { x: 960, y: 322, w: 300, a: 4 }, { x: 1010, y: 510, w: 280, a: -3 }];
const FRAMES_ONLY = {
    2: [{ x: 330, y: 230, w: 500, a: -4 }, { x: 860, y: 400, w: 500, a: 3 }],
    3: [{ x: 270, y: 190, w: 420, a: -5 }, { x: 620, y: 440, w: 420, a: 2 }, { x: 950, y: 200, w: 400, a: -3 }],
};

/** One 1200×630 JPEG from the art and the frames. Null when there is nothing to draw. */
async function compose({ art = null, frames = [] } = {}) {
    const sharp = require('sharp');
    const list = (frames || []).slice(0, 3);
    if (!art && !list.length) return null;
    let base;
    // Art alone that is not wide (FLUX answers square): the whole picture, centred over a blurred copy of itself, rather than
    // a crop that cuts its subject in half (12-13, the first cover's shrimp lost its body).
    if (art && !list.length) {
        const m = await sharp(art).metadata();
        if (m.width && m.height && m.width / m.height < 1.5) {
            const ground = await sharp(art).resize(W, H, { fit: 'cover' }).blur(28).modulate({ brightness: 0.6 }).toBuffer();
            const whole = await sharp(art).resize({ height: H, width: W, fit: 'inside' }).toBuffer();
            const wm = await sharp(whole).metadata();
            return await sharp(ground).composite([{ input: whole, left: Math.round((W - wm.width) / 2), top: Math.round((H - wm.height) / 2) }]).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
        }
    }
    if (art) base = await sharp(art).resize(W, H, { fit: 'cover', position: 'attention' }).toBuffer();
    else if (list.length === 1) return await sharp(list[0]).resize(W, H, { fit: 'cover', position: 'attention' }).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
    else base = await sharp(list[0]).resize(W, H, { fit: 'cover' }).blur(24).modulate({ brightness: 0.55, saturation: 1.25 }).toBuffer();
    // A soft shade toward the prints, so they sit on the picture rather than float on it.
    const shade = art
        ? `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><linearGradient id="g" x1="0" x2="1" y1="0" y2="0"><stop offset="0.55" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.38"/></linearGradient></defs><rect width="${W}" height="${H}" fill="url(#g)"/></svg>`
        : `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><radialGradient id="g" cx="0.5" cy="0.5" r="0.75"><stop offset="0.5" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.45"/></radialGradient></defs><rect width="${W}" height="${H}" fill="url(#g)"/></svg>`;
    const layers = [{ input: Buffer.from(shade), left: 0, top: 0 }];
    const spots = art ? WITH_ART.slice(0, list.length) : FRAMES_ONLY[list.length];
    for (let i = 0; i < list.length; i++) {
        const s = spots[i];
        const p = await print(list[i], s.w, s.a);
        const left = Math.round(s.x - p.w / 2), top = Math.round(s.y - p.h / 2);
        // A print may run off the edge a little (the paper's own corner), never be cut into the photo.
        const cropL = Math.max(0, -left), cropT = Math.max(0, -top);
        const cw = Math.min(p.w - cropL, W - Math.max(0, left)), ch = Math.min(p.h - cropT, H - Math.max(0, top));
        if (cw <= 0 || ch <= 0) continue;
        const input = (cropL || cropT || cw < p.w || ch < p.h)
            ? await sharp(p.png).extract({ left: cropL, top: cropT, width: cw, height: ch }).png().toBuffer() : p.png;
        layers.push({ input, left: Math.max(0, left), top: Math.max(0, top) });
    }
    return await sharp(base).composite(layers).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
}

module.exports = { momentTimes, framesOf, pick, compose, cut, W, H, MAX_TIMES, GAP_SEC, FRAME_W };
