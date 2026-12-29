'use strict';
/**
 * Auto title (12-11; the owner: "replace this whole thing [✨ Suggest] with an auto title AI feature … the AI analyzes
 * the stream and has the transcripts and … live feed … and chat … ingest all that and come up with a title and refresh
 * it every so often … have historical titles … add that to their timeline … adjust your own prompt … when you first go
 * live … it'll consider all your previous titles … to decide the vibe or the style").
 *
 * A slot (managed stream) with auto title on keeps its live stream's title current:
 *   - the start, within a minute of going live: one title in the streamer's own style, from their past titles, the slot
 *     and their instructions (nothing has happened on stream yet);
 *   - then every `every_minutes` (10 by default): from what is happening now (the last ten minutes of speech, what the
 *     camera shows, the sounds, recent chat), in their style and with their instructions. The title changes only when the
 *     stream moved on (not a reword of the title it has), and never within two intervals of the streamer's own edit.
 * Past titles are style examples only: the start prompt says not to reuse one, and a title that is one of them as it is
 * (bar the current title) is refused. A streamer's edit made while the AI writes wins: nothing is written over it; and
 * nothing is written once Auto title was turned off or the stream ended while the AI wrote.
 * Every title a slot's stream gets (the streamer's own, the start, the auto ones) is kept in stream_title_history; the
 * channel's timeline reads it.
 * One AI call a run, on the streamer's own AI budget (role chat). Off until turned on.
 *
 *   GET /api/streams/managed/:id/auto-title                   → { enabled, instructions, every_minutes, history }
 *   PUT /api/streams/managed/:id/auto-title { enabled?, instructions?, every_minutes? }
 *   GET /api/streams/channel/:username/titles?limit=          → { titles: [{ title, source, at, stream_id }] } (public)
 */
const TITLE_MAX = 80;
const INSTRUCTIONS_MAX = 600;
const WINDOW_S = 600;

const SYSTEM = [
    'You title a live stream while it happens. Write one title for what the stream is about right now.',
    "Keep the streamer's own way of naming streams, as their past titles show: their words, length, language and casing;",
    'emoji only if they use them. Specific and plain: what is happening, not hype.',
    'Under 70 characters: no hashtags, no quotation marks, no "LIVE", no clickbait, and nothing made up:',
    'only what the transcript, the picture, the sounds and the chat show.',
    "Follow the streamer's own instructions when they give some.",
    'If nothing new is happening, give the current title back unchanged.',
].join(' ');
const START = [
    'You title a live stream that is just starting: nothing has happened on it yet.',
    "Write one title in the streamer's own style, from their past titles and the slot: their words, length, language and",
    'casing; emoji only if they use them. Under 70 characters, no hashtags, no quotation marks, no "LIVE", nothing made up',
    "(no guests, numbers or events their titles do not show). Follow the streamer's own instructions when they give some.",
    'Their past titles are examples of their style, not titles to reuse: never give one of them back as it is.',
].join(' ');

const clean = (t) => require('./title-ideas').clean(t);
const norm = (t) => clean(t).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const toMs = (t) => (t ? Date.parse(String(t).includes('T') ? String(t) : `${String(t).replace(' ', 'T')}Z`) : NaN);

/** Two titles that say the same thing (same words, mostly): a reword is no change. */
function similar(a, b) {
    const x = new Set(norm(a).split(' ').filter((w) => w.length > 2));
    const y = new Set(norm(b).split(' ').filter((w) => w.length > 2));
    if (!x.size || !y.size) return norm(a) === norm(b);
    let both = 0;
    x.forEach((w) => { if (y.has(w)) both++; });
    return both / (x.size + y.size - both) >= 0.6;
}

function db() { return require('../db/database'); }

