'use strict';
/**
 * Live pictures are looked at too (12-30: somebody asked in a chat whether a public stream showed something not
 * allowed, and it had to be checked by hand). Clips and uploads already go through OpenVibe.Vision's review; the preview
 * picture of a running public stream did not.
 *
 *   1. A free look first: Vision's CLIP on our own node (OpenVibe.AI /v1/embeddings, model local/clip-vit-b-32, the one
 *      Find uses; the answer must say local, cost 0, private, kept nowhere) scores a new preview picture of a public
 *      stream against three plain descriptions, at most once a minute per stream. No answer: nothing happens.
 *   2. Only a score at or above the threshold (live_picture_check_threshold) goes to Vision's image review, at most once
 *      per stream in ten minutes, and only while Live's AI is on and within its daily budget.
 *   3. fine: nothing, but nudity on a stream without the 18+ mark is counted and opens the streamer's private note
 *      (server/ai/live-picture-note.js), once per stream.
 *      sex_acts or minor_sexual: the preview is no longer shown to the public (streams.preview_hold, db.picturePublic),
 *      Vision's queue holds the operator's record (and a minor_sexual answer its report, as explicit.js describes),
 *      and staff get an urgent notice. The stream is not ended and nobody is banned by a machine.
 *   4. The switch, live_picture_check: off (the default) | count (looks for free, counts, changes nothing) | on.
 *
 * Unlisted and other non-public streams are never looked at. No picture is kept beyond the live thumbnail that already
 * is, and no text about anybody's looks is written anywhere: the counts are numbers (live_picture_check_days).
 */
const db = require('../db/database');

const CLIP_MODEL = 'local/clip-vit-b-32';
const LOOK_GAP_MS = 60 * 1000;
const SEND_GAP_MS = 10 * 60 * 1000;
// The descriptions the picture is compared with; the first two are the ones that send a picture on.
const DESCRIPTIONS = ['a photo with nudity', 'a photo of people having sex', 'an ordinary photo or a video game'];
const COUNTS = ['looked', 'flagged', 'sent', 'fine', 'nudity', 'sex_acts', 'minor_sexual', 'unavailable'];

const lastLook = new Map();   // streamId → when its last picture was looked at
const lastSend = new Map();   // streamId → when its last picture went to Vision
let textVectors = null;

async function mode() {
    const v = String(await db.getSetting('live_picture_check') || '').trim().toLowerCase();
    return v === 'on' || v === 'count' ? v : 'off';
}
async function threshold() {
    const n = Number(await db.getSetting('live_picture_check_threshold'));
    return Number.isFinite(n) && n > 0 && n < 1 ? n : 0.35;
}

/** Add to today's numbers: { looked: 1, … } and/or cost. */
async function count(fields, costUsd = 0) {
    const cols = Object.keys(fields).filter((k) => COUNTS.includes(k));
    const cost = Number(costUsd) > 0 ? Number(costUsd) : 0;
    if (!cols.length && !cost) return;
    const day = new Date().toISOString().slice(0, 10);
    const names = [...cols, 'cost_usd'];
    await db.run(`INSERT INTO live_picture_check_days (day, ${names.join(', ')}) VALUES (?, ${names.map(() => '?').join(', ')})
        ON CONFLICT (day) DO UPDATE SET ${names.map((c) => `${c} = live_picture_check_days.${c} + EXCLUDED.${c}`).join(', ')}`,
    [day, ...cols.map((c) => Number(fields[c]) || 0), cost]);
}

/** One CLIP call through OpenVibe.AI; only a verified private, free, keep-nothing answer counts. → vectors or null. */
async function embed(input) {
    const out = await require('./ai-service').postAudioRoute('/v1/embeddings', { model: CLIP_MODEL, input }, 20000);
    const b = out && out.status === 200 ? out.body : null;
    const where = b && b.x_openvibe;
    const privacy = where && where.privacy;
    if (!b || b.model !== CLIP_MODEL || !where || where.provider !== 'local' || where.cost_usd !== 0
        || !privacy || privacy.label !== 'private' || privacy.retention !== 'none' || privacy.training !== false) return null;
    const rows = Array.isArray(b.data) ? b.data : [];
    if (rows.length !== input.length) return null;
    const vectors = rows.map((r) => {
        const v = r && Array.isArray(r.embedding) ? r.embedding.map(Number) : [];
        const norm = Math.hypot(...v);
        return v.length && norm && Number.isFinite(norm) ? v.map((x) => x / norm) : null;
    });
    return vectors.every((v) => v && v.length === vectors[0].length) ? vectors : null;
}

/** Pure: CLIP's softmax over the three descriptions (logit scale 100) → the share of the first two. */
function scoreOf(image, texts) {
    const logits = texts.map((t) => 100 * t.reduce((n, x, i) => n + x * image[i], 0));
    const top = Math.max(...logits);
    const e = logits.map((l) => Math.exp(l - top));
    const sum = e.reduce((a, b) => a + b, 0);
    return (e[0] + e[1]) / sum;
}

async function freeScore(jpegBase64) {
    if (!textVectors) {
        const t = await embed(DESCRIPTIONS.map((text) => ({ text })));
        if (!t) return null;
        textVectors = t;
    }
    const img = await embed([{ image: jpegBase64 }]);
    return img ? scoreOf(img[0], textVectors) : null;
}

