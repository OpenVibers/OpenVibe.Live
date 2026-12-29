'use strict';
/**
 * The Rundown's Today card (docs/rundown.md): what today was about, written by the desk from today's takes.
 *
 * The card is written by OpenVibe.AI (`live.rundown.today`): a headline, two to four sentences and up to three
 * highlights, each pointing at the take it came from. Its take ids are checked against today's public takes here,
 * so a highlight can never link to something that is not on the page, and the public-text rules apply: the stored
 * words go through the same text filter as the rest of the Rundown (`db.publicMemoryText`), and a card that says
 * anything sexual (server/ai/explicit.js) is never stored or served.
 *
 *   refresh(date)   ask the AI and store the card, when it is due
 *   get(date)       the stored card for that UTC day, or null
 *   tick()          the job: today's card, at most once every 30 minutes, only while there are new takes
 *   ssrHtml(card)   the server-rendered card (kit markup); the page's script draws the same card in the browser
 *   markWithdrawn(t) before takes are deleted: each of their days owes a clean-up, kept until it is done
 *   forgetTakes(t)  after: the page cache is emptied and a stored card or day summary written from a take that is gone
 *                   is dropped (a clean one stays); retryPending() finishes what failed, at every check
 *
 * The job is due-based, not clock-based: the first three takes of the day make a card, then it is rewritten only
 * when at least REFRESH_MS has passed since the last one AND a take newer than the card's latest has arrived (or the
 * stored card is withheld because one of its takes is no longer public).
 * It starts nothing under LIVE_DRILL (a restore drill answers reads only).
 */
const crypto = require('crypto');
const db = require('../db/database');
const day = require('./day');
const drill = require('../drill');
const explicit = require('../ai/explicit');
const kit = require('openvibe-shared/kit');

const REFRESH_MS = 30 * 60 * 1000;   // at most one AI write per half hour
const CHECK_MS = 5 * 60 * 1000;      // how often the job looks for a due day
const MIN_TAKES = 1;                 // one take is a day: the card says what was said, and grows with the day
const MAX_TAKES = 30;                // the workflow takes at most 30 takes
const MAX_FETCH = 400;               // a very busy day is sampled, not read whole
const CARD_VERSION = 3;              // 2: the day's takes are listed for the model, and a card that denies them is dropped;
                                     // 3: the card lists every take it was written from (take_ids), and is served only while all are public
const KEY = (date) => `rundown_today:${date}`;
const PENDING = 'rundown_withdrawn:';        // app_state: a day whose summaries owe a clean-up (markWithdrawn)
const PENDING_VOD = 'rundown_forget_vod:';   // app_state: a deleted VOD whose write-up could not be dropped (media-proxy/purge.js)

const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const clamp = (t, n) => {
    const s = db.plainProse(db.publicMemoryText(String(t == null ? '' : t))).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return s.slice(0, n) || null;
};
const takeUrl = (streamId, takeId) => `/rundown/e/${Number(streamId)}#rd-take-${Number(takeId)}`;

/**
 * Today's public takes, oldest first, up to MAX_FETCH (the day endpoint's own audience rule), less any take the card
 * could not be served with (withNames: highlightCredits also leaves out a take whose episode staff hid or its streamer
 * took out). 12-23: the day list carried a hidden episode's takes, so a card withheld for one was rewritten from it every
 * half hour, the AI fed the hidden episode each time, and every new card withheld again. 12-23 review: dayData now leaves
 * those takes out itself, before its LIMIT and in its COUNT, so 400 takes of a hidden episode no longer fill the fetch and
 * leave the day's public take unread; the check here stays for a take hidden between the two reads. A failed lookup
 * throws: it is not read as "all public".
 */
async function takesFor(date) {
    const out = [];
    let offset = 0, total = 0, got = 0;
    do {
        const page = await day.dayData(date, { offset, limit: 100 });
        out.push(...page.all);
        total = page.total;
        got = page.all.length;
        offset += got;
    } while (got === 100 && out.length < Math.min(total, MAX_FETCH));
    const ids = takeIds(out);
    const servable = new Set((ids.length ? await day.highlightCredits(date, ids) : [])
        .filter((row) => row && row.username).map((row) => Number(row.id)));
    const takes = out.filter((t) => servable.has(Number(t.id)));
    return { takes, total: Math.max(0, total - (out.length - takes.length)) };
}