async function settingsOf(msId) {
    const row = await db().get('SELECT managed_stream_id, user_id, enabled, instructions, every_minutes, last_run_at FROM stream_auto_title WHERE managed_stream_id = ?', [msId]);
    return row ? { ...row, enabled: !!row.enabled, every_minutes: Number(row.every_minutes) || 10 } : { managed_stream_id: msId, enabled: false, instructions: '', every_minutes: 10, last_run_at: null };
}

async function saveSettings(msId, userId, patch) {
    const now = await settingsOf(msId);
    const next = {
        enabled: patch.enabled === undefined ? now.enabled : !!patch.enabled,
        instructions: patch.instructions === undefined ? now.instructions : String(patch.instructions || '').replace(/\s+/g, ' ').trim().slice(0, INSTRUCTIONS_MAX),
        every_minutes: patch.every_minutes === undefined ? now.every_minutes : Math.max(3, Math.min(120, Math.round(Number(patch.every_minutes) || 10))),
    };
    await db().run(`INSERT INTO stream_auto_title (managed_stream_id, user_id, enabled, instructions, every_minutes, updated_at) VALUES (?, ?, ?, ?, ?, ov_now())
        ON CONFLICT (managed_stream_id) DO UPDATE SET enabled = excluded.enabled, instructions = excluded.instructions, every_minutes = excluded.every_minutes, updated_at = ov_now()`,
    [msId, userId, next.enabled, next.instructions, next.every_minutes]);
    return { ...next, managed_stream_id: msId };
}

/** Keep a title in the slot's history (not twice in a row). A slot's title is kept only while its owner's slot is
 * there, under the slot's lock (as db.deleteManagedStream and manual-title-write take it): a save that read the slot
 * before it was deleted writes nothing after, else a hidden slot's title with no stream would stay on the public list. */
async function record({ userId, msId = null, streamId = null, title, source }) {
    const t = clean(title);
    if (!t || !userId) return false;
    const keep = async () => {
        if (msId && !await db().get('SELECT id FROM managed_streams WHERE id = ? AND user_id = ? FOR UPDATE', [msId, userId])) return false;
        const last = msId ? await db().get('SELECT title FROM stream_title_history WHERE managed_stream_id = ? ORDER BY id DESC LIMIT 1', [msId]) : null;
        if (last && last.title === t) return false;
        await db().run('INSERT INTO stream_title_history (user_id, managed_stream_id, stream_id, title, source) VALUES (?, ?, ?, ?, ?)', [userId, msId, streamId, t, source]);
        return true;
    };
    return msId ? await db().tx(keep) : await keep();
}

async function historyOf({ userId = null, msId = null, limit = 30 }) {
    const n = Math.max(1, Math.min(200, Number(limit) || 30));
    const rows = msId
        ? await db().all('SELECT title, source, created_at, stream_id FROM stream_title_history WHERE managed_stream_id = ? ORDER BY id DESC LIMIT ?', [msId, n])
        // The channel's titles (public): a hidden slot's (unlisted, or a private agent stream) are told to nobody
        // (migration 0078), nor are the titles of a stream on no list (one kept unlisted after its slot was deleted).
        // A hidden slot's deletion removes its titles (db.deleteManagedStream); one deleted before that did leaves rows
        // with its old id, and a stream of that slot kept unlisted marks them all, the ones with no stream too.
        : await db().all(`SELECT title, source, created_at, stream_id FROM stream_title_history h WHERE user_id = ?
            AND NOT EXISTS (SELECT 1 FROM managed_streams hs WHERE hs.id = h.managed_stream_id AND ${db().hiddenSlotSql('hs')})
            AND NOT EXISTS (SELECT 1 FROM streams s WHERE s.id = h.stream_id AND NOT ${db().listedSql('s')})
            AND NOT (h.managed_stream_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM managed_streams g WHERE g.id = h.managed_stream_id)
                AND EXISTS (SELECT 1 FROM stream_title_history k JOIN streams ks ON ks.id = k.stream_id
                    WHERE k.managed_stream_id = h.managed_stream_id AND k.user_id = h.user_id AND ks.kept_unlisted))
            ORDER BY id DESC LIMIT ?`, [userId, n]);
    return rows.map((r) => ({ title: r.title, source: r.source, at: r.created_at ? `${String(r.created_at).replace(' ', 'T')}Z` : null, stream_id: r.stream_id == null ? null : Number(r.stream_id) }));
}