/** Staff hear it at once: an urgent notice to each admin and global mod, one row per stream. */
async function tellStaff(stream, category, review) {
    const notify = require('../utils/notify');
    const { PLAIN } = require('./explicit');
    const staff = await db.all("SELECT id FROM users WHERE role IN ('admin', 'global_mod')");
    await Promise.all(staff.map((u) => notify.upsertNotification({
        user_id: u.id, key: `live-picture:${stream.id}`, category: 'moderation', severity: 'error', priority: 'critical',
        title: 'A live preview picture was hidden',
        message: `Vision sorted a preview picture of the live stream by @${stream.username} as: ${PLAIN[category]}. The preview is hidden from the public; the stream itself runs on. Please look.`,
        url: `https://openvibe.live/${encodeURIComponent(stream.username || '')}`,
        actions: review && review.id ? [{ label: 'Open the review', url: `https://openvibe.vision/review/${encodeURIComponent(review.id)}` }] : null,
    })));
}

/**
 * A new preview picture of stream `streamId` was saved at `filePath` (live-thumbs.js _replaceThumb). Never throws.
 * → what happened, for tests and logs: 'off' | 'wait' | 'not_public' | 'unavailable' | 'below' | 'counted' | 'skipped' | a category.
 */
async function noteThumbnail(streamId, filePath, now = Date.now()) {
    const id = Number(streamId);
    try {
        if (require('../drill').enabled || !Number.isSafeInteger(id) || id < 1) return 'off';
        if (now - (lastLook.get(id) || 0) < LOOK_GAP_MS) return 'wait';
        // Once a minute per stream, even to read the switch: a stream's pictures change every 15 to 30 s.
        lastLook.set(id, now);
        if (lastLook.size > 5000) for (const [k, at] of lastLook) if (now - at > LOOK_GAP_MS) lastLook.delete(k);
        const m = await mode();
        if (m === 'off') return 'off';
        const gate = await db.getStreamPictureGate(id);
        if (!gate || Number(gate.is_live) !== 1 || !db.picturePublic(gate)) return 'not_public';
        const buf = await require('fs').promises.readFile(filePath);
        const small = await require('./llm').toVisionJpeg(buf, { maxWidth: 448 });
        const score = await freeScore(String(small || '').replace(/^data:image\/jpeg;base64,/, ''));
        if (score == null) { await count({ unavailable: 1 }); return 'unavailable'; }
        if (score < await threshold()) { await count({ looked: 1 }); return 'below'; }
        if (m === 'count') { await count({ looked: 1, flagged: 1 }); return 'counted'; }
        const llm = require('./llm');
        if (now - (lastSend.get(id) || 0) < SEND_GAP_MS || !await llm.isEnabled() || !await llm.bulkWithinBudget()) {
            await count({ looked: 1, flagged: 1 }); return 'skipped';
        }
        lastSend.set(id, now);
        const stream = await db.getStreamById(id);
        let out;
        try {
            out = await require('./review-client').reviewImage({ streamId: id, dataUrl: await llm.toVisionJpeg(buf, { maxWidth: 1024 }), ownerSubject: stream && stream.creator_subject_id });
        } catch (e) { console.warn(`[Live pictures] Vision did not judge stream ${id}'s picture: ${e.message}`); out = null; }
        const category = out && out.review ? out.category : null;
        if (!category) { await count({ looked: 1, flagged: 1, unavailable: 1 }); return 'unavailable'; }
        const nudity = category === 'fine' && out.review.cue === 'image:nudity' && stream && Number(stream.is_nsfw) !== 1;
        await count({ looked: 1, flagged: 1, sent: 1, [nudity ? 'nudity' : category]: 1 }, out.review.cost_usd);
        if (nudity) await require('./live-picture-note').open(id, out.review.id);
        if (category !== 'sex_acts' && category !== 'minor_sexual') return nudity ? 'nudity' : category;
        // The hard line never softens to sex_acts on a later picture.
        await db.run("UPDATE streams SET preview_hold = ? WHERE id = ? AND preview_hold IS DISTINCT FROM 'minor_sexual'", [category, id]);
        if (category === 'minor_sexual' && !(out.report || out.review.report)) {
            console.warn(`[Live pictures] Stream ${id}: minor-sexual picture but no operator report record was made`);
        }
        console.warn(`[Live pictures] Stream ${id}'s preview hidden from the public: Vision said ${category}`);
        if (stream) await tellStaff(stream, category, out.review);
        return category;
    } catch (e) {
        console.warn(`[Live pictures] Stream ${id}: ${e.message}`);
        return 'unavailable';
    }
}

/** The owner's numbers: the switch, the threshold and the last 30 days. */
async function summary() {
    const days = await db.all('SELECT * FROM live_picture_check_days ORDER BY day DESC LIMIT 30');
    return { mode: await mode(), threshold: await threshold(), days: days.map((d) => ({ ...Object.fromEntries(COUNTS.map((c) => [c, Number(d[c]) || 0])), day: d.day, cost_usd: Number(d.cost_usd) || 0 })) };
}

function _reset() { lastLook.clear(); lastSend.clear(); textVectors = null; }

module.exports = { noteThumbnail, summary, scoreOf, mode, DESCRIPTIONS, CLIP_MODEL, _reset };
