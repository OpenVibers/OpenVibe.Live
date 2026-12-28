'use strict';
/**
 * The Rundown's episode pictures (docs/rundown.md). One editorial illustration per episode, made from the episode's
 * own words and stored in OpenVibe.Media; the stream's thumbnail stays the fallback.
 *
 *   ensure(stream, user, episode, topics)  called when the desk writes an episode: one pending row per stream.
 *   tick()                                 the due-based job: one picture at a time, retried with back-off, never a loop.
 *   remake(streamId)                       the owner's "remake this episode's picture".
 *
 * The picture (12-12, the owner: "a variety of frames that it deems interesting combined together with the ai image
 * generation tools"): art.js picks the stream's own moments (the best takes, the AI's moments, clips), Media cuts their
 * frames, the most interesting three become prints laid on the AI's art. Frames alone, or art alone, still make one.
 *
 * What the job asks for: the title, topics, takes and recap become a prompt for a funny, warm magazine illustration,
 * 1200×630 in the feed. The rules are in the prompt (no real person's likeness, no text, no sexual content, no minors)
 * and the words are checked before anything is sent: server/ai/explicit.js's categories, and any mention of a minor,
 * refuse the episode outright. An explicit episode is never pictured, never retried, and no prompt leaves Live.
 *
 * The AI side is OpenVibe.AI's Exchange-compatible image call (the API's own image route: the model, size and an
 * Idempotency-Key), which routes to the model the owner picked. When that route is not configured (no image model on
 * the network yet) the job falls back once to the ordinary `ai.image` workflow, so a later AI_IMAGE_MODEL turns the
 * feature on without a Live deploy. A refusal is final; a network failure waits (15 min, 30, 60, 120, then failed);
 * the monthly cap is checked before every call against what the month paid for (rundown_picture_charges) and a cap
 * that is reached waits for the next UTC month. AI-ROUTE-02: a failure is read by its code and status first; a wait
 * (cap, allowance, work still running) is never a try; a key is kept only while its work is not over; a claim token
 * fences every write.
 *
 * The money (AI-ROUTE-02 review C1–C3). Live's cap is its own: OpenVibe.AI binds max_cost_usd only to a Balance hold,
 * and a Live service run has no payer, so nothing on AI's side stops a run at what was left. So, in Live:
 *   C3  every ask is booked in rundown_picture_charges as 'open' at what is left of the cap before it is sent, under one
 *       lock (book()), and under a cap only one ask is open at a time: no two workers or processes spend the same
 *       remainder, and the cap can be passed only by the one ask that was open when it was reached.
 *   C1  an ask whose end is not known (no answer, a timeout or broken connection, a gateway 5xx, a run still running,
 *       a 2xx that cannot be read, an exception after it was sent) is 'in flight': its key is kept and only ever asked
 *       again, never replaced by a new paid ask, also after an hour; it stays booked at its ceiling until it ends, and
 *       work given up on (the row failed, remade or deleted) stays counted at its ceiling ('unmeasured').
 *   C2  what is counted is what AI reported: a picture's cost_usd, a run that ended without a picture but reported a
 *       cost, 0 for an ask AI refused or failed (its routes charge no failed run). A picture made with no cost reported
 *       is never free: it stays counted at its ceiling.
 *
 * Nothing runs under LIVE_DRILL: start() is called from the same boot block as the other jobs, after the drill returns.
 */
const crypto = require('crypto');
const db = require('../db/database');
const explicit = require('../ai/explicit');
const filters = require('./filters');

const DEFAULTS = Object.freeze({
    enabled: true,
    // 12-13: 'auto' is the network's own image route (ai.image). openai/gpt-image-1-mini is not on the network, so every
    // picture first failed with ai.model_not_found (30 in six hours) before it fell back to the route.
    model: 'auto',
    size: '1536x1024',
    style: 'a funny, warm editorial illustration: thick ink lines, flat colour, a little surreal, magazine cover energy',
    monthly_cap_usd: 5,
});
const SETTINGS = Object.freeze({
    enabled: 'rundown_picture_enabled',
    model: 'rundown_picture_model',
    size: 'rundown_picture_size',
    style: 'rundown_picture_style',
    monthly_cap_usd: 'rundown_picture_monthly_cap_usd',
});
const MAX_ATTEMPTS = 4;                 // the fifth failure is final: a broken provider must not be hammered
const BASE_BACKOFF_MS = 15 * 60 * 1000;
const MAX_BACKOFF_MS = 6 * 3600 * 1000;
const CLAIM_MS = 5 * 60 * 1000;         // a worker that dies after claiming is retried after this
const FRAMES_WAIT_MS = 60 * 1000;       // Media's frames job still queued or running: ask again (same key) after this (a job takes seconds)
const ART_RETRY_MS = 6 * 3600 * 1000;   // a picture made from frames alone asks for its art again after this, doubling
const ART_MAX_BACKOFF_MS = 4 * 86400 * 1000;
const MAX_ART_ATTEMPTS = 6;
const OUT_W = 1200, OUT_H = 630;
const MAX_SOURCE = 4000;
// An Exchange model id, a Workers AI id (@cf/…), or auto: the network's image route.
const MODEL_RE = /^@?[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/;
const isAuto = (m) => !m || m === 'auto' || m === 'openvibe/auto';
const SIZE_RE = /^[0-9]{3,4}x[0-9]{3,4}$/;
// The month's cap or a price over what is left of it. (Not quota.exceeded: AI's windowed quota answers 429 with
// Retry-After, a minute to a month, and is waited out by it.)
const CAP_CODES = new Set(['choice.cost_ceiling', 'insufficient_balance', 'image.price_required', 'balance.insufficient', 'ai.max_price_exceeded']);
// AI-ROUTE-02: a refusal by its code is final whatever its words say (OpenVibe.AI's floor, OpenAI's image moderation).
const REFUSAL_CODES = new Set(['policy.floor_refused', 'policy.adult_required', 'policy.uncensored_refused', 'content_policy_violation', 'moderation_blocked']);
const REFUSAL_RE = /safety|content[\s_-]*polic|moderation|rejected|blocked|not\s+allowed|violat/i;
// A spent allowance or budget that is not the month's cap or the day's: waited out (Retry-After, or this), not a try.
const QUOTA_CODE_RE = /quota|allowance|budget|rate[._-]?limit/i;
const QUOTA_WAIT_MS = 15 * 60 * 1000;
// Work still running under its key (a run past its wait, a poll or a request that timed out): asked again with the same
// key after this, the try not counted, until it has been running this long; then it is a failed try and the next is new work.
const INFLIGHT_WAIT_MS = 2 * 60 * 1000;
const INFLIGHT_MAX_MS = 60 * 60 * 1000;
// 12-13: Workers AI's free 10,000 neurons a day (about 58 pictures at 1024 px) ran out early in the UTC day, and each
// refusal spent one of a picture's six tries: 60 a day ended "failed". A daily allowance is waited out, not tried against:
// the picture comes back ten minutes into the next UTC day (when it resets) and the try is not counted.
// image.daily_cap: AI's made pictures per UTC day (429).
const DAILY_RE = /daily free allocation|daily (?:limit|quota|allowance|allocation)|daily_cap|image_budget|task_budget/i;
// The job on OpenVibe.AI (12-13): its preference (best first), most a picture, day budget and size are set on Exchange's Images page.
const TASK = 'live.rundown.cover';
const nextUtcDay = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 10)).toISOString().replace('T', ' ').slice(0, 19); };

