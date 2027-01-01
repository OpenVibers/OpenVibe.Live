/**
 * slogan-job.js — generate the home hero's rotating words + slogans PURELY from the site's AI
 * understanding of its own community, refreshed daily.
 *
 * Each run fuses every AI data source we have — the global chat-AI overview + running memory +
 * timeline, per-USER chat analysis for the most active chatters (running jokes, personalities),
 * recent streamer AI overviews, recent VOD AI overviews and sourced public Rundown take titles, plus active usernames. It asks
 * the shared LLM for rotating audience words, slogans and activity phrases that reference the real vibe,
 * people, and memes of the site. Stored as a fresh daily batch in site_settings, with a static
 * fallback only for the cold-start / AI-off case.
 */
'use strict';
const db = require('../db/database');
const chatReads = require('../chat/chat-reads');
const aiService = require('./ai-service');
const ai = require('./ai-analysis');

// Slogans are driven together with the hero background moments (ai-moments-job triggers a
// regen every 6h). This is only a FALLBACK cadence — slightly longer than the moments' 6h so
// the moments job always fires first and the two never double-generate.
const INTERVAL_MS = 7 * 60 * 60 * 1000;
const TARGET = 20;                        // ~20 words + ~20 slogans per batch
let _timer = null, _busy = false, _skipLoggedAt = 0;
const SKIP_LOG_MS = 60 * 60 * 1000;