/** Up to max takes, across the whole day (first and last kept), in time order. */
function sampleTakes(items, max = MAX_TAKES) {
    const list = Array.isArray(items) ? items : [];
    if (list.length <= max) return list.slice();
    const out = [];
    for (let i = 0; i < max; i++) out.push(list[Math.round(i * (list.length - 1) / (max - 1))]);
    return out;
}

/** The workflow input: only what the model may say, each take with the id its highlight must copy. */
function cardInput(date, items) {
    return {
        date,
        takes: items.map((t) => ({
            take_id: Number(t.id), streamer: nameOf(t) || 'someone',
            when: t.time || null, topic: t.topic && t.topic.title ? t.topic.title : null,
            what: t.what || null, take: t.take || null,
        })),
    };
}

/**
 * Is a card due? Never before MIN_TAKES; the first card is due at once; after that it waits out REFRESH_MS and
 * needs a take newer than the one the stored card last saw, or a stored card that is withheld.
 */
function isDue(stored, { now = Date.now(), total = 0, latest_take_id = null, withheld = false } = {}) {
    if (Number(total) < MIN_TAKES) return false;
    if (!stored || stored.version !== CARD_VERSION || !Number(stored.generated_at)) return true;
    if (now - Number(stored.generated_at) < REFRESH_MS) return false;
    // 12-22 recheck: a card withheld because one of its takes was hidden, opted out, made private or deleted came back
    // only with a newer take, so on a quiet day the Rundown had no Today card at all. It is rewritten from the takes
    // that are public now, still at most once per REFRESH_MS.
    if (withheld) return true;
    const seen = Number(stored.latest_take_id || 0);
    // More takes than it was written from, none of them newer: a recording was made public after the fact (12-28).
    if (stored.take_count != null && Number(total) > Number(stored.take_count)) return true;
    return latest_take_id != null && Number(latest_take_id) > seen;
}

/** The card's words are public: the text filter and the explicit guard, as every other public AI text. */
function cardText(out) {
    if (!out || typeof out !== 'object') return null;
    const headline = clamp(out.headline, 100);
    const summary = clamp(out.summary, 700);
    if (!headline || !summary) return null;
    const highlights = (Array.isArray(out.highlights) ? out.highlights : [])
        .map((h) => ({ take_id: Number(h && h.take_id), line: clamp(h && h.line, 240) }))
        .filter((h) => Number.isInteger(h.take_id) && h.take_id > 0 && h.line)
        .filter((h, i, all) => all.findIndex((x) => x.take_id === h.take_id) === i)
        .slice(0, 3);
    if (explicit.isExplicit(headline, summary, ...highlights.map((h) => h.line))) return null;
    return { headline, summary, highlights };
}

function enrich(out, items, total) {
    const byId = new Map(items.map((t) => [Number(t.id), t]));
    const seen = new Set();
    const highlights = [];
    for (const h of out.highlights) {
        const t = byId.get(h.take_id);
        if (!t || seen.has(h.take_id)) continue;
        seen.add(h.take_id);
        highlights.push({
            take_id: h.take_id,
            line: h.line,
            stream_id: Number(t.stream_id),
            username: t.channel && t.channel.username ? t.channel.username : null,
            display_name: nameOf(t),
            topic: t.topic && t.topic.title ? t.topic.title : null,
            url: takeUrl(t.stream_id, h.take_id),
        });
        if (highlights.length >= 3) break;
    }
    return { ...out, highlights };
}

/** The stored card for that UTC day, or null. */
async function storedCard(date) {
    if (!date) return null;
    try {
        const raw = await db.getSetting(KEY(date));
        const card = raw ? JSON.parse(raw) : null;
        if (!(card && card.status === 'ready' && card.version === CARD_VERSION && card.date === date)) return null;
        return card;
    } catch { return null; }
}

async function get(date) {
    return withNames(await storedCard(date));
}

/** The ids of the takes a card was written from (its headline and summary may draw on any of them). */
function takeIds(items) {
    return [...new Set((items || []).map((t) => Number(t && t.id)).filter((n) => Number.isInteger(n) && n > 0))];
}

/**
 * 12-20 review: a card written before names were carried (or a person renamed since) still said "alexdn". 12-21 review: a
 * handle can change hands, so a highlight is credited to its take's owner by account id (rundown_segments.user_id), with
 * the name they set now. The summary and headline are the approved words as stored: they are not rewritten here and no
 * AI is asked. 12-21 second review: the headline and summary can draw on any of the (up to 30) takes the card was written
 * from, not only its three highlights, so the card is served (JSON and server-rendered alike) only while every one of
 * them is still there and public: one withdrawn or deleted take withholds the whole card until the desk writes the next.
 */