let _job = null;
let _busy = false;
let _warned = 0;
const warn = (msg) => { if (Date.now() - _warned > 60_000) { _warned = Date.now(); console.warn(`[Rundown pictures] ${msg}`); } };
const clean = (t, n) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().slice(0, n);
const sqlNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const plus = (ms) => new Date(Date.now() + ms).toISOString().replace('T', ' ').slice(0, 19);
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01 00:00:00`;
const nextMonthStart = () => { const d = new Date(); return `${new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)} 00:00:00`; };
const bool = (v, d) => (v === null || v === undefined || v === '' ? d : v === true || v === 'true' || v === 1 || v === '1');
const parseJson = (s, d) => { try { const v = JSON.parse(s); return v == null ? d : v; } catch { return d; } };

/** The owner's settings, with the defaults. A stored '' for the cap means no cap. */
async function settings() {
    const rows = new Map((await db.all('SELECT key, value FROM site_settings WHERE key = ANY(?)', [Object.values(SETTINGS)]))
        .map((r) => [r.key, r.value]));
    const raw = (k) => (rows.has(SETTINGS[k]) ? rows.get(SETTINGS[k]) : undefined);
    const capRaw = raw('monthly_cap_usd');
    const cap = capRaw === undefined || capRaw === null || capRaw === '' ? (capRaw === '' ? null : DEFAULTS.monthly_cap_usd) : Number(capRaw);
    return {
        enabled: bool(raw('enabled'), DEFAULTS.enabled),
        model: clean(raw('model') || DEFAULTS.model, 200) || DEFAULTS.model,
        size: SIZE_RE.test(String(raw('size') || '')) ? String(raw('size')) : DEFAULTS.size,
        style: clean(raw('style') || DEFAULTS.style, 400) || DEFAULTS.style,
        monthly_cap_usd: Number.isFinite(cap) && cap >= 0 ? cap : (cap === null ? null : DEFAULTS.monthly_cap_usd),
    };
}

/**
 * What the month has spent so far, in USD (rundown_picture_charges): what AI measured, plus every ask still open and
 * every one that ended or was given up on without a reported cost, each at its ceiling (AI-ROUTE-02, C2/C3). What the
 * previous release added to a done row's cost during a deploy (docs/deploy.md, N-1: it books no charge) still counts:
 * this release adds to a row's cost exactly what it measures (settle()), and 0084 booked every cost before it, so the
 * row's cost over its stream's measured charges is what nothing booked. Any charge on the stream does not hide it.
 */
async function spend(month = new Date().toISOString().slice(0, 7)) {
    const from = `${month}-01 00:00:00`;
    const row = await db.get(`SELECT
            COALESCE((SELECT SUM(cost_usd) FROM rundown_picture_charges WHERE charged_at >= ? AND basis = 'measured'), 0) AS measured,
            COALESCE((SELECT SUM(cost_usd) FROM rundown_picture_charges WHERE charged_at >= ? AND basis = 'open'), 0) AS open,
            COALESCE((SELECT SUM(cost_usd) FROM rundown_picture_charges WHERE charged_at >= ? AND basis = 'unmeasured'), 0) AS unmeasured,
            COALESCE((SELECT SUM(x.extra) FROM (SELECT COALESCE(p.cost_usd, 0) - COALESCE((SELECT SUM(c.cost_usd) FROM rundown_picture_charges c
                    WHERE c.stream_id = p.stream_id AND c.basis = 'measured'), 0) AS extra
                FROM rundown_pictures p WHERE p.status = 'done' AND p.done_at >= ?) x WHERE x.extra > 0.000001), 0) AS unledgered,
            (SELECT COUNT(*) FROM rundown_pictures WHERE status = 'done' AND done_at >= ?) AS n`, [from, from, from, from, from]);
    const n = (k) => Number(row && row[k]) || 0;
    return {
        month, usd: n('measured') + n('open') + n('unmeasured') + n('unledgered'), pictures: n('n'),
        measured_usd: n('measured') + n('unledgered'), open_usd: n('open'), unmeasured_usd: n('unmeasured'),
    };
}

/** One piece of work's ledger key: the named ask (K) and the network route's (K-default) are one booking. */
const baseKey = (k) => (k ? String(k).replace(/-default$/, '').slice(0, 220) : null);
const BUDGET_LOCK = 'live.rundown.pictures.budget';
const FENCED = Symbol('fenced');

/**
 * An open booking whose row will never ask its key again (the row failed, was refused, remade, deleted or rewritten, or
 * its art is out of tries) has no end to wait for: it is closed 'unmeasured' and stays counted at its ceiling.
 */
async function closeAbandoned() {
    await db.run(`UPDATE rundown_picture_charges c SET basis = 'unmeasured' WHERE c.basis = 'open' AND NOT EXISTS (
        SELECT 1 FROM rundown_pictures p WHERE p.stream_id = c.stream_id AND p.idem_key IS NOT NULL
            AND (p.idem_key = c.idem_key OR p.idem_key = c.idem_key || '-default')
            AND (p.status IN ('pending', 'working') OR (p.status = 'done' AND p.error LIKE 'art: %' AND p.attempts < ?)))`, [MAX_ART_ATTEMPTS]);
}

/**
 * Book an ask before it is sent (AI-ROUTE-02, C3: Live is the cap's only authority). Under one lock: the row's own
 * work (open, or paid and not yet stored) is asked again under its key with the ceiling it was first sent with, never
 * booked twice and never held back by the cap; new work under a cap waits while another ask is open, waits for the
 * next month when the ledger has reached the cap, and is otherwise booked 'open' at what is left before it goes out.
 * `mayAsk` (optional) is asked under the lock, right before: the episode's words are still the Rundown's to send
 * (true), the episode is gone ('gone'), or its live words are no longer the ones about to be sent ('changed').
 * Answers { key, since, ceiling } | { wait, note } | { fenced: true } | { gone: true } | { changed: true }.
 */
async function book(row, write, { cap, promptHash, model, size, mayAsk = null, source = null }) {
    try {
        return await db.tx(async () => {
            await db.get('SELECT pg_advisory_xact_lock(hashtext(?))', [BUDGET_LOCK]);
            await closeAbandoned();
            if (mayAsk) { const may = await mayAsk(); if (may !== true) return may === 'changed' ? { changed: true } : { gone: true }; }
            const own = row.idem_key ? String(row.idem_key) : null;
            const prior = own ? await db.get('SELECT basis, ceiling_usd FROM rundown_picture_charges WHERE idem_key = ?', [baseKey(own)]) : null;
            let key = own;
            let ceiling = null;
            let since = (own && row.inflight_since) || sqlNow();
            if (prior) {
                ceiling = prior.ceiling_usd == null ? null : Number(prior.ceiling_usd);
            } else {
                if (cap != null) {
                    const open = await db.get("SELECT COUNT(*) AS n FROM rundown_picture_charges WHERE basis = 'open'");
                    if (Number(open && open.n) > 0) return { wait: { kind: 'budget', until: plus(INFLIGHT_WAIT_MS) }, note: 'another picture\'s ask is still open: the cap\'s remainder is its until it ends' };
                    const month = await spend();
                    if (month.usd >= cap) return { wait: { kind: 'cap', until: nextMonthStart() }, note: 'the month cap is reached' };
                    ceiling = Math.max(0, cap - month.usd);
                }
                key = own || mintKey(row.stream_id);
                since = sqlNow();
                await db.run("INSERT INTO rundown_picture_charges (idem_key, stream_id, run_id, cost_usd, ceiling_usd, basis) VALUES (?, ?, NULL, ?, ?, 'open')",
                    [baseKey(key), Number(row.stream_id), ceiling == null ? 0 : ceiling, ceiling]);
            }
            if (!await write(`UPDATE rundown_pictures SET idem_key = ?, inflight_since = ?, prompt_hash = ?, model = ?, size = ?${source != null ? ', source_text = ?' : ''}, updated_at = ov_now() WHERE stream_id = ?`,
                [key, since, promptHash, model, size, ...(source != null ? [source] : []), row.stream_id])) throw FENCED;
            return { key, since, ceiling };
        });
    } catch (e) {
        if (e === FENCED) return { fenced: true };
        throw e;
    }
}

/**
 * An ask's end, counted once by its key (AI-ROUTE-02, C2): a measured cost (a picture's, a run that ended without one
 * but reported a cost, or 0 for an ask AI refused or failed) closes its booking at that cost and adds it to the row; a
 * picture with no reported cost closes it 'unmeasured' at its ceiling. A booking already measured is never counted again.
 */
async function settle(streamId, result) {
    const key = baseKey(result && result.key);
    if (!key) return false;
    const runId = result.run_id ? String(result.run_id).slice(0, 120) : null;
    const raw = result.cost_usd;
    const measured = result.cost_measured !== false && raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0;
    return await db.tx(async () => {
        if (!measured) {
            await db.run(`INSERT INTO rundown_picture_charges (idem_key, stream_id, run_id, cost_usd, ceiling_usd, basis) VALUES (?, ?, ?, 0, NULL, 'unmeasured')
                ON CONFLICT (idem_key) DO UPDATE SET basis = 'unmeasured', run_id = COALESCE(excluded.run_id, rundown_picture_charges.run_id)
                WHERE rundown_picture_charges.basis = 'open'`, [key, Number(streamId), runId]);
            return false;
        }
        const cost = Number(raw);
        const ins = await db.run(`INSERT INTO rundown_picture_charges (idem_key, stream_id, run_id, cost_usd, ceiling_usd, basis) VALUES (?, ?, ?, ?, NULL, 'measured')
            ON CONFLICT (idem_key) DO UPDATE SET cost_usd = excluded.cost_usd, basis = 'measured', run_id = COALESCE(excluded.run_id, rundown_picture_charges.run_id)
            WHERE rundown_picture_charges.basis <> 'measured'`, [key, Number(streamId), runId, cost]);
        if (!Number(ins && ins.changes)) return false;
        if (cost > 0) await db.run('UPDATE rundown_pictures SET cost_usd = COALESCE(cost_usd, 0) + ? WHERE stream_id = ?', [cost, Number(streamId)]);
        return true;
    });
}

/** A new piece of work's key: never one a finished (paid, failed or refused) piece of work had. */
const mintKey = (streamId) => `rundown-picture:v3:${streamId}:${crypto.randomBytes(6).toString('hex')}`;
const sqlMs = (t) => Date.parse(`${String(t || '').replace(' ', 'T')}Z`);

/** The episode's own words, one text: title, logline, recap, topics, then the best takes. Never the streamer's name. */
function sourceOf(episode, topics, segments) {
    const lines = [];
    if (episode && episode.title) lines.push(`Episode: ${episode.title}`);
    if (episode && episode.logline) lines.push(`Logline: ${episode.logline}`);
    if (topics && topics.length) lines.push(`Topics: ${topics.map((t) => (typeof t === 'string' ? t : t && t.title)).filter(Boolean).join('; ')}`);
    if (episode && episode.recap) lines.push(`Recap: ${String(episode.recap).replace(/\s*\n\s*\n\s*/g, ' ')}`);
    for (const s of (segments || []).slice(0, 6)) {
        const what = clean(s.take || s.what || '', 280);
        if (what) lines.push(`Take: ${clean(s.title, 140)}${s.title && what ? ' — ' : ''}${what}`);
    }
    return lines.join('\n').slice(0, MAX_SOURCE);
}

/**
 * The episode's words as they are now: only what is still live (a take or topic staff took down, or a streamer kept
 * out, is not in them), in a fixed order, so two reads of the same words are the same text. null: the episode is gone.
 */
async function liveSource(streamId) {
    const ep = await db.get("SELECT stream_id, title, logline, recap FROM rundown_episodes WHERE stream_id = ? AND status = 'live'", [Number(streamId)]);
    return ep ? await wordsOf(ep) : null;
}

/** An episode row's words with only its live takes and topics (liveSource and the owner's remake both read them here). */
async function wordsOf(ep) {
    const id = Number(ep.stream_id);
    const topics = await db.all("SELECT t.title FROM rundown_segments s JOIN rundown_topics t ON t.id = s.topic_id WHERE s.stream_id = ? AND s.status = 'live' AND t.status = 'live' GROUP BY t.title ORDER BY t.title", [id]);
    return sourceOf(ep, topics, await db.all("SELECT title, what, take FROM rundown_segments WHERE stream_id = ? AND status = 'live' ORDER BY score DESC, start_sec ASC, id ASC LIMIT 6", [id]));
}

/**
 * May these words become a picture? explicit.js's categories refuse any picture at all. Words about a minor (a baby's
 * cameo, a kid on the call) get the stream's own frames and no AI art: nothing is drawn of a child.
 */
function verdict(text) {
    const v = explicit.classifyText(text);
    if (v.category !== 'fine') return { ok: false, category: v.category, reason: v.reason };
    if (explicit.MINOR.test(String(text || ''))) return { ok: true, art: false, category: 'minor', reason: 'the words involve a minor' };
    return { ok: true, art: true };
}

/** The prompt: the episode as a scene, not the people in it. */
function promptFor(source, style) {
    return [
        'A funny editorial illustration for a livestream episode, a wide 1200x630 magazine picture.',
        'What the episode was about:',
        String(source || '').slice(0, MAX_SOURCE),
        `Style: ${style}`,
        'Draw the situation and its objects, not the people: symbolic, cartoonish, exaggerated, clever.',
        'Rules: no real person and no recognizable likeness of anyone (faces turned away or stylized); no text, letters,',
        'numbers, logos or watermarks; no sexual content or nudity; no minors; no gore; no drugs; no firearms.',
        'Warm and publishable, in the spirit of a late-night talk show.',
    ].join('\n');
}

/** One row per episode. A new episode starts pending; an existing row is never reset by a rewrite. */
async function ensure(stream, user, episode, topics) {
    const id = Number(stream && stream.id);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    const source = sourceOf(episode, topics, await db.all("SELECT title, what, take FROM rundown_segments WHERE stream_id = ? AND status = 'live' ORDER BY score DESC, start_sec ASC LIMIT 6", [id]));
    const v = verdict(source);
    const status = v.ok ? 'pending' : 'refused';
    const st = await settings();
    await db.run(`INSERT INTO rundown_pictures (stream_id, user_id, status, source_text, model, size, next_attempt_at, error)
        VALUES (?, ?, ?, ?, ?, ?, ov_now(), ?) ON CONFLICT (stream_id) DO NOTHING`,
    [id, Number(stream.user_id || (user && user.id) || 0), status, source, st.model, st.size, v.ok ? null : `${v.category}: ${v.reason}`]);
    return await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]);
}

/** The owner's remake: the same episode's words, a fresh attempt (a refusal is re-judged too). */
async function remake(streamId, { model = null, size = null } = {}) {
    const id = Number(streamId);
    const ep = await db.get('SELECT stream_id, user_id, title, logline, recap FROM rundown_episodes WHERE stream_id = ?', [id]);
    if (!ep) throw Object.assign(new Error('No such episode'), { status: 404 });
    const source = await wordsOf(ep);
    const v = verdict(source);
    const st = await settings();
    // Work still running under the row's key is the row's until it ends (AI-ROUTE-02): a remake now would leave it to
    // finish, and be paid for, unseen. The claim is cleared, so whatever an earlier worker still holds cannot land here.
    // The check is the write's own condition, not a read before it: an ask booked between the two is never wiped.
    const stale = new Date(Date.now() - INFLIGHT_MAX_MS).toISOString().replace('T', ' ').slice(0, 19);
    const put = await db.run(`INSERT INTO rundown_pictures (stream_id, user_id, status, source_text, model, size, attempts, idem_key, next_attempt_at, error, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ov_now(), ?, ov_now())
        ON CONFLICT (stream_id) DO UPDATE SET status = excluded.status, source_text = excluded.source_text, model = excluded.model, size = excluded.size,
            attempts = 0, idem_key = NULL, inflight_since = NULL, claim_token = NULL, next_attempt_at = ov_now(), error = excluded.error, updated_at = ov_now()
        WHERE rundown_pictures.inflight_since IS NULL OR rundown_pictures.inflight_since < ?`,
    [id, Number(ep.user_id), v.ok ? 'pending' : 'refused', source, model || st.model, size || st.size, v.ok ? null : `${v.category}: ${v.reason}`, stale]);
    if (!Number(put && put.changes)) throw Object.assign(new Error('This picture is being made right now; remake it when that work ends'), { status: 409 });
    return await db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]);
}

/**
 * What a failed ask means for the row, from its code and status first and its words last (AI-ROUTE-02):
 *   in_flight  the work may still be running under its key: ask again with that key, the try not counted
 *   refused    final, never retried and never sent to another route
 *   cap        the month's cap (or a price over what is left of it): the next UTC month
 *   daily      a daily allowance: ten minutes into the next UTC day
 *   quota      any other spent allowance or rate limit (402, 429): Retry-After, or 15 minutes
 *   retry      everything else: a counted try with back-off
 */
function kindOf({ status = 0, code = '', detail = '', in_flight = false, answered = false }) {
    if (in_flight) return 'in_flight';
    if (REFUSAL_CODES.has(code)) return 'refused';
    if (CAP_CODES.has(code)) return 'cap';
    if (DAILY_RE.test(`${code} ${detail}`)) return 'daily';
    if (status === 402 || status === 429 || QUOTA_CODE_RE.test(code)) return 'quota';
    if (answered && REFUSAL_RE.test(detail)) return 'refused';
    return 'retry';
}

/** A failed ask: its HTTP status (0: none came back), AI's code and words as they were, the key it was asked under. */
function failure({ status = 0, code = '', detail = '', retry_after_seconds = null, in_flight = false, answered = false, key = null, prefix = '', cost_usd = null, run_id = null, ran = false }) {
    const c = String(code || 'ai.image_failed').slice(0, 80);
    const d = String(detail || c).replace(/\s+/g, ' ').trim().slice(0, 300);
    const st = Number(status) || 0;
    const kind = kindOf({ status: st, code: c, detail: d, in_flight, answered });
    return {
        ok: false, status: st, code: c, reason: d, kind, key, in_flight: kind === 'in_flight', answered: !!answered,
        retry_after_seconds: Number(retry_after_seconds) || null,
        // What AI measured the ended work cost, or null when it reported nothing.
        // ran: the run succeeded without a usable picture (a stub or blank answer): with no cost reported it is not free.
        cost_usd: cost_usd == null ? null : Number(cost_usd), run_id: run_id || null, ran: !!ran,
        // The receipt keeps the status and code whatever the words say.
        detail: `${prefix}${d} [${c}${st ? ` ${st}` : ''}]`.slice(0, 400),
    };
}

/**
 * Ask for a picture. The fallback is the AI's own ai.image workflow. `key` names one piece of work: K is the pinned
 * model's ask, K-default the network route's, so a route ask still running is asked again on its own.
 */
async function make(prompt, settingsNow, capLeft, key, mayAsk = null) {
    const ai = require('../ai/ai-service');
    // Live's own size only when its admin changed it: otherwise the job's size on Exchange applies.
    const size = settingsNow.size && settingsNow.size !== DEFAULTS.size ? settingsNow.size : undefined;
    const routeKey = /-default$/.test(key) ? key : `${key}-default`;
    let first = null;
    // auto: straight to the network's image route, no named ask first.
    if (!isAuto(settingsNow.model) && routeKey !== key) {
        const got = await ai.image({
            prompt, model: settingsNow.model, size, task: TASK, n: 1, maxCostUsd: capLeft,
            idempotencyKey: key, timeoutMs: 150000,
        });
        if (got && got.ok) return { ...got, fallback: false, key };
        first = failure({ ...(got || { code: 'ai.image_failed', detail: 'AI did not answer', in_flight: true }), answered: !!got && Number(got.status) > 0, key });
        // The network has the default image route but not the named model (or no free capacity for it): ask the
        // workflow. Never after a refusal, a cap or allowance, or while the named ask may still be running.
        const transient = first.kind === 'retry' && [404, 503, 0].includes(first.status)
            && /model|provider|route|choice|unavailable|not found/i.test(`${first.code} ${first.reason}`);
        // Never a second paid ask in one turn: a named ask that reported a cost ends the turn here.
        if (!transient || first.cost_usd > 0 || first.ran) return first;
        // The named ask took its time: words deleted, hidden or kept out meanwhile never go to a second route.
        if (mayAsk && await mayAsk() !== true) return first;
    }
    // What is left of the month's cap goes along here too (it was only on the named ask).
    const r = await ai.run('ai.image', { prompt, ...(size ? { size } : {}), n: 1, ...(capLeft != null ? { max_cost_usd: capLeft } : {}) },
        { idempotencyKey: routeKey, waitMs: 120000, task: TASK, explain: true });
    const out = r && !r.synthetic ? ai.usable(r) : null;
    const img = out && Array.isArray(out.images) && out.images.find((i) => i && (i.b64 || i.url));
    if (!img) return routeFailure(r, first, routeKey);
    const cost = ai.reportedCost(r.usage && r.usage.cost_usd);
    return {
        ok: true, b64: img.b64 || null, url: img.url || null, fallback: true, key: routeKey,
        // The route's own model, or "auto": never the pinned model that just failed (AI-ROUTE-02).
        model: (r.provenance && r.provenance.model) || 'auto (the network route)',
        cost_usd: cost === null ? 0 : cost, cost_measured: cost !== null, run_id: r.id || null,
    };
}

const RUN_IN_FLIGHT = new Set(['queued', 'pending', 'running', 'waiting']);

/**
 * Why the network route made no picture, in the route's own words and code (AI-ROUTE-02): a refusal is final, a daily
 * allowance or cap is waited out, a run still running is asked again, the stub provider and a blank answer are no picture.
 */
function routeFailure(r, first, key) {
    const prefix = first ? `${first.reason} [${first.code}${first.status ? ` ${first.status}` : ''}]; then the network route: ` : '';
    // A run that ended keeps what AI measured it cost (a blank, stub or failed run may still have been paid for).
    const cost = r && r.status !== 'unanswered' ? require('../ai/ai-service').reportedCost(r.usage && r.usage.cost_usd) : null;
    const f = (o) => failure({ ...o, key, prefix, cost_usd: cost, run_id: (r && r.id) || null, ran: !!r && ['succeeded', 'cached'].includes(r.status) });
    if (!r) return f({ code: 'ai.unreachable', detail: 'the network route did not answer' });
    if (r.status === 'unanswered') {
        const e = r.error || {};
        return f({ status: e.status, code: e.code || 'ai.unreachable', detail: e.detail || 'the network route did not answer',
            retry_after_seconds: e.retry_after_seconds, in_flight: !!r.in_flight, answered: Number(e.status) > 0 });
    }
    if (RUN_IN_FLIGHT.has(r.status)) return f({ code: `run.${r.status}`, detail: `the network route's run ${r.id || ''} is still ${r.status}`.replace(/\s+/g, ' '), in_flight: true });
    if (r.synthetic) return f({ code: 'output.synthetic', detail: 'the network route answered from the test stub, not a real model', answered: true });
    if (['succeeded', 'cached'].includes(r.status)) return f({ code: 'output.invalid', detail: 'the network route returned no image', answered: true });
    const err = r.error || {};
    return f({ status: err.status, code: err.code || `run.${r.status || 'failed'}`, detail: err.detail || err.message || `the run ended ${r.status || 'failed'}`, answered: true });
}