// The model has produced every wrong shape at least once: "live streaming for X", "for X",
// "X live streaming", "X for live streaming". The hero prints "Live streaming for {X}", so X must
// be the bare noun phrase. Strip the framing at both ends; anything still containing
// "streaming"/"livestream" is dropped by the caller.
function _stripAudiencePrefix(s) {
    return String(s == null ? '' : s)
        .replace(/^\s*(live\s*-?\s*)?streaming\s+for\s+/i, '')
        .replace(/^\s*for\s+/i, '')
        .replace(/[\s,.\-–—:]*(for\s+)?(live\s*-?\s*)?stream(ing|ers|s)?\s*$/i, '')
        .replace(/[\s,.\-–—:]*(live\s*-?\s*)?streaming\s+for\s*$/i, '')
        .trim();
}
const _BAD_AUDIENCE = /\b(live\s*-?\s*)?stream(ing|s)?\b|\blivestream/i;
// What the hero may say (no "free", no nudity, nothing crude, no keyboard-mash names).
const { publicOk, cleanActivities } = require('./hero-copy');
function _cleanList(arr, maxLen, max) {
    if (!Array.isArray(arr)) return [];
    const seen = new Set(); const out = [];
    for (const raw of arr) {
        let s = String(raw == null ? '' : raw).trim().replace(/^["'‘’“”\-•\s]+|["'‘’“”\s]+$/g, '').replace(/[.,;:]+$/, '');
        if (!s || s.length > maxLen || !publicOk(s)) continue;
        const k = s.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k); out.push(s);
        if (out.length >= max) break;
    }
    return out;
}
function _topUp(fresh, old, cap) {
    const seen = new Set(fresh.map(s => s.toLowerCase())); const out = fresh.slice();
    for (const s of (old || [])) { const v = String(s || '').trim(); if (!v || !publicOk(v)) continue; const k = v.toLowerCase(); if (seen.has(k)) continue; seen.add(k); out.push(v); if (out.length >= cap) break; }
    return out.slice(0, cap);
}
const SLOGAN_FORMAT = 4; // bump to force a one-time regen after a prompt/format change (4: no copy about looks)
async function _loadPool() {
    try { return _poolFrom(await db.getState('home_hero_slogans')); } catch { return _poolFrom(null); }
}
function _poolFrom(cur) {
    try { const o = typeof cur === 'string' ? JSON.parse(cur) : cur; if (o) return { audiences: o.audiences || [], quips: o.quips || [], activities: cleanActivities(o.activities), updated_at: o.updated_at || 0, v: o.v || 1 }; } catch { /* */ }
    return { audiences: [], quips: [], activities: [], updated_at: 0, v: 0 };
}

// A due batch that cannot run (AI off or the daily cap reached) says why, at most once an hour: the job polls
// every 5 min and a silent return left the hero stuck on "brewing fresh slogans…" with nothing in the logs (12-17).
function _logSkip(reason) {
    const now = Date.now();
    if (_skipLoggedAt && now - _skipLoggedAt < SKIP_LOG_MS) return;
    _skipLoggedAt = now;
    console.log(`[Slogans] due batch skipped: ${reason}`);
}

// One batch at a time. The lock is taken before the first await: taken after the AI and budget checks, two callers
// (the moments run and this job's own timer) that both found a batch due both passed it while those checks were
// answering, and both asked for a paid batch (12-27 review).
async function tick() {
    if (_busy) return;
    _busy = true;
    try { await _generate(); } finally { _busy = false; }
}

// A batch only when one is due by the slogans' own clock, the check and the batch under the same lock, so two due
// checks at once ask for one batch.
async function tickIfDue() {
    if (_busy) return;
    _busy = true;
    try {
        if (await _dueForRegen()) await _generate();
    } finally { _busy = false; }
}

async function _generate() {
    if (!await ai.isEnabled()) { _logSkip('AI is off'); return; }
    if (!await ai.withinBudget()) { _logSkip('the daily AI budget is used up'); return; }
    try {
        // ── Global chat AI: overview + running memory + timeline ──
        // The global chat-AI summary is OpenVibe.Chat's (roadmap T3), read through its public API.
        const insights = require('../chat/insight-client');
        let global = '';
        try {
            const g = await insights.getGlobal();
            if (g) {
                const tl = g.timeline ? (typeof g.timeline === 'string' ? g.timeline : JSON.stringify(g.timeline)) : '';
                global = [g.overview, g.memory, tl && `Timeline: ${tl}`].filter(Boolean).join('\n').slice(0, 1800);
            }
        } catch { /* */ }

        // ── Active chatters (ids) → per-USER chat analysis (running jokes / personalities) ──
        // Chat's top-chatters stat (site-wide, the same 14-day window), then Live drops banned
        // accounts from its own user table before asking Chat for each one's insight.
        let activeRows = [];
        try {
            const top = await chatReads.topChatters({ since: Date.now() - 14 * 86400e3, limit: 12 });
            for (const r of top || []) {
                const id = Number(r.user_id) || 0;
                if (!id) continue;
                try { const u = await db.getUserById(id); if (u && !u.is_banned && !Number(u.is_test)) activeRows.push({ id, username: r.username }); } catch { /* */ }   // test and probe accounts never feed the hero (UI note #1266)
            }
        } catch { /* */ }
        const usernames = activeRows.map(r => r.username).filter(Boolean);
        // The prompt is OpenVibe.AI's versioned template live.hero.slogans (WS-O task 2); Live sends the
        // real data. Per-chatter chat-AI blurbs come from OpenVibe.Chat (roadmap T3).
        const users = [];
        for (const r of activeRows.slice(0, 8)) {
            const ins = await insights.getUser(r.id).catch(() => null);
            const blurb = ins && (ins.overview || ins.memory);
            if (blurb) users.push({ name: String(r.username).slice(0, 120), text: String(blurb).replace(/\s+/g, ' ').slice(0, 180) });
        }

        // ── Recent VOD AI overviews + streamer AI overviews ──
        let vods = [];
        try {
            // VODs live in OpenVibe.Media; overviews live in Live's vod_ai_state.
            const media = require('../media-client');
            const out = await media.listVods({ limit: 10 }).catch(() => null);
            vods = (await Promise.all((out?.vods || (Array.isArray(out) ? out : []))
                .map(async v => ({ name: String(v.title || '').slice(0, 60), text: String((db.getVodAiState && (await db.getVodAiState(v.id))?.ai_overview_short) || v.ai_overview_short || '').replace(/\s+/g, ' ').slice(0, 140) }))))
                .filter(v => v.text.trim().length > 1);
        } catch { /* */ }
        // Each streamer's overview as the channel page shows it (media-proxy/hidden-streams.js overviewShown): none while
        // it may tell of a stream that is hidden now, or when the streamer hid it; a failed read sends none. Read after the
        // other inputs, so a stream made private while those were answering counts; hidden ones do not use up the eight.
        const hidden = require('../media-proxy/hidden-streams');
        const shownText = async (rows) => {
            const shown = await Promise.all(rows.map(r => hidden.overviewShown(r.id).catch(() => null)));
            return rows.map((r, i) => ({ id: r.id, name: String(r.username).slice(0, 120), text: String((shown[i] && (shown[i].overview_short || shown[i].overview)) || '').replace(/\s+/g, ' ').slice(0, 180) }))
                .filter(s => s.text.trim());
        };
        let streamers = [];
        try {
            const rows = await db.all(`SELECT u.id, u.username
                FROM streamer_overviews so JOIN users u ON so.user_id = u.id
                WHERE COALESCE(u.is_banned,0)=0 AND COALESCE(u.is_test,0)=0 AND so.overview IS NOT NULL
                ORDER BY so.generated_at DESC LIMIT 24`) || [];
            streamers = (await shownText(rows)).slice(0, 8);
        } catch { streamers = []; }

        // Recheck authority last, after the other inputs, so retracting a take while those
        // reads are in flight never sends its title. Keep the existing AI input shape.
        try {
            const titles = await require('../rundown/read').sloganTakeTitles();
            if (titles.length) global = [global.slice(0, 1480), 'Public Rundown takes: ' + titles.join(' · ')].filter(Boolean).join('\n');
        } catch { /* Public take context is optional. */ }
        // The take titles wait on Media too: a recording made private meanwhile dropped its owner's kept answer
        // (hidden-streams.js forgetRecording), so the overviews chosen above are read once more right before the send
        // (kept answers make it cheap), and one withheld now is left out.
        try { streamers = streamers.length ? await shownText(streamers) : []; } catch { streamers = []; }
        streamers = streamers.map(({ name, text }) => ({ name, text }));

        const parsed = await aiService.structured('live.hero.slogans', {
            global: String(global || '').slice(0, 4000), users, streamers, vods,
            usernames: usernames.map(u => String(u).slice(0, 64)).slice(0, 40), count: TARGET,
        }, { meter: { kind: 'hero_slogans', role: 'legacy' } });
        if (!parsed) { _failedAt = Date.now(); console.warn('[Slogans] the AI answered nothing usable; trying again in an hour'); return; }
        let audiences = _cleanList((parsed.audiences || []).map(_stripAudiencePrefix).filter(a => a && !_BAD_AUDIENCE.test(a) && !/^for\b/i.test(a)), 60, TARGET);
        let quips = _cleanList(parsed.quips || [], 110, TARGET);
        if (audiences.length < 6 && quips.length < 6) { _failedAt = Date.now(); console.warn('[Slogans] a thin batch; keeping the last one, trying again in an hour'); return; } // bad batch — keep yesterday's

        // Fresh daily batch; top up from the previous batch only if the model returned few.
        const old = await _loadPool();
        audiences = _topUp(audiences, old.audiences.map(_stripAudiencePrefix).filter(a => a && !_BAD_AUDIENCE.test(a)), TARGET);
        quips = _topUp(quips, old.quips, TARGET);
        const activities = cleanActivities([...cleanActivities(parsed.activities), ...old.activities]);
        await db.setState('home_hero_slogans', JSON.stringify({
            v: SLOGAN_FORMAT, audiences, quips, ...(activities.length ? { activities } : {}), updated_at: Date.now(),
        }));
        console.log(`[Slogans] Fresh daily batch: ${audiences.length} words, ${quips.length} slogans (from full AI context)`);
        // A batch saved with too few words is still due by _dueForRegen, so without this every check (the moments run's
        // and this job's own, every five minutes) asked for a new paid batch: it waits the hour a failed batch waits.
        if (audiences.length < MIN_AUDIENCES) { _failedAt = Date.now(); console.warn(`[Slogans] only ${audiences.length} words; trying again in an hour`); }
    } catch (e) {
        _failedAt = Date.now();
        console.warn('[Slogans] generation failed:', e.message);
    }
}

// Is a fresh batch due? Based on the stored batch's age (NOT a from-boot timer) so the
// countdown the hero shows (updated_at + 12h) always matches when we actually regenerate.
// A failed attempt waits an hour before the next one (from 11-10 to 11-13 a failing model was asked 850 times, once
// every five minutes).
const RETRY_AFTER_FAIL_MS = 60 * 60 * 1000;
const MIN_AUDIENCES = 8;   // fewer stored words than this and a batch is due
let _failedAt = 0;

// A clock that cannot be read is not due: _loadPool answers a failed read with an empty pool, which looked like a
// cold start and asked for a paid batch on every check while the database was unreachable (12-27 review). Nothing
// stored yet is a cold start and is due.
async function _dueForRegen() {
    if (_failedAt && Date.now() - _failedAt < RETRY_AFTER_FAIL_MS) return false;
    let stored;
    try { stored = await db.getState('home_hero_slogans'); } catch { return false; }
    const pool = _poolFrom(stored);
    if (pool.v !== SLOGAN_FORMAT) return true;                 // new prompt/format
    if (pool.audiences.length < MIN_AUDIENCES) return true;    // empty / too small
    if (pool.audiences.some(a => _BAD_AUDIENCE.test(String(a)))) return true; // old buggy shapes ("… live streaming")
    if (!pool.updated_at || (Date.now() - pool.updated_at) >= INTERVAL_MS) return true; // 12h elapsed
    return false;
}

function start() {
    if (_timer) return;
    // Poll every 5 min and regenerate whenever a fresh batch is due — self-correcting across
    // restarts and keeps the hero countdown honest (regenerates within ~5 min of hitting 12h).
    const CHECK_MS = 5 * 60 * 1000;
    const check = () => tickIfDue().catch((e) => console.warn('[Slogans] check:', e.message));
    _timer = setInterval(check, CHECK_MS);
    if (_timer.unref) _timer.unref();
    setTimeout(check, 60 * 1000);
    console.log('[Slogans] hero-slogan job started (12h batch from full AI context)');
}

module.exports = { start, tick, tickIfDue };