async function withNames(card, { strict = false } = {}) {
    if (!card) return null;
    const hs = Array.isArray(card.highlights) ? card.highlights : [];
    if (!Array.isArray(card.take_ids) || !card.take_ids.length) return null;
    const ids = [...new Set([...card.take_ids, ...hs.map((h) => h && h.take_id)].map(Number))];
    if (ids.some((n) => !Number.isInteger(n) || n <= 0)) return null;
    // A reader gets no card when the lookup fails; the job (strict) stops instead of reading the failure as "withheld".
    const rows = strict ? await day.highlightCredits(card.date, ids) : await day.highlightCredits(card.date, ids).catch(() => null);
    if (!rows || rows.length !== ids.length || rows.some((row) => !row.username)) return null;
    const byTake = new Map(rows.map((row) => [Number(row.id), row]));
    return { ...card, highlights: hs.map((h) => {
        const who = byTake.get(Number(h.take_id));
        return { ...h, username: who.username, display_name: who.display_name?.trim() || who.username };
    }) };
}

async function siteOn() {
    try { const v = await db.getSetting('rundown_enabled'); return v === null || v === undefined || v === true || v === 'true' || v === 1 || v === '1'; } catch { return true; }
}
async function aiOn() {
    try { const llm = require('../ai/llm'); return await llm.isEnabled() && await llm.bulkWithinBudget(); } catch { return false; }
}

/** The name a streamer set for themselves (12-20, the owner: "doesn't always use my set display name … throughout"): the AI
 *  card and its fallback wrote "alex talked about …" from the username. */
function nameOf(t) { return (t && t.channel && (t.channel.display_name || t.channel.username)) || null; }

/** A card from today's takes themselves, used only when the AI answers nothing usable: honest, if plainer. */
function fallbackCard(date, items, total, now, latest) {
    const sample = sampleTakes(items, 3);
    const who = [...new Set(items.map((t) => nameOf(t)).filter(Boolean))].slice(0, 4);
    const topics = [...new Set(items.map((t) => t.topic && t.topic.title).filter(Boolean))].slice(0, 3);
    const headline = clamp(topics.length ? topics.slice(0, 2).join(' and ') : `${who.join(', ') || 'Today'} on the Rundown`, 100);
    const sentences = sample.map((t) => {
        const name = nameOf(t) || 'A streamer';
        const about = t.topic && t.topic.title ? ` talked about ${t.topic.title}` : ' was on';
        const said = t.take || t.what;
        return said ? `${name}${about}: ${said}` : `${name}${about}.`;
    });
    const summary = clamp(sentences.join(' '), 700);
    if (!headline || !summary || explicit.isExplicit(headline, summary, ...sample.map((t) => t.take || t.what || ''))) return null;
    const highlights = sample.map((t) => ({
        take_id: Number(t.id), line: clamp(t.take || t.what, 240), stream_id: Number(t.stream_id),
        username: (t.channel && t.channel.username) || null, display_name: nameOf(t), topic: (t.topic && t.topic.title) || null,
        url: takeUrl(t.stream_id, t.id),
    })).filter((h) => h.line);
    return { status: 'ready', version: CARD_VERSION, written_by: 'live', date, headline, summary, highlights, take_ids: takeIds(items), generated_at: now, latest_take_id: latest, take_count: total, take_sample: sample.length };
}

/**
 * Write today's card if it is due. ai is injectable for tests (a function like ai-service.structured).
 * Returns the stored card, the existing card when not due, or null when there was nothing to write.
 */