/** The bytes of the provider's answer, resized and cropped to the feed's 1200×630. */
async function pictureBytes(result) {
    let buf = null;
    if (result.b64) buf = Buffer.from(String(result.b64), 'base64');
    else if (result.url) {
        // The provider's own URL, never a person-chosen one: the egress guard still applies at connect time.
        const got = await require('../net/egress').fetchBuffer(String(result.url), { timeoutMs: 30000, maxBytes: 20 * 1024 * 1024 });
        if (got.status !== 200) throw new Error(`the image URL answered ${got.status}`);
        buf = got.body;
    }
    if (!buf || !buf.length) throw new Error('the provider returned no image bytes');
    const sharp = require('sharp');
    return await sharp(buf, { failOn: 'none' }).rotate().resize(OUT_W, OUT_H, { fit: 'cover', position: 'attention' })
        .jpeg({ quality: 86, mozjpeg: true }).toBuffer();
}

function backoffMs(attempts) { return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attempts - 1))); }

/**
 * Settle one claimed row. Never throws: the row's own status is the receipt.
 *
 * The picture is the stream's own moments and the AI's art together (art.js): the frames come from Media's object.frames
 * job on the public recording, the art from the episode's words. Either alone still makes a picture (frames only: the
 * art is retried later, ART_RETRY_MS doubling, while the frames picture shows); neither waits and backs off as before.
 * `upgrade` is a done picture without art being asked again: it stays shown, and only a better one replaces it.
 */
