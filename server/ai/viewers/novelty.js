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
const STOP = new Set(('the this that with from have will your you are was were been does did can could should would ' +
    'there their they them then than into just like').split(' '));
const AGREE = /^(exactly|agreed|agree|same|fr|true|real|facts)\b/;

const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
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
    const lines = [];        // [{ at, bot, text, norm, trigrams, opener, emoji }] accepted lines, oldest first
    const topics = new Map(); // topic -> [timestamps of noted lines using it]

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
    /** Record an accepted line: its phrase for echo checks, its topics for fatigue. */
    function note(text, bot) {
        const at = now();
        const w = wordsOf(text);
        lines.push({ at, bot: bot || null, text: String(text || ''), norm: w.join(' '), trigrams: trigramsOf(text), opener: w[0] || '', emoji: emojiOf(text) });
        if (lines.length > maxLines) lines.splice(0, lines.length - maxLines);
        for (const t of topicsOf(text)) {
            const stamps = topics.get(t) || [];
            stamps.push(at);
            topics.set(t, stamps);
        }
        pruneTopics(at);
    }
    /** { ok:true } or { ok:false, reason } for a planned line. Reasons are short stable strings. */
    function check(text, { bot = null, target = null } = {}) {
        const w = wordsOf(text);
        const nt = w.join(' ');
        if (!nt) return { ok: false, reason: 'empty' };
        if (target === 'bot' && AGREE.test(nt)) return { ok: false, reason: 'agree-reply' };
        const tri = trigramsOf(text);
        for (const l of lines) {
            if (l.norm === nt) return { ok: false, reason: 'repeat-phrase' };
            if (!tri.size || !l.trigrams.size) continue;
            let hit = 0;
            for (const g of tri) if (l.trigrams.has(g)) hit++;
            if (hit / Math.min(tri.size, l.trigrams.size) > 0.5) return { ok: false, reason: 'repeat-phrase' };
        }
        const emoji = emojiOf(text);
        for (const l of lines) {
            if (bot && l.bot === bot) continue;
            if (w[0] && l.opener === w[0]) return { ok: false, reason: 'same-opener' };
            if (emoji && l.emoji === emoji) return { ok: false, reason: 'emoji-pattern' };
        }
        const banned = bannedTopics();
        if (topicsOf(text).some((t) => banned.has(t))) return { ok: false, reason: 'topic-fatigue' };
        return { ok: true };
    }
    return { note, check, bannedTopics };
}

module.exports = { createNovelty, WINDOW_MS, MAX_LINES };