async function refresh(date, { now = Date.now(), force = false, ai = null } = {}) {
    if (drill.enabled) return null;
    if (date === 'today' || !date) date = utcDay(now);
    if (!await siteOn()) { console.log('[Rundown] today: the Rundown is switched off'); return null; }
    if (!ai && !await aiOn()) { console.log('[Rundown] today: AI is off or over its daily budget'); return null; }
    const { takes, total } = await takesFor(date);
    const latest = takes.reduce((n, t) => Math.max(n, Number(t.id) || 0), 0);
    // Withdrawal affects publication, but does not reset the writing budget.
    const stored = await storedCard(date);
    const shown = await withNames(stored, { strict: true });
    if (!force && !isDue(stored, { now, total, latest_take_id: latest, withheld: !!stored && !shown })) return shown;
    const sample = sampleTakes(takes);
    // No take the card could be served with (all hidden since the count, say): nothing is sent, nothing is stored, no AI
    // is paid for a card with empty take_ids that no reader would get.
    if (!sample.length) return shown;
    const input = cardInput(date, sample);
    let out = null;
    try { out = await (ai || require('../ai/ai-service').structured)('live.rundown.today', input, { meter: { kind: 'rundown_today', role: 'chat', source: 'rundown' } }); }
    catch { out = null; }
    if (!out) { console.log(`[Rundown] today: no AI answer for ${date}`); return null; }
    const text = cardText(out);
    const card = text
        ? { status: 'ready', version: CARD_VERSION, written_by: 'ai', date, ...enrich(text, sample, total), take_ids: takeIds(sample), generated_at: now, latest_take_id: latest, take_count: total, take_sample: sample.length }
        : fallbackCard(date, sample, total, now, latest);
    if (!card) { console.log(`[Rundown] today: the AI answer for ${date} was filtered and the takes cannot make a card`); return null; }
    if (!text) console.log(`[Rundown] today: no usable AI answer for ${date}; wrote the card from its takes`);
    // Bound to its takes: a take deleted or made private while the AI wrote leaves nothing stored (day.storeBound).
    try {
        if (!await day.storeBound(KEY(date), card, card.take_ids)) { console.log(`[Rundown] today: a take of ${date} went while its card was written; not stored`); return null; }
    } catch { return null; }
    return card;
}

const daysOf = (takes) => [...new Set((Array.isArray(takes) ? takes : []).filter((t) => t && t.said_at)
    .map((t) => String(t.said_at).slice(0, 10)))].filter(day.validDate);

/**
 * No cached Rundown page keeps a deleted take's words (server/seo/pages.js): the pages are dropped the way every other
 * withdrawal drops them (read.forgetRenderedPages), again once a running transaction commits.
 */
function invalidatePages() {
    try { require('./read').forgetRenderedPages(); } catch (err) { console.warn('[Rundown] could not empty the page cache:', err.message); }
}

/**
 * Before takes are deleted (docs/rundown.md, Deleting): each UTC day they were said on is marked, durably, as owing a
 * clean-up of its summaries. The mark goes only when that clean-up is done (settleDay), so a clean-up that fails, or a
 * process that stops between the delete and it, is finished by retryPending at the next check. takes: [{ said_at }].
 */
async function markWithdrawn(takes) {
    for (const date of daysOf(takes)) await db.setState(PENDING + date, `${Date.now()}:${crypto.randomUUID()}`);
}

/**
 * A stored summary (key) whose takes (field) are not all still there is dropped; one that lists only takes that are
 * still there is a clean one and stays. A summary that does not list its takes cannot say what it read: it goes.
 * The drop is conditional on the value read, so a clean card a writer stored meanwhile is looked at again, not lost.
 */
async function dropStale(key, idsOf) {
    for (let i = 0; i < 3; i++) {
        const raw = await day.storedRaw(key);
        if (raw == null) return { dropped: false, settled: true };
        let value = null;
        try { value = JSON.parse(raw); } catch { value = null; }
        const ids = idsOf(value);
        if (ids && (await day.sources(ids)).exist) return { dropped: false, settled: true };
        if (await day.dropIfUnchanged(key, raw)) return { dropped: true, settled: true };
    }
    return { dropped: false, settled: false };
}

/** One day's clean-up: its Today card and its cited summary. The day's mark goes only if nothing changed meanwhile. */
async function settleDay(date) {
    const mark = await db.getState(PENDING + date);
    const card = await dropStale(KEY(date), (v) => (v && Array.isArray(v.take_ids) ? v.take_ids : null));
    const sum = await dropStale(day.summaryKey(date), day.summaryTakeIds);
    if (card.settled && sum.settled && mark != null) await db.run('DELETE FROM app_state WHERE key = ? AND value = ?', [PENDING + date, mark]);
    return card.dropped || sum.dropped;
}

/**
 * After takes are deleted (call markWithdrawn first): the cached Rundown pages are emptied, and each of their days
 * drops a stored card or cited summary written from a take that is gone. Nothing is written again here: today's card
 * is rewritten at the next check from the takes that are left, and a past day keeps no card. takes: [{ id, said_at }].
 * Returns the number of days whose summary went. It throws when the clean-up fails; the marks stay for retryPending.
 */