async function process(row, { upgrade = false } = {}) {
    // Every write is this claim's only while the row still carries it (AI-ROUTE-02): an owner's remake, a desk rewrite
    // or a later claim fences a stale result off the newer row. What was paid is settled anyway (settle()).
    const token = row.claim_token == null ? null : String(row.claim_token);
    const write = async (sql, params) => Number(((await db.run(`${sql} AND claim_token IS NOT DISTINCT FROM ?`, [...params, token])) || {}).changes) > 0;
    const fenced = { stream_id: row.stream_id, status: 'fenced' };
    const st = await settings();
    if (!st.enabled) return { stream_id: row.stream_id, status: 'off' };
    const ep = await db.get('SELECT stream_id, user_id, title, logline, recap, vod_id, minutes FROM rundown_episodes WHERE stream_id = ? AND status = \'live\'', [row.stream_id]);
    // The words sent are the episode's live words now, never the copy the desk queued: a take or topic staff took down
    // (or a streamer kept out) since then is not sent.
    const source = ep ? await liveSource(row.stream_id) : null;
    if (!ep || source == null) {
        if (!await write("UPDATE rundown_pictures SET status = 'failed', error = 'the episode is gone', updated_at = ov_now() WHERE stream_id = ?", [row.stream_id])) return fenced;
        return { stream_id: row.stream_id, status: 'gone' };
    }
    // Right before each send (AI-ROUTE-02 review): the episode is still live (not deleted, taken down by staff or kept
    // out by its streamer), the row still this claim's, and its live words still these (nothing in them taken down
    // since). The check at the start does not cover the frames job or a named ask that took minutes.
    const mayAsk = async () => {
        if (!await db.get(`SELECT 1 FROM rundown_pictures p JOIN rundown_episodes e ON e.stream_id = p.stream_id AND e.status = 'live'
            WHERE p.stream_id = ? AND p.claim_token IS NOT DISTINCT FROM ?`, [row.stream_id, token])) return 'gone';
        return (await liveSource(row.stream_id)) === source ? true : 'changed';
    };
    const v = verdict(source);
    if (!v.ok) {
        if (!await write("UPDATE rundown_pictures SET status = 'refused', error = ?, updated_at = ov_now() WHERE stream_id = ?", [`${v.category}: ${v.reason}`, row.stream_id])) return fenced;
        return { stream_id: row.stream_id, status: 'refused' };
    }
    const attempt = Number(row.attempts || 0) + 1;
    const art = require('./art');

    // 1. The frames: Media's job is asked again with the same key until it is done (a queued job is not a failure).
    let frames = [];
    let framesNote = null;
    const f = await art.framesOf(ep, await art.momentTimes(ep.stream_id, ep).catch(() => [])).catch((e) => ({ state: 'waiting', why: e.message }));
    if (f.state === 'waiting' && !upgrade && /is (queued|running|proposed)/.test(String(f.why || ''))) {
        if (!await write("UPDATE rundown_pictures SET status = 'pending', next_attempt_at = ?, error = ?, updated_at = ov_now() WHERE stream_id = ?", [plus(FRAMES_WAIT_MS), `frames: ${f.why}`.slice(0, 300), row.stream_id])) return fenced;
        return { stream_id: row.stream_id, status: 'frames' };
    }
    if (f.state === 'ready') frames = await art.pick(f.frames, 3).catch(() => []);
    if (!frames.length) framesNote = f.why || 'no frame worth a look';

    // 2. The art, from the words: never for words about a minor (their picture is the stream's own frames), never past
    //    AI's switch, budget or the month's cap.
    let artBuf = null;
    let result = null;
    let artNote = null;
    let artRetry = true;
    // A wait is not a try (AI-ROUTE-02): the cap, a day's or other allowance, work still running. { kind, until }
    let wait = null;
    // The key the row keeps after this turn: only work still running, or paid and not yet stored, keeps its key; a
    // finished ask (refused, failed, unanswered) never lends its key to the next, which would only replay it.
    let keep = { key: null, since: null };
    let asked = false;
    const cap = st.monthly_cap_usd;
    if (!v.art) { artNote = `frames only: ${v.reason}`; artRetry = false; }
    else if (!await aiReady()) artNote = 'AI is off or past its budget';
    else {
        const prompt = promptFor(source, st.style);
        const promptHash = crypto.createHash('sha256').update(prompt).digest('hex').slice(0, 32);
        // Booked before it is sent (C3): the row's own work under its key and ceiling, or new work within the cap.
        const ask = await book(row, write, { cap, promptHash, model: st.model, size: st.size, mayAsk, source });
        if (ask.fenced) return fenced;
        if (ask.gone) {
            if (!await write("UPDATE rundown_pictures SET status = 'failed', error = 'the episode is gone', updated_at = ov_now() WHERE stream_id = ?", [row.stream_id])) return fenced;
            return { stream_id: row.stream_id, status: 'gone' };
        }
        // Words taken down while this turn waited: nothing was sent; the next turn reads the words again (not a try).
        // A done picture asking for its art stays done and shown ('art: …' is the upgrade's mark).
        if (ask.changed) {
            const ok = upgrade
                ? await write("UPDATE rundown_pictures SET next_attempt_at = ov_now(), error = 'art: the words changed before they were sent', updated_at = ov_now() WHERE stream_id = ?", [row.stream_id])
                : await write("UPDATE rundown_pictures SET status = 'pending', next_attempt_at = ov_now(), error = 'the words changed before they were sent', updated_at = ov_now() WHERE stream_id = ?", [row.stream_id]);
            if (!ok) return fenced;
            return { stream_id: row.stream_id, status: 'changed' };
        }
        if (ask.wait) { artNote = ask.note; wait = ask.wait; }
        else {
            const { key, since } = ask;
            asked = true;
            // An exception once the ask may have gone out is not an answer: the work is in flight under its key (C1).
            result = await make(prompt, st, ask.ceiling, key, mayAsk).catch((e) => failure({ code: 'ai.image_failed', detail: e && e.message, key, in_flight: true }));
            if (result && result.ok) {
                // Made: counted now, once, at what AI measured (or its ceiling when it reported nothing), whatever happens next.
                await settle(row.stream_id, result);
                keep = { key: result.key, since: null };
                try { artBuf = await pictureBytes(result); } catch (e) { artNote = String(e && e.message || e).slice(0, 300); result = null; }
            } else {
                const r = result || failure({ key, in_flight: true });
                result = null;
                artNote = r.detail;
                // Ended: what AI measured; 0 for an ask it refused or failed (AI's routes charge no failed run); a run
                // that succeeded without a usable picture and reported no cost stays at its ceiling (C2). In flight:
                // still booked open.
                if (r.kind !== 'in_flight') {
                    await settle(row.stream_id, { key: r.key || key, cost_usd: r.cost_usd == null ? 0 : r.cost_usd, cost_measured: r.cost_usd != null || !r.ran, run_id: r.run_id });
                }
                if (r.kind === 'in_flight') {
                    keep = { key: r.key || key, since };
                    if (Date.now() - sqlMs(since) < INFLIGHT_MAX_MS) { wait = { kind: 'in_flight', until: plus(INFLIGHT_WAIT_MS) }; artNote = `still running: ${r.detail}`; }
                    // Still not known after an hour: a counted try now, but the same key on the next one (C1): one
                    // run per key, so asking again can only find the work, never buy it twice.
                    else artNote = `still running after ${Math.round(INFLIGHT_MAX_MS / 60000)} minutes: ${r.detail}`;
                } else if (r.kind === 'refused') { artNote = `refused: ${r.detail}`; artRetry = false; }
                else if (r.kind === 'cap') { artNote = `cap: ${r.detail}`; wait = { kind: 'cap', until: nextMonthStart() }; }
                else if (r.kind === 'daily') { artNote = `daily allowance: ${r.detail}`; wait = { kind: 'daily', until: nextUtcDay() }; }
                else if (r.kind === 'quota') { artNote = `allowance: ${r.detail}`; wait = { kind: 'quota', until: plus(Math.max(QUOTA_WAIT_MS, (Number(r.retry_after_seconds) || 0) * 1000)) }; }
            }
        }
    }
    // The key columns this turn writes (none when AI was not asked).
    const keySql = asked ? ', idem_key = ?, inflight_since = ?' : '';
    const keyVals = asked ? [keep.key, keep.since] : [];

    // 3. Nothing to draw with: wait, back off, give up, as before.
    if (!artBuf && !frames.length) {
        if (wait) return await waitFor(row, write, wait, artNote, upgrade, keySql, keyVals);
        if (upgrade) return await artLater(row, write, attempt, artNote || framesNote, artRetry, keySql, keyVals);
        const detail = [artNote && `art: ${artNote}`, framesNote && `frames: ${framesNote}`].filter(Boolean).join('; ').slice(0, 300) || 'nothing to draw';
        if (!artRetry && /^refused:/.test(String(artNote))) {
            if (!await write(`UPDATE rundown_pictures SET status = 'refused', attempts = ?, error = ?, updated_at = ov_now()${keySql} WHERE stream_id = ?`, [attempt, detail, ...keyVals, row.stream_id])) return fenced;
            return { stream_id: row.stream_id, status: 'refused' };
        }
        if (attempt >= MAX_ATTEMPTS) {
            if (!await write(`UPDATE rundown_pictures SET status = 'failed', attempts = ?, error = ?, updated_at = ov_now()${keySql} WHERE stream_id = ?`, [attempt, detail, ...keyVals, row.stream_id])) return fenced;
            return { stream_id: row.stream_id, status: 'failed' };
        }
        const next = plus(backoffMs(attempt));
        if (!await write(`UPDATE rundown_pictures SET status = 'pending', attempts = ?, next_attempt_at = ?, error = ?, updated_at = ov_now()${keySql} WHERE stream_id = ?`, [attempt, next, detail, ...keyVals, row.stream_id])) return fenced;
        return { stream_id: row.stream_id, status: 'retry', next_attempt_at: next };
    }
    // An upgrade that found no art keeps the picture it has; a wait is not one of its tries.
    if (upgrade && !artBuf) return wait ? await waitFor(row, write, wait, artNote, true, keySql, keyVals) : await artLater(row, write, attempt, artNote, artRetry, keySql, keyVals);

    // 4. One picture from both, stored in Media.
    try {
        const bytes = await art.compose({ art: artBuf, frames });
        if (!bytes) throw new Error('nothing was drawn');
        const media = require('../media-client');
        const file = await media.uploadFile({ buffer: bytes, filename: `rundown-${row.stream_id}.jpg`, contentType: 'image/jpeg' }, { user_id: Number(ep.user_id) });
        const url = media.publicUrl(file && file.url) || (file && file.url) || null;
        if (!url) throw new Error('Media returned no URL');
        const cost = artBuf ? (Number(result && result.cost_usd) || 0) : 0;
        const model = artBuf ? ((result && result.model) || st.model) + (frames.length ? ` + ${frames.length} frames` : '') : `${frames.length} frames`;
        // A picture without art says why, and comes back for its art later unless that can never be (a minor, a refusal).
        // ('art: …' is the mark the upgrade looks for; a picture that can never have art says why without it.)
        const note = artBuf ? null : (artRetry ? `art: ${artNote || 'not made'}` : String(artNote || 'frames only')).slice(0, 300);
        const nextArt = artBuf || !artRetry ? sqlNow() : (wait ? wait.until : plus(artBackoffMs(upgrade ? attempt : 1)));
        // The art's work is over once it is stored; frames alone keep the art's key only while that work is still running.
        const doneKey = artBuf ? [null, null] : (asked ? keyVals : [row.idem_key || null, row.inflight_since || null]);
        // The cost was settled when it was paid (settle()): it is not added again here.
        if (!await write(`UPDATE rundown_pictures SET status = 'done', attempts = ?, media_key = ?, media_url = ?, model = ?, error = ?,
            done_at = ov_now(), updated_at = ov_now(), next_attempt_at = ?, idem_key = ?, inflight_since = ? WHERE stream_id = ?`,
        [upgrade ? attempt : (artBuf ? attempt : 0), (file && file.key) || null, url, model.slice(0, 200), note, nextArt, ...doneKey, row.stream_id])) return fenced;
        return { stream_id: row.stream_id, status: 'done', url, cost_usd: cost, art: !!artBuf, frames: frames.length };
    } catch (e) {
        const detail = `stored picture: ${String(e && e.message || e).slice(0, 240)}`;
        if (upgrade) return await artLater(row, write, attempt, detail, true, keySql, keyVals);
        const next = plus(backoffMs(attempt));
        if (!await write(`UPDATE rundown_pictures SET status = 'pending', attempts = ?, next_attempt_at = ?, error = ?, updated_at = ov_now()${keySql} WHERE stream_id = ?`,
            [attempt, next, detail, ...keyVals, row.stream_id])) return fenced;
        return { stream_id: row.stream_id, status: 'retry' };
    }
}

