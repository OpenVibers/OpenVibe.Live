'use strict';
/**
 * AI viewers novelty (plan-ai-viewers-1219 design point 2): topic fatigue and echo control for
 * planned lines, checked before a line may post. Pure and clock-injected so the replay harness and
 * unit tests drive it deterministically; the scheduler owns one per stream and notes lines it
 * accepts. A line is rejected when it repeats a recent phrase, reuses another bot's opener or
 * emoji pattern, agrees with a bot, or leans on a topic the room has used twice inside the decay
 * window. Bot-to-bot share is the scheduler's existing cap, not duplicated here.
 */
const WINDOW_MS = 10 * 60 * 1000;
const MAX_LINES = 40;
const MAX_PENDING = 256;
const STOP = new Set(('the this that with from have will your you are was were been does did can could should would ' +
    'there their they them then than into just like').split(' '));
const AGREE = /^(exactly|agreed|agree|same|fr|true|real|facts)\b/;

// Unicode-aware: letters/marks/numbers in any script survive (Japanese, Hebrew and Arabic lines
// were normalized to '' and rejected as empty by the old ASCII-only fold).
const norm = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').replace(/\s+/g, ' ').trim();
const wordsOf = (t) => norm(t).split(' ').filter(Boolean);
const trigramsOf = (t) => {
    const w = wordsOf(t);
    const out = new Set();
    for (let i = 0; i + 2 < w.length; i++) out.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
    return out;
};
const topicsOf = (t) => [...new Set(wordsOf(t).filter((w) => w.length >= 4 && !STOP.has(w)))];
const emojiOf = (t) => [...String(t || '').matchAll(/\p{Extended_Pictographic}/gu)].map((m) => m[0]).sort().join('');

function createNovelty({ now = () => Date.now(), windowMs = WINDOW_MS, maxLines = MAX_LINES } = {}) {
    const lines = [];        // posted (admitted) lines, oldest first — the only history with side effects
    const pending = new Map(); // id -> planned line awaiting admission; checked, but never suppresses beyond its own life
    let nextId = 1;
    const topics = new Map(); // topic -> [timestamps of posted lines using it]

    function pruneTopics(at) {
        for (const [w, stamps] of topics) {
            const kept = stamps.filter((s) => at - s < windowMs);
            if (kept.length) topics.set(w, kept); else topics.delete(w);
        }
    }
    function bannedTopics() {
        pruneTopics(now());
        return new Set([...topics].filter(([, s]) => s.length >= 2).map(([w]) => w));
    }
    const recordOf = (text, bot) => {
        const w = wordsOf(text);
        return { bot: bot || null, text: String(text || ''), norm: w.join(' '), trigrams: trigramsOf(text), opener: w[0] || '', emoji: emojiOf(text) };
    };
    /** Hold a planned line as pending: it counts for checks while queued, but records no
     *  side effects (no posted history, no topic fatigue) until confirmPosted. */
    function notePending(text, bot) {
        const id = nextId++;
        pending.set(id, recordOf(text, bot));
        while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
        return id;
    }
    /** Admit a pending line: it joins the posted history and its topics start fatiguing. */
    function confirmPosted(id) {
        const rec = pending.get(id);
        if (!rec) return false;
        pending.delete(id);
        const at = now();
        lines.push({ at, ...rec });
        if (lines.length > maxLines) lines.splice(0, lines.length - maxLines);
        for (const t of topicsOf(rec.text)) {
            const stamps = topics.get(t) || [];
            stamps.push(at);
            topics.set(t, stamps);
        }
        pruneTopics(at);
        return true;
    }
    /** Discard a pending line that will never post (rejected, cleared, evicted, dropped). */
    function abandonPending(id) { return pending.delete(id); }
    /** Record an accepted line outright (pending + posted in one step). */
    function note(text, bot) {
        const id = notePending(text, bot);
        confirmPosted(id);
        return id;
    }
    /** { ok:true } or { ok:false, reason } for a planned line. Reasons are short stable strings.
     *  Posted history always counts; pending lines count too, so a batch cannot spam itself —
     *  but an abandoned pending line stops counting the moment it is abandoned. */
    function check(text, { bot = null, target = null } = {}) {
        const w = wordsOf(text);
        const nt = w.join(' ');
        const emoji = emojiOf(text);
        if (!nt && !emoji) return { ok: false, reason: 'empty' };
        if (target === 'bot' && AGREE.test(nt)) return { ok: false, reason: 'agree-reply' };
        const tri = trigramsOf(text);
        const history = [...lines, ...pending.values()];
        for (const l of history) {
            if (l.norm === nt) return { ok: false, reason: 'repeat-phrase' };
            if (!tri.size || !l.trigrams.size) continue;
            let hit = 0;
            for (const g of tri) if (l.trigrams.has(g)) hit++;
            if (hit / Math.min(tri.size, l.trigrams.size) > 0.5) return { ok: false, reason: 'repeat-phrase' };
        }
        for (const l of history) {
            if (bot && l.bot === bot) continue;
            if (w[0] && l.opener === w[0]) return { ok: false, reason: 'same-opener' };
            if (emoji && l.emoji === emoji) return { ok: false, reason: 'emoji-pattern' };
        }
        const banned = bannedTopics();
        if (topicsOf(text).some((t) => banned.has(t))) return { ok: false, reason: 'topic-fatigue' };
        return { ok: true };
    }
    return { note, notePending, confirmPosted, abandonPending, check, bannedTopics };
}

module.exports = { createNovelty, WINDOW_MS, MAX_LINES };