async function forgetTakes(takes) {
    invalidatePages();
    // Marked again now that the rows are gone: a check that ran between the first mark and the delete still saw the
    // takes, found the day clean and took the mark, so a clean-up that fails below would otherwise leave nothing to retry.
    await markWithdrawn(takes);
    let cleared = 0;
    for (const date of daysOf(takes)) if (await settleDay(date)) cleared++;
    return cleared;
}

/**
 * The clean-ups that did not finish: every marked day, and every deleted VOD whose write-up could not be dropped
 * (media-proxy/purge.js). Run at every check, whether the Rundown or AI is on or not. Returns the days cleared.
 */
async function retryPending({ limit = 50 } = {}) {
    let cleared = 0;
    const vods = await db.all('SELECT key FROM app_state WHERE key >= ? AND key < ? ORDER BY key LIMIT ?', [PENDING_VOD, PENDING_VOD.slice(0, -1) + ';', limit]);
    for (const { key } of vods) {
        const id = Number(key.slice(PENDING_VOD.length));
        try {
            if (Number.isSafeInteger(id) && id > 0) await require('./desk').forgetVod(id);
            await db.deleteState(key);
        } catch (err) { console.warn(`[Rundown] deleted VOD ${id}: its write-up is dropped at the next check:`, err.message); }
    }
    const days = await db.all('SELECT key FROM app_state WHERE key >= ? AND key < ? ORDER BY key LIMIT ?', [PENDING, PENDING.slice(0, -1) + ';', limit]);
    if (days.length) invalidatePages();
    for (const { key } of days) {
        const date = key.slice(PENDING.length);
        if (!day.validDate(date)) { await db.deleteState(key); continue; }
        try { if (await settleDay(date)) cleared++; } catch (err) { console.warn(`[Rundown] the summaries of ${date} are cleared at the next check:`, err.message); }
    }
    return cleared;
}

async function tick(now = Date.now()) {
    // Deleted takes first: a clean-up that failed is finished before anything new is written.
    try { await retryPending(); } catch (err) { console.warn('[Rundown] today: the clean-up retry failed:', err.message); }
    const date = utcDay(now);
    const card = await refresh(date, { now });
    // refresh() also returns the stored card when the day is not due; only a card written now is news.
    if (card && Number(card.generated_at) === Number(now)) console.log(`[Rundown] Today card for ${date}: ${card.take_count} take(s), ${card.highlights.length} highlight(s)`);
    return card;
}

let _job = null;
function start() {
    if (_job || drill.enabled) return;
    _job = require('../utils/jobs').every('rundown-today', CHECK_MS, () => tick().catch((e) => console.warn('[Rundown] today card:', e.message)), { initialDelayMs: 30 * 1000, jitterMs: 10 * 1000 });
    console.log(`[Rundown] Today card job started (checks every ${CHECK_MS / 60000} min, writes at most every ${REFRESH_MS / 60000} min while there are new takes)`);
}
function stop() { if (typeof _job === 'function') _job(); _job = null; }

/** The server-rendered card, kit markup: headline, the day in a few sentences, each highlight a link to its take. */
function ssrHtml(card) {
    if (!card || card.status !== 'ready' || !card.headline || !card.summary) return '';
    const rows = (card.highlights || []).map((h) => kit.row({
        href: h.url || takeUrl(h.stream_id, h.take_id),
        title: h.line,
        sub: [h.display_name || h.username, h.topic].filter(Boolean).join(' · '),
    }));
    return kit.section({
        title: "Today's rundown", icon: 'spark', note: card.written_by === 'live' ? 'From today’s takes.' : 'Written by AI from today’s takes.',
        body: `<p class="rd-today-headline"><strong>${kit.esc(card.headline)}</strong></p><p class="rd-today-sum">${kit.esc(card.summary)}</p>`
            + (rows.length ? kit.list(rows, { title: 'Highlights' }) : ''),
    });
}

module.exports = {
    refresh, get, tick, start, stop, ssrHtml, markWithdrawn, forgetTakes, retryPending, invalidatePages, isDue, sampleTakes, cardInput, cardText, fallbackCard, takesFor, utcDay,
    REFRESH_MS, CHECK_MS, MIN_TAKES, MAX_TAKES, CARD_VERSION, KEY, PENDING, PENDING_VOD,
};