/**
 * A wait, not a try (AI-ROUTE-02): the month's cap, a day's or other allowance, or work still running under its key.
 * The attempts stay as they are. A done picture (an art upgrade) stays done and shown; a pending one stays pending.
 */
const WAIT_STATUS = { cap: 'cap', daily: 'tomorrow', quota: 'wait', in_flight: 'in_flight', budget: 'budget' };
async function waitFor(row, write, wait, why, keepStatus, keySql = '', keyVals = []) {
    const label = wait.kind === 'daily' ? 'the daily allowance is used up' : wait.kind === 'cap' ? 'the month cap is reached' : 'waiting';
    const text = String(why || label);
    const note = (wait.kind === 'cap' && !keepStatus ? (/^cap: /.test(text) ? text : `cap: ${text}`) : `art: ${text}`).slice(0, 300);
    const ok = keepStatus
        ? await write(`UPDATE rundown_pictures SET next_attempt_at = ?, error = ?, updated_at = ov_now()${keySql} WHERE stream_id = ?`, [wait.until, note, ...keyVals, row.stream_id])
        : await write(`UPDATE rundown_pictures SET status = 'pending', next_attempt_at = ?, error = ?, updated_at = ov_now()${keySql} WHERE stream_id = ?`, [wait.until, note, ...keyVals, row.stream_id]);
    if (!ok) return { stream_id: row.stream_id, status: 'fenced' };
    return { stream_id: row.stream_id, status: WAIT_STATUS[wait.kind] || 'wait', next_attempt_at: wait.until };
}