/** The streamer's style: their own titles, newest first (the slot's past streams and their own edits). */
async function styleTitles(slot, userId) {
    const out = [];
    const seen = new Set();
    const add = (t) => { const c = clean(t); if (c && !seen.has(c.toLowerCase())) { seen.add(c.toLowerCase()); out.push(c); } };
    try { (await db().getStreamHistoryByManagedStream(slot.id, userId, 10) || []).forEach((s) => add(s.title)); } catch { /* none */ }
    try { (await db().all("SELECT title FROM stream_title_history WHERE user_id = ? AND source = 'streamer' ORDER BY id DESC LIMIT 10", [userId]) || []).forEach((r) => add(r.title)); } catch { /* none */ }
    return out.slice(0, 12);
}

/** What is happening now: the last ten minutes of speech, the camera, the sounds and the chat. */
async function nowOn(stream) {
    const d = db();
    const started = toMs(stream.started_at);
    const at = Number.isFinite(started) ? (Date.now() - started) / 1000 : null;
    const recent = (rows, key = 'start_sec') => (at == null ? rows.slice(-40) : rows.filter((r) => Number(r[key]) >= at - WINDOW_S));
    let speech = [];
    try { speech = recent(await d.getTimeline(stream.id, { kind: 'speech', limit: 400 }) || []).slice(-60).map((r) => String(r.text_en || r.text || '').trim()).filter(Boolean); } catch { /* none */ }
    let sounds = [];
    try { sounds = [...new Set(recent(await d.getTimeline(stream.id, { kind: 'sound', limit: 120 }) || []).map((r) => String(r.label || '').trim()).filter(Boolean))].slice(0, 8); } catch { /* none */ }
    let picture = [];
    try { picture = recent(await d.getStreamMemories(stream.id) || [], 'offset_seconds').slice(-3).map((m) => String(m.description || '').trim()).filter(Boolean); } catch { /* none */ }
    let chat = [];
    try { chat = (await require('../chat/chat-reads').recentChatText(stream.id, WINDOW_S, 30) || []).map((m) => String(m).slice(0, 160)); } catch { /* none */ }
    const cap = (s, n) => (s.length > n ? s.slice(s.length - n) : s);
    return {
        speech: cap(speech.join(' '), 3000),
        picture: picture.join(' | ').slice(0, 900),
        sounds: sounds.join(', '),
        chat: cap(chat.join('\n'), 1200),
        any: !!(speech.length || picture.length || chat.length),
    };
}

function promptFor({ slot, stream, styles, instructions, now, start }) {
    return [
        `Slot: ${clean(slot.title) || '(untitled)'}${slot.category || stream.category ? ` (${String(slot.category || stream.category).slice(0, 40)})` : ''}`,
        styles.length ? `Their own titles, newest first (their style):\n${styles.map((t) => `- ${t}`).join('\n')}` : 'No past titles yet.',
        instructions ? `The streamer's own instructions for their titles: ${instructions}` : '',
        `Current title: ${clean(stream.title) || '(none)'}`,
        start ? 'The stream is starting now: write its first title.' : [
            now.speech ? `What they said in the last ten minutes (speech to text):\n${now.speech}` : 'Nothing said in the last ten minutes.',
            now.picture ? `What the camera shows: ${now.picture}` : '',
            now.sounds ? `Sounds: ${now.sounds}` : '',
            now.chat ? `Recent chat:\n${now.chat}` : '',
            'Write the title for what the stream is about now.',
        ].filter(Boolean).join('\n'),
    ].filter(Boolean).join('\n');
}

