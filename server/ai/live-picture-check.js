'use strict';
/**
 * Live pictures are looked at too (12-30: somebody asked in a chat whether a public stream showed something not
 * allowed, and it had to be checked by hand). Clips and uploads already go through OpenVibe.Vision's review; the preview
 * picture of a running public stream did not.
 *
 *   1. Vision's free first look (OpenVibe.Vision #504, POST /api/v1/review with first_look: true, under the
 *      vision.image.review grant Live already holds): a new preview picture of a public stream goes to Vision at most
 *      once a minute per stream. Vision's private CLIP scores it; only a doubtful picture goes on to Vision's paid review,
 *      within Vision's own limits (one review per stream in ten minutes, daily caps). Live sends `send: false` (score and
 *      count, never pay) in the `count` dry run and while Live's own AI is off or over its daily budget.
 *   2. Vision's answer: ordinary, doubtful, limited or unavailable are counted and change nothing. Only `reviewed`
 *      goes on:
 *      fine: nothing, but nudity on a stream without the 18+ mark is counted and opens the streamer's private note
 *      (server/ai/live-picture-note.js), once per stream.
 *      sex_acts or minor_sexual: the preview is no longer shown to the public (streams.preview_hold, db.picturePublic),
 *      Vision's queue holds the operator's record (and a minor_sexual answer its report, as explicit.js describes),
 *      and staff get an urgent notice. The stream is not ended and nobody is banned by a machine.
 *   3. The switch, live_picture_check: off (the default) | count (Vision looks for free, Live counts, nothing changes) | on.
 *
 * Unlisted and other non-public streams are never looked at. No picture is kept beyond the live thumbnail that already
 * is, and no text about anybody's looks is written anywhere: the counts are numbers (live_picture_check_days).
 */
const db = require('../db/database');

const LOOK_GAP_MS = 60 * 1000;
const COUNTS = ['looked', 'flagged', 'sent', 'fine', 'nudity', 'sex_acts', 'minor_sexual', 'unavailable'];
// Vision's first-look outcomes that change nothing here → what is counted and what noteThumbnail answers.
const QUIET = {
    ordinary: [{ looked: 1 }, 'below'],
    doubtful: [{ looked: 1, flagged: 1 }, 'counted'],
    limited: [{ looked: 1, flagged: 1 }, 'skipped'],
    unavailable: [{ unavailable: 1 }, 'unavailable'],
};

const lastLook = new Map();   // streamId → when its last picture was looked at

async function mode() {
    const v = String(await db.getSetting('live_picture_check') || '').trim().toLowerCase();
    return v === 'on' || v === 'count' ? v : 'off';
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
 * → what happened, for tests and logs: 'off' | 'wait' | 'not_public' | 'unavailable' | 'below' (ordinary) | 'counted' (doubtful,
 * the dry run) | 'skipped' (doubtful or limited while on: Live's AI off or over budget, or Vision's own limits) | 'nudity' | a category.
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
        const llm = require('./llm');
        // Vision pays for a review only with send: true; the dry run and Live's own AI switch and budget say no.
        const send = m === 'on' && await llm.isEnabled() && await llm.bulkWithinBudget();
        const stream = await db.getStreamById(id);
        let out;
        try {
            out = await require('./review-client').reviewImage({ streamId: id, dataUrl: await llm.toVisionJpeg(buf, { maxWidth: 1024 }), ownerSubject: stream && stream.creator_subject_id, send });
        } catch (e) { console.warn(`[Live pictures] Vision did not look at stream ${id}'s picture: ${e.message}`); out = null; }
        const outcome = out && out.first_look ? out.first_look.outcome : null;
        if (QUIET[outcome]) {
            const [fields, said] = QUIET[outcome];
            await count(fields);
            return outcome === 'doubtful' && m === 'on' ? 'skipped' : said;
        }
        const category = outcome === 'reviewed' && out.review ? out.category : null;
        if (!category) { await count({ unavailable: 1 }); return 'unavailable'; }
        const nudity = category === 'fine' && out.review.cue === 'image:nudity' && stream && Number(stream.is_nsfw) !== 1;
        // A verdict Vision answers again (replay: the same picture within its ten minutes) was not sent or paid again.
        await count({ looked: 1, flagged: 1, sent: out.first_look.replay ? 0 : 1, [nudity ? 'nudity' : category]: 1 }, out.first_look.cost_usd);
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

/** The owner's numbers: the switch and the last 30 days (Vision's threshold and caps: its GET /api/v1/review first_look). */
async function summary() {
    const days = await db.all('SELECT * FROM live_picture_check_days ORDER BY day DESC LIMIT 30');
    return { mode: await mode(), days: days.map((d) => ({ ...Object.fromEntries(COUNTS.map((c) => [c, Number(d[c]) || 0])), day: d.day, cost_usd: Number(d.cost_usd) || 0 })) };
}

function _reset() { lastLook.clear(); }

module.exports = { noteThumbnail, summary, mode, _reset };