/** A done picture without art: it stays, and the art is asked for again later (or never, when it never can be). */
async function artLater(row, write, attempt, why, retry, keySql = '', keyVals = []) {
    const next = retry && attempt < MAX_ART_ATTEMPTS ? plus(artBackoffMs(attempt)) : null;
    if (!await write(`UPDATE rundown_pictures SET attempts = ?, next_attempt_at = COALESCE(?, next_attempt_at), error = ?, updated_at = ov_now()${keySql} WHERE stream_id = ?`,
        [attempt, next, `art${next ? '' : ' (no more tries)'}: ${String(why || 'not made')}`.slice(0, 300), ...keyVals, row.stream_id])) return { stream_id: row.stream_id, status: 'fenced' };
    return { stream_id: row.stream_id, status: 'kept', next_attempt_at: next };
}

/** AI's own master switch and daily budget: when AI is off, the frames still make the picture. */
async function aiReady() {
    try { const llm = require('../ai/llm'); return !!(await llm.isEnabled()) && !!(await llm.bulkWithinBudget()); } catch { return false; }
}

function artBackoffMs(attempts) { return Math.min(ART_MAX_BACKOFF_MS, ART_RETRY_MS * Math.pow(2, Math.max(0, attempts - 1))); }

/**
 * The duel: one due row at most, claimed atomically. `force` (tests) ignores the due time. With nothing pending, one
 * done picture that still lacks its art is asked again (it stays shown meanwhile).
 */