/** One title from the AI, cleaned and checked, or null. deps: { llm, wordFilter } for tests. */
function completeTitle({ userId, system, user, json, temperature, idempotencyKey }, llm = require('../ai/llm')) {
    // Keep one route, model alias, role, owner, budget and refusal path for v1 and v2.
    return llm.complete({ role: 'chat', kind: 'golive_auto_title', source: 'auto-title', ownerUserId: userId,
        system, user, json, temperature, maxTokens: 120, timeoutMs: 20000,
        ...(idempotencyKey ? { idempotencyKey } : {}) });
}

async function titleFor({ slot, stream, userId, instructions, start }, deps = {}) {
    const styles = deps.styles || await styleTitles(slot, userId);
    const now = start ? null : (deps.now || await nowOn(stream));
    if (!start && !now.any) return null;   // nothing to go on: the title stays
    const r = await completeTitle({
        userId, system: start ? START : SYSTEM, user: promptFor({ slot, stream, styles, instructions, now, start }),
        json: { name: 'title', strict: true, schema: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string' } } } },
        temperature: start ? 0.7 : 0.5,
    }, deps.llm).catch(() => null);
    if (!r) return null;
    let raw = r.json && typeof r.json.title === 'string' ? r.json.title : null;
    if (!raw) { try { raw = JSON.parse(r.text).title; } catch { raw = String(r.text || '').split('\n')[0]; } }
    const t = clean(raw);
    if (t.length < 3) return null;
    // Past titles are style examples, never titles to give back: a copy of one is no title (the current title given
    // back on a check is "no change", which runFor decides).
    const cur = start ? '' : norm(stream.title || '');
    if (styles.some((p) => { const n = norm(p); return n && n === norm(t) && n !== cur; })) return null;
    let filter = deps.wordFilter;
    if (filter === undefined) { try { filter = require('../chat/word-filter'); } catch { filter = null; } }
    if (filter && filter.check && !filter.check(t).safe) return null;
    return t;
}

const STALE = Symbol('title changed meanwhile');
const GONE = Symbol('turned off or ended meanwhile');

/** Put a title on the slot and its live stream, mirror it where the slot mirrors titles, and keep it. Only over the
 * titles the run started from, the stream's and the slot's, in one transaction: a title changed meanwhile (the
 * streamer's edit on the stream, or on the slot from the Go Live page) stays, and nothing is written. Nor is anything
 * written once Auto title was turned off or the stream ended while the AI wrote (v2's finish checks the same): the
 * settings row is locked, so a turn-off waits for this write or this write sees it.
 * → 'written' | 'edited' | 'off' | 'ended' */
async function apply({ stream, slot, title, source }) {
    const d = db();
    let why = 'edited';
    try {
        await d.tx(async () => {
            const on = await d.get('SELECT enabled FROM stream_auto_title WHERE managed_stream_id = ? FOR UPDATE', [slot.id]);
            if (!on || !on.enabled) { why = 'off'; throw GONE; }
            const live = await d.get('SELECT is_live FROM streams WHERE id = ? FOR UPDATE', [stream.id]);
            if (!live || Number(live.is_live) !== 1) { why = 'ended'; throw GONE; }
            const put = await d.run("UPDATE streams SET title = ? WHERE id = ? AND is_live = 1 AND COALESCE(title, '') = ?", [title, stream.id, stream.title || '']);
            if (!put || !put.changes) throw STALE;
            const own = await d.run("UPDATE managed_streams SET title = ?, updated_at = ov_now() WHERE id = ? AND user_id = ? AND COALESCE(title, '') = ?",
                [title, slot.id, slot.user_id, slot.title || '']);
            if (!own || !own.changes) throw STALE;
        });
    } catch (err) { if (err === STALE || err === GONE) return why; throw err; }
    try {
        const rs = await d.getRobotStreamerIntegrationForStream(slot.user_id, slot.id);
        if (rs && rs.token && rs.robot_id) require('../integrations/robotstreamer-service').syncRobotName(rs, title).catch(() => {});
    } catch { /* non-critical */ }
    // The owner's own Auto title: theirs to send where they switched Keep title on.
    require('../profiles-elsewhere').keepTitle(slot, title, { by: slot.user_id }).catch((err) => console.warn('[PagesElsewhere] title:', err.message));
    await record({ userId: slot.user_id, msId: slot.id, streamId: stream.id, title, source });
    console.log(`[AutoTitle] stream ${stream.id}: ${source} title "${title}"`);
    return 'written';
}

/** One run for one live stream of a slot with auto title on. Returns what it did. */
async function runFor(stream, deps = {}) {
    const d = db();
    const slot = await d.getManagedStreamById(stream.managed_stream_id);
    if (!slot) return 'no-slot';
    if (require('./auto-title-v2-rollout').allows(slot.user_id)) return 'v2-owner';
    // An unlisted slot (migration 0078): no AI looks at it, and no AI writes its title either.
    if (slot.unlisted) return 'unlisted';
    const s = await settingsOf(slot.id);
    if (!s.enabled) return 'off';
    const nowMs = Date.now();
    const every = s.every_minutes * 60 * 1000;
    const startDone = await d.get("SELECT 1 AS x FROM stream_title_history WHERE stream_id = ? AND source IN ('start', 'auto') LIMIT 1", [stream.id]);
    const last = toMs(s.last_run_at);
    // One check an interval, the start too once it was tried on this stream (a start that gave no title, or a copy of
    // a past title, waits for the next check instead of asking the AI again every minute).
    const began = toMs(stream.started_at);
    const triedHere = Number.isFinite(last) && (startDone || !Number.isFinite(began) || last >= began);
    if (triedHere && nowMs - last < every) return 'not-due';
    // The streamer's own edit wins for two intervals.
    const editSql = "SELECT id, created_at FROM stream_title_history WHERE managed_stream_id = ? AND source = 'streamer' ORDER BY id DESC LIMIT 1";
    const mine = await d.get(editSql, [slot.id]);
    if (mine && nowMs - toMs(mine.created_at) < 2 * every) return 'streamer-edited';
    // The title as it is now (the tick's row can be a run old): the prompt, "no change" and the write all start from it.
    // The tick's row can also be a stream that has ended since (the tick runs its streams one after another, each with
    // an AI call): no AI call on the streamer's budget for a stream that is over.
    const fresh = await d.get('SELECT title, is_live FROM streams WHERE id = ?', [stream.id]);
    if (!fresh || Number(fresh.is_live) !== 1) return 'ended';
    const base = { ...stream, title: fresh.title };
    await d.run('UPDATE stream_auto_title SET last_run_at = ov_now() WHERE managed_stream_id = ?', [slot.id]);
    let start = !startDone;
    let ask = deps;
    // A start already tried on this stream that gave no title (a copy of a past title, or no answer): the next run
    // checks what is happening, like every check, when anything is; it never asks the start prompt again for the rest
    // of the broadcast. With nothing happening yet there is nothing to check, so it tries the start again.
    if (start && triedHere) {
        const now = deps.now || await nowOn(base);
        if (now.any) { start = false; ask = { ...deps, now }; }
    }
    const title = await titleFor({ slot, stream: base, userId: slot.user_id, instructions: s.instructions, start }, ask);
    if (require('./auto-title-v2-rollout').allows(slot.user_id)) return 'v2-owner';
    if (!title) return 'no-title';
    // Made unlisted while the AI wrote: the title it wrote is not put on (a failed read puts nothing on either).
    if ((await d.getManagedStreamById(slot.id) || { unlisted: true }).unlisted) return 'unlisted';
    if (!start && similar(title, base.title)) return 'same';
    // The streamer edited while the AI was writing: their title stays (and holds for two intervals from now on).
    const mineNow = await d.get(editSql, [slot.id]);
    if (mineNow && (!mine || Number(mineNow.id) !== Number(mine.id))) return 'streamer-edited';
    const put = await apply({ stream: base, slot, title, source: start ? 'start' : 'auto' });
    if (put !== 'written') return put === 'edited' ? 'streamer-edited' : put;
    return start ? 'start' : 'auto';
}

let _running = false;
async function tick(deps = {}) {
    if (_running) return 0;
    _running = true;
    try {
        const rows = await db().all(`SELECT s.id, s.user_id, s.managed_stream_id, s.title, s.category, s.started_at
            FROM streams s JOIN stream_auto_title a ON a.managed_stream_id = s.managed_stream_id
            WHERE s.is_live = 1 AND a.enabled = true AND ${db().listedSql('s')}`);
        let n = 0;
        for (const stream of rows || []) {
            try { const r = await runFor(stream, deps); if (r === 'start' || r === 'auto') n++; } catch (err) { console.warn(`[AutoTitle] stream ${stream.id}: ${err.message}`); }
        }
        return n;
    } finally { _running = false; }
}

function init() {
    if (process.env.LIVE_AUTO_TITLE === 'off') return false;
    const rollout = require('./auto-title-v2-rollout');
    if (rollout.enabled()) {
        const startedV2 = require('./auto-title-v2').init();
        if (!rollout.pilot()) return startedV2;
    }
    require('../utils/jobs').every('auto-title', 60 * 1000, () => tick(), { initialDelayMs: 45 * 1000, jitterMs: 10 * 1000 });
    return true;
}

function mount(router, { requireAuth, staffMayModerate = null, legacyManaged = true }) {
    const own = async (req, res) => {
        const id = parseInt(req.params.id, 10);
        const ms = Number.isFinite(id) ? await db().getManagedStreamById(id) : null;
        if (!ms) { res.status(404).json({ error: 'Managed stream not found' }); return null; }
        if (ms.user_id !== req.user.id && !(staffMayModerate && await staffMayModerate(req.user, ms.user_id))) { res.status(403).json({ error: 'Not your managed stream' }); return null; }
        return ms;
    };
    if (legacyManaged) router.get('/managed/:id/auto-title', requireAuth, async (req, res) => {
        try {
            const ms = await own(req, res);
            if (!ms) return;
            const s = await settingsOf(ms.id);
            res.set('Cache-Control', 'no-store').json({ enabled: s.enabled, instructions: s.instructions, every_minutes: s.every_minutes, history: await historyOf({ msId: ms.id, limit: 20 }) });
        } catch (err) { console.error('[AutoTitle]', err.message); res.status(500).json({ error: 'Auto title is unavailable right now' }); }
    });
    if (legacyManaged) router.put('/managed/:id/auto-title', requireAuth, async (req, res) => {
        try {
            const ms = await own(req, res);
            if (!ms) return;
            const b = req.body || {};
            if (b.instructions != null && typeof b.instructions !== 'string') return res.status(400).json({ error: 'instructions is text' });
            const s = await saveSettings(ms.id, ms.user_id, { enabled: b.enabled, instructions: b.instructions, every_minutes: b.every_minutes });
            res.json({ enabled: s.enabled, instructions: s.instructions, every_minutes: s.every_minutes });
        } catch (err) { console.error('[AutoTitle]', err.message); res.status(500).json({ error: 'Could not save auto title' }); }
    });
    router.get('/channel/:username/titles', async (req, res) => {
        try {
            const user = await db().getUserByUsername(String(req.params.username || '').slice(0, 64));
            if (!user) return res.status(404).json({ error: 'Channel not found' });
            res.set('Cache-Control', 'public, max-age=60').json({ titles: await historyOf({ userId: user.id, limit: req.query.limit }) });
        } catch (err) { console.error('[AutoTitle]', err.message); res.status(500).json({ error: 'Titles are unavailable right now' }); }
    });
}

module.exports = { init, mount, tick, runFor, titleFor, completeTitle, record, historyOf, settingsOf, saveSettings, similar, promptFor, styleTitles, nowOn, SYSTEM, START };