async function tick({ force = false, streamId = null } = {}) {
    if (_busy) return { skipped: 'busy' };
    const st = await settings();
    if (!st.enabled) return { skipped: 'off' };
    _busy = true;
    try {
        let row;
        if (streamId) row = await db.get("SELECT * FROM rundown_pictures WHERE stream_id = ? AND status IN ('pending','working')", [Number(streamId)]);
        else if (force) row = await db.get("SELECT * FROM rundown_pictures WHERE status IN ('pending','working') ORDER BY next_attempt_at ASC, stream_id ASC LIMIT 1");
        // An episode whose frames Media has been asked for is finished before another is started (12-13: with 70 waiting,
        // every frames job was asked for first and the first cover with frames came an hour later).
        else row = await db.get("SELECT * FROM rundown_pictures WHERE status IN ('pending','working') AND next_attempt_at <= ov_now() ORDER BY (CASE WHEN error LIKE 'frames:%' THEN 0 ELSE 1 END), next_attempt_at ASC, stream_id ASC LIMIT 1");
        if (row) {
            // The claim's token fences every write of this turn (AI-ROUTE-02).
            const token = crypto.randomBytes(9).toString('hex');
            const claimed = await db.run("UPDATE rundown_pictures SET status = 'working', claim_token = ?, next_attempt_at = ?, updated_at = ov_now() WHERE stream_id = ? AND status = ?",
                [token, plus(CLAIM_MS), row.stream_id, row.status]);
            if (!Number(claimed && claimed.changes)) return { processed: 0 };
            return { processed: 1, ...await process({ ...row, claim_token: token }) };
        }
        if (!await aiReady()) return { processed: 0 };
        const up = streamId
            ? await db.get("SELECT * FROM rundown_pictures WHERE stream_id = ? AND status = 'done' AND error LIKE 'art: %'", [Number(streamId)])
            : await db.get(`SELECT * FROM rundown_pictures WHERE status = 'done' AND error LIKE 'art: %' AND attempts < ?${force ? '' : ' AND next_attempt_at <= ov_now()'}
                ORDER BY next_attempt_at ASC, stream_id DESC LIMIT 1`, [MAX_ART_ATTEMPTS]);
        if (!up) return { processed: 0 };
        // Claimed by moving its due time: the picture stays 'done' (and shown) while its art is asked for.
        const token = crypto.randomBytes(9).toString('hex');
        const claimed = await db.run("UPDATE rundown_pictures SET claim_token = ?, next_attempt_at = ?, updated_at = ov_now() WHERE stream_id = ? AND status = 'done' AND next_attempt_at = ?",
            [token, plus(CLAIM_MS), up.stream_id, up.next_attempt_at]);
        if (!Number(claimed && claimed.changes)) return { processed: 0 };
        return { processed: 1, upgrade: true, ...await process({ ...up, claim_token: token }, { upgrade: true }) };
    } finally { _busy = false; }
}

/** The admin view: settings, this month's spend and the recent rows. */
async function status({ limit = 20 } = {}) {
    const st = await settings();
    await closeAbandoned();
    const spent = await spend();
    const counts = await db.get(`SELECT
        COUNT(*) FILTER (WHERE status = 'done') AS done,
        COUNT(*) FILTER (WHERE status = 'pending' OR status = 'working') AS pending,
        COUNT(*) FILTER (WHERE status = 'refused') AS refused,
        COUNT(*) FILTER (WHERE status = 'failed') AS failed
        FROM rundown_pictures`);
    const rows = await db.all(`SELECT p.stream_id, p.status, p.model, p.size, p.media_url, p.cost_usd, p.attempts, p.next_attempt_at, p.error, p.done_at,
            e.title, u.username, u.display_name
        FROM rundown_pictures p LEFT JOIN rundown_episodes e ON e.stream_id = p.stream_id LEFT JOIN users u ON u.id = p.user_id
        ORDER BY p.updated_at DESC, p.stream_id DESC LIMIT ?`, [Math.max(1, Math.min(100, Number(limit) || 20))]);
    return {
        settings: st,
        spend: {
            month: spent.month, usd: spent.usd, cap_usd: st.monthly_cap_usd, remaining_usd: st.monthly_cap_usd == null ? null : Math.max(0, st.monthly_cap_usd - spent.usd), pictures: spent.pictures,
            // Of usd: what AI measured, asks still open at their ceiling, and work that ended with no cost reported at its ceiling.
            measured_usd: spent.measured_usd, open_usd: spent.open_usd, unmeasured_usd: spent.unmeasured_usd,
        },
        counts: {
            done: Number(counts && counts.done) || 0, pending: Number(counts && counts.pending) || 0,
            refused: Number(counts && counts.refused) || 0, failed: Number(counts && counts.failed) || 0,
        },
        pictures: rows.map((r) => ({
            stream_id: Number(r.stream_id), status: r.status, title: r.title || null, username: r.username || null,
            display_name: r.display_name || null, model: r.model || null, size: r.size || null, image: r.media_url || null,
            cost_usd: Number(r.cost_usd) || 0, attempts: Number(r.attempts) || 0, next_attempt_at: r.next_attempt_at || null,
            error: r.error || null, done_at: r.done_at || null,
        })),
    };
}

function start() {
    if (_job) return;
    _job = require('../utils/jobs').every('rundown-pictures', 60_000, () => tick().catch((e) => warn(`job: ${e.message}`)), { initialDelayMs: 90_000, jitterMs: 15_000 });
    console.log('[Rundown pictures] job started (one picture at a time, retried with back-off, monthly cap)');
}
function stop() { if (typeof _job === 'function') _job(); _job = null; }

module.exports = {
    settings, SETTINGS, ensure, remake, tick, status, spend, sourceOf, promptFor, verdict,
    start, stop, MODEL_RE, SIZE_RE, OUT_W, OUT_H,
    _test: { reset() { _busy = false; _warned = 0; }, process, make, pictureBytes, kindOf, settle, book, closeAbandoned, MAX_ART_ATTEMPTS, INFLIGHT_MAX_MS },
};
